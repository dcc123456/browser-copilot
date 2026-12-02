/**
 * Page operations: the vocabulary of things the agent can do to a page.
 *
 * These types are shared between the background driver and the in-page kernel.
 * Only *types* may live here: the kernel is serialized via
 * `chrome.scripting.executeScript` and cannot reference any runtime value
 * outside itself.
 *
 * @module lib/ops
 */

/**
 * A durable description of an element.
 *
 * Multiple strategies are kept so a page that drifts between visits still
 * resolves the target: the primary spec is tried first, then each fallback.
 */
export interface Target {
  primary: TargetSpec
  fallbacks: TargetSpec[]
  /** Frame URL when the element lives in an iframe; absent for the top frame. */
  frameHint?: string
  /** Human-readable label, surfaced in logs and confirmations. */
  label?: string
}

/** One way of locating an element. */
export interface TargetSpec {
  /**
   * `cdp-shadow` elements live inside a CLOSED shadow root: in-page JS cannot
   * see them, so the kernel never resolves such a spec — the driver routes the
   * op to the chrome.debugger (CDP) channel instead.
   */
  how: 'testid' | 'id' | 'name' | 'role' | 'text' | 'css' | 'cdp-shadow'
  value: string
  role?: string
  tag?: string
  /** Zero-based index among visible matches, when a spec matches several. */
  nth?: number
  /**
   * Shadow hosts crossed from the document root to the target, outermost
   * first, each as a CSS selector that matches the host in LIGHT DOM (hosts
   * always live in light DOM; only their content is shadowed). Empty/absent
   * for plain light-DOM elements. Used to descend into open shadow roots
   * in-page, and by the CDP channel to narrow the pierced-tree search.
   */
  shadowHosts?: string[]
  /**
   * True when the target is inside a CLOSED shadow root. Such a spec can only
   * be resolved through chrome.debugger (DOM.getDocument pierce / Input
   * events); the kernel treats it as unresolvable.
   */
  closedShadow?: boolean
}

/**
 * Renders a Target's most stable spec as a short CSS locator the model can
 * copy into a block's `selector` param: `#id`, `[data-testid="…"]`,
 * `[name="…"]`. Unstable specs (role/text/css path) render nothing — a guess
 * is worse than no hint. Returns undefined for anything unusable or too long.
 */
export function locatorHintOf(target: unknown): string | undefined {
  if (!target || typeof target !== 'object') return undefined
  const primary = (target as { primary?: unknown }).primary
  if (!primary || typeof primary !== 'object') return undefined
  const spec = primary as { how?: unknown; value?: unknown }
  if (typeof spec.how !== 'string' || typeof spec.value !== 'string') return undefined
  const value = spec.value.trim()
  if (!value || value.length > 60) return undefined
  switch (spec.how) {
    case 'id':
      return `#${value}`
    case 'testid':
      return value.includes('=') ? `[${value}]` : `[data-testid="${value}"]`
    case 'name':
      return value.includes('=') ? `[${value}]` : `[name="${value}"]`
    default:
      return undefined
  }
}

/**
 * How the kernel may resolve a target when it matches several elements.
 *
 * `compat` keeps the legacy two-tier behavior (exact match wins; the first
 * multi-match acts on its first visible element). `strict` refuses to guess:
 * with `ambiguity: 'score'` the matched specs compete by locator score
 * (`lib/workflow/locator-score`) and a winner needs both a high enough score
 * and a wide enough margin over the runner-up; `ambiguity: 'error'` fails on
 * ANY multi-match. Generated-strict workflows run with score.
 *
 * `rank` scores exactly like `score` — and then, where score would refuse,
 * walks DOWN a fixed ladder of ever-weaker inferences instead of failing the
 * step: margin waived, then any candidate that provably points at one element
 * in recorded order, then the legacy first visible match. Every rung below the
 * first reports {@link DegradeEvidence} on the result, so "it ran" never means
 * "it was sure". This is what makes strict mode affordable to turn on: the
 * evidence still decides the winner, and a step the agent already performed is
 * never thrown away because the page drifted.
 */
