/*
 * 从设计稿底图读物理 DPI：PNG pHYs、JPEG JFIF / EXIF。
 * 只用于「导入底图自动定模板尺寸」；读不到时由调用方按 300dpi 估算。
 */
export type ImageDpiInfo = { dpi: number | null; source: "png-phys" | "jfif" | "exif" | null }

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const MIN_DPI = 10
const MAX_DPI = 2400

function sane(dpi: number): number | null {
  if (!Number.isFinite(dpi) || dpi < MIN_DPI || dpi > MAX_DPI) return null
  return Math.round(dpi * 10) / 10
}

function parsePng(b: Uint8Array): ImageDpiInfo | null {
  if (b.length < 8 || PNG_SIG.some((v, i) => b[i] !== v)) return null
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  let off = 8
  while (off + 12 <= b.length) {
    const len = view.getUint32(off)
    const type = String.fromCharCode(b[off + 4], b[off + 5], b[off + 6], b[off + 7])
    if (type === "pHYs") {
      if (len >= 9 && off + 17 <= b.length && b[off + 16] === 1) {
        const xppm = view.getUint32(off + 8)
        const yppm = view.getUint32(off + 12)
        const ppm = xppm && yppm ? (xppm + yppm) / 2 : xppm || yppm
        const dpi = sane(ppm * 0.0254)
        if (dpi) return { dpi, source: "png-phys" }
      }
      return { dpi: null, source: null }
    }
    if (type === "IEND" || len > b.length) break
    off += 12 + len
  }
  return { dpi: null, source: null }
}

function parseExif(b: Uint8Array, start: number, end: number): number | null {
  if (start + 8 > end) return null
  const little = b[start] === 0x49 && b[start + 1] === 0x49
  const big = b[start] === 0x4d && b[start + 1] === 0x4d
  if (!little && !big) return null
  const u16 = (o: number) => (little ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1])
  const u32 = (o: number) => (little
    ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
    : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0)
  if (u16(start + 2) !== 42) return null
  const ifd = start + u32(start + 4)
  if (ifd + 2 > end) return null
  const count = u16(ifd)
  let xres = 0
  let yres = 0
  let unit = 2
  for (let i = 0; i < count; i += 1) {
    const e = ifd + 2 + i * 12
    if (e + 12 > end) break
    const tag = u16(e)
    const type = u16(e + 2)
    const num = u32(e + 4)
    if (type === 5 && num >= 1) {
      const at = start + u32(e + 8)
      if (at + 8 > end) continue
      const value = u32(at) / (u32(at + 4) || 1)
      if (tag === 0x011a) xres = value
      if (tag === 0x011b) yres = value
    } else if (tag === 0x0128 && type === 3) {
      unit = u16(e + 8)
    }
  }
  const res = xres || yres
  if (!res) return null
  return sane(unit === 3 ? res * 2.54 : res)
}

function parseJpeg(b: Uint8Array): ImageDpiInfo | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null
  let off = 2
  while (off + 4 <= b.length) {
    if (b[off] !== 0xff) { off += 1; continue }
    const marker = b[off + 1]
    if (marker === 0xff) { off += 1; continue }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue }
    if (marker === 0xd9 || marker === 0xda) break
    const len = (b[off + 2] << 8) | b[off + 3]
    if (len < 2) break
    const segStart = off + 4
    const segEnd = off + 2 + len
    if (segEnd > b.length) break
    if (marker === 0xe0 && len >= 16) {
      const jfif = b[segStart] === 0x4a && b[segStart + 1] === 0x46 && b[segStart + 2] === 0x49 && b[segStart + 3] === 0x46 && b[segStart + 4] === 0
      if (jfif) {
        const units = b[segStart + 7]
        const xdensity = (b[segStart + 8] << 8) | b[segStart + 9]
        const dpi = units === 1 ? sane(xdensity) : units === 2 ? sane(xdensity * 2.54) : null
        if (dpi) return { dpi, source: "jfif" }
      }
    }
    if (marker === 0xe1 && len >= 8) {
      const exif = b[segStart] === 0x45 && b[segStart + 1] === 0x78 && b[segStart + 2] === 0x69 && b[segStart + 3] === 0x66 && b[segStart + 4] === 0 && b[segStart + 5] === 0
      if (exif) {
        const dpi = parseExif(b, segStart + 6, segEnd)
        if (dpi) return { dpi, source: "exif" }
      }
    }
    off = segEnd
  }
  return { dpi: null, source: null }
}

export async function readImageDpi(file: Blob): Promise<ImageDpiInfo> {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer())
    return parsePng(bytes) ?? parseJpeg(bytes) ?? { dpi: null, source: null }
  } catch {
    return { dpi: null, source: null }
  }
}

export const FALLBACK_DPI = 300

export function pxToMm(px: number, dpi: number): number {
  return Math.round((px / dpi) * 25.4 * 10) / 10
}
