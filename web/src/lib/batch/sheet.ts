/*
 * 拼版整版图：按 plan.slots 把成品 canvas 画到纸张画布上，画裁切线。
 * 输出像素 = 纸张 mm @300dpi，和内核 page_mm 一一对应，PDF 不再缩放。
 */
import type { ImposePlan } from "./impose"


function drawCropMarks(ctx: CanvasRenderingContext2D, plan: ImposePlan, items: Array<HTMLCanvasElement | null>, pxPerMm: number) {
  const L = 2.5 * pxPerMm
  const O = 0.8 * pxPerMm
  ctx.strokeStyle = "#000000"
  ctx.lineWidth = Math.max(1, 0.22 * pxPerMm)
  ctx.lineCap = "butt"
  plan.slots.forEach((s, index) => {
    if (!items[index]) return
    const x0 = s.xMm * pxPerMm
    const y0 = s.yMm * pxPerMm
    const x1 = (s.xMm + s.wMm) * pxPerMm
    const y1 = (s.yMm + s.hMm) * pxPerMm
    const marks: Array<[number, number, number, number]> = [
      [x0 - O - L, y0, x0 - O, y0], [x0, y0 - O - L, x0, y0 - O],
      [x1 + O, y0, x1 + O + L, y0], [x1, y0 - O - L, x1, y0 - O],
      [x0 - O - L, y1, x0 - O, y1], [x0, y1 + O, x0, y1 + O + L],
      [x1 + O, y1, x1 + O + L, y1], [x1, y1 + O, x1, y1 + O + L],
    ]
    for (const [ax, ay, bx, by] of marks) {
      ctx.beginPath()
      ctx.moveTo(ax, ay)
      ctx.lineTo(bx, by)
      ctx.stroke()
    }
  })
}

export function composeSheetCanvas(
  plan: ImposePlan,
  items: Array<HTMLCanvasElement | null>,
  cropMarks: boolean,
  dpi = 300,
): HTMLCanvasElement {
  const pxPerMm = dpi / 25.4
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(2, Math.round(plan.paperWmm * pxPerMm))
  canvas.height = Math.max(2, Math.round(plan.paperHmm * pxPerMm))
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("无法创建整版画布")
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, canvas.width, canvas.height)

  plan.slots.forEach((slot, index) => {
    const item = items[index]
    if (!item) return
    const cx = (slot.xMm + slot.wMm / 2) * pxPerMm
    const cy = (slot.yMm + slot.hMm / 2) * pxPerMm
    ctx.save()
    ctx.translate(cx, cy)
    if (slot.rotate === 90) ctx.rotate(Math.PI / 2)
    ctx.drawImage(item, -item.width / 2, -item.height / 2, item.width, item.height)
    ctx.restore()
  })

  if (cropMarks) drawCropMarks(ctx, plan, items, pxPerMm)
  return canvas
}

export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("整版图导出失败"))), "image/png")
  })
}
