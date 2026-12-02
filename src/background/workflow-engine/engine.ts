/**
 * Workflow execution engine.
 *
 * A pure, chrome-free interpreter that walks a `Workflow` graph, dispatching
 * each node's block label to its executor in {@link EXECUTORS}. Keeping this
 * layer free of any `chrome` / storage / running-task coupling makes the
 * routing, branching, cancellation and loop-guard logic directly unit-testable.
 *
 * @module background/workflow-engine/engine
 */

import type { Workflow, WorkflowEdge, WorkflowNode } from '../../lib/workflow/types'
import { nodeBlockId as blockIdOf, nodeParams as paramsOf } from '../../lib/workflow/node-params'
import { getWorkflow } from '../../lib/workflow/storage'
import {
  getByPath,
  interpolateBlockParams,
  UNRESOLVED_INTERP_KEY,
} from '../../lib/workflow/interpolate'
import {
  GROUP_BLOCK_ID,
  groupChildrenOf,
  groupChildProblemText,
  groupChildProblems,
  groupChildKey,
  groupChildNodes,
} from '../../lib/workflow/group'
import { conditionGroupsMatch, hasConditionGroups } from '../../lib/workflow/condition-tree'
import {
  ambiguityPolicyOf,
  degradeReplayOf,
  idempotencyOf,
  isDismissStep,
  isGeneratedStrict,
  goalSpecOf,
  nodeReliabilityOf,
  STRICT_MIN_MARGIN,
  STRICT_MIN_SCORE,
} from '../../lib/workflow/reliability'
import { nodeGoalContractOf } from '../../lib/workflow/node-goal-contract'
import {
  conditionRequiresBaseline,
  describeCondition,
  isHardCondition,
  type WorkflowCondition,
} from '../../lib/workflow/conditions'
import type { ConditionBaseline } from './condition-runtime'
import { provesLandedEffect } from '../../lib/workflow/repair-verification'
import type { NodeDegradation } from '../../lib/workflow/self-heal'
import {
  checkPageContext,
  navigationDestinationOf,
  pageContextOf,
} from '../../lib/workflow/page-context'
import { ELEMENT_OP_BLOCKS } from '../../lib/workflow/generated-validation'
import type { DebugStepLine } from '../../lib/workflow/auto-debug-patch'
import type { ScopeWindow } from '../automation-scope'
import type { BlockExecutor, WorkflowExecCtx } from './executors'
import { entityKeyFor, type TokenAttribution } from '../../lib/token-ledger'
import { EXECUTORS, targetFrom } from './executors'
import { LoopBreakpointError } from './loop-breakpoint'
import {
  prepareNodeExecution,
  verifyPostActionReadiness,
  type ReadinessProbe,
} from './readiness-engine'
import { withFailureVerdict } from './failure-classifier'
import type { RunInputAnswer, RunInputPrompt } from '../../lib/workflow/run-input'

export type EmitKind = 'tool' | 'status' | 'result' | 'error' | 'info'

/**
 * Everything the AI takeover needs to complete ONE failed node's function.
 * `variables` is the run's LIVE store: the hook may write the step's output
 * into it (e.g. the node's `variableName`) so downstream references resolve.
 */
export interface AiTakeoverRequest {
  workflow: Workflow
  failingNodeId: string
  failedBlockId: string
  failedParams: Record<string, unknown>
  failedError: string
  /** Last node that completed BEFORE the failure (the takeover anchor). */
  previousNodeId?: string
  /** Engine step lines up to the failure (tail-capped), oldest first. */
  steps: DebugStepLine[]
  /** Live run variables (mutable — the takeover may write outputs). */
  variables: Record<string, unknown>
  signal: AbortSignal
  scope?: ScopeWindow
  tabId?: number
}

/** What the takeover reports back to the engine. */
export interface AiTakeoverOutcome {
  completed: boolean
  /** One-line summary of what the AI did (Chinese). */
  summary?: string
  /** Why the step could not be completed (feeds the run's failure). */
  reason?: string
  /** Classified failure reason (auth/captcha ⇒ already fast-failed upstream). */
  reasonKind?: import('../../lib/workflow/ai-takeover').TakeoverReasonKind
}

/** Engine-side hook: run the AI takeover for one failed node. */
export type AiTakeoverHook = (request: AiTakeoverRequest) => Promise<AiTakeoverOutcome | null>

/** Durable store for `loop-data` resume indices (see `resumeLastWorkflow`). */
export interface LoopProgressStore {
  get(key: string): number | undefined | Promise<number | undefined>
  set(key: string, index: number): void | Promise<void>
  clear(key: string): void | Promise<void>
}

export interface WorkflowRunOptions {
  /** Node id to start from. Defaults to the first trigger or, failing that, the first node. */
  startAt?: string
  /**
   * Run only `startAt` (or, without it, the resolved start node) and stop as
   * soon as it settles. This is the editor's "run this block only" test: the
   * node runs through the ordinary per-node path (interpolation, retry policy,
   * readiness, preflight, run log) but its out-edges are never followed.
   *
   * Only the top-level walk is cut short. Loop / sub-workflow bodies call the
   * same walk with their own entry node, so a loop that is itself the start
   * node still runs its body normally.
   */
  onlyNode?: boolean
  /**
   * Stop the run BEFORE executing this node — the graph is still walked from
   * the start, and reaching the cutoff is a SUCCESS (`outcome: 'ok'`), not a
   * failure. Used by the pre-save trial replay, which proves the steps a
   * replay can repeat and refuses to re-fire the first step that cannot
   * (submit / send / login), see `lib/workflow/reliability.idempotencyOf`.
   */
  stopBefore?: string
  /** Initial runtime variables. */
  variables?: Record<string, unknown>
  /** Shared abort signal; aborting requests a `'cancelled'` outcome. */
  signal?: AbortSignal
  /**
   * Panel-window scope threaded onto every block executor's ctx. Runs started
   * from the side panel scope to the panel's window; unattended runs omit it
   * for the legacy global resolution.
   */
  scope?: ScopeWindow
  /** Called for every status/result/error/info a block emits, plus engine errors. */
  onStep?(kind: EmitKind, nodeId: string, text: string): void
  /**
   * The readiness probe for generated-strict runs (see
   * `readiness-engine`). When absent, readiness waits are skipped for the
   * run — the engine never fails merely because no probe was wired.
   */
  readinessProbe?: ReadinessProbe
  /**
   * Evaluates one reliability condition against the live page + variables
   * (generated-strict pre/postconditions). Absent → conditions are skipped.
   *
   * `baseline` is the page's before-state for the conditions that describe a
   * CHANGE; the engine captures it (via
   * {@link WorkflowRunOptions.captureConditionBaseline}) while the step is about
   * to run, because afterwards there is nothing left to compare against.
   */
  evaluateCondition?: (
    condition: WorkflowCondition,
    baseline?: ConditionBaseline,
  ) => Promise<boolean>
  /**
   * Observe the pre-step page for conditions that need it. Absent → the
   * change-conditions report as unevaluated instead of being guessed.
   */
  captureConditionBaseline?: (
    conditions: readonly WorkflowCondition[],
  ) => Promise<ConditionBaseline | undefined>
  /**
   * The goal-level capture: the same pre-run observation, plus the values the
   * goal's OTHER rows quote (a text row's words, a visible row's state). Absent
   * → the goal baseline falls back to {@link captureConditionBaseline}, which
   * remembers only the change rows' before-state.
   */
  captureGoalBaseline?: (
    conditions: readonly WorkflowCondition[],
  ) => Promise<ConditionBaseline | undefined>
  /**
   * Observes the CURRENT page (url/title) for the page-context guard (§11).
   * Absent → no guard. Refreshed whenever the automation tab changes.
   */
  getPageContext?: () => Promise<
    import('../../lib/workflow/page-context').CurrentPageContext | undefined
  >
  /** Override / inject the block-executor map. When omitted, the browser
   * executors are lazy-loaded (they pull the chrome-coupled driver chain);
   * Node-based runners such as the server runner always pass their own map,
   * so that chain is never loaded there. */
  executors?: Partial<Record<string, BlockExecutor>>
  /**
   * Resolves a sub-workflow id for `execute-workflow` blocks. Defaults to the
   * chrome-backed `storage.getWorkflow`; Node-based runners (the server
   * runner) inject a file-backed resolver so the pure engine stays
   * chrome-free.
   */
  resolveWorkflow?: (id: string) => Promise<Workflow | null>
  /**
   * Workflow ids already on the `execute-workflow` call stack, used to guard
   * against a→a self-loops. Filled in by recursive `runCore` calls.
   */
  parentWorkflowIds?: Set<string>
  /**
   * Resolves how many page elements a `loop-elements` block should iterate.
   * Injected by the integration layer so the pure engine stays chrome-free; in
   * tests a stub or a literal `count` value in the node data may be used.
   */
  loopElementCounter?: (cssSelector: string, signal: AbortSignal) => number | Promise<number>
  /**
   * Resolves a CSS selector for the `index`-th element matched by
   * `cssSelector`, or null when the page cannot express it.
   *
   * A `loop-elements` body needs to act on the CURRENT element, and the only
   * way to express that through a block's `selector` string is a token that
   * resolves to a real selector — so each iteration publishes its element as
   * `variables['loopElementSelector']` and a body node written as
   * `'{{loopElementSelector}} .price'` targets the right one. Without this hook
   * the token stays literal and every iteration acts on the same element.
   */
  loopElementSelector?: (
    cssSelector: string,
    index: number,
    signal: AbortSignal,
  ) => string | null | Promise<string | null>
  /**
   * Persists `loop-data` progress for `resumeLastWorkflow`. The engine stays
   * storage-free: the extension backs this with `chrome.storage.local` and the
   * Runner with an in-memory map. Key = workflow id + loop id/node id.
   */
  loopProgress?: LoopProgressStore
  /**
   * Evaluates a JS condition/expression against the run's variables. Injected
   * by the integration layer so the pure engine stays chrome-free; in the real
   * MV3 build it runs the code in the page (the service worker CSP forbids
   * `eval`/`new Function`). Tests may omit it, in which case the engine falls
   * back to a local `new Function` evaluation (valid in Node).
   */
  evaluateExpression?: (code: string, vars: Record<string, unknown>) => unknown | Promise<unknown>
  /**
   * Debug mode: when set, the engine captures a snapshot of the run variables
   * after each executed block (keyed by node id), so a logs viewer can inspect
   * them. Receives the node id, the resolved block label, and a CLONE of the
   * variables at that point.
   */
  onSnapshot?: (nodeId: string, label: string, variables: Record<string, unknown>) => void
  /**
   * M4 checkpoints: called after EVERY node settles — success, failure or
   * cancellation — so a durable backend can persist a resume point per step.
   *
   * The engine stays chrome- and fs-free: it only reports the step; the
   * integration layer (`run-workflow.ts`, the server runner) supplies the run
   * id and writes to its own store. Omitted ⇒ no checkpoints (default).
   */
  onCheckpoint?: (entry: {
    stepIndex: number
    nodeId: string
    status: 'ok' | 'failed' | 'cancelled'
    variables: Record<string, unknown>
    /**
     * Whether the variable snapshot was captured (spec §5.1). False when the
     * variables could not be deep-copied; the integration layer must then not
     * treat the point as an empty-variable / resumable state.
     */
    snapshotAvailable: boolean
    /** Fine-grained phase (spec §14) — set on side-effect-safety entries. */
    phase?: import('../../lib/workflow/checkpoints').CheckpointPhase
  }) => void
  /**
   * Step debugging: awaited once per executable node — after the disabled and
   * preflight gates, before loop / sub-workflow / group routing and before any
   * attempt. A debugger holds the returned promise open to pause the run; an
   * abort while it is held rejects with the ordinary AbortError, so a paused
   * run cancels like any other. Omitted ⇒ no pause machinery (the Runner and
   * every pre-existing caller), so behavior is unchanged.
   */
  onBeforeNode?: (info: {
    nodeId: string
    blockId: string
    variables: Record<string, unknown>
    breakpoint: boolean
    signal: AbortSignal
  }) => void | Promise<void>
  /**
   * Interactive `parameter-prompt`: asks the page that launched the run for the
   * block's declared values and waits. Omitted by unattended hosts (the Runner,
   * scheduled / triggered runs), where the block keeps filling defaults
   * silently — a headless run must never hang on a question nobody can see.
   */
  requestInput?: (prompt: RunInputPrompt) => Promise<RunInputAnswer>
  /**
   * Values the workflow's parameter panel already saved, keyed by parameter name
   * and already coerced. `parameter-prompt` skips these names — a saved value is
   * an answer, and re-asking on every manual run defeats saving it. Top-level
   * runs only: a sub-workflow has its own settings and is not passed the
   * parent's map.
   */
  presetInputs?: Readonly<Record<string, unknown>>
  /**
   * AI takeover (AI 接管): when a block fails, the engine hands that ONE node
   * to the injected hook before failing the run. The hook completes the node's
   * function on the live page (seeing the page through the agent's tools); on
   * success the engine continues with the node's downstream, on failure the
   * run fails with the takeover's reason appended. Chrome-free: the real
   * hook lives in `workflow-engine/ai-takeover`.
   */
  aiTakeover?: AiTakeoverHook
  /**
   * Nodes the run gate already proved cannot do their job, keyed by node id,
   * with the log line that says why (`lib/workflow/validation`'s `error`
   * findings). Reaching one FAILS the run at that node — after its block header
   * was emitted, before its executor, its readiness wait or its retry budget
   * touches anything.
   *
   * This is the non-blocking half of the run gate: the user gets the steps that
   * CAN work executed, the node that cannot is named in the run log instead of
   * refusing the whole run, and the page is never driven by a step with no
   * locator — which is exactly the case a readiness poll would otherwise report
   * as a bogus "element not found" root cause.
   */
  preflightBlockers?: Record<string, string>
  /**
   * Sub-workflow nesting notifications (P3, spec §15 Phase 8): called with
   * 'enter' before an `execute-workflow` runs its child and 'exit' after it
   * returns. The integration layer uses this to keep one trace spanning the
   * full parent→child chain. Omitted ⇒ no nesting events.
   */
  onSubWorkflow?: (phase: 'enter' | 'exit', workflowId: string) => void
}

