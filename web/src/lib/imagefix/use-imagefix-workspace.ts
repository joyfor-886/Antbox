/*
 * useImageFixWorkspace —— 图片矫正工作面的状态机：导入 → 串行找边 → 手动四角 → 校正 → 导出。
 *
 * 三条来自裁定的形状约定（ANTBOX.md §4.5 / §6）：
 *   1. **队列串行**：内核是单进程 CPU 推理，所有能力调用排在同一条 promise 链上，
 *      并发只会把界面拖成一团并且抢 CPU。
 *   2. **拖四角是主交互**（C-4 裁定 3）：每一页任何时候都带着可编辑的四角；
 *      `GEOMETRY_CHECK` 这类「置信度正常但自检判疑」的页面**不自动放行校正**，
 *      必须人点一下 —— 那正是静默裁掉题干的那一类（实测 4 例置信度 0.64~0.80）。
 *   3. **`需检查` 只引导不阻断**（契约原文：仅作引导，不阻止生成）：导出按钮不看 needs_review。
 *      C-1 已于 2026-10-18 改为打印/导出提示：导出不阻断；打印页负责显示待确认提示并允许用户执行。
 *
 * 句柄是 sha256、900s 滑动 TTL，会过期：认到 `HANDLE_NOT_FOUND` 就自动重新上传再试一次，
 * 不让店员看栈（源图产物走 `invokeStable`，校正成品走 `exportPdf` 里的重校正那条腿）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { createTaskQueue, type TaskQueue } from "@/lib/imagefix/task-queue"
import { kernelClient, kernelStagedUrl, probeStagedHandle, type KernelFailure, type KernelResult, type ModelEntry } from "@/lib/kernel-client"
import type { ImageFixBatchSnapshot } from "@/lib/batch-snapshot"
import { resolveLayout } from "@/lib/layout-presets"
import { registerWorkspaceReset } from "@/lib/workspace-reset"

/** 默认边距从版式表推导（A4 的 page 版式），不在两处各写一个 3。 */
const PAGE_DEFAULTS_MARGIN_MM = resolveLayout("a4", "imagefix").marginMm

async function rotateFile180(file: File): Promise<File> {
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error("image-load-failed"))
      el.src = url
    })
    const canvas = document.createElement("canvas")
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext("2d")
    if (!ctx) throw new Error("canvas-unavailable")
    ctx.translate(canvas.width, canvas.height)
    ctx.rotate(Math.PI)
    ctx.drawImage(img, 0, 0)
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("blob-failed"))), "image/png")
    })
    const stem = file.name.replace(/\.[^.]+$/, "")
    return new File([blob], `${stem}-翻正.png`, { type: "image/png", lastModified: Date.now() })
  } finally {
    URL.revokeObjectURL(url)
  }
}

import {
  CAP_BLANK,
  CAP_DETECT,
  CAP_ORIENTATION,
  CAP_DETECT_CURVES,
  CAP_DEWARP,
  CAP_DEWARP_CURVES,
  CAP_ENHANCE,
  CAP_ERASE,
  CAP_EXPORT,
  CAP_RECTIFY,
  CAP_SNAP_CURVES,
  CAP_SPLIT_SPREAD,
  type SplitSpreadResponse,
  asQuad,
  artifactDownloadUrl,
  clampQuad,
  copyQuad,
  enhanceParamDefaults,
  fallbackQuad,
  type DetectBlankResponse,
  type DetectOrientationResponse,
  isStaleHandleFailure,
  quadToInput,
  type ContentCut,
  type DetectCurvesResponse,
  type DetectReason,
  type DetectResponse,
  type DewarpMethod,
  type DewarpResponse,
  type DeshadowRun,
  type EnhanceMode,
  type EnhanceParams,
  type EnhancePreset,
  type EnhanceResponse,
  type EraseResponse,
  type ExportResponse,
  type Fit,
  type FoldLine,
  type ImageDims,
  type Paper,
  type Quad,
  type RectifyResponse,
  type CurvesResponse,
  type ScanCurves,
  type SnapCurvesResponse,
  type SnapRanges,
} from "@/lib/imagefix/contract"

/** 页面状态七态（见下方 `PageStatus`）；`uploading/detecting/rectifying` 都归「处理中」，只把子步骤显示出来。 */
export type PageStatus = "queued" | "uploading" | "detecting" | "rectifying" | "ready" | "needs_review" | "failed"

export const STATUS_LABEL: Record<PageStatus, string> = {
  queued: "待处理",
  uploading: "处理中 · 上传",
  detecting: "处理中 · 找边",
  rectifying: "处理中 · 校正",
  ready: "已完成",
  needs_review: "需人工确认",
  failed: "失败",
}

/** 内核 `detect_spread` 的判语原文是短语（"中心搜索带为空"），这里翻成店员看得懂的话。 */
const SPLIT_REASON: Record<string, string> = {
  "图幅过小": "图太小，判不出书脊中缝",
  "非横向双页比例": "这一页不是横版对开（宽没明显大于高），没有左右两页可拆",
  "中心搜索带为空": "页面中间没有可分析的区域",
  "未检测到明显装订阴影谷底": "中间没找到装订那道阴影谷底，判不出中缝",
}

export type EnhancedArtifact = {
  handleId: string
  previewUrl?: string
  mode: Exclude<EnhanceMode, "auto">
  applied: boolean
  reason?: string | null
  ms?: number
  /** 内核实际采用的参数（归一/夹取后）；旧内核不回传时按请求值记。 */
  params?: EnhanceParams
  /** 请求的档位（auto 仍是 auto，不是内核判定后的 color/gray）；判批量是否同步用。 */
  preset?: EnhanceMode
  /** 这一页 AI 强去阴影的真实结果（内核 `metrics.deshadow_ai`）；老内核不回传则为空。 */
  deshadow?: DeshadowRun | null
}

export type RectifiedArtifact = {
  handleId: string
  previewUrl?: string
  width: number
  height: number
  marginPx: number
  marginOk: boolean
  requiredMarginPx?: number
  safetyMm?: number
  contentCut: ContentCut
  contentCutRisk: boolean
  needsReview: boolean
  /** 保留原图：不裁切、不增强；句柄过期时重传源图，不重校正。 */
  raw?: boolean
  /** 成品比例与真实 dpi（auto = 跟随纸/原图画幅比例；dpi 按 A4 长边估算，不谎报 300）。 */
  paper?: "auto" | "a4"
  dpi?: number
  /** 正文倾斜修正：转了多少度、转没转、没转的原因（未测时字段缺省）。 */
  skewDeg?: number | null
  skewApplied?: boolean
  skewReason?: string | null
  ms?: number
  /**
   * 拉直层（自动文本行 / 手动曲边）。
   * `applied=false` 时也保留，用来把「为什么不拉」如实显示给用户；
   * 但只有 `applied=true` 才参与预览/导出优先级（见 artifactHandleOf）。
   */
  dewarped?: {
    handleId: string
    previewUrl?: string
    applied: boolean
    reason?: string | null
    method?: "text" | "uvdoc" | "manual"
    modelId?: string | null
    modelName?: string
    modelUsed?: boolean
    /** 曲边档是否用了原图 UVDoc 网格作基底（`method` 仍保持 manual 以走曲边重放）。 */
    spatial?: boolean
    /** 手动曲边输入的边界，重校正/句柄过期重建时用它原样重放。 */
    curves?: ScanCurves
    /** 用户贴出的折痕线；重放时和 curves 一起送给内核。 */
    folds?: FoldLine[]
    /** 折痕线是否真的参与分片；false 时 foldReason 说明原因。 */
    foldsApplied?: boolean
    foldReason?: string | null
  }
  /** 增强成品（转扫描件观感）。导出/预览都优先用它。 */
  enhanced?: EnhancedArtifact | null
  /**
   * 手写擦除成品（半自动档）。擦除是**从底图重算**的：保留「擦」+「恢复」两批累计笔画，
   * 每次编辑都从 `eraseBaseHandle`（擦除前的成品）重新跑，恢复笔刷是精确区域还原、不叠加伪影。
   * 只有擦除真的发生了（applied=true）才把 handle 当最终成品优先级最高的一层。
   */
  erased?: {
    handleId: string
    previewUrl?: string
    applied: boolean
    strokes?: number
    ms?: number
    /** 擦除前的底图句柄（首次擦除时确定为当前成品，之后不变）。 */
    eraseBaseHandle?: string
    /** 累计「擦」笔画（成品像素坐标）。 */
    brushStrokes?: Array<{ points: Array<[number, number]>; radius?: number }>
    /** 累计「恢复」笔画（从擦除掩码里扣掉）。 */
    restoreStrokes?: Array<{ points: Array<[number, number]>; radius?: number }>
    avoidPrintedLines?: boolean
    /** 是否同时启用免模型红蓝批注消元（与手动笔刷可叠加并随重算保留）。 */
    colorInk?: boolean
    /**
     * 擦除底图的画幅（笔画坐标所在的像素系）。底图被重出（重增强 / 句柄过期重建）后，
     * 只有画幅一致才允许把笔画原样重放；不一致说明几何变了，笔画作废并明确提示。
     */
    baseSize?: { width: number; height: number }
    /** 擦除前后对比用的「擦除前」预览（本地 objectURL 或内核 previewUrl）。 */
    beforeUrl?: string
  }
}

export type ScanPage = {
  uid: string
  filename: string
  bytes: number
  /** 浏览器本地回显（objectURL），只是 UI 像素，绝不内联给内核。 */
  localUrl: string
  status: PageStatus
  handleId?: string
  imageSize?: ImageDims
  /** 内核自动检出的角；null = 这一页只能靠手。 */
  detectedQuad: Quad | null
  /** 当前生效的角（检出或手拖），编辑器的唯一真源。 */
  quad: Quad | null
  quadEdited: boolean
  confidence?: number
  confidenceThreshold?: number
  flags: string[]
  reason?: DetectReason
  reasonDetail?: string | null
  needsReview: boolean
  modelMs?: number
  checkMs?: number
  rectified?: RectifiedArtifact | null
  /** 空白页三态检测；category=blank 时默认不跑校正、不进打印计划，suspect 仍按内容处理。 */
  blank?: { blank: boolean; category?: "blank" | "suspect" | "content"; confidence: number; coverage: number } | null
  /** 用户已做过一次 180° 翻正（只用于界面计数）。 */
  flipped?: boolean
  /** OCR 方向建议（0/180/null）；只给建议，应用仍走 rotatePage。 */
  orientation?: { suggestion: 0 | 180 | null; confidence: number; engine: string } | null
  orientationBusy?: boolean
  error?: KernelFailure | null
  /** 「句柄已过期，已自动重新上传」这类一次性说明。 */
  notice?: string | null
  /** 当前页配方快照，随状态更新自动派生，确保预览与重建走同一管线。 */
  recipe?: PageRecipe | null
}

/**
 * 单页成品的不可变配方（原图 / 四角 / 曲边 + 拉直 + 增强 + 擦除笔画）。
 * 预览、调参与句柄过期重建都按同一个配方重放，结构上保证预览与输出同一管线。
 */
export type PageRecipe = {
  kind: "raw" | "quad" | "curves"
  quad: Quad | null
  quadEdited: boolean
  curves?: ScanCurves
  folds?: FoldLine[]
  dewarp: { enabled: boolean; method: "auto" | "text" | "uvdoc"; modelId?: string | null }
  enhance: { mode: EnhancePreset; params: EnhanceParams }
  erase?: NonNullable<RectifiedArtifact["erased"]>
}

export type DewarpModelOption = Pick<ModelEntry, "id" | "name">

export function reconcileDewarpModel(current: string, models: DewarpModelOption[]): string {
  return current === "default" || models.some((model) => model.id === current) ? current : "default"
}

export function derivePageRecipe(
  page: ScanPage,
  enhanceMode: EnhancePreset,
  enhanceParams: EnhanceParams,
  dewarpMode: DewarpMethod,
  dewarpModelId = "default",
): PageRecipe | null {
  const erase = page.rectified?.erased?.applied ? page.rectified.erased : undefined
  const modelId = page.rectified?.dewarped?.modelId ?? dewarpModelId
  if (page.rectified?.raw) {
    const enhanced = page.rectified.enhanced
    return {
      kind: "raw",
      quad: page.quad,
      quadEdited: page.quadEdited,
      dewarp: { enabled: false, method: dewarpMode, modelId },
      enhance: enhanced
        ? { mode: enhanced.preset ?? enhanceMode, params: enhanced.params ?? enhanceParams }
        : { mode: "photo", params: enhanceParams },
      erase,
    }
  }
  if (page.rectified?.dewarped?.method === "manual" && page.rectified.dewarped.curves) {
    return {
      kind: "curves",
      quad: page.quad,
      quadEdited: page.quadEdited,
      curves: page.rectified.dewarped.curves,
      folds: page.rectified.dewarped.folds,
      dewarp: { enabled: true, method: dewarpMode, modelId },
      enhance: { mode: enhanceMode, params: enhanceParams },
      erase,
    }
  }
  if (page.quad && page.imageSize) {
    return {
      kind: "quad",
      quad: page.quad,
      quadEdited: page.quadEdited,
      dewarp: { enabled: !!page.rectified?.dewarped?.applied, method: dewarpMode, modelId },
      enhance: { mode: enhanceMode, params: enhanceParams },
      erase,
    }
  }
  return null
}

export type LayoutSettings = {
  paper: Paper
  /** 自定义纸宽高（mm）；`paper !== "custom"` 时忽略。 */
  paperWmm: number
  paperHmm: number
  marginMm: number
  fit: Fit
  /** 文件在纸上的大小：1 = 适应可印区（边距内等比缩放到最大），0.25–2。 */
  scale: number
  filename: string
}

export const DEFAULT_LAYOUT: LayoutSettings = {
  paper: "a4", paperWmm: 210, paperHmm: 297, marginMm: PAGE_DEFAULTS_MARGIN_MM, fit: "contain", scale: 1, filename: "",
}

class OpError extends Error {
  constructor(readonly failure: KernelFailure) {
    super(failure.message)
  }
}

