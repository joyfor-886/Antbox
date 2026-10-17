/* 导入区骨架：真实拖放 + 点击选择。选/拖进来的文件走 useWorkface 的两步式第一步（upload 拿 handle）。 */
import { useCallback, useRef, useState } from "react"
import { ImagePlus, Upload } from "lucide-react"

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { cn } from "@/lib/utils"

export function ImportDropzone({
  onFiles,
  hint,
}: {
  onFiles: (files: FileList | File[]) => void
  hint: string
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)

  const openPicker = useCallback(() => inputRef.current?.click(), [])

  return (
    <Card>
      <CardHeader>
        <CardTitle>导入</CardTitle>
        <CardDescription>{hint}</CardDescription>
      </CardHeader>
      <CardContent>
        <div
          role="button"
          tabIndex={0}
          aria-label="拖放或点击选择图片"
          onClick={openPicker}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault()
              openPicker()
            }
          }}
          onDragOver={(e) => {
            e.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragging(false)
            if (e.dataTransfer.files?.length) onFiles(e.dataTransfer.files)
          }}
          className={cn(
            "flex h-40 cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-4 text-center transition-colors outline-none",
            "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30",
            dragging ? "border-ring bg-accent" : "border-border bg-input/20 hover:bg-accent/60",
          )}
        >
          <span className="flex size-9 items-center justify-center rounded-md bg-muted text-muted-foreground">
            {dragging ? <Upload /> : <ImagePlus />}
          </span>
          <p className="text-xs/relaxed font-medium text-foreground">
            {dragging ? "松手即导入" : "把图片 / PDF 拖到这里，或点击选择"}
          </p>
          <p className="text-xs/relaxed text-muted-foreground">
            支持多张 · 单页 A4@300dpi 约 25MB，一律先上传拿句柄再处理，不内联像素
          </p>
          <input
            ref={inputRef}
            type="file"
            accept="image/*,application/pdf,.tif,.tiff,.bmp"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) onFiles(e.target.files)
              e.target.value = ""
            }}
          />
        </div>
      </CardContent>
    </Card>
  )
}
