"""曲边自动识别：能贴着真实纸边给出 8 个手柄初值，也敢在认不出时说认不出。"""

import numpy as np
import cv2

from kernel.engine.imagefix import edgefit as E

W, H = 640, 900
INSET = 13   # 预期四角（约 2% 内缩）


def _curved_page() -> tuple[np.ndarray, np.ndarray]:
    """灰桌 + 白纸：四条边都缩在预期框里，上边带一点弧。"""
    img = np.full((H, W, 3), 90, np.uint8)
    left, right, top0, bottom = 28, W - 25, 40, H - 26
    xs = np.arange(left, right + 1, dtype=np.float32)
    curve = 20.0 * 4.0 * (xs - left) * (right - xs) / float((right - left) ** 2)
    top = top0 + curve
    pts = np.stack([np.r_[xs, xs[::-1]], np.r_[top, np.full_like(xs, bottom)[::-1]]], 1)
    cv2.fillPoly(img, [pts.astype(np.int32)], (245, 245, 245))
    for k in range(10):                       # 正文：强水平线，用来考验「别把字行当纸边」
        y = int(top0 + 70 + k * 66)
        cv2.line(img, (left + 30, y), (right - 30, y), (30, 30, 30), 3)
    quad = np.array([[INSET, INSET], [W - 1 - INSET, INSET],
                     [W - 1 - INSET, H - 1 - INSET], [INSET, H - 1 - INSET]], np.float32)
    return img, quad


def _blank_page() -> tuple[np.ndarray, np.ndarray]:
    img, quad = _curved_page()
    return np.full_like(img, 120), quad


def test_detect_finds_the_curved_edges_and_returns_eight_handles():
    img, quad = _curved_page()
    res = E.detect(img, quad)
    assert isinstance(res["detected_edges"], int)
    assert res["detected_edges"] >= 3, res["edges"]
    for key in E.EDGES:
        pts = res["curves"][key]
        assert len(pts) == 4                     # 起点 / C1 / C2 / 终点
        assert all(np.isfinite(pts).ravel())
    assert res["edges"]["top"]["bow_px"] > 5      # 上边的弧要被认出来
    assert res["curves"]["top"][0][1] == INSET   # 端点仍是角点，不被拟合拖走


def test_detect_is_honest_when_there_is_no_edge():
    img, quad = _blank_page()
    res = E.detect(img, quad)
    assert res["usable"] is False
    assert res["detected_edges"] == 0
    assert res["reason"] in (E.REASON_LOW_CONTRAST, E.REASON_LOW_COVERAGE,
                             E.REASON_OUT_OF_FRAME)
    # 认不出就回直边种子：C1/C2 落在弦的 1/3、2/3，不是一条编出来的弧
    a = np.asarray(res["curves"]["top"][0], np.float32)
    b = np.asarray(res["curves"]["top"][3], np.float32)
    c1 = np.asarray(res["curves"]["top"][1], np.float32)
    c2 = np.asarray(res["curves"]["top"][2], np.float32)
    assert np.allclose(c1, a + (b - a) / 3.0, atol=0.5)
    assert np.allclose(c2, a + (b - a) * 2.0 / 3.0, atol=0.5)


def test_detect_defaults_to_an_inset_quad_when_none_is_given():
    img, _ = _curved_page()
    res = E.detect(img, None)
    assert res["quad"][0] == [round(W * 0.02, 2), round(H * 0.02, 2)]


def test_edges_pinned_to_the_frame_are_rejected():
    """小票右边贴着照片边界：宁可标 EDGE_AT_FRAME 回直边，也不拿画幅边当纸边。"""
    img, quad = _curved_page()
    quad[1][0] = W - 1                     # 右上角压在画幅右边
    quad[2][0] = W - 1                     # 右下角同理
    res = E.detect(img, quad)
    for key in ("right", "top", "bottom"):  # 与假角点相连的三条边都不能信
        assert res["edges"][key]["usable"] is False, res["edges"][key]
        assert res["edges"][key]["reason"] == E.REASON_EDGE_AT_FRAME
    assert res["detected_edges"] < 4
    # 仍然回直边种子（C1/C2 在弦的 1/3、2/3），不是一条编出来的弧
    pts = res["curves"]["right"]
    a, b = np.asarray(pts[0], np.float32), np.asarray(pts[3], np.float32)
    assert np.allclose(np.asarray(pts[1], np.float32), a + (b - a) / 3.0, atol=0.5)
