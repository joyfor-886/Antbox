"""M2 手写擦除：笔刷掩码 → 印刷内容保护 → cv2.inpaint(NS) 填补。

本模块的形状由两条**实测**结论决定（见 ANTBOX.md §13 撤回条）：

1. **紧掩码让所有填补方法失效**：掩码贴着笔画时 TELEA 残留 97.1%、NS 99.8%、LaMa 99.78%——
   墨晕长在掩码外面，边界一圈全是墨，任何从边界向内推的算法只能推出墨来。
   所以笔刷必须自带约 7px 膨胀（`dilate_brush`，BRUSH_DILATE_PX）。
   「为什么擦除比我圈的多一圈」的答案就是这条，别把它调小。
2. **剩下的质量差距不在填补算法，在掩码盖住了印刷内容**：无权重最好的一档
   （NS r1 + 7px 膨胀）仍会断掉 8 条测试下划线中的 9 处、缺 187px 印刷线——
   因为店员笔刷跨过了下划线。所以本模块把力气花在掩码上：`protect()` 把
   「看起来是印刷内容」的掩码像素剔掉，让填补永远不需要重建它们。

`protect()` 是**保守方向的单向启发式**，不是手写检测器（店主裁定 C-2、不训练）。
偏差方向：宁可在印刷线上留一点手写渣（店员可以再刷一次），
不弄断印刷线（「你把我家孩子的横线擦断了」才是投诉）。代价用 recall 量化，见 kernel/tests。

**当前状态：protect() 默认开启**（`erase(protect_enabled=True)`），
配合 `fill()` 的非墨纸底场重建与 `protected_mask` 1px 边界净空，避免深色印刷线边缘污染填补。

主判据（也是它唯一真正键住的东西）：**印刷规则线是一整根连通细条，向笔刷外仍延续
MIN_H/V_LINE_LEN 像素（两侧最佳；线头被刷子埋住时允许单侧长延续），且掩码边界处线宽仍薄**
（共线性由此隐含：线在掩码外的延续段与掩码内被盖段同一条直线同一基线）。
高对比、粗细均匀作为薄度/墨色门限参与。
"""

from __future__ import annotations

import time

import cv2
import numpy as np

# ---------- 笔刷膨胀（结论 1，勿动小）----------
BRUSH_DILATE_PX = 7          # 方核直径；半径 = px//2 = 3px。与台架里的 gt_d7 同口径。

# ---------- 填补（结论：无权重最好一档 = NS r1）----------
FILL_RADIUS = 1              # cv2.inpaint 半径；r1 在断口指标上 9 处/187px，r3+ 更差
FILL_REGION_CTX = 48         # 逐连通域裁剪时四周留的已知像素带，与台架 apply_per_region 一致

# ---------- 印刷保护判据 ----------
INK_BLOCK = 41               # 自适应阈值窗（纸面光照不均时仍能拉出墨/纸对比）
INK_C = 20                   # 低于局部均值这么多算有墨
MIN_H_LINE_LEN = 40          # 横线：穿过该像素的水平墨段最小总长
MIN_V_LINE_LEN = 60          # 竖线（表格线）：竖直墨段最小总长
MAX_LINE_T = 14              # 掩码边界处线厚上限：手写团会瞬间把墨段撑厚，印刷规则线不会
_PROTECTS = ("horizontal_rule", "vertical_rule")


def dilate_brush(mask: np.ndarray, px: int = BRUSH_DILATE_PX) -> np.ndarray:
    """笔刷落下的膨胀。存在理由是结论 1：墨晕在掩码外，不膨胀则任何填补都是无效填补。

    px 为方核直径（默认 7 ⇒ 半径 3px），与 probe 台架的 `dilate(gt, 7)` 完全同口径，
    数字才可比。返回 uint8 0/255。
    """
    m = (np.asarray(mask) > 0).astype(np.uint8)
    px = max(1, int(px))
    if m.sum() == 0:
        return m * 255
    k = np.ones((px, px), np.uint8)
    return cv2.dilate(m, k) * 255


