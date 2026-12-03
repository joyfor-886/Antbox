import test from "node:test"
import assert from "node:assert/strict"

import type { PrintItem, PrintJob } from "@/lib/print-types"
import {
  collectObjectUrls,
  countPendingSync,
  countPrintablePages,
  refreshGroupJobs,
  removeJobById,
  removeJobGroup,
  upsertGroupedJob,
} from "@/lib/print/queue-core"

function item(id: string, status: PrintItem["status"] = "ready"): PrintItem {
  return {
    id,
    title: id,
    asset: { kind: "staged", handleId: `sha256:${id}` },
    rotation: 0,
    source: "imagefix",
    status,
  }
}

function job(id: string, groupId: string | undefined, items: PrintItem[], createdAt = 100): PrintJob {
  return {
    id,
    groupId,
    items,
    mode: "page",
    paper: { id: "a4", widthMm: 210, heightMm: 297, label: "A4" },
    landscape: false,
    marginMm: 3,
    gapMm: 0,
    fit: "contain",
    scale: 1,
    copies: 1,
    createdAt,
  }
}

test("角标只数 ready 页，needs_review 单独计入待同步", () => {
  const jobs = [
    job("a", "imagefix:active", [item("p1"), item("p2", "needs_review")]),
    job("b", undefined, [item("p3"), item("p4", "queued")]),
  ]
  assert.equal(countPrintablePages(jobs), 2)
  assert.equal(countPendingSync(jobs), 1)
})

test("同 groupId 幂等覆盖，保留原 id 与 createdAt", () => {
  const first = job("stable-id", "imagefix:active", [item("p1")], 111)
  const second = job("another-id", "imagefix:active", [item("p1"), item("p2")], 999)
  const merged = upsertGroupedJob([first], second)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].id, "stable-id")
  assert.equal(merged[0].createdAt, 111)
  assert.deepEqual(merged[0].items.map((row) => row.id), ["p1", "p2"])
})

test("源页 revision 一漂移就把对应项标 needs_review，不拿旧成品静默送印", () => {
  const withRevision = (revision: number): PrintItem => ({
    ...item("p1"),
    sourceRef: { module: "imagefix", uid: "p1", revision },
  })
  const first = job("stable-id", "imagefix:active", [withRevision(0)], 111)
  const same = upsertGroupedJob([first], job("stable-id", "imagefix:active", [withRevision(0)], 999))
  assert.equal(same[0].items[0].status, "ready")
  assert.equal(same[0].items[0].ackRevision, 0)

  const drifted = upsertGroupedJob([first], job("stable-id", "imagefix:active", [withRevision(1)], 999))
  assert.equal(drifted[0].items[0].status, "needs_review")
  assert.equal(drifted[0].items[0].needsReview, true)
  assert.equal(drifted[0].items[0].ackRevision, 0)
  assert.equal(drifted[0].id, "stable-id")
  assert.equal(drifted[0].createdAt, 111)
})

test("needs_review 不会被同 revision 的下一次推送自动洗白，只有 refreshGroup 能确认", () => {
  const withRevision = (revision: number): PrintItem => ({
    ...item("p1"),
    sourceRef: { module: "imagefix", uid: "p1", revision },
  })
  const first = job("g", "imagefix:active", [withRevision(0)])
  const drifted = upsertGroupedJob([first], job("g", "imagefix:active", [withRevision(1)]))
  const again = upsertGroupedJob(drifted, job("g", "imagefix:active", [withRevision(1)]))
  assert.equal(again[0].items[0].status, "needs_review")
  assert.equal(again[0].items[0].ackRevision, 0)

  const refreshed = refreshGroupJobs(again, "imagefix:active")
  assert.equal(refreshed[0].items[0].status, "ready")
  assert.equal(refreshed[0].items[0].ackRevision, 1)

  const after = upsertGroupedJob(refreshed, job("g", "imagefix:active", [withRevision(1)]))
  assert.equal(after[0].items[0].status, "ready")

  const next = upsertGroupedJob(after, job("g", "imagefix:active", [withRevision(2)]))
  assert.equal(next[0].items[0].status, "needs_review")
  assert.equal(next[0].items[0].ackRevision, 1)
})

test("一键刷新只把目标组恢复 ready，其他组不动", () => {
  const jobs = [
    job("a", "imagefix:active", [item("p1", "needs_review"), item("p2")]),
    job("b", "other", [item("p3", "needs_review")]),
  ]
  const next = refreshGroupJobs(jobs, "imagefix:active")
  assert.equal(next[0].items[0].status, "ready")
  assert.equal(next[0].items[0].needsReview, false)
  assert.equal(next[0].items[1].status, "ready")
  assert.equal(next[1].items[0].status, "needs_review")
})

test("没有 groupId 的新作业追加；同 id 仍覆盖", () => {
  const a = job("a", undefined, [item("p1")])
  const b = job("b", undefined, [item("p2")])
  assert.equal(upsertGroupedJob([a], b).length, 2)
  const replaced = upsertGroupedJob([a], job("a", undefined, [item("p9")]))
  assert.equal(replaced.length, 1)
  assert.equal(replaced[0].items[0].id, "p9")
  assert.equal(replaced[0].createdAt, a.createdAt)
})

test("删除单作业/整组只动目标", () => {
  const jobs = [
    job("a", "g1", [item("p1")]),
    job("b", "g1", [item("p2")]),
    job("c", "g2", [item("p3")]),
  ]
  assert.deepEqual(removeJobById(jobs, "a").map((row) => row.id), ["b", "c"])
  assert.deepEqual(removeJobGroup(jobs, "g1").map((row) => row.id), ["c"])
})

test("只收集 blob 引用，staged 句柄与重复 URL 不重复 revoke", () => {
  const blobItem = (id: string, url: string): PrintItem => ({
    ...item(id),
    asset: { kind: "blob", blobId: id, objectUrl: url },
  })
  const jobs = [
    job("a", "g", [item("p1"), blobItem("p2", "blob:one")]),
    job("b", "h", [blobItem("p3", "blob:one"), blobItem("p4", "blob:two")]),
  ]
  assert.deepEqual(collectObjectUrls(jobs), ["blob:one", "blob:two"])
})
