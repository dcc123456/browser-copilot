/**
 * Space-key state for the canvas multi-select gesture (box-select + additive pick).
 *
 * React Flow matches its selection key inside `useKeyPress`, and in this app a
 * TRUSTED Space never reaches that window-level handler (see
 * `specs/2026-10-16-canvas-box-select-design.md` for the probe evidence), while
 * Shift does. The user asked for Space and not Shift, so we watch Space ourselves —
 * the same window channel that always sees it — and feed the result into the props
 * React Flow honours without any key matching: `selectionOnDrag` for the box and the
 * store's `multiSelectionActive` for click-to-add. Release is unconditional: focus can
 * move into a text field while the key is held, and a keyup we ignored would leave the
 * canvas locked in box-select mode with no way out.
 *
 * The box itself has one more constraint: React Flow only starts it when the pointerdown
 * target IS the pane, so while Space is held the node layer has to stop claiming the
 * pointer (`wf-canvas-wrap--space-box` in editor.css). That makes a band startable on
 * top of a node — but it also removes the node's own click handler, so `useSpaceNodePick`
 * finishes the pick from the pane press instead.
 *
 * @module workflow-editor/use-space-select
 */
import { useEffect, useRef, useState } from 'react'
import { useStore, useStoreApi, type InternalNode } from '@xyflow/react'

/**
 * Screen pixels a Space-press may travel and still count as a PICK (rather than the
 * start of a box). Also handed to React Flow as `paneClickDistance` while Space is
 * held, so the library's own box threshold and ours agree: below it React Flow draws
 * nothing, above it we leave the gesture to React Flow.
 */
export const SPACE_CLICK_TOLERANCE = 4

/**
 * Whether a keyboard event landed in something the user is TYPING into. Both
 * consumers ask the same question for the same reason: a gesture owned by a text
 * field (a typed space, that field's own Ctrl+Z) must never reach the canvas.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  return (
    !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable === true)
  )
}

/** True while the user holds Space outside a text field. */
export function useSpaceSelect(): boolean {
  const [held, setHeld] = useState(false)

  useEffect(() => {
    const onDown = (event: KeyboardEvent) => {
      if (event.code === 'Space' && !event.repeat && !isEditableTarget(event.target)) setHeld(true)
    }
    const onUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') setHeld(false)
    }
    // Same reset the flow applies to its own key trackers: a blurred window or an
    // opened context menu swallows the keyup, so the gesture has to end here.
    const reset = () => setHeld(false)

    window.addEventListener('keydown', onDown)
    window.addEventListener('keyup', onUp)
    window.addEventListener('blur', reset)
    window.addEventListener('contextmenu', reset)
    return () => {
      window.removeEventListener('keydown', onDown)
      window.removeEventListener('keyup', onUp)
      window.removeEventListener('blur', reset)
      window.removeEventListener('contextmenu', reset)
    }
  }, [])

  return held
}

/**
 * Makes a held Space the ADDITIVE-pick key: React Flow's `addSelectedNodes` only grows
 * the selection while this flag is set, and the tracker that normally sets it is
 * useKeyPress(multiSelectionKeyCode) — the same tracker that cannot see a trusted Space
 * here (see specs/2026-10-16-canvas-box-select-design.md). So the flag is driven from our
 * own Space state, exactly like `selectionOnDrag`, and it is re-asserted on every change
 * rather than set once: tapping Ctrl/Cmd mid-gesture (Space + Ctrl+C) makes React Flow's
 * own tracker clear the flag on keyup.
 *
 * Call this inside the ReactFlowProvider tree (the editor's App does), together with
 * `useSpaceNodePick`.
 */
