"""与后端无关的推理会话封装（§6.1「推理后端不设限」，改造自 idphoto `matting._ort`）。

三条对外形状：

    plan = detect_providers()                    # 只探测，不加载任何模型
    sess = open_model("modnet.onnx", module="idphoto")   # 权重文件名 + 模块，路径由 shared.paths 决定
    outs = sess.run({sess.input_names[0]: x})    # numpy in / numpy out，后端不可见

接口刻意不长成 onnxruntime 专属：`open_algorithm()` 把一段纯 OpenCV 管线也包成同一个
形状（§6.8 明确「彩色/黑白判定 + 增强」这一环不需要模型），docscan 的 geometry/erase
将来接 NCNN·TFLite 时只换 `open_model` 内部的分派，调用方一行不改。
**但也没有为此铺一套抽象层矩阵** —— 一条封装 + 一个探测函数，多了是债。
"""

import os
from dataclasses import dataclass, field
from typing import Callable

import numpy as np

from kernel.shared import paths

# idphoto 的 matting.py 把 providers=["CPUExecutionProvider"] 写死在代码里（基线
# meta 里也记着这句话）。这里改成「显式默认 + 可覆盖 + 探测失败自动回退」，
# **默认仍是 CPU**：M-1 的铁律是证件照零回归，基线哈希是在 CPU 档录的，
# 默认就自动上 GPU 会让「逐位相等」这条判据当场失效。GPU 档由调用方显式请求
# 或用 ANTTOOLBOX_PREFER=gpu 放开，别把这个默认手滑改回 auto。
DEFAULT_PREFER = "cpu"

# Azure EP 会真去调云端推理：按次计费 + 学生试卷外发，§6.4 与 §6.7 双重禁止，
# 就算 onnxruntime 把它列进 available 也永不入选（本机 1.31 就默认列了它）。
CLOUD_PROVIDERS = frozenset({"AzureExecutionProvider", "AzureRtExecutionProvider"})

# 「有独显」的可执行判据：出现任一硬件加速 EP 就算 GPU 档可用。
# DirectML 是 Windows 独显/集显的主路，CUDA/TensorRT 是 NVIDIA，MIGraphX 是 AMD。
ACCEL_PROVIDERS = (
    "TensorrtExecutionProvider", "CUDAExecutionProvider", "DmlExecutionProvider",
    "QNNExecutionProvider", "CoreMLExecutionProvider", "ROCmExecutionProvider",
    "MIGraphXExecutionProvider",
)

_CPU = "CPUExecutionProvider"

ENV_PREFER = "ANTTOOLBOX_PREFER"
ENV_PROVIDERS = "ANTTOOLBOX_PROVIDERS"


@dataclass(frozen=True)
class ProviderPlan:
    """一次 provider 决策的全部可见性。降级不是静默的：`fell_back` 与 `reasons` 必须被带上。"""

    prefer: str
    tier: str                      # gpu / cpu / none
    chosen: tuple[str, ...]
    available: tuple[str, ...] = ()
    requested: tuple[str, ...] = ()
    fell_back: bool = False
    reasons: tuple[str, ...] = ()
    backend: str = "onnxruntime"
    backend_version: str | None = None

    def describe(self) -> dict:
        return {
            "prefer": self.prefer,
            "tier": self.tier,
            "providers": list(self.chosen),
            "available": list(self.available),
            "requested": list(self.requested),
            "fell_back": self.fell_back,
            "reasons": list(self.reasons),
            "backend": self.backend,
            "backend_version": self.backend_version,
        }


def _normalize_prefers(prefer: str | None) -> tuple[str, tuple[str, ...], str]:
    """prefer → (生效值, 显式 provider 列表, 档位)。

    接受：`cpu` / `gpu` / `auto`（gpu 可用则 gpu，否则 cpu）/ 具体 EP 名逗号分隔。
    """
    raw = (prefer or os.environ.get(ENV_PREFER) or os.environ.get(ENV_PROVIDERS)
           or DEFAULT_PREFER).strip()
    parts = tuple(p.strip() for p in raw.split(",") if p.strip())
    named = tuple(p for p in parts if p.lower() not in {"cpu", "gpu", "auto"})
    tier_word = next((p.lower() for p in parts if p.lower() in {"cpu", "gpu", "auto"}), None)
    if named:
        return (",".join(named), named, "explicit")
    tier_word = tier_word or "cpu"
    return (tier_word, (), tier_word)


