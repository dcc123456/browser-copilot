/**
 * Shared internals for the batch-A block edit forms.
 *
 * - `AssignVariableFields` / `TableFields` / `ExtraRowFields` are the React
 *   port of Automa's `InsertWorkflowData.vue` (the "Assign to variable" /
 *   "Insert to table" / "Add extra row" group used at the bottom of the
 *   get-value forms). Column fields are text inputs bound to the workflow's
 *   column list (see shared/ColumnsContext), so a defined column is one pick
 *   away while a new name can still be typed.
 * - `nanoid` is a tiny id generator used for the loop block's `loopId`,
 *   matching Automa's `nanoid(6)` (non-secure alphabet).
 *
 * @module workflow-editor/blocks/batchA/_shared
 */
import type { EditFormProps } from '../EditForms'
import OutputVariableFields from '../shared/OutputVariableFields'
import { useColumnList } from '../shared/ColumnsContext'
import { Checkbox, Field, TextInput } from '../shared/Field'
import type { Patch } from '../shared/Field'

/** `nanoid(6)` equivalent using the same default alphabet as Automa. */
export function nanoid(size = 6): string {
  const alphabet = 'useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjczqvwitr'
  let id = ''
  for (let i = 0; i < size; i += 1) {
    id += alphabet[Math.floor(Math.random() * alphabet.length)]
  }
  return id
}

/** "Assign to variable" strip — shared OutputVariableFields (batchA label). */
export function AssignVariableFields(props: Pick<EditFormProps, 'data' | 'onChange'>) {
  return <OutputVariableFields {...props} />
}

/**
 * "Insert to table" checkbox + column picker. The column field suggests the
 * workflow's defined columns (datalist) and still accepts a new name.
 */
export function TableFields({
  data,
  onChange,
}: {
  data: Record<string, unknown>
  onChange: Patch
}) {
  const saveData = data.saveData === true
  const columnList = useColumnList()
  return (
    <>
      <Checkbox
        checked={saveData}
        onChange={(v) => onChange({ saveData: v })}
        label="Insert to table"
      />
      {saveData && (
        <Field label="Select column">
          <TextInput
            value={typeof data.dataColumn === 'string' ? data.dataColumn : ''}
            placeholder="Select column"
            onChange={(v) => onChange({ dataColumn: v })}
            list={columnList}
            noSlash
          />
        </Field>
      )}
    </>
  )
}

/** "Add extra row" checkbox + value/column inputs (port of InsertWorkflowData's extraRow slot). */
export function ExtraRowFields({
  data,
  onChange,
}: {
  data: Record<string, unknown>
  onChange: Patch
}) {
  const addExtraRow = data.addExtraRow === true
  const columnList = useColumnList()
  return (
    <>
      <Checkbox
        checked={addExtraRow}
        onChange={(v) => onChange({ addExtraRow: v })}
        label="Add extra row"
      />
      {addExtraRow && (
        <>
          <Field label="Value of the extra row">
            <TextInput
              value={typeof data.extraRowValue === 'string' ? data.extraRowValue : ''}
              placeholder="Value"
              onChange={(v) => onChange({ extraRowValue: v })}
            />
          </Field>
          <Field label="Extra row column">
            <TextInput
              value={typeof data.extraRowDataColumn === 'string' ? data.extraRowDataColumn : ''}
              placeholder="Select column"
              onChange={(v) => onChange({ extraRowDataColumn: v })}
              list={columnList}
              noSlash
            />
          </Field>
        </>
      )}
    </>
  )
}

/** Wrapper with the Automa slot layout: checkbox block + inputs. */
export function InsertDataFields({
  data,
  onChange,
  variables,
  table,
  extraRow,
}: {
  data: Record<string, unknown>
  onChange: Patch
  variables?: boolean
  table?: boolean
  extraRow?: boolean
}) {
  return (
    <>
      {variables && <AssignVariableFields data={data} onChange={onChange} />}
      {table && <TableFields data={data} onChange={onChange} />}
      {extraRow && <ExtraRowFields data={data} onChange={onChange} />}
    </>
  )
}
