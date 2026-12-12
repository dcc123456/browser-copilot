/**
 * Dependency-free spreadsheet reader for the `parse-excel` operator.
 *
 * Supports `.xlsx` (the OOXML subset Excel actually writes: workbook,
 * relationships, shared strings, styles, one worksheet) and `.csv`
 * (RFC-4180 with delimiter / BOM handling). The parser runs unchanged in the
 * extension service worker and in the headless Runner, so both hosts produce
 * identical rows.
 *
 * `.xls` (BIFF), encrypted workbooks and Zip64 are rejected explicitly.
 *
 * @module lib/workflow/excel-parse
 */

import { ZipArchive, ZipError } from '../zip/zip-archive'

export type SpreadsheetErrorCode =
  'EXCEL_PARSE_FAILED' | 'EXCEL_SHEET_NOT_FOUND' | 'EXCEL_LEGACY_FORMAT_UNSUPPORTED'

/** Error whose message carries a structured code prefix (see failure-code.ts). */
export class SpreadsheetParseError extends Error {
  readonly code: SpreadsheetErrorCode

  constructor(code: SpreadsheetErrorCode, message: string) {
    super(`${code}: ${message}`)
    this.name = 'SpreadsheetParseError'
    this.code = code
  }
}

/** A converted cell: strings, numbers, booleans, or null for an empty cell. */
export type SpreadsheetCell = string | number | boolean | null

/** One object row: a leaf value, or (nested key mode) an object of the same shape. */
export interface SpreadsheetRow {
  [key: string]: SpreadsheetCell | SpreadsheetRow
}

/**
 * How the header rows become object keys.
 * - `path`: every level joined by the separator (`收入项/固定工资/基本工资`).
 * - `leaf`: the most specific level only, ancestors prepended on collision.
 * - `nested`: one object per level instead of a joined key.
 */
export type SpreadsheetKeyMode = 'path' | 'leaf' | 'nested'

export interface SpreadsheetParseOptions {
  /** Worksheet name for `.xlsx`; empty/undefined picks the first sheet. */
  sheetName?: string
  /** Treat the first row as the object keys (default true). */
  hasHeader?: boolean
  /** Rows that together form the header (default 1, max 10). */
  headerRows?: number
  /** Key shape for a multi-row header (default `path`). */
  headerKeyMode?: SpreadsheetKeyMode
  /** Level joiner for `path` / `leaf` (default `/`). */
  headerKeySeparator?: string
}

export interface ParsedSpreadsheet {
  /** Selected worksheet name (`.csv` uses the file's base name). */
  sheetName: string
  /** Object rows (header-keyed). Excludes the header rows. */
  rows: SpreadsheetRow[]
  /** The 2-D values as parsed, including the header row. */
  rawRows: SpreadsheetCell[][]
}

const UTF8 = new TextDecoder('utf-8')

const MAX_HEADER_ROWS = 10

/** The row-shaping choices, resolved once so every format shares the rules. */
interface TableShape {
  hasHeader: boolean
  headerRows: number
  keyMode: SpreadsheetKeyMode
  separator: string
}

function resolveShape(options: SpreadsheetParseOptions): TableShape {
  const requested = Math.floor(Number(options.headerRows))
  const headerRows = Number.isFinite(requested)
    ? Math.min(MAX_HEADER_ROWS, Math.max(1, requested))
    : 1
  const separator =
    typeof options.headerKeySeparator === 'string' &&
    options.headerKeySeparator.replace(/[\r\n]/g, '') !== ''
      ? options.headerKeySeparator.replace(/[\r\n]/g, '')
      : '/'
  const mode = options.headerKeyMode ?? 'path'
  return {
    hasHeader: options.hasHeader !== false,
    headerRows,
    keyMode: mode === 'leaf' || mode === 'nested' ? mode : 'path',
    separator,
  }
}

/**
 * Parse an `.xlsx` / `.csv` byte payload.
 *
 * Throws `SpreadsheetParseError` (`EXCEL_PARSE_FAILED`,
 * `EXCEL_SHEET_NOT_FOUND`, `EXCEL_LEGACY_FORMAT_UNSUPPORTED`).
 */
