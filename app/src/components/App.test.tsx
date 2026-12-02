import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { afterEach, expect, test, vi } from 'vitest'
import App from './App.tsx'
import { backupHref } from './route.ts'
import { createWorkspace, openWorkspace } from '../workspace/workspace.ts'
import { readChartsInProcess, type ReadCharts } from '../workspace/import/readCharts.ts'
import { buildChartPdf } from '../../tests/support/chartPdf.ts'
import { failWrites } from '../../tests/support/failWrites.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal
  delete document.documentElement.dataset.theme
  window.location.hash = ''
})

function openIn(
  browser: { userAgentData?: { brands: { brand: string; version: string }[] } },
  readCharts: ReadCharts = readChartsInProcess,
) {
  vi.stubGlobal('navigator', browser)
  render(<App workspace={createWorkspace({ readCharts })} />)
}

/** The bytes of a one-row chart PDF of `width` stitches. */
function chartPdf(width: number) {
  return buildChartPdf({
    fonts: { StitchSymbols: { glyphs: { 0x41: 'square' } } },
    symbols: { '#': { font: 'StitchSymbols', code: 0x41 } },
    pages: [
      { type: 'chart', cell: { width: 10, height: 10 }, grid: ['#'.repeat(width)] },
      {
        type: 'legend',
        entries: [{ symbol: '#', thread: { brand: 'DMC', code: '310' }, name: 'Black', strands: 2, count: width }],
      },
    ],
  })
}

/** A one-row chart PDF of `width` stitches, as a file the stitcher picks. */
function chartFile(width: number) {
  return new File([chartPdf(width).slice()], 'chart.pdf', { type: 'application/pdf' })
}

test('a stitcher on Firefox is told to use Chrome or Edge', () => {
  openIn({})

  expect(screen.getByRole('alert').textContent).toMatch(/use Chrome or Edge/i)
})

test('a stitcher on Chrome sees no browser notice', () => {
  openIn({
    userAgentData: {
      brands: [
        { brand: 'Chromium', version: '141' },
        { brand: 'Google Chrome', version: '141' },
      ],
    },
  })

  expect(screen.queryByRole('alert')).toBeNull()
})

test('a stitcher on Edge sees no browser notice', () => {
  openIn({
    userAgentData: {
      brands: [
        { brand: 'Chromium', version: '141' },
        { brand: 'Microsoft Edge', version: '141' },
      ],
    },
  })

  expect(screen.queryByRole('alert')).toBeNull()
})

test('a stitcher can switch the theme to dark mode and back', () => {
  openIn({})

  fireEvent.click(screen.getByRole('button', { name: 'Switch to dark mode' }))
  expect(document.documentElement.dataset.theme).toBe('dark')

  fireEvent.click(screen.getByRole('button', { name: 'Switch to light mode' }))
  expect(document.documentElement.dataset.theme).toBe('light')
})

test('a stitcher who picks a PDF with no chart in it is told so', async () => {
  openIn({ userAgentData: { brands: [{ brand: 'Chromium', version: '141' }] } })
  const pdf = buildChartPdf({
    fonts: {},
    symbols: {},
    pages: [{ type: 'text', lines: ['How to stitch', 'Use two strands'] }],
  })

  fireEvent.change(screen.getByLabelText('Chart PDF'), {
    target: { files: [new File([pdf.slice()], 'instructions.pdf', { type: 'application/pdf' })] },
  })

  expect((await screen.findByRole('alert')).textContent).toMatch(/no chart/i)
})

test('while a chart imports, the stitcher sees it loading instead of the chart before it', async () => {
  // jsdom has no ResizeObserver, which the chart view watches its size with.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  // The second import waits until the test lets it finish.
  let finish = () => {}
  const held = new Promise<void>((resolve) => (finish = resolve))
  let imports = 0
  openIn({ userAgentData: { brands: [{ brand: 'Chromium', version: '141' }] } }, async (bytes, signal) => {
    if (++imports === 2) await held
    return readChartsInProcess(bytes, signal)
  })
  const pick = (file: File) => fireEvent.change(screen.getByLabelText('Chart PDF'), { target: { files: [file] } })

  pick(chartFile(2))
  await screen.findByRole('img', { name: /Chart, 2 by 1 stitches/ })

  pick(chartFile(3))
  expect((await screen.findByRole('status')).textContent).toMatch(/loading chart/i)
  expect(screen.queryByRole('img')).toBeNull()

  finish()
  await screen.findByRole('img', { name: /Chart, 3 by 1 stitches/ })
  expect(screen.queryByRole('status')).toBeNull()
})

test('renaming a chart to a blank title is refused with a message, and the chart keeps its title', async () => {
  const workspace = createWorkspace({ readCharts: readChartsInProcess })
  await workspace.importPdf(
    buildChartPdf({
      title: 'Winter Owl',
      fonts: { StitchSymbols: { glyphs: { 0x41: 'square' } } },
      symbols: { '#': { font: 'StitchSymbols', code: 0x41 } },
      pages: [
        { type: 'chart', cell: { width: 10, height: 10 }, grid: ['#'] },
        {
          type: 'legend',
          entries: [{ symbol: '#', thread: { brand: 'DMC', code: '310' }, name: 'Black', strands: 2, count: 1 }],
        },
      ],
    }),
  )
  vi.stubGlobal('navigator', { userAgentData: { brands: [{ brand: 'Chromium', version: '141' }] } })
  // jsdom has no showModal; opening the dialog is all a test needs of it.
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.open = true
  }
  render(<App workspace={workspace} />)

  fireEvent.click(screen.getByRole('button', { name: 'Rename Winter Owl' }))
  const dialog = screen.getByRole('dialog', { name: 'Rename Winter Owl' })
  fireEvent.change(within(dialog).getByRole('textbox', { name: 'Title' }), { target: { value: '   ' } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

  expect(within(dialog).getByRole('alert').textContent).toBe("A chart's title can't be empty")
  expect(screen.getByRole('dialog', { name: 'Rename Winter Owl' })).toBe(dialog)
  expect(screen.getByRole('link', { name: 'Winter Owl' })).toBeTruthy()
})

test('a stitcher whose changes could not be saved is told, and can try again', async () => {
  const workspace = await openWorkspace({
    readCharts: readChartsInProcess,
    database: { indexedDB: new IDBFactory(), IDBKeyRange },
  })
  const chartId = await workspace.importPdf(chartPdf(2))
  const projectId = workspace.startProject(chartId)
  await workspace.whenSaved()
  vi.stubGlobal('navigator', { userAgentData: { brands: [{ brand: 'Chromium', version: '141' }] } })
  render(<App workspace={workspace} />)
  const stopFailing = failWrites('projects')
  try {
    act(() => workspace.renameProject(projectId, 'Gift for Mum'))

    const notice = await screen.findByRole('alert')
    expect(notice.textContent).toMatch(/couldn't be saved/i)
    expect(
      within(notice)
        .getByRole('link', { name: /back up/i })
        .getAttribute('href'),
    ).toBe(backupHref)

    fireEvent.click(within(notice).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  } finally {
    stopFailing()
  }
})
