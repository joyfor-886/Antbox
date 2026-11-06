import { createContext, useContext } from "react"

import { useDocscanWorkspace, type DocscanWorkspace } from "./use-docscan-workspace"

const Ctx = createContext<DocscanWorkspace | null>(null)

/** 试卷扫描工作面状态容器：App 级（Routes 外），跨 docscan/print/idphoto 都保持。 */
export function DocscanWorkspaceProvider({ children }: { children: React.ReactNode }) {
  const ws = useDocscanWorkspace()
  return <Ctx.Provider value={ws}>{children}</Ctx.Provider>
}

export function useDocscanWorkspaceContext(): DocscanWorkspace {
  const ws = useContext(Ctx)
  if (!ws) throw new Error("useDocscanWorkspaceContext must be used inside DocscanWorkspaceProvider")
  return ws
}
