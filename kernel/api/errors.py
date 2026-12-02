"""错误码纪律（ANTBOX.md §4.4）：**「算法判不出来」和「程序坏了」必须是两个码**。

产品动作完全不同：前者是「提示重拍 / 转人工确认」，后者才是报错。混在一起用
`INTERNAL_ERROR` 兜底，店员就会把一张拍糊的试卷当成「软件坏了」重启三次。

因此每个码都带一个**域（domain）**，域决定 UI 怎么渲染、能不能重试：

    algorithm  算法判不出来 → 转人工 / 提示重拍，重试无意义（NEEDS_REVIEW / EDGE_NOT_FOUND）
    setup      装机缺东西   → 给「缺哪个、放哪儿」，重试无意义（WEIGHT_MISSING / DEPENDENCY_MISSING）
    runtime    运行档降级   → 可见但**不是错误**（PROVIDER_FALLBACK）
    policy     合同门禁     → 硬阻断，必须人工处理完才解锁（PRINT_BLOCKED）
    transport  传输/请求形状 → 页面自己拼错了，改调用方（BAD_REQUEST / PAYLOAD_TOO_LARGE / NOT_FOUND）
    internal   程序坏了      → 才该报错、才该带栈（INTERNAL_ERROR）

`kernel-client.ts:28-37` 那份 `KernelErrorCode` 是它自己列的**小写**语义子集
（`weight_missing` / `needs_review` …）。线上仍以大写码为准（合同 §4.4 给的就是大写形态，
Antot 侧能力名同理），所以这里同时输出两个字段：`code`（大写、机器判据）与
`code_alias`（小写、正好对上 TS 那个联合类型的字面量），TS 侧 `code: KernelErrorCode | string`
两种都能收下，不必为对齐而改对方文件。
"""

import traceback

# ── 域 ──────────────────────────────────────────────────────────────────────
DOMAINS = ("algorithm", "setup", "runtime", "policy", "transport", "internal")

# 合同 §4.4 点名的五个码必须都在，缺一个就是没照合同写。
CONTRACT_CODES = ("EDGE_NOT_FOUND", "NEEDS_REVIEW", "WEIGHT_MISSING",
                  "PROVIDER_FALLBACK", "PRINT_BLOCKED")

ERROR_DOMAIN: dict[str, str] = {
    # algorithm：判定层面给不出可信结论
    "EDGE_NOT_FOUND": "algorithm",
    "NEEDS_REVIEW": "algorithm",
    "FACE_NOT_FOUND": "algorithm",
    "PERSON_NOT_FOUND": "algorithm",
    "IMAGE_UNREADABLE": "algorithm",
    "IMAGE_TOO_LARGE": "algorithm",
    # setup：装机状态，不是故障（idphoto 的 --selftest 曾把它上报成工单，别再犯）
    "WEIGHT_MISSING": "setup",
    "DEPENDENCY_MISSING": "setup",
    # runtime：降级可见但非错误
    "PROVIDER_FALLBACK": "runtime",
    "SERVER_BUSY": "runtime",
    # AI 推理没跑成（可改用普通涂抹擦除）：可见的降级，不该按「程序坏了」上报
    "INFER_FAILED": "runtime",
    # policy：C-1 打印门禁
    "PRINT_BLOCKED": "policy",
    # transport：请求本身不对
    "BAD_REQUEST": "transport",
    "NOT_FOUND": "transport",
    "HANDLE_NOT_FOUND": "transport",
    "METHOD_NOT_ALLOWED": "transport",
    "PAYLOAD_TOO_LARGE": "transport",
    "UNSUPPORTED_MEDIA_TYPE": "transport",
    "CAPABILITY_NOT_REGISTERED": "transport",
    "CAPABILITY_NOT_IMPLEMENTED": "transport",
    "ORIGIN_DENIED": "transport",
    # internal：程序坏了
    "INTERNAL_ERROR": "internal",
    "BIND_FAILED": "internal",
}

# 哪些码重试有意义：只有 runtime / internal / 传输里的 413（压缩后再传）。
RETRYABLE = {"PROVIDER_FALLBACK", "SERVER_BUSY", "INTERNAL_ERROR", "BIND_FAILED", "PAYLOAD_TOO_LARGE"}

# 大写码 → TS 联合类型里那串小写字面量（对得上的才给，对不上就 null）
ALIAS = {
    "WEIGHT_MISSING": "weight_missing",
    "NEEDS_REVIEW": "needs_review",
    "PROVIDER_FALLBACK": "provider_fallback",
    "INFER_FAILED": "provider_fallback",
    "SERVER_BUSY": "unknown",
    "PRINT_BLOCKED": "print_blocked",
    "CAPABILITY_NOT_REGISTERED": "capability_not_registered",
    "BAD_REQUEST": "bad_request",
    "INTERNAL_ERROR": "unknown",
    "PAYLOAD_TOO_LARGE": "bad_request",
    "NOT_FOUND": "bad_request",
}

