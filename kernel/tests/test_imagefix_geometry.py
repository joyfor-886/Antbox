"""`kernel/engine/imagefix/geometry.py` 的测试：几何自检必须逮住静默出错、裁切必须自带 2mm、
拉直必须 gate 在裁边之后、remap 必须等价于 torch、缺权重不许抛异常。

主运行 venv 没有 torch（只有 onnxruntime），所以：
* 找边的**判决逻辑**用假热图会话测，不碰真权重 —— 快且逐位确定；
* 真权重/真样张那两条（remap 等价、25 张复现产物）用 `importorskip` / 环境变量闸门，
  缺依赖就 skip，**绝不把「没装依赖」报成「算法坏了」**（§4.4 同一口径）。
"""

import os

import numpy as np
import pytest

cv2 = pytest.importorskip("cv2")

from kernel.engine.imagefix import geometry as G   # noqa: E402

# ---------- 合成样张：灰桌 + 略歪的白纸（带正文），是自检的稳定底座 ----------


def make_page(w=900, h=700, *, tilt=6.0, paper=240, desk=90, inset=0):
    """返回 (rgb, 纸的真四角 TL/TR/BR/BL)。inset>0 时四角整体往里缩 = 「框画在纸内部」。

    纸只占画面 2/3：四角离画框足够远，喂给假热图时角团不会被网格边界切掉。
    """
    rgb = np.full((h, w, 3), desk, np.uint8)
    cx, cy = w / 2.0, h / 2.0
    pw, ph = w * 0.66, h * 0.72
    box = cv2.boxPoints(((cx, cy), (pw, ph), tilt))
    cv2.fillPoly(rgb, [np.int32(box)], (paper, paper, paper))
    for k in range(12):                                # 「正文」：等距黑条，给墨密度用
        y = int(cy - ph / 2 + 30 + k * (ph - 60) / 11)
        cv2.line(rgb, (int(cx - pw / 2 + 46), y), (int(cx + pw / 2 - 46), y), (28, 28, 28), 4)
    order = np.array([box[1], box[2], box[3], box[0]], np.float32)
    q = G.order_points(order)
    if inset:
        c = q.mean(0)
        span = max(float(np.hypot(*(q[2] - q[0]))), 1.0)
        q = c + (q - c) * (1.0 - inset / span)
    return np.ascontiguousarray(rgb), q.astype(np.float32)


# ---------- 假检测器：把 find_edges 的判决路径与「候选怎么来的」解绑 ----------


def fake_detect(quad, conf, method="fake"):
    """返回一个替身 `detect_quad`：给定四角与 confidence，只看判决不看来源。"""

    def _det(rgb, **kw):
        return {"quad": None if quad is None else np.asarray(quad, np.float32),
                "confidence": float(conf), "method": method,
                "evidence": {"stub": True}}
    return _det


def use_detect(monkeypatch, quad, conf):
    monkeypatch.setattr(G.classical, "detect_quad", fake_detect(quad, conf))


# ================= 1. 退化四边形必被 flag =================


@pytest.mark.parametrize("quad,label", [
    # 两个角重合 + 一条塌边：dewarpnet_13_2 的真实形状
    ([[140, 120], [520, 130], [500, 430], [141, 124]], "collapsed_corner"),
    # 只框到上半张：dewarpnet_14_2 的形状（上下边明显不等 → 梯形）
    ([[200, 120], [560, 130], [640, 300], [160, 305]], "half_page_trapezoid"),
    # 极窄薄片
    ([[300, 100], [340, 100], [345, 480], [295, 480]], "sliver"),
    # 上下边差约 30% 的梯形：透视上不像任何一张纸
    ([[200, 120], [600, 130], [700, 430], [120, 420]], "uneven_opposite_edges"),
])
def test_degenerate_quad_is_always_flagged(quad, label):
    rgb, _ = make_page()
    res = G.check_quad(rgb, np.array(quad, np.float32))
    assert "degenerate_quad" in res["flags"], label
    assert res["needs_review"] is True


def test_clean_rect_quad_passes_gate():
    rgb, q = make_page()
    res = G.check_quad(rgb, q)
    assert res["flags"] == [], res["flags"]
    assert res["needs_review"] is False and res["reason"] is None


