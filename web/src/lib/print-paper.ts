/**
 * 把打印机驱动报的纸张/方向解析成我们认识的纸。
 *
 * 现实：网页拿不到打印机设置，只有桌面壳（Electron `getPrintersAsync()` 的 `options`）能读，
 * 而且字段随驱动变 —— macOS/CUPS 是 `media: iso_a5_148x210mm` + `orientation-requested: 3`，
 * Windows 常见 `PageSize`（DEVMODE 数字码）或驱动自定义字符串。所以这里的原则是：
 * **认得出就认，认不出就返回 null 让界面如实说"这台打印机没报纸张"**，绝不猜一个纸型。
 */
import { PAPER_MM, type Paper } from "@/lib/imagefix/contract"

export type PrinterPaper = {
  paper: Paper
  paperWmm: number
  paperHmm: number
  label: string
}

type PresetId = keyof typeof PAPER_MM

const PRESET_NAMES: Record<string, PresetId> = {
  a3: "a3", a4: "a4", a5: "a5", a6: "a6", b5: "b5", b6: "b6",
  letter: "letter", legal: "legal", "16k": "16k",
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
}

/** Windows DEVMODE `dmPaperSize` 码（只收常见几种；其余如实不认）。 */
const DEVMODE_PAGESIZE: Record<string, PresetId> = {
  "1": "letter", "5": "legal", "9": "a4", "11": "a5", "13": "b5",
}

function fromPreset(id: PresetId): PrinterPaper {
  const hit = PAPER_MM[id]
  return { paper: id, paperWmm: hit.w, paperHmm: hit.h, label: hit.label }
}

export function parsePrinterMedia(raw: string | undefined | null): PrinterPaper | null {
  const text = String(raw ?? "").trim().toLowerCase()
  if (!text) return null
  const norm = text.replace(/\s+/g, "_")
  if (CUPS_MEDIA[norm]) return fromPreset(CUPS_MEDIA[norm])
  if (PRESET_NAMES[norm]) return fromPreset(PRESET_NAMES[norm])
  if (/^\d{1,2}$/.test(norm) && DEVMODE_PAGESIZE[norm]) return fromPreset(DEVMODE_PAGESIZE[norm])
  // 尺寸串兜底："210x297mm" / "8.5x11in" / "custom_148x210mm" / "182x257"（缺省按 mm）
  const m = text.match(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*(mm|in(?:ch)?)?/)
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
