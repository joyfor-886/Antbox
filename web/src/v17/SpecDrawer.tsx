import { useEffect, useState } from "react"

import { BG_CHOICES, type CustomSpecDraft } from "@/lib/idphoto/catalog"
import { constraintOf, originBadgeText, sizeHeadline } from "@/lib/idphoto/constraints"
import type { useSpecPicker } from "@/lib/idphoto/use-spec-picker"
import { Icon, V17Star } from "./sprite"

type Picker = ReturnType<typeof useSpecPicker>

/**
 * SpecDrawer — idphoto's only spec chooser. It owns search/category/custom/recent/favorite
 * UI state, while the selected spec stays in the page's useSpecPicker store.
 */
export function SpecDrawer({ open, picker, onClose }: { open: boolean; picker: Picker; onClose: () => void }) {
  const [showAll, setShowAll] = useState(false)
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  const [customOpen, setCustomOpen] = useState(false)
  const [problems, setProblems] = useState<string[]>([])
  const [draft, setDraft] = useState<CustomSpecDraft>({
    name: "", unit: "mm", width: 25, height: 35, dpi: 300, kbMax: null, kbMin: null, bg: ["白"],
  })

  const source = favoritesOnly ? picker.favoriteEntries : showAll || picker.isFiltering ? picker.results : picker.visibleResults
  const hidden = favoritesOnly ? 0 : picker.results.length - source.length
  const selected = picker.selected

  useEffect(() => {
    if (picker.isFiltering) setShowAll(true)
  }, [picker.isFiltering])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [open, onClose])

  if (!open) return null

  const selectSpec = (id: string) => {
    picker.select(id)
    onClose()
  }

  return (
    <>

          <div className="v17-spec-scrim" onClick={() => onClose()} />
          <aside className="v17-spec-drawer" role="dialog" aria-modal="true" aria-label="选择规格">
            <header className="v17-spec-drawer-head">
              <div><span>规格</span><b>选择尺寸</b></div>
              <button type="button" onClick={() => onClose()} aria-label="关闭规格"><Icon name="i-close" /></button>
            </header>

            <div className="v17-spec-search">
              <Icon name="i-search" />
              <input value={picker.query} onChange={(e) => picker.setQuery(e.target.value)} placeholder="搜尺寸，例如一寸 / 295 / 413" aria-label="搜索规格" />
              {picker.query ? <button type="button" onClick={() => picker.setQuery("")} aria-label="清空搜索"><Icon name="i-close" /></button> : null}
            </div>

            <div className="v17-spec-cats" role="group" aria-label="规格分类">
              {[null, ...picker.categories].map((cat) => (
                <button key={cat ?? "__all"} type="button" className={picker.category === cat ? "is-on" : ""} aria-pressed={picker.category === cat} onClick={() => picker.setCategory(cat)}>{cat ?? "全部"}</button>
              ))}
            </div>

            <div className="v17-spec-tools">
              <button type="button" className={favoritesOnly ? "is-on" : ""} aria-pressed={favoritesOnly} onClick={() => setFavoritesOnly((v) => !v)}><V17Star filled={favoritesOnly} /> 收藏 {picker.favoriteEntries.length}</button>
              <button type="button" onClick={() => setCustomOpen((v) => !v)} aria-expanded={customOpen}>自定义尺寸</button>
              <span className="v17-spec-count">{picker.results.length} 条</span>
            </div>

            {picker.recentEntries.length > 0 && !favoritesOnly && !customOpen ? (
              <div className="v17-recent-row">
                <span>最近</span>
                {picker.recentEntries.slice(0, 4).map((entry) => (
                  <button key={entry.spec.id} type="button" onClick={() => selectSpec(entry.spec.id)} title={entry.spec.label}>{sizeHeadline(constraintOf(entry.spec, entry.origin))}</button>
                ))}
                <button type="button" className="v17-recent-clear" onClick={picker.clearRecent}>清空</button>
              </div>
            ) : null}

            {customOpen ? (
              <div className="v17-custom-form">
                <div className="v17-custom-head"><b>自定义尺寸</b><button type="button" onClick={() => setCustomOpen(false)} aria-label="关闭自定义尺寸"><Icon name="i-close" /></button></div>
                <label>名称<input value={draft.name} placeholder="客人叫得出的名字" onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
                <div className="v17-custom-row"><span>单位</span><div className="v17-custom-seg"><button type="button" className={draft.unit === "mm" ? "is-on" : ""} onClick={() => setDraft({ ...draft, unit: "mm" })}>毫米</button><button type="button" className={draft.unit === "px" ? "is-on" : ""} onClick={() => setDraft({ ...draft, unit: "px" })}>像素</button></div></div>
                <div className="v17-custom-pair"><label>宽<input type="number" value={draft.width} onChange={(e) => setDraft({ ...draft, width: Number(e.target.value) })} /></label><label>高<input type="number" value={draft.height} onChange={(e) => setDraft({ ...draft, height: Number(e.target.value) })} /></label></div>
                <div className="v17-custom-pair"><label>点数<input type="number" value={draft.dpi ?? ""} placeholder={draft.unit === "mm" ? "必填，常用 300" : "可留空"} onChange={(e) => setDraft({ ...draft, dpi: e.target.value ? Number(e.target.value) : null })} /></label></div>
                <div className="v17-custom-pair"><label>KB 下限<input type="number" value={draft.kbMin ?? ""} placeholder="可不填" onChange={(e) => setDraft({ ...draft, kbMin: e.target.value ? Number(e.target.value) : null })} /></label><label>KB 上限<input type="number" value={draft.kbMax ?? ""} placeholder="可不填" onChange={(e) => setDraft({ ...draft, kbMax: e.target.value ? Number(e.target.value) : null })} /></label></div>
                <div className="v17-custom-bg"><span>底色</span>{BG_CHOICES.map((choice) => <button key={choice} type="button" className={draft.bg.includes(choice) ? "is-on" : ""} onClick={() => setDraft({ ...draft, bg: draft.bg.includes(choice) ? draft.bg.filter((x) => x !== choice) : [...draft.bg, choice] })}>{choice}</button>)}</div>
                {problems.length > 0 ? <div className="v17-custom-errors">{problems.map((p) => <p key={p}>{p}</p>)}</div> : null}
                <div className="v17-custom-actions"><button type="button" onClick={() => setCustomOpen(false)}>取消</button><button type="button" className="is-primary" onClick={() => {
                  const res = picker.addCustom(draft)
                  if (res.ok) {
                    setProblems([])
                    setCustomOpen(false)
                    onClose()
                    setFavoritesOnly(false)
                    setShowAll(true)
                  } else setProblems(res.problems)
                }}>加入目录</button></div>
              </div>
            ) : null}

            <div className="v17-spec-list">
              {source.length === 0 ? (
                <div className="file-empty"><Icon name="i-idphoto" /><span>{favoritesOnly ? "还没有收藏的规格" : "没有匹配的规格"}</span><button className="text-btn" type="button" onClick={() => { picker.setQuery(""); picker.setCategory(null); setFavoritesOnly(false) }}>清空筛选</button></div>
              ) : source.map((entry) => {
                const c = constraintOf(entry.spec, entry.origin)
                const on = entry.spec.id === picker.selectedId
                const tone = entry.origin === "verified" || entry.origin === "standard" ? "ok" : entry.origin === "custom" ? "custom" : "warn"
                return (
                  <button key={entry.spec.id} type="button" className={`v17-spec-row${on ? " is-on" : ""}${entry.origin === "unverified" ? " is-unverified" : ""}`} aria-pressed={on} onClick={() => selectSpec(entry.spec.id)}>
                    <span className="v17-spec-top"><span className="v17-spec-headline">{sizeHeadline(c)}</span>{entry.origin !== "standard" ? <span className={`v17-spec-origin ${tone}`}>{originBadgeText(entry.origin)}</span> : null}</span>
                    <span className="v17-spec-label">{entry.spec.label}</span>
                    {entry.origin !== "standard" ? <span className="v17-spec-meta">{entry.spec.category}{entry.origin === "unverified" ? " · 店内常见值" : ""}</span> : null}
                  </button>
                )
              })}
            </div>

            <div className="v17-spec-footer">
              {hidden > 0 ? <button className="text-btn" type="button" onClick={() => setShowAll(true)}>看其余 {hidden} 条</button> : showAll && !picker.isFiltering ? <button className="text-btn" type="button" onClick={() => setShowAll(false)}>只留常用</button> : <span>{selected ? "已选 1 条" : "点一条尺寸"}</span>}
            </div>
          </aside>

    </>
  )
}
