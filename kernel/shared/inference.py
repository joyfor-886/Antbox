"""与后端无关的推理会话封装（§6.1「推理后端不设限」，改造自 idphoto `matting._ort`）。

三条对外形状：

    plan = detect_providers()                            # 只探测，不加载任何模型
    sess = open_model("modnet.onnx", module="idphoto")   # 权重文件名 + 模块，位置由 shared.paths 定
    outs = sess.run({sess.input_names[0]: x})            # numpy 进 / numpy 出，后端不可见

接口刻意不长成 onnxruntime 专属：`open_algorithm()` 把一段纯 OpenCV 管线包成同一个形状
（§6.8 明确「彩色/黑白判定 + 增强」这一环不需要模型），imagefix 将来接 NCNN·TFLite 时
只换 `open_model` 内部的分派，调用方一行不改。**但也没有为此铺一套抽象层矩阵** ——
一条封装 + 一个探测函数，多了就是债。
"""

import dataclasses
import os
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

import numpy as np

from kernel.shared import paths

# idphoto 的 matting.py 把 providers=["CPUExecutionProvider"] 写死在代码里（基线 meta
# 里也原话记着这句话）。这里改成「显式默认 + 可覆盖 + 探测失败自动回退」，
# **默认仍是 cpu**：M-1 的铁律是证件照零回归，基线哈希就是在 CPU 档录的，
# 默认自动上 GPU 会让「逐位相等」这条判据当场失效。GPU 档由调用方显式请求，
# 或用 ANTTOOLBOX_PREFER=gpu 放开。别把这个默认手滑改回 auto。
DEFAULT_PREFER = "cpu"

# Azure EP 会真的去调云端推理：按次计费 + 学生试卷外发，§6.4 与 §6.7 双重禁止。
# 就算 onnxruntime 把它列进 available 也永不入选（本机 1.31 就默认列了它）。
CLOUD_PROVIDERS = frozenset({"AzureExecutionProvider", "AzureRtExecutionProvider"})

# 「有独显」的可执行判据：出现任一硬件加速 EP 即算 GPU 档可用。
# DirectML 是 Windows 独显/集显的主路，CUDA·TensorRT 是 NVIDIA，MIGraphX 是 AMD。
ACCEL_PROVIDERS = (
    "TensorrtExecutionProvider", "CUDAExecutionProvider", "DmlExecutionProvider",
    "QNNExecutionProvider", "CoreMLExecutionProvider", "ROCmExecutionProvider",
    "MIGraphXExecutionProvider",
)

CPU_EP = "CPUExecutionProvider"

ENV_PREFER = "ANTTOOLBOX_PREFER"
ENV_PROVIDERS = "ANTTOOLBOX_PROVIDERS"


@dataclass(frozen=True)
class ProviderPlan:
    """一次 provider 决策的全部可见性。降级不许静默：`fell_back` 与 `reasons` 必须被带上。"""

    prefer: str
    tier: str                      # gpu / cpu / none
    chosen: tuple[str, ...]
    available: tuple[str, ...] = ()
    requested: tuple[str, ...] = ()
    fell_back: bool = False
    # `reasons` 是给人看的全部说明（含"已屏蔽云端 EP"这类**正常**信息），
    # `downgrades` 只放**真的降了档**的原因。旧实现拿 reasons 直接当降级依据，
    # 结果装了 onnxruntime 1.31（默认列 AzureEP）的机器上每次都是 fell_back=True，
    # /api/status 出现「ok、无 problems、却已降级」的自相矛盾。
    reasons: tuple[str, ...] = ()
    downgrades: tuple[str, ...] = ()
    backend: str = "onnxruntime"
    backend_version: str | None = None

    def describe(self) -> dict:
        return {"prefer": self.prefer, "tier": self.tier, "providers": list(self.chosen),
                "available": list(self.available), "requested": list(self.requested),
                "fell_back": self.fell_back, "reasons": list(self.reasons),
                "downgrades": list(self.downgrades),
                "backend": self.backend, "backend_version": self.backend_version}


_TIER_WORDS = ("cpu", "gpu", "auto")


