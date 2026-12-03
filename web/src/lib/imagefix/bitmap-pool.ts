/**
 * 合成期源位图池：按页 uid 引用计数，最后一张用到它的版面画完就 close。
 *
 * 20 页 A4@300dpi 的源图如果同时挂在内存里，原生 RGBA 可到 GB 级；
 * 不能再等整批画完才统一 close。跨页共用同一张图时 retain > 1，不能被前一页提前关掉。
 */
export type PooledBitmap = {
  bitmap: ImageBitmap
  width: number
  height: number
}

type Entry = {
  promise: Promise<PooledBitmap>
  refs: number
}

export class BitmapPool {
  private entries = new Map<string, Entry>()

  /** 每次 acquire 都增加一个引用；同一个 uid 只解码一次。 */
  acquire(uid: string, load: () => Promise<PooledBitmap>): Promise<PooledBitmap> {
    let entry = this.entries.get(uid)
    if (!entry) {
      entry = { promise: load(), refs: 0 }
      this.entries.set(uid, entry)
    }
    entry.refs += 1
    return entry.promise
  }

  /** 释放一个引用；归零立即从池里摘掉，并在解码完成后 close。 */
  release(uid: string): void {
    const entry = this.entries.get(uid)
    if (!entry) return
    entry.refs -= 1
    if (entry.refs > 0) return
    this.entries.delete(uid)
    void entry.promise.then(
      (value) => value.bitmap.close(),
      () => { /* 解码失败没有位图可关 */ },
    )
  }

  /** 异常兜底：把池里剩下的引用全部关掉，不让一次失败拖住整批内存。 */
  async closeAll(): Promise<void> {
    const pending = [...this.entries.values()]
    this.entries.clear()
    for (const entry of pending) {
      try {
        const value = await entry.promise
        value.bitmap.close()
      } catch {
        // 失败项没有可关闭的位图
      }
    }
  }

  /** 仅测试/诊断：当前仍有引用的 uid 数，不代表原生内存。 */
  get size(): number {
    return this.entries.size
  }
}
