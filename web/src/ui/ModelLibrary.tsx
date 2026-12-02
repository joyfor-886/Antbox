import { useCallback, useEffect, useRef, useState, type RefObject } from "react"

import { displayFailure, kernelClient, type ModelEntry, type ModelsReport } from "@/lib/kernel-client"
import { Icon } from "./sprite"

function mb(bytes?: number | null) {
  if (!bytes) return ""
  return `${(bytes / 1048576).toFixed(bytes > 10 * 1048576 ? 0 : 1)} MB`
}

function useDialogFocus(open: boolean, onClose: () => void, dialogRef: RefObject<HTMLElement | null>) {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    if (!open) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const dialog = dialogRef.current
    const focusables = () => Array.from(dialog?.querySelectorAll<HTMLElement>(
      'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]',
    ) ?? []).filter((el) => el.getClientRects().length > 0)
    focusables()[0]?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        closeRef.current()
        return
      }
      if (e.key !== "Tab") return
      const items = focusables()
      const first = items[0]
      const last = items[items.length - 1]
      if (!first || !last) {
        e.preventDefault()
        dialog?.focus()
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("keydown", onKey)
      if (previous?.isConnected) previous.focus()
    }
  }, [dialogRef, open])
}

function taskLabel(task: string) {
  if (task === "upscale") return "高清重绘"
  if (task === "face-restore") return "人脸修复"
  if (task === "doc-dewarp") return "文档展平"
  return "自定义模型"
}

/**
 * 装完该去哪儿用。
 *
 * 原来两条安装路径都硬写「回到证件照页点「高清重绘」」，于是刚装好 DocShadow 或 UVDoc
 * 的人被告知去证件照页 —— 那页根本不读这份权重。去向必须跟着 task 走。
 */
function whereToUse(task: string | undefined): string {
  if (task === "upscale") return "回到证件照页点「高清重绘」即可使用。"
  if (task === "doc-deshadow") return "回到图片矫正，勾上「AI 强去阴影」再点一次增强即可生效。"
  if (task === "doc-dewarp") return "回到图片矫正的「拉直」里选择。"
  if (task === "doc-corner") return "回到图片矫正的曲边档：自动预置会拿它给四角初值。"
  if (task === "doc-erase") return "回到图片矫正的「擦除」：这一档要有本地手写擦除件才走 AI。"
  return "回到对应工作面即可使用。"
}

function LicenseChip({ entry }: { entry: ModelEntry }) {
  const commercial = entry.commercialUse
  const confirmed = commercial === "confirmed"
  const allowed = commercial === "allowed" || confirmed
  const label = confirmed ? "商用已确认" : allowed ? "商用可用" : commercial === "forbidden" ? "禁止商用" : "许可待确认"
  return <span className={`ab-model-chip${allowed ? " is-ok" : " is-warn"}`}>{label}</span>
}

function ModelCard({
  entry, busy, armed, onInstall, onRemove, onArm,
}: {
  entry: ModelEntry
  busy: boolean
  armed: boolean
  onInstall: (entry: ModelEntry, file: File | null) => void
  onRemove: (id: string) => void
  onArm: (id: string | null) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const expected = entry.files?.[0]
  const installed = Boolean(entry.installed)
  return (
    <div className={`ab-model-card${installed ? " is-installed" : ""}`}>
      <div className="ab-model-card-top">
        <div>
          <b>{entry.name}</b>
          <span className="ab-model-sub">
            {taskLabel(entry.task)}
            {entry.scale ? ` · ${entry.scale}×` : ""}
            {expected?.bytes ? ` · ${mb(expected.bytes)}` : ""}
          </span>
        </div>
        <div className="ab-model-badges">
          {entry.recommended ? <span className="ab-model-chip is-rec">推荐</span> : null}
          <LicenseChip entry={entry} />
          {installed ? <span className="ab-model-chip is-ok">已安装</span> : null}
        </div>
      </div>
      {entry.warning ? <p className="ab-model-warning">{entry.warning}</p> : null}
      <p className="ab-model-desc">{entry.notes || entry.licenseNote}</p>
      {entry.task === "doc-dewarp" && entry.sourceNote ? <p className="ab-model-hint">来源：{entry.sourceNote}</p> : null}
      <div className="ab-model-meta">
        <span>{entry.license}</span>
        {expected?.name ? <span>文件：{expected.name}</span> : null}
      </div>
      <div className="ab-model-actions">
        {entry.sourceUrl ? (
          <a className="ab-model-link" href={entry.sourceUrl} target="_blank" rel="noreferrer">
            打开模型页面 <Icon name="i-arrow" />
          </a>
        ) : null}
        {entry.mirrorUrl ? (
          <a className="ab-model-link is-quiet" href={entry.mirrorUrl} target="_blank" rel="noreferrer">镜像页</a>
        ) : null}
        <span className="ab-model-spacer" />
        {entry.installable ? (
          <>
            <input
              ref={inputRef}
              type="file"
              accept=".onnx"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0] ?? null
                e.target.value = ""
                onInstall(entry, file)
              }}
            />
            <button type="button" className="ab-model-btn" disabled={busy} onClick={() => inputRef.current?.click()}>
              <Icon name="i-plus" />
              {busy ? "校验并安装…" : installed ? "重新安装" : "从本地安装"}
            </button>
          </>
        ) : <span className="ab-model-chip is-quiet">运行时未接入</span>}
        {installed ? (
          <button
            type="button"
            className={`ab-model-btn is-danger${armed ? " is-armed" : ""}`}
            onClick={() => armed ? onRemove(entry.id) : onArm(entry.id)}
          >
            {armed ? "确认移除？" : "移除"}
          </button>
        ) : null}
      </div>
    </div>
  )
}

