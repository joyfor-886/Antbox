"""证件照七条能力的真跑（`toolbox.idphoto.*@1`）。

跑的是**真权重**（本机 `kernel/models/idphoto/`）：
- `modnet.onnx` / `face_detection_yunet_2023mar.onnx` 在位 → 出真结果；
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
from kernel.engine.idphoto import head_geom
from kernel.shared import paths

WEIGHTS_PRESENT = paths.weight_path("modnet.onnx", "idphoto") is not None
YUNET_WEIGHT = paths.weight_path("face_detection_yunet_2023mar.onnx", "idphoto") is not None
needs_modnet = pytest.mark.skipif(not WEIGHTS_PRESENT, reason="没挂 idphoto 权重目录")
needs_yunet = pytest.mark.skipif(not YUNET_WEIGHT, reason="缺 face_detection_yunet_2023mar.onnx")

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
@needs_yunet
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
    if not YUNET_WEIGHT:
        pytest.skip("没挂 YuNet 权重，这条走缺权重分支")
    stored = upload(ctx, solid(), "flat.png")
    with pytest.raises(KernelError) as ex:
        call_error(ctx, "toolbox.idphoto.detect_face@1", {"image": stored.id})
    assert ex.value.code == "NEEDS_REVIEW"
    assert ex.value.domain == "algorithm"
    assert ex.value.status == 200                    # 信封送达，页面才分得清这两件事
    assert "重拍" in ex.value.message


@needs_yunet
@pytest.mark.parametrize("capability", ["toolbox.idphoto.detect_face@1",
                                        "toolbox.idphoto.blur_check@1"])
def test_face_paths_use_yunet_not_the_frozen_retinaface(ctx, monkeypatch, capability):
    """RetinaFace 已于 2026-10-18 从能力层移除：把 engine 的 face 模块打成必炸，
    detect_face 与 blur_check 仍要出真结果。"""
    def boom(*a, **k):
        raise AssertionError("能力层不许再调用 RetinaFace")

    monkeypatch.setattr("kernel.engine.idphoto.face.detect_faces", boom)
    monkeypatch.setattr("kernel.engine.idphoto.face.measure", boom)
    sample = demo_portrait()
    if sample is None:
        pytest.skip(f"没有 {DEMO_DIR} 里的人像样张")
    stored = upload(ctx, sample, "portrait.jpg")
    data = call(ctx, capability, {"image": stored.id})
    if capability.endswith("blur_check@1"):
        assert data["used_face"] is True
    else:
        assert data["count"] >= 1
        assert len(data["primary"]["lm"]) == 5


# ── 模糊预检 ────────────────────────────────────────────────────────────────
@needs_yunet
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


# ── 取景体检 / 按头高出片（无 retinaface）─────────────────────────────────
@needs_yunet
def test_yunet_chin_matches_independent_ground_truth():
    """取景的下巴必须落在嘴下方。钉住 2026-10-18 换检测器那次修复：

    旧实现靠明暗结构猜下巴，五张样张里四张偏 60–230px（有的直接落在眼睛上）；
    现在取 YuNet 人脸框底边。这张样张上 YuNet 与 MediaPipe FaceLandmarker 的
    152 号下巴点相差 20.9px / 1500px（1.4% 画高），GT 录在这里当护栏，
    测试本身不依赖 mediapipe。"""
    p = DEMO_DIR / "张三.jpg"
    if not p.is_file():
        pytest.skip(f"没有 {p} 这张人像样张")
    rgb = np.asarray(Image.open(p).convert("RGB"))
    face = head_geom.detect_face(rgb)
    assert face is not None
    assert face["score"] >= 0.8
    _, _, _, chin = face["box"]
    assert abs(chin - 904.7) <= 0.02 * rgb.shape[0]
    lm = face["lm"]
    mouth_y = float((lm[3][1] + lm[4][1]) / 2.0)
    assert chin > mouth_y + 0.15 * face["face_h"]


def test_fragmented_face_merged_by_overlap_and_chin_taken_from_chin_box():
    """真实客片形态：YuNet 把同一张脸拆成上下堆叠、眼关键点又被框位带偏的碎片。

    2026-10-20 用 21 张门店真照实测：按眼距去重会漏并（眼中心可差 200px，一张脸
    报成两张），按面积选会选中「额→嘴」残片让下巴截短 93~274px。这里钉两条：
    ① 空间重叠的碎片必须并成一张脸；② 下巴取「嘴离底边 10%~50% 框高」那个碎片的
    底边，不取半脸残片的嘴线。"""
    def make(box, lm, score):
        return {"box": box, "lm": np.asarray(lm, np.float32), "score": score,
                "face_w": box[2] - box[0], "face_h": box[3] - box[1]}

    # 吴逸豪 1274×1726 实测：上半框面积更大（旧逻辑会选中它），但底边在嘴线；
    # 下半框（眼→下巴）底边 1044 才是真下巴。
    upper = make((342.0, 229.0, 889.0, 764.6), [[506, 548], [777, 551], [652, 709],
                                                [518, 758], [764, 760]], 0.763)
    lower = make((451.0, 522.0, 985.0, 1044.0), [[506, 548], [777, 551], [652, 709],
                                                 [577, 819], [782, 819]], 0.656)
    groups = head_geom._group_boxes([upper, lower])
    assert len(groups) == 1                        # 碎片并成一张脸
    ok = [d["box"][3] for d in groups[0]["dets"] if head_geom._mouth_to_bottom_ok(d)]
    assert max(ok) == pytest.approx(1044.0)        # 下巴 = 含下巴碎片底边
    assert not head_geom._mouth_to_bottom_ok(upper)  # 嘴贴底边的残片不算下巴候选


def test_chin_from_group_union_and_face_chin_uses_stored_value():
    """并组后的脸：box 底边 = 下巴；face_chin 直接回存下来的下巴，不再外推。"""
    def make(box, lm, score):
        return {"box": box, "lm": np.asarray(lm, np.float32), "score": score,
                "face_w": box[2] - box[0], "face_h": box[3] - box[1]}
    # 王丽 1760×2103 实测：上半框（额→鼻）与下半框（眼→下巴）并组后，
    # 联合框的左右/上边界取自两框，底边取自带下巴的框。
    upper = make((720.0, 522.0, 1204.0, 1098.0), [[873, 819], [1114, 822], [995, 960],
                                                  [905, 1078], [1100, 1080]], 0.652)
    lower = make((467.0, 839.0, 1042.0, 1549.0), [[673, 912], [973, 894], [823, 1001],
                                                  [710, 1420], [952, 1418]], 0.609)
    groups = head_geom._group_boxes([upper, lower])
    assert len(groups) == 1
    g = groups[0]
    x1, y1, x2, y2 = g["box"]
    assert (x1, y1, x2) == (467.0, 522.0, 1204.0)   # 联合边界
    ok = [d["box"][3] for d in g["dets"] if head_geom._mouth_to_bottom_ok(d)]
    assert max(ok) == pytest.approx(1549.0)
    face = {"box": (x1, y1, x2, y2), "chin": float(max(ok)),
            "lm": upper["lm"], "score": 0.652}
    assert head_geom.face_chin(face) == pytest.approx(1549.0)
    assert head_geom.face_center(face) == pytest.approx(993.5, abs=1.0)


def test_normal_face_box_chin_is_kept():
    face = {"box": (100, 100, 400, 500),
            "lm": np.asarray([[180, 200], [320, 200], [250, 300],
                              [190, 420], [310, 420]], np.float32),
            "score": 0.9, "face_w": 300, "face_h": 400}
    assert head_geom.face_chin(face) == pytest.approx(500.0)


@needs_modnet
def test_preflight_reads_framing_without_retinaface(ctx, monkeypatch):
    """产品路径的取证景不能再碰 retinaface：把 face.measure 打成必炸，
    体检仍要给出头高/留白与清晰度。"""
    def boom(*a, **k):
        raise AssertionError("preflight 不许调用 RetinaFace")

    monkeypatch.setattr("kernel.engine.idphoto.face.measure", boom)
    sample = demo_portrait()
    if sample is None:
        pytest.skip(f"没有 {DEMO_DIR} 里的人像样张")
    stored = upload(ctx, sample, "portrait.jpg")
    data = call(ctx, "toolbox.idphoto.preflight@1",
                {"image": stored.id, "size": "480x640"})
    assert data["framing"]["known"] is True
    assert data["framing"]["band"]["head"] == [0.63, 0.70]
    assert data["framing"]["band"]["top"] == [0.05, 0.09]
    assert data["framing"]["passes"] in (True, False)
    assert data["head"]["found"] is True
    assert set(data["blur"]["values"]) == {"long_side", "sharp", "noise"}
    assert "不是公告硬指标" in data["reference"]["basis"]


@needs_modnet
def test_compose_natural_keeps_source_framing_and_target_size(ctx, monkeypatch):
    def boom(*a, **k):
        raise AssertionError("compose 不许调用 RetinaFace")

    monkeypatch.setattr("kernel.engine.idphoto.face.measure", boom)
    sample = demo_portrait()
    if sample is None:
        pytest.skip(f"没有 {DEMO_DIR} 里的人像样张")
    stored = upload(ctx, sample, "portrait.jpg")
    data = call(ctx, "toolbox.idphoto.compose@1",
                {"image": stored.id, "color": "blue", "size": "480x640", "dpi": 300})
    assert data["framing"]["mode"] == "natural"
    assert data["framing"]["known"] is True
    assert data["framing"]["result"] == {
        "head_ratio": data["framing"]["source"]["head_ratio"],
        "top_ratio": data["framing"]["source"]["top_ratio"],
        "center_ratio": 0.5,
    }
    out = ctx.staging.resolve(data["image"]["id"])
    with Image.open(out.path) as im:
        assert im.format == "JPEG" and im.size == (480, 640)
        assert round(im.info.get("dpi", (0, 0))[0]) == 300


@needs_modnet
def test_compose_target_mode_returns_the_requested_framing(ctx):
    sample = demo_portrait()
    if sample is None:
        pytest.skip(f"没有 {DEMO_DIR} 里的人像样张")
    stored = upload(ctx, sample, "portrait.jpg")
    data = call(ctx, "toolbox.idphoto.compose@1",
                {"image": stored.id, "color": "white", "size": "480x640",
                 "head_ratio": 0.42, "top_margin": 0.07})
    assert data["framing"]["mode"] == "target"
    assert data["framing"]["result"]["head_ratio"] == pytest.approx(0.42)
    assert data["framing"]["result"]["top_ratio"] == pytest.approx(0.07)
    assert data["framing"]["result"]["center_ratio"] == 0.5


@needs_modnet
def test_prepare_returns_full_res_transparent_master_and_head_geometry(ctx, monkeypatch):
    """手动构图的底座：一次抠像给全分辨率 RGBA 母版，页面才能在本地实时裁切；
    返回的源图头高/留白必须与 preflight 同口径，不能再碰 RetinaFace。"""
    def boom(*a, **k):
        raise AssertionError("prepare 不许调用 RetinaFace")

    monkeypatch.setattr("kernel.engine.idphoto.face.measure", boom)
    sample = demo_portrait()
    if sample is None:
        pytest.skip(f"没有 {DEMO_DIR} 里的人像样张")
    stored = upload(ctx, sample, "portrait.jpg")
    data = call(ctx, "toolbox.idphoto.prepare@1", {"image": stored.id})
    assert data["framing"]["known"] is True
    assert data["head"]["found"] is True
    assert 0.0 < data["head"]["head_ratio"] < 0.95
    assert set(data["blur"]["values"]) == {"long_side", "sharp", "noise"}
    assert "不是公告硬指标" in data["reference"]["basis"]
    out = ctx.staging.resolve(data["image"]["id"])
    with Image.open(out.path) as im:
        assert im.format == "PNG" and im.mode == "RGBA"
        assert im.size == (data["width"], data["height"])
        alpha = np.asarray(im)[..., 3]
        assert alpha.min() == 0              # 背景真的透明，页面才能换任意底色
        assert alpha.max() > 200
    assert data["person_h"] > 0 and data["bbox"][2] > data["bbox"][0]


def test_prepare_gates_on_face_before_matting(ctx, monkeypatch):
    """人像检测前置（2026-11-07）：没人脸的图必须在抠图**之前**被拒，
    不能先跑昂贵的 MODNet 再兜底。用 _alpha_for 炸断言证明抠图根本没被调用。"""
    if not YUNET_WEIGHT:
        pytest.skip("缺 YuNet 权重，门禁不生效（降级路径另测）")

    def no_matting(*a, **k):
        raise AssertionError("没人脸时不该跑到抠图")

    monkeypatch.setattr("kernel.capabilities.idphoto._alpha_for", no_matting)
    stored = upload(ctx, solid())          # 纯色图，无人脸
    with pytest.raises(KernelError) as ex:
        call_error(ctx, "toolbox.idphoto.prepare@1", {"image": stored.id})
    assert ex.value.code == "PERSON_NOT_FOUND"
    assert ex.value.domain == "algorithm"
    assert ex.value.retryable is False


def test_prepare_face_gate_degrades_when_yunet_absent(ctx, monkeypatch):
    """缺 YuNet 权重时门禁降级（硬约束：缺权重不堵死流程），回到旧的抠图兜底路径。"""
    if not WEIGHTS_PRESENT:
        pytest.skip("没挂 modnet 权重")
    real_weight_path = paths.weight_path

    def no_yunet(fname, module=None, *a, **k):
        if fname == head_geom.YUNET_WEIGHT:
            return None
        return real_weight_path(fname, module, *a, **k)

    monkeypatch.setattr("kernel.capabilities.idphoto.paths.weight_path", no_yunet)
    monkeypatch.setattr("kernel.engine.idphoto.swap_bg.shrink_alpha",
                        lambda a, px: np.zeros_like(np.asarray(a, np.float32)))
    stored = upload(ctx, solid())
    with pytest.raises(KernelError) as ex:
        call_error(ctx, "toolbox.idphoto.prepare@1", {"image": stored.id})
    # 门禁跳过 → 走到抠图像素不足的旧兜底
    assert ex.value.code == "NEEDS_REVIEW"
    assert ex.value.domain == "algorithm"


def test_prepare_flat_image_is_needs_review(ctx, monkeypatch):
    """绕过人脸门禁后，抠图像素不足仍必须是 NEEDS_REVIEW，不是内部错误。"""
    if not WEIGHTS_PRESENT:
        pytest.skip("没挂 modnet 权重")
    # 让门禁放行（假装有脸），专测下游「抠不出人像」的兜底
    monkeypatch.setattr("kernel.engine.idphoto.head_geom.detect_faces",
                        lambda rgb: [{"box": (0, 0, 10, 10), "score": 0.9,
                                      "lm": np.zeros((5, 2), np.float32)}])
    monkeypatch.setattr("kernel.engine.idphoto.swap_bg.shrink_alpha",
                        lambda a, px: np.zeros_like(np.asarray(a, np.float32)))
    stored = upload(ctx, solid())
    with pytest.raises(KernelError) as ex:
        call_error(ctx, "toolbox.idphoto.prepare@1", {"image": stored.id})
    assert ex.value.code == "NEEDS_REVIEW"
    assert ex.value.domain == "algorithm"


def test_compose_requires_a_concrete_size(ctx):
    stored = upload(ctx, solid())
    with pytest.raises(KernelError) as ex:
        call_error(ctx, "toolbox.idphoto.compose@1", {"image": stored.id})
    assert ex.value.code == "BAD_REQUEST"
    assert "目标尺寸" in ex.value.message


@needs_modnet
def test_preflight_flat_image_is_unknown_not_a_crash(ctx):
    """认不出头是「判不出来」，不是程序坏了：体检照常返回，出图走降级。"""
    stored = upload(ctx, solid())
    data = call(ctx, "toolbox.idphoto.preflight@1", {"image": stored.id})
    assert data["framing"]["known"] is False
    assert data["framing"]["passes"] is None
    assert data["head"]["found"] is False
    assert data["blur"]["passes"] in (True, False)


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
    """没有 YuNet 时预检退回中心区（engine 本来就支持的降级），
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
def test_cloud_providers_never_chosen_and_not_a_fake_degradation(ctx):
    """onnxruntime 1.31 会把 `AzureExecutionProvider` 列为可用，而它会**真往外发请求**。
    底座已拉黑；拉黑是正常状态，不许顺手报成「已降级」（§4.5 D-2，合规红线）。"""
    info = ctx.provider()
    assert "AzureExecutionProvider" not in info["providers"]
    assert "AzureExecutionProvider" in info["available"]      # 如实显示「可用但被屏蔽」
    assert any("屏蔽" in r for r in info["reasons"])
    if "AzureExecutionProvider" in info["available"]:
        assert info["fell_back"] is False
        assert not any(w["code"] == "PROVIDER_FALLBACK" for w in ctx.warnings)


