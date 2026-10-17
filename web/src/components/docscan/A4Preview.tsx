/*
 * RectifiedView: 校正成品缩略 + 关键安全边判据。
 * A4LayoutPreview: A4/Letter 版面示意（用于导出前确认）。
 *
 * 诚实标注：内核只回 256px 成品回显，预览是构图与边距示意，不是 300dpi 清晰度。
 */
import { CircleCheck, TriangleAlert } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { PAPER_MM, type Fit, type Paper } from "@/lib/docscan/contract"
import type { ScanPage } from "@/lib/docscan/use-docscan-workspace"

export function RectifiedView({ page }: { page: ScanPage | null }) {
  const art = page?.rectified
  if (!art) {
    return (
      <div className="flex h-28 items-center justify-center text-xs text-muted-foreground">拖好四个角就有</div>
    )
  }
  const pct = {
    left: (art.contentCut.x / art.width) * 100,
    top: (art.contentCut.y / art.height) * 100,
    w: (art.contentCut.w / art.width) * 100,
    h: (art.contentCut.h / art.height) * 100,
  }
  return (
    <div className="flex flex-col gap-1">
      <div
        className="relative w-full overflow-hidden rounded bg-muted"
        style={{ aspectRatio: `${art.width} / ${art.height}`, maxHeight: "160px" }}
      >
        {art.previewUrl ? <img src={art.previewUrl} alt="" className="size-full object-contain" /> : null}
        <div
          className="pointer-events-none absolute border border-dashed border-primary/70"
          style={{ left: `${pct.left}%`, top: `${pct.top}%`, width: `${pct.w}%`, height: `${pct.h}%` }}
        />
      </div>
      <div className="flex gap-1">
        <Badge variant={art.marginOk ? "success" : "warning"} className="text-[0.625rem]">
          {art.marginOk ? <CircleCheck className="size-2.5" /> : <TriangleAlert className="size-2.5" />}
          安全边 {art.marginPx}px
        </Badge>
        <Badge variant={art.contentCutRisk ? "destructive" : "outline"} className="text-[0.625rem]">
          {art.contentCutRisk ? <TriangleAlert className="size-2.5" /> : <CircleCheck className="size-2.5" />}
          {art.contentCutRisk ? "裁切在纸内" : "裁切在纸外"}
        </Badge>
      </div>
    </div>
  )
}

export function A4LayoutPreview({
  page,
  paper,
  marginMm,
  fit,
}: {
  page: ScanPage | null
  paper: Paper
  marginMm: number
  fit: Fit
}) {
  const sheet = PAPER_MM[paper]
  const art = page?.rectified
  const image = art?.dewarped?.previewUrl ?? art?.previewUrl
  const padX = (marginMm / sheet.w) * 100
  const padY = (marginMm / sheet.h) * 100

  return (
    <div className="flex flex-col gap-1">
      <div
        className="relative w-full overflow-hidden rounded bg-background ring-1 ring-foreground/10"
        style={{ aspectRatio: `${sheet.w} / ${sheet.h}`, maxHeight: "160px" }}
      >
        {image ? (
          <div className="absolute inset-0" style={{ padding: `${padY}% ${padX}%` }}>
            <img src={image} alt="" className={fit === "contain" ? "size-full object-contain" : "size-full object-fill"} />
          </div>
        ) : (
          <div className="flex size-full items-center justify-center text-xs text-muted-foreground">选中已校正的页</div>
        )}
      </div>
      <div className="flex gap-1 text-[0.625rem] text-muted-foreground">
        <span>{sheet.label}</span>
        <span>·</span>
        <span>{marginMm}mm 边距</span>
        <span>·</span>
        <span>{fit === "contain" ? "保持长宽比" : "铺满"}</span>
      </div>
    </div>
  )
}