def _run_bounds(b: np.ndarray):
    """对 bool 图逐行求「包含该像素的水平连续段」的 [起点, 终点, 长度]。全向量化。"""
    h, w = b.shape
    cols = np.broadcast_to(np.arange(w, dtype=np.int64), (h, w))
    la = np.maximum.accumulate(np.where(b, -1, cols), axis=1)     # 左侧最近的 0
    xa = la + 1
    nz = np.minimum.accumulate(np.where(b, w, cols)[:, ::-1], axis=1)[:, ::-1]
    xb = nz - 1
    ln = np.where(b, xb - xa + 1, 0)
    return xa.astype(np.int64), xb.astype(np.int64), ln


def _ink_mask(rgb: np.ndarray) -> np.ndarray:
    g = cv2.cvtColor(np.ascontiguousarray(rgb), cv2.COLOR_RGB2GRAY)
    return cv2.adaptiveThreshold(g, 1, cv2.ADAPTIVE_THRESH_MEAN_C,
                                 cv2.THRESH_BINARY_INV, INK_BLOCK, INK_C).astype(bool)


def protect(rgb: np.ndarray, mask: np.ndarray) -> dict:
    """从掩码里剔掉「看起来是印刷内容」的像素。**只收窄，绝不加宽**。

    输入：rgb = 当前页面（BGR 或 RGB 均可，仅作灰度对比用，颜色不影响判据）；
    mask = 已膨胀的笔刷掩码。返回 dict：
      mask        收窄后的掩码 uint8 0/255
      protected   被保护的像素 uint8 0/255（UI 高亮用）
      components  每个保护对象 {bbox, px, rule}，UI 文案「已避开 3 条印刷线」用
      removed_px / protected_px 计数，n_rules 条数
    """
    img = np.asarray(rgb)
    m = np.asarray(mask) > 0
    out_empty = {"mask": m.astype(np.uint8) * 255, "protected": np.zeros_like(m, np.uint8),
                 "components": [], "protected_px": 0, "removed_px": 0, "n_rules": 0}
    if not m.any():
        return out_empty

    ink = _ink_mask(img)
    prot = np.zeros_like(m)
    rules = np.zeros(m.shape, np.uint8)   # 1=横线 2=竖线

    ix_a, ix_b, i_len = _run_bounds(ink)              # 墨：水平段 [起,止,长]
    mx_a, mx_b, _ = _run_bounds(m)                    # 掩码：水平段边界
    vxa, vxb, v_len = tuple(a.T for a in _run_bounds(ink.T))   # 墨：竖直段 [起,止,长]
    mv_a, mv_b, _ = tuple(a.T for a in _run_bounds(m.T))  # 掩码：竖直段上下边界
    W_, H_ = m.shape[1], m.shape[0]
    mx_a_c = np.clip(mx_a, 0, W_ - 1)                 # 非掩码像素的段边界可越界，gather 前夹住
    mx_b_c = np.clip(mx_b, 0, W_ - 1)
    mv_a_c = np.clip(mv_a, 0, H_ - 1)
    mv_b_c = np.clip(mv_b, 0, H_ - 1)

    # ---- 横线：墨段长 + 两侧（或单侧且掩码外延续 ≥MIN）仍是同一条细线 ----
    # 单侧条款是给「线头被刷子埋住」留的：线的另一端在掩码里不存在，只有外面那一侧
    # 有延续——这正是台架里最大断口（46px）的成因，纯双侧判据救不了它。
    ink_l = np.take_along_axis(ink, mx_a_c, axis=1)
    ink_r = np.take_along_axis(ink, mx_b_c, axis=1)
    vt_l = np.take_along_axis(v_len, mx_a_c, axis=1)
    vt_r = np.take_along_axis(v_len, mx_b_c, axis=1)
    both = ink_l & ink_r & (vt_l <= MAX_LINE_T) & (vt_r <= MAX_LINE_T)
    left = ink_l & ((mx_a - ix_a) >= MIN_H_LINE_LEN) & (vt_l <= MAX_LINE_T)
    right = ink_r & ((ix_b - mx_b) >= MIN_H_LINE_LEN) & (vt_r <= MAX_LINE_T)
    ph = m & ink & (i_len >= MIN_H_LINE_LEN) & (both | left | right)
    prot |= ph
    rules[ph] = 1

    # ---- 竖线（表格竖线/括号竖边）：对称判据 ----
    up_u = np.take_along_axis(ink, mv_a_c, axis=0)
    dn_u = np.take_along_axis(ink, mv_b_c, axis=0)
    ht_u = np.take_along_axis(i_len, mv_a_c, axis=0)
    ht_d = np.take_along_axis(i_len, mv_b_c, axis=0)
    vboth = up_u & dn_u & (ht_u <= MAX_LINE_T) & (ht_d <= MAX_LINE_T)
    vup = up_u & ((mv_a - vxa) >= MIN_V_LINE_LEN) & (ht_u <= MAX_LINE_T)
    vdn = dn_u & ((vxb - mv_b) >= MIN_V_LINE_LEN) & (ht_d <= MAX_LINE_T)
    pv = m & ink & (v_len >= MIN_V_LINE_LEN) & (vboth | vup | vdn)
    prot |= pv
    rules[pv & (rules == 0)] = 2

    narrowed = m & ~prot
    comps = []
    if prot.any():
        n, lab, stats, _ = cv2.connectedComponentsWithStats(prot.astype(np.uint8), 8)
        for i in range(1, n):
            x, y, w, h, a = stats[i]
            if a < 8:
                continue
            sub = rules[y:y + h, x:x + w][lab[y:y + h, x:x + w] == i]
            kind = _PROTECTS[0] if (sub == 1).sum() >= (sub == 2).sum() else _PROTECTS[1]
            comps.append({"bbox": [int(x), int(y), int(w), int(h)], "px": int(a), "rule": kind})
        comps.sort(key=lambda c: -c["px"])
    return {"mask": narrowed.astype(np.uint8) * 255,
            "protected": prot.astype(np.uint8) * 255,
            "components": comps[:256],
            "protected_px": int(prot.sum()),
            "removed_px": int((m & ~narrowed).sum()),
            "n_rules": len(comps)}


