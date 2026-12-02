/*
 * 图片矫正（内部标识 imagefix）的能力契约 —— 对 `kernel/capabilities/imagefix.py` 冻结出参的 TS 侧映射。
 * 这里只放「类型 + 纯函数」，不碰传输：所有调用一律经 `kernelClient`（见 kernel-client.ts 第 9 节）。
 */
import { kernelStagedUrl } from "@/lib/kernel-client"
import type { KernelFailure, KernelStatusReport } from "@/lib/kernel-client"

export const CAP_DETECT = "toolbox.imagefix.detect@1.0"
export const CAP_BLANK = "toolbox.imagefix.detect_blank@1.0"
export const CAP_ORIENTATION = "toolbox.imagefix.detect_orientation@1.0"
export const CAP_RECTIFY = "toolbox.imagefix.rectify@1.0"
export const CAP_EXPORT = "toolbox.imagefix.export_pdf@1.0"
export const CAP_EXPORT_SHEETS = "toolbox.imagefix.export_sheets@1.0"
export const CAP_DEWARP = "toolbox.imagefix.dewarp@1.0"
export const CAP_DETECT_CURVES = "toolbox.imagefix.detect_curves@1.0"
export const CAP_SNAP_CURVES = "toolbox.imagefix.snap_curves@1.0"
export const CAP_DEWARP_CURVES = "toolbox.imagefix.dewarp_curves@1.0"
export const CAP_ENHANCE = "toolbox.imagefix.classify_enhance@1.0"
export const CAP_ERASE = "toolbox.imagefix.erase_handwriting@1.0"
export const CAP_SPLIT_SPREAD = "toolbox.imagefix.split_spread@1.0"

export type SplitSpreadResponse = {
  applied: boolean
  is_spread: boolean
  split_x?: number | null
  confidence?: number
  valley_depth?: number
  reason?: string | null
  pages: Array<{
    handle: { id: string; previewUrl?: string }
    width: number
    height: number
    dpi?: number
    side: "left" | "right"
  }>
  timings?: { split_ms?: number }
}

/**
 * 增强档位。`photo` 是纯前端档（不上送内核，保持校正后的原样）；
 * `auto` 由内核只分彩色/灰度，**不会**输出二值图 —— 黑白必须显式选。
 * `white` / `shadow` / `contrast` 是显式预设：白平衡、强去阴影、高对比。
 */
export type EnhanceMode = "auto" | "color" | "gray" | "bw" | "stamp_bw" | "white" | "shadow" | "contrast"
export type EnhancePreset = "photo" | EnhanceMode

export const ENHANCE_LABEL: Record<EnhancePreset, string> = {
  auto: "自动",
  color: "彩色",
  gray: "灰度",
  bw: "黑白",
  stamp_bw: "增白留彩",
  white: "白平衡",
  shadow: "去阴影",
  contrast: "高对比",
  photo: "不增强",
}

/** 按心智分组排两行：色彩基础（自动/彩色/灰度/增白留彩/黑白）+ 专项校正与关闭。 */
export const ENHANCE_CHOICES: ReadonlyArray<EnhancePreset> =
  ["auto", "color", "gray", "stamp_bw", "bw", "white", "shadow", "contrast", "photo"]

/** 档位语义放 tooltip：面板里只留一句操作提示，不再堆长段说明。 */
export const ENHANCE_HINT: Record<EnhancePreset, string> = {
  auto: "按彩色/灰度自动分路并去阴影",
  color: "保留彩色",
  gray: "整页转灰度",
  bw: "会丢掉浅色底纹和铅笔字，只适合纯印刷体",
  stamp_bw: "纸底提白省墨，保留红章与彩色批注",
  white: "校正整页色偏",
  shadow: "专治半边暗",
  contrast: "让字更实",
  photo: "不做增强",
}

/** 拉直档位：auto 优先 UVDoc 模型、平纸/缺权重落文本行档；text 只跑文本行；uvdoc 只跑模型。 */
export type DewarpMethod = "auto" | "text" | "uvdoc"

