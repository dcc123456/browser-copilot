/**
 * Panel chat model-call recovery (see specs/2026-12-15-chat-model-recovery-design.md
 * §3.2): a top-level interactive panel turn keeps going when a model request
 * fails — it waits out transient failures, degrades rejected request parameters
 * one step at a time, and falls back to the provider's next model. Unattended
 * and sub-agent turns keep the fail-fast path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runAgentTurn } from '../src/background/agent'
import { LlmError, streamCompletion } from '../src/lib/llm'
import type { AgentServerMessage } from '../src/lib/messages'

vi.mock('../src/lib/llm', async (importActual) => {
  const actual = await importActual<typeof import('../src/lib/llm')>()
  return { ...actual, streamCompletion: vi.fn() }
})

const getActiveProviderMock = vi.fn()
vi.mock('../src/lib/storage', async (importActual) => {
  const actual = await importActual<typeof import('../src/lib/storage')>()
  return { ...actual, getActiveProvider: (...args: unknown[]) => getActiveProviderMock(...args) }
})

const streamMock = vi.mocked(streamCompletion)

/** The request fields the recovery loop reads, omits or rewrites. */
interface RecordedRequest {
  model?: string
  tools?: unknown[]
  temperature?: number
  maxTokens?: number
  thinking?: string
  initialDelivered?: string
  retry?: { retries: number; delayMs: number }
}

interface StreamHandlers {
  onText?: (delta: string) => void
  onUsage?: (usage: {
    inputTokens: number
    outputTokens: number
    cachedInputTokens?: number
    reasoningTokens?: number
    totalTokens: number
  }) => void
}

const PROVIDER = { apiKey: 'k', baseUrl: 'https://x', model: 'm', label: 'test' }

const BACKOFF_STATUS = 'Model request failed — retrying in 2s (attempt 1)…'
const DROP_THINKING_STATUS = 'The model rejected the thinking setting — retrying without it…'
const DROP_SAMPLING_STATUS =
  'The model rejected the sampling settings — retrying without temperature and max tokens…'
const DROP_TOOLS_STATUS = 'The model rejected the tool definitions — retrying without tools…'

beforeEach(() => {
  getActiveProviderMock.mockResolvedValue(PROVIDER)
})

afterEach(() => {
  streamMock.mockReset()
  getActiveProviderMock.mockReset()
  vi.useRealTimers()
})

function requestAt(index: number): RecordedRequest {
  const call = streamMock.mock.calls[index]
  if (!call) throw new Error(`no model request at index ${index}`)
  return call[0] as unknown as RecordedRequest
}

function statusTexts(sent: AgentServerMessage[]): string[] {
  return sent
    .filter(
      (message): message is Extract<AgentServerMessage, { type: 'status' }> =>
        message.type === 'status',
    )
    .map((message) => message.text)
}

function sendRecorder() {
  const sent: AgentServerMessage[] = []
  return {
    sent,
    send: (message: AgentServerMessage): void => {
      sent.push(message)
    },
  }
}

function baseDeps(overrides: Partial<Parameters<typeof runAgentTurn>[1]> = {}) {
  return {
    send: (_message: AgentServerMessage): void => {},
    confirm: vi.fn(async () => true),
    askUser: vi.fn(async () => ({ answer: 'A', cancelled: false })),
    conversationId: `conv-${Math.random().toString(36).slice(2)}`,
    getMode: async () => 'semi' as const,
    getToolConfig: async () => ({ disabledTools: [] as string[], basePrompt: '' }),
    ...overrides,
  } as Parameters<typeof runAgentTurn>[1]
}

/** A panel turn: `takeInterjections` is what marks the caller interactive. */
function panelDeps(overrides: Partial<Parameters<typeof runAgentTurn>[1]> = {}) {
  return baseDeps({ takeInterjections: () => [], ...overrides })
}

