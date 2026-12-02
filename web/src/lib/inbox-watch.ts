import { unzip } from "fflate"

export type InboxKind = "image" | "pdf" | "zip" | "office" | "other"

export type InboxFile = {
  name: string
  file: File
  size: number
  lastModified: number
  kind: InboxKind
}

type PermissionName = "granted" | "denied" | "prompt"

export type InboxEntry = {
  kind: string
  name: string
  getFile: () => Promise<File>
}

export type InboxDir = {
  name: string
  queryPermission?: (descriptor: { mode: "read" }) => Promise<PermissionName>
  requestPermission?: (descriptor: { mode: "read" }) => Promise<PermissionName>
  values: () => AsyncIterableIterator<InboxEntry>
}

type Picker = (options?: { id?: string; mode?: "read" | "readwrite" }) => Promise<InboxDir>

const DB_NAME = "antbox-inbox"
const STORE = "handles"
const HANDLE_KEY = "inbox"
const IMPORTED_KEY = "ant:toolbox:inbox-imported:v1"
const IMPORTED_LIMIT = 400
const ZIP_MAX_BYTES = 64 * 1024 * 1024
// 解压闸：64MB 高压缩 zip 可解出几十 GB 直接 OOM。按中央目录报的未压缩体积
// 在 filter 里累计（fflate 在解压前调用 filter），超限整包拒收。
const ZIP_MAX_EXPANDED_BYTES = 512 * 1024 * 1024
const ZIP_MAX_ENTRIES = 300

const IMAGE_EXT = new Set(["jpg", "jpeg", "png", "webp", "heic", "heif", "bmp", "tif", "tiff", "gif"])
const OFFICE_EXT = new Set(["doc", "docx", "xls", "xlsx", "ppt", "pptx"])

const extOf = (name: string) => {
  const dot = name.lastIndexOf(".")
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ""
}

const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path

export function inboxKind(name: string): InboxKind {
  const ext = extOf(name)
  if (IMAGE_EXT.has(ext)) return "image"
  if (ext === "pdf") return "pdf"
  if (ext === "zip") return "zip"
  if (OFFICE_EXT.has(ext)) return "office"
  return "other"
}

/** 隐藏文件、Office 锁文件、下载中的临时文件一律不进收件箱。 */
export function isIgnoredInboxName(name: string): boolean {
  if (!name || name.startsWith(".") || name.startsWith("~$")) return true
  return /\.(tmp|part|crdownload|download)$/i.test(name)
}

export async function pickInboxFolder(): Promise<InboxDir> {
  const picker = (window as unknown as { showDirectoryPicker?: Picker }).showDirectoryPicker
  if (!picker) throw new Error("unsupported")
  return picker({ id: "antbox-inbox", mode: "read" })
}

export async function inboxPermission(dir: InboxDir, request = false): Promise<boolean> {
  try {
    if (!dir.queryPermission) return true
    const state = await dir.queryPermission({ mode: "read" })
    if (state === "granted") return true
    if (!request || !dir.requestPermission) return false
    return (await dir.requestPermission({ mode: "read" })) === "granted"
  } catch {
    return false
  }
}

/** 只扫一层：微信/下载落地通常是平铺文件；子文件夹留给后续版本。 */
export async function scanInboxFolder(dir: InboxDir): Promise<InboxFile[]> {
  const out: InboxFile[] = []
  for await (const entry of dir.values()) {
    if (entry.kind !== "file" || isIgnoredInboxName(entry.name)) continue
    try {
      const file = await entry.getFile()
      if (file.size <= 0) continue
      out.push({
        name: entry.name,
        file,
        size: file.size,
        lastModified: file.lastModified,
        kind: inboxKind(entry.name),
      })
    } catch {
      // 扫描期间文件被移走：跳过，不阻断其余文件。
    }
  }
  return out.sort((a, b) => b.lastModified - a.lastModified)
}

export function inboxFingerprint(file: Pick<InboxFile, "name" | "size" | "lastModified">): string {
  return `${file.name}\u0000${file.size}\u0000${file.lastModified}`
}

export function loadImportedInbox(): Set<string> {
  try {
    const raw = window.localStorage.getItem(IMPORTED_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === "string")) : new Set()
  } catch {
    return new Set()
  }
}

export function saveImportedInbox(set: Set<string>): void {
  try {
    window.localStorage.setItem(IMPORTED_KEY, JSON.stringify([...set].slice(-IMPORTED_LIMIT)))
  } catch {
    // 存储不可用只影响「已导入」标记，不影响文件本身。
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export async function loadInboxHandle(): Promise<InboxDir | null> {
  try {
    const db = await openDb()
    const value = await new Promise<InboxDir | null>((resolve) => {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).get(HANDLE_KEY)
      req.onsuccess = () => resolve((req.result as InboxDir | undefined) ?? null)
      req.onerror = () => resolve(null)
    })
    db.close()
    return value
  } catch {
    return null
  }
}

export async function saveInboxHandle(dir: InboxDir): Promise<void> {
  const db = await openDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const req = db.transaction(STORE, "readwrite").objectStore(STORE).put(dir, HANDLE_KEY)
      req.onsuccess = () => resolve()
      req.onerror = () => reject(req.error)
    })
  } finally {
    db.close()
  }
}

export async function clearInboxHandle(): Promise<void> {
  try {
    const db = await openDb()
    await new Promise<void>((resolve) => {
      const req = db.transaction(STORE, "readwrite").objectStore(STORE).delete(HANDLE_KEY)
      req.onsuccess = () => resolve()
      req.onerror = () => resolve()
    })
    db.close()
  } catch {
    // 忽略：句柄没了最多下次重选。
  }
}

function mimeFor(name: string): string {
  const ext = extOf(name)
  if (ext === "pdf") return "application/pdf"
  if (ext === "png") return "image/png"
  if (ext === "webp") return "image/webp"
  if (ext === "heic") return "image/heic"
  if (ext === "heif") return "image/heif"
  if (ext === "gif") return "image/gif"
  if (ext === "bmp") return "image/bmp"
  if (ext === "tif" || ext === "tiff") return "image/tiff"
  return "image/jpeg"
}

/** 本地解压 zip，只取图片/PDF；超限或内容为空时返回空数组。 */
export async function expandInboxZip(file: File): Promise<File[]> {
  if (file.size > ZIP_MAX_BYTES) return []
  const bytes = new Uint8Array(await file.arrayBuffer())
  let entries: Record<string, Uint8Array>
  try {
    entries = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
      let total = 0
      let count = 0
      let over = false
      unzip(bytes, {
        filter: (info) => {
          count += 1
          total += info.originalSize
          if (count > ZIP_MAX_ENTRIES || total > ZIP_MAX_EXPANDED_BYTES) {
            over = true
            return false
          }
          return true
        },
      }, (err, data) => {
        if (err) reject(err)
        else if (over) reject(new Error("zip 解压后超过上限"))
        else resolve(data)
      })
    })
  } catch {
    return []
  }
  const out: File[] = []
  for (const [path, data] of Object.entries(entries)) {
    if (path.endsWith("/") || path.includes("__MACOSX/")) continue
    const name = baseName(path)
    if (isIgnoredInboxName(name)) continue
    const kind = inboxKind(name)
    if (kind !== "image" && kind !== "pdf") continue
    const copy = new Uint8Array(data.byteLength)
    copy.set(data)
    out.push(new File([copy], name, { type: mimeFor(name) }))
    if (out.length >= ZIP_MAX_ENTRIES) break
  }
  return out
}
