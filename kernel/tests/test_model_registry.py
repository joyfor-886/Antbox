import hashlib
import json

import pytest

from kernel.api.errors import KernelError
from kernel.shared import model_registry, paths


def _catalog(tmp_path, data=b"abc"):
    digest = hashlib.sha256(data).hexdigest()
    catalog = {
        "version": 1,
        "models": [{
            "id": "demo",
            "name": "Demo ONNX",
            "task": "upscale",
            "runtime": "onnx",
            "scale": 2,
            "license": "BSD-3-Clause",
            "commercialUse": "allowed",
            "files": [{"name": "demo.onnx", "bytes": len(data), "sha256": digest}],
            "installable": True,
            "recommended": True,
        }],
    }
    (tmp_path / "catalog.json").write_text(json.dumps(catalog), "utf-8")
    return catalog


def test_install_verify_remove(tmp_path, monkeypatch):
    monkeypatch.setattr(paths, "MODELS_ROOT", tmp_path)
    _catalog(tmp_path)

    installed = model_registry.install_catalog("demo", "demo.onnx", b"abc")
    assert installed["id"] == "demo"
    assert installed["status"] == "ready"
    assert (tmp_path / "user" / "demo" / "demo.onnx").read_bytes() == b"abc"

    report = model_registry.report()
    assert report["models"][0]["installed"] is True
    assert any(m["id"] == "demo" and m["recommended"] for m in report["installedAll"])

    with pytest.raises(KernelError) as exc:
        model_registry.install_catalog("demo", "demo.onnx", b"abd")
    assert exc.value.code == "BAD_REQUEST"
    # 失败安装不能覆盖上一份可用文件
    assert (tmp_path / "user" / "demo" / "demo.onnx").read_bytes() == b"abc"

    removed = model_registry.remove("demo")
    assert removed["removed"] == "demo"
    assert model_registry.report()["installedAll"] == []


def test_custom_and_traversal(tmp_path, monkeypatch):
    monkeypatch.setattr(paths, "MODELS_ROOT", tmp_path)
    _catalog(tmp_path)

    custom = model_registry.install_custom("门店模型", "whatever.onnx", b"xyz", scale=4)
    assert custom["id"].startswith("custom-")
    assert custom["custom"] is True
    assert custom["status"] == "ready"
    resolved = model_registry.resolve(custom["id"])
    assert resolved["filePaths"][0].endswith("model.onnx")

    with pytest.raises(KernelError):
        model_registry.remove("../demo")
    with pytest.raises(KernelError):
        model_registry.install_catalog("demo", "../demo.onnx", b"abc")

    assert model_registry.remove(custom["id"])["removed"] == custom["id"]
