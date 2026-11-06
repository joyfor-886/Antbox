import { useEffect, useRef, useState } from "react"

import { cropFrame, drawComposition, loadMaster, type AutoCrop, type PhotoAdjust, type PhotoBg } from "@/lib/idphoto/compose"
import { smoothCanvasSkin } from "@/lib/idphoto/style"

/** 文件仓缩略图：画的是当前取景、底色与美颜，不是原图。拖动当前照片时只重绘这一张。 */
export function IdPhotoThumb({
  masterUrl,
  base,
  adjust,
  size,
  bg,
  beauty = 0,
  fallbackUrl,
}: {
  masterUrl: string
  base: AutoCrop
  adjust: PhotoAdjust
  size: { width: number; height: number }
  bg: PhotoBg
  beauty?: number
  fallbackUrl?: string
}) {
  const bgKey = bg.mode === "solid" ? bg.color : `${bg.from}:${bg.to}:${bg.dir}`
  const ref = useRef<HTMLCanvasElement>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    setFailed(false)
    loadMaster(masterUrl).then(
      (master) => {
        if (!alive) return
        const canvas = ref.current
        if (!canvas) return
        const aspect = size.width / Math.max(1, size.height)
        const width = 144
        const height = Math.max(1, Math.round(width / aspect))
        if (canvas.width !== width) canvas.width = width
        if (canvas.height !== height) canvas.height = height
        drawComposition(canvas, master, cropFrame(base, adjust, size, master), bg)
        if (beauty > 0) smoothCanvasSkin(canvas, beauty)
      },
      () => { if (alive) setFailed(true) },
    )
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [masterUrl, base.cx, base.cy, base.fh, adjust.zoom, adjust.dx, adjust.dy, adjust.rotation, size.width, size.height, bgKey, beauty])

  if (failed && fallbackUrl) return <img src={fallbackUrl} alt="" draggable={false} />
  if (failed) return <span className="v17-id-thumb-failed" aria-hidden="true" />
  return <canvas ref={ref} className="v17-id-thumb-canvas" aria-hidden="true" />
}
