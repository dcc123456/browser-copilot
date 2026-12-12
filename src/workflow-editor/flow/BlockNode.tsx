/**
 * Canvas node renderer — the React port of Automa's BlockBasic/BlockBase.
 *
 * Automa lays blocks out left-to-right: a target handle on the left, the node
 * body (category-colored icon chip + bold name + dim description) and a source
 * handle on the right. Branch blocks render multiple labeled source handles
 * (the conditions block one per configured path plus its fallback,
 * element-exists/loops a fixed pair); blocks with on-error fallback get an extra
 * low-right handle. Disabled blocks gray out; blocks with validation errors
 * show a red alert.
 *
 * @module workflow-editor/flow/BlockNode
 */

import {
  Circle,
  CirclePlay,
  ClipboardCopy,
  Copy,
  Info,
  Pencil,
  Play,
  Settings,
  ToggleLeft,
  ToggleRight,
  Trash2,
  TriangleAlert,
} from 'lucide-react'
import { memo, type ReactNode } from 'react'
import { Handle, Position, type NodeProps } from '@xyflow/react'
import { BlockIcon } from '../../lib/workflow/blocks/icons'
import { Target } from 'lucide-react'
import { nodeAddedByAi, nodeGoalContractOf } from '../../lib/workflow/node-goal-contract'
import { isSingleNodeRunnable } from '../../lib/workflow/operator-class'
import { branchHandlesFor, errorFallbackDrawn } from '../../lib/workflow/block-ports'
import { conditionPathsOf } from '../../lib/workflow/condition-tree'
import { OCR_SUPPORTED } from '../../lib/ocr-support'
import type { BlockCatalogEntry } from '../../lib/workflow/blocks/types'
import { useEditorLocale } from '../locale-context'

/** Callbacks the editor injects so the node's hover toolbar can act on it. */
export interface BlockNodeActions extends Record<string, unknown> {
  onDelete: (id: string) => void
  onDuplicate: (id: string) => void
  /** Copies the block (or selection) to the editor-wide block clipboard, which
   *  another editor window can paste — see flow/node-clipboard. */
  onCopy: (id: string) => void
  onSettings: (id: string) => void
  onEdit: (id: string) => void
  onToggleDisable: (id: string) => void
  /** Toggles `data.$breakpoint` — pauses a testing run before this block. */
  onToggleBreakpoint: (id: string) => void
  /** Runs this node and nothing after it — the single-block test. */
  onRunNode: (id: string) => void
  onRunFromHere: (id: string) => void
}

/** Extra node-data fields the editor stores alongside the Automa block data. */
export interface BlockNodeData extends Record<string, unknown> {
  /** Resolved catalog entry for the block. */
  block: BlockCatalogEntry
  /** The block's `data` payload (selector, url, description, ...). */
  blockData: Record<string, unknown>
  /**
   * The block id exactly as the workflow file had it. Kept on the node because a
   * block this build cannot resolve must not be rewritten to `unknown` on save —
   * `blockData` has the id stripped, so it cannot answer that question.
   */
  blockId?: string
  /** The file's label, used when the block id is unknown here. */
  label?: string
  /** True when a run is currently executing this node. */
  running?: boolean
  /** Outcome from the last run, for the node border tint. */
  runState?: 'done' | 'error'
  /** Why the run gate says this node cannot work; shown as the alert tooltip. */
  blockedReason?: string
  /** Hover-toolbar callbacks, injected by the editor (see App.tsx). */
  actions?: BlockNodeActions
}

/**
 * Hover action toolbar — React port of Automa's `block-menu` (BlockBase.vue).
 * Revealed on node hover; buttons carry the `nodrag` class so React Flow never
 * starts a canvas drag from a toolbar click, and every click stops propagation
 * so the node isn't selected/dragged as a side effect.
 *
 * Exported because the group container renders the same menu with one extra
 * action (see GroupNode) rather than a second copy of it.
 */
