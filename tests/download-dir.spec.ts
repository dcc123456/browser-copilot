import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readDownloadedFileAtPath, writeFileToDownloadDir } from '../src/lib/download-dir'
const configuredRoot = vi.hoisted(() => ({ current: null as FileSystemDirectoryHandle | null }))
vi.mock('../src/lib/directory-handle-store', () => ({
  readDirectoryHandle: vi.fn(async () => configuredRoot.current),
  writeDirectoryHandle: vi.fn(async () => undefined),
  deleteDirectoryHandle: vi.fn(async () => undefined),
}))

describe('writeFileToDownloadDir', () => {
  it('replaces the target only after the temporary file is fully written', async () => {
    const calls: string[] = []
    const temporary = {
      createWritable: async () => ({
        write: async () => calls.push('temporary:write'),
        close: async () => calls.push('temporary:close'),
      }),
      move: async (target: string) => calls.push(`temporary:move:${target}`),
    }
    const dir = {
      getFileHandle: async (name: string) => {
        calls.push(`open:${name}`)
        if (name === 'ledger.csv') return { move: temporary.move }
        return temporary
      },
      removeEntry: async () => calls.push('remove:temporary'),
    } as unknown as FileSystemDirectoryHandle

    expect(await writeFileToDownloadDir(dir, 'ledger.csv', 'a,b\n1,2')).toBe(true)
    expect(calls).toEqual([
      'open:ledger.csv',
      'open:.ledger.csv.browser-copilot.tmp',
      'temporary:write',
      'temporary:close',
      'temporary:move:ledger.csv',
      'remove:temporary',
    ])
  })

  it('queues writes to the same path instead of truncating concurrently', async () => {
    let closeFirst: (() => void) | undefined
    let notifyFirstWrite: (() => void) | undefined
    const firstWrite = new Promise<void>((resolve) => {
      notifyFirstWrite = resolve
    })
    const calls: string[] = []
    const dir = {
      getFileHandle: async () => ({
        createWritable: async () => ({
          write: async (data: string) => {
            calls.push(`write:${data}`)
            notifyFirstWrite?.()
          },
          close: async () => {
            if (calls.filter((call) => call.startsWith('write:')).length === 1) {
              await new Promise<void>((resolve) => {
                closeFirst = resolve
              })
            }
            calls.push('close')
          },
        }),
      }),
    } as unknown as FileSystemDirectoryHandle

    const first = writeFileToDownloadDir(dir, 'ledger.csv', 'first')
    await firstWrite
    const second = writeFileToDownloadDir(dir, 'ledger.csv', 'second')
    await Promise.resolve()
    expect(calls).toEqual(['write:first'])
    closeFirst?.()
    await Promise.all([first, second])
    expect(calls).toEqual(['write:first', 'close', 'write:second', 'close'])
  })
})

interface FakeNode {
  files: Map<string, File>
  dirs: Map<string, FakeNode>
  /** Simulates a handle whose permission the browser now refuses to honour. */
  denied?: boolean
}

function fakeNode(): FakeNode {
  return { files: new Map(), dirs: new Map() }
}

function domError(name: string): Error {
  return Object.assign(new Error(name), { name })
}

function toHandle(node: FakeNode, name: string): FileSystemDirectoryHandle {
  const handle = {
    name,
    kind: 'directory',
    async getDirectoryHandle(child: string) {
      if (node.denied) throw domError('NotAllowedError')
      const child1 = node.dirs.get(child)
      if (!child1) throw domError('NotFoundError')
      return toHandle(child1, child)
    },
    async getFileHandle(child: string) {
      if (node.denied) throw domError('NotAllowedError')
      const file = node.files.get(child)
      if (!file) throw domError('NotFoundError')
      return { kind: 'file', name: child, getFile: async () => file }
    },
    async *values() {
      for (const [child, file] of node.files) {
        yield { kind: 'file', name: child, getFile: async () => file }
      }
      for (const [child, childNode] of node.dirs) {
        yield toHandle(childNode, child)
      }
    },
  } as unknown as FileSystemDirectoryHandle
  return handle
}

