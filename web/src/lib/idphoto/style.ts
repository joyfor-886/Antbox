/**
 * Client-side id-photo finishing: skin-aware smoothing. No cloud, no
 * generated face; the source pixels are the person.
 */
export type BeautyPreset = "original" | "natural" | "standard" | "strong"

export type BeautyOptions = {
  preset: BeautyPreset
  strength: number // 0..1
}

export const BEAUTY_PRESETS: { id: BeautyPreset; label: string; strength: number }[] = [
  { id: "original", label: "原图", strength: 0 },
  { id: "natural", label: "自然", strength: 0.35 },
  { id: "standard", label: "标准", strength: 0.6 },
  { id: "strong", label: "强", strength: 0.7 },
]

export function hasStyle(beauty: BeautyOptions): boolean {
  return beauty.strength > 0
}

async function load(url: string): Promise<HTMLImageElement> {
  const img = new Image()
  img.crossOrigin = "anonymous"
  img.src = url
  await img.decode()
  return img
}

function skinMask(source: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
  const { width, height } = source
  const data = ctx.getImageData(0, 0, width, height)
  const mask = ctx.createImageData(width, height)
  let count = 0
  for (let i = 0; i < data.data.length; i += 4) {
    const r = data.data[i]
    const g = data.data[i + 1]
    const b = data.data[i + 2]
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    const skin = r > 95 && g > 40 && b > 20 && max - min > 15 && Math.abs(r - g) > 15 && r > g && r > b
    if (skin) {
      mask.data[i] = 255
      mask.data[i + 1] = 255
      mask.data[i + 2] = 255
      mask.data[i + 3] = 255
      count++
    }
  }
  if (!count) return null
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const mctx = canvas.getContext("2d")
  if (!mctx) return null
  mctx.putImageData(mask, 0, 0)
  return canvas
}

function smoothSkin(ctx: CanvasRenderingContext2D, strength: number) {
  const w = ctx.canvas.width
  const h = ctx.canvas.height
  const mask = skinMask(ctx.canvas, ctx)
  if (!mask) return

  // 半径按成品高度归一，保证预览与导出的观感一致。
  const scale = Math.max(0.75, h / 413)

  const low = document.createElement("canvas")
  low.width = w
  low.height = h
  const lctx = low.getContext("2d")
  if (!lctx) return
  lctx.filter = `blur(${(1.2 + strength * 3.2) * scale}px)`
  lctx.drawImage(ctx.canvas, 0, 0, w, h)

  // 频率分离：大半径压掉斑块，小半径细节按 textureKeep 加回。
  const fine = document.createElement("canvas")
  fine.width = w
  fine.height = h
  const fctx = fine.getContext("2d")
  if (!fctx) return
  fctx.filter = `blur(${Math.max(0.45, 0.9 * scale)}px)`
  fctx.drawImage(ctx.canvas, 0, 0, w, h)

  const soft = document.createElement("canvas")
  soft.width = w
  soft.height = h
  const sctx = soft.getContext("2d")
  if (!sctx) return
  sctx.filter = `blur(${3 * scale}px)`
  sctx.drawImage(mask, 0, 0)

  const src = ctx.getImageData(0, 0, w, h)
  const lowData = lctx.getImageData(0, 0, w, h)
  const fineData = fctx.getImageData(0, 0, w, h)
  const maskData = sctx.getImageData(0, 0, w, h)
  const alpha = Math.min(0.58, strength * 0.68)
  const textureKeep = 0.6
  const edgeProtect = 0.65
  const edgeCut = 18

  for (let i = 0; i < src.data.length; i += 4) {
    const m = maskData.data[i + 3] / 255
    if (m <= 0) continue
    const dr = src.data[i] - fineData.data[i]
    const dg = src.data[i + 1] - fineData.data[i + 1]
    const db = src.data[i + 2] - fineData.data[i + 2]
    // 边缘越强，磨皮权重越低：眼睛、眉毛、嘴唇和发丝不被抹平。
    const edge = Math.min(1, Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db)) / edgeCut)
    const a = alpha * m * (1 - edgeProtect * edge)
    if (a <= 0) continue
    const sr = Math.min(255, Math.max(0, lowData.data[i] + dr * textureKeep))
    const sg = Math.min(255, Math.max(0, lowData.data[i + 1] + dg * textureKeep))
    const sb = Math.min(255, Math.max(0, lowData.data[i + 2] + db * textureKeep))
    src.data[i] = Math.round(src.data[i] * (1 - a) + sr * a)
    src.data[i + 1] = Math.round(src.data[i + 1] * (1 - a) + sg * a)
    src.data[i + 2] = Math.round(src.data[i + 2] * (1 - a) + sb * a)
  }
  ctx.putImageData(src, 0, 0)
}

