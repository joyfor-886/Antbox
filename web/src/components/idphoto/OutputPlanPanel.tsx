/*
 * OutputPlanPanel.tsx —— 选定规格后，右栏说清「这一单到底交什么数出去」。
 *
 * 这里是约束→数值的唯一收口，也是最容易撒谎的地方，规则写在代码里：
 *   - 公告只有像素下限：按下限交，并把「没给上限」这条挂在界面上，不偷偷定一个"常用值"。
 *   - 公告只有像素上限（教资）：**交不出目标尺寸**，面板直接说需要店员补一个不超过它的值。
 *   - 公告只有毫米：按公告自己标的点数换算，并写明这是换算结果而不是公告值。
 *   - 点数没标：不显示点数，也不从像素反推毫米。
 * 底色只在这里以人话出现（白/蓝/红…），内核接受的参数名不进界面。
 */
import { CircleCheck, Info, TriangleAlert } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { cn } from "@/lib/utils"
import { originBadgeText, sizeHeadline, type SpecConstraint } from "@/lib/idphoto/constraints"
import type { OutputPlan } from "@/lib/idphoto/constraints"
import type { PickerEntry } from "@/lib/idphoto/catalog"

function Row({ label, value, muted }: { label: string; value: string; muted?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-2 border-b border-border/60 py-1 last:border-b-0">
      <dt className="shrink-0 text-xs/relaxed text-muted-foreground">{label}</dt>
      <dd className={cn("min-w-0 truncate text-right text-xs/relaxed tabular-nums", muted ? "text-muted-foreground" : "text-foreground")}>
        {value}
      </dd>
    </div>
  )
}

export function OutputPlanPanel({
  entry,
  constraint,
  plan,
}: {
  entry: PickerEntry | null
  constraint: SpecConstraint | null
  plan: OutputPlan | null
}) {
  if (!entry || !constraint || !plan) {
    return (
      <Card size="sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            <Info />出图这一步
          </CardTitle>
          <CardDescription>还没选规格。</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-xs/relaxed text-muted-foreground">
            在左边选好这一单是什么用途，这里会写清要交给处理那一步的像素、点数与文件大小上限，以及来源没说明白、需要我们问一句的地方。
          </p>
        </CardContent>
      </Card>
    )
  }

  const src = entry.origin === "custom" || entry.origin === "standard" ? "这一档" : "公告"
  const dpiText =
    constraint.dpi != null
      ? `${constraint.dpi}（${src}标的）`
      : plan.targetPx != null
        ? `${plan.dpi}（${src}没标，店里按 300 走）`
        : `${src}没标，暂不换算`
  const pxText = plan.targetPx ? `${plan.targetPx.width}×${plan.targetPx.height} px` : "定不出来，需要补"

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          <CircleCheck />出图这一步
        </CardTitle>
        <CardDescription>
          {entry.spec.label}
          <span className="ml-1 text-muted-foreground">· {sizeHeadline(constraint)}</span>
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-1">
          <Badge variant={entry.origin === "verified" || entry.origin === "standard" ? "success" : entry.origin === "custom" ? "secondary" : "warning"}>
            {originBadgeText(entry.origin)}
          </Badge>
          <Badge variant="outline">{entry.spec.category}</Badge>
        </div>

        <p className="text-xs/relaxed text-foreground">{plan.basis}</p>

        <dl className="flex flex-col">
          <Row label="交给处理的像素" value={pxText} muted={!plan.targetPx} />
          <Row label="每英寸点数" value={dpiText} />
          <Row
            label="文件大小上限"
            value={plan.maxFileKb != null ? `${plan.maxFileKb}KB` : `${src}没规定`}
            muted={plan.maxFileKb == null}
          />
          <Row label="底色" value={plan.bgChoice ?? `${src}没规定`} muted={!plan.bgChoice} />
        </dl>

        {plan.checks.length > 0 ? (
          <div className="flex flex-col gap-1 rounded-md border border-warning/30 bg-warning/10 p-2 text-xs/relaxed text-warning-foreground">
            <p className="flex items-center gap-1 font-medium">
              <TriangleAlert className="shrink-0" />
              跟受理点或客人确认 {plan.checks.length} 点
            </p>
            <ul className="flex flex-col gap-1 pl-1">
              {plan.checks.map((line) => (
                <li key={line} className="flex gap-1">
                  <span className="text-warning-foreground/70">·</span>
                  <span>{line}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <p className="text-xs/relaxed text-muted-foreground">
          原图与成品都只在这台机器上走，不做上传；上面的数值随这一单一起交给处理那一步。
        </p>
      </CardContent>
    </Card>
  )
}
