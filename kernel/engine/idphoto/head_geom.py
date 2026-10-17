"""无权重头部几何 —— 从已经付过成本的抠图 alpha + 画面自身的明暗结构推脸框与眼线。

为什么有这个文件：`retinaface-resnet50.onnx` 的权重授权链断在两处（见
`kernel/models/LICENSE-AUDIT.md` §2.1），按店主裁定不能用。而 `blur_check.py` 的眼区闸门
和 `capabilities/idphoto.py` 的取景标尺只用它的**两个几何量**：眼点（开锐度窗口）和脸框
（做对照区）。

本文件是实测产物，不是想当然的产物。22 张真实样张量下来，

  靠得住：发顶行（最大连通域最高点）、头的中轴列、头宽。
  靠不住：下巴与眼线。宽度剖面的「颈部收腰」在长发披肩时出现在颊部而不是脖子
          （张三：收腰 785 vs 真下巴 893）；发肩外扩点到下巴的比例在样张上跨
          0.32–1.13（复杂背景那种半身取景整个人都在肩线以下），拿它当尺子等于没有尺子。

所以眼线不走几何，走画面：眉毛与眼是脸上方最强的一对**对称暗结构**，
用「局部亮底减出的暗量」在头宽限定的列里按行统计，再要求左右两团都亮（暗），
峰行就是眉线，眼在其下方固定小偏移。下巴同理：从眼线往下找**嘴角对称暗团**，
再按眼线到嘴角的比例外推。纯比例版本（`head_geometry`）留着，它是被量的对象，不是被推荐的答案。

与 retinaface 的语义差：retinaface 的框顶在额部发际线内侧，比 alpha 的发顶低
0.03–0.14 倍图高（`face.py` 文件头就写着这条）；这里 `face_box` 按同样的语义构造，
`head_box` 才是含头发的完整头框（取景真正要的那个）。
"""

import cv2
import numpy as np

MIN_COMPONENT_PX = 200       # 最大连通域小于此就当没认出来，交给调用方降级
CROWN_EDGE_ROWS = 3          # 发顶允许这么几行毛边，不然一根飘丝就把头顶抬高
EYE_SEARCH = (0.12, 0.78)    # 眼线搜索带，单位是「发顶→肩线外扩点」的高度
EYE_BELOW_BROW = 0.10        # 眼在心眉峰下方这么多头高（眉在眼上约 0.1 头高是解剖常识）
MOUTH_SEARCH = (0.30, 1.05)  # 嘴角搜索带，单位是「发顶→眼线」
EYE_TO_MOUTH = 0.72          # 眼线→嘴角 占 发顶→眼线 的比例（样张实测 0.66–0.80）
IPD_OVER_HEAD_W = 0.46       # 瞳距 / 头宽；样张实测 retinaface 给的是 0.42–0.48
EYE_ROW_HALFSPAN = 0.05      # 眼行统计窗口半高，单位头高
MIN_DARK_CONTRAST = 6.0      # 暗量低于此认为没有眼结构（闭眼、过曝、剪影），交回调用方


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


def _smooth(a, k):
    k = max(1, int(k))
    return np.convolve(a, np.ones(k, np.float64) / k, mode="same")


def _shoulder_row(prof, crown, bottom):
    """肩线外扩点：第一次「跨度达到躯干宽度 80% 并且之后不再回落」的那一行。

    只当搜索带的尺度用，不当下巴用——样张上这个点到下巴的比例跨 0.32–1.13。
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
    """alpha(H,W) 0..1 → 头部几何（不含下巴/眼线的可信估计，见模块说明）。

    发顶 / 中轴 / 头宽 是量出来靠得住的三件；chin 只是 `CROWN_TO_CHIN_FALLBACK`
    那一档兜底，真要用请走 `locate_eyes()` + `face_box_from_features()`。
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
            "hair_top": crown,                            # 兼容旧字段名
            "head_h_scale": max(8.0, shoulder - crown),   # 搜索带尺度，不是头高
            "comp_bottom": bottom, "person_bbox": (int(left[rows].min()), int(crown),
                                                   int(right[rows].max()), int(bottom)),
            "_ext": ext, "_left": left, "_right": right, "_crown": int(crown)}


