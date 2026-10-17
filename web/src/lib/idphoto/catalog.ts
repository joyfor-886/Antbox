/*
 * catalog.ts —— 目录的读取入口：分类从数据里推、搜索用中文子串、自定义尺寸造同形状条目。
 *
 * 三点设计：
 *   1. 分类 chips 由 `ID_PHOTO_SPECS` 的 category 去重得到，不写死列表 —— 数据文件加一类，
 *      界面自动多一个 chip，不会出现「界面有 chip 但数据里没条目」的漂移。
 *   2. 目录只有正式全称（「中小学教师资格考试报名照片」），店员嘴里说的是「教资」。
 *      所以下面带一张口语别名表；**数据文件将来补了 aliases 字段就该把这张表删掉**，
 *      在那之前它是界面上唯一的一份口语桥。表里查不到的 id 自然落空，不报错。
 *   3. 自定义条目造出来就是同一个 IdPhotoSpec 形状（id 以 custom- 开头），
 *      于是卡片、约束、出图计划三条路径只有一份代码。
 */
import { ID_PHOTO_SPECS, mmToPx, pxToMm, type IdPhotoSpec } from "@/data/idphoto-specs"

import { resolveOrigin, type SpecOrigin } from "./constraints"

export type PickerEntry = {
  spec: IdPhotoSpec
  origin: SpecOrigin
}

/** 目录全量（含未核实条目 —— 它们可选，只是必须被标明）。 */
export const CATALOG_ENTRIES: PickerEntry[] = ID_PHOTO_SPECS.map((spec) => ({
  spec,
  origin: resolveOrigin(spec),
}))

/** 分类 chips：按数据里出现的顺序去重，绝不硬编码。 */
export const CATEGORIES: string[] = Array.from(new Set(ID_PHOTO_SPECS.map((s) => s.category)))

const CATALOG_IDS = new Set<string>(ID_PHOTO_SPECS.map((s) => s.id))

/**
 * 从存储恢复 id 列表时的宽松校验：目录里的 id，或任何自定义 id 形态。
 * 宽松是必要的 —— 首屏自定义条目还没反序列化完时，严格校验会把店员的收藏清空。
 * 真正找不回条目的 id 在渲染时按 `specById` 落空过滤掉。
 */
export function isPlausibleSpecId(id: string): boolean {
  return CATALOG_IDS.has(id) || id.startsWith("custom-")
}

/**
 * 店员的口语说法 → 条目 id。写这张表的理由见文件头第 2 点。
 * 「公务员」这类全称里已有的词不必收，搜索本来就能命中；这里只收全称里**没有**的说法。
 */
const COLLOQUIAL: Record<string, string[]> = {
  guokao: ["国考", "公考", "中央机关"],
  "shengkao-guangdong": ["省考", "广东省考"],
  "jiaoshi-zige": ["教资", "教师资格证", "幼师", "教师考试"],
  fakao: ["法考", "司考", "司法考试"],
  jingjishi: ["经济师", "初级经济师", "中级经济师", "人力", "专技"],
  "yijian-zhizaoshi": ["一建", "建造"],
  "xiaofang-gongchengshi": ["消防工程师", "一消", "消防"],
  "zhiye-yaoshi": ["药师", "药店"],
  "zhongguo-shehui-gongzuo-zhe": ["社工", "社工师", "社区工作者"],
  putonghua: ["普测", "语文老师"],
  "xuexinwang-caiji": ["学信网", "毕业照", "图像采集", "新华社采集", "大一寸蓝底"],
  "cet-46": ["四六级", "英语四级", "英语六级"],
  ncre: ["计算机等级", "电脑等级", "二级", "wps"],
  "cpa-zhuce-kuaijishi": ["注册会计师", "注会"],
  "chuji-kuaiji": ["初级会计", "初级会计师", "会计证"],
  "zhongji-kuaiji": ["中级会计", "中级会计师"],
  shenfenzheng: ["身份证", "二代证", "办身份证"],
  "shebao-ka": ["社保卡", "社保", "医保卡"],
  jiashizheng: ["驾照", "换驾照", "增驾"],
  "jiashizheng-tijian": ["驾驶人体检", "体检表", "换证体检", "三力测试"],
  puhu: ["护照", "办护照"],
  "gangao-tongxingzheng": ["港澳通行证", "港澳", "通行证", "办港澳"],
  "meiguo-qianzheng": ["美签", "签证"],
  "hushi-zhiye": ["护士证", "护理"],
  "yishi-zhiye": ["医师证", "执业医师"],
  gaokao: ["高考", "高三"],
  kaoyan: ["考研", "研招", "硕士"],
  "shiye-danwei": ["事业编", "事业单位", "考编", "在编"],
  "jiuye-dengji": ["就业证", "失业证", "就业创业证"],
  "daoyou-zige": ["导游证", "带团"],
}

