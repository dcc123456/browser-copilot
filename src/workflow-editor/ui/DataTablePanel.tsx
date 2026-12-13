/**
 * Data-table panel — the workflow's column schema plus what touches it.
 *
 * Columns defined here are persisted on `workflow.dataColumns` (Automa's
 * dataColumns): block forms suggest them in every "insert to column" field and
 * both run hosts seed them onto the first table row, so a column exists before
 * any writer names it. Below the editor, the panel still shows which blocks write
 * or read the table so a name can be traced back to its operator.
 *
 * @module workflow-editor/ui/DataTablePanel
 */
import { ArrowUpRight, Plus, Table2, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { BLOCK_BY_ID, CATALOG_BY_ID } from '../../lib/workflow/blocks/palette'
import { BlockIcon } from '../../lib/workflow/blocks/icons'
import { normalizeColumnNames } from '../../lib/workflow/data-table'
import { useEditorLocale } from '../locale-context'
import type { DataTableUsage, DataTableUsageRow } from '../data-table-usage'
import Modal from './Modal'

function UsageRow({
  row,
  onFocusNode,
}: {
  row: DataTableUsageRow
  onFocusNode: (id: string) => void
}) {
  const { t, blockName } = useEditorLocale()
  const block = BLOCK_BY_ID.get(row.blockId) ?? CATALOG_BY_ID.get(row.blockId)
  return (
    <button
      type="button"
      className="group flex w-full items-center gap-2 rounded-lg border border-border bg-panel px-2.5 py-2 text-left hover:bg-hover"
      title={t('dataTableLocate')}
      onClick={() => onFocusNode(row.nodeId)}
    >
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-accent-soft text-accent">
        <BlockIcon icon={block?.icon ?? 'lucide:Table'} size={13} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] font-medium text-ink">
          {blockName(row.blockId, block?.name ?? row.blockId)}
        </span>
        {row.description && (
          <span className="block truncate text-[11px] text-muted">{row.description}</span>
        )}
      </span>
      {row.columns.length > 0 && (
        <span className="max-w-[45%] truncate font-mono text-[10.5px] text-faint">
          {row.columns.join(', ')}
        </span>
      )}
      <ArrowUpRight size={12} aria-hidden className="shrink-0 text-faint group-hover:text-muted" />
    </button>
  )
}

function Section({
  title,
  rows,
  empty,
  onFocusNode,
}: {
  title: string
  rows: DataTableUsageRow[]
  empty: string
  onFocusNode: (id: string) => void
}) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-faint">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-xs text-faint">{empty}</p>
      ) : (
        rows.map((row) => <UsageRow key={row.nodeId} row={row} onFocusNode={onFocusNode} />)
      )}
    </section>
  )
}

export default function DataTablePanel({
  open,
  onClose,
  usage,
  onFocusNode,
  columns,
  onColumns,
}: {
  open: boolean
  onClose: () => void
  usage: DataTableUsage
  onFocusNode: (id: string) => void
  /** Manually defined names, in display order. */
  columns: readonly string[]
  onColumns: (next: string[]) => void
}) {
  const { t } = useEditorLocale()
  const [draft, setDraft] = useState('')

  const unused = usage.writers.length === 0 && usage.readers.length === 0
  const defined = new Set(columns)
  const detected = usage.columns.filter((column) => !defined.has(column))

  const addDraft = () => {
    const name = draft.trim()
    if (name === '') return
    onColumns(normalizeColumnNames([...columns, name]))
    setDraft('')
  }
  // Renaming commits on blur: pruning on every keystroke would delete the row the
  // moment the field is cleared, and an in-flight duplicate would reorder the list.
  const rename = (index: number, value: string) =>
    onColumns(columns.map((column, i) => (i === index ? value : column)))
  const remove = (index: number) => onColumns(columns.filter((_, i) => i !== index))
  const adopt = (name: string) => onColumns(normalizeColumnNames([...columns, name]))

  return (
    <Modal open={open} onClose={onClose} title={t('dataTableTitle')} icon="lucide:Table" size="lg">
      <div className="flex flex-col gap-4 text-sm text-ink">
        <p className="text-[12.5px] leading-relaxed text-muted">{t('dataTableIntro')}</p>

        <section className="flex flex-col gap-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-faint">
            {t('dataTableDefine')}
          </h3>
          <p className="text-[12px] leading-relaxed text-muted">{t('dataTableDefineHint')}</p>
          <div className="flex items-center gap-2">
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  addDraft()
                }
              }}
              placeholder={t('dataTableColumnPlaceholder')}
              aria-label={t('dataTableColumnPlaceholder')}
              className="min-w-0 flex-1 rounded-lg border border-border bg-panel px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none placeholder:font-sans placeholder:text-faint focus:border-accent"
            />
            <button
              type="button"
              onClick={addDraft}
              disabled={draft.trim() === ''}
              className="flex shrink-0 items-center gap-1 rounded-lg border border-border bg-panel px-2.5 py-1.5 text-[12px] font-medium text-accent hover:bg-hover disabled:cursor-not-allowed disabled:text-faint"
            >
              <Plus size={13} aria-hidden />
              {t('dataTableAddColumn')}
            </button>
          </div>

          {columns.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-3 text-center text-xs text-faint">
              {t('dataTableNoSchema')}
            </p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {/* The row's identity IS its position: renaming in place must not
                  remount the field, or the caret is lost on the first keystroke. */}
              {columns.map((column, index) => (
                <li key={index} className="flex items-center gap-2">
                  <input
                    value={column}
                    onChange={(event) => rename(index, event.target.value)}
                    onBlur={() => onColumns(normalizeColumnNames(columns))}
                    aria-label={t('dataTableRenameColumn')}
                    className="min-w-0 flex-1 rounded-lg border border-border bg-panel px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    onClick={() => remove(index)}
                    title={t('dataTableRemoveColumn')}
                    aria-label={t('dataTableRemoveColumn')}
                    className="shrink-0 rounded-lg border border-border bg-panel p-1.5 text-faint hover:border-err hover:text-err"
                  >
                    <Trash2 size={13} aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          )}

          {detected.length > 0 && (
            <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-panel px-3 py-2.5">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-faint">
                {t('dataTableDetected')}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {detected.map((column) => (
                  <button
                    key={column}
                    type="button"
                    onClick={() => adopt(column)}
                    title={t('dataTableAdopt')}
                    className="flex items-center gap-1 rounded-md border border-border bg-panel px-2 py-0.5 font-mono text-[11px] text-ink hover:border-accent hover:text-accent"
                  >
                    {column}
                    <Plus size={11} aria-hidden className="text-faint" />
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>

        <div className="rounded-lg border border-border bg-panel px-3 py-2.5">
          <p className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
            <Table2 size={13} aria-hidden className="text-accent" />
            {t('dataTableHowTo')}
          </p>
          <ul className="mt-1.5 list-disc space-y-1 pl-5 text-[12px] leading-relaxed text-muted">
            <li>{t('dataTableHowWrite')}</li>
            <li>{t('dataTableHowRead')}</li>
            <li>{t('dataTableHowInspect')}</li>
          </ul>
        </div>

        {unused ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-faint">
            {t('dataTableEmpty')}
          </p>
        ) : (
          <>
            <Section
              title={t('dataTableWriters')}
              rows={usage.writers}
              empty={t('dataTableNone')}
              onFocusNode={onFocusNode}
            />
            <Section
              title={t('dataTableReaders')}
              rows={usage.readers}
              empty={t('dataTableNone')}
              onFocusNode={onFocusNode}
            />
          </>
        )}
      </div>
    </Modal>
  )
}
