/*
 * 智能参考线：磁吸目标收集 + 吸附计算 + 数值标注。
 * 全部按 mm 计算；阈值由调用方按「屏幕 4px ÷ 当前缩放」换算成 mm，
 * 保证任何缩放级别下手感一致。Alt 临时绕过磁吸由页面层判断。
 */
import type { BatchTemplate, BatchTemplateField } from "./types"
import { fieldLabel } from "./types"
import { fieldAabbMm, type RectMm } from "./layout"

export type GuideKind = "field" | "page" | "slot" | "margin"

export type GuideTarget = {
  pos: number
  kind: GuideKind
  sourceId?: string
  label: string
  /** 字段/载入点的完整框，用于算间距标注 */
  rect?: RectMm
}

export type GuideLine = { axis: "x" | "y"; pos: number; kind: GuideKind; label: string }
export type GuideBadge = { xMm: number; yMm: number; text: string; kind: "pos" | "size" | "gap" }

export type AxisTargets = { x: GuideTarget[]; y: GuideTarget[] }

export type MoveSnap = { dx: number; dy: number; lines: GuideLine[]; badges: GuideBadge[] }
export type ResizeSnap = { rect: RectMm; lines: GuideLine[]; badges: GuideBadge[] }

/** 屏幕上 4px 的吸附手感；页面按 pxPerMm 换算 */
export const SNAP_SCREEN_PX = 4

export type SlotRect = RectMm & { id: string }

function fmt(n: number): string {
  return (Math.round(n * 10) / 10).toFixed(1)
}

function rectTargets(rect: RectMm, kind: GuideKind, label: string, sourceId?: string): { x: GuideTarget[]; y: GuideTarget[] } {
  const mk = (pos: number, axisLabel: string): GuideTarget => ({ pos, kind, sourceId, label: `${label} ${axisLabel}`, rect })
  return {
    x: [mk(rect.x, "左"), mk(rect.x + rect.w / 2, "中"), mk(rect.x + rect.w, "右")],
    y: [mk(rect.y, "上"), mk(rect.y + rect.h / 2, "中"), mk(rect.y + rect.h, "下")],
  }
}

/** 收集吸附目标：其他框的边/中线 + 页面边/中线 + 边距框四边。
 * 批量套打与打印排版共用；rects 传各调用方自己的元素框（mm）。 */
export function collectRectTargets(
  page: { widthMm: number; heightMm: number },
  rects: Array<RectMm & { id: string; label: string }>,
  excludeIds: Set<string>,
  marginMm = 0,
): AxisTargets {
  const x: GuideTarget[] = [
    { pos: 0, kind: "page", label: "页面左边" },
    { pos: page.widthMm / 2, kind: "page", label: "页面中线" },
    { pos: page.widthMm, kind: "page", label: "页面右边" },
  ]
  const y: GuideTarget[] = [
    { pos: 0, kind: "page", label: "页面上边" },
    { pos: page.heightMm / 2, kind: "page", label: "页面中线" },
    { pos: page.heightMm, kind: "page", label: "页面下边" },
  ]
  if (marginMm > 0) {
    x.push(
      { pos: marginMm, kind: "margin", label: "边距左" },
      { pos: page.widthMm - marginMm, kind: "margin", label: "边距右" },
    )
    y.push(
      { pos: marginMm, kind: "margin", label: "边距上" },
      { pos: page.heightMm - marginMm, kind: "margin", label: "边距下" },
    )
  }
  for (const r of rects) {
    if (excludeIds.has(r.id)) continue
    const t = rectTargets(r, "field", r.label, r.id)
    x.push(...t.x)
    y.push(...t.y)
  }
  return { x, y }
}

/** 收集吸附目标：其他字段边/中线、页面边/中线、识别出的载入点。 */
export function collectTargets(
  fields: BatchTemplateField[],
  tpl: BatchTemplate,
  excludeIds: Set<string>,
  slots: SlotRect[] = [],
): AxisTargets {
  const x: GuideTarget[] = []
  const y: GuideTarget[] = []
  const push = (t: { x: GuideTarget[]; y: GuideTarget[] }) => { x.push(...t.x); y.push(...t.y) }

  push({
    x: [
      { pos: 0, kind: "page", label: "页面左边" },
      { pos: tpl.widthMm / 2, kind: "page", label: "页面中线" },
      { pos: tpl.widthMm, kind: "page", label: "页面右边" },
    ],
    y: [
      { pos: 0, kind: "page", label: "页面上边" },
      { pos: tpl.heightMm / 2, kind: "page", label: "页面中线" },
      { pos: tpl.heightMm, kind: "page", label: "页面下边" },
    ],
  })

  for (const f of fields) {
    if (excludeIds.has(f.id)) continue
    push(rectTargets(fieldAabbMm(f), "field", fieldLabel(f), f.id))
  }
  for (const s of slots) {
    push(rectTargets(s, "slot", "载入点", s.id))
  }
  return { x, y }
}