def detect_providers(prefer: str | None = None, *, ort_module=None) -> ProviderPlan:
    """探测可用后端与 provider，**任何异常都只降级、不抛出**。"""
    eff, requested, tier_word = _normalize_prefers(prefer)
    reasons: list[str] = []

    if ort_module is None:
        try:
            import onnxruntime as ort_module          # 探测失败也得给出人话，不能崩
        except Exception as ex:                        # noqa: BLE001 - 后端缺席是常态而非 bug
            return ProviderPlan(prefer=eff, tier="none", chosen=(), backend="onnxruntime",
                                requested=requested, fell_back=True,
                                reasons=(f"onnxruntime 不可用：{type(ex).__name__}: {ex}；"
                                         "该能力本次不可用，但内核不会因此崩溃",))

    available = tuple(p for p in ort_module.get_available_providers())
    usable = tuple(p for p in available if p not in CLOUD_PROVIDERS)
    blocked = tuple(p for p in available if p in CLOUD_PROVIDERS)
    if blocked:
        reasons.append(f"已屏蔽云端 provider（禁止外发）：{', '.join(blocked)}")

    accel = tuple(p for p in usable if p in ACCEL_PROVIDERS)
    if tier_word == "cpu":
        chosen = ((_CPU,) if _CPU in usable else ())
        if not chosen:
            reasons.append("CPU EP 不在可用列表里，退回空 provider 让 onnxruntime 自行决定")
    elif tier_word in ("gpu", "auto"):
        if accel:
            chosen = accel + ((_CPU,) if _CPU in usable else ())
            if tier_word == "auto":
                reasons.append(f"auto：探测到硬件加速 {accel[0]}，走 GPU 档")
        else:
            chosen = ((_CPU,) if _CPU in usable else ())
            reasons.append("请求 GPU 档但本机没有硬件加速 EP（无独显），已降级到 CPU"
                           " —— 功能仍可用，只是更慢（§6.5 降级档）")
    else:
        explicit = tuple(p for p in requested if p in usable)
        dropped = tuple(p for p in requested if p not in usable)
        if dropped:
            reasons.append(f"请求的 EP 本机没有，已忽略：{', '.join(dropped)}")
        chosen = explicit + ((_CPU,) if _CPU in usable and _CPU not in explicit else ())

    return ProviderPlan(
        prefer=eff,
        tier="gpu" if any(p in ACCEL_PROVIDERS for p in chosen) else "cpu",
        chosen=tuple(chosen), available=available, requested=requested,
        fell_back=bool(reasons), reasons=tuple(reasons),
        backend_version=getattr(ort_module, "__version__", None),
    )


@dataclass
class SessionInfo:
    kind: str                       # model / algorithm
    weight: str | None
    backend: str
    ready: bool
    detail: str
    plan: ProviderPlan | None = None
    inputs: tuple[tuple[str, tuple[int, ...], str], ...] = ()
    outputs: tuple[tuple[str, tuple[int, ...], str], ...] = ()
    extra: dict = field(default_factory=dict)

    def describe(self) -> dict:
        return {"kind": self.kind, "weight": self.weight, "backend": self.backend,
                "ready": self.ready, "detail": self.detail,
                "provider": self.plan.describe() if self.plan else None,
                "inputs": [list(i) for i in self.inputs],
                "outputs": [list(o) for o in self.outputs],
                "cache": dict(self.extra)}


_SESSIONS: dict[str, object] = {}


def cache_info() -> dict:
    """会话缓存是 idphoto 既有行为（同一份 224MB 权重重复加载会把内存峰值顶穿 §6.5）。"""
    return {k: type(v).__name__ for k, v in _SESSIONS.items()}


def reset_cache() -> None:
    _SESSIONS.clear()


class WeightMissing(FileNotFoundError):
    """权重不在位。带上「放哪儿」的候选路径，而不是只说一句找不到。"""

    def __init__(self, name: str, candidates: list[str], why: str = ""):
        self.name, self.candidates, self.why = name, candidates, why
        super().__init__(f"缺少权重文件 {name}。把文件放到以下任一位置后重试："
                         f"{' 或  '.join(candidates)}{('（' + why + '）') if why else ''}")


class InferenceSession:
    """一条封装：numpy 进、numpy 出，provider 决策与降级情况全程可见。"""

    def __init__(self, info: SessionInfo, engine=None):
        self.info = info
        self._engine = engine

    @property
    def ready(self) -> bool:
        return self.info.ready

    @property
    def provider(self) -> ProviderPlan | None:
        return self.info.plan

    @property
    def input_names(self) -> tuple[str, ...]:
        return tuple(i[0] for i in self.info.inputs)

    @property
    def output_names(self) -> tuple[str, ...]:
        return tuple(o[0] for o in self.info.outputs)

    def run(self, feeds):
        if not self.ready:
            raise WeightMissing(self.info.weight or "?", self.info.detail.split(" 或  "),
                                self.info.extra.get("why", ""))
        return self._engine(feeds)

    def describe(self) -> dict:
        return self.info.describe()