function textFile(content: string, lastModified = Date.now()): File {
  return new File([content], 'file', { type: 'text/csv', lastModified })
}

describe('readDownloadedFileAtPath', () => {
  beforeEach(() => {
    configuredRoot.current = null
  })

  it('reads the file the moment the handle answers, without a permission pre-check', async () => {
    const root = fakeNode()
    const reports = fakeNode()
    reports.files.set('sales.csv', textFile('a,b'))
    root.dirs.set('reports', reports)
    configuredRoot.current = toHandle(root, 'Downloads')

    const lookup = await readDownloadedFileAtPath('reports/sales.csv')
    expect(lookup.file?.relativePath).toBe('reports/sales.csv')
    expect(await lookup.file?.file.text()).toBe('a,b')
    expect(lookup.scanned).toEqual(['configured download folder'])
    expect(lookup.skipped).toEqual([])
  })

  it('reports a revoked handle as skipped and fails fast instead of waiting', async () => {
    const root = fakeNode()
    root.denied = true
    configuredRoot.current = toHandle(root, 'Downloads')

    const started = Date.now()
    const lookup = await readDownloadedFileAtPath('reports/sales.csv')
    expect(lookup.file).toBeNull()
    expect(lookup.skipped).toEqual([
      'configured download folder (NotAllowedError: permission lost; reconnect the folder in Settings)',
    ])
    expect(lookup.waitedMs).toBe(0)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('keeps polling while an earlier step is still downloading', async () => {
    const root = fakeNode()
    configuredRoot.current = toHandle(root, 'Downloads')
    setTimeout(() => root.files.set('report.csv', textFile('late')), 150)

    const lookup = await readDownloadedFileAtPath('report.csv', { waitMs: 2_000 })
    expect(lookup.file?.relativePath).toBe('report.csv')
    expect(lookup.waitedMs).toBeGreaterThanOrEqual(100)
  })

  it('stops waiting as soon as the run is canceled', async () => {
    const root = fakeNode()
    configuredRoot.current = toHandle(root, 'Downloads')
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 120)

    const started = Date.now()
    const lookup = await readDownloadedFileAtPath('report.csv', {
      waitMs: 60_000,
      signal: controller.signal,
    })
    expect(lookup.file).toBeNull()
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('falls back to a unique file name match inside the configured folder', async () => {
    const root = fakeNode()
    const nested = fakeNode()
    nested.files.set('orders.xlsx', textFile('x'))
    root.dirs.set('2026', nested)
    configuredRoot.current = toHandle(root, 'Downloads')

    const lookup = await readDownloadedFileAtPath('wrong/path/orders.xlsx')
    expect(lookup.file?.relativePath).toBe('2026/orders.xlsx')
    expect(lookup.nearMatches).toEqual([])
  })

  it('lists same-named candidates instead of guessing between them', async () => {
    const root = fakeNode()
    for (const folder of ['a', 'b']) {
      const child = fakeNode()
      child.files.set('orders.xlsx', textFile(folder))
      root.dirs.set(folder, child)
    }
    configuredRoot.current = toHandle(root, 'Downloads')

    const lookup = await readDownloadedFileAtPath('orders.xlsx', { waitMs: 0 })
    expect(lookup.file).toBeNull()
    expect(lookup.nearMatches).toEqual(['a/orders.xlsx', 'b/orders.xlsx'])
  })

  it('says no folder is configured when Settings has none and the browser folder is unreachable', async () => {
    const lookup = await readDownloadedFileAtPath('orders.csv', { waitMs: 0 })
    expect(lookup.file).toBeNull()
    expect(lookup.configuredRootMissing).toBe(true)
    expect(lookup.scanned).toEqual([])
  })

  it('returns an empty lookup for a path that escapes the download folder', async () => {
    const lookup = await readDownloadedFileAtPath('../secrets.txt')
    expect(lookup.file).toBeNull()
    expect(lookup.configuredRootMissing).toBe(true)
  })
})
