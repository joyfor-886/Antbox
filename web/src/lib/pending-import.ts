/**
 * 首页 → 工作面的内存交接：File[] 只在本会话内存里停留一次，
 * 目标页面 mount 后取走并走各自的导入函数；不落 localStorage。
 */
export type PendingModule = "imagefix" | "idphoto" | "batch" | "print"

const staged = new Map<PendingModule, File[]>()

export function stageFiles(module: PendingModule, files: File[]): void {
  if (files.length > 0) staged.set(module, files)
}

export function takeStagedFiles(module: PendingModule): File[] | undefined {
  const files = staged.get(module)
  staged.delete(module)
  return files
}
