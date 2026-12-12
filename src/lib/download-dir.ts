/**
 * 下载目录句柄存储
 *
 * 与 `lib/fs-store` 共用一个 IndexedDB（DB 'browser-copilot-fs'，store 'directory'），
 * 但使用独立的 key 'download'，与文件存储目录（key 'root'）区分开。这样用户配置的
 * 「下载目录」是一个独立的授权句柄，不会与主文件存储目录混淆。
 *
 * 关键点：
 * - 句柄持久化在 IndexedDB 中之后，只要扩展脚本源的权限已授予，worker 无需用户手势
 *   也能直接读取该句柄并写入文件（包括回复全文导出、下载等）。
 * - 下载目录的句柄由 side panel 通过 `showDirectoryPicker` 选取并授权，之后后台
 *   worker 读写均可用同一授权句柄。
 * - `writeFileToDownloadDir` 会覆盖同名的已有文件（`create: true` + `createWritable`），
 *   因此适合「每次导出生成固定文件名」的场景。
 *
 * @module lib/download-dir
 */

import {
  deleteDirectoryHandle,
  readDirectoryHandle,
  writeDirectoryHandle,
} from './directory-handle-store'
import { normalizeDownloadFilePath } from './workflow/download-file-path'

const DIRECTORY_KEY = 'download'

// File System Access writes truncate the destination when createWritable opens.
// A concurrent reader can therefore observe a valid but empty CSV. Keep one
// operation queue per directory and make replacement atomic where the browser
// supports FileSystemFileHandle.move (Chromium does).
const directoryQueues = new WeakMap<FileSystemDirectoryHandle, Map<string, Promise<unknown>>>()

function queuedDirectoryOperation<T>(
  dir: FileSystemDirectoryHandle,
  path: string,
  operation: () => Promise<T>,
): Promise<T> {
  const queues = directoryQueues.get(dir) ?? new Map<string, Promise<unknown>>()
  directoryQueues.set(dir, queues)
  const previous = queues.get(path) ?? Promise.resolve()
  const result = previous.catch(() => undefined).then(operation)
  const settled = result.finally(() => {
    if (queues.get(path) === settled) queues.delete(path)
  })
  queues.set(path, settled)
  return settled
}

async function waitForDirectoryWrite(dir: FileSystemDirectoryHandle, path: string): Promise<void> {
  await (directoryQueues.get(dir)?.get(path) ?? Promise.resolve()).catch(() => undefined)
}

/**
 * 读取已配置的下载目录句柄；未配置或读取失败时返回 `null`。
 */
export function getDownloadDir(): Promise<FileSystemDirectoryHandle | null> {
  return readDirectoryHandle(DIRECTORY_KEY)
}

/**
 * 保存下载目录句柄（key 'download'）。之后 worker 即可直接使用该句柄写文件。
 */
export function setDownloadDir(handle: FileSystemDirectoryHandle): Promise<void> {
  return writeDirectoryHandle(DIRECTORY_KEY, handle)
}

/**
 * 清除下载目录句柄（用户在设置中取消配置下载目录时调用）。已写入的文件不受影响。
 */
export function clearDownloadDir(): Promise<void> {
  return deleteDirectoryHandle(DIRECTORY_KEY)
}

/**
 * The directory an UNATTENDED run writes into when nobody can answer the save
 * picker: the extension's own OPFS origin directory, a subfolder of it.
 *
 * It needs no user gesture, no `showDirectoryPicker`, and no persisted handle, so
 * a bridge / harness / scheduled replay always has exactly one place that is sure
 * to be writable — which is the difference between a run that finishes and one that
 * dies at 16/44 on «无法打开保存对话框» (round 71). The path is on disk under the
 * profile (`…/<Profile>/File System/…`) and the run event names the file, so nothing
 * is hidden; it is only ever reached AFTER the configured download dir and AFTER the
 * side panel failed to answer, so an attended run still behaves exactly as before.
 */
export async function getUnattendedDownloadDir(
  create = true,
): Promise<FileSystemDirectoryHandle | null> {
  try {
    const storage = navigator.storage as { getDirectory?: () => Promise<FileSystemDirectoryHandle> }
    const root = await storage?.getDirectory?.()
    if (!root) return null
    return await root.getDirectoryHandle('browser-copilot-downloads', { create })
  } catch {
    return null
  }
}

