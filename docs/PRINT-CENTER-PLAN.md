# 蚂蚁工具箱 · 万能打印中心与多格式收口方案（v2）

> 日期：2026-12-03（v2：融合双轮技术审查与 `docs/REVIEW-2026-12-03.md` 相关打印/留存结论）  
> 目标：在不破坏 `PRODUCT.md`「零外发、弱机可用、预览与出纸同一管线、完成判据是纸」原则的前提下，将分散在各工作面的打印、拼版、多格式预处理与留存能力收口为一套具备**单一物理尺寸合同、明确状态所有权与隐私硬闸**的统一架构。

---

## 0. 已拍板前提（开工前基线）

1. **留存与跨启动策略**：首版**不做跨启动高清客片留存**（`PrintQueueProvider` 仅在会话内维护作业，像素资产走内核 `staging` 句柄与可控短生命引用）；先修复 `desktop/main.js` 静态服务随机端口导致的 origin 飘移问题，并新增 `POST /api/staging/purge` 实现双端一键清场；本地长期归档默认关闭、仅作为显式 Opt-in 动作。
2. **Office 支持范围**：Word / Excel 转换与表格自动整形拆分为独立 **Phase 4**，不阻塞 Phase 1–3 主链路落地；Phase 4 上线前，首页与收件箱保留明确提示「请先在 WPS / Office 中另存为 PDF 再导入」。
3. **打印中心定位**：`/toolbox/print` 替代原与 `ImageFix` 强绑定的打印页，成为全工作面唯一的万能打印中心（显式支持 `page | impose | passThrough | free` 四态）；同时通过 `ImageFix` 固定 `groupId` 幂等同步入口，保留店员「扫完直接点打印」的零摩擦心智。

---

## 1. 现状诊断与核心架构断点

对照当前源码与历史审查基线，目前各工作面不仅交互割裂，底层还存在 **6 类必须先在方案层封堵的架构断点**：

| 模块 / 链路 | 现状实现与代码锚点 | 当前卡点与实查隐患 |
|---|---|---|
| **打印与导出尺寸** | `PrintPage.tsx:448-484` 自动档直排走 `buildPrintDocument()`（`print-document.ts:45-80` 裸 `<img>` + CSS 96dpi 百分比）；导出走 `kernel/shared/pdf.py:103-175`（300dpi 只缩不放） | **双轨尺寸分裂**：同一张 500×700 小图在 HTML 打印与内核 PDF 导出下差 **3.125×**，1080×2400 手机截图差 **1.43×**；且 `PrintPage.tsx:109-112` `oriented` 已互换宽高，`:492-496` 又同时向 `desktop/main.js:175-176` 传 `landscape: true`，存在二次旋转风险；`main.js:170-181` 也未消费 `options.scale` |
| **弱机内存与编码** | `print-document.ts:34-42` `blobToDataUrl()`；`PrintPage.tsx:213-232` `composePages()`；`sheet-compose.ts:87-97` `bitmapFromUrl()`；`main.js:111-121` | **20 页必爆内存**：`ImageBitmap` 从不 `.close()`；`blobToDataUrl` 把 20 页 300dpi PNG 拼成 200MB+ 单 HTML 字符串过 IPC 同步写盘，再用 `Promise.all(images.map(img => img.decode()))` 并发解码，峰值内存可达 **>1.5GB** |
| **工作区与状态所有权** | `PrintPage.tsx:49` 与 `Shell.tsx:167` 直接依赖 `useImageFixWorkspaceContext()`；`workspaces.tsx:14-23` 仅挂载了 `Idphoto` / `ImageFix`；`recent-batches.ts:176-230` | `BatchPage.tsx` 状态全在组件局部 `useState`，跳转 `/toolbox/print` 会直接卸载丢数据；`recent-batches` 离开 `/toolbox/print` 仍写 `imagefix`，且 `restoreBatch` 无确认直接覆盖当前工作区；`sheet-compose.ts:32-35` 取图失败返回 `null` 静默跳过出白纸 |
| **纸张与拼版引擎** | `IdPhotoSheet.tsx:9-34`（像素级 4×6 排版，含 `scale < 1` 隐式缩放）；`impose.ts:87-131`（mm 级拼版）；`sheet.ts:35-64`（300dpi 合成） | 纸张表分裂在 `contract.ts` / `imageio.py` / `impose.ts` / `printing.py` / `main.js` / `print-paper.ts` 六处；`print-paper.ts:55` 对 `na_index-4x6_4x6in` 会误匹配为 `4×6mm` 并被 50–1000mm 护栏拒掉；`sheet.ts:58` 裸按 `item.width/height` 绘制，接异分辨率图会画错尺寸；已拼版页无 `preImposed` 保护，进入打印中心再加边距会缩 ~3% |
| **多格式与传输契约** | `imageio.py:288-307` `_from_pdf()` 只读 `doc[0]`；`handlers.py:264-318` `upload()`；`HomePage.tsx:286-290` | 多页 PDF 静默只取首页且无 `page_count`；`POST /api/images` 上限 32MiB 且 `module` 白名单仅认 `idphoto/imagefix/batch`；`export_sheets` 写死 `lossless=True` 对 20 页照片易撞 `128MiB` 上限；`PendingModule` 无 `"print"`；Office 无传输、转换与安全隔离契约 |
| **留存与隐私清场** | `desktop/main.js:302` `server.listen(0)` 随机端口；`staging.py:52,322`（24h 强删 / `purge()`） | 随机端口导致 Electron 每次重启 origin 变化，`IndexedDB` / `localStorage` 跨启动失效且旧 origin 客片残留无法清除；`server.py` 未暴露 `POST /api/staging/purge`，“一键清空”清不掉内核暂存 |

