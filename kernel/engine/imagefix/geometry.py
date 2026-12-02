"""试卷扫描 · 几何段引擎（找边 / 几何自检 / 裁切 / 拉直）。

对应 ANTBOX.md §6 **C-4**（找边不训练：几何自检 + 手动四角是主路径）与 **C-1**（打印门禁
据 `needs_review` 阻断）。

* DocAligner 现成件在 25 张真实样张上返回满四角 **11/25 = 44%**，角点误差中位 **127.6px**，
  **0 张自带 ≥2mm 安全边**，8 张可靠检出里 **6 张会切进内容**。
* 🔴 **4 例静默输出错误结果**（`dewarpnet_13_2 / 14_2 / 1_1 / own_img1`）置信度
  0.64 / 0.72 / 0.75 / 0.80，**与干净检出完全重叠** → 光调阈值一条也拦不住。
  所以本模块的**真正交付物不是找边，而是与置信度无关的几何自检**（`check_quad`）。
* UVDoc 拉直只在「边检出的 8 张」上有效，边失败时会连背景一起拉歪 → `dewarp` 必须
  gate 在裁边成功之后（`quad is None` 一律原样返回）。
* 例外：`curves.warp_grid` / `warp_grid_folds` 在用户已贴出纸边时对原图整帧推理，
  用人工边界排除背景并保留折页/透视上下文；`dewarp` 的自动裁边门禁不变。

三条对外函数（签名固定，主线据此接线）：`find_edges` / `rectify` / `dewarp`。
UI 侧拖出来的**手动四角**走同一个 `check_quad` —— 它是主路径不是兜底，所以自检逻辑
绝不藏在模型分支里。

运行时：权重寻址、provider 探测与降级、缺权重不抛异常，全部委托 `kernel.shared.inference`
与 `kernel.shared.paths`，本模块不自己写。拉直依赖 torch，缺席时**降级为原样返回**而不是报错。

**2026-10-17 之后的找边实现**：DocAligner 的三枚 ONNX 权重因许可未闭环整体出局（§6 C-4，
店主裁定「不使用、不询问、不下载替代模型」），`find_edges` 改走 `classical.py` 的**纯几何**
三路候选 + 像素证据打分。**2026-11-06 起**默认档 `auto` 会先跑可选的 DocQuadNet-256 四角模型
（Apache-2.0，见 `quadmodel.py`），只当它过自检且没有结构硬伤时采用，否则回经典档；缺权重或
缺 onnxruntime 时行为与纯几何档相同。下面的数字是**纯几何档**的基线，不含模型档。
同一批 25 张真实样张、同一份 GT、
同一个角点误差口径（4 个规范角到 GT 的欧氏距离取均值）的实测，数快照在
`kernel/tests/artifacts/classical_bench.json`：

* 返回满四角 **25/25 = 100%**（DocAligner 11/25 = 44%）—— 但这条**没有意义**，
  无模型档对每张都给框，判不判得出去是几何自检的事。
* 过完整自检且 `confidence ≥ 0.6` 的**自动放行 6/25 = 24%**；DocAligner 过**同一个门**
  是 **3/25 = 12%**（它的 44% 是「返回满四角」口径，不是放行口径，别混着比）。
* 放行样本角点误差中位 **18.6px**（只有 2 张有可用 GT；DocAligner 同口径 10.5px），
  全量返回口径中位 **114.1px**（DocAligner 127.5px）。
* 单张总耗时中位 **0.074s**、最大 0.139s（DocAligner 0.279s）。

**结论要如实说**：无模型档没有把找边做准，它做的是「不再依赖没有授权的权重」+
「`confidence` 从模型 softmax 换成三个可复算的量」（四边边缘命中率 / 跨边亮度落差 /
跨尺度 IoU，见 `classical.py`）。放行率 24% 仍然意味着 3/4 的页要人拖一次手柄，
那正是 §C-4 定的主交互，不是这条实现的失败。

坐标口径：所有 quad 都是**像素坐标**、顺序 **TL / TR / BR / BL**、`float`。
"""

from __future__ import annotations

import importlib.util
import os
import threading
import time
from pathlib import Path

import cv2
import numpy as np

from kernel.engine.imagefix import classical, edgesnap, quadmodel, textdewarp
from kernel.shared import inference, paths

MODULE = "imagefix"

# ---------- 权重（文件名即 key，位置交给 paths 的查找链）----------
# 找边权重：DocAligner 三枚 ONNX 于 2026-10-17 因许可未闭环出局，已隔离到仓库外，不许回来。
# 2026-11-06 增补可选的 DocQuadNet-256（Apache-2.0）只做四角初值，登记在 `quadmodel.py`；
# 它缺席时 `find_edges` 照常走纯几何档。这里只登记拉直那两条。
# 运行态只认 ONNX（onnxruntime 随包已有，不再要求 torch）；`.pkl` 只给开发机回退。
UVDOC_WEIGHT = "uvdoc_best_model.onnx"                   # MIT，32MB（由官方 pkl 等价导出）
UVDOC_TORCH_WEIGHT = "uvdoc_best_model.pkl"              # 32MB，仅开发态回退

EXPECTED = [
    (UVDOC_WEIGHT, "可选：弯曲拉直（UVDoc ONNX，32MB），缺失则跳过拉直、裁切不受影响"),
    (UVDOC_TORCH_WEIGHT, "可选：UVDoc 原始 torch 权重（仅开发态回退，安装包不发放）"),
]


def register_expected_weights() -> None:
    """把 imagefix 的权重清单登记进底座清单（§paths 注释：engine 可在运行时覆盖本表）。

    刻意**不在 import 期自动执行** —— 底座测试对 `EXPECTED_WEIGHTS` 的默认内容有断言，
    副作用留给主线在装配 capability 时显式调用。
    """
    table = paths.EXPECTED_WEIGHTS.setdefault(MODULE, [])
    for row in EXPECTED:
        if row not in table:
            table.append(row)


# ---------- 找边参数（经典档与模型档共用门限）----------
EDGE_MODEL = "classical"       # 引擎默认档（测试/老调用方不用显式传参）
MODEL_EDGE_MODEL = "docquadnet256"
EDGE_MODELS = ("auto", "classical", MODEL_EDGE_MODEL)
# 模型四角只在**结构硬伤**上被否决；像素证据 flags（裁切线落在纸内等）只做人工确认信号。
# 实测 course_notes_1 的模型四角只有 crop_line_inside_page，若连它一起否决会退回经典档
# 的 degenerate_quad + target_too_small（明显更差）。
HARD_QUAD_FLAGS = frozenset(("degenerate_quad", "quad_is_frame", "page_out_of_frame",
                             "target_too_small", "off_paper_aspect"))
CONF_THRESHOLD = 0.6           # §C-4 裁定 1：阈值 0.6，人工确认约 64% 是可接受产品形态

# ---------- 输出尺寸与安全边 ----------
TARGET_DPI = 300
A4_PORTRAIT = (2480, 3508)       # (w, h) @300dpi，§D-1：2480 是短边
SAFETY_MM = 2.0                  # §C-4 / REPORT §3：实测现成件 0 张自带 2mm 外扩
SAFETY_PX = int(round(SAFETY_MM * TARGET_DPI / 25.4))   # 2mm@300dpi = 23.6 → 24px
SAFETY_PAD_PX = 2            # 取整余量：外扩是按边估的，宁可多 2px 也不许少 1px

# ---------- 正文倾斜修正（直线修正）----------
SKEW_MIN_DEG = 0.3              # 低于这个量级看不出来，转了只多一次重采样
SKEW_MAX_DEG = 5.0              # 超过这个量级更像拍歪/裁错，交给人工拖角
SKEW_MAX_MAD_DEG = 0.7          # 行与行角度要一致，否则不是「整页倾斜」

# ---------- 几何自检阈值 ----------
# 这些数字不是拍脑袋的：25 张样张逐张量出来的分离带写在 `kernel/tests/artifacts/
# geometry_result.json`，下表每个阈值后面注了「干净检出实际值 vs 静默出错实际值」，
# 调窄一条就会把 dewarpnet_4_2 / own_img24 推回人工确认，调宽一条就漏掉 4 例静默出错。
CHECK_LONG_SIDE = 512            # 自检跑在缩图上：整帧一次约 6~20ms
MIN_MRFILL_RATIO = 0.85          # 四边形面积/最小外接矩形面积：13_2=0.50、own_img1=0.65 ‖ 干净≥0.93
MIN_INTERIOR_ANGLE = 75.0        # 最小内角：13_2=49.9、14_2=70.0 ‖ 干净≥82.4
MIN_COLLAPSE_RATIO = 0.15        # 最短边/画面长边：13_2=0.0016（两角重合）‖ 干净≥0.326
MAX_OPPOSITE_DEV = 0.22          # 对边长度偏差：13_2=1.00、own_img1=0.56、14_2=0.35 ‖ 干净≤0.15
MIN_AREA_RATIO = 0.10            # 纸占画面下限：再小就是抓了块名片/手指级的杂物
MIN_ASPECT, MAX_ASPECT = 1.0, 3.0    # 纸张长宽比区间：dewarpnet_4_2 这张干净票券实测 2.73，
                                     # 收到 2.5 就会误推 —— 区间只能放到 3.0，本集内它是护栏不是判据
