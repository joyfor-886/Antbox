/*
 * KernelStatusPanel —— 证件照页 M-1 出口条件之一：显示内核 GET /api/status 的
 * 权重就绪情况 + provider 降级信息，并在内核未启动时给**明确界面态**（不是白屏）。
 * 只消费 useKernelStatus（底层是 kernelClient），不碰任何传输细节。
 * 颜色全走语义 token；provider 降级用 warning（可见但非错误，合同 §4.4）。
 */
import { CircleCheck, CircleX, Cpu, RefreshCw, Server, TriangleAlert } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { transportLabel, type KernelStatusReport, type KernelWeightRow } from "@/lib/kernel-client"
import type { KernelStatusState } from "@/lib/use-kernel-status"

function weightBadge(row: KernelWeightRow) {
  if (row.ready) return <Badge variant="success"><CircleCheck />就绪</Badge>
  if (row.optional) return <Badge variant="warning"><TriangleAlert />缺失(可选)</Badge>
  return <Badge variant="destructive"><CircleX />缺失</Badge>
}

function WeightRow({ row }: { row: KernelWeightRow }) {
  return (
    <div className="flex flex-col gap-1 py-2">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-xs/relaxed text-foreground">
          <span className="text-muted-foreground">{row.module}/</span>
          {row.weight}
        </span>
        {weightBadge(row)}
      </div>
      {row.ready ? (
        row.path ? <p className="truncate text-xs/relaxed text-muted-foreground">{row.path}</p> : null
      ) : (
        row.put_it_at?.length ? (
          <p className="text-xs/relaxed text-muted-foreground">请放到：{row.put_it_at.join("  或  ")}</p>
        ) : null
      )}
    </div>
  )
}

function OnlineView({ report }: { report: KernelStatusReport | undefined }) {
  if (!report) {
    // 内核应答了但结构不认识：给明确提示，绝不整页白屏。
    return (
      <p className="text-xs/relaxed text-warning-foreground">
        内核应答了 /api/status，但字段结构无法识别 —— 请核对内核版本与合同 §4.3 的应答形状。
      </p>
    )
  }
  const plan = report.inference?.plan
  const fellBack = plan?.fell_back ?? false
  const weights = report.weights ?? []
  const missing = weights.filter((w) => !w.ready && !w.optional)

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2 text-xs/relaxed">
        <Badge variant="outline">内核 v{report.kernel?.version ?? "?"}</Badge>
        <Badge variant="outline">{transportLabel()}</Badge>
        {plan ? (
          <Badge variant={fellBack ? "warning" : "info"}>
            <Cpu />provider：{plan.prefer} → {plan.providers?.join(", ") || "（无）"}（{plan.tier} 档）
          </Badge>
        ) : null}
      </div>

      {fellBack && plan?.reasons?.length ? (
        <div className="rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs/relaxed text-warning-foreground">
          <div className="mb-1 flex items-center gap-1.5 font-medium text-warning">
            <TriangleAlert />已发生 provider 降级（可见，非错误）
          </div>
          <ul className="list-disc pl-4 text-warning-foreground">
            {plan.reasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <Separator />

      <div>
        <div className="mb-1 flex items-center justify-between">
          <h3 className="font-heading text-sm font-medium">权重就绪情况</h3>
          <span className="text-xs/relaxed text-muted-foreground">
            {missing.length === 0 ? "无必需权重缺失" : `必需缺失 ${missing.length} 项`}
          </span>
        </div>
        {weights.length === 0 ? (
          <p className="py-3 text-xs/relaxed text-muted-foreground">内核未登记任何期望权重（docscan M-1 为空壳，属正常）。</p>
        ) : (
          <div className="divide-y divide-border">
            {weights.map((row) => (
              <WeightRow key={`${row.module}/${row.weight}`} row={row} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

export function KernelStatusPanel({
  state,
  onRefresh,
}: {
  state: KernelStatusState
  onRefresh: () => void
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-2">
          <div className="flex flex-col gap-1">
            <CardTitle className="flex items-center gap-1.5">
              <Server />内核状态
            </CardTitle>
            <CardDescription>
              GET /api/status：内核版本 / 权重就绪（缺哪个放哪儿）/ provider 探测与降级。
            </CardDescription>
          </div>
          <Button variant="outline" size="sm" onClick={onRefresh} disabled={state.phase === "loading"}>
            <RefreshCw className={state.phase === "loading" ? "animate-spin" : undefined} />刷新
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {state.phase === "loading" ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-5 w-40" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        ) : state.phase === "offline" ? (
          // ── 内核没起来的明确界面态 ──
          <div className="flex flex-col gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4">
            <div className="flex items-center gap-2 font-heading text-sm font-medium text-destructive">
              <TriangleAlert />连不上内核
            </div>
            <p className="text-xs/relaxed text-foreground">{state.error.message}</p>
            <div className="rounded-md bg-muted p-2 font-mono text-xs/relaxed text-muted-foreground">
              内核仓库根执行： <span className="text-foreground">python -m kernel.cli status</span>
            </div>
            <div>
              <Button variant="secondary" size="sm" onClick={onRefresh}>
                <RefreshCw />重试连接
              </Button>
            </div>
          </div>
        ) : (
          <OnlineView report={state.report} />
        )}
      </CardContent>
    </Card>
  )
}
