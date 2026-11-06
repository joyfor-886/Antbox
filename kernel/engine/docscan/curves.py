"""手动曲边拉直：四条边界曲线 → Coons 映射 → A4。

用于「斜拍 + 页边本身是弧线」的硬样本：四点单应只有 8 个自由度，走不出曲线边界；
人工把四条边贴到纸页/内容边界后，这里把这块曲面摊平成矩形。

输入约定（与网页曲边编辑器一致，坐标是**原图像素**）：

    top    左上 → 右上
    right  右上 → 右下
    bottom 右下 → 左下
    left   左下 → 左上

每条边给 2 个点 = 直线；给 3 个点 = 过中点的二次曲线（起点/弯点/终点）；
给 4 个点 = **三次贝塞尔**（起点/控制点1/控制点2/终点）；给更多点 = 折线（按弧长重采样）。
三次贝塞尔对应网页上「每边 2 个控制手柄 + 两端固定角点」的 8 手柄方案：
8 个自由度足够贴合书本装订处的 S 形弧度，且每个手柄只影响一条边。

所有映射用 `cv2.remap`，不训练、不依赖权重。

与 `geometry.rectify` 的差别：手动曲边**不做 2mm 安全边外扩**——边界是用户亲眼
贴出来的，再外扩会带进画面外的东西；输出直接铺满成品（`margin_px = 0`），
默认按纸的真实比例出图（`paper="auto"`），A4 只留给导出/打印的版面。
"""

from __future__ import annotations

import time

import cv2
import numpy as np

#: 曲线重采样点数（四条边共用），够表达书本装订处的弧度
CURVE_SAMPLES = 48
#: 映射图先在长边 ≤720 上算，再放大到输出尺寸；Coons 是低频谱场，不会因此丢细节
MAP_MAX_SIDE = 720
#: `auto` 输出尺寸的长边区间：太小的照片放大到能看清，太大的照片别撑爆内存
AUTO_LONG_MIN, AUTO_LONG_MAX = 1000, 4000
#: 输出尺寸档：auto = 保持纸的真实比例；a4 = 旧行为
PAPERS = ("auto", "a4")


def _as_rgb(rgb) -> np.ndarray:
    a = np.asarray(rgb)
    if a.ndim != 3 or a.shape[2] != 3:
        raise ValueError(f"需要 HxWx3 图像，收到 shape={a.shape}")
    return a if a.dtype == np.uint8 else np.clip(a, 0, 255).astype(np.uint8)


def _through_mid(p0: np.ndarray, mid: np.ndarray, p2: np.ndarray, n: int) -> np.ndarray:
    """二次曲线：t=0.5 时正好经过 mid（控制点 = 2M - (P0+P2)/2）。"""
    ctrl = 2.0 * mid - (p0 + p2) / 2.0
    t = np.linspace(0.0, 1.0, n, dtype=np.float32)[:, None]
    return ((1 - t) ** 2) * p0 + (2 * (1 - t) * t) * ctrl + (t ** 2) * p2


def _cubic(p0: np.ndarray, c1: np.ndarray, c2: np.ndarray, p3: np.ndarray, n: int) -> np.ndarray:
    """三次贝塞尔：两端角点固定，两个控制点就是界面上的 8 个手柄。"""
    t = np.linspace(0.0, 1.0, n, dtype=np.float32)[:, None]
    u = 1.0 - t
    return (u ** 3) * p0 + (3 * u ** 2 * t) * c1 + (3 * u * t ** 2) * c2 + (t ** 3) * p3


def _resample(points: np.ndarray, n: int) -> np.ndarray:
    p = np.asarray(points, np.float32)
    if p.shape[0] == 2:
        return np.stack([np.linspace(p[0][0], p[1][0], n), np.linspace(p[0][1], p[1][1], n)], 1)
    if p.shape[0] == 3:
        return _through_mid(p[0], p[1], p[2], n)
    if p.shape[0] == 4:
        return _cubic(p[0], p[1], p[2], p[3], n)
    d = np.r_[0.0, np.cumsum(np.linalg.norm(np.diff(p, axis=0), axis=1))]
    if d[-1] < 1e-6:
        return np.repeat(p[:1], n, axis=0)
    u = np.linspace(0.0, d[-1], n)
    return np.column_stack([np.interp(u, d, p[:, 0]), np.interp(u, d, p[:, 1])]).astype(np.float32)


def _corners(curves: dict) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    tl = np.asarray(curves["top"], np.float32)[0]
    tr = np.asarray(curves["top"], np.float32)[-1]
    br = np.asarray(curves["right"], np.float32)[-1]
    bl = np.asarray(curves["left"], np.float32)[0]
    return tl, tr, br, bl


def _arc_length(points, n: int = 65) -> float:
    """一条边界曲线摊平后的真实像素长度（按重采样后的折线量）。"""
    p = _resample(np.asarray(points, np.float32), n)
    return float(np.linalg.norm(np.diff(p, axis=0), axis=1).sum())


