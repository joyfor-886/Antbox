/*
 * 左栏：导入 + 页面队列。
 * 状态词按合同 §8 的五态显示，「处理中」额外带子步骤（上传/找边/校正）—— 店员要看的是
 * 「这一张卡在哪」，不是进度条动画。需检查徽标始终带 reason_detail 的鼠标提示。
 */
import { useRef, useState } from "react"
import { ArrowDown, ArrowUp, Images, Info, Plus, RefreshCw, ScanLine, TriangleAlert, X } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { cn } from "@/lib/utils"
import { humanBytes } from "@/lib/docscan/contract"
import { STATUS_LABEL, type ScanPage } from "@/lib/docscan/use-docscan-workspace"

const VARIANT: Record<ScanPage["status"], "secondary" | "info" | "success" | "warning" | "destructive"> = {
  queued: "secondary",
  uploading: "info",
  detecting: "info",
  rectifying: "info",
  ready: "success",
  needs_review: "warning",
  failed: "destructive",
}

function MiniThumb({ page }: { page: ScanPage }) {
  return (
    <span className="relative flex size-10 shrink-0 items-center justify-center overflow-hidden rounded bg-muted text-muted-foreground">
      {page.localUrl ? <img src={page.localUrl} alt="" className="size-full object-cover" /> : <Images />}
      {page.rectified?.previewUrl ? (
        <img
          src={page.rectified.previewUrl}
          alt=""
          title="校正后的画面（缩小的预览）"
          className="absolute -right-0 -bottom-0 size-5 rounded-tl border border-background object-cover"
        />
      ) : null}
    </span>
  )
}

export function PageList({
  pages,
  selectedUid,
  onSelect,
  onFiles,
  onRetry,
  onRemove,
  onMove,
  onClear,
  rejected,
}: {
  pages: ScanPage[]
  selectedUid: string | null
  onSelect: (uid: string) => void
  onFiles: (files: FileList) => void
  onRetry: (uid: string) => void
  onRemove: (uid: string) => void
  onMove: (uid: string, direction: -1 | 1) => void
  onClear: () => void
  rejected: string[]
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)

  return (
    <div className="flex flex-col gap-3">
      <Card size="sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            <ScanLine />导入试卷照片
            <Info className="size-3.5 text-muted-foreground" aria-label="可一次拖入多张，顺序按文件名排（微信另存自带时间戳）。照片只在这台电脑上处理，不出本机。" />
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <div
            role="button"
            tabIndex={0}
            aria-label="拖放或点击选择试卷照片"
            onClick={() => inputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault()
                inputRef.current?.click()
              }
            }}
            onDragOver={(e) => {
              e.preventDefault()
              setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault()
              setDragging(false)
              if (e.dataTransfer.files?.length) onFiles(e.dataTransfer.files)
            }}
            className={cn(
              "flex h-28 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed p-3 text-center outline-none",
              "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30",
              dragging ? "border-ring bg-accent" : "border-border bg-input/20 hover:bg-accent/60",
            )}
          >
            <Plus className="text-muted-foreground" />
            <p className="text-xs/relaxed font-medium text-foreground">{dragging ? "松手即导入" : "拖到这里，或点击选择"}</p>
            <p className="text-xs/relaxed text-muted-foreground">JPEG / PNG / WebP · 单件上限 32MiB</p>
            <input
              ref={inputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) onFiles(e.target.files)
                e.target.value = ""
              }}
            />
          </div>
          {rejected.length > 0 ? (
            <ul className="flex flex-col gap-1 rounded-md border border-destructive/30 bg-destructive/5 p-2 text-xs/relaxed text-destructive">
              {rejected.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          ) : null}
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-1.5">
              <Images />队列 · {pages.length}
            </CardTitle>
            {pages.length > 0 ? (
              <Button variant="ghost" size="sm" onClick={onClear} title="清空列表：原图不会被改动，处理过程中产生的副本会一起丢掉">
                <X />清空
              </Button>
            ) : null}
          </div>
        </CardHeader>
        <CardContent>
          {pages.length === 0 ? (
            <div className="flex h-24 items-center justify-center rounded-md border border-dashed border-border">
              <p className="text-xs text-muted-foreground">还没有照片</p>
            </div>
          ) : (
            <ul className="flex max-h-[28vh] flex-col gap-1 overflow-y-auto">
              {pages.map((page, i) => (
                <li
                  key={page.uid}
                  className={cn(
                    "rounded-md border p-1.5 transition-colors",
                    page.uid === selectedUid ? "border-ring bg-accent" : "border-transparent hover:bg-muted",
                  )}
                >
                  <button type="button" onClick={() => onSelect(page.uid)} className="flex w-full items-start gap-2 text-left">
                    <MiniThumb page={page} />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate text-xs/relaxed text-foreground">{page.filename}</span>
                      <span className="truncate text-xs/relaxed text-muted-foreground">
                        {humanBytes(page.bytes)}
                        {page.imageSize ? ` · ${page.imageSize.width}×${page.imageSize.height}` : ""}
                      </span>
                      {page.error ? <span className="truncate text-xs/relaxed text-destructive">{page.error.message}</span> : null}
                      {!page.error && page.notice ? <span className="truncate text-xs/relaxed text-warning-foreground">{page.notice}</span> : null}
                    </span>
                    <Badge variant={VARIANT[page.status]} title={page.needsReview ? page.reasonDetail ?? undefined : undefined}>
                      {page.needsReview ? <TriangleAlert /> : null}
                      {STATUS_LABEL[page.status]}
                    </Badge>
                  </button>
                  <div className="mt-1 flex justify-end gap-1">
                    <Button variant="ghost" size="sm" onClick={() => onMove(page.uid, -1)} disabled={i === 0} title="上移一页（导出页序就是这里的顺序）">
                      <ArrowUp />
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => onMove(page.uid, 1)} disabled={i === pages.length - 1} title="下移一页">
                      <ArrowDown />
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => onRetry(page.uid)} title="重新走一遍上传 → 找边">
                      <RefreshCw />重跑
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => onRemove(page.uid)} title="移出队列">
                      <X />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
