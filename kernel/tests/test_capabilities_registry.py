"""能力名 `name@version` 的解析与分发（合同 §4.1），docscan 的桩，和 C-1 打印门禁。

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
from kernel.capabilities.docscan import edge_not_found, needs_review
from kernel.capabilities.print import blocking_pages
from kernel.capabilities.registry import Registry


@pytest.fixture
def ctx(tmp_path):
    return Context(staging=Staging(tmp_path, ttl=60))


# ── 名字形态 ────────────────────────────────────────────────────────────────
def test_every_registered_name_carries_a_version():
    for cap in REGISTRY.list():
        assert "@" in cap.ref
        assert cap.version == "1", cap.ref
        assert cap.name.startswith("toolbox."), cap.ref


def test_all_four_contract_namespaces_are_present():
    modules = {c.module for c in REGISTRY.list()}
    assert {"idphoto", "docscan", "print", "kernel"} <= modules
    assert {"toolbox.idphoto.detect_face@1", "toolbox.idphoto.matting@1",
            "toolbox.idphoto.blur_check@1", "toolbox.idphoto.swap_bg@1"} <= {
                c.ref for c in REGISTRY.by_module("idphoto")}


def test_exact_version_match(ctx):
    cap, note = REGISTRY.resolve("toolbox.idphoto.blur_check@1")
    assert cap.name == "toolbox.idphoto.blur_check"
    assert "精确匹配" in note


def test_missing_version_resolves_only_when_unambiguous(ctx):
    cap, note = REGISTRY.resolve("toolbox.idphoto.detect_face")
    assert cap.ref == "toolbox.idphoto.detect_face@1"
    assert "未带版本" in note                      # 兜底要**说出来**，不让页面以为点了版本


def test_ambiguous_version_is_refused():
    reg = Registry()
    for v in ("1", "2"):
        reg.add(name="toolbox.docscan.find_edges", version=v, module="docscan",
                title="x", handler=lambda ctx, inp: {})
    with pytest.raises(KernelError) as ex:
        reg.resolve("toolbox.docscan.find_edges")
    assert ex.value.code == "BAD_REQUEST"
    assert "name@version" in ex.value.message


def test_unknown_capability_lists_what_exists(ctx):
    with pytest.raises(KernelError) as ex:
        REGISTRY.resolve("toolbox.docscan.find_edges@2")
    assert ex.value.code == "CAPABILITY_NOT_REGISTERED"
    assert ex.value.details["available_versions"] == ["toolbox.docscan.find_edges@1"]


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
        REGISTRY.invoke("toolbox.print.submit@1", ["not", "an", "object"], ctx)
    assert ex.value.code == "BAD_REQUEST"


# ── docscan 桩：注册了，但明说没实现 ────────────────────────────────────────
def test_docscan_stubs_are_registered_and_say_not_implemented(ctx):
    stubs = [c for c in REGISTRY.by_module("docscan")]
    assert len(stubs) >= 6
    for cap in stubs:
        assert cap.state == "not_implemented"
        with pytest.raises(KernelError) as ex:
            REGISTRY.invoke(cap.ref, {"image": "sha256:" + "1" * 64}, ctx)
        err = ex.value
        assert err.code == "CAPABILITY_NOT_IMPLEMENTED"
        assert err.status == 200                      # 业务域：走信封，别丢响应体
        assert "kernel/engine/docscan/" in err.message  # 说清去哪儿接线
        assert "签名归主线定" in err.message            # 不替另一条泳道定形状


def test_docscan_weight_table_is_still_empty(ctx):
    """M-1 的 docscan 权重清单是空的（选型归主线）。状态端点要如实显示，
    但不能因此把 docscan 报成「坏了」—— 桩不是故障。"""
    from kernel.shared import paths
    assert paths.EXPECTED_WEIGHTS["docscan"] == []
    rows = [r for r in paths.weights_status("docscan")]
    assert rows == []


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


# ── C-1 打印门禁 ────────────────────────────────────────────────────────────
def test_print_blocked_when_any_page_needs_review(ctx):
    pages = [{"page": 1, "status": "done"}, {"page": 2, "status": "needs_review"}]
    with pytest.raises(KernelError) as ex:
        REGISTRY.invoke("toolbox.print.submit@1", {"pages": pages}, ctx)
    err = ex.value
    assert err.code == "PRINT_BLOCKED"
    assert err.domain == "policy"
    assert err.status == 200                          # 门禁也要走信封，页面才读得到 code
    assert err.details["blocked_pages"][0]["index"] == 1
    assert err.retryable is False                     # 重试不解锁，处理完才解锁


def test_print_blocked_when_erase_quality_failed(ctx):
    pages = [{"page": 1, "status": "done", "erase_quality": {"passed": False}}]
    with pytest.raises(KernelError) as ex:
        REGISTRY.invoke("toolbox.print.submit@1", {"pages": pages}, ctx)
    assert ex.value.code == "PRINT_BLOCKED"
    assert "擦除质检不合格" in ex.value.details["blocked_pages"][0]["why"]


def test_print_gate_passes_then_admits_not_wired(ctx):
    """全绿 → 门禁放行，但 mac 上真送印未验证（§11），这里不许假成功。"""
    pages = [{"page": 1, "status": "done"}, {"page": 2, "status": "done"}]
    with pytest.raises(KernelError) as ex:
        REGISTRY.invoke("toolbox.print.submit@1", {"pages": pages}, ctx)
    assert ex.value.code == "CAPABILITY_NOT_IMPLEMENTED"
    assert ex.value.details["gate"] == "passed"


def test_missing_pages_still_blocks(ctx):
    """没带 pages 也拦：无法证明每页确认过 = 不许送印（门禁是默认拒绝）。"""
    assert blocking_pages({})[0]["status"] == "unknown"
    with pytest.raises(KernelError) as ex:
        REGISTRY.invoke("toolbox.print.submit@1", {}, ctx)
    assert ex.value.code == "PRINT_BLOCKED"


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
    assert "toolbox.docscan.find_edges@1" in refs
    assert report["capability_count"]["not_implemented"] >= 6