export function ModelLibrary({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [report, setReport] = useState<ModelsReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [armed, setArmed] = useState<string | null>(null)
  const [customOpen, setCustomOpen] = useState(false)
  const [customName, setCustomName] = useState("")
  const [customScale, setCustomScale] = useState(2)
  const [customBusy, setCustomBusy] = useState(false)
  const [customTask, setCustomTask] = useState<"upscale" | "doc-dewarp">("upscale")
  const [customLicense, setCustomLicense] = useState("")
  const [customSourceUrl, setCustomSourceUrl] = useState("")
  const [customSourceNote, setCustomSourceNote] = useState("")
  const [customLicenseNote, setCustomLicenseNote] = useState("")
  const [customCommercialConfirmed, setCustomCommercialConfirmed] = useState(false)
  const customRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLElement>(null)
  const armTimer = useRef<number | null>(null)
  const canInstallCustom = customTask === "upscale" || Boolean(
    customLicense
    && (customSourceUrl.trim() || customSourceNote.trim())
    && (customLicense !== "commercial-written" || customLicenseNote.trim())
    && customCommercialConfirmed,
  )

  useDialogFocus(open, onClose, dialogRef)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    const res = await kernelClient.listModels()
    if (res.ok) setReport(res.data)
    else setError(displayFailure(res.error))
    setLoading(false)
  }, [])

  useEffect(() => {
    if (open) void refresh()
    if (!open) {
      setNotice(null)
      setError(null)
      setArmed(null)
    }
  }, [open, refresh])

  useEffect(() => () => { if (armTimer.current) window.clearTimeout(armTimer.current) }, [])

  if (!open) return null

  const arm = (id: string | null) => {
    setArmed(id)
    if (armTimer.current) window.clearTimeout(armTimer.current)
    if (id) armTimer.current = window.setTimeout(() => setArmed(null), 3000)
  }

  const install = async (entry: ModelEntry, file: File | null) => {
    if (!file) return
    setBusyId(entry.id)
    setError(null)
    setNotice(null)
    const form = new FormData()
    form.append("modelId", entry.id)
    form.append("file", file)
    const res = await kernelClient.installModel(form)
    setBusyId(null)
    if (res.ok) {
      setNotice(`${res.data.name} 已安装；${whereToUse(res.data.task ?? entry.task)}`)
      await refresh()
      window.dispatchEvent(new Event("ant:models-changed"))
    } else {
      setError(displayFailure(res.error))
    }
  }

  const installCustom = async (file: File | null) => {
    if (!file) return
    setCustomBusy(true)
    setError(null)
    setNotice(null)
    const form = new FormData()
    form.append("modelId", "custom")
    form.append("name", customName.trim() || file.name.replace(/\.onnx$/i, ""))
    form.append("scale", String(customScale))
    form.append("task", customTask)
    if (customTask === "doc-dewarp") {
      form.append("license", customLicense)
      form.append("sourceUrl", customSourceUrl.trim())
      form.append("sourceNote", customSourceNote.trim())
      form.append("licenseNote", customLicenseNote.trim())
      form.append("commercialConfirmed", customCommercialConfirmed ? "yes" : "no")
    }
    form.append("file", file)
    const res = await kernelClient.installModel(form)
    setCustomBusy(false)
    if (res.ok) {
      setNotice(`${res.data.name} 已安装；${whereToUse(res.data.task ?? customTask)}`)
      setCustomOpen(false)
      setCustomName("")
      await refresh()
      window.dispatchEvent(new Event("ant:models-changed"))
    } else {
      setError(displayFailure(res.error))
    }
  }

  const remove = async (id: string) => {
    setError(null)
    const res = await kernelClient.removeModel(id)
    if (res.ok) {
      setNotice("已移除本地模型文件。")
      setArmed(null)
      await refresh()
      window.dispatchEvent(new Event("ant:models-changed"))
    } else {
      setError(displayFailure(res.error))
    }
  }

  const catalog = report?.catalog ?? []
  const installed = report?.installedAll ?? report?.installed ?? []
  const installedIds = new Set(installed.map((m) => m.id))
  const catalogRows = catalog.map((entry) => ({ ...entry, installed: entry.installed ?? installedIds.has(entry.id) }))
  const customInstalled = installed.filter((m) => m.custom)

  return (
    <div className="ab-model-mask" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <section ref={dialogRef} tabIndex={-1} className="ab-model-dialog" role="dialog" aria-modal="true" aria-labelledby="ab-model-title">
        <header className="ab-model-head">
          <div>
            <span className="ab-model-kicker">设置 · 本地模型</span>
            <h2 id="ab-model-title">模型库</h2>
            <p>文件只留在本机。放大模型可从模型页面下载；展平模型安装前需确认许可与来源。</p>
          </div>
          <button type="button" className="ab-model-close" aria-label="关闭模型库" onClick={onClose}><Icon name="i-close" /></button>
        </header>

        <div className="ab-model-body">
          {loading ? <div className="ab-model-empty" role="status"><Icon name="i-scan" /><b>正在读模型目录…</b></div> : null}
          {error ? (
            <div className="ab-model-error" role="alert">
              <Icon name="i-info" />
              <div><b>没读成/没装成</b><span>{error}</span></div>
              <button type="button" onClick={() => void refresh()}>重试</button>
            </div>
          ) : null}
          {notice ? <div className="ab-model-notice" role="status"><Icon name="i-check" /><span>{notice}</span></div> : null}
          {report?.catalogError ? <div className="ab-model-warn-line">{report.catalogError}</div> : null}

          <section className="ab-model-section">
            <div className="ab-model-section-head">
              <h3>本机已安装</h3>
              <span>{installed.length ? `${installed.length} 个` : "还没有模型"}</span>
            </div>
            {installed.length === 0 ? (
              <div className="ab-model-empty is-small"><span>先装一个放大或文档展平模型，再到对应页面使用。</span></div>
            ) : (
              <div className="ab-model-installed">
                {installed.map((m) => (
                  <div className="ab-model-install-row" key={m.id}>
                    <div>
                      <b>{m.name}</b>
                      <span>{taskLabel(m.task)}{m.scale ? ` · ${m.scale}×` : ""} · {m.custom ? "自定义" : "目录模型"} · {mb(m.bytes)}</span>
                      {m.task === "doc-dewarp" ? (
                        <details className="ab-model-provenance">
                          <summary>许可与来源</summary>
                          <span>许可：{m.license}{m.commercialUse === "confirmed" ? " · 商用已确认" : ""}</span>
                          {m.sourceNote ? <span>来源：{m.sourceNote}</span> : null}
                          {m.sourceUrl ? <a href={m.sourceUrl} target="_blank" rel="noreferrer">查看来源页面</a> : null}
                          {m.licenseNote ? <span>授权说明：{m.licenseNote}</span> : null}
                        </details>
                      ) : null}
                    </div>
                    <div className="ab-model-row-actions">
                      {m.status === "broken" ? <span className="ab-model-chip is-warn">文件不完整</span> : <span className="ab-model-chip is-ok">可用</span>}
                      <button
                        type="button"
                        className={`ab-model-btn is-danger${armed === m.id ? " is-armed" : ""}`}
                        onClick={() => armed === m.id ? void remove(m.id) : arm(m.id)}
                      >
                        {armed === m.id ? "确认移除？" : "移除"}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="ab-model-section">
            <div className="ab-model-section-head">
              <h3>推荐与目录</h3>
              <span>{report ? "安装位置：本机模型文件夹" : ""}</span>
            </div>
            <div className="ab-model-list">
              {catalogRows.map((entry) => (
                <ModelCard
                  key={entry.id}
                  entry={entry}
                  busy={busyId === entry.id}
                  armed={armed === entry.id}
                  onInstall={(model, file) => void install(model, file)}
                  onRemove={(id) => void remove(id)}
                  onArm={arm}
                />
              ))}
            </div>
          </section>

          <section className="ab-model-section">
            <button
              type="button"
              className="ab-model-custom-toggle"
              aria-expanded={customOpen}
              aria-controls="ab-custom-model-form"
              onClick={() => setCustomOpen((v) => !v)}
            >
              <Icon name={customOpen ? "i-chev" : "i-plus"} />
              <span>安装自定义模型</span>
              <em>单文件模型；兼容性和许可由你负责</em>
            </button>
            {customOpen ? (
              <div id="ab-custom-model-form" className={`ab-model-custom${customTask === "doc-dewarp" ? " is-doc" : ""}`}>
                <label>
                  <span>用途</span>
                  <select value={customTask} onChange={(e) => {
                    setCustomTask(e.target.value as "upscale" | "doc-dewarp")
                    setCustomCommercialConfirmed(false)
                  }}>
                    <option value="upscale">高清重绘</option>
                    <option value="doc-dewarp">文档展平</option>
                  </select>
                </label>
                <label>
                  <span>模型名</span>
                  <input value={customName} onChange={(e) => setCustomName(e.target.value)} placeholder={customTask === "upscale" ? "例如：门店放大模型" : "例如：门店展平模型"} maxLength={60} />
                </label>
                {customTask === "upscale" ? (
                  <label>
                    <span>放大倍数</span>
                    <select value={customScale} onChange={(e) => setCustomScale(Number(e.target.value))}>
                      <option value={2}>2×</option>
                      <option value={4}>4×</option>
                    </select>
                  </label>
                ) : null}
                {customTask === "doc-dewarp" ? (
                  <>
                    <p className="ab-model-hint ab-model-custom-wide">仅支持输入 RGB、输出双通道归一化网格的单文件 ONNX，接口须与默认展平模型一致。</p>
                    <label>
                      <span>商用许可</span>
                      <select required value={customLicense} onChange={(e) => {
                        setCustomLicense(e.target.value)
                        setCustomCommercialConfirmed(false)
                      }}>
                        <option value="">请选择模型许可</option>
                        <option value="MIT">MIT</option>
                        <option value="Apache-2.0">Apache-2.0</option>
                        <option value="BSD-2-Clause">BSD-2-Clause</option>
                        <option value="BSD-3-Clause">BSD-3-Clause</option>
                        <option value="CC0-1.0">CC0-1.0</option>
                        <option value="commercial-written">书面商用授权</option>
                      </select>
                    </label>
                    <label>
                      <span>来源链接</span>
                      <input type="url" value={customSourceUrl} onChange={(e) => setCustomSourceUrl(e.target.value)} placeholder="https://" maxLength={500} />
                    </label>
                    <label className="ab-model-custom-wide">
                      <span>来源说明（未填链接时必填）</span>
                      <input value={customSourceNote} onChange={(e) => setCustomSourceNote(e.target.value)} placeholder="作者、发布页或权重取得方式" maxLength={500} />
                    </label>
                    {customLicense === "commercial-written" ? (
                      <label className="ab-model-custom-wide">
                        <span>书面授权说明</span>
                        <input value={customLicenseNote} onChange={(e) => setCustomLicenseNote(e.target.value)} placeholder="授权方、授权范围或授权文件位置" maxLength={500} />
                      </label>
                    ) : null}
                    <label className="ab-model-check ab-model-custom-wide">
                      <input type="checkbox" checked={customCommercialConfirmed} onChange={(e) => setCustomCommercialConfirmed(e.target.checked)} />
                      <span>我已确认该模型允许在本产品中作商业使用，并知晓代码许可不等于权重许可。</span>
                    </label>
                    {!canInstallCustom ? <p className="ab-model-hint ab-model-custom-wide" role="status">完成许可、来源与商用授权确认后，才可选择模型文件。</p> : null}
                  </>
                ) : null}
                <input
                  ref={customRef}
                  type="file"
                  accept=".onnx"
                  hidden
                  disabled={!canInstallCustom}
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null
                    e.target.value = ""
                    if (canInstallCustom) void installCustom(file)
                  }}
                />
                <button type="button" className="ab-model-btn" disabled={customBusy || !canInstallCustom} onClick={() => customRef.current?.click()}>
                  <Icon name="i-plus" />
                  {customBusy ? "安装中…" : "选择模型文件安装"}
                </button>
                {customInstalled.length ? <p className="ab-model-hint ab-model-custom-wide">已装的自定义模型可以在上方移除。</p> : null}
              </div>
            ) : null}
          </section>
        </div>

        <footer className="ab-model-foot">
          <span>模型许可由模型作者提供；商用前请自行确认。壳不下载、不镜像权重。</span>
          <button type="button" className="ab-model-btn is-quiet" onClick={() => void refresh()}>刷新</button>
        </footer>
      </section>
    </div>
  )
}