def fill(rgb: np.ndarray, mask: np.ndarray, *,
         protected_mask: np.ndarray | None = None,
         radius: int = FILL_RADIUS) -> dict:
    """非墨纸底场重建：在掩膜外围剔除墨迹与已保护印刷线，取干净纸面 80% 分位 RGB + 微噪点填补。

    只写回掩码内——区外像素绝不动。对 `protected_mask` 外扩 1px 的掩膜边界直接置为纸底色，
    消除附着在印刷线边缘的 1px 手写墨晕，彻底避免原 `inpaint_ns` 向内推墨的污染。
    """
    img = np.ascontiguousarray(np.asarray(rgb))
    o = img.copy()
    m8 = (np.asarray(mask) > 0).astype(np.uint8) * 255
    prot_full = (np.asarray(protected_mask) > 0 if protected_mask is not None
                 else np.zeros(m8.shape, bool))
    t0 = time.perf_counter()
    n_regions = 0
    if m8.any():
        n, lab, stats, _ = cv2.connectedComponentsWithStats(m8, 8)
        H, W = m8.shape
        all_m = m8 > 0
        k3 = np.ones((3, 3), np.uint8)
        k15 = np.ones((15, 15), np.uint8)
        for i in range(1, n):
            x, y, w, h, area = stats[i]
            if area <= 0:
                continue
            n_regions += 1
            x0, y0 = max(0, x - FILL_REGION_CTX), max(0, y - FILL_REGION_CTX)
            x1, y1 = min(W, x + w + FILL_REGION_CTX), min(H, y + h + FILL_REGION_CTX)
            sub_img = img[y0:y1, x0:x1]
            sub_m = lab[y0:y1, x0:x1] == i
            sub_all_m = all_m[y0:y1, x0:x1]
            sub_prot = prot_full[y0:y1, x0:x1]
            sub_ink = _ink_mask(sub_img)

            ring = (cv2.dilate(sub_m.astype(np.uint8), k15) > 0) & (~sub_all_m) & (~sub_prot) & (~sub_ink)
            if int(ring.sum()) >= 24:
                samples = sub_img[ring].astype(np.float32)
            else:
                clean_roi = (~sub_all_m) & (~sub_prot) & (~sub_ink)
                samples = (sub_img[clean_roi].astype(np.float32)
                           if int(clean_roi.sum()) >= 16
                           else sub_img.reshape(-1, 3).astype(np.float32))
            paper_rgb = np.percentile(samples, 80, axis=0).astype(np.float32)
            noise_std = float(np.clip(samples.std(), 0.0, 3.5))

            rh, rw = sub_img.shape[:2]
            bg = np.broadcast_to(paper_rgb[None, None, :], (rh, rw, 3)).astype(np.float32).copy()
            if noise_std > 0.2:
                seed = ((int(x0) * 73856093) ^ (int(y0) * 19349663) ^ int(area)) & 0x7FFFFFFF
                rng = np.random.default_rng(seed)
                noise = rng.normal(0.0, noise_std, (rh, rw, 1)).astype(np.float32)
                bg = np.clip(bg + noise, 0.0, 255.0)

            dist = cv2.distanceTransform(sub_m.astype(np.uint8), cv2.DIST_L2, 3)
            alpha = np.clip(dist / 1.5, 0.0, 1.0)
            if sub_prot.any():
                edge_near_prot = sub_m & (cv2.dilate(sub_prot.astype(np.uint8), k3) > 0)
                alpha[edge_near_prot] = 1.0
            alpha = alpha[..., None]
            recon = alpha * bg + (1.0 - alpha) * sub_img.astype(np.float32)
            dst = o[y0:y1, x0:x1]
            dst[sub_m] = np.clip(recon[sub_m], 0, 255).astype(np.uint8)
    return {"rgb": o, "method": "paper_recon", "radius": int(radius),
            "n_regions": n_regions,
            "ms": round((time.perf_counter() - t0) * 1000, 2)}