export async function parseSpreadsheet(
  bytes: Uint8Array,
  fileName: string,
  options: SpreadsheetParseOptions = {},
): Promise<ParsedSpreadsheet> {
  const extension = fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase()
  const shape = resolveShape(options)

  if (extension === 'xls' || hasOleMagic(bytes)) {
    throw new SpreadsheetParseError(
      'EXCEL_LEGACY_FORMAT_UNSUPPORTED',
      `"${fileName}" is a legacy .xls workbook (or an encrypted spreadsheet). Save it as .xlsx or .csv and try again.`,
    )
  }

  // Content wins over the extension: export systems routinely name a
  // delimited text file `.xlsx`, and trusting the name turned a perfectly
  // readable export into "zip container is truncated or malformed".
  if (isZip(bytes)) {
    return parseXlsx(bytes, options.sheetName, shape)
  }
  if (extension === 'csv' || extension === 'txt') {
    return parseCsv(bytes, fileName, shape)
  }
  if (extension === 'xlsx' && looksLikeDelimitedText(bytes)) {
    return parseCsv(bytes, fileName, shape)
  }
  if (extension === 'xlsx') {
    throw new SpreadsheetParseError(
      'EXCEL_PARSE_FAILED',
      `"${fileName}" is named .xlsx but is neither a ZIP workbook nor readable text. ` +
        'The download may be incomplete, or the file is not a real .xlsx — re-export it as .xlsx or .csv.',
    )
  }
  throw new SpreadsheetParseError(
    'EXCEL_PARSE_FAILED',
    `"${fileName}" is not a supported spreadsheet. Expected .xlsx or .csv.`,
  )
}

// --- Format sniffing ---------------------------------------------------------

function hasOleMagic(bytes: Uint8Array): boolean {
  const magic = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
  return bytes.length >= magic.length && magic.every((byte, index) => bytes[index] === byte)
}

function isZip(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  )
}

/**
 * Whether a misnamed `.xlsx` is really delimiter-separated UTF-8 text.
 *
 * The probe rejects NUL bytes and invalid UTF-8: a binary workbook fragment
 * must keep failing loudly, and this parser does not guess a text encoding
 * (GBK exports stay unsupported). A delimiter or line break distinguishes a
 * table from arbitrary binary that happens to decode.
 */
function looksLikeDelimitedText(bytes: Uint8Array): boolean {
  const probe = bytes.subarray(0, Math.min(bytes.length, 64 * 1024))
  if (probe.length === 0) return false
  for (const byte of probe) if (byte === 0) return false
  const text = UTF8.decode(probe)
  if (text.includes('\ufffd')) return false
  return /[,\t;\r\n]/.test(text)
}

// --- XML helpers -------------------------------------------------------------

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const codePoint = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(codePoint) ? safeFromCodePoint(codePoint) : whole
    }
    if (body.startsWith('#')) {
      const codePoint = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(codePoint) ? safeFromCodePoint(codePoint) : whole
    }
    switch (body) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default:
        return whole
    }
  })
}

function safeFromCodePoint(codePoint: number): string {
  if (codePoint < 0 || codePoint > 0x10ffff) return ''
  try {
    return String.fromCodePoint(codePoint)
  } catch {
    return ''
  }
}

function xmlAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {}
  const pattern = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source))) {
    const name = match[1]!
    const value = match[3] ?? match[4] ?? ''
    attributes[name] = decodeXmlEntities(value)
  }
  return attributes
}

/** Inner XML of the first `<tag>` element (namespace prefix tolerated). */
function xmlSegment(xml: string, tag: string): string {
  const openPattern = new RegExp(`<(?:[\\w.-]+:)?${tag}\\b[^>]*>`, 'i')
  const open = openPattern.exec(xml)
  if (!open) return ''
  const contentStart = open.index + open[0].length
  const closePattern = new RegExp(`</(?:[\\w.-]+:)?${tag}\\s*>`, 'gi')
  closePattern.lastIndex = contentStart
  const close = closePattern.exec(xml)
  if (!close) return ''
  return xml.slice(contentStart, close.index)
}

/** Text of every `<t>` run inside a shared-string / inline-string fragment. */
function collectTextRuns(fragment: string): string {
  const pattern = /<(?:[\w.-]+:)?t\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?t\s*>)/gi
  let text = ''
  let match: RegExpExecArray | null
  while ((match = pattern.exec(fragment))) {
    text += decodeXmlEntities(match[1] ?? '')
  }
  return text
}

// --- Workbook structure ------------------------------------------------------

interface WorkbookSheet {
  name: string
  relationId: string
}

