"""`GET /api/status` 的应答形状（合同 §4.3）与「陈旧字节码」守卫。

状态端点是 M-1 的出口条件，也是门店唯一的「内核到底怎么了」窗口，所以三条钉子：
① 字段形状必须对得上 `kernel-client.ts` 的 `KernelStatusReport`；
② 任何一项探测挂了都只许降级成一条 `problems`，不许抛；
③ **进程里生效的算法常量必须等于源码里的值** —— 这条是实测撞出来的真事，
   见 `algo_const_check` 的 docstring。
"""

import json

import pytest

from kernel.api import handlers
from kernel.api.staging import Staging

TS_REPORT_KEYS = {"ok", "kernel", "weights", "inference", "missing"}


@pytest.fixture
def report(tmp_path):
    return handlers.status_report(staging=Staging(tmp_path))


def test_shape_matches_the_typescript_contract(report):
    """`KernelStatusReport` 的键一个都不能少，否则 `KernelStatusPanel` 走
    「字段结构无法识别」分支，页面就变成一句空提示。"""
    assert TS_REPORT_KEYS <= set(report)
    assert {"version", "python", "frozen"} <= set(report["kernel"])
    assert {"prefer", "tier", "providers", "fell_back", "reasons", "backend"} \
        <= set(report["inference"]["plan"])
    for row in report["weights"]:
        assert {"module", "weight", "ready", "optional", "put_it_at"} <= set(row)
    assert json.dumps(report, ensure_ascii=False, default=str)     # 必须可序列化


def test_missing_weight_names_the_place_not_an_exception(report):
    """§4.3：「缺哪个、该放哪儿」，不是 traceback。"""
    missing = [r for r in report["weights"] if not r["ready"]]
    assert missing, "这台机器上 birefnet-general-lite 必然缺，报告要如实显示"
    for row in missing:
        assert row["put_it_at"], "缺权重必须给位置"
        assert row["why"], "缺权重必须说用途"
        assert "traceback" not in json.dumps(row)


def test_ready_distinguishes_broken_kernel_from_incomplete_install(tmp_path, monkeypatch):
    """`ok` 只说「自检没报故障」，必装权重缺失也要体现在 `ready` 上。

    原实现里 missing 只算出来、从不影响 ok —— 一台连 modnet 都没装的机器
    也回 ok:true，把「装机没配全」报成健康（与 §4.3 意图相反）。
    兼容策略：ok 语义不动（既有消费方），新增 ready = ok 且无缺件。
    """
    from kernel.shared import paths as paths_mod

    fake = [{"module": "idphoto", "weight": "modnet.onnx", "ready": False,
             "optional": False, "put_it_at": "kernel/models/idphoto", "why": "test"}]
    monkeypatch.setattr(paths_mod, "weights_status", lambda: fake)
    rep = handlers.status_report(staging=Staging(tmp_path))
    assert rep["ok"] is True, "缺件不是故障，ok 不应翻转（兼容既有消费方）"
    assert rep["missing"], "必装缺失必须如实进 missing"
    assert rep["ready"] is False, "缺件时不许说齐活"
    assert rep["ready"] == (rep["ok"] and not rep["missing"])


def test_blocked_cloud_provider_is_not_reported_as_degradation(report):
    """屏蔽 Azure EP 是**正常的安全状态**，不是降级。

    旧断言把「Azure 被屏蔽」本身当成 `fell_back=True`：于是装了 onnxruntime 1.31
    的机器（默认列 AzureEP）哪怕 CPU/CoreML 都好好的，也会一直显示「已降级」，
    真正降级时反而没人信。现在 `fell_back` 只由 `downgrades` 驱动。
    """
    plan = report["inference"]["plan"]
    assert "AzureExecutionProvider" not in plan["providers"]
    assert any("屏蔽" in r for r in plan["reasons"])
    if "AzureExecutionProvider" in plan["available"]:
        assert plan["downgrades"] == []
        assert plan["fell_back"] is False
        assert report["provider_fell_back"] is False


def test_real_degradation_stays_visible(monkeypatch):
    """真降级（点名 GPU 但本机没有加速 EP）必须仍然可见，且原因只在 downgrades 里。"""
    from kernel.shared import inference

    monkeypatch.setattr(inference, "ACCEL_PROVIDERS", ())
    plan = inference.detect_providers("gpu")
    assert plan.fell_back is True
    assert plan.downgrades                       # 有真降级原因
    assert any("降级" in d for d in plan.downgrades)
    assert set(plan.downgrades) <= set(plan.reasons)   # 降级原因是说明的子集