def test_inset_quad_flagged_as_crop_inside_page():
    """四角整体往纸里缩：裁下去必然切进正文 —— 靠像素证据逮，不靠置信度。"""
    rgb, q = make_page(inset=150)
    res = G.check_quad(rgb, q)
    assert set(res["flags"]) & {"crop_line_inside_page", "no_crop_boundary",
                                "crop_hides_content"}, res["flags"]
    assert res["needs_review"] is True


def test_full_frame_quad_and_tiny_target_flagged():
    rgb, _ = make_page()
    W, H = rgb.shape[1], rgb.shape[0]
    frame = G.check_quad(rgb, np.array([[0, 0], [W - 1, 0], [W - 1, H - 1], [0, H - 1]],
                                       np.float32))
    assert "quad_is_frame" in frame["flags"]
    tiny = G.check_quad(rgb, np.array([[430, 330], [470, 330], [470, 370], [430, 370]],
                                      np.float32))
    assert "target_too_small" in tiny["flags"]


def test_broken_quad_is_review_not_crash():
    rgb, _ = make_page()
    with pytest.raises(ValueError):            # 连坐标形状都不是：这是调用方的 bug，得响
        G.check_quad(rgb, "junk")
    for bad in (None, [[0, 0], [1, 1]], np.full((4, 2), np.nan), []):
        res = G.check_quad(rgb, bad)
        assert res["quad"] is None and res["needs_review"] is True, bad


def test_aspect_out_of_paper_range_flagged():
    rgb, _ = make_page()
    res = G.check_quad(rgb, np.array([[10, 330], [890, 326], [890, 356], [10, 360]], np.float32))
    assert "off_paper_aspect" in res["flags"]


# ================= 2. find_edges：判决顺序与降级 =================


def test_find_edges_auto_pass_from_detector(monkeypatch):
    rgb, q = make_page()
    use_detect(monkeypatch, q, 0.92)
    res = G.find_edges(rgb)
    assert res["quad"] is not None and len(res["quad"]) == 4
    assert res["confidence"] > G.CONF_THRESHOLD, res["confidence"]
    assert res["flags"] == [], res["flags"]
    assert res["needs_review"] is False and res["reason"] is None
    assert set(res["timings"]) == {"model", "classical", "check"}
    assert {"quad", "confidence", "flags", "needs_review", "reason", "timings"} <= set(res)
    got = np.asarray(res["quad"], np.float32)
    assert float(np.abs(got - q).max()) < 1.0, "四角必须原样过自检，不许被改写"


def test_low_confidence_goes_to_review_even_with_good_shape(monkeypatch):
    rgb, q = make_page()
    use_detect(monkeypatch, q, 0.52)
    res = G.find_edges(rgb)
    assert res["confidence"] < G.CONF_THRESHOLD
    assert "low_confidence" in res["flags"] and res["needs_review"] is True


def test_geometry_gate_overrules_high_confidence(monkeypatch):
    """§C-4 的核心：4 例静默出错的置信度与干净检出重叠，只能靠形状/像素证据拦。

    用满配 confidence 喂一个 13_2 式退化四边形 —— 阈值说了算的话它就会自动放行。
    """
    rgb, _ = make_page()
    bad = np.array([[140, 120], [520, 130], [500, 430], [141, 124]], np.float32)
    use_detect(monkeypatch, bad, 0.97)
    res = G.find_edges(rgb)
    assert res["confidence"] > G.CONF_THRESHOLD, res["confidence"]
    assert "degenerate_quad" in res["flags"] and res["needs_review"] is True


def test_find_edges_no_candidate_is_edge_not_found(monkeypatch):
    """检测器给不出框（三路候选全空）→ 判人工确认，不硬猜四个角。"""
    rgb, _ = make_page()
    use_detect(monkeypatch, None, 0.0)
    res = G.find_edges(rgb)
    assert res["quad"] is None and "edge_not_found" in res["flags"]
    assert res["needs_review"] is True


def test_find_edges_needs_no_weight(monkeypatch):
    """找边**不依赖必需权重**：模型档不可用时回经典档，不许留「缺权重」这条假告警。"""
    rgb, q = make_page()
    from kernel.shared import paths
    monkeypatch.setattr(paths, "weight_path", lambda name, module=None: None)
    use_detect(monkeypatch, q, 0.9)
    res = G.find_edges(rgb)
    assert "weight_missing" not in res["flags"], res["flags"]
    assert res["weight"] is None and res["needs_review"] is False
    assert set(G.describe()) >= {"edge", "dewarp"}
    assert G.describe()["edge"]["weights"] == ["docquadnet256.ort"]