---

## 2. 核心架构、三层数据模型与状态所有权

遵循「上游生产平坦化 → 统一打印队列 → 下游单一渲染出纸合同」原则，重构整体数据流如下：

```text
[首页收件箱 / 本地拖拽 / 工作面推送]
  ├── 图片 / 手机截图 ──▶ (可选：暗黑截图还原 / 保守裁边) ──┐
  ├── 多页 PDF ─────────▶ (inspect + 懒渲染拆页) ─────────────┼──▶ 【PrintQueueProvider 统一打印队列】
  ├── Word / Excel ─────▶ (Phase 4：隔离转换 PDF → 拆页) ────┤      (按 PrintJob 分组，会话内维护)
  ├── 图片矫正 ─────────▶ (固定 groupId 幂等同步 + 重建钩子) ─┤               │
  └── 证件照 / 批量套打 ──▶ (单成品走 impose；整版走 passThrough)┘               ▼
                                                                  【万能打印中心 /toolbox/print】
                                                                    ├─ page：整页直打（单页/多页文档）
                                                                    ├─ impose：自动拼版（N 合 1）
                                                                    ├─ passThrough：已拼版直出（零二次边距）
                                                                    ├─ free：自由排版（拖图/加字/旋转）
                                                                    └─ 单一 300dpi 合同 → 宿主打印 / PDF
```

### 2.1 三层强类型送印协议（取代原单一 `PrintTaskItem`）

删除职责过载的 `PrintTaskItem`，拆分为 `PrintAssetRef`、`PrintItem`、`PrintJob` 三层结构，彻底解耦「槽位数 vs 打印份数」「单成品尺寸 vs 整版纸张尺寸」与「资源引用生命周期」：

```ts
/** 资源引用判别联合：严禁把 blob:/data:/sha256: 混成一个无类型 string */
export type PrintAssetRef =
  | { kind: "staged"; handleId: string; previewUrl?: string }
  | { kind: "pdf_page"; pdfHandleId: string; pageIndex: number; previewHandleId?: string }
  | { kind: "blob"; blobId: string; objectUrl: string } // 仅短生命本地预览/过渡，必须登记并 revoke

export type PrintItemSource =
  | "idphoto"
  | "imagefix"
  | "batch"
  | "pdf"
  | "office"
  | "screenshot"
  | "local"

export type PrintItem = {
  id: string
  /** 仅内存展示；禁止含姓名等 PII 落盘 */
  title: string
  asset: PrintAssetRef
  pixelSize?: { width: number; height: number }
  /** 仅 mode="impose" 使用，表示单个成品在纸上的物理目标尺寸（如 25×35mm） */
  physicalSizeMm?: { width: number; height: number }
  /** 仅 mode="impose" 使用：同图在“一版”内重复铺设的槽位数（如 4 或 8）；与 job.copies 彻底分开 */
  slots?: number
  rotation: 0 | 90 | 180 | 270
  source: PrintItemSource
  /** 供 900s 句柄过期或原图重算时回调上游重建 */
  sourceRef?: { module: "imagefix" | "idphoto" | "batch"; uid: string; revision: number }
  /** 入队时按目标纸张计算的最低有效 DPI；< 200 时界面明确提示 */
  effectiveDpi?: number
  needsReview?: boolean
  status: "queued" | "preparing" | "ready" | "needs_review" | "failed" | "printed"
  error?: string
}

export type PrintJobMode = "page" | "impose" | "passThrough" | "free"

export type PrintJob = {
  id: string
  /** 分组同步键（例如 "imagefix:active"），支持上游更新时幂等覆盖旧作业 */
  groupId?: string
  items: PrintItem[]
  /** 显式模式，绝不由 physicalSizeMm 反推 */
  mode: PrintJobMode
  paper: { id: Paper; widthMm: number; heightMm: number; label: string }
  landscape: boolean
  marginMm: number
  gapMm: number
  fit: "contain" | "stretch"
  scale: number
  /** 整个作业打印多少份（页/版级份数） */
  copies: number
  /** true 时表示批套打整版或 4×6 排版纸已完稿，打印中心禁止再加边距、禁止 fit/scale */
  preImposed?: boolean
  /** 仅 mode="free" 使用，保留现有自由排版元素模型 */
  freeLayouts?: Record<string, SheetItem[]>
  createdAt: number
}
```

