/*
 * constraints.ts —— 把 idphoto-specs 的字段读成「约束」，不伪造一个精确尺寸。
 *
 * 为什么要这一层：目录里 12 条有权威来源的条目，来源公布的几乎都不是「一版到底多大」，
 * 而是**限值**。三种形状混在同一套字段里：
 *   1) 像素下限 —— 国考 / 社工：`widthPx:295, heightPx:413` 配 note「为最低值非固定像素」。
 *   2) 像素上限 + 文件大小 —— 教资：像素字段是 null，限值只在 note 里（「宽≤400、高≤600px」）
 *      加上 `fileLimitKb:200`。
 *   3) 固定像素 + 文件大小 + 底色 —— 法考：413×626、≤100KB、红/蓝/白底。
 * 所以本层做三件事：
 *   a) 用 note 里的**限定语**（下限 / 最低值 / 上限）判定这一对像素到底是 ≥、≤ 还是没说明；
 *   b) 像素字段为空时，从 note 里读出上限对（仅对已核实条目做，见下）；
 *   c) 把「能不能交给出图那一步、缺什么要跟店员确认」算成一个计划，把歧义留在界面上说清，
 *      而不是替客人挑一个数。
 *
 * 两条刻意的保守：
 *   - dpi 为 null 时**不显示**、也**不反推毫米**：那个 null 是「来源没写」的陈述，不是漏字段。
 *   - `unverified` 条目只读结构化字段（全为 null），绝不从它的 note 里提数：那些文字是
 *     审计过程记录（「广东常用 413×531px」），不是我们敢代客人主张的标准。原话仍可展开看。
 */
import { isSpecSelfConsistent, mmToPx, type IdPhotoSpec } from "@/data/idphoto-specs"

/** 一对像素是什么性质：固定值 / 最低 / 最高 / 来源没说明。 */
export type PxLimit = "exact" | "min" | "max" | "unstated"

/** 条目来历：官方来源核实过 / 没核实到 / 店员自己填的 / 常用标准寸照预设。 */
export type SpecOrigin = "verified" | "unverified" | "custom" | "standard"

export type PxSize = {
  width: number
  height: number
  limit: PxLimit
  /** true = 像素字段为空，数值是从公告原文的限值语句里读出来的。 */
  fromNote: boolean
}

export type MmSize = { width: number; height: number }

export type SpecConstraint = {
  px: PxSize | null
  mm: MmSize | null
  /** 来源标注的每英寸点数；没标就一直是 null，不参与显示也不参与臆造。 */
  dpi: number | null
  kbMin: number | null
  kbMax: number | null
  bg: string[] | null
  /** 公告同时给了毫米与像素，但两档长宽比互相对不上（普通话那条就是）。 */
  mmPxConflict: boolean
}

export type OutputPlan = {
  /** 出图要用的像素目标；null = 已知信息定不出一个数，得让店员补。 */
  targetPx: { width: number; height: number } | null
  dpi: number
  /** 这个点数是公告写明的 / 换算必须要的 / 店里默认的，界面按此说明出处。 */
  dpiBasis: "stated" | "needed" | "default"
  /** 底色候选（给人看的话），以及是否已经唯一确定。 */
  bgChoice: string | null
  bgLocked: boolean
  /** 报名系统给的文件大小区间；两头都可能为空。打印版永远不经过这里。 */
  minFileKb: number | null
  maxFileKb: number | null
  /** 一句话说清这个尺寸是怎么来的。 */
  basis: string
  /** 需要店员拍板的点，逐条人话。 */
  checks: string[]
  /** 交给内核的底色参数名（内部标识，界面不显示）。 */
  colorToken: string | null
}

/** 内核接受的每英寸点数区间是 72–1200，店里印证件照惯用 300。 */
export const FALLBACK_DPI = 300
export const DPI_MIN = 72
export const DPI_MAX = 1200

// ── note 里的限定语 ────────────────────────────────────────────────────────
// 只认这几个决定性词：窗口里同时出现两类词就退回「来源没说明」，不猜。
const MIN_WORDS = ["下限", "最低值", "至少"]
const MAX_WORDS = ["上限", "非定值", "不超过"]

function matchWords(window: string, words: string[]): boolean {
  return words.some((w) => window.includes(w))
}

/**
 * 在 note 里定位这一对像素，取它周围的短窗口，判断是下限、上限还是没说明。
 * 窗口窄（数字前 6 字、后 24 字）是必要的：社工那条紧邻的上文有「源未给上限」，
 * 窗口放宽就会把「大于295×413（为下限值非固定像素）」误判成上下限都有。
 */
