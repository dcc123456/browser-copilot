/**
 * The editor's block clipboard — what makes a block copied in one editor window
 * pasteable in another.
 *
 * Each editor is its own `popup`-type extension window with private React state
 * (see host-window.ts), so a copy has to travel through shared storage rather
 * than memory. `chrome.storage.local` is the carrier: it needs no new permission
 * (`storage` is already granted), it does not overwrite the text the user copied
 * elsewhere, and it is read at paste time — so a window opened after the copy
 * still sees the payload.
 *
 * The payload holds WORKFLOW-FILE shapes (`WorkflowNode` / `WorkflowEdge`), never
 * React Flow internals: `measured`/`dragging`/`selected` must not survive a trip
 * through storage, and the file shape is what `storedNodeOf` already produces.
 *
 * Split deliberately: the transforms are pure (no chrome, no DOM) so the
 * id-remapping is unit-testable; only read/writeNodeClipboard touch extension APIs.
 *
 * @module workflow-editor/flow/node-clipboard
 */

import {
  readEdgeStyle,
  workflowEdgeOf,
  type CanvasEdgeShape,
  type EdgeStyle,
} from '../../lib/workflow/edge-data'
import type { WorkflowEdge, WorkflowNode } from '../../lib/workflow/types'
import { storedNodeOf, type CanvasNodeFields } from '../../lib/workflow/node-shape'

/** Payload schema version: a future shape change must be rejected, not half-read. */
export const NODE_CLIPBOARD_VERSION = 1

/** Storage key, following the namespaced prefixes in lib/storage.ts (`conv:`, `turn:`). */
export const NODE_CLIPBOARD_KEY = 'workflow-editor:node-clipboard'

/** What one editor window copied, ready to be pasted into any other. */
export interface NodeClipboardPayload {
  version: number
  /** Copy time, so a stale clipboard can be explained rather than trusted blindly. */
  at: number
  nodes: WorkflowNode[]
  /** Only the connections whose BOTH ends are in `nodes`. */
  edges: WorkflowEdge[]
}

/** A canvas node as the editor hands it to the clipboard. */
export interface ClipboardNode {
  /** The live canvas id — only used to re-point the copied edges. */
  id: string
  position: { x: number; y: number }
  fields: CanvasNodeFields
}

/** What {@link pasteNodeClipboard} produced, in the shapes the canvas consumes. */
export interface NodeClipboardPaste {
  nodes: WorkflowNode[]
  edges: PastedEdge[]
}

/** A copied connection with its id already re-pointed; `style` is what Lines set. */
export interface PastedEdge {
  source: string
  target: string
  sourceHandle: string | null
  targetHandle: string | null
  style: EdgeStyle
}

/**
 * Freeze the picked canvas nodes into a clipboard payload, keeping only the
 * connections that live entirely inside the copy — a chain copied as a chain
 * pastes as a chain, and nothing ends up wired to a node that was not copied.
 */
export function nodeClipboardPayload(
  nodes: ClipboardNode[],
  edges: CanvasEdgeShape[],
): NodeClipboardPayload {
  const idMap = new Map<string, string>()
  const stored = nodes.map((n) => {
    const node = storedNodeOf(n.id, n.position, {
      blockId: n.fields.blockId,
      label: n.fields.label,
      blockData: structuredClone(n.fields.blockData),
    })
    idMap.set(n.id, node.id)
    return node
  })
  const inside = (e: CanvasEdgeShape): boolean => idMap.has(e.source) && idMap.has(e.target)
  return {
    version: NODE_CLIPBOARD_VERSION,
    at: Date.now(),
    nodes: stored,
    edges: edges.filter(inside).map(workflowEdgeOf),
  }
}

/**
 * Re-issue a payload for one paste: fresh node ids (so two copies of the same
 * block coexist), edges re-pointed to those ids, and the whole cluster moved by
 * `translate` so a copy made off-screen still lands in view.
 *
 * Handles are block-scoped (`<blockId>-output-1`), so they travel unchanged.
 * Group children ride along inside the group's block data — they are not canvas
 * nodes and need no id work of their own.
 */
export function pasteNodeClipboard(
  payload: NodeClipboardPayload,
  idFactory: () => string,
  translate?: { x: number; y: number },
): NodeClipboardPaste {
  const idMap = new Map<string, string>()
  const nodes = payload.nodes.map((n) => {
    const id = idFactory()
    idMap.set(n.id, id)
    // The stored node always names its block; if a payload arrives without that
    // name, the label is the only thing left to render by — and a block id is
    // what the node's HANDLES are built from, so an empty one would silently
    // un-wire the pasted cluster (see healEdgeHandles).
    const rawId = n.data.blockId
    const blockId = typeof rawId === 'string' && rawId !== '' ? rawId : n.label || 'unknown'
    return storedNodeOf(id, shift(n.position, translate), {
      blockId,
      label: n.label,
      blockData: structuredClone(n.data),
    })
  })
  const edges = payload.edges
    .filter((e) => idMap.has(e.source) && idMap.has(e.target))
    .map((e) => ({
      source: idMap.get(e.source) as string,
      target: idMap.get(e.target) as string,
      sourceHandle: e.sourceHandle ?? null,
      targetHandle: e.targetHandle ?? null,
      style: readEdgeStyle(e),
    }))
  return { nodes, edges }
}

/** True only for a payload this version of the editor understands. */
export function isNodeClipboardPayload(value: unknown): value is NodeClipboardPayload {
  const p = value as Partial<NodeClipboardPayload> | null
  return (
    !!p &&
    p.version === NODE_CLIPBOARD_VERSION &&
    Array.isArray(p.nodes) &&
    p.nodes.length > 0 &&
    p.nodes.every((n) => !!n && typeof n.id === 'string' && !!n.position && !!n.data) &&
    Array.isArray(p.edges) &&
    p.edges.every((e) => !!e && typeof e.source === 'string' && typeof e.target === 'string')
  )
}

/** Hand the payload to the shared clipboard (reachable from every editor window). */
export async function writeNodeClipboard(payload: NodeClipboardPayload): Promise<void> {
  await chrome.storage.local.set({ [NODE_CLIPBOARD_KEY]: payload })
}

/** Read whatever was last copied; `null` when the clipboard is empty or foreign. */
export async function readNodeClipboard(): Promise<NodeClipboardPayload | null> {
  const stored = (await chrome.storage.local.get(NODE_CLIPBOARD_KEY))[NODE_CLIPBOARD_KEY]
  return isNodeClipboardPayload(stored) ? stored : null
}

/**
 * The move that centres a copied cluster on `centre` (typically the receiving
 * editor's viewport centre). Bounds come from node positions only: the pasted
 * nodes have never been measured, and guessing a card size would drift the
 * cluster instead of centring it.
 */
export function clipboardTranslate(
  nodes: { position: { x: number; y: number } }[],
  centre: { x: number; y: number },
): { x: number; y: number } {
  if (nodes.length === 0) return { x: 0, y: 0 }
  const xs = nodes.map((n) => n.position.x)
  const ys = nodes.map((n) => n.position.y)
  const x = (Math.min(...xs) + Math.max(...xs)) / 2
  const y = (Math.min(...ys) + Math.max(...ys)) / 2
  return { x: centre.x - x, y: centre.y - y }
}

function shift(
  p: { x: number; y: number },
  t?: { x: number; y: number },
): { x: number; y: number } {
  return { x: p.x + (t?.x ?? 0), y: p.y + (t?.y ?? 0) }
}
