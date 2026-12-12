// @vitest-environment jsdom
/**
 * The save-location card is the attended half of `save-local`: the worker asks,
 * the card's click opens the OS picker (transient user activation lives only in
 * a real gesture) and writes the bytes. These tests pin the answers the worker
 * receives, because each one changes what the run does:
 *
 * - non-interactive request → immediate `{ok:false, canceled:false}`, no card,
 *   so an unattended run never waits for a human;
 * - choose location → `showSaveFilePicker` + `createWritable` + `{ok:true}`;
 * - 「保存到扩展下载目录」 → `{fallback:true}`, the caller writes its own folder;
 * - ignored card → fallback after 45 s, so the run cannot stall forever;
 * - dismissed picker → `{canceled:true}`; failed write → plain failure.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { messagesFor } from '../src/lib/i18n'
import { SAVE_PICKER_REQUEST, type SavePickerRequest } from '../src/lib/download-dir'
import { I18nProvider } from '../src/sidepanel/i18n'
import SaveLocationCardHost from '../src/sidepanel/SaveLocationCard'

beforeAll(() => {
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
})

type MessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
) => boolean | undefined

const listeners: MessageListener[] = []
const roots: Root[] = []

function mount(): HTMLDivElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  const tree: ReactElement = createElement(
    I18nProvider,
    { value: { locale: 'en', t: messagesFor('en') } },
    createElement(SaveLocationCardHost),
  )
  act(() => root.render(tree))
  return container
}

/** Deliver a save request the way `chrome.runtime.sendMessage` would. */
function request(payload: Partial<SavePickerRequest['payload']> = {}): {
  returned: boolean | undefined
  answer: Promise<unknown>
} {
  const listener = listeners[listeners.length - 1]
  if (!listener) throw new Error('SaveLocationCardHost did not register a listener')
  let resolveAnswer!: (response: unknown) => void
  const answer = new Promise<unknown>((resolve) => {
    resolveAnswer = resolve
  })
  const message: SavePickerRequest = {
    type: SAVE_PICKER_REQUEST,
    payload: {
      requestId: `req-${Math.random().toString(36).slice(2)}`,
      suggestedName: 'report.txt',
      text: 'hello',
      interactive: true,
      ...payload,
    },
  }
  let returned: boolean | undefined
  // Rendering a card is a state update; deliver inside act so it flushes.
  act(() => {
    returned = listener(message, {} as chrome.runtime.MessageSender, (response) =>
      resolveAnswer(response),
    )
  })
  return { returned, answer }
}

function buttonWithText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')].find((candidate) =>
    candidate.textContent?.includes(text),
  )
  if (!button) throw new Error(`no button containing "${text}"`)
  return button
}

/** A file handle whose writable records everything written through it. */
function saveHandle(writes: unknown[]): FileSystemFileHandle {
  return {
    createWritable: async () => ({
      write: async (chunk: unknown) => {
        writes.push(chunk)
      },
      close: async () => {},
    }),
  } as unknown as FileSystemFileHandle
}

function stubShowSaveFilePicker(implementation: () => Promise<FileSystemFileHandle>): void {
  Object.defineProperty(window, 'showSaveFilePicker', {
    value: vi.fn(implementation),
    configurable: true,
    writable: true,
  })
}

