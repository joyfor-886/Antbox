import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom"

import { AppShell } from "@/components/AppShell"
import { DocScanPage } from "@/pages/DocScanPage"
import { IdPhotoPage } from "@/pages/IdPhotoPage"
import { firstAvailableChildPath, navItems } from "@/navigation"

function toolboxIndex(): string {
  const group = navItems.find((item) => item.path === "/toolbox")
  return (group && firstAvailableChildPath(group)) || "/toolbox/idphoto"
}

function NotFound() {
  return (
    <div className="flex flex-col gap-1 py-10">
      <h1 className="font-heading text-base font-semibold">找不到该页面</h1>
      <p className="text-xs/relaxed text-muted-foreground">工具箱当前只有证件照与试卷扫描两个工作面。</p>
      <div className="mt-2">
        <a className="text-xs/relaxed text-primary underline-offset-4 hover:underline" href="/toolbox/idphoto">
          返回证件照
        </a>
      </div>
    </div>
  )
}

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="/" element={<Navigate to="/toolbox/idphoto" replace />} />
          <Route path="/toolbox" element={<Navigate to={toolboxIndex()} replace />} />
          <Route path="/toolbox/idphoto" element={<IdPhotoPage />} />
          <Route path="/toolbox/docscan" element={<DocScanPage />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </BrowserRouter>
  )
}