def test_find_edges_swallows_detector_error(monkeypatch):
    rgb, _ = make_page()

    def boom(arr, **kw):
        raise RuntimeError("检测器炸了")

    monkeypatch.setattr(G.classical, "detect_quad", boom)
    res = G.find_edges(rgb)
    assert res["quad"] is None and "detector_error" in res["flags"] and res["needs_review"] is True


# ================= 3. rectify：自带 ≥2mm 安全边 =================


def test_rectify_rotates_tilted_text_lines_and_reports_reason():
    """正文整体歪 4° 时按相反方向转回；量不出（空白页）就如实不动。"""
    h, w = 700, 900
    img = np.full((h, w, 3), 245, np.uint8)
    for k in range(12):
        y = 70 + k * 45
        cv2.line(img, (120, y), (w - 120, y), (25, 25, 25), 4)
    rot = cv2.getRotationMatrix2D((w / 2, h / 2), -4.0, 1.0)
    img = np.ascontiguousarray(cv2.warpAffine(img, rot, (w, h),
                                              borderMode=cv2.BORDER_REPLICATE))
    q = np.array([[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]], np.float32)
    res = G.rectify(img, q, paper="auto")
    assert res["skew_applied"] is True
    assert abs(res["skew_deg"] - 4.0) <= 0.4, res["skew_deg"]
    after = G.textdewarp.estimate(res["image"])
    assert abs(after["skew_deg"]) < G.SKEW_MIN_DEG, after["skew_deg"]

    blank = np.full((h, w, 3), 245, np.uint8)
    miss = G.rectify(blank, q, paper="auto")
    assert miss["skew_applied"] is False and miss["skew_deg"] is None
    assert "文本行" in miss["skew_reason"]


def test_rectify_carries_two_mm_safety_margin():
    rgb, q = make_page()
    res = G.rectify(rgb, q, paper="a4")
    assert G.SAFETY_PX == 24                            # 2mm@300dpi ≈ 23.6 → 24px
    assert res["margin_px"] >= G.SAFETY_PX, res["margin_px"]
    assert res["margin_ok"] is True and res["content_cut"] is False
    h, w = res["image"].shape[:2]
    assert sorted((w, h)) == sorted(G.A4_PORTRAIT)       # 显式 A4 档仍是 2480×3508
    assert res["dpi"] == G.TARGET_DPI
    dq = np.asarray(res["quad_used"], np.float32)
    assert dq.shape == (4, 2) and np.isfinite(dq).all()


def test_rectify_auto_keeps_the_quad_aspect_and_reports_estimated_dpi():
    """默认 auto：长宽比 = 纸的真实比例，dpi 按成品长边 / A4 长边如实估算。"""
    rgb, q = make_page()
    res = G.rectify(rgb, q)
    assert res["paper"] == "auto"
    lens = [float(np.hypot(*(q[(i + 1) % 4] - q[i]))) for i in range(4)]
    horiz, vert = (lens[0] + lens[2]) / 2.0, (lens[1] + lens[3]) / 2.0
    h, w = res["image"].shape[:2]
    assert abs(w / h - horiz / vert) < 0.03
    assert res["dpi"] == G.estimate_dpi(w, h, "auto")
    assert res["dpi"] > 0
    if max(w, h) < G.A4_PORTRAIT[1]:
        assert res["dpi"] < G.TARGET_DPI                     # 小图不谎报 300


def test_rectify_wider_margin_than_the_quad_itself():
    """外扩后的裁切框必须把原四角整个包进去 —— 这就是「不切内容」的几何保证。"""
    import cv2 as C
    rgb, q = make_page()
    res = G.rectify(rgb, q)
    poly = np.asarray(res["quad_used"], np.float32).reshape(-1, 1, 2)
    for x, y in q:
        assert C.pointPolygonTest(poly, (float(x), float(y)), False) > 0.0


def test_rectify_content_cut_flag_tracks_geometry():
    rgb, q = make_page()
    assert G.rectify(rgb, q)["content_cut"] is False
    shrunk = (q.mean(0) + (q - q.mean(0)) * 0.70).astype(np.float32)
    assert G.rectify(rgb, shrunk)["content_cut"] is True


def test_rectify_without_quad_is_passthrough():
    rgb, _ = make_page()
    res = G.rectify(rgb, None)
    assert res["margin_px"] == 0 and res["content_cut"] is False
    assert res["image"].ndim == 3 and res["image"].dtype == np.uint8