function unwrap<T>(result: KernelResult<T>): T {
  if (result.ok) return result.data
  throw new OpError(result.error)
}

/**
 * 界面文案只给人话：地址、端口、英文异常原文一律不出现在提示里。
 * 原始 `KernelFailure.message` 仍保留在 `error` 上，由「技术详情」折叠区展开。
 */
export function humanizeKernelFailure(failure: KernelFailure): string {
  switch (failure.code) {
    case "kernel_unreachable":
      return "本地处理服务没有响应，请确认工具箱已启动后再试"
    case "weight_missing":
      return "本机缺少这一页需要的模型文件"
    case "provider_fallback":
      return "本机推理能力降级，结果可能偏慢或偏弱"
    case "needs_review":
      return "这一页需要人工确认四个角"
    case "print_blocked":
      return "输出被阻止，请先检查页面状态"
    case "bad_request":
      return "这一页的请求没被接受，换一张照片或重试"
    default:
      return "处理这一页时出了点问题，请稍后重试"
  }
}

/** 任一调用报「连不上内核」时立刻广播，页面据此当秒转离线（不等轮询）。 */
export const KERNEL_DOWN_EVENT = "anttoolbox:kernel-down"
/** 桌面壳检测到内核崩溃并自动拉起后广播，工作区据此作废失联句柄以触发自动重传。 */
export const KERNEL_RESTARTED_EVENT = "anttoolbox:kernel-restarted"

function announceDown(failure: KernelFailure): void {
  if (failure.code !== "kernel_unreachable" || typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent(KERNEL_DOWN_EVENT))
}

function toFailure(err: unknown): KernelFailure {
  const failure = err instanceof OpError
    ? err.failure
    : { code: "unknown", message: err instanceof Error ? err.message : String(err), retryable: false }
  announceDown(failure)
  return failure
}

let seq = 0
function nextUid(): string {
  seq += 1
  return `p${Date.now().toString(36)}-${seq}`
}

const ACCEPT = /^image\/(jpeg|pjpeg|png|webp)$/i
// §F1 / D-3：PDF 随包可读（pypdfium2）；HEIC 不随包（pillow-heif 二进制是 GPLv2），
// 允许导入但会在内核侧如实回「缺依赖 + 让家长改存 JPG」。前端按扩展名放行，
// 不因为 MIME 缺失（HEIC 常被浏览器报成空 type）就误拒。
const ACCEPT_EXTRA_EXT = /\.(heic|heif|pdf)$/i

/** F1：微信另存的文件名自带时间戳（mmexport…、微信图片_YYYYMMDDHHMMSS…），按名排就是页序。 */
function byImportOrder(a: File, b: File): number {
  return a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true, sensitivity: "base" })
}

export function filterImages(incoming: FileList | File[]): { keep: File[]; rejected: string[] } {
  const keep: File[] = []
  const rejected: string[] = []
  for (const file of Array.from(incoming)) {
    const okType =
      ACCEPT.test(file.type) ||
      /\.(jpe?g|png|webp)$/i.test(file.name) ||
      ACCEPT_EXTRA_EXT.test(file.name)
    if (okType) keep.push(file)
    else rejected.push(`${file.name || "（无文件名）"}：只收 JPEG / PNG / WebP / PDF / HEIC`)
  }
  return { keep: keep.sort(byImportOrder), rejected }
}

/**
 * 两组四角是否指向同一几何（容差 0.5px：页面拖拽/取整会带来亚像素抖动，不算改过）。
 * 擦除笔画只在几何一致时才允许重放，见 runRectify / rebuildAll。
 */
export function sameQuad(a: Quad, b: Quad, tol = 0.5): boolean {
  return a.every(([x, y], i) => Math.abs(x - b[i][0]) <= tol && Math.abs(y - b[i][1]) <= tol)
}

export function artifactHandleOf(page: ScanPage): string | null {
  // 优先级从最贴成品往下：擦除(真发生) > 增强 > 拉直(真发生) > 校正。
  // 擦除和增强都是几何之后的终态工序；拉直 `applied=false` 只证明「判定不用拉」，不算成品。
  const erased = page.rectified?.erased?.applied ? page.rectified.erased.handleId : null
  const dewarp = page.rectified?.dewarped?.applied ? page.rectified.dewarped.handleId : null
  return erased ?? page.rectified?.enhanced?.handleId ?? dewarp ?? page.rectified?.handleId ?? null
}

/** 成品图的像素尺寸（与 artifactHandleOf 同一优先级口径）；没有就返回 null。 */
export function artifactPixelSize(page: ScanPage): { width: number; height: number } | null {
  const width = page.rectified?.width ?? page.imageSize?.width
  const height = page.rectified?.height ?? page.imageSize?.height
  if (!(width && height)) return null
  return { width, height }
}

/** 界面缩略图/结果预览用的回显图；成品大图另走 `artifactDownloadUrl`。 */
export function resultPreviewOf(page: ScanPage): string | null {
  const erased = page.rectified?.erased?.applied ? page.rectified.erased.previewUrl : null
  const dewarp = page.rectified?.dewarped?.applied ? page.rectified.dewarped.previewUrl : null
  return erased
    ?? page.rectified?.enhanced?.previewUrl
    ?? dewarp
    ?? page.rectified?.previewUrl
    ?? null
}

/**
 * C-2：印刷线保护默认开启（`avoid_printed_lines` 默认 true）。
 * 新页、旧会话快照没收这个字段时都按 true 走；只有用户显式关掉过（存了 false）才关。
 */
export function defaultAvoidPrintedLines(erased?: { avoidPrintedLines?: boolean } | null): boolean {
  return erased?.avoidPrintedLines ?? true
}

/**
 * 大画布读取完整成品；`resultPreviewOf` 的 256px data URL 只给队列缩略图和失败兜底。
 * 与导出共用 artifactHandleOf 的层优先级，避免去手写/打印预览看见旧层或模糊小图。
 */
export function resultFullUrlOf(page: ScanPage): string | null {
  const handle = artifactHandleOf(page)
  return (handle ? artifactDownloadUrl({ id: handle }) : null) ?? resultPreviewOf(page)
}

