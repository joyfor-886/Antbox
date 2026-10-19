/*
 * SpecCard.tsx —— 一条规格一行，行首是**约束**不是「宽×高」。
 *
 * 三种形状各自长这样（数据里的真实条目）：
 *   ≥295×413 px                     —— 公告给的是下限（国考、社工）
 *   ≤400×600 px · 文件≤200KB · 白底  —— 公告给的是上限（教资）
 *   413×626 px · 文件 40–100KB · 红/蓝/白底 —— 公告给了定值（法考）
 * 点数（dpi）为 null 时这一行不会出现点数，也不会拿像素反推毫米：那个 null 是「来源没写」。
 *
 * 未核实的 18 条走同一个卡片，但标记必须抢眼（warn 色 + 「店内常见值」措辞），
 * 并且照样可选 —— 店员常比我们的审计更清楚本地受理点要什么。
 */
import { useMemo, useState } from "react"
import { ChevronDown, Star, Trash2 } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { constraintChips, constraintOf, formatBg, hasKnownSize, originBadgeText, sizeHeadline } from "@/lib/idphoto/constraints"
import type { PickerEntry } from "@/lib/idphoto/catalog"

/** 从来源网址里只取主机名：整条网址太长，卡片里读不动，路径也没有信息量。 */
function hostOf(url: string): string | null {
  if (!url) return null
  try {
    return new URL(url).host
  } catch {
    return null
  }
}

export function SpecCard({
  entry,
  selected,
  favorite,
  onSelect,
  onToggleFavorite,
  onRemove,
}: {
  entry: PickerEntry
  selected: boolean
  favorite: boolean
  onSelect: () => void
  onToggleFavorite: () => void
  onRemove?: () => void
}) {
  const [open, setOpen] = useState(false)
  const { spec, origin } = entry
  const c = useMemo(() => constraintOf(spec, origin), [spec, origin])
  const headline = sizeHeadline(c)
  const chips = constraintChips(c).filter((chip) => chip !== headline)
  const showSizeCaveat = !hasKnownSize(c)
  const host = hostOf(spec.source)
  const bg = formatBg(c.bg)

  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-lg border transition-colors",
        selected ? "border-ring bg-accent ring-1 ring-ring/30" : "border-border bg-card hover:bg-muted/60",
        origin === "unverified" && !selected ? "border-dashed" : null,
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-pressed={selected}
        className="block w-full px-3 pt-2.5 pb-2 pr-[4.5rem] text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
      >
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span
            className={cn(
              "font-heading text-sm font-semibold tabular-nums",
              showSizeCaveat ? "text-muted-foreground font-normal text-xs/relaxed" : "text-foreground",
            )}
          >
            {headline}
          </span>
          <span className="truncate text-xs/relaxed text-foreground">{spec.label}</span>
        </span>
        <span className="mt-1 flex flex-wrap items-center gap-1">
          <Badge variant={origin === "verified" || origin === "standard" ? "success" : origin === "custom" ? "secondary" : "warning"}>
            {originBadgeText(origin)}
          </Badge>
          <Badge variant="outline">{spec.category}</Badge>
          {chips.map((chip) => (
            <span
              key={chip}
              className="inline-flex h-5 items-center rounded-full border border-border bg-input/20 px-2 text-[0.625rem] whitespace-nowrap text-muted-foreground tabular-nums"
            >
              {chip}
            </span>
          ))}
          {bg == null && origin !== "custom" ? <span className="text-[0.625rem] text-muted-foreground">底色未规定</span> : null}
        </span>
      </button>

      <span className="absolute top-1.5 right-1.5 flex items-center gap-0.5">
        <Button
          size="icon"
          variant="ghost"
          onClick={onToggleFavorite}
          aria-pressed={favorite}
          title={favorite ? "从收藏里去掉" : "收藏这一档"}
        >
          <Star className={cn(favorite ? "fill-warning text-warning" : "text-muted-foreground")} />
        </Button>
        <Button size="icon" variant="ghost" onClick={() => setOpen((v) => !v)} aria-expanded={open} title="公告原文与出处">
          <ChevronDown className={cn("transition-transform", open ? "rotate-180" : null)} />
        </Button>
        {onRemove ? (
          <Button size="icon" variant="ghost" onClick={onRemove} title="删掉这条自定义尺寸">
            <Trash2 className="text-muted-foreground" />
          </Button>
        ) : null}
      </span>

      {open ? (
        <div className="flex flex-col gap-1.5 border-t border-border/70 bg-muted/30 px-3 py-2 text-xs/relaxed">
          <p className="text-foreground">{spec.note}</p>
          {c.px?.fromNote ? (
            <p className="text-muted-foreground">上面那对像素是按公告原文的限值语句读出来的，目录里没单列像素字段。</p>
          ) : null}
          {origin === "unverified" ? (
            <p className="text-warning-foreground">
              选它＝按店里的经验出图。客人手上有回执或公告时，请对着下面的发布单位自己核一遍数值再动手。
            </p>
          ) : null}
          {spec.sourceTitle ? (
            <p className="text-muted-foreground">
              发布单位：{spec.sourceTitle}
              {spec.checkedAt ? ` · 核对于 ${spec.checkedAt}` : null}
            </p>
          ) : null}
          {host ? (
            <a
              href={spec.source}
              target="_blank"
              rel="noreferrer noopener"
              className="w-fit text-primary underline-offset-4 hover:underline"
              title="在你自己的浏览器里打开这个官方页面"
            >
              官方页面：{host}
            </a>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
