"""文本行拉直（无模型档）：靠页面里的文字行估计竖直位移场，再用 remap 拉平。

**为什么需要它**：四点单应只描述「平面→平面」的射影变换，弧面页被装订处压缩后，
文字行是**曲线**；哪怕四个角拖得再准，中间的行照样弯。UVDoc 能修，但默认包不带
torch/权重（§D-4），所以这一档用纯 numpy/cv2 的经典做法兜住大多数试卷页。

做法（不训练、不下载权重）：

1. 缩到长边 ≤900 估计（整页一次 ~30–80ms）；
2. 自适应二值 → 横向闭运算把同一行的字连成条 → 取「宽、扁」的连通域当文本行；
3. 每个文本行逐列求质心，减掉自身的**直线拟合**，得到该行的弯曲残差 r(x)；
4. 多行在每一列取中值 → 1D 平滑 → 得到位移场 dy(x)；
5. `remap` 时 `map_y = y + dy(x)`：行在 x 处偏低 dy，就从下方 dy 处取像素，
   写回后整行回到基线；
6. 质检：场幅太小 = 本来平直，不动；残差下降不足 30% = 判「收益不足」，不硬拉。

**它修什么、不修什么**：只修「行沿 x 方向上下弯」，不修横向压缩（装订处字距变窄）
与旋转；横向压缩留给手动曲边或以后的模型档。文字太少（照片、纯图、空白页）时
如实返回 `applied=False`，不猜。

坐标口径：入参是**已裁切/已校正的页面**（也可以是整帧，但整帧里没有文字时不会动它）。
"""

from __future__ import annotations

import time

import cv2
import numpy as np

EST_MAX_SIDE = 900          # 估计用的长边；拉直本身在原始分辨率上做
MIN_INK_RATIO = 0.004       # 墨迹占比低于它 = 这页基本没字，别硬检测
MIN_LINES = 3               # 少于 3 行文本，位移场不可信
MIN_LINE_WIDTH_FRAC = 0.18  # 一行至少占页宽 18%（排除零散字/页码）
MIN_LINE_H_FRAC = 0.004     # 行高下限（占页高）
MAX_LINE_H_FRAC = 0.09      # 行高上限：再高就是整块图/表格横线
MAX_SHIFT_FRAC = 0.06       # 位移上限（占页高）：超过这个量级不是「弯曲」是「裁错」
SMOOTH_FRAC = 0.05          # 平滑 sigma = 页宽 5%
MIN_APPLY_PX = 1.5          # 全场最大位移低于它 = 平直，不动
MIN_RESIDUAL_GAIN = 0.30    # 残差至少降 30% 才算真的拉直了


def _as_rgb(rgb) -> np.ndarray:
    a = np.asarray(rgb)
    if a.ndim != 3 or a.shape[2] != 3:
        raise ValueError(f"需要 HxWx3 图像，收到 shape={a.shape}")
    return a if a.dtype == np.uint8 else np.clip(a, 0, 255).astype(np.uint8)


def _not_applied(image: np.ndarray, reason: str, metrics: dict, ms: float) -> dict:
    return {"image": image, "applied": False, "reason": reason, "metrics": metrics,
            "ms": ms, "field": None}


def _smooth_1d(v: np.ndarray, sigma: float) -> np.ndarray:
    rad = max(1, int(round(3.0 * sigma)))
    x = np.arange(-rad, rad + 1, dtype=np.float32)
    k = np.exp(-0.5 * (x / max(sigma, 1e-3)) ** 2)
    k /= k.sum()
    return np.convolve(np.pad(v, rad, mode="edge"), k, mode="valid").astype(np.float32)


