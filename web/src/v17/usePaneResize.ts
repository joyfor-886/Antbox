import { useEffect, useRef, type DependencyList, type RefObject } from "react"

type KeyOf<K extends string> = Record<K, number>

export type PaneResizeConfig<K extends string> = {
  /** The outer .v17-scope root; used for the resizing cursor class. */
  rootRef: RefObject<HTMLDivElement | null>
  /** Preferred: the .app element owned by this page. */
  appRef?: RefObject<HTMLDivElement | null>
  /** Fallback for pages that render the shell internally (print). */
  appSelector?: string
  keys: readonly K[]
  min: KeyOf<K>
  max: KeyOf<K>
  fallback: () => KeyOf<K>
  cssVars: Record<K, string>
  storageKey: string
  selector: string
  keyOf: (el: HTMLElement) => K
  /** The pane that grows when the handle is dragged left. */
  reverse: K
  /** Which panes give way when the workbench is too narrow. */
  shrinkOrder: readonly K[]
  /** Chrome around the panes that is not a pane (gutters, app padding). */
  laneChrome: number
  /** Minimum width that must remain for the center canvas. */
  previewMin: number
  /** Optional nav rail collapse behavior. */
  nav?: { icon: number; openMin: number; snap: number }
  disabled?: boolean
}

/**
 * One implementation of V17 pane resizing: pointer, keyboard, double-click reset,
 * localStorage, nav icon snap, and the min/preview clamp shared by shell and print.
 */