# ================= 4. dewarp：gate + 平纸跳过 + 缺依赖降级 =================


def test_dewarp_refuses_without_edge_uvdoc():
    """边没检出绝不能对整帧跑 UVDoc —— 实测会把背景一起拉歪（REPORT §5）。

    文本行档不受这条限制：它自己会因为「没文字」拒绝，不需要拐角。
    """
    rgb, _ = make_page()
    res = G.dewarp(rgb, None, method="uvdoc")
    assert res["applied"] is False and res["method"] == "uvdoc"
    assert np.array_equal(res["image"], rgb)
    assert "边未检出" in res["reason"]


def _flat_grid(gw=31, gh=45):
    bx, by = np.meshgrid(np.linspace(-1, 1, gw, dtype=np.float32),
                         np.linspace(-1, 1, gh, dtype=np.float32))
    return np.stack([bx, by]).astype(np.float32)


def test_dewarp_skips_flat_page(monkeypatch):
    """平纸跳过：网格位移 ≈ 0 时不动，免得把直的东西拉弯。"""
    rgb, q = make_page()
    monkeypatch.setattr(G, "_uvdoc_available", lambda: True)
    monkeypatch.setattr(G, "uvdoc_grid", lambda img: _flat_grid())
    res = G.dewarp(rgb, q, method="uvdoc")
    assert res["applied"] is False and "平坦" in res["reason"]
    assert res["image"].shape[:2] == G.rectify(rgb, q)["image"].shape[:2]


def test_dewarp_applies_when_page_is_curved(monkeypatch):
    rgb, q = make_page()
    base = _flat_grid()
    bent = np.stack([base[0] + 0.06 * np.sin(np.pi * base[1]),
                     base[1] + 0.05 * np.sin(np.pi * base[0])]).astype(np.float32)
    monkeypatch.setattr(G, "_uvdoc_available", lambda: True)
    monkeypatch.setattr(G, "uvdoc_grid", lambda img: bent)
    res = G.dewarp(rgb, q, method="uvdoc")
    assert res["applied"] is True
    h, w = res["image"].shape[:2]
    assert (w, h) == G.rectify(rgb, q)["image"].shape[:2][::-1]   # 拉直在裁剪输出尺寸上做
    a4 = G.dewarp(rgb, q, method="uvdoc", paper="a4")
    h, w = a4["image"].shape[:2]
    assert sorted((w, h)) == sorted(G.A4_PORTRAIT)


def test_dewarp_accepts_already_cropped_page_without_quad(monkeypatch):
    """前端传的是已裁切页：`cropped=True` 时没有四角也能放行 UVDoc（画框里只剩纸）。"""
    rgb, _ = make_page()
    monkeypatch.setattr(G, "_uvdoc_available", lambda: True)
    monkeypatch.setattr(G, "uvdoc_grid", lambda img: _flat_grid())
    res = G.dewarp(rgb, None, method="uvdoc", cropped=True)
    assert res["method"] == "uvdoc" and "边未检出" not in res["reason"]
    assert res["image"].shape[:2] == rgb.shape[:2]


def test_dewarp_degrades_without_the_model(monkeypatch):
    rgb, q = make_page()
    monkeypatch.setattr(G, "_uvdoc_available", lambda: False)
    res = G.dewarp(rgb, q, method="uvdoc")
    assert res["applied"] is False
    assert res["image"].shape[:2] == G.rectify(rgb, q)["image"].shape[:2]
    assert "不在位" in res["reason"]


def test_dewarp_passes_custom_model_contract_and_identity(monkeypatch, tmp_path):
    rgb, q = make_page()
    seen = {}
    model_path = tmp_path / "grid.onnx"

    def custom_grid(image, *, model_path, input_size):
        seen.update(model_path=model_path, input_size=input_size)
        return _flat_grid()

    monkeypatch.setattr(G, "uvdoc_grid", custom_grid)
    res = G.dewarp(rgb, q, method="auto", model_path=model_path,
                   model_input_size=[320, 480], model_id="custom-grid", model_name="门店展平")
    assert seen == {"model_path": model_path, "input_size": [320, 480]}
    assert res["model_id"] == "custom-grid" and res["model_name"] == "门店展平"
    assert res["model_used"] is True and res["method"] == "uvdoc"
    assert res["applied"] is False and "平坦" in res["reason"]


