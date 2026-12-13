/**
 * Integration layer that wires the pure engine to a tracked "running task".
 *
 * Starts a `running-tasks` entry so the run appears on the board, streams every
 * engine step into its progress log, and finishes it with the settling outcome.
 * This is the entry point callers (chat, scheduler, Feishu bot, manual run)
 * use to actually execute a workflow.
 *
 * @module background/workflow-engine/run-workflow
 */

import type { Workflow } from '../../lib/workflow/types'
import { recordCheckpoint, resumePointOf } from '../../lib/workflow/checkpoints'
import { seedDataColumnsIntoBag } from '../../lib/workflow/data-table'
import {
  parameterPromptInputsOf,
  presetInputScope,
  seedFromTrigger,
} from '../../lib/workflow/workflow-inputs'
import type { RunInputPrompt } from '../../lib/workflow/run-input'
import {
  createChromeCheckpointStore,
  findNewestPersistedRunId,
  indexPersistedRun,
  prunePersistedCheckpoints,
  readPersistedCheckpoints,
} from '../checkpoint-store'
import {
  addStep,
  cancelRun,
  finishRun,
  recordSnapshot,
  setRunWorkflow,
  startRun,
  updateRunDebug,
  type RunSource,
  type RunningTask,
} from '../running-tasks'
import { retain, release } from '../keepalive'
import { requestRunInput } from '../run-input-hub'
import {
  createDebugSession,
  type DebugControlAction,
  type DebugSession,
} from '../workflow-debugger'
import {
  countElements,
  elementSelectorAt,
  execJsOnActiveTab,
  execOnActiveTab,
  resolveAutomationTab,
} from '../driver'
import { normalScopeFromWindowId, type ScopeWindow } from '../automation-scope'
import { BLOCK_BY_ID } from '../../lib/workflow/blocks/palette'
import { valueCommittedMatches } from '../../lib/workflow/readiness'
import { unanchoredElementStart } from '../../lib/workflow/runnability'
import { runWorkflow } from './engine'
import type { AiTakeoverHook, LoopProgressStore } from './engine'
import { DEFAULT_WAIT_MS, applyDefaultWaits } from './debug-session'
import type { ReadinessCheckResult, ReadinessProbe } from './readiness-engine'
import { targetSpecsFromSemantic } from '../../lib/workflow/element-fingerprint'
import type { Target, TargetSpec } from '../../lib/ops'
import {
  captureConditionBaseline,
  captureGoalBaseline,
  createDriverConditionProbe,
  evaluateConditionWithProbe,
  type ConditionBaseline,
} from './condition-runtime'
import { DEFAULT_GOAL_VERIFY_SETTLE_MS, verifyGoalSpec } from './goal-verifier'
import { workflowFingerprintOf } from '../../lib/workflow/checkpoints'
import { goalSpecOf, isGeneratedStrict } from '../../lib/workflow/reliability'
import { validateGeneratedWorkflow } from '../../lib/workflow/generated-validation'
import { formatRunIssue } from '../../lib/workflow/validation'
import type { WorkflowRunIssue } from '../../lib/workflow/validation'
import { TraceCollector } from '../../lib/workflow/execution-trace'
import { traceFailureFrom } from '../../lib/workflow/repair/failure-classifier'
import type { TraceEntry } from '../../lib/workflow/repair/types'
import { classifyRunFailure } from './recovery-classifier'

/**
 * `resumeLastWorkflow` progress, mirroring Automa's localStorage index: it
 * must survive a run (so an interrupted loop can replay its unfinished item),
 * so it lives in extension storage rather than in memory.
 */
const LOOP_PROGRESS_PREFIX = 'loopProgress:'
const loopProgressStore: LoopProgressStore = {
  async get(key) {
    const storageKey = LOOP_PROGRESS_PREFIX + key
    const stored = await chrome.storage.local.get(storageKey)
    const index = stored[storageKey]
    return typeof index === 'number' ? index : undefined
  },
  async set(key, index) {
    await chrome.storage.local.set({ [LOOP_PROGRESS_PREFIX + key]: index })
  },
  async clear(key) {
    await chrome.storage.local.remove(LOOP_PROGRESS_PREFIX + key)
  },
}

/**
 * One store for the whole background script: checkpoints are per-run, and the
 * in-memory half is what the rollback path reads synchronously.
 */
let checkpointStore = createChromeCheckpointStore()

/** Exposed for tests and for the debug session's rollback path. */
export function getCheckpointStore(): ReturnType<typeof createChromeCheckpointStore> {
  return checkpointStore
}

/** Replaces the store (tests inject an isolated one). */
export function setCheckpointStore(next: ReturnType<typeof createChromeCheckpointStore>): void {
  checkpointStore = next
}

/**
 * Newest run id per workflow — how the panel finds the run to resume from
 * without having to scan every checkpoint. Populated as runs start, and back-
 * filled from the persisted index by {@link findRunIdFor}.
 */
const lastRunByWorkflow = new Map<string, string>()

/** Paused testing runs by run id; only debug.control reads this map. */
const debugSessions = new Map<string, DebugSession>()

/**
 * Answers a paused testing run. Resume / next only make sense while a pause is
 * held; stop is the ordinary cancellation path, so it works for any run.
 */
export function controlDebugRun(runId: string, action: DebugControlAction): boolean {
  if (action === 'stop') return cancelRun(runId)
  return debugSessions.get(runId)?.control(action) ?? false
}

/**
 * The most recent run id of `workflowId`, consulting the persisted index when
 * this worker session has not seen a run of it.
 *
 * The session map alone is not enough for the panel: an MV3 worker is evicted
 * once a run settles, so the user's "Resume" click usually lands in a fresh
 * worker that remembers nothing. The persisted copy of the checkpoints is the
 * only durable link from a workflow to its last run, and reading it is what
 * makes the resume point survive a restart. The hit is cached so a poll from
 * the panel does not re-scan storage every time.
 */
export async function findRunIdFor(workflowId: string): Promise<string | undefined> {
  const known = lastRunByWorkflow.get(workflowId)
  if (known) return known
  const persisted = await findNewestPersistedRunId(workflowId)
  if (persisted) lastRunByWorkflow.set(workflowId, persisted)
  return persisted
}

