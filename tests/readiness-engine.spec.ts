/**
 * Readiness engine unit tests (spec §7 Phase 4): the wait polls FRESH
 * observations until satisfied or the window expires, returns early on the
 * first fully-ready check, reports a structured READINESS_TIMEOUT with the
 * unmet state, and derives the effective spec from the node contract or the
 * block default.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  awaitReadiness,
  effectiveReadinessSpec,
  prepareNodeExecution,
  verifyPostActionReadiness,
  type ReadinessCheckResult,
  type ReadinessProbe,
} from '../src/background/workflow-engine/readiness-engine'
import type { ReadinessRequirement } from '../src/lib/workflow/readiness'
import { valueCommittedMatches } from '../src/lib/workflow/readiness'
import { node } from '../specs/reliability-fixtures/harness'

const signal = new AbortController().signal
const instantSleep = async () => {}

/** A probe that satisfies only after `readyAt` observations. */
function countingProbe(
  readyAt: number,
  detail = '尚未就绪',
): { probe: (r: ReadinessRequirement) => Promise<ReadinessCheckResult>; calls: () => number } {
  let calls = 0
  return {
    calls: () => calls,
    probe: async () => {
      calls += 1
      return calls >= readyAt ? { satisfied: true } : { satisfied: false, detail }
    },
  }
}

const REQ: ReadinessRequirement[] = [{ state: 'present' }, { state: 'visible' }]

