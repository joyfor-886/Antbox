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

所有映射用 `cv2.remap`。默认只用几何（不训练、不依赖权重）；`warp_grid` 是可选的
模型基底：UVDoc 在原图上给出粗网格，再把四条人工边界作为狄利克雷约束贴上去。
**只有用户已经贴出纸边时才允许整帧推理**——边界把背景排除在采样区外，不会出现
「整帧 UVDoc 把背景一起拉歪」的问题。

与 `geometry.rectify` 的差别：手动曲边**不做 2mm 安全边外扩**——边界是用户亲眼
贴出来的，再外扩会带进画面外的东西；输出直接铺满成品（`margin_px = 0`）。
`paper="auto"` 时几何档按纸的四边长度出图，`warp_grid` 档跟随原图画幅；A4 只留给
导出/打印的版面。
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
#: 折痕档：最多几条、修正带占长边的比例
MAX_FOLDS = 4
FOLD_BAND_FRAC = 0.03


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


def _resample_arc(points, n: int) -> np.ndarray:
    """按弧长均匀采样，避免折线角点附近被参数采样挤成一团。"""
    dense = _resample(np.asarray(points, np.float32), max(400, n * 4))
    d = np.r_[0.0, np.cumsum(np.linalg.norm(np.diff(dense, axis=0), axis=1))]
    if d[-1] < 1e-6:
        return np.repeat(dense[:1], n, axis=0)
    at = np.linspace(0.0, d[-1], n)
    return np.column_stack([np.interp(at, d, dense[:, 0]),
                            np.interp(at, d, dense[:, 1])]).astype(np.float32)


def _max_bow_px(curves: dict) -> float:
    bows = []
    for key in ("top", "right", "bottom", "left"):
        p = np.asarray(curves[key], np.float32)
        if p.shape[0] == 4:
            # 三次贝塞尔 t=0.5 处的落点：(P0 + 3C1 + 3C2 + P3) / 8
            mid = (p[0] + 3.0 * p[1] + 3.0 * p[2] + p[3]) / 8.0
        elif p.shape[0] == 3:
            mid = p[1]
        else:
            continue
        chord = p[-1] - p[0]
        norm = float(np.linalg.norm(chord))
        if norm > 1e-6:
            rel = mid - p[0]
            bows.append(abs(float(chord[0] * rel[1] - chord[1] * rel[0])) / norm)
    return max(bows) if bows else 0.0


