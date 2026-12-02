#!/usr/bin/env node
/**
 * UI 回归探针（对应 docs/UIUX.md §9 的机器化部分）：
 *   1) 未主题化的原生控件（checkbox/radio/range 的 accent-color=auto）
 *   2) 可见文本 < 11px
 *   3) 常驻条横向溢出（topbar/状态栏/工具条）
 *   4) pageerror
 *
 * 依赖：本机 Chrome + playwright-core（不随 package 安装，缺失时给出提示）。
 * 用法：先 `npm run dev`，再 `npm run ui:audit`（可用 UI_AUDIT_BASE 覆盖地址）。
 */
import { writeFileSync, mkdirSync } from "node:fs"

const BASE = process.env.UI_AUDIT_BASE || "http://127.0.0.1:5174"
const OUT = process.env.UI_AUDIT_OUT || "evidence/ui-shots"

let chromium
try {
  ({ chromium } = await import("playwright-core"))
} catch {
  console.error("缺 playwright-core：npm i -D playwright-core（或全局装一份）后重跑。")
  process.exit(2)
}

const PAGES = [
  ["home", "/"],
  ["imagefix", "/toolbox/imagefix"],
  ["idphoto", "/toolbox/idphoto"],
  ["batch", "/toolbox/batch"],
  ["print", "/toolbox/print"],
]
const THEMES = ["default", "black-gold"]
const WIDTHS = [[1440, 900], [1000, 800]]

const browser = await chromium.launch({ channel: "chrome", headless: true })
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage()
const pageErrors = []
page.on("pageerror", (e) => pageErrors.push(String(e && e.message || e).slice(0, 140)))

const audit = () => page.evaluate(() => {
  const vis = (el) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden"
  }
  const unthemed = [...document.querySelectorAll("input[type=checkbox],input[type=radio],input[type=range]")]
    .filter(vis)
    .filter((el) => getComputedStyle(el).accentColor === "auto")
    .map((el) => (el.closest("label")?.textContent || el.getAttribute("aria-label") || el.type).trim().slice(0, 20))
  const tiny = []
  for (const el of document.querySelectorAll("body *")) {
    if (el.children.length > 0) continue
    const text = (el.textContent || "").trim()
    if (text.length < 2 || !vis(el)) continue
    const size = parseFloat(getComputedStyle(el).fontSize)
    if (size < 11) tiny.push(`${text.slice(0, 12)}@${size}px`)
    if (tiny.length >= 8) break
  }
  const overflow = []
  for (const sel of [".topbar", ".tb-actions", ".statusbar", ".preview-foot", ".file-tools", ".ab-tidy-stats", ".insp-action", ".file-pane", ".inspector"]) {
    for (const el of document.querySelectorAll(sel)) {
      if (vis(el) && el.scrollWidth > el.clientWidth + 2) overflow.push(`${sel} ${el.scrollWidth}>${el.clientWidth}`)
    }
  }
  return { unthemed, tiny, overflow }
})

let failed = 0
mkdirSync(OUT, { recursive: true })
for (const theme of THEMES) {
  for (const [w, h] of WIDTHS) {
    await page.setViewportSize({ width: w, height: h })
    for (const [name, path] of PAGES) {
      const q = theme === "default" ? "" : `?theme=${theme}`
      await page.goto(BASE + path + q, { waitUntil: "domcontentloaded" })
      await page.waitForSelector(".topbar h1, .ab-idle-landing", { timeout: 15000 }).catch(() => {})
      await page.waitForTimeout(800)
      const a = await audit()
      const tag = `${theme}-${w}-${name}`
      const bad = a.unthemed.length + a.tiny.length + a.overflow.length
      if (bad) failed += 1
      console.log(`[${tag}]${bad ? " FAIL" : ""}`, JSON.stringify(a))
      await page.screenshot({ path: `${OUT}/ui-${tag}.png` })
    }
  }
}
await browser.close()
writeFileSync(`${OUT}/pageerrors.txt`, pageErrors.join("\n"))
if (pageErrors.length) {
  failed += 1
  console.log(`[pageerror] ${pageErrors.length} 条，见 ${OUT}/pageerrors.txt`)
}
console.log(failed ? `UI AUDIT FAIL（${failed} 个快照有问题）` : "UI AUDIT PASS")
process.exit(failed ? 1 : 0)
