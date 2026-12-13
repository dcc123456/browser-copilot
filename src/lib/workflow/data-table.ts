/**
 * Shared data-table column logic (chrome-free, both hosts).
 *
 * `workflow.dataColumns` is the user-managed column list (Automa's dataColumns).
 * These helpers merge it with the columns a block scan derives, and seed a run's
 * variable bag so a manually created column exists in the table even before any
 * writer names it — the behaviour the export/loop blocks depend on.
 *
 * @module lib/workflow/data-table
 */

/** Column names as the union of both lists, in first-seen order. */
export function mergeColumnNames(
  manual: readonly string[] | undefined,
  scanned: readonly string[],
): string[] {
  const merged: string[] = []
  for (const name of [...(manual ?? []), ...scanned]) {
    const trimmed = name.trim()
    if (trimmed !== '' && !merged.includes(trimmed)) merged.push(trimmed)
  }
  return merged
}

/**
 * Canonical form of a user-edited column list: trimmed, no blanks, no duplicates,
 * first-seen order preserved. The panel and the editor both commit through this so
 * a rename cannot leave two rows pointing at one column.
 */
export function normalizeColumnNames(names: readonly string[]): string[] {
  return mergeColumnNames(names, [])
}

/**
 * Seed `variables.dataTable` so every defined column exists on at least one row.
 *
 * Mirrors Automa registering schema columns in the engine before the first
 * block runs. An existing non-array `dataTable` (a variable the user owns) is
 * left untouched. Rows are capped so a restored huge bag cannot grow further —
 * only missing keys are added to existing rows.
 */
export function seedDataColumnsIntoBag(
  bag: Record<string, unknown>,
  columns: readonly string[] | undefined,
): void {
  if (!columns || columns.length === 0) return
  const existing = bag['dataTable']
  if (existing !== undefined && !Array.isArray(existing)) return
  const table = (existing ?? []) as Record<string, unknown>[]
  if (table.length === 0) table.push({})
  for (const row of table) {
    if (!row || typeof row !== 'object') continue
    for (const column of columns) {
      if (!(column in row)) row[column] = ''
    }
  }
  bag['dataTable'] = table
}
