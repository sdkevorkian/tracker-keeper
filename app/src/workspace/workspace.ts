// The headless core: every behavior lives here, behind commands, and the UI
// only sends commands and draws the state it subscribes to.
import { readBackup, writeBackup, type Backup } from './backup.ts'
import type { Chart } from './chart.ts'
import type { ReadCharts } from './import/readCharts.ts'
import {
  DEFAULT_DISPLAY_STYLE,
  DEFAULT_DONE_COLOR,
  DONE,
  NOT_DONE,
  WHITE_FABRIC,
  isDisplayStyle,
  type DisplayStyle,
  type Project,
} from './project.ts'
import type { EntityTable, IDType } from 'dexie'
import { checkPdf, sha256 } from './pdfFile.ts'
import { openStorage, type Database } from './storage.ts'

export interface WorkspaceState {
  charts: ReadonlyMap<string, Chart>
  projects: ReadonlyMap<string, Project>
  /** The display style used most recently, which new projects start in. */
  displayStyle: DisplayStyle
  /** The SHA-256 of each source PDF stored here. A restored chart's may be missing, until it's reattached. */
  storedSourcePdfs: ReadonlySet<string>
  /**
   * Why the latest changes couldn't be saved, such as the disk being full, until a save succeeds. Until
   * then they are only on the open page, and every later change tries to save them again.
   */
  saveError?: string
}

export interface Workspace {
  readonly state: WorkspaceState
  /** Calls `listener` after every change. Returns a function that unsubscribes. */
  subscribe(listener: (state: WorkspaceState) => void): () => void
  /**
   * Imports the charts in a PDF, saves them, and returns the first one's ID. `titles` gives each chart,
   * in the order the PDF prints them, a title of the stitcher's own, as for a separate copy of a PDF imported before.
   */
  importPdf(bytes: Uint8Array, options?: { titles?: readonly string[] }): Promise<string>
  /** The IDs of the charts already imported from this PDF, matched by its SHA-256. Adds nothing. */
  importedBefore(bytes: Uint8Array): Promise<string[]>
  /** Gives a chart the stitcher's own title, replacing any from its source PDF. An empty or blank title is refused. */
  renameChart(chartId: string, title: string): void
  /** Starts a project on a chart, named after it, and returns the project's ID. */
  startProject(chartId: string): string
  /** Gives a project the stitcher's own name. */
  renameProject(projectId: string, name: string): void
  /** Sets the color of a project's fabric, as `#rrggbb`. */
  setFabricColor(projectId: string, color: string): void
  /** Sets the color a project's done stitches are marked in, as `#rrggbb`. */
  setDoneColor(projectId: string, color: string): void
  /** Sets how a project's chart is drawn. */
  setDisplayStyle(projectId: string, style: DisplayStyle): void
  /** Marks cells of a project done or not done. Blank cells are left as they are. */
  markCells(projectId: string, cells: readonly number[], done: boolean): void
  /** Takes back a project's last mark, if it has one to take back. */
  undo(projectId: string): void
  /** Makes the last mark undone in a project again, if no new mark came since. */
  redo(projectId: string): void
  /** Whether a project has a mark to undo since the app opened. */
  canUndo(projectId: string): boolean
  /** Whether a project has an undone mark to redo. */
  canRedo(projectId: string): boolean
  /** Deletes a project and its progress. It can't be undone. */
  deleteProject(projectId: string): void
  /** Deletes a chart and its corrections. It can't be undone, so a chart with projects is refused. */
  deleteChart(chartId: string): void
  /** The bytes of a chart's source PDF. */
  sourcePdf(chartId: string): Promise<Uint8Array>
  /**
   * Stores a chart's source PDF again, for every chart from it. A file other than the one the chart
   * was imported from, told by its SHA-256, is refused.
   */
  reattachSourcePdf(chartId: string, bytes: Uint8Array): Promise<void>
  /** A backup file of every chart and project, with their source PDFs only when `includeSourcePdfs` is set. */
  backUp(options?: { includeSourcePdfs?: boolean }): Promise<Uint8Array>
  /** Reads a backup file, so what it holds can be shown before restoring it. A file that doesn't check out is refused. */
  readBackup(bytes: Uint8Array): Promise<Backup>
  /**
   * Replaces every chart and project with the backup's. Source PDFs stored here that its charts come
   * from are kept, even when the backup leaves them out; the rest are removed.
   */
  restore(backup: Backup): Promise<void>
  /** Tries again to save changes whose save failed. Rejects, saying why, if it fails again. */
  retrySave(): Promise<void>
  /** Resolves once every change so far is saved. Rejects if the latest save failed. */
  whenSaved(): Promise<void>
}