export const DEWARP_LABEL: Record<DewarpMethod, string> = {
  auto: "自动",
  text: "文本行",
  // §14.1：界面不出现模型名（UVDoc）。店员只需要知道「走模型」这一档。
  uvdoc: "模型拉直",
}

export const DEWARP_CHOICES: ReadonlyArray<DewarpMethod> = ["auto", "text", "uvdoc"]

export const DEWARP_HINT: Record<DewarpMethod, string> = {
  auto: "能用模型时优先走模型，平纸或无字的页面自动改用文本行",
  text: "纯按几何做、始终可用",
  uvdoc: "只用模型；本机没装模型时只做裁切",
}

/** 增强滑杆（0–100），与内核 color.normalize_params 同口径；中点 50 = 历史默认观感。 */
export type EnhanceParams = { shadow: number; contrast: number; white: number; bw: number }

export function enhanceParamDefaults(mode: EnhancePreset): EnhanceParams {
  return {
    shadow: mode === "shadow" ? 100 : 50,
    contrast: mode === "contrast" ? 100 : 50,
    white: 100,
    bw: 50,
  }
}

export const ENHANCE_PARAM_SPECS: ReadonlyArray<{
  key: keyof EnhanceParams
  label: string
  modes: ReadonlyArray<EnhancePreset>
  hint: string
}> = [
  {
    key: "shadow", label: "去阴影强度",
    modes: ["auto", "white", "shadow", "contrast", "color", "gray", "bw", "stamp_bw"],
    hint: "越大纸面光照抹得越平，半边暗更干净",
  },
  {
    key: "contrast", label: "对比",
    modes: ["auto", "white", "shadow", "contrast", "color", "gray", "bw", "stamp_bw"],
    hint: "越大字越实、灰底越干净",
  },
  {
    key: "white", label: "白平衡力度",
    modes: ["white", "contrast"],
    hint: "校正整页色偏的力度",
  },
  {
    key: "bw", label: "黑白阈值",
    modes: ["bw", "stamp_bw"],
    hint: "调低保留铅笔浅字，调高纸面更干净",
  },
]

/** 档位专属参数排第一、公共参数顺延；未列出的档位保持声明顺序。 */
const PARAM_ORDER: Partial<Record<EnhancePreset, ReadonlyArray<keyof EnhanceParams>>> = {
  white: ["white", "shadow", "contrast"],
  contrast: ["contrast", "white", "shadow"],
  shadow: ["shadow", "contrast"],
  bw: ["bw", "shadow", "contrast"],
}

export function orderedEnhanceParams(mode: EnhancePreset) {
  const specs = ENHANCE_PARAM_SPECS.filter((s) => s.modes.includes(mode))
  const order = PARAM_ORDER[mode]
  if (!order) return specs
  return [...specs].sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))
}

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
 * `GEOMETRY_CHECK` 是内核在冻结契约之外多给的第三个值（见 imagefix.py 模块 docstring）：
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
  // 三档耗时分列：classical 档不跑模型，model_ms 就是 0，所以"找边花了多久"要看
  // classical_ms。缺这个键时前端只能显示 0ms。
  timings?: { model_ms?: number; classical_ms?: number; check_ms?: number }
  confidence_threshold?: number
  /** 实际给四角的那一档：classical / docquadnet256；weight 是模型文件名，经典档为 null。 */
  model?: string | null
  weight?: string | null
  quad_source?: "model" | "classical"
  /** 四角模型这次能不能用、为什么没用上（REJECTED_BY_CHECK 表示四角未过几何自检）。 */
  quad_model?: { available: boolean; reason: string | null; detail: string | null; model: string | null }
}

export type ContentCut = { x: number; y: number; w: number; h: number }

/** 方向检测：只回建议（0/180/null），不自动旋转。 */
export type DetectOrientationResponse = {
  suggestion: 0 | 180 | null
  confidence: number
  engine?: string
  lines?: { upright: number; rotated: number }
  scores?: { upright: number; rotated: number }
  mean_confidence?: { upright: number; rotated: number }
  timings?: { ms?: number }
  image?: ImageDims
}

