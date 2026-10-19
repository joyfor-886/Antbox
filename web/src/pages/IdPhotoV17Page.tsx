import { useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react"

import { humanBytes } from "@/lib/docscan/contract"
import { originBadgeText } from "@/lib/idphoto/constraints"
import { useSpecPicker } from "@/lib/idphoto/use-spec-picker"
import { useWorkface, type QueueItem } from "@/lib/workbench"
import { kernelClient, kernelStagedUrl } from "@/lib/kernel-client"
import { evaluateResult, framingSummary, percent, type PreflightData } from "@/lib/idphoto/framing"
import {
  AUTO_HEAD,
  AUTO_TOP,
  DEFAULT_ADJUST,
  ROTATE_LIMIT,
  ZOOM_MAX,
  ZOOM_MIN,
  autoCrop,
  bgColor,
  canvasDataUrl,
  cropFrame,
  cropMetrics,
  downloadBlob,
  loadMaster,
  masterOf,
  renderComposition,
  type AutoCrop,
  type PhotoAdjust,
  type PhotoMaster,
  type PrepareData,
} from "@/lib/idphoto/compose"
import { BEAUTY_PRESETS, compressToRange, stampJpegDpi, type BeautyPreset } from "@/lib/idphoto/style"
import { V17Shell, V17Statusbar } from "@/v17/V17Shell"
import { V17FilePane, V17Inspector } from "@/v17/V17Panes"
import { SpecDrawer } from "@/v17/SpecDrawer"
import { IdPhotoSheet, downloadSheet, openPrintWindow, printSheet, maxSlotsFor, type SheetImage, type SheetSlots } from "@/v17/IdPhotoSheet"
import { IdPhotoCanvas } from "@/v17/IdPhotoCanvas"
import { IdPhotoThumb } from "@/v17/IdPhotoThumb"
import { Icon, V17Star } from "@/v17/sprite"

const BG_TOKEN: Record<string, string> = { 白: "white", 蓝: "blue", 红: "red", 深蓝: "darkblue", 浅灰: "gray" }

type PhotoResult = {
  uid: string
  handleId: string
  specId: string
  masterUrl: string
  master: PhotoMaster
  base: AutoCrop
  adjust: PhotoAdjust
  prepare: PrepareData
  bg: string
  beautyPreset: BeautyPreset
  beautyStrength: number
}

type EditFields = Pick<PhotoResult, "adjust" | "bg" | "beautyPreset" | "beautyStrength">
type EditSnapshot = Record<string, EditFields>

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(Math.max(value, lo), hi)
}

function queueTone(
  item: QueueItem,
  generated = false,
  genFailed = false,
  preparing = false,
): { tone: "ok" | "warn"; label: string } {
  if (genFailed) return { tone: "warn", label: "准备失败" }
  if (preparing) return { tone: "warn", label: "准备中" }
  if (generated) return { tone: "ok", label: "已准备" }
  if (item.status === "failed") return { tone: "warn", label: "失败" }
  if (item.status === "processing") return { tone: "warn", label: "上传中" }
  if (item.status === "done") return { tone: "ok", label: "已完成" }
  if (item.status === "needs_review") return { tone: "warn", label: "需确认" }
  return { tone: item.handleId ? "ok" : "warn", label: item.handleId ? "已就绪" : "待处理" }
}

/** 抠像只跑一次：母版与头部几何都从内核来，之后页面上的缩放/平移/旋转不再回内核。 */
async function preparePhoto(
  item: QueueItem,
  target: { width: number; height: number },
  dpi: number,
  specId: string,
  bg: string,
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
    base: autoCrop(master),
    adjust: DEFAULT_ADJUST,
    prepare: res.data,
    bg,
    beautyPreset: "original",
    beautyStrength: 0,
  }
}

async function composeSheetImages(
  list: PhotoResult[],
  size: { width: number; height: number },
): Promise<SheetImage[]> {
  const out: SheetImage[] = []
  for (const item of list) {
    const master = await loadMaster(item.masterUrl)
    const frame = cropFrame(item.base, item.adjust, size)
    const canvas = renderComposition(master, frame, size, bgColor(BG_TOKEN[item.bg] ?? "white"), item.beautyStrength)
    out.push({ id: item.uid, url: canvas.toDataURL("image/jpeg", 0.97) })
  }
  return out
}

/** 拖入文件夹时递归收集图片；拿不到 entries 就退回普通文件列表。 */
async function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const entries = Array.from(dt.items)
    .map((item) => item.webkitGetAsEntry())
    .filter((entry): entry is FileSystemEntry => entry !== null)
  if (entries.length === 0) return Array.from(dt.files)
  const out: File[] = []
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      await new Promise<void>((resolve) => (entry as FileSystemFileEntry).file(
        (file) => { out.push(file); resolve() },
        () => resolve(),
      ))
      return
    }
    if (!entry.isDirectory) return
    const reader = (entry as FileSystemDirectoryEntry).createReader()
    let batch: FileSystemEntry[]
    do {
      batch = await new Promise<FileSystemEntry[]>((resolve) => reader.readEntries(
        (list) => resolve(list),
        () => resolve([]),
      ))
      for (const child of batch) await walk(child)
    } while (batch.length > 0)
  }
  for (const entry of entries) await walk(entry)
  return out.length > 0 ? out : Array.from(dt.files)
}

