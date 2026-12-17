/**
 * Editor AI operator assistant — pure vocabulary, prompt builder, reply reader
 * and the graph patch that lands the chosen operators on the canvas.
 *
 * The editor's floating `AI` chat lets the user say what the workflow should do
 * next ("我需要打开 https://www.baidu.com") and gets operators back. Following
 * the selection spec's Principle A (the model decides WHAT, the system decides
 * which implementation), the model is offered every operator this build may
 * land ({@link adviseCandidates}): the discovery shortlist and the core floor
 * carry full parameter schemas, the tail carries parameter names.
 *
 * Nothing here executes a node, reads a page or calls a model. The canvas stays
 * the single source of truth — the patch is pure and the editor owns it — which
 * is why this does not reuse the background agent loop and its session draft
 * (specs/2026-10-19-editor-operator-ai-chat-design.md §2). The side-effectful
 * request lives in `background/operator-advise-engine`.
 *
 * Everything in this module is pure (no `chrome`, no DOM, no network) so the
 * prompt/parser/patcher are unit-testable.
 *
 * @module lib/workflow/operator-advise
 */

import { capModelPayload } from '../extract'
import { stripThinkBlocks, unwrapFencedAnswer } from '../model-output'
import { BLOCK_BY_ID } from './blocks/palette'
import type { BlockCatalogEntry } from './blocks/types'
import {
  errorFallbackDrawn,
  fallbackHandleOf,
  inputHandleOf,
  normalOutputHandleOf,
  outputPortLabelsOf,
  outputPortsOf,
  type BlockPortSource,
} from './block-ports'
import { blockTakesElement, schemaRequiredArgs, missingRequirements } from './block-requirements'
import { deepEqual } from './equality'
import { isSecretKey, MASK, redactText } from './execution-evidence'
import { referenceRoot, referencesIn } from './dynamic-data'
import { isFallbackHandle, loopBackEdgeIds } from './graph-edges'
import { NODE_INSERT_GAP, placeClearOfNodes, type SuggestionGraph } from './var-suggestions'
import { blockIdOf, producedVariableNames } from './producer-completeness'
import { TRIGGER_BLOCK_ID } from './draft-types'
import { sanitizeNodeData } from './node-fix'
import {
  nodeGoalContractOf,
  withNodeAddedByAi,
  withNodeGoalContract,
  WORKFLOW_AI_NAMESPACE,
} from './node-goal-contract'
import { findWorkflowOperators } from './operator-discovery'
import { JAVASCRIPT_BLOCK_ID, operatorExecClass } from './operator-class'
import { mergeScriptOutputNames } from './script-outputs'
import { aiLandingAllowed, allOperators, generationOperators } from './operator-registry'
import { dataSchemaFromEntry } from './operator-tools'
import { PROTECTED_PARAMS } from './repair/patch-policy'
import type { WorkflowEdge, WorkflowNode } from './types'

/** How many operators one answer may hand back. */
export const OPERATOR_ADVISE_MAX_OPERATORS = 6
/** How many wiring lines the digest prints before it stops listing edges. */
const OPERATOR_DIGEST_MAX_EDGES = 80

/** How many discovery hits ride along with the core operators. */
const DISCOVERY_LIMIT = 12

/** One chunk of the model's own output, streamed while the answer is arriving.
 *  `reasoning` is chain-of-thought and `text` the answer itself — kept apart so
 *  a provider's thinking is never mistaken for the reply. */
export interface OperatorAdviseDelta {
  channel: 'text' | 'reasoning'
  delta: string
}

/**
 * How often streamed deltas are batched into one broadcast. Providers emit per
 * token; forwarding every token over `runtime.sendMessage` would flood the page
 * for no visible gain at chat speed.
 */
export const OPERATOR_ADVISE_STREAM_FLUSH_MS = 80

/** One turn of the assistant's conversation. */
export interface OperatorAdviseMessage {
  role: 'user' | 'assistant'
  content: string
}

/** One operator the model is allowed to pick, with its parameter schema. */
export interface OperatorCandidate {
  blockId: string
  /** English catalog name (model-facing text, like the operator guide). */
  name: string
  description: string
  /** Whether the prompt carries the full parameter schema. Only the discovery
   *  shortlist and the core floor do: repeating ~460 characters of JSON Schema
   *  for every operator would multiply the prompt for a tail the model rarely
   *  reaches. The rest carry their parameter names instead. */
  detailed: boolean
  /** OpenAI-shaped parameter schema — the model's view of the params. */
  schema: Record<string, unknown>
  /** Params the block cannot run without. */
  required: string[]
}

/** One operator the model asked for, with the parameters it filled in. */
export interface OperatorProposal {
  blockId: string
  data: Record<string, unknown>
  rationale: string
}

/**
 * What the assistant wants done with its proposals: added to the flow after the
 * selected step (or the end of it), wired in FRONT of the selected step, or
 * applied to that step in place. The target of `prepend`/`edit`/`replace` is
 * always the editor's own selection — the model never names a node.
 */
export type OperatorAction = 'append' | 'prepend' | 'edit' | 'replace'

/** The half of {@link OperatorAction} that changes one node in place. */
export type OperatorNodeAction = Extract<OperatorAction, 'edit' | 'replace'>

/** The half that splices a new chain into the flow. */
export type OperatorChainAction = Extract<OperatorAction, 'append' | 'prepend'>

/** Whether an answer wants a chain placed (and the target is an ANCHOR to splice
 *  next to) or a node changed in place (and the target is the step itself). */
export function isOperatorChainAction(action: OperatorAction): action is OperatorChainAction {
  return action === 'append' || action === 'prepend'
}

/** A read-back answer: what to tell the user, and what may land on the canvas. */
export interface OperatorAdviseReply {
  reply: string
  /** `append` when the model did not say otherwise. */
  action: OperatorAction
  proposals: OperatorProposal[]
  /** Ids the model asked for that it was never offered, that exceeded the cap,
   *  and ops rows the shape gate dropped (those read `ops[<index>]: <why>`). */
  rejected: string[]
  /** A multi-operation answer (insert + patch), applied atomically. Absent on a
   *  single-action answer, which the editor lands through the legacy path. */
  ops?: OperatorEditOp[]
  /** The `action` the model wrote when it named nothing this build has; the turn
   *  landed as `append`, and the editor says so. Absent when the answer was kept
   *  as written. */
  actionFallback?: string
}

/**
 * The page the assistant was allowed to look at. Read-only grounding: knowing
 * which page the parameters came from is what makes a filled-in selector
 * checkable by the user.
 */
export interface OperatorPageRef {
  url: string
  title: string
}

/** A read-only page snapshot reduced to what the assistant may use: the
 *  interactive elements (each with its stable `loc` hint) and the forms with
 *  their field labels and option lists. Body prose is never sent. */
export interface OperatorPageRead extends OperatorPageRef {
  elements: readonly unknown[]
  forms: readonly unknown[]
}

/**
 * An element the user pointed at by hand with the page picker, plus the locator
 * the picker built for it. The strongest grounding the assistant can get: a
 * machine read only guesses which element the user meant, this is the user
 * answering that question. `findBy` rides along because the picker may have been
 * switched to XPath or to Text (then `selector` holds the element's text).
 */
export interface PickedElement {
  selector: string
  findBy: 'cssSelector' | 'xpath' | 'text'
  /**
   * 0-based pin within the repeated-text match set, committed when Text mode
   * found several elements saying the same thing. Only meaningful with
   * `findBy: 'text'`; replay records it as the kernel text spec's `nth`.
   */
  matchIndex?: number
}

/**
 * One of the two model references the screenshot route is decided from. Only the
 * user knows whether a model reads images, so the judgement is made from what
 * they configured, never from a capability probe.
 */
export interface OperatorModelRef {
  providerId: string
  model: string
}

/**
 * Where an automatic screenshot goes: into the assistant's own call as an image
 * (`inline`), or through the configured image model, whose read of it becomes
 * text in the assistant's prompt (`described`).
 */
export type OperatorScreenshotRoute = 'inline' | 'described'

/**
 * `inline` costs one call and needs the chat model to see images; `described`
 * costs two and works with any image model the user picked. A screenshot may
 * only ride the chat call when the image target resolves to that very call's
 * provider and model — which, since `resolveVisionTarget` falls back to the
 * active provider whenever no image provider is picked, is also the case when
 * the user has configured nothing.
 */
export function operatorScreenshotRoute(
  active: OperatorModelRef | undefined,
  imageModel: OperatorModelRef | undefined,
): OperatorScreenshotRoute {
  const providerId = imageModel?.providerId.trim() ?? ''
  if (!providerId) return 'inline'
  const model = imageModel?.model.trim() ?? ''
  if (!active || providerId !== active.providerId.trim()) return 'described'
  return model === '' || model === active.model.trim() ? 'inline' : 'described'
}

/** How much of the image model's read reaches the assistant prompt. */
export const OPERATOR_SCREENSHOT_NOTE_CAP = 1200

/**
 * What to ask the image model for. It is asked for the screen, not for text:
 * the transcription ban is on the record because a screenshot cannot be scrubbed
 * before it leaves the machine, and whatever it shows goes to the provider.
 */
export const OPERATOR_SCREENSHOT_QUESTION =
  'Describe this screenshot of the page the user is working on: the layout, every visible ' +
  'control (buttons, fields, dropdowns, menus) with its label, the option text of any open ' +
  'list, and the current state — what is open, selected, disabled, loading or showing an ' +
  'error. Do NOT transcribe anything that looks like a password, security token, cookie, ' +
  'phone number, ID number or card number; describe such a field instead of copying its ' +
  'contents.'

/** What the assistant did with a screenshot, so the user can see that screen
 *  pixels left the machine — or that it tried and could not. */
export interface OperatorScreenshotReport {
  route: OperatorScreenshotRoute
  /** False when nothing was captured; the answer is then the one from the page read. */
  taken: boolean
  /** Why the screenshot was not used, when it was not. */
  error?: string
}

/**
 * The assistant's answer as it travels back over the command channel. Declared
 * with the vocabulary it carries so `src/lib` stays free of `src/background`
 * (the engine returns this shape, the editor reads it).
 */
export interface OperatorAdviseResult {
  ok: boolean
  /** Why nothing came back, when it failed. Only a failed MODEL CALL has a
   *  reason: an answer the reader could not recover is a normal reply (see
   *  {@link unreadable}), because the model still spoke to the user. */
  reason?: string
  /** What to show the user, in their language. */
  reply: string
  /** The model's answer as it came back, verbatim. The editor keeps it behind a
   *  disclosure: streamed deltas can be missed, and a refused answer is exactly
   *  what the user needs to read. */
  raw?: string
  /**
   * The model answered, but nothing in that answer could be read as a landing.
   *
   * `ok` is true and `reply` is the model's own text, because that is what the
   * user asked to see: the turn reads as a normal assistant message. The flag
   * only exists so the editor can add the honest footnote — nothing was applied
   * to the canvas — and so a reloaded transcript keeps the turn normal.
   * `proposals`, `ops` and `rejected` are always empty when it is set.
   */
  unreadable?: true
  /** The model's thinking, as it streamed. Kept so the editor can show it after
   *  the answer lands — during the request it is only on screen. */
  reasoning?: string
  /** The model whose thinking level could not be sent, because the model does
   *  not accept one. Set only when a level was configured. */
  thinkingSkippedModel?: string
  /** Where the proposals belong; absent (or `append`) means add them to the flow. */
  action?: OperatorAction
  /** A multi-operation answer (insert + patch); when present the editor applies
   *  these atomically and ignores `action`/`proposals`. */
  ops?: OperatorEditOp[]
  /** Operators the model asked for that this build can actually land. */
  proposals: OperatorProposal[]
  /** Ids it asked for that it was never offered, or that exceeded the cap; and ops
   *  rows the shape gate dropped (`ops[<index>]: <why>`). */
  rejected: string[]
  /** Set when the answer named an `action` this build does not have and the turn
   *  landed as `append` instead — the editor must say so, or it would look like
   *  the model had asked for an append. */
  actionFallback?: string
  /** The page the parameters were grounded in; `null` when none could be read. */
  page?: OperatorPageRef | null
  /** The last run the answer was grounded in, when the user turned that switch
   *  on — so the editor can say WHICH log was read, not just that it was. */
  lastRun?: { outcome: string; finishedAt?: number }
  /** The switch was on but this workflow has no recorded finished run. */
  lastRunMissing?: boolean
  /** Set only when a step still lacked a page parameter and a screenshot was
   *  tried for it — the user must be told the screen went out. */
  screenshot?: OperatorScreenshotReport
}

/** One landed node that still lacks parameters its operator cannot run without. */
export interface OperatorMissingParams {
  blockId: string
  name: string
  keys: string[]
}

/** One step to perform on the page: the operator and the parameters to try.
 *  Declared here because the command channel carries it, and `src/lib` must not
 *  reach into `src/background` (§5.7). */
export interface OperatorObserveStep {
  blockId: string
  data: Record<string, unknown>
}

/**
 * One step the assistant performed on the page to learn its real parameters, as
 * it travels back to the editor. `data` is what to LAND: the observed parameters
 * when the step ran, the model's guess untouched when it did not — so a partially
 * failed observation degrades to the ungrounded batch rather than to nothing.
 */
