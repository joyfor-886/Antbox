/*
 * 自动拼版：给定成品尺寸、纸张、边距/间距，自动选纸张横竖 × 成品旋转，取每版最多。
 * 纯计算，不碰 DOM；浏览器按 plan.slots 拼整版图，内核只写 PDF 壳。
 *
 * 纸张 mm 一律取 `lib/paper-catalog.ts` 单真源（PRINT-CENTER-PLAN §3.2.1）；这里只决定套打提供哪几种纸。
 */
import { PAPER_MM } from "@/lib/paper-catalog"

export type PaperId = "a4" | "a3" | "sra3" | "letter" | "custom"
export type PaperOrientation = "auto" | "portrait" | "landscape"

export const PAPER_SIZES: Record<Exclude<PaperId, "custom">, { label: string; widthMm: number; heightMm: number }> = {
  a4: { label: "A4", widthMm: PAPER_MM.a4.w, heightMm: PAPER_MM.a4.h },
  a3: { label: "A3", widthMm: PAPER_MM.a3.w, heightMm: PAPER_MM.a3.h },
  sra3: { label: "SRA3", widthMm: PAPER_MM.sra3.w, heightMm: PAPER_MM.sra3.h },
  letter: { label: "Letter", widthMm: PAPER_MM.letter.w, heightMm: PAPER_MM.letter.h },
}

export type Paper = { id: PaperId; label: string; widthMm: number; heightMm: number }

export type ImposeSettings = {
  paper: Paper
  orientation: PaperOrientation
  marginMm: number
  gapMm: number
  allowRotate: boolean
  cropMarks: boolean
}

export type ImposeSlot = {
  xMm: number
  yMm: number
  wMm: number
  hMm: number
  rotate: 0 | 90
  row: number
  col: number
}

export type ImposePlan = {
  paperWmm: number
  paperHmm: number
  rows: number
  cols: number
  perSheet: number
  sheets: number
  rotation: 0 | 90
  slots: ImposeSlot[]
  error?: string
}

export function resolvePaper(id: PaperId, customW: number, customH: number): Paper {
  if (id === "custom") {
    return { id, label: "自定义", widthMm: Math.max(10, customW), heightMm: Math.max(10, customH) }
  }
  const p = PAPER_SIZES[id]
  return { id, label: p.label, widthMm: p.widthMm, heightMm: p.heightMm }
}

function grid(paperW: number, paperH: number, itemW: number, itemH: number, margin: number, gap: number) {
  const usableW = paperW - 2 * margin
  const usableH = paperH - 2 * margin
  if (usableW < itemW || usableH < itemH) return { cols: 0, rows: 0, per: 0 }
  const cols = Math.max(0, Math.floor((usableW + gap) / (itemW + gap)))
  const rows = Math.max(0, Math.floor((usableH + gap) / (itemH + gap)))
  return { cols, rows, per: cols * rows }
}

function slotsFor(paperW: number, paperH: number, itemW: number, itemH: number, margin: number, gap: number, rows: number, cols: number, rotation: 0 | 90): ImposeSlot[] {
  const blockW = cols * itemW + Math.max(0, cols - 1) * gap
  const blockH = rows * itemH + Math.max(0, rows - 1) * gap
  const ox = Math.max(margin, (paperW - blockW) / 2)
  const oy = Math.max(margin, (paperH - blockH) / 2)
  const slots: ImposeSlot[] = []
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      slots.push({
        xMm: ox + c * (itemW + gap),
        yMm: oy + r * (itemH + gap),
        wMm: itemW,
        hMm: itemH,
        rotate: rotation,
        row: r,
        col: c,
      })
    }
  }
  return slots
}

export function planImposition(itemWmm: number, itemHmm: number, settings: ImposeSettings, recordCount: number): ImposePlan {
  const margin = Math.max(0, settings.marginMm)
  const gap = Math.max(0, settings.gapMm)
  const paper = settings.paper
  const orientations: Array<[number, number]> = []
  if (settings.orientation !== "landscape") orientations.push([paper.widthMm, paper.heightMm])
  if (settings.orientation !== "portrait") orientations.push([paper.heightMm, paper.widthMm])
  const rotations: Array<0 | 90> = settings.allowRotate ? [0, 90] : [0]

  let best: { paperW: number; paperH: number; rows: number; cols: number; per: number; rotation: 0 | 90 } | null = null
  for (const [pw, ph] of orientations) {
    for (const rot of rotations) {
      const w = rot === 0 ? itemWmm : itemHmm
      const h = rot === 0 ? itemHmm : itemWmm
      const g = grid(pw, ph, w, h, margin, gap)
      if (g.per <= 0) continue
      const better = !best
        || g.per > best.per
        || (g.per === best.per && rot === 0 && best.rotation === 90)
      if (better) best = { paperW: pw, paperH: ph, rows: g.rows, cols: g.cols, per: g.per, rotation: rot }
    }
  }

  if (!best) {
    return {
      paperWmm: paper.widthMm,
      paperHmm: paper.heightMm,
      rows: 0, cols: 0, perSheet: 0, sheets: 0, rotation: 0, slots: [],
      error: `成品 ${itemWmm}×${itemHmm}mm 比 ${paper.label} 的可排区还大`,
    }
  }

  const itemW = best.rotation === 0 ? itemWmm : itemHmm
  const itemH = best.rotation === 0 ? itemHmm : itemWmm
  const slots = slotsFor(best.paperW, best.paperH, itemW, itemH, margin, gap, best.rows, best.cols, best.rotation)
  return {
    paperWmm: best.paperW,
    paperHmm: best.paperH,
    rows: best.rows,
    cols: best.cols,
    perSheet: best.per,
    sheets: recordCount > 0 ? Math.ceil(recordCount / best.per) : 0,
    rotation: best.rotation,
    slots,
  }
}
