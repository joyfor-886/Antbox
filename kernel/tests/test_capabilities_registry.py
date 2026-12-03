"""能力名 `name@version` 的解析与分发（合同 §4.1）与 imagefix 的桩。

这一层是 M4 的接线面：宿主按 `name@version` 广播（`CapabilityRegistry.cs:23-25`），
门禁只放行广播过的引用（`DesktopCapabilityGate.cs:92-120`）。所以**今天就得把形态钉住**，
否则 M4 要同时改宿主和页面。
"""

import json
import threading

import pytest

from kernel.api.errors import KernelError
from kernel.api.staging import Staging
from kernel.capabilities import REGISTRY
from kernel.capabilities.context import Context
from kernel.capabilities.imagefix import edge_not_found, needs_review
from kernel.capabilities.registry import Registry


@pytest.fixture
def ctx(tmp_path):
    return Context(staging=Staging(tmp_path, ttl=60))


# ── 名字形态 ────────────────────────────────────────────────────────────────
def test_every_registered_name_carries_a_version():
    for cap in REGISTRY.list():
        assert "@" in cap.ref
        # M0 冻结契约给 imagefix 三条带的是两位版本（`detect@1.0`），其余仍是 `@1`；
        # 唯一不许的是**没有版本**（§4.1：M4 宿主按 name@version 广播）。
        assert cap.version in ("1", "1.0"), cap.ref
        assert cap.name.startswith("toolbox."), cap.ref


def test_all_three_contract_namespaces_are_present():
    modules = {c.module for c in REGISTRY.list()}
    assert {"idphoto", "imagefix", "kernel"} <= modules
    assert {"toolbox.idphoto.detect_face@1", "toolbox.idphoto.matting@1",
            "toolbox.idphoto.blur_check@1", "toolbox.idphoto.swap_bg@1"} <= {
                c.ref for c in REGISTRY.by_module("idphoto")}
    assert {"toolbox.imagefix.detect@1.0", "toolbox.imagefix.rectify@1.0",
            "toolbox.imagefix.export_pdf@1.0"} <= {
                c.ref for c in REGISTRY.by_module("imagefix")}


def test_exact_version_match(ctx):
    cap, note = REGISTRY.resolve("toolbox.idphoto.blur_check@1")
    assert cap.name == "toolbox.idphoto.blur_check"
    assert "精确匹配" in note


def test_same_major_version_alias_resolves():
    cap_doc, note_doc = REGISTRY.resolve("toolbox.imagefix.detect@1")
    assert cap_doc.ref == "toolbox.imagefix.detect@1.0"
    assert "同主版本" in note_doc

    cap_id, note_id = REGISTRY.resolve("toolbox.idphoto.blur_check@1.0")
    assert cap_id.ref == "toolbox.idphoto.blur_check@1"
    assert "同主版本" in note_id


def test_missing_version_resolves_only_when_unambiguous(ctx):
    cap, note = REGISTRY.resolve("toolbox.idphoto.detect_face")
    assert cap.ref == "toolbox.idphoto.detect_face@1"
    assert "未带版本" in note                      # 兜底要**说出来**，不让页面以为点了版本


def test_ambiguous_version_is_refused():
    reg = Registry()
    for v in ("1", "2"):
        reg.add(name="toolbox.imagefix.find_edges", version=v, module="imagefix",
                title="x", handler=lambda ctx, inp: {})
    with pytest.raises(KernelError) as ex:
        reg.resolve("toolbox.imagefix.find_edges")
    assert ex.value.code == "BAD_REQUEST"
    assert "name@version" in ex.value.message


def test_unknown_capability_lists_what_exists(ctx):
    """版本点错了要把**在册的版本**列回去：页面上只说「没这个能力」，
    店员和前端都只能靠猜。"""
    with pytest.raises(KernelError) as ex:
        REGISTRY.resolve("toolbox.imagefix.detect@2")
    assert ex.value.code == "CAPABILITY_NOT_REGISTERED"
    assert ex.value.details["available_versions"] == ["toolbox.imagefix.detect@1.0"]


@pytest.mark.parametrize("bad", ["", "   ", "@1", None, 123])
def test_empty_or_ragged_ref_is_bad_request(ctx, bad):
    with pytest.raises(KernelError) as ex:
        REGISTRY.invoke(bad, {}, ctx)
    assert ex.value.code in {"BAD_REQUEST", "CAPABILITY_NOT_REGISTERED"}