describe('awaitReadiness', () => {
  it('returns immediately when the first observation is satisfied', async () => {
    const { probe, calls } = countingProbe(1)
    const outcome = await awaitReadiness({
      requirements: REQ,
      nodeSelector: '#a',
      signal,
      probe,
      sleep: instantSleep,
    })
    expect(outcome).toEqual({ ok: true, waitedMs: expect.any(Number) })
    expect(calls()).toBe(2) // one per requirement, no extra polls
  })

  it('polls until ready (hit-and-return), re-observing each time', async () => {
    const { probe, calls } = countingProbe(4)
    const outcome = await awaitReadiness({
      requirements: [{ state: 'present' }],
      nodeSelector: '#a',
      signal,
      probe,
      sleep: instantSleep,
    })
    expect(outcome.ok).toBe(true)
    expect(calls()).toBe(4)
  })

  it('times out with READINESS_TIMEOUT and the unmet state', async () => {
    // NEVER satisfied: the wall-clock deadline is what must end the wait
    // (an instantSleep advances no wall time between polls).
    const { probe } = countingProbe(Number.POSITIVE_INFINITY)
    const outcome = await awaitReadiness({
      requirements: [{ state: 'visible', timeoutMs: 50 }],
      nodeSelector: '#a',
      signal,
      probe,
      sleep: instantSleep,
    })
    expect(outcome.ok).toBe(false)
    expect(outcome.code).toBe('READINESS_TIMEOUT')
    expect(outcome.state).toBe('visible')
    expect(outcome.detail).toBe('尚未就绪')
  })

  it('probe failures read as not-satisfied, never abort the wait', async () => {
    let calls = 0
    const outcome = await awaitReadiness({
      requirements: [{ state: 'present', timeoutMs: 50 }],
      nodeSelector: '#a',
      signal,
      probe: async () => {
        calls += 1
        if (calls < 3) throw new Error('injection failed')
        return { satisfied: true }
      },
      sleep: instantSleep,
    })
    expect(outcome.ok).toBe(true)
  })

  it('per-requirement timeoutMs overrides the shared window', async () => {
    const { probe } = countingProbe(Number.POSITIVE_INFINITY)
    const outcome = await awaitReadiness({
      requirements: [{ state: 'present' }, { state: 'visible', timeoutMs: 30 }],
      nodeSelector: '#a',
      signal,
      probe,
      timeoutMs: 60_000,
      sleep: instantSleep,
    })
    expect(outcome.ok).toBe(false)
    expect(outcome.state).toBe('visible')
  })

  it('respects abort: the sleep rejects and the caller sees AbortError', async () => {
    const controller = new AbortController()
    const { probe } = countingProbe(Number.POSITIVE_INFINITY)
    const wait = awaitReadiness({
      requirements: [{ state: 'present' }],
      nodeSelector: '#a',
      signal: controller.signal,
      probe,
    }) // real sleep path
    controller.abort()
    await expect(wait).rejects.toThrow()
  })

  it('confirms actionability when the final round saw every target ready-and-static', async () => {
    const outcome = await awaitReadiness({
      requirements: [{ state: 'visible' }, { state: 'enabled' }],
      nodeSelector: '#a',
      signal,
      probe: async () => ({ satisfied: true, fullyReady: true }),
      sleep: instantSleep,
    })
    expect(outcome.ok).toBe(true)
    expect(outcome.actionabilityConfirmed).toBe(true)
  })

  it('does NOT confirm when a satisfied check was not fully ready (occluded / animating)', async () => {
    // `visible` can be satisfied while the element is occluded or mid-entry:
    // the driver's pre-check must stay to wait those out.
    const outcome = await awaitReadiness({
      requirements: [{ state: 'visible' }, { state: 'enabled' }],
      nodeSelector: '#a',
      signal,
      probe: async (r) =>
        r.state === 'visible'
          ? { satisfied: true, fullyReady: false }
          : { satisfied: true, fullyReady: true },
      sleep: instantSleep,
    })
    expect(outcome.ok).toBe(true)
    expect(outcome.actionabilityConfirmed).toBeUndefined()
  })

  it('does NOT confirm when the node never observed actionability (bare present wait)', async () => {
    const outcome = await awaitReadiness({
      requirements: [{ state: 'present' }],
      nodeSelector: '#a',
      signal,
      probe: async () => ({ satisfied: true }),
      sleep: instantSleep,
    })
    expect(outcome.ok).toBe(true)
    expect(outcome.actionabilityConfirmed).toBeUndefined()
  })

  it('uses the batch round once per poll when the probe offers one', async () => {
    const round = vi.fn(async (reqs: readonly unknown[]) =>
      reqs.map(() => ({ satisfied: true, fullyReady: true })),
    )
    const probe: ReadinessProbe = Object.assign(
      async () => ({ satisfied: true }) as ReadinessCheckResult,
      { round },
    )
    const outcome = await awaitReadiness({
      requirements: [{ state: 'present' }, { state: 'visible' }, { state: 'enabled' }],
      nodeSelector: '#a',
      signal,
      probe,
      sleep: instantSleep,
    })
    expect(outcome.ok).toBe(true)
    expect(outcome.actionabilityConfirmed).toBe(true)
    // The whole triple in ONE round pass — not three sequential probes.
    expect(round).toHaveBeenCalledTimes(1)
    expect(round.mock.calls[0]?.[0]).toHaveLength(3)
  })

  it('a throwing round fails the round, not the wait', async () => {
    let calls = 0
    const probe: ReadinessProbe = Object.assign(
      async () => ({ satisfied: true }) as ReadinessCheckResult,
      {
        round: async (reqs: readonly unknown[]) => {
          calls += 1
          if (calls === 1) throw new Error('injection failed')
          return reqs.map(() => ({ satisfied: true }))
        },
      },
    )
    const outcome = await awaitReadiness({
      requirements: [{ state: 'visible' }],
      nodeSelector: '#a',
      signal,
      probe,
      sleep: instantSleep,
      timeoutMs: 5000,
    })
    // Round 1's throw reads as "not satisfied"; the next round lands. The wait
    // window still decides — a transient probe failure must not abort it.
    expect(outcome.ok).toBe(true)
    expect(calls).toBe(2)
  })

  it('confirms from the FRESHEST round when a requirement only lands later', async () => {
    // Round 1: visible lands fullyReady, enabled not yet. Round 2: only the
    // still-pending enabled is probed — and it lands ready-and-static. The
    // confirmation rides on that final observation, not on round 1's.
    let calls = 0
    const outcome = await awaitReadiness({
      requirements: [{ state: 'visible' }, { state: 'enabled' }],
      nodeSelector: '#a',
      signal,
      probe: async (r) => {
        calls += 1
        if (r.state === 'visible') return { satisfied: true, fullyReady: true }
        // enabled: not ready in round 1, fully ready in round 2.
        return calls <= 2
          ? { satisfied: false, detail: 'x', fullyReady: false }
          : { satisfied: true, fullyReady: true }
      },
      sleep: instantSleep,
    })
    expect(outcome.ok).toBe(true)
    expect(outcome.actionabilityConfirmed).toBe(true)
  })
})