function limitOfPxInNote(note: string, width: number, height: number): PxLimit {
  const wText = String(width)
  const hText = String(height)
  const wi = note.indexOf(wText)
  const hi = note.lastIndexOf(hText)
  if (wi < 0 || hi < 0 || hi < wi) return "unstated"
  const window = note.slice(Math.max(0, wi - 6), hi + hText.length + 24)
  const isMin = matchWords(window, MIN_WORDS)
  const isMax = matchWords(window, MAX_WORDS)
  if (isMin && !isMax) return "min"
  if (isMax && !isMin) return "max"
  return "unstated"
}

/**
 * 像素字段为空时，从公告原文读「宽≤400、高≤600px」这类**限值对**。
 *
 * 只认带「宽…高…」框架、并且明确写了限值的说法，两个条件是吃紧的：
 * 驾驶证那条的 note 里有「按300dpi约260×378px」——那是审计者自己换算的近似值，
 * 数据里刻意把像素字段留空。若这里放宽成「任何 数字×数字 px」，界面就会把换算值
 * 当成公告值报出去（首版截图正是这样翻车的），所以：
 *   - 必须有 宽 / 高 两个引导词；
 *   - 必须出现 ≤ < 不低于 不超过 上限 下限 之类的限值符号；
 *   - 命中片段里出现 约 / 大约 / 换算 一律不收。
 */
const LIMIT_SIGNS = ["≤", "<", "≥", ">", "不低于", "不超过", "不小于", "上限", "下限"]

function pxPairFromNote(note: string): { width: number; height: number } | null {
  const m = /宽\s*(\S{0,4}?)\s*(\d{2,4})[\s\S]{0,8}?高\s*(\S{0,4}?)\s*(\d{2,4})\s*(?:px|像素)/i.exec(note)
  if (!m) return null
  const hit = `${m[0]}`
  if (/约|大约|换算|折算/.test(hit)) return null
  if (!LIMIT_SIGNS.some((sign) => hit.includes(sign))) return null
  return { width: Number(m[2]), height: Number(m[4]) }
}

/** 文件大小：字段只给上限，区间（20K–40K）与下限（大于30KB）只在 note 里。 */
function kbRangeFromNote(note: string): { min: number | null; max: number | null } {
  let min: number | null = null
  let max: number | null = null
  const range = /(\d{1,5})\s*[Kk](?:[Bb])?\s*(?:[–—~\-]|至|到)\s*(\d{1,5})\s*[Kk](?:[Bb])?/.exec(note)
  if (range) {
    min = Number(range[1])
    max = Number(range[2])
  }
  const floor = /(?:大于|超过|不少于|不低于)\s*(\d{1,5})\s*[Kk]/.exec(note)
  if (floor) min = min ?? Number(floor[1])
  const inM = /(\d{1,3})\s*[Mm](?:[Bb])?\s*(?:以内|以下)/.exec(note)
  if (inM) max = max ?? Number(inM[1]) * 1024
  return { min, max }
}

/** 两档长宽比差 2% 以上就算「对不上」：经济师 25×35mm 与 295×413px 完全一致，普通话差 4.2%。 */
function aspectMismatch(mm: MmSize, px: PxSize): boolean {
  const mmRatio = mm.width / mm.height
  const pxRatio = px.width / px.height
  return Math.abs(mmRatio - pxRatio) / mmRatio > 0.02
}

/**
 * 只有目录里**已核实**的条目允许从 note 提数：
 *   - 未核实条目的 note 是审计过程记录（「广东常用 413×531px」），不是我们敢代客人主张的标准；
 *   - 自定义条目的数值本来就在结构化字段里，note 只是回显，再读一遍反而可能读错。
 */
function mayReadNote(origin: SpecOrigin): boolean {
  return origin === "verified"
}

export function resolveOrigin(spec: IdPhotoSpec): SpecOrigin {
  if (spec.id.startsWith("custom-")) return "custom"
  if (spec.standard) return "standard"
  return spec.unverified ? "unverified" : "verified"
}