def out_size(curves: dict, paper: str = "auto") -> tuple[int, int]:
    """输出尺寸（w, h）。

    `auto`（默认）：按四条边摊平后的真实像素长度取长边（夹 1000–4000），
    宽高比完全跟随纸本身 —— 长条小票、非 A4 纸张不会再被强行拉成 A4 比例。
    `a4`：旧行为，按外接框朝向给 2480×3508 / 3508×2480（导出排版才是 A4）。
    """
    from kernel.engine.imagefix import geometry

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
    """透视单应基底 + 曲边/折痕残差场：直边时 100% 等价 PS 透视裁剪，曲边时四边像素严格守恒。"""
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

    # 1. PS 透视裁剪基底：由四角求 3D 透视单应性矩阵 H(u, v)
    dst_rect = np.array([[0.0, 0.0], [mw - 1.0, 0.0], [mw - 1.0, mh - 1.0], [0.0, mh - 1.0]], np.float32)
    src_quad = np.array([tl, tr, br, bl], np.float32)
    H_mat = cv2.getPerspectiveTransform(dst_rect, src_quad)
    gx, gy = np.meshgrid(np.arange(mw, dtype=np.float32), np.arange(mh, dtype=np.float32))
    pts_dst = np.stack([gx, gy], axis=2).reshape(1, -1, 2)
    pts_h = cv2.perspectiveTransform(pts_dst, H_mat).reshape(mh, mw, 2)
    Hx, Hy = pts_h[:, :, 0], pts_h[:, :, 1]

    # 2. 按透视弦长比例采样四条曲边，计算相对于透视直边的残差 Δ(u, v)
    def _proj_frac(edge_h: np.ndarray, p0: np.ndarray, p1: np.ndarray) -> np.ndarray:
        chord = p1 - p0
        denom = max(float(np.dot(chord, chord)), 1e-6)
        return np.clip(((edge_h - p0[None, :]) @ chord) / denom, 0.0, 1.0).astype(np.float32)

    sx = np.linspace(0.0, 1.0, n, dtype=np.float32)
    s_t = _proj_frac(pts_h[0, :, :], tl, tr)
    s_b = _proj_frac(pts_h[-1, :, :], bl, br)
    s_l = _proj_frac(pts_h[:, 0, :], tl, bl)
    s_r = _proj_frac(pts_h[:, -1, :], tr, br)

    dTx = np.interp(s_t, sx, T[:, 0]) - Hx[0, :]
    dTy = np.interp(s_t, sx, T[:, 1]) - Hy[0, :]
    dBx = np.interp(s_b, sx, B[:, 0]) - Hx[-1, :]
    dBy = np.interp(s_b, sx, B[:, 1]) - Hy[-1, :]
    dLx = np.interp(s_l, sx, L[:, 0]) - Hx[:, 0]
    dLy = np.interp(s_l, sx, L[:, 1]) - Hy[:, 0]
    dRx = np.interp(s_r, sx, R[:, 0]) - Hx[:, -1]
    dRy = np.interp(s_r, sx, R[:, 1]) - Hy[:, -1]

    u = np.linspace(0.0, 1.0, mw, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, mh, dtype=np.float32)[:, None]
    dX = (1.0 - v) * dTx[None, :] + v * dBx[None, :] + (1.0 - u) * dLx[:, None] + u * dRx[:, None]
    dY = (1.0 - v) * dTy[None, :] + v * dBy[None, :] + (1.0 - u) * dLy[:, None] + u * dRy[:, None]

    map_x = (Hx + dX).astype(np.float32)
    map_y = (Hy + dY).astype(np.float32)

    if (mw, mh) != (ow, oh):
        map_x = cv2.resize(map_x, (ow, oh), interpolation=cv2.INTER_LINEAR)
        map_y = cv2.resize(map_y, (ow, oh), interpolation=cv2.INTER_LINEAR)
    out = cv2.remap(arr, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)

    return {"image": out, "width": ow, "height": oh, "applied": True,
            "reason": f"手动曲边已应用（输出 {ow}x{oh}）",
            "metrics": {"max_bow_px": _max_bow_px(curves),
                        "source": [int(W), int(H)]},
            "ms": round((time.perf_counter() - t0) * 1000.0, 1)}


def _grid_out_size(W: int, H: int, curves: dict, paper: str) -> tuple[int, int]:
    if paper == "a4":
        return out_size(curves, paper)
    if paper != "auto":
        raise ValueError(f"paper 只有 'auto' / 'a4'，收到 {paper!r}")
    scale = float(np.clip(max(W, H), AUTO_LONG_MIN, AUTO_LONG_MAX)) / max(W, H)
    return max(2, int(round(W * scale))), max(2, int(round(H * scale)))