describe('effectiveReadinessSpec', () => {
  it('explicit __reliability.readiness wins over the block default', () => {
    const n = node('a', 'click', {
      __reliability: { readiness: { before: [{ state: 'stable' }] } },
    })
    const spec = effectiveReadinessSpec(n, 'click', {})
    expect(spec?.before?.[0]?.state).toBe('stable')
    expect(spec?.before).toHaveLength(1)
  })

  it('falls back to the block default for interaction blocks', () => {
    const n = node('a', 'click', {})
    const spec = effectiveReadinessSpec(n, 'click', {})
    expect(spec?.before?.map((r) => r.state)).toEqual(['present', 'visible', 'enabled'])
  })

  it('returns undefined for blocks without a default and without a contract', () => {
    const n = node('a', 'webhook', {})
    expect(effectiveReadinessSpec(n, 'webhook', {})).toBeUndefined()
  })

  it('re-anchors a stored literal expectation on the step’s current value', () => {
    // Generation baked the model's placeholder into the contract snapshot; the
    // user edited the field afterwards. The stored copy must not shadow the
    // edit — the gate verifies what the step actually writes.
    const n = node('a', 'forms', {
      __reliability: { readiness: { after: [{ state: 'value-committed', value: '你好' }] } },
    })
    const spec = effectiveReadinessSpec(n, 'forms', {
      action: 'fill',
      value: '1414633563@qq.com',
    })
    expect(spec?.after?.[0]?.value).toBe('1414633563@qq.com')
  })

  it('follows the checkbox state a step will set', () => {
    const n = node('a', 'set-checkbox', {
      __reliability: { readiness: { after: [{ state: 'value-committed', value: 'true' }] } },
    })
    const spec = effectiveReadinessSpec(n, 'set-checkbox', { checked: false })
    expect(spec?.after?.[0]?.value).toBe('false')
  })

  it('keeps a {{token}} expectation for the variable resolver', () => {
    const n = node('a', 'forms', {
      __reliability: {
        readiness: { after: [{ state: 'value-committed', value: '{{noteTitle}}' }] },
      },
    })
    const spec = effectiveReadinessSpec(n, 'forms', { action: 'fill', value: 'edited' })
    expect(spec?.after?.[0]?.value).toBe('{{noteTitle}}')
  })

  it('leaves an expectation that names its own target alone', () => {
    const other = {
      state: 'value-committed' as const,
      target: { selector: '#confirm' },
      value: 'OK',
    }
    const n = node('a', 'forms', {
      __reliability: { readiness: { after: [other] } },
    })
    const spec = effectiveReadinessSpec(n, 'forms', { action: 'fill', value: 'edited' })
    expect(spec?.after?.[0]).toEqual(other)
  })

  it('leaves a hand-authored before-gate expectation alone', () => {
    // A pre-check may legitimately describe the page BEFORE the step overwrites
    // the field; only the post-action snapshot mirrors the step's own write.
    const n = node('a', 'forms', {
      __reliability: {
        readiness: { before: [{ state: 'value-committed', value: '预填内容' }] },
      },
    })
    const spec = effectiveReadinessSpec(n, 'forms', { action: 'fill', value: 'edited' })
    expect(spec?.before?.[0]?.value).toBe('预填内容')
  })

  it('does not invent an expectation for a submit', () => {
    const n = node('a', 'forms', {
      __reliability: { readiness: { after: [{ state: 'value-committed', value: '发送成功' }] } },
    })
    const spec = effectiveReadinessSpec(n, 'forms', { action: 'submit' })
    expect(spec?.after?.[0]?.value).toBe('发送成功')
  })
})

