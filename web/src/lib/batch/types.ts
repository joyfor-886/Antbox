/*
 * 批量套打模板模型（v1）：页面尺寸、底图、可变字段。
 * 所有坐标/尺寸用 mm 存；预览用 CSS mm，成品按 300dpi 重绘。
 */
export type BatchFieldType = "text" | "photo"
export type BatchAlign = "left" | "center" | "right"
export type BatchVAlign = "top" | "middle" | "bottom"

export type BatchTemplateField = {
  id: string
  type: BatchFieldType
  /** 用户看到的字段名；缺省回退到内部 key（兼容旧模板） */
  label?: string
  /** 内部唯一标识：数据映射用，改名不变。 */
  key: string
  xMm: number
  yMm: number
  wMm: number
  hMm: number
  rotationDeg: number
  opacity: number
  fontFamily: string
  fontSizePt: number
  fontWeight: number
  color: string
  align: BatchAlign
  valign: BatchVAlign
  lineHeight: number
  /** 照片：cover 裁切 / contain 留白 */
  fit: "cover" | "contain"
  radiusMm: number
  /** 照片角样式：圆角 / 斜角；缺省按圆角（兼容旧模板） */
  cornerStyle?: "round" | "bevel"
}

export type BatchTemplate = {
  version: 1
  id: string
  name: string
  widthMm: number
  heightMm: number
  bleedMm: number
  fields: BatchTemplateField[]
}

export const BATCH_FONT_STACK = '"PingFang SC", "Microsoft YaHei", "Noto Sans SC", sans-serif'

function nextId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

export function createTemplate(): BatchTemplate {
  return {
    version: 1,
    id: nextId("tpl-"),
    name: "未命名模板",
    // CR80 工作证常见尺寸；全场景由用户自己改
    widthMm: 85.6,
    heightMm: 54,
    bleedMm: 2,
    fields: [],
  }
}

const TEXT_KEY_CANDIDATES = ["name", "dept", "title", "id", "class", "phone"]

/** 取一个当前模板未占用的数据 key：文字优先 name/dept/…，照片 photo/photo2/… */
export function nextFieldKey(type: BatchFieldType, fields: BatchTemplateField[]): string {
  const used = new Set(fields.map((f) => f.key))
  if (type === "text") {
    for (const key of TEXT_KEY_CANDIDATES) {
      if (!used.has(key)) return key
    }
    let n = 1
    while (used.has(`text${n}`)) n += 1
    return `text${n}`
  }
  if (!used.has("photo")) return "photo"
  let n = 2
  while (used.has(`photo${n}`)) n += 1
  return `photo${n}`
}

/** 用户手改 key 时也保持唯一；重复就自动加序号。 */
export function uniqueFieldKey(raw: string, fields: BatchTemplateField[], excludeId: string): string {
  const base = raw.trim() || "field"
  const used = new Set(fields.filter((f) => f.id !== excludeId).map((f) => f.key))
  if (!used.has(base)) return base
  let n = 2
  while (used.has(`${base}${n}`)) n += 1
  return `${base}${n}`
}

/** 用户看到的字段名；旧模板没存 label 时退回 key。 */
export function fieldLabel(f: BatchTemplateField): string {
  return (f.label ?? "").trim() || f.key
}

export function nextFieldLabel(type: BatchFieldType, fields: BatchTemplateField[]): string {
  const prefix = type === "text" ? "文本 " : "图片 "
  const used = new Set(fields.map(fieldLabel))
  let n = fields.filter((f) => f.type === type).length + 1
  while (used.has(`${prefix}${n}`)) n += 1
  return `${prefix}${n}`
}

export function uniqueFieldLabel(raw: string, fields: BatchTemplateField[], excludeId: string): string {
  const base = raw.trim()
  if (!base) return base
  const used = new Set(fields.filter((f) => f.id !== excludeId).map(fieldLabel))
  if (!used.has(base)) return base
  let n = 2
  while (used.has(`${base} ${n}`)) n += 1
  return `${base} ${n}`
}

/** 旧模板里可能有多条同 key 字段：载入时按出现顺序补成唯一 key。 */
export function normalizeFieldKeys(tpl: BatchTemplate): BatchTemplate {
  const seen: BatchTemplateField[] = []
  let changed = false
  const fields = tpl.fields.map((f) => {
    let key = f.key.trim()
    if (!key || seen.some((x) => x.key === key)) {
      key = nextFieldKey(f.type, seen)
      changed = true
    }
    const baseLabel = (f.label ?? "").trim() || key
    const label = uniqueFieldLabel(baseLabel, seen.map((x) => ({ ...x, label: fieldLabel(x) })), f.id)
    if (key !== f.key || label !== f.label) changed = true
    const next = { ...f, key, label }
    seen.push(next)
    return next
  })
  return changed ? { ...tpl, fields } : tpl
}

export function createField(type: BatchFieldType, tpl: BatchTemplate, existing: BatchTemplateField[] = []): BatchTemplateField {
  const isText = type === "text"
  const wMm = isText ? 46 : 25
  const hMm = isText ? 10 : 30
  return {
    id: nextId("f-"),
    type,
    label: nextFieldLabel(type, existing),
    key: nextFieldKey(type, existing),
    xMm: Math.max(0, (tpl.widthMm - wMm) / 2),
    yMm: Math.max(0, (tpl.heightMm - hMm) / 2),
    wMm,
    hMm,
    rotationDeg: 0,
    opacity: 1,
    fontFamily: BATCH_FONT_STACK,
    fontSizePt: isText ? 11 : 10,
    fontWeight: 500,
    color: "#1b1f1e",
    align: "left",
    valign: "middle",
    lineHeight: 1.35,
    fit: "cover",
    radiusMm: 0,
    cornerStyle: "round",
  }
}

export function clampFieldToPage(field: BatchTemplateField, tpl: BatchTemplate): BatchTemplateField {
  const w = Math.min(Math.max(2, field.wMm), tpl.widthMm)
  const h = Math.min(Math.max(2, field.hMm), tpl.heightMm)
  return {
    ...field,
    wMm: w,
    hMm: h,
    xMm: Math.min(Math.max(0, field.xMm), Math.max(0, tpl.widthMm - w)),
    yMm: Math.min(Math.max(0, field.yMm), Math.max(0, tpl.heightMm - h)),
  }
}
