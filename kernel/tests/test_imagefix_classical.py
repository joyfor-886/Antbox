"""`kernel/engine/imagefix/classical.py` 的测试：无模型找边在**合成样张**上的判决。

为什么这一层要单独测：DocAligner 出局后（§6 C-4，2026-10-17 裁定「不使用、不询问、
不下载替代模型」），找边没有任何权重可钉，判决完全来自「三路候选 + 像素证据打分」，
所以必须有一组逐位确定的合成页来钉住四件事：

1. 白纸 / 暗桌 / 有对比 → 必须自动放行，且角点误差在几像素内；
2. 转到 25°/40° 的页 → 仍然是同一张纸，不许退化成轴对齐包围盒；
3. 纸铺满画面 → 框**可以**就是画框（扫描件本来就是这样），但它没有「页边」这条证据，
   必须被 `quad_is_frame` + `low_confidence` 拦成人工确认，**不许静默放行**；
4. 纸和桌面同色 → 判不出来就老实说判不出来（`needs_review` 照旧要亮）。

`needs_review` 是 C-1 打印门禁的唯一输入，所以第 3、4 条比第 1 条重要。
"""

import numpy as np
import pytest

cv2 = pytest.importorskip("cv2")

from kernel.engine.imagefix import classical as K   # noqa: E402
from kernel.engine.imagefix import geometry as G    # noqa: E402
from kernel.tests.test_imagefix_geometry import make_page   # noqa: E402

CORNERS = ("tl", "tr", "br", "bl")


def flat_page(w=900, h=700, *, paper=240, desk=90, tilt=0.0, margin=60):
    """轴对齐（或整体旋转 `tilt` 度）的一页纸；margin<0 表示页超出画框。"""
    rgb = np.full((h, w, 3), desk, np.uint8)
    box = np.array([[margin, margin], [w - 1 - margin, margin],
                    [w - 1 - margin, h - 1 - margin], [margin, h - 1 - margin]], np.float32)
    if tilt:
        a = np.radians(tilt)
        R = np.array([[np.cos(a), -np.sin(a)], [np.sin(a), np.cos(a)]], np.float32)
        c = box.mean(0)
        box = (box - c) @ R.T + c
    cv2.fillPoly(rgb, [np.int32(box)], (paper, paper, paper))
    return np.ascontiguousarray(rgb), G.order_points(box)


def err_px(quad, truth):
    """与 bench 同一个口径：4 个规范角到真值的欧氏距离取均值（原图像素）。"""
    return float(np.mean(np.hypot(*(np.asarray(quad, np.float32)
                                    - np.asarray(truth, np.float32)).T)))


# ================= 1. 该放行的必须放行、而且准 =================


def test_white_page_on_dark_desk_is_accepted_and_accurate():
    rgb, q = make_page()                      # 灰桌 + 歪 6° 的带正文白纸
    res = G.find_edges(rgb)
    assert res["quad"] is not None
    assert res["flags"] == [], res["flags"]
    assert res["needs_review"] is False and res["reason"] is None
    assert res["confidence"] >= G.CONF_THRESHOLD, res["confidence"]
    assert err_px(res["quad"], q) < 12.0, err_px(res["quad"], q)


@pytest.mark.parametrize("tilt", [25.0, 40.0])
def test_rotated_page_is_not_replaced_by_its_axis_aligned_box(tilt):
    """歪得越狠越容易退化成轴对齐包围盒 —— 那条框面积会比纸大一大截，必须看出区别。"""
    rgb, q = flat_page(tilt=tilt, margin=80)
    res = G.find_edges(rgb)
    # 这张合成图旋转后四角本来就落在画外，现在会被判成「纸张超出照片范围」。
    # 本测试只关心四角没有退化成轴对齐包围盒，允许出现这一条提示性 flag。
    assert set(res["flags"]) <= {"page_out_of_frame"}, res["flags"]
    if res["flags"]:
        assert res["needs_review"] is True
        assert "超出照片范围" in (res["reason"] or "")
    assert err_px(res["quad"], q) < 15.0, err_px(res["quad"], q)
    box = np.array([[0, 0], [rgb.shape[1] - 1, 0], [rgb.shape[1] - 1, rgb.shape[0] - 1],
                    [0, rgb.shape[0] - 1]], np.float32)
    assert cv2.contourArea(np.asarray(res["quad"], np.float32)) < cv2.contourArea(box) * 0.85


