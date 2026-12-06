// @vitest-environment jsdom
/**
 * The `/` dynamic-variable menu inside a block parameter field.
 *
 * The graph rules themselves are pinned in `var-suggestions.spec.ts`; this file
 * is about the field half — when the menu opens, what a pick writes, and what
 * must never appear on screen:
 *
 * 1. a `/` at the caret (start or after whitespace) opens it, and ordinary text
 *    containing a slash (`https://`, `3/4`, `src/lib`) does not;
 * 2. arrows move the highlight, Enter picks, and the field receives the
 *    `{{reference}}` with the `/term` replaced;
 * 3. a mouse pick prevents default so the field keeps focus and its own
 *    blur-validation cannot overwrite the pick;
 * 4. an IME composition owns Enter — the menu neither opens nor picks mid-composition;
 * 5. `noSlash` (the name-defining fields) never opens it;
 * 6. a credential row shows `label · fieldKey` ONLY: the stored value appears
 *    nowhere in the DOM, and picking it goes through the host, which returns the
 *    `get-secret` variable name the field then references.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const mocks = vi.hoisted(() => ({ listPasswords: vi.fn() }))

vi.mock('../src/lib/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/storage')>()
  return { ...actual, listPasswords: mocks.listPasswords }
})

import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { TextArea, TextInput } from '../src/workflow-editor/blocks/shared/Field'
import ConditionBuilder, {
  type OrGroup,
} from '../src/workflow-editor/blocks/batchC/ConditionBuilder'
import {
  SlashMenuProvider,
  useAvailableVariables,
} from '../src/workflow-editor/blocks/shared/SlashVariableMenu'
import { EDITOR_STRINGS } from '../src/workflow-editor/i18n'
import { EditorLocaleContext, makeEditorLocale } from '../src/workflow-editor/locale-context'
import type { SuggestionGraph } from '../src/lib/workflow/var-suggestions'
import type { SecretFieldRef } from '../src/lib/workflow/secret-params'

/** trigger → get-text(`lastText`) → get-text(`pageUrl`) → the node being edited. */
const GRAPH: SuggestionGraph = {
  nodes: [
    { id: 't', label: 'trigger', position: { x: 0, y: 0 }, data: { blockId: 'trigger' } },
    {
      id: 'a',
      label: 'get-text',
      position: { x: 0, y: 0 },
      data: { blockId: 'get-text', variableName: 'lastText' },
    },
    {
      id: 'b',
      label: 'get-text',
      position: { x: 0, y: 0 },
      data: { blockId: 'get-text', variableName: 'pageUrl' },
    },
    { id: 'target', label: 'forms', position: { x: 0, y: 0 }, data: { blockId: 'forms' } },
  ],
  edges: [
    { id: 't->a', source: 't', target: 'a' },
    { id: 'a->b', source: 'a', target: 'b' },
    { id: 'b->target', source: 'b', target: 'target' },
  ],
  trigger: { type: 'manual', parameters: [{ name: 'keyword', type: 'string' }] },
}

/** One stored credential, with a value the DOM must never show. */
const CREDENTIAL = {
  id: 'pat',
  label: 'GitHub PAT',
  fields: [{ key: 'token', value: 'SUPER-SECRET', secret: true }],
  createdAt: 1,
  updatedAt: 1,
  useCount: 0,
}

beforeAll(() => {
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  mocks.listPasswords.mockResolvedValue([CREDENTIAL])
})

function locale(): ReturnType<typeof makeEditorLocale> {
  return makeEditorLocale('en', (key) => (EDITOR_STRINGS.en as Record<string, string>)[key] ?? key)
}

/** Portals live on `document.body`, so every test must unmount its own root. */
const mounted: Root[] = []

afterEach(() => {
  act(() => {
    for (const root of mounted.splice(0)) root.unmount()
  })
  document.body.innerHTML = ''
})

interface MountOptions {
  noSlash?: boolean
  /** The `{}` button used where a slash is ordinary text (file paths). */
  variableMenu?: boolean
  multiline?: boolean
  graph?: SuggestionGraph
  insertSecret?: (nodeId: string, ref: SecretFieldRef) => Promise<string>
}

