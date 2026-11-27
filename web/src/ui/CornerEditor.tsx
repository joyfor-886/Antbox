import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react"

import { Icon } from "./sprite"
import { Button } from "./Button"
import {
  CORNER_LABELS,
  artifactDownloadUrl,
  clamp,
  clampQuad,
  copyQuad,
  asQuad,
  type CurveEdge,
  type DetectCurvesResponse,
  type FoldLine,
  type ImageDims,
  type Quad,
  type QuadPoint,
  type ScanCurves,
  type SnapCurvesResponse,
} from "@/lib/imagefix/contract"
import type { ScanPage } from "@/lib/imagefix/use-imagefix-workspace"
import { humanizeKernelFailure } from "@/lib/imagefix/use-imagefix-workspace"

const CORNERS = ["tl", "tr", "br", "bl"] as const
const CURVE_EDGES: ReadonlyArray<{ edge: CurveEdge; label: string; short: string; from: number; to: number }> = [
  { edge: "top", label: "上边", short: "上边", from: 0, to: 1 },
  { edge: "right", label: "右边", short: "右边", from: 1, to: 2 },
  { edge: "bottom", label: "下边", short: "下边", from: 2, to: 3 },
  { edge: "left", label: "左边", short: "左边", from: 3, to: 0 },
]

/** 贴边过点锚点：100% 落在纸边上；sharp=false 走平滑向心样条，sharp=true 保留折角。 */
type EdgePin = { pt: QuadPoint; sharp: boolean }
type EdgePins = Record<CurveEdge, EdgePin[]>

const EDGE_FROM_TO: Record<CurveEdge, [number, number]> = {
  top: [0, 1], right: [1, 2], bottom: [2, 3], left: [3, 0],
}

const emptyPins = (): EdgePins => ({ top: [], right: [], bottom: [], left: [] })

