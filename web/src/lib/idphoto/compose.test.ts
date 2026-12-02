import test from "node:test"
import assert from "node:assert/strict"

import {
  DEFAULT_ADJUST,
  autoCrop,
  retargetPhotoResult,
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