export interface OperatorObservedStep {
  blockId: string
  name: string
  /** The page really ran this step. */
  ran: boolean
  data: Record<string, unknown>
  /** What the page reported: how many elements matched, the locator that resolved,
   *  the option it chose (including the site's own "Available: …" list). */
  report: string[]
  /** Why it did not run — refused, or the action failed. */
  error?: string
}

/** The observation's answer: one row per step, plus what was refused outright. */
export interface OperatorObserveResult {
  ok: boolean
  /** Why the whole observation did not happen, when it failed. */
  reason?: string
  steps: OperatorObservedStep[]
  /** Operators the assistant will not act with, named for the confirm row. */
  refused: string[]
}

/** Why an in-place answer could not be applied to the step the user selected. */
export type OperatorTargetProblem =
  | 'unknown-target'
  | 'no-proposal'
  | 'many-proposals'
  | 'edit-other-block'
  | 'replace-same-block'
  | 'replace-unofferable'
  | 'replace-entry-point'
  /** The answer landed on the step but would not change a single parameter. */
  | 'no-change'

/** One parameter an in-place edit really changed: the row's evidence that the
 *  canvas did something, even when the node card does not draw that parameter. */
export interface OperatorParamChange {
  key: string
  /** The value before the edit. Secret-named keys hold `MASK` on both ends, so a
   *  password never reaches the row (nor anything that later renders it). */
  before: unknown
  after: unknown
}

/** The operator a swap moved the step from and to, by display name. */
export interface OperatorSwap {
  from: string
  to: string
}

/** One node and every edge that touched it — the undo record for an in-place
 *  change, so undoing it hands back exactly what was there. */
export interface OperatorNodeSnapshot {
  node: WorkflowNode
  edges: WorkflowEdge[]
}

/** An output port the new block does not draw, whose edge therefore had to go. */
export interface OperatorPrunedPort {
  handle: string
  /** The label the port carried on the canvas (`exists`, a path name, …). */
  label: string
}

/** The result of applying an `edit`/`replace` answer to the selected node. */
export interface OperatorNodePatch {
  /** The COMPLETE next node list. */
  nodes: WorkflowNode[]
  /** The COMPLETE next edge list (re-anchored, pruned). */
  edges: WorkflowEdge[]
  problem?: OperatorTargetProblem
  /** Parameters whose value really changed; empty for a swap. */
  changed: OperatorParamChange[]
  /** Operator the step became, when an action replaced it. */
  swapped?: OperatorSwap
  /** Ports the change dropped, named — React Flow would only have hidden them. */
  pruned: OperatorPrunedPort[]
  missing: OperatorMissingParams[]
  /** The target as it was, for undo. */
  before?: OperatorNodeSnapshot
}

/** Which required parameters this node data still lacks, in the shape both the
 *  append chain and the in-place patch report. */
function missingParameterProblems(
  blockId: string,
  data: Record<string, unknown>,
): OperatorMissingParams[] {
  const problems = missingRequirements(blockId, data)
  if (problems.length === 0) return []
  return [{ blockId, name: operatorBlockName(blockId), keys: problems.map((p) => p.key) }]
}

/** A refused in-place answer: the canvas exactly as it was. */
function unchangedNodePatch(
  graph: SuggestionGraph,
  problem: OperatorTargetProblem,
): OperatorNodePatch {
  return {
    nodes: graph.nodes.map((node) => ({ ...node })),
    edges: graph.edges.map((edge) => ({ ...edge })),
    problem,
    changed: [],
    pruned: [],
    missing: [],
  }
}

/** Every edge that touches `nodeId`, deep-copied for the undo snapshot. Shared
 *  with the editor's own pre-fix capture so both record a step the same way. */
export function incidentEdgeSnapshot(
  edges: readonly WorkflowEdge[],
  nodeId: string,
): WorkflowEdge[] {
  return structuredClone(edges.filter((edge) => edge.source === nodeId || edge.target === nodeId))
}

/**
 * Apply an `edit`/`replace` answer to the node the user has selected, as a pure
 * patch. The target is the editor's own selection — an id from the model could
 * only ever be `unknown-target` here, which is the point: the assistant cannot
 * reach a step the user did not point at.
 */
export function applyOperatorAction(
  graph: SuggestionGraph,
  nodeId: string,
  action: OperatorNodeAction,
  proposals: readonly OperatorProposal[],
): OperatorNodePatch {
  const target = graph.nodes.find((node) => node.id === nodeId)
  if (!target) return unchangedNodePatch(graph, 'unknown-target')
  const proposal = proposals[0]
  if (proposals.length === 0) return unchangedNodePatch(graph, 'no-proposal')
  if (proposals.length > 1) return unchangedNodePatch(graph, 'many-proposals')
  return action === 'edit'
    ? editNodeParams(graph, target, proposal!)
    : replaceNodeOperator(graph, target, proposal!)
}

/** Values that all mean "this parameter has no value" — an edit moving between
 *  them changed nothing a user could see. */
function isEmptyParamValue(value: unknown): boolean {
  return value === undefined || value === null || value === ''
}

/** Which of the proposal's keys really change the step, old value against new.
 *  Secret-named values are masked at the source so they never reach the row. */
function changedParamsOf(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  keys: readonly string[],
): OperatorParamChange[] {
  const changed: OperatorParamChange[] = []
  for (const key of keys) {
    if (key === 'blockId') continue
    const prevValue = before[key]
    const nextValue = after[key]
    const unchanged =
      (isEmptyParamValue(prevValue) && isEmptyParamValue(nextValue)) ||
      (!isEmptyParamValue(prevValue) &&
        !isEmptyParamValue(nextValue) &&
        deepEqual(prevValue, nextValue))
    if (unchanged) continue
    const secret = isSecretKey(key)
    changed.push({
      key,
      before: secret ? MASK : prevValue,
      after: secret ? MASK : nextValue,
    })
  }
  return changed
}

/**
 * Change one node's parameters in place. Values are MERGED over what the node
 * holds, deliberately unlike AI Fix's complete re-authoring: a chat edit is one
 * thing ("把 url 改成 x"), and re-writing every key from that one line would drop
 * parameters the model was never asked about.
 *
 * An answer that changes nothing is refused (`no-change`) rather than landed:
 * otherwise "已更新所选步骤" would be shown, and undo history written, for a
 * canvas that only ever looked identical.
 */
function editNodeParams(
  graph: SuggestionGraph,
  target: WorkflowNode,
  proposal: OperatorProposal,
): OperatorNodePatch {
  const blockId = blockIdOf(target)
  if (proposal.blockId !== blockId) return unchangedNodePatch(graph, 'edit-other-block')
  const data = { ...target.data, ...proposal.data, blockId }
  const changed = changedParamsOf(target.data, data, Object.keys(proposal.data))
  if (changed.length === 0) return unchangedNodePatch(graph, 'no-change')
  const node: WorkflowNode = { ...structuredClone(target), data }
  return {
    nodes: graph.nodes.map((candidate) => (candidate.id === target.id ? node : { ...candidate })),
    edges: graph.edges.map((edge) => ({ ...edge })),
    changed,
    pruned: [],
    missing: missingParameterProblems(blockId, data),
    before: { node: structuredClone(target), edges: incidentEdgeSnapshot(graph.edges, target.id) },
  }
}

/**
 * Swap one node for a different operator, keeping its identity on the canvas:
 * same id, same place, same incoming and outgoing wiring where the new block has
 * a port for it.
 *
 * Handles are named after the block id, and React Flow DROPS an edge whose
 * `sourceHandle`/`targetHandle` matches no rendered `<Handle>` — silently. So a
 * swap must re-hang every incident edge on the new block's port naming, and the
 * branches the new block cannot host (a second conditions path, a fallback onto
 * a block that does not route errors, an input onto a block with no input port)
 * are cut and NAMED in the result, never left to disappear.
 */
function replaceNodeOperator(
  graph: SuggestionGraph,
  target: WorkflowNode,
  proposal: OperatorProposal,
): OperatorNodePatch {
  const oldBlockId = blockIdOf(target)
  const newBlock = BLOCK_BY_ID.get(proposal.blockId)
  if (proposal.blockId === oldBlockId) return unchangedNodePatch(graph, 'replace-same-block')
  if (!newBlock || !aiLandingAllowed(newBlock.id)) {
    return unchangedNodePatch(graph, 'replace-unofferable')
  }
  if (oldBlockId === TRIGGER_BLOCK_ID) return unchangedNodePatch(graph, 'replace-entry-point')

  // Catalog defaults, then the values this node already holds, then what the
  // model said. A parameter moves only under the same key — the alternative is
  // guessing which of the old node's fields mean something to the new operator.
  // The node's own policy (error routing, disabled) is not a parameter: it
  // follows the swap even though the new block's template never mentions it,
  // because it describes the NODE's place in the flow.
  const carried = structuredClone(newBlock.data) as Record<string, unknown>
  for (const [key, value] of Object.entries(target.data)) {
    if (key === 'blockId' || key === WORKFLOW_AI_NAMESPACE) continue
    if (key in carried || PROTECTED_PARAMS.has(key)) carried[key] = value
  }
  const data = { ...carried, ...proposal.data, blockId: newBlock.id }
  // The goal contract rides the swap for the same reason the policy does: the goal
  // and its success criteria describe what the STEP must achieve, and every one of
  // them is a check on the page or on a variable, not on this operator. Dropping it
  // would let a swap delete the user's own target — and quietly un-certify the run.
  // The namespace's `addedBy` provenance deliberately does NOT ride along.
  const goal = nodeGoalContractOf(target.data)
  const nextData = goal ? withNodeGoalContract(data, goal) : data

  const ports = outputPortsOf(newBlock, nextData)
  const inputHandle = inputHandleOf(newBlock)
  const oldPorts = portSourceOf(oldBlockId)
  const oldPrimary = normalOutputHandleOf(oldPorts, target.data)
  const labels = outputPortLabelsOf(oldPorts, target.data)
  const pruned: OperatorPrunedPort[] = []
  const edges: WorkflowEdge[] = []
  for (const edge of graph.edges) {
    if (edge.source === target.id) {
      const handle = edge.sourceHandle ?? oldPrimary
      if (isFallbackHandle(handle)) {
        if (!errorFallbackDrawn(nextData)) {
          pruned.push({ handle, label: labels.get(handle) ?? handle })
          continue
        }
        edges.push({ ...edge, sourceHandle: fallbackHandleOf(newBlock.id) })
        continue
      }
      // Only the block's own continuation carries over: a second branch of a
      // multi-port block has no equivalent on the new block to hang on.
      if (handle === oldPrimary) edges.push({ ...edge, sourceHandle: ports.primary })
      else pruned.push({ handle, label: labels.get(handle) ?? handle })
      continue
    }
    if (edge.target === target.id) {
      if (!inputHandle) {
        pruned.push({ handle: edge.targetHandle ?? `${oldBlockId}-input-1`, label: 'input' })
        continue
      }
      edges.push({ ...edge, targetHandle: inputHandle })
      continue
    }
    edges.push({ ...edge })
  }

  const node: WorkflowNode = { ...structuredClone(target), label: newBlock.name, data: nextData }
  return {
    nodes: graph.nodes.map((candidate) => (candidate.id === target.id ? node : { ...candidate })),
    edges,
    changed: [],
    swapped: { from: operatorBlockName(oldBlockId), to: operatorBlockName(newBlock.id) },
    pruned,
    missing: missingParameterProblems(newBlock.id, nextData),
    before: { node: structuredClone(target), edges: incidentEdgeSnapshot(graph.edges, target.id) },
  }
}
export interface OperatorChainOptions {
  /** Node to place the chain after (or in front of) — a canvas selection, or the end of the flow. */
  anchorNodeId?: string
  newId: () => string
}

/** Why a batch could not be placed at all. */
export type OperatorChainProblem =
  | 'empty-graph'
  | 'unknown-anchor'
  | 'branch-anchor'
  /** The entry point: nothing runs before the trigger. */
  | 'prepend-entry-point'
  /** An unwired node has no step in front of it. */
  | 'prepend-no-incoming'
  /** Several paths arrive at the anchor: which one to cut into is the user's. */
  | 'join-anchor'

/** The accepted proposals, as the next canvas graph. */
export interface OperatorChainPatch {
  added: WorkflowNode[]
  /** The COMPLETE next edge list (splices included). */
  edges: WorkflowEdge[]
  /** Node the chain was spliced at (after, or in front of), when anything was placed. */
  anchorNodeId?: string
  problem?: OperatorChainProblem
  /** Catalog names of proposals that were not landed (unofferable id, cap, refusal). */
  skipped: string[]
  /** Nodes that landed but still lack required parameters. */
  missing: OperatorMissingParams[]
  /** The one flow edge the splice moved — the anchor's continuation when the chain
   *  went after it, the step that fed the anchor when it went in front — recorded as
   *  it was before, so undo can put it back. */
  splicedEdge?: OperatorSplicedEdge
}