export function useImageFixWorkspace() {
  const [pages, setPages] = useState<ScanPage[]>([])
  const [selectedUid, setSelectedUid] = useState<string | null>(null)
  const [settings, setSettings] = useState<LayoutSettings>(DEFAULT_LAYOUT)
  const [queuedTasks, setQueuedTasks] = useState(0)
  const [autoCorrect, setAutoCorrectState] = useState(() => {
    try { return localStorage.getItem("ant-imagefix-auto-correct") !== "0" } catch { return true }
  })
  const autoCorrectRef = useRef(autoCorrect)
  autoCorrectRef.current = autoCorrect
  const setAutoCorrect = useCallback((value: boolean) => {
    setAutoCorrectState(value)
    autoCorrectRef.current = value
    try { localStorage.setItem("ant-imagefix-auto-correct", value ? "1" : "0") } catch { /* 忽略 */ }
  }, [])
  /** 自动矫正关闭时，addFiles 通过它把新页直接落成原图（keepOriginal 定义在后面）。 */
  const keepOriginalRef = useRef<(uid: string) => void>(() => {})
  const [lastExport, setLastExport] = useState<ExportResponse | null>(null)
  const [exportError, setExportError] = useState<KernelFailure | null>(null)
  const [isExporting, setIsExporting] = useState(false)
  const [importNotes, setImportNotes] = useState<string[]>([])
  const [enhanceMode, setEnhanceModeState] = useState<EnhancePreset>("auto")
  /** 串行链里的异步任务读不到最新 state，档位另存一份同步真源。 */
  const enhanceRef = useRef<EnhancePreset>("auto")
  const [deshadowAi, setDeshadowAiState] = useState(false)
  const deshadowAiRef = useRef(false)
  const [demoire, setDemoireState] = useState(false)
  const demoireRef = useRef(false)
  const [enhanceParams, setEnhanceParamsState] = useState<EnhanceParams>(() => enhanceParamDefaults("auto"))
  /** 同上：滑杆调参在异步链里读，参数也必须有 ref 这份同步真源。 */
  const enhanceParamsRef = useRef<EnhanceParams>(enhanceParamDefaults("auto"))
  /** 各档记住自己的自定义参数：来回对比档位时不丢调好的值。 */
  const enhanceParamsByModeRef = useRef<Partial<Record<EnhancePreset, EnhanceParams>>>({})
  /** 滑杆 live 重增强只打当前页：防抖计时器 + 选中页的同步真源。 */
  const paramTimerRef = useRef<number | null>(null)
  const selectedUidRef = useRef<string | null>(null)
  /** 单页删除的 5 秒提示窗：页从可见队列摘掉，但文件与回显先保留。 */
  const [pendingRemoval, setPendingRemoval] = useState<{ uid: string; filename: string; index: number } | null>(null)
  type RemovalEntry = { page: ScanPage; index: number; selectedBefore: string | null }
  const pendingRemovalRef = useRef<RemovalEntry | null>(null)
  const pendingTimerRef = useRef<number | null>(null)
  /** 5 秒后仍保留的移除栈：下一次编辑开始前，⌘Z 可逐页找回。 */
  const removedStackRef = useRef<RemovalEntry[]>([])
  const [removedCount, setRemovedCount] = useState(0)
  const MAX_REMOVAL_HISTORY = 8
  const [dewarpMode, setDewarpModeState] = useState<DewarpMethod>("auto")
  /** 同上：拉直调用在异步链里，档位必须有 ref 这份同步真源。 */
  const dewarpModeRef = useRef<DewarpMethod>("auto")
  const setDewarpMode = useCallback((mode: DewarpMethod) => {
    dewarpModeRef.current = mode
    setDewarpModeState(mode)
  }, [])
  const [dewarpModelId, setDewarpModelIdState] = useState(() => {
    try { return localStorage.getItem("ant-imagefix-dewarp-model") ?? "default" } catch { return "default" }
  })
  const dewarpModelIdRef = useRef(dewarpModelId)
  const [dewarpModels, setDewarpModels] = useState<DewarpModelOption[]>([])
  const setDewarpModelId = useCallback((modelId: string) => {
    dewarpModelIdRef.current = modelId
    setDewarpModelIdState(modelId)
    try { localStorage.setItem("ant-imagefix-dewarp-model", modelId) } catch { /* 忽略 */ }
  }, [])
  const refreshDewarpModels = useCallback(async () => {
    const res = await kernelClient.listModels()
    if (!res.ok) return
    const models = res.data.installed
      .filter((model) => model.task === "doc-dewarp" && model.status === "ready")
      .map(({ id, name }) => ({ id, name }))
    setDewarpModels(models)
    const next = reconcileDewarpModel(dewarpModelIdRef.current, models)
    if (next !== dewarpModelIdRef.current) setDewarpModelId(next)
  }, [setDewarpModelId])
  useEffect(() => {
    void refreshDewarpModels()
    window.addEventListener("ant:models-changed", refreshDewarpModels)
    return () => window.removeEventListener("ant:models-changed", refreshDewarpModels)
  }, [refreshDewarpModels])

  const storeRef = useRef(new Map<string, File>())
  const pagesRef = useRef<ScanPage[]>([])
  // 双队列串行闸抽在 lib/imagefix/task-queue（纯模块，竞态测试在 test 里）。
  const taskQueueRef = useRef<TaskQueue | null>(null)
  if (!taskQueueRef.current) {
    taskQueueRef.current = createTaskQueue((delta) => setQueuedTasks((n) => Math.max(0, n + delta)))
  }
  /**
   * 异步链上的**同步真源**：setPages 之后到 React 提交渲染之间有一段空隙，
   * 而串行链的下一步是个微任务，可能在那之前就跑到 —— 那时读 state 会读到旧值
   * （比如 detect 刚写的 imageSize 还不在 state 里，rectify 就会误报「没有尺寸」）。
   * 顺序仍以 pagesRef 为准（重排只发生在用户点箭头时，不与能力调用抢跑）。
   */
  const dataRef = useRef(new Map<string, ScanPage>())
  const pageGenRef = useRef(new Map<string, number>())

  const nextTaskTicket = useCallback((uid: string, slot: string): (() => boolean) => {
    const key = `${uid}:${slot}`
    const next = (pageGenRef.current.get(key) ?? 0) + 1
    pageGenRef.current.set(key, next)
    return () => pageGenRef.current.get(key) === next
  }, [])

  useEffect(() => {
    pagesRef.current = pages
  }, [pages])

  useEffect(() => {
    selectedUidRef.current = selectedUid
  }, [selectedUid])

  useEffect(() => {
    if (typeof window === "undefined") return
    const onRestart = () => {
      const current = pagesRef.current
      if (current.length === 0) return
      let anyUpdated = false
      for (const p of current) {
        if (!storeRef.current.has(p.uid)) continue
        const latest = dataRef.current.get(p.uid) ?? p
        dataRef.current.set(p.uid, {
          ...latest,
          handleId: undefined,
          notice: "本地处理服务已恢复，后续操作会自动重新上传",
        })
        anyUpdated = true
      }
      if (!anyUpdated) return
      setPages((prev) => prev.map((p) => {
        if (!storeRef.current.has(p.uid)) return p
        return { ...p, handleId: undefined, notice: "本地处理服务已恢复，后续操作会自动重新上传" }
      }))
    }
    window.addEventListener(KERNEL_RESTARTED_EVENT, onRestart)
    return () => window.removeEventListener(KERNEL_RESTARTED_EVENT, onRestart)
  }, [])

  useEffect(() => () => {
    if (paramTimerRef.current !== null) window.clearTimeout(paramTimerRef.current)
    // 卸载时释放所有可撤销删除的回显/文件，避免 store/objectURL 泄漏。
    if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current)
    const pending = pendingRemovalRef.current
    if (pending) {
      URL.revokeObjectURL(pending.page.localUrl)
      storeRef.current.delete(pending.page.uid)
      pendingRemovalRef.current = null
    }
    for (const entry of removedStackRef.current) {
      URL.revokeObjectURL(entry.page.localUrl)
      storeRef.current.delete(entry.page.uid)
    }
    removedStackRef.current = []
  }, [])

  const patch = useCallback((uid: string, next: Partial<ScanPage>) => {
    const current = dataRef.current.get(uid)
    if (!current) return
    const merged: ScanPage = { ...current, ...next }
    merged.recipe = derivePageRecipe(merged, enhanceRef.current, enhanceParamsRef.current, dewarpModeRef.current, dewarpModelIdRef.current)
    dataRef.current.set(uid, merged)
    setPages((prev) => prev.map((p) => (p.uid === uid ? merged : p)))
  }, [])

  const snapshot = useCallback((uid: string): ScanPage | undefined => dataRef.current.get(uid), [])

  /** 页序按队列显示顺序，内容按同步真源取（见 dataRef）。 */
  const orderedPages = useCallback(
    () => pagesRef.current.map((p) => dataRef.current.get(p.uid) ?? p),
    [],
  )

  /**
   * 失败必须同时清 `needsReview`：否则顶栏会把「校正失败」的页当成「待确认」，
   * 并在有失败页时仍然显示「全部页面已就绪」。
   */
  const fail = useCallback(
    (uid: string, failure: KernelFailure) => {
      announceDown(failure)
      patch(uid, { status: "failed", needsReview: false, error: failure })
    },
    [patch],
  )

  const enqueue = taskQueueRef.current.enqueue

  const uploadSource = useCallback(
    async (uid: string): Promise<string> => {
      const file = storeRef.current.get(uid)
      if (!file) {
        throw new OpError({ code: "unknown", message: "这一页的本地文件已不在队列里，请重新导入", retryable: false })
      }
      patch(uid, { status: "uploading", error: null })
      const result = await kernelClient.uploadImage(file, { module: "imagefix" })
      if (!result.ok) {
        fail(uid, result.error)
        throw new OpError(result.error)
      }
      patch(uid, {
        handleId: result.data.id,
        imageSize: result.data.width && result.data.height
          ? { width: result.data.width, height: result.data.height }
          : snapshot(uid)?.imageSize,
      })
      return result.data.id
    },
    [fail, patch],
  )

  /**
   * 带句柄续期的能力调用：`buildInput` 拿到最终句柄再拼 input，
   * 所以过期重传之后调用方不必关心 handle 换过。
   */
  const invokeStable = useCallback(
    async <T,>(uid: string, capability: string, buildInput: () => Record<string, unknown>): Promise<T> => {
      let handleId = snapshot(uid)?.handleId ?? ""
      if (!handleId) handleId = await uploadSource(uid)
      const send = (h: string) => kernelClient.invoke<T>(capability, { image: h, ...buildInput() })
      try {
        return unwrap(await send(handleId))
      } catch (err) {
        if (err instanceof OpError && isStaleHandleFailure(err.failure)) {
          patch(uid, { handleId: undefined, notice: "这一页的临时凭据过期了，已自动重新上传并接着跑" })
          return unwrap(await send(await uploadSource(uid)))
        }
        throw err
      }
    },
    [patch, snapshot, uploadSource],
  )

  const rectifyWith = useCallback(
    async (page: ScanPage, quad: Quad): Promise<RectifyResponse> => {
      const dims = page.imageSize
      if (!dims) throw new OpError({ code: "unknown", message: "还没有图像尺寸，先跑一次找边", retryable: false })
      const clamped = clampQuad(quad, dims)
      const res = await invokeStable<RectifyResponse>(page.uid, CAP_RECTIFY, () => ({ quad: quadToInput(clamped) }))
      return { ...res, content_cut: res.content_cut ?? { x: 0, y: 0, w: res.width, h: res.height } }
    },
    [invokeStable],
  )

  /** 校正成功后落到页面对象上；`需检查` 的判据见文件头第 2 条。 */
  const applyRectify = useCallback(
    (uid: string, res: RectifyResponse, quad: Quad, editedBefore: boolean) => {
      const page = snapshot(uid)
      const artifact: RectifiedArtifact = {
        handleId: res.result.id,
        previewUrl: res.result.previewUrl,
        width: res.width,
        height: res.height,
        marginPx: res.margin_px,
        marginOk: res.margin_ok !== false,
        requiredMarginPx: res.required_margin_px,
        safetyMm: res.safety_mm,
        contentCut: res.content_cut,
        contentCutRisk: !!res.content_cut_risk,
        needsReview: !!res.needs_review,
        paper: res.paper ?? "auto",
        dpi: res.dpi,
        skewDeg: res.skew_deg ?? null,
        skewApplied: !!res.skew_applied,
        skewReason: res.skew_reason ?? null,
        ms: res.timings?.rectify_ms,
        // 四角变了，旧的拉直/增强/曲边全部作废 —— 留着会把上一轮的几何套到新裁切上。
        dewarped: undefined,
        enhanced: null,
      }
      const selfIssues = artifact.needsReview || artifact.contentCutRisk || !artifact.marginOk
      const reviewed = editedBefore ? selfIssues : (page?.needsReview ?? false) || selfIssues
      patch(uid, {
        rectified: artifact,
        quad,
        needsReview: reviewed,
        status: reviewed ? "needs_review" : "ready",
        notice: null,
        error: null,
      })
      return artifact
    },
    [patch, snapshot],
  )

  // ── 增强（转扫描件观感）─────────────────────────────────────────────────
  const enhanceWith = useCallback(async (handleId: string, mode: EnhanceMode, params: EnhanceParams): Promise<EnhancedArtifact> => {
    const res = unwrap(await kernelClient.invoke<EnhanceResponse>(CAP_ENHANCE, {
      image: handleId,
      mode,
      params,
      // `auto` 而非 `force`：DocShadow 是可选档，没装权重时内核回退常规去阴影并如实
      // 回 metrics；`force` 会让没装模型的机器每次增强都吃一个 WEIGHT_MISSING 失败。
      deshadow_ai: deshadowAiRef.current ? "auto" : "off",
      demoire: demoireRef.current,
    }))
    return {
      handleId: res.result.id,
      previewUrl: res.result.previewUrl,
      mode: res.mode,
      applied: !!res.applied,
      reason: res.reason ?? null,
      ms: res.timings?.enhance_ms,
      params: res.params ?? params,
      preset: mode,
      deshadow: res.metrics?.deshadow_ai
        ? {
            applied: !!res.metrics.deshadow_ai.applied,
            reason: res.metrics.deshadow_ai.reason ?? null,
            model: res.metrics.deshadow_ai.model ?? null,
            ms: res.metrics.deshadow_ai.ms,
          }
        : null,
    }
  }, [])

  /** 按当前拉直档位跑：auto 优先 UVDoc 模型、平纸/缺权重落文本行档；text 只跑文本行；uvdoc 只跑模型。 */
  const dewarpWith = useCallback(async (
    handleId: string,
    methodOverride?: DewarpMethod,
    modelId = dewarpModelIdRef.current,
  ): Promise<NonNullable<RectifiedArtifact["dewarped"]>> => {
    const res = unwrap(await kernelClient.invoke<DewarpResponse>(CAP_DEWARP,
      { image: handleId, method: methodOverride ?? dewarpModeRef.current, cropped: true, model: modelId }))
    return {
      handleId: res.result.id,
      previewUrl: res.result.previewUrl,
      applied: !!res.applied,
      reason: res.reason ?? null,
      method: res.method ?? "text",
      modelId: res.model ?? modelId,
      modelName: res.model_name ?? (modelId === "default" ? "默认展平模型" : undefined),
      modelUsed: !!res.model_used,
    }
  }, [])

  /**
   * 增强失败不升级成页失败：几何已经校正好了，退回「校正原图」仍然可导出，
   * 但必须在页面上留一句人话，不能让用户以为已经增强过。
   */
  /**
   * 把擦除层**按已存笔画重放**到当前成品上（底图 = 去掉擦除层后的 artifactHandleOf）。
   *
   * 擦除是几何+增强之后的终态工序，底图一旦被重出（重增强、换档、句柄过期重建、
   * 同四角重校正），旧擦除层就和新底图脱节：要么成品退回「没擦过」（导出静默丢擦除），
   * 要么旧擦除层盖住新增强（调参不生效）。所以所有重出底图的路径都要走这里。
   *
   * - `ok`        重放成功，擦除层已换到新底图上；
   * - `dropped`   底图画幅变了（四角改过），笔画坐标作废，擦除层已清掉并提示重擦；
   * - `failed`    内核调用失败，状态不动（调用方决定是保留旧层还是判这一页失败）。
   */
  const reapplyErase = useCallback(
    async (uid: string, prev: NonNullable<RectifiedArtifact["erased"]>): Promise<"ok" | "dropped" | "failed"> => {
      const page = snapshot(uid)
      const latest = page?.rectified
      const brush = prev.brushStrokes ?? []
      const colorInk = Boolean(prev.colorInk)
      if (!page || !latest || !prev.applied || (brush.length === 0 && !colorInk)) return "failed"
      const { erased: _old, ...withoutErase } = latest
      const baseHandle = artifactHandleOf({ ...page, rectified: withoutErase })
      if (!baseHandle) return "failed"
      const restore = prev.restoreStrokes ?? []
      const avoid = prev.avoidPrintedLines ?? true
      try {
        const res = unwrap(await kernelClient.invoke<EraseResponse>(CAP_ERASE, {
          image: baseHandle,
          mode: colorInk ? "color_ink" : "manual",
          brush,
          restore,
          avoid_printed_lines: avoid,
        }))
        const cur = snapshot(uid)?.rectified ?? latest
        const { erased: _stale, ...rest } = cur
        const sizeChanged = !!prev.baseSize
          && (prev.baseSize.width !== res.width || prev.baseSize.height !== res.height)
        if (sizeChanged || !res.applied) {
          patch(uid, {
            rectified: rest,
            notice: sizeChanged
              ? "这一页的画幅变了（四角改过），之前的擦除笔画已作废：请在新成品上重新擦除"
              : "擦除笔画已全部被恢复笔刷抵消，擦除层已清掉",
          })
          return "dropped"
        }
        patch(uid, {
          rectified: {
            ...rest,
            erased: {
              ...prev,
              handleId: res.result.id,
              previewUrl: res.result.previewUrl,
              applied: true,
              strokes: res.strokes,
              ms: res.timings?.erase_ms,
              eraseBaseHandle: baseHandle,
              baseSize: { width: res.width, height: res.height },
            },
          },
        })
        return "ok"
      } catch {
        return "failed"
      }
    },
    [patch, snapshot],
  )

  const applyEnhance = useCallback(
    async (uid: string, artifact: RectifiedArtifact, handleId: string, override?: { mode: EnhancePreset; params: EnhanceParams }) => {
      const mode = override?.mode ?? enhanceRef.current
      if (mode === "photo") return
      const params = override?.params ?? enhanceParamsRef.current
      try {
        const enhanced = await enhanceWith(handleId, mode, params)
        const latest = snapshot(uid)?.rectified ?? artifact
        patch(uid, { rectified: { ...latest, enhanced } })
        // 擦过的页：擦除层是在旧增强图上算的，且优先级最高 —— 不重放的话新增强永远看不到。
        if (latest.erased?.applied) {
          const outcome = await reapplyErase(uid, latest.erased)
          if (outcome === "failed") {
            patch(uid, { notice: "增强已更新，但擦除层没能在新增强图上重算：当前预览/导出仍是旧增强 + 擦除，可重新擦一笔触发重算" })
          }
        }
      } catch (err) {
        const failure = toFailure(err)
        const latest = snapshot(uid)?.rectified
        patch(uid, {
          ...(latest ? { rectified: { ...latest, enhanced: null } } : {}),
          notice: `这一页增强未生效：${humanizeKernelFailure(failure)}。导出仍可用，只是保持校正原图`,
        })
      }
    },
    [enhanceWith, patch, reapplyErase, snapshot],
  )

  // ── 找边 ────────────────────────────────────────────────────────────────
  const runRectify = useCallback(
    (uid: string, quad: Quad, opts?: { edited?: boolean; priority?: "high" | "normal" }) => {
      const priority = opts?.priority ?? (opts?.edited ? "high" : "normal")
      const isCurrent = nextTaskTicket(uid, "rectify")
      enqueue(async () => {
        if (!isCurrent()) return
        const page = snapshot(uid)
        if (!page) return
        patch(uid, { status: "rectifying", quad, quadEdited: opts?.edited ?? page.quadEdited, error: null })
        // applyRectify 会换掉底图并清空擦除层：先记下旧擦除层，几何没变时原样重放。
        const prevErased = page.rectified?.erased?.applied ? page.rectified.erased : undefined
        const prevQuad = page.quad
        const prevDewarp = page.rectified?.dewarped
        try {
          const res = await rectifyWith({ ...page, quadEdited: opts?.edited ?? page.quadEdited }, quad)
          const artifact = applyRectify(uid, res, quad, opts?.edited ?? page.quadEdited)

          // 粗校正之后先拉直，再增强：增强只改明暗，顺序反了就得对弯图重跑一遍。
          let base = artifact
          if (enhanceRef.current !== "photo") patch(uid, { status: "rectifying" })
          try {
            const dp = await dewarpWith(artifact.handleId)
            base = { ...artifact, dewarped: dp }
            patch(uid, { rectified: base })
          } catch {
            // 拉直失败不升级成页失败：几何已经校正，继续用校正原图，别让人卡在这一页。
          }

          if (enhanceRef.current !== "photo") {
            await applyEnhance(uid, base, base.dewarped?.applied ? base.dewarped.handleId : base.handleId)
          }
          if (prevErased) {
            // 笔画是成品像素坐标：四角或拉直结果一变，同一坐标就指向别的内容，
            // 重放会误擦题干（违反「宁可少擦，不可误擦」）—— 只有几何完全一致才重放。
            const sameGeometry = !!prevQuad && sameQuad(prevQuad, quad)
              && !!prevDewarp?.applied === !!base.dewarped?.applied
              && (prevDewarp?.method ?? null) === (base.dewarped?.method ?? null)
            if (!sameGeometry) {
              patch(uid, { notice: "四角或拉直结果变了，之前的擦除笔画已作废：请在新成品上重新擦除" })
            } else if (await reapplyErase(uid, prevErased) === "failed") {
              patch(uid, { notice: "重新校正后没能重放擦除笔画：这一页当前是未擦除的成品，请重新擦除" })
            }
          }
          patch(uid, { status: snapshot(uid)?.needsReview ? "needs_review" : "ready" })
        } catch (err) {
          fail(uid, toFailure(err))
        }
      }, { priority })
    },
    [applyEnhance, applyRectify, dewarpWith, enqueue, fail, nextTaskTicket, patch, reapplyErase, rectifyWith, snapshot],
  )

  const runDetect = useCallback(
    (uid: string, opts: { ignoreBlank?: boolean } = {}) => {
      enqueue(async () => {
        patch(uid, { status: "detecting", error: null })
        if (opts.ignoreBlank) {
          patch(uid, { blank: { blank: false, category: "content", confidence: 0, coverage: 0 } })
        } else {
          try {
            const blankRes = await invokeStable<DetectBlankResponse>(uid, CAP_BLANK, () => ({}))
            const category = blankRes.category ?? (blankRes.blank ? "blank" : "content")
            patch(uid, {
              blank: { blank: blankRes.blank, category, confidence: blankRes.confidence, coverage: blankRes.coverage },
              imageSize: blankRes.size
                ? { width: blankRes.size.width, height: blankRes.size.height }
                : snapshot(uid)?.imageSize,
            })
            if (category === "blank") {
              // 空白背面不跑找边/校正：正常终态，打印计划按「空白页」跳过。
              patch(uid, {
                status: "ready",
                needsReview: false,
                flags: [],
                reason: null,
                reasonDetail: null,
                quad: null,
                detectedQuad: null,
                notice: null,
              })
              return
            }
          } catch {
            // 老内核或能力缺席：空白检测不可用不拦住找边，按普通页处理。
          }
        }
        try {
          const res = await invokeStable<DetectResponse>(uid, CAP_DETECT, () => ({}))
          const dims: ImageDims = { width: res.image.width, height: res.image.height }
          const quad = asQuad(res.quad)
          const page = snapshot(uid)
          const keepEdited = !!page?.quadEdited && !!page?.quad
          const working = keepEdited ? clampQuad(page!.quad as Quad, dims) : quad ? copyQuad(quad) : fallbackQuad(dims)
          const reviewed = !!res.needs_review || quad === null
          patch(uid, {
            imageSize: dims,
            detectedQuad: quad,
            quad: working,
            quadEdited: keepEdited,
            confidence: res.confidence,
            confidenceThreshold: res.confidence_threshold,
            flags: res.flags ?? [],
            reason: res.reason ?? null,
            reasonDetail: res.reason_detail ?? null,
            modelMs: res.timings?.model_ms,
            checkMs: res.timings?.check_ms,
            needsReview: reviewed,
            status: reviewed ? "needs_review" : "ready",
            notice: null,
          })
          // GEOMETRY_CHECK / EDGE_NOT_FOUND 不自动放行：那两类正是「自动结果会静默错」的。
          if (quad && !reviewed && res.reason !== "GEOMETRY_CHECK") {
            runRectify(uid, working, { edited: keepEdited })
          }
        } catch (err) {
          fail(uid, toFailure(err))
        }
      })
    },
    [enqueue, fail, invokeStable, patch, runRectify, snapshot],
  )

  /** 空白误判的唯一出口：强制按普通页重新找边/校正。 */
  const forceProcessPage = useCallback((uid: string) => {
    runDetect(uid, { ignoreBlank: true })
  }, [runDetect])

  /** OCR 方向检测：只落建议，不自动旋转。同一时刻由队列串行执行。 */
  const checkOrientation = useCallback((uid: string) => {
    return enqueue(async () => {
      const page = snapshot(uid)
      if (!page || page.blank?.blank || page.orientationBusy) return
      patch(uid, { orientationBusy: true })
      try {
        const res = await invokeStable<DetectOrientationResponse>(uid, CAP_ORIENTATION, () => ({}))
        patch(uid, {
          orientationBusy: false,
          orientation: { suggestion: res.suggestion ?? null, confidence: res.confidence, engine: res.engine ?? "" },
        })
      } catch (err) {
        patch(uid, { orientationBusy: false })
        throw err
      }
    })
  }, [enqueue, invokeStable, patch, snapshot])

  /** 180° 翻正：在客户端旋转原图并以同一页 uid 重跑流水线；已出的成品会被重做。 */
  const rotatePage = useCallback(
    (uid: string) => {
      enqueue(async () => {
        const page = snapshot(uid)
        const file = storeRef.current.get(uid)
        if (!page || !file) return
        const prevStatus = page.status
        patch(uid, { status: "uploading", error: null, notice: null })
        try {
          const rotated = await rotateFile180(file)
          storeRef.current.set(uid, rotated)
          URL.revokeObjectURL(page.localUrl)
          patch(uid, {
            filename: rotated.name,
            bytes: rotated.size,
            localUrl: URL.createObjectURL(rotated),
            handleId: undefined,
            detectedQuad: null,
            quad: null,
            quadEdited: false,
            confidence: undefined,
            confidenceThreshold: undefined,
            flags: [],
            reason: null,
            reasonDetail: null,
            needsReview: false,
            rectified: null,
            blank: null,
            recipe: null,
            flipped: true,
            orientation: { suggestion: 0, confidence: 1, engine: "flipped" },
            orientationBusy: false,
            status: "queued",
          })
          runDetect(uid)
        } catch {
          patch(uid, { status: prevStatus, notice: "这一页旋转失败，已保持原图" })
        }
      })
    },
    [enqueue, patch, runDetect, snapshot],
  )

  // ── 拉直（D-4：可用性由 /api/status 决定，不可用时界面根本不该走到这里）────
  const runDewarp = useCallback(
    (uid: string, methodOverride?: DewarpMethod) => {
      const method = methodOverride ?? dewarpModeRef.current
      const modelId = dewarpModelIdRef.current
      const isCurrent = nextTaskTicket(uid, "dewarp")
      enqueue(async () => {
        if (!isCurrent()) return
        const page = snapshot(uid)
        const artifact = page?.rectified
        if (!page || !artifact) {
          patch(uid, { notice: "这一页还没有校正成品：先跑找边或把四角拖好" })
          return
        }
        if (artifact.raw) {
          patch(uid, { notice: "保留原图的页不参与拉直：先按四角校正，或改用曲边修正" })
          return
        }
        const prevErased = artifact.erased?.applied ? artifact.erased : undefined
        patch(uid, { status: "rectifying", error: null })
        try {
          let didReRectify = false
          let res: DewarpResponse
          try {
            res = unwrap(await kernelClient.invoke<DewarpResponse>(CAP_DEWARP,
              { image: artifact.handleId, method, cropped: true, model: modelId }))
          } catch (err) {
            // 过期的是**产物**句柄，重传原图没用 —— 只能按当前四角重新校正一次。
            if (err instanceof OpError && isStaleHandleFailure(err.failure) && page.quad && page.imageSize) {
              patch(uid, { notice: "校正成品已过期，正在按当前四角重新校正" })
              const fresh = await rectifyWith(page, page.quad)
              applyRectify(uid, fresh, page.quad, page.quadEdited)
              didReRectify = true
              res = unwrap(await kernelClient.invoke<DewarpResponse>(CAP_DEWARP,
                { image: fresh.result.id, method, cropped: true, model: modelId }))
            } else {
              throw err
            }
          }
          const latest = snapshot(uid)?.rectified ?? artifact
          const withDewarp: RectifiedArtifact = {
            ...latest,
            dewarped: {
              handleId: res.result.id,
              previewUrl: res.result.previewUrl,
              applied: !!res.applied,
              reason: res.reason ?? null,
              method: res.method ?? "text",
              modelId: res.model ?? modelId,
              modelName: res.model_name ?? (modelId === "default" ? "默认展平模型" : undefined),
              modelUsed: !!res.model_used,
              ...(latest.dewarped?.curves ? { curves: latest.dewarped.curves } : {}),
            },
            // 拉直换了底图，旧增强作废；拉直生效后按当前档位重跑。
            enhanced: res.applied ? null : latest.enhanced,
            // 拉直生效改变画面几何，旧擦除笔画坐标不再对应原位置。
            ...(res.applied ? { erased: undefined } : {}),
          }
          patch(uid, {
            rectified: withDewarp,
            status: snapshot(uid)?.needsReview ? "needs_review" : "ready",
            notice: res.applied
              ? (prevErased ? "拉直改变了画面几何，之前的擦除笔画已作废：请在新成品上重新擦除" : null)
              : `拉直未生效：${res.reason ?? "未给出原因"}`,
          })
          if (res.applied && enhanceRef.current !== "photo") {
            patch(uid, { status: "rectifying" })
            await applyEnhance(uid, withDewarp, res.result.id)
            patch(uid, { status: snapshot(uid)?.needsReview ? "needs_review" : "ready" })
          } else if (!res.applied && didReRectify && prevErased) {
            if (enhanceRef.current !== "photo") {
              patch(uid, { status: "rectifying" })
              await applyEnhance(uid, withDewarp, withDewarp.handleId)
            }
            if (await reapplyErase(uid, prevErased) === "failed") {
              patch(uid, { notice: "校正成品已重算，但之前的擦除笔画没能重放：请重新擦除" })
            }
            patch(uid, { status: snapshot(uid)?.needsReview ? "needs_review" : "ready" })
          }
        } catch (err) {
          fail(uid, toFailure(err))
        }
      }, { priority: "high" })
    },
    [applyEnhance, applyRectify, enqueue, fail, nextTaskTicket, patch, reapplyErase, rectifyWith, snapshot],
  )

  // ── 手写擦除（C-2 半自动档：笔刷 → 7px 外扩 → NS 填补）──────────────────
  /**
   * 在**当前最终成品**上擦除（几何+增强之后的 handle）。每次调用产出一个新 handle，
   * 旧的进 `undoStack` 供撤销。返回是否真的改了东西（applied）—— 空笔刷不算改。
   * brush 坐标用的是成品像素坐标（与内核对齐，页面画布按实际尺寸映射）。
   */
  /**
   * 手写擦除（C-2）：**始终从「擦除前的底图」重算**，把累计的「擦」+「恢复」两批笔画一起送。
   * 这样恢复笔刷是精确的区域还原，不会叠加伪影；撤销也只需弹出最后一笔后重算。
   * `resolveBase()` 返回当前底图句柄（无擦除时就是当前成品）。
   */
  type Brushes = Array<{ points: Array<[number, number]>; radius?: number }>
  /** 撤销后留下的那一笔，供 Shift+Cmd/Ctrl+Z 重做；新笔画一落就清空。 */
  type EraseStep = { kind: "brush" | "restore"; stroke: Brushes[number]; avoidPrintedLines: boolean; baseSize?: { width: number; height: number } }
  const eraseRedoRef = useRef<Record<string, EraseStep[]>>({})

  const recomputeErase = useCallback(
    async (uid: string, brushList: Brushes, restoreList: Brushes, avoidPrintedLines: boolean) => {
      const page = snapshot(uid)
      const latest = page?.rectified
      if (!page || !latest) return false
      // 底图：首次擦除前就是当前成品；之后固定用 erased.eraseBaseHandle（不随每次擦除漂移）。
      const baseHandle = latest.erased?.eraseBaseHandle ?? artifactHandleOf(page)
      if (!baseHandle) {
        patch(uid, { notice: "这一页还没有校正成品：先跑找边/校正再擦除" })
        return false
      }
      const keepColorInk = Boolean(latest.erased?.colorInk)
      patch(uid, { status: "rectifying", error: null })
      try {
        const res = unwrap(await kernelClient.invoke<EraseResponse>(CAP_ERASE, {
          image: baseHandle,
          mode: keepColorInk ? "color_ink" : "manual",
          brush: brushList,
          restore: restoreList,
          avoid_printed_lines: avoidPrintedLines,
        }))
        const cur = snapshot(uid)?.rectified ?? latest
        if (!res.applied) {
          // 全部被 restore 抵消（或没画）：清掉擦除层，回到原成品
          const { erased: _drop, ...rest } = cur
          patch(uid, { status: page.status, notice: "没有可擦的区域（可能都被恢复笔刷抵消了）", rectified: { ...rest } })
          return false
        }
        patch(uid, {
          // 擦除不等于人工确认：原本「需检查」的页擦完仍要留在待确认里（ANTBOX.md §3.1）。
          status: snapshot(uid)?.needsReview ? "needs_review" : "ready",
          notice: null,
          rectified: {
            ...cur,
            erased: {
              handleId: res.result.id,
              previewUrl: res.result.previewUrl,
              applied: true,
              strokes: res.strokes,
              ms: res.timings?.erase_ms,
              eraseBaseHandle: baseHandle,
              brushStrokes: brushList,
              restoreStrokes: restoreList,
              avoidPrintedLines,
              colorInk: keepColorInk,
              baseSize: { width: res.width, height: res.height },
              beforeUrl: kernelStagedUrl(baseHandle),
            },
          },
        })
        return true
      } catch (err) {
        const failure = toFailure(err)
        patch(uid, {
          status: page.status,
          notice: isStaleHandleFailure(failure)
            ? "临时凭据已过期：请重新校正这一页后再擦"
            : `擦除失败：${humanizeKernelFailure(failure)}`,
        })
        return false
      }
    },
    [patch, snapshot],
  )

  /** 追加一批「擦除」笔画并重算。 */
  const runErase = useCallback(
    (uid: string, brush: Brushes, opts?: { avoidPrintedLines?: boolean }) => {
      delete eraseRedoRef.current[uid]
      const cur = snapshot(uid)?.rectified?.erased
      const next = [...(cur?.brushStrokes ?? []), ...brush]
      const restore = cur?.restoreStrokes ?? []
      const avoid = opts?.avoidPrintedLines ?? cur?.avoidPrintedLines ?? true
      return recomputeErase(uid, next, restore, avoid)
    },
    [recomputeErase, snapshot],
  )

  /** 预设擦除共用入口：`color_ink`（红蓝批注）、`auto_ai`（AI 去手写）、`fingers`（去边缘手指）。 */
  const runPresetErase = useCallback(
    async (uid: string, mode: "color_ink" | "auto_ai" | "fingers") => {
      delete eraseRedoRef.current[uid]
      const page = snapshot(uid)
      const latest = page?.rectified
      if (!page || !latest) return false
      const baseHandle = latest.erased?.eraseBaseHandle ?? artifactHandleOf(page)
      if (!baseHandle) {
        patch(uid, { notice: "这一页还没有校正成品：先跑找边/校正再擦除" })
        return false
      }
      const existingBrush = latest.erased?.brushStrokes ?? []
      const existingRestore = latest.erased?.restoreStrokes ?? []
      const avoidPrinted = latest.erased?.avoidPrintedLines ?? true
      const isColorInk = mode === "color_ink"
      patch(uid, { status: "rectifying", error: null })
      try {
        const res = unwrap(await kernelClient.invoke<EraseResponse>(CAP_ERASE, {
          image: baseHandle,
          mode,
          brush: existingBrush,
          restore: existingRestore,
          avoid_printed_lines: avoidPrinted,
        }))
        const cur = snapshot(uid)?.rectified ?? latest
        if (!res.applied) {
          patch(uid, {
            status: page.status,
            notice: isColorInk
              ? "当前页未检测到红蓝批注"
              : mode === "fingers"
                ? "当前页边缘未检测到明显手指"
                : "当前页未检测到可擦除的手写内容",
          })
          return false
        }
        patch(uid, {
          status: snapshot(uid)?.needsReview ? "needs_review" : "ready",
          notice: null,
          rectified: {
            ...cur,
            erased: {
              handleId: res.result.id,
              previewUrl: res.result.previewUrl,
              applied: true,
              strokes: res.strokes,
              ms: res.timings?.erase_ms,
              eraseBaseHandle: baseHandle,
              brushStrokes: cur.erased?.brushStrokes ?? existingBrush,
              restoreStrokes: cur.erased?.restoreStrokes ?? existingRestore,
              avoidPrintedLines: cur.erased?.avoidPrintedLines ?? avoidPrinted,
              colorInk: isColorInk ? true : cur.erased?.colorInk,
              baseSize: { width: res.width, height: res.height },
              beforeUrl: kernelStagedUrl(baseHandle),
            },
          },
        })
        return true
      } catch (err) {
        const failure = toFailure(err)
        const label = isColorInk ? "去红蓝批注" : mode === "fingers" ? "去边缘手指" : "AI 去手写"
        patch(uid, {
          status: page.status,
          notice: `${label}失败：${humanizeKernelFailure(failure)}`,
        })
        return false
      }
    },
    [patch, snapshot],
  )

  const runColorInkErase = useCallback((uid: string) => runPresetErase(uid, "color_ink"), [runPresetErase])
  const runAiErase = useCallback((uid: string) => runPresetErase(uid, "auto_ai"), [runPresetErase])
  const runFingerErase = useCallback((uid: string) => runPresetErase(uid, "fingers"), [runPresetErase])

  /** 书籍双页中缝检测与拆分展平，拆分后作为左/右两页插入列表。 */
  const runSplitSpread = useCallback(
    async (uid: string) => {
      const page = snapshot(uid)
      if (!page) return false
      const srcHandle = artifactHandleOf(page) ?? page.handleId
      if (!srcHandle) {
        patch(uid, { notice: "请先等待页面上传或校正完成" })
        return false
      }
      patch(uid, { status: "rectifying", error: null })
      try {
        const res = unwrap(await kernelClient.invoke<SplitSpreadResponse>(CAP_SPLIT_SPREAD, {
          image: srcHandle,
          dewarp_method: dewarpModeRef.current,
        }))
        if (!res.applied || res.pages.length < 2) {
          patch(uid, {
            status: snapshot(uid)?.needsReview ? "needs_review" : (snapshot(uid)?.rectified ? "ready" : page.status),
            notice: `双页没拆开：${SPLIT_REASON[res.reason ?? ""] ?? res.reason ?? "未检测到明显的双页书籍中缝"}`,
          })
          return false
        }
        const stamp = Date.now()
        const splitPages: ScanPage[] = res.pages.map((p, idx) => {
          const sideLabel = p.side === "left" ? "左页" : "右页"
          return {
            uid: `${uid}-split-${p.side}-${stamp}-${idx}`,
            filename: `${page.filename.replace(/(\.[^.]+)?$/, "")}-${sideLabel}.png`,
            bytes: page.bytes,
            localUrl: p.handle.previewUrl || page.localUrl,
            handleId: p.handle.id,
            imageSize: { width: p.width, height: p.height },
            status: "ready",
            detectedQuad: null,
            quad: null,
            quadEdited: false,
            flags: [],
            needsReview: false,
            rectified: {
              handleId: p.handle.id,
              previewUrl: p.handle.previewUrl,
              width: p.width,
              height: p.height,
              marginPx: 0,
              marginOk: true,
              contentCut: { x: 0, y: 0, w: p.width, h: p.height },
              contentCutRisk: false,
              needsReview: false,
              paper: "auto",
              dpi: p.dpi ?? 300,
              raw: true,
            },
          }
        })
        setPages((prev) => {
          const at = prev.findIndex((p) => p.uid === uid)
          if (at < 0) return [...prev, ...splitPages]
          return [...prev.slice(0, at + 1), ...splitPages, ...prev.slice(at + 1)]
        })
        patch(uid, {
          status: snapshot(uid)?.needsReview ? "needs_review" : (snapshot(uid)?.rectified ? "ready" : page.status),
          notice: `已拆分为左右两页（中缝 x=${res.split_x}px）`,
        })
        setSelectedUid(splitPages[0].uid)
        return true
      } catch (err) {
        const failure = toFailure(err)
        patch(uid, {
          status: page.status,
          notice: `双页拆页失败：${humanizeKernelFailure(failure)}`,
        })
        return false
      }
    },
    [patch, snapshot],
  )

  /** 清空当前页擦除层，回到擦除前。 */
  const clearErase = useCallback(
    (uid: string) => {
      delete eraseRedoRef.current[uid]
      const page = snapshot(uid)
      if (page?.rectified?.erased) {
        const { erased: _drop, ...rest } = page.rectified
        patch(uid, { rectified: { ...rest }, notice: null })
      }
    },
    [patch, snapshot],
  )

  /** 追加一批「恢复」笔画（区域还原被误擦处）并重算。 */
  const runRestore = useCallback(
    (uid: string, restore: Brushes, opts?: { avoidPrintedLines?: boolean }) => {
      delete eraseRedoRef.current[uid]
      const cur = snapshot(uid)?.rectified?.erased
      const brush = cur?.brushStrokes ?? []
      const next = [...(cur?.restoreStrokes ?? []), ...restore]
      const avoid = opts?.avoidPrintedLines ?? cur?.avoidPrintedLines ?? true
      return recomputeErase(uid, brush, next, avoid)
    },
    [recomputeErase, snapshot],
  )

  /** 撤销最后一笔（优先撤恢复，其次撤擦除），然后重算。 */
  const undoErase = useCallback(
    (uid: string) => {
      const cur = snapshot(uid)?.rectified?.erased
      if (!cur) return
      const brush = cur.brushStrokes ?? []
      const restore = cur.restoreStrokes ?? []
      const avoid = cur.avoidPrintedLines ?? true
      if (restore.length > 0) {
        const step: EraseStep = { kind: "restore", stroke: restore[restore.length - 1], avoidPrintedLines: avoid, baseSize: cur.baseSize }
        eraseRedoRef.current[uid] = [...(eraseRedoRef.current[uid] ?? []), step]
        return recomputeErase(uid, brush, restore.slice(0, -1), avoid)
      }
      if (brush.length > 0) {
        const step: EraseStep = { kind: "brush", stroke: brush[brush.length - 1], avoidPrintedLines: avoid, baseSize: cur.baseSize }
        eraseRedoRef.current[uid] = [...(eraseRedoRef.current[uid] ?? []), step]
        return recomputeErase(uid, brush.slice(0, -1), restore, avoid)
      }
      // 没有笔画了：清空擦除层
      const page = snapshot(uid)
      if (page?.rectified) {
        const { erased: _drop, ...rest } = page.rectified
        patch(uid, { rectified: { ...rest } })
      }
      return Promise.resolve(false)
    },
    [patch, recomputeErase, snapshot],
  )

  /** 重做刚撤销的那一笔（Shift+Cmd/Ctrl+Z、Ctrl+Y）；新的擦/恢复笔会清空重做栈。 */
  const redoErase = useCallback(
    (uid: string) => {
      const stack = eraseRedoRef.current[uid]
      const step = stack?.pop()
      if (!step) return Promise.resolve(false)
      if (stack && stack.length === 0) delete eraseRedoRef.current[uid]
      const cur = snapshot(uid)?.rectified?.erased
      // 撤销后重新校正会换画幅：旧坐标笔画不许重放到新成品上（reapplyErase 解这道，
      // redo 原来绕过了它）。
      if (step.baseSize && cur?.baseSize
          && (step.baseSize.width !== cur.baseSize.width || step.baseSize.height !== cur.baseSize.height)) {
        patch(uid, { notice: "这一页的画幅变了（四角改过），之前撤销的笔画不能再重放" })
        return Promise.resolve(false)
      }
      const brush = [...(cur?.brushStrokes ?? [])]
      const restore = [...(cur?.restoreStrokes ?? [])]
      if (step.kind === "brush") brush.push(step.stroke)
      else restore.push(step.stroke)
      return recomputeErase(uid, brush, restore, step.avoidPrintedLines)
    },
    [recomputeErase, snapshot],
  )

  /**
   * 曲边成品：`curves` 是在**原始照片**坐标里贴出来的四条边界，句柄也必须是原始照片。
   * 返回值里带上新的画幅与弯点原文 —— 句柄过期重建时靠它原样重放。
   */
  const curvesWith = useCallback(async (
    handleId: string, curves: ScanCurves, folds?: FoldLine[], modelId = dewarpModelIdRef.current,
  ) => {
    const res = unwrap(await kernelClient.invoke<CurvesResponse>(CAP_DEWARP_CURVES, {
      image: handleId,
      curves,
      paper: "auto",
      spatial: true,
      model: modelId,
      ...(folds?.length ? { folds } : {}),
    }))
    const spatial = Boolean(res.dewarp?.applied && res.dewarp.method === "uvdoc")
    const foldsApplied = Boolean(res.folds_applied)
    return {
      width: res.width,
      height: res.height,
      marginPx: res.margin_px ?? 0,
      paper: res.paper ?? "auto",
      dpi: res.dpi,
      foldsApplied,
      foldReason: res.fold_reason ?? null,
      dewarped: {
        handleId: res.result.id,
        previewUrl: res.result.previewUrl,
        applied: true,
        reason: spatial ? (res.dewarp?.reason ?? res.reason) : (res.reason ?? "手动曲边已应用"),
        method: "manual" as const,
        modelId: res.dewarp?.model ?? modelId,
        modelName: res.dewarp?.model_name ?? (modelId === "default" ? "默认展平模型" : undefined),
        modelUsed: !!res.dewarp?.model_used,
        spatial,
        curves,
        folds,
        foldsApplied,
        foldReason: res.fold_reason ?? null,
      },
    }
  }, [])

  // ── 曲边自动识别（D 档：先自动预置，再人工微调）─────────────────────────
  /**
   * 在**原始照片**上自动贴合四条纸边。只读能力：不落产物、不改页面状态。
   * `quad` 是编辑器给出的预期四角（原图像素）；不给就让内核用 classical 先检一次。
   * 返回 null 表示这一页还没有图像尺寸或调用失败，编辑器会退回直边种子。
   */
  const detectCurves = useCallback(
    async (uid: string, quad?: Quad): Promise<DetectCurvesResponse | null> => {
      const task = enqueue(async () => {
        const page = snapshot(uid)
        const dims = page?.imageSize
        if (!page || !dims) return null
        // 源图句柄过期时 invokeStable 会自动重新上传，坐标口径始终是原图像素。
        const res = await invokeStable<DetectCurvesResponse>(uid, CAP_DETECT_CURVES, () => (
          quad ? { quad: quadToInput(clampQuad(quad, dims)) } : {}
        ))
        // 只读能力不该把页面留在「上传中」：续期用的重传已经把状态改成 uploading 了。
        if (snapshot(uid)?.status === "uploading") {
          patch(uid, { status: page.needsReview ? "needs_review" : "ready" })
        }
        return res
      }, { priority: "high" })
      try {
        return await task
      } catch (err) {
        patch(uid, { notice: `自动曲边识别失败：${humanizeKernelFailure(toFailure(err))}` })
        return null
      }
    },
    [enqueue, invokeStable, patch, snapshot],
  )

  // ── 曲边吸附（P2-A）：拖完手柄松手，只把控制点吸到真纸边上 ────────────────
  /**
   * 只读能力：不改页面状态、不落产物。`quad` 是用户确认的角点（原图像素），
   * 内核据此决定哪几条边的端点要放开。吸附失败的边原样回显输入曲线。
   * 返回 null = 这一页还没有图像尺寸或调用失败（编辑器保留用户当前的手柄）。
   */
  const snapCurves = useCallback(
    async (
      uid: string, curves: ScanCurves, quad?: Quad, ranges?: SnapRanges,
    ): Promise<SnapCurvesResponse | null> => {
      const task = enqueue(async () => {
        const page = snapshot(uid)
        const dims = page?.imageSize
        if (!page || !dims) return null
        const res = await invokeStable<SnapCurvesResponse>(uid, CAP_SNAP_CURVES, () => ({
          curves,
          ...(quad ? { quad: quadToInput(clampQuad(quad, dims)) } : {}),
          ...(ranges ? { ranges } : {}),
        }))
        // 只读能力不该把页面留在「上传中」：续期用的重传已经把状态改成 uploading 了。
        if (snapshot(uid)?.status === "uploading") {
          patch(uid, { status: page.needsReview ? "needs_review" : "ready" })
        }
        return res
      }, { priority: "high" })
      try {
        return await task
      } catch (err) {
        patch(uid, { notice: `曲边吸附失败：${humanizeKernelFailure(toFailure(err))}` })
        return null
      }
    },
    [enqueue, invokeStable, patch, snapshot],
  )

  // ── 手动曲边（硬样本兜底）：四条边界直接把原图摊平，再走增强 ───────────────
  const runCurves = useCallback(
    (uid: string, curves: ScanCurves, folds?: FoldLine[]) => {
      const isCurrent = nextTaskTicket(uid, "curves")
      enqueue(async () => {
        if (!isCurrent()) return
        const page = snapshot(uid)
        if (!page?.imageSize) {
          patch(uid, { notice: "这一页还没有图像尺寸：先跑一次找边，再拉曲边" })
          return
        }
        const hadErased = !!page.rectified?.erased?.applied
        patch(uid, { status: "rectifying", error: null })
        try {
          // 曲边永远基于**原始照片**重算：连拖两次不会把上一层曲边又拉一遍。
          let handleId = snapshot(uid)?.handleId
          if (!handleId) handleId = await uploadSource(uid)
          let out: Awaited<ReturnType<typeof curvesWith>>
          try {
            out = await curvesWith(handleId, curves, folds)
          } catch (err) {
            if (!(err instanceof OpError && isStaleHandleFailure(err.failure))) throw err
            patch(uid, { notice: "这一页的临时凭据过期了，已自动重新上传并接着跑" })
            out = await curvesWith(await uploadSource(uid), curves, folds)
          }
          const nextQuad: Quad = [
            [curves.top[0][0], curves.top[0][1]],
            [curves.right[0][0], curves.right[0][1]],
            [curves.bottom[0][0], curves.bottom[0][1]],
            [curves.left[0][0], curves.left[0][1]],
          ]
          const next: RectifiedArtifact = {
            // 曲边成品本身就是几何成品：底图句柄与拉直层指向同一次输出。
            handleId: out.dewarped.handleId,
            previewUrl: out.dewarped.previewUrl,
            width: out.width,
            height: out.height,
            marginPx: out.marginPx,
            marginOk: true,
            safetyMm: 0,
            contentCut: { x: 0, y: 0, w: out.width, h: out.height },
            contentCutRisk: false,
            needsReview: false,
            paper: out.paper,
            dpi: out.dpi,
            dewarped: out.dewarped,
            enhanced: null,
          }
          const notes: string[] = []
          if (hadErased) notes.push("曲边修正改变了画面几何，之前的擦除笔画已作废：请在新成品上重新擦除")
          if (folds?.length && !out.foldsApplied) {
            notes.push(`折痕线没参与这次展开：${out.foldReason ?? "分片条件不满足"}`)
          }
          patch(uid, {
            quad: nextQuad,
            quadEdited: true,
            needsReview: false,
            rectified: next,
            notice: notes.length ? notes.join("；") : null,
          })
          if (enhanceRef.current !== "photo") {
            patch(uid, { status: "rectifying" })
            await applyEnhance(uid, next, out.dewarped.handleId)
          }
          patch(uid, { status: "ready" })
        } catch (err) {
          fail(uid, toFailure(err))
        }
      }, { priority: "high" })
    },
    [applyEnhance, curvesWith, enqueue, fail, nextTaskTicket, patch, snapshot, uploadSource],
  )

  // ── 导入 / 队列操作 ──────────────────────────────────────────────────────
  const addFiles = useCallback(
    (incoming: FileList | File[]) => {
      const { keep, rejected } = filterImages(incoming)
      const pdfNotes = keep
        .filter((file) => /\.pdf$/i.test(file.name))
        .map((file) => `${file.name}：PDF 只读首页；多页 PDF 请先拆成图片再导入`)
      setImportNotes([...rejected, ...pdfNotes])
      if (keep.length === 0) return
      const created: ScanPage[] = keep.map((file) => {
        const uid = nextUid()
        storeRef.current.set(uid, file)
        return {
          uid,
          filename: file.name,
          bytes: file.size,
          localUrl: URL.createObjectURL(file),
          status: "queued",
          detectedQuad: null,
          quad: null,
          quadEdited: false,
          flags: [],
          needsReview: false,
          rectified: null,
          error: null,
        }
      })
      for (const page of created) dataRef.current.set(page.uid, page)
      setPages((prev) => [...prev, ...created])
      setSelectedUid((cur) => cur ?? created[0]?.uid ?? null)
      setLastExport(null)
      for (const page of created) {
        if (autoCorrectRef.current) runDetect(page.uid)
        else keepOriginalRef.current(page.uid)
      }
    },
    [runDetect],
  )

  const releaseRemoval = useCallback((entry: RemovalEntry) => {
    URL.revokeObjectURL(entry.page.localUrl)
    storeRef.current.delete(entry.page.uid)
  }, [])

  /**
   * 把 5 秒提示窗结束的删除移进撤销栈：页仍保留文件/回显，
   * 下一次编辑开始前都能用 ⌘Z 找回；超过 8 页才释放最旧的一页。
   */
  const archivePendingRemoval = useCallback(() => {
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = null
    }
    const pending = pendingRemovalRef.current
    if (!pending) return
    pendingRemovalRef.current = null
    setPendingRemoval(null)
    const stack = removedStackRef.current
    stack.push(pending)
    if (stack.length > MAX_REMOVAL_HISTORY) {
      const dropped = stack.shift()
      if (dropped) releaseRemoval(dropped)
    }
    setRemovedCount(stack.length)
  }, [releaseRemoval, MAX_REMOVAL_HISTORY])

  /** 新编辑/批量删除/清空时，旧的移除不再可撤：释放所有保留页。 */
  const discardRemovalHistory = useCallback(() => {
    archivePendingRemoval()
    for (const entry of removedStackRef.current) releaseRemoval(entry)
    removedStackRef.current = []
    setRemovedCount(0)
  }, [archivePendingRemoval, releaseRemoval])

  /**
   * 单页移除先进 5 秒提示窗；超时后仍留在移除栈，
   * 直到下一次编辑开始才释放（不再只给 5 秒）。
   * 批量移除不进撤销栈（仍走原有二次确认）。
   */
  const removePage = useCallback((uid: string) => {
    archivePendingRemoval()
    const page = dataRef.current.get(uid) ?? pagesRef.current.find((p) => p.uid === uid)
    if (!page) return
    const index = Math.max(0, pagesRef.current.findIndex((p) => p.uid === uid))
    pendingRemovalRef.current = { page, index, selectedBefore: selectedUidRef.current }
    dataRef.current.delete(uid)
    pagesRef.current = pagesRef.current.filter((p) => p.uid !== uid)
    setPages((prev) => prev.filter((p) => p.uid !== uid))
    setSelectedUid((cur) => (cur === uid ? null : cur))
    setPendingRemoval({ uid, filename: page.filename, index })
    pendingTimerRef.current = window.setTimeout(() => archivePendingRemoval(), 5000)
  }, [archivePendingRemoval])

  const restoreRemoval = (pending: RemovalEntry) => {
    const index = Math.min(pending.index, pagesRef.current.length)
    const next = [...pagesRef.current]
    next.splice(index, 0, pending.page)
    pagesRef.current = next
    dataRef.current.set(pending.page.uid, pending.page)
    setPages(next)
    if (pending.selectedBefore === pending.page.uid) setSelectedUid(pending.page.uid)
  }

  /** 撤销最近一次单页移除：按原位置插回；5 秒后仍可用。 */
  const undoRemove = useCallback(() => {
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = null
    }
    const pending = pendingRemovalRef.current
    if (pending) {
      pendingRemovalRef.current = null
      setPendingRemoval(null)
      restoreRemoval(pending)
      return true
    }
    const entry = removedStackRef.current.pop()
    if (!entry) return false
    setRemovedCount(removedStackRef.current.length)
    restoreRemoval(entry)
    return true
  }, [])

  /** 批量移除：一次提交只触发一次渲染，语义与逐页移除一致（释放本地回显、清句柄）。 */
  const removePages = useCallback((uids: string[]) => {
    discardRemovalHistory()
    const drop = new Set(uids)
    if (drop.size === 0) return
    pagesRef.current.forEach((page) => {
      if (drop.has(page.uid)) URL.revokeObjectURL(page.localUrl)
    })
    for (const uid of drop) {
      dataRef.current.delete(uid)
      storeRef.current.delete(uid)
    }
    pagesRef.current = pagesRef.current.filter((page) => !drop.has(page.uid))
    setPages((prev) => prev.filter((page) => !drop.has(page.uid)))
    setSelectedUid((cur) => (cur && drop.has(cur) ? null : cur))
  }, [discardRemovalHistory])

  // ── 最近批次快照（清空与路由切走共用）─────────────────────────────────────
