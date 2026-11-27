"""彩色/黑白判定 + 分路增强（无模型，§6.8 明确这一环不需要 DNN）。

三条来自裁定的边界：

1. **判定只看彩色内容占比**（C-3）：纸白、黑字、阴影都不算彩色；
   占比落在判据附近时**默认按彩色**，宁可少洗一层，也不把淡色底纹/彩色批注当灰底抹掉。
2. **黑白只在用户显式选择时输出**：自动档永远只在 `color` / `gray` 之间选，
   自适应阈值会吃掉浅色网格和铅笔字，那些是试卷上的真实内容。
3. **去阴影靠背景估计，不靠全局对比度**：先用大核中值把文字填掉、留下纸面与光照，
   再按该背景做除法，最后才做黑/白点拉伸。全局拉对比度会让亮处过曝、暗处更黑。
"""

from __future__ import annotations

import time

import numpy as np

MODES = ("auto", "color", "gray", "bw", "stamp_bw", "white", "shadow", "contrast")
DECIDED = ("color", "gray", "bw", "stamp_bw", "white", "shadow", "contrast")

# 彩色像素占比判据：≥6% 判彩色；3%–6% 属于「拿不准」，按 C-3 归彩色。
COLOR_RATIO = 0.06
COLOR_RATIO_LOW = 0.03
# 饱和度阈值（0–1）。纸张偏暖的色偏饱和度通常 <0.2，因此不会被判成彩色。
SAT_THRESHOLD = 0.22
WHITE_TARGET = 244.0
GAIN_MAX = 4.0
MIN_STRETCH = 24.0

_LUMA = np.array([0.299, 0.587, 0.114], np.float32)

# 面板滑杆 0–100 → 引擎常量。中点 50 必须与「无参数」时的历史默认逐位等价，
# 否则老批次重跑会悄悄换观感；shadow/contrast 两档的历史强档对应滑杆 100。
PARAM_KEYS = ("shadow", "contrast", "white", "bw")


def default_params(mode: str) -> dict:
    return {
        "shadow": 100 if mode == "shadow" else 50,
        "contrast": 100 if mode == "contrast" else 50,
        "white": 100,
        "bw": 50,
    }


def normalize_params(mode: str, params: dict | None) -> dict:
    base = default_params(mode)
    for key, value in (params or {}).items():
        if key not in PARAM_KEYS:
            raise ValueError(f"未知增强参数 {key!r}，只能是 {PARAM_KEYS}")
        base[key] = min(100.0, max(0.0, float(value)))
    return base


def _shadow_frac(strength: float) -> float:
    return min(0.12, max(0.03, 0.06 + (strength - 50) * 0.0008))


def _shadow_gain(strength: float) -> float:
    return min(8.0, max(2.0, 4.0 + (strength - 50) * 0.04))


def _contrast_pct(strength: float) -> tuple[float, float]:
    return (2.0 - (strength - 50) * 0.02, 98.0 + (strength - 50) * 0.02)


def _bw_c(strength: float) -> float:
    return 12.0 + (strength - 50) * 0.16


def _small(rgb: np.ndarray, side: int) -> tuple[np.ndarray, float]:
    """大图先缩到 side 像素再做统计/背景估计；返回值里带缩放比，方便还原。"""
    import cv2

    h, w = rgb.shape[:2]
    scale = min(1.0, float(side) / max(h, w))
    if scale >= 1.0:
        return rgb, 1.0
    return cv2.resize(rgb, (max(1, int(w * scale)), max(1, int(h * scale))),
                      interpolation=cv2.INTER_AREA), scale


def classify(rgb: np.ndarray) -> dict:
    """只看「足够亮又不是纯白」的像素的饱和度：纸张色偏/黑字/阴影都不参与投票。"""
    import cv2

    small, _ = _small(rgb, 768)
    hsv = cv2.cvtColor(small, cv2.COLOR_RGB2HSV)
    sat = hsv[..., 1].astype(np.float32) / 255.0
    val = hsv[..., 2].astype(np.float32) / 255.0
    use = (val > 0.2) & (val < 0.98)
    ratio = float((sat[use] > SAT_THRESHOLD).mean()) if bool(use.any()) else 0.0

    if ratio >= COLOR_RATIO:
        mode = "color"
        conf = min(1.0, ratio / (COLOR_RATIO * 2))
    elif ratio > COLOR_RATIO_LOW:
        # 落在灰区：C-3 要求默认按彩色，置信度按离 3% 的远近给。
        mode = "color"
        conf = (ratio - COLOR_RATIO_LOW) / (COLOR_RATIO - COLOR_RATIO_LOW)
    else:
        mode = "gray"
        conf = min(1.0, 1.0 - ratio / COLOR_RATIO_LOW)
    return {"mode": mode, "color_ratio": round(ratio, 4), "confidence": round(float(conf), 3)}


