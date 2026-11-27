"""曲边吸附：以**用户当前曲线**为基线，在法线带内跑动态规划贴到真实纸边。

为什么需要这一层（P2-A）：`edgefit` 是在「角点连线」上找边，遇到卷边/弧边时只能给一个
平滑的三次贝塞尔，落到成品上常常整体偏在纸边外侧 5~15px（实测左右各带一条木桌背景）；
而让人去拖 8 个控制手柄是把算法该干的活推给了用户。这里换一种更朴素也更稳的做法：

* 先估纸色（四边形中间区域的 CIELAB 中位数），得到**与纸色的 ΔE 场**；
* 沿每条边的当前曲线采样，法线方向取 ±带内的候选偏移；
* 每个候选偏移的代价 = 「外侧不像纸、内侧像纸」的落差（ΔE 上下文对比）——
  这样**正文横线**（两侧都是纸）和**纸边**（一侧是桌子）天然被分开，不需要模型；
* 用一维动态规划在候选偏移上求一条最平滑的低代价路径（`λ·|Δ偏移|²` 压锯齿）；
* 把路径点做**鲁棒三次贝塞尔拟合**（残差 2×MAD 之外的锯齿点当离群点丢掉），
  两端仍固定在用户确认的角点上。

判据不达标（覆盖不足 / 响应太弱 / 拟合残差大 / 弯得离谱 / 控制点出画幅）的边
**原样保留用户曲线并如实标 applied=false**；四条边全失败时整体 `applied=false`。
不落产物、不依赖权重，完全离线。

坐标口径与 `dewarp_curves` / `edgefit` 一致：**原始照片像素**，边序
top 左上→右上、right 右上→右下、bottom 右下→左下、left 左下→左上。
"""

from __future__ import annotations

import time

import cv2
import numpy as np

from kernel.engine.imagefix import edgefit

#: 工作尺度：长边缩到这个值再算 ΔE 场；吸附精度仍按原图像素回写
WORK_LONG_SIDE = 900
#: 常规搜索带 = 边长 × 该系数（原始像素，夹在下面区间）
BAND_FRAC = 0.030
BAND_MIN, BAND_MAX = 16.0, 48.0
#: 端点贴着画幅时向外没有空间、且基线本身多半就错了：向内放宽去找真纸边
FRAME_BAND_FRAC = 0.14
FRAME_BAND_MIN, FRAME_BAND_MAX = 60.0, 320.0
#: DP 候选格数上限（超过就把步长放大，保证单边 DP ≤ 180×180）
DIFF_STEP_MAX = 180
#: 「外侧不像纸 / 内侧像纸」的对比窗口（工作像素）
CONTEXT_NEAR, CONTEXT_FAR = 3.0, 12.0
#: ΔE 归一化尺度（OpenCV 8bit Lab 单位；纸 vs 木桌约 100+，纸 vs 冷白约 28）
DE_SIGMA = 45.0
#: 一维 DP 的平滑权重：λ·|Δ偏移|²（每像素）
DP_SMOOTH = 0.06
#: 判定阈值
MIN_RESP = 0.18             # 路径上的平均边界响应下限
MIN_COVERAGE = 0.50         # 响应达标的采样占比
MIN_SAMPLES = 12
MAX_RESID_FRAC, MAX_RESID_MIN = 0.02, 2.5
MAX_BOW_FRAC = 0.12
MAX_SHIFT_FRAC = 0.20       # 路径整体偏离基线超过边长 20% = 跑飞了
#: 路径在两端离「角点」超过这个距离 = 角点本身给错了，这条边放开端点重拟合
ENDPOINT_SLACK_PX = 12.0

EDGES = edgefit.EDGES
REASON_OK = None

#: 「角点 → 相邻两条边」的端点对应（与 curves._corners 同口径）
_EDGE_KEYS = {"top": (0, 1), "right": (1, 2), "bottom": (2, 3), "left": (3, 0)}


def _work(rgb, long_side: int) -> tuple[np.ndarray, float]:
    arr = np.asarray(rgb)
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise ValueError(f"需要 HxWx3 图像，收到 shape={arr.shape}")
    H, W = arr.shape[:2]
    scale = min(1.0, float(long_side) / max(W, H))
    if scale >= 1.0:
        return arr, 1.0
    small = cv2.resize(arr, (max(1, int(round(W * scale))), max(1, int(round(H * scale)))),
                       interpolation=cv2.INTER_AREA)
    return small, scale


def _lab_median(lab: np.ndarray, mask: np.ndarray) -> np.ndarray | None:
    if mask.sum() < 80:
        return None
    return np.median(lab[mask > 0], axis=0).astype(np.float32)