export function NodeToolbar({
  id,
  disabled,
  breakpoint,
  actions,
  extra,
  runnable = false,
  editable = true,
}: {
  id: string
  disabled: boolean
  /** Whether the block carries a testing-mode breakpoint. */
  breakpoint?: boolean
  actions?: BlockNodeActions
  /** Node-specific action shown after the standard ones. */
  extra?: ReactNode
  /**
   * Whether this block can be exercised on its own ("run this block only").
   * False for engine-interpreted / placeholder blocks, which have no meaningful
   * single-node execution.
   */
  runnable?: boolean
  /**
   * False for a node whose block this build cannot resolve: there is nothing to
   * edit, toggle or run from it, so it keeps only delete/duplicate instead of
   * offering buttons that open an empty panel.
   */
  editable?: boolean
}) {
  const { t } = useEditorLocale()
  if (!actions) return null
  const stop = (fn: (id: string) => void) => (e: React.MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    fn(id)
  }
  return (
    <div className="wf-node-toolbar nodrag" onPointerDown={(e) => e.stopPropagation()}>
      <button type="button" title={t('nodeDelete')} onClick={stop(actions.onDelete)}>
        <Trash2 size={14} />
      </button>
      <button type="button" title={t('nodeDuplicate')} onClick={stop(actions.onDuplicate)}>
        <Copy size={14} />
      </button>
      {/* Shares the block with every OTHER editor window, unlike duplicate above. */}
      <button type="button" title={t('nodeCopy')} onClick={stop(actions.onCopy)}>
        <ClipboardCopy size={14} />
      </button>
      {editable && (
        <>
          <button type="button" title={t('nodeSettings')} onClick={stop(actions.onSettings)}>
            <Settings size={14} />
          </button>
          <button
            type="button"
            title={disabled ? t('nodeEnable') : t('nodeDisable')}
            onClick={stop(actions.onToggleDisable)}
          >
            {disabled ? <ToggleLeft size={14} /> : <ToggleRight size={14} />}
          </button>
          <button
            type="button"
            title={t('nodeBreakpoint')}
            aria-pressed={breakpoint === true}
            onClick={stop(actions.onToggleBreakpoint)}
          >
            <Circle
              size={14}
              fill={breakpoint ? 'currentColor' : 'none'}
              className={breakpoint ? 'text-err' : undefined}
            />
          </button>
          {runnable && (
            <button type="button" title={t('nodeRunOnly')} onClick={stop(actions.onRunNode)}>
              <CirclePlay size={14} />
            </button>
          )}
          <button type="button" title={t('nodeRunFromHere')} onClick={stop(actions.onRunFromHere)}>
            <Play size={14} />
          </button>
          <button type="button" title={t('nodeEdit')} onClick={stop(actions.onEdit)}>
            <Pencil size={14} />
          </button>
        </>
      )}
      {extra}
    </div>
  )
}

