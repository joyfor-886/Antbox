import { useCallback, useEffect, useRef, useState } from "react"

import { kernelClient, type ModelEntry, type ModelsReport } from "@/lib/kernel-client"
import { Icon } from "./sprite"

function mb(bytes?: number | null) {
  if (!bytes) return ""
  return `${(bytes / 1048576).toFixed(bytes > 10 * 1048576 ? 0 : 1)} MB`
}

function useEscape(open: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose() }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [open, onClose])
}

function LicenseChip({ entry }: { entry: ModelEntry }) {
  const commercial = entry.commercialUse
  const label = commercial === "allowed" ? "商用可用" : commercial === "forbidden" ? "禁止商用" : "许可待确认"
  return <span className={`v17-model-chip${commercial === "allowed" ? " is-ok" : " is-warn"}`}>{label}</span>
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
    <div className={`v17-model-card${installed ? " is-installed" : ""}`}>
      <div className="v17-model-card-top">
        <div>
          <b>{entry.name}</b>
          <span className="v17-model-sub">
            {entry.task === "upscale" ? "高清重绘" : entry.task === "face-restore" ? "人脸修复" : entry.task}
            {entry.scale ? ` · ${entry.scale}×` : ""}
            {expected?.bytes ? ` · ${mb(expected.bytes)}` : ""}
          </span>
        </div>
        <div className="v17-model-badges">
          {entry.recommended ? <span className="v17-model-chip is-rec">推荐</span> : null}
          <LicenseChip entry={entry} />
          {installed ? <span className="v17-model-chip is-ok">已安装</span> : null}
        </div>
      </div>
      {entry.warning ? <p className="v17-model-warning">{entry.warning}</p> : null}
      <p className="v17-model-desc">{entry.notes || entry.licenseNote}</p>
      <div className="v17-model-meta">
        <span>{entry.license}</span>
        {expected?.name ? <span>文件：{expected.name}</span> : null}
      </div>
      <div className="v17-model-actions">
        {entry.sourceUrl ? (
          <a className="v17-model-link" href={entry.sourceUrl} target="_blank" rel="noreferrer">
            打开模型页面 <Icon name="i-arrow" />
          </a>
        ) : null}
        {entry.mirrorUrl ? (
          <a className="v17-model-link is-quiet" href={entry.mirrorUrl} target="_blank" rel="noreferrer">镜像页</a>
        ) : null}
        <span className="v17-model-spacer" />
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
            <button type="button" className="v17-model-btn" disabled={busy} onClick={() => inputRef.current?.click()}>
              <Icon name="i-plus" />
              {busy ? "校验并安装…" : installed ? "重新安装" : "从本地安装"}
            </button>
          </>
        ) : <span className="v17-model-chip is-quiet">运行时未接入</span>}
        {installed ? (
          <button
            type="button"
            className={`v17-model-btn is-danger${armed ? " is-armed" : ""}`}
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
  const customRef = useRef<HTMLInputElement>(null)
  const armTimer = useRef<number | null>(null)

  useEscape(open, onClose)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    const res = await kernelClient.listModels()
    if (res.ok) setReport(res.data)
    else setError(res.error.message)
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
      setNotice(`${res.data.name} 已安装；回到证件照页点「高清重绘」即可使用。`)
      await refresh()
      window.dispatchEvent(new Event("ant:models-changed"))
    } else {
      setError(res.error.message)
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
    form.append("task", "upscale")
    form.append("file", file)
    const res = await kernelClient.installModel(form)
    setCustomBusy(false)
    if (res.ok) {
      setNotice(`${res.data.name} 已安装。自定义模型的兼容性和许可由你负责。`)
      setCustomOpen(false)
      setCustomName("")
      await refresh()
      window.dispatchEvent(new Event("ant:models-changed"))
    } else {
      setError(res.error.message)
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
      setError(res.error.message)
    }
  }

  const catalog = report?.catalog ?? []
  const installed = report?.installedAll ?? report?.installed ?? []
  const installedIds = new Set(installed.map((m) => m.id))
  const catalogRows = catalog.map((entry) => ({ ...entry, installed: entry.installed ?? installedIds.has(entry.id) }))
  const customInstalled = installed.filter((m) => m.custom)

  return (
    <div className="v17-model-mask" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <section className="v17-model-dialog" role="dialog" aria-modal="true" aria-label="本地模型">
        <header className="v17-model-head">
          <div>
            <span className="v17-model-kicker">设置 · 本地模型</span>
            <h2>模型库</h2>
            <p>壳不带权重；从模型页面下载后在这里安装。文件只留在本机，安装前会校验大小和 SHA256。</p>
          </div>
          <button type="button" className="v17-model-close" aria-label="关闭模型库" onClick={onClose}><Icon name="i-close" /></button>
        </header>

        <div className="v17-model-body">
          {loading ? <div className="v17-model-empty"><Icon name="i-scan" /><b>正在读模型目录…</b></div> : null}
          {error ? (
            <div className="v17-model-error" role="alert">
              <Icon name="i-info" />
              <div><b>没读成/没装成</b><span>{error}</span></div>
              <button type="button" onClick={() => void refresh()}>重试</button>
            </div>
          ) : null}
          {notice ? <div className="v17-model-notice"><Icon name="i-check" /><span>{notice}</span></div> : null}
          {report?.catalogError ? <div className="v17-model-warn-line">{report.catalogError}</div> : null}

          <section className="v17-model-section">
            <div className="v17-model-section-head">
              <h3>本机已安装</h3>
              <span>{installed.length ? `${installed.length} 个` : "还没有模型"}</span>
            </div>
            {installed.length === 0 ? (
              <div className="v17-model-empty is-small"><span>先装一个放大模型，再到证件照页点「高清重绘」。</span></div>
            ) : (
              <div className="v17-model-installed">
                {installed.map((m) => (
                  <div className="v17-model-install-row" key={m.id}>
                    <div>
                      <b>{m.name}</b>
                      <span>{m.task === "upscale" ? "高清重绘" : m.task}{m.scale ? ` · ${m.scale}×` : ""} · {m.custom ? "自定义" : "目录模型"} · {mb(m.bytes)}</span>
                    </div>
                    <div className="v17-model-row-actions">
                      {m.status === "broken" ? <span className="v17-model-chip is-warn">文件不完整</span> : <span className="v17-model-chip is-ok">可用</span>}
                      <button
                        type="button"
                        className={`v17-model-btn is-danger${armed === m.id ? " is-armed" : ""}`}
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

          <section className="v17-model-section">
            <div className="v17-model-section-head">
              <h3>推荐与目录</h3>
              <span>{report ? `安装目录：${report.root}` : ""}</span>
            </div>
            <div className="v17-model-list">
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

          <section className="v17-model-section">
            <button type="button" className="v17-model-custom-toggle" onClick={() => setCustomOpen((v) => !v)}>
              <Icon name={customOpen ? "i-chev" : "i-plus"} />
              <span>安装自定义 ONNX</span>
              <em>单文件、通用 RGB 放大；兼容性和许可由你负责</em>
            </button>
            {customOpen ? (
              <div className="v17-model-custom">
                <label>
                  <span>模型名</span>
                  <input value={customName} onChange={(e) => setCustomName(e.target.value)} placeholder="例如：门店放大模型" maxLength={60} />
                </label>
                <label>
                  <span>放大倍数</span>
                  <select value={customScale} onChange={(e) => setCustomScale(Number(e.target.value))}>
                    <option value={2}>2×</option>
                    <option value={4}>4×</option>
                  </select>
                </label>
                <input
                  ref={customRef}
                  type="file"
                  accept=".onnx"
                  hidden
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null
                    e.target.value = ""
                    void installCustom(file)
                  }}
                />
                <button type="button" className="v17-model-btn" disabled={customBusy} onClick={() => customRef.current?.click()}>
                  <Icon name="i-plus" />
                  {customBusy ? "安装中…" : "选择 .onnx 安装"}
                </button>
                {customInstalled.length ? <p className="v17-model-hint">已装的自定义模型可以在上方移除。</p> : null}
              </div>
            ) : null}
          </section>
        </div>

        <footer className="v17-model-foot">
          <span>模型许可由模型作者提供；商用前请自行确认。壳不下载、不镜像权重。</span>
          <button type="button" className="v17-model-btn is-quiet" onClick={() => void refresh()}>刷新</button>
        </footer>
      </section>
    </div>
  )
}