/** One canvas edge, recorded at the moment a landed batch moved it. Both ends are
 *  held: inserting AFTER a step moves the edge's source, inserting BEFORE it
 *  moves its target, and undo has to put back whichever one was taken. */
export interface OperatorSplicedEdge {
  id: string
  source: string
  sourceHandle?: string
  target: string
  targetHandle?: string
}

/** Everything one landed batch owns, so undo can hand it all back. */
export interface OperatorBatch {
  nodeIds: string[]
  splicedEdge?: OperatorSplicedEdge
}

/**
 * Edges left after a batch is undone. The batch's own links go with its nodes —
 * and the edge it borrowed has to go BACK to the step it was taken from, or
 * undoing an inserted chain would silently cut the flow the user had already
 * wired. Both ends are restored, because inserting in front of a step moves the
 * target of the borrowed edge rather than its source.
 */
export function edgesAfterBatchRemoved<
  E extends {
    id: string
    source: string
    target: string
    sourceHandle?: string | null
    targetHandle?: string | null
  },
>(edges: readonly E[], batch: OperatorBatch): E[] {
  const owned = new Set(batch.nodeIds)
  const spliced = batch.splicedEdge
  const kept: E[] = []
  for (const edge of edges) {
    if (spliced && edge.id === spliced.id) {
      // The borrowed edge now touches a batch node, but it is the user's own
      // wiring: hand it back instead of dropping it with the rest.
      kept.push(
        Object.assign({}, edge, {
          source: spliced.source,
          sourceHandle: spliced.sourceHandle,
          target: spliced.target,
          targetHandle: spliced.targetHandle,
        }),
      )
      continue
    }
    if (owned.has(edge.source) || owned.has(edge.target)) continue
    kept.push(edge)
  }
  return kept
}

/** The undo record for one landed batch: which nodes to drop, which edge to restore. */
export function operatorBatchOf(patch: OperatorChainPatch): OperatorBatch {
  return {
    nodeIds: patch.added.map((node) => node.id),
    ...(patch.splicedEdge ? { splicedEdge: patch.splicedEdge } : {}),
  }
}

/** The name the canvas shows for an operator id. */
export function operatorBlockName(blockId: string): string {
  return BLOCK_BY_ID.get(blockId)?.name ?? blockId
}

/**
 * What one assistant turn must never do to the browser, even though the operator
 * can run: grant cookie or access permissions, open or destroy a window, take a
 * file handle, or claim a download. `javascript-code` is deliberately NOT listed —
 * it has its own gate, and an assistant that is picking operators has never
 * earned the escape hatch.
 */
const NEVER_OBSERVED_BLOCK_IDS: ReadonlySet<string> = new Set([
  'cookie',
  'new-window',
  'close-tab',
  'upload-file',
  'handle-download',
  // It executes during generation now, but it acts on the disk rather than the
  // page: running it once to "observe" parameters would only write a file.
  'save-local',
])

/**
 * Can the assistant perform this operator ONCE on the page to learn its real
 * parameters? Three filters, in order: the block must be one the canvas could land
 * anyway, it must actually run against the page (a record-only block has no page
 * behaviour to observe), and it must not be one of the browser-state operators
 * above. This is a confirmation-gated path: the user is asked before anything runs,
 * and the row says that acting on the page is not undone by undoing the step.
 */
export function isObservableBlock(blockId: string): boolean {
  if (!aiLandingAllowed(blockId)) return false
  if (blockId === JAVASCRIPT_BLOCK_ID) return false
  if (NEVER_OBSERVED_BLOCK_IDS.has(blockId)) return false
  return operatorExecClass(blockId) === 'execute'
}

/**
 * The node data one proposal lands with: the catalog entry's own defaults with
 * the model's parameters over them, plus the block id. Exported because the
 * pre-landing check has to judge the SAME object the patcher will write — asking
 * the user to act on the page over a parameter the catalog default already
 * supplies would be a lie.
 */
export function operatorDataOfProposal(
  blockId: string,
  data: Record<string, unknown>,
): Record<string, unknown> {
  const block = BLOCK_BY_ID.get(blockId)
  if (!block) return { ...data, blockId }
  const merged: Record<string, unknown> = {
    ...structuredClone(block.data),
    description: '',
    ...data,
    blockId: block.id,
  }
  // A script node's published names are what it declares PLUS what its body
  // visibly writes: the `/` menu and the completeness check read this field,
  // so a proposal that sets variables in the code without declaring them would
  // land as a producer the rest of the graph cannot see.
  if (block.id === JAVASCRIPT_BLOCK_ID) {
    const declared = Array.isArray(merged['outputVariables']) ? merged['outputVariables'] : []
    merged['outputVariables'] = mergeScriptOutputNames(
      declared,
      typeof merged['code'] === 'string' ? merged['code'] : '',
    )
  }
  return withNodeAddedByAi(merged)
}

/**
 * Which proposals cannot be trusted until the page has been touched: the operator
 * reads an element, and something its step cannot work without is still empty.
 * That is exactly the parameter a live action produces — a real locator, the
 * option label the site actually offers — and nothing else: a missing URL is not
 * worth acting for, so the block-taking-element filter is the gate.
 */
export function proposalsNeedingPage(
  proposals: readonly OperatorProposal[],
): OperatorMissingParams[] {
  return proposals.flatMap((proposal) => elementGapsOf(proposal))
}

/**
 * The same gate by position: a manual pick has to be written into the RIGHT step,
 * and two steps of one batch can share an operator id.
 */
export function proposalIndexesNeedingPage(proposals: readonly OperatorProposal[]): number[] {
  const needing: number[] = []
  proposals.forEach((proposal, index) => {
    if (elementGapsOf(proposal).length > 0) needing.push(index)
  })
  return needing
}

/** What one proposal still lacks that only the page can supply. */
function elementGapsOf(proposal: OperatorProposal): OperatorMissingParams[] {
  if (!blockTakesElement(proposal.blockId)) return []
  return missingParameterProblems(
    proposal.blockId,
    operatorDataOfProposal(proposal.blockId, proposal.data),
  )
}

function candidateOf(block: BlockCatalogEntry, detailed: boolean): OperatorCandidate {
  return {
    blockId: block.id,
    name: block.name,
    description: block.description,
    detailed,
    schema: dataSchemaFromEntry(block),
    required: schemaRequiredArgs(block.id),
  }
}

/** The parameter names of one schema, for the compact (non-detailed) line. */
function schemaPropertyNames(schema: Record<string, unknown>): string[] {
  const properties = schema['properties']
  if (!properties || typeof properties !== 'object') return []
  return Object.keys(properties as Record<string, unknown>)
}

/**
 * The row shapes a compact offer would otherwise hide: `variables` is an array of
 * `{name, value}` objects, and a model that only reads the parameter name invents
 * a different shape (one object, a string, an array of strings). Nested rows are
 * described too (`sources: [name, destinations: [name]]`), because a block whose
 * rows hold their own rows (`data-mapping`) otherwise shows only the outer key.
 */