const ALIAS_INDEX = new Map<string, string[]>(Object.entries(COLLOQUIAL))

/** 一条搜索文本 = 名称 + 分类 + 公告说明 + 机构名 + 口语别名（小写，便于英文缩写命中）。 */
function searchKeyOf(spec: IdPhotoSpec): string {
  const aliases = ALIAS_INDEX.get(spec.id) ?? []
  return [spec.label, spec.category, spec.note, spec.sourceTitle, ...aliases].join(" ").toLowerCase()
}

/** 目录条目的搜索文本先建好；自定义条目按 id 现建（数量小，够用）。 */
const CATALOG_KEYS = new Map<string, string>(CATALOG_ENTRIES.map((e) => [e.spec.id, searchKeyOf(e.spec)]))
const CUSTOM_KEYS = new Map<string, string>()

function keyOf(spec: IdPhotoSpec): string {
  if (!spec.id.startsWith("custom-")) {
    return CATALOG_KEYS.get(spec.id) ?? searchKeyOf(spec)
  }
  const cached = CUSTOM_KEYS.get(spec.id)
  if (cached != null) return cached
  const built = searchKeyOf(spec)
  CUSTOM_KEYS.set(spec.id, built)
  return built
}

/** 中文子串匹配：按空白切词，所有词都要命中；不引模糊库。 */
export function matchQuery(query: string, key: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter((t) => t.length > 0)
  if (tokens.length === 0) return true
  return tokens.every((t) => key.includes(t))
}

/** 已核实 → 自定义 → 未核实；同档按分类、再按名称排。 */
function originRank(origin: SpecOrigin): number {
  if (origin === "verified") return 0
  if (origin === "custom") return 1
  return 2
}

export function filterEntries(entries: PickerEntry[], query: string, category: string | null): PickerEntry[] {
  const out = entries.filter((entry) => {
    if (category != null && entry.spec.category !== category) return false
    return matchQuery(query, keyOf(entry.spec))
  })
  return out.sort((a, b) => {
    const d = originRank(a.origin) - originRank(b.origin)
    if (d !== 0) return d
    if (a.spec.category !== b.spec.category) return a.spec.category.localeCompare(b.spec.category, "zh-Hans-CN")
    return a.spec.label.localeCompare(b.spec.label, "zh-Hans-CN")
  })
}

/** 按 id 找回条目（最近使用 / 收藏只存 id，所以自定义条目也要能反查）。 */
export function specById(id: string, customs: IdPhotoSpec[]): IdPhotoSpec | null {
  const inCatalog = ID_PHOTO_SPECS.find((s) => s.id === id)
  if (inCatalog) return inCatalog
  return customs.find((s) => s.id === id) ?? null
}

export function entryOf(spec: IdPhotoSpec): PickerEntry {
  return { spec, origin: resolveOrigin(spec) }
}

// ── 自定义尺寸 ─────────────────────────────────────────────────────────────
export type CustomUnit = "mm" | "px"

export type CustomSpecDraft = {
  name: string
  unit: CustomUnit
  width: number
  height: number
  /** 单位选毫米时必填；选像素时可留空，留空就不显示点数、也不反推毫米。 */
  dpi: number | null
  kbMax: number | null
  bg: string[]
}