FRAME_EDGE_EPS = 0.012           # 角点算「贴边」的容差（占长边比例）
FULL_FRAME_CORNERS = 3           # ≥3 角贴边 = 把整帧当成了纸
EDGE_WIN_FRAC = 0.30             # 沿法线向外找「纸/背景分界」的窗口 = 短边 30%
EDGE_NPOS, EDGE_NSTEP = 13, 25
EDGE_FAR_START = 4              # 台阶只在窗口 16% 之后找：贴着线的那几像素不算分界，
                                # 但再往前就是真边界所在（own_img24 的纸/桌台阶实测在 ~14px）
MIN_EDGE_STEP = 10.0             # 窗口内最大亮度台阶：1_1=4.4、ling_b=5.9、own_img1=9.5 ‖ 干净≥13.8
MIN_TESTABLE_COVER = 0.55        # 外侧带子有几成落在画面内才谈得上「外面还是纸」
BAND_COVER_STRICT = 0.95         # 「无分界」判据要求外侧带子完全在画面内
BAND_PAPER_FRAC = 0.85           # 带子里纸色占比：58_1/own_img10/ling_a 全 =1.00 ‖ 4_2=0.91 但带子出画
BAND_MAX_ABSGAP = 25.0           # 线内外亮度差（绝对值）：切进纸时≈0，真边界时几十~上百
BAND_PAPER_FRAC_SOFT = 0.50      # 「外面还有内容」的弱判据：配合墨密度一起用
BAND_INK_RATIO = 0.5             # 外侧墨密度/内侧：own_img1=0.44→1.82 那侧就是被压住的真纸页
BAND_INK_MIN_INSIDE = 0.02       # 内侧得有字，否则「外侧一样密」没有参照
SUSPECT_SAT_P90 = 140.0          # 目标整体高饱和：own_img1(蓝书封)=156、13_2=171 ‖ 干净≤46
SUSPECT_P75_LUM = 190.0          # 且不够白：own_img1 p75=140 ‖ 白纸页 p75≥202
BLUR_KSIZE = 5                   # 找台阶前先压掉文字笔画，免得正文自己冒充边界

# 「裁下去会切进内容」这三条判据 —— rectify 的 content_cut 就是它们命中过任何一条
CONTENT_CUT_FLAGS = ("no_crop_boundary", "crop_line_inside_page", "crop_hides_content")

# ---------- 非文档闸门（只拦「本来会自动放行」的候选）----------
# 实测：能自动放行的文档样张正文 18–38 行；5 张人像 0–4 行；空白页靠纸面占比放行。
# 只在「候选没有 flags」或「整帧候选」时量，避免给每页都加一次文本行估计。
DOC_MIN_LINES = 5
DOC_MIN_BANDS = 5              # 文本行检测失手时（合成/极简页）用宽而薄的墨带兜底
DOC_PAPER_FRAC = 0.95
DOC_EVIDENCE_LONG = 900        # 证据页长边；单次约 30–80ms
DOC_BAND_W_FRAC = 0.25         # 墨带至少占页宽 25%
DOC_BAND_H_MIN = 2             # 墨带高度下限（px）
DOC_BAND_H_FRAC = 0.12         # 墨带高度上限：>12% 页高属于色块/衣物，不算字行
DOC_BAND_MIN_AREA = 0.0015     # 墨带面积下限（占页面比例）


def _as_rgb(rgb) -> np.ndarray:
    a = np.asarray(rgb)
    if a.ndim != 3 or a.shape[2] != 3:
        raise ValueError(f"需要 HxWx3 图像，收到 shape={a.shape}")
    return a if a.dtype == np.uint8 else np.clip(a, 0, 255).astype(np.uint8)


def _bgr(rgb: np.ndarray) -> np.ndarray:
    """cv2 的 warp/remap 一路按 BGR 处理（历史约定），出参处再转回 RGB。"""
    return rgb[:, :, ::-1]


# ================= 几何自检：与置信度无关 =================

def order_points(pts) -> np.ndarray:
    """任意 4×2 → TL/TR/BR/BL（x+y 最小=TL，x-y 最小=TR，x+y 最大=BR，x-y 最大=BL）。"""
    p = np.asarray(pts, np.float32).reshape(-1, 2)
    s, d = p.sum(1), np.diff(p, axis=1).ravel()
    return np.array([p[np.argmin(s)], p[np.argmin(d)], p[np.argmax(s)], p[np.argmax(d)]],
                    np.float32)


def _interior_angles(q: np.ndarray) -> list[float]:
    out = []
    for i in range(4):
        a, b, c = q[i - 1], q[i], q[(i + 1) % 4]
        v1, v2 = a - b, c - b
        cos = np.dot(v1, v2) / (np.linalg.norm(v1) * np.linalg.norm(v2) + 1e-9)
        out.append(float(np.degrees(np.arccos(np.clip(cos, -1.0, 1.0)))))
    return out


def _lum(rgb: np.ndarray) -> np.ndarray:
    return cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)


def _sample_nearest(vals: np.ndarray, pts: np.ndarray) -> tuple[np.ndarray, float]:
    """最近邻采一批点（越界点夹到边上），并回「有几成样本真的落在画面内」。

    出画的那部分**不算证据**：贴着画框的边本来就看不到背景，硬判会把满幅页全推成疑。
    """
    sh, sw = vals.shape
    oob = ((pts[..., 0] < 0) | (pts[..., 0] > sw - 1) |
           (pts[..., 1] < 0) | (pts[..., 1] > sh - 1))
    xs = np.clip(np.round(pts[..., 0]).astype(np.int32), 0, sw - 1)
    ys = np.clip(np.round(pts[..., 1]).astype(np.int32), 0, sh - 1)
    return vals[ys, xs], float(1.0 - oob.mean())


def _edge_probe(small: np.ndarray, q: np.ndarray) -> dict:
    """四条边各问三个问题，全部只跟像素有关、跟置信度无关。

    ① **沿法线往外找台阶**（30% 短边窗口内）：纸边是真边界 → 有一个大亮度台阶；
       框画在纸内部 → 一路都是纸，台阶 ≈ 0。→ `no_crop_boundary`
    ② **贴线外侧那一圈带子像不像纸**（亮度 ≥0.8×纸面 p75）而且线内外几乎同亮度
       → 裁切线两侧都是同一张纸。→ `crop_line_inside_page`
    ③ **带子里还有没有黑字**：线外墨密度跟线内一个量级 → 被裁掉的是正文不是桌面。
       → `crop_hides_content`
    另外量整框内部的 p75 亮度与饱和度分位，用来抓「抓到的目标是块彩色杂物」（③ 的镜像：
    框住的是压在纸上的别的东西，线外才是真纸）。
    """
    lum = _lum(small)
    sat = cv2.cvtColor(small, cv2.COLOR_RGB2HSV).astype(np.float32)[:, :, 1]
    blur = cv2.GaussianBlur(lum, (BLUR_KSIZE, BLUR_KSIZE), 0)
    sh, sw = lum.shape
    qi = np.clip(q.astype(np.int32), [0, 0], [sw - 1, sh - 1])
    mask = np.zeros((sh, sw), np.uint8)
    cv2.fillPoly(mask, [qi], 1)
    inside = mask > 0
    if not inside.any():
        return {"edges": [], "p75_lum": 0.0, "sat_p90": 0.0, "inside_paper_frac": 0.0,
                "window_px": 0.0}
    p75 = float(np.percentile(lum[inside], 75))
    paper = max(110.0, p75)
    ink = (lum < 0.60 * paper).astype(np.float32)
    out = {"p75_lum": round(p75, 1),
           "sat_p90": round(float(np.percentile(sat[inside], 90)), 1),
           "inside_paper_frac": round(float(np.mean(lum[inside] >= 0.75 * paper)), 3)}

    lens = [float(np.hypot(*(q[(i + 1) % 4] - q[i]))) for i in range(4)]
    window = EDGE_WIN_FRAC * max(min(lens), 1.0)
    out["window_px"] = round(window, 1)
    centroid = q.mean(0)
    t = np.linspace(0.12, 0.88, EDGE_NPOS, dtype=np.float32)
    offs = np.linspace(0.0, 1.0, EDGE_NSTEP, dtype=np.float32)
    edges = []
    for i in range(4):
        a, b = q[i], q[(i + 1) % 4]
        d = b - a
        length = lens[i]
        if length < 3.0:                       # 两角重合：本身就是退化，不用再看像素
            edges.append({"i": i, "length": round(length, 1), "usable": False})
            continue
        n = np.array([d[1], -d[0]], np.float32) / length
        if float(np.dot(n, (a + b) / 2.0 - centroid)) < 0:
            n = -n
        P = a[None, :] * (1 - t)[:, None] + b[None, :] * t[:, None]
        prof, cover = _sample_nearest(blur, P[:, None, :] + (offs * window)[None, :, None] * n)
        base = np.median(prof[:, :3], axis=1)[:, None]
        far = prof[:, EDGE_FAR_START:] - base             # 贴线几像素不算分界，往外的落差才算
        step = float(np.median(np.max(np.abs(far), axis=1)))
        w = float(np.clip(0.045 * length, 3.0, 28.0))
        vin, _ = _sample_nearest(lum, P - n * (0.8 * w))
        von, cov_out = _sample_nearest(lum, P + n * (1.2 * w))
        kin, _ = _sample_nearest(ink, P - n * (0.8 * w))
        kout, _ = _sample_nearest(ink, P + n * (1.2 * w))
        gap = float(vin.mean() - von.mean())
        # 分界强度 = 往外窗口的最大台阶 与 跨过线本身的落差 取大：own_img24 那条边的台阶落在
        # 线**内侧**（框已经画到纸外），只看外侧台阶会误判成「没有分界」→ 干净检出被推人工。
        strength = max(step, abs(gap))
        e = {
            "i": i, "length": round(length, 1), "usable": True,
            "step": round(step, 1), "strength": round(strength, 1), "cover": round(cover, 2),
            "band_cover": round(cov_out, 2), "band_px": round(w, 1),
            "lum_in": round(float(vin.mean()), 1), "lum_out": round(float(von.mean()), 1),
            "lum_gap": round(gap, 1),
            "paper_out_frac": round(float(np.mean(von >= 0.80 * paper)), 2),
            "ink_in": round(float(kin.mean()), 3), "ink_out": round(float(kout.mean()), 3),
            "ink_ratio": round(float(kout.mean() / max(kin.mean(), 1e-3)), 2),
        }
        e["no_boundary"] = bool(cover >= MIN_TESTABLE_COVER and strength < MIN_EDGE_STEP)
        e["paper_continues"] = bool(cov_out >= BAND_COVER_STRICT
                                    and e["paper_out_frac"] >= BAND_PAPER_FRAC
                                    and abs(e["lum_gap"]) <= BAND_MAX_ABSGAP)
        e["ink_continues"] = bool(cov_out >= MIN_TESTABLE_COVER
                                  and e["paper_out_frac"] >= BAND_PAPER_FRAC_SOFT
                                  and e["ink_in"] >= BAND_INK_MIN_INSIDE
                                  and e["ink_ratio"] >= BAND_INK_RATIO)
        edges.append(e)
    out["edges"] = edges
    out["testable_edges"] = sum(1 for e in edges if e.get("usable")
                               and e.get("cover", 0) >= MIN_TESTABLE_COVER)
    return out