function schemaRowShapes(schema: Record<string, unknown>): string[] {
  const properties = schema['properties']
  if (!properties || typeof properties !== 'object') return []
  const shapes: string[] = []
  for (const [key, value] of Object.entries(properties as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue
    const property = value as Record<string, unknown>
    if (property['type'] !== 'array') continue
    const items = property['items']
    if (!items || typeof items !== 'object') continue
    const fields = rowFieldsOf(items as Record<string, unknown>, 1)
    if (fields !== '') shapes.push(`${key}: [${fields}]`)
  }
  return shapes
}

/** How deep a row shape is spelled out: the outer row and one level of rows it
 *  holds. Deeper nesting only makes the one-line offer unreadable. */
const ROW_SHAPE_DEPTH = 2

/** The field names of one row schema, with a nested array described in place. */
function rowFieldsOf(schema: Record<string, unknown>, depth: number): string {
  const properties = schema['properties']
  if (!properties || typeof properties !== 'object') return ''
  const fields: string[] = []
  for (const [key, value] of Object.entries(properties as Record<string, unknown>)) {
    const property = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
    const items = property?.['items']
    if (
      depth < ROW_SHAPE_DEPTH &&
      property !== null &&
      property['type'] === 'array' &&
      items &&
      typeof items === 'object'
    ) {
      const nested = rowFieldsOf(items as Record<string, unknown>, depth + 1)
      if (nested !== '') {
        fields.push(`${key}: [${nested}]`)
        continue
      }
    }
    fields.push(key)
  }
  return fields.join(', ')
}

/**
 * The operator set offered to the model for this utterance: the deterministic
 * discovery shortlist, then every core operator as a floor, then every other
 * writable operator by id.
 *
 * The assistant may be asked for any step the editor can hold, so its vocabulary
 * is the whole writable set — an id it was never offered can never land. Only the
 * shortlist and the core floor carry a full schema; the tail carries parameter
 * names, because ~460 characters of JSON Schema per operator would dominate a
 * prompt that is sent on every turn.
 */
export function adviseCandidates(stepIntent: string, workflowGoal?: string): OperatorCandidate[] {
  const { candidates } = findWorkflowOperators({
    stepIntent,
    ...(workflowGoal ? { workflowGoal } : {}),
    limit: DISCOVERY_LIMIT,
  })
  const offered: OperatorCandidate[] = []
  const seen = new Set<string>()
  const push = (id: string, detailed: boolean): void => {
    if (seen.has(id) || !aiLandingAllowed(id)) return
    const block = BLOCK_BY_ID.get(id)
    if (!block) return
    seen.add(id)
    offered.push(candidateOf(block, detailed))
  }
  for (const candidate of candidates) push(candidate.blockId, true)
  for (const entry of generationOperators('core')) push(entry.id, true)
  // The script block rides the tail as a compact row everywhere else, and a
  // compact row prints only parameter names — the model would never see the
  // `code` description that spells out the automaSetVariable/outputVariables
  // contract. Its full schema is the one place that contract is stated, so it
  // always rides in detail (the escape-hatch justification rule still applies).
  for (const entry of allOperators()) push(entry.id, entry.id === JAVASCRIPT_BLOCK_ID)
  return offered
}

/** One recorded line of a finished run, as the run board keeps it. */
export interface OperatorLastRunStep {
  kind: string
  text: string
  /** Resolved block label, for block-bound lines. */
  label?: string
}

/**
 * The last finished run of the workflow, as the editor's Logs panel shows it.
 * Declared here (not imported from `background/running-tasks`) so `src/lib`
 * stays free of `src/background`; the background maps its record onto this.
 */
export interface OperatorLastRun {
  outcome: string
  startedAt?: number
  finishedAt?: number
  summary?: string
  error?: string
  steps: readonly OperatorLastRunStep[]
}

/** How much of a run log reaches the assistant prompt. It is re-sent on every
 *  turn of the chat, and the failing lines are at the END of a run, so the cap
 *  keeps the tail and says the earlier lines were dropped. */
export const OPERATOR_LAST_RUN_CAP = 6000

/** Cap on one step line: a read-page result can be a whole article. */
const OPERATOR_LAST_RUN_STEP_CAP = 600
const OPERATOR_LAST_RUN_SUMMARY_CAP = 600
const OPERATOR_LAST_RUN_ERROR_CAP = 1200

/**
 * The run log as the model reads it: what the run was, how it ended, and the
 * steps in order. Values are NOT rewritten — the failing line is exactly the
 * evidence the user wants fixed — only capped so one long read cannot crowd out
 * the conversation.
 */
export function formatLastRunForModel(run: OperatorLastRun): string {
  const ended =
    typeof run.finishedAt === 'number'
      ? ` — finished ${new Date(run.finishedAt).toISOString()}`
      : ''
  const lines = [`outcome: ${run.outcome}${ended}`]
  if (run.summary?.trim())
    lines.push(`summary: ${run.summary.trim().slice(0, OPERATOR_LAST_RUN_SUMMARY_CAP)}`)
  if (run.error?.trim())
    lines.push(`error: ${run.error.trim().slice(0, OPERATOR_LAST_RUN_ERROR_CAP)}`)
  lines.push('steps:')
  for (const step of run.steps) {
    const label = step.label ? `${step.label} — ` : ''
    const text =
      step.text.length > OPERATOR_LAST_RUN_STEP_CAP
        ? `${step.text.slice(0, OPERATOR_LAST_RUN_STEP_CAP)}…`
        : step.text
    lines.push(`[${step.kind}] ${label}${text}`)
  }
  const body = lines.join('\n')
  if (body.length <= OPERATOR_LAST_RUN_CAP) return body
  return `… (earlier lines omitted)\n${body.slice(body.length - OPERATOR_LAST_RUN_CAP)}`
}

/** Inputs to the prompt builder. */
export interface OperatorAdvisePromptInput {
  /** The conversation so far, oldest first; the last row is what to answer. */
  history: OperatorAdviseMessage[]
  /** Text description of the current canvas, from {@link operatorDigestOf}. */
  graphDigest: string
  candidates: OperatorCandidate[]
  /** The last finished run's log, when the user turned "read the last run log"
   *  on. This is the same log the editor's Logs panel shows — evidence of what
   *  actually happened, which is what a parameter fix should be based on. */
  lastRun?: OperatorLastRun
  /** The toggle was on but this workflow has no recorded finished run. Kept
   *  apart from {@link lastRun} so the model can say so instead of inventing a
   *  log, and so "not asked" stays different from "asked, nothing there". */
  lastRunMissing?: boolean
  /** The step the user selected, with every current parameter, from
   *  {@link selectedOperatorSpecOf}. Empty or absent when nothing is selected. */
  selectedSpec?: string
  /** The selected step's operator id. With it the prompt can spell out that
   *  block's full parameter shape even when the offer abridged it — an in-place
   *  edit is written against those key names, and a key the block does not
   *  declare changes nothing the user can see. */
  selectedBlockId?: string
  /** What the page the user is looking at offers, from a read-only snapshot.
   *  Absent when there was no page to read or the user asked not to read it —
   *  then the model must guess, and the reply says so. */
  page?: OperatorPageRead
  /** Locators the user picked by hand for this turn, in the order they picked. */
  pickedElements?: readonly PickedElement[]
  /** The screenshot round: the image itself attached to this call (`inline`), or
   *  an image model's read of it (`described`). Only ever set on the second call
   *  of a turn, when a step still lacked a parameter only the page can give. */
  screenshot?: { route: 'inline' } | { route: 'described'; note: string }
  maxOperators?: number
}

/**
 * Builds the assistant prompt. English scaffolding (models follow it reliably);
 * `reply` is asked for in the user's own language because it is shown to them.
 */
export function buildOperatorAdvisePrompt(input: OperatorAdvisePromptInput): string {
  const maxOperators = input.maxOperators ?? OPERATOR_ADVISE_MAX_OPERATORS
  const selected = input.selectedSpec?.trim() ?? ''
  // The offer abridges its tail to parameter names; an in-place edit needs the
  // real shape of the ONE step it may change, so that block is spelled out.
  const selectedCandidate = input.selectedBlockId
    ? input.candidates.find((candidate) => candidate.blockId === input.selectedBlockId)
    : undefined
  const page = input.page
  const picked = (input.pickedElements ?? []).filter((element) => element.selector.trim() !== '')
  const screenshot = input.screenshot
  const shot: string[] = []
  if (screenshot) {
    const head =
      screenshot.route === 'inline'
        ? ['## A screenshot of the page is attached to this request']
        : [
            '## What a screenshot of the page shows (read by the image model)',
            screenshot.note.trim().slice(0, OPERATOR_SCREENSHOT_NOTE_CAP),
          ]
    shot.push(
      '',
      ...head,
      'A step of the first answer was still missing a parameter only the page can give, so the',
      'screen was captured. Use it for what the page read above cannot show: what sits where, an',
      'open menu or dropdown and its option labels, a disabled, loading or error state. Fill the',
      'gap from what is actually on screen, and never invent a locator the sections above do not',
      'show. Do NOT copy out anything that looks like a password, token, cookie, phone number, ID',
      'or card number — describe such a field instead of transcribing it.',
    )
  }
  const lines: string[] = []
  lines.push(
    "You are the operator assistant inside a browser-automation Chrome extension's workflow editor.",
    'The user describes what the workflow should do next. Choose the operator(s) that implement it',
    'and fill in their parameters. The editor lands what you return on the canvas — you never run it.',
    '',
    '## The workflow already on the canvas (in order)',
    input.graphDigest.trim() === '' ? '(empty)' : input.graphDigest.trim(),
    ...(selected === ''
      ? []
      : ['', '## The step the user selected (with its current parameters)', selected]),
    ...(selectedCandidate && !selectedCandidate.detailed
      ? [
          '',
          '## The parameter shape of the selected step',
          `- ${selectedCandidate.blockId} — ${selectedCandidate.name}`,
          `  params: ${capModelPayload(selectedCandidate.schema)}`,
          ...(selectedCandidate.required.length > 0
            ? [`  required: ${selectedCandidate.required.join(', ')}`]
            : []),
          'An in-place edit writes these key names.',
        ]
      : []),
    ...(page === undefined
      ? []
      : [
          '',
          `## The page the user is looking at — ${page.title || page.url} (read just now, read-only)`,
          capModelPayload({ elements: page.elements, forms: page.forms }),
          'Fill parameters FROM THIS PAGE: take selectors from its "loc" hints, and option and label',
          'text from its forms. Never invent a selector that is not shown here; leave a parameter out',
          'rather than guessing it.',
        ]),
    ...(input.lastRun !== undefined
      ? [
          '',
          '## The last run of this workflow (its recorded log — the user turned this on)',
          formatLastRunForModel(input.lastRun),
          'This is EVIDENCE of what actually happened, not a description of what should happen: use it',
          'to find the step whose parameter caused the failure or the wrong value, and return that',
          'corrected step. Do not restate the log, and do not change steps it does not blame. The run',
          'may predate the latest canvas edits, so apply the diagnosis, not its old values verbatim.',
        ]
      : input.lastRunMissing
        ? [
            '',
            '## The last run log was requested but there is none',
            'The user asked you to read the last run log, but no finished run of this workflow is',
            'recorded. Say so in "reply"; do not invent a log or claim to have read one.',
          ]
        : []),
    ...(picked.length === 0
      ? []
      : [
          '',
          '## Elements the user picked by hand',
          ...picked.map(
            (element) =>
              `${
                element.findBy === 'xpath' ? 'XPath' : element.findBy === 'text' ? 'Text' : 'CSS'
              }: ${element.selector}` +
              (typeof element.matchIndex === 'number'
                ? ` (match #${element.matchIndex + 1} of the repeated text)`
                : ''),
          ),
          'The user pointed at these on the page themselves: use one VERBATIM as the element',
          'parameter of the step it belongs to, and never invent another selector for the same',
          'element. A Text pick also needs findBy "text", and when it shows a match #, set that',
          'step\u2019s matchIndex to the shown 0-based number. Where this disagrees with the page',
          'read above, this section wins.',
        ]),
    ...shot,
    '',
    '## Operators you may use — ONLY these ids',
    'The shortlist at the top carries a description and the full JSON Schema of its parameters.',
    'Every other operator shows its parameter names in [brackets]; fill them with sensible values',
    'and omit what you are unsure of — the editor reports anything still missing after it lands.',
  )
  for (const candidate of input.candidates) {
    if (!candidate.detailed) {
      const names = schemaPropertyNames(candidate.schema)
      const required =
        candidate.required.length > 0 ? `; required: ${candidate.required.join(', ')}` : ''
      const detail = names.length > 0 ? ` [params: ${names.join(', ')}${required}]` : ''
      lines.push(`- ${candidate.blockId} — ${candidate.name}${detail}`)
      const rows = schemaRowShapes(candidate.schema)
      if (rows.length > 0) lines.push(`  rows: ${rows.join('; ')}`)
      continue
    }
    lines.push(
      `- ${candidate.blockId} — ${candidate.name}${candidate.description ? `: ${candidate.description}` : ''}`,
      `  params: ${capModelPayload(candidate.schema)}`,
    )
    if (candidate.required.length > 0) lines.push(`  required: ${candidate.required.join(', ')}`)
  }
  lines.push(
    '',
    '## Conversation',
    ...input.history.map((message) => `${message.role}: ${message.content}`),
    '',
    '## How to answer — the "ops" field',
    'Nodes are named by the id in brackets in the digest above. An id that is not in that list is refused, never guessed or replaced by "the selected step".',
    'An answer is a LIST of operations applied together, atomically: if one cannot land, the editor changes nothing.',
    '- {"kind":"insert","anchorNodeId":"<id>","side":"after"|"before","proposals":[<operator rows>]} — insert a new chain next to that step. "after" splices it between the step and whatever it currently leads to; "before" puts it in front of the step.',
    '- {"kind":"patch","nodeId":"<id>","action":"edit"|"replace","proposals":[<operator row>]} — change that step in place. "edit" keeps the operator and changes only the parameters you name; "replace" swaps the operator (exactly one proposal, a different operator id).',
    '- {"kind":"move","nodeId":"<id>","anchorNodeId":"<id>","side":"after"|"before"} — re-place an existing step next to that anchor, carrying its wiring. Use it to reorder, not to duplicate: the editor refuses a move that would put a step inside its own downstream.',
    '- {"kind":"delete","nodeId":"<id>","reconnect":true|false} — remove that step; with reconnect the neighbours it sat between are joined. The entry point cannot be moved or deleted.',
    '- A move or delete is refused when it would leave a step reading a variable whose producer is gone (a dangling reference). If the user wants that, move/delete together with the step that rewrites the reference in the same answer.',
    ...(selected === ''
      ? [
          'Nothing is selected right now, which is fine: read the ids above and edit the steps the user names.',
          'An "edit" or "replace" without a nodeId falls back to the selected step, and there is none — always name one.',
        ]
      : [
          'The user has one step selected (it is marked "<< selected" above) — use its id only when the user says "this step" / "这一步" and names no other.',
        ]),
    '',
    '## What each step can read',
    'Every line of the digest ends with `see: {{…}}` — the variables that step can read WHERE IT STANDS. A name that is not listed there does not exist at that position: writing `{{loopItem}}` outside a loop body, or naming a variable a later step produces, sends the braces themselves to the site.',
    '',
    '## Where an insert may land (engine rules, not style)',
    "- A loop step (loop-data / loop-elements) runs the body its first output leads to; the path AFTER the loop comes from that body's loop-breakpoint step. Never put a step between a loop-breakpoint and its exit in a way that makes the breakpoint stop being the end of the body, and never move a breakpoint out of its loop.",
    '- Inserting before the loop, between the loop and its body, or inside the body are all legal.',
    "- To FILTER what a loop iterates, insert BEFORE the loop and have that step rewrite the loop's source variable (automaSetVariable with the same name the loop reads, e.g. noteIds). The loop reads its source when it starts, so the rewritten array is what it iterates. Filtering inside the body is a different thing: it skips an item but the loop still goes round.",
    "- A javascript-code step that must feed a later step cannot rely on its return value: it has to call automaSetVariable('name', value) for every such name and list it in outputVariables. A later step reads it as {{name}}.",
    '- Values that must survive between RUNS (a history list, a running CSV) do not exist as workflow variables: they are per-run. Point such a step at a real store (page storage, a server/API, a file) instead of inventing a variable.',
    '',
    '## Rules',
    '- Return the operators of one insert in execution order; they chain into one another automatically.',
    '- Use only operator ids from the list above. Never invent an id; never return an operator the canvas already has unless the user asks for another one.',
    '- "blockId" is the operator id exactly as listed (e.g. "data-mapping"), not an instance id with a number on the end.',
    '- Fill every value the user stated (URLs, text, selectors) and omit the rest — the catalog default is applied for you.',
    '- A value the form only draws once its flag is on is inert alone: return the flag with it (an output variable needs assignVariable: true, a saved table column needs saveData: true, a variable source needs dataSource: "variable").',
    '- When the last run log is present, fix the step it blames — a step the log shows working is not the failing one. Quote the log\'s own evidence in "rationale".',
    '- Where a value should come from an earlier step, reference it as {{variableName}} using a name the digest shows that step produces.',
    '- At most ' + String(maxOperators) + ' operators per operation.',
    '- "reply" is shown to the user, in the language they wrote in, and must match what you actually did. If nothing on the list fits, return an empty "ops" array and say why there.',
    '',
    '## Response format',
    'Respond with ONLY a JSON object — no markdown fence, no commentary:',
    '{"reply":"<one sentence for the user>","ops":[{"kind":"insert","anchorNodeId":"<id>","side":"after","proposals":[{"blockId":"<id>","data":{ …parameters… },"rationale":"<why>"}]},{"kind":"patch","nodeId":"<id>","action":"edit","proposals":[{"blockId":"<id>","data":{ …only the changed parameters… }}]}]}',
    'Each row\'s "data" is an object; a parameter you cannot fill is left out of "data", not replaced by a string or an array.',
  )
  return lines.join('\n')
}

/**
 * Two spellings of one id that a model may produce: `set-variable`,
 * `set_variable`, `Set Variable` and `setVariable` all normalize to the same
 * key. Only formatting differs — the offer itself stays closed-world.
 */
function blockIdKey(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/**
 * Resolve the id a row names against the offer that turn was given. Exact ids
 * win; otherwise a row is matched by {@link blockIdKey}, which can only recover
 * an id the model was actually offered. An id that matches nothing is refused.
 *
 * A trailing number is an INSTANCE id, not another operator: exported workflows
 * name the second `data-mapping` node `data-mapping-1`, and a model that has seen
 * that shape writes it here. The offer is still closed-world — the number is
 * only dropped when what remains names exactly one offered id, so a step lands
 * when the model meant a real operator and is refused when it did not.
 */
function resolveOfferedBlockId(raw: string, offered: ReadonlySet<string>): string | undefined {
  const trimmed = raw.trim()
  if (offered.has(trimmed)) return trimmed
  const key = blockIdKey(trimmed)
  if (key === '') return undefined
  for (const id of offered) if (blockIdKey(id) === key) return id
  const withoutIndex = key.replace(/[0-9]+$/, '')
  if (withoutIndex === '' || withoutIndex === key) return undefined
  let match: string | undefined
  for (const id of offered) {
    if (blockIdKey(id) !== withoutIndex) continue
    if (match !== undefined) return undefined
    match = id
  }
  return match
}

/**
 * The proposals field as models actually write it: the documented array, a single
 * row on its own, or either one JSON-encoded (a double-encoded answer). Anything
 * else is no rows at all.
 */
function proposalRowsOf(value: unknown): unknown[] {
  if (typeof value === 'string') {
    try {
      return proposalRowsOf(JSON.parse(value) as unknown)
    } catch {
      return []
    }
  }
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === 'object') return [value]
  return []
}

/**
 * Keys the editor reads as a BARE variable name rather than as a value with
 * `{{references}}`. A model told to "reference an earlier step as {{name}}" also
 * writes that shape here, and `ctx.variables['{{jobsData}}']` is a variable
 * literally named with braces — so a whole-value reference is unwrapped.
 */
const BARE_VARIABLE_NAME_KEYS: readonly string[] = ['varSourceName', 'variableName']

/**
 * The parameters one row carries. A named operator whose `data` is missing or
 * unreadable still lands: the catalog defaults apply and the missing-parameter
 * row names the gap, which is what the prompt promises the model ("omit what
 * you are unsure of — the editor reports anything still missing").
 */
function proposalDataOf(value: unknown): Record<string, unknown> {
  let source = value
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source) as unknown
    } catch {
      return {}
    }
  }
  const data = sanitizeNodeData(source) ?? {}
  for (const key of BARE_VARIABLE_NAME_KEYS) {
    const raw = data[key]
    if (typeof raw !== 'string') continue
    const match = /^\s*\{\{\s*([^{}]+?)\s*\}\}\s*$/.exec(raw)
    if (match) data[key] = match[1]
  }
  return data
}

