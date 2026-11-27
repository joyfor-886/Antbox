import { useEffect, useState, type ReactNode } from "react"

import { Icon } from "./sprite"
import { Button } from "./Button"
import type { Theme } from "./theme"

const APP_VERSION = "0.0.1-alpha"
const formatStamp = () => new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "medium",
  hour12: false,
}).format(new Date())
const THEMES: { id: Theme; label: string }[] = [
  { id: "default", label: "青瓷" },
  { id: "black-gold", label: "磨砂黑金" },
  { id: "pink", label: "少女粉" },
  { id: "blue", label: "海盐蓝" },
]

function InfoSheet({
  kicker,
  title,
  onClose,
  children,
  footer,
}: {
  kicker: string
  title: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose() }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [onClose])

  return (
    <div className="ab-info-mask" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <section className="ab-info-panel" role="dialog" aria-modal="true" aria-label={title}>
        <div className="ab-info-head">
          <div><span>{kicker}</span><h2>{title}</h2></div>
          <button type="button" className="ab-info-close" aria-label={`关闭${title}`} onClick={onClose}><Icon name="i-close" /></button>
        </div>
        <div className="ab-info-body">{children}</div>
        {footer ? <div className="ab-info-foot">{footer}</div> : null}
      </section>
    </div>
  )
}

export function SettingsSheet({
  open,
  theme,
  onTheme,
  onClose,
  onModels,
  onFeedback,
}: {
  open: boolean
  theme: Theme
  onTheme: (theme: Theme) => void
  onClose: () => void
  onModels: () => void
  onFeedback: () => void
}) {
  if (!open) return null
  return (
    <InfoSheet
      kicker="设置"
      title="本机设置"
      onClose={onClose}
      footer={<Button variant="primary" onClick={onClose}>完成</Button>}
    >
      <div className="ab-info-row">
        <div><b>本地模型</b><span>高清重绘模型；权重只在你这台机器上。</span></div>
        <Button variant="secondary" size="sm" onClick={onModels}>打开模型库</Button>
      </div>
      <div className="ab-info-row is-stack">
        <div><b>界面主题</b><span>当前：{THEMES.find((item) => item.id === theme)?.label ?? "青瓷"}</span></div>
        <div className="ab-info-themes" role="group" aria-label="界面主题">
          {THEMES.map((item) => (
            <Button key={item.id} variant="quiet" size="sm" className={item.id === theme ? "is-on" : ""} aria-pressed={item.id === theme} onClick={() => onTheme(item.id)}>{item.label}</Button>
          ))}
        </div>
      </div>
      <div className="ab-info-row">
        <div><b>帮助与反馈</b><span>查看使用提示，复制本机诊断信息。</span></div>
        <Button variant="secondary" size="sm" onClick={onFeedback}>打开反馈中心</Button>
      </div>
      <div className="ab-info-row">
        <div><b>版本</b><span>{APP_VERSION} · 本地测试版</span></div>
      </div>
      <p className="ab-info-note">图片只在本机处理，不会上传。设置和诊断也只保存在本机。</p>
    </InfoSheet>
  )
}

export function FeedbackSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [copied, setCopied] = useState(false)

  useEffect(() => { if (!open) setCopied(false) }, [open])
  if (!open) return null

  const copyDiagnostics = async () => {
    const info = [
      `蚂蚁工具箱 ${APP_VERSION}（本地测试版）`,
      `页面：${window.location.href}`,
      `时间：${new Date().toLocaleString()}`,
      `系统：${navigator.userAgent}`,
    ].join("\n")
    try {
      await navigator.clipboard.writeText(info)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2400)
    } catch {
      setCopied(false)
    }
  }

  return (
    <InfoSheet
      kicker="帮助与反馈"
      title="本地反馈中心"
      onClose={onClose}
      footer={<Button variant="secondary" onClick={onClose}>关闭</Button>}
    >
      <div className="ab-info-tip">
        <Icon name="i-lock" />
        <p>这个版本不会把反馈自动上传。遇到问题时，先复制诊断信息，再通过你平时联系我们的渠道发回。</p>
      </div>
      <div className="ab-info-row is-stack">
        <div><b>可以先检查</b><span>图片是否在本机、当前页面是否已经准备好、高清模型是否安装。</span></div>
      </div>
      <div className="ab-info-row is-stack">
        <div><b>撤销 / 重做</b><span>批量套打：字段编辑可撤销，模板名、纸张与底图不回退。图片矫正：边框与拉直、确认校正成品、单页移除都可撤销（移除页保留到下一次编辑前）。去手写：笔迹可撤销。输入框内仍用系统文本撤销。</span></div>
        <div className="ab-info-keys">
          <span><kbd>⌘Z</kbd> / <kbd>Ctrl+Z</kbd> 撤销</span>
          <span><kbd>⇧⌘Z</kbd> / <kbd>Ctrl+Shift+Z</kbd> / <kbd>Ctrl+Y</kbd> 重做</span>
        </div>
      </div>
      <div className="ab-info-diagnostics">
        <b>诊断信息</b>
        <code>版本 {APP_VERSION}<br />页面 {window.location.pathname}<br />时间 {formatStamp()}</code>
      </div>
      <Button variant="primary" full icon={<Icon name="i-files" />} onClick={() => void copyDiagnostics()}>
        {copied ? "已复制诊断信息" : "复制诊断信息"}
      </Button>
    </InfoSheet>
  )
}
