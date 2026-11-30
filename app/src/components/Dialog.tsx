import { useEffect, useId, useRef, type ReactNode } from 'react'

/** A modal dialog, open while it's rendered, named by its heading. Escape calls `onCancel`. */
export function Dialog({
  heading,
  onCancel,
  children,
}: {
  heading: string
  onCancel: () => void
  children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const headingId = useId()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return (
    <dialog ref={dialog} className="confirm-dialog" aria-labelledby={headingId} onCancel={onCancel}>
      <h2 id={headingId}>{heading}</h2>
      {children}
    </dialog>
  )
}
