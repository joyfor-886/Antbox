"""RetinaFace 人脸检测：出人脸框 + 5 个关键点，用来给取景标尺提供客观依据。

解码部分（PriorBox / decode / nms）取自 HivisionIDPhotos 的
hivision/creator/retinaface/{prior_box,box_utils,inference}.py（Apache-2.0），
按本项目需要合并成单文件并改了输入接口：入参是 RGB uint8，不再依赖 cv2.imread。

注意出的是「脸框」（眉弓到下巴），不含头发。实测框顶比发丝最高点低
0.03–0.14 倍图高，所以头顶留白必须继续用 alpha 轮廓算，别拿这个框顶当头顶。
"""

import numpy as np

from kernel.shared import paths

WEIGHT_NAME = "retinaface-resnet50.onnx"
# 权重位置改由内核查找链给（models/idphoto → models → 挂载目录 → ~/.u2net）。
# 找不到时退回默认摆放位置，好让 blur_check.py --face 能如实说「放哪儿」；
# 查找本身不抛异常，与原仓库那条硬编码路径同样的「是个路径而不是判决」。
WEIGHTS = paths.weight_path(WEIGHT_NAME, "idphoto") or paths.models_dir("idphoto") / WEIGHT_NAME

CFG = {
    "min_sizes": [[16, 32], [64, 128], [256, 512]],
    "steps": [8, 16, 32],
    "variance": [0.1, 0.2],
    "clip": False,
}
CONF_TH = 0.6        # 证件照只有一张正脸，阈值放低一点，别漏
NMS_TH = 0.3
TOP_K = 5000

_SESS = None


def _sess():
    global _SESS
    if _SESS is None:
        import onnxruntime as ort
        _SESS = ort.InferenceSession(str(WEIGHTS), providers=["CPUExecutionProvider"])
    return _SESS


def _priors(h, w):
    """anchor 中心与尺寸，归一化到 0..1。（原 PriorBox.forward）"""
    from itertools import product
    out = []
    for k, step in enumerate(CFG["steps"]):
        fh, fw = int(np.ceil(h / step)), int(np.ceil(w / step))
        for i, j in product(range(fh), range(fw)):
            for ms in CFG["min_sizes"][k]:
                out += [(j + 0.5) * step / w, (i + 0.5) * step / h, ms / w, ms / h]
    return np.array(out, np.float32).reshape(-1, 4)


def _decode(loc, priors):
    v0, v1 = CFG["variance"]
    boxes = np.concatenate((
        priors[:, :2] + loc[:, :2] * v0 * priors[:, 2:],
        priors[:, 2:] * np.exp(loc[:, 2:] * v1),
    ), 1)
    boxes[:, :2] -= boxes[:, 2:] / 2
    boxes[:, 2:] += boxes[:, :2]
    return boxes


def _decode_landm(pre, priors):
    v0 = CFG["variance"][0]
    return np.concatenate(
        [priors[:, :2] + pre[:, i * 2:i * 2 + 2] * v0 * priors[:, 2:] for i in range(5)], 1)


def _nms(dets, th):
    x1, y1, x2, y2, s = dets[:, 0], dets[:, 1], dets[:, 2], dets[:, 3], dets[:, 4]
    areas = (x2 - x1 + 1) * (y2 - y1 + 1)
    order = s.argsort()[::-1]
    keep = []
    while order.size:
        i = order[0]
        keep.append(i)
        xx1 = np.maximum(x1[i], x1[order[1:]])
        yy1 = np.maximum(y1[i], y1[order[1:]])
        xx2 = np.minimum(x2[i], x2[order[1:]])
        yy2 = np.minimum(y2[i], y2[order[1:]])
        inter = np.maximum(0.0, xx2 - xx1 + 1) * np.maximum(0.0, yy2 - yy1 + 1)
        ov = inter / (areas[i] + areas[order[1:]] - inter)
        order = order[np.where(ov <= th)[0] + 1]
    return keep


def detect_faces(rgb, conf=CONF_TH):
    """rgb: HxWx3 uint8。返回按面积降序的 [{box:(x1,y1,x2,y2), score, lm:5x2}]。"""
    img = np.asarray(rgb)
    h, w = img.shape[:2]
    # 标准 InsightFace 预处理：喂 BGR，减 Caffe 均值 B104/G117/R123
    x = img.astype(np.float32)[:, :, ::-1] - np.array([104.0, 117.0, 123.0], np.float32)

    sess = _sess()
    loc, conf_o, landm = sess.run(None, {sess.get_inputs()[0].name: x.transpose(2, 0, 1)[None]})
    priors = _priors(h, w)
    boxes = _decode(np.squeeze(loc, 0), priors) * np.array([w, h, w, h])
    scores = np.squeeze(conf_o, 0)[:, 1]
    lms = _decode_landm(np.squeeze(landm, 0), priors) * np.array([w, h] * 5)

    keep = np.where(scores > conf)[0]
    if not len(keep):
        return []
    boxes, lms, scores = boxes[keep], lms[keep], scores[keep]
    order = scores.argsort()[::-1][:TOP_K]
    dets = np.hstack((boxes[order], scores[order, None]))
    idx = _nms(dets, NMS_TH)
    dets, lms = dets[idx], lms[order][idx]

    faces = []
    for d, lm in zip(dets, lms):
        faces.append({"box": (float(d[0]), float(d[1]), float(d[2]), float(d[3])),
                      "score": float(d[4]),
                      "lm": lm.reshape(5, 2)})
    faces.sort(key=lambda f: -(f["box"][2] - f["box"][0]) * (f["box"][3] - f["box"][1]))
    return faces


def roll_angle(face):
    """以两眼连线为基准的侧倾角，用于判断照片该不该先转正。"""
    le, re = face["lm"][0], face["lm"][1]
    return float(np.degrees(np.arctan2(re[1] - le[1], re[0] - le[0])))


def measure(rgb):
    """人脸框 → 取景指标：眼位、脸宽占比、侧倾。检测不到返回 None。

    top_ratio 只是框顶（约眉弓）在画面里的位置，不是头顶，别拿它算头顶留白。
    """
    faces = detect_faces(rgb)
    if not faces:
        return None
    f = faces[0]
    h, w = rgb.shape[:2]
    x1, y1, x2, y2 = f["box"]
    return {"n": len(faces), "box": f["box"], "score": f["score"], "lm": f["lm"],
            "roll": roll_angle(f),
            "top_ratio": y1 / h, "width_ratio": (x2 - x1) / w,
            "eye_y_ratio": float(f["lm"][:2, 1].mean() / h)}
