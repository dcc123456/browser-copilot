/**
 * The block clipboard that makes a copy made in one editor window pasteable in
 * another: what travels, what gets a fresh id, and what must never be trusted.
 *
 * See specs/2026-12-12-node-clipboard-design.md.
 */
import { describe, it, expect } from 'vitest'
import {
  clipboardTranslate,
  isNodeClipboardPayload,
  nodeClipboardPayload,
  pasteNodeClipboard,
  NODE_CLIPBOARD_VERSION,
  type ClipboardNode,
} from '../src/workflow-editor/flow/node-clipboard'
import type { CanvasEdgeShape } from '../src/lib/workflow/edge-data'

function node(
  id: string,
  blockId: string,
  position: { x: number; y: number },
  blockData: Record<string, unknown> = {},
): ClipboardNode {
  return { id, position, fields: { blockId, label: blockId, blockData } }
}

function edge(
  sourceBlockId: string,
  targetBlockId: string,
  extra: Partial<CanvasEdgeShape> = {},
): CanvasEdgeShape {
  return {
    // The canvas ids are irrelevant here: a copy keeps the handles and re-points
    // only source/target, so this fixture names the handles by block id like the
    // real renderer does.
    id: `e-${sourceBlockId}-${targetBlockId}`,
    source: 'a',
    target: 'b',
    sourceHandle: `${sourceBlockId}-output-1`,
    targetHandle: `${targetBlockId}-input-1`,
    data: {},
    ...extra,
  }
}

/** Deterministic stand-in for the editor's id factory. */
function counter(): () => string {
  let n = 0
  return () => `fresh-${++n}`
}

describe('nodeClipboardPayload (what a copy carries)', () => {
  it('keeps the block id, label and parameters of every copied node', () => {
    const payload = nodeClipboardPayload(
      [node('a', 'forms:input', { x: 10, y: 20 }, { selector: '#name', value: 'x' })],
      [],
    )
    expect(payload.version).toBe(NODE_CLIPBOARD_VERSION)
    expect(payload.nodes).toHaveLength(1)
    expect(payload.nodes[0]!.data).toMatchObject({
      blockId: 'forms:input',
      selector: '#name',
      value: 'x',
    })
  })

  it('deep-copies block data so editing the original cannot rewrite the clipboard', () => {
    const blockData: Record<string, unknown> = { selector: '#name', paths: [{ value: 'a' }] }
    const payload = nodeClipboardPayload([node('a', 'forms:input', { x: 0, y: 0 }, blockData)], [])
    blockData.selector = '#changed'
    ;(blockData.paths as { value: string }[])[0]!.value = 'changed'
    expect(payload.nodes[0]!.data.selector).toBe('#name')
    expect((payload.nodes[0]!.data.paths as { value: string }[])[0]!.value).toBe('a')
  })

  it('drops a connection that leaves the copy, keeps one inside it', () => {
    const payload = nodeClipboardPayload(
      [node('a', 'trigger', { x: 0, y: 0 }), node('b', 'forms:input', { x: 200, y: 0 })],
      // The second connection reaches a node outside the copy: pasting it would
      // point at an id that does not exist here, so it must be dropped.
      [edge('trigger', 'forms:input'), edge('trigger', 'forms:input', { target: 'zz' })],
    )
    expect(payload.edges.map((e) => [e.source, e.target])).toEqual([['a', 'b']])
  })

  it('carries the group children inside the group block data', () => {
    const children = [
      { id: 'forms:input', itemId: 'c1', data: { selector: '#a' } },
      { id: 'delay', itemId: 'c2', data: { time: 200 } },
    ]
    const payload = nodeClipboardPayload(
      [node('g', 'group', { x: 0, y: 0 }, { name: 'Steps', blocks: children })],
      [],
    )
    expect(payload.nodes[0]!.data.blocks).toEqual(children)
  })
})

