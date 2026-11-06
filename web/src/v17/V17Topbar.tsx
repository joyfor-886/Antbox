import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react"
import { Link } from "react-router-dom"

import { Icon } from "./sprite"
import { V17ThemeMenu, type V17Theme } from "./theme"

/** Theme and local user center. Kept separate so pages can reuse the cluster. */
export function V17TopbarActions({
  theme,
  onTheme,
  onModels,
}: {
  theme: V17Theme
  onTheme: (t: V17Theme) => void
  onModels?: () => void
}) {
  const [userOpen, setUserOpen] = useState(false)
  const userRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!userOpen) return
    const closeOnOutside = (e: PointerEvent) => {
      if (userRef.current && !userRef.current.contains(e.target as Node)) setUserOpen(false)
    }
    const closeOnEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setUserOpen(false)
    }
    document.addEventListener("pointerdown", closeOnOutside)
    document.addEventListener("keydown", closeOnEscape)
    return () => {
      document.removeEventListener("pointerdown", closeOnOutside)
      document.removeEventListener("keydown", closeOnEscape)
    }
  }, [userOpen])

  return (
    <div className="tb-actions">
      <V17ThemeMenu theme={theme} onChange={onTheme} />
      <div className="user-center" ref={userRef}>
        <button
          className="user-chip"
          type="button"
          aria-label="用户中心"
          aria-haspopup="menu"
          aria-expanded={userOpen}
          title="用户中心"
          onClick={() => setUserOpen((v) => !v)}
        >
          <span className="avatar">本</span>
          <span className="user-meta"><b>本机用户</b><em>本地模式</em></span>
          <Icon name="i-chev" className="ic chev" />
        </button>
        {userOpen ? (
          <div className="v17-user-menu" role="menu" aria-label="用户中心">
            <div className="v17-user-head">
              <b>本机用户</b>
              <span>本地模式 · 图片不上传</span>
            </div>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setUserOpen(false)
                onModels?.()
              }}
            >
              本地模型
            </button>
            <div className="v17-user-about">蚂蚁工具箱 · 本地版</div>
          </div>
        ) : null}
      </div>
    </div>
  )
}

export type V17TopbarProps = {
  eyebrow: string
  title: ReactNode
  badge?: ReactNode
  backHref?: string
  /** Page-specific status chip before the actions, e.g. print readiness. */
  headStatus?: ReactNode
  theme: V17Theme
  onTheme: (t: V17Theme) => void
  onModels?: () => void
}

/**
 * The top bar is a shared component. Each page supplies only its identity (title,
 * badge, optional back/headStatus); the spacer keeps status and actions right.
 */
export function V17Topbar({ eyebrow, title, badge, backHref, headStatus, theme, onTheme, onModels }: V17TopbarProps) {
  const identity = (
    <>
      <span className="hello">{eyebrow}</span>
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
          <Link className="print-back" to={backHref} aria-label="返回试卷扫描" title="返回试卷扫描">
            <Icon name="i-arrow" />
          </Link>
          <div className="welcome">{identity}</div>
        </div>
      ) : (
        <div className="welcome">{identity}</div>
      )}

      <div className="tb-spacer" aria-hidden="true" />

      {headStatus}
      <V17TopbarActions theme={theme} onTheme={onTheme} onModels={onModels} />
    </header>
  )
}
