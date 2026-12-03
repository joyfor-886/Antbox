/*
 * use-idphoto-workspace.ts —— 证件照工作面的状态容器（App 级、路由外）。
 *
 * 目标：证件照页面的工作状态与路由解绑，切到图片矫正/打印再切回全部保持
 * （含界面状态、撤销栈、后台抠像续跑），误触切换无损失。
 *
 * 与页面（IdPhotoPage）的约定：
 *   - 所有返回的**变量名与页面原声明同名**，页面顶部改从 context 解构后，
 *     后续 handler/JSX 零改动（靠 tsc -b 兜底）。
 *   - 模块级函数 preparePhoto / composeSheetImages / solidBg / BG_SOLIDS /
 *     BG_GRADIENTS 与页面编辑类型一并迁到这里，避免页面 ↔ 容器互相 import 成环。
 *   - auto-prepare 泵（v2）：startPrepare + 泵 effect 都在容器里跑，切走后整批继续。
 */
import { useCallback, useEffect, useRef, useState } from "react"

import { kernelClient, kernelStagedUrl, probeStagedHandle } from "@/lib/kernel-client"
import { useWorkface, type QueueItem } from "@/lib/workbench"
import { registerWorkspaceReset } from "@/lib/workspace-reset"
import { useSpecPicker } from "@/lib/idphoto/use-spec-picker"
import { evaluateResult } from "@/lib/idphoto/framing"
import type { IdphotoBatchSnapshot } from "@/lib/batch-snapshot"
import {
  DEFAULT_ADJUST,
  DEFAULT_BG,
  autoCrop,
  cropFrame,
  cropMetrics,
  loadMaster,
  masterOf,
  renderComposition,
  retargetPhotoResult,
  type AutoCrop,
  type PhotoAdjust,
  type PhotoBg,
  type PhotoMaster,
  type PhotoResult,
  type PrepareData,
} from "@/lib/idphoto/compose"
import { type BeautyPreset } from "@/lib/idphoto/style"
import { maxSlotsFor, type SheetSlots } from "@/ui/IdPhotoSheet"

// ── 页面迁来的模块级常量与类型（页面从这里 import，保持行为不变）────────────
export const BG_SOLIDS = [
  { label: "白", color: "#ffffff" },
  { label: "蓝", color: "#438edb" },
  { label: "红", color: "#d40000" },
  { label: "深蓝", color: "#003c82" },
  { label: "浅灰", color: "#c8c8c8" },
] as const

export const BG_GRADIENTS = [
  { id: "blue", label: "蓝渐变", from: "#2f6fd0", to: "#a8d4f7" },
  { id: "gray", label: "灰渐变", from: "#c9ced6", to: "#f5f7fa" },
  { id: "red", label: "红渐变", from: "#b31217", to: "#ef8a8e" },
] as const

export function solidBg(labelOrColor: string): PhotoBg {
  const hit = BG_SOLIDS.find((s) => s.label === labelOrColor)
  return { mode: "solid", color: hit?.color ?? labelOrColor }
}

export type UpscaleData = {
  image: { id: string; width?: number; height?: number; previewUrl?: string; bytes?: number; mime?: string }
  model: { id: string; name: string; license?: string; custom?: boolean }
  width: number
  height: number
  outscale: number
  timings?: { inference_ms?: number }
}

export type UpscaleView = {
  url: string
  width: number
  height: number
  model: string
  ms?: number
  beforeUrl: string
  beforeWidth: number
  beforeHeight: number
  sourceUid: string
  afterId: string
  /** 模型声明的倍数（2/4）；几何缩放按实际像素比算。 */
  scale: number
  bytes?: number
  previewUrl?: string
}

type DerivedSeed = {
  masterUrl: string
  master: PhotoMaster
  prepare: PrepareData
  bg: PhotoBg
  beautyPreset: BeautyPreset
  beautyStrength: number
  base: AutoCrop
  adjust: PhotoAdjust
  aspect: number
}

export type EditFields = Pick<PhotoResult, "adjust" | "bg" | "beautyPreset" | "beautyStrength">
export type EditSnapshot = Record<string, EditFields>

export type InspFoldKey = "size" | "bg" | "beauty" | "upscale" | "layout"

