import { useRef, useState, type ChangeEvent } from 'react'
import { checkBackupSize, type Backup } from '../workspace/backup.ts'
import type { Workspace } from '../workspace/workspace.ts'
import { Dialog } from './Dialog.tsx'

/** How long a downloaded backup's URL is kept before it's revoked; the download has started well before then. */
const BACKUP_URL_LIFETIME_MS = 60_000

function counted(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`
}

/** Today's date as `YYYY-MM-DD`, in the stitcher's time zone, so backups sort by when they were made. */
function today() {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** Hands the stitcher a file to save, through the browser's download. */
function download(bytes: Uint8Array, name: string) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/zip' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), BACKUP_URL_LIFETIME_MS)
}

/**
 * Backing up every chart and project to one file, and restoring from one, which replaces everything
 * once the stitcher confirms.
 */
export function BackupAndRestore({ workspace }: { workspace: Workspace }) {
  const [askingToBackUp, setAskingToBackUp] = useState(false)
  const [includeSourcePdfs, setIncludeSourcePdfs] = useState(false)
  /** A backup read and checked, while the stitcher confirms restoring it. */
  const [confirming, setConfirming] = useState<Backup>()
  /** What's under way, such as making a backup. */
  const [working, setWorking] = useState<string>()
  const [done, setDone] = useState<string>()
  const [error, setError] = useState<string>()
  const fileInput = useRef<HTMLInputElement>(null)

  /** Runs a step, showing it under way, then what it did or why it failed. */
  async function run(underWay: string, step: () => Promise<string | undefined>) {
    setError(undefined)
    setDone(undefined)
    setWorking(underWay)
    try {
      setDone(await step())
    } catch (refused) {
      setError(refused instanceof Error ? refused.message : String(refused))
    } finally {
      setWorking(undefined)
    }
  }

  function backUp() {
    setAskingToBackUp(false)
    void run('Making backup…', async () => {
      download(await workspace.backUp({ includeSourcePdfs }), `tracker-keeper-backup-${today()}.zip`)
      return includeSourcePdfs ? 'Backup made, with chart PDFs.' : 'Backup made.'
    })
  }

  function pickBackup(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    void run('Reading backup…', async () => {
      // Before reading it, so a file far too large is refused rather than exhausting memory.
      checkBackupSize(file.size)
      setConfirming(await workspace.readBackup(new Uint8Array(await file.arrayBuffer())))
      return undefined
    })
  }

  function restore(backup: Backup) {
    setConfirming(undefined)
    void run('Restoring…', async () => {
      await workspace.restore(backup)
      return `Restored ${counted(backup.charts.size, 'chart', 'charts')} and ${counted(backup.projects.size, 'project', 'projects')}.`
    })
  }

  return (
    <section className="backup" aria-labelledby="backup-heading">
      <h2 id="backup-heading">Back up and restore</h2>
      <p>A backup keeps your charts and projects safe, and moves them to another computer.</p>
      <ul className="backup-help">
        <li>
          <strong>Back up</strong> saves one file, named like <code>tracker-keeper-backup-{today()}.zip</code>, wherever
          your browser saves downloads. Keep it somewhere safe, such as a USB stick or cloud storage.
        </li>
        <li>
          <strong>Restore from backup</strong> takes that <code>.zip</code> file, on this computer or another. It
          replaces every chart and project here with the backup's, so it asks first.
        </li>
        <li>To move to a new computer, tick Include chart PDFs when you back up, so your charts' PDFs come too.</li>
      </ul>
      <div className="backup-actions">
        <button type="button" className="button" disabled={!!working} onClick={() => setAskingToBackUp(true)}>
          Back up
        </button>
        <button type="button" className="button" disabled={!!working} onClick={() => fileInput.current?.click()}>
          Restore from backup
        </button>
        <input
          ref={fileInput}
          type="file"
          accept=".zip,application/zip"
          aria-label="Backup file"
          hidden
          onChange={pickBackup}
        />
      </div>
      {working && (
        <p role="status" className="import-status">
          <span className="spinner" aria-hidden="true" />
          {working}
        </p>
      )}
      {done && <p role="status">{done}</p>}
      {error && (
        <p role="alert" className="import-error">
          {error}
        </p>
      )}
      {askingToBackUp && (
        <Dialog heading="Back up" onCancel={() => setAskingToBackUp(false)}>
          <label className="dialog-checkbox">
            <input
              type="checkbox"
              checked={includeSourcePdfs}
              onChange={(event) => setIncludeSourcePdfs(event.target.checked)}
            />
            Include chart PDFs
          </label>
          <p>
            A backup with chart PDFs holds the charts you bought, so it's for your own use. Without them the backup is
            much smaller, and on another computer each chart asks for its PDF to be reattached.
          </p>
          <div className="confirm-dialog-buttons">
            <button type="button" className="button" onClick={() => setAskingToBackUp(false)}>
              Cancel
            </button>
            <button type="button" className="button button-primary" onClick={backUp}>
              Download backup
            </button>
          </div>
        </Dialog>
      )}
      {confirming && (
        <Dialog heading="Restore this backup?" onCancel={() => setConfirming(undefined)}>
          <p>
            It replaces every chart and project in this browser with the backup's{' '}
            {counted(confirming.charts.size, 'chart', 'charts')} and{' '}
            {counted(confirming.projects.size, 'project', 'projects')}. What's here now will be lost. This can't be
            undone.
          </p>
          {confirming.sourcePdfs.size === 0 && confirming.charts.size > 0 && (
            <p>It holds no chart PDFs, so a chart whose PDF isn't already in this browser will ask for it.</p>
          )}
          <div className="confirm-dialog-buttons">
            <button type="button" className="button" onClick={() => setConfirming(undefined)}>
              Cancel
            </button>
            <button type="button" className="button button-primary" onClick={() => restore(confirming)}>
              Restore
            </button>
          </div>
        </Dialog>
      )}
    </section>
  )
}
