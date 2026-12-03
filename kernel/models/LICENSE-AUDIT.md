# 权重许可台账 · 全量复核（2026-10-17）

这份文件只做一件事：把 §8 / §8.1 / §8.2 里出现的每一个模型件，按 DocAligner 那一次立起来的四条
判据重查一遍，逐个给 **CLEAN / UNVERIFIED / VETOED**，并给出处置。

判据（照抄，不解释成软口径）：

1. **读 LICENSE 正文本身**。README 徽章、模型卡上的 `license:` 标签、第三方的转述，都不算证据。
2. **代码许可 ≠ 权重许可**。仓库 LICENSE 通篇不提模型，而权重又发布在仓库树之外，那就不叫授权。
   授权语句没点到模型，就要标出来并且说清为什么。
3. **LICENSE 开头几行出现 `All Rights Reserved` 就是硬否决**，后面写得再宽松也一样。
4. **出处按哈希认，不按名字认**。说"这份就是 X 的模型"，就把 sha256 算出来和上游实际那份比。

本轮工具与可复现路径：走 `gh-proxy.com` 前缀取 raw 与 GitHub API，HuggingFace 走 `hf-mirror.com`。
所有哈希都是本机 `shasum -a 256` 现算的，不是抄来的。

---

## 一、判定表