/** One file found while scanning the download locations. */
export interface DownloadedFileCandidate {
  /** File name only (`entry.name`). */
  name: string
  /** Path relative to its download root, `/`-separated. */
  relativePath: string
  mimeType: string
  size: number
  lastModified: number
  /** Which location it came from (never an absolute path). */
  source: 'configured-download-dir' | 'internal-download-dir'
  getFile(): Promise<File>
}

export interface DownloadedFileScan {
  candidates: DownloadedFileCandidate[]
  /** Locations that were readable and scanned (for error messages). */
  scanned: string[]
  /** Locations that were skipped, with the reason. */
  skipped: string[]
  /** True when the entry limit stopped a recursive scan early. */
  truncated?: boolean
}

export interface DownloadScanOptions {
  /** Walk subdirectories (the editor picker and `latest-download`). Default false. */
  recursive?: boolean
  /** Directory levels below each root. Default 4. */
  maxDepth?: number
  /** Stop after this many files. Default 500. */
  maxEntries?: number
}

const CONFIGURED_DIR_LABEL = 'configured download folder'
const INTERNAL_DIR_LABEL = 'internal downloads folder'

interface ScanAccumulator {
  candidates: DownloadedFileCandidate[]
  truncated: boolean
}

async function collectFiles(
  dir: FileSystemDirectoryHandle,
  source: DownloadedFileCandidate['source'],
  prefix: string,
  depth: number,
  options: Required<DownloadScanOptions>,
  accumulator: ScanAccumulator,
): Promise<void> {
  for await (const entry of dir.values()) {
    if (accumulator.candidates.length >= options.maxEntries) {
      accumulator.truncated = true
      return
    }
    if (entry.kind === 'file') {
      try {
        const file = await (entry as FileSystemFileHandle).getFile()
        accumulator.candidates.push({
          name: entry.name,
          relativePath: `${prefix}${entry.name}`,
          mimeType: file.type,
          size: file.size,
          lastModified: file.lastModified,
          source,
          getFile: () => (entry as FileSystemFileHandle).getFile(),
        })
      } catch {
        // A single unreadable file must not hide the rest of the folder.
      }
    } else if (options.recursive && depth < options.maxDepth) {
      try {
        await collectFiles(
          entry as FileSystemDirectoryHandle,
          source,
          `${prefix}${entry.name}/`,
          depth + 1,
          options,
          accumulator,
        )
      } catch {
        // An unreadable subdirectory must not hide its siblings.
      }
    }
  }
}

/**
 * Enumerate the files uploads may choose from: the folder configured in
 * Settings plus the extension's own unattended download folder. Read-only: the
 * internal folder is not created, and no permission prompt is raised (a worker
 * has no user gesture), the folder is reported as skipped.
 *
 * Root-only by default; the editor's path picker and `latest-download` opt into
 * recursion so files the user keeps in subfolders are reachable.
 */
export async function listDownloadedFileCandidates(
  scanOptions: DownloadScanOptions = {},
): Promise<DownloadedFileScan> {
  const options: Required<DownloadScanOptions> = {
    recursive: scanOptions.recursive === true,
    maxDepth: Math.max(0, scanOptions.maxDepth ?? 4),
    maxEntries: Math.max(1, scanOptions.maxEntries ?? 500),
  }
  const accumulator: ScanAccumulator = { candidates: [], truncated: false }
  const scanned: string[] = []
  const skipped: string[] = []

  const collectRoot = async (
    dir: FileSystemDirectoryHandle,
    source: DownloadedFileCandidate['source'],
    label: string,
  ): Promise<void> => {
    try {
      await collectFiles(dir, source, '', 0, options, accumulator)
      scanned.push(label)
    } catch (error) {
      const name = (error as { name?: string } | undefined)?.name ?? ''
      skipped.push(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? `${label} (permission lost; reconnect the folder in Settings)`
          : `${label} (could not be read)`,
      )
    }
  }

  // No `queryPermission` gate here: the attempt itself decides, because that API
  // reports `denied` in a service worker for handles that still read fine.
  const configured = await getDownloadDir()
  if (configured) {
    await collectRoot(configured, 'configured-download-dir', CONFIGURED_DIR_LABEL)
  }

  const internal = await getUnattendedDownloadDir(false)
  if (internal) await collectRoot(internal, 'internal-download-dir', INTERNAL_DIR_LABEL)

  return {
    candidates: accumulator.candidates,
    scanned,
    skipped,
    ...(accumulator.truncated ? { truncated: true } : {}),
  }
}

