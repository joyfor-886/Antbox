"""能力登记表与分发（合同 §4.1：能力名是 **`name@version`** 形态，不是权限名的点分形态）。

为什么要 `@version`：Antot 侧 `CapabilityRegistry.cs:23-25,48-60` 的既有形态就带版本，
M4 宿主 `POST /api/v1/tasks` 会照这个形状广播与转发，门禁只放行广播过的引用
（`DesktopCapabilityGate.cs:92-120`）。这里今天不自创「无版本」的调用形状，
否则 M4 要同时改宿主和页面两处。

三条约束（§4.2「可被 Bridge 广播与转发」的形状）：
* **无状态**：一次请求一次能力，不依赖会话；图片只认 `sha256:` 句柄。
* **单请求单能力**：不在服务端串流水线；编排是页面/M0 的事。
* **不依赖页面持有密钥**：所以没有任何「签名参数」出现在 input 里。

未接线的桩（imagefix）也**必须登记**，这样 `/api/status` 能如实显示「注册了但没实现」，
比让页面拿到 `capability_not_registered` 更诚实 —— 另一条泳道正在写
`kernel/engine/imagefix/geometry.py`，函数签名由主线定，这里只留接线位。
"""

from __future__ import annotations

import os
import threading
from dataclasses import dataclass, field
from typing import Callable

from kernel.api.errors import KernelError

REF_SEP = "@"

#: 重型能力（推理 / 大图编解码）的全局并发闸：防止多工作面同时轰炸把门店弱机打爆。
MAX_CONCURRENT_TASKS = max(1, int(os.environ.get("ANTTOOLBOX_MAX_CONCURRENT_TASKS") or 2))
TASK_ACQUIRE_TIMEOUT_SECONDS = float(os.environ.get("ANTTOOLBOX_TASK_TIMEOUT") or 120.0)
_TASK_SEM = threading.BoundedSemaphore(MAX_CONCURRENT_TASKS)


@dataclass
class Capability:
    name: str                      # 点分名，如 toolbox.idphoto.detect_face
    version: str                   # "1"
    title: str
    module: str                    # idphoto / imagefix / print / kernel
    handler: Callable | None = None
    weights: tuple[str, ...] = ()  # 需要的权重文件名（交给 shared.paths 查，别在这拼路径）
    # ready / partial / not_implemented
    #   ready           内核+契约都齐，可交付
    #   partial         内核已接线、可调，但交付标准（如 C-2 的配套控件）未集齐 → **不算可交付**
    #   not_implemented 桩，调用直接回 CAPABILITY_NOT_IMPLEMENTED
    state: str = "ready"
    note: str = ""
    input_shape: dict = field(default_factory=dict)

    @property
    def ref(self) -> str:
        return f"{self.name}{REF_SEP}{self.version}"

    def describe(self) -> dict:
        return {"ref": self.ref, "name": self.name, "version": self.version,
                "module": self.module, "title": self.title, "state": self.state,
                "weights": list(self.weights), "note": self.note,
                "input": self.input_shape}