### 2.2 状态所有权表与跨模块保活契约

| 数据域 | 唯一 Owner | 跨模块交互与一致性规则 |
|---|---|---|
| 矫正源页、四角/曲边、recipe | `ImageFixWorkspaceProvider` | 推送固定 `groupId="imagefix:active"`（带 `revision`）进队列，并向队列注册 `rebuildByUid(uid)`；源页修改后 `revision++`，队列标为待同步并提示一键刷新；送印遇 `HANDLE_NOT_FOUND` 时回调 `replayPageRecipe` 自动重建 |
| 证件照母版与单张裁剪状态 | `IdphotoWorkspaceProvider` | 推送单成品（`mode: "impose"`, `physicalSizeMm`, `slots`）或已排版 6 寸图（`mode: "passThrough"`, `preImposed: true`） |
| 套打模板、名单与记录匹配 | **`BatchWorkspaceProvider`（新增提升）** | 将 `BatchPage.tsx` 的模板/数据/匹配状态从局部 `useState` 提升到 `workspaces.tsx`，确保切入 `/toolbox/print` 再返回不丢失数据；已拼整版以 `mode: "passThrough"` 入队 |
| 打印作业、纸张规格与输出序列 | `PrintQueueProvider` | 唯一持有 `jobs: PrintJob[]`，负责队列增删改序、`objectUrl` 释放与打印前全量 `probeStagedHandle` 校验 |
| 最近批次快照 | `recent-batches.ts` | 仅存元数据与句柄、**不存像素**；`BatchRecorder` 移除 `prev === "/toolbox/print"` 对 `imagefix` 的强绑定；`restoreBatch()` 覆写当前非空工作区前必须先自动调用 `recordBatchNow()` 归档当前批（修复 `REVIEW-2026-12-03.md` P0-2） |
| 内核临时资产 | `kernel/api/staging.py` | 保持 900s 滑动 TTL + 24h 硬上限，通过 `POST /api/staging/purge` 响应清场指令 |

---

## 3. 物理尺寸合同、统一拼版与弱机内存管线（不可协商）

### 3.1 物理尺寸合同

1. **应用层只做一次 300dpi 栅格化**：
   - **整页文档（`mode: "page"`）**：`ImageFix` / PDF 拆页 / 本地文档图由内核统一按目标纸张与 `marginMm / fit / scale` 走 300dpi 排版（或直出定尺寸 PDF），保留 `pdf.py` 的 JPEG 原字节直通能力，不绕浏览器 Canvas 重编；
   - **拼版 / 自由排版（`mode: "impose" | "free"`）**：按 `300 / 25.4` px/mm 在前端流式合成整版图并上传内核暂存；
   - **已拼版直出（`mode: "passThrough"`, `preImposed: true`）**：校验像素长宽比与纸张匹配度（容差 **≤ 0.2%**，收紧 `imagefix.py:1332` 的 1% 阈值），禁止二次加边距或缩放，UI 明确显示「已拼版，按原尺寸送印」。
