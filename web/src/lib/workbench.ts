/*
 * workbench.ts —— 两个工作面（证件照 / 图片矫正）共用的「导入→队列→传引用」骨架逻辑。
 *
 * M-1 只要求可达、不要求功能，所以这里做的是**真实可交互的空骨架**：
 *   - 选/拖文件后，走 kernel-client 的两步式：先 uploadImage 拿 ImageHandle（传引用），
 *     队列项记下 handleId；真正的能力调用（找边/抠图…）留到 M0+。
 *   - 内核没起来时 uploadImage 直接回 {ok:false,code:'kernel_unreachable'}，
 *     队列项落到「失败」态并带原样文案 —— 界面据此显示明确状态，不白屏。
 *   - 预览图用**浏览器本地** URL.createObjectURL(file) 回显，只是 UI 像素，
 *     绝不把大图内联进任何内核请求（合同「传引用不传内联」）。
 * 队列状态固定五态（见下方 `QueueStatus`）：待处理 / 处理中 / 已完成 / 需人工确认 / 失败。
 */
import { useCallback, useRef, useState } from "react"
import { kernelClient, type KernelFailure } from "@/lib/kernel-client"

export type QueueStatus = "pending" | "processing" | "done" | "needs_review" | "failed"

export type QueueItem = {
  uid: string
  filename: string
  bytes: number
  /** 本地回显预览（objectURL），仅 UI 用；不发给内核。 */
  previewUrl?: string
  /** 内核 upload 换回的不透明句柄 id；能力调用只带它，不带像素。 */
  handleId?: string
  status: QueueStatus
  error?: KernelFailure
  /** 由重绘等派生的照片：母版已在内存结果里，不需要重新抠像。 */
  derived?: boolean
};

export type WorkfaceModule = "idphoto" | "imagefix"

let seq = 0
function nextUid(): string {
  seq += 1
  return `q${Date.now().toString(36)}-${seq}`
}

export function useWorkface(module: WorkfaceModule) {
  const [items, setItems] = useState<QueueItem[]>([])
  const [selectedUid, setSelectedUid] = useState<string | null>(null)
  const [lastUploadError, setLastUploadError] = useState<KernelFailure | null>(null)
  const filesRef = useRef<Map<string, File>>(new Map())

  const patch = useCallback((uid: string, next: Partial<QueueItem>) => {
    setItems((prev) => prev.map((it) => (it.uid === uid ? { ...it, ...next } : it)))
  }, [])

  const uploadOne = useCallback(
    async (uid: string, file: File) => {
      patch(uid, { status: "processing", error: undefined })
      const result = await kernelClient.uploadImage(file, { module })
      if (result.ok) {
        patch(uid, { status: "pending", handleId: result.data.id, error: undefined })
        setLastUploadError(null)
      } else {
        patch(uid, { status: "failed", error: result.error })
        setLastUploadError(result.error)
      }
    },
    [module, patch],
  )

  const addFiles = useCallback(
    (incoming: FileList | File[]) => {
      const files = Array.from(incoming).filter((f) => f.type.startsWith("image/") || /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(f.name))
      if (files.length === 0) return []
      const created: QueueItem[] = files.map((file) => {
        const uid = nextUid()
        filesRef.current.set(uid, file)
        return {
          uid,
          filename: file.name,
          bytes: file.size,
          previewUrl: URL.createObjectURL(file),
          status: "pending",
        }
      })
      setItems((prev) => [...prev, ...created])
      setSelectedUid((cur) => cur ?? created[0]?.uid ?? null)
      // 立即走两步式第一步（拿 handle）；内核缺席时这里自然落「失败」态。
      for (const item of created) void uploadOne(item.uid, filesRef.current.get(item.uid)!)
      return created
    },
    [uploadOne],
  )

  const addDerived = useCallback((input: {
    filename: string
    bytes: number
    previewUrl?: string
    handleId: string
  }): QueueItem => {
    const item: QueueItem = {
      uid: nextUid(),
      filename: input.filename,
      bytes: input.bytes,
      previewUrl: input.previewUrl,
      handleId: input.handleId,
      status: "pending",
      derived: true,
    }
    setItems((prev) => [...prev, item])
    setSelectedUid(item.uid)
    return item
  }, [])

  const retry = useCallback(
    (uid: string) => {
      const file = filesRef.current.get(uid)
      if (file) void uploadOne(uid, file)
    },
    [uploadOne],
  )

  const remove = useCallback((uid: string) => {
    setItems((prev) => {
      const target = prev.find((it) => it.uid === uid)
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
      return prev.filter((it) => it.uid !== uid)
    })
    filesRef.current.delete(uid)
    setSelectedUid((cur) => (cur === uid ? null : cur))
  }, [])

  const move = useCallback((uid: string, beforeUid: string | null) => {
    setItems((prev) => {
      const from = prev.findIndex((it) => it.uid === uid)
      if (from < 0) return prev
      const next = [...prev]
      const [item] = next.splice(from, 1)
      const to = beforeUid ? next.findIndex((it) => it.uid === beforeUid) : next.length
      next.splice(to < 0 ? next.length : to, 0, item)
      return next
    })
  }, [])

  /** 全局清场用：撤销本地预览 URL、文件表与选择态；不动内核暂存。 */
  const clear = useCallback(() => {
    setItems((prev) => {
      for (const item of prev) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
      }
      return []
    })
    filesRef.current.clear()
    setSelectedUid(null)
    setLastUploadError(null)
  }, [])

  /**
   * 批次恢复（recent-batches）：整队替换队列与文件表，保留原 uid。
   * 没句柄的项（File 还在内存 / 句柄过期）由 uploadOne 重新上传，管线照常接管。
   * objectURL 生命周期：这里的 previewUrl 由调用方给好；旧队列的 revoke 也由调用方负责。
   */
  const restoreQueue = useCallback(
    (next: QueueItem[], files: Map<string, File>) => {
      filesRef.current = files
      setItems(next)
      setSelectedUid(next[0]?.uid ?? null)
      for (const item of next) {
        if (!item.handleId) {
          const file = files.get(item.uid)
          if (file) void uploadOne(item.uid, file)
        }
      }
    },
    [uploadOne],
  )

  const selected = items.find((it) => it.uid === selectedUid) ?? null

  return { items, selected, selectedUid, setSelectedUid, addFiles, addDerived, retry, remove, move, clear, restoreQueue, filesRef, lastUploadError }
}