def paper_lab(rgb, quad=None, long_side: int = WORK_LONG_SIDE) -> np.ndarray:
    """纸色估计：四边形**中间一半**区域的 Lab 中位数（`quad` = 原始像素；缺省取画面中部）。

    `long_side` 只影响估计尺度的精度取舍，返回的仍是 Lab 值本身。
    """
    arr, scale = _work(rgb, long_side)
    lab = cv2.cvtColor(arr, cv2.COLOR_RGB2LAB).astype(np.float32)
    H, W = lab.shape[:2]
    mask = np.zeros((H, W), np.uint8)
    if quad is not None:
        q = np.asarray(quad, np.float32).reshape(4, 2) * scale
        c = q.mean(axis=0)
        inner = c + (q - c) * 0.5                     # 中心 25% 面积，避开纸边与阴影过渡
        cv2.fillPoly(mask, [np.round(inner).astype(np.int32)], 1)
        got = _lab_median(lab, mask)
        if got is not None:
            return got
    mask[:] = 0
    mask[int(H * 0.3):int(H * 0.7), int(W * 0.3):int(W * 0.7)] = 1
    got = _lab_median(lab, mask)
    if got is not None:
        return got
    return np.median(lab.reshape(-1, 3), axis=0).astype(np.float32)


def lab_cost(rgb, paper_lab_color=None, quad=None,
             long_side: int = WORK_LONG_SIDE) -> tuple[np.ndarray, float]:
    """与纸色的 CIELAB ΔE 场（按 `DE_SIGMA` 归一化并夹 0~1）。→ (de, 工作尺度)

    `de` 越大越「不是纸」。纸边就是这张场上的台阶，正文墨迹也是台阶 ——
    真正的区分靠下一步的**内外上下文对比**，不是单看梯度。
    """
    arr, scale = _work(rgb, long_side)
    lab = cv2.cvtColor(arr, cv2.COLOR_RGB2LAB).astype(np.float32)
    p = np.asarray(paper_lab_color if paper_lab_color is not None
                   else paper_lab(arr, quad, long_side), np.float32)
    de = np.sqrt(((lab - p[None, None, :]) ** 2).sum(axis=2)) / DE_SIGMA
    return np.clip(de, 0.0, 1.0).astype(np.float32), scale


def _normals(base: np.ndarray) -> np.ndarray:
    """基线各点的单位法线；朝四角重心那一侧为「向内」（正偏移方向）。"""
    d = np.gradient(np.asarray(base, np.float32), axis=0)
    n = np.stack([-d[:, 1], d[:, 0]], 1)
    norm = np.linalg.norm(n, axis=1, keepdims=True)
    return n / np.maximum(norm, 1e-6)


def _room(p: np.ndarray, n: np.ndarray, W: int, H: int) -> float:
    dx = dy = np.inf
    if n[0] > 1e-6:
        dx = (W - 1 - p[0]) / n[0]
    elif n[0] < -1e-6:
        dx = p[0] / -n[0]
    if n[1] > 1e-6:
        dy = (H - 1 - p[1]) / n[1]
    elif n[1] < -1e-6:
        dy = p[1] / -n[1]
    return float(max(0.0, min(dx, dy)))


