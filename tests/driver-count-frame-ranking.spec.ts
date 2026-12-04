/**
 * Cross-frame pick for `count_elements` (src/background/driver.ts).
 *
 * Both `element_exists` and `count_elements` answer `found: true` even for a
 * zero count — "a count is an answer, not a match verdict". With a plain
 * found/ok/topFrame score that made the TOP frame's 0 beat an iframe's real
 * matches, so a `loop-elements` block on a page whose items live in a frame
 * reported "0 iterations" while the elements were there.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { countElements, elementSelectorAt } from '../src/background/driver'

const TAB = { id: 61, windowId: 1, url: 'https://comments.example.test/post/1' }
const TOP_FRAME = 0
const IFRAME = 4

type Injection = { frameId: number; result: unknown }

function installChrome(perFrame: Record<number, unknown>): void {
  const executeScript = vi.fn(async (inj: { target: { frameIds?: number[] } }) => {
    const frameIds = inj.target.frameIds
    const out: Injection[] = []
    for (const [rawFrameId, result] of Object.entries(perFrame)) {
      const frameId = Number(rawFrameId)
      if (frameIds && !frameIds.includes(frameId)) continue
      out.push({ frameId, result })
    }
    return out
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
}

afterEach(() => {
  delete (globalThis as { chrome?: unknown }).chrome
})

describe('count_elements cross-frame ranking', () => {
  it('reports the iframe count, not the top frame’s 0', async () => {
    installChrome({
      [TOP_FRAME]: { ok: true, found: true, isTopFrame: true, data: 0 },
      [IFRAME]: { ok: true, found: true, isTopFrame: false, data: 3 },
    })
    await expect(countElements('.comment-item', undefined, undefined)).resolves.toBe(3)
  })

  it('keeps the top frame answer when every frame is 0', async () => {
    installChrome({
      [TOP_FRAME]: { ok: true, found: true, isTopFrame: true, data: 0 },
      [IFRAME]: { ok: true, found: true, isTopFrame: false, data: 0 },
    })
    await expect(countElements('.comment-item', undefined, undefined)).resolves.toBe(0)
  })

  it('resolves loop-element selectors in the frame that hosts them', async () => {
    installChrome({
      [TOP_FRAME]: { ok: true, found: false, isTopFrame: true, error: 'out of range' },
      [IFRAME]: { ok: true, found: true, isTopFrame: false, data: 'div.comment-item' },
    })
    await expect(elementSelectorAt('.comment-item', 0, undefined, undefined)).resolves.toBe(
      'div.comment-item',
    )
  })
})
