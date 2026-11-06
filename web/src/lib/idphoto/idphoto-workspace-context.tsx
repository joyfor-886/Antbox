import { createContext, useContext } from "react"

import { useIdphotoWorkspace, type IdphotoWorkspace } from "./use-idphoto-workspace"

const Ctx = createContext<IdphotoWorkspace | null>(null)

/** 证件照工作面状态容器：挂在 App 级（Routes 外），切路由不卸载。 */
export function IdphotoWorkspaceProvider({ children }: { children: React.ReactNode }) {
  const ws = useIdphotoWorkspace()
  return <Ctx.Provider value={ws}>{children}</Ctx.Provider>
}

export function useIdphotoWorkspaceContext(): IdphotoWorkspace {
  const ws = useContext(Ctx)
  if (!ws) throw new Error("useIdphotoWorkspaceContext must be used inside IdphotoWorkspaceProvider")
  return ws
}