def erase_color_ink(rgb: np.ndarray, *, remove_red: bool = True,
                    remove_blue: bool = True) -> dict:
    """光谱通道消元法：免模型毫秒级去除红/蓝批注，100% 保留下方重叠黑色印刷字。"""
    img = np.ascontiguousarray(np.asarray(rgb))
    t0 = time.perf_counter()
    H, W = img.shape[:2]
    scale = min(1.0, 512.0 / max(H, W))
    if scale < 1.0:
        small = cv2.resize(img, (max(1, int(W * scale)), max(1, int(H * scale))),
                           interpolation=cv2.INTER_AREA)
    else:
        small = img
    ek = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15))
    bg_small = cv2.morphologyEx(small, cv2.MORPH_CLOSE, ek)
    bg_small = cv2.GaussianBlur(bg_small, (0, 0), sigmaX=6.0)
    bg = (cv2.resize(bg_small, (W, H), interpolation=cv2.INTER_LINEAR)
          if scale < 1.0 else bg_small).astype(np.float32)

    arr = img.astype(np.float32)
    R, G, B = arr[..., 0], arr[..., 1], arr[..., 2]
    Rp, Gp, Bp = np.maximum(bg[..., 0], 1.0), np.maximum(bg[..., 1], 1.0), np.maximum(bg[..., 2], 1.0)
    removed = np.zeros((H, W), bool)

    if remove_red:
        delta_red = R - np.maximum(G, B)
        red_cond = (delta_red > 16.0) & ((R - G) / np.maximum(R, 1.0) > 0.12)
        w_r = np.where(red_cond, np.clip((delta_red - 14.0) / 16.0, 0.0, 1.0), 0.0)
        bright_r = np.clip((R - 90.0) / 60.0, 0.0, 1.0)
        R = R + w_r * bright_r * np.maximum(0.0, Rp - R)
        G = (1.0 - w_r) * G + w_r * np.minimum(255.0, R * (Gp / Rp))
        B = (1.0 - w_r) * B + w_r * np.minimum(255.0, R * (Bp / Rp))
        removed |= w_r > 0

    if remove_blue:
        delta_blue = B - np.maximum(R, G)
        blue_cond = (delta_blue > 16.0) & (B > G + 8.0) & ((B - R) / np.maximum(B, 1.0) > 0.12)
        w_b = np.where(blue_cond, np.clip((delta_blue - 14.0) / 16.0, 0.0, 1.0), 0.0)
        bright_b = np.clip((B - 90.0) / 60.0, 0.0, 1.0)
        B = B + w_b * bright_b * np.maximum(0.0, Bp - B)
        R = (1.0 - w_b) * R + w_b * np.minimum(255.0, B * (Rp / Bp))
        G = (1.0 - w_b) * G + w_b * np.minimum(255.0, B * (Gp / Bp))
        removed |= w_b > 0

    out = np.clip(np.stack([R, G, B], axis=2), 0, 255).astype(np.uint8)
    return {"rgb": out, "removed_px": int(removed.sum()),
            "ms": round((time.perf_counter() - t0) * 1000, 2)}


