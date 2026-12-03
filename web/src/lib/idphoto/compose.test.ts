import test from "node:test"
import assert from "node:assert/strict"

import {
  DEFAULT_ADJUST,
  autoCrop,
  cropFrame,
  drawComposition,
  projectToView,
  retargetPhotoResult,
  unprojectFromView,
  type CropFrame,
  type PhotoMaster,
  type PhotoResult,
  type PrepareData,
} from "@/lib/idphoto/compose"

const master: PhotoMaster = {
  source: {
    found: true,
    head_ratio: 0.65,
    top_ratio: 0.08,
    center_ratio: 0.5,
    head_px: 630,
    crown_px: 400,
    chin_px: 1030,
    width: 1200,
    height: 1600,
  },
  bbox: [300, 350, 900, 1450],
  width: 1200,
  height: 1600,
  reference: { head_band: [0.63, 0.7], top_band: [0.05, 0.09], basis: "test" },
  known: true,
}

const prepare: PrepareData = {
  image: { id: "sha256:master", mime: "image/png" },
  framing: { known: true, passes: true, issues: [], correct: null, source: master.source! },
  head: master.source!,
  blur: {
    passes: true,
    issues: [],
    values: { long_side: 1600, sharp: 100, noise: 1 },
    region: "face",
    used_head: true,
  },
  reference: master.reference,
  target_size: [480, 640],
  width: master.width,
  height: master.height,
  bbox: master.bbox,
  person_h: 1100,
}

const result: PhotoResult = {
  uid: "photo-1",
  handleId: "sha256:source",
  specId: "standard-1in",
  masterUrl: "http://127.0.0.1:26791/api/staged/sha256:master",
  master,
  base: { cx: 610, cy: 790, fh: 1000 },
  adjust: { zoom: 1.2, dx: 0.03, dy: -0.02, rotation: 2 },
  prepare,
  bg: { mode: "solid", color: "#d40000" },
  beautyPreset: "natural",
  beautyStrength: 35,
}

test("同比例切规格复用同一母版并保留手动取景", () => {
  const next = retargetPhotoResult(result, "standard-2in", { width: 960, height: 1280 })

  assert.equal(next.masterUrl, result.masterUrl)
  assert.equal(next.master, result.master)
  assert.equal(next.prepare.image, result.prepare.image)
  assert.equal(next.base, result.base)
  assert.equal(next.adjust, result.adjust)
  assert.deepEqual(next.prepare.target_size, [960, 1280])
  assert.equal(next.specId, "standard-2in")
  assert.deepEqual(next.bg, result.bg)
  assert.equal(next.beautyPreset, result.beautyPreset)
  assert.equal(next.beautyStrength, result.beautyStrength)
})

test("不同比例切规格只重算自动取景并重置手动位移", () => {
  const target = { width: 413, height: 531 }
  const next = retargetPhotoResult(result, "custom-413x531", target)

  assert.equal(next.masterUrl, result.masterUrl)
  assert.equal(next.master, result.master)
  assert.equal(next.prepare.image, result.prepare.image)
  assert.deepEqual(next.base, autoCrop(master, target.width / target.height))
  assert.deepEqual(next.adjust, DEFAULT_ADJUST)
  assert.deepEqual(next.prepare.target_size, [target.width, target.height])
  assert.deepEqual(next.bg, result.bg)
  assert.equal(next.beautyPreset, result.beautyPreset)
  assert.equal(next.beautyStrength, result.beautyStrength)
})

test("规格和像素目标都没变时保持原对象", () => {
  assert.equal(retargetPhotoResult(result, result.specId, { width: 480, height: 640 }), result)
})

const VIEW = { width: 480, height: 640 }

/**
 * canvas 的 2D 矩阵按列存放为 [a, b, c, d, e, f]（同 DOMMatrix 的 m11/m12/m21/m22/m41/m42）：
 *   x' = a·x + c·y + e
 *   y' = b·x + d·y + f
 */
type Matrix = [number, number, number, number, number, number]

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]

/** 矩阵相乘 m·n：对应 canvas 里「后调用的变换后乘」的顺序。 */
function concat(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ]
}

/**
 * 跑一遍真实的 drawComposition，用只记录变换的假 canvas 抓它画母版那一刻的 CTM。
 * 这样「画布上的落点」直接来自被测代码的变换链，而不是测试里另抄一份公式。
 */
