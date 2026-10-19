import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react"

import { Icon } from "./sprite"
import {
  CORNER_LABELS,
  clamp,
  clampQuad,
  copyQuad,
  type ImageDims,
  type Quad,
  type QuadPoint,
} from "@/lib/docscan/contract"
import type { ScanPage } from "@/lib/docscan/use-docscan-workspace"

const CORNERS = ["tl", "tr", "br", "bl"] as const

/**
 * V17 纸张上的四角编辑器。
 * 交互逻辑与旧 CornerEditor 同源：百分比定位、rAF 拖动、松手 commit、方向键微调、Esc 回退。
 */
export function V17CornerEditor({
  page,
  onChange,
  onCommit,
}: {
  page: ScanPage
  onChange: (quad: Quad) => void
  onCommit: (quad: Quad) => void
}) {
  const boxRef = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState<number | null>(null)
  const dragRef = useRef<{ grab: QuadPoint; start: Quad; moved: boolean } | null>(null)
  const frameRef = useRef<number | null>(null)
  const pendingRef = useRef<Quad | null>(null)
  const keyTimer = useRef<number | null>(null)
  const committedRef = useRef<Quad | null>(page.quad ? copyQuad(page.quad) : null)

  const dims: ImageDims | null = page.imageSize ?? null
  const quad = page.quad

  useEffect(() => {
    if (!page.quad) return
    if (!dragRef.current) committedRef.current = copyQuad(page.quad)
  }, [page.uid, page.quad])

  useEffect(() => () => {
    if (frameRef.current) cancelAnimationFrame(frameRef.current)
    if (keyTimer.current) window.clearTimeout(keyTimer.current)
  }, [])

  const push = useCallback((next: Quad) => {
    pendingRef.current = next
    if (frameRef.current) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null
      if (pendingRef.current) onChange(pendingRef.current)
    })
  }, [onChange])

  const toImage = useCallback((clientX: number, clientY: number): QuadPoint => {
    const rect = boxRef.current?.getBoundingClientRect()
    if (!rect || !dims) return [0, 0]
    return [((clientX - rect.left) / rect.width) * dims.width, ((clientY - rect.top) / rect.height) * dims.height]
  }, [dims])

  const start = (index: number) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!quad || !dims) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    setActive(index)
    dragRef.current = { grab: [0, 0], start: copyQuad(quad), moved: false }
  }

  const move = (index: number) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || !dims) return
    const point = toImage(e.clientX, e.clientY)
    const work = copyQuad(drag.start)
    work[index] = point
    drag.moved = true
    push(clampQuad(work, dims))
  }

  const end = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    dragRef.current = null
    setActive(null)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    if (!drag?.moved || !pendingRef.current || !dims) return
    const final = clampQuad(pendingRef.current, dims)
    committedRef.current = copyQuad(final)
    onCommit(final)
  }

  const nudge = (index: number) => (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!quad || !dims) return
    const step = e.shiftKey ? 10 : 1
    let dx = 0
    let dy = 0
    if (e.key === "ArrowLeft") dx = -step
    else if (e.key === "ArrowRight") dx = step
    else if (e.key === "ArrowUp") dy = -step
    else if (e.key === "ArrowDown") dy = step
    else if (e.key === "Escape") {
      e.preventDefault()
      if (committedRef.current) {
        onChange(copyQuad(committedRef.current))
        onCommit(copyQuad(committedRef.current))
      }
      return
    } else return
    e.preventDefault()
    const work = copyQuad(quad)
    work[index] = [work[index][0] + dx, work[index][1] + dy]
    const next = clampQuad(work, dims)
    onChange(next)
    if (keyTimer.current) window.clearTimeout(keyTimer.current)
    keyTimer.current = window.setTimeout(() => {
      committedRef.current = copyQuad(next)
      onCommit(next)
    }, 400)
  }

  const points = useMemo(() => {
    if (!quad || !dims) return ""
    return quad.map(([x, y]) => `${clamp((x / dims.width) * 100, 0, 100).toFixed(2)},${clamp((y / dims.height) * 100, 0, 100).toFixed(2)}`).join(" ")
  }, [quad, dims])

  if (!dims) {
    const failed = page.status === "failed"
    return (
      <div className="stage v17-edit-stage">
        <div className="v17-edit-loading">
          <Icon name={failed ? "i-info" : "i-scan"} />
          <b>{failed ? "这一页没能读出来" : "正在读这张照片…"}</b>
          <span>{failed ? page.error?.message ?? "见左侧状态，重新找边或换一张照片。" : "读完后会显示四角。"}</span>
        </div>
      </div>
    )
  }

  return (
    <div className="stage v17-edit-stage">
      <div className="canvas-meta">
        原图 · {dims.width} × {dims.height}
      </div>
      <div className="canvas-tools">
        <span className={`pill ${page.needsReview ? "coral" : "soft"}`}>{page.needsReview ? "四角待确认" : "角点可用"}</span>
      </div>

      <div
        ref={boxRef}
        className="paper v17-edit-paper"
        style={{ aspectRatio: `${dims.width} / ${dims.height}` }}
      >
        <img className="v17-edit-image" src={page.localUrl} alt={`${page.filename} 原图`} draggable={false} />
        {quad ? (
          <>
            <svg className="crop-dim" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              <path fill="rgba(17,70,64,.19)" fillRule="evenodd" d={`M0 0H100V100H0Z M${points}`} />
            </svg>
            <svg className="crop-line" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              <polygon points={points} />
            </svg>
            {CORNERS.map((corner, index) => {
              const [x, y] = quad[index]
              return (
                <button
                  key={corner}
                  type="button"
                  className={`handle v17-crop-handle ${corner}${active === index ? " is-active" : ""}`}
                  style={{ left: `${(x / dims.width) * 100}%`, top: `${(y / dims.height) * 100}%` }}
                  aria-label={`${CORNER_LABELS[index]}角点手柄`}
                  title={`${CORNER_LABELS[index]}角点 · 拖动 / 方向键微调（Shift 十像素）`}
                  onPointerDown={start(index)}
                  onPointerMove={move(index)}
                  onPointerUp={end}
                  onPointerCancel={end}
                  onKeyDown={nudge(index)}
                  onFocus={() => setActive(index)}
                  onBlur={() => setActive(null)}
                />
              )
            })}
          </>
        ) : null}
      </div>

      <div className="canvas-hint">
        <Icon name="i-corners" />
        <span>拖动四角调整 · 方向键微调</span>
      </div>
    </div>
  )
}