/** A file resolved from a download-relative path. */
export interface DownloadedPathFile {
  file: File
  source: DownloadedFileCandidate['source']
  relativePath: string
}

/** One `file-path` read: the hit (when there is one) plus why it missed. */
export interface DownloadPathLookup {
  file: DownloadedPathFile | null
  /** Root labels that were readable. */
  scanned: string[]
  /** Root labels that could not be read, with the reason. */
  skipped: string[]
  /** True when no download folder is configured in Settings at all. */
  configuredRootMissing: boolean
  /** Other paths with the same file name; a tie is never guessed. */
  nearMatches: string[]
  /** Milliseconds spent waiting for the file to land. */
  waitedMs: number
}

export interface DownloadPathReadOptions {
  /** Keep looking while an earlier step's download finishes. Default 10s, `0` to skip. */
  waitMs?: number
  /** Stops the wait as soon as the run is canceled. */
  signal?: AbortSignal
  /** Match by file name inside the roots when the exact path misses. Default true. */
  basenameFallback?: boolean
}

const PATH_WAIT_MS = 10_000
const PATH_POLL_MS = 250

type ResolveOutcome =
  | { status: 'found'; file: DownloadedPathFile }
  | { status: 'missing' }
  | { status: 'unreadable'; reason: string }

/**
 * Attributes a failed read to a cause the user can act on. `NotFoundError` means
 * the path simply is not there; anything else is the handle being unusable.
 */
function resolveOutcome(error: unknown): ResolveOutcome {
  const name = (error as { name?: string } | undefined)?.name ?? ''
  if (name === 'NotFoundError') return { status: 'missing' }
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return {
      status: 'unreadable',
      reason: `${name}: permission lost; reconnect the folder in Settings`,
    }
  }
  return { status: 'unreadable', reason: name || 'could not be read' }
}

/**
 * Read one file by its download-relative path. The configured folder wins over
 * the internal one, mirroring the latest-download scan order.
 *
 * The attempt itself decides readability: `queryPermission` is unreliable in a
 * service worker (it can report `denied` for a handle that still reads fine —
 * the write path already learned this), so pre-checking it turned reachable
 * files into "not found". A miss additionally retries until the wait budget is
 * spent (an earlier click may still be downloading) and falls back to a unique
 * file-name match, the same rule the Runner applies.
 */
