"""证件照四条能力的真跑（`toolbox.idphoto.*@1`）。

跑的是**真权重**（`ANTTOOLBOX_WEIGHT_DIRS` 挂 `../idphoto/models`）：
- `modnet.onnx` / `retinaface-resnet50.onnx` 在位 → 出真结果；
- `birefnet-general-lite.onnx` 必然不在位 → 必须走「缺权重」分支，**这是预期状态**。
  这一条尤其重要：rembg 档缺文件时默认动作是去 HuggingFace 下载（一次外发网络请求，
  §7 红线），能力层必须在进 rembg 之前就把它拦下来。

engine 本体（`kernel/engine/idphoto/`）一行未改，这里只验证包装面：
句柄进 / 句柄出、错误码带域、provider 降级可见、缺权重不抛异常。
"""

import json
import threading
import urllib.request
from io import BytesIO
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from kernel.api import handlers, server
from kernel.api.errors import KernelError
from kernel.api.staging import Staging
from kernel.capabilities.context import Context
from kernel.shared import paths

WEIGHTS_PRESENT = paths.weight_path("modnet.onnx", "idphoto") is not None
FACE_WEIGHT = paths.weight_path("retinaface-resnet50.onnx", "idphoto") is not None
needs_modnet = pytest.mark.skipif(not WEIGHTS_PRESENT, reason="没挂 idphoto 权重目录")
needs_face = pytest.mark.skipif(not FACE_WEIGHT, reason="缺 retinaface-resnet50.onnx")

# 真实人像样张：现役算法层的 demo（含未成年人无关的示意照），不在版本库里就跳过。
# 拿它是因为「有脸」这个前提没法用合成图可靠地造出来。
DEMO_DIR = Path(__file__).resolve().parent / "baselines" / "inputs"


def demo_portrait() -> bytes | None:
    for name in ("张三.jpg", "复杂背景.png", "飞丝-正面.jpg"):
        p = DEMO_DIR / name
        if p.is_file():
            return p.read_bytes()
    return None


def studio_portrait(w=360, h=520) -> bytes:
    """一张有硬边眼区高频的合成图（不是真人）：用来验包装面能跑通、不依赖样张。"""
    rng = np.random.default_rng(7)
    base = np.zeros((h, w, 3), np.uint8)
    base[:] = (200, 215, 235)
    y0, y1 = int(h * 0.18), int(h * 0.62)
    base[y0:y1, int(w * 0.30):int(w * 0.70)] = (224, 196, 170)        # 头
    base[int(h * 0.62):, int(w * 0.18):int(w * 0.82)] = (60, 70, 96)  # 肩
    cy = int(y0 + h * 0.055)                                          # 眼：硬边 + 噪声
    for cx in (int(w * 0.41), int(w * 0.59)):
        base[cy:cy + 7, cx:cx + 14] = (40, 30, 28)
        base[cy + 2:cy + 5, cx + 4:cx + 10] = (250, 250, 250)
    base[y0:y1] = np.clip(base[y0:y1].astype(np.int16)
                          + rng.normal(0, 9, (y1 - y0, w, 3)), 0, 255).astype(np.uint8)
    buf = BytesIO()
    Image.fromarray(base).save(buf, format="PNG")
    return buf.getvalue()


def solid(value=128, size=(300, 400)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", size, (value, value, value)).save(buf, format="PNG")
    return buf.getvalue()


def png_of(arr) -> bytes:
    buf = BytesIO()
    Image.fromarray(arr).save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture
def live(tmp_path):
    st = Staging(tmp_path / "st", ttl=120)
    srv = server.create_server("127.0.0.1", 0, staging=st, quiet=True)
    thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05},
                              daemon=True)
    thread.start()
    try:
        yield st, srv.server_address[1]
    finally:
        srv.shutdown()
        srv.server_close()
        thread.join(timeout=3)


@pytest.fixture
def ctx(tmp_path):
    return Context(staging=Staging(tmp_path / "ctx", ttl=120))