function parseWorkbookSheets(xml: string): WorkbookSheet[] {
  const sheetsXml = xmlSegment(xml, 'sheets') || xml
  const pattern = /<(?:[\w.-]+:)?sheet\b([^>]*?)\/?>/gi
  const sheets: WorkbookSheet[] = []
  let match: RegExpExecArray | null
  while ((match = pattern.exec(sheetsXml))) {
    const attributes = xmlAttributes(match[1] ?? '')
    const name = attributes['name']?.trim() ?? ''
    if (!name) continue
    sheets.push({ name, relationId: attributes['r:id'] ?? attributes['relationshipId'] ?? '' })
  }
  return sheets
}

function parseWorksheetRelationships(xml: string): Map<string, string> {
  const relationships = new Map<string, string>()
  const pattern = /<(?:[\w.-]+:)?Relationship\b([^>]*?)\/?>/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(xml))) {
    const attributes = xmlAttributes(match[1] ?? '')
    const id = attributes['Id'] ?? attributes['id'] ?? ''
    const type = attributes['Type'] ?? attributes['type'] ?? ''
    const target = attributes['Target'] ?? attributes['target'] ?? ''
    if (id && target && type.endsWith('/worksheet')) relationships.set(id, target)
  }
  return relationships
}

function resolveZipTarget(basePath: string, target: string): string {
  const clean = target.replace(/\\/g, '/').trim()
  const combined = clean.startsWith('/') ? clean.slice(1) : `${basePath}/${clean}`
  const parts: string[] = []
  for (const segment of combined.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') parts.pop()
    else parts.push(segment)
  }
  return parts.join('/')
}

// --- Styles ------------------------------------------------------------------

type DateKind = 'none' | 'date' | 'time' | 'datetime'

interface StyleInfo {
  dateKind: DateKind
}

function builtinDateKind(numberFormatId: number): DateKind {
  if (numberFormatId === 22) return 'datetime'
  if (
    (numberFormatId >= 14 && numberFormatId <= 17) ||
    (numberFormatId >= 27 && numberFormatId <= 31) ||
    numberFormatId === 36 ||
    (numberFormatId >= 50 && numberFormatId <= 54) ||
    numberFormatId === 57 ||
    numberFormatId === 58
  ) {
    return 'date'
  }
  if (
    (numberFormatId >= 18 && numberFormatId <= 21) ||
    (numberFormatId >= 32 && numberFormatId <= 35) ||
    (numberFormatId >= 45 && numberFormatId <= 47) ||
    (numberFormatId >= 55 && numberFormatId <= 56)
  ) {
    return 'time'
  }
  return 'none'
}

function dateKindFromFormatCode(formatCode: string): DateKind {
  const elapsedTime = /\[(h+|m+|s+)\]/i.test(formatCode)
  const stripped = formatCode
    .replace(/"[^"]*"/g, '')
    .replace(/\\[\s\S]/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/[_*][\s\S]/g, '')
    .toLowerCase()

  const hasTime = elapsedTime || /[hs]/.test(stripped) || /am\/pm/.test(stripped)
  const hasDate = /[yd]/.test(stripped) || (!hasTime && /m/.test(stripped))
  if (hasDate && hasTime) return 'datetime'
  if (hasDate) return 'date'
  if (hasTime) return 'time'
  return 'none'
}

function parseStyles(xml: string | null): StyleInfo[] {
  if (!xml) return []

  const customFormats = new Map<number, string>()
  const numFmtPattern = /<(?:[\w.-]+:)?numFmt\b([^>]*?)\/?>/gi
  let numFmtMatch: RegExpExecArray | null
  while ((numFmtMatch = numFmtPattern.exec(xml))) {
    const attributes = xmlAttributes(numFmtMatch[1] ?? '')
    const id = Number.parseInt(attributes['numFmtId'] ?? '', 10)
    if (Number.isFinite(id)) customFormats.set(id, attributes['formatCode'] ?? '')
  }

  const cellXfs = xmlSegment(xml, 'cellXfs')
  if (!cellXfs) return []
  const styles: StyleInfo[] = []
  const xfPattern = /<(?:[\w.-]+:)?xf\b([^>]*?)\/?>/gi
  let xfMatch: RegExpExecArray | null
  while ((xfMatch = xfPattern.exec(cellXfs))) {
    const attributes = xmlAttributes(xfMatch[1] ?? '')
    const id = Number.parseInt(attributes['numFmtId'] ?? '0', 10) || 0
    let dateKind = builtinDateKind(id)
    if (dateKind === 'none') {
      const custom = customFormats.get(id)
      if (custom !== undefined) dateKind = dateKindFromFormatCode(custom)
    }
    styles.push({ dateKind })
  }
  return styles
}

