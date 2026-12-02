"""Phase 2 可选 AI 模型（HandWritingEraser-ONNX / DocShadow-ONNX）契约与推理测试。"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from kernel.api.errors import KernelError
from kernel.api.staging import Staging
from kernel.capabilities import context, imagefix as cap_imagefix
from kernel.engine.imagefix import color, erase_model, shadow_model
from kernel.shared import inference, model_registry, paths


def _plan(*, tier: str = "cpu", reasons: tuple[str, ...] = ()) -> inference.ProviderPlan:
    """真的 `ProviderPlan`，不是 SimpleNamespace。

    旧替身写着 `SimpleNamespace(ort_available=True)` —— 这个字段真对象上根本没有，
    于是 `availability()` 里那句「onnxruntime 没装就说 ORT_UNAVAILABLE」的守卫一次也没跑过，
    装好权重的机器直接 AttributeError。替身必须复现被守对象的形状，否则绿是假的。
    """
    chosen = ("CPUExecutionProvider",) if tier != "none" else ()
    return inference.ProviderPlan(
        prefer="cpu", tier=tier, chosen=chosen,
        available=("CPUExecutionProvider",) if chosen else (),
        fell_back=tier == "none", reasons=reasons, downgrades=reasons,
    )


def _session(shape: tuple[int, ...], engine) -> inference.InferenceSession:
    """按底座契约搭的会话：`ready` / `info.inputs` / `run(feeds)` 一个都不能少。"""
    return inference.InferenceSession(
        inference.SessionInfo(
            kind="model", weight="fake.onnx", backend="onnxruntime", ready=True,
            detail="fake-session", plan=_plan(),
            inputs=(("input", shape, "tensor(float)"),),
            outputs=(("out", (), "tensor(float)"),),
        ),
        engine,
    )


def _erase_engine(feed: dict):
    """模拟 3 分类 (1, 3, 512, 512) 语义分割 ONNX 会话。"""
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


def _shadow_engine(feed: dict):
    """模拟 DocShadow 1:1 去阴影 ONNX 会话：把暗阴影纸面恢复到 240。"""
    x = next(iter(feed.values()))
    _, _, h, w = x.shape
    out = np.full((1, 3, h, w), 240.0 / 255.0, dtype=np.float32)
    return [out]


def test_ai_models_report_weight_missing_honestly(tmp_path: Path, monkeypatch):
    monkeypatch.delenv(erase_model.ENV_MODEL, raising=False)
    monkeypatch.delenv(shadow_model.ENV_MODEL, raising=False)
    monkeypatch.setattr(erase_model.paths, "weight_path", lambda *_a, **_kw: None)
    monkeypatch.setattr(shadow_model.paths, "weight_path", lambda *_a, **_kw: None)
    # 安装件目录也归到 tmp：否则机器上真装过 DocShadow 时这条用例会看到一份真权重。
    monkeypatch.setattr(shadow_model.paths, "MODELS_ROOT", tmp_path / "models")
    monkeypatch.setattr(Path, "home", staticmethod(lambda: tmp_path))

    ea = erase_model.availability()
    sa = shadow_model.availability()
    assert ea["available"] is False and ea["reason"] == "WEIGHT_MISSING"
    assert sa["available"] is False and sa["reason"] == "WEIGHT_MISSING"


def test_ai_models_report_ort_unavailable_when_weight_exists(tmp_path: Path, monkeypatch):
    """权重在位、onnxruntime 缺席：要说 ORT_UNAVAILABLE，不能判成「可用」再崩在推理里。

    `availability()` 原先读 `plan.ort_available`（真对象没这字段），这条守卫从未执行过；
    这里把正反两面都钉住：档位为 none 时报错、`detail` 取的是 plan 里的原话而不是兜底文案。
    """
    fake_w = tmp_path / "docshadow.onnx"
    fake_w.write_bytes(b"fake-onnx")
    monkeypatch.delenv(erase_model.ENV_MODEL, raising=False)
    monkeypatch.setenv(shadow_model.ENV_MODEL, str(fake_w))
    monkeypatch.setattr(erase_model.paths, "weight_path", lambda *_a, **_kw: fake_w)
    plan = _plan(tier="none", reasons=("onnxruntime 不可用（ModuleNotFoundError: No module named 'onnxruntime'）",))
    monkeypatch.setattr(inference, "detect_providers", lambda *_a, **_kw: plan)
    monkeypatch.setattr(
        inference, "open_model",
        lambda *_a, **_kw: inference.InferenceSession(inference.SessionInfo(
            kind="model", weight="docshadow.onnx", backend="onnxruntime", ready=False,
            detail="onnxruntime 不可用", plan=plan)),
    )

    sa = shadow_model.availability()
    assert sa["available"] is False and sa["reason"] == "ORT_UNAVAILABLE"
    assert "ModuleNotFoundError" in sa["detail"]
    assert erase_model.availability()["reason"] == "ORT_UNAVAILABLE"

    src = np.full((64, 64, 3), 200, dtype=np.uint8)
    ds = shadow_model.deshadow_gain_field(src)
    assert ds["applied"] is False and ds["reason"] == "ORT_UNAVAILABLE"
    assert (ds["image"] == src).all(), "推理开不起来时必须原样退回原图，不能糊一张灰的出去"

    pr = erase_model.predict_masks(src)
    assert pr["applied"] is False and pr["reason"] == "ORT_UNAVAILABLE"


def test_erase_model_tiled_inference_and_printed_protection(tmp_path: Path, monkeypatch):
    fake_w = tmp_path / "handwriting_eraser.onnx"
    fake_w.write_bytes(b"fake-onnx")
    monkeypatch.setenv(erase_model.ENV_MODEL, str(fake_w))
    monkeypatch.setattr(inference, "detect_providers", lambda *_a, **_kw: _plan())
    monkeypatch.setattr(inference, "open_model",
                        lambda *_a, **_kw: _session((1, 3, 512, 512), _erase_engine))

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
    monkeypatch.setattr(inference, "detect_providers", lambda *_a, **_kw: _plan())
    monkeypatch.setattr(inference, "open_model",
                        lambda *_a, **_kw: _session((1, 3, 256, 256), _shadow_engine))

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


def test_shadow_gain_is_scalar_so_the_model_cannot_repaint_paper(tmp_path: Path, monkeypatch):
    """模型输出是 RGB，但增益场只准取亮度。

    逐通道比值是个诱人的写法：`gain = pred / input` 直接乘回去，颜色就跟着模型的偏色走。
    13 份真实样张实测，逐通道版本把纸面 R−B 最高放大到 +94（经典档同批只有 +5 上下），
    一页暖白纸会被推成品红。这里让模型故意"想把纸画暖"（R 高 B 低），输出必须仍是中性灰。
    """
    def _warm_engine(feed):
        x = next(iter(feed.values()))
        _, _, h, w = x.shape
        out = np.empty((1, 3, h, w), dtype=np.float32)
        out[0, 0] = 0.95   # 模型预测的"干净纸"：偏品红
        out[0, 1] = 0.55
        out[0, 2] = 0.25
        return [out]

    fake_w = tmp_path / "docshadow.onnx"
    fake_w.write_bytes(b"fake-onnx")
    monkeypatch.setenv(shadow_model.ENV_MODEL, str(fake_w))
    monkeypatch.setattr(inference, "detect_providers", lambda *_a, **_kw: _plan())
    monkeypatch.setattr(inference, "open_model",
                        lambda *_a, **_kw: _session((1, 3, 256, 256), _warm_engine))

    img = np.full((160, 200, 3), 120, dtype=np.uint8)   # 中性灰纸
    out = shadow_model.deshadow_gain_field(img)["image"].astype(np.float32)
    assert float(out.mean()) > 130.0, "增益没生效：纸面应当被提亮"
    means = out.reshape(-1, 3).mean(axis=0)
    assert abs(float(means[0]) - float(means[2])) < 1.0, (
        f"增益把模型偏色搬进了成品：R={means[0]:.1f} B={means[2]:.1f}（应三通道同增益）")


def test_capability_auto_ai_and_deshadow_force_missing_weight(tmp_path: Path, monkeypatch):
    monkeypatch.delenv(erase_model.ENV_MODEL, raising=False)
    monkeypatch.delenv(shadow_model.ENV_MODEL, raising=False)
    monkeypatch.setattr(erase_model.paths, "weight_path", lambda *_a, **_kw: None)
    monkeypatch.setattr(shadow_model.paths, "weight_path", lambda *_a, **_kw: None)
    monkeypatch.setattr(shadow_model.paths, "MODELS_ROOT", tmp_path / "models")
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


def test_docshadow_catalog_points_at_downloadable_measured_file():
    """catalog 必须给 DocShadow 一枚**可直接下载**的单文件条目，并绑到实测体积。

    旧条目写的是「上游只发 PyTorch，需自行导出」+ 不绑任何指纹，等于告诉用户这条路不存在。
    实测：fabio-sim 的 release v1.0.0 挂着三枚现成 ONNX（jung/kligler/sd7k，各 120,041,674B，
    api.github.com 与 HEAD content-length 两个来源一致），所以这一档应当：
    `installable:true` + 一个文件 + 绑住 sd7k 那枚的字节数，装错版本直接被拒。
    """
    entry = model_registry._entry(shadow_model.CATALOG_ID)
    assert entry.get("installable") is True
    files = entry.get("files") or []
    assert [f.get("name") for f in files] == ["docshadow.onnx"]
    assert files[0].get("bytes") == 120_041_674, "绑体积 = 拒收截断/换版本的下载"
    # 指纹只能来自本机下载：GitHub 那边 asset `digest` 恒 null，没有可引用的官方值
    assert files[0].get("sha256") == (
        "8c09b9320a0fb3c53806cdf9cb8410b3706c77caed81f4ec1cb0bf2cbd14b049")
    # 直链必须落在"有现成 ONNX 的那一页"，而不是只发 PyTorch 的研究仓库
    assert "releases" in (entry.get("sourceUrl") or ""), entry.get("sourceUrl")


def test_installed_docshadow_lights_up_engine_and_status(tmp_path: Path, monkeypatch):
    """在「设置 → 本地模型」装好后，引擎和装机自检必须同时说「有」——两边口径不能相反。"""
    import json as _json

    real_catalog = Path(__file__).resolve().parents[1] / "models" / "catalog.json"
    models_root = tmp_path / "models"
    models_root.mkdir(parents=True)
    catalog = _json.loads(real_catalog.read_text("utf-8"))
    row = next(m for m in catalog["models"] if m["id"] == shadow_model.CATALOG_ID)
    # 这条测的是"装上之后两边口径一致"，不是指纹校验（后者由 install_catalog 自己的用例覆盖）。
    # 真目录绑了 120MB 的体积，所以这里把条目改成不绑，免得为接线测试造一份 120MB 假权重。
    row["files"] = [{"name": "docshadow.onnx"}]
    (models_root / "catalog.json").write_text(_json.dumps(catalog), "utf-8")

    monkeypatch.delenv(shadow_model.ENV_MODEL, raising=False)
    monkeypatch.setattr(paths, "MODELS_ROOT", models_root)
    monkeypatch.setattr(shadow_model.paths, "weight_path", lambda *_a, **_kw: None)
    monkeypatch.setattr(Path, "home", staticmethod(lambda: tmp_path / "no-home"))
    assert shadow_model.availability()["available"] is False

    installed = model_registry.install_catalog(
        shadow_model.CATALOG_ID, "docshadow.onnx", b"fake-onnx-bytes")
    assert installed["status"] == "ready"

    found = shadow_model.model_path()
    assert found is not None and found.is_file()
    assert shadow_model.availability()["available"] is True

    shadow_model.register_expected_weights()
    rows = {r["weight"]: r for r in paths.weights_status("imagefix")}
    row = rows["docshadow.onnx"]
    assert row["ready"] is True, "装机自检不许在已安装后仍报未就绪"
    assert row["optional"] is True, "缺它不该进 missing（回退经典档，不是故障）"
