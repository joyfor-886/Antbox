/*
 * 画布多选几何：旋转后外接框、框选相交、对齐、等距。
 * 全部按 mm 计算；页面只负责把结果写回字段并做页面内钳制。
 */
import type { BatchTemplateField } from "./types"

export type RectMm = { x: number; y: number; w: number; h: number }
export type AlignMode = "left" | "hcenter" | "right" | "top" | "vcenter" | "bottom"

export function fieldAabbMm(f: BatchTemplateField): RectMm {
  const cx = f.xMm + f.wMm / 2
  const cy = f.yMm + f.hMm / 2
  const rx = f.wMm / 2
  const ry = f.hMm / 2
  const rad = (f.rotationDeg * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  const xs: number[] = []
  const ys: number[] = []
  for (const [lx, ly] of [[-rx, -ry], [rx, -ry], [rx, ry], [-rx, ry]] as const) {
    xs.push(cx + lx * cos - ly * sin)
    ys.push(cy + lx * sin + ly * cos)
  }
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
}

export function unionAabb(fields: BatchTemplateField[]): RectMm | null {
  if (!fields.length) return null
  const boxes = fields.map(fieldAabbMm)
  const x = Math.min(...boxes.map((b) => b.x))
  const y = Math.min(...boxes.map((b) => b.y))
  const r = Math.max(...boxes.map((b) => b.x + b.w))
  const btm = Math.max(...boxes.map((b) => b.y + b.h))
  return { x, y, w: r - x, h: btm - y }
}

export function rectsIntersect(a: RectMm, b: RectMm): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

export function alignPositions(fields: BatchTemplateField[], mode: AlignMode): Record<string, { xMm: number; yMm: number }> {
  const union = unionAabb(fields)
  if (!union || fields.length < 2) return {}
  const out: Record<string, { xMm: number; yMm: number }> = {}
  for (const f of fields) {
    const box = fieldAabbMm(f)
    let dx = 0
    let dy = 0
    if (mode === "left") dx = union.x - box.x
    else if (mode === "hcenter") dx = union.x + union.w / 2 - (box.x + box.w / 2)
    else if (mode === "right") dx = union.x + union.w - (box.x + box.w)
    else if (mode === "top") dy = union.y - box.y
    else if (mode === "vcenter") dy = union.y + union.h / 2 - (box.y + box.h / 2)
    else if (mode === "bottom") dy = union.y + union.h - (box.y + box.h)
    out[f.id] = { xMm: f.xMm + dx, yMm: f.yMm + dy }
  }
  return out
}

export function distributePositions(fields: BatchTemplateField[], axis: "h" | "v"): Record<string, { xMm: number; yMm: number }> {
  if (fields.length < 3) return {}
  const boxes = fields.map((f) => ({ f, box: fieldAabbMm(f) }))
  const key = axis === "h" ? "x" : "y"
  const size = axis === "h" ? "w" : "h"
  boxes.sort((a, b) => (a.box[key] + a.box[size] / 2) - (b.box[key] + b.box[size] / 2))
  const first = boxes[0]
  const last = boxes[boxes.length - 1]
  const start = first.box[key]
  const end = last.box[key] + last.box[size]
  const total = boxes.reduce((sum, item) => sum + item.box[size], 0)
  const gap = (end - start - total) / (boxes.length - 1)
  const out: Record<string, { xMm: number; yMm: number }> = {}
  let cursor = start
  boxes.forEach(({ f, box }, index) => {
    let offset = 0
    if (index > 0 && index < boxes.length - 1) offset = cursor - box[key]
    out[f.id] = axis === "h" ? { xMm: f.xMm + offset, yMm: f.yMm } : { xMm: f.xMm, yMm: f.yMm + offset }
    cursor += box[size] + gap
  })
  return out
}
