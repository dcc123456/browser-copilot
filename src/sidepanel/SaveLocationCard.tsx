/**
 * SaveLocationCard — answers the worker's `download:save-picker` requests in the
 * side panel.
 *
 * The worker cannot open `showSaveFilePicker` (it has no document) and, above
 * all, the OS picker requires TRANSIENT USER ACTIVATION: an API called from a
 * message handler throws `SecurityError`. So the worker only asks; the card's
 * click runs the picker synchronously and writes the bytes here, where the
 * returned handle exists. Cancelling the picker answers
 * `{ ok:false, canceled:true }`; 「保存到扩展下载目录」 answers
 * `{ ok:false, canceled:false, fallback:true }` so the caller writes its own
 * OPFS folder; a write failure answers `{ ok:false, canceled:false }`.
 *
 * Requests with `payload.interactive !== true` mean nobody is watching: they
 * are refused immediately so an unattended run never waits for a card.
 *
 * Multiple concurrent requests each render their own card, keyed by requestId.
 * An ignored card answers the fallback after 45 s, so a forgotten click cannot
 * stall a run; the background's own timeout is the last resort.
 *
 * @module sidepanel/SaveLocationCard
 */
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import {
  SAVE_PICKER_REQUEST,
  type SavePickerReply,
  type SavePickerRequest,
  type SavePickerRequestPayload,
} from '../lib/download-dir'
import { useT } from './i18n'

/** How long an ignored card waits before choosing the extension folder. */
const AUTO_FALLBACK_MS = 45_000

interface PendingRequest {
  request: SavePickerRequest
  sendResponse: (response?: unknown) => void
}

/** Whether the picker rejection is the user dismissing the dialog. */
function isAbortError(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'AbortError'
}

/** Write the request's content through a handle the OS picker returned. */
async function writePickedFile(
  handle: FileSystemFileHandle,
  payload: SavePickerRequestPayload,
): Promise<void> {
  const writable = await handle.createWritable()
  try {
    if (typeof payload.base64 === 'string') {
      const binary = atob(payload.base64)
      // Backed by a real ArrayBuffer so the result satisfies `BufferSource`
      // for `createWritable().write`.
      const bytes = new Uint8Array(new ArrayBuffer(binary.length))
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index)
      }
      await writable.write(bytes)
    } else {
      await writable.write(payload.text ?? '')
    }
  } finally {
    await writable.close()
  }
}

/** One card for a single pending save request. */
function SaveCard({
  request,
  sendResponse,
}: {
  request: SavePickerRequest
  sendResponse: (response?: SavePickerReply) => void
}): ReactElement {
  const t = useT()
  const payload = request.payload
  const fileName = payload.suggestedName
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  const chooseLocation = (): void => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    void (async () => {
      let handle: FileSystemFileHandle
      try {
        // MUST stay synchronous inside the click: `showSaveFilePicker` needs
        // transient user activation, which only this gesture provides (the
        // message that created this card has none).
        handle = await window.showSaveFilePicker({ suggestedName: fileName })
      } catch (error) {
        setBusy(false)
        if (isAbortError(error)) {
          sendResponse({ ok: false, canceled: true })
          return
        }
        setFailed(true)
        sendResponse({ ok: false, canceled: false })
        return
      }
      try {
        await writePickedFile(handle, payload)
        sendResponse({ ok: true })
      } catch {
        setBusy(false)
        setFailed(true)
        sendResponse({ ok: false, canceled: false })
      }
    })()
  }

  return (
    <div className="rounded-lg border border-accent-border bg-accent-soft p-3">
      <p className="m-0 text-sm text-ink">{t.saveLocationHeading({ fileName })}</p>
      {failed ? <p className="m-0 mt-1 text-sm text-err">{t.saveLocationFailed}</p> : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={chooseLocation}
          className="cursor-pointer rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-on-accent hover:bg-accent-strong disabled:cursor-default disabled:opacity-60"
        >
          {busy ? t.saveLocationSaving : t.saveLocationChoose}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => sendResponse({ ok: false, canceled: false, fallback: true })}
          className="cursor-pointer rounded-md border border-border bg-panel px-3 py-1.5 text-sm font-medium text-ink hover:bg-hover disabled:cursor-default disabled:opacity-60"
        >
          {t.saveLocationExtensionFolder}
        </button>
      </div>
    </div>
  )
}

/**
 * Wrapper that answers the fallback when the card is ignored and removes the
 * card after its first response.
 */
function SaveCardWrapper({
  item,
  onAnswered,
}: {
  item: PendingRequest
  onAnswered: (requestId: string) => void
}): ReactElement {
  const answeredRef = useRef(false)
  const sendResponse = useCallback(
    (response?: SavePickerReply): void => {
      if (answeredRef.current) return
      answeredRef.current = true
      item.sendResponse(response)
      onAnswered(item.request.payload.requestId)
    },
    [item, onAnswered],
  )

  useEffect(() => {
    const timer = setTimeout(
      () => sendResponse({ ok: false, canceled: false, fallback: true }),
      AUTO_FALLBACK_MS,
    )
    return () => clearTimeout(timer)
  }, [sendResponse])

  return <SaveCard request={item.request} sendResponse={sendResponse} />
}

/**
 * Listens for worker save requests and renders a card per attended request.
 */
export default function SaveLocationCardHost(): ReactElement {
  const [pending, setPending] = useState<PendingRequest[]>([])

  useEffect(() => {
    const handler = (
      message: unknown,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ): boolean | undefined => {
      const msg = message as { type?: string } | undefined
      if (msg?.type !== SAVE_PICKER_REQUEST) return undefined
      const request = message as SavePickerRequest
      // Nobody is watching: refuse at once so the caller falls back to its own
      // download folder instead of waiting for a click that cannot come.
      if (request.payload.interactive !== true) {
        sendResponse({ ok: false, canceled: false })
        return undefined
      }
      setPending((previous) =>
        previous.some((item) => item.request.payload.requestId === request.payload.requestId)
          ? previous
          : [...previous, { request, sendResponse }],
      )
      // Keep the message channel open: the response arrives after the click.
      return true
    }
    chrome.runtime.onMessage.addListener(handler)
    return () => chrome.runtime.onMessage.removeListener(handler)
  }, [])

  const drop = useCallback((requestId: string): void => {
    setPending((previous) =>
      previous.filter((item) => item.request.payload.requestId !== requestId),
    )
  }, [])

  if (pending.length === 0) return <></>

  return (
    <div className="pointer-events-auto fixed bottom-3 left-3 z-50 flex w-72 flex-col gap-2">
      {pending.map((item) => (
        <div key={item.request.payload.requestId} className="relative">
          <SaveCardWrapper item={item} onAnswered={drop} />
        </div>
      ))}
    </div>
  )
}