| # | 条目（路径/大小/sha256） | 代码许可（读到什么） | 权重许可（读到什么） | 判定 | 处置 |
|---|---|---|---|---|---|
| 1 | `idphoto/modnet.onnx` 25,888,640B `07c308cf0fc7…66584df9` | ZHKKKe/MODNet `LICENSE` 正文 = Apache-2.0 模板（`grep -ciE "model\|weight\|checkpoint"` → **0**） | README L102 原文：**"The code, models, and demos in this repository (excluding GIF files under the folder `doc/gif`) are released under the Apache License 2.0"** | **CLEAN** | 留。含权重、含再分发、含商用 |
| 2 | `idphoto/retinaface-resnet50.onnx` 109,458,296B `40f825cf7dd0…a4f792d` | 分发方 HivisionIDPhotos `LICENSE` = Apache-2.0，同样 **0** 处提模型 | **两跳都断**（见 §2.1） | **UNVERIFIED** | **已移除引用**（2026-10-18）：产品路径改用 YuNet，打包清单已禁止出货；本机文件只留作冻结回归基线，不再被能力层调用 |
| 3 | `docscan/uvdoc_best_model.pkl` 32,158,393B `7e90861b8a51…f2b7da23` | `tanguymagne/UVDoc` `LICENSE` 正文 = **"MIT License / Copyright (c) 2023 Tanguy MAGNE"** | 权重**在仓库树内**：`git cat-file blob 418108b3`（= `model/best_model.pkl` @ 4c9b82b）管道算出的 sha256 与我们这份**逐位相同** | **CLEAN** | 留。这是本项目最干净的一档 |
| 4 | `big-lama.pt`（计划中，probe 内件 205,669,692B `344c77bbcb15…667a9ea9`，md5 `e3aa4aaa…4d500`） | `advimman/lama` `LICENSE` 正文 = Apache-2.0 模板，附录 "Copyright [2021] Samsung Research"，**0** 处提模型；README 全文**没有 license 字样** | 官方 ckpt 原链（Yandex）已死 → 作者只留一个 Google Drive 文件夹，无授权文本无校验和；IOPaint 取的是 `Sanster/models` release 附件，**该库根目录没有 LICENSE 文件** | **UNVERIFIED** | **不集成 LaMa 权重**。M2 擦除改走无模型路线（§3.B） |
| 5 | `lama.onnx` 208,044,816B `1faef5301d78…4eb68d6`（producer pytorch 2.3.0 / opset 17 / graph `main_graph` / 初始化张量 `model.generator.model.*`） | 转换仓 `Carve/LaMa-ONNX` 的 `LICENSE` 在 main 分支 **404**（读不到正文） | ONNX 化不产生新的权重授权 → 继承 #4 | **UNVERIFIED** | 同上 |
| 6 | `sam2_hiera_small.pt` 184,309,650B `95949964d4e5…4ac7dce3` | `facebookresearch/sam2` `LICENSE` 正文 = Apache-2.0，**0** 处提模型 | README L198 原文：**"The SAM 2 model checkpoints, SAM 2 demo code (front-end and back-end), and SAM 2 training code are licensed under Apache 2.0"**；出处**按哈希闭环**：从 Meta 自家 `dl.fbaipublicfiles.com/segment_anything_2/072824/sam2_hiera_small.pt`（content-length 184309650、last-modified 2024-07-28）重新下了一份，sha256 与我们这份**相等** | **CLEAN** | 留。只当笔刷吸附辅助（原裁定不变） |
| 7 | `ch_PP-OCRv4_det_infer.onnx` 4,745,517B `d2a7720d45a5…42f49da9`；`ch_PP-OCRv4_rec_infer.onnx` 10,857,958B `48fc40f24f6d…005483683b`（RapidOCR 1.4.4 随包） | `RapidAI/RapidOCR` `LICENSE` **第 1 行** = "Copyright (c) 2021 RapidOCR Authors. All rights reserved."，其下是完整 Apache-2.0 正文 | README §License/Models 原文："The bundled and hosted OCR model files are **derived from official PaddleOCR models**… Copyright in the upstream model weights is held by **Baidu**… Converted model artifacts, including ONNX representations produced by RapidOCR, are redistributed under the same license terms"，并指向 `MODEL_LICENSES.md` —— **该文件在 main / develop / master 三处都是 404**；上游 `PaddlePaddle/PaddleOCR` `LICENSE` = Apache-2.0 正文（0 处提模型），README L281 只有一句 "This project is released under the Apache 2.0 license"；HF `PaddlePaddle/PP-OCRv4_mobile_det`、`_mobile_rec`、`_server_rec` 三个权重仓**树内无 LICENSE 文件、`license` 字段为空** | **UNVERIFIED** | OCR 那条线维持"只当候选区、不作判据"。但**不要从 RapidOCR 取件**：见 §3.C |
| 8 | ppocr 中文字典（竞品 `28b2362a…` 26KB；本机 §8.1 记的"随 RapidOCR 已有"）**本地找不到**：`rapidocr_onnxruntime` 包内 `find -name "*.txt"` 零结果 | 同 #7 | 同 #7，且**文件本身不在这台机器上**，哈希无从算起 | **UNVERIFIED** | 别把"包里有字典"写进台账；要用就先落地一份并补 `.provenance.json` |
| 9 | `PP-LCNet_x1_0_doc_ori`（候选，未入库，6.78MB 档） | PaddleOCR（同 #7） | HF 卡 front-matter 有 `license: apache-2.0`（发布方就是 PaddlePaddle 自己），但**该仓树内没有 LICENSE 文件**，权重是树外的 `inference.pdiparams` | **UNVERIFIED** | 判据 1 明确说模型卡标签不算证据 → 先不落。权威比对基准记在这儿：`inference.pdiparams` size **6,754,166B**，LFS oid(sha256) **`e8d6e7c5d264507e40e58a655779059d616b20d7441ea22047d829eb3931989c`** —— 竞品那份 6.78MB 若哈希等于它，就是同一份，不必再看它自标的字段 |
| 10 | `rvm_mobilenetv3.onnx`（已下架，原存档于 `idphoto-archive-2026-10-17/`（已清理），sha256 `88d453129711…c380f0cbbd2828`；**名字还挂在 `kernel/capabilities/idphoto.py:28` 的 MODEL_WEIGHTS 里**） | `PeterL1n/RobustVideoMatting` `LICENSE` 正文第一行 = **"GNU GENERAL PUBLIC LICENSE Version 3"**；README 新闻条目原文 "[Sep 16 2021] Code is re-released under GPL-3.0 license." | 无任何权重授权声明 | **VETOED** | 闭源桌面分发不背 GPL-3.0，两条都撞。代码里那个名字该摘（本轮不改产品代码，只登记） |
| 11 | `birefnet-general-lite.onnx`（requirements.txt 与 `shared/paths.py:39` 列为可选精修档 224MB，未入库） | `ZhengPeng7/BiRefNet` `LICENSE` 正文 = **"MIT License / Copyright (c) 2024 ZhengPeng"**；README 除一枚 MIT 徽章外**没有 License 章节** | 权重在 HF `ZhengPeng7/BiRefNet`（`model.safetensors` 184,238,888B），**树内无 LICENSE 文件、`license` 字段为空** | **UNVERIFIED** | 默认包本来不带它（`weight_ready()` 回 False）。要开这一档再闭环 |
| 12 | DocAligner 三份（隔离在 `anttoolbox-quarantine/docaligner-excluded-2026-10-17/`）`f4117b78…`(4,767,987B) / `7f9f5a89…`(83,084,930B) / `32d18608…`(4,911,217B) | 见 §8.2，本轮不重开 | 见 §8.2 | **VETOED（已裁定）** | 保持隔离，不进包，不询问 |
| 13 | `yolov8n_hw.pt` 6,242,265B（probe 里的检测件，未入库） | `ultralytics/ultralytics` `LICENSE` 正文 = **GNU AFFERO GPL v3** | 继承代码的 AGPL | **VETOED** | 不许进任何路线 |
| 14 | `mat_places512.pth` 250,619,359B | 上一轮记为 CC BY-NC 4.0；本轮取 `fenglinglwb/MAT` 的 License 文件 **404**，未复核 | 托管库无 LICENSE | **UNVERIFIED**（原排除维持） | 已经排除，不必补查；若有人想捞回来，先读正文 |
| 15 | `segformer-paperocr`、`clip/*` | 上一轮实测 `license=None` | — | **UNVERIFIED** | 已排除，维持 |
| 16 | `idphoto/face_detection_yunet_2023mar.onnx` 232,589B `8f2383e4dd3c…d2552fa4` | OpenCV Zoo 根 `LICENSE` = Apache-2.0，README 写明「Please refer to licenses of different models」；模型目录 `LICENSE` 正文 = **MIT / Copyright (c) 2020 Shiqi Yu** | 权重在 `ShiqiYu/libfacedetection.train` 树内（Git LFS，`tasks/task1/onnx/yunet.onnx` @ a61a428）；该仓 `LICENSE` 正文 = **BSD-3-Clause / Copyright (c) 2022-2026, Shiqi Yu**；本机 sha256 与 OpenCV Zoo LFS 指针 oid 相等 | **CLEAN** | 留。证件照取景的人脸框与下巴定位；两种读法（MIT / BSD-3）都是可商用可再分发，按上游 BSD-3 记 |