/** Every chart, in the order the home screen lists them: by title, with untitled charts last. */
export function listCharts({ charts }: WorkspaceState): Chart[] {
  return [...charts.values()].sort((a, b) => {
    if (a.title === undefined || b.title === undefined)
      return Number(a.title === undefined) - Number(b.title === undefined)
    return a.title.localeCompare(b.title)
  })
}

/** Whether a chart's source PDF is stored here, to view and cut symbols from. */
export function hasSourcePdf({ storedSourcePdfs }: WorkspaceState, chart: Chart) {
  return storedSourcePdfs.has(chart.source.pdfSha256)
}

/** A chart's projects, oldest first. */
export function listProjects({ projects }: WorkspaceState, chartId: string): Project[] {
  return [...projects.values()]
    .filter((project) => project.chartId === chartId)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
}

/** A title for a separate copy of a chart titled `title`: that title numbered from 2, so no chart already has it. */
export function suggestCopyTitle({ charts }: WorkspaceState, title: string | undefined) {
  const taken = new Set([...charts.values()].map((chart) => chart.title))
  const base = title ?? 'Untitled chart'
  let n = 2
  while (taken.has(`${base} (${n})`)) n++
  return `${base} (${n})`
}

/** Why deleting a chart would be refused, or undefined when it can be deleted. A chart with projects can't be, so no progress is lost. */
export function whyChartCantBeDeleted(state: WorkspaceState, chartId: string) {
  const projects = listProjects(state, chartId).length
  if (projects === 0) return undefined
  return `This chart has ${projects} ${projects === 1 ? 'project' : 'projects'}. Delete ${projects === 1 ? 'it' : 'them'} first.`
}

/** How many stitches each legend entry has not yet done in a project, in legend order. */
export function stitchesLeft(chart: Chart, project: Pick<Project, 'progress'>) {
  const left = chart.legend.map(() => 0)
  chart.cells.forEach((entry, cell) => {
    if (entry !== 0 && project.progress[cell] !== DONE) left[entry - 1]++
  })
  return left
}

/** How much of the chart's stitches are done, in whole percent rounded down, so 100 means every one. Blank cells don't count. */
export function percentDone(chart: Chart, project: Project) {
  let stitches = 0
  let done = 0
  chart.cells.forEach((entry, cell) => {
    if (entry === 0) return
    stitches++
    if (project.progress[cell] === DONE) done++
  })
  return stitches === 0 ? 0 : Math.floor((done * 100) / stitches)
}

/** Reading a chart takes seconds; a PDF still being read after this is stopped. */
const READ_TIMEOUT_MS = 60_000

export interface WorkspaceOptions {
  /**
   * How import reads charts out of a PDF: in a Web Worker in the app, in-process in tests.
   * Passed in, so the app doesn't bundle pdf.js on the main thread.
   */
  readCharts: ReadCharts
}

export interface StoredWorkspaceOptions extends WorkspaceOptions {
  /** The IndexedDB the Workspace loads from and saves every change to. */
  database: Database
}

/** The setting the display style used most recently is kept under. */
const DISPLAY_STYLE_SETTING = 'displayStyle'

