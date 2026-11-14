import { useEffect, useRef, useState } from "react"
import { Link, useNavigate } from "react-router-dom"

import type { ScanPage } from "@/lib/docscan/use-docscan-workspace"
import { KERNEL_DOWN_EVENT, humanizeKernelFailure, resultPreviewOf } from "@/lib/docscan/use-docscan-workspace"
import { useDocscanWorkspaceContext } from "@/lib/docscan/workspace-context"
import { DEWARP_CHOICES, DEWARP_HINT, DEWARP_LABEL, artifactDownloadUrl, describeDewarp, describeDocscanModels, ENHANCE_CHOICES, ENHANCE_HINT, ENHANCE_LABEL, enhanceParamDefaults, humanBytes, humanizeReasonDetail, NON_DOCUMENT_FLAG, orderedEnhanceParams, PAPER_MM } from "@/lib/docscan/contract"
import type { DocscanStatusReport } from "@/lib/docscan/contract"
import { kernelClient } from "@/lib/kernel-client"
import { useFileDrop } from "@/lib/file-drop"
import { V17Shell, V17Statusbar } from "@/v17/V17Shell"
import { V17BatchProgress, V17DrawerRow, V17FilePane, V17FileRow, V17Fold, V17Inspector } from "@/v17/V17Panes"
import { V17Button } from "@/v17/Button"
import { V17CornerEditor } from "@/v17/V17CornerEditor"
import { V17EraseEditor } from "@/v17/V17EraseEditor"
import { EnhanceGlyph } from "@/v17/EnhanceGlyph"
import { DewarpGlyph } from "@/v17/DewarpGlyph"
import { Icon } from "@/v17/sprite"

type View = "list" | "grid"

