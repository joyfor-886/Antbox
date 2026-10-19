/*
 * useDocscanWorkspace —— 试卷扫描工作面的状态机：导入 → 串行找边 → 手动四角 → 校正 → 导出。
 *
 * 三条来自裁定的形状约定（ANTOOLBOX.md §4.5 / §6）：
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

import { kernelClient, type KernelFailure, type KernelResult } from "@/lib/kernel-client"
import {
  CAP_DETECT,
  CAP_DEWARP,
  CAP_EXPORT,
  CAP_RECTIFY,
  asQuad,
  clampQuad,
  copyQuad,
  fallbackQuad,
  isStaleHandleFailure,
  quadToInput,
  type ContentCut,
  type DetectReason,
  type DetectResponse,
  type DewarpResponse,
  type ExportResponse,
  type Fit,
  type ImageDims,
  type Paper,
  type Quad,
  type RectifyResponse,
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
  ms?: number
  /** 拉直成品（D-4：只有随包带了 torch 才可能有这一层）。 */
  dewarped?: { handleId: string; previewUrl?: string; applied: boolean; reason?: string | null }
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

function toFailure(err: unknown): KernelFailure {
  if (err instanceof OpError) return err.failure
  return { code: "unknown", message: err instanceof Error ? err.message : String(err), retryable: false }
}

let seq = 0
function nextUid(): string {
  seq += 1
  return `p${Date.now().toString(36)}-${seq}`
}

const ACCEPT = /^image\/(jpeg|pjpeg|png|webp)$/i

/** F1：微信另存的文件名自带时间戳（mmexport…、微信图片_YYYYMMDDHHMMSS…），按名排就是页序。 */
function byImportOrder(a: File, b: File): number {
  return a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true, sensitivity: "base" })
}

export function filterImages(incoming: FileList | File[]): { keep: File[]; rejected: string[] } {
  const keep: File[] = []
  const rejected: string[] = []
  for (const file of Array.from(incoming)) {
    const okType = ACCEPT.test(file.type) || /\.(jpe?g|png|webp)$/i.test(file.name)
    if (okType) keep.push(file)
    else rejected.push(`${file.name || "（无文件名）"}：只收 JPEG / PNG / WebP（HEIC、PDF 请在系统里先转成 JPG）`)
  }
  return { keep: keep.sort(byImportOrder), rejected }
}

