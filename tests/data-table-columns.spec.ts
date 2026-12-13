/**
 * The workflow-level data-table column list (Automa's dataColumns) and the run
 * seeding it depends on.
 *
 * Two failures these rules prevent: a column defined in the panel vanishing on the
 * next save (the storage whitelist drops unknown keys), and a run whose table has
 * no rows for a defined column — which makes loop-data and export-data report an
 * empty result for a column the user can plainly see in the editor.
 */
import { describe, expect, it } from 'vitest'
import {
  mergeColumnNames,
  normalizeColumnNames,
  seedDataColumnsIntoBag,
} from '../src/lib/workflow/data-table'
import { asWorkflow } from '../src/lib/workflow/storage'
import type { Workflow } from '../src/lib/workflow/types'

const base = {
  id: 'wf1',
  name: 'Table',
  createdAt: 1,
  updatedAt: 1,
  drawflow: { nodes: [], edges: [] },
} as unknown as Workflow

describe('mergeColumnNames', () => {
  it('unions manual columns first, then scanned ones', () => {
    expect(mergeColumnNames(['price', 'title'], ['title', 'link'])).toEqual([
      'price',
      'title',
      'link',
    ])
  })

  it('trims, drops blanks and dedupes', () => {
    expect(mergeColumnNames([' price ', ''], ['price', '  '])).toEqual(['price'])
  })

  it('tolerates a missing manual list', () => {
    expect(mergeColumnNames(undefined, ['a'])).toEqual(['a'])
  })
})

describe('normalizeColumnNames', () => {
  it('keeps the first-seen order while canonicalizing names', () => {
    expect(normalizeColumnNames(['b', ' a ', 'a', '', 'c'])).toEqual(['b', 'a', 'c'])
  })
})

describe('seedDataColumnsIntoBag', () => {
  it('creates the first row so a defined column exists before any writer runs', () => {
    const bag: Record<string, unknown> = {}
    seedDataColumnsIntoBag(bag, ['price', 'title'])
    expect(bag.dataTable).toEqual([{ price: '', title: '' }])
  })

  it('adds missing keys to rows the caller already supplied', () => {
    const bag: Record<string, unknown> = { dataTable: [{ price: '9' }, { title: 'x' }] }
    seedDataColumnsIntoBag(bag, ['price', 'title'])
    expect(bag.dataTable).toEqual([
      { price: '9', title: '' },
      { price: '', title: 'x' },
    ])
  })

  it('leaves a non-array dataTable alone: it is a variable the user owns', () => {
    const bag: Record<string, unknown> = { dataTable: 'notes' }
    seedDataColumnsIntoBag(bag, ['price'])
    expect(bag.dataTable).toBe('notes')
  })

  it('does nothing without a column list, so untouched workflows keep their shape', () => {
    const bag: Record<string, unknown> = {}
    seedDataColumnsIntoBag(bag, undefined)
    seedDataColumnsIntoBag(bag, [])
    expect(bag.dataTable).toBeUndefined()
  })
})

describe('asWorkflow keeps dataColumns', () => {
  it('normalizes the stored list instead of dropping it', () => {
    const stored = asWorkflow({ ...base, dataColumns: [' price ', 'price', '', 7, 'link'] })
    expect(stored?.dataColumns).toEqual(['price', 'link'])
  })

  it('omits the key for a workflow that never defined columns', () => {
    expect(asWorkflow(base)?.dataColumns).toBeUndefined()
  })

  it('drops a non-array value rather than persisting garbage', () => {
    expect(asWorkflow({ ...base, dataColumns: 'price' })?.dataColumns).toBeUndefined()
  })
})