export interface ResolvePolicy {
  mode: 'compat' | 'strict'
  ambiguity: 'error' | 'score' | 'first-visible' | 'rank'
  /** Minimum score a winning spec must reach (score policy). */
  minScore?: number
  /** Minimum gap between the top two scores (score policy). */
  minMargin?: number
}

/**
 * What the kernel gave up to reach an element, and how far down the ladder it
 * had to go. `rung` 1 is the clean strict winner (never reported); 2 waives the
 * score margin, 3 takes the first single-match candidate in recorded order, 4
 * falls back to the legacy first-visible guess.
 */
export interface DegradeEvidence {
  rung: 2 | 3 | 4
  /** The spec the node was authored with (its flat selector / primary). */
  from: string
  /** The spec that actually got acted on. */
  to: string
  /** DISTINCT elements the whole target matched. */
  matchCount: number
  /** The matched specs and their scores, for the audit trail. */
  candidates: { strategy: string; score: number }[]
}

/** Every action the kernel understands. */
export type ActionName =
  | 'click'
  | 'hover'
  | 'fill'
  | 'select_option'
  | 'set_checkbox'
  | 'press_key'
  | 'scroll'
  | 'wait_for'
  | 'snapshot'
  | 'element_exists'
  | 'get_attribute'
  | 'get_text'
  | 'set_attribute'
  | 'get_value'
  | 'click_link'
  | 'read_form'
  | 'fill_form'
  | 'verify_fields'
  | 'form_fields'
  | 'create_element'
  | 'handle_dialog'
  | 'count_elements'
  | 'element_selector_at'
  | 'trigger_event'
  | 'capture'
  | 'page_signature'
  | 'progress_signature'
  | 'actionability'
  /**
   * One injection answering the whole element before-wait: the match COUNT
   * (lenient, like `element_exists`) plus the actionability facts (like
   * `actionability`). The readiness gate used to spend three sequential
   * injections on present + visible + enabled for the same target.
   */
  | 'readiness_probe'
  | 'upload_files'
  | 'drop_files'
  | 'exec_js'
  | 'exec_workflow_js'

/** What `scroll` should do. */
export type ScrollSpec =
  | { mode: 'into_view' }
  | { mode: 'by'; x?: number; y?: number; smooth?: boolean }
  | { mode: 'incremental'; x?: number; y?: number }
  | { mode: 'top'; smooth?: boolean }
  | { mode: 'bottom'; smooth?: boolean }
  /**
   * "Scroll element" block's offset box. `incX`/`incY` from the editor decide per
   * axis whether that axis is added to the current position; the default (both
   * off) is an absolute position, which `by` cannot express.
   */
  | {
      mode: 'to'
      x?: number
      y?: number
      smooth?: boolean
      xIncremental?: boolean
      yIncremental?: boolean
    }