def _grid_warp(rgb, curves: dict, grid: np.ndarray, paper: str = "auto"):
    """返回 `(source, map_x, map_y, result)`：折痕档要拿同一张映射继续做窄带修正。"""
    t0 = time.perf_counter()
    from kernel.engine.imagefix import geometry

    arr = _as_rgb(rgb)
    H, W = arr.shape[:2]
    ow, oh = _grid_out_size(W, H, curves, paper)
    k = min(1.0, MAP_MAX_SIDE / float(max(ow, oh)))
    mw, mh = max(2, int(round(ow * k))), max(2, int(round(oh * k)))

    up = geometry.upsample_align_corners(grid, mh, mw)
    bx = ((up[0] + 1.0) * 0.5 * (W - 1)).astype(np.float32)
    by = ((up[1] + 1.0) * 0.5 * (H - 1)).astype(np.float32)
    base_top = np.stack([bx[0], by[0]], 1)
    base_bottom = np.stack([bx[-1], by[-1]], 1)
    base_left = np.stack([bx[:, 0], by[:, 0]], 1)
    base_right = np.stack([bx[:, -1], by[:, -1]], 1)

    top = _resample_arc(curves["top"], mw)
    bottom = _resample_arc(curves["bottom"], mw)[::-1]
    left = _resample_arc(curves["left"], mh)[::-1]
    right = _resample_arc(curves["right"], mh)
    tl, tr, br, bl = _corners(curves)
    d_tl, d_tr = tl - base_top[0], tr - base_top[-1]
    d_bl, d_br = bl - base_bottom[0], br - base_bottom[-1]

    dt, db = top - base_top, bottom - base_bottom
    dl, dr = left - base_left, right - base_right
    u = np.linspace(0.0, 1.0, mw, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, mh, dtype=np.float32)[:, None]
    rx = ((1.0 - v) * dt[None, :, 0] + v * db[None, :, 0]
          + (1.0 - u) * dl[:, None, 0] + u * dr[:, None, 0])
    ry = ((1.0 - v) * dt[None, :, 1] + v * db[None, :, 1]
          + (1.0 - u) * dl[:, None, 1] + u * dr[:, None, 1])
    rx -= ((1.0 - u) * (1.0 - v) * d_tl[0] + u * (1.0 - v) * d_tr[0]
           + (1.0 - u) * v * d_bl[0] + u * v * d_br[0])
    ry -= ((1.0 - u) * (1.0 - v) * d_tl[1] + u * (1.0 - v) * d_tr[1]
           + (1.0 - u) * v * d_bl[1] + u * v * d_br[1])
    map_x = (bx + rx).astype(np.float32)
    map_y = (by + ry).astype(np.float32)

    if (mw, mh) != (ow, oh):
        map_x = cv2.resize(map_x, (ow, oh), interpolation=cv2.INTER_LINEAR)
        map_y = cv2.resize(map_y, (ow, oh), interpolation=cv2.INTER_LINEAR)
    out = cv2.remap(arr, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    correction = np.concatenate([np.linalg.norm(dt, axis=1), np.linalg.norm(db, axis=1),
                                 np.linalg.norm(dl, axis=1), np.linalg.norm(dr, axis=1)])
    result = {"image": out, "width": ow, "height": oh, "applied": True,
              "reason": f"三维网格 + 人工曲边已应用（输出 {ow}x{oh}）",
              "metrics": {"max_bow_px": _max_bow_px(curves),
                          "source": [int(W), int(H)], "base": "uvdoc",
                          "grid_correction_px": round(float(correction.mean()), 2)},
              "ms": round((time.perf_counter() - t0) * 1000.0, 1)}
    return arr, map_x, map_y, result


def warp_grid(rgb, curves: dict, grid: np.ndarray, paper: str = "auto") -> dict:
    """UVDoc 原图网格作基底 + 人工四边的狄利克雷约束。

    官方 UVDoc 推理把整页映射到画幅矩形；先裁边再送模型会丢掉折叠/透视的空间上下文，
    折页和小票会被压成错误的宽高比。这里改为在**原图**上取 `grid`，只把用户贴出的
    四条边界作为硬约束拉过去，内部保留模型的曲面展平。
    """
    return _grid_warp(rgb, curves, grid, paper)[3]


class FoldError(ValueError):
    """折痕线无法参与分片展开：方向不一致、没横跨纸面或分片顺序打结。"""


def _polyline_intersect(poly, p, q):
    poly = np.asarray(poly, np.float32)
    p = np.asarray(p, np.float32)
    q = np.asarray(q, np.float32)
    d = q - p
    best = None
    for a, b in zip(poly[:-1], poly[1:]):
        e = b - a
        den = d[0] * e[1] - d[1] * e[0]
        if abs(den) < 1e-8:
            continue
        w = a - p
        t = (w[0] * e[1] - w[1] * e[0]) / den
        u = (w[0] * d[1] - w[1] * d[0]) / den
        if -0.1 <= t <= 1.1 and -0.01 <= u <= 1.01:
            pt = p + t * d
            if best is None or t < best[0]:
                best = (float(t), pt)
    return None if best is None else best[1]


def _fold_orientation(folds) -> str:
    axes = []
    for a, b in folds:
        dx, dy = abs(float(b[0] - a[0])), abs(float(b[1] - a[1]))
        if max(dx, dy) < 1e-6:
            raise FoldError("折痕线长度为 0")
        axes.append("h" if dx >= dy else "v")
    if len(set(axes)) > 1:
        raise FoldError("当前只支持同一方向的多条平行折痕；横竖混合先按普通曲面展开")
    return axes[0]


def _fold_curve_in_output(mx: np.ndarray, my: np.ndarray, fold, axis: str):
    H, W = mx.shape
    a, b = (np.asarray(p, np.float32) for p in fold)
    dx, dy = float(b[0] - a[0]), float(b[1] - a[1])
    length = max(float(np.hypot(dx, dy)), 1e-6)
    tol = max(8.0, 0.02 * max(W, H))
    step = max(2, (W if axis == "h" else H) // 200)
    if axis == "h":
        xs, ys = [], []
        for x in range(step // 2, W, step):
            sx, sy = mx[:, x], my[:, x]
            dist = np.abs((sx - a[0]) * dy - (sy - a[1]) * dx) / length
            y = int(np.argmin(dist))
            if dist[y] <= tol:
                xs.append(x)
                ys.append(y)
        if len(xs) < max(8, (W // step) // 3):
            raise FoldError("折痕线没有横跨纸面，找不到完整的分片路径")
        curve = np.interp(np.arange(W), np.asarray(xs), np.asarray(ys, float))
    else:
        xs, ys = [], []
        for y in range(step // 2, H, step):
            sx, sy = mx[y, :], my[y, :]
            dist = np.abs((sx - a[0]) * dy - (sy - a[1]) * dx) / length
            x = int(np.argmin(dist))
            if dist[x] <= tol:
                xs.append(x)
                ys.append(y)
        if len(ys) < max(8, (H // step) // 3):
            raise FoldError("折痕线没有纵贯纸面，找不到完整的分片路径")
        curve = np.interp(np.arange(H), np.asarray(ys), np.asarray(xs, float))
    win = min(31, max(3, (len(curve) // 20) * 2 + 1))
    curve = np.convolve(np.pad(curve, (win // 2, win // 2), mode="edge"),
                        np.ones(win) / win, "valid")
    return curve.astype(np.float32), float(np.median(curve))


def _fold_splits(mx, my, folds, axis: str):
    rows = []
    for fold in folds:
        curve, median = _fold_curve_in_output(mx, my, fold, axis)
        rows.append((fold, median, curve))
    key = (lambda row: (row[0][0][1] + row[0][1][1]) * 0.5) if axis == "h" \
        else (lambda row: (row[0][0][0] + row[0][1][0]) * 0.5)
    rows.sort(key=key)
    targets = [row[1] for row in rows]
    span = mx.shape[0] if axis == "h" else mx.shape[1]
    if any(t < span * 0.05 or t > span * 0.95 for t in targets):
        raise FoldError("折痕线落在纸边附近，分片没有意义")
    if any(targets[i] >= targets[i + 1] for i in range(len(targets) - 1)):
        raise FoldError("多条折痕在展开图上交叉，无法分片")
    if any(targets[i + 1] - targets[i] < span * 0.03 for i in range(len(targets) - 1)):
        raise FoldError("两条折痕离得太近，分片宽度不足")
    return rows, targets


def _fold_panels(curves: dict, folds, axis: str, W: int, H: int, targets):
    tl, tr, br, bl = _corners(curves)
    left = _resample(curves["left"], 600)
    right = _resample(curves["right"], 600)
    top = _resample(curves["top"], 600)
    bottom = _resample(curves["bottom"], 600)[::-1]
    panels, rects = [], []
    if axis == "h":
        rows = []
        for a, b in folds:
            p = a - 2.0 * (b - a)
            q = b + 2.0 * (b - a)
            fl, fr = _polyline_intersect(left, p, q), _polyline_intersect(right, p, q)
            if fl is None or fr is None:
                raise FoldError("折痕线没有同时碰到左右纸边")
            rows.append((fl, fr))
        prev_l, prev_r = tl, tr
        for fl, fr in rows:
            panels.append([prev_l, prev_r, fr, fl])
            prev_l, prev_r = fl, fr
        panels.append([prev_l, prev_r, br, bl])
        edges = [0.0] + list(targets) + [float(H)]
        for i in range(len(panels)):
            y0, y1 = edges[i], edges[i + 1]
            rects.append([(0.0, y0), (float(W - 1), y0),
                          (float(W - 1), y1), (0.0, y1)])
    else:
        cols = []
        for a, b in folds:
            p = a - 2.0 * (b - a)
            q = b + 2.0 * (b - a)
            ft, fb = _polyline_intersect(top, p, q), _polyline_intersect(bottom, p, q)
            if ft is None or fb is None:
                raise FoldError("折痕线没有同时碰到上下纸边")
            cols.append((ft, fb))
        prev_t, prev_b = tl, bl
        for ft, fb in cols:
            panels.append([prev_t, ft, fb, prev_b])
            prev_t, prev_b = ft, fb
        panels.append([prev_t, tr, br, prev_b])
        edges = [0.0] + list(targets) + [float(W)]
        for i in range(len(panels)):
            x0, x1 = edges[i], edges[i + 1]
            rects.append([(x0, 0.0), (x1, 0.0),
                          (x1, float(H - 1)), (x0, float(H - 1))])
    return panels, rects


def _piecewise_maps(W: int, H: int, panels, rects):
    map_x = np.zeros((H, W), np.float32)
    map_y = np.zeros((H, W), np.float32)
    for src, dst in zip(panels, rects):
        src, dst = np.asarray(src, np.float32), np.asarray(dst, np.float32)
        try:
            inv = np.linalg.inv(cv2.getPerspectiveTransform(src, dst))
        except (cv2.error, np.linalg.LinAlgError) as ex:
            raise FoldError("分片单应不可逆") from ex
        x0 = max(0, int(np.floor(dst[:, 0].min())))
        x1 = min(W, int(np.ceil(dst[:, 0].max())) + 1)
        y0 = max(0, int(np.floor(dst[:, 1].min())))
        y1 = min(H, int(np.ceil(dst[:, 1].max())) + 1)
        xs, ys = np.arange(x0, x1, dtype=np.float32), np.arange(y0, y1, dtype=np.float32)
        gx, gy = np.meshgrid(xs, ys)
        roi = np.stack([gx.ravel(), gy.ravel()], 1).reshape(1, -1, 2).astype(np.float32)
        mapped = cv2.perspectiveTransform(roi, inv.astype(np.float64)).reshape(-1, 2)
        map_x[y0:y1, x0:x1] = mapped[:, 0].reshape(len(ys), len(xs))
        map_y[y0:y1, x0:x1] = mapped[:, 1].reshape(len(ys), len(xs))
    return map_x, map_y


def warp_grid_folds(rgb, curves: dict, grid: np.ndarray, folds, paper: str = "auto") -> dict:
    """曲边 + UVDoc 网格 + 人工折痕线：只在折痕附近换成片单应，远处保留模型展平。"""
    if not folds:
        return warp_grid(rgb, curves, grid, paper)
    if len(folds) > MAX_FOLDS:
        raise FoldError(f"折痕最多 {MAX_FOLDS} 条")
    arr, map_x, map_y, result = _grid_warp(rgb, curves, grid, paper)
    try:
        folds = [np.asarray(f, np.float32) for f in folds]
        axis = _fold_orientation(folds)
        rows, targets = _fold_splits(map_x, map_y, folds, axis)
        panels, rects = _fold_panels(curves, [row[0] for row in rows], axis,
                                     result["width"], result["height"], targets)
        px, py = _piecewise_maps(result["width"], result["height"], panels, rects)
        H, W = map_x.shape
        if axis == "h":
            dist = np.min(np.abs(np.arange(H, dtype=np.float32)[:, None]
                                 - np.asarray(targets, np.float32)[None, :]), axis=1)[:, None]
            sigma = max(8.0, FOLD_BAND_FRAC * H)
        else:
            dist = np.min(np.abs(np.arange(W, dtype=np.float32)[None, :]
                                 - np.asarray(targets, np.float32)[:, None]), axis=0)[None, :]
            sigma = max(8.0, FOLD_BAND_FRAC * W)
        weight = np.exp(-0.5 * (dist / sigma) ** 2).astype(np.float32)
        bx = (1.0 - weight) * map_x + weight * px
        by = (1.0 - weight) * map_y + weight * py
        result["image"] = cv2.remap(arr, bx.astype(np.float32), by.astype(np.float32),
                                    cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        shift = float(np.mean([np.mean(np.abs(row[2] - row[1])) for row in rows]))
        result["reason"] = f"三维网格 + 折痕线已应用（输出 {result['width']}x{result['height']}）"
        result["metrics"] = {**result["metrics"], "base": "uvdoc+folds",
                             "folds": len(folds), "fold_axis": axis,
                             "fold_band_px": round(sigma, 1),
                             "fold_shift_px": round(shift, 2)}
        result["folds_applied"] = True
        result["fold_reason"] = None
    except (FoldError, cv2.error, np.linalg.LinAlgError) as ex:
        result["folds_applied"] = False
        result["fold_reason"] = str(ex) or "折痕线无法参与展开，已退回曲面展开"
    return result


def describe() -> dict:
    return {"ready": True, "model": None,
            "note": "曲边映射：几何档无权重即用；spatial 档可选原图 UVDoc 网格作基底，"
                    "折痕档只在折痕附近分片，缺模型时自动退回几何映射"}
