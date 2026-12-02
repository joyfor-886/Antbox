import test from "node:test"
import assert from "node:assert/strict"

import { describeDeshadow, duplexSheetCounts, enhanceParamDefaults, twoPassReadingOrder, type FoldLine, type ImageFixStatusReport, type Quad, type ScanCurves } from "@/lib/imagefix/contract"
import {
  artifactHandleOf,
  defaultAvoidPrintedLines,
  derivePageRecipe,
  filterImages,
  humanizeKernelFailure,
  reconcileDewarpModel,
  resultFullUrlOf,
  resultPreviewOf,
  sameQuad,
  type RectifiedArtifact,
  type ScanPage,
} from "@/lib/imagefix/use-imagefix-workspace"
import { displayFailure } from "@/lib/kernel-client"
import { createTaskQueue } from "@/lib/imagefix/task-queue"
import {
  autoMapFields,
  isSafeColumnKey,
  matchRecordPhoto,
  parseCsvText,
} from "@/lib/batch/data"
import type { BatchTemplateField } from "@/lib/batch/types"
import { curvesOf, deformPins, edgeArc, pinsFromCurve, pickHandleIndices } from "@/ui/CornerEditor"

const QUAD_A: Quad = [[10, 10], [500, 10], [500, 700], [10, 700]]

function makeArtifact(over: Partial<RectifiedArtifact> = {}): RectifiedArtifact {
  return {
    handleId: "sha256:rectified",
    previewUrl: "data:image/jpeg;base64,rectified",
    width: 500,
    height: 700,
    marginPx: 24,
    marginOk: true,
    contentCut: { x: 24, y: 24, w: 452, h: 652 },
    contentCutRisk: false,
    needsReview: false,
    ...over,
  }
}

function makePage(over: Partial<ScanPage> = {}): ScanPage {
  return {
    uid: "p1",
    filename: "page1.jpg",
    bytes: 1234,
    localUrl: "blob:local",
    status: "ready",
    imageSize: { width: 600, height: 800 },
    detectedQuad: QUAD_A,
    quad: QUAD_A,
    quadEdited: false,
    flags: [],
    needsReview: false,
    rectified: makeArtifact(),
    ...over,
  }
}

test("artifactHandleOf and resultPreviewOf respect layer priority", () => {
  const baseOnly = makePage({
    rectified: makeArtifact({
      dewarped: { handleId: "sha256:dewarp-noop", previewUrl: "data:noop", applied: false },
    }),
  })
  assert.equal(artifactHandleOf(baseOnly), "sha256:rectified")
  assert.equal(resultPreviewOf(baseOnly), "data:image/jpeg;base64,rectified")

  const withDewarp = makePage({
    rectified: makeArtifact({
      dewarped: { handleId: "sha256:dewarp", previewUrl: "data:dewarp", applied: true },
    }),
  })
  assert.equal(artifactHandleOf(withDewarp), "sha256:dewarp")
  assert.equal(resultPreviewOf(withDewarp), "data:dewarp")

  const withEnhance = makePage({
    rectified: makeArtifact({
      dewarped: { handleId: "sha256:dewarp", previewUrl: "data:dewarp", applied: true },
      enhanced: { handleId: "sha256:enhanced", previewUrl: "data:enhanced", mode: "color", applied: true },
    }),
  })
  assert.equal(artifactHandleOf(withEnhance), "sha256:enhanced")
  assert.equal(resultPreviewOf(withEnhance), "data:enhanced")

  const withErased = makePage({
    rectified: makeArtifact({
      enhanced: { handleId: "sha256:enhanced", previewUrl: "data:enhanced", mode: "color", applied: true },
      erased: { handleId: "sha256:erased", previewUrl: "data:erased", applied: true },
    }),
  })
  assert.equal(artifactHandleOf(withErased), "sha256:erased")
  assert.equal(resultPreviewOf(withErased), "data:erased")

  const erasedNotApplied = makePage({
    rectified: makeArtifact({
      enhanced: { handleId: "sha256:enhanced", previewUrl: "data:enhanced", mode: "color", applied: true },
      erased: { handleId: "sha256:erased", previewUrl: "data:erased", applied: false },
    }),
  })
  assert.equal(artifactHandleOf(erasedNotApplied), "sha256:enhanced")
})

