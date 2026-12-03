# 打印中心 Phase 1 审查报告（第一趴）

- 日期：2026-12-03
- 审查对象：当前未提交工作树（基线 `060125a`）中的打印中心 Phase 1，及其依赖的 Phase 0 前置改动
- 审查方式：全量阅读新增/改动代码 + 独立跑门禁 + 1 条队列状态机最小复现 + 对照 `docs/PRINT-CENTER-PLAN.md` §5/§7 验收矩阵
- 审查结论：**软件主干通过，但不建议按「Phase 1 完成」签收**。发现 2 个 P0、5 个 P1；Windows 实机出纸门禁未执行，20 页压测也没有覆盖主导出/直打路径。

> **阅读须知**
> - **章节引用**：本文出现的 `§N` 指 `docs/PRINT-CENTER-PLAN.md` 的章节；引用 `ANTBOX.md` 时会写明文件名。
> - **编号空间**：本文的 `P0-1…P1-5` 与 `REVIEW-2026-12-03.md` 的同名编号**互不相干**。跨文档引用必须带文件名前缀（`REVIEW-PHASE1-2026-12-03 P1-3` / `REVIEW-2026-12-03 P1-7`），不得只写 `P1-3`。
> - 本文没有 `P1-7`：本文件条目止于 `P1-5`。

---

## 0. 一句话结论

`blobToDataUrl` 废弃、句柄直引、并发 ≤2 解码、统一物理尺寸合同、暂存清场接口与 `export_sheets` 压缩兜底都真实落地，且门禁全绿；但**清场语义、最近批次的隐私与失败路径不安全**，**队列「待刷新」状态会自己消失**，**自由版面的 900s 过期重建实际走不通**，**20 页合成仍把全部源位图同时留在内存**。这些都不是文档措辞问题，代码里可逐条复现。

---

## 1. 独立验证结果

| 检查 | 实跑结果 |
|---|---|
| `pytest -q` | **593 passed, 1 skipped**，31.9s；skip 为 `qlmanage` 不可用（环境性），不是代码失败 |
| `npm --prefix web run typecheck` | PASS |
| `npm --prefix web run test` | **97 pass / 0 fail / 0 skipped**（含新增 `queue-core`、`kernel-client`、物理尺寸合同测试） |
| `npm --prefix web run check:copy` | PASS（33 个 `.tsx` + 75 个 `.ts/.tsx`） |
| `npm --prefix web run build` | PASS；JS 1,232.85 kB（gzip 400.61 kB），仍有 >500 kB 分块警告 |
| `node --check desktop/main.js` | PASS |
| 真实打印机 / Electron 打印窗口 | **未执行**（本机无打印机；无 Windows 环境） |
| 20 页压测 | 未独立重跑；以 `docs/PRINT-PHASE1-STRESS-2026-12-03.md` 为证据阅读，证据覆盖偏差见 §5 |

与压测报告的差异：报告写「`pytest` 594 passed」，本次是 **593 passed + 1 skipped**；差额正是 `test_shared_pdf.py` 的 `qlmanage` 渲染测试被跳过。建议报告注明环境：`qlmanage` 可用时为 594 passed，不可用时为 593 passed + 1 skipped，避免下一位读者把 skip 当成 passed 或以为代码漂移。

---

## 2. 通过项（有代码与门禁证据）

1. **物理尺寸合同已锁死**：`docs/print-size-contract.json` + `web/src/lib/imagefix/print-size-contract.test.ts` + `kernel/tests/test_print_size_contract.py` 三方共用 500×700 / 1080×2400 / 2480×3508 三张黄金样张；`buildPrintDocument()` 已把 `<img>` 写成 `left/top/width/height mm`，不再依赖 96dpi 百分比。
2. **`blobToDataUrl` 已彻底移除**：`grep` 全仓零引用；打印文档只放 `http://127.0.0.1:26791/api/staged/...` 句柄 URL，20 页 HTML 仅约 5KB。
3. **解码并发 ≤2**：`forEachWithConcurrency()` 同时用于浏览器 `printInBrowser()` 与 Electron `waitForPrintRender()`；单测验证峰值并发为 2。
4. **队列主干与 Shell 解耦**：`PrintQueueProvider`、`queue-core.ts`、`ImageFixQueueBridge` 落地；`Shell.tsx` 角标改读队列，不再直接依赖 `useImageFixWorkspaceContext()`；`HomePage` / `pending-import.ts` 的 `print` 入口接通。
5. **清场双端能力已接通**：`POST /api/staging/purge` 带 Origin/Host 门禁；`toolbox.staging.purge@1` 已注册并作为 M4 宿主转发入口；宿主传输与 HTTP 传输都有回归测试。
6. **`export_sheets` 压缩参数化**：`auto | photo | lossless` 落地，`auto` 按内容选 Flate/DCT，超 120MiB 软限整批回退照片编码，并在返回值里报告 `pages` / `fallback`；真实图首跑撞出的 142.6MiB → 27.15MiB 修复是有效的。
7. **6 寸纸与 SRA3**：`paper-catalog.ts`、`print-paper.ts` 的 `na_index-4x6_4x6in` 解析、`desktop/main.js` 的 micron 对象、内核 `PAGE_MM` 都已补上；4×6 不再被当成 4×6mm。
8. **20 页源位图最终 20/20 close、JS 堆不随轮次增长、staging 清场归零**：这三条与报告一致，未发现相反证据。

