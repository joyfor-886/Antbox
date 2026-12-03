import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react"
import { Link, useNavigate } from "react-router-dom"

import type { ScanPage } from "@/lib/imagefix/use-imagefix-workspace"
import { KERNEL_DOWN_EVENT, humanizeKernelFailure, resultPreviewOf } from "@/lib/imagefix/use-imagefix-workspace"
import { useImageFixWorkspaceContext } from "@/lib/imagefix/workspace-context"
import { DEWARP_CHOICES, DEWARP_HINT, DEWARP_LABEL, artifactDownloadUrl, describeDeshadow, describeDewarp, describeImageFixModels, duplexSheetCounts, twoPassReadingOrder, ENHANCE_CHOICES, ENHANCE_HINT, ENHANCE_LABEL, enhanceParamDefaults, humanBytes, humanizeReasonDetail, NON_DOCUMENT_FLAG, orderedEnhanceParams, paperSpec } from "@/lib/imagefix/contract"
import type { ImageFixStatusReport } from "@/lib/imagefix/contract"
import { kernelClient } from "@/lib/kernel-client"
import { useFileDrop } from "@/lib/file-drop"
import { takeStagedFiles } from "@/lib/pending-import"
import { Shell, Statusbar } from "@/ui/Shell"
import { BatchProgress, DrawerRow, FilePane, FileRow, Fold, Inspector } from "@/ui/Panes"
import { Button } from "@/ui/Button"
import { CornerEditor } from "@/ui/CornerEditor"
import { useContextMenu } from "@/ui/ContextMenu"
import { EraseEditor } from "@/ui/EraseEditor"
import { EnhanceGlyph } from "@/ui/EnhanceGlyph"
import { DewarpGlyph } from "@/ui/DewarpGlyph"
import { Icon } from "@/ui/sprite"

type View = "list" | "grid"
type ScanMode = "single" | "interleaved" | "two-pass-reversed" | "two-pass-same"

function pageStatus(page: ScanPage): { tone: "ok" | "warn"; label: string } {
  if (page.blank?.blank) return { tone: "ok", label: "空白页" }
  // 失败态优先：恢复时快照里保留的 needsReview 不能盖住「句柄已过期」这类失败。
  if (page.status === "failed") return { tone: "warn", label: "失败" }
  if (page.rectified?.raw) return { tone: "ok", label: "原图" }
  if (page.blank?.category === "suspect") return { tone: "warn", label: "疑似空白" }
  if (page.needsReview) return { tone: "warn", label: "待确认" }
  if (page.rectified || page.status === "ready") return { tone: "ok", label: "已就绪" }
  if (page.status === "uploading") return { tone: "warn", label: "上传中" }
  if (page.status === "detecting") return { tone: "warn", label: "找边中" }
  if (page.status === "rectifying") return { tone: "warn", label: "校正中" }
  return { tone: "warn", label: "待处理" }
}

/** 检查器里的图标动作格：图标 + 短标签 + 一行状态；标题里保留完整说明。 */
function InspectorAction({
  icon,
  label,
  detail,
  title,
  onClick,
  disabled,
  wide = false,
  quiet = false,
}: {
  icon: string
  label: string
  detail?: string
  title?: string
  onClick: () => void
  disabled?: boolean
  wide?: boolean
  quiet?: boolean
}) {
  const hint = title ?? (detail ? `${label}：${detail}` : label)
  return (
    <button
      type="button"
      className={`ab-insp-action${wide ? " is-wide" : ""}${quiet ? " is-quiet" : ""}`}
      title={hint}
      aria-label={hint}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="ab-insp-action-ic"><Icon name={icon} /></span>
      <span className="ab-insp-action-copy">
        <span className="ab-insp-action-label">{label}</span>
        {detail ? <span className="ab-insp-action-detail">{detail}</span> : null}
      </span>
    </button>
  )
}

function Thumb({ page, index }: { page: ScanPage; index: number }) {
  const resultUrl = resultPreviewOf(page)
  const [resultLoaded, setResultLoaded] = useState(false)
  const resultRef = useRef<HTMLImageElement>(null)

  useEffect(() => {
    setResultLoaded(false)
    const img = resultRef.current
    if (img?.complete && img.naturalWidth > 0) setResultLoaded(true)
  }, [resultUrl])

  return (
    <span className={`thumb${resultLoaded ? " has-result" : ""}`}>
      {page.localUrl ? <img className="thumb-base" src={page.localUrl} alt="" draggable={false} /> : <i className="thumb-lines" />}
      {resultUrl ? (
        <img
          ref={resultRef}
          className="thumb-result"
          src={resultUrl}
          alt=""
          draggable={false}
          onLoad={() => setResultLoaded(true)}
        />
      ) : null}
      {page.status === "uploading" || page.status === "detecting" ? <span className="scan-sweep" aria-hidden="true" /> : null}
      {resultLoaded ? <i className="thumb-settle" aria-hidden="true" /> : null}
      <em className="mono">{String(index + 1).padStart(2, "0")}</em>
    </span>
  )
}

