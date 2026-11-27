"""曲边吸附：把「差一点」的用户曲线拉回真纸边，认不出时如实说认不出。

这一层解决的是实测里最难堪的现象：`edgefit` 已经给了三次贝塞尔，但成品左右各带一条
木桌 —— 曲线整体落在纸边外侧 5~15px。这里以**用户当前曲线**为基线做法线方向的
动态规划吸附，角点不动，只修中段。
"""

import numpy as np
import cv2

from kernel.engine.imagefix import edgesnap as S, edgefit as E

W, H = 640, 900
LEFT, RIGHT, TOP0, BOTTOM = 44, W - 40, 52, H - 48


def _page(curve: float = 16.0, jag: float = 0.0) -> tuple[np.ndarray, np.ndarray]:
    """木桌 + 白纸；上边带弧，可选锯齿（模拟卷边/扫描噪点）。"""
    img = np.zeros((H, W, 3), np.uint8)
    img[:] = (121, 92, 63)
    rng = np.random.default_rng(7)
    img = np.clip(img.astype(np.float32) + rng.normal(0, 5, img.shape), 0, 255).astype(np.uint8)

    xs = np.arange(LEFT, RIGHT + 1, dtype=np.float32)
    bow = curve * 4.0 * (xs - LEFT) * (RIGHT - xs) / float((RIGHT - LEFT) ** 2)
    if jag > 0:
        bow = bow + rng.uniform(-jag, jag, bow.shape)
    top = TOP0 + bow
    pts = np.stack([np.r_[xs, xs[::-1]], np.r_[top, np.full_like(xs, BOTTOM)[::-1]]], 1)
    cv2.fillPoly(img, [pts.astype(np.int32)], (246, 246, 246))
    for k in range(9):                       # 正文横线：别把字行当纸边
        y = int(TOP0 + 80 + k * 80)
        cv2.line(img, (LEFT + 34, y), (RIGHT - 34, y), (30, 30, 30), 3)
    quad = np.array([[LEFT, TOP0], [RIGHT, TOP0], [RIGHT, BOTTOM], [LEFT, BOTTOM]], np.float32)
    return img, quad


def _chord(a, b):
    a = np.asarray(a, np.float32)
    b = np.asarray(b, np.float32)
    return [[*a], [*(a + (b - a) / 3.0)], [*(a + (b - a) * 2.0 / 3.0)], [*b]]


def _straight_curves(quad) -> dict:
    tl, tr, br, bl = quad
    return {"top": _chord(tl, tr), "right": _chord(tr, br),
            "bottom": _chord(br, bl), "left": _chord(bl, tl)}


def _mid(points) -> np.ndarray:
    p = np.asarray(points, np.float32)
    return (p[0] + 3.0 * p[1] + 3.0 * p[2] + p[3]) / 8.0


def test_snap_pulls_straight_curve_onto_the_bowed_edge():
    img, quad = _page()
    res = S.snap_curves(img, _straight_curves(quad), quad=quad)
    assert res["applied"] is True
    assert res["snapped_edges"] >= 3, res["edges"]

    # 上边是弧（中点比两端低 16px）：吸附后中点要对得上，误差 < 3px
    assert abs(float(_mid(res["curves"]["top"])[1]) - (TOP0 + 16.0)) < 3.0
    assert abs(float(_mid(res["curves"]["right"])[0]) - RIGHT) < 3.0
    assert abs(float(_mid(res["curves"]["left"])[0]) - LEFT) < 3.0
    # 角点是用户确认的，吸附不许把它们拖走
    for key in S.EDGES:
        a = np.asarray(res["curves"][key][0], np.float32)
        b = np.asarray(res["curves"][key][-1], np.float32)
        assert np.allclose(a, np.asarray(quad)[{"top": 0, "right": 1, "bottom": 2, "left": 3}[key]], atol=0.5)
    assert res["elapsed_ms"] < 2000


def test_snap_drops_jagged_edge_points_instead_of_gluing_them():
    img, quad = _page(jag=3.0)
    res = S.snap_curves(img, _straight_curves(quad), quad=quad)
    top = res["edges"]["top"]
    assert top["applied"] is True
    assert top["residual_px"] < 3.0
    assert abs(float(_mid(res["curves"]["top"])[1]) - (TOP0 + 16.0)) < 4.0


