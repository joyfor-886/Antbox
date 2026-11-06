"""从 MODNet alpha + YuNet 人脸检测量出取景要的三个量：发顶、下巴、中轴。

为什么这么分工：
- **发顶**只能从 alpha 的完整人像轮廓取。人脸检测框的顶在额部发际线内侧，
  比真正含头发的发顶低，直接拿来当「头顶」会把头量小。
- **下巴**用 YuNet 人脸框底边，且同一张脸的碎片会先被 `_group_boxes` 按空间重叠
  并成一组、取联合框底边。真实客片上 YuNet 常把一张脸拆成「额→嘴」「眼→下巴」
  上下堆叠的框，且碎片眼关键点会被框位带偏（眼中心可差 200px）；2026-10-20 用
  21 张门店真照实测，0.6 阈值 + 眼距去重会让 10 张下巴截短 93~274px、3 张误报多脸。
  联合框底边来自 YuNet 真框，不再用比例外推（0.36×眼-嘴距与真实 0.7~1.36 差 2~4 倍）。
- **中轴**取双眼中心，不再取 YuNet 人脸框中心；长发/侧身/近景时框边界并不对称，
  框中心会把中轴带偏。

YuNet 权重是 BSD-3-Clause（ShiqiYu/libfacedetection.train，权重在仓库树内），
与 RetinaFace 的授权断链不同；出处与哈希见
`kernel/models/idphoto/face_detection_yunet_2023mar.onnx.provenance.json`。
认不出脸时返回 `n=0`，把「不知道」如实交给界面，不拿比例硬猜。

与 retinaface 的语义差：retinaface 的框顶在额部发际线内侧，比 alpha 的发顶低
0.03–0.14 倍图高；这里 `face_box` 同样按「额部→下巴」构造，
`head_box` 才是含头发的完整头框（取景真正要的那个）。
"""

import threading

import cv2
import numpy as np

from kernel.shared import paths

MIN_COMPONENT_PX = 200       # 最大连通域小于此就当没认出来，交给调用方降级
CROWN_EDGE_ROWS = 3          # 发顶允许这么几行毛边，不然一根飘丝就把头顶抬高

YUNET_WEIGHT = "face_detection_yunet_2023mar.onnx"
# 0.6 会丢掉真实客片上分数 0.54~0.66 的完整脸框：2026-10-20 用 21 张门店真照实测，
# 10 张的下巴被截短 93~274px（YuNet 只给「额→嘴」的上半脸残片，分数反而更高）。
# 降到 0.45 后残片会被 _group_boxes 按空间重叠并回同一个人，不会造成多脸误报。
YUNET_SCORE_TH = 0.45
YUNET_NMS_TH = 0.3
YUNET_TOP_K = 5000

_YUNET = None
_YUNET_LOCK = threading.Lock()


def _largest_component(mask):
    """alpha 二值图 → 最大连通域。人 + 飘丝会碎成几块，取最大那块。"""
    n, labels, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8), 8)
    if n <= 1:
        return None, None
    best = int(np.argmax(stats[1:, cv2.CC_STAT_AREA])) + 1
    if stats[best, cv2.CC_STAT_AREA] < MIN_COMPONENT_PX:
        return None, None
    return labels == best, stats[best]


def width_profile(comp):
    """逐行像素数、逐行跨度（右边界-左边界）与左右边界。空行为 0/−1。"""
    ys, xs = np.nonzero(comp)
    if not len(ys):
        return None
    h = comp.shape[0]
    cnt = np.bincount(ys, minlength=h).astype(np.float64)
    lmin = np.full(h, np.inf)
    rmax = np.full(h, -np.inf)
    np.minimum.at(lmin, ys, xs)
    np.maximum.at(rmax, ys, xs)
    ok = cnt > 0
    left = np.where(ok, lmin, -1.0)
    right = np.where(ok, rmax, -1.0)
    ext = np.where(ok, right - left, 0.0)
    return {"count": cnt, "ext": ext, "left": left, "right": right}