/** 每个原图只抠一次；规格切换复用返回的母版，不再调用本函数。 */
export async function preparePhoto(
  item: QueueItem,
  target: { width: number; height: number },
  dpi: number,
  specId: string,
  bg: PhotoBg,
): Promise<PhotoResult> {
  if (!item.handleId) throw new Error("照片还没有句柄，等上传完成再试。")
  const res = await kernelClient.invoke<PrepareData>("toolbox.idphoto.prepare@1", {
    image: item.handleId,
    model: "modnet",
    size: `${target.width}x${target.height}`,
    dpi,
  })
  if (!res.ok) throw new Error(res.error.message)
  const master = masterOf(res.data)
  return {
    uid: item.uid,
    handleId: item.handleId,
    specId,
    masterUrl: kernelStagedUrl(res.data.image.id),
    master,
    base: autoCrop(master, target.width / target.height),
    adjust: DEFAULT_ADJUST,
    prepare: res.data,
    bg,
    beautyPreset: "original",
    beautyStrength: 0,
  }
}

export async function composeSheetImages(
  list: PhotoResult[],
  size: { width: number; height: number },
): Promise<{ id: string; url: string }[]> {
  const out: { id: string; url: string }[] = []
  for (const item of list) {
    const master = await loadMaster(item.masterUrl)
    const frame = cropFrame(item.base, item.adjust, size, item.master)
    const canvas = renderComposition(master, frame, size, item.bg, item.beautyStrength)
    out.push({ id: item.uid, url: canvas.toDataURL("image/jpeg", 0.97) })
  }
  return out
}

