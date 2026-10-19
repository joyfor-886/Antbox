/*
 * idphoto-specs.ts —— 证件照尺寸目录的类型与读取入口。
 *
 * 数据本体在 idphoto-specs.json（由人工核对权威来源后维护），这里只做：
 *   1) 一个薄类型（IdPhotoSpec）与 re-export，供 UI 直接消费；
 *   2) mm ↔ px 换算助手（以 25.4 mm = 1 inch 为基准）。
 *
 * 约定：JSON 里凡 widthPx/heightPx 有值但 dpi 为 null，表示来源只给了像素
 * 未标 dpi；凡 mm 与 px 同时给出则用于自洽校验（见 isSpecSelfConsistent）。
 * 未核实的条目带 unverified: true，且相关数值字段为 null——不要臆造。
 */
import rawData from "./idphoto-specs.json";

/** 一英寸对应的毫米数，所有 mm↔px 换算的基准常量。 */
export const MM_PER_INCH = 25.4;

/**
 * 单个证件照规格条目。
 * - 尺寸字段均可为 null：来源只给像素则 mm 为 null，只给毫米/未标 dpi 则 dpi 为 null。
 * - bg 为来源允许的底色集合；来源未说明则为 null。
 * - fileLimitKb 为来源声明的文件大小上限（KB）；未声明则 null。
 * - unverified 为 true 表示未能取到权威来源核实，数值字段一律留空。
 */
export interface IdPhotoSpec {
  /** 稳定 slug，用作选择键/去重键。 */
  id: string;
  /** 店员在界面上读到的名称。 */
  label: string;
  /** 自有分类（非竞品分类）。 */
  category: string;
  widthMm: number | null;
  heightMm: number | null;
  widthPx: number | null;
  heightPx: number | null;
  /** 像素数值所假定的 dpi；来源只给像素或未标注时为 null。 */
  dpi: number | null;
  /** 来源声明的最大文件体积（KB）；未声明为 null。 */
  fileLimitKb: number | null;
  /** 自定义规格可选的文件大小下限（KB）；未设置为 null。 */
  fileLimitMinKb?: number | null;
  /** 允许的底色，如 ["白","蓝","红"]；来源未说明为 null。 */
  bg: string[] | null;
  /** 店员需要知道的一句话提示。 */
  note: string;
  /** 实际读取到的权威 URL。 */
  source: string;
  /** 发布机构 / 公告名称。 */
  sourceTitle: string;
  /** 核对日期 YYYY-MM-DD。 */
  checkedAt: string;
  unverified?: boolean;
  /** true = 常用标准寸照预设（店内口径），不是某一条官方公告。 */
  standard?: boolean;
}

/** 全量目录（原样透出 JSON）。 */
export const ID_PHOTO_SPECS: IdPhotoSpec[] = rawData as IdPhotoSpec[];

/** 已核实的条目（不含 unverified）。 */
export const VERIFIED_SPECS: IdPhotoSpec[] = ID_PHOTO_SPECS.filter((s) => !s.unverified);

/** 按 id 取条目。 */
export function getSpecById(id: string): IdPhotoSpec | undefined {
  return ID_PHOTO_SPECS.find((s) => s.id === id);
}

/** 毫米 → 像素（在给定 dpi 下，向下四舍五入到整数像素）。 */
export function mmToPx(mm: number, dpi: number): number {
  return Math.round((mm / MM_PER_INCH) * dpi);
}

/** 像素 → 毫米（在给定 dpi 下）。 */
export function pxToMm(px: number, dpi: number): number {
  return (px * MM_PER_INCH) / dpi;
}

/**
 * 校验一条规格的 mm 与 px 在其 dpi 下是否自洽（允许 ±tolPx 像素误差）。
 * 任一所需字段缺失（null）时返回 null，表示无法判定——而不是判定为“不一致”。
 */
export function isSpecSelfConsistent(
  spec: Pick<IdPhotoSpec, "widthMm" | "heightMm" | "widthPx" | "heightPx" | "dpi">,
  tolPx = 2,
): boolean | null {
  const { widthMm, heightMm, widthPx, heightPx, dpi } = spec;
  if (!dpi || widthMm == null || heightMm == null || widthPx == null || heightPx == null) {
    return null;
  }
  return (
    Math.abs(mmToPx(widthMm, dpi) - widthPx) <= tolPx &&
    Math.abs(mmToPx(heightMm, dpi) - heightPx) <= tolPx
  );
}
