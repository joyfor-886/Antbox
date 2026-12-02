import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react"

import { Icon } from "./sprite"
import { Button } from "./Button"
import { useContextMenu } from "./ContextMenu"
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
  type SnapRanges,
} from "@/lib/imagefix/contract"
import type { ScanPage } from "@/lib/imagefix/use-imagefix-workspace"
import { commitEditHistory, createEditHistory, redoEditHistory, resetEditHistory, sameJson, undoEditHistory, type EditHistory } from "@/lib/edit-history"
import { humanizeKernelFailure } from "@/lib/imagefix/use-imagefix-workspace"

const CORNERS = ["tl", "tr", "br", "bl"] as const
/** 画布缩放区间：1 = 适应画幅，低于 1 可以整体缩小看留白。 */
const ZOOM_MIN = 0.2
const ZOOM_MAX = 6
const CURVE_EDGES: ReadonlyArray<{ edge: CurveEdge; label: string; short: string; from: number; to: number }> = [
  { edge: "top", label: "上边", short: "上边", from: 0, to: 1 },
  { edge: "right", label: "右边", short: "右边", from: 1, to: 2 },
  { edge: "bottom", label: "下边", short: "下边", from: 2, to: 3 },
  { edge: "left", label: "左边", short: "左边", from: 3, to: 0 },
]

/** 贴边过点锚点：100% 落在纸边上；sharp=false 走平滑向心样条，sharp=true 保留折角。 */
type EdgePin = {
  pt: QuadPoint
  sharp: boolean
  /** 自动吸附出的采样点（几何点，不是用户插入的锚点）。 */
  auto?: boolean
  /** 从自动轨迹里选出来的可拖手柄：几何仍是密轨迹，手柄只负责塑形。 */
  handle?: boolean
}
type EdgePins = Record<CurveEdge, EdgePin[]>

/** 边框编辑的一步：四角 + 四条边的锚点 + 折痕线；`result` 只用于「确认校正」这一步。 */
type BorderSnapshot = { quad: Quad; pins: EdgePins; folds: FoldLine[]; result?: boolean }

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

/**
 * 从一条边（含两个角点）里挑出可拖手柄：曲率大的地方优先，间距不小于 `minFrac`。
 *
 * 这是「几何密、交互疏」的关键：17 点轨迹照旧参与出图，但界面上只给 4~6 个把手。
 * `tol` 是收手的偏差阈值（像素）：剩余轨迹离「手柄连线」已在 1.5px 内就不再加密，
 * 否则会退化回 17 个点全可拖。
 */
export function pickHandleIndices(poly: QuadPoint[], minFrac = 0.18, tol = 1.5): number[] {
  if (poly.length <= 4) return []
  const arc = [0]
  for (let i = 1; i < poly.length; i += 1) {
    arc.push(arc[i - 1] + Math.hypot(poly[i][0] - poly[i - 1][0], poly[i][1] - poly[i - 1][1]))
  }
  const total = arc[arc.length - 1]
  if (!(total > 0)) return []
  const picked = [0, poly.length - 1]
  while (true) {
    let best = -1
    let bestD = 0
    for (let i = 1; i < poly.length - 1; i += 1) {
      if (picked.includes(i)) continue
      if (picked.some((j) => Math.abs(arc[j] - arc[i]) < minFrac * total)) continue
      let d = Infinity
      for (let s = 0; s < picked.length - 1; s += 1) {
        if (i < picked[s] || i > picked[s + 1]) continue
        d = Math.min(d, pointToLineDist(poly[i], poly[picked[s]], poly[picked[s + 1]]))
      }
      if (d > bestD) { bestD = d; best = i }
    }
    if (best < 0 || bestD <= tol) break
    picked.push(best)
    picked.sort((a, b) => a - b)
  }
  return picked.filter((i) => i > 0 && i < poly.length - 1)
}

