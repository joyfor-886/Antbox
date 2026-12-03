/*
 * workspaces.tsx —— 两个工作面（证件照 / 图片矫正）的 App 级状态容器。
 *
 * 挂在 <BrowserRouter> 内、Routes 外：任何路由切换都不卸载工作状态，
 * 误触切 tab / 浏览器前进后退都无损失。最近批次记录器（BatchRecorder）
 * 在容器内、Router 内，监听路由切走时把工作会话落成最近批次。
 */
import type { ReactNode } from "react"

import { ImageFixWorkspaceProvider } from "@/lib/imagefix/workspace-context"
import { IdphotoWorkspaceProvider } from "@/lib/idphoto/idphoto-workspace-context"
import { ImageFixQueueBridge } from "@/lib/print/imagefix-bridge"
import { PrintQueueProvider } from "@/lib/print/queue-context"
import { BatchRecorder } from "@/lib/recent-batches"

export function WorkspaceProviders({ children }: { children: ReactNode }) {
  return (
    <PrintQueueProvider>
      <IdphotoWorkspaceProvider>
        <ImageFixWorkspaceProvider>
          <ImageFixQueueBridge />
          <BatchRecorder />
          {children}
        </ImageFixWorkspaceProvider>
      </IdphotoWorkspaceProvider>
    </PrintQueueProvider>
  )
}
