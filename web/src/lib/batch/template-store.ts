/*
 * 模板库（v1）：IndexedDB 存模板 JSON + 底图 Blob，刷新/重启后还能用。
 * 模板包（JSON+字体+底图 zip）留到后面；先保证本机可保存/复用。
 */
import type { BatchTemplate } from "./types"

const DB_NAME = "antbox-batch"
const STORE = "templates"
const DB_VERSION = 1

export type StoredTemplateRecord = {
  id: string
  name: string
  widthMm: number
  heightMm: number
  fieldCount: number
  updatedAt: number
  template: BatchTemplate
  background?: Blob
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" })
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error("模板库打不开"))
  })
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then((db) => new Promise<T>((resolve, reject) => {
    const t = db.transaction(STORE, mode)
    const req = run(t.objectStore(STORE))
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error("模板库操作失败"))
    t.oncomplete = () => db.close()
  }))
}

export async function saveStoredTemplate(template: BatchTemplate, background: Blob | null): Promise<void> {
  const record: StoredTemplateRecord = {
    id: template.id,
    name: template.name,
    widthMm: template.widthMm,
    heightMm: template.heightMm,
    fieldCount: template.fields.length,
    updatedAt: Date.now(),
    template,
    ...(background ? { background } : {}),
  }
  await tx("readwrite", (store) => store.put(record))
}

export async function listStoredTemplates(): Promise<StoredTemplateRecord[]> {
  const all = await tx<StoredTemplateRecord[]>("readonly", (store) => store.getAll())
  return all.sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function getStoredTemplate(id: string): Promise<StoredTemplateRecord | undefined> {
  return tx<StoredTemplateRecord | undefined>("readonly", (store) => store.get(id))
}

export async function deleteStoredTemplate(id: string): Promise<void> {
  await tx("readwrite", (store) => store.delete(id))
}
