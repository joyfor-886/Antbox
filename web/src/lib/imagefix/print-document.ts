/**
 * 打印文档：与 PDF 导出同一版面的 HTML（每页一张校正成品图）。
 *
 * 桌面壳用 `webContents.print` 打印这份文档，浏览器用 iframe + `window.print()`；
 * 两条路的版面都只由这里决定，避免「导出 A4、打印却另一个版式」。
 *
 * **物理尺寸合同（PRINT-CENTER-PLAN §3.1）**：
 *  - 每张图的像素先按 300dpi 换成毫米，再写死 `width/height`。绝不把裸 `<img>`
 *    交给浏览器的 96dpi 隐式换算 —— 同一张 500×700 在打印文档与内核 PDF 里
 *    曾差 300/96 = 3.125 倍。
 *  - 纸张尺寸由 `@page` 写死；横版只由 `landscape` 一个布尔决定，宿主只拿
 *    **未互换的竖版物理尺寸**，不在这里和宿主各转一次。
 *  - 「只缩不放」与内核 `pdf.compose_page` 同一条算式：可印框按 300dpi 取整像素，
 *    放置矩形也按整数像素算完再换毫米，两条路能逐像素对上。
 */
import { PRINT_DPI } from "@/lib/print-types"

export type PrintDocumentImage = {
  src: string
  /** 成品图的像素尺寸；300dpi 合同下的物理尺寸由它推出。 */
  widthPx: number
  heightPx: number
}

export type PrintDocumentInput = {
  images: PrintDocumentImage[]
  /** 纸张的**竖版**物理尺寸（横向由 landscape 决定）。 */
  widthMm: number
  heightMm: number
  marginMm: number
  fit: "contain" | "stretch"
  landscape?: boolean
  /** 文件在纸上的大小：1 = 适应可印区，<1 缩小，>1 放大并裁边（与内核 compose_page 同义）。 */
  scale?: number
  title?: string
}

export type PrintRectMm = { x: number; y: number; w: number; h: number }

const MM_PER_IN = 25.4
const SCALE_MIN = 0.25
const SCALE_MAX = 2

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function pxToMm(px: number): number {
  return Math.round((px / PRINT_DPI) * MM_PER_IN * 10000) / 10000
}

function clampScale(raw: number | undefined): number {
  // 0 不等于"没给"：显式 0 要夹到下限 25%，只有缺省/非数字才落回 100%
  const value = Number(raw)
  if (raw == null || !Number.isFinite(value)) return 1
  return Math.max(SCALE_MIN, Math.min(SCALE_MAX, value))
}

/**
 * 一张图在纸上的物理矩形（mm）。与内核 `pdf._fit_scaled` 等价：
 * 可印框与成品都按 300dpi 取整像素，居中偏移向下取整，最后才换毫米。
 *
 * 输入 `widthMm/heightMm` 必须是**已经按方向互换后的实际纸面**。
 */
export function printPlacementMm(
  image: { widthPx: number; heightPx: number },
  layout: {
    widthMm: number
    heightMm: number
    marginMm: number
    fit: "contain" | "stretch"
    scale?: number
    dpi?: number
  },
): PrintRectMm {
  const dpi = layout.dpi ?? PRINT_DPI
  if (!(layout.widthMm > 0) || !(layout.heightMm > 0) || !(layout.marginMm >= 0)) {
    throw new Error("纸张或边距设置不对：请重新选纸后再打印。")
  }
  const pageWpx = Math.round((layout.widthMm / MM_PER_IN) * dpi)
  const pageHpx = Math.round((layout.heightMm / MM_PER_IN) * dpi)
  const marginPx = Math.round((layout.marginMm / MM_PER_IN) * dpi)
  const boxW = pageWpx - 2 * marginPx
  const boxH = pageHpx - 2 * marginPx
  if (boxW <= 0 || boxH <= 0) {
    throw new Error("边距把纸面吃光了：请减小边距或换大纸。")
  }
  const scale = clampScale(layout.scale)
  const srcW = Math.max(1, Math.round(image.widthPx))
  const srcH = Math.max(1, Math.round(image.heightPx))

  let rawW: number
  let rawH: number
  if (layout.fit === "stretch") {
    rawW = boxW * scale
    rawH = boxH * scale
  } else {
    // 只缩不放：100% = 适应可印区，小图保持原物理尺寸（与内核一致）。
    const base = Math.min(1, boxW / srcW, boxH / srcH)
    rawW = srcW * base * scale
    rawH = srcH * base * scale
  }
  const wPx = Math.max(1, Math.round(rawW))
  const hPx = Math.max(1, Math.round(rawH))
  const xPx = marginPx + Math.floor((boxW - wPx) / 2)
  const yPx = marginPx + Math.floor((boxH - hPx) / 2)
  return { x: pxToMm(xPx), y: pxToMm(yPx), w: pxToMm(wPx), h: pxToMm(hPx) }
}

