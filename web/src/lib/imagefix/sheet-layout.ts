/**
 * 自由排版模型：一张纸上的若干元素（图片 / 文字）。
 *
 * 坐标系一律用**纸张的百分比**（x/y 是元素左上角，w 是元素宽度）；旋转以元素中心为轴，
 * 单位是**度**（0–359.9）：画布上可以直接拖动旋转，按钮/快捷键按 90° 步进。
 * 这样预览（DOM）、打印（HTML）、导出（canvas@300dpi）三处可共用同一组数，不会各算各的。
 *
 * 页面没有自定义版面时是 `null`（= 自动档：按边距与缩放居中放一张成品）；
 * 用户第一次拖动/加元素时，用当时的自动几何物化成一条 image 元素，之后就走元素列表。
 */
/** 角度（度）。0–360，保留一位小数 —— 拖动旋转与 90° 步进共用同一个字段。 */
export type SheetRot = number

export type SheetItem = {
  id: string
  kind: "image" | "text"
  /** kind=image：取自哪一页的成品（ScanPage.uid） */
  pageUid?: string
  /** kind=text：文字内容 */
  text?: string
  /** kind=text：字号（pt，物理单位，与纸张尺寸无关） */
  fontSize?: number
  /** 左上角，% of paper */
  x: number
  y: number
  /** 宽度，% of paper；图片高度按原比例推出，文字高度由行数决定 */
  w: number
  rot: SheetRot
}

export const ROT_STEPS: SheetRot[] = [0, 90, 180, 270]

/** 归一化到 [0, 360) 并保留一位小数。 */
export function normRot(deg: number): SheetRot {
  if (!Number.isFinite(deg)) return 0
  const v = ((deg % 360) + 360) % 360
  return Math.round(v * 10) / 10
}

/** 按钮/快捷键：+90° 步进（对任意拖动角度也成立）。 */
export function nextRot(rot: SheetRot): SheetRot {
  return normRot(Math.round((Number(rot) || 0) / 90) * 90 + 90)
}

/** 拖动旋转的吸附：离 0/90/180/270 不到 4° 就吸过去，其他角度保留 0.1° 精度。 */
export function snapRot(deg: number): SheetRot {
  const v = normRot(deg)
  const near = Math.round(v / 90) * 90
  const delta = Math.abs(v - near)
  return delta <= 4 ? normRot(near) : v
}

/** 图片在纸上的高度（% of paper 高）：按像素长宽比换算。 */
export function imageHeightPct(widthPct: number, paperW: number, paperH: number, srcW: number, srcH: number): number {
  if (!(srcW > 0 && srcH > 0)) return widthPct
  const widthMm = (widthPct / 100) * paperW
  const heightMm = widthMm * (srcH / srcW)
  return (heightMm / paperH) * 100
}

/** 拖动时的防丢护栏：元素中心不能被拖出纸面（可以出血一部分，打印时按纸裁）。 */
export function clampItemPos(x: number, y: number, w: number, h: number): { x: number; y: number } {
  const cx = clamp(x + w / 2, 0, 100)
  const cy = clamp(y + h / 2, 0, 100)
  return { x: cx - w / 2, y: cy - h / 2 }
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}

/** 宽度护栏：太小点不中、太大失去意义。 */
export const ITEM_W_MIN = 4
export const ITEM_W_MAX = 400

export function clampWidth(w: number): number {
  return clamp(Number.isFinite(w) ? w : 50, ITEM_W_MIN, ITEM_W_MAX)
}

/** 字号（pt）→ 占纸高的百分比，供预览用容器单位渲染。1pt = 25.4/72 mm。 */
export function fontSizePct(pt: number, paperHmm: number): number {
  const safePt = clamp(Number.isFinite(pt) ? pt : 12, 6, 200)
  return ((safePt * 25.4) / 72 / paperHmm) * 100
}

export const FONT_MIN_PT = 6
export const FONT_MAX_PT = 200

/**
 * 自动档 → 初始元素列表：按「边距内 contain 居中」把成品物化成一个 image 元素。
 * 之后它可被拖动/缩放/旋转，语义和手排的元素完全一样。
 */
export function materializeAuto(opts: {
  pageUid: string
  paperW: number
  paperH: number
  marginMm: number
  scale: number
  srcW: number
  srcH: number
}): SheetItem[] {
  const { pageUid, paperW, paperH, marginMm, scale, srcW, srcH } = opts
  const boxW = Math.max(1, paperW - 2 * marginMm)
  const boxH = Math.max(1, paperH - 2 * marginMm)
  const s = clamp(Number.isFinite(scale) ? scale : 1, 0.25, 2)
  // 100% = 边距内 contain（单位全部换成 mm，别再拿像素比毫米）
  const aspect = srcH / srcW
  const wMm = Math.min(boxW, boxH / aspect) * s
  const hMm = wMm * aspect
  const wPct = (wMm / paperW) * 100
  const hPct = (hMm / paperH) * 100
  return [{
    id: `img-${pageUid}`,
    kind: "image",
    pageUid,
    x: (100 - wPct) / 2,
    y: (100 - hPct) / 2,
    w: wPct,
    rot: 0,
  }]
}

let seq = 0
export function newItemId(prefix: string): string {
  seq += 1
  return `${prefix}-${Date.now().toString(36)}-${seq}`
}