interface Mounted {
  el: HTMLInputElement | HTMLTextAreaElement
  picks: SecretFieldRef[]
  root: Root
  /** Everything the portal put on the page, plus the field. */
  menu: () => Element | null
  rows: () => Element[]
}

async function mount(options: MountOptions = {}): Promise<Mounted> {
  const picks: SecretFieldRef[] = []
  const insertSecret =
    options.insertSecret ??
    (async (_nodeId: string, ref: SecretFieldRef) => {
      picks.push(ref)
      return `secret_${ref.credentialId}_${ref.fieldKey}`
    })

  function FieldUnderTest() {
    const [value, setValue] = useState('')
    return options.multiline
      ? createElement(TextArea, {
          value,
          onChange: setValue,
          noSlash: options.noSlash,
          rows: 2,
        })
      : createElement(TextInput, {
          value,
          onChange: setValue,
          noSlash: options.noSlash,
          variableMenu: options.variableMenu,
        })
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  mounted.push(root)
  await act(async () => {
    root.render(
      createElement(
        EditorLocaleContext.Provider,
        { value: locale() },
        createElement(SlashMenuProvider, {
          nodeId: 'target',
          graph: () => options.graph ?? GRAPH,
          insertSecret,
          children: createElement(FieldUnderTest),
        }),
      ),
    )
  })
  const el = container.querySelector('input, textarea') as HTMLInputElement | HTMLTextAreaElement
  return {
    el,
    picks,
    root,
    menu: () => document.body.querySelector('[role="listbox"]'),
    rows: () => Array.from(document.body.querySelectorAll('[role="option"]')),
  }
}

/** Type into the field the way the browser does: value first, then `input`. */
function type(el: HTMLInputElement | HTMLTextAreaElement, next: string): void {
  act(() => {
    // React installs its own tracking `value` setter on the node, so a plain
    // assignment is seen as "no change" and the onChange never fires. Write
    // through the prototype setter, exactly as a real keystroke does.
    const prototype =
      el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setValue = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
    setValue?.call(el, next)
    el.setSelectionRange(next.length, next.length)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/**
 * A real key press is keydown THEN keyup: the field re-reads its own caret on the
 * keyup, which is exactly where a highlight reset used to live. Firing only the
 * keydown let the arrow bug ship.
 */
function press(el: Element, init: KeyboardEventInit): void {
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
  })
  // The release lands in its own task, as it does in a browser: by then React has
  // committed whatever the keydown wrote, so `sync` reads the real caret.
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, cancelable: true, ...init }))
  })
}

/** A real mouse pick: mousedown, with preventDefault observable afterwards. */
function mouseDownOn(row: Element): boolean {
  const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
  act(() => {
    row.dispatchEvent(event)
  })
  return event.defaultPrevented
}

describe('the / variable menu opens on a command slash only', () => {
  it('opens for a leading slash and for one after a space', async () => {
    const { el, menu } = await mount()
    type(el, '/')
    expect(menu()).not.toBeNull()
    expect(menu()?.textContent).toContain('keyword')
    expect(menu()?.textContent).toContain('lastText')

    type(el, 'search ')
    expect(menu()).toBeNull()
    type(el, 'search /')
    expect(menu()).not.toBeNull()
  })

  it('stays closed for slashes that are ordinary text', async () => {
    const { el, menu } = await mount()
    for (const text of ['https://', 'src/lib', '3/4', 'a/b/c']) {
      type(el, text)
      expect(menu(), text).toBeNull()
    }
  })

  it('never opens on a field that defines a name', async () => {
    const field = await mount({ noSlash: true })
    type(field.el, '/')
    expect(field.menu()).toBeNull()

    const area = await mount({ noSlash: true, multiline: true })
    type(area.el, '/')
    expect(area.menu()).toBeNull()
  })
})

