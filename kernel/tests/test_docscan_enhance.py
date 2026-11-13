"""增强层（kernel/engine/docscan/color.py）的最小行为测试。

只锁三条产品边界，不做画质调参：
1. 光照不均的照片要能被拉平成接近纸白（去阴影真的生效）；
2. 有彩色内容（批注/彩笔）的页自动档必须留在彩色，不能被洗成灰；
3. 自动档绝不输出二值黑白；黑白只在显式选 bw 时出现（C-3）。
"""

from __future__ import annotations

import numpy as np

from kernel.engine.docscan import color


def _paper_with_text(shade: bool = True) -> np.ndarray:
    """600×800 的纸页：可选上下光照渐变 + 若干条 4px 黑色「文字」。"""
    h, w = 600, 800
    if shade:
        ramp = np.linspace(150, 225, h, dtype=np.float32)
        base = np.repeat(ramp[:, None], w, axis=1)
    else:
        base = np.full((h, w), 225.0, np.float32)
    rgb = np.repeat(base[..., None], 3, axis=2)
    # 真实照片总有纸纹/传感器噪声；纯平合成图拉对比后本来就只剩两级，
    # 这里加一点确定性噪声，避免测出「二值」的假象。
    rgb += np.random.default_rng(7).normal(0, 4, rgb.shape)
    for y in range(40, h - 40, 46):
        rgb[y:y + 4, 60:w - 60] = 18.0
    return np.clip(rgb, 0, 255).astype(np.uint8)


def _colored_page() -> np.ndarray:
    h, w = 600, 800
    rgb = np.full((h, w, 3), 232.0, np.float32)
    rgb[20:120, 40:340] = (206.0, 38.0, 44.0)      # 红笔圈注，约 6.8% 面积
    rgb[300:306, 100:700] = (30.0, 70.0, 190.0)    # 蓝笔划线
    for y in range(160, 560, 50):
        rgb[y:y + 4, 80:w - 80] = 20.0              # 黑字
    return np.clip(rgb, 0, 255).astype(np.uint8)


def test_shadow_is_flattened_and_text_stays_dark():
    page = _paper_with_text()
    out = color.enhance(page, "auto")
    assert out["mode"] == "gray"
    img = out["image"]
    luma = img.astype(np.float32).mean(axis=2)

    # 只统计非文字像素：纸面顶部（原图 150）与底部（原图 225）拉平后应接近
    text = _paper_with_text_text_mask(page)
    paper = luma[~text]
    assert paper.mean() > 225, f"纸面没有被拉白：{paper.mean():.1f}"
    top = luma[:60][~text[:60]]
    bottom = luma[-60:][~text[-60:]]
    gap = abs(float(top.mean()) - float(bottom.mean()))
    assert gap < 12, f"上下纸面仍差 {gap:.1f}：阴影没拉平"
    assert luma[text].mean() < 90, "文字没有被压暗"


def _paper_with_text_text_mask(page: np.ndarray) -> np.ndarray:
    return page.astype(np.float32).mean(axis=2) < 60


def test_colored_annotations_survive_auto_mode():
    page = _colored_page()
    verdict = color.classify(page)
    assert verdict["mode"] == "color"
    out = color.enhance(page, "auto")
    assert out["mode"] == "color", "自动档把有彩色批注的页洗成了灰"

    img = out["image"].astype(np.float32)
    red = img[20:120, 40:340]
    assert red[..., 0].mean() - red[..., 1].mean() > 80, "红笔被增强洗掉了"
    assert red[..., 0].mean() > 150


def test_auto_never_outputs_binary_and_bw_is_explicit():
    page = _paper_with_text(shade=False)
    auto = color.enhance(page, "auto")
    assert auto["mode"] in ("color", "gray"), "自动档不应给出 bw"
    levels = np.unique(auto["image"]).size
    assert levels > 8, "自动档输出了近似二值图"

    bw = color.enhance(page, "bw")
    assert bw["mode"] == "bw"
    assert np.unique(bw["image"]).size <= 4, "显式黑白档没有真正二值化"


def test_explicit_default_params_equal_no_params():
    """滑杆中点默认必须与历史无参数观感逐位等价，老批次重跑不能悄悄换脸。"""
    page = _paper_with_text()
    for mode in ("auto", "shadow", "contrast", "white", "bw"):
        plain = color.enhance(page, mode)
        with_defaults = color.enhance(page, mode, color.default_params(plain["mode"]))
        assert np.array_equal(plain["image"], with_defaults["image"]), mode
        assert with_defaults["params"] == color.default_params(plain["mode"])


def test_shadow_strength_changes_background_field():
    page = _paper_with_text()
    weak = color.enhance(page, "shadow", {"shadow": 0})
    strong = color.enhance(page, "shadow", {"shadow": 100})
    assert weak["params"]["shadow"] == 0 and strong["params"]["shadow"] == 100
    assert not np.array_equal(weak["image"], strong["image"]), "去阴影强度滑杆没有生效"


def test_bw_threshold_moves_ink_coverage():
    page = _paper_with_text(shade=False)
    low = color.enhance(page, "bw", {"bw": 0})
    high = color.enhance(page, "bw", {"bw": 100})
    ink_low = float((low["image"][..., 0] < 128).mean())
    ink_high = float((high["image"][..., 0] < 128).mean())
    assert ink_low > ink_high, "阈值调低应保留更多浅笔画"


def test_white_strength_mixes_gains_back_to_one():
    h, w = 400, 600
    ramp = np.linspace(200, 240, h, dtype=np.float32)[:, None]
    warm = (np.repeat(ramp, w, axis=1)[..., None] * np.array([1.0, 0.92, 0.82]))
    warm += np.random.default_rng(3).normal(0, 2, warm.shape)
    warm = np.clip(warm, 0, 255).astype(np.uint8)
    full = color.enhance(warm, "white", {"white": 100})
    off = color.enhance(warm, "white", {"white": 0})
    assert full["metrics"]["white_balance"]["applied"] is True
    assert off["metrics"]["white_balance"]["applied"] is False

    def spread(img):
        means = img.astype(np.float32).mean(axis=(0, 1))
        return float(means.max() - means.min())

    assert spread(full["image"]) < spread(off["image"]), "白平衡力度没有收敛色偏"


def test_params_clamped_and_unknown_rejected():
    import pytest

    page = _paper_with_text(shade=False)
    out = color.enhance(page, "auto", {"shadow": 500, "bw": -20})
    assert out["params"]["shadow"] == 100 and out["params"]["bw"] == 0
    with pytest.raises(ValueError):
        color.enhance(page, "auto", {"nope": 50})
