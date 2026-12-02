import { useCallback, useEffect, useRef, useState } from "react"

import type { ScanPage } from "@/lib/imagefix/use-imagefix-workspace"
import { defaultAvoidPrintedLines, resultFullUrlOf } from "@/lib/imagefix/use-imagefix-workspace"
import { artifactDownloadUrl } from "@/lib/imagefix/contract"
import { UpscaleCompare } from "@/ui/UpscaleCompare"

/**
 * 手写擦除（C-2 半自动档）的编辑控件。
 *
 * 组成（C-2 明列的配套，缺一不可）：
 *  - 涂抹笔刷：在成品图上画，坐标换算到**成品真实像素**后送内核；
 *  - 恢复笔刷：同一块画布切到「恢复」，把被误擦的地方还原（内核从掩码里扣掉）；
 *  - 擦除前后滑动对比：复用 UpscaleCompare 的分割线；
 *  - 单页撤销：弹出最后一笔后从底图重算（可反复，≥3 步）。
 *
 * 内核侧擦除是「从底图重算」的：页面只累计 brush/restore 两批笔画，每次编辑都重发，
 * 所以恢复是精确区域还原，不会叠加伪影。不做自动检测（C-2：v1 不训练、不自采）。
 */
type Stroke = { points: Array<[number, number]>; radius: number }

const BRUSH_RADIUS_PX = 12
const MIN_POINT_DIST = 3