test("resultFullUrlOf uses the full latest artifact and keeps thumbnail fallback", () => {
  const baseId = `sha256:${"a".repeat(64)}`
  const erasedId = `sha256:${"b".repeat(64)}`
  const page = makePage({
    rectified: makeArtifact({
      handleId: baseId,
      previewUrl: "data:base-thumb",
      enhanced: { handleId: `sha256:${"c".repeat(64)}`, previewUrl: "data:enhanced-thumb", mode: "color", applied: true },
      erased: { handleId: erasedId, previewUrl: "data:erased-thumb", applied: true },
    }),
  })
  assert.equal(resultPreviewOf(page), "data:erased-thumb")
  assert.equal(resultFullUrlOf(page), `http://127.0.0.1:26791/api/staged/${encodeURIComponent(erasedId)}`)

  const fallback = makePage({ rectified: makeArtifact({ handleId: "", previewUrl: "data:only-thumb" }) })
  assert.equal(resultFullUrlOf(fallback), "data:only-thumb")
})

test("auto snapped polyline is preserved exactly through pins and apply", () => {
  const raw: [number, number][] = [[0, 0], [20, 5], [40, -8], [60, 9], [80, 0]]
  const pins = {
    top: pinsFromCurve(raw),
    right: pinsFromCurve(undefined),
    bottom: pinsFromCurve(undefined),
    left: pinsFromCurve(undefined),
  }
  assert.ok(pins.top.every((pin) => pin.auto && pin.sharp))
  const quad: Quad = [[0, 0], [80, 0], [80, 100], [0, 100]]
  assert.deepEqual(curvesOf(quad, pins).top, raw)
})

test("pickHandleIndices keeps hands sparse and gives none to a straight edge", () => {
  const zigzag = Array.from({ length: 17 }, (_, i) => [
    (i / 16) * 400,
    100 + (i % 2 === 0 ? 6 : -6),
  ] as [number, number])
  const picked = pickHandleIndices(zigzag, 0.2, 1.5)
  assert.ok(picked.length >= 1 && picked.length <= 7, `handles=${picked.length}`)
  assert.ok(picked.every((i) => i > 0 && i < 16))
  const straight = Array.from({ length: 17 }, (_, i) => [(i / 16) * 400, 100] as [number, number])
  assert.deepEqual(pickHandleIndices(straight), [])
})

test("deformPins drags one neighbourhood and leaves the far edge untouched", () => {
  const quad: Quad = [[0, 0], [400, 0], [400, 100], [0, 100]]
  const base = Array.from({ length: 15 }, (_, i) => ({
    pt: [(i + 1) * 25, 10] as [number, number],
    sharp: true,
    auto: true,
  }))
  const arc = edgeArc(base, quad[0], quad[1])
  const moved = deformPins(base, arc, 7, [0, 20], 0.24)
  assert.deepEqual(moved[7].pt, [200, 30])          // 手柄跟着指针走满位移
  assert.ok(moved[6].pt[1] > 10 && moved[6].pt[1] < 30)   // 邻点按余弦权重跟随
  assert.deepEqual(moved[0].pt, base[0].pt)         // 远端（175px > 96px 窗口）不动
  assert.deepEqual(moved[14].pt, base[14].pt)
})

test("pinsFromCurve only flags a few auto points as handles", () => {
  const raw = Array.from({ length: 17 }, (_, i) => [
    (i / 16) * 300,
    50 + Math.sin(i * 0.8) * 12,
  ] as [number, number])
  const pins = pinsFromCurve(raw)
  assert.equal(pins.length, 15)
  assert.ok(pins.every((pin) => pin.auto && pin.sharp))
  const handles = pins.filter((pin) => pin.handle).length
  assert.ok(handles > 0 && handles <= 6, `handles=${handles}`)
})

test("sameQuad handles sub-pixel jitter within tolerance", () => {
  const jittered: Quad = [[10.4, 9.7], [500.2, 10.1], [499.6, 700.3], [10.0, 699.8]]
  const moved: Quad = [[12, 10], [500, 10], [500, 700], [10, 700]]
  assert.equal(sameQuad(QUAD_A, jittered), true)
  assert.equal(sameQuad(QUAD_A, moved), false)
})

