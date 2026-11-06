"""无模型找边（classical quad detection）。

DocAligner 的三枚 ONNX 权重因许可未闭环被整体出局（ANTOOLBOX.md §6 C-4，店主 2026-10-17
裁定「不使用、不询问」），这一路改成**纯几何**：opencv + numpy，不加载任何权重。

思路不是「取最大轮廓」——那条路在真实样张上是 0 命中（`kernel/tests/artifacts/classical_bench.json`），
23 张全回整帧，因为扫描件的纸本来就铺满画面）。这里三路出候选、统一按像素证据打分：

1. 亮度分割掩膜（纸比桌面亮）→ 最大连通域 → 凸包多边形近似 / 最小外接矩形
2. Canny 边缘轮廓 → 4 点凸近似
3. **直线投票矩形**（借 `document-scanner` 的骨架，MIT 纯代码）：Hough 直线按方向分两族，
   同族取平行线、跨族求交点，枚举 2×2 线对组成的候选矩形 —— 这一步才能把「页边」和
   「页内表格线」分开，最大轮廓做不到。

候选统一用三个**可测量**的量排序，`confidence` 就是它们的加权和（不是模型 softmax）：
`support`（四边到最近边缘像素的距离命中率 = 直线性 + 真边界存在性）、
`contrast`（跨边法线方向的亮度落差）、`stability`（换工作尺度后同一个框的 IoU）。
"""

from __future__ import annotations

import cv2
import numpy as np

# ---------- 工作尺度（长边像素）----------
WORK_LONG_SIDE = 760
WORK_LONG_SIDE_ALT = 500

# ---------- 分割 / 边缘 ----------
MEDIAN_K = 5
MASK_OPENER_FRAC = 0.010          # 掩膜开运算核 = 长边 1%，比字大、比页边小
CANNY_LOW, CANNY_HIGH = 40, 130
MIN_CAND_AREA_RATIO = 0.06        # 候选轮廓面积下限（占工作帧）
MIN_QUAD_AREA_RATIO = 0.08        # 候选四边形面积下限
APPROX_EPSILONS = (0.010, 0.015, 0.02, 0.03, 0.045, 0.06)

# ---------- 打分 ----------
SUPPORT_WIN_FRAC = 0.020          # 「命中边缘」容差 = 长边 2%
SIDE_SAMPLES = 48
BAND_FRAC = 0.055                 # 跨边亮度带的半宽 = 长边 5.5%
BAND_MIN, BAND_MAX = 4.0, 34.0
CONTRAST_FULL = 55.0              # 亮度落差到这个值算满分
SUPPORT_LO, SUPPORT_HI = 0.25, 0.92
STAB_FULL = 0.75                  # 跨尺度 IoU 到这个值算满分
W_SUPPORT, W_CONTRAST, W_STABILITY = 0.45, 0.35, 0.20
FRAME_AREA_RATIO = 0.985          # 面积到这个程度且三角贴边 = 就是画框本身
CORNER_MIN_SIDE_RATIO = 0.12      # 短于长边 12% 的边视为塌角
AREA_PRIOR_LO, AREA_PRIOR_HI = 0.05, 0.28   # 「纸是画面里最大的东西」先验的斜坡区间
AREA_PRIOR_FLOOR = 0.55           # 先验最低只压到 55 折，不许一票否决小目标

# ---------- 候选精化 ----------
REFINE_TOP = 6                    # 只精化分数最高的几条：整轮 ~2ms/条
REFINE_WIN_FRAC = 0.010           # 重拟合取边缘像素的带宽 = 长边 1%
REFINE_MIN_PTS = 24
REFINE_MAX_SHIFT = 0.12           # 角点位移超过长边 12% 视为被表格线带偏 → 退回原框

# ---------- Hough ----------
HOUGH_ANG_RES = np.pi / 180.0
HOUGH_VOTE_FRAC = 0.30            # 票数门限 = 长边 × 该系数（Hough 的 rho 步长是 1px）
HOUGH_FAMILY_TOL = 14.0           # 同族方向容差（度）
HOUGH_RHO_GAP = 10.0              # 同族平行线合并间距
HOUGH_KEEP = 6                    # 每族保留线数


