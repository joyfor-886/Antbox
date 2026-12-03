/**
 * 把一张自由排版的纸画成位图（PNG）。**打印与导出 PDF 共用这一张画布**，
 * 预览层只是它的 DOM 近似 —— 这样「所见即所打」不是靠两套代码碰巧一致，而是同一份渲染。
 */
import type { SheetItem } from "@/lib/imagefix/sheet-layout"
import { PRINT_DPI } from "@/lib/print-types"

const FONT_STACK = '"Noto Sans SC", "PingFang SC", "Microsoft YaHei", "Source Han Sans SC", sans-serif'
const LINE_HEIGHT = 1.35

export type SheetRenderInput = {
  paperW: number
  paperH: number
  dpi?: number
  items: SheetItem[]
  /** pageUid → 可绘制的图（浏览器里用 createImageBitmap(fetch(url).blob())） */
  bitmapFor: (pageUid: string) => Promise<{ bitmap: ImageBitmap; width: number; height: number } | null>
  /** 报错时点名的页码，例如「第 3 页」；缺省用「这一版」。 */
  pageLabel?: string
}

/** 整版画布的像素尺寸：与打印文档/内核 PDF 共用的 300dpi 换算。 */
export function sheetPixelSize(paperW: number, paperH: number, dpi: number = PRINT_DPI): { width: number; height: number } {
  return {
    width: Math.max(1, Math.round((paperW / 25.4) * dpi)),
    height: Math.max(1, Math.round((paperH / 25.4) * dpi)),
  }
}

export async function renderSheetBlob(input: SheetRenderInput): Promise<Blob> {
  const dpi = input.dpi ?? PRINT_DPI
  const { width: W, height: H } = sheetPixelSize(input.paperW, input.paperH, dpi)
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
      const label = input.pageLabel ?? "这一版"
      let src: Awaited<ReturnType<SheetRenderInput["bitmapFor"]>>
      try {
        src = await input.bitmapFor(item.pageUid)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        const detail = reason.startsWith(`${label}图片`) || reason.startsWith(`${label}的图片`)
          ? reason
          : `${label}的图片读取失败：${reason}`
        throw new Error(`${detail}。已停止合成，不会用白纸顶替。请重新导入这一页后再打印或导出。`)
      }
      // REVIEW-2026-12-03 P0-3：取图失败绝不能 continue —— 那一页会变成纯白废纸，直到上纸才发现。
      if (!src || !(src.width > 0) || !(src.height > 0)) {
        throw new Error(`${label}的图片没有取到：已停止合成，不会用白纸顶替。请重新导入这一页后再打印或导出。`)
      }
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

  const hasText = input.items.some((item) => item.kind === "text")
  const mime = hasText ? "image/png" : "image/jpeg"
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      // 先释放整版画布再交给调用方上传：20 页 300dpi 的 canvas 同时挂着会吃满弱机内存。
      canvas.width = 0
      canvas.height = 0
      if (!blob) {
        reject(new Error("整版图编码失败"))
        return
      }
      resolve(blob)
    }, mime, mime === "image/jpeg" ? 0.95 : undefined)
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

/** 从任意（内核 / 本地 objectURL）地址取可绘制位图：先 fetch 成 blob，避开 canvas 跨源污染。
 *
 * 失败必须抛错：打印路径靠这个异常触发「句柄过期 → 按配方重建一次」；
 * 返回 null 会让重建分支永远不可达，最后只剩一张白纸。
 */
export async function bitmapFromUrl(
  url: string,
  pageLabel = "这一版",
): Promise<{ bitmap: ImageBitmap; width: number; height: number }> {
  if (!url) throw new Error(`${pageLabel}没有可读取的图片地址`)
  let res: Response
  try {
    res = await fetch(url)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(`${pageLabel}图片读取失败：${reason}`)
  }
  if (!res.ok) throw new Error(`${pageLabel}图片读取失败：HTTP ${res.status}`)
  let blob: Blob
  try {
    blob = await res.blob()
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(`${pageLabel}图片读取失败：${reason}`)
  }
  try {
    const bitmap = await createImageBitmap(blob)
    return { bitmap, width: bitmap.width, height: bitmap.height }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(`${pageLabel}图片解码失败：${reason}`)
  }
}
