"""可选 AI 高清文档去阴影模型（DocShadow-ONNX / GCDRNet 路线）——低频增益场推理。

核心思路：不直接让网络吐出低分 RGB 成品（避免 4K 扫描件文字发糊），而是将原图缩放到模型尺寸
推理出干净参考图 `pred_low`，反算归一化低频光照增益场 `G_low = pred_luma / max(inp_luma, 16)`，
再双线性上采样到原始全分辨率与原图逐像素**按标量**相乘（三通道同增益）——既抹除硬阴影、
100% 保留原图文字笔画锐度，又不会像逐通道比值那样把纸面推向模型偏好的颜色。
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
CATALOG_ID = "docshadow-onnx"
DEFAULT_SIZE = 512

# 与 color.py 的 `_LUMA` 同一组权重：增益场只在亮度通道估计
LUMA = np.array([0.299, 0.587, 0.114], np.float32)

EXPECTED = [
    ("docshadow.onnx", "可选：AI 强去阴影（DocShadow）；在「设置 → 本地模型」安装，"
                       "或放到 models/imagefix/；缺失时这一档自动回退常规去阴影"),
]


def register_expected_weights() -> None:
    """登记进底座清单，让 `cli status` / 设置页看得见这一档装没装（与 geometry/quadmodel 同法）。"""
    rows = paths.EXPECTED_WEIGHTS.setdefault(MODULE, [])
    for row in EXPECTED:
        if row not in rows:
            rows.append(row)


def _installed_path() -> Path | None:
    """「设置 → 本地模型」装好的那份：走 model_registry，与 dewarp/高清重绘同一条路。

    安装件落在 `models/user/<id>/`，不在 `paths.weight_candidates` 的查找链里；
    只查扁平目录的话，用户在界面上装完权重，这里仍会报 WEIGHT_MISSING。
    """
    from kernel.shared import model_registry

    try:
        record = model_registry.resolve(CATALOG_ID)
    except Exception:
        # 没装 / model.json 损坏 / 文件被删：都按「这一路没有」处理，交给下一级查找。
        return None
    paths_ = record.get("filePaths") or []
    if not paths_:
        return None
    p = Path(paths_[0])
    return p if p.is_file() else None


def model_path() -> Path | None:
    """按环境变量 → 内核/用户权重目录 → `~/.anttoolbox/models` → 已安装模型库 顺序找权重。"""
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
    return _installed_path()


def availability() -> dict:
    """返回 AI 去阴影模型当前是否可用，不抛异常。"""
    p = model_path()
    if p is None:
        return {
            "available": False,
            "model": None,
            "reason": "WEIGHT_MISSING",
            "detail": f"未找到 {WEIGHT_NAMES[0]}：可在「设置 → 本地模型」给 DocShadow 选一份本地 ONNX，"
                      f"或放到 models/imagefix/，或用 {ENV_MODEL} 指定路径",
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


def deshadow_gain_field(rgb: np.ndarray, *, path: str | Path | None = None) -> dict:
    """用 ONNX 模型预测低频阴影增益场并上采样应用到原图。"""
    p = Path(path) if path is not None else model_path()
    if p is None or not p.is_file():
        return {"applied": False, "reason": "WEIGHT_MISSING", "model": None, "image": rgb}

    opened = inference.open_model(p, module=MODULE)
    if not opened.ready:
        plan = opened.provider
        return {"applied": False,
                "reason": "ORT_UNAVAILABLE" if plan is not None and plan.tier == "none" else "LOAD_FAILED",
                "model": str(p), "image": rgb, "detail": opened.info.detail}

    input_name, in_shape, _dtype = opened.info.inputs[0]
    in_h = int(in_shape[2]) if len(in_shape) == 4 and isinstance(in_shape[2], int) and in_shape[2] >= 64 else DEFAULT_SIZE
    in_w = int(in_shape[3]) if len(in_shape) == 4 and isinstance(in_shape[3], int) and in_shape[3] >= 64 else DEFAULT_SIZE

    arr = np.ascontiguousarray(np.asarray(rgb, dtype=np.uint8))
    H, W = arr.shape[:2]
    t0 = time.perf_counter()

    low = cv2.resize(arr, (in_w, in_h), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    feed = low.transpose(2, 0, 1)[None].astype(np.float32)
    out = np.asarray(opened.run({input_name: feed})[0], dtype=np.float32)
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

    # 低频增益场**只从亮度算**：模型逐通道输出的比值会顺手改颜色 ——
    # 13 份样张实测里，逐通道增益把纸面 R−B 最高放大过 +94（经典档同批只有 +5 上下），
    # 一页暖白纸会被推成品红。阴影是照明问题，不该动色度，所以这里是标量场。
    pred_luma = pred_low @ LUMA
    low_luma = low @ LUMA
    gain_low = np.clip(pred_luma / np.maximum(low_luma, 16.0 / 255.0), 0.75, 4.0).astype(np.float32)
    # 对高频像素微平滑，防止低分推理振铃映射到原图笔画上
    gain_low = cv2.GaussianBlur(gain_low, (5, 5), 0)
    gain_full = cv2.resize(gain_low, (W, H), interpolation=cv2.INTER_LINEAR)
    enhanced = np.clip(arr.astype(np.float32) * gain_full[..., None], 0.0, 255.0).astype(np.uint8)

    return {
        "applied": True,
        "reason": None,
        "model": str(p),
        "image": enhanced,
        "mean_gain": round(float(gain_low.mean()), 3),
        "ms": round((time.perf_counter() - t0) * 1000, 2),
    }
