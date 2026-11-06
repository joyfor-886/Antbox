import React from "react"
import ReactDOM from "react-dom/client"

import "./styles/base-reset.css"
import "./styles/v17.css"
import "./styles/v17-shell.css"
import { App } from "./App"

// Mac 桌面壳通过 preload 注入；网页端没有这个全局，保持原有卡片外框。
const desktop = (window as Window & { antboxDesktop?: { shell?: string } }).antboxDesktop
if (desktop?.shell === "mac" || desktop?.shell === "win") {
  document.documentElement.classList.add("is-antbox-desktop")
  document.documentElement.classList.add(`is-antbox-${desktop.shell}`)
}

// 最小 Web 壳：不接 AntMate 宿主（店主 2026-10-17 定案），页面在浏览器里跑、
// 开发态经 src/lib/kernel-client.ts 直连内核 127.0.0.1:26791。M4 换传输端时这里不变。
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