---

## 3. P0（提交/签收前必须处理）

### P0-1 「清空本批」实际是全局暂存清场，且失败时仍清 UI，客户像素留在磁盘上

**位置**
- `web/src/pages/PrintPage.tsx:643-650`：先 `printQueue.purgeAll()`，**无论结果**都继续 `ws.clearAll()`、`setLayouts({})`、`setLayoutExport(null)`。
- `web/src/lib/print/queue-context.tsx:121-129`：`purgeAll()` 调用 `kernelClient.purgeStaging()`，没有按批次/模块限定。
- `kernel/api/staging.py:322-323`：`purge()` = `sweep(all_=True)`，清的是**整个内核暂存区**。
- `web/src/pages/PrintPage.tsx:980`：按钮 `disabled={total === 0 || busy}`；清空后 `total` 变成 0，**无法在界面重试**。

**证据链**
1. 用户点「清空本批」→ `purgeAll()` 先清队列，再请求内核 `POST /api/staging/purge`；
2. 若内核不可达/清场失败，`result.ok === false`，`purgeAll()` 返回失败，但 `handleClearAll` 已经执行 `ws.clearAll()`；
3. 页面随后提示「本批已从界面清空；内核暂存清场没成功」，但 `total` 已为 0，按钮禁用，用户没有第二次清场入口；
4. 同一份 `staging` 是全工作区共享的：如果用户先在证件照/批量套打里做了成品，再切到打印中心点清空，**那些工作区的句柄也会被物理删除**，返回后表现为 `handle_expired`，而界面文案只承诺清「本批」。

**影响**
- 隐私：清场失败时，客户像素仍在 `staging` 里，界面却显示已清空，且没有重试路径；这是本项目「一键清空」红线上的假成功。
- 数据：跨工作区误伤证件照/批量套打的成品；用户会以为是打印中心的批次操作。

**最小修法**
- `purgeAll()` 成功后才 `ws.clearAll()`；失败时保留页面与队列，只报错并提供「重试清场」按钮（或至少不把按钮置灰）。
- 若坚持全局清场，按钮文案改成「清空今日客户文件（全部工作区）」，并同时清理其他工作区状态与最近批次；若只清本批，`purgeStaging` 必须按句柄集合/批次范围删除（内核 `Staging.purge(handles=...)`）。
- 给 `handleClearAll` 补一条「内核失败 → UI 不清空」的测试。

### P0-2 「清空」把含客户文件名的快照写进 localStorage 的最近批次，且该批次已不可恢复

**位置**
- `web/src/lib/recent-batches.ts:9`：记录「在 localStorage 里留存」；`:77-80` `localStorage.setItem(KEY, JSON.stringify(list))`。
- `web/src/lib/imagefix/use-imagefix-workspace.ts:1859-1877`：`buildSnapshot()` 的每页都带 `filename`（微信下载名常含学生姓名）、`handleId`、`rectified` 句柄。
- `web/src/lib/imagefix/use-imagefix-workspace.ts:1881-1884`：`clearAll()` 在清页前调用 `recordBatchNow("imagefix", buildSnapshot())`。
- `web/src/pages/PrintPage.tsx:643-644`：先 `purgeAll()` 物理删掉句柄，再 `ws.clearAll()` 写入这条快照。