/**
 * The character at `index`, or '' past the end. Extensions target modern V8, but
 * indexing a string must not produce undefined into a comparison chain.
 */
function charAt(text: string, index: number): string {
  return index >= 0 && index < text.length ? text[index]! : ''
}

/**
 * The end (exclusive) of the JSON object/array starting at `index`, or -1 when it
 * is not closed. Strings and their escapes are skipped, so a `}` inside a selector
 * or a sentence cannot end the scan early (and a mid-string brace cannot start it).
 */
function balancedEndOf(text: string, index: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let cursor = index; cursor < text.length; cursor += 1) {
    const char = text[cursor]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{' || char === '[') depth += 1
    else if (char === '}' || char === ']') {
      depth -= 1
      if (depth === 0) return cursor + 1
      if (depth < 0) return -1
    }
  }
  return -1
}

/**
 * Rewrites one model-shaped JSON body into strict JSON, touching nothing inside a
 * string literal: curly quotes become `"`, `//` and block comments are removed,
 * and a comma before a closing bracket is dropped. Models hand-write large schema
 * examples, and these three slips are what `JSON.parse` refuses.
 */
function repairJsonBody(body: string): string {
  let out = ''
  let inString = false
  let escaped = false
  // A comma is kept optimistically and taken back if the next significant char
  // closes the object/array — that is what a trailing comma is.
  let pendingComma = false
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!
    if (inString) {
      if (escaped) {
        out += char
        escaped = false
      } else if (char === '\\') {
        out += char
        escaped = true
      } else if (char === '"' || char === '”' || char === '“') {
        out += '"'
        inString = false
      } else out += char
      continue
    }
    const next = charAt(body, index + 1)
    if (char === '/' && next === '/') {
      // Skip to the newline, not past it: the loop's own step lands on it.
      while (index + 1 < body.length && charAt(body, index + 1) !== '\n') index += 1
      continue
    }
    if (char === '/' && next === '*') {
      index += 2
      while (index + 1 < body.length && !(body[index] === '*' && body[index + 1] === '/')) {
        index += 1
      }
      index += 1
      continue
    }
    if (char === '"' || char === '“' || char === '”') {
      inString = true
      out += '"'
      pendingComma = false
      continue
    }
    if (char === ',') {
      pendingComma = true
      out += char
      continue
    }
    if (char === '}' || char === ']') {
      // Trailing comma: take the comma (and the whitespace after it) back.
      if (pendingComma) out = out.replace(/,\s*$/, '')
      pendingComma = false
      out += char
      continue
    }
    if (!/\s/.test(char)) pendingComma = false
    out += char
  }
  return out
}

/**
 * The JSON object an answer carries, read the way models actually write it.
 *
 * Order matters: a ```json fence is the strongest signal the model gave, so it
 * wins over anything in the prose around it. Otherwise the scan is
 * bracket-balanced and returns the FIRST object that closes, and the first one
 * that parses — a prose example (`use the {reply, ops} shape`) is balanced but
 * not JSON, so it is stepped over instead of corrupting the slice the old
 * first-`{`-to-last-`}` read took.
 *
 * Each candidate is tried verbatim first and then through {@link repairJsonBody};
 * `text` is never modified, so the caller can keep the model's own words.
 */
export function jsonObjectFromModelAnswer(text: string): Record<string, unknown> | null {
  const cleaned = unwrapFencedAnswer(stripThinkBlocks(text))
  const parsedOf = (candidate: string): Record<string, unknown> | null => {
    for (const attempt of [candidate, repairJsonBody(candidate)]) {
      try {
        const value = JSON.parse(attempt) as unknown
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          return value as Record<string, unknown>
        }
      } catch {
        // Next spelling; the caller decides what an unreadable answer means.
      }
    }
    return null
  }

  for (const fence of cleaned.matchAll(/```[ \t]*(?:json|JSON)?[ \t]*\r?\n([\s\S]*?)(?:```|$)/g)) {
    const body = fence[1]
    if (body === undefined) continue
    const start = body.indexOf('{')
    if (start < 0) continue
    const end = balancedEndOf(body, start)
    const parsed = parsedOf(end > 0 ? body.slice(start, end) : body.slice(start))
    if (parsed) return parsed
  }

  for (let index = 0; index < cleaned.length; index += 1) {
    if (cleaned[index] !== '{') continue
    const end = balancedEndOf(cleaned, index)
    // An unclosed object (an answer cut at the provider's cap) is the last
    // candidate: the repair pass may still close it, and nothing after it can.
    const candidate = end > 0 ? cleaned.slice(index, end) : cleaned.slice(index)
    const parsed = parsedOf(candidate)
    if (parsed) return parsed
    if (end < 0) break
    index = end - 1
  }
  return null
}

/**
 * Read the model's answer back. Nothing is trusted: ids outside the offer (and
 * rows past the cap) are dropped and reported, and every parameter object is
 * sanitized by the same gate AI Fix uses, which also strips the `__workflowAi`
 * namespace so the model cannot forge the provenance marker.
 *
 * The row SHAPE is read tolerantly, because a shape mistake used to lose the
 * whole step while the reply still claimed success: a lone row, a JSON-encoded
 * list and a differently spelled offered id are understood, and a named
 * operator with unusable parameters lands on its defaults so the missing-parameter
 * row can name the gap. An `action` that names nothing lands as `append` with a
 * note — it only decides where one chain goes, while the operators are the
 * substance. What is still refused: text with no JSON object in it at all, and
 * an `ops` answer with no usable operation left.
 */
export function parseOperatorAdviseReply(
  text: string,
  offeredBlockIds: readonly string[],
  maxOperators: number = OPERATOR_ADVISE_MAX_OPERATORS,
): OperatorAdviseReply | null {
  const parsed = jsonObjectFromModelAnswer(text)
  if (!parsed) return null

  const rawAction = parsed['action']
  const action: OperatorAction =
    rawAction === 'prepend' || rawAction === 'edit' || rawAction === 'replace'
      ? rawAction
      : 'append'
  // The steps are the substance; `action` only decides where one chain lands.
  // Refusing a whole answer over a word the model got wrong is what the user read
  // as "the answer was not readable", so it lands as append and is reported.
  const actionFallback =
    action === 'append' && rawAction !== undefined && rawAction !== null && rawAction !== 'append'
      ? String(rawAction).slice(0, 40)
      : undefined

  const allowed = new Set(offeredBlockIds)
  const proposals: OperatorProposal[] = []
  const rejected: string[] = []
  const rows = proposalRowsOf(parsed['proposals'])
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const rawBlockId = (row as Record<string, unknown>)['blockId']
    if (typeof rawBlockId !== 'string' || rawBlockId.trim() === '') {
      rejected.push(typeof rawBlockId === 'string' ? rawBlockId : '(malformed row)')
      continue
    }
    const blockId = resolveOfferedBlockId(rawBlockId, allowed)
    if (!blockId) {
      rejected.push(rawBlockId.trim())
      continue
    }
    const rationale = (row as Record<string, unknown>)['rationale']
    proposals.push({
      blockId,
      data: proposalDataOf((row as Record<string, unknown>)['data']),
      rationale: typeof rationale === 'string' ? rationale.trim() : '',
    })
  }
  const kept = proposals.slice(0, maxOperators)
  if (proposals.length > kept.length) {
    rejected.push(...proposals.slice(maxOperators).map((proposal) => proposal.blockId))
  }
  // Applying the usable operations is all-or-nothing (an insert and a patch that
  // disagree would need the canvas mid-flight); READING the list is row-level, so
  // one row the shape gate cannot place does not throw away the rest. `undefined`
  // means "not an ops answer"; `null` means "an ops answer nothing survived in".
  const rawOps = parsed['ops']
  const read = parseOperatorEditOps(rawOps, offeredBlockIds, maxOperators, parsed)
  if (rawOps !== undefined && read === null) return null
  if (read) rejected.push(...read.rejected)

  const reply = typeof parsed['reply'] === 'string' ? parsed['reply'].trim() : ''
  return {
    reply,
    action,
    proposals: kept,
    rejected,
    ...(read?.ops ? { ops: read.ops } : {}),
    ...(actionFallback !== undefined ? { actionFallback } : {}),
  }
}

/**
 * Reads an answer's `ops` array.
 *
 * Ids come from the model and are validated against the graph LATER (the editor
 * owns the live canvas); what is checked here is the closed-world part: the
 * operators must be ones this build offered, a side is `before`/`after`, and a
 * patch names a node id. `undefined` means "not an ops answer".
 *
 * Row-level tolerance: an `insert` that names no anchor falls back to the
 * answer's own `selectedNodeId`/`anchorNodeId`, and a missing side is `after` —
 * the chain lands where the user's selection said, not nowhere. A row that is
 * still unusable is DROPPED and reported, so one bad row cannot cost the others
 * (`null` is returned only when nothing usable is left). What stays fatal: an
 * operation kind this build does not have, `ops` that is not a list, and a
 * `patch` naming no step — those are not shape slips but a different answer.
 */
function parseOperatorEditOps(
  raw: unknown,
  offeredBlockIds: readonly string[],
  maxOperators: number,
  answer: Record<string, unknown>,
): { ops: OperatorEditOp[]; rejected: string[] } | null | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length === 0) return null
  const allowed = new Set(offeredBlockIds)
  const ops: OperatorEditOp[] = []
  const rejected: string[] = []
  const namedId = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
  // The model says which step it means once at the top of the answer; a row that
  // only wrote `kind` is still answering about that step.
  const answeredAnchor = namedId(answer['anchorNodeId']) || namedId(answer['selectedNodeId'])
  for (let rowIndex = 0; rowIndex < raw.length; rowIndex += 1) {
    const row = raw[rowIndex]
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      return null
    }
    const record = row as Record<string, unknown>
    const proposals: OperatorProposal[] = []
    for (const proposalRow of proposalRowsOf(record['proposals'])) {
      if (!proposalRow || typeof proposalRow !== 'object' || Array.isArray(proposalRow)) continue
      const rawBlockId = (proposalRow as Record<string, unknown>)['blockId']
      if (typeof rawBlockId !== 'string') continue
      const blockId = resolveOfferedBlockId(rawBlockId, allowed)
      if (!blockId) continue
      const rationale = (proposalRow as Record<string, unknown>)['rationale']
      proposals.push({
        blockId,
        data: proposalDataOf((proposalRow as Record<string, unknown>)['data']),
        rationale: typeof rationale === 'string' ? rationale.trim() : '',
      })
    }
    // The row's own position in the answer, so the message points at what the
    // model actually wrote rather than at the surviving list.
    const drop = (why: string): void => {
      rejected.push(`ops[${rowIndex}]: ${why}`)
    }
    const kind = record['kind']
    // A kind this build does not have is a different answer, not a shape slip —
    // checked before anything is dropped, so it can never be tolerated away.
    if (kind !== 'insert' && kind !== 'patch' && kind !== 'move' && kind !== 'delete') {
      return null
    }
    // `move` and `delete` re-place or remove a step that already exists, so they
    // carry no operator rows; every other kind needs at least one.
    if (kind !== 'move' && kind !== 'delete' && proposals.length === 0) {
      drop('no usable operator row')
      continue
    }
    if (kind === 'insert') {
      const anchorNodeId = namedId(record['anchorNodeId']) || answeredAnchor
      const side = record['side'] === 'before' ? 'before' : 'after'
      if (anchorNodeId === '') {
        drop('insert without a usable anchor')
        continue
      }
      ops.push({ kind: 'insert', anchorNodeId, side, proposals: proposals.slice(0, maxOperators) })
      continue
    }
    if (kind === 'patch') {
      const nodeId = namedId(record['nodeId'])
      if (nodeId === '') return null
      const action = record['action']
      if (action !== 'edit' && action !== 'replace') {
        drop('patch action is neither edit nor replace')
        continue
      }
      ops.push({ kind: 'patch', nodeId, action, proposals: proposals.slice(0, maxOperators) })
      continue
    }
    if (kind === 'move') {
      const nodeId = namedId(record['nodeId'])
      const anchorNodeId = namedId(record['anchorNodeId'])
      const side = record['side'] === 'before' ? 'before' : 'after'
      if (nodeId === '' || anchorNodeId === '') {
        drop('move without both a step and an anchor')
        continue
      }
      // A move carries no operator rows: it re-places a step that already exists.
      ops.push({ kind: 'move', nodeId, anchorNodeId, side })
      continue
    }
    if (kind === 'delete') {
      const nodeId = namedId(record['nodeId'])
      if (nodeId === '') {
        drop('delete without a step')
        continue
      }
      ops.push({ kind: 'delete', nodeId, reconnect: record['reconnect'] !== false })
    }
  }
  if (ops.length === 0) return null
  return { ops, rejected }
}

