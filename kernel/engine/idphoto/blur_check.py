"""模糊预检 —— 判断一张证件照是否清晰可用。

用法:
    python blur_check.py --in demo_in/            # 逐张给判定
    python blur_check.py --in 一张.jpg --face     # 用眼区判定（需 retinaface 权重）
    python blur_check.py --in demo_in/ --json     # 机器可读，给页面和自检用

设计取舍（都是被实测逼出来的，别看着别扭就改回去）：

一、不输出 0–100 分。demo_in/ 六张真实样张的 lap_var 从 105 跨到 1897，
    差 18 倍，而这反映的是内容差异（背景纹理、发丝多少）不是清晰度差异。
    任何绝对阈值的"评分"都会把合格棚拍照判成不合格。预检的职责是拦住不能用的，
    不是给能用的排名，所以只输出三类硬失败 + 人话原因。

二、判糊看眼区，不看全图。证件照里眼睛是 contrast 最高、最该锐的东西，
    跨人差异远小于全图；背景再锐也救不回一张脸糊的照片。

三、"糊"和"噪"各自独立设闸，不指望一个替另一个兜底。实测给清晰照加噪到 sigma=16，
    lap_var 从 105 涨到 530（比清晰的张三高五倍），所以单看拉普拉斯方差会把高噪糊照
    判成"清晰"。扣噪声底能救回一部分（软背景照加噪后锐度从 31 掉到 7.4），
    但救不全（棚拍人像加同样噪声后锐度反而回升）—— 因此噪点过重单独是一条失败项，
    不依赖模糊判定替它把关。

四、这套判据只拦"明显糊"，拦不住轻度软焦。实测 σ=1.5 的模糊在多数样张上仍高于阈值，
    而把阈值提到能抓住它，就会开始误杀合格照片。预检宁可漏判也不误杀，这是有意的取舍。

五、指标在长边归一化到 1024 之后算，且只缩不放。梯度均值随分辨率变化，不归一就定不出
    跨机型通用的阈值；而放大过的小图会被插值振铃造出假高频，所以小图不走这条路。

不引入任何新依赖：只用 numpy / cv2 / PIL，都已在 requirements.txt。
"""

import argparse
import json
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None

NORM_LONG_SIDE = 1024        # 改这个数等于重标下面所有阈值
EYE_BOX_RATIO = 1.1          # 眼区窗口边长 = 瞳距 × 该系数
NOISE_FLAT_PCT = 55.0        # 梯度低于此百分位的像素算"平坦区"，用来估噪声底
NOISE_K = 2.0                # 噪声底扣减系数（实测标定，不是理论值）

MIN_LONG_SIDE = 600          # 一寸成品是 413×295；清晰样张最小长边 715，此值留有余量
EYE_SHARP_MIN = 160.0        # 有效锐度低于此 → 判糊。9 张清晰样张最小 243.3，留 1.52 倍余量；
                             # 实测该值能抓住 σ≥3 的全部、σ≥2 的大部分，抓不住 σ≤1.5 的轻糊
NOISE_MAX = 6.0              # 噪声底高于此 → 判噪点过重。清晰样张最大 4.0（飞丝那张纹理重），
                             # 合成噪声 σ=8 时已到 7~11，中间只有 1.5 的间距，待真实负样本收紧

ISSUES = {
    "low_res": ("分辨率不足", "源图长边只有 {long_side}px，放大到证件照尺寸会发虚，建议换更高清的原图"),
    "blurry": ("画面偏软", "眼部细节不足（有效锐度 {sharp:.1f}），可能是手抖或没对上焦，建议重拍"),
    "noisy": ("噪点过重", "画面颗粒明显（噪声底 {noise:.1f}），多为光线不足导致，建议补光重拍"),
}

SUPPORTED = {".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff", ".webp"}


def normalize(rgb, long_side=NORM_LONG_SIDE):
    """等比缩到长边 <= long_side，**只缩不放**。

    放大过的小图实测会被插值振铃造出假高频（103×155 的图放大后锐度从 31 涨到 76），
    所以小图不在这里处理，交给 MIN_LONG_SIDE 那条分辨率闸门。
    """
    h, w = rgb.shape[:2]
    s = min(1.0, long_side / max(h, w))
    if s >= 1.0:
        return rgb
    nh, nw = max(2, int(round(h * s))), max(2, int(round(w * s)))
    return cv2.resize(rgb, (nw, nh), interpolation=cv2.INTER_AREA)


def eye_window(rgb, lm, ratio=EYE_BOX_RATIO):
    """以两眼连线中点为中心、瞳距 × ratio 为边长取方区。lm 是 face.detect 的 5×2。"""
    pts = np.asarray(lm[:2], dtype=np.float64)      # lm[0]/lm[1] = 左右眼
    center = pts.mean(axis=0)
    half = float(np.linalg.norm(pts[1] - pts[0])) * ratio / 2.0
    if half < 8:
        return None
    h, w = rgb.shape[:2]
    cx, cy = int(round(center[0])), int(round(center[1]))
    ax, ay = max(0, cx - int(half)), max(0, cy - int(half))
    bx, by = min(w, cx + int(half)), min(h, cy + int(half))
    if bx - ax < 16 or by - ay < 16:
        return None
    return rgb[ay:by, ax:bx]


