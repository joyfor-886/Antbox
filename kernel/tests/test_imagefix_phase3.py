"""Phase 3 专项能力测试：书籍双页拆页、屏幕去摩尔纹、边缘去手指。"""

from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np

from kernel.api.staging import Staging
from kernel.capabilities import context, imagefix as cap_imagefix
from kernel.engine.imagefix import color, erase, geometry


def test_split_book_spread_detects_gutter_and_splits_landscape_pages(tmp_path: Path):
    # 构造 520x800 横向双页书籍图，中央 x=400 有明显装订暗谷底
    img = np.full((520, 800, 3), 240, dtype=np.uint8)
    for x in range(375, 425):
        dist = abs(x - 400) / 25.0
        val = int(130 + 110 * dist)
        img[:, x] = val
    # 左右页各自加几行文字条
    for y in range(100, 420, 40):
        img[y : y + 8, 60:330] = 35
        img[y : y + 8, 470:740] = 35

    gutter = geometry.detect_book_gutter(img)
    assert gutter["is_spread"] is True
    assert 385 <= gutter["split_x"] <= 415
    assert gutter["valley_depth"] > 30.0

    sp = geometry.split_book_spread(img, dewarp_method="text")
    assert sp["applied"] is True
    assert len(sp["pages"]) == 2
    assert sp["pages"][0].shape[1] >= 380
    assert sp["pages"][1].shape[1] >= 380

    # 竖向单页不误判为双页书籍
    portrait = np.full((800, 520, 3), 240, dtype=np.uint8)
    assert geometry.detect_book_gutter(portrait)["is_spread"] is False

    # 能力层端到端验证
    p = tmp_path / "spread.png"
    cv2.imwrite(str(p), cv2.cvtColor(img, cv2.COLOR_RGB2BGR))
    ctx = context.Context(staging=Staging(tmp_path / "st", ttl=120))
    h = ctx.put_artifact(p, filename="spread.png", mime="image/png", module="imagefix")
    cap_res = cap_imagefix.split_spread(ctx, {"image": h, "dewarp_method": "text"})
    assert cap_res["applied"] is True
    assert len(cap_res["pages"]) == 2
    assert cap_res["pages"][0]["side"] == "left"
    assert cap_res["pages"][1]["side"] == "right"


def test_demoire_suppresses_chroma_fringes_and_preserves_text():
    # 白纸底 + 黑字 + 高频红蓝彩纹摩尔纹
    H, W = 240, 320
    img = np.full((H, W, 3), 235, dtype=np.float32)
    xs = np.arange(W, dtype=np.float32)[None, :]
    fringe = 28.0 * np.sin(2.0 * np.pi * xs / 6.0)
    img[..., 0] = np.clip(img[..., 0] + fringe, 0, 255)
    img[..., 2] = np.clip(img[..., 2] - fringe, 0, 255)
    src = img.astype(np.uint8)
    src[100:112, 60:260] = (20, 20, 20)

    res = color.demoire(src)
    assert res["applied"] is True
    out = res["image"]
    # 彩纹振荡（R-B 色差标准差）明显下降
    chroma_before = float((src[:80, :, 0].astype(np.float32) - src[:80, :, 2].astype(np.float32)).std())
    chroma_after = float((out[:80, :, 0].astype(np.float32) - out[:80, :, 2].astype(np.float32)).std())
    assert chroma_after < chroma_before * 0.55
    # 黑色文字保持高对比
    assert float(out[103:109, 80:240].mean()) < 55.0


def test_remove_fingers_targets_border_skin_only(tmp_path: Path):
    img = np.full((360, 480, 3), 245, dtype=np.uint8)
    # 贴近右边缘的一根肤色手指（RGB 接近真实肤色）
    img[150:210, 410:480] = (218, 168, 138)
    # 页内中心的一块同等肤色插图（不接触边缘，不应被误擦）
    img[140:200, 180:250] = (218, 168, 138)

    res = erase.remove_fingers(img)
    assert res["applied"] is True
    assert res["finger_px"] > 500
    out = res["rgb"]
    # 边缘手指已被纸底重建擦净
    assert float(out[165:195, 425:470].mean()) > 225.0
    # 页内非边缘肤色区域原样保留
    assert abs(float(out[160:180, 200:230, 0].mean()) - 218.0) < 3.0

    # 能力层 mode="fingers" 验证
    p = tmp_path / "finger.png"
    cv2.imwrite(str(p), cv2.cvtColor(img, cv2.COLOR_RGB2BGR))
    ctx = context.Context(staging=Staging(tmp_path / "st", ttl=120))
    h = ctx.put_artifact(p, filename="finger.png", mime="image/png", module="imagefix")
    cap_res = cap_imagefix.erase_handwriting(ctx, {"image": h, "mode": "fingers"})
    assert cap_res["applied"] is True
    assert cap_res["finger_px"] > 500
