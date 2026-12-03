/**
 * 最近批次持久化白名单。
 *
 * localStorage 只能留「这批有几页、什么纸、什么时候」这类元数据；
 * 文件名、句柄、rectified 里的所有产物引用都必须剥离。内存态仍可保留完整快照，
 * 刷新后读到的记录只能显示「仅元数据，不可恢复」，不能拿已经物理删除的句柄装可恢复。
 */
import type { ImageFixBatchSnapshot, IdphotoBatchSnapshot } from "@/lib/batch-snapshot"

const DROP_KEYS = new Set([
  "handleId",
  "rectified",
  "masterUrl",
  "previewUrl",
  "beforeUrl",
  "eraseBaseHandle",
  "resultHandleId",
])

function looksLikeHandle(value: string): boolean {
  return value.startsWith("sha256:") || value.startsWith("blob:") || value.startsWith("data:")
}

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub)
  if (value === null || typeof value !== "object") {
    if (typeof value === "string" && looksLikeHandle(value)) return undefined
    return value
  }

  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (DROP_KEYS.has(key) || key === "filename") continue
    const clean = scrub(child)
    if (clean !== undefined) out[key] = clean
  }
  return out
}

export function sanitizeBatchForStorage(
  module: "idphoto" | "imagefix",
  payload: IdphotoBatchSnapshot | ImageFixBatchSnapshot,
): IdphotoBatchSnapshot | ImageFixBatchSnapshot {
  if (module === "imagefix") {
    const source = payload as ImageFixBatchSnapshot
    const pages = Array.isArray(source.pages) ? source.pages : []
    return {
      ...(scrub({ ...source, pages: [] }) as Omit<ImageFixBatchSnapshot, "pages">),
      settings: { ...source.settings, filename: "" },
      pages: pages.map((page, index) => ({
        ...(scrub(page) as Omit<ImageFixBatchSnapshot["pages"][number], "filename" | "handleId" | "rectified">),
        // 占位名只表达页序，不含客户/学生姓名。
        filename: `第 ${index + 1} 页`,
        handleId: undefined,
        rectified: null,
      })),
    }
  }

  const source = payload as IdphotoBatchSnapshot
  const items = Array.isArray(source.items) ? source.items : []
  return {
    ...(scrub({ ...source, items: [], results: [] }) as Omit<IdphotoBatchSnapshot, "items" | "results">),
    items: items.map((item, index) => ({
      uid: item.uid,
      filename: `第 ${index + 1} 张`,
      bytes: item.bytes,
      handleId: undefined,
    })),
    // results 里同时挂 prepare.image.id / masterUrl 等产物引用，整段不落盘。
    results: [],
  }
}

export function metadataTitle(module: "idphoto" | "imagefix", payload: IdphotoBatchSnapshot | ImageFixBatchSnapshot): string {
  if (module === "idphoto") {
    const p = payload as IdphotoBatchSnapshot
    return `证件照 · ${p.specLabel || "原规格"} · ${p.items.length} 张`
  }
  const p = payload as ImageFixBatchSnapshot
  return `图片矫正 · ${p.pages.length} 页`
}

/** 回写 localStorage 前的完整记录清洗；`metadataOnly` 让 UI 不再显示可恢复按钮。 */
export function sanitizePersistedPayload(
  module: "idphoto" | "imagefix",
  payload: IdphotoBatchSnapshot | ImageFixBatchSnapshot,
): ImageFixBatchSnapshot | IdphotoBatchSnapshot {
  return sanitizeBatchForStorage(module, payload)
}
