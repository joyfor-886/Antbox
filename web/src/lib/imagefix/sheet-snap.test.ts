import assert from "node:assert/strict"
import { test } from "node:test"

import { collectRectTargets, snapMove, snapMoveRects } from "../batch/guides"
import type { BatchTemplateField } from "../batch/types"
import {
  collectSheetTargets, sheetAabbMm, snapSheetMove, snapSheetResize,
} from "./sheet-snap"
import type { SheetItem } from "./sheet-layout"

const A4 = { w: 210, h: 297 }
const img = (over: Partial<SheetItem> = {}): SheetItem => ({
  id: "a", kind: "image", pageUid: "p1", x: 10, y: 10, w: 40, rot: 0, ...over,
})
const aspect = { w: 1000, h: 1414 }
const aspectOf = () => aspect
/** 400px 纸宽 → pxPerMm≈1.9 → 4px 手感 ≈ 2.1mm */
const RECT_W = 400

test("移动：中心吸到纸中线，参考线是页面中线", () => {
  const item = img({ x: 29.2, y: 40 })   // 中心 49.2% = 103.32mm，离中线 1.68mm
  const { targets, others } = collectSheetTargets([item], A4.w, A4.h, 10, aspectOf, item.id)
  const s = snapSheetMove({
    item, dxPct: 0, dyPct: 0, paperW: A4.w, paperH: A4.h, rectWpx: RECT_W,
    targets, others, aspect, enabled: true,
  })
  assert.ok(Math.abs(s.x + item.w / 2 - 50) < 1e-9, `中心应吸到 50%，实际 ${s.x + item.w / 2}`)
  assert.equal(s.lines.length, 1)
  assert.equal(s.lines[0].axis, "x")
  assert.equal(s.lines[0].kind, "page")
  assert.ok(s.badges.some((b) => b.kind === "pos"))
})

test("移动：左边吸到边距线（kind=margin）", () => {
  const item = img({ x: 5.2, y: 40 })   // 左边 10.92mm，边距 10mm
  const { targets, others } = collectSheetTargets([item], A4.w, A4.h, 10, aspectOf, item.id)
  const s = snapSheetMove({
    item, dxPct: 0, dyPct: 0, paperW: A4.w, paperH: A4.h, rectWpx: RECT_W,
    targets, others, aspect, enabled: true,
  })
  assert.ok(Math.abs((s.x / 100) * A4.w - 10) < 1e-9)
  assert.equal(s.lines.length, 1)
  assert.equal(s.lines[0].kind, "margin")
})

test("移动：左边吸到另一个元素的右边，垂直分离时给间距标注", () => {
  const fixed = img({ id: "b", x: 60, y: 10, w: 20 })   // 右边 80% = 168mm
  const mover = img({ x: 79.2, y: 40 })                // 左边 166.32mm，差 1.68mm
  const { targets, others } = collectSheetTargets([fixed, mover], A4.w, A4.h, 0, aspectOf, mover.id)
  const s = snapSheetMove({
    item: mover, dxPct: 0, dyPct: 0, paperW: A4.w, paperH: A4.h, rectWpx: RECT_W,
    targets, others, aspect, enabled: true,
  })
  assert.ok(Math.abs(s.x - 80) < 1e-9, `左边应吸到 80%，实际 ${s.x}`)
  assert.equal(s.lines.length, 1)
  assert.equal(s.lines[0].kind, "field")
  assert.ok(s.badges.some((b) => b.kind === "gap"), "垂直分离应给 mm 间距标注")
})

test("Alt（enabled=false）：不吸附、无线，只留位置标注", () => {
  const item = img({ x: 29.2, y: 40 })
  const { targets, others } = collectSheetTargets([item], A4.w, A4.h, 10, aspectOf, item.id)
  const s = snapSheetMove({
    item, dxPct: 0, dyPct: 0, paperW: A4.w, paperH: A4.h, rectWpx: RECT_W,
    targets, others, aspect, enabled: false,
  })
  assert.equal(s.x, 29.2)
  assert.equal(s.lines.length, 0)
  assert.equal(s.badges.length, 1)
  assert.equal(s.badges[0].kind, "pos")
})

