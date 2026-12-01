import type { AcceptanceTest } from '../dsl/acceptanceTest.ts'

const owl = { grid: ['#^.', '^##'], printedTitle: 'Winter Owl' }
const fox = { grid: ['#^', '^#'], printedTitle: 'Autumn Fox' }

export default function backupCases(test: AcceptanceTest) {
  test(
    'a backup with chart PDFs moves charts, projects and progress to a new computer',
    { needs: ['import', 'projects', 'chart library', 'backup', 'new computer', 'reattach', 'project display styles'] },
    async ({ stitcher }) => {
      await stitcher.importsChart(fox)
      await stitcher.importsChart(owl)
      await stitcher.startsProject()
      await stitcher.renamesProject('Owl for Mum')
      await stitcher.marksStitchDone([1, 1])
      await stitcher.marksStitchDone([2, 1])
      await stitcher.switchesDisplayStyle('symbols only')

      await stitcher.backsUp({ withChartPdfs: true })
      await stitcher.movesToANewComputer()
      await stitcher.restoresTheBackup()
      await stitcher.goesToYourCharts()

      await stitcher.seesChartsListed(['Autumn Fox', 'Winter Owl'])
      await stitcher.seesProjectsListed('Winter Owl', [{ name: 'Owl for Mum', percentDone: 40 }])
      await stitcher.opensProject('Owl for Mum')
      await stitcher.seesStitchesLeft({ 'DMC 310': 2, 'DMC 321': 1 })
      await stitcher.seesDisplayStyle('symbols only')
      await stitcher.seesTheSourcePdfStored()
    },
  )

  test(
    'a backup without chart PDFs restores charts and projects, each asking for its PDF until it is reattached',
    { needs: ['import', 'projects', 'chart library', 'backup', 'new computer', 'reattach'] },
    async ({ stitcher }) => {
      await stitcher.importsChart(owl)
      await stitcher.startsProject()
      await stitcher.marksStitchDone([1, 1])

      await stitcher.backsUp()
      await stitcher.movesToANewComputer()
      await stitcher.restoresTheBackup()
      await stitcher.goesToYourCharts()

      await stitcher.opensProject('Winter Owl')
      await stitcher.seesPercentDone(20)
      await stitcher.seesTheSourcePdfMissing()
      await stitcher.reattachesSourcePdf(owl)
      await stitcher.seesTheSourcePdfStored()
    },
  )

  test(
    "reattaching a PDF other than the chart's own is refused",
    { needs: ['import', 'chart library', 'backup', 'new computer', 'reattach'] },
    async ({ stitcher }) => {
      await stitcher.importsChart(owl)
      await stitcher.backsUp()
      await stitcher.movesToANewComputer()
      await stitcher.restoresTheBackup()
      await stitcher.goesToYourCharts()
      await stitcher.opensChart('Winter Owl')

      await stitcher.triesToReattachSourcePdf(fox)

      await stitcher.isToldItIsNotTheSourcePdf()
      await stitcher.seesTheSourcePdfMissing()
    },
  )

  test(
    "restoring asks first, saying what the backup holds and that what's here will be lost, and cancelling keeps it",
    { needs: ['import', 'projects', 'chart library', 'backup', 'restore confirmation'] },
    async ({ stitcher }) => {
      await stitcher.importsChart(owl)
      await stitcher.startsProject()
      await stitcher.backsUp()
      await stitcher.importsChart(fox)

      await stitcher.startsRestoringTheBackup()

      await stitcher.isAskedToConfirmRestoring({ charts: 1, projects: 1 })
      await stitcher.cancelsRestoring()
      await stitcher.goesToYourCharts()
      await stitcher.seesChartsListed(['Autumn Fox', 'Winter Owl'])
    },
  )

  test(
    "restoring replaces every chart and project with the backup's",
    { needs: ['import', 'chart library', 'backup'] },
    async ({ stitcher }) => {
      await stitcher.importsChart(owl)
      await stitcher.backsUp()
      await stitcher.importsChart(fox)

      await stitcher.restoresTheBackup()
      await stitcher.goesToYourCharts()

      await stitcher.seesChartsListed(['Winter Owl'])
    },
  )

  test(
    'a backup from a newer version of the app is refused, and nothing changes',
    { needs: ['import', 'chart library', 'backup'] },
    async ({ stitcher }) => {
      await stitcher.importsChart(owl)
      await stitcher.backsUp()
      await stitcher.importsChart(fox)

      await stitcher.triesToRestoreABackupFromANewerVersion()

      await stitcher.isToldTheBackupIsFromANewerVersion()
      await stitcher.goesToYourCharts()
      await stitcher.seesChartsListed(['Autumn Fox', 'Winter Owl'])
    },
  )
}