/** Parameters worth showing the model: scalars the user can read off the node.
 *  Secret-named ones are masked — this text becomes part of a prompt, and a step
 *  that types a password must not hand it to the model provider. */
function scalarParamsOf(node: WorkflowNode): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node.data)) {
    if (key === 'blockId' || key === 'description' || key.startsWith('__')) continue
    if (value === '' || value === null || value === undefined) continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      params[key] = isSecretKey(key) ? MASK : value
    }
  }
  return params
}

/**
 * Which loop (if any) each node's BODY contains it.
 *
 * A loop runs the path its normal output leads to, and that path ends at its
 * loop-breakpoint: everything reachable from the body start WITHOUT crossing the
 * breakpoint's own output is inside. This is what tells `{{loopItem}}` apart from
 * a variable that only exists before the loop.
 */
function loopBodyMembership(graph: SuggestionGraph): Map<string, string> {
  const owner = new Map<string, string>()
  const nextOf = new Map<string, string[]>()
  for (const edge of graph.edges) {
    if (isFallbackHandle(edge.sourceHandle)) continue
    const list = nextOf.get(edge.source) ?? []
    list.push(edge.target)
    nextOf.set(edge.source, list)
  }
  for (const loop of graph.nodes) {
    const blockId = blockIdOf(loop)
    if (!LOOP_BODY_BLOCKS.has(blockId)) continue
    const start = (nextOf.get(loop.id) ?? []).find((target) => target !== loop.id)
    if (!start) continue
    const queue = [start]
    const seen = new Set<string>()
    while (queue.length > 0) {
      const id = queue.shift() as string
      if (id === loop.id || seen.has(id)) continue
      seen.add(id)
      if (!owner.has(id)) owner.set(id, loop.id)
      const node = graph.nodes.find((candidate) => candidate.id === id)
      // The breakpoint's own output leaves the loop; that is where the body ends.
      if (node && blockIdOf(node) === 'loop-breakpoint') continue
      queue.push(...(nextOf.get(id) ?? []))
    }
  }
  return owner
}

/** Variables a step can read where it stands: what runs before it, plus the loop
 *  variables only when it is inside that loop's body. */
function visibleVariablesOf(
  graph: SuggestionGraph,
  node: WorkflowNode,
  producedBy: Map<string, string[]>,
  inLoop: Map<string, string>,
): string[] {
  const names = new Set<string>()
  const previous = new Map<string, string[]>()
  for (const edge of graph.edges) {
    if (isFallbackHandle(edge.sourceHandle)) continue
    const list = previous.get(edge.target) ?? []
    list.push(edge.source)
    previous.set(edge.target, list)
  }
  const queue = [...(previous.get(node.id) ?? [])]
  const seen = new Set<string>([node.id])
  while (queue.length > 0 && seen.size < 200) {
    const id = queue.shift() as string
    if (seen.has(id)) continue
    seen.add(id)
    for (const name of producedBy.get(id) ?? []) names.add(name)
    queue.push(...(previous.get(id) ?? []))
  }
  const loopId = inLoop.get(node.id)
  if (loopId) {
    names.add('loopItem')
    names.add('loopIndex')
  }
  return [...names]
}

/** Blocks whose normal output is a loop BODY. */
const LOOP_BODY_BLOCKS = new Set(['loop-data', 'loop-elements', 'repeat-task', 'while-loop'])

/**
 * The canvas as text the model can reason about: step order, operator, filled
 * parameters, and the variable names each step publishes. This is what lets it
 * append in the right place and stop re-proposing an operator that is already there.
 * `selectedNodeId` is called out because the chain lands after that step.
 */
export function operatorDigestOf(graph: SuggestionGraph, selectedNodeId?: string): string {
  const ordered = chainOrderOf(graph)
  const producedBy = new Map(graph.nodes.map((node) => [node.id, producedVariableNames(node)]))
  const inLoop = loopBodyMembership(graph)
  const line = (node: WorkflowNode, index: string): string => {
    const params = scalarParamsOf(node)
    const produced = producedVariableNames(node)
    const parts = [`${index}. [${node.id}] ${blockIdOf(node)}`]
    if (Object.keys(params).length > 0) parts.push(capModelPayload(params, 160))
    if (produced.length > 0) parts.push(`-> {{${produced.join(', ')}}}`)
    // Where the step stands decides what it may read: a `{{loopItem}}` outside the
    // loop's body is not a value, it is a literal, and the workflow would submit
    // the braces themselves.
    const visible = visibleVariablesOf(graph, node, producedBy, inLoop)
    if (visible.length > 0) parts.push(`see: {{${visible.slice(0, 8).join(', ')}}}`)
    if (node.id === selectedNodeId) parts.push('<< selected')
    return parts.join(' ')
  }
  const main = ordered.map((node, index) => line(node, String(index + 1)))
  // The ordered list is not the whole graph: branches, loop bodies and steps the
  // user has not wired yet never show up in it. The wiring below names both ends
  // of every line, which is what makes those reachable by id.
  const wired = new Set(graph.edges.flatMap((edge) => [edge.source, edge.target]))
  const unwired = graph.nodes.filter((node) => !wired.has(node.id))
  const wiring = graph.edges
    .slice(0, OPERATOR_DIGEST_MAX_EDGES)
    .map((edge) => `[${edge.source}] ${edge.sourceHandle ?? 'next'} -> [${edge.target}]`)
  const truncated = graph.edges.length > OPERATOR_DIGEST_MAX_EDGES
  return [
    ...main,
    ...(wiring.length > 0 ? ['', 'Wiring (source handle -> target):', ...wiring] : []),
    ...(truncated ? [`(wiring truncated at ${OPERATOR_DIGEST_MAX_EDGES} lines)`] : []),
    ...(unwired.length > 0
      ? ['', `Not wired to anything yet: ${unwired.map((node) => `[${node.id}]`).join(', ')}`]
      : []),
  ].join('\n')
}

/** One node's parameters as an in-place edit sees them: every key, not only the
 *  scalars, because a `forms` step's settings are nested. Secret-named values
 *  are masked and long strings capped — this text goes to the model provider. */
function paramsForModel(node: WorkflowNode): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node.data)) {
    if (key === 'blockId' || key.startsWith('__') || value === undefined) continue
    if (isSecretKey(key)) params[key] = MASK
    else if (typeof value === 'string') params[key] = redactText(value)
    else params[key] = value
  }
  return params
}

/**
 * The selected step as a spec the model can edit against: operator id, display
 * name, every current parameter and the variables it publishes. Empty when
 * nothing is selected, and the prompt then offers no in-place action.
 */
export function selectedOperatorSpecOf(graph: SuggestionGraph, nodeId: string | undefined): string {
  const node = nodeId ? graph.nodes.find((candidate) => candidate.id === nodeId) : undefined
  if (!node) return ''
  const produced = producedVariableNames(node)
  const parts = [blockIdOf(node), node.label, capModelPayload(paramsForModel(node), 700)]
  if (produced.length > 0) parts.push(`-> {{${produced.join(', ')}}}`)
  return parts.filter(Boolean).join(' ')
}

/** The catalog shape the port authority reads for a graph node. */
function portSourceOf(blockId: string): BlockPortSource {
  const block = BLOCK_BY_ID.get(blockId)
  return block ? { id: block.id, inputs: block.inputs, outputs: block.outputs } : { id: blockId }
}

/** The output handle a node's normal continuation leaves from. */
function normalOutputHandleOfNode(node: WorkflowNode): string {
  return normalOutputHandleOf(portSourceOf(blockIdOf(node)), node.data)
}

/** The edges that carry the main line: neither an error fallback nor a loop-back. */
function normalOutgoing(graph: SuggestionGraph): Map<string, WorkflowEdge[]> {
  const loopBacks = loopBackEdgeIds(graph.edges)
  const outgoing = new Map<string, WorkflowEdge[]>()
  for (const edge of graph.edges) {
    if (isFallbackHandle(edge.sourceHandle) || loopBacks.has(edge.id)) continue
    const list = outgoing.get(edge.source)
    if (list) list.push(edge)
    else outgoing.set(edge.source, [edge])
  }
  return outgoing
}

/**
 * The edges that feed the main line INTO a node — the mirror of
 * {@link normalOutgoing}. A loop-back is excluded for the same reason, and so is
 * an edge that leaves an error fallback: it is not the line that runs into the
 * step, it is what happens when the step before it failed.
 */
function normalIncoming(graph: SuggestionGraph): Map<string, WorkflowEdge[]> {
  const loopBacks = loopBackEdgeIds(graph.edges)
  const incoming = new Map<string, WorkflowEdge[]>()
  for (const edge of graph.edges) {
    if (isFallbackHandle(edge.sourceHandle) || loopBacks.has(edge.id)) continue
    const list = incoming.get(edge.target)
    if (list) list.push(edge)
    else incoming.set(edge.target, [edge])
  }
  return incoming
}

/**
 * Steps grouped by how far they sit from the entry: breadth-first from every
 * node nothing feeds (the trigger, and any node the user dropped without wiring
 * it), following only the main-line edges.
 */
function levelsOf(graph: SuggestionGraph): WorkflowNode[][] {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]))
  const outgoing = normalOutgoing(graph)
  const fed = new Set(graph.edges.map((edge) => edge.target))
  const levels: WorkflowNode[][] = []
  const seen = new Set<string>()
  let level = graph.nodes.filter((node) => !fed.has(node.id))
  if (level.length === 0 && graph.nodes.length > 0) level = [...graph.nodes]
  while (level.length > 0) {
    const current: WorkflowNode[] = []
    const next: WorkflowNode[] = []
    for (const node of level) {
      if (seen.has(node.id)) continue
      seen.add(node.id)
      current.push(node)
      for (const edge of outgoing.get(node.id) ?? []) {
        const child = byId.get(edge.target)
        if (child && !seen.has(child.id)) next.push(child)
      }
    }
    if (current.length === 0) break
    levels.push(current)
    level = next
  }
  return levels
}

/**
 * Nodes in control-flow order: the main line from the entry outwards, then
 * anything the walk could not reach, in the order the canvas holds it.
 */
export function chainOrderOf(graph: SuggestionGraph): WorkflowNode[] {
  const levels = levelsOf(graph)
  const ordered = levels.flat()
  const reached = new Set(ordered.map((node) => node.id))
  return [...ordered, ...graph.nodes.filter((node) => !reached.has(node.id))]
}

/**
 * The node new work should follow: a node of the deepest level, i.e. the end of
 * the main line. The deepest level is always a leaf with respect to the normal
 * edges — a continuation would sit one level further — so appending after it can
 * never cut in front of a step the user already wired. Ties keep the LAST node of
 * that level: the rightmost branch the flow reached most recently.
 */
export function tailNodeOf(graph: SuggestionGraph): WorkflowNode | undefined {
  const levels = levelsOf(graph)
  const deepest = levels[levels.length - 1]
  return deepest?.[deepest.length - 1]
}

/** The handle a node's incoming main line hangs on. */
function inputHandleOfNode(node: WorkflowNode): string | undefined {
  return inputHandleOf(portSourceOf(blockIdOf(node)))
}

/** The canvas exactly as it was, for a batch that places nothing. */
function untouchedChainPatch(graph: SuggestionGraph): OperatorChainPatch {
  return {
    added: [],
    edges: graph.edges.map((edge) => ({ ...edge })),
    skipped: [],
    missing: [],
  }
}

/** A batch's own nodes and links, before any of them is wired into the flow. */
interface BuiltChain {
  added: WorkflowNode[]
  /** The links between the new nodes, in execution order. */
  inner: WorkflowEdge[]
  skipped: string[]
  missing: OperatorMissingParams[]
  /** Where the flow enters the chain. */
  headInput?: string
  /** Where the chain hands the flow back. */
  tailOutput?: string
}