一句话总结：**入库的四个里留三个（MODNet、UVDoc、YuNet），摘一个（RetinaFace）；计划中的 LaMa 全线出局，SAM2 站得住；
OCR 与整页方向两格还悬着，而且悬的原因是同一个。**

---

## 二、两条判定值得展开

### 2.1 retinaface-resnet50.onnx：授权链断在两处，中间人还不明

判据 4 先把它"是不是 RetinaFace"落实了，再谈授权：

* 我们这份与 HivisionIDPhotos 自带那份**逐位相同**（都 `40f825cf…`），所以分发方就是 Hivision。
* Hivision 的 `hivision/creator/retinaface/` 四个 `.py` 里 **grep "github\|biubug\|license\|copyright\|author" 零命中**，
  分发方自己不写上游出处，release 附件也没有 license 字段。README 对这份权重只有一句话：
  "[下载]后放到 `hivision/creator/retinaface/weights` 目录下"。
* 架构归属要靠代码痕迹认：Hivision 的 `inference.py` 保留了 `py_cpu_nms` 的 docstring
  **"Pure Python NMS baseline."**，并且 `network=resnet50 / confidence_threshold=0.8 / top_k=5000 /
  nms_threshold=0.2 / keep_top_k=750 / vis_thres=0.6` 六个默认值与 `biubug6/Pytorch_Retinaface/detect.py`
  的 argparse 默认值**一一对上**；ONNX 里的初始化张量前缀 `body. / fpn / ssh1 / ssh2 / ssh3` 也是 biubug6 的命名。
  → 真实上游 = **biubug6/Pytorch_Retinaface**。
