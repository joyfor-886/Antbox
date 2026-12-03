/*
 * recent-batches.ts —— 侧栏「最近批次」：会话快照的落库、记录与恢复。
 *
 * 约定（用户已拍板）：
 *   - 会话内状态保持靠 App 级 workspace（use-idphoto-workspace / use-imagefix-workspace）；
 *     这里只做「显式可找回」的批次记录（清空找回、换规格找回、跨模块长会话降级）。
 *   - localStorage 只存元数据白名单：文件名、句柄、rectified 一律不落盘；
 *     内存态保留完整快照，刷新后只能显示「仅元数据，不可恢复」。
 *   - 句柄 900s TTL 过期后恢复降级：行保留元数据，提示重新导入。
 *   - 刷新后不自动恢复（需求边界），但记录本身在 localStorage 里留存。
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react"
import { useLocation, useNavigate } from "react-router-dom"

import { useImageFixWorkspaceContext } from "@/lib/imagefix/workspace-context"
import { useIdphotoWorkspaceContext } from "@/lib/idphoto/idphoto-workspace-context"
import type { ImageFixBatchSnapshot, IdphotoBatchSnapshot } from "@/lib/batch-snapshot"
import { metadataTitle, sanitizePersistedPayload } from "@/lib/recent-batch-sanitize"

export type { ImageFixBatchSnapshot, IdphotoBatchSnapshot }

export type RecentBatch = {
  id: string
  module: "idphoto" | "imagefix"
  title: string
  itemCount: number
  startedAt: number
  recordedAt: number
  signature: string
  payload: IdphotoBatchSnapshot | ImageFixBatchSnapshot
  /** 从 localStorage 读出的清洗记录：没有句柄/文件名，只能看元数据。 */
  metadataOnly?: boolean
}

const KEY = "ant:toolbox:recent-batches:v1"
const LIMIT = 10
const QUOTA_NOTE = "本机存储已满：新批次只在本次打开期间有效，关掉就会丢"


// ── 存储（坏 JSON / 字段对不上整条丢弃，沿用 storage.ts 风格）────────────────
function sanitizeRecord(value: unknown): RecentBatch | null {
  if (typeof value !== "object" || value === null) return null
  const v = value as Record<string, unknown>
  if (typeof v.id !== "string" || typeof v.module !== "string") return null
  // 旧记录把图片矫正记为 docscan；读取时迁移，不丢历史。
  const moduleRaw = v.module === "docscan" ? "imagefix" : v.module
  if (moduleRaw !== "idphoto" && moduleRaw !== "imagefix") return null
  if (typeof v.signature !== "string") return null
  const startedAt = typeof v.startedAt === "number" ? v.startedAt : 0
  const recordedAt = typeof v.recordedAt === "number" ? v.recordedAt : 0
  const payload = typeof v.payload === "object" && v.payload !== null ? v.payload : null
  if (!payload) return null
  const clean = sanitizePersistedPayload(moduleRaw, payload as IdphotoBatchSnapshot | ImageFixBatchSnapshot)
  return {
    id: v.id,
    module: moduleRaw,
    title: metadataTitle(moduleRaw, clean),
    itemCount: itemCountOf(clean),
    startedAt,
    recordedAt,
    signature: v.signature,
    payload: clean,
    metadataOnly: true,
  }
}

function persisted(record: RecentBatch): RecentBatch {
  const payload = sanitizePersistedPayload(record.module, record.payload)
  return {
    ...record,
    title: metadataTitle(record.module, payload),
    itemCount: itemCountOf(payload),
    payload,
    metadataOnly: true,
  }
}

/** 只暴露给测试和存储层：真正写进 localStorage 的字符串必须经过白名单清洗。 */
export function serializeRecentBatchesForStorage(list: RecentBatch[]): string {
  return JSON.stringify(list.map(persisted))
}

