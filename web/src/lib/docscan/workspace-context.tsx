import { createContext, useContext } from "react"
import { Outlet } from "react-router-dom"

import { useDocscanWorkspace, type DocscanWorkspace } from "./use-docscan-workspace"

const Ctx = createContext<DocscanWorkspace | null>(null)

/** Shared across /toolbox/docscan and /toolbox/print so the batch survives navigation. */
export function DocscanWorkspaceLayout() {
  const ws = useDocscanWorkspace()
  return (
    <Ctx.Provider value={ws}>
      <Outlet />
    </Ctx.Provider>
  )
}

export function useDocscanWorkspaceContext(): DocscanWorkspace {
  const ws = useContext(Ctx)
  if (!ws) throw new Error("useDocscanWorkspaceContext must be used inside DocscanWorkspaceLayout")
  return ws
}
