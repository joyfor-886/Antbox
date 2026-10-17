"""试卷扫描 · 几何段引擎（找边 / 几何自检 / 裁切 / 拉直）。

对应 ANTOOLBOX.md §6 **C-4**（找边不训练：几何自检 + 手动四角是主路径）与 **C-1**（打印门禁
据 `needs_review` 阻断）。实测依据全部来自 `anttoolbox-probe/edge-real/REPORT.md`：

* DocAligner 现成件在 25 张真实样张上返回满四角 **11/25 = 44%**，角点误差中位 **127.6px**，
  **0 张自带 ≥2mm 安全边**，8 张可靠检出里 **6 张会切进内容**。
* 🔴 **4 例静默输出错误结果**（`dewarpnet_13_2 / 14_2 / 1_1 / own_img1`）置信度
  0.64 / 0.72 / 0.75 / 0.80，**与干净检出完全重叠** → 光调阈值一条也拦不住。
  所以本模块的**真正交付物不是找边，而是与置信度无关的几何自检**（`check_quad`）。
* UVDoc 拉直只在「边检出的 8 张」上有效，边失败时会连背景一起拉歪 → `dewarp` 必须
  gate 在裁边成功之后（`quad is None` 一律原样返回）。

三条对外函数（签名固定，主线据此接线）：`find_edges` / `rectify` / `dewarp`。
UI 侧拖出来的**手动四角**走同一个 `check_quad` —— 它是主路径不是兜底，所以自检逻辑
绝不藏在模型分支里。

运行时：权重寻址、provider 探测与降级、缺权重不抛异常，全部委托 `kernel.shared.inference`
与 `kernel.shared.paths`，本模块不自己写。找边走 ONNX Runtime（不依赖 `docaligner` 包，
只照抄它的 pre/postprocess 语义）；拉直依赖 torch，缺席时**降级为原样返回**而不是报错。

坐标口径：所有 quad 都是**像素坐标**、顺序 **TL / TR / BR / BL**、`float`。
"""

from __future__ import annotations

import time

import cv2
import numpy as np

from kernel.shared import inference, paths

MODULE = "docscan"

# ---------- 权重（文件名即 key，位置交给 paths 的查找链）----------
HEATMAP_WEIGHT = "fastvit_sa24_h_e_bifpn_256_fp32.onnx"   # 实测中位 0.28s，主线默认
POINT_WEIGHT = "lcnet050_p_multi_decoder_l3_d64_256_fp32.onnx"  # 实测 0.0085s，工程压缩档
LCNET100_WEIGHT = "lcnet100_h_e_bifpn_256_fp32.onnx"      # 对照组
UVDOC_WEIGHT = "uvdoc_best_model.pkl"                     # MIT，32MB

EXPECTED = [
    (HEATMAP_WEIGHT, "找边主档（DocAligner heatmap fastvit_sa24），缺失则自动找边不可用、只能手动四角"),
    (POINT_WEIGHT, "找边提速档（point lcnet050，约快 30 倍），检出集与主档不同，可选"),
    (UVDOC_WEIGHT, "弯曲拉直（UVDoc），缺失则跳过拉直、裁切不受影响"),
]


def register_expected_weights() -> None:
    """把 docscan 的权重清单登记进底座清单（§paths 注释：engine 可在运行时覆盖本表）。

    刻意**不在 import 期自动执行** —— 底座测试对 `EXPECTED_WEIGHTS` 的默认内容有断言，
    副作用留给主线在装配 capability 时显式调用。
    """
    table = paths.EXPECTED_WEIGHTS.setdefault(MODULE, [])
    for row in EXPECTED:
        if row not in table:
            table.append(row)


# ---------- 推理参数（照抄 docaligner.heatmap_reg.infer 的语义）----------
IMG_SIZE_INFER = (256, 256)
HEATMAP_THRESHOLD = 0.3          # docaligner postprocess 默认
POINT_HAS_OBJ = 0.5              # docaligner point postprocess 门限
EDGE_MODEL = "heatmap"           # 可切 "point"（工程压缩档）