def _shoulder_row(prof, crown, bottom):
    """肩线外扩点：第一次「跨度达到躯干宽度 80% 并且之后不再回落」的那一行。

    只当发顶连通域的验证尺度用，不当下巴用。
    """
    ext = prof["ext"]
    lo = min(bottom - 1, crown + int(0.45 * max(1, bottom - crown)))
    tail = ext[lo:bottom + 1]
    body = float(np.median(tail[tail > 0])) if (tail > 0).any() else 0.0
    if body <= 0:
        return float(bottom)
    th = 0.80 * body
    keep = max(4, int(0.12 * (bottom - crown)))
    for y in range(crown + 2, bottom):
        if ext[y] >= th and (y + keep > bottom or ext[y:y + keep].min() >= 0.6 * th):
            return float(y)
    return float(bottom)


def head_geometry(alpha):
    """alpha(H,W) 0..1 → 发顶、中轴、头宽。

    发顶 / 中轴 / 头宽是 alpha 上量出来靠得住的三件；中轴随后会被 YuNet 人脸框
    中心覆盖（见 `measure`），这里的 cx 只当没有人脸时的参照。
    """
    a = np.clip(np.asarray(alpha, np.float32), 0, 1)
    comp, _ = _largest_component(a > 0.5)
    if comp is None:
        return None
    prof = width_profile(comp)
    if prof is None:
        return None
    h, w = a.shape[:2]
    cnt, ext, left, right = prof["count"], prof["ext"], prof["left"], prof["right"]
    rows = np.nonzero(cnt)[0]
    # 发顶：连续 CROWN_EDGE_ROWS 行都有料才算，挡掉一根飘丝
    ok = [y for y in rows if y + CROWN_EDGE_ROWS < h and cnt[y:y + CROWN_EDGE_ROWS + 1].min() > 0]
    crown = float(ok[0]) if ok else float(rows[0])
    bottom = float(rows[-1])
    if bottom - crown < 16:
        return None
    shoulder = _shoulder_row(prof, int(crown), int(bottom))
    band = ext[int(crown):max(int(crown) + 2, int(shoulder))]
    head_w = float(np.percentile(band, 92)) if band.size else 0.0
    yw = int(crown + int(np.argmax(band))) if band.size else int(crown)
    if head_w <= 8:
        return None
    cx = float((left[yw] + right[yw]) / 2.0) if left[yw] >= 0 and right[yw] > left[yw] else w / 2.0
    return {"crown": crown, "bottom": bottom, "shoulder": shoulder,
            "head_w": head_w, "cx": cx,
            "hair_top": crown,
            "head_h_scale": max(8.0, shoulder - crown),
            "comp_bottom": bottom, "person_bbox": (int(left[rows].min()), int(crown),
                                                   int(right[rows].max()), int(bottom)),
            "_ext": ext, "_left": left, "_right": right, "_crown": int(crown)}


def _yunet():
    """懒加载 + 复用检测器；`setInputSize` 是实例状态，detect 时必须持锁。"""
    global _YUNET
    if _YUNET is not None:
        return _YUNET
    weight = paths.weight_path(YUNET_WEIGHT, "idphoto")
    if weight is None:
        return None
    try:
        _YUNET = cv2.FaceDetectorYN.create(
            str(weight), "", (320, 320), YUNET_SCORE_TH, YUNET_NMS_TH, YUNET_TOP_K)
    except Exception:                       # noqa: BLE001 — 缺后端/坏文件都按「认不出」处理
        _YUNET = None
    return _YUNET


def _vertical_overlap(a, b) -> float:
    return max(0.0, min(a[3], b[3]) - max(a[1], b[1]))


def _horizontal_overlap(a, b) -> float:
    return max(0.0, min(a[2], b[2]) - max(a[0], b[0]))


