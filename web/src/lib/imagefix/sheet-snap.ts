/*
 * 打印排版的磁吸参考线：复用批量套打的智能参考线引擎（lib/batch/guides）。
 * 元素坐标是「纸张百分比」，引擎吃 mm —— 换算集中在这一层。
 * 旋转元素按屏幕 AABB 参与吸附；缩放只吸旋转象限对应的那条真正在动的屏幕边，
 * 任意角度缩放不吸（边不在轴上，吸了反而错）。按住 Alt 临时关闭由预览层传入 enabled。
 */
import {
  collectRectTargets, snapMoveRects, SNAP_SCREEN_PX,
  type AxisTargets, type GuideBadge, type GuideLine,
} from "../batch/guides"
import type { RectMm } from "../batch/layout"

import { clampWidth, fontSizePct, imageHeightPct, type SheetItem } from "./sheet-layout"

export type SheetAspect = { w: number; h: number } | null
export type SheetSnap = { lines: GuideLine[]; badges: GuideBadge[] }

/** 元素高度（% of 纸高）：图片按像素比，文字按字号估（与预览同一口径）。 */
export function sheetHeightPct(item: SheetItem, paperW: number, paperH: number, aspect: SheetAspect): number {
  if (item.kind === "image") {
    return aspect ? imageHeightPct(item.w, paperW, paperH, aspect.w, aspect.h) : item.w
  }
  return fontSizePct(item.fontSize ?? 12, paperH) * 1.35
}

/** 元素本地框（mm，未旋转）。 */
export function sheetRectMm(item: SheetItem, paperW: number, paperH: number, aspect: SheetAspect): RectMm {
  return {
    x: (item.x / 100) * paperW,
    y: (item.y / 100) * paperH,
    w: (item.w / 100) * paperW,
    h: (sheetHeightPct(item, paperW, paperH, aspect) / 100) * paperH,
  }
}

