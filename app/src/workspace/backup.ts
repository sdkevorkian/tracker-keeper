// A backup: every chart and project in one file, to restore on this device or another.
//
// A backup file is as untrusted as a PDF, since a stitcher may restore one they didn't make,
// so reading one checks its sizes before unpacking, reads only the files its format names,
// and rebuilds every record from checked fields before anything is replaced.
import { strFromU8, strToU8, unzipSync, zipSync, type UnzipFileInfo, type Zippable } from 'fflate'
import type {
  Chart,
  ExampleCell,
  ImportIssue,
  LegendEntry,
  Size,
  SourcePage,
  SourceReference,
  SymbolKey,
  Thread,
} from './chart.ts'
import { checkPdf, MAX_PAGES, MAX_PDF_MB, sha256 } from './pdfFile.ts'
import { DONE, isDisplayStyle, type DisplayStyle, type Project } from './project.ts'

/**
 * The version of the backup format. A backup is a zip holding:
 *
 * - `backup.json`: `{ app: 'tracker-keeper', formatVersion, displayStyle, charts, projects, sourcePdfs }`,
 *   with charts without their cells and projects without their progress, and `sourcePdfs` listing the
 *   SHA-256 of each source PDF the backup holds.
 * - `charts/<n>.cells`: the cells of `charts[n]`, 2 bytes each, little-endian.
 * - `projects/<n>.progress`: the progress of `projects[n]`, 1 byte per cell.
 * - `source-pdfs/<n>.pdf`: the source PDF `sourcePdfs[n]` names.
 *
 * Anything a later version adds needs a new version, so an older app refuses a backup it could restore
 * only part of. Each version reads every version before it, filling in what those leave out.
 */
export const BACKUP_FORMAT_VERSION = 1

/** Every chart and project, the display style used most recently and, where the backup holds them, source PDFs. */
export interface Backup {
  charts: ReadonlyMap<string, Chart>
  projects: ReadonlyMap<string, Project>
  displayStyle: DisplayStyle
  /** Source PDFs by SHA-256. Empty for a backup without them. */
  sourcePdfs: ReadonlyMap<string, Uint8Array>
}

const APP = 'tracker-keeper'
const MANIFEST = 'backup.json'
const cellsFile = (chart: number) => `charts/${chart}.cells`
const progressFile = (project: number) => `projects/${project}.progress`
const pdfFile = (pdf: number) => `source-pdfs/${pdf}.pdf`

/** Room for dozens of source PDFs at their largest, but not so much that reading the file exhausts memory. */
const MAX_BACKUP_MB = 2048
/** What the backup may unpack to, all files together, so a small zip that unpacks huge is refused. */
const MAX_UNPACKED_MB = 2048
const MAX_MANIFEST_MB = 64
/** Far more files than any stitcher's backup: a few per chart and project. */
const MAX_FILES = 20_000
/** Far larger than any chart, which a damaged backup can't claim to be. */
const MAX_SIDE = 10_000
const MAX_CELLS = 4_000_000
/** Far more than any chart's legend, or any stitcher's charts and projects. */
const MAX_LIST = 10_000

const MB = 1024 * 1024
const NOTHING_CHANGED = 'Nothing has been changed.'
const NOT_A_BACKUP = `This file isn't a tracker-keeper backup. Pick the .zip file that Back up made. ${NOTHING_CHANGED}`

/**
 * Refuses a backup file of `bytes` bytes as too large to restore, so a file can be refused before it's read into
 * memory.
 */
export function checkBackupSize(bytes: number) {
  if (bytes > MAX_BACKUP_MB * MB) throw tooLarge()
}

/** Writes a backup file, refusing one that would be too large to restore. */
export function writeBackup({ charts, projects, displayStyle, sourcePdfs }: Backup): Uint8Array {
  const chartList = [...charts.values()]
  const projectList = [...projects.values()]
  const pdfList = [...sourcePdfs]
  const manifest = {
    app: APP,
    formatVersion: BACKUP_FORMAT_VERSION,
    displayStyle,
    charts: chartList.map(({ cells: _cells, ...chart }) => chart),
    projects: projectList.map(({ progress: _progress, ...project }) => project),
    sourcePdfs: pdfList.map(([pdfSha256]) => pdfSha256),
  }
  const files: Zippable = { [MANIFEST]: strToU8(JSON.stringify(manifest)) }
  chartList.forEach((chart, n) => (files[cellsFile(n)] = littleEndian(chart.cells)))
  projectList.forEach((project, n) => (files[progressFile(n)] = project.progress))
  // PDFs are compressed already, so stored as they are.
  pdfList.forEach(([, bytes], n) => (files[pdfFile(n)] = [bytes, { level: 0 }]))
  // The limits readBackup holds a backup to, checked before zipping, so a backup that can't be restored is never made.
  const fileCount = 1 + chartList.length + projectList.length + pdfList.length
  const unpacked = [
    files[MANIFEST] as Uint8Array,
    ...chartList.map(({ cells }) => cells),
    ...projectList.map(({ progress }) => progress),
    ...pdfList.map(([, bytes]) => bytes),
  ].reduce((total, file) => total + file.byteLength, 0)
  const tooLargeToMake = () => tooLargeToBackUp(pdfList.length > 0)
  if (fileCount > MAX_FILES || unpacked > MAX_UNPACKED_MB * MB) throw tooLargeToMake()
  const backup = zipSync(files, { level: 6 })
  if (backup.length > MAX_BACKUP_MB * MB) throw tooLargeToMake()
  return backup
}