* 但**转换者不是 biubug6 自己**：他们的 `convert_to_onnx.py` 导出的 IO 名固定是 `input0` / `output0`，
  而我们这份是 `input` → `bbox` / `confidence` / `landmark`，头名还是 `ClassHead`（biubug6 用 `Confidence_Head` 风格）。
  这个中间人是谁，四处都查不到。
* 上游的授权正文：`biubug6/Pytorch_Retinaface` 用的是 `LICENSE.MIT`，正文写的是
  "of this **software** and associated documentation files (the "Software")"；README 全文只说
  "If you do not wish to train the model, we also provide trained model … put in google cloud / baidu cloud"
  —— **对训练出来的权重没有任何一句授权**，权重也不在仓库树里。

于是这条线是：无授权的权重（biubug6）→ 不明的转换者 → 无声明的分发者（Hivision）→ 我们。
没有任何一跳点名模型。判据 2 直接不通过。**按店主的口径就是不用**，而且这一格的功能
（`blur_check.py` 取眼区算锐度，见 `kernel/engine/idphoto/blur_check.py:78,143`）本来就已经写好了
不带权重时的降级（`capabilities/idphoto.py:165-169` 发 `WEIGHT_MISSING` 警告 + 退回中心区判定），
替代不是重写产品，是换一个判据位置。

诚实补一句：没有任何文件写着"禁止商用"。这条是"读不到授权"，不是"读到禁止"。按裁定，两者结果一样。

### 2.2 LaMa：问题不在代码，在没有任何一环对 ckpt 说过话

`advimman/lama` 的代码是 Apache-2.0（正文读到，附录 "Copyright [2021] Samsung Research"），
这一格没问题。问题是 ckpt 一路上三个发布点**都没有授权文本**：

1. 作者原始发布：Yandex 盘，README 自己写着 "All yandex dist links went bad, you can download the model
   from the [google drive]"（L65/L120）—— Drive 文件夹里不会有 LICENSE 字段，也没有校验和。
2. IOPaint 用的实际来源：`iopaint/model/lama.py` 的 `LAMA_MODEL_URL =
   https://github.com/Sanster/models/releases/download/add_big_lama/big-lama.pt`。
   `Sanster/models` 根目录列表是 `.gitignore / YOLOX / crnn_raw.pb / ctpn_vgg16.pb / pytorch-network-slimming`
   —— **没有 LICENSE 文件**；权重在 release 附件里，不在树内。
3. IOPaint 自己：`LICENSE` 是 Apache-2.0 正文、`setup.py` 里 classifier 也只声明 Apache，
   README（138 行）里 **grep -i "licen" 零命中**。一个只授权自己代码的仓，替别人的一百多 MB 权重
   做一次转发，**不会凭空产生授权**。

我们把 `big-lama.pt` 的 md5 算出来 `e3aa4aaa15225a33ec84f9f4bc47e500`，与 IOPaint 代码里写的
`LAMA_MODEL_MD5` 完全一致 —— 这只证明"我们拿到的正是 IOPaint 想发的那份"，不证明任何人授权我们用它商用。
判据 4 能验的是身份，身份验不出许可。

---

## 三、替代方案（按许可干净度排，无权重优先；质量只给一句实话）

### A. 证件照眼区判定（替 #2）

1. **不要人脸检测器**（最干净）。用已有的 MODNet alpha 取头部外接框，按人体测量比例把眼区定在脸框
   高度的 0.30–0.42 带，纯 numpy/cv2 → **零权重、零第三方授权**，Apache-2.0（OpenCV）。
   质量实话：窗口比真实眼区大 1.3–1.8 倍，`eye_sharpness` 的梯度分位会被背景拉低，判据**只会更松**
   （漏掉轻度偏软的照片），不会把合格的判成不合格；而 `blur_check.assess()` 现在本来就是"眼区与脸区取较大者"
   （L134 注释：定位偏一点锐度就从 243 掉到 80），所以窗口偏大这件事已经被这行代码 absorb 掉一半。
