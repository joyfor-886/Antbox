# Phase 1 打印中心 20 页 A4@300dpi 压测报告

- 日期：2026-12-03 19:52 CST（合成图）/ 20:12 CST（真实图）
- 环境：macOS 开发态；Vite `127.0.0.1:5173`；内核 `127.0.0.1:26791`（`ok: true`, `ready: true`）
- 浏览器：合成图用内置 Chromium（视口 829×901）；真实图用本机 Google Chrome 158 headless + CDP
- 代码基线：当前未提交工作树（Phase 1 C 包完成后的状态）

## 结论

在开发态用真实浏览器完成了 **3 轮 × 20 页 A4@300dpi** 的合成 → 上传 → 打印文档 → PDF 导出 → 一键清空链路：

- 3 轮全部完成，无崩溃、无页面卡死；单轮总耗时约 **21.2s / 21.2s / 26.9s**。
- 每轮 **20/20 个源 `ImageBitmap` 都调用了 `close()`**；JS 堆在轮次结束后回到 16–22MB，没有随轮次增长。
- 第 3 轮加入 50ms 心跳计时，最大事件循环间隔 **87ms**，未出现秒级主线程冻结。
- 20 页打印文档 **5KB**，含 **20 个 `<img>`、0 个 `data:` URL、20 个 staged URL**。
- 20 页 PDF 导出 **2.13s**，输出 **5,512,016 字节**，PDF 头 `%PDF-1.4`，页数 20。
- 清场接口 **7–18ms** 返回；清场后内核 `staging.live_objects = 0`、`live_bytes = 0`。
- **真实图复测（20:12 CST）**：本机 20 张真实图片（44MB，短边 564 / 长边 4608）完成同一链路；20/20 成功，总 **5.08s**，PDF **27.15MiB / 20 页 / 1.91s**，清场 **8ms**。首跑先暴露了「20 页无损 PDF 142.6MiB 撞 128MiB 产物上限」，修复 `export_sheets` 压缩策略后复跑通过；详见下文「真实图复测」。

## 方法

用浏览器直接加载 Vite 提供的应用模块，复刻 `PrintPage.composePages` 的真实路径：

1. 生成 20 张 1080×2400 的合成源图，逐张 `createImageBitmap`；
2. 每页调用 `renderSheetBlob()`：A4 210×297mm、300dpi、单图元素；
3. 逐页调用 `kernelClient.uploadImage(blob, { module: "print" })`，拿 `sha256:` 句柄；
4. 用 20 个 staged URL 调 `buildPrintDocument()`，检查 DOM 中是否残留 `data:`；
5. 用 20 个句柄调 `toolbox.imagefix.export_sheets@1.0`，生成并下载 PDF 核对页数与字节；
6. 调 `kernelClient.purgeStaging()`，再读 `/api/status` 核对暂存归零。

第 1、2 轮为连续两批 20 页；第 3 轮额外加 50ms `setInterval` 心跳，记录最大间隔，并在结束后清场。

## 结果

### 三轮汇总

| 轮次 | 总耗时 | 合成耗时 | 上传耗时 | 单页体积 | JS 堆 start/peak/end | Bitmap close | 清场前 staging | 清场后 |
|---|---:|---:|---:|---:|---|---:|---|---|
| 1 | 21.2s | 20.96s | 0.23s | 138–145KB | 17 / 17 / 16MB | 20/20 | 21 对象 / 2.91MiB | 0 / 0 |
| 2 | 21.2s | 20.97s | 0.23s | 最大 147KB | 22 / 22 / 16MB | 20/20 | 42 对象 / 10.97MiB | 0 / 0 |
| 3 | 26.9s | 26.68s | 0.22s | 合计 2.82MiB | 16 / 16 / 16MB | 20/20 | 20 对象 / 2.82MiB | 0 / 0 |

说明：第 2 轮清场前的 42 个对象包含第 1 轮 20 页、第 2 轮 20 页、单页试跑和一份 PDF 结果；第 3 轮是独立一轮。单页体积约为 138–147KB，合成图是低熵测试图，真实照片会更大。

### 打印文档与 PDF

| 指标 | 结果 |
|---|---:|
| `buildPrintDocument` 耗时 | <1ms |
| HTML 体积 | 5KB |
| `<img>` 数量 | 20 |
| `data:` URL 数量 | 0 |
| `api/staged` URL 数量 | 20 |
| PDF 导出耗时 | 2,130ms |
| PDF 体积 | 5,512,016 字节 |
| PDF 页数 | 20 |
| PDF 头 | `%PDF-1.4` |

