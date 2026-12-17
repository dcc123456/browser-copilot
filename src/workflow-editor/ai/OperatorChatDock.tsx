/**
 * Floating AI operator assistant — the `AI` button at the bottom-right of the
 * canvas and the chat it opens.
 *
 * One turn is one model call (`workflows.operatorAdvise`): the assistant answers
 * with a spoken reply plus an action — append a chain of operators, or change the
 * step the user has selected in place — and the editor lands it immediately (the
 * dock itself never mutates the graph; the canvas holds unsaved edits and stays
 * the source of truth). The model's own output streams in over
 * `workflows.operatorAdviseEvent` while it writes and is kept behind a disclosure
 * afterwards. Undo removes exactly the last landed batch or restores exactly the
 * snapshot the last in-place change took. Nothing is verified by running.
 * The transcript is kept in state while the dock is open and persisted as one
 * of the workflow's saved chats (`operatorChat:<workflowId>`), so it survives a
 * reload of the editor and disappears with the workflow
 * (specs/2026-11-11-workflow-editor-improvements-design.md §2,
 * specs/2026-10-19-editor-operator-ai-chat-design.md,
 * specs/2026-10-19-operator-ai-observe-and-edit-design.md §4,
 * specs/2026-10-22-operator-assistant-thinking-output-vocabulary-and-pending-picks-design.md §3).
 *
 * Tailwind semantic tokens only; all copy through the editor translator.
 *
 * @module workflow-editor/ai/OperatorChatDock
 */

import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import {
  Camera,
  Eye,
  EyeOff,
  Focus,
  GripHorizontal,
  History,
  Loader2,
  MessagesSquare,
  MousePointerClick,
  RotateCcw,
  Send,
  Square,
  SquarePen,
  Trash2,
  X,
} from 'lucide-react'
import { sendCommand } from '../../lib/messages'
import { isNearBottom } from '../../lib/scroll'
import { toast } from '../../ui/toast'
import { confirmDialog } from '../../ui/confirm'
import {
  isObservableBlock,
  isOperatorChainAction,
  operatorBlockName,
  proposalIndexesNeedingPage,
  proposalsNeedingPage,
} from '../../lib/workflow/operator-advise'
import type {
  OperatorAction,
  OperatorAdviseMessage,
  OperatorChainAction,
  OperatorChainProblem,
  OperatorEditOp,
  OperatorMissingParams,
  OperatorPageRef,
  OperatorParamChange,
  OperatorPrunedPort,
  OperatorProposal,
  OperatorScreenshotReport,
  OperatorSwap,
  OperatorTargetProblem,
  PickedElement,
} from '../../lib/workflow/operator-advise'
import type { OperatorChatSession } from '../../lib/workflow/operator-chat-sessions'
import { useEditorLocale } from '../locale-context'
import ChangeDiffModal from './ChangeDiffModal'
import { describePickFailure, requestElementPick } from '../blocks/shared/element-pick'
import type { EditorStringKey, TranslateFn } from '../i18n'

/** Why a reply landed as nothing at all. */
export type OperatorLandingProblem =
  | OperatorChainProblem
  | OperatorTargetProblem
  | 'nothing-to-place'
  | 'no-operations'
  | 'move-entry-point'
  | 'move-cycle'
  | 'delete-entry-point'
  | 'dangling-reference'
  | 'loop-exit-missing'
  | 'breakpoint-outside-loop'
  | 'no-selection'

/** What the canvas did with one reply. */
export interface OperatorLanding {
  /** Which shape the reply took: a chain spliced into the flow, one step changed
   *  where it stands, or a multi-operation answer applied as one graph. */
  kind: 'chain' | 'node' | 'graph'
  /** Nodes actually placed (an in-place change never places any). */
  added: number
  /** The change actually reached the canvas. */
  applied: boolean
  /** Names of operators the editor refused to add. */
  skipped: string[]
  /** Output ports an in-place change had to cut, labelled — a swapped operator
   *  does not draw every port the old one did. */
  pruned: OperatorPrunedPort[]
  /** Operators landed with a required parameter left empty. */
  missing: OperatorMissingParams[]
  /** Parameters an in-place edit really changed, old value against new — the
   *  evidence that the canvas did something, since most parameters never show
   *  on the node card at all. */
  changed?: OperatorParamChange[]
  /** Human-readable specifics for a refusal (the step and variable it named). */
  detail?: string
  /** The operator a swap moved the step from and to, by display name. */
  swapped?: OperatorSwap
  problem?: OperatorLandingProblem
}

/** One answer, ready for the canvas. The target is the editor's own selection,
 *  captured when the request went out and re-checked when the answer lands. */
export interface OperatorApplyRequest {
  action: OperatorAction
  proposals: OperatorProposal[]
  targetNodeId?: string
  /** A multi-operation answer (insert + patch), applied atomically. When present,
   *  `action`/`proposals` are ignored. */
  ops?: OperatorEditOp[]
}

export interface OperatorChatContext {
  graphDigest: string
  /** The single selected step, when there is exactly one. */
  selectedNodeId?: string
  /** That step's operator id, so the prompt can spell out its real parameter
   *  shape even when the offer abridged that operator. */
  selectedBlockId?: string
  /** That step's parameters, already redacted — only sent with a selection. */
  selectedSpec?: string
  /** The window to read a page from; without one nothing is read. */
  windowId?: number
  workflowGoal?: string
  workflowId?: string
}

export interface OperatorChatDockProps {
  t: TranslateFn
  /** Saved chats are scoped to a workflow. `null` (unsaved workflow) disables
   *  history entirely — there is no stable id to bind the records to. */
  workflowId: string | null
  /** Read at send time: the canvas may have moved on since the dock rendered. */
  getContext: () => OperatorChatContext
  /** Land the answer on the canvas and report what happened. */
  onApply: (request: OperatorApplyRequest) => OperatorLanding
  /** Undo the last landing — the batch it added, or the node it changed. */
  onUndo: () => void
}

interface Turn {
  role: 'user' | 'assistant'
  content: string
  landing?: OperatorLanding
  /** The proposals the answer carried, with the model's reason for each — shown
   *  so the user can judge the choice without opening the raw output. */
  proposals?: OperatorProposal[]
  /** The answer exactly as the model wrote it. Streamed live, then kept behind a
   *  disclosure, because a refused or half-read answer is what the user needs. */
  raw?: string
  /** The model's thinking, kept after the answer lands — during the request it
   *  is only on screen, and a thinking level that shows nothing looks unset. */
  reasoning?: string
  /** The model whose thinking level could not be sent, so the user can see why
   *  the configured level did nothing. */
  thinkingSkippedModel?: string
  /** The page this answer's parameters were read from; `null` when none was. */
  page?: OperatorPageRef | null
  /** The last run log this answer was grounded in, when the switch was on. */
  lastRun?: { outcome: string; finishedAt?: number }
  /** The switch was on but the workflow has no recorded finished run. */
  lastRunMissing?: boolean
  /** An assistant row that reports a failure rather than a landed chain. Only a
   *  model call that never answered is one — an unreadable answer is a normal
   *  row with `unreadable` set. */
  failed?: boolean
  /** The model answered, but nothing in the answer could land: the content is its
   *  own words, shown as a normal reply, with the quiet note that the canvas was
   *  left alone. */
  unreadable?: boolean
  /** The `action` the model wrote when it named nothing this build has: the turn
   *  landed as `append`, and the row says so instead of passing it off. */
  actionFallback?: string
  /** The answer is waiting to be landed: the steps need a parameter only the page
   *  can supply, so the user picks between acting on it once first and landing the
   *  guess. Nothing is on the canvas while this is set. */
  offer?: PendingOffer
  /** What acting once on the page reported, kept as its own row under the answer. */
  observed?: string
  /** The automatic screenshot this answer cost — or tried to. Screen pixels leave
   *  the machine on this path, so it is reported, never silent. */
  screenshot?: OperatorScreenshotReport
}

