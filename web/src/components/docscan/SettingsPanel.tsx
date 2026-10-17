/*
 * 右栏：版面设置 + 导出。
 * margin_mm 只给 0–10mm 滑杆（内核越界拒不是钳值）。
 * 主数字是 conservative_dpi（几何口径），printable_dpi 不在界面上露出。
 */
import { useState } from "react"
import { CircleCheck, Copy, Download, FileDown, Info, TriangleAlert } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"
import {
  MARGIN_MAX_MM,
  MARGIN_MIN_MM,
  PAPER_MM,
  artifactDownloadUrl,
  humanBytes,
  stagedFilePath,
  type Fit,
  type Paper,
} from "@/lib/docscan/contract"
import type { DocscanWorkspace } from "@/lib/docscan/use-docscan-workspace"

type DewarpInfo = { state: "ready" | "not_implemented" | "unknown"; note: string }

function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T
  options: { value: T; label: string; hint?: string }[]
  onChange: (v: T) => void
}) {
  return (
    <div className="flex gap-1">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          title={opt.hint ?? opt.label}
          onClick={() => onChange(opt.value)}
          className={cn(
            "flex-1 rounded border px-1.5 py-1 text-xs transition-colors outline-none",
            "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30",
            value === opt.value ? "border-ring bg-accent text-foreground" : "border-border bg-input/20 text-muted-foreground hover:bg-muted",
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  )
}

export function SettingsPanel({ ws, dewarp, stagingRoot, offline }: { ws: DocscanWorkspace; dewarp: DewarpInfo; stagingRoot?: string; offline: boolean }) {
  const [copied, setCopied] = useState(false)
  const { settings, setSettings, stats, exportable, lastExport, exportError, isExporting } = ws
  const selectedHasArtifact = !!ws.selected?.rectified
  const wherePath = stagedFilePath(stagingRoot, lastExport?.result)

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          <FileDown />
          <span>版面 · 导出</span>
          <span title="纸张、边距、缩放决定导出来什么样"><Info className="size-3 text-muted-foreground" /></span>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {/* 纸张 / 缩放并排 */}
        <div className="grid grid-cols-2 gap-2">
          <Segmented<Paper>
            value={settings.paper}
            onChange={(paper) => setSettings({ ...settings, paper })}
            options={[
              { value: "a4", label: "A4", hint: PAPER_MM.a4.label },
              { value: "letter", label: "Letter", hint: PAPER_MM.letter.label },
            ]}
          />
          <Segmented<Fit>
            value={settings.fit}
            onChange={(fit) => setSettings({ ...settings, fit })}
            options={[
              { value: "contain", label: "保持", hint: "保持长宽比（只缩不放）" },
              { value: "stretch", label: "铺满", hint: "铺满可印区（会改变长宽比）" },
            ]}
          />
        </div>

        {/* 边距滑杆 */}
        <div className="flex flex-col gap-0.5">
          <div className="flex items-center justify-between">
            <span className="text-xs text-muted-foreground">安全边距</span>
            <span className="text-xs tabular-nums text-foreground">{settings.marginMm.toFixed(1)} mm</span>
          </div>
          <input
            id="docscan-margin"
            type="range"
            min={MARGIN_MIN_MM}
            max={MARGIN_MAX_MM}
            step={0.5}
            value={settings.marginMm}
            onChange={(e) => setSettings({ ...settings, marginMm: Number(e.target.value) })}
            className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-muted accent-primary"
          />
        </div>

        {/* 弯曲拉直 */}
        <div className="flex items-center justify-between gap-1">
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            弯曲拉直
            <span title={dewarp.state === "ready" ? "把弯的纸页摊平" : "本版本不含"}><Info className="size-3 text-muted-foreground" /></span>
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-6 px-1.5 text-xs"
            disabled={dewarp.state !== "ready" || !selectedHasArtifact || offline}
            title={dewarp.state === "ready" ? "对当前页跑一次拉直" : "本版本不含此功能"}
            onClick={() => {
              if (ws.selected) ws.runDewarp(ws.selected.uid)
            }}
          >
            {dewarp.state === "ready" ? "拉直当前页" : "本版不含"}
          </Button>
        </div>

        {/* 文件名 */}
        <Input
          id="docscan-filename"
          value={settings.filename}
          placeholder="文件名（留空自动）"
          className="h-8 text-xs"
          onChange={(e) => setSettings({ ...settings, filename: e.target.value })}
        />

        <Separator />

        {/* 需检查提示 */}
        {stats.review > 0 ? (
          <p className="flex items-center gap-1 text-xs text-warning-foreground">
            <TriangleAlert className="size-3 shrink-0" />
            {stats.review} 页需检查（不影响导出）
          </p>
        ) : null}

        {/* 待校正提示 */}
        {stats.pending > 0 && stats.total > 0 ? (
          <Button size="sm" variant="secondary" className="text-xs" onClick={ws.rectifyPending} disabled={offline}>
            {stats.pending} 页未校正 · 按当前角补齐
          </Button>
        ) : null}

        {/* 导出按钮 */}
        <Button
          className="w-full"
          onClick={ws.exportPdf}
          disabled={offline || exportable === 0 || isExporting}
          title={offline ? "处理程序未连接" : undefined}
        >
          <FileDown />
          {isExporting ? "正在排版…" : `导出 ${exportable} 页 PDF`}
        </Button>

        {isExporting ? <Skeleton className="h-3 w-full" /> : null}

        {exportError ? (
          <p className="flex items-center gap-1 text-xs text-destructive">
            <TriangleAlert className="size-3 shrink-0" />
            <span title={`${exportError.code}`}>{exportError.message}</span>
          </p>
        ) : null}

        {/* 导出结果 */}
        {lastExport ? (
          <div className="flex flex-col gap-1 rounded border border-border bg-muted/30 p-2">
            <div className="flex items-end gap-1">
              <span className="font-heading text-xl font-semibold tabular-nums">{lastExport.conservative_dpi}</span>
              <span className="pb-0.5 text-xs text-muted-foreground">dpi</span>
            </div>
            <p className="truncate text-[0.625rem] text-muted-foreground" title={lastExport.filename}>
              {lastExport.filename} · {lastExport.pages} 页 · {humanBytes(lastExport.bytes)}
            </p>

            {artifactDownloadUrl(lastExport.result) ? (
              <a
                href={artifactDownloadUrl(lastExport.result) as string}
                download={lastExport.filename}
                className="inline-flex h-7 items-center justify-center gap-1 rounded bg-primary px-2 text-xs font-medium text-primary-foreground hover:bg-primary/80"
              >
                <Download />下载成品
              </a>
            ) : (
              <div className="flex items-center gap-1">
                <span className="min-w-0 flex-1 truncate text-[0.625rem] text-muted-foreground" title="重新导出即可">
                  成品取不到，重新导出
                </span>
                {wherePath ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-1.5"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(wherePath)
                        setCopied(true)
                        window.setTimeout(() => setCopied(false), 1500)
                      } catch {
                        setCopied(false)
                      }
                    }}
                  >
                    {copied ? <CircleCheck className="size-3" /> : <Copy className="size-3" />}
                  </Button>
                ) : null}
              </div>
            )}
          </div>
        ) : null}

        {stats.total === 0 ? (
          <p className="text-xs text-muted-foreground">先导入照片。</p>
        ) : null}
      </CardContent>
    </Card>
  )
}
