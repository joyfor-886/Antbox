"""可选的四角模型初值（DocQuadNet-256 一类 ONNX）—— **只做初值，缺席就如实报未启用**。

为什么要有这一层（P2-B）：`classical.detect_quad` 在低对比/贴画幅时会给出假边（实测
小票右边被贴到照片边界 x≈793）。一个轻量四角回归模型（4~13MB，Apache-2.0，CPU 几十
ms）能显著改善初值。但它必须**可缺席**：没有 `onnxruntime` 或没有权重时，
`availability()` 就返回 available=False，调用方静默回退到 `classical`，并在回报里
写清 `quad_source` 与原因，绝不伪造角点。

权重放置（任一）：
* 环境变量 `ANTTOOLBOX_DOCQUAD_MODEL` 指向 .onnx / .ort 文件；
* 默认路径 `~/.anttoolbox/models/docquadnet256.onnx`（或同名 `.ort`，
  DocQuadNet-256 官方就是 ORT 格式，扩展名不影响 onnxruntime 加载）。

模型输出契约（不满足就报 OUTPUT_UNSUPPORTED，不猜）：
* **热图**（DocQuadNet-256 实测形态）：`corner_heatmaps` 为 `(1, 4, S, S)`，
  四个通道按 TL/TR/BR/BL；另输出 `mask_logits` `(1, 1, S, S)`（`_decode_mask_logits`
  提取纸张连通域轮廓并做四线拟合求交，与热图四角一并送入几何自检择优）。
  每通道取峰值格（3×3 soft-argmax 求亚格），再按 `size/S` 换算回 letterbox 输入坐标；
* **四角回归**：shape 为 `(1, 4, 2)`、`(4, 2)`、`(1, 8)` 或 `(8,)`：4 个角点的归一化
  `[x, y]`，按**letterbox 后的 256×256 输入坐标**归一化；若最后一维是 9，
  第 9 个值是置信度（0~1）。

实测权重：DocQuadNet-256（MakeACopy，Apache-2.0，13MB，ONNX/ORT opset17），
直接 `onnxruntime` 加载即可（扩展名不影响）。热图峰值是 **logits 不是概率**，
所以只拿它的「突出度」作参考，是否可信一律由几何 sanity 判。
"""

from __future__ import annotations

import importlib.util
import os
import threading
from pathlib import Path

import cv2
import numpy as np

from kernel.shared import paths

MODULE = "imagefix"
WEIGHT_NAMES = ("docquadnet256.ort", "docquadnet256.onnx")
EXPECTED = [
    (WEIGHT_NAMES[0], "可选：四角初值模型 DocQuadNet-256（Apache-2.0，13MB），"
                      "缺失则回退经典找边，不影响出图"),
]

ENV_MODEL = "ANTTOOLBOX_DOCQUAD_MODEL"
ENV_NORM = "ANTTOOLBOX_DOCQUAD_NORM"
ENV_INPUT = "ANTTOOLBOX_DOCQUAD_INPUT"          # 默认 256
DEFAULT_MODEL = Path.home() / ".anttoolbox" / "models" / "docquadnet256.onnx"
DEFAULT_NORM = "zero_one"

REASON_NO_DEPENDENCY = "DEPENDENCY_MISSING"
REASON_NO_WEIGHT = "WEIGHT_MISSING"
REASON_LOAD_FAILED = "LOAD_FAILED"
REASON_INFER_FAILED = "INFER_FAILED"
REASON_OUTPUT_UNSUPPORTED = "OUTPUT_UNSUPPORTED"
REASON_INVALID_QUAD = "INVALID_QUAD"

_session_cache: dict = {}
_session_lock = threading.Lock()


def register_expected_weights() -> None:
    """登记进底座清单（`cli status` / 设置页据此显示「装没装、该放哪」）。

    **追加而不是覆盖**：imagefix 域的表由 geometry 与 quadmodel 各自贡献，
    晚注册的那一方不能把早注册的 UVDoc 行冲掉。
    """
    rows = paths.EXPECTED_WEIGHTS.setdefault(MODULE, [])
    for row in EXPECTED:
        if row not in rows:
            rows.append(row)


