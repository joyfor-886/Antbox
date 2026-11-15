import { BrowserRouter, Link, Navigate, Route, Routes } from "react-router-dom"

import { DocScanV17Page } from "@/pages/DocScanV17Page"
import { BatchV17Page } from "@/pages/BatchV17Page"
import { IdPhotoV17Page } from "@/pages/IdPhotoV17Page"
import { PrintV17Page } from "@/pages/PrintV17Page"
import { WorkspaceProviders } from "@/lib/workspaces"
import { WindowsControls } from "@/v17/WindowsControls"
import { V17Shell, V17Statusbar } from "@/v17/V17Shell"
import { Icon } from "@/v17/sprite"

/** 兜底页：仍在 v17 外壳内，只提示地址不存在并给出回工作面的入口。 */
function NotFoundV17() {
  return (
    <V17Shell
      eyebrow="蚂蚁工具箱"
      title="页面不存在"
      status={
        <V17Statusbar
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
      <section className="v17-idle-landing">
        <div className="v17-idle-card">
          <span className="v17-idle-icon"><Icon name="i-docscan" /></span>
          <h2>找不到这个页面</h2>
          <p>工具箱当前有证件照、试卷扫描与送印三个工作面。</p>
          <div className="v17-idle-actions">
            <Link className="btn-confirm" to="/toolbox/idphoto">
              <Icon name="i-idphoto" /><span>返回证件照</span>
            </Link>
            <Link className="v17-idle-folder" to="/toolbox/docscan">
              <Icon name="i-docscan" /><span>去试卷扫描</span>
            </Link>
          </div>
        </div>
      </section>
    </V17Shell>
  )
}

export function App() {
  return (
    <BrowserRouter>
      <WorkspaceProviders>
        <WindowsControls />
        <Routes>
          <Route path="/toolbox/docscan" element={<DocScanV17Page />} />
          <Route path="/toolbox/print" element={<PrintV17Page />} />
          <Route path="/toolbox/idphoto" element={<IdPhotoV17Page />} />
          <Route path="/toolbox/batch" element={<BatchV17Page />} />
          <Route path="/" element={<Navigate to="/toolbox/idphoto" replace />} />
          <Route path="/toolbox" element={<Navigate to="/toolbox/idphoto" replace />} />
          <Route path="*" element={<NotFoundV17 />} />
        </Routes>
      </WorkspaceProviders>
    </BrowserRouter>
  )
}
