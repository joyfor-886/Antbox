"""证件照抠图边缘精修与无色溢前景重建的单元测试与集成回归。"""

from pathlib import Path

import cv2
import numpy as np
import pytest
from PIL import Image

from kernel.api import handlers
from kernel.api.staging import Staging
from kernel.engine.idphoto import matte_refine, swap_bg
from kernel.shared import paths

ROOT = Path(__file__).resolve().parents[2]
DEMO_DIR = Path(__file__).resolve().parent / "baselines" / "inputs"
WEIGHTS_READY = paths.weight_path("modnet.onnx", "idphoto") is not None
needs_modnet = pytest.mark.skipif(not WEIGHTS_READY, reason="缺少 modnet.onnx 权重")


def test_refine_matte_prevents_blown_out_fg_and_white_halo():
    """渐变底 + 深色发丝软边缘：半透明带与透明背景区不会因 1/a 除法炸成纯白，贴红底无浅色光晕。"""
    h, w = 240, 320
    yy = np.linspace(200.0, 245.0, h, dtype=np.float32)[:, None, None]
    bg_grad = np.broadcast_to(yy, (h, w, 3)).copy()
    fg_true = np.full((h, w, 3), [38.0, 28.0, 24.0], dtype=np.float32)

    # 构造中心椭圆前景与平滑真实 alpha
    Y, X = np.ogrid[:h, :w]
    dist = np.sqrt(((X - w / 2) / 56.0) ** 2 + ((Y - h / 2) / 78.0) ** 2)
    a_true = np.clip((1.05 - dist) / 0.10, 0.0, 1.0).astype(np.float32)
    rgb = np.clip(a_true[..., None] * fg_true + (1.0 - a_true[..., None]) * bg_grad, 0, 255).astype(np.uint8)

    # 模拟 MODNet 输出更宽且含外部雾晕的软 alpha
    a_soft = cv2.GaussianBlur(a_true, (0, 0), 5.0).astype(np.float32)

    fg_out, a_out = matte_refine.refine_matte(rgb, a_soft, shrink=1)
    low_a = (a_out > 0.01) & (a_out < 0.5)
    bg_a = a_out <= 0.01
    fg_f = fg_out.astype(np.float32)
    blown_low = ((fg_f > 240).any(axis=2) & low_a).sum() / max(1, int(low_a.sum()))
    blown_bg = ((fg_f > 240).any(axis=2) & bg_a).sum() / max(1, int(bg_a.sum()))
    assert blown_low < 0.02
    assert blown_bg < 0.02

    # 贴纯红底后，边缘外圈不应比红底亮出一圈白边（蓝通道均值极低）
    red = np.array([212.0, 0.0, 0.0], np.float32)
    out_new = swap_bg.over(fg_out, a_out, red)
    outer_ring = (a_true <= 0.02) & (a_soft > 0.05)
    assert outer_ring.any()
    assert float(out_new[outer_ring, 2].mean()) < 15.0


def test_refine_matte_does_not_turn_background_shadow_into_gray_patch():
    """回归钉死旧 refine_alpha 故障：细飘丝与背景混色且含 a>0.5 软带时，不能把周围背景阴影抬成不透明灰白块。"""
    h, w = 180, 180
    bg_col = np.array([175.0, 172.0, 175.0], np.float32)
    shadow_col = np.array([145.0, 142.0, 145.0], np.float32)
    hair_col = np.array([40.0, 36.0, 34.0], np.float32)
    # 飘丝区混合了底色，整体偏浅灰
    wispy_mix = 0.4 * hair_col + 0.6 * bg_col

    rgb = np.broadcast_to(bg_col, (h, w, 3)).copy()
    rgb[:, :86] = hair_col
    rgb[50:130, 92:98] = wispy_mix
    rgb[65:115, 98:116] = shadow_col
    rgb_u8 = rgb.astype(np.uint8)

    a0 = np.zeros((h, w), np.float32)
    a0[:, :86] = 1.0
    # 模拟 MODNet 在半透明飘丝区给出 0.62 软预测（旧逻辑 fg_mask=(a>0.5) 会把 F 染成浅灰，导致阴影区反抬成 >0.6 灰块）
    a0[50:130, 92:98] = 0.62
    a0[65:115, 98:116] = 0.35
    a0 = cv2.GaussianBlur(a0, (0, 0), 2.5).astype(np.float32)

    a_old = swap_bg.refine_alpha(rgb_u8, a0, bg=bg_col)
    _, a_new = matte_refine.refine_matte(rgb_u8, a0, shrink=1)
    shadow_roi = (slice(72, 108), slice(99, 106))
    assert float(a_old[shadow_roi].mean()) > 0.50
    assert float(a_new[shadow_roi].max()) < 0.38
    assert float(a_new[shadow_roi].mean()) < float(a0[shadow_roi].mean())