def _resolve_prefer(prefer: str | None) -> tuple[str, tuple[str, ...], str]:
    """prefer → (生效值, 显式 EP 列表, 档位词)。接受 cpu / gpu / auto / 具体 EP 名逗号分隔。

    EP 名区分大小写（onnxruntime 认的是 `CUDAExecutionProvider` 这个原样字符串），
    所以只对档位词做小写归一，绝不能把整串 lower() —— 否则点名的 EP 永远匹配不上。
    """
    raw = (prefer or os.environ.get(ENV_PREFER) or os.environ.get(ENV_PROVIDERS)
           or DEFAULT_PREFER).strip()
    parts = tuple(p.strip() for p in raw.split(",") if p.strip())
    tier_words = {p.lower(): p for p in parts if p.lower() in _TIER_WORDS}
    named = tuple(p for p in parts if p not in tier_words.values())
    if named:
        return (",".join(named), named, "explicit")
    low = parts[0].lower() if parts else "cpu"
    return (low, (), low)


def detect_providers(prefer: str | None = None, *, ort_module=None) -> ProviderPlan:
    """探测后端与 provider。**任何异常都只降级、不抛出** —— 探测挂了不等于产品挂了。"""
    eff, requested, tier = _resolve_prefer(prefer)
    reasons: list[str] = []
    downgrades: list[str] = []

    if ort_module is None:
        try:
            import onnxruntime as ort_module          # noqa: N817
        except Exception as ex:                        # noqa: BLE001 - 后端缺席是状态，不是 bug
            msg = (f"onnxruntime 不可用（{type(ex).__name__}: {ex}）；"
                   "依赖模型的本次调用不可用，内核继续跑")
            return ProviderPlan(prefer=eff, tier="none", chosen=(), requested=requested,
                                fell_back=True, reasons=(msg,), downgrades=(msg,))

    try:
        available = tuple(ort_module.get_available_providers())
    except Exception as ex:                        # noqa: BLE001 - 探测本身会挂（EP 初始化崩）
        msg = (f"provider 探测失败（{type(ex).__name__}: {ex}）；"
               "已放弃自动选档，调用方需显式指定 provider")
        return ProviderPlan(prefer=eff, tier="none", chosen=(), requested=requested,
                            fell_back=True, reasons=(msg,), downgrades=(msg,))
    usable = tuple(p for p in available if p not in CLOUD_PROVIDERS)
    blocked = tuple(p for p in available if p in CLOUD_PROVIDERS)
    if blocked:
        # 只记进 reasons（正常的安全状态），不进 downgrades：屏蔽云端 EP 不是降级。
        reasons.append(f"已屏蔽云端 provider（产品路径禁止外发网络）：{', '.join(blocked)}")

    accel = tuple(p for p in usable if p in ACCEL_PROVIDERS)
    cpu_tail = (CPU_EP,) if CPU_EP in usable else ()

    if tier == "cpu":
        chosen = cpu_tail
        if not chosen:
            msg = "CPU EP 不在可用列表里，交给 onnxruntime 自选"
            reasons.append(msg)
            downgrades.append(msg)
    elif tier in ("gpu", "auto"):
        if accel:
            chosen = accel + tuple(p for p in cpu_tail if p not in accel)
            if tier == "auto":
                reasons.append(f"auto：探测到硬件加速 EP {accel[0]}，走 GPU 档")
        else:
            chosen = cpu_tail
            msg = ("请求 GPU 档但本机没有硬件加速 EP（无独显），已自动降级到 CPU "
                   "—— 功能仍可用只是更慢（§6.5 降级档 / §6.8 下限档）")
            reasons.append(msg)
            downgrades.append(msg)
    else:  # explicit：只认调用方点名的 EP，本机没有的就丢掉并说明，最后兜一层 CPU
        hit = tuple(p for p in requested if p in usable)
        gone = tuple(p for p in requested if p not in usable)
        if gone:
            msg = f"点名的 provider 本机没有，已忽略：{', '.join(gone)}"
            reasons.append(msg)
            downgrades.append(msg)
        chosen = hit + tuple(p for p in cpu_tail if p not in hit)
        if not hit and tier == "explicit":
            msg = "没有可用 provider，已降级为 CPU；结果与 GPU 档不保证逐位一致"
            reasons.append(msg)
            downgrades.append(msg)

    return ProviderPlan(prefer=eff, requested=requested, available=available,
                        chosen=tuple(chosen), reasons=tuple(reasons),
                        downgrades=tuple(downgrades), fell_back=bool(downgrades),
                        tier="gpu" if any(p in ACCEL_PROVIDERS for p in chosen) else
                             ("cpu" if chosen else "none"),
                        backend_version=getattr(ort_module, "__version__", None))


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


_SESSIONS: dict[str, "InferenceSession"] = {}
_SESSIONS_LOCK = threading.Lock()