/** Opens the Workspace saved in `database`, which then saves every change back to it. */
export async function openWorkspace({ database, ...options }: StoredWorkspaceOptions): Promise<Workspace> {
  const storage = await openStorage(database)
  const charts = new Map((await storage.charts.toArray()).map((chart) => [chart.id, chart]))
  const projects = new Map((await storage.projects.toArray()).map((project) => [project.id, project]))
  const savedStyle = (await storage.settings.get(DISPLAY_STYLE_SETTING))?.value
  const displayStyle = isDisplayStyle(savedStyle) ? savedStyle : DEFAULT_DISPLAY_STYLE
  const storedSourcePdfs = new Set(await storage.sourcePdfs.toCollection().primaryKeys())
  return createWorkspace(options, {
    state: { charts, projects, displayStyle, storedSourcePdfs },
    save: (before, after) =>
      storage.transaction('rw', storage.charts, storage.projects, storage.settings, async () => {
        await saveChanges(storage.charts, before.charts, after.charts)
        await saveChanges(storage.projects, before.projects, after.projects)
        if (after.displayStyle !== before.displayStyle) {
          await storage.settings.put({ key: DISPLAY_STYLE_SETTING, value: after.displayStyle })
        }
      }),
    addSourcePdf: async (pdfSha256, bytes) => {
      await storage.sourcePdfs.put({ sha256: pdfSha256, bytes })
    },
    removeSourcePdf: async (pdfSha256) => {
      await storage.sourcePdfs.delete(pdfSha256)
    },
    sourcePdf: async (pdfSha256) => (await storage.sourcePdfs.get(pdfSha256))?.bytes,
    replace: (backup) =>
      // One transaction, so a restore that fails part way leaves everything as it was.
      storage.transaction('rw', [storage.sourcePdfs, storage.charts, storage.projects, storage.settings], async () => {
        const stored = await storage.sourcePdfs.toCollection().primaryKeys()
        const kept = keptSourcePdfs(stored, backup)
        await storage.sourcePdfs.bulkDelete(stored.filter((pdfSha256) => !kept.includes(pdfSha256)))
        await storage.sourcePdfs.bulkPut(
          [...backup.sourcePdfs].map(([pdfSha256, bytes]) => ({ sha256: pdfSha256, bytes })),
        )
        await storage.charts.clear()
        await storage.charts.bulkPut([...backup.charts.values()])
        await storage.projects.clear()
        await storage.projects.bulkPut([...backup.projects.values()])
        await storage.settings.put({ key: DISPLAY_STYLE_SETTING, value: backup.displayStyle })
        return new Set([...kept, ...backup.sourcePdfs.keys()])
      }),
  })
}

/** Which of the source PDFs stored here a restore keeps: those the backup's charts come from. */
function keptSourcePdfs(stored: readonly string[], { charts }: Backup) {
  const used = new Set([...charts.values()].map((chart) => chart.source.pdfSha256))
  return stored.filter((pdfSha256) => used.has(pdfSha256))
}

/** Saves the records that changed between two states of one kind of record, and deletes those removed. */
async function saveChanges<T extends { id: string }>(
  table: EntityTable<T, 'id'>,
  before: ReadonlyMap<string, T>,
  after: ReadonlyMap<string, T>,
) {
  await table.bulkPut([...after.values()].filter((record) => before.get(record.id) !== record))
  await table.bulkDelete([...before.keys()].filter((id) => !after.has(id)) as IDType<T, 'id'>[])
}

/** Where a Workspace keeps its state and source PDFs. */
interface Store {
  state: WorkspaceState
  /** Saves the difference between two states. */
  save(before: WorkspaceState, after: WorkspaceState): Promise<void>
  /** Keeps a source PDF, once however many charts come from it. */
  addSourcePdf(pdfSha256: string, bytes: Uint8Array): Promise<void>
  removeSourcePdf(pdfSha256: string): Promise<void>
  sourcePdf(pdfSha256: string): Promise<Uint8Array | undefined>
  /** Replaces everything with a backup's, all at once or not at all, and returns the source PDFs then stored. */
  replace(backup: Backup): Promise<ReadonlySet<string>>
}