def _line_residuals(ink: np.ndarray, label: np.ndarray, cid: int,
                    x: int, y: int, w: int, h: int) -> dict | None:
    """从连通域里取一条文本行的弯曲残差（相对该行自身直线拟合）。"""
    pad = 1
    x0, y0 = max(0, x - pad), max(0, y - pad)
    x1, y1 = min(ink.shape[1], x + w + pad), min(ink.shape[0], y + h + pad)
    comp = (label[y0:y1, x0:x1] == cid) & (ink[y0:y1, x0:x1] > 0)
    if int(comp.sum()) < 30:
        return None
    counts = comp.sum(axis=0)
    used = counts >= 2
    if int(used.sum()) < max(6, int(w * 0.35)):
        return None
    rows = np.arange(y1 - y0, dtype=np.float32)[:, None]
    sums = (comp.astype(np.float32) * rows).sum(axis=0)
    xs = np.nonzero(used)[0]
    ys = sums[used] / counts[used] + y0
    # comp 是从 x0 起裁下来的子块，np.nonzero 给的是**局部列号**（0 基）。必须加回 x0
    # 才是整页列号：estimate() 把各行残差按 line["x"] 写进全宽 stack，若用局部列，
    # 起始列不同的行（缩进/短行）会整体左移 x0，跨行取中值得到的位移场就错了。
    # 斜率 a 对 x 平移不变（截距 b 会跟着变），所以 resid 数值不变、只有列坐标归位。
    xs_abs = (xs + x0).astype(np.float32)
    # 一行自身的倾斜（透视残留）不该被当成弯曲：先减掉直线拟合再取残差。
    a, b = np.polyfit(xs_abs, ys, 1)
    resid = (ys - (a * xs_abs + b)).astype(np.float32)
    # 斜率 a 同时就是这一行的全局倾斜（dy/dx，图像坐标 y 向下）：
    # 弯曲残差已经减掉它，但整页的「正文歪了多少」要单独留给几何段做直线修正。
    return {"x": xs_abs.astype(np.int32), "resid": resid, "slope": float(a)}


