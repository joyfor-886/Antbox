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
    const navIcon = nav?.icon ?? 68
    const isCompact = () => app.classList.contains("is-compact")
    let compactNav = navIcon
    let wasCompact = isCompact()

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
      if (nav && key === navKey && isCompact()) {
        return Math.min(max[key], app.clientWidth - 280 - cfg.previewMin - 40)
      }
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
      if (nav && isCompact()) {
        compactNav = Math.max(min[navKey], Math.min(max[navKey], compactNav))
        if (compactNav > navIcon && compactNav < nav.openMin) {
          compactNav = compactNav < nav.snap ? navIcon : nav.openMin
        }
        app.style.setProperty(cfg.cssVars[navKey], `${Math.round(compactNav)}px`)
        app.style.setProperty("--compact-nav", `${Math.round(compactNav)}px`)
        app.classList.toggle("is-nav-collapsed", compactNav <= navIcon + 2)
      } else {
        clamp()
        keys.forEach((k) => app.style.setProperty(cfg.cssVars[k], `${Math.round(widths[k])}px`))
        if (nav) app.classList.toggle("is-nav-collapsed", widths[navKey] <= navIcon + 2)
      }
      handles.forEach((el) => {
        const key = cfg.keyOf(el)
        if (!keys.includes(key)) return
        const current = nav && key === navKey && isCompact() ? compactNav : widths[key]
        el.setAttribute("aria-valuemin", String(min[key]))
        el.setAttribute("aria-valuemax", String(Math.round(maxFor(key))))
        el.setAttribute("aria-valuenow", String(Math.round(current)))
      })
    }

    let drag: { key: K; startX: number; start: KeyOf<K>; compactStart: number } | null = null
    const cleanup: Array<() => void> = []

    handles.forEach((el) => {
      const key = cfg.keyOf(el)
      if (!keys.includes(key)) return
      const down = (e: PointerEvent) => {
        e.preventDefault()
        track(e)
        el.setPointerCapture(e.pointerId)
        drag = { key, startX: e.clientX, start: { ...widths }, compactStart: compactNav }
        root.classList.add("is-resizing")
      }
      const move = (e: PointerEvent) => {
        if (!drag || drag.key !== key) return
        const dx = e.clientX - drag.startX
        const compactNavDrag = Boolean(nav) && key === navKey && isCompact()
        const base = compactNavDrag ? drag.compactStart : drag.start[key]
        if (key === cfg.reverse) {
          widths[key] = Math.max(min[key], Math.min(maxFor(key), base - dx))
        } else if (nav && key === navKey) {
          const raw = base + dx
          const next = raw < nav.snap ? nav.icon : Math.min(maxFor(key), Math.max(nav.openMin, raw))
          if (compactNavDrag) compactNav = next
          else widths[key] = next
        } else {
          widths[key] = Math.max(min[key], Math.min(maxFor(key), base + dx))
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
      const track = (e: PointerEvent) => {
        const rect = el.getBoundingClientRect()
        const pct = Math.min(100, Math.max(0, ((e.clientY - rect.top) / Math.max(1, rect.height)) * 100))
        el.style.setProperty("--splitter-y", `${pct.toFixed(2)}%`)
      }
      const resetTrack = () => el.style.removeProperty("--splitter-y")
      const focusTrack = () => {
        if (el.matches(":focus-visible")) el.style.setProperty("--splitter-y", "50%")
      }
      const dbl = () => {
        if (nav && key === navKey && isCompact()) compactNav = navIcon
        else widths = cfg.fallback()
        apply()
        save()
      }
      const keydown = (e: KeyboardEvent) => {
        const step = e.shiftKey ? 24 : 8
        const compactNavKey = Boolean(nav) && key === navKey && isCompact()
        let value = compactNavKey ? compactNav : widths[key]
        let handled = true
        if (key === cfg.reverse) {
          if (e.key === "ArrowLeft") value = Math.min(maxFor(key), value + step)
          else if (e.key === "ArrowRight") value = Math.max(min[key], value - step)
          else handled = false
        } else if (nav && key === navKey) {
          if (e.key === "ArrowLeft") value = value <= nav.openMin ? nav.icon : Math.max(nav.icon, value - step)
          else if (e.key === "ArrowRight") value = value <= nav.icon ? nav.openMin : Math.min(maxFor(key), value + step)
          else handled = false
          if (value > nav.icon && value < nav.openMin) value = value < nav.snap ? nav.icon : nav.openMin
        } else {
          if (e.key === "ArrowLeft") value = Math.max(min[key], value - step)
          else if (e.key === "ArrowRight") value = Math.min(maxFor(key), value + step)
          else handled = false
        }
        if (e.key === "Home") { value = min[key]; handled = true }
        if (e.key === "End") { value = maxFor(key); handled = true }
        if (!handled) return
        e.preventDefault()
        if (compactNavKey) compactNav = value
        else widths[key] = value
        apply()
        save()
      }
      el.addEventListener("pointerdown", down)
      el.addEventListener("pointermove", move)
      el.addEventListener("pointermove", track)
      el.addEventListener("pointerenter", track)
      el.addEventListener("pointerleave", resetTrack)
      el.addEventListener("focus", focusTrack)
      el.addEventListener("blur", resetTrack)
      el.addEventListener("pointerup", end)
      el.addEventListener("pointercancel", end)
      el.addEventListener("dblclick", dbl)
      el.addEventListener("keydown", keydown)
      cleanup.push(() => {
        el.removeEventListener("pointerdown", down)
        el.removeEventListener("pointermove", move)
        el.removeEventListener("pointermove", track)
        el.removeEventListener("pointerenter", track)
        el.removeEventListener("pointerleave", resetTrack)
        el.removeEventListener("focus", focusTrack)
        el.removeEventListener("blur", resetTrack)
        el.removeEventListener("pointerup", end)
        el.removeEventListener("pointercancel", end)
        el.removeEventListener("dblclick", dbl)
        el.removeEventListener("keydown", keydown)
        el.style.removeProperty("--splitter-y")
      })
    })

    const compactObserver = new MutationObserver(() => {
      const now = isCompact()
      if (nav && now && !wasCompact) compactNav = navIcon
      wasCompact = now
      apply()
    })
    compactObserver.observe(app, { attributes: true, attributeFilter: ["class"] })
    cleanup.push(() => compactObserver.disconnect())

    apply()
    return () => {
      cleanup.forEach((fn) => fn())
      root.classList.remove("is-resizing")
    }
  }, deps)
}