function BlockNodeComponent({ id, data, selected }: NodeProps) {
  const { blockName, bt, t } = useEditorLocale()
  const node = data as unknown as BlockNodeData
  const block = node.block
  if (!block) return null
  const bd = node.blockData ?? {}
  const nodeGoal = nodeGoalContractOf(bd)
  const addedByAi = nodeAddedByAi(bd)
  // Grayed out when the user disabled the block — or in the no-ocr build for
  // OCR-only operators (requiresOcr; execution refuses with an explicit error).
  const disabled = bd.disableBlock === true || (block.requiresOcr === true && !OCR_SUPPORTED)
  const hasFallback = errorFallbackDrawn(bd)
  const displayName = blockName(block.id, block.name)
  const description = typeof bd.description === 'string' ? bd.description : ''
  // A conditions block's shape IS its branch count, so say it on the node.
  const pathCount = block.id === 'conditions' ? conditionPathsOf(bd['paths']).length : 0
  // Selector/URL summary for blocks without a custom description.
  const summary =
    description ||
    (pathCount > 0 ? t('nodePathsSummary').replace('{count}', String(pathCount)) : '') ||
    (typeof bd.selector === 'string' && bd.selector) ||
    (typeof bd.url === 'string' && bd.url) ||
    ''
  const hasError = node.runState === 'error'
  const branchHandles = branchHandlesFor(block, bd)
  // Trigger / loops / sub-workflows / groups are interpreted across nodes;
  // placeholder executors prove nothing. Neither gets a single-block test.
  const runnable = isSingleNodeRunnable(block.id)

  return (
    <div
      className={`wf-node ${addedByAi ? 'wf-node-aiadded' : ''} ${selected ? 'wf-node-selected' : ''} ${
        disabled ? 'wf-node-disabled' : ''
      } ${node.running ? 'wf-node-running' : ''} ${node.runState ? `wf-node-${node.runState}` : ''}`}
      onDoubleClick={(e) => {
        e.stopPropagation()
        node.actions?.onEdit(id)
      }}
    >
      {/* Hover action toolbar (Automa block-menu) */}
      <NodeToolbar
        id={id}
        disabled={disabled}
        breakpoint={bd['$breakpoint'] === true}
        actions={node.actions}
        runnable={runnable}
      />
      {block.inputs > 0 && (
        <Handle
          id={`${block.id}-input-1`}
          type="target"
          position={Position.Left}
          className="wf-handle"
        />
      )}

      <div className="wf-node-body">
        <span
          className={`wf-node-chip ${disabled ? 'wf-node-chip-disabled' : ''}`}
          style={
            disabled ? undefined : { ['--cat-color' as string]: `var(--cat-${block.category})` }
          }
        >
          <BlockIcon icon={block.icon} size={16} />
        </span>
        <div className="wf-node-text">
          {hasError && (
            // The run gate's own sentence, so the badge answers "which
            // parameter is missing" without the user opening the block.
            <span className="wf-node-alert" title={node.blockedReason}>
              <TriangleAlert size={13} />
            </span>
          )}
          {/* The title is the operator's own name, never its description —
              the description has its own line below. */}
          <p className="wf-node-name">{displayName}</p>
          {summary && <p className="wf-node-desc">{summary}</p>}
          {addedByAi && (
            <span
              className="nodrag mt-0.5 inline-flex items-center rounded-full border border-node-ai px-1.5 py-px text-[10px] leading-tight font-medium text-node-ai"
              title={t('operatorAiTitle')}
            >
              {t('operatorAiFabLabel')}
            </span>
          )}
          {nodeGoal && (
            <span
              className="nodrag mt-0.5 inline-flex items-center gap-1 rounded-full border border-border bg-accent-soft px-1.5 py-px text-[10px] leading-tight text-accent"
              title={nodeGoal.goal}
            >
              <Target size={10} />
              {t('nodeGoal')}
            </span>
          )}
          {bd.loopId ? (
            <span className="wf-node-loopid" title={bt('Loop id (click to copy)')}>
              {String(bd.loopId)}
            </span>
          ) : null}
        </div>
      </div>

      {hasFallback && (
        <div className="wf-node-fallback">
          <Info size={13} />
          <span>fallback</span>
        </div>
      )}

      {/* Single (default) source handle */}
      {!branchHandles && (
        <Handle
          id={`${block.id}-output-1`}
          type="source"
          position={Position.Right}
          className="wf-handle"
        />
      )}

      {/* Branch source handles, spread vertically with labels */}
      {branchHandles?.map((h, i) => (
        <Handle
          key={h.idSuffix}
          id={`${block.id}-${h.idSuffix}`}
          type="source"
          position={Position.Right}
          className="wf-handle wf-handle-branch"
          style={{ top: `${((i + 1) / (branchHandles.length + 1)) * 100}%` }}
        >
          <span className="wf-handle-label">{String(h.label)}</span>
        </Handle>
      ))}

      {hasFallback && (
        <Handle
          id={`${block.id}-output-fallback`}
          type="source"
          position={Position.Right}
          className="wf-handle wf-handle-fallback"
          style={{ top: 'auto', bottom: 8 }}
        />
      )}
    </div>
  )
}