def upload(ctx, data, name="p.png"):
    return ctx.staging.put(data, filename=name, mime="image/png", module="idphoto")


def call(ctx, ref, input):
    return handlers.run_task(ctx.staging, {"capability": ref, "input": input})


def call_error(ctx, ref, input):
    return handlers.run_task(ctx.staging, {"capability": ref, "input": input})


# ── 抠图 ────────────────────────────────────────────────────────────────────
@needs_modnet
def test_matting_returns_alpha_by_reference(ctx):
    stored = upload(ctx, studio_portrait())
    data = call(ctx, "toolbox.idphoto.matting@1", {"image": stored.id})
    alpha = data["alpha"]
    assert alpha["id"].startswith("sha256:")
    assert alpha["kind"] == "artifact"
    assert data["model"] == "modnet"
    assert 0.0 < data["coverage"] <= 1.0
    assert "bbox" in data
    assert data["provider"]["tier"] == "cpu"           # D-2：证件照默认 cpu 档


@needs_modnet
def test_matting_output_is_a_real_png_of_input_size(ctx):
    stored = upload(ctx, studio_portrait(320, 480))
    data = call(ctx, "toolbox.idphoto.matting@1", {"image": stored.id})
    out = ctx.staging.resolve(data["alpha"]["id"])
    with Image.open(out.path) as im:
        assert im.format == "PNG" and im.mode == "L"
        assert im.size == (320, 480)


# ── 换底 ────────────────────────────────────────────────────────────────────
@needs_modnet
def test_swap_bg_writes_a_300dpi_jpeg_and_keeps_the_source(ctx):
    sample = demo_portrait() or studio_portrait()
    stored = upload(ctx, sample)
    data = call(ctx, "toolbox.idphoto.swap_bg@1",
                {"image": stored.id, "color": "blue", "size": "一寸", "dpi": 300})
    out = ctx.staging.resolve(data["image"]["id"])
    with Image.open(out.path) as im:
        assert im.format == "JPEG" and im.size == (295, 413)      # 一寸 @300dpi
        assert round(im.info.get("dpi", (0, 0))[0]) == 300
    assert data["size"] == [295, 413]
    assert data["background"] == "blue"
    assert ctx.staging.resolve(stored.id).path.is_file()          # 原图绝不覆盖（§7）


@needs_modnet
def test_swap_bg_transparent_gives_rgba_png(ctx):
    stored = upload(ctx, demo_portrait() or studio_portrait())
    data = call(ctx, "toolbox.idphoto.swap_bg@1", {"image": stored.id, "transparent": True})
    with Image.open(ctx.staging.resolve(data["image"]["id"]).path) as im:
        assert im.format == "PNG" and im.mode == "RGBA"


def test_swap_bg_rejects_unknown_color_as_bad_request(ctx):
    """engine 的 `parse_color` 是 CLI 时代的 `raise SystemExit`。
    在服务进程里 SystemExit 会把内核整个干掉，必须兜成 BAD_REQUEST。"""
    stored = upload(ctx, solid())
    with pytest.raises(KernelError) as ex:
        call_error(ctx, "toolbox.idphoto.swap_bg@1", {"image": stored.id, "color": "chartreuse"})
    assert ex.value.code == "BAD_REQUEST"
    assert ex.value.domain == "transport"
    assert "不认识的底色" in ex.value.message                 # 沿用 engine 的人话文案


def test_swap_bg_rejects_out_of_range_fill(ctx):
    stored = upload(ctx, solid())
    with pytest.raises(KernelError) as ex:
        call_error(ctx, "toolbox.idphoto.swap_bg@1", {"image": stored.id, "fill": 5})
    assert ex.value.code == "BAD_REQUEST"
    assert "fill" in ex.value.message


def test_swap_bg_validates_params_before_weights(ctx):
    """参数拼错就该报参数：让一个打错的 color 顶着 WEIGHT_MISSING 回去，
    会把店员的排障方向整个带偏。"""
    stored = upload(ctx, solid())
    with pytest.raises(KernelError) as ex:
        call_error(ctx, "toolbox.idphoto.swap_bg@1", {"image": stored.id, "grad": "diagonal"})
    assert ex.value.code == "BAD_REQUEST"


