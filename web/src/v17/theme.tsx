import { useEffect, useRef, useState } from "react"
import { Icon } from "./sprite"

export type V17Theme = "default" | "black-gold" | "pink" | "blue"

const KEY = "ant-toolbox-theme"
const THEMES: { id: V17Theme; label: string; swatch: string }[] = [
  { id: "default", label: "青瓷", swatch: "swatch-default" },
  { id: "black-gold", label: "磨砂黑金", swatch: "swatch-gold" },
  { id: "pink", label: "少女粉", swatch: "swatch-pink" },
  { id: "blue", label: "海盐蓝", swatch: "swatch-blue" },
]

function readTheme(): V17Theme {
  try {
    const q = new URLSearchParams(location.search).get("theme")
    if (q === "black-gold" || q === "pink" || q === "blue") return q
    const saved = localStorage.getItem(KEY)
    if (saved === "black-gold" || saved === "pink" || saved === "blue") return saved
  } catch (_) {}
  return "default"
}

export function useV17Theme() {
  const [theme, setTheme] = useState<V17Theme>(readTheme)
  useEffect(() => {
    try {
      if (theme === "default") localStorage.removeItem(KEY)
      else localStorage.setItem(KEY, theme)
    } catch (_) {}
  }, [theme])
  return { theme, setTheme }
}

export function V17ThemeMenu({ theme, onChange }: { theme: V17Theme; onChange: (t: V17Theme) => void }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const current = THEMES.find((t) => t.id === theme) ?? THEMES[0]

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener("keydown", onKey)
    document.addEventListener("pointerdown", onDown)
    return () => {
      document.removeEventListener("keydown", onKey)
      document.removeEventListener("pointerdown", onDown)
    }
  }, [open])

  return (
    <div className={`theme-menu${open ? " is-open" : ""}`} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="round-btn theme-trigger"
        aria-label={`切换主题，当前${current.label}`}
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls="v17-theme-menu"
        title={`切换主题 · ${current.label}`}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="i-theme" />
        <i className="theme-current-dot" aria-hidden="true" />
      </button>
      <div className="theme-popover" id="v17-theme-menu" role="menu" aria-label="界面主题">
        <div className="theme-pop-title">界面主题</div>
        {THEMES.map((t) => (
          <button
            key={t.id}
            type="button"
            role="menuitemradio"
            aria-checked={t.id === theme}
            className={`theme-option${t.id === theme ? " is-on" : ""}`}
            onClick={() => {
              onChange(t.id)
              setOpen(false)
              triggerRef.current?.focus()
            }}
          >
            <span className={`theme-swatch ${t.swatch}`} />
            <span className="theme-name">{t.label}</span>
            <Icon name="i-check" className="ic theme-check" />
          </button>
        ))}
      </div>
    </div>
  )
}
