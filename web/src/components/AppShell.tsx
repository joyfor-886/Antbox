/*
 * AppShell —— 导航壳。左侧一级入口群组「蚂蚁工具箱」及其子项，照 Antot navigation.tsx 的
 * NavItem/NavChild 数据模型渲染（侧栏形态对齐参照仓库 sidebar，激活项用 sidebar-primary token）。
 * 图标 lucide；无 tdesign 遗留；无裸色（全走语义 token）。
 */
import { NavLink, Outlet } from "react-router-dom"
import { History } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Separator } from "@/components/ui/separator"
import { navItems, isNavChildAvailable } from "@/navigation"
import { currentTransportKind } from "@/lib/kernel-client"
import { cn } from "@/lib/utils"

function Brand() {
  return (
    <div className="flex flex-col gap-1 px-3 py-3">
      <span className="font-heading text-sm font-semibold text-sidebar-foreground">蚂蚁工具箱</span>
      <span className="text-xs/relaxed text-sidebar-foreground/60">证件照 · 试卷扫描 · 送印</span>
    </div>
  )
}

function TransportBadge() {
  const dev = currentTransportKind() === "dev-http"
  return (
    <div className="flex items-center justify-between gap-2 px-3 py-2">
      <span className="flex items-center gap-1 text-xs/relaxed text-sidebar-foreground/70">
        <History />运行传输
      </span>
      <Badge variant={dev ? "outline" : "info"}>{dev ? "开发态直连" : "宿主转发"}</Badge>
    </div>
  )
}

export function AppShell() {
  return (
    <div className="flex min-h-dvh w-full bg-background text-foreground">
      <aside className="flex w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar">
        <Brand />
        <Separator className="bg-sidebar-border" />
        <nav className="flex flex-1 flex-col gap-4 p-2">
          {navItems.map((item) => (
            <div key={item.path} className="flex flex-col gap-0.5">
              <div className="flex items-center gap-2 px-2 py-1.5 text-xs/relaxed font-medium uppercase tracking-wide text-sidebar-foreground/60">
                <item.icon className="size-4" />
                {item.label}
              </div>
              {item.children?.map((child) => {
                const clickable = isNavChildAvailable(child)
                return (
                  <NavLink
                    key={child.path}
                    to={child.path}
                    className={({ isActive }) =>
                      cn(
                        "flex items-center justify-between rounded-md px-2 py-1.5 text-xs/relaxed transition-colors",
                        !clickable && "pointer-events-none opacity-50",
                        isActive
                          ? "bg-sidebar-primary text-sidebar-primary-foreground"
                          : "text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
                      )
                    }
                  >
                    <span>{child.label}</span>
                    {!child.available ? <Badge variant="secondary">未开放</Badge> : null}
                  </NavLink>
                )
              })}
            </div>
          ))}
        </nav>
        <Separator className="bg-sidebar-border" />
        <TransportBadge />
      </aside>

      <main data-antmate-shell="content" className="flex min-w-0 flex-1 flex-col">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-6">
          <Outlet />
        </div>
      </main>
    </div>
  )
}
