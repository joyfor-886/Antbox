import { useEffect, useState, type ButtonHTMLAttributes, type MouseEvent as ReactMouseEvent, type ReactNode } from "react"

import { Icon } from "./sprite"

/** Shared left pane chrome: label/title/count + optional toolbar + content + footer. */
export function FilePane({
  label,
  title,
  count,
  toolbar,
  progress,
  children,
  footer,
  className = "",
}: {
  label: string
  title: ReactNode
  count: ReactNode
  toolbar?: ReactNode
  progress?: ReactNode
  children: ReactNode
  footer?: ReactNode
  className?: string
}) {
  return (
    <aside className={`file-pane ${className}`.trim()} aria-label="文件仓">
      <div className="shelf-head">
        <div className="shelf-title">
          <span className="shelf-label">{label}</span>
          <b>{title}</b>
        </div>
        <span className="shelf-count">{count}</span>
      </div>
      {progress}
      {toolbar}
      {children}
      {footer}
    </aside>
  )
}

/** Shared file-bin row: one layout for ID photos and scanned pages. */
export function FileRow({
  selected,
  selectedMark = false,
  tone,
  title,
  onSelect,
  thumbnail,
  name,
  meta,
  statusLabel,
  extra,
  onRemove,
  removeLabel,
  ariaPressed,
  className = "",
  dragProps,
  onContextMenu,
}: {
  selected: boolean
  selectedMark?: boolean
  tone: "ok" | "warn"
  title: string
  onSelect: (event: ReactMouseEvent<HTMLButtonElement>) => void
  thumbnail: ReactNode
  name: string
  meta: ReactNode
  statusLabel: string
  extra?: ReactNode
  onRemove?: () => void
  removeLabel?: string
  ariaPressed?: boolean
  className?: string
  dragProps?: Pick<ButtonHTMLAttributes<HTMLButtonElement>, "draggable" | "onDragStart" | "onDragEnd" | "onDragOver" | "onDrop">
  onContextMenu?: (event: ReactMouseEvent<HTMLButtonElement>) => void
}) {
  const rowClass = [
    "file-row",
    selected ? "is-on" : "",
    selectedMark ? "is-selected" : "",
    tone === "warn" ? "is-warn" : "is-done",
    className,
  ].filter(Boolean).join(" ")

  return (
    <div className="file-row-wrap">
      <button type="button" className={rowClass} onClick={onSelect} onContextMenu={onContextMenu} title={title} aria-pressed={ariaPressed} {...dragProps}>
        {thumbnail}
        <span className="file-info">
          <b title={name}>{name}</b>
          <span className="file-meta">{meta}</span>
          <span className="file-flags">
            <span className={`file-status ${tone}`}><i />{statusLabel}</span>
            {extra}
          </span>
        </span>
      </button>
      {onRemove ? (
        <button type="button" className="ab-id-row-remove" aria-label={removeLabel ?? `移除 ${name}`} title="移除" onClick={onRemove}>
          <Icon name="i-close" />
        </button>
      ) : null}
    </div>
  )
}

/** Shared inspector fold; ID photo and imagefix use the same disclosure chrome. */
export function Fold({
  id,
  title,
  summary,
  icon,
  hint,
  open,
  onToggle,
  children,
}: {
  id: string
  title: string
  summary?: ReactNode
  icon?: string
  /** 折叠头的悬停说明；不传则保持原样。 */
  hint?: string
  open: boolean
  onToggle: () => void
  children: ReactNode
}) {
  return (
    <section className={`ins-section ab-fold${open ? " is-open" : ""}`}>
      <button type="button" className="ab-fold-head" aria-expanded={open} aria-controls={`insp-fold-${id}`} title={hint} onClick={onToggle}>
        {icon ? <span className="ab-fold-icon"><Icon name={icon} /></span> : null}
        <span className="ab-fold-title">{title}</span>
        {summary ? <span className="ab-fold-sum">{summary}</span> : null}
        <Icon name="i-chev" className="ic chev" />
      </button>
      {open ? <div className="ab-fold-body" id={`insp-fold-${id}`}>{children}</div> : null}
    </section>
  )
}

/** Shared compact-drawer row: same row/remove behavior on both pages. */
export function DrawerRow({
  selected,
  title,
  onSelect,
  index,
  thumbnail,
  name,
  statusLabel,
  tone,
  onRemove,
  removeLabel,
  onContextMenu,
  dragProps,
}: {
  selected: boolean
  title: string
  onSelect: (event: ReactMouseEvent<HTMLButtonElement>) => void
  index: number
  thumbnail: ReactNode
  name: string
  statusLabel: string
  tone: "ok" | "warn"
  onRemove?: () => void
  removeLabel?: string
  onContextMenu?: (event: ReactMouseEvent<HTMLButtonElement>) => void
  dragProps?: Pick<ButtonHTMLAttributes<HTMLButtonElement>, "draggable" | "onDragStart" | "onDragOver" | "onDrop">
}) {
  return (
    <div className="drawer-row-wrap">
      <button className={`drawer-row${selected ? " is-on" : ""}`} type="button" title={title} onClick={onSelect} onContextMenu={onContextMenu} {...dragProps}>
        <span className="dnum mono">{String(index + 1).padStart(2, "0")}</span>
        {thumbnail}
        <span className="dname">{name}</span>
        <span className={`dstatus ${tone}`}><i className={`dot ${tone}`} />{statusLabel}</span>
      </button>
      {onRemove ? (
        <button className="drawer-row-remove" type="button" aria-label={removeLabel ?? `移除 ${name}`} title="移除这张" onClick={onRemove}>
          <Icon name="i-close" />
        </button>
      ) : null}
    </div>
  )
}

/** Detecting/preparing progress. Fast jobs finish before the bar appears, so it never flashes. */
export function BatchProgress({ label, done, total }: { label: string; done: number; total: number }) {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    // 400ms 以内结束的任务不给进度条，避免闪一下。
    const timer = window.setTimeout(() => setVisible(true), 400)
    return () => window.clearTimeout(timer)
  }, [])

  if (!visible || total <= 0) return null
  const safe = Math.min(Math.max(done, 0), total)
  const percent = (safe / total) * 100
  return (
    <div
      className="ab-batch-progress"
      role="progressbar"
      aria-label={`${label} ${safe} / ${total}`}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={safe}
    >
      <div className="ab-batch-progress-head"><span>{label}</span><b>{safe} / {total}</b></div>
      <div className="ab-batch-progress-track"><i style={{ width: `${percent}%` }} /></div>
    </div>
  )
}

/** Shared right pane chrome: scroll area + optional fixed action dock. */
export function Inspector({
  children,
  action,
  className = "",
}: {
  children: ReactNode
  action?: ReactNode
  className?: string
}) {
  return (
    <aside className={`inspector ${className}`.trim()} aria-label="检查器">
      <div className="insp-scroll">{children}</div>
      {action ? <div className="insp-action">{action}</div> : null}
    </aside>
  )
}
