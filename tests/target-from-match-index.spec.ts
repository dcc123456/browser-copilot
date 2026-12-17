/**
 * The picker's text pin reaches the kernel spec.
 *
 * A Text-mode pick of one of several identical texts commits `matchIndex`
 * (0-based) alongside the text; `targetFrom` must turn it into the text spec's
 * `nth` — the kernel's existing positional path — so replay resolves the same
 * element the user aimed at. An absent, negative, null (editor clear) or
 * non-numeric pin must leave the spec unpinned, because `Number(null)` is 0
 * and a silent pin to the first match would click the wrong row.
 */
import { describe, expect, it } from 'vitest'
import { targetFrom } from '../src/background/workflow-engine/executors'

const textTarget = (data: Record<string, unknown>) => targetFrom({ findBy: 'text', ...data })

describe('targetFrom: the text pin', () => {
  it('records matchIndex as the text spec nth', () => {
    const target = textTarget({ selector: 'Buy', matchIndex: 2 })
    expect(target.primary).toEqual({ how: 'text', value: 'Buy', nth: 2 })
  })

  it('keeps nth 0 as a real pin', () => {
    const target = textTarget({ selector: 'Buy', matchIndex: 0 })
    expect(target.primary.nth).toBe(0)
  })

  it('leaves the spec unpinned without a matchIndex', () => {
    expect(textTarget({ selector: 'Buy' }).primary).toEqual({ how: 'text', value: 'Buy' })
  })

  it('treats the editor clear (null) and junk as no pin', () => {
    for (const pin of [null, undefined, -1, '2', {}]) {
      expect(textTarget({ selector: 'Buy', matchIndex: pin }).primary.nth).toBeUndefined()
    }
  })

  it('still folds the rich target into fallbacks, minus the same text spec', () => {
    const target = textTarget({
      selector: 'Buy',
      matchIndex: 1,
      target: {
        primary: { how: 'css', value: 'li:nth-of-type(2) button' },
        fallbacks: [{ how: 'text', value: 'Buy' }],
      },
    })
    expect(target.primary.nth).toBe(1)
    // The duplicate bare text fallback would resolve first-of-many; the css
    // fallback survives.
    expect(target.fallbacks).toEqual([{ how: 'css', value: 'li:nth-of-type(2) button' }])
  })
})