/** The model's answer while it is still arriving, fed by the background's
 *  `workflows.operatorAdviseEvent` broadcasts. */
interface StreamingAnswer {
  sessionId: string
  reasoning: string
  text: string
}

/** A batch held back from the canvas, and what it still lacks. */
interface PendingOffer {
  /** Where it goes when the user lands it: after the anchor or in front of it. The
   *  offer only ever holds a chain, because a step missing a parameter is a NEW
   *  step — an in-place answer is landed straight away. */
  action: OperatorChainAction
  proposals: OperatorProposal[]
  missing: OperatorMissingParams[]
  /** Operators in the batch the assistant will not act with, named up front —
   *  the user decides knowing which steps a page run would not touch. */
  unavailable: string[]
}

function makeSessionId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  return `operator-advise-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * A stored transcript is untrusted JSON at this boundary: it may come from an
 * older build or a hand-edited data file. Keep only fields a row can render,
 * and drop the two interactive states on purpose — a pending page `offer`
 * cannot be resumed after reload (it would block the composer), and a `landing`
 * would show an Undo button whose canvas snapshot no longer exists.
 */
function hydrateTurns(value: unknown[]): Turn[] {
  const rows: Turn[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    if (entry.role !== 'user' && entry.role !== 'assistant') continue
    if (typeof entry.content !== 'string') continue
    const turn: Turn = { role: entry.role, content: entry.content }
    if (typeof entry.raw === 'string') turn.raw = entry.raw
    if (typeof entry.reasoning === 'string') turn.reasoning = entry.reasoning
    if (typeof entry.thinkingSkippedModel === 'string')
      turn.thinkingSkippedModel = entry.thinkingSkippedModel
    if (typeof entry.observed === 'string') turn.observed = entry.observed
    if (entry.failed === true) turn.failed = true
    if (entry.unreadable === true) turn.unreadable = true
    if (typeof entry.actionFallback === 'string') turn.actionFallback = entry.actionFallback
    if (entry.lastRunMissing === true) turn.lastRunMissing = true
    if (
      isRecord(entry.page) &&
      typeof entry.page.url === 'string' &&
      typeof entry.page.title === 'string'
    )
      turn.page = { url: entry.page.url, title: entry.page.title }
    if (isRecord(entry.lastRun) && typeof entry.lastRun.outcome === 'string')
      turn.lastRun = {
        outcome: entry.lastRun.outcome,
        ...(typeof entry.lastRun.finishedAt === 'number'
          ? { finishedAt: entry.lastRun.finishedAt }
          : {}),
      }
    if (isRecord(entry.screenshot) && typeof entry.screenshot.taken === 'boolean')
      turn.screenshot = {
        route: entry.screenshot.route === 'described' ? 'described' : 'inline',
        taken: entry.screenshot.taken,
        ...(typeof entry.screenshot.error === 'string' ? { error: entry.screenshot.error } : {}),
      }
    if (Array.isArray(entry.proposals)) {
      const proposals = entry.proposals
        .filter(isRecord)
        .filter((p) => typeof p.blockId === 'string' && isRecord(p.data))
        .map((p) => ({
          blockId: p.blockId as string,
          data: p.data as Record<string, unknown>,
          rationale: typeof p.rationale === 'string' ? p.rationale : '',
        }))
      if (proposals.length > 0) turn.proposals = proposals
    }
    rows.push(turn)
  }
  return rows
}

/** The list label comes from the first thing the user actually asked. */
function titleOfTurns(rows: readonly Turn[], fallback: string): string {
  const first = rows.find((row) => row.role === 'user' && row.content.trim())
  const text = (first?.content ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return fallback
  return text.length > 40 ? `${text.slice(0, 39)}…` : text
}

/** How tall the user may drag the composer: tall enough for a long ask, short
 *  enough that the transcript keeps most of the panel. */
const COMPOSER_MIN_HEIGHT = 52
const COMPOSER_MAX_HEIGHT = 240

function clampComposerHeight(value: number): number {
  return Math.min(COMPOSER_MAX_HEIGHT, Math.max(COMPOSER_MIN_HEIGHT, value))
}

const PROBLEM_KEY: Record<OperatorLandingProblem, EditorStringKey> = {
  'branch-anchor': 'operatorAiBranchAnchor',
  'empty-graph': 'operatorAiEmptyGraph',
  'unknown-anchor': 'operatorAiAnchorGone',
  'prepend-entry-point': 'operatorAiPrependEntry',
  'prepend-no-incoming': 'operatorAiPrependUnwired',
  'join-anchor': 'operatorAiJoinAnchor',
  'no-selection': 'operatorAiNoSelection',
  'unknown-target': 'operatorAiTargetGone',
  'no-proposal': 'operatorAiOneProposalOnly',
  'many-proposals': 'operatorAiOneProposalOnly',
  'edit-other-block': 'operatorAiEditOtherBlock',
  'replace-same-block': 'operatorAiReplaceSameBlock',
  'replace-unofferable': 'operatorAiReplaceUnofferable',
  'replace-entry-point': 'operatorAiReplaceEntry',
  'no-change': 'operatorAiNoChange',
  'nothing-to-place': 'operatorAiNothingToPlace',
  'no-operations': 'operatorAiNoOperations',
  'move-entry-point': 'operatorAiMoveEntry',
  'move-cycle': 'operatorAiMoveCycle',
  'delete-entry-point': 'operatorAiDeleteEntry',
  'dangling-reference': 'operatorAiDanglingReference',
  'loop-exit-missing': 'operatorAiLoopExitMissing',
  'breakpoint-outside-loop': 'operatorAiBreakpointOutsideLoop',
}

/** One parameter value as the row shows it: JSON-quoted so an empty string stays
 *  visible, capped so one long value cannot flood the transcript. */
function displayParamValue(value: unknown): string {
  if (value === undefined || value === null) return '—'
  const text = JSON.stringify(value) ?? String(value)
  return text.length > 60 ? `${text.slice(0, 59)}…` : text
}

/** The in-place edit's evidence: exactly the keys that changed, old → new. */
function changesLine(changes: readonly OperatorParamChange[]): string {
  return changes
    .map(
      (change) =>
        `${change.key}: ${displayParamValue(change.before)} → ${displayParamValue(change.after)}`,
    )
    .join(' · ')
}

function Landing({
  landing,
  showUndo,
  onUndo,
  onInspectChanges,
  t,
}: {
  landing: OperatorLanding
  showUndo: boolean
  onUndo: () => void
  onInspectChanges?: (changes: readonly OperatorParamChange[]) => void
  t: TranslateFn
}) {
  if (landing.problem)
    return (
      <p className="mt-1 text-[11px] leading-snug text-warn">
        {t('operatorAiNotApplied')} <span>{t(PROBLEM_KEY[landing.problem])}</span>
        {landing.detail ? <span> {landing.detail}</span> : null}
      </p>
    )
  // Not applied for a reason the patch could not name (every operator refused):
  // still say so — a reply claiming a change must never stand unopposed.
  if (!landing.applied)
    return (
      <div className="mt-1 flex flex-col gap-1">
        <p className="text-[11px] leading-snug text-faint">{t('operatorAiNoSteps')}</p>
        {landing.skipped.length > 0 && (
          <p className="text-[11px] leading-snug text-warn">
            {t('operatorAiRejected').replace('{names}', landing.skipped.join(', '))}
          </p>
        )}
      </div>
    )
  const missing = landing.missing
    .map((entry) => `${entry.name}: ${entry.keys.join(', ')}`)
    .join(' | ')
  const pruned = landing.pruned.map((port) => port.label).join(', ')
  const changed = landing.changed
  return (
    <div className="mt-1.5 flex flex-col gap-1 border-t border-border pt-1.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-[11px] leading-snug text-muted">
          {landing.kind === 'chain' ? (
            t('operatorAiAdded').replace('{count}', String(landing.added))
          ) : landing.swapped ? (
            <>
              {t('operatorAiSwappedStep')} {landing.swapped.from} → {landing.swapped.to}
            </>
          ) : (
            t('operatorAiChangedInPlace')
          )}
        </span>
        {showUndo && (
          <button
            className="flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-[11px] text-ink hover:bg-hover"
            onClick={onUndo}
            title={t('operatorAiUndo')}
            type="button"
          >
            <RotateCcw size={11} aria-hidden="true" />
            {t('operatorAiUndo')}
          </button>
        )}
      </div>
      {changed && changed.length > 0 && (
        <div className="flex flex-wrap items-baseline gap-x-1.5 text-[11px] leading-snug text-muted">
          <span>{t('operatorAiChangedParams')}</span>
          <span className="break-all">{changesLine(changed)}</span>
          {onInspectChanges && (
            <button
              className="shrink-0 text-accent underline decoration-dotted underline-offset-2"
              onClick={() => onInspectChanges(changed)}
              type="button"
            >
              {t('operatorAiViewChanges')}
            </button>
          )}
        </div>
      )}
      {landing.skipped.length > 0 && (
        <p className="text-[11px] leading-snug text-warn">
          {t('operatorAiRejected').replace('{names}', landing.skipped.join(', '))}
        </p>
      )}
      {pruned && (
        <p className="text-[11px] leading-snug text-warn">
          {t('operatorAiPrunedPorts').replace('{ports}', pruned)}
        </p>
      )}
      {missing && (
        <p className="text-[11px] leading-snug text-warn">
          {t('operatorAiMissingParams').replace('{keys}', missing)}
        </p>
      )}
    </div>
  )
}

/** The screenshot the assistant took for itself, reported either way: screen
 *  pixels leave the machine on this path, and the user is the one who owns them. */
function ScreenshotLine({
  screenshot,
  t,
}: {
  screenshot: OperatorScreenshotReport
  t: TranslateFn
}) {
  const text = !screenshot.taken
    ? t('operatorAiShotSkipped').replace('{error}', screenshot.error ?? '')
    : screenshot.error
      ? t('operatorAiShotSentFailed').replace('{error}', screenshot.error)
      : t('operatorAiShotSent')
  return (
    <p
      className={`mt-1 flex items-start gap-1 text-[11px] leading-snug ${
        screenshot.taken && screenshot.error ? 'text-warn' : 'text-faint'
      }`}
    >
      <Camera size={11} className="mt-0.5 shrink-0" aria-hidden="true" />
      <span>{text}</span>
    </p>
  )
}

/** The ask before the assistant touches the page: act once to get the real
 *  locator, or land the guess. Choosing 执行 runs the steps against the user's own
 *  page, which 撤销 cannot take back — the row says so. */
function Offer({
  offer,
  busy,
  onAct,
  onLand,
  t,
}: {
  offer: PendingOffer
  busy: boolean
  onAct: () => void
  onLand: () => void
  t: TranslateFn
}) {
  return (
    <div className="mt-1.5 flex flex-col gap-1 border-t border-border pt-1.5">
      <p className="text-[11px] leading-snug text-warn">
        {t('operatorAiOfferQuestion').replace(
          '{keys}',
          offer.missing.map((entry) => `${entry.name}: ${entry.keys.join(', ')}`).join(' | '),
        )}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          className="flex items-center gap-1 rounded-lg bg-accent px-2 py-1 text-[11px] font-medium text-on-accent hover:bg-accent-strong disabled:opacity-50"
          disabled={busy}
          onClick={onAct}
          title={t('operatorAiOfferActHint')}
          type="button"
        >
          <MousePointerClick size={11} aria-hidden="true" />
          {t('operatorAiOfferAct')}
        </button>
        <button
          className="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[11px] text-ink hover:bg-hover disabled:opacity-50"
          disabled={busy}
          onClick={onLand}
          type="button"
        >
          {t('operatorAiOfferLand')}
        </button>
      </div>
      <p className="text-[11px] leading-snug text-faint">
        {t('operatorAiOfferNoUndo')}
        {offer.unavailable.length > 0 && (
          <span className="mt-0.5 block">
            {t('operatorAiOfferRefused').replace('{names}', offer.unavailable.join(', '))}
          </span>
        )}
      </p>
    </div>
  )
}

export default function OperatorChatDock({
  t,
  workflowId,
  getContext,
  onApply,
  onUndo,
}: OperatorChatDockProps) {
  const [open, setOpen] = useState(false)
  const [turns, setTurns] = useState<Turn[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [atBottom, setAtBottom] = useState(true)
  const [inspectChanges, setInspectChanges] = useState<readonly OperatorParamChange[] | null>(null)
  // --- Saved chats, scoped to `workflowId` ---
  const [sessions, setSessions] = useState<OperatorChatSession[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  // Grounding is on by default — reading a page has no side effects, and a
  // parameter taken from the page is the whole point of asking in the editor.
  const [readPage, setReadPage] = useState(true)
  // The last run's log is evidence, but it leaves the machine with the request
  // AND may describe an older version of the canvas, so it is opt-in.
  const [readRunLog, setReadRunLog] = useState(false)
  // Elements the user pointed at by hand since the last message. They outrank
  // any page read, so they ride along with the next send and are consumed there.
  const [picked, setPicked] = useState<PickedElement[]>([])
  const [stream, setStream] = useState<StreamingAnswer | null>(null)
  const [composerHeight, setComposerHeight] = useState(COMPOSER_MIN_HEIGHT)
  const { bt, locale } = useEditorLocale()
  const composingRef = useRef(false)
  /** Which conversation a request belongs to. A new conversation bumps it, so a
   *  reply that was still on the wire cannot land in the fresh transcript. */
  const sessionGenerationRef = useRef(0)
  /** The advise request whose deltas this dock accepts. Deltas for any other
   *  request (another editor page, a cancelled turn) are dropped. */
  const activeSessionRef = useRef<string | null>(null)
  /** Which cancel reaches the request in flight: the model call, or the run that
   *  acts on the page. One facility, one in-flight request at a time. */
  const inFlightRef = useRef<
    | { type: 'workflows.operatorAdviseCancel'; sessionId: string }
    | { type: 'workflows.operatorObserveCancel'; sessionId: string }
    | null
  >(null)
  const logRef = useRef<HTMLDivElement>(null)
  /** Ref mirrors so the save path never goes stale between render and response. */
  const sessionsRef = useRef<OperatorChatSession[]>([])
  const activeSessionIdRef = useRef<string | null>(null)
  /** The exact array replaced by a load/switch/new-chat. Identity-matched so a
   *  transcript we just restored is not written straight back to storage. */
  const skipSaveTurnsRef = useRef<Turn[] | null>(null)
  /** Invalidates a history load that finishes after the workflow changed. */
  const loadGenerationRef = useRef(0)
  /** The load effect must not re-run when the locale resolves a moment later. */
  const tRef = useRef(t)
  tRef.current = t
  /** Current workflow for async save replies that outlive a workflow switch. */
  const workflowIdRef = useRef(workflowId)
  workflowIdRef.current = workflowId
  /**
   * Synchronous gate: on a workflow switch the load effect flips this to false
   * BEFORE the save effect of that same commit runs. A state flag would still
   * read its stale `true` value there and file the old transcript under the new
   * workflow.
   */
  const historyReadyRef = useRef(false)
  /** One save at a time, in transcript order. */
  const saveChainRef = useRef<Promise<void>>(Promise.resolve())

  /**
   * Load the workflow's saved chats and restore the most recently active one.
   * An empty history creates no record: the first sent message is what mints a
   * session, so opening the dock never litters the list with empty chats.
   */
  useEffect(() => {
    loadGenerationRef.current += 1
    const generation = loadGenerationRef.current
    historyReadyRef.current = false
    sessionsRef.current = []
    setSessions([])
    // Clear synchronously: the old workflow's chat must not stay on screen (or
    // be usable as history for a new send) while the new one's list is loading.
    resetTranscript([], null)
    if (!workflowId) return
    let live = true
    void (async () => {
      try {
        const result = await sendCommand({ type: 'operatorChat.sessions', workflowId })
        if (!live || generation !== loadGenerationRef.current) return
        const list = result.type === 'operatorChat.sessions' ? result.sessions : []
        sessionsRef.current = list
        setSessions(list)
        const newest = list[0]
        const restored = hydrateTurns(newest?.turns ?? [])
        skipSaveTurnsRef.current = restored
        setTurns(restored)
        if (newest) {
          activeSessionIdRef.current = newest.id
          setActiveSessionId(newest.id)
        }
      } catch {
        if (live && generation === loadGenerationRef.current) {
          const empty: Turn[] = []
          skipSaveTurnsRef.current = empty
          setTurns(empty)
          toast(tRef.current('operatorAiHistoryLoadFailed'), 'error')
        }
      } finally {
        if (live && generation === loadGenerationRef.current) historyReadyRef.current = true
      }
    })()
    return () => {
      live = false
    }
  }, [workflowId])

  /** Persist a snapshot on every transcript change. Empty transcripts are never
   *  saved, so deleting the last row of a chat does not recreate it. */
  useEffect(() => {
    if (skipSaveTurnsRef.current === turns) {
      skipSaveTurnsRef.current = null
      return
    }
    if (!workflowId || !historyReadyRef.current || turns.length === 0) return
    queueSave(workflowId, turns)
  }, [turns, workflowId])

  // The model's own output, live. The background batches deltas (~80 ms), so this
  // appends a chunk at a time rather than per token; the final answer arrives
  // again in the command result and is kept behind a disclosure.
  useEffect(() => {
    const listener = (message: unknown): void => {
      const event = message as {
        type?: string
        sessionId?: string
        channel?: 'text' | 'reasoning'
        delta?: string
      }
      if (event?.type !== 'workflows.operatorAdviseEvent') return
      const sessionId = event.sessionId
      if (!sessionId || sessionId !== activeSessionRef.current) return
      const delta = event.delta
      if (typeof delta !== 'string' || delta === '') return
      const channel = event.channel === 'reasoning' ? 'reasoning' : 'text'
      setStream((current) => {
        const base = current ?? { sessionId, reasoning: '', text: '' }
        return { ...base, [channel]: base[channel] + delta }
      })
      if (atBottom) {
        requestAnimationFrame(() => {
          const el = logRef.current
          if (el) el.scrollTo({ top: el.scrollHeight })
        })
      }
    }
    chrome.runtime.onMessage.addListener(listener)
    return () => chrome.runtime.onMessage.removeListener(listener)
  }, [atBottom])

  function scrollToEnd() {
    const el = logRef.current
    if (el && atBottom) el.scrollTo({ top: el.scrollHeight })
  }

  function pushTurn(turn: Turn): void {
    setTurns((current) => [...current, turn])
    // Follow only when the user was already at the bottom, and only once the new
    // row is laid out — otherwise a reply yanks the scroll away from the history.
    requestAnimationFrame(scrollToEnd)
  }

  /** Answer one outstanding row in place: its offer is consumed by a landing. */
  function resolveTurn(index: number, patch: Partial<Turn>): void {
    setTurns((current) =>
      current.map((row, i) => (i === index ? { ...row, ...patch, offer: undefined } : row)),
    )
    requestAnimationFrame(scrollToEnd)
  }

  /** Land a batch, optionally with the parameters the page just supplied. */
  function landProposals(
    action: OperatorChainAction,
    proposals: OperatorProposal[],
    context: OperatorChatContext,
  ): OperatorLanding {
    return onApply({
      action,
      proposals,
      ...(context.selectedNodeId ? { targetNodeId: context.selectedNodeId } : {}),
    })
  }

  /** Change one pending attachment in place — nothing on the canvas moves. */
  function updatePick(index: number, patch: Partial<PickedElement>): void {
    setPicked((current) =>
      current.map((element, position) => (position === index ? { ...element, ...patch } : element)),
    )
  }

  function removePick(index: number): void {
    setPicked((current) => current.filter((_element, position) => position !== index))
  }

  /** Abandon anything in flight and swap in another transcript. Bumping the
   *  generation keeps a late reply out of the new chat, and marking the exact
   *  array keeps a restored transcript from being written straight back. The
   *  canvas is left exactly as it is: the conversation and the flow are separate. */
  function resetTranscript(rows: Turn[], sessionId: string | null): void {
    if (busy) stop()
    sessionGenerationRef.current += 1
    activeSessionRef.current = null
    inFlightRef.current = null
    activeSessionIdRef.current = sessionId
    setActiveSessionId(sessionId)
    skipSaveTurnsRef.current = rows
    setTurns(rows)
    setInput('')
    setPicked([])
    setStream(null)
    setBusy(false)
    setAtBottom(true)
    setHistoryOpen(false)
  }

  /** Clearing the transcript now starts a NEW saved chat. No record is created
   *  until the first message lands, so an unused "new chat" leaves no litter. */
  function startNewSession(): void {
    resetTranscript([], null)
  }

  /**
   * Upsert one chat. Saves are serialized: the dock saves on every transcript
   * change, and two overlapping writes could otherwise settle out of order and
   * leave an older snapshot in storage.
   */
  async function writeSession(wfId: string, rows: Turn[], id: string): Promise<void> {
    const now = Date.now()
    const previous = sessionsRef.current.find((session) => session.id === id)
    const session: OperatorChatSession = {
      id,
      workflowId: wfId,
      title: titleOfTurns(rows, t('operatorAiSessionUntitled')),
      createdAt: previous?.createdAt ?? now,
      updatedAt: Math.max(now, (previous?.updatedAt ?? 0) + 1),
      turns: rows as unknown[],
    }
    const result = await sendCommand({
      type: 'operatorChat.sessions.save',
      workflowId: wfId,
      session,
    })
    if (result.type !== 'operatorChat.sessions.save') return
    if (wfId !== workflowIdRef.current) return
    const next = [session, ...sessionsRef.current.filter((entry) => entry.id !== id)].sort(
      (a, b) => b.updatedAt - a.updatedAt,
    )
    sessionsRef.current = next
    setSessions(next)
  }

  function queueSave(wfId: string, rows: Turn[]): void {
    let id = activeSessionIdRef.current
    if (!id) {
      id = makeSessionId()
      activeSessionIdRef.current = id
      setActiveSessionId(id)
    }
    const sessionId = id
    saveChainRef.current = saveChainRef.current
      .then(() => writeSession(wfId, rows, sessionId))
      .catch(() => {
        /* history is best-effort: a failed save must not break the chat */
      })
  }

  /** Restore a saved chat. The transcript is display-only from this point:
   *  interactive states (offers, undo receipts) were dropped on hydration. */
  function openSession(id: string): void {
    if (id === activeSessionIdRef.current) {
      setHistoryOpen(false)
      return
    }
    const target = sessionsRef.current.find((session) => session.id === id)
    if (!target) return
    const restored = hydrateTurns(target.turns)
    resetTranscript(restored, target.id)
  }

  /** Delete one saved chat; when it is the open one, fall back to a blank chat. */
  async function removeSession(id: string): Promise<void> {
    if (!workflowId) return
    const confirmed = await confirmDialog({
      title: t('operatorAiSessionDelete'),
      message: t('operatorAiSessionDeleteConfirm'),
      confirmText: t('delete'),
      cancelText: t('cancel'),
      danger: true,
    })
    if (confirmed !== true) return
    // Let any queued snapshot of this chat land first, so a delete ordered
    // after it cannot be undone by a late write.
    await saveChainRef.current
    const wfId = workflowId
    try {
      await sendCommand({ type: 'operatorChat.sessions.delete', workflowId: wfId, sessionId: id })
    } catch {
      return
    }
    if (wfId !== workflowIdRef.current) return
    const next = sessionsRef.current.filter((session) => session.id !== id)
    sessionsRef.current = next
    setSessions(next)
    if (activeSessionIdRef.current === id) resetTranscript([], null)
  }

  /** Drag the composer taller by its top edge; the footer grows and the
   *  transcript above it shrinks. */
  function resizeComposer(event: ReactMouseEvent): void {
    event.preventDefault()
    const startY = event.clientY
    const startHeight = composerHeight
    const move = (moveEvent: MouseEvent): void => {
      setComposerHeight(clampComposerHeight(startHeight + startY - moveEvent.clientY))
    }
    const release = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', release)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', release)
  }

  function nudgeComposer(delta: number): void {
    setComposerHeight((current) => clampComposerHeight(current + delta))
  }

  /**
   * Write the pending picks into the held batch, and land it once nothing is
   * missing. A pick is only an attachment until the user presses send: editing or
   * removing one never touches the canvas, and the send click is the consent.
   * Picks beyond what the batch can use stay pending for the next message.
   */
  function applyPicksToOffer(index: number): void {
    const offer = turns[index]?.offer
    if (!offer || busy) return
    const gaps = proposalIndexesNeedingPage(offer.proposals)
    const available = picked.filter((element) => element.selector.trim() !== '')
    if (gaps.length === 0 || available.length === 0) return
    let cursor = 0
    const filled = offer.proposals.map((proposal, position) => {
      if (!gaps.includes(position) || cursor >= available.length) return proposal
      const element = available[cursor]
      if (!element) return proposal
      cursor += 1
      return {
        ...proposal,
        data: {
          ...proposal.data,
          selector: element.selector.trim(),
          findBy: element.findBy,
          // Carry the text pin into the landed node (see targetFrom → nth);
          // absent pins leave the previous data shape untouched.
          ...(element.matchIndex !== undefined ? { matchIndex: element.matchIndex } : {}),
        },
      }
    })
    const used = new Set(available.slice(0, cursor))
    setPicked((current) => current.filter((element) => !used.has(element)))
    const missing = proposalsNeedingPage(filled)
    if (missing.length > 0) {
      setTurns((current) =>
        current.map((row, i) =>
          i === index && row.offer
            ? { ...row, offer: { ...row.offer, proposals: filled, missing } }
            : row,
        ),
      )
      return
    }
    resolveTurn(index, { landing: landProposals(offer.action, filled, getContext()) })
  }

  /** Point at the element by hand — the assistant gets the locator the user chose.
   *  The pick becomes a pending attachment; it is sent (and landed) only when the
   *  user sends, so it can still be edited or removed here. */
  async function pickElement(): Promise<void> {
    if (busy) return
    const generation = sessionGenerationRef.current
    const result = await requestElementPick({ locale })
    // A pick made for the previous conversation must not open the new one.
    if (generation !== sessionGenerationRef.current) return
    if (!result.ok) {
      const problem = describePickFailure(result.failure, result.error)
      if (problem) toast(bt(problem), 'error')
      return
    }
    const element: PickedElement = {
      selector: result.selector,
      findBy: result.findBy,
      ...(result.matchIndex !== undefined ? { matchIndex: result.matchIndex } : {}),
    }
    setPicked((current) => [...current, element])
    pushTurn({
      role: 'user',
      content: t('operatorAiPicked').replace('{selector}', element.selector),
    })
  }

  async function send(): Promise<void> {
    if (busy) return
    // A held batch owns the next send: the picks the user just collected answer
    // the question the offer asked, so the click fills and lands it instead of
    // starting another model turn.
    const offerIndex = turns.findIndex((turn) => turn.offer)
    if (offerIndex >= 0) {
      applyPicksToOffer(offerIndex)
      return
    }
    const text = input.trim()
    if (!text) return
    const history: OperatorAdviseMessage[] = [
      ...turns.map((turn) => ({ role: turn.role, content: turn.content })),
      { role: 'user', content: text },
    ]
    const context = getContext()
    const sessionId = makeSessionId()
    // The picks go with this message and are spent by it; the 已拾取 rows stay in
    // the transcript, so the model still reads them on a follow-up turn.
    const picks = picked.filter((element) => element.selector.trim() !== '')
    const generation = sessionGenerationRef.current
    inFlightRef.current = { type: 'workflows.operatorAdviseCancel', sessionId }
    activeSessionRef.current = sessionId
    setStream({ sessionId, reasoning: '', text: '' })
    setInput('')
    setPicked([])
    setBusy(true)
    pushTurn({ role: 'user', content: text })
    let landing: OperatorLanding | undefined
    try {
      const result = await sendCommand({
        type: 'workflows.operatorAdvise',
        sessionId,
        messages: history,
        graphDigest: context.graphDigest,
        ...(context.selectedBlockId ? { selectedBlockId: context.selectedBlockId } : {}),
        ...(context.selectedSpec ? { selectedSpec: context.selectedSpec } : {}),
        ...(context.windowId !== undefined ? { windowId: context.windowId } : {}),
        ...(readPage ? {} : { skipPageRead: true }),
        ...(readRunLog ? { includeLastRunLog: true } : {}),
        ...(picks.length > 0 ? { pickedElements: picks } : {}),
        ...(context.workflowGoal ? { workflowGoal: context.workflowGoal } : {}),
        ...(context.workflowId ? { workflowId: context.workflowId } : {}),
      })
      if (result.type !== 'workflows.operatorAdvise') return
      if (generation !== sessionGenerationRef.current) return
      const data = result.data
      if (!data.ok) {
        pushTurn({
          role: 'assistant',
          content: data.reason ?? data.reply,
          ...(data.raw ? { raw: data.raw } : {}),
          ...(data.reasoning ? { reasoning: data.reasoning } : {}),
          ...(data.thinkingSkippedModel ? { thinkingSkippedModel: data.thinkingSkippedModel } : {}),
          failed: true,
        })
        return
      }
      // The model answered but nothing in the answer could be read as a landing.
      // That is still an answer, so it is shown as one — its own words, visible,
      // with no error treatment — and the canvas is left alone. It never reaches
      // onApply: there is nothing to apply.
      if (data.unreadable) {
        pushTurn({
          role: 'assistant',
          content: data.reply,
          ...(data.reasoning ? { reasoning: data.reasoning } : {}),
          ...(data.thinkingSkippedModel ? { thinkingSkippedModel: data.thinkingSkippedModel } : {}),
          ...(data.page !== undefined ? { page: data.page } : {}),
          unreadable: true,
        })
        return
      }
      // A multi-operation answer (insert + patch) is applied as one atomic graph
      // by the editor; it never enters the single-chain/held-batch path, which
      // exists to fill ONE chain's page params.
      if (data.ops && data.ops.length > 0) {
        const opsLanding = onApply({ action: 'append', proposals: [], ops: data.ops })
        pushTurn({
          role: 'assistant',
          content: data.reply,
          proposals: [],
          ...(data.raw ? { raw: data.raw } : {}),
          ...(data.reasoning ? { reasoning: data.reasoning } : {}),
          ...(data.thinkingSkippedModel ? { thinkingSkippedModel: data.thinkingSkippedModel } : {}),
          ...(data.actionFallback ? { actionFallback: data.actionFallback } : {}),
          ...(opsLanding ? { landing: opsLanding } : {}),
        })
        return
      }
      const action = data.action ?? 'append'
      // A chain whose steps read an element, and whose parameters the page read
      // could not complete, is a guess about a page we could actually act on. Hold
      // it and ask once: acting has a side effect, so it is never automatic.
      const chain = isOperatorChainAction(action) ? action : undefined
      const missing =
        chain && data.page && context.windowId !== undefined
          ? proposalsNeedingPage(data.proposals)
          : []
      if (chain && missing.length > 0) {
        pushTurn({
          role: 'assistant',
          content: data.reply,
          proposals: data.proposals,
          ...(data.raw ? { raw: data.raw } : {}),
          ...(data.reasoning ? { reasoning: data.reasoning } : {}),
          ...(data.thinkingSkippedModel ? { thinkingSkippedModel: data.thinkingSkippedModel } : {}),
          page: data.page,
          ...(data.lastRun ? { lastRun: data.lastRun } : {}),
          ...(data.lastRunMissing ? { lastRunMissing: true } : {}),
          ...(data.screenshot ? { screenshot: data.screenshot } : {}),
          ...(data.actionFallback ? { actionFallback: data.actionFallback } : {}),
          offer: {
            action: chain,
            proposals: data.proposals,
            missing,
            // The rows the parser refused are named up front too: a page run
            // cannot bring an operator this build never offered.
            unavailable: [
              ...data.proposals
                .filter((proposal) => !isObservableBlock(proposal.blockId))
                .map((proposal) => operatorBlockName(proposal.blockId)),
              ...data.rejected.map((id) => operatorBlockName(id)),
            ],
          },
        })
        return
      }
      // Anything but an empty chain goes to the editor — an in-place answer even
      // with no proposals, so the refusal reads as "your step was not changed
      // because …". An empty chain has nothing to land, but it still gets a
      // landing row: a reply claiming a change must never be the only sign.
      landing =
        chain && data.proposals.length === 0
          ? { kind: 'chain', added: 0, applied: false, skipped: [], pruned: [], missing: [] }
          : onApply({
              action,
              proposals: data.proposals,
              ...(context.selectedNodeId ? { targetNodeId: context.selectedNodeId } : {}),
            })
      // The parser already named the rows it refused; without this they only
      // existed inside the collapsed raw answer, and "No step was placed" had no
      // cause. An id this build does not know stays as written.
      if (landing && data.rejected.length > 0) {
        landing = {
          ...landing,
          skipped: [...landing.skipped, ...data.rejected.map((id) => operatorBlockName(id))],
        }
      }
      pushTurn({
        role: 'assistant',
        content: data.reply,
        proposals: data.proposals,
        ...(data.raw ? { raw: data.raw } : {}),
        ...(data.reasoning ? { reasoning: data.reasoning } : {}),
        ...(data.thinkingSkippedModel ? { thinkingSkippedModel: data.thinkingSkippedModel } : {}),
        page: data.page ?? null,
        ...(data.lastRun ? { lastRun: data.lastRun } : {}),
        ...(data.lastRunMissing ? { lastRunMissing: true } : {}),
        ...(data.screenshot ? { screenshot: data.screenshot } : {}),
        ...(data.actionFallback ? { actionFallback: data.actionFallback } : {}),
        ...(landing ? { landing } : {}),
      })
    } catch (error) {
      if (generation !== sessionGenerationRef.current) return
      pushTurn({
        role: 'assistant',
        content: error instanceof Error ? error.message : String(error),
        failed: true,
      })
    } finally {
      if (generation === sessionGenerationRef.current) {
        activeSessionRef.current = null
        setStream(null)
        setBusy(false)
        inFlightRef.current = null
      }
    }
  }

  /** Land the held batch as the model wrote it. */
  function landAsIs(index: number): void {
    const offer = turns[index]?.offer
    if (!offer || busy) return
    resolveTurn(index, { landing: landProposals(offer.action, offer.proposals, getContext()) })
  }

  /**
   * Perform the held batch once on the page, then land it with what the page
   * really used — no second model call, so the node carries the locator the site
   * answered with. A step that failed keeps its proposed parameters and says why;
   * a cancelled run lands nothing and leaves the choice open.
   */
  async function actOnce(index: number): Promise<void> {
    const offer = turns[index]?.offer
    if (!offer || busy) return
    const context = getContext()
    const sessionId = makeSessionId()
    const generation = sessionGenerationRef.current
    inFlightRef.current = { type: 'workflows.operatorObserveCancel', sessionId }
    setBusy(true)
    try {
      const result = await sendCommand({
        type: 'workflows.operatorObserve',
        sessionId,
        steps: offer.proposals.map((proposal) => ({
          blockId: proposal.blockId,
          data: proposal.data,
        })),
        ...(context.windowId !== undefined ? { windowId: context.windowId } : {}),
        ...(context.workflowId ? { workflowId: context.workflowId } : {}),
      })
      if (result.type !== 'workflows.operatorObserve') return
      if (generation !== sessionGenerationRef.current) return
      const data = result.data
      if (!data.ok) {
        setTurns((current) =>
          current.map((row, i) => (i === index ? { ...row, observed: data.reason ?? '' } : row)),
        )
        return
      }
      const refined: OperatorProposal[] = data.steps.map((step) => ({
        blockId: step.blockId,
        data: step.data,
        rationale: '',
      }))
      const observed = [
        ...data.steps.map((step) =>
          step.ran
            ? `${step.name}: ${step.report.join(' ') || t('operatorAiOfferRan')}`
            : `${step.name}: ${step.error ?? t('operatorAiOfferFailed')}`,
        ),
        ...(data.refused.length > 0
          ? [t('operatorAiOfferSkipped').replace('{names}', data.refused.join(', '))]
          : []),
      ].join('\n')
      resolveTurn(index, {
        landing: landProposals(offer.action, refined, context),
        observed,
      })
    } catch (error) {
      if (generation !== sessionGenerationRef.current) return
      resolveTurn(index, {
        observed: error instanceof Error ? error.message : String(error),
      })
    } finally {
      if (generation === sessionGenerationRef.current) {
        setBusy(false)
        inFlightRef.current = null
      }
    }
  }

  function stop(): void {
    const flight = inFlightRef.current
    if (!flight) return
    void sendCommand({ type: flight.type, sessionId: flight.sessionId }).catch(() => {
      /* the in-flight command already settles with the cancellation reason */
    })
  }

  if (!open) {
    return (
      <button
        aria-label={t('operatorAiTitle')}
        className="absolute bottom-[68px] right-4 z-30 flex h-11 w-11 items-center justify-center rounded-full bg-accent text-[13px] font-semibold text-on-accent shadow-[var(--bc-shadow)] transition-colors hover:bg-accent-strong"
        onClick={() => setOpen(true)}
        title={t('operatorAiTitle')}
        type="button"
      >
        {t('operatorAiFabLabel')}
      </button>
    )
  }

  let lastLanded = -1
  turns.forEach((turn, index) => {
    // Only the most recent landing has an undo to offer: the editor keeps one
    // snapshot level, so an older row can no longer be restored.
    if (turn.landing?.applied) lastLanded = index
  })
  const offerIndex = turns.findIndex((turn) => turn.offer)
  const canApplyPicks = offerIndex >= 0 && picked.some((element) => element.selector.trim() !== '')
  const sendBlockedByOffer = offerIndex >= 0 && !canApplyPicks

  return (
    <section
      aria-label={t('operatorAiTitle')}
      className="absolute bottom-[68px] right-4 z-30 flex h-[min(560px,70vh)] w-[340px] flex-col rounded-xl border border-border bg-panel shadow-[var(--bc-shadow)]"
    >
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        <h2 className="flex-1 text-[13px] font-semibold text-ink">{t('operatorAiTitle')}</h2>
        <button
          aria-label={t('operatorAiHistory')}
          aria-pressed={historyOpen}
          className={`wf-icon-btn ${historyOpen ? 'text-accent' : ''}`}
          disabled={!workflowId}
          onClick={() => setHistoryOpen((current) => !current)}
          title={t('operatorAiHistory')}
          type="button"
        >
          <MessagesSquare size={14} aria-hidden="true" />
        </button>
        <button
          aria-label={t('operatorAiNewSession')}
          className="wf-icon-btn"
          disabled={turns.length === 0 && !busy && sessions.length === 0}
          onClick={startNewSession}
          title={t('operatorAiNewSession')}
          type="button"
        >
          <SquarePen size={14} aria-hidden="true" />
        </button>
        <button
          className="wf-icon-btn"
          onClick={() => setOpen(false)}
          title={t('close')}
          type="button"
          aria-label={t('close')}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </header>

      {historyOpen && (
        <div className="max-h-[190px] shrink-0 overflow-y-auto border-b border-border px-2 py-1.5">
          {sessions.length === 0 ? (
            <p className="px-1 py-2 text-[11px] leading-snug text-faint">
              {t('operatorAiHistoryEmpty')}
            </p>
          ) : (
            <ul className="space-y-0.5">
              {sessions.map((session) => (
                <li
                  className={`flex items-center gap-1 rounded-md px-1.5 py-1 ${
                    session.id === activeSessionId ? 'bg-accent-soft' : 'hover:bg-hover'
                  }`}
                  key={session.id}
                >
                  <button
                    className="min-w-0 flex-1 text-left"
                    onClick={() => openSession(session.id)}
                    type="button"
                  >
                    <span className="block truncate text-[11.5px] leading-snug text-ink">
                      {session.title || t('operatorAiSessionUntitled')}
                    </span>
                    <span className="block text-[10px] leading-snug text-faint">
                      {new Date(session.updatedAt).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en')}
                    </span>
                  </button>
                  <button
                    aria-label={t('operatorAiSessionDelete')}
                    className="shrink-0 rounded p-1 text-faint hover:bg-hover hover:text-err"
                    onClick={() => void removeSession(session.id)}
                    title={t('operatorAiSessionDelete')}
                    type="button"
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div
        className="flex-1 space-y-2 overflow-y-auto px-3 py-2"
        onScroll={(event) => {
          const el = event.currentTarget
          setAtBottom(isNearBottom(el.scrollTop, el.scrollHeight, el.clientHeight))
        }}
        ref={logRef}
      >
        {turns.length === 0 ? (
          <p className="text-[11.5px] leading-snug text-muted">
            {t('operatorAiEmptyState')}
            <span className="mt-2 block text-faint">{t('operatorAiHint')}</span>
          </p>
        ) : null}
        {turns.map((turn, index) => (
          <div
            className={
              turn.role === 'user'
                ? 'ml-6 rounded-lg bg-user-bubble px-2 py-1.5 text-xs leading-snug text-ink'
                : 'mr-2 rounded-lg bg-panel-2 px-2 py-1.5 text-xs leading-snug text-ink'
            }
            key={index}
          >
            <p className="whitespace-pre-wrap">{turn.content}</p>
            {turn.actionFallback && (
              <p className="mt-1 text-[11px] leading-snug text-warn">
                {t('operatorAiActionFallback').replace('{action}', turn.actionFallback)}
              </p>
            )}
            {turn.proposals && turn.proposals.length > 0 && (
              <ul className="mt-1 space-y-0.5">
                {turn.proposals.map((proposal, position) => (
                  <li
                    className="text-[11px] leading-snug text-muted"
                    key={`${proposal.blockId}-${position}`}
                  >
                    <span className="text-ink">{operatorBlockName(proposal.blockId)}</span>
                    {proposal.rationale ? ` — ${proposal.rationale}` : ''}
                  </li>
                ))}
              </ul>
            )}
            {turn.reasoning && (
              <details className="mt-1">
                <summary className="cursor-pointer select-none text-[11px] leading-snug text-faint">
                  {t('operatorAiReasoning')}
                </summary>
                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-panel px-1.5 py-1 text-[11px] leading-snug text-muted">
                  {turn.reasoning}
                </pre>
              </details>
            )}
            {turn.thinkingSkippedModel && (
              <p className="mt-1 text-[11px] leading-snug text-warn">
                {t('operatorAiThinkingSkipped').replace('{model}', turn.thinkingSkippedModel)}
              </p>
            )}
            {turn.raw && (
              <details className="mt-1">
                <summary className="cursor-pointer select-none text-[11px] leading-snug text-faint">
                  {t('operatorAiRaw')}
                </summary>
                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-panel px-1.5 py-1 text-[11px] leading-snug text-muted">
                  {turn.raw}
                </pre>
              </details>
            )}
            {turn.page && (
              <p className="mt-1 flex items-start gap-1 text-[11px] leading-snug text-faint">
                <Eye size={11} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {t('operatorAiPageUsed').replace('{title}', turn.page.title || turn.page.url)}
                </span>
              </p>
            )}
            {turn.page === null && !turn.failed && !turn.unreadable && (
              <p className="mt-1 text-[11px] leading-snug text-faint">{t('operatorAiPageNone')}</p>
            )}
            {turn.unreadable && (
              <p className="mt-1 text-[11px] leading-snug text-faint">
                {t('operatorAiUnreadable')}
              </p>
            )}
            {turn.lastRun && (
              <p className="mt-1 flex items-start gap-1 text-[11px] leading-snug text-faint">
                <History size={11} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {t('operatorAiRunLogUsed').replace('{outcome}', turn.lastRun.outcome)}
                </span>
              </p>
            )}
            {turn.lastRunMissing && (
              <p className="mt-1 text-[11px] leading-snug text-faint">
                {t('operatorAiRunLogNone')}
              </p>
            )}
            {turn.screenshot && <ScreenshotLine screenshot={turn.screenshot} t={t} />}
            {turn.observed && (
              <p className="mt-1 whitespace-pre-wrap text-[11px] leading-snug text-muted">
                {turn.observed}
              </p>
            )}
            {turn.offer && (
              <Offer
                busy={busy}
                offer={turn.offer}
                onAct={() => void actOnce(index)}
                onLand={() => landAsIs(index)}
                t={t}
              />
            )}
            {turn.landing && (
              <Landing
                landing={turn.landing}
                onInspectChanges={setInspectChanges}
                onUndo={() => {
                  onUndo()
                  setTurns((current) =>
                    current.map((row, i) => (i === index ? { ...row, landing: undefined } : row)),
                  )
                }}
                showUndo={index === lastLanded}
                t={t}
              />
            )}
            {turn.failed && (
              <p className="mt-1 text-[11px] leading-snug text-err">{t('operatorAiFailed')}</p>
            )}
          </div>
        ))}
        {busy && (
          <div className="mr-2 flex flex-col gap-1 rounded-lg bg-panel-2 px-2 py-1.5 text-xs text-muted">
            <div className="flex items-center gap-1.5">
              <Loader2 size={12} className="animate-spin" aria-hidden="true" />
              {t('operatorAiThinking')}
            </div>
            {stream?.reasoning && (
              <p className="whitespace-pre-wrap break-words text-[11px] leading-snug text-faint">
                {stream.reasoning}
              </p>
            )}
            {stream?.text && (
              <p className="whitespace-pre-wrap break-words text-[11px] leading-snug text-ink">
                {stream.text}
              </p>
            )}
          </div>
        )}
      </div>

      <footer className="border-t border-border p-2">
        {picked.length > 0 && (
          <div className="mb-1.5 rounded-lg border border-border bg-panel-2 px-2 py-1.5">
            <p className="mb-1 text-[10px] font-medium text-faint">{t('operatorAiPicksTitle')}</p>
            <ul className="space-y-1">
              {picked.map((element, index) => (
                <li className="flex items-center gap-1" key={index}>
                  <select
                    aria-label={t('operatorAiPickShort')}
                    className="shrink-0 rounded border border-border bg-panel px-1 py-0.5 text-[11px] text-ink focus:border-border-strong focus:outline-none"
                    onChange={(event) =>
                      updatePick(index, {
                        findBy: event.target.value as PickedElement['findBy'],
                        // The pin belongs to the picked dialect's match set.
                        matchIndex: undefined,
                      })
                    }
                    value={element.findBy}
                  >
                    <option value="cssSelector">{t('operatorAiPickByCss')}</option>
                    <option value="xpath">{t('operatorAiPickByXpath')}</option>
                    <option value="text">{t('operatorAiPickByText')}</option>
                  </select>
                  <input
                    aria-label={t('operatorAiPickShort')}
                    className="min-w-0 flex-1 rounded border border-border bg-panel px-1 py-0.5 text-[11px] text-ink focus:border-border-strong focus:outline-none"
                    onChange={(event) =>
                      updatePick(index, {
                        selector: event.target.value,
                        // A hand-typed locator no longer matches what the
                        // picker counted; the pin means nothing (see base form).
                        matchIndex: undefined,
                      })
                    }
                    spellCheck={false}
                    value={element.selector}
                  />
                  <button
                    aria-label={t('operatorAiPickRemove')}
                    className="shrink-0 rounded p-0.5 text-faint hover:bg-hover hover:text-ink"
                    onClick={() => removePick(index)}
                    title={t('operatorAiPickRemove')}
                    type="button"
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div
          aria-label={t('operatorAiResizeInput')}
          aria-orientation="horizontal"
          aria-valuemax={COMPOSER_MAX_HEIGHT}
          aria-valuemin={COMPOSER_MIN_HEIGHT}
          aria-valuenow={composerHeight}
          className="group -mx-2 mb-1 flex h-2.5 cursor-ns-resize items-center justify-center focus-visible:bg-hover focus-visible:outline-none"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
            event.preventDefault()
            nudgeComposer(event.key === 'ArrowUp' ? 16 : -16)
          }}
          onMouseDown={resizeComposer}
          role="separator"
          tabIndex={0}
          title={t('operatorAiResizeInput')}
        >
          <GripHorizontal
            aria-hidden="true"
            className="text-faint group-hover:text-muted"
            size={12}
          />
        </div>
        <textarea
          className="w-full resize-none rounded-lg border border-border bg-panel-2 px-2 py-1.5 text-xs text-ink placeholder:text-faint focus:border-border-strong focus:outline-none"
          style={{ height: composerHeight }}
          onCompositionEnd={() => {
            composingRef.current = false
          }}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !composingRef.current &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault()
              void send()
            }
          }}
          placeholder={t('operatorAiPlaceholder')}
          rows={2}
          value={input}
        />
        <div className="mt-1.5 flex items-center gap-1.5">
          <div className="mr-auto flex items-center gap-1">
            <button
              aria-label={readPage ? t('operatorAiPageOn') : t('operatorAiPageOff')}
              aria-pressed={readPage}
              className="flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] hover:bg-hover"
              onClick={() => setReadPage((current) => !current)}
              title={readPage ? t('operatorAiPageOn') : t('operatorAiPageOff')}
              type="button"
            >
              {readPage ? (
                <Eye size={12} aria-hidden="true" className="text-accent" />
              ) : (
                <EyeOff size={12} aria-hidden="true" className="text-faint" />
              )}
              <span className={readPage ? 'text-muted' : 'text-faint'}>
                {readPage ? t('operatorAiPageToggleOn') : t('operatorAiPageToggleOff')}
              </span>
            </button>
            <button
              aria-label={readRunLog ? t('operatorAiRunLogOn') : t('operatorAiRunLogOff')}
              aria-pressed={readRunLog}
              className="flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] hover:bg-hover"
              onClick={() => setReadRunLog((current) => !current)}
              title={readRunLog ? t('operatorAiRunLogOn') : t('operatorAiRunLogOff')}
              type="button"
            >
              <History
                size={12}
                aria-hidden="true"
                className={readRunLog ? 'text-accent' : 'text-faint'}
              />
              <span className={readRunLog ? 'text-muted' : 'text-faint'}>
                {readRunLog ? t('operatorAiRunLogToggleOn') : t('operatorAiRunLogToggleOff')}
              </span>
            </button>
          </div>
          <button
            aria-label={t('operatorAiPickShort')}
            className="flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] hover:bg-hover disabled:opacity-50"
            disabled={busy}
            onClick={() => void pickElement()}
            title={t('operatorAiPick')}
            type="button"
          >
            <Focus size={12} aria-hidden="true" className="text-accent" />
            <span className="text-muted">{t('operatorAiPickShort')}</span>
            {picked.length > 0 && (
              <span className="rounded bg-accent-soft px-1 text-[10px] text-accent">
                {picked.length}
              </span>
            )}
          </button>
          {busy ? (
            <button
              className="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs text-ink hover:bg-hover"
              onClick={stop}
              title={t('operatorAiStop')}
              type="button"
            >
              <Square size={11} aria-hidden="true" />
              {t('operatorAiStop')}
            </button>
          ) : (
            <button
              className="flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-xs font-medium text-on-accent hover:bg-accent-strong disabled:opacity-50"
              disabled={!canApplyPicks && (!input.trim() || sendBlockedByOffer)}
              onClick={() => void send()}
              title={
                sendBlockedByOffer
                  ? t('operatorAiOfferWaiting')
                  : canApplyPicks
                    ? t('operatorAiPickApply')
                    : t('operatorAiSend')
              }
              type="button"
            >
              {canApplyPicks ? (
                <MousePointerClick size={11} aria-hidden="true" />
              ) : (
                <Send size={11} aria-hidden="true" />
              )}
              {canApplyPicks ? t('operatorAiPickApply') : t('operatorAiSend')}
            </button>
          )}
        </div>
      </footer>
      <ChangeDiffModal
        changes={inspectChanges}
        onClose={() => setInspectChanges(null)}
        open={inspectChanges !== null}
        t={t}
      />
    </section>
  )
}
