"""能力调用的运行时上下文：暂存区 + provider 决策 + 图像取用。

放这一层的理由：`kernel/capabilities/*` 要知道「怎么把句柄换成像素」和「这次用的哪档
provider」，但**不该**知道 HTTP。`kernel/api/handlers.py` 负责把请求里的东西装配成
Context，能力侧只消费它 —— 这样 M4 宿主转发（没有 multipart、只有 handle id）进来时，
能力代码一行不用改。

图像解码一律走 `kernel/shared/imageio.py`（EXIF 归正 + 只缩不放 + 打印清晰度评估都在它那儿），
这里不写第二份解码逻辑。
"""

from dataclasses import dataclass, field
from pathlib import Path

from kernel.api import errors
from kernel.api.staging import Staging
from kernel.shared import imageio, inference


@dataclass
class ImageRef:
    """一条已经落到本地、并且读成数组的图。"""

    handle: str
    path: Path
    stored: dict
    result: imageio.ImageResult

    @property
    def rgb(self):
        return self.result.array

    def describe(self) -> dict:
        # 键名用 `source_image` 而不是 `image`：产出入的 `image` 必须是**成品句柄**，
        # 展开这个回显字典时把源图句柄盖上去，页面就会拿源图当成品打印（真事故）。
        return {"source_image": self.handle, "width": self.result.width, "height": self.result.height,
                "long_side": self.result.long_side, "format": self.result.format,
                "name": self.stored.get("name"),
                "downscaled": self.result.downscaled,
                "print": {"printable_dpi": self.result.estimate.printable_dpi,
                          "conservative_dpi": self.result.estimate.conservative_dpi,
                          "level": self.result.estimate.level}}


@dataclass
class Context:
    staging: Staging
    prefer: str | None = None
    request_id: str = ""
    warnings: list = field(default_factory=list)

    # ── 句柄 → 像素 ────────────────────────────────────────────────────────
    def resolve_stored(self, ref):
        """把传入的 `sha256:<hex>`（或 ImageHandle 字典）校验并解析成暂存对象，不解码像素。"""
        if isinstance(ref, dict) and isinstance(ref.get("id"), str):
            ref = ref["id"]                       # 页面把整个 ImageHandle 对象传过来也认
        if not isinstance(ref, str) or not ref.strip():
            raise errors.KernelError(
                "BAD_REQUEST",
                "缺少图像：input 里要带 `image` = POST /api/images 返回的句柄 id"
                "（形如 `sha256:<64hex>`）。不要把 base64 或本机路径塞进 input —— "
                "A4@300dpi 单页内联就是 1.5MB 起，20 页批次是 30MB 量级的无谓编解码（§4.2）",
                retryable=False, details={"got": type(ref).__name__})
        return self.staging.resolve(ref)

    def image(self, ref, *, long_side: int | None = None) -> ImageRef:
        """接受 `sha256:<hex>` 句柄。

        **只接受句柄**：合同 §4.2 明写大图传引用不传内联，base64/路径都不是合法入参形态，
        所以这里对非句柄字符串直接 BAD_REQUEST，并说清该怎么调，而不是「顺手兼容一下」。
        """
        stored = self.resolve_stored(ref)
        try:
            res = imageio.open_image(stored.path, long_side=long_side)
        except imageio.ImageReadError as ex:
            raise errors.KernelError.from_exception(ex) from ex
        return ImageRef(handle=stored.id, path=stored.path, stored=stored.as_handle(), result=res)

    def image_from(self, input: dict, *, key: str = "image",
                   long_side: int | None = None) -> ImageRef:
        if not isinstance(input, dict) or key not in input:
            raise errors.KernelError("BAD_REQUEST",
                                     f"input 里必须带 `{key}`（图像句柄 id）", retryable=False,
                                     details={"required": [key]})
        return self.image(input[key], long_side=long_side)

    def image_meta(self, ref) -> dict:
        """只读图像头部元信息（宽、高、格式、DPI 估算），不解码全分辨率像素。"""
        stored = self.resolve_stored(ref)
        try:
            info = imageio.describe(stored.path)
        except Exception as ex:                        # noqa: BLE001
            raise errors.KernelError("IMAGE_UNREADABLE", f"图像头部无法读取：{ex}",
                                     retryable=False) from ex
        return {"source_image": stored.id, "path": str(stored.path), **info}

    # ── 产物 → 句柄 ────────────────────────────────────────────────────────
    def put_artifact(self, path: Path | str, *, filename: str = "", mime: str = "",
                     module: str | None = None) -> dict:
        p = Path(path)
        stored = self.staging.add_file(p, filename=filename or p.name, mime=mime,
                                       module=module, describe=describe_header)
        out = stored.as_handle()
        out["previewUrl"] = preview_data_url(stored.path)
        if not path_is_inside(p, self.staging.root):
            p.unlink(missing_ok=True)   # 只清自己写的中间文件；暂存区里的东西归 TTL 管
        return out

    # ── provider ───────────────────────────────────────────────────────────
    def provider(self) -> dict:
        """这次调用落在哪档 provider。**降级不许静默**（§4.3）：fell_back 为真时
        既进 `provider` 字段、也追加一条 PROVIDER_FALLBACK 警告。"""
        plan = inference.detect_providers(self.prefer)
        info = plan.describe()
        info["engine_note"] = ("证件照 engine（matting._ort / face._sess）现役把 "
                               "CPUExecutionProvider 写死，这是 D-2 的回归锁；"
                               "prefer=gpu 目前只改本探测结果，不改 engine 内部会话。")
        if plan.fell_back:
            # 只报**真的降了档**的原因；`reasons` 里混着「已屏蔽云端 EP」这类正常状态，
            # 一并塞进警告会让满血机器也天天提示"已降级"。
            self.warn("PROVIDER_FALLBACK",
                      "; ".join(plan.downgrades or plan.reasons)[:400], tier=plan.tier)
        return info

    def warn(self, code: str, message: str, **details) -> None:
        self.warnings.append(errors.warn(code, message, **details))

    def note_weight_missing(self, code: str, message: str, **details) -> None:
        """「缺权重但流程还能降级跑」的可见提示（例如模糊预检没有 YuNet 时退回中心区）。"""
        self.warnings.append(errors.warn(code, message, **details))


