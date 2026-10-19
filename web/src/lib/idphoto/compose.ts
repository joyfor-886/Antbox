/*
 * compose.ts —— 在「全分辨率透明母版」上做取景。
 *
 * 内核 `prepare` 只抠一次像，返回未裁切的 RGBA 母版和源图头部几何；这里负责：
 *   - 按参考目标算初始取景框（头高 66%、留白 8%）；
 *   - 把缩放/平移/旋转叠加到初始框上；
 *   - 预览和导出用同一套几何，保证所见即所得。
 *
 * 取景框的宽由目标画幅比例决定，左右不再受「头宽」影响（披肩发会把头宽量偏）。
 */
import type { FramingJudgement, FramingReference, FramingSource } from "./framing"
import { foundSource } from "./framing"
import { smoothCanvasSkin } from "./style"

export const AUTO_HEAD = 0.66
export const AUTO_TOP = 0.08
export const ZOOM_MIN = 0.55
export const ZOOM_MAX = 1.4
export const ROTATE_LIMIT = 15

export type PhotoMaster = {
  source: FramingSource | null
  bbox: [number, number, number, number]
  width: number
  height: number
  reference: FramingReference
  known: boolean
}

export type PrepareData = {
  image: { id: string; previewUrl?: string; bytes?: number; mime?: string }
  framing: FramingJudgement & { band?: { head: number[]; top: number[] } }
  head: FramingSource | { found: false }
  blur: {
    passes: boolean
    issues: { code: string; text: string }[]
    values: { long_side: number; sharp: number; noise: number }
    region: string
    used_head: boolean
  }
  reference: FramingReference
  target_size: [number, number] | null
  width: number
  height: number
  bbox: number[]
  person_h: number
}

export type AutoCrop = { cx: number; cy: number; fh: number }
export type PhotoAdjust = { zoom: number; dx: number; dy: number; rotation: number }
export type CropFrame = { cx: number; cy: number; fh: number; fw: number; rotation: number }
export type CropMetrics = { head_ratio: number; top_ratio: number; center_ratio: number }

export const DEFAULT_ADJUST: PhotoAdjust = { zoom: 1, dx: 0, dy: 0, rotation: 0 }

const BG_RGB: Record<string, string> = {
  white: "#ffffff",
  blue: "#438edb",
  red: "#d40000",
  darkblue: "#003c82",
  darkred: "#9b1114",
  gray: "#c8c8c8",
}

export function bgColor(token: string): string {
  const key = token.toLowerCase()
  if (BG_RGB[key]) return BG_RGB[key]
  if (/^#[0-9a-f]{6}$/i.test(key)) return key
  return BG_RGB.white
}

export function masterOf(data: PrepareData): PhotoMaster {
  const source = foundSource(data.framing.source) ?? foundSource(data.head)
  const bbox = data.bbox
  return {
    source,
    bbox: [
      Number(bbox[0] ?? 0),
      Number(bbox[1] ?? 0),
      Number(bbox[2] ?? data.width),
      Number(bbox[3] ?? data.height),
    ],
    width: data.width,
    height: data.height,
    reference: data.reference,
    known: data.framing.known,
  }
}

/** 初始取景：有头就按头高 66%、留白 8% 反推；认不出头就按人像包围盒的常规比例。 */
export function autoCrop(master: PhotoMaster): AutoCrop {
  const src = master.source
  if (src && src.head_px > 0) {
    const fh = src.head_px / AUTO_HEAD
    return {
      cx: src.center_ratio * master.width,
      cy: src.crown_px - AUTO_TOP * fh + fh / 2,
      fh,
    }
  }
  const [x0, y0, x1, y1] = master.bbox
  const personH = Math.max(8, y1 - y0)
  const fh = personH / 0.72
  return {
    cx: (x0 + x1) / 2,
    cy: y0 - 0.10 * fh + fh / 2,
    fh,
  }
}

export function cropFrame(
  base: AutoCrop,
  adjust: PhotoAdjust,
  size: { width: number; height: number },
): CropFrame {
  const aspect = size.width / Math.max(1, size.height)
  const zoom = Math.min(Math.max(adjust.zoom, ZOOM_MIN), ZOOM_MAX)
  const fh = base.fh / zoom
  return {
    cx: base.cx + adjust.dx * base.fh,
    cy: base.cy + adjust.dy * base.fh,
    fh,
    fw: fh * aspect,
    rotation: Math.min(Math.max(adjust.rotation, -ROTATE_LIMIT), ROTATE_LIMIT),
  }
}

export function cropMetrics(frame: CropFrame, source: FramingSource | null): CropMetrics | null {
  if (!source || frame.fh <= 0 || frame.fw <= 0) return null
  return {
    head_ratio: source.head_px / frame.fh,
    top_ratio: (source.crown_px - (frame.cy - frame.fh / 2)) / frame.fh,
    center_ratio: (source.center_ratio * source.width - (frame.cx - frame.fw / 2)) / frame.fw,
  }
}

export function drawComposition(
  canvas: HTMLCanvasElement,
  master: CanvasImageSource,
  frame: CropFrame,
  color: string,
): void {
  const ctx = canvas.getContext("2d")
  if (!ctx || canvas.width < 2 || canvas.height < 2) return
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.fillStyle = color
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const sx = canvas.width / frame.fw
  const sy = canvas.height / frame.fh
  const rad = (frame.rotation * Math.PI) / 180
  ctx.translate(canvas.width / 2, canvas.height / 2)
  ctx.rotate(rad)
  ctx.scale(sx, sy)
  ctx.translate(-frame.cx, -frame.cy)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = "high"
  ctx.drawImage(master, 0, 0)
  ctx.restore()
}

export function renderComposition(
  master: CanvasImageSource,
  frame: CropFrame,
  size: { width: number; height: number },
  color: string,
  beautyStrength = 0,
): HTMLCanvasElement {
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(2, Math.round(size.width))
  canvas.height = Math.max(2, Math.round(size.height))
  drawComposition(canvas, master, frame, color)
  if (beautyStrength > 0) smoothCanvasSkin(canvas, beautyStrength)
  return canvas
}

export function canvasDataUrl(canvas: HTMLCanvasElement): string {
  return canvas.toDataURL("image/jpeg", 0.98)
}

const masterCache = new Map<string, Promise<HTMLImageElement>>()
const MAX_MASTERS = 6

export function loadMaster(url: string): Promise<HTMLImageElement> {
  const hit = masterCache.get(url)
  if (hit) return hit
  const promise = new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = "anonymous"
    img.onload = () => resolve(img)
    img.onerror = () => {
      masterCache.delete(url)
      reject(new Error("取不回抠像母版，重新生成这张照片"))
    }
    img.src = url
  })
  masterCache.set(url, promise)
  if (masterCache.size > MAX_MASTERS) {
    const oldest = masterCache.keys().next().value
    if (oldest && oldest !== url) masterCache.delete(oldest)
  }
  return promise
}

export function downloadBlob(blob: Blob, filename: string): void {
  const href = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = href
  a.download = filename
  a.rel = "noopener"
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(href), 10_000)
}
