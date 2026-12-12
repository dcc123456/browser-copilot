/**
 * Per-block REQUIRED parameters — the one table every gate reads.
 *
 * The workflow-generation contract was "record only what ran successfully",
 * but several executors succeed on empty parameters: `element-exists` with no
 * locator reports "元素不存在" and the empty node gets recorded, a rich target
 * whose specs are all empty matches every element, `press-key` with no key
 * presses nothing. This module is the fix at the CONTRACT level: for every
 * block, which parameters the step cannot work without — enforced by
 *
 *   1. the record gate (`background/operator-tool-run` and the non-executing
 *      `background/operator-tool-handler` path) — a call missing one is
 *      refused BEFORE the page is touched and nothing is recorded;
 *   2. the LLM tool schema (`lib/workflow/operator-tools`) — unconditional
 *      requirements become JSON-Schema `required`, so the model is told the
 *      contract in round one;
 *   3. the run gate (`lib/workflow/validation.validateWorkflowForRun`) — the
 *      same checks for every workflow, whatever path produced it, with
 *      `'error'` findings blocking the run and `'warning'` findings only
 *      reported (see {@link RequirementProblem.severity}).
 *
 * Modelled on `data-params.ts`: pure data + pure functions (no `chrome`), so
 * the background bridge, the tool catalogue and the tests all read the SAME
 * table. An unknown block has no requirements — a hand-built or imported block
 * this table has never heard of must not be blocked, only a known contract can
 * be enforced. New blocks must be added here.
 *
 * @module lib/workflow/block-requirements
 */

import { richTargetFromAny } from './target-to-selector'
import { variableAssignmentsOf } from './block-output'
import { secretRequestsOf } from './secret-params'
import { conditionPathsOf, hasConditionGroups } from './condition-tree'
import { normalizeDownloadFilePath } from './download-file-path'
import { BLOCK_BY_ID } from './blocks/palette'
import { normalizeTriggers } from './triggers'

/** One missing-parameter finding. `key` is the parameter to blame. */
export interface RequirementProblem {
  key: string
  /** What to do about it, phrased as a fix, not a complaint. */
  message: string
  /**
   * `'error'` (the default) means the step cannot work as written, so the run
   * gate refuses the workflow. `'warning'` marks a finding on a step that is
   * still EXECUTABLE — reporting it is honest, blocking the whole run over it
   * is not. The record gate refuses on either severity, because there the model
   * is present and can fix the call.
   */
  severity?: 'error' | 'warning'
}

/** A parameter that must be filled (non-empty) for the step to work. */
interface RequiredParam {
  key: string
  message: string
  /** Only required when this predicate holds (e.g. `forms` write mode). */
  when?: (data: Record<string, unknown>) => boolean
  /**
   * The value must carry a `{{reference}}` — the parameter is a CONTENT sink
   * whose literal form would freeze generation-time data (`save-local.value`).
   */
  mustReference?: boolean
}

/** Everything a block demands, in one place. */
interface RequirementSet {
  params?: RequiredParam[]
  /** Groups where ANY one filled key satisfies the requirement. */
  anyOf?: { keys: string[]; message: string }[]
  /** The block acts on a page element: `selector` or a valid `target` is mandatory. */
  locator?: string
  /** Bespoke checks (enums, cross-parameter rules) — return a finding when unmet. */
  check?: (data: Record<string, unknown>) => string | RequirementProblem | null
  /**
   * Keys advertised as JSON-Schema `required` without an unconditional
   * `params` entry — for a required container whose contents are validated by
   * `check` (e.g. `set-variable.variables`).
   */
  schemaRequired?: readonly string[]
}

/** Is `value` something the step can work with? */
function isFilled(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'boolean') return true
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Does `data` carry a usable element locator (non-empty `selector` or rich `target`)? */
export function hasLocator(data: Record<string, unknown>): boolean {
  const selector = data['selector']
  if (typeof selector === 'string' && selector.trim() !== '') return true
  return richTargetFromAny(data['target']) !== undefined
}

/**
 * Whether this block REQUIRES an element locator. Distinct from "can take one"
 * ({@link blockTakesElement}, which reflects `refDataKeys`): `press-key` and
 * `element-scroll` accept an optional `selector` but work without one, so only
 * the blocks carrying a `locator` requirement in the table must be refused when
 * their locator resolves to nothing.
 */
