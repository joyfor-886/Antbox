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


def _grid_onnx():
    onnx = pytest.importorskip("onnx")
    import numpy as np
    from onnx import TensorProto, helper, numpy_helper

    grid = np.zeros((1, 2, 4, 4), np.float32)
    grid[0, 0] = np.linspace(-1, 1, 4, dtype=np.float32)[None, :]
    grid[0, 1] = np.linspace(-1, 1, 4, dtype=np.float32)[:, None]
    node = helper.make_node("Constant", [], ["grid"], value=numpy_helper.from_array(grid))
    graph = helper.make_graph(
        [node], "grid-test",
        [helper.make_tensor_value_info("image", TensorProto.FLOAT, [1, 3, 8, 8])],
        [helper.make_tensor_value_info("grid", TensorProto.FLOAT, [1, 2, 4, 4])],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
    model.ir_version = 10
    onnx.checker.check_model(model)
    return model.SerializeToString()


def test_doc_dewarp_install_requires_commercial_attestation(tmp_path, monkeypatch):
    monkeypatch.setattr(paths, "MODELS_ROOT", tmp_path)
    data = _grid_onnx()
    base = dict(name="合规展平", filename="grid.onnx", data=data, task="doc-dewarp",
                license_id="MIT", source_url="https://example.com/model")
    with pytest.raises(KernelError) as exc:
        model_registry.install_custom(**base)
    assert exc.value.code == "BAD_REQUEST" and "商用授权" in str(exc.value)

    with pytest.raises(KernelError) as exc:
        model_registry.install_custom(**{**base, "commercial_confirmed": True, "license_id": "CC-BY-NC-4.0"})
    assert exc.value.code == "BAD_REQUEST" and "商用授权" in str(exc.value)

    with pytest.raises(KernelError) as exc:
        model_registry.install_custom(**{**base, "commercial_confirmed": True,
                                         "license_id": "commercial-written"})
    assert exc.value.code == "BAD_REQUEST" and "书面商业授权" in str(exc.value)

    with pytest.raises(KernelError) as exc:
        model_registry.install_custom(**{**base, "commercial_confirmed": True,
                                         "source_url": "javascript:alert(1)"})
    assert exc.value.code == "BAD_REQUEST" and "来源" in str(exc.value)


def test_doc_dewarp_install_validates_contract_and_hash(tmp_path, monkeypatch):
    monkeypatch.setattr(paths, "MODELS_ROOT", tmp_path)
    data = _grid_onnx()
    installed = model_registry.install_custom(
        "网格展平", "grid.onnx", data, task="doc-dewarp", license_id="Apache-2.0",
        source_url="https://example.com/model", commercial_confirmed="yes",
    )
    assert installed["adapter"] == model_registry.DEWARP_ADAPTER
    assert installed["inputSize"] == [8, 8]
    assert installed["scale"] == 1
    assert installed["commercialUse"] == "confirmed"
    assert installed["licenseConfirmedAt"]
    assert model_registry.resolve_doc_dewarp_model(installed["id"])["id"] == installed["id"]

    path = tmp_path / "user" / installed["id"] / "model.onnx"
    changed = bytearray(data)
    changed[-1] ^= 1
    path.write_bytes(changed)
    with pytest.raises(KernelError) as exc:
        model_registry.resolve_doc_dewarp_model(installed["id"])
    assert exc.value.code == "WEIGHT_MISSING" and "不一致" in str(exc.value)

    with pytest.raises(KernelError) as exc:
        model_registry.install_custom(
            "坏模型", "bad.onnx", b"not-onnx", task="doc-dewarp", license_id="MIT",
            source_note="本机测试", commercial_confirmed=True,
        )
    assert exc.value.code == "BAD_REQUEST" and "网格展平模型" in str(exc.value)


def test_model_metadata_cannot_escape_user_directory(tmp_path, monkeypatch):
    monkeypatch.setattr(paths, "MODELS_ROOT", tmp_path)
    outside = tmp_path / "outside.onnx"
    outside.write_bytes(b"abc")
    record = {
        "id": "custom-escape", "name": "escape", "task": "upscale", "runtime": "onnx",
        "custom": True, "files": [{"name": "../../outside.onnx", "bytes": 3}],
    }
    directory = tmp_path / "user" / "custom-escape"
    directory.mkdir(parents=True)
    (directory / "model.json").write_text(json.dumps(record), "utf-8")
    assert model_registry.report()["installedAll"][0]["status"] == "broken"
    with pytest.raises(KernelError):
        model_registry.resolve("custom-escape")


def test_source_urls_are_sanitized_and_docscanner_is_not_catalogued(tmp_path, monkeypatch):
    catalog_file = model_registry.catalog_path()
    catalog = json.loads(catalog_file.read_text("utf-8"))
    monkeypatch.setattr(paths, "MODELS_ROOT", tmp_path)
    custom = model_registry.install_custom("放大", "model.onnx", b"xyz")
    assert custom["sourceUrl"] == ""
    assert all("docscanner" not in json.dumps(entry).lower() for entry in catalog["models"])