// --- Worksheet rows ----------------------------------------------------------

function columnIndexFromRef(reference: string): number | null {
  const letters = /^([A-Za-z]+)/.exec(reference.trim())?.[1]
  if (!letters) return null
  let index = 0
  for (const letter of letters.toUpperCase()) {
    index = index * 26 + (letter.charCodeAt(0) - 64)
  }
  return index - 1
}

function excelSerialToDate(serial: number): Date | null {
  if (!Number.isFinite(serial) || serial < 0) return null
  // Excel's 1900 date system counts the fictitious 1900-02-29; serials before
  // it are one day ahead of the 1899-12-30 epoch.
  const days = serial < 60 ? serial + 1 : serial
  const date = new Date(Date.UTC(1899, 11, 30) + Math.round(days * 86400000))
  return Number.isNaN(date.getTime()) ? null : date
}

function formatDateCell(serial: number, kind: DateKind): SpreadsheetCell {
  const date = excelSerialToDate(serial)
  if (!date) return serial
  const iso = date.toISOString()
  if (kind === 'date') return iso.slice(0, 10)
  return iso
}

function parseNumericCell(raw: string, style: StyleInfo | undefined): SpreadsheetCell {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const value = Number(trimmed)
  if (!Number.isFinite(value)) return raw
  if (style && style.dateKind !== 'none') return formatDateCell(value, style.dateKind)
  return value
}

function parseCellValue(
  attributes: Record<string, string>,
  inner: string,
  sharedStrings: readonly string[],
  styles: readonly StyleInfo[],
): SpreadsheetCell {
  const type = (attributes['t'] ?? '').toLowerCase()

  if (type === 'inlinestr') {
    return collectTextRuns(xmlSegment(inner, 'is'))
  }

  const valueMatch = /<(?:[\w.-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?v\s*>/i.exec(inner)
  const raw = valueMatch ? decodeXmlEntities(valueMatch[1] ?? '') : ''
  if (raw === '') return null

  if (type === 's') {
    const index = Number.parseInt(raw, 10)
    return Number.isFinite(index) ? (sharedStrings[index] ?? null) : null
  }
  if (type === 'b') return raw.trim() === '1' || raw.trim().toLowerCase() === 'true'
  if (type === 'str' || type === 'd' || type === 'e') return raw

  const styleIndex = attributes['s'] === undefined ? 0 : Number.parseInt(attributes['s'], 10)
  return parseNumericCell(raw, Number.isFinite(styleIndex) ? styles[styleIndex] : undefined)
}

/** A worksheet row with its 1-based sheet row number (merge ranges address it). */
interface WorksheetRow {
  number: number
  cells: SpreadsheetCell[]
}

/** A `<mergeCell ref="A1:E1"/>` rectangle, 1-based rows and 0-based columns. */
interface MergeRange {
  topRow: number
  bottomRow: number
  leftCol: number
  rightCol: number
}

/**
 * Merged cells keep their value only in the top-left corner, so a multi-row
 * header arrives with the group names missing from every column they span.
 */
function parseMergeRanges(xml: string): MergeRange[] {
  const section = xmlSegment(xml, 'mergeCells')
  if (!section) return []
  const ranges: MergeRange[] = []
  const pattern = /<(?:[\w.-]+:)?mergeCell\b([^>]*?)\/?>/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(section))) {
    const ref = xmlAttributes(match[1] ?? '')['ref'] ?? ''
    const [from, to] = ref.split(':')
    const start = cellAddress(from ?? '')
    const end = cellAddress(to ?? from ?? '')
    if (!start || !end) continue
    ranges.push({
      topRow: Math.min(start.row, end.row),
      bottomRow: Math.max(start.row, end.row),
      leftCol: Math.min(start.column, end.column),
      rightCol: Math.max(start.column, end.column),
    })
  }
  return ranges
}

/** `B7` -> `{ row: 7, column: 1 }`; null for anything unparseable. */
function cellAddress(ref: string): { row: number; column: number } | null {
  const match = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(ref.trim())
  if (!match) return null
  const column = columnIndexFromRef(match[1]!)
  const row = Number.parseInt(match[2]!, 10)
  return column === null || !Number.isFinite(row) ? null : { row, column }
}

