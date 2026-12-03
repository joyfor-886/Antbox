---
name: 蚂蚁工具箱（AntBox）
description: 图文快印店的本地打印工作台：证件照 / 图片矫正 / 批量套打
colors:
  celadon-bg: "#e6f5ef"
  sky-wash: "#eaf1fc"
  lilac-wash: "#f3e9fb"
  ink: "#153230"
  ink-2: "#2f4a47"
  muted: "#566f6a"
  faint: "#5d726d"
  celadon-teal: "#0f7a75"
  teal-deep: "#0a5d5f"
  coral: "#d97757"
  coral-text: "#b65a3f"
  paper: "#fffdf9"
  brand-green: "#1f5b3d"
  gold-ink: "#f2e6cf"
  gold: "#c9b68d"
typography:
  heading:
    fontFamily: "var(--sans)"
    fontSize: "18px"
    fontWeight: 600
    lineHeight: "1.25"
  body:
    fontFamily: "var(--sans)"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: "1.45"
  label:
    fontFamily: "var(--sans)"
    fontSize: "12px"
    fontWeight: 500
    lineHeight: "1.3"
  paper-serif:
    fontFamily: "var(--serif)"
    fontSize: "12px"
rounded:
  sm: "8px"
  md: "12px"
  lg: "18px"
  xl: "22px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
components:
  button-primary:
    backgroundColor: "{colors.celadon-teal}"
    textColor: "#ffffff"
    rounded: "{rounded.md}"
    padding: "0 15px"
    height: "38px"
  button-secondary:
    backgroundColor: "rgba(255, 255, 255, 0.34)"
    textColor: "{colors.ink-2}"
    rounded: "{rounded.sm}"
    height: "32px"
  chip:
    backgroundColor: "{colors.teal-soft}"
    textColor: "{colors.teal-deep}"
    rounded: "{rounded.pill}"
  field:
    backgroundColor: "rgba(255, 255, 255, 0.38)"
    textColor: "{colors.ink-2}"
    rounded: "{rounded.sm}"
    height: "32px"
---

# Design System: 蚂蚁工具箱（AntBox）

## Overview

**Creative direction: 现有四主题视觉（青瓷默认 · 墨金同构暗色 · 粉 · 蓝），不另立隐喻。**

AntBox 的界面是「玻璃工作台」：柔光渐变背景上叠半透明白色卡片，靠 blur、内高光和 1px 亮边表现层次；纸面（画布、打印预览）是唯一不透明的实体，其余 UI 退到它后面。默认主题「青瓷」以淡青绿底 + 墨青文字 + 青瓷绿强调；「墨金」是同一套 token 角色的暗色变体（金 `#c9b68d` 接替青瓷绿的角色），粉/蓝为同壳换色的备选主题。

密度是 Operate 口径：信息密、装饰少、强调色只给动作和选中态。组件气质是**「安静、精确、纸在前」**。

**Key Characteristics:**
- 玻璃卡片 + 柔光渐变底；纸面是全系统最亮、最实的表面。
- 单一强调色（青瓷绿 / 暗色下为金）承担全部主操作与选中态。
- 大圆角外壳（22px 卡片）与紧凑控件（8–12px）形成层级，不做全站同半径。
- 文字最小 11px（可见文案），数据用等宽数字（`tabular-nums`）。**口径与 `docs/UIUX.md` §4 一致**：11px 是“新增或触碰的文案”的下限；现有代码里仍有 8–10.5px 的遗留标签，碰到时按 11px 收敛，不扩大债务。

## Colors

青瓷一族的青绿 + 墨青中性 + 珊瑚警示，外加暗色主题的金。渐变底承担氛围，强调色不参与装饰。

### Primary
- **青瓷绿 Celadon Teal**（#0f7a75）: 主按钮、选中态、进度与焦点环；暗色主题由 **哑金 Gold**（#c9b68d）接替。
- **深青 Teal Deep**（#0a5d5f）: 强调文字（链接、数字强调）、主按钮渐变终点。

### Neutral
- **墨青 Ink**（#153230）: 标题与主文字。
- **次墨 Ink-2**（#2f4a47）: 正文与控件文字。
- **雾灰 Muted / Faint**（#566f6a / #5d726d）: 说明、次要信息。
- **纸白 Paper**（#fffdf9）: 画布与打印预览的纸面，全系统最亮表面。
- **青瓷底 / 天青 / 薄紫**（#e6f5ef / #eaf1fc / #f3e9fb）: 135° 柔光渐变背景三站。

### Secondary
- **珊瑚 Coral**（#d97757）/ **珊瑚文字 Coral-Text**（#b65a3f）: 警示、待确认、删除确认；不做正向状态色。

### Named Rules
**The One Accent Rule.** 强调色只出现在主操作、当前选中与状态指示上，占单屏面积远小于 10%。它的稀有就是它的含义。
**The Paper-First Rule.** 纸面永远用 `--paper` 近白；装饰色、主题墨色不得铺到纸面上（暗色浮层配浅底文字的反例踩过坑）。

## Typography

**Body Font:** 系统无衬线栈（`--sans`：SF Pro / PingFang SC / 微软雅黑回退）
**Paper Serif:** 宋体栈（`--serif`：Songti SC / STSong / SimSun），只用于纸上文字与打印预览

**Character:** 单一无衬线承担全部 UI；宋体只属于「纸」。不引入展示字体，不放大字级对比。

### Hierarchy
- **Heading**（600，18px，1.25）: 页面/检查器标题。
- **Body**（400，13px，1.45）: 正文与列表；基础字号就是 13px。
- **Label**（500，12px，1.3）: 标签、表头、辅助信息；**可见文案下限 11px**。
- 数据列与计数用 `font-variant-numeric: tabular-nums`。