export function EraseEditor({
  page,
  busy,
  onErase,
  onRestore,
  onUndo,
  onBack,
  onExport,
}: {
  page: ScanPage
  busy: boolean
  /** 提交一批「擦除」笔画（成品像素坐标）；返回是否真的改了成品。 */
  onErase: (strokes: Stroke[], opts: { avoidPrintedLines: boolean }) => Promise<boolean>
  /** 提交一批「恢复」笔画（从擦除掩码里扣掉）。 */
  onRestore: (strokes: Stroke[], opts: { avoidPrintedLines: boolean }) => Promise<boolean>
  onUndo: () => void
  onBack: () => void
  /** 单独导出：擦除前 / 擦除后 两种成品（C-2「擦除前后都能单独导出」）。 */
  onExport: (which: "before" | "after") => void
}) {
  const rect = page.rectified
  const erased = rect?.erased
  const canvasRef = useRef<HTMLDivElement>(null)
  const drawing = useRef<{ points: Array<[number, number]>; radius: number } | null>(null)
  const [live, setLive] = useState<Stroke | null>(null)
  const [mode, setMode] = useState<"erase" | "restore" | "compare">("erase")
  const [avoidLines, setAvoidLines] = useState(() => defaultAvoidPrintedLines(page.rectified?.erased))

  const dims = rect ? { width: rect.width, height: rect.height } : null
  const totalStrokes = (erased?.brushStrokes?.length ?? 0) + (erased?.restoreStrokes?.length ?? 0)
  const canUndo = !!erased?.applied && totalStrokes > 0

  useEffect(() => {
    setLive(null)
    drawing.current = null
    setMode("erase")
    setAvoidLines(defaultAvoidPrintedLines(erased))
  }, [page.uid])   // eslint-disable-line react-hooks/exhaustive-deps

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

  // 松手即提交这一笔（擦或恢复）—— 不攒批，操作直觉、每笔可撤销。
  const endStroke = async (e: React.PointerEvent) => {
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    const cur = drawing.current
    drawing.current = null
    setLive(null)
    if (!cur || cur.points.length === 0) return
    const stroke: Stroke = { points: cur.points, radius: cur.radius }
    if (mode === "restore") await onRestore([stroke], { avoidPrintedLines: avoidLines })
    else await onErase([stroke], { avoidPrintedLines: avoidLines })
  }

  if (!rect || !dims) {
    return (
      <div className="ab-erase-empty">
        <p>这一页还没有校正成品，先跑找边/校正再擦除。</p>
        <button type="button" className="ab-model-btn" onClick={onBack}>返回</button>
      </div>
    )
  }

  const imgUrl = resultFullUrlOf(page) ?? page.localUrl
  const beforeUrl = (erased?.eraseBaseHandle ? artifactDownloadUrl({ id: erased.eraseBaseHandle }) : null) ?? erased?.beforeUrl ?? null
  const brushColor = mode === "restore" ? "rgba(60,140,230,.55)" : "rgba(230,80,60,.55)"

  return (
    <div className="ab-erase-editor">
      <div className="ab-erase-toolbar" role="group" aria-label="擦除工具">
        <div className="seg mini" role="group" aria-label="笔刷 / 视图">
          <button type="button" className={mode === "erase" ? "is-on" : ""} onClick={() => setMode("erase")}>涂抹擦除</button>
          <button type="button" className={mode === "restore" ? "is-on" : ""} onClick={() => setMode("restore")} disabled={!erased?.applied}>恢复</button>
          <button type="button" className={mode === "compare" ? "is-on" : ""} onClick={() => setMode("compare")} disabled={!erased?.applied}>前后对比</button>
        </div>
        <label className="ab-erase-avoid" title="更不容易擦断下划线，但手写可能擦不干净">
          <input type="checkbox" checked={avoidLines} onChange={(e) => setAvoidLines(e.target.checked)} />
          <span>保护印刷线</span>
        </label>
        <span className="ab-key-hint">撤销 <kbd>⌘Z / Ctrl+Z</kbd> · 重做 <kbd>⇧⌘Z / Ctrl+Y</kbd></span>
        <div className="ab-erase-spacer" />
        <button type="button" className="ab-model-btn is-quiet" onClick={onUndo} disabled={busy || !canUndo} title="撤销上一笔（⌘Z / Ctrl+Z）；重做 ⇧⌘Z / Ctrl+Y">撤销</button>
        <button type="button" className="ab-model-btn is-quiet" onClick={onBack}>返回</button>
      </div>

      {mode === "compare" && erased?.applied && beforeUrl && imgUrl ? (
        <UpscaleCompare
          beforeUrl={beforeUrl}
          afterUrl={imgUrl}
          beforeWidth={dims.width}
          beforeHeight={dims.height}
          afterWidth={dims.width}
          afterHeight={dims.height}
        />
      ) : (
        <div
          ref={canvasRef}
          className={`ab-erase-stage${busy ? " is-busy" : ""}${mode === "restore" ? " is-restore" : ""}`}
          style={{ aspectRatio: `${dims.width} / ${dims.height}` }}
          onPointerDown={startStroke}
          onPointerMove={moveStroke}
          onPointerUp={endStroke}
          onPointerCancel={endStroke}
          title={mode === "restore" ? "涂回被误擦的地方（恢复）" : "涂抹要擦掉的手写"}
        >
          {imgUrl ? <img className="ab-erase-image" src={imgUrl} alt="待擦成品" draggable={false} /> : null}
          <svg className="ab-erase-overlay" viewBox={`0 0 ${dims.width} ${dims.height}`} preserveAspectRatio="none" aria-hidden="true">
            {live ? (
              <polyline
                points={live.points.map(([x, y]) => `${x},${y}`).join(" ")}
                fill="none"
                stroke={brushColor}
                strokeWidth={live.radius * 2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ) : null}
          </svg>
          {busy ? <div className="ab-erase-busy">处理中…</div> : null}
        </div>
      )}

      <div className="ab-erase-footer">
        <span>
          {erased?.applied
            ? `已擦 ${erased.strokes ?? 0} 笔；${mode === "restore" ? "涂回的会从擦除区扣掉" : "可继续涂、撤销或重做"}`
            : null}
        </span>
        <span className="ab-erase-export">
          <button type="button" className="ab-model-btn is-quiet" onClick={() => onExport("before")} disabled={!erased?.applied}>导出擦前</button>
          <button type="button" className="ab-model-btn is-quiet" onClick={() => onExport("after")} disabled={!erased?.applied}>导出擦后</button>
        </span>
      </div>
    </div>
  )
}
