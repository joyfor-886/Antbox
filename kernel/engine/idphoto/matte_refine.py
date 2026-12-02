"""证件照抠图边缘精修与无色溢前景重建（零新权重、零新依赖、纯本地运算）。

职责：
1. `infer_modnet_aspect`: 保持源图长宽比跑动态分辨率 MODNet（避免 512×512 压扁损失竖版发丝精度）；
2. `fast_guided_filter_color`: 3 通道彩色快速引导滤波，将低分辨率 alpha 边缘对齐到原图发丝轮廓；
3. `estimate_fb_ml`: 改进的多尺度局部前景/背景联合估计（Germer et al. 2020 思路），替代全局单色裸除；
4. `refine_matte`: 结合受控 Color-Line 边缘去光晕与无色溢前景色 F 重建，消除发丝灰白块、白边与彩边。

本模块独立于 `v9-algo-freeze` 冻结的四件套（`matting` / `face` / `blur_check` / `swap_bg`），
仅由 `kernel.capabilities.idphoto` 产品能力层调用。
"""

from __future__ import annotations

import cv2
import numpy as np
from PIL import Image

from kernel.engine.idphoto import matting

# 4-邻域均值核，用于多尺度 F/B 联合估计中的空间平滑项
_K4 = np.array(
    [[0.0, 0.25, 0.0], [0.25, 0.0, 0.25], [0.0, 0.25, 0.0]],
    dtype=np.float32,
)


def infer_modnet_aspect(
    rgb: np.ndarray,
    *,
    ref_size: int = 512,
    max_long_side: int = 1024,
) -> np.ndarray:
    """保持原图宽高比跑 MODNet，返回 `(H, W) float32`（`0..1`）原始 alpha。

    本机 `modnet.onnx` 输入签名支持动态高宽，按短边 `ref_size`（长边不超过 `max_long_side`）
    对齐 32 的倍数推理，可保住竖版人像纵向发丝解析度。
    """
    h, w = rgb.shape[:2]
    if min(w, h) < ref_size:
        rw, rh = w, h
    elif w >= h:
        rh = ref_size
        rw = int(round(w / h * ref_size))
    else:
        rw = ref_size
        rh = int(round(h / w * ref_size))

    if max(rw, rh) > max_long_side:
        scale = max_long_side / max(rw, rh)
        rw = int(round(rw * scale))
        rh = int(round(rh * scale))

    rw = max(32, int(round(rw / 32)) * 32)
    rh = max(32, int(round(rh / 32)) * 32)

    sess = matting._ort(matting._weight("modnet.onnx"))
    inp_name = sess.get_inputs()[0].name
    if (rw, rh) != (w, h):
        im = Image.fromarray(rgb).resize((rw, rh), Image.BILINEAR)
        arr = np.asarray(im, dtype=np.float32)
    else:
        arr = rgb.astype(np.float32)

    x = (arr - 127.5) / 127.5
    out = sess.run(None, {inp_name: x.transpose(2, 0, 1)[np.newaxis, ...]})[0][0, 0]
    out_full = cv2.resize(out.astype(np.float32), (w, h), interpolation=cv2.INTER_LINEAR)
    return np.clip(out_full, 0.0, 1.0).astype(np.float32)