function parseWorksheetRows(
  xml: string,
  sharedStrings: readonly string[],
  styles: readonly StyleInfo[],
): WorksheetRow[] {
  const sheetData = xmlSegment(xml, 'sheetData') || xml
  const rows: WorksheetRow[] = []
  const rowPattern = /<(?:[\w.-]+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?row\s*>)/gi
  let rowMatch: RegExpExecArray | null
  while ((rowMatch = rowPattern.exec(sheetData))) {
    const rowXml = rowMatch[2] ?? ''
    if (!rowXml.trim()) continue

    const cells: SpreadsheetCell[] = []
    let nextColumn = 0
    const cellPattern = /<(?:[\w.-]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?c\s*>)/gi
    let cellMatch: RegExpExecArray | null
    while ((cellMatch = cellPattern.exec(rowXml))) {
      const attributes = xmlAttributes(cellMatch[1] ?? '')
      const reference = attributes['r']
      let column = reference ? columnIndexFromRef(reference) : nextColumn
      if (column === null || column < 0) column = nextColumn
      while (cells.length < column) cells.push(null)
      cells[column] = parseCellValue(attributes, cellMatch[2] ?? '', sharedStrings, styles)
      nextColumn = column + 1
    }

    while (cells.length > 0 && isBlankCell(cells[cells.length - 1]!)) cells.pop()
    if (cells.some((cell) => !isBlankCell(cell))) {
      const declared = Number.parseInt(xmlAttributes(rowMatch[1] ?? '')['r'] ?? '', 10)
      rows.push({ number: Number.isFinite(declared) ? declared : rows.length + 1, cells })
    }
  }
  return rows
}

function isBlankCell(value: SpreadsheetCell | undefined): boolean {
  return value === null || value === undefined || value === ''
}

// --- XLSX --------------------------------------------------------------------

/**
 * Maps generic ZIP failures to the spreadsheet parser's established messages.
 * The codes are shared, but workbook-specific wording is what existing callers
 * and tests expect.
 */
function workbookZipError(error: ZipError): SpreadsheetParseError {
  const entry = error.entryName === undefined ? '' : `"${error.entryName}"`
  switch (error.code) {
    case 'ZIP_TRUNCATED':
      return new SpreadsheetParseError(
        'EXCEL_PARSE_FAILED',
        'The .xlsx zip container is truncated or malformed.',
      )
    case 'ZIP_ZIP64_UNSUPPORTED':
      return new SpreadsheetParseError(
        'EXCEL_PARSE_FAILED',
        'Zip64 workbooks are not supported; re-save the file as a regular .xlsx.',
      )
    case 'ZIP_CENTRAL_DIRECTORY_OUT_OF_BOUNDS':
      return new SpreadsheetParseError(
        'EXCEL_PARSE_FAILED',
        'The .xlsx central directory is out of bounds.',
      )
    case 'ZIP_CENTRAL_DIRECTORY_MALFORMED':
    case 'ZIP_TOO_MANY_ENTRIES':
      return new SpreadsheetParseError(
        'EXCEL_PARSE_FAILED',
        'The .xlsx central directory is malformed.',
      )
    case 'ZIP_ENTRY_NAME_TRUNCATED':
      return new SpreadsheetParseError('EXCEL_PARSE_FAILED', 'The .xlsx entry name is truncated.')
    case 'ZIP_ENTRY_LOCAL_HEADER_INVALID':
      return new SpreadsheetParseError(
        'EXCEL_PARSE_FAILED',
        `The .xlsx entry ${entry} has an invalid local header.`,
      )
    case 'ZIP_ENTRY_TRUNCATED':
      return new SpreadsheetParseError(
        'EXCEL_PARSE_FAILED',
        `The .xlsx entry ${entry} is truncated.`,
      )
    case 'ZIP_ENTRY_MISSING':
      return new SpreadsheetParseError('EXCEL_PARSE_FAILED', `The workbook is missing ${entry}.`)
    case 'ZIP_ENCRYPTED_UNSUPPORTED':
      return new SpreadsheetParseError(
        'EXCEL_PARSE_FAILED',
        'Encrypted workbooks are not supported; remove the password and try again.',
      )
    case 'ZIP_ENTRY_TOO_LARGE':
      return new SpreadsheetParseError(
        'EXCEL_PARSE_FAILED',
        `The workbook entry ${entry} is too large to parse.`,
      )
    case 'ZIP_TOTAL_TOO_LARGE':
      return new SpreadsheetParseError(
        'EXCEL_PARSE_FAILED',
        'The workbook is too large to parse safely.',
      )
    case 'ZIP_METHOD_UNSUPPORTED':
      return new SpreadsheetParseError(
        'EXCEL_PARSE_FAILED',
        `The workbook uses unsupported compression method ${error.method ?? 'unknown'}.`,
      )
    case 'ZIP_DECOMPRESS_FAILED':
      return new SpreadsheetParseError(
        'EXCEL_PARSE_FAILED',
        `The workbook entry ${entry} could not be decompressed.`,
      )
    case 'ZIP_DECOMPRESSED_TOO_LARGE':
      return new SpreadsheetParseError(
        'EXCEL_PARSE_FAILED',
        'A workbook entry decompressed beyond the size limit.',
      )
    case 'ZIP_DECOMPRESSION_UNAVAILABLE':
      return new SpreadsheetParseError(
        'EXCEL_PARSE_FAILED',
        'This environment cannot decompress .xlsx files (DecompressionStream is unavailable).',
      )
    default:
      return new SpreadsheetParseError('EXCEL_PARSE_FAILED', error.message)
  }
}