test("缩放 rot=0：右边吸到纸中线，宽度跟着改", () => {
  const item = img({ x: 20, w: 29.2 })   // 右边 49.2% = 103.32mm
  const { targets } = collectSheetTargets([item], A4.w, A4.h, 0, aspectOf, item.id)
  const s = snapSheetResize({
    item, wPct: 29.2, paperW: A4.w, paperH: A4.h, rectWpx: RECT_W, targets, aspect, enabled: true,
  })
  assert.ok(Math.abs(20 + s.w - 50) < 1e-9, `右边应吸到 50%，实际 ${20 + s.w}`)
  assert.equal(s.lines.length, 1)
  assert.equal(s.lines[0].axis, "x")
  assert.equal(s.badges[0].kind, "size")
})

test("缩放 rot=90：动的是屏幕下边，参考线走 y 轴", () => {
  const item = img({ x: 20, y: 25, w: 29, rot: 90 })
  const before = sheetAabbMm(item, A4.w, A4.h, aspect)
  assert.ok(Math.abs(before.y + before.h - A4.h / 2) < 2.1, "前提：下边离纸中线在阈值内")
  const { targets } = collectSheetTargets([item], A4.w, A4.h, 0, aspectOf, item.id)
  const s = snapSheetResize({
    item, wPct: 29, paperW: A4.w, paperH: A4.h, rectWpx: RECT_W, targets, aspect, enabled: true,
  })
  const after = sheetAabbMm({ ...item, w: s.w }, A4.w, A4.h, aspect)
  assert.ok(Math.abs(after.y + after.h - A4.h / 2) < 1e-9, `下边应吸到中线，实际 ${after.y + after.h}`)
  assert.ok(s.w > 29, "下边外扩 → 宽度应变大")
  assert.equal(s.lines[0].axis, "y")
  assert.equal(s.lines[0].kind, "page")
})

test("缩放 rot=45：边不在轴上，不吸附只给尺寸标注", () => {
  const item = img({ x: 20, w: 29.2, rot: 45 })
  const { targets } = collectSheetTargets([item], A4.w, A4.h, 0, aspectOf, item.id)
  const s = snapSheetResize({
    item, wPct: 29.2, paperW: A4.w, paperH: A4.h, rectWpx: RECT_W, targets, aspect, enabled: true,
  })
  assert.equal(s.w, 29.2)
  assert.equal(s.lines.length, 0)
  assert.equal(s.badges[0].kind, "size")
})

test("引擎重构守卫：snapMove 与 snapMoveRects 对同一组框给出完全一致的结果", () => {
  const field: BatchTemplateField = {
    id: "f1", type: "text", key: "甲", xMm: 60, yMm: 20, wMm: 40, hMm: 10,
    rotationDeg: 0, opacity: 1, fontFamily: "sans", fontSizePt: 12, fontWeight: 400,
    color: "#111", align: "left", valign: "top", lineHeight: 1.35, fit: "contain", radiusMm: 0,
  }
  const bounds = { x: 79.2, y: 20, w: 42, h: 59.4 }
  const targets = collectRectTargets({ widthMm: A4.w, heightMm: A4.h }, [
    { id: "f1", label: "甲", x: 60, y: 20, w: 40, h: 10 },
  ], new Set(), 10)
  const a = snapMove(bounds, 0, 0, targets, 2.1, true, [field], new Set())
  const b = snapMoveRects(bounds, 0, 0, targets, 2.1, true, [{ x: 60, y: 20, w: 40, h: 10 }])
  assert.deepEqual(a, b)
  assert.ok(a.lines.length > 0, "守卫本身要真的吸到，否则深比无意义")
})