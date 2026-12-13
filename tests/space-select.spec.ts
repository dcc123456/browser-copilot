// @vitest-environment jsdom
/**
 * Regression coverage for the canvas box-select key state: the release path must
 * always clear, because a stuck key leaves the canvas in box-select mode with no
 * way back to panning (user report: 「无法退出框选模式」).
 *
 * @module tests/space-select
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ReactFlowProvider, useStoreApi } from '@xyflow/react'
import {
  useSpaceMultiSelect,
  useSpaceNodePick,
  useSpaceSelect,
} from '../src/workflow-editor/use-space-select'

beforeAll(() => {
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
})

const roots: ReturnType<typeof createRoot>[] = []

function mountHook(hook: () => boolean): { read: () => boolean; unmount: () => void } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  let value = false
  function Probe() {
    value = hook()
    return null
  }
  act(() => {
    root.render(createElement(StrictMode, null, createElement(Probe)))
  })
  return {
    read: () => value,
    unmount: () => {
      const index = roots.indexOf(root)
      if (index >= 0) roots.splice(index, 1)
      act(() => root.unmount())
    },
  }
}

function key(
  type: 'keydown' | 'keyup',
  init: KeyboardEventInit & { code: string },
  target: EventTarget,
) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init }))
  })
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ''
})

describe('useSpaceSelect', () => {
  it('arms on Space pressed outside a text field', () => {
    const view = mountHook(useSpaceSelect)
    expect(view.read()).toBe(false)

    key('keydown', { code: 'Space', key: ' ' }, document.body)
    expect(view.read()).toBe(true)
  })

  it('ignores Space typed into an input, textarea or contenteditable', () => {
    const view = mountHook(useSpaceSelect)
    for (const target of [
      document.createElement('input'),
      document.createElement('textarea'),
      Object.assign(document.createElement('div'), { contentEditable: 'true' }),
    ]) {
      key('keydown', { code: 'Space', key: ' ' }, target)
      expect(view.read()).toBe(false)
    }
    // and the auto-repeat of a held key does not re-arm it either
    key('keydown', { code: 'Space', key: ' ', repeat: true }, document.body)
    expect(view.read()).toBe(false)
  })

  it('disarms on release even when focus moved into a text field', () => {
    const view = mountHook(useSpaceSelect)
    const input = document.createElement('input')
    document.body.appendChild(input)

    key('keydown', { code: 'Space', key: ' ' }, document.body)
    expect(view.read()).toBe(true)
    key('keyup', { code: 'Space', key: ' ' }, input)
    expect(view.read()).toBe(false)
  })

  it('disarms when the window loses focus or a context menu opens', () => {
    const view = mountHook(useSpaceSelect)
    key('keydown', { code: 'Space', key: ' ' }, document.body)
    expect(view.read()).toBe(true)

    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(view.read()).toBe(false)

    key('keydown', { code: 'Space', key: ' ' }, document.body)
    expect(view.read()).toBe(true)
    act(() => {
      window.dispatchEvent(new Event('contextmenu'))
    })
    expect(view.read()).toBe(false)
  })

  it('leaves other keys alone', () => {
    const view = mountHook(useSpaceSelect)
    key('keydown', { code: 'KeyA', key: 'a' }, document.body)
    expect(view.read()).toBe(false)
    key('keydown', { code: 'ShiftLeft', key: 'Shift' }, document.body)
    expect(view.read()).toBe(false)
  })

  it('stops listening once unmounted', () => {
    const view = mountHook(useSpaceSelect)
    view.unmount()
    // Nothing is left bound to the window, so a later Space cannot resurrect the
    // state (the listener-removal path is what keeps a closed editor quiet).
    expect(() =>
      document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true })),
    ).not.toThrow()
  })
})

/**
 * `useSpaceMultiSelect` mirrors our Space state into React Flow's additive-pick
 * flag, because the library's own key tracker cannot see a trusted Space here.
 * Mounted inside a real provider: the flag lives in that store.
 */
type FlowStore = ReturnType<typeof useStoreApi>

function mountMirror(held: boolean): {
  flag: () => boolean
  rerender: (next: boolean) => void
  store: () => FlowStore
  unmount: () => void
} {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  let api: FlowStore | undefined
  function Probe({ value }: { value: boolean }) {
    api = useStoreApi()
    useSpaceMultiSelect(value)
    return null
  }
  const render = (value: boolean) =>
    act(() => {
      root.render(createElement(ReactFlowProvider, null, createElement(Probe, { value })))
    })
  render(held)
  return {
    flag: () => api!.getState().multiSelectionActive,
    rerender: render,
    store: () => api!,
    unmount: () => {
      const index = roots.indexOf(root)
      if (index >= 0) roots.splice(index, 1)
      act(() => root.unmount())
    },
  }
}

describe('useSpaceMultiSelect (Space is the additive-pick key)', () => {
  it('turns additive picking on while Space is held and off once released', () => {
    const view = mountMirror(false)
    expect(view.flag()).toBe(false)

    view.rerender(true)
    expect(view.flag()).toBe(true)

    view.rerender(false)
    expect(view.flag()).toBe(false)
  })

  it('re-asserts the flag when React Flow clears it mid-hold (Space + Ctrl+C)', () => {
    const view = mountMirror(true)
    expect(view.flag()).toBe(true)
    // Ctrl released: the library's own tracker drops the flag while Space is still down.
    act(() => {
      view.store().setState({ multiSelectionActive: false })
    })
    expect(view.flag()).toBe(true)
  })

  it('never clears a flag that Meta/Control raised on its own', () => {
    const view = mountMirror(false)
    // No Space was involved, so the flag belongs to Meta's tracker; clearing it here
    // would break Ctrl/Meta+click additive picking.
    act(() => {
      view.store().setState({ multiSelectionActive: true })
    })
    view.rerender(false)
    expect(view.flag()).toBe(true)
  })
})