def erase(rgb: np.ndarray, brush: np.ndarray, *, protect_enabled: bool = True,
          radius: int = FILL_RADIUS, dilate_px: int = BRUSH_DILATE_PX) -> dict:
    """便捷串联：笔刷 → 膨胀 → （印刷保护，**默认开启**）→ 非墨纸底场重建。"""
    d = dilate_brush(brush, dilate_px)
    if protect_enabled:
        p = protect(rgb, d)
    else:
        p = {"mask": d, "protected": np.zeros_like(d), "components": [],
             "protected_px": 0, "removed_px": 0, "n_rules": 0}
    f = fill(rgb, p["mask"], protected_mask=p["protected"], radius=radius)
    return {"rgb": f["rgb"], "applied_mask": p["mask"], "protection": p, "fill": f}


def detect_border_fingers(rgb: np.ndarray) -> np.ndarray:
    """检测贴近画面边缘的手指（YCrCb 肤色 + 边缘接触 + 面积门控，不误伤页内彩图）。"""
    img = np.ascontiguousarray(np.asarray(rgb, dtype=np.uint8))
    H, W = img.shape[:2]
    ycrcb = cv2.cvtColor(img, cv2.COLOR_RGB2YCrCb)
    Y, Cr, Cb = ycrcb[..., 0], ycrcb[..., 1], ycrcb[..., 2]
    skin = ((Y > 60) & (Cr >= 133) & (Cr <= 173) & (Cb >= 77) & (Cb <= 127)).astype(np.uint8) * 255
    k5 = np.ones((5, 5), np.uint8)
    skin = cv2.morphologyEx(skin, cv2.MORPH_OPEN, k5)
    skin = cv2.morphologyEx(skin, cv2.MORPH_CLOSE, k5)

    out = np.zeros((H, W), dtype=np.uint8)
    n, lab, stats, _ = cv2.connectedComponentsWithStats(skin, 8)
    border_margin = max(4, int(round(min(H, W) * 0.03)))
    total_area = float(H * W)
    min_area = max(120, int(total_area * 0.001))
    max_area = int(total_area * 0.14)

    for i in range(1, n):
        x, y, w, h, area = stats[i]
        if area < min_area or area > max_area:
            continue
        touches_border = (
            x <= border_margin
            or y <= border_margin
            or (x + w) >= (W - border_margin)
            or (y + h) >= (H - border_margin)
        )
        if touches_border:
            out[lab == i] = 255
    return out


def remove_fingers(rgb: np.ndarray, *, extra_brush: np.ndarray | None = None,
                   restore: np.ndarray | None = None, protect_enabled: bool = True) -> dict:
    """自动检出边缘手指并用纸底场重建抹除，支持叠加手动笔刷与恢复区。"""
    finger_mask = detect_border_fingers(rgb)
    combined = dilate_brush(finger_mask, BRUSH_DILATE_PX) if finger_mask.any() else finger_mask
    if extra_brush is not None and np.any(extra_brush):
        combined = np.maximum(combined, dilate_brush(extra_brush, BRUSH_DILATE_PX))
    if restore is not None and np.any(restore):
        combined[restore > 0] = 0
    if protect_enabled and combined.any():
        p = protect(rgb, combined)
    else:
        p = {"mask": combined, "protected": np.zeros_like(combined), "components": [],
             "protected_px": 0, "removed_px": 0, "n_rules": 0}
    f = fill(rgb, p["mask"], protected_mask=p["protected"])
    return {
        "rgb": f["rgb"],
        "applied": bool(finger_mask.any()),
        "finger_px": int((finger_mask > 0).sum()),
        "applied_mask": p["mask"],
        "protection": p,
        "fill": f,
    }
