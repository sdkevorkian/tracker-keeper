// Checks shared by everything that takes in a PDF: import, restore and reattaching a source PDF.

/** Far larger than any chart PDF, but small enough that reading one can't exhaust memory. */
export const MAX_PDF_MB = 200

/** Far more pages than any chart PDF, so a PDF claiming more can't keep import busy for ages. */
export const MAX_PAGES = 500

/** Refuses bytes that aren't a PDF, or are too large to take in. `action` names the taking in, for the refusal. */
export function checkPdf(bytes: Uint8Array, action: 'import' | 'restore' = 'import') {
  if (!isPdf(bytes)) throw new Error("This file isn't a PDF")
  if (bytes.length > MAX_PDF_MB * 1024 * 1024) {
    throw new Error(`This PDF is too large to ${action} (over ${MAX_PDF_MB} MB)`)
  }
}

// PDF readers accept the header anywhere in the first 1024 bytes.
function isPdf(bytes: Uint8Array) {
  const start = new TextDecoder('latin1').decode(bytes.subarray(0, 1024))
  return start.includes('%PDF-')
}

/** The bytes' SHA-256, as lowercase hex. */
export async function sha256(bytes: Uint8Array) {
  // A copy, since the bytes may sit on a SharedArrayBuffer, which digest refuses.
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice()))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}
