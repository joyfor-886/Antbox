/*
 * framing.ts —— 证件照取景的客户端类型与判定。
 *
 * 判定口径由内核给（`preflight` / `compose` 都会带回 reference），这里只做两件事：
 *   1. 把成品里的头高/留白重新对一遍参考带（一键修正后要能看到“已合格”）；
 *   2. 从源图指标算出最小修正目标 —— 贴到参考带最近的一条边，不做“居中重构图”。
 *
 * 这里的 63%–70% / 5%–9% 只是内核没回 reference 时的兜底；正常路径永远用内核那份，
 * 避免前后端各写一套尺子后悄悄漂移。头高下沿贴爱印 480×640 的目标 63.5%，
 * 上沿给公告「约 2/3」留偏差。
 */

export const HEAD_BAND: readonly [number, number] = [0.63, 0.70]
export const TOP_BAND: readonly [number, number] = [0.05, 0.09]

export type FramingIssue = { code: string; text: string }

export type FramingSource = {
  found: true
  head_ratio: number
  top_ratio: number
  center_ratio: number
  head_px: number
  crown_px: number
  chin_px: number
  width: number
  height: number
}

export type FramingResult = {
  head_ratio: number
  top_ratio: number
  center_ratio: number
}

export type FramingBand = {
  head: readonly [number, number]
  top: readonly [number, number]
}

export type FramingReference = {
  head_band: number[]
  top_band: number[]
  basis: string
}

export type FramingJudgement = {
  known: boolean
  passes: boolean | null
  issues: FramingIssue[]
  band?: { head: number[]; top: number[] }
  correct: { head_ratio: number; top_margin: number } | null
  note?: string | null
  text?: string
  source?: FramingSource | { found: false }
}

export type PhotoFraming = {
  mode: "natural" | "target" | "fallback"
  known: boolean
  source: FramingSource | { found: false } | null
  result: FramingResult | null
  judgement: FramingJudgement | null
  requested?: { head_ratio: number | null; top_margin: number | null }
  reference: FramingReference
  text?: string
}

export type PreflightData = {
  framing: FramingJudgement
  head: FramingSource | { found: false }
  blur: {
    passes: boolean
    issues: FramingIssue[]
    values: { long_side: number; sharp: number; noise: number }
    region: string
    used_head: boolean
  }
  reference: FramingReference
  target_size: [number, number] | null
  width: number
  height: number
}

export type CorrectionTarget = { head_ratio: number; top_margin: number }

export type FramingVerdict = {
  known: boolean
  passes: boolean
  issues: FramingIssue[]
  band: FramingBand
  source: FramingSource | null
}

export function foundSource(
  source: FramingSource | { found: false } | null | undefined,
): FramingSource | null {
  return source && source.found === true ? source : null
}

export function bandOf(reference?: FramingReference | null): FramingBand {
  const head = reference?.head_band
  const top = reference?.top_band
  return {
    head: head?.length === 2 ? [head[0], head[1]] : HEAD_BAND,
    top: top?.length === 2 ? [top[0], top[1]] : TOP_BAND,
  }
}

export function percent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(Math.max(value, lo), hi)
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

function judgeRatios(
  headRatio: number,
  topRatio: number,
  band: FramingBand,
): { passes: boolean; issues: FramingIssue[] } {
  const issues: FramingIssue[] = []
  // 界面只显示整数百分比；判定也按显示值比较，避免“63%”落在 63% 下限却报“头偏小”。
  const headShown = Math.round(headRatio * 100)
  const headLoShown = Math.round(band.head[0] * 100)
  const headHiShown = Math.round(band.head[1] * 100)
  const topShown = Math.round(topRatio * 100)
  const topLoShown = Math.round(band.top[0] * 100)
  const topHiShown = Math.round(band.top[1] * 100)
  if (headShown < headLoShown) {
    issues.push({
      code: "head_small",
      text: `头偏小：头高占画面 ${percent(headRatio)}，参考 ${percent(band.head[0])}–${percent(band.head[1])}`,
    })
  } else if (headShown > headHiShown) {
    issues.push({
      code: "head_large",
      text: `头偏大：头高占画面 ${percent(headRatio)}，参考 ${percent(band.head[0])}–${percent(band.head[1])}`,
    })
  }
  if (topShown < topLoShown) {
    issues.push({
      code: "top_tight",
      text: `头顶留白偏少：留白 ${percent(topRatio)}，参考 ${percent(band.top[0])}–${percent(band.top[1])}`,
    })
  } else if (topShown > topHiShown) {
    issues.push({
      code: "top_loose",
      text: `头顶留白偏多：留白 ${percent(topRatio)}，参考 ${percent(band.top[0])}–${percent(band.top[1])}`,
    })
  }
  return { passes: issues.length === 0, issues }
}

/** 成品指标 → 合格判定。成品比例由取景框数学保证，不重新量像素。 */
export function evaluateResult(
  result: FramingResult | null | undefined,
  reference?: FramingReference | null,
): { passes: boolean; issues: FramingIssue[]; band: FramingBand } | null {
  if (!result) return null
  const band = bandOf(reference)
  return { ...judgeRatios(result.head_ratio, result.top_ratio, band), band }
}

/**
 * 当前该显示哪一版判定：有成品看成品，没成品看源图体检。
 * 源图自然出片会保持头高/留白，所以这两版判定是同一个结论。
 */
export function verdictFor(
  framing: PhotoFraming | null | undefined,
  preflight: PreflightData | null | undefined,
): FramingVerdict | null {
  if (framing?.result) {
    const ev = evaluateResult(framing.result, framing.reference)
    if (ev) {
      return { known: framing.known, ...ev, source: foundSource(framing.source) }
    }
  }
  const pf = preflight?.framing
  const source = foundSource(preflight?.head)
  if (pf?.known && source) {
    return {
      known: true,
      passes: pf.passes === true,
      issues: pf.issues,
      band: bandOf(preflight?.reference),
      source,
    }
  }
  return null
}

/** 最小修正目标：头高/留白各自贴到参考带最近的一条边。 */
export function correctionTargetFor(
  source: FramingSource | null | undefined,
  reference?: FramingReference | null,
): CorrectionTarget | null {
  if (!source) return null
  const band = bandOf(reference)
  return {
    head_ratio: round4(clamp(source.head_ratio, band.head[0], band.head[1])),
    top_margin: round4(clamp(source.top_ratio, band.top[0], band.top[1])),
  }
}

/** 体检行的一句话摘要：合格时给数，不合格时给最短的原因。 */
export function framingSummary(preflight: PreflightData | null | undefined): string {
  const source = foundSource(preflight?.head)
  const pf = preflight?.framing
  if (!pf) return "未检查"
  if (!pf.known || !source) return pf.text ?? "没认出头部"
  if (pf.passes) return `合格 · 头高 ${percent(source.head_ratio)} · 留白 ${percent(source.top_ratio)}`
  return pf.issues.map((issue) => issue.text.split("：")[0]).join("、") || "取景偏了"
}
