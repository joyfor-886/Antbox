"""从 MODNet alpha + YuNet 人脸检测量出取景要的三个量：发顶、下巴、中轴。

为什么这么分工：
- **发顶**只能从 alpha 的完整人像轮廓取。人脸检测框的顶在额部发际线内侧，
  比真正含头发的发顶低，直接拿来当「头顶」会把头量小。
- **下巴**用 YuNet 的人脸框底边。旧版用「明暗结构找眉/嘴角再按比例外推」，
  在长发、刘海、领口、胡须上整段失效：实测 5 张样张里 4 张下巴错 60–230px，
  参考线因此落在眼睛或胸口。YuNet 的框底与 MediaPipe Face Mesh 的 chin
  （landmark 152）逐张对比只差 0.5%–2.1% 头高，见
  `kernel/tests/test_capabilities_idphoto.py::test_yunet_chin_matches_independent_ground_truth`。
- **中轴**取 YuNet 人脸框中心，不再取 alpha 最宽行中心；长发/侧身不会把中轴带偏。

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
YUNET_SCORE_TH = 0.6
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


def detect_faces(rgb):
    """RGB(H,W,3) → 全部人脸，按面积降序；没有（或权重/后端不可用）返回 []。

    每张脸：`box=(x1, y1, x2, chin)`（框底边就是下巴）、`score`、`lm` 5×2。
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
    if rows is None or not len(rows):
        return []
    faces = []
    for f in rows:
        x, y, fw, fh = (float(v) for v in f[:4])
        score = float(f[14])
        if fw <= 8 or fh <= 8 or score < YUNET_SCORE_TH:
            continue
        chin = y + fh
        if chin <= 0 or y >= h or x >= w or x + fw <= 0:
            continue
        faces.append({"box": (x, y, x + fw, chin), "chin": chin, "score": score,
                      "lm": np.asarray(f[4:14], np.float32).reshape(5, 2),
                      "face_w": fw, "face_h": fh})
    faces.sort(key=lambda f: -(f["box"][2] - f["box"][0]) * (f["box"][3] - f["box"][1]))
    return faces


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
    x1, y1, x2, chin = face["box"]
    lm = face["lm"]
    eye_y = float((lm[0, 1] + lm[1, 1]) / 2.0)
    mouth_y = float((lm[3, 1] + lm[4, 1]) / 2.0)
    ipd = float(np.linalg.norm(lm[0] - lm[1]))
    cx = float((x1 + x2) / 2.0)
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