describe('picking a suggestion', () => {
  it('writes the reference over the /term and closes', async () => {
    const { el, menu, rows } = await mount()
    type(el, '/last')
    expect(rows()).toHaveLength(1)
    press(el, { key: 'Enter' })
    expect(el.value).toBe('{{lastText}}')
    expect(menu()).toBeNull()
  })

  it('moves the highlight with the arrows and keeps Enter for the menu', async () => {
    const { el, rows } = await mount()
    type(el, '/')
    // The groups come back in list order: inputs, then upstream variables.
    expect(rows()[0]?.getAttribute('aria-selected')).toBe('true')
    press(el, { key: 'ArrowDown' })
    expect(rows()[1]?.getAttribute('aria-selected')).toBe('true')
    press(el, { key: 'Enter' })
    expect(el.value).toBe('{{lastText}}')
  })

  it('walks down past the first row instead of snapping back to it', async () => {
    const { el, rows } = await mount()
    type(el, '/')
    press(el, { key: 'ArrowDown' })
    press(el, { key: 'ArrowDown' })
    // The caret re-read on keyup must not restart the highlight: two presses
    // land two rows down, and only one row stays selected.
    const selected = rows().filter((row) => row.getAttribute('aria-selected') === 'true')
    expect(selected).toHaveLength(1)
    expect(rows()[2]?.contains(selected[0]!)).toBe(true)
    press(el, { key: 'ArrowUp' })
    expect(
      rows()[1]?.contains(document.querySelector('[role="option"][aria-selected="true"]')!),
    ).toBe(true)
  })

  it('closes on Escape without touching the field', async () => {
    const { el, menu } = await mount()
    type(el, '/key')
    press(el, { key: 'Escape' })
    expect(menu()).toBeNull()
    expect(el.value).toBe('/key')
  })

  it('keeps the field focused on a mouse pick', async () => {
    const { el, rows } = await mount()
    type(el, '/key')
    expect(mouseDownOn(rows()[0]!)).toBe(true)
    expect(el.value).toBe('{{keyword}}')
  })

  it('gives an IME composition its Enter back', async () => {
    const { el, menu } = await mount()
    type(el, '/key')
    expect(menu()).not.toBeNull()
    // While a candidate list is open, Enter accepts the candidate — the menu
    // must not claim the keystroke.
    press(el, { key: 'Enter', isComposing: true })
    expect(el.value).toBe('/key')
    press(el, { key: 'Enter' })
    expect(el.value).toBe('{{keyword}}')
  })
})

