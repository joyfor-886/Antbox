/*
 * 导航数据模型 —— 照搬 Antot `web/src/navigation.tsx` 的 NavItem/NavChild 形态
 * （参照 :17-50 类型、:66-190 navItems 结构、:80 的「AntCraft 子产品」独立入口形态、
 *  :200-211 available/implemented 谓词）。
 *
 * 与 Antot 的两点刻意为之的差别：
 *   1. 图标一律 lucide。Antot navigation.tsx:2-13 在用 tdesign-icons-react 遗留，
 *      **不跟抄**（本步任务书明确要求）。
 *   2. 去掉 Antot 的 tenant/permission/RBAC 门控 —— 这是独立运行的最小 Web 壳，
 *      M-1 无登录态。`available` 语义保留：false = 路由仍在、导航里可见，但点进去
 *      渲染「尚未开放」占位，禁止伪造操作（照 :31-36,115 的约定）。
 *
 * 「蚂蚁工具箱」是本次的一级入口群组（对齐宿主侧未来把整个 toolbox 作为一个子产品挂进来的形态）。
 */
import type { ComponentType } from "react"
import { Wrench } from "lucide-react"

export type NavChild = {
  path: string
  label: string
  /** 是否已落地真实工作面。false → 导航可见但渲染占位页（照 Antot available 语义）。 */
  available?: boolean
}

export type NavItem = {
  path: string
  label: string
  icon: ComponentType<{ className?: string }>
  children?: NavChild[]
}

export const navItems: NavItem[] = [
  {
    path: "/toolbox",
    label: "蚂蚁工具箱",
    icon: Wrench,
    children: [
      { path: "/toolbox/idphoto", label: "证件照", available: true },
      { path: "/toolbox/docscan", label: "试卷扫描", available: true },
    ],
  },
]

/** 子项是否允许直达（默认可达）。照 Antot isNavChildAvailable:200-202。 */
export function isNavChildAvailable(child: NavChild): boolean {
  return child.available !== false
}

/** 父路径 Index Redirect 用的第一个可达子项。照 Antot firstAvailableChildPath:218-224。 */
export function firstAvailableChildPath(item: NavItem): string | null {
  if (!item.children || item.children.length === 0) return null
  for (const child of item.children) {
    if (isNavChildAvailable(child)) return child.path
  }
  return null
}