2. **HTML 打印文档锁定物理尺寸**：
   - 若经过 `buildPrintDocument()` 出纸，`<img class="sheet-img">` 必须显式写死纸张物理尺寸 `width: ${paperW}mm; height: ${paperH}mm; margin: 0`（对已排版页/整版图），彻底移除裸 `<img>` 的 `max-width` + 96dpi 隐式尺寸计算。
   - **禁止二次旋转**：传给桌面宿主 `electronPageSize()` 一律传**未互换的物理竖版尺寸**，由 `landscape` 单一布尔字段控制横竖向，消除 `PrintPage.tsx` `oriented` 与 `main.js` `landscape` 的双重旋转。
3. **阻断空白页与低清静默输出**：
   - 修复 `sheet-compose.ts:32-35` 与 `print-document.ts:100-102`：合成阶段任一图片获取或解码失败必须立即抛出异常并点名页码，严禁跳过绘制输出纯白废纸（收口 `REVIEW-2026-12-03.md` P0-3）；
   - `effectiveDpi < 200` 在预览与打印前明示提示（复用 `imageio.py` `conservative_dpi` 口径）。
4. **预览与输出同源**：
   - `free` 模式下文字换行与字体度量目前 DOM（`cqh`）与 Canvas（`wrapText`）存在近似差异：应改用同一 `LayoutPlan` 在 `96–120dpi` 栅格化预览，或在界面明确标示文字微调预览近似并在导出前按 300dpi 复核。

### 3.2 统一拼版引擎 & 单真源纸张表

> 本节第 1–5 条在代码注释里被引用为 `§3.2.1`–`§3.2.5`。这是本节的**条目编号**，不是独立小节；`§3.2.3` 之类的写法只指本节第 3 条。

1. **纸张单真源**：抽出共享纸张规格目录（`web/src/lib/paper-catalog.ts`，同步对齐 `kernel/shared/imageio.py` `PAGE_MM`、`kernel/shared/printing.py` `_MEDIA`、`desktop/main.js` `PAGE_SIZE_NAMES` 与 `web/src/lib/print-paper.ts`），统一纳入 `4x6`（`101.6×152.4mm`）、`sra3`（`320×450mm`）、`a3`、`a4`、`a5`、`a6`、`b5`、`b6`、`16k`、`letter`、`legal`、`custom`。
2. **修复 6 寸驱动识别**：修复 `print-paper.ts:55` 对 `na_index-4x6_4x6in` 先匹配无单位 `4x6` 成 `4×6mm` 的正则缺陷，补充 `na_index-4x6`、`4x6in` 与常见 Windows 相纸码解析。
3. **合并 `impose.ts` 与 `IdPhotoSheet.tsx`**：
   - 保留 `IdPhotoSheet` `1200×1800`（`4×6in @ 300dpi`）及 `1/4/8` 张黄金几何作为回归基线（槽位误差 `≤ 1px`）；
   - 支持两种填充策略：**同图重复铺满**（按 `item.slots` 或自动铺满网格）与**多图顺序排布**（按顺序填入网格并自动分页）；
   - **禁止隐式缩窄证件照**：废除 `IdPhotoSheet.tsx:19` 的 `scale < 1` 悄悄缩图逻辑，放不下时明确减少每版张数、换大纸或报错；
   - **像素级对齐防发虚**：合成槽位按 `dx = Math.round(slot.xMm * 300 / 25.4)`、`dw = Math.round(slot.wMm * 300 / 25.4)` 对齐整数像素；当源图与槽位像素差 `≤ 1px`（如 1 寸 `295×413`）时强制 1:1 直拷零重采样；否则按目标槽位像素一次重采样（修复 `sheet.ts:58` 裸用 `item.width/height` 导致的跨分辨率错位）。
   - `cropMarks` 仅在栅格化阶段绘制，不改变槽位几何。

### 3.3 弱机内存与流式渲染管线

1. **彻底废弃 `blobToDataUrl()` 整批拼巨型 HTML**：
   - 合成端改为**逐页流式**：画完 1 页 → `canvas.toBlob`（照片/证件照/扫描件默认 `image/jpeg` q95，纯矢量/文字套打用 `image/png`）→ 立即上传内核 `staging` 拿 `sha256` 句柄 → 立即置零 `canvas.width = 0; canvas.height = 0` 并对源 `ImageBitmap` 显式调用 `.close()`；
   - 打印文档 HTML 只放轻量 `http://127.0.0.1:26791/api/staged/sha256:...` 引用（HTML 体积降至数 KB，IPC 零拷贝压力）。