describe('the {} button on fields where a slash is ordinary text', () => {
  it('keeps the slash trigger off but opens the full list on demand', async () => {
    const { el, menu, rows } = await mount({ noSlash: true, variableMenu: true })
    type(el, 'reports/')
    expect(menu()).toBeNull()

    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Insert variable"]')
    expect(button).not.toBeNull()
    act(() => {
      button?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(menu()).not.toBeNull()
    expect(menu()?.textContent).toContain('keyword')

    expect(mouseDownOn(rows()[0]!)).toBe(true)
    expect(el.value).toBe('reports/{{keyword}}')
    expect(menu()).toBeNull()
  })

  it('is absent unless the form asks for it', async () => {
    await mount({ noSlash: true })
    expect(document.querySelector('button[aria-label="Insert variable"]')).toBeNull()
  })
})

describe('the credential rows', () => {
  it('show the label and field key, never the value', async () => {
    const { el, menu } = await mount()
    type(el, '/')
    expect(menu()?.textContent).toContain('GitHub PAT · token')
    expect(document.body.textContent ?? '').not.toContain('SUPER-SECRET')
  })

  it('ask the host for the producer and insert its variable name', async () => {
    const { el, picks, rows } = await mount()
    type(el, '/github')
    const secret = rows().find((row) => row.textContent?.includes('GitHub PAT'))
    expect(secret).toBeDefined()
    // The pick awaits the host, so flush it the way the browser would.
    await act(async () => {
      secret?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    })
    expect(picks).toEqual([{ credentialId: 'pat', fieldKey: 'token' }])
    expect(el.value).toBe('{{secret_pat_token}}')
    expect(document.body.textContent ?? '').not.toContain('SUPER-SECRET')
  })

  it('still works when the host has no credential storage', async () => {
    mocks.listPasswords.mockRejectedValueOnce(new Error('no chrome.storage here'))
    const { el, menu } = await mount()
    type(el, '/')
    expect(menu()?.textContent).toContain('lastText')
    expect(menu()?.textContent).not.toContain('GitHub PAT')
  })
})

describe('condition variable operands', () => {
  it('suggests bare upstream names without opening the template menu', async () => {
    function BuilderUnderTest() {
      const [groups, setGroups] = useState<OrGroup[]>([
        {
          id: 'group',
          conditions: [
            {
              id: 'row',
              items: [
                { id: 'left', category: 'value', type: 'variable', data: { name: '' } },
                { id: 'operator', category: 'compare', type: 'eq' },
                { id: 'right', category: 'value', type: 'value', data: { value: '' } },
              ],
            },
          ],
        },
      ])
      return createElement(ConditionBuilder, { value: groups, onChange: setGroups })
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    mounted.push(root)
    await act(async () => {
      root.render(
        createElement(
          EditorLocaleContext.Provider,
          { value: locale() },
          createElement(SlashMenuProvider, {
            nodeId: 'target',
            graph: () => GRAPH,
            insertSecret: async () => 'unused',
            children: createElement(BuilderUnderTest),
          }),
        ),
      )
    })

    const input = container.querySelector<HTMLInputElement>('input[list="condition-variable-left"]')
    expect(input).not.toBeNull()
    const options = [...container.querySelectorAll('datalist option')].map((option) =>
      option.getAttribute('value'),
    )
    expect(options).toEqual(['keyword', 'lastText', 'pageUrl'])

    type(input!, '/')
    expect(document.querySelector('[role="listbox"]')).toBeNull()
    expect(input!.value).toBe('/')
  })
})

describe('the code editor variable list', () => {
  function VariablesProbe() {
    const variables = useAvailableVariables()
    return (
      <ul>
        {variables.map((variable) => (
          <li key={variable.name} data-variable={variable.name}>
            {variable.name}
          </li>
        ))}
      </ul>
    )
  }

  async function mountVariables(): Promise<string[]> {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    mounted.push(root)
    await act(async () => {
      root.render(
        createElement(
          EditorLocaleContext.Provider,
          { value: locale() },
          createElement(SlashMenuProvider, {
            nodeId: 'target',
            graph: () => GRAPH,
            insertSecret: async () => 'unused',
            children: createElement(VariablesProbe),
          }),
        ),
      )
    })
    // Let the provider's credential load settle; those rows are filtered below.
    await act(async () => {
      await Promise.resolve()
    })
    return Array.from(container.querySelectorAll('[data-variable]')).map(
      (element) => element.getAttribute('data-variable') ?? '',
    )
  }

  it('offers inputs and upstream variables only', async () => {
    expect(await mountVariables()).toEqual(['keyword', 'lastText', 'pageUrl'])
  })

  it('never offers a credential whose producer does not exist yet', async () => {
    const names = await mountVariables()
    expect(names.join(' ')).not.toContain('GitHub PAT')
    expect(names).not.toContain('secret_pat_token')
    expect(document.body.textContent ?? '').not.toContain('SUPER-SECRET')
  })
})

/**
 * PopupField dialogs (insert-data, get-text, data-mapping…) host these fields
 * inside a `Modal`, and both the dialog and the menu portal to <body>. The menu
 * originally sat at z-9000, under the dialog's 10000 backdrop, so a `/` opened
 * a list the dialog covered — visible only dimly through the overlay and
 * impossible to click. Pin the relationship against the real stylesheet so
 * neither side can move silently.
 */
describe('the menu stacks above the dialog that owns the field', () => {
  it('renders above the modal backdrop', async () => {
    const css = readFileSync(resolve(process.cwd(), 'src/workflow-editor/editor.css'), 'utf8')
    const backdropZ = /\.wf-modal-backdrop\s*\{[^}]*z-index:\s*(\d+)/.exec(css)?.[1]
    expect(backdropZ, '.wf-modal-backdrop z-index').toBeDefined()

    const { el, menu } = await mount()
    type(el, '/')
    expect(menu()).not.toBeNull()
    const menuZ = /z-\[(\d+)\]/.exec(menu()?.className ?? '')?.[1]
    expect(menuZ, 'slash menu z-index class').toBeDefined()
    expect(Number(menuZ)).toBeGreaterThan(Number(backdropZ))
  })
})
