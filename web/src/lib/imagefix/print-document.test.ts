import test from "node:test"
import assert from "node:assert/strict"

import { buildPrintDocument, forEachWithConcurrency, printPlacementMm } from "@/lib/imagefix/print-document"

const img = (widthPx: number, heightPx: number, src = "http://x/a.png") => ({ src, widthPx, heightPx })

test("有限并发队列不超过 limit，且每个元素恰好执行一次", async () => {
  let active = 0
  let peak = 0
  const seen: number[] = []
  await forEachWithConcurrency([0, 1, 2, 3, 4, 5, 6], 2, async (value) => {
    active += 1
    peak = Math.max(peak, active)
    seen.push(value)
    await new Promise((resolve) => setTimeout(resolve, 5))
    active -= 1
  })
  assert.equal(peak, 2)
  assert.deepEqual([...seen].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6])
})

test("空队列与 limit=0 都不挂起", async () => {
  await forEachWithConcurrency([], 2, async () => undefined)
  let calls = 0
  await forEachWithConcurrency([1], 0, async () => { calls += 1 })
  assert.equal(calls, 1)
})

test("打印文档：@page 用所选纸张，横版交换宽高", () => {
  const html = buildPrintDocument({
    images: [img(500, 700)], widthMm: 148, heightMm: 210, marginMm: 12,
    fit: "contain", landscape: false,
  })
  assert.match(html, /@page \{ size: 148mm 210mm; margin: 0; \}/)

  const land = buildPrintDocument({
    images: [img(500, 700)], widthMm: 148, heightMm: 210, marginMm: 3,
    fit: "contain", landscape: true,
  })
  assert.match(land, /@page \{ size: 210mm 148mm; margin: 0; \}/)
})

test("打印文档：图片按 300dpi 写死毫米尺寸，不再用 96dpi 的 max-width 猜", () => {
  // 500×700 @300dpi = 42.3333×59.2667mm；旧实现会按 500 CSS px（96dpi）画成 132.29mm。
  const html = buildPrintDocument({
    images: [img(500, 700)], widthMm: 210, heightMm: 297, marginMm: 3, fit: "contain",
  })
  assert.match(html, /width:42\.3333mm;height:59\.2667mm/)
  assert.ok(!html.includes("max-width: 100%"), "不该再出现 96dpi 的百分比缩放")
  assert.match(html, /position: absolute/)
})

test("打印文档：scale 直接进物理尺寸（contain），并夹在 25–200%", () => {
  const layout = { widthMm: 210, heightMm: 297, marginMm: 3, fit: "contain" as const }
  assert.equal(printPlacementMm(img(500, 700), { ...layout, scale: 0.5 }).w, 21.1667)
  assert.equal(printPlacementMm(img(500, 700), { ...layout, scale: 9 }).w, 84.6667)
  assert.equal(printPlacementMm(img(500, 700), { ...layout, scale: 0 }).w, 10.5833)

  const html = buildPrintDocument({ images: [img(500, 700)], ...layout, scale: 0.5 })
  assert.match(html, /width:21\.1667mm;height:29\.6333mm/)
})

test("打印文档：stretch 铺满可印区（仍按 scale 缩放，超出纸边居中裁切）", () => {
  const rect = printPlacementMm(img(500, 700), {
    widthMm: 210, heightMm: 297, marginMm: 0, fit: "stretch", scale: 1.2,
  })
  assert.equal(rect.x, -20.9973)   // (2480-2976)/2 = -248px
  assert.equal(rect.y, -29.718)    // (3508-4210)/2 = -351px
  assert.equal(rect.w, 251.968)    // 2480×1.2 = 2976px
  assert.equal(rect.h, 356.4467)   // 3508×1.2 = 4210px
})

test("打印文档：标题与图片 URL 都转义，页数与图片数一致", () => {
  const html = buildPrintDocument({
    images: [img(500, 700, "http://x/a.png?q=1&b=2"), img(500, 700, "http://x/b.png")],
    widthMm: 210, heightMm: 297, marginMm: 0, fit: "contain",
    title: `<script>alert("x")</script>`,
  })
  assert.ok(!html.includes("<script>alert"), "标题没转义")
  assert.ok(html.includes("q=1&amp;b=2"), "图片 URL 没转义 &")
  assert.equal((html.match(/<section class="sheet"/g) || []).length, 2)
})

test("打印文档：边距把版面吃光要报错，不静默钳值", () => {
  assert.throws(() => buildPrintDocument({
    images: [img(500, 700)], widthMm: 100, heightMm: 120, marginMm: 80, fit: "contain",
  }), /边距把纸面吃光了/)
})
