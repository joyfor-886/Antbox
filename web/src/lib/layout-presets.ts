/**
 * 纸张 × 用途 → 版式默认值（承接 PRINT-CENTER-PLAN §3.2.1 的纸张单真源；
 * 对应 REVIEW-2026-12-03 P1-4「横向打印与横向导出不是同一物理版面」）。
 *
 * 打印与导出原先各自拍脑袋定 mode / margin / gap，同一作业在两条路径上版面不一致。
 * 这里只做一件事：查表。所有数字集中在 `LAYOUT_DEFAULTS`（用途基准）
 * 与 `PAPER_LAYOUT_OVERRIDES`（纸相关补丁），改口径只改表，不动函数体。
 *
 * 纯函数：不碰 React / DOM / 内核；未知用途一律兜底 page，绝不抛错。
 *
 * **`slots` 的边界（2026-12-03 核实）**：它只表示「新建作业时的槽位建议」，
 * 不是几何结果，也**不随纸张放大**。两个真实消费方都不吃它：
 *  - `web/src/ui/IdPhotoSheet.tsx` 的 `SheetSlots = 1 | 4 | 8` 是封闭联合，且画布
 *    固定在 6 寸（1200×1800），与所选的 A3/SRA3 无关 —— 表里若按大纸翻倍给出 16，
 *    对它是非法值；
 *  - `web/src/lib/batch/impose.ts` 的槽位由 `cols × rows` 按纸/成品/边距/间隙实地算。
 * 所以本表只给 4 / 8 这类合法建议值，消费方必须自行夹到自己的合法集合。
 */
import type { PaperPreset } from "@/lib/paper-catalog"
import type { PrintItemSource, PrintJobMode } from "@/lib/print-types"

/** 一条版式默认值；`slots` 只在 impose 意义下存在，page 版式不给槽位。 */
export type LayoutPreset = {
  mode: PrintJobMode
  marginMm: number
  gapMm: number
  landscape: boolean
  slots?: number
}

/** 用途基准版式（表内条目即默认值，`slots` 缺省表示该用途不分版）。 */
type LayoutDefaults = {
  mode: PrintJobMode
  marginMm: number
  gapMm: number
  slots?: number
}

/** 文档类用途的公共基准：page、3mm 边距、无拼版间隙。 */
const PAGE_DEFAULTS: LayoutDefaults = { mode: "page", marginMm: 3, gapMm: 0 }

/**
 * 用途 → 基准版式。改数字只改这张表。
 *
 * idphoto / batch 走 impose（一寸照、批套打都要在一版纸上铺满槽位）；
 * 其余五种是「一页一图」的文档流，走 page。
 */
export const LAYOUT_DEFAULTS: Record<PrintItemSource, LayoutDefaults> = {
  idphoto: { mode: "impose", marginMm: 2, gapMm: 2, slots: 8 },
  batch: { mode: "impose", marginMm: 3, gapMm: 2, slots: 4 },
  imagefix: PAGE_DEFAULTS,
  pdf: PAGE_DEFAULTS,
  office: PAGE_DEFAULTS,
  screenshot: PAGE_DEFAULTS,
  local: PAGE_DEFAULTS,
}

/** 表外用途（历史数据 / `as` 强转穿透）的兜底：page 版式，不抛错。 */
const FALLBACK_DEFAULTS: LayoutDefaults = PAGE_DEFAULTS

/** 某张纸上针对某种 mode 的补丁：只写要改的项，没写的沿用基准表。 */
type PresetPatch = {
  marginMm?: number
  gapMm?: number
}

/**
 * 纸相关规则，按 mode 分桶（避免在函数体里散落 `if (paper === ...)`）：
 * - 大纸 A3 / SRA3：impose 类用途槽位翻倍（idphoto 8→16，batch 4→8）；
 * - 小纸 A6 / B6 / 4×6：page 类用途边距 3mm 挤掉可印区，降到 2mm。
 *
 * 只作用于对应 mode：A3 的 page 版式仍是 3mm，4×6 的 impose 仍用自身边距。
 */
export const PAPER_LAYOUT_OVERRIDES: Partial<
  Record<PaperPreset, Partial<Record<PrintJobMode, PresetPatch>>>
> = {
  a6: { page: { marginMm: 2 } },
  b6: { page: { marginMm: 2 } },
  "4x6": { page: { marginMm: 2 } },
}

/**
 * 解析「这张纸 + 这个用途」的默认版式。
 *
 * 顺序：查用途表（查不到落 page 兜底）→ 查纸补丁（没有补丁就原样返回）。
 * landscape 一律 false：竖版纸是 `paper-catalog` 的单真源口径。
 */
export function resolveLayout(paper: PaperPreset, purpose: PrintItemSource): LayoutPreset {
  const base = LAYOUT_DEFAULTS[purpose] ?? FALLBACK_DEFAULTS
  const patch = PAPER_LAYOUT_OVERRIDES[paper]?.[base.mode]
  const preset: LayoutPreset = {
    mode: base.mode,
    marginMm: patch?.marginMm ?? base.marginMm,
    gapMm: patch?.gapMm ?? base.gapMm,
    landscape: false,
  }
  return base.slots === undefined ? preset : { ...preset, slots: base.slots }
}

/**
 * 换纸时重算默认边距：**只在用户没改过边距时**跟随新纸的默认值。
 *
 * 判据是「当前边距是否还等于旧纸的默认边距」——相等视为未自定义，可以跟随；
 * 不相等说明店员手调过，原样保留，换纸不该悄悄抹掉他的选择。
 * `custom` 纸没有预设默认值，两端任一是 custom 都保持原样。
 */
export function marginAfterPaperChange(
  prevPaper: PaperPreset | "custom",
  prevMarginMm: number,
  nextPaper: PaperPreset | "custom",
  purpose: PrintItemSource,
): number {
  if (prevPaper === "custom" || nextPaper === "custom") return prevMarginMm
  const prevDefault = resolveLayout(prevPaper, purpose).marginMm
  if (prevMarginMm !== prevDefault) return prevMarginMm
  return resolveLayout(nextPaper, purpose).marginMm
}