/** One operation, handed across the structured-clone boundary. */
export interface Op {
  action: ActionName
  target?: Target
  /** Text to type, option to choose, or key to press. */
  value?: string | string[] | boolean
  /** Attribute name for `get_attribute` / `set_attribute` / `trigger_event`. */
  attribute?: string
  /**
   * Zero-based match index for `element_selector_at`: which of the elements
   * matched by `value` to build a selector for.
   */
  index?: number
  /**
   * For `select_option`: which of the editor's "Select an option by" modes the
   * block chose. `value` matches `value`/label (the default); the positional
   * modes use `index`, where `last` ignores its value.
   */
  selectBy?: 'value' | 'first' | 'last' | 'index'
  /** For `create_element`: the form's "CSS" field, injected as a `<style>`. */
  css?: string
  /** For `create_element`: the form's "JavaScript" field, run per created element. */
  javascript?: string
  scroll?: ScrollSpec
  /**
   * For `handle_dialog`: dismiss the dialog instead of accepting it. The block's
   * `accept` checkbox was reaching nobody — every dialog was auto-accepted.
   */
  accept?: boolean
  /** Whether to clear an input before typing (default true for `fill`). */
  clear?: boolean
  /**
   * Poll (in-page) up to this many milliseconds for the target element to
   * appear before running the action. Mirrors Automa's `waitForSelector`
   * flag: recorded interaction blocks set it so steps that navigate first
   * don't race the element that appears after load.
   */
  waitFor?: number
  /**
   * The engine's readiness gate already observed THIS target fully actionable
   * (state `ready` ∧ no running geometry animation) milliseconds before the op
   * was dispatched, on the same locator chain the executor uses. The driver's
   * pre-action sampling answers the same question again with 1–2 injections;
   * skip it. Set by `runRaw` on generated-strict runs after
   * `prepareNodeExecution` confirms — never by hand-authored graphs, whose
   * pre-check stays as the only actionability observation they get.
   */
  skipActionabilityPrecheck?: boolean
  /** Character budget for snapshot text. */
  maxChars?: number
  /** Max interactive elements in a snapshot. */
  maxElements?: number
  /**
   * Named arguments handed to an `exec_js` evaluation, available as the
   * function parameters named by `jsArgNames` (e.g. `vars`, `refData`,
   * `rows`). Values must be structured-cloneable (they cross into the page).
   */
  jsArgs?: Record<string, unknown>
  /**
   * Parameter names for `jsArgs`, in order. Defaults to the keys of jsArgs.
   */
  jsArgNames?: string[]
  /**
   * Files for `upload_files` / `drop_files`: plain descriptors carrying a
   * data URL, decoded in-page into `Blob`/`File` objects (see
   * `lib/workflow/file-artifact`).
   */
  files?: PageFilePayload[]
  /**
   * Target strategy for file ops. `input` injects into input.files;
   * `dropzone` synthesizes dragenter/dragover/drop; `auto` picks based on
   * the resolved element (file input → inject, otherwise drop).
   */
  fileTarget?: 'input' | 'dropzone' | 'auto'
  /**
   * The resolve policy for THIS op's target (see {@link ResolvePolicy}).
   * Absent = compat. The engine attaches it from the workflow's reliability
   * contract on every element op of a generated-strict run.
   */
  resolvePolicy?: ResolvePolicy
  /** Fields for `fill_form`, in request order. */
  fields?: FormFillField[]
  /** Desired values for `verify_fields`, keyed by the same order as `fields`. */
  checks?: FieldCheck[]
}

/**
 * One field of a batched write. A batch ALWAYS replaces the content (the
 * append mode of {@link Op.clear} has no meaning for a whole form), and the
 * CONTROL KIND is never declared — the page element decides which writer runs,
 * so a batch can mix text, selects and checkboxes freely.
 */
export interface FormFillField {
  target: Target
  value: string | string[] | boolean
}

/** One field's desired value, re-resolved by target for the read-back pass. */
export interface FieldCheck {
  target: Target
  value: string | string[] | boolean
}

/**
 * What kind of control a bulk field turned out to be. Decided in page, from the
 * element itself — the caller never declares a kind, and the reported one is
 * what the history entry needs to replay through the right operator.
 */
export type BulkFieldKind = 'text' | 'select' | 'checkbox' | 'radio' | 'other'

/** Per-field result of `fill_form`, `i` = index into the request. */
export interface FormFillOutcome {
  i: number
  ok: boolean
  found: boolean
  kind?: BulkFieldKind
  error?: string
}

/**
 * Per-field verdict of `verify_fields`. The comparison happened IN PAGE, so a
 * password's value never travels back into the transcript: `secret` marks the
 * rows where `expected`/`actual` were deliberately dropped.
 */
export interface FieldVerdict {
  i: number
  ok: boolean
  found: boolean
  kind?: BulkFieldKind
  error?: string
  expected?: string
  actual?: string
  secret?: boolean
}

/**
 * Ceiling on one batched form write, shared by the tool schema, the dispatch
 * guard and the kernel so the three cannot drift. A form with more fields than
 * this needs splitting, which is also the point where one injection starts to
 * race the driver's per-op timeout.
 */
export const BULK_FIELD_LIMIT = 40

/** One file descriptor handed into the page for upload/drop ops. */
export interface PageFilePayload {
  name: string
  mimeType: string
  dataUrl: string
}

