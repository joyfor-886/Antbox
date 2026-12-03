import { useEffect, useMemo, useRef, useState } from "react"
import { Link } from "react-router-dom"

import { artifactDownloadUrl, humanBytes, MARGIN_MAX_MM, MARGIN_MIN_MM, PAPER_CHOICES, PAPER_MM,
  CUSTOM_PAPER_MIN_MM, CUSTOM_PAPER_MAX_MM, paperSpec, SCALE_MAX, SCALE_MIN, type Paper } from "@/lib/imagefix/contract"
import { marginAfterPaperChange } from "@/lib/layout-presets"
import { DEFAULT_GUIDES, PrintSheetPreview, type PreviewGuides } from "@/ui/PrintSheetPreview"
import { paperMismatch, printerLayout } from "@/lib/print-paper"
import { clampWidth, materializeAuto, newItemId, nextRot, type SheetItem } from "@/lib/imagefix/sheet-layout"
import { bitmapFromUrl, renderSheetBlob, sheetPixelSize } from "@/lib/imagefix/sheet-compose"
import { BitmapPool } from "@/lib/imagefix/bitmap-pool"
import { loadWithOneRebuild } from "@/lib/print/bitmap-retry"
import { displayFailure, kernelClient, probeStagedHandle } from "@/lib/kernel-client"
import { buildPrintDocument, printInBrowser, type PrintDocumentImage } from "@/lib/imagefix/print-document"
import { artifactHandleOf, resultFullUrlOf } from "@/lib/imagefix/use-imagefix-workspace"
import type { ScanPage } from "@/lib/imagefix/use-imagefix-workspace"
import { useImageFixWorkspaceContext } from "@/lib/imagefix/workspace-context"
import { clearRecentBatches } from "@/lib/recent-batches"
import { resetAllWorkspaces } from "@/lib/workspace-reset"
import { clearAllSafely } from "@/lib/print/clear-flow"
import { takeStagedFiles } from "@/lib/pending-import"
import { IMAGEFIX_GROUP_ID } from "@/lib/print-types"
import { usePrintQueue } from "@/lib/print/queue-context"
import { desktopBridge } from "@/lib/desktop"
import type { DesktopPrinter } from "@/lib/desktop"
import { Shell, Statusbar } from "@/ui/Shell"
import { DrawerRow, FilePane, Inspector } from "@/ui/Panes"
import { usePaneResize } from "@/ui/usePaneResize"
import { Icon } from "@/ui/sprite"

type Mode = "print" | "export"

const CAP_EXPORT_SHEETS = "toolbox.imagefix.export_sheets@1.0"
type Duplex = "simplex" | "shortEdge" | "longEdge"
type SubmitMode = "dialog" | "direct"

/** 空白页是正常终态；失败优先于待确认。 */
function statusOf(page: ScanPage): { tone: "ok" | "warn"; label: string } {
  if (page.blank?.blank) return { tone: "ok", label: "空白页" }
  if (page.status === "failed") return { tone: "warn", label: "失败" }
  if (page.rectified?.raw) return { tone: "ok", label: "原图" }
  if (page.blank?.category === "suspect") return { tone: "warn", label: "疑似空白" }
  if (page.needsReview) return { tone: "warn", label: "待确认" }
  if (page.rectified || page.status === "ready") return { tone: "ok", label: "已就绪" }
  return { tone: "warn", label: "待处理" }
}

function PrintThumb({ page, index }: { page: ScanPage; index: number }) {
  return (
    <span className="order-thumb">
      {page.localUrl ? <img src={page.localUrl} alt="" draggable={false} /> : <i />}
      <em className="mono">{String(index + 1).padStart(2, "0")}</em>
    </span>
  )
}

/** 自由版面合成页：打印吃 src，导出直接复用已上传的句柄，避免二次上传。 */
type ComposedPage = PrintDocumentImage & { handleId: string }

