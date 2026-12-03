# 第三方组件与许可台账

> 适用范围：随包权重、直接依赖、用户安装模型、测试样张。
> 最后校对：2026-12-03。
> 原则：**代码许可与权重许可分开核实**；只写读到的原文；`UNVERIFIED` 不等于可用，`VETOED` 永久禁用。
> 新增权重必须同时补 `<文件>.provenance.json`，并更新本文与 `pack/assemble.py`。

## 1. 随包权重

| 模块 | 文件 | 许可 | 出货 | 来源 / 备注 |
|---|---|---|---|---|
| idphoto | `modnet.onnx` | Apache-2.0 | 必需 | HivisionIDPhotos release；MODNet README 明写 code/models/demos 均 Apache-2.0；sha256 见 `.provenance.json` |
| idphoto | `face_detection_yunet_2023mar.onnx` | BSD-3-Clause | 必需 | OpenCV Zoo 发行版；权重出处指向 `ShiqiYu/libfacedetection.train`，按上游 BSD-3 记录 |
| idphoto | `birefnet-general-lite.onnx` | 待核实 | 可选 | 默认包不带；`pack/assemble.py` 标 optional。**出货前必须补 `.provenance.json` 并核许可** |
| imagefix | `docquadnet256.ort` | Apache-2.0 | 可选 | `egdels/OSS-DocumentScanner` 的 `.ort`；缺失回退经典找边 |
| imagefix | `uvdoc_best_model.onnx` | MIT | 可选 | `tanguymagne/UVDoc` 的 `best_model.pkl` 等价导出；ONNX Runtime 推理，不依赖 torch |
| imagefix | `docshadow.onnx` | **待核实**（导出件 MIT，权重许可未闭环） | 可选 | `fabio-sim/DocShadow-ONNX-TensorRT` release `v1.0.0` 的 sd7k 导出件；派生自 `CXH-Research/DocShadow-SD7K` 研究件。MANIFEST 里 `required: False`，缺失回退经典去阴影。`catalog.json` 已绑 `bytes=120041674` + `sha256=8c09b932…b049`，`commercialUse` 保持 `unknown` |
| imagefix | `uvdoc_best_model.pkl` | MIT | 不发货 | 只给开发机 pkl 回退；不进绿色包，也不进 Electron 资源 |

## 2. 用户安装模型（`kernel/models/catalog.json`）

只登记元数据，不镜像权重；用户在本机安装，安装前校验大小与 SHA256。

> **字段口径（两套 schema，别混读）**
> - `kernel/models/catalog.json`：`license` 是许可**名称**（如 `MIT`、`Research / Check Upstream`），裁决看 `commercialUse`（`allowed` / `unknown` / `forbidden`）。`commercialUse=unknown` 仍可安装，但界面必须如实提示商用风险。
> - `<文件>.provenance.json`：`license` 才是三值裁决（`CLEAN` / `UNVERIFIED` / `VETOED`），见 §6 第 3 条。
> 把 catalog 的许可名当成 CLEAN/VETOED 裁决，或把 provenance 的裁决当成许可名，都会得出相反结论。

| 模型 | 许可 | 商用 | 可安装 | 备注 |
|---|---|---|---|---|
| Real-ESRGAN x2 / x4plus / general-x4v3（`realesrgan-x2-onnx` / `realesrgan-x4plus-onnx` / `realesr-general-x4v3-onnx`） | BSD-3-Clause | 允许 | 是 | SceneWorks / Heliosoph 的 ONNX 导出 |
| DocQuadNet-256（`docquadnet-256-ort`） | Apache-2.0 | 允许 | 是 | 与随包权重同一来源 |
| UVDoc（`uvdoc-best-onnx`） | MIT | 允许 | 是 | 与随包权重同一来源 |
| HandWritingEraser（`handwriting-eraser-onnx`） | MIT | 允许 | 否 | `AndSonder/HandWritingEraser-Pytorch`，DeepLabV3+ 三分类；**当前无文件、无哈希**，走经典 `inpaint` 档；开 BYOM 前需先确认一枚许可与出处都干净的 ONNX |
| DocShadow（`docshadow-onnx`） | Research / Check Upstream | 未知 | 是 | 权重派生自 `CXH-Research/DocShadow-SD7K` 研究件，商用授权原文未见；已绑体积与 SHA256，只作可选档，`commercialUse` 保持 `unknown` |
| GFPGAN v1.4（`gfpgan-v1.4-community`） | Apache-2.0 + third-party restrictions | 未知 | 否 | 含 DFDNet（CC BY-NC-SA）等三方组件，商用前须法务确认 |
| CodeFormer（`codeformer-v0.1.0`） | S-Lab License 1.0 | 禁止 | 否 | 不得随产品分发 |

## 3. 禁止 / 不得随包

