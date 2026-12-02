/**
 * 把一张自由排版的纸画成位图（PNG）。**打印与导出 PDF 共用这一张画布**，
 * 预览层只是它的 DOM 近似 —— 这样「所见即所打」不是靠两套代码碰巧一致，而是同一份渲染。
 */
import type { SheetItem } from "@/lib/imagefix/sheet-layout"

const FONT_STACK = '"Noto Sans SC", "PingFang SC", "Microsoft YaHei", "Source Han Sans SC", sans-serif'
const LINE_HEIGHT = 1.35

export type SheetRenderInput = {
  paperW: number
  paperH: number
  dpi?: number
  items: SheetItem[]
  /** pageUid → 可绘制的图（浏览器里用 createImageBitmap(fetch(url).blob())） */
  bitmapFor: (pageUid: string) => Promise<{ bitmap: ImageBitmap; width: number; height: number } | null>
}

export async function renderSheetBlob(input: SheetRenderInput): Promise<Blob> {
  const dpi = input.dpi ?? 300
  const W = Math.max(1, Math.round((input.paperW / 25.4) * dpi))
  const H = Math.max(1, Math.round((input.paperH / 25.4) * dpi))
  const canvas = document.createElement("canvas")
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("画布不可用：无法合成整版图")
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, W, H)
  ctx.textBaseline = "top"

  for (const item of input.items) {
    if (item.kind === "image" && item.pageUid) {
      const src = await input.bitmapFor(item.pageUid)
      if (!src) continue
      const dw = (item.w / 100) * W
      const dh = dw * (src.height / src.width)
      ctx.save()
      ctx.translate((item.x / 100) * W + dw / 2, (item.y / 100) * H + dh / 2)
      ctx.rotate((item.rot * Math.PI) / 180)
      ctx.drawImage(src.bitmap, -dw / 2, -dh / 2, dw, dh)
      ctx.restore()
    } else if (item.kind === "text") {
      const fontPx = ((item.fontSize ?? 12) * dpi) / 72
      ctx.save()
      ctx.font = `${fontPx}px ${FONT_STACK}`
      ctx.fillStyle = "#111111"
      const boxW = (item.w / 100) * W
      const lines = wrapText(ctx, item.text ?? "", boxW)
      const lineH = fontPx * LINE_HEIGHT
      const boxH = lines.length * lineH
      const cx = (item.x / 100) * W + boxW / 2
      const cy = (item.y / 100) * H + boxH / 2
      ctx.translate(cx, cy)
      ctx.rotate((item.rot * Math.PI) / 180)
      lines.forEach((line, i) => ctx.fillText(line, -boxW / 2, -boxH / 2 + i * lineH + (lineH - fontPx) / 2))
      ctx.restore()
    }
  }

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("整版图编码失败"))), "image/png")
  })
}

/** 逐字折行：CJK 与 ASCII 都不越界；空行保留。与预览的 CSS 折行近似（同一字体栈量宽）。 */
function wrapText(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const out: string[] = []
  for (const para of text.split("\n")) {
    if (!para) { out.push(""); continue }
    let line = ""
    for (const ch of Array.from(para)) {
      const next = line + ch
      if (line && ctx.measureText(next).width > maxW) {
        out.push(line)
        line = ch
      } else {
        line = next
      }
    }
    out.push(line)
  }
  return out
}

/** 从任意（内核 / 本地 objectURL）地址取可绘制位图：先 fetch 成 blob，避开 canvas 跨源污染。 */
export async function bitmapFromUrl(url: string): Promise<{ bitmap: ImageBitmap; width: number; height: number } | null> {
  try {
    const res = await fetch(url)
    if (!res.ok) return null
    const blob = await res.blob()
    const bitmap = await createImageBitmap(blob)
    return { bitmap, width: bitmap.width, height: bitmap.height }
  } catch {
    return null
  }
}