/** 旋转后的屏幕包围盒（mm）—— 吸附目标与吸附判定都用它，所见即所吸。 */
export function sheetAabbMm(item: SheetItem, paperW: number, paperH: number, aspect: SheetAspect): RectMm {
  const r = sheetRectMm(item, paperW, paperH, aspect)
  const cx = r.x + r.w / 2
  const cy = r.y + r.h / 2
  const rad = (item.rot * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const [dx, dy] of [[-r.w / 2, -r.h / 2], [r.w / 2, -r.h / 2], [r.w / 2, r.h / 2], [-r.w / 2, r.h / 2]]) {
    const px = cx + dx * cos - dy * sin
    const py = cy + dx * sin + dy * cos
    x0 = Math.min(x0, px); x1 = Math.max(x1, px)
    y0 = Math.min(y0, py); y1 = Math.max(y1, py)
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

/** 吸附目标：纸边/纸中线 + 边距四边 + 其他元素的边/中线（旋转元素用 AABB）。 */
export function collectSheetTargets(
  items: SheetItem[],
  paperW: number,
  paperH: number,
  marginMm: number,
  aspectOf: (item: SheetItem) => SheetAspect,
  excludeId: string,
): { targets: AxisTargets; others: RectMm[] } {
  const others: RectMm[] = []
  const rects = items
    .filter((it) => it.id !== excludeId)
    .map((it) => {
      const aabb = sheetAabbMm(it, paperW, paperH, aspectOf(it))
      others.push(aabb)
      return { ...aabb, id: it.id, label: it.kind === "image" ? "图片" : "文字" }
    })
  return { targets: collectRectTargets({ widthMm: paperW, heightMm: paperH }, rects, new Set([excludeId]), marginMm), others }
}

/** 屏幕 4px 手感换算成 mm（纸面等比渲染，横纵 pxPerMm 相同）。 */
export function sheetThrMm(rectWpx: number, paperW: number): number {
  return rectWpx > 0 ? (SNAP_SCREEN_PX * paperW) / rectWpx : 0
}

const fmt = (n: number): string => (Math.round(n * 10) / 10).toFixed(1)

/** 移动吸附：输入未吸附的位移（%），返回吸过的左上角（%）+ 参考线/标注（mm）。 */
export function snapSheetMove(opts: {
  item: SheetItem
  dxPct: number
  dyPct: number
  paperW: number
  paperH: number
  rectWpx: number
  targets: AxisTargets
  others: RectMm[]
  aspect: SheetAspect
  enabled: boolean
}): { x: number; y: number } & SheetSnap {
  const { item, dxPct, dyPct, paperW, paperH, rectWpx, targets, others, aspect, enabled } = opts
  const res = snapMoveRects(
    sheetAabbMm(item, paperW, paperH, aspect),
    (dxPct / 100) * paperW,
    (dyPct / 100) * paperH,
    targets,
    sheetThrMm(rectWpx, paperW),
    enabled,
    others,
  )
  return {
    x: item.x + (res.dx / paperW) * 100,
    y: item.y + (res.dy / paperH) * 100,
    lines: res.lines,
    badges: res.badges,
  }
}

/** 缩放时真正在动的那条屏幕边 = base + slope × 宽(mm)。
 * 宽度变化会带着中心与按比例的高度一起动，所以斜率不是 1（rot90 图片是 (k+1)/2）。 */
function movingEdge(item: SheetItem, paperW: number, paperH: number, aspect: SheetAspect):
  { axis: "x" | "y"; base: number; slope: number } | null {
  const norm = ((item.rot % 360) + 360) % 360
  const quad = [0, 90, 180, 270].find((q) => Math.min(Math.abs(norm - q), Math.abs(norm - q - 360)) < 0.5)
  if (quad === undefined) return null
  const r = sheetRectMm(item, paperW, paperH, aspect)
  if (quad === 0 || quad === 180) return { axis: "x", base: r.x, slope: 1 }
  if (item.kind === "image") {
    const k = aspect && aspect.w > 0 ? aspect.h / aspect.w : 1
    return quad === 90
      ? { axis: "y", base: r.y, slope: (k + 1) / 2 }
      : { axis: "y", base: r.y, slope: (k - 1) / 2 }
  }
  const half = r.h / 2
  return quad === 90
    ? { axis: "y", base: r.y + half, slope: 0.5 }
    : { axis: "y", base: r.y + half, slope: -0.5 }
}

/** 缩放吸附：只吸正在动的那条屏幕边；返回吸过的宽度（%）+ 参考线/尺寸标注。 */
export function snapSheetResize(opts: {
  item: SheetItem
  wPct: number
  paperW: number
  paperH: number
  rectWpx: number
  targets: AxisTargets
  aspect: SheetAspect
  enabled: boolean
}): { w: number } & SheetSnap {
  const { item, wPct, paperW, paperH, rectWpx, targets, aspect, enabled } = opts
  const sizeBadge = (w: number): GuideBadge => {
    const aabb = sheetAabbMm({ ...item, w }, paperW, paperH, aspect)
    const hMm = (sheetHeightPct({ ...item, w }, paperW, paperH, aspect) / 100) * paperH
    return { xMm: aabb.x + aabb.w, yMm: aabb.y + aabb.h, text: `${fmt((w / 100) * paperW)} × ${fmt(hMm)} mm`, kind: "size" }
  }
  const edge = movingEdge(item, paperW, paperH, aspect)
  if (!edge || !enabled || Math.abs(edge.slope) < 1e-6) return { w: wPct, lines: [], badges: [sizeBadge(wPct)] }
  const thr = sheetThrMm(rectWpx, paperW)
  const value = edge.base + edge.slope * ((wPct / 100) * paperW)
  const list = edge.axis === "x" ? targets.x : targets.y
  let best: { pos: number; kind: GuideLine["kind"]; label: string } | null = null
  let bestDist = thr
  for (const t of list) {
    const dist = Math.abs(t.pos - value)
    if (dist < bestDist) { bestDist = dist; best = t }
  }
  if (!best) return { w: wPct, lines: [], badges: [sizeBadge(wPct)] }
  const wMm = (best.pos - edge.base) / edge.slope
  const w = clampWidth((wMm / paperW) * 100)
  return {
    w,
    lines: [{ axis: edge.axis, pos: best.pos, kind: best.kind, label: best.label }],
    badges: [sizeBadge(w)],
  }
}