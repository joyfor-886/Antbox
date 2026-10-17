/* 队列区骨架：合同 §8 的五态 + 每行可重试/移除/选中预览。失败行原样展示 kernel_unreachable 等文案。 */
import { Boxes, RefreshCw, X } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { cn } from "@/lib/utils"
import type { QueueItem, QueueStatus } from "@/lib/workbench"

const STATUS_LABEL: Record<QueueStatus, string> = {
  pending: "待处理",
  processing: "处理中",
  done: "已完成",
  needs_review: "需人工确认",
  failed: "失败",
}

function statusBadge(status: QueueStatus) {
  const variant =
    status === "done" ? "success"
      : status === "failed" ? "destructive"
      : status === "needs_review" ? "warning"
      : status === "processing" ? "info"
      : "secondary"
  return <Badge variant={variant}>{STATUS_LABEL[status]}</Badge>
}

function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

export function QueueList({
  items,
  selectedUid,
  onSelect,
  onRetry,
  onRemove,
}: {
  items: QueueItem[]
  selectedUid: string | null
  onSelect: (uid: string) => void
  onRetry: (uid: string) => void
  onRemove: (uid: string) => void
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          <Boxes />队列
        </CardTitle>
        <CardDescription>共 {items.length} 项 · 每行可重试 / 移除；单页失败不冻结整批。</CardDescription>
      </CardHeader>
      <CardContent>
        {items.length === 0 ? (
          <div className="flex h-24 flex-col items-center justify-center gap-1 rounded-md border border-dashed border-border text-center">
            <p className="text-xs/relaxed text-muted-foreground">队列为空。</p>
            <p className="text-xs/relaxed text-muted-foreground">从上方「导入」区选图后，这里按传引用两步式登记句柄。</p>
          </div>
        ) : (
          <ul className="flex flex-col gap-1">
            {items.map((it) => (
              <li key={it.uid}>
                <button
                  type="button"
                  onClick={() => onSelect(it.uid)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md border p-2 text-left transition-colors",
                    it.uid === selectedUid ? "border-ring bg-accent" : "border-transparent hover:bg-muted",
                  )}
                >
                  <span className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded bg-muted text-muted-foreground">
                    {it.previewUrl ? (
                      <img src={it.previewUrl} alt="" className="size-full object-cover" />
                    ) : (
                      <Boxes />
                    )}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-xs/relaxed text-foreground">{it.filename}</span>
                    <span className="truncate text-xs/relaxed text-muted-foreground">
                      {humanBytes(it.bytes)}
                      {it.handleId ? ` · 句柄 ${it.handleId}` : " · 未取得句柄"}
                    </span>
                    {it.error ? (
                      <span className="truncate text-xs/relaxed text-destructive">{it.error.message}</span>
                    ) : null}
                  </span>
                  {statusBadge(it.status)}
                </button>
                <div className="mt-0.5 flex justify-end gap-1 pr-1">
                  <Button variant="ghost" size="sm" onClick={() => onRetry(it.uid)} title="重新上传拿句柄">
                    <RefreshCw />重试
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => onRemove(it.uid)} title="移出队列">
                    <X />移除
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}
