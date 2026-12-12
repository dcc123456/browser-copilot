// @vitest-environment jsdom
/**
 * Regression: in workflow-generation mode, skipping the save card once made it
 * never re-appear for the rest of the conversation (user report: 第一次跳过了
 * 工作流保存，后续就再也不会弹出工作流保存弹窗了).
 *
 * `maybePromptSaveWorkflow` dedupes on the step count of the last card it asked
 * about. The gate was scoped to the conversation, so a Skip (or a Save, or
 * closing the popup) left the count behind and every later turn whose draft had
 * the same or fewer steps returned silently — no card, no notice. The popup's
 * "opened once per card" guard is the other half and must reset with the gate on
 * a NEW turn.
 *
 * Invariant pinned here: the gate dedupes repeated `done` events of ONE turn
 * only; a new generation turn is offered the card again and its popup reopens.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ sendCommand: vi.fn() }))

vi.mock('../src/lib/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/messages')>()
  return { ...actual, sendCommand: mocks.sendCommand }
})

beforeAll(() => {
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  // jsdom implements neither scrolling API; the transcript log auto-scrolls.
  for (const method of ['scrollTo', 'scrollBy'] as const) {
    Object.defineProperty(Element.prototype, method, { value: () => {}, configurable: true })
  }
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    value: () => {},
    configurable: true,
  })
})

import { act } from 'react'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Command } from '../src/lib/messages'
import type { Workflow } from '../src/lib/workflow/types'
import ChatTab from '../src/sidepanel/ChatTab'

/** Three save-worthy action nodes plus the trigger head. */
function baseWorkflow(): Workflow {
  return {
    id: 'wf-reprompt',
    name: 'demo-workflow',
    description: '',
    trigger: { type: 'manual' },
    settings: { saveLog: false, debugMode: false, notification: false, reuseLastState: false },
    table: [],
    drawflow: {
      nodes: [
        { id: 'n0', label: 'trigger', position: { x: 0, y: 0 }, data: { blockId: 'trigger' } },
        {
          id: 'n1',
          label: 'open-url',
          position: { x: 160, y: 80 },
          data: { blockId: 'event-open-url', url: 'https://a.com', description: '打开页面' },
        },
        {
          id: 'n2',
          label: 'wait-connections',
          position: { x: 160, y: 220 },
          data: { blockId: 'wait-connections', description: '等待页面加载' },
        },
        {
          id: 'n3',
          label: 'click',
          position: { x: 160, y: 360 },
          data: { blockId: 'event-click', selector: '.go', description: '点击元素' },
        },
      ],
      edges: [
        { id: 'e0', source: 'n0', target: 'n1' },
        { id: 'e1', source: 'n1', target: 'n2' },
        { id: 'e2', source: 'n2', target: 'n3' },
      ],
    },
    createdAt: 1,
    updatedAt: 1,
  }
}

const saveCommands: Extract<Command, { type: 'workflows.save' }>[] = []
let draftRequests = 0

const portMessageListeners: ((message: unknown) => void)[] = []
const fakePort = {
  postMessage: vi.fn(),
  disconnect: vi.fn(),
  onMessage: {
    addListener: (fn: (message: unknown) => void) => portMessageListeners.push(fn),
    removeListener: (fn: (message: unknown) => void) => {
      const index = portMessageListeners.indexOf(fn)
      if (index >= 0) portMessageListeners.splice(index, 1)
    },
  },
  onDisconnect: { addListener: () => {}, removeListener: () => {} },
}

beforeEach(() => {
  saveCommands.length = 0
  draftRequests = 0
  portMessageListeners.length = 0
  mocks.sendCommand.mockReset()
  mocks.sendCommand.mockImplementation(async (command: Command) => {
    switch (command.type) {
      case 'history.list':
        return { type: 'history.list', entries: [] }
      case 'conversations.list':
        return { type: 'conversations.list', conversations: [] }
      case 'settings.get':
        return { type: 'settings', settings: { mode: 'workflow' } }
      case 'settings.set':
        return { type: 'settings', settings: { mode: 'workflow', ...command.patch } }
      case 'workflows.draft.get':
        draftRequests += 1
        return { type: 'workflows.draft', workflow: baseWorkflow() }
      case 'workflows.probe':
        return { type: 'workflows.probe', probes: null }
      case 'workflows.draft.clear':
        return { type: 'workflows.draft.clear' }
      case 'workflows.save':
        saveCommands.push(command)
        return { type: 'workflows.save' }
      default:
        throw new Error(`unexpected command: ${command.type}`)
    }
  })
  vi.stubGlobal('chrome', {
    runtime: {
      connect: vi.fn(() => fakePort),
      sendMessage: vi.fn(async () => undefined),
      onMessage: { addListener: () => {}, removeListener: () => {} },
    },
    windows: { getCurrent: vi.fn(async () => ({ id: 1 })) },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

/** Mount the real ChatTab with the mocked command channel. */
const renderChat = async (): Promise<{ container: HTMLElement; root: Root }> => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      createElement(ChatTab, { skills: [], activeSkillId: null, onSelectSkill: () => {} }),
    )
  })
  await flush()
  return { container, root }
}