export function ImageFixPage() {
  const ws = useImageFixWorkspaceContext()
  const navigate = useNavigate()
  const inputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const [filter, setFilter] = useState<"all" | "review" | "suspect">("all")
  const contextMenu = useContextMenu()
  const [view, setView] = useState<View>("list")
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [clearArmed, setClearArmed] = useState(false)
  /** 「移除当前」与「清空本批」同一口径：第一下起手，3 秒内再点才真删。 */
  const [removeArmed, setRemoveArmed] = useState(false)
  const [selectMode, setSelectMode] = useState(false)
  /** 扫描页序模式：单面 / 双面交错 / 两遍扫描（背面倒序或正序）。 */
  const [scanMode, setScanMode] = useState<ScanMode>(() => {
    try {
      const raw = localStorage.getItem("ant-imagefix-scan-mode")
        ?? localStorage.getItem("ant-docscan-scan-mode")
      if (raw === "interleaved" || raw === "two-pass-reversed" || raw === "two-pass-same") return raw
      if (localStorage.getItem("ant-imagefix-duplex") === "1"
        || localStorage.getItem("ant-docscan-duplex") === "1") return "interleaved"
    } catch { /* 忽略 */ }
    return "single"
  })
  const [twoPassApplied, setTwoPassApplied] = useState(false)
  const [orderUndo, setOrderUndo] = useState<string[] | null>(null)
  const [orientationBusy, setOrientationBusy] = useState(false)
  const [orientationStopping, setOrientationStopping] = useState(false)
  const [orientationProgress, setOrientationProgress] = useState<{ done: number; total: number } | null>(null)
  const [orientationError, setOrientationError] = useState<string | null>(null)
  const orientationCancel = useRef(false)
  const [flipArmed, setFlipArmed] = useState(false)
  const flipTimer = useRef<number | null>(null)
  const [originalArmed, setOriginalArmed] = useState(false)
  const originalTimer = useRef<number | null>(null)
  useEffect(() => () => {
    if (flipTimer.current) window.clearTimeout(flipTimer.current)
    if (originalTimer.current) window.clearTimeout(originalTimer.current)
  }, [])
  const changeScanMode = (mode: ScanMode) => {
    setScanMode(mode)
    try { localStorage.setItem("ant-imagefix-scan-mode", mode) } catch { /* 忽略 */ }
  }
  useEffect(() => {
    setTwoPassApplied(false)
    setOrderUndo(null)
  }, [ws.pages.length])
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [deleteArmed, setDeleteArmed] = useState(false)
  const [resultNonce, setResultNonce] = useState(0)
  const [canvasStatus, setCanvasStatus] = useState<string | null>(null)
  const [autoSnapNonce, setAutoSnapNonce] = useState(0)
  const [resetBorderNonce, setResetBorderNonce] = useState(0)
  /** 编辑区视图：校正 / 擦除。擦除只在已有校正成品时可用。 */
  const [editorMode, setEditorMode] = useState<"correct" | "erase">("correct")
  /** 画板最大化：只隐藏顶栏/状态条并把画布拉到满高，左右栏仍保留。 */
  const [canvasFocus, setCanvasFocus] = useState(false)
  /** 空格按住时临时显示原图（松开回成品）。 */
  const [compareHeld, setCompareHeld] = useState(false)
  const [dropUid, setDropUid] = useState<string | null>(null)
  /**
   * 检查器默认只展开「当前最相关」的一节：没校正时开校正，已出成品时开增强，
   * 其余收起 —— 四节全开会把 1168px 内容塞进 600px 视口，说明文字把操作挤没了。
   */
  const defaultFolds = (hasResult: boolean) => {
    const narrow = typeof window !== "undefined" && window.innerWidth <= 1180
    return {
      correct: !hasResult,
      dewarp: false,
      enhance: hasResult && !narrow,
      erase: false,
      paper: false,
      batch: false,
    }
  }
  const [folds, setFolds] = useState(() => defaultFolds(false))
  const foldNonce = useRef<string | null>(null)
  const toggleFold = (key: keyof typeof folds) => setFolds((cur) => ({ ...cur, [key]: !cur[key] }))
  useEffect(() => {
    if (editorMode !== "erase") return
    setFolds((cur) => ({ ...cur, erase: true, correct: false, paper: false }))
  }, [editorMode])
  /** 切到擦除后没有画布工具条，最大化必须自动退出，避免没有出口。 */
  useEffect(() => {
    if (editorMode !== "correct") setCanvasFocus(false)
  }, [editorMode])
  const dragIndexRef = useRef<number | null>(null)
  const didDragRef = useRef(false)

  /** 内核连通性：离线时底栏不能写「就绪」，否则导入必然失败却看起来一切正常。 */
  const [kernelOnline, setKernelOnline] = useState<boolean | null>(null)
  /** 手动点「重新连接」时置 busy，避免连点时反复打 status。 */
  const [probing, setProbing] = useState(false)
  /** /api/status 的权重表：如实显示 imagefix 两个可选模型是「已启用」还是「回退档」。 */
  const [kernelReport, setKernelReport] = useState<ImageFixStatusReport>()
  useEffect(() => {
    let alive = true
    const probe = () => {
      void kernelClient.getStatus().then(
        (result) => {
          if (!alive) return
          setKernelOnline(result.ok)
          if (result.ok) setKernelReport(result.data)
        },
        () => { if (alive) setKernelOnline(false) },
      )
    }
    probe()
    // 4 秒一探：原来 15 秒会让杀进程后十几秒内「看起来一切正常」。
    const timer = window.setInterval(probe, 4_000)
    // 切回窗口/标签页立刻补探一次，人一回来就能看到真实状态。
    const onWake = () => { if (document.visibilityState !== "hidden") probe() }
    const onDown = () => setKernelOnline(false)
    window.addEventListener("focus", onWake)
    document.addEventListener("visibilitychange", onWake)
    window.addEventListener(KERNEL_DOWN_EVENT, onDown)
    return () => {
      alive = false
      window.clearInterval(timer)
      window.removeEventListener("focus", onWake)
      document.removeEventListener("visibilitychange", onWake)
      window.removeEventListener(KERNEL_DOWN_EVENT, onDown)
    }
  }, [])
  /** 「重新连接」：立刻打一次 status，不等下一轮轮询。 */
  const reconnect = () => {
    setProbing(true)
    void kernelClient.getStatus().then(
      (result) => {
        setKernelOnline(result.ok)
        if (result.ok) setKernelReport(result.data)
        setProbing(false)
      },
      () => { setKernelOnline(false); setProbing(false) },
    )
  }
  /** 任一请求报「连不上」会立刻置 false；恢复只能靠轮询/手动重连，避免误判。 */
  const offline = kernelOnline === false

  /** 首页拖入交接：在线且拿到文件后走与页面导入完全相同的入口。 */
  const pendingTaken = useRef(false)
  useEffect(() => {
    if (pendingTaken.current || kernelOnline !== true) return
    const files = takeStagedFiles("imagefix")
    if (!files?.length) return
    pendingTaken.current = true
    ws.addFiles(files)
  }, [kernelOnline, ws])

  const selectedIndex = ws.pages.findIndex((p) => p.uid === ws.selectedUid)
  const reviewPages = ws.pages.filter((p) => p.needsReview && p.status !== "failed")
  const suspectPages = ws.pages.filter((p) => p.blank?.category === "suspect")
  const filtered = filter === "review" ? reviewPages : filter === "suspect" ? suspectPages : ws.pages
  const allPicked = filtered.length > 0 && filtered.every((p) => picked.has(p.uid))
  const selected = ws.selected
  const selectedStatus = selected ? pageStatus(selected) : null
  /** 没有选中页时画布工具条不存在，最大化态不能悬空。 */
  useEffect(() => {
    if (!selected) setCanvasFocus(false)
  }, [selected?.uid])
  const blankCount = ws.stats.blank
  const suspectCount = ws.stats.suspect
  const flippedCount = ws.stats.flipped
  const twoPassMode = scanMode === "two-pass-reversed" || scanMode === "two-pass-same"
  const duplexMode = scanMode !== "single"
  const twoPassBackOrder = scanMode === "two-pass-reversed" ? "reversed" : "same"
  const orderedPages = twoPassMode && !twoPassApplied
    ? twoPassReadingOrder(ws.pages, twoPassBackOrder)
    : ws.pages
  const sheetCounts = duplexMode && orderedPages.length > 0
    ? duplexSheetCounts(orderedPages.map((p) => !!p.blank?.blank))
    : null
  const applyTwoPassOrder = () => {
    if (!twoPassMode || twoPassApplied) return
    const prev = ws.pages.map((p) => p.uid)
    ws.setPageOrder(twoPassReadingOrder(prev, twoPassBackOrder))
    setOrderUndo(prev)
    setTwoPassApplied(true)
  }
  const undoTwoPassOrder = () => {
    if (!orderUndo) return
    ws.setPageOrder(orderUndo)
    setOrderUndo(null)
    setTwoPassApplied(false)
  }
  const orientationSuggested = ws.pages.filter((p) => p.orientation?.suggestion === 180)
  const runOrientationCheck = async () => {
    if (orientationBusy) return
    const targets = ws.pages.filter((p) => !p.blank?.blank && p.orientation === undefined && !p.orientationBusy)
    if (targets.length === 0) {
      setOrientationError("没有未检查的页面；可手动点「翻正 180°」")
      return
    }
    orientationCancel.current = false
    setOrientationStopping(false)
    setOrientationError(null)
    setOrientationBusy(true)
    setOrientationProgress({ done: 0, total: targets.length })
    let done = 0
    let failed = false
    try {
      for (const page of targets) {
        if (orientationCancel.current) break
        try {
          await ws.checkOrientation(page.uid)
        } catch {
          failed = true
          if (!orientationCancel.current) {
            setOrientationError("方向检测需要 OCR 引擎（rapidocr-onnxruntime）；可手动点「翻正 180°」")
          }
          break
        }
        done += 1
        setOrientationProgress({ done, total: targets.length })
      }
    } finally {
      setOrientationBusy(false)
      setOrientationStopping(false)
      if (orientationCancel.current && !failed) {
        setOrientationError(`已停止，剩余 ${Math.max(0, targets.length - done)} 页未检查`)
      }
      window.setTimeout(() => setOrientationProgress(null), 1500)
    }
  }
  const stopOrientationCheck = () => {
    if (!orientationBusy || orientationCancel.current) return
    orientationCancel.current = true
    setOrientationStopping(true)
  }
  const applyOrientationFlips = () => {
    if (orientationSuggested.length === 0) return
    if (!flipArmed) {
      setFlipArmed(true)
      if (flipTimer.current) window.clearTimeout(flipTimer.current)
      flipTimer.current = window.setTimeout(() => setFlipArmed(false), 3000)
      return
    }
    setFlipArmed(false)
    if (flipTimer.current) window.clearTimeout(flipTimer.current)
    for (const page of orientationSuggested) ws.rotatePage(page.uid)
  }
  const originalTargets = ws.pages.filter((p) => p.imageSize && !p.rectified?.raw)
  const originalCount = ws.pages.filter((p) => p.rectified?.raw).length
  const applyOriginalAll = () => {
    if (originalTargets.length === 0) return
    if (!originalArmed) {
      setOriginalArmed(true)
      if (originalTimer.current) window.clearTimeout(originalTimer.current)
      originalTimer.current = window.setTimeout(() => setOriginalArmed(false), 3000)
      return
    }
    setOriginalArmed(false)
    if (originalTimer.current) window.clearTimeout(originalTimer.current)
    for (const page of originalTargets) ws.keepOriginal(page.uid)
  }
  const startCorrectAll = () => {
    for (const page of ws.pages) {
      if (page.rectified?.raw) ws.retryPage(page.uid)
    }
  }
  /** 内核判定「不像试卷/文档」：主操作改为保留原图，不往校正流程里带。 */
  const nonDocument = !!selected && selected.flags.includes(NON_DOCUMENT_FLAG)
  /** 确认当前页后还剩多少页待确认（主按钮角标）。 */
  const remainingReview = selected ? reviewPages.filter((p) => p.uid !== selected.uid).length : 0
  /** 全批都有成品、无待确认、无跳过页：主按钮切成「进入打印」。 */
  const allReady = ws.pages.length > 0 && reviewPages.length === 0 && ws.outputPlan.skipped.length === 0
  /** 模型全就绪时是默认路径，不必占一行说明；只有回退/未加载才值得提醒。 */
  const modelNote = describeImageFixModels(kernelReport)
  /** AI 强去阴影：勾了≠用了、装了≠跑了 —— 态只能来自权重表 + 内核这一页的回传。 */
  const deshadowChip = describeDeshadow(kernelReport, selected?.rectified?.enhanced?.deshadow, ws.deshadowAi)
  const percent = ws.stats.total ? (ws.outputPlan.ready.length / ws.stats.total) * 100 : 0
  const reviewPercent = ws.stats.total ? (ws.stats.review / ws.stats.total) * 100 : 0
  const queuedCount = ws.pages.filter((page) => page.status === "queued").length
  const uploadingCount = ws.pages.filter((page) => page.status === "uploading").length
  const detectingCount = ws.pages.filter((page) => page.status === "detecting").length
  const detectingActive = queuedCount + uploadingCount + detectingCount
  const detectingDone = ws.pages.length - detectingActive
  const detectingLabel = uploadingCount > 0 && detectingCount === 0 ? "读取中" : "找边中"

  // 增强参数：只露出与当前档位相关的滑杆；偏离档位默认即记「自定义」。
  const enhanceDefaults = enhanceParamDefaults(ws.enhanceMode)
  const paramSpecs = orderedEnhanceParams(ws.enhanceMode)
  const paramsCustomized = (Object.keys(enhanceDefaults) as (keyof typeof enhanceDefaults)[])
    .some((k) => Math.round(ws.enhanceParams[k]) !== enhanceDefaults[k])
  const enhanceStale = ws.enhanceSync.stale
  const dewarpStatus = selected?.rectified?.dewarped
    ? (() => {
        const dewarped = selected.rectified!.dewarped!
        const custom = dewarped.modelId && dewarped.modelId !== "default"
        const label = dewarped.modelUsed
          ? (dewarped.modelName ?? "模型拉直")
          : custom
            ? (dewarped.method === "manual" ? "手动曲边（模型未用）" : (dewarped.method === "uvdoc" ? "模型拉直" : "文本行拉直"))
            : dewarped.method === "manual"
              ? (dewarped.spatial ? "曲边 + 模型" : "手动曲边")
              : dewarped.method === "uvdoc" ? "模型拉直" : "文本行拉直"
        return `${label} · ${dewarped.applied ? "已生效" : "未生效"}`
      })()
    : "还没跑过"
  const enhanceSummary = selected?.rectified?.enhanced
    ? `${ENHANCE_LABEL[selected.rectified.enhanced.preset ?? ws.enhanceMode]}${selected.rectified.raw ? " · 原图" : ""}${enhanceStale > 0 ? ` · ${enhanceStale} 页未同步` : ""}`
    : selected?.rectified?.raw
      ? "原图 · 不增强"
      : ws.enhanceMode !== "photo" && enhanceStale > 0
        ? `${ENHANCE_LABEL[ws.enhanceMode]} · ${enhanceStale} 页未同步`
        : paramsCustomized ? `${ENHANCE_LABEL[ws.enhanceMode]} · 自定义` : ENHANCE_LABEL[ws.enhanceMode]

  const pick = () => { if (!offline) inputRef.current?.click() }
  const pickFolder = () => { if (!offline) folderInputRef.current?.click() }
  const dragActive = useFileDrop((files) => { if (!offline) ws.addFiles(files) })

  useEffect(() => {
    if (ws.pages.length > 0 && !ws.selectedUid) ws.setSelectedUid(ws.pages[0].uid)
  }, [ws.pages, ws.selectedUid])

  // 换页（或这一页刚出成品）时只展开最相关的一节，别把上一次的手动展开带到新页。
  useEffect(() => {
    if (!selected) return
    const key = `${selected.uid}:${selected.rectified ? 1 : 0}`
    if (foldNonce.current === key) return
    foldNonce.current = key
    setFolds(defaultFolds(Boolean(selected.rectified)))
  }, [selected])

  // 删除/清空后把已选集合收敛到仍存在的页，避免计数残留。
  useEffect(() => {
    setPicked((cur) => {
      if (cur.size === 0) return cur
      const alive = new Set(ws.pages.map((page) => page.uid))
      const next = new Set([...cur].filter((uid) => alive.has(uid)))
      return next.size === cur.size ? cur : next
    })
  }, [ws.pages])

  const clearBatch = () => {
    if (!clearArmed) {
      setClearArmed(true)
      window.setTimeout(() => setClearArmed(false), 3000)
      return
    }
    ws.clearAll()
    setClearArmed(false)
  }

  /** 单页移除同样要二次确认：删除是本地操作，离线也允许。 */
  const removeCurrent = () => {
    if (!selected) return
    if (!removeArmed) {
      setRemoveArmed(true)
      window.setTimeout(() => setRemoveArmed(false), 3000)
      return
    }
    ws.removePage(selected.uid)
    setRemoveArmed(false)
  }

  const exitSelect = () => {
    setSelectMode(false)
    setPicked(new Set())
    setDeleteArmed(false)
  }

  const togglePick = (uid: string) => {
    setPicked((cur) => {
      const next = new Set(cur)
      if (next.has(uid)) next.delete(uid)
      else next.add(uid)
      return next
    })
    setDeleteArmed(false)
  }

  const togglePickAll = () => {
    setPicked(allPicked ? new Set() : new Set(filtered.map((page) => page.uid)))
    setDeleteArmed(false)
  }

  /** 批量删除沿用「清空本批」的二次确认：第一下起手，3 秒内再点才真删。 */
  const deletePicked = () => {
    if (picked.size === 0) return
    if (!deleteArmed) {
      setDeleteArmed(true)
      window.setTimeout(() => setDeleteArmed(false), 3000)
      return
    }
    ws.removePages([...picked])
    exitSelect()
  }

  /** 人工确认当前页并跳到下一张待确认页：少一次「回列表再点行」。 */
  const confirmAndNext = () => {
    if (!selected) return
    const index = ws.pages.findIndex((p) => p.uid === selected.uid)
    const rest = reviewPages.filter((p) => p.uid !== selected.uid)
    const next = rest.find((p) => ws.pages.findIndex((row) => row.uid === p.uid) > index) ?? rest[0] ?? null
    if (ws.confirmPage(selected.uid) && next) ws.setSelectedUid(next.uid)
  }

  /** 当前页已经确认时，只负责跳到下一张待确认页，不重复改当前页状态。 */
  const goNextReview = () => {
    if (reviewPages.length === 0) return
    const index = selected ? ws.pages.findIndex((p) => p.uid === selected.uid) : -1
    const next = reviewPages.find((p) => ws.pages.findIndex((row) => row.uid === p.uid) > index) ?? reviewPages[0]
    if (next) ws.setSelectedUid(next.uid)
  }

  /** 右键菜单里的动作大多落在「当前页」上：先选中，下一次渲染再执行，避免打错页。 */
  const runOnPage = (uid: string, action: () => void) => {
    if (uid === ws.selectedUid) {
      action()
      return
    }
    ws.setSelectedUid(uid)
    window.setTimeout(action, 0)
  }

  const openPageMenu = (event: ReactMouseEvent<HTMLElement>, page: ScanPage) => {
    const failed = page.status === "failed"
    contextMenu.open(event, page.filename, [
      {
        label: "这一页",
        items: [
          { id: "retry", label: failed ? "重试这一页" : "重新找边", icon: "i-rescan", disabled: offline, onSelect: () => ws.retryPage(page.uid) },
          ...(page.blank?.blank
            ? [{ id: "force", label: "仍按内容处理", icon: "i-image", disabled: offline || ws.isBusy, onSelect: () => ws.forceProcessPage(page.uid) }]
            : []),
          { id: "flip", label: page.flipped ? "再翻一次" : "翻正 180°", icon: "i-flip", disabled: offline || ws.isBusy || failed, onSelect: () => runOnPage(page.uid, () => ws.rotatePage(page.uid)) },
          { id: "confirm", label: "确认成品", icon: "i-check", disabled: !page.needsReview, onSelect: () => ws.confirmPage(page.uid) },
        ],
      },
      {
        label: "校正",
        items: [
          { id: "auto-edge", label: "自动贴边", icon: "i-magnet", disabled: offline || !page.quad || failed, onSelect: () => runOnPage(page.uid, () => { setEditorMode("correct"); setAutoSnapNonce((n) => n + 1) }) },
          { id: "reset-border", label: "重置边框", icon: "i-corners", disabled: !page.quad, onSelect: () => runOnPage(page.uid, () => { ws.resetQuad(page.uid); setResetBorderNonce((n) => n + 1) }) },
          ...(page.rectified?.raw
            ? [{ id: "recheck", label: "重新校正", icon: "i-rescan", disabled: offline || !page.quad || page.status === "rectifying", onSelect: () => runOnPage(page.uid, () => { if (page.quad) { ws.commitQuad(page.uid, page.quad); setResultNonce((n) => n + 1) } }) }]
            : [{ id: "keep-original", label: "保留原图", icon: "i-image", disabled: offline || !page.imageSize || page.status === "rectifying", onSelect: () => runOnPage(page.uid, () => { ws.keepOriginal(page.uid); setResultNonce((n) => n + 1) }) }]),
        ],
      },
      {
        items: [{
          id: "remove",
          label: "移除这一页",
          icon: "i-trash",
          danger: true,
          confirmLabel: "确认移除",
          confirmNote: `移除 ${page.filename}（可用 ⌘Z 撤销）`,
          onSelect: () => ws.removePage(page.uid),
        }],
      },
    ])
  }

  const moveTo = (to: number) => {
    const from = dragIndexRef.current
    dragIndexRef.current = null
    if (from === null || from === to || !ws.pages[from]) return
    const uid = ws.pages[from].uid
    let index = from
    while (index < to) {
      ws.movePage(uid, 1)
      index += 1
    }
    while (index > to) {
      ws.movePage(uid, -1)
      index -= 1
    }
  }

  useEffect(() => {
    if (!drawerOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false)
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [drawerOpen])

  /** 最大化态的退出：Esc 不抢角点/输入框里的取消，也不替文件抽屉关门。 */
  useEffect(() => {
    if (!canvasFocus) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || drawerOpen) return
      const target = e.target as HTMLElement | null
      if (target?.closest("input, textarea, select, [contenteditable='true'], .ab-crop-handle, [role='dialog']")) return
      e.preventDefault()
      setCanvasFocus(false)
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [canvasFocus, drawerOpen])

  /** 主推进器：与右下主按钮同一动作，Enter 也走这里。 */
  const runPrimary = () => {
    if (!selected) return
    if (allReady) {
      navigate("/toolbox/print")
      return
    }
    if (selected.rectified) {
      confirmAndNext()
      return
    }
    if (nonDocument) {
      if (offline || !selected.imageSize || selected.status === "rectifying") return
      ws.keepOriginal(selected.uid)
      setResultNonce((n) => n + 1)
      return
    }
    if (offline || !selected.quad || selected.status === "rectifying") return
    ws.commitQuad(selected.uid, selected.quad)
    setResultNonce((n) => n + 1)
  }

  /** ↑/↓/J/K 切页：只改选中，不触发校正。 */
  const moveSelection = (delta: number) => {
    if (ws.pages.length === 0) return
    const index = ws.selectedUid ? ws.pages.findIndex((p) => p.uid === ws.selectedUid) : -1
    const next = index < 0 ? 0 : Math.min(ws.pages.length - 1, Math.max(0, index + delta))
    if (next !== index) ws.setSelectedUid(ws.pages[next].uid)
  }

  // 键盘监听读 ref，避免每次渲染重绑。
  const primaryRef = useRef(runPrimary)
  primaryRef.current = runPrimary
  const moveSelectionRef = useRef(moveSelection)
  moveSelectionRef.current = moveSelection

  useEffect(() => {
    const isTyping = (target: EventTarget | null) => {
      const el = target as HTMLElement | null
      return !!el && (el.isContentEditable || !!el.closest("input, textarea, select, [contenteditable='true']"))
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (isTyping(target)) return
      if ((e.metaKey || e.ctrlKey) && !e.altKey) {
        const key = e.key.toLowerCase()
        if (key === "z") {
          if (!e.shiftKey && ws.canUndoRemove) {
            e.preventDefault()
            ws.undoRemove()
          } else if (editorMode === "erase") {
            // 去手写：撤销/重做都走和工具栏按钮同一条路径；重算中不叠命令。
            e.preventDefault()
            if (selected?.status === "rectifying") return
            if (ws.selectedUid) {
              if (e.shiftKey) ws.redoErase(ws.selectedUid)
              else ws.undoErase(ws.selectedUid)
            }
          }
          return
        }
        if (key === "y" && editorMode === "erase") {
          e.preventDefault()
          if (selected?.status === "rectifying") return
          if (ws.selectedUid) ws.redoErase(ws.selectedUid)
          return
        }
      }
      if (drawerOpen || editorMode === "erase") return
      if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (target?.closest("button, a, [role='dialog']")) return
        e.preventDefault()
        primaryRef.current()
        return
      }
      const key = e.key.toLowerCase()
      if (e.key === "ArrowUp" || e.key === "ArrowDown" || key === "j" || key === "k") {
        if (target?.closest(".ab-edit-paper, .ab-erase-editor, [role='dialog']")) return
        e.preventDefault()
        moveSelectionRef.current(e.key === "ArrowUp" || key === "k" ? -1 : 1)
        return
      }
      if (e.code === "Space") {
        if (!selected?.rectified) return
        if (target?.closest("button, a, [role='dialog']")) return
        e.preventDefault()
        setCompareHeld(true)
      }
    }
    const onKeyUp = (e: KeyboardEvent) => { if (e.code === "Space") setCompareHeld(false) }
    const onBlur = () => setCompareHeld(false)
    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("keyup", onKeyUp)
    window.addEventListener("blur", onBlur)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("keyup", onKeyUp)
      window.removeEventListener("blur", onBlur)
    }
  }, [drawerOpen, editorMode, selected?.rectified, ws.canUndoRemove, ws.undoRemove, ws.undoErase, ws.redoErase, selected?.status])

  // 换页/切到擦除时松开对比态。
  useEffect(() => { setCompareHeld(false) }, [ws.selectedUid, editorMode])

  const status = (
    <Statusbar
      left={
        <>
          <span className="st-count"><b>{ws.outputPlan.ready.length}</b> / {ws.stats.total} 可导出</span>
          <div className="st-bar"><i className="ok" style={{ width: `${percent}%` }} /><i className="warn" style={{ width: `${reviewPercent}%` }} /></div>
          <span className={`st-review${ws.stats.review === 0 ? " is-zero" : ""}`} title="待确认页仍可导出，只是建议先人工检查">
            <b>{ws.stats.review}</b> 待确认
            {ws.stats.review > 0
              ? ws.stats.reviewExportable === ws.stats.review
                ? "（均含在上方可导出）"
                : ws.stats.reviewExportable > 0
                  ? `（${ws.stats.reviewExportable} 可导出）`
                  : "（暂无成品）"
              : ""}
          </span>
          {ws.stats.blank > 0 ? (
            <span className="st-blank" title="识别为空白页；打印/导出时默认跳过，可逐页点「仍按内容处理」">
              <b>{ws.stats.blank}</b> 空白
            </span>
          ) : null}
          {ws.stats.suspect > 0 ? (
            <span className="st-blank" title="疑似空白：墨量略高于空白线，已按内容处理，建议人工确认">
              <b>{ws.stats.suspect}</b> 疑似
            </span>
          ) : null}
          {ws.stats.failed > 0 ? <span className="st-review"><b>{ws.stats.failed}</b> 失败</span> : null}
        </>
      }
      center={
        <>
          <Icon name="i-lock" />
          <span>本机处理</span>
          <i className="sep" />
          <span>不上传</span>
        </>
      }
      right={<span>{ws.isBusy ? `处理中 ${ws.queuedTasks}` : kernelOnline === false ? "内核未连接" : "就绪"}</span>}
    />
  )

  return (
    <Shell
      eyebrow="本批文件 · 图片矫正"
      title={selected ? `第 ${selectedIndex + 1} 页 · ${selected.filename}` : "图片矫正"}
      idle={ws.pages.length === 0}
      canvasFocus={canvasFocus}
      badge={
        selected ? (
          <span className={`pill ${selectedStatus?.tone === "warn" ? "coral" : "soft"}`}>
            {selectedStatus?.label}
          </span>
        ) : null
      }
      status={status}
    >
      {/* 离线不是「右下角小字变色」：顶部横幅直接说清哪些操作停了，并提供重连。 */}
      {offline ? (
        <div className="ab-kernel-offline" role="alert" aria-live="assertive">
          <Icon name="i-info" />
          <div className="ab-kernel-offline-text">
            <strong>本地处理服务未连接</strong>
            <span>导入、校正、打印/导出已暂停；已校正的结果仍可查看。</span>
          </div>
          <Button variant="secondary" size="sm" onClick={reconnect} disabled={probing}>
            {probing ? "连接中…" : "重新连接"}
          </Button>
        </div>
      ) : null}
      <input
        ref={inputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,.pdf"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) ws.addFiles(e.target.files)
          e.target.value = ""
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,.pdf"
        multiple
        hidden
        {...{ webkitdirectory: "" }}
        onChange={(e) => {
          if (e.target.files?.length) ws.addFiles(e.target.files)
          e.target.value = ""
        }}
      />
      {dragActive ? (
        <div className="ab-drop-overlay" aria-hidden="true">
          <div className="ab-drop-card"><Icon name="i-plus" /><b>松手导入图片</b></div>
        </div>
      ) : null}

      {ws.pages.length === 0 ? (
        <section className="ab-idle-landing">
          <div className="ab-idle-card">
            <span className="ab-idle-icon"><Icon name="i-imagefix" /></span>
            <h2>拖入图片或文件夹</h2>
            <p>默认导入后自动找边；不需要矫正时，关掉「自动矫正」直接用原图。</p>
            <p className="ab-idle-note">PDF 只读首页；多页 PDF 请先拆成图片再导入。</p>
            <div className="ab-idle-actions">
              <button className="btn-confirm" type="button" onClick={pick} disabled={offline}>
                <Icon name="i-plus" /><span>选择照片</span>
              </button>
              <button className="ab-idle-folder" type="button" onClick={pickFolder} disabled={offline}>
                <Icon name="i-files" /><span>选择文件夹</span>
              </button>
            </div>
            <label className="ab-idle-auto" title="关掉后导入即直接使用原图；仍可在页面上手动开始矫正">
              <input type="checkbox" checked={ws.autoCorrect} onChange={(e) => ws.setAutoCorrect(e.target.checked)} />
              <span>导入后自动矫正</span>
            </label>
          </div>
        </section>
      ) : (
      <>
      <FilePane
        label="本批文件"
        title="图片矫正"
        count={`${ws.pages.length} 页`}
        className={`imagefix-file-pane${view === "grid" ? " is-grid-view" : ""}`}
        progress={detectingActive > 0 ? <BatchProgress label={detectingLabel} done={detectingDone} total={ws.pages.length} /> : undefined}
        toolbar={<div className="file-tools">
          <div className="seg filters" role="group" aria-label="筛选页面">
            <button type="button" className={filter === "all" ? "is-on" : ""} onClick={() => setFilter("all")}>全部 <b>{ws.pages.length}</b></button>
            <button type="button" className={filter === "review" ? "is-on" : ""} onClick={() => setFilter("review")}>待确认 <b className="warn">{ws.stats.review}</b></button>
            {ws.stats.suspect > 0 ? (
              <button type="button" className={filter === "suspect" ? "is-on" : ""} onClick={() => setFilter("suspect")} title="墨量略高于空白线，已按内容处理，建议人工确认">疑似 <b className="warn">{ws.stats.suspect}</b></button>
            ) : null}
          </div>
          <div className="view-toggle" role="group" aria-label="文件显示方式">
            <button type="button" className={`view-btn${view === "list" ? " is-on" : ""}`} aria-pressed={view === "list"} aria-label="列表视图" title="列表视图" onClick={() => setView("list")}><Icon name="i-list" /></button>
            <button type="button" className={`view-btn${view === "grid" ? " is-on" : ""}`} aria-pressed={view === "grid"} aria-label="缩略图视图" title="缩略图视图" onClick={() => setView("grid")}><Icon name="i-grid" /></button>
          </div>
        </div>
}
        footer={<>
<button className="import" type="button" onClick={pick} disabled={offline}>
          <Icon name="i-plus" />
          <span>导入照片</span>
        </button>
        <div className="ab-id-batch-actions">
          {selectMode ? (
            <>
              <Button variant="ghost" size="sm" onClick={togglePickAll} disabled={filtered.length === 0}>
                {allPicked ? "取消全选" : `全选 ${filtered.length}`}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className={deleteArmed ? "is-armed" : ""}
                onClick={deletePicked}
                disabled={picked.size === 0}
              >
                {deleteArmed ? `确定删除 ${picked.size} 页` : `删除选中 ${picked.size}`}
              </Button>
              <Button variant="ghost" size="sm" onClick={exitSelect}>退出选择</Button>
            </>
          ) : (
            <>
              <Button variant="ghost" size="sm" onClick={() => setSelectMode(true)} disabled={ws.pages.length === 0}>批量选择</Button>
              <Button
                variant="ghost"
                size="sm"
                className={removeArmed ? "is-armed" : ""}
                onClick={removeCurrent}
                disabled={!selected}
              >
                {removeArmed ? "确定移除？" : "移除当前"}
              </Button>
              <Button variant="ghost" size="sm" className={clearArmed ? "is-armed" : ""} onClick={clearBatch}>{clearArmed ? "确定清空？" : "清空本批"}</Button>
            </>
          )}
        </div>
        {ws.importNotes.length > 0 ? (
          <div className="import-notes" role="status">
            {ws.importNotes.slice(0, 2).map((note) => <p key={note}>{note}</p>)}
          </div>
        ) : null}
      
        </>}
      >

        

        


        <div className="filelist">
          {filtered.length === 0 ? (
            <div className="file-empty">
              <Icon name="i-files" />
              <span>{ws.pages.length === 0 ? "还没有照片" : filter === "suspect" ? "没有疑似的页面" : filter === "review" ? "没有待确认的页面" : "没有页面"}</span>
              <button type="button" className="text-btn" onClick={pick} disabled={offline}>导入照片</button>
            </div>
          ) : (
            filtered.map((page) => {
              const index = ws.pages.findIndex((p) => p.uid === page.uid)
              const status = pageStatus(page)
              return (
                <FileRow
                  key={page.uid}
                  selected={page.uid === ws.selectedUid}
                  selectedMark={selectMode && picked.has(page.uid)}
                  ariaPressed={selectMode ? picked.has(page.uid) : undefined}
                  tone={status.tone}
                  title={selectMode ? `${page.filename} · 点击勾选` : page.error ? `${page.filename} · 这一页没能读出来` : humanizeReasonDetail(page.reasonDetail) ?? (page.needsReview ? "这一页需要人工确认四个角" : page.filename)}
                  onSelect={() => {
                    if (didDragRef.current) return
                    if (selectMode) togglePick(page.uid)
                    else ws.setSelectedUid(page.uid)
                  }}
                  extra={selectMode ? (
                    <span className={`file-pick${picked.has(page.uid) ? " is-on" : ""}`} aria-hidden="true">
                      <Icon name="i-check" />
                    </span>
                  ) : page.orientation?.suggestion === 180 ? (
                    <span className="file-tag is-blur" title={`OCR 建议翻正 180°（置信度 ${Math.round((page.orientation.confidence ?? 0) * 100)}%）`}>
                      建议翻正
                    </span>
                  ) : undefined}
                  thumbnail={<Thumb page={page} index={index} />}
                  name={page.filename}
                  meta={<>{page.imageSize ? `${page.imageSize.width} × ${page.imageSize.height}` : page.status === "failed" ? "未读取" : "读取中"} · {humanBytes(page.bytes)}</>}
                  statusLabel={status.label}
                  onRemove={() => ws.removePage(page.uid)}
                  removeLabel={`移除 ${page.filename}`}
                  onContextMenu={(e) => openPageMenu(e, page)}
                  className={dropUid === page.uid ? "is-drop" : ""}
                  dragProps={{
                    draggable: !selectMode,
                    onDragStart: (e) => {
                      didDragRef.current = true
                      dragIndexRef.current = index
                      e.dataTransfer.effectAllowed = "move"
                      e.dataTransfer.setData("text/plain", page.uid)
                    },
                    onDragEnd: () => {
                      dragIndexRef.current = null
                      setDropUid(null)
                      window.setTimeout(() => { didDragRef.current = false }, 0)
                    },
                    onDragOver: (e) => {
                      if (dragIndexRef.current === null || dragIndexRef.current === index) return
                      e.preventDefault()
                      e.dataTransfer.dropEffect = "move"
                      setDropUid(page.uid)
                    },
                    onDrop: (e) => {
                      e.preventDefault()
                      const from = dragIndexRef.current
                      const target = ws.pages.findIndex((p) => p.uid === page.uid)
                      if (from !== null && target >= 0) {
                        const rect = e.currentTarget.getBoundingClientRect()
                        const after = e.clientY > rect.top + rect.height / 2
                        let to = target + (after ? 1 : 0)
                        if (from < to) to -= 1
                        moveTo(to)
                      }
                      setDropUid(null)
                    },
                  }}
                />
              )
            })
          )}
        </div>

        {view === "grid" ? (
          <div className="file-grid" aria-label="文件缩略图">
            {filtered.map((page) => {
              const index = ws.pages.findIndex((p) => p.uid === page.uid)
              const status = pageStatus(page)
              return (
                <button
                  key={page.uid}
                  type="button"
                  className={`grid-card${selectMode
                    ? picked.has(page.uid) ? " is-on is-picked" : ""
                    : page.uid === ws.selectedUid ? " is-on" : ""}`}
                  aria-pressed={selectMode ? picked.has(page.uid) : page.uid === ws.selectedUid}
                  onClick={() => {
                    if (selectMode) togglePick(page.uid)
                    else ws.setSelectedUid(page.uid)
                  }}
                  onContextMenu={(e) => openPageMenu(e, page)}
                >
                  {selectMode ? (
                    <span className={`grid-pick${picked.has(page.uid) ? " is-on" : ""}`} aria-hidden="true"><Icon name="i-check" /></span>
                  ) : null}
                  <Thumb page={page} index={index} />
                  <span className="grid-name">{page.filename}</span>
                  <span className="grid-meta">{humanBytes(page.bytes)}</span>
                  <span className={`grid-status ${status.tone}`}><i key={status.label} className="dot" />{status.label}</span>
                </button>
              )
            })}
          </div>
        ) : null}

        
      </FilePane>

      <section className={`preview-pane ab-scan-preview${drawerOpen ? " file-open" : ""}`}>
        <div className="ab-scan-topline">
          <button className="file-toggle" type="button" aria-label="打开文件仓" aria-expanded={drawerOpen} title="本批文件" onClick={() => setDrawerOpen((v) => !v)}>
            <Icon name="i-files" />
            <span className="file-toggle-label">本批</span>
            <span className="file-badge">{ws.pages.length}</span>
          </button>
          <span className="ab-scan-topstate">{selected ? `第 ${String(selectedIndex + 1).padStart(2, "0")} 页 · ${selectedStatus?.label ?? ""}` : "未选择页面"}</span>
        </div>
        <div className="ab-tidy-stats" aria-label="整理计数">
          <div className="ab-tidy-inline">
          <span className="ab-tidy-total">共 <b>{ws.pages.length}</b> 页</span>
          {blankCount > 0 ? <span><b>{blankCount}</b> 空白</span> : null}
          {suspectCount > 0 ? <span title="墨量略高于空白线，已按内容处理"><b>{suspectCount}</b> 疑似</span> : null}
          {flippedCount > 0 ? <span><b>{flippedCount}</b> 翻正</span> : null}
          {originalCount > 0 ? <span title="不裁切、不增强，直接用原始图片输出"><b>{originalCount}</b> 原图</span> : null}
          <label className="ab-tidy-auto" title="导入后自动找边校正；关闭时直接保留原图">
            <input type="checkbox" checked={ws.autoCorrect} onChange={(e) => ws.setAutoCorrect(e.target.checked)} />
            <span>自动找边</span>
          </label>
          {originalTargets.length > 0 ? (
            <button
              type="button"
              className={originalArmed ? "is-armed" : ""}
              onClick={applyOriginalAll}
              disabled={offline || ws.isBusy}
              title="放弃这些页的矫正结果，直接以原始图片输出"
            >
              {originalArmed ? `确认全部原图？` : `全部原图`}
            </button>
          ) : null}
          {originalCount > 0 ? (
            <button
              type="button"
              onClick={startCorrectAll}
              disabled={offline || ws.isBusy}
              title="把当前使用原图的页重新找边并校正；结果可再切回原图"
            >
              全部开始矫正 {originalCount} 页
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void runOrientationCheck()}
            disabled={offline || orientationBusy}
            title="比较 0° 与 180° 方向，仅给出翻正建议"
          >
            {orientationBusy ? `检测中 ${orientationProgress?.done ?? 0}/${orientationProgress?.total ?? 0}` : "方向检测"}
          </button>
          {orientationBusy ? (
            <button type="button" onClick={stopOrientationCheck} disabled={orientationStopping} title="停止后，当前这一页仍会算完；已检查的建议保留">
              {orientationStopping ? "停止中…" : "停止"}
            </button>
          ) : null}
          {orientationSuggested.length > 0 ? (
            <button
              type="button"
              className={flipArmed ? "is-armed" : ""}
              onClick={applyOrientationFlips}
              disabled={offline || ws.isBusy}
              title="按建议把这些页翻正 180°"
            >
              {flipArmed ? `确认翻正 ${orientationSuggested.length} 页？` : `按建议翻正 ${orientationSuggested.length} 页`}
            </button>
          ) : null}
          {orientationSuggested.length > 0 ? <span>方向建议 {orientationSuggested.length}</span> : null}
          {selected && !selected.blank?.blank ? (
            <div className="ab-editor-mode is-inline" role="group" aria-label="编辑模式">
              <button type="button" className={editorMode === "correct" ? "is-on" : ""} onClick={() => setEditorMode("correct")}>校正</button>
              <button
                type="button"
                className={editorMode === "erase" ? "is-on" : ""}
                onClick={() => setEditorMode("erase")}
                disabled={!selected.rectified}
                title={selected.rectified ? "在成品上涂掉手写" : "先校正出成品再擦除"}
              >擦除手写</button>
            </div>
          ) : null}
          {ws.pages.length >= 2 ? (
            <>
              <label className="ab-tidy-mode">
                <span>页序</span>
                <select
                  value={scanMode}
                  aria-label="扫描页序模式"
                  title="单面 / 双面交错 / 两遍扫描"
                  onChange={(e) => changeScanMode(e.target.value as ScanMode)}
                >
                  <option value="single">单面</option>
                  <option value="interleaved">双面交错</option>
                  <option value="two-pass-reversed">两遍·背面倒序</option>
                  <option value="two-pass-same">两遍·背面正序</option>
                </select>
              </label>
              {twoPassMode && !twoPassApplied ? (
                <button
                  type="button"
                  className="ab-tidy-reorder"
                  title="把两遍扫描的正反面重排成阅读顺序"
                  onClick={applyTwoPassOrder}
                >
                  按两遍重排
                </button>
              ) : null}
              {twoPassApplied && orderUndo ? (
                <button type="button" onClick={undoTwoPassOrder}>撤销重排</button>
              ) : null}
            </>
          ) : null}
          </div>
          {orientationError ? <span className="ab-tidy-warn" role="status">{orientationError}</span> : null}
          {ws.pages.length >= 2 && sheetCounts ? (
            <span className="ab-tidy-sheets" title="按页序配对：背面空白算单面纸">
              {sheetCounts.sheets} 张 · 单面 {sheetCounts.simplex} · 双面 {sheetCounts.duplex}
            </span>
          ) : null}
          {ws.pages.length >= 2 && twoPassMode && !twoPassApplied && orderedPages.length > 0 ? (
            <details className="ab-tidy-map">
              <summary>纸页对照 · {Math.ceil(orderedPages.length / 2)} 张</summary>
              <div className="ab-tidy-map-list">
                {Array.from({ length: Math.ceil(orderedPages.length / 2) }, (_, i) => {
                  const front = orderedPages[i * 2]
                  const back = orderedPages[i * 2 + 1]
                  return (
                    <div key={i} className="ab-tidy-map-row">
                      <b>第 {i + 1} 张</b>
                      <span title={front?.filename}>{front?.filename ?? "—"}</span>
                      <em title={back?.filename}>{back ? `↔ ${back.filename}` : "单面"}</em>
                    </div>
                  )
                })}
              </div>
            </details>
          ) : null}
        </div>
        <aside className="file-drawer" aria-label="本批文件">
          <div className="drawer-head">
            <div><span>本批文件</span><b>{ws.pages.length} 页</b></div>
            <button className="drawer-close" type="button" aria-label="关闭文件仓" onClick={() => setDrawerOpen(false)}><Icon name="i-close" /></button>
          </div>
          <div className="drawer-sum">
            <span>{ws.stats.done} 就绪</span>
            <span>{ws.stats.review} 待确认</span>
            {ws.stats.blank > 0 ? <span>{ws.stats.blank} 空白</span> : null}
            {ws.stats.suspect > 0 ? <span>{ws.stats.suspect} 疑似</span> : null}
          </div>
          {detectingActive > 0 ? <BatchProgress label={detectingLabel} done={detectingDone} total={ws.pages.length} /> : null}
          <div className="drawer-list">
            {ws.pages.map((page, index) => {
              const status = pageStatus(page)
              return (
                <DrawerRow
                  key={page.uid}
                  selected={page.uid === ws.selectedUid}
                  title={`${page.filename} · ${status.label}`}
                  onSelect={() => ws.setSelectedUid(page.uid)}
                  index={index}
                  thumbnail={<span className="dthumb">{resultPreviewOf(page) || page.localUrl ? <img src={resultPreviewOf(page) || page.localUrl} alt="" /> : null}</span>}
                  name={page.filename}
                  statusLabel={status.label}
                  tone={status.tone}
                  onRemove={() => ws.removePage(page.uid)}
                  removeLabel={`移除 ${page.filename}`}
                  onContextMenu={(e) => openPageMenu(e, page)}
                />
              )
            })}
          </div>
          <button className="drawer-import" type="button" onClick={pick} disabled={offline}><Icon name="i-plus" /><span>导入照片</span></button>
        </aside>
        <div className="ab-scan-editor">
          {selected ? (
            selected.blank?.blank ? (
              <div className="stage-empty ab-blank-stage">
                <Icon name="i-files" />
                <b>这一页识别为空白页</b>
                <span>打印 / 导出时默认跳过。如果是误判，可以按普通页重新处理。</span>
                <div className="ab-blank-actions">
                  <Button variant="secondary" size="sm" onClick={() => ws.forceProcessPage(selected.uid)} disabled={offline || ws.isBusy}>
                    仍按内容处理
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => ws.rotatePage(selected.uid)} disabled={offline || ws.isBusy}>
                    翻正 180°
                  </Button>
                </div>
              </div>
            ) : (
            <>
              {editorMode === "erase" && selected.rectified ? (
                <EraseEditor
                  page={selected}
                  busy={selected.status === "rectifying"}
                  onErase={(strokes, opts) => ws.runErase(selected.uid, strokes, { avoidPrintedLines: opts.avoidPrintedLines })}
                  onRestore={(strokes, opts) => ws.runRestore(selected.uid, strokes, { avoidPrintedLines: opts.avoidPrintedLines })}
                  onUndo={() => ws.undoErase(selected.uid)}
                  onBack={() => setEditorMode("correct")}
                  onExport={(which) => {
                    const ez = selected.rectified?.erased
                    const url = which === "after" ? artifactDownloadUrl({ id: ez?.handleId }) : artifactDownloadUrl({ id: ez?.eraseBaseHandle })
                    if (!url) return
                    const a = document.createElement("a")
                    a.href = url
                    a.download = which === "after" ? `${selected.filename}-擦除后.png` : `${selected.filename}-擦除前.png`
                    document.body.appendChild(a); a.click(); a.remove()
                  }}
                />
              ) : (
                <CornerEditor
                  page={selected}
                  onChange={(quad) => ws.setLiveQuad(selected.uid, quad)}
                  onCommit={(quad) => ws.commitQuad(selected.uid, quad)}
                  onRectify={() => { if (selected.quad) { ws.commitQuad(selected.uid, selected.quad); setResultNonce((n) => n + 1) } }}
                  onConfirmed={() => { ws.confirmPage(selected.uid) }}
                  onApplyCurves={(curves, folds) => {
                    ws.runCurves(selected.uid, curves, folds)
                    setResultNonce((n) => n + 1)
                  }}
                  onDetectCurves={(quad) => ws.detectCurves(selected.uid, quad)}
                  onSnapCurves={(curves, quad, ranges) => ws.snapCurves(selected.uid, curves, quad, ranges)}
                  rectifying={selected.status === "rectifying"}
                  rectifyDisabled={!selected.quad}
                  resultNonce={resultNonce}
                  autoSnapNonce={autoSnapNonce}
                  resetBorderNonce={resetBorderNonce}
                  compare={compareHeld && !!selected.rectified}
                  undoSuspended={ws.canUndoRemove || drawerOpen}
                  onEditApplied={ws.discardRemovalHistory}
                  onCanvasStatus={setCanvasStatus}
                  canvasFocus={canvasFocus}
                  onToggleCanvasFocus={() => setCanvasFocus((v) => !v)}
                />
              )}
            </>
            )
          ) : (
            <div className="stage-empty">
              <Icon name="i-corners" />
              <b>左边选一张照片</b>
              <span>导入后会先自动找边，拖四个角确认后再校正。</span>
              <button type="button" className="btn-secondary" onClick={pick} disabled={offline}>导入照片</button>
            </div>
          )}
        </div>
        {selected?.imageSize ? (
          <div className={`ab-scan-meta${canvasStatus ? " is-status" : ""}`}>
            <span>照片 · {selected.imageSize.width} × {selected.imageSize.height}</span>
            {canvasStatus ? <span className="ab-canvas-status" role="status">{canvasStatus}</span> : null}
          </div>
        ) : null}
      </section>

      <Inspector
        action={<>
          {allReady ? (
            <Button
              variant="primary"
              size="lg"
              full
              icon={<Icon name="i-print" />}
              trailing={<Icon name="i-arrow" className="ic arrow" />}
              onClick={() => navigate("/toolbox/print")}
            >
              进入打印
            </Button>
          ) : selected?.rectified && selected.needsReview ? (
            <Button
              variant="primary"
              size="lg"
              full
              icon={<Icon name="i-check" />}
              trailing={<Icon name="i-arrow" className="ic arrow" />}
              onClick={confirmAndNext}
            >
              {remainingReview > 0 ? `确认本页 · 下一张` : "确认本页"}
            </Button>
          ) : (!selected || selected.rectified) && remainingReview > 0 ? (
            <Button variant="secondary" size="sm" full onClick={goNextReview}>
              下一张待确认 · 剩 {remainingReview} 页
            </Button>
          ) : null}
          {!allReady ? (
            <Link
              className={`ab-btn ab-btn--secondary ab-btn--sm is-full${offline ? " is-disabled" : ""}`}
              to={offline ? "#" : "/toolbox/print"}
              title={offline ? "本地处理服务未连接，暂时不能打印/导出" : "进入打印/导出页"}
              aria-disabled={offline || undefined}
              onClick={(e) => { if (offline) e.preventDefault() }}
            >
              <Icon name="i-print" />
              <span className="ab-btn-label">打印 / 导出…</span>
            </Link>
          ) : null}
          <p className="action-note">
            {nonDocument && !selected?.rectified
              ? "这张像照片不像文档：建议保留原图；仍要校正可在「校正」里手动执行"
              : ws.stats.failed > 0
                ? `${ws.stats.failed} 页校正失败，打印/导出前需先补齐`
                : ws.stats.review > 0
                  ? selected && !selected.rectified
                    ? "当前页还没有成品，先在画布点「确认校正」"
                    : selected?.needsReview
                      ? remainingReview > 0
                        ? `确认本页后切到下一张，还有 ${remainingReview} 页待确认`
                        : "这是最后一页待确认"
                      : `还有 ${ws.stats.review} 页待确认，可从左侧逐页核对`
                  : ws.outputPlan.skipped.length > 0
                    ? `${ws.outputPlan.skipped.length} 页将跳过，打印/导出前会确认`
                    : "可以进入打印 / 导出"}
          </p>
        </>}
      >
        <header className="insp-head ab-insp-head">
          <div className="insp-kicker">
            <span>{selected ? `第 ${String(selectedIndex + 1).padStart(2, "0")} 页` : "未选择页面"}</span>
            {selectedStatus ? <span className={`pill ${selectedStatus.tone === "warn" ? "coral" : "soft"}`}>{selectedStatus.label}</span> : null}
          </div>
        </header>

        {/*
          这一页的人话说明（内核回退、擦除作废、需重算……）此前在工作区里写了 48 处，
          却没有任何地方读它 —— 用户只看得到结果，看不到"为什么不是我要的结果"。
        */}
        {selected?.notice ? (
          <p className="ab-page-note" role="status">{selected.notice}</p>
        ) : null}

        {selected?.orientation?.suggestion === 180 ? (
          <div className="ab-blank-note is-orient">
            <b>建议翻正 180°</b>
            <p>OCR 判断倒置更合理（置信度 {Math.round((selected.orientation.confidence ?? 0) * 100)}%）；应用后请人工确认。</p>
            <div className="ab-blank-note-actions">
              <Button variant="secondary" size="sm" onClick={() => ws.rotatePage(selected.uid)} disabled={offline || ws.isBusy}>
                翻正 180°
              </Button>
            </div>
          </div>
        ) : null}

        {selected?.blank?.category === "suspect" && !selected.blank.blank ? (
          <div className="ab-blank-note is-suspect">
            <b>疑似空白</b>
            <p>墨量略高于空白线，已按内容处理；请人工确认这一页是否确实需要。</p>
          </div>
        ) : null}

        {selected?.blank?.blank ? (
          <div className="ab-blank-note">
            <b>已识别为空白页</b>
            <p>
              墨量覆盖率 {(selected.blank.coverage * 100).toFixed(2)}% · 置信度 {Math.round(selected.blank.confidence * 100)}%。
              打印 / 导出时默认跳过；如需保留，用画布里的「仍按内容处理」。
            </p>
          </div>
        ) : null}

        {selected ? (
          <>
            <Fold id="correct" title="校正" icon="i-corners" hint="拖动边框角点；撤销 ⌘Z / Ctrl+Z，重做 ⇧⌘Z / Ctrl+Y" open={folds.correct} onToggle={() => toggleFold("correct")}>
              {selected.status === "failed" ? (
                <>
                  <p className="ab-scan-help">
                    这一页没能读出来：{selected.error ? humanizeKernelFailure(selected.error) : "没有拿到具体原因"}。
                  </p>
                  {selected.error?.message ? (
                    <details className="ab-tech-detail">
                      <summary>技术详情</summary>
                      <code>{selected.error.message}</code>
                    </details>
                  ) : null}
                </>
              ) : (
                <p className="ab-scan-help">
                  {nonDocument
                    ? "这张没有正文和纸边证据：可直接保留原图，不裁切。"
                    : selected.needsReview ? "拖动四角贴合纸边。" : "角点可用，可继续微调。"}
                </p>
              )}
              {selected.needsReview && selected.reasonDetail && !nonDocument ? (
                <p className="action-note" role="status">{humanizeReasonDetail(selected.reasonDetail)}</p>
              ) : null}
              {modelNote.includes("未加载") ? (
                <p className="action-note" role="note">{modelNote}</p>
              ) : null}
              <div className="ab-insp-actions is-2 is-compact">
                {selected.rectified ? (
                  <InspectorAction
                    icon="i-rescan"
                    label="重新校正"
                    detail={selected.status === "rectifying" ? "校正中…" : "当前四角"}
                    title="按当前四角重新校正这一页"
                    disabled={offline || !selected.quad || selected.status === "rectifying"}
                    onClick={() => { if (selected.quad) { ws.commitQuad(selected.uid, selected.quad); setResultNonce((n) => n + 1) } }}
                  />
                ) : null}
                {!selected.rectified?.raw ? (
                  <InspectorAction
                    icon="i-image"
                    label="保留原图"
                    detail={selected.rectified ? "改回原图" : "不裁切"}
                    title="不裁切、不增强，直接用原始图片输出"
                    disabled={offline || !selected.imageSize || selected.status === "rectifying"}
                    onClick={() => { ws.keepOriginal(selected.uid); setResultNonce((n) => n + 1) }}
                  />
                ) : null}
                <InspectorAction
                  icon="i-magnet"
                  label="自动贴边"
                  detail="贴曲面"
                  title="自动贴合四边曲面与折角"
                  disabled={offline || !selected.quad || selected.status === "rectifying"}
                  onClick={() => { setEditorMode("correct"); setAutoSnapNonce((n) => n + 1) }}
                />
                <InspectorAction
                  icon="i-corners"
                  label={selected.status === "failed" ? "重试这一页" : "重新找边"}
                  detail={offline ? "服务离线" : selected.status === "failed" ? "失败重试" : "检测纸边"}
                  title={selected.status === "failed" ? "先重试这一页；如果还不行，换一张照片或重新拍" : "重新检测纸边"}
                  disabled={offline}
                  onClick={() => ws.retryPage(selected.uid)}
                />
                <InspectorAction
                  icon="i-rotate"
                  label="重置边框"
                  detail="初始角点"
                  disabled={!selected.quad}
                  onClick={() => { ws.resetQuad(selected.uid); setResetBorderNonce((n) => n + 1) }}
                />
                {!selected.blank?.blank && selected.orientation?.suggestion !== 180 ? (
                  <InspectorAction
                    icon="i-flip"
                    label="翻正"
                    detail={selected.flipped ? "再转一次" : "颠倒页用"}
                    title="原图上下颠倒时用；会以同一页重跑找边和校正"
                    disabled={offline || selected.status === "rectifying" || ws.isBusy}
                    onClick={() => ws.rotatePage(selected.uid)}
                  />
                ) : null}
                {ws.stats.pending > 0 ? (
                  <InspectorAction
                    icon="i-plus"
                    label="补齐"
                    detail={`${ws.stats.pending} 页`}
                    title={`补齐 ${ws.stats.pending} 页未校正页：按当前角校正`}
                    disabled={ws.isBusy || offline}
                    onClick={ws.rectifyPending}
                  />
                ) : null}
              </div>
            </Fold>

            <Fold id="dewarp" title="拉直" icon="i-flat" summary={selected.rectified?.raw ? "原图不拉直" : DEWARP_LABEL[ws.dewarpMode]} open={folds.dewarp} onToggle={() => toggleFold("dewarp")}>
              {selected.rectified?.raw ? (
                <p className="action-note">保留原图的页不参与拉直；要拉直请先在「校正」里按四角校正。</p>
              ) : (
                <>
                  <div className="ab-enhance-grid ab-enhance-grid--glyph ab-enhance-grid--triple" role="group" aria-label="拉直方式">
                    {DEWARP_CHOICES.map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        className={`ab-enhance-tile${ws.dewarpMode === mode ? " is-on" : ""}`}
                        aria-pressed={ws.dewarpMode === mode}
                        title={DEWARP_HINT[mode]}
                        disabled={offline || ws.isBusy}
                        onClick={() => {
                          ws.setDewarpMode(mode)
                          if (selected.rectified && !selected.rectified.raw) {
                            ws.runDewarp(selected.uid, mode)
                          }
                        }}
                      >
                        <DewarpGlyph mode={mode} />
                        <span>{DEWARP_LABEL[mode]}</span>
                      </button>
                    ))}
                  </div>
                  {ws.dewarpMode !== "text" ? (
                    <div className="ab-dewarp-model">
                      <label className="ab-upscale-model" htmlFor="ab-dewarp-model-select">
                        <span>展平模型</span>
                        <select
                          id="ab-dewarp-model-select"
                          value={ws.dewarpModelId}
                          disabled={offline || ws.isBusy}
                          onChange={(e) => {
                            const modelId = e.target.value
                            ws.setDewarpModelId(modelId)
                            if (!selected.rectified) return
                            const manual = selected.rectified.dewarped
                            if (manual?.method === "manual" && manual.curves) {
                              ws.runCurves(selected.uid, manual.curves, manual.folds)
                            } else {
                              ws.runDewarp(selected.uid)
                            }
                          }}
                        >
                          <option value="default">默认展平模型</option>
                          {ws.dewarpModels.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
                        </select>
                      </label>
                      <Button variant="secondary" size="sm" full onClick={() => window.dispatchEvent(new Event("ant:open-models"))}>
                        安装或管理模型
                      </Button>
                    </div>
                  ) : null}
                  <div className="ab-insp-actions is-2">
                    <InspectorAction
                      icon="i-flat"
                      label="重跑拉直"
                      detail={selected.rectified?.dewarped?.applied ? "已生效" : selected.rectified?.dewarped ? "未生效" : "未跑过"}
                      title={`重跑当前页拉直：${dewarpStatus}`}
                      disabled={!selected.rectified || ws.isBusy || offline}
                      onClick={() => ws.runDewarp(selected.uid)}
                    />
                    <InspectorAction
                      icon="i-sheet"
                      label="双页拆页"
                      detail="中缝"
                      title="书籍双页拆页：中缝拆分并各自展平"
                      disabled={ws.isBusy || offline}
                      onClick={() => void ws.runSplitSpread(selected.uid)}
                    />
                  </div>
                  <div className="flat-row ab-insp-prop-row">
                    <Icon name="i-info" className="ic ab-insp-row-ic" />
                    <span>正文倾斜</span>
                    <b title={selected.rectified?.skewReason ?? undefined}>{selected.rectified?.skewApplied
                      ? `${(selected.rectified.skewDeg ?? 0).toFixed(2)}° 已转正`
                      : selected.rectified?.skewReason ? "倾斜未转正" : "自动判断"}</b>
                  </div>
                  {describeDewarp(kernelReport).state === "not_available" ? (
                    <p className="action-note" role="note">本版本不含此功能。</p>
                  ) : null}
                </>
              )}
            </Fold>

            <Fold id="enhance" title="增强" icon="i-image" summary={enhanceSummary} open={folds.enhance} onToggle={() => toggleFold("enhance")}>
              <>
                  <div className="ab-enhance-grid ab-enhance-grid--glyph" role="group" aria-label="增强方式">
                    {ENHANCE_CHOICES.map((mode) => {
                      // 「不增强」不调内核，离线时仍允许切回原图。
                      const locked = offline && mode !== "photo"
                      return (
                        <button
                          key={mode}
                          type="button"
                          className={`ab-enhance-tile${ws.enhanceMode === mode ? " is-on" : ""}`}
                          aria-pressed={ws.enhanceMode === mode}
                          title={locked ? `${ENHANCE_HINT[mode]}（内核未连接）` : ENHANCE_HINT[mode]}
                          disabled={locked}
                          onClick={() => ws.setEnhanceMode(mode)}
                        >
                          <EnhanceGlyph mode={mode} />
                          <span>{ENHANCE_LABEL[mode]}</span>
                        </button>
                      )
                    })}
                  </div>
                  {selected.rectified && ws.enhanceMode !== "photo" && ((selected.rectified.raw && !selected.rectified.enhanced) || Boolean(selected.error)) ? (
                    <div className="ab-enhance-apply">
                      <Button variant="secondary" size="sm" full onClick={() => ws.applyEnhanceToPage(selected.uid)} disabled={offline || ws.isBusy}>
                        应用增强到当前页
                      </Button>
                    </div>
                  ) : null}
                  {paramSpecs.length > 0 ? (
                    <div className="ab-param-panel">
                      <label className="ab-idle-auto" style={{ marginBottom: 6 }} title="用 DocShadow-ONNX 的低频增益场擦强硬阴影：本机装了这份权重才生效，没装时自动按常规去阴影走，不报错">
                        <input
                          type="checkbox"
                          checked={ws.deshadowAi}
                          disabled={offline || ws.isBusy}
                          onChange={(e) => ws.setDeshadowAi(e.target.checked)}
                        />
                        <span>AI 强去阴影（DocShadow）</span>
                      </label>
                      {deshadowChip ? (
                        <em className={`ab-param-state is-${deshadowChip.tone}`} role="status" title={deshadowChip.title}>
                          {deshadowChip.label}
                        </em>
                      ) : null}
                      <label className="ab-idle-auto" style={{ marginBottom: 6 }} title="翻拍电脑/手机屏幕时抑制彩纹振荡并保留文字锐度">
                        <input
                          type="checkbox"
                          checked={ws.demoire}
                          disabled={offline || ws.isBusy}
                          onChange={(e) => ws.setDemoire(e.target.checked)}
                        />
                        <span>去屏幕摩尔纹</span>
                      </label>
                      {paramSpecs.map((spec) => {
                        const value = Math.round(ws.enhanceParams[spec.key])
                        const isDefault = value === enhanceDefaults[spec.key]
                        return (
                          <div className="ab-param" key={spec.key}>
                            <div className="ab-param-head">
                              <span title={spec.hint}>{spec.label}</span>
                              <b className={isDefault ? "is-default" : ""} title={`默认 ${enhanceDefaults[spec.key]}`}>{isDefault ? "默认" : value}</b>
                            </div>
                            <input
                              type="range"
                              min={0}
                              max={100}
                              step={1}
                              value={ws.enhanceParams[spec.key]}
                              aria-label={spec.label}
                              disabled={offline}
                              onChange={(e) => ws.setEnhanceParams({ ...ws.enhanceParams, [spec.key]: Number(e.target.value) })}
                            />
                          </div>
                        )
                      })}
                      <div className="ab-param-actions">
                        <Button variant="ghost" size="sm" disabled={offline || !paramsCustomized} onClick={ws.resetEnhanceParams}>重置</Button>
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={offline || ws.isBusy || enhanceStale === 0}
                          title={enhanceStale === 0 ? "所有页已是当前参数" : `还有 ${enhanceStale} 页是旧参数`}
                          onClick={ws.applyEnhanceParamsToBatch}
                        >
                          应用到整批（{enhanceStale}）
                        </Button>
                      </div>
                      <p className="action-note">
                        {offline
                          ? "内核未连接，参数调整暂不可用。"
                          : enhanceStale > 0
                            ? `拖动即时预览当前页，还有 ${enhanceStale} 页是旧参数。`
                            : paramsCustomized
                              ? "所有页参数已一致。"
                              : null}
                      </p>
                    </div>
                  ) : (
                    <p className="action-note">不增强：保持当前底图（原图或校正图），不做增强。</p>
                  )}
              </>
            </Fold>

            <Fold id="erase" title="去手写" icon="i-eraser" summary={selected.rectified?.erased?.applied ? "已处理" : "未处理"} open={folds.erase} onToggle={() => toggleFold("erase")}>
              {!selected.rectified ? (
                <p className="action-note">先完成找边或校正，再进行去手写。</p>
              ) : (
                <>
                  <div className="ab-insp-actions is-2">
                    <InspectorAction
                      icon="i-eraser"
                      label="AI 去手写"
                      detail="需模型"
                      title="AI 一键去手写，需要安装手写分割模型"
                      disabled={offline || ws.isBusy}
                      onClick={() => void ws.runAiErase(selected.uid)}
                    />
                    <InspectorAction
                      icon="i-ink"
                      label="去红蓝批注"
                      detail="留黑字"
                      title="去掉红蓝批注，保留下方黑字"
                      disabled={offline || ws.isBusy}
                      onClick={() => void ws.runColorInkErase(selected.uid)}
                    />
                    <InspectorAction
                      icon="i-crop"
                      label="去边缘手指"
                      detail="边角"
                      title="自动检测并去掉边角手指"
                      disabled={offline || ws.isBusy}
                      onClick={() => void ws.runFingerErase(selected.uid)}
                    />
                    <InspectorAction
                      icon="i-pencil"
                      label="手动涂抹"
                      detail={editorMode === "erase" ? "涂抹中" : "画布"}
                      title="在画布上手动涂抹或恢复"
                      disabled={offline || ws.isBusy}
                      onClick={() => setEditorMode("erase")}
                    />
                  </div>
                  {selected.rectified.erased?.applied ? (
                    <InspectorAction
                      icon="i-history"
                      label="恢复擦除前"
                      detail="清空本页擦除"
                      wide
                      quiet
                      disabled={ws.isBusy}
                      onClick={() => {
                        ws.clearErase(selected.uid)
                        if (editorMode === "erase") setEditorMode("correct")
                      }}
                    />
                  ) : null}
                </>
              )}
            </Fold>

            <Fold id="paper" title="排版" icon="i-layout" summary={`${paperSpec(ws.settings).label.split(" ")[0]} · ${ws.settings.marginMm.toFixed(1)} mm`} open={folds.paper} onToggle={() => toggleFold("paper")}>
              <div className="flat-list">
                <button className="flat-row" type="button" onClick={() => {
                  // 这里只做快捷轮换（A4 → A5 → Letter）；完整纸表/自定义在打印预览页的「设置」里
                  const cycle = ["a4", "a5", "letter"] as const
                  const at = cycle.indexOf(ws.settings.paper as typeof cycle[number])
                  ws.setSettings({ ...ws.settings, paper: cycle[(at + 1) % cycle.length] })
                }}>
                  <Icon name="i-sheet" className="ic ab-insp-row-ic" />
                  <span>纸张</span><b>{paperSpec(ws.settings).label}</b><Icon name="i-chev" />
                </button>
                <button className="flat-row" type="button" onClick={() => ws.setSettings({ ...ws.settings, fit: ws.settings.fit === "contain" ? "stretch" : "contain" })}>
                  <Icon name="i-corners" className="ic ab-insp-row-ic" />
                  <span>缩放</span><b>{ws.settings.fit === "contain" ? "保持比例" : "铺满可印区"}</b><Icon name="i-chev" />
                </button>
                <div className="ab-margin-box">
                  <div className="flat-row"><Icon name="i-sliders" className="ic ab-insp-row-ic" /><span>安全边距</span><b>{ws.settings.marginMm.toFixed(1)} mm</b></div>
                  <input
                    className="ab-margin"
                    type="range"
                    min={0}
                    max={10}
                    step={0.5}
                    value={ws.settings.marginMm}
                    aria-label="安全边距"
                    onChange={(e) => ws.setSettings({ ...ws.settings, marginMm: Number(e.target.value) })}
                  />
                </div>
                <div className="flat-row"><Icon name="i-layout" className="ic ab-insp-row-ic" /><span>成品比例</span><b>{selected.rectified?.paper === "a4"
                  ? "A4 拉伸"
                  : selected.rectified?.dewarped?.spatial ? "跟随原图画幅" : "保持纸真实比例"}</b></div>
                {selected.rectified?.dewarped?.folds?.length ? (
                  <div className="flat-row"><Icon name="i-flat" className="ic ab-insp-row-ic" /><span>折痕线</span><b title={selected.rectified.dewarped.foldReason ?? undefined}>
                    {selected.rectified.dewarped.foldsApplied
                      ? `${selected.rectified.dewarped.folds.length} 条已参与`
                      : "未参与"}</b></div>
                ) : null}
                {selected.rectified ? (
                  <div className="flat-row"><Icon name="i-image" className="ic ab-insp-row-ic" /><span>成品像素</span><b title={`${selected.rectified.width}×${selected.rectified.height}${selected.rectified.dpi ? ` · ${selected.rectified.dpi} dpi` : ""}`}>{selected.rectified.width}×{selected.rectified.height}{selected.rectified.dpi ? ` · ${selected.rectified.dpi} dpi` : ""}</b></div>
                ) : null}
              </div>
            </Fold>

            <Fold id="batch" title="本批待确认" icon="i-review" summary={`${reviewPages.length} 页`} open={folds.batch} onToggle={() => toggleFold("batch")}>
              {reviewPages.length > 0 ? (
                <div className="queue">
                  {reviewPages.slice(0, 4).map((page) => {
                    const index = ws.pages.findIndex((p) => p.uid === page.uid)
                    return (
                      <button key={page.uid} type="button" className={`queue-item${page.uid === ws.selectedUid ? " is-on" : ""}`} onClick={() => ws.setSelectedUid(page.uid)}>
                        <span>{String(index + 1).padStart(2, "0")}</span><i className="dot warn" />
                      </button>
                    )
                  })}
                  <span className="queue-more">共 {reviewPages.length} 页</span>
                </div>
              ) : <p className="action-note">本批页面都已确认。</p>}
            </Fold>
          </>
        ) : (
          <div className="ab-scan-empty">
            <Icon name="i-corners" />
            <span>从左边选择一页，或先导入照片。</span>
          </div>
        )}
      </Inspector>
      </>
      )}
      {ws.pendingRemoval ? (
        <div className="ab-undo-toast" role="status" aria-live="polite">
          <span className="ab-undo-toast-text">
            已移除第 {String(ws.pendingRemoval.index + 1).padStart(2, "0")} 页 · {ws.pendingRemoval.filename}
          </span>
          <button type="button" onClick={ws.undoRemove}>
            撤销操作 <kbd>⌘Z / Ctrl+Z</kbd>
          </button>
        </div>
      ) : ws.canUndoRemove ? (
        <div className="ab-undo-toast" role="status" aria-live="polite">
          <span className="ab-undo-toast-text">已移除页可撤销，下次编辑前有效</span>
          <button type="button" onClick={ws.undoRemove}>
            撤销操作 <kbd>⌘Z / Ctrl+Z</kbd>
          </button>
        </div>
      ) : null}
      {contextMenu.menu}
    </Shell>
  )
}