/** Resolve a node id to a human-readable block label for run logs. */ function nodeLabel(
  workflow: Workflow,
  nodeId: string,
): string {
  const node = workflow.drawflow.nodes.find((n) => n.id === nodeId)
  if (!node) return nodeId
  const blockId = (node.data?.['blockId'] as string) || node.label
  const block = BLOCK_BY_ID.get(blockId)
  const desc = (node.data?.['description'] as string) || ''
  const name = block?.name ?? blockId
  return desc ? `${name}: ${desc}` : name
}

export interface ExecuteWorkflowOptions {
  source: RunSource
  taskId?: string
  feishuChatId?: string
  variables?: Record<string, unknown>
  /**
   * Window id of the panel that launched this run. Validated once here and
   * threaded to every block, so panel-started runs act ONLY inside that
   * window; undefined (scheduler, Feishu, triggers) keeps the legacy global
   * resolution. A non-normal window (standalone editor popup) also degrades
   * to undefined inside {@link normalScopeFromWindowId}.
   */
  scopeWindowId?: number
  /** Node id to start execution from ("run workflow from here"); defaults to the trigger/first node. */
  startAt?: string
  /**
   * Run `startAt` only — the editor's "run this block only" test. The node
   * runs through the ordinary per-node path and the walk stops when it settles;
   * the out-edges are never followed. A partial run: the goal gate, the
   * certification write-back and the first-run metric are skipped.
   */
  onlyNode?: boolean
  /**
   * Node id to stop in FRONT of: reaching it is a clean finish, executing it is
   * not allowed. The pre-save trial replay uses it to run everything the page
   * can undo and none of what it cannot (a second login, a second submit).
   */
  stopBefore?: string
  /** Capture per-block variable snapshots for the logs viewer (debug mode). */
  debug?: boolean
  /**
   * Breakpoint step debugging (Automa's testingMode): pause before every node
   * carrying `$breakpoint` and answer `debug.control`. Only the editor's
   * Testing mode sets it; every unattended caller leaves it unset.
   */
  testing?: boolean
  /**
   * AI takeover hook (AI 调试): handed to the engine so a failed node is
   * completed by the AI agent on the live page instead of failing the run.
   */
  aiTakeover?: AiTakeoverHook
  /**
   * Token of the page that launched this run. When set, a `parameter-prompt`
   * block broadcasts an interactive dialog mid-run and only that page answers
   * it. Omitted by every unattended caller, where the block keeps resolving
   * from defaults silently.
   */
  promptToken?: string
  /** Optional caller-side sink for each engine step, fired alongside the run log. */
  onStep?: (kind: string, nodeId: string, text: string) => void
  /**
  /**
   * M4: persist a per-step checkpoint (`checkpoints/<runId>.json`) so a run can
   * be resumed — or rolled back to its last known-good step — after a crash or
   * a service-worker restart. Default true; pass false for cheap throwaway runs.
   */
  checkpoints?: boolean
  /**
   * M4: correlates this run with the debug session that spawned it, so every
   * checkpoint, takeover stat and run row of one session can be joined.
   */
  sessionId?: string
  /**
   * M4: resume a previous run instead of starting from the trigger. The run's
   * checkpoints decide where: execution starts at the node AFTER the last step
   * that settled cleanly, with that step's variables.
   *
   * This is the fix for non-idempotent flows — re-driving a login that already
   * happened can only fail, so a retry must skip what already landed.
   * Unresumable (no checkpoints, node gone) falls back to a normal start.
   */
  resumeFrom?: string
  /**
   * Entry label for the unified {@link ExecutionTrace}. Regular runs classify
   * as `VERIFY`; debug sessions / replay runners override this.
   */
  traceEntry?: TraceEntry
  /**
   * Reuse a run the caller already started instead of opening a second one.
   *
   * The scheduled-task runner already tracks the task as a run; without this,
   * every workflow-kind task produced TWO run records — the task wrapper
   * (carrying only its two "starting" lines) and this engine's own run (carrying
   * the real steps). The two were persisted back-to-back, so the read-modify-
   * write on the shared run log could drop one of them and the surviving card
   * could be the empty wrapper — a task that looks like it never ran.
   *
   * With a reused run the engine records its steps onto that run and the caller
   * keeps ownership of finishing it; the run's `workflowId` is back-filled so
   * the editor's run logs still find it.
   */
  reuseRun?: RunningTask
  /**
   * Extra abort signal, OR-ed with the run's own cancellation. A caller that
   * must not wait for a run — the pre-save trial replay with its time budget —
   * aborts this and the run stops where the panel's Cancel button stops it.
   * The run keeps honoring `tasks.cancel` regardless.
   */
  signal?: AbortSignal
  /**
   * The manual run gate's findings (`lib/workflow/validation`'s
   * `validateWorkflowForRun`), recorded ON THE RUN instead of refusing it.
   *
   * Only the user-initiated path passes this: alarm / context-menu / shortcut
   * triggers reach a graph that is already known-good, and `executeWorkflow`
   * itself must stay permissive. The findings are written to the run log — the
   * node-scoped `error` ones also stop the engine at that node, which is what
   * makes them worth reporting rather than swallowing: a step with no locator
   * would otherwise burn its readiness timeout and blame the page.
   */
  preflight?: WorkflowRunIssue[]
}

export interface ExecuteWorkflowResult {
  runId: string
  outcome: 'ok' | 'cancelled' | 'failed'
  summary?: string
  error?: string
  /** Final variable store (goal-check evidence for the debug session). */
  variables?: Record<string, unknown>
  /** Run step tail (goal-check evidence for the debug session). */
  steps?: { kind: string; nodeId?: string; text: string }[]
  /**
   * M4: the step index this run resumed FROM, when `resumeFrom` pointed at a
   * resumable run. Absent for a normal (or a non-resumable) start.
   */
  resumedFrom?: number
  /**
   * Unified execution evidence (spec §5.1), aggregated in real time from the
   * engine callbacks. Optional for legacy callers / records.
   */
  trace?: import('../../lib/workflow/repair/types').ExecutionTrace
  /**
   * Nodes that resolved their element only by degrading down the locator ladder
   * (see `lib/workflow/self-heal`). The caller writes the winners back so the
   * next replay does not have to guess again.
   */
  degradations?: import('../../lib/workflow/self-heal').NodeDegradation[]
  /**
   * Soft postconditions that did not hold (see the engine's hard/soft split):
   * the steps ran, but the run cannot be called verified. A caller marks the
   * workflow `unverified` from this — it is never a failure on its own.
   */
  conditionWarnings?: string[]
  /** Conditions the engine observed at the step that declared them (see `engine.NodeConditionEvidence`). */
  nodeConditions?: import('./engine').NodeConditionEvidence[]
  /**
   * Nodes that actually ran, in order (the engine's own list). A caller that
   * measures coverage — "did the trial reach the end?" — reads this instead of
   * counting trace nodes, which include skipped and cancelled ones.
   */
  completedNodeIds?: string[]
  /**
   * Set when the run stopped at a {@link ExecuteWorkflowOptions.stopBefore}
   * cutoff instead of running out of graph: the steps before it settled, the
   * cutoff step never started.
   */
  stoppedBefore?: string
  /**
   * The page as it stood before the first step, for the goal's change-conditions
   * (`elementAppeared` / `countIncreased` / ...). Only the run itself can hand
   * this over — the moment is gone by verification time.
   */
  goalBaseline?: ConditionBaseline
}