def open_model(weight: str | os.PathLike, *, module: str | None = None,
               prefer: str | None = None, cache: bool = True,
               sess_options=None) -> InferenceSession:
    """打开一个权重。权重缺席时返回 `ready=False` 的会话而**不抛异常**，
    这样 `cli status` 能如实地把「缺哪个、放哪儿」讲出来（idphoto 自检工单的教训）。
    真正 `run()` 才报错，报错文案里带放置位置。
    """
    name = str(weight)
    plan = detect_providers(prefer)
    path = paths.weight_path(Path_(name).name, module) if not Path(name).is_absolute() \
        else (Path(name) if Path(name).is_file() else None)

    if path is None:
        why = _why_for(name, module)
        cands = [str(p) for p in paths.weight_candidates(Path_(name).name, module)][:2]
        return InferenceSession(SessionInfo(
            kind="model", weight=name, backend="onnxruntime", ready=False,
            detail=" 或  ".join(cands), plan=plan,
            extra={"why": why, "reason": "权重不在位"},
        ))

    key = f"{path}|{plan.chosen}"
    if cache and key in _SESSIONS:
        return _SESSIONS[key]                                  # 缓存命中：不重复加载权重

    try:
        import onnxruntime as ort
    except Exception as ex:                                    # noqa: BLE001
        return InferenceSession(SessionInfo(
            kind="model", weight=name, backend="onnxruntime", ready=False,
            detail=f"onnxruntime 不可用：{type(ex).__name__}: {ex}", plan=plan))

    try:
        ort_sess = ort.InferenceSession(str(path), sess_options=sess_options,
                                        providers=list(plan.chosen) or None)
    except Exception as ex:                                    # noqa: BLE001
        # 带 GPU provider 加载失败（驱动缺失、显存不足）必须自动回退 CPU，
        # 而且回退这件事要写在 plan.reasons 里被看见，不能静默。
        fb = detect_providers("cpu")
        if plan.tier != "cpu":
            fb = ProviderPlan(**{**dataclasses_asdict(fb),
                                 "fell_back": True,
                                 "reasons": fb.reasons +
                                 (f"按 {plan.chosen} 加载失败（{type(ex).__name__}: {ex}），已回退 CPU",)})
        try:
            ort_sess = ort.InferenceSession(str(path), sess_options=sess_options,
                                            providers=list(fb.chosen) or None)
        except Exception as ex2:                               # noqa: BLE001
            return InferenceSession(SessionInfo(
                kind="model", weight=name, backend="onnxruntime", ready=False,
                detail=f"会话创建失败：{type(ex2).__name__}: {ex2}", plan=fb))
        plan = fb

    io = tuple([(i.name, tuple(int(x) if isinstance(x, int) else -1 for x in i.shape),
                 _dt(i.type)) for i in ort_sess.get_inputs()])
    oo = tuple([(o.name, tuple(int(x) if isinstance(x, int) else -1 for x in o.shape),
                 _dt(o.type)) for o in ort_sess.get_outputs()])

    def _run(feeds, _s=ort_sess, _io=io):
        if isinstance(feeds, dict):
            feeds = {k: np.asarray(v) for k, v in feeds.items()}
            return _s.run(None, feeds)
        ordered = {i.name: np.asarray(v) for i, v in zip(_io, feeds)}
        return _s.run(None, ordered)

    sess = InferenceSession(SessionInfo(
        kind="model", weight=str(path), backend="onnxruntime", ready=True,
        detail=str(path), plan=plan, inputs=io, outputs=oo,
        extra={"cached": cache, "cache_keys": len(_SESSIONS) + 1}), _run)
    if cache:
        _SESSIONS[key] = sess
    return sess


def open_algorithm(fn: Callable[..., object], *, name: str = "pure",
                   inputs: tuple[str, ...] = ("src",), outputs: tuple[str, ...] = ("dst",)) -> InferenceSession:
    """纯算法（OpenCV/NumPy）也走同一个形状：§6.8 里「判定 + 增强」这一环不需要模型。"""
    io = tuple((n, (), "ndarray") for n in inputs)
    oo = tuple((n, (), "ndarray") for n in outputs)
    return InferenceSession(SessionInfo(kind="algorithm", weight=None, backend="pure",
                                        ready=True, detail=f"{name}()（本地纯算法，无模型）",
                                        plan=None, inputs=io, outputs=oo),
                            lambda feeds: _call_algo(fn, feeds))


def _call_algo(fn, feeds):
    if isinstance(feeds, dict):
        return [fn(**{k: np.asarray(v) for k, v in feeds.items()})]
    return [fn(*[np.asarray(v) for v in feeds])]


def dataclasses_asdict(obj) -> dict:
    import dataclasses
    return dataclasses.asdict(obj)


def _why_for(name: str, module: str | None) -> str:
    for m, rows in paths.EXPECTED_WEIGHTS.items():
        if module and m != module:
            continue
        for fname, why in rows:
            if fname.lower() == name.lower():
                return why
    return ""


def _dt(t: str) -> str:
    return t.replace("tensor(", "").replace(")", "").lower()


from pathlib import Path  # noqa: E402  （放在末尾：上面只用 Path/Path_ 两个符号，避免和 numpy 名字撞车）

Path_ = Path
