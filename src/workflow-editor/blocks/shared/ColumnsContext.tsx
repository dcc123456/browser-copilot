/**
 * Data-table columns available to block edit forms.
 *
 * Automa feeds every "insert to column" dropdown from the workflow's column
 * list; this is the same channel in React: the editor provides the names once,
 * each form renders its column field as a text input bound to a shared
 * <datalist> — selectable from the list, still free-typable (Automa's
 * autocomplete behaves the same). Forms rendered outside the provider degrade
 * to the previous plain text input.
 *
 * @module workflow-editor/blocks/shared/ColumnsContext
 */

import { createContext, useContext, type ReactNode } from 'react'

const NO_COLUMNS: readonly string[] = []

const ColumnListContext = createContext<readonly string[]>(NO_COLUMNS)

export function DataTableColumnsProvider({
  columns,
  children,
}: {
  columns: readonly string[]
  children: ReactNode
}) {
  return (
    <ColumnListContext.Provider value={columns}>
      {children}
      {/* No empty list node: with nothing defined the forms render exactly as
          they did before this context existed. */}
      {columns.length > 0 && (
        <datalist id="bc-data-columns">
          {columns.map((column) => (
            <option key={column} value={column} />
          ))}
        </datalist>
      )}
    </ColumnListContext.Provider>
  )
}

/** Every column defined on this workflow (empty outside the provider). */
export function useDataTableColumns(): readonly string[] {
  return useContext(ColumnListContext)
}

/**
 * Id of the shared column <datalist> for a text field, or undefined when there
 * are no columns — the input then renders exactly as it did before.
 */
export function useColumnList(): string | undefined {
  return useDataTableColumns().length > 0 ? 'bc-data-columns' : undefined
}
