/**
 * PrintQueueProvider —— 打印中心唯一的队列所有者（PRINT-CENTER-PLAN §2.2 / Phase 1）。
 *
 * 只存**会话内**的作业结构：像素一律是内核 staging 句柄或短生命 blob URL，
 * 不落 IndexedDB / localStorage；清场时同时 revoke objectUrl 并调内核 purge。
 *
 * 上游工作面（ImageFix 等）通过 `upsertByGroup(job)` 幂等推送；`PrintPage`
 * 之后只读这里，不再直接依赖某个工作区的内部状态。
 */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"

import { kernelClient } from "@/lib/kernel-client"
import type { PrintJob } from "@/lib/print-types"
import {
  collectObjectUrls,
  countPendingSync,
  countPrintablePages,
  refreshGroupJobs,
  removeJobById,
  removeJobGroup,
  revokeObjectUrls,
  upsertGroupedJob,
} from "@/lib/print/queue-core"

type PurgeResult = { ok: boolean; error?: string }

type PrintQueueContextValue = {
  jobs: PrintJob[]
  /** Shell 角标：所有作业里 status=ready 的页数。 */
  printablePages: number
  /** 句柄过期/源页 revision 漂移，需要上游重建的页数。 */
  pendingSync: number
  upsertByGroup: (job: PrintJob) => void
  removeJob: (id: string) => void
  removeGroup: (groupId: string) => void
  clearJobs: () => void
  moveJob: (id: string, delta: number) => void
  /** ImageFix 等上游注册「按 pageUid 重放 recipe」的回调；返回注销函数。 */
  registerRebuild: (key: string, rebuild: () => Promise<void>) => () => void
  rebuild: (keys: string[]) => Promise<void>
  /** 源页已重建/用户确认后：把整组标回 ready，清掉 needs_review。 */
  refreshGroup: (groupId: string) => void
  /** 一键清场：先清本地队列并 revoke，再物理删内核暂存（含未过期对象）。 */
  purgeAll: () => Promise<PurgeResult>
}

const PrintQueueCtx = createContext<PrintQueueContextValue | null>(null)

export function PrintQueueProvider({ children }: { children: ReactNode }) {
  const [jobs, setJobs] = useState<PrintJob[]>([])
  const rebuilders = useRef(new Map<string, () => Promise<void>>())

  const upsertByGroup = useCallback((job: PrintJob) => {
    setJobs((prev) => upsertGroupedJob(prev, job))
  }, [])

  const removeJob = useCallback((id: string) => {
    setJobs((prev) => {
      const victim = prev.find((job) => job.id === id)
      if (victim) revokeObjectUrls(collectObjectUrls([victim]))
      return removeJobById(prev, id)
    })
  }, [])

  const removeGroup = useCallback((groupId: string) => {
    setJobs((prev) => {
      const victims = prev.filter((job) => job.groupId === groupId)
      if (victims.length > 0) revokeObjectUrls(collectObjectUrls(victims))
      return removeJobGroup(prev, groupId)
    })
  }, [])

  const clearJobs = useCallback(() => {
    setJobs((prev) => {
      revokeObjectUrls(collectObjectUrls(prev))
      return []
    })
  }, [])

  const moveJob = useCallback((id: string, delta: number) => {
    setJobs((prev) => {
      const from = prev.findIndex((job) => job.id === id)
      if (from < 0) return prev
      const to = Math.max(0, Math.min(prev.length - 1, from + delta))
      if (to === from) return prev
      const next = [...prev]
      const [moved] = next.splice(from, 1)
      next.splice(to, 0, moved)
      return next
    })
  }, [])

  const registerRebuild = useCallback((key: string, rebuild: () => Promise<void>) => {
    rebuilders.current.set(key, rebuild)
    return () => {
      // 只注销自己：上游换实现时不要误删同 key 的新回调
      if (rebuilders.current.get(key) === rebuild) rebuilders.current.delete(key)
    }
  }, [])

  const rebuild = useCallback(async (keys: string[]) => {
    const unique = [...new Set(keys)]
    await Promise.all(unique.map(async (key) => {
      const fn = rebuilders.current.get(key)
      if (fn) await fn()
    }))
  }, [])

  const refreshGroup = useCallback((groupId: string) => {
    setJobs((prev) => refreshGroupJobs(prev, groupId))
  }, [])

  const purgeAll = useCallback(async (): Promise<PurgeResult> => {
    // 必须先物理删除成功，再清本地队列；反过来的话内核失败时队列已经空了，
    // 打印页连「重试清场」的对象都没有（REVIEW-2026-12-03 P0-1）。
    const result = await kernelClient.purgeStaging()
    if (!result.ok) return { ok: false, error: result.error.message }
    setJobs((prev) => {
      revokeObjectUrls(collectObjectUrls(prev))
      return []
    })
    return { ok: true }
  }, [])

  const printablePages = useMemo(() => countPrintablePages(jobs), [jobs])
  const pendingSync = useMemo(() => countPendingSync(jobs), [jobs])

  const value = useMemo<PrintQueueContextValue>(() => ({
    jobs,
    printablePages,
    pendingSync,
    upsertByGroup,
    removeJob,
    removeGroup,
    clearJobs,
    moveJob,
    registerRebuild,
    rebuild,
    refreshGroup,
    purgeAll,
  }), [
    jobs, printablePages, pendingSync, upsertByGroup, removeJob, removeGroup,
    clearJobs, moveJob, registerRebuild, rebuild, refreshGroup, purgeAll,
  ])

  return <PrintQueueCtx.Provider value={value}>{children}</PrintQueueCtx.Provider>
}

export function usePrintQueue(): PrintQueueContextValue {
  const value = useContext(PrintQueueCtx)
  if (!value) throw new Error("usePrintQueue must be used inside PrintQueueProvider")
  return value
}