export function usePaneResize<K extends string>(config: PaneResizeConfig<K>, deps: DependencyList = []) {
  const latest = useRef(config)
  latest.current = config

  useEffect(() => {
    const cfg = latest.current
    if (cfg.disabled) return
    const root = cfg.rootRef.current
    const app = cfg.appRef?.current ?? (cfg.appSelector && root ? root.querySelector<HTMLElement>(cfg.appSelector) : null)
    if (!root || !app) return

    const { keys, min, max } = cfg
    const nav = cfg.nav
    const navKey = "nav" as K

    const read = (): KeyOf<K> => {
      const base = cfg.fallback()
      try {
        const raw = localStorage.getItem(cfg.storageKey)
        if (!raw) return base
        const saved = JSON.parse(raw) as Partial<Record<K, number>>
        const out = { ...base }
        keys.forEach((k) => { out[k] = Number(saved[k]) || base[k] })
        return out
      } catch (_) {
        return base
      }
    }

    let widths = read()
    const handles = Array.from(app.querySelectorAll<HTMLElement>(cfg.selector))
    const save = () => {
      try { localStorage.setItem(cfg.storageKey, JSON.stringify(widths)) } catch (_) {}
    }
    const maxFor = (key: K) => {
      const other = keys.reduce((sum, k) => sum + (k === key ? 0 : widths[k]), 0)
      return Math.min(max[key], app.clientWidth - cfg.laneChrome - other - cfg.previewMin)
    }
    const clamp = () => {
      keys.forEach((k) => { widths[k] = Math.max(min[k], Math.min(max[k], widths[k])) })
      if (nav && widths[navKey] > nav.icon && widths[navKey] < nav.openMin) {
        widths[navKey] = widths[navKey] < nav.snap ? nav.icon : nav.openMin
      }
      const over = () => keys.reduce((sum, k) => sum + widths[k], 0) + cfg.previewMin - (app.clientWidth - cfg.laneChrome)
      cfg.shrinkOrder.forEach((k) => {
        if (over() > 0) widths[k] = Math.max(min[k], widths[k] - over())
      })
      if (over() > 0 && nav) widths[navKey] = Math.max(min[navKey], widths[navKey] - over())
    }
    const apply = () => {
      clamp()
      keys.forEach((k) => app.style.setProperty(cfg.cssVars[k], `${Math.round(widths[k])}px`))
      if (nav) app.classList.toggle("is-nav-collapsed", widths[navKey] <= nav.icon + 2)
      handles.forEach((el) => {
        const key = cfg.keyOf(el)
        if (!keys.includes(key)) return
        el.setAttribute("aria-valuemin", String(min[key]))
        el.setAttribute("aria-valuemax", String(Math.round(maxFor(key))))
        el.setAttribute("aria-valuenow", String(Math.round(widths[key])))
      })
    }

    let drag: { key: K; startX: number; start: KeyOf<K> } | null = null
    const cleanup: Array<() => void> = []

    handles.forEach((el) => {
      const key = cfg.keyOf(el)
      if (!keys.includes(key)) return
      const down = (e: PointerEvent) => {
        e.preventDefault()
        el.setPointerCapture(e.pointerId)
        drag = { key, startX: e.clientX, start: { ...widths } }
        root.classList.add("is-resizing")
      }
      const move = (e: PointerEvent) => {
        if (!drag || drag.key !== key) return
        const dx = e.clientX - drag.startX
        if (key === cfg.reverse) {
          widths[key] = Math.max(min[key], Math.min(maxFor(key), drag.start[key] - dx))
        } else if (nav && key === navKey) {
          const raw = drag.start[key] + dx
          widths[key] = raw < nav.snap ? nav.icon : Math.min(maxFor(key), Math.max(nav.openMin, raw))
        } else {
          widths[key] = Math.max(min[key], Math.min(maxFor(key), drag.start[key] + dx))
        }
        apply()
      }
      const end = (e: PointerEvent) => {
        if (!drag || drag.key !== key) return
        drag = null
        root.classList.remove("is-resizing")
        save()
        try { el.releasePointerCapture(e.pointerId) } catch (_) {}
      }
      const dbl = () => {
        widths = cfg.fallback()
        apply()
        save()
      }
      const keydown = (e: KeyboardEvent) => {
        const step = e.shiftKey ? 24 : 8
        let handled = true
        if (key === cfg.reverse) {
          if (e.key === "ArrowLeft") widths[key] = Math.min(maxFor(key), widths[key] + step)
          else if (e.key === "ArrowRight") widths[key] = Math.max(min[key], widths[key] - step)
          else handled = false
        } else if (nav && key === navKey) {
          if (e.key === "ArrowLeft") widths[key] = widths[key] <= nav.openMin ? nav.icon : Math.max(nav.icon, widths[key] - step)
          else if (e.key === "ArrowRight") widths[key] = widths[key] <= nav.icon ? nav.openMin : Math.min(maxFor(key), widths[key] + step)
          else handled = false
          if (widths[key] > nav.icon && widths[key] < nav.openMin) widths[key] = widths[key] < nav.snap ? nav.icon : nav.openMin
        } else {
          if (e.key === "ArrowLeft") widths[key] = Math.max(min[key], widths[key] - step)
          else if (e.key === "ArrowRight") widths[key] = Math.min(maxFor(key), widths[key] + step)
          else handled = false
        }
        if (e.key === "Home") { widths[key] = min[key]; handled = true }
        if (e.key === "End") { widths[key] = maxFor(key); handled = true }
        if (!handled) return
        e.preventDefault()
        apply()
        save()
      }
      el.addEventListener("pointerdown", down)
      el.addEventListener("pointermove", move)
      el.addEventListener("pointerup", end)
      el.addEventListener("pointercancel", end)
      el.addEventListener("dblclick", dbl)
      el.addEventListener("keydown", keydown)
      cleanup.push(() => {
        el.removeEventListener("pointerdown", down)
        el.removeEventListener("pointermove", move)
        el.removeEventListener("pointerup", end)
        el.removeEventListener("pointercancel", end)
        el.removeEventListener("dblclick", dbl)
        el.removeEventListener("keydown", keydown)
      })
    })
    apply()
    return () => {
      cleanup.forEach((fn) => fn())
      root.classList.remove("is-resizing")
    }
  }, deps)
}