def test_dewarp_custom_model_still_requires_crop(monkeypatch, tmp_path):
    rgb, _ = make_page()
    monkeypatch.setattr(G, "uvdoc_grid", lambda *args, **kwargs: pytest.fail("不应推理"))
    res = G.dewarp(rgb, None, method="auto", model_path=tmp_path / "grid.onnx")
    assert res["applied"] is False and "先完成裁边" in res["reason"]
    assert res["method"] == "uvdoc" and res["model_used"] is False


def test_uvdoc_grid_rejects_invalid_custom_output(monkeypatch, tmp_path):
    monkeypatch.setattr(G, "_uvdoc_model", lambda path=None: (
        "onnx", type("Session", (), {"get_inputs": lambda self: [type("Input", (), {"name": "image"})()],
                                     "run": lambda self, outputs, feed: [np.zeros((1, 3, 4, 4), np.float32)]})()))
    with pytest.raises(ValueError, match="输出"):
        G.uvdoc_grid(np.zeros((8, 8, 3), np.uint8), model_path=tmp_path / "grid.onnx")


def test_uvdoc_model_does_not_cache_missing_weight(monkeypatch):
    """权重初始缺席时不能把 None 写进缓存，避免装好权重后仍须重启内核。"""
    monkeypatch.setattr(G, "_UVDOC_CACHE", {})
    monkeypatch.setattr(G, "_uvdoc_onnx_path", lambda: None)
    assert G._uvdoc_model() is None
    assert "model" not in G._UVDOC_CACHE


def test_grid_displacement_is_zero_for_flat_and_positive_for_curved():
    base = _flat_grid()
    assert G.grid_displacement_px(base, 2480, 3508) == pytest.approx(0.0, abs=1e-3)
    bent = np.stack([base[0] + 0.05 * np.sin(np.pi * base[1]), base[1]]).astype(np.float32)
    assert G.grid_displacement_px(bent, 2480, 3508) > G.FLAT_MAX_DISP_PX


# ================= 5. remap 等价性：网格必须按 align_corners 上采样 =================


def test_upsample_align_corners_endpoints_and_shape():
    gh, gw = 5, 7
    grid = _flat_grid(gw, gh)
    up = G.upsample_align_corners(grid, 33, 41)
    assert up.shape == (2, 33, 41)
    np.testing.assert_allclose(up[0, :, 0], -1.0, atol=1e-4)      # 四角必须钉住
    np.testing.assert_allclose(up[0, :, -1], 1.0, atol=1e-4)
    np.testing.assert_allclose(up[1, 0, :], -1.0, atol=1e-4)
    np.testing.assert_allclose(up[1, -1, :], 1.0, atol=1e-4)


def test_remap_matches_torch_unwarp():
    """门：maxdiff ≤ 8。参考实测 maxdiff=1；用 cv2.resize 上采样网格会差到 240（REPORT §6）。"""
    torch = pytest.importorskip("torch")
    import torch.nn.functional as F

    g = np.random.default_rng(7)
    gh, gw = 45, 31
    base = _flat_grid(gw, gh)
    grid = np.stack([base[0] + g.normal(0, 0.05, (gh, gw)),
                     base[1] + g.normal(0, 0.05, (gh, gw))]).astype(np.float32)
    row = np.arange(0, 255, 1, dtype=np.uint8)
    img = np.ascontiguousarray(np.stack([np.tile(row, (120, 1))] * 3, -1))
    ours = G.remap_from_grid(img, grid)

    t = torch.from_numpy(img[:, :, ::-1].transpose(2, 0, 1).astype(np.float32)[None] / 255)
    up = F.interpolate(torch.from_numpy(grid)[None], size=img.shape[:2],
                       mode="bilinear", align_corners=True)
    ref = F.grid_sample(t, up.transpose(1, 2).transpose(2, 3), align_corners=True)
    ref = (ref[0].numpy().transpose(1, 2, 0)[:, :, ::-1] * 255).round().astype(np.uint8)
    assert ours.shape == ref.shape
    # 12px 边框不比较：本仓 remap 用 BORDER_REPLICATE（拉直后不留黑边），
    # torch 默认 BORDER_ZERO；±0.05 的位移在画框边缘会被插值放大到 >1，
    # 那些采样点两家必然不同（内区 maxdiff 实测 0），这不是格点约定错。
    inner = (slice(12, -12), slice(12, -12))
    diff = int(np.abs(ours.astype(np.int16) - ref.astype(np.int16))[inner].max())
    assert diff <= 8, f"remap 与 torch unwarp 不等价（内区 maxdiff={diff}）：查格点约定"