2. **打印窗口加载与解码限流**：
   - Electron 侧由固定端口的本地静态服（见 §5）托管一次性只读路由 `/__print/<nonce>.html`（与主应用同回环源，遵守 `kernel/api/cors.py` 拒绝 `null` origin 的安全边界，无需走 `file://` 写盘）；浏览器降级走同源 `URL.createObjectURL(blob)` 并在打印完成后立即 `revokeObjectURL`；
   - `waitForPrintRender()` 与 `printInBrowser()` 将 `Promise.all(images.map(img => img.decode()))` 改为 **并发度 ≤ 2 的队列解码**；
   - 单批打印超过弱机保护阈值（如 20 页或总像素预算超限）提示分批，支持版间取消（`AbortController`）与 `role="status"` 进度播报。
3. **`export_sheets` 编码参数化**：`kernel/capabilities/imagefix.py` 的 `export_sheets` 增加 `compression: "photo" | "lossless"`（默认按内容选择：照片/证件照走 `DCTDecode q95`，纯线稿套打保留 `FlateDecode`），避免 20 页照片撞穿 `128MiB` 产物上限。

### 3.4 打印宿主矩阵

> 说明：`print-scaling=none` 是 CUPS/IPP 驱动选项，**Electron `webContents.print` 不存在该参数**。方案严禁把 CUPS 参数写为 Electron 验收条件，实机验收统一以**物理纸张实际出纸尺寸误差**为准。

| 宿主环境 | 渲染输入 | 缩放与纸张控制方式 | 定位与验收标准 |
|---|---|---|---|
| **AntMate M4（Windows 正式宿主）** | 内核定尺寸 300dpi PDF | 原生 Win32 / PDFium 通道显式设 `PageScaling=None` + 物理纸张尺寸 | 门店生产主链路；尺量 100% 尺寸 / 25×35mm 证件照误差 ≤ 0.3mm |
| **Electron（本地演示壳）** | 定尺寸 PDF 或 `/__print/<nonce>.html`（锁定 `mm` 尺寸） | `webContents.print({ margins: { marginType: 'none' }, pageSize, landscape, silent })`；固定竖版 `pageSize` 避免二次旋转 | 开发与演示壳；若某 Windows 驱动忽略 CSS `@page` 仍强缩边，以实机切换内核 PDF 直打为准 |
| **系统浏览器（Web 降级）** | 同源 `iframe srcdoc`（`objectURL`） | CSS `@page { size: Wmm Hmm; margin: 0 }` + `window.print()`；界面提示「以系统打印对话框实际纸张为准」 | 降级路径；出纸比例与预览一致 |
| **kernel CUPS (`printing.py`)** | 内核 `render_pages()` 300dpi 图/PDF | `lp -o print-scaling=none -o media=...`（`windows_stub()` 不接入打印中心） | 仅 macOS CLI / 开发调试使用 |

---

## 4. 多格式能力契约与边界兜底

### 4.1 传输与上传扩展
- 在 `kernel/api/server.py` 与 `handlers.py` 新增 `POST /api/files`（或扩展上传入口支持 `kind="document"`），为多页 PDF / Office 文档设置独立单件上限（如 `128MiB`），不与图片 `32MiB` 上限耦合。
- `handlers.py:297` 的 `module` 白名单扩展支持 `"print"`、`"pdf"`、`"office"`。

### 4.2 PDF 懒拆页（`pypdfium2`）
- **新增能力**：
  - `toolbox.pdf.inspect@1`：输入 `{ file: handle }` → 返回 `{ page_count, encrypted, pages: [{ index, width_pt, height_pt, width_mm, height_mm, rotation }] }`。加密 PDF 直接拒绝并提示「这份 PDF 有密码保护，请先解除密码后再导入」。
  - `toolbox.pdf.render_pages@1`：输入 `{ file: handle, pages: number[], dpi: 100 | 150 | 300, format: "jpeg" | "png" }` → 按需分批返回 `{ pages: [{ page_index, handle, width, height }] }`。