const unmount = async (container: HTMLElement, root: Root): Promise<void> => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
}

/** Send one turn through the composer, like a real send. */
const sendTurn = async (container: HTMLElement, text: string): Promise<void> => {
  const textarea = container.querySelector('textarea')!
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )!.set!
  await act(async () => {
    setter.call(textarea, text)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const send = container.querySelector('button[aria-label="Send"]')
  expect(send).not.toBeNull()
  await act(async () => {
    send!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

/** Emit the worker's end-of-turn `done` to every panel listener. */
const emitDone = async (): Promise<void> => {
  await act(async () => {
    for (const listener of portMessageListeners) listener({ type: 'done' })
  })
  await flush()
  await flush()
}

const saveDialog = (): HTMLElement | null =>
  document.body.querySelector<HTMLElement>('[role="dialog"]')

const clickBodyButton = async (label: string): Promise<void> => {
  const button = [...document.body.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === label,
  )
  expect(button).toBeDefined()
  await act(async () => {
    button!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

/** The popup header's collapse button (a minus glyph with an aria-label). */
const closePopup = async (): Promise<void> => {
  const closeButton = document.body.querySelector<HTMLButtonElement>(
    'button[aria-label="Run in background"]',
  )
  expect(closeButton).not.toBeNull()
  await act(async () => {
    closeButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

describe('save card re-prompts on a later turn in the same conversation', () => {
  it('re-offers the card and reopens its popup after the user clicked Skip', async () => {
    const { container, root } = await renderChat()
    try {
      // Turn 1: the end-of-turn draft opens the save card popup.
      await sendTurn(container, 'book the flight')
      await emitDone()
      expect(saveDialog()?.getAttribute('aria-label')).toBe('demo-workflow')

      // The user declines with Skip: the card and its popup go away.
      await clickBodyButton('Skip')
      expect(saveDialog()).toBeNull()
      expect(container.textContent).not.toContain('Save as workflow')

      // Turn 2 in the SAME conversation: the model drafts the same-size graph.
      await sendTurn(container, 'book the flight again')
      await emitDone()

      // The new turn is offered a card again, with its popup auto-opened.
      expect(draftRequests).toBeGreaterThanOrEqual(2)
      const dialog = saveDialog()
      expect(dialog).not.toBeNull()
      expect(dialog!.getAttribute('aria-label')).toBe('demo-workflow')
      expect(document.body.textContent).toContain('Save as workflow')
    } finally {
      await unmount(container, root)
    }
  })

  it('re-offers the card after the previous card was saved, not only after Skip', async () => {
    const { container, root } = await renderChat()
    try {
      await sendTurn(container, 'book the flight')
      await emitDone()
      await clickBodyButton('Save as workflow')
      expect(saveCommands).toHaveLength(1)
      expect(saveDialog()).toBeNull()

      await sendTurn(container, 'describe the trip')
      await emitDone()

      // A completed save is not a reason to stay silent for the conversation.
      expect(saveDialog()?.getAttribute('aria-label')).toBe('demo-workflow')
      expect(document.body.textContent).toContain('Save as workflow')
    } finally {
      await unmount(container, root)
    }
  })

  it('dedupes a repeated done for one turn: a dismissed card does not pop back', async () => {
    const { container, root } = await renderChat()
    try {
      await sendTurn(container, 'book the flight')
      await emitDone()
      expect(saveDialog()).not.toBeNull()

      // The user closes the popup; the card stays inline.
      await closePopup()
      expect(saveDialog()).toBeNull()
      expect(container.querySelectorAll('[data-kind="workflow"]')).toHaveLength(1)

      // A duplicate `done` for the SAME turn must not prompt again: no new
      // card, no reopening of the one the user just dismissed.
      await emitDone()
      expect(saveDialog()).toBeNull()
      expect(container.querySelectorAll('[data-kind="workflow"]')).toHaveLength(1)
    } finally {
      await unmount(container, root)
    }
  })
})