export function constraintOf(spec: IdPhotoSpec, origin: SpecOrigin = resolveOrigin(spec)): SpecConstraint {
  const note = spec.note ?? ""
  let px: PxSize | null = null
  if (spec.widthPx != null && spec.heightPx != null) {
    px = {
      width: spec.widthPx,
      height: spec.heightPx,
      // 自定义与标准寸照都是明确的数值，不存在「公告没说这是定值还是下限」的问题。
      limit: origin === "custom" || origin === "standard" ? "exact" : limitOfPxInNote(note, spec.widthPx, spec.heightPx),
      fromNote: false,
    }
  } else if (mayReadNote(origin)) {
    const fromNote = pxPairFromNote(note)
    if (fromNote) {
      px = { ...fromNote, limit: limitOfPxInNote(note, fromNote.width, fromNote.height), fromNote: true }
    }
  }

  const mm = spec.widthMm != null && spec.heightMm != null ? { width: spec.widthMm, height: spec.heightMm } : null
  const kb = mayReadNote(origin) ? kbRangeFromNote(note) : { min: null, max: null }
  const kbMax = spec.fileLimitKb ?? kb.max
  const kbMin = spec.fileLimitMinKb ?? (kb.min != null && (kbMax == null || kb.min < kbMax) ? kb.min : null)

  return {
    px,
    mm,
    dpi: spec.dpi,
    kbMin,
    kbMax,
    bg: spec.bg,
    mmPxConflict: !!(mm && px && spec.dpi == null && aspectMismatch(mm, px)),
  }
}

/** 底色 chips：红/蓝/白底。空数组与 null 都是「来源没说」。 */
export function formatBg(bg: string[] | null): string | null {
  if (!bg || bg.length === 0) return null
  return `${bg.join("/")}底`
}

/** 尺寸主句：这是卡片上最大的那一行，必须是约束形状而不是「宽×高」。 */
export function sizeHeadline(c: SpecConstraint): string {
  if (c.px) {
    const mark = c.px.limit === "min" ? "≥" : c.px.limit === "max" ? "≤" : ""
    return `${mark}${c.px.width}×${c.px.height} px`
  }
  if (c.mm) return `${c.mm.width}×${c.mm.height} mm`
  return "公告没给尺寸"
}

/** 约束拆成若干短 chip，卡片按 chip 排；顺序＝像素 → 毫米 → 点数 → 文件 → 底色。 */
export function constraintChips(c: SpecConstraint): string[] {
  const chips: string[] = []
  if (c.px) {
    const mark = c.px.limit === "min" ? "≥" : c.px.limit === "max" ? "≤" : ""
    chips.push(`${mark}${c.px.width}×${c.px.height} px`)
  }
  if (c.mm) chips.push(`${c.mm.width}×${c.mm.height} mm`)
  if (c.dpi != null) chips.push(`${c.dpi} dpi`)
  if (c.kbMin != null && c.kbMax != null) chips.push(`文件 ${c.kbMin}–${c.kbMax}KB`)
  else if (c.kbMax != null) chips.push(`文件≤${c.kbMax}KB`)
  else if (c.kbMin != null) chips.push(`文件≥${c.kbMin}KB`)
  const bg = formatBg(c.bg)
  if (bg) chips.push(bg)
  return chips
}

/** 这条除了名字以外，到底有没有可传达的数？没有就走「只有一句话口径」的空态。 */
export function hasKnownSize(c: SpecConstraint): boolean {
  return !!(c.px || c.mm)
}

/** 底色 → 内核接受的参数名。内部标识，界面不出现。 */
const BG_TOKEN: Record<string, string> = {
  白: "white",
  红: "red",
  深红: "darkred",
  蓝: "blue",
  深蓝: "darkblue",
  淡蓝: "blue",
  浅蓝: "blue",
  灰: "gray",
  浅灰: "gray",
}

function colorTokenFor(bg: string[] | null): string | null {
  if (!bg || bg.length !== 1) return null
  return BG_TOKEN[bg[0]] ?? null
}

/**
 * 选定规格后交给出图那一步的东西。核心原则：**已知什么就传什么，缺的就摆在界面上问**，
 * 不替客人把一个下限值偷偷当成固定值用。
 */