/** 一条边（角点 + 采样点 + 角点）的累计弧长；下标 0 和末位是角点。 */
export function edgeArc(pins: EdgePin[], from: QuadPoint, to: QuadPoint): number[] {
  const pts: QuadPoint[] = [from, ...pins.map((pin) => pin.pt), to]
  const arc = [0]
  for (let i = 1; i < pts.length; i += 1) {
    arc.push(arc[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
  }
  return arc
}

/**
 * 拖一个手柄 = 带动邻域一起走（余弦钟形权重），角点不动。
 *
 * 只在手柄附近 ±`radiusFrac` 边长内形变：一次拖动把一段弧整体推顺，
 * 而不是只挪一个点拉出尖刺。`arc` 与 `base` 的对应关系是 pin i ↔ arc[i+1]。
 */
export function deformPins(
  base: EdgePin[],
  arc: number[],
  anchorIndex: number,
  delta: QuadPoint,
  radiusFrac = 0.24,
): EdgePin[] {
  const total = arc[arc.length - 1] ?? 0
  if (!(total > 0) || anchorIndex < 0 || anchorIndex >= base.length) return base
  const radius = Math.max(8, radiusFrac * total)
  const anchorArc = arc[anchorIndex + 1]
  return base.map((pin, i) => {
    const d = Math.abs(arc[i + 1] - anchorArc)
    if (d >= radius) return { ...pin }
    const w = 0.5 * (1 + Math.cos((Math.PI * d) / radius))
    return { ...pin, pt: [pin.pt[0] + delta[0] * w, pin.pt[1] + delta[1] * w] as QuadPoint }
  })
}

/** 内核返回的单边曲线 → 锚点；≥5 点的自动吸附轨迹逐点保留，不再二次抽稀。 */
export function pinsFromCurve(raw: QuadPoint[] | undefined): EdgePin[] {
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
  // 自动吸附的折线逐点保留：sharp=true 让采样按直线段过点，显示与应用都不再被平滑回去。
  // 其中曲率大的少数几个点标成 handle：几何不动，只是把它们当塑形把手。
  const handles = pickHandleIndices(pts)
  return pts.slice(1, -1).map((pt, i) => ({
    pt,
    sharp: true,
    auto: true,
    handle: handles.includes(i + 1),
  }))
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
export function curvesOf(q: Quad, pins: EdgePins): ScanCurves {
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

/** 局部重吸只报请求过的边段：吸上了、挪了多少；没吸上就如实说，不拿整边结果充数。 */
function localSnapNote(res: SnapCurvesResponse, ranges: SnapRanges): string {
  const ok: string[] = []
  const bad: string[] = []
  for (const { edge, short } of CURVE_EDGES) {
    if (!ranges[edge]) continue
    const row = res.edges?.[edge]
    if (row?.applied) ok.push(`${short} ${Number(row.shift_px ?? 0).toFixed(1)}px`)
    else bad.push(short)
  }
  if (!ok.length) return `这一段没认出来（${bad.join("、")}）：保留你手调的形状`
  const tail = bad.length ? `；${bad.join("、")}这一段没认出来` : ""
  return `已重吸 ${ok.join("、")}，只改了这一段${tail}`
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
  undoSuspended = false,
  onEditApplied,
  onConfirmed,
  onCanvasStatus,
  canvasFocus = false,
  onToggleCanvasFocus,
}: {
  page: ScanPage
  onChange: (quad: Quad) => void
  onCommit: (quad: Quad) => void
  onRectify?: () => void
  /** 曲边/折痕裁切并级联 3D 展平。 */
  onApplyCurves?: (curves: ScanCurves, folds?: FoldLine[]) => void
  /** 自动贴合四边曲面与折角（只读）。 */
  onDetectCurves?: (quad: Quad) => Promise<DetectCurvesResponse | null>
  /** 把边线吸到真实纸边上（只读）。`ranges` = 只重吸这些边段。 */
  onSnapCurves?: (curves: ScanCurves, quad?: Quad, ranges?: SnapRanges) => Promise<SnapCurvesResponse | null>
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
  /** 页面级撤销（如刚移除一页）优先时，边框历史先让位，避免一次按键撤两处。 */
  undoSuspended?: boolean
  /** 新编辑开始时通知页面层：更早的移除页撤销栈先作废，保证撤销按时间倒序。 */
  onEditApplied?: () => void
  /** 「确认校正」的成品真正落地后通知页面层：这一页的审核也一并完成。 */
  onConfirmed?: () => void
  /** 把画布内的检测/吸附/操作提示交给页面层，放到画布外显示。 */
  onCanvasStatus?: (status: string | null) => void
  /** 画板最大化状态；只影响画布外壳，不改变校正逻辑。 */
  canvasFocus?: boolean
  onToggleCanvasFocus?: () => void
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
  const contextMenu = useContextMenu()

  const dims: ImageDims | null = page.imageSize ?? null
  const quad = page.quad
  const [pins, setPins] = useState<EdgePins>(emptyPins)
  const [borderTouched, setBorderTouched] = useState(false)
  const [localCorners, setLocalCorners] = useState<Quad | null>(null)
  const [activePin, setActivePin] = useState<string | null>(null)
  /** 选中的自动手柄：用于「吸这段」只重吸它附近的区间。 */
  const [selectedPin, setSelectedPin] = useState<{ edge: CurveEdge; index: number } | null>(null)
  const [detecting, setDetecting] = useState(false)
  const [snapping, setSnapping] = useState(false)
  const [curveNote, setCurveNote] = useState<string | null>(null)
  const pinDrag = useRef<{
    edge: CurveEdge
    index: number
    grab: QuadPoint
    moved: boolean
    /** 拖动开始时的边快照：弹性形变每次都从快照算，避免误差累积。 */
    base: EdgePin[]
    arc: number[]
  } | null>(null)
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
  const [mode, setModeState] = useState<"edit" | "result">("edit")
  /** 同步真源：applyBorderSnapshot 后 effect 可能早于 mode state 读旧值。 */
  const modeRef = useRef<"edit" | "result">("edit")
  const setMode = useCallback((next: "edit" | "result") => {
    modeRef.current = next
    setModeState(next)
  }, [])
  const pendingResult = useRef(false)
  const confirmPending = useRef(false)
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
  /** 边框历史：拖动中连发几十帧，按 300ms 合并成一步；只记几何，不记只读的吸附请求。 */
  const borderHistoryRef = useRef<EditHistory<BorderSnapshot>>(createEditHistory<BorderSnapshot>(null, 30))
  const borderBurstRef = useRef<BorderSnapshot | null>(null)
  const borderBurstTimerRef = useRef<number | null>(null)
  const borderReplayRef = useRef(false)


  const runSnap = useCallback(async (ranges?: SnapRanges) => {
    if (!onSnapCurves || !dims) return
    const startQuad = cornersRef.current
    const startPins = pinsRef.current
    if (!startQuad) return
    const run = curveRun.current
    setSnapping(true)
    try {
      const res = await onSnapCurves(curvesOf(startQuad, startPins), startQuad, ranges)
      if (curveRun.current !== run) return
      if (!res) {
        setCurveNote("吸附没跑起来：边界保留在你拖到的位置")
        return
      }
      const nextCorners = res.quad_changed && !ranges ? asQuad(res.corners) : null
      if (nextCorners) {
        const clamped = clampQuad(nextCorners, dims)
        cornersRef.current = clamped
        setLocalCorners(clamped)
      }
      if (res.applied) {
        const nextPins: EdgePins = { ...startPins }
        for (const { edge } of CURVE_EDGES) {
          // 局部重吸只改请求的边；别的边原样保留，别把用户刚调好的形状带走。
          if (ranges && !ranges[edge]) continue
          if (!res.edges?.[edge]?.applied) continue
          const row = res.curves?.[edge]
          if (!Array.isArray(row)) continue
          nextPins[edge] = pinsFromCurve(row)
        }
        pinsRef.current = nextPins
        setPins(nextPins)
        // 重吸后手柄位置重排，旧的选中下标已失效。
        setSelectedPin(null)
      }
      setCurveNote(ranges ? localSnapNote(res, ranges) : snapNote(res))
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
    // 作废旧吸附后，它的 finally 不会再清锁；这里必须释放，否则新结果仍无法应用。
    setSnapping(false)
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
        setSelectedPin(null)
        setCurveNote(res.detected_edges === 4
          ? "已自动贴合四条纸边：拖手柄微调，选中后可「吸这段」"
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
    setSelectedPin(null)
    setFoldMode(false)
    setFoldDraft(null)
    foldDrag.current = null
    foldsRef.current = []
    setFolds([])
  }, [resetBorderNonce])

  const confirmBorder = useCallback(() => {
    confirmPending.current = true
    if ((hasAnyPins || borderTouched || folds.length > 0) && onApplyCurves && editQuad) {
      onApplyCurves(curvesOf(editQuad, pins), folds.length ? folds : undefined)
      return
    }
    onRectify?.()
  }, [borderTouched, editQuad, folds, hasAnyPins, onApplyCurves, onRectify, pins])

  /** 选中的手柄附近 → 只重吸这一小段（u 为沿边弧长比例）。 */
  const rangeAtPin = (edge: CurveEdge, index: number, span = 0.2): [number, number] => {
    const quad = cornersRef.current ?? editQuad
    const pins = pinsRef.current[edge]
    if (!quad) return [0, 1]
    const [from, to] = EDGE_FROM_TO[edge]
    const arc = edgeArc(pins, quad[from], quad[to])
    const total = arc[arc.length - 1] || 1
    const u = (arc[index + 1] ?? 0) / total
    return [Math.max(0, u - span), Math.min(1, u + span)]
  }

  const startPin = (edge: CurveEdge, index: number) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!dims) return
    const quad = cornersRef.current ?? editQuad
    if (!quad) return
    e.preventDefault()
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    const [from, to] = EDGE_FROM_TO[edge]
    const base = pinsRef.current[edge].map((pin) => ({ ...pin, pt: [...pin.pt] as QuadPoint }))
    pinDrag.current = {
      edge,
      index,
      grab: toImage(e.clientX, e.clientY),
      moved: false,
      base,
      arc: edgeArc(base, quad[from], quad[to]),
    }
    setActivePin(`${edge}:${index}`)
    setSelectedPin({ edge, index })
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
    const delta: QuadPoint = [clamped[0] - drag.grab[0], clamped[1] - drag.grab[1]]
    // 自动轨迹：一个手柄带一段邻域（余弦窗），整段弧一起走；用户插的稀疏锚点仍按单点移动。
    const elastic = drag.base.some((pin) => pin.auto)
    const nextList = elastic
      ? deformPins(drag.base, drag.arc, index, delta)
      : drag.base.map((item, i) => (i === index ? { ...item, pt: clamped } : item))
    const next = { ...pinsRef.current, [edge]: nextList }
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
      const pin = pinsRef.current[drag.edge][drag.index]
      if (pin?.auto) {
        // 自动手柄不切弧/折：它是轨迹上的塑形把手，单击只用来选段。
        setSelectedPin({ edge: drag.edge, index: drag.index })
        setCurveNote("已选这段：点「吸这段」只重吸这一小段")
        return
      }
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
    // 松手只重吸刚动过的这一小段，不整边重来。
    void runSnap({ [drag.edge]: rangeAtPin(drag.edge, drag.index) })
  }

  /** 直接按住某条边线拖拽：已贴合过的边抓最近采样点塑形，空边才插新锚点。 */
  const startEdgeDrag = (edge: CurveEdge) => (e: ReactPointerEvent<SVGPathElement>) => {
    if (!editQuad || !dims) return
    e.preventDefault()
    e.stopPropagation()
    const p = toImage(e.clientX, e.clientY)
    const spec = CURVE_EDGES.find((c) => c.edge === edge)!
    const list = pinsRef.current[edge]
    const a = editQuad[spec.from]
    const b = editQuad[spec.to]
    if (list.length) {
      // 自动轨迹：按指针落点找最近的那颗采样点，整段弹性形变；不插点（插进去会和邻点打架）。
      const pts = [a, ...list.map((item) => item.pt), b]
      let segIdx = 0
      let bestT = 0
      let bestD = Infinity
      for (let s = 0; s < pts.length - 1; s += 1) {
        const proj = projectOnSegment(p, pts[s], pts[s + 1])
        if (proj.d < bestD) { bestD = proj.d; segIdx = s; bestT = proj.t }
      }
      let pinIdx: number
      if (segIdx === 0) pinIdx = 0
      else if (segIdx === pts.length - 2) pinIdx = list.length - 1
      else pinIdx = bestT <= 0.5 ? segIdx - 1 : segIdx
      const base = list.map((pin) => ({ ...pin, pt: [...pin.pt] as QuadPoint }))
      e.currentTarget.setPointerCapture(e.pointerId)
      pinDrag.current = {
        edge,
        index: pinIdx,
        grab: p,
        moved: true,
        base,
        arc: edgeArc(base, a, b),
      }
      setActivePin(`${edge}:${pinIdx}`)
      setSelectedPin({ edge, index: pinIdx })
      return
    }
    const clamped: QuadPoint = [clamp(p[0], 0, dims.width - 1), clamp(p[1], 0, dims.height - 1)]
    const next = { ...pinsRef.current, [edge]: [{ pt: clamped, sharp: false }] }
    pinsRef.current = next
    setPins(next)
    e.currentTarget.setPointerCapture(e.pointerId)
    pinDrag.current = {
      edge,
      index: 0,
      grab: clamped,
      moved: true,
      base: [{ pt: clamped, sharp: false }],
      arc: edgeArc([{ pt: clamped, sharp: false }], a, b),
    }
    setActivePin(`${edge}:0`)
  }

  const moveEdgeDrag = (edge: CurveEdge) => (e: ReactPointerEvent<SVGPathElement>) => {
    const drag = pinDrag.current
    if (!drag || drag.edge !== edge || !dims) return
    const point = toImage(e.clientX, e.clientY)
    const clamped: QuadPoint = [clamp(point[0], 0, dims.width - 1), clamp(point[1], 0, dims.height - 1)]
    const delta: QuadPoint = [clamped[0] - drag.grab[0], clamped[1] - drag.grab[1]]
    const elastic = drag.base.some((pin) => pin.auto)
    const nextList = elastic
      ? deformPins(drag.base, drag.arc, drag.index, delta)
      : drag.base.map((item, i) => (i === drag.index ? { ...item, pt: clamped } : item))
    const next = { ...pinsRef.current, [edge]: nextList }
    pinsRef.current = next
    setPins(next)
  }

  const endEdgeDrag = (e: ReactPointerEvent<SVGPathElement>) => {
    const drag = pinDrag.current
    pinDrag.current = null
    setActivePin(null)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    if (drag?.moved) {
      const list = pinsRef.current[drag.edge]
      if (list.some((pin) => pin.auto)) {
        void runSnap({ [drag.edge]: rangeAtPin(drag.edge, drag.index) })
        return
      }
      void runSnap()
    }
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
    const label = CURVE_EDGES.find((c) => c.edge === best!.edge)?.short ?? ""
    const cur = pinsRef.current
    if (cur[best.edge].some((pin) => pin.auto)) {
      // 自动轨迹已经是密采样：再插锚点只会和邻点打架。改为提示用手柄塑形。
      setCurveNote(`${label}已有自动轨迹：拖手柄即可整段塑形，点「吸这段」只重吸一段`)
      return
    }
    const nextList = [...cur[best.edge]]
    nextList.splice(best.insertAt, 0, { pt: best.point, sharp: false })
    const next = { ...cur, [best.edge]: nextList }
    pinsRef.current = next
    setPins(next)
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

  /** 只把选中手柄附近这一小段重新吸到纸边：不改整边，也不动角点。 */
  const absorbSegment = useCallback(() => {
    const sel = selectedPin
    if (!sel || !dims) return
    void runSnap({ [sel.edge]: rangeAtPin(sel.edge, sel.index, 0.24) })
  }, [dims, runSnap, selectedPin])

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
    confirmPending.current = false
    pendingResult.current = false
    setView({ zoom: 1, x: 0, y: 0 })
    curveRun.current += 1
    pinDrag.current = null
    setDetecting(false)
    setSnapping(false)
    setCurveNote(null)
    // 已应用过曲边的成品，切回来时把当时的轨迹接回来：不然「调整边框」只剩四个中点，
    // 让人以为贴好的边丢了，又得重吸一遍。
    const savedCurves = page.rectified?.dewarped?.curves
    const savedPins = savedCurves ? pinsFromCurves(savedCurves) : emptyPins()
    pinsRef.current = savedPins
    setPins(savedPins)
    setBorderTouched(!!savedCurves)
    setLocalCorners(null)
    setActivePin(null)
    setSelectedPin(null)
    const savedFolds = page.rectified?.dewarped?.folds ?? []
    foldsRef.current = savedFolds
    setFolds(savedFolds)
    setFoldMode(false)
    setFoldDraft(null)
    foldDrag.current = null
    resetEditHistory(borderHistoryRef.current, null)
    borderBurstRef.current = null
    borderReplayRef.current = false
    if (borderBurstTimerRef.current) {
      window.clearTimeout(borderBurstTimerRef.current)
      borderBurstTimerRef.current = null
    }
  }, [page.uid])

  // ── 边框撤销/重做（和证件照、批量套打同一套键位）────────────────────────
  const flushBorderHistory = () => {
    if (borderBurstTimerRef.current) {
      window.clearTimeout(borderBurstTimerRef.current)
      borderBurstTimerRef.current = null
    }
    const base = borderBurstRef.current
    borderBurstRef.current = null
    if (!base) return
    commitEditHistory(borderHistoryRef.current, base)
  }

  const applyBorderSnapshot = (snap: BorderSnapshot) => {
    const q = dims ? clampQuad(snap.quad, dims) : snap.quad
    // 还在跑的吸附/找边结果不再回填，否则会把刚撤销的形状又盖回去。
    curveRun.current += 1
    setSnapping(false)
    setDetecting(false)
    borderReplayRef.current = true
    cornersRef.current = q
    setLocalCorners(q)
    pinsRef.current = snap.pins
    setPins(snap.pins)
    foldsRef.current = snap.folds
    setFolds(snap.folds)
    setBorderTouched(true)
    setSelectedPin(null)
    setActivePin(null)
    // 只改页面上的四角，不在这里自动重出成品；用户点「确认校正」时才提交。
    onChange(q)
    const hist = borderHistoryRef.current
    hist.current = snap
    if (snap.result && resultUrl) setMode("result")
    else if (!snap.result) setMode("edit")
    borderBurstRef.current = null
    if (borderBurstTimerRef.current) {
      window.clearTimeout(borderBurstTimerRef.current)
      borderBurstTimerRef.current = null
    }
  }

  const undoBorder = () => {
    if (!editQuad || !dims || rectifying) return
    flushBorderHistory()
    const wasResult = !!borderHistoryRef.current.current?.result
    const prev = undoEditHistory(borderHistoryRef.current)
    if (!prev) {
      setCurveNote("没有可撤销的边框修改")
      return
    }
    applyBorderSnapshot(prev)
    setCurveNote(wasResult ? "已撤销校正成品，回到边框编辑" : "已撤销上一步边框修改")
  }

  const redoBorder = () => {
    if (!editQuad || !dims || rectifying) return
    flushBorderHistory()
    const next = redoEditHistory(borderHistoryRef.current)
    if (!next) {
      setCurveNote("没有可重做的边框修改")
      return
    }
    applyBorderSnapshot(next)
    setCurveNote(next.result ? "已恢复校正成品" : "已重做边框修改")
  }

  /** 「确认校正」成功后把成品视图本身记成一步：撤销先回编辑，再撤几何。 */
  const markResultStep = () => {
    flushBorderHistory()
    const hist = borderHistoryRef.current
    const base = hist.current
    if (!base || base.result) return
    hist.past.push({ ...base, result: false })
    if (hist.past.length > hist.limit) hist.past.shift()
    hist.future = []
    hist.current = { ...base, result: true }
    onEditApplied?.()
  }

  useEffect(() => {
    if (!editQuad) return
    const currentQuad = editQuad
    const hist = borderHistoryRef.current
    const wasReplay = borderReplayRef.current
    borderReplayRef.current = false
    let prev = hist.current
    // 从成品切回原图后直接拖角：把基线归到编辑态，别把「成品」当成一步拖动。
    if (!wasReplay && prev?.result && modeRef.current === "edit") {
      prev = { ...prev, result: false }
      hist.current = prev
    }
    const snap: BorderSnapshot = {
      quad: currentQuad,
      pins,
      folds,
      result: wasReplay || modeRef.current === "result" ? (hist.current?.result ?? false) : false,
    }
    hist.current = snap
    if (wasReplay || !prev) return
    if (sameJson(prev, snap)) return
    if (!borderBurstRef.current) {
      borderBurstRef.current = prev
      onEditApplied?.()
    }
    if (borderBurstTimerRef.current) window.clearTimeout(borderBurstTimerRef.current)
    borderBurstTimerRef.current = window.setTimeout(() => {
      borderBurstTimerRef.current = null
      const base = borderBurstRef.current
      borderBurstRef.current = null
      if (!base) return
      commitEditHistory(borderHistoryRef.current, base)
    }, 300)
  }, [editQuad, pins, folds, onEditApplied])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (undoSuspended) return
      const target = e.target as HTMLElement | null
      if (target && (target.isContentEditable || target.closest("input, textarea, select, [contenteditable='true']"))) return
      const mod = e.metaKey || e.ctrlKey
      if (!mod || e.altKey) return
      const key = e.key.toLowerCase()
      if (key === "z") {
        e.preventDefault()
        if (e.shiftKey) redoBorder()
        else undoBorder()
      } else if (key === "y") {
        e.preventDefault()
        redoBorder()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  })

  useEffect(() => () => {
    if (borderBurstTimerRef.current) window.clearTimeout(borderBurstTimerRef.current)
  }, [])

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
      confirmPending.current = false
      return
    }
    if (!resultUrl || page.status === "rectifying") return
    pendingResult.current = false
    markResultStep()
    setMode("result")
    setView({ zoom: 1, x: 0, y: 0 })
    if (confirmPending.current) {
      confirmPending.current = false
      onConfirmed?.()
    }
  }, [onConfirmed, page.status, resultUrl])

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
    const next = clamp(current.zoom * factor, ZOOM_MIN, ZOOM_MAX)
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
    if (e.button !== 0 || viewRef.current.zoom === 1) return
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
  const canvasStatus = !showingResult && (detecting || snapping || curveNote)
    ? detecting ? "正在自动贴边…" : snapping ? "正在吸附纸边…" : curveNote
    : null
  useEffect(() => { onCanvasStatus?.(canvasStatus) }, [canvasStatus, onCanvasStatus])
  useEffect(() => () => { onCanvasStatus?.(null) }, [onCanvasStatus])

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

  /** 「实际像素」= 1 图像像素对 1 屏幕像素；适应画幅时它是 fitScale 的倒数。 */
  const actualZoom = fitScale > 0 ? clamp(1 / fitScale, ZOOM_MIN, ZOOM_MAX) : 1
  const zoomToActual = useCallback(() => setView({ zoom: actualZoom, x: 0, y: 0 }), [actualZoom])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && (target.isContentEditable || target.closest("input, textarea, select, [contenteditable='true']"))) return
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      if (e.key === "0") {
        e.preventDefault()
        fitView()
      } else if (e.key === "1") {
        e.preventDefault()
        zoomToActual()
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault()
        zoomBy(1.25)
      } else if (e.key === "-") {
        e.preventDefault()
        zoomBy(1 / 1.25)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [fitView, zoomBy, zoomToActual])

  const openCanvasMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    contextMenu.open(event, showingResult ? "成品画布" : "校正画布", [
      {
        label: "视图",
        items: [
          { id: "zoom-in", label: "放大", icon: "i-plus", shortcut: "⌘ +", onSelect: () => zoomBy(1.25) },
          { id: "zoom-out", label: "缩小", icon: "i-minus", shortcut: "⌘ -", onSelect: () => zoomBy(1 / 1.25) },
          { id: "fit", label: "适应画布", icon: "i-corners", shortcut: "⌘ 0", disabled: view.zoom === 1, onSelect: fitView },
          { id: "actual", label: "实际像素", icon: "i-search", shortcut: "⌘ 1", disabled: Math.abs(view.zoom - actualZoom) < 0.001, onSelect: zoomToActual },
        ],
      },
      showingResult
        ? {
          label: "成品",
          items: [
            { id: "adjust", label: "调整边框", icon: "i-crop", onSelect: showOriginal },
            { id: "recheck", label: "重新校正", icon: "i-rescan", disabled: rectifying || rectifyDisabled, onSelect: confirmBorder },
          ],
        }
        : {
          label: "编辑",
          items: [
            { id: "auto", label: "自动贴边", icon: "i-magnet", disabled: detecting || snapping, onSelect: runAutoDetect },
            ...(selectedPin ? [{ id: "absorb", label: "重吸这段", icon: "i-check", disabled: snapping, onSelect: absorbSegment }] : []),
            { id: "fold", label: foldMode ? "退出画折痕" : "画折痕线", icon: "i-flip", onSelect: toggleFoldMode },
            ...(folds.length ? [{ id: "clear-folds", label: `清空折痕 ${folds.length}`, icon: "i-eraser", onSelect: clearFolds }] : []),
            { id: "confirm", label: "确认校正", icon: "i-check", disabled: rectifying || rectifyDisabled || snapping || detecting, onSelect: confirmBorder },
          ],
        },
      {
        label: "历史",
        items: [
          { id: "undo", label: "撤销", icon: "i-history", shortcut: "⌘ Z", onSelect: undoBorder },
          { id: "redo", label: "重做", icon: "i-arrow", shortcut: "⇧⌘ Z", onSelect: redoBorder },
        ],
      },
    ])
  }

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
  // 采样小点只是参考：缩小视察时不画，免得 60 个点糊在纸边上；放大到 150% 才显示。
  const showTrajectory = view.zoom >= 1.5

  return (
    <div className="stage ab-edit-stage">
      <div
        ref={viewportRef}
        className={`ab-edit-viewport${view.zoom !== 1 ? " is-zoomed" : ""}`}
        title="滚轮缩放；拖动空白处平移；双击适应"
        onContextMenu={openCanvasMenu}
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
                      pinDrag.current = {
                        edge,
                        index: 0,
                        grab: toImage(e.clientX, e.clientY),
                        moved: false,
                        base: [{ pt: mid, sharp: false }],
                        arc: edgeArc([{ pt: mid, sharp: false }], editQuad[from], editQuad[to]),
                      }
                      setActivePin(`${edge}:0`)
                    }}
                    onPointerMove={movePin(edge, 0)}
                    onPointerUp={endPin}
                    onPointerCancel={endPin}
                  />
                )]
              }
              return pins[edge].map((pin, i) => {
                if (pin.auto && !pin.handle) {
                  if (!showTrajectory) return null
                  return (
                    <span
                      key={`${edge}:${i}`}
                      className="ab-edge-trajectory-dot"
                      style={{ left: `${(pin.pt[0] / dims.width) * 100}%`, top: `${(pin.pt[1] / dims.height) * 100}%` }}
                      aria-hidden="true"
                    />
                  )
                }
                const isAuto = !!pin.auto
                const selected = selectedPin?.edge === edge && selectedPin?.index === i
                return (
                  <button
                    key={`${edge}:${i}`}
                    type="button"
                    className={`handle ab-crop-handle is-bend${isAuto ? " is-auto" : pin.sharp ? " is-sharp" : ""}${activePin === `${edge}:${i}` ? " is-active" : ""}${selected ? " is-selected" : ""}`}
                    style={{ left: `${(pin.pt[0] / dims.width) * 100}%`, top: `${(pin.pt[1] / dims.height) * 100}%` }}
                    aria-label={isAuto ? `${label}塑形手柄${i + 1}` : `${label}${pin.sharp ? "折角" : "弧边"}锚点${i + 1}`}
                    title={isAuto
                      ? `${label}塑形手柄 · 拖动会带动一段弧线；单击选中后可「吸这段」`
                      : `${label}${pin.sharp ? "折角" : "弧边"}锚点 · 拖动贴边，单击切换弧/折，双击删除`}
                    onPointerDown={startPin(edge, i)}
                    onPointerMove={movePin(edge, i)}
                    onPointerUp={endPin}
                    onPointerCancel={endPin}
                    onDoubleClick={isAuto ? undefined : (e) => { e.preventDefault(); e.stopPropagation(); removePin(edge, i) }}
                    onFocus={() => setActivePin(`${edge}:${i}`)}
                    onBlur={() => setActivePin(null)}
                  />
                )
              })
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
          {selectedPin ? (
            <button
              type="button"
              onClick={absorbSegment}
              disabled={snapping}
              title="只把选中的这一小段重新吸到纸边（其余边与段外保持手调形状）"
            >
              吸这段
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="ab-edit-bottom">
        {showingResult ? (
          <span className={`ab-result-badge${page.needsReview ? " is-warn" : ""}`} role="status">
            <Icon name={rectifying ? "i-scan" : "i-check"} />
            <span>
              {rectifying ? (
                "正在按新四角校正…"
              ) : page.rectified?.raw ? (
                `原图 · ${page.needsReview ? "待确认" : "可导出"}`
              ) : (
                <>
                  已校正
                  {page.rectified?.enhanced ? <span className="ab-result-enhance"> · 已增强</span> : null}
                  {" · "}
                  {page.needsReview ? "待确认" : "可导出"}
                </>
              )}
            </span>
            {canvasDims ? <em>输出 {canvasDims.width} × {canvasDims.height}</em> : null}
          </span>
        ) : null}
        <div className="ab-edit-zoom" role="group" aria-label="画布缩放">
          {onToggleCanvasFocus ? (
            <button
              type="button"
              className={`ab-canvas-max-btn${canvasFocus ? " is-on" : ""}`}
              aria-label={canvasFocus ? "退出画板最大化" : "画板最大化"}
              aria-pressed={canvasFocus}
              title={canvasFocus ? "退出画板最大化（Esc）" : "画板最大化：画布占满高度，侧栏保留"}
              onClick={onToggleCanvasFocus}
            >
              <Icon name={canvasFocus ? "i-minimize" : "i-maximize"} />
            </button>
          ) : null}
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
          <button type="button" className="is-quiet" onClick={fitView} disabled={view.zoom === 1} title="适应画布（⌘0）">适应</button>
          <button type="button" className="is-quiet" onClick={zoomToActual} disabled={Math.abs(view.zoom - actualZoom) < 0.001} title="1 图像像素 = 1 屏幕像素（⌘1）">实际</button>
          {onRectify ? (
            showingResult ? (
              <Button variant="secondary" size="sm" onClick={showOriginal} title="回到边框编辑，调整四角与折痕">调整</Button>
            ) : (
              <Button variant="primary" size="sm" onClick={confirmBorder} disabled={rectifying || rectifyDisabled || snapping || detecting}>
                {rectifying ? "校正中…" : "确认校正"}
              </Button>
            )
          ) : null}
        </div>
      </div>

      {contextMenu.menu}
    </div>
  )
}