def cache_info() -> list[str]:
    """会话缓存是 idphoto 既有行为，别丢：BiRefNet 224MB 重复加载会直接把内存峰值顶穿 §6.5。"""
    with _SESSIONS_LOCK:
        return sorted(_SESSIONS)


def reset_cache() -> None:
    with _SESSIONS_LOCK:
        _SESSIONS.clear()


# 各引擎自持的会话/模型缓存（idphoto._ONNX_SESSIONS、geometry 的 UVDoc/网格、
# matting 的 rembg/ORT……）在 import 时把「清空函数」注册到这里。
# 卸载/覆盖模型前必须统一失效：Windows 上 ORT 会话仍持有 .onnx 时，
# rmtree / os.replace 会抛 PermissionError（500），顺序反了卸载必挂。
_RESETTERS: list = []


def register_cache_reset(fn) -> None:
    if fn not in _RESETTERS:
        _RESETTERS.append(fn)


def reset_all_caches() -> None:
    """清空本模块会话缓存，再下发到每个注册过的引擎缓存。"""
    reset_cache()
    for fn in list(_RESETTERS):
        try:
            fn()
        except Exception:  # noqa: BLE001 - 缓存清理失败不该挡住卸载本身
            pass


class WeightMissing(FileNotFoundError):
    """权重不在位。文案里必须带上「放哪儿」，让门店照着补文件就能跑。"""

    def __init__(self, name: str, candidates: list[str], why: str = ""):
        self.name, self.candidates, self.why = name, candidates, why
        super().__init__(
            f"缺少权重文件 {name}（不是异常故障，是没放文件）。放到以下任一位置后重试："
            f"{' 或  '.join(candidates)}" + (f"。用途：{why}" if why else ""))


class InferenceSession:
    """一条封装：numpy 进、numpy 出；provider 决策与降级情况全程可见。"""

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
            raise WeightMissing(self.info.weight or "?",
                                self.info.detail.split(" 或  "),
                                self.info.extra.get("why", ""))
        return self._engine(feeds)

    def describe(self) -> dict:
        return self.info.describe()


def _resolve_weight(weight, module: str | None) -> tuple[Path | None, str]:
    """权重定位：绝对路径直接用，裸文件名交给 paths 的查找链。缺文件不抛异常。"""
    s = str(weight)
    p = Path(s)
    if p.is_absolute():
        return (p, p.name) if p.is_file() else (None, p.name)
    if p.suffix:
        return paths.weight_path(p.name, module), p.name
    # 没有扩展名时按模型 key 处理（沿用 idphoto `matting.weight_path` 的 key 语义）
    for ext in (".onnx", ".tflite", ".ngc", ".bin"):
        found = paths.weight_path(f"{p.name}{ext}", module)
        if found:
            return found, found.name
    return None, p.name


