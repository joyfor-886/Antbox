/**
 * 6-inch (4×6) ID-photo contact sheet. The preview is CSS; export and print
 * rasterize the same geometry at 300dpi so what you see is the sheet you get.
 */
export type SheetImage = { id: string; url: string }
export type SheetSpec = { width: number; height: number }
export type SheetSlots = 1 | 4 | 8

export const SHEET_W = 1200 // 4in @ 300dpi
export const SHEET_H = 1800 // 6in @ 300dpi
const EDGE = 30
const GAP = 20

export function sheetGeometry(spec: SheetSpec, slots: SheetSlots) {
  const cols = slots === 1 ? 1 : 2
  const rows = slots / cols
  const rawW = cols * spec.width + (cols - 1) * GAP
  const rawH = rows * spec.height + (rows - 1) * GAP
  const scale = Math.min(1, (SHEET_W - EDGE * 2) / rawW, (SHEET_H - EDGE * 2) / rawH)
  const slotW = Math.round(spec.width * scale)
  const slotH = Math.round(spec.height * scale)
  const totalW = cols * slotW + (cols - 1) * GAP
  const totalH = rows * slotH + (rows - 1) * GAP
  return {
    cols,
    rows,
    slotW,
    slotH,
    gap: GAP,
    x0: Math.round((SHEET_W - totalW) / 2),
    y0: Math.round((SHEET_H - totalH) / 2),
    scale,
  }
}

export function maxSlotsFor(spec: SheetSpec): SheetSlots {
  const eight = sheetGeometry(spec, 8)
  if (eight.scale >= 0.999) return 8
  const four = sheetGeometry(spec, 4)
  if (four.scale >= 0.999) return 4
  return 1
}

function imagesFor(images: SheetImage[], slots: SheetSlots): (SheetImage | null)[] {
  return Array.from({ length: slots }, (_, i) => images.length ? images[i % images.length] : null)
}

export function IdPhotoSheet({
  images,
  spec,
  slots,
  cutMarks,
}: {
  images: SheetImage[]
  spec: SheetSpec
  slots: SheetSlots
  cutMarks: boolean
}) {
  const g = sheetGeometry(spec, slots)
  const fills = imagesFor(images, slots)
  return (
    <figure className="v17-id-sheet" aria-label={`六寸相纸排版，${slots} 张`}>
      <div className="v17-id-sheet-paper">
        {fills.map((image, i) => {
          const col = i % g.cols
          const row = Math.floor(i / g.cols)
          const left = g.x0 + col * (g.slotW + g.gap)
          const top = g.y0 + row * (g.slotH + g.gap)
          return (
            <div
              key={i}
              className={`v17-id-sheet-slot${cutMarks ? " has-cut" : ""}`}
              style={{
                left: `${(left / SHEET_W) * 100}%`,
                top: `${(top / SHEET_H) * 100}%`,
                width: `${(g.slotW / SHEET_W) * 100}%`,
                height: `${(g.slotH / SHEET_H) * 100}%`,
              }}
            >
              {image ? <img src={image.url} alt="" draggable={false} /> : null}
            </div>
          )
        })}
      </div>
      <figcaption>
        <span>6 寸相纸 · 4×6</span>
        <span>{slots} 张 · 300dpi</span>
        {cutMarks ? <span>裁切线</span> : null}
      </figcaption>
    </figure>
  )
}

async function load(url: string): Promise<HTMLImageElement> {
  const img = new Image()
  img.crossOrigin = "anonymous"
  img.src = url
  await img.decode()
  return img
}