def test_naive_resize_upsample_is_the_wrong_convention():
    """反证：直接把网格 cv2.resize 上去（不是 align_corners 约定）偏差会远超门禁。

    这条是 REPORT §6 踩过的那个坑，留成测试免得下次又「顺手改成 cv2.resize」。
    """
    gh, gw = 45, 31
    base = _flat_grid(gw, gh)
    grid = np.stack([base[0] + 0.2 * np.sin(np.pi * base[1]), base[1]]).astype(np.float32)
    good = G.upsample_align_corners(grid, 120, 90)
    naive_x = cv2.resize(grid[0], (90, 120), interpolation=cv2.INTER_LINEAR).astype(np.float32)
    assert float(np.abs(good[0] - naive_x).max()) > 0.02


# ================= 6. 状态与权重登记 =================


def test_describe_reports_weights_without_loading():
    d = G.describe()
    assert d["conf_threshold"] == 0.6 and d["safety_px"] == 24
    assert d["edge"]["weights"] == ["docquadnet256.ort"] and d["edge"]["model"] == G.EDGE_MODEL
    assert "weight" in d["dewarp"]
    assert d["a4_portrait"] == [2480, 3508]


def test_register_expected_weights_is_idempotent():
    from kernel.shared import paths
    before = list(paths.EXPECTED_WEIGHTS.get("imagefix", []))
    G.register_expected_weights()
    G.register_expected_weights()
    after = paths.EXPECTED_WEIGHTS["imagefix"]
    assert len(after) == len(set(after)) >= len(before)
    assert sum(1 for w in after if w[0] == G.UVDOC_WEIGHT) == 1
    # 2026-11-06：运行态改成 ONNX（onnxruntime 随包，不再带 torch）；pkl 仅开发态回退。
    assert any(w[0] == G.UVDOC_WEIGHT for w in after)
    assert any(w[0] == G.UVDOC_TORCH_WEIGHT for w in after)
    # DocAligner 找边权重仍然不许回来（§6 C-4，2026-10-17 出局）。
    banned = ("fastvit", "lcnet050", "lcnet100")
    assert not [w for w in after if any(b in w[0] for b in banned)]


def test_kernel_engine_imports_no_ui_framework():
    import sys
    for banned in ("flask", "fastapi", "tkinter", "PyQt5", "uvicorn"):
        assert banned not in sys.modules or banned == "flask"     # flask 只可能来自别的测试


# ============ 7. 25 张真实样张复现（默认真跑；样张已在仓库根）============
#
# 2026-11-06 修：此前的 SAMPLES 拼成 `kernel/samples/real`（不存在），让两条几何硬验收
# 以「样张不进版本库（§7 隐私）」为由**默认 skip** —— 但这个理由是错的：25 张样张确实
# 已进库在仓库根 `samples/real`（`git ls-files samples/real` = 25）。现在路径指向真位置，
# 两条闸门默认执行，不再靠 ANTTOOLBOX_GEO_BENCH 环境变量才跑。

ARTIFACT = os.path.join(os.path.dirname(__file__), "artifacts", "classical_bench.json")
SAMPLES = os.environ.get(
    "ANTTOOLBOX_SAMPLES",
    os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
                 "samples", "real"),
)


def _sample_file(name):
    return next((x for x in os.listdir(SAMPLES) if x.startswith(name + ".")), None)


def _present_rows(rows):
    """只跑磁盘上真有的样张。2026-11-06：12 张来源不可溯源的样张已移出仓库
    （挪到 gitignored 的 `_samples/untraceable/`），artifact 仍保留它们的记录，
    但这些行只在把样张放回来的机器上才活跑，否则跳过 —— 不能因为文件不在就假装验过。"""
    return [r for r in rows if _sample_file(r["name"])]


def _live_row(name):
    """按当前代码在真样张上跑一页，返回 (accepted, res)。"""
    f = _sample_file(name)
    assert f, f"{name} 的样张找不到（{SAMPLES}）"
    img = cv2.imread(os.path.join(SAMPLES, f))
    res = G.find_edges(cv2.cvtColor(img, cv2.COLOR_BGR2RGB))
    acc = res["quad"] is not None and not res["flags"] and res["confidence"] >= 0.6
    return acc, res


