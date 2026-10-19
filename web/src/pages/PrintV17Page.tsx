import { useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"

import { artifactDownloadUrl, humanBytes, PAPER_MM } from "@/lib/docscan/contract"
import type { ScanPage } from "@/lib/docscan/use-docscan-workspace"
import { useDocscanWorkspaceContext } from "@/lib/docscan/workspace-context"
import { V17Shell, V17Statusbar } from "@/v17/V17Shell"
import { usePaneResize } from "@/v17/usePaneResize"
import { Icon } from "@/v17/sprite"

type Mode = "print" | "export"

function statusOf(page: ScanPage): { tone: "ok" | "warn"; label: string } {
  if (page.needsReview) return { tone: "warn", label: "待确认" }
  if (page.status === "failed") return { tone: "warn", label: "失败" }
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

export function PrintV17Page() {
  const ws = useDocscanWorkspaceContext()
  const [mode, setMode] = useState<Mode>("print")
  const [copies, setCopies] = useState(1)
  const [toast, setToast] = useState("")
  const toastTimer = useRef<number | null>(null)
  const dragIndex = useRef<number | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  const pages = ws.pages
  const selected = ws.selected ?? pages[0] ?? null
  const selectedIndex = selected ? pages.findIndex((p) => p.uid === selected.uid) : -1
  const review = ws.stats.review
  const exportable = ws.exportable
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

  const requestExport = () => {
    if (!exportable || ws.isExporting) return
    void ws.exportPdf()
    if (mode === "print") say("直接送印待 Windows 版；已先导出 PDF")
    else say("正在导出 PDF")
  }

  const dropOn = (to: number) => {
    const from = dragIndex.current
    dragIndex.current = null
    if (from === null || from === to || !pages[from]) return
    const uid = pages[from].uid
    const dir: -1 | 1 = from < to ? 1 : -1
    for (let i = 0; i < Math.abs(to - from); i += 1) ws.movePage(uid, dir)
  }

  const total = pages.length
  const percent = total ? (ws.stats.done / total) * 100 : 0
  const reviewPercent = total ? (review / total) * 100 : 0

  return (
    <div ref={rootRef} className="v17-print-root">
      <V17Shell
        variant="print"
        eyebrow={`${total || 0} 页 · ${review} 页待确认`}
        title="打印 / 导出"
        backHref="/toolbox/docscan"
        headStatus={total === 0 ? null : (
          <div className="print-head-status">
            <i className={`dot ${review ? "warn" : "ok"}`} />
            <span>{review ? `${review} 页待确认，仍可打印` : "全部页面已就绪"}</span>
          </div>
        )}
        status={
          <V17Statusbar
            left={
              <>
                <span className="st-count"><b>{ws.stats.done}</b> / {total} 就绪</span>
                <div className="st-bar"><i className="ok" style={{ width: `${percent}%` }} /><i className="warn" style={{ width: `${reviewPercent}%` }} /></div>
                <span className="st-review"><b>{review}</b> 待确认</span>
              </>
            }
            center={<><Icon name="i-lock" /><span>本机处理</span><i className="sep" /><span>不上传</span></>}
            right={<><span>{PAPER_MM[ws.settings.paper].label}</span><i className="sep" /><span>实际大小 100%</span><i className="sep" /><span>{ws.settings.marginMm.toFixed(1)} mm</span></>}
          />
        }
      >
        {total === 0 ? (
          <section className="v17-idle-landing">
            <div className="v17-idle-card">
              <span className="v17-idle-icon"><Icon name="i-print" /></span>
              <h2>还没有可打印的页面</h2>
              <p>回试卷扫描导入并校正页面。</p>
              <div className="v17-idle-actions">
                <Link className="btn-confirm" to="/toolbox/docscan">
                  <Icon name="i-docscan" /><span>回试卷扫描导入</span>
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
            <div className="order-tools"><span>拖动调整顺序</span><span className="pc-count">按当前顺序导出</span></div>
            {pages.length === 0 ? (
              <div className="print-empty">
                <Icon name="i-files" />
                <b>还没有可打印的页面</b>
                <Link to="/toolbox/docscan">回试卷扫描导入</Link>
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

          <section className="print-card preview-card" aria-label="打印预览">
            <header className="pc-head">
              <div><span className="pc-eyebrow">打印预览</span><h2>{selected ? `第 ${selectedIndex + 1} 页 · ${selected.filename}` : "暂无可预览页面"}</h2></div>
              <span className="pc-count">{PAPER_MM[ws.settings.paper].label} · 100%</span>
            </header>
            <div className="preview-tools"><span className="preview-note">与实际导出同一版面</span><span className="preview-note">{ws.settings.fit === "contain" ? "保持比例" : "铺满可印区"}</span></div>
            <div className="print-stage">
              {selected ? (
                <div className="print-sheet v17-page-preview">
                  {selected.rectified?.previewUrl || selected.localUrl ? (
                    <img src={selected.rectified?.previewUrl ?? selected.localUrl} alt={`第 ${selectedIndex + 1} 页预览`} />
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
            <div className="mode-seg" role="tablist" aria-label="输出方式">
              <button type="button" className={mode === "print" ? "is-on" : ""} onClick={() => setMode("print")}>打印</button>
              <button type="button" className={mode === "export" ? "is-on" : ""} onClick={() => setMode("export")}>导出 PDF</button>
            </div>

            {mode === "export" ? (
              <label className="field export-field"><span>文件名</span><input type="text" value={ws.settings.filename} placeholder="留空自动命名" onChange={(e) => ws.setSettings({ ...ws.settings, filename: e.target.value })} /></label>
            ) : null}

            <div className="settings-scroll">
              <label className="field"><span>打印机</span><select defaultValue="Canon G5800 series"><option>Canon G5800 series</option><option>系统默认</option><option>EPSON L3253</option></select></label>
              <div className="field"><span>份数</span><div className="stepper"><button type="button" onClick={() => setCopies((v) => Math.max(1, v - 1))} aria-label="减少份数">−</button><b>{copies}</b><button type="button" onClick={() => setCopies((v) => Math.min(99, v + 1))} aria-label="增加份数">+</button></div></div>
              <label className="field"><span>纸张</span><select value={ws.settings.paper} onChange={(e) => ws.setSettings({ ...ws.settings, paper: e.target.value as "a4" | "letter" })}><option value="a4">A4</option><option value="letter">Letter</option></select></label>
              <div className="field"><span>方向</span><div className="seg mini"><button type="button" className="is-on">纵向</button><button type="button">横向</button></div></div>
              <div className="field"><span>颜色</span><div className="seg mini"><button type="button" className="is-on">彩色</button><button type="button">黑白</button></div></div>
              <label className="field"><span>双面</span><select defaultValue="单面"><option>单面</option><option>长边翻转</option><option>短边翻转</option></select></label>
              <label className="field"><span>边距</span><select value={String(ws.settings.marginMm)} onChange={(e) => ws.setSettings({ ...ws.settings, marginMm: Number(e.target.value) })}><option value="0">无边距</option><option value="2">安全边距 2 mm</option><option value="3">安全边距 3 mm</option><option value="5">安全边距 5 mm</option><option value="10">安全边距 10 mm</option></select></label>
              <label className="field"><span>缩放</span><select value={ws.settings.fit} onChange={(e) => ws.setSettings({ ...ws.settings, fit: e.target.value as "contain" | "stretch" })}><option value="contain">实际大小 / 保持比例</option><option value="stretch">铺满可印区</option></select></label>
              <label className="field"><span>范围</span><select defaultValue="all"><option value="all">全部 {total} 页</option><option value="current">当前页</option></select></label>
              <label className="field"><span>质量</span><select defaultValue="standard"><option value="standard">标准</option><option value="high">高清 600 dpi</option></select></label>
              <label className="field"><span>纸盒</span><select defaultValue="auto"><option value="auto">自动</option><option value="top">上层纸盒</option></select></label>
            </div>

            {ws.stats.review > 0 ? (
              <div className="print-warning">
                <Icon name="i-info" />
                <div><b>{review} 页待确认，仍可继续</b><span>导出会使用当前处理结果；可先回去确认。</span></div>
              </div>
            ) : null}

            <div className="print-actions">
              <button className="btn-primary" type="button" onClick={requestExport} disabled={!exportable || ws.isExporting}>
                {ws.isExporting ? "正在导出…" : mode === "export" ? "导出 PDF" : `打印 ${total} 页`}
              </button>
              <button className="btn-secondary" type="button" onClick={() => { setMode(mode === "print" ? "export" : "print"); say(mode === "print" ? "已切到导出 PDF" : "已切回打印设置") }}>
                {mode === "export" ? "返回打印" : "仅导出 PDF"}
              </button>
            </div>
            <p className="privacy-note"><Icon name="i-lock" /> 原图只在本机处理，不上传</p>

            {ws.lastExport ? (
              <div className="print-result">
                <span>{ws.lastExport.filename} · {ws.lastExport.pages} 页 · {humanBytes(ws.lastExport.bytes)}</span>
                {exportUrl ? <a href={exportUrl} download={ws.lastExport.filename}>下载 PDF</a> : <Link to="/toolbox/docscan">重新导出</Link>}
              </div>
            ) : null}
            {ws.exportError ? <p className="print-error">{ws.exportError.message}</p> : null}
          </aside>
        </main>
        )}

        <div className="splitter" data-split="nav" role="separator" aria-orientation="vertical" aria-label="调整导航栏宽度；拖到最左收起为图标" tabIndex={0} />
        <div className={`toast${toast ? " is-on" : ""}`} role="status" aria-live="polite">{toast}</div>
      </V17Shell>
    </div>
  )
}