def model_path() -> Path | None:
    """按查找链找权重：环境变量 → 安装包/仓库 models/imagefix → ~/.anttoolbox/models。

    `.ort` 与 `.onnx` 都是合法容器（DocQuadNet-256 官方发 ORT 格式），扩展名不影响
    onnxruntime 加载，但**必须保留后缀**——按 stem 拼路径是踩过的坑。
    """
    raw = os.environ.get(ENV_MODEL, "").strip()
    if raw:
        path = Path(raw).expanduser()
        return path if path.is_file() else None
    for name in WEIGHT_NAMES:
        hit = paths.weight_path(name, MODULE)
        if hit is not None:
            return hit
    for suffix in (".onnx", ".ort"):
        path = DEFAULT_MODEL.with_suffix(suffix)
        if path.is_file():
            return path
    return None


def availability() -> dict:
    """能不能用模型，以及不能用的**确切**原因。"""
    if importlib.util.find_spec("onnxruntime") is None:
        return {"available": False, "reason": REASON_NO_DEPENDENCY,
                "detail": "未安装 onnxruntime", "model": None}
    path = model_path()
    if path is None:
        return {"available": False, "reason": REASON_NO_WEIGHT,
                "detail": f"未找到权重（{ENV_MODEL} 或 {DEFAULT_MODEL}）", "model": None}
    return {"available": True, "reason": None, "detail": None, "model": str(path)}


def _input_size() -> int:
    try:
        n = int(os.environ.get(ENV_INPUT, "256"))
    except ValueError:
        n = 256
    return n if 64 <= n <= 1024 else 256


def _session(path: str):
    """按 mtime 缓存 session，避免每次导入都重新加载。"""
    key = (path, os.path.getmtime(path))
    with _session_lock:
        hit = _session_cache.get(key)
        if hit is not None:
            return hit
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 1
        opts.inter_op_num_threads = 1
        opts.log_severity_level = 3
        sess = ort.InferenceSession(path, sess_options=opts, providers=["CPUExecutionProvider"])
        _session_cache.clear()
        _session_cache[key] = sess
        return sess


def _letterbox(rgb: np.ndarray, size: int):
    """等比缩放到 size×size、居中补边；返回 (NCHW float32 输入, 缩放, pad_x, pad_y)。"""
    h, w = rgb.shape[:2]
    scale = min(size / float(w), size / float(h))
    nw, nh = max(1, int(round(w * scale))), max(1, int(round(h * scale)))
    resized = cv2.resize(rgb, (nw, nh), interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR)
    canvas = np.zeros((size, size, 3), np.float32)
    px, py = (size - nw) // 2, (size - nh) // 2
    canvas[py:py + nh, px:px + nw] = resized.astype(np.float32)
    norm = os.environ.get(ENV_NORM, DEFAULT_NORM).strip().lower()
    if norm == "imagenet":
        mean = np.array([123.675, 116.28, 103.53], np.float32)
        std = np.array([58.395, 57.12, 57.375], np.float32)
        canvas = (canvas - mean) / std
    else:
        canvas = canvas / 255.0
    inp = canvas.transpose(2, 0, 1)[None].astype(np.float32)
    return inp, scale, float(px), float(py)


def _peak_subcell(plane: np.ndarray) -> tuple[float, float, float, float]:
    """热图峰值：argmax 峰 + 3×3 soft-argmax 亚格定位。→ (x, y, 峰值, 中位数)

    64×64 热图每格对应 256 输入里的 4px，直接取格心在大图上一格就是几十像素的误差；
    在峰附近做 3×3 softmax 加权重心，把量化误差压到亚格级。峰值是 logits 不是概率，
    所以「峰值 − 中位数」只当突出度用，不当置信度。
    """
    idx = int(np.argmax(plane))
    y, x = np.unravel_index(idx, plane.shape)
    y0, y1 = max(0, y - 1), min(plane.shape[0], y + 2)
    x0, x1 = max(0, x - 1), min(plane.shape[1], x + 2)
    win = plane[y0:y1, x0:x1].astype(np.float64)
    w = np.exp(win - win.max())
    xs = np.arange(x0, x1, dtype=np.float64)
    ys = np.arange(y0, y1, dtype=np.float64)
    cx = float((w.sum(axis=0) * xs).sum() / w.sum())
    cy = float((w.sum(axis=1) * ys).sum() / w.sum())
    return cx, cy, float(plane[y, x]), float(np.median(plane))


