"""蚂蚁工具箱内核的共用底座（M-1 第 4 步：从 idphoto 抽出并泛化给两个产品）。

这里的每个模块都必须满足两条铁律（违反即返工）：

1. **零 UI 依赖**：不得 import PySide6/Qt 或任何 GUI 库，内核要在无显示环境跑。
2. **零外发网络**：产品路径里不得出现按次计费云调用、在线大模型、云 OCR。

版本口径：`KERNEL_VERSION` 只在内核侧自述，宿主与页面读 `/api/status` 时用它；
证件照算法层（`kernel/engine/idphoto/`）由主线单独迁移，基线哈希压在
`kernel/tests/baselines/idphoto-v9-algo-freeze.json`，与本版本号无耦合。
"""

KERNEL_VERSION = "0.1.0-m1"