/** Reads a backup file, refusing it, with a reason for the stitcher, unless every part of it checks out. */
export async function readBackup(bytes: Uint8Array): Promise<Backup> {
  checkBackupSize(bytes.length)
  let files = 0
  let unpacked = 0
  const { [MANIFEST]: manifestBytes } = unzip(bytes, (file) => {
    files++
    unpacked += file.originalSize
    if (files > MAX_FILES || unpacked > MAX_UNPACKED_MB * MB) throw tooLarge()
    return file.name === MANIFEST && file.originalSize <= MAX_MANIFEST_MB * MB
  })
  if (!manifestBytes) throw new Error(NOT_A_BACKUP)
  const manifest = record(parseJson(manifestBytes), 'backup')
  if (manifest.app !== APP) throw new Error(NOT_A_BACKUP)
  checkVersion(manifest.formatVersion)

  const displayStyle = manifest.displayStyle
  if (!isDisplayStyle(displayStyle)) damaged('displayStyle')
  const charts = list(manifest.charts, 'charts', readChart)
  const chartsById = uniqueById(charts, 'charts')
  const projects = list(manifest.projects, 'projects', (value, path) => readProject(value, path, chartsById))
  uniqueById(projects, 'projects')
  const pdfs = list(manifest.sourcePdfs, 'sourcePdfs', readSha256)
  const referenced = new Set(charts.map(({ source }) => source.pdfSha256))
  pdfs.forEach((pdfSha256, n) => {
    if (!referenced.has(pdfSha256) || pdfs.indexOf(pdfSha256) !== n) damaged(`sourcePdfs[${n}]`)
  })

  // Each file the manifest names, at the size it says, and nothing else.
  const expected = new Map<string, number | undefined>()
  charts.forEach((chart, n) => expected.set(cellsFile(n), chart.width * chart.height * 2))
  projects.forEach((project, n) => expected.set(progressFile(n), cellCount(chartsById.get(project.chartId)!)))
  pdfs.forEach((_pdf, n) => expected.set(pdfFile(n), undefined))
  const contents = unzip(bytes, ({ name, originalSize }) => {
    if (!expected.has(name)) return false
    const size = expected.get(name)
    if (size === undefined ? originalSize > MAX_PDF_MB * MB : originalSize !== size) damaged(name)
    return true
  })
  const fileOf = (name: string) => {
    const file = contents[name]
    if (!file || (expected.get(name) !== undefined && file.length !== expected.get(name))) damaged(name)
    return file
  }

  const restoredCharts = new Map<string, Chart>()
  charts.forEach((chart, n) => {
    const cells = fromLittleEndian(fileOf(cellsFile(n)))
    if (cells.some((entry) => entry > chart.legend.length)) damaged(cellsFile(n))
    restoredCharts.set(chart.id, { ...chart, cells })
  })
  const restoredProjects = new Map<string, Project>()
  projects.forEach((project, n) => {
    const progress = fileOf(progressFile(n))
    if (progress.some((state) => state > DONE)) damaged(progressFile(n))
    restoredProjects.set(project.id, { ...project, progress })
  })
  const sourcePdfs = new Map<string, Uint8Array>()
  for (const [n, pdfSha256] of pdfs.entries()) {
    const pdf = fileOf(pdfFile(n))
    try {
      checkPdf(pdf, 'restore')
    } catch (refused) {
      throw new Error(
        `A chart PDF in this backup can't be restored. ${(refused as Error).message}. ${NOTHING_CHANGED}`,
        {
          cause: refused,
        },
      )
    }
    if ((await sha256(pdf)) !== pdfSha256) damaged(pdfFile(n))
    sourcePdfs.set(pdfSha256, pdf)
  }
  return { charts: restoredCharts, projects: restoredProjects, displayStyle, sourcePdfs }
}