def out_size(curves: dict, paper: str = "auto") -> tuple[int, int]:
    """输出尺寸（w, h）。

    `auto`（默认）：按四条边摊平后的真实像素长度取长边（夹 1000–4000），
    宽高比完全跟随纸本身 —— 长条小票、非 A4 纸张不会再被强行拉成 A4 比例。
    `a4`：旧行为，按外接框朝向给 2480×3508 / 3508×2480（导出排版才是 A4）。
    """
    from kernel.engine.docscan import geometry

    if paper == "a4":
        pts = np.concatenate([np.asarray(curves[k], np.float32) for k in
                              ("top", "right", "bottom", "left")])
        bw = float(pts[:, 0].max() - pts[:, 0].min())
        bh = float(pts[:, 1].max() - pts[:, 1].min())
        short_side, long_side = geometry.A4_PORTRAIT
        return (short_side, long_side) if bh >= bw else (long_side, short_side)
    if paper != "auto":
        raise ValueError(f"paper 只有 'auto' / 'a4'，收到 {paper!r}")

    w = max(2.0, (_arc_length(curves["top"]) + _arc_length(curves["bottom"])) / 2.0)
    h = max(2.0, (_arc_length(curves["left"]) + _arc_length(curves["right"])) / 2.0)
    scale = float(np.clip(max(w, h), AUTO_LONG_MIN, AUTO_LONG_MAX)) / max(w, h)
    return max(2, int(round(w * scale))), max(2, int(round(h * scale)))


def warp(rgb, curves: dict, paper: str = "auto") -> dict:
    """四条边界 → 摊平成品（默认保持纸的真实比例）。"""
    t0 = time.perf_counter()
    arr = _as_rgb(rgb)
    H, W = arr.shape[:2]
    n = CURVE_SAMPLES + 1
    T = _resample(curves["top"], n)                 # TL→TR
    R = _resample(curves["right"], n)               # TR→BR
    B = _resample(curves["bottom"], n)[::-1]        # 传进来 BR→BL，翻成 BL→BR
    L = _resample(curves["left"], n)[::-1]          # 传进来 BL→TL，翻成 TL→BL
    tl, tr, br, bl = _corners(curves)

    ow, oh = out_size(curves, paper)
    k = min(1.0, MAP_MAX_SIDE / float(max(ow, oh)))
    mw, mh = max(2, int(round(ow * k))), max(2, int(round(oh * k)))
    u = np.linspace(0.0, 1.0, mw, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, mh, dtype=np.float32)[:, None]

    sx = np.linspace(0.0, 1.0, n, dtype=np.float32)
    Tx, Ty = np.interp(u[0], sx, T[:, 0]), np.interp(u[0], sx, T[:, 1])
    Bx, By = np.interp(u[0], sx, B[:, 0]), np.interp(u[0], sx, B[:, 1])
    Lx, Ly = np.interp(v[:, 0], sx, L[:, 0]), np.interp(v[:, 0], sx, L[:, 1])
    Rx, Ry = np.interp(v[:, 0], sx, R[:, 0]), np.interp(v[:, 0], sx, R[:, 1])

    uu = np.broadcast_to(u, (mh, mw))
    vv = np.broadcast_to(v, (mh, mw))
    bil = ((1 - uu)[:, :, None] * (1 - vv)[:, :, None] * tl[None, None, :]
           + uu[:, :, None] * (1 - vv)[:, :, None] * tr[None, None, :]
           + uu[:, :, None] * vv[:, :, None] * br[None, None, :]
           + (1 - uu)[:, :, None] * vv[:, :, None] * bl[None, None, :])
    map_x = ((1 - vv) * Tx[None, :] + vv * Bx[None, :]
             + (1 - uu) * Lx[:, None] + uu * Rx[:, None] - bil[:, :, 0]).astype(np.float32)
    map_y = ((1 - vv) * Ty[None, :] + vv * By[None, :]
             + (1 - uu) * Ly[:, None] + uu * Ry[:, None] - bil[:, :, 1]).astype(np.float32)

    if (mw, mh) != (ow, oh):
        map_x = cv2.resize(map_x, (ow, oh), interpolation=cv2.INTER_LINEAR)
        map_y = cv2.resize(map_y, (ow, oh), interpolation=cv2.INTER_LINEAR)
    out = cv2.remap(arr, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)

    # 弯曲幅度：中点离两端连线的距离，用来告诉界面「这条边到底弯了多少」
    bows = []
    for key in ("top", "right", "bottom", "left"):
        p = np.asarray(curves[key], np.float32)
        if p.shape[0] == 4:
            # 三次贝塞尔 t=0.5 处的落点：(P0 + 3C1 + 3C2 + P3) / 8
            mid = (p[0] + 3.0 * p[1] + 3.0 * p[2] + p[3]) / 8.0
            chord = p[3] - p[0]
            norm = float(np.linalg.norm(chord))
            if norm > 1e-6:
                rel = mid - p[0]
                d = abs(float(chord[0] * rel[1] - chord[1] * rel[0])) / norm
                bows.append(round(d, 2))
        elif p.shape[0] == 3:
            chord = p[2] - p[0]
            norm = float(np.linalg.norm(chord))
            if norm > 1e-6:
                rel = p[1] - p[0]
                d = abs(float(chord[0] * rel[1] - chord[1] * rel[0])) / norm
                bows.append(round(d, 2))
    return {"image": out, "width": ow, "height": oh, "applied": True,
            "reason": f"手动曲边已应用（输出 {ow}x{oh}）",
            "metrics": {"max_bow_px": max(bows) if bows else 0.0,
                        "source": [int(W), int(H)]},
            "ms": round((time.perf_counter() - t0) * 1000.0, 1)}


def describe() -> dict:
    return {"ready": True, "model": None,
            "note": "Coons 曲边：四条边界直接映射成成品（默认保持纸的真实比例），无模型、无权重"}
