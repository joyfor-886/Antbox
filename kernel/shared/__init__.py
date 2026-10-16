"""两个产品共用的底座：paths / inference / imageio / naming / pdf / printing。

M-1 第 4 步从 idphoto 抽出并泛化给证件照与试卷扫描两个模块（§12.2）。
**只放两个产品都要用的东西**；任何单一业务的判据、阈值、模型选型都属于
`kernel/engine/<module>/`，别写进这里，否则又变成两份各写一份的底座。

这里的每个模块都必须满足两条铁律（违反即返工）：

1. **零 UI 依赖**：不得 import PySide6/Qt 或任何 GUI 库，内核要在无显示环境跑。
2. **零外发网络**：产品路径里不得出现按次计费云调用、在线大模型、云 OCR。

版本口径：`KERNEL_VERSION` 只在内核侧自述，宿主与页面读 `/api/status` 时用它；
证件照算法层（`kernel/engine/idphoto/`）由主线单独迁移，基线哈希压在
`kernel/tests/baselines/idphoto-v9-algo-freeze.json`，与本版本号无耦合。
"""

KERNEL_VERSION = "0.1.0-m1"
