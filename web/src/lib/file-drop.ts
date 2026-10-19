import { useEffect, useRef, useState } from "react"

/** 拖入文件夹时递归收集图片；拿不到 entries 就退回普通文件列表。 */
export async function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const entries = Array.from(dt.items)
    .map((item) => item.webkitGetAsEntry())
    .filter((entry): entry is FileSystemEntry => entry !== null)
  if (entries.length === 0) return Array.from(dt.files)
  const out: File[] = []
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      await new Promise<void>((resolve) => (entry as FileSystemFileEntry).file(
        (file) => { out.push(file); resolve() },
        () => resolve(),
      ))
      return
    }
    if (!entry.isDirectory) return
    const reader = (entry as FileSystemDirectoryEntry).createReader()
    let batch: FileSystemEntry[]
    do {
      batch = await new Promise<FileSystemEntry[]>((resolve) => reader.readEntries(
        (list) => resolve(list),
        () => resolve([]),
      ))
      for (const child of batch) await walk(child)
    } while (batch.length > 0)
  }
  for (const entry of entries) await walk(entry)
  return out.length > 0 ? out : Array.from(dt.files)
}

/** 整页接住文件/文件夹拖入；返回是否正在拖拽，用来渲染落点提示。 */
export function useFileDrop(onFiles: (files: File[]) => void): boolean {
  const callbackRef = useRef(onFiles)
  callbackRef.current = onFiles
  const [active, setActive] = useState(false)

  useEffect(() => {
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files")
    let depth = 0
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth += 1
      setActive(true)
    }
    const onOver = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault()
    }
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth = Math.max(0, depth - 1)
      if (depth === 0) setActive(false)
    }
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth = 0
      setActive(false)
      if (!e.dataTransfer) return
      void filesFromDrop(e.dataTransfer).then((files) => {
        if (files.length > 0) callbackRef.current(files)
      })
    }
    window.addEventListener("dragenter", onEnter)
    window.addEventListener("dragover", onOver)
    window.addEventListener("dragleave", onLeave)
    window.addEventListener("drop", onDrop)
    return () => {
      window.removeEventListener("dragenter", onEnter)
      window.removeEventListener("dragover", onOver)
      window.removeEventListener("dragleave", onLeave)
      window.removeEventListener("drop", onDrop)
    }
  }, [])

  return active
}