def _corners_on_frame(q: np.ndarray, W: int, H: int) -> int:
    eps_x, eps_y = FRAME_EDGE_EPS * W, FRAME_EDGE_EPS * H
    n = 0
    for x, y in q:
        touch = int(x <= eps_x or x >= W - 1 - eps_x) + int(y <= eps_y or y >= H - 1 - eps_y)
        if touch >= 2:                       # 同时贴两条边 = 落在画框角上
            n += 1
    return n


def _out_of_frame_sides(q: np.ndarray, W: int, H: int) -> str:
    """给「纸张超出照片范围」一个方向清单，界面直接显示，不用再猜是哪个角没拍全。"""
    names = ("左上", "右上", "右下", "左下")
    parts = [name for name, (x, y) in zip(names, np.asarray(q, np.float32))
             if x < -1 or x > W or y < -1 or y > H]
    return "、".join(parts) if parts else "四角"


def check_quad(rgb, quad) -> dict:
    """与置信度无关的几何自检。模型自动四角与 UI 手动四角**共用这一条**（§C-4 裁定 3）。

    → {"quad": 排序后的四角或 None, "flags": [str], "needs_review": bool,
       "reason": str|None, "metrics": {全部观测量}}

    判疑即 `needs_review=True`：宁可让人拖一次手柄，也不许把静默错位的结果送进裁切（§C-1）。
    退化度用**最小外接矩形**而不是轴对齐包围盒：歪 30° 的页在轴对齐框下 fill 只有 0.55~0.75，
    会把两张干净检出（dewarpnet_4_2 0.73 / own_img24 0.62）一起误推人工。
    """
    arr = _as_rgb(rgb)
    H, W = arr.shape[:2]
    flags: list[str] = []
    metrics: dict = {"wh": [int(W), int(H)]}
    if quad is None:
        return {"quad": None, "flags": ["edge_not_found"], "needs_review": True,
                "reason": "四角没检出（模型返回不足 4 点），需手动指定", "metrics": metrics}
    pts = np.asarray(quad, np.float32).reshape(-1, 2)
    if pts.shape != (4, 2) or not np.isfinite(pts).all():
        return {"quad": None, "flags": ["edge_not_found"], "needs_review": True,
                "reason": "四角数据不完整（需要 4 个有限坐标）", "metrics": metrics}
    q = order_points(pts)

    area = float(cv2.contourArea(q))
    mr = cv2.minAreaRect(q)
    mr_fill = area / float(max(mr[1][0] * mr[1][1], 1e-6))
    x, y, bw, bh = cv2.boundingRect(q)
    lens = [float(np.hypot(*(q[(i + 1) % 4] - q[i]))) for i in range(4)]
    mean_h = (lens[0] + lens[2]) / 2.0
    mean_v = (lens[1] + lens[3]) / 2.0
    aspect = float(max(mean_h, mean_v) / max(min(mean_h, mean_v), 1e-6))
    angles = _interior_angles(q)
    metrics.update({
        "area": int(area),
        "area_ratio": round(area / float(W * H), 4),
        "mr_fill": round(mr_fill, 4),
        "bbox_fill": round(area / float(max(bw * bh, 1)), 4),
        "aspect": round(aspect, 4),
        "min_angle": round(min(angles), 2),
        "max_angle": round(max(angles), 2),
        "edge_lens": [round(v, 1) for v in lens],
        "collapse_ratio": round(min(lens) / max(W, H), 4),
        "opposite_dev": round(max(abs(lens[0] - lens[2]) / max(lens[0], lens[2], 1e-6),
                                  abs(lens[1] - lens[3]) / max(lens[1], lens[3], 1e-6)), 4),
        "corners_on_frame": _corners_on_frame(q, W, H),
        "corners_out": int(np.sum((q[:, 0] < -1) | (q[:, 0] > W) |
                                  (q[:, 1] < -1) | (q[:, 1] > H))),
    })

    if area <= 1.0:
        flags.append("degenerate_quad")
    else:
        if (mr_fill < MIN_MRFILL_RATIO or min(angles) < MIN_INTERIOR_ANGLE
                or metrics["collapse_ratio"] < MIN_COLLAPSE_RATIO
                or metrics["opposite_dev"] > MAX_OPPOSITE_DEV):
            flags.append("degenerate_quad")
        if metrics["area_ratio"] < MIN_AREA_RATIO:
            flags.append("target_too_small")
        # 角点落在画外 = 纸页没拍全：此时四角是「外推」出来的，不能当成真实纸边自动裁切。
        if metrics["corners_out"] > 0:
            flags.append("page_out_of_frame")
        if metrics["corners_on_frame"] >= FULL_FRAME_CORNERS:
            flags.append("quad_is_frame")
        if not (MIN_ASPECT <= aspect <= MAX_ASPECT):
            flags.append("off_paper_aspect")

    # 缩图上量像素证据：512 长边 + 最近邻采样，整条自检中位 ~7ms
    scale = min(1.0, CHECK_LONG_SIDE / max(W, H))
    small = cv2.resize(arr, (max(1, int(round(W * scale))), max(1, int(round(H * scale)))),
                       interpolation=cv2.INTER_AREA) if scale < 1.0 else arr
    probe = _edge_probe(small, q * scale)
    metrics["pixel"] = {k: v for k, v in probe.items() if k != "edges"}
    metrics["edges"] = probe["edges"]
    if any(e.get("no_boundary") for e in probe["edges"]):
        flags.append("no_crop_boundary")
    if any(e.get("paper_continues") for e in probe["edges"]):
        flags.append("crop_line_inside_page")
    if any(e.get("ink_continues") for e in probe["edges"]):
        flags.append("crop_hides_content")
    if (probe.get("sat_p90", 0) >= SUSPECT_SAT_P90
            and probe.get("p75_lum", 255) < SUSPECT_P75_LUM):
        flags.append("nonpaper_target")
    flags = list(dict.fromkeys(flags))

    review = bool(flags)
    if "page_out_of_frame" in flags:
        sides = _out_of_frame_sides(q, W, H)
        reason = f"纸张超出照片范围（{sides}），未拍全的部分无法自动裁切；请重拍或手动调整四角"
    else:
        reason = ("几何自检判疑：" + "、".join(flags)) if review else None
    return {"quad": [[float(v) for v in p] for p in q], "flags": flags,
            "needs_review": review,
            "reason": reason,
            "metrics": metrics}


def _wide_ink_bands(page) -> int:
    """宽而薄的墨带数量：文本行检测失手时（合成/极简页）的兜底证据。

    只数「≥25% 页宽、2px ≤ 高 ≤ 12% 页高」的墨色连通块——人像的头发/衣服是
    高块，不会混进来；真实正文行、极简横线条都能数到。
    """
    gray = _lum(page)
    if gray.size == 0:
        return 0
    paper = max(110.0, float(np.percentile(gray, 75)))
    ink = (gray < 0.60 * paper).astype(np.uint8)
    _n, _labels, stats, _ = cv2.connectedComponentsWithStats(ink, 8)
    H, W = gray.shape
    count = 0
    for _x, _y, w, h, area in stats[1:]:
        if (w >= DOC_BAND_W_FRAC * W and DOC_BAND_H_MIN <= h <= DOC_BAND_H_FRAC * H
                and area >= DOC_BAND_MIN_AREA * W * H):
            count += 1
    return count