def _order4(pts) -> np.ndarray:
    """任意 4×2 → TL/TR/BR/BL（与 geometry.order_points 同口径，这里不复用以免循环 import）。"""
    p = np.asarray(pts, np.float32).reshape(-1, 2)
    s, d = p.sum(1), np.diff(p, axis=1).ravel()
    return np.array([p[np.argmin(s)], p[np.argmin(d)], p[np.argmax(s)], p[np.argmax(d)]],
                    np.float32)


def _to_work(rgb, long_side: int):
    """缩到工作尺度；返回 (rgb_small, scale)。小图不放大，免得插值假边冒充真边。"""
    H, W = rgb.shape[:2]
    scale = min(1.0, float(long_side) / max(W, H))
    if scale >= 1.0:
        return rgb, 1.0
    small = cv2.resize(rgb, (max(1, int(round(W * scale))), max(1, int(round(H * scale)))),
                       interpolation=cv2.INTER_AREA)
    return small, scale


def _gray(rgb: np.ndarray) -> np.ndarray:
    return cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)


# ================= 候选 1：亮度掩膜 =================

def _mask_candidates(gray: np.ndarray, diag: float) -> list[tuple[np.ndarray, str]]:
    """纸比背景亮 → Otsu 二值化 → 最大连通域的凸包近似。"""
    blur = cv2.medianBlur(gray, MEDIAN_K if MEDIAN_K % 2 else MEDIAN_K + 1)
    _, m = cv2.threshold(blur, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    if np.count_nonzero(m) < 0.06 * m.size:          # 反相：少数派才是纸（暗底亮字之外的情况）
        m = cv2.bitwise_not(m)
    k = max(3, int(round(MASK_OPENER_FRAC * diag)) | 1)
    ker = np.ones((k, k), np.uint8)
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, ker)
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, ker)
    cs = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0]
    cs = sorted(cs, key=cv2.contourArea, reverse=True)[:3]
    out: list[tuple[np.ndarray, str]] = []
    floor = MIN_CAND_AREA_RATIO * gray.size
    for c in cs:
        if cv2.contourArea(c) < floor:
            continue
        hull = cv2.convexHull(c)
        peri = cv2.arcLength(hull, True)
        got = None
        for eps in APPROX_EPSILONS:
            ap = cv2.approxPolyDP(hull, eps * peri, True)
            if len(ap) == 4:
                got = _order4(ap.reshape(4, 2))
                out.append((got, "mask-approx"))
                break
        box = cv2.boxPoints(cv2.minAreaRect(c)).astype(np.float32)
        if got is None or float(cv2.contourArea(box)) > 0.0:
            out.append((_order4(box), "mask-rect"))
    return out


# ================= 候选 2：Canny 轮廓 =================

def _edge_candidates(edges: np.ndarray, diag: float) -> list[tuple[np.ndarray, str]]:
    e = cv2.dilate(edges, np.ones((3, 3), np.uint8))
    cs = cv2.findContours(e, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)[0]
    cs = sorted(cs, key=cv2.contourArea, reverse=True)[:10]
    out: list[tuple[np.ndarray, str]] = []
    floor = MIN_CAND_AREA_RATIO * edges.size
    for c in cs:
        if cv2.contourArea(c) < floor:
            continue
        peri = cv2.arcLength(c, True)
        for eps in APPROX_EPSILONS:
            ap = cv2.approxPolyDP(c, eps * peri, True)
            if len(ap) == 4 and cv2.isContourConvex(ap):
                out.append((_order4(ap.reshape(4, 2)), "contour"))
                break
    return out


# ================= 候选 3：直线投票矩形 =================