- **弱机与并发防线**：
  - 预览阶段仅按页渲染 `100–120dpi JPEG q80`（单页 ~60KB），送印/导出时再流式渲染 `300dpi`；绝不在导入瞬间把 30 页 PDF 全量转为 300dpi PNG 撑爆 `512MiB` `staging` 总配额；
  - `pypdfium2` 非线程安全，必须加模块级 `threading.Lock` 保护（配合 `MAX_CONCURRENT_TASKS=2`），每次渲染后显式关闭 `bitmap.close()`、`page.close()`、`doc.close()`，并对单页像素施加 `MAX_IMAGE_PIXELS = 60_000_000` 护栏；
  - 修正 `kernel/shared/imageio.py:288-307` `_from_pdf()` 静默只读首页问题：返回 `page_count` 并提示或引导至打印中心拆页。

### 4.3 深色模式微信截图「省墨还原」（可控预设，不承诺“毫秒级”）
- **显式独立预设，默认关闭**：拆分为两个独立、可预览、可一键切回原图的操作（复用 `color.py` 预设体系新增 `dark_invert` 与独立保守裁边 `trim_dark_bars`），**绝不**作为导入即静默覆盖的默认动作，也不承诺弱机“毫秒级”。
- **修正裁边逻辑**：绝不直接对深色截图调用 `blank.py:44` 的 `_trim_dark_border()`（手机状态栏含白图标 `std > 18` 会漏切，而深色聊天背景恰满足 `mean < 70 && std < 18` 会直接切满 15% 吃掉顶部聊天文字/题干）。改为**先完成白底转换，再做保守纯白边裁切（上限 5% 且仅切纯白均匀行）**。
- **结构化护图掩码边界**：
  - 仅在亮度直方图暗峰占主导（例如 `> 45%` 像素低亮度低饱和）时允许触发；
  - 在降采样（长边 `≤ 1600`）上计算三类矩形保护掩码：① **高亮度白底矩形块**（防止把内嵌二维码、白底成绩单/试卷缩略图反成黑底）；② **高灰度熵/连续色调矩形块**（保护低饱和黑白照片不被反成负片）；③ **高饱和度彩图与头像**；
  - 对纯色平坦圆角气泡（微信深灰 `#2C2C2C` / 微信绿 `#2B9E5A`）仅在检测到「单色平坦底 + 清晰双峰文字笔画」时去底转黑字；遇自定义聊天壁纸或复杂渐变背景，按「宁可少转，不可误转」保持原样并提示店员改用原图/手调。

### 4.4 Word / Excel 转换与 6 步整形安全基线（Phase 4 独立交付）
- **新增能力**：`toolbox.office.convert@1`（Windows-only，`/api/status` 如实上报可用引擎 `libreoffice | office_com | wps_com | none`；macOS/Linux 标为 `partial` 不可用）。
- **进程隔离与安全基线（禁止裸调 COM）**：
  1. 探测优先级：`LibreOffice (soffice --headless --convert-to pdf)` 优先（无弹窗无广告）→ `MS Office` / `WPS`（由内核 `subprocess` 调 PowerShell/独立脚本执行，不强绑 `pywin32` 进核心打包；全缺失时走人话提示另存 PDF）。
  2. 操作**独立临时目录中的文件副本**，转换前先剥离 Windows NTFS `Zone.Identifier` 备用数据流（防止微信下载文件触发「受保护视图」卡死）。
  3. **加密与宏防御**：文件头先预检 OOXML `EncryptedPackage` / OLE 加密流，命中即拒并提示「文档已加密，请先取消密码」；强制 `AutomationSecurity = ForceDisable`、`EnableEvents = false`、`AskToUpdateLinks = false`、`UpdateLinks = 0`，直接拒收或禁宏运行 `.docm/.xlsm`。
  4. **独立实例与僵尸进程强杀**：使用独立实例（`DispatchEx`），只关闭自己打开的副本，绝不 `Quit()` 店员正在使用的 Office；配置子进程硬超时（Word 30s / Excel 60s）与 Windows Job Object（`KILL_ON_JOB_CLOSE`），超时/崩溃立即杀净进程树并清理临时目录。