def _document_evidence(rgb, q, paper_frac: float, *, frame_quad: bool) -> dict:
    """在候选四角围出的页面上量「像不像文档」：正文行数 + 纸面占比。

    只做证据，不抛错：铺平到长边 DOC_EVIDENCE_LONG，跑一次文本行估计。
    空白页没有正文，只有「整帧 + 近乎全纸面」才放行（整帧裁切等于原图）。
    """
    arr = _as_rgb(rgb)
    q = np.asarray(q, np.float32).reshape(-1, 2)
    if paper_frac >= DOC_PAPER_FRAC and frame_quad:
        return {"text_lines": None, "wide_bands": None, "paper_frac": round(float(paper_frac), 3),
                "document_like": True, "frame_quad": True, "skipped": "full_frame_paper"}
    lens = [float(np.hypot(*(q[(i + 1) % 4] - q[i]))) for i in range(4)]
    long_side = max(max(lens[0], lens[2]), max(lens[1], lens[3]), 1.0)
    scale = min(1.0, DOC_EVIDENCE_LONG / long_side)
    w = max(2, int(round(max(lens[0], lens[2]) * scale)))
    h = max(2, int(round(max(lens[1], lens[3]) * scale)))
    dst = np.array([[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]], np.float32)
    M = cv2.getPerspectiveTransform(q, dst)
    page = cv2.warpPerspective(arr, M, (w, h), flags=cv2.INTER_LINEAR,
                               borderMode=cv2.BORDER_REPLICATE)
    est = textdewarp.estimate(page)
    lines = int(est.get("lines") or 0)
    bands = _wide_ink_bands(page)
    return {
        "text_lines": lines,
        "wide_bands": bands,
        "paper_frac": round(float(paper_frac), 3),
        "document_like": bool(lines >= DOC_MIN_LINES or bands >= DOC_MIN_BANDS
                             or (paper_frac >= DOC_PAPER_FRAC and frame_quad)),
        "frame_quad": frame_quad,
        "size": [int(w), int(h)],
    }


def _apply_document_gate(arr, chk: dict, flags: list[str]) -> str | None:
    """非文档闸门：只对「本来会干净放行」或「整帧候选」量证据。

    命中后追加 `non_document_target` 并转人工；四角与成品照常可手动生成。
    """
    if chk.get("quad") is None:
        return None
    # 已有其它 flags 的页本来就要人工确认，不再多花一次文本行估计。
    if chk["flags"] and "quad_is_frame" not in chk["flags"]:
        return None
    paper_frac = float(chk.get("metrics", {}).get("pixel", {}).get("inside_paper_frac", 0.0))
    frame_quad = "quad_is_frame" in chk["flags"]
    try:
        ev = _document_evidence(arr, chk["quad"], paper_frac, frame_quad=frame_quad)
    except Exception:                                   # noqa: BLE001 - 证据量不出不该把找边拖挂
        return None
    chk.setdefault("metrics", {})["document"] = ev
    if ev["document_like"]:
        return None
    flags.append("non_document_target")
    return (f"这张看起来不是试卷/文档（正文 {ev['text_lines']} 行、纸面占比 "
            f"{ev['paper_frac']:.0%}），不会自动校正；可手动拖四角，或直接保留原图")


# ================= 对外三个函数 =================

def _refine_quad_lines(rgb: np.ndarray, quad: np.ndarray) -> np.ndarray:
    """用原图 Lab ΔE 法线台阶对比精化粗四角四条直边，避免压进纸内或带出桌边。"""
    arr = _as_rgb(rgb)
    H, W = arr.shape[:2]
    q = np.asarray(quad, np.float32).reshape(4, 2)
    de, scale = edgesnap.lab_cost(arr, quad=q)
    wq = q * scale
    center = wq.mean(axis=0)
    offsets = np.arange(-36, 37, 1, dtype=np.float32)
    valid_off = (offsets >= -24.0) & (offsets <= 24.0)

    lines: list[tuple[float, float, float, float]] = []
    for i in range(4):
        p0, p1 = wq[i], wq[(i + 1) % 4]
        d = p1 - p0
        L = float(np.linalg.norm(d))
        orig_line = (float(d[0] / max(L, 1e-6)), float(d[1] / max(L, 1e-6)),
                     float(p0[0]), float(p0[1]))
        if L < 12.0:
            lines.append(orig_line)
            continue
        n_in = np.array([-d[1] / L, d[0] / L], np.float32)
        if float(np.dot(n_in, center - 0.5 * (p0 + p1))) < 0:
            n_in = -n_in
        ts = np.linspace(0.08, 0.92, 24, dtype=np.float32)
        base = p0[None, :] + ts[:, None] * d[None, :]
        n = np.repeat(n_in[None, :], 24, axis=0)
        resp, ok = edgesnap._response(de, base, n, offsets)
        masked = np.where(ok & valid_off[None, :], resp, -1.0)
        best_k = np.argmax(masked, axis=1)
        peak_resp = masked[np.arange(24), best_k]
        peak_off = offsets[best_k]
        good = peak_resp >= edgesnap.MIN_RESP
        if int(good.sum()) >= 12 and float(peak_resp[good].mean()) >= edgesnap.MIN_RESP:
            pts = base[good] + peak_off[good, None] * n[good]
            vx, vy, x0, y0 = cv2.fitLine(
                pts.reshape(-1, 1, 2).astype(np.float32),
                cv2.DIST_L2, 0, 0.01, 0.01,
            ).reshape(-1)
            resid = np.abs((pts[:, 0] - x0) * (-vy) + (pts[:, 1] - y0) * vx)
            mad = float(np.median(resid)) * 1.4826
            inliers = resid <= max(2.0, 2.0 * mad)
            if int(inliers.sum()) >= 6:
                vx, vy, x0, y0 = cv2.fitLine(
                    pts[inliers].reshape(-1, 1, 2).astype(np.float32),
                    cv2.DIST_L2, 0, 0.01, 0.01,
                ).reshape(-1)
                lines.append((float(vx), float(vy), float(x0), float(y0)))
                continue
        lines.append(orig_line)

    inter = [
        quadmodel._intersect_lines(lines[3], lines[0]),
        quadmodel._intersect_lines(lines[0], lines[1]),
        quadmodel._intersect_lines(lines[1], lines[2]),
        quadmodel._intersect_lines(lines[2], lines[3]),
    ]
    if any(p is None for p in inter):
        return q
    refined = np.stack(inter, axis=0).astype(np.float32) / float(scale)
    if not np.all(np.isfinite(refined)):
        return q
    refined[:, 0] = np.clip(refined[:, 0], 0, W - 1)
    refined[:, 1] = np.clip(refined[:, 1], 0, H - 1)
    refined = quadmodel.order_corners(refined)
    if not quadmodel.is_sane_quad(refined, W, H):
        return q
    return refined