/**
 * 有限并发执行：打印窗口/浏览器 iframe 解码 20 页大图时，`Promise.all` 会同时
 * 申请 20 份解码缓冲，弱机峰值内存直接翻倍。并发 ≤2 是 Phase 1 的硬线。
 */
export async function forEachWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const max = Math.max(1, Math.floor(limit))
  let cursor = 0
  const runners = Array.from({ length: Math.min(max, items.length) }, async () => {
    while (true) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      await worker(items[index], index)
    }
  })
  await Promise.all(runners)
}

/** 生成可直接 load 的完整 HTML；页数 === images.length。 */
export function buildPrintDocument(input: PrintDocumentInput): string {
  const width = input.landscape ? input.heightMm : input.widthMm
  const height = input.landscape ? input.widthMm : input.heightMm
  const sheets = input.images
    .map((image) => {
      const rect = printPlacementMm(image, {
        widthMm: width,
        heightMm: height,
        marginMm: input.marginMm,
        fit: input.fit,
        scale: input.scale,
      })
      return `<section class="sheet"><img class="sheet-img" src="${esc(image.src)}" alt=""`
        + ` style="left:${rect.x}mm;top:${rect.y}mm;width:${rect.w}mm;height:${rect.h}mm"></section>`
    })
    .join("")

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>${esc(input.title ?? "打印")}</title>
<style>
@page { size: ${width}mm ${height}mm; margin: 0; }
html, body { margin: 0; padding: 0; background: #fff; }
body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.sheet {
  position: relative;
  width: ${width}mm; height: ${height}mm; box-sizing: border-box;
  overflow: hidden; background: #fff;
  break-after: page; page-break-after: always;
}
.sheet:last-of-type { break-after: auto; page-break-after: auto; }
.sheet-img { display: block; position: absolute; margin: 0; max-width: none; max-height: none; }
</style></head>
<body>${sheets}</body></html>`
}

/**
 * 浏览器（无桌面壳）降级：隐藏 iframe 加载同一份文档，等图片真正解码后再调
 * 系统打印对话框。图片加载失败时报错，不打印空白页。
 */
export function printInBrowser(html: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const frame = document.createElement("iframe")
    frame.setAttribute("aria-hidden", "true")
    frame.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none"
    const cleanup = () => window.setTimeout(() => frame.remove(), 1000)

    frame.onload = () => {
      void (async () => {
        try {
          const doc = frame.contentDocument
          if (!doc) throw new Error("打印文档无法访问")
          const images = Array.from(doc.images)
          if (images.length === 0) throw new Error("打印文档里没有可打印的页面")
          const failed: number[] = []
          await forEachWithConcurrency(images, 2, async (img, index) => {
            try {
              await img.decode()
            } catch {
              failed.push(index + 1)
            }
          })
          if (failed.length > 0) {
            throw new Error(`第 ${[...failed].sort((a, b) => a - b).join("、")} 页图片没有加载成功，已停止打印`)
          }
          await doc.fonts?.ready
          frame.contentWindow?.focus()
          frame.contentWindow?.print()
          cleanup()
          resolve()
        } catch (err) {
          cleanup()
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })()
    }
    frame.onerror = () => {
      cleanup()
      reject(new Error("打印文档加载失败"))
    }
    frame.srcdoc = html
    document.body.appendChild(frame)
  })
}