def test_confidence_tracks_real_contrast_not_shape():
    """同形状、不同纸/桌对比度：`confidence` 必须随**像素证据**走，不是随形状走。

    这条就是「confidence 现在到底是什么意思」的可执行答案：
    纸和桌面同色（200 vs 190）时它得掉下来，而不是照样给个 0.9。
    """
    hi, q = flat_page(paper=245, desk=60, tilt=7.0, margin=70)
    lo, _ = flat_page(paper=200, desk=190, tilt=7.0, margin=70)
    c_hi = G.find_edges(hi)["confidence"]
    c_lo = G.find_edges(lo)["confidence"]
    assert c_hi >= G.CONF_THRESHOLD, c_hi
    assert c_lo < G.CONF_THRESHOLD, c_lo
    assert c_hi - c_lo > 0.25, (c_hi, c_lo)


def test_uniform_and_noise_frames_never_auto_pass():
    """纯色 / 纯噪声：没有任何页边证据，**一张都不许自动放行**（静默失败就是这条）。"""
    for rgb in (np.full((500, 400, 3), 128, np.uint8),
                np.random.default_rng(3).integers(0, 255, (500, 400, 3), dtype=np.uint8)):
        res = G.find_edges(rgb)
        assert res["needs_review"] is True
        assert res["confidence"] < G.CONF_THRESHOLD
        assert res["flags"], "needs_review 却没有任何 flag —— C-1 门禁拿不到成因"


# ================= 2. 「把整帧当成纸」这条护栏 =================


def test_page_filling_the_frame_is_flagged_not_silently_passed():
    """扫描件里纸真的铺满画面：框可以是对的，但它没有页边证据，必须转人工确认。

    上次纯轮廓方案在真实样张上是 0 命中（`kernel/tests/artifacts/classical_bench.json`），
    20 张「returned_the_frame_itself」）—— 区别在于那次是**方案只会给画框**，
    这次是**明知有页边时也不许拿画框蒙**：见 `classical.detect_quad` 的 `is_frame` 夹值。
    """
    rgb, q = flat_page(margin=2)
    res = G.find_edges(rgb)
    assert "quad_is_frame" in res["flags"], res["flags"]
    assert res["needs_review"] is True
    assert res["confidence"] <= 0.35, "整帧框被夹过 confidence 这条逻辑没生效"
    assert err_px(res["quad"], q) < 8.0, "夹置信度归夹，框本身该是对的"
    assert "(frame)" in res["metrics"]["method"], res["metrics"]["method"]


def test_corners_on_border_count_is_reported_for_frame_quad():
    """贴边角点数是 `check_quad` 的判据之一，这里钉它确实数到 ≥3（不是靠巧合）。"""
    rgb, _ = flat_page(margin=1)
    W, H = rgb.shape[1], rgb.shape[0]
    frame = np.array([[0, 0], [W - 1, 0], [W - 1, H - 1], [0, H - 1]], np.float32)
    assert G.check_quad(rgb, frame)["metrics"]["corners_on_frame"] >= 3


def test_detector_does_not_invent_a_frame_when_a_real_page_is_present():
    """画面里既有铺满的白底又有一张真页边时，不许退回画框：走带正文那张样张确认。"""
    rgb, q = make_page()
    det = K.detect_quad(rgb)
    assert "(frame)" not in det["method"]
    assert err_px(det["quad"], q) < 12.0


# ================= 3. 检测器自身的契约 =================


@pytest.mark.parametrize("rgb", [
    make_page()[0],
    flat_page(tilt=17.0, margin=90)[0],
    flat_page(margin=-40)[0],                        # 页超出画框：四角在框外
    np.full((320, 240, 3), 200, np.uint8),
])
def test_detect_quad_shape_and_finites(rgb):
    det = K.detect_quad(rgb)
    assert set(det) >= {"quad", "confidence", "method", "evidence"}
    assert 0.0 <= det["confidence"] <= 1.0
    if det["quad"] is not None:
        q = np.asarray(det["quad"], np.float32)
        assert q.shape == (4, 2) and np.isfinite(q).all()
        assert cv2.contourArea(q) > 1.0
        # 顺序口径：TL 的 x+y 最小、BR 最大（与 geometry.order_points 一致）
        s = q.sum(1)
        assert s[0] == s.min() and s[2] == s.max()