def _decode_heatmaps(hm: np.ndarray, scale: float, pad_x: float, pad_y: float,
                     size: int, width: int, height: int) -> dict:
    """`corner_heatmaps (1,4,S,S)` → 原图像素四角（TL/TR/BR/BL 通道序）。"""
    if hm.ndim != 4 or hm.shape[0] != 1 or hm.shape[1] != 4 \
            or hm.shape[2] < 4 or hm.shape[3] < 4:
        return {"applied": False, "quad": None, "confidence": 0.0,
                "reason": REASON_OUTPUT_UNSUPPORTED,
                "detail": f"热图 shape={hm.shape} 不在契约内"}
    grid = hm[0]
    cell = float(size) / float(grid.shape[1])
    pts = np.zeros((4, 2), np.float32)
    prom = np.zeros(4, np.float32)
    for c in range(4):
        cx, cy, peak, med = _peak_subcell(grid[c])
        pts[c] = [(cx + 0.5) * cell, (cy + 0.5) * cell]
        prom[c] = peak - med
    pts[:, 0] = (pts[:, 0] - pad_x) / scale
    pts[:, 1] = (pts[:, 1] - pad_y) / scale
    if not np.all(np.isfinite(pts)):
        return {"applied": False, "quad": None, "confidence": 0.0,
                "reason": REASON_INVALID_QUAD, "detail": "热图峰坐标含 NaN/Inf"}
    pts[:, 0] = np.clip(pts[:, 0], 0, width - 1)
    pts[:, 1] = np.clip(pts[:, 1], 0, height - 1)
    pts = order_corners(pts)
    if not is_sane_quad(pts, width, height):
        return {"applied": False, "quad": None, "confidence": 0.0,
                "reason": REASON_INVALID_QUAD,
                "detail": "热图给出的四角顺序/凸性/面积不合常理"}
    return {"applied": True, "quad": pts, "confidence": round(float(np.clip(prom.min(), 0, 1)), 4),
            "reason": None, "detail": "corner_heatmaps（峰值突出度非校准概率）"}


def _intersect_lines(l1: tuple[float, float, float, float],
                     l2: tuple[float, float, float, float]) -> np.ndarray | None:
    """两条 `cv2.fitLine` 直线 (vx, vy, x0, y0) 求交点。"""
    vx1, vy1, x1, y1 = l1
    vx2, vy2, x2, y2 = l2
    det = vy1 * vx2 - vx1 * vy2
    if abs(det) < 1e-6:
        return None
    dx, dy = x2 - x1, y2 - y1
    t = (dy * vx2 - dx * vy2) / det
    return np.array([x1 + t * vx1, y1 + t * vy1], np.float32)


def _fit_edge_line(pts: np.ndarray, p0: np.ndarray, p1: np.ndarray) -> tuple[float, float, float, float]:
    """用边上内点拟合直线；点数不足时退回端点连线。"""
    if len(pts) >= 4:
        vx, vy, x0, y0 = cv2.fitLine(pts.reshape(-1, 1, 2).astype(np.float32),
                                     cv2.DIST_L2, 0, 0.01, 0.01).reshape(-1)
        return float(vx), float(vy), float(x0), float(y0)
    d = p1 - p0
    norm = float(np.linalg.norm(d))
    if norm < 1e-6:
        return 1.0, 0.0, float(p0[0]), float(p0[1])
    return float(d[0] / norm), float(d[1] / norm), float(p0[0]), float(p0[1])


