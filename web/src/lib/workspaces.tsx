/*
 * workspaces.tsx —— 两个工作面（证件照 / 试卷扫描）的 App 级状态容器。
 *
 * 挂在 <BrowserRouter> 内、Routes 外：任何路由切换都不卸载工作状态，
 * 误触切 tab / 浏览器前进后退都无损失。最近批次记录器（BatchRecorder）
 * 在容器内、Router 内，监听路由切走时把工作会话落成最近批次。
 */
import type { ReactNode } from "react"

import { DocscanWorkspaceProvider } from "@/lib/docscan/workspace-context"
import { IdphotoWorkspaceProvider } from "@/lib/idphoto/idphoto-workspace-context"
import { BatchRecorder } from "@/lib/recent-batches"

export function WorkspaceProviders({ children }: { children: ReactNode }) {
  return (
    <IdphotoWorkspaceProvider>
      <DocscanWorkspaceProvider>
        <BatchRecorder />
        {children}
      </DocscanWorkspaceProvider>
    </IdphotoWorkspaceProvider>
  )
}
