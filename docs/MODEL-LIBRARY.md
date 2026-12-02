# 推荐模型清单（本地选型 · 可下载性 · 打包定位）

> 这份表回答三件事：**每个环节用哪个模型**、**这份权重能不能本机直接下载**、**打包时算必需 / 备选提供项 / 不出货**。
> 许可与禁止清单的正文在 [docs/THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，本文只给结论并链接过去，不重复理由。
> 最后核对：2026-12-01。
>
> 每条事实标核实档位：
> - **实测** = 本轮在本机下载并算过 sha256（或从本仓文件直接算出）。
> - **报告** = 调研 agent 的结论，本机未复核 —— 可以据此排期，**不可以**直接写进 `catalog.json` 的 `sha256`。
> - **未核实** = 明确没取到证据，别当成结论。

## 1. 四档出货定位

| 档 | 由谁决定 | 含义 |
|---|---|---|
| 必需随包 | `pack/assemble.py` `MANIFEST[module]` 里 `required: True` | 缺了功能不可用，构建期就该报错 |
| 备选提供项 | 同一清单里 `required: False` | 拷进包但没有也照常出图；这是"体积换质量"的那一档 |
| 仅本机安装（BYOM） | `kernel/models/catalog.json` 里 `installable: true` | 不进包，用户在「设置 → 本地模型」选文件装 |
| 不出货 | `MANIFEST` 的 `BANNED` + 台账 §3 | 出现在任何位置都会被打包脚本删掉 |

## 2. 现状：两套登记口径，覆盖面不一样

`kernel/models/catalog.json`（9 条，全部是 imagefix/通用增强）：

| id | 环节 | 可装 | 商用 | 绑了哈希 |
|---|---|---|---|---|
| `realesrgan-x2-onnx` | 超分 ×2 | 是（推荐档） | 允许 | 是 |
| `realesrgan-x4plus-onnx` | 超分 ×4 | 是 | 允许 | 是 |
| `realesr-general-x4v3-onnx` | 超分轻量 | 是 | 允许 | 是 |
| `docquadnet-256-ort` | 四角初值 | 是（推荐档） | 允许 | 是 |
| `uvdoc-best-onnx` | 曲面拉直 | 是（推荐档） | 允许 | 是 |
| `docshadow-onnx` | AI 强去阴影 | 是（本轮刚开） | 未知 | **是**——2026-12-01 本机实测绑体积与 SHA256 |
| `handwriting-eraser-onnx` | AI 去手写 | 否 | 允许 | 无文件，走经典 `inpaint` 档 |
| `gfpgan-v1.4-community` | 面部修复 | 否 | **未知** | 是（.pth 三件） |
| `codeformer-v0.1.0` | 面部修复 | 否 | 禁止 | 无文件 |

证件照的三枚走的是另一条路：只登记在 `kernel/shared/paths.py` 的 `EXPECTED_WEIGHTS["idphoto"]`，靠把文件放到 `kernel/models/idphoto/` 生效，**不在 catalog 里**。

> **缺口 G-1**：`web/src/ui/ModelLibrary.tsx:269` 只渲染 `/api/models` 的 `catalog`，所以证件照的 MODNet / YuNet / BiRefNet-lite 在「设置 → 本地模型」里既看不见也装不了，只能拷文件；同一台机器上"模型装没装"有两个口径。

## 3. 逐环节推荐

| 环节 | 现用 | 推荐 | 规格（实测/报告） | 许可 | 本机可直下 | 判定 | 打包定位 |
|---|---|---|---|---|---|---|---|
| 证件照抠像（默认） | MODNet 25.9MB | 保持 | 实测 sha `07c308cf…84df9`（与 Xenova 官方件同哈希 = 报告档） | Apache-2.0 | 是 | 采纳（现档） | 必需随包 |
| 证件照抠像（精修） | BiRefNet-general-lite 224MB（走 rembg） | **BEN2_Base** 212.6MB fp32 | 报告：sha `22cea621…98101`；**输入签名/CPU 耗时未实测**（agent 下载 212MB 中断） | MIT | 是（HF / ModelScope 镜像） | 观望——先本机跑通再谈替换 | 备选提供项 |
| 人脸检测 | YuNet 2023mar 232KB | **YuNet 2026may** 229,738B | **实测** sha `ebafce4e…2f0f0`；本机读图：输入 `[1,3,height,width]` 动态轴（现件写死 640×640），仍 5 关键点、opset 11 | MIT（目录 LICENSE） | 是（github raw 实测可下） | 采纳（升级，见 G-3 改名代价） | 必需随包（替换现件） |
| 五官合规判定 | 无（靠眼区启发式） | **MediaPipe FaceLandmarker** 478 点 + 52 blendshapes | **实测** `.task` 3,758,596B sha `64184e22…bc9ff`；拆件 ONNX（detector 0.4MB / landmarks 4.69MB / blendshapes 1.8MB）为**报告** | Apache-2.0 | 是（storage.googleapis.com 实测） | 采纳——**只做判定，不改像素** | 备选提供项 |
| 硬阴影去除 | 经典增益场（`guided_filter`） | **DocShadow ONNX** `docshadow_sd7k.onnx` 120,041,674B | **实测** sha `8c09b932…b049`；输入 `image` 全动态轴、输出 `result`、opset 12、10612 节点；CPU 单页 539ms | 导出件 MIT；**权重许可未核实** | 是（github release，直连卡死时 gh-proxy + `curl -C -` 续传） | **已实测可用**，作可选档 | 备选提供项（已进 MANIFEST） |
| 手写/印刷分离 | 经典 `inpaint` + 印刷线保护 | HandWritingEraser ONNX（3 分类） | 报告：MIT；本仓无件、无哈希 | MIT | 未核实 | 观望 | 暂不打包 |
| 四角初值 | DocQuadNet-256 13MB | 保持 | 实测（catalog 绑哈希） | Apache-2.0 | 是 | 采纳 | 备选提供项 |
| 曲面拉直 | UVDoc ONNX 32MB | 保持 | 实测 | MIT | 是 | 采纳 | 备选提供项 |
| 超分 | Real-ESRGAN x2plus 64MB | 保持 | 实测 | BSD-3 | 是 | 采纳 | 仅本机安装 |
| 面部修复/美颜 | 无 | **不引入**（GFPGAN / CodeFormer / GPEN / RestoreFormer） | 报告：GAN/码本重建五官会改身份；CodeFormer/GPEN/RestoreFormer 是 S-Lab 非商业 | 混合 / 非商业 | — | **拒绝**（证件照场景本身禁用） | 不出货 |
| 去模糊 | 无 | NAFNet-64 87.49MB | 报告：sha `07263f41…9587`，官方 ONNX | Apache-2.0 | 未核实 | 观望（只给"源图轻糊"） | 暂不打包 |
| OCR | RapidOCR（可选运行时） | 保持不随包 | 台账 §3：权重许可 UNVERIFIED | UNVERIFIED | — | 保持现状 | 不出货 |

## 4. 本轮实测到的新事实

- **DocShadow 不用自己导 ONNX**：`fabio-sim/DocShadow-ONNX-TensorRT` 的 release `v1.0.0` 直接挂了三枚现成 ONNX（`docshadow_jung/kligler/sd7k`，各 120,041,674B，sd7k 下载数 1547）。仓库 LICENSE 是 MIT；权重派生自 CXH-Research/DocShadow-SD7K 研究件，**权重许可仍是未核实**，所以 `commercialUse` 保持 `unknown`、只作可选档。
  - 直连 `github.com/.../releases/download/` 在本机会卡在握手，`gh-proxy.com` 前缀实测可取全量（HEAD 回 `content-length: 120041674`）。
  - 本机取回的 sha256：**实测** `8c09b9320a0fb3c53806cdf9cb8410b3706c77caed81f4ec1cb0bf2cbd14b049`（120,041,674B；直连卡死后用 `curl -C -` 续传补齐，`onnx.checker` 通过 = 续传拼接无损坏，10612 个节点、opset 12、ir 7）。
  - **接口对得上**（读上游 `onnx_runner/docshadow.py` + `export.py` 原文 + 本机读图三方一致）：输入张量名 `image`，形状 `[batch_size, 3, height, width]` 全动态轴；预处理就是 `arr/255 → NCHW → float32`（无 mean/std 归一）；输出名 `result`，形状同输入。本仓 `shadow_model.deshadow_gain_field` 走的正是同一套 `/255 + NCHW + 按元数据尺寸 resize`；因为尺寸轴是符号，底座把非整型维记成 `-1`，引擎按 `DEFAULT_SIZE=512` 下发 —— 这条路径实测有效（见下表）。
- **真权重在活内核上的实测矩阵**（样张 `samples/real/docunet_12_1.png` 2008×3102，左 1/3 整片压在硬阴影里）：

  | `deshadow_ai` | 装机态 | `background_method` | applied | CPU 耗时 | mean_gain | 左右两侧亮度差 |
  |---|---|---|---|---|---|---|
  | — | 未装 | `guided_filter` | False（回退） | — | — | 39.8（原图） |
  | `off` | 已装 | `guided_filter` | False | — | — | 10.0 |
  | `auto` | 已装 | `docshadow_onnx` | **True** | **539ms** | 1.434 | **6.5** |
  | `force` | 未装 | — | — | — | — | 结构化 `WEIGHT_MISSING`，任务不炸界面 |

  读法：经典档已经把大阴影抬平了（39.8 → 10.0），AI 档再收窄到 6.5（−35%），同时左半暗像素占比 16.4% → 16.2% —— 也就是**没有把字糊成纸**。539ms 是纯 CPU 单页，属于"点一次增强能接受、批量要提示"的量级。
- **色偏：13 份样张扫了一遍，结论和单张时不一样（撤回上一版说法）**
  取样口径：每张取最亮的 30% 像素当纸面，量 R−B。`放大 = 产物 − 原图`。

  | | `off`（经典） | `auto`（DocShadow，修前） | `auto`（修后） |
  |---|---|---|---|
  | 放大范围 | −13.0 … +23.2 | **−18.3 … +94.2** | −16.3 … +25.2 |
  | 中位 | +5.9 | +14.3 | +6.9 |

  **撤回**上一轮"经典档把纸面色偏放大一倍、AI 档更接近原图"的结论 —— 那是 `docunet_12_1` 一张的表现，扫全 13 张后不成立：经典档普遍只放大 +5 上下，真正失控的是 **AI 档**（`dewarpnet_4_2` 被推 +94、`dewarpnet_1_1` +70，纸面直接变品红）。
  根因已定位并修掉：`shadow_model.deshadow_gain_field` 原先把模型输出与输入**逐通道**相除得到 3 通道增益场，等于把模型对颜色的偏好一起乘回原图。现在增益场**只从亮度估计**（三通道同一标量，与 `color._LUMA` 同权重），修后 AI 档的色偏落回经典档同一量级，阴影去除能力不变（`dewarpnet_4_2` 从 +66.5 回到 −28.8，原图就是 −27.8）。
  回归用例：`test_shadow_gain_is_scalar_so_the_model_cannot_repaint_paper` —— 让假模型故意输出品红预测，断言成品三通道仍保持中性；把实现改回逐通道立刻红（实测 R=242 / B=90）。
- **YuNet 2026may 实测可下且哈希稳定**：`https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2026may.onnx` → 229,738B / `ebafce4e3c118d6554634be5c27ab333b4c047a9a8c3faf1d7cf93101c22f0f0`。现仓 2023mar 是 `8f2383e4…52fa4`，两者不同文件、同为 5 关键点。
- **FaceLandmarker `.task` 实测**：3,758,596B / `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff`（Google 官方直链，无需登录）。
- **MODNet 出处**：本仓 `kernel/models/idphoto/modnet.onnx` 实测 sha `07c308cf…84df9`；agent 报告 Xenova 官方 ONNX 是同一个 sha —— 本机没重下 Xenova 那份，这条"一致"仍属**报告**档，写进台账前值得复核一次。

## 5. 待接线（按收益排序，都是一件件可独立提交的活）

1. ~~**G-2 DocShadow 变成"下载即装"**~~ —— **已完成（2026-12-01）**：`catalog.json` 绑 `bytes=120041674` + `sha256=8c09b932…b049`、`sourceUrl` 改指 release 页、`warning`/`licenseNote` 按实测重写；`pack/assemble.py` 的 `MANIFEST["imagefix"]` 加了 `docshadow.onnx` 的 `required: False` 备选档。
2. **G-1 证件照三枚进 catalog**：让「设置 → 本地模型」和 `/api/status` 说同一句话，用户能原地装/换精修档，不必拷文件。
3. **G-3 YuNet 升 2026may**：本机直接读两份 ONNX 图结构确认——2023mar 输入写死 `[1,3,640,640]`（anchors 6400/1600/400），2026may 输入是 `[1,3,height,width]` 动态符号轴；opset 同为 11、12 个输出名一致。收益是不必把整页压进正方形再等比放大。**代价是文件名被写死在 6 处**：`kernel/engine/idphoto/head_geom.py:34`（`cv2.FaceDetectorYN.create`）、`kernel/capabilities/idphoto.py:1035`、`kernel/shared/paths.py:38`、`kernel/tests/test_capabilities_idphoto.py:31`、`kernel/tests/test_shared_provenance.py:55`、`kernel/models/idphoto/*.provenance.json`。换件要同批改名 + 补 provenance + 跑取景/眼区回归；动态轴能否被本机 OpenCV 5.0.0 的 `FaceDetectorYN` 接受，属于**需实测**，不能先假设。
4. **G-4 FaceLandmarker 做合规判定**：闭眼/张嘴/侧脸/双眼水平用 blendshapes 出可解释判据；**不动像素**，避免与"不改身份"的底线冲突。
5. **G-5 BEN2 先本机跑通**：输入签名、CPU 耗时、与 MODNet 的发丝样张 A/B；跑通才谈替换 BiRefNet-lite 精修档。
6. **G-6 `gfpgan-v1.4-community` 的 `commercialUse`**：agent 建议从 `unknown` 改 `forbidden`（DFDNet CC-BY-NC-SA + StyleGAN2 约束）。这是法务判断，**需要人确认后再改**，本文不代改。
7. **G-7 `handwriting-eraser-onnx` 要不要一起开 BYOM**：引擎侧的分块推理与印刷线保护已就绪（本轮刚把它和 DocShadow 一起接回真的 `InferenceSession` 契约），只差一个文件选择口。开之前需要先确认有一枚许可与出处都干净的 ONNX，否则用户选了个来路不明的文件等于把合规风险搬进店里。
8. ~~**G-8 纸面色偏**~~ —— **已完成（2026-12-01）**，但修的根因和最初判断不同：不是经典档，是 DocShadow 的逐通道增益场。已改为亮度标量增益，13 张样张复测 AI 档色偏回到经典档量级，并加了回归用例。**仍留着的一件事**：经典档对偏暖扫描件仍有 +5~+20 的按比例放大，要不要在去阴影后加一层"纸面锚定、±10% 限幅"的中性化（会改变米黄纸/蓝收据的观感），属于产品决策，等第二个人点头。
9. ~~**G-9 装完模型的去向文案**~~ —— **已完成（2026-12-01）**：`ModelLibrary.tsx` 两条安装路径原来都硬写「回到证件照页点「高清重绘」」，现在按 `task` 走 `whereToUse()`；顺带修了 `kernel-client.ts` 丢弃非 2xx 响应体的问题 —— 拒装原来只显示「内核应答 HTTP 400」，现在显示内核给的「模型大小不对：需要 120041674 字节，收到 175 字节…」。

## 6. 明确不出货

正文见 [docs/THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) §3。本轮新增候选出局（均为**报告**档，理由已在台账或调研里核实到原文）：RMBG-1.4/2.0/3.0（CC-BY-NC / gated + 扩散式体积）、MatAnyone2 / MatAnyone-E / SAM2Matting（NTU S-Lab 非商业）、CodeFormer / GPEN / RestoreFormer++（S-Lab）、OpenFace（商用需向 CMU 购买）、IC-Light 等 SD 重打光（改外观 + 需 GPU）、AGPL 系与云 API 系（与本地优先冲突）。

## 7. 未核实清单（别当结论用）

| 条目 | 缺什么 |
|---|---|
| BEN2 ONNX 的输入名/尺寸/动态轴、CPU 耗时 | 212MB 下载中断，只取回 4.3MB；预处理代码路径 404 |
| DocShadow 三枚权重的许可正文 | 上游 CXH-Research 仓库与 SD7K 数据集条款未取到原文；仅确认导出仓库 MIT |
| 「视线校正」「眼镜反光去除」是否真无可用开源件 | 搜索多次 0 命中且触发限流 —— 是"未发现"，不是"确证不存在" |
| InsightFace / RetinaFace 权重条款原文 | github 页面与 raw 域名在本机 TLS 失败 |
| MediaPipe 478 点里头顶/下巴/虹膜的确切索引 | 官方 docs 取不到，需按 mesh graph 核对后才能写死 |
| P3M-500 / PhotoMatte85 / Person-25K 训练集商用条款 | 数据集页面未逐一取回 |