/** Unzips the files `wanted` accepts. Throws, as no backup, for a file that isn't a zip. */
function unzip(bytes: Uint8Array, wanted: (file: UnzipFileInfo) => boolean) {
  try {
    return unzipSync(bytes, { filter: wanted })
  } catch (error) {
    if (error instanceof BackupRefused) throw error
    throw new Error(NOT_A_BACKUP, { cause: error })
  }
}

function checkVersion(version: unknown) {
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new BackupRefused(`This backup's format isn't one tracker-keeper can read. ${NOTHING_CHANGED}`)
  }
  if (version > BACKUP_FORMAT_VERSION) {
    throw new BackupRefused(
      `This backup was made by a newer version of tracker-keeper. Reload the page to get the newest version; ${NOTHING_CHANGED.toLowerCase()}`,
    )
  }
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(strFromU8(bytes))
  } catch (error) {
    throw new Error(NOT_A_BACKUP, { cause: error })
  }
}

/** A refusal raised while unzipping, which mustn't be taken for a file that isn't a zip. */
class BackupRefused extends Error {}

function tooLarge() {
  return new BackupRefused(`This backup is too large to restore. ${NOTHING_CHANGED}`)
}

function tooLargeToBackUp(withSourcePdfs: boolean) {
  const limit = `over ${MAX_BACKUP_MB / 1024} GB`
  return new Error(
    withSourcePdfs
      ? `This backup would be too large to restore (${limit}), so it wasn't made. Back up without chart PDFs instead.`
      : `This backup would be too large to restore (${limit}), so it wasn't made.`,
  )
}

/** Refuses the backup, naming the part that didn't check out, for anyone looking into why. */
function damaged(where: string): never {
  throw new BackupRefused(`This backup is damaged (${where}). ${NOTHING_CHANGED}`)
}

function littleEndian(cells: Uint16Array) {
  const bytes = new Uint8Array(cells.length * 2)
  const view = new DataView(bytes.buffer)
  cells.forEach((entry, cell) => view.setUint16(cell * 2, entry, true))
  return bytes
}

function fromLittleEndian(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return Uint16Array.from({ length: bytes.length / 2 }, (_, cell) => view.getUint16(cell * 2, true))
}

function cellCount({ width, height }: Size) {
  return width * height
}

function uniqueById<T extends { id: string }>(records: T[], path: string) {
  const byId = new Map<string, T>()
  records.forEach((item, n) => {
    if (byId.has(item.id)) damaged(`${path}[${n}].id`)
    byId.set(item.id, item)
  })
  return byId
}

// Readers for each part of the manifest. Each checks one value and builds it afresh from
// the fields it knows, so nothing else in the file is stored.

type Fields = Record<string, unknown>
type Read<T> = (value: unknown, path: string) => T

function record(value: unknown, path: string): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) damaged(path)
  return value as Fields
}

function text(value: unknown, path: string): string {
  if (typeof value !== 'string') damaged(path)
  return value
}

function wholeNumber(value: unknown, path: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) damaged(path)
  return value
}

function finiteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) damaged(path)
  return value
}

function list<T>(value: unknown, path: string, read: Read<T>, max = MAX_LIST): T[] {
  if (!Array.isArray(value) || value.length > max) damaged(path)
  return value.map((item, n) => read(item, `${path}[${n}]`))
}

/** The field as `read` gives it, or nothing when the field is left out. */
function optional<K extends string, T>(fields: Fields, key: K, path: string, read: Read<T>) {
  if (fields[key] === undefined) return {}
  return { [key]: read(fields[key], `${path}.${key}`) } as Record<K, T>
}

function id(value: unknown, path: string) {
  const read = text(value, path)
  if (read === '' || read.length > 100) damaged(path)
  return read
}