/** A store that keeps everything in memory, so nothing outlives the Workspace. */
function memoryStore(): Store {
  const sourcePdfs = new Map<string, Uint8Array>()
  return {
    state: { charts: new Map(), projects: new Map(), displayStyle: DEFAULT_DISPLAY_STYLE, storedSourcePdfs: new Set() },
    save: async () => {},
    addSourcePdf: async (pdfSha256, bytes) => {
      sourcePdfs.set(pdfSha256, bytes)
    },
    removeSourcePdf: async (pdfSha256) => {
      sourcePdfs.delete(pdfSha256)
    },
    sourcePdf: async (pdfSha256) => sourcePdfs.get(pdfSha256),
    replace: async (backup) => {
      const kept = keptSourcePdfs([...sourcePdfs.keys()], backup)
      for (const pdfSha256 of [...sourcePdfs.keys()]) if (!kept.includes(pdfSha256)) sourcePdfs.delete(pdfSha256)
      for (const [pdfSha256, bytes] of backup.sourcePdfs) sourcePdfs.set(pdfSha256, bytes)
      return new Set(sourcePdfs.keys())
    },
  }
}

/** One mark, as the cells it changed and their states before and after. */
interface Mark {
  cells: number[]
  before: number[]
  after: number[]
}

/** A project's marks that can be undone, most recent last, and those undone that can be redone. */
interface History {
  undo: Mark[]
  redo: Mark[]
}

