"""拿当前代码重跑一遍，和落盘的基线逐位对照 —— M-1「只搬不改」的判据。

    # 迁移前，对着 idphoto 原仓库建立认知
    python tools/check_algo_baseline.py --impl idphoto=../idphoto

    # 迁移后，对着内核里的算法层复跑（样张目录必须显式给，内核不继承 idphoto 的目录约定）
    ANTTOOLBOX_WEIGHT_DIRS=../idphoto/models \
      python tools/check_algo_baseline.py --impl kernel=. --src ../idphoto/demo_in

只比「算法输出」：alpha 哈希、成品哈希、人脸度量数值、模糊判定与三闸门取值。
时间戳、耗时、机器名、权重路径这些环境字段一律不参与比较，否则换个机器就满屏假回归。
加载哪种实现由 record_algo_baseline.py 的 --impl 负责，这里只读数 —— 判据和被测物之间
不该再有第二份 import 魔法，那份魔法上次就是它把 kernel 模式弄跑不通的。
"""

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

RECORD = Path(__file__).resolve().parent / "record_algo_baseline.py"

# 只有这些字段是算法的判决性输出；其余是环境与观测
ALPHA_KEYS = ("sha256_alpha", "coverage", "alpha_mean", "alpha_shape")
SWAP_KEYS = ("sha256_out", "out_size", "old_bg", "person_h", "bbox")
FACE_KEYS = ("n", "box", "score", "lm", "roll", "top_ratio", "width_ratio", "eye_y_ratio")
BLUR_KEYS = ("passes", "region", "values", "issues")


def record(impl, out_path, src, models):
    cmd = [sys.executable, str(RECORD), "--impl", impl, "--out", str(out_path),
           "--models", models]
    if src:
        cmd += ["--src", str(src)]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode:
        sys.stderr.write(r.stdout + r.stderr)
        raise SystemExit(f"记录器退出码 {r.returncode}，没跑出可对照的数据")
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
        for tag, fields in (("matting", ALPHA_KEYS), ("swap_bg", SWAP_KEYS)):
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
        for tag in BLUR_KEYS:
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

    baseline = json.loads(Path(args.baseline).read_text("utf-8"))
    with tempfile.TemporaryDirectory() as td:
        current = record(args.impl, Path(td) / "cur.json", args.src, args.models)

    diffs = compare(baseline, current)
    n = len(baseline["samples"])
    if diffs:
        print(f"[回归] {len(diffs)} 处不一致（基线 {Path(args.baseline).name}，{n} 张）：")
        for name, field, want, got in diffs:
            print(f"  {name}  {field}\n    基线={want}\n    当前={got}")
        raise SystemExit(1)
    print(f"[零回归] {n} 张样张 × 模型 {args.models} 的算法输出与基线逐位一致。")
    print(f"  被测形态：{args.impl}  样张：{args.src or '<impl 默认>'}")


if __name__ == "__main__":
    main()