def path_is_inside(p: Path, root: Path) -> bool:
    try:
        Path(p).resolve().relative_to(Path(root).resolve())
        return True
    except (ValueError, OSError):
        return False


def describe_header(path: Path) -> dict:
    """给暂存对象补宽高/dpi 评估。**只读头部**，不为回显把 24MB 全解码。"""
    try:
        d = imageio.describe(path)
    except Exception:                              # noqa: BLE001 - 回显失败不影响主流程
        return {}
    est = d.get("estimate") or {}
    return {"width": d["size"][0], "height": d["size"][1], "format": d.get("format"),
            "long_side": d.get("long_side"),
            "printable_dpi": est.get("printable_dpi"),
            "conservative_dpi": est.get("conservative_dpi")}


def preview_data_url(path: Path, max_side: int = 256) -> str | None:
    """小尺寸回显。256px JPEG ≈ 10–20KB，够队列显示；**大图绝不内联**（合同 §4.2），
    需要原图请再走一次句柄引用。"""
    from PIL import Image

    # 不再在这里改 `Image.MAX_IMAGE_PIXELS`：全局上限由 shared/imageio.py 统一设，
    # 而且旧写法是在**全分辨率**上先 convert("RGB") 再缩略 —— 12000×12000 的图
    # 光这一步就要分配 ~432MB，并发上传直接把门店弱机打挂。
    try:
        with Image.open(path) as im:
            try:
                # draft() 让 JPEG 在解码阶段就按 1/2、1/4、1/8 降采样；PNG 等
                # 不支持的格式会原样返回（或抛），都不影响后面的 thumbnail。
                im.draft("RGB", (max_side, max_side))
            except (AttributeError, OSError, ValueError, TypeError):
                pass
            im.thumbnail((max_side, max_side))   # 先缩小，再分配 RGB
            im = im.convert("RGB")
            import io
            buf = io.BytesIO()
            im.save(buf, format="JPEG", quality=80)
            if buf.tell() > 128 * 1024:            # 兜不住就不发，宁可不显示
                return None
            return "data:image/jpeg;base64," + _b64(buf.getvalue())
    except Exception:                              # noqa: BLE001
        return None


def _b64(data: bytes) -> str:
    import base64
    return base64.b64encode(data).decode("ascii")
