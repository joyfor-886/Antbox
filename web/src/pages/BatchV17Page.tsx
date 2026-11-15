/*
 * 批量套打 v1：模板编辑器。
 * 底图（PNG/JPG，按文件 DPI 自动识别模板尺寸，可手动微调）+ 文字/照片字段 + 样例数据 → 单件 300dpi PNG。
 * 模板存本机 IndexedDB；Excel/照片匹配、自动拼版、多页 PDF 已接（PDF 底图/双面下一版）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react"

import { BATCH_FONT_STACK, clampFieldToPage, createField, createTemplate, fieldLabel, nextFieldLabel, normalizeFieldKeys, uniqueFieldKey, uniqueFieldLabel } from "@/lib/batch/types"
import type { BatchFieldType, BatchTemplate, BatchTemplateField } from "@/lib/batch/types"
import {
  autoMapColumns,
  autoMapFields,
  defaultPhotoPatterns,
  matchPhotoByValue,
  matchRecordPhoto,
  parseTableFile,
  recordLabel,
  type DataTable,
  type PhotoFile,
} from "@/lib/batch/data"
import { PAPER_SIZES, planImposition, resolvePaper, type ImposeSettings, type PaperId, type PaperOrientation } from "@/lib/batch/impose"
import { canvasToPngBlob, composeSheetCanvas } from "@/lib/batch/sheet"
import { buildDataSheet } from "@/lib/batch/export-sheet"
import { alignPositions, distributePositions, fieldAabbMm, rectsIntersect, unionAabb } from "@/lib/batch/layout"
import type { AlignMode, RectMm } from "@/lib/batch/layout"
import { collectTargets, snapMove, snapResize, SNAP_SCREEN_PX, type GuideBadge, type GuideLine } from "@/lib/batch/guides"
import {
  CAP_DETECT_SLOTS, pxHeightToPt, pxToMmRect, SLOT_TYPE_LABEL,
  type DetectedFont, type DetectedSlotType, type DetectSlotsResponse,
} from "@/lib/batch/detect"
import { FALLBACK_DPI, pxToMm, readImageDpi } from "@/lib/batch/image-meta"
import { renderTemplateCanvas, renderTemplatePng } from "@/lib/batch/render"
import { CAP_EXPORT_SHEETS, artifactDownloadUrl, type ExportSheetsResponse } from "@/lib/docscan/contract"
import { kernelClient } from "@/lib/kernel-client"
import { deleteStoredTemplate, getStoredTemplate, listStoredTemplates, saveStoredTemplate, type StoredTemplateRecord } from "@/lib/batch/template-store"
import { V17Shell, V17Statusbar } from "@/v17/V17Shell"
import { V17Button } from "@/v17/Button"
import { Icon } from "@/v17/sprite"

type BackgroundState = { blob: Blob; url: string; image: HTMLImageElement; width: number; height: number; dpi: number; dpiFromFile: boolean }
type SamplePhotoState = { url: string; image: HTMLImageElement; name: string }
type ResizeEdge = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se"
type DeletedField = { field: BatchTemplateField; index: number }
type MarqueeState = { x0: number; y0: number; x1: number; y1: number; additive: boolean; base: string[]; moved: boolean }
type BatchMenuState = { x: number; y: number; target: "field" | "canvas" }
type DragState = {
  id: string
  mode: "move" | "resize" | "rotate" | "radius"
  edge?: ResizeEdge
  startX: number
  startY: number
  orig: BatchTemplateField
  pxPerMm: number
  cx?: number
  cy?: number
  startAngle?: number
  group?: BatchTemplateField[]
  groupBounds?: RectMm
  clickId?: string
  moved?: boolean
}
type ResolvedPhoto = PhotoFile & { url: string }
type LoadCandidate = {
  id: string
  rect: RectMm
  kind: DetectedSlotType | "label"
  fieldType: BatchFieldType
  column: string | null
  labelText: string | null
  pt: number | null
  font: DetectedFont | null
  targetId?: string | null
}
type PhotoFieldResult = { photo?: ResolvedPhoto; status: "ready" | "missing" | "ambiguous"; candidates: PhotoFile[] }
type PhotoIssue = { key: string; status: "missing" | "ambiguous"; candidates: PhotoFile[] }
type BatchRecord = {
  id: string
  values: Record<string, string>
  /** 每个照片框各自的匹配结果，按字段 key 取 */
  photos: Record<string, PhotoFieldResult>
  photoIssues: PhotoIssue[]
  /** 第一张照片，便于记录级展示/兼容旧逻辑 */
  photo?: ResolvedPhoto
  status: "ready" | "missing" | "ambiguous"
}

const ALIGN_ICONS: Record<AlignMode, string> = {
  left: "i-align-left",
  hcenter: "i-align-hcenter",
  right: "i-align-right",
  top: "i-align-top",
  vcenter: "i-align-vcenter",
  bottom: "i-align-bottom",
}
const DPI = 300
const CSS_MM = 96 / 25.4
const CANVAS_PAD = 600
const SHEET_PREVIEW_DPI = 120
const MIN_TEMPLATE_MM = 10
const MAX_TEMPLATE_MM = 2000

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error("图片读不出来"))
    img.src = url
  })
}

function parseValues(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split("\n")) {
    const at = line.indexOf("=")
    if (at <= 0) continue
    const key = line.slice(0, at).trim()
    if (key) out[key] = line.slice(at + 1).trim()
  }
  return out
}

function num(value: string, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 候选实际落位框：标签候选取标签右侧一条字宽，载入点取框本身。 */
function candidateRect(c: LoadCandidate, pageW: number): RectMm {
  if (c.kind !== "label") return c.rect
  const x = Math.min(c.rect.x + c.rect.w + 1, Math.max(0, pageW - 10))
  return { x, y: c.rect.y, w: Math.max(10, Math.min(46, pageW - x)), h: Math.max(4, c.rect.h) }
}

function candidateName(c: LoadCandidate): string {
  const t = (c.labelText ?? "").replace(/[:：]\s*$/, "")
  if (t) return t
  if (c.kind === "label") return "标签"
  return c.fieldType === "photo" ? "照片" : SLOT_TYPE_LABEL[c.kind]
}

/** 阅读顺序：按 y 聚行（行首 y 差 ≤3mm 同行，竖长框归入顶边所在行），行内比 x。
 * 两两重叠比较不满足传递性（竖长框跨多行），不能直接当 sort 比较器。 */
function sortReadingOrder(list: LoadCandidate[]): LoadCandidate[] {
  const byY = [...list].sort((a, b) => a.rect.y - b.rect.y)
  const rows: LoadCandidate[][] = []
  for (const c of byY) {
    const row = rows[rows.length - 1]
    if (row && c.rect.y - row[0].rect.y <= 3) row.push(c)
    else rows.push([c])
  }
  return rows.flatMap((r) => r.sort((a, b) => a.rect.x - b.rect.x))
}

function photoBevelPath(w: number, h: number, radius: number): string {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2))
  return `M ${r} 0 H ${w - r} L ${w} ${r} V ${h - r} L ${w - r} ${h} H ${r} L 0 ${h - r} V ${r} Z`
}

function photoClipPath(f: BatchTemplateField): string | undefined {
  if ((f.cornerStyle ?? "round") !== "bevel") return undefined
  const r = Math.max(0, Math.min(f.radiusMm, f.wMm / 2, f.hMm / 2))
  if (r <= 0) return undefined
  const rx = (r / f.wMm) * 100
  const ry = (r / f.hMm) * 100
  return `polygon(${rx}% 0, ${100 - rx}% 0, 100% ${ry}%, 100% ${100 - ry}%, ${100 - rx}% 100%, ${rx}% 100%, 0 ${100 - ry}%, 0 ${ry}%)`
}

function TemplateThumb({ background }: { background?: Blob }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!background) { setUrl(null); return }
    const next = URL.createObjectURL(background)
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [background])
  return (
    <span className={`v17-batch-tpl-thumb${url ? " has-img" : ""}`}>
      {url ? <img src={url} alt="" /> : <Icon name="i-batch" />}
    </span>
  )
}

function RecordAvatar({ photoUrl, label, status }: { photoUrl?: string; label: string; status: "ready" | "missing" | "ambiguous" }) {
  return (
    <span className={`v17-batch-avatar is-${status}`}>
      {photoUrl ? <img src={photoUrl} alt="" /> : <b>{label.slice(0, 1)}</b>}
    </span>
  )
}