def _group_boxes(dets):
    """把同一张脸的多个检测框并成一组。返回 [{box: 组联合框, dets: [原框...]}]。

    实测 YuNet 在真实证件照上会把同一张脸拆成「额→嘴」「眼→下巴」等上下堆叠、
    IoU 又低于 NMS 阈值的两个框（21 张客片里 10 张下巴被截短 93~274px）。
    碎片之间眼关键点会被各自框位带偏，眼中心可差 200px —— 按眼距去重会漏合并，
    造成「一张脸报成两张」的误警。碎片始终在空间上重叠，所以按
    「纵向重叠 ≥30% 且横向重叠 ≥50%（按较小框）」合组。
    """
    groups = []
    for d in dets:
        b = d["box"]
        for g in groups:
            gb = g["box"]
            bh = min(b[3] - b[1], gb[3] - gb[1])
            bw = min(b[2] - b[0], gb[2] - gb[0])
            if bh <= 0 or bw <= 0:
                continue
            if (_vertical_overlap(b, gb) >= 0.30 * bh
                    and _horizontal_overlap(b, gb) >= 0.5 * bw):
                g["box"] = (min(b[0], gb[0]), min(b[1], gb[1]),
                            max(b[2], gb[2]), max(b[3], gb[3]))
                g["dets"].append(d)
                break
        else:
            groups.append({"box": b, "dets": [d]})
    return groups


def _mouth_to_bottom_ok(d) -> bool:
    """下巴候选判定：嘴在「框底上方 10%~50% 框高」处才算这个框带着下巴。

    嘴贴着框底（≈0）是「额→嘴」上半脸残片，它的底边不是下巴；
    嘴离框底太远（>0.5）是框延伸到了脖子/胸口。2026-10-20 用 21 张门店真照标定，
    真实下巴的比值落在 0.22~0.45，带 0.10/0.50 两侧余量。
    """
    x1, y1, x2, y2 = d["box"]
    lm = d["lm"]
    mouth_y = float((lm[3, 1] + lm[4, 1]) / 2.0)
    bh = max(1.0, y2 - y1)
    ratio = (y2 - mouth_y) / bh
    return 0.10 <= ratio <= 0.50


def detect_faces(rgb):
    """RGB(H,W,3) → 全部人脸，按面积降序；没有（或权重/后端不可用）返回 []。

    每张脸：`box=(x1, y1, x2, chin)`（联合框，底边就是下巴）、`score`、`lm` 5×2。
    5 点顺序：右眼、左眼、鼻尖、右嘴角、左嘴角。
    """
    det = _yunet()
    if det is None:
        return []
    h, w = rgb.shape[:2]
    if h < 16 or w < 16:
        return []
    try:
        with _YUNET_LOCK:
            det.setInputSize((w, h))
            _, rows = det.detect(cv2.cvtColor(np.ascontiguousarray(rgb), cv2.COLOR_RGB2BGR))
    except Exception:                       # noqa: BLE001
        return []
    cands = []
    for f in (rows if rows is not None and len(rows) else []):
        x, y, fw, fh = (float(v) for v in f[:4])
        score = float(f[14])
        if fw <= 8 or fh <= 8 or score < YUNET_SCORE_TH:
            continue
        chin = y + fh
        if chin <= 0 or y >= h or x >= w or x + fw <= 0:
            continue
        cands.append({"box": (x, y, x + fw, chin), "score": score,
                      "lm": np.asarray(f[4:14], np.float32).reshape(5, 2),
                      "face_w": fw, "face_h": fh})
    if not cands:
        return []
    faces = []
    for g in _group_boxes(cands):
        best = max(g["dets"], key=lambda d: d["score"])
        x1 = min(d["box"][0] for d in g["dets"])
        y1 = min(d["box"][1] for d in g["dets"])
        x2 = max(d["box"][2] for d in g["dets"])
        # 下巴 = 带着下巴的碎片里的最下边；没有合格候选时退回组里最下边
        # （宁可略低一点，也不把半脸残片的嘴线当下巴）。
        ok = [d["box"][3] for d in g["dets"] if _mouth_to_bottom_ok(d)]
        chin = float(max(ok)) if ok else float(max(d["box"][3] for d in g["dets"]))
        faces.append({"box": (x1, y1, x2, chin), "chin": chin,
                      "score": best["score"], "lm": best["lm"],
                      "face_w": x2 - x1, "face_h": chin - y1})
    faces.sort(key=lambda f: -(f["face_w"] * f["face_h"]))
    return faces


