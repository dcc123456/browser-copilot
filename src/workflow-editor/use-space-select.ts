/**
 * Space-key state for the canvas multi-select gesture (box-select + additive pick).
 *
 * React Flow matches its selection key inside `useKeyPress`, and in this app a
 * TRUSTED Space never reaches that window-level handler (see
 * `specs/2026-10-16-canvas-box-select-design.md` for the probe evidence), while
 * Shift does. The user asked for Space and not Shift, so we watch Space ourselves —
 * the same window channel that always sees it — and feed the result into the two
 * props React Flow honours without any key matching: `selectionOnDrag` for the box
 * and the store's `multiSelectionActive` for click-to-add. Release is unconditional:
 * focus can move into a text field while the key is held, and a keyup we ignored
 * would leave the canvas locked in box-select mode with no way out.
 *
 * @module workflow-editor/use-space-select
 */
import { useEffect, useRef, useState } from 'react'
import { useStore, useStoreApi } from '@xyflow/react'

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
 * Makes a held Space the ADDITIVE-pick key: while it is down, clicking a node grows
 * the selection instead of replacing it, so 「按住空格多选」 means both gestures —
 * drag a box, or click the nodes one by one.
 *
 * React Flow only adds while the store's `multiSelectionActive` flag is set, and that
 * flag is written by useKeyPress(multiSelectionKeyCode) — the same tracker that cannot
 * see a trusted Space here (see specs/2026-10-16-canvas-box-select-design.md). So the
 * flag is driven from our own Space state, exactly like `selectionOnDrag`, and it is
 * re-asserted on every change rather than set once: tapping Ctrl/Cmd mid-gesture
 * (Space + Ctrl+C) makes React Flow's own tracker clear the flag on keyup.
 *
 * Call this inside the ReactFlowProvider tree (the editor's App does).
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
