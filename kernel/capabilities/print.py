"""打印送印面：C-1 提示（2026-10-18 改判），送印本身留给 M4/Windows。

C-1 已从硬阻断降级为提示：任一页处于「需人工确认」或该页擦除质检不合格，**不再拦**，
只在结果里带 warnings，打印页自行显示。理由：用户自治，入口和结果由店员决定。

所以这条能力**不再抛 `PRINT_BLOCKED`**。真正送印（`shared/printing.py` 那条 lp/CUPS 路）
要在 Windows 打包机上验，mac 测不到（§11）；今天仍返回 `CAPABILITY_NOT_IMPLEMENTED`，
但 details.gate = advisory，页面可以据此显示“可导出 PDF / 打印待真机”，而不是禁用入口。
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
    warnings = blocking_pages(input)
    pages = input.get("pages")
    total = len(pages) if isinstance(pages, list) else 0
    raise KernelError(
        "CAPABILITY_NOT_IMPLEMENTED",
        "送印链路今天不在 mac 上跑：真机打印链路（lp/CUPS、Windows 预设、拼版）要在 Windows "
        "打包机上验（§11「mac 测不到，一律未验证」）。C-1 已改为提示，未确认页不拦；"
        "页面仍可显示提示并让用户自行打印/导出。",
        retryable=False,
        details={"gate": "advisory", "warnings": warnings[:20], "total_pages": total,
                 "product_action": "提示未确认页；打印/导出入口保持可用",
                 "next": "M4 / Windows 分支；mac 先走 PDF 导出"})


def register(reg: Registry) -> None:
    reg.add(name="toolbox.print.submit", version="1", module="print",
            title="送印（C-1 提示；真送印待 Windows）", handler=submit, weights=(),
            input={"pages": "[{page, status: 待处理|处理中|已完成|需人工确认|失败, "
                            "erase_quality:{passed}}]"},
            note="C-1 已改为提示，不再阻断；真送印待 Windows 验证")