export async function readDownloadedFileAtPath(
  rawPath: string,
  options: DownloadPathReadOptions = {},
): Promise<DownloadPathLookup> {
  const relativePath = normalizeDownloadFilePath(rawPath)
  const scanned: string[] = []
  const skipped: string[] = []
  const configured = await getDownloadDir()
  const internal = await getUnattendedDownloadDir(false)
  const lookup: DownloadPathLookup = {
    file: null,
    scanned,
    skipped,
    configuredRootMissing: configured === null,
    nearMatches: [],
    waitedMs: 0,
  }
  if (!relativePath) return lookup

  const roots = [
    configured && {
      dir: configured,
      label: CONFIGURED_DIR_LABEL,
      source: 'configured-download-dir' as const,
    },
    internal && {
      dir: internal,
      label: INTERNAL_DIR_LABEL,
      source: 'internal-download-dir' as const,
    },
  ].filter(
    (
      root,
    ): root is {
      dir: FileSystemDirectoryHandle
      label: string
      source: DownloadedPathFile['source']
    } => Boolean(root),
  )

  const segments = relativePath.split('/')
  const filename = segments[segments.length - 1]!
  const resolveIn = async (
    root: FileSystemDirectoryHandle,
    source: DownloadedPathFile['source'],
  ): Promise<ResolveOutcome> => {
    try {
      let directory = root
      for (const segment of segments.slice(0, -1)) {
        directory = await directory.getDirectoryHandle(segment, { create: false })
      }
      await waitForDirectoryWrite(root, relativePath)
      const handle = await directory.getFileHandle(filename, { create: false })
      return { status: 'found', file: { file: await handle.getFile(), source, relativePath } }
    } catch (error) {
      return resolveOutcome(error)
    }
  }

  const readable = new Map<(typeof roots)[number], ResolveOutcome>()
  for (const root of roots) {
    const outcome = await resolveIn(root.dir, root.source)
    readable.set(root, outcome)
    if (outcome.status === 'unreadable') {
      skipped.push(`${root.label} (${outcome.reason})`)
    } else {
      scanned.push(root.label)
    }
  }
  const hit = [...readable.values()].find(
    (outcome): outcome is Extract<ResolveOutcome, { status: 'found' }> =>
      outcome.status === 'found',
  )
  if (hit) {
    lookup.file = hit.file
    return lookup
  }

  // A right file under a slightly wrong path is the commonest miss, and one scan
  // answers it without any waiting; the wait is only for a download still landing.
  if (options.basenameFallback !== false) {
    const scan = await listDownloadedFileCandidates({ recursive: true })
    const sameName = scan.candidates.filter(
      (candidate) =>
        candidate.relativePath.slice(candidate.relativePath.lastIndexOf('/') + 1) === filename,
    )
    if (sameName.length === 1) {
      const candidate = sameName[0]!
      lookup.file = {
        file: await candidate.getFile(),
        source: candidate.source,
        relativePath: candidate.relativePath,
      }
      return lookup
    }
    lookup.nearMatches = sameName
      .map((candidate) => candidate.relativePath)
      .sort((left, right) => left.localeCompare(right))
  }

  // Nothing readable yet and nothing to wait for: fail fast with the diagnosis.
  const waitMs = Math.max(0, options.waitMs ?? PATH_WAIT_MS)
  const pending = roots.filter((root) => readable.get(root)?.status === 'missing')
  if (waitMs > 0 && pending.length > 0) {
    const started = Date.now()
    const deadline = started + waitMs
    while (Date.now() < deadline && options.signal?.aborted !== true) {
      await new Promise((resolve) => setTimeout(resolve, PATH_POLL_MS))
      for (const root of pending) {
        const outcome = await resolveIn(root.dir, root.source)
        readable.set(root, outcome)
        if (outcome.status === 'found') {
          lookup.waitedMs = Date.now() - started
          lookup.file = outcome.file
          return lookup
        }
      }
    }
    lookup.waitedMs = Date.now() - started
  }
  return lookup
}

/**
 * 将一个文件写到下载目录。先写同目录临时文件，完整关闭后再原子替换目标。
 * 目标在写入期间始终保留旧的完整版本；不支持原子移动的环境才退回直接写。
 * 同一目录句柄与路径的操作串行，避免工作流并发时读写互相截断。
 */
export async function writeFileToDownloadDir(
  dir: FileSystemDirectoryHandle,
  filename: string,
  data: string | BufferSource,
): Promise<boolean> {
  const path = normalizeDownloadFilePath(filename)
  if (!path) return false
  return queuedDirectoryOperation(dir, path, async () => {
    try {
      let directory = dir
      const segments = path.split('/')
      for (const segment of segments.slice(0, -1)) {
        directory = await directory.getDirectoryHandle(segment, { create: true })
      }
      const targetName = segments[segments.length - 1]!
      const fileHandle = await directory.getFileHandle(targetName, { create: true })
      const temporaryName = `.${targetName}.browser-copilot.tmp`
      const temporary = await directory.getFileHandle(temporaryName, { create: true })
      const movable = temporary as FileSystemFileHandle & { move?: (name: string) => Promise<void> }
      if (typeof movable.move === 'function') {
        try {
          const writable = await temporary.createWritable()
          try {
            await writable.write(data as FileSystemWriteChunkType)
          } finally {
            await writable.close()
          }
          await movable.move(targetName)
        } finally {
          // move() removes the temporary entry on success; cleanup is only for
          // a failed write, where the previous target must remain untouched.
          try {
            await directory.removeEntry(temporaryName)
          } catch {
            // Already replaced, or the browser cannot remove it.
          }
        }
      } else {
        const writable = await fileHandle.createWritable()
        try {
          await writable.write(data as FileSystemWriteChunkType)
        } finally {
          await writable.close()
        }
      }
      return true
    } catch {
      return false
    }
  })
}