export interface WorkflowRunResult {
  outcome: 'ok' | 'cancelled' | 'failed'
  completedNodeIds: string[]
  summary?: string
  /** Full failure detail when outcome is 'failed'; may be multi-line. */
  error?: string
  /**
   * The run's final variable store (the same object the blocks mutated).
   * Evidence for the debug session's goal-completion check — "no error" does
   * not mean "goal achieved", and what the nodes PRODUCED is the proof.
   */
  variables?: Record<string, unknown>
  /** Tail of the run's step lines (oldest last), for the same evidence. */
  steps?: DebugStepLine[]
  /**
   * Nodes whose locator had to degrade to act (see `lib/workflow/self-heal`).
   * Empty on a run where every step resolved cleanly.
   */
  degradations?: NodeDegradation[]
  /**
   * Soft conditions that did not hold: the step ran, the page just did not
   * confirm the outcome the generator predicted. The run still succeeded —
   * these are the reasons it cannot be called VERIFIED, and what a later
   * repair reads as the trigger to widen a step.
   */
  conditionWarnings?: string[]
  /**
   * Conditions observed while their own step was still the page in front of the
   * run, keyed by node. The certification layer reads a step's promise from here
   * instead of re-asking a page the run has already navigated away from.
   */
  nodeConditions?: NodeConditionEvidence[]
  /**
   * Set when the run stopped at a {@link WorkflowRunOptions.stopBefore} cutoff
   * instead of reaching the end of the graph — the caller needs to know that
   * 'ok' means "the prefix it asked for ran", not "the workflow finished".
   */
  stoppedBefore?: string
  /**
   * The page as it stood BEFORE the first step, for the goal's success rows.
   * Captured at the only moment it exists, so the certification layer can read
   * both 「the draft list grew」 and 「this text row was already on the page before
   * the run」 instead of skipping the row.
   */
  goalBaseline?: ConditionBaseline
}

/** One condition the run observed at the step that declared it. */
export interface NodeConditionEvidence {
  nodeId: string
  description: string
  satisfied: boolean
}

/** Guards against infinite/long loops in mis-wired graphs. */
const MAX_STEPS = 2000

/** Guards a `while-loop` whose body never progresses toward a false condition. */
const MAX_WHILE_ITERATIONS = 1000

/**
 * Branch blocks whose two ports are mutually exclusive paths. Their out-edges are
 * port-labelled, so the first out-edge is NOT a safe continuation — see the
 * `defaultNext` rule in `runNode`. Loop blocks are deliberately absent: their
 * `output-1` is the body and the loop interpreter resolves the continuation.
 */
const EXCLUSIVE_BRANCH_BLOCKS = new Set(['conditions', 'element-exists'])

/** Block ids that represent launch triggers; used to pick a start node. */
const TRIGGER_BLOCK_IDS = new Set([
  'trigger',
  'manual',
  'schedule',
  'scheduled',
  'visit-web',
  'context-menu',
  'on-startup',
  'keyboard-shortcut',
  'date',
  'specific-day',
  'element-change',
])

/** Cloud-only blocks that cannot run locally. */
const CLOUD_BLOCK_IDS = new Set([
  'ai-workflow',
  'block-package',
  'google-sheets',
  'google-sheets-drive',
  'google-drive',
])

/** onError action payload Automa stores per block. */
interface OnErrorPolicy {
  enable?: boolean
  retry?: boolean
  toDo?: 'retry' | 'fallback' | 'error' | 'continue'
  retryTimes?: number
  retryInterval?: number
  errorMessage?: string
}

