import test from "node:test"
import assert from "node:assert/strict"

import {
  commitEditHistory,
  createEditHistory,
  redoEditHistory,
  resetEditHistory,
  sameJson,
  undoEditHistory,
} from "@/lib/edit-history"

test("初始历史没有可撤销/可重做步骤", () => {
  const history = createEditHistory(["a"])
  assert.deepEqual(history.current, ["a"])
  assert.equal(undoEditHistory(history), null)
  assert.equal(redoEditHistory(history), null)
})

test("历史值是 0/空串等假值时仍可撤销与重做（!prev 判空会静默丢步）", () => {
  const num = createEditHistory<number>(0)
  num.current = 1
  assert.equal(commitEditHistory(num, 0), true)
  assert.equal(undoEditHistory(num), 0)          // 修复前把 0 当「没有可撤销」
  assert.equal(num.current, 0)
  assert.equal(redoEditHistory(num), 1)

  const str = createEditHistory<string>("")
  str.current = "x"
  assert.equal(commitEditHistory(str, ""), true)
  assert.equal(undoEditHistory(str), "")
  assert.equal(redoEditHistory(str), "x")
})

test("提交后能撤销，再重做回最新状态", () => {
  const history = createEditHistory(["a"])
  history.current = ["b"]
  assert.equal(commitEditHistory(history, ["a"]), true)
  history.current = ["c"]
  assert.equal(commitEditHistory(history, ["b"]), true)

  assert.deepEqual(undoEditHistory(history), ["b"])
  assert.deepEqual(history.current, ["b"])
  assert.deepEqual(redoEditHistory(history), ["c"])
  assert.deepEqual(history.current, ["c"])
})

test("连续撤两步后，重做按相反顺序恢复", () => {
  const history = createEditHistory([0])
  history.current = [1]
  commitEditHistory(history, [0])
  history.current = [2]
  commitEditHistory(history, [1])

  assert.deepEqual(undoEditHistory(history), [1])
  assert.deepEqual(undoEditHistory(history), [0])
  assert.deepEqual(redoEditHistory(history), [1])
  assert.deepEqual(redoEditHistory(history), [2])
  assert.equal(redoEditHistory(history), null)
})

test("新编辑会截断重做栈", () => {
  const history = createEditHistory(["a"])
  history.current = ["b"]
  commitEditHistory(history, ["a"])
  undoEditHistory(history) // current=a, future=[b]
  history.current = ["x"]
  commitEditHistory(history, ["a"]) // 新一步，future 清空
  assert.equal(redoEditHistory(history), null)
})

test("历史按 limit 截断最旧的一步", () => {
  const history = createEditHistory([0], 2)
  for (let i = 1; i <= 4; i += 1) {
    history.current = [i]
    commitEditHistory(history, [i - 1])
  }
  assert.deepEqual(history.past, [[2], [3]])
  assert.deepEqual(undoEditHistory(history), [3])
  assert.deepEqual(undoEditHistory(history), [2])
  assert.equal(undoEditHistory(history), null)
})

test("reset 清空两侧并重置基线", () => {
  const history = createEditHistory(["a"])
  history.current = ["b"]
  commitEditHistory(history, ["a"])
  undoEditHistory(history)
  resetEditHistory(history, ["fresh"])
  assert.deepEqual(history.past, [])
  assert.deepEqual(history.future, [])
  assert.deepEqual(history.current, ["fresh"])
  assert.equal(undoEditHistory(history), null)
})

test("对象快照按内容比较，避免同值重复入栈", () => {
  const history = createEditHistory({ x: 1, y: [2] })
  assert.equal(commitEditHistory(history, { x: 1, y: [2] }), false)
  history.current = { x: 1, y: [3] }
  assert.equal(commitEditHistory(history, { x: 1, y: [2] }), true)
})

test("sameJson 对数组与对象做内容比较", () => {
  assert.equal(sameJson([1, { a: 2 }], [1, { a: 2 }]), true)
  assert.equal(sameJson([1], [1, 2]), false)
})
