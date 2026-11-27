/*
 * 批量数据：Excel/CSV 解析 + 列映射 + 照片文件名匹配（规则栈）。
 * 匹配是纯函数，页面只负责导入文件和展示异常。
 */
import * as XLSX from "xlsx"
import type { BatchTemplateField } from "./types"

export type DataTable = { columns: string[]; rows: Record<string, string>[] }
export type PhotoFile = { name: string; file: File }
export type PhotoMatch = {
  status: "ready" | "missing" | "ambiguous"
  photo?: PhotoFile
  candidates: PhotoFile[]
}

const ALIASES: Record<string, string[]> = {
  name: ["name", "姓名", "名字", "员工姓名"],
  dept: ["dept", "department", "部门", "科室", "事业部"],
  title: ["title", "职务", "职位", "岗位"],
  id: ["id", "工号", "编号", "员工号", "学号"],
  class: ["class", "班级"],
  phone: ["phone", "电话", "手机号", "手机"],
}

export const MAX_TABLE_BYTES = 10 * 1024 * 1024 // 10 MiB
export const MAX_TABLE_ROWS = 5000
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

export function isSafeColumnKey(key: string): boolean {
  const trimmed = key.trim()
  return Boolean(trimmed) && !FORBIDDEN_KEYS.has(trimmed)
}

export function parseCsvText(text: string): DataTable {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const matrix: string[][] = []
  let row: string[] = []
  let cell = ""
  let inQuotes = false

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ",") {
      row.push(cell)
      cell = ""
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && clean[i + 1] === "\n") i += 1
      row.push(cell)
      cell = ""
      if (row.some((v) => v.trim() !== "")) {
        matrix.push(row)
        if (matrix.length >= MAX_TABLE_ROWS + 1) break
      }
      row = []
    } else {
      cell += ch
    }
  }
  if (matrix.length < MAX_TABLE_ROWS + 1) {
    row.push(cell)
    if (row.some((v) => v.trim() !== "")) matrix.push(row)
  }

  if (matrix.length === 0) return { columns: [], rows: [] }
  const rawHeaders = matrix[0].map((h) => h.trim())
  const cols: Array<{ index: number; name: string }> = []
  const seen = new Set<string>()
  rawHeaders.forEach((name, index) => {
    if (!isSafeColumnKey(name) || seen.has(name)) return
    seen.add(name)
    cols.push({ index, name })
  })
  const columns = cols.map((c) => c.name)
  const rows = matrix.slice(1, MAX_TABLE_ROWS + 1).map((cells) => {
    const out: Record<string, string> = {}
    for (const col of cols) {
      out[col.name] = String(cells[col.index] ?? "").trim()
    }
    return out
  })
  return { columns, rows }
}

export async function parseTableFile(file: File): Promise<DataTable> {
  if (file.size > MAX_TABLE_BYTES) {
    throw new Error("名单文件超过 10MB 上限，请拆分后再导入")
  }
  const ext = file.name.split(".").pop()?.toLowerCase() ?? ""
  if (ext === "csv") {
    return parseCsvText(await file.text())
  }
  const wb = XLSX.read(await file.arrayBuffer(), {
    type: "array",
    cellFormula: false,
    cellHTML: false,
    cellText: true,
    sheetRows: MAX_TABLE_ROWS + 1,
  })
  const ws = wb.Sheets[wb.SheetNames[0]]
  if (!ws) return { columns: [], rows: [] }
  const raw = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: "", raw: false })
  const columns = raw.length ? Object.keys(raw[0]).filter(isSafeColumnKey) : []
  const rows = raw.slice(0, MAX_TABLE_ROWS).map((r) => {
    const out: Record<string, string> = {}
    for (const c of columns) {
      const val = Object.prototype.hasOwnProperty.call(r, c) ? r[c] : ""
      out[c] = String(val ?? "").trim()
    }
    return out
  })
  return { columns, rows }
}

const PHOTO_HEADER_SUFFIX = /[（(]\s*(?:图片|照片|photo|image)?\s*文件名\s*[）)]/gi

function headerKey(value: string): string {
  return normalizeMatchKey(value.replace(PHOTO_HEADER_SUFFIX, "").trim())
}

