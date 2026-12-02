/**
 * The kernel's actionability probe reports `animating` (src/inpage/kernel.ts).
 *
 * The driver's pre-action stability sampling exists to wait out an element
 * whose rect is still MOVING (an entry transition mid-flight). The probe now
 * answers that directly: a running animation on the element or its ancestors
 * whose keyframes touch geometry. The driver fast-paths a ready-and-static
 * element on this field, so the kernel must not report `false` for an element
 * that is mid-animation — and must not report `true` for an unrelated spinner
 * or a pure-opacity fade, which would veto the fast path forever.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { JSDOM } from 'jsdom'
import { runOp } from '../src/inpage/kernel'
import type { Op, Target } from '../src/lib/ops'

let dom: JSDOM

function makePage(): void {
  dom = new JSDOM(
    `<!DOCTYPE html><body>
      <div id="wrap"><button id="btn">Go</button></div>
    </body>`,
    { url: 'https://example.test/', pretendToBeVisual: true },
  )
  const g = globalThis as unknown as Record<string, unknown>
  g.window = dom.window
  g.self = dom.window
  g.top = dom.window
  g.document = dom.window.document
  g.location = dom.window.location
  g.HTMLElement = dom.window.HTMLElement
  g.HTMLInputElement = dom.window.HTMLInputElement
  g.HTMLButtonElement = dom.window.HTMLButtonElement
  g.MouseEvent = dom.window.MouseEvent
  g.PointerEvent = dom.window.PointerEvent
  g.Event = dom.window.Event
  g.Node = dom.window.Node
  g.Element = dom.window.Element
  g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window)
}

/** Install a getAnimations stub returning one running animation per element. */
function animate(el: Element, property: string | null, playState = 'running'): void {
  const stub = () =>
    property === null
      ? []
      : [
          {
            playState,
            effect: { getKeyframes: () => [{ property }, { property }] },
          },
        ]
  ;(el as unknown as Record<string, unknown>)['getAnimations'] = stub
}

const cssTarget = (selector: string): Target => ({
  primary: { how: 'css', value: selector },
  fallbacks: [],
})

function probe(selector: string): Record<string, unknown> | undefined {
  const result = runOp({ action: 'actionability', target: cssTarget(selector) } as Op)
  return result.data as Record<string, unknown> | undefined
}

beforeEach(() => {
  makePage()
})

describe('kernel actionability animating field', () => {
  it('is present on every actionability answer', () => {
    const data = probe('#btn')
    expect(data).toBeTruthy()
    expect(typeof data!.animating).toBe('boolean')
  })

  it('is false when nothing on the chain animates', () => {
    const data = probe('#btn')
    expect(data!.animating).toBe(false)
  })

  it('is true for a running geometry animation on the element itself', () => {
    animate(dom.window.document.getElementById('btn')!, 'transform')
    const data = probe('#btn')
    expect(data!.animating).toBe(true)
  })

  it('is true for a geometry animation on an ANCESTOR (a sliding container)', () => {
    animate(dom.window.document.getElementById('wrap')!, 'height')
    const data = probe('#btn')
    expect(data!.animating).toBe(true)
  })

  it('is false for a pure-opacity fade (the rect is not moving)', () => {
    animate(dom.window.document.getElementById('btn')!, 'opacity')
    const data = probe('#btn')
    expect(data!.animating).toBe(false)
  })

  it('is false for a finished animation (playState is not running)', () => {
    animate(dom.window.document.getElementById('btn')!, 'transform', 'finished')
    const data = probe('#btn')
    expect(data!.animating).toBe(false)
  })
})

describe('kernel readiness_probe op', () => {
  function batch(selector: string): Record<string, unknown> | undefined {
    const result = runOp({
      action: 'readiness_probe',
      target: cssTarget(selector),
    } as Op)
    return result.data as Record<string, unknown> | undefined
  }

  it('answers count + actionability facts in one shot', () => {
    const data = batch('#btn')
    expect(data).toBeTruthy()
    expect(data!.count).toBe(1)
    expect(typeof data!.state).toBe('string')
    expect(typeof data!.visible).toBe('boolean')
    expect(typeof data!.enabled).toBe('boolean')
    expect(typeof data!.animating).toBe('boolean')
  })

  it('reports count 0 + missing for an absent element', () => {
    const data = batch('#nope')
    expect(data!.count).toBe(0)
    expect(data!.state).toBe('missing')
  })

  it('counts matches WITHOUT resolving: a multi-match target still answers', () => {
    dom.window.document.body.insertAdjacentHTML(
      'beforeend',
      '<button class="dup">a</button><button class="dup">b</button>',
    )
    const data = batch('.dup')
    // The count is the lenient question ("is it there"); a strict resolve
    // refusal must never read as "absent" — see element_exists.
    expect(data!.count).toBe(2)
  })

  it('animating rides through the batch path too', () => {
    animate(dom.window.document.getElementById('btn')!, 'height')
    const data = batch('#btn')
    expect(data!.animating).toBe(true)
  })
})
