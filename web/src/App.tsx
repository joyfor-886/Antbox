import { BrowserRouter, Link, Route, Routes } from "react-router-dom"

import { ImageFixPage } from "@/pages/ImageFixPage"
import { BatchPage } from "@/pages/BatchPage"
import { HomePage } from "@/pages/HomePage"
import { IdPhotoPage } from "@/pages/IdPhotoPage"
import { PrintPage } from "@/pages/PrintPage"
import { WorkspaceProviders } from "@/lib/workspaces"
import { WindowsControls } from "@/ui/WindowsControls"
import { Shell, Statusbar } from "@/ui/Shell"
import { Icon } from "@/ui/sprite"

/** 兜底页：仍在工作台外壳内，只提示地址不存在并给出回工作面的入口。 */
function NotFoundPage() {
  return (
    <Shell
      eyebrow="蚂蚁工具箱"
      title="页面不存在"
      status={
        <Statusbar
          left={<span>地址可能拼错了</span>}
          center={
            <>
              <Icon name="i-lock" />
              <span>本机处理</span>
              <i className="sep" />
              <span>不上传</span>
            </>
          }
          right={<span>404</span>}
        />
      }
    >
      <section className="ab-idle-landing">
        <div className="ab-idle-card">
          <span className="ab-idle-icon"><Icon name="i-imagefix" /></span>
          <h2>找不到这个页面</h2>
          <p>工具箱当前有证件照、图片矫正、批量套打与打印导出四个工作面。</p>
          <div className="ab-idle-actions">
            <Link className="btn-confirm" to="/toolbox/idphoto">
              <Icon name="i-idphoto" /><span>返回证件照</span>
            </Link>
            <Link className="ab-idle-folder" to="/toolbox/imagefix">
              <Icon name="i-imagefix" /><span>去图片矫正</span>
            </Link>
          </div>
        </div>
      </section>
    </Shell>
  )
}

export function App() {
  return (
    <BrowserRouter>
      <WorkspaceProviders>
        <WindowsControls />
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/toolbox" element={<HomePage />} />
          <Route path="/toolbox/imagefix" element={<ImageFixPage />} />
          <Route path="/toolbox/print" element={<PrintPage />} />
          <Route path="/toolbox/idphoto" element={<IdPhotoPage />} />
          <Route path="/toolbox/batch" element={<BatchPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </WorkspaceProviders>
    </BrowserRouter>
  )
}