def _sample(field: np.ndarray, base: np.ndarray, n: np.ndarray,
            offsets: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """在 [N,K] 网格上取场值。→ (values[N,K], valid[N,K])"""
    H, W = field.shape[:2]
    coords = base[:, None, :] + offsets[None, :, None] * n[:, None, :]
    xs = coords[:, :, 0].astype(np.float32)
    ys = coords[:, :, 1].astype(np.float32)
    valid = (xs >= 0) & (xs <= W - 1) & (ys >= 0) & (ys <= H - 1)
    vals = cv2.remap(field, xs, ys, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    return vals.astype(np.float32), valid


def _response(de: np.ndarray, base: np.ndarray, n: np.ndarray,
              offsets: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """边界响应：外侧窗口平均 ΔE − 内侧窗口平均 ΔE。→ (resp[N,K], valid[N,K])

    只有「外侧不像纸、内侧像纸」的台阶才算边。正文横线两侧都是纸，响应≈0；
    纸边一侧是桌面、一侧是纸，响应≈1。
    """
    vals, valid = _sample(de, base, n, offsets)
    N, K = vals.shape
    step = float(offsets[1] - offsets[0]) if K > 1 else 1.0
    near = max(1, int(round(CONTEXT_NEAR / step)))
    far = max(near + 1, int(round(CONTEXT_FAR / step)))
    width = float(far - near)
    if K <= 2 * far:
        return np.zeros_like(vals), np.zeros(vals.shape, bool)

    c = np.concatenate([np.zeros((N, 1), np.float32), np.cumsum(vals, axis=1)], axis=1)
    k = np.arange(K)
    a_out, b_out = k - far, k - near
    a_in, b_in = k + near, k + far
    ok = (a_out >= 0) & (b_in <= K)
    bi_out = np.clip(b_out, 0, K)
    ai_out = np.clip(a_out, 0, K)
    bi_in = np.clip(b_in, 0, K)
    ai_in = np.clip(a_in, 0, K)
    out_mean = (c[:, bi_out] - c[:, ai_out]) / width
    in_mean = (c[:, bi_in] - c[:, ai_in]) / width
    resp = np.clip(out_mean - in_mean, 0.0, 1.0).astype(np.float32)
    ok = ok[None, :] & valid
    resp = np.where(ok, resp, 0.0)
    return resp, ok


def _local_lab_response(lab: np.ndarray, base: np.ndarray, n: np.ndarray,
                        offsets: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """局部双向 Lab 色差响应：||mean(Lab_out) - mean(Lab_in)|| / DE_SIGMA。

    不依赖整页中心纸色中位数，专治满版彩印折页/宣传单（纸心色彩丰富导致全局纸色失效）。
    正文横线两侧都是纸，||Lab_out - Lab_in|| ≈ 0；纸与桌面交界处色差显著。
    """
    H, W = lab.shape[:2]
    coords = base[:, None, :] + offsets[None, :, None] * n[:, None, :]
    xs = coords[:, :, 0].astype(np.float32)
    ys = coords[:, :, 1].astype(np.float32)
    valid = (xs >= 0) & (xs <= W - 1) & (ys >= 0) & (ys <= H - 1)
    vals = cv2.remap(lab, xs, ys, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE).astype(np.float32)
    N, K = vals.shape[:2]
    step = float(offsets[1] - offsets[0]) if K > 1 else 1.0
    near = max(1, int(round(CONTEXT_NEAR / step)))
    far = max(near + 1, int(round(CONTEXT_FAR / step)))
    width = float(far - near)
    if K <= 2 * far:
        return np.zeros((N, K), np.float32), np.zeros((N, K), bool)

    c = np.concatenate([np.zeros((N, 1, 3), np.float32), np.cumsum(vals, axis=1)], axis=1)
    k = np.arange(K)
    a_out, b_out = k - far, k - near
    a_in, b_in = k + near, k + far
    ok = (a_out >= 0) & (b_in <= K)
    out_mean = (c[:, np.clip(b_out, 0, K)] - c[:, np.clip(a_out, 0, K)]) / width
    in_mean = (c[:, np.clip(b_in, 0, K)] - c[:, np.clip(a_in, 0, K)]) / width
    diff = np.linalg.norm(out_mean - in_mean, axis=2) / DE_SIGMA
    resp = np.clip(diff, 0.0, 1.0).astype(np.float32)
    ok = ok[None, :] & valid
    return np.where(ok, resp, 0.0), ok


def _paths(resp: np.ndarray, valid: np.ndarray, offsets: np.ndarray) -> np.ndarray:
    """一维动态规划：在候选偏移上找总代价最低且相邻平滑的路径（返回各采样点的格号）。"""
    N, K = resp.shape
    cost = np.where(valid, 1.0 - resp, 1.0).astype(np.float32)
    dp = np.empty((N, K), np.float32)
    arg = np.zeros((N, K), np.int32)
    dp[0] = cost[0]
    if K > 1:
        gapsq = (offsets[:, None] - offsets[None, :]) ** 2
        smooth = (DP_SMOOTH * gapsq).astype(np.float32)
        for i in range(1, N):
            mat = dp[i - 1][:, None] + smooth
            arg[i] = np.argmin(mat, axis=0)
            dp[i] = cost[i] + mat.min(axis=0)
    idx = np.zeros(N, np.int32)
    idx[-1] = int(np.argmin(dp[-1]))
    for i in range(N - 2, -1, -1):
        idx[i] = arg[i + 1][idx[i + 1]]
    return idx


def _subpixel(resp_row: np.ndarray, k: int, step: float) -> float:
    """响应的亚像素位置：在峰附近取「高于半峰」的加权重心。

    不用抛物线插值：边界响应在真实纸边附近是一段**平台**（内外窗口都完整落在
    纸/非纸里），平台上三点同值会让插值退回格点，而 DP 的 argmin 又总是偏向平台
    的左端 —— 结果整条边系统性外偏 2~3px（实测）。取平台重心就没有这个方向偏置。
    """
    K = resp_row.shape[0]
    span = max(2, int(round((CONTEXT_FAR - CONTEXT_NEAR) / max(step, 1e-6))) + 2)
    lo, hi = max(0, k - span), min(K, k + span + 1)
    w = np.asarray(resp_row[lo:hi], np.float64)
    floor = 0.5 * float(w.max())
    w = np.clip(w - floor, 0.0, None)
    total = float(w.sum())
    if total < 1e-6:
        return 0.0
    idx = np.arange(lo, hi, dtype=np.float64)
    return float((w * idx).sum() / total - k) * step


def _ls_cubic(a: np.ndarray, b: np.ndarray, t: np.ndarray, pts: np.ndarray,
              w: np.ndarray, free_ends: bool = False):
    u = 1.0 - t
    sw = np.sqrt(np.maximum(w, 1e-6))[:, None]
    if free_ends:
        basis = np.stack([u ** 3, 3 * u ** 2 * t, 3 * u * t ** 2, t ** 3], 1)
        ctrl, *_ = np.linalg.lstsq(basis * sw, pts * sw, rcond=None)
        return (ctrl[0].astype(np.float32), ctrl[1].astype(np.float32),
                ctrl[2].astype(np.float32), ctrl[3].astype(np.float32))
    basis = np.stack([3 * u ** 2 * t, 3 * u * t ** 2], 1)
    fixed = (u ** 3)[:, None] * a[None, :] + (t ** 3)[:, None] * b[None, :]
    ctrl, *_ = np.linalg.lstsq(basis * sw, (pts - fixed) * sw, rcond=None)
    return (np.asarray(a, np.float32), ctrl[0].astype(np.float32),
            ctrl[1].astype(np.float32), np.asarray(b, np.float32))


def fit_edge(a: np.ndarray, b: np.ndarray, t: np.ndarray, pts: np.ndarray,
             resp: np.ndarray | None = None, n_out: int = 120,
             free_ends: bool = False) -> dict | None:
    """鲁棒三次贝塞尔：先加权最小二乘，再按 2×MAD 丢掉锯齿离群点重拟合。

    默认两端固定为 `a` / `b`（用户确认的角点），只解两个控制点；
    `free_ends=True` 解全部四个（端点贴着画幅、本来就不该当锚点时用）。
    """
    if pts.shape[0] < MIN_SAMPLES:
        return None
    w = (0.5 + 0.5 * np.clip(np.asarray(resp, np.float32), 0.0, 1.0)) if resp is not None \
        else np.ones(pts.shape[0], np.float32)
    w = w * np.sqrt(np.maximum(0.0, np.sin(np.pi * np.clip(t, 0.0, 1.0))))
    keep = np.ones(pts.shape[0], bool)
    ctrl = None
    for _ in range(2):
        if keep.sum() < MIN_SAMPLES:
            return None
        ctrl = _ls_cubic(a, b, t[keep], pts[keep], w[keep], free_ends)
        curve = _sample_curve(ctrl[0], ctrl[1], ctrl[2], ctrl[3], n_out)
        dist = np.linalg.norm(pts[:, None, :] - curve[None, :, :], axis=2)
        r = dist.min(axis=1)
        med = float(np.median(r[keep]))
        mad = float(np.median(np.abs(r[keep] - med)))
        limit = max(MAX_RESID_MIN, med + 2.0 * mad + 1e-6)
        next_keep = r <= limit
        if next_keep.sum() == keep.sum() or np.array_equal(next_keep, keep):
            keep = next_keep
            break
        keep = next_keep
    curve = _sample_curve(ctrl[0], ctrl[1], ctrl[2], ctrl[3], n_out)
    dist = np.linalg.norm(pts[keep][:, None, :] - curve[None, :, :], axis=2)
    residual = float(np.mean(dist.min(axis=1))) if keep.any() else float("inf")
    return {"a": ctrl[0], "c1": ctrl[1], "c2": ctrl[2], "b": ctrl[3],
            "residual_px": residual, "kept": int(keep.sum()), "total": int(pts.shape[0])}


def _sample_curve(a, c1, c2, b, n: int) -> np.ndarray:
    from kernel.engine.imagefix.curves import _cubic
    return _cubic(np.asarray(a, np.float32), np.asarray(c1, np.float32),
                  np.asarray(c2, np.float32), np.asarray(b, np.float32), n)


def cubic_to_polyline(points: np.ndarray, n: int = 17) -> np.ndarray:
    """自动贴边前把 4 点贝塞尔展开成可逐段校正的节点，避免整边拟合抹掉局部 S 弯。

    只改变吸附种子；用户直接调用 `snap_curves` 的 4 点曲线仍保持原三次曲线语义。
    """
    p = np.asarray(points, np.float32).reshape(-1, 2)
    if p.shape[0] != 4:
        return p.copy()
    return _sample_curve(p[0], p[1], p[2], p[3], max(5, int(n)))


def _edge(de: np.ndarray, scale: float, baseline: np.ndarray, a: np.ndarray, b: np.ndarray,
          centroid: np.ndarray, W: int, H: int,
          band_frac: float, free_ends: bool | None = None,
          polyline: bool = False,
          lab_work: np.ndarray | None = None) -> dict:
    """单条边吸附。`baseline` / `a` / `b` / `centroid` 都是**原始像素**。

    `free_ends` 缺省 = 端点贴画幅时自动放开（贴画幅的「角点」本来就不是纸角，
    硬把它当锚点会拟合出 S 形反向弧）。

    `polyline=True`（输入 ≥5 点，用户自己加了折点）：不做整边三次贝塞尔拟合 ——
    拟合会抹平折角，改成保留「逐点校正后的折线」，折点原样留着。
    """
    L = float(np.linalg.norm(np.diff(baseline, axis=0), axis=1).sum())
    if L < 1e-6:
        return {"applied": False, "reason": edgefit.REASON_OUT_OF_FRAME,
                "coverage": 0.0, "shift_px": 0.0, "residual_px": None,
                "confidence": 0.0, "c1": None, "c2": None}

    pinned = edgefit.near_frame(a, W, H) or edgefit.near_frame(b, W, H)
    auto_ends = free_ends is None
    if auto_ends:
        free_ends = pinned
    if pinned:
        band = float(np.clip(FRAME_BAND_FRAC * L, FRAME_BAND_MIN, FRAME_BAND_MAX))
    else:
        band = float(np.clip(band_frac * L, BAND_MIN, BAND_MAX))
    band_w = band * scale

    N = int(np.clip(round(L * scale / 8.0), 24, 96))
    base_orig = _resample_curve(baseline, N)                 # 采样点与法线一一对应
    base = base_orig * scale
    n = _normals(base_orig)
    for i in range(n.shape[0]):
        if (np.asarray(centroid, np.float32) * scale - base[i]) @ n[i] < 0:
            n[i] = -n[i]

    Hw, Ww = de.shape[:2]
    out_room = min(_room(base[i], -n[i], Ww, Hw) for i in range(base.shape[0]))
    out_room = float(np.clip(out_room, 0.0, band_w)) if np.isfinite(out_room) else 0.0

    # 内外对比窗口要向外/向内各多留一格，否则边界上的候选算不出响应
    pad = CONTEXT_FAR * 1.3
    step = max(1.0, (band_w + pad) / float(DIFF_STEP_MAX))
    offsets = np.arange(-(out_room + pad), band_w + pad + step * 0.5, step, dtype=np.float32)
    if offsets.shape[0] < 5:
        return {"applied": False, "reason": edgefit.REASON_OUT_OF_FRAME,
                "coverage": 0.0, "shift_px": 0.0, "residual_px": None,
                "confidence": 0.0, "c1": None, "c2": None}

    resp, valid = _response(de, base, n, offsets)
    if lab_work is not None:
        l_resp, l_valid = _local_lab_response(lab_work, base, n, offsets)
        resp = np.maximum(resp, 0.90 * l_resp)
        valid = valid | l_valid
    if not valid.any():
        return {"applied": False, "reason": edgefit.REASON_OUT_OF_FRAME,
                "coverage": 0.0, "shift_px": 0.0, "residual_px": None,
                "confidence": 0.0, "c1": None, "c2": None}

    idx = _paths(resp, valid, offsets)
    hit = resp[np.arange(N), idx]
    coverage = float((hit >= MIN_RESP).mean())
    mean_resp = float(hit.mean())
    if coverage < MIN_COVERAGE or mean_resp < MIN_RESP:
        return {"applied": False, "reason": edgefit.REASON_LOW_CONTRAST,
                "coverage": round(coverage, 3), "shift_px": 0.0,
                "residual_px": None, "confidence": round(mean_resp, 3),
                "c1": None, "c2": None}

    offs = offsets[idx].astype(np.float32)
    for i in range(N):
        offs[i] += _subpixel(resp[i], int(idx[i]), step)
    # 两端偏离角点太多 = 角点本身给错了（不是卷边），放开端点，别拟合出 S 形反向弧
    # 折线模式不放开：用户给的折点（含两端角点）本身就是锚点，放开只会把端点带跑。
    if auto_ends and not free_ends and not polyline and N > 3:
        end_dev = float(max(abs(offs[1]), abs(offs[-2]))) / scale
        if end_dev > ENDPOINT_SLACK_PX:
            free_ends = True
    shift = float(np.median(np.abs(offs)))
    if shift > MAX_SHIFT_FRAC * L * scale:
        return {"applied": False, "reason": edgefit.REASON_TOO_BENT,
                "coverage": round(coverage, 3), "shift_px": round(shift / scale, 2),
                "residual_px": None, "confidence": round(mean_resp, 3),
                "c1": None, "c2": None}

    pts = (base + offs[:, None] * n) / scale                    # 回到原图像素
    if not free_ends:
        pts[0], pts[-1] = a, b
    t = np.linspace(0.0, 1.0, N, dtype=np.float32)

    # 折线模式：保留校正后的每个采样点（折角不会被一个三次贝塞尔抹平）。
    if polyline:
        if not np.all(np.isfinite(pts)):
            return {"applied": False, "reason": edgefit.REASON_OUT_OF_FRAME,
                    "coverage": round(coverage, 3), "shift_px": round(shift / scale, 2),
                    "residual_px": None, "confidence": round(mean_resp, 3),
                    "c1": None, "c2": None}
        margin = 0.08 * max(W, H)
        if float(pts[:, 0].min()) < -margin or float(pts[:, 0].max()) > W - 1 + margin \
                or float(pts[:, 1].min()) < -margin or float(pts[:, 1].max()) > H - 1 + margin:
            return {"applied": False, "reason": edgefit.REASON_OUT_OF_FRAME,
                    "coverage": round(coverage, 3), "shift_px": round(shift / scale, 2),
                    "residual_px": None, "confidence": round(mean_resp, 3),
                    "c1": None, "c2": None}
        pts[:, 0] = np.clip(pts[:, 0], 0.0, float(W - 1))
        pts[:, 1] = np.clip(pts[:, 1], 0.0, float(H - 1))
        return {"applied": True, "reason": None,
                "coverage": round(coverage, 3), "shift_px": round(shift / scale, 2),
                "residual_px": None, "confidence": round(mean_resp, 3),
                "c1": None, "c2": None, "free_ends": bool(free_ends),
                "_a": pts[0], "_b": pts[-1], "_pts": pts, "_t": t,
                "_resp": np.asarray(hit, np.float32), "_poly": True}

    fit = fit_edge(a, b, t, pts, resp=np.asarray(hit, np.float32), free_ends=free_ends)
    if fit is None:
        return {"applied": False, "reason": edgefit.REASON_LOW_COVERAGE,
                "coverage": round(coverage, 3), "shift_px": round(shift / scale, 2),
                "residual_px": None, "confidence": round(mean_resp, 3),
                "c1": None, "c2": None}

    fa, c1, c2, fb = fit["a"], fit["c1"], fit["c2"], fit["b"]
    residual = fit["residual_px"]
    resid_max = max(MAX_RESID_MIN, MAX_RESID_FRAC * L)
    bow = float(np.linalg.norm((fa + 3.0 * c1 + 3.0 * c2 + fb) / 8.0 - (fa + fb) / 2.0))
    reason = REASON_OK
    if residual > resid_max:
        # 存在折痕/拐角导致整边三次贝塞尔拟合残差偏大：尝试用分段折线保留折角。
        eps_poly = max(2.5, 0.006 * L)
        approx = cv2.approxPolyDP(pts.reshape(-1, 1, 2).astype(np.float32), eps_poly, False).reshape(-1, 2)
        if 3 <= len(approx) <= 8:
            margin = 0.08 * max(W, H)
            if (float(approx[:, 0].min()) >= -margin and float(approx[:, 0].max()) <= W - 1 + margin
                    and float(approx[:, 1].min()) >= -margin and float(approx[:, 1].max()) <= H - 1 + margin):
                pts_clamped = pts.copy()
                pts_clamped[:, 0] = np.clip(pts_clamped[:, 0], 0.0, float(W - 1))
                pts_clamped[:, 1] = np.clip(pts_clamped[:, 1], 0.0, float(H - 1))
                return {"applied": True, "reason": None,
                        "coverage": round(coverage, 3), "shift_px": round(shift / scale, 2),
                        "residual_px": round(residual, 2), "confidence": round(mean_resp, 3),
                        "c1": None, "c2": None, "free_ends": bool(free_ends),
                        "_a": pts_clamped[0], "_b": pts_clamped[-1], "_pts": pts_clamped, "_t": t,
                        "_resp": np.asarray(hit, np.float32), "_poly": True,
                        "_approx": np.clip(approx, [0.0, 0.0], [float(W - 1), float(H - 1)]).astype(np.float32)}
        reason = edgefit.REASON_NOT_SMOOTH
    elif bow > MAX_BOW_FRAC * max(L, 1.0):
        reason = edgefit.REASON_TOO_BENT
    else:
        margin = 0.08 * max(W, H)
        for p in (fa, c1, c2, fb):
            if not (-margin <= p[0] <= W - 1 + margin and -margin <= p[1] <= H - 1 + margin):
                reason = edgefit.REASON_OUT_OF_FRAME
                break
        if reason is REASON_OK:
            def _clamp_pt(p: np.ndarray) -> np.ndarray:
                return np.array([np.clip(p[0], 0.0, float(W - 1)),
                                 np.clip(p[1], 0.0, float(H - 1))], np.float32)
            fa, c1, c2, fb = _clamp_pt(fa), _clamp_pt(c1), _clamp_pt(c2), _clamp_pt(fb)
    if reason is not REASON_OK:
        return {"applied": False, "reason": reason,
                "coverage": round(coverage, 3), "shift_px": round(shift / scale, 2),
                "residual_px": round(residual, 2), "confidence": round(mean_resp, 3),
                "c1": None, "c2": None}
    return {"applied": True, "reason": None,
            "coverage": round(coverage, 3), "shift_px": round(shift / scale, 2),
            "residual_px": round(residual, 2), "confidence": round(mean_resp, 3),
            "c1": c1, "c2": c2, "free_ends": bool(free_ends),
            "_a": fa, "_b": fb, "_pts": pts, "_t": t, "_resp": np.asarray(hit, np.float32)}


def _resample_curve(points: np.ndarray, n: int, normalize: bool = False) -> np.ndarray:
    """按弧长重采样到 n 点；`normalize=True` 时当作方向场重归一化。"""
    p = np.asarray(points, np.float32)
    if p.shape[0] == n:
        return p.copy()
    if p.shape[0] < 2:
        return np.repeat(p[:1], n, axis=0)
    d = np.r_[0.0, np.cumsum(np.linalg.norm(np.diff(p, axis=0), axis=1))]
    if d[-1] < 1e-6:
        return np.repeat(p[:1], n, axis=0)
    u = np.linspace(0.0, d[-1], n)
    out = np.column_stack([np.interp(u, d, p[:, 0]), np.interp(u, d, p[:, 1])]).astype(np.float32)
    if normalize:
        norm = np.linalg.norm(out, axis=1, keepdims=True)
        out = out / np.maximum(norm, 1e-6)
    return out


def corners_of(curves: dict) -> np.ndarray:
    """四条边 → 角点 TL/TR/BR/BL（与 curves._corners 同口径）。"""
    top = np.asarray(curves["top"], np.float32)
    right = np.asarray(curves["right"], np.float32)
    left = np.asarray(curves["left"], np.float32)
    return np.array([top[0], top[-1], right[-1], left[0]], np.float32)


#: 角点对应：0=TL, 1=TR, 2=BR, 3=BL；每个角点 =（进来的边, 出去的边）
_CORNER_EDGES = (("left", "top"), ("top", "right"), ("right", "bottom"), ("bottom", "left"))
_CORNER_START = {"top": 0, "right": 1, "bottom": 2, "left": 3}
_CORNER_END = {"top": 1, "right": 2, "bottom": 3, "left": 0}
#: 相邻两条吸附曲线最近点超过这个距离，就当没交点，维持原角点
CORNER_MERGE_PX = 40.0


def _curve_polyline(res: dict, n: int = 80) -> np.ndarray:
    # 折线模式没有二次/三次控制点，直接用校正后的采样点（最接近真实纸边）。
    if res.get("_poly"):
        return np.asarray(res["_pts"], np.float32)
    return _sample_curve(res["_a"], res["c1"], res["c2"], res["_b"], n)


def _arc_frac(points) -> np.ndarray:
    """点列各点的归一化弧长位置（0 → 1），用来把采样结果映射回用户节点。"""
    p = np.asarray(points, np.float32).reshape(-1, 2)
    d = np.r_[0.0, np.cumsum(np.linalg.norm(np.diff(p, axis=0), axis=1))]
    if float(d[-1]) < 1e-6:
        return np.linspace(0.0, 1.0, p.shape[0], dtype=np.float32)
    return (d / float(d[-1])).astype(np.float32)


def _reconcile_corners(quad: np.ndarray, pass1: dict) -> tuple[np.ndarray, np.ndarray]:
    """相邻吸附曲线求最近点 → 新角点。返回 (corners, changed[4])。"""
    corners = quad.copy()
    changed = np.zeros(4, bool)
    for j, (e_in, e_out) in enumerate(_CORNER_EDGES):
        r_in, r_out = pass1[e_in], pass1[e_out]
        if not (r_in["applied"] or r_out["applied"]):
            continue
        if r_in["applied"] and r_out["applied"]:
            p_in, p_out = _curve_polyline(r_in), _curve_polyline(r_out)
            # 两条边自己的端点本来就接得上（差得不多）= 角点是用户确认过的，别去动它。
            # 只有端点被吸附明显拉开（贴画幅被收进来）时才重算角点。
            if float(np.linalg.norm(p_in[-1] - p_out[0])) <= ENDPOINT_SLACK_PX:
                continue
            d = np.linalg.norm(p_in[:, None, :] - p_out[None, :, :], axis=2)
            i, k = np.unravel_index(int(np.argmin(d)), d.shape)
            if float(d[i, k]) <= CORNER_MERGE_PX:
                new = (p_in[i] + p_out[k]) / 2.0
            else:
                continue
        else:
            r = r_in if r_in["applied"] else r_out
            new = np.asarray(r["_b"] if r_in["applied"] else r["_a"], np.float32)
        if float(np.linalg.norm(new - corners[j])) > 0.5:
            corners[j] = new.astype(np.float32)
            changed[j] = True
    return corners, changed


def snap_curves(rgb, curves: dict, quad=None, band_frac: float = BAND_FRAC,
                long_side: int = WORK_LONG_SIDE) -> dict:
    """四条边逐条吸附。`curves` 每条 2~64 点（与 `dewarp_curves` 同一口径）。

    常规边端点（用户确认的角点）保持不变；**贴画幅的边**自动放开端点（那里的「角点」
    本来就不是纸角），再由相邻曲线求最近点重算角点，保证四条边仍然闭合成一圈。
    吸附失败的边原样保留输入曲线。
    """
    t0 = time.perf_counter()
    arr = np.asarray(rgb)
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise ValueError(f"需要 HxWx3 图像，收到 shape={arr.shape}")
    H, W = arr.shape[:2]
    q = (np.asarray(quad, np.float32).reshape(4, 2) if quad is not None
         else corners_of(curves))
    de, scale = lab_cost(arr, quad=q, long_side=long_side)
    work_rgb, _ = _work(arr, long_side)
    lab_work = cv2.cvtColor(work_rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    centroid = q.mean(axis=0)

    pass1: dict = {}
    for key in EDGES:
        pts = np.asarray(curves[key], np.float32).reshape(-1, 2)
        a, b = pts[0].copy(), pts[-1].copy()
        baseline = _resample_curve(pts, 96)                  # 重采样基线，法线更稳
        baseline[0], baseline[-1] = a, b
        pass1[key] = _edge(de, scale, baseline, a, b, centroid, W, H, band_frac,
                           polyline=pts.shape[0] >= 5, lab_work=lab_work)

    corners, changed = _reconcile_corners(q, pass1)

    final: dict = {}
    for key in EDGES:
        res = pass1[key]
        if not res["applied"]:
            final[key] = None
            continue
        a = corners[_CORNER_START[key]]
        b = corners[_CORNER_END[key]]
        if res.get("_poly"):
            if "_approx" in res:
                out = np.asarray(res["_approx"], np.float32).copy()
                out[0], out[-1] = a, b
                final[key] = out
                continue
            # 折线：按输入节点的弧长位置取校正后的点，节点数与用户给的一致。
            u = _arc_frac(curves[key])
            corr = np.asarray(res["_pts"], np.float32)
            t = np.asarray(res["_t"], np.float32)
            out = np.column_stack([np.interp(u, t, corr[:, 0]),
                                   np.interp(u, t, corr[:, 1])]).astype(np.float32)
            out[0], out[-1] = a, b
            final[key] = out
            continue
        moved = changed[_CORNER_START[key]] or changed[_CORNER_END[key]]
        if res.get("free_ends") or moved:
            fit = fit_edge(a, b, res["_t"], res["_pts"], resp=res["_resp"], free_ends=False)
            if fit is not None:
                c1, c2 = fit["c1"], fit["c2"]
            else:
                c1, c2 = res["c1"], res["c2"]
        else:
            c1, c2 = res["c1"], res["c2"]
        final[key] = (a, c1, c2, b)

    out_curves: dict = {}
    edges: dict = {}
    snapped = 0
    for key in EDGES:
        res = pass1[key]
        if final[key] is not None:
            if res.get("_poly"):
                out_curves[key] = np.asarray(final[key], np.float32).round(2).tolist()
            else:
                a, c1, c2, b = final[key]
                out_curves[key] = [[float(a[0]), float(a[1])],
                                   [float(c1[0]), float(c1[1])],
                                   [float(c2[0]), float(c2[1])],
                                   [float(b[0]), float(b[1])]]
            snapped += 1
        else:
            out_curves[key] = np.asarray(curves[key], np.float32).round(2).tolist()
        edges[key] = {k: v for k, v in res.items()
                      if k not in ("c1", "c2", "_a", "_b", "_pts", "_t", "_resp", "_poly")}
        if res.get("_poly"):
            # 折线边：节点数 = 用户给的节点数（输出与输入一一对应）。
            edges[key]["n_nodes"] = len(out_curves[key])

    quad_changed = bool(changed.any())
    return {
        "curves": out_curves,
        "edges": edges,
        "corners": [[round(float(x), 2), round(float(y), 2)] for x, y in corners],
        "quad_changed": quad_changed,
        "applied": snapped > 0,
        "snapped_edges": snapped,
        "band_frac": band_frac,
        "quad": [[round(float(x), 2), round(float(y), 2)] for x, y in q],
        "image": {"width": int(W), "height": int(H)},
        "metrics": {
            "work_scale": round(scale, 3),
            "band_frac": band_frac,
            "de_sigma": DE_SIGMA,
            "min_resp": MIN_RESP,
            "min_coverage": MIN_COVERAGE,
            "edges": edges,
        },
        "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1),
    }