export function PrintPage() {
  const ws = useImageFixWorkspaceContext()
  const printQueue = usePrintQueue()
  const [mode, setMode] = useState<Mode>("print")
  const [copies, setCopies] = useState(1)
  const [landscape, setLandscape] = useState(false)
  /** 纸面骨架（静态参考线）开关，记在本机；磁吸参考线不受它影响、拖动时 always on。 */
  const [guides, setGuides] = useState<PreviewGuides>(() => {
    try {
      const raw = window.localStorage.getItem("ant-print-guides-v1")
      return raw ? { ...DEFAULT_GUIDES, ...JSON.parse(raw) } : DEFAULT_GUIDES
    } catch { return DEFAULT_GUIDES }
  })
  const setGuidesAndRemember = (next: PreviewGuides) => {
    setGuides(next)
    try { window.localStorage.setItem("ant-print-guides-v1", JSON.stringify(next)) } catch { /* 隐私模式 */ }
  }
  const [color, setColor] = useState(true)
  const [duplex, setDuplex] = useState<Duplex>("simplex")
  const [range, setRange] = useState<"all" | "current">("all")
  const [submitMode, setSubmitMode] = useState<SubmitMode>("dialog")
  const [printers, setPrinters] = useState<DesktopPrinter[]>([])
  const [defaultPrinter, setDefaultPrinter] = useState("")
  /** 「跟随打印机」默认开：读到驱动报的纸/方向就套用；手动改过纸张/方向就自动落回手动。 */
  const [followPrinter, setFollowPrinter] = useState(true)
  /** 自由排版：按页存元素列表；没有条目 = 自动档（边距/缩放滑杆生效）。 */
  const [layouts, setLayouts] = useState<Record<string, SheetItem[]>>({})
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null)
  const [layoutExport, setLayoutExport] = useState<{ filename: string; bytes: number; url: string } | null>(null)
  /** 画板最大化：学证件照页的画布焦点模式 —— 藏掉页序与设置两栏，画布吃掉全部空间（Esc 退出）。 */
  const [canvasFocus, setCanvasFocus] = useState(false)
  const [guidesOpen, setGuidesOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [printerName, setPrinterName] = useState("")
  const [printBusy, setPrintBusy] = useState(false)
  const [printError, setPrintError] = useState("")
  const [outputError, setOutputError] = useState("")
  const [toast, setToast] = useState("")
  // C-1（2026-10-18 店主改判）：打印/导出入口**始终可用、不弹二次确认、不禁用、不阻断**。
  // 有跳过页时用页内非模态的「再点一次确认」代替 window.confirm —— 既不冻结主线程、
  // 也不把「跳过页」升级成模态阻塞。第一次点只把提示点亮，第二次点真的执行。
  const [skipArmed, setSkipArmed] = useState(false)
  /** 清空本批同样用页内二次点击：第一下起手，3 秒内再点才真删。 */
  const [clearArmed, setClearArmed] = useState(false)
  const clearTimer = useRef<number | null>(null)
  const pendingTaken = useRef(false)
  const toastTimer = useRef<number | null>(null)
  const dragIndex = useRef<number | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  const printApi = useMemo(() => desktopBridge()?.print, [])
  const pages = ws.pages
  const selected = ws.selected ?? pages[0] ?? null
  const selectedIndex = selected ? pages.findIndex((p) => p.uid === selected.uid) : -1
  const review = ws.stats.review
  const failed = ws.stats.failed
  const queueJob = printQueue.jobs.find((job) => job.groupId === IMAGEFIX_GROUP_ID)
  const queueReadyIds = useMemo(
    () => new Set((queueJob?.items ?? []).filter((item) => item.status === "ready").map((item) => item.id)),
    [queueJob],
  )
  const queuePendingIds = useMemo(
    () => new Set((queueJob?.items ?? [])
      .filter((item) => item.status === "needs_review" || item.needsReview)
      .map((item) => item.id)),
    [queueJob],
  )
  const queuePending = queuePendingIds.size
  /** 异步合成/重建期间队列可能被上游再次推成 needs_review；派发前必须读最新值。 */
  const queuePendingRef = useRef(queuePending)
  queuePendingRef.current = queuePending
  const queueLoaded = !!queueJob
  /** 队列是打印页的总数与可印数真源；桥接首帧未推入时退回工作区，避免闪 0。 */
  const total = queueJob?.sourceTotal ?? pages.length
  const ready = queueLoaded ? queueReadyIds.size : ws.outputPlan.ready.length
  const readyPages = queueLoaded
    ? pages.filter((page) => queueReadyIds.has(page.uid))
    : ws.outputPlan.ready
  const skipped = ws.outputPlan.skipped
  const blankSkipped = skipped.filter((row) => row.reason === "空白页").length
  const skippedText = skipped.map((row) => `第 ${row.index} 页（${row.reason}）`).join("、")
  const selectedReady = !!selected && (queueLoaded ? queueReadyIds.has(selected.uid) : !!artifactHandleOf(selected))
  const selectedPreview = selected ? resultFullUrlOf(selected) ?? selected.localUrl : null

  // ── 自由排版 ────────────────────────────────────────────────────────────
  /** 方向换算后的实际纸面（元素坐标一律按这个算，横版就是宽高互换）。 */
  const oriented = useMemo(() => {
    const s0 = paperSpec(ws.settings)
    return landscape ? { w: s0.h, h: s0.w } : { w: s0.w, h: s0.h }
  }, [ws.settings, landscape])

  const imagesByUid = useMemo(() => {
    const map: Record<string, string> = {}
    for (const page of pages) {
      const url = resultFullUrlOf(page) ?? page.localUrl
      if (url) map[page.uid] = url
    }
    return map
  }, [pages])

  const dimsOf = (page: ScanPage): { width: number; height: number } => {
    if (page.rectified?.width && page.rectified.height) {
      return { width: page.rectified.width, height: page.rectified.height }
    }
    return page.imageSize ?? { width: 1000, height: 1414 }
  }

  const freeItems = selected ? layouts[selected.uid] : undefined
  const isFree = !!freeItems
  const selectedItem = freeItems?.find((it) => it.id === selectedItemId) ?? null
  const anyFree = pages.some((page) => layouts[page.uid] !== undefined)

  /** 自动档 → 元素列表（首次进入自由排版或往空纸拖文件时用）。 */
  const autoItemsFor = (page: ScanPage): SheetItem[] => {
    const d = dimsOf(page)
    return materializeAuto({
      pageUid: page.uid, paperW: oriented.w, paperH: oriented.h,
      marginMm: ws.settings.marginMm, scale: ws.settings.scale, srcW: d.width, srcH: d.height,
    })
  }

  const withFree = (page: ScanPage, mutate: (items: SheetItem[]) => SheetItem[]) => {
    setLayouts((prev) => {
      const base = prev[page.uid] ?? autoItemsFor(page)
      return { ...prev, [page.uid]: mutate(base) }
    })
  }

  const enterFree = () => {
    if (!selected) return
    const items = autoItemsFor(selected)
    setLayouts((prev) => ({ ...prev, [selected.uid]: prev[selected.uid] ?? items }))
    setSelectedItemId(items[0]?.id ?? null)
  }

  const exitFree = () => {
    if (!selected) return
    setLayouts((prev) => {
      const next = { ...prev }
      delete next[selected.uid]
      return next
    })
    setSelectedItemId(null)
  }

  const patchItem = (item: SheetItem) => {
    if (!selected) return
    setLayouts((prev) => ({
      ...prev,
      [selected.uid]: (prev[selected.uid] ?? []).map((it) => (it.id === item.id ? item : it)),
    }))
  }

  const removeItem = (id: string) => {
    if (!selected) return
    setLayouts((prev) => ({
      ...prev,
      [selected.uid]: (prev[selected.uid] ?? []).filter((it) => it.id !== id),
    }))
    setSelectedItemId((cur) => (cur === id ? null : cur))
  }

  const addText = () => {
    if (!selected) return
    const item: SheetItem = {
      id: newItemId("txt"), kind: "text", text: "双击改内容", fontSize: 14,
      x: 20, y: 45, w: 60, rot: 0,
    }
    withFree(selected, (items) => [...items, item])
    setSelectedItemId(item.id)
  }

  const rotateItem = () => {
    if (selectedItem) patchItem({ ...selectedItem, rot: nextRot(selectedItem.rot) })
  }

  const dropPageOnSheet = (pageUid: string, xPct: number, yPct: number) => {
    if (!selected) return
    const item: SheetItem = {
      id: newItemId("img"), kind: "image", pageUid,
      x: Math.max(0, xPct - 22), y: Math.max(0, yPct - 15), w: 45, rot: 0,
    }
    withFree(selected, (items) => [...items, item])
    setSelectedItemId(item.id)
  }

  /**
   * 任一页有自由版面时，整批按 300dpi 画布合成 —— 打印与导出吃的是同一批图。
   * 逐页流式：画一张 → 编码 → 上传内核暂存 → 只留 sha256 句柄；绝不再把
   * 20 页 PNG 拼成巨型 data URL 过 IPC（Phase 1 §3.3）。
   * 返回像素尺寸：打印文档按 300dpi 写死物理尺寸，不能靠浏览器猜。
   */
  const composePages = async (
    list: ScanPage[],
    initialUrls: Map<string, string> = new Map(),
  ): Promise<ComposedPage[]> => {
    const pool = new BitmapPool()
    const urlByUid = new Map(initialUrls)
    const rebuilt = new Set<string>()
    const pageNoOf = (uid: string) => {
      const index = pages.findIndex((page) => page.uid === uid)
      return index >= 0 ? index + 1 : 1
    }

    /**
     * 过期重放：第一次取图抛错（404/解码失败）才重建一次，成功后把新 URL
     * 放进本次合成专用的 urlByUid，不再吃渲染闭包里的旧 imagesByUid。
     */
    const loadBitmap = async (uid: string) => {
      const label = `第 ${pageNoOf(uid)} 页`
      const acquireUrl = async (url: string) => {
        try {
          return await pool.acquire(uid, () => bitmapFromUrl(url, label))
        } catch (err) {
          // acquire 已经加过引用；失败要还回去，不能让池里留一个永不归零的条目。
          pool.release(uid)
          throw err
        }
      }

      return loadWithOneRebuild({
        initialUrl: urlByUid.get(uid) ?? imagesByUid[uid] ?? "",
        load: acquireUrl,
        rebuild: async () => {
          if (rebuilt.has(uid)) return null
          rebuilt.add(uid)
          try {
            const [page] = await ws.rebuildPages([uid])
            const fresh = page ? resultFullUrlOf(page) ?? page.localUrl : null
            if (!fresh) throw new Error("重建没有返回可打印地址")
            return fresh
          } catch (rebuildErr) {
            const reason = rebuildErr instanceof Error ? rebuildErr.message : String(rebuildErr)
            throw new Error(`${label}的成品已过期，重新校正失败：${reason}`)
          }
        },
        onRebuilt: (fresh) => urlByUid.set(uid, fresh),
      })
    }

    const size = sheetPixelSize(oriented.w, oriented.h)
    const out: ComposedPage[] = []
    try {
      for (const page of list) {
        const items = layouts[page.uid] ?? autoItemsFor(page)
        const pageNo = pageNoOf(page.uid)
        const label = `第 ${pageNo} 页`
        const used: string[] = []
        try {
          const blob = await renderSheetBlob({
            paperW: oriented.w,
            paperH: oriented.h,
            items,
            // 每 acquire 一次就记一个引用；整版画完统一 release，池按引用计数 close。
            bitmapFor: async (uid) => {
              const bitmap = await loadBitmap(uid)
              used.push(uid)
              return bitmap
            },
            pageLabel: label,
          })
          const uploaded = await kernelClient.uploadImage(blob, { module: "print" })
          if (!uploaded.ok) throw new Error(`${label}整版图上传失败：${uploaded.error.message}`)
          const src = artifactDownloadUrl({ id: uploaded.data.id })
          if (!src) throw new Error(`${label}整版图没有拿到可打印地址`)
          out.push({ src, widthPx: size.width, heightPx: size.height, handleId: uploaded.data.id })
        } finally {
          for (const uid of used) pool.release(uid)
        }
      }
      return out
    } finally {
      // 异常兜底：正常情况下引用计数已经把位图关完，这里只关意外遗留项。
      await pool.closeAll()
    }
  }
  const printCount = range === "current" ? (selectedReady ? 1 : 0) : ready
  const busy = ws.isExporting || printBusy || ws.isBusy
  const exportUrl = ws.lastExport ? artifactDownloadUrl(ws.lastExport.result) : null

  const say = (message: string) => {
    setToast(message)
    if (toastTimer.current) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(""), 2600)
  }

  useEffect(() => {
    return () => {
      if (toastTimer.current) window.clearTimeout(toastTimer.current)
      if (clearTimer.current) window.clearTimeout(clearTimer.current)
    }
  }, [])

  /** 首页拖入交接：打印中心接住文件后走图片矫正同一个导入/找边入口。 */
  useEffect(() => {
    if (pendingTaken.current) return
    const files = takeStagedFiles("print")
    if (!files?.length) return
    pendingTaken.current = true
    ws.addFiles(files)
  }, [ws.addFiles])

  /** 打印机列表来自 Chromium/系统，默认项跟系统默认打印机走，不再写死型号。 */
  useEffect(() => {
    if (!printApi) return
    let alive = true
    void printApi.listPrinters()
      .then((result) => {
        if (!alive) return
        setPrinters(result.printers)
        setDefaultPrinter(result.defaultName)
        setPrinterName((current) => current || result.defaultName)
      })
      .catch(() => {
        if (alive) setPrinters([])
      })
    return () => {
      alive = false
    }
  }, [printApi])

  const activePrinter = useMemo(
    () => printers.find((p) => p.name === printerName) ?? printers.find((p) => p.name === defaultPrinter) ?? printers[0],
    [printers, printerName, defaultPrinter],
  )
  const driverHint = useMemo(() => printerLayout(activePrinter), [activePrinter])
  // 只提示、不自动改：跟随打印机时本就不会不一致，所以只在手动模式算。
  const paperMismatchHint = useMemo(
    () => (followPrinter ? null : paperMismatch(paperSpec(ws.settings), driverHint.paper)),
    [followPrinter, ws.settings, driverHint],
  )

  /** 跟随打印机：只在读得到纸张/方向时套用；读不到就不动用户当前选择，并在界面上说明。 */
  useEffect(() => {
    if (!printApi || !followPrinter) return
    const { paper, orientation } = driverHint
    const paperDiffers = !!paper && (ws.settings.paper !== paper.paper
      || ws.settings.paperWmm !== paper.paperWmm || ws.settings.paperHmm !== paper.paperHmm)
    if (paperDiffers && paper) {
      ws.setSettings({ ...ws.settings, paper: paper.paper, paperWmm: paper.paperWmm, paperHmm: paper.paperHmm,
        marginMm: marginAfterPaperChange(ws.settings.paper, ws.settings.marginMm, paper.paper, "imagefix") })
    }
    if (orientation) setLandscape(orientation === "landscape")
  }, [printApi, followPrinter, driverHint, ws])

  /** 排版快捷键：R 旋转、Delete/Backspace 删除；Esc 先关弹层再退最大化；输入框里打字时不抢键。 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName
      if (e.key === "Escape") {
        if (guidesOpen) { setGuidesOpen(false); return }
        if (canvasFocus) { setCanvasFocus(false); return }
      }
      if (!isFree) return
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return
      if (!selectedItem) return
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault()
        removeItem(selectedItem.id)
      } else if (e.key === "r" || e.key === "R") {
        e.preventDefault()
        rotateItem()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [isFree, selectedItem, canvasFocus, guidesOpen])

  /** 参考线弹层：点外面收起。 */
  useEffect(() => {
    if (!guidesOpen) return
    const close = (e: PointerEvent) => {
      if ((e.target as HTMLElement | null)?.closest(".ab-guides-menu")) return
      setGuidesOpen(false)
    }
    document.addEventListener("pointerdown", close)
    return () => document.removeEventListener("pointerdown", close)
  }, [guidesOpen])

  usePaneResize<"nav" | "order" | "settings">({
    rootRef,
    appSelector: ".app.is-print",
    keys: ["nav", "order", "settings"],
    min: { nav: 68, order: 260, settings: 320 },
    max: { nav: 320, order: 380, settings: 440 },
    fallback: () => {
      if (window.innerWidth <= 1320) return { nav: 216, order: 280, settings: 320 }
      return { nav: 240, order: 300, settings: 356 }
    },
    cssVars: { nav: "--nav", order: "--order-w", settings: "--settings-w" },
    storageKey: "ant-toolbox-print-panes-v1",
    selector: ".splitter[data-split]",
    keyOf: (el) => el.dataset.split as "nav" | "order" | "settings",
    reverse: "settings",
    shrinkOrder: ["settings", "order", "nav"],
    laneChrome: 40,
    previewMin: 380,
    nav: { icon: 68, openMin: 200, snap: 150 },
  })

  /**
   * C-1：有跳过页时用**页内非模态的二次点击**确认，不弹 window.confirm。
   * 返回 true 表示「这次可以执行」；返回 false 表示「第一次点，已点亮提示，等用户再点一次」。
   * 入口始终可用、按钮从不 disabled（C-1 前半），也不冻结主线程。
   */
  const confirmSkipInline = (action: "打印" | "导出"): boolean => {
    if (skipped.length === 0) return true
    if (skipArmed) {
      setSkipArmed(false)
      return true
    }
    setSkipArmed(true)
    say(`有 ${skipped.length} 页还不能${action}（${skippedText}）。再点一次「${action}」就只输出 ${ready} / ${total} 页，跳过其余。`)
    return false
  }

  /**
   * 自定义纸张的输入要与应用值一致：越界/清空在失焦时收敛并写回，
   * 否则输入框显示 5000、版面却按 1000 排（或清空后显示 0、实际 50）——静默背离。
   */
  const commitPaperDim = (key: "paperWmm" | "paperHmm") => {
    const raw = ws.settings[key]
    const fallback = key === "paperWmm" ? 210 : 297
    const next = Number.isFinite(raw) && raw > 0
      ? Math.round(Math.max(CUSTOM_PAPER_MIN_MM, Math.min(CUSTOM_PAPER_MAX_MM, raw)))
      : fallback
    if (next !== raw) ws.setSettings({ ...ws.settings, [key]: next })
  }

  const handleExport = () => {
    setOutputError("")
    if (queuePending > 0) {
      setOutputError(`队列有 ${queuePending} 页源图已更新，先点「一键刷新」再导出。`)
      return
    }
    if (ready === 0) {
      setOutputError("没有任何一页完成校正，无法导出。")
      return
    }
    if (!confirmSkipInline("导出")) return
    ws.exportPdf({ allowSkip: true, landscape })
  }

  /** 自由版面的导出：浏览器合成整版图 → 内核只写 PDF 壳（export_sheets），与打印同源。 */
  const handleLayoutExport = async () => {
    if (busy) return
    setOutputError("")
    if (queuePending > 0) {
      setOutputError(`队列有 ${queuePending} 页源图已更新，先点「一键刷新」再导出。`)
      return
    }
    const subset = readyPages
    if (subset.length === 0) {
      setOutputError("没有任何一页完成校正，无法导出。")
      return
    }
    if (!confirmSkipInline("导出")) return
    setPrintBusy(true)
    try {
      const freshUrls = new Map<string, string>()
      const freshSubset = await rebuildExpiredHandles(subset, freshUrls)
      const urls = await composePages(freshSubset, freshUrls)
      if (queuePendingRef.current > 0) {
        setOutputError(`队列刚刚有 ${queuePendingRef.current} 页源图更新，已停止导出；先点「一键刷新」再导出。`)
        return
      }
      const ids = urls.map((page) => page.handleId)
      const res = await kernelClient.invoke<{
        result: { id: string; bytes?: number }
        filename: string
        bytes?: number
        pages: number
      }>(CAP_EXPORT_SHEETS, {
        images: ids,
        // auto：线稿页 Flate、照片页 DCT；超过 120MiB 软限内核回退照片编码，
        // 避免 20 页 A4@300dpi 实拍撞 128MiB 产物上限（2026-12-03 真实图复测）。
        compression: "auto",
        layout: {
          page_mm: [oriented.w, oriented.h],
          ...(ws.settings.filename.trim() ? { filename: ws.settings.filename.trim() } : {}),
        },
      })
      if (!res.ok) throw new Error(res.error.message)
      const data = res.data
      setLayoutExport({
        filename: data.filename,
        bytes: data.bytes ?? data.result.bytes ?? 0,
        url: artifactDownloadUrl({ id: data.result.id }) ?? "",
      })
      say(`已按自由版面导出 ${data.pages} 页`)
    } catch (err) {
      setOutputError(err instanceof Error ? err.message : String(err))
    } finally {
      setPrintBusy(false)
    }
  }

  /**
   * 送印前探活：900s 后成品句柄会被内核回收。逐页 HEAD 式探活，
   * 过期页按原配方重建；重建失败就点名停印，绝不拿坏 URL 硬送。
   */
  const rebuildExpiredHandles = async (
    list: ScanPage[],
    freshUrls: Map<string, string> = new Map(),
  ): Promise<ScanPage[]> => {
    const out: ScanPage[] = []
    for (const page of list) {
      const handle = artifactHandleOf(page)
      if (!handle || await probeStagedHandle(handle)) {
        out.push(page)
        continue
      }
      try {
        const [rebuilt] = await ws.rebuildPages([page.uid])
        if (!rebuilt) throw new Error("重建没有返回成品")
        const freshUrl = resultFullUrlOf(rebuilt) ?? rebuilt.localUrl
        if (freshUrl) freshUrls.set(page.uid, freshUrl)
        out.push(rebuilt)
      } catch (err) {
        const pageNo = pages.findIndex((candidate) => candidate.uid === page.uid) + 1
        const reason = err instanceof Error ? err.message : String(err)
        throw new Error(`第 ${pageNo > 0 ? pageNo : 1} 页成品已过期，重新校正失败：${reason}`)
      }
    }
    return out
  }

  const handlePrint = async () => {
    if (busy) return
    setOutputError("")
    setPrintError("")
    if (queuePending > 0) {
      setPrintError(`队列有 ${queuePending} 页源图已更新，先点「一键刷新」再打印。`)
      return
    }
    if (ready === 0) {
      setPrintError("没有任何一页完成校正，无法打印。")
      return
    }
    if (range === "current") {
      if (!selected || !selectedReady) {
        setPrintError(selected ? `第 ${selectedIndex + 1} 页还没有校正成品，无法只打印当前页。` : "先选择一页再打印。")
        return
      }
    } else if (!confirmSkipInline("打印")) {
      return
    }

    const subset = range === "current" && selected ? [selected] : readyPages
    if (printApi && submitMode === "direct" && printers.length === 0) {
      setPrintError("没有检测到可用打印机，无法直接送印。")
      return
    }

    setPrintBusy(true)
    try {
      const freshUrls = new Map<string, string>()
      const freshSubset = await rebuildExpiredHandles(subset, freshUrls)
      const images: PrintDocumentImage[] = []
      for (let i = 0; i < freshSubset.length; i += 1) {
        const handle = artifactHandleOf(freshSubset[i])
        const url = handle ? artifactDownloadUrl({ id: handle }) : null
        if (!url) {
          const realIndex = pages.findIndex((page) => page.uid === freshSubset[i].uid) + 1
          setPrintError(`第 ${realIndex} 页缺少可打印的成品图，已停止打印。`)
          return
        }
        const dims = dimsOf(freshSubset[i])
        images.push({ src: url, widthPx: dims.width, heightPx: dims.height })
      }
      if (images.length === 0) {
        setPrintError("没有可打印的页面。")
        return
      }

      const paper = paperSpec(ws.settings)
      const title = ws.settings.filename.trim() || "打印"
      // 有自由版面时整批按 300dpi 画布合成（与导出同一批图），否则沿用 HTML 直排
      const composed = anyFree ? await composePages(freshSubset, freshUrls) : null
      const html = composed
        ? buildPrintDocument({
            images: composed, widthMm: oriented.w, heightMm: oriented.h,
            marginMm: 0, fit: "contain", scale: 1, title,
          })
        : buildPrintDocument({
            images, widthMm: paper.w, heightMm: paper.h,
            marginMm: ws.settings.marginMm, fit: ws.settings.fit,
            scale: ws.settings.scale, landscape, title,
          })
      if (queuePendingRef.current > 0) {
        setPrintError(`队列刚刚有 ${queuePendingRef.current} 页源图更新，已停止派发；先点「一键刷新」再打印。`)
        return
      }
      if (printApi) {
        const result = await printApi.printDocument(html, {
          silent: submitMode === "direct",
          deviceName: printerName || undefined,
          copies,
          color,
          duplexMode: duplex,
          landscape,
          paper: ws.settings.paper,
          // 宿主只收**未互换**的竖版物理尺寸：横向由 landscape 一个布尔控制。
          // 以前这里传 oriented（已互换）+ landscape=true，Chromium 又转 90°，
          // 打印出来是横纸套竖版、四边被缩掉一圈（§3.1.2）。
          paperWmm: paper.w,
          paperHmm: paper.h,
        })
        if (!result.ok) {
          setPrintError(result.error || "打印失败")
          if (result.canceled) say("已取消打印")
          return
        }
        const target = printerName
          ? printers.find((printer) => printer.name === printerName)?.displayName || printerName
          : "系统默认打印机"
        say(`已提交打印 ${result.pages ?? images.length} 页 · ${target}`)
      } else {
        await printInBrowser(html)
        say(`已打开系统打印对话框 · ${images.length} 页`)
      }
    } catch (err) {
      setPrintError(err instanceof Error ? err.message : String(err))
    } finally {
      setPrintBusy(false)
    }
  }

  /**
   * 全局清场：内核 staging 成功后才清所有工作区、打印队列与最近批次。
   * 第一下只起手，3 秒内再点才执行；失败时页面/队列原样保留，按钮可再次重试。
   */
  const handleClearAll = async () => {
    if (busy) return
    if (!clearArmed) {
      setClearArmed(true)
      if (clearTimer.current) window.clearTimeout(clearTimer.current)
      clearTimer.current = window.setTimeout(() => setClearArmed(false), 3000)
      say("再点一次「确定清空」会删除所有工作区、打印队列、最近批次与内核暂存；失败时不会清界面。")
      return
    }
    setClearArmed(false)
    if (clearTimer.current) {
      window.clearTimeout(clearTimer.current)
      clearTimer.current = null
    }
    setOutputError("")
    setPrintBusy(true)
    const clearedTotal = total
    try {
      const result = await clearAllSafely({
        purge: async () => {
          const purged = await printQueue.purgeAll()
          return purged.ok ? { ok: true } : { ok: false, error: purged.error ?? "未知原因" }
        },
        resetUi: () => {
          setLayouts({})
          setLayoutExport(null)
          setRange("all")
          setPrintError("")
        },
        resetWorkspaces: resetAllWorkspaces,
        clearRecentBatches,
      })
      if (!result.ok) {
        setOutputError(`清场失败：页面、打印队列与工作区都没有清空；请再点两次「清空今日客户文件」重试。${result.error ? `（${result.error}）` : ""}`)
        return
      }
      say(clearedTotal > 0
        ? `已清空今日客户文件：${clearedTotal} 页、所有工作区、最近批次与内核暂存均为 0`
        : "已清空今日客户文件：所有工作区、最近批次与内核暂存均为 0")
    } catch (err) {
      setOutputError(`清场失败，页面与队列保留：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setPrintBusy(false)
    }
  }

  const dropOn = (to: number) => {
    const from = dragIndex.current
    dragIndex.current = null
    if (from === null || from === to || !pages[from]) return
    const uid = pages[from].uid
    const dir: -1 | 1 = from < to ? 1 : -1
    for (let i = 0; i < Math.abs(to - from); i += 1) ws.movePage(uid, dir)
  }

  const percent = total ? (ready / total) * 100 : 0
  const reviewPercent = total ? (review / total) * 100 : 0


  return (
    <div ref={rootRef} className={`ab-print-root${canvasFocus ? " is-canvas-focus" : ""}`}>
      <Shell
        variant="print"
        eyebrow={`${total || 0} 页 · 可导出 ${ready} 页`}
        title="打印 / 导出"
        backHref="/toolbox/imagefix"
        headStatus={total === 0 ? null : (
          <div className="print-head-status">
            <i className={`dot ${ws.lastExport ? "ok" : failed || review || skipped.length ? "warn" : "ok"}`} />
            <span>
              {ws.lastExport
                ? `已导出 ${ws.lastExport.pages} 页${ws.lastExport.pages !== total ? `（跳过 ${total - ws.lastExport.pages} 页）` : ""}`
                : failed > 0
                  ? `${failed} 页校正失败，先处理后再输出`
                  : review > 0
                    ? `${review} 页待确认，仍可打印`
                    : skipped.length > 0
                      ? blankSkipped === skipped.length
                        ? `${blankSkipped} 页空白，点一次即会跳过`
                        : `${skipped.length} 页将跳过${blankSkipped ? `（${blankSkipped} 页空白）` : ""}，点一次即会确认`
                      : "全部页面已就绪"}
            </span>
          </div>
        )}
        status={
          <Statusbar
            left={
              <>
                <span className="st-count"><b>{ready}</b> / {total} 可导出</span>
                <div className="st-bar"><i className="ok" style={{ width: `${percent}%` }} /><i className="warn" style={{ width: `${reviewPercent}%` }} /></div>
                <span className="st-review" title="待确认页仍可导出，只是建议先人工检查">
                  <b>{review}</b> 待确认
                  {review > 0
                    ? ws.stats.reviewExportable === review
                      ? "（均含在上方可导出）"
                      : ws.stats.reviewExportable > 0
                        ? `（${ws.stats.reviewExportable} 可导出）`
                        : "（暂无成品）"
                    : ""}
                </span>
                {failed > 0 ? <span className="st-review"><b>{failed}</b> 失败</span> : null}
              </>
            }
            center={<><Icon name="i-lock" /><span>本机处理</span><i className="sep" /><span>不上传</span></>}
            right={<><span>{paperSpec(ws.settings).label}</span><i className="sep" /><span>{landscape ? "横向" : "纵向"} · {Math.round(ws.settings.scale * 100)}%</span><i className="sep" /><span>边距 {ws.settings.marginMm.toFixed(1)} mm</span></>}
          />
        }
      >
        {total === 0 ? (
          <section className="ab-idle-landing">
            <div className="ab-idle-card">
              <span className="ab-idle-icon"><Icon name="i-print" /></span>
              <h2>还没有可打印的页面</h2>
              <p>回图片矫正导入并校正页面。</p>
              <div className="ab-idle-actions">
                <Link className="btn-confirm" to="/toolbox/imagefix">
                  <Icon name="i-imagefix" /><span>回图片矫正导入</span>
                </Link>
                <button
                  className={`btn-secondary${clearArmed ? " is-armed" : ""}`}
                  type="button"
                  onClick={() => { void handleClearAll() }}
                  disabled={busy}
                  title="清空所有工作区、打印队列、最近批次与内核暂存；内核失败时页面和队列保留，可重试"
                >
                  {clearArmed ? "确定清空？" : "清空今日客户文件"}
                </button>
              </div>
              {(printError || outputError || ws.exportError) ? (
                <p className="print-error">
                  {printError || outputError || (ws.exportError ? displayFailure(ws.exportError) : "")}
                </p>
              ) : null}
            </div>
          </section>
        ) : (
        <main className="print-main">
          <FilePane label="页序" title="打印顺序" count={<><b>{total}</b> 页</>}>
            {pages.length === 0 ? (
              <div className="print-empty">
                <Icon name="i-files" />
                <b>还没有可打印的页面</b>
                <Link to="/toolbox/imagefix">回图片矫正导入</Link>
              </div>
            ) : (
              <div className="order-list">
                {pages.map((page, index) => {
                  const status = queuePendingIds.has(page.uid) ? { tone: "warn" as const, label: "待刷新" } : statusOf(page)
                  return (
                    <div
                      key={page.uid}
                      className={`order-row${selected?.uid === page.uid ? " is-on" : ""}${status.tone === "warn" ? " is-warn" : ""}`}
                      data-uid={page.uid}
                      draggable
                      onDragStart={(e) => {
                        dragIndex.current = index
                        e.dataTransfer.setData("text/antbox-page", page.uid)
                        e.dataTransfer.effectAllowed = "copyMove"
                      }}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => dropOn(index)}
                      onClick={() => ws.setSelectedUid(page.uid)}
                    >
                      <span className="grip" aria-hidden="true"><Icon name="i-grip" /></span>
                      <PrintThumb page={page} index={index} />
                      <span className="order-info"><b>第 {index + 1} 页</b><em>{page.filename}</em></span>
                      <span className={`order-state ${status.tone}`}><i />{status.label}</span>
                      <span className="order-seq mono">{String(index + 1).padStart(2, "0")}</span>
                    </div>
                  )
                })}
              </div>
            )}
          </FilePane>

          <div className="splitter" data-split="order" role="separator" aria-orientation="vertical" aria-label="调整页序栏宽度" tabIndex={0} />

          <section className={`preview-pane ab-print-preview${drawerOpen ? " file-open" : ""}`} aria-label="打印预览" title="预览与实际导出同一版面">
            <div className="ab-print-topline">
              <button className="file-toggle" type="button" aria-label="打开页序" aria-expanded={drawerOpen} title="打印页序" onClick={() => setDrawerOpen((v) => !v)}>
                <Icon name="i-files" />
                <span className="file-toggle-label">页序</span>
                <span className="file-badge">{total}</span>
              </button>
              <span className="ab-print-title">{selected ? `第 ${selectedIndex + 1} 页 · ${selected.filename}` : "暂无可预览页面"}</span>
              <span className="ab-print-topright">
                <span className="ab-print-spec">{paperSpec(ws.settings).label} · {Math.round(ws.settings.scale * 100)}%</span>
                <button
                  type="button"
                  className={`ab-canvas-max-btn${canvasFocus ? " is-on" : ""}`}
                  aria-label={canvasFocus ? "退出画板最大化" : "画板最大化"}
                  aria-pressed={canvasFocus}
                  title={canvasFocus ? "退出画板最大化（Esc）" : "画板最大化：藏起页序与设置，画布占满（Esc 退出）"}
                  onClick={() => setCanvasFocus((v) => !v)}
                >
                  <Icon name={canvasFocus ? "i-minimize" : "i-maximize"} />
                </button>
              </span>
            </div>
            <aside className="file-drawer" aria-label="打印页序">
              <div className="drawer-head">
                <div><span>打印页序</span><b>{total} 页</b></div>
                <button className="drawer-close" type="button" aria-label="关闭页序" onClick={() => setDrawerOpen(false)}><Icon name="i-close" /></button>
              </div>
              <div className="drawer-sum">
                <span>{ready} 可导出</span>
                <span>{review} 待确认</span>
                {failed > 0 ? <span>{failed} 失败</span> : null}
              </div>
              <div className="drawer-list">
                {pages.map((page, index) => {
                  const status = queuePendingIds.has(page.uid) ? { tone: "warn" as const, label: "待刷新" } : statusOf(page)
                  return (
                    <DrawerRow
                      key={page.uid}
                      selected={selected?.uid === page.uid}
                      title={`${page.filename} · ${status.label}`}
                      onSelect={() => ws.setSelectedUid(page.uid)}
                      index={index}
                      thumbnail={<span className="dthumb">{page.localUrl ? <img src={page.localUrl} alt="" draggable={false} /> : null}</span>}
                      name={page.filename}
                      statusLabel={status.label}
                      tone={status.tone}
                      dragProps={{
                        draggable: true,
                        onDragStart: (e) => {
                          dragIndex.current = index
                          e.dataTransfer.setData("text/antbox-page", page.uid)
                          e.dataTransfer.effectAllowed = "copyMove"
                        },
                        onDragOver: (e) => e.preventDefault(),
                        onDrop: () => dropOn(index),
                      }}
                    />
                  )
                })}
              </div>
            </aside>
            <div className="print-stage">
              {selected ? (
                <PrintSheetPreview
                  paperW={paperSpec(ws.settings).w}
                  paperH={paperSpec(ws.settings).h}
                  landscape={landscape}
                  marginMm={ws.settings.marginMm}
                  scale={ws.settings.scale}
                  fit={ws.settings.fit}
                  guides={guides}
                  alt={`第 ${selectedIndex + 1} 页预览`}
                  mode={isFree ? "free" : "auto"}
                  autoSrc={selectedPreview}
                  items={freeItems ?? []}
                  imagesByUid={imagesByUid}
                  selectedId={selectedItemId}
                  onSelect={setSelectedItemId}
                  onChange={patchItem}
                  onDropPage={dropPageOnSheet}
                  maxWidthPx={canvasFocus ? 980 : 560}
                />
              ) : (
                <div className="print-page-placeholder">先导入照片并校正</div>
              )}
              {isFree && selectedItem?.kind === "text" ? (
                <div className="ab-text-edit is-floating">
                  <textarea
                    value={selectedItem.text ?? ""}
                    rows={2}
                    aria-label="文字内容"
                    onChange={(e) => patchItem({ ...selectedItem, text: e.target.value })}
                  />
                  <label>字号
                    <input
                      type="number" min={6} max={200} step={1}
                      value={selectedItem.fontSize ?? 14}
                      aria-label="字号 pt"
                      onChange={(e) => patchItem({ ...selectedItem, fontSize: Number(e.target.value) })}
                    /> pt
                  </label>
                </div>
              ) : null}
              <div className="ab-print-tools" role="group" aria-label="排版与参考线">
                {!isFree ? (
                  <button type="button" className="is-quiet" onClick={enterFree} disabled={!selected}
                    title="自由排版：拖动图片、加文字，还能把左侧文件拖进纸里；拖动/缩放自动吸附参考线，按住 Alt 临时关闭">自由排版</button>
                ) : (
                  <>
                    <button type="button" onClick={addText} title="在纸上加一段文字">加文字</button>
                    <button type="button" onClick={rotateItem} disabled={!selectedItem} title="旋转 90°（R）">旋转</button>
                    {selectedItem ? (
                      <label className="ab-item-w" title="选中元素占纸宽的比例；元素被拖出纸边时角柄会被纸裁掉，用这里调">
                        大小
                        <input
                          type="range" min={4} max={150} step={1}
                          value={Math.round(selectedItem.w)}
                          aria-label="元素宽度 %"
                          onChange={(e) => patchItem({ ...selectedItem, w: clampWidth(Number(e.target.value)) })}
                        />
                        <b>{Math.round(selectedItem.w)}%</b>
                      </label>
                    ) : null}
                    <button type="button" onClick={() => selectedItemId && removeItem(selectedItemId)} disabled={!selectedItem} title="删除选中元素（Delete）">删除</button>
                    <button type="button" className="is-quiet" onClick={exitFree} title="回到自动档（边距/缩放滑杆生效）">恢复自动</button>
                  </>
                )}
                <span className="tools-sep" aria-hidden="true" />
                <div className="ab-guides-menu">
                  <button
                    type="button"
                    className={`is-quiet${guidesOpen || Object.values(guides).some(Boolean) ? " is-on" : ""}`}
                    aria-haspopup="true"
                    aria-expanded={guidesOpen}
                    title="纸面骨架：边距框/中线/纸心等静态参考线；拖动时的磁吸对齐不受这里影响"
                    onClick={() => setGuidesOpen((v) => !v)}
                  >
                    参考线
                  </button>
                  {guidesOpen ? (
                    <div className="ab-guides-pop" role="menu" aria-label="参考线开关">
                      {([["center", "中心"], ["half", "中线"], ["margin", "边距"], ["quarters", "四分点"], ["thirds", "三分线"]] as const).map(([key, label]) => (
                        <label key={key}>
                          <input
                            type="checkbox"
                            checked={guides[key]}
                            onChange={() => setGuidesAndRemember({ ...guides, [key]: !guides[key] })}
                          />
                          {label}
                        </label>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
            <footer className="preview-foot">
              <button className="icon-btn" type="button" aria-label="上一页" onClick={() => selected && ws.setSelectedUid(pages[Math.max(0, selectedIndex - 1)]?.uid ?? selected.uid)}><Icon name="i-chev" /></button>
              <span className="preview-page">{selected ? `第 ${selectedIndex + 1} / ${total} 张` : `第 0 / ${total} 张`}</span>
              <button className="icon-btn" type="button" aria-label="下一页" onClick={() => selected && ws.setSelectedUid(pages[Math.min(pages.length - 1, selectedIndex + 1)]?.uid ?? selected.uid)}><Icon name="i-chev" /></button>
              <span className="preview-spec">{ws.settings.marginMm.toFixed(1)} mm</span>
            </footer>
          </section>

          <div className="splitter" data-split="settings" role="separator" aria-orientation="vertical" aria-label="调整打印设置栏宽度" tabIndex={0} />

          <Inspector
            className="ab-print-settings"
            action={<>
              {/* 队列漂移必须始终可见：即便刚导出过，旧成品也不能继续送印。 */}
              {queuePending > 0 ? (
                <div className="print-warning">
                  <Icon name="i-info" />
                  <div>
                    <b>{queuePending} 页源图已更新，队列待刷新</b>
                    <span>先刷新队列再打印 / 导出，不能用旧成品静默出纸。<button type="button" className="text-btn" onClick={() => printQueue.refreshGroup(IMAGEFIX_GROUP_ID)}>一键刷新</button></span>
                  </div>
                </div>
              ) : ws.lastExport ? null : skipped.length > 0 ? (
                <div className="print-warning">
                  <Icon name="i-info" />
                  <div><b>{skipped.length} 页暂不能输出</b><span>{skippedText}。点一次「打印 / 导出」会先提示一次，再点一次即只输出 {ready} / {total} 页、跳过其余。</span></div>
                </div>
              ) : review > 0 ? (
                <div className="print-warning">
                  <Icon name="i-info" />
                  <div><b>{review} 页待确认，仍可继续</b><span>导出会使用当前处理结果；可先回去确认。</span></div>
                </div>
              ) : null}

              <div className="print-actions">
                <button
                  className="btn-primary"
                  type="button"
                  onClick={mode === "print" ? () => { void handlePrint() } : (anyFree ? () => { void handleLayoutExport() } : handleExport)}
                  disabled={total === 0 || ready === 0 || queuePending > 0 || (mode === "print" && range === "current" && !selectedReady) || busy}
                >
                  {mode === "export" ? (ws.isExporting ? "正在导出…" : `导出 ${ready} 页 PDF`) : printBusy ? "正在提交打印…" : `打印 ${printCount} 页`}
                </button>
                <button
                  className={`btn-secondary${clearArmed ? " is-armed" : ""}`}
                  type="button"
                  onClick={() => { void handleClearAll() }}
                  disabled={busy}
                  title="清空所有工作区、打印队列、最近批次与内核暂存；内核失败时页面和队列保留，可重试"
                >
                  {clearArmed ? "确定清空？" : "清空今日客户文件"}
                </button>
              </div>

              {layoutExport ? (
                <div className="print-result">
                  <span>{layoutExport.filename} · {humanBytes(layoutExport.bytes)}（自由版面）</span>
                  {layoutExport.url ? <a href={layoutExport.url} download={layoutExport.filename}>下载 PDF</a> : null}
                </div>
              ) : null}
              {ws.lastExport ? (
                <div className="print-result">
                  <span>
                    {ws.lastExport.filename} · 已导出 {ws.lastExport.pages} 页
                    {ws.lastExport.pages !== total ? `（本批共 ${total} 页）` : ""}
                    {" · "}{humanBytes(ws.lastExport.bytes)}
                  </span>
                  {exportUrl ? <a href={exportUrl} download={ws.lastExport.filename}>下载 PDF</a> : <Link to="/toolbox/imagefix">重新导出</Link>}
                </div>
              ) : null}
              {printError || outputError || ws.exportError ? (
                <p className="print-error">{printError || outputError || (ws.exportError ? displayFailure(ws.exportError) : "")}</p>
              ) : null}
            </>}
          >
            <header className="insp-head ab-insp-head">
              <div className="insp-kicker"><span>打印设置</span><span className="pill soft">{mode === "print" ? "打印" : "导出 PDF"}</span></div>
            </header>
            <div className="mode-seg" role="tablist" aria-label="输出方式" title={printApi ? "直接送印：纸张、方向、边距、缩放按这里设置" : "网页版会打开系统打印对话框：打印机、份数、颜色、双面在对话框里选；纸张、方向、边距、缩放与导出保持同一版面"}>
              <button type="button" className={mode === "print" ? "is-on" : ""} onClick={() => setMode("print")}>打印</button>
              <button type="button" className={mode === "export" ? "is-on" : ""} onClick={() => setMode("export")}>导出 PDF</button>
            </div>

            {mode === "export" ? (
              <label className="field export-field"><span>文件名</span><input type="text" value={ws.settings.filename} placeholder="留空自动命名" onChange={(e) => ws.setSettings({ ...ws.settings, filename: e.target.value })} /></label>
            ) : null}

              {mode === "print" && printApi ? (
                <label className="field"><span>打印机</span>
                  <select value={printerName} onChange={(e) => setPrinterName(e.target.value)} disabled={printers.length === 0}>
                    <option value="">{printers.length === 0 ? "未检测到打印机" : "系统默认"}</option>
                    {printers.map((printer) => (
                      <option key={printer.name} value={printer.name}>
                        {printer.displayName || printer.name}{printer.name === defaultPrinter ? "（系统默认）" : ""}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              {mode === "print" && printApi ? (
                <div className="field" title="跟随打印机 = 用驱动报的纸张与方向排版；手动改过纸张/方向会自动落回「手动」">
                  <span>纸张来源</span>
                  <div className="seg mini">
                    <button type="button" className={followPrinter ? "is-on" : ""} onClick={() => setFollowPrinter(true)}>跟随打印机</button>
                    <button type="button" className={followPrinter ? "" : "is-on"} onClick={() => setFollowPrinter(false)}>手动</button>
                  </div>
                </div>
              ) : null}
              {mode === "print" && printApi && followPrinter ? (
                <p className="print-hint">
                  {driverHint.paper
                    ? `已按打印机读取：${driverHint.paper.label}${driverHint.orientation ? ` · ${driverHint.orientation === "landscape" ? "横向" : "纵向"}` : ""}`
                    : "这台打印机没有报纸张/方向，按下面的选择打印"}
                </p>
              ) : null}
              {mode === "print" && printApi && paperMismatchHint ? (
                <p className="print-hint is-warn">
                  打印机当前是 {paperMismatchHint.driverLabel}，这单按 {paperMismatchHint.jobLabel} 排版；直接打印可能被缩放或裁边。
                </p>
              ) : null}
              {mode === "print" && printApi ? (
                <div className="field"><span>份数</span><div className="stepper"><button type="button" onClick={() => setCopies((v) => Math.max(1, v - 1))} aria-label="减少份数">−</button><b>{copies}</b><button type="button" onClick={() => setCopies((v) => Math.min(99, v + 1))} aria-label="增加份数">+</button></div></div>
              ) : null}
              <label className="field"><span>纸张</span><select value={ws.settings.paper} onChange={(e) => { setFollowPrinter(false); const next = e.target.value as Paper; ws.setSettings({ ...ws.settings, paper: next, marginMm: marginAfterPaperChange(ws.settings.paper, ws.settings.marginMm, next, "imagefix") }) }}>
                {PAPER_CHOICES.map((id) => <option key={id} value={id}>{PAPER_MM[id].label}</option>)}
                <option value="custom">自定义…</option>
              </select></label>
              {ws.settings.paper === "custom" ? (
                <label className="field"><span>自定义</span>
                  <span className="ab-size-pair">
                    <input
                      type="number" inputMode="decimal" aria-label="纸宽 mm"
                      min={CUSTOM_PAPER_MIN_MM} max={CUSTOM_PAPER_MAX_MM} step={1}
                      value={ws.settings.paperWmm}
                      onChange={(e) => ws.setSettings({ ...ws.settings, paperWmm: Number(e.target.value) })}
                      onBlur={() => commitPaperDim("paperWmm")}
                    />
                    <i>×</i>
                    <input
                      type="number" inputMode="decimal" aria-label="纸高 mm"
                      min={CUSTOM_PAPER_MIN_MM} max={CUSTOM_PAPER_MAX_MM} step={1}
                      value={ws.settings.paperHmm}
                      onChange={(e) => ws.setSettings({ ...ws.settings, paperHmm: Number(e.target.value) })}
                      onBlur={() => commitPaperDim("paperHmm")}
                    />
                    <em>mm</em>
                  </span>
                </label>
              ) : null}
              {mode === "print" ? (
                <div className="field"><span>方向</span><div className="seg mini"><button type="button" className={landscape ? "" : "is-on"} onClick={() => { setFollowPrinter(false); setLandscape(false) }}>纵向</button><button type="button" className={landscape ? "is-on" : ""} onClick={() => { setFollowPrinter(false); setLandscape(true) }}>横向</button></div></div>
              ) : null}
              {mode === "print" ? (
                <div className="field"><span>颜色</span><div className="seg mini"><button type="button" className={color ? "is-on" : ""} onClick={() => setColor(true)}>彩色</button><button type="button" className={color ? "" : "is-on"} onClick={() => setColor(false)}>黑白</button></div></div>
              ) : null}
              {mode === "print" ? (
                <label className="field"><span>双面</span><select value={duplex} onChange={(e) => setDuplex(e.target.value as Duplex)}><option value="simplex">单面</option><option value="longEdge">长边翻转</option><option value="shortEdge">短边翻转</option></select></label>
              ) : null}
              <label className="field" title="可印区四周留白（0–30mm）；骨架红框就是这条边距，自由排版拖动时也会吸附到它">
                <span>边距</span>
                <span className="ab-param-slider">
                  <input
                    type="range" min={MARGIN_MIN_MM} max={MARGIN_MAX_MM} step={1}
                    value={ws.settings.marginMm} aria-label="边距 mm"
                    onChange={(e) => ws.setSettings({ ...ws.settings, marginMm: Number(e.target.value) })}
                  />
                  <b>{ws.settings.marginMm.toFixed(0)} mm</b>
                </span>
              </label>
              <label className="field" title="文件在纸上的大小：100% = 在边距内等比放到最大；超过 100% 会放大并由纸边裁切">
                <span>大小</span>
                <span className="ab-param-slider">
                  <input
                    type="range" min={SCALE_MIN * 100} max={SCALE_MAX * 100} step={5}
                    value={Math.round(ws.settings.scale * 100)} aria-label="文件缩放 %"
                    onChange={(e) => ws.setSettings({ ...ws.settings, scale: Number(e.target.value) / 100 })}
                  />
                  <b>{Math.round(ws.settings.scale * 100)}%</b>
                  <button type="button" className="ab-mini-btn" onClick={() => ws.setSettings({ ...ws.settings, scale: 1 })}>适应</button>
                </span>
              </label>
              <label className="field"><span>缩放</span><select value={ws.settings.fit} onChange={(e) => ws.setSettings({ ...ws.settings, fit: e.target.value as "contain" | "stretch" })}><option value="contain">实际大小 / 保持比例</option><option value="stretch">铺满可印区</option></select></label>
              {mode === "print" ? (
                <label className="field"><span>范围</span><select value={range} onChange={(e) => setRange(e.target.value as "all" | "current")}><option value="all">全部 {ready} 页（可导出）</option><option value="current">当前页（第 {selectedIndex + 1} 页）</option></select></label>
              ) : null}
              {mode === "print" && printApi ? (
                <div className="field"><span>方式</span><div className="seg mini"><button type="button" className={submitMode === "dialog" ? "is-on" : ""} onClick={() => setSubmitMode("dialog")}>系统对话框</button><button type="button" className={submitMode === "direct" ? "is-on" : ""} onClick={() => setSubmitMode("direct")}>直接送印</button></div></div>
              ) : null}
              {mode === "print" && !printApi ? (
                <p className="print-hint">网页版会打开系统打印对话框；浏览器读不到系统打印机的纸张设置，纸张按这里选的来，实际送印以对话框为准。</p>
              ) : null}
          </Inspector>
        </main>
        )}

        <div className="splitter" data-split="nav" role="separator" aria-orientation="vertical" aria-label="调整导航栏宽度；拖到最左收起为图标" tabIndex={0} />
        <div className={`toast${toast ? " is-on" : ""}`} role="status" aria-live="polite">{toast}</div>
      </Shell>
    </div>
  )
}