# ── 人脸度量 ────────────────────────────────────────────────────────────────
@needs_face
def test_detect_face_gives_box_and_five_landmarks(ctx):
    sample = demo_portrait()
    if sample is None:
        pytest.skip(f"没有 {DEMO_DIR} 里的人像样张")
    stored = upload(ctx, sample, "zhangsan.jpg")
    data = call(ctx, "toolbox.idphoto.detect_face@1", {"image": stored.id})
    assert data["count"] >= 1
    f = data["faces"][0]
    assert len(f["lm"]) == 5 and all(len(p) == 2 for p in f["lm"])
    assert f["box"][2] > f["box"][0] and f["score"] > 0.6
    assert 0 <= data["primary"]["top_ratio"] <= 1
    assert "width_ratio" in data["primary"]


def test_detect_face_without_a_face_is_needs_review_not_crash(ctx):
    """算法判不出来 = NEEDS_REVIEW（转人工/重拍），**不是** INTERNAL_ERROR。"""
    if not FACE_WEIGHT:
        pytest.skip("没挂 retinaface 权重，这条走缺权重分支")
    stored = upload(ctx, solid(), "flat.png")
    with pytest.raises(KernelError) as ex:
        call_error(ctx, "toolbox.idphoto.detect_face@1", {"image": stored.id})
    assert ex.value.code == "NEEDS_REVIEW"
    assert ex.value.domain == "algorithm"
    assert ex.value.status == 200                    # 信封送达，页面才分得清这两件事
    assert "重拍" in ex.value.message


# ── 模糊预检 ────────────────────────────────────────────────────────────────
@needs_face
def test_blur_check_uses_eye_region_and_reports_values(ctx):
    sample = demo_portrait()
    if sample is None:
        pytest.skip(f"没有 {DEMO_DIR} 里的人像样张")
    stored = upload(ctx, sample, "zhangsan.jpg")
    data = call(ctx, "toolbox.idphoto.blur_check@1", {"image": stored.id})
    assert set(data["values"]) == {"long_side", "sharp", "noise"}
    assert data["region"] in ("eye", "face", "center")
    assert data["passes"] in (True, False)
    assert data["thresholds"]["min_long_side"] == 600      # engine 原值，一个数字没改
    assert data["normalization"] == {"long_side": 1024, "only_downscale": True}


def test_blur_check_small_image_fails_resolution_gate(ctx):
    """低清图必须被拦：idphoto 的教训是「放大到统一尺寸」会插值出假高频，
    把该拦的糊照判成清晰 —— 归一化只缩不放在 engine 里，包装层不许绕过。"""
    buf = BytesIO()
    Image.new("RGB", (200, 260), (180, 160, 140)).save(buf, format="PNG")
    stored = upload(ctx, buf.getvalue(), "tiny.png")
    data = call(ctx, "toolbox.idphoto.blur_check@1", {"image": stored.id})
    assert data["passes"] is False
    assert [i["code"] for i in data["issues"]][0] == "low_res"
    assert data["action"] == "建议重拍/换图"
    assert "score" not in data and "rating" not in data    # 不输出 0–100 分（§3.2）


# ── 缺权重：装机状态，不是故障 ─────────────────────────────────────────────
def test_birefnet_missing_weight_says_where_and_never_downloads(ctx):
    """本机必然没有 birefnet-general-lite.onnx（预期状态）。

    拦在 rembg 之前是**合规**问题：`rembg.new_session()` 缺文件会自己去 HuggingFace
    拉 224MB —— 一次外发请求（§7 禁止），而且本机 HF 直连不通，故障长得像「内核卡死」。
    """
    if paths.weight_path("birefnet-general-lite.onnx", "idphoto") is not None:
        pytest.skip("这台机器装了 birefnet，缺权重分支不适用")
    stored = upload(ctx, studio_portrait())
    with pytest.raises(KernelError) as ex:
        call_error(ctx, "toolbox.idphoto.matting@1",
                   {"image": stored.id, "model": "birefnet-general-lite"})
    err = ex.value
    assert err.code == "WEIGHT_MISSING"
    assert err.domain == "setup"
    assert err.retryable is False
    assert err.details["put_it_at"]
    assert "不会自己去下载" in err.message


