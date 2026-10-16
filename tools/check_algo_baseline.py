"""拿当前代码重跑一遍，和落盘的基线逐位对照 —— M-1「只搬不改」的判据。

用法：
    # 迁移前，对着 idphoto 原仓库建立认知
    python tools/check_algo_baseline.py --impl idphoto=../idphoto

    # 迁移后，对着内核里的算法层复跑
    python tools/check_algo_baseline.py --impl kernel=kernel.engine.idphoto

只比「算法输出」：alpha 哈希、成品哈希、人脸度量数值、模糊判定与三闸门取值。
时间戳、耗时、机器名、权重路径这些环境字段一律不参与比较，否则换个机器就满屏假回归。
"""

import argparse
import importlib
import json
import subprocess
import sys
import tempfile
import types
from pathlib import Path

RECORD = Path(__file__).resolve().parent / "record_algo_baseline.py"

# 只有这些字段是算法的判决性输出；其余是环境与观测
COMPARE_KEYS = ("sha256_alpha", "coverage", "alpha_mean", "alpha_shape")
FACE_KEYS = ("n", "box", "score", "lm", "roll", "top_ratio", "width_ratio", "eye_y_ratio")
SWAP_KEYS = ("sha256_out", "out_size", "old_bg", "person_h", "bbox")


def build_shim(impl):
    """把算法层组装成记录器期望的模块形状，两种来源走同一条接口。

    impl=idphoto:<目录>  —— 迁移前的原仓库（sys.path 注入，模块名平铺）
    impl=kernel          —— 迁移后的内核包（kernel.engine.idphoto 下的子模块，
                            再把它们挂回顶层短名，因为搬过来的代码内部仍用短名互相 import）
    """
    kind, _, arg = impl.partition("=")
    src_required = False
    if kind == "idphoto":
        root = Path(arg).resolve()
        sys.path.insert(0, str(root))
        import matting, face, blur_check, swap_bg, paths  # noqa: F401,E402
    elif kind == "kernel":
        importlib.import_module("kernel.engine.idphoto")
        matting = importlib.import_module("kernel.engine.idphoto.matting")
        face = importlib.import_module("kernel.engine.idphoto.face")
        blur_check = importlib.import_module("kernel.engine.idphoto.blur_check")
        swap_bg = importlib.import_module("kernel.engine.idphoto.swap_bg")
        # 迁移后的模块若仍按顶层短名互相 import（保持「只搬不改」），这里补上别名
        for short, mod in (("matting", matting), ("face", face),
                           ("blur_check", blur_check), ("swap_bg", swap_bg),
                           ("paths", importlib.import_module("kernel.shared.paths"))):
            sys.modules.setdefault(short, mod)
        # 内核里没有 idphoto 那套目录约定，样张必须显式给；仓库根只用来喂 sys.path
        root = Path(arg) if arg else Path.cwd()
        src_required = True
    else:
        raise SystemExit(f"--impl 要用 kernel 或 idphoto=<目录>，收到 {impl!r}")
    return types.SimpleNamespace(matting=matting, face=face, blur_check=blur_check,
                                 swap_bg=swap_bg, root=root, src_required=src_required)


def record(args, impl_root, out_path, src):
    cmd = [sys.executable, str(RECORD), "--idphoto", str(impl_root), "--out", str(out_path)]
    if src:
        cmd += ["--src", str(src), "--models", args.models]
    else:
        cmd += ["--models", args.models]
    subprocess.run(cmd, check=True, capture_output=True, text=True)
    return json.loads(out_path.read_text("utf-8"))


def compare(a, b):
    """返回 [(样张名, 字段, 基线值, 当前值)]。"""
    diffs = []
    fa = {s["file"]: s for s in a["samples"]}
    fb = {s["file"]: s for s in b["samples"]}
    for name in sorted(set(fa) | set(fb)):
        if name not in fa or name not in fb:
            diffs.append((name, "存在性", name in fa, name in fb))
            continue
        sa, sb = fa[name], fb[name]
        for key in ("sha256_in", "size"):
            if sa.get(key) != sb.get(key):
                diffs.append((name, key, sa.get(key), sb.get(key)))
        for tag, fields in (("matting", COMPARE_KEYS), ("swap_bg", SWAP_KEYS)):
            for model in sa.get(tag, {}):
                va, vb = sa[tag][model], sb.get(tag, {}).get(model, {})
                for f in fields:
                    if va.get(f) != vb.get(f):
                        diffs.append((name, f"{tag}.{model}.{f}", va.get(f), vb.get(f)))
        if (sa.get("face") is None) != (sb.get("face") is None):
            diffs.append((name, "face.检出与否", sa.get("face") is not None,
                          sb.get("face") is not None))
        elif sa.get("face"):
            for f in FACE_KEYS:
                if sa["face"].get(f) != sb["face"].get(f):
                    diffs.append((name, f"face.{f}", sa["face"].get(f), sb["face"].get(f)))
        for tag in ("passes", "region", "values", "issues"):
            if sa["blur"].get(tag) != sb["blur"].get(tag):
                diffs.append((name, f"blur.{tag}", sa["blur"].get(tag), sb["blur"].get(tag)))
    return diffs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--baseline", default="kernel/tests/baselines/idphoto-v9-algo-freeze.json")
    ap.add_argument("--impl", default="idphoto=../idphoto")
    ap.add_argument("--src", default=None)
    ap.add_argument("--models", default="modnet")
    args = ap.parse_args()

    shim = build_shim(args.impl)
    if shim.src_required and not args.src:
        raise SystemExit("--impl kernel 没有 idphoto 的目录约定，必须同时给 --src 指定样张目录")
    base_path = Path(args.baseline)
    baseline = json.loads(base_path.read_text("utf-8"))

    with tempfile.TemporaryDirectory() as td:
        current = record(args, shim.root, Path(td) / "cur.json", args.src)

    diffs = compare(baseline, current)
    n = len(baseline["samples"])
    if diffs:
        print(f"[回归] {len(diffs)} 处不一致（基线 {base_path.name}，{n} 张）：")
        for name, field, want, got in diffs:
            print(f"  {name}  {field}\n    基线={want}\n    当前={got}")
        raise SystemExit(1)
    print(f"[零回归] {n} 张样张 × 模型 {args.models} 的算法输出与基线逐位一致。")
    print(f"  基线来源：{baseline['meta']['source_repo']} @ {baseline['meta']['source_commit']}")


if __name__ == "__main__":
    main()