export function useIdphotoWorkspace() {
  const picker = useSpecPicker()
  const wb = useWorkface("idphoto")

  // ── 提升状态（与页面原声明同名）──────────────────────────────────────────
  const [specOpen, setSpecOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [results, setResults] = useState<Record<string, PhotoResult>>({})
  const [preparing, setPreparing] = useState<Record<string, boolean>>({})
  const [itemErrors, setItemErrors] = useState<Record<string, string>>({})
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchDone, setBatchDone] = useState(0)
  const [batchTotal, setBatchTotal] = useState(0)
  const [sheetView, setSheetView] = useState<"single" | "sheet">("single")
  const [slots, setSlots] = useState<SheetSlots>(8)
  const [cutMarks, setCutMarks] = useState(true)
  const [showResult, setShowResult] = useState(true)
  const [adjustOpen, setAdjustOpen] = useState(false)
  const [genError, setGenError] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [upscaleBusy, setUpscaleBusy] = useState(false)
  const [upscaleError, setUpscaleError] = useState<string | null>(null)
  const [upscaleOptions, setUpscaleOptions] = useState<{ id: string; name: string; scale: number; recommended: boolean }[]>([])
  const [upscaleModelId, setUpscaleModelId] = useState<string | null>(() => {
    try { return localStorage.getItem("ant:idphoto:upscale-model") } catch { return null }
  })
  const [upscaleView, setUpscaleView] = useState<UpscaleView | null>(null)
  const [uploadBusy, setUploadBusy] = useState(false)
  const [uploadNote, setUploadNote] = useState<string | null>(null)
  const [uploadWarn, setUploadWarn] = useState(false)
  const [sheetImages, setSheetImages] = useState<{ id: string; url: string }[]>([])
  const [sheetBusy, setSheetBusy] = useState(false)
  const [sheetPreviewBusy, setSheetPreviewBusy] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [spaceHeld, setSpaceHeld] = useState(false)
  const [viewZoom, setViewZoom] = useState(1)
  const [selectedUids, setSelectedUids] = useState<string[]>([])
  const [fileFilter, setFileFilter] = useState<"all" | "preparing" | "ready" | "failed">("all")
  const [clearArmed, setClearArmed] = useState(false)
  const [draggingUid, setDraggingUid] = useState<string | null>(null)
  const [dropUid, setDropUid] = useState<string | null>(null)
  const [snapGuides, setSnapGuides] = useState({ top: false, chin: false, axis: false, hmid: false, rotation: false })
  const [guidesOn, setGuidesOn] = useState(true)
  const [foldOpen, setFoldOpen] = useState<Record<InspFoldKey, boolean>>({
    size: true, bg: true, beauty: false, upscale: false, layout: false,
  })
  const [customSolid, setCustomSolid] = useState("#e9eef6")
  const [customGrad, setCustomGrad] = useState<{ from: string; to: string; dir: "vertical" | "radial" }>({
    from: "#6f8fb8", to: "#e6eef7", dir: "vertical",
  })
  const [customGradOpen, setCustomGradOpen] = useState(false)

  // ── 提升 refs（跨卸载存活；DOM/手势 refs 留在页面）────────────────────────
  const itemsRef = useRef(wb.items)
  itemsRef.current = wb.items
  const resultsRef = useRef(results)
  resultsRef.current = results
  const derivedSeedsRef = useRef<Map<string, DerivedSeed>>(new Map())
  const pendingEditsRef = useRef<Record<string, Partial<Pick<PhotoResult, "adjust" | "bg" | "beautyPreset" | "beautyStrength">>>>({})
  const undoRef = useRef<{ before: EditSnapshot; after: EditSnapshot }[]>([])
  const redoRef = useRef<{ before: EditSnapshot; after: EditSnapshot }[]>([])
  const gestureBeforeRef = useRef<EditSnapshot | null>(null)
  const prevIdsRef = useRef<string[]>([])
  const prepareRunsRef = useRef<Map<string, Promise<boolean>>>(new Map())
  const prepareActiveRef = useRef(0)
  const prepareGenRef = useRef(0)
  /** 批次恢复进行中：抑制 spec 变更重置 effect，避免刚注入的 results 被清掉。 */
  const restoringRef = useRef(false)

  // ── 派生（页面原计算迁移至此；变量名不变）───────────────────────────────
  const selected = picker.selected
  const specId = selected?.spec.id ?? null
  const specIdRef = useRef<string | null>(specId)
  specIdRef.current = specId
  const constraint = picker.constraint
  const plan = picker.plan
  const target = plan?.targetPx ?? null
  const specSize = target ?? { width: 295, height: 413 }

  const currentResult = wb.selectedUid ? results[wb.selectedUid] : undefined
  const result = currentResult
    && currentResult.handleId === wb.selected?.handleId
    && currentResult.specId === specId
    ? currentResult
    : null

  const ready = (item: QueueItem): boolean => {
    const r = results[item.uid]
    return Boolean(r && r.handleId === item.handleId && r.specId === specId)
  }
  const resultList = wb.items
    .map((item) => {
      const r = results[item.uid]
      return r && r.handleId === item.handleId && r.specId === specId ? r : null
    })
    .filter((r): r is PhotoResult => r !== null)
  const selectedResults = selectedUids.length > 0
    ? resultList.filter((r) => selectedUids.includes(r.uid))
    : resultList
  const batchable = wb.items.filter((item) => Boolean(item.handleId))
  const sheetSpec = target ?? { width: 295, height: 413 }
  const maxSlots = maxSlotsFor(sheetSpec)
  const activeBg = result?.bg ?? DEFAULT_BG
  const activeBeauty = result?.beautyStrength ?? 0
  const activeBeautyPreset = result?.beautyPreset ?? "original"
  const upscaleOption = upscaleOptions.find((m) => m.id === upscaleModelId)
    ?? upscaleOptions.find((m) => m.recommended)
    ?? upscaleOptions[0]
    ?? null
  const upscaleScale = upscaleOption?.scale ?? 2
  const bgMixed = new Set(selectedResults.map((r) => JSON.stringify(r.bg))).size > 1
  const isPresetSolid = activeBg.mode === "solid" && BG_SOLIDS.some((s) => s.color.toLowerCase() === activeBg.color.toLowerCase())
  const isPresetGradient = activeBg.mode === "gradient"
    && BG_GRADIENTS.some((g) => g.from === activeBg.from && g.to === activeBg.to && activeBg.dir === "vertical")
  const isCustomSolid = activeBg.mode === "solid" && !isPresetSolid
  const isCustomGradient = activeBg.mode === "gradient" && !isPresetGradient
  const activeBgLabel = activeBg.mode === "solid"
    ? (BG_SOLIDS.find((s) => s.color.toLowerCase() === activeBg.color.toLowerCase())?.label ?? "自定义色")
    : (BG_GRADIENTS.find((g) => g.from === activeBg.from && g.to === activeBg.to && activeBg.dir === "vertical")?.label ?? "双色渐变")
  const beautyMixed = new Set(selectedResults.map((r) => `${r.beautyPreset}:${r.beautyStrength}`)).size > 1
  const ratio = constraint?.px
    ? constraint.px.width / constraint.px.height
    : constraint?.mm
      ? constraint.mm.width / constraint.mm.height
      : 3 / 4
  const pendingFixCount = wb.items.filter((item) => {
    const r = results[item.uid]
    if (!r || r.specId !== specId || r.handleId !== item.handleId || !target) return false
    const m = cropMetrics(cropFrame(r.base, r.adjust, target, r.master), r.master.source)
    const ev = m ? evaluateResult(m, r.master.reference) : null
    return Boolean(ev && !ev.passes)
  }).length
  const itemsKey = wb.items.map((item) => item.uid).join("|")
  const handlesKey = wb.items.map((item) => `${item.uid}:${item.handleId ?? ""}`).join("|")

  // ── 历史栈工具（页面 handler 原样使用）────────────────────────────────────
  const snapshotOf = (uids: string[]): EditSnapshot => {
    const snap: EditSnapshot = {}
    for (const uid of uids) {
      const item = resultsRef.current[uid]
      if (item) {
        snap[uid] = {
          adjust: item.adjust,
          bg: item.bg,
          beautyPreset: item.beautyPreset,
          beautyStrength: item.beautyStrength,
        }
      }
    }
    return snap
  }
  const pushHistory = (before: EditSnapshot, after: EditSnapshot) => {
    if (JSON.stringify(before) === JSON.stringify(after)) return
    undoRef.current.push({ before, after })
    if (undoRef.current.length > 20) undoRef.current.shift()
    redoRef.current = []
  }

  // ── upscale 模型列表刷新（原页面 275-301）───────────────────────────────
  useEffect(() => {
    if (!result || !target) {
      setUpscaleOptions([])
      return
    }
    let alive = true
    const refresh = async () => {
      const res = await kernelClient.listModels()
      if (!alive || !res.ok) return
      const installed = (res.data.installedAll ?? res.data.installed ?? [])
        .filter((m) => m.status === "ready" && m.task === "upscale" && m.runtime === "onnx")
        .map((m) => ({ id: m.id, name: m.name, scale: Number(m.scale) || 2, recommended: Boolean(m.recommended) }))
      setUpscaleOptions(installed)
      setUpscaleModelId((cur) => installed.some((m) => m.id === cur)
        ? cur
        : (installed.find((m) => m.recommended)?.id ?? installed[0]?.id ?? null))
    }
    void refresh()
    const onChange = () => { void refresh() }
    window.addEventListener("ant:models-changed", onChange)
    return () => {
      alive = false
      window.removeEventListener("ant:models-changed", onChange)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result?.uid, result?.handleId, target?.width, target?.height])

  // ── 规格 / 尺寸变更：复用母版，只重算取景（restoringRef 期间抑制）──────────
  useEffect(() => {
    if (restoringRef.current) return
    prepareGenRef.current += 1
    setResults((prev) => {
      if (!specId || !target) return prev
      const handles = new Map(itemsRef.current.map((item) => [item.uid, item.handleId]))
      let changed = false
      const next = { ...prev }
      for (const [uid, result] of Object.entries(prev)) {
        if (handles.get(uid) !== result.handleId) continue
        const retargeted = retargetPhotoResult(result, specId, target)
        if (retargeted !== result) {
          next[uid] = retargeted
          changed = true
        }
      }
      return changed ? next : prev
    })
    setPreparing({})
    setItemErrors({})
    setBatchDone(0)
    setBatchTotal(0)
    setSheetImages([])
    setSheetView("single")
    setShowResult(true)
    setGenError(null)
    setUploadNote(null)
    setUploadWarn(false)
    setDragging(false)
    setViewZoom(1)
    undoRef.current = []
    redoRef.current = []
    gestureBeforeRef.current = null
    pendingEditsRef.current = {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [specId, target?.width, target?.height])

  // ── 新导入默认入批（原页面 463-474）─────────────────────────────────────
  useEffect(() => {
    const ids = wb.items.map((item) => item.uid)
    const prev = prevIdsRef.current
    const added = ids.filter((id) => !prev.includes(id))
    prevIdsRef.current = ids
    setSelectedUids((cur) => {
      if (ids.length === 0) return []
      const alive = cur.filter((id) => ids.includes(id))
      if (added.length === 0) return alive.length > 0 ? alive : [ids[0]]
      return [...alive, ...added.filter((id) => !alive.includes(id))]
    })
  }, [itemsKey])

  // ── auto-prepare 泵（v2，原页面 553-623 迁入；App 级永不解挂 → 后台续跑）─
  const startPrepare = async (item: QueueItem): Promise<boolean> => {
    const runSpec = specIdRef.current
    if (!runSpec || !item.handleId || !plan?.targetPx) return false
    if (item.derived) {
      const seed = derivedSeedsRef.current.get(item.uid)
      if (!seed) return false
      const aspect = plan.targetPx.width / Math.max(1, plan.targetPx.height)
      const sameAspect = Math.abs(aspect - seed.aspect) < 1e-6
      const next: PhotoResult = {
        uid: item.uid,
        handleId: item.handleId,
        specId: runSpec,
        masterUrl: seed.masterUrl,
        master: seed.master,
        base: sameAspect ? seed.base : autoCrop(seed.master, aspect),
        adjust: sameAspect ? seed.adjust : DEFAULT_ADJUST,
        prepare: seed.prepare,
        bg: seed.bg,
        beautyPreset: seed.beautyPreset,
        beautyStrength: seed.beautyStrength,
      }
      setResults((prev) => ({ ...prev, [item.uid]: next }))
      setItemErrors((prev) => { const copy = { ...prev }; delete copy[item.uid]; return copy })
      return true
    }
    const key = `${item.uid}:${runSpec}`
    const running = prepareRunsRef.current.get(key)
    if (running) return running
    if (prepareActiveRef.current >= 2) return false
    prepareActiveRef.current += 1
    const gen = prepareGenRef.current
    setPreparing((prev) => ({ ...prev, [item.uid]: true }))
    const run = (async (): Promise<boolean> => {
      try {
        const defaultBg = constraint?.bg?.length === 1 ? solidBg(constraint.bg[0]) : DEFAULT_BG
        const next = await preparePhoto(item, plan.targetPx!, plan.dpi, runSpec, defaultBg)
        if (next.specId !== specIdRef.current) return false
        if (!itemsRef.current.some((it) => it.uid === next.uid)) return false
        const pending = pendingEditsRef.current[next.uid]
        delete pendingEditsRef.current[next.uid]
        const merged = pending ? { ...next, ...pending } : next
        setResults((prev) => ({ ...prev, [item.uid]: merged }))
        setItemErrors((prev) => { const copy = { ...prev }; delete copy[item.uid]; return copy })
        return true
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        if (runSpec === specIdRef.current) {
          setItemErrors((prev) => ({ ...prev, [item.uid]: message }))
        }
        return false
      } finally {
        prepareRunsRef.current.delete(key)
        prepareActiveRef.current = Math.max(0, prepareActiveRef.current - 1)
        if (gen === prepareGenRef.current) {
          setPreparing((prev) => { const copy = { ...prev }; delete copy[item.uid]; return copy })
        }
      }
    })()
    prepareRunsRef.current.set(key, run)
    return run
  }
  const startPrepareRef = useRef(startPrepare)
  startPrepareRef.current = startPrepare

  useEffect(() => {
    if (restoringRef.current) return
    if (!plan?.targetPx) return
    const pending = wb.items.filter((item) => Boolean(item.handleId)
      && !ready(item)
      && !preparing[item.uid]
      && !itemErrors[item.uid])
    if (pending.length === 0) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      const queue = pending.slice()
      let active = 0
      const pump = () => {
        if (cancelled) return
        while (active < 2 && prepareActiveRef.current < 2 && queue.length > 0) {
          const item = queue.shift()!
          active += 1
          void startPrepareRef.current(item).finally(() => {
            active -= 1
            pump()
          })
        }
      }
      pump()
    }, 160)
    return () => { cancelled = true; window.clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemsKey, handlesKey, specId, plan?.targetPx?.width, plan?.targetPx?.height, plan?.dpi, results, preparing, itemErrors])

  // ── 整张纸预览合成（原页面 630-652）──────────────────────────────────────
  const sheetKey = selectedResults
    .map((r) => `${r.uid}:${r.masterUrl}:${r.adjust.zoom}:${r.adjust.dx}:${r.adjust.dy}:${r.adjust.rotation}:${JSON.stringify(r.bg)}:${r.beautyStrength}`)
    .join("|")

  useEffect(() => {
    if (restoringRef.current) return
    if (!target || !selectedResults.length) {
      setSheetImages([])
      setSheetPreviewBusy(false)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      setSheetPreviewBusy(true)
      void (async () => {
        try {
          const images = await composeSheetImages(selectedResults, target)
          if (!cancelled) setSheetImages(images)
        } catch {
          if (!cancelled) setSheetImages([])
        } finally {
          if (!cancelled) setSheetPreviewBusy(false)
        }
      })()
    }, 100)
    return () => { cancelled = true; window.clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheetKey, target?.width, target?.height])

  // ── 最近批次快照 / 恢复 ───────────────────────────────────────────────────
  const buildSnapshot = (): IdphotoBatchSnapshot => {
    const signature = [
      wb.items[0]?.uid ?? "",
      wb.items.length,
      resultList.length,
      slots,
      cutMarks,
      JSON.stringify(resultList.map((r) => [r.uid, r.adjust.zoom, r.adjust.dx, r.adjust.dy, r.adjust.rotation, JSON.stringify(r.bg), r.beautyPreset, r.beautyStrength])),
    ].join("|")
    return {
      signature,
      specId: specId ?? "standard-1in",
      specLabel: selected?.spec.label ?? "",
      items: wb.items.map(({ uid, filename, bytes, handleId }) => ({ uid, filename, bytes, handleId })),
      results: resultList.map((r) => ({
        uid: r.uid,
        handleId: r.handleId,
        specId: r.specId,
        base: r.base,
        adjust: r.adjust,
        bg: r.bg,
        beautyPreset: r.beautyPreset,
        beautyStrength: r.beautyStrength,
        master: r.master,
        prepare: r.prepare,
      })),
      slots,
      cutMarks,
      ...(customSolid ? { customSolid } : {}),
      ...(customGrad ? { customGrad } : {}),
    }
  }

  /**
   * 批次恢复（recent-batches 入口）。三分支：
   *  a. File 仍在内存（同 session 未删）→ 重建队列项 + 重新上传，编辑字段写进
   *     pendingEditsRef，auto-prepare 泵接管后自动合回，**全保真**；
   *  b. 句柄存活（一次批量 HEAD 探测：同批上传 TTL 同龄）→ 复用句柄，results 直接注入；
   *  c. 均不可用（TTL 过期）→ 降级保留元数据，提示重新导入。
   * restoringRef 抑制 spec 变更重置 effect，避免刚注入的 results 被清掉。
   */
  const restoreBatch = async (snap: IdphotoBatchSnapshot): Promise<void> => {
    restoringRef.current = true
    try {
      // 旧队列 previewUrl 批量 revoke
      for (const item of wb.items) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
      // 清状态
      pendingEditsRef.current = {}
      undoRef.current = []
      redoRef.current = []
      gestureBeforeRef.current = null
      setResults({})
      setPreparing({})
      setItemErrors({})
      setBatchDone(0)
      setBatchTotal(0)
      setSheetImages([])
      setSheetView("single")
      setShowResult(true)
      setGenError(null)
      setUploadNote(null)
      setUploadWarn(false)
      setSelectedUids([])
      setSlots(snap.slots)
      setCutMarks(snap.cutMarks)
      if (snap.customSolid) setCustomSolid(snap.customSolid)
      if (snap.customGrad) setCustomGrad(snap.customGrad)
      // 规格（restoringRef 抑制重置 effect）
      picker.select(snap.specId)
      // 句柄存活探测（一次批量；判据见 kernel-client.probeStagedHandle）
      let handlesAlive = true
      const firstHandle = snap.items.find((m) => m.handleId)?.handleId
      if (firstHandle) handlesAlive = await probeStagedHandle(firstHandle)
      // 逐项三分支恢复
      const queue: QueueItem[] = []
      const files = new Map<string, File>()
      const resultsIn: Record<string, PhotoResult> = {}
      for (const meta of snap.items) {
        const file = wb.filesRef.current.get(meta.uid)
        const rMeta = snap.results.find((r) => r.uid === meta.uid)
        if (file) {
          queue.push({
            uid: meta.uid, filename: meta.filename, bytes: meta.bytes,
            previewUrl: URL.createObjectURL(file), status: "pending",
          })
          files.set(meta.uid, file)
          if (rMeta) {
            pendingEditsRef.current[meta.uid] = {
              adjust: rMeta.adjust, bg: rMeta.bg,
              beautyPreset: rMeta.beautyPreset, beautyStrength: rMeta.beautyStrength,
            }
          }
        } else if (meta.handleId && handlesAlive) {
          queue.push({
            uid: meta.uid, filename: meta.filename, bytes: meta.bytes,
            handleId: meta.handleId, previewUrl: kernelStagedUrl(meta.handleId), status: "pending",
          })
          const img = (rMeta?.prepare as unknown as { image?: { id?: string } } | undefined)?.image
          if (rMeta && img?.id) {
            resultsIn[meta.uid] = {
              ...rMeta, handleId: meta.handleId, specId: snap.specId,
              masterUrl: kernelStagedUrl(img.id),
            }
          }
        } else {
          queue.push({
            uid: meta.uid, filename: meta.filename, bytes: meta.bytes, status: "failed",
            error: { code: "handle_expired", message: "临时凭据已过期（约 15 分钟），请重新导入这张照片", retryable: false },
          })
          setItemErrors((prev) => ({
            ...prev, [meta.uid]: "临时凭据已过期（约 15 分钟），请重新导入这张照片",
          }))
        }
      }
      wb.restoreQueue(queue, files)
      setResults(resultsIn)
      setSelectedUids(queue[0] ? [queue[0].uid] : [])
    } finally {
      restoringRef.current = false
    }
  }

  const confirmUpscale = () => {
    const view = upscaleView
    const source = view ? resultsRef.current[view.sourceUid] : null
    const runSpec = specIdRef.current
    if (!view || !source || !runSpec || !target) return
    const scale = view.width / Math.max(1, view.beforeWidth)
    const srcHead = source.master.source
    const scaledSource = srcHead
      ? {
          ...srcHead,
          head_px: srcHead.head_px * scale,
          crown_px: srcHead.crown_px * scale,
          chin_px: srcHead.chin_px * scale,
          width: view.width,
          height: view.height,
        }
      : null
    const head = source.prepare.head
    const scaledHead = head.found
      ? {
          ...head,
          head_px: head.head_px * scale,
          crown_px: head.crown_px * scale,
          chin_px: head.chin_px * scale,
          width: view.width,
          height: view.height,
        }
      : head
    const master: PhotoMaster = {
      ...source.master,
      source: scaledSource,
      bbox: source.master.bbox.map((v) => v * scale) as [number, number, number, number],
      width: view.width,
      height: view.height,
    }
    const prepare: PrepareData = {
      ...source.prepare,
      image: {
        id: view.afterId,
        previewUrl: view.previewUrl,
        bytes: view.bytes,
        mime: "image/png",
      },
      framing: { ...source.prepare.framing, source: scaledSource ?? source.prepare.framing.source },
      head: scaledHead,
      width: view.width,
      height: view.height,
      bbox: source.prepare.bbox.map((v) => v * scale),
      person_h: source.prepare.person_h * scale,
    }
    const aspect = target.width / Math.max(1, target.height)
    const seed: DerivedSeed = {
      masterUrl: view.url,
      master,
      prepare,
      bg: source.bg,
      beautyPreset: source.beautyPreset,
      beautyStrength: source.beautyStrength,
      base: { cx: source.base.cx * scale, cy: source.base.cy * scale, fh: source.base.fh * scale },
      adjust: source.adjust,
      aspect,
    }
    const sourceItem = wb.items.find((item) => item.uid === view.sourceUid)
    const stem = (sourceItem?.filename ?? "照片").replace(/\.[^.]+$/, "")
    const item = wb.addDerived({
      filename: `${stem} · 高清重绘 ${view.scale}×.png`,
      bytes: view.bytes ?? 0,
      previewUrl: view.previewUrl,
      handleId: view.afterId,
    })
    derivedSeedsRef.current.set(item.uid, seed)
    setResults((prev) => ({
      ...prev,
      [item.uid]: {
        uid: item.uid,
        handleId: item.handleId!,
        specId: runSpec,
        masterUrl: seed.masterUrl,
        master: seed.master,
        base: seed.base,
        adjust: seed.adjust,
        prepare: seed.prepare,
        bg: seed.bg,
        beautyPreset: seed.beautyPreset,
        beautyStrength: seed.beautyStrength,
      },
    }))
    setSelectedUids([item.uid])
    setShowResult(true)
    setAdjustOpen(false)
    setUpscaleView(null)
    setUpscaleError(null)
    setGenError(null)
  }

  /**
   * 全局清场：打印中心删除 staging 成功后由登记处调用。
   * 只清客户输入/产物与选择态；规格、模板、模型选择等用户偏好保留。
   */
  const clearWorkspace = useCallback(() => {
    prepareGenRef.current += 1
    prepareRunsRef.current.clear()
    prepareActiveRef.current = 0
    pendingEditsRef.current = {}
    undoRef.current = []
    redoRef.current = []
    gestureBeforeRef.current = null
    derivedSeedsRef.current.clear()
    wb.clear()
    setResults({})
    setPreparing({})
    setItemErrors({})
    setBatchBusy(false)
    setBatchDone(0)
    setBatchTotal(0)
    setSheetImages([])
    setSheetView("single")
    setShowResult(true)
    setAdjustOpen(false)
    setGenError(null)
    setExporting(false)
    setUpscaleBusy(false)
    setUpscaleError(null)
    setUpscaleView(null)
    setUploadBusy(false)
    setUploadNote(null)
    setUploadWarn(false)
    setSheetBusy(false)
    setSheetPreviewBusy(false)
    setDragging(false)
    setSelectedUids([])
    setFileFilter("all")
    setClearArmed(false)
    setDraggingUid(null)
    setDropUid(null)
  }, [wb.clear])

  useEffect(() => registerWorkspaceReset(clearWorkspace), [clearWorkspace])

  return {
    // 容器本身
    picker, wb,
    // 状态 + setter
    specOpen, setSpecOpen, drawerOpen, setDrawerOpen,
    results, setResults, preparing, setPreparing, itemErrors, setItemErrors,
    batchBusy, setBatchBusy, batchDone, setBatchDone, batchTotal, setBatchTotal,
    sheetView, setSheetView, slots, setSlots, cutMarks, setCutMarks,
    showResult, setShowResult, adjustOpen, setAdjustOpen,
    genError, setGenError, exporting, setExporting,
    upscaleBusy, setUpscaleBusy, upscaleError, setUpscaleError,
    upscaleOptions, setUpscaleOptions, upscaleModelId, setUpscaleModelId,
    upscaleView, setUpscaleView,
    uploadBusy, setUploadBusy, uploadNote, setUploadNote, uploadWarn, setUploadWarn,
    sheetImages, setSheetImages, sheetBusy, setSheetBusy, sheetPreviewBusy, setSheetPreviewBusy,
    dragging, setDragging, spaceHeld, setSpaceHeld, viewZoom, setViewZoom,
    selectedUids, setSelectedUids, fileFilter, setFileFilter,
    clearArmed, setClearArmed, draggingUid, setDraggingUid, dropUid, setDropUid,
    snapGuides, setSnapGuides, guidesOn, setGuidesOn, foldOpen, setFoldOpen,
    customSolid, setCustomSolid, customGrad, setCustomGrad, customGradOpen, setCustomGradOpen,
    // refs
    pendingEditsRef, undoRef, redoRef, gestureBeforeRef, prevIdsRef,
    prepareRunsRef, prepareActiveRef, prepareGenRef, itemsRef, resultsRef,
    restoringRef, startPrepareRef,
    // 派生
    selected, specId, specIdRef, constraint, plan, target, specSize,
    currentResult, result, ready, resultList, selectedResults, batchable,
    sheetSpec, maxSlots, activeBg, activeBeauty, activeBeautyPreset,
    upscaleOption, upscaleScale, bgMixed,
    isPresetSolid, isPresetGradient, isCustomSolid, isCustomGradient, activeBgLabel,
    beautyMixed, ratio, pendingFixCount, itemsKey, handlesKey,
    // 工具
    snapshotOf, pushHistory, buildSnapshot, restoreBatch, confirmUpscale,
  }
}

export type IdphotoWorkspace = ReturnType<typeof useIdphotoWorkspace>
