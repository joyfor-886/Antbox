"""标签 OCR：rapidocr 优先，macOS 上再并一路系统 Vision 补漏（双引擎取并集）。

rapidocr 的检测器会整行漏掉某些印刷体标签（实测宋体「编号：」阈值调低也检不出），
Vision 对 macOS 系统字体的召回更稳；两路都只回「文字 + 像素框」，
字体/字号/列绑定在 fonts.py 与能力层做。
非 macOS 只有 rapidocr；都没有 → DEPENDENCY_MISSING（装机状态，不是故障），
界面据此提示装包，载入点几何识别不受影响（那条路只依赖 cv2）。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

import numpy as np

from kernel.api.errors import KernelError

_RAPID = None
_VISION_BIN: Path | None = None
# 首跑编译 / 首次加载 RapidOCR 都可能被两个批量任务同时触发：
# 并发 swiftc 写同一个输出路径会得到损坏的二进制，并发 RapidOCR() 会把模型加载两遍。
_INIT_LOCK = threading.Lock()

SWIFT_SOURCE = Path(__file__).with_name("vision_ocr.swift")


def _rapid():
    global _RAPID
    if _RAPID is None:
        with _INIT_LOCK:
            if _RAPID is None:
                from rapidocr_onnxruntime import RapidOCR
                _RAPID = RapidOCR()
    return _RAPID


def _vision(rgb: np.ndarray) -> list[dict]:
    """系统 Vision 兜底：swift 脚本首跑编译成二进制缓存，之后直接 exec。"""
    global _VISION_BIN
    import cv2
    with _INIT_LOCK:
        if _VISION_BIN is None or not _VISION_BIN.exists():
            cache = Path(tempfile.gettempdir()) / "anttoolbox-vision-ocr"
            cache.mkdir(exist_ok=True)
            binpath = cache / "vision_ocr"
            if not binpath.exists():
                # 先编到临时名再原子替换：编译中途崩溃时不会在缓存里留下半截二进制，
                # 下次 `exists()` 为真就会直接 exec 一个坏文件。
                tmp_bin = binpath.with_suffix(".tmp")
                proc = subprocess.run(["swiftc", "-O", str(SWIFT_SOURCE), "-o", str(tmp_bin)],
                                      capture_output=True, text=True, timeout=180)
                if proc.returncode != 0:
                    tmp_bin.unlink(missing_ok=True)
                    raise KernelError("DEPENDENCY_MISSING",
                                      "系统 Vision 兜底编译失败：" + proc.stderr[-300:],
                                      retryable=False)
                os.replace(tmp_bin, binpath)
            _VISION_BIN = binpath
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
        tmp = Path(fh.name)
    try:
        cv2.imwrite(str(tmp), cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
        proc = subprocess.run([str(_VISION_BIN), str(tmp)],
                              capture_output=True, text=True, timeout=120)
        if proc.returncode != 0:
            raise KernelError("DEPENDENCY_MISSING",
                              "系统 Vision 识别失败：" + proc.stderr[-300:], retryable=False)
        rows = json.loads(proc.stdout or "[]")
    finally:
        tmp.unlink(missing_ok=True)
    return [{"text": r["text"], "x": float(r["x"]), "y": float(r["y"]),
             "w": float(r["w"]), "h": float(r["h"]),
             "confidence": float(r.get("confidence", 0.9))} for r in rows]


def _iou(a: dict, b: dict) -> float:
    ix = max(0.0, min(a["x"] + a["w"], b["x"] + b["w"]) - max(a["x"], b["x"]))
    iy = max(0.0, min(a["y"] + a["h"], b["y"] + b["h"]) - max(a["y"], b["y"]))
    inter = ix * iy
    if inter <= 0:
        return 0.0
    return inter / (a["w"] * a["h"] + b["w"] * b["h"] - inter)


def ocr_boxes(rgb: np.ndarray) -> tuple[list[dict], str]:
    """返回 (文字框列表, 引擎名)。框为像素坐标、左上原点。"""
    try:
        import rapidocr_onnxruntime  # noqa: F401
    except ImportError:
        if sys.platform == "darwin" and SWIFT_SOURCE.exists():
            return _vision(rgb), "macos-vision"
        raise KernelError(
            "DEPENDENCY_MISSING",
            "标签识别需要 OCR 引擎：请在内核环境执行 "
            "`pip install rapidocr-onnxruntime` 后重试（载入点几何识别不依赖它）。",
            retryable=False, details={"install": "pip install rapidocr-onnxruntime"})
    engine = _rapid()
    result, _ = engine(rgb)
    boxes = []
    for row in result or []:
        pts, text, score = row[0], row[1], float(row[2])
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        x, y = min(xs), min(ys)
        boxes.append({"text": str(text), "x": float(x), "y": float(y),
                      "w": float(max(xs) - x), "h": float(max(ys) - y),
                      "confidence": score})
    name = "rapidocr"
    if sys.platform == "darwin" and SWIFT_SOURCE.exists():
        try:
            extra = _vision(rgb)
        except Exception:
            extra = []                      # 补漏是 best-effort，坏了不拖垮主引擎
        added = 0
        for b in extra:
            if all(_iou(b, e) < 0.3 for e in boxes):
                boxes.append(b)
                added += 1
        if added:
            name = "rapidocr+vision"
    return boxes, name