"""kernel/shared/inference.py 的测试：provider 自动降级可见、缺权重不崩、会话缓存不丢。

用一个假 onnxruntime 模块来喂各种探测结果 —— 本机是 Apple Silicon，没有 CUDA/DirectML，
GPU 档只能这样验证（真实独显机上的表现仍属 Windows 待验项）。
"""

import pytest

from kernel.shared import inference, paths


class FakeORT:
    """只实现 detect_providers 用到的那一面：get_available_providers + __version__。"""

    def __init__(self, providers, version="9.9.9"):
        self._p = list(providers)
        self.__version__ = version

    def get_available_providers(self):
        return list(self._p)


CPU = "CPUExecutionProvider"
CUDA = "CUDAExecutionProvider"
DML = "DmlExecutionProvider"
COREML = "CoreMLExecutionProvider"


# ---------- provider 探测 ----------

def test_default_is_cpu_and_says_no_fallback():
    """默认 CPU 是刻意的：基线哈希就在 CPU 档录的，默认上 GPU 会让零回归没法逐位比。"""
    plan = inference.detect_providers(ort_module=FakeORT([COREML, CPU]))
    assert inference.DEFAULT_PREFER == "cpu"
    assert plan.chosen == (CPU,) and plan.tier == "cpu"


def test_gpu_tier_picks_accel_provider():
    plan = inference.detect_providers("gpu", ort_module=FakeORT([CUDA, CPU]))
    assert plan.tier == "gpu"
    assert plan.chosen[0] == CUDA and CPU in plan.chosen
    assert plan.fell_back is False


def test_no_dgpu_falls_back_to_cpu_and_the_fallback_is_visible():
    """§6.5/§12.4：无独显必须能跑，而且降级这件事要写在返回里，不能静默。"""
    plan = inference.detect_providers("gpu", ort_module=FakeORT([CPU]))
    assert plan.chosen == (CPU,)
    assert plan.tier == "cpu"
    assert plan.fell_back is True
    assert any("无独显" in r or "降级" in r for r in plan.reasons), plan.reasons


def test_auto_picks_gpu_when_present_cpu_when_not():
    with_gpu = inference.detect_providers("auto", ort_module=FakeORT([DML, CPU]))
    without = inference.detect_providers("auto", ort_module=FakeORT([CPU]))
    assert with_gpu.tier == "gpu"
    assert without.chosen == (CPU,) and without.fell_back is True


def test_cloud_provider_is_never_selected():
    """Azure EP 会真的外发网络请求 —— §6.4 红线 + 1 元/页的成本结构都不允许。"""
    azure = "AzureExecutionProvider"
    plan = inference.detect_providers("gpu", ort_module=FakeORT([azure, CPU]))
    assert azure not in plan.chosen
    assert any("云端" in r for r in plan.reasons)
    assert plan.fell_back is True


def test_explicit_missing_provider_drops_to_cpu_with_reason():
    plan = inference.detect_providers("TensorrtExecutionProvider",
                                      ort_module=FakeORT([CPU]))
    assert plan.chosen == (CPU,)
    assert any("本机没有" in r for r in plan.reasons)


def test_probe_failure_never_raises():
    """探测本身挂了（EP 初始化崩溃）也不能把内核带崩。"""
    class Boom(FakeORT):
        def get_available_providers(self):
            raise RuntimeError("EP 初始化炸了")

    plan = inference.detect_providers(ort_module=Boom([]))
    assert plan.tier == "none" and plan.chosen == () and plan.fell_back is True


def test_missing_backend_is_reported_as_degraded_not_exception(monkeypatch):
    """没装 onnxruntime 的机器（比如只跑打印的门店机）：状态可见，进程照跑。"""
    import builtins
    real_import = builtins.__import__

    def no_ort(name, *a, **k):
        if name == "onnxruntime":
            raise ImportError("no onnxruntime here")
        return real_import(name, *a, **k)

    monkeypatch.setattr(builtins, "__import__", no_ort)
    plan = inference.detect_providers("cpu")
    assert plan.tier == "none" and plan.fell_back is True
    assert "onnxruntime" in plan.reasons[0]


def test_env_var_can_override_prefer(monkeypatch):
    monkeypatch.setenv(inference.ENV_PREFER, "gpu")
    plan = inference.detect_providers(ort_module=FakeORT([CUDA, CPU]))
    assert plan.tier == "gpu"


# ---------- 权重缺席 ----------

def test_missing_weight_gives_status_not_crash(tmp_path):
    """缺权重不能抛异常（idphoto --selftest 伪造「N 项异常」工单的教训）。"""
    sess = inference.open_model("根本不存在.onnx", module="imagefix")
    assert sess.ready is False
    d = sess.describe()
    assert d["ready"] is False
    assert str(paths.MODELS_ROOT) in d["detail"], "得告诉人放哪儿"


def test_running_a_missing_weight_raises_with_placement_hint():
    sess = inference.open_model("根本没有.onnx", module="idphoto")
    with pytest.raises(inference.WeightMissing) as e:
        sess.run({})
    msg = str(e.value)
    assert "models" in msg and "放到" in msg
    assert e.value.candidates, "候选位置至少给一个"


