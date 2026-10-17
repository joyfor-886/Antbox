/*
 * useKernelStatus —— 页面对内核状态的唯一读取入口。
 * 只调 kernelClient.getStatus()；URL/端口/fetch 全在那层抽象里，页面看不到。
 * 把「成功 / 加载中 / 内核不可达」三态收敛成结构化 discriminated union，
 * 供 KernelStatusPanel 渲染明确界面态（绝不白屏、绝不只 console.error）。
 */
import { useCallback, useEffect, useRef, useState } from "react"
import {
  kernelClient,
  type KernelFailure,
  type KernelStatusReport,
} from "@/lib/kernel-client"

export type KernelStatusState =
  | { phase: "loading" }
  | { phase: "online"; report: KernelStatusReport }
  | { phase: "offline"; error: KernelFailure }

export function useKernelStatus(auto = true) {
  const [state, setState] = useState<KernelStatusState>({ phase: "loading" })
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null)
  const inflight = useRef<AbortController | null>(null)

  const refresh = useCallback(async () => {
    inflight.current?.abort()
    const controller = new AbortController()
    inflight.current = controller
    setState({ phase: "loading" })
    const result = await kernelClient.getStatus(controller.signal)
    if (controller.signal.aborted) return
    if (result.ok) {
      setState({ phase: "online", report: result.data })
    } else {
      setState({ phase: "offline", error: result.error })
    }
    setRefreshedAt(Date.now())
  }, [])

  useEffect(() => {
    if (auto) void refresh()
    return () => inflight.current?.abort()
  }, [auto, refresh])

  return { state, refresh, refreshedAt }
}
