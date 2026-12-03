/**
 * 打印队列的纯函数核心（PRINT-CENTER-PLAN §2.2）。
 *
 * `PrintQueueProvider` 只做状态容器；增删改序、去重与计数都放这里，
 * 这样 node:test 能直接验，不必起 React。
 */
import type { PrintItem, PrintJob } from "@/lib/print-types"

/** 待印总页数：Shell 角标与「一键清空」提示共用同一口径。 */
export function countPrintablePages(jobs: PrintJob[]): number {
  return jobs.reduce(
    (total, job) => total + job.items.filter((item) => item.status === "ready").length,
    0,
  )
}

/** 需要上游重建/刷新的页数（句柄过期、源页 revision 漂移）。 */
export function countPendingSync(jobs: PrintJob[]): number {
  return jobs.reduce(
    (total, job) => total + job.items.filter(
      (item) => item.status === "needs_review" || item.needsReview,
    ).length,
    0,
  )
}

function acceptedRevision(item: PrintItem): number | undefined {
  // 旧队列项没有 ackRevision：把当时的 sourceRef.revision 当作已接受；
  // 新建 ready 项也会在 upsert 时补上，避免一次无意义 needs_review。
  return item.ackRevision ?? item.sourceRef?.revision
}

function normalizeIncoming(item: PrintItem): PrintItem {
  if (!item.sourceRef || item.ackRevision !== undefined) return item
  return item.status === "ready"
    ? { ...item, ackRevision: item.sourceRef.revision }
    : item
}

/**
 * 同一页的新旧版本合并。
 *
 * 关键：`needs_review` 不是「下一次 push 自动清掉」的临时标记；只有
 * `refreshGroupJobs` 显式确认后才写 ackRevision 并恢复 ready。
 */
function mergeItem(previous: PrintItem, incoming: PrintItem): PrintItem {
  const next = normalizeIncoming(incoming)
  if (!previous.sourceRef || !next.sourceRef) return next

  const accepted = acceptedRevision(previous)
  const pending = previous.status === "needs_review" || previous.needsReview
  const sameRevision = accepted === next.sourceRef.revision

  if (next.status !== "ready" && next.status !== "printed") {
    return { ...next, ackRevision: accepted }
  }
  if (pending || !sameRevision) {
    return {
      ...next,
      status: "needs_review",
      needsReview: true,
      ackRevision: accepted,
    }
  }
  return { ...next, status: "ready", needsReview: false, ackRevision: next.sourceRef.revision }
}

/**
 * 按 `groupId` 幂等覆盖：同一上游（如 "imagefix:active"）无论推多少次，
 * 队列里只保留一个作业；保留原 `id/createdAt`，避免 React key 与排序跳动。
 *
 * 源页 revision 变了（ImageFix 重新校正/增强/擦除）就把对应项标成
 * `needs_review`，Shell 角标会掉出可印数，提示用户先刷新队列；
 * 不能拿旧成品静默送印。
 */
export function upsertGroupedJob(jobs: PrintJob[], job: PrintJob): PrintJob[] {
  const incoming: PrintJob = { ...job, items: job.items.map(normalizeIncoming) }
  const merge = (existing: PrintJob): PrintJob => ({
    ...incoming,
    id: existing.id,
    createdAt: existing.createdAt,
    items: incoming.items.map((next) => {
      const previous = existing.items.find((old) => old.id === next.id)
      return previous ? mergeItem(previous, next) : next
    }),
  })

  const byId = jobs.findIndex((existing) => existing.id === incoming.id)
  if (byId >= 0) {
    return jobs.map((existing, index) => (index === byId ? merge(existing) : existing))
  }
  if (incoming.groupId) {
    const byGroup = jobs.findIndex((existing) => existing.groupId === incoming.groupId)
    if (byGroup >= 0) {
      return jobs.map((existing, index) => (index === byGroup ? merge(existing) : existing))
    }
  }
  return [...jobs, incoming]
}

export function removeJobById(jobs: PrintJob[], id: string): PrintJob[] {
  return jobs.filter((job) => job.id !== id)
}

/** 用户确认/重建后把整组 needs_review 恢复 ready；此时 asset 已是新句柄，ack 写当前 revision。 */
export function refreshGroupJobs(jobs: PrintJob[], groupId: string): PrintJob[] {
  return jobs.map((job) => (job.groupId === groupId
    ? {
        ...job,
        items: job.items.map((item) => (
          item.status === "needs_review" || item.needsReview
            ? {
                ...item,
                status: "ready" as const,
                needsReview: false,
                ackRevision: item.sourceRef?.revision,
              }
            : item
        )),
      }
    : job))
}

export function removeJobGroup(jobs: PrintJob[], groupId: string): PrintJob[] {
  return jobs.filter((job) => job.groupId !== groupId)
}

/** 只收集短生命 `blob:` 引用；staged 句柄由内核 TTL 管，不能 revoke。 */
export function collectObjectUrls(jobs: PrintJob[]): string[] {
  const urls = new Set<string>()
  for (const job of jobs) {
    for (const item of job.items) {
      if (item.asset.kind === "blob" && item.asset.objectUrl) urls.add(item.asset.objectUrl)
    }
  }
  return [...urls]
}

export function revokeObjectUrls(urls: string[]): void {
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return
  for (const url of urls) {
    try {
      URL.revokeObjectURL(url)
    } catch {
      // 已释放或非 blob URL：清场不能因为一个坏引用停下
    }
  }
}
