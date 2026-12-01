// @vitest-environment node
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { expect, test } from 'vitest'
import { checkBackupSize, writeBackup } from '../../src/workspace/backup.ts'
import { checkPdf } from '../../src/workspace/pdfFile.ts'
import { openWorkspace, type Workspace } from '../../src/workspace/workspace.ts'
import { readChartsInProcess } from '../../src/workspace/import/readCharts.ts'
import { buildChartPdf } from '../support/chartPdf.ts'

/** A fresh in-memory database, as on a new device. Opening a second Workspace on the same one is like reloading the app. */
function inMemoryDatabase() {
  return { indexedDB: new IDBFactory(), IDBKeyRange }
}

function open(database: ReturnType<typeof inMemoryDatabase>) {
  return openWorkspace({ readCharts: readChartsInProcess, database })
}

function chartPdf(title: string, grid: string[]) {
  return buildChartPdf({
    title,
    fonts: { StitchSymbols: { glyphs: { 0x41: 'square', 0x42: 'triangle' } } },
    symbols: { '#': { font: 'StitchSymbols', code: 0x41 }, '^': { font: 'StitchSymbols', code: 0x42 } },
    pages: [
      { type: 'chart', cell: { width: 10, height: 10 }, grid },
      {
        type: 'legend',
        entries: [
          { symbol: '#', thread: { brand: 'DMC', code: '310' }, name: 'Black', strands: 2, count: 3 },
          // A wrong count, so the chart has an import issue to keep.
          { symbol: '^', thread: { brand: 'DMC', code: '321' }, name: 'Red', strands: 2, count: 5 },
        ],
      },
    ],
  })
}

const foxPdf = chartPdf('Autumn Fox', ['#^.', '^##'])
const owlPdf = chartPdf('Winter Owl', ['##^', '^^#', '#.#'])

/** A Workspace with two charts, one of them imported twice as a separate copy, and projects with progress on both. */
async function stitchedWorkspace(database = inMemoryDatabase()) {
  const workspace = await open(database)
  const fox = await workspace.importPdf(foxPdf)
  const foxCopy = await workspace.importPdf(foxPdf, { titles: ['Autumn Fox (2)'] })
  const owl = await workspace.importPdf(owlPdf)
  workspace.renameChart(owl, 'Snowy Owl')
  const foxProject = workspace.startProject(fox)
  workspace.renameProject(foxProject, 'Fox for Mum')
  workspace.setFabricColor(foxProject, '#f0e6d2')
  workspace.setDoneColor(foxProject, '#ff00aa')
  workspace.markCells(foxProject, [0, 1, 4], true)
  const owlProject = workspace.startProject(owl)
  workspace.markCells(owlProject, [2, 3], true)
  workspace.setDisplayStyle(owlProject, 'symbols only')
  await workspace.whenSaved()
  return { workspace, database, fox, foxCopy, owl, foxProject, owlProject }
}

/** What a restore must bring back: every chart and project, and the display style used most recently. */
function contents({ state }: Workspace) {
  return { charts: state.charts, projects: state.projects, displayStyle: state.displayStyle }
}

async function restoreInto(workspace: Workspace, backup: Uint8Array) {
  await workspace.restore(await workspace.readBackup(backup))
  await workspace.whenSaved()
}

/** The backup with its files changed by `change`, as a damaged or hand-made backup would be. */
function rewritten(backup: Uint8Array, change: (files: Record<string, Uint8Array>) => void) {
  const files = unzipSync(backup)
  change(files)
  return zipSync(files)
}

function withManifest(backup: Uint8Array, change: (manifest: Record<string, any>) => void) {
  return rewritten(backup, (files) => {
    const manifest = JSON.parse(strFromU8(files['backup.json']))
    change(manifest)
    files['backup.json'] = strToU8(JSON.stringify(manifest))
  })
}

/** The backup with the size one of its files claims to unpack to replaced, as a zip bomb would claim. */
function claimingUnpackedSize(backup: Uint8Array, name: string, size: number) {
  const bytes = backup.slice()
  const view = new DataView(bytes.buffer)
  // Each central directory header: its signature, then the uncompressed size at 24 and the name at 46.
  for (let at = 0; at < bytes.length - 46; at++) {
    if (view.getUint32(at, true) !== 0x02014b50) continue
    const nameLength = view.getUint16(at + 28, true)
    if (strFromU8(bytes.subarray(at + 46, at + 46 + nameLength)) === name) {
      view.setUint32(at + 24, size, true)
      return bytes
    }
  }
  throw new Error(`No ${name} in the backup`)
}

test('backing up with PDFs and restoring on a new device gives identical charts, source PDFs, projects, progress and display style', async () => {
  const { workspace, fox, foxCopy, owl } = await stitchedWorkspace()
  const backup = await workspace.backUp({ includeSourcePdfs: true })

  const newDevice = inMemoryDatabase()
  await restoreInto(await open(newDevice), backup)
  const reopened = await open(newDevice)

  expect(contents(reopened)).toEqual(contents(workspace))
  expect(reopened.state.displayStyle).toBe('symbols only')
  for (const chartId of [fox, foxCopy, owl])
    expect(await reopened.sourcePdf(chartId)).toEqual(await workspace.sourcePdf(chartId))
})