test("derivePageRecipe produces raw, curves, quad, and null recipes accurately", () => {
  const params = enhanceParamDefaults("auto")

  const rawPage = makePage({
    rectified: makeArtifact({
      raw: true,
      erased: { handleId: "sha256:erased", applied: true, brushStrokes: [{ points: [[1, 2]] }] },
    }),
  })
  const rawRecipe = derivePageRecipe(rawPage, "shadow", params, "text")
  assert.equal(rawRecipe?.kind, "raw")
  assert.equal(rawRecipe?.enhance.mode, "photo")
  assert.equal(rawRecipe?.dewarp.enabled, false)
  assert.equal(rawRecipe?.erase?.handleId, "sha256:erased")

  const curves: ScanCurves = {
    top: [[0, 0], [50, 0]],
    right: [[100, 0], [100, 100]],
    bottom: [[100, 100], [0, 100]],
    left: [[0, 100], [0, 0]],
  }
  const folds: FoldLine[] = [[[0, 50], [100, 50]]]
  const curvesPage = makePage({
    rectified: makeArtifact({
      dewarped: { handleId: "sha256:c", applied: true, method: "manual", spatial: true, curves, folds },
    }),
  })
  const curvesRecipe = derivePageRecipe(curvesPage, "contrast", params, "auto")
  assert.equal(curvesRecipe?.kind, "curves")
  assert.deepEqual(curvesRecipe?.curves, curves)
  assert.deepEqual(curvesRecipe?.folds, folds)
  assert.equal(curvesRecipe?.enhance.mode, "contrast")

  const quadPage = makePage({
    quadEdited: true,
    rectified: makeArtifact({
      dewarped: { handleId: "sha256:d", applied: true, method: "uvdoc" },
      erased: { handleId: "sha256:e", applied: true, brushStrokes: [{ points: [[3, 4]] }] },
    }),
  })
  const quadRecipe = derivePageRecipe(quadPage, "auto", params, "uvdoc")
  assert.equal(quadRecipe?.kind, "quad")
  assert.equal(quadRecipe?.quadEdited, true)
  assert.equal(quadRecipe?.dewarp.enabled, true)
  assert.equal(quadRecipe?.dewarp.method, "uvdoc")
  assert.equal(quadRecipe?.erase?.handleId, "sha256:e")

  const incomplete = makePage({ quad: null, rectified: null })
  assert.equal(derivePageRecipe(incomplete, "auto", params, "auto"), null)
})

test("dewarp recipes keep the model actually used by each page", () => {
  const params = enhanceParamDefaults("auto")
  const page = makePage({
    rectified: makeArtifact({
      dewarped: {
        handleId: "sha256:custom", applied: true, method: "uvdoc",
        modelId: "custom-a", modelName: "门店展平", modelUsed: true,
      },
    }),
  })
  const recipe = derivePageRecipe(page, "auto", params, "auto", "custom-b")
  assert.equal(recipe?.dewarp.modelId, "custom-a")
  assert.equal(reconcileDewarpModel("custom-a", [{ id: "custom-a", name: "门店展平" }]), "custom-a")
  assert.equal(reconcileDewarpModel("removed", [{ id: "custom-a", name: "门店展平" }]), "default")
  assert.equal(reconcileDewarpModel("default", []), "default")
})

test("filterImages accepts supported formats, sorts naturally, and rejects unsupported files", () => {
  const f10 = new File([""], "page 10.jpg", { type: "image/jpeg" })
  const f2 = new File([""], "page 2.jpg", { type: "image/jpeg" })
  const fHeic = new File([""], "photo.HEIC", { type: "" })
  const fTxt = new File([""], "notes.txt", { type: "text/plain" })

  const { keep, rejected } = filterImages([f10, fTxt, fHeic, f2])
  assert.deepEqual(
    keep.map((f) => f.name),
    ["page 2.jpg", "page 10.jpg", "photo.HEIC"],
  )
  assert.equal(rejected.length, 1)
  assert.match(rejected[0], /notes\.txt/)
})

test("C-2: 印刷线保护默认开启，旧记录缺字段也按 true，显式关闭才关", () => {  assert.equal(defaultAvoidPrintedLines(undefined), true)
  assert.equal(defaultAvoidPrintedLines(null), true)
  assert.equal(defaultAvoidPrintedLines({}), true)
  assert.equal(defaultAvoidPrintedLines({ avoidPrintedLines: true }), true)
  assert.equal(defaultAvoidPrintedLines({ avoidPrintedLines: false }), false)
})

