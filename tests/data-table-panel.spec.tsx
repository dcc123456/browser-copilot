// @vitest-environment jsdom
/**
 * The column schema reaching the user: the Data table panel edits it, and the
 * block forms that name a column suggest it.
 *
 * The panel is the only place a column is created, so a form field that never
 * receives the list means the whole feature is missing. Automa's behaviour is
 * mirrored on both sides: the panel owns the names, the forms offer them as
 * suggestions while still accepting a typed name, and delete-data gets a real
 * dropdown.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, createElement, useState, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import DataTablePanel from '../src/workflow-editor/ui/DataTablePanel'
import EditDeleteData from '../src/workflow-editor/blocks/batchC/EditDeleteData'
import { SaveToTable } from '../src/workflow-editor/blocks/batchC/shared'
import {
  DataTableColumnsProvider,
  useColumnList,
} from '../src/workflow-editor/blocks/shared/ColumnsContext'
import { TextInput } from '../src/workflow-editor/blocks/shared/Field'
import { EDITOR_STRINGS } from '../src/workflow-editor/i18n'
import { EditorLocaleContext, makeEditorLocale } from '../src/workflow-editor/locale-context'
import type { DataTableUsage } from '../src/workflow-editor/data-table-usage'

beforeAll(() => {
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
})

const roots: Root[] = []
let commits: string[][] = []

function translate(key: string): string {
  return (EDITOR_STRINGS.en as Record<string, string>)[key] ?? key
}

function mount(element: ReactElement): void {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => {
    root.render(
      createElement(EditorLocaleContext.Provider, {
        value: makeEditorLocale('en', translate),
        children: element,
      }),
    )
  })
}

/**
 * The panel is a controlled list in the editor (App owns `workflow.dataColumns`),
 * so the test owns it too: a rename has to be visible on the next render before
 * the blur-time normalization can be checked.
 */
function PanelHarness({ initial, scanned }: { initial: string[]; scanned?: string[] }) {
  const [columns, setColumns] = useState(initial)
  const usage: DataTableUsage = { columns: scanned ?? [], writers: [], readers: [] }
  return createElement(DataTablePanel, {
    open: true,
    onClose: () => {},
    usage,
    onFocusNode: () => {},
    columns,
    onColumns: (next: string[]) => {
      commits.push(next)
      setColumns(next)
    },
  })
}

function click(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

function typeInput(el: HTMLInputElement, value: string): void {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const buttonByText = (text: string): HTMLButtonElement => {
  const found = [...document.body.querySelectorAll('button')].find((b) =>
    b.textContent?.includes(text),
  )
  if (!found) throw new Error(`no button labelled "${text}"`)
  return found
}

/** The delete-data target dropdown, told from the row's "Data from" select by its [All columns] entry. */
function columnSelect(): HTMLSelectElement {
  const select = [...document.body.querySelectorAll('select')].find((candidate) =>
    [...candidate.options].some((o) => o.value === '[all]'),
  )
  if (!select) throw new Error('no column dropdown')
  return select
}

beforeEach(() => {
  commits = []
})

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ''
})

describe('DataTablePanel column editor', () => {
  it('lists the defined columns as editable fields', () => {
    mount(createElement(PanelHarness, { initial: ['price', 'title'] }))
    const values = [...document.body.querySelectorAll('input')].map((input) => input.value)
    expect(values).toEqual(expect.arrayContaining(['price', 'title']))
  })

  it('adds a trimmed name and refuses a blank draft', () => {
    mount(createElement(PanelHarness, { initial: ['price'] }))
    const draft = document.body.querySelector('input')!
    const add = buttonByText('Add column')
    expect(add.disabled).toBe(true)

    typeInput(draft, '  title  ')
    click(add)
    expect(commits.at(-1)).toEqual(['price', 'title'])
    expect(document.body.querySelector('input')!.value).toBe('')
  })

  it('removes one column and keeps the rest in order', () => {
    mount(createElement(PanelHarness, { initial: ['price', 'title'] }))
    click(document.body.querySelector('button[title="Remove column"]')!)
    expect(commits.at(-1)).toEqual(['title'])
  })

  it('normalizes a rename on blur instead of leaving padding or duplicates', () => {
    mount(createElement(PanelHarness, { initial: ['price', 'title'] }))
    const field = [...document.body.querySelectorAll('input')].find((i) => i.value === 'price')!
    typeInput(field, ' cost ')
    act(() => {
      // React maps onBlur to focusout, so a plain (non-bubbling) blur never reaches it.
      field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    })
    expect(commits.at(-1)).toEqual(['cost', 'title'])
  })

  it('adopts a column a block named but the panel never defined', () => {
    mount(createElement(PanelHarness, { initial: ['price'], scanned: ['link'] }))
    click(buttonByText('link'))
    expect(commits.at(-1)).toEqual(['price', 'link'])
  })
})

describe('column fields in block forms', () => {
  function Suggest() {
    const list = useColumnList()
    return <TextInput value="" onChange={() => {}} list={list} noSlash />
  }

  const deleteData = (defined: string[], stored: string) => (
    <DataTableColumnsProvider columns={defined}>
      <EditDeleteData
        blockId="delete-data"
        data={{ blockId: 'delete-data', deleteList: [{ type: 'table', columnId: stored }] }}
        onChange={() => {}}
      />
    </DataTableColumnsProvider>
  )

  it('binds a text field to the shared datalist once columns exist', () => {
    mount(
      <DataTableColumnsProvider columns={['price', 'title']}>
        <Suggest />
      </DataTableColumnsProvider>,
    )
    expect(document.body.querySelector('input[list]')?.getAttribute('list')).toBe('bc-data-columns')
    const options = [...document.body.querySelectorAll('datalist#bc-data-columns option')]
    expect(options.map((o) => o.getAttribute('value'))).toEqual(['price', 'title'])
  })

  it('stays a plain input with no columns, so untouched forms render as before', () => {
    mount(
      <DataTableColumnsProvider columns={[]}>
        <Suggest />
      </DataTableColumnsProvider>,
    )
    expect(document.body.querySelector('input[list]')).toBeNull()
    expect(document.body.querySelector('datalist')).toBeNull()
  })

  it('gives delete-data a real dropdown of the defined columns', () => {
    mount(deleteData(['price', 'title'], 'price'))
    const select = columnSelect()
    expect([...select.options].map((o) => o.value)).toEqual(['[all]', 'price', 'title'])
    expect(select.value).toBe('price')
  })

  it('keeps a stored column that the panel later dropped visible in that dropdown', () => {
    mount(deleteData(['title'], 'price'))
    const select = columnSelect()
    expect([...select.options].map((o) => o.value)).toEqual(['[all]', 'price', 'title'])
    expect(select.value).toBe('price')
  })

  it('suggests the list in the shared insert-to-table row', () => {
    mount(
      <DataTableColumnsProvider columns={['price']}>
        <SaveToTable
          data={{ blockId: 'sort-data', saveData: true, dataColumn: '' }}
          onChange={() => {}}
        />
      </DataTableColumnsProvider>,
    )
    expect(document.body.querySelector('input[list="bc-data-columns"]')).not.toBeNull()
  })
})
