/**
 * The copy button on a node: exactly one per node kind, because a second one is
 * indistinguishable from the first (the toolbar used to carry 「复制算子」 twice).
 * That single button pastes a copy next to the block in THIS panel and puts it on
 * the editor-wide block clipboard, so another window can paste it too.
 *
 * See specs/2026-12-12-node-clipboard-design.md.
 */
// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { ReactFlowProvider } from '@xyflow/react'
import { BlockNode, NoteNode, UnknownBlockNode } from '../src/workflow-editor/flow/BlockNode'
import TopToolbar from '../src/workflow-editor/toolbar/TopToolbar'
import { toolbarProps } from './helpers/editor-toolbar'
import { EditorLocaleContext, makeEditorLocale } from '../src/workflow-editor/locale-context'
import { EDITOR_STRINGS } from '../src/workflow-editor/i18n'
import type { BlockCatalogEntry } from '../src/lib/workflow/blocks/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const copyTitle = EDITOR_STRINGS.en.nodeCopy

const actions = {
  onDelete: () => {},
  onCopy: () => {},
  onSettings: () => {},
  onEdit: () => {},
  onToggleDisable: () => {},
  onToggleBreakpoint: () => {},
  onRunNode: () => {},
  onRunFromHere: () => {},
}

function locale(): ReturnType<typeof makeEditorLocale> {
  return makeEditorLocale('en', (key) => (EDITOR_STRINGS.en as Record<string, string>)[key] ?? key)
}

function renderWith(node: React.ReactElement): string {
  return renderToStaticMarkup(
    createElement(EditorLocaleContext.Provider, { value: locale() }, node),
  )
}

function card(children: React.ReactElement): string {
  return renderWith(createElement(ReactFlowProvider, { children }))
}

function blockEntry(blockId: string): BlockCatalogEntry {
  return {
    id: blockId,
    name: blockId,
    category: 'general',
    icon: 'ri-text',
    component: 'Default',
    inputs: 1,
    outputs: 1,
    data: {},
  } as unknown as BlockCatalogEntry
}

function inRoot(children: React.ReactElement): { container: HTMLDivElement; click: () => void } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => root.render(createElement(EditorLocaleContext.Provider, { value: locale() }, children)))
  return {
    container,
    click: () => {
      const button = container.querySelector<HTMLButtonElement>(`button[title="${copyTitle}"]`)
      expect(button, 'copy button').not.toBeNull()
      act(() => button?.click())
    },
  }
}

describe('the copy-to-clipboard toolbar button', () => {
  it('is on an ordinary block node', () => {
    const html = card(
      createElement(BlockNode, {
        id: 'n1',
        data: { block: blockEntry('get-text'), blockData: {}, actions },
        selected: false,
      } as never),
    )
    expect(html).toContain(`title="${copyTitle}"`)
  })

  it('is the only copy button on the node', () => {
    // Two buttons titled 复制算子 was the old state: one duplicated in place, the other
    // only shared, and nothing on the canvas said which was which.
    const html = card(
      createElement(BlockNode, {
        id: 'n1',
        data: { block: blockEntry('get-text'), blockData: {}, actions },
        selected: false,
      } as never),
    )
    expect(html.match(new RegExp(`title="${copyTitle}"`, 'g'))).toHaveLength(1)
  })

  it('is on a note, which has its own toolbar', () => {
    const html = card(
      createElement(NoteNode, {
        id: 'n2',
        data: { block: blockEntry('note'), blockData: { description: 'hi' }, actions },
        selected: false,
      } as never),
    )
    expect(html).toContain(`title="${copyTitle}"`)
  })

  it('is on an unknown-operator card, whose copy must keep its original id', () => {
    const html = card(
      createElement(UnknownBlockNode, {
        id: 'n3',
        data: { blockId: 'gone:block', label: 'Old operator', blockData: {}, actions },
        selected: false,
      } as never),
    )
    expect(html).toContain(`title="${copyTitle}"`)
  })

  it('names the node it was clicked on', () => {
    const onCopy = vi.fn()
    const { container, click } = inRoot(
      createElement(ReactFlowProvider, {
        children: createElement(BlockNode, {
          id: 'n1',
          data: { block: blockEntry('get-text'), blockData: {}, actions: { ...actions, onCopy } },
          selected: false,
        } as never),
      }),
    )
    click()
    expect(onCopy).toHaveBeenCalledWith('n1')
    container.remove()
  })
})

/** The top bar has to offer the same copy for a whole selection, or 「多选复制」
 *  depends on knowing the keyboard shortcut. */
describe('the toolbar copy button for the current selection', () => {
  const en = EDITOR_STRINGS.en as unknown as Record<string, string>
  const selectionTitle = en.nodeCopySelection
  const translate = (key: string) => en[key] ?? key

  function toolbarHtml(props: Record<string, unknown>): string {
    return renderToStaticMarkup(createElement(TopToolbar, toolbarProps(props, translate) as never))
  }

  it('waits for a selection instead of sitting there disabled', () => {
    expect(toolbarHtml({ selectedCount: 0 })).not.toContain(`title="${selectionTitle}"`)
    expect(toolbarHtml({ selectedCount: 1 })).toContain(`title="${selectionTitle}"`)
  })

  it('hands the whole selection to the copy, not one hovered node', () => {
    const onCopySelection = vi.fn()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(
        createElement(
          TopToolbar,
          toolbarProps({ selectedCount: 3, onCopySelection }, translate) as never,
        ),
      )
    })
    const button = container.querySelector<HTMLButtonElement>(`button[title="${selectionTitle}"]`)
    expect(button, 'toolbar copy button').not.toBeNull()
    act(() => button!.click())
    expect(onCopySelection).toHaveBeenCalledTimes(1)
    act(() => root.unmount())
    container.remove()
  })
})
