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
import { smoothCanvasSkin, type BeautyPreset } from "./style"

// 自动取景目标：头高 63%、留白 8%。63% = 本店参考带 [0.63, 0.70] 的下限，
// 也是内核 preflight 建议修正值（爱印 480×640 实测目标 63.5%）—— 0.66 会把人头
// 放到带的中间，对本来就接近带的源图显得人太大（2026-10-21 店主反馈）。
export const AUTO_HEAD = 0.63
export const AUTO_TOP = 0.08
/** 缩放软范围：手动微调可以缩到 20%、放到 600%，越出母版的空白由底色补上。 */
export const ZOOM_MIN = 0.2
export const ZOOM_MAX = 6
/** 旋转可自由转满一圈，只做角度归一化；滑杆和手输的可视范围是 ±180°。 */
export const ROTATE_RANGE = 180
/** 旋转吸附点（度）：正立、横倒、倒立；吸附只是靠近时的助力，不是边界。 */
export const ROTATE_SNAP_ANGLES: readonly number[] = [0, -90, 90, 180]
export const ROTATE_SNAP_WINDOW = 1.5
/** 纸张安全边界相对画幅内缩比例（打印裁切留边）。 */
export const SAFE_INSET = 0.04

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

export type PhotoBg =
  | { mode: "solid"; color: string }
  | { mode: "gradient"; from: string; to: string; dir: "vertical" | "radial" }

export type PhotoResult = {
  uid: string
  handleId: string
  specId: string
  masterUrl: string
  master: PhotoMaster
  base: AutoCrop
  adjust: PhotoAdjust
  prepare: PrepareData
  bg: PhotoBg
  beautyPreset: BeautyPreset
  beautyStrength: number
}

export const DEFAULT_BG: PhotoBg = { mode: "solid", color: "#ffffff" }

export const DEFAULT_ADJUST: PhotoAdjust = { zoom: 1, dx: 0, dy: 0, rotation: 0 }

export function sameBg(a: PhotoBg, b: PhotoBg): boolean {
  if (a.mode !== b.mode) return false
  if (a.mode === "solid") return b.mode === "solid" && a.color === b.color
  return b.mode === "gradient" && a.from === b.from && a.to === b.to && a.dir === b.dir
}