async function renderSheet(images: SheetImage[], spec: SheetSpec, slots: SheetSlots, cutMarks: boolean) {
  const canvas = document.createElement("canvas")
  canvas.width = SHEET_W
  canvas.height = SHEET_H
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("无法创建排版画布")
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, SHEET_W, SHEET_H)
  const g = sheetGeometry(spec, slots)
  const fills = imagesFor(images, slots)
  const cache = new Map<string, HTMLImageElement>()
  for (let i = 0; i < fills.length; i++) {
    const image = fills[i]
    if (!image) continue
    let img = cache.get(image.url)
    if (!img) {
      img = await load(image.url)
      cache.set(image.url, img)
    }
    const col = i % g.cols
    const row = Math.floor(i / g.cols)
    const x = g.x0 + col * (g.slotW + g.gap)
    const y = g.y0 + row * (g.slotH + g.gap)
    ctx.drawImage(img, x, y, g.slotW, g.slotH)
    if (cutMarks) {
      ctx.save()
      ctx.strokeStyle = "#d97757"
      ctx.lineWidth = 1.5
      ctx.setLineDash([9, 9])
      ctx.strokeRect(x - 0.5, y - 0.5, g.slotW + 1, g.slotH + 1)
      ctx.restore()
    }
  }
  return canvas
}

let crcTable: Uint32Array | null = null

function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** canvas 导出的 PNG 没写物理密度（读数 72dpi）；补一个 pHYs，打印店按 300dpi 排版。 */
export async function stampPngDpi(blob: Blob, dpi: number): Promise<Blob> {
  const data = new Uint8Array(await blob.arrayBuffer())
  if (data.length < 33 || data[12] !== 0x49 || data[13] !== 0x48 || data[14] !== 0x44 || data[15] !== 0x52) {
    return blob
  }
  const ppm = Math.max(1, Math.round(dpi / 0.0254))
  const chunk = new Uint8Array(21)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, 9)
  chunk.set([0x70, 0x48, 0x59, 0x73], 4) // pHYs
  view.setUint32(8, ppm)
  view.setUint32(12, ppm)
  chunk[16] = 1 // 单位：米
  view.setUint32(17, crc32(chunk.subarray(4, 17)))
  const out = new Uint8Array(data.length + chunk.length)
  out.set(data.subarray(0, 33), 0)
  out.set(chunk, 33)
  out.set(data.subarray(33), 33 + chunk.length)
  return new Blob([out], { type: "image/png" })
}

export async function downloadSheet(images: SheetImage[], spec: SheetSpec, slots: SheetSlots, cutMarks: boolean) {
  const canvas = await renderSheet(images, spec, slots, cutMarks)
  const raw = await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => b ? resolve(b) : reject(new Error("导出失败")), "image/png"))
  const blob = await stampPngDpi(raw, 300)
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = `证件照-6寸-${slots}张-300dpi.png`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 3000)
}

/** 在点击的同一拍打开窗口，避免等待合成后被浏览器当成非用户操作拦截。 */
export function openPrintWindow(): Window | null {
  const win = window.open("", "_blank", "width=720,height=900")
  if (win) {
    win.document.write(`<!doctype html><title>证件照 6 寸排版</title><style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;font:13px/1.5 system-ui;color:#4a5b57}</style><p>正在生成排版…</p>`)
    win.document.close()
  }
  return win
}

export async function printSheet(
  images: SheetImage[],
  spec: SheetSpec,
  slots: SheetSlots,
  cutMarks: boolean,
  presetWindow?: Window | null,
) {
  const win = presetWindow ?? window.open("", "_blank", "width=720,height=900")
  if (!win) throw new Error("浏览器拦截了打印窗口")
  const canvas = await renderSheet(images, spec, slots, cutMarks)
  const data = canvas.toDataURL("image/png")
  win.document.open()
  // 纸张直接锁成 4×6 英寸，避免打印对话框默认 A4 把排版缩掉。
  win.document.write(`<!doctype html><title>证件照 6 寸排版</title><style>@page{size:4in 6in;margin:0}html,body{margin:0;background:#fff}img{display:block;width:4in;height:6in;margin:0 auto}</style><img src="${data}" alt="证件照排版" onload="setTimeout(function(){window.focus();window.print()},120)">`)
  win.document.close()
  win.focus()
}