### 清场

- 第 3 轮清场前：20 个对象 / 2,954,268 字节；
- `purgeStaging()`：7ms，`ok: true`；
- 清场后：`live_objects = 0`、`live_bytes = 0`。

## 真实图复测（2026-12-03 20:12 CST）

### 素材与环境

- 从仓库现有真实素材中选 20 张，复制到 `web/public/__stress-real/`（测后删除）：8 张 PNG（`samples/real/dewarpnet_*` / `docunet_*`）+ 12 张 JPG（`samples/real/pagedewarp_*` + `_samples/untraceable/course_notes_*` / `own_img*`）。
- 总计 44MB；尺寸 577×564 至 3456×4608；含文档扫描、透视/弯曲样张、课程笔记与生活照，不是低熵合成图。
- 浏览器为**本机 Google Chrome 158.0.8127.91**（headless + CDP 独立进程），Vite `127.0.0.1:5173`，内核 `127.0.0.1:26791`。
- 本机内置浏览器在首次长任务上返回 `EXECUTION_UNCERTAIN`；为避免不确定标签页影响结果，真实图复测改用独立 Chrome 进程，但仍在本机同一套应用模块与内核上跑。

### 结果

| 指标 | 结果 |
|---|---:|
| 20 页总耗时 | 5,076ms |
| 合成合计 | 1,212ms（单页平均 61ms，44–86ms） |
| 上传合计 | 384ms（单页平均 19ms，12–26ms） |
| 20 页整版图 | 25,896,346 字节（24.70MiB）；单页 570KB–1.91MiB |
| `ImageBitmap` | 创建 20 / 显式 close 20 |
| JS 堆（`performance.memory`） | 起始 14.64MB；close 后 13.26MB；峰值 72.17MB（PDF 读取 27MiB ArrayBuffer 阶段） |
| 强制 GC 后（CDP） | JS heap 5.38MB；backingStorage 36.53MB |
| 打印文档 | 5,384 字节；20 `<img>`；0 `data:`；20 staged；加载+解码 348ms；最大解码并发 2；失败 0 页 |
| PDF | 28,471,647 字节（27.15MiB）；20 页；1,907ms；`%PDF-1.4`；18 页 DCTDecode + 2 页 FlateDecode |
| PDF 压缩策略 | `compression: auto`；`fallback: false`；第 14/15 页判为线稿走 Flate，其余 18 页走照片 DCT |
| staging（合成后） | 20 对象 / 25,896,346 字节 |
| staging（PDF 后） | 21 对象 / 54,367,993 字节 |
| 清场 | 8ms；`live_objects = 0`、`live_bytes = 0` |

逐页原始数据（每页 `composeMs` / `uploadMs` / `blobBytes` / 句柄）保存在本机 `/tmp/real-stress-result.json`（临时文件，不纳入仓库）；本轮实测 `composePages` 路径没有把 20 页整版图拼成 data URL，staged URL 20/20，打印文档只有 5KB。

### 首跑暴露的阻断项与修复

首跑 20/20 合成、上传、打印文档都成功，但 `export_sheets` 仍按原来的 `lossless=True` 把 20 页 A4@300dpi 整版图写成 FlateDecode，产出 **142.6MiB**，撞上内核 `128MiB` 产物上限，任务返回 413。这不是测试脚本问题，是 Phase 1 §3.3-3「`export_sheets` 编码参数化」没有落地。

修复落在 `kernel/capabilities/imagefix.py`：

1. `export_sheets` 新增 `compression: "auto" | "photo" | "lossless"`（默认 `auto`；也接受放在 `layout` 里）。
2. `auto` 先按页抽样判断：色度高、墨量大或量化灰阶多 → 照片 DCTDecode q95；纯线稿 → FlateDecode。实测 20 页中 18 页走照片、2 页走线稿。
3. 批量编码流超过 **120MiB 软限**时，整批回退到照片编码；仍超限再降到 q90。显式 `lossless` 不偷偷降质，仍由 128MiB 上限如实报错。
4. `PrintPage` 的自由版面导出显式传 `compression: "auto"`；普通打印文档路径不变。

