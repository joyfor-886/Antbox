import { useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"

import type { ScanPage } from "@/lib/docscan/use-docscan-workspace"
import { useDocscanWorkspaceContext } from "@/lib/docscan/workspace-context"
import { humanBytes, PAPER_MM } from "@/lib/docscan/contract"
import { V17Shell, V17Statusbar } from "@/v17/V17Shell"
import { V17FilePane, V17Inspector } from "@/v17/V17Panes"
import { V17CornerEditor } from "@/v17/V17CornerEditor"
import { Icon } from "@/v17/sprite"

type View = "list" | "grid"

function pageStatus(page: ScanPage): { tone: "ok" | "warn"; label: string } {
  if (page.needsReview) return { tone: "warn", label: "待确认" }
  if (page.status === "failed") return { tone: "warn", label: "失败" }
  if (page.rectified || page.status === "ready") return { tone: "ok", label: "已就绪" }
  if (page.status === "uploading") return { tone: "warn", label: "上传中" }
  if (page.status === "detecting") return { tone: "warn", label: "找边中" }
  if (page.status === "rectifying") return { tone: "warn", label: "校正中" }
  return { tone: "warn", label: "待处理" }
}

function Thumb({ page, index }: { page: ScanPage; index: number }) {
  return (
    <span className="thumb">
      {page.localUrl ? <img src={page.localUrl} alt="" draggable={false} /> : <i className="thumb-lines" />}
      <em className="mono">{String(index + 1).padStart(2, "0")}</em>
    </span>
  )
}

export function DocScanV17Page() {
  const ws = useDocscanWorkspaceContext()
  const inputRef = useRef<HTMLInputElement>(null)
  const [filter, setFilter] = useState<"all" | "review">("all")
  const [view, setView] = useState<View>("list")
  const [drawerOpen, setDrawerOpen] = useState(false)

  const selectedIndex = ws.pages.findIndex((p) => p.uid === ws.selectedUid)
  const reviewPages = ws.pages.filter((p) => p.needsReview)
  const filtered = filter === "review" ? reviewPages : ws.pages
  const selected = ws.selected
  const selectedStatus = selected ? pageStatus(selected) : null
  const percent = ws.stats.total ? (ws.stats.done / ws.stats.total) * 100 : 0
  const reviewPercent = ws.stats.total ? (ws.stats.review / ws.stats.total) * 100 : 0

  const pick = () => inputRef.current?.click()

  useEffect(() => {
    if (!drawerOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false)
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [drawerOpen])

  const status = (
    <V17Statusbar
      left={
        <>
          <span className="st-count"><b>{ws.stats.done}</b> / {ws.stats.total} 就绪</span>
          <div className="st-bar"><i className="ok" style={{ width: `${percent}%` }} /><i className="warn" style={{ width: `${reviewPercent}%` }} /></div>
          <span className="st-review"><b>{ws.stats.review}</b> 待确认</span>
        </>
      }
      center={
        <>
          <Icon name="i-lock" />
          <span>原图只在本机处理</span>
          <i className="sep" />
          <span>暂存 15 分钟后清理</span>
        </>
      }
      right={
        <>
          <span>内核 0.1.0</span><i className="sep" /><span>CPU</span>
          <i className="sep" /><span>{ws.isBusy ? `处理中 ${ws.queuedTasks}` : "本机处理"}</span>
        </>
      }
    />
  )

  return (
    <V17Shell
      eyebrow="本批文件 · 试卷扫描"
      title={selected ? `第 ${selectedIndex + 1} 页 · ${selected.filename}` : "试卷扫描"}
      badge={
        selected ? (
          <span className={`pill ${selectedStatus?.tone === "warn" ? "coral" : "soft"}`}>
            {selectedStatus?.label}
          </span>
        ) : null
      }
      search
      status={status}
    >
      <V17FilePane
        label="本批文件"
        title="试卷扫描"
        count={`${ws.pages.length} 页`}
        className={view === "grid" ? "is-grid-view" : ""}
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
<button className="import" type="button" onClick={pick}>
          <Icon name="i-plus" />
          <span>导入照片</span>
          <span className="import-hint">也可拖入</span>
        </button>
        <input
          ref={inputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files?.length) ws.addFiles(e.target.files)
            e.target.value = ""
          }}
        />
        {ws.importNotes.length > 0 ? (
          <div className="import-notes" role="status">
            {ws.importNotes.slice(0, 2).map((note) => <p key={note}>{note}</p>)}
          </div>
        ) : null}
      
        </>}
      >

        

        

        <div className="filelist" role="list">
          {filtered.length === 0 ? (
            <div className="file-empty">
              <Icon name="i-files" />
              <span>{ws.pages.length === 0 ? "还没有照片" : "没有待确认的页面"}</span>
              <button type="button" className="text-btn" onClick={pick}>导入照片</button>
            </div>
          ) : (
            filtered.map((page) => {
              const index = ws.pages.findIndex((p) => p.uid === page.uid)
              const status = pageStatus(page)
              return (
                <button
                  key={page.uid}
                  type="button"
                  className={`file-row${page.uid === ws.selectedUid ? " is-on" : ""}${status.tone === "ok" ? " is-done" : ""}${status.tone === "warn" ? " is-warn" : ""}`}
                  onClick={() => ws.setSelectedUid(page.uid)}
                  title={page.error?.message ?? page.reasonDetail ?? page.filename}
                >
                  <Thumb page={page} index={index} />
                  <span className="file-info">
                    <b>{page.filename}</b>
                    <span className="file-meta">{page.imageSize ? `${page.imageSize.width} × ${page.imageSize.height}` : "读取中"} · {humanBytes(page.bytes)}</span>
                    <span className={`file-status ${status.tone}`}><i />{status.label}</span>
                  </span>
                </button>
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
                <button key={page.uid} type="button" className={`grid-card${page.uid === ws.selectedUid ? " is-on" : ""}`} onClick={() => ws.setSelectedUid(page.uid)}>
                  <Thumb page={page} index={index} />
                  <span className="grid-name">{page.filename}</span>
                  <span className="grid-meta">{humanBytes(page.bytes)}</span>
                  <span className={`grid-status ${status.tone}`}><i className="dot" />{status.label}</span>
                </button>
              )
            })}
          </div>
        ) : null}

        
      </V17FilePane>

      <section className={`preview-pane v17-scan-preview${drawerOpen ? " file-open" : ""}`}>
        <button className="file-toggle" type="button" aria-label="打开文件仓" aria-expanded={drawerOpen} onClick={() => setDrawerOpen((v) => !v)}>
          <Icon name="i-files" />
          <span className="file-badge">{ws.pages.length}</span>
        </button>
        <aside className="file-drawer" aria-label="本批文件">
          <div className="drawer-head">
            <div><span>本批文件</span><b>{ws.pages.length} 页</b></div>
            <button className="drawer-close" type="button" aria-label="关闭文件仓" onClick={() => setDrawerOpen(false)}><Icon name="i-close" /></button>
          </div>
          <div className="drawer-sum"><span>{ws.stats.done} 就绪</span><span>{ws.stats.review} 待确认</span></div>
          <div className="drawer-list">
            {ws.pages.map((page, index) => {
              const status = pageStatus(page)
              return (
                <button key={page.uid} className={`drawer-row${page.uid === ws.selectedUid ? " is-on" : ""}`} type="button" title={`${page.filename} · ${status.label}`} onClick={() => ws.setSelectedUid(page.uid)}>
                  <span className="dnum mono">{String(index + 1).padStart(2, "0")}</span>
                  <span className="dthumb">{page.localUrl ? <img src={page.localUrl} alt="" /> : null}</span>
                  <span className="dname">{page.filename}</span>
                  <span className={`dstatus ${status.tone}`}><i className={`dot ${status.tone}`} />{status.label}</span>
                </button>
              )
            })}
          </div>
          <button className="drawer-import" type="button" onClick={pick}><Icon name="i-plus" /><span>导入照片</span></button>
        </aside>
        <div className="v17-scan-editor">
          {selected ? (
            <V17CornerEditor
              page={selected}
              onChange={(quad) => ws.setLiveQuad(selected.uid, quad)}
              onCommit={(quad) => ws.commitQuad(selected.uid, quad)}
            />
          ) : (
            <div className="stage-empty">
              <Icon name="i-corners" />
              <b>左边选一张照片</b>
              <span>导入后会先自动找边，拖四个角确认后再校正。</span>
              <button type="button" className="btn-secondary" onClick={pick}>导入照片</button>
            </div>
          )}
        </div>
      </section>

      <V17Inspector
        action={<>

          <button
            className="btn-confirm"
            type="button"
            disabled={!selected?.quad || selected?.status === "rectifying"}
            onClick={() => selected && ws.runRectifyForSelected(selected.uid)}
          >
            <Icon name="i-corners" />
            <span>{!selected ? "先选一张照片" : selected.status === "rectifying" ? "正在校正…" : "按当前四角校正"}</span>
            <Icon name="i-arrow" className="ic arrow" />
          </button>
          <Link className="btn-print-entry" to="/toolbox/print" title="进入打印/导出页">
            <Icon name="i-print" />
            <span>打印 / 导出…</span>
          </Link>
          <p className="action-note">
            {ws.stats.review > 0 ? `${ws.stats.review} 页待确认 · 打印页会提示，不阻断` : "可以进入打印 / 导出"}
          </p>
        
        </>}
      >

          <header className="insp-head">
            <div className="insp-kicker">
              <span>{selected ? `第 ${String(selectedIndex + 1).padStart(2, "0")} 页` : "未选择页面"}</span>
              {selectedStatus ? <span className={`pill ${selectedStatus.tone === "warn" ? "coral" : "soft"}`}>{selectedStatus.label}</span> : null}
            </div>
            <h2>{selected ? (selected.status === "failed" ? "这一页读不出来" : selected.needsReview ? "四角需要你看一眼" : "这一页可以出片") : "先选一张照片"}</h2>
            <p>{selected ? (selected.status === "failed" ? "先点「重新找边」重试；还不行就换一张照片。" : selected.needsReview ? "自动找边没把握。拖四个角贴合纸边，再按当前四角校正。" : "角点已经可用，需要时也可以继续微调。") : "从左边选择页面，或者先导入照片。"}</p>
          </header>

          {selected ? (
            <>
              <div className="tool-row">
                <button type="button" onClick={() => ws.resetQuad(selected.uid)} disabled={!selected.quad}><Icon name="i-corners" /><span>重置四角</span></button>
                <button type="button" onClick={() => ws.retryPage(selected.uid)}><Icon name="i-rescan" /><span>重新找边</span></button>
                <button type="button" onClick={() => ws.runRectifyForSelected(selected.uid)} disabled={!selected.quad || selected.status === "rectifying"}><Icon name="i-rotate" /><span>校正</span></button>
              </div>

              <section className="ins-section">
                <div className="ins-label">本页设置</div>
                <div className="flat-list">
                  <button className="flat-row" type="button" onClick={() => ws.setSettings({ ...ws.settings, paper: ws.settings.paper === "a4" ? "letter" : "a4" })}>
                    <span>纸张</span><b>{PAPER_MM[ws.settings.paper].label}</b><Icon name="i-chev" />
                  </button>
                  <button className="flat-row" type="button" onClick={() => ws.setSettings({ ...ws.settings, fit: ws.settings.fit === "contain" ? "stretch" : "contain" })}>
                    <span>缩放</span><b>{ws.settings.fit === "contain" ? "保持比例" : "铺满可印区"}</b><Icon name="i-chev" />
                  </button>
                  <div className="flat-row">
                    <span>安全边距</span><b>{ws.settings.marginMm.toFixed(1)} mm</b>
                  </div>
                </div>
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
              </section>

              {reviewPages.length > 0 ? (
                <section className="ins-section">
                  <div className="ins-label">本批待确认</div>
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
                  <p className="ins-note">确认后可以继续下一张；打印页会提示未确认页，但不会阻断。</p>
                </section>
              ) : null}
            </>
          ) : null}
        
      </V17Inspector>
    </V17Shell>
  )
}
