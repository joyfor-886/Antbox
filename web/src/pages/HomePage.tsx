import { useEffect, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"

import { KERNEL_DOWN_EVENT } from "@/lib/imagefix/use-imagefix-workspace"
import { filesFromDrop } from "@/lib/file-drop"
import {
  clearInboxHandle,
  expandInboxZip,
  inboxFingerprint,
  inboxPermission,
  loadImportedInbox,
  loadInboxHandle,
  pickInboxFolder,
  saveImportedInbox,
  saveInboxHandle,
  scanInboxFolder,
  type InboxDir,
  type InboxFile,
} from "@/lib/inbox-watch"
import { kernelClient, type KernelStatusReport } from "@/lib/kernel-client"
import { stageFiles, type PendingModule } from "@/lib/pending-import"
import { useRecentBatches, type RecentBatch } from "@/lib/recent-batches"
import { Shell, Statusbar } from "@/ui/Shell"
import { Icon } from "@/ui/sprite"

type HomeStatusReport = KernelStatusReport & {
  staging?: { live_bytes?: number; max_total_bytes?: number }
}

type ModuleSpec = {
  id: PendingModule
  path: string
  icon: string
  title: string
  short: string
  accept: string
  rejectNote: string
  acceptsFile: (file: File) => boolean
}

const isImage = (file: File) =>
  file.type.startsWith("image/") || /\.(jpe?g|png|webp|heic|heif|bmp|tiff?)$/i.test(file.name)
const isDoc = (file: File) => isImage(file) || file.type === "application/pdf" || /\.pdf$/i.test(file.name)

const MODULES: ModuleSpec[] = [
  {
    id: "imagefix",
    path: "/toolbox/imagefix",
    icon: "i-imagefix",
    title: "图片矫正",
    short: "照片 / 截图 / PDF 首页",
    accept: "image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,.pdf",
    rejectNote: "图片矫正只支持图片或 PDF",
    acceptsFile: isDoc,
  },
  {
    id: "idphoto",
    path: "/toolbox/idphoto",
    icon: "i-idphoto",
    title: "证件照",
    short: "人像照片",
    accept: "image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp",
    rejectNote: "证件照只支持图片",
    acceptsFile: isImage,
  },
  {
    id: "batch",
    path: "/toolbox/batch",
    icon: "i-batch",
    title: "批量套打",
    short: "模板底图",
    accept: "image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp",
    rejectNote: "批量套打只支持 PNG / JPG 图片",
    acceptsFile: isImage,
  },
  {
    id: "print",
    path: "/toolbox/print",
    icon: "i-print",
    title: "打印 / 导出",
    short: "图片",
    accept: "image/jpeg,image/png,image/webp,image/heic,image/heif,.jpg,.jpeg,.png,.webp,.heic,.heif",
    rejectNote: "打印 / 导出暂只支持图片；多页 PDF 请先拆成图片，PDF 多页将在后续版本支持",
    acceptsFile: isImage,
  },
]

const recordIcon = (module: RecentBatch["module"]) => (module === "idphoto" ? "i-idphoto" : "i-imagefix")

const formatSize = (bytes: number) =>
  bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`

function LaunchButton({
  spec,
  blocked,
  onPick,
  onDropFiles,
  onBlocked,
}: {
  spec: ModuleSpec
  blocked: boolean
  onPick: () => void
  onDropFiles: (files: File[]) => void
  onBlocked: () => void
}) {
  const [over, setOver] = useState(false)
  const depth = useRef(0)

  return (
    <button
      className={`ab-home-launch-btn${over ? " is-drop" : ""}`}
      type="button"
      onClick={onPick}
      disabled={blocked}
      title={`${spec.title}：选择文件，或把${spec.short}拖到这里直接开始`}
      onDragEnter={(e) => {
        if (!Array.from(e.dataTransfer.types).includes("Files")) return
        e.preventDefault()
        depth.current += 1
        setOver(true)
      }}
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer.types).includes("Files")) e.preventDefault()
      }}
      onDragLeave={() => {
        depth.current = Math.max(0, depth.current - 1)
        if (depth.current === 0) setOver(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        depth.current = 0
        setOver(false)
        if (blocked) { onBlocked(); return }
        void filesFromDrop(e.dataTransfer).then(onDropFiles)
      }}
    >
      <span className="ab-home-launch-icon"><Icon name={spec.icon} /></span>
      <span className="ab-home-launch-text">
        <b>{spec.title}</b>
        <em>{spec.short}</em>
      </span>
    </button>
  )
}

export function HomePage() {
  const navigate = useNavigate()
  const { records, storageNote, relativeTime, restore } = useRecentBatches()
  const [online, setOnline] = useState<boolean | null>(null)
  const [probing, setProbing] = useState(false)
  const [report, setReport] = useState<HomeStatusReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const errorTimer = useRef<number | null>(null)
  const inputs = useRef<Partial<Record<PendingModule, HTMLInputElement>>>({})
  const [inboxDir, setInboxDir] = useState<InboxDir | null>(null)
  const [inboxReady, setInboxReady] = useState(false)
  const [inboxNeedsPermission, setInboxNeedsPermission] = useState(false)
  const [inboxFiles, setInboxFiles] = useState<InboxFile[]>([])
  const [inboxBusy, setInboxBusy] = useState(false)
  const [inboxError, setInboxError] = useState<string | null>(null)
  const [importedInbox, setImportedInbox] = useState<Set<string>>(() => loadImportedInbox())
  const inboxScanning = useRef(false)
  const [inboxUnsupported, setInboxUnsupported] = useState(false)
  const inboxScanRef = useRef<(dir: InboxDir) => Promise<void>>(async () => {})
  inboxScanRef.current = async (dir) => {
    if (inboxScanning.current) return
    inboxScanning.current = true
    try {
      setInboxFiles(await scanInboxFolder(dir))
      setInboxError(null)
    } catch {
      setInboxError("读取收件文件夹失败")
    } finally {
      inboxScanning.current = false
    }
  }

  useEffect(() => {
    let alive = true
    const probe = () => {
      void kernelClient.getStatus().then(
        (result) => {
          if (!alive) return
          setOnline(result.ok)
          if (result.ok) setReport(result.data as HomeStatusReport)
        },
        () => { if (alive) setOnline(false) },
      )
    }
    probe()
    const timer = window.setInterval(probe, 4_000)
    const onWake = () => { if (document.visibilityState !== "hidden") probe() }
    const onDown = () => setOnline(false)
    window.addEventListener("focus", onWake)
    document.addEventListener("visibilitychange", onWake)
    window.addEventListener(KERNEL_DOWN_EVENT, onDown)
    return () => {
      alive = false
      window.clearInterval(timer)
      window.removeEventListener("focus", onWake)
      document.removeEventListener("visibilitychange", onWake)
      window.removeEventListener(KERNEL_DOWN_EVENT, onDown)
      if (errorTimer.current) window.clearTimeout(errorTimer.current)
    }
  }, [])

  /** 收件文件夹句柄持久化在 IndexedDB；权限被撤销时等待一次用户授权。 */
  useEffect(() => {
    let alive = true
    void (async () => {
      const dir = await loadInboxHandle()
      if (!alive || !dir) return
      setInboxDir(dir)
      const ok = await inboxPermission(dir)
      if (!alive) return
      setInboxNeedsPermission(!ok)
      setInboxReady(ok)
      if (ok) void inboxScanRef.current(dir)
    })()
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (!inboxDir || !inboxReady || inboxNeedsPermission) return
    const tick = () => { if (document.visibilityState !== "hidden") void inboxScanRef.current(inboxDir) }
    tick()
    const timer = window.setInterval(tick, 3000)
    window.addEventListener("focus", tick)
    document.addEventListener("visibilitychange", tick)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener("focus", tick)
      document.removeEventListener("visibilitychange", tick)
    }
  }, [inboxDir, inboxReady, inboxNeedsPermission])

  const reconnect = () => {
    setProbing(true)
    void kernelClient.getStatus().then(
      (result) => {
        setOnline(result.ok)
        if (result.ok) setReport(result.data as HomeStatusReport)
        setProbing(false)
      },
      () => { setOnline(false); setProbing(false) },
    )
  }

  const sayError = (text: string) => {
    setError(text)
    if (errorTimer.current) window.clearTimeout(errorTimer.current)
    errorTimer.current = window.setTimeout(() => setError(null), 3200)
  }

  const blocked = online === false

  const chooseInbox = async () => {
    setInboxError(null)
    try {
      const dir = await pickInboxFolder()
      setInboxDir(dir)
      setInboxNeedsPermission(false)
      setInboxReady(true)
      try { await saveInboxHandle(dir) } catch { /* 非持久句柄也能本次会话监听 */ }
      void inboxScanRef.current(dir)
    } catch (err) {
      if ((err as DOMException | undefined)?.name === "AbortError") return
      setInboxUnsupported(true)
    }
  }

  const grantInbox = async () => {
    if (!inboxDir) return
    const ok = await inboxPermission(inboxDir, true)
    setInboxNeedsPermission(!ok)
    setInboxReady(ok)
    if (ok) void inboxScanRef.current(inboxDir)
  }

  const stopInbox = async () => {
    await clearInboxHandle()
    setInboxDir(null)
    setInboxReady(false)
    setInboxNeedsPermission(false)
    setInboxFiles([])
  }

  const importInboxItems = async (items: InboxFile[], module: "imagefix" | "idphoto") => {
    if (items.length === 0) return
    if (blocked) { sayError("本地处理服务未连接，先重新连接再导入"); return }
    setInboxBusy(true)
    try {
      const files: File[] = []
      const done: string[] = []
      for (const item of items) {
        if (item.kind === "office") {
          sayError("Office 文件暂不支持，先在 WPS/Office 里另存为 PDF 再放进收件箱")
          continue
        }
        if (item.kind === "other") continue
        if (module === "idphoto" && item.kind !== "image") continue
        if (item.kind === "zip") {
          const expanded = await expandInboxZip(item.file)
          if (expanded.length === 0) { sayError(`「${item.name}」里没有图片或 PDF`); continue }
          files.push(...expanded)
          done.push(inboxFingerprint(item))
          continue
        }
        files.push(item.file)
        done.push(inboxFingerprint(item))
      }
      if (files.length === 0) return
      const next = new Set(importedInbox)
      done.forEach((fp) => next.add(fp))
      saveImportedInbox(next)
      setImportedInbox(next)
      start(module, files)
    } finally {
      setInboxBusy(false)
    }
  }

  const unimportedInbox = inboxFiles.filter((item) => !importedInbox.has(inboxFingerprint(item)))
  const importableInbox = unimportedInbox.filter(
    (item) => item.kind === "image" || item.kind === "pdf" || item.kind === "zip",
  )

  const start = (module: PendingModule, files: File[]) => {
    if (files.length === 0) return
    stageFiles(module, files)
    const spec = MODULES.find((m) => m.id === module)
    if (spec) navigate(spec.path)
  }

  const acceptFiles = (spec: ModuleSpec, files: File[]) => {
    if (blocked) { sayError("本地处理服务未连接，先重新连接再导入"); return }
    const accepted = files.filter(spec.acceptsFile)
    if (accepted.length < files.length) sayError(spec.rejectNote)
    if (accepted.length > 0) start(spec.id, accepted)
  }

  const missing = report?.missing?.length ?? report?.weights.filter((w) => !w.ready && !w.optional).length ?? 0
  const staging = report?.staging
  const usedMb = staging?.live_bytes ? Math.round(staging.live_bytes / 1048576) : 0
  const maxMb = staging?.max_total_bytes ? Math.round(staging.max_total_bytes / 1048576) : 0

  return (
    <Shell
      variant="home"
      eyebrow=""
      title="工作台"
      status={
        <Statusbar
          left={<span>{blocked ? "本地处理服务未连接" : "本机图文工具"}</span>}
          center={<><Icon name="i-lock" /><span>本机处理</span><i className="sep" /><span>不上传</span></>}
          right={<span>{report ? "本地版" : "工作台"}</span>}
        />
      }
    >
      <section className="ab-home" aria-label="工作台">
        <section className="ab-home-launch" aria-label="快速开始">
          <div className="ab-home-launch-buttons">
            {MODULES.map((spec) => (
              <LaunchButton
                key={spec.id}
                spec={spec}
                blocked={blocked}
                onPick={() => inputs.current[spec.id]?.click()}
                onDropFiles={(files) => acceptFiles(spec, files)}
                onBlocked={() => sayError("本地处理服务未连接，先重新连接再导入")}
              />
            ))}
          </div>
          <div className="ab-home-footline">
            <p className="ab-home-drop-hint">
              {error ? <span className="ab-home-drop-error" role="status">{error}</span> : null}
            </p>
            <div className={`ab-home-statusline${blocked ? " is-bad" : online ? " is-ok" : ""}`}>
              <i className="dot" />
              <span>{online === null ? "检查服务…" : online ? "本地服务正常" : "本地服务未连接"}</span>
              {blocked ? (
                <button type="button" onClick={reconnect} disabled={probing}>{probing ? "连接中…" : "重新连接"}</button>
              ) : null}
              {!blocked && missing > 0 ? (
                <>
                  <span className="sep">·</span>
                  <span>{missing} 项模型未就绪</span>
                  <button type="button" onClick={() => window.dispatchEvent(new Event("ant:open-models"))}>模型库</button>
                </>
              ) : null}
              {!blocked && usedMb > 0 ? (
                <>
                  <span className="sep">·</span>
                  <span>暂存 {usedMb} MB{maxMb > 0 ? ` / ${maxMb} MB` : ""}</span>
                </>
              ) : null}
            </div>
          </div>
        </section>

        <section className="ab-home-inbox" aria-label="收件箱">
          <header className="ab-home-inbox-head">
            <h2>收件箱</h2>
            {inboxDir ? <span className="ab-home-inbox-dir" title={inboxDir.name}>{inboxDir.name}</span> : null}
            <div className="ab-home-inbox-tools">
              {inboxDir ? (
                <>
                  {inboxNeedsPermission ? <button type="button" onClick={() => void grantInbox()}>授权读取</button> : null}
                  <button type="button" onClick={() => void chooseInbox()}>更换</button>
                  <button type="button" onClick={() => void stopInbox()}>停止</button>
                </>
              ) : (
                <button type="button" className="is-primary" onClick={() => void chooseInbox()}>
                  选择收件文件夹
                </button>
              )}
            </div>
          </header>

          {inboxUnsupported ? (
            <p className="ab-home-inbox-note">当前环境不支持文件夹监听；仍可直接把文件拖到上方按钮。</p>
          ) : !inboxDir ? (
            <p className="ab-home-inbox-note">监听一个文件夹：微信里的文件另存到这里，几秒内自动出现。只在本机处理，工具箱开着时生效。</p>
          ) : inboxNeedsPermission ? (
            <p className="ab-home-inbox-note">需要一次授权才能读取「{inboxDir.name}」。</p>
          ) : (
            <>
              <p className="ab-home-inbox-note">监听中 · 把文件另存到这个文件夹，会自动出现在下方。</p>
              {inboxFiles.length > 0 ? (
                <div className="ab-home-inbox-list">
                  {inboxFiles.map((item) => {
                    const fp = inboxFingerprint(item)
                    const used = importedInbox.has(fp)
                    const unsupported = item.kind === "office" || item.kind === "other"
                    return (
                      <div className="ab-home-inbox-row" key={fp}>
                        <span className="ab-home-inbox-icon">
                          <Icon name={item.kind === "image" ? "i-image" : item.kind === "zip" ? "i-folder" : "i-files"} />
                        </span>
                        <span className="ab-home-inbox-text">
                          <b title={item.name}>{item.name}</b>
                          <em>
                            {formatSize(item.size)} · {item.kind === "office" ? "Office 文档" : item.kind === "other" ? "不支持的类型" : used ? "已导入" : "未导入"}
                          </em>
                        </span>
                        {unsupported ? (
                          <span className="ab-home-inbox-unsupported">{item.kind === "office" ? "另存为 PDF" : "不支持"}</span>
                        ) : (
                          <span className="ab-home-inbox-actions">
                            <button type="button" onClick={() => void importInboxItems([item], "imagefix")} disabled={blocked || inboxBusy}>导入矫正</button>
                            {item.kind === "image" ? (
                              <button type="button" onClick={() => void importInboxItems([item], "idphoto")} disabled={blocked || inboxBusy}>人像</button>
                            ) : null}
                          </span>
                        )}
                      </div>
                    )
                  })}
                </div>
              ) : (
                <p className="ab-home-empty">文件夹里还没有可导入的文件。</p>
              )}
              {importableInbox.length > 0 ? (
                <div className="ab-home-inbox-foot">
                  <span>{importableInbox.length} 个未导入</span>
                  <button type="button" onClick={() => void importInboxItems(importableInbox, "imagefix")} disabled={blocked || inboxBusy}>
                    全部导入到图片矫正
                  </button>
                </div>
              ) : null}
            </>
          )}
          {inboxError ? <p className="ab-home-inbox-error" role="status">{inboxError}</p> : null}
        </section>

        <section className="ab-home-recent" aria-label="最近批次">
          {storageNote ? <p className="recent-storage-note" role="status">{storageNote}</p> : null}
          <header className="ab-home-recent-head">
            <h2>最近批次</h2>
            <span>{records.length ? `${records.length} 条` : ""}</span>
          </header>
          {records.length > 0 ? (
            <div className="ab-home-recent-list">
              {records.map((record, index) => (
                <button
                  key={record.id}
                  type="button"
                  className={`ab-home-recent-row${index === 0 ? " is-last" : ""}`}
                  disabled={record.metadataOnly}
                  onClick={() => restore(record)}
                  title={record.metadataOnly ? "仅元数据，不可恢复；请重新导入原图" : `继续：${record.title}`}
                >
                  <span className="ab-home-recent-icon"><Icon name={recordIcon(record.module)} /></span>
                  <span className="ab-home-recent-text">
                    <b>{record.title}</b>
                    <em>{record.metadataOnly ? "仅元数据 · 不可恢复" : index === 0 ? `继续上次 · ${relativeTime(record.recordedAt)}` : relativeTime(record.recordedAt)}</em>
                  </span>
                  <Icon name="i-chev" />
                </button>
              ))}
            </div>
          ) : (
            <p className="ab-home-empty">完成一次扫试卷或证件照后，会出现在这里，点一下就能继续。</p>
          )}
        </section>

        {MODULES.map((spec) => (
          <input
            key={spec.id}
            ref={(el) => { if (el) inputs.current[spec.id] = el }}
            type="file"
            accept={spec.accept}
            multiple={spec.id === "imagefix" || spec.id === "print"}
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              e.target.value = ""
              acceptFiles(spec, files)
            }}
          />
        ))}
      </section>
    </Shell>
  )
}
