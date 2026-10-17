/*
 * SpecPicker.tsx —— 报名照/办证照片的规格选择器。
 *
 * 交互顺序按店里的实际动作排：先问用途（搜索/分类）→ 认约束（卡片首行是 ≥ / ≤ / 定值三形状之一）
 * → 选定（进最近使用，交给右栏的出图计划）。
 *
 * 三处刻意的设计：
 *   - 顶部一句话讲清「官方大多只公布限值，不公布一版到底多大」，否则店员会来找那个不存在的定值。
 *   - 未核实的 18 条不被隐藏、也不被排到不可见：它们照常可选，只是标记与虚线框抢眼。
 *   - 自定义尺寸开在同一个卡片里，不弹窗：弹窗里填数值很容易被当成「已经跟客人确认过」。
 */
import { useState, type ReactNode } from "react"
import { Clock, History, Ruler, Search, SlidersHorizontal, Star, X } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { sizeHeadline, constraintOf } from "@/lib/idphoto/constraints"
import type { PickerEntry } from "@/lib/idphoto/catalog"
import type { SpecPicker as PickerState } from "@/lib/idphoto/use-spec-picker"

import { CustomSpecForm } from "./CustomSpecForm"
import { SpecCard } from "./SpecCard"

function Section({ title, icon, children, action }: { title: string; icon: ReactNode; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs/relaxed font-medium text-muted-foreground">
          {icon}
          {title}
        </h3>
        {action}
      </div>
      {children}
    </section>
  )
}

function RecentPill({ entry, active, onClick }: { entry: PickerEntry; active: boolean; onClick: () => void }) {
  const headline = sizeHeadline(constraintOf(entry.spec, entry.origin))
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs/relaxed transition-colors outline-none",
        "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30",
        active ? "border-ring bg-accent text-foreground" : "border-border bg-input/20 text-muted-foreground hover:bg-muted",
        entry.origin === "unverified" ? "border-dashed" : null,
      )}
    >
      <span className="truncate">{entry.spec.label}</span>
      <span className="shrink-0 tabular-nums text-foreground">{headline}</span>
      {entry.origin === "unverified" ? <Badge variant="warning">未核到</Badge> : null}
    </button>
  )
}

export function SpecPicker({ picker }: { picker: PickerState }) {
  const [showCustomForm, setShowCustomForm] = useState(false)

  const filtered = picker.isFiltering
  const hiddenCount = picker.results.length - picker.visibleResults.length

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          <SlidersHorizontal />规格选择
        </CardTitle>
        <CardDescription>
          官方公告大多只给「不能低于 / 不能超出」的限值，少数才给一版定值。卡片首行显示的就是这一档的真实约束；
          没有标的数值一律不补，选错了报名系统会退图。
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={picker.query}
              onChange={(e) => picker.setQuery(e.target.value)}
              placeholder="搜用途、项目名或公告里的说法，例：教资 / 法考 / 港澳 / 413"
              className="pl-7"
              aria-label="搜索规格"
            />
            {picker.query ? (
              <Button
                size="icon"
                variant="ghost"
                className="absolute top-1/2 right-1 -translate-y-1/2"
                onClick={() => picker.setQuery("")}
                title="清空搜索"
              >
                <X />
              </Button>
            ) : null}
          </div>
          <Button variant="outline" size="sm" onClick={() => setShowCustomForm((v) => !v)} aria-expanded={showCustomForm}>
            <Ruler />自定义尺寸
          </Button>
        </div>

        <div className="flex flex-wrap gap-1">
          {[null, ...picker.categories].map((cat) => {
            const active = picker.category === cat
            return (
              <button
                key={cat ?? "__all"}
                type="button"
                aria-pressed={active}
                onClick={() => picker.setCategory(cat)}
                className={cn(
                  "h-6 rounded-full border px-2.5 text-xs/relaxed whitespace-nowrap transition-colors outline-none",
                  "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30",
                  active ? "border-primary bg-primary/10 text-primary" : "border-border bg-input/20 text-muted-foreground hover:bg-muted",
                )}
              >
                {cat ?? "全部"}
              </button>
            )
          })}
          <span className="ml-auto self-center text-xs/relaxed text-muted-foreground tabular-nums">
            {picker.results.length} / {picker.totalCatalog} 条
          </span>
        </div>

        {showCustomForm ? <CustomSpecForm onAdd={picker.addCustom} onClose={() => setShowCustomForm(false)} /> : null}

        {!filtered && picker.recentEntries.length > 0 ? (
          <Section
            title="最近使用"
            icon={<History />}
            action={
              <Button size="sm" variant="ghost" onClick={picker.clearRecent}>
                清空
              </Button>
            }
          >
            <div className="flex flex-wrap gap-1">
              {picker.recentEntries.map((entry) => (
                <RecentPill
                  key={entry.spec.id}
                  entry={entry}
                  active={entry.spec.id === picker.selectedId}
                  onClick={() => picker.select(entry.spec.id)}
                />
              ))}
            </div>
          </Section>
        ) : null}

        {!filtered && picker.favoriteEntries.length > 0 ? (
          <Section title="收藏" icon={<Star />}>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {picker.favoriteEntries.map((entry) => (
                <SpecCard
                  key={entry.spec.id}
                  entry={entry}
                  selected={entry.spec.id === picker.selectedId}
                  favorite
                  onSelect={() => picker.select(entry.spec.id)}
                  onToggleFavorite={() => picker.toggleFavorite(entry.spec.id)}
                  onRemove={entry.origin === "custom" ? () => picker.removeCustom(entry.spec.id) : undefined}
                />
              ))}
            </div>
          </Section>
        ) : null}

        <Section
          title={filtered ? "筛选结果" : picker.showAll ? "全部规格" : "常用规格"}
          icon={<Clock />}
        >
          {picker.results.length === 0 ? (
            <div className="flex flex-col items-center gap-1 rounded-md border border-dashed border-border p-4 text-center">
              <p className="text-xs/relaxed text-foreground">这些词在目录里没找到。</p>
              <p className="text-xs/relaxed text-muted-foreground">
                换个说法试试（教资、省考、港澳），或点上面的「自定义尺寸」把受理点写在回执上的数直接填进来。
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <div className="grid gap-1.5 sm:grid-cols-2">
                {picker.visibleResults.map((entry) => (
                  <SpecCard
                    key={entry.spec.id}
                    entry={entry}
                    selected={entry.spec.id === picker.selectedId}
                    favorite={picker.isFavorite(entry.spec.id)}
                    onSelect={() => picker.select(entry.spec.id)}
                    onToggleFavorite={() => picker.toggleFavorite(entry.spec.id)}
                    onRemove={entry.origin === "custom" ? () => picker.removeCustom(entry.spec.id) : undefined}
                  />
                ))}
              </div>
              {hiddenCount > 0 ? (
                <Button variant="secondary" size="sm" className="self-start" onClick={() => picker.setShowAll(true)}>
                  看其余 {hiddenCount} 条
                </Button>
              ) : picker.showAll && !filtered ? (
                <Button variant="ghost" size="sm" className="self-start" onClick={() => picker.setShowAll(false)}>
                  只留常用 {picker.collapsedCount} 条
                </Button>
              ) : null}
            </div>
          )}
        </Section>

        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs/relaxed text-muted-foreground">
          <Badge variant="warning">店内常见值，未在官方来源核到</Badge>
          <span>这一类是审计时没在官方页面读到数值的条目，虚线框标示。照客人要求选它没问题，但别把它当成公告值报给客人。</span>
        </p>
      </CardContent>
    </Card>
  )
}