def test_detect_face_without_weight_is_setup_error_not_internal(ctx, monkeypatch):
    monkeypatch.setattr(paths, "weight_path", lambda name, module=None: None)
    stored = upload(ctx, studio_portrait())
    with pytest.raises(KernelError) as ex:
        call_error(ctx, "toolbox.idphoto.detect_face@1", {"image": stored.id})
    assert ex.value.code == "WEIGHT_MISSING"
    assert "任一位置" in ex.value.message


def test_blur_check_degrades_visibly_when_face_weight_absent(ctx, monkeypatch):
    """没有 retinaface 时预检退回中心区（engine 本来就支持的降级），
    但**必须让界面看见**：静默换判据会让门店以为跑的是眼区判定。"""
    monkeypatch.setattr(paths, "weight_path", lambda name, module=None: None)
    rng = np.random.default_rng(3)
    stored = upload(ctx, png_of(rng.integers(0, 255, (700, 500, 3), dtype=np.uint8)),
                    "noise.png")
    data = call(ctx, "toolbox.idphoto.blur_check@1", {"image": stored.id})
    assert data["used_face"] is False
    assert any(w["code"] == "WEIGHT_MISSING" for w in data["warnings"])


def test_swap_bg_gives_needs_review_when_no_person(ctx, monkeypatch):
    """engine 抛的 `RuntimeError("没检测到人像")` 是判决不是故障 → NEEDS_REVIEW。"""
    if not WEIGHTS_PRESENT:
        pytest.skip("没挂 modnet 权重")
    monkeypatch.setattr("kernel.engine.idphoto.swap_bg.estimate_bg",
                        lambda *a, **k: np.array([255.0, 255.0, 255.0]))
    monkeypatch.setattr("kernel.engine.idphoto.swap_bg.shrink_alpha",
                        lambda a, px: np.zeros_like(np.asarray(a, np.float32)))
    stored = upload(ctx, studio_portrait())
    with pytest.raises(KernelError) as ex:
        call_error(ctx, "toolbox.idphoto.swap_bg@1", {"image": stored.id})
    assert ex.value.code == "NEEDS_REVIEW"
    assert ex.value.domain == "algorithm"


# ── provider 与合规 ─────────────────────────────────────────────────────────
def test_cloud_providers_never_chosen(ctx):
    """onnxruntime 1.31 会把 `AzureExecutionProvider` 列为可用，而它会**真往外发请求**。
    底座已拉黑，能力层不许绕过或摘掉（§4.5 D-2，合规红线）。"""
    info = ctx.provider()
    assert "AzureExecutionProvider" not in info["providers"]
    assert "AzureExecutionProvider" in info["available"]      # 如实显示「可用但被屏蔽」
    assert any("屏蔽" in r for r in info["reasons"])
    assert any(w["code"] == "PROVIDER_FALLBACK" for w in ctx.warnings)


@needs_modnet
def test_provider_fallback_is_warning_not_error(ctx):
    """降级「可见但非错误」：跟着成功结果回，不占 ok 字段（§4.4）。"""
    stored = upload(ctx, studio_portrait())
    data = call(ctx, "toolbox.idphoto.blur_check@1", {"image": stored.id})
    assert any(w["domain"] == "runtime" for w in data["warnings"])
    assert data["provider"]["engine_note"]                    # 说清 prefer 不改 engine 内部档


