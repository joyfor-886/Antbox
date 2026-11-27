/*
 * batch-snapshot.ts —— 最近批次的快照类型（workspace 与 recent-batches 共用）。
 *
 * 快照只存 JSON 可序列化数据（元数据 + 句柄 + 设置），不存像素/objectURL。
 */
import type { BeautyPreset } from "@/lib/idphoto/style"
import type { AutoCrop, PhotoAdjust, PhotoBg, PhotoMaster, PrepareData } from "@/lib/idphoto/compose"
import type { DetectReason, EnhanceParams, EnhancePreset, ImageDims, Quad } from "@/lib/imagefix/contract"
import type { LayoutSettings, RectifiedArtifact } from "@/lib/imagefix/use-imagefix-workspace"
import type { SheetSlots } from "@/ui/IdPhotoSheet"

export type IdphotoBatchSnapshot = {
  signature: string
  specId: string
  specLabel: string
  items: { uid: string; filename: string; bytes: number; handleId?: string }[]
  results: {
    uid: string
    handleId: string
    specId: string
    base: AutoCrop
    adjust: PhotoAdjust
    bg: PhotoBg
    beautyPreset: BeautyPreset
    beautyStrength: number
    master: PhotoMaster
    prepare: PrepareData
  }[]
  slots: SheetSlots
  cutMarks: boolean
  customSolid?: string
  customGrad?: { from: string; to: string; dir: "vertical" | "radial" }
}

export type ImageFixBatchSnapshot = {
  signature: string
  settings: LayoutSettings
  /** 恢复批次时沿用当时的增强档位；旧快照没有这个字段，按自动处理。 */
  enhanceMode?: EnhancePreset
  /** 增强参数（0–100）；旧快照没有这个字段，按各档历史默认处理。 */
  enhanceParams?: EnhanceParams
  /** 各档记住的自定义参数（换档来回比较不丢）；旧快照没有就按 enhanceParams/默认兜底。 */
  enhanceParamsByMode?: Partial<Record<EnhancePreset, EnhanceParams>>
  /** 新页默认展平模型；各页实际模型仍保存在 rectified.dewarped 中。 */
  dewarpModelId?: string | null
  pages: {
    uid: string
    filename: string
    bytes: number
    handleId?: string
    imageSize?: ImageDims
    detectedQuad: Quad | null
    quad: Quad | null
    quadEdited: boolean
    confidence?: number
    confidenceThreshold?: number
    flags: string[]
    reason?: DetectReason
    needsReview: boolean
    rectified?: RectifiedArtifact | null
    /** 空白三态与方向/翻正计数随快照保留；旧快照没有就按未检查处理。 */
    blank?: { blank: boolean; category?: "blank" | "suspect" | "content"; confidence: number; coverage: number } | null
    flipped?: boolean
    orientation?: { suggestion: 0 | 180 | null; confidence: number; engine: string } | null
  }[]
}