| 文件或依赖 | 结论 | 原因 |
|---|---|---|
| `retinaface-resnet50.onnx` | VETOED | 分发方仓库是 Apache-2.0，但权重附件没有许可字段、上游出处追不下去；产品路径已改用 YuNet |
| `rvm_mobilenetv3.onnx` | VETOED | 仓库无 License 章节，唯一声明是 GPL-3.0，权重无单独授权 |
| `big-lama.pt` / `lama-fp32.onnx` | VETOED | LaMa 系权重无授权声明；手写擦除改用 `cv2.inpaint` NS |
| DocAligner 三枚找边权重 | VETOED | 权重许可未闭环，2026-10-17 已移出仓库；不得找回或下载“等价替代” |
| `pillow-heif` | 不随包 | 源码 BSD-3，但二进制 wheel 捆绑 libheif/libde265/x265，按 GPLv2 处理；HEIC 缺依赖时给“装包 / 改存 JPG”两条路 |
| RapidOCR / PP-OCRv4 权重 | UNVERIFIED | RapidOCR 指向的 `MODEL_LICENSES.md` 不可达，上游未点名授权；只能作为**可选运行时**，不随包、不默认启用 |
| AzureExecutionProvider | 禁止 | 云端推理会真实外发请求；`kernel/shared/inference.py` 已拉黑 |

## 4. 直接依赖

### Python（`requirements.txt`）

| 依赖 | 许可 | 说明 |
|---|---|---|
| numpy | BSD-3-Clause（含 0BSD / MIT / Zlib / CC0 组件） | 数值计算 |
| Pillow | MIT-CMU | 图像编解码 |
| opencv-python-headless | Apache-2.0 | 找边、自检、增强；不要装 `opencv-python` 覆盖 headless |
| onnxruntime | MIT | ONNX 推理 |
| piexif | MIT | 只写 EXIF dpi |
| pypdfium2 | BSD-3-Clause + Apache-2.0（捆绑 PDFium） | PDF 首页读取；可随包 |
| pytest | MIT | 内核测试 |

可选：`rembg`（MIT，仅 BiRefNet 档使用）、`torch`（BSD-3 等，仅 `.pkl` 开发回退）。两者默认不随包。

### Web（`web/package.json`）

| 依赖 | 许可 |
|---|---|
| react / react-dom | MIT |
| react-router-dom | MIT |
| xlsx 0.20.2 | Apache-2.0 |
| fflate | MIT |
| vite | MIT |
| typescript | Apache-2.0 |

> xlsx 从 SheetJS 官方 CDN 锁定（`https://cdn.sheetjs.com/xlsx-0.20.2/xlsx-0.20.2.tgz`，
> sha256 `14e0f4cf262c222f61a426864d192b71733a2af4a2b5c2c42d1e45317f246f7c`）：
> npm registry 停在 0.18.5，含 CVE-2023-30533（原型污染，0.19.3 修复）与
> CVE-2024-22363（ReDoS，0.20.2 修复），修复版只发布在官方 CDN。

### Desktop（`desktop/package.json`）

| 依赖 | 许可 |
|---|---|
| electron | MIT |
| electron-builder | MIT |
| @electron/packager | BSD-2-Clause |

## 5. 测试样张

| 位置 | 内容 | 许可 / 处置 |
|---|---|---|
| `samples/real/` | 13 张可溯源实拍样张（page_dewarp / DewarpNet / DocUNet 三族 + 派生件） | page_dewarp MIT；DewarpNet 代码 MIT、数据许可未声明；DocUNet 原始条款未读到，镜像声明 Apache-2.0 属第三方转述。仅回归用，不随产品出货 |
| `_samples/untraceable/` | 12 张来源不可溯源样张 | 仅本机 gitignored 目录，**不得对外再分发或并入产品资产** |
| `samples/batch/photos/` | 批量套打测试人像 | 取自仓库内 HivisionIDPhotos 演示图（仓库 Apache-2.0），仅测试夹具 |
| `kernel/tests/assets/imagefix/real/` | 2 张 Wikimedia Commons 试卷图 | CC BY-SA 4.0；署名、来源、修改说明见同目录 `ATTRIBUTION.md`，引用或再分发时必须保留 |

## 6. 维护规则

1. 新增权重：先读代码许可与权重许可两处原文，再写 `.provenance.json`；字段至少包含 `name / source / sourceRevision / sourceModelSha256 / onnxSha256 / license / licenseFile / usage`。
2. 出货清单只认 `pack/assemble.py` 的 `MANIFEST`；写进 `BANNED` 的文件出现在任何位置都会被删除，写进 `MANIFEST` 会当场中止构建。
3. `license` 只用 `CLEAN / UNVERIFIED / VETOED` 三值；`licenseFile` 填读过的正文或原句，不填徽章名、不填第三方转述。
4. 缺 `.provenance.json` 会进 `GET /api/status` 的 `problems`；不要把它当“只是少个文件”。