CONF_THRESHOLD = 0.6             # §C-4 裁定 1：阈值 0.6，人工确认约 64% 是可接受产品形态

# ---------- 输出尺寸与安全边 ----------
TARGET_DPI = 300
A4_PORTRAIT = (2480, 3508)       # (w, h) @300dpi，§D-1：2480 是短边
SAFETY_MM = 2.0                  # §C-4 / REPORT §3：实测现成件 0 张自带 2mm 外扩
SAFETY_PX = int(round(SAFETY_MM * TARGET_DPI / 25.4))   # 2mm@300dpi = 23.6 → 24px
SAFETY_PAD_PX = 2            # 取整余量：外扩是按边估的，宁可多 2px 也不许少 1px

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


def _as_rgb(rgb) -> np.ndarray:
    a = np.asarray(rgb)
    if a.ndim != 3 or a.shape[2] != 3:
        raise ValueError(f"需要 HxWx3 图像，收到 shape={a.shape}")
    return a if a.dtype == np.uint8 else np.clip(a, 0, 255).astype(np.uint8)


def _bgr(rgb: np.ndarray) -> np.ndarray:
    """DocAligner 权重是在 cv2.imread 的 BGR 序上训的，喂 RGB 会系统性偏角点。"""
    return rgb[:, :, ::-1]


# ================= 找边：模型侧 =================

def _edge_session(weight: str):
    return inference.open_model(weight, module=MODULE)


def _preprocess(bgr: np.ndarray) -> dict:
    """照抄 docaligner.preprocess：等比不管的 256² resize + CHW + /255。"""
    img = cv2.resize(bgr, (IMG_SIZE_INFER[1], IMG_SIZE_INFER[0]), interpolation=cv2.INTER_LINEAR)
    x = np.transpose(img, axes=(2, 0, 1)).astype(np.float32)[None] / 255.0
    return {"x": x, "size_ori": (bgr.shape[0], bgr.shape[1])}


