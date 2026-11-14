/*
 * useDocscanWorkspace —— 试卷扫描工作面的状态机：导入 → 串行找边 → 手动四角 → 校正 → 导出。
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

import { kernelClient, kernelStagedUrl, probeStagedHandle, type KernelFailure, type KernelResult } from "@/lib/kernel-client"
import type { DocscanBatchSnapshot } from "@/lib/batch-snapshot"
import { recordBatchNow } from "@/lib/recent-batches"
import {
  CAP_DETECT,
  CAP_DETECT_CURVES,
  CAP_DEWARP,
  CAP_DEWARP_CURVES,
  CAP_ENHANCE,
  CAP_ERASE,
  CAP_EXPORT,
  CAP_RECTIFY,
  CAP_SNAP_CURVES,
  asQuad,
  clampQuad,
  copyQuad,
  enhanceParamDefaults,
  fallbackQuad,
  isStaleHandleFailure,
  quadToInput,
  type ContentCut,
  type DetectCurvesResponse,
  type DetectReason,
  type DetectResponse,
  type DewarpMethod,
  type DewarpResponse,
  type EnhanceMode,
  type EnhanceParams,
  type EnhancePreset,
  type EnhanceResponse,
  type EraseResponse,
  type ExportResponse,
  type Fit,
  type ImageDims,
  type Paper,
  type Quad,
  type RectifyResponse,
  type CurvesResponse,
  type ScanCurves,
  type SnapCurvesResponse,
} from "@/lib/docscan/contract"

/** 合同 §8 的五态；`uploading/detecting/rectifying` 都归「处理中」，只把子步骤显示出来。 */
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
  /** 成品比例与真实 dpi（auto = 保持纸真实比例；dpi 按 A4 长边估算，不谎报 300）。 */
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
    /** 手动曲边输入的边界，重校正/句柄过期重建时用它原样重放。 */
    curves?: ScanCurves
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
  error?: KernelFailure | null
  /** 「句柄已过期，已自动重新上传」这类一次性说明。 */
  notice?: string | null
}

export type LayoutSettings = { paper: Paper; marginMm: number; fit: Fit; filename: string }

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

