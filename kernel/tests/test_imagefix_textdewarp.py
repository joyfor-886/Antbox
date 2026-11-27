"""文本行拉直（无模型档）的行为测试。

不依赖权重、不依赖 torch：用合成「文字行」逐位确定地验证
「行弯 → 拉直」「无字 → 拒绝」「本来就直 → 不动」三条。
"""

import cv2
import numpy as np

from kernel.engine.imagefix import textdewarp as TD

W, H = 620, 880
ROWS = [80 + k * 88 for k in range(8)]


def _bent_page(amp: float = 14.0) -> np.ndarray:
    img = np.full((H, W, 3), 245, np.uint8)
    yy, xx = np.mgrid[0:H, 0:W]
    off = amp * np.sin(np.pi * xx / (W - 1))
    for base in ROWS:
        band = ((np.abs(yy - (base + off)) < 3)
                & (xx > 60) & (xx < W - 60) & ((xx % 26) < 17))
        img[band] = (30, 30, 30)
    return img


def _flat_page() -> np.ndarray:
    img = np.full((H, W, 3), 245, np.uint8)
    for base in ROWS:
        img[base - 2:base + 2, 70:W - 70] = (30, 30, 30)
    return img


def test_bent_rows_are_straightened():
    img = _bent_page()
    res = TD.dewarp(img)
    assert res["applied"] is True
    assert res["metrics"]["line_count"] >= TD.MIN_LINES
    assert res["metrics"]["residual_after_px"] < res["metrics"]["residual_before_px"] * 0.5
    assert res["metrics"]["residual_gain"] >= TD.MIN_RESIDUAL_GAIN
    assert res["image"].shape == img.shape


def test_blank_page_is_refused_with_a_reason():
    blank = np.full((H, W, 3), 245, np.uint8)
    res = TD.dewarp(blank)
    assert res["applied"] is False
    assert "没有文字" in res["reason"] or "墨迹" in res["reason"]
    assert np.array_equal(res["image"], blank)


def test_flat_page_is_left_alone():
    img = _flat_page()
    res = TD.dewarp(img)
    assert res["applied"] is False
    assert "平直" in res["reason"]
    assert np.array_equal(res["image"], img)


def test_displacement_field_matches_the_drawn_bend_sign():
    """场为正 = 该列内容偏低、需要从下方取样；与合成图的正弦方向一致。"""
    est = TD.estimate(_bent_page())
    assert est["field"] is not None
    mid = est["field"][len(est["field"]) // 2]
    assert mid > 1.0                      # 中点下垂，位移场为正


def test_png_like_noise_does_not_get_mistaken_for_text():
    rng = np.random.default_rng(7)
    noise = np.clip(rng.normal(220, 12, (H, W, 3)), 0, 255).astype(np.uint8)
    # 少量散点不是「行」，必须被拒绝而不是乱拉
    noise[::97, ::89] = 40
    res = TD.dewarp(noise)
    assert res["applied"] is False
    assert "行" in res["reason"]


# ---------- 列坐标归位回归（缩进 / 短行）----------

def _bent_page_with_starts(starts, amp: float = 14.0) -> np.ndarray:
    """每条文本行按同一个正弦弯曲，但起始列各不相同（缩进 / 短行）。"""
    img = np.full((H, W, 3), 245, np.uint8)
    yy, xx = np.mgrid[0:H, 0:W]
    off = amp * np.sin(np.pi * xx / (W - 1))
    for base, x0 in zip(ROWS, starts):
        band = ((np.abs(yy - (base + off)) < 3)
                & (xx > x0) & (xx < W - 60) & ((xx % 26) < 17))
        img[band] = (30, 30, 30)
    return img


def test_indented_lines_share_the_same_displacement_field():
    """多行不同起始列：位移场是「逐列跨行取中值」，列坐标必须按整页绝对列对齐。

    `_line_residuals` 曾在裁剪子块里返回 0 基局部列号；缩进/短行的残差会被整体左移，
    跨行中值于是混进别的列。修好后：把 2 行改成缩进短行，场应当与全宽页**逐位相同**
    （中值对少数行缺席不敏感）。旧实现在这张页上最大偏差 >3px、相关系数掉到 0.79。
    """
    full = TD.estimate(_bent_page_with_starts([60] * len(ROWS)))
    indented = TD.estimate(_bent_page_with_starts([60, 60, 60, 60, 220, 60, 300, 60]))
    assert full["lines"] >= TD.MIN_LINES and indented["lines"] >= TD.MIN_LINES
    assert full["field"] is not None and indented["field"] is not None
    assert full["field"].shape == indented["field"].shape
    worst = float(np.max(np.abs(full["field"] - indented["field"])))
    assert worst < 0.5, f"缩进短行的残差列没归位，位移场被带偏 {worst:.2f}px"


def test_line_residuals_x_is_absolute_column_not_crop_local():
    """直接钉住坐标口径：组件从 x=200 起，返回的列号必须是 200+，不是 0 基局部列。"""
    ink = np.zeros((H, W), np.uint8)
    lab = np.zeros((H, W), np.int32)
    ink[100:108, 200:500] = 255
    lab[100:108, 200:500] = 1
    got = TD._line_residuals(ink, lab, 1, 200, 100, 300, 8)
    assert got is not None
    assert len(got["x"]) == len(got["resid"])
    assert int(got["x"].min()) >= 195 and int(got["x"].max()) <= 505, \
        f"列号仍是裁剪局部坐标：{int(got['x'].min())}..{int(got['x'].max())}"
