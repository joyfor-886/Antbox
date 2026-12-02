/**
 * 通用编辑历史：只负责「栈」本身，不关心 React、不关心合并节奏。
 *
 * 调用方把连续拖动合并成一步后，用 `commitEditHistory` 提交这一步的初始快照；
 * 撤销/重做只动 `current`/`past`/`future`，不触发任何副作用。
 * `current` 允许为 null：编辑器刚换页、还没测出第一帧时就是空历史。
 */

export type EditHistory<T> = {
  past: T[]
  future: T[]
  current: T | null
  limit: number
}

/** 默认按 JSON 深比较；调用方数据都是普通对象/数组，够用且不引入依赖。 */
export function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export function createEditHistory<T>(current: T | null = null, limit = 30): EditHistory<T> {
  return { past: [], future: [], current, limit }
}

/** 换模板/换页：清空两边，把新状态作为基线，不产生可撤销步骤。 */
export function resetEditHistory<T>(history: EditHistory<T>, current: T | null): void {
  history.past = []
  history.future = []
  history.current = current
}

/**
 * 提交一步（`base` 是这一步开始前的状态）。与当前状态相同则不入栈。
 * 新编辑会截断重做栈。
 */
export function commitEditHistory<T>(
  history: EditHistory<T>,
  base: T,
  equal: (a: T, b: T) => boolean = sameJson,
): boolean {
  if (history.current !== null && equal(base, history.current)) return false
  history.past.push(base)
  if (history.past.length > history.limit) history.past.shift()
  history.future = []
  return true
}

/** 撤销一步；没有可撤销时返回 null。 */
export function undoEditHistory<T>(history: EditHistory<T>): T | null {
  // 空栈用 length 判：历史值可能是 0/""/false，!prev 会把合法状态当成「没有」
  if (history.past.length === 0) return null
  const prev = history.past.pop() as T
  if (history.current !== null) {
    history.future.push(history.current)
    if (history.future.length > history.limit) history.future.shift()
  }
  history.current = prev
  return prev
}

/** 重做一步；没有可重做时返回 null。 */
export function redoEditHistory<T>(history: EditHistory<T>): T | null {
  if (history.future.length === 0) return null
  const next = history.future.pop() as T
  if (history.current !== null) {
    history.past.push(history.current)
    if (history.past.length > history.limit) history.past.shift()
  }
  history.current = next
  return next
}
