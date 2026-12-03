import assert from "node:assert/strict"
import { test } from "node:test"

import { stageFiles, takeStagedFiles } from "./pending-import"

test("print 交接只取一次，取走即清空", () => {
  const file = new File(["x"], "page.jpg", { type: "image/jpeg" })
  stageFiles("print", [file])
  assert.deepEqual(takeStagedFiles("print"), [file])
  assert.equal(takeStagedFiles("print"), undefined)
})

test("空文件不覆盖已排队的交接", () => {
  const file = new File(["y"], "page.pdf", { type: "application/pdf" })
  stageFiles("print", [file])
  stageFiles("print", [])
  assert.deepEqual(takeStagedFiles("print"), [file])
})
