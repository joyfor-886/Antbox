import test from "node:test"
import assert from "node:assert/strict"

import { parsePrinterMedia, parsePrinterOrientation, printerLayout } from "@/lib/print-paper"

test("CUPS/IPP 的 media 标准名认出预设纸", () => {
  assert.deepEqual(parsePrinterMedia("iso_a5_148x210mm"), {
    paper: "a5", paperWmm: 148, paperHmm: 210, label: "A5 148×210mm",
  })
  assert.equal(parsePrinterMedia("iso_a4_210x297mm")?.paper, "a4")
  assert.equal(parsePrinterMedia("na_letter_8.5x11in")?.paper, "letter")
  assert.equal(parsePrinterMedia("na_legal_8.5x14in")?.paper, "legal")
})

test("驱动给裸名字也认：A4 / letter / 16K（不分大小写）", () => {
  assert.equal(parsePrinterMedia("A4")?.paper, "a4")
  assert.equal(parsePrinterMedia("Letter")?.paper, "letter")
  assert.equal(parsePrinterMedia("16k")?.paper, "16k")
})

test("Windows DEVMODE 的 dmPaperSize 数字码只认常见几种", () => {
  assert.equal(parsePrinterMedia("9")?.paper, "a4")
  assert.equal(parsePrinterMedia("1")?.paper, "letter")
  assert.equal(parsePrinterMedia("13")?.paper, "b5")
  assert.equal(parsePrinterMedia("88"), null, "没收录的码要如实不认，不能随便映射")
})

test("不认识的尺寸串落到自定义，单位 in 要换算", () => {
  assert.deepEqual(parsePrinterMedia("jis_b5_182x257mm"), {
    paper: "custom", paperWmm: 182, paperHmm: 257, label: "自定义 182×257mm",
  })
  const inch = parsePrinterMedia("8.5x13in")
  assert.equal(inch?.paper, "custom")
  assert.equal(inch?.paperWmm, 215.9)
  assert.equal(inch?.paperHmm, 330.2)
})

test("6 寸照片纸：CUPS 名、英寸写法与驱动自定义名都认成 4x6，不再当成 4×6mm", () => {
  for (const raw of [
    "na_index-4x6_4x6in",
    "na_index-4x6",
    "4x6",
    "4x6in",
    "Photo 4x6",
    "photo_4x6_paper",
  ]) {
    assert.deepEqual(parsePrinterMedia(raw), {
      paper: "4x6", paperWmm: 101.6, paperHmm: 152.4, label: "4×6 101.6×152.4mm",
    }, raw)
  }
  // 真·4×6mm 不在相纸护栏内：不能因为字符串里有 4x6 就认成照片纸。
  assert.equal(parsePrinterMedia("4x6mm"), null)
})

test("SRA3 的裸名与 IPP 尺寸名都认", () => {
  assert.equal(parsePrinterMedia("sra3")?.paper, "sra3")
  assert.deepEqual(parsePrinterMedia("iso_sra3_320x450mm"), {
    paper: "sra3", paperWmm: 320, paperHmm: 450, label: "SRA3 320×450mm",
  })
})

test("无单位尺寸串只接受整串就是 WxH，不吞驱动名里的片段", () => {
  // 这正是 PRINT-CENTER-PLAN §3.2 第 2 条（6 寸驱动识别）的回归点：旧正则会把 "na_index-4x6_4x6in" 里的 4x6 当 4×6mm。
  assert.equal(parsePrinterMedia("weird_4x6_junk"), null)
  assert.deepEqual(parsePrinterMedia("182x257"), {
    paper: "custom", paperWmm: 182, paperHmm: 257, label: "自定义 182×257mm",
  })
})

test("尺寸离谱或空串一律 null——界面据此说「没报纸张」，不猜", () => {
  assert.equal(parsePrinterMedia(""), null)
  assert.equal(parsePrinterMedia(undefined), null)
  assert.equal(parsePrinterMedia("unknown-media"), null)
  assert.equal(parsePrinterMedia("20x30mm"), null)
  assert.equal(parsePrinterMedia("3000x2000mm"), null)
})

test("方向码：IPP 3/4 与 DEVMODE 1/2 都要认，文字也认", () => {
  assert.equal(parsePrinterOrientation("3"), "portrait")
  assert.equal(parsePrinterOrientation("4"), "landscape")
  assert.equal(parsePrinterOrientation("1"), "portrait")
  assert.equal(parsePrinterOrientation("2"), "landscape")
  assert.equal(parsePrinterOrientation("Landscape"), "landscape")
  assert.equal(parsePrinterOrientation(""), null)
  assert.equal(parsePrinterOrientation("9"), null)
})

test("printerLayout 一次给出纸与方向；缺项互不牵连", () => {
  const both = printerLayout({ media: "iso_a5_148x210mm", orientation: "4" })
  assert.equal(both.paper?.paper, "a5")
  assert.equal(both.orientation, "landscape")

  const partial = printerLayout({ media: "", orientation: "3" })
  assert.equal(partial.paper, null)
  assert.equal(partial.orientation, "portrait")

  assert.deepEqual(printerLayout(null), { paper: null, orientation: null })
})