/** A snapshot entry for one interactive element. */
export interface SnapshotElement {
  /** Snapshot-local handle `e1`, `e2`… Valid only within this snapshot. */
  ref: string
  role: string
  name: string
  tag: string
  type?: string
  /** Current value for non-password fields, truncated. */
  value?: string
  placeholder?: string
  href?: string
  disabled?: boolean
  checked?: boolean
  required?: boolean
  inViewport: boolean
  /** Durable target, computed in-page while the element is in hand. */
  target: Target
}

/** One form and its fields. */
export interface FormSummary {
  name: string
  fields: {
    ref: string
    label: string
    tag: string
    type?: string
    required?: boolean
    options?: string[]
  }[]
}

/**
 * One fillable control of the whole page, as the `form_fields` read reports it.
 * Unlike {@link FormSummary} (which only covers controls inside a `<form>` tag)
 * this lists every visible control on the page, because div-based forms are the
 * norm and a batched write needs a ref per field whether or not the author used
 * a `<form>` element.
 */
export interface FormFieldEntry {
  ref: string
  label: string
  tag: string
  /** Input type for `input` controls (`text`, `email`, `checkbox`, …). */
  type?: string
  required?: boolean
  disabled?: boolean
  /** Live value; omitted for password controls. */
  value?: string | string[] | boolean
  placeholder?: string
  /** Visible labels, for `select` controls only. */
  options?: string[]
  /** True on a `<select multiple>`: its value is a set, so a batch takes a list. */
  multiple?: boolean
  /** Durable target, so a later batch can resolve the ref. */
  target: Target
}

/** Structured reading of a page. */
export interface PageSnapshot {
  url: string
  title: string
  text: string
  truncated: boolean
  selection: string
  elements: SnapshotElement[]
  elementsTruncated: boolean
  frameUrl: string
  isTopFrame: boolean
  forms: FormSummary[]
  /** Pixels the page can still scroll vertically. */
  scrollHeight: number
  scrollY: number
  viewportHeight: number
}

/**
 * Default element budget for a snapshot sent to the model. Kept lean because a
 * snapshot is re-sent on every later round.
 */
export const SNAPSHOT_ELEMENT_LIMIT = 80

/**
 * Hard ceiling on elements returned even when the caller asks for more. A
 * takeover agent may raise `maxElements` (long pages, target below the fold);
 * without this the old 80-element cap silently discarded the extra elements
 * the agent explicitly requested.
 */
export const SNAPSHOT_ELEMENT_HARD_CAP = 250

/** Body prose kept by {@link summarizeSnapshot}; the model acts on elements, not prose. */
const SNAPSHOT_TEXT_CAP = 3000

/** One element as a model sees it: what it is, what it says, and how to point at it. */
export interface SummarizedSnapshotElement {
  ref: string
  role: string
  name: string
  tag: string
  type?: string
  value?: string
  placeholder?: string
  disabled?: boolean
  checked?: boolean
  required?: boolean
  inViewport: boolean
  /** Compact stable locator (`#id` / `[data-testid]` / `[name]`), when one exists. */
  loc?: string
}

/** The model-facing shape of a {@link PageSnapshot}. */
export interface SummarizedSnapshot {
  url: string
  title: string
  text: string
  truncated: boolean
  elementsTruncated: boolean
  elements: SummarizedSnapshotElement[]
  forms: FormSummary[]
  scroll: { y: number; total: number; viewport: number; remaining: number }
}

export interface SnapshotSummaryOptions {
  /** How many elements to keep, clamped to {@link SNAPSHOT_ELEMENT_HARD_CAP}. */
  elementLimit?: number
  /** Chars of body prose to keep; `0` drops it. */
  textCap?: number
}