@needs_modnet
def test_provider_fallback_is_warning_not_error(ctx, monkeypatch):
    """真降级「可见但非错误」：跟着成功结果回，不占 ok 字段（§4.4）。

    构造真降级：点名 gpu 但把加速 EP 抹掉，走 CPU 兜底 —— 这时才该出现
    PROVIDER_FALLBACK；只是「屏蔽 Azure」不算降级。
    """
    from kernel.shared import inference

    monkeypatch.setattr(inference, "ACCEL_PROVIDERS", ())
    stored = upload(ctx, studio_portrait())
    data = handlers.run_task(
        ctx.staging,
        {"capability": "toolbox.idphoto.blur_check@1", "input": {"image": stored.id}},
        prefer="gpu",
    )
    assert any(w["code"] == "PROVIDER_FALLBACK" for w in data["warnings"])
    assert data["provider"]["fell_back"] is True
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
    """「能力域的权重就绪情况」：idphoto / imagefix 有权重表（imagefix 那份是 M0 接线时
    由 capabilities 显式登记的），print / kernel 无权重（也要能一眼看出是「不需要」
    而不是「探测挂了」）。"""
    report = handlers.status_report(staging=Staging(tmp_path))
    mods = {r["module"] for r in report["weights"]}
    assert mods == {"idphoto", "imagefix"}
    assert set(report["weight_dirs"]) == {"idphoto", "imagefix"}
    assert "uvdoc_best_model.pkl" in report["weight_dirs"]["imagefix"]["expected"]
    # 找边已经没有权重了（DocAligner 三枚 ONNX 2026-10-17 出局）
    assert "fastvit_sa24_h_e_bifpn_256_fp32.onnx" not in report["weight_dirs"]["imagefix"]["expected"]
    assert report["problems"] == [], report["problems"]
    assert {c["module"] for c in report["capabilities"]} >= {"idphoto", "imagefix", "kernel"}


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
