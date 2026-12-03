/**
 * ImageFix → PrintQueue 的同步桥（PRINT-CENTER-PLAN §2.2）。
 *
 * ImageFix 仍是矫正源页的唯一 Owner；这里只把「已完成、可打印」的成品
 * 以固定 `groupId="imagefix:active"` 幂等推进打印队列，供 Shell 角标与
 * PrintPage 读取总数/可印数；源页配方变化时 revision++，队列标待刷新。
 */
import { useEffect, useRef } from "react"

import { paperSpec } from "@/lib/imagefix/contract"
import { artifactHandleOf, artifactPixelSize } from "@/lib/imagefix/use-imagefix-workspace"
import { useImageFixWorkspaceContext } from "@/lib/imagefix/workspace-context"
import { IMAGEFIX_GROUP_ID, type PrintItem, type PrintJob } from "@/lib/print-types"
import { usePrintQueue } from "@/lib/print/queue-context"

export function ImageFixQueueBridge() {
  const ws = useImageFixWorkspaceContext()
  const { upsertByGroup, removeGroup } = usePrintQueue()
  const ready = ws.outputPlan.ready
  /** 每个 uid 最近一次入队的成品句柄与 revision；句柄变了才 revision++。 */
  const revisions = useRef(new Map<string, { signature: string; revision: number }>())

  useEffect(() => {
    if (ws.pages.length === 0) {
      revisions.current.clear()
      removeGroup(IMAGEFIX_GROUP_ID)
      return
    }
    const items: PrintItem[] = []
    for (const page of ready) {
      const handle = artifactHandleOf(page)
      const pixelSize = artifactPixelSize(page)
      if (!handle || !pixelSize) continue
      const previous = revisions.current.get(page.uid)
      // 用“配方”而不是成品句柄判漂移：900s 自动重建会换句柄但配方不变，
      // 不该把刚打印的页重新标成待同步；只有四角/曲边/增强/擦除真的改了才 revision++。
      const signature = page.recipe ? JSON.stringify(page.recipe) : handle
      const revision = previous
        ? previous.signature === signature ? previous.revision : previous.revision + 1
        : 0
      revisions.current.set(page.uid, { signature, revision })
      const index = ws.pages.findIndex((candidate) => candidate.uid === page.uid) + 1
      items.push({
        id: page.uid,
        title: `第 ${index > 0 ? index : items.length + 1} 页`,
        asset: { kind: "staged", handleId: handle },
        pixelSize,
        rotation: 0,
        source: "imagefix",
        sourceRef: { module: "imagefix", uid: page.uid, revision },
        status: "ready",
      })
    }
    const paper = paperSpec(ws.settings)
    const job: PrintJob = {
      id: IMAGEFIX_GROUP_ID,
      groupId: IMAGEFIX_GROUP_ID,
      items,
      mode: "page",
      paper: {
        id: ws.settings.paper,
        widthMm: paper.w,
        heightMm: paper.h,
        label: paper.label,
      },
      landscape: false,
      marginMm: ws.settings.marginMm,
      gapMm: 0,
      fit: ws.settings.fit,
      scale: ws.settings.scale,
      copies: 1,
      sourceTotal: ws.pages.length,
      createdAt: Date.now(),
    }
    // 即使当前一页都不可印，也保留作业壳，让 PrintPage 的 total 仍能显示本批页数。
    upsertByGroup(job)
  }, [ready, ws.pages, ws.settings, upsertByGroup, removeGroup])

  return null
}
