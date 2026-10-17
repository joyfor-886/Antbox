"""试卷扫描能力：**先登记、后接线**，今天一律回 `CAPABILITY_NOT_IMPLEMENTED`。

为什么不干脆不注册：另一条泳道正在写 `kernel/engine/docscan/geometry.py`，
**函数签名归主线定**，这里替它实现等于制造一次冲突；但能力名与 `@version` 形态
归本合同（§4.1），M4 宿主按这个广播，所以名字必须先在册、状态必须如实标 `not_implemented` ——
`GET /api/status` 会显示「注册了但没实现」，页面也就不会把它当成「内核缺能力」去猜。

接线时要做的事写在每条的 `note` 里：把 handler 换成真实函数、补上权重清单、
把几何自检的疑点映射到 `NEEDS_REVIEW`，**不许硬给结果**（C-4 第 2 条）。
"""

from kernel.api.errors import ERROR_DOMAIN, KernelError
from kernel.capabilities.registry import Registry

WIRING = "kernel/engine/docscan/（另一条泳道在写，函数签名归主线定，这里只留接线位）"

# 找边失败的产品动作是「提示重拍 / 拖四角手柄」，不是报错。这里把映射函数先落好，
# 接线时直接用，避免每条能力各写一份文案（历史上 §4.4 的码就是这么散掉的）。
EDGE_MESSAGE = ("四角不可见或四边形退化：内核不猜裁切框（C-4 明写几何自检判疑一律转人工）。"
                "请重拍，或在页面上手动拖四个角")


def edge_not_found(detail: str = "", **details) -> KernelError:
    return KernelError("EDGE_NOT_FOUND",
                       EDGE_MESSAGE + (f"（{detail}）" if detail else ""),
                       retryable=False, details=details)


def needs_review(detail: str, **details) -> KernelError:
    return KernelError("NEEDS_REVIEW", f"该页需要人工确认：{detail}", retryable=False,
                       details=details)


def register(reg: Registry) -> None:
    for name, title, note in (
        ("toolbox.docscan.find_edges", "找边 + 四角检出",
         "接 `geometry.py` 的检出函数；置信度阈值 0.6 + 与置信度无关的几何自检（C-4）；"
         "疑点走 EDGE_NOT_FOUND / NEEDS_REVIEW，不许静默给歪的结果"),
        ("toolbox.docscan.rectify", "透视校正 + 弯曲拉直（UVDoc）",
         "必须 gate 在裁边成功之后（实测：边失败时连背景一起拉歪）"),
        ("toolbox.docscan.classify_enhance", "彩色/黑白判定 + 分路增强",
         "这一环不需要模型（§6.8）；置信度低默认按彩色处理（C-3），淡色底纹禁当灰底抹"),
        ("toolbox.docscan.erase_handwriting", "手写擦除（半自动档）",
         "笔刷掩码 + SAM2 吸附 + LaMa 修补；v1 不做自动检测（C-2），"
         "质检不合格必须停下来等人工，不许整批静默通过"),
        ("toolbox.docscan.export_pdf", "版面归一 + A4 PDF 导出",
         "接 `shared/pdf.py`（/Contents 那条裸流 bug 已修，别退回旧写法）+ 300dpi"),
        ("toolbox.docscan.scan", "整页流水线（找边→校正→增强→导出）",
         "编排层，M0 之后再定：要么前端串、要么后端串，只允许一种形状"),
    ):
        reg.add(name=name, version="1", module="docscan", title=title, state="not_implemented",
                handler=None, weights=(), note=f"未接线：{WIRING}。{note}",
                input={"image": "sha256:<64hex>（POST /api/images 的句柄）"})


def _domain_check() -> None:
    """导入期自证：§4.4 点名的码必须带域。少一个就直接在启动时炸出来，
    比等某个页面撞上「不知道是算法判不出来还是程序坏了」再回来查便宜得多。"""
    missing = [c for c in ("EDGE_NOT_FOUND", "NEEDS_REVIEW", "WEIGHT_MISSING",
                           "PROVIDER_FALLBACK", "PRINT_BLOCKED") if c not in ERROR_DOMAIN]
    if missing:
        raise RuntimeError(f"错误码表缺 §4.4 点名的码：{missing}")


_domain_check()
