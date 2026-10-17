"""打印送印面：今天只做 **C-1 门禁**这一件真事，送印本身留给 M4/Windows。

C-1 是硬阻断，不是提示：任一页处于「需人工确认」或该页擦除质检不合格，打印入口必须被拦。
理由写在合同里 —— 打印出来的纸会交到家长手里，误擦掉的题干在纸上就是永久丢失。

所以这条能力**现在就返回 `PRINT_BLOCKED`**（而不是 not_implemented）：门禁判据先落地、
可测、页面可以据此把按钮真正 disable 掉；真正送印（`shared/printing.py` 那条 lp/CUPS 路）
要在 Windows 打包机上验，mac 测不到（§11），不在这里假装能跑。
"""

from kernel.api.errors import KernelError
from kernel.capabilities.registry import Registry

#: 队列里哪些状态算「没处理完」，见 web/src/lib/workbench.ts 的 QueueStatus 五态。
BLOCKING_STATUSES = frozenset({"needs_review", "processing", "pending", "failed"})


def blocking_pages(input: dict) -> list[dict]:
    """从送印请求里挑出拦门的页。`pages` 缺省就当整批还没导入 → 一样拦。"""
    pages = input.get("pages")
    if not isinstance(pages, list):
        return [{"index": None, "status": "unknown",
                 "why": "请求里没有 pages，无法证明每一页都确认过"}]
    out = []
    for i, p in enumerate(pages):
        if not isinstance(p, dict):
            out.append({"index": i, "status": "bad_page_shape", "why": "该页记录形状不对"})
            continue
        status = str(p.get("status") or "unknown")
        qc = p.get("erase_quality")
        if status in BLOCKING_STATUSES or (isinstance(qc, dict) and qc.get("passed") is False):
            out.append({"index": i, "status": status, "page": p.get("page"),
                        "why": "该页处于 " + ("擦除质检不合格" if isinstance(qc, dict) and
                                             qc.get("passed") is False else f"{status} 态")})
    return out


def submit(ctx, input: dict) -> dict:
    blocked = blocking_pages(input)
    if blocked:
        raise KernelError(
            "PRINT_BLOCKED",
            f"送印被门禁拦下：{len(blocked)} 页没处理完（C-1 是禁用按钮，不是提示）。"
            "把每一页确认到「已完成」再送印",
            retryable=False,
            status=200,                      # 业务域错误：走信封，别把响应体弄丢
            details={"blocked_pages": blocked[:20], "total_pages": len(input.get("pages") or []),
                     "product_action": "转人工处理，处理完自动解锁"})
    raise KernelError(
        "CAPABILITY_NOT_IMPLEMENTED",
        "所有页都已确认，但送印这一步今天不在 mac 上跑：真机打印链路（lp/CUPS、Windows 预设、"
        "拼版）要在 Windows 打包机上验（§11「mac 测不到，一律未验证」）。"
        "门禁判据已经生效，缺的是输出端接线",
        retryable=False,
        details={"gate": "passed", "next": "M4 / Windows 分支"})


def register(reg: Registry) -> None:
    reg.add(name="toolbox.print.submit", version="1", module="print",
            title="送印（先只做 C-1 门禁）", handler=submit, weights=(),
            input={"pages": "[{page, status: 待处理|处理中|已完成|需人工确认|失败, "
                            "erase_quality:{passed}}]"},
            note="门禁已生效；真送印待 Windows 验证")
