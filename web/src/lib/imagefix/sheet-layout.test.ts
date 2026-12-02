import test from "node:test"
import assert from "node:assert/strict"

import {
  clampItemPos, clampWidth, fontSizePct, imageHeightPct, materializeAuto, nextRot, normRot, snapRot,
} from "@/lib/imagefix/sheet-layout"

test("图片高度按像素长宽比换算成纸高百分比", () => {
  // A5 竖版 148×210；宽 50% = 74mm；源 2008×3102（高/宽 1.5448）→ 高 114.3mm → 54.4%
  const h = imageHeightPct(50, 148, 210, 2008, 3102)
  assert.ok(Math.abs(h - 54.43) < 0.05, String(h))
  assert.equal(imageHeightPct(50, 148, 210, 0, 0), 50, "拿不到源尺寸时按正方形兜底，不许 NaN")
})

test("拖动护栏：元素中心不许离开纸面（允许出血一半）", () => {
  assert.deepEqual(clampItemPos(-30, -30, 40, 40), { x: -20, y: -20 })
  assert.deepEqual(clampItemPos(120, 130, 40, 40), { x: 80, y: 80 })
  assert.deepEqual(clampItemPos(10, 20, 30, 30), { x: 10, y: 20 }, "纸内位置原样返回")
})

test("宽度护栏：太小/太大/NaN 都被夹住", () => {
  assert.equal(clampWidth(0), 4)
  assert.equal(clampWidth(999), 400)
  assert.equal(clampWidth(Number.NaN), 50)
  assert.equal(clampWidth(63.5), 63.5)
})

test("字号 pt → 占纸高百分比（12pt 在 210mm 纸上约 2.016%）", () => {
  const pct = fontSizePct(12, 210)
  assert.ok(Math.abs(pct - 2.0163) < 0.001, String(pct))
  assert.equal(fontSizePct(1, 210), fontSizePct(6, 210), "低于下限按 6pt 算")
})

test("自动档物化：边距内 contain 居中，一条 image 元素", () => {
  // A4 210×297，边距 10，成品 1000×1414（高/宽 1.414）
  const items = materializeAuto({
    pageUid: "p1", paperW: 210, paperH: 297, marginMm: 10, scale: 1, srcW: 1000, srcH: 1414,
  })
  assert.equal(items.length, 1)
  const it = items[0]
  assert.equal(it.kind, "image")
  assert.equal(it.rot, 0)
  // 100% 宽度 = min(190, 277/1.414=195.9) = 190mm → 90.48% of 210
  assert.ok(Math.abs(it.w - 90.476) < 0.01, String(it.w))
  // 高度 = 190*1.414=268.7mm → 90.47% of 297；居中 → x=(100-90.476)/2=4.76, y=4.76
  assert.ok(Math.abs(it.x - 4.762) < 0.01 && Math.abs(it.y - 4.762) < 0.02, `${it.x},${it.y}`)

  // scale 0.5 → 宽度减半，仍居中
  const half = materializeAuto({
    pageUid: "p1", paperW: 210, paperH: 297, marginMm: 10, scale: 0.5, srcW: 1000, srcH: 1414,
  })[0]
  assert.ok(Math.abs(half.w - 45.238) < 0.01, String(half.w))
  assert.ok(Math.abs(half.x - 27.38) < 0.02)
})

test("旋转：按钮/快捷键按 90° 步进，任意拖动角度都能继续加", () => {
  assert.equal(nextRot(0), 90)
  assert.equal(nextRot(90), 180)
  assert.equal(nextRot(180), 270)
  assert.equal(nextRot(270), 0)
  assert.equal(nextRot(37), 90)     // 先归到最近的 90° 档再进位
  assert.equal(nextRot(359), 90)
})

test("拖动旋转：0–360 归一化，贴近 0/90/180/270 时吸附", () => {
  assert.equal(normRot(-90), 270)
  assert.equal(normRot(370), 10)
  assert.equal(normRot(Number.NaN), 0)
  assert.equal(snapRot(87), 90)
  assert.equal(snapRot(86.5), 90)
  assert.equal(snapRot(92), 90)     // 90 的另一侧同理
  assert.equal(snapRot(85), 85)     // 差 5° 不吸附，保留自由角度
  assert.equal(snapRot(44), 44)
  assert.equal(snapRot(268), 270)
})
