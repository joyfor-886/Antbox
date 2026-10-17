/*
 * EditToolSlots —— 图像编辑三个控件坑位的**接口形状**（本步不实现，只留位）。
 * 目的：让 M0/M2/M3 实现时组件契约先冻结，避免页面二次返工；也让 M4 传输替换与这些纯 UI 控件解耦。
 *   1) 找边四角手柄（M0 docscan）：normalized 0..1 四点，随拖动回吐。
 *   2) 涂抹 / 恢复笔刷（M2/M3）：erase|restore 两态，回吐归一化路径点。
 *   3) 擦除前后滑动对比（M3）：before/after 两个图 + 0..1 分割位置。
 * 都是「受控占位」：渲染明确坑位框，不伪造交互。
 */
import type { ReactNode } from "react"
import { Columns2, Eraser, Move } from "lucide-react"

export type QuadPoint = { x: number; y: number } // 归一化 0..1

export interface EdgeQuadHandlesProps {
  /** 顺序固定 TL / TR / BR / BL。 */
  points: [QuadPoint, QuadPoint, QuadPoint, QuadPoint]
  onChange: (points: [QuadPoint, QuadPoint, QuadPoint, QuadPoint]) => void
  disabled?: boolean
}

export interface BrushStrokeProps {
  mode: "erase" | "restore"
  /** 笔刷半径（归一化到短边比例）。 */
  radius: number
  onStroke: (path: QuadPoint[]) => void
  disabled?: boolean
}

export interface BeforeAfterSliderProps {
  beforeUrl: string
  afterUrl: string
  /** 0..1，分割线位置。 */
  position: number
  onChange: (position: number) => void
  disabled?: boolean
}

function Slot({
  icon,
  name,
  milestone,
  detail,
}: {
  icon: ReactNode
  name: string
  milestone: string
  detail: string
}) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-dashed border-border bg-input/20 p-3">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-xs/relaxed font-medium text-foreground">
          {icon}
          {name}
        </span>
        <span className="text-xs/relaxed text-muted-foreground">{milestone}</span>
      </div>
      <p className="text-xs/relaxed text-muted-foreground break-words">{detail}</p>
      <div className="flex h-12 items-center justify-center rounded-md bg-muted text-xs/relaxed text-muted-foreground">
        坑位已留 · 待实现
      </div>
    </div>
  )
}

/** 三个坑位一次摆出；真正的受控实现按各自 props 接口在对应里程碑落地。 */
export function EditToolSlots() {
  return (
    <div className="grid grid-cols-1 gap-2">
      <Slot
        icon={<Move />}
        name="找边四角手柄"
        milestone="M0"
        detail="归一化四点 TL/TR/BR/BL，拖动回吐 EdgeQuadHandlesProps.onChange。"
      />
      <Slot
        icon={<Eraser />}
        name="涂抹 / 恢复笔刷"
        milestone="M2·M3"
        detail="erase|restore 两态，路径点回吐 BrushStrokeProps.onStroke。"
      />
      <Slot
        icon={<Columns2 />}
        name="擦除前后滑动对比"
        milestone="M3"
        detail="before/after 双图 + 0..1 分割位置，BeforeAfterSliderProps.onChange。"
      />
    </div>
  )
}