def _hough_families(edges: np.ndarray, diag: float):
    """Hough 直线 → 按主方向分两族（近似正交），同族按 rho 合并平行线、留票高的。"""
    lines = cv2.HoughLines(cv2.dilate(edges, np.ones((3, 3), np.uint8)),
                           1, HOUGH_ANG_RES, int(HOUGH_VOTE_FRAC * diag))
    if lines is None:
        return [], []
    th = lines[:, 0, 1] % np.pi
    rho = lines[:, 0, 0]
    hist, edges_bin = np.histogram(th, bins=72, range=(0.0, np.pi))
    dom = 0.5 * (edges_bin[int(np.argmax(hist))] + edges_bin[int(np.argmax(hist)) + 1])
    tol = np.radians(HOUGH_FAMILY_TOL)
    fam = []
    for base in (dom, (dom + np.pi / 2) % np.pi):
        sel = np.where(np.minimum(np.abs(th - base), np.pi - np.abs(th - base)) < tol)[0]
        sel = sel[np.argsort(-rho[sel] * np.sign(rho[sel] + 1e-9))]     # 先按 |rho| 排便于合并
        groups: list[list[int]] = []
        for i in sel:
            if groups and abs(rho[i] - rho[groups[-1][-1]]) < HOUGH_RHO_GAP:
                groups[-1].append(i)
            else:
                groups.append([i])
        keep = sorted(groups, key=lambda g: -max(rho[i] if rho[i] > 0 else -rho[i] for i in g))
        rows = []
        for g in keep[:HOUGH_KEEP]:
            best = max(g, key=lambda i: abs(rho[i]))
            rows.append((float(rho[best]), float(th[best])))
        fam.append(rows)
    return fam[0], fam[1]


def _intersect_l1(l1, l2):
    (r1, t1), (r2, t2) = l1, l2
    a1, b1, c1 = np.cos(t1), np.sin(t1), -r1
    a2, b2, c2 = np.cos(t2), np.sin(t2), -r2
    den = a1 * b2 - a2 * b1
    if abs(den) < 1e-6:
        return None
    return np.array([(b1 * c2 - b2 * c1) / den, (c1 * a2 - c2 * a1) / den], np.float32)


def _line_candidates(edges: np.ndarray, diag: float, W: int, H: int):
    """两族平行线里各取 2 条 → 4 个交点 = 一个矩形。这是「页边」而不是「最大块」的判据。"""
    fa, fb = _hough_families(edges, diag)
    out: list[tuple[np.ndarray, str]] = []
    if len(fa) < 2 or len(fb) < 2:
        return out
    for i in range(len(fa)):
        for j in range(i + 1, len(fa)):
            for u in range(len(fb)):
                for v in range(u + 1, len(fb)):
                    pts = [_intersect_l1(fa[i], fb[u]), _intersect_l1(fa[j], fb[u]),
                           _intersect_l1(fa[j], fb[v]), _intersect_l1(fa[i], fb[v])]
                    if any(p is None for p in pts):
                        continue
                    q = _order4(np.stack(pts))
                    if (q[:, 0] < -2).any() or (q[:, 1] < -2).any() or (q[:, 0] > W + 2).any() \
                            or (q[:, 1] > H + 2).any():
                        continue
                    if cv2.contourArea(q) < MIN_QUAD_AREA_RATIO * W * H:
                        continue
                    out.append((q, "lines"))
    return out


# ================= 打分：只看像素证据 =================

def _side_evidence(gray: np.ndarray, dist: np.ndarray, q: np.ndarray, diag: float) -> dict:
    """四边各量：边缘命中率（直线性 + 真边界存在）与跨边亮度落差。"""
    h, w = gray.shape
    win = SUPPORT_WIN_FRAC * diag
    band = float(np.clip(BAND_FRAC * diag, BAND_MIN, BAND_MAX))
    t = np.linspace(0.06, 0.94, SIDE_SAMPLES, dtype=np.float32)
    centroid = q.mean(0)
    sup, con, lens = [], [], []
    for i in range(4):
        a, b = q[i], q[(i + 1) % 4]
        d = b - a
        L = float(np.hypot(*d))
        lens.append(round(L, 1))
        if L < CORNER_MIN_SIDE_RATIO * diag:          # 塌角：这条边没有证据可言
            sup.append(0.0)
            con.append(0.0)
            continue
        n = np.array([d[1], -d[0]], np.float32) / L
        if float(np.dot(n, (a + b) / 2.0 - centroid)) < 0:
            n = -n
        P = a[None, :] * (1 - t)[:, None] + b[None, :] * t[:, None]
        xs = np.clip(np.round(P[:, 0]).astype(np.int32), 0, w - 1)
        ys = np.clip(np.round(P[:, 1]).astype(np.int32), 0, h - 1)
        sup.append(float(np.mean(dist[ys, xs] <= win)))
        pi_ = np.clip(np.round(P - n * (0.85 * band)).astype(np.int32), [0, 0], [w - 1, h - 1])
        po = np.clip(np.round(P + n * (1.15 * band)).astype(np.int32), [0, 0], [w - 1, h - 1])
        lin = float(gray[pi_[:, 1], pi_[:, 0]].mean())
        lout = float(gray[po[:, 1], po[:, 0]].mean())
        con.append(abs(lin - lout))
    return {"support_per_side": [round(s, 3) for s in sup],
            "contrast_per_side": [round(c, 1) for c in con],
            "edge_lens": lens,
            "support": round(0.5 * float(np.mean(sup)) + 0.5 * float(np.min(sup)), 4),
            "contrast": round(float(np.median(con)), 2)}