/** 空白页检测：三项判据同时很低才 blank=true；界面上只是建议，不自动删页。 */
/**
 * 两遍扫描（先扫全部正面，再翻面扫全部背面）→ 阅读顺序 f1,b1,f2,b2…。
 * 翻面扫时背面通常倒序输出（bN…b1），由 `backOrder` 指定；奇数页最后一张按单面处理。
 */
export function twoPassReadingOrder<T>(items: T[], backOrder: "reversed" | "same"): T[] {
  const frontCount = Math.ceil(items.length / 2)
  const fronts = items.slice(0, frontCount)
  const backs = items.slice(frontCount)
  const orderedBacks = backOrder === "reversed" ? [...backs].reverse() : backs
  const out: T[] = []
  for (let i = 0; i < fronts.length; i += 1) {
    out.push(fronts[i])
    if (orderedBacks[i] !== undefined) out.push(orderedBacks[i])
  }
  return out
}

/** 双面交错扫描的纸张计数：pages 按 f1,b1,f2,b2… 排列，背面空白（或缺失）算单面纸。 */
export function duplexSheetCounts(blankFlags: boolean[]): { sheets: number; simplex: number; duplex: number } {
  const sheets = Math.ceil(blankFlags.length / 2)
  let simplex = 0
  for (let i = 0; i < blankFlags.length; i += 2) {
    if (blankFlags[i + 1] === undefined || blankFlags[i + 1]) simplex += 1
  }
  return { sheets, simplex, duplex: sheets - simplex }
}

export type DetectBlankResponse = {
  blank: boolean
  uncertain?: boolean
  category?: "blank" | "suspect" | "content"
  confidence: number
  coverage: number
  edge_density: number
  component_count?: number
  paper_level?: number
  ink_threshold?: number
  trimmed?: { left: number; top: number; right: number; bottom: number }
  size?: ImageDims
  timings?: { ms?: number }
}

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
  /** 成品比例：auto = 跟随纸/原图画幅比例（默认）；a4 = 2480×3508。 */
  paper?: "auto" | "a4"
  /** 按成品长边 / A4 长边估算的打印 dpi，不再一律谎报 300。 */
  dpi?: number
  dpi_note?: string
  /** 正文倾斜修正（直线修正）：转了多少度、转没转、没转的原因。 */
  skew_deg?: number | null
  skew_applied?: boolean
  skew_mad_deg?: number | null
  skew_reason?: string | null
  needs_review?: boolean
  timings?: { rectify_ms?: number }
}

export type DewarpResponse = {
  result: { id: string; previewUrl?: string }
  applied: boolean
  reason?: string | null
  width: number
  height: number
  /** text = 无模型文本行档（随包可用）；uvdoc = UVDoc ONNX 模型档。 */
  method?: "text" | "uvdoc"
  paper?: "auto" | "a4"
  dpi?: number
  cropped?: boolean
  skew_deg?: number | null
  skew_applied?: boolean
  skew_reason?: string | null
  metrics?: {
    line_count?: number
    shift_px?: number
    residual_before_px?: number
    residual_after_px?: number
    residual_gain?: number
  }
  uvdoc_available?: boolean
  model?: string | null
  model_name?: string
  model_used?: boolean
}

/** 曲边：每条边 4 点 = 起点 / 控制点1 / 控制点2 / 终点（8 手柄方案）。 */
export type CurveEdge = "top" | "right" | "bottom" | "left"
export type CurvePoint = [number, number]
/** 折痕线：两个端点，原图像素；多条平行折痕按顺序分片。 */
export type FoldLine = [CurvePoint, CurvePoint]
/**
 * 顺序与内核一致：top 左上→右上、right 右上→右下、bottom 右下→左下、left 左下→左上。
 * 坐标 = **原始照片**像素（与内核 `dewarp_curves`、四角编辑器同一坐标系）。
 */
export type ScanCurves = Record<CurveEdge, CurvePoint[]>

/**
 * 局部重吸附区间：每条边给 [u0, u1]，u 是沿该边弧长归一化到 0~1 的位置。
 * 只有这些区间会被重吸，段外保持用户手调的形状。
 */