class Registry:
    def __init__(self):
        self._by_ref: dict[str, Capability] = {}

    def register(self, cap: Capability) -> Capability:
        if cap.ref in self._by_ref:
            raise KernelError("INTERNAL_ERROR",
                              f"能力重复登记：{cap.ref}", details={"ref": cap.ref})
        self._by_ref[cap.ref] = cap
        return cap

    def add(self, *, name: str, version: str = "1", title: str = "", module: str = "",
            handler: Callable | None = None, weights: tuple[str, ...] = (),
            state: str = "ready", note: str = "", input: dict | None = None) -> Capability:
        return self.register(Capability(name=name, version=version, title=title, module=module,
                                        handler=handler, weights=weights, state=state,
                                        note=note, input_shape=dict(input or {})))

    # ── 解析与查找 ─────────────────────────────────────────────────────────
    def split_ref(self, ref) -> tuple[str, str | None]:
        """`toolbox.idphoto.matting@1` → (name, "1")；没带版本 → (name, None)。

        页面传来的字符串完全不受我们控制（数字、None、整个对象都可能进来），
        所以这里**不假设它是 str**：非字符串归一成 `BAD_REQUEST`，
        不许漏出 `AttributeError` —— 那种栈在界面上只会显示成「程序坏了」。
        """
        if ref is None or not isinstance(ref, (str, int, float)):
            return "", None
        text = str(ref).strip()
        if REF_SEP not in text:
            return text, None
        name, _, version = text.rpartition(REF_SEP)
        return name.strip(), (version.strip() or None)

    def resolve(self, ref: str) -> tuple[Capability, str]:
        """按 `name@version` 找能力。返回 (能力, 解析说明)。

        没写版本时**只有在「该名字只有一个版本」时**才放行，并且把这条兜底回显在响应里；
        多个版本同时在册就必须点名 —— 静默挑一个会让页面拿到跟预期不同的算法档，
        比报错难查得多。
        """
        name, version = self.split_ref(ref)
        if not name:
            raise KernelError("BAD_REQUEST",
                              f"能力引用是空的：{ref!r}。形态应为 `name@version`，"
                              "例如 `toolbox.idphoto.detect_face@1`", retryable=False)
        if version:
            cap = self._by_ref.get(f"{name}{REF_SEP}{version}")
            if cap:
                return cap, f"精确匹配 {cap.ref}"
            if version in ("1", "1.0"):
                alt_ver = "1.0" if version == "1" else "1"
                alt_cap = self._by_ref.get(f"{name}{REF_SEP}{alt_ver}")
                if alt_cap:
                    return alt_cap, f"同主版本匹配 {alt_cap.ref}（请求 {ref}）"
            known = [c.ref for c in self.list() if c.name == name]
            if known:
                raise KernelError(
                    "CAPABILITY_NOT_REGISTERED",
                    f"没有 {ref!r} 这个版本。该能力在册的版本是：{', '.join(sorted(known))}",
                    retryable=False, details={"capability": ref, "available_versions": known})
            raise self._not_registered(ref)
        cands = [c for c in self._by_ref.values() if c.name == name]
        if len(cands) == 1:
            return cands[0], (f"未带版本，按在册唯一版本解析为 {cands[0].ref}"
                              "（合同 §4.1 要求调用方显式带 @version）")
        if len(cands) > 1:
            raise KernelError(
                "BAD_REQUEST",
                f"{name!r} 有多个在册版本 {sorted(c.ref for c in cands)}，"
                "请在调用里点名 `name@version`", retryable=False,
                details={"capability": ref})
        raise self._not_registered(ref)

    def _not_registered(self, ref: str) -> KernelError:
        return KernelError(
            "CAPABILITY_NOT_REGISTERED",
            f"内核没有登记能力 {ref!r}。已登记的有：{', '.join(sorted(c.ref for c in self.list()))}",
            retryable=False, details={"capability": ref,
                                      "registered": sorted(c.ref for c in self.list())})

    def list(self) -> list[Capability]:
        return sorted(self._by_ref.values(), key=lambda c: c.ref)

    def by_module(self, module: str) -> list[Capability]:
        return [c for c in self.list() if c.module == module]

    # ── 调用 ───────────────────────────────────────────────────────────────
    def invoke(self, ref: str, input, ctx) -> tuple[dict, str]:
        """分发一次调用。返回 (data, 解析说明)。业务失败以 `KernelError` 抛出，
        由 `kernel.api.handlers` 归一成信封 —— 这里不拼 HTTP，也不拼 JSON。"""
        cap, resolved = self.resolve(ref)
        if cap.state == "not_implemented":
            raise KernelError(
                "CAPABILITY_NOT_IMPLEMENTED",
                cap.note or f"{cap.ref} 尚未实现", retryable=False,
                details={"capability": cap.ref, "state": cap.state,
                         "wired_by": f"kernel/engine/{cap.module}/"})
        # partial 是「内核可用、但按交付标准未集齐」：这里**允许调用**（CLI/开发/单测要能测），
        # 但 /api/status 会如实标 partial，界面据此不得把整条工作流当可交付。
        # 不在这里拦，是因为拦截会让「能跑、只是缺 UI 配套」变成「内核也跑不了」，那是另一种谎。
        _check_weights(cap)
        if input is not None and not isinstance(input, dict):
            raise KernelError("BAD_REQUEST",
                              f"{cap.ref} 的 input 必须是对象（{{...}}），收到 "
                              f"{type(input).__name__}", retryable=False)
        if cap.handler is None:
            raise KernelError("CAPABILITY_NOT_IMPLEMENTED",
                              f"{cap.ref} 登记了但没有接线", retryable=False,
                              details={"capability": cap.ref})
        if cap.module == "kernel":
            return cap.handler(ctx, input or {}), resolved
        if not _TASK_SEM.acquire(timeout=TASK_ACQUIRE_TIMEOUT_SECONDS):
            raise KernelError(
                "SERVER_BUSY",
                "内核当前任务繁忙，请稍后重试",
                retryable=True,
                details={"capability": cap.ref, "max_concurrent_tasks": MAX_CONCURRENT_TASKS},
            )
        try:
            return cap.handler(ctx, input or {}), resolved
        finally:
            _TASK_SEM.release()


def _check_weights(cap: Capability) -> None:
    """进算法之前的前置检查：缺权重是**装机状态**不是故障，必须在这里就说清
    「缺哪个、放哪儿」。查找走 `shared.paths` 的三级链
    （models/<module> → models/ → 挂载目录 → ~/.u2net），这里不自己拼路径。"""
    if not cap.weights:
        return
    from kernel.shared import paths
    module = cap.module if cap.module in paths.MODULES else None
    missing = []
    for fname in cap.weights:
        if paths.weight_path(fname, module) is None:
            missing.append({"weight": fname,
                            "put_it_at": [str(p) for p in paths.weight_candidates(fname, module)]})
    if missing:
        first = missing[0]
        raise KernelError(
            "WEIGHT_MISSING",
            f"{cap.ref} 需要的权重不在位：{first['weight']}。放到以下任一位置后重试："
            f"{' 或  '.join(first['put_it_at'])}（权重外置，不需要重新打包）",
            retryable=False, details={"capability": cap.ref, "missing": missing})
