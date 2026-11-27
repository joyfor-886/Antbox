import test from "node:test"
import assert from "node:assert/strict"

import { evaluateResult } from "@/lib/idphoto/framing"

test("显示值落在参考带内时不再误报头偏小", () => {
  // 0.6295 × 100 显示为 63%，与兜底下限 63% 是同一个数。
  const result = evaluateResult({ head_ratio: 0.6295, top_ratio: 0.08, center_ratio: 0.5 })
  assert.equal(result?.passes, true)
  assert.deepEqual(result?.issues, [])
})

test("显示值低于下限或高于上限时仍给出对应提示", () => {
  const small = evaluateResult({ head_ratio: 0.6249, top_ratio: 0.08, center_ratio: 0.5 })
  assert.equal(small?.passes, false)
  assert.equal(small?.issues[0]?.code, "head_small")

  const large = evaluateResult({ head_ratio: 0.7051, top_ratio: 0.08, center_ratio: 0.5 })
  assert.equal(large?.passes, false)
  assert.equal(large?.issues[0]?.code, "head_large")
})
