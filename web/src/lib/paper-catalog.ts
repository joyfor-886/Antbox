/**
 * 纸张规格单真源（PRINT-CENTER-PLAN §3.2.1）。
 *
 * 版式、打印、导出、打印机驱动解析都从这里取 mm —— 以前的六处纸表
 * （contract.ts / imageio.py / impose.ts / printing.py / main.js / print-paper.ts）
 * 各写各的，4×6 与 SRA3 才会一边认得、一边当成 4×6mm 拒掉。
 *
 * 数值口径：竖版 (宽, 高)，单位 mm；`4x6` 是 4×6 英寸照片纸 = 101.6×152.4mm，
 * SRA3 是 320×450mm（含出血的 A3 用纸）。
 *
 * ⚠️ 跨语言镜像：`kernel/shared/imageio.py` 的 `PAGE_MM` 必须与本表同值
 * （内核没有 TS 运行时，无法直接 import；改这里就同步改那边，反之亦然）。
 */
export type PaperPreset =
  | "a3"
  | "a4"
  | "a5"
  | "a6"
  | "b5"
  | "b6"
  | "16k"
  | "letter"
  | "legal"
  | "4x6"
  | "sra3"

/** 纸的类别：相纸 / 文档纸 / 自定义（驱动或用户给的尺寸）。 */
export type PaperKind = "photo" | "document" | "custom"

export type PaperMm = { w: number; h: number; label: string; kind: PaperKind }

export const PAPER_MM: Record<PaperPreset, PaperMm> = {
  a3: { w: 297, h: 420, label: "A3 297×420mm", kind: "document" },
  a4: { w: 210, h: 297, label: "A4 210×297mm", kind: "document" },
  a5: { w: 148, h: 210, label: "A5 148×210mm", kind: "document" },
  a6: { w: 105, h: 148, label: "A6 105×148mm", kind: "document" },
  b5: { w: 176, h: 250, label: "B5 176×250mm", kind: "document" },
  b6: { w: 125, h: 176, label: "B6 125×176mm", kind: "document" },
  "16k": { w: 184, h: 260, label: "16K 184×260mm", kind: "document" },
  letter: { w: 215.9, h: 279.4, label: "Letter 216×279mm", kind: "document" },
  legal: { w: 215.9, h: 355.6, label: "Legal 216×356mm", kind: "document" },
  "4x6": { w: 101.6, h: 152.4, label: "4×6 101.6×152.4mm", kind: "photo" },
  sra3: { w: 320, h: 450, label: "SRA3 320×450mm", kind: "document" },
}

export const PAPER_CHOICES = Object.keys(PAPER_MM) as PaperPreset[]

/** 自定义纸的护栏，与内核 `imageio.CUSTOM_MM_MIN/MAX` 同值。 */
export const CUSTOM_PAPER_MIN_MM = 50
export const CUSTOM_PAPER_MAX_MM = 1000
