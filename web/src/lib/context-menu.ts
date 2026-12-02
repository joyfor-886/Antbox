/*
 * context-menu.ts —— 工作面对象右键菜单的纯计算层。
 *
 * 组件只负责渲染，位置、高度、危险动作两步确认在这里算清楚；
 * 这样窄窗口、长菜单和确认提示都能在 node 测试里直接验证。
 */
export type ContextMenuItem = {
  id: string
  label: string
  icon?: string
  shortcut?: string
  disabled?: boolean
  danger?: boolean
  confirmLabel?: string
  confirmNote?: string
  onSelect?: () => void
}

export type ContextMenuSection = {
  label?: string
  items: ContextMenuItem[]
  layout?: "stack" | "grid"
}

export type ContextMenuSource = {
  x: number
  y: number
  label?: string
  sections: ContextMenuSection[]
}

export type ViewportSize = { width: number; height: number }

export const CONTEXT_MENU_WIDTH = 240
const MENU_EDGE_MARGIN = 8
const MENU_PADDING = 12
const MENU_HEAD_HEIGHT = 28
const MENU_GROUP_LABEL_HEIGHT = 24
const MENU_SEPARATOR_HEIGHT = 7
const MENU_ITEM_HEIGHT = 32
const MENU_GRID_ROW_HEIGHT = 26
const MENU_GAP = 2
const MENU_NOTE_HEIGHT = 24

/** 首帧高度估算：真实高度渲染后由组件量一次再夹一次，这里只求接近值。 */
export function contextMenuHeight(source: ContextMenuSource, confirmingId: string | null): number {
  let height = MENU_PADDING + MENU_HEAD_HEIGHT
  let children = 0
  for (const section of source.sections) {
    if (!section.items.length && !section.label) continue
    if (section.label) height += MENU_GROUP_LABEL_HEIGHT
    if (section.layout === "grid") {
      height += Math.ceil(section.items.length / 3) * MENU_GRID_ROW_HEIGHT + Math.max(0, section.items.length - 1) * 3
    } else {
      height += section.items.length * (MENU_ITEM_HEIGHT + MENU_GAP)
    }
    children += 1
  }
  height += Math.max(0, children - 1) * MENU_SEPARATOR_HEIGHT
  const note = confirmingId && source.sections.some((section) =>
    section.items.some((item) => item.id === confirmingId && item.confirmNote),
  ) ? MENU_NOTE_HEIGHT : 0
  return height + note
}

export function clampContextMenuPosition(
  source: ContextMenuSource,
  viewport: ViewportSize,
  confirmingId: string | null = null,
  measuredHeight?: number,
): { x: number; y: number } {
  const height = measuredHeight && measuredHeight > 0 ? measuredHeight : contextMenuHeight(source, confirmingId)
  return {
    x: Math.min(
      Math.max(MENU_EDGE_MARGIN, source.x),
      Math.max(MENU_EDGE_MARGIN, viewport.width - CONTEXT_MENU_WIDTH - MENU_EDGE_MARGIN),
    ),
    y: Math.min(
      Math.max(MENU_EDGE_MARGIN, source.y),
      Math.max(MENU_EDGE_MARGIN, viewport.height - height - MENU_EDGE_MARGIN),
    ),
  }
}

export function flattenContextItems(sections: ContextMenuSection[]): ContextMenuItem[] {
  return sections.flatMap((section) => section.items)
}

export function findContextItem(sections: ContextMenuSection[], id: string): ContextMenuItem | undefined {
  return flattenContextItems(sections).find((item) => item.id === id)
}