/**
 * Run `workflow` as a tracked task, mapping engine steps onto the run's log.
 * A thrown engine error (e.g. a cancellation escaping the engine) is treated as
 * a `'cancelled'` abort so the board never shows a crashed run as `'ok'`.
 *
 * When `opts.reuseRun` is given the caller's run is used as-is: the engine's
 * steps land on it and this function does NOT finish it (the caller does), so
 * a scheduled workflow task is ONE run-log entry rather than two.
 */
/** Gap between the two rect samples that decide a `stable` readiness wait. */
const STABLE_SAMPLE_INTERVAL_MS = 120

/**
 * The REAL readiness probe for generated-strict runs, over the driver.
 *
 * Every poll is a FRESH observation (the readiness engine re-invokes this per
 * poll — a cached answer would be the stale-observation bug): element states
 * go through kernel ops on the automation tab, `navigation-settled` reads the
 * tab's load status, and `value-committed` reads the live control value.
 * Probe failures read as "not satisfied" — the wait window decides, the poll
 * never throws the wait away.
 */
export function createDriverReadinessProbe(
  signal: AbortSignal,
  scope?: ScopeWindow,
): ReadinessProbe {
  /**
   * The Target a readiness wait observes: the SAME chain the node will click
   * with. The executors put the block's flat selector first and its rich specs
   * behind it (`targetFrom`), so a wait that probed the semantic identity INSTEAD
   * of the selector could go green on one element while the action hit another —
   * or never go green at all after harmless DOM drift.
   *
   * `nodeTarget` IS that chain, so it leads. Rebuilding it from `nodeSelector`
   * alone was the narrower view the comment above warns about: a node recorded
   * with a text or role locator has an empty `selector`, and its readiness wait
   * then had nothing to probe and timed out a step the action could perform.
   */
  const targetFor = (
    requirement: import('../../lib/workflow/readiness').ReadinessRequirement,
    nodeSelector: string,
    nodeTarget?: Target,
  ): Target | undefined => {
    const specs: TargetSpec[] = []
    const push = (spec: TargetSpec | undefined): void => {
      if (!spec || !spec.value.trim()) return
      if (!specs.some((s) => s.how === spec.how && s.value === spec.value)) specs.push(spec)
    }
    if (nodeTarget) {
      push(nodeTarget.primary)
      for (const spec of nodeTarget.fallbacks) push(spec)
    }
    const flat = nodeSelector.trim()
    if (flat) push({ how: 'css', value: flat })
    for (const spec of requirement.target ? targetSpecsFromSemantic(requirement.target) : []) {
      push(spec)
    }
    const [primary, ...fallbacks] = specs
    return primary ? { primary, fallbacks } : undefined
  }
  // The wait's own signal is ignored on purpose: the driver calls keep the
  // run-level signal this probe was built with.
  //
  // The element triple — present ∧ visible ∧ enabled — is ONE question ("can
  // this node act on its target now?") asked three times. `readiness_probe`
  // answers all of it from a single observation; `round` batches a whole poll
  // round's triple into one injection per distinct target.
  const BATCHABLE = new Set(['present', 'visible', 'enabled'])
  type ProbeFacts =
    | {
        count?: number
        state?: string
        visible?: boolean
        enabled?: boolean
        fileInput?: boolean
        animating?: boolean
      }
    | undefined
  /** Map one `readiness_probe` observation onto the requirement it answers. */
  const mapFacts = (
    requirement: import('../../lib/workflow/readiness').ReadinessRequirement,
    data: ProbeFacts,
  ): ReadinessCheckResult => {
    const count = typeof data?.count === 'number' ? data.count : 0
    if (requirement.state === 'present') {
      return count > 0 ? { satisfied: true } : { satisfied: false, detail: '元素尚未出现' }
    }
    if (!data?.state || data.state === 'missing') {
      return { satisfied: false, detail: '元素尚未出现' }
    }
    // `state: 'ready'` is visible ∧ enabled ∧ unoccluded — using it for a
    // `visible` wait made an occluded-but-rendered element (a sticky header
    // over a button, extremely common) time out a wait that had nothing to
    // do with occlusion. Read the fact that was actually asked for.
    const wanted = requirement.state === 'enabled' ? data.enabled : data.visible
    // The driver-skip verdict: `ready` already covers occlusion, and
    // `animating: false` says no running animation on the element's own chain
    // is still moving its rect. Both hold → the driver's pre-action sampling
    // would re-observe the same facts with 1–2 more injections.
    const fullyReady = data.state === 'ready' && data.animating !== true
    if (wanted === true) return { satisfied: true, fullyReady }
    if (wanted === undefined) return { satisfied: data.state === 'ready', fullyReady }
    // A click aimed at a file input waits on a condition that will never
    // hold: pages hide `input[type=file]` behind a styled drop zone on
    // purpose, and the kernel cannot see a future where it renders. Round 51
    // burned its whole 180 s window and six repair attempts on exactly that
    // wait. Say so at once, and say what the step should have been.
    if (requirement.state === 'visible' && data.fileInput === true) {
      return {
        satisfied: false,
        hopeless: true,
        detail:
          '点击目标是一个隐藏的 input[type=file]（文件选择控件），它永远不会变为可见，等待它没有意义。' +
          '该步骤应改用 Upload file（上传文件）块，把文件直接注入这个 input，而不是点击它。',
      }
    }
    return {
      satisfied: false,
      detail: requirement.state === 'enabled' ? '元素暂不可用' : '元素尚未可见',
    }
  }
  const probe: ReadinessProbe = async (requirement, nodeSelector, _signal, nodeTarget) => {
    if (BATCHABLE.has(requirement.state)) {
      const target = targetFor(requirement, nodeSelector, nodeTarget)
      if (!target) return { satisfied: false, detail: '没有可探测的定位' }
      const result = await execOnActiveTab(
        { action: 'readiness_probe', target },
        signal,
        undefined,
        scope,
      ).catch(() => undefined)
      return mapFacts(requirement, result?.data as ProbeFacts)
    }
    switch (requirement.state) {
      case 'navigation-settled': {
        // The tab the automation is bound to must have finished loading.
        try {
          const tab = await resolveAutomationTab(undefined, scope)
          if (!tab) return { satisfied: false, detail: '没有可探测的标签页' }
          const settled = await new Promise<boolean>((resolve) => {
            try {
              void chrome.tabs.get(tab.id ?? 0, (t) => {
                void resolve(!!t && t.status === 'complete')
              })
            } catch {
              resolve(false)
            }
          })
          return settled ? { satisfied: true } : { satisfied: false, detail: '页面尚未加载完成' }
        } catch {
          return { satisfied: false, detail: '标签页状态不可读' }
        }
      }
      case 'value-committed': {
        const target = targetFor(requirement, nodeSelector, nodeTarget)
        if (!target) return { satisfied: false, detail: '没有可探测的定位' }
        const result = await execOnActiveTab(
          { action: 'get_value', target },
          signal,
          undefined,
          scope,
        ).catch(() => undefined)
        // The kernel reads a checkbox as a boolean and a multi-select as an
        // array. Reading only `string` made those controls un-verifiable — a
        // gate that always reports "cannot read" fails a step that flipped the
        // box correctly, so normalize to the form the expectation was written in.
        const raw = result?.data
        const value =
          typeof raw === 'string'
            ? raw
            : typeof raw === 'boolean' || typeof raw === 'number'
              ? String(raw)
              : Array.isArray(raw)
                ? raw.map((item) => String(item)).join(',')
                : undefined
        if (value === undefined) {
          return { satisfied: false, detail: '无法读取控件值' }
        }
        const expected = requirement.value ?? ''
        return valueCommittedMatches(expected, value)
          ? { satisfied: true }
          : {
              satisfied: false,
              detail: `控件值尚未提交（期望 "${expected}"，实际 "${value}"）`,
            }
      }
      case 'stable': {
        // "Not still animating" is observable: the kernel samples one rect, and
        // two consecutive identical samples mean the layout has quiesced (the
        // same trick the driver's actionability pre-check uses).
        const target = targetFor(requirement, nodeSelector, nodeTarget)
        if (!target) return { satisfied: false, detail: '没有可探测的定位' }
        const sample = async (): Promise<string | undefined> => {
          const result = await execOnActiveTab(
            { action: 'actionability', target },
            signal,
            undefined,
            scope,
          ).catch(() => undefined)
          const data = result?.data as
            { state?: string; rect?: { x: number; y: number; w: number; h: number } } | undefined
          if (!data || data.state === 'missing' || !data.rect) return undefined
          const { x, y, w, h } = data.rect
          return `${x}|${y}|${w}|${h}`
        }
        const first = await sample()
        if (first === undefined) return { satisfied: false, detail: '元素尚未出现' }
        await new Promise<void>((resolve) => setTimeout(resolve, STABLE_SAMPLE_INTERVAL_MS))
        if (signal.aborted) return { satisfied: false, detail: '探测已取消' }
        const second = await sample()
        if (second === undefined) return { satisfied: false, detail: '元素尚未出现' }
        return second === first
          ? { satisfied: true }
          : { satisfied: false, detail: '元素仍在移动或重绘' }
      }
      default:
        // `data-ready`: no page-level signal exists for "the application's own
        // data has arrived". Fail OPEN and say so — a wait we cannot observe
        // must not be able to fail a step that would otherwise have worked.
        return { satisfied: true, detail: '数据就绪无法观测，已跳过' }
    }
  }
  // One injection per distinct target for the element triple; anything else
  // falls through to the single-probe path. Requirements keep their input
  // order in the returned array.
  probe.round = async (requirements, nodeSelector, _signal, nodeTarget) => {
    const results: (ReadinessCheckResult | undefined)[] = requirements.map(() => undefined)
    const groups = new Map<string, { target: Target; indexes: number[] }>()
    requirements.forEach((requirement, index) => {
      if (!BATCHABLE.has(requirement.state)) return
      const target = targetFor(requirement, nodeSelector, nodeTarget)
      if (!target) {
        results[index] = { satisfied: false, detail: '没有可探测的定位' }
        return
      }
      const key = JSON.stringify(target)
      const group = groups.get(key)
      if (group) group.indexes.push(index)
      else groups.set(key, { target, indexes: [index] })
    })
    for (const { target, indexes } of groups.values()) {
      const result = await execOnActiveTab(
        { action: 'readiness_probe', target },
        signal,
        undefined,
        scope,
      ).catch(() => undefined)
      const data = result?.data as ProbeFacts
      for (const index of indexes) {
        const requirement = requirements[index]
        if (requirement) results[index] = mapFacts(requirement, data)
      }
    }
    for (let i = 0; i < requirements.length; i += 1) {
      if (results[i]) continue
      const requirement = requirements[i]
      if (!requirement) continue
      results[i] = await probe(requirement, nodeSelector, _signal, nodeTarget)
    }
    return results.map((r) => r ?? { satisfied: false, detail: '探测未返回结果' })
  }
  return probe
}

