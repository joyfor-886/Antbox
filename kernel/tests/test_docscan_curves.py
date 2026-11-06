"""手动曲边（Coons）行为测试：直边不走形、弯边能算、越界在能力层被拒。"""

import numpy as np

from kernel.engine.docscan import curves as C

W, H = 640, 900


def _page() -> np.ndarray:
    img = np.full((H, W, 3), 245, np.uint8)
    for y in range(60, H - 60, 60):
        img[y:y + 6, 40:W - 40] = (30, 30, 30)
    img[40:200, 40:200] = 180
    return img


def _straight(q=None):
    tl, tr, br, bl = (np.array(p, np.float32) for p in
                      (q or [(0, 0), (W - 1, 0), (W - 1, H - 1), (0, H - 1)]))
    return {"top": [tl, (tl + tr) / 2, tr],
            "right": [tr, (tr + br) / 2, br],
            "bottom": [br, (br + bl) / 2, bl],
            "left": [bl, (bl + tl) / 2, tl]}


def test_straight_edges_keep_the_layout():
    img = _page()
    res = C.warp(img, _straight())
    assert res["applied"] is True
    # auto：长边夹在 1000–4000，比例跟随纸本身（不再强制 2480×3508）
    assert 1000 <= max(res["width"], res["height"]) <= 4000
    assert abs(res["width"] / res["height"] - W / H) < 0.02
    assert res["metrics"]["max_bow_px"] == 0.0


def test_bent_top_edge_is_reported_and_mapped():
    img = _page()
    curves = _straight()
    curves["top"][1] = np.array([W / 2, 40], np.float32)     # 上边中间往下弯 40px
    res = C.warp(img, curves)
    assert res["applied"] is True
    assert res["metrics"]["max_bow_px"] > 20
    assert res["image"].shape[:2] == (res["height"], res["width"])


def test_two_point_edge_is_a_straight_segment():
    img = _page()
    curves = _straight()
    curves["top"] = [curves["top"][0], curves["top"][-1]]
    res = C.warp(img, curves)
    assert res["applied"] is True
    assert res["metrics"]["max_bow_px"] == 0.0


def _cubic(q=None):
    """每边 4 点：起点 / C1 / C2 / 终点（与网页 8 手柄方案同一形状）。"""
    tl, tr, br, bl = (np.array(p, np.float32) for p in
                      (q or [(0, 0), (W - 1, 0), (W - 1, H - 1), (0, H - 1)]))

    def line(a, b):
        return [a, a + (b - a) / 3.0, a + (b - a) * 2.0 / 3.0, b]

    return {"top": line(tl, tr), "right": line(tr, br),
            "bottom": line(br, bl), "left": line(bl, tl)}


def test_four_point_edge_is_a_straight_line_when_controls_split_the_chord():
    img = _page()
    res = C.warp(img, _cubic())
    assert res["applied"] is True
    assert res["metrics"]["max_bow_px"] == 0.0


def test_four_point_edge_can_bend_with_two_handles():
    """8 手柄方案：两个控制点一起往下拉，上边成一条平滑弧线并如实上报拱高。"""
    img = _page()
    curves = _cubic()
    dy = 60.0
    curves["top"][1] = np.array([W / 3, dy], np.float32)
    curves["top"][2] = np.array([W * 2 / 3, dy], np.float32)
    res = C.warp(img, curves)
    assert res["applied"] is True
    assert res["metrics"]["max_bow_px"] > 20
    assert res["image"].shape[:2] == (res["height"], res["width"])


def test_cubic_resample_hits_the_expected_midpoint():
    p = _cubic()["top"]
    pts = C._resample(np.asarray(p, np.float32), 101)
    expected = (np.asarray(p[0], np.float32) + 3 * np.asarray(p[1], np.float32)
                + 3 * np.asarray(p[2], np.float32) + np.asarray(p[3], np.float32)) / 8.0
    assert np.allclose(pts[50], expected, atol=0.5)


def test_output_size_follows_the_paper_and_can_still_be_a4():
    # auto 默认：长边抬到 1000（源图只有 640×900），比例仍是纸的真实比例
    w, h = C.out_size(_straight())
    assert max(w, h) == 1000 and h > w
    assert abs(w / h - (W - 1) / (H - 1)) < 0.02
    # 旧行为保留为显式档
    assert C.out_size(_straight(), paper="a4") == (2480, 3508)
    q = [(0, 0), (900, 0), (900, 600), (0, 600)]
    assert C.out_size(_straight(q), paper="a4") == (3508, 2480)
    lw, lh = C.out_size(_straight(q))
    assert lw > lh and max(lw, lh) == 1000


def test_long_side_is_clamped_to_a_sane_range():
    # 3200×2400 的纸：长边已在区间内，原样保留；6000 的大图夹到 4000
    big = _straight([(0, 0), (3200, 0), (3200, 2400), (0, 2400)])
    w, h = C.out_size(big)
    assert max(w, h) == 3200
    huge = _straight([(0, 0), (6000, 0), (6000, 4000), (0, 4000)])
    w, h = C.out_size(huge)
    assert max(w, h) == 4000