import { useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react"
import { zipSync } from "fflate"

import { humanBytes } from "@/lib/imagefix/contract"
import { useFileDrop } from "@/lib/file-drop"
import { takeStagedFiles } from "@/lib/pending-import"
import { originBadgeText } from "@/lib/idphoto/constraints"
import { type QueueItem } from "@/lib/workbench"
import { displayFailure, kernelClient, kernelStagedUrl } from "@/lib/kernel-client"
import { evaluateResult, HEAD_BAND, percent, TOP_BAND, type PreflightData } from "@/lib/idphoto/framing"
import {
  AUTO_HEAD,
  DEFAULT_ADJUST,
  ROTATE_RANGE,
  SAFE_INSET,
  ZOOM_MAX,
  ZOOM_MIN,
  canvasDataUrl,
  cropFrame,
  cropMetrics,
  downloadBlob,
  frameCoverage,
  guideGeometry,
  loadMaster,
  normalizeAngle,
  renderComposition,
  sameBg,
  snapRotationAngle,
  snapTranslation,
  zoomAdjustAtPoint,
  type PhotoAdjust,
  type PhotoBg,
  type PhotoResult,
} from "@/lib/idphoto/compose"
import { BEAUTY_PRESETS, compressToRange, stampJpegDpi } from "@/lib/idphoto/style"
import { useIdphotoWorkspaceContext } from "@/lib/idphoto/idphoto-workspace-context"
import { recordBatchNow } from "@/lib/recent-batches"
import {
  BG_GRADIENTS,
  BG_SOLIDS,
  composeSheetImages,
  type EditSnapshot,
  type InspFoldKey,
  type UpscaleData,
} from "@/lib/idphoto/use-idphoto-workspace"
import { Shell, Statusbar } from "@/ui/Shell"
import { BatchProgress, DrawerRow, FilePane, FileRow, Fold as InspFold, Inspector } from "@/ui/Panes"
import { useContextMenu } from "@/ui/ContextMenu"
import { SpecDrawer } from "@/ui/SpecDrawer"
import { IdPhotoSheet, downloadSheet, openPrintWindow, printSheet, type SheetSlots } from "@/ui/IdPhotoSheet"
import { IdPhotoCanvas } from "@/ui/IdPhotoCanvas"
import { IdPhotoThumb } from "@/ui/IdPhotoThumb"
import { UpscaleCompare } from "@/ui/UpscaleCompare"
import { PhotoMenu } from "@/ui/PhotoMenu"
import { Button } from "@/ui/Button"
import { Icon, Star } from "@/ui/sprite"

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
  if (item.status === "needs_review") return { tone: "warn", label: "需确认" }
  // 有句柄只代表上传完成；成品还没算出来之前不能叫“已就绪”。
  return { tone: "warn", label: item.handleId ? "待测算" : "待处理" }
}

/**
 * 这条错误是不是「没检测到人像」。内核返回 PERSON_NOT_FOUND，文案里带「没检测到人脸 /
 * 人像」。用来在画布里给「未检测到人像，请重新上传」的专门提示，而不是把所有处理失败
 * 都说成同一句。
 */
function isNoPersonError(message: string): boolean {
  return /PERSON_NOT_FOUND|没检测到人脸|未检测到人像|没有人脸|不是人像/.test(message)
}