def fast_guided_filter_color(
    img01: np.ndarray,
    p: np.ndarray,
    *,
    radius: int,
    eps: float = 1e-4,
    sub: int = 2,
) -> np.ndarray:
    """3 通道彩色快速引导滤波（He & Sun 2015）。

    注意：`b0` 必须用未二次平滑的线性系数 `(ar0, ag0, ab0)` 计算，再统一平滑系数并上采样；
    若误将二次平滑后的 `ar/ag/ab` 代入 `b0`，高对比度边缘外侧会产生双边细白线。
    """
    h, w = p.shape
    r_full = max(1, int(round(radius)))
    if sub > 1 and min(h, w) >= sub * 64:
        hs, ws = max(1, h // sub), max(1, w // sub)
        Is = cv2.resize(img01, (ws, hs), interpolation=cv2.INTER_AREA)
        ps = cv2.resize(p, (ws, hs), interpolation=cv2.INTER_AREA)
        r = max(1, int(round(r_full / sub)))
    else:
        Is, ps, r = img01, p, r_full

    ksize = (2 * r + 1, 2 * r + 1)

    def _box(arr: np.ndarray) -> np.ndarray:
        return cv2.boxFilter(arr, cv2.CV_32F, ksize, borderType=cv2.BORDER_REFLECT)

    Ir, Ig, Ib = Is[..., 0], Is[..., 1], Is[..., 2]
    mean_Ir = _box(Ir)
    mean_Ig = _box(Ig)
    mean_Ib = _box(Ib)
    mean_p = _box(ps)

    cov_Irp = _box(Ir * ps) - mean_Ir * mean_p
    cov_Igp = _box(Ig * ps) - mean_Ig * mean_p
    cov_Ibp = _box(Ib * ps) - mean_Ib * mean_p

    var_rr = _box(Ir * Ir) - mean_Ir * mean_Ir + eps
    var_rg = _box(Ir * Ig) - mean_Ir * mean_Ig
    var_rb = _box(Ir * Ib) - mean_Ir * mean_Ib
    var_gg = _box(Ig * Ig) - mean_Ig * mean_Ig + eps
    var_gb = _box(Ig * Ib) - mean_Ig * mean_Ib
    var_bb = _box(Ib * Ib) - mean_Ib * mean_Ib + eps

    inv_rr = var_gg * var_bb - var_gb * var_gb
    inv_rg = var_gb * var_rb - var_rg * var_bb
    inv_rb = var_rg * var_gb - var_gg * var_rb
    inv_gg = var_rr * var_bb - var_rb * var_rb
    inv_gb = var_rb * var_rg - var_rr * var_gb
    inv_bb = var_rr * var_gg - var_rg * var_rg
    det = var_rr * inv_rr + var_rg * inv_rg + var_rb * inv_rb
    inv_det = 1.0 / np.clip(det, 1e-12, None)

    ar0 = (inv_rr * cov_Irp + inv_rg * cov_Igp + inv_rb * cov_Ibp) * inv_det
    ag0 = (inv_rg * cov_Irp + inv_gg * cov_Igp + inv_gb * cov_Ibp) * inv_det
    ab0 = (inv_rb * cov_Irp + inv_gb * cov_Igp + inv_bb * cov_Ibp) * inv_det
    b0 = mean_p - ar0 * mean_Ir - ag0 * mean_Ig - ab0 * mean_Ib

    ar = _box(ar0)
    ag = _box(ag0)
    ab = _box(ab0)
    b = _box(b0)

    if ar.shape != (h, w):
        ar = cv2.resize(ar, (w, h), interpolation=cv2.INTER_LINEAR)
        ag = cv2.resize(ag, (w, h), interpolation=cv2.INTER_LINEAR)
        ab = cv2.resize(ab, (w, h), interpolation=cv2.INTER_LINEAR)
        b = cv2.resize(b, (w, h), interpolation=cv2.INTER_LINEAR)

    q = ar * img01[..., 0] + ag * img01[..., 1] + ab * img01[..., 2] + b
    return np.clip(q, 0.0, 1.0).astype(np.float32)


def estimate_fb_ml(
    rgb01: np.ndarray,
    alpha: np.ndarray,
    *,
    max_side: int | None = 768,
    n_small_iter: int = 8,
    n_big_iter: int = 2,
    small_size: int = 32,
    reg_fg: float = 0.14,
) -> tuple[np.ndarray, np.ndarray]:
    """多尺度局部前景/背景联合估计（Germer et al. 2020 改进版）。

    从粗到细求解每像素 `(F, B)`，在纯前景/纯背景内锁住观测颜色，在半透明过渡带
    通过梯度加权平滑延拓 F 与 B，避免旧底色/局部阴影在低 alpha 处反解炸白或出彩边。
    """
    h0, w0 = alpha.shape
    if max_side and max(h0, w0) > max_side:
        scale = max_side / max(h0, w0)
        wt = max(1, int(round(w0 * scale)))
        ht = max(1, int(round(h0 * scale)))
        img_top = cv2.resize(rgb01, (wt, ht), interpolation=cv2.INTER_AREA)
        a_top = cv2.resize(alpha, (wt, ht), interpolation=cv2.INTER_AREA)
    else:
        wt, ht = w0, h0
        img_top, a_top = rgb01, alpha

    # 逐级减半构建金字塔，避免大分辨率下重复从原图重采样
    pyr: list[tuple[np.ndarray, np.ndarray]] = [(img_top, a_top)]
    cur_i, cur_a = img_top, a_top
    while max(cur_a.shape) > 1:
        nw = max(1, (cur_a.shape[1] + 1) // 2)
        nh = max(1, (cur_a.shape[0] + 1) // 2)
        cur_i = cv2.resize(cur_i, (nw, nh), interpolation=cv2.INTER_AREA)
        cur_a = cv2.resize(cur_a, (nw, nh), interpolation=cv2.INTER_AREA)
        pyr.append((cur_i, cur_a))
    pyr.reverse()

    F: np.ndarray | None = None
    B: np.ndarray | None = None
    n_levels = len(pyr)
    for idx, (img, a) in enumerate(pyr):
        h, w = a.shape
        if F is None or B is None:
            F = img.copy()
            B = img.copy()
        else:
            F = cv2.resize(F, (w, h), interpolation=cv2.INTER_LINEAR)
            B = cv2.resize(B, (w, h), interpolation=cv2.INTER_LINEAR)

        if max(w, h) <= small_size:
            n_iter = n_small_iter
        elif idx == n_levels - 1 and max(w, h) >= 600:
            n_iter = 1
        else:
            n_iter = n_big_iter

        a0 = a
        a1 = 1.0 - a
        a00 = a0 * a0
        a01 = a0 * a1
        a11 = a1 * a1

        if w > 1 and h > 1:
            ax = cv2.Sobel(a, cv2.CV_32F, 1, 0, ksize=1)
            ay = cv2.Sobel(a, cv2.CV_32F, 0, 1, ksize=1)
            grad = np.abs(ax) + np.abs(ay)
        else:
            grad = np.zeros_like(a)
        r = 1e-4 + 0.6 * grad + reg_fg * (4.0 * a0 * a1)

        m00 = a00 + r
        m11 = a11 + r
        inv_det3 = (1.0 / np.clip(m00 * m11 - a01 * a01, 1e-12, None))[..., None]
        rhs_f0 = a0[..., None] * img
        rhs_b0 = a1[..., None] * img
        r3 = r[..., None]
        m00_3 = m00[..., None]
        m11_3 = m11[..., None]
        a01_3 = a01[..., None]

        for _ in range(n_iter):
            F_bar = cv2.filter2D(F, cv2.CV_32F, _K4, borderType=cv2.BORDER_REPLICATE)
            B_bar = cv2.filter2D(B, cv2.CV_32F, _K4, borderType=cv2.BORDER_REPLICATE)
            bf = rhs_f0 + r3 * F_bar
            bb = rhs_b0 + r3 * B_bar
            F = np.clip((m11_3 * bf - a01_3 * bb) * inv_det3, 0.0, 1.0)
            B = np.clip((-a01_3 * bf + m00_3 * bb) * inv_det3, 0.0, 1.0)

    assert F is not None and B is not None
    if (wt, ht) != (w0, h0):
        F = cv2.resize(F, (w0, h0), interpolation=cv2.INTER_LINEAR)
        B = cv2.resize(B, (w0, h0), interpolation=cv2.INTER_LINEAR)
    return F.astype(np.float32), B.astype(np.float32)


def refine_matte(
    rgb: np.ndarray,
    alpha01: np.ndarray,
    *,
    shrink: int = 1,
) -> tuple[np.ndarray, np.ndarray]:
    """证件照抠图边缘精修与无色溢前景重建。

    输入：
        rgb: `(H, W, 3) uint8` 原图
        alpha01: `(H, W) float32` (`0..1`) 模型原始 alpha
        shrink: `>0` 时启用受控 Color-Line 去光晕与发丝缝隙净化；`<=0` 时仅做引导滤波对齐与无色溢 F 估计
    返回：
        `(fg_uint8, alpha_out_float32)`
    """
    a0 = np.clip(np.asarray(alpha01, dtype=np.float32), 0.0, 1.0)
    h, w = rgb.shape[:2]
    if rgb.ndim != 3 or rgb.shape[2] != 3 or a0.shape != (h, w) or min(h, w) < 8 or int((a0 > 0.05).sum()) < 50:
        return np.asarray(rgb, dtype=np.uint8).copy(), a0

    rgb01 = rgb.astype(np.float32) / 255.0

    # Step 1: 彩色快速引导滤波对齐全分辨率发丝与轮廓，并锁住高置信前景/背景核心区
    r_gf = max(4, min(14, int(round(min(h, w) * 0.007))))
    sub = max(2, min(h, w) // 512)
    a_gf = fast_guided_filter_color(rgb01, a0, radius=r_gf, eps=1e-4, sub=sub)

    k_fg = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    sure_fg = cv2.erode((a0 > 0.97).astype(np.uint8), k_fg) > 0
    k_bg = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    sure_bg = cv2.erode((a0 < 0.015).astype(np.uint8), k_bg) > 0
    a1 = np.where(sure_fg, 1.0, np.where(sure_bg, 0.0, a_gf)).astype(np.float32)

    # Step 2 & 3: 受控 Color-Line 边缘去光晕与发丝缝隙净化
    if shrink > 0:
        a_for_fb = np.clip((a1 - 0.18) / 0.70, 0.0, 1.0)
        F1, B1 = estimate_fb_ml(
            rgb01, a_for_fb, max_side=512, n_small_iter=8, n_big_iter=2, reg_fg=0.16,
        )

        band = (~sure_fg) & (~sure_bg) & (a0 < 0.97)
        d = F1 - B1
        d2 = (d * d).sum(axis=2)
        dist_fb = np.sqrt(d2)
        t = np.clip(((rgb01 - B1) * d).sum(axis=2) / np.clip(d2, 1e-6, None), 0.0, 1.0)
        recon = B1 + t[..., None] * d
        resid = np.sqrt(((rgb01 - recon) ** 2).sum(axis=2))

        w_contrast = np.clip((dist_fb - 0.12) / 0.16, 0.0, 1.0)
        w_line = np.clip(1.0 - resid / 0.11, 0.0, 1.0)
        edge_bell = np.clip((0.97 - a1) / 0.12, 0.0, 1.0)
        conf = (w_contrast * w_line * edge_bell) * band.astype(np.float32)

        pull_down = t < a1
        w_blend = np.where(
            pull_down,
            conf * 0.96,
            conf * 0.40 * np.clip((a1 - 0.06) / 0.24, 0.0, 1.0),
        )
        a2 = a1 * (1.0 - w_blend) + t * w_blend
        a2 = np.clip((a2 - 0.02) / (0.985 - 0.02), 0.0, 1.0)

        if min(h, w) <= 1600:
            a2 = fast_guided_filter_color(rgb01, a2, radius=1, eps=3e-4, sub=1)
        else:
            a2 = fast_guided_filter_color(rgb01, a2, radius=2, eps=3e-4, sub=2)
        a2 = np.where(sure_fg, 1.0, np.where(sure_bg, 0.0, a2)).astype(np.float32)
    else:
        a2 = np.clip((a1 - 0.01) / (0.99 - 0.01), 0.0, 1.0)
        a2 = np.where(sure_fg, 1.0, np.where(sure_bg, 0.0, a2)).astype(np.float32)

    # Step 4: 最终多尺度无色溢前景色估计，实心内部保留原图逐像素锐度
    F_est, _ = estimate_fb_ml(
        rgb01, a2, max_side=768, n_small_iter=8, n_big_iter=2, reg_fg=0.14,
    )
    keep_orig = np.clip((a2 - 0.94) / 0.05, 0.0, 1.0)[..., None]
    F_out = F_est * (1.0 - keep_orig) + rgb01 * keep_orig
    fg_uint8 = np.clip(F_out * 255.0 + 0.5, 0.0, 255.0).astype(np.uint8)
    return fg_uint8, a2.astype(np.float32)
