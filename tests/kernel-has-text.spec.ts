/**
 * The `:has-text` CSS qualifier and the text spec's positional pin.
 *
 * The element picker's "Include innerText" option decorates a CSS selector
 * with a trailing Playwright-style `:has-text("…")` clause, and a Text-mode
 * pin commits `matchIndex`, which `targetFrom` records as the text spec's
 * `nth`. Native `querySelectorAll` throws on the pseudo, so the kernel must
 * split and filter in JS (build-10 behavior; the version stamp tells old
 * resident kernels to re-inject). Both are pinned here against the REAL
 * kernel.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { JSDOM } from 'jsdom'
import { runOp } from '../src/inpage/kernel'
import type { Op, OpResult, Target } from '../src/lib/ops'

function makePage(html: string): void {
  const dom = new JSDOM(`<!DOCTYPE html><body>${html}</body>`, {
    url: 'https://example.test/page',
  })
  const g = globalThis as unknown as Record<string, unknown>
  g.window = dom.window
  g.self = dom.window
  g.top = dom.window
  g.document = dom.window.document
  g.location = dom.window.location
  g.HTMLElement = dom.window.HTMLElement
  g.HTMLInputElement = dom.window.HTMLInputElement
  g.HTMLButtonElement = dom.window.HTMLButtonElement
  g.HTMLAnchorElement = dom.window.HTMLAnchorElement
  g.HTMLSelectElement = dom.window.HTMLSelectElement
  g.HTMLTextAreaElement = dom.window.HTMLTextAreaElement
  g.HTMLFormElement = dom.window.HTMLElement
  g.Node = dom.window.Node
  g.Element = dom.window.Element
  g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window)
}

const countValue = (value: string): number =>
  Number(runOp({ action: 'count_elements', value } as unknown as Op).data)

describe('a CSS selector carrying a trailing :has-text clause', () => {
  beforeEach(() => {
    makePage(`
      <ul>
        <li><button class="row" data-i="1">Buy now</button></li>
        <li><button class="row" data-i="2">Sell now</button></li>
        <li><button class="row" data-i="3">Buy used</button></li>
      </ul>
    `)
  })

  it('filters the base matches by rendered text, case-insensitive substring', () => {
    expect(countValue('button.row:has-text("Buy")')).toBe(2)
    expect(countValue('button.row:has-text("buy NOW")')).toBe(1)
    expect(countValue('button.row:has-text("gone")')).toBe(0)
  })

  it('counts every row without throwing when the base alone would', () => {
    // The failure this guards: build-9 handed the whole string to
    // querySelectorAll, which rejects the unknown pseudo as 0 matches.
    expect(countValue('.row')).toBe(3)
    expect(countValue('.row:has-text("now")')).toBe(2)
  })

  it('resolves an action through a css spec with the qualifier', () => {
    const target: Target = {
      primary: { how: 'css', value: 'button.row:has-text("Sell")' },
      fallbacks: [],
    }
    const result = runOp({
      action: 'get_attribute',
      target,
      attribute: 'data-i',
    } as unknown as Op) as OpResult
    if (!result.ok) throw new Error(`kernel said: ${result.error ?? 'unknown'}`)
    expect(result.data).toBe('2')
  })

  it('unescapes quoted needles', () => {
    makePage('<p id="a">Say "hi" loudly</p><p id="b">quiet</p>')
    expect(countValue('p:has-text("Say \\"hi\\"")')).toBe(1)
  })
})

describe('a text spec pinned to one of several identical texts', () => {
  beforeEach(() => {
    makePage(`
      <ul>
        <li><button class="dup" data-i="1">Buy</button></li>
        <li><button class="dup" data-i="2">Buy</button></li>
        <li><button class="dup" data-i="3">Buy</button></li>
      </ul>
    `)
  })

  const readNth = (nth: number): unknown => {
    const target: Target = { primary: { how: 'text', value: 'Buy', nth }, fallbacks: [] }
    const result = runOp({
      action: 'get_attribute',
      target,
      attribute: 'data-i',
    } as unknown as Op) as OpResult
    if (!result.ok) throw new Error(`kernel said: ${result.error ?? 'unknown'}`)
    return result.data
  }

  it('selects the nth text match, so the picker pin replays the same element', () => {
    expect(readNth(0)).toBe('1')
    expect(readNth(1)).toBe('2')
    expect(readNth(2)).toBe('3')
  })

  it('fails when fewer texts than the pin are on the page', () => {
    makePage('<button data-i="1">Buy</button>')
    const target: Target = { primary: { how: 'text', value: 'Buy', nth: 2 }, fallbacks: [] }
    const result = runOp({ action: 'count_elements', target } as unknown as Op)
    expect(result.ok).toBe(true)
    expect(result.data).toBe(1)
  })
})
