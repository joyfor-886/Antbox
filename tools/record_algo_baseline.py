"""记录证件照算法层的回归基线 —— M-1 第 1 步，迁移前的唯一对照物。

迁移的铁律是「只搬不改」，而「没改」必须能被证明。界面截图证明不了算法，
只有算法输出本身可以：所以对 demo_in 里每张样张，把人脸度量、抠图 alpha、
换底成品、模糊预检四段的关键数值和 **产物 sha256** 全落盘。
迁移后拿同一样张、同一权重、同一 provider 再跑一遍，哈希逐位相等才算零回归。

    python tools/record_algo_baseline.py --idphoto ../idphoto \
        --out kernel/tests/baselines/idphoto-v9-algo-freeze.json

输入目录用 --src 覆盖；权重缺失的模型会被跳过并在 meta 里记明，不静默忽略。
"""

import argparse
import hashlib
import importlib
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from PIL import Image


SUPPORTED = {".jpg", ".jpeg", ".png", ".bmp", ".webp"}


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def alpha_array(arr: np.ndarray) -> np.ndarray:
    """alpha 存成数组的 sha256 前先固定量化，避免 float 末位抖动被误判成回归。"""
    return (np.clip(arr, 0, 1) * 255).round().astype(np.uint8)


def png_bytes(img: Image.Image) -> bytes:
    """确定性编码：PIL 的 PNG 默认不带时间戳，JPEG 也不带，但统一走这里最稳。"""
    import io
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def face_dict(m):
    if m is None:
        return None
    return {"n": int(m["n"]),
            "box": [round(float(v), 3) for v in m["box"]],
            "score": round(float(m["score"]), 6),
            "lm": [[round(float(x), 3), round(float(y), 3)] for x, y in np.asarray(m["lm"])],
            "roll": round(float(m["roll"]), 4),
            "top_ratio": round(float(m["top_ratio"]), 5),
            "width_ratio": round(float(m["width_ratio"]), 5),
            "eye_y_ratio": round(float(m["eye_y_ratio"]), 5)}


def run_sample(path: Path, mods, models, opts_factory):
    matting, face, blur, swap = (mods[k] for k in ("matting", "face", "blur_check", "swap_bg"))
    rgb = np.asarray(Image.open(path).convert("RGB"))
    entry = {"file": path.name, "sha256_in": sha256_file(path),
             "size": [int(rgb.shape[1]), int(rgb.shape[0])]}

    m = face.measure(rgb)
    entry["face"] = face_dict(m)

    if m is not None:
        entry["blur"] = blur.assess(rgb, m)
        entry["blur"]["lm_used"] = True
    else:
        entry["blur"] = blur.assess(rgb, None)
        entry["blur"]["lm_used"] = False

    entry["matting"] = {}
    for key in models:
        if not matting.weight_ready(key):
            entry["matting"][key] = {"skipped": "权重缺失"}
            continue
        t0 = time.perf_counter()
        alpha = np.asarray(matting.get_runner(key)(rgb, False), dtype=np.float32)
        dt = time.perf_counter() - t0
        a8 = alpha_array(alpha)
        entry["matting"][key] = {
            "sha256_alpha": sha256_bytes(a8.tobytes()),
            "alpha_shape": [int(alpha.shape[0]), int(alpha.shape[1])],
            "coverage": round(float((a8 > 127).mean()), 6),
            "alpha_mean": round(float(alpha.mean()), 6),
            "secs": round(dt, 3),
        }

    entry["swap_bg"] = {}
    for key in models:
        if not matting.weight_ready(key):
            continue
        try:
            im = Image.open(path).convert("RGB")
            out, info = swap.process_image(im, matting.get_runner(key), opts_factory())
            entry["swap_bg"][key] = {
                "sha256_out": sha256_bytes(png_bytes(out)),
                "out_size": [int(out.size[0]), int(out.size[1])],
                "old_bg": list(info["old_bg"]),
                "person_h": int(info["person_h"]),
                "bbox": [int(v) for v in info["bbox"]],
            }
        except Exception as ex:
            entry["swap_bg"][key] = {"error": f"{type(ex).__name__}: {ex}"}
    return entry


