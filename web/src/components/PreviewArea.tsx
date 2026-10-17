/* 预览区骨架：显示当前选中项的本地回显预览；无选中时给占位结构。大图编辑控件（找边/笔刷/擦除对比）
 * 的接口坑位见 components/EditToolSlots，本步只留形状、不实现。 */
import { Image } from "lucide-react"

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import type { QueueItem } from "@/lib/workbench"

export function PreviewArea({ selected }: { selected: QueueItem | null }) {
  return (
    <Card className="@container">
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          <Image />预览
        </CardTitle>
        <CardDescription>
          {selected ? `当前：${selected.filename}（原图本地回显；内核能力结果将在 M0+ 接入）` : "未选中队列项。"}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="flex aspect-[1/1.414] w-full items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/40">
          {selected?.previewUrl ? (
            <img src={selected.previewUrl} alt="选中图回显" className="size-full object-contain" />
          ) : (
            <div className="flex w-full max-w-xs flex-col gap-2 p-4">
              <Skeleton className="h-4 w-24" />
              <div className="flex flex-col items-center gap-2 py-6 text-muted-foreground">
                <Skeleton className="size-12 rounded-md" />
                <p className="text-xs/relaxed">从队列选一张图，这里显示原图与后续处理结果的前后对比。</p>
              </div>
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-5/6" />
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
