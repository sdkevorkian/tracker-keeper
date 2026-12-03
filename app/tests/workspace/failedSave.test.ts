// @vitest-environment node
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { afterEach, expect, test } from 'vitest'
import { openWorkspace } from '../../src/workspace/workspace.ts'
import { readChartsInProcess } from '../../src/workspace/import/readCharts.ts'
import { buildChartPdf } from '../support/chartPdf.ts'
import { failWrites } from '../support/failWrites.ts'

let stopFailing = () => {}
afterEach(() => stopFailing())

/** A fresh in-memory database. Opening a second Workspace on the same one is like reloading the app. */
function inMemoryDatabase() {
  return { indexedDB: new IDBFactory(), IDBKeyRange }
}

function open(database: ReturnType<typeof inMemoryDatabase>) {
  return openWorkspace({ readCharts: readChartsInProcess, database })
}

const chartPdf = buildChartPdf({
  title: 'Autumn Fox',
  fonts: { StitchSymbols: { glyphs: { 0x41: 'square' } } },
  symbols: { '#': { font: 'StitchSymbols', code: 0x41 } },
  pages: [
    { type: 'chart', cell: { width: 10, height: 10 }, grid: ['##'] },
    {
      type: 'legend',
      entries: [{ symbol: '#', thread: { brand: 'DMC', code: '310' }, name: 'Black', strands: 2, count: 2 }],
    },
  ],
})

/** A Workspace on a new database, holding one chart with a project on it. */
async function withProject() {
  const database = inMemoryDatabase()
  const workspace = await open(database)
  const chartId = await workspace.importPdf(chartPdf)
  const projectId = workspace.startProject(chartId)
  await workspace.whenSaved()
  return { database, workspace, chartId, projectId }
}

test('a change whose save failed is saved with the next change', async () => {
  const { database, workspace, chartId, projectId } = await withProject()
  stopFailing = failWrites('charts')
  workspace.renameChart(chartId, 'Fox in Leaves')
  await expect(workspace.whenSaved()).rejects.toThrow(/quota/i)

  workspace.markCells(projectId, [0], true)
  await workspace.whenSaved()

  const reopened = await open(database)
  expect(reopened.state.charts.get(chartId)!.title).toBe('Fox in Leaves')
  expect(reopened.state.projects.get(projectId)!.progress).toEqual(workspace.state.projects.get(projectId)!.progress)
})

test('the stitcher is told when changes could not be saved, until a save succeeds', async () => {
  const { workspace, chartId, projectId } = await withProject()
  stopFailing = failWrites('projects')

  workspace.markCells(projectId, [0], true)
  await workspace.whenSaved().catch(() => {})
  expect(workspace.state.saveError).toMatch(/quota/i)

  workspace.renameChart(chartId, 'Fox in Leaves')
  await workspace.whenSaved()
  expect(workspace.state.saveError).toBeUndefined()
})

test('trying the save again stores changes whose save failed', async () => {
  const { database, workspace, projectId } = await withProject()
  stopFailing = failWrites('projects')
  workspace.renameProject(projectId, 'Gift for Mum')
  await workspace.whenSaved().catch(() => {})

  await workspace.retrySave()

  expect(workspace.state.saveError).toBeUndefined()
  expect((await open(database)).state.projects.get(projectId)!.name).toBe('Gift for Mum')
})

test('trying the save again while it still fails says why', async () => {
  const { workspace, projectId } = await withProject()
  stopFailing = failWrites('projects', 2)
  workspace.renameProject(projectId, 'Gift for Mum')
  await workspace.whenSaved().catch(() => {})

  await expect(workspace.retrySave()).rejects.toThrow(/quota/i)
  expect(workspace.state.saveError).toMatch(/quota/i)
})

test('restoring after a failed save restores the backup', async () => {
  const { database, workspace, projectId } = await withProject()
  const backup = await workspace.readBackup(await workspace.backUp())
  stopFailing = failWrites('projects')
  workspace.renameProject(projectId, 'Gift for Mum')
  await workspace.whenSaved().catch(() => {})

  await workspace.restore(backup)

  expect(workspace.state.saveError).toBeUndefined()
  expect(workspace.state.projects.get(projectId)!.name).toBe('Autumn Fox')
  expect((await open(database)).state.projects.get(projectId)!.name).toBe('Autumn Fox')
})

test('importing after a failed save imports the chart, and saves the change that failed', async () => {
  const { database, workspace, projectId } = await withProject()
  stopFailing = failWrites('projects')
  workspace.renameProject(projectId, 'Gift for Mum')
  await workspace.whenSaved().catch(() => {})

  const copyId = await workspace.importPdf(chartPdf, { titles: ['Autumn Fox (2)'] })

  const reopened = await open(database)
  expect(reopened.state.charts.get(copyId)!.title).toBe('Autumn Fox (2)')
  expect(reopened.state.projects.get(projectId)!.name).toBe('Gift for Mum')
})

test("an import whose source PDF can't be stored is refused, saying why, and adds no chart", async () => {
  const database = inMemoryDatabase()
  const workspace = await open(database)
  stopFailing = failWrites('sourcePdfs')

  await expect(workspace.importPdf(chartPdf)).rejects.toThrow(/quota/i)

  expect(workspace.state.charts.size).toBe(0)
  const chartId = await workspace.importPdf(chartPdf)
  expect((await open(database)).state.charts.has(chartId)).toBe(true)
})
