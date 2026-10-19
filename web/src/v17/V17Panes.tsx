import type { ReactNode } from "react"

/** Shared left pane chrome: label/title/count + optional toolbar + content + footer. */
export function V17FilePane({
  label,
  title,
  count,
  toolbar,
  children,
  footer,
  className = "",
}: {
  label: string
  title: ReactNode
  count: ReactNode
  toolbar?: ReactNode
  children: ReactNode
  footer?: ReactNode
  className?: string
}) {
  return (
    <aside className={`file-pane ${className}`.trim()}>
      <div className="shelf-head">
        <div className="shelf-title">
          <span className="shelf-label">{label}</span>
          <b>{title}</b>
        </div>
        <span className="shelf-count">{count}</span>
      </div>
      {toolbar}
      {children}
      {footer}
    </aside>
  )
}

/** Shared right pane chrome: scroll area + optional fixed action dock. */
export function V17Inspector({
  children,
  action,
  className = "",
}: {
  children: ReactNode
  action?: ReactNode
  className?: string
}) {
  return (
    <aside className={`inspector ${className}`.trim()}>
      <div className="insp-scroll">{children}</div>
      {action ? <div className="insp-action">{action}</div> : null}
    </aside>
  )
}