def test_duplicate_registration_is_internal_error():
    reg = Registry()
    reg.add(name="toolbox.x.y", module="kernel", title="a")
    with pytest.raises(KernelError) as ex:
        reg.add(name="toolbox.x.y", module="kernel", title="b")
    assert ex.value.code == "INTERNAL_ERROR"


def test_input_must_be_an_object(ctx):
    with pytest.raises(KernelError) as ex:
        REGISTRY.invoke("toolbox.kernel.status@1", ["not", "an", "object"], ctx)
    assert ex.value.code == "BAD_REQUEST"


# ── imagefix 桩：注册了，但明说没实现 ────────────────────────────────────────
IMAGEFIX_STUBS = ("toolbox.imagefix.scan@1",)


def test_imagefix_stubs_are_registered_and_say_not_implemented(ctx):
    """几何段、增强段与手写擦除接线之后，仍是桩的只有整页流水线（编排层尚未定形状）。"""
    stubs = [c for c in REGISTRY.by_module("imagefix") if c.state == "not_implemented"]
    assert {c.ref for c in stubs} <= set(IMAGEFIX_STUBS)
    for cap in stubs:
        with pytest.raises(KernelError) as ex:
            REGISTRY.invoke(cap.ref, {"image": "sha256:" + "1" * 64}, ctx)
        err = ex.value
        assert err.code == "CAPABILITY_NOT_IMPLEMENTED"
        assert err.status == 200                      # 业务域：走信封，别丢响应体
        assert "kernel/engine/imagefix/" in err.message or "未随包提供" in err.message
        if "kernel/engine/imagefix/" in err.message:
            assert "签名归主线定" in err.message          # 不替另一条泳道定形状


def test_wired_imagefix_capabilities_have_handlers():
    ready = [c for c in REGISTRY.by_module("imagefix") if c.state == "ready"]
    assert {"toolbox.imagefix.detect@1.0", "toolbox.imagefix.rectify@1.0",
            "toolbox.imagefix.export_pdf@1.0",
            "toolbox.imagefix.classify_enhance@1.0",
            "toolbox.imagefix.dewarp@1.0",
            "toolbox.imagefix.detect_curves@1.0",
            "toolbox.imagefix.detect_blank@1.0",
            "toolbox.imagefix.detect_orientation@1.0",
            "toolbox.imagefix.dewarp_curves@1.0"} <= {c.ref for c in ready}
    for cap in ready:
        assert callable(cap.handler), f"{cap.ref} 标了 ready 却没接线"
        assert any(k in cap.note for k in ("geometry", "shared/pdf", "color", "erase", "blank", "方向"))

    # 擦除已升 ready（C-2 配套齐），handler 必须可调。
    ready_by_ref = {c.ref: c for c in REGISTRY.by_module("imagefix") if c.state == "ready"}
    assert "toolbox.imagefix.erase_handwriting@1.0" in ready_by_ref
    assert callable(ready_by_ref["toolbox.imagefix.erase_handwriting@1.0"].handler)


def test_imagefix_weight_table_is_registered_at_wiring_time():
    """M0 接线时把 imagefix 的权重清单登记进底座（§4.3「缺哪个、放哪儿」）。

    登记动作由 capabilities 触发（geometry 自己的注释就写了「副作用留给主线在装配
    capability 时显式调用」），所以这里断言的是**装配之后**的表，且不许重复登记。
    """
    from kernel.engine.imagefix import geometry
    from kernel.shared import paths
    rows = {r["weight"]: r for r in paths.weights_status("imagefix")}
    assert set(rows) >= {geometry.UVDOC_WEIGHT, geometry.UVDOC_TORCH_WEIGHT}
    # 2026-11-06：运行态 UVDoc 改发 ONNX（onnxruntime 随包）；DocAligner 找边
    # 权重（fastvit / lcnet050 / lcnet100）仍然不许回来（§6 C-4，2026-10-17 出局）。
    banned = ("fastvit", "lcnet050", "lcnet100")
    assert not [w for w in rows if any(b in w for b in banned)]
    for row in rows.values():
        assert row["put_it_at"] and row["why"]
    assert len(paths.EXPECTED_WEIGHTS["imagefix"]) == len(set(paths.EXPECTED_WEIGHTS["imagefix"]))


