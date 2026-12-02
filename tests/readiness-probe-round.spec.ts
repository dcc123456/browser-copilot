/**
 * The real driver probe's batch path (run-workflow `createDriverReadinessProbe`).
 *
 * The element before-wait — present ∧ visible ∧ enabled on ONE target — used to
 * cost three sequential `execOnActiveTab` injections per poll round. The kernel
 * now answers all of it from one `readiness_probe` observation, and `probe.round`
 * batches a whole round's pending requirements into one injection per distinct
 * target. These tests pin the injection count (the user-visible win) and that
 * the per-state verdicts (fullyReady, fileInput hopeless, details) survive the
 * batching unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Op, Target } from '../src/lib/ops'
import type { ReadinessRequirement } from '../src/lib/workflow/readiness'

const driver = vi.hoisted(() => ({
  countElements: vi.fn(async () => 0),
  elementSelectorAt: vi.fn(async () => ''),
  execJsOnActiveTab: vi.fn(async () => ({ ok: true, data: undefined })),
  execOnActiveTab: vi.fn(),
  resolveAutomationTab: vi.fn(async () => ({ id: 7 })),
}))
vi.mock('../src/background/driver', () => driver)

import { createDriverReadinessProbe } from '../src/background/workflow-engine/run-workflow'

const target: Target = { primary: { how: 'css', value: '#email' }, fallbacks: [] }
const signal = new AbortController().signal

const facts = {
  count: 1,
  state: 'ready',
  visible: true,
  enabled: true,
  occluded: false,
  fileInput: false,
  animating: false,
  rect: { x: 0, y: 0, w: 10, h: 10 },
}

const triple: ReadinessRequirement[] = [
  { state: 'present' },
  { state: 'visible' },
  { state: 'enabled' },
]

beforeEach(() => {
  driver.execOnActiveTab.mockReset().mockResolvedValue({ ok: true, found: true, data: facts })
  driver.resolveAutomationTab.mockClear()
})

describe('createDriverReadinessProbe.round', () => {
  it('answers the element triple with ONE injection, verdicts intact', async () => {
    const probe = createDriverReadinessProbe(signal)
    expect(probe.round).toBeTruthy()
    const results = await probe.round!(triple, '#email', signal, target)
    expect(results).toHaveLength(3)
    expect(results.every((r) => r.satisfied)).toBe(true)
    // present carries no driver-skip verdict (it never observed actionability);
    // visible/enabled do, because the element is ready-and-static.
    expect(results[0]?.fullyReady).toBeUndefined()
    expect(results[1]?.fullyReady).toBe(true)
    expect(results[2]?.fullyReady).toBe(true)
    const actions = driver.execOnActiveTab.mock.calls.map((c) => (c[0] as Op).action)
    expect(actions).toEqual(['readiness_probe'])
  })

  it('falls back to the single path for non-batchable states, order kept', async () => {
    const probe = createDriverReadinessProbe(signal)
    const results = await probe.round!(
      [{ state: 'visible' }, { state: 'data-ready' }, { state: 'present' }],
      '#email',
      signal,
      target,
    )
    expect(results).toHaveLength(3)
    expect(results[0]?.satisfied).toBe(true)
    // data-ready fails open with its explanation, no injection spent on it.
    expect(results[1]?.satisfied).toBe(true)
    expect(results[1]?.detail).toContain('无法观测')
    expect(results[2]?.satisfied).toBe(true)
    expect(driver.execOnActiveTab).toHaveBeenCalledTimes(1)
  })

  it('carries the fileInput hopeless verdict through the batch', async () => {
    driver.execOnActiveTab.mockResolvedValue({
      ok: true,
      found: true,
      data: { ...facts, state: 'blocked', visible: false, fileInput: true },
    })
    const probe = createDriverReadinessProbe(signal)
    const results = await probe.round!([{ state: 'visible' }], '#file', signal, target)
    expect(results[0]?.satisfied).toBe(false)
    expect(results[0]?.hopeless).toBe(true)
  })

  it('single probe for present/visible/enabled also uses the one-shot op', async () => {
    const probe = createDriverReadinessProbe(signal)
    const check = await probe({ state: 'visible' }, '#email', signal, target)
    expect(check.satisfied).toBe(true)
    expect(check.fullyReady).toBe(true)
    const actions = driver.execOnActiveTab.mock.calls.map((c) => (c[0] as Op).action)
    expect(actions).toEqual(['readiness_probe'])
  })
})
