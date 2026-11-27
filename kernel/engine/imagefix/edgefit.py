"""曲边自动识别：在**原始照片**上沿四条预期边找真实纸边，拟合成三次贝塞尔。

为什么需要这一层：`dewarp_curves` 的四条边界原本全靠人拖，边一多就变成体力活；
但直接把「检测到的轮廓」塞给用户又不诚实 —— 光照弱、纸边贴画框、正文线冒充边界的
情况真实存在。所以这里**先自动给初值，再如实报每一条边能不能信**：

* 每条边沿「角点连线」的法线方向采一条亮度剖面，取梯度峰（抛物线亚像素）；
* 峰值按**离预期位置的距离**加权，避免把页内表格线当成纸边；
* 用加权最小二乘拟合成 `P0 / C1 / C2 / P3`（两端固定 = 界面上的角点）；
* 覆盖不足、对比不够、残差太大、弯得离谱的边**一律标 unusable**，
  并回退成直边种子（C1/C2 落在弦的 1/3、2/3 处），界面据此提示「这条边请手动拖」；
* 端点或控制点贴着画幅（≤ `FRAME_MARGIN_PX`）的边也标 unusable（`EDGE_AT_FRAME`）：
  那多半是照片边界被当成了纸边，拿它拉伸等于把假的边界钉死。

坐标口径与 `dewarp_curves` 完全一致：**原始照片的像素**（`ctx.image_from` 的
width/height），边序 top 左上→右上、right 右上→右下、bottom 右下→左下、
left 左下→左上。本模块只读像素，不写产物、不依赖模型权重。
"""

from __future__ import annotations

import time

import cv2
import numpy as np

from kernel.engine.imagefix.curves import _cubic

#: 找边工作尺度：长边缩到这个值，整帧四条边约 30~60ms
WORK_LONG_SIDE = 900
#: 沿边采样数（不含两端 6%：角点由人确认，不让拟合去拖它）
SIDE_SAMPLES = 30
SAMPLE_T0, SAMPLE_T1 = 0.06, 0.94
#: 法线搜索带宽 = 边长 × 该系数（按成品图像素夹住）
BAND_FRAC = 0.085
BAND_MIN, BAND_MAX = 18.0, 260.0
#: 峰值离预期位置的权重宽度 = 带宽 × 该系数（高斯先验，不是硬截断）
PROX_FRAC = 0.45
#: 剖面平滑核（压掉文字笔画，别让正文冒充纸边）
PROFILE_KSIZE = 5
#: 判定阈值
MIN_COVERAGE = 0.55          # 有效采样占比
MIN_STRENGTH = 9.0           # 平均梯度（0~255 灰度、已平滑）
MIN_CONFIDENCE = 0.42
MAX_BOW_FRAC = 0.10          # 拟合曲线拱高 / 边长
RESID_FRAC, RESID_MIN = 0.015, 3.0
#: 端点/控制点离画幅边不足这个距离 = 这条边很可能贴在照片边界上（不是纸边）
FRAME_MARGIN_PX = 2.0

EDGES = ("top", "right", "bottom", "left")

REASON_OK = None
REASON_OUT_OF_FRAME = "OUT_OF_FRAME"
REASON_EDGE_AT_FRAME = "EDGE_AT_FRAME"
REASON_LOW_COVERAGE = "LOW_COVERAGE"
REASON_LOW_CONTRAST = "LOW_CONTRAST"
REASON_NOT_SMOOTH = "NOT_SMOOTH"
REASON_TOO_BENT = "TOO_BENT"


def near_frame(p, width: int, height: int, margin: float = FRAME_MARGIN_PX) -> bool:
    """这个点是不是贴着画幅边（含端点/控制点）。贴边 = 无法区分纸边与照片边界。"""
    x, y = float(p[0]), float(p[1])
    return x <= margin or x >= width - 1 - margin or y <= margin or y >= height - 1 - margin


def default_quad(width: int, height: int, inset_frac: float = 0.02) -> np.ndarray:
    """没有传四角时的预期框：整幅内缩 2%。只是搜索起点，不是裁切结论。"""
    fx, fy = width * inset_frac, height * inset_frac
    return np.array([[fx, fy], [width - 1 - fx, fy],
                     [width - 1 - fx, height - 1 - fy], [fx, height - 1 - fy]], np.float32)