def _decode_mask_logits(mask: np.ndarray, scale: float, pad_x: float, pad_y: float,
                        size: int, width: int, height: int) -> np.ndarray | None:
    """`mask_logits (1,1,S,S)` → 上采样到 size×size 提最大连通域轮廓 → 四线拟合求交 → 原图四角。"""
    if mask.ndim != 4 or mask.shape[0] != 1 or mask.shape[1] != 1 \
            or mask.shape[2] < 4 or mask.shape[3] < 4:
        return None
    up = cv2.resize(mask[0, 0].astype(np.float32), (size, size), interpolation=cv2.INTER_CUBIC)
    binary = (up > 0.0).astype(np.uint8) * 255
    if binary.max() == 0:
        return None
    contours, _ = cv2.findContours(binary, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    if not contours:
        return None
    largest = max(contours, key=cv2.contourArea)
    if cv2.contourArea(largest) < size * size * 0.02:
        return None

    pts_all = largest.reshape(-1, 2).astype(np.float32)
    hull = cv2.convexHull(largest)
    peri = cv2.arcLength(hull, True)
    approx = cv2.approxPolyDP(hull, 0.02 * peri, True).reshape(-1, 2).astype(np.float32)
    if len(approx) == 4:
        corners = order_corners(approx)
    else:
        corners = order_corners(pts_all)

    edges = [(corners[i], corners[(i + 1) % 4]) for i in range(4)]
    buckets: list[list[np.ndarray]] = [[], [], [], []]
    for p in pts_all:
        best_i = -1
        best_d = 1e9
        for i, (a, b) in enumerate(edges):
            ab = b - a
            seg_len2 = float(np.dot(ab, ab))
            if seg_len2 < 16.0:
                continue
            t = float(np.dot(p - a, ab) / seg_len2)
            if t < 0.12 or t > 0.88:
                continue
            proj = a + t * ab
            dist = float(np.linalg.norm(p - proj))
            if dist <= max(4.0, 0.08 * np.sqrt(seg_len2)) and dist < best_d:
                best_d = dist
                best_i = i
        if best_i >= 0:
            buckets[best_i].append(p)

    lines = [
        _fit_edge_line(np.array(buckets[i], np.float32) if buckets[i] else np.empty((0, 2), np.float32),
                       edges[i][0], edges[i][1])
        for i in range(4)
    ]
    inter = [
        _intersect_lines(lines[3], lines[0]),  # TL
        _intersect_lines(lines[0], lines[1]),  # TR
        _intersect_lines(lines[1], lines[2]),  # BR
        _intersect_lines(lines[2], lines[3]),  # BL
    ]
    if any(p is None for p in inter):
        return None
    pts = np.stack(inter, axis=0).astype(np.float32)
    pts[:, 0] = (pts[:, 0] - pad_x) / scale
    pts[:, 1] = (pts[:, 1] - pad_y) / scale
    if not np.all(np.isfinite(pts)):
        return None
    pts[:, 0] = np.clip(pts[:, 0], 0, width - 1)
    pts[:, 1] = np.clip(pts[:, 1], 0, height - 1)
    pts = order_corners(pts)
    if not is_sane_quad(pts, width, height):
        return None
    return pts


def _decode(outputs, scale: float, pad_x: float, pad_y: float,
            size: int, width: int, height: int, out_names=None) -> dict:
    outs = list(outputs) if isinstance(outputs, (list, tuple)) else [outputs]
    names = list(out_names) if out_names else []
    hm_idx = None
    mask_arr = None
    for i, o in enumerate(outs):
        arr = np.asarray(o, np.float32)
        name = names[i] if i < len(names) else ""
        if hm_idx is None and (name == "corner_heatmaps"
                               or (arr.ndim == 4 and arr.shape[0] == 1 and arr.shape[1] == 4)):
            hm_idx = i
        elif mask_arr is None and (name == "mask_logits"
                                   or (arr.ndim == 4 and arr.shape[0] == 1 and arr.shape[1] == 1)):
            mask_arr = arr

    mask_quad = (_decode_mask_logits(mask_arr, scale, pad_x, pad_y, size, width, height)
                 if mask_arr is not None else None)

    if hm_idx is not None:
        hm_res = _decode_heatmaps(np.asarray(outs[hm_idx], np.float32),
                                  scale, pad_x, pad_y, size, width, height)
        hm_res["mask_quad"] = mask_quad
        return hm_res
    arr = np.asarray(outs[0], np.float32)
    flat = arr.reshape(-1)
    conf = 1.0
    if flat.size == 9:
        pts = flat[:8].reshape(4, 2)
        conf = float(flat[8])
    elif flat.size == 8:
        pts = flat.reshape(4, 2)
    else:
        return {"applied": False, "quad": None, "confidence": 0.0,
                "reason": REASON_OUTPUT_UNSUPPORTED,
                "detail": f"输出 shape={arr.shape} 不在契约内"}
    if not np.all(np.isfinite(pts)):
        return {"applied": False, "quad": None, "confidence": 0.0,
                "reason": REASON_INVALID_QUAD, "detail": "角点含 NaN/Inf"}
    if pts.min() < -0.05 or pts.max() > 1.05:
        return {"applied": False, "quad": None, "confidence": 0.0,
                "reason": REASON_OUTPUT_UNSUPPORTED, "detail": "角点不在归一化 0~1 范围"}

    pts = pts * float(size)
    pts[:, 0] = (pts[:, 0] - pad_x) / scale
    pts[:, 1] = (pts[:, 1] - pad_y) / scale
    pts[:, 0] = np.clip(pts[:, 0], 0, width - 1)
    pts[:, 1] = np.clip(pts[:, 1], 0, height - 1)
    pts = order_corners(pts)
    if not is_sane_quad(pts, width, height):
        return {"applied": False, "quad": None, "confidence": 0.0,
                "reason": REASON_INVALID_QUAD, "detail": "角点顺序/凸性/面积不合常理"}
    return {"applied": True, "quad": pts, "confidence": round(conf, 4), "reason": None,
            "detail": None}


def order_corners(pts: np.ndarray) -> np.ndarray:
    """→ TL, TR, BR, BL。用 sum/diff 排序，与 `classical.order_quad` 同口径。"""
    p = np.asarray(pts, np.float32).reshape(4, 2)
    s, d = p[:, 0] + p[:, 1], p[:, 1] - p[:, 0]
    return np.array([p[np.argmin(s)], p[np.argmin(d)], p[np.argmax(s)], p[np.argmax(d)]],
                    np.float32)


def is_sane_quad(pts: np.ndarray, width: int, height: int) -> bool:
    p = np.asarray(pts, np.float32).reshape(4, 2)
    if np.linalg.norm(p[1] - p[0]) < width * 0.15 or np.linalg.norm(p[2] - p[1]) < height * 0.15:
        return False
    convex = cv2.isContourConvex(p.reshape(-1, 1, 2).astype(np.int32))
    if not convex:
        return False
    return abs(cv2.contourArea(p.reshape(-1, 1, 2))) >= width * height * 0.05


def detect(rgb, path: str | None = None) -> dict:
    """跑一次四角回归。任何不确定都返回 applied=False + reason，绝不编角点。"""
    av = availability()
    if not av["available"]:
        return {**av, "applied": False, "quad": None, "confidence": 0.0}
    model = path or av["model"]
    arr = np.asarray(rgb)
    if arr.ndim != 3 or arr.shape[2] != 3:
        return {"available": True, "reason": REASON_INFER_FAILED, "detail": "图像形状不对",
                "model": model, "applied": False, "quad": None, "confidence": 0.0}
    H, W = arr.shape[:2]
    size = _input_size()
    try:
        sess = _session(model)
    except Exception as exc:                                     # noqa: BLE001 - 如实回报
        return {"available": True, "reason": REASON_LOAD_FAILED, "detail": str(exc)[:200],
                "model": model, "applied": False, "quad": None, "confidence": 0.0}
    try:
        inp, scale, pad_x, pad_y = _letterbox(arr, size)
        name = sess.get_inputs()[0].name
        outs = sess.run(None, {name: inp})
        names = [o.name for o in sess.get_outputs()]
        return {**_decode(outs, scale, pad_x, pad_y, size, W, H, names),
                "available": True, "model": model}
    except Exception as exc:                                     # noqa: BLE001
        return {"available": True, "reason": REASON_INFER_FAILED, "detail": str(exc)[:200],
                "model": model, "applied": False, "quad": None, "confidence": 0.0}
