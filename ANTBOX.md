# 蚂蚁工具箱（AntBox）· 产品与内核契约

> 本文是产品、接口与治理的唯一技术契约。**代码是唯一真源**，本文只描述现行行为。
> 最后校对：2026-12-03。改代码必须同 PR 改对应章节；不要在这里记录历史争论。
> UI/UX 底线见 `docs/UIUX.md`；第三方许可见 `docs/THIRD_PARTY_NOTICES.md`。

## 1. 产品定位与边界

蚂蚁工具箱是面向图文快印店 / 社区文印店的本地桌面工具，包含四个工作面和一个输出面（5 个侧栏入口）：

| 工作面 | 路由 | 干什么 |
|---|---|---|
| 工作台（首页） | `/` | 快速开始按钮（拖入即开工）+ 收件箱（文件夹监听）+ 最近批次 + 本机状态 |
| 证件照 | `/toolbox/idphoto` | 抠图换底、取景、模糊预检、本地模型放大 |
| 图片矫正 | `/toolbox/imagefix` | 拍照 / 截图 → 找边校正 → 增强 / 拉直 → 手写擦除 → 打印 / 导出 |
| 批量套打 | `/toolbox/batch` | 模板底图 + 名单 / 照片 → 载入点绑定 → 拼版 → PDF / 打印 |
| 打印 / 导出 | `/toolbox/print` | 图片矫正的送印与 PDF 导出 |

**不做**：账号、云同步、协作、团队；判题、题库、题目切分；移动端；读微信本地数据库；按次计费的云端模型或 OCR。

**端侧底线**：模型全部本地跑，产品路径不得出现任何外发模型请求；`AzureExecutionProvider` 一类云端 provider 在 `kernel/shared/inference.py` 中拉黑。

## 2. 用户价值与完成标准

店员在微信里收到家长发来的试卷或照片 → 存进本地 → 批量导入 → 拿到页面正、灰底去净、题干完整、手写答案已擦净的可打印件 → 当场打印。

**完成判据是打印出来的纸**，不是界面预览。预览与输出必须走同一渲染管线。失败定义比“没做好”更严重：裁切切掉题干、擦除擦掉印刷内容都不可接受。`宁可少擦，不可误擦` 是第一排序原则。

## 3. 主工作流

### 3.1 图片矫正

```
导入 / 收件监视 → [可选] 有效性评估 → 找边 + 透视校正
  → 彩色 / 黑白判定 → 分路增强 → 文本行 / UVDoc 拉直
  → [可选] 手写擦除 → 质检 → 版面归一 → PDF / 打印
```

矫正是可选的：导入后可以关闭「自动矫正」直接使用原图，已有页也可「全部用原图」；
原图以 raw 成品参与打印 / 导出，不强制先校正。

几何与色彩增强是两个独立步骤：不裁切的原图也可以直接做色彩增强，
增强后的原图同样可打印 / 导出；校正后按当前增强档重出增强层。

每一步都可能落到 `需人工确认`；它是需要人看的终态，但不阻断打印 / 导出。界面必须把未确认页标出来。

### 3.2 证件照

```
导入 → 人脸度量（YuNet）→ 抠图（MODNet / BiRefNet-lite）
  → 取景母版 → 浏览器端缩放 / 平移 / 旋转 → 换底 → 出片（300dpi + EXIF）
```

模糊预检只抓分辨率不足、糊、噪点三类硬失败，不输出 0–100 评分。高清重绘只使用用户在本机安装的模型（BYOM），内核不内置、不下载。

### 3.3 批量套打

```
模板底图 → 载入点识别 / 标签 OCR → 字段绑定
  → 名单 + 照片匹配 → 拼版 → 整版 PDF / 打印
```

载入点与标签建议只回建议，不自动改模板；拼版在浏览器侧完成，内核只写 PDF 壳，不拉伸、不加边距。

## 4. 能力清单与调用契约

### 4.1 命名

