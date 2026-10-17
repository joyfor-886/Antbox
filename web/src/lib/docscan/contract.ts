/*
 * 试卷扫描（docscan）的能力契约 —— 对 `kernel/capabilities/docscan.py` 冻结出参的 TS 侧映射。
 * 这里只放「类型 + 纯函数」，不碰传输：所有调用一律经 `kernelClient`（见 kernel-client.ts 第 9 节）。
 */
import { kernelStagedUrl } from "@/lib/kernel-client"
import type { KernelFailure, KernelStatusReport } from "@/lib/kernel-client"

export const CAP_DETECT = "toolbox.docscan.detect@1.0"
export const CAP_RECTIFY = "toolbox.docscan.rectify@1.0"
export const CAP_EXPORT = "toolbox.docscan.export_pdf@1.0"
export const CAP_DEWARP = "toolbox.docscan.dewarp@1.0"

/** 角点顺序固定 左上 / 右上 / 右下 / 左下；坐标 = **内核解码并 EXIF 归正后的像素**（不是 CSS px）。 */
export type QuadPoint = [number, number]
export type Quad = [QuadPoint, QuadPoint, QuadPoint, QuadPoint]

export const CORNER_LABELS = ["左上", "右上", "右下", "左下"] as const
/** 边 = 该边两端角点序号；拖动时两端一起平移。 */
export const EDGE_PAIRS: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 0],
]
export const EDGE_LABELS = ["上边", "右边", "下边", "左边"] as const

/**
 * `GEOMETRY_CHECK` 是内核在冻结契约之外多给的第三个值（见 docscan.py 模块 docstring）：
 * 置信度正常但几何自检判疑 —— 实测那 4 例「静默输出错误结果」就落在这里，必须被界面拦住。
 */
export type DetectReason = "EDGE_NOT_FOUND" | "LOW_CONFIDENCE" | "GEOMETRY_CHECK" | null

export type ImageDims = { width: number; height: number }

export type DetectResponse = {
  quad: number[][] | null
  confidence: number
  flags: string[]
  needs_review: boolean
  reason: DetectReason
  reason_detail?: string | null
  image: ImageDims & { source_width?: number; source_height?: number; downscaled?: boolean }
  timings?: { model_ms?: number; check_ms?: number }
  confidence_threshold?: number
}

export type ContentCut = { x: number; y: number; w: number; h: number }

export type RectifyResponse = {
  result: { id: string; previewUrl?: string; bytes?: number; width?: number; height?: number }
  width: number
  height: number
  margin_px: number
  content_cut: ContentCut
  content_cut_risk: boolean
  margin_ok?: boolean
  required_margin_px?: number
  safety_mm?: number
  needs_review?: boolean
  timings?: { rectify_ms?: number }
}

export type DewarpResponse = {
  result: { id: string; previewUrl?: string }
  applied: boolean
  reason?: string | null
  width: number
  height: number
  uvdoc_available?: boolean
}

export type ExportResponse = {
  result: { id: string; previewUrl?: string; name?: string }
  filename: string
  pages: number
  bytes: number
  conservative_dpi: number
  printable_dpi: number
  limited_by_page?: number
  layout?: { paper: string; margin_mm: number; fit: string; dpi?: number }
  pages_detail?: Array<{ page: number; conservative_dpi: number; level?: string; message?: string }>
}

/** 内核信封里附带的警告（`data.warnings`）：NEEDS_REVIEW / PROVIDER_FALLBACK 等。 */
export type KernelWarning = { code?: string; message?: string }

/**
 * `/api/status` 比 `KernelStatusReport` 声明的字段更多；这里只**加宽视图**（不改 kernel-client），
 * D-4 要求的能力可用性（dewarp 是否 not_implemented）与暂存目录都在这两处。
 */
export type CapabilityRow = {
  ref: string
  name: string
  module: string
  title: string
  state: string
  note?: string
}

export type DocscanStatusReport = KernelStatusReport & {
  capabilities?: CapabilityRow[]
  staging?: { root?: string; ttl_seconds?: number; max_mib?: number; handle_shape?: string }
  problems?: string[]
  routes?: string[]
}

export type Paper = "a4" | "letter"
export type Fit = "contain" | "stretch"

/** 内核硬限（`shared/pdf.MARGIN_MIN/MAX_MM`，§F7）：越界是**拒绝**不是钳值，所以 UI 侧必须锁死区间。 */
export const MARGIN_MIN_MM = 0
export const MARGIN_MAX_MM = 10
export const MARGIN_DEFAULT_MM = 3

export const PAPER_MM: Record<Paper, { w: number; h: number; label: string }> = {
  a4: { w: 210, h: 297, label: "A4 210×297mm" },
  letter: { w: 215.9, h: 279.4, label: "Letter 216×279mm" },
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}