type AxisSnap = { delta: number; target: GuideTarget }

/** 单轴吸附：移动框的多个候选值（左/中/右）里取离目标最近且在阈值内的一个。
 * 同距取先收集的目标（页面优先于字段），避免两条重合参考线来回跳。 */
function snapAxis(values: number[], targets: GuideTarget[], thr: number): AxisSnap | null {
  let best: AxisSnap | null = null
  let bestDist = thr
  for (const v of values) {
    for (const t of targets) {
      const dist = Math.abs(t.pos - v)
      if (dist < bestDist) {
        bestDist = dist
        best = { delta: t.pos - v, target: t }
      }
    }
  }
  return best
}

function lineOf(axis: "x" | "y", t: GuideTarget): GuideLine {
  return { axis, pos: t.pos, kind: t.kind, label: t.label }
}

/** 移动框与目标框在垂直方向上的净间距（重叠/接触返回 null）。 */
function gapBetween(a: RectMm, b: RectMm, axis: "x" | "y"): { gap: number; at: number } | null {
  if (axis === "x") {
    // x 对齐 → 看 y 方向是否分离
    if (a.y + a.h <= b.y) return { gap: b.y - (a.y + a.h), at: (a.x + a.w / 2 + b.x + b.w / 2) / 2 }
    if (b.y + b.h <= a.y) return { gap: a.y - (b.y + b.h), at: (a.x + a.w / 2 + b.x + b.w / 2) / 2 }
    return null
  }
  if (a.x + a.w <= b.x) return { gap: b.x - (a.x + a.w), at: (a.y + a.h / 2 + b.y + b.h / 2) / 2 }
  if (b.x + b.w <= a.x) return { gap: a.x - (b.x + b.w), at: (a.y + a.h / 2 + b.y + b.h / 2) / 2 }
  return null
}

function overlap1d(a0: number, a1: number, b0: number, b1: number): boolean {
  return a0 < b1 && b0 < a1
}

/** 等间距提示：移动框左右（或上下）最近邻间距相等时，标出两个间距数值。 */
function equalGapBadges(bounds: RectMm, others: RectMm[]): GuideBadge[] {
  const badges: GuideBadge[] = []
  const EPS = 0.15

  let left: RectMm | null = null
  let right: RectMm | null = null
  for (const r of others) {
    if (!overlap1d(bounds.y, bounds.y + bounds.h, r.y, r.y + r.h)) continue
    if (r.x + r.w <= bounds.x + EPS && (!left || r.x + r.w > left.x + left.w)) left = r
    if (r.x >= bounds.x + bounds.w - EPS && (!right || r.x < right.x)) right = r
  }
  if (left && right) {
    const gl = bounds.x - (left.x + left.w)
    const gr = right.x - (bounds.x + bounds.w)
    if (gl > EPS && gr > EPS && Math.abs(gl - gr) <= EPS) {
      const cy = bounds.y + bounds.h / 2
      badges.push({ xMm: left.x + left.w + gl / 2, yMm: cy, text: `${fmt(gl)}`, kind: "gap" })
      badges.push({ xMm: bounds.x + bounds.w + gr / 2, yMm: cy, text: `${fmt(gr)}`, kind: "gap" })
    }
  }

  let top: RectMm | null = null
  let bottom: RectMm | null = null
  for (const r of others) {
    if (!overlap1d(bounds.x, bounds.x + bounds.w, r.x, r.x + r.w)) continue
    if (r.y + r.h <= bounds.y + EPS && (!top || r.y + r.h > top.y + top.h)) top = r
    if (r.y >= bounds.y + bounds.h - EPS && (!bottom || r.y < bottom.y)) bottom = r
  }
  if (top && bottom) {
    const gt = bounds.y - (top.y + top.h)
    const gb = bottom.y - (bounds.y + bounds.h)
    if (gt > EPS && gb > EPS && Math.abs(gt - gb) <= EPS) {
      const cx = bounds.x + bounds.w / 2
      badges.push({ xMm: cx, yMm: top.y + top.h + gt / 2, text: `${fmt(gt)}`, kind: "gap" })
      badges.push({ xMm: cx, yMm: bounds.y + bounds.h + gb / 2, text: `${fmt(gb)}`, kind: "gap" })
    }
  }
  return badges
}