**证据链**
- 清场成功后，`staging` 里的句柄已经不存在；`clearAll()` 才把快照写进 localStorage。快照里的 `filename` 是持久化的 PII，`handleId` 已死，`rectified` 也是死句柄；
- 用户点最近批次恢复时，`restoreBatch()` 探测第一个句柄会失败，整批落成「临时凭据已过期，请重新导入」——既恢复不了，也删不掉这条含姓名的记录；
- `docs/PRINT-CENTER-PLAN.md` §5.2 明确写「任何持久化存储（含 `recent-batches`）严禁写入含客户姓名的标题 PII，只存不透明 ID、页数、纸型与时间戳」。当前实现与该条冲突，且 Phase 1 的清场路径主动制造了这条记录。
- 说明：`recent-batches` 存 `filename` 不是 Phase 1 新引入的路径，但它正落在本计划 §5 的隐私红线上；Phase 1 既然接入了「清场」，就应在本轮收口，而不是把一条新的死记录写进去。

**影响**
- 隐私红线：点一次「清空本批」，反而在 localStorage 留下客户文件名。
- 用户信任：提示「清空前会自动记一笔最近批次」，但这条记录注定恢复失败。

**最小修法**
- 清场成功时**不要**再记录最近批次；或记录时剥离 `filename` / `handleId` / `rectified` 句柄，只留 `uid`、页数、时间、纸型（满足 §5.2），并在 UI 标明「仅元数据，不可恢复」。
- 给 `recent-batches` 的快照加一个「持久化白名单」，`filename` 只在内存态使用；补一条单测：清场后 localStorage 中不含文件名。
- 若保留「最近批次」作为误清找回，则清场前必须保留句柄/像素，或明确「清场不保留可恢复批次」并改文案。

---

## 4. P1（高，建议本轮修掉或明确记入 open items）

### P1-1 队列的 `needs_review` 会在下一次同 revision 推送时自己消失，`PrintPage` 的「待刷新」闸门只存在一次渲染

**位置**
- `web/src/lib/print/queue-core.ts:35-46`：`merge()` 用 `previous.sourceRef.revision === next.sourceRef.revision` 判断是否漂移；漂移时返回 `{ ...next, status: "needs_review" }`，但 `next` 的 `sourceRef.revision` 已经是新 revision。
- `web/src/lib/print/queue-core.ts:65-77`：`refreshGroupJobs()` 只把状态翻回 `ready`，没有记录「已确认」的 revision。

**复现**（已独立执行，临时测试文件已删除）

```ts
const first = upsertGroupedJob([], job(rev0))
const drifted = upsertGroupedJob(first, job(rev1)) // needs_review ✓
const again = upsertGroupedJob(drifted, job(rev1)) // 实际 ready ✗
```

输出：`actual: 'ready'`，`expected: 'needs_review'`。

**影响**
- 源页刚改完四角/增强/擦除时，桥接会标 `needs_review`；页面随后任何一次 `ws.pages` / `settings` 更新（例如重新校正的 `rectifying` 状态）都会让队列自己回到 `ready`，Shell 角标和 `queuePending` 闸门随即消失。
- 此时新成品可能还没回来，`PrintPage` 的 `busy` 又只看 `ws.isExporting || printBusy`，不看 `ws.isBusy`（`PrintPage.tsx:289`）；用户点打印，`artifactHandleOf()` 仍是旧句柄，存在**拿旧成品静默出纸**的窗口。按项目「不能拿旧成品静默送印」的口径，这条可以升 P0。

**最小修法**
- 在 `PrintItem`/`PrintJob` 上增加 `ackRevision`（或 `pendingRevision`）；`needs_review` 只在显式 `refreshGroup` 时被确认，下一次同 revision 推送不得自动转 `ready`。
- 或者最小改：`merge()` 中若 `previous.status === "needs_review"` 且 revision 相同，继续保留 `needs_review`；由 `refreshGroup` 清掉。
- `PrintPage` 的 `busy` 纳入 `ws.isBusy`，处理中的页不允许打印/导出。

### P1-2 自由版面的 900s 过期重放实际走不通：`bitmapFromUrl` 吞错返回 null，`composePages` 的重建分支不可达，且解构后的 URL 映射已过期