function compositionMatrix(frame: CropFrame, view: { width: number; height: number }): Matrix {
  let ctm: Matrix = IDENTITY
  let drawn: Matrix | null = null
  const stack: Matrix[] = []
  const ctx = {
    fillStyle: "",
    imageSmoothingEnabled: false,
    imageSmoothingQuality: "",
    save() { stack.push(ctm) },
    restore() {
      const prev = stack.pop()
      if (prev) ctm = prev
    },
    setTransform(a: number, b: number, c: number, d: number, e: number, f: number) {
      ctm = [a, b, c, d, e, f]
    },
    translate(tx: number, ty: number) { ctm = concat(ctm, [1, 0, 0, 1, tx, ty]) },
    rotate(rad: number) {
      const cos = Math.cos(rad)
      const sin = Math.sin(rad)
      // canvas 的 rotate 在 y 轴向下的画布里是顺时针为正：
      // x' = cos·x − sin·y，y' = sin·x + cos·y
      ctm = concat(ctm, [cos, sin, -sin, cos, 0, 0])
    },
    scale(sx: number, sy: number) { ctm = concat(ctm, [sx, 0, 0, sy, 0, 0]) },
    fillRect() {},
    createLinearGradient() { return { addColorStop() {} } },
    createRadialGradient() { return { addColorStop() {} } },
    drawImage() { drawn = ctm },
  }
  const canvas = { width: view.width, height: view.height, getContext: () => ctx }
  drawComposition(
    canvas as unknown as HTMLCanvasElement,
    { width: 1200, height: 1600 } as unknown as CanvasImageSource,
    frame,
    { mode: "solid", color: "#ffffff" },
  )
  assert.ok(drawn, "drawComposition 应当画出母版")
  return drawn!
}

/** 母版点按画布变换落到的位置，换算成画布归一化坐标（0–1）。 */
function landingPoint(ctm: Matrix, mx: number, my: number, view = VIEW): { x: number; y: number } {
  return {
    x: (ctm[0] * mx + ctm[2] * my + ctm[4]) / view.width,
    y: (ctm[1] * mx + ctm[3] * my + ctm[5]) / view.height,
  }
}

function assertClose(actual: number, expected: number, label: string, tolerance = 1e-9): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: 实际 ${actual}，应为 ${expected}，差 ${Math.abs(actual - expected)}`,
  )
}

const frameAt = (rotation: number): CropFrame =>
  cropFrame({ cx: 610, cy: 790, fh: 1000 }, { zoom: 1.2, dx: 0.03, dy: -0.02, rotation }, VIEW)

/** 发顶、下巴，以及一个不落在人脸中轴上的点，避开只有单轴偏移的巧合。 */
const POINTS: readonly (readonly [number, number])[] = [
  [600, 400],
  [600, 1030],
  [437.5, 1180.25],
]

test("rotation=90 时 projectToView 与 drawComposition 的落点一致", () => {
  const frame = frameAt(90)
  const ctm = compositionMatrix(frame, VIEW)
  for (const [mx, my] of POINTS) {
    const got = projectToView(frame, mx, my)
    const want = landingPoint(ctm, mx, my)
    assertClose(got.x, want.x, `x(${mx}, ${my})`)
    assertClose(got.y, want.y, `y(${mx}, ${my})`)
  }
  // 顺时针转 90°：画面上方的东西落到右边。发顶在母版里高于下巴，落点应当在下巴右侧。
  const crown = projectToView(frame, 600, 400)
  const chin = projectToView(frame, 600, 1030)
  assert.ok(crown.x > chin.x, `发顶应落在下巴右侧，实际 ${crown.x} vs ${chin.x}`)
  // 两点在母版里 x 相同，转 90° 后母版的 x 轴变成画面的 y 轴，所以它们必然等高 ——
  // 这也说明「转 90° 后 head_ratio 为 0」是画布上的真实结果，不是投影算错。
  assertClose(crown.y, chin.y, "转 90° 后发顶与下巴等高")
})

test("非 90° 角度下 projectToView 与 drawComposition 的落点一致", () => {
  for (const rotation of [27, -137, 180, 0.5]) {
    const frame = frameAt(rotation)
    const ctm = compositionMatrix(frame, VIEW)
    for (const [mx, my] of POINTS) {
      const got = projectToView(frame, mx, my)
      const want = landingPoint(ctm, mx, my)
      assertClose(got.x, want.x, `rotation=${rotation} x(${mx}, ${my})`)
      assertClose(got.y, want.y, `rotation=${rotation} y(${mx}, ${my})`)
    }
  }
})

test("unprojectFromView 是 projectToView 的逆运算", () => {
  for (const rotation of [0, 27, 90, -137, 180]) {
    const frame = frameAt(rotation)
    for (const [mx, my] of POINTS) {
      const view = projectToView(frame, mx, my)
      const back = unprojectFromView(frame, view.x, view.y)
      assertClose(back.x, mx, `rotation=${rotation} mx`, 1e-9)
      assertClose(back.y, my, `rotation=${rotation} my`, 1e-9)

      // 反方向也要闭合：画布上的点投回母版再投回来，还在原处。
      const again = projectToView(frame, back.x, back.y)
      assertClose(again.x, view.x, `rotation=${rotation} 往返 x`, 1e-9)
      assertClose(again.y, view.y, `rotation=${rotation} 往返 y`, 1e-9)
    }
  }
})
