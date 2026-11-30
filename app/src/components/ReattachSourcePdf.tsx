import { useRef, useState, type ChangeEvent } from 'react'

/**
 * Says a chart's source PDF isn't stored in this browser, as after restoring a backup without PDFs,
 * and lets the stitcher pick it to store it again. `onReattach` rejects a file that isn't that PDF.
 */
export function ReattachSourcePdf({ onReattach }: { onReattach: (bytes: Uint8Array) => Promise<void> }) {
  const [refusal, setRefusal] = useState<string>()
  const [reattaching, setReattaching] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)

  async function pick(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setRefusal(undefined)
    setReattaching(true)
    try {
      await onReattach(new Uint8Array(await file.arrayBuffer()))
    } catch (refused) {
      setRefusal(refused instanceof Error ? refused.message : String(refused))
    } finally {
      setReattaching(false)
    }
  }

  return (
    <>
      <span className="source-pdf-missing">Source PDF not stored here</span>
      <button type="button" className="button" disabled={reattaching} onClick={() => fileInput.current?.click()}>
        Reattach source PDF
      </button>
      <input
        ref={fileInput}
        type="file"
        accept="application/pdf"
        aria-label="Source PDF to reattach"
        hidden
        onChange={pick}
      />
      {refusal && (
        <span role="alert" className="import-error">
          {refusal}
        </span>
      )}
    </>
  )
}
