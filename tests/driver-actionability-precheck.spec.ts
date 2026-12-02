/**
 * Driver pre-action sampling cost (src/background/driver.ts).
 *
 * The pre-check used to spend TWO actionability injections + a fixed 120 ms on
 * every interaction op, even when the element was simply there and still. The
 * kernel now reports `animating` (a running geometry animation on the element's
 * own chain), so a ready-and-static element goes after ONE sample; and when the
 * engine's readiness gate already confirmed the same target, the op carries
 * `skipActionabilityPrecheck` and the pre-check is skipped entirely.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execOnActiveTab } from '../src/background/driver'
import type { Op, Target } from '../src/lib/ops'

const TAB = { id: 41, windowId: 1, url: 'https://register.example.test/signup' }

const cssTarget = (selector: string): Target => ({
  primary: { how: 'css', value: selector },
  fallbacks: [],
})

let executeScript: ReturnType<typeof vi.fn>
let tabIdSeed = 41

/** Actionability probe result with the given state/animating facts. */
function probeResult(state: 'ready' | 'blocked' | 'missing', animating: boolean) {
  return {
    ok: true,
    found: state !== 'missing',
    isTopFrame: true,
    data: {
      state,
      visible: state !== 'missing',
      enabled: state !== 'missing',
      occluded: false,
      animating,
      rect: { x: 10, y: 20, w: 100, h: 30 },
    },
  }
}

const OP_RESULT = { ok: true, found: true, isTopFrame: true }

/**
 * Install a chrome stub whose executeScript answers the actionability probe
 * with `probe` and every other op with a plain success, recording the action
 * of each injection so the test can count probe round trips.
 */
function installChrome(probe: () => unknown): { actions: string[] } {
  const actions: string[] = []
  executeScript = vi.fn((opts: { args?: unknown[] }) => {
    const op = opts.args?.[0] as Op | undefined
    const action = op?.action ?? 'unknown'
    actions.push(action)
    return Promise.resolve(
      action === 'actionability' ? [{ result: probe() }] : [{ result: OP_RESULT }],
    )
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
  return { actions }
}

const probeCount = (actions: string[]): number =>
  actions.filter((a) => a === 'actionability').length

beforeEach(() => {
  TAB.id = tabIdSeed++
})

afterEach(() => {
  delete (globalThis as { chrome?: unknown }).chrome
})

describe('execOnActiveTab actionability pre-check', () => {
  it('samples ONCE when the element is ready and not animating', async () => {
    const { actions } = installChrome(() => probeResult('ready', false))
    const result = await execOnActiveTab(
      { action: 'click', target: cssTarget('#submit') },
      undefined,
      TAB.id,
    )
    expect(result.ok).toBe(true)
    // One probe + the real op — the second sample and its 120 ms are gone.
    expect(probeCount(actions)).toBe(1)
    expect(actions.filter((a) => a === 'click')).toHaveLength(1)
  })

  it('keeps the two-sample stability check while the element animates', async () => {
    const { actions } = installChrome(() => probeResult('ready', true))
    const result = await execOnActiveTab(
      { action: 'click', target: cssTarget('#submit') },
      undefined,
      TAB.id,
    )
    expect(result.ok).toBe(true)
    // Ready-but-moving: the rect must be seen stable across two samples.
    expect(probeCount(actions)).toBe(2)
  })

  it('skips the pre-check entirely when the readiness gate confirmed the target', async () => {
    const { actions } = installChrome(() => probeResult('ready', false))
    const result = await execOnActiveTab(
      { action: 'click', target: cssTarget('#submit'), skipActionabilityPrecheck: true },
      undefined,
      TAB.id,
    )
    expect(result.ok).toBe(true)
    expect(probeCount(actions)).toBe(0)
  })

  it('still waits for a blocked element (no fast path on non-ready states)', async () => {
    let probes = 0
    const { actions } = installChrome(() => {
      probes += 1
      // First sample occluded, second ready: the loop must re-observe.
      return probes === 1 ? probeResult('blocked', false) : probeResult('ready', false)
    })
    const result = await execOnActiveTab(
      { action: 'click', target: cssTarget('#submit') },
      undefined,
      TAB.id,
    )
    expect(result.ok).toBe(true)
    expect(probeCount(actions)).toBeGreaterThanOrEqual(2)
  })
})
