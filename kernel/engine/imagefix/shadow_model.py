"""可选 AI 高清文档去阴影模型（DocShadow-ONNX / GCDRNet 路线）——低频增益场推理。

核心思路：不直接让网络吐出低分 RGB 成品（避免 4K 扫描件文字发糊），而是将原图缩放到模型尺寸
推理出干净参考图 `pred_low`，反算归一化低频光照增益场 `G_low = pred_low / max(inp_low, 16)`，
再双线性上采样到原始全分辨率与原图逐像素相乘，既抹除硬阴影又 100% 保留原图文字笔画锐度。
"""

from __future__ import annotations

import os
import time
from pathlib import Path

import cv2
import numpy as np

from kernel.shared import inference, paths

MODULE = "imagefix"
WEIGHT_NAMES = ("docshadow.onnx", "docshadow.ort")
ENV_MODEL = "ANTTOOLBOX_DOCSHADOW_MODEL"
DEFAULT_SIZE = 512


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
    """返回 AI 去阴影模型当前是否可用，不抛异常。"""
    p = model_path()
    if p is None:
        return {
            "available": False,
            "model": None,
            "reason": "WEIGHT_MISSING",
            "detail": f"未找到 {WEIGHT_NAMES[0]}（可通过 {ENV_MODEL} 指定路径）",
        }
    plan = inference.detect_providers()
    if not plan.ort_available:
        return {
            "available": False,
            "model": str(p),
            "reason": "ORT_UNAVAILABLE",
            "detail": plan.note or "onnxruntime 未安装",
        }
    return {"available": True, "model": str(p), "reason": None, "detail": None}


def deshadow_gain_field(rgb: np.ndarray, *, path: str | Path | None = None) -> dict:
    """用 ONNX 模型预测低频阴影增益场并上采样应用到原图。"""
    p = Path(path) if path is not None else model_path()
    if p is None or not p.is_file():
        return {"applied": False, "reason": "WEIGHT_MISSING", "model": None, "image": rgb}

    opened = inference.open_model(p, module=MODULE)
    if not opened.ok or opened.session is None:
        return {"applied": False, "reason": opened.reason or "LOAD_FAILED", "model": str(p), "image": rgb}

    sess = opened.session
    inp_meta = sess.get_inputs()[0]
    in_shape = inp_meta.shape
    in_h = int(in_shape[2]) if len(in_shape) == 4 and isinstance(in_shape[2], int) and in_shape[2] >= 64 else DEFAULT_SIZE
    in_w = int(in_shape[3]) if len(in_shape) == 4 and isinstance(in_shape[3], int) and in_shape[3] >= 64 else DEFAULT_SIZE

    arr = np.ascontiguousarray(np.asarray(rgb, dtype=np.uint8))
    H, W = arr.shape[:2]
    t0 = time.perf_counter()

    low = cv2.resize(arr, (in_w, in_h), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    feed = low.transpose(2, 0, 1)[None].astype(np.float32)
    out = np.asarray(sess.run(None, {inp_meta.name: feed})[0], dtype=np.float32)
    if out.ndim == 4:
        out = out[0]
    if out.shape[0] == 3:
        pred_low = out.transpose(1, 2, 0)
    else:
        pred_low = out
    if pred_low.shape[:2] != (in_h, in_w):
        pred_low = cv2.resize(pred_low, (in_w, in_h), interpolation=cv2.INTER_LINEAR)
    # 兼容 [0, 1] 或 [0, 255] 输出范围
    if float(pred_low.max()) > 1.5:
        pred_low = pred_low / 255.0
    pred_low = np.clip(pred_low, 0.0, 1.0)

    # 低频增益场：对高频像素微平滑，防止低分推理振铃映射到原图笔画上
    gain_low = np.clip(pred_low / np.maximum(low, 16.0 / 255.0), 0.75, 4.0).astype(np.float32)
    gain_low = cv2.GaussianBlur(gain_low, (5, 5), 0)
    gain_full = cv2.resize(gain_low, (W, H), interpolation=cv2.INTER_LINEAR)
    enhanced = np.clip(arr.astype(np.float32) * gain_full, 0.0, 255.0).astype(np.uint8)

    return {
        "applied": True,
        "reason": None,
        "model": str(p),
        "image": enhanced,
        "mean_gain": round(float(gain_low.mean()), 3),
        "ms": round((time.perf_counter() - t0) * 1000, 2),
    }