/**
 * Turn the accepted proposals into nodes plus the links between them — the part
 * every placement shares, whether the chain goes after a step or in front of one.
 *
 * Each node steps away from the anchor by `stepX` (right for after, left for
 * before) and is pushed clear of what the canvas already holds, and the next step
 * is measured from where that one actually landed rather than from the ideal
 * spacing. An operator this build cannot run is skipped and NAMED, and the chain
 * closes over the gap so the rest still executes in order.
 *
 * Parameters are the model's, sanitized by AI Fix's gate; catalog defaults show
 * through whatever it did not author, exactly as a hand-dragged node would get
 * them.
 */
function buildChain(
  proposals: readonly OperatorProposal[],
  context: {
    newId: () => string
    occupied: WorkflowNode[]
    from: { x: number; y: number }
    stepX: number
  },
): BuiltChain {
  const added: WorkflowNode[] = []
  const inner: WorkflowEdge[] = []
  const skipped: string[] = []
  const missing: OperatorMissingParams[] = []
  let previous = context.from
  let previousId: string | undefined
  let previousHandle: string | undefined
  let headInput: string | undefined
  for (const proposal of proposals) {
    const block = BLOCK_BY_ID.get(proposal.blockId)
    if (!block || !aiLandingAllowed(block.id)) {
      skipped.push(block?.name ?? proposal.blockId)
      continue
    }
    const data = operatorDataOfProposal(block.id, proposal.data)
    const position = placeClearOfNodes(
      { x: previous.x + context.stepX, y: previous.y },
      context.occupied,
    )
    const node: WorkflowNode = { id: context.newId(), label: block.name, position, data }
    context.occupied.push(node)
    if (previousId !== undefined && previousHandle !== undefined) {
      inner.push({
        id: context.newId(),
        source: previousId,
        sourceHandle: previousHandle,
        target: node.id,
        targetHandle: inputHandleOf(block),
      })
    }
    if (headInput === undefined) headInput = inputHandleOf(block)
    added.push(node)
    previous = position
    previousId = node.id
    previousHandle = normalOutputHandleOfNode(node)
    missing.push(...missingParameterProblems(block.id, data))
  }
  return {
    added,
    inner,
    skipped,
    missing,
    ...(headInput !== undefined ? { headInput } : {}),
    ...(previousHandle !== undefined ? { tailOutput: previousHandle } : {}),
  }
}

/**
 * Point one existing edge at a different end, leaving every other edge untouched.
 * Both placements do this to the single flow edge they borrow: appending moves
 * its source onto the chain's tail, prepending moves its target onto the chain's
 * head.
 */
function rewireEdge(
  edges: WorkflowEdge[],
  edgeId: string,
  end: Partial<Pick<WorkflowEdge, 'source' | 'sourceHandle' | 'target' | 'targetHandle'>>,
): WorkflowEdge[] {
  return edges.map((edge) => (edge.id === edgeId ? { ...edge, ...end } : edge))
}

/** The undo record for the edge a splice moved: its id and both original ends. */
function splicedEdgeOf(edge: WorkflowEdge): OperatorSplicedEdge {
  return {
    id: edge.id,
    source: edge.source,
    ...(edge.sourceHandle === undefined ? {} : { sourceHandle: edge.sourceHandle }),
    target: edge.target,
    ...(edge.targetHandle === undefined ? {} : { targetHandle: edge.targetHandle }),
  }
}

/**
 * Land the assistant's operators on the canvas graph, as a pure patch.
 *
 * The chain is spliced, not stapled: when the anchor already continues to a next
 * step, that one edge moves to the end of the new chain, so the inserted steps run
 * in the middle of the flow where the user meant them. An anchor with SEVERAL
 * normal continuations is a branch point, and picking one of its branches to
 * rewrite would silently reroute a path the user did not choose — so the whole
 * batch is refused and the UI says so. Fallback ports are never touched (they are
 * the error path), and only the anchor's FIRST normal edge is taken over.
 *
 * With no anchor named the chain goes to the end of the main line, which is the
 * one placement that can never cut in front of anything the user wired.
 */
export function appendOperatorChain(
  graph: SuggestionGraph,
  proposals: readonly OperatorProposal[],
  options: OperatorChainOptions,
): OperatorChainPatch {
  if (proposals.length === 0) return untouchedChainPatch(graph)

  const anchor = options.anchorNodeId
    ? graph.nodes.find((node) => node.id === options.anchorNodeId)
    : tailNodeOf(graph)
  if (!anchor) {
    return {
      ...untouchedChainPatch(graph),
      problem: options.anchorNodeId ? 'unknown-anchor' : 'empty-graph',
    }
  }

  const outgoing = normalOutgoing(graph).get(anchor.id) ?? []
  if (outgoing.length > 1) {
    return { ...untouchedChainPatch(graph), problem: 'branch-anchor', anchorNodeId: anchor.id }
  }
  const continuation = outgoing[0]

  const chain = buildChain(proposals, {
    newId: options.newId,
    occupied: [...graph.nodes],
    from: anchor.position,
    stepX: NODE_INSERT_GAP,
  })
  const placed = chain.added[0]
  const tail = chain.added[chain.added.length - 1]
  const edgeList = graph.edges.map((edge) => ({ ...edge }))
  if (placed && tail) {
    edgeList.push({
      id: options.newId(),
      source: anchor.id,
      sourceHandle: continuation?.sourceHandle ?? normalOutputHandleOfNode(anchor),
      target: placed.id,
      targetHandle: chain.headInput,
    })
    edgeList.push(...chain.inner)
  }

  // The step the anchor used to continue to now continues from the END of the new
  // chain. Re-hanging it on the first node would branch the flow the user wired.
  const borrowed = continuation && placed && tail ? continuation : undefined
  const edges =
    borrowed && tail
      ? rewireEdge(edgeList, borrowed.id, { source: tail.id, sourceHandle: chain.tailOutput })
      : edgeList

  return {
    added: chain.added,
    edges,
    anchorNodeId: anchor.id,
    skipped: chain.skipped,
    missing: chain.missing,
    ...(borrowed ? { splicedEdge: splicedEdgeOf(borrowed) } : {}),
  }
}

/**
 * Land the assistant's operators IN FRONT of the step the user selected.
 *
 * The same splice as {@link appendOperatorChain}, read from the other side: the
 * one path that arrives at the anchor is cut, the chain is wired into it, and the
 * anchor runs whatever the chain leaves. Placement never falls back to a guessed
 * anchor — "before" only has a meaning for the step that was picked — and the
 * refusals mirror the append's: nothing precedes the entry point, an unwired node
 * has no front, and a step several paths arrive at is a join, where choosing
 * which feed to rewrite is not ours to make.
 */
export function prependOperatorChain(
  graph: SuggestionGraph,
  proposals: readonly OperatorProposal[],
  options: OperatorChainOptions,
): OperatorChainPatch {
  if (proposals.length === 0) return untouchedChainPatch(graph)

  const anchor = options.anchorNodeId
    ? graph.nodes.find((node) => node.id === options.anchorNodeId)
    : undefined
  if (!anchor) return { ...untouchedChainPatch(graph), problem: 'unknown-anchor' }
  if (blockIdOf(anchor) === TRIGGER_BLOCK_ID) {
    return {
      ...untouchedChainPatch(graph),
      problem: 'prepend-entry-point',
      anchorNodeId: anchor.id,
    }
  }

  const incoming = normalIncoming(graph).get(anchor.id) ?? []
  if (incoming.length === 0) {
    return {
      ...untouchedChainPatch(graph),
      problem: 'prepend-no-incoming',
      anchorNodeId: anchor.id,
    }
  }
  if (incoming.length > 1) {
    return { ...untouchedChainPatch(graph), problem: 'join-anchor', anchorNodeId: anchor.id }
  }
  const feed = incoming[0] as WorkflowEdge

  const chain = buildChain(proposals, {
    newId: options.newId,
    occupied: [...graph.nodes],
    from: anchor.position,
    stepX: -NODE_INSERT_GAP,
  })
  const edgeList = graph.edges.map((edge) => ({ ...edge }))
  const placed = chain.added[0]
  const tail = chain.added[chain.added.length - 1]
  if (!placed || !tail) {
    return {
      added: [],
      edges: edgeList,
      anchorNodeId: anchor.id,
      skipped: chain.skipped,
      missing: chain.missing,
    }
  }

  edgeList.push(...chain.inner)
  edgeList.push({
    id: options.newId(),
    source: tail.id,
    sourceHandle: chain.tailOutput,
    target: anchor.id,
    targetHandle: inputHandleOfNode(anchor),
  })
  // The path that used to arrive at the anchor now feeds the head of the chain.
  const edges = rewireEdge(edgeList, feed.id, {
    target: placed.id,
    targetHandle: chain.headInput,
  })

  return {
    added: chain.added,
    edges,
    anchorNodeId: anchor.id,
    skipped: chain.skipped,
    missing: chain.missing,
    splicedEdge: splicedEdgeOf(feed),
  }
}

/**
 * One edit an answer may carry. `insert` names an ANCHOR and a side; `patch`
 * names the step itself. The model names nodes by id (the digest prints one per
 * line), never "the selected one" — position is a parameter, not a UI state.
 */
export type OperatorEditOp =
  | {
      kind: 'insert'
      anchorNodeId: string
      side: 'after' | 'before'
      proposals: OperatorProposal[]
    }
  | {
      kind: 'patch'
      nodeId: string
      action: OperatorNodeAction
      proposals: OperatorProposal[]
    }
  /** Re-place an existing step relative to an anchor, carrying its wiring with it. */
  | {
      kind: 'move'
      nodeId: string
      anchorNodeId: string
      side: 'after' | 'before'
    }
  /** Remove a step; `reconnect` stitches the two neighbours it sat between. */
  | { kind: 'delete'; nodeId: string; reconnect: boolean }

/** Why one operation in an answer could not be applied. */
export type OperatorEditProblemKind =
  | OperatorChainProblem
  | OperatorTargetProblem
  /** Move/delete left a downstream step reading a variable nothing produces now. */
  | 'dangling-reference'
  /** The change would leave a loop with no exit: nothing after it could run. */
  | 'loop-exit-missing'
  /** The change would take a loop-breakpoint out of the body it ends. */
  | 'breakpoint-outside-loop'
  /** Moving the entry point is never legal: nothing runs before the trigger. */
  | 'move-entry-point'
  /** The move would put a step inside its own downstream (a cycle). */
  | 'move-cycle'
  /** Deleting the entry point would leave a workflow with no start. */
  | 'delete-entry-point'
  /** The operation's chain placed nothing (every row was refused). */
  | 'nothing-to-place'
  /** The answer carried no operations at all. */
  | 'no-operations'

export interface OperatorEditProblem {
  /** Position of the operation in the answer, 0-based; -1 when the answer as a
   *  whole is refused by the post-check (e.g. a dangling reference). */
  index: number
  problem: OperatorEditProblemKind
  /** The step that reads a variable nothing produces any more. */
  nodeId?: string
  /** Those variables, in the order they were found. */
  variables?: string[]
}

export interface OperatorGraphEditResult {
  /** The complete next node list (untouched when `problems` is non-empty). */
  nodes: WorkflowNode[]
  /** The complete next edge list (untouched when `problems` is non-empty). */
  edges: WorkflowEdge[]
  added: WorkflowNode[]
  changed: OperatorParamChange[]
  missing: OperatorMissingParams[]
  pruned: OperatorPrunedPort[]
  splicedEdges: OperatorSplicedEdge[]
  /** Non-empty means NOTHING was applied: the answer is all-or-nothing. */
  problems: OperatorEditProblem[]
}

/** A refused answer: the canvas exactly as it was, with the reason per op. */
function untouchedGraphEdit(
  graph: SuggestionGraph,
  problems: OperatorEditProblem[],
): OperatorGraphEditResult {
  return {
    nodes: graph.nodes.map((node) => ({ ...node })),
    edges: graph.edges.map((edge) => ({ ...edge })),
    added: [],
    changed: [],
    missing: [],
    pruned: [],
    splicedEdges: [],
    problems,
  }
}

/** Every variable name a node's parameters reference through `{{…}}`. */
function referencedVariablesOf(node: WorkflowNode): string[] {
  const names = new Set<string>()
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const reference of referencesIn(value)) names.add(referenceRoot(reference))
      return
    }
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry)
      return
    }
    if (value && typeof value === 'object') {
      for (const entry of Object.values(value as Record<string, unknown>)) walk(entry)
    }
  }
  walk(node.data)
  // A loop-data node names its source in `variableName`, not as a `{{token}}`,
  // so it would otherwise look like it references nothing.
  const loopThrough = node.data['loopThrough']
  const variableName = node.data['variableName']
  if (
    loopThrough === 'variable' &&
    typeof variableName === 'string' &&
    variableName.trim() !== ''
  ) {
    names.add(referenceRoot(variableName.trim()))
  }
  return [...names]
}

/** Everything the graph publishes, as a set of variable names.
 *
 * A loop's `variableName` is the source it READS, not something it produces —
 * counting it here made "delete the producer" look like a no-op, because the
 * consumer itself claimed to be the producer.
 */