def estimate(rgb) -> dict:
    """估计竖直位移场（估计尺寸下的像素）。不返回整张图，方便单测与复用。"""
    t0 = time.perf_counter()
    arr = _as_rgb(rgb)
    H, W = arr.shape[:2]
    scale = min(1.0, EST_MAX_SIDE / float(max(H, W)))
    if scale < 1.0:
        small = cv2.resize(
            arr, (max(1, int(round(W * scale))), max(1, int(round(H * scale)))),
            interpolation=cv2.INTER_AREA)
    else:
        small = arr
    h, w = small.shape[:2]

    gray = cv2.cvtColor(small, cv2.COLOR_RGB2GRAY)
    block = max(15, (min(h, w) // 40) | 1)
    ink = cv2.adaptiveThreshold(gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
                                cv2.THRESH_BINARY_INV, block, 10)
    ink = cv2.morphologyEx(ink, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
    ink_ratio = float((ink > 0).mean())
    metrics = {"ink_ratio": round(ink_ratio, 4), "scale": round(scale, 4),
               "size": [int(w), int(h)]}
    if ink_ratio < MIN_INK_RATIO:
        return {"field": None, "metrics": metrics, "lines": 0,
                "skew_deg": None, "skew_mad_deg": None,
                "reason": f"页面几乎没有文字（墨迹 {ink_ratio:.2%}），文本行拉直不适用",
                "ms": round(time.perf_counter() - t0, 4)}

    kw = max(9, int(round(0.05 * w)))
    kw += (kw % 2 == 0)
    mask = cv2.morphologyEx(ink, cv2.MORPH_CLOSE, np.ones((1, kw), np.uint8))
    n, labels, stats, _ = cv2.connectedComponentsWithStats(mask, 8)

    lo_h = max(4, int(round(MIN_LINE_H_FRAC * h)))
    hi_h = max(lo_h + 1, int(round(MAX_LINE_H_FRAC * h)))
    lines = []
    for i in range(1, n):
        x, y, bw, bh, _area = (int(v) for v in stats[i])
        if bw < MIN_LINE_WIDTH_FRAC * w or bh < lo_h or bh > hi_h:
            continue
        got = _line_residuals(ink, labels, i, x, y, bw, bh)
        if got is not None:
            lines.append(got)

    # 整页倾斜：各行斜率取中位（不会被个别斜体/页码带跑），MAD 说明行与行是否一致。
    slopes = np.array([line["slope"] for line in lines], np.float32)
    if slopes.size:
        angles = np.degrees(np.arctan(slopes))
        skew_deg = float(np.median(angles))
        skew_mad = float(np.median(np.abs(angles - skew_deg)))
    else:
        skew_deg = skew_mad = None
    metrics.update({"skew_deg": None if skew_deg is None else round(skew_deg, 3),
                    "skew_mad_deg": None if skew_mad is None else round(skew_mad, 3)})

    if len(lines) < MIN_LINES:
        return {"field": None, "metrics": {**metrics, "line_count": len(lines)},
                "lines": len(lines),
                "skew_deg": skew_deg, "skew_mad_deg": skew_mad,
                "reason": f"可用文本行只有 {len(lines)} 行（至少 {MIN_LINES} 行），不猜位移场",
                "ms": round(time.perf_counter() - t0, 4)}

    stack = np.full((len(lines), w), np.nan, np.float32)
    for row, line in enumerate(lines):
        stack[row, line["x"]] = line["resid"]
    valid = np.isfinite(stack)
    cover = valid.sum(axis=0)
    field = np.full(w, np.nan, np.float32)
    ok = cover >= 2                                   # 至少两行覆盖才取中值，单行噪声太大
    if not ok.any():
        return {"field": None, "metrics": {**metrics, "line_count": len(lines)},
                "lines": len(lines), "reason": "文本行没有重叠列，估计不出位移场",
                "skew_deg": skew_deg, "skew_mad_deg": skew_mad,
                "ms": round(time.perf_counter() - t0, 4)}
    field[ok] = np.nanmedian(stack[:, ok], axis=0)
    idx = np.nonzero(ok)[0]
    field = np.interp(np.arange(w, dtype=np.float32), idx.astype(np.float32), field[idx])
    field = _smooth_1d(field, max(2.0, SMOOTH_FRAC * w))
    limit = MAX_SHIFT_FRAC * h
    field = np.clip(field, -limit, limit).astype(np.float32)

    before = float(np.nanmean(np.abs(stack)))
    after = float(np.nanmean(np.abs(stack - field[None, :])))
    shift = float(np.max(np.abs(field)))
    metrics.update({"line_count": len(lines),
                    "shift_px": round(shift / max(scale, 1e-6), 2),
                    "residual_before_px": round(before / max(scale, 1e-6), 2),
                    "residual_after_px": round(after / max(scale, 1e-6), 2)})
    return {"field": field, "metrics": metrics, "lines": len(lines),
            "skew_deg": skew_deg, "skew_mad_deg": skew_mad,
            "reason": None, "ms": round(time.perf_counter() - t0, 4)}


def _apply(rgb: np.ndarray, field: np.ndarray) -> np.ndarray:
    arr = _as_rgb(rgb)
    H, W = arr.shape[:2]
    small_w = len(field)
    if small_w != W:
        xs = np.linspace(0.0, W - 1.0, small_w, dtype=np.float32)
        field = np.interp(np.arange(W, dtype=np.float32), xs, field).astype(np.float32)
    dx_px = field * (W / float(small_w))              # 估计尺度 → 原分辨率
    map_x = np.broadcast_to(np.arange(W, dtype=np.float32)[None, :], (H, W)).copy()
    map_y = (np.arange(H, dtype=np.float32)[:, None] + dx_px[None, :]).astype(np.float32)
    return cv2.remap(arr, map_x, map_y, cv2.INTER_LINEAR,
                     borderMode=cv2.BORDER_REPLICATE)


def dewarp(rgb) -> dict:
    """对**已校正的页面**做文本行拉直。→ {image, applied, reason, metrics, ms}。"""
    arr = _as_rgb(rgb)
    est = estimate(arr)
    if est["field"] is None:
        return _not_applied(arr, est["reason"], est["metrics"], est["ms"])

    m = est["metrics"]
    shift_full = float(m.get("shift_px", 0.0))
    before = float(m.get("residual_before_px", 0.0))
    after = float(m.get("residual_after_px", 0.0))
    if shift_full < MIN_APPLY_PX:
        return _not_applied(arr, f"页面已基本平直（最大位移 {shift_full:.2f}px），跳过拉直",
                            m, est["ms"])
    gain = 1.0 - (after / max(before, 1e-6))
    if gain < MIN_RESIDUAL_GAIN:
        return _not_applied(
            arr,
            f"拉直收益不足（行残差 {before:.2f}→{after:.2f}px，只降 {gain:.0%}），"
            "不硬拉；可用手动曲边修正", m, est["ms"])
    out = _apply(arr, est["field"])
    return {"image": out, "applied": True,
            "reason": (f"文本行拉直已应用（{m['line_count']} 行，最大位移 {shift_full:.2f}px，"
                       f"行残差 {before:.2f}→{after:.2f}px）"),
            "metrics": {**m, "residual_gain": round(gain, 3)},
            "ms": est["ms"], "field": est["field"]}


def describe() -> dict:
    return {"ready": True, "model": None,
            "note": "无模型经典档：文本行质心 → 弯曲残差 → 竖直位移场 → remap"}