export type SnapRanges = Partial<Record<CurveEdge, [number, number]>>

/** 自动识别对每条边的判决；`usable=false` 时 curves 里给的是直边种子。 */
export type CurveEdgeReport = {
  usable: boolean
  source: "detected" | "seed"
  confidence: number
  coverage?: number
  residual_px?: number | null
  bow_px?: number
  reason?: string | null
  /** P2 吸附：这条边是否被吸到了真实纸边（`usable=false` 但 `snapped=true` 也算可用）。 */
  snapped?: boolean
  snap_reason?: string | null
  snap_shift_px?: number
}

/**
 * 单条边的吸附判决（`toolbox.imagefix.snap_curves@1.0`）。
 * `applied=false` 时 curves 里原样回显输入 —— 认不出就如实说认不出。
 */
export type SnapEdgeReport = {
  applied: boolean
  reason?: string | null
  coverage: number
  shift_px: number
  residual_px?: number | null
  confidence: number
  free_ends?: boolean
  /** 局部重吸时，没被请求的边会标 skipped=true（原样回显，不代表认不出纸边）。 */
  skipped?: boolean
}

export type SnapCurvesResponse = {
  curves: Record<CurveEdge, CurvePoint[]>
  edges: Record<CurveEdge, SnapEdgeReport>
  /** 四条边闭合后的角点（原图像素）；贴画幅的角点会被放开并重算。 */
  corners: number[][]
  quad: number[][]
  quad_changed: boolean
  applied: boolean
  snapped_edges: number
  band_frac: number
  metrics?: Record<string, unknown>
  source?: ImageDims
  timings?: { snap_ms?: number; engine_ms?: number }
  /** 局部重吸时回显本次请求的区间，便于前端确认哪几段真的重算了。 */
  ranges?: Partial<Record<CurveEdge, [number, number]>>
  note?: string
}

/** 四角初值模型（DocQuadNet 一类 ONNX）的可用性；缺席时 `available=false`，绝不伪造角点。 */
export type QuadModelReport = {
  available: boolean
  reason?: string | null
  detail?: string | null
  model?: string | null
}

export type DetectCurvesResponse = {
  curves: Record<CurveEdge, CurvePoint[]>
  edges: Record<CurveEdge, CurveEdgeReport>
  usable: boolean
  detected_edges: number
  /** 其中有多少条是「原本不可信、但吸附到了真实纸边」。 */
  snapped_edges?: number
  confidence: number
  reason?: string | null
  reasons?: string[]
  quad?: number[][]
  /**
   * 预期四角的来源：页面传入 / ONNX 模型初值 / 内核 classical 自动检出 / 整幅内缩兜底。
   */
  quad_source?: "input" | "model" | "detected" | "default"
  /** 吸附把角点从「贴画幅的假角」挪到了真纸角时为 true。 */
  quad_changed?: boolean
  quad_model?: QuadModelReport
  snap?: { applied: boolean; snapped_edges: number; edges: Record<CurveEdge, SnapEdgeReport> }
  metrics?: { work_scale?: number; edges?: Record<string, Record<string, number | null>>; snap?: Record<string, unknown> }
  timings?: { detect_ms?: number; snap_ms?: number }
  source?: ImageDims
  note?: string
}

export type CurvesResponse = {
  result: { id: string; previewUrl?: string; bytes?: number }
  width: number
  height: number
  /** auto = 跟随纸/原图画幅比例（默认）；a4 = 旧行为 2480×3508。 */
  paper?: "auto" | "a4"
  dpi?: number
  applied: boolean
  reason?: string | null
  margin_px?: number
  /** 曲边档的三维基底：applied=true 表示 UVDoc 原图网格已参与；false 为几何兜底。 */
  spatial?: boolean
  /** 折痕线是否真的参与了分片；false 时 `fold_reason` 必须说明原因。 */
  folds_applied?: boolean
  fold_reason?: string | null
  dewarp?: {
    applied: boolean
    method?: "uvdoc" | "manual" | null
    reason?: string | null
    folds_applied?: boolean
    fold_reason?: string | null
    model?: string | null
    model_name?: string
    model_used?: boolean
  }
  metrics?: {
    max_bow_px?: number
    source?: [number, number]
    base?: "uvdoc" | "uvdoc+folds"
    grid_correction_px?: number
    folds?: number
    fold_axis?: "h" | "v"
    fold_band_px?: number
    fold_shift_px?: number
  }
  timings?: { curves_ms?: number; uvdoc_ms?: number }
}