**位置**
- `web/src/lib/imagefix/sheet-compose.ts:117-127`：`fetch` 失败、非 2xx、解码失败全部 `return null`，不抛错。
- `web/src/pages/PrintPage.tsx:249-257`：`bitmapFor` 用 `try/catch` 等异常来触发 `ws.rebuildPages()`；但 `bitmapFromUrl()` 永远不抛，所以这个 catch 对「句柄过期/404」**不可达**。
- `web/src/pages/PrintPage.tsx:555-576`：`rebuildExpiredHandles()` 重建后返回 `freshSubset`，但 `composePages()` 仍使用闭包里的 `imagesByUid`（渲染时的旧 URL）；重建后的新句柄没有进入这个 map。
- `web/src/pages/PrintPage.tsx:450-499`：`handleLayoutExport()` 完全没有 `probeStagedHandle` / `rebuildPages`，句柄过期时直接进入合成。

**影响**
- 自由版面打印：`rebuildExpiredHandles()` 明明重建了页，`composePages()` 仍拿旧 URL 取图 → `null` → `renderSheetBlob()` 抛「第 N 页的图片没有取到：已停止合成」，用户看到的是失败，不是自动重放。
- 自由版面导出：超过 900s 后没有任何重建尝试，必然失败。
- 这与 Phase 1 任务「接通 ImageFix `groupId` 幂等同步与 900s 过期重放」不符；非自由版面的 `handlePrint` 和 `exportPdf` 的 `rebuildAll()` 是好的，坏的是自由版面这条。

**最小修法**
- `bitmapFromUrl()` 在非 2xx/解码失败时抛出带 pageLabel 的错误，或返回 `null` 后由 `bitmapFor` 显式判断并重建一次。
- `composePages()` 接收 `urlFor(uid)` 或 `freshPages`，重建后用新句柄的 `resultFullUrlOf()`，不要复用渲染闭包里的 `imagesByUid`。
- `handleLayoutExport()` 复用 `rebuildExpiredHandles()`；补一条「句柄过期 → 自由版面打印/导出仍成功」的测试。

### P1-3 20 页合成仍把全部源 `ImageBitmap` 同时留在内存，`close()` 发生在最后，不是「逐页立即释放」

**位置**
- `web/src/pages/PrintPage.tsx:244-262`：`cache` 以 uid 缓存所有 `ImageBitmap`；
- `web/src/pages/PrintPage.tsx:280-285`：只有整批画完后的 `finally` 才统一 `close()`；注释写「等所有页画完再统一 close」。

**影响**
- 计划 §3.3 明确要求「画完 1 页 → 上传 → 立即置零 canvas 并对源 `ImageBitmap` 调用 `.close()`」，当前实现与之相反。
- 20 张 3456×4608 的位图按 RGBA 约 64MB/张，峰值可达 **>1GB 原生内存**；`performance.memory` 的 JS 堆（报告峰值 72MB）看不到这部分，报告也承认 `measureUserAgentSpecificMemory()` 不可用。
- 开发机 20 页跑通不代表门店 8GB 弱机不 OOM；这是计划里「20 页必爆内存」要修的核心项。

**最小修法**
- 按 uid 引用计数：某页被当前版引用就 `retain`，最后一版用完后立即 `close()`；或在每页合成后清空 `cache`，仅当存在跨页引用时才保留。
- 另可对 `bitmapFromUrl()` 按目标槽位做一次 `createImageBitmap(blob, { resizeWidth })` 降采样，限制单张解码上限。
- 验收不只数 close 次数，应记录**峰值原生内存**（Chrome tracing / `performance.measureUserAgentSpecificMemory` 可用时）或至少记录 20 张全尺寸位图同时存活的轮次。

### P1-4 横向打印与横向导出 PDF 不是同一物理版面

**位置**
- `web/src/pages/PrintPage.tsx:435-447`：导出走 `ws.exportPdf()`，没有把 `landscape` 传下去。
- `web/src/lib/imagefix/use-imagefix-workspace.ts:2332-2344`：`export_pdf` 的 `layout` 只有 `paper/margin_mm/fit/scale/filename`，无 `landscape`。
- `kernel/capabilities/imagefix.py:1258-1260`：`pdf.export(..., orientation="keep", ...)`，A4 永远是竖版。
- `web/src/pages/PrintPage.tsx:841-856` / `:1086`：预览与状态栏使用 `landscape`；方向按钮只在打印模式显示，导出模式延续同一个 `landscape` 状态。

**影响**
- 先切横向打印、再切「导出 PDF」时，预览是横向，导出的 PDF 是纵向；与计划 §3.1「打印文档与内核导出 PDF 同一物理矩形」冲突。
- `docs/print-size-contract.json` 只覆盖 A4 竖版，没有 Landscape 样张，所以门禁测不出来。