/** The terminal failure the transport finally surfaces after its own retries. */
function networkError(): LlmError {
  return new LlmError(
    'Cannot reach https://x/chat/completions: network error. Check the base URL, your network, and whether the endpoint allows browser-extension requests.',
    { transient: true },
  )
}

function askUserCall(id: string) {
  return {
    id,
    type: 'function' as const,
    function: {
      name: 'ask_user',
      arguments: JSON.stringify({
        question: 'Which?',
        options: [
          { label: 'A', pros: 'fast', cons: 'risky' },
          { label: 'B', pros: 'safe', cons: 'slow' },
        ],
      }),
    },
  }
}

describe('transient failures on a panel turn', () => {
  it('waits out a network failure and finishes the turn with no error entry', async () => {
    vi.useFakeTimers()
    streamMock
      .mockImplementationOnce((async (_request: unknown, handlers: StreamHandlers) => {
        // A provider can report usage before the stream dies; it still counts.
        handlers.onUsage?.({ inputTokens: 10, outputTokens: 2, totalTokens: 12 })
        throw networkError()
      }) as never)
      .mockImplementationOnce((async (_request: unknown, handlers: StreamHandlers) => {
        handlers.onText?.('Recovered.')
        handlers.onUsage?.({ inputTokens: 20, outputTokens: 5, totalTokens: 25 })
        return { content: 'Recovered.', toolCalls: [] }
      }) as never)

    const { sent, send } = sendRecorder()
    const history: { role: string; content?: string }[] = [{ role: 'user', content: 'hi' }]
    const pending = runAgentTurn(history as never, panelDeps({ send }) as never)

    await vi.advanceTimersByTimeAsync(0)
    expect(streamMock).toHaveBeenCalledTimes(1)
    expect(statusTexts(sent)).toContain(BACKOFF_STATUS)

    await vi.advanceTimersByTimeAsync(2_000)
    const usage = await pending

    expect(streamMock).toHaveBeenCalledTimes(2)
    // The panel retry keeps the transport's own reconnect policy intact.
    expect(streamMock.mock.calls[1]?.[0]).toMatchObject({
      retry: { retries: 10, delayMs: 5_000 },
    })
    // Nothing was shown before the failure, so there is nothing to continue from.
    expect(requestAt(1).initialDelivered).toBeUndefined()
    expect(history.at(-1)).toMatchObject({ role: 'assistant', content: 'Recovered.' })
    // Usage from the failed attempt and the successful one both count toward the turn.
    expect(usage).toMatchObject({ inputTokens: 30, outputTokens: 7, totalTokens: 37 })
    expect(
      sent
        .filter(
          (message): message is Extract<AgentServerMessage, { type: 'usage' }> =>
            message.type === 'usage',
        )
        .map((message) => message.usage.totalTokens),
    ).toEqual([12, 37])
    expect(sent.filter((message) => message.type === 'error')).toHaveLength(0)
  })

  it('continues from already-streamed text without duplicating or losing it', async () => {
    vi.useFakeTimers()
    streamMock
      .mockImplementationOnce((async (_request: unknown, handlers: StreamHandlers) => {
        handlers.onText?.('Half ')
        throw networkError()
      }) as never)
      .mockImplementationOnce((async (_request: unknown, handlers: StreamHandlers) => {
        handlers.onText?.('reply.')
        // A real transport returns prior text plus the continuation in `content`.
        return { content: 'Half reply.', toolCalls: [] }
      }) as never)

    const { sent, send } = sendRecorder()
    const history: { role: string; content?: string }[] = [{ role: 'user', content: 'hi' }]
    const pending = runAgentTurn(history as never, panelDeps({ send }) as never)

    await vi.advanceTimersByTimeAsync(0)
    expect(streamMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2_000)
    await pending

    expect(requestAt(1).initialDelivered).toBe('Half ')
    expect(history.at(-1)).toMatchObject({ role: 'assistant', content: 'Half reply.' })
    const deltas = sent
      .filter(
        (message): message is Extract<AgentServerMessage, { type: 'delta' }> =>
          message.type === 'delta',
      )
      .map((message) => message.text)
    // Only the visible continuation is streamed; the earlier half is not re-sent.
    expect(deltas).toEqual(['Half ', 'reply.'])
  })

  it('backs off 2s, 5s, 10s, 20s, then 30s repeating, and still recovers', async () => {
    vi.useFakeTimers()
    // Seven failures exhaust the schedule once and repeat the 30s cap.
    const failures = 7
    for (let index = 0; index < failures; index += 1) {
      streamMock.mockRejectedValueOnce(networkError())
    }
    streamMock.mockResolvedValueOnce({ content: 'Finally.', toolCalls: [] } as never)

    const { sent, send } = sendRecorder()
    const pending = runAgentTurn(
      [{ role: 'user', content: 'hi' }] as never,
      panelDeps({ send }) as never,
    )

    const waitsMs = [2_000, 5_000, 10_000, 20_000, 30_000, 30_000, 30_000]
    await vi.advanceTimersByTimeAsync(0)
    for (const [index, waitMs] of waitsMs.entries()) {
      const attempt = index + 1
      expect(statusTexts(sent)).toContain(
        `Model request failed — retrying in ${waitMs / 1000}s (attempt ${attempt})…`,
      )
      expect(streamMock).toHaveBeenCalledTimes(attempt)
      await vi.advanceTimersByTimeAsync(waitMs)
    }
    await pending

    expect(streamMock).toHaveBeenCalledTimes(failures + 1)
    expect(
      statusTexts(sent).filter((text) => text.startsWith('Model request failed')),
    ).toHaveLength(failures)
  })

  it('stops the backoff immediately when the turn is aborted', async () => {
    vi.useFakeTimers()
    streamMock.mockRejectedValueOnce(networkError())
    const controller = new AbortController()
    const { sent, send } = sendRecorder()
    const history: { role: string; content?: string }[] = [{ role: 'user', content: 'hi' }]
    const pending = runAgentTurn(
      history as never,
      panelDeps({ send, signal: controller.signal }) as never,
    )

    await vi.advanceTimersByTimeAsync(0)
    expect(streamMock).toHaveBeenCalledTimes(1)
    expect(statusTexts(sent)).toContain(BACKOFF_STATUS)

    controller.abort()
    // The cancel path wins: the turn ends without an error entry or a retry.
    await expect(pending).resolves.toBeNull()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(streamMock).toHaveBeenCalledTimes(1)
    expect(history).toHaveLength(1)
    expect(sent.filter((message) => message.type === 'error')).toHaveLength(0)
  })
})