| 项 | 值 |
|---|---|
| 英文名 | **AntBox**（中文名：蚂蚁工具箱） |
| 内核目录 / 进程名 | `anttoolbox` / `anttoolbox-kernel`（内部标识，暂不改名） |
| 内核监听 | `127.0.0.1:26791`，只绑回环；绑不上明确失败退出，不静默换端口 |
| 权限前缀 | `toolbox:*`（RBAC 侧，形态 `module:action`） |
| 能力名 | `name@version` 点分，例如 `toolbox.imagefix.detect@1.0` |
| Web 命名 | 页面 `*Page.tsx`；共享 UI 在 `web/src/ui/`；CSS 前缀 `ab-` |

### 4.2 承载形态与传输

- 内核：纯 Python 标准库 `ThreadingHTTPServer`，没有 FastAPI / Flask。
- Web：Vite + React 19，开发态直连 `127.0.0.1:26791`。
- 桌面：Electron 是本地演示壳，不是门店正式宿主；正式链路仍是 Windows 上的 AntMate 宿主，接入延到 M4。
- 大图只传引用：`POST /api/images` 返回 `sha256:<64hex>` 句柄；能力调用只带句柄，不内联像素。
- 业务错误走 HTTP 200 + `{ok:false, error:{...}}`；4xx / 5xx 只留给真正的传输级错误，因为 `web/src/lib/kernel-client.ts` 在 `!res.ok` 时会丢掉响应体。