export function IdPhotoV17Page() {
  const picker = useSpecPicker()
  const wb = useWorkface("idphoto")
  const inputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)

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
  const [uploadBusy, setUploadBusy] = useState(false)
  const [uploadNote, setUploadNote] = useState<string | null>(null)
  const [uploadWarn, setUploadWarn] = useState(false)
  const [sheetImages, setSheetImages] = useState<SheetImage[]>([])
  const [sheetBusy, setSheetBusy] = useState(false)
  const [sheetPreviewBusy, setSheetPreviewBusy] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [spaceHeld, setSpaceHeld] = useState(false)
  const [viewZoom, setViewZoom] = useState(1)
  const [dragActive, setDragActive] = useState(false)
  const [selectedUids, setSelectedUids] = useState<string[]>([])
  const [fileFilter, setFileFilter] = useState<"all" | "preparing" | "ready" | "failed">("all")
  const [clearArmed, setClearArmed] = useState(false)
  const [draggingUid, setDraggingUid] = useState<string | null>(null)
  const [dropUid, setDropUid] = useState<string | null>(null)
  const [snapGuides, setSnapGuides] = useState({ top: false, chin: false, axis: false })

  const itemsRef = useRef(wb.items)
  itemsRef.current = wb.items
  const resultsRef = useRef(results)
  resultsRef.current = results
  const pendingEditsRef = useRef<Record<string, Partial<Pick<PhotoResult, "bg" | "beautyPreset" | "beautyStrength">>>>({})
  const undoRef = useRef<{ before: EditSnapshot; after: EditSnapshot }[]>([])
  const redoRef = useRef<{ before: EditSnapshot; after: EditSnapshot }[]>([])
  const gestureBeforeRef = useRef<EditSnapshot | null>(null)
  const snapActiveRef = useRef({ top: false, chin: false, axis: false })
  const prevIdsRef = useRef<string[]>([])
  const prepareRunsRef = useRef<Map<string, Promise<boolean>>>(new Map())
  const prepareGenRef = useRef(0)
  const dragRef = useRef<{ uid: string; x: number; y: number; dx: number; dy: number; zoom: number; w: number; h: number } | null>(null)
  const frameHoverRef = useRef(false)
  const viewDragRef = useRef<{ y: number; zoom: number } | null>(null)
  const didDragRef = useRef(false)
  const frameElementRef = useRef<HTMLDivElement>(null)
  const wheelCommitRef = useRef<number | null>(null)
  const keyCommitRef = useRef<number | null>(null)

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
  const pendingPrepare = batchable.filter((item) => !ready(item)).length
  const sheetSpec = target ?? { width: 295, height: 413 }
  const maxSlots = maxSlotsFor(sheetSpec)
  const activeBg = result?.bg ?? "白"
  const activeBeauty = result?.beautyStrength ?? 0
  const activeBeautyPreset = result?.beautyPreset ?? "original"
  const color = bgColor(BG_TOKEN[activeBg] ?? "white")
  const bgMixed = new Set(selectedResults.map((r) => r.bg)).size > 1
  const beautyMixed = new Set(selectedResults.map((r) => `${r.beautyPreset}:${r.beautyStrength}`)).size > 1

  const ratio = constraint?.px
    ? constraint.px.width / constraint.px.height
    : constraint?.mm
      ? constraint.mm.width / constraint.mm.height
      : 3 / 4

  const frame = result && target ? cropFrame(result.base, result.adjust, target) : null
  const metrics = result && frame ? cropMetrics(frame, result.master.source) : null
  const verdict = result && metrics ? evaluateResult(metrics, result.master.reference) : null
  // 参考线钉在画布上：发顶 8%、下巴 74%、中线 50%，拖照片时线不动。
  const guides = result ? { top: AUTO_TOP, chin: AUTO_TOP + AUTO_HEAD, axis: 0.5 } : null
  const adjust = result?.adjust ?? DEFAULT_ADJUST
  const isDefault = adjust.zoom === 1 && adjust.dx === 0 && adjust.dy === 0 && adjust.rotation === 0
  const sourceAspect = result?.prepare.width && result?.prepare.height
    ? result.prepare.width / result.prepare.height
    : null
  const previewAspect = showResult && result ? specSize.width / specSize.height : sourceAspect ?? ratio

  const preflightData: PreflightData | null = result
    ? {
        framing: result.prepare.framing,
        head: result.prepare.head,
        blur: result.prepare.blur,
        reference: result.prepare.reference,
        target_size: result.prepare.target_size,
        width: result.prepare.width,
        height: result.prepare.height,
      }
    : null

  const framingRow = metrics && verdict
    ? verdict.passes
      ? `合格 · 头高 ${percent(metrics.head_ratio)} · 留白 ${percent(metrics.top_ratio)}`
      : verdict.issues.map((issue) => issue.text.split("：")[0]).join("、")
    : result
      ? framingSummary(preflightData)
      : itemErrors[wb.selectedUid ?? ""] ? "没准备好" : "正在准备"

  const source = result?.master.source ?? null
  const sourceNote = result?.prepare.framing.known && result.prepare.framing.passes === false && source
    ? `源图头高 ${percent(source.head_ratio)}、留白 ${percent(source.top_ratio)}；母版已按目标自动取景，可拖动微调。`
    : null

  const pendingFixCount = wb.items.filter((item) => {
    const r = results[item.uid]
    if (!r || r.specId !== specId || r.handleId !== item.handleId || !target) return false
    const m = cropMetrics(cropFrame(r.base, r.adjust, target), r.master.source)
    const ev = m ? evaluateResult(m, r.master.reference) : null
    return Boolean(ev && !ev.passes)
  }).length

  const fileRange = plan && (plan.minFileKb != null || plan.maxFileKb != null)
    ? {
        minBytes: plan.minFileKb != null ? plan.minFileKb * 1024 : null,
        maxBytes: plan.maxFileKb != null ? plan.maxFileKb * 1024 : null,
      }
    : null
  const fileRangeName = plan
    ? plan.minFileKb != null && plan.maxFileKb != null
      ? `${plan.minFileKb}–${plan.maxFileKb}KB`
      : plan.maxFileKb != null
        ? `≤${plan.maxFileKb}KB`
        : plan.minFileKb != null
          ? `≥${plan.minFileKb}KB`
          : ""
    : ""

  const pick = () => inputRef.current?.click()
  const pickFolder = () => folderInputRef.current?.click()

  const importFilesRef = useRef<(files: FileList | File[]) => void>(() => {})
  importFilesRef.current = (files) => {
    if (!specIdRef.current) {
      picker.select(picker.recentEntries[0]?.spec.id ?? "standard-1in")
    }
    wb.addFiles(files)
  }

  // 整页接住拖拽：文件或文件夹都能导入；拖到页面上方时给出落点提示。
  useEffect(() => {
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files")
    let depth = 0
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth += 1
      setDragActive(true)
    }
    const onOver = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault()
    }
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth = Math.max(0, depth - 1)
      if (depth === 0) setDragActive(false)
    }
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth = 0
      setDragActive(false)
      if (!e.dataTransfer) return
      void filesFromDrop(e.dataTransfer).then((files) => {
        if (files.length > 0) importFilesRef.current(files)
      })
    }
    window.addEventListener("dragenter", onEnter)
    window.addEventListener("dragover", onOver)
    window.addEventListener("dragleave", onLeave)
    window.addEventListener("drop", onDrop)
    return () => {
      window.removeEventListener("dragenter", onEnter)
      window.removeEventListener("dragover", onOver)
      window.removeEventListener("dragleave", onLeave)
      window.removeEventListener("drop", onDrop)
    }
  }, [])

  useEffect(() => {
    prepareGenRef.current += 1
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
    setDragging(false)
    setViewZoom(1)
    undoRef.current = []
    redoRef.current = []
    gestureBeforeRef.current = null
    pendingEditsRef.current = {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.spec.id])

  useEffect(() => {
    setShowResult(true)
    setGenError(null)
    setUploadNote(null)
    setUploadWarn(false)
    setDragging(false)
    setViewZoom(1)
  }, [wb.selectedUid])

  // 新导入的照片默认入批；单点一张才收窄到一张。
  const itemsKey = wb.items.map((item) => item.uid).join("|")
  const handlesKey = wb.items.map((item) => `${item.uid}:${item.handleId ?? ""}`).join("|")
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

  useEffect(() => {
    if (wb.items.length === 0) {
      if (wb.selectedUid) wb.setSelectedUid(null)
      return
    }
    if (!wb.selectedUid || !selectedUids.includes(wb.selectedUid)) {
      wb.setSelectedUid(selectedUids[0] ?? wb.items[0].uid)
    }
  }, [selectedUids, wb.items, wb.selectedUid])

  useEffect(() => {
    const typing = (target: EventTarget | null) => target instanceof HTMLElement
      && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
    const onKey = (e: KeyboardEvent) => {
      if (typing(e.target)) return
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key.toLowerCase() === "a") {
        e.preventDefault()
        setSelectedUids(wb.items.map((item) => item.uid))
        return
      }
      if (e.key === "Escape" && !specOpen && !drawerOpen && wb.selectedUid) {
        setSelectedUids([wb.selectedUid])
      }
      if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown") && wb.selectedUid) {
        const ids = wb.items.map((item) => item.uid)
        const index = ids.indexOf(wb.selectedUid)
        if (index < 0) return
        e.preventDefault()
        if (e.key === "ArrowUp" && index > 0) wb.move(wb.selectedUid, ids[index - 1])
        if (e.key === "ArrowDown" && index < ids.length - 1) wb.move(wb.selectedUid, ids[index + 2] ?? null)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [wb.items, wb.selectedUid, specOpen, drawerOpen])

  useEffect(() => {
    setSlots((current) => current > maxSlots ? maxSlots : current)
  }, [maxSlots])

  useEffect(() => {
    if (!drawerOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false)
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [drawerOpen])

  // 空格 + 中键拖动：只放大查看，不改构图；松开立即回到 100%。
  useEffect(() => {
    const typing = (target: EventTarget | null) => target instanceof HTMLElement
      && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
    const reset = () => {
      setSpaceHeld(false)
      setViewZoom(1)
      viewDragRef.current = null
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat || typing(e.target) || !frameHoverRef.current) return
      e.preventDefault()
      setSpaceHeld(true)
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") reset()
    }
    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("keyup", onKeyUp)
    window.addEventListener("blur", reset)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("keyup", onKeyUp)
      window.removeEventListener("blur", reset)
    }
  }, [])

  const startPrepare = async (item: QueueItem): Promise<boolean> => {
    const runSpec = specIdRef.current
    if (!runSpec || !item.handleId || !plan?.targetPx) return false
    const key = `${item.uid}:${runSpec}`
    const running = prepareRunsRef.current.get(key)
    if (running) return running
    const gen = prepareGenRef.current
    setPreparing((prev) => ({ ...prev, [item.uid]: true }))
    const run = (async (): Promise<boolean> => {
      try {
        const defaultBg = constraint?.bg?.length === 1 ? constraint.bg[0] : "白"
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

  // 导入即批量测算：最多同时跑两张，其余排队；失败的单张不自动重试。
  useEffect(() => {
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
        while (active < 2 && queue.length > 0) {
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

  const sheetKey = selectedResults
    .map((r) => `${r.uid}:${r.masterUrl}:${r.adjust.zoom}:${r.adjust.dx}:${r.adjust.dy}:${r.adjust.rotation}:${r.bg}:${r.beautyStrength}`)
    .join("|")

  // 整张纸预览跟着所选照片的底色/美颜/微调走；下载与打印会在点击时重新合成。
  useEffect(() => {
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

  const patchAdjust = (patch: Partial<PhotoAdjust>) => {
    const uid = wb.selectedUid
    if (!uid) return
    setResults((prev) => {
      const r = prev[uid]
      if (!r) return prev
      return { ...prev, [uid]: { ...r, adjust: { ...r.adjust, ...patch } } }
    })
  }

  // 以画布上的某一点为锚点缩放：缩放前后，鼠标下的那块像素尽量不动。
  const snapZoom = (value: number) => {
    const source = result?.master.source
    if (!result || !source || source.head_px <= 0) return value
    const exact = (AUTO_HEAD * result.base.fh) / source.head_px
    if (exact < ZOOM_MIN || exact > ZOOM_MAX) return value
    return Math.abs(value - exact) / exact < 0.012 ? exact : value
  }

  const zoomAtPoint = (px: number, py: number, nextZoom: number) => {
    if (!result || !target) return
    const base = result.base
    const adj = result.adjust
    const aspect = target.width / target.height
    const zoom = clamp(adj.zoom, ZOOM_MIN, ZOOM_MAX)
    const fh = base.fh / zoom
    const fw = fh * aspect
    const rad = (adj.rotation * Math.PI) / 180
    const cos = Math.cos(rad)
    const sin = Math.sin(rad)
    const u = clamp(px, 0, 1) - 0.5
    const v = clamp(py, 0, 1) - 0.5
    const rx = u * fw * cos - v * fh * sin
    const ry = u * fw * sin + v * fh * cos
    const sx = base.cx + adj.dx * base.fh + rx
    const sy = base.cy + adj.dy * base.fh + ry
    let nz = clamp(nextZoom, ZOOM_MIN, ZOOM_MAX)
    const source = result.master.source
    if (source && source.head_px > 0) {
      const exact = (AUTO_HEAD * base.fh) / source.head_px
      if (exact >= ZOOM_MIN && exact <= ZOOM_MAX && Math.abs(nz - exact) / exact < 0.012) nz = exact
    }
    const nfh = base.fh / nz
    const nfw = nfh * aspect
    const nrx = u * nfw * cos - v * nfh * sin
    const nry = u * nfw * sin + v * nfh * cos
    patchAdjust({
      zoom: nz,
      dx: clamp((sx - nrx - base.cx) / base.fh, -2, 2),
      dy: clamp((sy - nry - base.cy) / base.fh, -2, 2),
    })
  }

  const snapDrag = (rawDx: number, rawDy: number, rect: DOMRect, altKey: boolean) => {
    const none = { top: false, chin: false, axis: false }
    if (!result || !target || altKey || Math.abs(adjust.rotation) > 0.5) {
      snapActiveRef.current = none
      return { dx: rawDx, dy: rawDy, guides: none }
    }
    const source = result.master.source
    if (!source || rect.width < 2 || rect.height < 2) {
      snapActiveRef.current = none
      return { dx: rawDx, dy: rawDy, guides: none }
    }
    const aspect = target.width / target.height
    const zoom = clamp(adjust.zoom, ZOOM_MIN, ZOOM_MAX)
    const fh = result.base.fh / zoom
    const fw = fh * aspect
    const frame = {
      cx: result.base.cx + rawDx * result.base.fh,
      cy: result.base.cy + rawDy * result.base.fh,
      fh,
      fw,
      rotation: 0,
    }
    const m = cropMetrics(frame, source)
    if (!m) {
      snapActiveRef.current = none
      return { dx: rawDx, dy: rawDy, guides: none }
    }
    const active = snapActiveRef.current
    const vLimit = active.top || active.chin ? 10 : 6
    const hLimit = active.axis ? 10 : 6
    let dx = rawDx
    let dy = rawDy
    let top = false
    let chin = false
    let axis = false
    const chinTarget = AUTO_TOP + AUTO_HEAD
    const topPx = Math.abs(m.top_ratio - AUTO_TOP) * rect.height
    const chinPx = Math.abs(m.top_ratio + m.head_ratio - chinTarget) * rect.height
    if (Math.min(topPx, chinPx) <= vLimit) {
      if (topPx <= chinPx) {
        top = true
        dy = clamp(rawDy + (m.top_ratio - AUTO_TOP) / zoom, -2, 2)
      } else {
        chin = true
        dy = clamp(rawDy + (m.top_ratio + m.head_ratio - chinTarget) / zoom, -2, 2)
      }
    }
    const axisPx = Math.abs(m.center_ratio - 0.5) * rect.width
    if (axisPx <= hLimit) {
      axis = true
      dx = clamp(rawDx + ((m.center_ratio - 0.5) * aspect) / zoom, -2, 2)
    }
    const guides = { top, chin, axis }
    snapActiveRef.current = guides
    return { dx, dy, guides }
  }

  const resetAdjust = () => {
    const uid = wb.selectedUid
    if (!uid) return
    const before = snapshotOf([uid])
    setResults((prev) => prev[uid] ? { ...prev, [uid]: { ...prev[uid], adjust: DEFAULT_ADJUST } } : prev)
    if (before[uid]) pushHistory(before, { [uid]: { ...before[uid], adjust: DEFAULT_ADJUST } })
  }

  const targetUids = () => selectedUids.length > 0 ? selectedUids : wb.items.map((item) => item.uid)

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

  const applyEditSnapshot = (snap: EditSnapshot) => {
    setResults((prev) => {
      let changed = false
      const next = { ...prev }
      for (const [uid, fields] of Object.entries(snap)) {
        const item = next[uid]
        if (!item) continue
        next[uid] = { ...item, ...fields }
        changed = true
      }
      return changed ? next : prev
    })
  }

  const undoEdit = () => {
    const entry = undoRef.current.pop()
    if (!entry) return
    redoRef.current.push(entry)
    applyEditSnapshot(entry.before)
  }

  const redoEdit = () => {
    const entry = redoRef.current.pop()
    if (!entry) return
    undoRef.current.push(entry)
    applyEditSnapshot(entry.after)
  }

  const startGesture = () => {
    if (!gestureBeforeRef.current) gestureBeforeRef.current = snapshotOf(targetUids())
  }

  const commitGesture = () => {
    const before = gestureBeforeRef.current
    if (!before) return
    gestureBeforeRef.current = null
    pushHistory(before, snapshotOf(Object.keys(before)))
  }

  const commitSoon = () => { window.setTimeout(commitGesture, 0) }

  const patchSelectedResults = (fn: (result: PhotoResult) => PhotoResult) => {
    setResults((prev) => {
      let changed = false
      const next = { ...prev }
      for (const uid of targetUids()) {
        const item = next[uid]
        if (!item) continue
        const updated = fn(item)
        if (updated !== item) {
          next[uid] = updated
          changed = true
        }
      }
      return changed ? next : prev
    })
  }

  const applyBg = (choice: string) => {
    const uids = targetUids()
    const before = snapshotOf(uids)
    patchSelectedResults((item) => item.bg === choice ? item : { ...item, bg: choice })
    for (const uid of uids) {
      if (!resultsRef.current[uid]) pendingEditsRef.current[uid] = { ...pendingEditsRef.current[uid], bg: choice }
    }
    const after: EditSnapshot = {}
    for (const uid of uids) {
      if (before[uid]) after[uid] = { ...before[uid], bg: choice }
    }
    pushHistory(before, after)
    setGenError(null)
    setUploadNote(null)
    setUploadWarn(false)
  }

  const applyBeautyPreset = (preset: (typeof BEAUTY_PRESETS)[number]) => {
    const uids = targetUids()
    const before = snapshotOf(uids)
    patchSelectedResults((item) => ({
      ...item,
      beautyPreset: preset.id,
      beautyStrength: preset.strength,
    }))
    for (const uid of uids) {
      if (!resultsRef.current[uid]) {
        pendingEditsRef.current[uid] = {
          ...pendingEditsRef.current[uid],
          beautyPreset: preset.id,
          beautyStrength: preset.strength,
        }
      }
    }
    const after: EditSnapshot = {}
    for (const uid of uids) {
      if (before[uid]) after[uid] = { ...before[uid], beautyPreset: preset.id, beautyStrength: preset.strength }
    }
    pushHistory(before, after)
  }

  const applyBeautyStrength = (value: number) => {
    const uids = targetUids()
    const before = snapshotOf(uids)
    patchSelectedResults((item) => ({
      ...item,
      beautyStrength: value,
      beautyPreset: value === 0 ? "original" : item.beautyPreset === "original" ? "natural" : item.beautyPreset,
    }))
    for (const uid of uids) {
      if (!resultsRef.current[uid]) {
        pendingEditsRef.current[uid] = {
          ...pendingEditsRef.current[uid],
          beautyStrength: value,
          beautyPreset: value === 0 ? "original" : "natural",
        }
      }
    }
    const after: EditSnapshot = {}
    for (const uid of uids) {
      const prev = before[uid]
      if (!prev) continue
      after[uid] = {
        ...prev,
        beautyStrength: value,
        beautyPreset: value === 0 ? "original" : prev.beautyPreset === "original" ? "natural" : prev.beautyPreset,
      }
    }
    pushHistory(before, after)
  }

  const pickRow = (e: ReactMouseEvent<HTMLButtonElement>, uid: string) => {
    if (e.shiftKey) {
      const ids = wb.items.map((item) => item.uid)
      const anchor = wb.selectedUid ?? uid
      const a = ids.indexOf(anchor)
      const b = ids.indexOf(uid)
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a]
        setSelectedUids(ids.slice(lo, hi + 1))
      }
      wb.setSelectedUid(uid)
      return
    }
    if (e.metaKey || e.ctrlKey) {
      setSelectedUids((cur) => {
        if (!cur.includes(uid)) return [...cur, uid]
        return cur.length === 1 ? cur : cur.filter((id) => id !== uid)
      })
      wb.setSelectedUid(uid)
      return
    }
    setSelectedUids([uid])
    wb.setSelectedUid(uid)
  }

  const composeCurrent = async (): Promise<HTMLCanvasElement> => {
    if (!result || !target) throw new Error("还没有成品，等抠像完成再试。")
    const master = await loadMaster(result.masterUrl)
    const live = cropFrame(result.base, result.adjust, target)
    return renderComposition(master, live, target, bgColor(BG_TOKEN[result.bg] ?? "white"), result.beautyStrength)
  }

  const downloadPrint = async () => {
    if (!result || !target || exporting) return
    setExporting(true)
    setGenError(null)
    setUploadNote(null)
    setUploadWarn(false)
    try {
      const canvas = await composeCurrent()
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((b) => b ? resolve(b) : reject(new Error("浏览器没能编码这张图")), "image/jpeg", 0.98)
      })
      const stamped = await stampJpegDpi(blob, plan?.dpi ?? 300)
      downloadBlob(stamped, `证件照-打印-${target.width}x${target.height}-${plan?.dpi ?? 300}dpi.jpg`)
    } catch (e) {
      setGenError(e instanceof Error ? e.message : String(e))
    } finally {
      setExporting(false)
    }
  }

  const generateAll = async () => {
    if (!plan?.targetPx || batchBusy) return
    if (!batchable.length) {
      setGenError("本批还没有可处理的照片。")
      return
    }
    setSheetView("sheet")
    const pending = batchable.filter((item) => !ready(item))
    if (!pending.length) return
    setBatchBusy(true)
    setBatchDone(0)
    setBatchTotal(pending.length)
    setGenError(null)
    setUploadNote(null)
    setUploadWarn(false)
    let done = 0
    for (const item of pending) {
      await startPrepareRef.current(item)
      done += 1
      setBatchDone(done)
    }
    setBatchBusy(false)
  }

  const saveSheet = async () => {
    if (!selectedResults.length || !target || sheetBusy) return
    setSheetBusy(true)
    setGenError(null)
    try {
      const images = await composeSheetImages(selectedResults, target)
      await downloadSheet(images, sheetSpec, slots, cutMarks)
    } catch (e) {
      setGenError(e instanceof Error ? e.message : String(e))
    } finally {
      setSheetBusy(false)
    }
  }

  const printLayout = async () => {
    if (!selectedResults.length || !target || sheetBusy) return
    const win = openPrintWindow()
    if (!win) {
      setGenError("浏览器拦截了打印窗口，请允许弹出窗口后再试。")
      return
    }
    setSheetBusy(true)
    setGenError(null)
    try {
      const images = await composeSheetImages(selectedResults, target)
      await printSheet(images, sheetSpec, slots, cutMarks, win)
    } catch (e) {
      win.close()
      setGenError(e instanceof Error ? e.message : String(e))
    } finally {
      setSheetBusy(false)
    }
  }

  const saveUploadVersion = async () => {
    if (!result || !fileRange || !plan || uploadBusy) return
    setUploadBusy(true)
    setGenError(null)
    setUploadNote(null)
    setUploadWarn(false)
    try {
      const canvas = await composeCurrent()
      const { blob, underMin, untouched } = await compressToRange(canvasDataUrl(canvas), fileRange, plan.dpi)
      const final = await stampJpegDpi(blob, plan.dpi)
      downloadBlob(final, `证件照-报名-${fileRangeName}.jpg`)
      const kb = Math.round(final.size / 1024)
      if (underMin) {
        setUploadWarn(true)
        setUploadNote(`报名版 ${kb}KB，低于要求的 ${plan.minFileKb}KB，可能被退回；尺寸没动，建议按系统提示处理`)
      } else {
        setUploadNote(`报名版 ${kb}KB 已下载${untouched ? "（原文件已在区间内，未重压）" : ""}`)
      }
    } catch (e) {
      setGenError(e instanceof Error ? e.message : String(e))
    } finally {
      setUploadBusy(false)
    }
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!result || !showResult) return
    if (e.button === 1 && spaceHeld) {
      e.preventDefault()
      e.currentTarget.setPointerCapture(e.pointerId)
      viewDragRef.current = { y: e.clientY, zoom: viewZoom }
      return
    }
    if (e.button !== 0) return
    const el = e.currentTarget
    el.focus()
    startGesture()
    snapActiveRef.current = { top: false, chin: false, axis: false }
    setSnapGuides({ top: false, chin: false, axis: false })
    el.setPointerCapture(e.pointerId)
    dragRef.current = {
      uid: result.uid,
      x: e.clientX,
      y: e.clientY,
      dx: result.adjust.dx,
      dy: result.adjust.dy,
      zoom: result.adjust.zoom,
      w: el.clientWidth || 1,
      h: el.clientHeight || 1,
    }
    setDragging(true)
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const view = viewDragRef.current
    if (view) {
      setViewZoom(clamp(view.zoom * Math.exp((view.y - e.clientY) / 160), 1, 4))
      return
    }
    const drag = dragRef.current
    if (!drag) return
    const aspect = specSize.width / specSize.height
    const rawDx = clamp(drag.dx - ((e.clientX - drag.x) * aspect) / (drag.w * drag.zoom), -2, 2)
    const rawDy = clamp(drag.dy - (e.clientY - drag.y) / (drag.h * drag.zoom), -2, 2)
    const snapped = snapDrag(rawDx, rawDy, e.currentTarget.getBoundingClientRect(), e.altKey)
    const dx = snapped.dx
    const dy = snapped.dy
    setSnapGuides(snapped.guides)
    setResults((prev) => {
      const r = prev[drag.uid]
      if (!r || (r.adjust.dx === dx && r.adjust.dy === dy)) return prev
      return { ...prev, [drag.uid]: { ...r, adjust: { ...r.adjust, dx, dy } } }
    })
  }

  const endDrag = () => {
    if (viewDragRef.current) {
      viewDragRef.current = null
      setViewZoom(1)
      return
    }
    if (!dragRef.current) return
    dragRef.current = null
    setDragging(false)
    snapActiveRef.current = { top: false, chin: false, axis: false }
    setSnapGuides({ top: false, chin: false, axis: false })
    commitSoon()
  }

  const selectedPreparing = Boolean(wb.selectedUid && preparing[wb.selectedUid])
  const selectedError = wb.selectedUid ? itemErrors[wb.selectedUid] : undefined

  const preparingCount = wb.items.filter((item) => !ready(item)
    && !itemErrors[item.uid]
    && item.status !== "failed").length
  const readyCount = wb.items.filter((item) => ready(item)).length
  const failedCount = wb.items.filter((item) => Boolean(itemErrors[item.uid]) || item.status === "failed").length
  const filteredItems = wb.items.filter((item) => {
    if (fileFilter === "ready") return ready(item)
    if (fileFilter === "failed") return Boolean(itemErrors[item.uid]) || item.status === "failed"
    if (fileFilter === "preparing") return !ready(item) && !itemErrors[item.uid] && item.status !== "failed"
    return true
  })

  const removeUids = (uids: string[]) => {
    if (uids.length === 0) return
    for (const uid of uids) wb.remove(uid)
    setResults((prev) => {
      const next = { ...prev }
      for (const uid of uids) delete next[uid]
      return next
    })
    setPreparing((prev) => {
      const next = { ...prev }
      for (const uid of uids) delete next[uid]
      return next
    })
    setItemErrors((prev) => {
      const next = { ...prev }
      for (const uid of uids) delete next[uid]
      return next
    })
    setSelectedUids((prev) => prev.filter((uid) => !uids.includes(uid)))
    for (const uid of uids) delete pendingEditsRef.current[uid]
  }

  const removeSelected = () => removeUids(selectedUids)

  const handleClear = () => {
    if (!clearArmed) {
      setClearArmed(true)
      window.setTimeout(() => setClearArmed(false), 3000)
      return
    }
    removeUids(wb.items.map((item) => item.uid))
    undoRef.current = []
    redoRef.current = []
    gestureBeforeRef.current = null
    setClearArmed(false)
    setSelectedUids([])
    setSheetView("single")
    setShowResult(true)
    setAdjustOpen(false)
  }

  useEffect(() => {
    const typing = (target: EventTarget | null) => target instanceof HTMLElement
      && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
    const onKey = (e: KeyboardEvent) => {
      if (typing(e.target)) return
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key.toLowerCase() === "z") {
        e.preventDefault()
        if (e.shiftKey) redoEdit()
        else undoEdit()
      } else if (mod && e.key.toLowerCase() === "y") {
        e.preventDefault()
        redoEdit()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const el = frameElementRef.current
    if (!el || !result || !showResult || sheetView === "sheet") return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      startGesture()
      const rect = el.getBoundingClientRect()
      const px = (e.clientX - rect.left) / Math.max(1, rect.width)
      const py = (e.clientY - rect.top) / Math.max(1, rect.height)
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY
      zoomAtPoint(px, py, adjust.zoom * Math.exp(-delta * 0.0015))
      if (wheelCommitRef.current) window.clearTimeout(wheelCommitRef.current)
      wheelCommitRef.current = window.setTimeout(() => {
        wheelCommitRef.current = null
        commitGesture()
      }, 350)
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result?.uid, showResult, sheetView, adjust.zoom, adjust.dx, adjust.dy, adjust.rotation, target?.width, target?.height])

  useEffect(() => {
    const el = frameElementRef.current
    if (!el || !result || !showResult || sheetView === "sheet") return
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.activeElement !== el) return
      const step = (e.shiftKey ? 0.0025 : 0.01) / adjust.zoom
      if (e.key === "0") {
        e.preventDefault()
        resetAdjust()
        return
      }
      let handled = true
      if (e.key === "ArrowLeft") patchAdjust({ dx: clamp(adjust.dx + step, -2, 2) })
      else if (e.key === "ArrowRight") patchAdjust({ dx: clamp(adjust.dx - step, -2, 2) })
      else if (e.key === "ArrowUp") patchAdjust({ dy: clamp(adjust.dy + step, -2, 2) })
      else if (e.key === "ArrowDown") patchAdjust({ dy: clamp(adjust.dy - step, -2, 2) })
      else if (e.key === "+" || e.key === "=") zoomAtPoint(0.5, 0.5, adjust.zoom * 1.05)
      else if (e.key === "-" || e.key === "_") zoomAtPoint(0.5, 0.5, adjust.zoom / 1.05)
      else handled = false
      if (!handled) return
      e.preventDefault()
      if (!e.repeat) startGesture()
      if (keyCommitRef.current) window.clearTimeout(keyCommitRef.current)
      keyCommitRef.current = window.setTimeout(() => {
        keyCommitRef.current = null
        commitGesture()
      }, 300)
    }
    el.addEventListener("keydown", onKeyDown)
    return () => el.removeEventListener("keydown", onKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result?.uid, showResult, sheetView, adjust.zoom, adjust.dx, adjust.dy, adjust.rotation, target?.width, target?.height])

  return (
    <V17Shell
      variant="idphoto"
      eyebrow="证件照 · 换底 / 排版"
      title="证件照"
      badge={selected ? <span className="pill soft">{selected.spec.label}</span> : <span className="pill">导入即可</span>}
      status={
        <V17Statusbar
          left={batchBusy
            ? <><span className="st-count"><b>{batchDone}</b> / {batchTotal} 准备中</span><span className="st-review">整批抠像</span></>
            : <><span className="st-count"><b>{wb.items.length}</b> 张照片</span>{selectedUids.length > 1 ? <span className="st-review">已选 {selectedUids.length} 张</span> : <span className="st-review">{pendingFixCount > 0 ? `${pendingFixCount} 张超出参考带` : resultList.length ? `${resultList.length} 张已准备` : selected ? "已选规格" : "未选规格"}</span>}</>}
          center={<><Icon name="i-lock" /><span>本机处理</span><i className="sep" /><span>不上传</span></>}
          right={<><span>{picker.results.length} 条规格</span><i className="sep" /><span>{selected ? originBadgeText(selected.origin) : "待选"}</span></>}
        />
      }
    >
      <input
        ref={inputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) importFilesRef.current(e.target.files)
          e.target.value = ""
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        multiple
        hidden
        {...{ webkitdirectory: "" }}
        onChange={(e) => {
          if (e.target.files?.length) importFilesRef.current(e.target.files)
          e.target.value = ""
        }}
      />
      {dragActive ? (
        <div className="v17-drop-overlay" aria-hidden="true">
          <div className="v17-drop-card"><Icon name="i-plus" /><b>松手导入照片</b></div>
        </div>
      ) : null}

      {wb.items.length === 0 ? (
        <section className="v17-idle-landing">
          <div className="v17-idle-card">
            <span className="v17-idle-icon"><Icon name="i-idphoto" /></span>
            <h2>拖入照片或文件夹</h2>
            <p>导入后自动抠像、取景；照片只在本机处理。</p>
            <div className="v17-idle-actions">
              <button className="btn-confirm" type="button" onClick={pick}>
                <Icon name="i-plus" /><span>选择照片</span>
              </button>
              <button className="v17-idle-folder" type="button" onClick={pickFolder}>
                <Icon name="i-files" /><span>选择文件夹</span>
              </button>
            </div>
            <div className="v17-idle-spec">
              <span>规格</span>
              <button
                type="button"
                onClick={() => {
                  if (!selected && picker.recentEntries[0]) picker.select(picker.recentEntries[0].spec.id)
                  else setSpecOpen(true)
                }}
                title={selected ? "更换规格" : "使用最近规格或打开规格目录"}
              >
                {selected ? selected.spec.label : picker.recentEntries[0] ? `上次：${picker.recentEntries[0].spec.label}` : "选规格"}
              </button>
              <button type="button" className="v17-idle-spec-more" aria-label="更换规格" title="更换规格" onClick={() => setSpecOpen(true)}>
                <Icon name="i-chev" />
              </button>
            </div>
          </div>
        </section>
      ) : (
      <>
      {/* 左：本批人像，和试卷页同一位置、同一列表语言 */}
      <V17FilePane
        label="本批人像"
        title="证件照"
        count={`${wb.items.length} 张`}
        className={"idphoto-photo-pane"}
        toolbar={wb.items.length > 0 ? (
          <div className="seg filters v17-id-filters" role="group" aria-label="筛选照片">
            <button type="button" className={fileFilter === "all" ? "is-on" : ""} onClick={() => setFileFilter("all")}>全部 <b>{wb.items.length}</b></button>
            <button type="button" className={fileFilter === "preparing" ? "is-on" : ""} onClick={() => setFileFilter("preparing")}>准备中 <b>{preparingCount}</b></button>
            <button type="button" className={fileFilter === "ready" ? "is-on" : ""} onClick={() => setFileFilter("ready")}>已准备 <b>{readyCount}</b></button>
            <button type="button" className={fileFilter === "failed" ? "is-on" : ""} onClick={() => setFileFilter("failed")}>失败 <b className={failedCount > 0 ? "warn" : ""}>{failedCount}</b></button>
          </div>
        ) : undefined}
        footer={<>
          <button className="import" type="button" onClick={pick}><Icon name="i-plus" /><span>导入照片</span><span className="import-hint">也可拖入</span></button>
          <div className="v17-id-batch-actions">
            {selectedUids.length > 0 ? <button type="button" onClick={removeSelected}>移除所选 {selectedUids.length}</button> : null}
            <button type="button" className={clearArmed ? "is-armed" : ""} onClick={handleClear}>{clearArmed ? "确定清空？" : "清空本批"}</button>
          </div>
          {wb.lastUploadError ? <p className="v17-id-error">{wb.lastUploadError.message}</p> : null}
        </>}
      >
        <div className="filelist" role="list">
          {filteredItems.length === 0 ? (
            <div className="file-empty">
              <Icon name="i-idphoto" />
              <span>没有符合条件的照片</span>
              <button type="button" className="text-btn" onClick={() => setFileFilter("all")}>看全部</button>
            </div>
          ) : (
            filteredItems.map((item) => {
              const status = queueTone(item, ready(item), Boolean(itemErrors[item.uid]), Boolean(preparing[item.uid]))
              const isSelected = selectedUids.includes(item.uid)
              const thumbResult = ready(item) ? results[item.uid] : null
              const index = wb.items.findIndex((row) => row.uid === item.uid)
              return (
                <div className="file-row-wrap" key={item.uid}>
                <button
                  type="button"
                  className={`file-row${item.uid === wb.selectedUid ? " is-on" : ""}${isSelected ? " is-selected" : ""}${dropUid === item.uid ? " is-drop" : ""}${status.tone === "warn" ? " is-warn" : " is-done"}`}
                  onClick={(e) => {
                    if (didDragRef.current) return
                    pickRow(e, item.uid)
                  }}
                  draggable
                  onDragStart={(e) => {
                    didDragRef.current = true
                    e.dataTransfer.effectAllowed = "move"
                    e.dataTransfer.setData("text/plain", item.uid)
                    setDraggingUid(item.uid)
                  }}
                  onDragEnd={() => {
                    setDraggingUid(null)
                    setDropUid(null)
                    window.setTimeout(() => { didDragRef.current = false }, 0)
                  }}
                  onDragOver={(e) => {
                    if (!draggingUid || draggingUid === item.uid) return
                    e.preventDefault()
                    e.dataTransfer.dropEffect = "move"
                    setDropUid(item.uid)
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    const uid = e.dataTransfer.getData("text/plain") || draggingUid
                    if (uid && uid !== item.uid) {
                      const rect = e.currentTarget.getBoundingClientRect()
                      const after = e.clientY > rect.top + rect.height / 2
                      const index = wb.items.findIndex((row) => row.uid === item.uid)
                      const beforeUid = after ? wb.items[index + 1]?.uid ?? null : item.uid
                      wb.move(uid, beforeUid)
                    }
                    setDraggingUid(null)
                    setDropUid(null)
                  }}
                  aria-pressed={isSelected}
                  title={`${item.filename} · ${status.label}${itemErrors[item.uid] ? ` · ${itemErrors[item.uid]}` : ""}`}
                >
                  <span className="thumb">
                    {thumbResult && target ? (
                      <IdPhotoThumb
                        masterUrl={thumbResult.masterUrl}
                        base={thumbResult.base}
                        adjust={thumbResult.adjust}
                        size={target}
                        color={bgColor(BG_TOKEN[thumbResult.bg] ?? "white")}
                        beauty={thumbResult.beautyStrength}
                        fallbackUrl={item.previewUrl}
                      />
                    ) : item.previewUrl ? <img src={item.previewUrl} alt="" draggable={false} /> : <i className="thumb-lines" />}
                    {isSelected ? <i className="v17-id-pick"><Icon name="i-check" /></i> : null}
                    <em className="mono">{String(index + 1).padStart(2, "0")}</em>
                  </span>
                  <span className="file-info">
                    <b>{item.filename}</b>
                    <span className="file-meta">{humanBytes(item.bytes)}</span>
                    <span className={`file-status ${status.tone}`}><i />{status.label}</span>
                  </span>
                </button>
                <button type="button" className="v17-id-row-remove" aria-label={`移除 ${item.filename}`} title="移除这张" onClick={() => removeUids([item.uid])}>
                  <Icon name="i-close" />
                </button>
                </div>
              )
            })
          )}
        </div>
      </V17FilePane>

      {/* 中：照片/成品 */}
      <section className={`preview-pane v17-id-preview${drawerOpen ? " file-open" : ""}`}>
        <button className="file-toggle" type="button" aria-label="打开本批人像" aria-expanded={drawerOpen} onClick={() => setDrawerOpen((v) => !v)}>
          <Icon name="i-files" />
          <span className="file-badge">{wb.items.length}</span>
        </button>
        <aside className="file-drawer" aria-label="本批人像">
          <div className="drawer-head">
            <div><span>本批人像</span><b>{wb.items.length} 张</b></div>
            <button className="drawer-close" type="button" aria-label="关闭本批人像" onClick={() => setDrawerOpen(false)}><Icon name="i-close" /></button>
          </div>
          <div className="drawer-list">
            {wb.items.length === 0 ? (
              <div className="file-empty"><Icon name="i-idphoto" /><span>还没有人像照片</span></div>
            ) : wb.items.map((item, index) => {
              const status = queueTone(item, ready(item), Boolean(itemErrors[item.uid]), Boolean(preparing[item.uid]))
              return (
                <button key={item.uid} className={`drawer-row${item.uid === wb.selectedUid ? " is-on" : ""}`} type="button" title={`${item.filename} · ${status.label}${itemErrors[item.uid] ? ` · ${itemErrors[item.uid]}` : ""}`} onClick={(e) => pickRow(e, item.uid)}>
                  <span className="dnum mono">{String(index + 1).padStart(2, "0")}</span>
                  <span className="dthumb">{item.previewUrl ? <img src={item.previewUrl} alt="" /> : null}</span>
                  <span className="dname">{item.filename}</span>
                  <span className={`dstatus ${status.tone}`}><i className={`dot ${status.tone}`} />{status.label}</span>
                </button>
              )
            })}
          </div>
          <button className="drawer-import" type="button" onClick={pick}><Icon name="i-plus" /><span>导入照片</span></button>
        </aside>
        <div className="v17-id-topline">
          {resultList.length > 0 ? (
            <div className="seg mini v17-id-viewseg" role="group" aria-label="预览方式">
              <button type="button" className={sheetView === "single" ? "is-on" : ""} onClick={() => setSheetView("single")}>单张</button>
              <button type="button" className={sheetView === "sheet" ? "is-on" : ""} onClick={() => { setSheetView("sheet"); setAdjustOpen(false) }}>整张纸</button>
            </div>
          ) : <span className="v17-id-toplabel">预览</span>}
          <div className="v17-id-top-actions">
            {result && sheetView === "single" ? (
              <>
                <button
                  type="button"
                  className={`v17-id-icon-btn${adjustOpen ? " is-on" : ""}`}
                  aria-label="调整取景"
                  aria-expanded={adjustOpen}
                  title="调整取景（滚轮缩放、拖拽平移、Cmd/Ctrl+Z 撤销；空格+中键拖动可临时放大查看）"
                  onClick={() => setAdjustOpen((v) => !v)}
                >
                  <Icon name="i-sliders" />
                </button>
                <div className="seg mini" role="group" aria-label="原图或成品">
                  <button type="button" className={!showResult ? "is-on" : ""} onClick={() => { setShowResult(false); setAdjustOpen(false) }}>原图</button>
                  <button type="button" className={showResult ? "is-on" : ""} onClick={() => setShowResult(true)}>成品</button>
                </div>
              </>
            ) : null}
          </div>
        </div>
        <div className="v17-id-workspace">
        <div className="v17-id-stage">
          {sheetView === "sheet" && resultList.length ? (
            <div className="v17-id-sheet-stage">
              {sheetImages.length ? (
                <IdPhotoSheet images={sheetImages} spec={sheetSpec} slots={slots} cutMarks={cutMarks} />
              ) : (
                <p className="v17-preflight-idle">{sheetPreviewBusy ? "正在合成整张纸…" : "还没有可排版的成品"}</p>
              )}
            </div>
          ) : wb.selected?.previewUrl ? (
            <div
              ref={frameElementRef}
              className={`v17-id-frame${result && showResult ? " is-adjustable" : ""}${spaceHeld ? " is-inspect" : ""}`}
              role="group"
              tabIndex={result && showResult ? 0 : -1}
              aria-label="成品预览；方向键移动，Shift 细调，加减号缩放，0 恢复自动"
              style={{
                aspectRatio: previewAspect,
                "--frame-aspect": previewAspect,
                transform: viewZoom > 1 ? `scale(${viewZoom})` : undefined,
              } as CSSProperties}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onLostPointerCapture={endDrag}
              onPointerEnter={() => { frameHoverRef.current = true }}
              onPointerLeave={() => { frameHoverRef.current = false }}
              onAuxClick={(e) => { if (spaceHeld) e.preventDefault() }}
              onDoubleClick={() => { if (result) resetAdjust() }}
            >
              {showResult && result && frame ? (
                <IdPhotoCanvas
                  masterUrl={result.masterUrl}
                  frame={frame}
                  color={color}
                  beauty={activeBeauty}
                  dragging={dragging}
                />
              ) : (
                <img src={wb.selected.previewUrl} alt="选中的人像照片" />
              )}
              {showResult && guides ? (
                <>
                  {guides.top >= 0 && guides.top <= 1 ? (
                    <span className={`v17-id-guide-line is-top${snapGuides.top ? " is-snap" : ""}`} style={{ top: `${guides.top * 100}%` }} aria-hidden="true" />
                  ) : null}
                  {guides.chin >= 0 && guides.chin <= 1 ? (
                    <span className={`v17-id-guide-line is-chin${snapGuides.chin ? " is-snap" : ""}`} style={{ top: `${guides.chin * 100}%` }} aria-hidden="true" />
                  ) : null}
                  {guides.axis >= 0 && guides.axis <= 1 ? (
                    <span className={`v17-id-guide-line is-axis${snapGuides.axis ? " is-snap" : ""}`} style={{ left: `${guides.axis * 100}%` }} aria-hidden="true" />
                  ) : null}
                </>
              ) : null}
            </div>
          ) : (
            <div className="stage-empty v17-id-empty">
              <Icon name="i-idphoto" />
              <b>先导入一张人像照片</b>
              <span>原图只在本机；选好规格后自动抠像，再按该规格取景。</span>
              <button type="button" className="btn-secondary" onClick={pick}>导入照片</button>
            </div>
          )}
        </div>

          {adjustOpen && result && showResult && sheetView === "single" ? (
            <aside className="v17-id-float" aria-label="取景调整">
              <div className="v17-id-float-head">
                <b>取景</b>
                <button type="button" className="v17-id-icon-btn" aria-label="收起调整" onClick={() => setAdjustOpen(false)}>
                  <Icon name="i-close" />
                </button>
              </div>
              <div className="v17-id-float-row">
                <span>缩放</span>
                <input
                  type="range"
                  min={Math.round(ZOOM_MIN * 100)}
                  max={Math.round(ZOOM_MAX * 100)}
                  value={Math.round(adjust.zoom * 100)}
                  aria-label="缩放"
                  onPointerDown={startGesture}
                  onPointerUp={commitSoon}
                  onLostPointerCapture={commitSoon}
                  onKeyUp={commitSoon}
                  onBlur={commitSoon}
                  onChange={(e) => patchAdjust({ zoom: snapZoom(Number(e.target.value) / 100) })}
                />
                <b>{Math.round(adjust.zoom * 100)}%</b>
              </div>
              <div className="v17-id-float-row">
                <span>旋转</span>
                <input
                  type="range"
                  min={-ROTATE_LIMIT}
                  max={ROTATE_LIMIT}
                  value={Math.round(adjust.rotation)}
                  aria-label="旋转"
                  onPointerDown={startGesture}
                  onPointerUp={commitSoon}
                  onLostPointerCapture={commitSoon}
                  onKeyUp={commitSoon}
                  onBlur={commitSoon}
                  onChange={(e) => {
                    const value = Number(e.target.value)
                    patchAdjust({ rotation: Math.abs(value) <= 1 ? 0 : value })
                  }}
                />
                <b>{Math.round(adjust.rotation)}°</b>
              </div>
              {!isDefault ? (
                <button type="button" className="v17-id-float-reset" onClick={resetAdjust}>恢复自动</button>
              ) : null}
            </aside>
          ) : null}
        </div>

        {result && sheetView === "single" && showResult ? (
          <div className="v17-id-statusline">
            <span
              className={`v17-id-status-main ${verdict?.passes ? "ok" : verdict ? "warn" : ""}`}
              title={verdict && !verdict.passes ? verdict.issues.map((issue) => issue.text).join("；") : "头高与留白都在参考带内"}
            >
              <Icon name={verdict?.passes ? "i-check" : "i-info"} />
              <span>{metrics ? `头高 ${percent(metrics.head_ratio)} · 留白 ${percent(metrics.top_ratio)}` : "正在测量取景"}</span>
            </span>
            {verdict && !verdict.passes ? (
              <>
                <span className="v17-id-status-issue">{verdict.issues[0]?.text.split("：")[0] ?? "取景偏了"}</span>
                <button type="button" onClick={resetAdjust}>恢复自动</button>
              </>
            ) : null}
          </div>
        ) : null}
        {genError ? <p className="v17-id-error">{genError}</p> : null}
      </section>

      {/* 右：规格、出图计划、动作 */}
      <V17Inspector
        action={<>
          {wb.selected && selected ? (
            <>
              <button className="btn-confirm" type="button" onClick={() => void downloadPrint()} disabled={!result || exporting || batchBusy}>
                <Icon name="i-idphoto" />
                <span>{exporting ? "正在导出…" : "下载打印版"}</span>
                <Icon name="i-arrow" className="ic arrow" />
              </button>
              {fileRange ? (
                <button
                  className="v17-id-upload-action"
                  type="button"
                  onClick={() => void saveUploadVersion()}
                  disabled={!result || uploadBusy || batchBusy}
                  title={`报名系统要求 ${fileRangeName}；只压这一份下载，打印版不受影响`}
                >
                  {uploadBusy ? "压缩中…" : `报名版 ${fileRangeName}`}
                </button>
              ) : null}
              {uploadNote ? <p className={`v17-id-upload-note${uploadWarn ? " warn" : ""}`}>{uploadNote}</p> : null}
              {wb.items.length > 1 ? (
                <button className="btn-print-entry" type="button" onClick={() => void generateAll()} disabled={batchBusy || !plan?.targetPx}>
                  <Icon name="i-files" />
                  <span>{batchBusy ? `整批 ${batchDone}/${batchTotal}` : pendingPrepare > 0 ? `准备整批 ${pendingPrepare} 张` : "看整张纸"}</span>
                </button>
              ) : null}
              {selectedResults.length > 0 ? (
                <div className="v17-id-dock-actions">
                  <button type="button" onClick={() => void saveSheet()} disabled={sheetBusy || batchBusy}>{sheetBusy ? "合成中…" : "下载整张纸"}</button>
                  <button type="button" onClick={() => void printLayout()} disabled={sheetBusy || batchBusy}>打印整张纸</button>
                </div>
              ) : null}
              <button className="btn-print-entry" type="button" onClick={pick}><Icon name="i-plus" /><span>换一张照片</span></button>
            </>
          ) : (
            <button className="btn-confirm" type="button" onClick={pick}><Icon name="i-plus" /><span>导入照片</span><Icon name="i-arrow" className="ic arrow" /></button>
          )}
          <p className="action-note">
            {batchBusy ? `正在本机抠像 ${batchDone}/${batchTotal}，不会上传`
              : selectedPreparing ? "正在本机抠像、量头高，不会上传"
                : selectedError ? selectedError
                  : result ? "可拖动微调"
                    : !plan?.targetPx ? "这一档还定不出像素尺寸，先补尺寸再出图"
                      : wb.selected?.handleId ? "上传完成后自动准备" : "先导入一张正脸照"}
          </p>
        </>}
      >
        <header className="insp-head">
          <div className="insp-kicker">
            <span>{wb.selected ? `第 ${String(wb.items.findIndex((x) => x.uid === wb.selectedUid) + 1).padStart(2, "0")} 张` : "未选择照片"}</span>
            {selected ? <span className={`pill ${selected.origin === "unverified" ? "coral" : "soft"}`}>{originBadgeText(selected.origin)}</span> : null}
            {selected ? (
              <button type="button" className={`v17-fav-btn${picker.isFavorite(selected.spec.id) ? " is-on" : ""}`} aria-pressed={picker.isFavorite(selected.spec.id)} onClick={() => picker.toggleFavorite(selected.spec.id)}>
                <V17Star filled={picker.isFavorite(selected.spec.id)} /> {picker.isFavorite(selected.spec.id) ? "已收藏" : "收藏"}
              </button>
            ) : null}
          </div>
          <h2>{selected ? selected.spec.label : "选一条规格"}</h2>
          <p>{selected ? (plan?.basis ?? "这一档还没有能算出的出图计划。") : "先选用途，再导入人像；规格目录在「选择规格」里。"}</p>
        </header>

        <section className="ins-section">
          <div className="ins-label">出片前检查</div>
          <div className="v17-preflight">
            {!wb.selected ? (
              <p className="v17-preflight-idle">导入人像后自动抠像、量取景与清晰度。</p>
            ) : selectedPreparing || (wb.selected.handleId && !result && !selectedError) ? (
              <p className="v17-preflight-idle">正在抠像、量头高与清晰度…</p>
            ) : selectedError ? (
              <p className="v17-preflight-note warn">{selectedError}</p>
            ) : preflightData ? (
              <>
                <div className="v17-preflight-row" title={sourceNote ?? undefined}>
                  <Icon name="i-corners" />
                  <span>取景</span>
                  <b className={verdict?.passes ? "ok" : verdict ? "warn" : ""}>{framingRow}</b>
                </div>
                <div className="v17-preflight-row">
                  <Icon name="i-rescan" />
                  <span>清晰度</span>
                  <b className={preflightData.blur.passes ? "ok" : "warn"}>{preflightData.blur.passes ? "通过" : preflightData.blur.issues.map((issue) => issue.text).join("、") || "未通过"}</b>
                </div>
                {!preflightData.framing.known ? <p className="v17-preflight-note">{preflightData.framing.text}</p> : null}
                {!preflightData.blur.passes ? (
                  <p className="v17-preflight-note">清晰度不过只提示，不替客人决定；建议重拍或换一张。</p>
                ) : null}
              </>
            ) : null}
          </div>
        </section>

        <section className="ins-section">
          <div className="ins-label">规格</div>
          <div className="flat-list">
            <button className="flat-row" type="button" onClick={() => setSpecOpen(true)}>
              <span>尺寸</span><b>{selected ? selected.spec.label : "选择尺寸"}</b><Icon name="i-chev" />
            </button>
          </div>
        </section>

        {selected && constraint && plan ? (
          <section className="ins-section">
            <div className="ins-label">排版</div>
            <div className="flat-list">
              <div className="flat-row"><span>相纸</span><b>6 寸 · 4×6</b></div>
              <div className="flat-row v17-slot-row">
                <span>张数</span>
                <div className="seg mini v17-slot-seg" role="group" aria-label="每张相纸排几张">
                  {([1, 4, 8] as SheetSlots[]).map((n) => (
                    <button key={n} type="button" className={slots === n ? "is-on" : ""} disabled={n > maxSlots} onClick={() => setSlots(n)}>{n}</button>
                  ))}
                </div>
              </div>
              <button className="flat-row" type="button" onClick={() => setCutMarks((v) => !v)}>
                <span>裁切线</span><b>{cutMarks ? "开" : "关"}</b><Icon name="i-chev" />
              </button>
            </div>
            <p className="action-note">{selectedResults.length ? `已选 ${selectedResults.length} 张可排版；6 寸最多排 ${maxSlots} 张` : "导入后自动准备，再下载或打印整张纸。"}</p>
          </section>
        ) : null}

        {selected && constraint && plan ? (
          <>
            <section className="ins-section" title="预览实时生效；下载、排版与打印用同一档强度">
              <div className="ins-label">美颜</div>
              <div className="v17-beauty-presets">
                {BEAUTY_PRESETS.map((preset) => (
                  <button key={preset.id} type="button" className={!beautyMixed && activeBeautyPreset === preset.id ? "is-on" : ""} onClick={() => applyBeautyPreset(preset)}>{preset.label}</button>
                ))}
              </div>
              <div className="v17-beauty-strength">
                <span>强度</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(activeBeauty * 100)}
                  aria-label="美颜强度"
                  onChange={(e) => applyBeautyStrength(Number(e.target.value) / 100)}
                />
                <b>{beautyMixed ? "混合" : `${Math.round(activeBeauty * 100)}%`}</b>
              </div>
            </section>
          </>
        ) : null}

        {selected && constraint && plan ? (
          <>
            <div className="flat-list">
              <div className="flat-row"><span>像素</span><b>{plan.targetPx ? `${plan.targetPx.width}×${plan.targetPx.height}` : "需要补"}</b></div>
              <div className="flat-row"><span>点数</span><b>{constraint.dpi != null ? `${constraint.dpi} dpi` : plan.targetPx ? `${plan.dpi} dpi（按 300）` : "来源没标"}</b></div>
              {fileRangeName ? (
                <div className="flat-row" title="报名系统对上传文件的要求；打印版不压缩">
                  <span>报名文件</span><b>{fileRangeName}</b>
                </div>
              ) : null}
            </div>

            {constraint.bg && constraint.bg.length > 0 ? (
              <div className="v17-bg-pick">
                <span>底色{bgMixed ? <em className="v17-mixed">混合</em> : null}</span>
                {constraint.bg.map((choice) => (
                  <button key={choice} type="button" className={!bgMixed && activeBg === choice ? "is-on" : ""} onClick={() => applyBg(choice)}>{choice}</button>
                ))}
              </div>
            ) : null}

            {plan.checks.length > 0 ? (
              <section className="ins-section">
                <div className="ins-label">要跟客人确认</div>
                <div className="v17-plan-checks">{plan.checks.map((line) => <p key={line}><Icon name="i-info" /><span>{line}</span></p>)}</div>
              </section>
            ) : null}

            {selected.origin === "unverified" ? <p className="v17-plan-note">这一档是店内常见值，未在官方来源核到。按客人手里的回执或公告再核一遍数值。</p> : null}

            {wb.selected ? (
              <div className="v17-photo-actions">
                <button type="button" onClick={() => { if (wb.selected) void startPrepareRef.current(wb.selected) }} disabled={selectedPreparing || !wb.selected.handleId || !plan.targetPx}>重新准备</button>
                <button type="button" onClick={() => wb.retry(wb.selected!.uid)}>重试上传</button>
                <button type="button" onClick={() => wb.remove(wb.selected!.uid)}>移除照片</button>
              </div>
            ) : null}
          </>
        ) : null}
      </V17Inspector>
      </>
      )}

      <SpecDrawer open={specOpen} picker={picker} onClose={() => setSpecOpen(false)} />
    </V17Shell>
  )
}