export async function executeWorkflow(
  workflow: Workflow,
  opts: ExecuteWorkflowOptions,
): Promise<ExecuteWorkflowResult> {
  const ownsRun = opts.reuseRun === undefined
  const run =
    opts.reuseRun ??
    startRun({
      label: workflow.name,
      source: opts.source,
      taskId: opts.taskId,
      workflowId: workflow.id,
      feishuChatId: opts.feishuChatId,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.testing ? { testing: true } : {}),
    })
  const runId = run.runId
  // The signal this run obeys: its own cancellation controller (the panel's
  // Cancel button) AND whatever the caller supplied — a bounded trial replay
  // stops the run through that one, at the same seams a cancel does.
  const runSignal = opts.signal
    ? AbortSignal.any([run.controller.signal, opts.signal])
    : run.controller.signal
  // Breakpoint session (Testing mode only). The paused run still needs the
  // worker alive to observe the resume command, hence the keepalive retain;
  // both are settled in the outer finally.
  const debugSession = opts.testing
    ? createDebugSession({
        signal: runSignal,
        onPause: (pause) => {
          const label = nodeLabel(workflow, pause.nodeId)
          updateRunDebug(runId, { nodeId: pause.nodeId, label, at: pause.at })
          recordSnapshot(runId, pause.nodeId, pause.variables)
          addStep(runId, 'status', `已暂停在「${label}」/ Paused at "${label}"`, {
            nodeId: pause.nodeId,
            label,
          })
        },
        onResume: () => {
          updateRunDebug(runId, null)
          addStep(runId, 'info', '已继续运行 / Resumed')
        },
        onStop: (reason) => {
          updateRunDebug(runId, null)
          addStep(
            runId,
            'status',
            reason === 'timeout'
              ? '暂停超时（8 分钟），运行已取消 / Pause expired after 8 minutes; run cancelled'
              : '调试已停止 / Debugging stopped',
          )
          if (!run.controller.signal.aborted) run.controller.abort()
        },
      })
    : undefined
  lastRunByWorkflow.set(workflow.id, runId)
  // The reused run was opened by the task runner, which knows the task but not
  // the workflow: back-fill the id so the editor's run logs still match it.
  if (!ownsRun) setRunWorkflow(runId, workflow.id)
  // M4: register the run in the persisted-checkpoint index so the pruner can
  // retire the oldest runs once enough of them have accumulated.
  const wantCheckpoints = opts.checkpoints !== false
  if (wantCheckpoints) void indexPersistedRun(runId)
  // Hoisted so the outer catch (engine error / cancellation) can still build a
  // trace against the seeded variable bag.
  let variables: Record<string, unknown> = {}
  // Hoisted: the catch path below reports it too (see `resumedFrom`).
  let resumedFrom: number | undefined
  // Unified trace (spec §5.1): every engine step / checkpoint is fed here in
  // real time, independently of the tail-capped steps returned by the engine.
  const traceCollector = new TraceCollector({
    workflowId: workflow.id,
    runId,
    entry: opts.traceEntry ?? 'VERIFY',
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
  })

  try {
    if (debugSession) {
      debugSessions.set(runId, debugSession)
      retain()
    }
    // Validate the panel scope once for the whole run; every block then reads
    // the same ScopeWindow (no per-block window lookups).
    const scope =
      opts.scopeWindowId === undefined
        ? undefined
        : await normalScopeFromWindowId(opts.scopeWindowId)
    // Force-enable a short element wait on interaction blocks for EVERY run —
    // the cheapest fix for "element not found" caused by a slow render, which
    // otherwise costs a whole AI takeover. A workflow opts out with
    // `settings.defaultWaitMs = 0`; a block that already set its own wait keeps
    // it (applyDefaultWaits never overrides a user value).
    const effective = applyDefaultWaits(
      workflow,
      workflow.settings?.defaultWaitMs ?? DEFAULT_WAIT_MS,
    )
    // M4 resume: continue a previous run after its last clean step instead of
    // re-driving the whole graph. A login workflow re-run from its trigger hits
    // a login form that no longer exists; resuming skips what already landed.
    let startAt = opts.startAt
    // The scope a run starts with. Declared inputs (the trigger's `parameters`)
    // are seeded as DEFAULTS under whatever the caller supplied, so a trigger
    // payload wins over them. Without this a generated workflow's `{{keyword}}`
    // references — which is how it records business data instead of freezing it
    // — would resolve to nothing and drive the page with empty values.
    //
    // Values saved from the workflow's parameter panel sit between the two: they
    // are this workflow's own answers, so they beat the declared defaults, but a
    // caller payload (trigger query, Feishu argument) is more specific and wins.
    const presetInputs = presetInputScope(
      parameterPromptInputsOf(effective.drawflow.nodes),
      effective.parameterValues,
    )
    variables = seedFromTrigger(effective.trigger, { ...presetInputs, ...(opts.variables ?? {}) })
    // Automa registers workflow.dataColumns in the engine before the first block
    // runs; the same here so a column defined in the Data table panel exists in
    // `variables.dataTable` even when nothing has written to it yet.
    seedDataColumnsIntoBag(variables, effective.dataColumns)
    // Generated-graph page hint: before the run starts, check whether the tab
    // it will drive is even the same origin as the page the graph was
    // generated on — the cheapest possible explanation for "first step says
    // element not found". Only fires for a manual trigger on an UNANCHORED
    // graph (no new-tab before the first element action), so a graph that
    // opens its own page is never bothered with it. Informational: the run
    // proceeds, because acting on a similar page may be exactly what the
    // user intends.
    const generationOriginUrl = effective.settings?.generationOriginUrl
    if (
      (effective.trigger?.type ?? 'manual') === 'manual' &&
      typeof generationOriginUrl === 'string' &&
      generationOriginUrl.trim() !== '' &&
      unanchoredElementStart(effective)
    ) {
      const tab = await resolveAutomationTab(undefined, scope).catch(() => undefined)
      const originOf = (url: string): string | null => {
        try {
          return new URL(url).origin
        } catch {
          return null
        }
      }
      const currentOrigin = typeof tab?.url === 'string' ? originOf(tab.url) : null
      const generatedOrigin = originOf(generationOriginUrl)
      if (currentOrigin && generatedOrigin && currentOrigin !== generatedOrigin) {
        addStep(
          runId,
          'status',
          `提示：当前页面（${currentOrigin}）与生成该工作流的页面（${generatedOrigin}）不同源，` +
            '元素定位很可能失效。若运行失败，请先打开生成时的页面再运行。',
        )
      }
    }
    if (opts.resumeFrom) {
      const inMemory = checkpointStore.load(opts.resumeFrom)
      const checkpoints =
        inMemory.length > 0 ? inMemory : await readPersistedCheckpoints(opts.resumeFrom)
      const point = resumePointOf(effective, checkpoints)
      if (point?.kind === 'side-effect-unknown') {
        // SIDE_EFFECT_UNKNOWN (spec §14): the unsafe action fired but its
        // outcome was never observed. A replay could double-submit; only a
        // human can confirm what happened. Fail the resume attempt with the
        // structured code the classifier maps to safety.
        const text = `SIDE_EFFECT_UNKNOWN: 节点 ${point.nodeId} 的不可逆动作已触发但结果未知（中断在恢复前）。请人工确认页面状态后重新运行；本次拒绝自动重放。`
        addStep(runId, 'error', text)
        const traceEarly = traceCollector.build('failed', variables ?? {}, traceFailureFrom(text))
        if (ownsRun)
          finishRun(runId, {
            outcome: 'failed',
            summary: '副作用结果未知，拒绝自动重放',
            error: text,
          })
        return {
          runId,
          outcome: 'failed',
          summary: '副作用结果未知，拒绝自动重放',
          error: text,
          trace: traceEarly,
        }
      }
      if (point?.kind === 'fingerprint-mismatch') {
        // Resume guard (spec §14): the recorded state describes a DIFFERENT
        // graph — replaying it onto the current one is undefined behavior.
        const text = `RESUME_GUARD: 检查点属于修改前的工作流（图指纹不一致），无法恢复；本次从头运行。`
        addStep(runId, 'status', text)
      } else if (point?.kind === 'ok') {
        startAt = point.nodeId
        // Layered over the SEEDED bag, not over `opts.variables`: resuming must
        // not drop the declared-input defaults the rest of the graph reads.
        variables = { ...(variables ?? {}), ...point.variables }
        resumedFrom = point.fromStepIndex
        addStep(
          runId,
          'status',
          `从第 ${point.fromStepIndex + 1} 步之后恢复运行（已跳过的步骤不再重复执行）`,
        )
      } else {
        addStep(runId, 'status', '没有可恢复的检查点，本次从头运行')
      }
    }
    // Reliability findings on every launch path (manual / scheduled / debug
    // verify / resume — they all come through here, spec §9). These are
    // NON-BLOCKING: findings are written to the run log as warnings, then the
    // workflow still runs. Saving and running must never be blocked; if the
    // graph genuinely fails, the execution surfaces the real error and AI
    // debug can repair it.
    if (isGeneratedStrict(effective)) {
      const report = validateGeneratedWorkflow(effective)
      if (!report.ok) {
        const lines = report.errors
          .slice(0, 6)
          .map((i) => `- [${i.code}] ${i.message}`)
          .join('\n')
        addStep(
          runId,
          'status',
          `可靠性校验发现以下待确认问题（不阻止运行，如运行失败可用 AI 调试修复）：\n${lines}`,
        )
      }
    }
    // The manual run gate's findings, RECORDED rather than thrown: the user
    // reads them on the run log beside the steps that did run, and the engine
    // stops at the first node that cannot work. `throw`ing here used to mean no
    // run, no log, and a toast of prose pointing at no node the canvas could
    // scroll to (see specs/2026-10-06-run-preflight-log-design.md).
    const preflight = opts.preflight ?? []
    const preflightErrors = preflight.filter((issue) => issue.severity === 'error')
    const preflightWarnings = preflight.filter((issue) => issue.severity === 'warning')
    // One row per blameable node: the run log groups by node and the editor can
    // jump to the node the row names. Findings with no node to blame (a missing
    // trigger, a dangling edge) share one row, because nothing can be scrolled
    // to for them.
    const nodeBlockers: { nodeId: string; issue: WorkflowRunIssue }[] = []
    const graphBlockers: WorkflowRunIssue[] = []
    for (const issue of preflightErrors) {
      if (issue.nodeId) nodeBlockers.push({ nodeId: issue.nodeId, issue })
      else graphBlockers.push(issue)
    }
    if (graphBlockers.length > 0) {
      addStep(
        runId,
        'error',
        `工作流级问题 ${graphBlockers.length} 处（没有对应的算子可定位）：\n` +
          graphBlockers.map((issue) => issue.message).join('\n'),
      )
    }
    if (nodeBlockers.length > 0) {
      addStep(
        runId,
        'error',
        `运行前检查：${nodeBlockers.length} 个算子缺少必填参数，无法执行。` +
          '运行已照常启动，并会在第一个这样的算子前停止（不触碰页面）。',
      )
      // The row keeps the node id so the editor can mark it red and scroll to
      // it; the text still names the node, because a persisted log is read by
      // someone who has no graph in front of them.
      for (const blocker of nodeBlockers.slice(0, 20)) {
        addStep(runId, 'error', formatRunIssue(blocker.issue), {
          nodeId: blocker.nodeId,
          label: blocker.issue.nodeName,
        })
      }
      if (nodeBlockers.length > 20) {
        addStep(runId, 'error', `……另有 ${nodeBlockers.length - 20} 个算子同样缺参`)
      }
    }
    if (preflightWarnings.length > 0) {
      addStep(
        runId,
        'status',
        `运行前检查：${preflightWarnings.length} 条提示（不阻止运行）：\n` +
          preflightWarnings
            .slice(0, 20)
            .map((issue) => `- ${formatRunIssue(issue)}`)
            .join('\n') +
          (preflightWarnings.length > 20 ? `\n- …另有 ${preflightWarnings.length - 20} 条` : ''),
      )
    }
    // nodeId → what the engine reports when it stops in front of that node. The
    // engine emits it UNDER that node's own log header, so unlike the rows
    // above it must not repeat the node's name.
    const preflightBlockers: Record<string, string> = {}
    for (const blocker of nodeBlockers) {
      const seen = preflightBlockers[blocker.nodeId]
      preflightBlockers[blocker.nodeId] = seen
        ? `${seen}\n${blocker.issue.message}`
        : blocker.issue.message
    }
    // --- Trace node state machine ----------------------------------------
    // The engine reports 'tool' (node entered), 'info' (retrying),
    // 'result'/'error' (settled via a block emit) and 'checkpoint' (durable
    // settle). We reduce those into per-node NodeExecutionTrace records.
    const traceNodeById = new Map(effective.drawflow.nodes.map((n) => [n.id, n]))
    let traceActiveNodeId: string | undefined
    /** Best-effort clone of the variable bag when a node started. */
    let traceBefore: Record<string, unknown> = {}
    const cloneVars = (): Record<string, unknown> => {
      try {
        return JSON.parse(JSON.stringify(variables ?? {})) as Record<string, unknown>
      } catch {
        return {}
      }
    }
    /** Blocks that settle WITHOUT a checkpoint / result emit. */
    const TRACE_SILENT_BLOCKS = new Set([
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
      'loop-data',
      'repeat-task',
      'while-loop',
      'loop-elements',
      'execute-workflow',
    ])
    const closeTraceNode = (
      nodeId: string,
      status: 'ok' | 'failed' | 'cancelled' | 'skipped',
      failure?: import('../../lib/workflow/repair/types').TraceFailure,
    ): void => {
      const node = traceNodeById.get(nodeId)
      if (!node) {
        traceActiveNodeId = undefined
        return
      }
      traceCollector.finishNode(node, status, traceBefore, variables ?? {}, failure)
      if (traceActiveNodeId === nodeId) traceActiveNodeId = undefined
    }
    // Captured once: the hook outlives this object and must keep the token the
    // run was STARTED with, even if the caller mutates its options later.
    const promptToken = opts.promptToken
    // "Run this block only" is a deliberate partial run; say so in the log so
    // a stored log is not mistaken for a whole-workflow replay.
    if (opts.onlyNode) {
      addStep(runId, 'status', '仅运行当前节点（运行测试）：不执行后续节点，也不校验工作流目标。')
    }
    const result = await runWorkflow(effective, {
      startAt,
      ...(opts.onlyNode ? { onlyNode: true } : {}),
      variables,
      signal: runSignal,
      ...(opts.stopBefore ? { stopBefore: opts.stopBefore } : {}),
      ...(scope ? { scope } : {}),
      ...(opts.aiTakeover ? { aiTakeover: opts.aiTakeover } : {}),
      // A human is present exactly when the panel/editor launched this run — the
      // same run that owns a prompt token. `save-local` asks for a location then
      // instead of silently writing the extension's own folder.
      ...(promptToken ? { interactive: true } : {}),
      // Interactive `parameter-prompt`: only a run someone is watching asks.
      ...(promptToken
        ? {
            requestInput: (prompt: RunInputPrompt) =>
              requestRunInput(
                {
                  ...prompt,
                  promptToken,
                  runId,
                  workflowId: workflow.id,
                  workflowName: workflow.name,
                },
                runSignal,
              ),
          }
        : {}),
      ...(Object.keys(presetInputs).length > 0 ? { presetInputs } : {}),
      ...(Object.keys(preflightBlockers).length > 0 ? { preflightBlockers } : {}),
      // Generated-strict readiness: the real probe reads live page state per
      // poll (element presence/visibility, committed values, tab settle).
      readinessProbe: createDriverReadinessProbe(runSignal, scope),
      // Generated-strict pre/postconditions and (after the run) goal
      // verification run through the same driver-backed page probe.
      evaluateCondition: (condition, baseline) =>
        evaluateConditionWithProbe(
          condition,
          variables,
          createDriverConditionProbe(runSignal, scope),
          baseline,
        ),
      captureConditionBaseline: (conditions) =>
        captureConditionBaseline(conditions, createDriverConditionProbe(runSignal, scope)),
      captureGoalBaseline: (conditions) =>
        captureGoalBaseline(conditions, createDriverConditionProbe(runSignal, scope)),
      loopElementCounter: (selector, signal) => countElements(selector, signal, scope),
      // Each iteration of a `loop-elements` body needs its own element; the
      // body references it as `{{loopElementSelector}}`.
      loopElementSelector: (selector, index, signal) =>
        elementSelectorAt(selector, index, signal, scope),
      loopProgress: loopProgressStore,
      // JS conditions run in the page: the service worker CSP forbids eval.
      evaluateExpression: async (code, vars) => {
        const result = await execJsOnActiveTab(
          `return (${code});`,
          { vars },
          runSignal,
          undefined,
          scope,
        )
        return result.ok ? result.data : undefined
      },
      onSnapshot: opts.debug
        ? (nodeId, _blockId, variables) => {
            recordSnapshot(runId, nodeId, variables)
          }
        : undefined,
      // M4 checkpoints: one entry per settled node, persisted to
      // `checkpoints/<runId>.json`. The engine only reports the step; the run
      // id and the durable write live here so the engine stays chrome-free.
      onCheckpoint: ({
        stepIndex,
        nodeId,
        status,
        variables: checkpointVars,
        snapshotAvailable,
        phase,
      }) => {
        if (wantCheckpoints) {
          recordCheckpoint(checkpointStore, {
            runId,
            workflowId: workflow.id,
            stepIndex,
            nodeId,
            status,
            variables: checkpointVars,
            // Bind the resume guard + the snapshot-availability signal to this
            // point; a point with snapshotAvailable=false is never resumed.
            ...(snapshotAvailable === false ? { snapshotAvailable: false } : {}),
            // Resume guard (spec §14): the recorded state is bound to THIS
            // graph; a resume onto a different fingerprint is refused.
            workflowFingerprint: workflowFingerprintOf(effective),
            at: Date.now(),
            ...(phase ? { phase } : {}),
          })
        }
        // Trace: intermediate side-effect phases are recorded as events, but
        // only the node-settled entry (phase undefined) closes the attempt.
        traceCollector.recordCheckpoint(
          stepIndex,
          nodeId,
          status,
          checkpointVars,
          snapshotAvailable,
          ...(phase !== undefined ? [phase] : []),
        )
        if (phase === undefined && nodeId && traceActiveNodeId === nodeId) {
          closeTraceNode(nodeId, status === 'ok' ? 'ok' : status)
        }
      },
      onSubWorkflow: (phase, subWorkflowId) => {
        // Keep ONE trace spanning the parent→child nesting (P3, spec §15
        // Phase 8). Node executions inside the child carry workflowPathIndex.
        if (phase === 'enter') traceCollector.enterSubWorkflow(subWorkflowId)
        else traceCollector.exitSubWorkflow()
      },
      onStep: (kind, nodeId, text) => {
        // Trace state machine (see helpers above).
        traceCollector.recordStep(kind, nodeId || undefined, text)
        if (kind === 'tool') {
          // A new node entered: resolve the previous attempt.
          if (traceActiveNodeId && traceActiveNodeId !== nodeId) {
            const prior = traceNodeById.get(traceActiveNodeId)
            const priorBlock =
              typeof prior?.data?.['blockId'] === 'string'
                ? (prior.data['blockId'] as string)
                : (prior?.label ?? '')
            if (prior && TRACE_SILENT_BLOCKS.has(priorBlock)) {
              closeTraceNode(prior.id, 'ok')
            } else if (prior?.data?.['disableBlock'] === true) {
              closeTraceNode(prior.id, 'skipped')
            } else if (prior) {
              closeTraceNode(
                prior.id,
                'failed',
                traceFailureFrom('node interrupted by next step', prior.id),
              )
            }
          }
          const entered = traceNodeById.get(nodeId)
          if (entered) {
            traceActiveNodeId = nodeId
            traceBefore = cloneVars()
            traceCollector.startNode(entered, variables ?? {})
          }
          // Per-block header: resolved block name, not the raw node id.
          addStep(runId, 'tool', nodeLabel(workflow, nodeId), {
            nodeId,
            label: nodeLabel(workflow, nodeId),
          })
        } else if (kind === 'info' && traceActiveNodeId === nodeId && /retrying/i.test(text)) {
          // Engine retry: close the failed attempt, then start attempt N+1.
          closeTraceNode(nodeId, 'failed', traceFailureFrom(text, nodeId))
          const retried = traceNodeById.get(nodeId)
          if (retried) {
            traceBefore = cloneVars()
            traceCollector.startNode(retried, variables ?? {})
            traceActiveNodeId = nodeId
          }
          addStep(runId, kind, text, { nodeId, label: nodeLabel(workflow, nodeId) })
        } else {
          if (kind === 'error' && traceActiveNodeId === nodeId && text.startsWith('AI 接管失败')) {
            // Takeover failure settles the node; run completion follows.
            closeTraceNode(nodeId, 'failed', traceFailureFrom(text, nodeId))
          }
          addStep(runId, kind, text, { nodeId, label: nodeLabel(workflow, nodeId) })
        }
        // Surface to the caller (e.g. Feishu streaming) alongside the run log.
        opts.onStep?.(kind, nodeId, text)
      },
      ...(debugSession ? { onBeforeNode: debugSession.hook } : {}),
    })
    // L3 gate (spec §8.4): a strict run that "succeeded" must still prove the
    // GOAL. Deterministic conditions decide; the terminal-state path marks
    // alreadySatisfied; the LLM can never forge success. Failure rewrites the
    // outcome — execution success is not goal success.
    let goalNote: string | undefined
    let outcome: ExecuteWorkflowResult['outcome'] = runSignal.aborted ? 'cancelled' : result.outcome
    // A run that stopped at a trial cutoff never reached the goal by design:
    // gating it would call a safe partial trial a failure. The same holds for a
    // single-node test: one step cannot satisfy a whole-workflow goal.
    if (outcome === 'ok' && !result.stoppedBefore && !opts.onlyNode) {
      const goal = goalSpecOf(effective)
      if (goal) {
        const verification = await verifyGoalSpec(
          goal,
          {
            variables: result.variables ?? variables ?? {},
            probe: createDriverConditionProbe(runSignal, scope),
            // 「the list grew」/「the dialog vanished」 are judgeable only against
            // the page from before step 1, and the run is the only thing that
            // still has it. Without this the gate reads 缺少步骤前的…观测 for a row
            // the certification layer evaluates as true — the same goal, two
            // answers, and this gate is the one that fails the run.
            ...(result.goalBaseline ? { baseline: result.goalBaseline } : {}),
          },
          undefined,
          { settleMs: DEFAULT_GOAL_VERIFY_SETTLE_MS, signal: runSignal },
        )
        goalNote = verification.note
        addStep(runId, 'status', goalNote)
        if (!verification.achieved) {
          outcome = 'failed'
        }
      }
    }
    const summary = goalNote && outcome === 'failed' ? goalNote : result.summary
    // For a failed run, prefer the dedicated error field; fall back to summary
    // so legacy failures still show something in the history error block.
    const error = outcome === 'failed' ? (result.error ?? summary) : undefined
    // Finalize the trace: close any still-open attempt (trigger nodes, loop
    // bodies and blocks whose settle has no checkpoint) and build.
    if (traceActiveNodeId) {
      closeTraceNode(
        traceActiveNodeId,
        outcome === 'ok' ? 'ok' : outcome === 'cancelled' ? 'cancelled' : 'failed',
        ...(outcome === 'failed'
          ? [traceFailureFrom(error ?? 'run failed', traceActiveNodeId)]
          : []),
      )
    }
    const trace = traceCollector.build(
      outcome,
      result.variables ?? variables ?? {},
      // failedNodeId is inferred by the collector from its failed record.
      ...(outcome === 'failed' ? [traceFailureFrom(error ?? 'run failed')] : []),
    )
    // A reused run is the caller's to finish — it may still add lines (e.g. a
    // notification step) after the engine settles.
    let failureCategory: string | undefined
    if (outcome === 'failed') {
      // Classify from real trace evidence for the health summary. Degrade to
      // undefined on any failure so a classification bug never breaks finish.
      try {
        failureCategory = classifyRunFailure({ workflow, trace }).category
      } catch {
        failureCategory = undefined
      }
    }
    if (ownsRun)
      finishRun(runId, { outcome, summary, error, ...(failureCategory ? { failureCategory } : {}) })
    // Retire the oldest runs' checkpoints so repeated debugging cannot fill
    // the data directory. Fire-and-forget: pruning must never hold the run.
    if (wantCheckpoints) void prunePersistedCheckpoints()
    return {
      runId,
      outcome,
      summary,
      error,
      trace,
      ...(result.variables ? { variables: result.variables } : {}),
      ...(result.steps ? { steps: result.steps } : {}),
      ...(result.degradations?.length ? { degradations: result.degradations } : {}),
      ...(result.conditionWarnings?.length ? { conditionWarnings: result.conditionWarnings } : {}),
      ...(result.nodeConditions?.length ? { nodeConditions: result.nodeConditions } : {}),
      completedNodeIds: result.completedNodeIds,
      ...(result.stoppedBefore ? { stoppedBefore: result.stoppedBefore } : {}),
      ...(result.goalBaseline ? { goalBaseline: result.goalBaseline } : {}),
      ...(resumedFrom !== undefined ? { resumedFrom } : {}),
    }
  } catch (e) {
    // A cancellation or engine error that leaked out of runWorkflow.
    const aborted = runSignal.aborted || (e instanceof DOMException && e.name === 'AbortError')
    if (aborted) {
      const trace = traceCollector.build('cancelled', variables ?? {})
      if (ownsRun) finishRun(runId, { outcome: 'cancelled' })
      return {
        runId,
        outcome: 'cancelled',
        trace,
        ...(resumedFrom !== undefined ? { resumedFrom } : {}),
      }
    }
    const text = e instanceof Error ? e.message : String(e)
    const trace = traceCollector.build('failed', variables ?? {}, traceFailureFrom(text))
    if (ownsRun) finishRun(runId, { outcome: 'failed', summary: text.split('\n')[0], error: text })
    if (wantCheckpoints) void prunePersistedCheckpoints()
    return {
      runId,
      outcome: 'failed',
      summary: text.split('\n')[0],
      error: text,
      trace,
      ...(resumedFrom !== undefined ? { resumedFrom } : {}),
    }
  } finally {
    if (debugSession) {
      debugSessions.delete(runId)
      debugSession.dispose()
      updateRunDebug(runId, null)
      release()
    }
  }
}