端点：

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/status` | 版本、权重、provider、能力、格式、暂存、问题 |
| POST | `/api/images` | multipart 上传图片，返回图像句柄 |
| POST | `/api/v1/tasks` | `{capability, input}` 调能力 |
| GET | `/api/models` | 本地模型库（catalog + 安装态） |
| POST | `/api/models/install` | 安装 catalog 模型或自定义 ONNX |
| POST | `/api/models/remove` | 删除用户模型 |
| GET | `/api/staged/<sha256>` | 读取暂存图片 |
| GET | `/api/routes` | 列出内核已注册的 HTTP 路由（与 `/api/status.routes` 同源） |
| POST | `/api/staging/purge` | 暂存区一键彻底删除（`sweep(all=True)`）；与 `toolbox.staging.purge@1` 同一实现 |

限制：单文件上传 32 MiB；单件模型 512 MiB；暂存 TTL 900s 滑动，总寿命上限 24h，最多 512 件 / 512 MiB；暂存目录默认在系统临时目录，可用 `ANTTOOLBOX_STAGING_DIR` 改。

### 4.3 状态端点

`GET /api/status` 必须回答：

- `kernel`：版本、Python、平台、是否冻结。
- `weights` / `missing` / `weight_dirs`：每件权重是否就绪、缺了该放哪儿、为什么需要。
- `weight_provenance` / `algo_freeze`：溯源与算法常量核对，问题进 `problems`。
- `inference.plan`：provider 档位、是否降级、降级原因。
- `capabilities`：能力名、版本、状态、输入形状、权重依赖。
- `image_formats`：PDF / HEIC 可用性与说明。
- `staging`：暂存目录、TTL、单件上限。
- `offline`：`outbound_allowed=false` 与云端 provider 黑名单。
- `error_codes` / `routes` / `problems` / `checked_at`。
- `layout`（`paths.describe()` 的路径布局自检）与 `ui_free`（内核是否加载了 UI 框架；违反「内核不得 import UI 框架」时为 `false`）。
- 运维补充字段：`ready` / `serving` / `cors` / `capability_count`；消费方不得依赖上面未列出的字段存在。

### 4.4 错误码纪律

错误码区分“算法判不出来”与“程序坏了”：

| 域 | 错误码 |
|---|---|
| algorithm | `EDGE_NOT_FOUND`、`NEEDS_REVIEW`、`FACE_NOT_FOUND`、`PERSON_NOT_FOUND`、`IMAGE_UNREADABLE`、`IMAGE_TOO_LARGE` |
| setup | `WEIGHT_MISSING`、`DEPENDENCY_MISSING` |
| runtime | `PROVIDER_FALLBACK`、`INFER_FAILED`、`SERVER_BUSY` |
| policy | `PRINT_BLOCKED`（历史码，不用于打印门禁） |
| transport | `BAD_REQUEST`、`NOT_FOUND`、`HANDLE_NOT_FOUND`、`METHOD_NOT_ALLOWED`、`PAYLOAD_TOO_LARGE`、`UNSUPPORTED_MEDIA_TYPE`、`CAPABILITY_NOT_REGISTERED`、`CAPABILITY_NOT_IMPLEMENTED`、`ORIGIN_DENIED` |
| internal | `INTERNAL_ERROR`、`BIND_FAILED` |

### 4.5 已裁定口径（D-1…D-4）

- **D-1 分辨率口径**：`imageio.PrintEstimate` 同时给 `printable_dpi`（旧口径）与 `conservative_dpi`（几何口径）；界面主数字与验收一律用 `conservative_dpi`，按最差那页算。
- **D-2 默认 provider**：全局默认 `cpu`；调用方可显式传 `prefer=gpu/auto`。证件照回归基线在 CPU 上录，默认不得改回 `auto`；图片矫正可显式请求 `auto`，但降级必须在 `/api/status` 可见。`AzureExecutionProvider` 永久拉黑。
- **D-3 PDF 与 HEIC**：`pypdfium2` 随包，PDF 可读；`pillow-heif` 二进制 wheel 按 GPLv2 处理，**不随包**，缺依赖时给“装包 / 改存 JPG”两条路。HEIC 缺失不进 `problems`，只写在 `image_formats.notes`。
- **D-4 torch 与拉直**：默认包不带 torch；UVDoc 走 `uvdoc_best_model.onnx` + onnxruntime，不带 torch 也能拉直。`.pkl` + torch 只服务开发机回退，`ANTTOOLBOX_PACK_TORCH=1` 才带。

## 5. 核心能力入参

能力名与状态以 `toolbox.kernel.status@1` / `GET /api/status` 为准。当前在册：

| 模块 | 能力 | 状态 | 用途 |
|---|---|---|---|
| batch | `toolbox.batch.detect_slots@1` | ready | 底图载入点识别 + 类别 / 列 / 字体建议 |
| batch | `toolbox.batch.detect_labels@1` | ready | 底图标签 OCR + 列绑定 + 字体字号建议 |
| imagefix | `toolbox.imagefix.detect@1.0` | ready | 找边 + 四角检出 + 几何自检 |
| imagefix | `toolbox.imagefix.detect_blank@1.0` | ready | 空白页检测（空白 / 疑似 / 内容三态） |
| imagefix | `toolbox.imagefix.detect_orientation@1.0` | ready | 0°/180° 方向检测（只回建议） |
| imagefix | `toolbox.imagefix.rectify@1.0` | ready | 透视校正，自带 2mm 安全边 |
| imagefix | `toolbox.imagefix.classify_enhance@1.0` | ready | 彩色 / 黑白判定 + 分路增强 |
| imagefix | `toolbox.imagefix.dewarp@1.0` | ready | 文本行 / UVDoc 弯曲拉直 |
| imagefix | `toolbox.imagefix.detect_curves@1.0` | ready | 曲边自动识别（贝塞尔初值） |
| imagefix | `toolbox.imagefix.snap_curves@1.0` | ready | 曲边吸附到真纸边（只读） |
| imagefix | `toolbox.imagefix.dewarp_curves@1.0` | ready | 手动曲边拉直（Coons） |
| imagefix | `toolbox.imagefix.split_spread@1.0` | ready | 书籍双页自动找中缝拆页，两半各自展平 |
| imagefix | `toolbox.imagefix.erase_handwriting@1.0` | ready | 半自动手写擦除（笔刷 / 恢复 / 指印模式 / NS 填补） |
| imagefix | `toolbox.imagefix.export_pdf@1.0` | ready | 版面归一 + 标准纸（A3–A6/B5/B6/16K/Letter/Legal/4×6/SRA3）或自定义尺寸 PDF；边距 0–30mm、文件缩放 25–200% |
| imagefix | `toolbox.imagefix.export_sheets@1.0` | ready | 自定义纸张整版 PDF（拼版后入） |
| imagefix | `toolbox.imagefix.scan@1` | not_implemented | 整页流水线编排 |
| idphoto | `toolbox.idphoto.detect_face@1` | ready | YuNet 人脸框 + 5 关键点 |
| idphoto | `toolbox.idphoto.matting@1` | ready | 抠图出 alpha |
| idphoto | `toolbox.idphoto.prepare@1` | ready | 取景母版（全分辨率 RGBA + 头部几何） |
| idphoto | `toolbox.idphoto.preflight@1` | ready | 出片前体检 |
| idphoto | `toolbox.idphoto.blur_check@1` | ready | 模糊预检（三类硬失败，不评分） |
| idphoto | `toolbox.idphoto.compose@1` | ready | 按头高 / 留白取景出片 |
| idphoto | `toolbox.idphoto.swap_bg@1` | ready | 换底色（纯色 / 渐变 / 透明） |
| idphoto | `toolbox.idphoto.fit_size@1` | ready | 按目标文件大小重压 |
| idphoto | `toolbox.idphoto.upscale@1` | ready | 本地模型高清重绘（ONNX / BYOM） |
| idphoto | `toolbox.idphoto.generative_repair@1` | not_implemented | 生成式精修实验桩 |
| kernel | `toolbox.kernel.status@1` | ready | 内核状态；与 `/api/status` 同一份报告 |
| kernel | `toolbox.staging.purge@1` | ready | 暂存区一键彻底删除；与 `POST /api/staging/purge` 同一实现，供宿主转发 |

核心入参：

- `imagefix.detect`：`{image, model: "auto"|"classical"|"docquadnet256"}`；返回四角、置信度、`quad_source` / `quad_model`。
- `imagefix.rectify`：`{image, quad: [[x,y]×4], paper: "auto"|"a4"}`；判疑照出成品但带 `NEEDS_REVIEW`。
- `imagefix.classify_enhance`：`{image, mode: "auto"|"color"|"gray"|"bw"|"stamp_bw"|"white"|"shadow"|"contrast", params?: {shadow,contrast,white,bw}}`。
- `imagefix.dewarp`：`{image, quad?, method: "auto"|"text"|"uvdoc", cropped?, paper, model?}`；`model` 缺省或 `default` 用内置 UVDoc，自定义 id 走已安装的合规展平模型。
- `imagefix.dewarp_curves`：`{image, curves, folds?, paper?, spatial?, dewarp?, model?}`；`spatial=true` 或次级 dewarp 使用同一 `model` 选择。
- `imagefix.erase_handwriting`：`{image, mode?: "manual"|"color_ink"|"auto_ai", brush?: [{points, radius}], restore?: 同格式, avoid_printed_lines?}`。
- `imagefix.export_pdf`：`{images: [句柄…], layout: {paper, margin_mm, fit, filename?}}`。
- `batch.detect_slots` / `detect_labels`：`{image, columns?: [列名…]}`；只回建议，不改模板。
- `idphoto.prepare`：`{image, model?, post?, shrink?, dpi?, size?}`；返回母版句柄 + 头部几何。
- `idphoto.upscale`：`{image, model, outscale: 2|4}`；模型由用户安装。

## 6. 裁定合同（C-1…C-5）

- **C-1 打印 / 导出**：入口始终可用；任一页 `需人工确认` 时只显示页级状态和常驻提示，**不弹二次确认、不禁用、不阻断**。有跳过页时用页内非模态的“再点一次”，不弹 `window.confirm`。实现见 `web/src/pages/PrintPage.tsx`。
- **C-2 手写擦除**：涂抹笔刷 + 恢复笔刷 + 单页撤销 + 擦除前后分别导出 + 原图不覆盖；填补引擎为非墨纸底场重建 + 默认开启印刷线保护（`avoid_printed_lines` 默认 `true`，关掉后手写残留降到 4.0% 但印刷线会出现约 9 处断口），并支持免模型红蓝批注光谱消元（`color_ink`）、指印擦除（`fingers`）与可选本地模型自动去手写（`auto_ai`），不训练，SAM2 未接。实现见 `kernel/engine/imagefix/erase.py`、`web/src/ui/EraseEditor.tsx`。
- **C-3 彩色内容保护**：彩色 / 黑白判定用色调分布 + 高饱和像素占比，置信度低时按彩色处理；淡黄 / 淡蓝底纹、彩色边框、彩色表格线属于印刷内容，禁止当灰底抹除。彩色打印要给耗材提示。实现见 `kernel/engine/imagefix/color.py`。
- **C-4 找边不训练**：几何自检与置信度无关；判疑一律转人工确认，不硬给结果。拖四角是主交互，不是异常分支。DocQuadNet-256 只给四角初值，过自检且无结构硬伤才采用，否则回经典档；`quad_source` / `quad_model` 必须写清。实现见 `kernel/engine/imagefix/geometry.py`、`kernel/engine/imagefix/quadmodel.py`。
- **C-5 同卷差分不做**：门店没有空白电子原卷，配准差分这条捷径已排除，不再提。擦除仍按 C-2 的半自动档做。

## 7. 数据与隐私

- 试卷含学生姓名 / 学号 / 班级 / 成绩，未成年人信息按《个人信息保护法》处理；产品不得存在向外部模型服务发起请求的代码路径。
- 原图永不覆盖：上传只存副本，删除只动暂存区。暂存区 `sweep(all=True)` / `purge()` 可一键清空。
- 暂存区默认落在系统临时目录，不进仓库；TTL 与配额见 §4.2。
- 门店真实样张与任何 `kernel/tests/actual/` 下的内容都不进版本库、不转发；仓库内样张只保留可溯源资产，许可见 `docs/THIRD_PARTY_NOTICES.md`。
- 用户安装的模型在 `kernel/models/user/<id>/`，与内核自带权重分开；`model.json` 是安装态唯一真源。
- 首页「收件箱」只监听用户显式选择的本地文件夹（Chromium File System Access），文件在本机读取、不上传；不读取微信本地数据；监听仅在应用打开期间生效。

## 8. 模型与许可

### 8.1 权重溯源

每份随包或 catalog 可安装权重旁边必须有 `<文件>.provenance.json`，字段至少包含：`name / source / sourceRevision / sourceModelSha256 / onnxSha256 / license / licenseFile / usage`。缺溯源文件会进 `/api/status` 的 `problems`，不要当“只是少个文件”。用户自备权重不新增随包 provenance，安装记录写入该模型目录的 `model.json`。

### 8.2 判定口径

- 代码许可与权重许可**分开**核实，读 LICENSE / 模型卡正文，不认 README 徽章，不认第三方转述。
- 只允许三值：`CLEAN`（授予明确）、`UNVERIFIED`（读不到授权）、`VETOED`（明确禁止）。`UNVERIFIED` 不等于可用。该三值口径适用于 `<文件>.provenance.json` 的 `license`；`kernel/models/catalog.json` 是另一套字段——`license` 记许可名、`commercialUse` 才是裁决，两者不可混读（见 `docs/THIRD_PARTY_NOTICES.md` §2）。
- 新增权重先补溯源，再进 `pack/assemble.py` 的 `MANIFEST`；不要先装上再补手续。

### 8.3 禁止清单

DocAligner 三枚找边权重、RetinaFace-ResNet50、RVM、LaMa、`pillow-heif` 均按禁止 / 不随包处理；具体理由与证据见 `docs/THIRD_PARTY_NOTICES.md`。**不许把 DocAligner 找回来，也不许下载“等价替代”。**

### 8.4 用户自备文档展平模型（BYOM）

- 自定义安装只支持 `upscale`（2× / 4×）与 `doc-dewarp`；默认仍用内置 UVDoc，壳不下载、不镜像文档展平权重。
- `doc-dewarp` 使用 `uvdoc-grid-v1` 适配器：单文件 ONNX，输入为 float32 `[1,3,H,W]` RGB，输出为 float32 `[1,2,Gh,Gw]` 的 `[-1,1]` 归一化采样网格。安装时由 ONNX Runtime 校验输入输出契约并记录尺寸，不兼容文件直接拒绝。
- 安装必须填写商用许可、来源链接或来源说明，并显式确认商业使用；书面商用授权还需授权说明。接受 MIT、Apache-2.0、BSD-2-Clause、BSD-3-Clause、CC0-1.0 或 `commercial-written`。这是用户声明，不代替独立法律核查；免责声明不代替授权。
- 模型元数据记录文件名、SHA256、适配器、输入尺寸、许可、来源、确认时间。每次解析检查路径与安装记录；自定义展平推理前复核 SHA256，文件变化即停止使用。
- 自定义模型仍必须先完成裁边 / 四角校正；边未检出时不推理。推理失败返回 `PROVIDER_FALLBACK`，不静默换成内置模型或文本行档；默认模型的既有降级行为不变。
- 受限权重不得进入 catalog、下载流程、安装包或分发目录。前端按页保存实际模型 id / 名称与是否使用，恢复批次和重导出时沿用各页模型；模型被移除后新页选择回到默认，旧页重放会明确失败。
- 成功响应带 `model` / `model_name` / `model_used`，调用方必须如实显示，不得把几何兜底称为模型展平。

## 9. 打包与交付

### 9.1 内核绿色包

只在 Windows x64 + Python 3.13 上出交付包；PyInstaller 不能跨平台编译，macOS 上只能证明 spec 不炸。

```bat
py -3.13 -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
.venv\Scripts\pyinstaller.exe pack\anttoolbox-kernel.spec --noconfirm
.venv\Scripts\python.exe pack\assemble.py
```

- 入口是 HTTP 服务：无参数 = 起服务，`--json-status` = 打一份状态后退出。
- 权重永远在 exe 旁边，不在 exe / `_internal` 里；清单以 `pack/assemble.py` 的 `MANIFEST` 为准。
- 缺可选权重只降级，不拦构建；`BANNED` 里的文件出现在任何位置都会被删除，写进清单会中止构建。
- 默认包不带 torch；UVDoc 走 ONNX；`pillow-heif` 不在依赖里。

### 9.2 Electron 演示壳

Electron 只用于 Mac / Windows 本地双击试用，不是门店正式交付。打包前先构建 Web 与内核，再把 `web/dist` 与内核产物放进 `desktop/build-win/`（Windows）或 `desktop/build/`（macOS），最后：

```bash
npm --prefix desktop run dist:win
```

NSIS 安装器为 per-user、不请求管理员权限；Windows 壳保留无边框 + 三色圆点 + 系统边缘缩放。

## 10. 实施架构

```text
anttoolbox/
├─ kernel/
│  ├─ api/           HTTP、来源门禁、multipart、暂存、错误信封
│  ├─ capabilities/  idphoto / imagefix / batch / generative / kernel
│  ├─ engine/
│  │  ├─ idphoto/    人脸、抠图、取景、模糊预检
│  │  ├─ imagefix/    找边、几何、增强、拉直、擦除
│  │  └─ batch/      载入点、标签 OCR、字体匹配
│  ├─ shared/        paths / inference / imageio / naming / pdf / printing / model_registry
│  ├─ models/        权重外置；idphoto/、imagefix/、user/ 与 catalog.json
│  ├─ cli/           命令行入口，可脱离 HTTP 跑
│  └─ tests/
├─ web/src/
│  ├─ pages/         HomePage / ImageFixPage / IdPhotoPage / PrintPage / BatchPage
│  ├─ ui/            Shell / Topbar / Panes / Button / 编辑器等共享 UI
│  ├─ lib/           kernel-client、imagefix / idphoto / batch 状态与契约
│  └─ styles/        app.css（原型生成）+ shell.css + base-reset.css
├─ pack/             PyInstaller spec 与 assemble.py
├─ desktop/          Electron 演示壳
├─ samples/          可溯源样张与批量套打夹具
└─ docs/             UIUX.md、THIRD_PARTY_NOTICES.md、MODEL-LIBRARY.md、
                     PRINT-CENTER-PLAN.md、print-size-contract.json、
                     REVIEW-*.md 与 PRINT-PHASE1-STRESS-*.md（评审记录）
