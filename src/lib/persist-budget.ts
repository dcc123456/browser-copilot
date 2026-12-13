/**
 * Size bounds for values mirrored into the browser storage fallback.
 *
 * Every collection here lives under ONE key and is rewritten whole on each
 * write, and a write that cannot reach the data directory is parked as a single
 * value in the outbox fallback — which itself refuses a value over its entry
 * budget. So one megabyte payload (a screenshot's data URL in a run's debug
 * snapshot) does not cost the reader that payload, it costs the whole key its
 * durability. Trimming at the persist boundary keeps every value a reader can
 * use and drops the bulk the producing step regenerates on the next run.
 *
 * @module lib/persist-budget
 */

/** Longest string kept verbatim; longer values keep a prefix and a marker. */
export const MAX_PERSISTED_STRING = 8 * 1024

/**
 * Longest run-log string (a step line, a run's summary, an error stack) kept
 * verbatim. A workflow log is the record the user reads after the fact, so it is
 * held to a bound far above anything a real run produces rather than to the
 * variable-bag budget: a page body or a generated JSON that belongs in the log
 * stays in it whole.
 *
 * It is still a bound and not `Infinity`, because every collection here lives
 * under ONE key and is rewritten whole — a value past the fallback's entry
 * budget is refused outright, which costs the reader EVERY run in the log and
 * not just the oversized one. One log line above this is pathological (a
 * megabyte of text pasted into one step), so it earns a marker instead.
 */
export const MAX_RUN_LOG_STRING = 1024 * 1024

/** Marker wording for a log line cut at {@link MAX_RUN_LOG_STRING}. */
const RUN_LOG_CAP_REASON = 'run log capped'

/** Characters of an oversize value retained so the reader can identify it. */
const PREFIX_CHARS = 512

/**
 * Smallest data URL treated as bulk. Below this it is a real icon or a small
 * inline asset — part of the content — and a persisted value has to keep it.
 */
const MIN_BULK_DATA_URL_CHARS = 8 * 1024

/**
 * `data:<anything>` up to a delimiter (whitespace, a quote, a closing paren or
 * a backslash — the characters that end a literal in JSON and in JS source),
 * at least {@link MIN_BULK_DATA_URL_CHARS} long.
 */
const BULK_DATA_URL = /data:[^\s"'`\\]{8192,}/g

/** Deepest object level traversed; the stored shapes are shallower than this. */
const MAX_DEPTH = 6

/** Walks the stored shapes, rewriting every string through `onString`. */
function mapPersistedStrings(
  value: unknown,
  onString: (text: string) => string,
  depth = 0,
): unknown {
  if (typeof value === 'string') return onString(value)
  if (Array.isArray(value))
    return value.map((item) => mapPersistedStrings(item, onString, depth + 1))
  if (depth < MAX_DEPTH && value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value))
      out[key] = mapPersistedStrings(item, onString, depth + 1)
    return out
  }
  return value
}

/**
 * Replace oversize strings with a short, self-describing marker, recursively.
 *
 * The truncation is deliberate rather than a drop: a variable NAME is what the
 * draft timeline and the debug inspector show, and an honest
 * "(N chars, not persisted)" beats a value that silently vanished.
 *
 * `limit` is lowered by callers persisting a *narrow* budget — the cross-task
 * handoff bag, where a whole article body is not the payload — so the same
 * walker and depth rules apply instead of a second truncation implementation.
 *
 * `reason` names why the value was cut. The default describes a persisted key
 * that dropped it; the run board passes a different word because those values
 * stay in memory and are only bounded, never written.
 */
export function capPersistedStrings(
  value: unknown,
  limit: number = MAX_PERSISTED_STRING,
  reason = 'not persisted',
): unknown {
  return mapPersistedStrings(value, (text) =>
    text.length <= limit
      ? text
      : `${text.slice(0, Math.min(PREFIX_CHARS, limit))}… (${text.length} chars, ${reason})`,
  )
}

/**
 * Bound one run-log string — a step line, a run's summary, an error stack.
 *
 * Walks the same {@link capPersistedStrings} path as every other stored value so
 * there is only ever one truncation implementation; only the budget differs.
 */
export function capRunLogText(text: string): string {
  return capPersistedStrings(text, MAX_RUN_LOG_STRING, RUN_LOG_CAP_REASON) as string
}

/**
 * A data URL is the one payload class that must never reach a persisted key,
 * anywhere — including inlined inside a longer string (a code node whose script
 * literal carries the PNG it just drew). A bare data URL is easy to spot; the
 * inlined case is why this matches a token rather than a whole value.
 *
 * The class is deliberately narrow: an ordinary 20 KB script, prompt or JSON
 * param is kept VERBATIM, because truncating real graph content would corrupt
 * the workflow the user is saving. Only the bulk payload a step regenerates on
 * replay goes.
 */
export function shedBulkDataUrls(value: unknown): unknown {
  return mapPersistedStrings(value, (text) =>
    text.length < MIN_BULK_DATA_URL_CHARS
      ? text
      : text.replace(BULK_DATA_URL, (match) => `[data URL dropped: ${match.length} chars]`),
  )
}

/** JSON size of a value; unmeasurable (a value JSON cannot hold) counts as 0. */
export function jsonBytes(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0
  } catch {
    return 0
  }
}
