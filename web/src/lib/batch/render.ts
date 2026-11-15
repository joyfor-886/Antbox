/*
 * 批量套打：把一张模板 + 一行数据 + 一张照片重绘成 300dpi PNG。
 * 预览用 CSS mm，成品用这里的 canvas 重绘，保证「所见即所印」。
 */
import { stampPngDpi } from "@/v17/IdPhotoSheet"
import type { BatchTemplate, BatchTemplateField } from "./types"

const DPI = 300

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

function bevelRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.lineTo(x + w - rr, y)
  ctx.lineTo(x + w, y + rr)
  ctx.lineTo(x + w, y + h - rr)
  ctx.lineTo(x + w - rr, y + h)
  ctx.lineTo(x + rr, y + h)
  ctx.lineTo(x, y + h - rr)
  ctx.lineTo(x, y + rr)
  ctx.closePath()
}

function drawText(
  ctx: CanvasRenderingContext2D,
  field: BatchTemplateField,
  text: string,
  x: number, y: number, w: number, h: number,
  pxPerPt: number,
) {
  ctx.fillStyle = field.color
  ctx.font = `${field.fontWeight} ${field.fontSizePt * pxPerPt}px ${field.fontFamily}`
  ctx.textBaseline = "top"
  ctx.textAlign = field.align
  const lines = text.split("\n")
  const lh = field.fontSizePt * pxPerPt * field.lineHeight
  const total = lines.length * lh
  let top = y
  if (field.valign === "middle") top = y + (h - total) / 2
  else if (field.valign === "bottom") top = y + h - total
  const tx = field.align === "center" ? x + w / 2 : field.align === "right" ? x + w : x
  ctx.save()
  ctx.beginPath()
  ctx.rect(x, y, w, h)
  ctx.clip()
  lines.forEach((line, i) => ctx.fillText(line, tx, top + i * lh))
  ctx.restore()
}

function drawPhoto(
  ctx: CanvasRenderingContext2D,
  field: BatchTemplateField,
  photo: HTMLImageElement | null,
  x: number, y: number, w: number, h: number,
  pxPerMm: number,
  pxPerPt: number,
) {
  ctx.save()
  if ((field.cornerStyle ?? "round") === "bevel") {
    bevelRect(ctx, x, y, w, h, field.radiusMm * pxPerMm)
  } else {
    roundRect(ctx, x, y, w, h, field.radiusMm * pxPerMm)
  }
  ctx.clip()
  if (!photo) {
    ctx.fillStyle = "#e8ece9"
    ctx.fillRect(x, y, w, h)
    ctx.fillStyle = "#7a8a85"
    ctx.font = `${10 * pxPerPt}px ${field.fontFamily}`
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText("照片", x + w / 2, y + h / 2)
    ctx.restore()
    return
  }
  const sw = photo.naturalWidth
  const sh = photo.naturalHeight
  if (field.fit === "contain") {
    const scale = Math.min(w / sw, h / sh)
    const dw = sw * scale
    const dh = sh * scale
    ctx.fillStyle = "#fff"
    ctx.fillRect(x, y, w, h)
    ctx.drawImage(photo, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh)
  } else {
    const scale = Math.max(w / sw, h / sh)
    const dw = sw * scale
    const dh = sh * scale
    ctx.drawImage(photo, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh)
  }
  ctx.restore()
}

export function renderTemplateCanvas(
  tpl: BatchTemplate,
  background: HTMLImageElement | null,
  values: Record<string, string>,
  photo: HTMLImageElement | null,
  photosByKey?: Record<string, HTMLImageElement | null>,
  options?: { dpi?: number },
): HTMLCanvasElement {
  const dpi = options?.dpi ?? DPI
  const pxPerMm = dpi / 25.4
  const pxPerPt = dpi / 72
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(2, Math.round(tpl.widthMm * pxPerMm))
  canvas.height = Math.max(2, Math.round(tpl.heightMm * pxPerMm))
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("无法创建画布")
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  if (background) ctx.drawImage(background, 0, 0, canvas.width, canvas.height)

  for (const f of tpl.fields) {
    const x = f.xMm * pxPerMm
    const y = f.yMm * pxPerMm
    const w = f.wMm * pxPerMm
    const h = f.hMm * pxPerMm
    ctx.save()
    ctx.globalAlpha = Math.max(0, Math.min(1, f.opacity))
    if (f.rotationDeg) {
      ctx.translate(x + w / 2, y + h / 2)
      ctx.rotate((f.rotationDeg * Math.PI) / 180)
      ctx.translate(-(x + w / 2), -(y + h / 2))
    }
    if (f.type === "text") {
      drawText(ctx, f, values[f.key] ?? `{{${f.key}}}`, x, y, w, h, pxPerPt)
    } else {
      const fieldPhoto = photosByKey && Object.prototype.hasOwnProperty.call(photosByKey, f.key)
        ? photosByKey[f.key]
        : photo
      drawPhoto(ctx, f, fieldPhoto, x, y, w, h, pxPerMm, pxPerPt)
    }
    ctx.restore()
  }
  return canvas
}

export async function renderTemplatePng(
  tpl: BatchTemplate,
  background: HTMLImageElement | null,
  values: Record<string, string>,
  photo: HTMLImageElement | null,
  photosByKey?: Record<string, HTMLImageElement | null>,
  options?: { dpi?: number },
): Promise<Blob> {
  const canvas = renderTemplateCanvas(tpl, background, values, photo, photosByKey, options)
  const raw = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("导出失败"))), "image/png")
  })
  return stampPngDpi(raw, DPI)
}