def load_impl(spec):
    """按形态加载算法层，返回 (模块字典, 仓库根)。

    idphoto=<目录> —— 迁移前的原仓库，四个模块平铺在根上
    kernel=<目录>  —— 迁移后的内核包；<目录> 是**仓库根**，必须挂进 sys.path，
                      否则 `import kernel` 找不到（判据工具曾经就缺这一步，跑不通）
    """
    kind, _, arg = spec.partition("=")
    root = Path(arg or ".").resolve()
    sys.path.insert(0, str(root))
    if kind == "idphoto":
        import blur_check, face, matting, swap_bg  # noqa: F401,E402
    elif kind == "kernel":
        importlib.import_module("kernel")                      # 先坐实包能导入
        matting = importlib.import_module("kernel.engine.idphoto.matting")
        face = importlib.import_module("kernel.engine.idphoto.face")
        blur_check = importlib.import_module("kernel.engine.idphoto.blur_check")
        swap_bg = importlib.import_module("kernel.engine.idphoto.swap_bg")
    else:
        raise SystemExit(f"--impl 要用 kernel=<仓库根> 或 idphoto=<目录>，收到 {spec!r}")
    return {"matting": matting, "face": face, "blur_check": blur_check,
            "swap_bg": swap_bg}, root


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--impl", default="idphoto=.",
                    help="算法层形态：idphoto=<目录> 或 kernel=<仓库根>")
    ap.add_argument("--src", default=None, help="样张目录；idphoto 形态默认 <目录>/demo_in")
    ap.add_argument("--models", default="modnet", help="逗号分隔的抠图模型 key")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    mods, root = load_impl(args.impl)
    matting, swap_bg = mods["matting"], mods["swap_bg"]
    kind = args.impl.partition("=")[0]

    models = [m.strip() for m in args.models.split(",") if m.strip()]
    unknown = [m for m in models if m not in {k for k, _, _ in matting.MODELS}]
    if unknown:
        raise SystemExit(f"模型不在 matting.MODELS 清单里：{unknown}（当前： "
                         f"{[k for k, _, _ in matting.MODELS]}）")

    if args.src:
        src = Path(args.src)
    elif kind == "idphoto":
        src = root / "demo_in"
    else:
        raise SystemExit("kernel 形态没有 idphoto 的目录约定，必须显式给 --src 指定样张目录")
    files = sorted(p for p in src.rglob("*") if p.suffix.lower() in SUPPORTED)
    if not files:
        raise SystemExit(f"没找到样张：{src}")

    samples = []
    for f in files:
        print(f"[{len(samples) + 1}/{len(files)}] {f.name} …", flush=True)
        samples.append(run_sample(f, mods, models, lambda: swap_bg.Options()))

    import onnxruntime
    uniq = len({s["sha256_in"] for s in samples})
    neg = sum(1 for s in samples if not s["blur"]["passes"])
    out = {
        "meta": {
            "purpose": "证件照算法层回归基线（M-1 第 1 步）。迁移后逐位对齐，不等即回归。",
            "source_repo": str(root),
            "source_commit": _git(root, "rev-parse", "HEAD"),
            "source_tag": _git(root, "describe", "--tags", "--abbrev=0"),
            "recorded_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "models": models,
            "weights": {k: (str(matting.weight_path(k)) if matting.weight_ready(k) else None)
                        for k in models},
            "weight_sha256": {k: (sha256_file(matting.weight_path(k))
                                  if matting.weight_ready(k) else None) for k in models},
            "env": {"python": sys.version.split()[0],
                    "numpy": np.__version__,
                    "pillow": Image.__version__,
                    "onnxruntime": onnxruntime.__version__,
                    "providers": "CPUExecutionProvider（代码里写死，见 matting._ort）",
                    "machine": _uname()},
            "coverage": {"inputs": len(samples), "unique_inputs": uniq,
                         "blur_negative_cases": neg},
            "note": "alpha 量化到 uint8 后再哈希；输出统一 PNG 编码后哈希。"
                    "同机同权重应当逐位相同；跨平台/跨版本只比数值指标，别比哈希。",
            "weakness": (
                f"这份基线只够证明「迁移前后逐位一致」，证明不了算法本身好坏："
                f"{len(samples)} 个文件去重后只有 {uniq} 个不同输入"
                f"（张三/李四/王五是同一张图的三个副本），"
                f"且模糊预检负样本 {neg} 张（全是正样本，抓不出真糊的照片）。"
                "判定算法强弱要用 PROJECT-BRIEF §8 要求的 50 张真实样本，别拿这份基线当验收。"),
        },
        "samples": samples,
    }
    dst = Path(args.out)
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(json.dumps(out, ensure_ascii=False, indent=2), "utf-8")
    print(f"\n基线写入 {dst}（{len(files)} 张 × {len(models)} 模型）")


def _git(cwd, *a):
    import subprocess
    try:
        return subprocess.run(["git", *a], cwd=cwd, capture_output=True,
                              text=True).stdout.strip() or None
    except OSError:
        return None


def _uname():
    import platform
    return f"{platform.system()} {platform.release()} {platform.machine()}"


if __name__ == "__main__":
    main()