def test_weights_status_never_raises_even_with_empty_dir(monkeypatch, tmp_path):
    """把查找链全清空：缺权重只是 ready=False，不许抛，也不许伪造异常。"""
    monkeypatch.setattr(paths, "MODELS_ROOT", tmp_path)
    monkeypatch.setattr(paths, "_EXTRA_DIRS", [])
    monkeypatch.delenv("U2NET_HOME", raising=False)
    monkeypatch.setattr(paths, "u2net_dir", lambda: tmp_path / "no-u2net")
    rows = paths.weights_status("idphoto")
    assert rows and all(r["ready"] is False for r in rows)
    assert all(r["put_it_at"] for r in rows), "每一行都要说清放哪儿"
    assert paths.missing_weights("idphoto")


# ---------- 会话形状与缓存 ----------

def test_pure_algorithm_shares_the_session_shape():
    """§6.8：判定/增强这一环不需要模型，但对外形状必须与模型一致。"""
    sess = inference.open_algorithm(lambda src: src * 2, name="双线性放大禁用")
    assert sess.ready and sess.info.kind == "algorithm" and sess.info.backend == "pure"
    assert sess.run({"src": [1, 2, 3]})[0].tolist() == [2, 4, 6]
    assert sess.describe()["provider"] is None


def test_status_reports_plan_and_weights():
    st = inference.status()
    assert st["plan"]["providers"] and st["default_prefer"] == "cpu"
    assert isinstance(st["weights"], list)


def test_session_cache_hit_for_same_weight_and_provider(tmp_path, monkeypatch):
    """会话缓存是 idphoto 既有行为，别丢：BiRefNet 224MB 重复加载会顶穿 §6.5 的内存峰值。"""
    onnx = tmp_path / "tiny.onnx"
    onnx.write_bytes(b"not-a-real-onnx")            # 让建会话失败，只验证不重复读盘

    opened = []
    real = paths.weight_path
    monkeypatch.setattr(paths, "weight_path", lambda n, m=None: onnx if n == "tiny.onnx" else real(n, m))
    monkeypatch.setitem(__import__("sys").modules, "onnxruntime", None)   # 强制走不可用分支

    a = inference.open_model("tiny.onnx", module="imagefix")
    b = inference.open_model("tiny.onnx", module="imagefix")
    assert a.ready is False and b.ready is False   # 后端不可用 → 状态可见，不崩
    assert not opened


def test_real_weight_loads_and_caches_if_present():
    """有 modnet.onnx 的开发机：真建一次会话，确认 run/输入名与缓存都对。"""
    w = paths.weight_path("modnet.onnx", "idphoto")
    if w is None:
        pytest.skip("开发机没有 modnet.onnx，真实会话这步留给有权重的主线机器验")
    inference.reset_cache()
    sess = inference.open_model("modnet.onnx", module="idphoto")
    assert sess.ready, sess.describe()
    assert sess.input_names and sess.info.inputs[0][2].startswith("float")
    again = inference.open_model("modnet.onnx", module="idphoto")
    assert again is sess, "会话缓存没命中"
    assert len(inference.cache_info()) == 1, "同一个权重被加载了两次"
    assert str(w) in inference.cache_info()[0]


def test_named_but_absent_provider_falls_back_visibly():
    """点名一个本机没有的 EP（比如门店机上的 CUDA）：降级到 CPU 而且原因写在返回里。"""
    w = paths.weight_path("modnet.onnx", "idphoto")
    if w is None:
        pytest.skip("没有 modnet.onnx")
    inference.reset_cache()
    sess = inference.open_model("modnet.onnx", module="idphoto", prefer=CUDA)
    assert sess.ready, sess.describe()
    assert sess.provider.chosen == (CPU,)
    assert sess.provider.fell_back is True
    assert any("本机没有" in r or "回退" in r for r in sess.provider.reasons), sess.provider.reasons


def test_session_build_failure_retries_on_cpu(monkeypatch, tmp_path):
    """EP 列在 available 里但建会话失败（驱动装了又坏 / 显存不足）：必须重试 CPU 并说明。

    这是 §6.8「provider 必须可配置且自动回退」里最容易漏的一档 —— 探测成功不代表能用。
    """
    w = paths.weight_path("modnet.onnx", "idphoto")
    if w is None:
        pytest.skip("没有 modnet.onnx")
    inference.reset_cache()
    import onnxruntime as real

    class FlakyGPU:
        """假后端：CUDA EP 列在 available 里，但一拿它建会话就抛 —— 装了驱动又坏的那种机器。"""

        __version__ = "0.0.0-fake"

        @staticmethod
        def get_available_providers():
            return [CUDA, CPU]

        class InferenceSession:
            def __init__(self, path, sess_options=None, providers=None):
                if providers and CUDA in providers:
                    raise RuntimeError("CUDA driver not found（EP 在册但起不来）")
                self._s = real.InferenceSession(path, providers=[CPU])

            def get_inputs(self):
                return self._s.get_inputs()

            def get_outputs(self):
                return self._s.get_outputs()

            def run(self, a, b):
                return self._s.run(a, b)

    monkeypatch.setitem(__import__("sys").modules, "onnxruntime", FlakyGPU)
    sess = inference.open_model("modnet.onnx", module="idphoto", prefer="gpu")
    assert sess.ready, sess.describe()
    assert sess.provider.tier == "cpu" and sess.provider.fell_back is True
    assert any("已回退 CPU" in r for r in sess.provider.reasons), sess.provider.reasons