# ── 错误码分域（§4.4：算法判不出来 ≠ 程序坏了）─────────────────────────────
def test_algorithm_codes_are_not_internal():
    assert edge_not_found("四边形退化").domain == "algorithm"
    assert needs_review("擦除质检不合格").domain == "algorithm"
    assert edge_not_found().code == "EDGE_NOT_FOUND"
    assert "不猜" in edge_not_found().message          # C-4：不许硬给结果
    assert "人工" in needs_review("x").message


def test_setup_code_tells_where_to_put_the_weight():
    from kernel.api import errors
    from kernel.shared.inference import WeightMissing
    err = errors.KernelError.from_exception(
        WeightMissing("modnet.onnx", ["/tmp/a", "/tmp/b"]))
    assert err.code == "WEIGHT_MISSING"
    assert err.domain == "setup"
    assert err.retryable is False                    # 重试没用，得去放文件
    assert "放到以下任一位置" in err.message


@pytest.mark.parametrize("code,domain", [
    ("EDGE_NOT_FOUND", "algorithm"), ("NEEDS_REVIEW", "algorithm"),
    ("WEIGHT_MISSING", "setup"), ("PROVIDER_FALLBACK", "runtime"),
    ("PRINT_BLOCKED", "policy"), ("BAD_REQUEST", "transport"),
    ("INTERNAL_ERROR", "internal")])
def test_domain_table(code, domain):
    from kernel.api import errors
    assert errors.domain_of(code) == domain


# ── 序列化形状：页面读得到才算数 ────────────────────────────────────────────
def test_failure_envelope_is_json_safe_and_has_alias():
    err = needs_review("透印严重")
    payload = json.loads(json.dumps(err.as_envelope(), ensure_ascii=False))
    assert payload["ok"] is False
    assert payload["error"]["code"] == "NEEDS_REVIEW"
    assert payload["error"]["code_alias"] == "needs_review"   # 对齐 kernel-client 的小写形态
    assert payload["error"]["retryable"] is False


def test_server_can_be_imported_without_ui():
    """§10 铁律：内核不得拖 UI。导一遍再回看 sys.modules 比读代码可靠。"""
    import sys

    import kernel.api.server                                    # noqa: F401
    banned = [m for m in ("PySide6", "PyQt5", "PyQt6", "tkinter", "wx") if m in sys.modules]
    assert banned == []


def test_status_reports_the_capability_table(tmp_path):
    from kernel.api import handlers
    report = handlers.status_report(staging=Staging(tmp_path))
    assert report["kernel"]["process"] == "anttoolbox-kernel"
    refs = {c["ref"] for c in report["capabilities"]}
    assert "toolbox.imagefix.detect@1.0" in refs
    assert "toolbox.imagefix.export_pdf@1.0" in refs
    assert "toolbox.staging.purge@1" in refs
    assert report["capability_count"]["not_implemented"] >= 2
    assert report["capability_count"]["ready"] >= 7
    assert "partial" in report["capability_count"]          # 计数键仍在（未来能力可用）


def test_staging_purge_capability_deletes_unexpired_objects(ctx):
    """M4 宿主没有页面直连 URL 的通道，清场只能按能力名转发。

    这条能力必须与 POST /api/staging/purge 一样：清掉**未过期**对象，而不是只清 TTL。
    """
    stored = ctx.staging.put(b"real customer sheet", filename="sheet.jpg",
                             mime="image/jpeg", module="print")
    assert stored.path.exists()
    assert ctx.staging.info()["live_objects"] == 1

    data, _resolved = REGISTRY.invoke("toolbox.staging.purge@1", {}, ctx)
    assert data["purged"]["removed"] == 1
    assert data["purged"]["all"] is True
    assert ctx.staging.info()["live_objects"] == 0
    assert not stored.path.exists()


def test_registry_semaphore_returns_server_busy_on_timeout(ctx, monkeypatch):
    from kernel.capabilities import registry as reg_mod

    reg = Registry()
    reg.add(name="toolbox.demo.heavy", version="1", module="imagefix",
            handler=lambda _ctx, _inp: {"ok": True})
    sem = threading.BoundedSemaphore(1)
    assert sem.acquire(blocking=False)
    monkeypatch.setattr(reg_mod, "_TASK_SEM", sem)
    monkeypatch.setattr(reg_mod, "TASK_ACQUIRE_TIMEOUT_SECONDS", 0.01)
    try:
        with pytest.raises(KernelError) as ex:
            reg.invoke("toolbox.demo.heavy@1", {}, ctx)
        assert ex.value.code == "SERVER_BUSY"
        assert ex.value.domain == "runtime"
        assert ex.value.retryable is True
    finally:
        sem.release()