function onErrorPolicy(params: Record<string, unknown>): OnErrorPolicy | null {
  const raw = params['onError']
  if (!raw || typeof raw !== 'object') return null
  const p = raw as OnErrorPolicy
  // Normalize the editor's Automa-style shape ({retry:true, toDo:'error'|
  // 'continue'|'fallback', retryInterval in SECONDS}) onto the engine's
  // internal shape ({toDo:'retry', retryInterval in ms}). Legacy data stored
  // toDo:'retry' directly with ms intervals and keeps working.
  const wantsRetry = p.retry === true || p.toDo === 'retry'
  let interval = Number(p.retryInterval ?? 0)
  // Automa's UI enters the interval in whole seconds; treat small values (< 60)
  // as seconds (the old ms form was typically >= 500).
  if (wantsRetry && interval > 0 && interval < 60) interval = interval * 1000
  return {
    ...p,
    toDo: wantsRetry ? 'retry' : (p.toDo ?? 'error'),
    retryInterval: interval,
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Run one executor attempt under the block's timeout.
 *
 * The timeout aborts the context signal as well as racing the promise, so an
 * executor that observes `ctx.signal` stops driving the page immediately; one
 * that ignores it still cannot hold the run past the deadline. Retry and
 * onError see an ordinary node failure (`BLOCK_TIMEOUT(...)`).
 */
async function runExecutorWithTimeout(
  executor: BlockExecutor,
  params: Record<string, unknown>,
  ctx: WorkflowExecCtx,
  timeoutMs: number,
): Promise<string | null> {
  if (!(timeoutMs > 0)) return executor(params, ctx)
  const timeoutController = new AbortController()
  const attemptCtx: WorkflowExecCtx = {
    ...ctx,
    signal: AbortSignal.any([ctx.signal, timeoutController.signal]),
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timeoutController.abort()
      reject(new Error(`BLOCK_TIMEOUT(${timeoutMs}ms)`))
    }, timeoutMs)
  })
  try {
    return await Promise.race([executor(params, attemptCtx), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Await a possibly-async hook while honoring `signal`.
 *
 * The debug pause holds this promise open indefinitely; without the listener a
 * cancelled run would wait for a resume that never comes. An abort settles the
 * wait at once with the ordinary AbortError, which unwinds through the same
 * path as any other cancellation.
 */
async function awaitWhileAbortable<T>(value: T | Promise<T>, signal: AbortSignal): Promise<T> {
  if (!value || typeof (value as PromiseLike<T>).then !== 'function') return value as T
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    ;(value as Promise<T>).then(
      (result) => {
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Loop blocks the engine interprets directly (they recurse through their body
 * via {@link runSegment}, exactly like `loop-data`). An executor cannot drive a
 * loop body because it returns a single next-node id, so the loop semantics
 * live here in the interpreter. Keyed by block id.
 */
const LOOP_BLOCK_IDS = new Set(['loop-data', 'repeat-task', 'while-loop', 'loop-elements'])

const CANCELLED_SUMMARY = '运行已取消'

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Evaluates a condition expression against the run's variables. Prefers the
 * injected evaluator (which runs the code in the page — the MV3 service worker
 * CSP forbids `eval`/`new Function`); falls back to a local `new Function`
 * evaluation in environments where that is allowed (pure-engine tests / Node).
 */
async function evalCondition(
  code: string,
  vars: Record<string, unknown>,
  evaluate?: (code: string, vars: Record<string, unknown>) => unknown | Promise<unknown>,
): Promise<boolean> {
  if (evaluate) {
    try {
      return Boolean(await evaluate(code, vars))
    } catch {
      return false
    }
  }
  try {
    const test = new Function('vars', 'refData', `return (${code})`)
    return Boolean(test(vars, undefined))
  } catch {
    return false
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : (error as { name?: string }).name === 'AbortError'
}

/**
 * Export the default ref data value so run layers can opt out of it. The pure
 * engine has no table row, so refData is `undefined` unless the caller mutates
 * the shared context afterwards (engines do not persist across blocks beyond
 * `variables`).
 */
function buildExecCtx(
  variables: Record<string, unknown>,
  signal: AbortSignal,
  currentId: string,
  outputs: Record<string, string>,
  defaultNext: string | null,
  onStep: (kind: EmitKind, nodeId: string, text: string) => void,
  tabId: number | undefined,
  setTab: (id: number) => void,
  scope: ScopeWindow | undefined,
  setScope: (scope: ScopeWindow) => void,
  reliability: WorkflowExecCtx['reliability'],
  getRunLog: () => string[],
  attribution: TokenAttribution | undefined,
  tabMemory: WorkflowExecCtx['tabMemory'],
  requestInput: WorkflowRunOptions['requestInput'],
  presetInputs: WorkflowRunOptions['presetInputs'],
): WorkflowExecCtx {
  return {
    variables,
    nodeId: currentId,
    refData: undefined,
    signal,
    outputs,
    defaultNext,
    tabId,
    setTab,
    setScope,
    getRunLog,
    tabMemory,
    ...(scope ? { scope } : {}),
    ...(reliability ? { reliability } : {}),
    ...(attribution ? { attribution } : {}),
    ...(requestInput ? { requestInput } : {}),
    ...(presetInputs ? { presetInputs } : {}),
    emit: (kind, text) => onStep(kind, currentId, text),
  }
}

/**
 * Run a workflow to completion (or cancellation / failure).
 *
 * Pure and dependency-free so tests can exercise routing, branching, abort and
 * loop-guard behaviour without mocking `chrome`.
 */
export async function runWorkflow(
  workflow: Workflow,
  options: WorkflowRunOptions = {},
): Promise<WorkflowRunResult> {
  return runCore(workflow, options)
}

/** Sentinel returned by the loop body runner when it reaches the loop node. */
const LOOP_EXIT = '\u0000loop-exit'

/**
 * Internal interpreter shared by the top-level entry point and recursive
 * `execute-workflow` runs. The loop body and sub-workflow both reuse the same
 * node-walking logic so steps are counted against one shared MAX_STEPS.
 */
async function runCore(
  workflow: Workflow,
  options: WorkflowRunOptions,
): Promise<WorkflowRunResult> {
  const {
    startAt,
    stopBefore,
    onlyNode,
    variables = {},
    signal,
    scope,
    onStep,
    executors,
    resolveWorkflow,
    parentWorkflowIds = new Set<string>(),
    loopElementCounter,
    loopElementSelector,
    loopProgress,
    evaluateExpression,
    onSnapshot,
    onCheckpoint,
    onBeforeNode,
    aiTakeover,
    preflightBlockers,
    readinessProbe,
    evaluateCondition,
    captureConditionBaseline,
    captureGoalBaseline,
    getPageContext,
    onSubWorkflow,
    requestInput,
    presetInputs,
  } = options

  // The browser executors are statically imported above. Node-based runners
  // (server runner) always pass their own `executors` map, so the browser
  // chain is never invoked there — only the default browser build uses it.
  // NOTE: dynamic `import()` is disallowed in ServiceWorkerGlobalScope per
  // the HTML spec, so we must use a static import instead.
  const executorsMap: Partial<Record<string, BlockExecutor>> = executors ?? EXECUTORS

  // The workflow's reliability contract, resolved once and threaded onto every
  // executor ctx. Generated-strict runs attach the strict resolve policy to
  // every element op (the kernel refuses ambiguous matches); compat runs get
  // `undefined` and keep the legacy resolver bit for bit.
  // Page-context guard state (§11): the expected fingerprint is derived ONCE
  // (generation origin or explicit settings.pageContext); the CURRENT page is
  // observed lazily and re-observed whenever the automation tab changes.
  const expectedPageContext = isGeneratedStrict(workflow) ? pageContextOf(workflow) : undefined
  let pageContextCheckedForTab: number | undefined | 'none' = 'none'

  const reliability: WorkflowExecCtx['reliability'] = isGeneratedStrict(workflow)
    ? {
        mode: 'generated-strict',
        ambiguity: ambiguityPolicyOf(workflow),
        // Score first; where the score alone would refuse the match, walk down
        // the node's recorded candidate chain and report the rung that won.
        degrade: degradeReplayOf(workflow),
        minScore: STRICT_MIN_SCORE,
        minMargin: STRICT_MIN_MARGIN,
      }
    : undefined

  // Model calls made by `ai-prompt` blocks are this workflow's spend, so the
  // run's attribution is derived once here and threaded onto every block ctx.
  const runAttribution: TokenAttribution = {
    consumer: 'workflow-run',
    entityKey: entityKeyFor('workflow', workflow.id),
    entityLabel: workflow.name,
  }

  const nodes = workflow.drawflow.nodes
  const edges = workflow.drawflow.edges
  const nodeById = new Map(nodes.map((n) => [n.id, n]))

  const outBySource = new Map<string, WorkflowEdge[]>()
  for (const edge of edges) {
    const list = outBySource.get(edge.source)
    if (list) list.push(edge)
    else outBySource.set(edge.source, [edge])
  }

  // Every engine line is recorded for the AI-takeover context (the takeover
  // prompt shows the run tail starting at the previous node).
  const stepLines: DebugStepLine[] = []
  const emit = (kind: EmitKind, nodeId: string, text: string) => {
    stepLines.push({ kind, ...(nodeId ? { nodeId } : {}), text })
    onStep?.(kind, nodeId, text)
  }
  const signalToUse = signal ?? new AbortController().signal

  // A goal row that describes a CHANGE — the draft list grew, the dialog closed —
  // is readable only against the page as it was BEFORE the run, and after the run
  // that moment is gone. The certification layer used to skip such rows outright,
  // which left the standing page furniture (小红书 shows 「草稿箱(100)」 whether or not
  // this run saved anything) as the only row that could ever certify a draft goal.
  const goalConditions = goalSpecOf(workflow)?.successConditions ?? []
  // When the caller can observe what the goal rows QUOTE, the before-page is
  // taken for every goal: a text row that held before the run describes the site,
  // not this run, and only a snapshot tells the two apart. Callers that only
  // remember the change rows' before-state keep the narrower, cheaper snapshot.
  const readGoalBaseline = captureGoalBaseline ?? captureConditionBaseline
  const wantGoalBaseline =
    goalConditions.length > 0 &&
    (captureGoalBaseline !== undefined || goalConditions.some(conditionRequiresBaseline))
  const goalBaseline =
    wantGoalBaseline && readGoalBaseline ? await readGoalBaseline(goalConditions) : undefined

  const completedNodeIds: string[] = []
  /**
   * Transient ids of the children of the group that is running right now.
   *
   * A group's children live in its own `data.blocks`, so they are NOT graph
   * nodes. Anything keyed by node id has to stay free of them — checkpoints are
   * resolved against `drawflow.nodes` on resume (an unknown id would restart the
   * run at a node that does not exist and finish having done nothing), the
   * self-heal write-back patches a node by id, and the takeover context reads
   * the completed list to name the step before. The children still get their own
   * run-log lines; they just do not enter the node-id ledgers.
   */
  const groupChildIds = new Set<string>()
  const markCompleted = (id: string): void => {
    if (groupChildIds.has(id)) return
    completedNodeIds.push(id)
  }
  /**
   * Nodes that had to fall down the locator ladder to act at all. Reported to
   * the caller so the same node does not degrade on every future replay —
   * see `lib/workflow/self-heal`.
   */
  const degradations: NodeDegradation[] = []
  /** Soft conditions that did not hold — see {@link WorkflowRunResult.conditionWarnings}. */
  const conditionWarnings: string[] = []
  /**
   * Every condition the run actually got an answer to, observed AT the step that
   * promised it — see {@link WorkflowRunResult.nodeConditions}.
   */
  const nodeConditions: NodeConditionEvidence[] = []
  const observed = (nodeId: string, description: string): boolean =>
    nodeConditions.some((e) => e.nodeId === nodeId && e.description === description)
  const recordCondition = (nodeId: string, description: string, satisfied: boolean): void => {
    if (observed(nodeId, description)) return
    nodeConditions.push({ nodeId, description, satisfied })
  }
  /** Set when a `stopBefore` cutoff ended the run (see {@link WorkflowRunResult}). */
  let stoppedBefore: string | undefined
  let outcome: WorkflowRunResult['outcome'] = 'ok'
  let summary: string | undefined
  let error: string | undefined
  let steps = 0
  let currentNodeId = ''
  // The tab this run drives. Undefined until the first driver call resolves it;
  // navigation blocks pin it so steps follow the opened/navigated page rather
  // than the extension popup that launched the run.
  let targetTabId: number | undefined
  // The window this run acts in. Same idea as `targetTabId`, one level up: a
  // `new-window` block re-points it, so the steps after it run in the window
  // the workflow opened instead of the one that started the run.
  let runScope = scope
  // Which tab the last `new-tab` block opened, for a later one that asks to
  // reuse it. A box, not a `let`: the ctx is rebuilt for every block, so only a
  // shared object survives from one block to the next. A sub-workflow recurses
  // through runCore and gets its own box — the parent's tab is not the child's
  // "previously opened" one.
  const tabMemory: { prevNewTabId?: number } = {}

  /**
   * M4 checkpoints: 0-based index of the step being recorded, incremented for
   * every node that SETTLES (ok / failed / cancelled) so a durable backend can
   * rebuild the run's progress in order.
   */
  let checkpointStep = 0

  /**
   * Reports one settled node to the checkpoint sink (no-op when unwired). The
   * variables are structurally cloned: a snapshot must be serializable, and it
   * must not alias the live store the next block is about to mutate.
   */
  const emitCheckpoint = (
    nodeId: string,
    status: 'ok' | 'failed' | 'cancelled',
    phase?: import('../../lib/workflow/checkpoints').CheckpointPhase,
  ): void => {
    if (groupChildIds.has(nodeId)) return
    if (!onCheckpoint) return
    let snapshot: Record<string, unknown> = {}
    let snapshotAvailable = true
    try {
      snapshot = JSON.parse(JSON.stringify(variables ?? {})) as Record<string, unknown>
    } catch {
      // A non-serializable bag must NOT be silently presented as empty vars
      // (spec §5.1). Mark the point unusable for a snapshot resume.
      snapshot = {}
      snapshotAvailable = false
    }
    onCheckpoint({
      stepIndex: checkpointStep++,
      nodeId,
      status,
      variables: snapshot,
      snapshotAvailable,
      ...(phase ? { phase } : {}),
    })
  }

  /** Overwrites `target` in place with `from` (keeps the object identity). */
  const restoreVariables = (
    target: Record<string, unknown>,
    from: Record<string, unknown>,
  ): void => {
    for (const key of Object.keys(target)) delete target[key]
    Object.assign(target, from)
  }

  /**
   * Check a node's declared conditions with HARD / SOFT semantics
   * (`lib/workflow/conditions`' `isHardCondition`).
   *
   * A hard condition is a fact the step can be held to (the variable it should
   * have produced, the checkbox that must now be ticked): failing one fails the
   * node, exactly as before.
   *
   * A soft condition is a PREDICTION about the business outcome — the generator
   * wrote "a row appears in .list" and the page filed it under a class name that
   * has since changed. The step it describes was performed; the executor said
   * so. Failing the node on that prediction is how a workflow that works gets
   * thrown away, so a soft miss is reported on the run log, recorded as the
   * reason this run cannot be called verified, and handed to the repair layer as
   * the thing to look at. It never throws.
   */
  const checkNodeConditions = async (
    conditions: readonly WorkflowCondition[],
    phase: 'precondition' | 'postcondition',
    nodeId: string,
    baseline?: ConditionBaseline,
  ): Promise<void> => {
    if (!evaluateCondition) return
    for (const condition of conditions) {
      const description = describeCondition(condition)
      const satisfied = await evaluateCondition(condition, baseline)
      recordCondition(nodeId, description, satisfied)
      if (satisfied) continue
      if (isHardCondition(condition)) {
        throw new Error(`${phase.toUpperCase()}_FAILED: ${description}`)
      }
      conditionWarnings.push(`${nodeId}: ${description}`)
      emit('status', nodeId, `条件未确认（${description}），本步已执行但运行未获验证`)
    }
  }

  /**
   * Observe the step's OWN goal contract at the moment it is still true or false
   * for the right reason.
   *
   * A contract row names an element on the page THAT STEP stood on; by the end of
   * the run the page has moved on (saving a draft navigates away from the title
   * input), and a certification layer re-reading it then reports a step that
   * worked as unverified — round 76 replayed 13/13 and was refused on exactly
   * that. Recording the observation here costs the verifier no independence it
   * could otherwise have used: an end-of-run re-read of a gone element is not
   * evidence, it is an artifact.
   */
  const observeNodeContract = async (
    node: WorkflowNode,
    baseline?: ConditionBaseline,
  ): Promise<void> => {
    if (!evaluateCondition) return
    const contract = nodeGoalContractOf(node.data ?? {})
    if (!contract) return
    for (const condition of contract.successCriteria) {
      const description = describeCondition(condition)
      if (observed(node.id, description)) continue
      const satisfied = await evaluateCondition(condition, baseline).catch(() => false)
      recordCondition(node.id, description, satisfied)
    }
  }

  /** Run exactly one node; returns the next node id or `null` to finish. */
  async function runNode(nodeId: string): Promise<string | null> {
    if (signalToUse.aborted) throw new DOMException('Aborted', 'AbortError')

    const current = nodeById.get(nodeId)
    if (!current) return null
    // Trial-replay cutoff: reaching it is the run succeeding at what it was
    // asked to prove. Checked BEFORE the node is entered, so the step the
    // caller ruled out for side effects is never touched.
    if (stopBefore && nodeId === stopBefore) {
      stoppedBefore = nodeId
      emit('status', nodeId, '试跑在此步骤前停止：该步骤会提交或发送内容，不能重复执行')
      return null
    }
    currentNodeId = nodeId

    // Emit a per-block marker so run logs show every block entered, even ones
    // that produce no status/result line of their own (click, delay, trigger).
    emit('tool', nodeId, '')

    if (++steps > MAX_STEPS) {
      emit('error', nodeId, '步骤超限，疑似死循环')
      outcome = 'failed'
      error = '步骤超限，疑似死循环'
      return null
    }

    const outEdges = outBySource.get(nodeId) ?? []
    const outputs: Record<string, string> = {}
    // Semantic branch keys by block, mapped to positional output handles:
    //   conditions   -> output-1 true / output-2 false (legacy pre-`paths` shape)
    //   element-exists -> output-1 exists / output-2 not exists
    //   while/repeat -> output-1 loop body / output-2 after-loop
    // Loop Data / Loop Elements are single-output now; their `output-2` (when
    // an old graph still carries one) is only a legacy after-loop fallback.
    const BRANCH_KEYS: Record<string, [string, string]> = {
      conditions: ['true', 'false'],
      'element-exists': ['exists', 'notExists'],
      'loop-data': ['loop', 'end'],
      'loop-elements': ['loop', 'end'],
      'while-loop': ['loop', 'end'],
      'repeat-task': ['loop', 'end'],
    }
    const blockId = blockIdOf(current)
    const pair = BRANCH_KEYS[blockId]
    // Which port of the pair a handle names: `output-1` / `output-2`, bare or
    // `<blockId>-`prefixed — the two shapes the editor and the migration write.
    const branchSlot = (handle: string): 0 | 1 | null => {
      if (!pair) return null
      const slot = /(?:^|-)output-([12])$/.exec(handle)
      if (!slot) return null
      return Number(slot[1]) === 2 ? 1 : 0
    }
    let portEdges = 0
    for (const edge of outEdges) {
      const handle = edge.sourceHandle ?? 'next'
      outputs[handle] = edge.target
      // Index by bare suffix: `${blockId}-output-1` -> `output-1`. `loop`/`end`
      // cover handles migration normalized from imported bare semantic keys. The
      // token class accepts letters too so conditions-block path handles
      // (`output-<pathId>`, e.g. `output-p1`) get indexed for the executor.
      const m = /-(output-[A-Za-z0-9_]+|fallback|loop|end)$/.exec(handle)
      if (m) outputs[m[1]!] = edge.target
      // Index this block's semantic branch keys (`exists` / `notExists` / …).
      const slot = branchSlot(handle)
      if (slot !== null && pair) outputs[pair[slot]] = edge.target
      if (handle.endsWith('-output-fallback')) outputs['fallback'] = edge.target
      // Any handle that names an output port counts, not just the two-slot
      // shapes above: a conditions block's ports are `output-<pathId>` per
      // path plus its no-match port (`output-none`). An unlabelled edge names
      // no port, so it keeps the pass-through shape.
      if (EXCLUSIVE_BRANCH_BLOCKS.has(blockId) && /(?:^|-)output-[A-Za-z0-9_]+$/.test(handle)) {
        portEdges += 1
      }
    }
    // For an exclusive-branch block every out-edge names a port, so `outEdges[0]`
    // may well be the branch the verdict did NOT take. Falling back to it is how
    // a gate with only the "exists" port wired ran that port when the element was
    // absent — both `outputs[taken] ?? ctx.defaultNext` in the executor and
    // `resolver ?? defaultNext` below resolve to it. An unlabelled edge names no
    // port, so the older pass-through shape keeps continuing either way.
    const defaultNext =
      EXCLUSIVE_BRANCH_BLOCKS.has(blockId) && portEdges === outEdges.length && portEdges > 0
        ? null
        : (outEdges[0]?.target ?? null)
    // One interpolation pass over the whole bag, before anything reads it: the
    // executors' shared locator helpers (`sel` / `targetFrom`) resolve
    // `{{token}}` out of `data`, so a node carrying
    // `selector: '{{loopElementSelector}} .price'` reaches the driver with a
    // real selector. The loop / sub-workflow interpreters below read the same
    // bag, so their `selector` and `workflowId` resolve too.
    //
    // `set-variable` is the exception: its rows are VALUE slots, so a whole
    // `{{ref}}` is left for the executor to resolve to its typed value instead
    // of being rendered as text here (which wrote "[object Object]").
    const params = interpolateBlockParams(blockId, paramsOf(current), variables)

    // Cloud blocks are never executable locally.
    if (CLOUD_BLOCK_IDS.has(blockId)) {
      const text = `Block "${blockId}" requires Automa's cloud service and is not supported.`
      emit('error', nodeId, text)
      outcome = 'failed'
      error = text
      return null
    }

    // A disabled block is skipped (Automa's disableBlock) but the flow
    // continues along its default out-edge.
    if (params['disableBlock'] === true) {
      markCompleted(nodeId)
      return defaultNext
    }

    // The run gate proved this step cannot do its job (no locator, no key, no
    // url…). Running it anyway buys a bogus root cause: with nothing to locate,
    // generated-strict readiness polls the page until it TIMES OUT and reports
    // 「元素不存在」 for a step that never had a selector to exist. So the run
    // stops HERE, naming the step, and the page is left untouched — while every
    // node before it has already done its work (see `validation.nodeRunIssuesOf`).
    const blocker = preflightBlockers?.[nodeId]
    if (blocker !== undefined) {
      emit('error', nodeId, blocker)
      outcome = 'failed'
      error = blocker
      return null
    }

    // Step debugging. Placed after the disabled / preflight gates (a step that
    // will not run never pauses) and before loop, sub-workflow and group
    // routing, so every executable node type can be stopped. Outside the retry
    // loop: a pause belongs to entering the step, not to each attempt.
    if (onBeforeNode) {
      await awaitWhileAbortable(
        onBeforeNode({
          nodeId,
          blockId,
          variables,
          breakpoint: current.data?.['$breakpoint'] === true,
          signal: signalToUse,
        }),
        signalToUse,
      )
    }

    // Loop and sub-workflow blocks are handled by the engine itself, not by an
    // executor in the registry, so sub-runs and loop bodies recurse here too.
    // Body entry / after-loop exit resolve by handle semantics, not edge
    // order: `loop` (output-1) starts the body, `end` (output-2) runs once
    // after the loop finishes. That `end` edge is the after-loop path for
    // while/repeat; Loop Data / Loop Elements exit through their
    // `loop-breakpoint` instead (an old stored `end` edge survives as the
    // legacy fallback). A bare unlabeled edge still works as the body
    // (legacy / programmatic graphs), but only when no end edge exists.
    if (LOOP_BLOCK_IDS.has(blockId)) {
      markCompleted(nodeId)
      const endId = outputs['end'] ?? outputs['output-2'] ?? null
      const bodyStart =
        outputs['loop'] ?? outputs['output-1'] ?? (endId === null ? defaultNext : null)
      return runLoop(current, params, bodyStart, endId)
    }
    if (blockId === 'execute-workflow') {
      markCompleted(nodeId)
      return runSubWorkflow(params, defaultNext)
    }
    // A group holds its children in its own `data.blocks`, so an executor that
    // returns one next-node id cannot express them: the children are registered
    // as transient nodes and walked by this same path.
    if (blockId === GROUP_BLOCK_ID) {
      markCompleted(nodeId)
      return runGroupChildren(current, defaultNext)
    }

    const executor = executorsMap[blockId]
    if (!executor) {
      const text = `没有找到块执行器: ${blockId}`
      emit('error', nodeId, text)
      outcome = 'failed'
      error = text
      return null
    }

    const ctx = buildExecCtx(
      variables,
      signalToUse,
      nodeId,
      outputs,
      defaultNext,
      emit,
      targetTabId,
      (id) => {
        targetTabId = id
      },
      runScope,
      (next) => {
        runScope = next
      },
      reliability,
      () => stepLines.map((line) => line.text),
      runAttribution,
      tabMemory,
      requestInput,
      presetInputs,
    )
    const policy = onErrorPolicy(params)

    // Phase checkpoints for SIDE-EFFECT safety (spec §14): an unsafe node
    // (login/submit/send/create/delete/pay — classified by idempotencyOf)
    // records WHERE it got to, so a resume can tell "never fired" (safe to
    // re-run) from "fired but unobserved" (must never blind-replay).
    // Page-context guard (§11): before a strict run touches a page, the
    // current page must BE the page the workflow was made for. Checked on
    // the first page-acting node and refreshed whenever the tab changed.
    const pageActing =
      ELEMENT_OP_BLOCKS.has(blockId) || blockId === 'open-url' || blockId === 'new-tab'
    if (
      expectedPageContext &&
      getPageContext &&
      pageActing &&
      pageContextCheckedForTab !== (targetTabId ?? undefined)
    ) {
      // A block that navigates of its own accord is judged on its DESTINATION,
      // not on the stale current tab — otherwise the first step of a workflow
      // that opens the grounded site is rejected as "wrong origin".
      const destination = navigationDestinationOf(blockId, params)
      const current = destination ? { url: destination } : ((await getPageContext()) ?? {})
      const verdict = checkPageContext(
        expectedPageContext,
        current,
        destination ? { label: '导航目标' } : {},
      )
      if (!verdict.ok) {
        throw new Error(`${verdict.code}: ${verdict.message}`)
      }
      pageContextCheckedForTab = targetTabId ?? undefined
    }

    const unsafeSpec = nodeReliabilityOf(current)
    const unsafe = idempotencyOf(blockId, params, unsafeSpec) === 'unsafe'
    if (unsafe) emitCheckpoint(nodeId, 'ok', 'nodeStarted')

    // Terminal-state skip (spec §8.6/§14): on a strict run, an UNSAFE action
    // whose declared postconditions ALREADY hold must not re-fire — the goal
    // end state is there, and re-executing a submit/login to "prove" it is
    // the exact bug class the contract forbids. Skip the node, log why.
    //
    // Only a condition that can PROVE a landed effect may justify the skip. A
    // URL is on the address bar whether or not this step ever ran — and the
    // model writes `urlContains /publish/` for a button that lives ON the
    // publish page — so reading it as "already applied" would delete the step's
    // action while reporting it covered. Same predicate the repair ladder uses
    // at S0 for the same reason.
    const terminalProof = (unsafeSpec?.postconditions ?? []).filter(provesLandedEffect)
    if (unsafe && reliability && evaluateCondition && terminalProof.length) {
      let terminalStateHolds = true
      for (const condition of terminalProof) {
        if (!(await evaluateCondition(condition))) {
          terminalStateHolds = false
          break
        }
      }
      if (terminalStateHolds) {
        emit('status', nodeId, `终态已满足（${blockId} 动作早已生效），跳过该节点`)
        markCompleted(nodeId)
        emitCheckpoint(nodeId, 'ok', 'nodeCommitted')
        return defaultNext
      }
    }

    // Execute with Automa's onError semantics: retry up to retryTimes (with
    // retryInterval between attempts), then either route to the fallback handle
    // or fail.
    const maxAttempts =
      policy?.enable && policy.toDo === 'retry'
        ? 1 + Math.max(0, Number(policy.retryTimes ?? 0))
        : 1
    let resolver: string | null | undefined
    let lastError: unknown
    let succeeded = false
    // M4: a retry must NOT inherit the half-written state of the failed
    // attempt (a form already partially filled, a counter already bumped, a
    // variable overwritten with a truncated value). Restoring the pre-node
    // snapshot before attempt 2+ makes per-node retries IDEMPOTENT — without
    // it, a re-run of a non-idempotent block (submit / send / login) starts
    // from a state that is neither the original nor a clean one.
    let beforeNode: Record<string, unknown> | undefined
    if (maxAttempts > 1) {
      try {
        beforeNode = JSON.parse(JSON.stringify(variables ?? {})) as Record<string, unknown>
      } catch {
        beforeNode = undefined
      }
    }
    const blockTimeoutMs = Math.max(0, Number(current.data['blockTimeout'] ?? 0))
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        // An unresolved `{{token}}` must never reach the page. Generation put
        // business DATA there (the keyword it searched, the name it typed), so
        // the literal braces make the page search for "{{keyword}}" — a step
        // that appears to work and silently does the wrong thing, taking every
        // later step to the wrong page with it. Failing the NODE with the
        // token's name is both the honest outcome and the actionable one, and
        // throwing INSIDE the loop keeps this on the same path as any other
        // node failure: retry, fallback, continue and AI takeover all apply.
        // The saved workflow is untouched, and a declared input seeded with its
        // recorded default never gets here.
        // `javascript-code` belongs on this list too, for a worse reason than a
        // locator hole: its text is a PROGRAM, so an unresolved token survives as
        // a string literal and the script SENDS it. The reproduced failure: a
        // dedup step placed outside the loop read `{{loopItem}}`, and the site
        // received a comment whose id was literally "{{loopItem}}". A variable
        // that EXISTS but is empty stays legal (`EMPTY_INTERP`, not this flag) —
        // an intentionally empty value must not be reported as a broken one.
        const rejectsUnresolved = pageActing || blockId === 'javascript-code'
        if (rejectsUnresolved) {
          const unresolved = params[UNRESOLVED_INTERP_KEY]
          if (Array.isArray(unresolved) && unresolved.length > 0) {
            throw new Error(
              `UNRESOLVED_INPUT: {{${unresolved.join('}}, {{')}}} — ` +
                'this step reads a variable that has no value at this point, so it would ' +
                'use the literal braces. Move the step where the variable exists or give it a value.',
            )
          }
        }
        if (attempt > 0 && beforeNode) restoreVariables(variables, beforeNode)
        // Generated-strict readiness: the page must be READY before the action
        // (§7), re-checked on every attempt — a retry re-observes, it does not
        // assume. The readiness failure throws like any executor failure, so
        // onError (retry/fallback/continue) keeps its exact semantics.
        // Generated-strict preconditions: facts that must hold BEFORE the
        // action (spec §8.3). A failed precondition throws before the page is
        // touched — the retry path re-observes instead of blindly re-acting.
        const nodeSpec = nodeReliabilityOf(current)
        if (reliability && nodeSpec?.preconditions?.length) {
          await checkNodeConditions(nodeSpec.preconditions, 'precondition', nodeId)
        }
        // What the step is supposed to CHANGE can only be judged against the
        // page as it was before the step, so this is the last moment to look.
        // Captured per attempt: a retry's "before" is the page the failed
        // attempt left, which is what its own postconditions must be read
        // against.
        let conditionBaseline: ConditionBaseline | undefined
        if (
          reliability &&
          captureConditionBaseline &&
          nodeSpec?.postconditions?.some(conditionRequiresBaseline)
        ) {
          conditionBaseline = await captureConditionBaseline(nodeSpec.postconditions)
        }
        // Readiness observation is a per-node OPT-IN (data.readinessEnabled,
        // surfaced as the "Readiness observation" switch on interaction blocks'
        // forms). Default OFF: the before/after polling was the fixed cost
        // users watched as a stutter between steps. The kernel's own element
        // wait and the driver's pre-action check still guard every op.
        const observesReadiness = !!readinessProbe && params['readinessEnabled'] === true
        if (observesReadiness) {
          const before = await prepareNodeExecution({
            node: current,
            blockId,
            params,
            nodeSelector: String(params['selector'] ?? params['cssSelector'] ?? ''),
            // The chain the executor below is about to use — a wait that probed
            // less than this could not see a text/role-located node at all.
            nodeTarget: targetFrom(params),
            signal: signalToUse,
            probe: readinessProbe,
            vars: variables,
          })
          if (!before.ok) {
            // A cleanup step that finds nothing to clean up did its job: the
            // drawer it was closing is not on the page. Skip it instead of
            // failing the run (see `isDismissStep`).
            if (
              isDismissStep(current) &&
              (before.state === 'present' || before.state === 'visible')
            ) {
              emit('status', nodeId, '页面上没有该浮层，无需关闭，跳过该节点')
              markCompleted(nodeId)
              emitCheckpoint(nodeId, 'ok', unsafe ? 'nodeCommitted' : undefined)
              return defaultNext
            }
            throw new Error(`READINESS_TIMEOUT(${before.state}): ${before.detail ?? '页面未就绪'}`)
          }
          // The gate's FINAL round observed the target ready-and-static: the
          // driver's pre-action sampling is the same question re-asked. Set per
          // attempt — a retry re-observes, it does not assume the page held.
          ctx.actionabilityConfirmed = before.actionabilityConfirmed === true
        } else {
          ctx.actionabilityConfirmed = false
        }
        if (unsafe) emitCheckpoint(nodeId, 'ok', 'sideEffectStarted')
        resolver = await runExecutorWithTimeout(executor, params, ctx, blockTimeoutMs)
        // Post-action readiness (value committed, navigation settled): verified
        // BEFORE the node can count as succeeded — same opt-in as the gate.
        if (observesReadiness) {
          const after = await verifyPostActionReadiness({
            node: current,
            blockId,
            params,
            nodeSelector: String(params['selector'] ?? params['cssSelector'] ?? ''),
            nodeTarget: targetFrom(params),
            signal: signalToUse,
            probe: readinessProbe,
            vars: variables,
          })
          if (!after.ok) {
            throw new Error(
              `READINESS_TIMEOUT(${after.state}): ${after.detail ?? '动作后状态未确认'}`,
            )
          }
        }
        // Generated-strict postconditions: the step's own claim about what its
        // success MEANS (spec §8). "Executor returned" is not "the step worked".
        // Only the hard subset (variable / attribute facts) can fail a node —
        // a business-outcome observation that misses is a warning that marks
        // the run unverified, never a reason to throw away a working replay.
        if (reliability && nodeSpec?.postconditions?.length) {
          await checkNodeConditions(
            nodeSpec.postconditions,
            'postcondition',
            nodeId,
            conditionBaseline,
          )
        }
        await observeNodeContract(current, conditionBaseline)
        if (unsafe) emitCheckpoint(nodeId, 'ok', 'sideEffectObserved')
        // The step ran on a weaker locator than the node was authored with.
        // Collected for the caller's self-heal write-back; the run log says it
        // out loud so a "success" never hides a guess.
        const degrade = ctx.lastResolution?.degrade
        if (degrade) {
          // The per-candidate score table stays in the run log: the write-back
          // needs the decision, not the whole ballot. A group child cannot be
          // written back at all (it is not a node), so only the log line tells it.
          if (!groupChildIds.has(nodeId)) {
            degradations.push({
              nodeId,
              rung: degrade.rung,
              from: degrade.from,
              to: degrade.to,
              matchCount: degrade.matchCount,
            })
          }
          emit(
            'status',
            nodeId,
            `定位降级（第 ${degrade.rung} 级）：${degrade.from} → ${degrade.to}` +
              `（${degrade.matchCount} 个候选元素）`,
          )
        }
        succeeded = true
        break
      } catch (e) {
        lastError = e
        if (isAbort(e)) break
        // A loop-breakpoint unwinds past per-block onError handling: the
        // enclosing loop catches it, not the retry/fallback machinery.
        if (e instanceof LoopBreakpointError) throw e
        if (attempt < maxAttempts - 1) {
          const waitMs = Math.max(0, Number(policy?.retryInterval ?? 1000))
          emit(
            'info',
            nodeId,
            `Retrying (${attempt + 1}/${maxAttempts - 1}) after failure: ${message(e)}`,
          )
          await sleep(waitMs)
        }
      }
    }

    if (!succeeded) {
      const e = lastError
      const text = message(e)
      emit('error', nodeId, text)
      if (isAbort(e)) {
        outcome = 'cancelled'
        summary = CANCELLED_SUMMARY
        emitCheckpoint(nodeId, 'cancelled')
        return null
      }
      // Automa toDo='continue': swallow the error and keep flowing down the
      // normal (non-fallback) edge instead of failing the whole run.
      if (policy?.enable && policy.toDo === 'continue') {
        emit('info', nodeId, `Continuing despite error: ${text}`)
        markCompleted(nodeId)
        return defaultNext
      }
      // Fallback routing: follow the edge from the `fallback` handle.
      if (policy?.enable && policy.toDo === 'fallback' && outputs['fallback']) {
        markCompleted(nodeId)
        return outputs['fallback']
      }
      // Custom error message for toDo='error'.
      if (policy?.enable && policy.toDo === 'error' && policy.errorMessage) {
        error = policy.errorMessage
        emit('error', nodeId, policy.errorMessage)
      }
      // AI takeover (AI 接管): before the run fails, hand the failed node to
      // the AI. It sees the page, completes THIS node's purpose; on success
      // the run continues with the node's downstream as if nothing happened.
      let takeoverReason: string | undefined
      if (aiTakeover && !isAbort(e) && !signalToUse.aborted) {
        const previousNodeId = completedNodeIds[completedNodeIds.length - 1]
        emit('status', nodeId, '运行失败，AI 开始接管该节点…')
        let outcome: AiTakeoverOutcome | null = null
        try {
          outcome = await aiTakeover(
            withFailureVerdict(
              {
                workflow,
                failingNodeId: nodeId,
                failedBlockId: blockId,
                failedParams: params,
                failedError: text,
                ...(previousNodeId ? { previousNodeId } : {}),
                steps: stepLines.slice(-25),
                variables,
                signal: signalToUse,
                ...(runScope ? { scope: runScope } : {}),
                ...(targetTabId !== undefined ? { tabId: targetTabId } : {}),
              },
              {
                selector: String(params['selector'] ?? params['cssSelector'] ?? '') || undefined,
                variables,
                stepLines: stepLines.map((line) => line.text),
              },
            ),
          )
        } catch (takeoverError) {
          outcome = { completed: false, reason: message(takeoverError) }
        }
        if (outcome?.completed) {
          markCompleted(nodeId)
          emit(
            'result',
            nodeId,
            outcome.summary ? `AI 接管完成该步骤：${outcome.summary}` : 'AI 接管完成该步骤',
          )
          if (onSnapshot) {
            try {
              onSnapshot(nodeId, blockId, JSON.parse(JSON.stringify(variables ?? {})))
            } catch {
              onSnapshot(nodeId, blockId, {})
            }
          }
          return defaultNext
        }
        takeoverReason = outcome?.reason || 'AI 接管未完成该步骤'
        emit('error', nodeId, `AI 接管失败：${takeoverReason}`)
      }
      outcome = 'failed'
      error = error || (takeoverReason ? `${text}（AI 接管未完成：${takeoverReason}）` : text)
      emitCheckpoint(nodeId, 'failed')
      return null
    }

    const nextResult = resolver ?? defaultNext
    markCompleted(nodeId)
    if (onSnapshot) {
      try {
        // A structural clone strips non-serializable values for the viewer.
        onSnapshot(nodeId, blockId, JSON.parse(JSON.stringify(variables ?? {})))
      } catch {
        onSnapshot(nodeId, blockId, {})
      }
    }
    emitCheckpoint(nodeId, 'ok', unsafe ? 'nodeCommitted' : undefined)
    return nextResult
  }

  /**
   * Walk from `startId`, dispatching nodes, until the flow ends (null) or — when
   * a `stopAt` is given (the enclosing loop node) — the flow routes back to it.
   * `singleStep` is the top-level "run this block only" test: settle the entry
   * node and stop without following its out-edge.
   */
  async function runSegment(
    startId: string,
    stopAt?: string,
    singleStep = false,
  ): Promise<string | null> {
    let currentId: string | null = startId
    while (currentId) {
      const next = await runNode(currentId)
      if (singleStep) return null
      if (next === null) return null
      if (stopAt !== undefined && next === stopAt) return LOOP_EXIT
      currentId = next
    }
    return null
  }

  /**
   * Run one group node's children as a linear sub-chain, then leave through the
   * group's own out-edge.
   *
   * The children are registered under `<groupId>#<position>` with synthesized
   * single out-edges, so every step of the ordinary node path applies to them
   * (interpolation, retry policy, readiness, run-log lines) without a second
   * execution channel. The registration is torn down afterwards: the maps only
   * ever hold real graph nodes. An empty group is a pass-through, as upstream.
   */
  async function runGroupChildren(
    group: WorkflowNode,
    defaultNext: string | null,
  ): Promise<string | null> {
    const children = groupChildrenOf(group)
    if (children.length === 0) return defaultNext

    // A bad group fails out loud. Stepping over a child silently is exactly how
    // an imported group used to lose every step inside it.
    const fail = (text: string): null => {
      emit('error', group.id, text)
      outcome = 'failed'
      error = text
      return null
    }

    const [problem] = groupChildProblems(children)
    if (problem) return fail(groupChildProblemText(problem))

    // Same transient nodes the run gate inspects, same keys it blames them with.
    const childNodes = groupChildNodes(group)
    const keys = childNodes.map((_child, index) => groupChildKey(group, index))
    // Nodes are looked up by id, so a synthetic child id that matched a real
    // canvas node would reroute the graph instead of merely adding a step.
    const clash = keys.find((key) => nodeById.has(key))
    if (clash) {
      return fail(`分组步骤的临时节点 id「${clash}」与画布上的节点冲突，请给该节点换个 id`)
    }
    for (const key of keys) groupChildIds.add(key)
    childNodes.forEach((child, index) => {
      const key = keys[index]!
      nodeById.set(key, child)
      const nextId = keys[index + 1] ?? defaultNext
      outBySource.set(
        key,
        nextId ? [{ id: `group-child-${key}`, source: key, target: nextId }] : [],
      )
    })

    try {
      // Walk the chain HERE: the registrants have to stay in the maps until the
      // last child has been run, so handing `keys[0]` back to the caller's
      // segment loop would tear the group down before its second step ran.
      let currentId: string | null = keys[0]!
      while (currentId) {
        const next = await runNode(currentId)
        if (next === null) return null
        // Anything that is not a sibling is the group's own out-edge.
        if (!groupChildIds.has(next)) return next
        currentId = next
      }
      return null
    } finally {
      for (const key of keys) {
        nodeById.delete(key)
        outBySource.delete(key)
        groupChildIds.delete(key)
      }
    }
  }

  /** The loop exit a breakpoint owns: its single out-edge's target. */
  const breakpointExitOf = (nodeId: string | undefined): string | null => {
    if (!nodeId) return null
    return (outBySource.get(nodeId) ?? [])[0]?.target ?? null
  }

  /** The `loopId`s a breakpoint may use to name `loopNode`. */
  const loopOwnerKeysOf = (loopNode: WorkflowNode): Set<string> => {
    const raw = loopNode.data?.['loopId']
    const key = raw === undefined || raw === null ? '' : String(raw).trim()
    const owners = new Set<string>([loopNode.id])
    if (key !== '') owners.add(key)
    return owners
  }

  /**
   * The after-loop target of a single-output loop when no breakpoint has fired
   * (empty source, or a body path that skipped it). Walks the body from its
   * only output; a nested loop is one step from its entry to its own exit, so
   * its breakpoints never decide THIS loop's exit.
   */
  const staticLoopExitOf = (
    loopNode: WorkflowNode,
    bodyStart: string | null,
    resolving: Set<string> = new Set(),
  ): string | null => {
    if (bodyStart === null) return null
    const owners = loopOwnerKeysOf(loopNode)
    const seen = new Set<string>([loopNode.id])
    const queue: string[] = [bodyStart]
    while (queue.length > 0) {
      const id = queue.shift() as string
      if (seen.has(id)) continue
      seen.add(id)
      const node = nodeById.get(id)
      if (!node) continue
      const blockId = blockIdOf(node)
      const outEdges = outBySource.get(id) ?? []
      if (blockId === 'loop-breakpoint') {
        const raw = node.data?.['loopId']
        const key = raw === undefined || raw === null ? '' : String(raw).trim()
        if (key === '' || owners.has(key)) return outEdges[0]?.target ?? null
        // A breakpoint naming an outer loop leaves this loop's body.
        continue
      }
      const legacyEnd =
        outEdges.find((edge) => /(?:^|-)output-2$|(?:^|-)end$/.test(edge.sourceHandle ?? ''))
          ?.target ?? null
      if (LOOP_BLOCK_IDS.has(blockId)) {
        if (resolving.has(id)) continue
        resolving.add(id)
        const entry =
          outEdges.find((edge) => /(?:^|-)output-1$|(?:^|-)loop$/.test(edge.sourceHandle ?? 'next'))
            ?.target ?? null
        const exit =
          (blockId === 'loop-data' || blockId === 'loop-elements'
            ? staticLoopExitOf(node, entry, resolving)
            : legacyEnd) ?? legacyEnd
        resolving.delete(id)
        if (exit !== null) queue.push(exit)
        continue
      }
      for (const edge of outEdges) {
        if (edge.target === loopNode.id) continue
        // Fallback edges are error recovery, not the normal body path.
        if ((edge.sourceHandle ?? '').endsWith('-output-fallback')) continue
        queue.push(edge.target)
      }
    }
    return null
  }

  /**
   * Runs one loop-body segment, translating a `LoopBreakpointError` from the
   * body into a signal when THIS loop owns it (no loopId = the innermost loop;
   * a loopId must match the loop node's values/data `loopId` or the node id),
   * rethrowing otherwise so an outer loop can claim it.
   * `'continue'` = skip the rest of this item (Automa's default breakpoint);
   * `'end'` = "Stop loop" (`clearLoop`), leave via the breakpoint's own output.
   * `'ok'` = the body finished with the run still ok; `'failed'` = the run
   * outcome flipped to failed/cancelled (the loop stops without following
   * `endId`; the run result reports the outcome unchanged).
   *
   * `exitId` is present whenever a breakpoint fired: the target of its single
   * out-edge, or null when it has none (the run then ends there). Undefined
   * means no breakpoint was reached, so the caller keeps its previous anchor.
   */
  async function runLoopBody(
    loopNode: WorkflowNode,
    startId: string,
  ): Promise<{ status: 'ok' | 'continue' | 'end' | 'failed'; exitId?: string | null }> {
    try {
      await runSegment(startId, loopNode.id)
    } catch (e) {
      if (e instanceof LoopBreakpointError) {
        const wanted = e.loopId ?? ''
        const owners = [paramsOf(loopNode)['loopId'], loopNode.data?.['loopId'], loopNode.id].map(
          (v) => (v === undefined || v === null ? '' : String(v)),
        )
        if (wanted === '' || owners.includes(wanted)) {
          // Automa's breakpoint skips the REST of this item; only "Stop loop"
          // (`clearLoop`) leaves the loop.
          return {
            status: e.clearLoop ? 'end' : 'continue',
            exitId: breakpointExitOf(e.nodeId),
          }
        }
      }
      throw e
    }
    return { status: outcome === 'ok' ? 'ok' : 'failed' }
  }

  /**
   * Runs the body of a loop block once per iteration, dispatching on the loop
   * block's label:
   * - `loop-data`: once per parsed JSON array item (exposes loopIndex/loopItem)
   * - `repeat-task`: a fixed number of times
   * - `while-loop`: until its `code` expression evaluates to false
   * - `loop-elements`: once per page element matched (exposes loopIndex)
   */
  async function runLoop(
    loopNode: WorkflowNode,
    params: Record<string, unknown>,
    startId: string | null,
    endId: string | null,
  ): Promise<string | null> {
    const label = blockIdOf(loopNode)
    // Loop Data / Loop Elements have one output: the after-loop path belongs to
    // the loop-breakpoint that ends the iteration. `endId` stays as the legacy
    // fallback for a graph saved before that model existed.
    const singleOutput = label === 'loop-data' || label === 'loop-elements'
    const staticExit = singleOutput ? staticLoopExitOf(loopNode, startId) : null
    /** The exit reached by the last fired breakpoint (null = it had no output). */
    let lastBreakpointExit: string | null | undefined
    const exitAfterLoop = (): string | null =>
      lastBreakpointExit !== undefined ? lastBreakpointExit : (staticExit ?? endId)
    const exitAfterSegment = (segment: {
      status: 'ok' | 'continue' | 'end' | 'failed'
      exitId?: string | null
    }): string | null => {
      if (segment.exitId !== undefined) lastBreakpointExit = segment.exitId
      return exitAfterLoop()
    }

    if (label === 'loop-data') {
      const through = String(params['loopThrough'] ?? '').trim()
      const legacy = String(params['data'] ?? params['loopData'] ?? '').trim()
      const failLoop = (text: string): null => {
        emit('error', loopNode.id, text)
        outcome = 'failed'
        error = text
        return null
      }

      // `resumeLastWorkflow` mirrors Automa: the CURRENT item index is saved
      // before its body runs, so an interrupted run replays the unfinished item.
      // Natural completion and "Stop loop" clear the entry.
      const loopKey = String(params['loopId'] ?? loopNode.data?.['loopId'] ?? '').trim()
      const progressKey = `${workflow.id}:${loopKey === '' ? loopNode.id : loopKey}`
      // Automa's resume/start/reverse options live outside its numbers branch:
      // a numbers loop always starts at `fromNumber` and ignores stale flags.
      const resumeEnabled =
        through !== 'numbers' && params['resumeLastWorkflow'] === true && loopProgress !== undefined
      const resumeIndex = async (): Promise<number> => {
        if (resumeEnabled) {
          const saved = Number(await loopProgress!.get(progressKey))
          if (Number.isFinite(saved) && saved > 0) return Math.floor(saved)
        }
        const requested = Math.floor(Number(params['startIndex'] ?? 0))
        return Number.isFinite(requested) && requested > 0 ? requested : 0
      }
      const rememberIndex = async (index: number): Promise<void> => {
        if (resumeEnabled) await loopProgress!.set(progressKey, index)
      }
      const forgetIndex = async (): Promise<void> => {
        if (resumeEnabled) await loopProgress!.clear(progressKey)
      }

      if (through === 'elements') {
        const selector = String(params['elementSelector'] ?? params['selector'] ?? '').trim()
        if (selector === '') return failLoop('loop-data: 元素循环没有填写选择器')
        let count = 0
        if (loopElementCounter) {
          const waitTimeout = Math.max(0, Number(params['waitSelectorTimeout'] ?? 5000))
          const deadline = Date.now() + waitTimeout
          count = await loopElementCounter(selector, signalToUse)
          while (params['waitForSelector'] === true && count === 0 && Date.now() < deadline) {
            if (signalToUse.aborted) throw new DOMException('Aborted', 'AbortError')
            await sleep(Math.min(200, Math.max(0, deadline - Date.now())))
            count = await loopElementCounter(selector, signalToUse)
          }
        } else {
          // Non-browser contexts (pure engine tests) fall back to a literal count.
          count = Math.max(0, Number(params['count'] ?? 0))
        }
        const startIndex = Math.min(await resumeIndex(), count)
        let iterations = count - startIndex
        const cap = Math.floor(Number(params['maxLoop'] ?? 0))
        if (Number.isFinite(cap) && cap > 0 && iterations > cap) iterations = cap
        emit('status', loopNode.id, `遍历 ${iterations} 个元素`)
        if (startId === null) {
          await forgetIndex()
          return exitAfterLoop()
        }
        for (let i = 0; i < iterations; i++) {
          const absolute = startIndex + i
          await rememberIndex(absolute)
          if (signalToUse.aborted) throw new DOMException('Aborted', 'AbortError')
          variables['loopIndex'] = absolute
          variables['loopItem'] = null
          variables['loopElementSelector'] = loopElementSelector
            ? ((await loopElementSelector(selector, absolute, signalToUse)) ?? '')
            : ''
          const seg = await runLoopBody(loopNode, startId)
          if (seg.status === 'failed') return null
          if (seg.status === 'end') {
            await forgetIndex()
            return exitAfterSegment(seg)
          }
        }
        await forgetIndex()
        return exitAfterLoop()
      }

      let items: unknown[] = []
      // `loopData` belongs to no-mode (legacy) and custom-data nodes only. A
      // node switched to another source must not keep looping the old JSON it
      // happened to leave in that field.
      const legacyApplies = through === '' || through === 'custom-data'
      if (legacyApplies && legacy !== '' && legacy !== '[]') {
        let parsed: unknown
        try {
          parsed = JSON.parse(legacy)
        } catch {
          return failLoop('loop-data: 自定义数据不是合法 JSON')
        }
        if (!Array.isArray(parsed)) return failLoop('loop-data: 自定义数据必须是 JSON 数组')
        items = parsed
      } else if (through === 'numbers') {
        const from = Math.floor(Number(params['fromNumber'] ?? 1))
        const to = Math.floor(Number(params['toNumber'] ?? 10))
        if (!Number.isFinite(from) || !Number.isFinite(to)) {
          return failLoop('loop-data: 数字范围的起止值无效')
        }
        for (let n = from; from <= to ? n <= to : n >= to; n += from <= to ? 1 : -1) {
          items.push(n)
        }
      } else if (through === 'variable') {
        const name = String(params['variableName'] ?? '').trim()
        if (name === '') return failLoop('loop-data: 循环来源是变量但没有填写变量名')
        // Nested paths (`order.items`) are read the same way `{{a.b}}` is.
        const value = getByPath(variables, name)
        if (Array.isArray(value)) {
          items = value
        } else {
          // Automa: JSON text parses first; a string loops its characters and a
          // number loops 1..N. Anything else is invalid loop data.
          let coerced: unknown = value
          if (typeof coerced === 'string') {
            try {
              coerced = JSON.parse(coerced)
            } catch {
              /* not JSON — stays a string */
            }
          }
          if (Array.isArray(coerced)) items = coerced
          else if (typeof coerced === 'string') items = coerced.split('')
          else if (typeof coerced === 'number' && Number.isFinite(coerced)) {
            items = Array.from({ length: Math.max(0, Math.floor(coerced)) }, (_, i) => i + 1)
          } else {
            return failLoop(`loop-data: 变量「${name}」的内容不是可循环的数组、字符串或数字`)
          }
        }
      } else if (through === 'data-columns' || through === 'table' || through === '') {
        items = Array.isArray(variables['dataTable']) ? (variables['dataTable'] as unknown[]) : []
        if (items.length === 0) emit('info', loopNode.id, 'loop-data: 数据表为空，循环执行 0 次')
      } else if (through === 'custom-data') {
        return failLoop('loop-data: 自定义数据为空，请粘贴 JSON 数组或导入文件')
      } else if (through === 'google-sheets') {
        return failLoop('loop-data: Google Sheets 循环需要 OAuth 凭据，尚未配置')
      } else {
        return failLoop(`loop-data: 未知的循环来源「${through}」`)
      }

      // Numbers ignore every option outside the range (Automa: a numbers loop
      // starts at `fromNumber`, never reverse/resume/startIndex).
      const startIndex = through === 'numbers' ? 0 : Math.min(await resumeIndex(), items.length)
      // Predictable order (documented deviation): reverse the source first, then
      // skip `startIndex`, then apply `maxLoop`.
      if (through !== 'numbers' && params['reverseLoop'] === true) {
        items = items.slice().reverse()
      }
      items = items.slice(startIndex)
      const cap = Math.floor(Number(params['maxLoop'] ?? 0))
      if (through !== 'numbers' && Number.isFinite(cap) && cap > 0 && items.length > cap) {
        items = items.slice(0, cap)
      }

      emit('status', loopNode.id, `开始循环，共 ${items.length} 项`)
      if (startId === null) {
        await forgetIndex()
        return exitAfterLoop()
      }
      for (let i = 0; i < items.length; i++) {
        const absolute = startIndex + i
        await rememberIndex(absolute)
        if (signalToUse.aborted) throw new DOMException('Aborted', 'AbortError')
        variables['loopIndex'] = absolute
        variables['loopItem'] = items[i]
        const seg = await runLoopBody(loopNode, startId)
        if (seg.status === 'failed') return null
        if (seg.status === 'end') {
          await forgetIndex()
          return exitAfterSegment(seg)
        }
      }
      await forgetIndex()
      return exitAfterLoop()
    }

    if (label === 'repeat-task') {
      // `count` is the engine/chat shape; the editor catalog seeds and edits
      // `repeatFor` (string) — accept both so editor-built loops repeat.
      const count = Math.max(0, Number(params['count'] ?? params['repeatFor'] ?? 1))
      emit('status', loopNode.id, `重复执行 ${count} 次`)
      if (startId === null) return endId
      for (let i = 0; i < count; i++) {
        if (signalToUse.aborted) throw new DOMException('Aborted', 'AbortError')
        variables['loopIndex'] = i
        const seg = await runLoopBody(loopNode, startId)
        if (seg.status === 'failed') return null
        if (seg.status === 'end') return endId
        // `'continue'` skips the rest of this repetition only.
      }
      return endId
    }

    if (label === 'while-loop') {
      // The editor stores the condition as a builder tree on `conditions`; the
      // generated/chat shape is a `code` expression. Reading only the latter
      // made an editor-built while-loop iterate zero times and report 成功.
      const tree = paramsOf(loopNode)['conditions'] ?? loopNode.data?.['conditions']
      const code = String(params['code'] ?? '')
      const runConditionCode = (source: string): unknown => {
        if (evaluateExpression) return evaluateExpression(source, variables)
        try {
          return new Function('vars', `return (${source})`)(variables)
        } catch {
          return false
        }
      }
      const test = async (): Promise<boolean> => {
        if (hasConditionGroups(tree))
          return conditionGroupsMatch(tree, { vars: variables, runCode: runConditionCode })
        if (code !== '') return evalCondition(code, variables, evaluateExpression)
        emit('error', loopNode.id, 'while-loop: 没有配置条件，循环不会执行')
        return false
      }
      if (startId === null) return endId
      let iterations = 0
      while (await test()) {
        if (signalToUse.aborted) throw new DOMException('Aborted', 'AbortError')
        variables['loopIndex'] = iterations
        const seg = await runLoopBody(loopNode, startId)
        if (seg.status === 'failed') return null
        // A breakpoint `continue` still consumed one iteration — otherwise a
        // body that always breaks would bypass the dead-loop guard.
        iterations += 1
        if (seg.status === 'end') return endId
        if (iterations > MAX_WHILE_ITERATIONS) {
          const text = 'while-loop: 迭代超限，疑似死循环'
          emit('error', loopNode.id, text)
          outcome = 'failed'
          error = text
          return null
        }
      }
      return endId
    }

    // loop-elements
    const selector = String(params['selector'] ?? params['cssSelector'] ?? '')
    let count = 0
    if (loopElementCounter) {
      count = await loopElementCounter(selector, signalToUse)
    } else {
      // Non-browser contexts (pure engine tests) fall back to a literal count.
      count = Math.max(0, Number(params['count'] ?? 0))
    }
    emit('status', loopNode.id, `遍历 ${count} 个元素`)
    if (startId === null) return exitAfterLoop()
    for (let i = 0; i < count; i++) {
      if (signalToUse.aborted) throw new DOMException('Aborted', 'AbortError')
      variables['loopIndex'] = i
      // Publish the CURRENT element as a selector the body can splice into its
      // own (`'{{loopElementSelector}} .price'`). Resolution failure is not
      // fatal: the body then fails on a literal token and the log says why,
      // which beats silently re-targeting iteration 0's element every round.
      if (loopElementSelector) {
        let current: string | null = null
        try {
          current = await loopElementSelector(selector, i, signalToUse)
        } catch (error) {
          if (isAbort(error)) throw error
          current = null
        }
        if (current === null) {
          emit('error', loopNode.id, `无法为第 ${i + 1} 个元素生成唯一选择器，循环体可能定位失败`)
        }
        variables['loopElementSelector'] = current ?? ''
      }
      const seg = await runLoopBody(loopNode, startId)
      if (seg.status === 'failed') return null
      if (seg.status === 'end') return exitAfterSegment(seg)
    }
    return exitAfterLoop()
  }

  /**
   * Executes a referenced workflow as a nested run, then follows the edge.
   * A loop-breakpoint thrown inside the child is contained by the child's own
   * top-level catch — it can never break a loop in the parent.
   */
  async function runSubWorkflow(
    params: Record<string, unknown>,
    defaultNext: string | null,
  ): Promise<string | null> {
    const childId = String(params['workflowId'] ?? '')
    if (parentWorkflowIds.has(childId)) {
      throw new Error(`execute-workflow: 检测到工作流自循环 ${childId}`)
    }
    const child = resolveWorkflow ? await resolveWorkflow(childId) : await getWorkflow(childId)
    if (!child) {
      throw new Error(`execute-workflow: 未找到工作流 ${childId}`)
    }

    const childStack = new Set(parentWorkflowIds)
    childStack.add(childId)
    onSubWorkflow?.('enter', childId)
    const childResult = await runCore(child, {
      variables,
      signal: signalToUse,
      scope: runScope,
      executors: executorsMap,
      ...(resolveWorkflow ? { resolveWorkflow } : {}),
      parentWorkflowIds: childStack,
      loopElementCounter,
      loopElementSelector,
      evaluateExpression,
      // Child loops resume against the same keys (`<childId>:<loopId>`), so a
      // resumed sub-workflow does not restart its loops from item 0.
      ...(loopProgress ? { loopProgress } : {}),
      onSnapshot,
      // A child run shares the parent's checkpoint sink: it is the same
      // logical run, and the parent's integration layer owns the run id.
      onCheckpoint,
      // Breakpoints inside a sub-workflow pause the parent run (same run id).
      ...(onBeforeNode ? { onBeforeNode } : {}),
      // A child's parameter prompt belongs to the same attended run, so the
      // dialog the parent would have shown answers the child too.
      ...(requestInput ? { requestInput } : {}),
      // Keep one trace spanning the full parent→child nesting (P3).
      onSubWorkflow,
      onStep: onStep ? (kind, nodeId, text) => onStep(kind, nodeId, `[子] ${text}`) : undefined,
    })
    onSubWorkflow?.('exit', childId)
    // A parent that keeps walking after a failed child can branch on stale or
    // missing variables and still report success — e.g. "no candidates" when
    // collection never ran. Child failure is the parent's failure unless the
    // graph explicitly uses an error-handling branch around this node.
    if (childResult.outcome !== 'ok') {
      throw new Error(
        `execute-workflow: 子工作流 ${childId} 失败: ${childResult.error ?? childResult.summary}`,
      )
    }
    return defaultNext
  }

  try {
    let startId = startAt
    if (!startId) startId = nodes.find((n) => TRIGGER_BLOCK_IDS.has(blockIdOf(n)))?.id
    if (!startId) startId = nodes[0]?.id
    if (startId) await runSegment(startId, undefined, onlyNode === true)
  } catch (e) {
    if (e instanceof LoopBreakpointError) {
      // A loop-breakpoint fired outside any loop (or its loopId matched
      // nothing): benign — stop the chain here and keep the run 'ok'.
      emit('info', currentNodeId, 'loop-breakpoint: 不在循环内，已忽略')
    } else {
      // Top-of-loop abort check (or an unexpected engine error) surfaced here.
      const text = message(e)
      emit('error', currentNodeId, text)
      if (isAbort(e)) {
        outcome = 'cancelled'
        summary = CANCELLED_SUMMARY
      } else {
        outcome = 'failed'
        error = text
      }
    }
  }

  return {
    outcome,
    completedNodeIds,
    summary,
    ...(error ? { error } : {}),
    variables,
    steps: stepLines.slice(-40),
    degradations,
    conditionWarnings,
    ...(nodeConditions.length ? { nodeConditions } : {}),
    ...(stoppedBefore ? { stoppedBefore } : {}),
    ...(goalBaseline ? { goalBaseline } : {}),
  }
}
