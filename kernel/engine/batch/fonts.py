"""字体族匹配：把 OCR 裁出的字形与系统字体渲染结果做软比对。

只匹配页面字体下拉里已有的三档 CJK 族（黑/宋/楷），css 串与
web/src/pages/BatchV17Page.tsx 的选项逐字一致 —— 匹配结果要能直接写回字段。
字体文件跨平台 glob 发现（macOS 系统目录 / Linux / Windows），不写死路径：
PingFang 在新版 macOS 是按需资产，写死路径会在别的机器上静默失效。

比对用「高斯软化后的余弦相似度」而非硬 IoU：OCR 框带上下留白、笔画粗细有
渲染差异，硬 IoU 会把同族判得比异族还低。每族取权重最接近 Regular/Medium
的两个候选、三个渲染尺寸取最高分；装饰性用户字体排在系统字体之后。
"""

from __future__ import annotations

import glob
import os

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

FAMILIES = [
    {"key": "hei", "label": "默认黑体",
     "css": '"PingFang SC", "Microsoft YaHei", "Noto Sans SC", sans-serif',
     "match": ("pingfang", "heiti", "yahei", "simhei", "msyh", "noto sans cjk", "source han sans")},
    {"key": "song", "label": "宋体",
     "css": '"Songti SC", "SimSun", serif',
     "match": ("songti", "simsun", "nsimsun", "noto serif cjk", "source han serif")},
    {"key": "kai", "label": "楷体",
     "css": '"Kaiti SC", "KaiTi", cursive',
     "match": ("kaiti", "stkaiti", "simkai", "ar pl kaiti")},
]

_ROOTS = [
    "/System/Library/Fonts", "/System/Library/Fonts/Supplemental", "/Library/Fonts",
    "/usr/share/fonts", "C:/Windows/Fonts",
    os.path.expanduser("~/Library/Fonts"),
]

_DISCOVERED: dict[str, list[dict]] | None = None


def _weight_rank(hay: str, root: str) -> int:
    rank = 0
    if "medium" in hay or "regular" in hay:
        rank += 2
    if "light" in hay or "thin" in hay:
        rank -= 2
    if "bold" in hay or "black" in hay or "heavy" in hay:
        rank -= 1
    if root.startswith("/System") or root.startswith("C:/"):
        rank += 1
    return rank


def discovered_fonts() -> dict[str, list[dict]]:
    """每族最多两个候选，系统 Regular/Medium 优先。"""
    global _DISCOVERED
    if _DISCOVERED is not None:
        return _DISCOVERED
    pools: dict[str, list[dict]] = {f["key"]: [] for f in FAMILIES}
    for root in _ROOTS:
        if not os.path.isdir(root):
            continue
        paths = sorted(glob.glob(os.path.join(root, "**", "*.[to]tf"), recursive=True)
                       + glob.glob(os.path.join(root, "**", "*.ttc"), recursive=True))
        for path in paths:
            base = os.path.basename(path).lower()
            try:
                family_name = ImageFont.truetype(path, 20, index=0).getname()[0].lower()
            except Exception:
                continue
            hay = f"{base} {family_name}"
            for fam in FAMILIES:
                if any(k in hay for k in fam["match"]):
                    pools[fam["key"]].append({**fam, "path": path,
                                              "rank": _weight_rank(hay, root)})
    _DISCOVERED = {k: sorted(v, key=lambda d: -d["rank"])[:3] for k, v in pools.items()}
    return _DISCOVERED


def _tight_mask(gray: np.ndarray) -> np.ndarray | None:
    if gray.size == 0:
        return None
    _, bw = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
    ys, xs = np.where(bw > 0)
    if len(xs) < 8:
        return None
    return bw[ys.min():ys.max() + 1, xs.min():xs.max() + 1]


def _render_mask(path: str, text: str, size: int) -> np.ndarray | None:
    try:
        font = ImageFont.truetype(path, max(8, size), index=0)
    except Exception:
        return None
    pad = max(4, size // 2)
    canvas = Image.new("L", (size * (len(text) + 2) + pad * 2, size * 3), 255)
    ImageDraw.Draw(canvas).text((pad, pad), text, font=font, fill=0)
    return _tight_mask(np.array(canvas))


def _soft(mask: np.ndarray) -> np.ndarray:
    small = cv2.resize(mask, (64, 64), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    return cv2.GaussianBlur(small, (0, 0), 1.6).ravel()


def _score(a: np.ndarray, b: np.ndarray) -> float:
    va, vb = _soft(a), _soft(b)
    na, nb = np.linalg.norm(va), np.linalg.norm(vb)
    if na == 0 or nb == 0:
        return 0.0
    return float(np.dot(va, vb) / (na * nb))


def match_font(gray_crop: np.ndarray, text: str) -> dict | None:
    """返回 {key,label,css,score}；字形太少或比对置信不足返回 None（不瞎猜）。"""
    mask = _tight_mask(gray_crop)
    if mask is None or not text.strip():
        return None
    best: dict | None = None
    for fam_key, cands in discovered_fonts().items():
        for fam in cands:
            for scale in (1.0, 0.85, 1.15):
                rendered = _render_mask(fam["path"], text, int(mask.shape[0] * scale))
                if rendered is None:
                    continue
                score = _score(mask, rendered)
                if best is None or score > best["score"]:
                    best = {"key": fam_key, "label": fam["label"], "css": fam["css"],
                            "score": round(score, 2)}
    if best is None or best["score"] < 0.6:
        return None
    return best