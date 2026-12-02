/**
 * 打印预览里的「一张纸」。
 *
 * 两种模式：
 * - `auto`：按边距/缩放把当前页居中铺进可印区（历史行为，参数在右侧滑杆上改）；
 * - `free`：一张纸上若干元素（图片/文字），可拖动、拖角缩放、四档旋转，也能从文件仓拖图进来。
 *
 * 坐标系与导出共用 `sheet-layout.ts` 的百分比模型；打印/导出的真身是
 * `sheet-compose.ts` 的 300dpi 画布 —— 预览只是它的 DOM 近似。
 * 纸面骨架（边距框/中线/纸心等静态参考线）常驻可开关；拖动/缩放时的磁吸参考线
 * 走 `sheet-snap.ts`（复用批量套打引擎），只在拖动期间出现，压在骨架之上。
 */
import { useLayoutEffect, useRef, useState } from "react"

import { Icon } from "@/ui/sprite"
import type { AxisTargets } from "@/lib/batch/guides"
import type { RectMm } from "@/lib/batch/layout"
import {
  clampItemPos, clampWidth, fontSizePct, snapRot, type SheetItem,
} from "@/lib/imagefix/sheet-layout"
import {
  collectSheetTargets, sheetHeightPct, snapSheetMove, snapSheetResize, type SheetSnap,
} from "@/lib/imagefix/sheet-snap"

export type PreviewGuides = {
  /** 纸心十字/圆点 */
  center: boolean
  /** 对半中线（50% 横竖） */
  half: boolean
  /** 可印区（边距框） */
  margin: boolean
  /** 每半区中心的四分点（25%/75% 交叉） */
  quarters: boolean
  /** 三分线（33.3%/66.7%） */
  thirds: boolean
}

export const DEFAULT_GUIDES: PreviewGuides = {
  center: true, half: true, margin: true, quarters: false, thirds: false,
}