# HTTP 状态码建议值。**业务域（algorithm/setup/runtime/policy）一律 200**，
# 见 kernel/api/__init__.py 第 3 条：非 2xx 会被 kernel-client 丢掉响应体。
HTTP_STATUS = {
    "BAD_REQUEST": 400,
    "NOT_FOUND": 404,
    "METHOD_NOT_ALLOWED": 405,
    "ORIGIN_DENIED": 403,
    "UNSUPPORTED_MEDIA_TYPE": 415,
    "PAYLOAD_TOO_LARGE": 413,
    "HANDLE_NOT_FOUND": 200,            # 业务信封：句柄过期/没传过，页面必须看见「重新上传即可」
    "CAPABILITY_NOT_REGISTERED": 200,   # 业务信封：未登记也是「页面能看懂的失败」
    "CAPABILITY_NOT_IMPLEMENTED": 200,
    "INTERNAL_ERROR": 500,
}


def domain_of(code: str) -> str:
    return ERROR_DOMAIN.get(code, "internal")


class KernelError(Exception):
    """一条带域的错误。`as_failure()` 出来就是 kernel-client 要的 `KernelFailure` 形状。"""

    def __init__(self, code: str, message: str, *, retryable: bool | None = None,
                 status: int | None = None, details: dict | None = None):
        self.code = code
        self.message = message
        self.domain = domain_of(code)
        self.retryable = RETRYABLE.__contains__(code) if retryable is None else retryable
        self.status = HTTP_STATUS.get(code, 200) if status is None else status
        self.details = dict(details or {})
        super().__init__(message)

    def as_failure(self) -> dict:
        out = {"code": self.code, "code_alias": ALIAS.get(self.code), "domain": self.domain,
               "retryable": bool(self.retryable), "message": self.message,
               **self.details}
        return out

    def as_envelope(self) -> dict:
        return {"ok": False, "error": self.as_failure()}

    @classmethod
    def from_exception(cls, ex: Exception) -> "KernelError":
        """把底座与算法层已经定义好的异常归一成带域错误 —— 别在能力层重抄一遍判据。"""
        from kernel.shared import imageio, inference

        if isinstance(ex, KernelError):
            return ex
        if isinstance(ex, inference.WeightMissing):
            return cls("WEIGHT_MISSING", str(ex), retryable=False,
                       details={"weight": ex.name, "put_it_at": ex.candidates,
                                "why": getattr(ex, "why", "")})
        if isinstance(ex, imageio.ImageReadError):
            return _from_image_read(ex)
        if isinstance(ex, ImportError):
            # 缺可选依赖是装机问题（setup），不是「程序坏了」——给「装哪个」而不是栈。
            return cls("DEPENDENCY_MISSING", f"缺少可选依赖：{ex.name or ex}", retryable=False,
                       details={"hint": str(ex)})
        # KeyError 多半是内核自己的字典访问写错，不该伪装成「调用方拼错」——让它落 INTERNAL。
        if isinstance(ex, (ValueError, TypeError)):
            return cls("BAD_REQUEST", f"入参不对：{type(ex).__name__}: {ex}", retryable=False)
        return cls("INTERNAL_ERROR", f"内核内部错误：{type(ex).__name__}: {ex}",
                   details={"traceback_last_line": traceback.format_exc(limit=1).strip().splitlines()[-1:]})


def _from_image_read(ex) -> "KernelError":
    """`imageio.ImageReadError` 的四个 code 已经分好域，这里只做映射不做翻译。"""
    if ex.code == "missing_dependency":
        return KernelError("DEPENDENCY_MISSING", ex.message, retryable=False,
                           details={"hint": ex.message})
    if ex.code == "too_large":
        return KernelError("IMAGE_TOO_LARGE", ex.message, retryable=False,
                           details={"path": ex.path})
    if ex.code == "not_found":
        return KernelError("BAD_REQUEST", ex.message, retryable=False, details={"path": ex.path})
    return KernelError("IMAGE_UNREADABLE", ex.message, retryable=False,
                       details={"path": ex.path, "reason": ex.code})


def ok(data, **extra) -> dict:
    """成功信封。`data` 里不要塞大图（合同：传引用不传内联）。"""
    return {"ok": True, "data": data, **extra}


def fail(err: KernelError | Exception) -> dict:
    return (err if isinstance(err, KernelError) else KernelError.from_exception(err)).as_envelope()


def warn(code: str, message: str, **details) -> dict:
    """一条非致命提示（典型：`PROVIDER_FALLBACK`）。降级「可见但非错误」就走这里，
    跟着成功结果一起回，不占用 ok 字段。"""
    return {"code": code, "code_alias": ALIAS.get(code), "domain": domain_of(code),
            "message": message, **details}