2. **OpenCV Haar 级联**：`haarcascade_frontalface_default.xml` 930,127B、
   `haarcascade_eye_tree_eyeglasses.xml` 601,661B，本轮实测都在 `opencv/opencv` 的
   `4.x` 与 `5.0.0` 分支**仓库树内**（`data/haarcascades/`），仓库 `LICENSE` 正文是
   **Apache License 2.0**（OpenCV 已从 BSD-3 改 Apache）。XML 在树内 → 判据 2 不适用，这是结构性优势。
   注意：本机 `opencv-python-headless 5.0.0.93` 的 `cv2/data/` 里**只有 `__init__.py`，没有级联 XML**
   （实测），要用得自己从仓库取、随包放。质量实话：证件照这种正脸场景很强，给不了 5 个关键点，
   眼位要靠 eye 级联或比例推；多人脸/大侧脸会漏。
3. **YuNet**（`opencv/opencv_zoo/models/face_detection_yunet`，336KB 档 + 动态形状 `face_detection_yunet_2026may.onnx`）：
   模型卡片原文 **"All files in this directory are licensed under MIT License"**，该目录 `LICENSE` 正文读到
   = **MIT / Copyright (c) 2020 Shiqi Yu**；仓根 `LICENSE` = Apache-2.0；训练仓 `ShiqiYu/libfacedetection.train`
   = **BSD-3-Clause**。文件在树内（Git LFS）。**它输出 5 个关键点，正好是 `blur_check.eye_window(rgb, lm)` 要的输入**。
   质量实话：这是三个候选里最接近 retinaface 的，AP 也够；两个坑要处理 —— (a) 本轮 `gh-proxy` 取 LFS 实体回 404，
   落地时必须直连取一次并把 sha256 记进 `.provenance.json`；(b) 训练集是 WIDER FACE，见 §4.4。
4. **MediaPipe FaceLandmarker**（竞品在用，3.76MB vs 我们这份 109MB）：代码 Apache-2.0，
   但 `.task` 权重不在仓库树、要看模型卡；而且 `requirements.txt` 已经写着
   "mediapipe —— 证件照那条线上已实测淘汰"。不排前面。

排序建议：**先做 A-1（换判据位置，不用模型），把 A-3 YuNet 当可选增强**；A-2 留给"完全不想碰任何 DNN"的兜底。

### B. 手写擦除（替 #4/#5）

1. **`cv2.inpaint`（INPAINT_TELEA / INPAINT_NS）**：本机 opencv 5.0.0 实测 `hasattr(cv2,'inpaint')=True`，
   两个常量都在。许可 = Apache-2.0（`cv2/LICENSE-3RD-PARTY.txt` 第 1–6 行原文：
   "OpenCV library is redistributed within opencv-python package. This license applies to OpenCV binary
   in the directory cv2/." + Apache 正文），**没有任何权重文件** → 这一格的许可问题直接消失，不是变小。
   质量实话（不吹）：在"纸面基本均匀 + 笔画宽度 ≤ 掩码带宽"的前提下它够用。它**不懂结构**：掩码一宽
   （>20px）、或笔画压在表格线/印刷字上，就会把线拖进洞里或糊成一片；大面积填充会留低频色斑；
   被盖住的印刷内容不会重建（LaMa 同样不会，但 LaMa 糊得像纹理，inpaint 糊得像抹痕）。
   试卷场景里"擦学生手写、保留印刷"这件事，成败主要在**掩码对不对**，不在填充器 —— 这条上一轮已经用
   oracle 掩码测出来过（LaMa 误擦 0.000%、残留 0.09%，且结论是"掩码错了没有任何兜底"）。
   换 inpaint 之后掩码端的风险一寸没变，填充端会多出来的只有"宽掩码处的抹痕"。
2. 在 inpaint 前面加一步**掩码细化**（形态学开 + 只保留宽度 ≤N px 的分量），纯 OpenCV/numpy，同样零权重。
   这一步能压掉 1 里最主要的失效来源。