/** 内核给的是 `number[][]`；形状不对（缺项 / 非有限数）就当没检出，别拿去画手柄。 */
export function asQuad(raw: number[][] | null | undefined): Quad | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null
  const out: number[][] = []
  for (const p of raw) {
    if (!Array.isArray(p) || p.length < 2) return null
    const x = Number(p[0])
    const y = Number(p[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    out.push([x, y])
  }
  return out as unknown as Quad
}

export function copyQuad(q: Quad): Quad {
  return q.map(([x, y]) => [x, y]) as unknown as Quad
}

/**
 * 内核没检出四角时给的手动起点：整幅内缩 4%。
 * 判据不在这层做（几何自检归内核），这只是为了「拖四角是主交互」时手上一定有东西可拖。
 */
export function fallbackQuad(dims: ImageDims): Quad {
  const fx = dims.width * 0.04
  const fy = dims.height * 0.04
  return [
    [fx, fy],
    [dims.width - fx, fy],
    [dims.width - fx, dims.height - fy],
    [fx, dims.height - fy],
  ]
}

export function clampQuad(quad: Quad, dims: ImageDims): Quad {
  return quad.map(([x, y]) => [
    Math.round(clamp(x, 0, dims.width) * 100) / 100,
    Math.round(clamp(y, 0, dims.height) * 100) / 100,
  ]) as unknown as Quad
}

export function quadToInput(quad: Quad): number[][] {
  return quad.map(([x, y]) => [x, y])
}

/** 面积（鞋带公式）；用于「这一刀切掉多大」的人话回显。 */
export function quadArea(quad: Quad): number {
  let s = 0
  for (let i = 0; i < 4; i += 1) {
    const [x1, y1] = quad[i]
    const [x2, y2] = quad[(i + 1) % 4]
    s += x1 * y2 - x2 * y1
  }
  return Math.abs(s) / 2
}

/**
 * 句柄失效（TTL 900s 到期或被 sweep 清掉）的判据：内核回 `HANDLE_NOT_FOUND`（200 信封）。
 * 这条必须认出来 —— 产品动作是「重新上传」，不是给店员看栈。
 */
export function isStaleHandleFailure(failure: KernelFailure | undefined | null): boolean {
  if (!failure) return false
  const code = String(failure.code ?? "").toUpperCase()
  if (code === "HANDLE_NOT_FOUND") return true
  return /句柄.*(过期|不在暂存区|重新上传)/.test(failure.message ?? "")
}

export function isKernelUnreachable(failure: KernelFailure | undefined | null): boolean {
  if (!failure) return false
  return failure.code === "kernel_unreachable" || String(failure.code).toUpperCase() === "KERNEL_UNREACHABLE"
}

/**
 * 成品取回。`previewUrl` 不是成品（那是缩小的回显图，PDF 更没有），
 * 所以走内核的 `GET /api/staged/<sha256>`：句柄本身就是内容寻址的哈希，
 * 能拼进 URL 的只有十六进制，遍历不了文件系统。
 */
export function artifactDownloadUrl(handle: { previewUrl?: string; url?: string; id?: string } | undefined): string | null {
  if (handle?.url?.startsWith("http://127.0.0.1")) return handle.url
  if (!handle?.id || !/^sha256:[0-9a-f]{64}$/.test(handle.id)) return null
  return kernelStagedUrl(handle.id)
}

/**
 * 暂存区里的真实文件名 = **内容哈希 + 原扩展名**（`staging._bin_path`），
 * 不是页面给的成品名 —— 成品名只当标签用。给用户看路径时得按内核的命名规则拼。
 */
export function stagedFilePath(root: string | undefined, handle: { id?: string; name?: string } | undefined): string | null {
  if (!root || !handle?.id) return null
  const hex = handle.id.replace(/^sha256:/, "")
  const ext = handle.name?.match(/\.([a-z0-9]{1,5})$/i)?.[1]?.toLowerCase()
  return `${root.replace(/\/$/, "")}/${hex}${ext ? `.${ext}` : ""}`
}

export function humanBytes(n: number | undefined): string {
  if (!n || n < 0) return "—"
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

export const REASON_HINT: Record<Exclude<DetectReason, null>, string> = {
  EDGE_NOT_FOUND: "四角没检出来：请重拍，或直接拖动四个角把页面框住。",
  LOW_CONFIDENCE: "自动找边把握不够：结果可能可用，但请目视确认四个角。",
  GEOMETRY_CHECK: "框看着正，但形状不像一页纸：这一类就是「看起来对、其实裁歪」，请人工确认。",
}

/** 从 /api/status 的能力表里读 dewarp 的可用性（D-4：缺席要如实显示，不许装看不见）。 */
export function describeDewarp(report: DocscanStatusReport | undefined): {
  state: "ready" | "not_implemented" | "unknown"
  note: string
} {
  const row = report?.capabilities?.find((c) => c.name === "toolbox.docscan.dewarp" || c.ref.startsWith("toolbox.docscan.dewarp"))
  if (!row) {
    return { state: "unknown", note: "还没问到处理程序这一档能不能用。" }
  }
  return { state: row.state === "ready" ? "ready" : "not_implemented", note: row.note ?? "" }
}