function load(): RecentBatch[] {
  try {
    const raw = window.localStorage.getItem(KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: RecentBatch[] = []
    for (const item of parsed) {
      const rec = sanitizeRecord(item)
      if (rec) out.push(rec)
    }
    const limited = out.slice(0, LIMIT)
    // 历史/外部写入可能超限：读取时自愈回写，保证存储上限也是 10 条。
    if (out.length > LIMIT) save(limited)
    return limited
  } catch {
    return []
  }
}

function save(list: RecentBatch[]): string | null {
  try {
    window.localStorage.setItem(KEY, serializeRecentBatchesForStorage(list))
    return null
  } catch {
    // 存储不可用：本轮会话内记录仍有效，但必须让用户看见「这次没存上」。
    return QUOTA_NOTE
  }
}

// ── 极简外部 store（BatchRecorder 写，侧栏订阅）─────────────────────────────
// 快照形状 { records, storageNote }：storageNote 让「配额写失败」能驱动重渲染
// （只靠 records 同一引用的话 React 会 bail out，失败提示永远不出现）。
type RecentState = { records: RecentBatch[]; storageNote: string | null }
let state: RecentState = { records: load(), storageNote: null }
const listeners = new Set<() => void>()

function emit(): void {
  state = { records: state.records, storageNote: save(state.records) }
  listeners.forEach((l) => l())
}

export function subscribeRecentBatches(cb: () => void): () => void {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

export function getRecentBatches(): RecentBatch[] {
  return state.records
}

function getRecentState(): RecentState {
  return state
}

/** 删除一条最近批次记录（只删记录，不动当前工作区）。越界/重复删是幂等的。 */
export function removeRecentBatch(id: string): void {
  const next = state.records.filter((r) => r.id !== id)
  if (next.length === state.records.length) return
  state = { ...state, records: next }
  emit()
}

/** 全局清场：连最近一批一起清，避免「清了文件却还留着一批可恢复元数据」。 */
export function clearRecentBatches(): void {
  state = { records: [], storageNote: null }
  emit()
}

/** 两类快照的首项 uid（结构不同，这里做一次类型收窄）。 */
function firstUidOf(payload: IdphotoBatchSnapshot | ImageFixBatchSnapshot): string | null {
  if ("items" in payload) return payload.items[0]?.uid ?? null
  return payload.pages[0]?.uid ?? null
}

function itemCountOf(payload: IdphotoBatchSnapshot | ImageFixBatchSnapshot): number {
  return "items" in payload ? payload.items.length : payload.pages.length
}

/** 同模块且首项 uid 相同视为同一批：保留原 id/startedAt，顶置替换。 */
function upsertRecord(batch: RecentBatch): void {
  const firstUid = firstUidOf(batch.payload)
  const same = firstUid != null
    ? state.records.find((r) => r.module === batch.module && firstUidOf(r.payload) === firstUid)
    : undefined
  const records = same
    ? state.records.map((r) => (r === same
      ? { ...batch, id: same.id, startedAt: same.startedAt }
      : r))
    : [batch, ...state.records]
  state = { ...state, records: records.slice(0, LIMIT) }
  emit()
}

function newId(): string {
  return `b${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

/**
 * 显式记录一次批次（清空/换批前调用，先记后清才能找回旧批）。
 * 路由切走的自动记录由 BatchRecorder 负责，同样走这里。
 */
export function recordBatchNow(
  module: RecentBatch["module"],
  payload: IdphotoBatchSnapshot | ImageFixBatchSnapshot,
): void {
  const itemCount = itemCountOf(payload)
  if (itemCount === 0) return
  const now = Date.now()
  const title = "items" in payload
    ? `证件照 · ${payload.specLabel} · ${itemCount} 张`
    : `图片矫正 · ${itemCount} 页`
  upsertRecord({
    id: newId(),
    module,
    title,
    itemCount,
    startedAt: now,
    recordedAt: now,
    signature: payload.signature,
    payload,
  })
}

/** 路由切走时把有内容的工作会话落成最近批次。挂在 WorkspaceProviders 内。 */
export function BatchRecorder() {
  const idphoto = useIdphotoWorkspaceContext()
  const imagefix = useImageFixWorkspaceContext()
  const location = useLocation()
  const prevPathRef = useRef(location.pathname)
  const lastSigRef = useRef<{ idphoto?: string; imagefix?: string }>({})

  useEffect(() => {
    const prev = prevPathRef.current
    prevPathRef.current = location.pathname
    if (location.pathname === prev) return

    if (prev === "/toolbox/idphoto") {
      if (idphoto.wb.items.length === 0) return
      const snap = idphoto.buildSnapshot()
      if (lastSigRef.current.idphoto === snap.signature) return
      lastSigRef.current.idphoto = snap.signature
      recordBatchNow("idphoto", snap)
    } else if (prev === "/toolbox/imagefix" || prev === "/toolbox/print") {
      if (imagefix.pages.length === 0) return
      const snap = imagefix.buildSnapshot()
      if (lastSigRef.current.imagefix === snap.signature) return
      lastSigRef.current.imagefix = snap.signature
      recordBatchNow("imagefix", snap)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname])

  return null
}

function relativeTime(ts: number): string {
  const diff = Date.now() - ts
  if (diff < 60_000) return "刚刚"
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return new Date(ts).toLocaleString("zh-Hans-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
}

/** 侧栏「最近批次」数据 + 恢复动作。 */
export function useRecentBatches() {
  const stateNow = useSyncExternalStore(subscribeRecentBatches, getRecentState)
  const navigate = useNavigate()
  const idphoto = useIdphotoWorkspaceContext()
  const imagefix = useImageFixWorkspaceContext()

  const restore = useCallback((record: RecentBatch) => {
    // 刷新后读到的是清洗记录：没有句柄/文件名，不能假装还能恢复。
    if (record.metadataOnly) return
    // REVIEW-2026-12-03 P0-2：restoreBatch 是「就地替换」当前工作区，不是打开另一批。
    // 覆写前先把当前非空工作区落成最近批次（recordBatchNow 按首项 uid 幂等去重），
    // 否则店员点一下旧批就丢掉刚拖的四角/增强/擦除结果。
    if (record.module === "idphoto") {
      if (idphoto.wb.items.length > 0) recordBatchNow("idphoto", idphoto.buildSnapshot())
      navigate("/toolbox/idphoto")
      void idphoto.restoreBatch(record.payload as IdphotoBatchSnapshot)
    } else {
      if (imagefix.pages.length > 0) recordBatchNow("imagefix", imagefix.buildSnapshot())
      navigate("/toolbox/imagefix")
      void imagefix.restoreBatch(record.payload as ImageFixBatchSnapshot)
    }
  }, [navigate, idphoto, imagefix])

  const remove = useCallback((record: RecentBatch) => {
    removeRecentBatch(record.id)
  }, [])

  return {
    records: stateNow.records.slice(0, 6),
    storageNote: stateNow.storageNote,
    relativeTime,
    restore,
    remove,
  }
}