def find_edges(rgb, *, model: str = EDGE_MODEL, confidence: float = CONF_THRESHOLD) -> dict:
    """找边 + 几何自检。任何失败都回 `quad=None` 且 `needs_review=True`，不抛异常。

    * `classical`（引擎默认）：`classical.detect_quad`，三路候选 + 像素证据打分。
    * `docquadnet256` / `auto`：并行收集模型热图四角（经直线精化）、模型掩膜轮廓四角
      （经直线精化）与 `classical` 候选，统一过 `check_quad` 与像素证据打分后择优。
      模型不可用 / 四角被否决时**如实记 `quad_model`** 再落回经典档。

    候选本来会干净放行（或整帧候选）时，再量一次「像不像文档」：铺平后正文行数
    < DOC_MIN_LINES 且纸面占比 < DOC_PAPER_FRAC → 追加 `non_document_target` 转人工，
    避免人像/风景被自动裁成试卷；手动四角与保留原图不受影响。

    返回里新增 `quad_source`（"model"|"classical"）与 `quad_model`（模型四角的可用性与
    否决原因），给界面显示「这次是谁给的四角」，字段只加不减。
    """
    if model not in EDGE_MODELS:
        raise ValueError(f"model 只有 {EDGE_MODELS}，收到 {model!r}")
    arr = _as_rgb(rgb)
    timings = {"model": 0.0, "classical": 0.0, "check": 0.0}
    quad_model = {"available": False, "reason": "DISABLED", "detail": None, "model": None}
    cands: list[tuple[np.ndarray, str, str, str | None, dict | None]] = []
    mdl: dict = {}

    if model != "classical":
        t0 = time.perf_counter()
        try:
            mdl = quadmodel.detect(arr)
        except Exception as ex:                              # noqa: BLE001 - 模型挂了也不是「找到边」
            mdl = {"available": True, "reason": "INFER_FAILED",
                   "detail": f"{type(ex).__name__}: {ex}", "model": None,
                   "applied": False, "quad": None, "mask_quad": None, "confidence": 0.0}
        timings["model"] += time.perf_counter() - t0
        quad_model = {k: mdl.get(k) for k in ("available", "reason", "detail", "model")}
        weight = os.path.basename(quad_model["model"] or "") or None
        if mdl.get("applied") and mdl.get("quad") is not None:
            hq = _refine_quad_lines(arr, mdl["quad"])
            cands.append((hq, "model", MODEL_EDGE_MODEL, weight, None))
        if mdl.get("mask_quad") is not None:
            mq = _refine_quad_lines(arr, mdl["mask_quad"])
            cands.append((mq, "model", MODEL_EDGE_MODEL, weight, None))

    t0 = time.perf_counter()
    det = None
    det_err = None
    try:
        det = classical.detect_quad(arr)
    except Exception as ex:                              # noqa: BLE001 - 检测挂了也是「判不出来」
        det_err = ex
    # 经典档的耗时记在 classical 上：以前也记进 model，模型档的「模型花了多久」就永远含
    # 着一次经典检测，指标失去意义。
    timings["classical"] += time.perf_counter() - t0

    if det is not None and det.get("quad") is not None:
        cands.append((det["quad"], "classical", "classical", None, det))

    if not cands:
        if det_err is not None:
            return {"quad": None, "confidence": 0.0,
                    "flags": ["detector_error", "edge_not_found"], "needs_review": True,
                    "reason": f"无模型找边失败（{type(det_err).__name__}: {det_err}）",
                    "timings": timings, "metrics": {}, "model": "classical",
                    "weight": None, "quad_source": "classical", "quad_model": quad_model}
        quad = None
        conf = round(float(det["confidence"]), 4) if det is not None else 0.0
        t1 = time.perf_counter()
        chk = check_quad(arr, quad)
        timings["check"] += time.perf_counter() - t1
        flags = list(chk["flags"])
        review = bool(flags)
        reason = chk["reason"] or ("几何自检判疑：" + "、".join(flags))
        metrics = ({**chk["metrics"], "method": det["method"], "evidence": det["evidence"]}
                   if det is not None else chk["metrics"])
        return {"quad": chk["quad"], "confidence": conf, "flags": flags,
                "needs_review": review, "reason": reason, "timings": timings,
                "metrics": metrics, "model": "classical", "weight": None,
                "quad_source": "classical", "quad_model": quad_model}

    evaluated: list[dict] = []
    model_hard_flags: list[str] = []
    for cand_q, source, method, weight, pre_det in cands:
        t1 = time.perf_counter()
        chk = check_quad(arr, cand_q)
        if pre_det is not None:
            sc = pre_det
            conf = round(float(pre_det["confidence"]), 4)
        else:
            sc = (classical.score_quad(arr, chk["quad"]) if chk["quad"] is not None
                  else {"confidence": 0.0, "support": 0.0, "contrast": 0.0,
                        "evidence": {"reason": "quad_unusable"}})
            conf = round(float(sc["confidence"]), 4)
        timings["check"] += time.perf_counter() - t1

        flags = list(chk["flags"])
        if chk["quad"] is not None and conf < confidence:
            flags.append("low_confidence")
        t_gate = time.perf_counter()
        non_doc = _apply_document_gate(arr, chk, flags)
        timings["check"] += time.perf_counter() - t_gate

        hard_set = set(flags) & HARD_QUAD_FLAGS
        if source == "model" and hard_set:
            model_hard_flags.extend(sorted(hard_set))

        metrics = ({**chk["metrics"], "method": pre_det["method"], "evidence": pre_det["evidence"]}
                   if pre_det is not None
                   else {**chk["metrics"], "method": method, "evidence": sc})
        area_frac = (float(cv2.contourArea(np.asarray(chk["quad"], np.float32).reshape(-1, 1, 2)))
                     / max(float(arr.shape[0] * arr.shape[1]), 1.0)
                     if chk.get("quad") is not None else 0.0)
        sort_key = (
            not bool(hard_set),
            len(flags) == 0,
            -len(flags),
            area_frac >= 0.45,
            round(conf, 3),
            source == "model",
        )
        evaluated.append({
            "chk": chk, "conf": conf, "flags": flags, "non_doc": non_doc,
            "metrics": metrics, "method": method, "weight": weight,
            "source": source, "sort_key": sort_key,
        })

    best = max(evaluated, key=lambda item: item["sort_key"])
    if best["source"] != "model" and model != "classical" and mdl.get("applied") and model_hard_flags:
        quad_model = {**quad_model, "reason": "REJECTED_BY_CHECK",
                      "detail": "模型四角未过自检：" + "、".join(sorted(set(model_hard_flags)))}

    flags = best["flags"]
    conf = best["conf"]
    review = bool(flags)
    if not review:
        reason = None
    elif best["chk"]["quad"] is None or "page_out_of_frame" in flags:
        reason = best["chk"]["reason"]
    elif best["non_doc"]:
        reason = best["non_doc"]
    elif len(flags) == 1 and flags[0] == "low_confidence":
        reason = f"边缘证据 {conf:.2f} 低于阈值 {confidence}"
    else:
        reason = best["chk"]["reason"] or ("几何自检判疑：" + "、".join(flags))

    return {"quad": best["chk"]["quad"], "confidence": conf, "flags": flags,
            "needs_review": review, "reason": reason, "timings": timings,
            "metrics": best["metrics"], "model": best["method"],
            "weight": best["weight"], "quad_source": best["source"],
            "quad_model": quad_model}


def _dilate_quad(q: np.ndarray, delta: float, W: int, H: int) -> np.ndarray:
    """四边各向外平移 delta 再求交点 → 外扩后的四边形（保持角序 TL/TR/BR/BL）。

    比「沿对角线从质心外推」更实在：长条页与歪页都能保证**每条边**至少退 delta，
    这才是 §C-4 要的「每侧 ≥2mm」，而不是面积上大致够。
    """
    limit = 0.20 * max(min(W, H), 1)
    delta = float(min(max(delta, 0.0), limit))
    centre = q.mean(0)
    lines = []
    for i in range(4):
        a, b = q[i], q[(i + 1) % 4]
        d = b - a
        L = float(np.hypot(*d)) or 1.0
        n = np.array([d[1], -d[0]], np.float32) / L
        if float(np.dot(n, (a + b) / 2.0 - centre)) < 0:
            n = -n
        lines.append((a + n * delta, b + n * delta))

    def _inter(l1, l2):
        p1, p2 = l1
        p3, p4 = l2
        den = float((p1[0] - p2[0]) * (p3[1] - p4[1]) - (p1[1] - p2[1]) * (p3[0] - p4[0]))
        if abs(den) < 1e-9:
            return (p2 + p3) / 2.0
        t = float((p1[0] - p3[0]) * (p3[1] - p4[1]) - (p1[1] - p3[1]) * (p3[0] - p4[0])) / den
        return p1 + t * (p2 - p1)

    return np.array([_inter(lines[i - 1], lines[i]) for i in range(4)], np.float32)


PAPERS = ("auto", "a4")
AUTO_LONG_MAX = 4000             # auto 档长边上限：只缩不放，避免大图内存爆掉
#: A4 长边英寸（297mm）—— 用来把「输出像素」换算成打印 dpi，不再一律写 300。
A4_LONG_IN = 297.0 / 25.4


def _page_out_size(q: np.ndarray, paper: str = "a4") -> tuple[int, int]:
    """输出尺寸（w,h）。

    `auto`：**保持纸的真实长宽比**，像素密度跟随原图（只对大图做降采样）；
    `a4`：旧行为，竖长 → 2480×3508、横长 → 3508×2480（排版/送印才是 A4）。
    """
    lens = [float(np.hypot(*(q[(i + 1) % 4] - q[i]))) for i in range(4)]
    horiz = (lens[0] + lens[2]) / 2.0
    vert = (lens[1] + lens[3]) / 2.0
    if paper == "a4":
        return A4_PORTRAIT if vert >= horiz else (A4_PORTRAIT[1], A4_PORTRAIT[0])
    if paper != "auto":
        raise ValueError(f"paper 只有 {PAPERS}，收到 {paper!r}")
    scale = 1.0
    # 透视下近端边比远端长：取 max 而不是平均，避免把近端那份最高像素密度压掉。
    long_side = max(max(lens[0], lens[2]), max(lens[1], lens[3]))
    if long_side > AUTO_LONG_MAX:
        scale = AUTO_LONG_MAX / long_side
    return max(2, int(round(max(lens[0], lens[2]) * scale))), \
        max(2, int(round(max(lens[1], lens[3]) * scale)))


def estimate_dpi(width: int, height: int, paper: str = "auto") -> int:
    """这份成品按 A4 长边送印时的真实 dpi 估算。

    A4 档输出就是 300dpi；auto 档按「长边铺满 A4 长边」换算，
    1600px 的成品是 ~137dpi —— 写 300 是假标注，宁可如实报低。
    """
    if paper == "a4":
        return TARGET_DPI
    return max(1, int(round(max(int(width), int(height)) / A4_LONG_IN)))


def _bbox(points, size) -> dict:
    """点集在 (w, h) 画框内的轴对齐包围框（夹到画框内）。"""
    p = np.asarray(points, np.float32).reshape(-1, 2)
    w, h = size
    x0 = int(max(0.0, np.floor(p[:, 0].min())))
    y0 = int(max(0.0, np.floor(p[:, 1].min())))
    x1 = int(min(w - 1.0, np.ceil(p[:, 0].max())))
    y1 = int(min(h - 1.0, np.ceil(p[:, 1].max())))
    return {"x": x0, "y": y0, "w": max(0, x1 - x0 + 1), "h": max(0, y1 - y0 + 1)}


