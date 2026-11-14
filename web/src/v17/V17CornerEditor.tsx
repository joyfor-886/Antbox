import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react"

import { Icon } from "./sprite"
import { V17Button } from "./Button"
import {
  CORNER_LABELS,
  artifactDownloadUrl,
  clamp,
  clampQuad,
  copyQuad,
  asQuad,
  type CurveEdge,
  type DetectCurvesResponse,
  type ImageDims,
  type Quad,
  type QuadPoint,
  type ScanCurves,
  type SnapCurvesResponse,
} from "@/lib/docscan/contract"
import type { ScanPage } from "@/lib/docscan/use-docscan-workspace"

const CORNERS = ["tl", "tr", "br", "bl"] as const
const CURVE_EDGES: ReadonlyArray<{ edge: CurveEdge; label: string; short: string; from: number; to: number }> = [
  { edge: "top", label: "上边", short: "上边", from: 0, to: 1 },
  { edge: "right", label: "右边", short: "右边", from: 1, to: 2 },
  { edge: "bottom", label: "下边", short: "下边", from: 2, to: 3 },
  { edge: "left", label: "左边", short: "左边", from: 3, to: 0 },
]

/** 每条边的两个贝塞尔控制点（两端固定为角点）。 */
type BendHandles = { c1: QuadPoint; c2: QuadPoint }
type Bends = Record<CurveEdge, BendHandles>
/**
 * 用户在某条边上加的折点（有序、**不含两端角点**）。
 * 一旦某条边有折点，这条边就按**折线**送内核（≥5 点），折角才不会被三次贝塞尔抹平。
 */
type EdgePoly = Record<CurveEdge, QuadPoint[] | null>

const EDGE_FROM_TO: Record<CurveEdge, [number, number]> = {
  top: [0, 1], right: [1, 2], bottom: [2, 3], left: [3, 0],
}

const lerp = (a: QuadPoint, b: QuadPoint, t: number): QuadPoint =>
  [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]

