import { useEffect, useRef, useState, type ReactNode } from "react"
import { usePaneResize } from "./usePaneResize"
import { Link } from "react-router-dom"

import { Icon, Sprite } from "./sprite"
import { Topbar } from "./Topbar"
import { useTheme } from "./theme"
import { ModelLibrary } from "./ModelLibrary"
import { FeedbackSheet, SettingsSheet } from "./SettingsSheets"
import { useRecentBatches } from "@/lib/recent-batches"
import { usePrintQueue } from "@/lib/print/queue-context"

function CompactHistory() {
  const { records, relativeTime, restore, remove } = useRecentBatches()
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState({ top: 24, left: 80 })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const closeOnOutside = (e: PointerEvent) => {
      const target = e.target as Node
      if (!triggerRef.current?.contains(target) && !popRef.current?.contains(target)) setOpen(false)
    }
    const closeOnEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      setOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener("pointerdown", closeOnOutside)
    document.addEventListener("keydown", closeOnEscape)
    return () => {
      document.removeEventListener("pointerdown", closeOnOutside)
      document.removeEventListener("keydown", closeOnEscape)
    }
  }, [open])

  const toggle = () => {
    if (!open) {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (rect) setPos({ top: Math.max(12, Math.min(rect.top, window.innerHeight - 360)), left: rect.right + 10 })
    }
    setOpen((value) => !value)
  }

  return (
    <div className="compact-history">
      <button
        ref={triggerRef}
        type="button"
        className={`compact-history-trigger${open ? " is-on" : ""}`}
        aria-label={`最近批次，${records.length} 条`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="最近批次"
        onClick={toggle}
      >
        <Icon name="i-history" />
        {records.length > 0 ? <span className="compact-history-count">{records.length}</span> : null}
      </button>
      {open ? (
        <div ref={popRef} className="compact-history-pop" style={{ top: pos.top, left: pos.left }} role="dialog" aria-label="最近批次">
          <div className="compact-history-head"><b>最近批次</b><span>{records.length}</span></div>
          {records.length === 0 ? (
            <div className="compact-history-empty">还没有最近批次</div>
          ) : records.map((rec) => (
            <div key={rec.id} className="recent compact-history-row">
              <button
                type="button"
                className="recent-main"
                disabled={rec.metadataOnly}
                onClick={() => { setOpen(false); restore(rec) }}
                title={rec.metadataOnly ? "仅元数据，不可恢复；请重新导入原图" : `恢复：${rec.title}`}
              >
                <span className={`recent-dot${rec.module === "imagefix" ? " is-idle" : ""}`} />
                <span className="recent-name">
                  <b>{rec.module === "idphoto" ? "证件照" : "图片矫正"}</b>
                  <em>{rec.itemCount} 项 · {rec.title.split(" · ").slice(1).join(" · ")}{rec.metadataOnly ? " · 仅元数据" : ""}</em>
                </span>
                <span className="recent-time">{relativeTime(rec.recordedAt)}</span>
              </button>
              <button
                type="button"
                className="recent-del"
                aria-label={`删除这条历史：${rec.title}`}
                title="删除这条历史记录"
                onClick={() => remove(rec)}
              >
                <Icon name="i-close" />
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function RecentBatches() {
  const { records, storageNote, relativeTime, restore, remove } = useRecentBatches()
  return (
    <>
      <div className="side-head">
        <span className="side-label">最近批次</span>
        <span className="side-count">{records.length}</span>
      </div>
      {storageNote ? <p className="recent-storage-note" role="status">{storageNote}</p> : null}
      <div className="recent-list">
        {records.length === 0 ? (
          <div className="recent-empty">还没有最近批次</div>
        ) : (
          records.map((rec) => (
            <div key={rec.id} className="recent">
              <button
                type="button"
                className="recent-main"
                disabled={rec.metadataOnly}
                onClick={() => restore(rec)}
                title={rec.metadataOnly ? "仅元数据，不可恢复；请重新导入原图" : `恢复：${rec.title}`}
              >
                <span className={`recent-dot${rec.module === "imagefix" ? " is-idle" : ""}`} />
                <span className="recent-name">
                  <b>{rec.module === "idphoto" ? "证件照" : "图片矫正"}</b>
                  <em>{rec.itemCount} 项 · {rec.title.split(" · ").slice(1).join(" · ")}{rec.metadataOnly ? " · 仅元数据" : ""}</em>
                </span>
                <span className="recent-time">{relativeTime(rec.recordedAt)}</span>
              </button>
              <button
                type="button"
                className="recent-del"
                aria-label={`删除这条历史：${rec.title}`}
                title="删除这条历史记录"
                onClick={() => remove(rec)}
              >
                <Icon name="i-close" />
              </button>
            </div>
          ))
        )}
      </div>
    </>
  )
}

export function BrandMark({ className = "brand-mark" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 158.2 95.87" aria-hidden="true">
      <use href="#ant-mark" />
    </svg>
  )
}

export function Statusbar({ left, center, right }: { left: ReactNode; center: ReactNode; right: ReactNode }) {
  return (
    <footer className="statusbar">
      <div className="st-left">{left}</div>
      <div className="st-center">{center}</div>
      <div className="st-right">{right}</div>
    </footer>
  )
}

export function Sidebar({ active = "imagefix", onSettings, onFeedback }: {
  active?: "home" | "imagefix" | "idphoto" | "batch" | "print"
  onSettings?: () => void
  onFeedback?: () => void
}) {
  const { printablePages, pendingSync } = usePrintQueue()
  return (
    <aside className="sidebar" aria-label="工作区导航">
      <div className="side-brand">
        <BrandMark />
        <div className="brand-text">
          <b>蚂蚁工具箱</b>
          <span>图文工作台</span>
        </div>
      </div>

      <div className="nav-label">工作区</div>
      <div className="ws-list">
        <Link className={`ws-tag${active === "home" ? " is-on" : ""}`} to="/" aria-label="工作台" title="工作台 · 入口与最近批次" aria-current={active === "home" ? "page" : undefined}>
          <span className="ws-ico"><Icon name="i-grid" /></span>
          <span className="ws-text"><b>工作台</b><em>入口 · 最近批次</em></span>
        </Link>
        <Link className={`ws-tag${active === "idphoto" ? " is-on" : ""}`} to="/toolbox/idphoto" aria-label="证件照，换底排版" title="证件照 · 换底排版" aria-current={active === "idphoto" ? "page" : undefined}>
          <span className="ws-ico"><Icon name="i-idphoto" /></span>
          <span className="ws-text"><b>证件照</b><em>换底 · 排版</em></span>
        </Link>
        <Link className={`ws-tag${active === "imagefix" ? " is-on" : ""}`} to="/toolbox/imagefix" aria-label="图片矫正，找边校正" title="图片矫正 · 找边 / 校正 / 打印" aria-current={active === "imagefix" ? "page" : undefined}>
          <span className="ws-ico"><Icon name="i-imagefix" /></span>
          <span className="ws-text"><b>图片矫正</b><em>找边 · 校正 · 打印</em></span>
        </Link>
        <Link className={`ws-tag${active === "batch" ? " is-on" : ""}`} to="/toolbox/batch" aria-label="批量套打" title="批量套打 · 模板 / 名单 / 拼版" aria-current={active === "batch" ? "page" : undefined}>
          <span className="ws-ico"><Icon name="i-batch" /></span>
          <span className="ws-text"><b>批量套打</b><em>模板 · 名单 · 拼版</em></span>
        </Link>
        <Link className={`ws-tag${active === "print" ? " is-on" : ""}`} to="/toolbox/print" aria-label={`打印 / 导出，队列 ${printablePages} 页${pendingSync > 0 ? `，${pendingSync} 页待同步` : ""}`} title={`打印 / 导出 · 送印与 PDF${pendingSync > 0 ? ` · ${pendingSync} 页待同步` : ""}`} aria-current={active === "print" ? "page" : undefined}>
          <span className="ws-ico"><Icon name="i-print" /></span>
          <span className="ws-text"><b>打印 / 导出</b><em>送印 · PDF</em></span>
          <span className={`ws-badge${printablePages === 0 ? " is-zero" : ""}`}>{printablePages}</span>
        </Link>
      </div>

      {active === "home" ? null : (
        <>
          <RecentBatches />
          <CompactHistory />
        </>
      )}

      <div className="side-head"><span className="side-label">工具</span></div>
      <div className="tool-list">
        <button className="tool-link" type="button" aria-label="设置" title="设置" onClick={onSettings}><Icon name="i-gear" /><span>设置</span></button>
      </div>

      <div className="side-bottom">
        <button className="help-link" type="button" aria-label="帮助与反馈" title="帮助与反馈" onClick={onFeedback}><Icon name="i-chat" /><span>帮助与反馈</span></button>
      </div>
    </aside>
  )
}

type ShellProps = {
  variant?: "home" | "imagefix" | "idphoto" | "print" | "batch"
  eyebrow: string
  title: string
  badge?: ReactNode
  backHref?: string
  headStatus?: ReactNode
  status?: ReactNode
  /** 空内容页只保留导航列可调，文件/检查器两条分隔条隐藏。 */
  idle?: boolean
  /** 图片矫正的画板最大化：隐藏顶栏/状态条，画布占满应用高度，侧栏保留。 */
  canvasFocus?: boolean
  children: ReactNode
}

export function Shell({
  variant = "imagefix",
  eyebrow,
  title,
  badge,
  backHref,
  headStatus,
  status,
  idle = false,
  canvasFocus = false,
  children,
}: ShellProps) {
  const { theme, setTheme } = useTheme()
  const rootRef = useRef<HTMLDivElement>(null)
  const appRef = useRef<HTMLDivElement>(null)
  const [modelsOpen, setModelsOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  /** 紧凑档由 React 持有；仅用 classList 切换会在任意 className 更新时被覆盖。 */
  const [compact, setCompact] = useState(() => typeof window !== "undefined" && window.innerWidth <= 1180)

  usePaneResize<"nav" | "files" | "inspector">(
    {
      appRef,
      rootRef,
      disabled: variant === "print",
      keys: ["nav", "files", "inspector"],
      min: { nav: 68, files: 200, inspector: 264 },
      max: { nav: 320, files: 360, inspector: 420 },
      fallback: () => {
        const idphoto = variant === "idphoto"
        if (window.innerWidth <= 1120) return idphoto ? { nav: 200, files: 250, inspector: 292 } : { nav: 200, files: 200, inspector: 264 }
        if (window.innerWidth <= 1320) return idphoto ? { nav: 226, files: 264, inspector: 304 } : { nav: 216, files: 204, inspector: 284 }
        return idphoto ? { nav: 240, files: 280, inspector: 332 } : { nav: 236, files: 208, inspector: 296 }
      },
      cssVars: { nav: "--nav", files: "--files", inspector: "--inspector" },
      storageKey: "ant-toolbox-panes-v2",
      selector: ".splitter[data-split]",
      keyOf: (el) => el.dataset.split as "nav" | "files" | "inspector",
      reverse: "inspector",
      shrinkOrder: ["inspector", "files", "nav"],
      laneChrome: 50,
      previewMin: 400,
      nav: { icon: 68, openMin: 200, snap: 150 },
    },
    [variant],
  )

  useEffect(() => {
    const sync = () => setCompact(window.innerWidth <= 1180)
    sync()
    window.addEventListener("resize", sync)
    return () => window.removeEventListener("resize", sync)
  }, [variant])

  useEffect(() => {
    const open = () => setModelsOpen(true)
    window.addEventListener("ant:open-models", open)
    return () => window.removeEventListener("ant:open-models", open)
  }, [])

  return (
    <div className="ab-scope" ref={rootRef} data-theme={theme === "default" ? undefined : theme}>
      <Sprite />
      <div className="backdrop" aria-hidden="true">
        <i className="orb mint" />
        <i className="orb sky" />
        <i className="orb lilac" />
      </div>

      <div className={`app${variant === "print" ? " is-print" : ""}${compact ? " is-compact" : ""}${variant === "imagefix" ? " is-imagefix" : ""}${variant === "idphoto" ? " is-idphoto" : ""}${variant === "batch" ? " is-batch" : ""}${canvasFocus && variant === "imagefix" ? " is-canvas-focus" : ""}`} ref={appRef}>
        <Sidebar
          active={variant === "home" ? "home" : variant === "idphoto" ? "idphoto" : variant === "batch" ? "batch" : variant === "print" ? "print" : "imagefix"}
          onSettings={() => setSettingsOpen(true)}
          onFeedback={() => setFeedbackOpen(true)}
        />

        <Topbar
          eyebrow={eyebrow}
          title={title}
          badge={badge}
          backHref={backHref}
          headStatus={headStatus}
          theme={theme}
          onTheme={setTheme}
          onModels={() => setModelsOpen(true)}
        />

        <main className="ab-main">
          {children}
          {variant !== "print" ? (
            <>
              <div className="splitter" data-split="nav" role="separator" aria-orientation="vertical" aria-label="调整导航栏宽度；拖到最左收起为图标" tabIndex={0} />
              {variant !== "home" ? (
                <>
                  <div className={`splitter${idle ? " is-idle-hidden" : ""}`} data-split="files" role="separator" aria-orientation="vertical" aria-label="调整文件窗宽度" tabIndex={0} />
                  <div className={`splitter${idle ? " is-idle-hidden" : ""}`} data-split="inspector" role="separator" aria-orientation="vertical" aria-label="调整检查器宽度" tabIndex={0} />
                </>
              ) : null}
            </>
          ) : null}
        </main>
        {status}
      </div>

      <div className="too-narrow">
        <div className="tn-box">
          <BrandMark />
          <h2>窗口过窄</h2>
          <p>最低支持 900px 宽。请把窗口拉宽一点。</p>
        </div>
      </div>

      <ModelLibrary open={modelsOpen} onClose={() => setModelsOpen(false)} />
      <SettingsSheet
        open={settingsOpen}
        theme={theme}
        onTheme={setTheme}
        onClose={() => setSettingsOpen(false)}
        onModels={() => { setSettingsOpen(false); setModelsOpen(true) }}
        onFeedback={() => { setSettingsOpen(false); setFeedbackOpen(true) }}
      />
      <FeedbackSheet open={feedbackOpen} onClose={() => setFeedbackOpen(false)} />
    </div>
  )
}
