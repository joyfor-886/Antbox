"""可选四角模型：能缺席、缺席必须如实报，绝不编角点。

权重不存在时这里跑的其实只有「缺席路径」；解码用伪造的归一化输出测，保证真装上
权重后坐标映射不偏。
"""

import numpy as np
import pytest

from pathlib import Path

from kernel.engine.imagefix import quadmodel as M


def test_availability_reports_the_exact_missing_piece(monkeypatch, tmp_path):
    monkeypatch.setenv(M.ENV_MODEL, str(tmp_path / "nope.onnx"))
    av = M.availability()
    assert av["available"] is False
    assert av["reason"] in (M.REASON_NO_DEPENDENCY, M.REASON_NO_WEIGHT)
    assert av["model"] is None


def test_detect_never_fabricates_a_quad_when_unavailable(monkeypatch, tmp_path):
    monkeypatch.setenv(M.ENV_MODEL, str(tmp_path / "nope.onnx"))
    rgb = np.full((200, 160, 3), 128, np.uint8)
    res = M.detect(rgb)
    assert res["applied"] is False
    assert res["quad"] is None
    assert res["confidence"] == 0.0
    assert res["reason"] in (M.REASON_NO_DEPENDENCY, M.REASON_NO_WEIGHT)


def test_decode_maps_letterboxed_output_back_to_image_pixels():
    W, H, size = 640, 800, 256
    scale = size / float(H)                 # 长边是 H，缩到 256
    nw = int(round(W * scale))
    pad_x = (size - nw) // 2
    quad = np.array([[40, 60], [600, 80], [580, 740], [30, 720]], np.float32)
    norm = np.empty((4, 2), np.float32)
    norm[:, 0] = (quad[:, 0] * scale + pad_x) / size
    norm[:, 1] = (quad[:, 1] * scale) / size
    out = M._decode(np.asarray(norm).reshape(1, 4, 2), scale, float(pad_x), 0.0,
                    size, W, H)
    assert out["applied"] is True
    assert np.allclose(out["quad"], quad, atol=1.5)


def test_decode_rejects_outputs_outside_the_contract():
    W, H, size = 640, 800, 256
    out = M._decode(np.zeros((1, 10), np.float32), 1.0, 0.0, 0.0, size, W, H)
    assert out["applied"] is False
    assert out["reason"] == M.REASON_OUTPUT_UNSUPPORTED
    # 四个点全塌成一点：归一化在范围内，但几何上不成纸
    out2 = M._decode(np.zeros((4, 2), np.float32), 1.0, 0.0, 0.0, size, W, H)
    assert out2["applied"] is False
    assert out2["reason"] == M.REASON_INVALID_QUAD


def test_order_corners_is_tl_tr_br_bl():
    pts = np.array([[10, 10], [30, 10], [30, 30], [10, 30]], np.float32)
    shuffled = pts[[2, 0, 3, 1]]
    q = M.order_corners(shuffled)
    assert np.allclose(q, np.array([[10, 10], [30, 10], [30, 30], [10, 30]], np.float32))


def test_decode_heatmap_maps_cells_back_to_image_pixels():
    """DocQuadNet-256 形态：corner_heatmaps (1,4,S,S) → 原图像素四角。

    每格 = 256 输入里的 `256/S` px，直接用格心就是几十像素的量化误差；这里同时验证
    亚格定位和 letterbox 反算两段都对得上。
    """
    W, H, size, grid = 640, 800, 256, 64
    scale = size / float(H)
    nw = int(round(W * scale))
    pad_x = float((size - nw) // 2)
    quad = np.array([[40, 60], [600, 80], [580, 740], [30, 720]], np.float32)
    cell = size / float(grid)
    p256 = np.column_stack([quad[:, 0] * scale + pad_x, quad[:, 1] * scale])
    centers = p256 / cell - 0.5                     # 原图像素 → 热图格坐标
    hm = np.full((1, 4, grid, grid), -20.0, np.float32)
    for c in range(4):
        y, x = int(round(centers[c, 1])), int(round(centers[c, 0]))
        hm[0, c, y, x] = 5.0
    out = M._decode([hm, np.zeros((1, 1, grid, grid), np.float32)],
                    scale, pad_x, 0.0, size, W, H,
                    ["corner_heatmaps", "mask_logits"])
    assert out["applied"] is True, out
    assert np.allclose(out["quad"], quad, atol=cell / scale / 2.0 + 1.5)


def test_decode_heatmap_rejects_a_flat_heatmap():
    """四个通道全是常数 = 模型没找到角：不许硬凑一个退化四边形出来。"""
    hm = np.zeros((1, 4, 64, 64), np.float32)
    out = M._decode([hm], 1.0, 0.0, 0.0, 256, 640, 800, ["corner_heatmaps"])
    assert out["applied"] is False
    assert out["reason"] == M.REASON_INVALID_QUAD


def test_decode_extracts_mask_quad_from_mask_logits():
    """mask_logits (1,1,64,64) 上采样到 256 后拟合四条直边交点，精度回到原图像素。"""
    import cv2

    W, H, size, grid = 640, 800, 256, 64
    scale = size / float(H)
    nw = int(round(W * scale))
    pad_x = float((size - nw) // 2)
    quad = np.array([[60, 80], [580, 100], [560, 720], [50, 700]], np.float32)
    p64 = np.column_stack([
        (quad[:, 0] * scale + pad_x) / (size / float(grid)),
        (quad[:, 1] * scale) / (size / float(grid)),
    ])
    mask = np.full((grid, grid), -6.0, np.float32)
    cv2.fillConvexPoly(mask, np.round(p64).astype(np.int32), 6.0)
    hm = np.full((1, 4, grid, grid), -20.0, np.float32)
    hm[0, 0, 5, 5] = 5.0
    out = M._decode([hm, mask[None, None]], scale, pad_x, 0.0, size, W, H,
                    ["corner_heatmaps", "mask_logits"])
    assert out["mask_quad"] is not None
    assert np.allclose(out["mask_quad"], quad, atol=25.0)


REAL = Path(__file__).resolve().parents[2] / "samples" / "real"
# 2026-11-06：own_img14 属来源不可溯源的样张，已移出仓库到 gitignored 的
# `_samples/untraceable/`。本机还能找到就照跑；完全不在才跳过（不因为移库就假装没这张）。
LOCAL_UNTRACEABLE = Path(__file__).resolve().parents[2] / "_samples" / "untraceable"
_needs_model = pytest.mark.skipif(
    not M.availability()["available"],
    reason="未安装四角模型权重（~/.anttoolbox/models/docquadnet256.onnx|.ort）")


@_needs_model
def test_real_skewed_page_beats_the_frame_pinned_classical_quad():
    """真实样张回归：斜放的笔记本，四角必须落在纸页上（不是旁边那第二张纸）。"""
    import cv2
    path = REAL / "own_img14.jpg"
    if not path.is_file():
        path = LOCAL_UNTRACEABLE / "own_img14.jpg"
    if not path.is_file():
        pytest.skip("样张 own_img14 既不在仓库也不在本机 _samples/untraceable/（该张来源不可溯源，已移出版本库）")
    img = cv2.cvtColor(cv2.imread(str(path)), cv2.COLOR_BGR2RGB)
    res = M.detect(img)
    assert res["applied"] is True, res
    expected = np.array([[225, 105], [534, 260], [394, 696], [42, 555]], np.float32)
    assert np.allclose(np.asarray(res["quad"], np.float32), expected, atol=30.0)