def _iou_quad(a: np.ndarray, b: np.ndarray, size: int = 256) -> float:
    """两个四边形的 IoU（画到同一张 256² 掩膜上）。

    ⚠️ 归一化必须用**两者的并集外接框**：各自按自己的最大坐标缩放的话，一个整体缩小的
    框会和原框算出 IoU=1.0，跨尺度稳定性这条证据就废了（第一版就踩了这个坑）。
    """
    a, b = np.asarray(a, np.float32), np.asarray(b, np.float32)
    lo = np.minimum(a.min(0), b.min(0))
    span = np.maximum(np.maximum(a.max(0), b.max(0)) - lo, 1e-6)

    def mk(p):
        m = np.zeros((size, size), np.uint8)
        cv2.fillPoly(m, [np.int32((p - lo) / span * (size - 1))], 1)
        return m
    ma, mb = mk(a), mk(b)
    union = int(np.logical_or(ma, mb).sum())
    return float(np.logical_and(ma, mb).sum() / union) if union else 0.0


def _norm_support(s: float) -> float:
    return float(np.clip((s - SUPPORT_LO) / (SUPPORT_HI - SUPPORT_LO), 0.0, 1.0))


def _norm_contrast(c: float) -> float:
    return float(np.clip(c / CONTRAST_FULL, 0.0, 1.0))


def score_quad(rgb, quad, *, work_long_side: int = WORK_LONG_SIDE) -> dict:
    """给**任意外来四角**（模型初值 / 手拖）算同一套像素证据置信度。

    与 `detect_quad` 的区别只有一条：不跑跨尺度稳定性（那项是「同一候选换个尺度还在不在」，
    外来的框只算一次，没有第二份可比）。所以权重按 W_SUPPORT + W_CONTRAST 归一，
    口径写死在这里，**不冒充**完整置信度：

        confidence = (0.45*support + 0.35*contrast) / 0.80

    返回 {"confidence", "support", "contrast", "evidence"}；四角在原图像素坐标。
    """
    arr = np.asarray(rgb)
    small, scale = _to_work(arr, work_long_side)
    g = _gray(small)
    h, w = g.shape
    diag = float(np.hypot(w, h))
    blur = cv2.GaussianBlur(g, (3, 3), 0)
    edges = cv2.Canny(blur, CANNY_LOW, CANNY_HIGH)
    edges_d = cv2.dilate(edges, np.ones((3, 3), np.uint8))
    dist = cv2.distanceTransform(255 - edges_d, cv2.DIST_L2, 3)
    q = np.asarray(quad, np.float32).reshape(-1, 2) * np.float32(scale)
    ev = _side_evidence(g, dist, q, diag)
    conf = (W_SUPPORT * _norm_support(ev["support"])
            + W_CONTRAST * _norm_contrast(ev["contrast"])) / (W_SUPPORT + W_CONTRAST)
    return {"confidence": round(float(np.clip(conf, 0.0, 1.0)), 4),
            "support": ev["support"], "contrast": ev["contrast"], "evidence": ev}


