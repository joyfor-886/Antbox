/**
 * 把打印机驱动报的纸张/方向解析成我们认识的纸。
 *
 * 现实：网页拿不到打印机设置，只有桌面壳（Electron `getPrintersAsync()` 的 `options`）能读，
 * 而且字段随驱动变 —— macOS/CUPS 是 `media: iso_a5_148x210mm` + `orientation-requested: 3`，
 * Windows 常见 `PageSize`（DEVMODE 数字码）或驱动自定义字符串。所以这里的原则是：
 * **认得出就认，认不出就返回 null 让界面如实说"这台打印机没报纸张"**，绝不猜一个纸型。
 */
import { PAPER_MM, type PaperPreset } from "@/lib/paper-catalog"
import type { Paper } from "@/lib/imagefix/contract"

export type PrinterPaper = {
  paper: Paper
  paperWmm: number
  paperHmm: number
  label: string
}

type PresetId = PaperPreset

const PRESET_NAMES: Record<string, PresetId> = {
  a3: "a3", a4: "a4", a5: "a5", a6: "a6", b5: "b5", b6: "b6",
  letter: "letter", legal: "legal", "16k": "16k", "4x6": "4x6", sra3: "sra3",
}

/** CUPS/IPP 的 `media` 标准名。 */
const CUPS_MEDIA: Record<string, PresetId> = {
  iso_a3_297x420mm: "a3",
  iso_a4_210x297mm: "a4",
  iso_a5_148x210mm: "a5",
  iso_a6_105x148mm: "a6",
  iso_b5_176x250mm: "b5",
  iso_b6_125x176mm: "b6",
  "na_letter_8.5x11in": "letter",
  "na_legal_8.5x14in": "legal",
  // 6 寸照片纸在 CUPS/IPP 里的三种常见写法（macOS 实测报 na_index-4x6_4x6in）。
  "na_index-4x6_4x6in": "4x6",
  "na_index-4x6": "4x6",
  "na_index-4x6_4x6": "4x6",
  // SRA3：部分驱动只给 PPD 名，部分给 IPP 尺寸名。
  "iso_sra3_320x450mm": "sra3",
  "sra3_320x450mm": "sra3",
}

/** Windows DEVMODE `dmPaperSize` 码（只收常见几种；其余如实不认）。 */
const DEVMODE_PAGESIZE: Record<string, PresetId> = {
  "1": "letter", "5": "legal", "9": "a4", "11": "a5", "13": "b5",
}

function fromPreset(id: PresetId): PrinterPaper {
  const hit = PAPER_MM[id]
  return { paper: id, paperWmm: hit.w, paperHmm: hit.h, label: hit.label }
}

/**
 * 6 寸照片纸的驱动写法五花八门（"Photo 4x6 in"、"4x6in"、"na_index-4x6…"）。
 * 同时出现 4x6 与照片/英寸/索引纸线索时才认成 4×6in —— 避免把任意 "4x6"
 * 当成 4×6mm，也避免把 "4x6mm" 这种真·小纸误认成照片纸。
 */
function looksLikePhoto4x6(norm: string): boolean {
  if (!/(?:^|[^0-9])4x6(?:[^0-9]|$)/.test(norm)) return false
  if (norm.includes("4x6mm")) return false
  return norm.includes("photo") || norm.includes("4x6in") || norm.startsWith("na_index")
}

export function parsePrinterMedia(raw: string | undefined | null): PrinterPaper | null {
  const text = String(raw ?? "").trim().toLowerCase()
  if (!text) return null
  const norm = text.replace(/\s+/g, "_")
  if (CUPS_MEDIA[norm]) return fromPreset(CUPS_MEDIA[norm])
  if (PRESET_NAMES[norm]) return fromPreset(PRESET_NAMES[norm])
  if (/^\d{1,2}$/.test(norm) && DEVMODE_PAGESIZE[norm]) return fromPreset(DEVMODE_PAGESIZE[norm])
  if (looksLikePhoto4x6(norm)) return fromPreset("4x6")
  // 尺寸串兜底：**必须带单位**，或整串就是 `WxH`（"182x257"，缺省按 mm）。
  // 旧正则允许单位缺省，于是 `na_index-4x6_4x6in` 里的 "4x6" 被当成 4×6mm，
  // 再被 50–1000mm 护栏拒掉 —— 6 寸纸在 macOS 上永远"没报纸张"（§3.2.2）。
  const withUnit = text.match(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*(mm|in(?:ch)?)\b/)
  const bare = norm.match(/^(?:custom_)?(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)$/)
  const m = withUnit ?? bare
  if (!m) return null
  const k = (m[3] || "mm").startsWith("in") ? 25.4 : 1
  const w = Math.round(Number(m[1]) * k * 10) / 10
  const h = Math.round(Number(m[2]) * k * 10) / 10
  if (!(w >= 50 && w <= 1000 && h >= 50 && h <= 1000)) return null
  return { paper: "custom", paperWmm: w, paperHmm: h, label: `自定义 ${w}×${h}mm` }
}

/** IPP `orientation-requested`（3=纵向 4=横向）/ DEVMODE `dmOrientation`（1=纵向 2=横向）。 */
export function parsePrinterOrientation(raw: string | undefined | null): "portrait" | "landscape" | null {
  const text = String(raw ?? "").trim().toLowerCase()
  if (!text) return null
  if (text === "3" || text === "1") return "portrait"
  if (text === "4" || text === "2") return "landscape"
  if (text.includes("landscape")) return "landscape"
  if (text.includes("portrait")) return "portrait"
  return null
}

/** 一台打印机报的全部线索 → 可套用的版面；读不到就是 null，调用方据此显示"没报纸张"。 */
export function printerLayout(hit: { media?: string; orientation?: string } | null | undefined): {
  paper: PrinterPaper | null
  orientation: "portrait" | "landscape" | null
} {
  return {
    paper: parsePrinterMedia(hit?.media),
    orientation: parsePrinterOrientation(hit?.orientation),
  }
}

/** 驱动上报的纸与本作业的纸不一致时返回两端标签；一致或读不到驱动纸张时返回 null。 */
export type PaperMismatch = { driverLabel: string; jobLabel: string }

/**
 * 比对「打印机驱动上报的纸」与「本作业要用的纸」。
 *
 * 只用于提示，**绝不自动改作业参数**：门店里驱动报错、实际纸仓却是另一张纸是常态，
 * 替用户改版面比不提示更危险。比较前把两轴归一成 (短边, 长边)，避免驱动用横向
 * 尺寸上报时误报；容差默认 2mm，吸收 A4 与 Letter 这类近似尺寸的舍入差异。
 */
export function paperMismatch(
  job: { w: number; h: number; label: string },
  driver: PrinterPaper | null | undefined,
  toleranceMm = 2,
): PaperMismatch | null {
  if (!driver) return null
  const norm = (a: number, b: number): [number, number] => (a <= b ? [a, b] : [b, a])
  const [jobShort, jobLong] = norm(job.w, job.h)
  const [drvShort, drvLong] = norm(driver.paperWmm, driver.paperHmm)
  if (!Number.isFinite(jobShort) || !Number.isFinite(drvShort)) return null
  const same =
    Math.abs(jobShort - drvShort) <= toleranceMm && Math.abs(jobLong - drvLong) <= toleranceMm
  return same ? null : { driverLabel: driver.label, jobLabel: job.label }
}