describe('pasteNodeClipboard (what a paste re-issues)', () => {
  it('gives every pasted node a fresh id and remaps the copied connections onto it', () => {
    const payload = nodeClipboardPayload(
      [node('a', 'trigger', { x: 0, y: 0 }), node('b', 'forms:input', { x: 200, y: 0 })],
      [edge('trigger', 'forms:input')],
    )
    const pasted = pasteNodeClipboard(payload, counter())
    expect(pasted.nodes.map((n) => n.id)).toEqual(['fresh-1', 'fresh-2'])
    expect(pasted.edges).toHaveLength(1)
    expect(pasted.edges[0]).toMatchObject({ source: 'fresh-1', target: 'fresh-2' })
  })

  it('pasting the same payload twice produces two independent clusters', () => {
    const payload = nodeClipboardPayload(
      [node('a', 'trigger', { x: 0, y: 0 }), node('b', 'forms:input', { x: 200, y: 0 })],
      [edge('trigger', 'forms:input')],
    )
    // One id source for both pastes, like the editor's shared newId().
    const nextId = counter()
    const first = pasteNodeClipboard(payload, nextId)
    const second = pasteNodeClipboard(payload, nextId)
    const firstIds = new Set(first.nodes.map((n) => n.id))
    expect(second.nodes.every((n) => !firstIds.has(n.id))).toBe(true)
    // The edges of each paste stay inside their own cluster.
    expect(first.edges.every((e) => firstIds.has(e.source) && firstIds.has(e.target))).toBe(true)
  })

  it('keeps handles (block-scoped) and moves the cluster as a rigid body', () => {
    const payload = nodeClipboardPayload(
      [node('a', 'trigger', { x: 0, y: 0 }), node('b', 'forms:input', { x: 200, y: 40 })],
      [edge('trigger', 'forms:input')],
    )
    const pasted = pasteNodeClipboard(payload, counter(), { x: 1000, y: -50 })
    expect(pasted.nodes.map((n) => n.position)).toEqual([
      { x: 1000, y: -50 },
      { x: 1200, y: -10 },
    ])
    expect(pasted.edges[0]!.sourceHandle).toBe('trigger-output-1')
    expect(pasted.edges[0]!.targetHandle).toBe('forms:input-input-1')
  })

  it('carries the line styling (label / animated / color) through to the canvas edge data', () => {
    const payload = nodeClipboardPayload(
      [node('a', 'trigger', { x: 0, y: 0 }), node('b', 'forms:input', { x: 200, y: 0 })],
      [
        edge('forms:input', 'jojo', {
          data: { label: 'retry path', animated: true, color: '#f00' },
        }),
      ],
    )
    const pasted = pasteNodeClipboard(payload, counter())
    expect(pasted.edges[0]!.style).toEqual({ label: 'retry path', animated: true, color: '#f00' })
  })

  it('preserves an unknown operator id instead of rewriting it', () => {
    const payload = nodeClipboardPayload(
      [node('a', 'newer:blocks:thing', { x: 0, y: 0 }, { foo: 1 })],
      [],
    )
    const pasted = pasteNodeClipboard(payload, counter())
    expect(pasted.nodes[0]!.data.blockId).toBe('newer:blocks:thing')
    expect(pasted.nodes[0]!.data.foo).toBe(1)
  })

  it('falls back to the stored label when a payload names no block', () => {
    const payload = nodeClipboardPayload([node('a', 'old:name', { x: 0, y: 0 })], [])
    payload.nodes[0]!.data = { code: 'return 1' }
    const pasted = pasteNodeClipboard(payload, counter())
    // The block id is what the node's handles are built from; dropping it would
    // silently un-wire the pasted node.
    expect(pasted.nodes[0]!.data.blockId).toBe('old:name')
  })
})

describe('isNodeClipboardPayload (a stored payload is not trusted)', () => {
  it('accepts only the current version with usable nodes and edges', () => {
    const payload = nodeClipboardPayload([node('a', 'trigger', { x: 0, y: 0 })], [])
    expect(isNodeClipboardPayload(payload)).toBe(true)
    expect(isNodeClipboardPayload(null)).toBe(false)
    expect(isNodeClipboardPayload(undefined)).toBe(false)
    expect(isNodeClipboardPayload({})).toBe(false)
    expect(isNodeClipboardPayload({ ...payload, version: 99 })).toBe(false)
    expect(isNodeClipboardPayload({ ...payload, nodes: [] })).toBe(false)
    expect(isNodeClipboardPayload({ ...payload, edges: [{ source: 'a' }] })).toBe(false)
    expect(isNodeClipboardPayload(JSON.parse(JSON.stringify(payload)))).toBe(true)
  })
})

describe('clipboardTranslate (where a paste lands)', () => {
  it('centres a single copied node on the viewport centre', () => {
    const nodes = [{ position: { x: 400, y: 300 } }]
    expect(clipboardTranslate(nodes, { x: 100, y: 100 })).toEqual({ x: -300, y: -200 })
  })

  it('centres the middle of a spread-out cluster, not its top-left node', () => {
    const nodes = [{ position: { x: 0, y: 0 } }, { position: { x: 400, y: 200 } }]
    expect(clipboardTranslate(nodes, { x: 500, y: 500 })).toEqual({ x: 300, y: 400 })
  })

  it('does nothing for an empty cluster', () => {
    expect(clipboardTranslate([], { x: 500, y: 500 })).toEqual({ x: 0, y: 0 })
  })
})