function producerNamesOf(nodes: readonly WorkflowNode[]): Set<string> {
  const names = new Set<string>()
  for (const node of nodes) {
    const blockId = blockIdOf(node)
    const isLoop = blockId === 'loop-data' || blockId === 'loop-elements'
    const source =
      isLoop && node.data['loopThrough'] === 'variable'
        ? String(node.data['variableName'] ?? '').trim()
        : ''
    for (const name of producedVariableNames(node)) {
      if (source !== '' && name === source) continue
      names.add(name)
    }
  }
  return names
}

/** Whether `from` can reach `target` along normal edges (a cycle would be new). */
function reachesNode(graph: SuggestionGraph, from: string, target: string): boolean {
  const next = normalOutgoing(graph)
  const queue = [from]
  const seen = new Set<string>()
  while (queue.length > 0) {
    const id = queue.shift() as string
    if (id === target) return true
    if (seen.has(id)) continue
    seen.add(id)
    for (const edge of next.get(id) ?? []) queue.push(edge.target)
  }
  return false
}

/**
 * Moves a step next to an anchor, carrying its wiring: the node's incoming and
 * outgoing normal edges are released, and the same splice rules as an insert
 * place it — after the anchor (between the anchor and its continuation) or in
 * front of it. Refused when the anchor is the node itself, when the move would
 * place a node inside its own downstream (a cycle), or at a branch/join anchor,
 * because choosing which path to cut is the user's call, not a guess.
 */
function moveNodeInGraph(
  graph: SuggestionGraph,
  nodeId: string,
  anchorNodeId: string,
  side: 'after' | 'before',
): { nodes: WorkflowNode[]; edges: WorkflowEdge[] } | { problem: OperatorEditProblemKind } {
  const node = graph.nodes.find((candidate) => candidate.id === nodeId)
  if (!node) return { problem: 'unknown-target' }
  const anchor = graph.nodes.find((candidate) => candidate.id === anchorNodeId)
  if (!anchor) return { problem: 'unknown-target' }
  if (blockIdOf(node) === TRIGGER_BLOCK_ID) return { problem: 'move-entry-point' }
  if (nodeId === anchorNodeId) return { problem: 'move-cycle' }
  if (reachesNode(graph, nodeId, anchorNodeId)) return { problem: 'move-cycle' }

  const outgoing = normalOutgoing(graph)
  const incoming = normalIncoming(graph)
  const outgoingFromNode = outgoing.get(nodeId) ?? []
  if (outgoingFromNode.length > 1) return { problem: 'branch-anchor' }
  const incomingToNode = incoming.get(nodeId) ?? []
  if (side === 'before' && incomingToNode.length > 1) return { problem: 'join-anchor' }
  const incomingToAnchor = incoming.get(anchor.id) ?? []
  const outgoingFromAnchor = outgoing.get(anchor.id) ?? []
  // Moving a step to the place it already occupies is a no-op, not a self-edge.
  if (side === 'after' && outgoingFromAnchor[0]?.target === nodeId) {
    return {
      nodes: graph.nodes.map((candidate) => ({ ...candidate })),
      edges: graph.edges.map((edge) => ({ ...edge })),
    }
  }
  if (side === 'after' && outgoingFromAnchor.length > 1) return { problem: 'branch-anchor' }
  if (side === 'before' && incomingToAnchor.length > 1) return { problem: 'join-anchor' }

  // Release the node: both of its normal edges go, then it is spliced back in.
  const released = new Set<string>([
    ...outgoingFromNode.map((edge) => edge.id),
    ...incomingToNode.map((edge) => edge.id),
  ])
  const edges: WorkflowEdge[] = graph.edges
    .filter((edge) => !released.has(edge.id))
    .map((edge) => ({ ...edge }))
  const nodeOut = normalOutputHandleOfNode(node)
  const nodeIn = inputHandleOfNode(node)
  const linkToNode = (source: string, sourceHandle: string | undefined): WorkflowEdge => ({
    id: `move-${source}-${nodeId}-${edges.length}`,
    source,
    sourceHandle: sourceHandle ?? normalOutputHandleOfNode(anchor),
    target: nodeId,
    ...(nodeIn ? { targetHandle: nodeIn } : {}),
  })

  if (side === 'after') {
    // The anchor's own continuation is what the moved step takes over, so it is
    // re-sourced instead of duplicated; the anchor then feeds the moved step.
    const anchorContinuation = outgoingFromAnchor[0]
    const spliced = edges.map((edge) =>
      anchorContinuation && edge.id === anchorContinuation.id
        ? { ...edge, source: nodeId, sourceHandle: nodeOut }
        : edge,
    )
    spliced.push(linkToNode(anchor.id, normalOutputHandleOfNode(anchor)))
    return { nodes: graph.nodes.map((candidate) => ({ ...candidate })), edges: spliced }
  }

  // In front of the anchor: the edge that fed the anchor now feeds the node, and
  // the node leads into the anchor.
  const feeding = incomingToAnchor[0]
  if (!feeding) return { problem: 'prepend-no-incoming' }
  const front = edges.filter((edge) => edge.id !== feeding.id)
  front.push({
    ...feeding,
    id: `move-${feeding.source}-${nodeId}-${front.length}`,
    target: nodeId,
    ...(nodeIn ? { targetHandle: nodeIn } : { targetHandle: undefined }),
  })
  front.push({
    id: `move-${nodeId}-${anchor.id}-${front.length}`,
    source: nodeId,
    sourceHandle: nodeOut,
    target: anchor.id,
    ...(inputHandleOfNode(anchor) ? { targetHandle: inputHandleOfNode(anchor)! } : {}),
  })
  return { nodes: graph.nodes.map((candidate) => ({ ...candidate })), edges: front }
}

/**
 * Removes a step. With `reconnect` the two neighbours it sat between are joined
 * (only when that is unambiguous: one normal incoming and one normal outgoing
 * edge); otherwise the hole is left for the user to wire. Deleting the entry
 * point is refused.
 */
function deleteNodeFromGraph(
  graph: SuggestionGraph,
  nodeId: string,
  reconnect: boolean,
): { nodes: WorkflowNode[]; edges: WorkflowEdge[] } | { problem: OperatorEditProblemKind } {
  const node = graph.nodes.find((candidate) => candidate.id === nodeId)
  if (!node) return { problem: 'unknown-target' }
  if (blockIdOf(node) === TRIGGER_BLOCK_ID) return { problem: 'delete-entry-point' }
  const incoming = (normalIncoming(graph).get(nodeId) ?? [])[0]
  const outgoing = (normalOutgoing(graph).get(nodeId) ?? [])[0]
  const edges = graph.edges.filter((edge) => edge.source !== nodeId && edge.target !== nodeId)
  if (reconnect && incoming && outgoing) {
    edges.push({
      ...incoming,
      id: `delete-${nodeId}-${edges.length}`,
      target: outgoing.target,
      targetHandle: outgoing.targetHandle,
    })
  }
  return { nodes: graph.nodes.filter((candidate) => candidate.id !== nodeId), edges }
}

/**
 * The structural invariants a landed answer must leave true, checked in ONE
 * place so no caller can add a sixth one somewhere else.
 *
 * Three rounds of "structurally legal, semantically wrong" produced this list —
 * a variable read where it does not exist, a producer deleted under its reader,
 * and now a loop whose exit was moved away. The pattern was the same every time:
 * the operation was validated, the graph it left behind was not.
 */
function graphInvariantProblems(
  before: SuggestionGraph,
  after: SuggestionGraph,
): OperatorEditProblem[] {
  // 1. The entry point must still be there.
  const hadTrigger = before.nodes.some((node) => blockIdOf(node) === TRIGGER_BLOCK_ID)
  const hasTrigger = after.nodes.some((node) => blockIdOf(node) === TRIGGER_BLOCK_ID)
  if (hadTrigger && !hasTrigger) return [{ index: -1, problem: 'delete-entry-point' }]

  const normalOut = normalOutgoing(after)
  const insideBefore = loopBodyMembership(before)
  const insideAfter = loopBodyMembership(after)

  for (const node of after.nodes) {
    if (blockIdOf(node) !== 'loop-breakpoint') continue
    // 2. A breakpoint still ends a body — moved out of it, its loop can never end.
    if (insideBefore.has(node.id) && !insideAfter.has(node.id)) {
      return [{ index: -1, problem: 'breakpoint-outside-loop', nodeId: node.id }]
    }
    // 3. A breakpoint still has a way out — otherwise the loop exits into nothing.
    if ((normalOut.get(node.id) ?? []).length === 0) {
      return [{ index: -1, problem: 'loop-exit-missing', nodeId: node.id }]
    }
  }

  // 4. No downstream step may read a variable this answer stopped producing.
  const producedBefore = producerNamesOf(before.nodes)
  const producedAfter = producerNamesOf(after.nodes)
  const lost = [...producedBefore].filter((name) => !producedAfter.has(name))
  if (lost.length > 0) {
    for (const node of after.nodes) {
      const dangling = referencedVariablesOf(node).filter((name) => lost.includes(name))
      if (dangling.length > 0) {
        return [{ index: -1, problem: 'dangling-reference', nodeId: node.id, variables: dangling }]
      }
    }
  }
  // 5. No cycle: a move refuses to place a step inside its own downstream, which
  // is the only way this answer could create one.
  return []
}

/**
 * Applies an answer's operations to a DRAFT of the graph, in order.
 *
 * Atomic on purpose (spec §R4): every operation runs against the draft, and one
 * that cannot land rejects the WHOLE answer — a half-applied insert/patch pair
 * is worse than a refusal, because the canvas would then look valid while the
 * flow it was meant to create does not exist. Unknown node ids are refused, never
 * resolved by guessing or by falling back to the selection.
 */
export function applyGraphEdits(
  graph: SuggestionGraph,
  ops: readonly OperatorEditOp[],
  newId: () => string,
): OperatorGraphEditResult {
  if (ops.length === 0) return untouchedGraphEdit(graph, [{ index: 0, problem: 'no-operations' }])

  let draft: SuggestionGraph = {
    nodes: graph.nodes.map((node) => ({ ...node })),
    edges: graph.edges.map((edge) => ({ ...edge })),
    ...(graph.trigger ? { trigger: graph.trigger } : {}),
  }
  const added: WorkflowNode[] = []
  const changed: OperatorParamChange[] = []
  const missing: OperatorMissingParams[] = []
  const pruned: OperatorPrunedPort[] = []
  const splicedEdges: OperatorSplicedEdge[] = []

  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index]!
    if (op.kind === 'insert') {
      if (!draft.nodes.some((node) => node.id === op.anchorNodeId)) {
        return untouchedGraphEdit(graph, [{ index, problem: 'unknown-target' }])
      }
      const patch =
        op.side === 'before'
          ? prependOperatorChain(draft, op.proposals, { anchorNodeId: op.anchorNodeId, newId })
          : appendOperatorChain(draft, op.proposals, { anchorNodeId: op.anchorNodeId, newId })
      if (patch.problem) return untouchedGraphEdit(graph, [{ index, problem: patch.problem }])
      if (patch.added.length === 0) {
        return untouchedGraphEdit(graph, [{ index, problem: 'nothing-to-place' }])
      }
      draft = { ...draft, nodes: [...draft.nodes, ...patch.added], edges: patch.edges }
      added.push(...patch.added)
      missing.push(...patch.missing)
      if (patch.splicedEdge) splicedEdges.push(patch.splicedEdge)
      continue
    }

    if (op.kind === 'move') {
      const moved = moveNodeInGraph(draft, op.nodeId, op.anchorNodeId, op.side)
      if ('problem' in moved) return untouchedGraphEdit(graph, [{ index, problem: moved.problem }])
      draft = { ...draft, nodes: moved.nodes, edges: moved.edges }
      continue
    }

    if (op.kind === 'delete') {
      const removed = deleteNodeFromGraph(draft, op.nodeId, op.reconnect)
      if ('problem' in removed)
        return untouchedGraphEdit(graph, [{ index, problem: removed.problem }])
      draft = { ...draft, nodes: removed.nodes, edges: removed.edges }
      continue
    }

    const target = draft.nodes.find((node) => node.id === op.nodeId)
    if (!target) return untouchedGraphEdit(graph, [{ index, problem: 'unknown-target' }])
    const patch = applyOperatorAction(draft, op.nodeId, op.action, op.proposals)
    if (patch.problem) return untouchedGraphEdit(graph, [{ index, problem: patch.problem }])
    draft = { ...draft, nodes: patch.nodes, edges: patch.edges }
    changed.push(...patch.changed)
    missing.push(...patch.missing)
    pruned.push(...patch.pruned)
  }

  // Moving or deleting a step can break the graph in ways that stay legal-looking:
  // the producer goes away under its reader, a breakpoint leaves its body, a loop
  // loses its exit. All of them are checked here, before anything lands.
  if (ops.some((op) => op.kind === 'move' || op.kind === 'delete')) {
    const problems = graphInvariantProblems(graph, draft)
    if (problems.length > 0) return untouchedGraphEdit(graph, [problems[0]!])
  }

  return {
    nodes: draft.nodes,
    edges: draft.edges,
    added,
    changed,
    missing,
    pruned,
    splicedEdges,
    problems: [],
  }
}
