import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureSchema, getSettings, normalizeStoredSettings, setSettings } from '../src/lib/storage'
import { FsDirectory, resetStorageCache, syncToFiles } from '../src/lib/fs-store'
import type { ProviderProfile } from '../src/lib/providers'

/** Regression coverage for settings moving back into the selected directory. */

function makeChromeMock() {
  const store = new Map<string, unknown>()
  const local = {
    get: vi.fn(async (keys: string | string[] | null) => {
      const wanted = keys === null ? [...store.keys()] : typeof keys === 'string' ? [keys] : keys
      const out: Record<string, unknown> = {}
      for (const key of wanted) {
        if (store.has(key)) out[key] = store.get(key)
      }
      return out
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) store.set(key, value)
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      const wanted = typeof keys === 'string' ? [keys] : keys
      for (const key of wanted) store.delete(key)
    }),
  }
  return { store, storage: { local: { get: local.get, set: local.set, remove: local.remove } } }
}

// --- Minimal File System Access double (same shape as fs-store.spec.ts) -------

type Node = { kind: 'file'; content: string } | { kind: 'dir'; children: Map<string, Node> }

class FakeFile {
  constructor(private node: Extract<Node, { kind: 'file' }>) {}
  async getFile(): Promise<{ text(): Promise<string> }> {
    return { text: async () => this.node.content }
  }
  async createWritable(): Promise<{ write(text: string): Promise<void>; close(): Promise<void> }> {
    const node = this.node
    return {
      async write(text: string) {
        node.content = String(text)
      },
      async close() {},
    }
  }
}

class FakeDir {
  constructor(private node: Extract<Node, { kind: 'dir' }>) {}
  async getDirectoryHandle(name: string, opts: { create?: boolean }): Promise<FakeDir> {
    const existing = this.node.children.get(name)
    if (existing && existing.kind === 'dir') return new FakeDir(existing)
    if (!opts?.create) throw new Error('Not found')
    const dir: Extract<Node, { kind: 'dir' }> = { kind: 'dir', children: new Map() }
    this.node.children.set(name, dir)
    return new FakeDir(dir)
  }
  async getFileHandle(name: string, opts: { create?: boolean }): Promise<FakeFile> {
    const existing = this.node.children.get(name)
    if (existing && existing.kind === 'file') return new FakeFile(existing)
    if (!opts?.create) throw new Error('Not found')
    const file: Extract<Node, { kind: 'file' }> = { kind: 'file', content: '' }
    this.node.children.set(name, file)
    return new FakeFile(file)
  }
}

function makeFakeRoot(): { handle: FakeDir; node: Extract<Node, { kind: 'dir' }> } {
  const root: Extract<Node, { kind: 'dir' }> = { kind: 'dir', children: new Map() }
  return { handle: new FakeDir(root), node: root }
}

function dataDir(node: Extract<Node, { kind: 'dir' }>): Extract<Node, { kind: 'dir' }> {
  const entry = node.children.get('browser-copilot')
  if (entry && entry.kind === 'dir') return entry
  return { kind: 'dir', children: new Map() }
}

function stubIndexedDb(
  stored: FakeDir,
  initialPermission: PermissionState,
): {
  setPermission: (next: PermissionState) => void
} {
  let permission = initialPermission
  const handle = {
    name: 'picked',
    queryPermission: async (): Promise<PermissionState> => permission,
    getDirectoryHandle: (name: string, opts: { create?: boolean }) =>
      stored.getDirectoryHandle(name, opts),
    getFileHandle: (name: string, opts: { create?: boolean }) => stored.getFileHandle(name, opts),
  }
  const db = {
    transaction: () => ({
      objectStore: () => ({
        get: () => {
          const request: { result: unknown; onsuccess: null | (() => void) } = {
            result: handle,
            onsuccess: null,
          }
          setTimeout(() => request.onsuccess?.(), 0)
          return request
        },
      }),
    }),
  }
  vi.stubGlobal('indexedDB', {
    open: () => {
      const request: { result: unknown; onsuccess: null | (() => void) } = {
        result: db,
        onsuccess: null,
      }
      setTimeout(() => request.onsuccess?.(), 0)
      return request
    },
  })
  return {
    setPermission(next: PermissionState) {
      permission = next
    },
  }
}