def test_explicit_gpu_request_is_visible_whichever_way_it_goes(ctx):
    """点名 gpu：这台 mac 有 CoreML EP 就上 GPU 档，没有就降 CPU —— 但**两种都必须看得见**。
    D-2 定的默认是 cpu，gpu 只能由调用方显式点名，不许哪天把默认改成 auto。"""
    from kernel.shared import inference

    ctx2 = Context(staging=ctx.staging, prefer="gpu")
    info = ctx2.provider()
    accel = [p for p in info["available"]
             if p in inference.ACCEL_PROVIDERS and p not in inference.CLOUD_PROVIDERS]
    assert info["tier"] == ("gpu" if accel else "cpu")
    assert info["prefer"] == "gpu"
    assert "AzureExecutionProvider" not in info["providers"]
    if not accel:
        assert info["fell_back"] is True
        assert any("降级" in r or "独显" in r for r in info["reasons"])
    assert inference.DEFAULT_PREFER == "cpu"          # 默认档不许被这条改走


# ── 端点级 ──────────────────────────────────────────────────────────────────
def test_status_reports_weights_with_place_to_put_them(tmp_path):
    report = handlers.status_report(staging=Staging(tmp_path))
    rows = {r["weight"]: r for r in report["weights"]}
    assert "birefnet-general-lite.onnx" in rows
    row = rows["birefnet-general-lite.onnx"]
    assert row["ready"] is False and row["optional"] is True
    assert row["put_it_at"] and all(isinstance(p, str) for p in row["put_it_at"])
    assert rows["modnet.onnx"]["ready"] is WEIGHTS_PRESENT
    assert report["offline"]["outbound_allowed"] is False
    assert "AzureExecutionProvider" in report["offline"]["blocked_cloud_providers"]
    assert report["ui_free"]["ok"] is True


def test_status_lists_all_four_weight_domains(tmp_path):
    """「能力域的权重就绪情况」：idphoto / docscan 有权重表（docscan 那份是 M0 接线时
    由 capabilities 显式登记的），print / kernel 无权重（也要能一眼看出是「不需要」
    而不是「探测挂了」）。"""
    report = handlers.status_report(staging=Staging(tmp_path))
    mods = {r["module"] for r in report["weights"]}
    assert mods == {"idphoto", "docscan"}
    assert set(report["weight_dirs"]) == {"idphoto", "docscan"}
    assert "uvdoc_best_model.pkl" in report["weight_dirs"]["docscan"]["expected"]
    # 找边已经没有权重了（DocAligner 三枚 ONNX 2026-10-17 出局）
    assert "fastvit_sa24_h_e_bifpn_256_fp32.onnx" not in report["weight_dirs"]["docscan"]["expected"]
    assert report["problems"] == [], report["problems"]
    assert {c["module"] for c in report["capabilities"]} >= {"idphoto", "docscan", "print", "kernel"}


def test_http_round_trip_with_real_weights(live):
    """端点 → 暂存 → 能力 → 产物句柄，整条链路一次跑通（不是单函数拼起来的）。"""
    st, port = live
    if not WEIGHTS_PRESENT:
        pytest.skip("没挂 idphoto 权重")
    data = demo_portrait() or studio_portrait()
    boundary = "----anttoolboxRoundTrip"
    body = ((f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; "
             f"filename=\"rt.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n").encode()
            + data
            + b"\r\n" + f"--{boundary}\r\nContent-Disposition: form-data; name=\"module\"\r\n\r\n"
            "idphoto\r\n".encode() + f"--{boundary}--\r\n".encode())
    req = urllib.request.Request(f"http://127.0.0.1:{port}/api/images", data=body,
                                 headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(req, timeout=60) as res:
        handle = json.loads(res.read())["data"]["id"]
    task = json.dumps({"capability": "toolbox.idphoto.swap_bg@1",
                       "input": {"image": handle, "color": "white"}}).encode()
    req2 = urllib.request.Request(f"http://127.0.0.1:{port}/api/v1/tasks", data=task,
                                  headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req2, timeout=180) as res:
        payload = json.loads(res.read())
    assert payload["ok"] is True, payload
    assert payload["data"]["image"]["id"].startswith("sha256:")
    assert payload["data"]["elapsed_ms"] >= 0
