"""批量套打：底图上的「数据载入点」几何识别（无模型、纯 cv2 形态学）。

三类候选，全部返回**解码后像素坐标**（与 imageio 的 width/height 同口径）：
* underline —— 长横线（姓名/编号下面的填空线），框取线上方一条文字高度；
* cell      —— 表格线围成的空白单元格；
* box       —— 细边框空白矩形（照片框/填写框）。

只给候选不给结论：页面画虚线框让用户点选，磁吸把字段边吸到候选边。
识别不到就返回空列表（数据，不是异常）——白底无框的模板本来就没有载入点。
"""

from __future__ import annotations

import cv2
import numpy as np

MAX_SLOTS = 80


def _iou(a: dict, b: dict) -> float:
    ax2, ay2 = a["x"] + a["w"], a["y"] + a["h"]
    bx2, by2 = b["x"] + b["w"], b["y"] + b["h"]
    ix = max(0, min(ax2, bx2) - max(a["x"], b["x"]))
    iy = max(0, min(ay2, by2) - max(a["y"], b["y"]))
    inter = ix * iy
    if inter <= 0:
        return 0.0
    return inter / (a["w"] * a["h"] + b["w"] * b["h"] - inter)


def _rect(x: int, y: int, w: int, h: int, kind: str, conf: float) -> dict:
    return {"x": int(x), "y": int(y), "w": int(w), "h": int(h),
            "type": kind, "confidence": round(float(conf), 2)}


def detect_slots(rgb: np.ndarray) -> list[dict]:
    h, w = rgb.shape[:2]
    if h < 40 or w < 40:
        return []
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    blur = cv2.GaussianBlur(gray, (3, 3), 0)
    ink = cv2.adaptiveThreshold(blur, 255, cv2.ADAPTIVE_THRESH_MEAN_C,
                                cv2.THRESH_BINARY_INV, 31, 10)

    out: list[dict] = []

    # ── 横线候选（先收集，等表格/空框出来后再排除边框线）────────────────────
    hk = cv2.getStructuringElement(cv2.MORPH_RECT, (max(24, w // 20), 1))
    hlines = cv2.morphologyEx(ink, cv2.MORPH_OPEN, hk)
    cnts, _ = cv2.findContours(hlines, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    # 画出来的 2~3px 细线经模糊+自适应阈值会胀 2px 左右，上限留 fixed 余量
    max_thick = max(4, int(h * 0.006)) + 2
    line_cands = []
    for c in cnts:
        x, y, lw, lh = cv2.boundingRect(c)
        if lw < w * 0.06 or lw > w * 0.9 or lh > max_thick:
            continue
        # 真填空线下方是留白；文字笔画簇下方还有字的其余笔画 → 排除
        slot_h = int(min(max(lw * 0.18, h * 0.02), h * 0.12))
        band_h = max(6, slot_h // 2)
        below = ink[y + lh + 2:y + lh + 2 + band_h, x:x + lw]
        if below.size and float(below.mean()) > 20:
            continue
        line_cands.append((x, y, lw, lh, slot_h))

    # ── 横竖线交成表格 → 空白单元格 ────────────────────────────────────────
    vk = cv2.getStructuringElement(cv2.MORPH_RECT, (1, max(24, h // 20)))
    vlines = cv2.morphologyEx(ink, cv2.MORPH_OPEN, vk)
    grid = cv2.dilate(cv2.bitwise_or(hlines, vlines),
                      cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3)))
    cnts, hier = cv2.findContours(grid, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
    if hier is not None:
        for c, hr in zip(cnts, hier[0]):
            if hr[3] == -1:          # 只要「洞」：被表格线围起来的区域
                continue
            x, y, cw, ch = cv2.boundingRect(c)
            area = cw * ch
            if area < w * h * 0.0004 or area > w * h * 0.25 or cw < 16 or ch < 12:
                continue
            inner = gray[y + 3:y + ch - 3, x + 3:x + cw - 3]
            if inner.size == 0 or float(inner.mean()) < 150:
                continue             # 格子里已有内容的不算空载入点
            out.append(_rect(x + 2, y + 2, cw - 4, ch - 4, "cell", 0.9))

    # ── 细边框空白矩形（照片框/填写框）─────────────────────────────────────
    closed = cv2.dilate(ink, cv2.getStructuringElement(cv2.MORPH_RECT, (2, 2)))
    cnts, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cnts:
        peri = cv2.arcLength(c, True)
        approx = cv2.approxPolyDP(c, 0.02 * peri, True)
        if len(approx) != 4 or not cv2.isContourConvex(approx):
            continue
        x, y, bw, bh = cv2.boundingRect(approx)
        area = bw * bh
        if area < w * h * 0.001 or area > w * h * 0.3 or bw < 20 or bh < 16:
            continue
        if cv2.contourArea(approx) < area * 0.85:
            continue
        inner = gray[y + 4:y + bh - 4, x + 4:x + bw - 4]
        if inner.size == 0 or float(inner.mean()) < 170:
            continue
        out.append(_rect(x + 2, y + 2, bw - 4, bh - 4, "box", 0.7))

    # ── 填空线：排除已被表格/空框认领的边框线，剩下的才是要填数据的横线 ─────
    for x, y, lw, lh, slot_h in line_cands:
        is_border = False
        for r in out:
            if r["type"] not in ("cell", "box"):
                continue
            near_top = abs(y - r["y"]) <= max_thick + 2
            near_bottom = abs(y + lh - (r["y"] + r["h"])) <= max_thick + 2
            if not (near_top or near_bottom):
                continue
            ox = min(x + lw, r["x"] + r["w"]) - max(x, r["x"])
            if ox > lw * 0.5:
                is_border = True
                break
        if is_border:
            continue
        sy = max(0, y - slot_h)
        out.append(_rect(x, sy, lw, y - sy + lh, "underline", 0.75))

    # ── 去重 + 限量：同位置只留置信度最高的一类 ────────────────────────────
    out.sort(key=lambda r: -r["confidence"])
    kept: list[dict] = []
    for r in out:
        if r["w"] < 12 or r["h"] < 8:
            continue
        if any(_iou(r, k) > 0.5 for k in kept):
            continue
        kept.append(r)
        if len(kept) >= MAX_SLOTS:
            break
    kept.sort(key=lambda r: (r["y"], r["x"]))
    return kept