- **Excel 6 步自动整形的保守边界**：
  1. **裁剪幽灵空白区**：`PrintArea` 必须取「真正非空值单元格（排除公式返回 `""` 的空白尾行）」与「所有浮动图片/公章/签名/图表 `BottomRightCell`」的并集，禁止把底部的公章与图表切掉；
  2. **多表与隐藏表**：默认过滤隐藏表与空表，支持打印中心勾选当前表或全部可见表；
  3. **自适应一页宽保护**：`FitToPagesWide = 1, FitToPagesTall = 0` 计算预计缩放比，低于 **55%** 时明确告警「列数过多缩字过小」，允许一键切回原始分页；
  4. **合并单元格兼容**：`AutoFit` 遇合并单元格失败时自动降级为「带上限的列宽 + `WrapText`」，不因整形报错导致整单转换失败；
  5. **智能横竖向与网格线**：按有效列宽自动切换横竖向，默认开启 `PrintGridlines = True` 与 8–10mm 边距；无默认打印机驱动时退回 LibreOffice 或明确提示装驱动；
  6. **表头重复不盲设 `1:1`**：仅在首行无纵向合并且符合表头特征时建议启用 `PrintTitleRows`，否则保持默认关闭；
  - 移除「1 秒重算」不实承诺，统一改为「正在转换与重排…」进度状态。

---

## 5. 隐私红线与留存方案

严格对齐 `PRODUCT.md`「客户与未成年人照片不得长期滞留」与 `staging.py`「最长 24h 物理强删」红线：

1. **修复 Electron 随机端口 origin 飘移（P0 前置）**：
   - 将 `desktop/main.js:302` `server.listen(0)` 改为**固定回环端口**（如 `26792`，若被占用则按明确规则提示冲突或有限递增端口，或改为统一自定义协议并同步放行 `cors.py`），确保 `inbox-watch.ts` 目录句柄与 `recent-batches.ts` 元数据跨启动不丢失、不产生孤儿 origin 缓存。
2. **首版不把高清客片写入浏览器 `IndexedDB`**：
   - `PrintQueue` 仅在会话内存保留队列结构，文件字节统一依托内核 `staging`（900s 滑动 / 24h 硬顶）或短生命周期 `Blob`；
   - 任何持久化存储（含 `recent-batches` 与后续若扩展的主进程防误关缓冲）**严禁写入含客户姓名的标题 PII**，只存不透明 ID、页数、纸型与时间戳；
   - 若未来确需防崩溃恢复缓存，只允许在 Electron 主进程 `userData` 独立目录落地并强制施加硬限：**总量 ≤ 128MiB / ≤ 5 批 / 当日或 4h 过期（绝对硬顶 ≤ 24h）+ 应用退出默认自动清空**，不与 `antbox-inbox`、`template-store` 共库。
3. **双端联动「一键清空今日客户文件」**：
   - 内核 `kernel/api/server.py` 新增 `POST /api/staging/purge` 路由调用 `self.staging.purge()`；
   - 界面「一键清空今日客户文件」按钮同时执行：**调用 `POST /api/staging/purge`** + **revoke 队列全部 `objectUrl` 并清空内存队列** + **清理本地临时缓存/句柄记录**；
   - `desktop/main.js` 启动时主动清扫上一次异常崩溃遗留的 `antbox-print-*` 与 Office 转换临时目录。
4. **本地长期归档目录（默认关闭、显式 Opt-in）**：
   - 仅当用户在设置中主动开启并经原生对话框挑选目录后才可用，或采用「导出/归档本单」显式触发；写盘动作仅允许由宿主主进程执行，主进程校验目标路径必须在用户授权目录内且使用净化文件名。

---

## 6. UI 收口与契约同步清单

| 位置 | 调整内容 | 约束要求 |
|---|---|---|
| `web/src/ui/Shell.tsx` | `Sidebar` 角标脱离 `useImageFixWorkspaceContext()`，改为读取 `PrintQueueProvider` 待印总页数（或带未同步提示） | 侧栏不再强绑定 ImageFix 状态容器 |
| `web/src/pages/PrintPage.tsx` | 空态支持直接拖拽图片 / PDF（及 Phase 4 Office）；支持按 `PrintJob` 分组与四态切换（`page`/`impose`/`passThrough`/`free`）；`preImposed` 作业锁定并隐藏边距/缩放滑杆 | 保留 C-1 非模态二次点击确认（`confirmSkipInline`）与原打印/导出按钮可用性；增加进度 `role="status"` 与错误 `role="alert"` |
| `web/src/pages/HomePage.tsx` & `pending-import.ts` | 首页新增「打印中心」入口卡片；收件箱支持「直接打印」；`PendingModule` 扩展 `"print"`，阶段前先保持 Office「请另存 PDF」提示 | 严守文案门禁 `npm run check:copy`（禁止实现解释型括注） |
| `web/src/pages/IdPhotoPage.tsx` & `BatchPage.tsx` | 证件照保留「保存 6 寸排版图」，「打印排版纸」升级为「送入打印中心」（`passThrough` 整版或 `impose` 单图）；套打增加「直接打印」（依赖 `BatchWorkspaceProvider` 保活） | 明确传递 `preImposed`、`paperWmm/Hmm` 与 `pixelSize` |
| `web/src/App.tsx` | `NotFoundPage` 提示文案补齐工作台、证件照、图片矫正、批量套打、打印 / 导出全部入口 | 与 `docs/UIUX.md` 术语统一 |
| 契约与文档同步 | 同步更新 `ANTBOX.md`（能力表 §5、接口 §4.2、留存 §7）与 `docs/UIUX.md` | 新能力入册前需补齐单测与 `/api/status` 自检项 |

