import assert from "node:assert/strict"
import test from "node:test"
import { zipSync } from "fflate"

import {
  expandInboxZip,
  inboxFingerprint,
  inboxKind,
  isIgnoredInboxName,
} from "@/lib/inbox-watch"

test("inboxKind classifies common intake formats", () => {
  assert.equal(inboxKind("试卷.jpg"), "image")
  assert.equal(inboxKind("scan.PDF"), "pdf")
  assert.equal(inboxKind("资料.zip"), "zip")
  assert.equal(inboxKind("名单.xlsx"), "office")
  assert.equal(inboxKind("说明.txt"), "other")
  assert.equal(inboxKind("无扩展名"), "other")
})

test("isIgnoredInboxName skips hidden and partial files", () => {
  assert.equal(isIgnoredInboxName(".DS_Store"), true)
  assert.equal(isIgnoredInboxName("~$名单.docx"), true)
  assert.equal(isIgnoredInboxName("video.crdownload"), true)
  assert.equal(isIgnoredInboxName("试卷.jpg"), false)
})

test("inboxFingerprint changes with name, size or mtime", () => {
  const base = { name: "a.jpg", size: 10, lastModified: 100 }
  assert.equal(inboxFingerprint(base), inboxFingerprint({ ...base }))
  assert.notEqual(inboxFingerprint(base), inboxFingerprint({ ...base, size: 11 }))
  assert.notEqual(inboxFingerprint(base), inboxFingerprint({ ...base, lastModified: 101 }))
})

test("expandInboxZip keeps images and PDFs, drops other entries", async () => {
  const zip = zipSync({
    "试卷/第一页.png": new Uint8Array([1, 2, 3]),
    "试卷/答案.pdf": new Uint8Array([4, 5]),
    "试卷/说明.txt": new Uint8Array([6]),
    "__MACOSX/._第一页.png": new Uint8Array([7]),
  })
  const file = new File([zip], "资料.zip", { type: "application/zip" })
  const out = await expandInboxZip(file)
  assert.deepEqual(out.map((f) => f.name).sort(), ["第一页.png", "答案.pdf"])
  assert.equal(out.find((f) => f.name === "答案.pdf")?.type, "application/pdf")
})

test("expandInboxZip returns empty for a broken archive", async () => {
  const file = new File(["not a zip"], "坏包.zip", { type: "application/zip" })
  assert.deepEqual(await expandInboxZip(file), [])
})
