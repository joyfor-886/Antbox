"""方向检测：判断整页是否上下颠倒（0° / 180°），只给建议，不自动翻。

做法：用**关闭角度分类器**的 RapidOCR 分别识别原图与旋转 180° 的图，比较
「有效文本行数 × 置信度」的得分。角度分类器会把倒置文本也转正识别，必须关掉；
macOS 的系统 Vision 同样会做方向归一，所以这里只走 RapidOCR。
OCR 未安装 → DEPENDENCY_MISSING（装机状态，不是故障），界面提示安装或人工翻。
"""

from __future__ import annotations

import cv2
import numpy as np

from kernel.api.errors import KernelError

LONG_SIDE = 1200
MIN_LINES = 3
RATIO = 1.5
MIN_SCORE = 5.0
MIN_CONFIDENCE = 0.3

_ENGINE = None


def _engine():
    global _ENGINE
    if _ENGINE is None:
        try:
            from rapidocr_onnxruntime import RapidOCR
        except ImportError as exc:
            raise KernelError(
                "DEPENDENCY_MISSING",
                "方向检测需要 OCR 引擎：请在内核环境执行 "
                "`pip install rapidocr-onnxruntime` 后重试；也可以手动点「翻正 180°」。",
                retryable=False, details={"install": "pip install rapidocr-onnxruntime"}) from exc
        _ENGINE = RapidOCR(use_angle_cls=False)
    return _ENGINE


def _score(rgb: np.ndarray) -> dict:
    result, _ = _engine()(rgb)
    valid = []
    for row in result or []:
        text = str(row[1]).strip()
        conf = float(row[2])
        if len(text) >= 2 and conf >= 0.35:
            valid.append((text, conf))
    lines = len(valid)
    score = sum(conf * min(len(text), 20) for text, conf in valid)
    mean = (sum(conf for _, conf in valid) / lines) if lines else 0.0
    return {"lines": lines, "score": round(float(score), 1), "mean_confidence": round(float(mean), 3)}


def decide_orientation(upright: dict, flipped: dict) -> dict:
    """纯函数：把两向读数变成建议，便于单测与调参。"""
    lines0 = int(upright.get("lines") or 0)
    lines180 = int(flipped.get("lines") or 0)
    score0 = float(upright.get("score") or 0.0)
    score180 = float(flipped.get("score") or 0.0)
    best = max(score0, score180)

    suggestion = None
    if max(lines0, lines180) >= MIN_LINES and best >= MIN_SCORE:
        if score180 >= score0 * RATIO and lines180 >= MIN_LINES:
            suggestion = 180
        elif score0 >= score180 * RATIO and lines0 >= MIN_LINES:
            suggestion = 0
    confidence = abs(score0 - score180) / max(1.0, best)
    if suggestion is None or confidence < MIN_CONFIDENCE:
        suggestion = None
    return {
        "suggestion": suggestion,
        "confidence": round(float(min(1.0, confidence)), 3),
    }


def detect(rgb: np.ndarray) -> dict:
    h, w = rgb.shape[:2]
    long_side = max(h, w)
    if long_side > LONG_SIDE:
        scale = LONG_SIDE / float(long_side)
        rgb = cv2.resize(rgb, (max(1, int(w * scale)), max(1, int(h * scale))),
                         interpolation=cv2.INTER_AREA)
    upright = _score(rgb)
    flipped = _score(np.rot90(rgb, 2))
    verdict = decide_orientation(upright, flipped)
    return {
        **verdict,
        "engine": "rapidocr-no-cls",
        "lines": {"upright": upright["lines"], "rotated": flipped["lines"]},
        "scores": {"upright": upright["score"], "rotated": flipped["score"]},
        "mean_confidence": {
            "upright": upright["mean_confidence"],
            "rotated": flipped["mean_confidence"],
        },
        "note": "只给建议；应用后请人工扫一眼确认。无文本/文本过少的页会返回 null。",
    }