test('a backup without PDFs restores identical charts and projects on a new device, with their source PDFs missing', async () => {
  const { workspace, fox, owl } = await stitchedWorkspace()
  const backup = await workspace.backUp()

  const newDevice = inMemoryDatabase()
  await restoreInto(await open(newDevice), backup)
  const reopened = await open(newDevice)

  expect(contents(reopened)).toEqual(contents(workspace))
  expect(reopened.state.storedSourcePdfs.size).toBe(0)
  await expect(reopened.sourcePdf(fox)).rejects.toThrow(/isn't stored/)
  await expect(reopened.sourcePdf(owl)).rejects.toThrow(/isn't stored/)
})

test('a backup without PDFs is far smaller than one with them', async () => {
  const { workspace } = await stitchedWorkspace()

  const withPdfs = await workspace.backUp({ includeSourcePdfs: true })
  const withoutPdfs = await workspace.backUp()

  expect(withoutPdfs.length).toBeLessThan(withPdfs.length - foxPdf.length)
})

test('restoring a backup without PDFs on the same device keeps the source PDFs stored for its charts', async () => {
  const { workspace, database, fox, owl, foxProject } = await stitchedWorkspace()
  const backup = await workspace.backUp()
  workspace.markCells(foxProject, [3], true)

  await restoreInto(workspace, backup)
  const reopened = await open(database)

  expect([...reopened.state.projects.get(foxProject)!.progress]).toEqual([1, 1, 0, 0, 1, 0])
  expect(await reopened.sourcePdf(fox)).toEqual(foxPdf)
  expect(await reopened.sourcePdf(owl)).toEqual(owlPdf)
})

test("restoring replaces everything, removing charts, projects and source PDFs the backup doesn't have", async () => {
  const { workspace, database, fox } = await stitchedWorkspace(inMemoryDatabase())
  const before = await open(inMemoryDatabase())
  const onlyFox = await before.importPdf(foxPdf)
  const backup = await before.backUp()
  const owlStillThere = [...workspace.state.charts.values()].find(({ title }) => title === 'Snowy Owl')!

  await restoreInto(workspace, backup)
  const reopened = await open(database)

  expect([...reopened.state.charts.keys()]).toEqual([onlyFox])
  expect(reopened.state.projects.size).toBe(0)
  expect(reopened.state.charts.has(fox)).toBe(false)
  expect(reopened.state.storedSourcePdfs).toEqual(new Set([before.state.charts.get(onlyFox)!.source.pdfSha256]))
  expect(reopened.state.storedSourcePdfs.has(owlStillThere.source.pdfSha256)).toBe(false)
})

test('reattaching the matching PDF makes it available again for every chart from it', async () => {
  const { workspace, fox, foxCopy, owl } = await stitchedWorkspace()
  const newDevice = inMemoryDatabase()
  const restored = await open(newDevice)
  await restoreInto(restored, await workspace.backUp())

  await restored.reattachSourcePdf(fox, foxPdf)
  const reopened = await open(newDevice)

  expect(await reopened.sourcePdf(fox)).toEqual(foxPdf)
  expect(await reopened.sourcePdf(foxCopy)).toEqual(foxPdf)
  await expect(reopened.sourcePdf(owl)).rejects.toThrow(/isn't stored/)
})

test('reattaching a different PDF is refused and changes nothing', async () => {
  const { workspace, fox } = await stitchedWorkspace()
  const newDevice = inMemoryDatabase()
  const restored = await open(newDevice)
  await restoreInto(restored, await workspace.backUp())

  await expect(restored.reattachSourcePdf(fox, owlPdf)).rejects.toThrow(/isn't the PDF this chart was imported from/)
  await restored.whenSaved()

  expect(restored.state.storedSourcePdfs.size).toBe(0)
  expect((await open(newDevice)).state.storedSourcePdfs.size).toBe(0)
})

test('the undo history goes with the projects a restore replaces', async () => {
  const { workspace, foxProject } = await stitchedWorkspace()
  workspace.markCells(foxProject, [3], true)

  await restoreInto(workspace, await workspace.backUp())

  expect(workspace.canUndo(foxProject)).toBe(false)
})

/** Tries to restore a refused backup into a stitched Workspace, and checks nothing changed, also after reopening. */
async function expectRefused(backup: (good: Uint8Array) => Uint8Array, reason: RegExp) {
  const { workspace, database } = await stitchedWorkspace()
  const good = await workspace.backUp({ includeSourcePdfs: true })
  const before = contents(workspace)

  await expect(workspace.readBackup(backup(good))).rejects.toThrow(reason)

  expect(contents(workspace)).toEqual(before)
  expect(contents(await open(database))).toEqual(before)
}

test('a backup from a newer version of the format is refused, leaving everything as it was', async () => {
  await expectRefused((good) => withManifest(good, (manifest) => (manifest.formatVersion = 2)), /newer version/)
})

test('a backup whose format version makes no sense is refused', async () => {
  await expectRefused((good) => withManifest(good, (manifest) => (manifest.formatVersion = 0)), /format isn't one/)
  await expectRefused((good) => withManifest(good, (manifest) => delete manifest.formatVersion), /format isn't one/)
})

test("a file that isn't a backup is refused", async () => {
  await expectRefused(() => foxPdf, /isn't a tracker-keeper backup/)
  await expectRefused(() => zipSync({ 'notes.txt': strToU8('hello') }), /isn't a tracker-keeper backup/)
  await expectRefused(
    (good) => withManifest(good, (manifest) => (manifest.app = 'something else')),
    /isn't a tracker-keeper backup/,
  )
})

test('a backup that claims to unpack past the size cap is refused before anything is unpacked', async () => {
  await expectRefused((good) => claimingUnpackedSize(good, 'charts/0.cells', 0xfffffff0), /too large/)
})

test('a backup holding a source PDF over the import limits is refused', async () => {
  await expectRefused((good) => claimingUnpackedSize(good, 'source-pdfs/0.pdf', 201 * 1024 * 1024), /damaged/)
  await expectRefused(
    (good) => rewritten(good, (files) => (files['source-pdfs/0.pdf'] = strToU8('not a PDF at all'))),
    /chart PDF in this backup can't be restored. This file isn't a PDF/,
  )
})

test('a backup holding a source PDF other than the one its chart names is refused', async () => {
  await expectRefused((good) => rewritten(good, (files) => (files['source-pdfs/0.pdf'] = owlPdf)), /damaged/)
})

test('a backup whose records are damaged is refused, naming what is wrong', async () => {
  await expectRefused(
    (good) => withManifest(good, (manifest) => (manifest.charts[0].width = 'wide')),
    /charts\[0\]\.width/,
  )
  await expectRefused(
    (good) => withManifest(good, (manifest) => (manifest.projects[0].chartId = 'gone')),
    /projects\[0\]\.chartId/,
  )
  await expectRefused(
    (good) => withManifest(good, (manifest) => (manifest.projects[1].id = manifest.projects[0].id)),
    /projects\[1\]\.id/,
  )
  await expectRefused((good) => withManifest(good, (manifest) => (manifest.displayStyle = 'sparkly')), /displayStyle/)
  await expectRefused(
    (good) => rewritten(good, (files) => delete files['projects/0.progress']),
    /projects\/0\.progress/,
  )
  await expectRefused(
    (good) => rewritten(good, (files) => (files['charts/0.cells'] = new Uint8Array(12).fill(9))),
    /charts\/0\.cells/,
  )
})

test('a restored record keeps only the fields the format defines', async () => {
  const { workspace } = await stitchedWorkspace()
  const backup = withManifest(await workspace.backUp(), (manifest) => {
    manifest.charts[0].title = '<img src=x onerror=alert(1)>'
    manifest.charts[0].extra = 'not part of a chart'
    // An own property, as JSON.parse makes of a "__proto__" key, rather than the object's prototype.
    Object.defineProperty(manifest.projects[0], '__proto__', { value: { polluted: true }, enumerable: true })
  })

  const read = await workspace.readBackup(backup)

  const chart = [...read.charts.values()][0]
  expect(chart.title).toBe('<img src=x onerror=alert(1)>')
  expect(chart).not.toHaveProperty('extra')
  expect([...read.projects.values()][0]).not.toHaveProperty('polluted')
})

test('files in a backup that its format does not name are ignored', async () => {
  const { workspace } = await stitchedWorkspace()
  const backup = rewritten(await workspace.backUp(), (files) => (files['../../outside.txt'] = strToU8('ignored')))
  const newDevice = await open(inMemoryDatabase())

  await restoreInto(newDevice, backup)

  expect(contents(newDevice)).toEqual(contents(workspace))
})

const MB = 1024 * 1024

/** Bytes that claim to be `size` long, so size limits can be tested without allocating gigabytes. */
function claimingSize(size: number) {
  const bytes = new Uint8Array(8)
  Object.defineProperty(bytes, 'byteLength', { value: size })
  Object.defineProperty(bytes, 'length', { value: size })
  return bytes
}

test('a backup file over 2 GB is refused from its size alone, before it is read', () => {
  expect(() => checkBackupSize(2048 * MB)).not.toThrow()
  expect(() => checkBackupSize(2048 * MB + 1)).toThrow(/too large to restore. Nothing has been changed/)
})

test('a backup that would be too large to restore is not made', async () => {
  const { workspace } = await stitchedWorkspace()
  const { charts, projects, displayStyle } = workspace.state
  const [chart] = charts.values()

  expect(() =>
    writeBackup({
      charts,
      projects,
      displayStyle,
      sourcePdfs: new Map([[chart.source.pdfSha256, claimingSize(2048 * MB)]]),
    }),
  ).toThrow(/too large to restore \(over 2 GB\), so it wasn't made. Back up without chart PDFs instead/)
})

test("a source PDF too large to restore says so, rather than that it's too large to import", () => {
  const pdf = claimingSize(201 * MB)
  pdf.set(strToU8('%PDF-'))

  expect(() => checkPdf(pdf, 'restore')).toThrow('This PDF is too large to restore (over 200 MB)')
})