def _corner_from_heatmap(ch: np.ndarray, size_hw: tuple[int, int]):
    """单角热图 → 像素坐标：阈值化 → Otsu → 最大连通轮廓 → 矩心（与参考实现同构）。

    与 docaligner 一致的两个「丢角」分支：没有任何点过阈值（全零 → Otsu 阈值 0 → 空掩膜）、
    以及最大面积出现平局（多块同面积 → 参考实现返回 >2 个数被丢弃）。丢角即 `n<4`。
    """
    pred = cv2.resize(np.asarray(ch, np.float32), (size_hw[1], size_hw[0]),
                      interpolation=cv2.INTER_LINEAR)
    pred = np.where(pred < HEATMAP_THRESHOLD, 0.0, pred)
    u8 = np.uint8(np.clip(pred, 0.0, 1.0) * 255.0)
    _, binary = cv2.threshold(u8, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    contours, _ = cv2.findContours(binary, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    cs = [c for c in contours if c.shape[0] > 1]
    if not cs:
        return None
    areas = np.array([cv2.contourArea(c) for c in cs], np.float64)
    keep = [c for c, a in zip(cs, areas) if a == areas.max()]
    if len(keep) != 1:
        return None
    m = cv2.moments(keep[0])
    if m["m00"] <= 0:
        return None
    return [m["m10"] / m["m00"], m["m01"] / m["m00"]]


def _peak(ch: np.ndarray, size_hw: tuple[int, int]) -> float:
    return float(cv2.resize(np.asarray(ch, np.float32), (size_hw[1], size_hw[0]),
                            interpolation=cv2.INTER_LINEAR).max())


def _run_heatmap(sess, bgr: np.ndarray) -> tuple[np.ndarray, list[float], float]:
    """→ (poly Nx2 或空数组, 四角热图峰值, has_obj/None)。"""
    info = _preprocess(bgr)
    outs = sess.run({sess.input_names[0]: info["x"]})
    hm = np.asarray(outs[0], np.float32)
    if hm.ndim == 3:
        hm = hm[None]
    if hm.shape[1] != 4 and hm.shape[-1] == 4:      # 个别导出是 (1,H,W,4)
        hm = np.transpose(hm, (0, 3, 1, 2))
    peaks, poly = [], []
    for c in range(4):
        ch = hm[0, c]
        peaks.append(_peak(ch, info["size_ori"]))
        pt = _corner_from_heatmap(ch, info["size_ori"])
        if pt is None:
            continue
        poly.append(pt)
    return np.asarray(poly, np.float32), peaks, None


def _run_point(sess, bgr: np.ndarray) -> tuple[np.ndarray, list[float], float]:
    info = _preprocess(bgr)
    names = list(sess.input_names)
    outs = sess.run({names[0]: info["x"]})
    by_name = dict(zip(sess.output_names, outs))
    has_obj = float(np.asarray(by_name.get("has_obj", outs[0])).ravel()[0])
    pts = np.asarray(by_name.get("points", outs[-1]), np.float32).reshape(4, 2)
    h, w = info["size_ori"]
    poly = (pts * np.array([w, h], np.float32)[None]) if has_obj > POINT_HAS_OBJ else np.zeros((0, 2), np.float32)
    peaks = [float(np.clip(has_obj, 0.0, 1.0))] * 4
    return poly, peaks, has_obj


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
    return {"quad": [[float(v) for v in p] for p in q], "flags": flags,
            "needs_review": review,
            "reason": ("几何自检判疑：" + "、".join(flags)) if review else None,
            "metrics": metrics}


# ================= 对外三个函数 =================

def find_edges(rgb, *, model: str = EDGE_MODEL, confidence: float = CONF_THRESHOLD) -> dict:
    """找边 + 几何自检。任何缺件/失败都回 `quad=None` 且 `needs_review=True`，不抛异常。

    `confidence` 只做记录与「低置信 → 人工确认」的下限判决；**静默出错靠 `flags` 拦**，
    实测这 4 例的置信度与干净检出完全重叠（REPORT §4）。
    """
    arr = _as_rgb(rgb)
    bgr = _bgr(arr)
    weight = POINT_WEIGHT if model == "point" else HEATMAP_WEIGHT
    timings = {"model": 0.0, "check": 0.0}

    t0 = time.perf_counter()
    sess = _edge_session(weight)
    if not sess.ready:
        timings["model"] = time.perf_counter() - t0
        res = check_quad(arr, None)
        res["flags"] = ["weight_missing"] + res["flags"]
        return {"quad": None, "confidence": 0.0, "flags": res["flags"], "needs_review": True,
                "reason": f"找边权重不在位：{weight}", "timings": timings,
                "metrics": res["metrics"], "model": model, "weight": weight}
    try:
        poly, peaks, has_obj = (_run_point(sess, bgr) if model == "point"
                                else _run_heatmap(sess, bgr))
    except Exception as ex:                              # noqa: BLE001 - 推理挂了也是「判不出来」
        timings["model"] = time.perf_counter() - t0
        return {"quad": None, "confidence": 0.0,
                "flags": ["model_error", "edge_not_found"], "needs_review": True,
                "reason": f"找边推理失败（{type(ex).__name__}: {ex}）", "timings": timings,
                "metrics": {}, "model": model, "weight": weight}
    timings["model"] = round(time.perf_counter() - t0, 4)

    conf = round(float(min(peaks)) if len(peaks) == 4 else 0.0, 4)
    quad = poly if len(poly) == 4 else None

    t1 = time.perf_counter()
    chk = check_quad(arr, quad)
    timings["check"] = round(time.perf_counter() - t1, 4)

    flags = list(chk["flags"])
    if quad is None:
        conf = round(conf, 4)
    elif conf < confidence:
        flags.append("low_confidence")
    review = bool(flags)
    reason = chk["reason"] if quad is None else (
        f"置信度 {conf:.2f} 低于阈值 {confidence}" if "low_confidence" in flags and not
        [f for f in flags if f != "low_confidence"] else
        ("几何自检判疑：" + "、".join(f for f in flags if f != "low_confidence")
         if len(flags) > 1 else None))
    return {"quad": chk["quad"], "confidence": conf, "flags": flags, "needs_review": review,
            "reason": reason if review else None, "timings": timings,
            "metrics": {**chk["metrics"], "peaks": [round(p, 4) for p in peaks],
                        "has_obj": has_obj, "n_points": int(len(poly))},
            "model": model, "weight": weight}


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


def _page_out_size(q: np.ndarray) -> tuple[int, int]:
    """按四边形的实际朝向选 A4 输出尺寸（w,h）：竖长 → 2480×3508，横长 → 3508×2480。"""
    lens = [float(np.hypot(*(q[(i + 1) % 4] - q[i]))) for i in range(4)]
    horiz = (lens[0] + lens[2]) / 2.0
    vert = (lens[1] + lens[3]) / 2.0
    return A4_PORTRAIT if vert >= horiz else (A4_PORTRAIT[1], A4_PORTRAIT[0])


def rectify(rgb, quad, *, safety_mm: float = SAFETY_MM,
            out_size: tuple[int, int] | None = None) -> dict:
    """透视校正到 A4，并**自己外扩 ≥2mm 安全边**（实测现成件 0 张自带，REPORT §3）。

    → {"image": HxWx3 uint8, "margin_px": int, "content_cut": bool}

    `margin_px` 是原四角映射进输出后到最近画框边的距离（取四边最小值），
    够不到 `safety_mm` 折算的像素就如实报小 —— 外扩被画框夹住时（纸角本来就出画了）
    这是真实上限，不是 bug。`content_cut` 复用 `check_quad` 的「线外还是同一张纸」证据。
    """
    arr = _as_rgb(rgb)
    H, W = arr.shape[:2]
    need_px = int(round(safety_mm * TARGET_DPI / 25.4))
    if quad is None:
        full = np.array([[0, 0], [W - 1, 0], [W - 1, H - 1], [0, H - 1]], np.float32)
        size = out_size or _page_out_size(full)
        return {"image": cv2.resize(arr, size, interpolation=cv2.INTER_AREA),
                "margin_px": 0, "content_cut": False, "quad_used": None,
                "note": "无四角，原样归一到输出尺寸"}

    q = order_points(np.asarray(quad, np.float32).reshape(-1, 2))
    size = out_size or _page_out_size(q)
    lens = [float(np.hypot(*(q[(i + 1) % 4] - q[i]))) for i in range(4)]
    horiz = (lens[0] + lens[2]) / 2.0
    vert = (lens[1] + lens[3]) / 2.0
    scale = min(size[0] / max(horiz, 1e-6), size[1] / max(vert, 1e-6))
    dst = np.array([[0, 0], [size[0] - 1, 0], [size[0] - 1, size[1] - 1], [0, size[1] - 1]],
                   np.float32)

    # 外扩→映射→复核，最多两次：歪页映射到 A4 时横纵缩放不等，一次算不准 2mm 落到的边，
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
    chk = check_quad(arr, q)
    return {"image": np.ascontiguousarray(out), "margin_px": int(max(0, margin)),
            "content_cut": any(f in CONTENT_CUT_FLAGS for f in chk["flags"]),
            "quad_used": [[float(v) for v in p] for p in dq], "flags": chk["flags"],
            "required_margin_px": need_px, "margin_ok": margin >= need_px}


# ================= 拉直：UVDoc（必须 gate 在裁边成功之后）=================

_UVDOC_CACHE: dict = {}
FLAT_MAX_DISP_PX = 2.5         # 光栅格平均位移（输出像素）低于它 = 平纸，跳过拉直


def _uvdoc_available() -> bool:
    return paths.weight_path(UVDOC_WEIGHT, MODULE) is not None


def _uvdoc_model():
    """懒加载 UVDocnet；torch 缺席 / 权重不在位 / 加载失败都只回 None（降级不抛）。"""
    if "model" in _UVDOC_CACHE:
        return _UVDOC_CACHE["model"]
    model = None
    try:
        import torch
        from kernel.engine.docscan import uvdoc_net
        p = paths.weight_path(UVDOC_WEIGHT, MODULE)
        if p is None:
            raise inference.WeightMissing(UVDOC_WEIGHT,
                                          [str(c) for c in
                                           paths.weight_candidates(UVDOC_WEIGHT, MODULE)][:2],
                                          "弯曲拉直")
        net = uvdoc_net.UVDocnet(num_filter=32, kernel_size=5)
        ck = torch.load(str(p), map_location="cpu", weights_only=False)
        net.load_state_dict(ck["model_state"])
        net.eval()
        model = (net, torch)
    except Exception:                              # noqa: BLE001 - 依赖缺失是状态不是 bug
        model = None
    _UVDOC_CACHE["model"] = model
    return model


def uvdoc_grid(rgb: np.ndarray):
    """UVDoc 预测粗网格 (2, Gh, Gw)，归一化到 [-1,1]。不可用时 None。"""
    got = _uvdoc_model()
    if got is None:
        return None
    net, torch = got
    arr = _as_rgb(rgb)
    inp = cv2.resize(arr.astype(np.float32) / 255.0, (int(net_img_size()[0]),
                                                      int(net_img_size()[1])),
                     interpolation=cv2.INTER_LINEAR)
    t = torch.from_numpy(np.transpose(inp, (2, 0, 1))[None])
    with torch.no_grad():
        pts2d, _ = net(t)
    return np.asarray(pts2d[0].detach().cpu().numpy(), np.float32)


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


def dewarp(rgb, quad) -> dict:
    """弯曲拉直。**gate 在裁边成功之后**：边没检出一律原样返回。

    → {"image": ndarray, "applied": bool, "reason": str}

    实测（REPORT §5）：边检出的 8 张上 UVDoc 把文字行展平且不引入新扭曲；
    边失败时（own_img4）会连背景一起拉歪 → 绝不能对整帧跑。
    平纸不拉：位移低于 `FLAT_MAX_DISP_PX` 就原样返回，免得把直的东西拉弯。
    """
    arr = _as_rgb(rgb)
    if quad is None:
        return {"image": arr, "applied": False,
                "reason": "边未检出，跳过拉直（对整帧跑 UVDoc 会把背景一起拉歪，REPORT §5）"}
    q = np.asarray(quad, np.float32).reshape(-1, 2)
    if q.shape != (4, 2):
        return {"image": arr, "applied": False, "reason": "四角不完整，跳过拉直"}
    H, W = arr.shape[:2]
    rect = rectify(arr, q)
    page = rect["image"]
    ph, pw = page.shape[:2]

    grid = uvdoc_grid(page)
    if grid is None:
        return {"image": arr, "applied": False,
                "reason": f"拉直不可用（torch 依赖或权重 {UVDOC_WEIGHT} 不在位），已只做裁切"}
    disp = grid_displacement_px(grid, pw, ph)
    if disp < FLAT_MAX_DISP_PX:
        return {"image": arr, "applied": False,
                "reason": f"页面已平坦（网格位移 {disp:.1f}px < {FLAT_MAX_DISP_PX}px），跳过拉直"}
    out = remap_from_grid(page, grid)
    return {"image": out, "applied": True,
            "reason": f"UVDoc 拉直已应用（位移 {disp:.1f}px，输出 {pw}x{ph}，"
                      f"安全边 {rect['margin_px']}px）",
            "margin_px": rect["margin_px"], "content_cut": rect["content_cut"],
            "displacement_px": round(disp, 2)}


def describe() -> dict:
    """给 `cli status` / 自检用：权重在位情况 + 阈值口径，不加载任何权重。"""

    def _found(name: str) -> str | None:
        p = paths.weight_path(name, MODULE)
        return str(p) if p else None

    return {
        "edge": {"weight": HEATMAP_WEIGHT, "path": _found(HEATMAP_WEIGHT)},
        "edge_point": {"weight": POINT_WEIGHT, "path": _found(POINT_WEIGHT)},
        "dewarp": {"weight": UVDOC_WEIGHT, "path": _found(UVDOC_WEIGHT),
                   "ready": _uvdoc_available()},
        "conf_threshold": CONF_THRESHOLD,
        "safety_mm": SAFETY_MM,
        "safety_px": SAFETY_PX,
        "a4_portrait": list(A4_PORTRAIT),
    }