const cubicAt = (a: QuadPoint, b: QuadPoint, c1: QuadPoint, c2: QuadPoint, t: number): QuadPoint => {
  const u = 1 - t
  return [
    u * u * u * a[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * b[0],
    u * u * u * a[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * b[1],
  ]
}

/** 直边种子：两个控制点落在弦的 1/3、2/3 处（三次贝塞尔画出来就是直线）。 */
function chordHandles(q: Quad): Bends {
  const line = (a: QuadPoint, b: QuadPoint): BendHandles => ({
    c1: lerp(a, b, 1 / 3),
    c2: lerp(a, b, 2 / 3),
  })
  return {
    top: line(q[0], q[1]),
    right: line(q[1], q[2]),
    bottom: line(q[2], q[3]),
    left: line(q[3], q[0]),
  }
}

/** 内核回的四点曲线 → 两个控制点；形状不对或非有限值时退回直边种子。 */
function handlesFromCurves(raw: DetectCurvesResponse["curves"] | undefined, seed: Bends): Bends {
  const pick = (edge: CurveEdge): BendHandles => {
    const pts = raw?.[edge]
    if (!Array.isArray(pts) || pts.length !== 4) return seed[edge]
    const c1 = pts[1]
    const c2 = pts[2]
    if (!Array.isArray(c1) || !Array.isArray(c2)) return seed[edge]
    if (![c1[0], c1[1], c2[0], c2[1]].every((v) => Number.isFinite(Number(v)))) return seed[edge]
    return { c1: [Number(c1[0]), Number(c1[1])], c2: [Number(c2[0]), Number(c2[1])] }
  }
  return { top: pick("top"), right: pick("right"), bottom: pick("bottom"), left: pick("left") }
}

const emptyPoly = (): EdgePoly => ({ top: null, right: null, bottom: null, left: null })

/** 一条边的完整节点（含两端角点）：折点模式=折线节点；否则=三次贝塞尔采样 4 点。 */
function edgeNodesOf(q: Quad, b: Bends, poly: EdgePoly, edge: CurveEdge): QuadPoint[] {
  const [from, to] = EDGE_FROM_TO[edge]
  const a = q[from]
  const z = q[to]
  const interior = poly[edge]
  if (interior && interior.length) return [a, ...interior, z]
  const c = b[edge]
  return [a, cubicAt(a, z, c.c1, c.c2, 1 / 3), cubicAt(a, z, c.c1, c.c2, 2 / 3), z]
}

/** 角点 + 每边形状 → 内核要的四条曲线。折点边给折线，其余仍给 4 点三次贝塞尔。 */
function curvesOf(q: Quad, b: Bends, poly: EdgePoly): ScanCurves {
  const build = (edge: CurveEdge): QuadPoint[] => {
    const [from, to] = EDGE_FROM_TO[edge]
    const a = q[from]
    const z = q[to]
    const interior = poly[edge]
    if (interior && interior.length) return [a, ...interior, z]
    return [a, b[edge].c1, b[edge].c2, z]
  }
  return { top: build("top"), right: build("right"), bottom: build("bottom"), left: build("left") }
}

/**
 * 折线至少要 3 个内部点（连两端 = 5 点）。3/4 点在内核里是二次/三次曲线，
 * 会把折角抹平 —— 所以删点删到不足 3 个时补中点，保持折线语义。
 */
function ensurePolyline(interior: QuadPoint[], a: QuadPoint, z: QuadPoint): QuadPoint[] {
  const pts = [...interior]
  while (pts.length < 3) {
    const all = [a, ...pts, z]
    let long = 0
    let seg = 0
    for (let i = 0; i < all.length - 1; i += 1) {
      const d = Math.hypot(all[i + 1][0] - all[i][0], all[i + 1][1] - all[i][1])
      if (d > long) { long = d; seg = i }
    }
    const mid = lerp(all[seg], all[seg + 1], 0.5)
    if (seg === 0) pts.unshift(mid)
    else pts.splice(seg, 0, mid)
  }
  return pts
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
 * V17 纸张上的四角编辑器。
 * 交互逻辑与旧 CornerEditor 同源：百分比定位、rAF 拖动、松手 commit、方向键微调、Esc 回退。
 */
export function V17CornerEditor({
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
  compare = false,
}: {
  page: ScanPage
  onChange: (quad: Quad) => void
  onCommit: (quad: Quad) => void
  onRectify?: () => void
  /** 手动曲边：四条边拖成弧线后直接把原图摊平（内核 Coons，每边 4 点，保持纸的真实比例）。 */
  onApplyCurves?: (curves: ScanCurves) => void
  /** 自动识别纸边：进入曲边模式先调它预置每条边一个中段手柄（失败时退回直边）。 */
  onDetectCurves?: (quad: Quad) => Promise<DetectCurvesResponse | null>
  /**
   * 把曲边吸到真实纸边上（只读）。拖手柄松手 / 点「重贴四条边」时调用；
   * 认不出的边由内核原样回显，这里照实提示，不强行掰。
   */
  onSnapCurves?: (curves: ScanCurves, quad?: Quad) => Promise<SnapCurvesResponse | null>
  rectifying?: boolean
  rectifyDisabled?: boolean
  /** 每次「确认校正」自增；用来把画布切到成品视图（拖动四角不触发）。 */
  resultNonce?: number
  /** 按住空格时临时显示原图（松开恢复成品）；画布不渲染四角手柄。 */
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
  const [curveMode, setCurveMode] = useState(false)
  const [bends, setBends] = useState<Bends | null>(null)
  /** 用户手动加的折点：哪条边有几段折线，就按折线（≥5 点）送内核。 */
  const [poly, setPoly] = useState<EdgePoly>(emptyPoly)
  /** 曲边模式下的局部角点：拖拽只改这里，松手也不触发校正（避免拖角就重跑）。 */
  const [curveCorners, setCurveCorners] = useState<Quad | null>(null)
  const [activeBend, setActiveBend] = useState<string | null>(null)
  const [detecting, setDetecting] = useState(false)
  const [snapping, setSnapping] = useState(false)
  const [curveNote, setCurveNote] = useState<string | null>(null)
  const bendDrag = useRef<
    | { kind: "bend"; edge: CurveEdge; start: Bends; grab: QuadPoint; moved: boolean }
    | { kind: "node"; edge: CurveEdge; index: number; grab: QuadPoint; moved: boolean }
    | null
  >(null)
  /** 自动识别/吸附的代次：换页/退出曲边时自增，晚到的响应不许再改手柄。 */
  const curveRun = useRef(0)
  /**
   * 曲边编辑与四角编辑共用**原始照片**坐标系：内核 `dewarp_curves` 直接吃原图 +
   * 原图像素曲线，不需要先做一次粗校正（先校正会把比例也一起拉歪）。
   */
  const curveQuad = useMemo((): Quad | null => {
    if (!dims || !quad) return null
    return clampQuad(quad, dims)
  }, [dims, quad])
  /** 曲边模式实际使用的角点：优先用吸附重算后的局部角点。 */
  const editQuad = curveMode ? (curveCorners ?? curveQuad) : curveQuad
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

  // ── 曲边吸附（只读能力）：拖手柄松手 / 点「重贴四条边」都走这里 ─────────────
  const bendsRef = useRef<Bends | null>(null)
  const polyRef = useRef<EdgePoly>(emptyPoly())
  const cornersRef = useRef<Quad | null>(null)
  bendsRef.current = bends
  polyRef.current = poly
  cornersRef.current = curveMode ? (curveCorners ?? curveQuad) : curveQuad
  const runSnapRef = useRef<(() => Promise<void>) | null>(null)

  const runSnap = useCallback(async () => {
    if (!onSnapCurves || !dims) return
    const startQuad = cornersRef.current
    const startBends = bendsRef.current
    const startPoly = polyRef.current
    if (!startQuad || !startBends) return
    const run = curveRun.current
    setSnapping(true)
    try {
      const res = await onSnapCurves(curvesOf(startQuad, startBends, startPoly), startQuad)
      if (curveRun.current !== run) return
      if (!res) {
        setCurveNote("吸附没跑起来：手柄保留在你拖到的位置")
        return
      }
      // 贴画幅的假角点会被内核放开并重算：把重算后的角点接回本地，四条边才闭合。
      const nextCorners = res.quad_changed ? asQuad(res.corners) : null
      if (nextCorners) {
        const clamped = clampQuad(nextCorners, dims)
        cornersRef.current = clamped
        setCurveCorners(clamped)
      }
      if (res.applied) {
        const nextBends: Bends = { ...startBends }
        const nextPoly: EdgePoly = { ...startPoly }
        for (const { edge } of CURVE_EDGES) {
          if (!res.edges?.[edge]?.applied) continue
          const row = res.curves?.[edge]
          if (!Array.isArray(row)) continue
          if (startPoly[edge]) {
            // 折线边：内核按节点数回点（首尾是角点），中间就是用户节点。
            if (row.length >= 3) nextPoly[edge] = row.slice(1, -1).map((p) => [Number(p[0]), Number(p[1])] as QuadPoint)
          } else if (row.length === 4) {
            nextBends[edge] = {
              c1: [Number(row[1][0]), Number(row[1][1])],
              c2: [Number(row[2][0]), Number(row[2][1])],
            }
          }
        }
        bendsRef.current = nextBends
        polyRef.current = nextPoly
        setBends(nextBends)
        setPoly(nextPoly)
      }
      setCurveNote(snapNote(res))
    } catch {
      if (curveRun.current === run) setCurveNote("吸附失败：手柄保留在你拖到的位置")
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
    // 曲边模式下角点只是曲线的端点：改本地角点，松手不触发校正。
    if (curveMode) setCurveCorners(next)
    else push(next)
  }

  const end = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    dragRef.current = null
    setActive(null)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    if (!drag?.moved || !dims) return
    if (curveMode) {
      // 曲边模式：同样松手自动吸附，把新角点当锚点。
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
      if (curveMode) {
        if (curveQuad) setCurveCorners(clampQuad(curveQuad, dims))
        return
      }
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
    if (curveMode) {
      setCurveCorners(next)
      return
    }
    onChange(next)
    if (keyTimer.current) window.clearTimeout(keyTimer.current)
    keyTimer.current = window.setTimeout(() => {
      committedRef.current = copyQuad(next)
      onCommit(next)
    }, 400)
  }

  // ── 曲边：进入先自动贴合，再让人按边微调（每条边一个中段手柄，可加折点）────
  const enterCurves = useCallback(() => {
    if (!curveQuad) return
    const run = curveRun.current + 1
    curveRun.current = run
    setMode("edit")
    setCurveCorners(dims ? clampQuad(curveQuad, dims) : curveQuad)
    setBends(chordHandles(curveQuad))
    polyRef.current = emptyPoly()
    setPoly(emptyPoly())
    setActiveBend(null)
    setCurveNote(null)
    setView({ zoom: 1, x: 0, y: 0 })
    setCurveMode(true)
    if (!onDetectCurves) return
    setDetecting(true)
    void onDetectCurves(curveQuad)
      .then((res) => {
        if (curveRun.current !== run) return
        if (!res) {
          setCurveNote("自动识别没跑起来，已给直边：请手动把四条边拖到纸边")
          return
        }
        // 吸附可能重算了贴画幅的假角点：先接回角点，再用它当直边种子。
        const nextCorners = (res.quad_changed ? asQuad(res.quad) : null) ?? curveQuad
        const clamped = dims ? clampQuad(nextCorners, dims) : nextCorners
        cornersRef.current = clamped
        setCurveCorners(clamped)
        const merged = handlesFromCurves(res.curves, chordHandles(clamped))
        bendsRef.current = merged
        setBends(merged)
        polyRef.current = emptyPoly()
        setPoly(emptyPoly())
        const pinned = (res.reasons ?? []).includes("EDGE_AT_FRAME")
        setCurveNote(res.detected_edges === 4
          ? `已自动贴合四条纸边${res.snapped_edges ? `（含吸附 ${res.snapped_edges} 条）` : ""} · 可拖中段手柄微调，或在 V 形折角处双击加折点`
          : pinned
            ? "有边的端点贴在画幅边上：先把角点拉到纸角，再点「重贴四条边」"
            : `自动贴合 ${res.detected_edges} / 4 条边，其余给的是直边：请手动拖这几条边的中段手柄`)
      })
      .catch(() => {
        if (curveRun.current !== run) return
        setCurveNote("自动识别失败，已给直边：请手动把四条边拖到纸边")
      })
      .finally(() => {
        if (curveRun.current === run) setDetecting(false)
      })
  }, [curveQuad, dims, onDetectCurves])

  const exitCurves = useCallback(() => {
    curveRun.current += 1
    bendDrag.current = null
    setDetecting(false)
    setSnapping(false)
    setCurveNote(null)
    setCurveMode(false)
    setBends(null)
    polyRef.current = emptyPoly()
    setPoly(emptyPoly())
    setCurveCorners(null)
    setActiveBend(null)
  }, [])

  const applyCurves = useCallback(() => {
    if (!onApplyCurves || !bends || !editQuad) return
    // 有折点的边给折线（≥5 点），其余给 4 点三次贝塞尔；两端就是角点。
    onApplyCurves(curvesOf(editQuad, bends, poly))
    exitCurves()
    // 应用后直接看成品（新图到达前先显示旧结果 + 校正中提示，比停在原图更直观）。
    pendingResult.current = true
    setMode("result")
    setView({ zoom: 1, x: 0, y: 0 })
  }, [bends, editQuad, exitCurves, onApplyCurves, poly])

  /** 拖动中段手柄：两个控制点一起平移，让 t=0.5 处正好落在指针下。 */
  const startBend = (edge: CurveEdge) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!bends || !dims) return
    e.preventDefault()
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    bendDrag.current = { kind: "bend", edge, start: bends, grab: toImage(e.clientX, e.clientY), moved: false }
    setActiveBend(edge)
  }

  const moveBend = (edge: CurveEdge) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = bendDrag.current
    if (!drag || drag.kind !== "bend" || drag.edge !== edge || !dims) return
    const point = toImage(e.clientX, e.clientY)
    // mid 对两个控制点各占 3/8，所以控制点要移动 Δ/(6/8) = Δ×4/3 才能让 mid 跟手。
    const k = 4 / 3
    const dx = (point[0] - drag.grab[0]) * k
    const dy = (point[1] - drag.grab[1]) * k
    const clampPt = ([x, y]: QuadPoint): QuadPoint => [
      clamp(x, 0, dims.width - 1),
      clamp(y, 0, dims.height - 1),
    ]
    const from = drag.start[edge]
    const next: BendHandles = {
      c1: clampPt([from.c1[0] + dx, from.c1[1] + dy]),
      c2: clampPt([from.c2[0] + dx, from.c2[1] + dy]),
    }
    const merged = { ...drag.start, [edge]: next }
    drag.moved = true
    bendsRef.current = merged
    setBends(merged)
  }

  /** 拖动折点：只动这一个节点，不影响同边其它节点。 */
  const startNode = (edge: CurveEdge, index: number) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!dims) return
    e.preventDefault()
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    bendDrag.current = { kind: "node", edge, index, grab: toImage(e.clientX, e.clientY), moved: false }
    setActiveBend(`${edge}:${index}`)
  }

  const moveNode = (edge: CurveEdge, index: number) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = bendDrag.current
    if (!drag || drag.kind !== "node" || drag.edge !== edge || !dims) return
    const point = toImage(e.clientX, e.clientY)
    const clamped: QuadPoint = [
      clamp(point[0], 0, dims.width - 1),
      clamp(point[1], 0, dims.height - 1),
    ]
    const cur = polyRef.current[edge]
    if (!cur) return
    drag.moved = true
    const nextList = cur.map((p, i) => (i === index ? clamped : p))
    const next = { ...polyRef.current, [edge]: nextList }
    polyRef.current = next
    setPoly(next)
  }

  /** 在双击处插入折点：先按当前曲线算出最近的一段，再把投影点插进去。 */
  const addFold = useCallback((clientX: number, clientY: number) => {
    if (!bends || !editQuad || !dims) return
    const p = toImage(clientX, clientY)
    const far = Math.max(24, 0.045 * Math.min(dims.width, dims.height))
    let best: { edge: CurveEdge; index: number; point: QuadPoint; d: number } | null = null
    for (const { edge } of CURVE_EDGES) {
      const nodes = edgeNodesOf(editQuad, bends, polyRef.current, edge)
      for (let i = 0; i < nodes.length - 1; i += 1) {
        const proj = projectOnSegment(p, nodes[i], nodes[i + 1])
        // 贴着角点的位置不加折点（角点本身就是手柄）。
        if (proj.t <= 0.03 || proj.t >= 0.97) continue
        if (!best || proj.d < best.d) best = { edge, index: i, point: proj.point, d: proj.d }
      }
    }
    if (!best || best.d > far) return
    const nodes = edgeNodesOf(editQuad, bends, polyRef.current, best.edge)
    const interior = nodes.slice(1, -1).map((q): QuadPoint => [q[0], q[1]])
    interior.splice(best.index, 0, best.point)
    const [from, to] = EDGE_FROM_TO[best.edge]
    // 少于 3 个内部点时补中点：内核 ≥5 点才按折线走，折角才不会被抹平。
    const ensured = ensurePolyline(interior, editQuad[from], editQuad[to])
    const next = { ...polyRef.current, [best.edge]: ensured }
    polyRef.current = next
    setPoly(next)
    const label = CURVE_EDGES.find((c) => c.edge === best.edge)?.short ?? ""
    setCurveNote(`${label}已加折点：拖到 V 底/折角位置，松手自动吸附`)
  }, [bends, dims, editQuad, toImage])

  /** 双击折点 = 删除；删到不足 3 个内部点就补中点，保持折线语义。 */
  const removeFold = (edge: CurveEdge, index: number) => {
    if (!editQuad) return
    const cur = polyRef.current[edge]
    if (!cur) return
    const interior = cur.filter((_, i) => i !== index)
    const [from, to] = EDGE_FROM_TO[edge]
    const ensured = ensurePolyline(interior, editQuad[from], editQuad[to])
    const next = { ...polyRef.current, [edge]: ensured }
    polyRef.current = next
    setPoly(next)
    setCurveNote("已删除该折点")
  }

  const endBend = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = bendDrag.current
    bendDrag.current = null
    setActiveBend(null)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    // 松手自动吸边；认不出的边由内核原样回显并如实提示。
    // 只有真的拖过才吸附：单击/双击（加删折点）不该白白跑一次内核。
    if (drag?.moved) void runSnap()
  }

  /** 闭合轮廓（百分比坐标，viewBox 0~100）：折点边画折线，其余画三次贝塞尔。 */
  const curvedOutline = useMemo(() => {
    if (!curveMode || !bends || !editQuad || !dims) return null
    const pct = ([x, y]: QuadPoint): [number, number] => [
      clamp((x / dims.width) * 100, 0, 100),
      clamp((y / dims.height) * 100, 0, 100),
    ]
    const [sx, sy] = pct(editQuad[CURVE_EDGES[0].from])
    const parts = [`M${sx.toFixed(2)} ${sy.toFixed(2)}`]
    for (const { edge, to } of CURVE_EDGES) {
      const b = pct(editQuad[to])
      if (poly[edge]) {
        // 折线：逐段直线，折角原样保留（与内核 ≥5 点的弧长重采样同一形状）。
        for (const node of poly[edge]!) {
          const q = pct(node)
          parts.push(`L${q[0].toFixed(2)} ${q[1].toFixed(2)}`)
        }
        parts.push(`L${b[0].toFixed(2)} ${b[1].toFixed(2)}`)
      } else {
        const c1 = pct(bends[edge].c1)
        const c2 = pct(bends[edge].c2)
        // 三次贝塞尔，与内核 curves._cubic 同一口径（两端角点固定）。
        parts.push(`C${c1[0].toFixed(2)} ${c1[1].toFixed(2)} ${c2[0].toFixed(2)} ${c2[1].toFixed(2)} ${b[0].toFixed(2)} ${b[1].toFixed(2)}`)
      }
    }
    parts.push("Z")
    return parts.join(" ")
  }, [bends, curveMode, editQuad, dims, poly])

  // 换页时：已有成品就先看结果，没有就回到原图；并清掉上一页遗留的切视图/曲边状态。
  useEffect(() => {
    setMode(page.rectified ? "result" : "edit")
    pendingResult.current = false
    setView({ zoom: 1, x: 0, y: 0 })
    curveRun.current += 1
    bendDrag.current = null
    setDetecting(false)
    setSnapping(false)
    setCurveNote(null)
    setCurveMode(false)
    setBends(null)
    polyRef.current = emptyPoly()
    setPoly(emptyPoly())
    setCurveCorners(null)
    setActiveBend(null)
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
    // 曲边是在原图上编的：别在校正中途把人弹去成品视图。
    if (curveMode) {
      pendingResult.current = false
      return
    }
    if (!resultUrl || page.status === "rectifying") return
    pendingResult.current = false
    setMode("result")
    setView({ zoom: 1, x: 0, y: 0 })
  }, [curveMode, page.status, resultUrl])

  const fitView = useCallback(() => setView({ zoom: 1, x: 0, y: 0 }), [])

  const showOriginal = useCallback(() => {
    // 切回原图视图；顺手退出曲边编辑，避免「角点手柄 + 弯点手柄」两套同时出现。
    curveRun.current += 1
    bendDrag.current = null
    setDetecting(false)
    setSnapping(false)
    setCurveNote(null)
    setCurveMode(false)
    setBends(null)
    polyRef.current = emptyPoly()
    setPoly(emptyPoly())
    setCurveCorners(null)
    setActiveBend(null)
    setMode("edit")
    setView({ zoom: 1, x: 0, y: 0 })
  }, [])

  const showResult = useCallback(() => {
    curveRun.current += 1
    bendDrag.current = null
    setDetecting(false)
    setSnapping(false)
    setCurveNote(null)
    setCurveMode(false)
    setBends(null)
    polyRef.current = emptyPoly()
    setPoly(emptyPoly())
    setCurveCorners(null)
    setActiveBend(null)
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
    if ((e.target as HTMLElement).closest(".v17-crop-handle")) return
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

  const points = useMemo(() => {
    if (!quad || !dims) return ""
    return quad.map(([x, y]) => `${clamp((x / dims.width) * 100, 0, 100).toFixed(2)},${clamp((y / dims.height) * 100, 0, 100).toFixed(2)}`).join(" ")
  }, [quad, dims])

  // 结果视图用的是成品尺寸；原图视图仍按原始照片比例。
  // 按住空格对比时强制走原图，且不渲染四角手柄。
  const showingResult = mode === "result" && !!resultUrl && !compare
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
      <div className="stage v17-edit-stage">
        <div className="v17-edit-loading">
          <Icon name={failed ? "i-info" : "i-scan"} />
          <b>{failed ? "这一页没能读出来" : "正在读这张照片…"}</b>
          <span>{failed ? page.error?.message ?? "见左侧状态，重新找边或换一张照片。" : "读完后会显示四角。"}</span>
        </div>
      </div>
    )
  }

  const canvasDims: ImageDims = showingResult && page.rectified
    ? { width: page.rectified.width, height: page.rectified.height }
    : dims

  return (
    <div className="stage v17-edit-stage">
      <div
        ref={viewportRef}
        className={`v17-edit-viewport${view.zoom > 1 ? " is-zoomed" : ""}`}
        title="滚轮缩放；拖动空白处平移；双击适应"
        onPointerDown={startPan}
        onPointerMove={movePan}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onDoubleClick={fitView}
      >
      <div
        ref={boxRef}
        className={`paper v17-edit-paper${showingResult ? " is-result" : ""}`}
        style={{
          aspectRatio: `${canvasDims.width} / ${canvasDims.height}`,
          "--scan-ratio": String(canvasDims.width / canvasDims.height),
          transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`,
        } as CSSProperties}
        onDoubleClick={curveMode && !showingResult
          ? (e) => {
            // 双击纸边附近 = 在最近的边上加一个折点（V 形折角就靠它）。
            e.preventDefault()
            e.stopPropagation()
            addFold(e.clientX, e.clientY)
          }
          : undefined}
      >
        {showingResult && resultUrl ? (
          <img
            className="v17-edit-image is-result"
            src={resultUrl}
            alt={`${page.filename} 校正结果`}
            draggable={false}
            onError={(e) => {
              // 暂存区文件可能已过期，退回 256px 回显图，至少先看见结果。
              if (resultPreview && e.currentTarget.src !== resultPreview) e.currentTarget.src = resultPreview
            }}
          />
        ) : page.localUrl ? (
          <img className="v17-edit-image" src={page.localUrl} alt={`${page.filename} 原图`} draggable={false} />
        ) : null}
        {/* 曲边模式下角点也是路径端点：保留手柄，贴着画幅的假端点要靠它现场拉回来。 */}
        {!showingResult && !compare && (curveMode ? editQuad : quad) ? (
          <>
            {!curveMode ? (
              <>
                <svg className="crop-dim" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                  <path fill="rgba(17,70,64,.19)" fillRule="evenodd" d={`M0 0H100V100H0Z M${points}`} />
                </svg>
                <svg className="crop-line" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                  <polygon points={points} />
                </svg>
              </>
            ) : null}
            {CORNERS.map((corner, index) => {
              const [x, y] = (curveMode ? editQuad! : quad!)[index]
              return (
                <button
                  key={corner}
                  type="button"
                  className={`handle v17-crop-handle ${corner}${active === index ? " is-active" : ""}`}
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
          </>
        ) : null}
        {!showingResult && curveMode && bends && dims && curvedOutline ? (
          <>
            <svg className="v17-curve-line" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              <path d={curvedOutline} />
            </svg>
            {CURVE_EDGES.flatMap(({ edge, label, from, to }) => {
              // 有折点：每个折点一个手柄（拖动改位置，双击删除）；否则仍是整边一个中段手柄。
              const folds = poly[edge]
              if (folds) {
                return folds.map((pt, i) => (
                  <button
                    key={`${edge}:${i}`}
                    type="button"
                    className={`handle v17-crop-handle is-bend${activeBend === `${edge}:${i}` ? " is-active" : ""}`}
                    style={{ left: `${(pt[0] / dims.width) * 100}%`, top: `${(pt[1] / dims.height) * 100}%` }}
                    aria-label={`${label}折点${i + 1}`}
                    title={`${label}折点 · 拖动调整，双击删除`}
                    onPointerDown={startNode(edge, i)}
                    onPointerMove={moveNode(edge, i)}
                    onPointerUp={endBend}
                    onPointerCancel={endBend}
                    onDoubleClick={(e) => { e.preventDefault(); e.stopPropagation(); removeFold(edge, i) }}
                    onFocus={() => setActiveBend(`${edge}:${i}`)}
                    onBlur={() => setActiveBend(null)}
                  />
                ))
              }
              const a = editQuad ? editQuad[from] : null
              const b = editQuad ? editQuad[to] : null
              if (!a || !b) return []
              const c1 = bends[edge].c1
              const c2 = bends[edge].c2
              const [x, y] = cubicAt(a, b, c1, c2, 0.5)
              return [(
                <button
                  key={edge}
                  type="button"
                  className={`handle v17-crop-handle is-bend${activeBend === edge ? " is-active" : ""}`}
                  style={{ left: `${(x / dims.width) * 100}%`, top: `${(y / dims.height) * 100}%` }}
                  aria-label={`${label}中段手柄`}
                  title={`${label}中段 · 拖动贴住纸边，松手自动吸附`}
                  onPointerDown={startBend(edge)}
                  onPointerMove={moveBend(edge)}
                  onPointerUp={endBend}
                  onPointerCancel={endBend}
                  onFocus={() => setActiveBend(edge)}
                  onBlur={() => setActiveBend(null)}
                />
              )]
            })}
          </>
        ) : null}
      </div>
      </div>

      <div className="v17-edit-zoom" role="group" aria-label="画布缩放">
        {resultUrl ? (
          <div className="v17-view-seg" role="group" aria-label="原图与校正结果">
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
            curveMode ? null : (
              <V17Button variant="secondary" size="sm" onClick={showOriginal}>调整四角</V17Button>
            )
          ) : (
            <V17Button variant="primary" size="sm" onClick={onRectify} disabled={rectifying || rectifyDisabled}>
              {rectifying ? "校正中…" : "确认校正"}
            </V17Button>
          )
        ) : null}
        {/* 入口在两种视图都露出来；没有校正成品时置灰并说明原因，免得以为没做。 */}
        {onApplyCurves && quad ? (
          curveMode ? (
            <>
              {onSnapCurves ? (
                <button
                  type="button"
                  className="is-quiet"
                  onClick={() => void runSnap()}
                  disabled={detecting || snapping || !bends}
                  title="按当前四条曲线重新吸附真实纸边（认不出的边原样保留）"
                >
                  {snapping ? "吸附中…" : "重贴四条边"}
                </button>
              ) : null}
              <button
                type="button"
                className="is-quiet"
                onClick={enterCurves}
                disabled={detecting || snapping}
                title="重新识别四条纸边，把手柄恢复到自动判断的位置"
              >
                {detecting ? "识别中…" : "重新自动识别"}
              </button>
              <button type="button" className="is-quiet" onClick={exitCurves}>退出曲边</button>
              <V17Button variant="primary" size="sm" onClick={applyCurves} disabled={!bends || snapping}>
                应用曲边
              </V17Button>
            </>
          ) : (
            <V17Button
              variant="secondary"
              size="sm"
              onClick={enterCurves}
              disabled={rectifying || !curveQuad}
              title={curveQuad
                ? "在原图上自动贴合纸边；每条边一个中段手柄，松手自动吸边（不先拉伸成 A4）"
                : "这一页还没有四角，先完成一次找边"}
            >
              曲边修正
            </V17Button>
          )
        ) : null}
      </div>

      {curveMode ? (
        <span className="v17-curve-hint" role="status">
          {snapping ? "正在吸附纸边…" : curveNote ?? "拖角点/中段手柄贴住纸边，松手自动吸附；V 形折角处双击加折点"}
        </span>
      ) : null}

      {showingResult ? (
        <span className={`v17-result-badge${page.needsReview ? " is-warn" : ""}`} role="status">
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
