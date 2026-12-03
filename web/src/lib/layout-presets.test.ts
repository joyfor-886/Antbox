import test from "node:test"
import assert from "node:assert/strict"

import { PAPER_CHOICES } from "@/lib/paper-catalog"
import { marginAfterPaperChange, resolveLayout } from "@/lib/layout-presets"
import type { PrintItemSource, PrintJobMode } from "@/lib/print-types"

const PURPOSES: PrintItemSource[] = [
  "idphoto", "imagefix", "batch", "pdf", "office", "screenshot", "local",
]
const LEGAL_MODES: PrintJobMode[] = ["page", "impose", "passThrough", "free"]

test("11 种纸 × 7 种用途全矩阵：不抛错，mode 必是四个合法值之一", () => {
  assert.equal(PAPER_CHOICES.length, 11)
  for (const paper of PAPER_CHOICES) {
    for (const purpose of PURPOSES) {
      const layout = resolveLayout(paper, purpose)
      assert.ok(
        LEGAL_MODES.includes(layout.mode),
        `${paper}/${purpose} 返回非法 mode: ${layout.mode}`,
      )
      assert.equal(layout.landscape, false, `${paper}/${purpose} 默认必须竖版`)
      assert.ok(layout.marginMm >= 0 && layout.gapMm >= 0, `${paper}/${purpose} 边距/间隙不能为负`)
      if (layout.mode !== "impose") {
        assert.equal(layout.slots, undefined, `${paper}/${purpose} 非 impose 不该给槽位`)
      }
    }
  }
})

test("4×6 + idphoto：impose、8 槽；槽位不随纸张放大（大纸规则已撤销）", () => {
  assert.deepEqual(resolveLayout("4x6", "idphoto"), {
    mode: "impose", marginMm: 2, gapMm: 2, landscape: false, slots: 8,
  })
  // 槽位是「新建作业的建议」，不是几何结果：A3 与 A4 给同一个值，
  // 真几何由 IdPhotoSheet(1|4|8) / impose.ts(cols×rows) 各自决定。
  assert.deepEqual(resolveLayout("a3", "idphoto"), {
    mode: "impose", marginMm: 2, gapMm: 2, landscape: false, slots: 8,
  })
  assert.deepEqual(resolveLayout("sra3", "batch"), {
    mode: "impose", marginMm: 3, gapMm: 2, landscape: false, slots: 4,
  })
  assert.deepEqual(resolveLayout("a5", "batch"), {
    mode: "impose", marginMm: 3, gapMm: 2, landscape: false, slots: 4,
  })
})

test("槽位建议必须是 IdPhotoSheet 的合法集合 1 | 4 | 8 的子集", () => {
  const legal = new Set([1, 4, 8])
  for (const paper of PAPER_CHOICES) {
    const slots = resolveLayout(paper, "idphoto").slots
    assert.ok(
      slots === undefined || legal.has(slots),
      `${paper}/idphoto 建议槽位 ${slots} 不是 SheetSlots 的合法值`,
    )
  }
})

test("A4 + pdf：page、3mm 边距、gap 0，且不带 slots 字段", () => {
  const layout = resolveLayout("a4", "pdf")
  assert.equal(layout.mode, "page")
  assert.equal(layout.marginMm, 3)
  assert.equal(layout.gapMm, 0)
  assert.equal("slots" in layout, false, "page 版式不应带 slots 键")
})

test("小纸规则：A6 / B6 / 4×6 的 page 类用途边距降到 2mm，且不波及大纸与 impose", () => {
  assert.deepEqual(resolveLayout("a6", "pdf"), {
    mode: "page", marginMm: 2, gapMm: 0, landscape: false,
  })
  assert.equal(resolveLayout("b6", "local").marginMm, 2)
  assert.equal(resolveLayout("4x6", "screenshot").marginMm, 2)
  // 大纸只改 impose 槽位，page 边距仍按用途表。
  assert.equal(resolveLayout("a3", "pdf").marginMm, 3)
  assert.equal(resolveLayout("a4", "pdf").marginMm, 3)
  // 小纸只改 page，impose 的边距/槽位不动。
  assert.equal(resolveLayout("a6", "idphoto").slots, 8)
})

test("表外 purpose（as 强转）兜底 page，不抛错", () => {
  const bogus = "not-a-purpose" as unknown as PrintItemSource
  assert.deepEqual(resolveLayout("a4", bogus), {
    mode: "page", marginMm: 3, gapMm: 0, landscape: false,
  })
  assert.equal("slots" in resolveLayout("a4", bogus), false)
})

test("换纸：未自定义的边距跟随新纸默认值", () => {
  // A4(page, 3mm) → A6(page, 2mm)：边距仍是旧纸默认值，应当跟随
  assert.equal(marginAfterPaperChange("a4", 3, "a6", "imagefix"), 2)
  // 再换回大纸，边距跟着回到 3mm
  assert.equal(marginAfterPaperChange("a6", 2, "a4", "imagefix"), 3)
  // 4×6 也属小纸
  assert.equal(marginAfterPaperChange("a4", 3, "4x6", "pdf"), 2)
})

test("换纸：用户手改过的边距不被抹掉", () => {
  // 7mm 不等于任何纸的默认值 → 视为自定义，换纸保持 7
  assert.equal(marginAfterPaperChange("a4", 7, "a6", "imagefix"), 7)
  assert.equal(marginAfterPaperChange("a6", 5, "a4", "imagefix"), 5)
})

test("换纸：custom 纸没有预设默认值，两端任一是 custom 都保持原样", () => {
  assert.equal(marginAfterPaperChange("custom", 3, "a4", "imagefix"), 3)
  assert.equal(marginAfterPaperChange("a4", 3, "custom", "imagefix"), 3)
})

test("接线自检：默认设置里的边距必须等于版式表给 A4 的值", () => {
  // 防止 DEFAULT_LAYOUT 又被人改回硬编码的 3 而与表漂移
  assert.equal(resolveLayout("a4", "imagefix").marginMm, 3)
})
