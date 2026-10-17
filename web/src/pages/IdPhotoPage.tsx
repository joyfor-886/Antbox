/*
 * 证件照工作面 —— 结构：规格选择 / 导入区 / 队列区 / 预览区 + 右栏出图计划与内核状态。
 *
 * 规格选择器（components/idphoto/SpecPicker）取代了此前没有形状的尺寸选择：
 * 目录 30 条里只有 12 条有权威来源，且来源给的多是**限值**而不是定值，
 * 所以界面上的主字段是像素上下限 / 文件大小上限 / 允许底色（见 lib/idphoto/constraints）。
 *
 * 选中的规格在右栏收成「出图这一步」：已知什么就交什么，来源没说明白的（只有下限、
 * 只有上限、只有毫米、没标点数）逐条挂在界面上要人确认，不替客人挑一个数。
 *
 * 队列的「传引用」两步式仍由 useWorkface 承担：本页面把选中的规格用于导入提示与出图计划，
 * 队列项本身还没挂规格字段（那是 lib/workbench.ts 的形状，不在本泳道改动面内）。
 */
import { ScanFace } from "lucide-react"

import { EditToolSlots } from "@/components/EditToolSlots"
import { ImportDropzone } from "@/components/ImportDropzone"
import { KernelStatusPanel } from "@/components/KernelStatusPanel"
import { PreviewArea } from "@/components/PreviewArea"
import { QueueList } from "@/components/QueueList"
import { OutputPlanPanel } from "@/components/idphoto/OutputPlanPanel"
import { SpecPicker } from "@/components/idphoto/SpecPicker"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { useSpecPicker } from "@/lib/idphoto/use-spec-picker"
import { useKernelStatus } from "@/lib/use-kernel-status"
import { useWorkface } from "@/lib/workbench"

export function IdPhotoPage() {
  const status = useKernelStatus()
  const wb = useWorkface("idphoto")
  const picker = useSpecPicker()

  const selected = picker.selected
  const pickedLabel = selected ? selected.spec.label : null

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-1">
        <h1 className="flex items-center gap-2 font-heading text-lg font-semibold">
          <ScanFace className="size-5" />证件照
        </h1>
        <p className="text-xs/relaxed text-muted-foreground">
          抠图换底 · 人脸度量 · 模糊预检。原图与成品只在这台机器上处理，不上传。
          {picker.selected
            ? `这一单按「${pickedLabel}」走，右栏写了要交出去的像素与需要问一句的地方。`
            : "先在下面选好这一单的用途，右栏会写清要交出去的数值。"}
        </p>
      </header>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="flex flex-col gap-4 lg:col-span-2">
          <SpecPicker picker={picker} />
          <ImportDropzone
            onFiles={wb.addFiles}
            hint={
              selected
                ? `拖入或选择人像照片，这一单按「${pickedLabel}」采集；先传上去拿句柄，抠图换底都按句柄走，不内联像素。`
                : "拖入或选择人像照片；还没选规格的话可以先导入，出图前再定也行。"
            }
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
          <OutputPlanPanel entry={selected} constraint={picker.constraint} plan={picker.plan} />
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