@pytest.mark.skipif(not os.path.isdir(SAMPLES), reason=f"样张目录不在位：{SAMPLES}")
def test_bench_artifact_matches_live_code():
    """产物必须与**现役代码**一致：把磁盘上真有的样张逐个活跑，判决要对上 artifact。

    不再是「读同一份 JSON 断言它自己」的同义反复 —— 每条都调 G.find_edges 真跑。
    """
    import json
    d = json.load(open(ARTIFACT, encoding="utf-8"))
    assert d["meta"]["n_samples"] == 25                     # 原始 25 张的标定口径不变
    assert d["meta"]["corner_err_metric"] == "mean of 4 canonical-corner euclid dist vs GT px"
    rows = d["rows"]
    assert len(rows) == 25
    present = _present_rows(rows)
    assert present, "磁盘上一张可活跑的样张都没有，这条闸门等于没跑"
    for row in present:
        acc, res = _live_row(row["name"])
        assert acc == row["accepted"], \
            f"{row['name']} 放行判决与 artifact 不一致（现代码 flags={res['flags']}）；请重生成 artifact"
        assert bool(res["needs_review"]) == bool(row["needs_review"]), f"{row['name']} needs_review 漂移"


@pytest.mark.skipif(not os.path.isdir(SAMPLES), reason=f"样张目录不在位：{SAMPLES}")
def test_classical_bench_gate():
    """活跑磁盘上的样张：验收的是**没有静默放行**，不是放行率（§C-4：失败的产品答案是手动四角）。"""
    import json
    d = json.load(open(ARTIFACT, encoding="utf-8"))
    gt = {r["name"]: r for r in d["gt"]["records"]}
    silent_errs, accepted = [], []
    for row in _present_rows(d["rows"]):
        name = row["name"]
        acc, res = _live_row(name)
        assert acc == row["accepted"], f"{name} 放行判决变了：{res['flags']}"
        if not acc:
            continue
        accepted.append(name)
        g = gt.get(name)
        if g and g.get("gt") in ("refined", "coarse") and res["quad"] is not None:
            err = float(np.mean([np.hypot(*(np.array(g["corners"][c]) - np.array(res["quad"][i])))
                                 for i, c in enumerate(("tl", "tr", "br", "bl"))]))
            if err > 100.0:
                silent_errs.append((name, round(err, 1)))
    # 放行数下限跟着「磁盘上真有的可溯源样张」走：它不能凭空冒出来，也不许整片退化成 0。
    # 2026-11-06 移出 12 张不可溯源样张后，剩下的 13 张可溯源样张里经典档稳定放行 2 张
    # （dewarpnet_1_1 / pagedewarp_boston_a）；把样张放回 `_samples/untraceable/` 后应更高。
    assert len(accepted) >= 2, f"无模型档放行数退化了：{accepted}"
    assert not silent_errs, f"自动放行里出现静默出错（角点误差 >100px）：{silent_errs}"


@pytest.mark.skipif(not os.path.isdir(SAMPLES), reason=f"样张目录不在位：{SAMPLES}")
def test_geometry_artifact_gate():
    """DocAligner 那 4 例静默出错在无模型档里**不许变成静默放行**（活跑，不读静态 JSON 兜底）。

    与 `test_classical_bench_gate` 的区别：这里只盯这 4 个生死样本，断言更硬
    （「放行就必须角点误差小」，不接受 `err is None → 0` 这种恒真通过）。
    """
    import json
    gt = {r["name"]: r for r in
          json.load(open(ARTIFACT, encoding="utf-8"))["gt"]["records"]}
    # 4 个生死样本里，dewarpnet_13_2/14_2/1_1 可溯源、留在仓库；own_img1 已随 12 张
    # 不可溯源样张移出 —— 只对磁盘上真有的那几个做硬断言，不因为缺文件就放水。
    silent = ("dewarpnet_13_2", "dewarpnet_14_2", "dewarpnet_1_1", "own_img1")
    checked = 0
    for n in silent:
        if not _sample_file(n):
            continue
        checked += 1
        acc, res = _live_row(n)
        if not acc:
            assert bool(res["needs_review"]) is True, f"{n} 既没放行也没判疑，等于静默丢页"
            continue
        g = gt.get(n)
        assert g and g.get("gt") in ("refined", "coarse"), \
            f"{n} 自动放行了，但 artifact 里没有可用 GT，无法证明它没切错"
        err = float(np.mean([np.hypot(*(np.array(g["corners"][c]) - np.array(res["quad"][i])))
                             for i, c in enumerate(("tl", "tr", "br", "bl"))]))
        assert err <= 60.0, f"{n} 被自动放行但角点误差 {err:.0f}px（>60），属静默出错"
    assert checked >= 3, "4 个生死样本里至少要有 3 个在磁盘上可活跑"
    # 干净检出不许被误推人工确认（own_img24 仍在库时校验；它若被移出则跳过）
    if _sample_file("own_img24"):
        acc, res = _live_row("own_img24")
        assert acc and not res["needs_review"], "own_img24 干净检出被误推人工确认"