function pageStatus(page: ScanPage): { tone: "ok" | "warn"; label: string } {
  // 失败态优先：恢复时快照里保留的 needsReview 不能盖住「句柄已过期」这类失败。
  if (page.status === "failed") return { tone: "warn", label: "失败" }
  if (page.needsReview) return { tone: "warn", label: "待确认" }
  if (page.rectified || page.status === "ready") return { tone: "ok", label: "已就绪" }
  if (page.status === "uploading") return { tone: "warn", label: "上传中" }
  if (page.status === "detecting") return { tone: "warn", label: "找边中" }
  if (page.status === "rectifying") return { tone: "warn", label: "校正中" }
  return { tone: "warn", label: "待处理" }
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

export function DocScanV17Page() {
  const ws = useDocscanWorkspaceContext()
  const navigate = useNavigate()
  const inputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const [filter, setFilter] = useState<"all" | "review">("all")
  const [view, setView] = useState<View>("list")
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [clearArmed, setClearArmed] = useState(false)
  /** 「移除当前」与「清空本批」同一口径：第一下起手，3 秒内再点才真删。 */
  const [removeArmed, setRemoveArmed] = useState(false)
  const [selectMode, setSelectMode] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [deleteArmed, setDeleteArmed] = useState(false)
  const [resultNonce, setResultNonce] = useState(0)
  /** 编辑区视图：校正 / 擦除。擦除只在已有校正成品时可用。 */
  const [editorMode, setEditorMode] = useState<"correct" | "erase">("correct")
  /** 空格按住时临时显示原图（松开回成品）。 */
  const [compareHeld, setCompareHeld] = useState(false)
  const [dropUid, setDropUid] = useState<string | null>(null)
  /**
   * 检查器默认只展开「当前最相关」的一节：没校正时开校正，已出成品时开增强，
   * 其余收起 —— 四节全开会把 1168px 内容塞进 600px 视口，说明文字把操作挤没了。
   */
  const defaultFolds = (hasResult: boolean) => ({
    correct: !hasResult, enhance: hasResult, dewarp: false, paper: false, batch: false,
  })
  const [folds, setFolds] = useState(() => defaultFolds(false))
  const foldNonce = useRef<string | null>(null)
  const toggleFold = (key: keyof typeof folds) => setFolds((cur) => ({ ...cur, [key]: !cur[key] }))
  const dragIndexRef = useRef<number | null>(null)
  const didDragRef = useRef(false)

  /** 内核连通性：离线时底栏不能写「就绪」，否则导入必然失败却看起来一切正常。 */
  const [kernelOnline, setKernelOnline] = useState<boolean | null>(null)
  /** 手动点「重新连接」时置 busy，避免连点时反复打 status。 */
  const [probing, setProbing] = useState(false)
  /** /api/status 的权重表：如实显示 docscan 两个可选模型是「已启用」还是「回退档」。 */
  const [kernelReport, setKernelReport] = useState<DocscanStatusReport>()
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

  const selectedIndex = ws.pages.findIndex((p) => p.uid === ws.selectedUid)
  const reviewPages = ws.pages.filter((p) => p.needsReview && p.status !== "failed")
  const filtered = filter === "review" ? reviewPages : ws.pages
  const allPicked = filtered.length > 0 && filtered.every((p) => picked.has(p.uid))
  const selected = ws.selected
  const selectedStatus = selected ? pageStatus(selected) : null
  /** 内核判定「不像试卷/文档」：主操作改为保留原图，不往校正流程里带。 */
  const nonDocument = !!selected && selected.flags.includes(NON_DOCUMENT_FLAG)
  /** 确认当前页后还剩多少页待确认（主按钮角标）。 */
  const remainingReview = selected ? reviewPages.filter((p) => p.uid !== selected.uid).length : 0
  /** 全批都有成品、无待确认、无跳过页：主按钮切成「进入打印」。 */
  const allReady = ws.pages.length > 0 && reviewPages.length === 0 && ws.outputPlan.skipped.length === 0
  /** 模型全就绪时是默认路径，不必占一行说明；只有回退/未加载才值得提醒。 */
  const modelNote = describeDocscanModels(kernelReport)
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
  const enhanceSummary = selected?.rectified?.raw
    ? "原图不增强"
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
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "z") {
        if (ws.pendingRemoval) {
          e.preventDefault()
          ws.undoRemove()
        }
        return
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
        if (target?.closest(".v17-edit-paper, .v17-erase-editor, [role='dialog']")) return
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
  }, [drawerOpen, editorMode, selected?.rectified, ws.pendingRemoval, ws.undoRemove])

  // 换页/切到擦除时松开对比态。
  useEffect(() => { setCompareHeld(false) }, [ws.selectedUid, editorMode])

  const status = (
    <V17Statusbar
      left={
        <>
          <span className="st-count"><b>{ws.outputPlan.ready.length}</b> / {ws.stats.total} 可导出</span>
          <div className="st-bar"><i className="ok" style={{ width: `${percent}%` }} /><i className="warn" style={{ width: `${reviewPercent}%` }} /></div>
          <span className="st-review" title="待确认页仍可导出，只是建议先人工检查">
            <b>{ws.stats.review}</b> 待确认
            {ws.stats.review > 0
              ? ws.stats.reviewExportable === ws.stats.review
                ? "（均含在上方可导出）"
                : ws.stats.reviewExportable > 0
                  ? `（${ws.stats.reviewExportable} 可导出）`
                  : "（暂无成品）"
              : ""}
          </span>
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
    <V17Shell
      eyebrow="本批文件 · 试卷扫描"
      title={selected ? `第 ${selectedIndex + 1} 页 · ${selected.filename}` : "试卷扫描"}
      idle={ws.pages.length === 0}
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
        <div className="v17-kernel-offline" role="alert" aria-live="assertive">
          <Icon name="i-info" />
          <div className="v17-kernel-offline-text">
            <strong>本地处理服务未连接</strong>
            <span>导入、校正、打印/导出已暂停；已校正的结果仍可查看。</span>
          </div>
          <V17Button variant="secondary" size="sm" onClick={reconnect} disabled={probing}>
            {probing ? "连接中…" : "重新连接"}
          </V17Button>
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
        <div className="v17-drop-overlay" aria-hidden="true">
          <div className="v17-drop-card"><Icon name="i-plus" /><b>松手导入试卷</b></div>
        </div>
      ) : null}

      {ws.pages.length === 0 ? (
        <section className="v17-idle-landing">
          <div className="v17-idle-card">
            <span className="v17-idle-icon"><Icon name="i-docscan" /></span>
            <h2>拖入试卷照片或文件夹</h2>
            <p>导入后自动找边；拖四角确认后再校正。</p>
            <div className="v17-idle-actions">
              <button className="btn-confirm" type="button" onClick={pick} disabled={offline}>
                <Icon name="i-plus" /><span>选择照片</span>
              </button>
              <button className="v17-idle-folder" type="button" onClick={pickFolder} disabled={offline}>
                <Icon name="i-files" /><span>选择文件夹</span>
              </button>
            </div>
          </div>
        </section>
      ) : (
      <>
      <V17FilePane
        label="本批文件"
        title="试卷扫描"
        count={`${ws.pages.length} 页`}
        className={`docscan-file-pane${view === "grid" ? " is-grid-view" : ""}`}
        progress={detectingActive > 0 ? <V17BatchProgress label={detectingLabel} done={detectingDone} total={ws.pages.length} /> : undefined}
        toolbar={<div className="file-tools">
          <div className="seg filters" role="group" aria-label="筛选页面">
            <button type="button" className={filter === "all" ? "is-on" : ""} onClick={() => setFilter("all")}>全部 <b>{ws.pages.length}</b></button>
            <button type="button" className={filter === "review" ? "is-on" : ""} onClick={() => setFilter("review")}>待确认 <b className="warn">{ws.stats.review}</b></button>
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
          <span className="import-hint">也可拖入</span>
        </button>
        <div className="v17-id-batch-actions">
          {selectMode ? (
            <>
              <V17Button variant="ghost" size="sm" onClick={togglePickAll} disabled={filtered.length === 0}>
                {allPicked ? "取消全选" : `全选 ${filtered.length}`}
              </V17Button>
              <V17Button
                variant="ghost"
                size="sm"
                className={deleteArmed ? "is-armed" : ""}
                onClick={deletePicked}
                disabled={picked.size === 0}
              >
                {deleteArmed ? `确定删除 ${picked.size} 页` : `删除选中 ${picked.size}`}
              </V17Button>
              <V17Button variant="ghost" size="sm" onClick={exitSelect}>退出选择</V17Button>
            </>
          ) : (
            <>
              <V17Button variant="ghost" size="sm" onClick={() => setSelectMode(true)} disabled={ws.pages.length === 0}>批量选择</V17Button>
              <V17Button
                variant="ghost"
                size="sm"
                className={removeArmed ? "is-armed" : ""}
                onClick={removeCurrent}
                disabled={!selected}
              >
                {removeArmed ? "确定移除？" : "移除当前"}
              </V17Button>
              <V17Button variant="ghost" size="sm" className={clearArmed ? "is-armed" : ""} onClick={clearBatch}>{clearArmed ? "确定清空？" : "清空本批"}</V17Button>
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
              <span>{ws.pages.length === 0 ? "还没有照片" : "没有待确认的页面"}</span>
              <button type="button" className="text-btn" onClick={pick} disabled={offline}>导入照片</button>
            </div>
          ) : (
            filtered.map((page) => {
              const index = ws.pages.findIndex((p) => p.uid === page.uid)
              const status = pageStatus(page)
              return (
                <V17FileRow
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
                  ) : undefined}
                  thumbnail={<Thumb page={page} index={index} />}
                  name={page.filename}
                  meta={<>{page.imageSize ? `${page.imageSize.width} × ${page.imageSize.height}` : page.status === "failed" ? "未读取" : "读取中"} · {humanBytes(page.bytes)}</>}
                  statusLabel={status.label}
                  onRemove={() => ws.removePage(page.uid)}
                  removeLabel={`移除 ${page.filename}`}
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

        
      </V17FilePane>

      <section className={`preview-pane v17-scan-preview${drawerOpen ? " file-open" : ""}`}>
        <div className="v17-scan-topline">
          <button className="file-toggle" type="button" aria-label="打开文件仓" aria-expanded={drawerOpen} title="本批文件" onClick={() => setDrawerOpen((v) => !v)}>
            <Icon name="i-files" />
            <span className="file-toggle-label">本批</span>
            <span className="file-badge">{ws.pages.length}</span>
          </button>
          <span className="v17-scan-topstate">{selected ? `第 ${String(selectedIndex + 1).padStart(2, "0")} 页 · ${selectedStatus?.label ?? ""}` : "未选择页面"}</span>
        </div>
        <aside className="file-drawer" aria-label="本批文件">
          <div className="drawer-head">
            <div><span>本批文件</span><b>{ws.pages.length} 页</b></div>
            <button className="drawer-close" type="button" aria-label="关闭文件仓" onClick={() => setDrawerOpen(false)}><Icon name="i-close" /></button>
          </div>
          <div className="drawer-sum"><span>{ws.stats.done} 就绪</span><span>{ws.stats.review} 待确认</span></div>
          {detectingActive > 0 ? <V17BatchProgress label={detectingLabel} done={detectingDone} total={ws.pages.length} /> : null}
          <div className="drawer-list">
            {ws.pages.map((page, index) => {
              const status = pageStatus(page)
              return (
                <V17DrawerRow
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
                />
              )
            })}
          </div>
          <button className="drawer-import" type="button" onClick={pick} disabled={offline}><Icon name="i-plus" /><span>导入照片</span></button>
        </aside>
        <div className="v17-scan-editor">
          {selected ? (
            <>
              <div className="v17-editor-mode" role="group" aria-label="编辑模式">
                <button type="button" className={editorMode === "correct" ? "is-on" : ""} onClick={() => setEditorMode("correct")}>校正</button>
                <button
                  type="button"
                  className={editorMode === "erase" ? "is-on" : ""}
                  onClick={() => setEditorMode("erase")}
                  disabled={!selected.rectified}
                  title={selected.rectified ? "在成品上涂掉手写" : "先校正出成品再擦除"}
                >擦除手写</button>
              </div>
              {editorMode === "erase" && selected.rectified ? (
                <V17EraseEditor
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
                <V17CornerEditor
                  page={selected}
                  onChange={(quad) => ws.setLiveQuad(selected.uid, quad)}
                  onCommit={(quad) => ws.commitQuad(selected.uid, quad)}
                  onRectify={() => { if (selected.quad) { ws.commitQuad(selected.uid, selected.quad); setResultNonce((n) => n + 1) } }}
                  onApplyCurves={(curves) => ws.runCurves(selected.uid, curves)}
                  onDetectCurves={(quad) => ws.detectCurves(selected.uid, quad)}
                  onSnapCurves={(curves, quad) => ws.snapCurves(selected.uid, curves, quad)}
                  rectifying={selected.status === "rectifying"}
                  rectifyDisabled={!selected.quad}
                  resultNonce={resultNonce}
                  compare={compareHeld && !!selected.rectified}
                />
              )}
            </>
          ) : (
            <div className="stage-empty">
              <Icon name="i-corners" />
              <b>左边选一张照片</b>
              <span>导入后会先自动找边，拖四个角确认后再校正。</span>
              <button type="button" className="btn-secondary" onClick={pick} disabled={offline}>导入照片</button>
            </div>
          )}
        </div>
        {selected?.imageSize ? <div className="v17-scan-meta">照片 · {selected.imageSize.width} × {selected.imageSize.height} · 拖动四角调正 · 滚轮缩放 · 校正后可切「结果」查看成品</div> : null}
      </section>

      <V17Inspector
        action={<>
          {selected?.rectified ? (
            allReady ? (
              <V17Button
                variant="primary"
                size="lg"
                full
                icon={<Icon name="i-print" />}
                trailing={<Icon name="i-arrow" className="ic arrow" />}
                onClick={() => navigate("/toolbox/print")}
              >
                全批就绪 · 进入打印
              </V17Button>
            ) : (
              <V17Button
                variant="primary"
                size="lg"
                full
                icon={<Icon name="i-check" />}
                trailing={<Icon name="i-arrow" className="ic arrow" />}
                onClick={confirmAndNext}
              >
                {remainingReview > 0 ? `确认并下一张 · 剩 ${remainingReview} 页` : "确认并完成"}
              </V17Button>
            )
          ) : nonDocument ? (
            <V17Button
              variant="primary"
              size="lg"
              full
              icon={<Icon name="i-files" />}
              trailing={<Icon name="i-arrow" className="ic arrow" />}
              disabled={offline || !selected?.imageSize || selected?.status === "rectifying"}
              onClick={runPrimary}
            >
              保留原图
            </V17Button>
          ) : (
            <V17Button
              variant="primary"
              size="lg"
              full
              icon={<Icon name="i-corners" />}
              trailing={<Icon name="i-arrow" className="ic arrow" />}
              disabled={offline || !selected?.quad || selected?.status === "rectifying"}
              onClick={runPrimary}
            >
              {!selected ? "先选一张照片" : offline ? "内核未连接" : selected.status === "rectifying" ? "正在校正…" : "按当前四角校正"}
            </V17Button>
          )}
          <Link
            className={`v17-btn v17-btn--secondary v17-btn--sm is-full${offline ? " is-disabled" : ""}`}
            to={offline ? "#" : "/toolbox/print"}
            title={offline ? "本地处理服务未连接，暂时不能打印/导出" : "进入打印/导出页"}
            aria-disabled={offline || undefined}
            onClick={(e) => { if (offline) e.preventDefault() }}
          >
            <Icon name="i-print" />
            <span className="v17-btn-label">打印 / 导出…</span>
          </Link>
          <p className="action-note">
            {nonDocument && !selected?.rectified
              ? "这张像照片不像试卷：建议保留原图；仍要校正可在「校正」里手动执行"
              : ws.stats.failed > 0
                ? `${ws.stats.failed} 页校正失败，打印/导出前需先补齐`
                : ws.stats.review > 0
                  ? `${ws.stats.review} 页待确认`
                  : ws.outputPlan.skipped.length > 0
                    ? `${ws.outputPlan.skipped.length} 页尚未校正，输出前会确认跳过`
                    : "可以进入打印 / 导出"}
          </p>
        </>}
      >
        <header className="insp-head v17-insp-head">
          <div className="insp-kicker">
            <span>{selected ? `第 ${String(selectedIndex + 1).padStart(2, "0")} 页` : "未选择页面"}</span>
            {selectedStatus ? <span className={`pill ${selectedStatus.tone === "warn" ? "coral" : "soft"}`}>{selectedStatus.label}</span> : null}
          </div>
        </header>

        {selected ? (
          <>
            <V17Fold id="correct" title="校正" open={folds.correct} onToggle={() => toggleFold("correct")}>
              {selected.status === "failed" ? (
                <>
                  <p className="v17-scan-help">
                    这一页没能读出来：{selected.error ? humanizeKernelFailure(selected.error) : "没有拿到具体原因"}。
                  </p>
                  <p className="action-note">先重试这一页；如果还不行，换一张照片或重新拍。</p>
                  {selected.error?.message ? (
                    <details className="v17-tech-detail">
                      <summary>技术详情</summary>
                      <code>{selected.error.message}</code>
                    </details>
                  ) : null}
                </>
              ) : (
                <p className="v17-scan-help">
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
              <div className="flat-list">
                {selected.needsReview && selected.rectified ? (
                  <button className="flat-row" type="button" onClick={confirmAndNext}>
                    <span>确认并下一张</span>
                    <b>{reviewPages.length > 1 ? `还有 ${reviewPages.length - 1} 页待确认` : "这是最后一页"}</b>
                    <Icon name="i-chev" />
                  </button>
                ) : null}
                {selected.rectified ? (
                  <button
                    className="flat-row"
                    type="button"
                    disabled={offline || !selected.quad || selected.status === "rectifying"}
                    onClick={() => { if (selected.quad) { ws.commitQuad(selected.uid, selected.quad); setResultNonce((n) => n + 1) } }}
                  >
                    <span>{selected.status === "rectifying" ? "正在重新校正…" : "按当前四角校正"}</span>
                    <b>重新出成品</b>
                    <Icon name="i-chev" />
                  </button>
                ) : null}
                {!selected.rectified?.raw ? (
                  <button
                    className="flat-row"
                    type="button"
                    disabled={offline || !selected.imageSize || selected.status === "rectifying"}
                    onClick={() => { ws.keepOriginal(selected.uid); setResultNonce((n) => n + 1) }}
                  >
                    <span>保留原图</span>
                    <b>{selected.rectified ? "改回不裁切的原图" : "不裁切、不增强"}</b>
                    <Icon name="i-chev" />
                  </button>
                ) : null}
                <button className="flat-row" type="button" onClick={() => ws.retryPage(selected.uid)} disabled={offline}>
                  <span>{selected.status === "failed" ? "重试这一页" : "重新找边"}</span>
                  <b>{offline ? "本地服务未连接" : "重新检测纸边"}</b>
                  <Icon name="i-chev" />
                </button>
                <button className="flat-row" type="button" onClick={() => ws.resetQuad(selected.uid)} disabled={!selected.quad}>
                  <span>重置四角</span><b>回到自动角点</b><Icon name="i-chev" />
                </button>
                {ws.stats.pending > 0 ? (
                  <button className="flat-row" type="button" onClick={ws.rectifyPending} disabled={ws.isBusy || offline}>
                    <span>补齐未校正页</span><b>{ws.stats.pending} 页按当前角</b><Icon name="i-chev" />
                  </button>
                ) : null}
              </div>
            </V17Fold>

            <V17Fold id="enhance" title="增强" summary={enhanceSummary} open={folds.enhance} onToggle={() => toggleFold("enhance")}>
              {selected.rectified?.raw ? (
                <p className="action-note">这页保留原图：不裁切、不增强。要增强请先在「校正」里按四角校正。</p>
              ) : (
                <>
                  <div className="v17-enhance-grid v17-enhance-grid--glyph" role="group" aria-label="增强方式">
                    {ENHANCE_CHOICES.map((mode) => {
                      // 「不增强」不调内核，离线时仍允许切回原图。
                      const locked = offline && mode !== "photo"
                      return (
                        <button
                          key={mode}
                          type="button"
                          className={`v17-enhance-tile${ws.enhanceMode === mode ? " is-on" : ""}`}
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
                  {paramSpecs.length > 0 ? (
                    <div className="v17-param-panel">
                      {paramSpecs.map((spec) => {
                        const value = Math.round(ws.enhanceParams[spec.key])
                        const isDefault = value === enhanceDefaults[spec.key]
                        return (
                          <div className="v17-param" key={spec.key}>
                            <div className="v17-param-head">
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
                      <div className="v17-param-actions">
                        <V17Button variant="ghost" size="sm" disabled={offline || !paramsCustomized} onClick={ws.resetEnhanceParams}>重置</V17Button>
                        <V17Button
                          variant="primary"
                          size="sm"
                          disabled={offline || ws.isBusy || enhanceStale === 0}
                          title={enhanceStale === 0 ? "所有页已是当前参数" : `还有 ${enhanceStale} 页是旧参数`}
                          onClick={ws.applyEnhanceParamsToBatch}
                        >
                          应用到整批（{enhanceStale}）
                        </V17Button>
                      </div>
                      <p className="action-note">
                        {offline
                          ? "内核未连接，参数调整暂不可用。"
                          : enhanceStale > 0
                            ? `拖动即时预览当前页，还有 ${enhanceStale} 页是旧参数。`
                            : paramsCustomized
                              ? "所有页参数已一致。"
                              : "拖动即时预览当前页；「应用到整批」同步其余页。"}
                      </p>
                    </div>
                  ) : (
                    <p className="action-note">不增强：保持校正原图，不做增强。</p>
                  )}
                </>
              )}
            </V17Fold>

            <V17Fold id="dewarp" title="拉直" summary={selected.rectified?.raw ? "原图不拉直" : DEWARP_LABEL[ws.dewarpMode]} open={folds.dewarp} onToggle={() => toggleFold("dewarp")}>
              {selected.rectified?.raw ? (
                <p className="action-note">保留原图的页不参与拉直；要拉直请先在「校正」里按四角校正。</p>
              ) : (
                <>
                  <div className="v17-enhance-grid v17-enhance-grid--glyph v17-enhance-grid--triple" role="group" aria-label="拉直方式">
                    {DEWARP_CHOICES.map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        className={`v17-enhance-tile${ws.dewarpMode === mode ? " is-on" : ""}`}
                        aria-pressed={ws.dewarpMode === mode}
                        title={DEWARP_HINT[mode]}
                        onClick={() => ws.setDewarpMode(mode)}
                      >
                        <DewarpGlyph mode={mode} />
                        <span>{DEWARP_LABEL[mode]}</span>
                      </button>
                    ))}
                  </div>
                  <div className="flat-list">
                    <button
                      className="flat-row"
                      type="button"
                      onClick={() => ws.runDewarp(selected.uid)}
                      disabled={!selected.rectified || ws.isBusy || offline}
                    >
                      <span>按当前档位重跑拉直</span>
                      <b>{selected.rectified?.dewarped
                        ? `${selected.rectified.dewarped.method === "uvdoc" ? "模型拉直" : "文本行拉直"} · ${selected.rectified.dewarped.applied ? "已生效" : "未生效"}`
                        : "还没跑过"}</b>
                      <Icon name="i-chev" />
                    </button>
                    <div className="flat-row">
                      <span>正文倾斜</span>
                      <b>{selected.rectified?.skewApplied
                        ? `${(selected.rectified.skewDeg ?? 0).toFixed(2)}° 已转正`
                        : (selected.rectified?.skewReason ?? "裁切后自动判断").replace(/^正文倾斜\s*/, "")}</b>
                    </div>
                  </div>
                  {describeDewarp(kernelReport).state === "not_available" ? (
                    <p className="action-note" role="note">本版本不含此功能。</p>
                  ) : null}
                  <p className="action-note">换档后需重跑拉直才生效。</p>
                </>
              )}
            </V17Fold>

            <V17Fold id="paper" title="排版" summary={`${PAPER_MM[ws.settings.paper].label.split(" ")[0]} · ${ws.settings.marginMm.toFixed(1)} mm`} open={folds.paper} onToggle={() => toggleFold("paper")}>
              <div className="flat-list">
                <button className="flat-row" type="button" onClick={() => ws.setSettings({ ...ws.settings, paper: ws.settings.paper === "a4" ? "letter" : "a4" })}>
                  <span>纸张</span><b>{PAPER_MM[ws.settings.paper].label}</b><Icon name="i-chev" />
                </button>
                <button className="flat-row" type="button" onClick={() => ws.setSettings({ ...ws.settings, fit: ws.settings.fit === "contain" ? "stretch" : "contain" })}>
                  <span>缩放</span><b>{ws.settings.fit === "contain" ? "保持比例" : "铺满可印区"}</b><Icon name="i-chev" />
                </button>
                <div className="v17-margin-box">
                  <div className="flat-row"><span>安全边距</span><b>{ws.settings.marginMm.toFixed(1)} mm</b></div>
                  <input
                    className="v17-margin"
                    type="range"
                    min={0}
                    max={10}
                    step={0.5}
                    value={ws.settings.marginMm}
                    aria-label="安全边距"
                    onChange={(e) => ws.setSettings({ ...ws.settings, marginMm: Number(e.target.value) })}
                  />
                </div>
                <div className="flat-row"><span>成品比例</span><b>{selected.rectified?.paper === "a4" ? "A4 拉伸" : "保持纸真实比例"}</b></div>
                {selected.rectified ? (
                  <div className="flat-row"><span>成品像素 / dpi</span><b>{selected.rectified.width}×{selected.rectified.height}{selected.rectified.dpi ? ` · ${selected.rectified.dpi} dpi` : ""}</b></div>
                ) : null}
              </div>
            </V17Fold>

            <V17Fold id="batch" title="本批待确认" summary={`${reviewPages.length} 页`} open={folds.batch} onToggle={() => toggleFold("batch")}>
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
            </V17Fold>
          </>
        ) : (
          <div className="v17-scan-empty">
            <Icon name="i-corners" />
            <span>从左边选择一页，或先导入照片。</span>
          </div>
        )}
      </V17Inspector>
      </>
      )}
      {ws.pendingRemoval ? (
        <div className="v17-undo-toast" role="status" aria-live="polite">
          <span className="v17-undo-toast-text">
            已移除第 {String(ws.pendingRemoval.index + 1).padStart(2, "0")} 页 · {ws.pendingRemoval.filename}
          </span>
          <button type="button" onClick={ws.undoRemove}>
            撤销操作 <kbd>Ctrl+Z</kbd>
          </button>
        </div>
      ) : null}
    </V17Shell>
  )
}
