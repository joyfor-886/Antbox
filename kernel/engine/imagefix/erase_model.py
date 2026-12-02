"""可选 AI 试卷去手写分割模型（HandWritingEraser-ONNX，MIT 路线）——只做掩膜推理，缺席如实回报。

支持两类标准 ONNX 语义分割输出契约：
1. 三分类分割 `(1, 3, H, W)`：通道 0=背景、1=印刷体、2=手写体（如 DeepLabV3+ / HandWritingEraser-Pytorch）；
2. 单/双通道手写前景 logits `(1, 1, H, W)` 或 `(1, 2, H, W)`。

大图自动按 512×512 重叠滑窗（stride=384，汉宁窗加权融合）推理，避免 4K 试卷内存溢出；
推理得到的 `handwriting_mask` 与 `printed_mask` 交由 `erase.py` 做印刷线保护与非墨纸底场重建。
"""

from __future__ import annotations

import os
import time
from pathlib import Path

import cv2
import numpy as np

from kernel.engine.imagefix import erase as engine_erase
from kernel.shared import inference, paths

MODULE = "imagefix"
WEIGHT_NAMES = ("handwriting_eraser.onnx", "handwriting_eraser.ort")
ENV_MODEL = "ANTTOOLBOX_HANDWRITING_MODEL"
DEFAULT_TILE = 512
DEFAULT_STRIDE = 384


def model_path() -> Path | None:
    """按环境变量 → 内核/用户权重目录 → `~/.anttoolbox/models` 顺序找权重。"""
    env = os.environ.get(ENV_MODEL, "").strip()
    if env:
        p = Path(env).expanduser()
        if p.is_file():
            return p
    for name in WEIGHT_NAMES:
        hit = paths.weight_path(name, MODULE)
        if hit is not None:
            return hit
        home = Path.home() / ".anttoolbox" / "models" / name
        if home.is_file():
            return home
    return None


def availability() -> dict:
    """返回手写擦除模型当前是否可用，不抛异常。"""
    p = model_path()
    if p is None:
        return {
            "available": False,
            "model": None,
            "reason": "WEIGHT_MISSING",
            "detail": f"未找到 {WEIGHT_NAMES[0]}（可通过 {ENV_MODEL} 指定路径）",
        }
    plan = inference.detect_providers()
    if plan.tier == "none":
        return {
            "available": False,
            "model": str(p),
            "reason": "ORT_UNAVAILABLE",
            "detail": (plan.reasons[0] if plan.reasons else None) or "onnxruntime 未安装",
        }
    return {"available": True, "model": str(p), "reason": None, "detail": None}


def _hann2d(h: int, w: int) -> np.ndarray:
    wy = np.hanning(h).astype(np.float32)
    wx = np.hanning(w).astype(np.float32)
    wy = np.maximum(wy, 0.05)
    wx = np.maximum(wx, 0.05)
    return wy[:, None] * wx[None, :]


def _tile_starts(length: int, tile: int, stride: int) -> list[int]:
    if length <= tile:
        return [0]
    starts = list(range(0, length - tile + 1, stride))
    if starts[-1] + tile < length:
        starts.append(length - tile)
    return starts


def _softmax(logits: np.ndarray, axis: int = 0) -> np.ndarray:
    m = np.max(logits, axis=axis, keepdims=True)
    e = np.exp(np.clip(logits - m, -40.0, 40.0))
    return e / np.maximum(np.sum(e, axis=axis, keepdims=True), 1e-8)


def _infer_tile(sess, input_name: str, tile_rgb: np.ndarray, tile_h: int, tile_w: int) -> tuple[np.ndarray, np.ndarray | None]:
    """对单块 tile_rgb 推理，返回 (handwriting_prob, printed_prob_or_none)。

    `sess` 是 `inference.open_model` 的封装（`run(feeds)` 只收一个字典），不是裸 onnxruntime 会话。
    """
    h0, w0 = tile_rgb.shape[:2]
    if h0 != tile_h or w0 != tile_w:
        pad = np.full((tile_h, tile_w, 3), 255, dtype=np.uint8)
        pad[:h0, :w0] = tile_rgb
        inp_img = pad
    else:
        inp_img = tile_rgb

    x = (inp_img.astype(np.float32) / 255.0).transpose(2, 0, 1)[None]
    raw = np.asarray(sess.run({input_name: x})[0], dtype=np.float32)
    if raw.ndim == 4:
        raw = raw[0]
    elif raw.ndim == 2:
        raw = raw[None]

    c, oh, ow = raw.shape
    if c >= 3:
        probs = _softmax(raw[:3], axis=0)
        hw = probs[2]
        pr = probs[1]
    elif c == 2:
        probs = _softmax(raw, axis=0)
        hw = probs[1]
        pr = None
    else:
        hw = 1.0 / (1.0 + np.exp(-np.clip(raw[0], -40.0, 40.0)))
        pr = None

    if oh != tile_h or ow != tile_w:
        hw = cv2.resize(hw, (tile_w, tile_h), interpolation=cv2.INTER_LINEAR)
        if pr is not None:
            pr = cv2.resize(pr, (tile_w, tile_h), interpolation=cv2.INTER_LINEAR)
    return hw[:h0, :w0], (pr[:h0, :w0] if pr is not None else None)