---

## 7. 分阶段实施路线与量化验收矩阵

### Phase 0：输出合同、Origin 修复与地基收口
- **任务**：
  1. 落地 `PrintAssetRef / PrintItem / PrintJob` 类型与单真源纸张表（含 `4×6`、`SRA3`），修复 `print-paper.ts` 4×6 正则；
  2. 固定 `desktop/main.js` 静态服务端口，启动时清扫残留临时目录；新增 `POST /api/staging/purge`；
  3. 修复 `PrintPage.tsx` + `main.js` `landscape` 双重旋转与 `sheet-compose.ts` 缺图静默跳过；修正 `recent-batches.ts` `restoreBatch` 覆写保护。
- **验收门禁**：500×700、1080×2400、2480×3508 三张黄金样张在「打印文档」与「内核导出 PDF」两条路径的页面物理矩形尺寸一致；`vitest` / `pytest` / `check:copy` 全绿。

### Phase 1：解耦打印队列 + 流式低内存管线 + Windows 实机首测
- **任务**：落地 `PrintQueueProvider`、`PrintPage.tsx` 独立拖拽入队、`Shell.tsx` 角标解耦、`HomePage.tsx` / `pending-import.ts` 入口接通；废弃 `blobToDataUrl()`，改句柄直引与并发 `≤ 2` 解码；接通 `ImageFix` `groupId` 幂等同步与 900s 过期重放。
- **验收门禁**：20 页 A4@300dpi 连续送印与导出不卡死、无 `ImageBitmap` 泄漏；一键清空后 `staging` 与前端缓存均为 0；**Windows 实机打印机 100% 实际尺寸首测误差 ≤ 0.5mm**。

### Phase 2：统一拼版引擎 + 证件照 / 批量套打收口
- **任务**：合并 `impose.ts` 与 `IdPhotoSheet.tsx`（含整数像素对齐、1:1 直拷与禁止隐式缩窄）；提升 `BatchWorkspaceProvider`；接通 `IdPhotoPage` 与 `BatchPage` 的 `passThrough` / `impose` 送印；`export_sheets` 支持 `photo` / `lossless` 与 0.2% 比例校验。
- **验收门禁**：4×6 1/4/8 张排版与现有 `sheetGeometry` 差 ≤ 1px；已拼版页在打印中心零二次缩放、裁切线对齐；实机尺量 25×35mm 证件照误差 ≤ 0.3mm。

### Phase 3：PDF 懒拆页 + 深色截图可控预处理
- **任务**：新增 `POST /api/files`（128MiB 上限）、`module` 白名单扩展、`toolbox.pdf.inspect@1` & `render_pages@1`（加模块锁与 60M 像素闸）、`imageio._from_pdf` 页数告警；落地 `dark_invert` 与保守 `trim_dark_bars` 显式预设。
- **验收门禁**：20 页含图 PDF 拆页流畅、预览秒开、支持删页/调序/取消且无临时句柄残留；深色截图夹具测试通过「白底二维码 / 黑白照片 / 微信绿气泡」护图误伤阈值校验。

### Phase 4：Windows Office / WPS 转换与 Excel 整形（独立验收）
- **任务**：落地 `toolbox.office.convert@1`（LibreOffice / Office COM / WPS COM 探测、临时副本去 `Zone.Identifier`、子进程隔离 + Job Object 超时强杀、保守 6 步 Excel 整形）与打印中心表格 3 项重排开关。
- **验收门禁**：在 Windows 实机完成 7 类场景回归——无 Office 降级提示、加密文档拒收、宏禁用、带 `Zone.Identifier` 微信文档正常转换、合并单元格不崩溃、多可见 Sheet 选择、COM 超时强杀且无僵尸进程与临时文件残留。