function color(value: unknown, path: string) {
  const read = text(value, path)
  if (!/^#[0-9a-f]{6}$/i.test(read)) damaged(path)
  return read
}

function readSha256(value: unknown, path: string) {
  const read = text(value, path)
  if (!/^[0-9a-f]{64}$/.test(read)) damaged(path)
  return read
}

function readSize(value: unknown, path: string): Size {
  const fields = record(value, path)
  return {
    width: wholeNumber(fields.width, `${path}.width`),
    height: wholeNumber(fields.height, `${path}.height`),
  }
}

function readSymbol(value: unknown, path: string): SymbolKey {
  const fields = record(value, path)
  return { font: text(fields.font, `${path}.font`), code: wholeNumber(fields.code, `${path}.code`) }
}

function readThread(value: unknown, path: string): Thread {
  const fields = record(value, path)
  return {
    brand: text(fields.brand, `${path}.brand`),
    code: text(fields.code, `${path}.code`),
    ...optional(fields, 'name', path, text),
    ...optional(fields, 'strands', path, (strands, at) => wholeNumber(strands, at, 1)),
  }
}

function readPage(value: unknown, path: string) {
  return wholeNumber(value, path, 1, MAX_PAGES)
}

function readExample(value: unknown, path: string): ExampleCell {
  const fields = record(value, path)
  const box = record(fields.box, `${path}.box`)
  return {
    page: readPage(fields.page, `${path}.page`),
    box: {
      x0: finiteNumber(box.x0, `${path}.box.x0`),
      y0: finiteNumber(box.y0, `${path}.box.y0`),
      x1: finiteNumber(box.x1, `${path}.box.x1`),
      y1: finiteNumber(box.y1, `${path}.box.y1`),
    },
  }
}

function readLegendEntry(value: unknown, path: string): LegendEntry {
  const fields = record(value, path)
  return {
    symbol: readSymbol(fields.symbol, `${path}.symbol`),
    threads: list(fields.threads, `${path}.threads`, readThread),
    ...optional(fields, 'color', path, color),
    ...optional(fields, 'printedCount', path, (count, at) => wholeNumber(count, at)),
    ...optional(fields, 'example', path, readExample),
  }
}

function readEnds(value: unknown, path: string): [number, number] {
  const ends = list(value, path, (end, at) => wholeNumber(end, at, 1), 2)
  if (ends.length !== 2) damaged(path)
  return [ends[0], ends[1]]
}

function readSourcePage(value: unknown, path: string): SourcePage {
  const fields = record(value, path)
  return {
    page: readPage(fields.page, `${path}.page`),
    across: readEnds(fields.across, `${path}.across`),
    down: readEnds(fields.down, `${path}.down`),
  }
}

function readSource(value: unknown, path: string): SourceReference {
  const fields = record(value, path)
  return {
    pdfSha256: readSha256(fields.pdfSha256, `${path}.pdfSha256`),
    pages: list(fields.pages, `${path}.pages`, readSourcePage, MAX_PAGES),
  }
}

function readImportIssue(value: unknown, path: string, legendLength: number, cells: number): ImportIssue {
  const fields = record(value, path)
  const entry = () => wholeNumber(fields.entry, `${path}.entry`, 1, legendLength)
  const cellList = () => list(fields.cells, `${path}.cells`, (cell, at) => wholeNumber(cell, at, 0, cells - 1), cells)
  switch (fields.kind) {
    case 'size mismatch':
      return {
        kind: 'size mismatch',
        printed: readSize(fields.printed, `${path}.printed`),
        parsed: readSize(fields.parsed, `${path}.parsed`),
      }
    case 'no symbols':
      return { kind: 'no symbols' }
    case 'legend count mismatch':
      return {
        kind: 'legend count mismatch',
        entry: entry(),
        printed: wholeNumber(fields.printed, `${path}.printed`),
        parsed: wholeNumber(fields.parsed, `${path}.parsed`),
        cells: cellList(),
      }
    case 'legend entry with no stitches':
      return { kind: 'legend entry with no stitches', entry: entry() }
    case 'symbol not in legend':
      return { kind: 'symbol not in legend', symbol: readSymbol(fields.symbol, `${path}.symbol`), cells: cellList() }
    default:
      damaged(`${path}.kind`)
  }
}

function readChart(value: unknown, path: string): Omit<Chart, 'cells'> {
  const fields = record(value, path)
  const width = wholeNumber(fields.width, `${path}.width`, 1, MAX_SIDE)
  const height = wholeNumber(fields.height, `${path}.height`, 1, MAX_SIDE)
  if (width * height > MAX_CELLS) damaged(path)
  const legend = list(fields.legend, `${path}.legend`, readLegendEntry)
  return {
    id: id(fields.id, `${path}.id`),
    ...optional(fields, 'title', path, text),
    width,
    height,
    legend,
    source: readSource(fields.source, `${path}.source`),
    importIssues: list(fields.importIssues, `${path}.importIssues`, (issue, at) =>
      readImportIssue(issue, at, legend.length, width * height),
    ),
  }
}

function readProject(value: unknown, path: string, charts: ReadonlyMap<string, unknown>): Omit<Project, 'progress'> {
  const fields = record(value, path)
  const chartId = id(fields.chartId, `${path}.chartId`)
  if (!charts.has(chartId)) damaged(`${path}.chartId`)
  const startedAt = text(fields.startedAt, `${path}.startedAt`)
  if (Number.isNaN(Date.parse(startedAt))) damaged(`${path}.startedAt`)
  const displayStyle = fields.displayStyle
  if (!isDisplayStyle(displayStyle)) damaged(`${path}.displayStyle`)
  return {
    id: id(fields.id, `${path}.id`),
    chartId,
    name: text(fields.name, `${path}.name`),
    startedAt,
    fabricColor: color(fields.fabricColor, `${path}.fabricColor`),
    doneColor: color(fields.doneColor, `${path}.doneColor`),
    displayStyle,
  }
}