**最小修法**
- `exportPdf` 增加 `landscape`/`orientation`，内核 `export_pdf` 传 `orientation="landscape"`（或把自定义纸尺寸交换后传 `paper_mm`）；补一条横版合同测试，跑通「打印文档 / 导出 PDF」两条路径的同一矩形。

### P1-5 新的「打印 / 导出」入口接受 PDF，但内核仍只取首页，多页 PDF 会静默少页

**位置**
- `web/src/pages/HomePage.tsx:76-85`：打印卡片 `accept` 含 `application/pdf`，标题写「照片 / PDF」。
- `kernel/shared/imageio.py:292-294`：`_from_pdf()` 注释就是「PDF 只取首页」，代码只 `doc[0]`。
- `docs/PRINT-CENTER-PLAN.md` §4.2 / Phase 3：多页 PDF 的 `inspect + render_pages` 明确排在 Phase 3。

**影响**
- 店员拖一份 10 页 PDF 进「打印 / 导出」，只印第 1 页，其余页静默消失；这正是项目最忌讳的「静默丢内容」。
- 图片矫正入口原本也接受 PDF，所以不是 Phase 1 新引入，但新入口把「打印 / 导出 · 照片 / PDF」作为卖点，会把问题放大。

**最小修法**
- Phase 3 前至少在这张卡/打印页明确提示「PDF 目前只导入首页」；或在 `module === "print"` 时拒绝多页 PDF 并提示先转图片/等 Phase 3。
- Phase 3 落地 `inspect` 的 `page_count` 后，把「只取首页」改成显式提示或拆页入队。

---

## 5. P2 / P3（不阻断软件主干，但应记入 open items）

| 级别 | 问题 | 位置 / 证据 | 建议 |
|---|---|---|---|
| P2 | `PrintPage` 空态没有「直接拖拽图片/PDF 入队」，只有「回图片矫正导入」按钮；计划 Phase 1 任务与 §6 都要求空态可拖拽 | `PrintPage.tsx:722-734`；全文件没有文件级 `onDrop` | 接 `ws.addFiles` 或队列原生导入；PDF 等 Phase 3 |
| P2 | `effectiveDpi` 只存在于类型里，打印中心没有 `<200dpi` 提示 | `print-types.ts:49`；`PrintPage.tsx` 无引用 | 按目标纸/边距算 `conservative_dpi`，在预览/打印前提示 |
| P2 | 20 页长任务没有 `AbortController` 取消，也没有逐页进度 | 计划 §3.3-2；`PrintPage.tsx` 只有「正在提交打印…」toast | 补取消与 `role="status"` 进度；至少显示当前页/总页数 |
| P2 | `PrintQueueProvider` 的 `registerRebuild` / `rebuild` 无任何调用方；`PrintPage` 仍直接从 `useImageFixWorkspaceContext()` 取页和句柄，队列实际只是角标+闸门 | `queue-context.tsx:47,101-115`；`PrintPage.tsx:55,105-133` | 明确 Phase 2 再接「队列作为唯一真源」，现在不要把注释写成已实现 |
| P2 | 自由版面导出没有传 `release_inputs`，每次导出都会把 20 张整版图留在 staging 到 TTL；合成中途失败也不回收已上传句柄 | `PrintPage.tsx:471-485`；`export_sheets` 的 `release_inputs` | 导出成功后 `release_inputs: true`；失败时主动清理本次上传句柄 |
| P2 | 队列角标把已过期但 `status=ready` 的句柄计入可印页；只有打印时的 `probeStagedHandle` 才发现 | `queue-core.ts:10-15`；`PrintPage.tsx:505-524` | 入队/后台探活或角标区分「待探活」；至少不要把它当确定可印 |
| P2 | 压测只覆盖了 `export_sheets` 与合成路径，没有覆盖主「导出 PDF」`export_pdf` 和直打 `buildPrintDocument` 的 20 页路径；压力脚本未入仓 | `PRINT-PHASE1-STRESS` §方法第 5 步；`/tmp/real-stress-result.json` 临时文件 | 把压测脚本入仓；补 `export_pdf` 与直打路径；明确报告结论只覆盖自由版面管线 |
| P2 | 报告写 `pytest 594 passed`，本次 593 passed + 1 skipped（qlmanage） | `PRINT-PHASE1-STRESS` §回归结果 | 注明「qlmanage 可用 594 passed；不可用 593 + 1 skip」，不要只写 594 |
| P3 | `.run/`（kernel.pid、日志）未加入 `.gitignore`，当前工作树 46 条状态 | `.gitignore`；`git status` | 加 `.run/`；不要把本机路径/日志带进提交 |
| P3 | 所有改动未 commit；`queue-context.tsx` 同时导出组件和 hook，Vite Fast Refresh 有 invalidate 警告 | `web/src/lib/print/queue-context.tsx:57,155`；`.run/web.log` | 拆分 hook/组件或接受开发态仅整页刷新；Phase 1 前至少打一个可回滚的提交 |
| P3 | `NotFoundPage`、`docs/UIUX.md`、`ANTBOX.md` §4.2/§7 未随打印中心入口/清场接口同步 | `App.tsx:15-44`；计划 §6 | 补入口与术语；避免文档与实现再次分裂 |