def predict_masks(
    rgb: np.ndarray,
    *,
    path: str | Path | None = None,
    hw_thresh: float = 0.5,
    printed_thresh: float = 0.45,
) -> dict:
    """滑窗推理整页手写掩膜与印刷体掩膜。"""
    p = Path(path) if path is not None else model_path()
    if p is None or not p.is_file():
        return {"applied": False, "reason": "WEIGHT_MISSING", "model": None}

    opened = inference.open_model(p, module=MODULE)
    if not opened.ready:
        plan = opened.provider
        return {"applied": False,
                "reason": "ORT_UNAVAILABLE" if plan is not None and plan.tier == "none" else "LOAD_FAILED",
                "model": str(p), "detail": opened.info.detail}

    input_name, in_shape, _dtype = opened.info.inputs[0]
    tile_h = int(in_shape[2]) if len(in_shape) == 4 and isinstance(in_shape[2], int) and in_shape[2] >= 64 else DEFAULT_TILE
    tile_w = int(in_shape[3]) if len(in_shape) == 4 and isinstance(in_shape[3], int) and in_shape[3] >= 64 else DEFAULT_TILE
    stride_y = max(64, int(tile_h * 0.75))
    stride_x = max(64, int(tile_w * 0.75))

    arr = np.ascontiguousarray(np.asarray(rgb, dtype=np.uint8))
    H, W = arr.shape[:2]
    t0 = time.perf_counter()

    hw_acc = np.zeros((H, W), dtype=np.float32)
    pr_acc = np.zeros((H, W), dtype=np.float32)
    w_acc = np.zeros((H, W), dtype=np.float32)
    has_printed = False

    for y0 in _tile_starts(H, tile_h, stride_y):
        y1 = min(H, y0 + tile_h)
        for x0 in _tile_starts(W, tile_w, stride_x):
            x1 = min(W, x0 + tile_w)
            hw_tile, pr_tile = _infer_tile(opened, input_name, arr[y0:y1, x0:x1], tile_h, tile_w)
            win = _hann2d(y1 - y0, x1 - x0)
            hw_acc[y0:y1, x0:x1] += hw_tile * win
            w_acc[y0:y1, x0:x1] += win
            if pr_tile is not None:
                pr_acc[y0:y1, x0:x1] += pr_tile * win
                has_printed = True

    w_safe = np.maximum(w_acc, 1e-6)
    hw_prob = hw_acc / w_safe
    hw_mask = (hw_prob >= float(hw_thresh)).astype(np.uint8) * 255
    pr_mask = ((pr_acc / w_safe) >= float(printed_thresh)).astype(np.uint8) * 255 if has_printed else None

    return {
        "applied": True,
        "reason": None,
        "model": str(p),
        "handwriting_mask": hw_mask,
        "printed_mask": pr_mask,
        "hw_px": int((hw_mask > 0).sum()),
        "printed_px": int((pr_mask > 0).sum()) if pr_mask is not None else 0,
        "ms": round((time.perf_counter() - t0) * 1000, 2),
    }


def erase_handwriting_ai(
    rgb: np.ndarray,
    *,
    brush: np.ndarray | None = None,
    restore: np.ndarray | None = None,
    avoid_printed_lines: bool = True,
    path: str | Path | None = None,
) -> dict:
    """AI 手写分割 + 可选手动笔刷叠加 + 印刷体保护 + 非墨纸底场重建。"""
    pred = predict_masks(rgb, path=path)
    if not pred.get("applied"):
        return pred

    hw_mask = pred["handwriting_mask"]
    pr_mask = pred.get("printed_mask")
    H, W = hw_mask.shape[:2]

    # AI 手写掩膜做适度 5px 膨胀以覆盖笔迹边缘抗锯齿墨晕，避免残留细边
    combined = engine_erase.dilate_brush(hw_mask, 5)
    if brush is not None and np.any(brush):
        combined = np.maximum(combined, engine_erase.dilate_brush(brush, engine_erase.BRUSH_DILATE_PX))
    if restore is not None and np.any(restore):
        combined[restore > 0] = 0

    if avoid_printed_lines:
        prot_res = engine_erase.protect(rgb, combined)
        final_mask = prot_res["mask"]
        protected = prot_res["protected"] > 0
        if pr_mask is not None and np.any(pr_mask):
            # 对印刷文字核心区做轻微保护，防止交叉笔画误擦印刷题干
            pr_core = cv2.erode((pr_mask > 0).astype(np.uint8), np.ones((2, 2), np.uint8)) > 0
            final_mask = final_mask.copy()
            final_mask[pr_core] = 0
            protected = protected | pr_core
        prot_info = {
            "mask": final_mask,
            "protected": protected.astype(np.uint8) * 255,
            "components": prot_res["components"],
            "protected_px": int(protected.sum()),
            "removed_px": int(prot_res["removed_px"]),
            "n_rules": int(prot_res["n_rules"]),
        }
    else:
        prot_info = {
            "mask": combined,
            "protected": np.zeros((H, W), dtype=np.uint8),
            "components": [],
            "protected_px": 0,
            "removed_px": 0,
            "n_rules": 0,
        }

    fill_res = engine_erase.fill(rgb, prot_info["mask"], protected_mask=prot_info["protected"])
    return {
        "applied": True,
        "rgb": fill_res["rgb"],
        "applied_mask": prot_info["mask"],
        "protection": prot_info,
        "fill": fill_res,
        "model": pred["model"],
        "hw_px": pred["hw_px"],
        "infer_ms": pred["ms"],
    }