test("task queue 串行推进：任何时刻只有一个任务在跑，计数净和为零", async () => {
  const deltas: number[] = []
  const q = createTaskQueue((d) => deltas.push(d))
  let active = 0
  let maxActive = 0
  const job = () => q.enqueue(async () => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((r) => setTimeout(r, 4))
    active -= 1
  })
  await Promise.all([job(), job(), job()])
  assert.equal(maxActive, 1, "队列不允许并发重入")
  assert.equal(deltas.reduce((s, v) => s + v, 0), 0, "排队计数必须归零")
})

test("task queue 高优先插到已经排队的普通任务前面", async () => {
  const order: string[] = []
  const q = createTaskQueue(() => {})
  let releaseA!: () => void
  const a = q.enqueue(() => new Promise<void>((res) => {
    releaseA = () => { order.push("a"); res() }
  }))
  const b = q.enqueue(async () => { order.push("b") })
  const c = q.enqueue(async () => { order.push("c") }, { priority: "high" })
  await Promise.resolve()                       // 让首个任务开始执行
  releaseA()
  await Promise.all([a, b, c])
  assert.deepEqual(order, ["a", "c", "b"], "high 队列必须插到普通任务前面")
})

test("task queue 单个失败不卡死后续任务", async () => {
  const q = createTaskQueue(() => {})
  const seen: string[] = []
  const bad = q.enqueue(async () => { throw new Error("boom") }).catch(() => { seen.push("bad") })
  const good = q.enqueue(async () => { seen.push("good") })
  await Promise.all([bad, good])
  assert.deepEqual(seen, ["bad", "good"])
})

test("displayFailure 只把技术性失败换成人话，业务说明原样保留", () => {
  // 不可达：地址/端口不许上屏
  const unreachable = displayFailure({ code: "kernel_unreachable", message: "fetch failed at http://127.0.0.1:26791", retryable: true })
  assert.match(unreachable, /本地处理服务/)
  assert.doesNotMatch(unreachable, /127\.0\.0\.1|26791/)
  // 程序内部/未知：英文异常原文不许上屏
  const internal = displayFailure({ code: "unknown", message: "内核内部错误：KeyError: 'x'", retryable: false })
  assert.doesNotMatch(internal, /KeyError|内核内部错误/)
  // 装机类业务说明（缺什么、放哪）是人话，必须原样保留
  const missing = "本机缺少 modnet.onnx：放到 kernel/models/idphoto 后重试"
  assert.equal(displayFailure({ code: "weight_missing", message: missing, retryable: false }), missing)
})

test("humanizeKernelFailure strips technical jargon into store-friendly copy", () => {
  const msg = humanizeKernelFailure({
    code: "kernel_unreachable",
    message: "fetch failed at http://127.0.0.1:26791",
    retryable: true,
  })
  assert.ok(!msg.includes("127.0.0.1"))
  assert.ok(!msg.includes("26791"))
  assert.match(msg, /本地处理服务/)
})

test("parseCsvText handles quotes, newlines, BOM, and strips dangerous prototype keys", () => {
  const csv = '\uFEFF姓名,__proto__,constructor,prototype,"备注,说明"\r\n张三,evil1,evil2,evil3,"第一行\n第二行"\r\n"李""四",a,b,c,正常'
  const parsed = parseCsvText(csv)
  assert.deepEqual(parsed.columns, ["姓名", "备注,说明"])
  assert.equal(isSafeColumnKey("__proto__"), false)
  assert.equal(isSafeColumnKey("constructor"), false)
  assert.equal(isSafeColumnKey("姓名"), true)
  assert.equal(parsed.rows.length, 2)
  assert.deepEqual(parsed.rows[0], { "姓名": "张三", "备注,说明": "第一行\n第二行" })
  assert.equal(parsed.rows[1]["姓名"], '李"四')
  assert.equal(Object.prototype.hasOwnProperty.call(parsed.rows[0], "__proto__"), false)
})