export function BatchV17Page() {
  const [template, setTemplate] = useState<BatchTemplate>(() => createTemplate())
  const [background, setBackground] = useState<BackgroundState | null>(null)
  const [samplePhoto, setSamplePhoto] = useState<SamplePhotoState | null>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [labelDraft, setLabelDraft] = useState<string | null>(null)
  const [renameState, setRenameState] = useState<{ id: string; value: string; left: number; top: number } | null>(null)
  const renameCancelRef = useRef(false)
  const [dataText, setDataText] = useState("")
  const [library, setLibrary] = useState<StoredTemplateRecord[]>([])
  const [status, setStatus] = useState<string | null>(null)
  const [zoom, setZoom] = useState(2)
  const [exporting, setExporting] = useState(false)
  const [dataTable, setDataTable] = useState<DataTable | null>(null)
  const [dataFileName, setDataFileName] = useState<string | null>(null)
  const [photos, setPhotos] = useState<PhotoFile[]>([])
  const [records, setRecords] = useState<BatchRecord[]>([])
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(null)
  const [columnMap, setColumnMap] = useState<Record<string, string>>({})
  const [photoPatterns, setPhotoPatterns] = useState("")
  const [photoColumn, setPhotoColumn] = useState("")
  const [photoFieldMap, setPhotoFieldMap] = useState<Record<string, string>>({})
  const [inspectorTab, setInspectorTab] = useState<"template" | "data" | "impose">("template")
  const [viewMode, setViewMode] = useState<"item" | "sheet">("item")
  const [paperId, setPaperId] = useState<PaperId>("a4")
  const [customPaperW, setCustomPaperW] = useState(200)
  const [customPaperH, setCustomPaperH] = useState(300)
  const [paperOrient, setPaperOrient] = useState<PaperOrientation>("auto")
  const [marginMm, setMarginMm] = useState(5)
  const [gapMm, setGapMm] = useState(3)
  const [cropMarks, setCropMarks] = useState(true)
  const [allowRotate, setAllowRotate] = useState(true)
  const [sheetIndex, setSheetIndex] = useState(0)
  const [exportingSheets, setExportingSheets] = useState(false)
  const [sheetZoom, setSheetZoom] = useState(1)
  const [sheetPanning, setSheetPanning] = useState(false)
  const [sheetPreview, setSheetPreview] = useState<{ url: string; sheetIndex: number; paperW: number; paperH: number } | null>(null)
  const [sheetPreviewBusy, setSheetPreviewBusy] = useState(false)
  const [sheetPreviewError, setSheetPreviewError] = useState<string | null>(null)
  const [started, setStarted] = useState(false)
  const [landingDrag, setLandingDrag] = useState(false)
  const [undoDelete, setUndoDelete] = useState<{ items: DeletedField[]; ids: string[] } | null>(null)
  const [marquee, setMarquee] = useState<MarqueeState | null>(null)
  const [menu, setMenu] = useState<BatchMenuState | null>(null)
  const [panning, setPanning] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [snapOn, setSnapOn] = useState(() => {
    try { return localStorage.getItem("ant-batch-snap") !== "0" } catch { return true }
  })
  const [guides, setGuides] = useState<{ lines: GuideLine[]; badges: GuideBadge[] } | null>(null)
  /** 内核识别出的载入点/标签候选（mm，阅读顺序）：画虚线框、磁吸目标、拖放贴合 */
  const [candidates, setCandidates] = useState<LoadCandidate[]>([])
  /** 候选 id → 已落位字段 id：候选改类别/列时同步已落位字段 */
  const [placedByCandidate, setPlacedByCandidate] = useState<Record<string, string>>({})
  const [detectBusy, setDetectBusy] = useState(false)

  const stageRef = useRef<HTMLDivElement>(null)
  const sheetStageRef = useRef<HTMLDivElement>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  const bgInputRef = useRef<HTMLInputElement>(null)
  const photoInputRef = useRef<HTMLInputElement>(null)
  const dataInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const recordPhotoInputRef = useRef<HTMLInputElement>(null)
  const recordUrlsRef = useRef<string[]>([])
  /** 人工指定/补的照片按「记录 + 照片框 key」覆盖，改映射/重匹配不丢。 */
  const manualPhotosRef = useRef(new Map<string, PhotoFile>())
  const rebuildRef = useRef<(table: DataTable, photoList: PhotoFile[], map: Record<string, string>, patterns: string, photoCol: string, photoColumns: Record<string, string>) => void>(() => {})
  const undoTimerRef = useRef<number | null>(null)
  const marqueeRef = useRef<MarqueeState | null>(null)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const zoomAnchorRef = useRef<{ fx: number; fy: number; clientX: number; clientY: number } | null>(null)
  const panRef = useRef<{ x: number; y: number; left: number; top: number } | null>(null)
  const sheetZoomRef = useRef(sheetZoom)
  sheetZoomRef.current = sheetZoom
  const sheetAnchorRef = useRef<{ fx: number; fy: number; clientX: number; clientY: number } | null>(null)
  const sheetPanRef = useRef<{ x: number; y: number; left: number; top: number } | null>(null)
  const sheetPreviewUrlRef = useRef<string | null>(null)
  const dragRef = useRef<DragState | null>(null)
  const templateRef = useRef(template)
  templateRef.current = template
  const snapOnRef = useRef(snapOn)
  snapOnRef.current = snapOn
  const candidatesRef = useRef(candidates)
  candidatesRef.current = candidates

  const selectedId = selectedIds.length === 1 ? selectedIds[0] : null
  const selected = selectedId ? template.fields.find((f) => f.id === selectedId) ?? null : null
  const selectOnly = (id: string) => setSelectedIds([id])
  const selectNone = () => setSelectedIds([])
  const toggleSelect = (id: string) => setSelectedIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id])
  const selectedFields = template.fields.filter((f) => selectedIds.includes(f.id))
  const sampleValues = useMemo(() => parseValues(dataText), [dataText])
  const selectedRecord = records.find((r) => r.id === selectedRecordId) ?? null
  const selectedRecordIndex = records.findIndex((r) => r.id === selectedRecordId)
  const labelOf = (r: BatchRecord, i: number) => recordLabel(r.values, columnMap, dataTable?.columns ?? [], i)
  const photoFields = template.fields.filter((f) => f.type === "photo")
  const textFields = template.fields.filter((f) => f.type === "text")
  const hasRoster = Boolean(dataTable)
  const hasPhotos = photos.length > 0
  const unreadyRecords = records.filter((r) => r.status !== "ready")
  const showMatchResults = records.length > 0
  const photoFieldLabel = (key: string) => {
    const idx = photoFields.findIndex((f) => f.key === key)
    return idx >= 0 ? `照片框 ${idx + 1} · ${fieldLabel(photoFields[idx])}（${key}）` : key
  }
  const previewValues = useMemo(() => {
    if (!selectedRecord) return sampleValues
    const out: Record<string, string> = {}
    for (const f of template.fields) {
      if (f.type !== "text") continue
      const col = columnMap[f.key] ?? f.key
      out[f.key] = selectedRecord.values[col] ?? ""
    }
    return out
  }, [selectedRecord, sampleValues, template.fields, columnMap])
  const previewPhotoUrlFor = (key: string) => selectedRecord
    ? selectedRecord.photos[key]?.photo?.url ?? null
    : samplePhoto?.url ?? null
  const bgDpi = background ? background.width / (template.widthMm / 25.4) : null
  const bgAspectWarning = background
    ? Math.abs(background.width / background.height - template.widthMm / template.heightMm) > 0.02 * (template.widthMm / template.heightMm)
    : false
  const paper = useMemo(() => resolvePaper(paperId, customPaperW, customPaperH), [paperId, customPaperW, customPaperH])
  const imposeSettings: ImposeSettings = useMemo(
    () => ({ paper, orientation: paperOrient, marginMm, gapMm, allowRotate, cropMarks }),
    [paper, paperOrient, marginMm, gapMm, allowRotate, cropMarks],
  )
  const plan = useMemo(
    () => planImposition(template.widthMm, template.heightMm, imposeSettings, records.length),
    [template.widthMm, template.heightMm, imposeSettings, records.length],
  )
  const unreadyCount = records.filter((r) => r.status !== "ready").length
  const pageCssW = template.widthMm * CSS_MM * zoom
  const pageCssH = template.heightMm * CSS_MM * zoom
  const batchIdle = !started && !background && template.fields.length === 0 && records.length === 0 && !dataTable
  // 排位标签画在会被缩放的整版里：按当前缩放反向定字号，保证屏幕上可读。
  const slotIndexPx = Math.round((10 / Math.max(0.1, sheetZoom)) * 10) / 10
  const slotNamePx = Math.round((9 / Math.max(0.1, sheetZoom)) * 10) / 10
  const sheetCaptionPx = Math.round((10 / Math.max(0.1, sheetZoom)) * 10) / 10
  const sheetExcPx = Math.round((14 / Math.max(0.1, sheetZoom)) * 10) / 10
  const sheetCssW = (plan?.paperWmm ?? 210) * CSS_MM * sheetZoom
  const sheetCssH = (plan?.paperHmm ?? 297) * CSS_MM * sheetZoom
  const sheetPreviewReady = !!plan && !!sheetPreview
    && sheetPreview.sheetIndex === sheetIndex
    && sheetPreview.paperW === plan.paperWmm
    && sheetPreview.paperH === plan.paperHmm
  useEffect(() => {
    setSheetIndex((i) => Math.max(0, Math.min(Math.max(0, plan.sheets - 1), i)))
  }, [plan.sheets])

  const fitSheet = useCallback(() => {
    const stage = sheetStageRef.current
    if (!stage || !plan || plan.error) return
    const pw = plan.paperWmm * CSS_MM
    const ph = plan.paperHmm * CSS_MM
    if (pw <= 0 || ph <= 0) return
    const z = Math.max(0.1, Math.min(2, Math.min((stage.clientWidth - 36) / pw, (stage.clientHeight - 36) / ph)))
    setSheetZoom(z)
    window.requestAnimationFrame(() => {
      const el = sheetStageRef.current
      if (!el) return
      el.scrollLeft = CANVAS_PAD + (pw * z) / 2 - el.clientWidth / 2
      el.scrollTop = CANVAS_PAD + (ph * z) / 2 - el.clientHeight / 2
    })
  }, [plan])

  useEffect(() => {
    fitSheet()
    const stage = sheetStageRef.current
    if (!stage || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(fitSheet)
    ro.observe(stage)
    return () => ro.disconnect()
  }, [fitSheet, viewMode])

  const sheetZoomAt = (next: number, clientX: number, clientY: number) => {
    const clamped = Math.max(0.1, Math.min(3, next))
    const sheet = sheetStageRef.current?.querySelector(".v17-batch-sheet") as HTMLElement | null
    if (!sheet) {
      setSheetZoom(clamped)
      return
    }
    const rect = sheet.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) {
      setSheetZoom(clamped)
      return
    }
    sheetAnchorRef.current = {
      fx: (clientX - rect.left) / rect.width,
      fy: (clientY - rect.top) / rect.height,
      clientX,
      clientY,
    }
    setSheetZoom(clamped)
  }

  const sheetZoomToCenter = (next: number) => {
    const stage = sheetStageRef.current
    if (!stage) {
      setSheetZoom(Math.max(0.1, Math.min(3, next)))
      return
    }
    const rect = stage.getBoundingClientRect()
    sheetZoomAt(next, rect.left + stage.clientWidth / 2, rect.top + stage.clientHeight / 2)
  }

  const stepSheetZoom = (factor: number) => sheetZoomToCenter(sheetZoomRef.current * factor)

  useLayoutEffect(() => {
    const anchor = sheetAnchorRef.current
    if (!anchor) return
    sheetAnchorRef.current = null
    const stage = sheetStageRef.current
    const sheet = stage?.querySelector(".v17-batch-sheet") as HTMLElement | null
    if (!stage || !sheet) return
    const rect = sheet.getBoundingClientRect()
    const targetX = rect.left + anchor.fx * rect.width
    const targetY = rect.top + anchor.fy * rect.height
    stage.scrollLeft += targetX - anchor.clientX
    stage.scrollTop += targetY - anchor.clientY
  }, [sheetZoom])

  useEffect(() => {
    if (viewMode !== "sheet") return
    const stage = sheetStageRef.current
    if (!stage) return
    const onWheel = (e: WheelEvent) => {
      if (!e.deltaY && !e.deltaX) return
      e.preventDefault()
      sheetZoomAt(sheetZoomRef.current * Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY)
    }
    stage.addEventListener("wheel", onWheel, { passive: false })
    return () => stage.removeEventListener("wheel", onWheel)
  }, [viewMode])

  const startSheetPan = (e: ReactPointerEvent) => {
    if (e.button !== 1) return
    e.preventDefault()
    const stage = sheetStageRef.current
    if (!stage) return
    sheetPanRef.current = { x: e.clientX, y: e.clientY, left: stage.scrollLeft, top: stage.scrollTop }
    setSheetPanning(true)
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId) } catch { /* noop */ }
  }

  const moveSheetPan = (e: ReactPointerEvent) => {
    const p = sheetPanRef.current
    const stage = sheetStageRef.current
    if (!p || !stage) return
    stage.scrollLeft = p.left - (e.clientX - p.x)
    stage.scrollTop = p.top - (e.clientY - p.y)
  }

  const endSheetPan = (e: ReactPointerEvent) => {
    if (!sheetPanRef.current) return
    sheetPanRef.current = null
    setSheetPanning(false)
    try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId) } catch { /* noop */ }
  }

  const refreshLibrary = useCallback(async () => {
    try {
      setLibrary(await listStoredTemplates())
    } catch {
      setStatus("模板库读取失败")
    }
  }, [])

  useEffect(() => { void refreshLibrary() }, [refreshLibrary])
  useEffect(() => { setLabelDraft(null) }, [selectedId])
  useEffect(() => () => { if (background) URL.revokeObjectURL(background.url) }, [background])
  useEffect(() => () => { if (samplePhoto) URL.revokeObjectURL(samplePhoto.url) }, [samplePhoto])

  const revokeRecordUrls = useCallback(() => {
    for (const url of recordUrlsRef.current) URL.revokeObjectURL(url)
    recordUrlsRef.current = []
  }, [])

  useEffect(() => () => revokeRecordUrls(), [revokeRecordUrls])

  const rebuildRecords = useCallback((
    table: DataTable,
    photoList: PhotoFile[],
    map: Record<string, string>,
    patterns: string,
    photoCol: string,
    photoColumns: Record<string, string>,
  ) => {
    revokeRecordUrls()
    const photoFields = template.fields.filter((f) => f.type === "photo")
    const next: BatchRecord[] = table.rows.map((values, index) => {
      const id = `r-${index + 1}`
      const primary = matchRecordPhoto(values, map, photoList, patterns, photoCol)
      const fieldPhotos: Record<string, PhotoFieldResult> = {}
      const issues: PhotoIssue[] = []
      let firstPhoto: ResolvedPhoto | undefined
      for (const field of photoFields) {
        const manual = manualPhotosRef.current.get(`${id}:${field.key}`)
        const column = photoColumns[field.key] ?? ""
        let result
        if (manual) result = { status: "ready" as const, photo: manual, candidates: [] }
        else if (column) result = matchPhotoByValue(values[column] ?? "", photoList)
        else result = { status: primary.status, photo: primary.photo, candidates: primary.candidates }
        let photo: ResolvedPhoto | undefined
        if (result.photo) {
          const url = URL.createObjectURL(result.photo.file)
          recordUrlsRef.current.push(url)
          photo = { ...result.photo, url }
        }
        fieldPhotos[field.key] = { photo, status: result.status, candidates: result.candidates }
        if (!firstPhoto && photo) firstPhoto = photo
        if (result.status !== "ready") issues.push({ key: field.key, status: result.status, candidates: result.candidates })
      }
      const status = issues.some((i) => i.status === "ambiguous") ? "ambiguous" : issues.length ? "missing" : "ready"
      return { id, values, photos: fieldPhotos, photoIssues: issues, photo: firstPhoto, status }
    })
    setRecords(next)
    setSelectedRecordId((cur) => (next.some((r) => r.id === cur) ? cur : next[0]?.id ?? null))
  }, [revokeRecordUrls, template.fields])
  rebuildRef.current = rebuildRecords
  const photoFieldSig = template.fields.filter((f) => f.type === "photo").map((f) => `${f.id}:${f.key}`).join("|")
  useEffect(() => {
    if (!dataTable) return
    rebuildRef.current(dataTable, photos, columnMap, photoPatterns, photoColumn, photoFieldMap)
    // 只在照片框增删/改名时重算，拖拽/改字号不触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photoFieldSig])

  const fitZoom = useCallback(() => {
    const stage = stageRef.current
    if (!stage) return
    const pw = template.widthMm * CSS_MM
    const ph = template.heightMm * CSS_MM
    if (pw <= 0 || ph <= 0) return
    const z = Math.max(0.2, Math.min(6, Math.min((stage.clientWidth - 48) / pw, (stage.clientHeight - 48) / ph)))
    setZoom(z)
    window.requestAnimationFrame(() => {
      const el = stageRef.current
      if (!el) return
      el.scrollLeft = CANVAS_PAD + (pw * z) / 2 - el.clientWidth / 2
      el.scrollTop = CANVAS_PAD + (ph * z) / 2 - el.clientHeight / 2
    })
  }, [template.widthMm, template.heightMm])

  useEffect(() => {
    fitZoom()
    const stage = stageRef.current
    if (!stage || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(fitZoom)
    ro.observe(stage)
    return () => ro.disconnect()
  }, [fitZoom, started])

  const patchTemplate = (patch: Partial<BatchTemplate>) => {
    setTemplate((t) => {
      const next = { ...t, ...patch }
      return { ...next, fields: next.fields.map((f) => clampFieldToPage(f, next)) }
    })
  }

  const updateField = (id: string, patch: Partial<BatchTemplateField>) => {
    let next = patch
    if (patch.key !== undefined) {
      const raw = patch.key
      const key = uniqueFieldKey(raw, template.fields, id)
      if (key !== raw) setStatus(`key「${raw || "空"}」已被占用，改为「${key}」`)
      next = { ...patch, key }
      const current = template.fields.find((f) => f.id === id)
      const oldKey = current?.key
      if (oldKey !== key) {
        if (current?.type === "photo") {
          setPhotoFieldMap((prev) => {
            if (!oldKey || !(oldKey in prev)) return prev
            const map = { ...prev }
            map[key] = prev[oldKey]
            delete map[oldKey]
            return map
          })
        }
        setColumnMap((prev) => {
          const map = { ...prev }
          if (oldKey) delete map[oldKey]
          if (dataTable) {
            const guess = autoMapColumns([key], dataTable.columns)[key]
            if (guess) map[key] = guess
          }
          return map
        })
      }
    }
    setTemplate((t) => ({
      ...t,
      fields: t.fields.map((f) => (f.id === id ? clampFieldToPage({ ...f, ...next }, t) : f)),
    }))
  }

  const addField = (type: BatchFieldType) => {
    const field = createField(type, template, template.fields)
    setTemplate((t) => ({ ...t, fields: [...t.fields, field] }))
    selectOnly(field.id)
    if (type === "text" && dataTable) {
      const guess = autoMapColumns([field.key], dataTable.columns)[field.key]
      if (guess) setColumnMap((prev) => ({ ...prev, [field.key]: guess }))
    }
    if (type === "photo" && dataTable) {
      const used = new Set(Object.values(photoFieldMap))
      const col = dataTable.columns
        .filter((c) => /照片|图片|photo|image|头像|正面|背面/i.test(c))
        .find((c) => c !== photoColumn && !used.has(c))
      if (col) setPhotoFieldMap((prev) => ({ ...prev, [field.key]: col }))
    }
    setStatus(type === "text" ? `已加文字字段「${fieldLabel(field)}」：双击画布可改名` : `已加照片字段「${fieldLabel(field)}」：可在数据页单独映射照片列`)
  }

  const removeField = (id: string) => {
    deleteFieldIds([id])
  }

  const duplicateField = (field: BatchTemplateField) => {
    const used = new Set(template.fields.map((f) => f.key))
    let key = `${field.key}2`
    let n = 3
    while (used.has(key)) {
      key = `${field.key}${n}`
      n += 1
    }
    const copy: BatchTemplateField = {
      ...field,
      id: `f${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      key,
      label: nextFieldLabel(field.type, template.fields),
      xMm: field.xMm + 2,
      yMm: field.yMm + 2,
    }
    setTemplate((t) => ({ ...t, fields: [...t.fields, clampFieldToPage(copy, t)] }))
    selectOnly(copy.id)
    setStatus(`已复制字段「${fieldLabel(field)}」→「${fieldLabel(copy)}」，记得映射它的数据`)
  }

  const renameFieldLabel = (id: string, raw: string) => {
    const field = template.fields.find((f) => f.id === id)
    if (!field) return
    const cleaned = raw.trim()
    if (!cleaned) {
      setLabelDraft(null)
      return
    }
    const label = uniqueFieldLabel(cleaned, template.fields, id)
    if (label !== cleaned) setStatus(`「${cleaned}」重名，已改为「${label}」`)
    else setStatus(`已改名为「${label}」`)
    setTemplate((t) => ({ ...t, fields: t.fields.map((f) => (f.id === id ? { ...f, label } : f)) }))
    setLabelDraft(null)
  }

  const openFieldRename = (e: ReactMouseEvent, field: BatchTemplateField) => {
    e.preventDefault()
    e.stopPropagation()
    selectOnly(field.id)
    renameCancelRef.current = false
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setRenameState({
      id: field.id,
      value: fieldLabel(field),
      left: Math.max(8, Math.min(window.innerWidth - 260, rect.left)),
      top: rect.top > 54 ? rect.top - 38 : rect.bottom + 8,
    })
  }

  const applyFieldPositions = (positions: Record<string, { xMm: number; yMm: number }>) => {
    if (!Object.keys(positions).length) return
    setTemplate((t) => ({
      ...t,
      fields: t.fields.map((f) => {
        const pos = positions[f.id]
        return pos ? clampFieldToPage({ ...f, xMm: pos.xMm, yMm: pos.yMm }, t) : f
      }),
    }))
  }

  const alignSelected = (mode: AlignMode) => {
    const positions = alignPositions(selectedFields, mode)
    applyFieldPositions(positions)
  }

  const distributeSelected = (axis: "h" | "v") => {
    applyFieldPositions(distributePositions(selectedFields, axis))
  }

  const selectAllFields = () => setSelectedIds(template.fields.map((f) => f.id))

  const duplicateSelected = () => {
    if (!selectedFields.length) return
    const existing = [...template.fields]
    const copies: BatchTemplateField[] = []
    const usedKeys = new Set(existing.map((f) => f.key))
    for (const field of selectedFields) {
      let n = 2
      let key = `${field.key}${n}`
      while (usedKeys.has(key)) {
        n += 1
        key = `${field.key}${n}`
      }
      usedKeys.add(key)
      const label = nextFieldLabel(field.type, [...existing, ...copies])
      copies.push({
        ...field,
        id: `f${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        key,
        label,
        xMm: field.xMm + 2,
        yMm: field.yMm + 2,
      })
    }
    setTemplate((t) => ({ ...t, fields: [...t.fields, ...copies.map((c) => clampFieldToPage(c, t))] }))
    setSelectedIds(copies.map((c) => c.id))
    setStatus(`已复制 ${copies.length} 个字段`)
  }

  const deleteFieldIds = (ids: string[]) => {
    const idSet = new Set(ids)
    const items = template.fields
      .map((field, index) => ({ field, index }))
      .filter((item) => idSet.has(item.field.id))
    if (!items.length) return
    setTemplate((t) => ({ ...t, fields: t.fields.filter((f) => !idSet.has(f.id)) }))
    setSelectedIds([])
    setUndoDelete({ items, ids: items.map((item) => item.field.id) })
    if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current)
    undoTimerRef.current = window.setTimeout(() => {
      setUndoDelete(null)
      undoTimerRef.current = null
    }, 5000)
    setStatus(`已删除 ${items.length} 个字段`)
  }

  const undoDeleteFields = () => {
    if (!undoDelete) return
    const items = [...undoDelete.items].sort((a, b) => a.index - b.index)
    setTemplate((t) => {
      const fields = [...t.fields]
      for (const item of items) fields.splice(Math.min(item.index, fields.length), 0, item.field)
      return { ...t, fields }
    })
    setSelectedIds(undoDelete.ids)
    setUndoDelete(null)
    if (undoTimerRef.current) {
      window.clearTimeout(undoTimerRef.current)
      undoTimerRef.current = null
    }
    setStatus("已撤销删除")
  }

  const startRename = (field: BatchTemplateField, rect?: DOMRect) => {
    const el = pageRef.current?.querySelector(`[data-field-id="${CSS.escape(field.id)}"]`) as HTMLElement | null
    const r = rect ?? el?.getBoundingClientRect()
    if (!r) return
    setSelectedIds([field.id])
    renameCancelRef.current = false
    setRenameState({
      id: field.id,
      value: fieldLabel(field),
      left: Math.max(8, Math.min(window.innerWidth - 260, r.left)),
      top: r.top > 54 ? r.top - 38 : r.bottom + 8,
    })
  }

  useEffect(() => () => {
    if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current)
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return
      if (e.key === "Delete" || e.key === "Backspace") {
        if (!selectedIds.length) return
        e.preventDefault()
        deleteFieldIds(selectedIds)
      } else if (e.key === "Escape") {
        setSelectedIds([])
        setMenu(null)
        setRenameState(null)
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
        if (!template.fields.length) return
        e.preventDefault()
        selectAllFields()
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && undoDelete) {
        e.preventDefault()
        undoDeleteFields()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  })

  const beginMarquee = (e: ReactPointerEvent) => {
    if (e.button !== 0) return
    const target = e.target as HTMLElement
    if (target.closest(".v17-batch-field") || target.closest(".v17-batch-bg-empty")) return
    const page = pageRef.current
    if (!page) return
    e.preventDefault()
    const rect = page.getBoundingClientRect()
    const pxPerMm = rect.width / template.widthMm
    const x = (e.clientX - rect.left) / pxPerMm
    const y = (e.clientY - rect.top) / pxPerMm
    const additive = e.shiftKey || e.metaKey || e.ctrlKey
    const m: MarqueeState = { x0: x, y0: y, x1: x, y1: y, additive, base: additive ? [...selectedIds] : [], moved: false }
    marqueeRef.current = m
    setMarquee(m)
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }

  const moveMarquee = (e: ReactPointerEvent) => {
    const m = marqueeRef.current
    if (!m) return
    const page = pageRef.current
    if (!page) return
    const rect = page.getBoundingClientRect()
    const pxPerMm = rect.width / template.widthMm
    const x1 = (e.clientX - rect.left) / pxPerMm
    const y1 = (e.clientY - rect.top) / pxPerMm
    const moved = m.moved || Math.hypot(x1 - m.x0, y1 - m.y0) * pxPerMm > 3
    const next = { ...m, x1, y1, moved }
    marqueeRef.current = next
    setMarquee(next)
    const area = { x: Math.min(m.x0, x1), y: Math.min(m.y0, y1), w: Math.abs(x1 - m.x0), h: Math.abs(y1 - m.y0) }
    const hits = template.fields.filter((f) => rectsIntersect(area, fieldAabbMm(f))).map((f) => f.id)
    setSelectedIds(m.additive ? Array.from(new Set([...m.base, ...hits])) : hits)
  }

  const endMarquee = (e: ReactPointerEvent) => {
    const m = marqueeRef.current
    if (!m) return
    if (!m.moved) setSelectedIds(m.additive ? m.base : [])
    marqueeRef.current = null
    setMarquee(null)
    try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId) } catch { /* noop */ }
  }

  const openFieldMenu = (e: ReactMouseEvent, field: BatchTemplateField) => {
    e.preventDefault()
    e.stopPropagation()
    if (!selectedIds.includes(field.id)) setSelectedIds([field.id])
    setMenu({
      x: Math.max(8, Math.min(e.clientX, window.innerWidth - 280)),
      y: Math.max(8, Math.min(e.clientY, window.innerHeight - 380)),
      target: "field",
    })
  }

  const openCanvasMenu = (e: ReactMouseEvent) => {
    if ((e.target as HTMLElement).closest(".v17-batch-field")) return
    e.preventDefault()
    setMenu({
      x: Math.max(8, Math.min(e.clientX, window.innerWidth - 220)),
      y: Math.max(8, Math.min(e.clientY, window.innerHeight - 160)),
      target: "canvas",
    })
  }

  useEffect(() => {
    if (!menu) return
    const onPointer = (e: PointerEvent) => {
      if (!(e.target as HTMLElement).closest(".v17-batch-menu")) setMenu(null)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(null) }
    const onScroll = () => setMenu(null)
    document.addEventListener("pointerdown", onPointer, true)
    document.addEventListener("keydown", onKey)
    window.addEventListener("scroll", onScroll, true)
    return () => {
      document.removeEventListener("pointerdown", onPointer, true)
      document.removeEventListener("keydown", onKey)
      window.removeEventListener("scroll", onScroll, true)
    }
  }, [menu])

  const commitInlineRename = () => {
    if (renameCancelRef.current) {
      renameCancelRef.current = false
      return
    }
    if (!renameState) return
    const state = renameState
    setRenameState(null)
    renameFieldLabel(state.id, state.value)
  }

  const beginDrag = (e: ReactPointerEvent, field: BatchTemplateField, mode: DragState["mode"], edge?: ResizeEdge) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    if (mode === "move" && (e.shiftKey || e.metaKey || e.ctrlKey)) {
      toggleSelect(field.id)
      return
    }
    const page = pageRef.current
    if (!page) return
    const rect = page.getBoundingClientRect()
    const pxPerMm = rect.width / template.widthMm
    let ids = selectedIds.includes(field.id) ? selectedIds : [field.id]
    if (mode !== "move") ids = [field.id]
    if (mode !== "move" || !selectedIds.includes(field.id)) setSelectedIds(ids)
    const groupFields = template.fields.filter((f) => ids.includes(f.id)).map((f) => ({ ...f }))
    const base: DragState = {
      id: field.id,
      mode,
      edge,
      startX: e.clientX,
      startY: e.clientY,
      orig: { ...field },
      pxPerMm,
      group: groupFields.length > 1 ? groupFields : undefined,
      groupBounds: groupFields.length > 1 ? unionAabb(groupFields) ?? undefined : undefined,
      clickId: field.id,
      moved: false,
    }
    if (mode === "rotate") {
      base.cx = rect.left + (field.xMm + field.wMm / 2) * pxPerMm
      base.cy = rect.top + (field.yMm + field.hMm / 2) * pxPerMm
      base.startAngle = Math.atan2(e.clientY - base.cy, e.clientX - base.cx) * 180 / Math.PI + 90
    }
    dragRef.current = base
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }

  const moveDrag = (e: ReactPointerEvent) => {
    const d = dragRef.current
    if (!d) return
    if (!d.moved && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) > 2) d.moved = true
    const dx = (e.clientX - d.startX) / d.pxPerMm
    const dy = (e.clientY - d.startY) / d.pxPerMm
    // 磁吸在 setTemplate 之外算：updater 必须保持纯函数，参考线状态才能同帧跟上。
    const t = templateRef.current
    const snapEnabled = snapOnRef.current && !e.altKey
    const thrMm = SNAP_SCREEN_PX / d.pxPerMm
    let moveDx = dx
    let moveDy = dy
    let resizeRect: RectMm | null = null

    if (d.mode === "move") {
      const exclude = new Set(d.group ? d.group.map((g) => g.id) : [d.id])
      const bounds = d.group && d.groupBounds ? d.groupBounds : fieldAabbMm(d.orig)
      const targets = collectTargets(t.fields, t, exclude, candidatesRef.current.map((c) => ({ id: c.id, ...candidateRect(c, t.widthMm) })))
      const snap = snapMove(bounds, dx, dy, targets, thrMm, snapEnabled, t.fields, exclude)
      moveDx = snap.dx
      moveDy = snap.dy
      setGuides({ lines: snap.lines, badges: snap.badges })
    } else if (d.mode === "resize") {
      const rad = d.orig.rotationDeg * Math.PI / 180
      const lx = dx * Math.cos(rad) + dy * Math.sin(rad)
      const ly = -dx * Math.sin(rad) + dy * Math.cos(rad)
      const edge = d.edge ?? "se"
      let w = d.orig.wMm
      let h = d.orig.hMm
      let mx = 0
      let my = 0
      if (edge.includes("e")) { w += lx; mx += lx / 2 }
      if (edge.includes("w")) { w -= lx; mx += lx / 2 }
      if (edge.includes("s")) { h += ly; my += ly / 2 }
      if (edge.includes("n")) { h -= ly; my += ly / 2 }
      w = Math.max(2, w)
      h = Math.max(2, h)
      const cx = d.orig.xMm + d.orig.wMm / 2 + mx
      const cy = d.orig.yMm + d.orig.hMm / 2 + my
      const targets = collectTargets(t.fields, t, new Set([d.id]), candidatesRef.current.map((c) => ({ id: c.id, ...candidateRect(c, t.widthMm) })))
      const snap = snapResize({ x: cx - w / 2, y: cy - h / 2, w, h }, edge, targets, thrMm, snapEnabled)
      resizeRect = snap.rect
      setGuides({ lines: snap.lines, badges: snap.badges })
    } else {
      setGuides((g) => (g ? null : g))
    }

    setTemplate((prev) => ({
      ...prev,
      fields: prev.fields.map((f) => {
        if (d.mode === "move" && d.group && d.groupBounds) {
          const o = d.group.find((item) => item.id === f.id)
          if (!o) return f
          const cdx = Math.max(-d.groupBounds.x, Math.min(prev.widthMm - (d.groupBounds.x + d.groupBounds.w), moveDx))
          const cdy = Math.max(-d.groupBounds.y, Math.min(prev.heightMm - (d.groupBounds.y + d.groupBounds.h), moveDy))
          return { ...f, xMm: o.xMm + cdx, yMm: o.yMm + cdy }
        }
        if (f.id !== d.id) return f
        if (d.mode === "move") {
          return clampFieldToPage({ ...d.orig, xMm: d.orig.xMm + moveDx, yMm: d.orig.yMm + moveDy }, prev)
        }
        const rad = d.orig.rotationDeg * Math.PI / 180
        const lx = dx * Math.cos(rad) + dy * Math.sin(rad)
        const ly = -dx * Math.sin(rad) + dy * Math.cos(rad)
        if (d.mode === "rotate") {
          const angle = Math.atan2(e.clientY - (d.cy ?? 0), e.clientX - (d.cx ?? 0)) * 180 / Math.PI + 90
          const raw = d.orig.rotationDeg + angle - (d.startAngle ?? angle)
          const next = e.shiftKey ? Math.round(raw / 15) * 15 : raw
          const wrapped = ((((next + 180) % 360) + 360) % 360) - 180
          return { ...d.orig, rotationDeg: Math.round(wrapped * 10) / 10 }
        }
        if (d.mode === "radius") {
          const max = Math.min(d.orig.wMm, d.orig.hMm) / 2
          const r = Math.max(0, Math.min(max, d.orig.radiusMm + (lx + ly) / 2))
          return { ...d.orig, radiusMm: Math.round(r * 10) / 10 }
        }
        if (resizeRect) {
          return clampFieldToPage({ ...d.orig, xMm: resizeRect.x, yMm: resizeRect.y, wMm: resizeRect.w, hMm: resizeRect.h }, prev)
        }
        return f
      }),
    }))
  }

  const endDrag = (e: ReactPointerEvent) => {
    const d = dragRef.current
    if (d?.mode === "move" && d.group && !d.moved && d.clickId) setSelectedIds([d.clickId])
    // 拖放贴合：松手时字段中心落在某候选框内 → 整框贴合 + 继承类别/列（磁吸开且非 Alt）
    if (d?.mode === "move" && d.moved && !d.group && snapOnRef.current && !e.altKey) {
      const t = templateRef.current
      const f = t.fields.find((x) => x.id === d.id)
      const c = f ? candidatesRef.current.find((cand) => {
        const r = candidateRect(cand, t.widthMm)
        const cx = f.xMm + f.wMm / 2
        const cy = f.yMm + f.hMm / 2
        return cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h
      }) : undefined
      if (f && c) fitFieldToCandidate(f.id, c)
    }
    dragRef.current = null
    setGuides(null)
    try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId) } catch { /* noop */ }
  }

  const toggleSnap = () => {
    setSnapOn((v) => {
      const next = !v
      try { localStorage.setItem("ant-batch-snap", next ? "1" : "0") } catch { /* noop */ }
      return next
    })
  }

  // ── 底图识别：载入点（几何＋OCR 建议），采纳权在用户 ─────────────────────
  const runDetect = async () => {
    if (!background || detectBusy) return
    setDetectBusy(true)
    const res = await kernelClient.invokeWithImage<DetectSlotsResponse>(
      CAP_DETECT_SLOTS, background.blob, { columns: dataTable?.columns ?? [] }, { module: "batch" })
    setDetectBusy(false)
    if (!res.ok) { setStatus(res.error.message); return }
    const slots: LoadCandidate[] = res.data.slots.map((s, i) => ({
      id: `slot-${i}`,
      rect: pxToMmRect(s, res.data.width, template.widthMm),
      kind: s.type,
      fieldType: s.field_type ?? "text",
      column: s.column ?? null,
      labelText: s.label ?? null,
      pt: s.fontSizePx ? pxHeightToPt(s.fontSizePx, res.data.width, template.widthMm) : null,
      font: s.font ?? null,
    }))
    const labels: LoadCandidate[] = (res.data.labels ?? [])
      .filter((l) => !slots.some((s) => s.labelText === l.text))
      .map((l, i) => ({
        id: `label-${i}`,
        rect: pxToMmRect(l, res.data.width, template.widthMm),
        kind: "label" as const,
        fieldType: "text" as const,
        column: l.column,
        labelText: l.text,
        pt: pxHeightToPt(l.fontSizePx, res.data.width, template.widthMm),
        font: l.font,
      }))
    const all = sortReadingOrder([...slots, ...labels])
    setCandidates(all)
    setPlacedByCandidate({})
    if (all.length) { setInspectorTab("data"); selectNone() }
    setStatus(all.length
      ? `识别到 ${all.length} 个载入点候选（${res.data.engine || "几何"}）：拖字段进虚线框自动贴合，点框落位；类别/列可在数据页改`
      : "没识别到载入点：这张底图没有填空线/表格/空框，直接拖字段即可")
  }

  const clearDetect = () => {
    setCandidates([])
    setPlacedByCandidate({})
    setStatus("已清除识别候选")
  }

  const bindCandidateColumn = (key: string, type: BatchFieldType, col: string) => {
    if (!col) return
    if (type === "photo") updatePhotoFieldMapping(key, col)
    else updateMapping(key, col)
  }

  /** 把候选的框/类别/字体字号/列绑定一次套到现有字段（拖放贴合、点选落位、绑定共用）。 */
  const fitFieldToCandidate = (fieldId: string, c: LoadCandidate) => {
    const r = candidateRect(c, template.widthMm)
    const patch: Partial<BatchTemplateField> = { xMm: r.x, yMm: r.y, wMm: r.w, hMm: r.h, type: c.fieldType }
    if (c.fieldType === "text" && c.font) { patch.fontFamily = c.font.css; patch.fontSizePt = c.pt || 11 }
    updateField(fieldId, patch)
    const f = template.fields.find((x) => x.id === fieldId)
    if (f && c.column) bindCandidateColumn(f.key, c.fieldType, c.column)
    setPlacedByCandidate((m) => ({ ...m, [c.id]: fieldId }))
    setStatus(`已贴合「${candidateName(c)}」：${c.fieldType === "photo" ? "图片" : "文本"}${c.column ? `，绑定列「${c.column}」` : ""}`)
  }

  const buildFieldFromCandidate = (c: LoadCandidate, existing: BatchTemplateField[]): BatchTemplateField => {
    const r = candidateRect(c, template.widthMm)
    return clampFieldToPage({
      ...createField(c.fieldType, template, existing),
      label: uniqueFieldLabel(candidateName(c), existing, ""),
      xMm: r.x, yMm: r.y, wMm: r.w, hMm: r.h,
      ...(c.fieldType === "text" && c.font ? { fontFamily: c.font.css, fontSizePt: c.pt || 11 } : {}),
    }, template)
  }

  const placeIntoSlot = (c: LoadCandidate) => {
    if (selected) {
      fitFieldToCandidate(selected.id, c)
      return
    }
    const field = buildFieldFromCandidate(c, template.fields)
    setTemplate((t) => ({ ...t, fields: [...t.fields, field] }))
    if (c.column) bindCandidateColumn(field.key, c.fieldType, c.column)
    setPlacedByCandidate((m) => ({ ...m, [c.id]: field.id }))
    selectOnly(field.id)
    setStatus(`已在「${candidateName(c)}」新建${c.fieldType === "photo" ? "照片" : "文字"}字段${c.column ? `并绑定列「${c.column}」` : ""}`)
  }

  const setCandidateType = (id: string, type: BatchFieldType) => {
    setCandidates((prev) => prev.map((c) => (c.id === id ? { ...c, fieldType: type } : c)))
    const fieldId = placedByCandidate[id]
    const f = fieldId ? template.fields.find((x) => x.id === fieldId) : null
    if (!f) return
    updateField(f.id, { type })
    const c = candidates.find((x) => x.id === id)
    if (c?.column) bindCandidateColumn(f.key, type, c.column)
  }

  const setCandidateColumn = (id: string, col: string) => {
    setCandidates((prev) => prev.map((c) => (c.id === id ? { ...c, column: col || null } : c)))
    const c = candidates.find((x) => x.id === id)
    const fieldId = placedByCandidate[id]
    const f = fieldId ? template.fields.find((x) => x.id === fieldId) : null
    if (f && col) bindCandidateColumn(f.key, c?.fieldType ?? f.type, col)
  }

  const setCandidateTarget = (id: string, fieldId: string) => {
    setCandidates((prev) => prev.map((c) => (c.id === id ? { ...c, targetId: fieldId || null } : c)))
  }

  const adoptCreate = (c: LoadCandidate) => {
    const field = buildFieldFromCandidate(c, template.fields)
    setTemplate((t) => ({ ...t, fields: [...t.fields, field] }))
    if (c.column) bindCandidateColumn(field.key, c.fieldType, c.column)
    setPlacedByCandidate((m) => ({ ...m, [c.id]: field.id }))
    selectNone()
    setStatus(`已按「${candidateName(c)}」建${c.fieldType === "photo" ? "照片" : "文字"}字段${c.column ? `并绑定列「${c.column}」` : "：到数据页绑定列"}`)
  }

  const adoptBind = (c: LoadCandidate) => {
    const target = c.targetId ? template.fields.find((f) => f.id === c.targetId) : null
    if (!target || !c.column) return
    fitFieldToCandidate(target.id, c)
    setStatus(`已把「${fieldLabel(target)}」绑定到「${candidateName(c)}」并贴合：列「${c.column}」`)
  }

  /** 一键：有列建议（高置信）的候选按阅读顺序生成字段并绑定；其余留候选手动处理。 */
  const adoptAll = () => {
    const confident = candidates.filter((c) => c.column)
    if (!confident.length) return
    let fields = [...template.fields]
    const created: Array<{ c: LoadCandidate; f: BatchTemplateField }> = []
    for (const c of confident) {
      const f = buildFieldFromCandidate(c, fields)
      fields = [...fields, f]
      created.push({ c, f })
    }
    setTemplate((t) => ({ ...t, fields }))
    const nextColumn = { ...columnMap }
    const nextPhoto = { ...photoFieldMap }
    const placed = { ...placedByCandidate }
    for (const { c, f } of created) {
      placed[c.id] = f.id
      if (!c.column) continue
      if (c.fieldType === "photo") nextPhoto[f.key] = c.column
      else nextColumn[f.key] = c.column
    }
    setColumnMap(nextColumn)
    setPhotoFieldMap(nextPhoto)
    setPlacedByCandidate(placed)
    if (dataTable) rebuildRecords(dataTable, photos, nextColumn, photoPatterns, photoColumn, nextPhoto)
    setCandidates((prev) => prev.filter((c) => !c.column))
    selectNone()
    setStatus(`已按阅读顺序生成 ${created.length} 个字段并绑定列；无列建议的候选保留手动处理`)
  }

  const onBackgroundFile = async (file: File | undefined) => {
    if (!file) return
    const url = URL.createObjectURL(file)
    try {
      const [image, dpiInfo] = await Promise.all([
        loadImage(url),
        readImageDpi(file).catch(() => ({ dpi: null, source: null })),
      ])
      const dpi = dpiInfo.dpi ?? FALLBACK_DPI
      const widthMm = Math.min(MAX_TEMPLATE_MM, Math.max(MIN_TEMPLATE_MM, pxToMm(image.naturalWidth, dpi)))
      const heightMm = Math.min(MAX_TEMPLATE_MM, Math.max(MIN_TEMPLATE_MM, pxToMm(image.naturalHeight, dpi)))
      setBackground({
        blob: file, url, image,
        width: image.naturalWidth, height: image.naturalHeight,
        dpi, dpiFromFile: dpiInfo.dpi != null,
      })
      setCandidates([])
      setPlacedByCandidate({})
      setTemplate((t) => {
        const next = { ...t, widthMm, heightMm }
        return { ...next, fields: t.fields.map((f) => clampFieldToPage(f, next)) }
      })
      setStarted(true)
      setInspectorTab("template")
      selectNone()
      setStatus(`已按底图识别模板 ${widthMm}×${heightMm}mm（${dpi}dpi${dpiInfo.dpi == null ? "，文件未标 DPI，按 300dpi 估算" : ""}）`)
    } catch {
      URL.revokeObjectURL(url)
      setStatus("底图读取失败")
    }
  }

  const acceptBackgroundFile = (file: File | undefined) => {
    if (!file) return
    const byType = /^image\/(png|jpeg|webp)$/.test(file.type)
    const byName = /\.(png|jpe?g|webp)$/i.test(file.name)
    if (!byType && !byName) {
      setStatus("模板底图只支持 PNG / JPG")
      return
    }
    void onBackgroundFile(file)
  }

  const onSamplePhoto = async (file: File | undefined) => {
    if (!file) return
    const url = URL.createObjectURL(file)
    try {
      const image = await loadImage(url)
      setSamplePhoto({ url, image, name: file.name })
      setStatus("样例照片已载入，所有照片字段先共用这一张")
    } catch {
      URL.revokeObjectURL(url)
      setStatus("样例照片读取失败")
    }
  }

  const onDataFile = async (file: File | undefined) => {
    if (!file) return
    try {
      const table = await parseTableFile(file)
      if (!table.columns.length) { setStatus("名单没有可读的表头"); return }
      const auto = autoMapFields(template.fields, table.columns)
      const map = auto.textMap
      const patterns = defaultPhotoPatterns(map, table.columns)
      const photoCols = table.columns.filter((c) => /照片|图片|photo|image|头像|正面|背面/i.test(c))
      const photoCol = photoCols[0] ?? ""
      const initialPhotoMap = auto.photoMap
      manualPhotosRef.current.clear()
      setDataTable(table)
      setDataFileName(file.name)
      setColumnMap(map)
      setPhotoPatterns(patterns)
      setPhotoColumn(photoCol)
      setPhotoFieldMap(initialPhotoMap)
      setInspectorTab("data")
      rebuildRecords(table, photos, map, patterns, photoCol, initialPhotoMap)
      setStatus(`名单 ${table.rows.length} 条 · ${table.columns.length} 列`)
    } catch {
      setStatus("名单解析失败：请确认是 Excel/CSV")
    }
  }

  const onPhotoFolder = (files: FileList | null) => {
    const list = Array.from(files ?? [])
      .filter((f) => /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name))
      .map((f) => ({ name: f.name, file: f }))
    if (!list.length) { setStatus("文件夹里没有照片"); return }
    setPhotos(list)
    if (dataTable) rebuildRecords(dataTable, list, columnMap, photoPatterns, photoColumn, photoFieldMap)
    setStatus(`${list.length} 张照片已载入`)
  }

  const updateMapping = (key: string, col: string) => {
    const next = { ...columnMap, [key]: col }
    setColumnMap(next)
    if (dataTable) rebuildRecords(dataTable, photos, next, photoPatterns, photoColumn, photoFieldMap)
  }

  const updatePhotoColumn = (col: string) => {
    setPhotoColumn(col)
    if (dataTable) rebuildRecords(dataTable, photos, columnMap, photoPatterns, col, photoFieldMap)
  }

  const applyDefaultPatterns = () => {
    if (!dataTable) return
    const patterns = defaultPhotoPatterns(columnMap, dataTable.columns)
    setPhotoPatterns(patterns)
    rebuildRecords(dataTable, photos, columnMap, patterns, photoColumn, photoFieldMap)
  }

  const applyPhotoRules = () => {
    if (dataTable) rebuildRecords(dataTable, photos, columnMap, photoPatterns, photoColumn, photoFieldMap)
  }

  const updatePhotoFieldMapping = (fieldKey: string, column: string) => {
    const next = { ...photoFieldMap, [fieldKey]: column }
    setPhotoFieldMap(next)
    if (dataTable) rebuildRecords(dataTable, photos, columnMap, photoPatterns, photoColumn, next)
  }

  const clearBatchData = () => {
    revokeRecordUrls()
    manualPhotosRef.current.clear()
    setDataTable(null)
    setDataFileName(null)
    setPhotos([])
    setRecords([])
    setSelectedRecordId(null)
    setColumnMap({})
    setPhotoPatterns("")
    setPhotoColumn("")
    setPhotoFieldMap({})
    setAdvancedOpen(false)
    setStatus("已清空批量数据")
  }

  const assignRecordFieldPhoto = (recordId: string, fieldKey: string, photo: PhotoFile) => {
    manualPhotosRef.current.set(`${recordId}:${fieldKey}`, photo)
    if (dataTable) rebuildRecords(dataTable, photos, columnMap, photoPatterns, photoColumn, photoFieldMap)
    const field = template.fields.find((f) => f.key === fieldKey)
    setStatus(`已给「${field ? fieldLabel(field) : fieldKey}」指定：${photo.name}`)
  }

  const assignRecordPhoto = (recordId: string, photo: PhotoFile) => {
    const rec = records.find((r) => r.id === recordId)
    const key = rec?.photoIssues[0]?.key ?? template.fields.find((f) => f.type === "photo")?.key
    if (key) assignRecordFieldPhoto(recordId, key, photo)
  }

  const onRecordPhotoFile = (file: File | undefined) => {
    if (!file || !selectedRecord) return
    assignRecordPhoto(selectedRecord.id, { name: file.name, file })
  }

  const onRecordFieldPhotoFile = (recordId: string, fieldKey: string, file: File | undefined) => {
    if (!file) return
    assignRecordFieldPhoto(recordId, fieldKey, { name: file.name, file })
  }

  const exportDataSheet = () => {
    if (!template.fields.length) return
    const rows = records.map((rec) => {
      const row: Record<string, string> = {}
      for (const f of template.fields) {
        if (f.type === "text") {
          const col = columnMap[f.key] ?? f.key
          row[f.key] = rec.values[col] ?? ""
        } else {
          const col = photoFieldMap[f.key] ?? ""
          row[f.key] = (col ? rec.values[col] ?? "" : "") || rec.photos[f.key]?.photo?.name || ""
        }
      }
      return row
    })
    const data = buildDataSheet(template, rows)
    const blob = new Blob([data], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "")
    a.href = url
    a.download = `${(template.name || "批量套打").replace(/[\\/:*?"<>|]/g, "_")}-数据表-${stamp}.xlsx`
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 5000)
    setStatus(records.length ? "已导出当前数据表" : "已导出空白数据表")
  }

  const stepRecord = (delta: number) => {
    if (!records.length) return
    const idx = selectedRecordId ? records.findIndex((r) => r.id === selectedRecordId) : -1
    if (idx < 0) { setSelectedRecordId(records[0].id); return }
    const next = Math.max(0, Math.min(records.length - 1, idx + delta))
    setSelectedRecordId(records[next].id)
  }

  const recordStatusLabel = (s: BatchRecord["status"]) =>
    s === "ready" ? "就绪" : s === "ambiguous" ? "多张候选" : "缺照片"

  const saveTemplate = async () => {
    try {
      await saveStoredTemplate(template, background?.blob ?? null)
      await refreshLibrary()
      setStatus("模板已保存到本机")
    } catch {
      setStatus("模板保存失败")
    }
  }

  const loadStored = async (id: string) => {
    if (!id) return
    try {
      const rec = await getStoredTemplate(id)
      if (!rec) { setStatus("模板不存在"); return }
      setTemplate(normalizeFieldKeys(rec.template))
      setPhotoFieldMap({})
      manualPhotosRef.current.clear()
      selectNone()
      if (rec.background) {
        const url = URL.createObjectURL(rec.background)
        const [image, dpiInfo] = await Promise.all([
          loadImage(url),
          readImageDpi(rec.background).catch(() => ({ dpi: null, source: null })),
        ])
        const dpi = dpiInfo.dpi ?? FALLBACK_DPI
        setBackground({
          blob: rec.background, url, image,
          width: image.naturalWidth, height: image.naturalHeight,
          dpi, dpiFromFile: dpiInfo.dpi != null,
        })
      } else {
        setBackground(null)
      }
      setStarted(true)
      setStatus(`已载入「${rec.name}」`)
    } catch {
      setStatus("模板载入失败")
    }
  }

  const removeStored = async (id: string) => {
    try {
      await deleteStoredTemplate(id)
      await refreshLibrary()
      setStatus("模板已删除")
    } catch {
      setStatus("模板删除失败")
    }
  }

  const newTemplate = () => {
    setTemplate(createTemplate())
    selectNone()
    setBackground(null)
    setPhotoFieldMap({})
    manualPhotosRef.current.clear()
    setStarted(true)
    setStatus("已新建空白模板")
  }

  const loadRecordPhotoImages = async (rec: BatchRecord) => {
    const entries = await Promise.all(template.fields.filter((f) => f.type === "photo").map(async (f) => {
      const url = rec.photos[f.key]?.photo?.url
      return [f.key, url ? await loadImage(url) : null] as const
    }))
    return Object.fromEntries(entries) as Record<string, HTMLImageElement | null>
  }

  const exportPng = async () => {
    if (exporting) return
    setExporting(true)
    try {
      const photosByKey = selectedRecord ? await loadRecordPhotoImages(selectedRecord) : undefined
      const photoImage = selectedRecord ? null : samplePhoto?.image ?? null
      const blob = await renderTemplatePng(template, background?.image ?? null, previewValues, photoImage, photosByKey)
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      const base = selectedRecord
        ? `${labelOf(selectedRecord, selectedRecordIndex)}-${template.name || "批量套打"}`
        : template.name || "批量套打"
      a.download = `${base.replace(/[\\/:*?"<>|]/g, "_")}-${template.widthMm}x${template.heightMm}mm-300dpi.png`
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 5000)
      setStatus("已导出 300dpi PNG")
    } catch {
      setStatus("导出失败")
    } finally {
      setExporting(false)
    }
  }

  const zoomAt = (next: number, clientX: number, clientY: number) => {
    const clamped = Math.max(0.2, Math.min(6, next))
    const page = pageRef.current
    const stage = stageRef.current
    if (!page || !stage) {
      setZoom(clamped)
      return
    }
    const rect = page.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) {
      setZoom(clamped)
      return
    }
    zoomAnchorRef.current = {
      fx: (clientX - rect.left) / rect.width,
      fy: (clientY - rect.top) / rect.height,
      clientX,
      clientY,
    }
    setZoom(clamped)
  }

  const zoomToCenter = (next: number) => {
    const stage = stageRef.current
    if (!stage) {
      setZoom(Math.max(0.2, Math.min(6, next)))
      return
    }
    const rect = stage.getBoundingClientRect()
    zoomAt(next, rect.left + stage.clientWidth / 2, rect.top + stage.clientHeight / 2)
  }

  const stepZoom = (factor: number) => zoomToCenter(zoomRef.current * factor)

  useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current
    if (!anchor) return
    zoomAnchorRef.current = null
    const stage = stageRef.current
    const page = pageRef.current
    if (!stage || !page) return
    const rect = page.getBoundingClientRect()
    const targetX = rect.left + anchor.fx * rect.width
    const targetY = rect.top + anchor.fy * rect.height
    stage.scrollLeft += targetX - anchor.clientX
    stage.scrollTop += targetY - anchor.clientY
  }, [zoom])

  useEffect(() => {
    if (!started || viewMode !== "item") return
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (e: WheelEvent) => {
      if (!e.deltaY && !e.deltaX) return
      e.preventDefault()
      const factor = Math.exp(-e.deltaY * 0.0015)
      zoomAt(zoomRef.current * factor, e.clientX, e.clientY)
    }
    stage.addEventListener("wheel", onWheel, { passive: false })
    return () => stage.removeEventListener("wheel", onWheel)
  }, [started, viewMode])

  const startPan = (e: ReactPointerEvent) => {
    if (e.button !== 1) return
    e.preventDefault()
    const stage = stageRef.current
    if (!stage) return
    panRef.current = { x: e.clientX, y: e.clientY, left: stage.scrollLeft, top: stage.scrollTop }
    setPanning(true)
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId) } catch { /* noop */ }
  }

  const movePan = (e: ReactPointerEvent) => {
    const p = panRef.current
    const stage = stageRef.current
    if (!p || !stage) return
    stage.scrollLeft = p.left - (e.clientX - p.x)
    stage.scrollTop = p.top - (e.clientY - p.y)
  }

  const endPan = (e: ReactPointerEvent) => {
    if (!panRef.current) return
    panRef.current = null
    setPanning(false)
    try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId) } catch { /* noop */ }
  }

  const recordValues = (r: BatchRecord) => {
    const out: Record<string, string> = {}
    for (const f of template.fields) {
      if (f.type !== "text") continue
      out[f.key] = r.values[columnMap[f.key] ?? f.key] ?? ""
    }
    return out
  }

  const loadPhotosRef = useRef(loadRecordPhotoImages)
  loadPhotosRef.current = loadRecordPhotoImages

  useEffect(() => {
    if (viewMode !== "sheet" || !plan || plan.error || plan.sheets === 0) {
      setSheetPreviewBusy(false)
      return
    }
    let cancelled = false
    setSheetPreviewBusy(true)
    setSheetPreviewError(null)
    const run = async () => {
      try {
        const items = await Promise.all(plan.slots.map(async (_slot, i) => {
          const rec = records[sheetIndex * plan.perSheet + i]
          if (!rec) return null
          const images = await loadPhotosRef.current(rec)
          return renderTemplateCanvas(template, background?.image ?? null, recordValues(rec), null, images, { dpi: SHEET_PREVIEW_DPI })
        }))
        if (cancelled) return
        const canvas = composeSheetCanvas(plan, items, cropMarks, SHEET_PREVIEW_DPI)
        const blob = await canvasToPngBlob(canvas)
        if (cancelled) return
        const url = URL.createObjectURL(blob)
        const old = sheetPreviewUrlRef.current
        sheetPreviewUrlRef.current = url
        setSheetPreview({ url, sheetIndex, paperW: plan.paperWmm, paperH: plan.paperHmm })
        if (old) URL.revokeObjectURL(old)
      } catch (err) {
        if (!cancelled) setSheetPreviewError(err instanceof Error ? err.message : "成品预览生成失败")
      } finally {
        if (!cancelled) setSheetPreviewBusy(false)
      }
    }
    void run()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode, sheetIndex, plan, template, records, background, cropMarks, columnMap])

  useEffect(() => () => {
    if (sheetPreviewUrlRef.current) URL.revokeObjectURL(sheetPreviewUrlRef.current)
  }, [])

  const exportSheetPdf = async () => {
    if (exportingSheets || !plan || plan.error || plan.sheets === 0) return
    setExportingSheets(true)
    try {
      const handles: string[] = []
      for (let s = 0; s < plan.sheets; s += 1) {
        setStatus(`正在拼版 ${s + 1}/${plan.sheets}…`)
        const start = s * plan.perSheet
        const items = await Promise.all(plan.slots.map(async (_slot, i) => {
          const rec = records[start + i]
          if (!rec) return null
          const images = await loadRecordPhotoImages(rec)
          return renderTemplateCanvas(template, background?.image ?? null, recordValues(rec), null, images)
        }))
        const canvas = composeSheetCanvas(plan, items, cropMarks)
        const blob = await canvasToPngBlob(canvas)
        const up = await kernelClient.uploadImage(new File([blob], `sheet-${s + 1}.png`, { type: "image/png" }), { module: "docscan" })
        if (!up.ok) throw new Error(up.error.message)
        handles.push(up.data.id)
      }
      setStatus("正在写 PDF…")
      const filename = `${(template.name || "批量套打").replace(/[\\/:*?"<>|]/g, "_")}-${paper.label}-${plan.sheets}版.pdf`
      const res = await kernelClient.invoke<ExportSheetsResponse>(CAP_EXPORT_SHEETS, {
        images: handles,
        layout: { page_mm: [plan.paperWmm, plan.paperHmm], filename },
      })
      if (!res.ok) throw new Error(res.error.message)
      const url = artifactDownloadUrl(res.data.result)
      if (!url) throw new Error("PDF 地址为空")
      const a = document.createElement("a")
      a.href = url
      a.download = res.data.filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      setStatus(`已导出 ${res.data.pages} 版 PDF`)
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "拼版导出失败")
    } finally {
      setExportingSheets(false)
    }
  }

  const openSheetView = () => {
    setViewMode("sheet")
    selectNone()
    setInspectorTab("impose")
  }

  const openItemView = () => {
    setViewMode("item")
    if (inspectorTab === "impose") setInspectorTab(dataTable ? "data" : "template")
  }

  return (
    <V17Shell
      variant="batch"
      idle={batchIdle}
      eyebrow="本批文件 · 批量套打"
      title={batchIdle ? "批量套打" : template.name || "批量套打"}
      badge={batchIdle ? <span className="pill soft">模板 / 名单 / 拼版</span> : <span className="pill soft">{template.fields.length} 字段</span>}
      status={
        <V17Statusbar
          left={batchIdle ? <span>模板尺寸由底图自动识别</span> : <span><b>{template.widthMm}×{template.heightMm}</b> mm · 出血 {template.bleedMm}mm</span>}
          center={<><Icon name="i-lock" /><span>本机处理</span><i className="sep" /><span>不上传</span></>}
          right={<span>{status ?? (batchIdle ? "等待导入模板" : "模板编辑")}</span>}
        />
      }
    >
      <input ref={bgInputRef} className="v17-batch-bg-input" type="file" accept="image/png,image/jpeg,image/webp" hidden
        onChange={(e) => { acceptBackgroundFile(e.target.files?.[0]); e.currentTarget.value = "" }} />
      {renameState ? (
        <input
          className="v17-batch-rename"
          style={{ left: renameState.left, top: renameState.top }}
          value={renameState.value}
          autoFocus
          aria-label="字段名"
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setRenameState((cur) => (cur ? { ...cur, value: e.target.value } : cur))}
          onBlur={commitInlineRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur() }
            else if (e.key === "Escape") { e.preventDefault(); renameCancelRef.current = true; setRenameState(null) }
          }}
        />
      ) : null}
      {menu ? (
        <div
          className="v17-batch-menu"
          style={{ left: menu.x, top: menu.y }}
          role="menu"
          aria-label={menu.target === "field" ? "字段操作" : "画布操作"}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {menu.target === "field" && selectedFields.length ? (
            <>
              <div className="v17-batch-menu-head">
                {selectedFields.length > 1 ? `已选 ${selectedFields.length} 个字段` : `${fieldLabel(selectedFields[0])}`}
                {selectedFields.length === 1 ? <em>{selectedFields[0].key}</em> : null}
              </div>
              {selectedFields.length === 1 ? (
                <button type="button" role="menuitem" onClick={() => { setMenu(null); startRename(selectedFields[0]) }}><Icon name="i-pencil" />重命名</button>
              ) : null}
              <button type="button" role="menuitem" onClick={() => { setMenu(null); duplicateSelected() }}><Icon name="i-copy" />复制</button>
              <button type="button" role="menuitem" className="is-danger" onClick={() => { const ids = [...selectedIds]; setMenu(null); deleteFieldIds(ids) }}><Icon name="i-trash" />删除</button>
              {selectedFields.length > 1 ? (
                <div className="v17-batch-menu-align">
                  {([
                    ["left", "左"], ["hcenter", "水平中"], ["right", "右"],
                    ["top", "上"], ["vcenter", "垂直中"], ["bottom", "下"],
                  ] as Array<[AlignMode, string]>).map(([mode, label]) => (
                    <button key={mode} type="button" role="menuitem" onClick={() => { alignSelected(mode); setMenu(null) }}><Icon name={ALIGN_ICONS[mode]} />{label}</button>
                  ))}
                  {selectedFields.length >= 3 ? (
                    <>
                      <button type="button" role="menuitem" onClick={() => { distributeSelected("h"); setMenu(null) }}><Icon name="i-distribute-h" />水平等距</button>
                      <button type="button" role="menuitem" onClick={() => { distributeSelected("v"); setMenu(null) }}><Icon name="i-distribute-v" />垂直等距</button>
                    </>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : (
            <>
              <button type="button" role="menuitem" onClick={() => { selectAllFields(); setMenu(null) }}>全选</button>
              <button type="button" role="menuitem" onClick={() => { fitZoom(); setMenu(null) }}>适应画布</button>
              <button type="button" role="menuitem" onClick={() => { zoomToCenter(1); setMenu(null) }}>100%</button>
            </>
          )}
        </div>
      ) : null}
      {undoDelete ? (
        <div className="v17-undo-toast" role="status" aria-live="polite">
          <span className="v17-undo-toast-text">已删除 {undoDelete.items.length} 个字段</span>
          <button type="button" onClick={undoDeleteFields}>撤销 <kbd>Ctrl+Z</kbd></button>
        </div>
      ) : null}
      {batchIdle ? (
        <section
          className="v17-idle-landing v17-batch-landing"
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("Files")) {
              e.preventDefault()
              setLandingDrag(true)
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setLandingDrag(false)
          }}
          onDrop={(e) => {
            e.preventDefault()
            setLandingDrag(false)
            acceptBackgroundFile(e.dataTransfer.files?.[0])
          }}
        >
          {landingDrag ? (
            <div className="v17-drop-overlay" aria-hidden="true">
              <div className="v17-drop-card"><Icon name="i-plus" /><b>松手导入模板底图</b></div>
            </div>
          ) : null}
          <div className="v17-idle-card">
            <span className="v17-idle-icon"><Icon name="i-batch" /></span>
            <h2>拖入模板底图，开始批量套打</h2>
            <p>从 CDR / PS / AI 导出 PNG/JPG，自动识别尺寸；Excel + 照片批量出图，自动拼版出 PDF。</p>
            <div className="v17-idle-actions">
              <button className="btn-confirm" type="button" onClick={() => bgInputRef.current?.click()}>
                <Icon name="i-plus" /><span>导入模板底图</span>
              </button>
              <button className="v17-idle-folder" type="button" onClick={() => { setStarted(true); setStatus("白底模板：直接加文字/照片字段") }}>
                <Icon name="i-files" /><span>白底开始</span>
              </button>
            </div>
            {library.length ? (
              <div className="v17-idle-spec">
                <span>模板</span>
                <select aria-label="从模板库选择" defaultValue=""
                  onChange={(e) => { const id = e.target.value; e.currentTarget.value = ""; if (id) void loadStored(id) }}>
                  <option value="">从模板库选择…</option>
                  {library.map((r) => (
                    <option key={r.id} value={r.id}>{r.name} · {r.widthMm}×{r.heightMm}mm</option>
                  ))}
                </select>
              </div>
            ) : null}
            <p className="v17-batch-idle-note">底图没有 DPI 信息时按 300dpi 估算；模板尺寸导入后可手改。</p>
          </div>
        </section>
      ) : (
      <>
      <aside className="file-pane v17-batch-files">
        <div className="v17-batch-scroll">
          <div className="v17-batch-sec">
            <div className="v17-batch-sec-head">
              <span className="v17-batch-sec-title"><Icon name="i-table" /><h3>本批数据</h3></span>
              {records.length ? <span className="v17-batch-count">{records.length} 条</span> : null}
            </div>
            {records.length ? (
              <>
                <div className="v17-batch-data-sum">
                  <span>{records.filter((r) => r.status === "ready").length} 就绪</span>
                  <span>{records.filter((r) => r.status !== "ready").length} 异常</span>
                </div>
                <div className="v17-batch-records">
                  {records.map((r, i) => (
                    <button
                      key={r.id}
                      type="button"
                      className={`v17-batch-record${r.id === selectedRecordId ? " is-on" : ""}`}
                      onClick={() => setSelectedRecordId(r.id)}
                    >
                      <RecordAvatar photoUrl={r.photo?.url} label={labelOf(r, i)} status={r.status} />
                      <b>{labelOf(r, i)}</b>
                      <em>{recordStatusLabel(r.status)}</em>
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <p className="v17-batch-note">还没有批量数据；到「数据」页导入。</p>
            )}
          </div>
          <div className="v17-batch-sec">
            <div className="v17-batch-sec-head">
              <span className="v17-batch-sec-title"><Icon name="i-store" /><h3>模板库</h3></span>
              <V17Button variant="secondary" size="sm" icon={<Icon name="i-plus" />} onClick={newTemplate}>新建</V17Button>
            </div>
            <div className="v17-batch-lib">
              {library.length === 0 ? (
                <p className="v17-batch-note">还没有保存的模板。</p>
              ) : library.map((rec) => (
                <div key={rec.id} className={`v17-batch-tpl${rec.id === template.id ? " is-on" : ""}`}>
                  <button type="button" className="v17-batch-tpl-main" onClick={() => void loadStored(rec.id)}>
                    <TemplateThumb background={rec.background} />
                    <span className="v17-batch-tpl-meta">
                      <b>{rec.name}</b>
                      <span>{rec.widthMm}×{rec.heightMm}mm · {rec.fieldCount} 字段</span>
                    </span>
                  </button>
                  <button type="button" className="v17-batch-tpl-del" aria-label={`删除 ${rec.name}`} title="删除模板" onClick={() => void removeStored(rec.id)}>
                    <Icon name="i-close" />
                  </button>
                </div>
              ))}
            </div>
          </div>
          <p className="v17-batch-note">模板存本机；底图支持 PNG/JPG。</p>
        </div>
      </aside>

      <section className="preview-pane v17-batch-preview">
        <div className="v17-batch-toolbar">
          <div className="v17-batch-tool-left">
            <div className="v17-batch-viewseg" role="group" aria-label="单件与拼版视图">
              <button type="button" className={viewMode === "item" ? "is-on" : ""} onClick={openItemView}><Icon name="i-sheet" />单件</button>
              <button type="button" className={viewMode === "sheet" ? "is-on" : ""} onClick={openSheetView}><Icon name="i-grid" />拼版</button>
            </div>
            {viewMode === "item" ? (
              <>
                <V17Button variant="secondary" size="sm" icon={<Icon name="i-image" />} onClick={() => bgInputRef.current?.click()}>{background ? "更换底图" : "导入底图"}</V17Button>
                <V17Button variant="primary" size="sm" icon={<Icon name="i-text" />} onClick={() => addField("text")}>文字</V17Button>
                <V17Button variant="secondary" size="sm" icon={<Icon name="i-image" />} onClick={() => addField("photo")}>照片</V17Button>
                <button
                  type="button"
                  className={`v17-batch-magnet${snapOn ? " is-on" : ""}`}
                  aria-pressed={snapOn}
                  title={snapOn ? "智能参考线：开 — 拖拽自动吸附并显示毫米数值；按住 Alt 临时关闭" : "智能参考线：关 — 点击开启磁吸"}
                  onClick={toggleSnap}
                >
                  <Icon name="i-magnet" />磁吸
                </button>
                <button
                  type="button"
                  className="v17-batch-detect"
                  disabled={!background || detectBusy}
                  title={background ? "识别底图载入点：填空线/表格格/空白框 + 标签 OCR，给出类别/列/字体建议" : "先导入底图再识别载入点"}
                  onClick={() => void runDetect()}
                >
                  <Icon name="i-slots" />{detectBusy ? "识别中…" : "识别"}
                </button>
                {candidates.length ? (
                  <button type="button" className="v17-batch-detect" title="清除载入点候选" onClick={clearDetect}>
                    <Icon name="i-close" />清除
                  </button>
                ) : null}
                <span className="v17-batch-hint" title="底图可拖入；拖字段移动，四边/四角缩放，顶部圆点旋转；双击字段改名">底图可拖入；拖字段移动，四边/四角缩放，顶部圆点旋转；双击字段改名</span>
              </>
            ) : (
              <span className="v17-batch-hint">
                {plan?.error ?? `自动排 ${plan?.rows ?? 0}×${plan?.cols ?? 0} · ${plan?.perSheet ?? 0} 张/版`}
              </span>
            )}
          </div>
          {viewMode === "item" ? (
            <>
              {records.length ? (
                <div className="v17-batch-recordsnav">
                  <button type="button" aria-label="上一条" onClick={() => stepRecord(-1)}>‹</button>
                  <select value={selectedRecordId ?? ""} onChange={(e) => setSelectedRecordId(e.target.value || null)} aria-label="选择预览记录">
                    <option value="">样例数据</option>
                    {records.map((r, i) => (
                      <option key={r.id} value={r.id}>{`${i + 1}. ${labelOf(r, i)} · ${recordStatusLabel(r.status)}`}</option>
                    ))}
                  </select>
                  <span>{selectedRecord ? `${selectedRecordIndex + 1}/${records.length}` : `样例 / ${records.length}`}</span>
                  <button type="button" aria-label="下一条" onClick={() => stepRecord(1)}>›</button>
                </div>
              ) : null}
              <div className="v17-batch-zoom">
                <button type="button" aria-label="缩小" onClick={() => stepZoom(1 / 1.25)}>−</button>
                <b>{Math.round(zoom * 100)}%</b>
                <button type="button" aria-label="放大" onClick={() => stepZoom(1.25)}>+</button>
                <button type="button" onClick={fitZoom}><Icon name="i-corners" />适应</button>
                <button type="button" onClick={() => zoomToCenter(1)}>100%</button>
              </div>
            </>
          ) : (
            <div className="v17-batch-sheet-tools">
              <div className="v17-batch-sheetnav">
                <button type="button" aria-label="上一版" disabled={sheetIndex <= 0} onClick={() => setSheetIndex((i) => Math.max(0, i - 1))}>‹</button>
                <span>第 {Math.min(sheetIndex + 1, Math.max(1, plan?.sheets ?? 1))}/{Math.max(1, plan?.sheets ?? 0)} 版</span>
                <button type="button" aria-label="下一版" disabled={sheetIndex >= Math.max(1, plan?.sheets ?? 1) - 1} onClick={() => setSheetIndex((i) => Math.min(Math.max(0, (plan?.sheets ?? 1) - 1), i + 1))}>›</button>
              </div>
              <div className="v17-batch-zoom">
                <button type="button" aria-label="缩小拼版" onClick={() => stepSheetZoom(1 / 1.25)}>−</button>
                <b>{Math.round(sheetZoom * 100)}%</b>
                <button type="button" aria-label="放大拼版" onClick={() => stepSheetZoom(1.25)}>+</button>
                <button type="button" onClick={fitSheet}><Icon name="i-corners" />适应</button>
                <button type="button" onClick={() => sheetZoomToCenter(1)}>100%</button>
              </div>
            </div>
          )}
        </div>
        {viewMode === "sheet" ? (
          <div
            className={`v17-batch-sheet-stage${sheetPanning ? " is-panning" : ""}`}
            ref={sheetStageRef}
            onPointerDown={startSheetPan}
            onPointerMove={moveSheetPan}
            onPointerUp={endSheetPan}
            onPointerCancel={endSheetPan}
            onAuxClick={(e) => e.preventDefault()}
          >
            {plan && !plan.error && plan.sheets > 0 ? (
              <div className="v17-batch-sheet-space" style={{ width: `${sheetCssW + CANVAS_PAD * 2}px`, height: `${sheetCssH + CANVAS_PAD * 2}px` }}>
                <div className="v17-batch-sheet-scaler" style={{ width: `${sheetCssW}px`, height: `${sheetCssH}px` }}>
                  <div className="v17-batch-sheet is-product" style={{
                    width: `${plan.paperWmm}mm`,
                    height: `${plan.paperHmm}mm`,
                    transform: `scale(${sheetZoom})`,
                    transformOrigin: "top left",
                  }}>
                    {sheetPreviewReady ? (
                      <img className="v17-batch-sheet-img" src={sheetPreview.url} alt="" draggable={false} />
                    ) : (
                      <div className="v17-batch-sheet-loading" style={{ fontSize: `${sheetCaptionPx}px` }}>{sheetPreviewError ?? (sheetPreviewBusy ? "正在生成成品预览…" : "暂无预览")}</div>
                    )}
                    {plan.slots.map((slot, i) => {
                      const recordIndex = sheetIndex * plan.perSheet + i
                      const rec = records[recordIndex]
                      return (
                        <div
                          key={i}
                          className={`v17-batch-slot${rec ? "" : " is-empty"}${rec && rec.status !== "ready" ? " is-exc" : ""}`}
                          style={{
                            left: `${(slot.xMm / plan.paperWmm) * 100}%`,
                            top: `${(slot.yMm / plan.paperHmm) * 100}%`,
                            width: `${(slot.wMm / plan.paperWmm) * 100}%`,
                            height: `${(slot.hMm / plan.paperHmm) * 100}%`,
                          }}
                          title={rec ? `${labelOf(rec, recordIndex)} · ${recordStatusLabel(rec.status)}` : ""}
                        >
                          <b style={{ fontSize: `${slotIndexPx}px` }}>{recordIndex + 1}</b>
                          {rec ? <em style={{ fontSize: `${slotNamePx}px` }} title={recordStatusLabel(rec.status)}>{labelOf(rec, recordIndex)}{rec.status !== "ready" ? " · 异常" : ""}</em> : null}
                          {rec && rec.status !== "ready" ? (
                            <i className="v17-batch-sheet-exc"
                              style={{ width: `${sheetExcPx}px`, height: `${sheetExcPx}px`, fontSize: `${Math.max(8, sheetExcPx * 0.7)}px` }}
                              title={`${labelOf(rec, recordIndex)} · ${recordStatusLabel(rec.status)}`}>!</i>
                          ) : null}
                        </div>
                      )
                    })}
                    {sheetPreviewReady && sheetPreviewBusy ? (
                      <span className="v17-batch-sheet-busy" style={{ fontSize: `${sheetCaptionPx}px` }}>更新中…</span>
                    ) : null}
                    <span className="v17-batch-sheet-label" style={{ fontSize: `${sheetCaptionPx}px` }}>
                      {paper.label} · {plan.paperWmm > plan.paperHmm ? "横版" : "竖版"} · {plan.rows}×{plan.cols} · {plan.perSheet} 张/版
                    </span>
                  </div>
                </div>
              </div>
            ) : (
              <div className="v17-batch-sheet-empty">{plan?.error ?? "还没有可拼版的数据：先到「数据」导入名单"}</div>
            )}
          </div>
        ) : (
        <div
          className={`v17-batch-stage${panning ? " is-panning" : ""}`}
          ref={stageRef}
          onPointerDown={startPan}
          onPointerMove={movePan}
          onPointerUp={endPan}
          onPointerCancel={endPan}
          onAuxClick={(e) => e.preventDefault()}
        >
          <div className="v17-batch-space" style={{ width: `${pageCssW + CANVAS_PAD * 2}px`, height: `${pageCssH + CANVAS_PAD * 2}px` }}>
            <div className="v17-batch-page-scaler" style={{ width: `${pageCssW}px`, height: `${pageCssH}px` }}>
          <div
            ref={pageRef}
            className="v17-batch-page"
            style={{
              width: `${template.widthMm}mm`,
              height: `${template.heightMm}mm`,
              transform: `scale(${zoom})`,
              transformOrigin: "top left",
            }}
            onPointerDown={beginMarquee}
            onPointerMove={moveMarquee}
            onPointerUp={endMarquee}
            onPointerCancel={endMarquee}
            onContextMenu={openCanvasMenu}
            onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault() }}
            onDrop={(e) => {
              e.preventDefault()
              acceptBackgroundFile(e.dataTransfer.files?.[0])
            }}
          >
            {background ? (
              <img className="v17-batch-bg" src={background.url} alt="" draggable={false} />
            ) : template.fields.length === 0 ? (
              <button
                type="button"
                className="v17-batch-bg-empty"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => bgInputRef.current?.click()}
              >
                <Icon name="i-files" />
                <b>导入模板底图</b>
                <span>PNG / JPG · 自动识别模板尺寸</span>
                <em>点击选择，或把文件拖进画布</em>
              </button>
            ) : null}
            {candidates.map((c) => (
              <div
                key={c.id}
                className={c.kind === "label" ? "v17-batch-loadlabel" : "v17-batch-loadslot"}
                role="button"
                tabIndex={0}
                title={`${c.kind === "label" ? "标签" : SLOT_TYPE_LABEL[c.kind]}「${candidateName(c)}」 · ${c.fieldType === "photo" ? "图片" : "文本"}${c.column ? `·${c.column}` : ""} · 点击落位${selected ? `「${fieldLabel(selected)}」` : "新字段"}，拖拽自动贴合`}
                style={{
                  left: `${c.rect.x}mm`, top: `${c.rect.y}mm`, width: `${c.rect.w}mm`, height: `${c.rect.h}mm`,
                  borderWidth: `${1 / zoom}px`,
                }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => { e.stopPropagation(); placeIntoSlot(c) }}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); placeIntoSlot(c) } }}
              >
                <b style={{ fontSize: `${10 / zoom}px`, padding: `${1 / zoom}px ${4 / zoom}px`, borderRadius: `${3 / zoom}px` }}>
                  {c.kind === "label" ? c.labelText : `${c.fieldType === "photo" ? "图片" : "文本"}${c.column ? `·${c.column}` : ""}`}
                </b>
              </div>
            ))}
            {template.fields.map((f) => (
              <div
                key={f.id}
                data-field-id={f.id}
                className={`v17-batch-field${selectedIds.includes(f.id) ? " is-on" : ""} v17-batch-field--${f.type}`}
                style={{
                  left: `${f.xMm}mm`,
                  top: `${f.yMm}mm`,
                  width: `${f.wMm}mm`,
                  height: `${f.hMm}mm`,
                  opacity: f.opacity,
                  transform: f.rotationDeg ? `rotate(${f.rotationDeg}deg)` : undefined,
                }}
                onPointerDown={(e) => beginDrag(e, f, "move")}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onDoubleClick={(e) => openFieldRename(e, f)}
                onContextMenu={(e) => openFieldMenu(e, f)}
              >
                {f.type === "text" ? (
                  <div
                    className="v17-batch-text"
                    style={{
                      alignItems: f.valign === "middle" ? "center" : f.valign === "bottom" ? "flex-end" : "flex-start",
                    }}
                  >
                    {(() => {
                      const text = previewValues[f.key] ?? ""
                      const ghost = !selectedRecord && !text
                      return (
                        <span
                          className={ghost ? "is-ghost" : undefined}
                          style={{
                            fontFamily: f.fontFamily,
                            fontSize: `${f.fontSizePt}pt`,
                            fontWeight: ghost ? 500 : f.fontWeight,
                            color: ghost ? "rgba(75, 91, 86, 0.5)" : f.color,
                            lineHeight: f.lineHeight,
                            textAlign: f.align,
                          }}
                        >
                          {ghost ? fieldLabel(f) : text}
                        </span>
                      )
                    })()}
                  </div>
                ) : (
                  <div
                    className="v17-batch-photo"
                    style={{
                      borderRadius: (f.cornerStyle ?? "round") === "round" ? `${f.radiusMm}mm` : undefined,
                      clipPath: photoClipPath(f),
                    }}
                  >
                    {previewPhotoUrlFor(f.key) ? (
                      <img src={previewPhotoUrlFor(f.key) ?? undefined} alt="" draggable={false} style={{ objectFit: f.fit }} />
                    ) : (
                      <span className="v17-batch-photo-empty">
                        {selectedRecord ? `${fieldLabel(f)} · 缺照片` : fieldLabel(f)}
                        {!selectedRecord ? <em>双击改名<br />映射照片</em> : null}
                      </span>
                    )}
                  </div>
                )}
                <svg
                  className="v17-batch-field-frame"
                  viewBox={`0 0 ${Math.max(0.1, f.wMm)} ${Math.max(0.1, f.hMm)}`}
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  {f.type === "photo" ? (
                    (f.cornerStyle ?? "round") === "bevel" ? (
                      <path d={photoBevelPath(f.wMm, f.hMm, f.radiusMm)} />
                    ) : (
                      <rect x={0} y={0} width={f.wMm} height={f.hMm}
                        rx={Math.max(0, Math.min(f.radiusMm, f.wMm / 2, f.hMm / 2))} />
                    )
                  ) : (
                    <rect x={0} y={0} width={f.wMm} height={f.hMm} />
                  )}
                </svg>
                {selectedIds.length === 1 && selectedIds[0] === f.id ? (
                  <>
                    <span className="v17-batch-rot-line" />
                    <span className="v17-batch-handle is-rot" title="拖动旋转（按住 Shift 吸附 15°）"
                      onPointerDown={(e) => beginDrag(e, f, "rotate")} />
                    {(["n", "e", "s", "w", "nw", "ne", "sw", "se"] as const).map((edge) => (
                      <span
                        key={edge}
                        className={`v17-batch-handle is-${edge}${edge === "se" ? " v17-batch-resize" : ""}`}
                        onPointerDown={(e) => beginDrag(e, f, "resize", edge)}
                      />
                    ))}
                    {f.type === "photo" ? (
                      <span className="v17-batch-handle is-radius" title="拖动调整圆角/斜角"
                        onPointerDown={(e) => beginDrag(e, f, "radius")} />
                    ) : null}
                  </>
                ) : null}
              </div>
            ))}
            {marquee && marquee.moved ? (
              <div
                className="v17-batch-marquee"
                style={{
                  left: `${Math.min(marquee.x0, marquee.x1)}mm`,
                  top: `${Math.min(marquee.y0, marquee.y1)}mm`,
                  width: `${Math.abs(marquee.x1 - marquee.x0)}mm`,
                  height: `${Math.abs(marquee.y1 - marquee.y0)}mm`,
                }}
              />
            ) : null}
          </div>
          {guides ? (
            <div className="v17-batch-guides" aria-hidden="true">
              {guides.lines.map((l, i) => (
                <span
                  key={`l${i}`}
                  className={`v17-batch-guide-line is-${l.axis} is-${l.kind}`}
                  style={l.axis === "x" ? { left: `${l.pos * CSS_MM * zoom}px` } : { top: `${l.pos * CSS_MM * zoom}px` }}
                />
              ))}
              {guides.badges.map((b, i) => (
                <span
                  key={`b${i}`}
                  className={`v17-batch-guide-badge is-${b.kind}`}
                  style={{ left: `${b.xMm * CSS_MM * zoom}px`, top: `${b.yMm * CSS_MM * zoom}px` }}
                >{b.text}</span>
              ))}
            </div>
          ) : null}
            </div>
          </div>
        </div>
        )}
        {viewMode === "item" ? (
        <p className="v17-batch-footnote">
          {background ? (
            <>底图 {background.width}×{background.height}px · 有效 {Math.round(bgDpi ?? 0)}dpi
              {bgAspectWarning ? " · 底图比例和模板不一致，会被铺满拉伸" : ""}</>
          ) : "还没有底图：白底直接排字段也可以，成品导出为 300dpi PNG。"}
        </p>
        ) : (
        <p className="v17-batch-footnote">整版预览为成品预览（120dpi，含裁切线）；导出 PDF 为 300dpi 实际拼版。</p>
        )}
      </section>

      <aside className="inspector v17-batch-inspector">
        <div className="insp-scroll">
          {selectedIds.length > 1 ? (
            <div className="v17-batch-props v17-batch-multi">
              <div className="v17-batch-sec-head">
                <h3>已选 {selectedIds.length} 个字段</h3>
                <div className="v17-batch-mini-actions">
                  <V17Button variant="ghost" size="sm" icon={<Icon name="i-copy" />} onClick={duplicateSelected}>复制</V17Button>
                  <V17Button variant="danger" size="sm" icon={<Icon name="i-trash" />} onClick={() => deleteFieldIds(selectedIds)}>删除</V17Button>
                </div>
              </div>
              <p className="v17-batch-note">对齐按字段旋转后的外接框计算；拖任一已选字段可整组移动。</p>
              <div className="v17-batch-align">
                {([
                  ["left", "左对齐"],
                  ["hcenter", "水平居中"],
                  ["right", "右对齐"],
                  ["top", "顶对齐"],
                  ["vcenter", "垂直居中"],
                  ["bottom", "底对齐"],
                ] as Array<[AlignMode, string]>).map(([mode, label]) => (
                  <button key={mode} type="button" className="v17-batch-align-btn" onClick={() => alignSelected(mode)}>
                    <Icon name={ALIGN_ICONS[mode]} /><span>{label}</span>
                  </button>
                ))}
                {selectedIds.length >= 3 ? (
                  <>
                    <button type="button" className="v17-batch-align-btn" onClick={() => distributeSelected("h")}><Icon name="i-distribute-h" /><span>水平等距</span></button>
                    <button type="button" className="v17-batch-align-btn" onClick={() => distributeSelected("v")}><Icon name="i-distribute-v" /><span>垂直等距</span></button>
                  </>
                ) : null}
              </div>
              <div className="v17-batch-selected-list">
                {selectedFields.map((f) => <span key={f.id}>{fieldLabel(f)}</span>)}
              </div>
            </div>
          ) : selected ? (
            <div className="v17-batch-props">
              <div className="v17-batch-sec-head">
                <h3>{selected.type === "text" ? "文字字段" : "照片字段"} {template.fields.filter((f) => f.type === selected.type).findIndex((f) => f.id === selected.id) + 1} · {fieldLabel(selected)} <span className="v17-batch-field-key">{selected.key}</span></h3>
                <div className="v17-batch-mini-actions">
                  <V17Button variant="ghost" size="sm" icon={<Icon name="i-copy" />} onClick={() => duplicateField(selected)}>复制</V17Button>
                  <V17Button variant="danger" size="sm" icon={<Icon name="i-trash" />} onClick={() => removeField(selected.id)}>删除</V17Button>
                </div>
              </div>
              <label className="v17-batch-field-row">
                <span>字段名</span>
                <input className="v17-batch-input"
                  value={labelDraft ?? fieldLabel(selected)}
                  onChange={(e) => setLabelDraft(e.target.value)}
                  onBlur={() => { if (labelDraft !== null) renameFieldLabel(selected.id, labelDraft) }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur()
                    else if (e.key === "Escape") setLabelDraft(null)
                  }}
                />
              </label>
              <p className="v17-batch-note">字段名会显示在画布、数据表和映射里；内部标识 <code>{selected.key}</code> 改名不变。</p>
              <label className="v17-batch-field-row">
                <span>数据 key（高级）</span>
                <input className="v17-batch-input" value={selected.key} onChange={(e) => updateField(selected.id, { key: e.target.value.trim() })} placeholder="如 name / dept / photo" />
              </label>
              <div className="v17-batch-grid2">
                <label className="v17-batch-field-row">
                  <span>类别</span>
                  <select className="v17-batch-input" value={selected.type} onChange={(e) => updateField(selected.id, { type: e.target.value as BatchFieldType })}>
                    <option value="text">文本</option>
                    <option value="photo">图片</option>
                  </select>
                </label>
                <label className="v17-batch-field-row">
                  <span>绑定列</span>
                  <select className="v17-batch-input"
                    value={(selected.type === "photo" ? photoFieldMap[selected.key] : columnMap[selected.key]) ?? ""}
                    onChange={(e) => (selected.type === "photo" ? updatePhotoFieldMapping(selected.key, e.target.value) : updateMapping(selected.key, e.target.value))}>
                    <option value="">{selected.type === "photo" ? "自动匹配" : "不绑定"}</option>
                    {(dataTable?.columns ?? []).map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </label>
              </div>
              <div className="v17-batch-grid2">
                {(["xMm", "yMm", "wMm", "hMm"] as const).map((k) => (
                  <label key={k} className="v17-batch-field-row">
                    <span>{{ xMm: "X mm", yMm: "Y mm", wMm: "宽 mm", hMm: "高 mm" }[k]}</span>
                    <input className="v17-batch-input" type="number" step="0.5" value={fnum(selected[k])}
                      onChange={(e) => updateField(selected.id, { [k]: num(e.target.value, selected[k]) } as Partial<BatchTemplateField>)} />
                  </label>
                ))}
              </div>
              <div className="v17-batch-grid2">
                <label className="v17-batch-field-row">
                  <span>旋转 °</span>
                  <input className="v17-batch-input" type="number" step="1" value={selected.rotationDeg}
                    onChange={(e) => updateField(selected.id, { rotationDeg: num(e.target.value, 0) })} />
                </label>
                <label className="v17-batch-field-row">
                  <span>不透明度</span>
                  <input className="v17-batch-input" type="number" min={0} max={1} step={0.05} value={selected.opacity}
                    onChange={(e) => updateField(selected.id, { opacity: Math.max(0, Math.min(1, num(e.target.value, 1))) })} />
                </label>
              </div>
              <p className="v17-batch-note">拖字段移动；四边/四角缩放；顶部圆点旋转（Shift 15°）。</p>
              {selected.type === "text" ? (
                <>
                  <div className="v17-batch-grid2">
                    <label className="v17-batch-field-row">
                      <span>字体</span>
                      <select className="v17-batch-input" value={selected.fontFamily} onChange={(e) => updateField(selected.id, { fontFamily: e.target.value })}>
                        <option value={BATCH_FONT_STACK}>默认黑体</option>
                        <option value={'"Songti SC", "SimSun", serif'}>宋体</option>
                        <option value={'"Kaiti SC", "KaiTi", cursive'}>楷体</option>
                        <option value={'ui-monospace, "SF Mono", monospace'}>等宽</option>
                      </select>
                    </label>
                    <label className="v17-batch-field-row">
                      <span>字号 pt</span>
                      <input className="v17-batch-input" type="number" step="0.5" value={selected.fontSizePt}
                        onChange={(e) => updateField(selected.id, { fontSizePt: Math.max(4, num(e.target.value, 11)) })} />
                    </label>
                  </div>
                  <div className="v17-batch-grid2">
                    <label className="v17-batch-field-row">
                      <span>字重</span>
                      <select className="v17-batch-input" value={selected.fontWeight} onChange={(e) => updateField(selected.id, { fontWeight: Number(e.target.value) })}>
                        <option value={400}>常规</option>
                        <option value={500}>中等</option>
                        <option value={600}>半粗</option>
                        <option value={700}>加粗</option>
                      </select>
                    </label>
                    <label className="v17-batch-field-row">
                      <span>颜色</span>
                      <input className="v17-batch-color" type="color" value={selected.color} onChange={(e) => updateField(selected.id, { color: e.target.value })} />
                    </label>
                  </div>
                  <div className="v17-batch-grid2">
                    <label className="v17-batch-field-row">
                      <span>水平对齐</span>
                      <select className="v17-batch-input" value={selected.align} onChange={(e) => updateField(selected.id, { align: e.target.value as BatchTemplateField["align"] })}>
                        <option value="left">左</option><option value="center">中</option><option value="right">右</option>
                      </select>
                    </label>
                    <label className="v17-batch-field-row">
                      <span>垂直对齐</span>
                      <select className="v17-batch-input" value={selected.valign} onChange={(e) => updateField(selected.id, { valign: e.target.value as BatchTemplateField["valign"] })}>
                        <option value="top">上</option><option value="middle">中</option><option value="bottom">下</option>
                      </select>
                    </label>
                  </div>
                  <label className="v17-batch-field-row">
                    <span>行高</span>
                    <input className="v17-batch-input" type="number" step="0.05" value={selected.lineHeight}
                      onChange={(e) => updateField(selected.id, { lineHeight: Math.max(0.8, num(e.target.value, 1.35)) })} />
                  </label>
                  <p className="v17-batch-note">文字取 data key 对应的样例或名单值。</p>
                </>
              ) : (
                <>
                  <label className="v17-batch-field-row">
                    <span>照片填充</span>
                    <select className="v17-batch-input" value={selected.fit} onChange={(e) => updateField(selected.id, { fit: e.target.value as "cover" | "contain" })}>
                      <option value="cover">铺满裁切</option><option value="contain">完整留白</option>
                    </select>
                  </label>
                  <div className="v17-batch-grid2">
                    <label className="v17-batch-field-row">
                      <span>角样式</span>
                      <select className="v17-batch-input" value={selected.cornerStyle ?? "round"}
                        onChange={(e) => updateField(selected.id, { cornerStyle: e.target.value as "round" | "bevel" })}>
                        <option value="round">圆角</option>
                        <option value="bevel">斜角</option>
                      </select>
                    </label>
                    <label className="v17-batch-field-row">
                      <span>{(selected.cornerStyle ?? "round") === "bevel" ? "斜角 mm" : "圆角 mm"}</span>
                      <input className="v17-batch-input" type="number" step="0.5" value={selected.radiusMm}
                        onChange={(e) => updateField(selected.id, { radiusMm: Math.max(0, num(e.target.value, 0)) })} />
                    </label>
                  </div>
                  <p className="v17-batch-note">样例照片仅用于预览；金色手柄调圆角/斜角。</p>
                </>
              )}
            </div>
          ) : (
            <div className="v17-batch-props">
              <div className="v17-batch-tabs" role="tablist" aria-label="检查器页">
                <button type="button" role="tab" aria-selected={inspectorTab === "template"} className={inspectorTab === "template" ? "is-on" : ""} onClick={() => { setInspectorTab("template"); setViewMode("item") }}><Icon name="i-files" />模板</button>
                <button type="button" role="tab" aria-selected={inspectorTab === "data"} className={inspectorTab === "data" ? "is-on" : ""} onClick={() => { setInspectorTab("data"); setViewMode("item") }}><Icon name="i-table" />数据{records.length ? ` · ${records.length}` : ""}</button>
                <button type="button" role="tab" aria-selected={inspectorTab === "impose"} className={inspectorTab === "impose" ? "is-on" : ""} onClick={openSheetView}><Icon name="i-print" />拼版</button>
              </div>
              {inspectorTab === "template" ? (
              <>
              <div className="v17-batch-sec-head"><span className="v17-batch-sec-title"><Icon name="i-files" /><h3>模板</h3></span></div>
              <label className="v17-batch-field-row">
                <span>名称</span>
                <input className="v17-batch-input" value={template.name} onChange={(e) => patchTemplate({ name: e.target.value })} />
              </label>
              <div className="v17-batch-grid3">
                <label className="v17-batch-field-row"><span>宽 mm</span>
                  <input className="v17-batch-input" type="number" step="0.5" value={template.widthMm}
                    onChange={(e) => patchTemplate({ widthMm: Math.max(10, num(e.target.value, template.widthMm)) })} />
                </label>
                <label className="v17-batch-field-row"><span>高 mm</span>
                  <input className="v17-batch-input" type="number" step="0.5" value={template.heightMm}
                    onChange={(e) => patchTemplate({ heightMm: Math.max(10, num(e.target.value, template.heightMm)) })} />
                </label>
                <label className="v17-batch-field-row"><span>出血 mm</span>
                  <input className="v17-batch-input" type="number" step="0.5" value={template.bleedMm}
                    onChange={(e) => patchTemplate({ bleedMm: Math.max(0, num(e.target.value, 0)) })} />
                </label>
              </div>
              <div className="v17-batch-rowline">
                <V17Button variant="secondary" size="sm" icon={<Icon name="i-image" />} onClick={() => bgInputRef.current?.click()}>{background ? "更换模板底图" : "导入模板底图"}</V17Button>
                {background ? <V17Button variant="ghost" size="sm" icon={<Icon name="i-close" />} onClick={() => setBackground(null)}>清除底图</V17Button> : null}
              </div>
              {background ? (
                <p className="v17-batch-note">底图 {background.width}×{background.height}px · {background.dpiFromFile ? `文件 ${Math.round(background.dpi)}dpi` : "文件未标 DPI，按 300dpi 估算"} · 有效 {Math.round(bgDpi ?? 0)}dpi
                  {bgAspectWarning ? " · 比例与模板不一致，会被拉伸" : ""}</p>
              ) : <p className="v17-batch-note">按文件 DPI 自动识别尺寸；无 DPI 时按 300dpi 估算，可手动微调。</p>}
              <div className="v17-batch-rowline">
                <V17Button variant="secondary" size="sm" icon={<Icon name="i-idphoto" />} onClick={() => photoInputRef.current?.click()}>样例照片</V17Button>
                {samplePhoto ? <span className="v17-batch-note">{samplePhoto.name}</span> : null}
                <input ref={photoInputRef} type="file" accept="image/*" hidden
                  onChange={(e) => { void onSamplePhoto(e.target.files?.[0]); e.currentTarget.value = "" }} />
              </div>
              <label className="v17-batch-field-row">
                <span>样例数据（可选，key=value，一行一条）</span>
                <textarea className="v17-batch-textarea" value={dataText} placeholder="可选：未导入名单时预览用，例如 name=示例"
                  onChange={(e) => setDataText(e.target.value)} rows={5} />
              </label>
              <div className="v17-batch-rowline">
                <V17Button variant="primary" size="sm" icon={<Icon name="i-store" />} onClick={() => void saveTemplate()}>保存模板</V17Button>
                <V17Button variant="secondary" size="sm" icon={<Icon name="i-plus" />} onClick={newTemplate}>新建模板</V17Button>
              </div>
              {library.length ? (
                <label className="v17-batch-field-row">
                  <span>载入已存模板</span>
                  <select className="v17-batch-input" value={library.some((r) => r.id === template.id) ? template.id : ""} onChange={(e) => void loadStored(e.target.value)}>
                    <option value="">选择模板…</option>
                    {library.map((r) => <option key={r.id} value={r.id}>{r.name} · {r.widthMm}×{r.heightMm}mm</option>)}
                  </select>
                </label>
              ) : null}
              </>
              ) : inspectorTab === "data" ? (
                <div className="v17-batch-data">
                  {candidates.length ? (
                    <div className="v17-batch-suggest">
                      <div className="v17-batch-sec-head">
                        <span className="v17-batch-sec-title"><Icon name="i-slots" /><h3>载入点建议 · {candidates.length}</h3></span>
                        <span className="v17-batch-suggest-head-actions">
                          <V17Button variant="primary" size="sm" icon={<Icon name="i-check" />}
                            disabled={!candidates.some((c) => c.column)}
                            title="有列建议的候选按阅读顺序生成字段并绑定列"
                            onClick={adoptAll}>一键生成</V17Button>
                          <V17Button variant="ghost" size="sm" icon={<Icon name="i-close" />} onClick={clearDetect}>清除</V17Button>
                        </span>
                      </div>
                      <p className="v17-batch-note">识别只给建议：拖字段进虚线框自动贴合，或点框落位；类别/列随时改，已落位字段同步。</p>
                      {candidates.map((c) => (
                        <div key={c.id} className="v17-batch-suggest-item">
                          <header>
                            <b>{candidateName(c)}</b>
                            <em>{c.font ? `${c.font.label} · ${c.pt}pt · 匹配 ${Math.round(c.font.score * 100)}%` : c.kind === "label" ? `约 ${c.pt}pt · 字体未识别` : `${SLOT_TYPE_LABEL[c.kind as DetectedSlotType]} · ${c.fieldType === "photo" ? "图片" : "文本"}`}</em>
                          </header>
                          <div className="v17-batch-suggest-actions">
                            <select
                              className="v17-batch-suggest-type"
                              value={c.fieldType}
                              aria-label={`「${candidateName(c)}」类别`}
                              onChange={(e) => setCandidateType(c.id, e.target.value as BatchFieldType)}
                            >
                              <option value="text">文本</option>
                              <option value="photo">图片</option>
                            </select>
                            <select
                              value={c.column ?? ""}
                              aria-label={`「${candidateName(c)}」绑定列`}
                              onChange={(e) => setCandidateColumn(c.id, e.target.value)}
                            >
                              <option value="">不绑定列</option>
                              {(dataTable?.columns ?? []).map((col) => <option key={col} value={col}>{col}</option>)}
                            </select>
                            <V17Button variant="primary" size="sm" icon={<Icon name="i-plus" />} onClick={() => adoptCreate(c)}>建字段</V17Button>
                          </div>
                          {template.fields.length ? (
                            <div className="v17-batch-suggest-actions">
                              <select
                                value={c.targetId ?? ""}
                                aria-label={`「${candidateName(c)}」绑定到现有字段`}
                                onChange={(e) => setCandidateTarget(c.id, e.target.value)}
                              >
                                <option value="">绑定到现有字段…</option>
                                {template.fields.map((f) => <option key={f.id} value={f.id}>{fieldLabel(f)}</option>)}
                              </select>
                              <V17Button
                                variant="secondary" size="sm" icon={<Icon name="i-link" />}
                                disabled={!c.column || !c.targetId}
                                title="把所选字段贴合到该载入点，并绑定列与字体字号"
                                onClick={() => adoptBind(c)}
                              >绑定</V17Button>
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {!template.fields.length ? (
                    <div className="v17-batch-empty-state">
                      <span className="v17-batch-empty-icon"><Icon name="i-batch" /></span>
                      <h3>模板还没有字段</h3>
                      <p>先在模板里加文字或照片框，再回来导入名单。</p>
                      <V17Button variant="primary" size="sm" icon={<Icon name="i-plus" />}
                        onClick={() => { setInspectorTab("template"); setViewMode("item") }}>去模板加字段</V17Button>
                    </div>
                  ) : (
                    <>
                      <div className="v17-batch-steps" role="list" aria-label="数据流程">
                        {([
                          [1, "名单", hasRoster],
                          [2, "照片", hasRoster && hasPhotos],
                          [3, "匹配", showMatchResults && !unreadyRecords.length],
                        ] as Array<[number, string, boolean]>).map(([n, label, done]) => (
                          <span key={n} role="listitem" aria-current={!done && ((n === 1 && !hasRoster) || (n === 2 && hasRoster && !hasPhotos) || (n === 3 && showMatchResults)) ? "step" : undefined} className={`v17-batch-step${done ? " is-done" : ""}${!done && ((n === 1 && !hasRoster) || (n === 2 && hasRoster && !hasPhotos) || (n === 3 && showMatchResults)) ? " is-current" : ""}`}>
                            <i>{done ? <Icon name="i-check" /> : n}</i>{label}
                          </span>
                        ))}
                      </div>

                      <div className="v17-batch-flow">
                        <div className="v17-batch-sec-head">
                          <span className="v17-batch-sec-title"><span className="v17-batch-step-no">1</span><Icon name="i-table" /><h3>名单</h3></span>
                          {hasRoster ? <span className="v17-batch-count">{dataTable?.rows.length ?? 0} 行</span> : null}
                        </div>
                        <div className="v17-batch-rowline">
                          <V17Button variant={hasRoster ? "secondary" : "primary"} size="sm" icon={<Icon name="i-import" />} onClick={() => dataInputRef.current?.click()}>导入 Excel/CSV</V17Button>
                          <V17Button variant="secondary" size="sm" icon={<Icon name="i-export" />} onClick={exportDataSheet}>导出数据表</V17Button>
                          {hasRoster ? <V17Button variant="ghost" size="sm" icon={<Icon name="i-trash" />} onClick={clearBatchData}>清空</V17Button> : null}
                          <input ref={dataInputRef} type="file" accept=".xlsx,.xls,.csv" hidden
                            onChange={(e) => { void onDataFile(e.target.files?.[0]); e.currentTarget.value = "" }} />
                        </div>
                        <p className="v17-batch-note">
                          {hasRoster ? `${dataFileName} · ${dataTable?.rows.length ?? 0} 行 · ${dataTable?.columns.length ?? 0} 列` : "支持 Excel/CSV；没有名单可先导出数据表填写。"}
                        </p>
                      </div>

                      {hasRoster ? (
                        <div className="v17-batch-flow">
                          <div className="v17-batch-sec-head">
                            <span className="v17-batch-sec-title"><span className="v17-batch-step-no">2</span><Icon name="i-folder" /><h3>照片</h3></span>
                          </div>
                          <div className="v17-batch-rowline">
                            <V17Button variant={hasPhotos ? "secondary" : "primary"} size="sm" icon={<Icon name="i-folder" />} onClick={() => folderInputRef.current?.click()}>选择照片文件夹</V17Button>
                            <span className="v17-batch-note">{photos.length ? `${photos.length} 张` : "未导入"}</span>
                            <input
                              ref={(el) => {
                                folderInputRef.current = el
                                if (el) { el.setAttribute("webkitdirectory", ""); el.setAttribute("directory", "") }
                              }}
                              type="file" multiple accept="image/*" hidden
                              onChange={(e) => { onPhotoFolder(e.target.files); e.currentTarget.value = "" }}
                            />
                          </div>
                          <label className="v17-batch-field-row">
                            <span>主照片列</span>
                            <select className="v17-batch-input" value={photoColumn} onChange={(e) => updatePhotoColumn(e.target.value)}>
                              <option value="">不指定</option>
                              {dataTable?.columns.map((c) => <option key={c} value={c}>{c}</option>)}
                            </select>
                          </label>
                          {photoFields.length > 1 ? (
                            <div className="v17-batch-map-block">
                              <div className="v17-batch-map-head"><Icon name="i-image" /><b>照片框映射</b><span>{photoFields.length} 个</span></div>
                              {photoFields.map((f, idx) => (
                                <label key={f.id} className="v17-batch-field-row v17-batch-map-row">
                                  <span><Icon name="i-image" />照片框 {idx + 1} · {fieldLabel(f)} <em className="v17-batch-key">{f.key}</em></span>
                                  <select className="v17-batch-input" value={photoFieldMap[f.key] ?? ""}
                                    onChange={(e) => updatePhotoFieldMapping(f.key, e.target.value)}>
                                    <option value="">自动匹配（主照片）</option>
                                    {dataTable?.columns.map((c) => <option key={c} value={c}>{c}</option>)}
                                  </select>
                                </label>
                              ))}
                            </div>
                          ) : null}
                          <p className="v17-batch-note">文件名先精确、再包含；多张命中进异常。</p>
                        </div>
                      ) : null}

                      {hasRoster && textFields.length ? (
                        <div className="v17-batch-flow">
                          <div className="v17-batch-sec-head">
                            <span className="v17-batch-sec-title"><Icon name="i-text" /><h3>字段映射</h3></span>
                            <span className="v17-batch-count">{textFields.length} 个</span>
                          </div>
                          {textFields.map((f, idx) => (
                            <label key={f.id} className="v17-batch-field-row v17-batch-map-row">
                              <span><Icon name="i-text" />文字 {idx + 1} · {fieldLabel(f)} <em className="v17-batch-key">{f.key}</em></span>
                              <select className="v17-batch-input" value={columnMap[f.key] ?? ""} onChange={(e) => updateMapping(f.key, e.target.value)}>
                                <option value="">未映射</option>
                                {dataTable?.columns.map((c) => <option key={c} value={c}>{c}</option>)}
                              </select>
                            </label>
                          ))}
                        </div>
                      ) : null}

                      {showMatchResults ? (
                        <div className="v17-batch-flow">
                          <div className="v17-batch-sec-head">
                            <span className="v17-batch-sec-title"><Icon name={unreadyRecords.length ? "i-alert" : "i-check"} /><h3>匹配结果</h3></span>
                            <span className={`v17-batch-count${unreadyRecords.length ? " is-warn" : ""}`}>{unreadyRecords.length ? `${unreadyRecords.length} 条异常` : "全部就绪"}</span>
                          </div>
                          <div className="v17-batch-data-sum">
                            <span>{records.filter((r) => r.status === "ready").length} 就绪</span>
                            <span>{records.filter((r) => r.status === "ambiguous").length} 多候选</span>
                            <span>{records.filter((r) => r.status === "missing").length} 缺照片</span>
                          </div>
                          {unreadyRecords.length ? (
                            hasPhotos ? (
                              <div className="v17-batch-exceptions">
                                {records.map((r, i) => r.status === "ready" ? null : (
                                  <div key={r.id} className="v17-batch-exc">
                                    <button type="button" className="v17-batch-exc-head" onClick={() => setSelectedRecordId(r.id)}>
                                      <b>{labelOf(r, i)}</b><em>{recordStatusLabel(r.status)}</em>
                                    </button>
                                    {r.photoIssues.map((issue) => (
                                      <div key={issue.key} className="v17-batch-exc-field">
                                        <span className="v17-batch-exc-label">{photoFieldLabel(issue.key)}</span>
                                        {issue.status === "ambiguous" ? (
                                          <select className="v17-batch-input" defaultValue="" onChange={(e) => {
                                            const ph = issue.candidates.find((p) => p.name === e.target.value)
                                            if (ph) assignRecordFieldPhoto(r.id, issue.key, ph)
                                          }}>
                                            <option value="">选择一张候选…</option>
                                            {issue.candidates.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
                                          </select>
                                        ) : (
                                          <label className="v17-batch-exc-file">
                                            <input type="file" accept="image/*" hidden
                                              onChange={(e) => { onRecordFieldPhotoFile(r.id, issue.key, e.target.files?.[0]); e.currentTarget.value = "" }} />
                                            <span>指定照片</span>
                                          </label>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                ))}
                              </div>
                            ) : <p className="v17-batch-note">先选择照片文件夹，异常明细会在这里展开。</p>
                          ) : null}
                          {selectedRecord ? (
                            <div className="v17-batch-rowline">
                              <V17Button variant="ghost" size="sm" icon={<Icon name="i-image" />} onClick={() => recordPhotoInputRef.current?.click()}>为当前记录指定照片</V17Button>
                              <input ref={recordPhotoInputRef} type="file" accept="image/*" hidden
                                onChange={(e) => { onRecordPhotoFile(e.target.files?.[0]); e.currentTarget.value = "" }} />
                              <span className="v17-batch-note">{labelOf(selectedRecord, selectedRecordIndex)}</span>
                            </div>
                          ) : <p className="v17-batch-note">从左侧选一条记录，可以单独补照片。</p>}
                        </div>
                      ) : null}

                      {hasRoster ? (
                      <div className="v17-batch-flow">
                        <button type="button" className="v17-batch-advanced-toggle" onClick={() => setAdvancedOpen((v) => !v)} aria-expanded={advancedOpen}>
                          <span><Icon name="i-sliders" /><b>高级匹配</b></span>
                          <Icon name="i-chev" className={`ic${advancedOpen ? " is-open" : ""}`} />
                        </button>
                        {advancedOpen ? (
                          <div className="v17-batch-advanced">
                            <label className="v17-batch-field-row">
                              <span>照片文件名规则 <em className="v17-batch-inline-hint">每行一条，{"{列名}"} 取单元格</em></span>
                              <textarea className="v17-batch-textarea" value={photoPatterns} rows={3}
                                placeholder={"{姓名}_{职务}\n{姓名}_{部门}\n{姓名}"}
                                onChange={(e) => setPhotoPatterns(e.target.value)} />
                            </label>
                            {photoFields.length === 1 ? (
                              <div className="v17-batch-map-block">
                                <div className="v17-batch-map-head"><Icon name="i-image" /><b>照片框映射</b></div>
                                <label className="v17-batch-field-row v17-batch-map-row">
                                  <span><Icon name="i-image" />{fieldLabel(photoFields[0])} <em className="v17-batch-key">{photoFields[0].key}</em></span>
                                  <select className="v17-batch-input" value={photoFieldMap[photoFields[0].key] ?? ""}
                                    onChange={(e) => updatePhotoFieldMapping(photoFields[0].key, e.target.value)}>
                                    <option value="">自动匹配（主照片）</option>
                                    {dataTable?.columns.map((c) => <option key={c} value={c}>{c}</option>)}
                                  </select>
                                </label>
                              </div>
                            ) : null}
                            <div className="v17-batch-rowline">
                              <V17Button variant="secondary" size="sm" icon={<Icon name="i-sliders" />} onClick={applyDefaultPatterns}>按映射生成规则</V17Button>
                              <V17Button variant="secondary" size="sm" icon={<Icon name="i-rescan" />} onClick={applyPhotoRules}>重新匹配</V17Button>
                            </div>
                            <p className="v17-batch-note">规则先精确、再包含；照片按文件名匹配，不读 EXIF。</p>
                          </div>
                        ) : null}
                      </div>
                      ) : null}
                    </>
                  )}
                </div>
              ) : (
                <div className="v17-batch-impose">
                  <div className="v17-batch-sec-head"><span className="v17-batch-sec-title"><Icon name="i-print" /><h3>拼版</h3></span></div>
                  <label className="v17-batch-field-row">
                    <span>纸张</span>
                    <select className="v17-batch-input" value={paperId} onChange={(e) => setPaperId(e.target.value as PaperId)}>
                      {(Object.keys(PAPER_SIZES) as Array<keyof typeof PAPER_SIZES>).map((id) => (
                        <option key={id} value={id}>{PAPER_SIZES[id].label} · {PAPER_SIZES[id].widthMm}×{PAPER_SIZES[id].heightMm}mm</option>
                      ))}
                      <option value="custom">自定义</option>
                    </select>
                  </label>
                  {paperId === "custom" ? (
                    <div className="v17-batch-grid2">
                      <label className="v17-batch-field-row"><span>纸宽 mm</span>
                        <input className="v17-batch-input" type="number" step="1" value={customPaperW}
                          onChange={(e) => setCustomPaperW(Math.max(10, num(e.target.value, customPaperW)))} />
                      </label>
                      <label className="v17-batch-field-row"><span>纸高 mm</span>
                        <input className="v17-batch-input" type="number" step="1" value={customPaperH}
                          onChange={(e) => setCustomPaperH(Math.max(10, num(e.target.value, customPaperH)))} />
                      </label>
                    </div>
                  ) : null}
                  <label className="v17-batch-field-row">
                    <span>纸张方向</span>
                    <select className="v17-batch-input" value={paperOrient} onChange={(e) => setPaperOrient(e.target.value as PaperOrientation)}>
                      <option value="auto">自动（取排得多的一向）</option>
                      <option value="portrait">竖版</option>
                      <option value="landscape">横版</option>
                    </select>
                  </label>
                  <div className="v17-batch-grid2">
                    <label className="v17-batch-field-row"><span>页边距 mm</span>
                      <input className="v17-batch-input" type="number" step="0.5" min={0} value={marginMm}
                        onChange={(e) => setMarginMm(Math.max(0, num(e.target.value, marginMm)))} />
                    </label>
                    <label className="v17-batch-field-row"><span>成品间距 mm</span>
                      <input className="v17-batch-input" type="number" step="0.5" min={0} value={gapMm}
                        onChange={(e) => setGapMm(Math.max(0, num(e.target.value, gapMm)))} />
                    </label>
                  </div>
                  <div className="v17-batch-checks">
                    <label><input type="checkbox" checked={cropMarks} onChange={(e) => setCropMarks(e.target.checked)} /><Icon name="i-crop" />画裁切线</label>
                    <label><input type="checkbox" checked={allowRotate} onChange={(e) => setAllowRotate(e.target.checked)} /><Icon name="i-rotate" />允许旋转 90°</label>
                  </div>
                  <div className="v17-batch-impose-sum">
                    {plan?.error ? (
                      <b className="is-error">{plan.error}</b>
                    ) : (
                      <>
                        <b>{paper.label} · {plan?.paperWmm > plan?.paperHmm ? "横版" : "竖版"} · {plan?.rows}×{plan?.cols}</b>
                        <span>{plan?.perSheet} 张/版 · {records.length} 条 → {plan?.sheets} 版</span>
                      </>
                    )}
                  </div>
                  <p className="v17-batch-note">自动选横竖/旋转取每版最多；PDF 300dpi 不再缩放。双面下一版。</p>
                  {unreadyCount > 0 ? <p className="v17-batch-note is-warn">还有 {unreadyCount} 条异常（缺照片/多候选）会按占位导出。</p> : null}
                </div>
              )}
            </div>
          )}
        </div>
        <div className="insp-action v17-batch-action">
          {viewMode === "sheet" ? (
            <>
              <V17Button
                variant="primary"
                size="lg"
                full
                icon={<Icon name="i-print" />}
                disabled={exportingSheets || !plan || !!plan.error || plan.sheets === 0}
                onClick={() => void exportSheetPdf()}
              >
                {exportingSheets ? "正在拼版…" : `导出拼版 PDF（${plan?.sheets ?? 0} 版）`}
              </V17Button>
              <p className="action-note">{paper.label} · {plan?.perSheet ?? 0} 张/版 · 300dpi</p>
            </>
          ) : (
            <>
              <V17Button variant="primary" size="lg" full icon={<Icon name="i-image" />} disabled={exporting} onClick={() => void exportPng()}>
                {exporting ? "正在导出…" : "导出当前成品 PNG"}
              </V17Button>
              <p className="action-note">300dpi · {Math.round(template.widthMm * DPI / 25.4)}×{Math.round(template.heightMm * DPI / 25.4)}px</p>
            </>
          )}
        </div>
      </aside>
      </>
      )}
    </V17Shell>
  )
}

function fnum(v: number): number {
  return Math.round(v * 100) / 100
}