/**
 * 最近批次快照只存句柄与设置：剥掉各层的预览（previewUrl 是 data URL）与
 * beforeUrl（objectURL）。留着它们会把 localStorage 配额吃掉，写失败还会被
 * 静默吞掉——历史整条消失。恢复时列表用 `localUrl`/句柄出的底图回显，
 * 成品叠层在重新处理后自然回来。
 */
function snapshotArtifact(art: RectifiedArtifact): RectifiedArtifact {
  const strip = <T extends { previewUrl?: string; beforeUrl?: string }>(layer: T): T =>
    ({ ...layer, previewUrl: undefined, beforeUrl: undefined })
  return {
    ...art,
    previewUrl: undefined,
    dewarped: art.dewarped ? strip(art.dewarped) : art.dewarped,
    enhanced: art.enhanced ? strip(art.enhanced) : art.enhanced,
    erased: art.erased ? strip(art.erased) : art.erased,
  }
}

  const buildSnapshot = useCallback((): ImageFixBatchSnapshot => {
    const list = orderedPages()
    const signature = [
      list[0]?.uid ?? "",
      list.length,
      list.filter((p) => p.quadEdited).length,
      list.filter((p) => p.rectified).length,
      list.filter((p) => p.blank?.blank).length,
      list.filter((p) => p.flipped).length,
    ].join("|")
    return {
      signature,
      settings,
      enhanceMode,
      enhanceParams,
      enhanceParamsByMode: { ...enhanceParamsByModeRef.current, [enhanceMode]: enhanceParams },
      dewarpModelId,
      pages: list.map((p) => ({
        uid: p.uid,
        filename: p.filename,
        bytes: p.bytes,
        handleId: p.handleId,
        imageSize: p.imageSize,
        detectedQuad: p.detectedQuad,
        quad: p.quad,
        quadEdited: p.quadEdited,
        confidence: p.confidence,
        confidenceThreshold: p.confidenceThreshold,
        flags: p.flags,
        reason: p.reason,
        needsReview: p.needsReview,
        rectified: p.rectified ? snapshotArtifact(p.rectified) : null,
        blank: p.blank ?? null,
        flipped: p.flipped,
        orientation: p.orientation ?? null,
      })),
    }
  }, [dewarpModelId, enhanceMode, enhanceParams, orderedPages, settings])

  const clearAll = useCallback(() => {
    discardRemovalHistory()
    // REVIEW-2026-12-03 P0-2：清场不再写「最近批次」——那条记录注定没有句柄，且会把客户文件名带进 localStorage。
    pagesRef.current.forEach((p) => URL.revokeObjectURL(p.localUrl))
    dataRef.current.clear()
    storeRef.current.clear()
    setPages([])
    setSelectedUid(null)
    setLastExport(null)
    setExportError(null)
    setImportNotes([])
  }, [discardRemovalHistory])

  // 打印中心的全局清场通过登记处调用；不在 PrintPage 里直接持有本工作区。
  useEffect(() => registerWorkspaceReset(clearAll), [clearAll])

  /** 整批重排页序（两遍扫描配对用）；只接受同一批 uid 的完整排列，长度不符原样不动。 */
  const setPageOrder = useCallback((order: string[]) => {
    setPages((prev) => {
      const byUid = new Map(prev.map((p) => [p.uid, p]))
      const next = order
        .map((uid) => byUid.get(uid))
        .filter((p): p is ScanPage => Boolean(p))
      return next.length === prev.length ? next : prev
    })
  }, [])

  const movePage = useCallback((uid: string, direction: -1 | 1) => {
    setPages((prev) => {
      const from = prev.findIndex((p) => p.uid === uid)
      const to = from + direction
      if (from < 0 || to < 0 || to >= prev.length) return prev
      const next = [...prev]
      const [row] = next.splice(from, 1)
      next.splice(to, 0, row)
      return next
    })
  }, [])

  /** 拖动过程中只改本地：内核一次调用约 10ms，但每次 mousemove 都发就是自找卡顿。 */
  const setLiveQuad = useCallback((uid: string, quad: Quad) => patch(uid, { quad }), [patch])

  const commitQuad = useCallback((uid: string, quad: Quad) => runRectify(uid, quad, { edited: true }), [runRectify])

  /**
   * 整批重出增强层：先把旧增强摘掉，再对已有校正成品的页按当前档位/参数串行重跑；
   * 「不增强」停在未增强的校正图上，不再调用内核。换档与「参数应用到整批」共用。
   */
  const reEnhanceBatch = useCallback(() => {
    const mode = enhanceRef.current
    const targets = orderedPages().filter((page) => page.rectified)
    for (const page of targets) {
      const current = snapshot(page.uid)?.rectified
      if (!current) continue
      if (current.raw) {
        if (mode === "photo") {
          patch(page.uid, { rectified: { ...current, enhanced: null }, notice: null })
          continue
        }
        void enqueue(async () => {
          patch(page.uid, { status: "rectifying" })
          await applyEnhance(page.uid, current, current.handleId)
          patch(page.uid, { status: "ready" })
        })
        continue
      }
      patch(page.uid, { rectified: { ...current, enhanced: null }, notice: null })
      if (mode === "photo") {
        // 退回不增强：擦除层是在旧增强图上算的，要换到拉直/校正图上重放，否则预览/导出还带着旧增强。
        const erased = current.erased
        if (erased?.applied) {
          void enqueue(async () => {
            patch(page.uid, { status: "rectifying" })
            if (await reapplyErase(page.uid, erased) === "failed") {
              patch(page.uid, { notice: "擦除层没能在不增强的底图上重算：当前预览/导出仍带旧增强，可重新擦一笔触发重算" })
            }
            patch(page.uid, { status: snapshot(page.uid)?.needsReview ? "needs_review" : "ready" })
          })
        }
        continue
      }
      // 与 runRectify 同口径：拉直 applied=false 只说明「判定不用拉」，增强底图仍是校正图。
      const target = current.dewarped?.applied ? current.dewarped.handleId : current.handleId
      void enqueue(async () => {
        patch(page.uid, { status: "rectifying" })
        await applyEnhance(page.uid, current, target)
        patch(page.uid, { status: snapshot(page.uid)?.needsReview ? "needs_review" : "ready" })
      })
    }
  }, [applyEnhance, enqueue, orderedPages, patch, reapplyErase, snapshot])

  /**
   * 换增强档位 = 整批重出增强层（不是只影响下一张）；
   * 参数回到新档的历史默认，避免上一档的自定义值悄悄跟过来。
   */
  const setEnhanceMode = useCallback(
    (mode: EnhancePreset) => {
      if (mode === enhanceRef.current) return
      if (paramTimerRef.current !== null) {
        window.clearTimeout(paramTimerRef.current)
        paramTimerRef.current = null
      }
      enhanceRef.current = mode
      const fresh = enhanceParamsByModeRef.current[mode] ?? enhanceParamDefaults(mode)
      enhanceParamsRef.current = fresh
      setEnhanceModeState(mode)
      setEnhanceParamsState(fresh)
      reEnhanceBatch()
    },
    [reEnhanceBatch],
  )

  /**
   * 滑杆调参：state/ref 立即更新（UI 跟手），内核重增强防抖 350ms 只打当前页，
   * 拖动过程不轰炸内核；旧增强保留到新结果落地，预览不闪空。
   */
  const setEnhanceParams = useCallback(
    (next: EnhanceParams) => {
      enhanceParamsRef.current = next
      enhanceParamsByModeRef.current[enhanceRef.current] = next
      setEnhanceParamsState(next)
      if (paramTimerRef.current !== null) window.clearTimeout(paramTimerRef.current)
      paramTimerRef.current = window.setTimeout(() => {
        paramTimerRef.current = null
        const uid = selectedUidRef.current
        if (!uid || enhanceRef.current === "photo") return
        const current = snapshot(uid)?.rectified
        if (!current) return
        const isCurrent = nextTaskTicket(uid, "enhance")
        void enqueue(async () => {
          if (!isCurrent()) return
          const latest = snapshot(uid)?.rectified
          if (!latest) return
          const target = latest.raw
            ? latest.handleId
            : latest.dewarped?.applied ? latest.dewarped.handleId : latest.handleId
          patch(uid, { status: "rectifying" })
          await applyEnhance(uid, latest, target)
          patch(uid, { status: snapshot(uid)?.needsReview ? "needs_review" : "ready" })
        }, { priority: "high" })
      }, 350)
    },
    [applyEnhance, enqueue, nextTaskTicket, patch, snapshot],
  )

  const resetEnhanceParams = useCallback(() => {
    setEnhanceParams(enhanceParamDefaults(enhanceRef.current))
  }, [setEnhanceParams])

  /** 单页应用当前增强档位；原图/校正图都可以增强。 */
  const applyEnhanceToPage = useCallback((uid: string) => {
    const current = snapshot(uid)?.rectified
    if (!current) return
    const mode = enhanceRef.current
    if (mode === "photo") {
      if (current.enhanced) patch(uid, { rectified: { ...current, enhanced: null } })
      return
    }
    const target = current.raw
      ? current.handleId
      : current.dewarped?.applied ? current.dewarped.handleId : current.handleId
    const isCurrent = nextTaskTicket(uid, "enhance")
    void enqueue(async () => {
      if (!isCurrent()) return
      patch(uid, { status: "rectifying" })
      await applyEnhance(uid, current, target)
      patch(uid, { status: snapshot(uid)?.needsReview ? "needs_review" : "ready" })
    }, { priority: "high" })
  }, [applyEnhance, enqueue, nextTaskTicket, patch, snapshot])

  const applyEnhanceParamsToBatch = useCallback(() => {
    if (paramTimerRef.current !== null) {
      window.clearTimeout(paramTimerRef.current)
      paramTimerRef.current = null
    }
    reEnhanceBatch()
  }, [reEnhanceBatch])

  const resetQuad = useCallback(
    (uid: string) => {
      const page = snapshot(uid)
      if (!page) return
      const dims = page.imageSize
      const target = page.detectedQuad ?? (dims ? fallbackQuad(dims) : null)
      if (!dims || !target) {
        patch(uid, { notice: "还没有图像尺寸：这一页先跑一次找边，再谈重置" })
        return
      }
      const fresh = copyQuad(target)
      patch(uid, {
        quad: fresh,
        quadEdited: false,
        notice: page.detectedQuad ? null : "没找到纸边，先给了一个内缩 4% 的默认框，请手动贴合纸边",
      })
      runRectify(uid, fresh, { edited: false, priority: "high" })
    },
    [patch, runRectify, snapshot],
  )

  const retryPage = useCallback(
    (uid: string) => {
      patch(uid, { error: null, notice: null, rectified: null })
      runDetect(uid)
    },
    [patch, runDetect],
  )

  /**
   * 人工确认：内核自检仍标「待确认」，但用户已经看过成品并认可。
   * 只清引导标记（needsReview），不动成品句柄，也不改校正结果。
   */
  const confirmPage = useCallback(
    (uid: string) => {
      const page = snapshot(uid)
      if (!page?.rectified) return false
      patch(uid, { needsReview: false, status: "ready", notice: null })
      return true
    },
    [patch, snapshot],
  )

  /** F7：有页没校正完时先问「是否跳过」，这条按钮走「补齐」。 */
  const rectifyPending = useCallback(() => {
    for (const page of orderedPages()) {
      if (!page.rectified && page.quad && page.imageSize) runRectify(page.uid, page.quad, { edited: page.quadEdited })
    }
  }, [orderedPages, runRectify])

  /**
   * 保留原图：不裁切、不增强，直接把源图当成品。
   * 用户明确选择不矫正（原图打印/导出），或这页四角本来就不需要校正时走这条，
   * 避免「不需要矫正的照片被强制矫正」。
   */
  const keepOriginal = useCallback((uid: string) => {
    enqueue(async () => {
      const page = snapshot(uid)
      if (!page) return
      patch(uid, { status: "rectifying", error: null })
      try {
        let handleId = snapshot(uid)?.handleId
        if (!handleId) handleId = await uploadSource(uid)
        const dims = snapshot(uid)?.imageSize
        if (!dims) {
          patch(uid, { status: page.status, notice: "还没读到图像尺寸，暂时不能直接用原图" })
          return
        }
        const artifact: RectifiedArtifact = {
          handleId,
          width: dims.width,
          height: dims.height,
          marginPx: 0,
          marginOk: true,
          contentCut: { x: 0, y: 0, w: dims.width, h: dims.height },
          contentCutRisk: false,
          needsReview: false,
          paper: "auto",
          raw: true,
          dewarped: undefined,
          enhanced: null,
        }
        patch(uid, {
          rectified: artifact,
          needsReview: false,
          status: "ready",
          notice: "已保留原图：不裁切、不增强",
          error: null,
          // 用户明确选择原图输出：清掉空白/疑似判据，避免计数和打印计划仍按空白处理。
          blank: { blank: false, category: "content", confidence: 0, coverage: 0 },
          orientation: null,
          orientationBusy: false,
        })
      } catch (err) {
        fail(uid, toFailure(err))
      }
    }, { priority: "high" })
  }, [enqueue, fail, patch, snapshot, uploadSource])
  keepOriginalRef.current = keepOriginal

  /**
   * 导出/打印的当前可输出计划：`ready` 是有校正成品的页，`skipped` 是会被跳过的页。
   * 界面用它显示「可导出 x / 总 y」，并在输出前把被跳过的页码列给用户确认。
   */
  const outputPlan = useMemo(() => {
    const ready: ScanPage[] = []
    const skipped: Array<{ index: number; filename: string; reason: string }> = []
    pages.forEach((page, index) => {
      if (artifactHandleOf(page)) {
        ready.push(page)
        return
      }
      skipped.push({
        index: index + 1,
        filename: page.filename,
        reason: page.blank?.blank ? "空白页" : page.blank?.category === "suspect" ? "疑似空白" : page.status === "failed" ? "校正失败" : page.rectified ? "成品句柄缺失" : "未完成校正",
      })
    })
    return { ready, skipped, total: pages.length }
  }, [pages])

  const exportingRef = useRef(false)

  /**
   * 按单一配方重放一整页成品流水线（原图 / 四角 / 曲边 → 拉直 → 增强 → 擦除）。
   * 句柄过期重建直接走它，结构上保证和界面预览走同一管线。
   */
  const replayPageRecipe = useCallback(
    async (uid: string, recipe: PageRecipe): Promise<ScanPage> => {
      const page = snapshot(uid)
      if (!page) {
        throw new OpError({ code: "unknown", message: "这一页已不在队列里", retryable: false })
      }
      if (recipe.kind === "raw") {
        const handleId = await uploadSource(uid)
        const baseRaw: RectifiedArtifact = page.rectified
          ? { ...page.rectified, handleId, enhanced: null }
          : {
              handleId,
              width: page.imageSize?.width ?? 0,
              height: page.imageSize?.height ?? 0,
              marginPx: 0,
              marginOk: true,
              contentCut: { x: 0, y: 0, w: page.imageSize?.width ?? 0, h: page.imageSize?.height ?? 0 },
              contentCutRisk: false,
              needsReview: false,
              paper: "auto",
              raw: true,
              dewarped: undefined,
              enhanced: null,
            }
        patch(uid, { rectified: baseRaw, status: "ready" })
        if (recipe.enhance.mode !== "photo") {
          await applyEnhance(uid, baseRaw, handleId, recipe.enhance)
        }
        if (recipe.erase && await reapplyErase(uid, recipe.erase) !== "ok") {
          throw new OpError({ code: "unknown", message: "擦除笔画没能在重传的原图上重放", retryable: true })
        }
        return snapshot(uid) ?? { ...page, rectified: baseRaw, status: "ready" }
      }

      if (recipe.kind === "curves" && recipe.curves) {
        let sourceHandle = snapshot(uid)?.handleId ?? await uploadSource(uid)
        let curvesOut: Awaited<ReturnType<typeof curvesWith>>
        try {
          curvesOut = await curvesWith(sourceHandle, recipe.curves, recipe.folds, recipe.dewarp.modelId ?? "default")
        } catch (err) {
          if (!(err instanceof OpError && isStaleHandleFailure(err.failure))) throw err
          sourceHandle = await uploadSource(uid)
          curvesOut = await curvesWith(sourceHandle, recipe.curves, recipe.folds, recipe.dewarp.modelId ?? "default")
        }
        const artifact: RectifiedArtifact = {
          handleId: curvesOut.dewarped.handleId,
          previewUrl: curvesOut.dewarped.previewUrl,
          width: curvesOut.width,
          height: curvesOut.height,
          marginPx: curvesOut.marginPx,
          marginOk: true,
          safetyMm: 0,
          contentCut: { x: 0, y: 0, w: curvesOut.width, h: curvesOut.height },
          contentCutRisk: false,
          needsReview: page.needsReview,
          paper: curvesOut.paper,
          dpi: curvesOut.dpi,
          dewarped: curvesOut.dewarped,
          enhanced: null,
        }
        patch(uid, { rectified: artifact })
        if (recipe.enhance.mode !== "photo") {
          await applyEnhance(uid, artifact, curvesOut.dewarped.handleId, recipe.enhance)
        }
        if (recipe.erase && await reapplyErase(uid, recipe.erase) !== "ok") {
          throw new OpError({ code: "unknown", message: "擦除笔画没能在重建后的成品上重放", retryable: true })
        }
        const finalStatus: PageStatus = snapshot(uid)?.needsReview ? "needs_review" : "ready"
        patch(uid, { status: finalStatus })
        return snapshot(uid) ?? { ...page, rectified: artifact, status: finalStatus }
      }

      if (!recipe.quad) {
        throw new OpError({ code: "unknown", message: "缺少四角，无法重建这一页", retryable: false })
      }
      const fresh = await rectifyWith(page, recipe.quad)
      let artifact = applyRectify(uid, fresh, recipe.quad, recipe.quadEdited)
      let baseHandle = artifact.handleId
      if (recipe.dewarp.enabled) {
        const dp = await dewarpWith(artifact.handleId, recipe.dewarp.method, recipe.dewarp.modelId ?? "default")
        artifact = { ...artifact, dewarped: dp, enhanced: null }
        if (dp.applied) baseHandle = dp.handleId
        patch(uid, { rectified: artifact })
      }
      if (recipe.enhance.mode !== "photo") {
        await applyEnhance(uid, artifact, baseHandle, recipe.enhance)
      }
      if (recipe.erase && await reapplyErase(uid, recipe.erase) !== "ok") {
        throw new OpError({ code: "unknown", message: "擦除笔画没能在重建后的成品上重放", retryable: true })
      }
      const finalStatus: PageStatus = snapshot(uid)?.needsReview ? "needs_review" : "ready"
      patch(uid, { status: finalStatus })
      return snapshot(uid) ?? { ...page, rectified: artifact, status: finalStatus }
    },
    [applyEnhance, applyRectify, curvesWith, dewarpWith, patch, reapplyErase, rectifyWith, snapshot, uploadSource],
  )

  /**
   * 打印中心专用：按页配方重建一批过期成品（900s TTL）。
   * 与导出路径的 `rebuildAll` 同一管线，少一页就抛错并点名，绝不让打印静默少页。
   */
  const rebuildPages = useCallback(async (uids: string[]): Promise<ScanPage[]> => {
    const rebuilt: ScanPage[] = []
    for (const uid of uids) {
      const page = snapshot(uid)
      if (!page) throw new OpError({ code: "unknown", message: "这一页已不在队列里", retryable: false })
      const recipe = derivePageRecipe(page, enhanceRef.current, enhanceParamsRef.current, dewarpModeRef.current, dewarpModelIdRef.current)
      if (!recipe) throw new OpError({ code: "unknown", message: "这一页缺少校正配方，无法重建", retryable: false })
      rebuilt.push(await replayPageRecipe(uid, recipe))
    }
    return rebuilt
  }, [replayPageRecipe, snapshot])

  /**
   * 导出 PDF。**不再静默跳过页**：
   * - 有页没有成品时，必须由调用方先确认（`allowSkip`）；
   * - 内核返回的页数必须等于送进去的页数，否则不给成品，直接报错。
   */
  const exportPdf = useCallback((options?: { allowSkip?: boolean; landscape?: boolean }) => {
    if (exportingRef.current) return
    const list = orderedPages()
    if (list.length === 0) {
      setExportError({ code: "bad_request", message: "还没有可导出的页面：先导入并校正", retryable: false })
      return
    }
    const ready = list.filter((p) => artifactHandleOf(p))
    const skipped = list
      .map((page, index) => ({ index: index + 1, reason: page.blank?.blank ? "空白页" : page.blank?.category === "suspect" ? "疑似空白" : page.status === "failed" ? "校正失败" : page.rectified ? "成品句柄缺失" : "未完成校正", ok: !!artifactHandleOf(page) }))
      .filter((row) => !row.ok)
    if (ready.length === 0) {
      setExportError({ code: "bad_request", message: "没有任何一页完成校正，无法导出。请先回图片矫正补齐四角。", retryable: false })
      return
    }
    if (skipped.length > 0 && !options?.allowSkip) {
      setExportError({
        code: "bad_request",
        message: `有 ${skipped.length} 页还不能导出（第 ${skipped.map((s) => s.index).join("、")} 页）。` +
          `确认后重试会跳过这些页，只导出 ${ready.length} / ${list.length} 页。`,
        retryable: false,
      })
      return
    }

    exportingRef.current = true
    setExportError(null)
    setLastExport(null)
    setIsExporting(true)

    const send = async (pagesToSend: ScanPage[]) =>
      unwrap<ExportResponse>(
        await kernelClient.invoke<ExportResponse>(CAP_EXPORT, {
          images: pagesToSend.map((p) => artifactHandleOf(p) as string),
          layout: {
            paper: settings.paper === "custom" ? [settings.paperWmm, settings.paperHmm] : settings.paper,
            margin_mm: settings.marginMm,
            fit: settings.fit,
            scale: settings.scale,
            orientation: options?.landscape ? "landscape" : "portrait",
            ...(settings.filename.trim() ? { filename: settings.filename.trim() } : {}),
          },
        }),
      )

    /**
     * 产物句柄过期（900s）：按各页配方整条重放后再试一次。
     * 一页重建不出来就整批失败并点名页码 —— 少送一页就是静默丢页。
     */
    const rebuildAll = async (failure: KernelFailure, pagesToRebuild: ScanPage[]): Promise<ScanPage[]> => {
      const rebuilt: ScanPage[] = []
      const lost: number[] = []
      for (let i = 0; i < pagesToRebuild.length; i += 1) {
        const page = snapshot(pagesToRebuild[i].uid) ?? pagesToRebuild[i]
        const recipe = derivePageRecipe(page, enhanceRef.current, enhanceParamsRef.current, dewarpModeRef.current, dewarpModelIdRef.current)
        if (!recipe) {
          lost.push(i + 1)
          continue
        }
        try {
          rebuilt.push(await replayPageRecipe(page.uid, recipe))
        } catch (inner) {
          fail(page.uid, toFailure(inner))
          lost.push(i + 1)
        }
      }
      if (lost.length > 0) {
        throw new OpError({
          code: failure.code,
          message: `第 ${lost.join("、")} 页重新校正失败，已停止导出（不会少页）。请回图片矫正补齐后重试。`,
          retryable: false,
        })
      }
      return rebuilt
    }

    void (async () => {
      try {
        let result: ExportResponse
        try {
          result = await enqueue(() => send(ready), { priority: "high" })
        } catch (err) {
          const failure = toFailure(err)
          if (!isStaleHandleFailure(failure)) throw err
          setExportError({
            code: failure.code,
            message: `${humanizeKernelFailure(failure)}（正在按当前四角重新校正后重试）`,
            retryable: true,
          })
          const rebuilt = await enqueue(() => rebuildAll(failure, ready), { priority: "high" })
          result = await enqueue(() => send(rebuilt), { priority: "high" })
        }
        if (result.pages !== ready.length) {
          throw new OpError({
            code: "unknown",
            message: `导出成品只有 ${result.pages} 页，预期 ${ready.length} 页：已拒绝提供缺页成品，请重试。`,
            retryable: true,
          })
        }
        setExportError(null)
        setLastExport(result)
      } catch (err) {
        setExportError(toFailure(err))
      } finally {
        exportingRef.current = false
        setIsExporting(false)
      }
    })()
  }, [enqueue, fail, orderedPages, replayPageRecipe, settings, snapshot])

  const stats = useMemo(() => {
    const total = pages.length
    // 失败页一律不进「待确认」：顶层 fail() 已清 needsReview，但恢复快照时可能带着旧标记。
    const review = pages.filter((p) => p.needsReview && p.status !== "failed").length
    return {
      total,
      done: pages.filter((p) => p.rectified).length,
      review,
      // 待确认里已经可以导出的页数：顶栏用它说明「待确认」与「可导出」不是互斥口径。
      reviewExportable: pages.filter((p) => p.needsReview && p.status !== "failed" && artifactHandleOf(p)).length,
      failed: pages.filter((p) => p.status === "failed").length,
      pending: pages.filter((p) => !p.rectified && p.status !== "failed" && !p.blank?.blank).length,
      blank: pages.filter((p) => p.blank?.blank).length,
      suspect: pages.filter((p) => p.blank?.category === "suspect").length,
      flipped: pages.filter((p) => p.flipped).length,
    }
  }, [pages])

  /**
   * 批量增强同步度：档位/参数是折级设置，但拖动只即时重算选中页；
   * 其余页仍是旧档/旧参数时必须能被看见（按钮和折叠摘要都靠它）。
   * 旧快照的成品没有 preset/params：params 按历史默认估、档位视为匹配，避免恢复即报未同步。
   */
  const enhanceSync = useMemo(() => {
    const rectified = pages.filter((p) => p.rectified)
    let stale = 0
    for (const page of rectified) {
      const enhanced = page.rectified?.enhanced
      if (enhanceMode === "photo") {
        if (enhanced) stale += 1
        continue
      }
      if (!enhanced) {
        stale += 1
        continue
      }
      const presetOk = !enhanced.preset || enhanced.preset === enhanceMode
      const used = enhanced.params ?? enhanceParamDefaults(enhanceMode)
      const paramsOk = Math.round(used.shadow) === Math.round(enhanceParams.shadow)
        && Math.round(used.contrast) === Math.round(enhanceParams.contrast)
        && Math.round(used.white) === Math.round(enhanceParams.white)
        && Math.round(used.bw) === Math.round(enhanceParams.bw)
      if (!presetOk || !paramsOk) stale += 1
    }
    return { stale }
  }, [enhanceMode, enhanceParams, pages])

  const selected = useMemo(() => pages.find((p) => p.uid === selectedUid) ?? null, [pages, selectedUid])

  /** 批次恢复：三分支（File 在内存 → 重建回显；句柄在 → 直接恢复；过期 → 降级提示重导）。 */
  const restoreBatch = useCallback(async (snap: ImageFixBatchSnapshot) => {
    // 换批前释放旧队列的本地回显，避免 objectURL 随反复恢复累积。
    pagesRef.current.forEach((p) => URL.revokeObjectURL(p.localUrl))
    // 移除栈/挂起移除属于上一批的工作现场，换批必须作废；storeRef 只保留快照里
    // 还认得的 File —— 否则反复恢复会把历次原图 File 一直攥在内存里。
    discardRemovalHistory()
    const keepUids = new Set(snap.pages.map((p) => p.uid))
    for (const uid of [...storeRef.current.keys()]) {
      if (!keepUids.has(uid)) storeRef.current.delete(uid)
    }
    if (paramTimerRef.current !== null) {
      window.clearTimeout(paramTimerRef.current)
      paramTimerRef.current = null
    }
    // 旧快照没有 paperWmm/scale 这些字段：按默认合并，别让 undefined 流进版面计算
    setSettings({ ...DEFAULT_LAYOUT, ...snap.settings })
    const restoredMode = snap.enhanceMode ?? "auto"
    enhanceRef.current = restoredMode
    setEnhanceModeState(restoredMode)
    const restoredMap = snap.enhanceParamsByMode ?? {}
    enhanceParamsByModeRef.current = { ...restoredMap }
    const restoredParams = restoredMap[restoredMode] ?? snap.enhanceParams ?? enhanceParamDefaults(restoredMode)
    enhanceParamsRef.current = restoredParams
    setEnhanceParamsState(restoredParams)
    dewarpModeRef.current = "auto"
    setDewarpModeState("auto")
    setDewarpModelId(snap.dewarpModelId ?? "default")
    // 句柄存活探测：只探第一个「没有 File、只能靠句柄」的页（同批上传 TTL 同龄）。
    let handlesAlive = true
    const probeHandle = snap.pages.find((p) => !storeRef.current.has(p.uid) && p.handleId)?.handleId
    if (probeHandle) handlesAlive = await probeStagedHandle(probeHandle)
    const next: ScanPage[] = []
    /** 快照里还没有校正成品的页：恢复后接着跑找边/校正，避免停在「待处理」。 */
    const resume: string[] = []
    for (const meta of snap.pages) {
      const file = storeRef.current.get(meta.uid)
      const base = {
        uid: meta.uid,
        filename: meta.filename,
        bytes: meta.bytes,
        imageSize: meta.imageSize,
        detectedQuad: meta.detectedQuad,
        quad: meta.quad,
        quadEdited: meta.quadEdited,
        confidence: meta.confidence,
        confidenceThreshold: meta.confidenceThreshold,
        flags: meta.flags,
        reason: meta.reason,
        needsReview: meta.needsReview,
        rectified: meta.rectified ?? null,
        blank: meta.blank ?? null,
        flipped: meta.flipped,
        orientation: meta.orientation ?? null,
      }
      const doneStatus: PageStatus = meta.needsReview ? "needs_review" : "ready"
      if (file) {
        if (!meta.rectified && !meta.blank?.blank) resume.push(meta.uid)
        next.push({
          ...base, localUrl: URL.createObjectURL(file),
          status: meta.rectified ? doneStatus : "queued", error: null, notice: null,
        })
      } else if (meta.handleId && handlesAlive) {
        if (!meta.rectified && !meta.blank?.blank) resume.push(meta.uid)
        next.push({
          ...base, handleId: meta.handleId, localUrl: kernelStagedUrl(meta.handleId),
          status: meta.rectified ? doneStatus : "queued", error: null, notice: null,
        })
      } else {
        next.push({
          ...base, localUrl: "", status: "failed",
          error: { code: "handle_expired", message: "临时凭据已过期（约 15 分钟），请重新导入这一页", retryable: false },
          notice: null,
        })
      }
    }
    dataRef.current.clear()
    for (const p of next) dataRef.current.set(p.uid, p)
    pagesRef.current = next
    setPages(next)
    setSelectedUid(next[0]?.uid ?? null)
    for (const uid of resume) runDetect(uid)
  }, [discardRemovalHistory, runDetect, setDewarpModelId, setSettings])

  return {
    pages,
    selected,
    selectedUid,
    setSelectedUid,
    stats,
    outputPlan,
    settings,
    setSettings,
    enhanceMode,
    setEnhanceMode,
    deshadowAi,
    setDeshadowAi: (value: boolean) => {
      setDeshadowAiState(value)
      deshadowAiRef.current = value
      const curUid = selectedUidRef.current
      if (curUid && snapshot(curUid)?.rectified && enhanceRef.current !== "photo") {
        void applyEnhanceToPage(curUid)
      }
    },
    demoire,
    setDemoire: (value: boolean) => {
      setDemoireState(value)
      demoireRef.current = value
      const curUid = selectedUidRef.current
      if (curUid && snapshot(curUid)?.rectified && enhanceRef.current !== "photo") {
        void applyEnhanceToPage(curUid)
      }
    },
    enhanceParams,
    setEnhanceParams,
    resetEnhanceParams,
    applyEnhanceParamsToBatch,
    enhanceSync,
    applyEnhanceToPage,
    dewarpMode,
    setDewarpMode,
    dewarpModelId,
    dewarpModels,
    setDewarpModelId,
    isBusy: queuedTasks > 0,
    queuedTasks,
    lastExport,
    exportError,
    isExporting,
    importNotes,
    addFiles,
    autoCorrect,
    setAutoCorrect,
    forceProcessPage,
    rotatePage,
    checkOrientation,
    removePage,
    removePages,
    pendingRemoval,
    canUndoRemove: !!pendingRemoval || removedCount > 0,
    undoRemove,
    discardRemovalHistory,
    clearAll,
    rebuildPages,
    movePage,
    setPageOrder,
    setLiveQuad,
    commitQuad,
    resetQuad,
    retryPage,
    confirmPage,
    keepOriginal,
    runDetect,
    runRectifyForSelected: (uid: string) => {
      const page = snapshot(uid)
      if (page?.quad) runRectify(uid, page.quad, { edited: page.quadEdited })
    },
    runDewarp,
    runErase,
    runColorInkErase,
    runAiErase,
    runFingerErase,
    runSplitSpread,
    clearErase,
    runRestore,
    undoErase,
    redoErase,
    detectCurves,
    snapCurves,
    runCurves,
    rectifyPending,
    exportPdf,
    buildSnapshot,
    restoreBatch,
  }
}

export type ImageFixWorkspace = ReturnType<typeof useImageFixWorkspace>