def test_refine_matte_preserves_white_shirt_core_without_eating_fg():
    """浅灰底 + 白色衬衫前景：高置信内部 alpha 保持 >= 0.98，绝不吃肉穿孔。"""
    h, w = 180, 180
    rgb = np.full((h, w, 3), [190, 192, 195], dtype=np.uint8)
    rgb[60:, 45:135] = (244, 246, 248)

    a0 = np.zeros((h, w), np.float32)
    a0[60:, 45:135] = 1.0
    a0 = cv2.GaussianBlur(a0, (0, 0), 2.0).astype(np.float32)
    a0[68:, 53:127] = 1.0

    _, a_out = matte_refine.refine_matte(rgb, a0, shrink=1)
    core = a_out[72:, 57:123]
    assert float(core.min()) >= 0.98


def test_refine_matte_edge_cases_and_guided_filter_no_ringing():
    """全 0 alpha 早退、shrink=0/2 边界安全，以及彩色引导滤波无双边振铃回归。"""
    h, w = 128, 128
    rgb = np.full((h, w, 3), 128, dtype=np.uint8)
    zeros = np.zeros((h, w), np.float32)
    fg_z, a_z = matte_refine.refine_matte(rgb, zeros, shrink=1)
    assert fg_z.dtype == np.uint8 and fg_z.shape == rgb.shape
    assert np.array_equal(fg_z, rgb)
    assert float(a_z.max()) == 0.0

    # 造一个人像区域，测试 shrink=0 与 shrink=2 数值稳定
    a_fg = zeros.copy()
    a_fg[20:108, 28:100] = 1.0
    rgb[20:108, 28:100] = (45, 35, 30)
    a_soft = cv2.GaussianBlur(a_fg, (0, 0), 3.0)
    for sh in (0, 2):
        fg_s, a_s = matte_refine.refine_matte(rgb, a_soft, shrink=sh)
        assert fg_s.dtype == np.uint8 and fg_s.shape == rgb.shape
        assert a_s.dtype == np.float32 and a_s.shape == (h, w)
        assert np.isfinite(a_s).all()
        assert 0.0 <= float(a_s.min()) <= float(a_s.max()) <= 1.0

    # 引导滤波双边振铃检查：左黑右白高对比阶跃，背景侧应单调递减，无二次高亮白线
    step_img = np.zeros((160, 160, 3), np.float32)
    step_img[:, 80:] = 1.0
    step_p = np.zeros((160, 160), np.float32)
    step_p[:, :80] = 1.0
    step_p = cv2.GaussianBlur(step_p, (0, 0), 3.0)
    q = matte_refine.fast_guided_filter_color(step_img, step_p, radius=8, eps=1e-4, sub=2)
    row = q[80, 80:]
    # 若公式误把二次平滑后的 ar/ag/ab 代入 b0，会在窗口外产生先降后升的双边高亮线；正确实现应严格单调递减并在窗口外归零
    assert np.all(np.diff(row) <= 1e-4)
    assert float(row[20:].max()) < 0.01


@needs_modnet
def test_prepare_real_samples_produce_clean_alpha_without_blown_out_fg(tmp_path):
    """在真实人像样张上走完整 prepare@1：RGBA 透明可用、边缘无大面积炸白、头部比例正常。"""
    st = Staging(tmp_path / "st", ttl=120)
    candidates = [
        ROOT / "demo-portrait-woman.webp",
        DEMO_DIR / "飞丝-正面.jpg",
        DEMO_DIR / "张三.jpg",
    ]
    tested = 0
    for p in candidates:
        if not p.is_file():
            continue
        tested += 1
        stored = st.put(p.read_bytes(), filename=p.name, mime="image/jpeg", module="idphoto")
        res = handlers.run_task(st, {"capability": "toolbox.idphoto.prepare@1", "input": {"image": stored.id}})
        out = st.resolve(res["image"]["id"])
        with Image.open(out.path) as im:
            assert im.format == "PNG" and im.mode == "RGBA"
            rgba = np.asarray(im)
        alpha = rgba[..., 3].astype(np.float32) / 255.0
        fg = rgba[..., :3].astype(np.float32)
        assert alpha.min() == 0.0
        assert alpha.max() > 0.85

        low_a = (alpha > 0.01) & (alpha < 0.5)
        bg_a = alpha <= 0.01
        blown_low = ((fg > 240).any(axis=2) & low_a).sum() / max(1, int(low_a.sum()))
        blown_bg = ((fg > 240).any(axis=2) & bg_a).sum() / max(1, int(bg_a.sum()))
        assert blown_low < 0.05, f"{p.name} 半透明区炸白比例偏高: {blown_low:.3f}"
        assert blown_bg < 0.05, f"{p.name} 透明背景区炸白比例偏高: {blown_bg:.3f}"
        assert res["person_h"] > 0

    assert tested >= 1