const PROVIDER: ProviderProfile = {
  id: 'p1',
  presetId: '',
  label: 'DeepSeek',
  baseUrl: 'https://api.deepseek.com',
  apiKey: 'sk-test',
  model: 'deepseek-chat',
  headers: { 'X-Test': 'plain-text' },
}

async function readSettingsJson(handle: FakeDir): Promise<Record<string, unknown>> {
  const text = await new FsDirectory(handle as unknown as FileSystemDirectoryHandle).readText([
    'settings.json',
  ])
  return JSON.parse(text ?? '{}') as Record<string, unknown>
}

function pendingSettings(chrome: ReturnType<typeof makeChromeMock>): unknown {
  const outbox = chrome.store.get('fs-outbox') as
    Record<string, { value: unknown; at: number }> | undefined
  return outbox?.settings?.value
}

describe('settings directory migration', () => {
  let chrome: ReturnType<typeof makeChromeMock>

  beforeEach(() => {
    chrome = makeChromeMock()
    vi.stubGlobal('chrome', chrome)
    resetStorageCache()
    chrome.store.set('schemaVersion', 10)
  })

  afterEach(() => {
    resetStorageCache()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('migrates real browser settings over a legacy file without keeping a browser mirror', async () => {
    const { handle } = makeFakeRoot()
    stubIndexedDb(handle, 'granted')
    const fs = new FsDirectory(handle as unknown as FileSystemDirectoryHandle)
    await fs.writeText(
      ['settings.json'],
      JSON.stringify({ providers: [{ ...PROVIDER, id: 'old' }] }),
    )
    chrome.store.set(
      'settings',
      normalizeStoredSettings({
        providers: [PROVIDER],
        activeProviderId: 'p1',
        localAgentToken: 'local-token',
      }),
    )
    chrome.store.set('fs-outbox', {
      settings: { value: { providers: [{ ...PROVIDER, id: 'pending-old' }] }, at: 1 },
    })

    await ensureSchema()

    expect(await readSettingsJson(handle)).toMatchObject({
      providers: [PROVIDER],
      activeProviderId: 'p1',
      localAgentToken: 'local-token',
    })
    expect(chrome.store.get('schemaVersion')).toBe(11)
    expect(chrome.store.has('settings')).toBe(false)
    expect(pendingSettings(chrome)).toBeUndefined()
  })

  it('keeps a real legacy file when browser settings are pristine', async () => {
    const { handle } = makeFakeRoot()
    stubIndexedDb(handle, 'granted')
    const fs = new FsDirectory(handle as unknown as FileSystemDirectoryHandle)
    await fs.writeText(['settings.json'], JSON.stringify({ providers: [PROVIDER] }))
    chrome.store.set('settings', normalizeStoredSettings(undefined))
    chrome.store.set('fs-outbox', {
      settings: { value: normalizeStoredSettings(undefined), at: 1 },
    })

    await ensureSchema()

    expect(await readSettingsJson(handle)).toMatchObject({ providers: [PROVIDER] })
    expect((await getSettings()).providers.map((provider) => provider.id)).toEqual(['p1'])
    expect(chrome.store.has('settings')).toBe(false)
    expect(pendingSettings(chrome)).toBeUndefined()
  })

  it('parks real browser settings while unreachable and replays them after regrant', async () => {
    const { handle, node } = makeFakeRoot()
    const directory = stubIndexedDb(handle, 'prompt')
    chrome.store.set('settings', normalizeStoredSettings({ providers: [PROVIDER] }))

    await ensureSchema()

    expect(pendingSettings(chrome)).toMatchObject({ providers: [PROVIDER] })
    expect(chrome.store.has('settings')).toBe(true)
    // Nothing reached the directory while it was unreachable.
    expect(dataDir(node).children.has('settings.json')).toBe(false)
    expect((await getSettings()).providers.map((provider) => provider.id)).toEqual(['p1'])

    directory.setPermission('granted')
    await syncToFiles()

    expect(await readSettingsJson(handle)).toMatchObject({ providers: [PROVIDER] })
    expect(chrome.store.has('settings')).toBe(false)
    expect(pendingSettings(chrome)).toBeUndefined()
  })

  it('does not park pristine settings or replay them over a file after regrant', async () => {
    const { handle } = makeFakeRoot()
    const directory = stubIndexedDb(handle, 'prompt')
    const fs = new FsDirectory(handle as unknown as FileSystemDirectoryHandle)
    await fs.writeText(['settings.json'], JSON.stringify({ providers: [PROVIDER] }))
    chrome.store.set('settings', normalizeStoredSettings(undefined))
    chrome.store.set('fs-outbox', {
      settings: { value: normalizeStoredSettings(undefined), at: 1 },
    })

    await ensureSchema()

    expect(pendingSettings(chrome)).toBeUndefined()
    expect(chrome.store.has('settings')).toBe(false)
    expect(await readSettingsJson(handle)).toMatchObject({ providers: [PROVIDER] })

    directory.setPermission('granted')
    expect((await getSettings()).providers.map((provider) => provider.id)).toEqual(['p1'])
    expect(await readSettingsJson(handle)).toMatchObject({ providers: [PROVIDER] })
  })

  it('does not create a default settings file in an empty configured directory', async () => {
    const { handle, node } = makeFakeRoot()
    stubIndexedDb(handle, 'granted')
    chrome.store.set('settings', normalizeStoredSettings(undefined))

    await ensureSchema()

    expect(dataDir(node).children.has('settings.json')).toBe(false)
    expect(chrome.store.has('settings')).toBe(false)
    expect((await getSettings()).providers).toEqual([])
  })

  it('persists the complete plaintext settings object through setSettings', async () => {
    const { handle } = makeFakeRoot()
    stubIndexedDb(handle, 'granted')
    chrome.store.set('schemaVersion', 11)

    await setSettings({
      providers: [PROVIDER],
      activeProviderId: 'p1',
      localAgentToken: 'local-token',
      locale: 'zh-CN',
    })

    expect(await readSettingsJson(handle)).toMatchObject({
      providers: [PROVIDER],
      activeProviderId: 'p1',
      localAgentToken: 'local-token',
      locale: 'zh-CN',
    })
    expect(chrome.store.has('settings')).toBe(false)
  })
})

describe('ensureSchema over an unreadable directory', () => {
  let chrome: ReturnType<typeof makeChromeMock>

  beforeEach(() => {
    chrome = makeChromeMock()
    vi.stubGlobal('chrome', chrome)
    resetStorageCache()
    chrome.store.set('schemaVersion', 1)
  })

  afterEach(() => {
    resetStorageCache()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('fabricates nothing while a directory is configured but unreachable', async () => {
    const { handle } = makeFakeRoot()
    stubIndexedDb(handle, 'prompt')

    await ensureSchema()

    expect(chrome.store.get('schemaVersion')).toBeGreaterThan(1)
    expect(chrome.store.has('settings')).toBe(false)
    expect(chrome.store.has('profiles')).toBe(false)
    expect(chrome.store.has('history')).toBe(false)
    const outbox = (chrome.store.get('fs-outbox') ?? {}) as Record<string, unknown>
    expect(outbox.settings).toBeUndefined()
    expect(outbox.profiles).toBeUndefined()
    expect(outbox.history).toBeUndefined()
    expect(outbox.passwords).toBeUndefined()
    expect(outbox.conversations).toBeUndefined()
  })

  it('still seeds defaults in browser mode (no directory)', async () => {
    await ensureSchema()

    expect(chrome.store.has('settings')).toBe(true)
    expect(chrome.store.get('profiles')).toEqual([])
    expect(chrome.store.get('history')).toEqual([])
  })
})
