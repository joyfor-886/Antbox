/*
 * 批量套打 · 底图识别契约（与 kernel/capabilities/batch.py 冻结形状一致）。
 * 坐标一律是内核解码后的像素；页面按 template.widthMm / width 换算成 mm。
 * 识别结果只是建议：画候选框、给磁吸目标、给绑定建议，不自动改模板。
 */
export const CAP_DETECT_SLOTS = "toolbox.batch.detect_slots@1"
export const CAP_DETECT_LABELS = "toolbox.batch.detect_labels@1"

export type DetectedSlotType = "underline" | "cell" | "box"

export type DetectedSlot = {
  x: number
  y: number
  w: number
  h: number
  type: DetectedSlotType
  confidence: number
  /** 几何建议类别：竖长空框→photo，其余→text；页面可改 */
  field_type?: "text" | "photo"
  /** 最近标签文字（左邻/上邻），无则 null */
  label?: string | null
  /** 标签别名匹配或照片列启发预绑的列；只建议 */
  column?: string | null
  font?: DetectedFont | null
  fontSizePx?: number | null
}

export type DetectSlotsResponse = {
  width: number
  height: number
  slots: DetectedSlot[]
  count: number
  /** 全量 OCR 标签（未挂到载入点的在页面侧补成「标签」候选） */
  labels?: DetectedLabel[]
  engine?: string
}

export type DetectedFont = { key: string; label: string; css: string; score: number }

export type DetectedLabel = {
  text: string
  x: number
  y: number
  w: number
  h: number
  fontSizePx: number
  font: DetectedFont | null
  column: string | null
  confidence: number
}

export type DetectLabelsResponse = {
  width: number
  height: number
  engine: string
  labels: DetectedLabel[]
  count: number
}

export const SLOT_TYPE_LABEL: Record<DetectedSlotType, string> = {
  underline: "填空线",
  cell: "表格格",
  box: "空白框",
}

/** 像素框 → mm 框（按底图宽与模板宽的比例；底图与模板比例一致时高度同比例）。 */
export function pxToMmRect(r: { x: number; y: number; w: number; h: number }, pxWidth: number, mmWidth: number) {
  const k = mmWidth / pxWidth
  return { x: r.x * k, y: r.y * k, w: r.w * k, h: r.h * k }
}

/** 像素字高 → pt：px → mm → pt（1pt = 25.4/72 mm），半磅取整。 */
export function pxHeightToPt(px: number, pxWidth: number, mmWidth: number): number {
  const mm = px * (mmWidth / pxWidth)
  return Math.round((mm / 25.4) * 72 * 2) / 2
}