function artifactHandleOf(page: ScanPage): string | null {
  return page.rectified?.dewarped?.handleId ?? page.rectified?.handleId ?? null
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
    // 路由切走时释放 objectURL；暂存区里的原图归内核 TTL 管（§7 一键彻底删除走 purge）。
    return () => pagesRef.current.forEach((p) => URL.revokeObjectURL(p.localUrl))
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

  const fail = useCallback((uid: string, failure: KernelFailure) => patch(uid, { status: "failed", error: failure }), [patch])

  /** 串行闸：一次只推进一件事；计数只用来显示「队列还在跑」。 */
  const enqueue = useCallback((task: () => Promise<void>) => {
    setQueuedTasks((n) => n + 1)
    chainRef.current = chainRef.current
      .catch(() => undefined)
      .then(task)
      .catch(() => undefined)
      .finally(() => setQueuedTasks((n) => Math.max(0, n - 1)))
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
        ms: res.timings?.rectify_ms,
        dewarped: page?.rectified?.dewarped,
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

  // ── 找边 ────────────────────────────────────────────────────────────────
  const runRectify = useCallback(
    (uid: string, quad: Quad, opts?: { edited?: boolean }) => {
      enqueue(async () => {
        const page = snapshot(uid)
        if (!page) return
        patch(uid, { status: "rectifying", quad, quadEdited: opts?.edited ?? page.quadEdited, error: null })
        try {
          const res = await rectifyWith({ ...page, quadEdited: opts?.edited ?? page.quadEdited }, quad)
          applyRectify(uid, res, quad, opts?.edited ?? page.quadEdited)
        } catch (err) {
          fail(uid, toFailure(err))
        }
      })
    },
    [applyRectify, enqueue, fail, patch, rectifyWith, snapshot],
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
        patch(uid, { status: "rectifying", error: null })
        try {
          let res: DewarpResponse
          try {
            res = unwrap(await kernelClient.invoke<DewarpResponse>(CAP_DEWARP, { image: artifact.handleId }))
          } catch (err) {
            // 过期的是**产物**句柄，重传原图没用 —— 只能按当前四角重新校正一次。
            if (err instanceof OpError && isStaleHandleFailure(err.failure) && page.quad && page.imageSize) {
              patch(uid, { notice: "校正成品已过期，正在按当前四角重新校正" })
              const fresh = await rectifyWith(page, page.quad)
              applyRectify(uid, fresh, page.quad, page.quadEdited)
              res = unwrap(await kernelClient.invoke<DewarpResponse>(CAP_DEWARP, { image: fresh.result.id }))
            } else {
              throw err
            }
          }
          const latest = snapshot(uid)?.rectified ?? artifact
          patch(uid, {
            rectified: {
              ...latest,
              dewarped: {
                handleId: res.result.id,
                previewUrl: res.result.previewUrl,
                applied: !!res.applied,
                reason: res.reason ?? null,
              },
            },
            status: snapshot(uid)?.needsReview ? "needs_review" : "ready",
            notice: res.applied ? null : `拉直未生效：${res.reason ?? "未给出原因"}`,
          })
        } catch (err) {
          fail(uid, toFailure(err))
        }
      })
    },
    [applyRectify, enqueue, fail, patch, rectifyWith, snapshot],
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

  const removePage = useCallback((uid: string) => {
    dataRef.current.delete(uid)
    setPages((prev) => {
      const target = prev.find((p) => p.uid === uid)
      if (target) URL.revokeObjectURL(target.localUrl)
      return prev.filter((p) => p.uid !== uid)
    })
    storeRef.current.delete(uid)
    setSelectedUid((cur) => (cur === uid ? null : cur))
  }, [])

  const clearAll = useCallback(() => {
    pagesRef.current.forEach((p) => URL.revokeObjectURL(p.localUrl))
    dataRef.current.clear()
    storeRef.current.clear()
    setPages([])
    setSelectedUid(null)
    setLastExport(null)
    setExportError(null)
    setImportNotes([])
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

  /** F7：有页没校正完时先问「是否跳过」，这条按钮走「补齐」。 */
  const rectifyPending = useCallback(() => {
    for (const page of orderedPages()) {
      if (!page.rectified && page.quad && page.imageSize) runRectify(page.uid, page.quad, { edited: page.quadEdited })
    }
  }, [orderedPages, runRectify])

  const exportPdf = useCallback(() => {
    const ready = orderedPages().filter((p) => artifactHandleOf(p))
    if (ready.length === 0) {
      setExportError({ code: "bad_request", message: "没有任何一页完成校正：先导入并拖好四角，再点导出", retryable: false })
      return
    }
    setExportError(null)
    setLastExport(null)
    setIsExporting(true)

    const send = async (list: ScanPage[]) =>
      unwrap<ExportResponse>(
        await kernelClient.invoke<ExportResponse>(CAP_EXPORT, {
          images: list.map((p) => artifactHandleOf(p) as string),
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
     * 这里不能读 state 取新句柄（setState 还没落地），所以把新产物就地拼回页面对象。
     */
    const rebuildAll = async (failure: KernelFailure): Promise<ScanPage[]> => {
      const rebuilt: ScanPage[] = []
      for (const page of orderedPages()) {
        if (!page.quad || !page.imageSize) continue
        try {
          const fresh = await rectifyWith(page, page.quad)
          const artifact = applyRectify(page.uid, fresh, page.quad, page.quadEdited)
          rebuilt.push({ ...page, rectified: artifact })
        } catch (inner) {
          fail(page.uid, toFailure(inner))
        }
      }
      if (rebuilt.length === 0) throw new OpError(failure)
      return rebuilt
    }

    enqueue(async () => {
      try {
        try {
          setLastExport(await send(ready))
        } catch (err) {
          const failure = toFailure(err)
          if (!isStaleHandleFailure(failure)) {
            setExportError(failure)
            return
          }
          setExportError({ code: failure.code, message: `${failure.message}（正在按当前四角重新校正后重试）`, retryable: true })
          setLastExport(await send(await rebuildAll(failure)))
          setExportError(null)
        }
      } finally {
        setIsExporting(false)
      }
    })
  }, [applyRectify, enqueue, fail, orderedPages, rectifyWith, settings])

  const stats = useMemo(() => {
    const total = pages.length
    return {
      total,
      done: pages.filter((p) => p.rectified).length,
      review: pages.filter((p) => p.needsReview).length,
      failed: pages.filter((p) => p.status === "failed").length,
      pending: pages.filter((p) => !p.rectified && p.status !== "failed").length,
    }
  }, [pages])

  const selected = useMemo(() => pages.find((p) => p.uid === selectedUid) ?? null, [pages, selectedUid])

  const exportable = pages.filter((p) => artifactHandleOf(p)).length

  return {
    pages,
    selected,
    selectedUid,
    setSelectedUid,
    stats,
    exportable,
    settings,
    setSettings,
    isBusy: queuedTasks > 0,
    queuedTasks,
    lastExport,
    exportError,
    isExporting,
    importNotes,
    addFiles,
    removePage,
    clearAll,
    movePage,
    setLiveQuad,
    commitQuad,
    resetQuad,
    retryPage,
    runDetect,
    runRectifyForSelected: (uid: string) => {
      const page = snapshot(uid)
      if (page?.quad) runRectify(uid, page.quad, { edited: page.quadEdited })
    },
    runDewarp,
    rectifyPending,
    exportPdf,
  }
}

export type DocscanWorkspace = ReturnType<typeof useDocscanWorkspace>