async function parseXlsx(
  bytes: Uint8Array,
  requestedSheet: string | undefined,
  shape: TableShape,
): Promise<ParsedSpreadsheet> {
  try {
    return await parseXlsxArchive(bytes, requestedSheet, shape)
  } catch (error) {
    if (error instanceof SpreadsheetParseError) throw error
    if (error instanceof ZipError) throw workbookZipError(error)
    throw error
  }
}

async function parseXlsxArchive(
  bytes: Uint8Array,
  requestedSheet: string | undefined,
  shape: TableShape,
): Promise<ParsedSpreadsheet> {
  const archive = ZipArchive.open(bytes)
  if (!archive.has('xl/workbook.xml')) {
    throw new SpreadsheetParseError(
      'EXCEL_PARSE_FAILED',
      'The file is a zip archive but not an .xlsx workbook (xl/workbook.xml is missing).',
    )
  }

  const workbookXml = await archive.readText('xl/workbook.xml')
  const sheets = parseWorkbookSheets(workbookXml)
  if (sheets.length === 0) {
    throw new SpreadsheetParseError('EXCEL_PARSE_FAILED', 'The workbook contains no worksheets.')
  }

  const wantedName = requestedSheet?.trim() ?? ''
  const selected = wantedName ? sheets.find((sheet) => sheet.name === wantedName) : sheets[0]
  if (!selected) {
    const available = sheets.map((sheet) => `"${sheet.name}"`).join(', ')
    throw new SpreadsheetParseError(
      'EXCEL_SHEET_NOT_FOUND',
      `Worksheet "${wantedName}" was not found. Available worksheets: ${available}.`,
    )
  }

  const relationships = archive.has('xl/_rels/workbook.xml.rels')
    ? parseWorksheetRelationships(await archive.readText('xl/_rels/workbook.xml.rels'))
    : new Map<string, string>()
  const relationTarget = selected.relationId ? relationships.get(selected.relationId) : undefined
  const sheetPath = relationTarget
    ? resolveZipTarget('xl', relationTarget)
    : `xl/worksheets/sheet${sheets.indexOf(selected) + 1}.xml`
  if (!archive.has(sheetPath)) {
    throw new SpreadsheetParseError(
      'EXCEL_PARSE_FAILED',
      `The worksheet "${selected.name}" is missing from the workbook archive.`,
    )
  }

  const worksheetXml = await archive.readText(sheetPath)
  const sharedStrings = archive.has('xl/sharedStrings.xml')
    ? parseSharedStrings(await archive.readText('xl/sharedStrings.xml'))
    : []
  const styles = archive.has('xl/styles.xml')
    ? parseStyles(await archive.readText('xl/styles.xml'))
    : []
  const worksheetRows = parseWorksheetRows(worksheetXml, sharedStrings, styles)
  applyMergeRanges(worksheetRows, parseMergeRanges(worksheetXml), shape.headerRows)
  return buildTable(
    worksheetRows.map((row) => row.cells),
    shape,
    selected.name,
  )
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = []
  const pattern = /<(?:[\w.-]+:)?si\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?si\s*>)/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(xml))) {
    const inner = (match[1] ?? '')
      .replace(/<(?:[\w.-]+:)?rPh\b[\s\S]*?<\/(?:[\w.-]+:)?rPh\s*>/gi, '')
      .replace(/<(?:[\w.-]+:)?phoneticPr\b[^>]*\/?>/gi, '')
    strings.push(collectTextRuns(inner))
  }
  return strings
}