/**
 * The file content handed to the side panel's save picker. Exactly one of the
 * two is set: `text` for UTF-8 text, `base64` for binary (screenshots).
 */
export interface SavePickerPayload {
  text?: string
  base64?: string
}

/** Message asking the side panel to run the save-location card (background → panel). */
export const SAVE_PICKER_REQUEST = 'download:save-picker'

/** A save request as it travels to the panel. */
export interface SavePickerRequestPayload extends SavePickerPayload {
  /** Echoed by the panel so a stale answer cannot settle a newer request. */
  requestId: string
  suggestedName: string
  /**
   * Whether a human is expected to answer. A non-interactive request gets an
   * immediate refusal instead of a card, so an unattended run never waits.
   */
  interactive: boolean
}

/** The request message the background sends; the panel answers {@link SavePickerReply}. */
export interface SavePickerRequest {
  type: typeof SAVE_PICKER_REQUEST
  payload: SavePickerRequestPayload
}

/** How the panel answered a save request. */
export interface SavePickerReply {
  ok: boolean
  /** True only when the user dismissed the OS save dialog. */
  canceled?: boolean
  /** The user chose the extension's own downloads folder instead of picking one. */
  fallback?: boolean
}

/** Id for one save request; the panel keys its cards by it. */
function newSaveRequestId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `save-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/**
 * 内部使用 chrome.runtime 发送消息（仅调用时引用，import 本身不触发，
 * 因此在无 chrome 的测试环境中导入本模块不受影响）。
 *
 * Sends a "please pick a save location" request to the side panel, which is the
 * only context that can open `showSaveFilePicker` (it needs a document and a
 * real user gesture). The CONTENT travels with the request: the handle the
 * picker returns only exists in the panel, so the panel is the only place the
 * write can happen.
 *
 * `interactive` says whether a human is expected to answer (a panel/editor run)
 * or not (bridge / harness / scheduler). A non-interactive panel refuses
 * immediately, so the caller falls back without waiting. The timeouts only
 * matter when a panel exists but never answers: 4 s unattended, 60 s attended
 * (the card itself auto-answers after 45 s). A missing receiver fails fast,
 * exactly as before.
 *
 * Shared by workflow blocks and the chat agent's `save_local` tool.
 */
export async function askSaveViaSidePanel(
  suggestedName: string,
  payload: SavePickerPayload,
  options: { interactive?: boolean; timeoutMs?: number } = {},
): Promise<{ ok: boolean; canceled: boolean; fallback?: boolean }> {
  // No extension context (tests, or a page that imported this module): there is
  // no panel to ask, and touching `chrome` here would throw a ReferenceError
  // inside the executor and fail the whole run instead of the one step.
  if (typeof chrome === 'undefined' || !chrome.runtime) {
    return { ok: false, canceled: false }
  }
  const interactive = options.interactive === true
  const timeoutMs = options.timeoutMs ?? (interactive ? 60_000 : 4_000)
  const request: SavePickerRequest = {
    type: SAVE_PICKER_REQUEST,
    payload: {
      requestId: newSaveRequestId(),
      suggestedName,
      ...payload,
      interactive,
    },
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, canceled: false }), timeoutMs)
    void chrome.runtime.sendMessage(request).then(
      (reply) => {
        clearTimeout(timer)
        const r = reply as Partial<SavePickerReply> | undefined
        resolve({
          ok: Boolean(r?.ok),
          canceled: Boolean(r?.canceled),
          ...(r?.fallback === true ? { fallback: true } : {}),
        })
      },
      () => {
        clearTimeout(timer)
        resolve({ ok: false, canceled: false })
      },
    )
  })
}