回归：`kernel/tests/test_capabilities_imagefix.py` 新增 4 条（显式 photo、auto 内容判定、120MiB 兜底、非法 compression）；当轮全量 `pytest` **593 passed**（后续加入宿主清场回归后为 **594 passed**）。

### 泄漏判据

- 20 个源 `ImageBitmap` 在 20 页全部画完后统一 close，计数 20/20；close 后 JS 堆从 14.64MB 回到 13.26MB。
- PDF 阶段峰值 72.17MB 来自 27MiB PDF ArrayBuffer 与解码副本，不是 bitmap 累积；CDP 强制 GC 后 JS heap 5.38MB、backingStorage 36.53MB，未出现随页数线性增长。
- `performance.measureUserAgentSpecificMemory()` 在当前页面不可用；原生 `ImageBitmap` 占用仍不能单独读出，本报告以「创建/关闭计数 + 堆 + 无崩溃 + 20 页全部完成」作为判据。

## 宿主模式清场补齐（2026-12-03 20:20 CST）

Phase 1 之前剩下的宿主缺口是：`AntMateHostTransport.purgeStaging()` 直接返回 `capability_not_registered`，M4 宿主没有页面直连 URL 的通道，一键清空只能转发能力名。

本次补齐：

- `kernel/capabilities/__init__.py` 新增并登记 `toolbox.staging.purge@1`，与 `POST /api/staging/purge` 共用 `Staging.purge()`；清场后同步失效 `/api/status` 的 5s 缓存。
- `web/src/lib/kernel-client.ts` 的宿主传输改为 `invoke('toolbox.staging.purge@1', {})`；开发态仍走 `POST /api/staging/purge`。
- 新增 `kernel/tests/test_capabilities_registry.py` 清场能力回归，以及 `web/src/lib/kernel-client.test.ts` 宿主转发契约回归；`npm test` 已接入该测试。
- 内核重启后实测：上传 3,339,770 字节真实 PNG，调用 `toolbox.staging.purge@1` 返回 `removed=1`、`freed_bytes=3,339,770`、`elapsed_ms=0.6`；随后 `/api/status` 为 `live_objects=0`、`live_bytes=0`。

回归结果：

- `pytest`：**594 passed**
- web：`typecheck`、`npm test`、`check:copy`、`build` 全绿
- 未 commit

## 判定

- **20 页连续合成、上传、打印文档生成、PDF 导出未卡死，通过开发态门禁。**
- **20/20 `ImageBitmap` 主动释放，JS 堆无累积增长，未发现明显泄漏迹象。**
- **一键清空后 staging 归零，通过。**
- **宿主模式清场能力已补齐**：`toolbox.staging.purge@1` 已登记、宿主传输已转发、端到端清场实测归零。
- **真实图复测通过**：20 张本机真实图片、单页最大约 1.91MiB，PDF 27.15MiB，清场 8ms；同时验证了 18 页照片 + 2 页线稿的混合编码。
- **本轮验收范围按用户确认收敛为软件链路**：本机无打印机，真实送印不纳入本轮；物理出纸尺寸不在本轮结论内。
- 合成图单页只有约 145KB，不能替代大图上限测试；真实图复测已补上这一课，并实际撞出/修掉了 128MiB 边界。

## 未覆盖 / 限制

- 按用户 2026-12-03 确认，本机没有打印机，**本轮不测真实送印**；`webContents.print` / 系统打印对话框 / 驱动纸张映射留待有硬件时补测。
- Windows 实机 100% 尺寸 ≤0.5mm 仍未验收：当前没有 Windows 可见环境；本次只验证了应用层与内核链路，不能替代 Windows 驱动实测。
- 真实图复测用独立 Chrome 进程，不是内置浏览器；内置浏览器首次长任务返回 `EXECUTION_UNCERTAIN`，不确定标签页未再操作。
- `performance.memory` 是量化值，且 `measureUserAgentSpecificMemory()` 在当前页面不可用；无法单独读出原生 `ImageBitmap` 占用。本报告以“创建/关闭计数 + JS 堆 + 无崩溃 + 心跳间隔”作为泄漏判据，不是原生内存快照。
- 未覆盖 `PrintPage` 的 UI 级点击/自由排版交互；本次直接调用与 `composePages` 相同的模块路径，验证的是管线本身。清场验证到内核 staging 归零；队列/工作区的 UI 清空仍由既有单测覆盖。