```

约定：内核不建 `pyproject.toml`、不建 `kernel/src/`、不建 Makefile、不加 CI；内核不得 import 任何 UI 框架；除根级入口（`README.md` / `ANTBOX.md` / `PRODUCT.md` / `DESIGN.md`）与 `docs/` 外不新增根级专题文档。

## 11. 分阶段实施

| 阶段 | 内容 | 出口条件 |
|---|---|---|
| M-1 | 工程合并：冻结基线 → 建仓库 → 迁算法 → 抽 shared → 空壳 → 打包 → Web 空页 | 算法基线零回归；`/api/status` 应答；Web 页可达 |
| M0 | 导入 + 找边校正 + A4 PDF | 10 张真实样本导出正、平、清的 PDF |
| M1 | 增强 + 方向纠正 + 多页批量 + 手动兜底 | 找边、校正、增强、多页、手动兜底五项达标 |
| M2 | 手写擦除 v1（半自动） | 下划线断口 ≤1 处/页；断口能被恢复笔刷补回；手写残留 ≤10%（代理集）。能力已 ready，真实目标样张定量验收仍需补 |
| M3 | 质检门控 + 遮挡修补 | §12 验收项全项 |
| M4 | 打包分发 + 打印预设 + 拼版 | 门店实际使用 3 天无阻塞；Windows 冻结包必须在 Windows 上验证 |

## 12. 验收场景

逐项给数据，不接受“看起来可以”。核心几条：

- 找边成功率 ≥95%，失败页 100% 被正确标记，无一例静默输出歪斜结果。
- 安全边 ≥2mm，无页切到题干、页码、装订线。
- 手写擦除误擦率 ≤1%、残留率 ≤10%；恢复笔刷救回 ≥95%。
- 断网跑完找边 → 校正 → 增强 → 导出 → 打印；抓包验证零外部模型请求。
- 无独显机器能跑完；不得因缺独显直接不可用。
- 存在 `需人工确认` 页时打印 / 导出仍可用，界面必须显示待确认提示。
- 证件照模块零回归。

§12 的“误擦率 ≤1%”是最终产品目标；§11 M2 的“断口 ≤1 处/页”是工程代理指标，两者层级不同，不要互相顶替。

## 13. 当前事实与限制

- 四个工作面与打印 / 导出均已落地；内核能力见 §5。
- 未实现：`toolbox.imagefix.scan@1`（整页流水线编排）、`toolbox.idphoto.generative_repair@1`（生成式实验桩，默认关闭）。
- 批量套打标签 OCR 依赖可选 `rapidocr-onnxruntime`：缺包时几何载入点照常，labels 为空并 warning；macOS 可回退系统 Vision，Windows 没有系统 OCR 回退。默认包不随带 OCR 权重。
- HEIC 默认不支持；PDF 默认支持。缺失时 `/api/status` 的 `image_formats` 会如实说明。
- 默认 UVDoc 拉直依赖可选权重；缺权重时只用文本行拉直或原样返回，不报错。用户显式选择的自定义展平模型不套用此降级，失败必须可见且不替换模型。
- 正文倾斜纠偏只在 0.3°–5°、行间角度 MAD ≤0.7° 时执行；不满足时如实不转，原因写进返回。
- 图片矫正是可选流程：页面提供「自动矫正」开关和「全部用原图」；用户可不矫正直接输出原图。
- 色彩增强不依赖几何校正：原图页也能选择增强档并「应用增强到当前页」。
- 空白页检测为三态：三项判据都低于低阈值才判「空白」，高于高阈值判「内容」，中间判「疑似」（默认按内容处理，只提示人工确认）。误判可点「仍按内容处理」重跑；阈值用 `tools/calibrate_blank.py` 在本地标注样张上复核，门店样张不进仓库。翻正是手动 180°；方向检测用关闭角度分类器的 RapidOCR 对 0°/180° 各识别一次，只给建议，人工确认后才翻；缺 rapidocr-onnxruntime 时如实提示安装。
- 双面计数支持「交错」与「两遍扫描（背面倒序 / 正序）」；两遍模式必须先点「按两遍重排」把 f1..fn,b… 重排成 f1,b1,f2,b2… 再打印，重排可撤销。
- 擦除质量指标尚未在“印刷题干 + 手写 + 红笔批改”同页实拍卷上完成定量验收；现有数字来自代理集与对照页。
- Windows 3.13 冻结包需要在 Windows 上构建与验证；本仓库在 macOS 上只能验证开发态与 spec。
- **测试数以实跑为准**：运行 `.venv/bin/python -m pytest -q`，不要把某次输出写进文档。

## 14. 文档治理

### 14.1 界面文案不得出现内部标识

界面可见文字、`title`、占位符里不得出现：裁定编号、文件 / 模型 / 内部字段名、端口、英文异常原文。技术细节放在可展开的“技术详情”里。前端统一走 `humanizeKernelFailure` / `humanizeReasonDetail`（`web/src/lib/imagefix/use-imagefix-workspace.ts`、`web/src/lib/imagefix/contract.ts`）。常驻文案不得解释实现或筛选口径，规则与例外登记见 `docs/UIUX.md` 第 2 节，门禁 `web/scripts/check-ui-copy.mjs`。

### 14.2 现行口径索引

编号保留，便于代码注释引用；表内只写“现在按哪个执行”。

| # | 事项 | 现行口径 |
|---|---|---|
| Q1 | 打印 / 导出门禁 | 入口始终可用；有跳过页用页内“再点一次”，不弹 `window.confirm` |
| Q2 | 手写擦除实现 | 笔刷 + 7px 外扩 + 非墨纸底场重建（默认开启印刷线保护）+ 免模型红蓝批注消元（`color_ink`）+ 可选本地模型自动档（`auto_ai`）；SAM2 未接 |
| Q3 | Electron 地位 | 本地演示壳；生产目标仍是 AntMate 宿主，M4 再议接入 |
| Q4 | 生成式精修 | 未批准；能力保持 `not_implemented` 桩，不装 torch / diffusers |
| Q5 | UVDoc 与 torch | ONNX 随包即可拉直；torch 只服务 `.pkl` 开发回退 |
| Q6 | 前端门禁 | 本仓是手写 CSS 壳，没有 `check:ui` / `check:ui-layer`；文案门禁为 `npm --prefix web run check:copy`，前端整体验证用 `npm --prefix web run verify`；另有需 dev server 的人工审计 `npm --prefix web run ui:audit`（查未主题化控件 / <11px 文本 / 常驻条溢出 / pageerror，截图落 `web/evidence/ui-shots/`，该目录已被忽略、不入库）；它要求先起 `npm --prefix web run dev`（默认 5173）、本机有 Chrome 且 `playwright-core` 本机自备，地址可用 `UI_AUDIT_BASE` 覆盖；接入 AntMate 时再遵守宿主规范 |
| Q7 | 擦除能力状态 | `erase_handwriting@1.0` 为 ready；C-2 五件配套已齐，质量验收线另算 |
| Q8 | 样张入库 | 仓库只留可溯源样张；不可溯源 12 张在本机 `_samples/untraceable/`，不对外分发 |
| Q9 | 测试数 | 文档不写死；以 `pytest` 实跑输出为准 |

维护规则：新增或推翻裁定，先改本节，再改代码；编号只增不改，作废的写“已作废”，不要留两套都没标状态的结论。

**跨文档引用纪律**：引用编号或章节必须带文件名，裸写 `P1-3`、`§12` 视为缺陷。两份评审记录各自维护独立的 `P0/P1` 编号空间（`REVIEW-2026-12-03` 与 `REVIEW-PHASE1-2026-12-03` 的同号条目不是同一件事），引用时写成 `REVIEW-PHASE1-2026-12-03 P1-3` 或 `ANTBOX §4.2`。**代码注释同样适用**：注释里写 `§3.2.1`、`P0-3` 必须带目标文档名；指向本仓不存在的章节（如历史上出现过的 `合同 §8`、`§3.2.3`）在评审中按缺陷处理。