const cubicAt = (a: QuadPoint, b: QuadPoint, c1: QuadPoint, c2: QuadPoint, t: number): QuadPoint => {
  const u = 1 - t
  return [
    u * u * u * a[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * b[0],
    u * u * u * a[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * b[1],
  ]
}

/** 向心 Catmull-Rom 样条（α=0.5）：严格穿过所有锚点，零过冲、不出 S 形鼓包。 */
function sampleCatmullRomSegment(seg: QuadPoint[], stepsPerSpan = 10): QuadPoint[] {
  if (seg.length <= 2) return seg
  const n = seg.length
  const pFirst: QuadPoint = [2 * seg[0][0] - seg[1][0], 2 * seg[0][1] - seg[1][1]]
  const pLast: QuadPoint = [2 * seg[n - 1][0] - seg[n - 2][0], 2 * seg[n - 1][1] - seg[n - 2][1]]
  const pts = [pFirst, ...seg, pLast]
  const out: QuadPoint[] = [seg[0]]
  const dt = (a: QuadPoint, b: QuadPoint) => Math.max(1e-3, Math.sqrt(Math.hypot(b[0] - a[0], b[1] - a[1])))

  for (let i = 1; i < pts.length - 2; i += 1) {
    const p0 = pts[i - 1], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2]
    const t0 = 0
    const t1 = t0 + dt(p0, p1)
    const t2 = t1 + dt(p1, p2)
    const t3 = t2 + dt(p2, p3)
    for (let s = 1; s <= stepsPerSpan; s += 1) {
      const t = t1 + ((t2 - t1) * s) / stepsPerSpan
      const mix = (a: QuadPoint, b: QuadPoint, ta: number, tb: number): QuadPoint => {
        const w = (t - ta) / (tb - ta)
        return [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w]
      }
      const a1 = mix(p0, p1, t0, t1)
      const a2 = mix(p1, p2, t1, t2)
      const a3 = mix(p2, p3, t2, t3)
      const b1 = mix(a1, a2, t0, t2)
      const b2 = mix(a2, a3, t1, t3)
      out.push(mix(b1, b2, t1, t2))
    }
  }
  return out
}

/** 按折角锚点切段，各段内用向心样条求值，输出 100% 过点的边界采样序列。 */
function evalEdgePoints(a: QuadPoint, b: QuadPoint, pins: EdgePin[], stepsPerSpan = 10): QuadPoint[] {
  if (!pins.length) return [a, b]
  const out: QuadPoint[] = []
  let seg: QuadPoint[] = [a]
  for (const pin of pins) {
    seg.push(pin.pt)
    if (pin.sharp) {
      const sampled = sampleCatmullRomSegment(seg, stepsPerSpan)
      out.push(...(out.length ? sampled.slice(1) : sampled))
      seg = [pin.pt]
    }
  }
  seg.push(b)
  const tail = sampleCatmullRomSegment(seg, stepsPerSpan)
  out.push(...(out.length ? tail.slice(1) : tail))
  return out
}

function pointToLineDist(p: QuadPoint, a: QuadPoint, b: QuadPoint): number {
  const dx = b[0] - a[0], dy = b[1] - a[1]
  const len = Math.hypot(dx, dy)
  if (len < 1e-6) return Math.hypot(p[0] - a[0], p[1] - a[1])
  return Math.abs(dx * (p[1] - a[1]) - dy * (p[0] - a[0])) / len
}

function simplifyPolyline(pts: QuadPoint[], eps: number): QuadPoint[] {
  if (pts.length <= 2) return pts
  let maxD = 0, idx = 0
  const a = pts[0], b = pts[pts.length - 1]
  for (let i = 1; i < pts.length - 1; i += 1) {
    const d = pointToLineDist(pts[i], a, b)
    if (d > maxD) { maxD = d; idx = i }
  }
  if (maxD <= eps) return [a, b]
  const left = simplifyPolyline(pts.slice(0, idx + 1), eps)
  const right = simplifyPolyline(pts.slice(idx), eps)
  return [...left.slice(0, -1), ...right]
}

/** 内核返回的单边曲线 → 贴边过点锚点（4 点贝塞尔取弯峰，≥5 点折线抽稀至 ≤4 个关键锚点）。 */
function pinsFromCurve(raw: QuadPoint[] | undefined): EdgePin[] {
  if (!Array.isArray(raw) || raw.length <= 2) return []
  const pts = raw.map((p) => [Number(p[0]), Number(p[1])] as QuadPoint)
  if (pts.some((p) => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) return []
  if (pts.length === 3) {
    return pointToLineDist(pts[1], pts[0], pts[2]) < 2.5 ? [] : [{ pt: pts[1], sharp: false }]
  }
  if (pts.length === 4) {
    const [a, c1, c2, b] = pts
    const m1 = cubicAt(a, b, c1, c2, 1 / 3)
    const m2 = cubicAt(a, b, c1, c2, 0.5)
    const m3 = cubicAt(a, b, c1, c2, 2 / 3)
    const maxBow = Math.max(
      pointToLineDist(m1, a, b),
      pointToLineDist(m2, a, b),
      pointToLineDist(m3, a, b),
    )
    if (maxBow < 2.5) return []
    if (maxBow < 12) return [{ pt: m2, sharp: false }]
    return [{ pt: m1, sharp: false }, { pt: m3, sharp: false }]
  }
  // ≥5 点折线：先用 RDP 抽稀，避免边缘堆满十几个密集点；最多保留 4 个关键锚点。
  const chord = Math.hypot(pts[pts.length - 1][0] - pts[0][0], pts[pts.length - 1][1] - pts[0][1])
  let simp = simplifyPolyline(pts, Math.max(4.0, chord * 0.012))
  if (simp.length > 6) {
    simp = simplifyPolyline(pts, Math.max(8.0, chord * 0.025)).slice(0, 6)
    simp[simp.length - 1] = pts[pts.length - 1]
  }
  if (simp.length <= 2) return []
  const pins: EdgePin[] = []
  for (let i = 1; i < simp.length - 1; i += 1) {
    const v1x = simp[i][0] - simp[i - 1][0], v1y = simp[i][1] - simp[i - 1][1]
    const v2x = simp[i + 1][0] - simp[i][0], v2y = simp[i + 1][1] - simp[i][1]
    const n1 = Math.hypot(v1x, v1y), n2 = Math.hypot(v2x, v2y)
    let sharp = false
    if (n1 > 1e-3 && n2 > 1e-3) {
      const cos = clamp((v1x * v2x + v1y * v2y) / (n1 * n2), -1, 1)
      sharp = Math.acos(cos) > (12 * Math.PI) / 180
    }
    pins.push({ pt: simp[i], sharp })
  }
  return pins
}

function pinsFromCurves(raw: DetectCurvesResponse["curves"] | undefined): EdgePins {
  return {
    top: pinsFromCurve(raw?.top),
    right: pinsFromCurve(raw?.right),
    bottom: pinsFromCurve(raw?.bottom),
    left: pinsFromCurve(raw?.left),
  }
}

/** 角点 + 贴边锚点 → 送给内核 `dewarp_curves` / `snap_curves` 的过点轨迹。 */
function curvesOf(q: Quad, pins: EdgePins): ScanCurves {
  const build = (edge: CurveEdge): QuadPoint[] => {
    const [from, to] = EDGE_FROM_TO[edge]
    const a = q[from], b = q[to]
    const list = pins[edge]
    if (!list.length) return [a, b]
    return evalEdgePoints(a, b, list, 8)
  }
  return { top: build("top"), right: build("right"), bottom: build("bottom"), left: build("left") }
}

/** 点到线段的最近点（原图像素）。 */
function projectOnSegment(p: QuadPoint, a: QuadPoint, b: QuadPoint): { d: number; t: number; point: QuadPoint } {
  const vx = b[0] - a[0]
  const vy = b[1] - a[1]
  const len2 = vx * vx + vy * vy
  const t = len2 < 1e-9 ? 0 : clamp(((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len2, 0, 1)
  const point: QuadPoint = [a[0] + vx * t, a[1] + vy * t]
  return { d: Math.hypot(p[0] - point[0], p[1] - point[1]), t, point }
}

const SNAP_REASON_LABEL: Record<string, string> = {
  EDGE_AT_FRAME: "端点贴在画幅边",
  LOW_CONTRAST: "纸边对比不足",
  LOW_COVERAGE: "纸边不连续",
  NOT_SMOOTH: "纸边不光滑",
  TOO_BENT: "弯曲过大",
  OUT_OF_FRAME: "超出画幅",
}

/** 把吸附结果翻成一句人话：哪几条边动了、哪几条原样保留（附原因）。 */
function snapNote(res: SnapCurvesResponse): string {
  const ok: string[] = []
  const bad: string[] = []
  for (const { edge, short } of CURVE_EDGES) {
    const row = res.edges?.[edge]
    if (!row) continue
    if (row.applied) ok.push(`${short} ${Number(row.shift_px ?? 0).toFixed(1)}px`)
    else bad.push(`${short}（${row.reason ? SNAP_REASON_LABEL[row.reason] ?? row.reason : "认不出纸边"}）`)
  }
  if (!ok.length) return `这四条边都没吸附成功，已原样保留：${bad.join("、")}`
  const tail = bad.length ? `；原样保留：${bad.join("、")}` : ""
  return `已吸附 ${ok.join("、")}${tail}`
}

/**
 * 工作台纸张上的四角编辑器。
 * 交互逻辑与旧 CornerEditor 同源：百分比定位、rAF 拖动、松手 commit、方向键微调、Esc 回退。
 */
export function CornerEditor({
  page,
  onChange,
  onCommit,
  onRectify,
  onApplyCurves,
  onDetectCurves,
  onSnapCurves,
  rectifying = false,
  rectifyDisabled = false,
  resultNonce = 0,
  autoSnapNonce = 0,
  resetBorderNonce = 0,
  compare = false,
}: {
  page: ScanPage
  onChange: (quad: Quad) => void
  onCommit: (quad: Quad) => void
  onRectify?: () => void
  /** 曲边/折痕裁切并级联 3D 展平。 */
  onApplyCurves?: (curves: ScanCurves, folds?: FoldLine[]) => void
  /** 自动贴合四边曲面与折角（只读）。 */
  onDetectCurves?: (quad: Quad) => Promise<DetectCurvesResponse | null>
  /** 把边线吸到真实纸边上（只读）。 */
  onSnapCurves?: (curves: ScanCurves, quad?: Quad) => Promise<SnapCurvesResponse | null>
  rectifying?: boolean
  rectifyDisabled?: boolean
  /** 每次「确认校正」自增；用来把画布切到成品视图（拖动四角不触发）。 */
  resultNonce?: number
  /** 右侧「自动贴边」自增触发。 */
  autoSnapNonce?: number
  /** 右侧「重置边框」自增触发。 */
  resetBorderNonce?: number
  /** 按住空格时临时显示原图（松开恢复成品）；画布不渲染手柄。 */
  compare?: boolean
}) {
  const boxRef = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState<number | null>(null)
  const dragRef = useRef<{ grab: QuadPoint; start: Quad; moved: boolean } | null>(null)
  const frameRef = useRef<number | null>(null)
  const pendingRef = useRef<Quad | null>(null)
  const keyTimer = useRef<number | null>(null)
  const committedRef = useRef<Quad | null>(page.quad ? copyQuad(page.quad) : null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const [view, setView] = useState({ zoom: 1, x: 0, y: 0 })
  const viewRef = useRef(view)
  const panRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null)
  viewRef.current = view

  const dims: ImageDims | null = page.imageSize ?? null
  const quad = page.quad
  const [pins, setPins] = useState<EdgePins>(emptyPins)
  const [borderTouched, setBorderTouched] = useState(false)
  const [localCorners, setLocalCorners] = useState<Quad | null>(null)
  const [activePin, setActivePin] = useState<string | null>(null)
  const [detecting, setDetecting] = useState(false)
  const [snapping, setSnapping] = useState(false)
  const [curveNote, setCurveNote] = useState<string | null>(null)
  const pinDrag = useRef<{ edge: CurveEdge; index: number; grab: QuadPoint; moved: boolean } | null>(null)
  const [folds, setFolds] = useState<FoldLine[]>([])
  const foldsRef = useRef<FoldLine[]>([])
  const [foldMode, setFoldMode] = useState(false)
  const [foldDraft, setFoldDraft] = useState<FoldLine | null>(null)
  const foldDrag = useRef<{ start: QuadPoint; end: QuadPoint } | null>(null)
  foldsRef.current = folds
  const curveRun = useRef(0)
  const hasAnyPins = useMemo(() => CURVE_EDGES.some(({ edge }) => pins[edge].length > 0), [pins])
  const curveQuad = useMemo((): Quad | null => {
    if (!dims || !quad) return null
    return clampQuad(quad, dims)
  }, [dims, quad])
  const editQuad = localCorners ?? curveQuad
  // 成品视图优先看增强后的结果；大图走暂存区原文件，回显图只作加载失败兜底。
  const resultRef = useMemo(() => {
    const r = page.rectified
    if (!r) return null
    if (r.enhanced) return { id: r.enhanced.handleId, previewUrl: r.enhanced.previewUrl }
    if (r.dewarped?.applied) return { id: r.dewarped.handleId, previewUrl: r.dewarped.previewUrl }
    return { id: r.handleId, previewUrl: r.previewUrl }
  }, [page.rectified])
  const resultPreview = resultRef?.previewUrl ?? null
  const resultUrl = artifactDownloadUrl(resultRef ?? undefined) ?? resultPreview
  const [mode, setMode] = useState<"edit" | "result">("edit")
  const pendingResult = useRef(false)
  const lastNonce = useRef(resultNonce)

  useEffect(() => {
    if (!page.quad) return
    if (!dragRef.current) {
      committedRef.current = copyQuad(page.quad)
      setLocalCorners(null)
    }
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

  const toggleFoldMode = useCallback(() => {
    setFoldDraft(null)
    foldDrag.current = null
    setFoldMode(!foldMode)
    setCurveNote(foldMode ? null : "沿折痕拖一条线；到右下角点「确认校正」应用")
  }, [foldMode])

  const clearFolds = useCallback(() => {
    foldsRef.current = []
    setFolds([])
    setFoldDraft(null)
    setCurveNote("已清空折痕线")
  }, [])

  const startFoldDraw = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!foldMode || !dims) return
    if (foldsRef.current.length >= 4) {
      setCurveNote("折痕最多 4 条；先双击旧线删除或清空")
      return
    }
    e.preventDefault()
    e.stopPropagation()
    const p = toImage(e.clientX, e.clientY)
    const start: QuadPoint = [clamp(p[0], 0, dims.width - 1), clamp(p[1], 0, dims.height - 1)]
    foldDrag.current = { start, end: start }
    setFoldDraft([start, start])
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const moveFoldDraw = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = foldDrag.current
    if (!drag || !dims) return
    const p = toImage(e.clientX, e.clientY)
    const end: QuadPoint = [clamp(p[0], 0, dims.width - 1), clamp(p[1], 0, dims.height - 1)]
    drag.end = end
    setFoldDraft([drag.start, end])
  }

  const endFoldDraw = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = foldDrag.current
    foldDrag.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    setFoldDraft(null)
    setFoldMode(false)
    if (!drag) return
    const [a, b] = [drag.start, drag.end]
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 8) {
      setCurveNote("折痕线太短：请横跨纸面拖完整一条")
      return
    }
    const next = [...foldsRef.current, [a, b] as FoldLine]
    foldsRef.current = next
    setFolds(next)
    setCurveNote("已加折痕线：点右下角「确认校正」应用")
  }

  const removeFold = (index: number) => {
    const next = foldsRef.current.filter((_, i) => i !== index)
    foldsRef.current = next
    setFolds(next)
    setCurveNote("已删除这条折痕线")
  }

  // ── 边线吸附（只读能力）：拖边/锚点松手时调用 ──────────────────────────────
  const pinsRef = useRef<EdgePins>(emptyPins())
  const cornersRef = useRef<Quad | null>(null)
  pinsRef.current = pins
  cornersRef.current = editQuad
  const runSnapRef = useRef<(() => Promise<void>) | null>(null)

  const runSnap = useCallback(async () => {
    if (!onSnapCurves || !dims) return
    const startQuad = cornersRef.current
    const startPins = pinsRef.current
    if (!startQuad) return
    const run = curveRun.current
    setSnapping(true)
    try {
      const res = await onSnapCurves(curvesOf(startQuad, startPins), startQuad)
      if (curveRun.current !== run) return
      if (!res) {
        setCurveNote("吸附没跑起来：边界保留在你拖到的位置")
        return
      }
      const nextCorners = res.quad_changed ? asQuad(res.corners) : null
      if (nextCorners) {
        const clamped = clampQuad(nextCorners, dims)
        cornersRef.current = clamped
        setLocalCorners(clamped)
      }
      if (res.applied) {
        const nextPins: EdgePins = { ...startPins }
        for (const { edge } of CURVE_EDGES) {
          if (!res.edges?.[edge]?.applied) continue
          const row = res.curves?.[edge]
          if (!Array.isArray(row)) continue
          nextPins[edge] = pinsFromCurve(row)
        }
        pinsRef.current = nextPins
        setPins(nextPins)
      }
      setCurveNote(snapNote(res))
    } catch {
      if (curveRun.current === run) setCurveNote("吸附失败：边界保留在你拖到的位置")
    } finally {
      if (curveRun.current === run) setSnapping(false)
    }
  }, [dims, onSnapCurves])
  runSnapRef.current = runSnap

  const start = (index: number) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!editQuad || !dims) return
    e.preventDefault()
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    setActive(index)
    dragRef.current = { grab: [0, 0], start: copyQuad(editQuad), moved: false }
  }

  const move = (index: number) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || !dims) return
    const point = toImage(e.clientX, e.clientY)
    const work = copyQuad(drag.start)
    work[index] = point
    drag.moved = true
    const next = clampQuad(work, dims)
    if (hasAnyPins) setLocalCorners(next)
    else push(next)
  }

  const end = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    dragRef.current = null
    setActive(null)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    if (!drag?.moved || !dims) return
    if (hasAnyPins) {
      void runSnapRef.current?.()
      return
    }
    if (!pendingRef.current) return
    const final = clampQuad(pendingRef.current, dims)
    committedRef.current = copyQuad(final)
    onCommit(final)
  }

  const nudge = (index: number) => (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!editQuad || !dims) return
    const step = e.shiftKey ? 10 : 1
    let dx = 0
    let dy = 0
    if (e.key === "ArrowLeft") dx = -step
    else if (e.key === "ArrowRight") dx = step
    else if (e.key === "ArrowUp") dy = -step
    else if (e.key === "ArrowDown") dy = step
    else if (e.key === "Escape") {
      e.preventDefault()
      setLocalCorners(null)
      if (committedRef.current) {
        onChange(copyQuad(committedRef.current))
        onCommit(copyQuad(committedRef.current))
      }
      return
    } else return
    e.preventDefault()
    const work = copyQuad(editQuad)
    work[index] = [work[index][0] + dx, work[index][1] + dy]
    const next = clampQuad(work, dims)
    if (hasAnyPins) {
      setLocalCorners(next)
      return
    }
    onChange(next)
    if (keyTimer.current) window.clearTimeout(keyTimer.current)
    keyTimer.current = window.setTimeout(() => {
      committedRef.current = copyQuad(next)
      onCommit(next)
    }, 400)
  }

  // ── 自动贴边（从右侧「校正」面板触发）─────────────────────────────────────
  const runAutoDetect = useCallback(() => {
    const targetQuad = cornersRef.current ?? curveQuad
    if (!targetQuad || !onDetectCurves) return
    const run = curveRun.current + 1
    curveRun.current = run
    setMode("edit")
    setCurveNote(null)
    setDetecting(true)
    void onDetectCurves(targetQuad)
      .then((res) => {
        if (curveRun.current !== run) return
        if (!res) {
          setCurveNote("自动贴边未成功，可直接拖动边线或角点调整")
          return
        }
        const nextCorners = (res.quad_changed ? asQuad(res.quad) : null) ?? targetQuad
        const clamped = dims ? clampQuad(nextCorners, dims) : nextCorners
        cornersRef.current = clamped
        setLocalCorners(clamped)
        onChange(clamped)
        const nextPins = pinsFromCurves(res.curves)
        pinsRef.current = nextPins
        setPins(nextPins)
        setBorderTouched(true)
        setCurveNote(res.detected_edges === 4
          ? "已自动贴合四条纸边：可直接拖动边线微调"
          : `已贴合 ${res.detected_edges} / 4 条边，其余可直接拽线贴边`)
      })
      .catch(() => {
        if (curveRun.current === run) setCurveNote("自动贴边失败，可直接拖动边线或角点调整")
      })
      .finally(() => {
        if (curveRun.current === run) setDetecting(false)
      })
  }, [curveQuad, dims, onChange, onDetectCurves])

  const lastAutoSnap = useRef(autoSnapNonce)
  useEffect(() => {
    if (autoSnapNonce <= lastAutoSnap.current) return
    lastAutoSnap.current = autoSnapNonce
    runAutoDetect()
  }, [autoSnapNonce, runAutoDetect])

  const lastResetBorder = useRef(resetBorderNonce)
  useEffect(() => {
    if (resetBorderNonce <= lastResetBorder.current) return
    lastResetBorder.current = resetBorderNonce
    curveRun.current += 1
    pinDrag.current = null
    setDetecting(false)
    setSnapping(false)
    setCurveNote(null)
    pinsRef.current = emptyPins()
    setPins(emptyPins())
    setBorderTouched(false)
    setLocalCorners(null)
    setActivePin(null)
    setFoldMode(false)
    setFoldDraft(null)
    foldDrag.current = null
    foldsRef.current = []
    setFolds([])
  }, [resetBorderNonce])

  const confirmBorder = useCallback(() => {
    if ((hasAnyPins || borderTouched || folds.length > 0) && onApplyCurves && editQuad) {
      onApplyCurves(curvesOf(editQuad, pins), folds.length ? folds : undefined)
      return
    }
    onRectify?.()
  }, [borderTouched, editQuad, folds, hasAnyPins, onApplyCurves, onRectify, pins])

  const startPin = (edge: CurveEdge, index: number) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!dims) return
    e.preventDefault()
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    pinDrag.current = { edge, index, grab: toImage(e.clientX, e.clientY), moved: false }
    setActivePin(`${edge}:${index}`)
  }

  const movePin = (edge: CurveEdge, index: number) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = pinDrag.current
    if (!drag || drag.edge !== edge || drag.index !== index || !dims) return
    const point = toImage(e.clientX, e.clientY)
    if (Math.hypot(point[0] - drag.grab[0], point[1] - drag.grab[1]) > 1.5) drag.moved = true
    if (!drag.moved) return
    const clamped: QuadPoint = [
      clamp(point[0], 0, dims.width - 1),
      clamp(point[1], 0, dims.height - 1),
    ]
    const cur = pinsRef.current
    if (!cur) return
    const nextList = cur[edge].map((item, i) => (i === index ? { ...item, pt: clamped } : item))
    const next = { ...cur, [edge]: nextList }
    pinsRef.current = next
    setPins(next)
  }

  const endPin = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = pinDrag.current
    pinDrag.current = null
    setActivePin(null)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    if (!drag) return
    if (!drag.moved) {
      // 单击锚点（未拖动）→ 切换平滑弧点 ● ↔ 折角点 ◆
      const cur = pinsRef.current
      if (!cur) return
      const nextList = cur[drag.edge].map((item, i) => (i === drag.index ? { ...item, sharp: !item.sharp } : item))
      const next = { ...cur, [drag.edge]: nextList }
      pinsRef.current = next
      setPins(next)
      const isSharp = nextList[drag.index]?.sharp
      setCurveNote(isSharp ? "已切为折角锚点：保留折痕拐角" : "已切为平滑弧点：自动贴合弧边")
      return
    }
    void runSnap()
  }

  /** 直接按住某条边线拖拽：在指针落点即时插入锚点并跟手拖动。 */
  const startEdgeDrag = (edge: CurveEdge) => (e: ReactPointerEvent<SVGPathElement>) => {
    if (!editQuad || !dims) return
    e.preventDefault()
    e.stopPropagation()
    const p = toImage(e.clientX, e.clientY)
    const spec = CURVE_EDGES.find((c) => c.edge === edge)!
    const anchors = [editQuad[spec.from], ...pinsRef.current[edge].map((item) => item.pt), editQuad[spec.to]]
    let insertAt = 0
    let bestD = Infinity
    for (let segIdx = 0; segIdx < anchors.length - 1; segIdx += 1) {
      const segPts = evalEdgePoints(anchors[segIdx], anchors[segIdx + 1], [], 2)
      for (let j = 0; j < segPts.length - 1; j += 1) {
        const proj = projectOnSegment(p, segPts[j], segPts[j + 1])
        if (proj.d < bestD) { bestD = proj.d; insertAt = segIdx }
      }
    }
    const clamped: QuadPoint = [clamp(p[0], 0, dims.width - 1), clamp(p[1], 0, dims.height - 1)]
    const nextList = [...pinsRef.current[edge]]
    nextList.splice(insertAt, 0, { pt: clamped, sharp: false })
    const next = { ...pinsRef.current, [edge]: nextList }
    pinsRef.current = next
    setPins(next)
    e.currentTarget.setPointerCapture(e.pointerId)
    pinDrag.current = { edge, index: insertAt, grab: clamped, moved: true }
    setActivePin(`${edge}:${insertAt}`)
  }

  const moveEdgeDrag = (edge: CurveEdge) => (e: ReactPointerEvent<SVGPathElement>) => {
    const drag = pinDrag.current
    if (!drag || drag.edge !== edge || !dims) return
    const point = toImage(e.clientX, e.clientY)
    const clamped: QuadPoint = [clamp(point[0], 0, dims.width - 1), clamp(point[1], 0, dims.height - 1)]
    const nextList = pinsRef.current[edge].map((item, i) => (i === drag.index ? { ...item, pt: clamped } : item))
    const next = { ...pinsRef.current, [edge]: nextList }
    pinsRef.current = next
    setPins(next)
  }

  const endEdgeDrag = (e: ReactPointerEvent<SVGPathElement>) => {
    const drag = pinDrag.current
    pinDrag.current = null
    setActivePin(null)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    if (drag?.moved) void runSnap()
  }
  const addPinNearEdge = useCallback((clientX: number, clientY: number) => {
    if (!pinsRef.current || !editQuad || !dims) return
    const p = toImage(clientX, clientY)
    const far = Math.max(24, 0.045 * Math.min(dims.width, dims.height))
    let best: { edge: CurveEdge; insertAt: number; point: QuadPoint; d: number } | null = null
    for (const { edge, from, to } of CURVE_EDGES) {
      const a = editQuad[from], b = editQuad[to]
      const list = pinsRef.current[edge]
      const anchors = [a, ...list.map((item) => item.pt), b]
      // 按控制锚点区间定位插入序，确保新锚点落在相邻两锚点之间。
      for (let segIdx = 0; segIdx < anchors.length - 1; segIdx += 1) {
        const segPts = evalEdgePoints(anchors[segIdx], anchors[segIdx + 1], [], 2)
        for (let j = 0; j < segPts.length - 1; j += 1) {
          const proj = projectOnSegment(p, segPts[j], segPts[j + 1])
          if ((segIdx === 0 && proj.t <= 0.03) || (segIdx === anchors.length - 2 && proj.t >= 0.97)) continue
          if (!best || proj.d < best.d) best = { edge, insertAt: segIdx, point: proj.point, d: proj.d }
        }
      }
    }
    if (!best || best.d > far) return
    const cur = pinsRef.current
    const nextList = [...cur[best.edge]]
    nextList.splice(best.insertAt, 0, { pt: best.point, sharp: false })
    const next = { ...cur, [best.edge]: nextList }
    pinsRef.current = next
    setPins(next)
    const label = CURVE_EDGES.find((c) => c.edge === best.edge)?.short ?? ""
    setCurveNote(`${label}已加锚点：拖动贴边，单击可切换平滑弧/折角，双击删除`)
  }, [dims, editQuad, toImage])

  const removePin = (edge: CurveEdge, index: number) => {
    const cur = pinsRef.current
    if (!cur) return
    const next = { ...cur, [edge]: cur[edge].filter((_, i) => i !== index) }
    pinsRef.current = next
    setPins(next)
    setCurveNote("已删除该锚点")
  }

  /** 闭合轮廓 + 每条边独立路径（百分比坐标，viewBox 0~100）。 */
  const { curvedOutline, edgePaths } = useMemo(() => {
    if (!editQuad || !dims) return { curvedOutline: null, edgePaths: null }
    const pct = ([x, y]: QuadPoint): [number, number] => [
      clamp((x / dims.width) * 100, 0, 100),
      clamp((y / dims.height) * 100, 0, 100),
    ]
    const [sx, sy] = pct(editQuad[CURVE_EDGES[0].from])
    const allParts = [`M${sx.toFixed(2)} ${sy.toFixed(2)}`]
    const perEdge = {} as Record<CurveEdge, string>
    for (const { edge, from, to } of CURVE_EDGES) {
      const sampled = evalEdgePoints(editQuad[from], editQuad[to], pins[edge], 10)
      const [fx, fy] = pct(sampled[0])
      const ep = [`M${fx.toFixed(2)} ${fy.toFixed(2)}`]
      for (let i = 1; i < sampled.length; i += 1) {
        const q = pct(sampled[i])
        const cmd = `L${q[0].toFixed(2)} ${q[1].toFixed(2)}`
        allParts.push(cmd)
        ep.push(cmd)
      }
      perEdge[edge] = ep.join(" ")
    }
    allParts.push("Z")
    return { curvedOutline: allParts.join(" "), edgePaths: perEdge }
  }, [dims, editQuad, pins])

  // 换页时：已有成品就先看结果，没有就回到原图；并清掉上一页遗留的状态。
  useEffect(() => {
    setMode(page.rectified ? "result" : "edit")
    pendingResult.current = false
    setView({ zoom: 1, x: 0, y: 0 })
    curveRun.current += 1
    pinDrag.current = null
    setDetecting(false)
    setSnapping(false)
    setCurveNote(null)
    pinsRef.current = emptyPins()
    setPins(emptyPins())
    setBorderTouched(false)
    setLocalCorners(null)
    setActivePin(null)
    const savedFolds = page.rectified?.dewarped?.folds ?? []
    foldsRef.current = savedFolds
    setFolds(savedFolds)
    setFoldMode(false)
    setFoldDraft(null)
    foldDrag.current = null
  }, [page.uid])

  useEffect(() => {
    if (resultNonce <= lastNonce.current) return
    lastNonce.current = resultNonce
    pendingResult.current = true
  }, [resultNonce])

  // 等这一次校正真正出片再切到结果；拖动四角松手触发的 commit 不会带 nonce，不抢视图。
  useEffect(() => {
    if (!pendingResult.current) return
    if (page.status === "failed") {
      pendingResult.current = false
      return
    }
    if (!resultUrl || page.status === "rectifying") return
    pendingResult.current = false
    setMode("result")
    setView({ zoom: 1, x: 0, y: 0 })
  }, [page.status, resultUrl])

  const fitView = useCallback(() => setView({ zoom: 1, x: 0, y: 0 }), [])

  const showOriginal = useCallback(() => {
    setMode("edit")
    setView({ zoom: 1, x: 0, y: 0 })
  }, [])

  const showResult = useCallback(() => {
    setMode("result")
    setView({ zoom: 1, x: 0, y: 0 })
  }, [])

  const zoomBy = useCallback((factor: number, clientX?: number, clientY?: number) => {
    const current = viewRef.current
    const next = clamp(current.zoom * factor, 1, 4)
    if (next === current.zoom) return
    if (next === 1) {
      setView({ zoom: 1, x: 0, y: 0 })
      return
    }
    const rect = viewportRef.current?.getBoundingClientRect()
    if (!rect || clientX === undefined || clientY === undefined) {
      setView({ zoom: next, x: current.x, y: current.y })
      return
    }
    const dx = clientX - (rect.left + rect.width / 2)
    const dy = clientY - (rect.top + rect.height / 2)
    const ratio = next / current.zoom
    setView({
      zoom: next,
      x: dx - ratio * (dx - current.x),
      y: dy - ratio * (dy - current.y),
    })
  }, [])

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      zoomBy(Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY)
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [zoomBy, dims])

  const startPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || viewRef.current.zoom <= 1) return
    if ((e.target as HTMLElement).closest(".ab-crop-handle")) return
    e.currentTarget.setPointerCapture(e.pointerId)
    panRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      originX: viewRef.current.x,
      originY: viewRef.current.y,
    }
  }

  const movePan = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current
    if (!pan) return
    setView((current) => ({
      ...current,
      x: pan.originX + e.clientX - pan.startX,
      y: pan.originY + e.clientY - pan.startY,
    }))
  }

  const endPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    panRef.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
  }

  // 结果视图用的是成品尺寸；原图视图仍按原始照片比例。
  // 按住空格对比时强制走原图，且不渲染四角手柄。
  const showingResult = mode === "result" && !!resultUrl && !compare
  useEffect(() => {
    if (!showingResult) return
    setFoldMode(false)
    setFoldDraft(null)
    foldDrag.current = null
  }, [showingResult])
  const [fitScale, setFitScale] = useState(1)
  // 标签显示真实显示比例：纸页在视口里被缩到多少，而不是把「适应」谎报成 100%。
  useLayoutEffect(() => {
    const el = boxRef.current
    if (!el) return
    const measure = () => {
      const natural = (showingResult && page.rectified ? page.rectified.width : dims?.width) ?? 0
      const shown = el.getBoundingClientRect().width
      if (natural <= 0 || shown <= 0) return
      setFitScale(shown / viewRef.current.zoom / natural)
    }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [showingResult, page.rectified?.width, dims?.width])

  if (!dims) {
    const failed = page.status === "failed"
    return (
      <div className="stage ab-edit-stage">
        <div className="ab-edit-loading">
          <Icon name={failed ? "i-info" : "i-scan"} />
          <b>{failed ? "这一页没能读出来" : "正在读这张照片…"}</b>
          <span>{failed ? (page.error ? humanizeKernelFailure(page.error) : "重新找边或换一张照片。") : "读完后会显示四角。"}</span>
        </div>
      </div>
    )
  }

  const canvasDims: ImageDims = showingResult && page.rectified
    ? { width: page.rectified.width, height: page.rectified.height }
    : dims

  return (
    <div className="stage ab-edit-stage">
      <div
        ref={viewportRef}
        className={`ab-edit-viewport${view.zoom > 1 ? " is-zoomed" : ""}`}
        title="滚轮缩放；拖动空白处平移；双击适应"
        onPointerDown={startPan}
        onPointerMove={movePan}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onDoubleClick={fitView}
      >
      <div
        ref={boxRef}
        className={`paper ab-edit-paper${showingResult ? " is-result" : ""}`}
        style={{
          aspectRatio: `${canvasDims.width} / ${canvasDims.height}`,
          "--scan-ratio": String(canvasDims.width / canvasDims.height),
          transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`,
        } as CSSProperties}
        onDoubleClick={!showingResult
          ? (e) => {
            e.preventDefault()
            e.stopPropagation()
            addPinNearEdge(e.clientX, e.clientY)
          }
          : undefined}
      >
        {showingResult && resultUrl ? (
          <img
            className="ab-edit-image is-result"
            src={resultUrl}
            alt={`${page.filename} 校正结果`}
            draggable={false}
            onError={(e) => {
              // 暂存区文件可能已过期，退回 256px 回显图，至少先看见结果。
              if (resultPreview && e.currentTarget.src !== resultPreview) e.currentTarget.src = resultPreview
            }}
          />
        ) : page.localUrl ? (
          <img className="ab-edit-image" src={page.localUrl} alt={`${page.filename} 原图`} draggable={false} />
        ) : null}
        {!showingResult && !compare && editQuad && curvedOutline && edgePaths ? (
          <>
            <svg className="crop-dim" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              <path fill="rgba(17,70,64,.19)" fillRule="evenodd" d={`M0 0H100V100H0Z ${curvedOutline}`} />
            </svg>
            <svg className="ab-curve-line" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              <path d={curvedOutline} />
              {CURVE_EDGES.map(({ edge }) => (
                <path
                  key={edge}
                  className="ab-edge-hit"
                  d={edgePaths[edge]}
                  onPointerDown={startEdgeDrag(edge)}
                  onPointerMove={moveEdgeDrag(edge)}
                  onPointerUp={endEdgeDrag}
                  onPointerCancel={endEdgeDrag}
                />
              ))}
            </svg>
            <svg className="ab-fold-line" viewBox="0 0 100 100" preserveAspectRatio="none">
              {folds.map(([a, b], index) => {
                const d = `M${(a[0] / dims.width) * 100} ${(a[1] / dims.height) * 100}`
                  + `L${(b[0] / dims.width) * 100} ${(b[1] / dims.height) * 100}`
                return (
                  <g key={`fold:${index}`}>
                    <path
                      className="ab-fold-hit"
                      d={d}
                      onDoubleClick={(e) => { e.preventDefault(); e.stopPropagation(); removeFold(index) }}
                    >
                      <title>双击删除这条折痕线</title>
                    </path>
                    <path className="ab-fold-path" d={d} />
                    <text className="ab-fold-label" x={(a[0] / dims.width) * 100} y={(a[1] / dims.height) * 100}>
                      {index + 1}
                    </text>
                  </g>
                )
              })}
              {foldDraft ? (
                <path
                  className="ab-fold-path is-draft"
                  d={`M${(foldDraft[0][0] / dims.width) * 100} ${(foldDraft[0][1] / dims.height) * 100}`
                    + `L${(foldDraft[1][0] / dims.width) * 100} ${(foldDraft[1][1] / dims.height) * 100}`}
                />
              ) : null}
            </svg>
            {CORNERS.map((corner, index) => {
              const [x, y] = editQuad[index]
              return (
                <button
                  key={corner}
                  type="button"
                  className={`handle ab-crop-handle ${corner}${active === index ? " is-active" : ""}`}
                  style={{ left: `${(x / dims.width) * 100}%`, top: `${(y / dims.height) * 100}%` }}
                  aria-label={`${CORNER_LABELS[index]}角点手柄`}
                  title={`${CORNER_LABELS[index]}角点 · 拖动调整`}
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
            {CURVE_EDGES.flatMap(({ edge, label, from, to }) => {
              if (pins[edge].length === 0) {
                const mid: QuadPoint = [
                  (editQuad[from][0] + editQuad[to][0]) * 0.5,
                  (editQuad[from][1] + editQuad[to][1]) * 0.5,
                ]
                return [(
                  <button
                    key={`${edge}:mid`}
                    type="button"
                    className={`handle ab-crop-handle is-bend${activePin === `${edge}:0` ? " is-active" : ""}`}
                    style={{ left: `${(mid[0] / dims.width) * 100}%`, top: `${(mid[1] / dims.height) * 100}%`, opacity: 0.72 }}
                    aria-label={`${label}中点`}
                    title={`${label}中点 · 拖动拉出弧线或折角`}
                    onPointerDown={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      const next = { ...pinsRef.current, [edge]: [{ pt: mid, sharp: false }] }
                      pinsRef.current = next
                      setPins(next)
                      setBorderTouched(true)
                      e.currentTarget.setPointerCapture(e.pointerId)
                      pinDrag.current = { edge, index: 0, grab: toImage(e.clientX, e.clientY), moved: false }
                      setActivePin(`${edge}:0`)
                    }}
                    onPointerMove={movePin(edge, 0)}
                    onPointerUp={endPin}
                    onPointerCancel={endPin}
                  />
                )]
              }
              return pins[edge].map((pin, i) => (
                <button
                  key={`${edge}:${i}`}
                  type="button"
                  className={`handle ab-crop-handle is-bend${pin.sharp ? " is-sharp" : ""}${activePin === `${edge}:${i}` ? " is-active" : ""}`}
                  style={{ left: `${(pin.pt[0] / dims.width) * 100}%`, top: `${(pin.pt[1] / dims.height) * 100}%` }}
                  aria-label={`${label}${pin.sharp ? "折角" : "弧边"}锚点${i + 1}`}
                  title={`${label}${pin.sharp ? "折角" : "弧边"}锚点 · 拖动贴边，单击切换弧/折，双击删除`}
                  onPointerDown={startPin(edge, i)}
                  onPointerMove={movePin(edge, i)}
                  onPointerUp={endPin}
                  onPointerCancel={endPin}
                  onDoubleClick={(e) => { e.preventDefault(); e.stopPropagation(); removePin(edge, i) }}
                  onFocus={() => setActivePin(`${edge}:${i}`)}
                  onBlur={() => setActivePin(null)}
                />
              ))
            })}
            {foldMode ? (
              <div
                className="ab-fold-draw"
                title="按住拖一条折痕线"
                onPointerDown={startFoldDraw}
                onPointerMove={moveFoldDraw}
                onPointerUp={endFoldDraw}
                onPointerCancel={endFoldDraw}
              />
            ) : null}
          </>
        ) : null}
      </div>
      </div>

      {!showingResult && !compare && editQuad ? (
        <div className="ab-fold-tools" role="group" aria-label="折痕线">
          <button
            type="button"
            className={foldMode ? "is-on" : ""}
            aria-pressed={foldMode}
            title="在纸面上拖一条折痕线；折痕附近会按分片展开"
            onClick={toggleFoldMode}
          >
            折痕
          </button>
          {folds.length > 0 ? (
            <button type="button" onClick={clearFolds} title="清空所有折痕线">
              清折痕 {folds.length}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="ab-edit-zoom" role="group" aria-label="画布缩放">
        {resultUrl ? (
          <div className="ab-view-seg" role="group" aria-label="原图与校正结果">
            <button type="button" className={mode === "edit" ? "is-on" : ""} aria-pressed={mode === "edit"} onClick={showOriginal}>原图</button>
            <button type="button" className={mode === "result" ? "is-on" : ""} aria-pressed={mode === "result"} onClick={showResult}>结果</button>
          </div>
        ) : null}
        <button type="button" aria-label="缩小画布" onClick={() => zoomBy(1 / 1.25)}>−</button>
        <b title="当前显示比例">
          {view.zoom === 1 ? `适应 ${Math.round(fitScale * 100)}%` : `${Math.round(fitScale * view.zoom * 100)}%`}
        </b>
        <button type="button" aria-label="放大画布" onClick={() => zoomBy(1.25)}>+</button>
        <button type="button" className="is-quiet" onClick={fitView} disabled={view.zoom === 1}>适应</button>
        {onRectify ? (
          showingResult ? (
            <Button variant="secondary" size="sm" onClick={showOriginal}>调整边框</Button>
          ) : (
            <Button variant="primary" size="sm" onClick={confirmBorder} disabled={rectifying || rectifyDisabled || snapping || detecting}>
              {rectifying ? "校正中…" : "确认校正"}
            </Button>
          )
        ) : null}
      </div>

      {!showingResult && (detecting || snapping || curveNote) ? (
        <span className="ab-curve-hint" role="status">
          {detecting ? "正在自动贴边…" : snapping ? "正在吸附纸边…" : curveNote}
        </span>
      ) : null}

      {showingResult ? (
        <span className={`ab-result-badge${page.needsReview ? " is-warn" : ""}`} role="status">
          <Icon name={rectifying ? "i-scan" : "i-check"} />
          <span>
            {rectifying
              ? "正在按新四角校正…"
              : page.rectified?.raw
                ? `原图 · ${page.needsReview ? "待确认" : "可导出"}`
                : `已校正${page.rectified?.enhanced ? " · 已增强" : ""} · ${page.needsReview ? "待确认" : "可导出"}`}
          </span>
          {canvasDims ? <em>输出 {canvasDims.width} × {canvasDims.height}</em> : null}
        </span>
      ) : null}
    </div>
  )
}
