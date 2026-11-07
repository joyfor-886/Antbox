import { useCallback, useEffect, useRef, useState } from "react"

import type { ScanPage } from "@/lib/docscan/use-docscan-workspace"
import { UpscaleCompare } from "@/v17/UpscaleCompare"

/**
 * 手写擦除（C-2 半自动档）的编辑控件。
 *
 * 组成（C-2 明列的配套，缺一不可）：
 *  - 涂抹笔刷：在成品图上画，坐标换算到**成品真实像素**后送内核；
 *  - 恢复笔刷：撤销最近一笔（内核无「反擦」能力，恢复靠回退到擦除前的 handle 栈）；
 *  - 擦除前后滑动对比：复用 UpscaleCompare 的分割线；
 *  - 单页撤销：runErase 的 undoStack（≥3 步）。
 *
 * 不做自动检测（C-2：v1 不做训练、不自采，产品动作是店员圈选）。
 */
type Stroke = { points: Array<[number, number]>; radius: number }

const BRUSH_RADIUS_PX = 12
const MIN_POINT_DIST = 3          // 同一笔里相邻采样点最小间距（成品像素），避免点太密

export function V17EraseEditor({
  page,
  busy,
  onErase,
  onUndo,
  onBack,
}: {
  page: ScanPage
  busy: boolean
  /** 提交一批笔画（成品像素坐标）；返回是否真的改了成品。 */
  onErase: (strokes: Stroke[], opts: { avoidPrintedLines: boolean }) => Promise<boolean>
  onUndo: () => void
  onBack: () => void
}) {
  const rect = page.rectified
  const erased = rect?.erased
  // 当前用于「擦除」的底图：优先已擦结果，否则就是普通成品。
  const baseUrl = erased?.applied ? erased.previewUrl : undefined
  const canvasRef = useRef<HTMLDivElement>(null)
  const [strokes, setStrokes] = useState<Stroke[]>([])
  const drawing = useRef<{ points: Array<[number, number]>; radius: number } | null>(null)
  const [live, setLive] = useState<Stroke | null>(null)
  const [avoidLines, setAvoidLines] = useState(false)
  const [mode, setMode] = useState<"erase" | "compare">("erase")

  const dims = rect ? { width: rect.width, height: rect.height } : null
  const canUndo = (erased?.undoStack?.length ?? 0) > 0 || !!erased?.applied

  // 换页时清空未提交笔画
  useEffect(() => {
    setStrokes([])
    setLive(null)
    drawing.current = null
  }, [page.uid])

  /** 把屏幕坐标换算成成品真实像素。 */
  const toImagePt = useCallback((clientX: number, clientY: number): [number, number] | null => {
    const el = canvasRef.current
    if (!el || !dims) return null
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return null
    const x = ((clientX - r.left) / r.width) * dims.width
    const y = ((clientY - r.top) / r.height) * dims.height
    return [Math.max(0, Math.min(dims.width - 1, x)), Math.max(0, Math.min(dims.height - 1, y))]
  }, [dims])

  const addPoint = (pt: [number, number]) => {
    const cur = drawing.current
    if (!cur) return
    const last = cur.points[cur.points.length - 1]
    if (last && Math.hypot(last[0] - pt[0], last[1] - pt[1]) < MIN_POINT_DIST) return
    cur.points.push(pt)
    setLive({ points: [...cur.points], radius: cur.radius })
  }

  const startStroke = (e: React.PointerEvent) => {
    if (busy) return
    const pt = toImagePt(e.clientX, e.clientY)
    if (!pt) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drawing.current = { points: [pt], radius: BRUSH_RADIUS_PX }
    setLive({ points: [pt], radius: BRUSH_RADIUS_PX })
  }

  const moveStroke = (e: React.PointerEvent) => {
    if (!drawing.current) return
    const pt = toImagePt(e.clientX, e.clientY)
    if (pt) addPoint(pt)
  }

  const endStroke = (e: React.PointerEvent) => {
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    const cur = drawing.current
    drawing.current = null
    setLive(null)
    if (cur && cur.points.length > 0) {
      setStrokes((prev) => [...prev, { points: cur.points, radius: cur.radius }])
    }
  }

  const submit = async () => {
    if (busy || strokes.length === 0) return
    const ok = await onErase(strokes, { avoidPrintedLines: avoidLines })
    if (ok) setStrokes([])
  }

  const clearStrokes = () => { setStrokes([]); setLive(null) }

  if (!rect || !dims) {
    return (
      <div className="v17-erase-empty">
        <p>这一页还没有校正成品，先跑找边/校正再擦除。</p>
        <button type="button" className="v17-model-btn" onClick={onBack}>返回</button>
      </div>
    )
  }

  const imgUrl = baseUrl ?? rect.enhanced?.previewUrl ?? rect.dewarped?.previewUrl ?? rect.previewUrl ?? page.localUrl

  return (
    <div className="v17-erase-editor">
      <div className="v17-erase-toolbar" role="group" aria-label="擦除工具">
        <div className="seg mini" role="group" aria-label="视图">
          <button type="button" className={mode === "erase" ? "is-on" : ""} onClick={() => setMode("erase")}>涂抹</button>
          <button type="button" className={mode === "compare" ? "is-on" : ""} onClick={() => setMode("compare")} disabled={!erased?.applied}>前后对比</button>
        </div>
        <label className="v17-erase-avoid">
          <input type="checkbox" checked={avoidLines} onChange={(e) => setAvoidLines(e.target.checked)} />
          <span>保护印刷线（开启后更不容易擦断下划线，但手写可能擦不干净）</span>
        </label>
        <div className="v17-erase-spacer" />
        <button type="button" className="v17-model-btn is-quiet" onClick={onUndo} disabled={busy || !canUndo} title="撤销上一步擦除">撤销</button>
        <button type="button" className="v17-model-btn is-quiet" onClick={clearStrokes} disabled={busy || strokes.length === 0}>清空笔画</button>
        <button type="button" className="v17-model-btn is-quiet" onClick={onBack}>返回</button>
      </div>

      {mode === "compare" && erased?.applied && erased.beforeUrl && erased.previewUrl ? (
        <UpscaleCompare
          beforeUrl={erased.beforeUrl}
          afterUrl={erased.previewUrl}
          beforeWidth={dims.width}
          beforeHeight={dims.height}
          afterWidth={dims.width}
          afterHeight={dims.height}
        />
      ) : (
        <div
          ref={canvasRef}
          className={`v17-erase-stage${busy ? " is-busy" : ""}`}
          style={{ aspectRatio: `${dims.width} / ${dims.height}` }}
          onPointerDown={startStroke}
          onPointerMove={moveStroke}
          onPointerUp={endStroke}
          onPointerCancel={endStroke}
          title="用手指/鼠标涂掉要擦掉的手写"
        >
          {imgUrl ? <img className="v17-erase-image" src={imgUrl} alt="待擦成品" draggable={false} /> : null}
          <svg className="v17-erase-overlay" viewBox={`0 0 ${dims.width} ${dims.height}`} preserveAspectRatio="none" aria-hidden="true">
            {[...strokes, ...(live ? [live] : [])].map((s, i) => (
              <polyline
                key={i}
                points={s.points.map(([x, y]) => `${x},${y}`).join(" ")}
                fill="none"
                stroke="rgba(230,80,60,.55)"
                strokeWidth={s.radius * 2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
          </svg>
          {busy ? <div className="v17-erase-busy">处理中…</div> : null}
        </div>
      )}

      <div className="v17-erase-footer">
        <span>
          {strokes.length > 0
            ? `待擦 ${strokes.length} 笔（尚未提交）`
            : erased?.applied
              ? `已擦过 ${erased.strokes ?? 0} 笔；可继续涂或撤销`
              : "在图上涂掉手写答案，点「擦除」提交"}
        </span>
        <button type="button" className="btn-primary" onClick={() => void submit()} disabled={busy || strokes.length === 0}>
          {busy ? "擦除中…" : "擦除"}
        </button>
      </div>
    </div>
  )
}
