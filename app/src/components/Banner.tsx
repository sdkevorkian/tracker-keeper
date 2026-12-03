import type { ReactNode } from 'react'

/** A warning across the top of the page, read out as soon as it shows, with `actions` beside it. */
export function Banner({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <div role="alert" className="banner">
      <p>{children}</p>
      {actions}
    </div>
  )
}