export function requiresLocator(blockId: string): boolean {
  return REQUIREMENTS[blockId]?.locator !== undefined
}

/**
 * Whether this block reads an ELEMENT of the page — its catalogue entry lists a
 * `selector` among `refDataKeys`. The record gate uses it to decide whether a
 * `ref`/`target` argument means anything at all; the editor's assistant uses it
 * to decide whether acting on the page once could supply a parameter it cannot
 * invent (a locator, an option label), so both read ONE predicate (§5.2).
 */
export function blockTakesElement(blockId: string): boolean {
  return (BLOCK_BY_ID.get(blockId)?.refDataKeys ?? []).includes('selector')
}

const LOCATOR_MESSAGE =
  '缺少元素定位：请传 snapshot 的 ref，或非空 selector，或 target（primary 的 how 与 value 都必须非空）。' +
  '三者有其一，否则本节点不会记录。'

const REFERENCE_MESSAGE_SUFFIX = '（必须写成 {{引用}}，不能是字面量）'

/** First matching entry of `values`, else null. */
function oneOfEnum(
  data: Record<string, unknown>,
  key: string,
  values: readonly string[],
): string | null {
  const raw = data[key]
  if (raw === undefined || raw === null || raw === '') return null
  return values.includes(String(raw))
    ? null
    : `${key} 必须是 ${values.map((v) => `'${v}'`).join(' | ')} 之一`
}

/** Non-empty array (or a JSON string parsing to one) — used by data-list blocks. */
function filledList(data: Record<string, unknown>, ...keys: string[]): boolean {
  for (const key of keys) {
    const raw = data[key]
    if (Array.isArray(raw) && raw.length > 0) return true
    if (typeof raw === 'string' && raw.trim() !== '') {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (Array.isArray(parsed) && parsed.length > 0) return true
      } catch {
        /* a non-JSON string is not a list; keep looking */
      }
    }
  }
  return false
}

/** The `conditions` block's evaluatable content: a `code` expression or rows. */
function hasConditionsContent(data: Record<string, unknown>): boolean {
  const code = data['code']
  if (typeof code === 'string' && code.trim() !== '') return true
  // `paths` is the per-branch shape and wins whenever present (an empty array
  // means no branch is configured); only a legacy node falls through to rows.
  if (Array.isArray(data['paths'])) {
    return conditionPathsOf(data['paths']).some((path) => hasConditionGroups(path.conditions))
  }
  const groups = data['conditions']
  if (!Array.isArray(groups)) return false
  return groups.some(
    (group) =>
      !!group &&
      typeof group === 'object' &&
      Array.isArray((group as { conditions?: unknown }).conditions) &&
      (group as { conditions: unknown[] }).conditions.length > 0,
  )
}

/**
 * `javascript-code`'s escape-hatch gate (`justification`) stays in the operator
 * bridge, so only `code` is listed here. Declared before the table because the
 * table uses it as a computed key.
 */
const JAVASCRIPT_CODE_BLOCK_ID = 'javascript-code'

