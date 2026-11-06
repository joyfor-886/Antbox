import { useEffect, useLayoutEffect, useRef, useState } from "react"

import { drawComposition, loadMaster, type CropFrame, type PhotoBg } from "@/lib/idphoto/compose"
import { smoothCanvasSkin } from "@/lib/idphoto/style"

/**
 * 在透明母版上实时裁切。预览与导出都走 drawComposition，几何完全一致；
 * 美颜只在拖拽停下后叠加，拖动时先给干净的画面，避免每帧做肤色掩膜。
 */
export function IdPhotoCanvas({
  masterUrl,
  frame,
  bg,
  beauty,
  dragging,
}: {
  masterUrl: string
  frame: CropFrame
  bg: PhotoBg
  beauty: number
  dragging: boolean
}) {
  const bgKey = bg.mode === "solid" ? bg.color : `${bg.from}:${bg.to}:${bg.dir}`
  const ref = useRef<HTMLCanvasElement>(null)
  const [master, setMaster] = useState<HTMLImageElement | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    setFailed(false)
    setMaster(null)
    loadMaster(masterUrl).then(
      (img) => { if (alive) setMaster(img) },
      () => { if (alive) setFailed(true) },
    )
    return () => { alive = false }
  }, [masterUrl])

  useLayoutEffect(() => {
    const canvas = ref.current
    if (!canvas || !master) return
    const paint = () => {
      const rect = canvas.getBoundingClientRect()
      if (rect.width < 2 || rect.height < 2) return
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const w = Math.round(rect.width * dpr)
      const h = Math.round(rect.height * dpr)
      if (canvas.width !== w) canvas.width = w
      if (canvas.height !== h) canvas.height = h
      drawComposition(canvas, master, frame, bg)
      if (beauty > 0 && !dragging) smoothCanvasSkin(canvas, beauty)
    }
    paint()
    const observer = new ResizeObserver(paint)
    observer.observe(canvas)
    return () => observer.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [master, frame.cx, frame.cy, frame.fh, frame.fw, frame.rotation, bgKey, beauty, dragging])

  if (failed) return <div className="v17-id-canvas-fallback">母版读不回来，点「重新生成」再试</div>
  return <canvas ref={ref} className="v17-id-canvas" aria-label="证件照成品预览" />
}