def _line_general(pts: np.ndarray) -> np.ndarray:
    """点集 → 直线一般式 A x + B y + C = 0（总最小二乘，DIST_L2 对竖直/水平一样稳）。"""
    vx, vy, x0, y0 = cv2.fitLine(np.ascontiguousarray(pts, np.float32),
                                 cv2.DIST_L2, 0, 0, 0).ravel()
    a, b = float(vy), float(-vx)
    s = float(np.hypot(a, b)) or 1.0
    a, b = a / s, b / s
    return np.array([a, b, -(a * x0 + b * y0)], np.float32)


def _intersect_general(l1: np.ndarray, l2: np.ndarray):
    m = np.array([l1[:2], l2[:2]], np.float64)
    if abs(float(np.linalg.det(m))) < 1e-6:
        return None
    return np.linalg.solve(m, -np.array([l1[2], l2[2]], np.float64)).astype(np.float32)


def _refine_quad(q: np.ndarray, ep: np.ndarray | None, diag: float) -> np.ndarray:
    """四边各自向最近的边缘像素重拟合直线，再取相邻边交点当角点。

    为什么必须做这一步：`approxPolyDP` 的角是**轮廓折点**、`minAreaRect` 的角是**轴对齐盒角**，
    两者都不是页边的真实交点，直接送进 `check_quad` 会大面积撞在 `degenerate_quad`
    （最小内角 75° / 对边偏差 0.22）上 —— 那不是框错了，是框的**画法**不合规。
    交点法同时把角点误差和形状退化一起降下来。取 8%~92% 段内像素是为了不把相邻边自己拟合进来。
    """
    if ep is None or len(ep) < REFINE_MIN_PTS * 4:
        return q
    win = REFINE_WIN_FRAC * diag
    lines: list[np.ndarray | None] = []
    for i in range(4):
        a, b = q[i], q[(i + 1) % 4]
        d = b - a
        L = float(np.hypot(*d))
        if L < CORNER_MIN_SIDE_RATIO * diag:
            lines.append(None)
            continue
        u = d / L
        rel = ep.astype(np.float32) - a
        t = rel @ u
        perp = np.abs(rel[:, 0] * u[1] - rel[:, 1] * u[0])
        sel = np.nonzero((t > 0.08 * L) & (t < 0.92 * L) & (perp <= win))[0]
        if sel.size < max(REFINE_MIN_PTS, 0.08 * L):
            lines.append(None)
            continue
        lines.append(_line_general(ep[sel]))
    out = []
    for i in range(4):
        l_prev, l_cur = lines[i - 1], lines[i]
        p = None if (l_prev is None or l_cur is None) else _intersect_general(l_prev, l_cur)
        out.append(q[i] if p is None else p)
    q2 = np.array(out, np.float32)
    if cv2.contourArea(q2) <= 1.0 or float(np.max(np.hypot(*(q2 - q).T))) > REFINE_MAX_SHIFT * diag:
        return q
    return q2


def _area_prior(area_ratio: float) -> float:
    """「纸是画面里最大的东西」这条先验，只用于**挑候选**、不进 `confidence`。

    没有它时，一张高对比的小色块（own_img1 的蓝书封、dewarpnet_14_2 的促销小图）会在
    support/contrast 上打赢真正的页面 —— 它们确实又直又清楚，只是不是纸。
    """
    return float(np.clip((area_ratio - AREA_PRIOR_LO) / (AREA_PRIOR_HI - AREA_PRIOR_LO), 0.0, 1.0))