export function artifactHandleOf(page: ScanPage): string | null {
  // 优先级从最贴成品往下：擦除(真发生) > 增强 > 拉直(真发生) > 校正。
  // 擦除和增强都是几何之后的终态工序；拉直 `applied=false` 只证明「判定不用拉」，不算成品。
  const erased = page.rectified?.erased?.applied ? page.rectified.erased.handleId : null
  const dewarp = page.rectified?.dewarped?.applied ? page.rectified.dewarped.handleId : null
  return erased ?? page.rectified?.enhanced?.handleId ?? dewarp ?? page.rectified?.handleId ?? null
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

export function useDocscanWorkspace() {
  const [pages, setPages] = useState<ScanPage[]>([])
  const [selectedUid, setSelectedUid] = useState<string | null>(null)
  const [settings, setSettings] = useState<LayoutSettings>({ paper: "a4", marginMm: 3, fit: "contain", filename: "" })
  const [queuedTasks, setQueuedTasks] = useState(0)
  const [lastExport, setLastExport] = useState<ExportResponse | null>(null)
  const [exportError, setExportError] = useState<KernelFailure | null>(null)
  const [isExporting, setIsExporting] = useState(false)
  const [importNotes, setImportNotes] = useState<string[]>([])
  const [enhanceMode, setEnhanceModeState] = useState<EnhancePreset>("auto")
  /** 串行链里的异步任务读不到最新 state，档位另存一份同步真源。 */
  const enhanceRef = useRef<EnhancePreset>("auto")
  const [enhanceParams, setEnhanceParamsState] = useState<EnhanceParams>(() => enhanceParamDefaults("auto"))
  /** 同上：滑杆调参在异步链里读，参数也必须有 ref 这份同步真源。 */
  const enhanceParamsRef = useRef<EnhanceParams>(enhanceParamDefaults("auto"))
  /** 各档记住自己的自定义参数：来回对比档位时不丢调好的值。 */
  const enhanceParamsByModeRef = useRef<Partial<Record<EnhancePreset, EnhanceParams>>>({})
  /** 滑杆 live 重增强只打当前页：防抖计时器 + 选中页的同步真源。 */
  const paramTimerRef = useRef<number | null>(null)
  const selectedUidRef = useRef<string | null>(null)
  /** 单页删除的 5 秒撤销窗口：页从可见队列摘掉，但文件与回显先保留。 */
  const [pendingRemoval, setPendingRemoval] = useState<{ uid: string; filename: string; index: number } | null>(null)
  const pendingRemovalRef = useRef<{ page: ScanPage; index: number; selectedBefore: string | null } | null>(null)
  const pendingTimerRef = useRef<number | null>(null)
  const [dewarpMode, setDewarpModeState] = useState<DewarpMethod>("auto")
  /** 同上：拉直调用在异步链里，档位必须有 ref 这份同步真源。 */
  const dewarpModeRef = useRef<DewarpMethod>("auto")
  const setDewarpMode = useCallback((mode: DewarpMethod) => {
    dewarpModeRef.current = mode
    setDewarpModeState(mode)
  }, [])

  const storeRef = useRef(new Map<string, File>())
  const pagesRef = useRef<ScanPage[]>([])
  const chainRef = useRef<Promise<unknown>>(Promise.resolve())
  /**
   * 异步链上的**同步真源**：setPages 之后到 React 提交渲染之间有一段空隙，
   * 而串行链的下一步是个微任务，可能在那之前就跑到 —— 那时读 state 会读到旧值
   * （比如 detect 刚写的 imageSize 还不在 state 里，rectify 就会误报「没有尺寸」）。
   * 顺序仍以 pagesRef 为准（重排只发生在用户点箭头时，不与能力调用抢跑）。
   */
  const dataRef = useRef(new Map<string, ScanPage>())

  useEffect(() => {
    pagesRef.current = pages
  }, [pages])

  useEffect(() => {
    selectedUidRef.current = selectedUid
  }, [selectedUid])

  useEffect(() => () => {
    if (paramTimerRef.current !== null) window.clearTimeout(paramTimerRef.current)
    // 卸载时把待撤销的删除落盘，避免 store/objectURL 泄漏。
    if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current)
    const pending = pendingRemovalRef.current
    if (pending) {
      URL.revokeObjectURL(pending.page.localUrl)
      storeRef.current.delete(pending.page.uid)
      pendingRemovalRef.current = null
    }
  }, [])

  const patch = useCallback((uid: string, next: Partial<ScanPage>) => {
    const current = dataRef.current.get(uid)
    if (!current) return
    const merged: ScanPage = { ...current, ...next }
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

  /**
   * 串行闸：一次只推进一件事；计数只用来显示「队列还在跑」。
   * 返回本次任务的 promise，需要结果/错误的调用方自己 await；
   * 链上同时挂了兜底 catch，所以 fire-and-forget 调用不会产生未处理拒绝。
   */
  const enqueue = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    setQueuedTasks((n) => n + 1)
    const run = chainRef.current
      .catch(() => undefined)
      .then(task)
    chainRef.current = run
      .catch(() => undefined)
      .finally(() => setQueuedTasks((n) => Math.max(0, n - 1)))
    return run
  }, [])

  const uploadSource = useCallback(
    async (uid: string): Promise<string> => {
      const file = storeRef.current.get(uid)
      if (!file) {
        throw new OpError({ code: "unknown", message: "这一页的本地文件已不在队列里，请重新导入", retryable: false })
      }
      patch(uid, { status: "uploading", error: null })
      const result = await kernelClient.uploadImage(file, { module: "docscan" })
      if (!result.ok) {
        fail(uid, result.error)
        throw new OpError(result.error)
      }
      patch(uid, { handleId: result.data.id })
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
    const res = unwrap(await kernelClient.invoke<EnhanceResponse>(CAP_ENHANCE, { image: handleId, mode, params }))
    return {
      handleId: res.result.id,
      previewUrl: res.result.previewUrl,
      mode: res.mode,
      applied: !!res.applied,
      reason: res.reason ?? null,
      ms: res.timings?.enhance_ms,
      params: res.params ?? params,
      preset: mode,
    }
  }, [])

  /** 按当前拉直档位跑：auto 优先 UVDoc 模型、平纸/缺权重落文本行档；text 只跑文本行；uvdoc 只跑模型。 */
  const dewarpWith = useCallback(async (handleId: string): Promise<NonNullable<RectifiedArtifact["dewarped"]>> => {
    const res = unwrap(await kernelClient.invoke<DewarpResponse>(CAP_DEWARP,
      { image: handleId, method: dewarpModeRef.current, cropped: true }))
    return {
      handleId: res.result.id,
      previewUrl: res.result.previewUrl,
      applied: !!res.applied,
      reason: res.reason ?? null,
      method: res.method ?? "text",
    }
  }, [])

  /**
   * 增强失败不升级成页失败：几何已经校正好了，退回「校正原图」仍然可导出，
   * 但必须在页面上留一句人话，不能让用户以为已经增强过。
   */
  const applyEnhance = useCallback(
    async (uid: string, artifact: RectifiedArtifact, handleId: string) => {
      // 保留原图的页不参与增强：人像/照片不该被扫描档洗成灰或黑白。
      if (artifact.raw) return
      const mode = enhanceRef.current
      if (mode === "photo") return
      try {
        const enhanced = await enhanceWith(handleId, mode, enhanceParamsRef.current)
        const latest = snapshot(uid)?.rectified ?? artifact
        patch(uid, { rectified: { ...latest, enhanced } })
      } catch (err) {
        const failure = toFailure(err)
        const latest = snapshot(uid)?.rectified
        patch(uid, {
          ...(latest ? { rectified: { ...latest, enhanced: null } } : {}),
          notice: `这一页增强未生效：${humanizeKernelFailure(failure)}。导出仍可用，只是保持校正原图`,
        })
      }
    },
    [enhanceWith, patch, snapshot],
  )

  // ── 找边 ────────────────────────────────────────────────────────────────
  const runRectify = useCallback(
    (uid: string, quad: Quad, opts?: { edited?: boolean }) => {
      enqueue(async () => {
        const page = snapshot(uid)
        if (!page) return
        patch(uid, { status: "rectifying", quad, quadEdited: opts?.edited ?? page.quadEdited, error: null })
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
          patch(uid, { status: snapshot(uid)?.needsReview ? "needs_review" : "ready" })
        } catch (err) {
          fail(uid, toFailure(err))
        }
      })
    },
    [applyEnhance, applyRectify, dewarpWith, enqueue, fail, patch, rectifyWith, snapshot],
  )

  const runDetect = useCallback(
    (uid: string) => {
      enqueue(async () => {
        patch(uid, { status: "detecting", error: null })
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

  // ── 拉直（D-4：可用性由 /api/status 决定，不可用时界面根本不该走到这里）────
  const runDewarp = useCallback(
    (uid: string) => {
      enqueue(async () => {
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
        patch(uid, { status: "rectifying", error: null })
        try {
          let res: DewarpResponse
          try {
            res = unwrap(await kernelClient.invoke<DewarpResponse>(CAP_DEWARP,
              { image: artifact.handleId, method: dewarpModeRef.current, cropped: true }))
          } catch (err) {
            // 过期的是**产物**句柄，重传原图没用 —— 只能按当前四角重新校正一次。
            if (err instanceof OpError && isStaleHandleFailure(err.failure) && page.quad && page.imageSize) {
              patch(uid, { notice: "校正成品已过期，正在按当前四角重新校正" })
              const fresh = await rectifyWith(page, page.quad)
              applyRectify(uid, fresh, page.quad, page.quadEdited)
              res = unwrap(await kernelClient.invoke<DewarpResponse>(CAP_DEWARP,
                { image: fresh.result.id, method: dewarpModeRef.current, cropped: true }))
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
            },
            // 拉直换了底图，旧增强作废；拉直生效后按当前档位重跑。
            enhanced: null,
          }
          patch(uid, {
            rectified: withDewarp,
            status: snapshot(uid)?.needsReview ? "needs_review" : "ready",
            notice: res.applied ? null : `拉直未生效：${res.reason ?? "未给出原因"}`,
          })
          if (res.applied && enhanceRef.current !== "photo") {
            patch(uid, { status: "rectifying" })
            await applyEnhance(uid, withDewarp, res.result.id)
            patch(uid, { status: snapshot(uid)?.needsReview ? "needs_review" : "ready" })
          }
        } catch (err) {
          fail(uid, toFailure(err))
        }
      })
    },
    [applyEnhance, applyRectify, enqueue, fail, patch, rectifyWith, snapshot],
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
      patch(uid, { status: "rectifying", error: null })
      try {
        const res = unwrap(await kernelClient.invoke<EraseResponse>(CAP_ERASE, {
          image: baseHandle,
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
          status: "ready",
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
              beforeUrl: cur.erased?.beforeUrl ?? resultPreviewOf(page) ?? page.localUrl,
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
      const cur = snapshot(uid)?.rectified?.erased
      const next = [...(cur?.brushStrokes ?? []), ...brush]
      const restore = cur?.restoreStrokes ?? []
      const avoid = opts?.avoidPrintedLines ?? cur?.avoidPrintedLines ?? false
      return recomputeErase(uid, next, restore, avoid)
    },
    [recomputeErase, snapshot],
  )

  /** 追加一批「恢复」笔画（区域还原被误擦处）并重算。 */
  const runRestore = useCallback(
    (uid: string, restore: Brushes, opts?: { avoidPrintedLines?: boolean }) => {
      const cur = snapshot(uid)?.rectified?.erased
      const brush = cur?.brushStrokes ?? []
      const next = [...(cur?.restoreStrokes ?? []), ...restore]
      const avoid = opts?.avoidPrintedLines ?? cur?.avoidPrintedLines ?? false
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
      if (restore.length > 0) {
        return recomputeErase(uid, brush, restore.slice(0, -1), cur.avoidPrintedLines ?? false)
      }
      if (brush.length > 0) {
        return recomputeErase(uid, brush.slice(0, -1), restore, cur.avoidPrintedLines ?? false)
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

  /**
   * 曲边成品：`curves` 是在**原始照片**坐标里贴出来的四条边界，句柄也必须是原始照片。
   * 返回值里带上新的画幅与弯点原文 —— 句柄过期重建时靠它原样重放。
   */
  const curvesWith = useCallback(async (handleId: string, curves: ScanCurves) => {
    const res = unwrap(await kernelClient.invoke<CurvesResponse>(CAP_DEWARP_CURVES,
      { image: handleId, curves, paper: "auto" }))
    return {
      width: res.width,
      height: res.height,
      marginPx: res.margin_px ?? 0,
      paper: res.paper ?? "auto",
      dpi: res.dpi,
      dewarped: {
        handleId: res.result.id,
        previewUrl: res.result.previewUrl,
        applied: true,
        reason: res.reason ?? "手动曲边已应用",
        method: "manual" as const,
        curves,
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
      })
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
    async (uid: string, curves: ScanCurves, quad?: Quad): Promise<SnapCurvesResponse | null> => {
      const task = enqueue(async () => {
        const page = snapshot(uid)
        const dims = page?.imageSize
        if (!page || !dims) return null
        const res = await invokeStable<SnapCurvesResponse>(uid, CAP_SNAP_CURVES, () => ({
          curves,
          ...(quad ? { quad: quadToInput(clampQuad(quad, dims)) } : {}),
        }))
        // 只读能力不该把页面留在「上传中」：续期用的重传已经把状态改成 uploading 了。
        if (snapshot(uid)?.status === "uploading") {
          patch(uid, { status: page.needsReview ? "needs_review" : "ready" })
        }
        return res
      })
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
    (uid: string, curves: ScanCurves) => {
      enqueue(async () => {
        const page = snapshot(uid)
        if (!page?.imageSize) {
          patch(uid, { notice: "这一页还没有图像尺寸：先跑一次找边，再拉曲边" })
          return
        }
        patch(uid, { status: "rectifying", error: null })
        try {
          // 曲边永远基于**原始照片**重算：连拖两次不会把上一层曲边又拉一遍。
          let handleId = snapshot(uid)?.handleId
          if (!handleId) handleId = await uploadSource(uid)
          let out: Awaited<ReturnType<typeof curvesWith>>
          try {
            out = await curvesWith(handleId, curves)
          } catch (err) {
            if (!(err instanceof OpError && isStaleHandleFailure(err.failure))) throw err
            patch(uid, { notice: "这一页的临时凭据过期了，已自动重新上传并接着跑" })
            out = await curvesWith(await uploadSource(uid), curves)
          }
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
            needsReview: page.needsReview,
            paper: out.paper,
            dpi: out.dpi,
            dewarped: out.dewarped,
            enhanced: null,
          }
          patch(uid, { rectified: next, notice: null })
          if (enhanceRef.current !== "photo") {
            patch(uid, { status: "rectifying" })
            await applyEnhance(uid, next, out.dewarped.handleId)
          }
          patch(uid, { status: snapshot(uid)?.needsReview ? "needs_review" : "ready" })
        } catch (err) {
          fail(uid, toFailure(err))
        }
      })
    },
    [applyEnhance, curvesWith, enqueue, fail, patch, snapshot, uploadSource],
  )

  // ── 导入 / 队列操作 ──────────────────────────────────────────────────────
  const addFiles = useCallback(
    (incoming: FileList | File[]) => {
      const { keep, rejected } = filterImages(incoming)
      setImportNotes(rejected)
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
      for (const page of created) runDetect(page.uid)
    },
    [runDetect],
  )

  /**
   * 把上一次「待撤销删除」真正落盘：释放回显、删掉本地文件。
   * 新删除、批量删除、清空与卸载都会先调它，保证同一时刻只有一个待撤销页。
   */
  const commitPendingRemoval = useCallback(() => {
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = null
    }
    const pending = pendingRemovalRef.current
    if (!pending) return
    pendingRemovalRef.current = null
    setPendingRemoval(null)
    URL.revokeObjectURL(pending.page.localUrl)
    storeRef.current.delete(pending.page.uid)
  }, [])

  /**
   * 单页移除先进 5 秒撤销窗口：页从队列消失，但文件/成品保持可恢复。
   * 批量移除不进撤销窗口（仍走原有二次确认）。
   */
  const removePage = useCallback((uid: string) => {
    commitPendingRemoval()
    const page = dataRef.current.get(uid) ?? pagesRef.current.find((p) => p.uid === uid)
    if (!page) return
    const index = Math.max(0, pagesRef.current.findIndex((p) => p.uid === uid))
    pendingRemovalRef.current = { page, index, selectedBefore: selectedUidRef.current }
    dataRef.current.delete(uid)
    pagesRef.current = pagesRef.current.filter((p) => p.uid !== uid)
    setPages((prev) => prev.filter((p) => p.uid !== uid))
    setSelectedUid((cur) => (cur === uid ? null : cur))
    setPendingRemoval({ uid, filename: page.filename, index })
    pendingTimerRef.current = window.setTimeout(() => commitPendingRemoval(), 5000)
  }, [commitPendingRemoval])

  /** 撤销上一次单页移除：按原位置插回，文件与成品保持原样。 */
  const undoRemove = useCallback(() => {
    const pending = pendingRemovalRef.current
    if (!pending) return false
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = null
    }
    pendingRemovalRef.current = null
    setPendingRemoval(null)
    const index = Math.min(pending.index, pagesRef.current.length)
    const next = [...pagesRef.current]
    next.splice(index, 0, pending.page)
    pagesRef.current = next
    dataRef.current.set(pending.page.uid, pending.page)
    setPages(next)
    if (pending.selectedBefore === pending.page.uid) setSelectedUid(pending.page.uid)
    return true
  }, [])

  /** 批量移除：一次提交只触发一次渲染，语义与逐页移除一致（释放本地回显、清句柄）。 */
  const removePages = useCallback((uids: string[]) => {
    commitPendingRemoval()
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
  }, [commitPendingRemoval])

  // ── 最近批次快照（清空与路由切走共用）─────────────────────────────────────
  const buildSnapshot = useCallback((): DocscanBatchSnapshot => {
    const list = orderedPages()
    const signature = [
      list[0]?.uid ?? "",
      list.length,
      list.filter((p) => p.quadEdited).length,
      list.filter((p) => p.rectified).length,
    ].join("|")
    return {
      signature,
      settings,
      enhanceMode,
      enhanceParams,
      enhanceParamsByMode: { ...enhanceParamsByModeRef.current, [enhanceMode]: enhanceParams },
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
        rectified: p.rectified ?? null,
      })),
    }
  }, [enhanceMode, enhanceParams, orderedPages, settings])

  const clearAll = useCallback(() => {
    commitPendingRemoval()
    // 先记后清：清空前快照 = 可找回的旧批（方案 B2 触发点 B）。
    if (pagesRef.current.length > 0) recordBatchNow("docscan", buildSnapshot())
    pagesRef.current.forEach((p) => URL.revokeObjectURL(p.localUrl))
    dataRef.current.clear()
    storeRef.current.clear()
    setPages([])
    setSelectedUid(null)
    setLastExport(null)
    setExportError(null)
    setImportNotes([])
  }, [buildSnapshot, commitPendingRemoval])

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
      if (!current || current.raw) continue
      patch(page.uid, { rectified: { ...current, enhanced: null }, notice: null })
      if (mode === "photo") continue
      const target = current.dewarped?.handleId ?? current.handleId
      void enqueue(async () => {
        patch(page.uid, { status: "rectifying" })
        await applyEnhance(page.uid, current, target)
        patch(page.uid, { status: snapshot(page.uid)?.needsReview ? "needs_review" : "ready" })
      })
    }
  }, [applyEnhance, enqueue, orderedPages, patch, snapshot])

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
        if (!current || current.raw) return
        const target = current.dewarped?.handleId ?? current.handleId
        void enqueue(async () => {
          patch(uid, { status: "rectifying" })
          await applyEnhance(uid, current, target)
          patch(uid, { status: snapshot(uid)?.needsReview ? "needs_review" : "ready" })
        })
      }, 350)
    },
    [applyEnhance, enqueue, patch, snapshot],
  )

  const resetEnhanceParams = useCallback(() => {
    setEnhanceParams(enhanceParamDefaults(enhanceRef.current))
  }, [setEnhanceParams])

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
      runRectify(uid, fresh, { edited: false })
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
   * 上传的本来就不是试卷（人像/风景），或这页四角本来就不需要校正时走这条，
   * 避免「不需要矫正的照片被强制矫正」。
   */
  const keepOriginal = useCallback((uid: string) => {
    enqueue(async () => {
      const page = snapshot(uid)
      if (!page) return
      const dims = page.imageSize
      if (!dims) {
        patch(uid, { notice: "还没读到图像尺寸：稍等找边完成后再保留原图" })
        return
      }
      patch(uid, { status: "rectifying", error: null })
      try {
        let handleId = snapshot(uid)?.handleId
        if (!handleId) handleId = await uploadSource(uid)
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
        })
      } catch (err) {
        fail(uid, toFailure(err))
      }
    })
  }, [enqueue, fail, patch, snapshot, uploadSource])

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
        reason: page.status === "failed" ? "校正失败" : page.rectified ? "成品句柄缺失" : "未完成校正",
      })
    })
    return { ready, skipped, total: pages.length }
  }, [pages])

  const exportingRef = useRef(false)

  /**
   * 导出 PDF。**不再静默跳过页**：
   * - 有页没有成品时，必须由调用方先确认（`allowSkip`）；
   * - 内核返回的页数必须等于送进去的页数，否则不给成品，直接报错。
   */
  const exportPdf = useCallback((options?: { allowSkip?: boolean }) => {
    if (exportingRef.current) return
    const list = orderedPages()
    if (list.length === 0) {
      setExportError({ code: "bad_request", message: "还没有可导出的页面：先导入并校正", retryable: false })
      return
    }
    const ready = list.filter((p) => artifactHandleOf(p))
    const skipped = list
      .map((page, index) => ({ index: index + 1, reason: page.status === "failed" ? "校正失败" : page.rectified ? "成品句柄缺失" : "未完成校正", ok: !!artifactHandleOf(page) }))
      .filter((row) => !row.ok)
    if (ready.length === 0) {
      setExportError({ code: "bad_request", message: "没有任何一页完成校正，无法导出。请先回试卷扫描补齐四角。", retryable: false })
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
            paper: settings.paper,
            margin_mm: settings.marginMm,
            fit: settings.fit,
            ...(settings.filename.trim() ? { filename: settings.filename.trim() } : {}),
          },
        }),
      )

    /**
     * 产物句柄过期（900s）：按各页**当前**四角重跑一遍校正再试一次。
     * 一页重建不出来就整批失败并点名页码 —— 少送一页就是静默丢页。
     */
    const rebuildAll = async (failure: KernelFailure, pagesToRebuild: ScanPage[]): Promise<ScanPage[]> => {
      const rebuilt: ScanPage[] = []
      const lost: number[] = []
      for (let i = 0; i < pagesToRebuild.length; i += 1) {
        const page = snapshot(pagesToRebuild[i].uid) ?? pagesToRebuild[i]
        // 保留原图的页不重校正：句柄过期就重传源图，成品仍是原图。
        if (page.rectified?.raw) {
          try {
            const handleId = await uploadSource(page.uid)
            const raw = { ...page.rectified, handleId }
            patch(page.uid, { rectified: raw, status: "ready" })
            rebuilt.push({ ...page, rectified: raw, status: "ready" })
          } catch (inner) {
            fail(page.uid, toFailure(inner))
            lost.push(i + 1)
          }
          continue
        }
        if (!page.quad || !page.imageSize) {
          lost.push(i + 1)
          continue
        }
        try {
          const fresh = await rectifyWith(page, page.quad)
          let artifact = applyRectify(page.uid, fresh, page.quad, page.quadEdited)
          // 重校正换了底图，拉直层也得原样重放，否则导出会悄悄退回「没拉过」的样子。
          const prev = page.rectified?.dewarped
          let baseHandle = artifact.handleId
          if (prev?.method === "manual" && prev.curves) {
            // 曲边坐标是**原图像素**：句柄必须是原图（rectifyWith 已把它续期过）。
            const sourceHandle = snapshot(page.uid)?.handleId ?? await uploadSource(page.uid)
            const curvesOut = await curvesWith(sourceHandle, prev.curves)
            artifact = {
              ...artifact,
              width: curvesOut.width,
              height: curvesOut.height,
              marginPx: curvesOut.marginPx,
              marginOk: true,
              safetyMm: 0,
              contentCut: { x: 0, y: 0, w: curvesOut.width, h: curvesOut.height },
              contentCutRisk: false,
              paper: curvesOut.paper,
              dpi: curvesOut.dpi,
              dewarped: curvesOut.dewarped,
              enhanced: null,
            }
            baseHandle = curvesOut.dewarped.handleId
          } else if (prev?.applied) {
            const dp = await dewarpWith(artifact.handleId)
            artifact = { ...artifact, dewarped: dp, enhanced: null }
            if (dp.applied) baseHandle = dp.handleId
          }
          patch(page.uid, { rectified: artifact })
          // 重校正换了底图，导出前按当前档位重跑增强，避免和界面预览不一致。
          if (enhanceRef.current !== "photo") await applyEnhance(page.uid, artifact, baseHandle)
          rebuilt.push({ ...page, rectified: snapshot(page.uid)?.rectified ?? artifact })
        } catch (inner) {
          fail(page.uid, toFailure(inner))
          lost.push(i + 1)
        }
      }
      if (lost.length > 0) {
        throw new OpError({
          code: failure.code,
          message: `第 ${lost.join("、")} 页重新校正失败，已停止导出（不会少页）。请回试卷扫描补齐后重试。`,
          retryable: false,
        })
      }
      return rebuilt
    }

    void (async () => {
      try {
        let result: ExportResponse
        try {
          result = await enqueue(() => send(ready))
        } catch (err) {
          const failure = toFailure(err)
          if (!isStaleHandleFailure(failure)) throw err
          setExportError({
            code: failure.code,
            message: `${humanizeKernelFailure(failure)}（正在按当前四角重新校正后重试）`,
            retryable: true,
          })
          const rebuilt = await enqueue(() => rebuildAll(failure, ready))
          result = await enqueue(() => send(rebuilt))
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
  }, [applyEnhance, applyRectify, curvesWith, dewarpWith, enqueue, fail, orderedPages, patch, rectifyWith, settings, snapshot, uploadSource])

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
      pending: pages.filter((p) => !p.rectified && p.status !== "failed").length,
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
      if (page.rectified?.raw) continue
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
  const restoreBatch = useCallback(async (snap: DocscanBatchSnapshot) => {
    // 换批前释放旧队列的本地回显，避免 objectURL 随反复恢复累积。
    pagesRef.current.forEach((p) => URL.revokeObjectURL(p.localUrl))
    if (paramTimerRef.current !== null) {
      window.clearTimeout(paramTimerRef.current)
      paramTimerRef.current = null
    }
    setSettings(snap.settings)
    const restoredMode = snap.enhanceMode ?? "auto"
    enhanceRef.current = restoredMode
    setEnhanceModeState(restoredMode)
    const restoredMap = snap.enhanceParamsByMode ?? {}
    enhanceParamsByModeRef.current = { ...restoredMap }
    const restoredParams = restoredMap[restoredMode] ?? snap.enhanceParams ?? enhanceParamDefaults(restoredMode)
    enhanceParamsRef.current = restoredParams
    setEnhanceParamsState(restoredParams)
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
      }
      const doneStatus: PageStatus = meta.needsReview ? "needs_review" : "ready"
      if (file) {
        if (!meta.rectified) resume.push(meta.uid)
        next.push({
          ...base, localUrl: URL.createObjectURL(file),
          status: meta.rectified ? doneStatus : "queued", error: null, notice: null,
        })
      } else if (meta.handleId && handlesAlive) {
        if (!meta.rectified) resume.push(meta.uid)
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
  }, [runDetect, setSettings])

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
    enhanceParams,
    setEnhanceParams,
    resetEnhanceParams,
    applyEnhanceParamsToBatch,
    enhanceSync,
    dewarpMode,
    setDewarpMode,
    isBusy: queuedTasks > 0,
    queuedTasks,
    lastExport,
    exportError,
    isExporting,
    importNotes,
    addFiles,
    removePage,
    removePages,
    pendingRemoval,
    undoRemove,
    clearAll,
    movePage,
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
    runRestore,
    undoErase,
    detectCurves,
    snapCurves,
    runCurves,
    rectifyPending,
    exportPdf,
    buildSnapshot,
    restoreBatch,
  }
}

export type DocscanWorkspace = ReturnType<typeof useDocscanWorkspace>
