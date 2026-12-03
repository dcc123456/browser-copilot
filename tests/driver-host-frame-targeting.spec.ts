/**
 * Host-frame targeting for waitFor-armed ops (src/background/driver.ts).
 *
 * The kernel's waitForSelector loop polls the FULL window in every frame that
 * lacks the element, and executeScript({allFrames:true}) resolves only when ALL
 * frames settle — so one ad iframe made every interaction step burn the whole
 * wait budget (~2 s) regardless of how fast the real frame acted. The driver
 * now discovers the hosting frame with a no-wait element_exists probe and runs
 * the op in that frame only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { execOnActiveTab } from '../src/background/driver'
import type { Op, Target } from '../src/lib/ops'

const TAB = { id: 51, windowId: 1, url: 'https://shop.example.test/checkout' }
const TOP_FRAME = 0
const AD_FRAME = 3

const cssTarget = (selector: string): Target => ({
  primary: { how: 'css', value: selector },
  fallbacks: [],
})

type Injection = { frameId: number; result: unknown }

interface StubOptions {
  /** frameId → element count for the element_exists probe. */
  counts: Record<number, number>
  /** frames whose probe returns no result (kernel not resident). */
  cold?: number[]
  /** make only the element_exists discovery reject. */
  failDiscovery?: boolean
}

function installChrome(opts: StubOptions): {
  calls: Array<{ target: unknown; action?: string; waitFor?: number }>
} {
  const calls: Array<{ target: unknown; action?: string; waitFor?: number }> = []
  const executeScript = vi.fn((inj: { target: unknown; args?: unknown[] }) => {
    const op = inj.args?.[0] as Op | undefined
    calls.push({ target: inj.target, action: op?.action, waitFor: op?.waitFor })
    if (op?.action === 'element_exists') {
      if (opts.failDiscovery) return Promise.reject(new Error('discovery exploded'))
      const results: Injection[] = []
      for (const [frameId, count] of Object.entries(opts.counts)) {
        results.push({
          frameId: Number(frameId),
          result: {
            ok: true,
            found: count > 0,
            isTopFrame: Number(frameId) === TOP_FRAME,
            data: count,
          },
        })
      }
      for (const frameId of opts.cold ?? []) results.push({ frameId, result: undefined })
      return Promise.resolve(results)
    }
    return Promise.resolve([
      {
        frameId: TOP_FRAME,
        result: { ok: true, found: true, isTopFrame: true },
      },
    ])
  })
  const on = () => ({ addListener: vi.fn(), removeListener: vi.fn() })
  ;(globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      id: 'test',
      getURL: (p: string) => `chrome-extension://test/${p}`,
      lastError: undefined,
    },
    tabs: {
      get: vi.fn(async (id: number) => (id === TAB.id ? TAB : undefined)),
      query: vi.fn(async () => [TAB]),
      onActivated: on(),
      onUpdated: on(),
      onRemoved: on(),
    },
    windows: {
      get: vi.fn(async (id: number) => ({ id, type: 'normal', focused: true })),
      onRemoved: on(),
      onFocusChanged: on(),
    },
    scripting: { executeScript, insertCSS: vi.fn(), removeCSS: vi.fn() },
    storage: {
      local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
      session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
    },
    debugger: {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand: vi.fn(async () => ({})),
      onDetach: on(),
      onEvent: on(),
    },
  }
  return { calls }
}

afterEach(() => {
  delete (globalThis as { chrome?: unknown }).chrome
})

describe('host-frame targeting', () => {
  it('runs a waitFor-armed op in the hosting frame only', async () => {
    const { calls } = installChrome({ counts: { [TOP_FRAME]: 1, [AD_FRAME]: 0 } })
    const result = await execOnActiveTab(
      { action: 'click', target: cssTarget('#buy'), waitFor: 2000 },
      undefined,
      TAB.id,
    )
    expect(result.ok).toBe(true)
    // call 0: actionability pre-check (allFrames, no wait — immediate answers)
    // call 1: element_exists discovery (allFrames)
    // call 2: the op — ONLY the top frame, never the ad frame.
    expect(calls.map((c) => c.action)).toEqual(['actionability', 'element_exists', 'click'])
    expect(calls[2]?.target).toEqual({ tabId: TAB.id, frameIds: [TOP_FRAME] })
  })

  it('keeps the genuine render window armed when the target is absent everywhere', async () => {
    const { calls } = installChrome({ counts: { [TOP_FRAME]: 0, [AD_FRAME]: 0 } })
    const started = Date.now()
    await execOnActiveTab(
      { action: 'click', target: cssTarget('#buy'), waitFor: 2000 },
      undefined,
      TAB.id,
    )
    // Absent in every frame right now: the op keeps the plain allFrames path
    // with its wait armed — that is the page's chance to render, not the
    // driver polling for nothing. Discovery must not add its own sleep loop.
    const opCall = calls.find((c) => c.action === 'click')
    expect(opCall?.target).toEqual({ tabId: TAB.id, allFrames: true })
    expect(opCall?.waitFor).toBe(2000)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('falls back to the plain allFrames injection when discovery fails', async () => {
    const { calls } = installChrome({ counts: {}, failDiscovery: true })
    await execOnActiveTab(
      { action: 'click', target: cssTarget('#buy'), waitFor: 2000 },
      undefined,
      TAB.id,
    )
    const opCall = calls.find((c) => c.action === 'click')
    expect(opCall?.target).toEqual({ tabId: TAB.id, allFrames: true })
    // The wait stays armed on the fallback path — discovery gave up, the
    // kernel's own poll is the only chance left.
    expect(opCall?.waitFor).toBe(2000)
  })

  it('leaves non-waited ops untouched (no discovery round trip)', async () => {
    const { calls } = installChrome({ counts: { [TOP_FRAME]: 1, [AD_FRAME]: 0 } })
    await execOnActiveTab({ action: 'get_attribute', target: cssTarget('#buy') }, undefined, TAB.id)
    expect(calls.map((c) => c.action)).toEqual(['get_attribute'])
  })
})