export function planForOutput(
  spec: IdPhotoSpec,
  c: SpecConstraint = constraintOf(spec),
  origin: SpecOrigin = resolveOrigin(spec),
): OutputPlan {
  const checks: string[] = []
  // 自定义与标准寸照没有「公告」可引用，措辞换成「这一档」。
  const src = origin === "custom" || origin === "standard" ? "这一档" : "公告"
  const bgChoice = formatBg(c.bg)
  const bgLocked = !!c.bg && c.bg.length === 1
  if (origin !== "standard") {
    if (c.bg && c.bg.length > 1) {
      checks.push(`底色可以是用${c.bg.join("、")}的任意一种，这一单用哪种得跟客人定。`)
    } else if (!c.bg) {
      checks.push(`${src}没规定底色，本单底色按客人要求定。`)
    }
  }

  let targetPx: OutputPlan["targetPx"] = null
  let dpi = c.dpi ?? FALLBACK_DPI
  let dpiBasis: OutputPlan["dpiBasis"] = c.dpi != null ? "stated" : "default"
  let basis = ""

  if (c.px && c.px.limit === "max") {
    // 只有天花板：不能替客人选一个数，交出去就是臆造。
    targetPx = null
    basis = `${src}只说不能超过 ${c.px.width}×${c.px.height} 像素，没给目标尺寸。`
    checks.push(`请先用自定义尺寸定一个不超过 ${c.px.width}×${c.px.height} 像素的目标，再出图。`)
  } else if (c.px) {
    targetPx = { width: c.px.width, height: c.px.height }
    if (c.px.limit === "min") {
      basis = `按不低于 ${c.px.width}×${c.px.height} 像素出图（这是${src}的下限，不是定值）。`
      checks.push(`${src}只给了像素下限、没给上限：出图按这个下限交，报名系统若要更大的数以它的提示为准。`)
    } else {
      basis = origin === "custom" ? `按这一档自定的 ${c.px.width}×${c.px.height} 像素出图。` : `按 ${c.px.width}×${c.px.height} 像素出图。`
      if (c.px.limit === "unstated") {
        checks.push(`${src}写了 ${c.px.width}×${c.px.height}，但没注明这是定值还是最低值；这一单按定值交。`)
      }
      if (c.px.fromNote) checks.push(`这对像素是从${src}原文的限值语句里读出来的，${src}字段本身没单列像素。`)
    }
    if (c.dpi == null) {
      checks.push(
        origin === "custom"
          ? `这一档没填每英寸点数，毫米栏就不写；打印要按毫米裁的话请另建一档毫米尺寸。`
          : `${src}没标每英寸点数，打印按 ${FALLBACK_DPI} 走；若报名系统另有规定请用自定义尺寸改。`,
      )
    }
  } else if (c.mm) {
    if (c.dpi != null) {
      targetPx = { width: mmToPx(c.mm.width, c.dpi), height: mmToPx(c.mm.height, c.dpi) }
      basis = `${c.mm.width}×${c.mm.height} 毫米按${src}标明的 ${c.dpi} 点数换算成 ${targetPx.width}×${targetPx.height} 像素。`
      checks.push(`${src}只给了毫米与点数、没直接给像素，上面的像素是换算结果。`)
    } else {
      targetPx = null
      basis = `${c.mm.width}×${c.mm.height} 毫米；${src}没给点数，所以没换算像素。`
      checks.push(`换算要一个每英寸点数，${src}没写；请在自定义尺寸里补 ${FALLBACK_DPI} 或其他点数的目标尺寸。`)
    }
  } else {
    basis = `${src}没公布可用尺寸，这一单只能按回执/现场要求走。`
    checks.push("没有可传递的尺寸：先按客人要的那张纸/回执上的数进自定义尺寸。")
  }

  if (c.mmPxConflict && c.mm && c.px) {
    checks.push(
      `${src}同时给的 ${c.mm.width}×${c.mm.height} 毫米与 ${c.px.width}×${c.px.height} 像素比例不一致（两者不是同一张纸），出图按像素档、裁切打印按毫米档。`,
    )
  }
  if (c.kbMax != null) checks.push(`成品文件不得超过 ${c.kbMax}KB，导出后超了要压一次再交。`)
  if (c.kbMin != null) checks.push(`成品文件也不能小于 ${c.kbMin}KB，太小的压缩率会被报名系统退回。`)

  if (origin !== "custom") {
    const selfCheck = isSpecSelfConsistent(spec)
    if (selfCheck === false) checks.push(`${src}里的毫米与像素在它自标的点数下也对不上，交出去前先跟受理点确认按哪一档。`)
  }

  if (targetPx && c.kbMax != null) {
    // 只在真有目标尺寸时把点数口径写进 basis，避免空计划里出现无意义的点数。
    dpiBasis = dpiBasis === "stated" ? "stated" : "needed"
  }

  return {
    targetPx,
    dpi,
    dpiBasis,
    bgChoice,
    bgLocked,
    minFileKb: c.kbMin,
    maxFileKb: c.kbMax,
    basis,
    checks,
    colorToken: colorTokenFor(c.bg),
  }
}

/** 来源标签：卡片展开后给店员看的出处，只出现在已核实/自定义条目上。 */
export function originBadgeText(origin: SpecOrigin): string {
  if (origin === "standard") return "标准寸照"
  if (origin === "verified") return "官方来源已核实"
  if (origin === "custom") return "店内自定义"
  return "店内常见值，未在官方来源核到"
}