/** A CSS locator that names a file input, in any of the forms a model writes. */
const FILE_INPUT_SELECTOR_PATTERN = /\[\s*type\s*=\s*["']?file["']?\s*\]|:file\b/i

/** Every CSS string one node's locator carries (flat selector and target chain). */
function cssLocatorsOf(data: Record<string, unknown>): string[] {
  const out: string[] = []
  if (typeof data['selector'] === 'string') out.push(data['selector'])
  const target = data['target']
  if (target && typeof target === 'object') {
    const record = target as Record<string, unknown>
    if (typeof record['selector'] === 'string') out.push(record['selector'])
    const specs: unknown[] = []
    if (record['primary'] !== undefined) specs.push(record['primary'])
    if (Array.isArray(record['fallbacks'])) specs.push(...record['fallbacks'])
    for (const spec of specs) {
      if (!spec || typeof spec !== 'object') continue
      const entry = spec as Record<string, unknown>
      if (entry['how'] === 'css' && typeof entry['value'] === 'string') out.push(entry['value'])
    }
  }
  return out
}

/**
 * A click aimed at a file input uploads NOTHING. The browser opens the chooser
 * only for a gesture that came from a real user, so the step executes "successfully"
 * and the page never gets a file — round 53 recorded three of them on 小红书, the
 * replay then covered 21/21 steps, no image was ever attached, and the draft save at
 * the end had nothing to save. Refuse it where the call is made and name the block
 * that can do the job: the model has one tool left to try, so this is not a dead end.
 *
 * Warning severity, deliberately: the record gate refuses on either severity (the
 * model is present and can fix the call), while an `error` would retroactively refuse
 * to RUN graphs that are already saved.
 */
function clickOnFileInputProblem(data: Record<string, unknown>): RequirementProblem | null {
  if (!cssLocatorsOf(data).some((css) => FILE_INPUT_SELECTOR_PATTERN.test(css))) return null
  return {
    key: 'selector',
    message:
      '点击目标是文件输入框（input[type="file"]）：浏览器只在真人手势下打开文件选择器，无人值守时这一步只会空跑，不会上传任何文件。' +
      '请改用 Upload file 算子（wf_op_upload-file，sourceMode:"workflow-file"，fileVariable 指向脚本生成的图片变量）。',
    severity: 'warning',
  }
}

/**
 * A `get-secret` node can fetch several credentials, one per row, and the params
 * above only cover the row mirrored into `credential` / `variableName`. So this
 * reports on the row set as a whole and stays quiet for a one-row node — which
 * the params already check — instead of listing one defect twice.
 */
function secretRowsProblem(data: Record<string, unknown>): RequirementProblem | null {
  const requests = secretRequestsOf(data)
  if (requests.length < 2) return null
  const names = new Set<string>()
  for (const [index, request] of requests.entries()) {
    const key = `credentials[${index}].variableName`
    if (!request.variableName) {
      return { key, message: '每个凭证行都要写输出变量名（该凭证值存入哪个变量）' }
    }
    if (names.has(request.variableName)) {
      return {
        key,
        message: `变量名 "${request.variableName}" 被两个凭证行同时使用：后取到的值会覆盖先取到的`,
      }
    }
    names.add(request.variableName)
  }
  return null
}

/**
 * blockId → its requirements. Only blocks reachable from the workflow
 * generator need an entry; every other block is unconstrained.
 */
const REQUIREMENTS: Readonly<Record<string, RequirementSet>> = {
  // --- interaction ---------------------------------------------------------
  'event-click': { locator: LOCATOR_MESSAGE, check: clickOnFileInputProblem },
  'hover-element': { locator: LOCATOR_MESSAGE },
  link: { locator: LOCATOR_MESSAGE },
  'element-exists': { locator: LOCATOR_MESSAGE },
  'element-scroll': {
    // A scroll that moves nothing is a NO-OP, not a broken step: the executor
    // runs it, the page stays put and every later node still gets its turn.
    // Warning severity on purpose — one useless node must not dead-end a
    // workflow the user already saved (that refusal used to block the whole
    // run, which costs far more than the no-op does).
    check: (data) =>
      hasLocator(data) || Number(data['scrollX'] ?? 0) !== 0 || Number(data['scrollY'] ?? 0) !== 0
        ? null
        : {
            key: 'parameters',
            message:
              '缺少滚动目标：请传元素定位（ref / selector / target），或给出非零的 scrollX / scrollY。本节点重放时不会滚动页面。',
            severity: 'warning',
          },
  },
  'get-text': {
    locator: LOCATOR_MESSAGE,
    params: [
      {
        key: 'dataColumn',
        when: (data) => data['saveData'] === true,
        message:
          'saveData:true 时必须填 dataColumn（列名），否则读取不会写入数据表，export-data 将导出空文件',
      },
    ],
  },
  'attribute-value': {
    locator: LOCATOR_MESSAGE,
    params: [
      { key: 'attribute', message: '必须填写 attribute（要读取/设置的属性名，如 href、value）' },
    ],
  },
  forms: {
    locator: LOCATOR_MESSAGE,
    params: [
      {
        key: 'value',
        when: (data) =>
          data['getValue'] !== true &&
          !['checkbox', 'radio'].includes(String(data['type'] ?? 'text-field')),
        message: '填写表单必须给 value（要输入/选择的内容；复选框模式除外）',
      },
      {
        key: 'variableName',
        when: (data) => data['getValue'] === true,
        message: '读取表单值（getValue:true）必须给 variableName，读取结果才有地方放',
      },
    ],
    check: (data) => oneOfEnum(data, 'type', ['text-field', 'select', 'checkbox', 'radio']),
  },
  'press-key': {
    anyOf: [
      {
        keys: ['keys', 'keysToPress', 'key'],
        message: '必须给出要按的键（keys，如 Enter / Control+a）',
      },
    ],
  },
  'trigger-event': {
    locator: LOCATOR_MESSAGE,
    params: [
      { key: 'event', message: '必须填写 event（要派发的事件名，如 click / input / submit）' },
    ],
  },
  'upload-file': {
    locator: LOCATOR_MESSAGE,
    check: (data) => {
      const mode = data['sourceMode']
      if (
        mode !== 'user-select' &&
        mode !== 'workflow-file' &&
        mode !== 'latest-download' &&
        mode !== 'file-path'
      ) {
        return "必须给出 sourceMode：'user-select'、'workflow-file'、'latest-download' 或 'file-path'"
      }
      if (
        mode === 'workflow-file' &&
        !String(data['fileVariable'] ?? '').trim() &&
        data['fileData'] === undefined
      ) {
        return 'workflow-file 模式必须给出 fileVariable（存放文件的变量名）'
      }
      if (mode === 'file-path' && !normalizeDownloadFilePath(String(data['filePath'] ?? ''))) {
        return 'file-path 模式必须给出 filePath（下载目录内的相对路径，如 reports/2026-10/sales.xlsx；不能是绝对路径或包含 ..）'
      }
      return null
    },
  },
  'create-element': {
    params: [{ key: 'html', message: '必须给 html（要注入页面的元素标记）' }],
  },
  [JAVASCRIPT_CODE_BLOCK_ID]: {
    params: [{ key: 'code', message: '必须给 code（要执行的 JavaScript）' }],
  },

  // --- browser -------------------------------------------------------------
  'new-tab': { params: [{ key: 'url', message: '必须给 url（要打开的网址）' }] },
  'new-window': { params: [{ key: 'url', message: '必须给 url（要打开的网址）' }] },
  'switch-tab': {
    check: (data) => {
      const pattern = data['matchPattern']
      const title = data['tabTitle']
      const index = Number(data['tabIndex'])
      if (typeof pattern === 'string' && pattern.trim() !== '') {
        return data['findTabBy'] === 'match-patterns'
          ? null
          : "matchPattern 需要搭配 findTabBy:'match-patterns' 才会生效"
      }
      if (typeof title === 'string' && title.trim() !== '') {
        return data['findTabBy'] === 'tab-title'
          ? null
          : "tabTitle 需要搭配 findTabBy:'tab-title' 才会生效"
      }
      if (Number.isFinite(index)) return null
      return '必须给出切换目标：matchPattern（+findTabBy）、tabTitle（+findTabBy）或 tabIndex 之一'
    },
  },
  'take-screenshot': {
    check: (data) =>
      String(data['type'] ?? 'page') !== 'element' || hasLocator(data)
        ? null
        : '元素截图（type:"element"）必须给元素定位（ref / selector / target）',
  },
  ocr: {
    check: (data) => {
      const source = String(data['source'] ?? 'page')
      const enumProblem = oneOfEnum(data, 'source', ['variable', 'element', 'page'])
      if (enumProblem) return enumProblem
      if (source === 'element' && !hasLocator(data)) {
        return "source:'element' 必须给元素定位（ref / selector / target）"
      }
      if (source === 'variable' && !isFilled(data['imageVariable'])) {
        return "source:'variable' 必须给 imageVariable（存放图片的变量名）"
      }
      return null
    },
  },
  'save-local': {
    params: [
      { key: 'value', mustReference: true, message: '必须给 value（要写进文件的内容）' },
      { key: 'filename', message: '必须给 filename（带扩展名的文件名，如 report.md）' },
    ],
  },
  cookie: {
    check: (data) => {
      const op = String(data['op'] ?? 'get')
      const enumProblem = oneOfEnum(data, 'op', ['get', 'getAll', 'set', 'remove'])
      if (enumProblem) return enumProblem
      if ((op === 'set' || op === 'remove') && !isFilled(data['url'])) {
        return `cookie op:'${op}' 必须给 url`
      }
      if ((op === 'set' || op === 'remove' || op === 'get') && !isFilled(data['name'])) {
        return `cookie op:'${op}' 必须给 name（Cookie 名）`
      }
      return null
    },
  },

  // --- general -------------------------------------------------------------
  webhook: {
    params: [{ key: 'url', message: '必须给 url（请求地址，http(s) 或 {{引用}}）' }],
    check: (data) => {
      const headers = data['headers']
      if (headers === undefined || headers === null || headers === '') return null
      if (typeof headers !== 'string') return null
      try {
        const parsed: unknown = JSON.parse(headers)
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? null
          : 'headers 必须是 JSON 对象字符串，如 {"Authorization":"Bearer ..."}'
      } catch {
        return 'headers 必须是合法 JSON 对象字符串，如 {"Authorization":"Bearer ..."}'
      }
    },
  },
  notification: {
    params: [{ key: 'message', message: '必须给 message（通知正文）' }],
  },
  'export-data': {
    params: [
      { key: 'name', message: '必须给 name（带扩展名的文件名，如 热搜.csv）' },
      {
        key: 'variableName',
        when: (data) => data['dataToExport'] === 'variable',
        message: "dataToExport:'variable' 时必须给 variableName（要导出的变量名）",
      },
    ],
    check: (data) => oneOfEnum(data, 'type', ['csv', 'json', 'plain-text']),
  },
  'execute-workflow': {
    anyOf: [
      { keys: ['workflowId', 'executeId'], message: '必须给出要执行的子工作流（workflowId）' },
    ],
  },
  'parameter-prompt': {
    check: (data) =>
      Array.isArray(data['parameters']) && data['parameters'].length > 0
        ? null
        : '必须声明 parameters（工作流输入列表），否则这一步无事可做',
  },
  'ai-agent': {
    params: [
      { key: 'prompt', message: '必须给 prompt（告诉 AI 做什么）' },
      { key: 'variableName', message: '必须给 variableName（AI 的回答存入哪个变量）' },
    ],
  },

  // --- data ----------------------------------------------------------------
  'set-variable': {
    // One node writes every `variables` row; a node saved before that shape
    // still carries `variableName` + `value` and must keep running.
    check: (data) =>
      variableAssignmentsOf(data).length > 0
        ? null
        : {
            key: 'variables',
            message: '必须给 variables（至少一行非空变量名）；旧版 variableName + value 也接受',
          },
    schemaRequired: ['variables'],
  },
  'get-secret': {
    params: [
      { key: 'credential', message: '必须给 credential（"<凭证ID>::<字段>"，见设置里的凭证）' },
      { key: 'variableName', message: '必须给 variableName（凭证值存入哪个变量）' },
    ],
    // One node can fetch several credentials, and only row 1 is covered by the
    // `credential` / `variableName` params above.
    check: (data) => secretRowsProblem(data),
  },
  'parse-excel': {
    check: (data) => {
      const enumProblem = oneOfEnum(data, 'sourceMode', [
        'user-select',
        'workflow-file',
        'file-path',
      ])
      if (enumProblem) return enumProblem
      const headerRows = Number(data['headerRows'] ?? 1)
      if (!Number.isInteger(headerRows) || headerRows < 1 || headerRows > 10) {
        return 'headerRows 必须是 1–10 的整数（共同构成表头的行数）'
      }
      const headerKeyMode = String(data['headerKeyMode'] ?? 'path')
      if (!['path', 'leaf', 'nested'].includes(headerKeyMode)) {
        return 'headerKeyMode 只能是 path、leaf 或 nested'
      }
      if (data['sourceMode'] === 'workflow-file' && !isFilled(data['fileVariable'])) {
        return 'workflow-file 模式必须给出 fileVariable（存放 Excel/CSV 文件的变量名）'
      }
      if (
        data['sourceMode'] === 'file-path' &&
        !normalizeDownloadFilePath(String(data['filePath'] ?? ''))
      ) {
        return 'file-path 模式必须给出 filePath（下载目录内的相对路径，如 reports/2026-10/sales.xlsx；不能是绝对路径或包含 ..）'
      }
      const variableName = String(data['variableName'] ?? '').trim()
      const rawVariableName = String(data['rawVariableName'] ?? '').trim()
      if (!variableName || !rawVariableName) {
        return '必须给出两个输出变量名：variableName（对象数组）与 rawVariableName（原始二维数组）'
      }
      return variableName === rawVariableName
        ? 'variableName 与 rawVariableName 不能相同：后写入的会覆盖先写入的'
        : null
    },
  },
  'increase-variable': {
    params: [{ key: 'variableName', message: '必须给 variableName（要增加的变量）' }],
  },
  'slice-variable': {
    params: [{ key: 'variableName', message: '必须给 variableName（要切片的变量）' }],
  },
  'regex-variable': {
    params: [
      { key: 'variableName', message: '必须给 variableName（要处理的变量）' },
      { key: 'expression', message: '必须给 expression（正则表达式）' },
    ],
  },
  'data-mapping': {
    params: [
      {
        key: 'varSourceName',
        message: '必须给 varSourceName（dataSource 为 variable 时要读取的变量名，不带 {{ }}）',
        when: (data) => data['dataSource'] === 'variable',
      },
    ],
    // The editor writes `sources` rows and the executor renames fields from
    // them. This used to require `mapping`, a JS-expression key neither the form
    // nor the executor reads — so a node the model "filled" was still a no-op.
    check: (data) =>
      filledList(data, 'sources')
        ? null
        : {
            key: 'sources',
            message: '必须给 sources（至少一条字段改名：name 与 destinations）',
            severity: 'warning',
          },
  },
  'sort-data': {
    params: [{ key: 'field', message: '必须给 field（按哪个列排序）' }],
    check: (data) => oneOfEnum(data, 'direction', ['asc', 'desc']),
  },
  'log-data': {
    params: [{ key: 'text', message: '必须给 text（要写入日志的内容）' }],
  },
  'insert-data': {
    check: (data) =>
      filledList(data, 'dataList', 'data') ? null : '必须给 dataList（要插入的行，非空数组）',
  },
  'delete-data': {
    check: (data) =>
      data['clearAll'] === true ||
      (Number.isFinite(Number(data['key'])) && Number(data['key']) >= 0)
        ? null
        : '必须指明删除目标：clearAll:true 或要删除的行号 key',
  },

  // --- control flow --------------------------------------------------------
  'repeat-task': {
    params: [{ key: 'repeatFor', message: '必须给 repeatFor（重复次数）' }],
  },
  conditions: {
    check: (data) =>
      hasConditionsContent(data)
        ? null
        : 'conditions 没有可判断的内容：请给 code（页面内求值的 JS 表达式）或非空的 conditions 行',
  },
  'while-loop': {
    // The editor builds a condition tree; generated graphs give `code`.
    check: (data) =>
      hasConditionsContent(data)
        ? null
        : 'while-loop 没有可判断的条件：请给 code（页面内求值的 JS 表达式）或非空的 conditions 行',
  },
  'loop-data': {
    // Each source needs a different field; demanding `loopData` unconditionally
    // refused a correctly built elements/variable loop.
    check: (data) => {
      const through = String(data['loopThrough'] ?? '').trim()
      if (through === 'elements') {
        return isFilled(data['elementSelector'])
          ? null
          : '元素循环必须给 elementSelector（要遍历元素的选择器，支持 CSS 与 XPath）'
      }
      if (through === 'variable') {
        return isFilled(data['variableName'])
          ? null
          : '变量循环必须给 variableName（要遍历的变量名）'
      }
      if (through === 'custom-data') {
        return filledList(data, 'data', 'loopData')
          ? null
          : '必须给 loopData（要遍历的数据，非空数组或 JSON 字符串）'
      }
      // numbers has defaults (1..10), table sources read the runtime dataTable,
      // and google-sheets fails at run time with its own "not configured" error.
      return null
    },
  },
  'loop-elements': { locator: LOCATOR_MESSAGE },
}

/**
 * The trigger block's per-kind required field — MOVED here from
 * `lib/workflow/validation` so both the record gate and the run gate read one
 * implementation. Returns the missing field name, or null when configured.
 */
export function missingTriggerParam(
  type: string,
  data: Record<string, unknown> | undefined,
): string | null {
  const isNonEmptyString = (value: unknown): boolean =>
    typeof value === 'string' && value.trim() !== ''
  switch (type) {
    case 'visit-web':
      return isNonEmptyString(data?.['url']) ? null : 'url'
    case 'keyboard-shortcut':
      return isNonEmptyString(data?.['shortcut']) ? null : 'shortcut'
    case 'context-menu':
      return isNonEmptyString(data?.['contextMenuName']) ? null : 'contextMenuName'
    case 'interval': {
      const raw = data?.['interval']
      const minutes = typeof raw === 'number' ? raw : Number(raw)
      return Number.isFinite(minutes) && minutes > 0 ? null : 'interval'
    }
    case 'specific-day':
      return Array.isArray(data?.['days']) && data['days'].length > 0 ? null : 'days'
    case 'date':
      return isNonEmptyString(data?.['date']) ? null : 'date'
    case 'element-change': {
      const observe = data?.['observeElement']
      const selector =
        observe && typeof observe === 'object'
          ? (observe as Record<string, unknown>)['selector']
          : undefined
      return isNonEmptyString(selector) ? null : 'observeElement.selector'
    }
    default:
      return null
  }
}

/**
 * Every missing requirement of one block call. Unknown blocks and the trigger
 * kinds this build does not arm produce nothing — the run gate handles those
 * separately, and blocking an unknown shape would false-positive on imported
 * graphs.
 *
 * `skipMustReference` is for the record gate's PRE-execution pass: a
 * `mustReference` parameter (only `save-local.value`) may still be a raw
 * literal at that point that the dynamic-data rewriter turns into a
 * `{{reference}}` before the node is recorded, so refusing it there would
 * break the corrected "collector, then reference" pipeline. The gate re-runs
 * on the post-rewrite data before the node is appended.
 */
export function missingRequirements(
  blockId: string,
  data: Record<string, unknown>,
  opts: { skipMustReference?: boolean } = {},
): RequirementProblem[] {
  if (blockId === 'trigger') {
    // A block may carry several triggers; a disabled spec can never fire, so it
    // is not a requirement of the block.
    const problems: RequirementProblem[] = []
    for (const spec of normalizeTriggers(data)) {
      if (spec.enabled === false) continue
      const missing = missingTriggerParam(spec.type, spec.data)
      if (missing) {
        problems.push({
          key: missing,
          message: `触发器类型 '${spec.type}' 必须配置 ${missing}`,
        })
      }
    }
    return problems
  }

  const requirements = REQUIREMENTS[blockId]
  if (!requirements) return []
  const problems: RequirementProblem[] = []

  for (const param of requirements.params ?? []) {
    if (param.when && !param.when(data)) continue
    const value = data[param.key]
    if (param.mustReference) {
      if (opts.skipMustReference) continue
      if (typeof value === 'string' && value.trim() !== '') {
        if (!value.includes('{{')) {
          problems.push({
            key: param.key,
            message: `${param.message}${REFERENCE_MESSAGE_SUFFIX}`,
          })
          continue
        }
      } else {
        problems.push({ key: param.key, message: param.message })
        continue
      }
      continue
    }
    if (!isFilled(value)) problems.push({ key: param.key, message: param.message })
  }

  for (const group of requirements.anyOf ?? []) {
    if (group.keys.some((key) => isFilled(data[key]))) continue
    problems.push({ key: group.keys.join('|'), message: group.message })
  }

  if (requirements.locator && !hasLocator(data)) {
    problems.push({ key: 'selector', message: requirements.locator })
  }

  if (requirements.check) {
    const found = requirements.check(data)
    if (found) {
      problems.push(typeof found === 'string' ? { key: 'parameters', message: found } : found)
    }
  }

  return problems
}

/**
 * Unconditional requirements of one block, for the LLM tool schema's JSON
 * `required` — conditional (`when`) and shape-based (`locator` / `anyOf` /
 * `check`) requirements cannot be expressed there and stay gate-enforced.
 * Unknown blocks (and blocks with only conditional requirements) yield `[]`.
 */
export function schemaRequiredArgs(blockId: string): string[] {
  if (blockId === 'trigger') return []
  const requirements = REQUIREMENTS[blockId]
  if (!requirements) return []
  return [
    ...(requirements.params ?? []).filter((param) => !param.when).map((param) => param.key),
    ...(requirements.schemaRequired ?? []),
  ]
}

/**
 * Compose the refusal handed back to the model. Bilingual like
 * `SCRIPT_REFUSAL`: the English lead-in names the failure class, the Chinese
 * body carries the per-parameter fixes.
 */
export function formatRequirementRefusal(
  blockName: string,
  problems: readonly RequirementProblem[],
): string {
  const body = problems.map((problem) => `· ${problem.key}: ${problem.message}`).join('\n')
  return (
    `Refused: ${blockName} is missing required parameters, so NOTHING was executed or recorded. ` +
    `已拒绝：${blockName} 缺少必填参数，本次调用未执行、未记录节点。请补齐后重试：\n${body}`
  )
}
