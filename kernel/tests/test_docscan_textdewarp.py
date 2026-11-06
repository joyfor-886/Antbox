"""文本行拉直（无模型档）的行为测试。

不依赖权重、不依赖 torch：用合成「文字行」逐位确定地验证
「行弯 → 拉直」「无字 → 拒绝」「本来就直 → 不动」三条。
"""

import cv2
import numpy as np

from kernel.engine.docscan import textdewarp as TD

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