/** 导入时按「字段名 → 内部 key/旧别名」自动配对文字列和照片列。 */
export function autoMapFields(
  fields: BatchTemplateField[],
  columns: string[],
): { textMap: Record<string, string>; photoMap: Record<string, string> } {
  const textMap: Record<string, string> = {}
  const photoMap: Record<string, string> = {}
  const photoCols = columns.filter((c) => /照片|图片|photo|image|头像|正面|背面/i.test(c))
  const usedPhotoCols = new Set<string>()
  const labelOf = (f: BatchTemplateField) => (f.label ?? "").trim() || f.key

  for (const f of fields) {
    const label = labelOf(f)
    if (f.type === "text") {
      let col = columns.find((c) => headerKey(c) === headerKey(label))
      if (!col) col = autoMapColumns([f.key], columns)[f.key]
      if (col) textMap[f.key] = col
    } else {
      let col = columns.find((c) => headerKey(c) === headerKey(label))
      if (!col) col = columns.find((c) => normalizeMatchKey(c) === normalizeMatchKey(f.key))
      if (col) {
        photoMap[f.key] = col
        usedPhotoCols.add(col)
      }
    }
  }

  const photoFields = fields.filter((f) => f.type === "photo")
  const reserved = new Set<string>()
  if (photoFields.length && !photoMap[photoFields[0].key] && photoCols[0]) reserved.add(photoCols[0])
  for (const f of photoFields) {
    if (f === photoFields[0] || photoMap[f.key]) continue
    const col = photoCols.find((c) => !usedPhotoCols.has(c) && !reserved.has(c))
    if (col) {
      photoMap[f.key] = col
      usedPhotoCols.add(col)
    }
  }
  return { textMap, photoMap }
}

export function autoMapColumns(fieldKeys: string[], columns: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  const norm = (s: string) => s.trim().toLowerCase()
  for (const key of fieldKeys) {
    const candidates = [key, ...(ALIASES[key] ?? [])].map(norm)
    const found = columns.find((c) => candidates.includes(norm(c)))
    if (found) out[key] = found
  }
  return out
}

export function defaultPhotoPatterns(map: Record<string, string>, columns: string[]): string {
  const byKey = (key: string, re: RegExp) => map[key] ?? columns.find((c) => re.test(c)) ?? ""
  const name = byKey("name", /姓名|名字/)
  const title = byKey("title", /职务|职位|岗位/)
  const dept = byKey("dept", /部门|科室/)
  const lines: string[] = []
  if (name && title) lines.push(`{${name}}_{${title}}`)
  if (name && dept) lines.push(`{${name}}_{${dept}}`)
  if (name) lines.push(`{${name}}`)
  return lines.join("\n")
}

export function normalizeMatchKey(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\.(jpe?g|png|webp|heic|heif)$/i, "")
    .replace(/[\s_\-+·.,，。:：;；/\\()（）[\]【】{}]/g, "")
}

function expandPattern(pattern: string, values: Record<string, string>, map: Record<string, string>): string {
  return pattern.replace(/\{([^}]+)\}/g, (_, token: string) => {
    const col = map[token.trim()] ?? token.trim()
    return values[col] ?? ""
  })
}

function patternLines(text: string): string[] {
  return text.split(/[\n;；]+/).map((s) => s.trim()).filter(Boolean)
}

function decide(candidates: PhotoFile[]): PhotoMatch {
  const uniq = candidates.filter((p, i, arr) => arr.findIndex((x) => x.file === p.file) === i)
  if (uniq.length === 0) return { status: "missing", candidates: [] }
  if (uniq.length === 1) return { status: "ready", photo: uniq[0], candidates: uniq }
  return { status: "ambiguous", candidates: uniq }
}

export function matchRecordPhoto(
  values: Record<string, string>,
  map: Record<string, string>,
  photos: PhotoFile[],
  patterns: string,
  photoColumn = "",
): PhotoMatch {
  const keys: string[] = []
  const explicit = photoColumn ? values[photoColumn] ?? "" : ""
  if (explicit) keys.push(normalizeMatchKey(explicit))
  for (const pat of patternLines(patterns)) {
    const expanded = expandPattern(pat, values, map).trim()
    if (expanded) keys.push(normalizeMatchKey(expanded))
  }
  for (const key of keys) {
    if (!key) continue
    const exact = photos.filter((p) => normalizeMatchKey(p.name) === key)
    if (exact.length) return decide(exact)
  }
  for (const key of keys) {
    if (!key) continue
    const partial = photos.filter((p) => normalizeMatchKey(p.name).includes(key))
    if (partial.length) return decide(partial)
  }
  return { status: "missing", candidates: [] }
}

export function matchPhotoByValue(value: string, photos: PhotoFile[]): PhotoMatch {
  const key = normalizeMatchKey(value)
  if (!key) return { status: "missing", candidates: [] }
  const exact = photos.filter((p) => normalizeMatchKey(p.name) === key)
  if (exact.length) return decide(exact)
  const partial = photos.filter((p) => normalizeMatchKey(p.name).includes(key))
  return decide(partial)
}

export function recordLabel(values: Record<string, string>, map: Record<string, string>, columns: string[], index: number): string {
  const nameCol = map.name ?? columns.find((c) => /姓名|名字|name/i.test(c)) ?? ""
  const name = nameCol ? values[nameCol] : ""
  if (name) return name
  const idCol = map.id ?? columns.find((c) => /工号|编号|学号|id/i.test(c)) ?? ""
  const id = idCol ? values[idCol] : ""
  return id || `第 ${index + 1} 条`
}
