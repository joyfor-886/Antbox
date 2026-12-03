/**
 * 打印中心物理尺寸合同回归（PRINT-CENTER-PLAN Phase 0 验收门禁）。
 *
 * 三张黄金样张（500×700 / 1080×2400 / 2480×3508）在「打印文档」与「内核导出 PDF」
 * 两条路径必须落在同一个物理矩形上。合同值在 docs/print-size-contract.json，
 * 内核侧由 kernel/tests/test_print_size_contract.py 读同一份文件 —— 两边对不上就红。
 */
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { basename, resolve } from "node:path"

import { buildPrintDocument, printPlacementMm } from "@/lib/imagefix/print-document"

type Sample = {
  name: string
  widthPx: number
  heightPx: number
  rectPx: [number, number, number, number]
  rectMm: [number, number, number, number]
}

type Contract = {
  paper: string
  paperMm: [number, number]
  marginMm: number
  dpi: number
  pagePx: [number, number]
  pagePt: [number, number]
  samples: Sample[]
  landscapeSample: {
    name: string
    paperMm: [number, number]
    dpi: number
    pagePx: [number, number]
    pagePt: [number, number]
    widthPx: number
    heightPx: number
    rectPx: [number, number, number, number]
    rectMm: [number, number, number, number]
  }
}

function repoRoot(): string {
  const cwd = process.cwd()
  return basename(cwd) === "web" ? resolve(cwd, "..") : cwd
}

const contract = JSON.parse(
  readFileSync(resolve(repoRoot(), "docs/print-size-contract.json"), "utf8"),
) as Contract

for (const sample of contract.samples) {
  test(`打印文档物理矩形与内核合同一致：${sample.name} @ ${contract.paper}`, () => {
    const [paperW, paperH] = contract.paperMm
    const rect = printPlacementMm(
      { widthPx: sample.widthPx, heightPx: sample.heightPx },
      {
        widthMm: paperW,
        heightMm: paperH,
        marginMm: contract.marginMm,
        fit: "contain",
        scale: 1,
        dpi: contract.dpi,
      },
    )
    const actual = [rect.x, rect.y, rect.w, rect.h]
    sample.rectMm.forEach((expected, i) => {
      assert.ok(
        Math.abs(actual[i] - expected) <= 0.001,
        `${sample.name} 第 ${i} 个分量：打印文档 ${actual[i]}mm ≠ 合同 ${expected}mm`,
      )
    })

    const html = buildPrintDocument({
      images: [{ src: "http://127.0.0.1:26791/api/staged/sha256:test", widthPx: sample.widthPx, heightPx: sample.heightPx }],
      widthMm: paperW,
      heightMm: paperH,
      marginMm: contract.marginMm,
      fit: "contain",
      scale: 1,
      title: sample.name,
    })
    const [x, y, w, h] = sample.rectMm
    assert.ok(
      html.includes(`left:${x}mm;top:${y}mm;width:${w}mm;height:${h}mm`),
      `${sample.name} 打印文档没写死合同矩形`,
    )
    assert.ok(html.includes(`@page { size: ${paperW}mm ${paperH}mm; margin: 0; }`))
  })
}

test("合同页尺寸与 A4@300dpi 一致（防止合同文件被改成别的纸）", () => {
  assert.deepEqual(contract.pagePx, [2480, 3508])
  assert.deepEqual(contract.pagePt, [595.28, 841.89])
})

test("横向打印文档与 A4 横版合同一致（REVIEW-2026-12-03 P1-4）", () => {
  const sample = contract.landscapeSample
  const [paperW, paperH] = sample.paperMm
  const rect = printPlacementMm(
    { widthPx: sample.widthPx, heightPx: sample.heightPx },
    {
      widthMm: paperW,
      heightMm: paperH,
      marginMm: contract.marginMm,
      fit: "contain",
      scale: 1,
      dpi: sample.dpi,
    },
  )
  const actual = [rect.x, rect.y, rect.w, rect.h]
  sample.rectMm.forEach((expected, i) => {
    assert.ok(
      Math.abs(actual[i] - expected) <= 0.001,
      `${sample.name} 第 ${i} 个分量：打印文档 ${actual[i]}mm ≠ 合同 ${expected}mm`,
    )
  })

  const html = buildPrintDocument({
    images: [{ src: "http://127.0.0.1:26791/api/staged/sha256:test", widthPx: sample.widthPx, heightPx: sample.heightPx }],
    // 打印文档的入参永远是**竖版**物理尺寸；横版只由 landscape 布尔决定。
    widthMm: paperH,
    heightMm: paperW,
    marginMm: contract.marginMm,
    fit: "contain",
    scale: 1,
    landscape: true,
    title: sample.name,
  })
  const [x, y, w, h] = sample.rectMm
  assert.ok(html.includes(`left:${x}mm;top:${y}mm;width:${w}mm;height:${h}mm`))
  assert.ok(html.includes(`@page { size: ${paperW}mm ${paperH}mm; margin: 0; }`))
  assert.ok(html.includes(`@page { size: ${paperW}mm ${paperH}mm; margin: 0; }`))
})