def _dark_map(rgb, scale):
    """局部亮底减出来的暗量图：眉毛、眼窝、鼻孔、嘴角这种「比周围暗的结构」会亮起来。"""
    g = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
    k = int(max(5, min(121, round(scale))))
    if k % 2 == 0:
        k += 1
    bg = cv2.GaussianBlur(g, (0, 0), k / 4.0)
    return np.clip(bg - g, 0, None)


def locate_eyes(rgb, geom):
    """对称暗结构定眼线与瞳距。返回 dict 或 None（认不出就别硬给）。

    做法：在 [发顶+0.12, 发顶+0.78]×肩线尺度 的行带里，对每一行取「左右两只眼该在的
    两个窗」的暗量高分位，两窗都高才算峰。这样能压掉单边的头发边、阴影、衣领。
    """
    if geom is None:
        return None
    h, w = rgb.shape[:2]
    ext, left, right = geom["_ext"], geom["_left"], geom["_right"]
    crown = geom["crown"]
    hs = geom["head_h_scale"]
    head_w, cx = geom["head_w"], geom["cx"]
    y0 = int(np.clip(round(crown + EYE_SEARCH[0] * hs), 0, h - 8))
    y1 = int(np.clip(round(crown + EYE_SEARCH[1] * hs), y0 + 8, h - 2))
    if y1 - y0 < 8:
        return None
    dark = _dark_map(rgb, head_w * 0.45)
    # 行的暗量：先按头宽限列，再取每行的 92 分位（一行的眼睛暗团只占行宽一小部分）
    x0 = int(np.clip(round(cx - 0.52 * head_w), 0, w - 8))
    x1 = int(np.clip(round(cx + 0.52 * head_w), x0 + 8, w - 2))
    rows = np.percentile(dark[y0:y1, x0:x1], 92, axis=1)
    half = max(2, int(round(EYE_ROW_HALFSPAN * hs)))
    rows = _smooth(rows, 2 * half + 1)
    peak = int(np.argmax(rows))
    if rows[peak] < MIN_DARK_CONTRAST:
        return None
    brow = y0 + peak
    eye_y = brow + EYE_BELOW_BROW * hs
    # 瞳距：在眼行窗口里把暗量按列压成一条曲线，找中轴两侧的第一个峰
    win = dark[max(0, int(eye_y) - half):int(eye_y) + half + 1, x0:x1]
    col = np.percentile(win, 90, axis=0) if win.size else np.zeros(x1 - x0)
    col = _smooth(col, max(3, int(0.06 * (x1 - x0))))
    base = float(np.median(col))
    best = None
    for frac in np.arange(0.10, 0.42, 0.01):
        d = frac * head_w
        li = int(np.clip(round((cx - d) - x0), 0, len(col) - 1))
        ri = int(np.clip(round((cx + d) - x0), 0, len(col) - 1))
        sc = min(col[li], col[ri])
        if col[li] > base and col[ri] > base and (best is None or sc > best[0]):
            best = (sc, 2.0 * d)
    ipd = float(best[1]) if best else IPD_OVER_HEAD_W * head_w
    ipd = float(np.clip(ipd, 0.28 * head_w, 0.62 * head_w))
    return {"eye_y": float(eye_y), "brow_y": float(brow), "ipd": ipd,
            "eye_x": (float(cx - ipd / 2), float(cx + ipd / 2)),
            "contrast": float(rows[peak]), "cx": cx, "head_w": head_w}


