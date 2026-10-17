/*
 * CornerEditor —— 找边四角手柄。按 C-4 裁定 3，这是本工作面的**主交互**而不是错误兜底：
 * 内核在真实样张上只检出约 44%，六到九成页面要靠这里拖出来的四个角。
 *
 * 三条实现约定：
 *   - 坐标一律用**内核解码后的像素**（`detect` 的 `image.width/height`），手柄按百分比定位、
 *     覆盖层按容器 CSS 尺寸画线，所以窗口缩放不影响角点数值。
 *   - 拖动过程中只改本地状态（rAF 节流），**松手才调 rectify**；键盘微调 400ms debounce。
 *   - 除了四个角还有四条边：整条边平移对「纸边与画面边缘平行」这类情况比逐个角快得多。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react"
import { CircleCheck, Crosshair, Keyboard, RotateCcw, ScanLine, TriangleAlert } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"
import {
  CORNER_LABELS,
  EDGE_LABELS,
  EDGE_PAIRS,
  REASON_HINT,
  clamp,
  clampQuad,
  copyQuad,
  type ImageDims,
  type Quad,
  type QuadPoint,
} from "@/lib/docscan/contract"
import type { ScanPage } from "@/lib/docscan/use-docscan-workspace"

type DragTarget = { kind: "corner" | "edge"; index: number }

export function CornerEditor({
  page,
  onChange,
  onCommit,
  onReset,
  onRectify,
  disabled,
}: {
  page: ScanPage | null
  onChange: (quad: Quad) => void
  onCommit: (quad: Quad) => void
  onReset: () => void
  onRectify: () => void
  disabled?: boolean
}) {
  const boxRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ w: 0, h: 0 })
  const [target, setTarget] = useState<DragTarget | null>(null)
  const dragRef = useRef<{ grab: QuadPoint; start: Quad; moved: boolean } | null>(null)
  const frameRef = useRef<number | null>(null)
  const pendingRef = useRef<Quad | null>(null)
  const keyTimer = useRef<number | null>(null)
  const committedRef = useRef<Quad | null>(page?.quad ? copyQuad(page.quad) : null)

  const dims: ImageDims | null = page?.imageSize ?? null
  const quad = page?.quad ?? null

  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 换页 / 内核给了新角点时，把「上次提交」的基准换掉，别让 Escape 复原到另一页的角。
  useEffect(() => {
    if (!page?.quad) return
    if (!dragRef.current) committedRef.current = copyQuad(page.quad)
  }, [page?.uid, page?.quad])

  useEffect(() => {
    return () => {
      if (frameRef.current) cancelAnimationFrame(frameRef.current)
      if (keyTimer.current) window.clearTimeout(keyTimer.current)
    }
  }, [])

  const push = useCallback(
    (next: Quad) => {
      pendingRef.current = next
      if (frameRef.current) return
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null
        if (pendingRef.current) onChange(pendingRef.current)
      })
    },
    [onChange],
  )

  const toImage = useCallback(
    (clientX: number, clientY: number): QuadPoint => {
      const rect = boxRef.current?.getBoundingClientRect()
      if (!rect || !dims) return [0, 0]
      return [((clientX - rect.left) / rect.width) * dims.width, ((clientY - rect.top) / rect.height) * dims.height]
    },
    [dims],
  )

  const startDrag = (next: DragTarget) => (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (disabled || !quad || !dims) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    setTarget(next)
    dragRef.current = { grab: sub(quad[next.index], toImage(event.clientX, event.clientY)), start: copyQuad(quad), moved: false }
  }

  const moveDrag = (next: DragTarget) => (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || !dims || disabled) return
    const point = toImage(event.clientX, event.clientY)
    const work = copyQuad(drag.start)
    if (next.kind === "corner") {
      work[next.index] = [point[0] + drag.grab[0], point[1] + drag.grab[1]]
    } else {
      // 整条边：以该边第一个端点为锚，两端点一起平移同样的位移量。
      const [a, b] = EDGE_PAIRS[next.index]
      const delta: QuadPoint = [point[0] - drag.start[a][0] + drag.grab[0], point[1] - drag.start[a][1] + drag.grab[1]]
      work[a] = [drag.start[a][0] + delta[0], drag.start[a][1] + delta[1]]
      work[b] = [drag.start[b][0] + delta[0], drag.start[b][1] + delta[1]]
    }
    drag.moved = true
    push(clampQuad(work, dims))
  }

  const endDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    dragRef.current = null
    setTarget(null)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    if (!drag?.moved || !pendingRef.current || !dims) return
    const final = clampQuad(pendingRef.current, dims)
    committedRef.current = copyQuad(final)
    onCommit(final)
  }

  /** 键盘微调：方向键 1px、Shift 10px；连按走 debounce，不该每按一下发一次能力调用。 */
  const nudge = (next: DragTarget) => (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled || !quad || !dims) return
    const step = event.shiftKey ? 10 : 1
    let dx = 0
    let dy = 0
    if (event.key === "ArrowLeft") dx = -step
    else if (event.key === "ArrowRight") dx = step
    else if (event.key === "ArrowUp") dy = -step
    else if (event.key === "ArrowDown") dy = step
    else if (event.key === "Escape") {
      event.preventDefault()
      const back = committedRef.current
      if (back) {
        onChange(copyQuad(back))
        onCommit(copyQuad(back))
      }
      return
    } else return
    event.preventDefault()
    const work = copyQuad(quad)
    const indices = next.kind === "corner" ? [next.index] : [EDGE_PAIRS[next.index][0], EDGE_PAIRS[next.index][1]]
    for (const i of indices) work[i] = [work[i][0] + dx, work[i][1] + dy]
    const clamped = clampQuad(work, dims)
    onChange(clamped)
    if (keyTimer.current) window.clearTimeout(keyTimer.current)
    keyTimer.current = window.setTimeout(() => {
      committedRef.current = copyQuad(clamped)
      onCommit(clamped)
    }, 400)
  }

  const screen = useMemo(
    () => (quad && dims && box.w > 0 ? quad.map(([x, y]) => [(x / dims.width) * box.w, (y / dims.height) * box.h] as QuadPoint) : null),
    [quad, dims, box],
  )

  if (!page) {
    return (
      <div className="flex h-48 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border text-center text-xs text-muted-foreground">
        <Crosshair />
        左边选一张照片
      </div>
    )
  }

  if (!dims) {
    return (
      <div className="flex h-48 flex-col justify-center gap-3 p-4">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-full w-full rounded-lg" />
        <p className="text-xs text-center text-muted-foreground">
          {page.status === "failed" ? "这一页没能读出来，见左栏" : "正在读这张照片…"}
        </p>
      </div>
    )
  }

  const geometryBlocked = page.reason === "GEOMETRY_CHECK" && !page.quadEdited
  const noAutoQuad = page.detectedQuad === null

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2 text-xs/relaxed">
        <span className="truncate font-heading text-sm font-medium">{page.filename}</span>
        <Badge variant={page.needsReview ? "warning" : "success"} title={page.reasonDetail ?? REASON_HINT[page.reason ?? "LOW_CONFIDENCE"]}>
          {page.needsReview ? <TriangleAlert /> : <CircleCheck />}
          {page.needsReview ? "需检查" : "角点可用"}
        </Badge>
        <span className="ml-auto text-muted-foreground tabular-nums">
          {dims.width}×{dims.height}
        </span>
      </div>

      {geometryBlocked ? (
        <div className="flex items-start gap-1.5 rounded-md bg-warning/10 px-2 py-1.5 text-xs text-warning-foreground">
          <TriangleAlert className="mt-0.5 shrink-0" />
          <span title={`${page.reasonDetail || REASON_HINT.GEOMETRY_CHECK}｜自动角点裁出来是歪的，所以这一页没自动校正。拖四个角贴合纸边，再点「按当前四角校正」。`}>
            自动角点没通过形状自检 —— <b>拖四个角贴合纸边</b>再点校正
          </span>
        </div>
      ) : null}

      {noAutoQuad && !geometryBlocked ? (
        <div
          className="flex items-start gap-1.5 rounded-md bg-muted/60 px-2 py-1.5 text-xs text-muted-foreground"
          title={page.reasonDetail ?? REASON_HINT.EDGE_NOT_FOUND}
        >
          <Crosshair className="mt-0.5 shrink-0" />
          没找到纸边，先给了个默认框 —— 拖四个角贴合纸边即可
        </div>
      ) : null}

      <div
        ref={boxRef}
        className={cn(
          "relative w-full overflow-hidden rounded-lg border border-border bg-muted select-none",
          disabled && "pointer-events-none opacity-60",
        )}
        style={{ aspectRatio: `${dims.width} / ${dims.height}`, maxHeight: "420px" }}
      >
        <img src={page.localUrl} alt={`${page.filename} 原图`} className="absolute inset-0 size-full object-fill" draggable={false} />
        {quad && screen ? (
          <svg className="pointer-events-none absolute inset-0 size-full text-primary" width={box.w} height={box.h}>
            <rect x={0.5} y={0.5} width={box.w - 1} height={box.h - 1} fill="none" className="text-muted-foreground" stroke="currentColor" strokeDasharray="6 6" strokeOpacity={0.5} />
            <polygon points={polyPoints(screen)} fill="currentColor" fillOpacity={0.1} stroke="currentColor" strokeWidth={2} />
          </svg>
        ) : null}
        {quad
          ? EDGE_PAIRS.map((pair, i) => {
              const mid: QuadPoint = [(quad[pair[0]][0] + quad[pair[1]][0]) / 2, (quad[pair[0]][1] + quad[pair[1]][1]) / 2]
              return (
                <button
                  key={`e${i}`}
                  type="button"
                  aria-label={`${EDGE_LABELS[i]}：拖动可整条边平移`}
                  title={`${EDGE_LABELS[i]} · 拖动整条边平移`}
                  onPointerDown={startDrag({ kind: "edge", index: i })}
                  onPointerMove={moveDrag({ kind: "edge", index: i })}
                  onPointerUp={endDrag}
                  onPointerCancel={endDrag}
                  onKeyDown={nudge({ kind: "edge", index: i })}
                  onFocus={() => setTarget({ kind: "edge", index: i })}
                  style={{ left: `${(mid[0] / dims.width) * 100}%`, top: `${(mid[1] / dims.height) * 100}%` }}
                  className={cn(
                    "absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-sm border-2 border-background bg-muted-foreground/70 p-0 touch-none",
                    "outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    target?.kind === "edge" && target.index === i ? "cursor-grabbing bg-primary" : "cursor-grab hover:bg-primary/70",
                  )}
                />
              )
            })
          : null}
        {quad
          ? CORNER_LABELS.map((label, i) => (
              <button
                key={`c${i}`}
                type="button"
                aria-label={`${label}角点手柄`}
                title={`${label}角点 · 拖动 / 方向键微调（Shift 十像素）`}
                onPointerDown={startDrag({ kind: "corner", index: i })}
                onPointerMove={moveDrag({ kind: "corner", index: i })}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onKeyDown={nudge({ kind: "corner", index: i })}
                onFocus={() => setTarget({ kind: "corner", index: i })}
                style={{ left: `${(quad[i][0] / dims.width) * 100}%`, top: `${(quad[i][1] / dims.height) * 100}%` }}
                className={cn(
                  "absolute size-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-background bg-primary p-0 touch-none",
                  "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
                  target?.kind === "corner" && target.index === i ? "cursor-grabbing ring-2 ring-ring" : "cursor-grab hover:bg-primary/80",
                )}
              >
                <span className="sr-only">{label}</span>
              </button>
            ))
          : null}
        {page.status === "rectifying" ? (
          <div className="absolute inset-x-0 bottom-0 flex items-center gap-2 bg-muted/80 px-3 py-1.5 text-xs/relaxed text-foreground">
            <ScanLine className="animate-pulse" />正在按当前四角做透视校正…
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant="outline" onClick={onReset} disabled={disabled || !quad} title="回到自动找边给出的四个角（没找到时回到默认内缩框）">
          <RotateCcw />重置
        </Button>
        <Button size="sm" onClick={onRectify} disabled={disabled || !quad} title="按当前四个角重跑一次透视校正">
          <ScanLine />按当前四角校正
        </Button>
        <span className="ml-auto flex items-center gap-1 text-xs text-muted-foreground" title="方向键微调 1px，Shift 加大到 10px；Esc 回到上次提交。拖动或停手后才重新校正。">
          <Keyboard />
        </span>
      </div>
    </div>
  )
}

function sub(a: QuadPoint, b: QuadPoint): QuadPoint {
  return [a[0] - b[0], a[1] - b[1]]
}

function polyPoints(points: QuadPoint[]): string {
  return points.map(([x, y]) => `${clamp(x, 0, 100000).toFixed(1)},${clamp(y, 0, 100000).toFixed(1)}`).join(" ")
}