export function useSpaceMultiSelect(spaceHeld: boolean): void {
  const store = useStoreApi()
  const multiSelectionActive = useStore((s) => s.multiSelectionActive)
  /** Only the flag THIS hook set is ours to clear: Meta/Control own theirs. */
  const forced = useRef(false)

  useEffect(() => {
    if (spaceHeld) {
      // Re-asserted on every change rather than set once: tapping Ctrl/Cmd
      // mid-gesture makes React Flow clear the flag on its keyup, which would
      // silently revert the next Space+click from additive to replacing.
      if (!multiSelectionActive) {
        forced.current = true
        store.setState({ multiSelectionActive: true })
      }
      return
    }
    // Released: give back what we took. A Ctrl/Meta that set the flag itself is
    // left for React Flow's own tracker to clear.
    if (forced.current) {
      forced.current = false
      if (store.getState().multiSelectionActive) store.setState({ multiSelectionActive: false })
    }
  }, [spaceHeld, multiSelectionActive, store])
}

/** The node whose box contains this client point; the topmost one wins on overlap. */
function nodeAtPoint(
  store: ReturnType<typeof useStoreApi>,
  clientX: number,
  clientY: number,
): InternalNode | null {
  const { nodeLookup, transform, domNode } = store.getState()
  const bounds = domNode?.getBoundingClientRect()
  if (!bounds) return null
  const [tx, ty, zoom] = transform
  const x = (clientX - bounds.left - tx) / zoom
  const y = (clientY - bounds.top - ty) / zoom
  let hit: InternalNode | null = null
  // Insertion order is render order, so the last match is the one the user sees.
  for (const node of nodeLookup.values()) {
    if (node.selectable === false) continue
    const at = node.internals?.positionAbsolute ?? node.position
    const width = node.measured?.width ?? 0
    const height = node.measured?.height ?? 0
    if (
      x >= at.x &&
      x <= at.x + width &&
      y >= at.y &&
      y <= at.y + height &&
      (node.zIndex ?? 0) >= (hit?.zIndex ?? 0)
    ) {
      hit = node
    }
  }
  return hit
}

/**
 * The click half of 「空格多选」 once the node layer is transparent to the pointer.
 *
 * A box has to begin on the pane, so while Space is held the nodes stop receiving
 * pointer events (see the module header) — which also means React Flow's own node
 * click never fires. A press that does not move past `SPACE_CLICK_TOLERANCE` is
 * therefore a pick, and it is settled here against the same store React Flow uses:
 * `addSelectedNodes` grows the selection because `useSpaceMultiSelect` set the
 * additive flag, and pressing an already-picked node drops it again.
 *
 * The still-press would otherwise WIPE the selection: React Flow's `Pane` treats a
 * pane press with no rectangle as a blank-canvas click and resets every selection.
 * `userSelectionRect` is the condition it checks, and clearing it here happens first
 * because this listener is capture-phase on an ancestor of the pane.
 */
export function useSpaceNodePick(spaceHeld: boolean): void {
  const store = useStoreApi()

  useEffect(() => {
    if (!spaceHeld) return
    const root = store.getState().domNode
    if (!root) return
    let pressedAt: { x: number; y: number } | null = null

    const onDown = (event: PointerEvent) => {
      pressedAt = event.button === 0 ? { x: event.clientX, y: event.clientY } : null
    }
    const onUp = (event: PointerEvent) => {
      const from = pressedAt
      pressedAt = null
      if (!from || event.button !== 0) return
      if (Math.hypot(event.clientX - from.x, event.clientY - from.y) > SPACE_CLICK_TOLERANCE) return
      store.setState({ userSelectionRect: null })
      const node = nodeAtPoint(store, event.clientX, event.clientY)
      if (!node) return
      const { addSelectedNodes, unselectNodesAndEdges } = store.getState()
      if (node.selected) unselectNodesAndEdges({ nodes: [node], edges: [] })
      else addSelectedNodes([node.id])
    }

    root.addEventListener('pointerdown', onDown, true)
    root.addEventListener('pointerup', onUp, true)
    return () => {
      root.removeEventListener('pointerdown', onDown, true)
      root.removeEventListener('pointerup', onUp, true)
    }
  }, [spaceHeld, store])
}
