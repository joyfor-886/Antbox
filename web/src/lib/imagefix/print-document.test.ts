import test from "node:test"
import assert from "node:assert/strict"

import { blobToDataUrl, buildPrintDocument } from "@/lib/imagefix/print-document"

test("blobToDataUrl 按 mime 编码且可还原同一份字节", async () => {
  const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 250, 255])
  const url = await blobToDataUrl(new Blob([bytes], { type: "image/png" }))
  assert.ok(url.startsWith("data:image/png;base64,"))
  const back = Uint8Array.from(atob(url.slice(url.indexOf(",") + 1)), (c) => c.charCodeAt(0))
  assert.deepEqual(Array.from(back), Array.from(bytes))

  const noType = await blobToDataUrl(new Blob([bytes]))
  assert.ok(noType.startsWith("data:application/octet-stream;base64,"))
})

test("打印文档：@page 用所选纸张，横版交换宽高、边距进 padding", () => {
  const html = buildPrintDocument({
    images: ["http://x/a.png"], widthMm: 148, heightMm: 210, marginMm: 12,
    fit: "contain", landscape: false,
  })
  assert.match(html, /@page \{ size: 148mm 210mm; margin: 0; \}/)
  assert.match(html, /padding: 12mm/)

  const land = buildPrintDocument({
    images: ["http://x/a.png"], widthMm: 148, heightMm: 210, marginMm: 3,
    fit: "contain", landscape: true,
  })
  assert.match(land, /@page \{ size: 210mm 148mm; margin: 0; \}/)
})

test("打印文档：scale 直接进 max-width/max-height（contain）与宽高（stretch），并夹在 25–200%", () => {
  const base = { images: ["http://x/a.png"], widthMm: 210, heightMm: 297, marginMm: 3 }
  const half = buildPrintDocument({ ...base, fit: "contain", scale: 0.5 })
  assert.match(half, /max-width: 50%; max-height: 50%;/)

  const stretch = buildPrintDocument({ ...base, fit: "stretch", scale: 1.2 })
  assert.match(stretch, /width: 120%; height: 120%; object-fit: fill;/)

  assert.match(buildPrintDocument({ ...base, fit: "contain", scale: 9 }), /max-width: 200%;/)
  assert.match(buildPrintDocument({ ...base, fit: "contain", scale: 0 }), /max-width: 25%;/)
})

test("打印文档：标题与图片 URL 都转义，页数与图片数一致", () => {
  const html = buildPrintDocument({
    images: ["http://x/a.png?q=1&b=2", "http://x/b.png"], widthMm: 210, heightMm: 297,
    marginMm: 0, fit: "contain", title: `<script>alert("x")</script>`,
  })
  assert.ok(!html.includes("<script>alert"), "标题没转义")
  assert.ok(html.includes("q=1&amp;b=2"), "图片 URL 没转义 &")
  assert.equal((html.match(/<section class="sheet/g) || []).length, 2)
})

test("打印文档：边距不能把版面吃光（钳到半页以内）", () => {
  const html = buildPrintDocument({
    images: ["http://x/a.png"], widthMm: 100, heightMm: 120, marginMm: 80, fit: "contain",
  })
  assert.match(html, /padding: 49mm/)   // min(100,120)/2 - 1
})
