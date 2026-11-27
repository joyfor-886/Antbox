import { useEffect, useMemo, useRef, useState } from "react"
import { Link } from "react-router-dom"

import { artifactDownloadUrl, humanBytes, PAPER_MM } from "@/lib/imagefix/contract"
import { buildPrintDocument, printInBrowser } from "@/lib/imagefix/print-document"
import { artifactHandleOf, resultFullUrlOf, resultPreviewOf } from "@/lib/imagefix/use-imagefix-workspace"
import type { ScanPage } from "@/lib/imagefix/use-imagefix-workspace"
import { useImageFixWorkspaceContext } from "@/lib/imagefix/workspace-context"
import { desktopBridge } from "@/lib/desktop"
import type { DesktopPrinter } from "@/lib/desktop"
import { Shell, Statusbar } from "@/ui/Shell"
import { usePaneResize } from "@/ui/usePaneResize"
import { Icon } from "@/ui/sprite"

type Mode = "print" | "export"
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

export function PrintPage() {
  const ws = useImageFixWorkspaceContext()
  const [mode, setMode] = useState<Mode>("print")
  const [copies, setCopies] = useState(1)
  const [landscape, setLandscape] = useState(false)
  const [color, setColor] = useState(true)
  const [duplex, setDuplex] = useState<Duplex>("simplex")
  const [range, setRange] = useState<"all" | "current">("all")
  const [submitMode, setSubmitMode] = useState<SubmitMode>("dialog")
  const [printers, setPrinters] = useState<DesktopPrinter[]>([])
  const [defaultPrinter, setDefaultPrinter] = useState("")
  const [printerName, setPrinterName] = useState("")
  const [printBusy, setPrintBusy] = useState(false)
  const [printError, setPrintError] = useState("")
  const [outputError, setOutputError] = useState("")
  const [toast, setToast] = useState("")
  // C-1（2026-10-18 店主改判）：打印/导出入口**始终可用、不弹二次确认、不禁用、不阻断**。
  // 有跳过页时用页内非模态的「再点一次确认」代替 window.confirm —— 既不冻结主线程、
  // 也不把「跳过页」升级成模态阻塞。第一次点只把提示点亮，第二次点真的执行。
  const [skipArmed, setSkipArmed] = useState(false)
  const toastTimer = useRef<number | null>(null)
  const dragIndex = useRef<number | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  const printApi = useMemo(() => desktopBridge()?.print, [])
  const pages = ws.pages
  const selected = ws.selected ?? pages[0] ?? null
  const selectedIndex = selected ? pages.findIndex((p) => p.uid === selected.uid) : -1
  const review = ws.stats.review
  const failed = ws.stats.failed
  const total = pages.length
  const ready = ws.outputPlan.ready.length
  const skipped = ws.outputPlan.skipped
  const blankSkipped = skipped.filter((row) => row.reason === "空白页").length
  const skippedText = skipped.map((row) => `第 ${row.index} 页（${row.reason}）`).join("、")
  const selectedReady = !!selected && !!artifactHandleOf(selected)
  const selectedPreview = selected ? resultFullUrlOf(selected) ?? selected.localUrl : null
  const printCount = range === "current" ? (selectedReady ? 1 : 0) : ready
  const busy = ws.isExporting || printBusy
  const exportUrl = ws.lastExport ? artifactDownloadUrl(ws.lastExport.result) : null

  const say = (message: string) => {
    setToast(message)
    if (toastTimer.current) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(""), 2600)
  }

  useEffect(() => {
    return () => {
      if (toastTimer.current) window.clearTimeout(toastTimer.current)
    }
  }, [])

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

  usePaneResize<"nav" | "order" | "settings">({
    rootRef,
    appSelector: ".app.is-print",
    keys: ["nav", "order", "settings"],
    min: { nav: 68, order: 260, settings: 320 },
    max: { nav: 320, order: 380, settings: 440 },
    fallback: () => ({ nav: 240, order: 300, settings: 356 }),
    cssVars: { nav: "--nav", order: "--order-w", settings: "--settings-w" },
    storageKey: "ant-toolbox-print-panes-v1",
    selector: '.splitter[data-split="nav"], .print-resize[data-resize]',
    keyOf: (el) => el.dataset.resize === "order" ? "order" : el.dataset.resize === "settings" ? "settings" : "nav",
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

  const handleExport = () => {
    setOutputError("")
    if (ready === 0) {
      setOutputError("没有任何一页完成校正，无法导出。")
      return
    }
    if (!confirmSkipInline("导出")) return
    ws.exportPdf({ allowSkip: true })
  }

  const handlePrint = async () => {
    if (busy) return
    setOutputError("")
    setPrintError("")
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

    const subset = range === "current" && selected ? [selected] : ws.outputPlan.ready
    const images: string[] = []
    for (let i = 0; i < subset.length; i += 1) {
      const handle = artifactHandleOf(subset[i])
      const url = handle ? artifactDownloadUrl({ id: handle }) : null
      if (!url) {
        const realIndex = pages.findIndex((page) => page.uid === subset[i].uid) + 1
        setPrintError(`第 ${realIndex} 页缺少可打印的成品图，已停止打印。`)
        return
      }
      images.push(url)
    }
    if (images.length === 0) {
      setPrintError("没有可打印的页面。")
      return
    }
    if (printApi && submitMode === "direct" && printers.length === 0) {
      setPrintError("没有检测到可用打印机，无法直接送印。")
      return
    }

    setPrintBusy(true)
    try {
      const paper = PAPER_MM[ws.settings.paper]
      const html = buildPrintDocument({
        images,
        widthMm: paper.w,
        heightMm: paper.h,
        marginMm: ws.settings.marginMm,
        fit: ws.settings.fit,
        landscape,
        title: ws.settings.filename.trim() || "打印",
      })
      if (printApi) {
        const result = await printApi.printDocument(html, {
          silent: submitMode === "direct",
          deviceName: printerName || undefined,
          copies,
          color,
          duplexMode: duplex,
          landscape,
          paper: ws.settings.paper,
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
    <div ref={rootRef} className="ab-print-root">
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
            right={<><span>{PAPER_MM[ws.settings.paper].label}</span><i className="sep" /><span>实际大小 100%</span><i className="sep" /><span>{ws.settings.marginMm.toFixed(1)} mm</span></>}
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
              </div>
            </div>
          </section>
        ) : (
        <main className="print-main">
          <section className="print-card order-card" aria-label="打印页序">
            <header className="pc-head">
              <div><span className="pc-eyebrow">页序</span><h2>打印顺序</h2></div>
              <span className="pc-count"><b>{total}</b> 页</span>
            </header>
            {pages.length === 0 ? (
              <div className="print-empty">
                <Icon name="i-files" />
                <b>还没有可打印的页面</b>
                <Link to="/toolbox/imagefix">回图片矫正导入</Link>
              </div>
            ) : (
              <div className="order-list">
                {pages.map((page, index) => {
                  const status = statusOf(page)
                  return (
                    <div
                      key={page.uid}
                      className={`order-row${selected?.uid === page.uid ? " is-on" : ""}${status.tone === "warn" ? " is-warn" : ""}`}
                      draggable
                      onDragStart={() => { dragIndex.current = index }}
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
          </section>

          <div className="print-resize" data-resize="order" role="separator" aria-orientation="vertical" aria-label="调整页序栏宽度" tabIndex={0} />

          <section className="print-card preview-card" aria-label="打印预览" title="预览与实际导出同一版面">
            <header className="pc-head">
              <div><span className="pc-eyebrow">打印预览</span><h2>{selected ? `第 ${selectedIndex + 1} 页 · ${selected.filename}` : "暂无可预览页面"}</h2></div>
              <span className="pc-count">{PAPER_MM[ws.settings.paper].label} · 100%</span>
            </header>
            <div className="print-stage">
              {selected ? (
                <div className="print-sheet ab-page-preview">
                  {selectedPreview ? (
                    <img
                      src={selectedPreview}
                      alt={`第 ${selectedIndex + 1} 页预览`}
                      onError={(e) => {
                        if (!selected) return
                        const fallback = resultPreviewOf(selected) ?? selected.localUrl
                        if (fallback && e.currentTarget.src !== fallback) e.currentTarget.src = fallback
                      }}
                    />
                  ) : (
                    <span className="print-page-placeholder">这一页还没有可预览的画面</span>
                  )}
                </div>
              ) : (
                <div className="print-page-placeholder">先导入照片并校正</div>
              )}
            </div>
            <footer className="preview-foot">
              <button className="icon-btn" type="button" aria-label="上一页" onClick={() => selected && ws.setSelectedUid(pages[Math.max(0, selectedIndex - 1)]?.uid ?? selected.uid)}><Icon name="i-chev" /></button>
              <span className="preview-page">{selected ? `第 ${selectedIndex + 1} / ${total} 张` : `第 0 / ${total} 张`}</span>
              <button className="icon-btn" type="button" aria-label="下一页" onClick={() => selected && ws.setSelectedUid(pages[Math.min(pages.length - 1, selectedIndex + 1)]?.uid ?? selected.uid)}><Icon name="i-chev" /></button>
              <span className="preview-spec">{ws.settings.marginMm.toFixed(1)} mm</span>
            </footer>
          </section>

          <div className="print-resize" data-resize="settings" role="separator" aria-orientation="vertical" aria-label="调整打印设置栏宽度" tabIndex={0} />

          <aside className="print-card settings-card" aria-label="打印设置">
            <header className="pc-head"><div><span className="pc-eyebrow">输出</span><h2>打印设置</h2></div></header>
            <div className="mode-seg" role="tablist" aria-label="输出方式" title="网页版打印会打开系统打印对话框：打印机、份数、颜色、双面在对话框里选；纸张、方向、边距、缩放与导出保持同一版面">
              <button type="button" className={mode === "print" ? "is-on" : ""} onClick={() => setMode("print")}>打印</button>
              <button type="button" className={mode === "export" ? "is-on" : ""} onClick={() => setMode("export")}>导出 PDF</button>
            </div>

            {mode === "export" ? (
              <label className="field export-field"><span>文件名</span><input type="text" value={ws.settings.filename} placeholder="留空自动命名" onChange={(e) => ws.setSettings({ ...ws.settings, filename: e.target.value })} /></label>
            ) : null}

            <div className="settings-scroll">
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
                <div className="field"><span>份数</span><div className="stepper"><button type="button" onClick={() => setCopies((v) => Math.max(1, v - 1))} aria-label="减少份数">−</button><b>{copies}</b><button type="button" onClick={() => setCopies((v) => Math.min(99, v + 1))} aria-label="增加份数">+</button></div></div>
              ) : null}
              <label className="field"><span>纸张</span><select value={ws.settings.paper} onChange={(e) => ws.setSettings({ ...ws.settings, paper: e.target.value as "a4" | "letter" })}><option value="a4">A4</option><option value="letter">Letter</option></select></label>
              {mode === "print" ? (
                <div className="field"><span>方向</span><div className="seg mini"><button type="button" className={landscape ? "" : "is-on"} onClick={() => setLandscape(false)}>纵向</button><button type="button" className={landscape ? "is-on" : ""} onClick={() => setLandscape(true)}>横向</button></div></div>
              ) : null}
              {mode === "print" ? (
                <div className="field"><span>颜色</span><div className="seg mini"><button type="button" className={color ? "is-on" : ""} onClick={() => setColor(true)}>彩色</button><button type="button" className={color ? "" : "is-on"} onClick={() => setColor(false)}>黑白</button></div></div>
              ) : null}
              {mode === "print" ? (
                <label className="field"><span>双面</span><select value={duplex} onChange={(e) => setDuplex(e.target.value as Duplex)}><option value="simplex">单面</option><option value="longEdge">长边翻转</option><option value="shortEdge">短边翻转</option></select></label>
              ) : null}
              <label className="field"><span>边距</span><select value={String(ws.settings.marginMm)} onChange={(e) => ws.setSettings({ ...ws.settings, marginMm: Number(e.target.value) })}><option value="0">无边距</option><option value="2">安全边距 2 mm</option><option value="3">安全边距 3 mm</option><option value="5">安全边距 5 mm</option><option value="10">安全边距 10 mm</option></select></label>
              <label className="field"><span>缩放</span><select value={ws.settings.fit} onChange={(e) => ws.setSettings({ ...ws.settings, fit: e.target.value as "contain" | "stretch" })}><option value="contain">实际大小 / 保持比例</option><option value="stretch">铺满可印区</option></select></label>
              {mode === "print" ? (
                <label className="field"><span>范围</span><select value={range} onChange={(e) => setRange(e.target.value as "all" | "current")}><option value="all">全部 {ready} 页（可导出）</option><option value="current">当前页（第 {selectedIndex + 1} 页）</option></select></label>
              ) : null}
              {mode === "print" && printApi ? (
                <div className="field"><span>方式</span><div className="seg mini"><button type="button" className={submitMode === "dialog" ? "is-on" : ""} onClick={() => setSubmitMode("dialog")}>系统对话框</button><button type="button" className={submitMode === "direct" ? "is-on" : ""} onClick={() => setSubmitMode("direct")}>直接送印</button></div></div>
              ) : null}
              {mode === "print" && !printApi ? (
                <p className="print-hint">打印会打开系统打印对话框。</p>
              ) : null}
            </div>

            {/* 导出成功后不再保留阻断式警告：结果行本身已经说明导出了几页、跳过了几页。 */}
            {ws.lastExport ? null : skipped.length > 0 ? (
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
                onClick={mode === "print" ? () => { void handlePrint() } : handleExport}
                disabled={total === 0 || ready === 0 || (mode === "print" && range === "current" && !selectedReady) || busy}
              >
                {mode === "export" ? (ws.isExporting ? "正在导出…" : `导出 ${ready} 页 PDF`) : printBusy ? "正在提交打印…" : `打印 ${printCount} 页`}
              </button>
            </div>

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
              <p className="print-error">{printError || outputError || ws.exportError?.message}</p>
            ) : null}
          </aside>
        </main>
        )}

        <div className="splitter" data-split="nav" role="separator" aria-orientation="vertical" aria-label="调整导航栏宽度；拖到最左收起为图标" tabIndex={0} />
        <div className={`toast${toast ? " is-on" : ""}`} role="status" aria-live="polite">{toast}</div>
      </Shell>
    </div>
  )
}
