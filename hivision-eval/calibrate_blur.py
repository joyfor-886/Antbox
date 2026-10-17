"""标定 blur_check 的锚点与阈值。用真实样张 + 合成退化阶梯，不猜数。"""
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

sys.path.insert(0, "/Users/joyfor/Documents/chajian/idphoto")
import blur_check as B  # noqa: E402

DEMO = Path("/Users/joyfor/Documents/chajian/idphoto/demo_in")
NORM = B.NORM_LONG_SIDE


def raw(rgb):
    return B.metrics(B.normalize(rgb))


def line(tag, m):
    print(f"{tag:26s} lap={m['lap_var']:9.2f}  ten={m['tenengrad']:7.3f}  hf={m['hf_ratio']:.6f}")


rows = {}
for p in sorted(DEMO.iterdir()):
    if p.suffix.lower() not in B.SUPPORTED:
        continue
    rgb = np.asarray(Image.open(p).convert("RGB"))
    rows[p.stem] = (rgb, raw(rgb))
    line(f"原图 {p.stem} {rgb.shape[1]}x{rgb.shape[0]}", raw(rgb))

print("\n=== 高斯模糊退化阶梯（同一张图逐步加糊，指标必须单调下降）===")
for stem in ["张三", "飞丝-正面", "复杂背景"]:
    if stem not in rows:
        continue
    rgb = rows[stem][0]
    print(f"-- {stem} --")
    for sig in [0, 0.5, 1.0, 1.5, 2.0, 3.0, 5.0]:
        src = rgb if sig == 0 else cv2.GaussianBlur(rgb, (0, 0), sig)
        line(f"   sigma={sig}", raw(src))

print("\n=== 分辨率退化（先缩小再判，模拟低清扫描件）===")
rgb = rows["张三"][0] if "张三" in rows else list(rows.values())[0][0]
for f in [1.0, 0.5, 0.3, 0.15]:
    h, w = rgb.shape[:2]
    small = cv2.resize(rgb, (int(w * f), int(h * f)), interpolation=cv2.INTER_AREA)
    line(f"   缩到 {f:.0%} -> {small.shape[1]}x{small.shape[0]}", raw(small))

print("\n=== 加噪（验证 lap_var 会不会被噪点骗高）===")
rng = np.random.default_rng(0)
for amp in [3, 8, 16]:
    noisy = np.clip(rgb.astype(np.int16) + rng.normal(0, amp, rgb.shape), 0, 255).astype(np.uint8)
    line(f"   噪声 sigma={amp}", raw(noisy))

print("\n=== 各指标分布汇总（用来定 bad/good 锚点）===")
for k in ["lap_var", "tenengrad", "hf_ratio"]:
    vals = sorted(m[k] for _, m in rows.values())
    print(f"{k:10s} 真实清晰样张 min={vals[0]:.6f} med={vals[len(vals)//2]:.6f} max={vals[-1]:.6f}")
