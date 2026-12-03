/**
 * 三层送印协议（PRINT-CENTER-PLAN §2.1）。
 *
 * 取代职责过载的单一 `PrintTaskItem`：把「资源引用」「单件（成品）」「作业（一版纸）」
 * 拆开，避免槽位数与打印份数、成品尺寸与纸张尺寸、blob/dataURL/句柄互相冒充。
 *
 * Phase 0 只落地类型与 300dpi 合同常量；队列（`PrintQueueProvider`）在 Phase 1 接。
 */
import type { Paper } from "@/lib/imagefix/contract"
import type { SheetItem } from "@/lib/imagefix/sheet-layout"

/** 应用层唯一的栅格化分辨率：打印文档与内核 PDF 都用它把像素换成毫米。 */
export const PRINT_DPI = 300

/** ImageFix 当前工作区的固定同步键；打印队列按它幂等覆盖。 */
export const IMAGEFIX_GROUP_ID = "imagefix:active"

/** 资源引用判别联合：严禁把 blob: / data: / sha256: 混成一个无类型 string。 */
export type PrintAssetRef =
  | { kind: "staged"; handleId: string; previewUrl?: string }
  | { kind: "pdf_page"; pdfHandleId: string; pageIndex: number; previewHandleId?: string }
  /** 仅短生命本地预览/过渡；登记后必须 revoke。 */
  | { kind: "blob"; blobId: string; objectUrl: string }

export type PrintItemSource =
  | "idphoto"
  | "imagefix"
  | "batch"
  | "pdf"
  | "office"
  | "screenshot"
  | "local"

export type PrintItem = {
  id: string
  /** 仅内存展示；禁止含姓名等 PII 落盘。 */
  title: string
  asset: PrintAssetRef
  pixelSize?: { width: number; height: number }
  /** 仅 mode="impose" 使用：单个成品在纸上的物理目标尺寸（如 25×35mm）。 */
  physicalSizeMm?: { width: number; height: number }
  /** 仅 mode="impose" 使用：同图在「一版」内重复铺设的槽位数；与 job.copies 分开。 */
  slots?: number
  rotation: 0 | 90 | 180 | 270
  source: PrintItemSource
  /** 供 900s 句柄过期或原图重算时回调上游重建。 */
  sourceRef?: { module: "imagefix" | "idphoto" | "batch"; uid: string; revision: number }
  /** 已确认/已接受的上游 revision；needs_review 只有显式 refreshGroup 才能清掉。 */
  ackRevision?: number
  /** 入队时按目标纸张计算的最低有效 DPI；< 200 时界面明确提示。 */
  effectiveDpi?: number
  needsReview?: boolean
  status: "queued" | "preparing" | "ready" | "needs_review" | "failed" | "printed"
  error?: string
}

export type PrintJobMode = "page" | "impose" | "passThrough" | "free"

export type PrintJob = {
  id: string
  /** 分组同步键（例如 "imagefix:active"），支持上游更新时幂等覆盖旧作业。 */
  groupId?: string
  items: PrintItem[]
  /** 显式模式，绝不由 physicalSizeMm 反推。 */
  mode: PrintJobMode
  paper: { id: Paper; widthMm: number; heightMm: number; label: string }
  landscape: boolean
  marginMm: number
  gapMm: number
  fit: "contain" | "stretch"
  scale: number
  /** 整个作业打印多少份（页/版级份数）。 */
  copies: number
  /**
   * 上游工作区总页数（含空白/失败/未校正等不能进队列的页）。
   * 队列只持有可打印成品，`items.length` 不能代表“本批共几页”。
   */
  sourceTotal?: number
  /** true = 批套打整版或 4×6 排版纸已完稿：打印中心禁止再加边距、禁止 fit/scale。 */
  preImposed?: boolean
  /** 仅 mode="free" 使用，保留现有自由排版元素模型。 */
  freeLayouts?: Record<string, SheetItem[]>
  createdAt: number
}
