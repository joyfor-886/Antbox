/**
 * 清场顺序：先让内核物理删暂存，成功后才清本地 UI / 工作区。
 *
 * 失败时一个本地状态都不许动：客户像素还在 staging 里，界面却显示「已清空」
 * 是本项目的红线假成功。纯函数化是为了让 node:test 直接验「失败不回调」。
 */
export type PurgeResult = { ok: true } | { ok: false; error: string }

export type ClearAllHooks = {
  /** 内核 `purgeStaging()`；失败必须返回 ok=false，不能 throw 后假装成功。 */
  purge: () => Promise<PurgeResult>
  /** 打印页自己的局部状态：layouts / layoutExport / range / 错误条。 */
  resetUi: () => void
  /** App 级工作区 + 当前批量套打页面。 */
  resetWorkspaces: () => void
  /** 最近批次（含 localStorage 与本轮内存）。 */
  clearRecentBatches: () => void
}

export async function clearAllSafely(hooks: ClearAllHooks): Promise<PurgeResult> {
  let purged: PurgeResult
  try {
    purged = await hooks.purge()
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  if (!purged.ok) return purged

  // 内核已经删了；后面全是内存清理，不应因某个工作区异常把物理成功报成失败。
  hooks.resetUi()
  hooks.resetWorkspaces()
  hooks.clearRecentBatches()
  return { ok: true }
}