def test_capability_domains_are_all_reported(report):
    """三个能力域都要在报告里出现：idphoto 就绪、imagefix 几何段已接线（M0）、
    kernel 自述；送印由桌面壳接管，不再出现在内核能力清单里。"""
    by_module = {}
    for cap in report["capabilities"]:
        by_module.setdefault(cap["module"], []).append(cap["state"])
    assert set(by_module) >= {"idphoto", "imagefix", "kernel"}
    assert "print" not in by_module
    assert set(by_module["idphoto"]) == {"ready"}
    # detect/rectify/export_pdf/classify_enhance/dewarp/dewarp_curves 都是 ready
    #（拉直新增无模型文本行档，不再随 torch 缺席降级）；擦除/整页流水线仍是桩。
    imagefix = {c["ref"]: c["state"] for c in report["capabilities"] if c["module"] == "imagefix"}
    assert imagefix["toolbox.imagefix.detect@1.0"] == "ready"
    assert imagefix["toolbox.imagefix.rectify@1.0"] == "ready"
    assert imagefix["toolbox.imagefix.export_pdf@1.0"] == "ready"
    assert imagefix["toolbox.imagefix.classify_enhance@1.0"] == "ready"
    assert imagefix["toolbox.imagefix.dewarp@1.0"] == "ready"
    assert imagefix["toolbox.imagefix.detect_curves@1.0"] == "ready"
    assert imagefix["toolbox.imagefix.dewarp_curves@1.0"] == "ready"
    # 擦除：C-2 五件配套已齐 → ready。
    assert imagefix["toolbox.imagefix.erase_handwriting@1.0"] == "ready"
    assert "not_implemented" in set(imagefix.values()) and "ready" in set(imagefix.values())


def test_dewarp_is_ready_even_without_torch(report):
    """拉直不能再依赖 torch：文本行档无模型随包可用，能力清单必须一直是 ready。"""
    dewarp = [c for c in report["capabilities"] if c["ref"] == "toolbox.imagefix.dewarp@1.0"]
    assert len(dewarp) == 1, "拉直这条必须在册 —— 消失就等于装看不见"
    assert dewarp[0]["state"] == "ready"
    assert "text" in dewarp[0]["note"] or "文本行" in dewarp[0]["note"]
    assert "UVDoc" in dewarp[0]["note"]               # 模型档仍在，只是可选


def test_serving_block_says_loopback_only(report):
    assert report["serving"]["loopback_only"] is True
    assert report["serving"]["host"] == "127.0.0.1"


def test_offline_block_declares_no_outbound(report):
    assert report["offline"]["outbound_allowed"] is False
    assert "AzureExecutionProvider" in report["offline"]["blocked_cloud_providers"]


# ── 陈旧字节码守卫 ─────────────────────────────────────────────────────────
def test_algo_const_check_reports_what_it_compared():
    from kernel.capabilities.context import Context          # noqa: F401 确保 engine 已加载
    result = handlers.algo_const_check()
    assert {c["module"] for c in result["checked"]} == {"blur_check", "face", "matting", "swap_bg"}
    assert result["fix_if_mismatch"]


def test_algo_const_check_catches_a_stale_constant(monkeypatch):
    """把进程里的阈值改掉（模拟 pyc 落后于源码），守卫必须当场抓到并说清是哪一条。

    这一条为什么值得测：`只搬不改` 比对的是**源文件文本**、基线工具重跑的是**同一份
    陈旧 pyc**，两边都看不见「源码 160 / 进程 150」这种差；而它改的正是模糊预检的判定线。
    """
    from kernel.engine.idphoto import blur_check

    monkeypatch.setattr(blur_check, "EYE_SHARP_MIN", 150.0, raising=True)
    result = handlers.algo_const_check()
    hit = [m for m in result["mismatches"] if m["name"] == "EYE_SHARP_MIN"]
    assert hit, "阈值被改动却没抓到 = 守卫是假的"
    assert hit[0]["in_source"] == 100.0
    assert hit[0]["in_process"] == 150.0
    assert hit[0]["pyc"].endswith(".pyc")
    assert result["ok"] is False


def test_status_surfaces_the_guard_as_a_problem_not_a_crash(monkeypatch):
    """守卫命中要进 `problems`，同时**其它部分照常应答**：状态端点不许因为一项挂了
    就整份丢（§4.3，门店只剩「连不上内核」这一句就没法排障了）。"""
    from kernel.engine.idphoto import blur_check
    from kernel.shared import paths

    monkeypatch.setattr(blur_check, "EYE_SHARP_MIN", 123.0)
    monkeypatch.setattr(paths, "weights_status",
                        lambda *a, **k: (_ for _ in ()).throw(RuntimeError("权重表读挂了")))
    report = handlers.status_report()
    assert report["algo_freeze"]["ok"] is False
    assert any("陈旧字节码" in p for p in report["problems"])
    assert any("weights_status 失败" in p for p in report["problems"])
    assert report["weights"] == []
    assert report["inference"]["plan"]["backend"] == "onnxruntime"
    assert report["capabilities"]


def test_ui_free_guard(report):
    """§10 铁律：内核不得拖 UI 框架。"""
    assert report["ui_free"] == {"ok": True, "loaded": []}
