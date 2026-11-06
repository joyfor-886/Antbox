import { useEffect, useRef, useState } from "react"

/** 高清重绘结果：抠像 PNG 的前后对比，拖动分割线，滚轮/按钮缩放。 */
export function UpscaleCompare({
  beforeUrl,
  afterUrl,
  beforeWidth,
  beforeHeight,
  afterWidth,
  afterHeight,
}: {
  beforeUrl: string
  afterUrl: string
  beforeWidth: number
  beforeHeight: number
  afterWidth: number
  afterHeight: number
}) {
  const [compare, setCompare] = useState(52)
  const [zoom, setZoom] = useState(1)
  const stageRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      setZoom((z) => Math.min(4, Math.max(1, z * Math.exp(-e.deltaY * 0.0015))))
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [])

  return (
    <div className="v17-compare">
      <div className="v17-compare-stage" ref={stageRef}>
        <div className="v17-compare-canvas" style={{ width: `${zoom * 100}%`, height: `${zoom * 100}%` }}>
          <img className="is-before" src={beforeUrl} alt={`原图（抠像）${beforeWidth}×${beforeHeight}`} draggable={false} />
          <img
            className="is-after"
            src={afterUrl}
            alt={`高清重绘结果 ${afterWidth}×${afterHeight}`}
            draggable={false}
            style={{ clipPath: `inset(0 0 0 ${compare}%)` }}
          />
          <span className="v17-compare-divider" style={{ left: `${compare}%` }} aria-hidden="true" />
        </div>
      </div>
      <div className="v17-compare-controls">
        <span className="v17-compare-label">原图 {beforeWidth}×{beforeHeight}</span>
        <input
          type="range"
          min={0}
          max={100}
          value={compare}
          aria-label="对比分割位置"
          onChange={(e) => setCompare(Number(e.target.value))}
        />
        <span className="v17-compare-label">新图 {afterWidth}×{afterHeight}</span>
      </div>
      <div className="v17-compare-zoom">
        <span>缩放</span>
        <button type="button" aria-label="缩小" onClick={() => setZoom((z) => Math.max(1, Number((z - 0.25).toFixed(2))))}>−</button>
        <b>{Math.round(zoom * 100)}%</b>
        <button type="button" aria-label="放大" onClick={() => setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))}>+</button>
        <button type="button" className="is-quiet" onClick={() => setZoom(1)}>适应</button>
      </div>
    </div>
  )
}
