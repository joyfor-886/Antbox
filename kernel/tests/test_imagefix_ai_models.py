"""Phase 2 可选 AI 模型（HandWritingEraser-ONNX / DocShadow-ONNX）契约与推理测试。"""

from __future__ import annotations

import types
from pathlib import Path

import numpy as np
import pytest

from kernel.api.errors import KernelError
from kernel.api.staging import Staging
from kernel.capabilities import context, imagefix as cap_imagefix
from kernel.engine.imagefix import color, erase_model, shadow_model
from kernel.shared import inference


class _FakeInp:
    def __init__(self, name: str, shape: list[int]):
        self.name = name
        self.shape = shape


class _FakeEraseSess:
    """模拟 3 分类 (1, 3, 512, 512) 语义分割 ONNX 会话。"""

    def get_inputs(self):
        return [_FakeInp("input", [1, 3, 512, 512])]

    def run(self, _out, feed: dict):
        x = next(iter(feed.values()))
        _, _, h, w = x.shape
        logits = np.zeros((1, 3, h, w), dtype=np.float32)
        logits[0, 0] = 3.0
        # 用像素颜色区分：蓝色/偏冷手写笔画 (ch=2) 与纯黑印刷横线 (ch=1)
        arr = (x[0].transpose(1, 2, 0) * 255.0).astype(np.uint8)
        dark = arr.mean(axis=2) < 180
        hw = dark & (arr[..., 2].astype(np.int16) - arr[..., 0].astype(np.int16) > 30)
        pr = dark & (~hw)
        logits[0, 2, hw] = 8.0
        logits[0, 0, hw] = -2.0
        logits[0, 1, pr] = 8.0
        logits[0, 0, pr] = -2.0
        return [logits]


class _FakeShadowSess:
    """模拟 DocShadow 1:1 去阴影 ONNX 会话：把暗阴影纸面恢复到 240。"""

    def get_inputs(self):
        return [_FakeInp("input", [1, 3, 256, 256])]

    def run(self, _out, feed: dict):
        x = next(iter(feed.values()))
        _, _, h, w = x.shape
        out = np.full((1, 3, h, w), 240.0 / 255.0, dtype=np.float32)
        return [out]


def test_ai_models_report_weight_missing_honestly(tmp_path: Path, monkeypatch):
    monkeypatch.delenv(erase_model.ENV_MODEL, raising=False)
    monkeypatch.delenv(shadow_model.ENV_MODEL, raising=False)
    monkeypatch.setattr(erase_model.paths, "weight_path", lambda *_a, **_kw: None)
    monkeypatch.setattr(shadow_model.paths, "weight_path", lambda *_a, **_kw: None)
    monkeypatch.setattr(Path, "home", staticmethod(lambda: tmp_path))

    ea = erase_model.availability()
    sa = shadow_model.availability()
    assert ea["available"] is False and ea["reason"] == "WEIGHT_MISSING"
    assert sa["available"] is False and sa["reason"] == "WEIGHT_MISSING"


def test_erase_model_tiled_inference_and_printed_protection(tmp_path: Path, monkeypatch):
    fake_w = tmp_path / "handwriting_eraser.onnx"
    fake_w.write_bytes(b"fake-onnx")
    monkeypatch.setenv(erase_model.ENV_MODEL, str(fake_w))
    monkeypatch.setattr(
        inference,
        "detect_providers",
        lambda *_a, **_kw: types.SimpleNamespace(ort_available=True, note=None),
    )
    monkeypatch.setattr(
        inference,
        "open_model",
        lambda *_a, **_kw: types.SimpleNamespace(ok=True, session=_FakeEraseSess(), reason=None),
    )

    # 620x660 超出单 tile (512x512)，触发重叠滑窗加权融合
    img = np.full((620, 660, 3), 248, dtype=np.uint8)
    # 上方手写笔画（蓝笔 RGB）
    img[120:140, 180:320] = (20, 40, 210)
    # 下方印刷横线（纯黑）
    img[308:312, 80:580] = (20, 20, 20)

    res = erase_model.erase_handwriting_ai(img, avoid_printed_lines=True)
    assert res["applied"] is True
    assert res["hw_px"] > 100
    # 手写区域已被纸底重建擦净
    assert float(res["rgb"][125:135, 200:300].mean()) > 220.0
    # 印刷横线保持黑色完整
    assert float(res["rgb"][309:311, 200:400].mean()) < 60.0


def test_shadow_model_gain_field_and_color_enhance(tmp_path: Path, monkeypatch):
    fake_w = tmp_path / "docshadow.onnx"
    fake_w.write_bytes(b"fake-onnx")
    monkeypatch.setenv(shadow_model.ENV_MODEL, str(fake_w))
    monkeypatch.setattr(
        inference,
        "detect_providers",
        lambda *_a, **_kw: types.SimpleNamespace(ort_available=True, note=None),
    )
    monkeypatch.setattr(
        inference,
        "open_model",
        lambda *_a, **_kw: types.SimpleNamespace(ok=True, session=_FakeShadowSess(), reason=None),
    )

    # 构造左半边带硬阴影的 600x800 原图 + 右半边黑色文字
    img = np.full((600, 800, 3), 240, dtype=np.uint8)
    img[:, :400] = 100
    img[250:260, 100:250] = 20

    ds = shadow_model.deshadow_gain_field(img)
    assert ds["applied"] is True
    assert ds["image"].shape == img.shape
    # 原图左侧硬阴影被提亮接近纸面 240
    assert float(ds["image"][100:200, 100:300].mean()) > 200.0
    # 原图右侧保持亮白且黑色文字依然清晰对比
    assert float(ds["image"][252:258, 120:220].mean()) < 80.0

    enh = color.enhance(img, mode="shadow", deshadow_ai="force")
    assert enh["metrics"]["background_method"] == "docshadow_onnx"
    assert enh["metrics"]["deshadow_ai"]["applied"] is True


def test_capability_auto_ai_and_deshadow_force_missing_weight(tmp_path: Path, monkeypatch):
    monkeypatch.delenv(erase_model.ENV_MODEL, raising=False)
    monkeypatch.delenv(shadow_model.ENV_MODEL, raising=False)
    monkeypatch.setattr(erase_model.paths, "weight_path", lambda *_a, **_kw: None)
    monkeypatch.setattr(shadow_model.paths, "weight_path", lambda *_a, **_kw: None)
    monkeypatch.setattr(Path, "home", staticmethod(lambda: tmp_path))

    # 构造带临时文件的 CapabilityContext
    import cv2

    p = tmp_path / "sample.png"
    cv2.imwrite(str(p), np.full((120, 120, 3), 240, dtype=np.uint8))
    ctx = context.Context(staging=Staging(tmp_path / "stage", ttl=120))
    h = ctx.put_artifact(p, filename="sample.png", mime="image/png", module="imagefix")

    with pytest.raises(KernelError) as exc_erase:
        cap_imagefix.erase_handwriting(ctx, {"image": h, "mode": "auto_ai"})
    assert exc_erase.value.code == "WEIGHT_MISSING"

    with pytest.raises(KernelError) as exc_shadow:
        cap_imagefix.classify_enhance(ctx, {"image": h, "mode": "shadow", "deshadow_ai": "force"})
    assert exc_shadow.value.code == "WEIGHT_MISSING"