def face_chin(face):
    """脸的下巴：组联合框的底边（detect_faces 已并掉同脸碎片）。

    不再用「嘴到框底比例 + 0.36×眼-嘴距」外推 —— 2026-10-20 用 21 张门店真照实测，
    真实嘴-下巴 ≈ (0.7~1.36)×眼-嘴距，0.36 差 2~4 倍，双向都会把下巴推错：
    框正确时把它上推（王明 1346→1215），框截短时又补不够（吴逸豪 765→834，真值 1044）。
    联合框底边来自 YuNet 真框，比任何比例外推都可靠。
    """
    chin = face.get("chin")
    if chin is not None:
        return float(chin)
    return float(face["box"][3])


def face_center(face):
    """中轴取双眼中心，不取人脸框中心。

    近景/侧转时 YuNet 框的左右边界并不对称，框中心会把中轴带偏；双眼中心与
    鼻尖/脸部中线更稳，也正好是自动构图要的「头中轴」。
    """
    lm = face.get("lm")
    if lm is not None:
        x = float((lm[0, 0] + lm[1, 0]) / 2.0)
        if np.isfinite(x):
            return x
    x1, _, x2, _ = face["box"]
    return float((x1 + x2) / 2.0)


def detect_face(rgb):
    """最大一张脸；没有就 None。取景只需要一张，多脸由调用方自己判。"""
    faces = detect_faces(rgb)
    return faces[0] if faces else None


def face_metrics(rgb):
    """`face.measure()` 的老口径（detect_face@1 / blur_check 在用）：框、5 点、侧倾。

    与老实现一样，`top_ratio` 是框顶（约眉弓）而不是发顶，不能拿来算留白。
    """
    faces = detect_faces(rgb)
    if not faces:
        return None
    f = faces[0]
    h, w = rgb.shape[:2]
    x1, y1, x2, y2 = f["box"]
    lm = f["lm"]
    roll = float(np.degrees(np.arctan2(lm[1][1] - lm[0][1], lm[1][0] - lm[0][0])))
    return {"n": len(faces), "box": f["box"], "score": f["score"], "lm": lm,
            "roll": roll, "top_ratio": y1 / h, "width_ratio": (x2 - x1) / w,
            "eye_y_ratio": float(lm[:2, 1].mean() / h)}


def measure(rgb, alpha):
    """接口对齐 `face.measure()`：出框 + 5 关键点 + 取景指标。认不出来返回 n=0。"""
    geom = head_geometry(alpha)
    if geom is None:
        return None
    face = detect_face(rgb)
    if face is None:
        return {"n": 0, "box": None, "score": 0.0, "lm": None, "roll": 0.0,
                "geom": geom, "eyes": None, "face": None, "top_ratio": None,
                "width_ratio": None, "eye_y_ratio": None}

    h, w = rgb.shape[:2]
    x1, y1, x2, _ = face["box"]
    chin = face_chin(face)
    lm = face["lm"]
    eye_y = float((lm[0, 1] + lm[1, 1]) / 2.0)
    mouth_y = float((lm[3, 1] + lm[4, 1]) / 2.0)
    ipd = float(np.linalg.norm(lm[0] - lm[1]))
    cx = face_center(face)
    geom = dict(geom)
    geom["cx"] = cx
    crown = float(geom["crown"])
    if chin - crown < 16:
        return None
    return {
        "n": 1,
        "box": face["box"],
        "score": face["score"],
        "lm": lm,
        "roll": 0.0,
        "geom": geom,
        "eyes": {"eye_y": eye_y, "brow_y": None, "ipd": ipd,
                 "eye_x": (float(lm[0, 0]), float(lm[1, 0])),
                 "contrast": face["score"], "cx": cx, "head_w": float(geom["head_w"])},
        "face": {"chin": float(chin), "mouth": mouth_y, "box": face["box"],
                 "head_box": (x1, crown, x2, float(chin))},
        "top_ratio": float(y1 / h),
        "width_ratio": float((x2 - x1) / w),
        "eye_y_ratio": float(eye_y / h),
    }