def rectify(rgb, quad, *, safety_mm: float = SAFETY_MM,
            out_size: tuple[int, int] | None = None, paper: str = "auto") -> dict:
    """透视校正；**自己外扩 ≥2mm 安全边**（实测现成件 0 张自带，REPORT §3）。

    `paper="auto"`（默认）保持纸的真实比例，不再把票券/横页硬拉成 A4；
    `paper="a4"` 保留旧行为，只给明确要 A4 成品时用（排版/送印在导出层另行处理）。

    → {"image": HxWx3 uint8, "margin_px": int, "content_cut": bool, "paper", "dpi"}

    `margin_px` 是原四角映射进输出后到最近画框边的距离（取四边最小值），
    够不到 `safety_mm` 折算的像素就如实报小 —— 外扩被画框夹住时（纸角本来就出画了）
    这是真实上限，不是 bug。`content_cut` 复用 `check_quad` 的「线外还是同一张纸」证据。
    """
    if paper not in PAPERS:
        raise ValueError(f"paper 只有 {PAPERS}，收到 {paper!r}")
    arr = _as_rgb(rgb)
    H, W = arr.shape[:2]
    if quad is None:
        if paper == "a4":
            full = np.array([[0, 0], [W - 1, 0], [W - 1, H - 1], [0, H - 1]], np.float32)
            size = out_size or _page_out_size(full, paper)
            image = cv2.resize(arr, size, interpolation=cv2.INTER_AREA)
        else:
            size = out_size or (W, H)
            image = cv2.resize(arr, size, interpolation=cv2.INTER_AREA)
        dpi = estimate_dpi(size[0], size[1], paper)
        return {"image": image, "margin_px": 0, "content_cut": False, "quad_used": None,
                "content_rect": None,
                "paper": paper, "dpi": dpi, "required_margin_px": 0, "margin_ok": True,
                "skew_deg": None, "skew_applied": False, "skew_mad_deg": None,
                "skew_reason": "无四角，不做正文倾斜修正",
                "note": "无四角，原样归一到输出尺寸"}

    q = order_points(np.asarray(quad, np.float32).reshape(-1, 2))
    size = out_size or _page_out_size(q, paper)
    dpi = estimate_dpi(size[0], size[1], paper)
    need_px = max(1, int(round(safety_mm * dpi / 25.4)))
    lens = [float(np.hypot(*(q[(i + 1) % 4] - q[i]))) for i in range(4)]
    horiz = (lens[0] + lens[2]) / 2.0
    vert = (lens[1] + lens[3]) / 2.0
    scale = min(size[0] / max(horiz, 1e-6), size[1] / max(vert, 1e-6))
    dst = np.array([[0, 0], [size[0] - 1, 0], [size[0] - 1, size[1] - 1], [0, size[1] - 1]],
                   np.float32)

    # 外扩→映射→复核，最多两次：横纵缩放不等时一次算不准 2mm 落到的边，
    # 用实测 margin 反推补足，免得「以为外扩了 24px，实际只有 21px」这种自欺。
    delta_src = (SAFETY_PAD_PX + need_px) / max(scale, 1e-6)
    margin = 0
    for _ in range(2):
        dq = _dilate_quad(q, delta_src, W, H)
        M = cv2.getPerspectiveTransform(dq, dst)
        inside = cv2.perspectiveTransform(q.reshape(-1, 1, 2), M).reshape(-1, 2)
        margin = int(min(inside[:, 0].min(), inside[:, 1].min(),
                         size[0] - 1 - inside[:, 0].max(), size[1] - 1 - inside[:, 1].max()))
        if margin >= need_px or margin <= 0 or delta_src >= 0.19 * max(W, H):
            break
        delta_src *= (need_px + SAFETY_PAD_PX) / max(margin + SAFETY_PAD_PX, 1)
    out = cv2.warpPerspective(_bgr(arr), M, size, flags=cv2.INTER_LINEAR,
                              borderMode=cv2.BORDER_REPLICATE)[:, :, ::-1].copy()

    # 透视校正只把四条纸边拉直，纸里的正文仍可能整体歪着（拍摄时纸张相对框转了）。
    # 倾斜角从成品页的文本行斜率中位求得；量不出/量得太离谱就**如实不动**（不硬转）。
    est = textdewarp.estimate(out)
    skew_deg = est.get("skew_deg")
    skew_mad = est.get("skew_mad_deg")
    n_lines = int(est.get("lines") or 0)
    skew_applied = False
    if skew_deg is None or n_lines < textdewarp.MIN_LINES:
        skew_reason = f"可用文本行 {n_lines} 行，测不出可靠倾斜，未做直线修正"
    elif abs(skew_deg) < SKEW_MIN_DEG:
        skew_reason = f"正文倾斜 {skew_deg:.2f}° 小于 {SKEW_MIN_DEG}°，无需修正"
    elif abs(skew_deg) > SKEW_MAX_DEG:
        skew_reason = (f"正文倾斜 {skew_deg:.2f}° 超过 {SKEW_MAX_DEG}°"
                       "（更像拍歪或裁错），不硬转")
    elif skew_mad is not None and skew_mad > SKEW_MAX_MAD_DEG:
        skew_reason = (f"文本行角度离散过大（MAD {skew_mad:.2f}° > {SKEW_MAX_MAD_DEG}°），"
                       "不硬转")
    else:
        # 正文倾斜是在**成品图**上转的（转原图会连四角一起转，等于没转）。但成品是
        # 「外扩四角铺满画框」，同尺寸旋转会把 2mm 安全边转出画框（实测 3/25 张 margin
        # 归 0，等于切内容）—— 所以 auto 档扩画布、A4 档尺寸不许变，压到安全边就如实不转。
        if paper == "a4":
            tmp = cv2.getRotationMatrix2D(((size[0] - 1) / 2.0, (size[1] - 1) / 2.0),
                                          float(skew_deg), 1.0)
            trial = cv2.transform(inside.reshape(-1, 1, 2), tmp).reshape(-1, 2)
            trial_margin = int(min(trial[:, 0].min(), trial[:, 1].min(),
                                   size[0] - 1 - trial[:, 0].max(),
                                   size[1] - 1 - trial[:, 1].max()))
            if trial_margin < need_px:
                skew_reason = (f"正文倾斜 {skew_deg:.2f}°，但转正会把安全边压到 "
                               f"{max(0, trial_margin)}px（需 {need_px}px），A4 成品不硬转")
            else:
                out = np.ascontiguousarray(cv2.warpAffine(
                    out, tmp, size, flags=cv2.INTER_LINEAR,
                    borderMode=cv2.BORDER_REPLICATE))
                inside, margin = trial, trial_margin
                skew_applied = True
                skew_reason = f"正文倾斜 {skew_deg:.2f}°，已转正（A4 尺寸不变）"
        else:
            rad = np.radians(abs(float(skew_deg)))
            cw = int(np.ceil(size[0] * np.cos(rad) + size[1] * np.sin(rad)))
            ch = int(np.ceil(size[1] * np.cos(rad) + size[0] * np.sin(rad)))
            rot = cv2.getRotationMatrix2D(((size[0] - 1) / 2.0, (size[1] - 1) / 2.0),
                                          float(skew_deg), 1.0)
            rot[0, 2] += (cw - size[0]) / 2.0
            rot[1, 2] += (ch - size[1]) / 2.0
            out = cv2.warpAffine(out, rot, (cw, ch), flags=cv2.INTER_LINEAR,
                                 borderMode=cv2.BORDER_REPLICATE)
            inside = cv2.transform(inside.reshape(-1, 1, 2), rot).reshape(-1, 2)
            size = (cw, ch)
            dpi = estimate_dpi(size[0], size[1], paper)
            need_px = max(1, int(round(safety_mm * dpi / 25.4)))
            margin = int(min(inside[:, 0].min(), inside[:, 1].min(),
                             size[0] - 1 - inside[:, 0].max(),
                             size[1] - 1 - inside[:, 1].max()))
            skew_applied = True
            skew_reason = (f"正文倾斜 {skew_deg:.2f}°，已转正"
                           f"（画布扩到 {cw}x{ch}，安全边不被切）")

    content_rect = _bbox(inside, size)
    chk = check_quad(arr, q)
    return {"image": np.ascontiguousarray(out), "margin_px": int(max(0, margin)),
            "content_cut": any(f in CONTENT_CUT_FLAGS for f in chk["flags"]),
            "content_rect": content_rect,
            "quad_used": [[float(v) for v in p] for p in dq], "flags": chk["flags"],
            "required_margin_px": need_px, "margin_ok": margin >= need_px,
            "paper": paper, "dpi": dpi,
            "skew_deg": None if skew_deg is None else round(float(skew_deg), 2),
            "skew_applied": skew_applied,
            "skew_mad_deg": None if skew_mad is None else round(float(skew_mad), 2),
            "skew_reason": skew_reason}


# ================= 拉直：UVDoc（必须 gate 在裁边成功之后）=================

_UVDOC_CACHE: dict = {}
_CUSTOM_GRID_CACHE: dict = {}
_UVDOC_LOCK = threading.Lock()
FLAT_MAX_DISP_PX = 2.5         # 光栅格平均位移（输出像素）低于它 = 平纸，跳过拉直


def _reset_geometry_caches() -> None:
    with _UVDOC_LOCK:
        _UVDOC_CACHE.clear()
        _CUSTOM_GRID_CACHE.clear()


inference.register_cache_reset(_reset_geometry_caches)


