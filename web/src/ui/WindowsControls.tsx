import { useEffect, useState } from "react"

import { desktopBridge } from "@/lib/desktop"

function CloseGlyph() {
  return (
    <svg viewBox="0 0 10 10" aria-hidden="true">
      <path d="M2.2 2.2 7.8 7.8M7.8 2.2 2.2 7.8" />
    </svg>
  )
}

function MinimizeGlyph() {
  return (
    <svg viewBox="0 0 10 10" aria-hidden="true">
      <path d="M1.8 5h6.4" />
    </svg>
  )
}

function MaximizeGlyph({ restored }: { restored: boolean }) {
  return restored ? (
    <svg viewBox="0 0 10 10" aria-hidden="true">
      <path d="M3.2 2.2h4.6v4.6" />
      <rect x="2.2" y="3.2" width="4.6" height="4.6" rx="0.8" />
    </svg>
  ) : (
    <svg viewBox="0 0 10 10" aria-hidden="true">
      <rect x="2" y="2" width="6" height="6" rx="0.9" />
    </svg>
  )
}

export function WindowsControls() {
  const bridge = desktopBridge()
  const api = bridge?.windowControls
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    if (!api) return
    let alive = true
    void api.isMaximized().then((state) => {
      if (alive) setMaximized(!!state?.maximized)
    })
    api.onMaximizedChange((state) => setMaximized(!!state?.maximized))
    return () => { alive = false }
  }, [api])

  if (bridge?.shell !== "win" || !api) return null

  return (
    <div className="win-lights" role="group" aria-label="窗口控制">
      <button type="button" className="win-light is-close" aria-label="关闭" title="关闭" onClick={() => api.close()}>
        <CloseGlyph />
      </button>
      <button type="button" className="win-light is-min" aria-label="最小化" title="最小化" onClick={() => api.minimize()}>
        <MinimizeGlyph />
      </button>
      <button
        type="button"
        className="win-light is-max"
        aria-label={maximized ? "还原" : "最大化"}
        title={maximized ? "还原" : "最大化"}
        onClick={() => api.toggleMaximize()}
      >
        <MaximizeGlyph restored={maximized} />
      </button>
    </div>
  )
}
