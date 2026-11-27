"""空白页检测：给双面扫描出的空白背面和几乎整页空白提供保守判据。

产品口径（C-1 / M2 的同一条底线）：**宁可漏判，也不把有内容的页当空白跳过**。
所以这里只在「墨量覆盖率、边缘密度、连通块数」三项同时很低时才判空白；
任何一项接近门槛都按「有内容」处理，界面仍可人工点「仍按内容处理」。
"""

from __future__ import annotations

import cv2
import numpy as np

LONG_SIDE = 1200
MAX_BORDER_TRIM = 0.15          # 每边最多裁掉 15%，只处理扫描仪黑边，不碰正文
DARK_BORDER_MEAN = 70.0
DARK_BORDER_STD = 18.0
INK_DELTA = 55.0                # 比纸面中位数暗 55 灰阶才算墨
MIN_INK_THRESHOLD = 110.0

# 三态判据：低于低阈值 = 空白；高于高阈值 = 内容；中间 = 疑似（默认按内容处理）。
# 这些值可由 tools/calibrate_blank.py 在门店真样张上复核，改这里一处即可。
DEFAULT_LIMITS = {
    "coverage_low": 0.0015,
    "coverage_high": 0.0080,
    "edge_low": 0.0020,
    "edge_high": 0.0100,
    "components_low": 2,
    "components_high": 8,
    "largest_low": 40,
    "largest_high": 300,
}


def _gray(rgb: np.ndarray) -> np.ndarray:
    if rgb.ndim == 2:
        return rgb
    return cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)


def _uniform_dark(rows: np.ndarray) -> bool:
    return float(rows.mean()) < DARK_BORDER_MEAN and float(rows.std()) < DARK_BORDER_STD


def _trim_dark_border(gray: np.ndarray) -> tuple[int, int, int, int]:
    """返回 (x0, y0, x1, y1)；只裁连续、均匀、暗的边带。"""
    h, w = gray.shape[:2]
    limit_y = int(h * MAX_BORDER_TRIM)
    limit_x = int(w * MAX_BORDER_TRIM)

    top = 0
    while top < limit_y and _uniform_dark(gray[top, :]):
        top += 1
    bottom = h
    while h - bottom < limit_y and _uniform_dark(gray[bottom - 1, :]):
        bottom -= 1
    left = 0
    while left < limit_x and _uniform_dark(gray[:, left]):
        left += 1
    right = w
    while w - right < limit_x and _uniform_dark(gray[:, right - 1]):
        right -= 1
    return left, top, right, bottom


def measure(rgb: np.ndarray) -> dict:
    gray = _gray(rgb)
    h, w = gray.shape[:2]
    long_side = max(h, w)
    if long_side > LONG_SIDE:
        scale = LONG_SIDE / float(long_side)
        gray = cv2.resize(gray, (max(1, int(w * scale)), max(1, int(h * scale))), interpolation=cv2.INTER_AREA)

    x0, y0, x1, y1 = _trim_dark_border(gray)
    center = gray[y0:y1, x0:x1]
    if center.size < 64:
        center = gray
    # 裁边后可能残留 1–2px 深色接缝，Canny 会把它们当成高边缘；再内缩 1% 排除接缝。
    inset = max(2, int(min(center.shape[:2]) * 0.01))
    if center.shape[0] > inset * 4 and center.shape[1] > inset * 4:
        center = center[inset:-inset, inset:-inset]

    paper = float(np.median(center))
    threshold = max(MIN_INK_THRESHOLD, paper - INK_DELTA)
    ink = center < threshold
    coverage = float(ink.mean())

    edges = cv2.Canny(center, 40, 120)
    edge_density = float((edges > 0).mean())

    opened = cv2.morphologyEx(ink.astype(np.uint8), cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
    total, _, stats, _ = cv2.connectedComponentsWithStats(opened, connectivity=8)
    min_area = max(6, int(center.size * 0.00002))
    areas = [int(stats[i, cv2.CC_STAT_AREA]) for i in range(1, total)]
    component_count = sum(1 for a in areas if a >= min_area)
    largest_component = max(areas, default=0)

    return {
        "coverage": coverage,
        "edge_density": edge_density,
        "component_count": int(component_count),
        "largest_component": int(largest_component),
        "paper_level": paper,
        "ink_threshold": threshold,
        "trimmed": {"left": int(x0), "top": int(y0),
                    "right": int(gray.shape[1] - x1), "bottom": int(gray.shape[0] - y1)},
        "size": {"width": int(gray.shape[1]), "height": int(gray.shape[0])},
    }


def classify(metrics: dict, limits: dict | None = None) -> dict:
    """把 measure() 的读数归到 blank / suspect / content 三态。"""
    lim = {**DEFAULT_LIMITS, **(limits or {})}
    low_blank = (
        metrics["coverage"] <= lim["coverage_low"]
        and metrics["edge_density"] <= lim["edge_low"]
        and metrics["component_count"] <= lim["components_low"]
        and metrics["largest_component"] < lim["largest_low"]
    )
    high_content = (
        metrics["coverage"] > lim["coverage_high"]
        or metrics["edge_density"] > lim["edge_high"]
        or metrics["component_count"] > lim["components_high"]
        or metrics["largest_component"] >= lim["largest_high"]
    )
    category = "blank" if low_blank else ("content" if high_content else "suspect")
    cover_ratio = metrics["coverage"] / max(1e-9, lim["coverage_low"])
    edge_ratio = metrics["edge_density"] / max(1e-9, lim["edge_low"])
    comp_ratio = metrics["component_count"] / float(lim["components_low"] + 1)
    certainty = max(cover_ratio, edge_ratio, comp_ratio)
    if category == "blank":
        confidence = 1.0 - min(1.0, certainty)
    elif category == "content":
        confidence = min(1.0, 0.5 + certainty / 2.0)
    else:
        confidence = 0.5
    return {"category": category, "confidence": round(float(max(0.05, min(0.99, confidence))), 3)}


def analyze_blank(rgb: np.ndarray, limits: dict | None = None) -> dict:
    metrics = measure(rgb)
    verdict = classify(metrics, limits)
    blank = verdict["category"] == "blank"
    return {
        "blank": bool(blank),
        "uncertain": verdict["category"] == "suspect",
        "category": verdict["category"],
        "confidence": verdict["confidence"],
        "coverage": round(metrics["coverage"], 5),
        "edge_density": round(metrics["edge_density"], 5),
        "component_count": metrics["component_count"],
        "largest_component": metrics["largest_component"],
        "paper_level": round(metrics["paper_level"], 1),
        "ink_threshold": round(metrics["ink_threshold"], 1),
        "trimmed": metrics["trimmed"],
        "size": metrics["size"],
    }