def test_small_images_are_not_upsampled_and_do_not_crash():
    """工作尺度是「缩到长边 760」，小图**不许放大**（插值假边会冒充页边）。"""
    rgb, q = flat_page(w=300, h=220, margin=24)
    small, scale = K._to_work(rgb, K.WORK_LONG_SIDE)
    assert scale == 1.0 and small.shape == rgb.shape
    det = K.detect_quad(rgb)
    assert det["quad"] is not None and err_px(det["quad"], q) < 6.0


def _refine_on(rgb, rough):
    small, _ = K._to_work(rgb, K.WORK_LONG_SIDE)
    g = K._gray(small)
    e = cv2.Canny(cv2.GaussianBlur(g, (3, 3), 0), K.CANNY_LOW, K.CANNY_HIGH)
    ey, ex = np.nonzero(cv2.dilate(e, np.ones((3, 3), np.uint8)))
    return K._refine_quad(rough, np.stack([ex, ey], 1), float(np.hypot(*g.shape[::-1])))


def test_line_fit_refinement_bails_out_instead_of_running_away():
    """拟合被正文/表格线带偏时**宁可退回原框**：角点位移超过长边 12% 就是换了张纸。

    这条钉的是精化步骤的安全边界，不是它的精度收益 —— 实测它在真实样张上换来 2 张
    自动放行（own_img18 / own_img26 的折点式四边形过了形状自检），代价是角点误差
    中位 +0.9px；收益与代价都在 `artifacts/classical_bench.json` 里，别把它说成纯赚。
    """
    rgb, q = make_page()                       # 带正文的页：最容易把拟合带偏
    wild = np.clip(q + np.array([[200, -120], [-160, 90], [240, 150], [-180, -140]],
                               np.float32), 0, [rgb.shape[1] - 1, rgb.shape[0] - 1])
    fixed = _refine_on(rgb, wild)
    diag = float(np.hypot(*rgb.shape[:2][::-1]))
    assert float(np.max(np.hypot(*(fixed - wild).T))) <= K.REFINE_MAX_SHIFT * diag + 1.0
    assert fixed.shape == (4, 2) and np.isfinite(fixed).all()
    assert cv2.contourArea(fixed.astype(np.float32)) > 1.0
    # 没有边缘像素可拟合时不许瞎猜
    assert K._refine_quad(wild, np.zeros((0, 2), np.int32), diag) is wild


def test_iou_and_order_helpers():
    q = np.array([[10, 10], [90, 20], [85, 95], [5, 80]], np.float32)
    assert K._iou_quad(q, q) == pytest.approx(1.0, abs=1e-6)
    assert K._iou_quad(q, q * 0.5) < 0.6
    o = K._order4(q[[2, 0, 3, 1]])
    assert np.allclose(o, G.order_points(q), atol=1e-4)


def test_find_edges_reports_evidence_for_the_ui():
    """界面要能显示「为什么信/为什么不信」：evidence 三个量必须在响应里。"""
    rgb, _ = make_page()
    res = G.find_edges(rgb)
    ev = res["metrics"]["evidence"]
    assert set(ev) >= {"support", "contrast", "stability", "per_side"}
    assert len(ev["per_side"]["support_per_side"]) == 4
    assert 0.0 <= ev["stability"] <= 1.0


def test_runs_fast_on_cpu():
    """无模型档的存在理由之一是快：合成页 900×700 上单张必须远低于 DocAligner 的 0.28s。"""
    import time
    rgb, _ = make_page(w=1400, h=1000)
    ts = []
    for _ in range(3):
        t0 = time.perf_counter()
        G.find_edges(rgb)
        ts.append(time.perf_counter() - t0)
    assert float(np.median(ts)) < 0.25, float(np.median(ts))
