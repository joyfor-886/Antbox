import { useEffect, useRef, useState } from "react"

import { Icon } from "./sprite"

export function V17PhotoMenu({
  onReplace,
  onReset,
  onRetry,
  canReset,
  canRetry,
}: {
  onReplace: () => void
  onReset: () => void
  onRetry: () => void
  canReset: boolean
  canRetry: boolean
}) {
  const [open, setOpen] = useState(false)
  const [resetArmed, setResetArmed] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const closeOnOutside = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
        setResetArmed(false)
      }
    }
    const closeOnEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      setOpen(false)
      setResetArmed(false)
      triggerRef.current?.focus()
    }
    document.addEventListener("pointerdown", closeOnOutside)
    document.addEventListener("keydown", closeOnEscape)
    return () => {
      document.removeEventListener("pointerdown", closeOnOutside)
      document.removeEventListener("keydown", closeOnEscape)
    }
  }, [open])

  const close = () => {
    setOpen(false)
    setResetArmed(false)
  }

  return (
    <div className="v17-photo-menu" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="v17-more-btn"
        aria-label="更多照片操作"
        aria-haspopup="menu"
        aria-expanded={open}
        title="更多照片操作"
        onClick={() => {
          setOpen((value) => !value)
          setResetArmed(false)
        }}
      >
        <Icon name="i-more" />
      </button>
      {open ? (
        <div className="v17-photo-pop" role="menu" aria-label="照片操作">
          <button type="button" role="menuitem" onClick={() => { close(); onReplace() }}>
            替换当前照片
          </button>
          {canRetry ? (
            <button type="button" role="menuitem" onClick={() => { close(); onRetry() }}>
              重新读取
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className={resetArmed ? "is-armed" : undefined}
            disabled={!canReset}
            onClick={() => {
              if (!resetArmed) {
                setResetArmed(true)
                return
              }
              close()
              onReset()
            }}
          >
            {resetArmed ? "确认重置取景" : "重置取景并重新处理…"}
          </button>
          {resetArmed ? <p className="v17-photo-pop-note" role="none">会丢弃当前的手动缩放、平移和旋转。</p> : null}
        </div>
      ) : null}
    </div>
  )
}
