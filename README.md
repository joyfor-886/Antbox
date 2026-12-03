# 蚂蚁工具箱（AntBox）

面向图文快印店 / 社区文印店的本地桌面工具：证件照、图片矫正、批量套打，全部在本机处理，不上传照片。

## 工作面

| 工作面 | 路由 | 干什么 |
|---|---|---|
| 工作台 | `/` | 快速开始按钮（拖入即开工）、收件箱（文件夹监听）、最近批次、本机状态 |
| 证件照 | `/toolbox/idphoto` | 抠图换底、取景、模糊预检、本地模型放大 |
| 图片矫正 | `/toolbox/imagefix` | 拍照 / 截图 → 找边校正（可选） → 色彩增强（可与校正分离） / 拉直 → 手写擦除 → 打印 / 导出 |
| 批量套打 | `/toolbox/batch` | 模板底图 + 名单 / 照片 → 载入点绑定 → 拼版 → PDF / 打印 |
| 打印 / 导出 | `/toolbox/print` | 图片矫正的送印与 PDF 导出 |

## 怎么跑

```bash
# 内核（127.0.0.1:26791）
.venv/bin/python -m kernel.api

# 前端（127.0.0.1:5173）
npm --prefix web run dev

# 状态
curl -s http://127.0.0.1:26791/api/status
```

验证：

```bash
.venv/bin/python -m pytest -q
npm --prefix web run typecheck
npm --prefix web run test
npm --prefix web run build
```

测试数不要写死在文档里，以实跑输出为准。

## 目录

```text
kernel/
  api/           HTTP、暂存、错误信封
  capabilities/  idphoto / imagefix / batch / generative
  engine/        idphoto / imagefix / batch 算法
  shared/        paths / inference / imageio / pdf / model_registry
  models/        权重外置（不进版本库）
  tests/
web/src/
  pages/         HomePage / ImageFixPage / IdPhotoPage / PrintPage / BatchPage
  ui/            Shell / Topbar / Panes / Button / 编辑器
  lib/           kernel-client 与各工作面状态
  styles/        app.css + shell.css + base-reset.css
pack/            PyInstaller 与 assemble.py
desktop/         Electron 本地演示壳
samples/         可溯源样张与批量套打夹具
docs/            UIUX.md、THIRD_PARTY_NOTICES.md、MODEL-LIBRARY.md、PRINT-CENTER-PLAN.md
```

## 文档

- [ANTBOX.md](ANTBOX.md)：产品边界、HTTP 契约、能力清单、数据 / 打包 / 裁定。
- [docs/UIUX.md](docs/UIUX.md)：UI/UX 底线与复用清单。
- [docs/THIRD_PARTY_NOTICES.md](docs/THIRD_PARTY_NOTICES.md)：权重、依赖、样张许可与禁止清单。
- [docs/MODEL-LIBRARY.md](docs/MODEL-LIBRARY.md)：逐环节推荐模型、本机可下载性、打包必需/备选/不出货定位。

## 硬约束

- 权重永远外置，不进 exe / `_internal` / 版本库；缺权重只降级，不抛异常。
- 产品路径不得有任何外发模型请求；云端 provider 已拉黑。
- 原图永不覆盖；真实样张不进版本库、不转发。
- 内核不得 import 任何 UI 框架。
- 命名不带版本号：页面 `*Page.tsx`，共享 UI 在 `web/src/ui/`，CSS 前缀 `ab-`。

## 当前未实现

- `toolbox.imagefix.scan@1`：整页流水线编排。
- `toolbox.idphoto.generative_repair@1`：生成式精修实验桩，默认关闭。
- HEIC 默认不支持（`pillow-heif` 二进制 wheel 为 GPLv2，按 D-3 不随包）。
- Windows 3.13 冻结包需在 Windows 上构建与验证；本机 macOS 只验证开发态与 spec。
