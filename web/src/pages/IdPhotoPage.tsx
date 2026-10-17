/*
 * 证件照工作面 —— M-1 只要求可达 + 骨架，不要求功能。
 * 结构：导入区 / 队列区 / 预览区 三段占位 + 真实可交互骨架（拖放、按钮、状态标签）。
 * 右侧固定 KernelStatusPanel：显示内核 GET /api/status 的权重就绪 + provider 降级
 * （M-1 出口条件之一），内核没起来时给明确界面态。
 */
import { ScanFace } from "lucide-react"

import { EditToolSlots } from "@/components/EditToolSlots"
import { ImportDropzone } from "@/components/ImportDropzone"
import { KernelStatusPanel } from "@/components/KernelStatusPanel"
import { PreviewArea } from "@/components/PreviewArea"
import { QueueList } from "@/components/QueueList"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { useKernelStatus } from "@/lib/use-kernel-status"
import { useWorkface } from "@/lib/workbench"

export function IdPhotoPage() {
  const status = useKernelStatus()
  const wb = useWorkface("idphoto")

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-1">
        <h1 className="flex items-center gap-2 font-heading text-lg font-semibold">
          <ScanFace className="size-5" />证件照
        </h1>
        <p className="text-xs/relaxed text-muted-foreground">
          抠图换底 · 人脸度量 · 模糊预检。当前为骨架页（可达、可交互占位），算法在 M0+ 接入。
        </p>
      </header>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="flex flex-col gap-4 lg:col-span-2">
          <ImportDropzone
            onFiles={wb.addFiles}
            hint="拖入或选择人像照片；先 upload 拿句柄，抠图/换底按句柄调能力，不内联像素。"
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
          <KernelStatusPanel state={status.state} onRefresh={status.refresh} />
          <Card>
            <CardHeader>
              <CardTitle>图像编辑控件</CardTitle>
              <CardDescription>本步只留接口坑位，实现随里程碑落地。</CardDescription>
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
