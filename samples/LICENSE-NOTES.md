# LICENSE NOTES — 蚂蚁工具箱样张来源许可记录（2026-10-17）

以下每条均为**实际抓取/读到的文本**，未读到的标「未声明」。

## 1. mzucker/page_dewarp（real/pagedewarp_*.jpg，4 张）
- 抓取方式：`gh-proxy → raw.githubusercontent.com/mzucker/page_dewarp/master/LICENSE.txt`
- 读到的关键句：`MIT License` / `Copyright (c) 2016, Matt Zucker`
- 再分发：MIT 允许再分发（保留版权声明）。示例图为仓库内 example_input 实拍照片。

## 2. cvlab-stonybrook/DewarpNet（real/dewarpnet_*.png，4 张）
- 抓取：`.../DewarpNet/master/LICENSE`
- 读到的关键句：`MIT License` / `Copyright (c) 2019 CVLab@StonyBrook`
- README 未对 eval/inp 图片单独声明数据许可（只链接 doc3D 数据集）→ **数据层面未声明**，代码为 MIT。

## 3. DocUNet benchmark（real/docunet_*.png，4 张）
- 抓取：`hf-mirror.com/datasets/AndrewDufren/DocUnet/raw/main/README.md`
- 读到的关键句：front-matter `license: apache-2.0`（**镜像上传者声明**）
- zip 内目录名为 `DocUNet_from_DocAligner`，即 DocsaidLab 重打包的 DocUNet（Ma et al., CVPR 2019）实拍输入图。原始 DocUNet 官方条款未读到 → 原始来源**未声明**；镜像声明 apache-2.0 仅为第三方转述。

## 4. DocsaidLab/DocAligner（未入选产物；仅作为 #3 的重打包方记录）
- 抓取：`.../DocAligner/main/LICENSE`
- 读到的关键句：`Apache License Version 2.0, January 2004`
- 仓库 docs/ 图：`run_test_card.jpg` 为真实证件照（备选未用）；`example_dataset.jpg` 为代码截图（已拒收）。

## 5. tanguymagne/UVDoc 与 UVDoc-Dataset（未采用）
- 抓取：`.../UVDoc/main/LICENSE`、`.../UVDoc-Dataset/main/LICENSE`
- 读到的关键句：`MIT License` / `Copyright (c) 2023 Tanguy MAGNE`
- 数据：`UVDoc_final.zip`(29.5GB)/`UVDoc_benchmark.zip`(775MB)/`UVDoc_raw.zip` 在 igl.ethz.ch 可达；但 raw=空白弯曲纸、final=纹理合成图 → 不符合「实拍纸质文档」要求，未采用。仓库 img/header.jpg 为论文拼图（已拒收）。

## 6. SCUT-DLVCLab/SCUT-EnsExam（未能获取）
- 抓取：仓库 README（已存 `_work/SCUT-DLVCLab_SCUT-EnsExam_main_README.md`）
- 读到的关键句：`available for non-commercial research purposes only`；`CC BY-NC-ND 4.0 License`；需填申请表+机构盖章+人工审核（1–5 工作日）后经邮件取得下载链接；仓库内无任何样例图（sizeKB=40）。
- 结论：**申请制 + 非商业 + 禁止再分发**，本次未使用。若要做手写擦除定量基线，建议走正式申请。

## 7. Voxel51/scanned_receipts（已拒收）
- 抓取：`hf-mirror .../scanned_receipts/raw/main/README.md`
- 读到的关键句：front-matter `license: cc-by-4.0`；来源 ICDAR-SROIE 竞赛页。
- 拒收原因：目检为平板扫描件（无透视/阴影），不是相机实拍照片。

## 8. ift/handwriting_forms（已拒收）
- 抓取：`hf-mirror .../handwriting_forms/raw/main/README.md`
- 读到的关键句：front-matter `license: openrail`
- 拒收原因：parquet 内为 2460×350 的裁条扫描图（VIZTER 风格行切图），非实拍。

## 9. vivansxu/exam_paper_dataset（未采用）
- GitHub API 返回 `license: None`；README 全文仅一句：`create exam paper dataset for handwritten erasing job using CycleGANs`
- 目录为 exam_paper/*.png + handwritten/*.png（573+998 张，无相机实拍目录 raw_course_scans / real_own_photos）。**许可未声明**，未采用。

## 10. real/own_img*.jpg（8 张）与 real/course_notes_*.jpg（3 张）——来源无法溯源 ⚠️
- 这 11 张是前一个 agent 下载在 `_work/cand/`（文件名 `as_real_own_photos_*`、`as_raw_course_scans_*`）。
- 已尝试：GitHub repo 全文搜索（0 结果）、grep.app（429）、sourcegraph（防火墙拦截）、HF 数据集搜索、猜测 raw 路径——均无法定位源仓库。
- 目视验真：**全部是真实相机/手机拍摄的纸质文档**（波斯语教材/英文手写课程笔记等），不是截图或渲染图。
- 许可结论：**未声明（来源不明）**。已在 MANIFEST 标 `source_url: unknown`。仅限内部算法测试，**不得对外再分发或并入产品资产**。

## 11. wechat_synth_*.jpg（2 张）
- 由本目录内已验证实拍图重采样（长边 1280）+ JPEG q72 重编码生成，MANIFEST 中标 `synthetic_downscale: true`，是**模拟件**，不冒充真实微信图。许可随母图。

## 缺失桶说明
- 「铅笔」「红笔批改」两桶在公开可溯源素材中未命中（红笔仅见手写标注色，未见教师批改痕迹）。

## 2026-11-06 处置：不可溯源样张移出仓库

`real/own_img*.jpg`（8 张）与 `real/course_notes_*.jpg`（3 张）、`real/wechat_synth_course_notes_9.jpg`
（由 own/course 母图派生的模拟件）共 12 张，来源仓库与许可**无法溯源**（见第 10 条），
已按「不予对外再分发」从版本库移出，挪到本机 gitignored 的 `_samples/untraceable/` 目录，
仅保留在本机做算法测试。仓库内 `samples/real/` 现只留 13 张可溯源样张
（page_dewarp / DewarpNet / DocUNet 三族 + 其派生模拟件）。
`kernel/tests/artifacts/classical_bench.json` 仍保留这 12 张的历史判决记录，但对应闸门
只在样张被放回 `samples/real/` 时才活跑。