def straight_handles(a: np.ndarray, b: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """直边种子：控制点落在弦的 1/3 与 2/3 处。"""
    return a + (b - a) / 3.0, a + (b - a) * 2.0 / 3.0


def _room(p: np.ndarray, n: np.ndarray, W: int, H: int) -> float:
    """从 p 沿 n 走多远会出画幅（用来别把搜索带伸到画框外白搜半条）。"""
    dx = np.inf
    dy = np.inf
    if n[0] > 1e-6:
        dx = (W - 1 - p[0]) / n[0]
    elif n[0] < -1e-6:
        dx = p[0] / -n[0]
    if n[1] > 1e-6:
        dy = (H - 1 - p[1]) / n[1]
    elif n[1] < -1e-6:
        dy = p[1] / -n[1]
    return float(min(dx, dy))


def _profile(gray: np.ndarray, a: np.ndarray, b: np.ndarray,
             band: float, step: float, centroid: np.ndarray):
    """一条边在法线方向的亮度剖面。→ (values[S,K], offsets[K], base[S,2], n, valid[S,K])

    `n` 指向预期框内侧（由四角重心决定），搜索带宽 `band` 全部向内；向外只留一点点，
    因为纸边在成品图里通常就贴着画框，向外那半只会落在画框外、白掉覆盖。
    """
    H, W = gray.shape[:2]
    d = b - a
    edge = float(np.linalg.norm(d))
    if edge < 1e-6:
        return None
    d = d / edge
    n = np.array([-d[1], d[0]], np.float32)
    # 朝向四角重心的那一侧就是「向内」；反向就翻过来。
    if (centroid - (a + b) / 2.0) @ n < 0:
        n = -n
    t = np.linspace(SAMPLE_T0, SAMPLE_T1, SIDE_SAMPLES, dtype=np.float32)
    base = (a[None, :] + t[:, None] * (b - a)[None, :]).astype(np.float32)   # [S,2]
    out = min(band * 0.6, _room(a, -n, W, H), _room(b, -n, W, H))
    lo, hi = -max(0.0, out), band
    offsets = np.arange(lo, hi + step * 0.5, step, dtype=np.float32)         # [K]
    coords = base[:, None, :] + offsets[None, :, None] * n[None, None, :]   # [S,K,2]
    xs = coords[:, :, 0]
    ys = coords[:, :, 1]
    valid = (xs >= 0) & (xs <= W - 1) & (ys >= 0) & (ys <= H - 1)
    values = cv2.remap(gray, xs.astype(np.float32), ys.astype(np.float32),
                       cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    return values, offsets, base, n, valid


def _peaks(values: np.ndarray, offsets: np.ndarray, valid: np.ndarray):
    """逐条剖面取梯度峰。→ (hit[S], offsets[S], strength[S])"""
    grad = np.abs(np.gradient(cv2.GaussianBlur(values, (PROFILE_KSIZE, PROFILE_KSIZE), 0),
                              axis=1))
    sigma = max(1.0, float(np.max(np.abs(offsets))) * PROX_FRAC)
    prior = np.exp(-0.5 * (offsets / sigma) ** 2).astype(np.float32)
    score = grad * prior[None, :]
    # 两端各让三格：峰值落在搜索带边界（尤其是贴画框那侧）时，多半是边界复制出来的假梯度
    inner = slice(3, max(3, len(offsets) - 3)) if len(offsets) >= 10 else slice(2, len(offsets) - 2)
    rows_ok = valid.sum(1) >= 8
    hit = np.zeros(values.shape[0], bool)
    offs = np.zeros(values.shape[0], np.float32)
    strength = np.zeros(values.shape[0], np.float32)
    for i in range(values.shape[0]):
        if not rows_ok[i]:
            continue
        k = int(np.argmax(score[i, inner]) + inner.start)
        if not valid[i, k]:
            continue
        s = float(grad[i, k])
        if s < MIN_STRENGTH:
            continue
        # 抛物线亚像素：用绝对梯度峰两侧的值
        y0, y1, y2 = float(grad[i, k - 1]), s, float(grad[i, k + 1])
        denom = y0 - 2 * y1 + y2
        shift = 0.5 * (y0 - y2) / denom if abs(denom) > 1e-6 else 0.0
        shift = float(np.clip(shift, -0.5, 0.5))
        offs[i] = offsets[k] + shift * (offsets[1] - offsets[0])
        strength[i] = s
        hit[i] = True
    return hit, offs, strength


def _fit_cubic(a: np.ndarray, b: np.ndarray, t: np.ndarray, pts: np.ndarray,
               strength: np.ndarray):
    """加权最小二乘拟合三次贝塞尔（两端固定在 a/b）。→ (c1, c2, residual_px) 或 None。"""
    if pts.shape[0] < 6:
        return None
    # 端点交给角点，权重随 t→0/1 衰减；中间采样决定弧线
    w = (0.5 + 0.5 * np.clip(strength / 40.0, 0.0, 1.0)) * np.sin(np.pi * t) ** 0.5
    u = 1.0 - t
    basis = np.stack([3 * u ** 2 * t, 3 * u * t ** 2], 1)
    fixed = (u ** 3)[:, None] * a[None, :] + (t ** 3)[:, None] * b[None, :]
    sw = np.sqrt(w)[:, None]
    ctrl, *_ = np.linalg.lstsq(basis * sw, (pts - fixed) * sw, rcond=None)
    c1, c2 = ctrl[0].astype(np.float32), ctrl[1].astype(np.float32)

    curve = _cubic(a, c1, c2, b, 160)                                       # [160,2]
    dist = np.linalg.norm(pts[:, None, :] - curve[None, :, :], axis=2)
    residual = float(np.mean(np.min(dist, axis=1)))
    return c1, c2, residual


def _edge(a: np.ndarray, b: np.ndarray, gray: np.ndarray, scale: float,
          bounds: tuple[int, int], centroid: np.ndarray) -> dict:
    """单条边：找峰 → 拟合 → 判定。返回的曲线点与入参同一坐标系（原图像素）。"""
    W, H = bounds
    seed1, seed2 = straight_handles(a, b)
    # 端点贴画幅：这条边的「起点」本身就是照片边界，找不到可信的纸边。
    if near_frame(a, W, H) or near_frame(b, W, H):
        return {"usable": False, "source": "seed", "confidence": 0.0,
                "coverage": 0.0, "residual_px": None, "bow_px": 0.0,
                "reason": REASON_EDGE_AT_FRAME, "c1": seed1, "c2": seed2, "straight": True}

    L = float(np.linalg.norm(b - a))                       # 原图像素
    band = float(np.clip(L * BAND_FRAC, BAND_MIN, BAND_MAX))
    prof = _profile(gray, a * scale, b * scale, band * scale, 1.0, centroid)
    if prof is None:
        return {"usable": False, "source": "seed", "confidence": 0.0,
                "coverage": 0.0, "residual_px": None, "bow_px": 0.0,
                "reason": REASON_OUT_OF_FRAME, "c1": seed1, "c2": seed2, "straight": True}

    values, offsets, base, n, valid = prof
    hit, offs, strength = _peaks(values, offsets, valid)
    coverage = float(hit.mean())
    mean_strength = float(strength[hit].mean()) if hit.any() else 0.0

    idx = np.flatnonzero(hit)
    fit = None
    if idx.size >= 6:
        t = np.linspace(SAMPLE_T0, SAMPLE_T1, SIDE_SAMPLES, dtype=np.float32)[idx]
        pts = base[idx] + offs[idx, None] * n[None, :]
        fit = _fit_cubic(a * scale, b * scale, t, pts, strength[idx])
    if fit is None:
        return {"usable": False, "source": "seed", "confidence": 0.0,
                "coverage": round(coverage, 3), "residual_px": None, "bow_px": 0.0,
                "reason": REASON_OUT_OF_FRAME if coverage < 0.2 else REASON_LOW_COVERAGE,
                "c1": seed1, "c2": seed2, "straight": True}

    c1w, c2w, residual_work = fit
    c1 = c1w / scale
    c2 = c2w / scale
    # 拱高：三次贝塞尔 t=0.5 落点离弦的距离
    mid = (a + 3.0 * c1 + 3.0 * c2 + b) / 8.0
    bow = float(np.linalg.norm(mid - (a + b) / 2.0))
    residual = residual_work / scale
    resid_max = max(RESID_MIN, RESID_FRAC * L)

    reason = REASON_OK
    if coverage < MIN_COVERAGE:
        reason = REASON_LOW_COVERAGE
    elif mean_strength < MIN_STRENGTH:
        reason = REASON_LOW_CONTRAST
    elif residual > resid_max:
        reason = REASON_NOT_SMOOTH
    elif bow > MAX_BOW_FRAC * max(L, 1.0):
        reason = REASON_TOO_BENT
    # 控制点贴画幅 = 拟合结果把照片边界当成了纸边（端点已在入口拦过一次）。
    elif near_frame(c1, W, H) or near_frame(c2, W, H):
        reason = REASON_EDGE_AT_FRAME

    strength_factor = float(np.clip(mean_strength / 40.0, 0.0, 1.0))
    resid_factor = float(np.clip(1.0 - 0.5 * residual / max(resid_max, 1e-6), 0.0, 1.0))
    confidence = float(np.clip(coverage * (0.45 + 0.55 * strength_factor) * resid_factor,
                               0.0, 1.0))
    usable = reason is REASON_OK and confidence >= MIN_CONFIDENCE
    # 拟合控制点跑到画幅外 = 这条边不可能是真的（Coons 也没法用它），照样退回直边种子。
    if usable:
        for p in (c1, c2):
            if not (0 <= p[0] <= W - 1 and 0 <= p[1] <= H - 1):
                usable = False
                reason = REASON_OUT_OF_FRAME
                break
    if not usable:
        c1, c2 = seed1, seed2
    return {
        "usable": usable,
        "source": "detected" if usable else "seed",
        "confidence": round(confidence, 3),
        "coverage": round(coverage, 3),
        "residual_px": round(residual, 2),
        "bow_px": round(bow, 2),
        "reason": reason,
        "c1": c1, "c2": c2, "straight": not usable,
    }


def detect(rgb, quad=None) -> dict:
    """自动识别四条边。→ curves / edges / 结论字段（结构见 capabilities/imagefix.py）。

    `quad`：预期四角（**原始照片像素**，TL/TR/BR/BL）。不给就整幅内缩 2%。
    """
    t0 = time.perf_counter()
    arr = np.asarray(rgb)
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise ValueError(f"需要 HxWx3 图像，收到 shape={arr.shape}")
    H, W = arr.shape[:2]
    q = (default_quad(W, H) if quad is None
         else np.asarray(quad, np.float32).reshape(4, 2))

    scale = min(1.0, WORK_LONG_SIDE / float(max(W, H)))
    small = arr if scale >= 1.0 else cv2.resize(
        arr, (max(1, int(round(W * scale))), max(1, int(round(H * scale)))),
        interpolation=cv2.INTER_AREA)
    gray = cv2.cvtColor(small, cv2.COLOR_RGB2GRAY)

    tl, tr, br, bl = q
    pairs = {"top": (tl, tr), "right": (tr, br), "bottom": (br, bl), "left": (bl, tl)}
    centroid = np.asarray(q, np.float32).mean(axis=0) * scale
    edges = {}
    curves = {}
    for key in EDGES:
        a, b = (np.asarray(v, np.float32) for v in pairs[key])
        res = _edge(a, b, gray, scale, (W, H), centroid)
        c1, c2 = res.pop("c1"), res.pop("c2")
        res.pop("straight", None)
        edges[key] = res
        curves[key] = [[float(a[0]), float(a[1])],
                       [float(c1[0]), float(c1[1])],
                       [float(c2[0]), float(c2[1])],
                       [float(b[0]), float(b[1])]]

    usable = [e["usable"] for e in edges.values()]
    count = int(sum(usable))
    confidences = [e["confidence"] for e in edges.values() if e["usable"]]
    reasons = [e["reason"] for e in edges.values() if e["reason"]]
    if count == 4:
        overall = None
    elif count == 0:
        overall = max(set(reasons), key=reasons.count) if reasons else REASON_LOW_COVERAGE
    else:
        overall = "PARTIAL"
    return {
        "curves": curves,
        "edges": edges,
        "usable": count == 4,
        "detected_edges": count,
        "confidence": round(float(np.mean(confidences)) if confidences else 0.0, 3),
        "reason": overall,
        "reasons": reasons,
        "quad": [[round(float(x), 2), round(float(y), 2)] for x, y in q],
        "image": {"width": int(W), "height": int(H)},
        "metrics": {
            "work_scale": round(scale, 3),
            "band_frac": BAND_FRAC,
            "min_coverage": MIN_COVERAGE,
            "min_strength": MIN_STRENGTH,
            "frame_margin_px": FRAME_MARGIN_PX,
            "edges": {k: {"coverage": e["coverage"], "confidence": e["confidence"],
                          "residual_px": e["residual_px"], "bow_px": e["bow_px"]}
                      for k, e in edges.items()},
        },
        "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1),
    }