export function IdPhotoPage() {
  const ws = useIdphotoWorkspaceContext()
  const {
    picker, wb,
    specOpen, setSpecOpen, drawerOpen, setDrawerOpen,
    results, setResults, preparing, setPreparing, itemErrors, setItemErrors,
    batchBusy, setBatchBusy, batchDone, setBatchDone, batchTotal, setBatchTotal,
    sheetView, setSheetView, slots, setSlots, cutMarks, setCutMarks,
    showResult, setShowResult, adjustOpen, setAdjustOpen,
    genError, setGenError, exporting, setExporting,
    upscaleBusy, setUpscaleBusy, upscaleError, setUpscaleError,
    upscaleOptions, setUpscaleModelId,
    upscaleView, setUpscaleView, confirmUpscale,
    uploadBusy, setUploadBusy, uploadNote, setUploadNote, uploadWarn, setUploadWarn,
    sheetImages, sheetBusy, setSheetBusy, sheetPreviewBusy,
    dragging, setDragging, spaceHeld, setSpaceHeld, viewZoom, setViewZoom,
    selectedUids, setSelectedUids, fileFilter, setFileFilter,
    clearArmed, setClearArmed, draggingUid, setDraggingUid, dropUid, setDropUid,
    snapGuides, setSnapGuides, guidesOn, setGuidesOn, foldOpen, setFoldOpen,
    customSolid, setCustomSolid, customGrad, setCustomGrad, customGradOpen, setCustomGradOpen,
    pendingEditsRef, undoRef, redoRef, gestureBeforeRef,
    resultsRef, startPrepareRef,
    selected, specIdRef, constraint, plan, target, specSize,
    result, ready, resultList, selectedResults, batchable,
    sheetSpec, maxSlots, activeBg, activeBeauty, activeBeautyPreset,
    upscaleOption, upscaleScale, bgMixed,
    isCustomSolid, isCustomGradient, activeBgLabel,
    beautyMixed, ratio, pendingFixCount,
    snapshotOf, pushHistory, buildSnapshot,
  } = ws

  const toggleFold = (key: InspFoldKey) => setFoldOpen((cur) => ({ ...cur, [key]: !cur[key] }))
  const contextMenu = useContextMenu()

  const inputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const replaceInputRef = useRef<HTMLInputElement>(null)
  const replaceTargetRef = useRef<string | null>(null)
  const [zipBusy, setZipBusy] = useState(false)
  const [zipDone, setZipDone] = useState(0)
  const [zipTotal, setZipTotal] = useState(0)
  // 手势/DOM refs 留在页面：指向真实 DOM，卸载即作废属正确行为（手势瞬态本就不该跨切换延续）。
  const snapActiveRef = useRef({ top: false, chin: false, axis: false, hmid: false, rotation: false })
  const dragRef = useRef<{ uid: string; x: number; y: number; dx: number; dy: number; zoom: number; rotation: number; baseFh: number; w: number; h: number } | null>(null)
  const rotateRef = useRef<{ uid: string; x: number; y: number; lastAngle: number; rotation: number } | null>(null)
  const frameHoverRef = useRef(false)
  const viewDragRef = useRef<{ y: number; zoom: number } | null>(null)
  const didDragRef = useRef(false)
  const frameElementRef = useRef<HTMLDivElement>(null)
  const wheelCommitRef = useRef<number | null>(null)
  const keyCommitRef = useRef<number | null>(null)
  // 滚轮：一帧只提交一次；pending 里存最新锚点/目标缩放，避免连续事件读到过期 state。
  const wheelRafRef = useRef<number | null>(null)
  const wheelPointRef = useRef<{ uid: string; px: number; py: number; zoom: number } | null>(null)
  const wheelTargetRef = useRef<{ uid: string; zoom: number } | null>(null)
  // 连续滚轮时 state 还没来得及渲染，用这份「上一帧算完的 adjust」接着算，避免锚点逐帧漂移。
  const wheelAdjustRef = useRef<{ uid: string; adjust: PhotoAdjust } | null>(null)
  const startGestureRef = useRef<() => void>(() => {})
  const targetRef = useRef(target)
  targetRef.current = target
  const frameUidRef = useRef<string | null>(null)
  frameUidRef.current = result?.uid ?? null
  const [rotDraft, setRotDraft] = useState<string | null>(null)

  // 自定义色同步（幂等；写提升态，重挂载时重跑一遍即可）
  useEffect(() => {
    if (activeBg.mode === "solid" && !BG_SOLIDS.some((s) => s.color.toLowerCase() === activeBg.color.toLowerCase())) {
      setCustomSolid(activeBg.color)
    }
  }, [activeBg])

  useEffect(() => {
    if (activeBg.mode === "gradient" && !BG_GRADIENTS.some((g) => g.from === activeBg.from && g.to === activeBg.to && activeBg.dir === "vertical")) {
      setCustomGrad({ from: activeBg.from, to: activeBg.to, dir: activeBg.dir })
      setCustomGradOpen(true)
    }
  }, [activeBg])

  const frame = result && target ? cropFrame(result.base, result.adjust, target, result.master) : null
  const metrics = result && frame ? cropMetrics(frame, result.master.source) : null
  const verdict = result && metrics ? evaluateResult(metrics, result.master.reference) : null
  // 标准比例带（钉在画布上、不随人物移动）：头顶留白带 + 下巴目标带。
  // 下巴带 = 头顶留白 + 头高，两段都取官方区间的边界，所以它是一个「目标区间」。
  const band = verdict?.band ?? { head: HEAD_BAND, top: TOP_BAND }
  const topBand: [number, number] = [band.top[0], band.top[1]]
  const chinBand: [number, number] = [band.top[0] + band.head[0], band.top[1] + band.head[1]]
  const headInBand = metrics
    ? metrics.head_ratio >= band.head[0] && metrics.head_ratio <= band.head[1]
    : null
  // 越界/清晰度只做提示，不参与裁剪：越界区域由画布先铺的底色补上。
  const coverage = frame && result
    ? frameCoverage(frame, result.master, specSize, plan?.dpi ?? 300)
    : null
  const adjustHint = coverage
    ? coverage.blank
      ? "画面里看不到人物，导出会是空白页；可继续调整或用「恢复自动构图」"
      : [
          coverage.frameOut ? "取景超出原图，越界部分已用当前底色填充" : null,
          coverage.effectiveDpi != null && coverage.effectiveDpi < 150
            ? `有效分辨率约 ${Math.round(coverage.effectiveDpi)} dpi，可能偏软`
            : null,
        ].filter(Boolean).join(" · ")
    : ""
  const statusHint = coverage?.blank
    ? "画面空白"
    : coverage?.frameOut
      ? "取景越界"
      : coverage?.effectiveDpi != null && coverage.effectiveDpi < 150
        ? "分辨率偏低"
        : null
  // 参考线跟当前帧的实际发顶/下巴走（投影到旋转后的画面里），不钉死固定画布比例；
  // 认不出头时只显示中线和安全边界。
  const guides = frame ? guideGeometry(frame, result?.master.source ?? null) : null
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

  const source = result?.master.source ?? null
  const sourceNote = result?.prepare.framing.known && result.prepare.framing.passes === false && source
    ? `源图头高 ${percent(source.head_ratio)}、留白 ${percent(source.top_ratio)}；母版已按目标自动取景。`
    : null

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
  const pickReplace = () => {
    if (!wb.selectedUid) return
    replaceTargetRef.current = wb.selectedUid
    replaceInputRef.current?.click()
  }
  const replaceSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const targetUid = replaceTargetRef.current
    const file = e.target.files?.[0]
    e.target.value = ""
    replaceTargetRef.current = null
    if (!targetUid || !file) return
    const created = wb.addFiles([file])
    if (!created.length) return
    wb.move(created[0].uid, targetUid)
    wb.remove(targetUid)
    wb.setSelectedUid(created[0].uid)
    setSelectedUids([created[0].uid])
  }

  const selectForMenu = (uid: string) => {
    wb.setSelectedUid(uid)
    if (!selectedUids.includes(uid)) setSelectedUids([uid])
  }

  const openPhotoMenu = (event: ReactMouseEvent<HTMLButtonElement>, item: QueueItem) => {
    selectForMenu(item.uid)
    const error = itemErrors[item.uid]
    contextMenu.open(event, item.filename, [
      {
        items: [
          { id: "open", label: "打开", icon: "i-image", onSelect: () => wb.setSelectedUid(item.uid) },
          { id: "replace", label: "替换照片", icon: "i-import", onSelect: () => {
            replaceTargetRef.current = item.uid
            replaceInputRef.current?.click()
          } },
          { id: "retry", label: error ? "重新读取" : "重新处理", icon: "i-rescan", disabled: !item.handleId && !error, onSelect: () => {
            if (error || !item.handleId) wb.retry(item.uid)
            else void startPrepareRef.current(item)
          } },
        ],
      },
      {
        items: [{
          id: "remove",
          label: "移除",
          icon: "i-trash",
          danger: true,
          confirmLabel: "确认移除",
          confirmNote: `移除 ${item.filename}`,
          onSelect: () => removeUids([item.uid]),
        }],
      },
    ])
  }

  const stepAdjustZoom = (factor: number) => {
    const uid = wb.selectedUid
    if (!uid || !result) return
    applyZoomAtPoint(uid, 0.5, 0.5, result.adjust.zoom * factor)
    startGesture()
    commitSoon()
  }

  const openFrameMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!result) return
    contextMenu.open(event, "取景画布", [
      {
        items: [
          { id: "zoom-in", label: "放大", icon: "i-plus", shortcut: "⌘ + 滚轮", onSelect: () => stepAdjustZoom(1.25) },
          { id: "zoom-out", label: "缩小", icon: "i-minus", shortcut: "⌘ + 滚轮", onSelect: () => stepAdjustZoom(1 / 1.25) },
          { id: "reset", label: "恢复自动构图", icon: "i-crop", shortcut: "0", disabled: isDefault, onSelect: resetAdjust },
          { id: "keep-original", label: "保持原构图", icon: "i-image", onSelect: keepOriginalFraming },
        ],
      },
      {
        items: [
          { id: "prepare", label: "重新处理", icon: "i-rescan", danger: true, confirmLabel: "确认重新处理", confirmNote: "会重新抠图并丢弃当前手动取景", disabled: !wb.selected || batchBusy, onSelect: () => {
            if (wb.selected) void startPrepareRef.current(wb.selected)
          } },
          { id: "download", label: "下载当前成片", icon: "i-export", disabled: exporting || batchBusy || !result, onSelect: () => void downloadPrint() },
        ],
      },
    ])
  }

  const importFilesRef = useRef<(files: FileList | File[]) => void>(() => {})
  importFilesRef.current = (files) => {
    if (!specIdRef.current) {
      picker.select(picker.recentEntries[0]?.spec.id ?? "standard-1in")
    }
    wb.addFiles(files)
  }
  const dragActive = useFileDrop((files) => importFilesRef.current(files))

  /** 首页拖入交接：与页面「选择照片」走同一条准备流程。 */
  const pendingTaken = useRef(false)
  useEffect(() => {
    if (pendingTaken.current) return
    const files = takeStagedFiles("idphoto")
    if (!files?.length) return
    pendingTaken.current = true
    importFilesRef.current(files)
  }, [])

  useEffect(() => {
    setShowResult(true)
    setGenError(null)
    setUploadNote(null)
    setUploadWarn(false)
    setDragging(false)
    setViewZoom(1)
  }, [wb.selectedUid])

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

  const patchAdjust = (patch: Partial<PhotoAdjust>) => {
    const uid = wb.selectedUid
    if (!uid) return
    // 非滚轮的调整会改写几何，丢掉滚轮连续计算的缓存，下一次滚轮从真实 state 起步。
    wheelAdjustRef.current = null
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

  // 直接读 resultsRef 里的实时 adjust：滚轮连续事件不会读到过期 state，
  // 旋转与安全落框也参与锚点换算（见 compose.zoomAdjustAtPoint）。
  const applyZoomAtPoint = (uid: string, px: number, py: number, nextZoom: number) => {
    const live = resultsRef.current[uid]
    const size = targetRef.current
    if (!live || !size) return
    const cached = wheelAdjustRef.current
    const adjust = cached?.uid === uid && wheelTargetRef.current?.uid === uid ? cached.adjust : live.adjust
    const next = zoomAdjustAtPoint(
      live.base,
      adjust,
      size,
      live.master,
      clamp(px, 0, 1),
      clamp(py, 0, 1),
      nextZoom,
      live.master.source?.head_px,
    )
    wheelAdjustRef.current = { uid, adjust: next }
    setResults((prev) => {
      const cur = prev[uid]
      if (!cur) return prev
      const a = cur.adjust
      if (Math.abs(a.zoom - next.zoom) < 1e-6 && Math.abs(a.dx - next.dx) < 1e-6 && Math.abs(a.dy - next.dy) < 1e-6) return prev
      return { ...prev, [uid]: { ...cur, adjust: next } }
    })
  }

  const resetAdjust = () => {
    const uid = wb.selectedUid
    if (!uid) return
    wheelAdjustRef.current = null
    wheelTargetRef.current = null
    const before = snapshotOf([uid])
    setResults((prev) => prev[uid] ? { ...prev, [uid]: { ...prev[uid], adjust: DEFAULT_ADJUST } } : prev)
    if (before[uid]) pushHistory(before, { [uid]: { ...before[uid], adjust: DEFAULT_ADJUST } })
  }

  const targetUids = () => selectedUids.length > 0 ? selectedUids : wb.items.map((item) => item.uid)
  const allSelected = wb.items.length > 0 && selectedUids.length === wb.items.length
  const toggleSelectAll = () => setSelectedUids(allSelected ? [] : wb.items.map((item) => item.uid))
  const selectedExportResults = selectedUids.length > 1
    ? selectedResults.filter((row) => selectedUids.includes(row.uid))
    : []
  const selectedMissing = Math.max(0, selectedUids.length - selectedExportResults.length)

  // 已经裁好的客片：跳过 66% 头高的自动构图，按原图比例把整张母版放进目标画幅。
  // 仍走同一条 cropFrame/render 路径，导出、缩略图、排版纸不会出现第二套取景。
  const keepOriginalFraming = () => {
    const uid = wb.selectedUid
    if (!uid || !result || !target) return
    wheelAdjustRef.current = null
    wheelTargetRef.current = null
    const aspect = target.width / Math.max(1, target.height)
    const master = result.master
    const fitH = Math.min(master.height, master.width / aspect)
    const zoom = clamp(result.base.fh / fitH, ZOOM_MIN, ZOOM_MAX)
    const dx = (master.width / 2 - result.base.cx) / result.base.fh
    const dy = (master.height / 2 - result.base.cy) / result.base.fh
    const next: PhotoAdjust = { zoom, dx, dy, rotation: 0 }
    const before = snapshotOf([uid])
    setResults((prev) => prev[uid] ? { ...prev, [uid]: { ...prev[uid], adjust: next } } : prev)
    if (before[uid]) pushHistory(before, { [uid]: { ...before[uid], adjust: next } })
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
  startGestureRef.current = startGesture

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

  const setBgOnTargets = (bg: PhotoBg) => {
    const uids = targetUids()
    patchSelectedResults((item) => sameBg(item.bg, bg) ? item : { ...item, bg })
    for (const uid of uids) {
      if (!resultsRef.current[uid]) pendingEditsRef.current[uid] = { ...pendingEditsRef.current[uid], bg }
    }
    setGenError(null)
    setUploadNote(null)
    setUploadWarn(false)
  }

  const applyBg = (bg: PhotoBg) => {
    const uids = targetUids()
    const before = snapshotOf(uids)
    setBgOnTargets(bg)
    const after: EditSnapshot = {}
    for (const uid of uids) {
      if (before[uid]) after[uid] = { ...before[uid], bg }
    }
    pushHistory(before, after)
  }

  // 调色板拖动会连续触发 input；只预览，失焦时合并成一条撤销记录。
  const bgColorBeforeRef = useRef<EditSnapshot | null>(null)
  const beginBgColor = () => {
    if (!bgColorBeforeRef.current) bgColorBeforeRef.current = snapshotOf(targetUids())
  }
  const previewBg = (bg: PhotoBg) => {
    beginBgColor()
    setBgOnTargets(bg)
  }
  const commitBgColor = () => {
    const before = bgColorBeforeRef.current
    if (!before) return
    bgColorBeforeRef.current = null
    pushHistory(before, snapshotOf(Object.keys(before)))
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
    const live = cropFrame(result.base, result.adjust, target, result.master)
    return renderComposition(master, live, target, result.bg, result.beautyStrength)
  }

  const upscaleSelected = async () => {
    if (!result || !target || upscaleBusy) return
    if (!upscaleOption) {
      setUpscaleError("还没有安装高清重绘模型；已打开模型库，装好后回来再点。")
      window.dispatchEvent(new Event("ant:open-models"))
      return
    }
    setUpscaleBusy(true)
    setUpscaleError(null)
    try {
      const model = upscaleOption
      // 重绘输入是抠像母版（透明 PNG），不是带背景的成品；输出也保留 alpha。
      const out = await kernelClient.invoke<UpscaleData>("toolbox.idphoto.upscale@1", {
        image: result.prepare.image.id,
        model: model.id,
        outscale: model.scale,
      })
      if (!out.ok) throw new Error(displayFailure(out.error))
      setUpscaleView({
        url: kernelStagedUrl(out.data.image.id),
        width: out.data.width,
        height: out.data.height,
        model: out.data.model?.name ?? model.name,
        ms: out.data.timings?.inference_ms,
        beforeUrl: result.masterUrl,
        beforeWidth: result.master.width,
        beforeHeight: result.master.height,
        sourceUid: result.uid,
        afterId: out.data.image.id,
        scale: out.data.outscale,
        bytes: out.data.image.bytes,
        previewUrl: out.data.image.previewUrl,
      })
    } catch (e) {
      setUpscaleError(e instanceof Error ? e.message : String(e))
    } finally {
      setUpscaleBusy(false)
    }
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

  const exportSelectedZip = async () => {
    if (zipBusy || !target || selectedExportResults.length < 2 || selectedMissing > 0) return
    setZipBusy(true)
    setZipDone(0)
    setZipTotal(selectedExportResults.length)
    setGenError(null)
    try {
      const entries: Record<string, Uint8Array> = {}
      const usedNames = new Set<string>()
      let done = 0
      for (const row of selectedExportResults) {
        const master = await loadMaster(row.masterUrl)
        const frame = cropFrame(row.base, row.adjust, target, row.master)
        const canvas = renderComposition(master, frame, target, row.bg, row.beautyStrength)
        const blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob((next) => next ? resolve(next) : reject(new Error("浏览器没能编码这张图")), "image/jpeg", 0.98)
        })
        const stamped = await stampJpegDpi(blob, plan?.dpi ?? 300)
        const item = wb.items.find((rowItem) => rowItem.uid === row.uid)
        const stem = (item?.filename ?? `照片-${done + 1}`).replace(/\.[^.]+$/, "")
        const suffix = selected?.spec.label ?? "证件照"
        let name = `${stem}-${suffix}.jpg`
        let copy = 2
        while (usedNames.has(name)) name = `${stem}-${suffix}-${copy++}.jpg`
        usedNames.add(name)
        entries[name] = new Uint8Array(await stamped.arrayBuffer())
        done += 1
        setZipDone(done)
        await new Promise((resolve) => window.setTimeout(resolve, 0))
      }
      const packed = zipSync(entries)
      downloadBlob(new Blob([packed], { type: "application/zip" }), `证件照-批量-${new Date().toISOString().slice(0, 10)}.zip`)
    } catch (e) {
      setGenError(e instanceof Error ? e.message : String(e))
    } finally {
      setZipBusy(false)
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
    wheelAdjustRef.current = null
    startGesture()
    snapActiveRef.current = { top: false, chin: false, axis: false, hmid: false, rotation: false }
    setSnapGuides({ top: false, chin: false, axis: false, hmid: false, rotation: false })
    el.setPointerCapture(e.pointerId)
    dragRef.current = {
      uid: result.uid,
      x: e.clientX,
      y: e.clientY,
      dx: result.adjust.dx,
      dy: result.adjust.dy,
      zoom: result.adjust.zoom,
      rotation: result.adjust.rotation,
      baseFh: result.base.fh,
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
    if (!drag || !result || !target) return
    // 屏幕位移 → 取景框局部坐标（旋转后仍沿画面方向跟手）→ 母版坐标 → 归一化到 base.fh。
    const step = (drag.baseFh / clamp(drag.zoom, ZOOM_MIN, ZOOM_MAX)) / Math.max(1, drag.h)
    const localX = -(e.clientX - drag.x) * step
    const localY = -(e.clientY - drag.y) * step
    const rad = (drag.rotation * Math.PI) / 180
    const shiftX = localX * Math.cos(rad) - localY * Math.sin(rad)
    const shiftY = localX * Math.sin(rad) + localY * Math.cos(rad)
    const rawDx = drag.dx + shiftX / drag.baseFh
    const rawDy = drag.dy + shiftY / drag.baseFh
    const rect = e.currentTarget.getBoundingClientRect()
    const current = snapActiveRef.current
    const snapped = snapTranslation(
      result.base,
      result.adjust,
      result.master.source,
      target,
      { width: rect.width, height: rect.height },
      rawDx,
      rawDy,
      !e.altKey,
      current.top || current.chin || current.axis || current.hmid,
    )
    const guides = { top: snapped.top, chin: snapped.chin, axis: snapped.axis, hmid: snapped.hmid, rotation: false }
    snapActiveRef.current = guides
    setSnapGuides(guides)
    const dx = snapped.dx
    const dy = snapped.dy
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
    snapActiveRef.current = { top: false, chin: false, axis: false, hmid: false, rotation: false }
    setSnapGuides({ top: false, chin: false, axis: false, hmid: false, rotation: false })
    commitSoon()
  }

  // 旋转手柄：绕画幅中心拖，按相对角度增量更新，不会一点就跳。
  const onRotateDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!result || !showResult || spaceHeld) return
    e.preventDefault()
    e.stopPropagation()
    const frameEl = frameElementRef.current
    if (!frameEl) return
    const rect = frameEl.getBoundingClientRect()
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    wheelAdjustRef.current = null
    startGesture()
    rotateRef.current = {
      uid: result.uid,
      x: cx,
      y: cy,
      lastAngle: (Math.atan2(e.clientX - cx, cy - e.clientY) * 180) / Math.PI,
      rotation: result.adjust.rotation,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragging(true)
  }

  const onRotateMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const rotate = rotateRef.current
    if (!rotate) return
    e.stopPropagation()
    const angle = (Math.atan2(e.clientX - rotate.x, rotate.y - e.clientY) * 180) / Math.PI
    let delta = angle - rotate.lastAngle
    if (delta > 180) delta -= 360
    else if (delta < -180) delta += 360
    rotate.lastAngle = angle
    // 手柄可以一直转下去：角度只归一化到一圈内，不做 ±90° 钳制。
    const raw = normalizeAngle(rotate.rotation + delta)
    rotate.rotation = raw
    const snapped = snapRotationAngle(raw, !e.altKey)
    setSnapGuides({ top: false, chin: false, axis: false, hmid: false, rotation: snapped.snapped })
    setResults((prev) => {
      const r = prev[rotate.uid]
      if (!r || r.adjust.rotation === snapped.value) return prev
      return { ...prev, [rotate.uid]: { ...r, adjust: { ...r.adjust, rotation: snapped.value } } }
    })
  }

  const endRotate = () => {
    if (!rotateRef.current) return
    rotateRef.current = null
    setDragging(false)
    snapActiveRef.current = { top: false, chin: false, axis: false, hmid: false, rotation: false }
    setSnapGuides({ top: false, chin: false, axis: false, hmid: false, rotation: false })
    commitSoon()
  }

  const selectedPreparing = Boolean(wb.selectedUid && preparing[wb.selectedUid])
  const selectedError = wb.selectedUid ? itemErrors[wb.selectedUid] : undefined
  const actionNote = batchBusy
    ? `正在本机测算 ${batchDone}/${batchTotal}`
    : selectedPreparing
      ? "正在本机测算头高"
      : selectedError
        ? selectedError
        : !plan?.targetPx
          ? "这一档还定不出像素尺寸，先补尺寸再出图"
          : null

  const unfinishedCount = wb.items.filter((item) => !ready(item)
    && !itemErrors[item.uid]
    && item.status !== "failed").length
  const readyCount = wb.items.filter((item) => ready(item)).length
  const failedCount = wb.items.filter((item) => Boolean(itemErrors[item.uid]) || item.status === "failed").length
  const activePrepareCount = wb.items.filter((item) => Boolean(preparing[item.uid])).length
  const uploadingCount = wb.items.filter((item) => item.status === "processing"
    || (!item.handleId && !ready(item) && !itemErrors[item.uid] && item.status !== "failed")).length
  const preparedDone = readyCount + failedCount
  const prepareLabel = activePrepareCount > 0 || uploadingCount === 0 ? "测算中" : "读取中"
  const pendingPrepare = batchable.filter((item) => !ready(item)).length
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
    // 先记后清：清空前快照 = 可找回的旧批（方案 B2 触发点 B）。
    recordBatchNow("idphoto", buildSnapshot())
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
      const uid = frameUidRef.current
      if (!uid) return
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const px = (e.clientX - rect.left) / Math.max(1, rect.width)
      const py = (e.clientY - rect.top) / Math.max(1, rect.height)
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * rect.height : e.deltaY
      // 触控板捏合在浏览器里走 ctrl+wheel，步长比滚轮大一档。
      const factor = Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0015))
      const live = resultsRef.current[uid]?.adjust.zoom ?? 1
      const base = wheelTargetRef.current?.uid === uid ? wheelTargetRef.current.zoom : live
      const next = clamp(base * factor, ZOOM_MIN, ZOOM_MAX)
      wheelTargetRef.current = { uid, zoom: next }
      wheelPointRef.current = { uid, px, py, zoom: next }
      startGestureRef.current()
      // 一帧只算一次几何，Windows 集显上不会因为每个 wheel 事件都重绘而卡顿。
      if (wheelRafRef.current == null) {
        wheelRafRef.current = window.requestAnimationFrame(() => {
          wheelRafRef.current = null
          const point = wheelPointRef.current
          wheelPointRef.current = null
          if (point) applyZoomAtPoint(point.uid, point.px, point.py, point.zoom)
        })
      }
      if (wheelCommitRef.current) window.clearTimeout(wheelCommitRef.current)
      wheelCommitRef.current = window.setTimeout(() => {
        wheelCommitRef.current = null
        wheelTargetRef.current = null
        wheelAdjustRef.current = null
        commitGesture()
      }, 350)
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => {
      el.removeEventListener("wheel", onWheel)
      if (wheelRafRef.current != null) {
        window.cancelAnimationFrame(wheelRafRef.current)
        wheelRafRef.current = null
      }
      wheelPointRef.current = null
      wheelTargetRef.current = null
      wheelAdjustRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result?.uid, showResult, sheetView, target?.width, target?.height])

  useEffect(() => {
    const el = frameElementRef.current
    if (!el || !result || !showResult || sheetView === "sheet") return
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.activeElement !== el) return
      const uid = frameUidRef.current
      const live = uid ? resultsRef.current[uid] : null
      if (!uid || !live) return
      const step = (e.shiftKey ? 0.0025 : 0.01) / live.adjust.zoom
      if (e.key === "0") {
        e.preventDefault()
        resetAdjust()
        return
      }
      let handled = true
      if (e.key === "ArrowLeft") patchAdjust({ dx: live.adjust.dx + step })
      else if (e.key === "ArrowRight") patchAdjust({ dx: live.adjust.dx - step })
      else if (e.key === "ArrowUp") patchAdjust({ dy: live.adjust.dy + step })
      else if (e.key === "ArrowDown") patchAdjust({ dy: live.adjust.dy - step })
      else if (e.key === "+" || e.key === "=") applyZoomAtPoint(uid, 0.5, 0.5, live.adjust.zoom * 1.05)
      else if (e.key === "-" || e.key === "_") applyZoomAtPoint(uid, 0.5, 0.5, live.adjust.zoom / 1.05)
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
  }, [result?.uid, showResult, sheetView, target?.width, target?.height])

  // 换照片时清掉角度草稿与吸附高亮，避免上一张的临时状态串到下一张。
  useEffect(() => {
    setRotDraft(null)
    wheelAdjustRef.current = null
    wheelTargetRef.current = null
    snapActiveRef.current = { top: false, chin: false, axis: false, hmid: false, rotation: false }
    setSnapGuides({ top: false, chin: false, axis: false, hmid: false, rotation: false })
  }, [result?.uid, setSnapGuides])

  return (
    <Shell
      variant="idphoto"
      eyebrow="证件照 · 换底 / 排版"
      title="证件照"
      idle={wb.items.length === 0}
      badge={selected ? <span className="pill soft">{selected.spec.label}</span> : null}
      status={
        <Statusbar
          left={batchBusy
            ? <><span className="st-count"><b>{batchDone}</b> / {batchTotal} 准备中</span><span className="st-review">整批测算</span></>
            : <><span className="st-count"><b>{wb.items.length}</b> 张照片</span>{selectedUids.length > 1
              ? <span className="st-selected">已选 {selectedUids.length} 张</span>
              : pendingFixCount > 0
                ? <span className="st-review">{pendingFixCount} 张超出参考带</span>
                : resultList.length
                  ? <span className="st-ready"><b>{resultList.length}</b> 张已准备</span>
                  : selected
                    ? <span className="st-selected">已选规格</span>
                    : <span className="st-idle">未选规格</span>}</>}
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
      <input
        ref={replaceInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        hidden
        onChange={replaceSelected}
      />
      {dragActive ? (
        <div className="ab-drop-overlay" aria-hidden="true">
          <div className="ab-drop-card"><Icon name="i-plus" /><b>松手导入照片</b></div>
        </div>
      ) : null}

      {wb.items.length === 0 ? (
        <section className="ab-idle-landing">
          <div className="ab-idle-card">
            <span className="ab-idle-icon"><Icon name="i-idphoto" /></span>
            <h2>拖入照片或文件夹</h2>
            <p>导入后自动抠像、取景并按规格出片。</p>
            <div className="ab-idle-actions">
              <button className="btn-confirm" type="button" onClick={pick}>
                <Icon name="i-plus" /><span>选择照片</span>
              </button>
              <button className="ab-idle-folder" type="button" onClick={pickFolder}>
                <Icon name="i-files" /><span>选择文件夹</span>
              </button>
            </div>
            <div className="ab-idle-spec">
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
              <button type="button" className="ab-idle-spec-more" aria-label="更换规格" title="更换规格" onClick={() => setSpecOpen(true)}>
                <Icon name="i-chev" />
              </button>
            </div>
          </div>
        </section>
      ) : (
      <>
      {/* 左：本批人像，和试卷页同一位置、同一列表语言 */}
      <FilePane
        label="本批人像"
        title="证件照"
        count={`${wb.items.length} 张`}
        className={"idphoto-photo-pane"}
        progress={unfinishedCount > 0 ? <BatchProgress label={prepareLabel} done={preparedDone} total={wb.items.length} /> : undefined}
        toolbar={wb.items.length > 0 ? (
          <div className="seg filters ab-id-filters" role="group" aria-label="筛选照片">
            <button type="button" className={fileFilter === "all" ? "is-on" : ""} onClick={() => setFileFilter("all")}>全部 <b>{wb.items.length}</b></button>
            <button type="button" className={fileFilter === "preparing" ? "is-on" : ""} onClick={() => setFileFilter("preparing")}>未完成 <b>{unfinishedCount}</b></button>
            <button type="button" className={fileFilter === "ready" ? "is-on" : ""} onClick={() => setFileFilter("ready")}>已准备 <b>{readyCount}</b></button>
            <button type="button" className={fileFilter === "failed" ? "is-on" : ""} onClick={() => setFileFilter("failed")}>失败 <b className={failedCount > 0 ? "warn" : ""}>{failedCount}</b></button>
          </div>
        ) : undefined}
        footer={<>
          <button className="import" type="button" onClick={pick}><Icon name="i-plus" /><span>导入照片</span></button>
          {selectedUids.length > 1 ? (
            <Button className="ab-batch-export" variant="secondary" full onClick={() => void exportSelectedZip()} disabled={zipBusy || selectedMissing > 0 || !target}>
              {zipBusy
                ? `正在导出 ${zipDone}/${zipTotal}`
                : selectedMissing > 0
                  ? `还有 ${selectedMissing} 张未准备`
                  : `导出所选 ${selectedUids.length} 张`}
            </Button>
          ) : null}
          <div className="ab-id-batch-actions">
            {wb.items.length > 1 ? <Button variant="ghost" size="sm" onClick={toggleSelectAll}>{allSelected ? "取消全选" : "全选"}</Button> : null}
            {selectedUids.length > 0 ? <Button variant="ghost" size="sm" onClick={removeSelected}>移除所选 {selectedUids.length}</Button> : null}
            <Button variant="ghost" size="sm" className={clearArmed ? "is-armed" : ""} onClick={handleClear}>{clearArmed ? "确定清空？" : "清空本批"}</Button>
          </div>
          {wb.lastUploadError ? <p className="ab-id-error">{wb.lastUploadError.message}</p> : null}
        </>}
      >
        <div className="filelist">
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
              const blurry = Boolean(thumbResult?.prepare.blur && !thumbResult.prepare.blur.passes)
              const index = wb.items.findIndex((row) => row.uid === item.uid)
              return (
                <FileRow
                  key={item.uid}
                  selected={item.uid === wb.selectedUid}
                  selectedMark={isSelected}
                  tone={status.tone}
                  title={`${item.filename} · ${status.label}${blurry ? " · 清晰度未过" : ""}${itemErrors[item.uid] ? ` · ${itemErrors[item.uid]}` : ""}`}
                  onSelect={(e) => {
                    if (didDragRef.current) return
                    pickRow(e, item.uid)
                  }}
                  onContextMenu={(e) => openPhotoMenu(e, item)}
                  thumbnail={(
                    <span className={`thumb${thumbResult ? " has-result" : ""}`}>
                      {thumbResult && target ? (
                        <IdPhotoThumb
                          masterUrl={thumbResult.masterUrl}
                          base={thumbResult.base}
                          adjust={thumbResult.adjust}
                          size={target}
                          bg={thumbResult.bg}
                          beauty={thumbResult.beautyStrength}
                          fallbackUrl={item.previewUrl}
                        />
                      ) : item.previewUrl ? <img src={item.previewUrl} alt="" draggable={false} /> : <i className="thumb-lines" />}
                      {preparing[item.uid] ? <span className="scan-sweep" aria-hidden="true" /> : null}
                      {thumbResult ? <i className="thumb-settle" aria-hidden="true" /> : null}
                      {isSelected ? <i className="ab-id-pick"><Icon name="i-check" /></i> : null}
                      {blurry ? <span className="ab-id-blur-badge" title="清晰度未过">模糊</span> : null}
                      <em className="mono">{String(index + 1).padStart(2, "0")}</em>
                    </span>
                  )}
                  name={item.filename}
                  meta={humanBytes(item.bytes)}
                  statusLabel={status.label}
                  extra={blurry ? <span className="file-tag is-blur" title="清晰度未过参考线，建议重拍或换一张">模糊</span> : null}
                  onRemove={() => removeUids([item.uid])}
                  removeLabel={`移除 ${item.filename}`}
                  ariaPressed={isSelected}
                  className={dropUid === item.uid ? "is-drop" : ""}
                  dragProps={{
                    draggable: true,
                    onDragStart: (e) => {
                      didDragRef.current = true
                      e.dataTransfer.effectAllowed = "move"
                      e.dataTransfer.setData("text/plain", item.uid)
                      setDraggingUid(item.uid)
                    },
                    onDragEnd: () => {
                      setDraggingUid(null)
                      setDropUid(null)
                      window.setTimeout(() => { didDragRef.current = false }, 0)
                    },
                    onDragOver: (e) => {
                      if (!draggingUid || draggingUid === item.uid) return
                      e.preventDefault()
                      e.dataTransfer.dropEffect = "move"
                      setDropUid(item.uid)
                    },
                    onDrop: (e) => {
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
                    },
                  }}
                />
              )
            })
          )}
        </div>
      </FilePane>

      {/* 中：照片/成品 */}
      <section className={`preview-pane ab-id-preview${drawerOpen ? " file-open" : ""}`}>
        <aside className="file-drawer" aria-label="本批人像">
          <div className="drawer-head">
            <div><span>本批人像</span><b>{wb.items.length} 张</b></div>
            <button className="drawer-close" type="button" aria-label="关闭本批人像" onClick={() => setDrawerOpen(false)}><Icon name="i-close" /></button>
          </div>
          {unfinishedCount > 0 ? <BatchProgress label={prepareLabel} done={preparedDone} total={wb.items.length} /> : null}
          <div className="drawer-list">
            {wb.items.length === 0 ? (
              <div className="file-empty"><Icon name="i-idphoto" /><span>还没有人像照片</span></div>
            ) : wb.items.map((item, index) => {
              const status = queueTone(item, ready(item), Boolean(itemErrors[item.uid]), Boolean(preparing[item.uid]))
              const rowResult = ready(item) ? results[item.uid] : null
              const blurry = Boolean(rowResult?.prepare.blur && !rowResult.prepare.blur.passes)
              return (
                <DrawerRow
                  key={item.uid}
                  selected={item.uid === wb.selectedUid}
                  title={`${item.filename} · ${status.label}${blurry ? " · 清晰度未过" : ""}${itemErrors[item.uid] ? ` · ${itemErrors[item.uid]}` : ""}`}
                  onSelect={(e) => pickRow(e, item.uid)}
                  onContextMenu={(e) => openPhotoMenu(e, item)}
                  index={index}
                  thumbnail={(
                    <span className={`dthumb${rowResult ? " has-result" : ""}`}>
                      {rowResult && target ? (
                        <IdPhotoThumb
                          masterUrl={rowResult.masterUrl}
                          base={rowResult.base}
                          adjust={rowResult.adjust}
                          size={target}
                          bg={rowResult.bg}
                          beauty={rowResult.beautyStrength}
                          fallbackUrl={item.previewUrl}
                        />
                      ) : item.previewUrl ? <img src={item.previewUrl} alt="" /> : null}
                    </span>
                  )}
                  name={item.filename}
                  statusLabel={status.label}
                  tone={status.tone}
                  onRemove={() => removeUids([item.uid])}
                  removeLabel={`移除 ${item.filename}`}
                />
              )
            })}
          </div>
          {wb.items.length > 1 ? (
            <div className="drawer-batch">
              <Button variant="secondary" size="sm" onClick={toggleSelectAll}>{allSelected ? "取消全选" : "全选"}</Button>
              {selectedUids.length > 1 ? (
                <Button variant="primary" size="sm" className="is-primary" onClick={() => void exportSelectedZip()} disabled={zipBusy || selectedMissing > 0 || !target}>
                  {zipBusy
                    ? `导出 ${zipDone}/${zipTotal}`
                    : selectedMissing > 0
                      ? `还有 ${selectedMissing} 张未准备`
                      : `导出所选 ${selectedUids.length} 张`}
                </Button>
              ) : null}
            </div>
          ) : null}
          <button className="drawer-import" type="button" onClick={pick}><Icon name="i-plus" /><span>导入照片</span></button>
        </aside>
        <div className="ab-id-topline">
          <div className="ab-id-topline-left">
            <button className="file-toggle" type="button" aria-label="打开本批人像" aria-expanded={drawerOpen} title="本批照片" onClick={() => setDrawerOpen((v) => !v)}>
              <Icon name="i-files" />
              <span className="file-toggle-label">本批</span>
              <span className="file-badge">{wb.items.length}</span>
            </button>
            {resultList.length > 0 ? (
              <div className="seg mini ab-id-viewseg" role="group" aria-label="预览方式">
                <button type="button" className={sheetView === "single" ? "is-on" : ""} onClick={() => setSheetView("single")}>单张</button>
                <button type="button" className={sheetView === "sheet" ? "is-on" : ""} onClick={() => { setSheetView("sheet"); setAdjustOpen(false) }}>排版纸</button>
              </div>
            ) : <span className="ab-id-toplabel">预览</span>}
          </div>
          <div className="ab-id-top-actions">
            {result && sheetView === "single" ? (
              <>
                <button
                  type="button"
                  className={`ab-id-icon-btn${adjustOpen ? " is-on" : ""}`}
                  aria-label="调整取景"
                  aria-expanded={adjustOpen}
                  title="调整取景"
                  onClick={() => {
                    if (!showResult) {
                      setShowResult(true)
                      setAdjustOpen(true)
                      return
                    }
                    setAdjustOpen((v) => !v)
                  }}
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
        <div className="ab-id-workspace">
        <div className="ab-id-stage">
          {sheetView === "sheet" && resultList.length ? (
            <div className="ab-id-sheet-stage">
              {sheetImages.length ? (
                <IdPhotoSheet images={sheetImages} spec={sheetSpec} slots={slots} cutMarks={cutMarks} />
              ) : (
                <p className="ab-preflight-idle">{sheetPreviewBusy ? "正在合成排版纸…" : "还没有可排版的成品"}</p>
              )}
            </div>
          ) : selectedError ? (
            // 抠像/处理失败（最常见：没检测到人像）→ 画布里直接给明确提示 + 重新上传，
            // 不把原始图当成成品展示（那会让人以为已经处理过了）。
            <div className="stage-empty ab-id-empty ab-id-error" role="alert">
              <Icon name="i-idphoto" />
              <b>{isNoPersonError(selectedError) ? "未检测到人像，请重新上传" : "这张照片无法处理"}</b>
              <span>{isNoPersonError(selectedError)
                ? "证件照需要一张清晰的正脸人像照片。请换一张本人正面照，或重新拍一张再上传。"
                : selectedError}</span>
              <button type="button" className="btn-secondary" onClick={pick}>重新上传</button>
            </div>
          ) : wb.selected?.previewUrl ? (
            <div
              ref={frameElementRef}
              className={`ab-id-frame${result && showResult ? " is-adjustable" : ""}${spaceHeld ? " is-inspect" : ""}`}
              role="group"
              tabIndex={result && showResult ? 0 : -1}
              aria-label="成品预览；滚轮缩放，拖拽移动，拖上方圆点旋转，方向键移动，Shift 细调，加减号缩放，0 恢复自动构图"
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
              onContextMenu={openFrameMenu}
              onDoubleClick={() => { if (result) resetAdjust() }}
            >
              {showResult && result && frame ? (
                <IdPhotoCanvas
                  masterUrl={result.masterUrl}
                  frame={frame}
                  bg={activeBg}
                  beauty={activeBeauty}
                  dragging={dragging}
                />
              ) : (
                <img src={wb.selected.previewUrl} alt="选中的人像照片" />
              )}
              {showResult && result && !spaceHeld ? (
                <button
                  type="button"
                  className="ab-id-rotate-handle"
                  aria-label="拖动旋转人物"
                  title="拖动自由旋转；接近 0°/±90°/180° 自动吸附，按住 Alt 临时关闭吸附"
                  onPointerDown={onRotateDown}
                  onPointerMove={onRotateMove}
                  onPointerUp={endRotate}
                  onPointerCancel={endRotate}
                  onLostPointerCapture={endRotate}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <Icon name="i-rotate" />
                </button>
              ) : null}
              {showResult && guidesOn ? (
                <>
                  {/* ① 固定目标带：标准证件照比例，钉在画布上、不随人物移动 */}
                  <span
                    className="ab-id-band is-top"
                    style={{ top: `${topBand[0] * 100}%`, height: `${(topBand[1] - topBand[0]) * 100}%` }}
                    aria-hidden="true"
                  />
                  <span
                    className="ab-id-band is-chin"
                    style={{ top: `${chinBand[0] * 100}%`, height: `${(chinBand[1] - chinBand[0]) * 100}%` }}
                    aria-hidden="true"
                  />
                  <span className="ab-id-band-label is-top" style={{ top: `${((topBand[0] + topBand[1]) / 2) * 100}%` }}>
                    头顶留白 {percent(topBand[0])}–{percent(topBand[1])}
                  </span>
                  <span className="ab-id-band-label is-chin" style={{ top: `${((chinBand[0] + chinBand[1]) / 2) * 100}%` }}>
                    下巴 {percent(chinBand[0])}–{percent(chinBand[1])}
                  </span>

                  {/* ② 中线与安全框（固定） */}
                  <span className={`ab-id-guide-line is-axis${snapGuides.axis ? " is-snap" : ""}`} style={{ left: "50%" }} aria-hidden="true" />
                  <span className={`ab-id-guide-line is-hmid${snapGuides.hmid ? " is-snap" : ""}`} style={{ top: "50%" }} aria-hidden="true" />
                  <span className="ab-id-safe-frame" style={{ inset: `${SAFE_INSET * 100}%` }} aria-hidden="true" />

                  {/* ③ 人物实际位置（跟随）：线 + 百分比数值 */}
                  {guides && guides.crown.y >= -0.02 && guides.crown.y <= 1.02 ? (
                    <>
                      <span
                        className={`ab-id-guide-line is-top${snapGuides.top ? " is-snap" : ""}`}
                        style={{
                          top: `${guides.crown.y * 100}%`,
                          transform: `rotate(${adjust.rotation}deg)`,
                          transformOrigin: `${guides.crown.x * 100}% 50%`,
                        }}
                        aria-hidden="true"
                      />
                      <span className="ab-id-guide-val is-top" style={{ top: `${guides.crown.y * 100}%` }}>
                        头顶 {percent(guides.crown.y)}
                      </span>
                    </>
                  ) : null}
                  {guides && guides.chin.y >= -0.02 && guides.chin.y <= 1.02 ? (
                    <>
                      <span
                        className={`ab-id-guide-line is-chin${snapGuides.chin ? " is-snap" : ""}`}
                        style={{
                          top: `${guides.chin.y * 100}%`,
                          transform: `rotate(${adjust.rotation}deg)`,
                          transformOrigin: `${guides.chin.x * 100}% 50%`,
                        }}
                        aria-hidden="true"
                      />
                      <span className="ab-id-guide-val is-chin" style={{ top: `${guides.chin.y * 100}%` }}>
                        下巴 {percent(guides.chin.y)}
                      </span>
                    </>
                  ) : null}
                  {guides ? (
                    <span
                      className="ab-id-guide-mark"
                      style={{ left: `${guides.crown.x * 100}%`, top: `${guides.crown.y * 100}%` }}
                      aria-hidden="true"
                    />
                  ) : null}

                  {/* ④ 头高读数：当前值 vs 目标区间，越界给警示色 */}
                  {metrics ? (
                    <span className={`ab-id-head-chip${headInBand ? " is-ok" : " is-warn"}`} role="status">
                      头高 {percent(metrics.head_ratio)}
                      <em>目标 {percent(band.head[0])}–{percent(band.head[1])}</em>
                    </span>
                  ) : null}
                </>
              ) : null}
              {snapGuides.rotation || snapGuides.top || snapGuides.chin || snapGuides.axis || snapGuides.hmid ? (
                <span className="ab-id-snap-chip" role="status">已吸附</span>
              ) : null}
            </div>
          ) : (
            <div className="stage-empty ab-id-empty">
              <Icon name="i-idphoto" />
              <b>先导入一张人像照片</b>
              <span>选好规格后自动抠像，再按该规格取景。</span>
              <button type="button" className="btn-secondary" onClick={pick}>导入照片</button>
            </div>
          )}
        </div>

          {adjustOpen && result && showResult && sheetView === "single" ? (
            <aside className="ab-id-float" aria-label="取景调整与出片检测">
              <div className="ab-id-float-head">
                <b>取景</b>
                <button type="button" className="ab-id-icon-btn" aria-label="收起调整" onClick={() => setAdjustOpen(false)}>
                  <Icon name="i-close" />
                </button>
              </div>
              <div className="ab-id-check">
                <span className="ab-id-check-title">出片检测</span>
                <div className="ab-id-check-row" title={sourceNote ?? undefined}>
                  <span>取景</span>
                  <b className={verdict?.passes ? "ok" : verdict ? "warn" : ""}>
                    {metrics ? `${percent(metrics.head_ratio)} · ${percent(metrics.top_ratio)}` : "测算中"}
                  </b>
                </div>
                <div className="ab-id-check-row">
                  <span>清晰度</span>
                  <b className={preflightData?.blur.passes ? "ok" : "warn"}>
                    {preflightData ? (preflightData.blur.passes ? "通过" : preflightData.blur.issues.map((issue) => issue.text.split("：")[0]).join("、") || "未通过") : "—"}
                  </b>
                </div>
                <div className="ab-id-check-row">
                  <span>尺寸</span>
                  <b>{plan?.targetPx ? `${plan.targetPx.width}×${plan.targetPx.height}` : "—"}</b>
                </div>
                {preflightData && !preflightData.framing.known ? <p className="ab-id-check-note">{preflightData.framing.text}</p> : null}
                {verdict && !verdict.passes ? <p className="ab-id-check-note">{verdict.issues[0]?.text}</p> : null}
                {preflightData && !preflightData.blur.passes ? <p className="ab-id-check-note">清晰度不过只提示，不替客人决定</p> : null}
              </div>
              <div className="ab-id-check-sep" />
              {adjustHint ? <p className="ab-id-check-note">{adjustHint}</p> : null}
              <div className="ab-id-float-row">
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
              <div className="ab-id-float-row is-rot">
                <span>旋转</span>
                <input
                  type="range"
                  min={-ROTATE_RANGE}
                  max={ROTATE_RANGE}
                  step={0.5}
                  value={Math.round(adjust.rotation * 10) / 10}
                  aria-label="旋转"
                  onPointerDown={startGesture}
                  onPointerUp={commitSoon}
                  onLostPointerCapture={commitSoon}
                  onKeyUp={commitSoon}
                  onBlur={commitSoon}
                  onChange={(e) => {
                    const value = Number(e.target.value)
                    patchAdjust({ rotation: Math.abs(value) <= 0.5 ? 0 : value })
                  }}
                />
                <label className="ab-id-rot-num">
                  <input
                    type="number"
                    step={0.5}
                    inputMode="decimal"
                    aria-label="旋转角度，单位度，步进 0.5，可输入任意角度"
                    value={rotDraft ?? (Math.round(adjust.rotation * 10) / 10).toFixed(1)}
                    onFocus={() => setRotDraft((Math.round(adjust.rotation * 10) / 10).toFixed(1))}
                    onChange={(e) => {
                      setRotDraft(e.target.value)
                      const value = Number(e.target.value)
                      const text = e.target.value.trim()
                      if (text === "" || text === "-" || !Number.isFinite(value)) return
                      patchAdjust({ rotation: normalizeAngle(value) })
                    }}
                    onBlur={() => {
                      setRotDraft(null)
                      commitSoon()
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur()
                    }}
                  />
                  <span>°</span>
                </label>
              </div>
              <div className="ab-id-float-actions">
                <button
                  type="button"
                  className={`ab-id-guide-toggle${guidesOn ? " is-on" : ""}`}
                  aria-pressed={guidesOn}
                  title="显示/隐藏参考线（发顶、下巴、中轴、中线、纸张安全边界）"
                  onClick={() => setGuidesOn((value) => !value)}
                >
                  <Icon name="i-corners" />
                  参考线
                </button>
                <button
                  type="button"
                  className="ab-id-float-reset"
                  title="不按 63% 头高重裁，按原图比例保留已裁好的构图"
                  onClick={keepOriginalFraming}
                >
                  保持原构图
                </button>
                {!isDefault ? (
                  <button type="button" className="ab-id-float-reset" onClick={resetAdjust}>恢复自动构图</button>
                ) : null}
              </div>
              <p className="ab-id-float-hint">滚轮以光标为中心缩放 20%–600% · 拖拽移动 · 拖上方圆点可转到任意角度 · 按住 Alt 暂停吸附</p>
            </aside>
          ) : null}
        </div>

        {result && sheetView === "single" && showResult && !adjustOpen ? (
          <div className="ab-id-statusline">
            <span
              className={`ab-id-status-main ${verdict?.passes ? "ok" : verdict ? "warn" : ""}`}
              title={verdict && !verdict.passes ? verdict.issues.map((issue) => issue.text).join("；") : "头高与留白都在参考带内"}
            >
              <Icon name={verdict?.passes ? "i-check" : "i-info"} />
              <span>{metrics ? `头高 ${percent(metrics.head_ratio)} · 留白 ${percent(metrics.top_ratio)}` : "正在测量取景"}</span>
            </span>
            {statusHint ? (
              <>
                <span className="ab-id-status-issue" title={adjustHint}>{statusHint}</span>
                <button type="button" onClick={resetAdjust}>恢复自动构图</button>
              </>
            ) : verdict && !verdict.passes ? (
              <>
                <span className="ab-id-status-issue">{verdict.issues[0]?.text.split("：")[0] ?? "取景偏了"}</span>
                <button type="button" onClick={resetAdjust}>恢复自动构图</button>
              </>
            ) : null}
            {isDefault && !statusHint && (!verdict || verdict.passes) ? <span className="ab-id-status-hint">滚轮缩放 · 拖拽移动 · 圆点旋转</span> : null}
            <div className="ab-id-zoombar" role="group" aria-label="取景缩放">
              <button type="button" aria-label="缩小取景" onClick={() => stepAdjustZoom(1 / 1.25)}><Icon name="i-minus" /></button>
              <b title="当前取景缩放（100% = 自动构图；⌘ + 滚轮可缩放）">{Math.round(adjust.zoom * 100)}%</b>
              <button type="button" aria-label="放大取景" onClick={() => stepAdjustZoom(1.25)}><Icon name="i-plus" /></button>
            </div>
          </div>
        ) : null}
        {genError ? <p className="ab-id-error">{genError}</p> : null}
      </section>

      {/* 右：规格、出图计划、动作 */}
      <Inspector
        action={<>
          {wb.selected && selected ? (
            <>
              <button className="btn-confirm" type="button" onClick={() => void downloadPrint()} disabled={!result || exporting || batchBusy || zipBusy}>
                <Icon name="i-idphoto" />
                <span>{exporting ? "正在导出…" : "下载当前成片"}</span>
                <Icon name="i-arrow" className="ic arrow" />
              </button>
              {fileRange ? (
                <button
                  className="ab-id-upload-action"
                  type="button"
                  onClick={() => void saveUploadVersion()}
                  disabled={!result || uploadBusy || batchBusy}
                  title={`报名系统要求 ${fileRangeName}；只压这一份下载，打印版不受影响`}
                >
                  {uploadBusy ? "压缩中…" : `报名版 ${fileRangeName}`}
                </button>
              ) : null}
              {uploadNote ? <p className={`ab-id-upload-note${uploadWarn ? " warn" : ""}`}>{uploadNote}</p> : null}
              {wb.items.length > 1 && (batchBusy || pendingPrepare > 0) ? (
                <button className="btn-print-entry" type="button" onClick={() => void generateAll()} disabled={batchBusy || !plan?.targetPx}>
                  <Icon name="i-files" />
                  <span>{batchBusy ? `整批 ${batchDone}/${batchTotal}` : `准备整批 ${pendingPrepare} 张`}</span>
                </button>
              ) : null}
              {selectedResults.length > 0 ? (
                <div className="ab-id-dock-actions">
                  <Button variant="secondary" size="sm" onClick={() => void saveSheet()} disabled={sheetBusy || batchBusy} title={sheetBusy ? "正在合成排版纸" : batchBusy ? "正在准备照片，完成后可下载或打印" : undefined}>{sheetBusy ? "合成中…" : "下载排版纸"}</Button>
                  <Button variant="secondary" size="sm" onClick={() => void printLayout()} disabled={sheetBusy || batchBusy} title={sheetBusy ? "正在合成排版纸" : batchBusy ? "正在准备照片，完成后可下载或打印" : undefined}>打印排版纸</Button>
                </div>
              ) : null}
            </>
          ) : (
            <button className="btn-confirm" type="button" onClick={pick}><Icon name="i-plus" /><span>导入照片</span><Icon name="i-arrow" className="ic arrow" /></button>
          )}
          {actionNote ? <p className="action-note">{actionNote}</p> : null}
        </>}
      >
        <header className="insp-head ab-insp-head">
          <div className="insp-kicker">
            <span>{wb.selected ? `第 ${String(wb.items.findIndex((x) => x.uid === wb.selectedUid) + 1).padStart(2, "0")} 张` : "未选择照片"}</span>
            {selected ? <span className={`pill ${selected.origin === "unverified" ? "coral" : "soft"}`}>{originBadgeText(selected.origin)}</span> : null}
            {selected ? (
              <button
                type="button"
                className={`ab-fav-btn${picker.isFavorite(selected.spec.id) ? " is-on" : ""}`}
                aria-pressed={picker.isFavorite(selected.spec.id)}
                title={picker.isFavorite(selected.spec.id) ? "取消收藏当前规格" : "收藏当前规格"}
                onClick={() => picker.toggleFavorite(selected.spec.id)}
              >
                <Star filled={picker.isFavorite(selected.spec.id)} /> {picker.isFavorite(selected.spec.id) ? "已收藏" : "收藏"}
              </button>
            ) : null}
            {wb.selected ? (
              <PhotoMenu
                onReplace={pickReplace}
                onRetry={() => wb.retry(wb.selected!.uid)}
                onReset={() => { if (wb.selected) void startPrepareRef.current(wb.selected) }}
                canRetry={Boolean(selectedError) || !wb.selected.handleId}
                canReset={Boolean(wb.selected.handleId) && Boolean(plan?.targetPx) && !selectedPreparing}
              />
            ) : null}
          </div>
        </header>

        <InspFold
          id="size"
          title="尺寸"
          summary={selected ? (plan?.targetPx ? `${plan.targetPx.width}×${plan.targetPx.height} px` : selected.spec.label) : "待选"}
          open={foldOpen.size}
          onToggle={() => toggleFold("size")}
        >
          <button className="flat-row" type="button" onClick={() => setSpecOpen(true)}>
            <span>规格</span><b>{selected ? selected.spec.label : "选择尺寸"}</b><Icon name="i-chev" />
          </button>
          {selected && constraint && plan ? (
            <>
              <p className="ab-size-meta">
                {constraint.dpi != null ? `${constraint.dpi} dpi` : plan.targetPx ? `${plan.dpi} dpi` : "点数未标"}
                {fileRangeName ? <><i>·</i>报名 {fileRangeName}</> : null}
              </p>
              {plan.checks.length > 0 ? (
                <div className="ab-plan-checks">{plan.checks.map((line) => <p key={line}><Icon name="i-info" /><span>{line}</span></p>)}</div>
              ) : null}
              {selected.origin === "unverified" ? <p className="ab-plan-note">这一档是店内常见值，未在官方来源核到。按客人手里的回执或公告再核一遍数值。</p> : null}
            </>
          ) : null}
        </InspFold>

        {selected && constraint && plan ? (
          <>
            <InspFold
              id="bg"
              title="背景"
              summary={`${activeBgLabel}${bgMixed ? " · 混合" : ""}`}
              open={foldOpen.bg}
              onToggle={() => toggleFold("bg")}
            >
              <div className="ab-bg-group is-solid">
                <span className="ab-bg-group-label">纯色</span>
                <div className="ab-bg-swatches">
                  {BG_SOLIDS.map((swatch) => (
                    <button
                      key={swatch.label}
                      type="button"
                      className={`ab-bg-swatch${!bgMixed && activeBg.mode === "solid" && activeBg.color.toLowerCase() === swatch.color ? " is-on" : ""}`}
                      aria-label={`${swatch.label}底`}
                      title={`${swatch.label}底`}
                      onClick={() => {
                        setCustomGradOpen(false)
                        applyBg({ mode: "solid", color: swatch.color })
                      }}
                    >
                      <i style={{ background: swatch.color }} />
                      <em>{swatch.label}</em>
                    </button>
                  ))}
                  <label className={`ab-bg-swatch is-custom${!bgMixed && isCustomSolid ? " is-on" : ""}`} title="自定义颜色" aria-label="自定义颜色">
                    <i style={{ background: customSolid }} />
                    <em>自定义</em>
                    <input
                      type="color"
                      value={customSolid}
                      onFocus={beginBgColor}
                      onBlur={commitBgColor}
                      onChange={(e) => {
                        const color = e.target.value
                        setCustomSolid(color)
                        setCustomGradOpen(false)
                        previewBg({ mode: "solid", color })
                      }}
                    />
                  </label>
                </div>
              </div>
              <div className="ab-bg-group is-gradient">
                <span className="ab-bg-group-label">渐变</span>
                <div className="ab-bg-swatches">
                  {BG_GRADIENTS.map((gradient) => (
                    <button
                      key={gradient.id}
                      type="button"
                      className={`ab-bg-swatch is-grad${!bgMixed && activeBg.mode === "gradient" && activeBg.from === gradient.from && activeBg.to === gradient.to && activeBg.dir === "vertical" ? " is-on" : ""}`}
                      aria-label={gradient.label}
                      title={gradient.label}
                      onClick={() => {
                        setCustomGradOpen(false)
                        applyBg({ mode: "gradient", from: gradient.from, to: gradient.to, dir: "vertical" })
                      }}
                    >
                      <i style={{ background: `linear-gradient(180deg, ${gradient.from}, ${gradient.to})` }} />
                      <em>{gradient.label}</em>
                    </button>
                  ))}
                  <button
                    type="button"
                    className={`ab-bg-swatch is-grad is-custom${customGradOpen ? " is-open" : ""}${!bgMixed && isCustomGradient ? " is-on" : ""}`}
                    aria-label="自定义双色渐变"
                    aria-expanded={customGradOpen}
                    title="自定义双色渐变"
                    onClick={() => {
                      const next = !customGradOpen
                      setCustomGradOpen(next)
                      if (next) applyBg({ mode: "gradient", ...customGrad })
                    }}
                  >
                    <i style={{ background: `linear-gradient(180deg, ${customGrad.from}, ${customGrad.to})` }} />
                    <em>双色</em>
                  </button>
                </div>
              </div>
              {customGradOpen ? (
                <div className="ab-grad-editor">
                  <label title="起始色"><span>起</span><input type="color" value={customGrad.from} onFocus={beginBgColor} onBlur={commitBgColor} onChange={(e) => {
                    const next = { ...customGrad, from: e.target.value }
                    setCustomGrad(next)
                    previewBg({ mode: "gradient", ...next })
                  }} /></label>
                  <label title="结束色"><span>止</span><input type="color" value={customGrad.to} onFocus={beginBgColor} onBlur={commitBgColor} onChange={(e) => {
                    const next = { ...customGrad, to: e.target.value }
                    setCustomGrad(next)
                    previewBg({ mode: "gradient", ...next })
                  }} /></label>
                  <div className="seg mini ab-grad-dir" role="group" aria-label="渐变方向">
                    <button type="button" className={customGrad.dir === "vertical" ? "is-on" : ""} onClick={() => {
                      const next = { ...customGrad, dir: "vertical" as const }
                      setCustomGrad(next)
                      applyBg({ mode: "gradient", ...next })
                    }}>竖向</button>
                    <button type="button" className={customGrad.dir === "radial" ? "is-on" : ""} onClick={() => {
                      const next = { ...customGrad, dir: "radial" as const }
                      setCustomGrad(next)
                      applyBg({ mode: "gradient", ...next })
                    }}>径向</button>
                  </div>
                </div>
              ) : null}
              {bgMixed ? <p className="ab-bg-mixed">选中照片底色不同，点一下统一</p> : null}
            </InspFold>
            <InspFold
              id="upscale"
              title="高清重绘"
              summary={upscaleOption ? `${upscaleScale}×` : "未装模型"}
              open={foldOpen.upscale}
              onToggle={() => toggleFold("upscale")}
            >
              <button
                type="button"
                className="ab-upscale-entry"
                disabled={!result || !target || upscaleBusy}
                onClick={() => void upscaleSelected()}
              >
                <span className="ab-upscale-entry-icon"><Icon name="i-scan" /></span>
                <span className="ab-upscale-entry-text">
                  <b>{upscaleBusy ? "正在重绘…" : upscaleOption ? `高清重绘 ${upscaleScale}×` : "安装重绘模型"}</b>
                  <em>{upscaleOption ? `本地模型 · ${upscaleOption.name}` : "需在本机安装重绘模型"}</em>
                </span>
                <Icon name="i-arrow" className="ic arrow" />
              </button>
              {upscaleOptions.length > 1 ? (
                <label className="ab-upscale-model">
                  <span>模型</span>
                  <select
                    value={upscaleOption?.id ?? ""}
                    onChange={(e) => {
                      setUpscaleModelId(e.target.value)
                      try { localStorage.setItem("ant:idphoto:upscale-model", e.target.value) } catch { /* 本机存储不可用时只保留当前会话 */ }
                    }}
                  >
                    {upscaleOptions.map((model) => (
                      <option key={model.id} value={model.id}>{model.name} · {model.scale}×</option>
                    ))}
                  </select>
                </label>
              ) : null}
              {upscaleOption?.scale === 4 ? <p className="action-note">4× 输出尺寸较大，CPU 耗时更长</p> : null}
              {upscaleError ? <p className="ab-upscale-error">{upscaleError}</p> : null}
            </InspFold>
            <InspFold
              id="beauty"
              title="美颜"
              summary={beautyMixed ? "混合" : `${Math.round(activeBeauty * 100)}%`}
              open={foldOpen.beauty}
              onToggle={() => toggleFold("beauty")}
            >
              <div className="ab-beauty-badges">
                {BEAUTY_PRESETS.map((preset) => (
                  <button key={preset.id} type="button" className={!beautyMixed && activeBeautyPreset === preset.id ? "is-on" : ""} onClick={() => applyBeautyPreset(preset)}>{preset.label}</button>
                ))}
              </div>
              <div className="ab-beauty-strength">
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
            </InspFold>
            <InspFold
              id="layout"
              title="排版"
              summary={`6 寸 · ${slots} 张`}
              open={foldOpen.layout}
              onToggle={() => toggleFold("layout")}
            >
              <div className="flat-list">
                <div className="flat-row"><span>相纸</span><b>6 寸 · 4×6</b></div>
                <div className="flat-row ab-slot-row">
                  <span>张数</span>
                  <div className="seg mini ab-slot-seg" role="group" aria-label="每张相纸排几张">
                    {([1, 4, 8] as SheetSlots[]).map((n) => (
                      <button key={n} type="button" className={slots === n ? "is-on" : ""} disabled={n > maxSlots} onClick={() => setSlots(n)}>{n}</button>
                    ))}
                  </div>
                </div>
                <button className="flat-row" type="button" onClick={() => setCutMarks((v) => !v)}>
                  <span>裁切线</span><b>{cutMarks ? "开" : "关"}</b><Icon name="i-chev" />
                </button>
              </div>
              <p className="action-note">{selectedResults.length ? `已选 ${selectedResults.length} 张可排版；6 寸最多排 ${maxSlots} 张` : "导入后自动准备，再下载或打印排版纸。"}</p>
            </InspFold>
          </>
        ) : null}
      </Inspector>
      </>
      )}

      {upscaleView ? (
        <div
          className="ab-upscale-mask"
          role="presentation"
          onMouseDown={(e) => { if (e.target === e.currentTarget) setUpscaleView(null) }}
        >
          <section className="ab-upscale-card" role="dialog" aria-modal="true" aria-label="高清重绘结果">
            <header className="ab-upscale-head">
              <div>
                <span>高清重绘 · 抠像 PNG · 本地模型</span>
                <h2>{upscaleView.beforeWidth} × {upscaleView.beforeHeight} → {upscaleView.width} × {upscaleView.height}</h2>
              </div>
              <button type="button" className="ab-model-close" aria-label="放弃高清重绘结果" onClick={() => setUpscaleView(null)}>
                <Icon name="i-close" />
              </button>
            </header>
            <UpscaleCompare
              beforeUrl={upscaleView.beforeUrl}
              afterUrl={upscaleView.url}
              beforeWidth={upscaleView.beforeWidth}
              beforeHeight={upscaleView.beforeHeight}
              afterWidth={upscaleView.width}
              afterHeight={upscaleView.height}
            />
            <footer className="ab-upscale-foot">
              <span>{upscaleView.model}{upscaleView.ms ? ` · ${Math.round(upscaleView.ms)} ms` : ""} · 拖动分割线对比，滚轮/按钮缩放</span>
              <div>
                <button type="button" className="ab-model-btn is-quiet" onClick={() => setUpscaleView(null)}>放弃</button>
                <button type="button" className="ab-model-btn" onClick={confirmUpscale}>确认放入文件仓</button>
              </div>
            </footer>
          </section>
        </div>
      ) : null}

      {contextMenu.menu}
      <SpecDrawer open={specOpen} picker={picker} onClose={() => setSpecOpen(false)} />
    </Shell>
  )
}