def _rank(rgb: np.ndarray, long_side: int) -> list[dict]:
    """在工作尺度上出候选、按像素证据打分（含一次直线重拟合），分数降序。"""
    small, _ = _to_work(rgb, long_side)
    g = _gray(small)
    H, W = g.shape
    diag = float(np.hypot(W, H))
    blur = cv2.GaussianBlur(g, (3, 3), 0)
    edges = cv2.Canny(blur, CANNY_LOW, CANNY_HIGH)
    edges_d = cv2.dilate(edges, np.ones((3, 3), np.uint8))
    dist = cv2.distanceTransform(255 - edges_d, cv2.DIST_L2, 3)
    ey, ex = np.nonzero(edges_d)
    ep = np.stack([ex, ey], axis=1)

    def _eval(q):
        ev = _side_evidence(g, dist, q, diag)
        base = 0.6 * _norm_support(ev["support"]) + 0.4 * _norm_contrast(ev["contrast"])
        prior = AREA_PRIOR_FLOOR + (1.0 - AREA_PRIOR_FLOOR) * \
            _area_prior(cv2.contourArea(q) / float(W * H))
        return ev, base * prior

    cands = _mask_candidates(g, diag) + _edge_candidates(edges, diag) + \
        _line_candidates(edges, diag, W, H)
    seen: set[tuple] = set()
    rows = []
    for q, method in cands:
        key = tuple(np.round(q.ravel() / 6.0).astype(int))
        if key in seen:
            continue
        seen.add(key)
        if cv2.contourArea(q) < MIN_QUAD_AREA_RATIO * W * H:
            continue
        ev, score = _eval(q)
        rows.append({"quad_work": q, "method": method, "score": score,
                     "support": ev["support"], "contrast": ev["contrast"],
                     "area_ratio": round(cv2.contourArea(q) / float(W * H), 4),
                     "wh": [int(W), int(H)], "evidence": ev})
    rows.sort(key=lambda r: -r["score"])
    head, tail = rows[:REFINE_TOP], rows[REFINE_TOP:]
    for r in head:
        q2 = _refine_quad(r["quad_work"], ep, diag)
        if float(np.max(np.hypot(*(q2 - r["quad_work"]).T))) > 0.5:
            ev2, s2 = _eval(q2)
            if s2 > r["score"]:
                r.update({"quad_work": q2, "method": r["method"] + "+fit", "score": s2,
                          "support": ev2["support"], "contrast": ev2["contrast"],
                          "area_ratio": round(cv2.contourArea(q2) / float(W * H), 4),
                          "evidence": ev2})
    head.sort(key=lambda r: -r["score"])
    return head + tail


def detect_quad(rgb, *, work_long_side: int = WORK_LONG_SIDE,
                alt_long_side: int = WORK_LONG_SIDE_ALT) -> dict:
    """无模型找边主入口。→ {"quad": 4×2 原图像素 或 None, "confidence": float,
    "method": str, "evidence": dict}

    只负责「给出一个框和它的像素证据」，**判不判得出去交给 geometry.check_quad**，
    这里一条自检都不做，免得两条判据互相绕过去。
    """
    arr = np.asarray(rgb)
    H, W = arr.shape[:2]
    rows = _rank(arr, work_long_side)
    if not rows:
        return {"quad": None, "confidence": 0.0, "method": "none",
                "evidence": {"reason": "no_candidate"}}
    best = rows[0]
    scale = W / float(best["wh"][0])
    quad = best["quad_work"] * np.float32(scale)

    # 跨尺度稳定性：换个长边重跑一遍，看同一个框还在不在（抖动大 = 抓的是杂纹理）
    stability = 0.0
    alt = _rank(arr, alt_long_side)
    if alt:
        aq = alt[0]["quad_work"] * np.float32(W / float(alt[0]["wh"][0]))
        stability = _iou_quad(quad, aq)

    conf = (W_SUPPORT * _norm_support(best["support"])
            + W_CONTRAST * _norm_contrast(best["contrast"])
            + W_STABILITY * float(np.clip(stability / STAB_FULL, 0.0, 1.0)))
    is_frame = bool(best["area_ratio"] >= FRAME_AREA_RATIO
                    and sum(1 for x, y in quad
                            if min(x, y, W - 1 - x, H - 1 - y) <= 0.012 * max(W, H)) >= 3)
    if is_frame:
        # 整帧当纸：对扫描件常常就是对的，但它没有「页边」这条证据，不许当高置信自动放行
        conf = min(conf, 0.35)
    return {"quad": quad.astype(np.float32), "confidence": round(float(np.clip(conf, 0, 1)), 4),
            "method": best["method"] + ("(frame)" if is_frame else ""),
            "evidence": {"support": best["support"], "contrast": best["contrast"],
                         "stability": round(stability, 3), "area_ratio": best["area_ratio"],
                         "is_frame": is_frame, "n_candidates": len(rows),
                         "per_side": best["evidence"],
                         "runner_up": [r["method"] for r in rows[1:4]]}}