export const BlockNode = memo(BlockNodeComponent)

/** Note block (sticky note) — Automa BlockNote. */
function NoteNodeComponent({ id, data }: NodeProps) {
  const { t } = useEditorLocale()
  const node = data as unknown as BlockNodeData
  const text = String((node.blockData?.description as string) ?? '')
  return (
    <div className="wf-note">
      {node.actions && (
        <div className="wf-node-toolbar nodrag" onPointerDown={(e) => e.stopPropagation()}>
          <button
            type="button"
            title={t('noteDelete')}
            onClick={(e) => {
              e.stopPropagation()
              node.actions?.onDelete(id)
            }}
          >
            <Trash2 size={14} />
          </button>
          <button
            type="button"
            title={t('nodeCopy')}
            onClick={(e) => {
              e.stopPropagation()
              node.actions?.onCopy(id)
            }}
          >
            <ClipboardCopy size={14} />
          </button>
          <button
            type="button"
            title={t('noteEdit')}
            onClick={(e) => {
              e.stopPropagation()
              node.actions?.onEdit(id)
            }}
          >
            <Pencil size={14} />
          </button>
        </div>
      )}
      <Handle type="target" position={Position.Left} className="wf-handle" style={{ opacity: 0 }} />
      <p>{text || 'Note'}</p>
      <Handle
        type="source"
        position={Position.Right}
        className="wf-handle"
        style={{ opacity: 0 }}
      />
    </div>
  )
}
export const NoteNode = memo(NoteNodeComponent)

/** Node type the canvas uses for a block id this build cannot resolve. */
export const UNKNOWN_NODE_TYPE = 'UnknownBlockNode'

/**
 * Placeholder for a block this build does not know (a newer or removed
 * operator). It MUST render a card with both handles: rendering `null` made the
 * block a 0×0 shell — invisible, unclickable, and React Flow silently dropped
 * every edge that pointed at it, so the graph looked corrupted while the stored
 * data was intact. The stored id/label are shown as-is; saving leaves them
 * untouched (see lib/workflow/node-shape).
 */
function UnknownBlockNodeComponent({ id, data, selected }: NodeProps) {
  const { t } = useEditorLocale()
  const node = data as unknown as BlockNodeData
  const blockId = node.blockId ?? 'unknown'
  const originalLabel = node.label && node.label !== blockId ? node.label : ''
  return (
    <div className={`wf-node ${selected ? 'wf-node-selected' : ''}`}>
      <NodeToolbar id={id} disabled={false} actions={node.actions} editable={false} />
      <Handle
        id={`${blockId}-input-1`}
        type="target"
        position={Position.Left}
        className="wf-handle"
      />
      <div className="wf-node-body">
        <span className="flex h-8 w-8 flex-none items-center justify-center rounded-lg bg-warn-surface text-warn">
          <TriangleAlert size={16} />
        </span>
        <div className="wf-node-text">
          <p className="wf-node-name">{t('nodeUnknownBlock').replace('{blockId}', blockId)}</p>
          <p className="wf-node-desc">{t('nodeUnknownBlockHint')}</p>
          {originalLabel !== '' && (
            <p className="wf-node-desc">
              {t('nodeUnknownBlockLabel').replace('{label}', originalLabel)}
            </p>
          )}
        </div>
      </div>
      <Handle
        id={`${blockId}-output-1`}
        type="source"
        position={Position.Right}
        className="wf-handle"
      />
    </div>
  )
}

export const UnknownBlockNode = memo(UnknownBlockNodeComponent)

/** Node type map for React Flow. */
export const nodeTypes = {
  BlockNode,
  NoteNode,
  UnknownBlockNode,
}