### Named Rules
**The 11px Floor Rule.** 界面新增或触碰的文案不得低于 11px；密度靠间距和层级做，不靠缩字。
**The One Family Rule.** UI 只用一套无衬线；衬线是纸面的专属，不得拿来做界面标题。

## Layout

四区网格：`nav 68–320px · files 200–360px · preview 1fr · inspector 264–440px`，行高为 64px 顶栏 / 1fr / 32px 状态条；顶栏、侧栏无底框，卡片是网格里的独立表面。

- 应用外框 padding 10px、卡片间距 10px；宽档呼吸 18px 外边距 / 64px 顶栏，≤1180 收紧为 14px / 56px。
- 分栏可拖拽（`.splitter`：拖动/键盘/双击复位/记忆），窄档进入 `is-compact`：导航 68px 图标轨、文件栏收成抽屉、检查器 272px（≤980 为 260px）。
- 断点：1320 / 1180 / 1120 / 980 / 900（900 以下只显示「窗口过窄」）。
- 画布类页面（图片矫正/打印）支持画板最大化：藏顶栏与两侧，Esc 退出，纸面按台面等比放到最大。

## Elevation & Depth

玻璃层叠体系，不是纯平面也不是重投影：

- 卡片：半透明白 + `backdrop-filter` blur + `inset 0 1px 0` 亮边 + `--shadow-card`（`0 10px 30px rgba(24,72,65,0.08)`）。
- 应用壳：`--shadow-shell`（`0 30px 80px rgba(24,72,65,0.18)`）。
- 暗色（墨金）：阴影换为 `0 18px 40px rgba(0,0,0,0.35)`，内高光换成金调（`rgba(255,246,226,0.06)`）。
- 抽屉/浮层必须实底（`--paper` 或 `--surface-menu`）：半透明玻璃压不住画布文字，这是踩过的坑。

### Named Rules
**The Solid Overlay Rule.** 覆盖在画布上的抽屉、菜单、提示条必须用实底或不透明白；玻璃只用于不遮挡内容的表面。

## Shapes

- 面板卡片 22px；抽屉/模态 16–18px；控件 8–12px；微型标签 6px；针脚状元素用 `999px` 全圆。
- 按钮按下 `scale(0.96)`；不使用统一“气泡圆角”，半径随层级递减。
- 1px 亮边（`--glass-border`）承担大圆角卡片的轮廓，不画实心描边。

## Components

组件语言：安静、精确、纸在前。所有控件继承 13px 字号与 `:focus-visible` 2px 青绿焦点环；原生表单控件一律 `accent-color: var(--teal)`（含暗色主题）。

### Buttons
- **Shape:** 主按钮 38px 高 / 14px 圆角；次按钮 32px / 10px；快捷圆钮 36px 正圆。
- **Primary:** 135° 青绿渐变（#0f8b86 → #0a656b），白字 12px/600；暗色主题换金渐变与深墨字。
- **Hover / Focus:** hover 提亮背景；focus-visible 2px 青绿环；active 缩放 0.96。
- **Secondary / Ghost:** 玻璃描边按钮（白 0.34 底 + `--glass-border`）；ghost 仅文字色变化。

### Chips
- **Style:** 胶囊（999px），淡青底 + 深青字；状态点用 5px 圆点（绿/珊瑚）。
- **State:** 选中 `--selected-bg`；暗色主题 chip 改深底金字（#191a1d 底 / #f2e6cf 字）。

### Inputs / Fields
- **Style:** 26–32px 高、7–10px 圆角、玻璃描边、白 0.38 控制底；标签左、值右（`.field` 行）。
- **Focus:** 边框转青绿 + 2px soft ring；错误用珊瑚描边 + 珊瑚文字，不用图标轰炸。
- **Native controls:** checkbox/radio/range 必须 `accent-color` 主题化（默认浏览器蓝视为缺陷）。

### Navigation
- 侧栏：品牌区 + 五个入口 tag（四个工作面 + 打印 / 导出；图标 + 主名 + 一句副题）+ 最近批次 + 设置/反馈；选中态为整行实心青绿。
- 顶栏：眉题（页名）+ 标题 + 状态 pill + 主题菜单/用户中心；标题与眉题不得重复。
- 窄档：侧栏收为 68px 图标轨，文件栏收为抽屉（顶线入口 + 角标计数）。

### Segmented Control
- **Style:** 3px 内衬的胶囊容器（10px 圆角），按钮等分；选中为纸白底 + 细边。
- **Usage:** 模式切换（打印/导出、单件/拼版、纵向/横向）只用它，不用下拉替代两三个互斥项。

## Do's and Don'ts

### Do:
- **Do** 用 `--teal`（暗色用金）只标记动作与选中；每屏一个主按钮。
- **Do** 新页面先复用 `Shell / FilePane / Inspector / Button` 与既有 splitter 四件套。
- **Do** 覆盖画布的浮层用实底；抽屉、菜单、提示条都算。
- **Do** 首渲染跑双主题截图 + `npm run ui:audit`（未主题化控件/可见小字/溢出/pageerror 四查）。

### Don't:
- **Don't** 新增低于 11px 的可见文案，或把字号压到 10px 换密度。
- **Don't** 在纸面上使用主题墨色/玻璃底；纸面只允许纸白与印刷内容。
- **Don't** 原生 checkbox/radio/range 不设 `accent-color`（会出现浏览器默认蓝）。
- **Don't** 用嵌套 grid 安放命名区 pane（FilePane/Inspector 必须直接落在 `.app` 四区网格）。
- **Don't** 三处重复同一句错误文案（顶栏、画布、检查器只留一处完整说明 + 简短状态）。