export type EnhanceResponse = {
  result: { id: string; previewUrl?: string; bytes?: number }
  width: number
  height: number
  mode: Exclude<EnhanceMode, "auto">
  source_mode: "color" | "gray"
  color_ratio: number
  confidence: number
  applied: boolean
  reason?: string | null
  metrics?: {
    black_point?: number
    white_point?: number
    mean_gain?: number
    background_method?: string
    deshadow_ai?: {
      applied?: boolean
      mode?: string
      reason?: string | null
      model?: string | null
      detail?: string | null
      mean_gain?: number
      ms?: number
    } | null
  }
  params?: EnhanceParams
  timings?: { enhance_ms?: number }
  note?: string
}

export type EraseResponse = {
  result: { id: string; previewUrl?: string; bytes?: number }
  width: number
  height: number
  applied: boolean
  reason?: string | null
  strokes: number
  brush_px: number
  dilate_px: number
  protection: { enabled: boolean; n_rules: number; protected_px: number; removed_px: number; components: Array<{ rule?: string }> }
  fill: { method: string; radius: number; n_regions: number; ms: number }
  dpi: number
  timings?: { erase_ms?: number }
  note?: string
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

/** 自定义纸张整版 PDF（拼版后入）；page_mm = [宽mm, 高mm]。 */
export type ExportSheetsResponse = {
  result: { id: string; previewUrl?: string; name?: string }
  filename: string
  pages: number
  page_mm: [number, number]
  bytes?: number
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

export type ImageFixStatusReport = KernelStatusReport & {
  capabilities?: CapabilityRow[]
  staging?: { root?: string; ttl_seconds?: number; max_mib?: number; handle_shape?: string }
  problems?: string[]
  routes?: string[]
}

export type PaperPreset = "a3" | "a4" | "a5" | "a6" | "b5" | "b6" | "16k" | "letter" | "legal"
export type Paper = PaperPreset | "custom"
export type Fit = "contain" | "stretch"

/** 内核硬限（`shared/pdf.MARGIN_MIN/MAX_MM`，§F7）：越界是**拒绝**不是钳值，所以 UI 侧必须锁死区间。
 *  2026-12-01 由 0–10 放宽到 0–30：A5/16K 的装订留白要得下。 */
export const MARGIN_MIN_MM = 0
export const MARGIN_MAX_MM = 30
export const MARGIN_DEFAULT_MM = 3

/** 与内核 `imageio.PAGE_MM` 同表（mm，竖版）。16K 取中国大 16 开 184×260。 */
export const PAPER_MM: Record<PaperPreset, { w: number; h: number; label: string }> = {
  a3: { w: 297, h: 420, label: "A3 297×420mm" },
  a4: { w: 210, h: 297, label: "A4 210×297mm" },
  a5: { w: 148, h: 210, label: "A5 148×210mm" },
  a6: { w: 105, h: 148, label: "A6 105×148mm" },
  b5: { w: 176, h: 250, label: "B5 176×250mm" },
  b6: { w: 125, h: 176, label: "B6 125×176mm" },
  "16k": { w: 184, h: 260, label: "16K 184×260mm" },
  letter: { w: 215.9, h: 279.4, label: "Letter 216×279mm" },
  legal: { w: 215.9, h: 355.6, label: "Legal 216×356mm" },
}
export const PAPER_CHOICES = Object.keys(PAPER_MM) as PaperPreset[]
/** 自定义纸的护栏与内核 `imageio.CUSTOM_MM_MIN/MAX` 同值。 */
export const CUSTOM_PAPER_MIN_MM = 50
export const CUSTOM_PAPER_MAX_MM = 1000
/** 文件在纸上大小：100% = 适应可印区（在边距内等比缩放到最大）。 */
export const SCALE_MIN = 0.25
export const SCALE_MAX = 2

export type PaperSettings = { paper: Paper; paperWmm: number; paperHmm: number }

/** settings → 实际用纸。自定义夹在护栏内；非数字回退 A4，绝不把 NaN 递给版面计算。 */
export function paperSpec(settings: PaperSettings): { w: number; h: number; label: string } {
  if (settings.paper !== "custom") {
    const hit = PAPER_MM[settings.paper]
    if (hit) return { w: hit.w, h: hit.h, label: hit.label }
  }
  const w = clamp(Number(settings.paperWmm), CUSTOM_PAPER_MIN_MM, CUSTOM_PAPER_MAX_MM)
  const h = clamp(Number(settings.paperHmm), CUSTOM_PAPER_MIN_MM, CUSTOM_PAPER_MAX_MM)
  const wOk = Number.isFinite(w) && w >= CUSTOM_PAPER_MIN_MM
  const hOk = Number.isFinite(h) && h >= CUSTOM_PAPER_MIN_MM
  if (!wOk || !hOk) return { ...PAPER_MM.a4 }
  return { w, h, label: `自定义 ${round1(w)}×${round1(h)}mm` }
}

function round1(v: number): number {
  return Math.round(v * 10) / 10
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

/** detect 的非文档标记：候选没有正文/纸边证据（人像、风景），不自动校正。 */
export const NON_DOCUMENT_FLAG = "non_document_target"

/**
 * §14.1：内核的 `reason_detail` 会带 `degenerate_quad` / `page_out_of_frame` / `MAD` 这类
 * 下划线内部标识，**不能直接上屏**。这里把已知的几何自检 flag 翻成人话；没登记的新码
 * 一律回退到一句通用说明，绝不把原始码抛给店员。
 */
export const GEOMETRY_FLAG_HINT: Record<string, string> = {
  degenerate_quad: "四个角几乎连成一条线，框不住整页纸",
  page_out_of_frame: "有一边超出了照片范围，页面没拍全",
  target_too_small: "框住的区域太小，可能没对准试卷",
  nonpaper_target: "框住的东西不像一张纸，可能拍到了桌面或别的东西",
  non_document_target: "这张看起来不是试卷/文档：没有正文和纸边证据，不会自动裁切",
  crop_line_inside_page: "检测到一条线穿过页面内部，可能裁掉了内容",
  aspect_ratio_off: "框出来的长宽比不像试卷",
  too_close_to_edge: "四角太贴近照片边缘，安全边不够",
}

/** 把内核 reason_detail（内部 flag 串）翻成店员看得懂的一句话。 */
export function humanizeReasonDetail(detail: string | null | undefined): string | null {
  if (!detail) return null
  // reason_detail 可能形如「几何自检判疑：degenerate_quad、page_out_of_frame」，
  // 逐段把已知 flag 换成人话，未知的丢掉（不暴露原始码）。
  const parts = detail
    .split(/[：:、,，\s]+/)
    .map((tok) => GEOMETRY_FLAG_HINT[tok.trim()])
    .filter((v): v is string => Boolean(v))
  if (parts.length) return `自动找边的结果需要你确认：${Array.from(new Set(parts)).join("；")}。`
  return "自动找边的结果需要你人工确认一下四个角。"
}

/**
 * 从 /api/status 的能力表里读「拉直」这一档能不能用（D-4：缺席要如实显示，
 * 显示成「未随包提供」，绝不显示成「已尝试且无需拉直」）。
 *
 * `state` 取值：
 *  - `ready`          模型档随包可用
 *  - `fallback`       模型缺席，会回退到文本行档（仍能拉，只是不用模型）
 *  - `not_available`  这一档根本没有（未随包提供 / 未接线）
 *  - `unknown`        还没问到 status
 */
export function describeDewarp(report: ImageFixStatusReport | undefined): {
  state: "ready" | "fallback" | "not_available" | "unknown"
  note: string
} {
  const row = report?.capabilities?.find(
    (c) => c.name === "toolbox.imagefix.dewarp" || c.ref.startsWith("toolbox.imagefix.dewarp"),
  )
  if (!row) return { state: "unknown", note: "还没问到处理程序这一档能不能用。" }
  if (row.state === "not_implemented") {
    return { state: "not_available", note: "本版本不含此功能" }
  }
  const weight = report?.weights?.find(
    (w) => w.module === "imagefix" && ["uvdoc_best_model.onnx", "uvdoc_best_model.pkl"].includes(w.weight),
  )
  if (weight && !weight.ready) {
    return { state: "fallback", note: "拉直模型未随包提供，本机改用文本行拉直" }
  }
  return { state: "ready", note: row.note ?? "" }
}

/**
 * imagefix 两个可选模型的实际启用状态（来自 /api/status 的 weights 表）。
 * 缺席不是错误：四角回退经典找边、拉直回退文本行；但界面必须如实显示，
 * 不能让用户以为「模型档在跑」。
 */
export function describeImageFixModels(report: ImageFixStatusReport | undefined): string {
  if (!report?.weights?.length) return ""
  const ready = (names: string[]) => {
    const row = report.weights.find((w) => w.module === "imagefix" && names.includes(w.weight))
    return row ? row.ready : null
  }
  const corner = ready(["docquadnet256.ort", "docquadnet256.onnx"])
  const dewarp = ready(["uvdoc_best_model.onnx", "uvdoc_best_model.pkl"])
  const bits: string[] = []
  // 四角模型只服务曲边档的自动预置（detect_curves）；主流程「重新找边」仍是经典档，
  // 文案必须点明作用域，否则用户会以为普通找边也在跑模型。
  if (corner !== null) bits.push(corner ? "四角模型 已启用（曲边档自动预置）"
                                       : "四角模型 未加载 · 曲边档预置走经典找边")
  if (dewarp !== null) bits.push(dewarp ? "拉直模型 已启用" : "拉直模型 未加载 · 回退文本行拉直")
  return bits.join(" · ")
}

/** 一次增强跑完后，AI 强去阴影这一档留下的事实。 */
export type DeshadowRun = {
  applied?: boolean
  reason?: string | null
  model?: string | null
  ms?: number
}

/**
 * 「AI 强去阴影」勾选框旁边的三态：未装 / 已装未触发 / 这一页真的用了。
 *
 * 内核这一档刻意是 `deshadow_ai=auto`：没装权重不报错，只回退常规去阴影。
 * 所以界面必须自己说清"这次到底有没有 AI 参与"，否则用户会以为勾了就生效。
 * 拿不到权重行（状态还没回来）时返回 null —— 宁可不显示，不编一个态。
 */
export function describeDeshadow(
  report: ImageFixStatusReport | undefined,
  run: DeshadowRun | null | undefined,
  enabled: boolean,
): { tone: "muted" | "good" | "warn"; label: string; title: string } | null {
  const row = report?.weights?.find((w) => w.module === "imagefix" && w.weight === "docshadow.onnx")
  if (!row) return null
  if (!row.ready) {
    return {
      tone: "warn",
      label: "未装模型 · 走常规去阴影",
      title: "去「设置 → 本地模型」给 DocShadow 选一份本地 docshadow.onnx（或放到 models/imagefix/）。"
        + "没装时这一档自动回退常规去阴影，不影响导出。",
    }
  }
  if (run?.applied) {
    return {
      tone: "good",
      label: run.ms != null ? `本页已用 AI · ${run.ms}ms` : "本页已用 AI",
      title: `DocShadow 低频增益场已作用于这一页${run.model ? `（${run.model}）` : ""}`,
    }
  }
  return {
    tone: "muted",
    label: enabled ? "已装模型 · 等下一次增强" : "已装模型 · 当前未启用",
    title: "装好了 docshadow.onnx：勾上并增强后，这一档会用 AI 增益场替换常规去阴影。",
  }
}
