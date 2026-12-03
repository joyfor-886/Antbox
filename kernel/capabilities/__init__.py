"""能力实现层：`toolbox.idphoto.*` / `toolbox.imagefix.*` / `toolbox.kernel.*`。

线上传输形状由 `web/src/lib/kernel-client.ts` 先定死（端点、`{capability, input}` 信封、
`name@version`、大图传引用），这一层只做**能力名 → Python 函数**的映射，
不碰 HTTP、不碰 JSON、不碰 UI。

`REGISTRY` 是进程级单例：`/api/status` 广播它、`POST /api/v1/tasks` 分发它、
M4 宿主 `CapabilityRegistry` 广播的也必须是它（名字带版本、无状态、单请求单能力）。
证件照四条是现役算法的包装（engine 本体一行未改）；`imagefix` 的能力已随
`kernel/engine/imagefix/` 接线完毕，只剩 `scan` / `generative_repair` 两条
`not_implemented`，其余按 `register()` 里的 state 如实上报。

送印（`toolbox.print.submit`）已从内核能力清单移除：内核只做本机图像/PDF 处理，
真实打印由桌面壳（Electron `webContents.print` / 系统打印对话框）接管，
不再保留「注册了但永远返回未实现」的死能力。
"""

from kernel.api.errors import KernelError
from kernel.capabilities import batch, imagefix, generative, idphoto
from kernel.capabilities.registry import Registry

REGISTRY = Registry()
idphoto.register(REGISTRY)
imagefix.register(REGISTRY)
generative.register(REGISTRY)   # 实验模块：默认 not_implemented 桩，P1/P2 接线
batch.register(REGISTRY)        # 批量套打：载入点几何 + 标签 OCR/字体建议


def _kernel_status(ctx, input: dict) -> dict:
    """`toolbox.kernel.status@1`：把 `/api/status` 的报告也做成一条能力。

    今天是 HTTP 端点在用，M4 宿主 `AntMateHostTransport.getStatus()` 会退化成
    `invoke('toolbox.kernel.status@1', {})`（见 kernel-client.ts:301）——
    先按这个名字登记，宿主那天就不用回来改内核。
    """
    from kernel.api import handlers
    return handlers.status_report(prefer=ctx.prefer)


REGISTRY.add(name="toolbox.kernel.status", version="1", module="kernel",
             title="内核状态（版本 / 权重就绪 / provider 降级）", handler=_kernel_status,
             weights=(), input={},
             note="与 GET /api/status 同一份报告；HTTP 侧今天就用端点，这条是给 M4 宿主转发的")


def _staging_purge(ctx, input: dict) -> dict:
    """`toolbox.staging.purge@1`：物理删除全部暂存对象（含未过期的 900s 句柄）。

    与 `POST /api/staging/purge` 共用 `Staging.purge()`，是「一键清空今日客户文件」
    的内核一半。M4 宿主没有页面直连 URL 的通道，只能按能力名转发；名字先在这里钉住，
    宿主接线时不用再回来改内核。
    """
    purged = ctx.staging.purge()
    # /api/status 有 5s TTL 缓存；宿主清场后若马上读状态，不能还报旧对象数。
    try:
        from kernel.api.server import invalidate_status_cache
        invalidate_status_cache()
    except Exception:  # noqa: BLE001
        # 状态缓存失效不是清场失败：对象已经物理删除，计数最迟 5s 后自然刷新。
        pass
    return {"purged": purged}


REGISTRY.add(name="toolbox.staging.purge", version="1", module="kernel",
             title="暂存区清场（一键彻底删除）", handler=_staging_purge,
             weights=(), input={},
             note="与 POST /api/staging/purge 同一实现；HTTP 侧走端点，这条给 M4 宿主转发")


def capability_refs() -> list[str]:
    return [c.ref for c in REGISTRY.list()]


def invoke(ref: str, input, ctx):
    return REGISTRY.invoke(ref, input, ctx)


__all__ = ["REGISTRY", "Registry", "KernelError", "capability_refs", "invoke"]