beforeEach(() => {
  vi.stubGlobal('chrome', {
    runtime: {
      onMessage: {
        addListener: (listener: MessageListener) => listeners.push(listener),
        removeListener: (listener: MessageListener) => {
          const index = listeners.indexOf(listener)
          if (index >= 0) listeners.splice(index, 1)
        },
      },
    },
  })
})

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  listeners.splice(0)
  document.body.innerHTML = ''
  delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('save-location card', () => {
  it('refuses a non-interactive request at once and renders no card', async () => {
    const container = mount()

    const { returned, answer } = request({ interactive: false })

    await expect(answer).resolves.toEqual({ ok: false, canceled: false })
    expect(returned).toBeUndefined()
    expect(container.textContent).toBe('')
    expect(container.querySelector('button')).toBeNull()
  })

  it('renders one card naming the suggested file for an interactive request', () => {
    const container = mount()

    const { returned } = request({ suggestedName: '月报.csv', interactive: true })

    expect(returned).toBe(true)
    expect(container.textContent).toContain('月报.csv')
    expect(container.textContent).toContain('Choose save location…')
    expect(container.textContent).toContain('Save to the extension downloads folder')
  })

  it('opens the picker synchronously, writes the text and answers ok', async () => {
    const writes: unknown[] = []
    stubShowSaveFilePicker(async () => saveHandle(writes))
    const container = mount()
    const { answer } = request({ suggestedName: 'note.txt', text: 'hello world' })

    await act(async () => {
      buttonWithText(container, 'Choose save location…').click()
    })

    await expect(answer).resolves.toEqual({ ok: true })
    expect(window.showSaveFilePicker).toHaveBeenCalledWith({ suggestedName: 'note.txt' })
    expect(writes).toEqual(['hello world'])
    // The answered card removes itself.
    expect(container.querySelector('button')).toBeNull()
  })

  it('writes decoded bytes for a base64 payload', async () => {
    const writes: unknown[] = []
    stubShowSaveFilePicker(async () => saveHandle(writes))
    const container = mount()
    const { answer } = request({ suggestedName: 'shot.png', text: undefined, base64: 'AQID' })

    await act(async () => {
      buttonWithText(container, 'Choose save location…').click()
    })

    await expect(answer).resolves.toEqual({ ok: true })
    expect([...(writes[0] as Uint8Array)]).toEqual([1, 2, 3])
  })

  it('answers fallback when the user picks the extension downloads folder', async () => {
    const picker = vi.fn()
    stubShowSaveFilePicker(picker)
    const container = mount()
    const { answer } = request()

    await act(async () => {
      buttonWithText(container, 'Save to the extension downloads folder').click()
    })

    await expect(answer).resolves.toEqual({ ok: false, canceled: false, fallback: true })
    expect(picker).not.toHaveBeenCalled()
    expect(container.querySelector('button')).toBeNull()
  })

  it('answers canceled when the OS picker is dismissed', async () => {
    stubShowSaveFilePicker(async () => {
      throw new DOMException('The user aborted a request.', 'AbortError')
    })
    const container = mount()
    const { answer } = request()

    await act(async () => {
      buttonWithText(container, 'Choose save location…').click()
    })

    await expect(answer).resolves.toEqual({ ok: false, canceled: true })
  })

  it('answers a plain failure when the picker itself errors', async () => {
    stubShowSaveFilePicker(async () => {
      throw new DOMException('No permission', 'NotAllowedError')
    })
    const container = mount()
    const { answer } = request()

    await act(async () => {
      buttonWithText(container, 'Choose save location…').click()
    })

    await expect(answer).resolves.toEqual({ ok: false, canceled: false })
  })

  it('answers a plain failure when the write through the picked handle fails', async () => {
    stubShowSaveFilePicker(
      async () =>
        ({
          createWritable: async () => {
            throw new DOMException('disk full', 'QuotaExceededError')
          },
        }) as unknown as FileSystemFileHandle,
    )
    const container = mount()
    const { answer } = request()

    await act(async () => {
      buttonWithText(container, 'Choose save location…').click()
    })

    await expect(answer).resolves.toEqual({ ok: false, canceled: false })
  })

  it('auto-answers the fallback after 45s so an ignored card cannot stall a run', async () => {
    vi.useFakeTimers()
    const container = mount()
    const { answer } = request()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000)
    })

    await expect(answer).resolves.toEqual({ ok: false, canceled: false, fallback: true })
    expect(container.querySelector('button')).toBeNull()
  })
})
