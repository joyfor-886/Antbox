"""空白页阈值校准：用本地标注样张复核 blank / suspect / content 三态判据。

用法（样张只在本机，绝不拷进仓库）：

    .venv/bin/python tools/calibrate_blank.py --blank ~/samples/blank --content ~/samples/content
    .venv/bin/python tools/calibrate_blank.py --demo --json

输出：一组「误跳内容页 = 0」前提下的推荐阈值，以及召回率/疑似率。推荐值需要人工
贴回 kernel/engine/imagefix/blank.py 的 DEFAULT_LIMITS 后再跑一遍 true 样张确认。
"""

from __future__ import annotations

import argparse
import itertools
import json
import sys
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from kernel.engine.imagefix import blank  # noqa: E402

IMAGE_EXT = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff")


def _metrics_of_path(path: Path) -> dict | None:
    img = cv2.imread(str(path), cv2.IMREAD_COLOR)
    if img is None:
        return None
    return blank.measure(cv2.cvtColor(img, cv2.COLOR_BGR2RGB))


def _load_dir(folder: Path) -> list[dict]:
    out: list[dict] = []
    for path in sorted(folder.iterdir()):
        if path.suffix.lower() not in IMAGE_EXT:
            continue
        metrics = _metrics_of_path(path)
        if metrics is not None:
            out.append(metrics)
    return out


def _synthetic_samples() -> tuple[list[dict], list[dict]]:
    rng = np.random.default_rng(11)

    def paper(h=1400, w=1000):
        base = np.full((h, w, 3), 245, np.uint8)
        noise = rng.normal(0, 3, (h, w, 1)).astype(np.int16)
        return np.clip(base.astype(np.int16) + noise, 0, 255).astype(np.uint8)

    blanks = []
    for idx in range(4):
        img = paper()
        if idx == 1:
            img[:80, :] = 12
            img[-80:, :] = 12
        if idx == 2:
            img[:, :30] = 15
        if idx == 3:
            cv2.circle(img, (500, 700), 2, (210, 210, 210), -1)
        blanks.append(blank.measure(img))

    contents = []
    for idx in range(4):
        img = paper()
        if idx == 0:
            cv2.rectangle(img, (120, 200), (880, 280), (25, 25, 25), -1)
        elif idx == 1:
            for y in range(300, 1200, 46):
                cv2.line(img, (140, y), (760, y), (60, 60, 60), 3)
        elif idx == 2:
            cv2.line(img, (160, 700), (840, 700), (40, 40, 40), 5)
        else:
            cv2.putText(img, "ANTBOX", (150, 700), cv2.FONT_HERSHEY_SIMPLEX, 3, (20, 20, 20), 8, cv2.LINE_AA)
        contents.append(blank.measure(img))
    return blanks, contents


def _candidates(blanks: list[dict], contents: list[dict]) -> list[dict]:
    coverages = sorted(m["coverage"] for m in blanks)
    edges = sorted(m["edge_density"] for m in blanks)
    largest = sorted(m["largest_component"] for m in blanks)
    content_coverage = sorted(m["coverage"] for m in contents)
    grid = []
    for cov_low, edge_low, largest_low, comps_low in itertools.product(
        [0.0008, 0.0015, 0.0025, 0.0040],
        [0.0010, 0.0020, 0.0040],
        [30, 60, 120],
        [1, 2, 4],
    ):
        grid.append({
            "coverage_low": cov_low,
            "coverage_high": max(0.006, cov_low * 5),
            "edge_low": edge_low,
            "edge_high": max(0.008, edge_low * 5),
            "components_low": comps_low,
            "components_high": max(6, comps_low * 4),
            "largest_low": largest_low,
            "largest_high": max(300, largest_low * 5),
        })
    # 把当前默认值也作为一个候选，方便对比。
    grid.append(dict(blank.DEFAULT_LIMITS))
    return grid


def sweep(blanks: list[dict], contents: list[dict]) -> list[dict]:
    rows = []
    for limits in _candidates(blanks, contents):
        blank_recall = 0
        false_skip = 0
        suspect_content = 0
        for metrics in blanks:
            category = blank.classify(metrics, limits)["category"]
            if category == "blank":
                blank_recall += 1
        for metrics in contents:
            category = blank.classify(metrics, limits)["category"]
            if category == "blank":
                false_skip += 1
            elif category == "suspect":
                suspect_content += 1
        rows.append({
            "limits": limits,
            "blank_recall": blank_recall / max(1, len(blanks)),
            "false_skip": false_skip,
            "suspect_content": suspect_content / max(1, len(contents)),
            "score": (
                (blank_recall / max(1, len(blanks)))
                - false_skip
                - 0.25 * (suspect_content / max(1, len(contents)))
            ),
        })
    rows.sort(key=lambda r: (r["false_skip"] == 0, r["score"]), reverse=True)
    return rows


def main() -> int:
    parser = argparse.ArgumentParser(description="空白页三态阈值校准")
    parser.add_argument("--blank", type=Path, help="仅含空白页样张的目录")
    parser.add_argument("--content", type=Path, help="仅含内容页样张的目录（含淡铅笔/透印）")
    parser.add_argument("--demo", action="store_true", help="用合成样张跑一遍，不读取本地目录")
    parser.add_argument("--json", action="store_true", help="输出 JSON")
    parser.add_argument("--top", type=int, default=5, help="列出前 N 组候选")
    args = parser.parse_args()

    if args.demo:
        blanks, contents = _synthetic_samples()
    else:
        if not args.blank or not args.content:
            parser.error("需要同时提供 --blank 与 --content（或使用 --demo）")
        blanks = _load_dir(args.blank)
        contents = _load_dir(args.content)
    if not blanks or not contents:
        print("样张不足：空白/内容至少各有 1 张可读图片", file=sys.stderr)
        return 2

    rows = sweep(blanks, contents)[: max(1, args.top)]
    payload = {
        "samples": {"blank": len(blanks), "content": len(contents)},
        "recommended": rows[0],
        "top": rows,
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    print(f"样张：空白 {len(blanks)}，内容 {len(contents)}")
    print("推荐阈值（误跳内容页 = 0 优先）：")
    print(json.dumps(rows[0], ensure_ascii=False, indent=2))
    print("\n候选：")
    for idx, row in enumerate(rows, 1):
        print(f"{idx}. recall={row['blank_recall']:.2f} false_skip={row['false_skip']} "
              f"suspect_content={row['suspect_content']:.2f} score={row['score']:.2f} "
              f"limits={json.dumps(row['limits'], ensure_ascii=False)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