---

## 6. 对照 Phase 1 验收矩阵

| 计划门禁 | 本次判定 | 说明 |
|---|---|---|
| 20 页 A4@300dpi 连续送印与导出不卡死、无 `ImageBitmap` 泄漏 | **部分通过** | 开发态合成+真实图跑通，20/20 close、JS 堆不增长；但未走真实 `webContents.print`/系统打印；主 `export_pdf` 与直打路径未压测；原生峰值未测（见 P1-3） |
| 一键清空后 `staging` 与前端缓存均为 0 | **未通过** | staging 确实归零；`recent-batches` 新增一条含文件名/死句柄的记录；失败路径清 UI 且禁止重试（P0-1/P0-2） |
| Windows 实机打印机 100% 实际尺寸首测误差 ≤0.5mm | **未执行** | 本机无打印机、无 Windows 环境；报告已如实声明，不能替代门禁 |
| `PrintQueueProvider` / `PrintPage` 独立拖拽入队 / Shell 角标解耦 / HomePage & pending-import 接通 | **部分通过** | Provider、角标、Home/pending 入口通过；`PrintPage` 空态直接拖拽未落地（P2） |
| 废弃 `blobToDataUrl()`，改句柄直引与并发 ≤2 解码 | **通过** | 全仓零引用；两端并发均为 2 |
| ImageFix `groupId` 幂等同步 + 900s 过期重放 | **部分通过** | 幂等 upsert 有测试；但 `needs_review` 自动消失（P1-1），自由版面 900s 重放不可达（P1-2） |
| `export_sheets` 压缩参数化（计划 Phase 2 项，本轮提前落地） | **通过** | 4 条回归 + 真实图 142.6MiB → 27.15MiB |

---

## 7. 建议的下一步（按顺序）

1. **先修 P0-1 / P0-2**：清场失败不清 UI、提供重试；清场语义要么全局并清理所有工作区/最近批次，要么按批次句柄范围删除；`recent-batches` 持久化剥离 `filename` 与句柄，补「清场后 localStorage 不含 PII」的测试。
2. **再修 P1-1 / P1-2**：给队列加 `ackRevision`，让 `needs_review` 只能被显式刷新确认；修 `bitmapFromUrl` 的吞错与 `composePages` 的旧 URL 映射，补「过期后自由版面打印/导出仍成功」的测试。
3. **处理 P1-3 / P1-4 / P1-5**：按引用计数逐页 close 或降采样；把 `landscape` 接进 `export_pdf` 并补横版合同测试；Phase 3 前给 PDF 多页加显式提示或拒绝。
4. **补门禁**：有 Windows/打印机后执行 ≤0.5mm 实机测试；把 20 页压测脚本入仓，覆盖 `export_pdf` 与直打路径；修正报告 594/593+1 的数字。
5. **收尾**：`.run/` 入 `.gitignore`，先 commit 一个可回滚基线；再按需处理 P2 空态拖拽、低 DPI 提示、取消/进度与队列真源化。

---

## 附：本次审查的边界

- 未修改任何产品代码；只做阅读、跑门禁和一次性状态机复现（临时测试文件已删除）。
- 未在 Windows/真实打印机上验证；所有「出纸尺寸」结论仍以计划中的实机门禁为准。
- 压测数字来自 `docs/PRINT-PHASE1-STRESS-2026-12-03.md`，本次未在浏览器里重跑 20 页真实图。