/** 底色选项：目录里出现过的说法都在这里，界面按店里话术列。 */
export const BG_CHOICES = ["白", "蓝", "红", "深蓝", "浅灰"]

export const DPI_MIN_ALLOWED = 72
export const DPI_MAX_ALLOWED = 1200

/** 校验自定义草稿；返回中文问题清单，空数组即通过。 */
export function validateDraft(draft: CustomSpecDraft): string[] {
  const problems: string[] = []
  if (draft.name.trim().length === 0) problems.push("给这一档起个店里叫得出的名字。")
  const edgeOk = (n: number) => Number.isFinite(n) && n >= 20 && n <= 8000
  if (!edgeOk(draft.width) || !edgeOk(draft.height)) {
    problems.push(draft.unit === "mm" ? "毫米边长请填 20 到 8000 之间。" : "像素边长请填 20 到 8000 之间。")
  }
  if (draft.unit === "mm" && draft.dpi == null) {
    problems.push("毫米要换算成像素才能出图，请补一个每英寸点数，店里常用 300。")
  }
  if (draft.dpi != null && (draft.dpi < DPI_MIN_ALLOWED || draft.dpi > DPI_MAX_ALLOWED)) {
    problems.push(`每英寸点数请填 ${DPI_MIN_ALLOWED} 到 ${DPI_MAX_ALLOWED} 之间。`)
  }
  if (draft.kbMax != null && !(draft.kbMax >= 1 && draft.kbMax <= 20000)) {
    problems.push("文件大小上限按 KB 计，请填 1 到 20000 之间。")
  }
  if (draft.unit === "px" && draft.dpi != null && (draft.width > 4000 || draft.height > 4000)) {
    problems.push("像素这么大还带了点数，确认一下是不是把毫米填错栏了。")
  }
  return problems
}

function today(): string {
  const now = new Date()
  const day = (n: number) => String(n).padStart(2, "0")
  return `${now.getFullYear()}-${day(now.getMonth() + 1)}-${day(now.getDate())}`
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

/**
 * 把草稿落成一条目录同形状的条目。
 * 毫米档：像素由**店员自己填的点数**换算，说明里写明是换算结果，不冒充公告值；
 * 像素档：没填点数就 null —— 不反推毫米，跟目录里那条约定一致。
 */
export function buildCustomSpec(draft: CustomSpecDraft): IdPhotoSpec {
  const edge = (n: number) => Math.round(n)
  let widthMm: number | null = null
  let heightMm: number | null = null
  let widthPx: number | null = null
  let heightPx: number | null = null
  const declaredDpi = draft.dpi

  if (draft.unit === "mm" && declaredDpi != null) {
    widthMm = edge(draft.width)
    heightMm = edge(draft.height)
    widthPx = mmToPx(widthMm, declaredDpi)
    heightPx = mmToPx(heightMm, declaredDpi)
  } else if (draft.unit === "px") {
    widthPx = edge(draft.width)
    heightPx = edge(draft.height)
    if (declaredDpi != null) {
      widthMm = round1(pxToMm(widthPx, declaredDpi))
      heightMm = round1(pxToMm(heightPx, declaredDpi))
    }
  }

  const sizeText =
    draft.unit === "mm"
      ? `${widthMm}×${heightMm} 毫米按 ${declaredDpi} 点数换算成 ${widthPx}×${heightPx} 像素`
      : `${widthPx}×${heightPx} 像素${declaredDpi != null ? `（点数 ${declaredDpi}，毫米由它换算）` : "（没填点数，所以不写毫米）"}`

  return {
    id: `custom-${Date.now().toString(36)}-${Math.floor(Math.random() * 1296).toString(36)}`,
    label: draft.name.trim(),
    category: "自定义",
    widthMm,
    heightMm,
    widthPx,
    heightPx,
    dpi: declaredDpi,
    fileLimitKb: draft.kbMax,
    bg: draft.bg.length > 0 ? draft.bg : null,
    note: `店里自定的这一档：${sizeText}。不是官方公布的规格，受理点认不认由店员判断；作废时可以直接删。`,
    source: "",
    sourceTitle: "店内自定义",
    checkedAt: today(),
  }
}