def test_snap_is_honest_when_the_page_is_flat_and_featureless():
    img = np.full((H, W, 3), 140, np.uint8)
    quad = np.array([[LEFT, TOP0], [RIGHT, TOP0], [RIGHT, BOTTOM], [LEFT, BOTTOM]], np.float32)
    curves = _straight_curves(quad)
    res = S.snap_curves(img, curves, quad=quad)
    assert res["applied"] is False
    assert res["snapped_edges"] == 0
    for key in S.EDGES:
        assert res["edges"][key]["applied"] is False
        assert res["edges"][key]["reason"] in (E.REASON_LOW_CONTRAST, E.REASON_LOW_COVERAGE,
                                               E.REASON_OUT_OF_FRAME)
        # 失败就原样保留用户曲线，别偷偷改（只允许回写时的小数位舍入）
        assert np.allclose(np.asarray(res["curves"][key], np.float32),
                           np.asarray(curves[key], np.float32), atol=0.05)


def test_snap_finds_the_real_edge_when_the_quad_is_pinned_to_the_frame():
    """实测场景：detect_quad 把右边贴到照片边界，真纸边其实在里面 60px。"""
    img, _ = _page()
    frame = np.array([[LEFT, TOP0], [W - 1, TOP0], [W - 1, BOTTOM], [LEFT, BOTTOM]], np.float32)
    curves = _straight_curves(frame)
    res = S.snap_curves(img, curves, quad=frame)
    assert res["edges"]["right"]["applied"] is True, res["edges"]["right"]
    assert abs(float(_mid(res["curves"]["right"])[0]) - (RIGHT)) < 4.0
    # 贴画幅的「角点」本来就不是纸角：吸附后它要跟着真纸边一起收进来
    assert float(np.asarray(res["curves"]["right"][0], np.float32)[0]) < W - 20
    assert res["quad_changed"] is True


def test_snap_preserves_a_v_fold_when_the_edge_has_extra_nodes():
    """上边是 V 形折角（中间折了一道）：用户加的折点不能被拟合成弧。"""
    img = np.zeros((H, W, 3), np.uint8)
    img[:] = (121, 92, 63)
    rng = np.random.default_rng(11)
    img = np.clip(img.astype(np.float32) + rng.normal(0, 5, img.shape), 0, 255).astype(np.uint8)
    xs = np.arange(LEFT, RIGHT + 1, dtype=np.float32)
    mid_x = (LEFT + RIGHT) / 2.0
    fold = 42.0
    # V 形：纸边在中点向下折进 42px（两侧端点仍是 TOP0），折底在 (mid_x, TOP0+fold)
    v = fold * (1.0 - np.abs(xs - mid_x) / (mid_x - LEFT))
    top = TOP0 + v
    pts = np.stack([np.r_[xs, xs[::-1]], np.r_[top, np.full_like(xs, BOTTOM)[::-1]]], 1)
    cv2.fillPoly(img, [pts.astype(np.int32)], (246, 246, 246))
    quad = np.array([[LEFT, TOP0], [RIGHT, TOP0], [RIGHT, BOTTOM], [LEFT, BOTTOM]], np.float32)

    curves = _straight_curves(quad)
    # 5 点折线：两端角点 + 三个内部节点，V 底在正中间（整体放在真纸边外侧 8px）
    curves["top"] = [
        [LEFT, TOP0 - 8.0],
        [LEFT + (mid_x - LEFT) / 2.0, TOP0 + fold / 2.0 - 8.0],
        [mid_x, TOP0 + fold - 8.0],
        [RIGHT - (RIGHT - mid_x) / 2.0, TOP0 + fold / 2.0 - 8.0],
        [RIGHT, TOP0 - 8.0],
    ]
    res = S.snap_curves(img, curves, quad=quad)
    top = res["edges"]["top"]
    assert top["applied"] is True, top
    assert top["n_nodes"] == 5
    out = np.asarray(res["curves"]["top"], np.float32)
    assert out.shape[0] == 5                       # 折点数原样保留，没有被简化成 4 点
    assert abs(float(out[2][1]) - (TOP0 + fold)) < 3.0    # V 底吸附到真折角
    assert abs(float(out[0][0]) - LEFT) < 1.0 and abs(float(out[-1][0]) - RIGHT) < 1.0