test("autoMapFields and matchRecordPhoto pair template fields and photos", () => {
  const baseField = (over: Partial<BatchTemplateField> & Pick<BatchTemplateField, "key" | "type">): BatchTemplateField => ({
    id: `f-${over.key}`,
    xMm: 10,
    yMm: 10,
    wMm: 30,
    hMm: 10,
    rotationDeg: 0,
    opacity: 1,
    fontFamily: "sans-serif",
    fontSizePt: 12,
    fontWeight: 400,
    color: "#111111",
    align: "left",
    valign: "top",
    lineHeight: 1.2,
    fit: "cover",
    radiusMm: 0,
    ...over,
  })
  const fields: BatchTemplateField[] = [
    baseField({ key: "name", type: "text", label: "姓名" }),
    baseField({ key: "avatar", type: "photo", label: "免冠照片", xMm: 50, wMm: 20, hMm: 30 }),
  ]
  const columns = ["姓名", "部门", "免冠照片(文件名)"]
  const mapped = autoMapFields(fields, columns)
  assert.equal(mapped.textMap.name, "姓名")
  assert.equal(mapped.photoMap.avatar, "免冠照片(文件名)")

  const photos = [
    { name: "张三_销售部.jpg", file: new File([""], "张三_销售部.jpg") },
    { name: "李四.png", file: new File([""], "李四.png") },
  ]
  const hit = matchRecordPhoto(
    { "姓名": "张三", "部门": "销售部", "免冠照片(文件名)": "" },
    { name: "姓名", dept: "部门" },
    photos,
    "{姓名}_{部门}\n{姓名}",
    "免冠照片(文件名)",
  )
  assert.equal(hit.status, "ready")
  assert.equal(hit.photo?.name, "张三_销售部.jpg")
})

test("duplexSheetCounts pairs pages as front/back and treats blank backs as simplex", () => {
  assert.deepEqual(duplexSheetCounts([]), { sheets: 0, simplex: 0, duplex: 0 })
  assert.deepEqual(duplexSheetCounts([false, true]), { sheets: 1, simplex: 1, duplex: 0 })
  assert.deepEqual(duplexSheetCounts([false, false]), { sheets: 1, simplex: 0, duplex: 1 })
  assert.deepEqual(duplexSheetCounts([false, true, false]), { sheets: 2, simplex: 2, duplex: 0 })
  assert.deepEqual(duplexSheetCounts([false, false, false]), { sheets: 2, simplex: 1, duplex: 1 })
})

test("twoPassReadingOrder pairs fronts with reversed or same-order backs", () => {
  assert.deepEqual(
    twoPassReadingOrder(["f1", "f2", "b2", "b1"], "reversed"),
    ["f1", "b1", "f2", "b2"],
  )
  assert.deepEqual(
    twoPassReadingOrder(["f1", "f2", "b1", "b2"], "same"),
    ["f1", "b1", "f2", "b2"],
  )
  assert.deepEqual(
    twoPassReadingOrder(["f1", "f2", "f3", "b2", "b1"], "reversed"),
    ["f1", "b1", "f2", "b2", "f3"],
  )
})

// ── AI 强去阴影的三态：勾了≠用了、装了≠跑了 ────────────────────────────────
test("describeDeshadow 只在权重表回来后才给态，且把「没装」说成回退而不是失败", () => {
  const report = (ready: boolean) => ({
    ok: true,
    kernel: { version: "test" },
    weights: [{ module: "imagefix", weight: "docshadow.onnx", ready, optional: true }],
  }) as unknown as ImageFixStatusReport

  // 状态还没回来 → 不编造
  assert.equal(describeDeshadow(undefined, undefined, true), null)
  assert.equal(describeDeshadow({ ok: true, kernel: { version: "t" }, weights: [] } as unknown as ImageFixStatusReport, undefined, true), null)

  // 没装：说的是"走常规去阴影"，不是报错
  const missing = describeDeshadow(report(false), undefined, true)
  assert.equal(missing?.tone, "warn")
  assert.match(missing!.label, /未装模型/)
  assert.match(missing!.label, /常规去阴影/)
  assert.doesNotMatch(missing!.label, /失败|错误/)

  // 装了且这一页真的跑了：带上内核回传的耗时
  const used = describeDeshadow(report(true), { applied: true, ms: 11.5 }, true)
  assert.equal(used?.tone, "good")
  assert.match(used!.label, /已用 AI/)
  assert.match(used!.label, /11\.5ms/)

  // 装了但这一页没用上：区分"勾了还没重算"与"根本没勾"
  assert.match(describeDeshadow(report(true), undefined, true)!.label, /等下一次增强/)
  assert.match(describeDeshadow(report(true), undefined, false)!.label, /当前未启用/)
  assert.equal(describeDeshadow(report(true), { applied: false, reason: "WEIGHT_MISSING" }, true)?.tone, "muted")
})
