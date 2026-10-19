import type { ReactNode } from "react"
import { Link } from "react-router-dom"

import { Icon } from "./sprite"
import { V17ThemeMenu, type V17Theme } from "./theme"

/** Search is still a visual affordance; the shell owns the placeholder copy. */
export function V17SearchField() {
  return (
    <div className="searchbar" aria-hidden="true">
      <Icon name="i-search" />
      <span>搜索文件、页码或动作</span>
      <kbd>⌘K</kbd>
    </div>
  )
}

/** Theme, notification, and account. Kept separate so pages can reuse the cluster. */
export function V17TopbarActions({ theme, onTheme }: { theme: V17Theme; onTheme: (t: V17Theme) => void }) {
  return (
    <div className="tb-actions">
      <V17ThemeMenu theme={theme} onChange={onTheme} />
      <button className="round-btn" type="button" aria-label="通知">
        <Icon name="i-bell" />
        <i className="noti-dot" />
      </button>
      <button className="user-chip" type="button" aria-label="李师傅，店主，打开用户菜单" title="李师傅 · 店主">
        <span className="avatar">李</span>
        <span className="user-meta"><b>李师傅</b><em>店主</em></span>
        <Icon name="i-chev" className="ic chev" />
      </button>
    </div>
  )
}

export type V17TopbarProps = {
  eyebrow: string
  title: ReactNode
  badge?: ReactNode
  backHref?: string
  /** Show the (currently visual) global search field. */
  search?: boolean
  /** Page-specific status chip before the actions, e.g. print readiness. */
  headStatus?: ReactNode
  theme: V17Theme
  onTheme: (t: V17Theme) => void
}

/**
 * The top bar is a shared component. Each page supplies only its identity (title,
 * badge, optional back/search/headStatus); the spacer guarantees the right-hand
 * cluster (search + status + actions) stays right at every width and zoom.
 */
export function V17Topbar({ eyebrow, title, badge, backHref, search = false, headStatus, theme, onTheme }: V17TopbarProps) {
  const identity = (
    <>
      <span className="hello">{eyebrow}</span>
      <div className="title-line">
        <h1>{title}</h1>
        {badge}
      </div>
    </>
  )

  return (
    <header className="topbar">
      {backHref ? (
        <div className="print-title-group">
          <Link className="print-back" to={backHref} aria-label="返回试卷扫描" title="返回试卷扫描">
            <Icon name="i-arrow" />
          </Link>
          <div className="welcome">{identity}</div>
        </div>
      ) : (
        <div className="welcome">{identity}</div>
      )}

      <div className="tb-spacer" aria-hidden="true" />

      {search ? <V17SearchField /> : null}
      {headStatus}
      <V17TopbarActions theme={theme} onTheme={onTheme} />
    </header>
  )
}
