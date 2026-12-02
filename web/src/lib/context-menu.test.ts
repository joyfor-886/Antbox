import assert from "node:assert/strict"
import test from "node:test"

import {
  clampContextMenuPosition,
  contextMenuHeight,
  findContextItem,
  flattenContextItems,
  type ContextMenuSource,
} from "./context-menu"

const source: ContextMenuSource = {
  x: 100,
  y: 200,
  label: "画布操作",
  sections: [
    { items: [{ id: "zoom-in", label: "放大" }, { id: "zoom-out", label: "缩小" }] },
    { items: [{ id: "remove", label: "移除", danger: true, confirmLabel: "确认移除", confirmNote: "只移除当前批次项" }] },
  ],
}

test("右键菜单按条目与分隔区估算高度", () => {
  assert.ok(contextMenuHeight(source, "remove") > contextMenuHeight(source, null))
})

test("估算高度把标题行与分组标题算进去", () => {
  const bare: ContextMenuSource = { x: 0, y: 0, sections: [{ items: [{ id: "a", label: "A" }] }] }
  const withLabel: ContextMenuSource = { x: 0, y: 0, sections: [{ label: "视图", items: [{ id: "a", label: "A" }] }] }
  // 单条菜单 = 内边距 + 标题行 + 1 项；漏掉标题行会让长菜单顶出视口下沿。
  assert.ok(contextMenuHeight(bare, null) >= 12 + 28 + 32)
  assert.ok(contextMenuHeight(withLabel, null) > contextMenuHeight(bare, null))
})

test("量到的真实高度参与夹取", () => {
  const viewport = { width: 1000, height: 800 }
  const estimated = clampContextMenuPosition({ ...source, x: 100, y: 700 }, viewport, null)
  const measured = clampContextMenuPosition({ ...source, x: 100, y: 700 }, viewport, null, 451)
  assert.equal(measured.y, 800 - 451 - 8)
  assert.ok(measured.y < estimated.y, `估算 ${estimated.y} 应比实测 ${measured.y} 更靠下`)
})

test("右键菜单不会越过视口右下边界", () => {
  const position = clampContextMenuPosition(
    { ...source, x: 1900, y: 1200 },
    { width: 2000, height: 1000 },
    null,
  )
  assert.equal(position.x, 2000 - 240 - 8)
  assert.ok(position.y + contextMenuHeight(source, null) <= 1000 - 8)
})

test("右键菜单展平与查找动作项", () => {
  assert.deepEqual(flattenContextItems(source.sections).map((item) => item.id), ["zoom-in", "zoom-out", "remove"])
  assert.equal(findContextItem(source.sections, "remove")?.confirmLabel, "确认移除")
})