/** 对已经合成好的画布做同款肤色平滑；预览和导出共用，避免两套效果。 */
export function smoothCanvasSkin(canvas: HTMLCanvasElement, strength: number): void {
  const ctx = canvas.getContext("2d")
  if (!ctx || strength <= 0) return
  smoothSkin(ctx, strength)
}

export async function renderStyled(baseUrl: string, beauty: BeautyOptions): Promise<string> {
  if (!hasStyle(beauty)) return baseUrl
  const img = await load(baseUrl)
  const w = img.naturalWidth || img.width
  const h = img.naturalHeight || img.height
  const canvas = document.createElement("canvas")
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext("2d")
  if (!ctx) return baseUrl
  ctx.drawImage(img, 0, 0, w, h)
  if (beauty.strength > 0) smoothSkin(ctx, beauty.strength)
  // 打印版走最高档；要压到报名上限的是另一份下载，不在这里损失画质。
  return canvas.toDataURL("image/jpeg", 0.98)
}

function encode(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("浏览器没能编码这张图")), "image/jpeg", quality)
  })
}

/** canvas 重编码会把 JFIF 密度写成 1:1（读数 72dpi）；补回声明值，像素不动。 */
export async function stampJpegDpi(blob: Blob, dpi: number): Promise<Blob> {
  const head = new Uint8Array(await blob.slice(0, 20).arrayBuffer())
  const isJfif = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff && head[3] === 0xe0
    && head[6] === 0x4a && head[7] === 0x46 && head[8] === 0x49 && head[9] === 0x46
  if (!isJfif) return blob
  const value = Math.max(1, Math.min(65535, Math.round(dpi)))
  const bytes = new Uint8Array(await blob.arrayBuffer())
  bytes[13] = 1
  bytes[14] = value >> 8
  bytes[15] = value & 0xff
  bytes[16] = value >> 8
  bytes[17] = value & 0xff
  return new Blob([bytes], { type: "image/jpeg" })
}

export type FileRange = { minBytes?: number | null; maxBytes?: number | null }
export type RangeResult = {
  blob: Blob
  bytes: number
  /** 压到上限内的最高质量仍低于下限：报名系统可能会退回，界面必须说清。 */
  underMin: boolean
  /** 原文件本来就在区间里，没重压。 */
  untouched: boolean
}

/**
 * 只给报名上传用的另一份下载，像素尺寸不动。
 *
 * 顺序：原文件已在区间内就原样给（不白白重压一次）；否则在质量轴上二分，
 * 取「不超过上限的最高一档」，再核对下限。下限够不着时不缩像素、也不假装合格，
 * 把最接近的一档交出去并回报 `underMin` —— 与内核 `fit_size` 同一口径。
 * 打印版永远不经过这里。
 */
export async function compressToRange(url: string, range: FileRange, dpi?: number): Promise<RangeResult> {
  const minBytes = range.minBytes ?? null
  const maxBytes = range.maxBytes ?? null
  if (minBytes == null && maxBytes == null) throw new Error("这一档没有文件大小要求，不需要压报名版")

  const finish = (blob: Blob, underMin: boolean, untouched: boolean): RangeResult =>
    ({ blob, bytes: blob.size, underMin, untouched })

  const inRange = (size: number) =>
    (maxBytes == null || size <= maxBytes) && (minBytes == null || size >= minBytes)

  const original = await fetch(url).then((res) => {
    if (!res.ok) throw new Error(`读不到成品文件（HTTP ${res.status}）`)
    return res.blob()
  })
  if (inRange(original.size)) {
    return { blob: original, bytes: original.size, underMin: false, untouched: true }
  }

  const img = await load(url)
  const w = img.naturalWidth || img.width
  const h = img.naturalHeight || img.height
  const canvas = document.createElement("canvas")
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("浏览器没能准备压缩画布")
  ctx.drawImage(img, 0, 0, w, h)

  // 只有下限时，唯一能做大文件的办法是把质量拉满（像素不许动）。
  if (maxBytes == null) {
    const best = await encode(canvas, 1)
    const final = dpi ? await stampJpegDpi(best, dpi) : best
    return finish(final, minBytes != null && final.size < minBytes, false)
  }

  let low = 0.12
  let high = 1
  let best: Blob | null = null
  for (let i = 0; i < 9; i += 1) {
    const quality = (low + high) / 2
    const blob = await encode(canvas, quality)
    if (blob.size <= maxBytes) {
      best = blob
      low = quality
    } else {
      high = quality
    }
  }
  if (!best) {
    const fallback = await encode(canvas, 0.12)
    if (fallback.size > maxBytes) {
      throw new Error(`最低质量仍有 ${Math.ceil(fallback.size / 1024)}KB，超过 ${Math.round(maxBytes / 1024)}KB`)
    }
    best = fallback
  }
  const final = dpi ? await stampJpegDpi(best, dpi) : best
  return finish(final, minBytes != null && final.size < minBytes, false)
}
