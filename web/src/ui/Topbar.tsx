import { type MouseEvent as ReactMouseEvent, type ReactNode } from "react"
import { Link } from "react-router-dom"

import { Icon } from "./sprite"
import { ThemeMenu, type Theme } from "./theme"

/** Theme and local user center. Kept separate so pages can reuse the cluster. */
export function TopbarActions({
  theme,
  onTheme,
}: {
  theme: Theme
  onTheme: (t: Theme) => void
}) {
  return (
    <div className="tb-actions">
      <ThemeMenu theme={theme} onChange={onTheme} />
    </div>
  )
}

export type TopbarProps = {
  eyebrow: string
  title: ReactNode
  badge?: ReactNode
  backHref?: string
  /** Page-specific status chip before the actions, e.g. print readiness. */
  headStatus?: ReactNode
  theme: Theme
  onTheme: (t: Theme) => void
}

/**
 * The top bar is a shared component. Each page supplies only its identity (title,
 * badge, optional back/headStatus); the spacer keeps status and actions right.
 */
export function Topbar({ eyebrow, title, badge, backHref, headStatus, theme, onTheme }: TopbarProps) {
  const identity = (
    <>
      {eyebrow ? <span className="hello">{eyebrow}</span> : null}
      <div className="title-line">
        <h1>{title}</h1>
        {badge}
      </div>
    </>
  )

  const desktop = (window as Window & {
    antboxDesktop?: { shell?: string; windowControls?: { toggleMaximize?: () => void } }
  }).antboxDesktop
  const onTopbarDoubleClick = desktop?.shell === "win"
    ? (event: ReactMouseEvent<HTMLElement>) => {
        if ((event.target as HTMLElement).closest("button, a, input, textarea, select")) return
        desktop.windowControls?.toggleMaximize?.()
      }
    : undefined

  return (
    <header className="topbar" onDoubleClick={onTopbarDoubleClick}>
      {backHref ? (
        <div className="print-title-group">
          <Link className="print-back" to={backHref} aria-label="返回图片矫正" title="返回图片矫正">
            <Icon name="i-arrow" />
          </Link>
          <div className="welcome">{identity}</div>
        </div>
      ) : (
        <div className="welcome">{identity}</div>
      )}

      <div className="tb-spacer" aria-hidden="true" />

      {headStatus}
      <TopbarActions theme={theme} onTheme={onTheme} />
    </header>
  )
}