def _uvdoc_onnx_path():
    """运行态权重：ONNX 优先；`.pkl` 只在开发机且装了 torch 时兜底。"""
    p = paths.weight_path(UVDOC_WEIGHT, MODULE)
    if p is not None:
        return p
    if importlib.util.find_spec("torch") is not None:
        return paths.weight_path(UVDOC_TORCH_WEIGHT, MODULE)
    return None


def _uvdoc_available() -> bool:
    return _uvdoc_onnx_path() is not None


def _custom_grid_model(model_path: Path):
    stat = model_path.stat()
    key = (str(model_path), stat.st_mtime_ns, stat.st_size)
    with _UVDOC_LOCK:
        hit = _CUSTOM_GRID_CACHE.get(key)
        if hit is not None:
            return hit
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 1
        opts.inter_op_num_threads = 1
        opts.log_severity_level = 3
        try:
            sess = ort.InferenceSession(str(model_path), sess_options=opts,
                                        providers=["CPUExecutionProvider"])
        except Exception as ex:
            raise RuntimeError("所选展平模型无法加载") from ex
        _CUSTOM_GRID_CACHE[key] = sess
        return sess


def _validated_grid(output) -> np.ndarray:
    grid = np.asarray(output, np.float32)
    if grid.ndim == 4 and grid.shape[0] == 1:
        grid = grid[0]
    if grid.ndim != 3 or grid.shape[0] != 2:
        raise ValueError("展平模型输出必须是 [1,2,网格高,网格宽]")
    if grid.shape[1] < 2 or grid.shape[2] < 2 or not np.isfinite(grid).all():
        raise ValueError("展平模型输出包含无效网格")
    return grid


def _uvdoc_model(model_path: Path | None = None):
    """懒加载 UVDoc：ONNX（onnxruntime）优先，pkl+torch 只作开发态回退。

    依赖缺席 / 权重不在位 / 加载失败都只回 None（降级不抛）——「装没装」是状态，不是 bug。
    不把失败的 None 写进缓存，避免用户装好权重后仍须重启内核；并发调用由 _UVDOC_LOCK 串行建会话。
    """
    if model_path is not None:
        return "onnx", _custom_grid_model(Path(model_path))
    p = _uvdoc_onnx_path()
    if p is None:
        if _UVDOC_CACHE.get("model") is not None and not any(isinstance(k, tuple) for k in _UVDOC_CACHE):
            return _UVDOC_CACHE["model"]
        return None
    try:
        key = (str(p), os.path.getmtime(p))
    except OSError:
        return None
    with _UVDOC_LOCK:
        hit = _UVDOC_CACHE.get(key)
        if hit is not None:
            return hit
        if _UVDOC_CACHE.get("model") is not None and not any(isinstance(k, tuple) for k in _UVDOC_CACHE):
            return _UVDOC_CACHE["model"]
        model = None
        try:
            if p.suffix.lower() in (".onnx", ".ort"):
                import onnxruntime as ort

                opts = ort.SessionOptions()
                opts.intra_op_num_threads = 1
                opts.inter_op_num_threads = 1
                opts.log_severity_level = 3
                sess = ort.InferenceSession(str(p), sess_options=opts,
                                            providers=["CPUExecutionProvider"])
                model = ("onnx", sess)
            else:
                import torch
                from kernel.engine.imagefix import uvdoc_net

                net = uvdoc_net.UVDocnet(num_filter=32, kernel_size=5)
                ck = torch.load(str(p), map_location="cpu", weights_only=False)
                net.load_state_dict(ck["model_state"])
                net.eval()
                model = ("torch", (net, torch))
        except Exception:                          # noqa: BLE001 - 依赖缺失是状态不是 bug
            model = None
        if model is not None:
            for k in [k for k in _UVDOC_CACHE if isinstance(k, tuple)]:
                _UVDOC_CACHE.pop(k, None)
            _UVDOC_CACHE[key] = model
            _UVDOC_CACHE["model"] = model
        return model


def uvdoc_grid(rgb: np.ndarray, *, model_path=None, input_size=None):
    """预测粗网格 (2, Gh, Gw)，归一化到 [-1,1]。内置模型不可用时 None。"""
    got = _uvdoc_model(Path(model_path) if model_path is not None else None)
    if got is None:
        return None
    kind, sess = got
    arr = _as_rgb(rgb)
    width, height = tuple(input_size or net_img_size())
    inp = cv2.resize(arr.astype(np.float32) / 255.0, (int(width), int(height)),
                     interpolation=cv2.INTER_LINEAR)
    feed = np.transpose(inp, (2, 0, 1))[None].astype(np.float32)
    if kind == "onnx":
        out = sess.run(None, {sess.get_inputs()[0].name: feed})
        return _validated_grid(out[0])
    net, torch = sess
    t = torch.from_numpy(feed)
    with torch.no_grad():
        pts2d, _ = net(t)
    return _validated_grid(pts2d[0].detach().cpu().numpy())


def net_img_size() -> tuple[int, int]:
    """UVDoc 输入尺寸 (w, h) = 488×712（官方 utils.IMG_SIZE，长宽比接近 A4）。"""
    return (488, 712)


def upsample_align_corners(grid: np.ndarray, out_h: int, out_w: int) -> np.ndarray:
    """把粗网格按 `align_corners=True` 约定上采样到全分辨率（纯 numpy）。

    ⚠️ 坑（REPORT §6 实测）：直接 `cv2.resize` 上采样再 remap，与 torch 的
    `bilinear_unwarping` 差到 **maxdiff 240**；必须按 align_corners 的格点映射来插，
    才降到 maxdiff 1。
    """
    g = np.asarray(grid, np.float32)
    if g.ndim == 2:
        g = g[None]
    gh, gw = g.shape[1], g.shape[2]
    ys = np.linspace(-1.0, 1.0, out_h, dtype=np.float32) if gh > 1 else np.array([-1.0], np.float32)
    xs = np.linspace(-1.0, 1.0, out_w, dtype=np.float32) if gw > 1 else np.array([-1.0], np.float32)
    fy = (ys + 1.0) * 0.5 * (gh - 1)
    fx = (xs + 1.0) * 0.5 * (gw - 1)
    y0 = np.clip(np.floor(fy).astype(np.int32), 0, max(gh - 1, 0))
    x0 = np.clip(np.floor(fx).astype(np.int32), 0, max(gw - 1, 0))
    y1 = np.clip(y0 + 1, 0, max(gh - 1, 0))
    x1 = np.clip(x0 + 1, 0, max(gw - 1, 0))
    wy = (fy - y0).astype(np.float32)[:, None]
    wx = (fx - x0).astype(np.float32)[None, :]
    a = g[:, y0][:, :, x0] * (1 - wy) * (1 - wx) + g[:, y0][:, :, x1] * (1 - wy) * wx \
        + g[:, y1][:, :, x0] * wy * (1 - wx) + g[:, y1][:, :, x1] * wy * wx
    return a.astype(np.float32)


