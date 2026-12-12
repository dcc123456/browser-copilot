/**
 * Copying a block out of the canvas: every node kind gets the toolbar button
 * that puts it on the editor-wide block clipboard, because the point of the copy
 * is that ANOTHER editor window can paste it (see flow/node-clipboard).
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
import { EditorLocaleContext, makeEditorLocale } from '../src/workflow-editor/locale-context'
import { EDITOR_STRINGS } from '../src/workflow-editor/i18n'
import type { BlockCatalogEntry } from '../src/lib/workflow/blocks/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const copyTitle = EDITOR_STRINGS.en.nodeCopy

const actions = {
  onDelete: () => {},
  onDuplicate: () => {},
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
