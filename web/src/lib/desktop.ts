/**
 * 桌面壳（Electron）通过 preload 暴露的窄接口。
 * 浏览器里没有这个对象，调用方必须按能力降级，而不是假设桌面存在。
 */

export type DesktopPrinter = {
  name: string
  displayName?: string
  description?: string
  isDefault?: boolean
  /** 驱动报的纸张（CUPS media / DEVMODE PageSize），原样；解析在 lib/print-paper.ts */
  media?: string
  /** 驱动报的方向（IPP orientation-requested / DEVMODE dmOrientation），原样 */
  orientation?: string
}

export type DesktopPrintOptions = {
  silent?: boolean
  deviceName?: string
  copies?: number
  color?: boolean
  duplexMode?: "simplex" | "shortEdge" | "longEdge"
  landscape?: boolean
  /** 预设 id（a3…16k/letter/legal/4x6/sra3）或 "custom"；壳里按名字/微米换算成 Chromium 的 pageSize */
  paper?: string
  /** 纸张的竖版物理尺寸（mm）；横向只由 landscape 控制，绝不在这里互换 */
  paperWmm?: number
  paperHmm?: number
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