def remap_from_grid(rgb: np.ndarray, grid: np.ndarray) -> np.ndarray:
    """cv2.remap 版 unwarp：等价于 torch 的 bilinear_unwarping，实测省 0.09s/页。"""
    arr = _as_rgb(rgb)
    H, W = arr.shape[:2]
    up = upsample_align_corners(grid, H, W)
    gx = ((up[0] + 1.0) / 2.0 * (W - 1)).astype(np.float32)
    gy = ((up[1] + 1.0) / 2.0 * (H - 1)).astype(np.float32)
    return cv2.remap(arr, gx, gy, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def grid_displacement_px(grid: np.ndarray, W: int, H: int) -> float:
    """粗网格相对「理想平面格点」的平均位移（输出像素）。平纸 → 接近 0。"""
    g = np.asarray(grid, np.float32)
    gh, gw = g.shape[-2], g.shape[-1]
    base_x, base_y = np.meshgrid(np.linspace(-1.0, 1.0, gw, dtype=np.float32),
                                 np.linspace(-1.0, 1.0, gh, dtype=np.float32))
    dx = (g[0] - base_x) * 0.5 * (W - 1)
    dy = (g[1] - base_y) * 0.5 * (H - 1)
    return float(np.mean(np.hypot(dx, dy)))


DEWARP_METHODS = ("auto", "text", "uvdoc")


def dewarp(rgb, quad=None, *, method: str = "auto", cropped: bool = False,
           paper: str = "auto", model_path=None, model_input_size=None,
           model_id=None, model_name="UVDoc") -> dict:
    """弯曲拉直。两档实现，**都 gate 在裁边之后**：

    * `text`（默认，无模型）：文本行质心 → 弯曲残差 → 竖直位移场 → remap。
      随包可用，不依赖模型；文字太少/本来平直时如实返回 `applied=False`。
    * `uvdoc`：ONNX 权重在位的质量上限档；缺权重时只做裁切。

    `auto` 先试 UVDoc（权重在位时），不可用/判定平坦则落到 `text`。
    `quad=None` + `cropped=False` 表示整帧原图：UVDoc 没有裁切框会把背景一起拉歪
    （REPORT §5），跳过。网页端 传的是**已裁切页**，用 `cropped=True` 明确放行 ——
    画框里只剩纸，整帧推理不再有背景误伤问题。

    → {"image": ndarray, "applied": bool, "reason": str, "method": "text|uvdoc", …}
    """
    if method not in DEWARP_METHODS:
        raise ValueError(f"method 只有 {DEWARP_METHODS} 三档，收到 {method!r}")
    from kernel.engine.imagefix import textdewarp

    arr = _as_rgb(rgb)
    q = None
    if quad is not None:
        q = np.asarray(quad, np.float32).reshape(-1, 2)
        if q.shape != (4, 2):
            raise ValueError(f"quad 必须是 4×2，收到 shape={q.shape}")
    page, rect = arr, None
    if q is not None:
        rect = rectify(arr, q, paper=paper)
        page = rect["image"]
    ph, pw = page.shape[:2]
    can_uvdoc = q is not None or cropped
    model_available = _uvdoc_available() if model_path is None else True
    base = {"quad": q is not None, "width": pw, "height": ph, "paper": paper,
            "dpi": estimate_dpi(pw, ph, paper) if rect is None else rect["dpi"],
            "model_id": model_id, "model_name": model_name, "model_used": False,
            "uvdoc_available": model_available}
    if rect is not None:
        base.update(margin_px=rect["margin_px"], margin_ok=rect["margin_ok"],
                    content_cut=rect["content_cut"], skew_deg=rect["skew_deg"],
                    skew_applied=rect["skew_applied"], skew_reason=rect["skew_reason"])

    if model_path is not None and not can_uvdoc:
        return {**base, "image": page, "applied": False, "method": "uvdoc",
                "reason": "边未检出，未使用所选展平模型；请先完成裁边。",
                "uvdoc_available": False}
    if method in ("auto", "uvdoc") and can_uvdoc and model_available:
        grid = (uvdoc_grid(page) if model_path is None else
                uvdoc_grid(page, model_path=model_path, input_size=model_input_size))
        if grid is not None:
            if cropped:
                # 已裁切页：把采样网格四条外边锁回 [-1, +1] 边框，防止 UVDoc 把页边内容切出画面。
                _, gh, gw = grid.shape
                ux = np.linspace(-1.0, 1.0, gw, dtype=np.float32)[None, :]
                vy = np.linspace(-1.0, 1.0, gh, dtype=np.float32)[:, None]
                wx = np.sin(np.linspace(0.0, np.pi, gw, dtype=np.float32))[None, :]
                wy = np.sin(np.linspace(0.0, np.pi, gh, dtype=np.float32))[:, None]
                w = (wx * wy).astype(np.float32)
                grid = grid.copy()
                grid[0] = ux + w * (grid[0] - ux)
                grid[1] = vy + w * (grid[1] - vy)
            disp = grid_displacement_px(grid, pw, ph)
            if disp >= FLAT_MAX_DISP_PX:
                out = remap_from_grid(page, grid)
                return {**base, "image": out, "applied": True, "method": "uvdoc",
                        "reason": f"{model_name} 拉直已应用（位移 {disp:.1f}px，输出 {pw}x{ph}）",
                        "displacement_px": round(disp, 2), "model_used": True,
                        "metrics": {"displacement_px": round(disp, 2)}}
            if method == "uvdoc" or model_path is not None:
                return {**base, "image": page, "applied": False, "method": "uvdoc",
                        "reason": f"页面已平坦（网格位移 {disp:.1f}px < "
                                  f"{FLAT_MAX_DISP_PX}px），跳过拉直", "model_used": True}

    if method == "uvdoc":
        if not can_uvdoc:
            return {**base, "image": page, "applied": False, "method": "uvdoc",
                    "reason": "边未检出，跳过拉直（对整帧跑 UVDoc 会把背景一起拉歪，REPORT §5）"}
        return {**base, "image": page, "applied": False, "method": "uvdoc",
                "reason": f"拉直不可用（权重 {UVDOC_WEIGHT} 不在位或 onnxruntime 缺席），已只做裁切",
                "uvdoc_available": False}

    res = textdewarp.dewarp(page)
    return {**base, "image": res["image"], "applied": bool(res["applied"]),
            "method": "text", "reason": res["reason"], "metrics": res.get("metrics") or {},
            "text_available": True, "uvdoc_available": _uvdoc_available()}


def detect_book_gutter(rgb) -> dict:
    """检测双页书籍中缝（装订谷底线），返回 {is_spread, split_x, confidence, valley_depth, reason}。"""
    arr = _as_rgb(rgb)
    H, W = arr.shape[:2]
    if W < 200 or H < 200:
        return {"is_spread": False, "split_x": None, "confidence": 0.0,
                "valley_depth": 0.0, "reason": "图幅过小"}
    if W < H * 1.02:
        return {"is_spread": False, "split_x": None, "confidence": 0.0,
                "valley_depth": 0.0, "reason": "非横向双页比例"}

    gray = cv2.cvtColor(arr, cv2.COLOR_RGB2GRAY).astype(np.float32)
    y0, y1 = int(H * 0.18), int(H * 0.82)
    band = gray[y0:y1, :]
    col_mean = band.mean(axis=0)
    # 沿 x 轴平滑滤除竖向文字/表格线干扰，保留装订阴影低谷
    win = max(9, int(round(W * 0.025)) | 1)
    smooth = cv2.GaussianBlur(col_mean[None, :], (win, 1), 0)[0]

    x_lo, x_hi = int(W * 0.38), int(W * 0.62)
    mid_slice = smooth[x_lo:x_hi]
    if mid_slice.size == 0:
        return {"is_spread": False, "split_x": None, "confidence": 0.0,
                "valley_depth": 0.0, "reason": "中心搜索带为空"}

    rel_x = int(np.argmin(mid_slice))
    split_x = x_lo + rel_x
    gutter_val = float(smooth[split_x])
    left_ref = float(np.percentile(smooth[int(W * 0.12):max(int(W * 0.14), split_x - win)], 75))
    right_ref = float(np.percentile(smooth[min(int(W * 0.86), split_x + win):int(W * 0.88)], 75))
    paper_ref = 0.5 * (left_ref + right_ref)
    valley_depth = paper_ref - gutter_val

    if valley_depth < 12.0:
        return {"is_spread": False, "split_x": None, "confidence": round(max(0.0, valley_depth / 24.0), 3),
                "valley_depth": round(valley_depth, 2), "reason": "未检测到明显装订阴影谷底"}

    conf = float(np.clip(valley_depth / 40.0, 0.0, 1.0))
    return {"is_spread": True, "split_x": int(split_x), "confidence": round(conf, 3),
            "valley_depth": round(valley_depth, 2), "reason": None}


def split_book_spread(rgb, *, split_x: int | None = None,
                      dewarp_method: str = "auto", overlap_px: int = 8) -> dict:
    """将双页书籍拆分为左/右两页并各自独立展平。"""
    arr = _as_rgb(rgb)
    H, W = arr.shape[:2]
    t0 = time.perf_counter()

    if split_x is None:
        gutter = detect_book_gutter(arr)
        if not gutter["is_spread"] or gutter["split_x"] is None:
            return {"applied": False, "is_spread": False, "split_x": None,
                    "confidence": gutter["confidence"], "valley_depth": gutter["valley_depth"],
                    "reason": gutter["reason"], "pages": [], "dewarp": [],
                    "ms": round((time.perf_counter() - t0) * 1000, 2)}
        sx = int(gutter["split_x"])
        conf = gutter["confidence"]
        depth = gutter["valley_depth"]
    else:
        sx = int(np.clip(int(split_x), int(W * 0.2), int(W * 0.8)))
        conf = 1.0
        depth = 0.0

    ov = max(0, min(int(overlap_px), 32))
    left_rgb = arr[:, : min(W, sx + ov)]
    right_rgb = arr[:, max(0, sx - ov) :]

    left_dw = dewarp(left_rgb, method=dewarp_method, cropped=True)
    right_dw = dewarp(right_rgb, method=dewarp_method, cropped=True)

    return {
        "applied": True,
        "is_spread": True,
        "split_x": sx,
        "confidence": conf,
        "valley_depth": depth,
        "reason": None,
        "pages": [left_dw["image"], right_dw["image"]],
        "dewarp": [
            {"applied": bool(left_dw.get("applied")), "method": left_dw.get("method"),
             "reason": left_dw.get("reason")},
            {"applied": bool(right_dw.get("applied")), "method": right_dw.get("method"),
             "reason": right_dw.get("reason")},
        ],
        "ms": round((time.perf_counter() - t0) * 1000, 2),
    }


def describe() -> dict:
    """给 `cli status` / 自检用：权重在位情况 + 阈值口径，不加载任何权重。"""

    def _found(name: str) -> str | None:
        p = paths.weight_path(name, MODULE)
        return str(p) if p else None

    return {
        "edge": {"model": EDGE_MODEL, "models": list(EDGE_MODELS),
                 "weight": quadmodel.WEIGHT_NAMES[0],
                 "path": _found(quadmodel.WEIGHT_NAMES[0]),
                 "weights": [quadmodel.WEIGHT_NAMES[0]],
                 "note": "auto 先跑 DocQuadNet-256 四角模型，过自检且无结构硬伤才采用，"
                         "否则回纯几何档；模型缺席时与 classical 相同（DocAligner 2026-10-17 出局）"},
        "dewarp": {"weight": UVDOC_WEIGHT, "path": _found(UVDOC_WEIGHT),
                   "ready": _uvdoc_available(),
                   "torch_fallback": _found(UVDOC_TORCH_WEIGHT)},
        "conf_threshold": CONF_THRESHOLD,
        "safety_mm": SAFETY_MM,
        "safety_px": SAFETY_PX,
        "a4_portrait": list(A4_PORTRAIT),
    }
