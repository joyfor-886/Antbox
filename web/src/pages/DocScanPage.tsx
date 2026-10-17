/*
 * 试卷扫描工作面 —— M-1 可达 + 骨架。找边/校正/增强/排版/擦除/送印都在此页，本步只占位。
 * 顶部一条精简内核状态带：内核没起来时同样显示明确界面态（与证件照页共用 kernelClient）。
 * EditToolSlots 在此页是主角（找边四角手柄 = M0）， prominence 更高。
 */
import { FileScan, TriangleAlert } from "lucide-react"

import { EditToolSlots } from "@/components/EditToolSlots"
import { ImportDropzone } from "@/components/ImportDropzone"
import { PreviewArea } from "@/components/PreviewArea"
import { QueueList } from "@/components/QueueList"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { useKernelStatus } from "@/lib/use-kernel-status"
import { useWorkface } from "@/lib/workbench"

function StatusStrip({ offline }: { offline: boolean }) {
  return (
    <div
      className={
        offline
          ? "flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs/relaxed text-destructive"
          : "flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs/relaxed text-muted-foreground"
      }
    >
      {offline ? <TriangleAlert /> : null}
      {offline
        ? "内核未连接：证件照页的「内核状态」面板有详情；运行 `python -m kernel.cli status` 排查。"
        : "内核已连接。完整权重/provider 明细见证件照页「内核状态」面板。"}
    </div>
  )
}

export function DocScanPage() {
  const status = useKernelStatus()
  const wb = useWorkface("docscan")
  const offline = status.state.phase === "offline"

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-2">
        <h1 className="flex items-center gap-2 font-heading text-lg font-semibold">
          <FileScan className="size-5" />试卷扫描
        </h1>
        <p className="text-xs/relaxed text-muted-foreground">
          找边 → 校正 → 增强 → 排版 → 擦除笔迹 → 导出 A4 PDF / 送印。当前为骨架页（可达、可交互占位），算法在 M0+ 接入。
        </p>
        <StatusStrip offline={offline} />
      </header>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="flex flex-col gap-4 lg:col-span-2">
          <ImportDropzone
            onFiles={wb.addFiles}
            hint="拖入试卷照片或多页 PDF；每页先 upload 拿句柄，找边/校正按句柄调能力（20 页批次也不内联像素）。"
          />
          <QueueList
            items={wb.items}
            selectedUid={wb.selectedUid}
            onSelect={wb.setSelectedUid}
            onRetry={wb.retry}
            onRemove={wb.remove}
          />
          <PreviewArea selected={wb.selected} />
        </div>

        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle>图像编辑控件</CardTitle>
              <CardDescription>
                找边四角手柄（M0）、涂抹/恢复笔刷（M2·M3）、擦除前后滑动对比（M3）——本步只留接口坑位。
              </CardDescription>
            </CardHeader>
            <CardContent>
              <EditToolSlots />
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  )
}
