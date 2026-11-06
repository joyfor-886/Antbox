/**
 * 桌面壳（Electron）通过 preload 暴露的窄接口。
 * 浏览器里没有这个对象，调用方必须按能力降级，而不是假设桌面存在。
 */

export type DesktopPrinter = {
  name: string
  displayName?: string
  description?: string
  isDefault?: boolean
}

export type DesktopPrintOptions = {
  silent?: boolean
  deviceName?: string
  copies?: number
  color?: boolean
  duplexMode?: "simplex" | "shortEdge" | "longEdge"
  landscape?: boolean
  paper?: "a4" | "letter"
}

export type DesktopPrintResult = {
  ok: boolean
  canceled?: boolean
  error?: string
  pages?: number
}

export type DesktopPrinterList = {
  printers: DesktopPrinter[]
  defaultName: string
}

export type DesktopPrintApi = {
  listPrinters: () => Promise<DesktopPrinterList>
  printDocument: (html: string, options: DesktopPrintOptions) => Promise<DesktopPrintResult>
}

export type DesktopWindowControlsApi = {
  minimize: () => void
  toggleMaximize: () => void
  close: () => void
  isMaximized: () => Promise<{ maximized: boolean }>
  onMaximizedChange: (callback: (state: { maximized: boolean }) => void) => void
}

export type DesktopBridge = {
  shell?: string
  windowControls?: DesktopWindowControlsApi
  print?: DesktopPrintApi
}

export function desktopBridge(): DesktopBridge | undefined {
  return (window as Window & { antboxDesktop?: DesktopBridge }).antboxDesktop
}
