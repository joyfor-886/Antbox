/**
 * 打印文档：与 PDF 导出同一版面的 HTML（每页一张校正成品图）。
 *
 * 桌面壳用 `webContents.print` 打印这份文档，浏览器用 iframe + `window.print()`；
 * 两条路的版面都只由这里决定，避免「导出 A4、打印却另一个版式」。
 */

export type PrintDocumentInput = {
  images: string[]
  widthMm: number
  heightMm: number
  marginMm: number
  fit: "contain" | "stretch"
  landscape?: boolean
  /** 文件在纸上的大小：1 = 适应可印区，<1 缩小，>1 放大并裁边（与内核 compose_page 同义）。 */
  scale?: number
  title?: string
}

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

/**
 * 合成图进打印文档前先转 data URL：桌面壳的打印窗口不在应用源
 * （临时 HTML 是 file: 源），`blob:` URL 跨源取不到、`img.decode()` 必失败；
 * data URL 不依赖源，网页版 iframe 与 Electron 打印窗口都能读。
 */
export async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let bin = ""
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return `data:${blob.type || "application/octet-stream"};base64,${btoa(bin)}`
}

/** 生成可直接 load 的完整 HTML；页数 === images.length。 */
export function buildPrintDocument(input: PrintDocumentInput): string {
  const width = input.landscape ? input.heightMm : input.widthMm
  const height = input.landscape ? input.widthMm : input.heightMm
  const margin = Math.max(0, Math.min(input.marginMm, Math.min(width, height) / 2 - 1))
  const fitClass = input.fit === "stretch" ? "fit-stretch" : "fit-contain"
  // 0 不等于"没给"：显式 0 要夹到下限 25%，只有缺省/非数字才落回 100%
  const rawScale = Number(input.scale)
  const scale = Number.isFinite(rawScale) && input.scale != null
    ? Math.max(0.25, Math.min(2, rawScale))
    : 1
  const pct = `${Math.round(scale * 100)}%`
  const sheets = input.images
    .map((src) => `<section class="sheet ${fitClass}"><img src="${esc(src)}" alt=""></section>`)
    .join("")

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>${esc(input.title ?? "打印")}</title>
<style>
@page { size: ${width}mm ${height}mm; margin: 0; }
html, body { margin: 0; padding: 0; background: #fff; }
body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.sheet {
  width: ${width}mm; height: ${height}mm; box-sizing: border-box;
  padding: ${margin}mm; display: flex; align-items: center; justify-content: center;
  overflow: hidden; background: #fff;
  break-after: page; page-break-after: always;
}
.sheet:last-of-type { break-after: auto; page-break-after: auto; }
.sheet img { display: block; }
/* 缩放相对「适应可印区」：>100% 由 .sheet 的 overflow 裁边，与预览/内核同一语义 */
.fit-contain img { width: auto; height: auto; max-width: ${pct}; max-height: ${pct}; }
.fit-stretch img { width: ${pct}; height: ${pct}; object-fit: fill; }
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
          const failed: string[] = []
          await Promise.all(images.map((img) => img.decode().then(() => undefined, () => { failed.push(img.currentSrc || img.src) })))
          if (failed.length > 0) throw new Error(`有 ${failed.length} 页图片没有加载成功，已停止打印`)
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
