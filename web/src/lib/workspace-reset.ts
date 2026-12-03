/**
 * 工作区清场登记处：打印中心的「清空今日客户文件」是全局动作，
 * 必须把 App 级工作区（证件照 / 图片矫正）和在场的批量套打页面一起清掉。
 *
 * 不在 PrintPage 里直接 import 各工作区 hook：那会把页面绑成所有工作区的
 * 所有者，也会让路由没挂载的页面被误创建。各工作区自己登记一个同步清场函数。
 */
type WorkspaceReset = () => void

const resetters = new Set<WorkspaceReset>()

/** 返回注销函数；effect cleanup 调它，避免热更新/卸载后留下旧闭包。 */
export function registerWorkspaceReset(reset: WorkspaceReset): () => void {
  resetters.add(reset)
  return () => {
    resetters.delete(reset)
  }
}

/**
 * 同步清空所有已登记工作区。清场只应在内核 `purgeStaging()` 成功后调用；
 * 单个工作区清场抛错不能阻断其他工作区，也不能把已成功的物理清场报成失败。
 */
export function resetAllWorkspaces(): void {
  for (const reset of [...resetters]) {
    try {
      reset()
    } catch (err) {
      console.warn("[workspace-reset] 工作区清场失败，继续清其他工作区", err)
    }
  }
}