3. SAM2（#6，CLEAN）只能当**笔刷吸附/分割**，它不输出填充，不能替 LaMa 这一格。
4. 测量台架在 `erase/` 目录（`artifacts/make_control.py` 等），许可干净；
   本台账只登记"这个选项存在且许可干净"。但**上一轮的 0.09% 残留是拿 LaMa 量的**，换填充器之后 M2/M3 的擦除指标要重测，不能引用旧数。

### C. OCR（#7/#8）

* 别从 RapidOCR 拿 ONNX。改走 **PaddleOCR 官方 Paddle 权重 + 自己 `paddle2onnx` 转**
  （§8.1 已证明 2.1.0 能转出来的并在 onnxruntime 跑通）。这样中间人只剩我们自己，
  #7 那个"转换者是谁 + MODEL_LICENSES.md 不存在"的问题就没了，剩下唯一一件事是**向 Baidu/PaddleOCR 取一句
  书面确认（权重含在内）**—— 拿不到就不进默认包，做成可选下载、默认关，界面如实显示缺权重。
* 完全无权重的中文 OCR 没有靠谱路（Tesseract chi_sim 也带 LSTM 权重，且商用中文精度做不了行候选）。
  这一格要么忍一次授权确认，要么把"候选区自动生成"改成人工。别自欺说有第三条路。

### D. 整页方向（#9）

* 90/270 与 0/180 的区分可以纯算法做（投影剖面 + 行高/行宽统计，cv2/numpy，零权重）；
  **0 与 180 的区分纯算法不可靠** —— 中文页面没有重力先验，只有字形的上下不对称，噪声大。
* ELSYC（HOG+SVM 的文档方向件，理论上是这一格最干净的免模型外候选，因为训练好的 SVM 文本模型就在仓里）
  本轮**没核实成功**：`cdeold/elsyc` 的 LICENSE 与模型文件路径在 main/master 都 404，PyPI 也查无此包。
  所以它现在只能记"未核实，不列候选"，不能写成"可用"。
* 结论：**这一格先空着，用人工兜**（C-4 早就把人工四角定成主交互）。#9 的比对基准我已经记在表里，
  将来店主特批或 PaddleOCR 给出口头/书面确认，直接按那条 sha256 落文件即可，不用重查。

---

## 四、真正含糊的地方（不是"缺证据"，是"证据两读"——这几条一定会被重打）

1. **RapidOCR `LICENSE` 第 1 行的 "All rights reserved"，和同一个文件里完整的 Apache-2.0 授权并存。**
   判据 3 按字面执行就是硬否决。但判据 3 立起来是因为 DocScanner 那份 LICENSE **只有**
   "Copyright © Hao Feng 2024. All Rights Reserved."、一句授权都没有；而 "All rights reserved"
   是 BSD-3-Clause 标准句式的第二行，OpenCV 改 Apache 之前、`libfacedetection.train`（BSD-3）都带这句 ——
   按字面执行会把我们最想要的两个无权重/干净权重替代一起否掉。**我这轮的口径**：同一文件里完全没有授予
   任何权利的语句才叫否决；RapidOCR 因此不是因为第 1 行被降档，而是因为权重那一句落不到上游（#7）被标
   UNVERIFIED。**这个口径要店主明确一次**，否则下次换一个仓碰到同样的句子又要吵。
2. **"点名模型"这件事写在 README 而不是 LICENSE。** #1 MODNet 和 #6 SAM2 的权重授权，正文都在 README
   （两份 LICENSE 都是未改的 Apache-2.0 模板，`model|weight|checkpoint` 一律 0 命中）。判据 1 说的是
   "README 徽章不算证据"，而这两条是**权利人对自己作品写的明文授权语句**，不是徽章。DocAligner 之所以出局，
   区别不在"写在哪个文件"，而在**这句话根本不存在**。如果这个边界不被认可，那 #1 也要一起打回，
   那条线就没有模型可用了 —— 所以要提前问，不要等到打包那天。
3. **权重在不在仓库树内，我当成第二把尺子**（这是判据 2 的推论，写出来免得下次又当新论点）：
   在树内 = 权利人自己把文件放进了一个有许可的仓（#3 UVDoc、OpenCV 的 haar XML）→ 仓许可直接覆盖；
   在树外 = 只能靠 README/模型卡的一句话（#1 #6 #7 #9），风险随"中间人数量"上升：
   SAM2 零中间人（Meta 自家 CDN + 哈希闭环）→ CLEAN；PP-OCR 一层转换者且自引的文件不存在 → UNVERIFIED；
   retinaface 两层不明 → 出局。
