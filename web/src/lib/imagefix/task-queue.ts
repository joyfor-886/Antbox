/**
 * 交互优先双队列串行闸（从 use-imagefix-workspace 抽出，便于竞态测试）。
 *
 * 一次只推进一件事，避免并发打满门店机器；手动交互（拖四角/调参/手动拉直/
 * 导出）进 high 队列，排在后台批量找边/重增强（normal）前面。
 * `onPending(+1/-1)` 用于驱动界面的排队计数，净和为 0。
 */
export type TaskQueue = {
  enqueue<T>(task: () => Promise<T>, opts?: { priority?: "high" | "normal" }): Promise<T>
}

export function createTaskQueue(onPending: (delta: 1 | -1) => void): TaskQueue {
  const high: Array<() => Promise<void>> = []
  const normal: Array<() => Promise<void>> = []
  let running = false

  const pump = () => {
    if (running) return
    const next = high.shift() ?? normal.shift()
    if (!next) return
    running = true
    void next().finally(() => {
      running = false
      onPending(-1)
      pump()
    })
  }

  const enqueue = <T,>(task: () => Promise<T>, opts?: { priority?: "high" | "normal" }): Promise<T> => {
    onPending(1)
    return new Promise<T>((resolve, reject) => {
      const entry = async () => {
        try {
          resolve(await task())
        } catch (err) {
          reject(err)
        }
      }
      if (opts?.priority === "high") high.push(entry)
      else normal.push(entry)
      pump()
    })
  }

  return { enqueue }
}