// --- CSV ---------------------------------------------------------------------

function detectCsvDelimiter(text: string): string {
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 }
  const limit = Math.min(text.length, 64 * 1024)
  let inQuotes = false
  for (let index = 0; index < limit; index += 1) {
    const char = text[index]!
    if (char === '"') {
      if (inQuotes && text[index + 1] === '"') index += 1
      else inQuotes = !inQuotes
    } else if (!inQuotes && char in counts) {
      counts[char] = counts[char]! + 1
    }
  }
  const ranked = [',', ';', '\t'].sort((left, right) => counts[right]! - counts[left]!)
  return ranked[0]!
}

function parseCsvRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let fieldStarted = false
  let inQuotes = false

  const pushField = () => {
    row.push(field)
    field = ''
    fieldStarted = false
  }
  const pushRow = () => {
    pushField()
    rows.push(row)
    row = []
  }

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          inQuotes = false
        }
      } else {
        field += char
      }
      continue
    }

    if (char === '"' && field === '') {
      inQuotes = true
      fieldStarted = true
    } else if (char === delimiter) {
      pushField()
    } else if (char === '\n') {
      pushRow()
    } else if (char === '\r') {
      if (text[index + 1] !== '\n') pushRow()
    } else {
      field += char
      fieldStarted = true
    }
  }

  if (field !== '' || row.length > 0 || fieldStarted) pushField()
  if (row.length > 0) rows.push(row)
  return rows
}

function sheetNameFromFileName(fileName: string): string {
  const base = (fileName.split(/[\\/]/).pop() ?? fileName).trim()
  const dot = base.lastIndexOf('.')
  return (dot > 0 ? base.slice(0, dot) : base) || 'CSV'
}

function parseCsv(bytes: Uint8Array, fileName: string, shape: TableShape): ParsedSpreadsheet {
  // Some exporters prepend more than one BOM; strip the whole run or the first
  // header/cell keeps an invisible U+FEFF.
  const text = UTF8.decode(bytes).replace(/^\ufeff+/, '')
  const delimiter = detectCsvDelimiter(text)
  return buildTable(parseCsvRows(text, delimiter), shape, sheetNameFromFileName(fileName))
}

// --- Merged cells ------------------------------------------------------------

/**
 * Copies each merged region's top-left value across the region. Only blank
 * members are filled, so a cell carrying its own value keeps it. Runs only for a
 * multi-row header: single-row headers keep their established output.
 */
function applyMergeRanges(
  rows: WorksheetRow[],
  merges: readonly MergeRange[],
  headerRows: number,
): void {
  if (headerRows <= 1 || merges.length === 0) return
  const byNumber = new Map(rows.map((row) => [row.number, row.cells]))
  for (const range of merges) {
    const source = byNumber.get(range.topRow)?.[range.leftCol]
    if (source === undefined || isBlankCell(source)) continue
    for (let number = range.topRow; number <= range.bottomRow; number += 1) {
      const cells = byNumber.get(number)
      if (!cells) continue
      for (let column = range.leftCol; column <= range.rightCol; column += 1) {
        while (cells.length <= column) cells.push(null)
        if (isBlankCell(cells[column]!)) cells[column] = source
      }
    }
  }
}

// --- Row shaping -------------------------------------------------------------

function buildTable(
  parsedRows: SpreadsheetCell[][],
  shape: TableShape,
  sheetName: string,
): ParsedSpreadsheet {
  const rawRows = parsedRows.filter((row) => row.some((cell) => !isBlankCell(cell)))
  const width = rawRows.reduce((max, row) => Math.max(max, row.length), 0)
  if (width === 0) return { sheetName, rows: [], rawRows }

  if (!shape.hasHeader) {
    const headers = Array.from({ length: width }, (_, index) => `column${index + 1}`)
    return {
      sheetName,
      rawRows,
      rows: rawRows.map((row) => rowToObject(row, headers)),
    }
  }

  const headerRowCount = Math.min(shape.headerRows, rawRows.length)
  if (headerRowCount > 1) inheritBlankHeaderCells(rawRows, headerRowCount, width)
  const levels = headerLevels(rawRows, headerRowCount, width)
  const keys = shape.keyMode === 'nested' ? [] : buildKeys(levels, shape, width)
  return {
    sheetName,
    rawRows,
    rows: rawRows
      .slice(headerRowCount)
      .map((row) =>
        shape.keyMode === 'nested'
          ? rowToNested(row, levels, shape.separator)
          : rowToObject(row, keys),
      ),
  }
}

