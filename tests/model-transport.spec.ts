import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/lib/llm', () => ({
  streamCompletion: vi.fn(),
}))

import { streamCompletion } from '../src/lib/llm'
import { streamModel } from '../src/background/model-transport'
import type { ProviderProfile } from '../src/lib/providers'
import type { StreamResult } from '../src/lib/llm'

const RESULT: StreamResult = {
  content: 'ok',
  reasoning: '',
  toolCalls: [],
  finishReason: 'stop',
  usage: null,
}

const httpProfile: ProviderProfile = {
  id: 'p1',
  label: 'DeepSeek',
  presetId: 'deepseek',
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: 'secret',
  model: 'deepseek-chat',
  headers: { 'X-Test': '1' },
}

const call = { messages: [{ role: 'user' as const, content: 'hi' }] }

beforeEach(() => {
  vi.mocked(streamCompletion).mockReset().mockResolvedValue(RESULT)
})

describe('streamModel', () => {
  it('passes the editor assistant output cap and its continuation budget through', async () => {
    // The editor's answer is one JSON object built from a 60-operator offer; a
    // gateway that truncates it at its own default cap leaves valid-looking
    // half-JSON. Both options must reach `streamCompletion` untouched.
    await streamModel(httpProfile, { ...call, maxTokens: 8192, continueOnLength: 1 })
    expect(streamCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ maxTokens: 8192, continueOnLength: 1 }),
      {},
    )
  })

  it('delegates with the profile credentials and headers', async () => {
    const handlers = { onText: vi.fn() }
    await expect(streamModel(httpProfile, call, handlers)).resolves.toEqual(RESULT)

    expect(streamCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'secret',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        headers: { 'X-Test': '1' },
        messages: call.messages,
      }),
      handlers,
    )
  })
})