function paintBackground(ctx: CanvasRenderingContext2D, bg: PhotoBg, width: number, height: number): void {
  if (bg.mode === "gradient") {
    const gradient = bg.dir === "radial"
      ? ctx.createRadialGradient(width / 2, height * 0.38, Math.min(width, height) * 0.08, width / 2, height / 2, Math.max(width, height) * 0.78)
      : ctx.createLinearGradient(0, 0, 0, height)
    gradient.addColorStop(0, bg.from)
    gradient.addColorStop(1, bg.to)
    ctx.fillStyle = gradient
  } else {
    ctx.fillStyle = bg.color
  }
  ctx.fillRect(0, 0, width, height)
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

/** 自动构图时把取景框收进母版；手动微调不再调用它，允许任意越界。 */
function fitFrameInMaster(
  masterW: number,
  masterH: number,
  aspect: number,
  fh: number,
  cx: number,
  cy: number,
): AutoCrop {
  if (!(masterW > 0 && masterH > 0 && aspect > 0 && fh > 0)) return { cx, cy, fh }
  const maxFh = Math.min(masterH, masterW / aspect)
  const fitH = Math.min(fh, maxFh)
  const fitW = fitH * aspect
  return {
    fh: fitH,
    cx: Math.min(Math.max(cx, fitW / 2), masterW - fitW / 2),
    cy: Math.min(Math.max(cy, fitH / 2), masterH - fitH / 2),
  }
}

/**
 * 初始取景：有头就按头高 63%、留白 8% 反推；认不出头就按人像包围盒的常规比例。
 * 传入目标宽高比时会把取景框夹进母版，避免自动构图一开始就露底；手动调整不受这个约束。
 */
export function autoCrop(master: PhotoMaster, aspect?: number): AutoCrop {
  const src = master.source
  if (src && src.head_px > 0) {
    const fh = src.head_px / AUTO_HEAD
    const cx = src.center_ratio * master.width
    const cy = src.crown_px - AUTO_TOP * fh + fh / 2
    return aspect && Number.isFinite(aspect)
      ? fitFrameInMaster(master.width, master.height, aspect, fh, cx, cy)
      : { cx, cy, fh }
  }
  const [x0, y0, x1, y1] = master.bbox
  const personH = Math.max(8, y1 - y0)
  const fh = personH / 0.72
  const cx = (x0 + x1) / 2
  const cy = y0 - 0.10 * fh + fh / 2
  return aspect && Number.isFinite(aspect)
    ? fitFrameInMaster(master.width, master.height, aspect, fh, cx, cy)
    : { cx, cy, fh }
}

export function retargetPhotoResult(
  result: PhotoResult,
  specId: string,
  target: { width: number; height: number },
): PhotoResult {
  const previous = result.prepare.target_size
  if (result.specId === specId && previous?.[0] === target.width && previous?.[1] === target.height) {
    return result
  }
  const aspect = target.width / Math.max(1, target.height)
  const previousAspect = previous ? previous[0] / Math.max(1, previous[1]) : null
  const sameAspect = previousAspect != null && Math.abs(previousAspect - aspect) < 1e-6
  return {
    ...result,
    specId,
    base: sameAspect ? result.base : autoCrop(result.master, aspect),
    adjust: sameAspect ? result.adjust : DEFAULT_ADJUST,
    prepare: { ...result.prepare, target_size: [target.width, target.height] },
  }
}

/**
 * 角度归一化到 (-180°, 180°]：137° 仍是 137°，-212° 变成 148°，540° 变成 180°。
 * 旋转手柄可以一直转，底层只保留一圈内的等价角度，避免数值无限增长。
 */
export function normalizeAngle(value: number): number {
  if (!Number.isFinite(value)) return 0
  let angle = value % 360
  if (angle > 180) angle -= 360
  else if (angle < -180) angle += 360
  // -180° 与 180° 是同一朝向，统一成 180°，避免同一个角度出现两种写法。
  if (Math.abs(angle + 180) < 1e-9) return 180
  return Math.abs(angle) < 1e-9 ? 0 : angle
}

export function cropFrame(
  base: AutoCrop,
  adjust: PhotoAdjust,
  size: { width: number; height: number },
  _master?: { width: number; height: number },
): CropFrame {
  const aspect = size.width / Math.max(1, size.height)
  const zoom = Math.min(Math.max(adjust.zoom, ZOOM_MIN), ZOOM_MAX)
  const rotation = normalizeAngle(adjust.rotation)
  // 组合顺序固定：先缩放取景框 → 再按 base.fh 为单位平移 → 再绕取景框中心旋转。
  // 预览、缩略图、导出、排版纸都走这一个入口，保证所见即所得。
  // 这里不再把框硬塞回母版：越界区域由画布先铺的底色补上，手动调整不受边界阻挡。
  const fh = base.fh / zoom
  return {
    cx: base.cx + adjust.dx * base.fh,
    cy: base.cy + adjust.dy * base.fh,
    fh,
    fw: fh * aspect,
    rotation,
  }
}

/**
 * 母版坐标 → 成品画布内的归一化坐标（0–1）。
 *
 * 落点必须与 drawComposition 的画布变换逐位一致，所以这里照抄它的变换链：
 *   translate(W/2, H/2) → rotate(rad) → scale(W/fw, H/fh) → translate(-cx, -cy)
 * 作用到母版点 (mx, my) 上，就是「先取相对取景框中心的偏移、按母版尺度拉伸、再旋转」。
 * canvas 的 y 轴向下，rotate 的矩阵是 [[cos, -sin], [sin, cos]]（顺时针为正），
 * 因此 x' = u·cos − v·sin、y' = u·sin + v·cos。sin 项的符号写反等于把旋转方向反过来
 * （镜像一次），旋转后发顶/下巴的读数就落在画面落点的对称位置上。
 * 取 W = fw、H = fh 的单位画布，scale 单位化、归一化也只剩除以 fw / fh。
 */
export function projectToView(frame: CropFrame, mx: number, my: number): { x: number; y: number } {
  const rad = (frame.rotation * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  const u = mx - frame.cx
  const v = my - frame.cy
  return {
    x: 0.5 + (u * cos - v * sin) / frame.fw,
    y: 0.5 + (u * sin + v * cos) / frame.fh,
  }
}

/** 成品画布内归一化坐标 → 母版坐标（projectToView 的逆运算：把画布旋转按 −rad 转回去）。 */
export function unprojectFromView(frame: CropFrame, x: number, y: number): { x: number; y: number } {
  const rad = (frame.rotation * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  const a = (x - 0.5) * frame.fw
  const b = (y - 0.5) * frame.fh
  const u = a * cos + b * sin
  const v = -a * sin + b * cos
  return { x: frame.cx + u, y: frame.cy + v }
}

export type GuideGeometry = {
  /** 发顶参考线经过点（画布归一化坐标） */
  crown: { x: number; y: number }
  /** 下巴参考线经过点 */
  chin: { x: number; y: number }
  /** 人脸中轴上的点（用于水平居中判定/吸附） */
  axis: { x: number; y: number }
}

/**
 * 以画布上的某一点为锚点缩放：缩放前后，鼠标下的那块像素尽量不动。
 * 会先按当前实际取景框求锚点，再迭代修正 dx/dy，旋转也参与换算；
 * 平移不再夹在某个范围内，缩到最小/最大或拖到很远都以光标为准。
 */
export function zoomAdjustAtPoint(
  base: AutoCrop,
  adjust: PhotoAdjust,
  size: { width: number; height: number },
  _master: { width: number; height: number } | undefined,
  px: number,
  py: number,
  nextZoom: number,
  headPx?: number,
): PhotoAdjust {
  const oldFrame = cropFrame(base, adjust, size)
  const anchor = unprojectFromView(oldFrame, px, py)
  let zoom = clampNumber(nextZoom, ZOOM_MIN, ZOOM_MAX)
  if (headPx && headPx > 0) {
    const exact = (AUTO_HEAD * base.fh) / headPx
    if (exact >= ZOOM_MIN && exact <= ZOOM_MAX && Math.abs(zoom - exact) / exact < 0.012) zoom = exact
  }
  const next: PhotoAdjust = { ...adjust, zoom }
  for (let i = 0; i < 3; i += 1) {
    const frame = cropFrame(base, next, size)
    const now = unprojectFromView(frame, px, py)
    next.dx += (anchor.x - now.x) / base.fh
    next.dy += (anchor.y - now.y) / base.fh
  }
  return next
}

function clampNumber(value: number, lo: number, hi: number): number {
  return Math.min(Math.max(value, lo), hi)
}

/** 旋转磁吸：靠近正立/横倒/倒立时吸住；alt 按住时临时关闭。范围只是吸附窗口，不是边界。 */
export function snapRotationAngle(value: number, enabled: boolean): { value: number; snapped: boolean } {
  const angle = normalizeAngle(value)
  if (!enabled) return { value: angle, snapped: false }
  for (const target of ROTATE_SNAP_ANGLES) {
    // 用归一化角差，-179.2° 也能吸到 180°（视觉上只差 0.8°）。
    if (Math.abs(normalizeAngle(angle - target)) <= ROTATE_SNAP_WINDOW) return { value: target, snapped: true }
  }
  return { value: angle, snapped: false }
}

export type TranslationSnap = {
  dx: number
  dy: number
  top: boolean
  chin: boolean
  axis: boolean
  hmid: boolean
}

/**
 * 平移吸附。全部按旋转后的投影位置判定：
 *   - 发顶/下巴贴自动构图目标（8% / 71% 留白带）；
 *   - 人脸中轴贴竖中线（修左右不居中）；
 *   - 人脸中心贴横中线（修上下不居中）。
 * `hysteresis` 为真时吸住半径放宽（10px → 6px），避免贴边抖动。
 */
export function snapTranslation(
  base: AutoCrop,
  adjust: PhotoAdjust,
  source: FramingSource | null,
  size: { width: number; height: number },
  view: { width: number; height: number },
  rawDx: number,
  rawDy: number,
  enabled: boolean,
  hysteresis = false,
): TranslationSnap {
  const result: TranslationSnap = { dx: rawDx, dy: rawDy, top: false, chin: false, axis: false, hmid: false }
  if (!enabled || !source || view.width < 2 || view.height < 2) return result
  const aspect = size.width / Math.max(1, size.height)
  const zoom = clampNumber(adjust.zoom, ZOOM_MIN, ZOOM_MAX)
  const fh = base.fh / zoom
  const fw = fh * aspect
  const rad = (normalizeAngle(adjust.rotation) * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  let cx = base.cx + rawDx * base.fh
  let cy = base.cy + rawDy * base.fh
  const faceX = source.center_ratio * source.width
  const project = (mx: number, my: number) => ({
    x: 0.5 + ((mx - cx) * cos + (my - cy) * sin) / fw,
    y: 0.5 + (-(mx - cx) * sin + (my - cy) * cos) / fh,
  })
  const vLimit = hysteresis ? 10 : 6
  const hLimit = hysteresis ? 10 : 6
  const useCx = Math.abs(cos) >= Math.abs(sin)

  // 纵向：发顶/下巴。
  const chinTarget = AUTO_TOP + AUTO_HEAD
  const crown = project(faceX, source.crown_px)
  const chin = project(faceX, source.chin_px)
  const topPx = Math.abs(crown.y - AUTO_TOP) * view.height
  const chinPx = Math.abs(chin.y - chinTarget) * view.height
  if (Math.min(topPx, chinPx) <= vLimit) {
    const isCrown = topPx <= chinPx
    const targetY = isCrown ? AUTO_TOP : chinTarget
    const delta = (isCrown ? crown.y : chin.y) - targetY
    if (useCx) cy += (delta * fh) / cos
    else cx -= (delta * fh) / sin
    result.top = isCrown
    result.chin = !isCrown
  }

  // 横向：人脸中轴 → 竖中线。
  const axisPoint = project(faceX, (source.crown_px + source.chin_px) / 2)
  const axisPx = Math.abs(axisPoint.x - 0.5) * view.width
  if (axisPx <= hLimit) {
    const delta = axisPoint.x - 0.5
    if (useCx) cx += (delta * fw) / cos
    else cy += (delta * fw) / sin
    result.axis = true
  }

  // 横向中线：人物中心 → 画面高度中线（没有贴发顶/下巴时才判定，避免互相抢）。
  if (!result.top && !result.chin) {
    const midPoint = project(faceX, (source.crown_px + source.chin_px) / 2)
    const midPx = Math.abs(midPoint.y - 0.5) * view.height
    if (midPx <= vLimit) {
      const delta = midPoint.y - 0.5
      if (useCx) cy += (delta * fh) / cos
      else cx -= (delta * fh) / sin
      result.hmid = true
    }
  }

  result.dx = rawDx + (cx - (base.cx + rawDx * base.fh)) / base.fh
  result.dy = rawDy + (cy - (base.cy + rawDy * base.fh)) / base.fh
  return result
}

export function guideGeometry(frame: CropFrame, source: FramingSource | null): GuideGeometry | null {
  if (!source || frame.fh <= 0 || frame.fw <= 0) return null
  const cx = source.center_ratio * source.width
  const midY = (source.crown_px + source.chin_px) / 2
  return {
    crown: projectToView(frame, cx, source.crown_px),
    chin: projectToView(frame, cx, source.chin_px),
    axis: projectToView(frame, cx, midY),
  }
}

export function cropMetrics(frame: CropFrame, source: FramingSource | null): CropMetrics | null {
  if (!source || frame.fh <= 0 || frame.fw <= 0) return null
  const guide = guideGeometry(frame, source)
  if (!guide) return null
  // 任意角度旋转都按画面竖直方向投影；超过 90° 时发顶可能跑到下巴下方，
  // 头高取绝对值、留白取更靠上的那条线，指标才不会变成负数。
  return {
    head_ratio: Math.abs(guide.chin.y - guide.crown.y),
    top_ratio: Math.min(guide.crown.y, guide.chin.y),
    center_ratio: guide.axis.x,
  }
}

type Point = { x: number; y: number }

function axesOfPolygon(polygon: Point[]): Point[] {
  const axes: Point[] = []
  for (let i = 0; i < polygon.length; i += 1) {
    const a = polygon[i]
    const b = polygon[(i + 1) % polygon.length]
    axes.push({ x: -(b.y - a.y), y: b.x - a.x })
  }
  return axes
}

function projectOnAxis(polygon: Point[], axis: Point): [number, number] {
  let min = Infinity
  let max = -Infinity
  for (const point of polygon) {
    const value = point.x * axis.x + point.y * axis.y
    if (value < min) min = value
    if (value > max) max = value
  }
  return [min, max]
}

/** 凸多边形与轴对齐矩形的相交判定（分离轴定理）。 */
function polygonsIntersect(a: Point[], b: Point[]): boolean {
  for (const axis of [...axesOfPolygon(a), ...axesOfPolygon(b)]) {
    if (axis.x === 0 && axis.y === 0) continue
    const [aMin, aMax] = projectOnAxis(a, axis)
    const [bMin, bMax] = projectOnAxis(b, axis)
    if (aMax < bMin || bMax < aMin) return false
  }
  return true
}

export type FrameCoverage = {
  /** 取景框已越出母版：预览/导出用所选底色补满越界区域 */
  frameOut: boolean
  /** 人物包围盒完全不在画面内：导出会是空白页 */
  blank: boolean
  /** 按目标输出像素折算的有效分辨率（dpi） */
  effectiveDpi: number | null
}

/** 越界与清晰度提示的计算入口：只用来提示，不参与几何裁剪。 */
export function frameCoverage(
  frame: CropFrame,
  master: { width: number; height: number; bbox: [number, number, number, number] },
  output: { width: number; height: number },
  dpi: number,
): FrameCoverage {
  const rad = (frame.rotation * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  const hx = frame.fw / 2
  const hy = frame.fh / 2
  const corners: Point[] = [
    { x: frame.cx + hx * cos - hy * sin, y: frame.cy + hx * sin + hy * cos },
    { x: frame.cx - hx * cos - hy * sin, y: frame.cy - hx * sin + hy * cos },
    { x: frame.cx - hx * cos + hy * sin, y: frame.cy - hx * sin - hy * cos },
    { x: frame.cx + hx * cos + hy * sin, y: frame.cy + hx * sin - hy * cos },
  ]
  const frameOut = corners.some((point) => point.x < -0.5
    || point.x > master.width + 0.5
    || point.y < -0.5
    || point.y > master.height + 0.5)
  const [x0, y0, x1, y1] = master.bbox
  const hasBox = x1 > x0 && y1 > y0
  const person: Point[] = hasBox
    ? [
        projectToView(frame, x0, y0),
        projectToView(frame, x1, y0),
        projectToView(frame, x1, y1),
        projectToView(frame, x0, y1),
      ]
    : []
  const blank = person.length > 0 && !polygonsIntersect(person, [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ])
  const effectiveDpi = frame.fw > 0 && output.width > 0 && dpi > 0
    ? (dpi * frame.fw) / output.width
    : null
  return { frameOut, blank, effectiveDpi }
}

export function drawComposition(
  canvas: HTMLCanvasElement,
  master: CanvasImageSource,
  frame: CropFrame,
  bg: PhotoBg,
): void {
  const ctx = canvas.getContext("2d")
  if (!ctx || canvas.width < 2 || canvas.height < 2) return
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  paintBackground(ctx, bg, canvas.width, canvas.height)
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
  bg: PhotoBg,
  beautyStrength = 0,
): HTMLCanvasElement {
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(2, Math.round(size.width))
  canvas.height = Math.max(2, Math.round(size.height))
  drawComposition(canvas, master, frame, bg)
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