export function PrintSheetPreview({
  paperW, paperH, landscape, marginMm, scale, fit, guides, alt,
  mode, autoSrc, items, imagesByUid,
  selectedId, onSelect, onChange, onDropPage, maxWidthPx = 560,
}: {
  paperW: number
  paperH: number
  landscape: boolean
  marginMm: number
  scale: number
  fit: "contain" | "stretch"
  guides: PreviewGuides
  alt: string
  mode: "auto" | "free"
  autoSrc: string | null
  items: SheetItem[]
  imagesByUid: Record<string, string>
  selectedId: string | null
  onSelect: (id: string | null) => void
  onChange: (item: SheetItem) => void
  onDropPage: (pageUid: string, xPct: number, yPct: number) => void
  /** 纸面最大像素宽；最大化模式下由页面放大。实际尺寸受台面可用高宽约束。 */
  maxWidthPx?: number
}) {
  const pw = landscape ? paperH : paperW
  const ph = landscape ? paperW : paperH
  const mx = (marginMm / pw) * 100
  const my = (marginMm / ph) * 100
  const pct = `${Math.round(scale * 100)}%`
  const paperRef = useRef<HTMLDivElement>(null)
  const fitRef = useRef<HTMLDivElement>(null)
  const [avail, setAvail] = useState({ w: 0, h: 0 })

  /** 纸面按台面可用空间等比放到最大（和证件照画布的「适应」同一思路），不再写死 420px。 */
  useLayoutEffect(() => {
    const el = fitRef.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      const r = entries[0].contentRect
      setAvail({ w: r.width, h: r.height })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const selectedItem = items.find((it) => it.id === selectedId) ?? null
  const ratio = pw / ph
  const pad = 28
  const paperPx = avail.w > 0 && avail.h > 0
    ? Math.max(90, Math.min(avail.w - pad, (avail.h - pad) * ratio, maxWidthPx))
    : Math.min(420, maxWidthPx)
  const [aspects, setAspects] = useState<Record<string, { w: number; h: number }>>({})
  /** 磁吸参考线：只在拖动/缩放期间有值，松手即清。 */
  const [snap, setSnap] = useState<SheetSnap | null>(null)
  const dragRef = useRef<{
    id: string
    mode: "move" | "resize" | "rotate"
    sx: number
    sy: number
    start: SheetItem
    rectW: number
    rectH: number
    /** rotate 用：元素中心的屏幕坐标（旋转不移动中心，整段拖动期间不变） */
    cx: number
    cy: number
    /** move/resize 用：开拖时收集的磁吸目标与其他元素框（mm） */
    targets: AxisTargets
    others: RectMm[]
  } | null>(null)

  const aspectOf = (item: SheetItem): { w: number; h: number } | null => {
    if (item.kind !== "image" || !item.pageUid) return null
    return aspects[item.pageUid] ?? null
  }
  const itemHeightPct = (item: SheetItem): number => sheetHeightPct(item, pw, ph, aspectOf(item))

  /**
   * 拖动/缩放统一走 window 级 pointermove/up：
   * 元素上的 pointer capture 在 React 合成事件里会被重渲染打断（缩放柄尤其容易只动一下），
   * window 监听与重渲染无关，拖动中途元素被替换也不丢事件。
   */
  const beginDrag = (e: React.PointerEvent, item: SheetItem, dragMode: "move" | "resize" | "rotate") => {
    if (mode !== "free") return
    e.preventDefault()
    e.stopPropagation()
    onSelect(item.id)
    const rect = paperRef.current?.getBoundingClientRect()
    if (!rect) return
    // 旋转中心按元素几何算（手柄在覆盖层里，不能靠 closest('.ab-sheet-item') 找）
    const hPct = itemHeightPct(item)
    const { targets, others } = collectSheetTargets(items, pw, ph, marginMm, aspectOf, item.id)
    dragRef.current = {
      id: item.id, mode: dragMode, sx: e.clientX, sy: e.clientY,
      start: { ...item }, rectW: rect.width, rectH: rect.height,
      cx: rect.left + ((item.x + item.w / 2) / 100) * rect.width,
      cy: rect.top + ((item.y + hPct / 2) / 100) * rect.height,
      targets, others,
    }
    const move = (ev: PointerEvent) => {
      const d = dragRef.current
      if (!d) return
      const dxPct = ((ev.clientX - d.sx) / d.rectW) * 100
      const dyPct = ((ev.clientY - d.sy) / d.rectH) * 100
      const enabled = !ev.altKey
      if (d.mode === "move") {
        const s = snapSheetMove({
          item: d.start, dxPct, dyPct, paperW: pw, paperH: ph, rectWpx: d.rectW,
          targets: d.targets, others: d.others, aspect: aspectOf(d.start), enabled,
        })
        const h = itemHeightPct(d.start)
        const pos = clampItemPos(s.x, s.y, d.start.w, h)
        onChange({ ...d.start, x: pos.x, y: pos.y })
        setSnap({ lines: s.lines, badges: s.badges })
      } else if (d.mode === "resize") {
        // 缩放沿元素自身 x 轴投影（旋转 90° 时屏幕上的横拖对应本地纵拖）
        const rad = (d.start.rot * Math.PI) / 180
        const localDx = dxPct * Math.cos(rad) + dyPct * Math.sin(rad)
        const s = snapSheetResize({
          item: d.start, wPct: clampWidth(d.start.w + localDx), paperW: pw, paperH: ph,
          rectWpx: d.rectW, targets: d.targets, aspect: aspectOf(d.start), enabled,
        })
        onChange({ ...d.start, w: s.w })
        setSnap({ lines: s.lines, badges: s.badges })
      } else {
        // 拖动旋转：手柄在元素本地正上方，所以 0° 时指针角度是 -90°
        const angle = (Math.atan2(ev.clientY - d.cy, ev.clientX - d.cx) * 180) / Math.PI
        onChange({ ...d.start, rot: snapRot(angle + 90) })
        setSnap(null)
      }
    }
    const up = () => {
      dragRef.current = null
      setSnap(null)
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      window.removeEventListener("pointercancel", up)
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
    window.addEventListener("pointercancel", up)
  }

  /** 选中元素的角点：绕中心旋转后换算成纸面百分比（覆盖层渲染，出血时也不会被纸裁掉）。 */
  const cornerOf = (item: SheetItem): { resize: { x: number; y: number }; rotate: { x: number; y: number }; deg: number } => {
    const wPct = item.w
    const hPct = itemHeightPct(item)
    const cx = item.x + wPct / 2
    const cy = item.y + hPct / 2
    const rad = (item.rot * Math.PI) / 180
    const cos = Math.cos(rad)
    const sin = Math.sin(rad)
    const rot = (dx: number, dy: number) => ({ x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos })
    const resize = rot(wPct / 2, hPct / 2)
    const rotate = rot(0, -hPct / 2 - 3.2)   // 本地正上方 3.2% 处
    const clampPct = (v: number) => Math.min(98.5, Math.max(1.5, v))
    return {
      resize: { x: clampPct(resize.x), y: clampPct(resize.y) },
      rotate: { x: clampPct(rotate.x), y: clampPct(rotate.y) },
      deg: item.rot,
    }
  }

  const handleDrop = (e: React.DragEvent) => {
    const uid = e.dataTransfer.getData("text/antbox-page")
    if (!uid || !paperRef.current) return
    e.preventDefault()
    const rect = paperRef.current.getBoundingClientRect()
    onDropPage(uid, ((e.clientX - rect.left) / rect.width) * 100, ((e.clientY - rect.top) / rect.height) * 100)
  }

  const vlines: Array<{ pos: string; kind: string }> = []
  const hlines: Array<{ pos: string; kind: string }> = []
  if (guides.half) {
    vlines.push({ pos: "50%", kind: "is-half" })
    hlines.push({ pos: "50%", kind: "is-half" })
  }
  if (guides.thirds) {
    vlines.push({ pos: "33.333%", kind: "is-weak" }, { pos: "66.667%", kind: "is-weak" })
    hlines.push({ pos: "33.333%", kind: "is-weak" }, { pos: "66.667%", kind: "is-weak" })
  }

  return (
    <div ref={fitRef} className="ab-paper-fit">
    <div
      ref={paperRef}
      className={`ab-paper${mode === "free" ? " is-free" : ""}`}
      style={{ width: `${Math.round(paperPx)}px`, aspectRatio: `${pw} / ${ph}` }}
      data-crop={scale > 1 || undefined}
      data-drop={mode === "free" ? "page" : undefined}
      onPointerDown={(e) => { if (e.target === e.currentTarget) onSelect(null) }}
      onDragOver={(e) => { if (mode === "free" && e.dataTransfer.types.includes("text/antbox-page")) { e.preventDefault(); e.dataTransfer.dropEffect = "copy" } }}
      onDrop={handleDrop}
    >
      {mode === "auto" ? (
        <div className="ab-paper-content" style={{ left: `${mx}%`, right: `${mx}%`, top: `${my}%`, bottom: `${my}%` }}>
          {autoSrc ? (
            <img
              src={autoSrc}
              alt={alt}
              style={fit === "stretch"
                ? { width: pct, height: pct, objectFit: "fill" }
                : { maxWidth: pct, maxHeight: pct }}
            />
          ) : (
            <span className="print-page-placeholder">这一页还没有可预览的画面</span>
          )}
        </div>
      ) : items.length === 0 ? (
        <div className="ab-paper-hint">把左侧文件拖进来，或点「加文字」</div>
      ) : null}

      {mode === "free" ? items.map((item) => {
        const src = item.kind === "image" && item.pageUid ? imagesByUid[item.pageUid] : undefined
        const rotStyle = item.rot ? { transform: `rotate(${item.rot}deg)` } : undefined
        if (item.kind === "image") {
          return (
            <div
              key={item.id}
              className={`ab-sheet-item is-image${selectedId === item.id ? " is-selected" : ""}`}
              style={{ left: `${item.x}%`, top: `${item.y}%`, width: `${item.w}%`, ...rotStyle }}
              onPointerDown={(e) => beginDrag(e, item, "move")}
              data-item-id={item.id}
            >
              {src ? (
                <img
                  src={src}
                  alt=""
                  draggable={false}
                  onLoad={(e) => {
                    const el = e.currentTarget
                    const key = item.pageUid as string
                    if (aspects[key]?.w === el.naturalWidth) return
                    setAspects((prev) => ({ ...prev, [key]: { w: el.naturalWidth, h: el.naturalHeight } }))
                  }}
                />
              ) : <span className="ab-sheet-missing">图片不可用</span>}
            </div>
          )
        }
        return (
          <div
            key={item.id}
            className={`ab-sheet-item is-text${selectedId === item.id ? " is-selected" : ""}`}
            style={{
              left: `${item.x}%`, top: `${item.y}%`, width: `${item.w}%`,
              fontSize: `${fontSizePct(item.fontSize ?? 12, ph)}cqh`, ...rotStyle,
            }}
            onPointerDown={(e) => beginDrag(e, item, "move")}
            data-item-id={item.id}
          >
            {(item.text ?? "").split("\n").map((line, i) => <div key={i}>{line || "\u00a0"}</div>)}
          </div>
        )
      }) : null}

      {mode === "free" && selectedItem ? (() => {
        const c = cornerOf(selectedItem)
        return (
          <>
            <i
              className="ab-sheet-rotate"
              role="slider"
              aria-label="旋转元素"
              aria-valuenow={Math.round(c.deg)}
              title="拖动旋转（靠近 0/90/180/270 会自动吸附）"
              style={{ left: `${c.rotate.x}%`, top: `${c.rotate.y}%` }}
              onPointerDown={(e) => beginDrag(e, selectedItem, "rotate")}
            >
              <Icon name="i-rotate" />
            </i>
            <i
              className="ab-sheet-handle"
              role="slider"
              aria-label="缩放置柄"
              aria-valuenow={Math.round(selectedItem.w)}
              style={{ left: `${c.resize.x}%`, top: `${c.resize.y}%` }}
              onPointerDown={(e) => beginDrag(e, selectedItem, "resize")}
            />
            {Math.abs(selectedItem.rot % 360) > 0.5 ? (
              <b className="ab-sheet-rot-badge" style={{ left: `${c.resize.x}%`, top: `${c.resize.y}%` }}>
                {Math.round(selectedItem.rot)}°
              </b>
            ) : null}
          </>
        )
      })() : null}

      {guides.margin ? <i className="ab-guide-box" style={{ left: `${mx}%`, right: `${mx}%`, top: `${my}%`, bottom: `${my}%` }} /> : null}
      {vlines.map((l) => (
        <i key={`v${l.pos}`} className={`ab-guide ${l.kind} is-v`} style={{ left: l.pos }} />
      ))}
      {hlines.map((l) => (
        <i key={`h${l.pos}`} className={`ab-guide ${l.kind} is-h`} style={{ top: l.pos }} />
      ))}
      {guides.center ? <i className="ab-guide-center" /> : null}
      {guides.quarters ? (
        <>
          <i className="ab-guide-dot" style={{ left: "25%", top: "25%" }} />
          <i className="ab-guide-dot" style={{ left: "75%", top: "25%" }} />
          <i className="ab-guide-dot" style={{ left: "25%", top: "75%" }} />
          <i className="ab-guide-dot" style={{ left: "75%", top: "75%" }} />
        </>
      ) : null}
      {snap ? (
        <div className="ab-batch-guides" aria-hidden="true">
          {snap.lines.map((l, i) => (
            <i
              key={`l${i}`}
              className={`ab-batch-guide-line is-${l.axis} is-${l.kind}`}
              style={l.axis === "x" ? { left: `${(l.pos / pw) * 100}%` } : { top: `${(l.pos / ph) * 100}%` }}
            />
          ))}
          {snap.badges.map((b, i) => (
            <b
              key={`b${i}`}
              className={`ab-batch-guide-badge is-${b.kind}`}
              style={{ left: `${(b.xMm / pw) * 100}%`, top: `${(b.yMm / ph) * 100}%` }}
            >
              {b.text}
            </b>
          ))}
        </div>
      ) : null}
      {mode === "auto" && scale > 1 ? <span className="ab-paper-crop">放大 {Math.round(scale * 100)}% · 超出部分会被裁掉</span> : null}
    </div>
    </div>
  )
}