def _guided_filter(guide: np.ndarray, src: np.ndarray, r: int, eps: float) -> np.ndarray:
    """O(1) 盒式引导滤波，guide 与 src 为 float32 [0, 255]。"""
    import cv2

    ksize = (2 * r + 1, 2 * r + 1)
    mean_I = cv2.boxFilter(guide, cv2.CV_32F, ksize)
    mean_p = cv2.boxFilter(src, cv2.CV_32F, ksize)
    corr_I = cv2.boxFilter(guide * guide, cv2.CV_32F, ksize)
    corr_Ip = cv2.boxFilter(guide * src, cv2.CV_32F, ksize)
    var_I = np.maximum(corr_I - mean_I * mean_I, 0.0)
    cov_Ip = corr_Ip - mean_I * mean_p
    a = cov_Ip / (var_I + eps)
    b = mean_p - a * mean_I
    mean_a = cv2.boxFilter(a, cv2.CV_32F, ksize)
    mean_b = cv2.boxFilter(b, cv2.CV_32F, ksize)
    return np.clip(mean_a * guide + mean_b, 0.0, 255.0)


def _background(luma: np.ndarray, frac: float = 0.06) -> np.ndarray:
    """纸面亮度场：形态学闭运算抹除笔画 + 快速引导滤波保住硬阴影阶跃，消除亮环。"""
    import cv2

    small, scale = _small(luma.astype(np.uint8), 1024)
    h, w = small.shape[:2]
    k = max(9, int(round(min(h, w) * frac)))
    k = min(255, k + 1 if k % 2 == 0 else k)
    morph_k = max(5, min(15, (k // 3) | 1))
    ellipse_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (morph_k, morph_k))
    coarse_bg = cv2.morphologyEx(small, cv2.MORPH_CLOSE, ellipse_k).astype(np.float32)
    guide = cv2.medianBlur(small, 5).astype(np.float32)
    bg = _guided_filter(guide, coarse_bg, r=max(6, k // 4), eps=12.0 ** 2)
    if scale < 1.0:
        bg = cv2.resize(bg, (luma.shape[1], luma.shape[0]), interpolation=cv2.INTER_LINEAR)
    return bg.astype(np.float32)


def _white_balance(rgb: np.ndarray, strength: float = 1.0) -> tuple[np.ndarray, dict]:
    """按纸面高亮区做灰世界白平衡，消掉暖光/荧光灯的整页色偏。

    `white` / `contrast` 两档用；只在纸不是死白时生效，增益夹在 ±20% 内，
    防止把本来就该有色差的印章/批注洗掉。`strength` 0–1 把增益往 1 混回去，
    给面板留「校正力度」滑杆；1 = 历史全量行为。
    """
    arr = rgb.astype(np.float32)
    luma = arr @ _LUMA
    use = luma > max(160.0, float(np.percentile(luma, 70)))
    if not bool(use.any()) or strength <= 0.0:
        return arr.astype(np.uint8), {"applied": False, "gains": [1.0, 1.0, 1.0]}
    means = arr[use].mean(axis=0)
    target = float(means.mean())
    gains = np.clip(target / np.maximum(means, 1.0), 0.8, 1.25).astype(np.float32)
    gains = 1.0 + (gains - 1.0) * float(strength)
    out = np.clip(arr * gains[None, None, :], 0, 255).astype(np.uint8)
    return out, {"applied": True,
                 "gains": [round(float(g), 3) for g in gains]}


def _flatten(rgb: np.ndarray, background: np.ndarray, *,
             gain_max: float = GAIN_MAX, pct: tuple[float, float] = (2.0, 98.0),
             min_stretch: float = MIN_STRETCH) -> tuple[np.ndarray, dict]:
    """按背景做除法 → 黑/白点拉伸。增益上限防止把暗部噪点放大成花底。"""
    gain = np.clip(WHITE_TARGET / np.maximum(background, 24.0), 0.5, gain_max)
    out = rgb.astype(np.float32) * gain[..., None]
    luma = out @ _LUMA
    lo, hi = (float(v) for v in np.percentile(luma, pct))
    if hi - lo >= min_stretch:
        out = (out - lo) * (255.0 / (hi - lo))
    out = np.clip(out, 0, 255).astype(np.uint8)
    return out, {"black_point": round(lo, 1), "white_point": round(hi, 1),
                 "mean_gain": round(float(gain.mean()), 3)}


def _stamp_bw(flat: np.ndarray, bw_strength: float = 50.0) -> np.ndarray:
    """增白留彩：Soft Sauvola 连续增益提白纸底 + CIELAB 纸色相对色度软掩膜保红章/彩图。"""
    import cv2

    gray = cv2.cvtColor(flat, cv2.COLOR_RGB2GRAY).astype(np.float32)
    win = max(15, int(round(min(gray.shape[:2]) / 40)) | 1)
    ksize = (win, win)
    mu = cv2.boxFilter(gray, cv2.CV_32F, ksize)
    mu2 = cv2.boxFilter(gray * gray, cv2.CV_32F, ksize)
    sigma = np.sqrt(np.maximum(mu2 - mu * mu, 0.0))
    k_sauvola = min(0.32, max(0.08, 0.18 + (bw_strength - 50.0) * 0.0016))
    T = mu * (1.0 - k_sauvola * (1.0 - sigma / 128.0))
    w = 10.0
    crisp_gray = (np.clip((gray - T + w) / (2.0 * w), 0.0, 1.0) ** 0.85) * 255.0
    crisp_rgb = np.repeat(crisp_gray[..., None], 3, axis=2)

    lab = cv2.cvtColor(flat, cv2.COLOR_RGB2LAB).astype(np.float32)
    # 用局部中值估计当前区域纸张底色 (a, b)，避免整页微黄旧纸被误判成彩色而无法提白。
    small_lab, _ = _small(lab.astype(np.uint8), 512)
    ab_med = cv2.medianBlur(small_lab[..., 1:3], 31).astype(np.float32)
    ab_local = cv2.resize(ab_med, (flat.shape[1], flat.shape[0]), interpolation=cv2.INTER_LINEAR)
    delta_c = np.sqrt((lab[..., 1] - ab_local[..., 0]) ** 2 + (lab[..., 2] - ab_local[..., 1]) ** 2)

    hsv = cv2.cvtColor(flat, cv2.COLOR_RGB2HSV).astype(np.float32)
    sat_gate = np.clip((hsv[..., 1] - 36.0) / 32.0, 0.0, 1.0)
    alpha_color = np.clip((delta_c - 18.0) / 14.0, 0.0, 1.0).astype(np.float32) * sat_gate
    alpha_color = cv2.GaussianBlur(alpha_color, (3, 3), 0)

    hsv[..., 1] = np.clip(hsv[..., 1] * 1.15, 0.0, 255.0)
    flat_vivid = cv2.cvtColor(hsv.astype(np.uint8), cv2.COLOR_HSV2RGB).astype(np.float32)

    out = alpha_color[..., None] * flat_vivid + (1.0 - alpha_color[..., None]) * crisp_rgb
    return np.clip(out, 0, 255).astype(np.uint8)


def demoire(rgb: np.ndarray, strength: float = 1.0) -> dict:
    """屏幕翻拍去摩尔纹：抑制 YCbCr 色度高频彩纹振荡并保留高对比黑白文字锐度。"""
    import cv2

    t0 = time.perf_counter()
    s = float(np.clip(strength, 0.0, 1.0))
    arr = np.asarray(rgb, dtype=np.uint8)
    if s <= 0.0:
        return {"image": arr, "applied": False, "ms": 0.0}

    ycrcb = cv2.cvtColor(arr, cv2.COLOR_RGB2YCrCb)
    y_ch = ycrcb[..., 0].astype(np.float32)
    cr = ycrcb[..., 1]
    cb = ycrcb[..., 2]

    # 屏幕摩尔纹的主能量集中在 Cr/Cb 色度条纹振荡；保边双边滤波可抹除彩纹而不染红印章边缘
    sigma_c = 18.0 + 16.0 * s
    sigma_s = 7.0 + 6.0 * s
    cr_clean = cv2.bilateralFilter(cr, d=9, sigmaColor=sigma_c, sigmaSpace=sigma_s)
    cb_clean = cv2.bilateralFilter(cb, d=9, sigmaColor=sigma_c, sigmaSpace=sigma_s)

    # 亮度通道仅对平坦/低梯度区做轻度平滑，文字高梯度边缘保持 100% 锐利
    gx = cv2.Sobel(y_ch, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(y_ch, cv2.CV_32F, 0, 1, ksize=3)
    grad = np.sqrt(gx * gx + gy * gy)
    edge_protect = np.clip((grad - 18.0) / 28.0, 0.0, 1.0)
    y_smooth = cv2.GaussianBlur(y_ch, (5, 5), 1.1)
    y_out = np.clip(edge_protect * y_ch + (1.0 - edge_protect) * (s * 0.55 * y_smooth + (1.0 - s * 0.55) * y_ch),
                    0.0, 255.0).astype(np.uint8)

    merged = np.stack([y_out, cr_clean, cb_clean], axis=2)
    out = cv2.cvtColor(merged, cv2.COLOR_YCrCb2RGB)
    return {"image": out, "applied": True, "ms": round((time.perf_counter() - t0) * 1000, 2)}


def enhance(rgb: np.ndarray, mode: str = "auto", params: dict | None = None,
            deshadow_ai: str = "off", demoire_enabled: bool = False) -> dict:
    """`mode` = auto/color/gray/bw/stamp_bw/white/shadow/contrast；auto 只落到 color 或 gray（C-3）。

    新增四档是显式预设，不改变 auto 的判定：
    * `stamp_bw` 增白留彩：Soft Sauvola 提白纸底 + CIELAB 相对色度软掩膜保留红章与彩色批注；
    * `white`  白平衡：灰世界校正整页色偏后照常去阴影，保留彩色内容；
    * `shadow` 强去阴影：更大核的纸面场 + 更高增益上限，专治手机拍的半边暗；
    * `contrast` 高对比：白平衡 + 更狠的黑/白点，字更实、灰底更干净。

    `params`（0–100 滑杆）：shadow 去阴影强度 / contrast 对比 / white 白平衡力度 /
    bw 黑白阈值。缺省按档取历史默认（见 default_params），保证无参数调用观感不变。
    `deshadow_ai`：`off`（默认）| `auto`（权重在位时前置 DocShadow 低频增益场）| `force`。
    """
    import cv2

    if mode not in MODES:
        raise ValueError(f"mode 只能是 {MODES}，收到 {mode!r}")
    if deshadow_ai not in ("off", "auto", "force"):
        raise ValueError(f"deshadow_ai 只能是 ('off', 'auto', 'force')，收到 {deshadow_ai!r}")
    t0 = time.perf_counter()
    src = classify(rgb)
    decided = src["mode"] if mode == "auto" else mode
    p = normalize_params(decided, params)
    white = {"applied": False, "gains": [1.0, 1.0, 1.0]}
    deshadow_info: dict = {"applied": False, "mode": deshadow_ai}
    demoire_info: dict = {"applied": False}
    work = rgb

    if demoire_enabled:
        dm = demoire(work)
        work = dm["image"]
        demoire_info = {"applied": bool(dm["applied"]), "ms": dm["ms"]}

    if deshadow_ai in ("auto", "force"):
        from kernel.engine.imagefix import shadow_model
        avail = shadow_model.availability()
        if avail.get("available"):
            ds = shadow_model.deshadow_gain_field(work)
            if ds.get("applied"):
                work = ds["image"]
                deshadow_info = {
                    "applied": True,
                    "mode": deshadow_ai,
                    "model": ds.get("model"),
                    "mean_gain": ds.get("mean_gain"),
                    "ms": ds.get("ms"),
                }
            else:
                deshadow_info["reason"] = ds.get("reason")
        else:
            deshadow_info["reason"] = avail.get("reason")

    if decided in ("white", "contrast"):
        work, white = _white_balance(work, strength=p["white"] / 100.0)
    luma = work.astype(np.float32) @ _LUMA
    flat, metrics = _flatten(work, _background(luma, frac=_shadow_frac(p["shadow"])),
                             gain_max=_shadow_gain(p["shadow"]), pct=_contrast_pct(p["contrast"]))
    metrics["white_balance"] = white
    metrics["deshadow_ai"] = deshadow_info
    metrics["demoire"] = demoire_info
    metrics["background_method"] = "docshadow_onnx" if deshadow_info.get("applied") else "guided_filter"
    metrics["params"] = {k: round(float(v), 1) for k, v in p.items()}

    if decided in ("color", "white", "shadow", "contrast"):
        image = flat
    elif decided == "gray":
        image = cv2.cvtColor(cv2.cvtColor(flat, cv2.COLOR_RGB2GRAY), cv2.COLOR_GRAY2RGB)
    elif decided == "stamp_bw":
        image = _stamp_bw(flat, bw_strength=p["bw"])
    else:
        gray = cv2.medianBlur(cv2.cvtColor(flat, cv2.COLOR_RGB2GRAY), 3)
        block = min(255, max(15, int(round(min(gray.shape[:2]) / 60)) | 1))
        binary = cv2.adaptiveThreshold(gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
                                       cv2.THRESH_BINARY, block, _bw_c(p["bw"]))
        # 2×2 开运算只去掉孤立 1px 噪点（纸纹/JPEG 蚊虫），不碰 ≥2px 的笔画。
        binary = cv2.morphologyEx(binary, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
        image = cv2.cvtColor(binary, cv2.COLOR_GRAY2RGB)

    return {
        "image": image,
        "mode": decided,
        "source_mode": src["mode"],
        "color_ratio": src["color_ratio"],
        "confidence": src["confidence"],
        "applied": True,
        "reason": None,
        "metrics": metrics,
        "params": p,
        "ms": time.perf_counter() - t0,
    }
