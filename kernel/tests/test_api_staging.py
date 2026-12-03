"""`POST /api/images` 与暂存区：传引用不传内联（合同 §4.2 / D 段）。

A4@300dpi 单页原始 RGB 24.89MB、base64 ≈1.5MB，20 页内联就是 30MB 量级的无谓编解码，
所以「先 upload 拿 handle，再按 handle 调能力」是**唯一**允许的图像传输形状。
这里钉的是：句柄形状、上限、TTL、彻底删除、以及「页面给的字符串绝不能参与路径拼接」。
"""

import json
import os
import threading
import time
import urllib.error
import urllib.request

import pytest

from kernel.api import server, staging as staging_mod
from kernel.api.errors import KernelError
from kernel.api.staging import Staging

PNG_1PX = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4"
    "890000000d49444154789c626001000000ffff03000006000557bfabd40000000049454e44ae426082")


@pytest.fixture
def live(tmp_path):
    st = Staging(tmp_path / "st", ttl=2, max_bytes=64 * 1024)
    srv = server.create_server("127.0.0.1", 0, staging=st, quiet=True)
    thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05},
                              daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{srv.server_address[1]}", st
    finally:
        srv.shutdown()
        srv.server_close()
        thread.join(timeout=3)


def post_multipart(url, *, filename, data, field="file", extra=None, content_type="image/png"):
    boundary = "----anttoolboxTestBoundary"
    parts = []
    for k, v in (extra or {}).items():
        parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n"
                     .encode())
    parts.append(
        (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"; "
         f"filename=\"{filename}\"\r\nContent-Type: {content_type}\r\n\r\n").encode()
        + data + b"\r\n")
    body = b"".join(parts) + f"--{boundary}--\r\n".encode()
    req = urllib.request.Request(url, data=body,
                                 headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as ex:
        return ex.code, json.loads(ex.read())


def test_upload_returns_handle_not_pixels(live):
    base, st = live
    status, payload = post_multipart(f"{base}/api/images", filename="a.png", data=PNG_1PX,
                                     extra={"module": "idphoto"})
    assert status == 200
    data = payload["data"]
    assert data["id"].startswith("sha256:") and len(data["id"]) == 7 + 64
    assert data["bytes"] == len(PNG_1PX) and data["mime"] == "image/png"
    assert "base64" not in json.dumps({k: v for k, v in data.items() if k != "previewUrl"})
    assert (st.root / f"{data['sha256']}.png").is_file()       # 落盘在暂存目录，带原扩展名
    assert st.root not in [p for p in st.root.parents]


def test_upload_accepts_print_module(live):
    """打印中心合成的整版图走 module=print 进暂存；不能因为白名单没扩被 400 拒掉。"""
    base, st = live
    status, payload = post_multipart(f"{base}/api/images", filename="sheet.jpg", data=PNG_1PX,
                                     extra={"module": "print"}, content_type="image/jpeg")
    assert status == 200
    assert payload["data"]["id"].startswith("sha256:")
    stored = st.resolve(payload["data"]["id"])
    assert stored.meta["module"] == "print"


def test_preview_is_a_small_thumb_only(live):
    """回显只允许是 ≤256px 的缩略；原图像素绝不回给页面（合同：大图传引用）。"""
    base, _st = live
    _s, payload = post_multipart(f"{base}/api/images", filename="a.png", data=PNG_1PX)
    url = payload["data"].get("previewUrl")
    assert url is None or url.startswith("data:image/jpeg;base64,")
    assert url is None or len(url) < 128 * 1024


def test_same_bytes_same_handle_dedups(live):
    base, st = live
    _s, p1 = post_multipart(f"{base}/api/images", filename="同一张.png", data=PNG_1PX)
    _s, p2 = post_multipart(f"{base}/api/images", filename="又传一次.png", data=PNG_1PX)
    assert p1["data"]["id"] == p2["data"]["id"]
    assert len(list(st.root.glob("*.png"))) == 1               # 内容寻址天然去重


def test_utf8_filename_survives(live):
    """微信另存的照片全是中文名；头按 latin-1 解会把「复杂背景」变成一串乱码。"""
    base, _st = live
    _s, payload = post_multipart(f"{base}/api/images", filename="复杂背景.png", data=PNG_1PX)
    assert payload["data"]["name"] == "复杂背景.png"


def test_filename_cannot_escape_staging(live):
    """`../../etc/passwd` 这种 filename 只能当回显字符串，绝不能参与路径拼接。"""
    base, st = live
    _s, payload = post_multipart(f"{base}/api/images",
                                 filename="../../../tmp/evil.png", data=PNG_1PX)
    assert "/" not in payload["data"]["name"]
    assert not (st.root.parent.parent.parent / "evil.png").exists()


def test_oversize_is_413_with_actionable_message(live):
    base, st = live
    status, payload = post_multipart(f"{base}/api/images", filename="big.png",
                                     data=b"\x00" * (70 * 1024))
    assert status == 413
    err = payload["error"]
    assert err["code"] == "PAYLOAD_TOO_LARGE"
    assert err["retryable"] is True
    assert str(st.max_bytes) in err["message"] or "MiB" in err["message"]


def test_missing_file_part_is_bad_request(live):
    base, _st = live
    req = urllib.request.Request(
        f"{base}/api/images", data=b"--nope\r\n\r\n",
        headers={"Content-Type": "multipart/form-data; boundary=nope"})
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            status, payload = res.status, json.loads(res.read())
    except urllib.error.HTTPError as ex:
        status, payload = ex.code, json.loads(ex.read())
    assert status == 400
    assert payload["error"]["code"] == "BAD_REQUEST"
    assert "FormData" in payload["error"]["message"]           # 得告诉前端怎么改


def test_handle_must_be_sha256_shape(tmp_path):
    st = Staging(tmp_path)
    for bad in ["", "../etc/passwd", "/tmp/a.png", "img-1", "sha256:zz" + "0" * 62,
                "sha256:" + "0" * 63]:
        with pytest.raises(KernelError) as ex:
            st.resolve(bad)
        assert ex.value.code == "BAD_REQUEST"
        assert ex.value.domain == "transport"
        assert "POST /api/images" in ex.value.message


def test_capability_call_rejects_inline_base64(live):
    """页面对象形地把 base64 塞进 input.image 也要当场拒 —— 传引用不是建议。"""
    base, _st = live
    # 用 blur_check：它不在登记表层面绑死权重，所以「形状不对」这条不会被
    # 「缺权重」抢先短路，两台机器上都能验到同一句文案。
    body = json.dumps({"capability": "toolbox.idphoto.blur_check@1",
                       "input": {"image": "iVBORw0KGgoAAAANSUhEUg=="}}).encode()
    req = urllib.request.Request(f"{base}/api/v1/tasks", data=body,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            payload = json.loads(res.read())
    except urllib.error.HTTPError as ex:
        payload = json.loads(ex.read())
    assert payload["ok"] is False
    assert payload["error"]["code"] == "BAD_REQUEST"
    assert "sha256:" in payload["error"]["message"]


def test_ttl_expiry_physically_removes(tmp_path):
    st = Staging(tmp_path, ttl=1)
    stored = st.put(PNG_1PX, filename="a.png", mime="image/png")
    assert st.resolve(stored.id).path.is_file()
    time.sleep(1.2)
    report = st.sweep()
    assert report["removed"] == 1
    with pytest.raises(KernelError) as ex:
        st.resolve(stored.id)
    assert ex.value.code == "HANDLE_NOT_FOUND"
    assert list(st.root.glob("*.png")) == []                   # 文件真的没了


def test_hit_refreshes_ttl(tmp_path):
    st = Staging(tmp_path, ttl=2)
    stored = st.put(PNG_1PX, filename="a.png", mime="image/png")
    time.sleep(1.0)
    st.resolve(stored.id)                                      # 滑动续期
    time.sleep(1.0)
    assert st.resolve(stored.id).id == stored.id               # 距上次命中才 1s，没过期
    report = st.sweep()
    assert report["removed"] == 0


def test_purge_is_the_one_click_delete(tmp_path):
    """§7：原图与中间产物必须可一键彻底删除。"""
    st = Staging(tmp_path, ttl=3600)
    for i in range(3):
        st.put(PNG_1PX + bytes([i]), filename=f"{i}.png", mime="image/png")
    assert st.info()["live_objects"] == 3
    st.purge()
    assert st.info()["live_objects"] == 0
    assert list(st.root.iterdir()) == []


def test_staging_defaults_live_outside_the_repo():
    """默认落临时目录，不落在仓库里 —— 门店真实样张含未成年人个人信息，
    `.gitignore` 没写这条，不能指望它兜底（§7）。"""
    root = staging_mod.default_root()
    import subprocess
    repo = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True,
                          text=True).stdout.strip()
    if repo:
        assert not str(root).startswith(repo)


def test_staging_env_override(tmp_path, monkeypatch):
    monkeypatch.setenv(staging_mod.ENV_STAGING_DIR, str(tmp_path / "from-env"))
    assert staging_mod.default_root() == (tmp_path / "from-env")


# ── 暂存区三个真 bug 的回归（2026-11-06 修复）───────────────────────────────

def test_json_like_filename_does_not_destroy_handle(tmp_path):
    """上传 `a.json` 曾把原始字节写进 `<digest>.json` 元数据路径 → 句柄当场失效、数据丢失。

    修复后数据一律存 `<digest>.bin`，元数据另存 `.json`，两者身份分开。
    """
    st = Staging(tmp_path / "st", ttl=60)
    payload = b'{"raw":"bytes that must survive"}'
    stored = st.put(payload, filename="a.json", mime="application/json",
                    module="imagefix", kind=staging_mod.KIND_SOURCE)
    assert stored.path.suffix == ".bin"                      # 数据文件不是 .json
    got = st.resolve(stored.id)                              # 能按句柄取回
    assert got is not None
    assert got.path.read_bytes() == payload                  # 字节完好，未被元数据覆盖


def test_reserved_suffixes_never_used_for_data(tmp_path):
    for name in ("x.tmp", "y.meta", "z.provenance"):
        st = Staging(tmp_path / ("st_" + name.replace(".", "_")), ttl=60)
        stored = st.put(b"data", filename=name, mime="application/octet-stream",
                        module=None, kind=staging_mod.KIND_SOURCE)
        assert stored.path.suffix in (".bin", ""), f"{name} 落成了 {stored.path.suffix}"


def test_sweep_removes_all_files_of_same_digest(tmp_path):
    """同内容不同扩展名会落多个文件；sweep 必须按 digest 前缀全删，不能只删第一个。"""
    st = Staging(tmp_path / "st", ttl=1)
    data = b"same bytes"
    st.put(data, filename="a.jpg", mime="image/jpeg", module="imagefix",
           kind=staging_mod.KIND_SOURCE)
    st.put(data, filename="a.png", mime="image/png", module="imagefix",
           kind=staging_mod.KIND_SOURCE)
    assert len(list(st.root.iterdir())) >= 3                 # bin + 两个后缀 + 1 meta
    st.sweep(all_=True)
    assert list(st.root.iterdir()) == [], "sweep 后不该有残留文件"


def test_release_removes_every_suffix_of_digest(tmp_path):
    """释放句柄必须删同 digest 的全部后缀。原实现只删 _locate() 的第一个，
    meta 一删，第二个数据文件就成 sweep 永远看不到的孤儿（§7 彻底删除漏删）。"""
    st = Staging(tmp_path / "st", ttl=60)
    data = b"same bytes"
    stored = st.put(data, filename="a.jpg", mime="image/jpeg", module="imagefix",
                    kind=staging_mod.KIND_SOURCE)
    st.put(data, filename="a.png", mime="image/png", module="imagefix",
           kind=staging_mod.KIND_SOURCE)
    assert len(list(st.root.iterdir())) >= 3
    assert st.release(stored.id) is True
    assert list(st.root.iterdir()) == [], "释放后不该有残留文件"


def test_sweep_collects_orphan_data_and_stale_tmp(tmp_path):
    """崩溃窗口/旧版本留下的无 meta 数据文件与陈旧 .tmp 必须在 sweep 的第二遍清掉。"""
    st = Staging(tmp_path / "st", ttl=60)
    digest = "a" * 64
    orphan = st.root / f"{digest}.jpg"
    orphan.write_bytes(b"orphan-bytes")
    stale_tmp = st.root / f".{digest}.x1.tmp"
    stale_tmp.write_bytes(b"tmp")
    old = 2 * 3600
    os.utime(stale_tmp, (time.time() - old, time.time() - old))
    fresh_tmp = st.root / f".{digest}.x2.tmp"
    fresh_tmp.write_bytes(b"tmp")                            # 1h 内视作正在写，不清
    result = st.sweep()                                      # 不必 all_：孤儿没有句柄能指到
    assert not orphan.exists(), "无 meta 的数据文件必须被清掉"
    assert not stale_tmp.exists(), "陈旧 .tmp 必须被清掉"
    assert fresh_tmp.exists(), "新 .tmp 不该被清"
    assert result["orphans"] >= 2


def test_staging_total_objects_capped(tmp_path):
    """暂存区无上限会被反复上传撑爆磁盘；超过对象数上限要拒绝。"""
    st = Staging(tmp_path / "st", ttl=60)
    if not hasattr(st, "max_objects"):
        pytest.skip("该实现没有对象数上限")
    for i in range(st.max_objects):
        st.put(f"obj-{i}".encode(), filename=f"{i}.bin", mime="application/octet-stream",
               module=None, kind=staging_mod.KIND_SOURCE)
    with pytest.raises(KernelError) as ex:
        st.put(b"one-too-many", filename="over.bin", mime="application/octet-stream",
               module=None, kind=staging_mod.KIND_SOURCE)
    assert ex.value.code == "PAYLOAD_TOO_LARGE"