def open_model(weight, *, module: str | None = None, prefer: str | None = None,
               cache: bool = True, sess_options=None) -> InferenceSession:
    """打开一个权重。缺文件时返回 `ready=False` 的会话而**不抛异常**，好让
    `cli status` 如实报告「缺哪个、放哪儿」；真正 `run()` 才报错。
    """
    plan = detect_providers(prefer)
    path, name = _resolve_weight(weight, module)

    if path is None:
        cands = [str(c) for c in paths.weight_candidates(
            name if Path(name).suffix else f"{name}.onnx", module)][:2]
        return InferenceSession(SessionInfo(
            kind="model", weight=name, backend="onnxruntime", ready=False,
            detail=" 或  ".join(cands), plan=plan,
            extra={"why": _why_for(name, module), "reason": "权重不在位"}))

    key = f"{path}|{','.join(plan.chosen)}"

    def _build_session() -> InferenceSession:
        nonlocal plan
        try:
            import onnxruntime as ort                  # noqa: N813
        except Exception as ex:                        # noqa: BLE001
            return InferenceSession(SessionInfo(kind="model", weight=str(path), ready=False,
                                                backend="onnxruntime",
                                                detail=f"onnxruntime 不可用：{type(ex).__name__}: {ex}",
                                                plan=plan))

        def _new(p: ProviderPlan):
            # 绝不给 onnxruntime 传 None 让它自选：在某些构建里自选会落到
            # AzureExecutionProvider（云端）。chosen 为空时显式锁 CPU；CPU 不可用
            # 就该失败，而不是悄悄改用云端。
            return ort.InferenceSession(str(path), sess_options=sess_options,
                                        providers=list(p.chosen) or [CPU_EP])

        try:
            raw = _new(plan)
        except Exception as ex:                        # noqa: BLE001
            # 按 GPU EP 建会话失败（驱动缺失/显存不足）必须自动回退 CPU，
            # 且「回退过」这件事留在 plan.reasons 里可见，不许静默换档。
            fb = detect_providers("cpu")
            msg = (f"按 {plan.chosen or ('（无）',)} 建会话失败"
                   f"（{type(ex).__name__}: {ex}），已回退 CPU 档")
            plan = dataclasses.replace(
                fb, fell_back=True,
                reasons=fb.reasons + (msg,),
                downgrades=fb.downgrades + (msg,))
            try:
                raw = _new(plan)
            except Exception as ex2:                   # noqa: BLE001
                return InferenceSession(SessionInfo(kind="model", weight=str(path), ready=False,
                                                    backend="onnxruntime",
                                                    detail=f"会话创建失败：{type(ex2).__name__}: {ex2}",
                                                    plan=plan))

        io = tuple((i.name, tuple(int(x) if isinstance(x, int) else -1 for x in i.shape),
                    _dtype(i.type)) for i in raw.get_inputs())
        oo = tuple((o.name, tuple(int(x) if isinstance(x, int) else -1 for x in o.shape),
                    _dtype(o.type)) for o in raw.get_outputs())

        def _run(feeds, _s=raw, _io=io):
            if isinstance(feeds, dict):
                return _s.run(None, {k: np.asarray(v) for k, v in feeds.items()})
            return _s.run(None, {i.name: np.asarray(v) for i, v in zip(_io, feeds)})

        return InferenceSession(SessionInfo(
            kind="model", weight=str(path), backend="onnxruntime", ready=True, detail=str(path),
            plan=plan, inputs=io, outputs=oo,
            extra={"cached": cache, "sessions_cached": len(_SESSIONS) + (1 if cache else 0)}), _run)

    if not cache:
        return _build_session()
    # 双检锁：缓存命中不再排在别人 224MB 的建会话后面（原实现整段持锁一起等）。
    # 代价是同一权重并发首次加载可能瞬时双建（内存峰值 ×2），换来的是命中路径零等待；
    # 后完成者用 setdefault 落回同一个缓存项，行为与先到者一致。
    with _SESSIONS_LOCK:
        hit = _SESSIONS.get(key)
    if hit is not None:
        return hit
    sess = _build_session()
    if not sess.ready:
        return sess
    with _SESSIONS_LOCK:
        return _SESSIONS.setdefault(key, sess)


def open_algorithm(fn: Callable, *, name: str = "pure",
                   inputs: tuple[str, ...] = ("src",),
                   outputs: tuple[str, ...] = ("dst",)) -> InferenceSession:
    """纯算法（OpenCV/NumPy）与模型同形状，调用方无需知道这一环其实没模型。"""

    def _run(feeds):
        if isinstance(feeds, dict):
            return [fn(**{k: np.asarray(v) for k, v in feeds.items()})]
        return [fn(*[np.asarray(v) for v in feeds])]

    return InferenceSession(
        SessionInfo(kind="algorithm", weight=None, backend="pure", ready=True,
                    detail=f"{name}()（本地纯算法，无模型、无外发）", plan=None,
                    inputs=tuple((n, (), "ndarray") for n in inputs),
                    outputs=tuple((n, (), "ndarray") for n in outputs)), _run)


def _why_for(name: str, module: str | None) -> str:
    stem = Path(name).name.lower()
    for m, rows in paths.EXPECTED_WEIGHTS.items():
        if module and m != module:
            continue
        for fname, why in rows:
            if fname.lower() == stem or Path(fname).stem.lower() == stem:
                return why
    return ""


def _dtype(t: str) -> str:
    return t.replace("tensor(", "").replace(")", "").lower()


def status(prefer: str | None = None) -> dict:
    """给 CLI/宿主自检用：后端与 provider 的探测结果（含降级说明），不加载任何权重。"""
    plan = detect_providers(prefer)
    return {"plan": plan.describe(), "sessions_cached": cache_info(),
            "weights": paths.weights_status(),
            "default_prefer": DEFAULT_PREFER,
            "env_override": {ENV_PREFER: os.environ.get(ENV_PREFER),
                             ENV_PROVIDERS: os.environ.get(ENV_PROVIDERS)}}
