"""取景标尺的纯数学测试 —— 不加载权重、不碰像素。

这些数字是 `preflight` / `compose` 的共同地基：判合格、给修正目标、反推取景框。
把它单独测，是为了让「头高 63%–70%、留白 5%–9%、左右居中」这套尺子在改代码时
不会悄悄漂移；真跑成品的像素级验证放在 `test_capabilities_idphoto.py`。
"""

import pytest

from kernel.capabilities import REGISTRY
from kernel.capabilities import idphoto_framing as f


def head_of(*, crown=48.0, chin=288.0, cx=300.0, width=600, height=600, n=1):
    return {"n": n,
            "geom": {"crown": crown, "cx": cx},
            "face": {"chin": chin} if n == 1 else None,
            "lm": [[cx - 30, crown + 60], [cx + 30, crown + 60], [cx, 0], [0, 0], [0, 0]]}


def source_of(*, head_ratio=0.4, top_ratio=0.08, width=600, height=600, cx_ratio=0.5):
    head_px = head_ratio * height
    crown = top_ratio * height
    return f.source_framing(
        head_of(crown=crown, chin=crown + head_px, cx=cx_ratio * width,
                width=width, height=height),
        width, height)


# ── 源图指标 ────────────────────────────────────────────────────────────────
def test_source_framing_reads_crown_chin_and_axis():
    s = f.source_framing(head_of(), 600, 600)
    assert s["head_ratio"] == pytest.approx(0.4)
    assert s["top_ratio"] == pytest.approx(0.08)
    assert s["center_ratio"] == pytest.approx(0.5)
    assert s["head_px"] == pytest.approx(240.0)


def test_source_framing_refuses_when_head_is_not_recognized():
    assert f.source_framing(head_of(n=0), 600, 600) is None
    assert f.source_framing(None, 600, 600) is None
    assert f.source_framing(head_of(chin=55.0), 600, 600) is None      # 头高不足
    assert f.source_framing(head_of(chin=680.0), 600, 600) is None     # 下巴跑出画面


# ── 判定与修正目标 ──────────────────────────────────────────────────────────
def test_judge_passes_inside_the_reference_band():
    v = f.judge(source_of(head_ratio=0.66, top_ratio=0.08))
    assert v["passes"] is True
    assert v["issues"] == []
    assert v["correct"] == {"head_ratio": 0.66, "top_margin": 0.08}


@pytest.mark.parametrize("head_ratio", [0.635, 2 / 3, 0.677])
def test_reference_band_covers_announcement_and_aiyin_targets(head_ratio):
    # 公告写「约 2/3」；爱印 480×640 目标 63.5%、实测 67.7%
    v = f.judge(source_of(head_ratio=head_ratio, top_ratio=0.08))
    assert v["passes"] is True, v["issues"]


@pytest.mark.parametrize("head_ratio,code,want", [
    (0.17, "head_small", 0.63),
    (0.80, "head_large", 0.70),
])
def test_judge_clamps_head_to_the_nearest_edge(head_ratio, code, want):
    v = f.judge(source_of(head_ratio=head_ratio))
    assert v["passes"] is False
    assert [i["code"] for i in v["issues"]] == [code]
    assert v["correct"]["head_ratio"] == pytest.approx(want)


@pytest.mark.parametrize("top_ratio,code,want", [
    (0.02, "top_tight", 0.05),
    (0.12, "top_loose", 0.09),
])
def test_judge_clamps_top_margin_to_the_nearest_edge(top_ratio, code, want):
    v = f.judge(source_of(head_ratio=0.66, top_ratio=top_ratio))
    assert v["passes"] is False
    assert [i["code"] for i in v["issues"]] == [code]
    assert v["correct"]["top_margin"] == pytest.approx(want)


def test_judge_reports_both_problems_independently():
    v = f.judge(source_of(head_ratio=0.8, top_ratio=0.02))
    assert {i["code"] for i in v["issues"]} == {"head_large", "top_tight"}
    assert v["correct"] == {"head_ratio": 0.70, "top_margin": 0.05}


# ── 取景框 ──────────────────────────────────────────────────────────────────
def test_natural_mode_preserves_source_head_and_top():
    s = source_of(head_ratio=0.4, top_ratio=0.08)
    r = f.frame_rect(s, (300, 400))
    assert r["head_ratio"] == pytest.approx(0.4)
    assert r["top_margin"] == pytest.approx(0.08)
    assert r["frame_h"] == pytest.approx(s["height"])
    assert r["oy"] == pytest.approx(0.0)
    assert r["frame_w"] == pytest.approx(450.0)          # 3:4 画幅
    assert r["ox"] == pytest.approx(75.0)                # 以 cx=300 居中
    assert f.result_framing(r) == {"head_ratio": 0.4, "top_ratio": 0.08,
                                   "center_ratio": 0.5}


def test_target_mode_solves_the_frame_from_head_height():
    s = source_of(head_ratio=0.4, top_ratio=0.08)
    r = f.frame_rect(s, (300, 400), head_ratio=0.42, top_margin=0.07)
    assert r["frame_h"] == pytest.approx(240.0 / 0.42)
    assert r["frame_w"] == pytest.approx(240.0 / 0.42 * 300 / 400)
    assert r["oy"] == pytest.approx(48.0 - 0.07 * 240.0 / 0.42)
    assert r["ox"] == pytest.approx(300.0 - r["frame_w"] / 2.0)


def test_natural_mode_still_centers_an_off_axis_head():
    s = source_of(head_ratio=0.4, top_ratio=0.08, cx_ratio=0.8, width=800)
    r = f.frame_rect(s, (300, 400))
    assert r["ox"] + r["frame_w"] / 2.0 == pytest.approx(s["cx_px"])


def test_frame_rect_refuses_degenerate_targets():
    s = source_of()
    with pytest.raises(ValueError):
        f.frame_rect(s, (0, 400))
    with pytest.raises(ValueError):
        f.frame_rect(s, (300, 400), head_ratio=0.99)


def test_correction_scale_warns_only_when_upscale_is_real():
    s = source_of(head_ratio=0.1, top_ratio=0.08, height=1000)   # 头 100px
    assert f.correction_scale(s, (300, 400)) == pytest.approx(2.52)
    good = source_of(head_ratio=0.66, top_ratio=0.08)
    assert f.correction_scale(good, (300, 400)) is None          # 不用修正


# ── 注册面 ──────────────────────────────────────────────────────────────────
def test_preflight_and_compose_are_registered_without_face_weights():
    caps = {c.ref: c for c in REGISTRY.by_module("idphoto")}
    assert caps["toolbox.idphoto.preflight@1"].handler is not None
    assert caps["toolbox.idphoto.compose@1"].handler is not None
    assert caps["toolbox.idphoto.preflight@1"].weights == ()
    assert caps["toolbox.idphoto.compose@1"].weights == ()