describe('rejected request parameters', () => {
  it('drops thinking after an unsupported-thinking rejection and keeps it dropped on later rounds', async () => {
    getActiveProviderMock.mockResolvedValue({ ...PROVIDER, thinkingEffort: 'medium' })
    streamMock
      .mockRejectedValueOnce(
        new LlmError(
          'The provider rejected a request parameter this model does not support (400)',
          {
            status: 400,
            code: 'unsupported-thinking',
          },
        ),
      )
      .mockResolvedValueOnce({ content: '', toolCalls: [askUserCall('c1')] } as never)
      .mockResolvedValueOnce({ content: 'Done.', toolCalls: [] } as never)

    const { sent, send } = sendRecorder()
    const history: { role: string; content?: string }[] = [{ role: 'user', content: 'go' }]
    await runAgentTurn(history as never, panelDeps({ send }) as never)

    expect(streamMock).toHaveBeenCalledTimes(3)
    expect(requestAt(0).thinking).toBe('medium')
    expect(requestAt(1).thinking).toBeUndefined()
    // The following round of the same turn does not send the rejected setting again.
    expect(requestAt(2).thinking).toBeUndefined()
    expect(statusTexts(sent)).toContain(DROP_THINKING_STATUS)
    expect(history.at(-1)).toMatchObject({ role: 'assistant', content: 'Done.' })
  })

  it('degrades temperature/max tokens first, then tools, and remembers both drops', async () => {
    getActiveProviderMock.mockResolvedValue({ ...PROVIDER, temperature: 0.7, maxTokens: 1024 })
    const badParameter = () =>
      new LlmError('The provider request failed (400 Bad Request): bad parameter', { status: 400 })
    streamMock
      .mockRejectedValueOnce(badParameter())
      .mockRejectedValueOnce(badParameter())
      .mockResolvedValueOnce({ content: 'Done.', toolCalls: [] } as never)

    const { sent, send } = sendRecorder()
    const history: { role: string; content?: string }[] = [{ role: 'user', content: 'go' }]
    await runAgentTurn(history as never, panelDeps({ send }) as never)

    expect(streamMock).toHaveBeenCalledTimes(3)
    // Round one sends the configured sampling fields and tools.
    expect(requestAt(0)).toMatchObject({ temperature: 0.7, maxTokens: 1024 })
    expect(requestAt(0).tools?.length).toBeGreaterThan(0)
    // First degradation: sampling is gone, tools are still there.
    expect(requestAt(1).temperature).toBeUndefined()
    expect(requestAt(1).maxTokens).toBeUndefined()
    expect(requestAt(1).tools?.length).toBeGreaterThan(0)
    // Second degradation: tools are gone too. The request now has nothing left
    // to give up, and this attempt succeeds.
    expect(requestAt(2).temperature).toBeUndefined()
    expect(requestAt(2).maxTokens).toBeUndefined()
    expect(requestAt(2).tools).toBeUndefined()

    const statuses = statusTexts(sent)
    expect(statuses).toContain(DROP_SAMPLING_STATUS)
    expect(statuses).toContain(DROP_TOOLS_STATUS)
    expect(statuses.indexOf(DROP_SAMPLING_STATUS)).toBeLessThan(statuses.indexOf(DROP_TOOLS_STATUS))
  })

  it('rethrows a 400 once the request has nothing left to drop', async () => {
    getActiveProviderMock.mockResolvedValue(PROVIDER)
    const failure = new LlmError('The provider request failed (400 Bad Request): bad parameter', {
      status: 400,
    })
    streamMock.mockRejectedValueOnce(failure)

    const { sent, send } = sendRecorder()
    await expect(
      runAgentTurn(
        [{ role: 'user', content: 'hi' }] as never,
        panelDeps({ send, getMode: async () => 'chat' as const }) as never,
      ),
    ).rejects.toBe(failure)
    expect(streamMock).toHaveBeenCalledTimes(1)
    expect(statusTexts(sent)).toEqual([])
  })

  it('leaves a context-length 400 to reactive compaction instead of degrading parameters', async () => {
    getActiveProviderMock.mockResolvedValue({ ...PROVIDER, temperature: 0.5, maxTokens: 512 })
    streamMock
      .mockRejectedValueOnce(
        new LlmError('maximum context length is 128000 tokens', { status: 400 }),
      )
      .mockResolvedValueOnce({ content: 'After compaction.', toolCalls: [] } as never)

    const { sent, send } = sendRecorder()
    const history: { role: string; content?: string }[] = [{ role: 'user', content: 'hi' }]
    await runAgentTurn(history as never, panelDeps({ send }) as never)

    expect(streamMock).toHaveBeenCalledTimes(2)
    // The retry after the round loop's reactive compaction still sends the
    // configured parameters: nothing was degraded on the way through.
    expect(requestAt(1)).toMatchObject({ temperature: 0.5, maxTokens: 512 })
    expect(statusTexts(sent)).not.toContain(DROP_SAMPLING_STATUS)
    expect(history.at(-1)).toMatchObject({ role: 'assistant', content: 'After compaction.' })
  })
})