def center_crop(rgb):
    """检不到眼时的退路：中间 60%。"""
    h, w = rgb.shape[:2]
    return rgb[int(h * 0.2):int(h * 0.8), int(w * 0.2):int(w * 0.8)]


def _grad(gray):
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    return np.sqrt(gx * gx + gy * gy), gx, gy


def noise_floor(rgb):
    """全图噪声底：平坦区（梯度低分位）上的拉普拉斯绝对值中位数。

    真细节集中在边缘，平坦区里剩下的高频基本就是噪声，所以这个量能
    把「有纹理的清晰图」和「有噪声的糊图」分开 —— 这是 lap_var 做不到的。
    """
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
    gm, _, _ = _grad(gray)
    lap = np.abs(cv2.Laplacian(gray, cv2.CV_32F))
    flat = gm <= np.percentile(gm, NOISE_FLAT_PCT)
    if not flat.any():
        return 0.0
    return float(np.median(lap[flat]))


def eye_sharpness(rgb_eye, noise):
    """眼区有效锐度 = 梯度峰值分位 - NOISE_K × 全图噪声底。"""
    gray = cv2.cvtColor(rgb_eye, cv2.COLOR_RGB2GRAY).astype(np.float32)
    gm, _, _ = _grad(gray)
    return float(np.percentile(gm, 99.0) - NOISE_K * noise)


def assess(rgb, face=None):
    """一张图 -> 判定。

    rgb 是 HxWx3 uint8（RGB 顺序，与 matting 层一致）。
    face 是 face.measure() 的返回（用到 lm 与 box），None 时退到中心区。

    判糊取眼区与脸区的**较大者**：实测眼睛定位偏一点，锐度就从 243 掉到 80，
    足以误杀合格照片。预检的原则是宁可漏判不误杀，所以不让一个小窗单独定罪。
    """
    long_side = max(rgb.shape[:2])
    lm = face["lm"] if face is not None and face.get("lm") is not None else None
    noise = noise_floor(normalize(rgb))

    cand = []
    if lm is not None:
        eye = eye_window(rgb, lm)
        if eye is not None:
            cand.append(("eye", eye))
    if face is not None:
        x1, y1, x2, y2 = [int(round(v)) for v in face["box"]]
        box = rgb[max(0, y1):y2, max(0, x1):x2]
        if box.size:
            cand.append(("face", box))
    if not cand:
        cand.append(("center", center_crop(rgb)))

    scored = [(reg, eye_sharpness(normalize(src), noise)) for reg, src in cand]
    region, sharp = max(scored, key=lambda t: t[1])

    codes = []
    if long_side < MIN_LONG_SIDE:
        codes.append("low_res")
    if sharp < EYE_SHARP_MIN:
        codes.append("blurry")
    if noise > NOISE_MAX:
        codes.append("noisy")

    return {
        "passes": not codes,
        "issues": [{"code": c, "text": ISSUES[c][1].format(long_side=long_side, sharp=sharp, noise=noise)}
                   for c in codes],
        "values": {"long_side": int(long_side), "sharp": round(sharp, 2), "noise": round(noise, 2)},
        "region": region,
    }


def collect(src):
    root = Path(src)
    if root.is_file():
        return [root]
    return sorted(p for p in root.rglob("*") if p.suffix.lower() in SUPPORTED)


def main():
    ap = argparse.ArgumentParser(description="证件照模糊预检")
    ap.add_argument("--in", dest="src", required=True, help="图片或目录")
    ap.add_argument("--face", action="store_true", help="用人眼区判定（需 retinaface 权重）")
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    a = ap.parse_args()

    files = collect(a.src)
    if not files:
        sys.exit(f"没有可处理的图片：{a.src}")

    det = None
    if a.face:
        from kernel.engine.idphoto import face as _f
        if not _f.WEIGHTS.exists():
            sys.exit(f"要用人脸区判定但缺权重：{_f.WEIGHTS}")
        det = _f

    rows = []
    for p in files:
        rgb = np.asarray(Image.open(p).convert("RGB"))
        fm = det.measure(rgb) if det is not None else None
        if det is not None and fm and fm["n"] != 1:
            fm = None          # 多人脸时不猜是哪张脸，退回中心区
        r = assess(rgb, face=fm)
        r["file"] = p.name
        rows.append(r)

    if a.json:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
    else:
        for r in rows:
            v = r["values"]
            mark = "通过" if r["passes"] else "；".join(i["code"] for i in r["issues"])
            print(f"{mark:22s} [{r['region']:6s}] 长边={v['long_side']:5d} "
                  f"锐度={v['sharp']:7.2f} 噪声={v['noise']:6.2f}  {r['file']}")
            if not r["passes"]:
                for i in r["issues"]:
                    print(f"    · {ISSUES[i['code']][0]}：{i['text']}")
        bad = sum(1 for r in rows if not r["passes"])
        print(f"\n共 {len(rows)} 张，{len(rows) - bad} 张可用，{bad} 张需要处理")


if __name__ == "__main__":
    main()