/** A Workspace. Without `store` it starts empty and keeps nothing once it's gone. */
export function createWorkspace({ readCharts }: WorkspaceOptions, store: Store = memoryStore()): Workspace {
  let state = store.state
  /** The state as the store holds it. Each save stores what changed since, so a change whose save failed goes with the next. */
  let stored = state
  const listeners = new Set<(state: WorkspaceState) => void>()
  /** Settles once every save queued so far is done, and rejects if the last one failed. */
  let saved = Promise.resolve()
  // Kept only while the app is open: a reload starts every project with nothing to undo.
  const histories = new Map<string, History>()
  const historyOf = (projectId: string) => {
    let history = histories.get(projectId)
    if (!history) histories.set(projectId, (history = { undo: [], redo: [] }))
    return history
  }
  /** Sets each of the mark's cells to its state `when`, and returns the project. */
  const applyMark = (project: Project, mark: Mark, when: 'before' | 'after') => {
    const progress = project.progress.slice()
    mark.cells.forEach((cell, i) => (progress[cell] = mark[when][i]))
    update({ ...state, projects: new Map(state.projects).set(project.id, { ...project, progress }) })
  }
  const projectOf = (projectId: string) => {
    const project = state.projects.get(projectId)
    if (!project) throw new Error('No such project')
    return project
  }
  /**
   * Saves are made one after another, in the order of the changes. One that fails doesn't stop those
   * after it. Returns this save's own outcome.
   */
  const queue = <T>(save: () => Promise<T>): Promise<T> => {
    const saving = saved.catch(() => {}).then(save)
    saved = saving.then(() => {})
    // Whoever waits on a save handles its failure, and saveError tells the stitcher about the rest.
    saving.catch(() => {})
    saved.catch(() => {})
    return saving
  }
  /** Saves everything changed since the store last caught up with the state. */
  const saveState = async () => {
    const next = state
    try {
      await store.save(stored, next)
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error))
      throw error
    }
    stored = next
    setSaveError(undefined)
  }
  const setSaveError = (saveError: string | undefined) => {
    if (state.saveError === saveError) return
    state = { ...state, saveError }
    notify()
  }

  // Every command changes state through here, so every change is saved without code of its own.
  const update = (next: WorkspaceState) => {
    state = next
    queue(saveState)
    notify()
  }
  const notify = () => {
    for (const listener of listeners) listener(state)
  }

  return {
    get state() {
      return state
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async importPdf(bytes, { titles = [] } = {}) {
      if (titles.some(isBlank)) throw new Error(EMPTY_TITLE)
      checkPdf(bytes)
      const parsed = await readWithTimeout(readCharts, bytes)
      if (parsed.length === 0) throw new Error('No chart found in this PDF')
      const pdfSha256 = await sha256(bytes)
      // Before the charts, so a saved chart's source PDF is always there. One that can't be stored refuses the import.
      await queue(() => store.addSourcePdf(pdfSha256, bytes.slice()))
      const charts = new Map(state.charts)
      const ids = parsed.map(({ sourcePages, ...chart }, i) => {
        const id = crypto.randomUUID()
        charts.set(id, {
          id,
          ...chart,
          title: titles[i] ?? chart.title,
          source: { pdfSha256, pages: sourcePages },
        })
        return id
      })
      update({ ...state, charts, storedSourcePdfs: new Set(state.storedSourcePdfs).add(pdfSha256) })
      // An import is done once it's stored, so closing the app straight after keeps it.
      await saved
      return ids[0]
    },
    async importedBefore(bytes) {
      const pdfSha256 = await sha256(bytes)
      return [...state.charts.values()].filter((chart) => chart.source.pdfSha256 === pdfSha256).map(({ id }) => id)
    },
    renameChart(chartId, title) {
      const chart = state.charts.get(chartId)
      if (!chart) throw new Error('No such chart')
      if (isBlank(title)) throw new Error(EMPTY_TITLE)
      update({ ...state, charts: new Map(state.charts).set(chartId, { ...chart, title }) })
    },
    startProject(chartId) {
      const chart = state.charts.get(chartId)
      if (!chart) throw new Error('No such chart')
      const id = crypto.randomUUID()
      const project: Project = {
        id,
        chartId,
        name: chart.title ?? 'Untitled chart',
        startedAt: new Date().toISOString(),
        fabricColor: WHITE_FABRIC,
        doneColor: DEFAULT_DONE_COLOR,
        displayStyle: state.displayStyle,
        progress: new Uint8Array(chart.cells.length).fill(NOT_DONE),
      }
      update({ ...state, projects: new Map(state.projects).set(id, project) })
      return id
    },
    renameProject(projectId, name) {
      const project = projectOf(projectId)
      update({ ...state, projects: new Map(state.projects).set(projectId, { ...project, name }) })
    },
    setFabricColor(projectId, fabricColor) {
      const project = projectOf(projectId)
      update({ ...state, projects: new Map(state.projects).set(projectId, { ...project, fabricColor }) })
    },
    setDoneColor(projectId, doneColor) {
      const project = projectOf(projectId)
      update({ ...state, projects: new Map(state.projects).set(projectId, { ...project, doneColor }) })
    },
    setDisplayStyle(projectId, displayStyle) {
      const project = projectOf(projectId)
      update({ ...state, projects: new Map(state.projects).set(projectId, { ...project, displayStyle }), displayStyle })
    },
    markCells(projectId, cells, done) {
      const project = projectOf(projectId)
      const chart = state.charts.get(project.chartId)!
      const to = done ? DONE : NOT_DONE
      const changed = [...new Set(cells)].filter((cell) => chart.cells[cell] !== 0 && project.progress[cell] !== to)
      // Nothing to undo, and nothing that should clear what can be redone.
      if (changed.length === 0) return
      const mark = {
        cells: changed,
        before: changed.map((cell) => project.progress[cell]),
        after: changed.map(() => to),
      }
      const history = historyOf(projectId)
      history.undo.push(mark)
      history.redo = []
      applyMark(project, mark, 'after')
    },
    undo(projectId) {
      const project = projectOf(projectId)
      const history = historyOf(projectId)
      const mark = history.undo.pop()
      if (!mark) return
      history.redo.push(mark)
      applyMark(project, mark, 'before')
    },
    redo(projectId) {
      const project = projectOf(projectId)
      const history = historyOf(projectId)
      const mark = history.redo.pop()
      if (!mark) return
      history.undo.push(mark)
      applyMark(project, mark, 'after')
    },
    canUndo(projectId) {
      return (histories.get(projectId)?.undo.length ?? 0) > 0
    },
    canRedo(projectId) {
      return (histories.get(projectId)?.redo.length ?? 0) > 0
    },
    deleteProject(projectId) {
      projectOf(projectId)
      const projects = new Map(state.projects)
      projects.delete(projectId)
      histories.delete(projectId)
      update({ ...state, projects })
    },
    deleteChart(chartId) {
      const chart = state.charts.get(chartId)
      if (!chart) throw new Error('No such chart')
      const refusal = whyChartCantBeDeleted(state, chartId)
      if (refusal) throw new Error(refusal)
      const charts = new Map(state.charts)
      charts.delete(chartId)
      update({ ...state, charts })
      // After the chart, so a saved chart's source PDF is always there.
      const { pdfSha256 } = chart.source
      const stillUsed = [...charts.values()].some((other) => other.source.pdfSha256 === pdfSha256)
      if (!stillUsed) {
        queue(() => store.removeSourcePdf(pdfSha256))
        const storedSourcePdfs = new Set(state.storedSourcePdfs)
        storedSourcePdfs.delete(pdfSha256)
        state = { ...state, storedSourcePdfs }
        notify()
      }
    },
    async sourcePdf(chartId) {
      const chart = state.charts.get(chartId)
      if (!chart) throw new Error('No such chart')
      const bytes = await store.sourcePdf(chart.source.pdfSha256)
      if (!bytes) throw new Error("This chart's source PDF isn't stored")
      return bytes
    },
    async reattachSourcePdf(chartId, bytes) {
      const chart = state.charts.get(chartId)
      if (!chart) throw new Error('No such chart')
      checkPdf(bytes)
      const { pdfSha256 } = chart.source
      if ((await sha256(bytes)) !== pdfSha256) {
        throw new Error("This isn't the PDF this chart was imported from, so it wasn't attached")
      }
      await queue(() => store.addSourcePdf(pdfSha256, bytes.slice()))
      state = { ...state, storedSourcePdfs: new Set(state.storedSourcePdfs).add(pdfSha256) }
      notify()
    },
    async backUp({ includeSourcePdfs = false } = {}) {
      // A source PDF imported a moment ago may still be on its way into the store. A failed save
      // doesn't stop a backup, which is made from what's open.
      await saved.catch(() => {})
      const { charts, projects, displayStyle } = state
      const sourcePdfs = new Map<string, Uint8Array>()
      if (includeSourcePdfs) {
        for (const { source } of charts.values()) {
          if (sourcePdfs.has(source.pdfSha256)) continue
          const bytes = await store.sourcePdf(source.pdfSha256)
          if (bytes) sourcePdfs.set(source.pdfSha256, bytes)
        }
      }
      return writeBackup({ charts, projects, displayStyle, sourcePdfs })
    },
    readBackup(bytes) {
      return readBackup(bytes)
    },
    async restore(backup) {
      // A restore that fails changes nothing, here or in the store.
      await queue(async () => {
        const storedSourcePdfs = await store.replace(backup)
        // Marks made before the restore were on projects it replaced.
        histories.clear()
        const { charts, projects, displayStyle } = backup
        // Everything is in the store now, including changes whose save had failed, which the backup replaced.
        state = stored = { charts, projects, displayStyle, storedSourcePdfs }
        notify()
      })
    },
    retrySave() {
      return queue(saveState)
    },
    whenSaved() {
      return saved
    },
  }
}

const EMPTY_TITLE = "A chart's title can't be empty"

function isBlank(title: string) {
  return title.trim() === ''
}

async function readWithTimeout(readCharts: ReadCharts, bytes: Uint8Array) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error('This PDF took too long to read'))
    }, READ_TIMEOUT_MS)
  })
  try {
    return await Promise.race([readCharts(bytes, controller.signal), timedOut])
  } finally {
    clearTimeout(timer)
  }
}