4. **训练数据集的条款是另一条独立的线，本轮没闭环。** WIDER FACE 官方页已迁移（只取到
   "The page was moved to this link"），条款正文**我没读到**。任何人脸检测件都吃这一条：现在的 retinaface、
   候选里的 YuNet / libfacedetection、连 OpenCV 的 haar 级联（2014 年前后发布，训练数据出处没记载）。
   Places2（LaMa 训练集）也是同一类问题。**这不是"版权授予缺失"，是"数据来源合规"，两条不同**；
   但如果"有版权风险就不要"要贯彻到数据层，那人脸这一整条线都得单独过一次，别只查 LICENSE。
5. **modnet.onnx 的字节来源只查到"是 MODNet"，没查到"等于作者发布的那一份"。** 我们这份是从 Hivision 的
   release 取的；MODNet 上游既不给校验和、也不发 ONNX 实体 —— README L72 明写 ONNX 版是
   "provided by @manthan3C273" 用仓里 `onnx/` 的代码**转**出来的。我能给的证据是图内三分支命名
   `lr_branch / hr_branch / f_branch` + producer pytorch 1.7 / opset 11，加上它与竞品 `07c308cf` 逐位相同。
   授权那侧够了（Apache-2.0 且点名 models，容器格式不影响权重授权），**但台账里别把它写成"上游哈希已核实"** ——
   它没被核实，因为上游没发。
6. **SAM2 每个源码文件头写着 "Copyright (c) Meta Platforms, Inc. and affiliates. All rights reserved."**
   和 #4 判据 3 的字面撞。同一段注释紧接着写 "This source code is licensed under the license found in the
   LICENSE file in the root directory"，而且 LICENSE + README 是 Apache-2.0 含 checkpoint。
   我按 Meta 的模板头处理，不否决。**登记在这儿**，免得以后有人拿这一行重来。
7. **"读不到授权"和"读到禁止"在结论上我按店主裁定等同处理**（#2 就是这种情况）。
   但台账里必须一直分开写，因为两者的补救成本完全不同：前者可能一句话就能补（#7 #9 只要上游给一句确认），
   后者永远补不了（#10 GPL-3.0、#13 AGPL-3.0、DocScanner）。

---

## 五、这份台账之后要动的东西（本轮都没动产品代码）

* `idphoto/retinaface-resnet50.onnx` 与其 `.provenance.json`：按 DocAligner 同规则移出内核默认权重路径，
  隔离不删除。`capabilities/idphoto.py:165-169` 与 `shared/paths.py:38` 里的引用随之降级（现在就是
  `WEIGHT_MISSING` + 警告，不需要新代码路径）；眼区判据按 §3.A-1 换实现，换完要重跑模糊预检的阈值标定
  （`EYE_SHARP_MIN` 是拿眼区标定的，判据位置变了阈值不能沿用）。
* `capabilities/idphoto.py:28` 的 `"rvm_mobilenetv3"` 名字该摘掉（#10 VETOED，留着就等于留一个
  合法用户不会用到的入口）。
* §8 表里三行的口径要跟着改：OCR 那行从"RapidOCR（Apache-2.0）"改成 **UNVERIFIED，改自转 + 取确认**；
  手写擦除那行从"LaMa…需法务闭环"改成 **不集成，M2 走 cv2.inpaint，指标重测**；
  笔刷吸附 SAM2 那行**维持**（本轮按四条判据复核通过，含哈希闭环）。
* 每个 `.provenance.json` 的 `license` 字段从此只允许三值 `CLEAN / UNVERIFIED / VETOED`，
  而且 `licenseFile` 那栏**必须填读过的正文原句**（不是 URL，不是徽章名）。#7 那种"README 指向一个不存在的文件"
  要在 `GET /api/status` 的 `problems` 里报出来：字段齐不等于许可闭环。
