import test from "node:test"
import assert from "node:assert/strict"

import { BitmapPool } from "@/lib/imagefix/bitmap-pool"
import { bitmapFromUrl } from "@/lib/imagefix/sheet-compose"
import { clearAllSafely } from "@/lib/print/clear-flow"
import { loadWithOneRebuild } from "@/lib/print/bitmap-retry"
import { registerWorkspaceReset, resetAllWorkspaces } from "@/lib/workspace-reset"
import { sanitizeBatchForStorage, metadataTitle } from "@/lib/recent-batch-sanitize"
import type { ImageFixBatchSnapshot } from "@/lib/batch-snapshot"

test("清场内核失败时不清 UI、不清工作区、不清最近批次", async () => {
  const calls: string[] = []
  const result = await clearAllSafely({
    purge: async () => ({ ok: false, error: "内核不可达" }),
    resetUi: () => calls.push("ui"),
    resetWorkspaces: () => calls.push("workspaces"),
    clearRecentBatches: () => calls.push("recent"),
  })
  assert.deepEqual(result, { ok: false, error: "内核不可达" })
  assert.deepEqual(calls, [], "失败时不能动任何本地状态")
})

test("清场内核成功后才清 UI、工作区、最近批次", async () => {
  const calls: string[] = []
  const result = await clearAllSafely({
    purge: async () => { calls.push("purge"); return { ok: true } },
    resetUi: () => calls.push("ui"),
    resetWorkspaces: () => calls.push("workspaces"),
    clearRecentBatches: () => calls.push("recent"),
  })
  assert.deepEqual(result, { ok: true })
  assert.deepEqual(calls, ["purge", "ui", "workspaces", "recent"])
})

test("工作区清场登记：全部执行，单个抛错不阻断其他", () => {
  const calls: string[] = []
  const offA = registerWorkspaceReset(() => calls.push("a"))
  const offB = registerWorkspaceReset(() => { throw new Error("bad") })
  const offC = registerWorkspaceReset(() => calls.push("c"))
  try {
    resetAllWorkspaces()
  } finally {
    offA(); offB(); offC()
  }
  assert.deepEqual(calls, ["a", "c"])
})

test("过期句柄 404 必须抛错，不能被吞成 null 让重建分支失效", async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async () => new Response("gone", { status: 404 })) as typeof fetch
  try {
    await assert.rejects(
      () => bitmapFromUrl("http://127.0.0.1/staged/sha256:dead", "第 3 页"),
      /第 3 页图片读取失败：HTTP 404/,
    )
  } finally {
    globalThis.fetch = original
  }
})

test("过期句柄只重建一次，第二次必须用重建后的新 URL", async () => {
  const tried: string[] = []
  const built: string[] = []
  const value = await loadWithOneRebuild({
    initialUrl: "old",
    load: async (url) => {
      tried.push(url)
      if (url === "old") throw new Error("HTTP 404")
      return `bitmap:${url}`
    },
    rebuild: async () => "fresh",
    onRebuilt: (url) => built.push(url),
  })
  assert.equal(value, "bitmap:fresh")
  assert.deepEqual(tried, ["old", "fresh"])
  assert.deepEqual(built, ["fresh"])
})

test("重建后的新 URL 仍失败时只重试一次，不无限循环", async () => {
  let loads = 0
  await assert.rejects(
    () => loadWithOneRebuild({
      initialUrl: "old",
      load: async () => { loads += 1; throw new Error("HTTP 404") },
      rebuild: async () => "fresh",
    }),
    /HTTP 404/,
  )
  assert.equal(loads, 2)
})

test("首读成功时不触发重建", async () => {
  let rebuilt = 0
  const value = await loadWithOneRebuild({
    initialUrl: "ok",
    load: async () => "bitmap",
    rebuild: async () => { rebuilt += 1; return "fresh" },
  })
  assert.equal(value, "bitmap")
  assert.equal(rebuilt, 0)
})

test("位图池按引用计数：跨页共用最后释放才 close，同页重复引用也不提前关", async () => {
  let closed = 0
  const fake = {
    bitmap: { close: () => { closed += 1 } } as unknown as ImageBitmap,
    width: 10,
    height: 20,
  }
  let loads = 0
  const pool = new BitmapPool()
  const load = async () => { loads += 1; return fake }

  const a = pool.acquire("p1", load)
  const b = pool.acquire("p1", load)
  assert.equal(loads, 1, "同一个 uid 只解码一次")
  await Promise.all([a, b])
  pool.release("p1")
  assert.equal(closed, 0, "还有一版引用，不能提前 close")
  pool.release("p1")
  await Promise.resolve()
  assert.equal(closed, 1, "最后一版释放后才 close")
  assert.equal(pool.size, 0)
})

test("持久化快照剥离文件名、句柄、rectified，只留页序占位名", () => {
  const payload: ImageFixBatchSnapshot = {
    signature: "sig",
    settings: { paper: "a4", paperWmm: 210, paperHmm: 297, marginMm: 3, fit: "contain", scale: 1, filename: "张三-试卷.pdf" },
    pages: [{
      uid: "p1",
      filename: "张三-期中数学.jpg",
      bytes: 123,
      handleId: "sha256:deadbeef",
      detectedQuad: [[1, 2], [3, 4], [5, 6], [7, 8]],
      quad: [[1, 2], [3, 4], [5, 6], [7, 8]],
      quadEdited: true,
      flags: [],
      needsReview: false,
      rectified: { width: 100, height: 200, raw: { kind: "staged", id: "sha256:bad" } } as never,
    }],
  }
  const clean = sanitizeBatchForStorage("imagefix", payload) as ImageFixBatchSnapshot
  const raw = JSON.stringify(clean)
  assert.ok(!raw.includes("张三"), "持久化 JSON 不能含客户姓名")
  assert.ok(!raw.includes("deadbeef"), "持久化 JSON 不能含句柄")
  assert.equal(clean.pages[0].filename, "第 1 页")
  assert.equal(clean.pages[0].handleId, undefined)
  assert.equal(clean.pages[0].rectified, null)
  assert.equal(clean.settings.filename, "")
  assert.equal(metadataTitle("imagefix", clean), "图片矫正 · 1 页")
})
