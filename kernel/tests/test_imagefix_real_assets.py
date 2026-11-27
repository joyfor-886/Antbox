"""真实试卷样张的资产完整性 + 手动四角校正回归。

不是跑模型：模型权重在 CI 上不一定在位。这里锁两件事：
1. 两张 CC BY-SA 真实样张确实在仓库里，尺寸与 SHA256 不被悄悄替换；
2. 盲文试卷那张用已知白纸四角走一遍 `rectify`，仍然输出 A4 竖版且安全边距成立。

自动找边在这些真实场景会判疑（页面出框 / 双页与玻璃反光），
所以回归只锁“人工确认后能出正确纸张”，不把模型的错选当成期望值。
"""

import hashlib
import json
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

cv2 = pytest.importorskip("cv2")

from kernel.engine.imagefix import geometry as G  # noqa: E402

ASSETS = Path(__file__).with_name("assets") / "imagefix" / "real"
MANIFEST = json.loads((ASSETS / "manifest.json").read_text(encoding="utf-8"))


def sample(case: str) -> dict:
    return next(row for row in MANIFEST["samples"] if row["case"] == case)


def read_rgb(row: dict) -> np.ndarray:
    with Image.open(ASSETS / row["file"]) as im:
        return np.asarray(im.convert("RGB"))


def test_real_samples_are_tracked_and_unchanged():
    attribution = (ASSETS / "ATTRIBUTION.md").read_text(encoding="utf-8")
    for row in MANIFEST["samples"]:
        path = ASSETS / row["file"]
        assert path.is_file(), f"missing regression asset {path}"
        assert hashlib.sha256(path.read_bytes()).hexdigest() == row["sha256"]
        with Image.open(path) as im:
            assert im.format == "JPEG"
            assert im.size == (row["width"], row["height"])
        assert row["license"] == "CC BY-SA 4.0"
        assert row["author"] in attribution
        assert row["source"] in attribution


def test_braille_white_page_manual_quad_rectifies_to_a4():
    row = sample("two_page_display_glass_glare")
    rgb = read_rgb(row)
    quad = np.asarray(row["manual_quad_px"], np.float32)

    check = G.check_quad(rgb, quad)
    assert check["quad"] is not None

    out = G.rectify(rgb, quad, paper="a4")
    height, width = out["image"].shape[:2]
    assert height > width, "A4 白纸页应输出竖版"
    assert width >= 2000 and height >= 3000, "应至少保持 300dpi A4 量级"
    assert out["margin_ok"] is True


def test_desk_sample_is_an_out_of_frame_negative():
    row = sample("page_partly_out_of_frame")
    with Image.open(ASSETS / row["file"]) as im:
        width, height = im.size
    assert (width, height) == (row["width"], row["height"])
    assert "人工确认" in row["expected"]