/**
 * 移动吸附：输入未吸附的位移，返回修正后的位移 + 参考线 + 数值标注。
 * enabled=false（Alt 或关磁吸）时原样返回，只留位置数值。
 */
export function snapMove(
  bounds: RectMm,
  dx: number,
  dy: number,
  targets: AxisTargets,
  thrMm: number,
  enabled: boolean,
  fields: BatchTemplateField[],
  excludeIds: Set<string>,
): MoveSnap {
  return snapMoveRects(bounds, dx, dy, targets, thrMm, enabled, fields.filter((f) => !excludeIds.has(f.id)).map(fieldAabbMm))
}

/** 移动吸附的通用形：其他元素直接给 mm 框（打印排版的旋转元素用 AABB）。 */
export function snapMoveRects(
  bounds: RectMm,
  dx: number,
  dy: number,
  targets: AxisTargets,
  thrMm: number,
  enabled: boolean,
  others: RectMm[],
): MoveSnap {
  const moved: RectMm = { ...bounds, x: bounds.x + dx, y: bounds.y + dy }
  const lines: GuideLine[] = []
  const badges: GuideBadge[] = []
  let outDx = dx
  let outDy = dy

  if (enabled && thrMm > 0) {
    const sx = snapAxis([moved.x, moved.x + moved.w / 2, moved.x + moved.w], targets.x, thrMm)
    if (sx) {
      outDx += sx.delta
      moved.x += sx.delta
      lines.push(lineOf("x", sx.target))
      if (sx.target.rect) {
        const g = gapBetween(moved, sx.target.rect, "x")
        if (g && g.gap > 0.05) badges.push({ xMm: g.at, yMm: moved.y + moved.h / 2, text: `${fmt(g.gap)} mm`, kind: "gap" })
      }
    }
    const sy = snapAxis([moved.y, moved.y + moved.h / 2, moved.y + moved.h], targets.y, thrMm)
    if (sy) {
      outDy += sy.delta
      moved.y += sy.delta
      lines.push(lineOf("y", sy.target))
      if (sy.target.rect) {
        const g = gapBetween(moved, sy.target.rect, "y")
        if (g && g.gap > 0.05) badges.push({ xMm: moved.x + moved.w / 2, yMm: g.at, text: `${fmt(g.gap)} mm`, kind: "gap" })
      }
    }
    badges.push(...equalGapBadges(moved, others))
  }

  badges.unshift({ xMm: moved.x, yMm: moved.y, text: `X ${fmt(moved.x)} · Y ${fmt(moved.y)}`, kind: "pos" })
  return { dx: outDx, dy: outDy, lines, badges }
}

export type ResizeEdge = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se"

/**
 * 缩放吸附：只吸正在动的那条边（角则两条）。
 * 输入是已经按指针算好的新框，返回吸附修正后的框 + 参考线 + 尺寸标注。
 */
export function snapResize(
  rect: RectMm,
  edge: ResizeEdge,
  targets: AxisTargets,
  thrMm: number,
  enabled: boolean,
): ResizeSnap {
  const out: RectMm = { ...rect }
  const lines: GuideLine[] = []
  const badges: GuideBadge[] = []

  if (enabled && thrMm > 0) {
    if (edge.includes("e")) {
      const s = snapAxis([out.x + out.w], targets.x, thrMm)
      if (s) { out.w += s.delta; lines.push(lineOf("x", s.target)) }
    }
    if (edge.includes("w")) {
      const s = snapAxis([out.x], targets.x, thrMm)
      if (s) { out.x += s.delta; out.w -= s.delta; lines.push(lineOf("x", s.target)) }
    }
    if (edge.includes("s")) {
      const s = snapAxis([out.y + out.h], targets.y, thrMm)
      if (s) { out.h += s.delta; lines.push(lineOf("y", s.target)) }
    }
    if (edge.includes("n")) {
      const s = snapAxis([out.y], targets.y, thrMm)
      if (s) { out.y += s.delta; out.h -= s.delta; lines.push(lineOf("y", s.target)) }
    }
  }

  badges.push({ xMm: out.x + out.w, yMm: out.y + out.h, text: `${fmt(out.w)} × ${fmt(out.h)} mm`, kind: "size" })
  return { rect: out, lines, badges }
}