# ---------- 非文档闸门：人像/风景不许被自动裁成试卷 ----------

def _inset_portrait():
    """桌面 + 米色背景 + 深色身体 + 浅色脸：没有正文行，是「非文档」的稳定底座。"""
    rgb = np.full((800, 600, 3), 90, np.uint8)
    cv2.rectangle(rgb, (40, 40), (560, 760), (205, 180, 160), -1)
    cv2.ellipse(rgb, (300, 460), (160, 280), 0, 0, 360, (55, 38, 35), -1)
    cv2.circle(rgb, (300, 250), 85, (235, 200, 172), -1)
    q = np.array([[40, 40], [560, 40], [560, 760], [40, 760]], np.float32)
    return np.ascontiguousarray(rgb), q


def _inset_text_page():
    rgb = np.full((800, 600, 3), 90, np.uint8)
    cv2.rectangle(rgb, (40, 40), (560, 760), (242, 242, 242), -1)
    for y in range(80, 740, 60):
        cv2.line(rgb, (80, y), (520, y), (22, 22, 22), 3)
    q = np.array([[40, 40], [560, 40], [560, 760], [40, 760]], np.float32)
    return np.ascontiguousarray(rgb), q


def test_document_gate_flags_portrait():
    rgb, q = _inset_portrait()
    chk = G.check_quad(rgb, q)
    assert not chk["flags"], "夹具本身应是几何干净的候选"
    flags = list(chk["flags"])
    reason = G._apply_document_gate(rgb, chk, flags)
    assert "non_document_target" in flags
    assert reason and "不是试卷" in reason
    assert chk["metrics"]["document"]["document_like"] is False
    assert chk["metrics"]["document"]["text_lines"] < G.DOC_MIN_LINES


def test_document_gate_allows_text_page():
    rgb, q = _inset_text_page()
    chk = G.check_quad(rgb, q)
    flags = list(chk["flags"])
    reason = G._apply_document_gate(rgb, chk, flags)
    assert "non_document_target" not in flags
    assert reason is None
    assert chk["metrics"]["document"]["document_like"] is True
    assert chk["metrics"]["document"]["text_lines"] >= G.DOC_MIN_LINES


def test_find_edges_never_auto_passes_portrait(monkeypatch):
    rgb, q = _inset_portrait()
    use_detect(monkeypatch, q, 0.9)
    res = G.find_edges(rgb)
    assert "non_document_target" in res["flags"]
    assert res["needs_review"] is True, "人像候选不许自动放行"
    assert "不是试卷" in (res["reason"] or "")


def test_refine_quad_lines_snaps_perturbed_quad_to_paper_edge():
    rgb, true_q = make_page()
    perturbed = true_q + np.array([[10, 12], [-10, 8], [-8, -10], [12, -8]], np.float32)
    refined = G._refine_quad_lines(rgb, perturbed)
    assert float(np.abs(refined - true_q).max()) < float(np.abs(perturbed - true_q).max())
    assert float(np.abs(refined - true_q).max()) < 4.0


def test_find_edges_picks_clean_candidate_over_flagged_heatmap(monkeypatch):
    """三路竞速择优：热图四角触发硬伤时，不短路返回，自动采纳干净的 mask_quad。"""
    rgb, clean_q = make_page()
    bad_hm_q = np.array([[140, 120], [520, 130], [500, 430], [141, 124]], np.float32)
    monkeypatch.setattr(G.quadmodel, "detect", lambda arr, path=None: {
        "available": True, "reason": None, "detail": None,
        "model": "/tmp/docquadnet256.ort", "applied": True,
        "quad": bad_hm_q, "mask_quad": clean_q, "confidence": 0.99,
    })
    use_detect(monkeypatch, None, 0.0)
    res = G.find_edges(rgb, model="auto")
    assert res["needs_review"] is False
    assert res["flags"] == []
    assert res["quad_source"] == "model"
    assert float(np.abs(np.asarray(res["quad"], np.float32) - clean_q).max()) < 5.0
