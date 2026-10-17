/*
 * 试卷扫描工作面（M0）：左 = 照片队列，中 = 四角编辑器 + 预览，右 = 版面设置与导出。
 *
 * 界面纪律：一屏内搞定，不在界面上写说明书。所有解释性文字走 title 悬浮提示，
 * 只保留「点几下 → 看进度 → 看结果」三件事。
 */
import { Info, Images } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { A4LayoutPreview, RectifiedView } from "@/components/docscan/A4Preview"
import { CornerEditor } from "@/components/docscan/CornerEditor"
import { PageList } from "@/components/docscan/PageList"
import { SettingsPanel } from "@/components/docscan/SettingsPanel"
import { describeDewarp, type DocscanStatusReport } from "@/lib/docscan/contract"
import { useDocscanWorkspace } from "@/lib/docscan/use-docscan-workspace"
import { useKernelStatus } from "@/lib/use-kernel-status"

export function DocScanPage() {
  const status = useKernelStatus()
  const ws = useDocscanWorkspace()
  const offline = status.state.phase === "offline"
  const report = status.state.phase === "online" ? (status.state.report as DocscanStatusReport) : undefined
  const dewarp = describeDewarp(report)
  const selected = ws.selected

  const chip =
    status.state.phase === "offline"
      ? { variant: "destructive" as const, label: "未连接", title: status.state.error.message }
      : status.state.phase === "loading"
        ? { variant: "secondary" as const, label: "连接中", title: "正在连接本机处理程序" }
        : { variant: "success" as const, label: "就绪", title: "照片只在这台电脑上处理，不出本机" }

  return (
    <div className="flex flex-col gap-2">
      {/* 顶栏：标题 + 状态徽章 + 计数 */}
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="flex items-center gap-1.5 font-heading text-base font-semibold">
          <Images className="size-4" />试卷扫描
        </h1>
        <Badge variant={chip.variant} title={chip.title}>
          {chip.label}
        </Badge>
        {ws.isBusy ? (
          <Badge variant="info" title="一次只推进一页，不会同时开好几页把电脑拖慢">
            处理中 {ws.queuedTasks}
          </Badge>
        ) : null}
        {report?.problems?.length ? (
          <Badge variant="warning" title={report.problems.join("\n")}>
            <Info className="size-3" />
            {report.problems.length} 项提示
          </Badge>
        ) : null}
        {ws.stats.total > 0 ? (
          <span className="ml-auto text-xs text-muted-foreground tabular-nums">
            {ws.stats.total} 页 · 已校正 {ws.stats.done}
            {ws.stats.review > 0 ? ` · 需检查 ${ws.stats.review}` : ""}
            {ws.stats.failed > 0 ? ` · 失败 ${ws.stats.failed}` : ""}
          </span>
        ) : null}
      </div>

      {/* 三列主布局 */}
      <div className="grid gap-2 xl:grid-cols-[14rem_minmax(0,1fr)_18rem]">
        {/* 左栏：导入 + 队列 */}
        <PageList
          pages={ws.pages}
          selectedUid={ws.selectedUid}
          onSelect={ws.setSelectedUid}
          onFiles={ws.addFiles}
          onRetry={ws.retryPage}
          onRemove={ws.removePage}
          onMove={ws.movePage}
          onClear={ws.clearAll}
          rejected={ws.importNotes}
        />

        {/* 中栏：四角编辑器 + 预览 */}
        <div className="flex flex-col gap-2 xl:col-span-1">
          {/* 主交互区 */}
          <CornerEditor
            page={selected}
            onChange={(quad) => {
              if (selected) ws.setLiveQuad(selected.uid, quad)
            }}
            onCommit={(quad) => {
              if (selected) ws.commitQuad(selected.uid, quad)
            }}
            onReset={() => {
              if (selected) ws.resetQuad(selected.uid)
            }}
            onRectify={() => {
              if (selected) ws.runRectifyForSelected(selected.uid)
            }}
          />

          {/* 预览区：两个缩略条并排 */}
          {selected ? (
            <div className="flex gap-2">
              <div className="flex flex-1 flex-col gap-1 rounded-lg border border-border p-2">
                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                  校正成品
                  <span title="缩小预览，清晰度以导出文件为准"><Info className="size-3 text-muted-foreground" /></span>
                </span>
                <RectifiedView page={selected} />
              </div>
              <div className="flex flex-1 flex-col gap-1 rounded-lg border border-border p-2">
                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                  A4 版面
                  <span title="白边是安全边距，虚线框是原始四角落点"><Info className="size-3 text-muted-foreground" /></span>
                </span>
                <A4LayoutPreview page={selected} paper={ws.settings.paper} marginMm={ws.settings.marginMm} fit={ws.settings.fit} />
              </div>
            </div>
          ) : null}
        </div>

        {/* 右栏：版面设置 + 导出 */}
        <SettingsPanel ws={ws} dewarp={dewarp} stagingRoot={report?.staging?.root} offline={offline} />
      </div>
    </div>
  )
}
