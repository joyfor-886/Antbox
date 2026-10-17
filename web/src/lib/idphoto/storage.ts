/*
 * storage.ts —— 证件照选择器的本机偏好（最近使用 / 收藏 / 自定义尺寸）。
 *
 * 只走 localStorage：这台机器的一切承诺是「本机处理、照片不上传」，
 * 偏好数据也一样不出机器 —— 这里没有任何网络调用。
 *
 * 三条约定：
 *   - 读出来的一律先验形（`sanitize`），坏 JSON 或旧版本残留直接当空，不把 undefined 带进界面。
 *   - 写失败（无痕模式 / 存储被禁）静默降级：功能照常，只是刷新后不记住。
 *   - 存 id 不存整条目录条目：目录改了数值，最近使用与收藏自动跟着新数据走。
 *     自定义条目是店员产生的数据，没法从目录反查，所以整条存。
 */
import { useCallback, useEffect, useState } from "react"

import type { IdPhotoSpec } from "@/data/idphoto-specs"

const RECENT_KEY = "anttoolbox.idphoto.recent"
const FAVORITE_KEY = "anttoolbox.idphoto.favorites"
const CUSTOM_KEY = "anttoolbox.idphoto.customSpecs"

/** 最近使用只留 6 条：再多就变成一屏历史垃圾。 */
export const RECENT_LIMIT = 6

function readRaw(key: string): unknown {
  try {
    const raw = window.localStorage.getItem(key)
    if (raw == null) return null
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function writeRaw(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // 存储不可用：本轮会话内状态仍然有效。
  }
}

function sanitizeIdList(value: unknown, known: (id: string) => boolean): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") continue
    if (!known(item)) continue
    if (!out.includes(item)) out.push(item)
  }
  return out
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

/** 从存储里恢复自定义条目；任何字段对不上就整条丢弃，不修补出一个半截规格。 */
function sanitizeCustomSpec(value: unknown): IdPhotoSpec | null {
  if (typeof value !== "object" || value === null) return null
  const v = value as Record<string, unknown>
  if (typeof v.id !== "string" || !v.id.startsWith("custom-")) return null
  if (typeof v.label !== "string" || v.label.trim() === "") return null
  const bg = Array.isArray(v.bg) ? v.bg.filter((b): b is string => typeof b === "string") : null
  return {
    id: v.id,
    label: v.label,
    category: typeof v.category === "string" ? v.category : "自定义",
    widthMm: numOrNull(v.widthMm),
    heightMm: numOrNull(v.heightMm),
    widthPx: numOrNull(v.widthPx),
    heightPx: numOrNull(v.heightPx),
    dpi: numOrNull(v.dpi),
    fileLimitKb: numOrNull(v.fileLimitKb),
    bg: bg && bg.length > 0 ? bg : null,
    note: typeof v.note === "string" ? v.note : "店里自定的这一档。",
    source: "",
    sourceTitle: "店内自定义",
    checkedAt: typeof v.checkedAt === "string" ? v.checkedAt : "",
  }
}

/** 存进去的就是状态本身（id 列表 / 自定义条目数组），不再包一层信封。 */
function usePersistentState<T>(key: string, revive: (raw: unknown) => T) {
  const [value, setValue] = useState<T>(() => revive(readRaw(key)))
  useEffect(() => {
    writeRaw(key, value)
  }, [key, value])
  return [value, setValue] as const
}

/** 最近使用：新选的一条挪到最前，超出 6 条从尾部挤掉。 */
export function useRecentSpecs(known: (id: string) => boolean) {
  const [ids, setIds] = usePersistentState(RECENT_KEY, (raw) => sanitizeIdList(raw, known))
  const touch = useCallback(
    (id: string) => {
      setIds((prev) => [id, ...prev.filter((x) => x !== id)].slice(0, RECENT_LIMIT))
    },
    [setIds],
  )
  const clear = useCallback(() => setIds([]), [setIds])
  const drop = useCallback(
    (id: string) => setIds((prev) => prev.filter((x) => x !== id)),
    [setIds],
  )
  return { ids, touch, clear, drop }
}

/** 收藏：点星切换，顺序按加入先后。 */
export function useFavoriteSpecs(known: (id: string) => boolean) {
  const [ids, setIds] = usePersistentState(FAVORITE_KEY, (raw) => sanitizeIdList(raw, known))
  const toggle = useCallback(
    (id: string) => {
      setIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
    },
    [setIds],
  )
  return { ids, toggle, has: (id: string) => ids.includes(id) }
}

/** 自定义尺寸：可增可删，删掉时同步从最近/收藏里摘除（在调用方做）。 */
export function useCustomSpecs() {
  const [specs, setSpecs] = usePersistentState<IdPhotoSpec[]>(CUSTOM_KEY, (raw) => {
    if (Array.isArray(raw)) {
      const out: IdPhotoSpec[] = []
      for (const item of raw) {
        const spec = sanitizeCustomSpec(item)
        if (spec) out.push(spec)
      }
      return out
    }
    return []
  })
  const add = useCallback(
    (spec: IdPhotoSpec) => setSpecs((prev) => [spec, ...prev]),
    [setSpecs],
  )
  const remove = useCallback(
    (id: string) => setSpecs((prev) => prev.filter((s) => s.id !== id)),
    [setSpecs],
  )
  return { specs, add, remove }
}