/** Redacts a snapshot to a model-friendly size: targets + labels, no giant text. */
export function summarizeSnapshot(
  snapshot: PageSnapshot,
  options: SnapshotSummaryOptions = {},
): SummarizedSnapshot {
  const requested = options.elementLimit ?? SNAPSHOT_ELEMENT_LIMIT
  const limit = Math.max(1, Math.min(SNAPSHOT_ELEMENT_HARD_CAP, Math.floor(requested) || 1))
  const textCap = options.textCap ?? SNAPSHOT_TEXT_CAP
  const elements = snapshot.elements.slice(0, limit).map((el) => {
    // Compact locator hint (#id / [data-testid] / [name]): the ONLY stable
    // handle the model can copy into a block's `selector` param when it
    // proposes a fix. Few tokens, only for genuinely stable specs.
    const loc = locatorHintOf(el.target)
    return {
      ref: el.ref,
      role: el.role,
      name: el.name,
      tag: el.tag,
      ...(el.type ? { type: el.type } : {}),
      ...(el.value !== undefined ? { value: el.value } : {}),
      ...(el.placeholder ? { placeholder: el.placeholder } : {}),
      ...(el.disabled ? { disabled: true } : {}),
      ...(el.checked !== undefined ? { checked: el.checked } : {}),
      ...(el.required ? { required: true } : {}),
      inViewport: el.inViewport,
      ...(loc ? { loc } : {}),
    }
  })
  // Keep the text but cap it hard: a snapshot is re-sent on every later round
  // and the model's locators come from the elements, not the prose.
  const text =
    textCap <= 0
      ? ''
      : snapshot.text.length > textCap
        ? `${snapshot.text.slice(0, textCap)}…[truncated]`
        : snapshot.text
  return {
    url: snapshot.url,
    title: snapshot.title,
    text,
    truncated: snapshot.truncated,
    elementsTruncated: snapshot.elementsTruncated || snapshot.elements.length > limit,
    elements,
    forms: snapshot.forms,
    scroll: {
      y: snapshot.scrollY,
      total: snapshot.scrollHeight,
      viewport: snapshot.viewportHeight,
      remaining: Math.max(0, snapshot.scrollHeight - snapshot.scrollY - snapshot.viewportHeight),
    },
  }
}

/**
 * Model-facing projection of a {@link FormFieldEntry} list: refs, labels and the
 * constraints a batched fill needs, without the durable locators (a ref is the
 * handle) and without page prose. Lives next to {@link summarizeSnapshot}
 * because it is the same kind of projection of the same in-page read.
 */
export function summarizeFormFields(fields: FormFieldEntry[]): Record<string, unknown>[] {
  return fields.map((field) => ({
    ref: field.ref,
    ...(field.label ? { label: field.label } : {}),
    tag: field.tag,
    ...(field.type ? { type: field.type } : {}),
    ...(field.value !== undefined ? { value: field.value } : {}),
    ...(field.placeholder ? { placeholder: field.placeholder } : {}),
    ...(field.options ? { options: field.options } : {}),
    ...(field.required ? { required: true } : {}),
    ...(field.disabled ? { disabled: true } : {}),
  }))
}

/** Result of one op in one frame. */
export interface OpResult {
  ok: boolean
  found: boolean
  error?: string
  matched?: number
  usedSpec?: string
  usedFallback?: boolean
  frameUrl: string
  isTopFrame: boolean
  page?: PageSnapshot
  mayNavigate?: boolean
  note?: string
  /** Structured payload for data-producing ops (attribute, form, count). */
  data?: unknown
  /**
   * Machine-readable failure code on structured failures (strict resolver:
   * `LOCATOR_NOT_FOUND` / `LOCATOR_AMBIGUOUS`). The FailureCode vocabulary of
   * the reliability layer builds on this (see `lib/workflow/failure-code`).
   */
  code?: string
  /**
   * Number of DISTINCT elements the target matched, when the failure is a
   * locator failure (evidence for the failure classifier and AI repair).
   */
  matchCount?: number
  /**
   * The matched specs and their scores, winner first — the explainability
   * payload of a strict ambiguity refusal. Spec strings, not DOM dumps.
   */
  candidates?: { strategy: string; score: number }[]
  /**
   * Set when a `rank` policy had to fall below the clean strict winner to act
   * (see {@link DegradeEvidence}). The op SUCCEEDED — this is the record that
   * it succeeded on a weaker inference than the authored locator, which is what
   * lets the engine self-heal the node and still call the run unverified.
   */
  degrade?: DegradeEvidence
}