describe('prepareNodeExecution / verifyPostActionReadiness', () => {
  it('skips the wait when no probe is wired (runner without readiness)', async () => {
    const n = node('a', 'click', {})
    const outcome = await prepareNodeExecution({
      node: n,
      blockId: 'click',
      params: {},
      nodeSelector: '#a',
      signal,
    })
    expect(outcome).toEqual({ ok: true, waitedMs: 0 })
  })

  it('click blocks wait before via the default table', async () => {
    const n = node('a', 'click', {})
    const { probe, calls } = countingProbe(1)
    const outcome = await prepareNodeExecution({
      node: n,
      blockId: 'click',
      params: {},
      nodeSelector: '#a',
      signal,
      probe,
    })
    expect(outcome.ok).toBe(true)
    expect(calls()).toBe(3) // present + visible + enabled
  })

  it('fill blocks verify value-committed after', async () => {
    const n = node('a', 'forms', {})
    let observed: string | undefined
    const outcome = await verifyPostActionReadiness({
      node: n,
      blockId: 'forms',
      params: { action: 'fill', value: 'hello' },
      nodeSelector: '#email',
      signal,
      probe: async (requirement) => {
        observed = requirement.state
        return { satisfied: true }
      },
    })
    expect(outcome.ok).toBe(true)
    expect(observed).toBe('value-committed')
  })

  it('resolves a stored value-committed expectation against the run variables', async () => {
    // The contract was written at generation with the template in it; the fill
    // put the resolved text on the page. Comparing the two literally is the bug
    // that fails a step which worked.
    const n = node('a', 'forms', {
      __reliability: {
        readiness: { after: [{ state: 'value-committed', value: '{{noteTitle}}' }] },
      },
    })
    const seen: (string | undefined)[] = []
    const outcome = await verifyPostActionReadiness({
      node: n,
      blockId: 'forms',
      params: { action: 'fill', value: '手搓脚本太累 3步搞定浏览器自动化' },
      nodeSelector: '#title',
      signal,
      vars: { noteTitle: '手搓脚本太累 3步搞定浏览器自动化' },
      probe: async (requirement) => {
        seen.push(requirement.value)
        return { satisfied: requirement.value === '手搓脚本太累 3步搞定浏览器自动化' }
      },
    })
    expect(outcome.ok).toBe(true)
    expect(seen).toEqual(['手搓脚本太累 3步搞定浏览器自动化'])
  })

  it('leaves an expectation whose variable the run never produced as written', async () => {
    const n = node('a', 'forms', {
      __reliability: { readiness: { after: [{ state: 'value-committed', value: '{{missing}}' }] } },
    })
    let observed: string | undefined
    await verifyPostActionReadiness({
      node: n,
      blockId: 'forms',
      params: {},
      nodeSelector: '#title',
      signal,
      vars: { other: 'x' },
      probe: async (requirement) => {
        observed = requirement.value
        return { satisfied: true }
      },
    })
    expect(observed).toBe('{{missing}}')
  })

  it('navigation blocks verify navigation-settled after', async () => {
    const n = node('a', 'new-tab', {})
    let failedOnce = false
    const outcome = await verifyPostActionReadiness({
      node: n,
      blockId: 'new-tab',
      params: {},
      nodeSelector: '',
      signal,
      probe: async (requirement) => {
        if (requirement.state !== 'navigation-settled') return { satisfied: true }
        if (!failedOnce) {
          failedOnce = true
          return { satisfied: false, detail: '页面尚未加载完成' }
        }
        return { satisfied: true }
      },
    })
    expect(outcome.ok).toBe(true)
  })
})

describe('a hopeless observation ends the wait at once', () => {
  // Round 51 died on an event-click aimed at a hidden `input[type=file]`: pages
  // hide that control behind a styled drop zone on purpose, so the visibility wait
  // polled a condition with no chance of holding for its whole 180 s window, and
  // the repair ladder then spent six attempts re-running it. A probe may say
  // «not yet» — or «not ever». Only the second one ends the wait early, and the
  // reason it names is what makes the failure repairable.
  it('stops on the first observation and keeps its detail', async () => {
    let calls = 0
    const outcome = await awaitReadiness({
      requirements: [{ state: 'visible' }],
      nodeSelector: 'input[type="file"]',
      signal,
      probe: async () => {
        calls += 1
        return {
          satisfied: false,
          hopeless: true,
          detail: '点击目标是一个隐藏的 input[type=file]，该步骤应改用 Upload file 块',
        }
      },
      sleep: instantSleep,
      timeoutMs: 60_000,
    })
    expect(calls).toBe(1)
    expect(outcome.ok).toBe(false)
    expect(outcome.state).toBe('visible')
    expect(outcome.detail).toContain('Upload file')
  })

  it('still polls an ordinary «not yet» for the whole window', async () => {
    const { probe, calls } = countingProbe(3)
    const outcome = await awaitReadiness({
      requirements: [{ state: 'visible' }],
      nodeSelector: '#a',
      signal,
      probe,
      sleep: instantSleep,
    })
    expect(calls()).toBe(3)
    expect(outcome.ok).toBe(true)
  })
})

describe('value-committed comparison', () => {
  it('matches a control whose separators the DOM reflowed', () => {
    // The kernel reads a contenteditable as `textContent`: block structure the
    // page inserted turns the newline we wrote into no separator at all. That is
    // a committed value, not a failed fill.
    expect(valueCommittedMatches('draft', 'draft')).toBe(true)
    expect(valueCommittedMatches('标题\n\n正文第一段', '标题正文第一段')).toBe(true)
    expect(valueCommittedMatches('a  b\n', 'a b')).toBe(true)
    expect(valueCommittedMatches('draft', '  draft ')).toBe(true)
  })

  it('does not read a prefix, a different value or an empty field as committed', () => {
    expect(valueCommittedMatches('draft', 'drafting')).toBe(false)
    expect(valueCommittedMatches('a', 'ab')).toBe(false)
    expect(valueCommittedMatches('标题', '正文')).toBe(false)
    expect(valueCommittedMatches('标题', '')).toBe(false)
    expect(valueCommittedMatches('', '标题')).toBe(false)
    expect(valueCommittedMatches('', '')).toBe(true)
  })
})
