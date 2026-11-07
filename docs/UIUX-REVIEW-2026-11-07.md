# UI/UX 审查（2026-11-07）

> 范围：`web/src/**`（Vite + React 19 的 v17 手写 CSS 壳，约 7000 行 CSS + 6630 行 TSX）。
> 方法：按 `make-interfaces-feel-better` 的 16 条原则逐项机器扫 + 抽读组件，并对照既有
> `.scan-ux-shots/` 截图目视校验基线设计。**只读审查，未改代码**；下列「建议改」需你点头再落。
> 局限：本机无 headless 浏览器（未装 playwright），新加的擦除界面未能实截图；判断基于代码 +
> 既有截图（截图早于本轮改动，主要反映基线视觉）。

## 总体判断

这套界面**底子很好**，不是需要「救」的界面，而是「已经不错、还能再抠几处细节」。
它已经做对了大部分高价值原则：完整的设计 token、`-webkit-font-smoothing: antialiased`、
`prefers-reduced-motion` 尊重（2 处）、全局 `:focus-visible` 焦点环、滚动的细滚动条、
25+ 处 `tabular-nums`、`text-wrap: balance/pretty`、无 `transition: all`、`will-change` 只用在 transform。
玻璃拟态 + 大圆角 + 柔光背景的整体观感统一、克制、耐看。

下面是**值得改的点**（按影响排序）和**做得好的地方**（供后续保持）。

---

## 建议改（附 Before/After）

### 按下缩放的一致性（Scale on press）
| Before | After |
| --- | --- |
| 全局 `button:active` 用 `scale(0.97)`（`v17.css:72`） | 统一到 `scale(0.96)`（skill 规定值，且不低于 0.95；0.97 偏软、和 theme-dot 的 0.96 也不一致） |
| `.theme-dot:active` 单独写 `scale(0.96)`（`v17.css:2609`） | 删掉这处重复覆盖，统一走全局 0.96 |

> 影响小、纯一致性。桌面鼠标场景 0.97 也能接受，改 0.96 更「有回弹感」。

### 最小命中区（Minimum hit area）——桌面场景按「可点性」判断，非触摸
| Before | After |
| --- | --- |
| `.v17-model-btn`（擦除工具栏的撤销/导出/返回按钮）无显式高度，`.preview-foot .icon-btn` 24×24、`.v17-icon-btn--sm` 28×28、`store-card .icon-btn` 26×26 | 给这些**高频**小按钮补到 ≥32px 的可点高度（桌面比 40px 触摸线可放宽），或用 `::after` 把命中区扩到 ≥32×32；**不要**让相邻按钮命中区重叠 |
| 擦除工具栏 `.seg button` 高 24px、`.field .seg.mini button` 8.5px 字号 | 擦除是主要交互之一，其模式切换按钮建议至少 28px 高、11px 字号，别和密集的打印设置挤在一个尺寸档 |

> 说明：skill 的 40×40 是触摸目标标准；这是桌面应用，鼠标精度高，不必一律 40px，
> 但擦除工具栏这种要紧的控件偏小、且新代码最可能没被既有视觉档覆盖到，值得调。

### 动态数字的字宽稳定（Tabular numbers）——补两处遗漏
| Before | After |
| --- | --- |
| `.st-count b`（`v17.css:1644`，「3 / 5 可导出」）未设 `tabular-nums` | 加 `font-variant-numeric: tabular-nums` |
| `.grid-card .grid-meta`（`v17.css:3384`，文件大小 `1.38 MB`）未设 | 加 `font-variant-numeric: tabular-nums` |

> 整个项目 25+ 处已用 tabular-nums，只这两处动态数值漏了；补上避免计数/体积变化时数字抖动。

### 图片轮廓（Image outline）——已在容器层做到，无需改，仅备案
| 观察 | 结论 |
| --- | --- |
| `img` 本身无 `outline` | **但**缩略图外框 `.thumb`/`.dthumb` 已有 `border: 1px solid rgba(255,255,255,.8/.09)` + 轻 `box-shadow` 作轮廓 | 
> 图片轮廓原则通过容器边框+阴影已满足，**不需要**再给 img 加 outline。这条是我初审的误报，如实纠正。

---

## 做得好的地方（建议保持，别在后续重构里弄丢）

- **设计 token 完整**：`v17.css` 顶部一整套 `--ink/--teal/--glass-*/--shadow-*/--ease`，颜色与阴影集中管理，没有散落硬编码主色。
- **字体渲染**：`.v17-scope` 根上 `-webkit-font-smoothing: antialiased` + `-moz-osx-font-smoothing: grayscale`，macOS 上文字更清。
- **无障碍**：全局 `:focus-visible` 焦点环（`outline: 2px solid teal-soft; outline-offset: 2px`）；两处 `@media (prefers-reduced-motion: reduce)` 关掉动效；四角手柄是 `<button>` 带 `aria-label` 且支持方向键。
- **性能纪律**：全仓**无** `transition: all`；`will-change` 仅 1 处且只用于 `transform`；动画用 CSS transition（可中断）而非 keyframes。
- **文本排版**：`.insp-head h2` 用 `text-wrap: balance`、正文 `text-wrap: pretty`，避免孤字。
- **数字稳定**：25+ 处 `tabular-nums`，动态计数/尺寸/dpi 基本都覆盖。
- **视觉统一**：玻璃拟态、同心大圆角、柔光渐变，1440×900 下三栏布局信息密度与留白平衡得当（见 `.scan-ux-shots/03`、`/14`）。

---

## 建议顺手做（可选，不在 16 条内，但影响手感）

| 项 | 现状 | 建议 |
| --- | --- | --- |
| 新擦除界面的目视验收 | 本轮新增 `V17EraseEditor`，样式类齐全（`v17-erase-*` 全定义，含 `is-busy`/`is-restore` 态），但本机无 headless 浏览器未截图 | 起 `npm --prefix web run dev` 手动点一遍：涂抹/恢复/撤销/前后对比/导出擦前擦后，确认触感与命中区 |
| 空态文案 | `stage-empty`、擦除空态有文案 | 保持「人话」（已符合 §14.1，无内部标识） |

---

## 已落地（2026-11-07，`web/src/styles/v17.css`，typecheck + build 通过）

三处建议已改，均为低风险样式微调：

| 项 | 改动 | 位置 |
| --- | --- | --- |
| 按下缩放统一 0.96 | `button:active` 由 `scale(0.97)` 改 `scale(0.96)`；删掉 `.theme-dot:active` 的重复覆盖 | `v17.css:72` / `:2609` |
| 两处动态数字补 tabular-nums | `.st-count b`、`.grid-card .grid-meta` 加 `font-variant-numeric: tabular-nums` | `v17.css:1644` / `:3384` |
| 擦除工具栏命中区/字号 | `.v17-erase-toolbar .seg button` 提到 28px/12px、`.v17-model-btn` 提到 32px/12px（仅作用在擦除工具栏，不动全局 `.seg`/`v17-model-btn`） | `v17.css:3966-3971` |

> 未改：图片轮廓（容器已有边框+阴影，无需改）；其余 `prefers-reduced-motion` / focus-visible / tabular-nums 覆盖等已是良好状态。

---

## 一句话结论

**没有需要紧急修的 UI 缺陷。** 三处锦上添花项已落地。底座（token / 无障碍 / 性能 / 排版）相当扎实，建议保持现状的克制，不要为了「更好看」引入大改。
