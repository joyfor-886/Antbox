"""M2 手写擦除：dilate_brush / protect / fill 的合成页单测。

fixture 是缩小版 control_fx 语义：一条 4px 印刷下划线 + 一条斜跨它的手写笔画 +
一团远离线、必须被擦掉的手写。判据与 probe 台架同口径（沿线带 any()、断口 ≥4px）。
"""
import numpy as np
import cv2
import pytest

from kernel.engine.docscan import erase as E

H, W = 240, 640
PAPER = (240, 242, 246)          # BGR 纸色
LINE = (25, 25, 25)              # 印刷墨
PEN = (200, 90, 60)              # 蓝黑笔（BGR：盖在纸上=变暗变色）
Y_LINE, LX0, LX1 = 130, 60, 580
XS0, YS0, XS1, YS1 = 20, 180, 120, 85   # 压线笔画：过线点在 x≈73，线头 (60) 埋进刷子——台架最大断口的几何


def make_page():
    """印刷底 + 手写油墨遮挡合成。返回 (rgb, 手写GT掩码, 店员笔刷掩码)。"""
    printed = np.full((H, W, 3), PAPER, np.uint8)
    cv2.line(printed, (LX0, Y_LINE), (LX1, Y_LINE), LINE, 4)
    gt = np.zeros((H, W), np.uint8)
    cv2.line(gt, (XS0, YS0), (XS1, YS1), 255, 6)
    cv2.line(gt, (430, 40), (500, 25), 255, 6)
    cv2.circle(gt, (470, 55), 8, 255, 5)
    inp = printed.copy()
    pen = np.zeros_like(printed)
    pen[gt > 0] = PEN
    cov = cv2.GaussianBlur((gt > 0).astype(np.float32), (0, 0), 1.0)
    a = np.clip(cov[..., None] * 0.9, 0, 1)
    inp = np.clip(printed * (1 - a) + pen * a, 0, 255).astype(np.uint8)
    # 店员照着笔迹刷、带手抖余量（宽度 16px）
    brush = np.zeros((H, W), np.uint8)
    cv2.line(brush, (XS0, YS0), (XS1, YS1), 255, 16)
    cv2.line(brush, (425, 42), (505, 22), 255, 16)
    cv2.circle(brush, (470, 55), 14, 255, -1)
    return inp, printed, gt, brush


def line_gaps(img):
    """与 structure_damage_report 同口径：沿线带逐列 any(灰度<160)，缺口 ≥4px 记断口。"""
    g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    band = (g[Y_LINE - 12:Y_LINE + 13] < 160).any(axis=0)
    broken = ~band
    gaps, cur = [], 0
    for x in range(LX0, LX1 + 1):
        if broken[x]:
            cur += 1
        elif cur:
            if cur >= 4:
                gaps.append(cur)
            cur = 0
    if cur >= 4:
        gaps.append(cur)
    return gaps


def test_dilate_brush_applies_named_7px_constant():
    m = np.zeros((50, 50), np.uint8)
    m[25, 25] = 255
    out = E.dilate_brush(m)
    assert E.BRUSH_DILATE_PX == 7
    assert out[25, 22] > 0 and out[25, 28] > 0          # 半径 3 内
    assert out[25, 21] == 0 and out[25, 29] == 0        # 半径 4 外：确实用了 px=7 方核
    assert out[25, 25] > 0
    # 只膨胀不收窄：原掩码像素全保留
    assert (out[m > 0] > 0).all()


def test_brush_dilation_is_required_for_fill_to_work():
    """结论 1 的可执行版本：紧掩码（px=1）残留远高于 7px 膨胀档。"""
    inp, printed, gt, brush = make_page()
    tight = cv2.erode(gt, np.ones((3, 3), np.uint8))     # 贴芯掩码：墨晕全在框外
    tight = E.fill(inp, tight)["rgb"]
    fat = E.fill(inp, E.dilate_brush(brush))["rgb"]

    def resid(out):
        d = np.abs(out.astype(int) - printed.astype(int)).max(2) > 40
        return float(d[gt > 0].mean())

    assert resid(tight) > 0.5, "台架语义变了：紧掩码本该让填补失效"
    assert resid(fat) < resid(tight)


def test_underline_crossed_by_brush_keeps_its_line():
    inp, printed, gt, brush = make_page()
    mask = E.dilate_brush(brush)
    prot = E.protect(inp, mask)
    assert prot["removed_px"] > 0 and prot["n_rules"] >= 1
    out = E.fill(inp, prot["mask"])["rgb"]
    assert line_gaps(out) == [], f"保护后仍断线: {line_gaps(out)}"
    # 对照：不保护时这条线确实会断（证明 fixture 有判别力，而不是根本没压线）
    out_bare = E.fill(inp, mask)["rgb"]
    assert len(line_gaps(out_bare)) >= 1


def test_handwriting_inside_brush_still_removed():
    inp, printed, gt, brush = make_page()
    res = E.erase(inp, brush)                       # 默认档：膨胀 + NS，无保护
    out = res["rgb"]
    d = np.abs(out.astype(int) - printed.astype(int)).max(2)
    far = (gt > 0) & (np.arange(H)[:, None] < Y_LINE - 20)   # 远离下划线的手写团
    assert (d[far] <= 40).mean() > 0.97, "笔刷内的手写没被擦净"
    # 保护档下，离线 ≥12px 的手写同样必须擦净（保护不许把整团笔迹放过去）
    mask = E.dilate_brush(brush)
    prot = E.protect(inp, mask)
    out_p = E.fill(inp, prot["mask"])["rgb"]
    dp = np.abs(out_p.astype(int) - printed.astype(int)).max(2)
    far2 = far & (cv2.dilate(prot["protected"], np.ones((25, 25), np.uint8)) == 0)
    assert (dp[far2] <= 40).mean() > 0.95


def test_protection_never_widens_mask_and_only_drops_pixels():
    rng = np.random.default_rng(0)
    inp, printed, gt, brush = make_page()
    inp = np.clip(inp.astype(int) + rng.integers(-6, 7, inp.shape), 0,
                  255).astype(np.uint8)             # 纸面噪声，别给阈值留软柿子
    mask = E.dilate_brush(brush)
    prot = E.protect(inp, mask)
    m_in, m_out = mask > 0, prot["mask"] > 0
    assert not (m_out & ~m_in).any(), "protect 加宽了掩码"
    assert (prot["protected"] > 0) [m_out].sum() == 0
    assert int((m_in & ~m_out).sum()) == prot["removed_px"]


def test_fill_touches_nothing_outside_mask():
    inp, printed, gt, brush = make_page()
    mask = E.dilate_brush(brush)
    out = E.fill(inp, mask)["rgb"]
    assert np.array_equal(out[mask == 0], inp[mask == 0])
    assert out.shape == inp.shape and out.dtype == np.uint8
    r = E.fill(inp, np.zeros_like(mask))            # 空掩码直通
    assert np.array_equal(r["rgb"], inp) and r["n_regions"] == 0


def test_erase_reports_protection_for_ui():
    inp, printed, gt, brush = make_page()
    off = E.erase(inp, brush)
    assert off["protection"]["n_rules"] == 0        # 默认关（见 erase() 里的实测理由）
    assert np.array_equal(off["applied_mask"], E.dilate_brush(brush))
    on = E.erase(inp, brush, protect_enabled=True)
    assert on["protection"]["n_rules"] >= 1
    assert isinstance(on["protection"]["components"], list)
    assert on["protection"]["components"][0]["rule"] in E._PROTECTS
    assert on["fill"]["method"] == "inpaint_ns" and on["fill"]["radius"] == E.FILL_RADIUS
