/**
 * EditInsertData — React port of Automa's EditInsertData.vue.
 *
 * Inserts a list of values into table columns or variables (`data.dataList`,
 * items shaped `{ type: 'table' | 'variable', name, value, ... }`). The Vue
 * form edits this list inside a modal and supports file imports (path, base64,
 * CSV/XLSX parsing via Papa/xlsx). File access is out of scope here; each item
 * offers a type select, a name (variable name, or a table column suggested from
 * the workflow's column list), and a value textarea.
 *
 * @module workflow-editor/blocks/batchC/EditInsertData
 */

import { Plus, Trash2 } from 'lucide-react'
import { Field, IconButton, Select, TextArea, TextInput } from '../shared/Field'
import PopupField from '../shared/PopupField'
import { str } from '../shared/InteractionBase'
import { useEditorLocale } from '../../locale-context'
import { useColumnList } from '../shared/ColumnsContext'
import type { EditFormProps } from '../EditForms'
import { arr, id } from './shared'

interface InsertItem {
  type: 'table' | 'variable'
  name: string
  value: string
  filePath?: string
  isFile?: boolean
  action?: string
  [key: string]: unknown
}

function readList(raw: unknown): InsertItem[] {
  return arr<InsertItem>(raw).map((it) => ({
    type: it.type === 'variable' ? 'variable' : 'table',
    name: typeof it.name === 'string' ? it.name : '',
    value: typeof it.value === 'string' ? it.value : '',
    filePath: typeof it.filePath === 'string' ? it.filePath : '',
    isFile: it.isFile === true,
    action: typeof it.action === 'string' ? it.action : 'default',
  }))
}

export default function EditInsertData({ data, onChange }: EditFormProps) {
  const { bt } = useEditorLocale()
  const columnList = useColumnList()
  const list = readList(data.dataList)

  const commit = (next: InsertItem[]) => onChange({ dataList: next })

  const addItem = () =>
    commit([
      ...list,
      {
        type: 'table',
        name: '',
        value: '',
        filePath: '',
        isFile: false,
        action: 'default',
        id: id(6),
      },
    ])
  const removeItem = (index: number) => {
    const next = list.slice()
    next.splice(index, 1)
    commit(next)
  }
  const changeType = (index: number, type: 'table' | 'variable') => {
    const next = list.slice()
    next[index] = { ...next[index]!, type, name: '' }
    commit(next)
  }
  const patchItem = (index: number, patch: Partial<InsertItem>) => {
    const next = list.slice()
    next[index] = { ...next[index]!, ...patch }
    commit(next)
  }

  return (
    <div className="wf-form">
      <Field label="Description">
        <TextArea
          value={str(data, 'description')}
          placeholder="Description (shown on the node)"
          onChange={(v) => onChange({ description: v })}
        />
      </Field>

      <PopupField
        title="Insert data"
        summary={`${list.length} ${bt('rows')}`}
        editLabel="Insert data"
        icon="lucide:Table"
        size="lg"
      >
        <div>
          {list.map((item, index) => (
            <div key={index} className="mb-2.5 rounded-lg border border-border p-2">
              <div className="flex items-center gap-2">
                <div className="w-[130px] shrink-0">
                  <Select
                    value={item.type}
                    onChange={(v) => changeType(index, v === 'variable' ? 'variable' : 'table')}
                    options={[
                      { value: 'table', label: 'Table' },
                      { value: 'variable', label: 'Variable' },
                    ]}
                  />
                </div>
                <div className="flex-1">
                  <Field label={item.type === 'variable' ? 'Variable name' : 'Table column'}>
                    <TextInput
                      value={item.name}
                      placeholder={item.type === 'variable' ? 'abc123' : 'Column id / name'}
                      onChange={(v) => patchItem(index, { name: v })}
                      list={item.type === 'variable' ? undefined : columnList}
                      noSlash
                    />
                  </Field>
                </div>
                <IconButton icon={Trash2} title="Remove item" onClick={() => removeItem(index)} />
              </div>
              <Field label="Value">
                <TextArea
                  rows={2}
                  value={item.value}
                  placeholder="value"
                  onChange={(v) => patchItem(index, { value: v })}
                />
              </Field>
            </div>
          ))}
          <button type="button" className="wf-btn-accent" onClick={addItem}>
            <Plus size={14} /> {bt('Add')}
          </button>
          <p className="wf-form-note">
            {bt('File import (path / CSV / Excel / base64) is not supported in this build.')}
          </p>
        </div>
      </PopupField>
    </div>
  )
}