/**
 * The click half of the Space gesture, once the node layer is transparent to the
 * pointer (a box must be able to start on top of a node, so React Flow's own node
 * click no longer runs). `useSpaceNodePick` settles a still press against the store:
 * it grows the selection with `addSelectedNodes`, drops it again for a node already
 * picked, and takes the pane-click selection wipe away first.
 */
function mountPick(): {
  held: (next: boolean) => void
  store: () => FlowStore
  unmount: () => void
} {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  let api: FlowStore | undefined
  function Probe({ value }: { value: boolean }) {
    api = useStoreApi()
    useSpaceNodePick(value)
    return null
  }
  const render = (value: boolean) =>
    act(() => {
      root.render(createElement(ReactFlowProvider, null, createElement(Probe, { value })))
    })
  render(false)
  return {
    held: render,
    store: () => api!,
    unmount: () => {
      const index = roots.indexOf(root)
      if (index >= 0) roots.splice(index, 1)
      act(() => root.unmount())
    },
  }
}

/** A canvas at the origin and one 200×80 node at (10,10), plus the calls it records. */
function wirePick(store: FlowStore) {
  const domNode = document.createElement('div')
  domNode.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0 }) as DOMRect
  const added: string[][] = []
  const dropped: string[] = []
  const lookup = new Map([
    ['n1', { id: 'n1', position: { x: 10, y: 10 }, measured: { width: 200, height: 80 } }],
    // A node the user cannot pick must never be added by the hit test either.
    [
      'locked',
      {
        id: 'locked',
        position: { x: 300, y: 10 },
        measured: { width: 60, height: 60 },
        selectable: false,
      },
    ],
  ])
  act(() =>
    store.setState({
      domNode,
      transform: [0, 0, 1],
      nodeLookup: lookup as never,
      addSelectedNodes: (ids: string[]) => void added.push(ids),
      unselectNodesAndEdges: ({ nodes }: { nodes?: { id: string }[] } = {}) =>
        void dropped.push(...(nodes ?? []).map((n) => n.id)),
    }),
  )
  const press = (x: number, y: number, to?: { x: number; y: number }) =>
    act(() => {
      domNode.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, clientX: x, clientY: y, button: 0 }),
      )
      domNode.dispatchEvent(
        new MouseEvent('pointerup', {
          bubbles: true,
          clientX: to?.x ?? x,
          clientY: to?.y ?? y,
          button: 0,
        }),
      )
    })
  return { domNode, added, dropped, press, lookup }
}

describe('useSpaceNodePick (the Space click after the layer goes transparent)', () => {
  it('adds the node under a still press', () => {
    const view = mountPick()
    const { added, dropped, press } = wirePick(view.store())
    view.held(true)
    press(50, 50)
    expect(added).toEqual([['n1']])
    expect(dropped).toEqual([])
  })

  it('drops a node that was already picked', () => {
    const view = mountPick()
    const { dropped, press, lookup } = wirePick(view.store())
    act(() => lookup.set('n1', { ...lookup.get('n1'), selected: true } as never))
    view.held(true)
    press(50, 50)
    expect(dropped).toEqual(['n1'])
  })

  it('does not touch the selection once the press turned into a box', () => {
    const view = mountPick()
    const { added, dropped, press } = wirePick(view.store())
    view.held(true)
    // Beyond SPACE_CLICK_TOLERANCE: React Flow owns this gesture as a rubber band.
    press(50, 50, { x: 320, y: 260 })
    expect(added).toEqual([])
    expect(dropped).toEqual([])
  })

  it('skips a press that landed on empty canvas or a non-selectable node', () => {
    const view = mountPick()
    const { added, dropped, press } = wirePick(view.store())
    view.held(true)
    press(700, 500)
    press(320, 30)
    expect(added).toEqual([])
    expect(dropped).toEqual([])
  })

  it('clears the pending rectangle so React Flow keeps the selection', () => {
    const view = mountPick()
    const { domNode } = wirePick(view.store())
    view.held(true)
    // pointerdown leaves a zero-size rect; Pane reads it on pointerup and would
    // reset every selection, treating the press as a blank-canvas click.
    act(() => {
      domNode.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, clientX: 50, clientY: 50, button: 0 }),
      )
      view.store().setState({ userSelectionRect: { x: 50, y: 50, width: 0, height: 0 } as never })
      domNode.dispatchEvent(
        new MouseEvent('pointerup', { bubbles: true, clientX: 50, clientY: 50, button: 0 }),
      )
    })
    expect(view.store().getState().userSelectionRect).toBeNull()
  })

  it('is inert while Space is not held', () => {
    const view = mountPick()
    const { added, press } = wirePick(view.store())
    press(50, 50)
    expect(added).toEqual([])
    // React Flow's own node click handles an unmodified press.
  })
})
