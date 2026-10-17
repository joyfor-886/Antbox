/*
 * use-spec-picker.ts —— 规格选择器的状态与派生数据。
 *
 * 一个 hook 装下四件事，页面只负责排版：
 *   1. 搜索 + 分类筛选（分类来自数据，chip 不会与目录脱节）；
 *   2. 最近使用（上限 6）/ 收藏 / 自定义尺寸，全落 localStorage，不出机器；
 *   3. 选中一条 → 立刻算出约束与「交给出图那一步」的计划；
 *   4. 删自定义条目时把这条从最近与收藏里一并摘掉，避免留下点不开的幽灵。
 *
 * 未核实条目（目录里 18 条）照常参与搜索、筛选、收藏与选中 —— 店员往往比我们的审计更清楚
 * 本地受理点的口径；它们只是永远带着一个「未在官方来源核到」的标记，不许冒充已核实。
 */
import { useCallback, useMemo, useState } from "react"

import {
  buildCustomSpec,
  CATALOG_ENTRIES,
  CATEGORIES,
  entryOf,
  filterEntries,
  isPlausibleSpecId,
  specById,
  validateDraft,
  type CustomSpecDraft,
  type PickerEntry,
} from "./catalog"
import { constraintOf, planForOutput, type OutputPlan, type SpecConstraint } from "./constraints"
import { useCustomSpecs, useFavoriteSpecs, useRecentSpecs } from "./storage"

/** 无搜索、无筛选时先给 8 条，剩下的靠「看全部」展开，别把导入区顶到看不见的地方。 */
const COLLAPSED_COUNT = 8

export type SpecPicker = {
  query: string
  setQuery: (v: string) => void
  category: string | null
  setCategory: (v: string | null) => void
  /** 分类 chips：目录里去重而来，第一个「全部」由界面自己加。 */
  categories: string[]
  isFiltering: boolean

  results: PickerEntry[]
  visibleResults: PickerEntry[]
  showAll: boolean
  setShowAll: (v: boolean) => void
  collapsedCount: number

  recentEntries: PickerEntry[]
  favoriteEntries: PickerEntry[]
  customEntries: PickerEntry[]
  clearRecent: () => void

  isFavorite: (id: string) => boolean
  toggleFavorite: (id: string) => void

  selectedId: string | null
  selected: PickerEntry | null
  select: (id: string) => void
  clearSelection: () => void

  constraint: SpecConstraint | null
  plan: OutputPlan | null

  addCustom: (draft: CustomSpecDraft) => { ok: boolean; problems: string[] }
  removeCustom: (id: string) => void
  totalCatalog: number
}

export function useSpecPicker(): SpecPicker {
  const customs = useCustomSpecs()
  const known = useCallback((id: string) => isPlausibleSpecId(id), [])
  const recent = useRecentSpecs(known)
  const favorites = useFavoriteSpecs(known)

  const [query, setQuery] = useState("")
  const [category, setCategory] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const allEntries = useMemo<PickerEntry[]>(
    () => [...CATALOG_ENTRIES, ...customs.specs.map(entryOf)],
    [customs.specs],
  )

  // chips 跟着「目录里出现的分类 + 店员自定义的分类」走，不写死；
  // 自定义条目攒多了也能按分类筛，而不是只能靠全部列表翻。
  const categories = useMemo(
    () => Array.from(new Set([...CATEGORIES, ...customs.specs.map((s) => s.category)])),
    [customs.specs],
  )

  const results = useMemo(() => filterEntries(allEntries, query, category), [allEntries, query, category])
  const isFiltering = query.trim().length > 0 || category != null

  const entryOfId = useCallback(
    (id: string): PickerEntry | null => {
      const spec = specById(id, customs.specs)
      return spec ? entryOf(spec) : null
    },
    [customs.specs],
  )

  const recentEntries = useMemo(
    () => recent.ids.map(entryOfId).filter((e): e is PickerEntry => e !== null),
    [recent.ids, entryOfId],
  )
  const favoriteEntries = useMemo(
    () => favorites.ids.map(entryOfId).filter((e): e is PickerEntry => e !== null),
    [favorites.ids, entryOfId],
  )
  const customEntries = useMemo(() => customs.specs.map(entryOf), [customs.specs])

  const selected = useMemo(() => (selectedId ? entryOfId(selectedId) : null), [selectedId, entryOfId])
  const constraint = useMemo<SpecConstraint | null>(() => (selected ? constraintOf(selected.spec, selected.origin) : null), [selected])
  const plan = useMemo<OutputPlan | null>(() => (selected && constraint ? planForOutput(selected.spec, constraint) : null), [selected, constraint])

  const select = useCallback(
    (id: string) => {
      setSelectedId(id)
      recent.touch(id)
    },
    [recent],
  )

  const clearSelection = useCallback(() => setSelectedId(null), [])

  const addCustom = useCallback(
    (draft: CustomSpecDraft) => {
      const problems = validateDraft(draft)
      if (problems.length > 0) return { ok: false, problems }
      const built = buildCustomSpec(draft)
      customs.add(built)
      setSelectedId(built.id)
      recent.touch(built.id)
      return { ok: true, problems: [] }
    },
    [customs, recent],
  )

  const removeCustom = useCallback(
    (id: string) => {
      customs.remove(id)
      recent.drop(id)
      if (favorites.ids.includes(id)) favorites.toggle(id)
      setSelectedId((cur) => (cur === id ? null : cur))
    },
    [customs, recent, favorites],
  )

  const visibleResults = showAll || isFiltering ? results : results.slice(0, COLLAPSED_COUNT)

  return {
    query,
    setQuery,
    category,
    setCategory,
    categories,
    isFiltering,
    results,
    visibleResults,
    showAll,
    setShowAll,
    collapsedCount: COLLAPSED_COUNT,
    recentEntries,
    favoriteEntries,
    customEntries,
    clearRecent: recent.clear,
    isFavorite: favorites.has,
    toggleFavorite: favorites.toggle,
    selectedId,
    selected,
    select,
    clearSelection,
    constraint,
    plan,
    addCustom,
    removeCustom,
    totalCatalog: allEntries.length,
  }
}
