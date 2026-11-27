import { createContext, useContext } from "react"

import { useImageFixWorkspace, type ImageFixWorkspace } from "./use-imagefix-workspace"

const Ctx = createContext<ImageFixWorkspace | null>(null)

/** 图片矫正工作面状态容器：App 级（Routes 外），跨 imagefix/print/idphoto 都保持。 */
export function ImageFixWorkspaceProvider({ children }: { children: React.ReactNode }) {
  const ws = useImageFixWorkspace()
  return <Ctx.Provider value={ws}>{children}</Ctx.Provider>
}

export function useImageFixWorkspaceContext(): ImageFixWorkspace {
  const ws = useContext(Ctx)
  if (!ws) throw new Error("useImageFixWorkspaceContext must be used inside ImageFixWorkspaceProvider")
  return ws
}