describe('model fallback', () => {
  it('switches to the next model the user added when the active one is unavailable', async () => {
    getActiveProviderMock.mockResolvedValue({ ...PROVIDER, model: 'm1', models: ['m1', 'm2'] })
    streamMock
      .mockRejectedValueOnce(
        new LlmError('The provider has no such endpoint or model (404).', {
          status: 404,
          code: 'model-unavailable',
        }),
      )
      .mockResolvedValueOnce({ content: 'Done.', toolCalls: [] } as never)

    const { sent, send } = sendRecorder()
    const history: { role: string; content?: string }[] = [{ role: 'user', content: 'go' }]
    await runAgentTurn(history as never, panelDeps({ send }) as never)

    expect(streamMock).toHaveBeenCalledTimes(2)
    expect(requestAt(0).model).toBe('m1')
    expect(requestAt(1).model).toBe('m2')
    expect(statusTexts(sent)).toContain('Model unavailable — switching to m2 and retrying…')
    expect(history.at(-1)).toMatchObject({ role: 'assistant', content: 'Done.' })
  })

  it('switches on a 400/422 model-unavailable rejection instead of degrading parameters', async () => {
    getActiveProviderMock.mockResolvedValue({
      ...PROVIDER,
      model: 'm1',
      models: ['m1', 'm2'],
      temperature: 0.7,
    })
    streamMock
      .mockRejectedValueOnce(
        new LlmError('The provider rejected a request parameter: no such model (400)', {
          status: 400,
          code: 'model-unavailable',
        }),
      )
      .mockResolvedValueOnce({ content: 'Done.', toolCalls: [] } as never)

    const { sent, send } = sendRecorder()
    await runAgentTurn([{ role: 'user', content: 'go' }] as never, panelDeps({ send }) as never)

    expect(streamMock).toHaveBeenCalledTimes(2)
    expect(requestAt(1).model).toBe('m2')
    // The switch is not a parameter rejection: sampling survives it.
    expect(requestAt(1).temperature).toBe(0.7)
    expect(statusTexts(sent)).toContain('Model unavailable — switching to m2 and retrying…')
    expect(statusTexts(sent)).not.toContain(DROP_SAMPLING_STATUS)
  })

  it('rethrows when the provider has no other model to switch to', async () => {
    getActiveProviderMock.mockResolvedValue({ ...PROVIDER, model: 'm1', models: ['m1'] })
    const failure = new LlmError('The provider has no such endpoint or model (404).', {
      status: 404,
      code: 'model-unavailable',
    })
    streamMock.mockRejectedValueOnce(failure)

    const { send } = sendRecorder()
    await expect(
      runAgentTurn([{ role: 'user', content: 'go' }] as never, panelDeps({ send }) as never),
    ).rejects.toBe(failure)
    expect(streamMock).toHaveBeenCalledTimes(1)
  })
})

describe('errors that keep the fail-fast path', () => {
  it.each([401, 403])('rethrows a %i unchanged on a panel turn', async (status) => {
    const failure = new LlmError(`The provider rejected the API key (${status})`, { status })
    streamMock.mockRejectedValueOnce(failure)

    const { sent, send } = sendRecorder()
    await expect(
      runAgentTurn([{ role: 'user', content: 'hi' }] as never, panelDeps({ send }) as never),
    ).rejects.toBe(failure)
    expect(streamMock).toHaveBeenCalledTimes(1)
    expect(statusTexts(sent)).toEqual([])
  })

  it('rethrows a transient failure for a non-panel turn without retrying', async () => {
    const failure = networkError()
    streamMock.mockRejectedValueOnce(failure)

    const { sent, send } = sendRecorder()
    // No takeInterjections: unattended/scheduled callers keep fail-fast.
    await expect(
      runAgentTurn([{ role: 'user', content: 'hi' }] as never, baseDeps({ send }) as never),
    ).rejects.toBe(failure)
    expect(streamMock).toHaveBeenCalledTimes(1)
    expect(statusTexts(sent)).toEqual([])
  })
})