def face_box_from_features(geom, eyes, rgb=None):
    """眼线 + 嘴角 → 下巴 → 脸框。没有眼信息就退回纯比例（并被实测打脸）。"""
    if eyes is None:
        return None
    crown, hs, head_w, cx = geom["crown"], geom["head_h_scale"], geom["head_w"], geom["cx"]
    eye_y = eyes["eye_y"]
    # 嘴角：眼行以下，同样的对称暗团判据（嘴是比脸颊暗的一团）
    h, w = (rgb.shape[:2] if rgb is not None else (10 ** 6, 10 ** 6))
    eyeh = max(8.0, eye_y - crown)
    y0 = int(np.clip(round(eye_y + MOUTH_SEARCH[0] * eyeh), 0, h - 8))
    y1 = int(np.clip(round(eye_y + MOUTH_SEARCH[1] * eyeh), y0 + 8, h - 2)) if rgb is not None else y0 + 8
    mouth = None
    if rgb is not None and y1 - y0 > 6:
        dark = _dark_map(rgb, head_w * 0.45)
        x0 = int(np.clip(round(cx - 0.34 * head_w), 0, w - 8))
        x1 = int(np.clip(round(cx + 0.34 * head_w), x0 + 8, w - 2))
        rows = np.percentile(dark[y0:y1, x0:x1], 92, axis=1)
        rows = _smooth(rows, max(3, int(0.08 * (y1 - y0))))
        peak = int(np.argmax(rows))
        if rows[peak] >= MIN_DARK_CONTRAST * 0.6:
            mouth = y0 + peak
    eye_span = eye_y - crown
    chin = mouth + 0.30 * eye_span if mouth is not None else eye_y + 0.95 * eye_span
    chin = max(chin, eye_y + 0.55 * eye_span)
    brow = crown + 0.06 * (chin - crown)               # retinaface 的框顶在额部，不在发顶
    return {"chin": float(chin), "mouth": (float(mouth) if mouth is not None else None),
            "box": (float(cx - head_w / 2), float(brow), float(cx + head_w / 2), float(chin)),
            "head_box": (float(cx - head_w / 2), float(crown), float(cx + head_w / 2), float(chin))}


def landmarks_from(geom, eyes, chin=None):
    """→ blur_check.eye_window 需要的 5×2。只有前两行真的被用到。"""
    cx, ipd, y = geom["cx"], eyes["ipd"], eyes["eye_y"]
    half = ipd / 2.0
    face_h = (chin or (y + 0.95 * (y - geom["crown"]))) - geom["crown"]
    nose = y + 0.42 * face_h * 0.5
    mouth = y + 0.60 * face_h * 0.5
    mw = 0.30 * geom["head_w"]
    return np.array([[cx - half, y], [cx + half, y], [cx, nose],
                     [cx - mw, mouth], [cx + mw, mouth]], np.float32)


def measure(rgb, alpha):
    """接口对齐 `face.measure()`：出框 + 5 关键点 + 取景指标。认不出来返回 None。

    `score` 不是检测置信度：暗结构对比度归一后的可用度，只给调用方筛掉「认不准」。
    """
    geom = head_geometry(alpha)
    if geom is None:
        return None
    eyes = locate_eyes(rgb, geom)
    if eyes is None:
        return {"n": 0, "box": None, "score": 0.0, "lm": None, "roll": 0.0,
                "geom": geom, "eyes": None, "top_ratio": None, "width_ratio": None,
                "eye_y_ratio": None}
    fb = face_box_from_features(geom, eyes, rgb)
    h, w = rgb.shape[:2]
    lm = landmarks_from(geom, eyes, fb["chin"])
    return {"n": 1, "box": fb["box"], "score": float(min(1.0, eyes["contrast"] / 40.0)),
            "lm": lm, "roll": 0.0, "geom": geom, "eyes": eyes, "face": fb,
            "top_ratio": float(fb["box"][1] / h), "width_ratio": float((fb["box"][2] - fb["box"][0]) / w),
            "eye_y_ratio": float(eyes["eye_y"] / h)}
