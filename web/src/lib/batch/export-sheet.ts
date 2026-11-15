/*
 * 批量套打数据表：按字段名生成可填写的 XLSX，图片框列填文件名。
 * 导出 → 用户填写 → 原表回导，字段名可自动对回原字段。
 */
import * as XLSX from "xlsx"

import { fieldLabel } from "./types"
import type { BatchTemplate } from "./types"

export const PHOTO_COLUMN_SUFFIX = "（图片文件名）"

export type DataSheetRow = Record<string, string>

export function buildDataSheet(template: BatchTemplate, rows: DataSheetRow[]): ArrayBuffer {
  const headers = template.fields.map((f) => f.type === "photo" ? `${fieldLabel(f)}${PHOTO_COLUMN_SUFFIX}` : fieldLabel(f))
  const body = rows.length
    ? rows.map((row) => template.fields.map((f) => row[f.key] ?? ""))
    : [template.fields.map(() => "")]
  const ws = XLSX.utils.aoa_to_sheet([headers, ...body])
  ws["!cols"] = template.fields.map((f) => ({ wch: f.type === "photo" ? 26 : 18 }))

  const guide = XLSX.utils.aoa_to_sheet([
    ["填写说明"],
    ["1. 文字列：直接填要印在成品上的内容。"],
    ["2. 图片列：填照片文件名，可带 .jpg / .png 扩展名；图片统一放在一个文件夹里。"],
    ["3. 多个图片框各填各的文件名，导入后在「照片框映射」里核对。"],
    ["4. 填好后导入本表，再选择照片文件夹。图片文件名匹配先精确、再包含。"],
  ])
  guide["!cols"] = [{ wch: 72 }]

  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, "数据")
  XLSX.utils.book_append_sheet(wb, guide, "填写说明")
  return XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer
}