/**
 * A blank header cell repeats the level above it: exporters merge the region in
 * the UI yet store the parent value only once, leaving nothing below it.
 */
function inheritBlankHeaderCells(rows: SpreadsheetCell[][], headerRows: number, width: number) {
  for (let index = 1; index < headerRows; index += 1) {
    const row = rows[index]!
    const above = rows[index - 1]!
    for (let column = 0; column < width; column += 1) {
      while (row.length <= column) row.push(null)
      const inherited = above[column]
      if (isBlankCell(row[column]!) && inherited !== undefined && !isBlankCell(inherited)) {
        row[column] = inherited
      }
    }
  }
}

/** Per column: the header levels top-down, blanks dropped, repeats collapsed. */
function headerLevels(
  rows: SpreadsheetCell[][],
  headerRows: number,
  width: number,
): SpreadsheetCell[][] {
  return Array.from({ length: width }, (_, column) => {
    const path: SpreadsheetCell[] = []
    for (let index = 0; index < headerRows; index += 1) {
      const cell = rows[index]?.[column]
      if (cell === undefined || isBlankCell(cell)) continue
      const text = typeof cell === 'string' ? cell.trim() : String(cell)
      if (text === '') continue
      if (path[path.length - 1] !== text) path.push(text)
    }
    return path
  })
}

/** Object keys for `path` / `leaf`, de-duplicated the way single headers were. */
function buildKeys(levels: SpreadsheetCell[][], shape: TableShape, width: number): string[] {
  const used = new Set<string>()
  const keys: string[] = []
  for (let index = 0; index < width; index += 1) {
    const candidates = keyCandidates(levels[index] ?? [], shape, index)
    const collisionFree = candidates.find((candidate) => !used.has(candidate))
    const key = collisionFree ?? dedupe(candidates[candidates.length - 1]!, used)
    used.add(key)
    keys.push(key)
  }
  return keys
}

/**
 * Least-qualified key first: `leaf` starts at the most specific level and gains
 * an ancestor on collision, `path` only ever offers the full chain.
 */
function keyCandidates(path: SpreadsheetCell[], shape: TableShape, index: number): string[] {
  if (path.length === 0) return [`column${index + 1}`]
  const full = path.map(String).join(shape.separator)
  if (shape.keyMode !== 'leaf' || path.length === 1) return [full]
  return Array.from({ length: path.length }, (_, take) =>
    path
      .slice(path.length - 1 - take)
      .map(String)
      .join(shape.separator),
  )
}

function dedupe(candidate: string, used: Set<string>): string {
  let suffix = 2
  while (used.has(`${candidate}_${suffix}`)) suffix += 1
  return `${candidate}_${suffix}`
}

function rowToObject(row: SpreadsheetCell[], headers: string[]): SpreadsheetRow {
  return Object.fromEntries(headers.map((header, index) => [header, row[index] ?? null]))
}

function rowToNested(row: SpreadsheetCell[], levels: SpreadsheetCell[][], separator: string) {
  const built: SpreadsheetRow = {}
  levels.forEach((path, index) => {
    assignNested(built, path.map(String), row[index] ?? null, separator)
  })
  return built
}

/** Writes one value at its level path; a colliding level falls back to a free key. */
function assignNested(
  target: SpreadsheetRow,
  path: string[],
  value: SpreadsheetCell,
  separator: string,
): void {
  if (path.length === 0) return
  let node = target
  for (let index = 0; index < path.length - 1; index += 1) {
    const key = path[index]!
    const next = node[key]
    if (next === undefined) {
      const branch: SpreadsheetRow = {}
      node[key] = branch
      node = branch
      continue
    }
    if (next === null || typeof next !== 'object') {
      node[freeNestedKey(node, path.slice(index).join(separator))] = value
      return
    }
    node = next as SpreadsheetRow
  }
  const leafKey = path[path.length - 1]!
  const existing = node[leafKey]
  const clash = existing !== null && typeof existing === 'object'
  node[clash ? freeNestedKey(node, path.join(separator)) : leafKey] = value
}

/** A sibling already holds that key — suffix instead of overwriting it. */
function freeNestedKey(node: SpreadsheetRow, wanted: string): string {
  if (!(wanted in node)) return wanted
  let suffix = 2
  while (`${wanted}_${suffix}` in node) suffix += 1
  return `${wanted}_${suffix}`
}
