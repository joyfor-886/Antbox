import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react"
import { createPortal } from "react-dom"

import {
  clampContextMenuPosition,
  findContextItem,
  type ContextMenuItem,
  type ContextMenuSection,
  type ContextMenuSource,
} from "@/lib/context-menu"
import { Icon } from "./sprite"

function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement
    && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
}

export function useContextMenu() {
  const [source, setSource] = useState<ContextMenuSource | null>(null)
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [position, setPosition] = useState({ x: 0, y: 0 })
  const rootRef = useRef<HTMLDivElement>(null)
  /** 渲染后量到的真实高度；估算值只用于首帧，长菜单靠它才不会顶出视口。 */
  const measuredHeightRef = useRef(0)
  /**
   * 挂到主题根 `.ab-scope` 而不是调用处的 DOM 位置：画布类容器（如图片矫正工作台）
   * 有 overflow:hidden + position:relative，就地渲染会被裁掉或压在检查器下面。
   */
  const [host, setHost] = useState<HTMLElement | null>(null)
  useEffect(() => {
    setHost(document.querySelector<HTMLElement>(".ab-scope") ?? document.body)
  }, [])

  const close = () => {
    setSource(null)
    setConfirmingId(null)
    measuredHeightRef.current = 0
  }

  const open = (event: ReactMouseEvent, label: string, sections: ContextMenuSection[]) => {
    if (isTypingTarget(event.target)) return
    event.preventDefault()
    event.stopPropagation()
    const next = { x: event.clientX, y: event.clientY, label, sections }
    measuredHeightRef.current = 0
    setSource(next)
    setConfirmingId(null)
    setPosition(clampContextMenuPosition(next, { width: window.innerWidth, height: window.innerHeight }))
  }

  useEffect(() => {
    if (!source) return
    const closeOnPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close()
    }
    const closeOnScroll = () => close()
    const closeOnResize = () => {
      setPosition(clampContextMenuPosition(
        source,
        { width: window.innerWidth, height: window.innerHeight },
        confirmingId,
        measuredHeightRef.current,
      ))
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        close()
        return
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return
      const buttons = Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])
      if (buttons.length === 0) return
      event.preventDefault()
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : event.key === "ArrowDown"
            ? current < 0 ? 0 : (current + 1) % buttons.length
            : current <= 0 ? buttons.length - 1 : current - 1
      buttons[next]?.focus()
    }
    document.addEventListener("pointerdown", closeOnPointer, true)
    document.addEventListener("keydown", onKeyDown)
    window.addEventListener("scroll", closeOnScroll, true)
    window.addEventListener("resize", closeOnResize)
    window.addEventListener("blur", close)
    return () => {
      document.removeEventListener("pointerdown", closeOnPointer, true)
      document.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("scroll", closeOnScroll, true)
      window.removeEventListener("resize", closeOnResize)
      window.removeEventListener("blur", close)
    }
  }, [confirmingId, source])

  useLayoutEffect(() => {
    if (!source || !rootRef.current) return
    const rect = rootRef.current.getBoundingClientRect()
    if (rect.height > 0) measuredHeightRef.current = rect.height
    setPosition(clampContextMenuPosition(
      source,
      { width: window.innerWidth, height: window.innerHeight },
      confirmingId,
      measuredHeightRef.current,
    ))
    if (rect.width > 0) rootRef.current.focus({ preventScroll: true })
  }, [confirmingId, source])

  const runItem = (item: ContextMenuItem) => {
    if (item.disabled) return
    if (item.confirmLabel && confirmingId !== item.id) {
      setConfirmingId(item.id)
      return
    }
    close()
    item.onSelect?.()
  }

  const menu = source && host ? createPortal(
    <div
      ref={rootRef}
      className="ab-context-menu"
      style={{ left: position.x, top: position.y }}
      role="menu"
      aria-label={source.label}
      tabIndex={-1}
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="ab-context-menu-head">{source.label}</div>
      {source.sections.map((section, sectionIndex) => (
        <div className={`ab-context-menu-section${section.layout === "grid" ? " is-grid" : ""}`} key={`${section.label ?? "section"}-${sectionIndex}`}>
          {sectionIndex > 0 ? <i className="ab-context-menu-sep" aria-hidden="true" /> : null}
          {section.label ? <div className="ab-context-menu-group-label">{section.label}</div> : null}
          {section.items.map((item) => {
            const confirming = item.confirmLabel && confirmingId === item.id
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                className={`${item.danger ? "is-danger" : ""}${confirming ? " is-confirm" : ""}`}
                disabled={item.disabled}
                onClick={() => runItem(item)}
              >
                {item.icon ? <Icon name={item.icon} /> : null}
                <span>{confirming ? item.confirmLabel : item.label}</span>
                {item.shortcut ? <em className="ab-context-menu-shortcut">{item.shortcut}</em> : null}
              </button>
            )
          })}
          {confirmingId && section.items.some((item) => item.id === confirmingId && item.confirmNote) ? (
            <p className="ab-context-menu-note">
              {findContextItem(source.sections, confirmingId)?.confirmNote}
            </p>
          ) : null}
        </div>
      ))}
    </div>,
    host,
  ) : null

  return { open, close, menu }
}
