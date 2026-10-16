"""图像读写：格式、EXIF 方向、有效分辨率评估、**只缩不放**的重采样。

两个产品的导入/归一/导出都走这里，所以把「放大」这条路彻底堵死：

> 归一化一律 downscale-only。证件照的模糊判定里曾把「放大到统一尺寸」当成归一化，
> 103×155 的低清图被插值振铃造出假高频，锐度从 31 冲到 76（见 idphoto
> `blur_check.normalize` 的注释），一张该被拦下的糊照就这样判成了「清晰」。
> 打印侧同理：把 1280px 的微信图放大到 2480 只会得到更糊的 2480，
> 该做的是把「预计可打印 XX dpi」如实告诉店员。
"""

import io
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = None      # 4000×3000 的手机原图会撞上默认 89M 的保险丝；
                                   # 超尺寸由下面的 max_long_side 闸门按页处理，不靠它。

SUPPORTED_IMAGES = {".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff", ".webp"}
HEIF_EXTS = {".heic", ".heif"}
PDF_EXTS = {".pdf"}

# §F1：超长边 > 12000px 的页标成「跳过」并给原因，不阻塞整批。
MAX_LONG_SIDE = 12000

PAGE_MM = {"a4": (210.0, 297.0), "letter": (215.9, 279.4)}
MM_PER_IN = 25.4
TARGET_DPI = 300                   # §F7：输出 300dpi
OK_DPI = 250                       # 及以上：直接可印
LOW_DPI = 200                      # §6.6：低于 200dpi 必须提示「建议让家长发原图 / 以文件发送」

JPEG_QUALITY = 95


class ImageReadError(Exception):
    """读图失败。`code` 是给队列用的稳定标识，`message` 是给店员看的人话。"""

    def __init__(self, code: str, message: str, path=None):
        self.code, self.message, self.path = code, message, str(path) if path else None
        super().__init__(message)


@dataclass
class PrintEstimate:
    """「预计可打印 XX dpi」——验收要求这个评估值与实际测量误差 ≤ 5%（§8）。"""

    long_side: int
    short_side: int
    page: str
    target_dpi: int
    printable_dpi: float           # §F1/§6.6 的口径：长边↔页面短边英寸（A4 8.27in）
    conservative_dpi: float        # 同一张图按比例铺满 A4 长边（11.69in）的真实 dpi
    needs_long_side: int           # 达到 target_dpi 所需的长边像素（A4@300 = 2480）
    level: str                     # good / marginal / insufficient
    message: str
    note: str

    def as_dict(self) -> dict:
        return {**self.__dict__}


def printable_dpi(long_side: int, short_side: int | None = None, *,
                  page: str = "a4", target_dpi: int = TARGET_DPI) -> PrintEstimate:
    """按长边像素估算打印清晰度。

    两个口径都算出来，是因为需求文档自己就有两种说法：
    §F1 写「A4 300dpi 需长边约 2480px」、§6.6 写「1280px 长边 ≈ 150dpi」，
    这两个数都对应「长边 ÷ 页面短边英寸(8.27in)」；而严格按 A4 长边 297mm 铺满
    则要到 3508px。`printable_dpi` 用文档口径（和验收对齐），`conservative_dpi`
    是几何上更保守的那个数。冻结接口时主线只需要挑一个当界面主数字，
    另一个别删 —— 删了就会有人以为 2480px 能铺满 A4 长边。
    """
    if page not in PAGE_MM:
        raise ValueError(f"未知纸张：{page}（可选 {sorted(PAGE_MM)}）")
    w_mm, h_mm = PAGE_MM[page]
    short_in, long_in = w_mm / MM_PER_IN, h_mm / MM_PER_IN
    s = max(1, int(long_side))
    p_dpi = s / short_in
    c_dpi = s / long_in
    needs = int(round(target_dpi * short_in))
    if p_dpi >= OK_DPI:
        level, msg = "good", f"约 {p_dpi:.0f} dpi，A4 打印清晰度足够"
    elif p_dpi >= LOW_DPI:
        level, msg = "marginal", (f"约 {p_dpi:.0f} dpi，能出片但偏软；"
                                  f"要到 {target_dpi} dpi 需长边 ≥{needs}px")
    else:
        level, msg = "insufficient", (f"预计可打印 {p_dpi:.0f} dpi（低于 {LOW_DPI}），"
                                      "建议让家长发原图或改「以文件发送」")
    return PrintEstimate(long_side=s, short_side=int(short_side or 0), page=page,
                         target_dpi=target_dpi, printable_dpi=round(p_dpi, 1),
                         conservative_dpi=round(c_dpi, 1), needs_long_side=needs,
                         level=level, message=msg,
                         note="printable_dpi=文档口径(长边↔8.27in)，"
                              "conservative_dpi=几何口径(长边↔11.69in)")


def available_backends() -> dict:
    """格式支持面探测：HEIC/PDF 依赖是可选的，缺席就如实报「不支持 + 装什么」，不崩。"""
    return {"pillow": Image.__version__, "heif": _try_heif() is not None,
            "pdf": _try_pdfium() is not None}


def _try_heif():
    try:
        import pillow_heif                     # noqa: F401
        return True
    except Exception:
        return None


def _try_pdfium():
    for mod in ("pypdfium2", "fitz"):
        try:
            return __import__(mod)
        except Exception:
            continue
    return None


def supports(path) -> bool:
    return Path(path).suffix.lower() in (SUPPORTED_IMAGES | HEIF_EXTS | PDF_EXTS)


@dataclass
class ImageResult:
    array: np.ndarray              # HxWx3 uint8，EXIF 方向已归正
    path: str
    format: str
    width: int
    height: int
    long_side: int
    source_width: int
    source_height: int
    exif_orientation: int | None
    orientation_applied: bool
    source_dpi: tuple[float, float] | None
    downscaled: bool
    estimate: PrintEstimate
    page_index: int | None = None

    @property
    def rgb(self) -> np.ndarray:
        return self.array

    def as_dict(self) -> dict:
        return {"path": self.path, "format": self.format, "width": self.width,
                "height": self.height, "long_side": self.long_side,
                "source": [self.source_width, self.source_height],
                "exif_orientation": self.exif_orientation,
                "orientation_applied": self.orientation_applied,
                "source_dpi": list(self.source_dpi) if self.source_dpi else None,
                "downscaled": self.downscaled, "page_index": self.page_index,
                "print": self.estimate.as_dict()}


def _exif_orientation(im: Image.Image) -> int | None:
    """取 EXIF Orientation。微信常把 EXIF 整个剥掉，取不到是**正常情况**不是错误：
    返回 None，方向交给 docscan 的文字行判定兜底（§F1/F5），绝不因此报错。
    """
    try:
        return im.getexif().get(274)               # 274 = Orientation
    except Exception:
        return None


def open_image(path, *, long_side: int | None = None, max_long_side: int = MAX_LONG_SIDE,
               page: str = "a4") -> ImageResult:
    """读图 → 方向归正 → 可选 downscale-only 归一 → 附带打印清晰度评估。

    失败只抛 `ImageReadError`（带 code），调用方按「标记该页跳过、不阻塞整批」处理。
    """
    p = Path(path)
    if not p.exists():
        raise ImageReadError("not_found", f"文件不存在：{p}", p)
    ext = p.suffix.lower()
    try:
        if ext in PDF_EXTS:
            return _from_pdf(p, long_side=long_side, max_long_side=max_long_side, page=page)
        if ext in HEIF_EXTS:
            if not _try_heif():
                raise ImageReadError(
                    "missing_dependency",
                    f"读不了 {ext}：内核当前没有 HEIC 解码依赖。装 pillow-heif "
                    "(pip install pillow-heif -i https://pypi.tuna.tsinghua.edu.cn/simple) "
                    f"后重试，或让店员把 {p.name} 转成 JPG 再导入", p)
            import pillow_heif
            pillow_heif.register_heif_opener()
        im = Image.open(p)
        im.load()
    except ImageReadError:
        raise
    except Exception as ex:                                    # noqa: BLE001
        raise ImageReadError("corrupt", f"图片读不出来：{p.name}（{type(ex).__name__}: {ex}）",
                             p) from ex

    orient = _exif_orientation(im)
    if orient and orient != 1:
        im = ImageOps.exif_transpose(im)         # 缺 EXIF 时走不到这里；Orientation=1 也不用转
    applied = bool(orient and orient != 1)
    im = im.convert("RGB")

    dpi = im.info.get("dpi")
    try:
        dpi = (float(dpi[0]), float(dpi[1])) if dpi else None
    except (TypeError, ValueError, IndexError):
        dpi = None

    return _finish(Image.fromarray(np.asarray(im, dtype=np.uint8)), p, ext.lstrip("."),
                   long_side=long_side, max_long_side=max_long_side, page=page,
                   exif_orientation=orient, orientation_applied=bool(applied), source_dpi=dpi)


def _from_pdf(p: Path, *, long_side, max_long_side, page) -> ImageResult:
    """PDF 只取首页（§F1「夹杂非试卷文件」里的「文件」形式 PDF）。"""
    mod = _try_pdfium()
    if mod is None:
        raise ImageReadError("missing_dependency",
                             f"读不了 PDF：内核没有 PDF 渲染依赖。装 pypdfium2 "
                             f"(pip install pypdfium2 -i https://pypi.tuna.tsinghua.edu.cn/simple)"
                             f" 后重试，或让店员把 PDF 导出成图片再导入", p)
    name = p.suffix.lower().lstrip(".")
    if mod.__name__ == "pypdfium2":
        doc = mod.PdfDocument(str(p))
        bmp = doc[0].render(scale=TARGET_DPI / 72.0)
        im = bmp.to_pil().convert("RGB")
    else:
        doc = mod.open(str(p))
        pix = doc[0].get_pixmap(dpi=TARGET_DPI)
        im = Image.open(io.BytesIO(pix.tobytes("png"))).convert("RGB")
    return _finish(im, p, name, long_side=long_side, max_long_side=max_long_side, page=page,
                   exif_orientation=None, orientation_applied=False, source_dpi=None,
                   page_index=0)


def _finish(im: Image.Image, p: Path, fmt: str, *, long_side, max_long_side, page,
             exif_orientation, orientation_applied, source_dpi, page_index=None) -> ImageResult:
    w, h = im.size
    ls = max(w, h)
    if ls > max_long_side:
        raise ImageReadError("too_large",
                             f"超长边 {ls}px 超过 {max_long_side}px，这页按「跳过」处理"
                             f"（§F1：不阻塞整批）", p)
    arr = np.asarray(im, dtype=np.uint8)
    downscaled = False
    if long_side and ls > long_side:
        arr = downscale_to(arr, long_side)
        downscaled = True
    ah, aw = arr.shape[:2]
    return ImageResult(array=arr, path=str(p), format=fmt, width=aw, height=ah,
                       long_side=max(aw, ah), source_width=w, source_height=h,
                       exif_orientation=exif_orientation,
                       orientation_applied=orientation_applied, source_dpi=source_dpi,
                       downscaled=downscaled, page_index=page_index,
                       estimate=printable_dpi(max(aw, ah), min(aw, ah), page=page))


def downscale_to(rgb: np.ndarray, long_side: int, *, multiple: int = 1) -> np.ndarray:
    """等比缩到长边 <= long_side，**只缩不放**（模块 docstring 的教训）。

    小于目标尺寸的原样返回：宁可得知地低 dpi，也不制造插值出来的假高频。
    """
    import cv2

    h, w = rgb.shape[:2]
    s = min(1.0, long_side / max(h, w))
    if s >= 1.0:
        return rgb
    nw = max(multiple, int(round(w * s)) // multiple * multiple)
    nh = max(multiple, int(round(h * s)) // multiple * multiple)
    return cv2.resize(rgb, (nw, nh), interpolation=cv2.INTER_AREA)


def fit_within(rgb: np.ndarray, box_w: int, box_h: int, *, white: bool = True) -> np.ndarray:
    """把图按原始长宽比放进 box 内（不拉伸填满，§F7），**只缩不放**，返回 (canvas, 放置矩形)。

    注意 cv2 只用于缩小；放大场景直接原样返回，由调用方居中贴白底。
    """
    import cv2

    h, w = rgb.shape[:2]
    s = min(1.0, box_w / w, box_h / h)
    nw, nh = max(1, int(round(w * s))), max(1, int(round(h * s)))
    img = cv2.resize(rgb, (nw, nh), interpolation=cv2.INTER_AREA) if s < 1.0 else rgb
    if not white:
        return img, (0, 0, nw, nh)
    canvas = np.full((box_h, box_w, 3), 255, dtype=np.uint8)
    x, y = (box_w - nw) // 2, (box_h - nh) // 2
    canvas[y:y + nh, x:x + nw] = img
    return canvas, (x, y, nw, nh)


def to_pil(rgb: np.ndarray) -> Image.Image:
    return Image.fromarray(np.asarray(rgb, dtype=np.uint8))


def jpeg_bytes(rgb: np.ndarray, *, quality: int = JPEG_QUALITY, dpi: int = TARGET_DPI) -> bytes:
    buf = io.BytesIO()
    to_pil(rgb).save(buf, format="JPEG", quality=quality, dpi=(dpi, dpi))
    return buf.getvalue()


def save_image(rgb, path, *, dpi: int = TARGET_DPI, quality: int = JPEG_QUALITY,
               format: str | None = None) -> Path:
    """写图：JPEG 走 quality + dpi 字段，PNG 无损。写完补 EXIF 分辨率（见 stamp_dpi）。"""
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    arr = np.asarray(rgb, dtype=np.uint8)
    fmt = (format or p.suffix.lstrip(".")).upper()
    if fmt in ("JPG", "JPEG"):
        to_pil(arr).save(p, format="JPEG", quality=quality, dpi=(dpi, dpi), optimize=True)
        stamp_dpi(p, dpi)                        # JFIF 密度会被 piexif 抹掉，所以写完再补
    elif fmt == "PNG":
        to_pil(arr).save(p, format="PNG", dpi=(dpi, dpi))
    else:
        to_pil(arr).save(p, format=fmt, dpi=(dpi, dpi))
    return p


def stamp_dpi(path, dpi: int = TARGET_DPI) -> bool:
    """把 dpi 写进 JPEG 的 EXIF（沿用 idphoto `swap_bg.stamp_exif` 的做法）。

    piexif 只改 APP1、不重压缩图像数据；但 insert 会丢掉 JFIF 密度，所以这里补写
    EXIF 分辨率两个字段。没装 piexif 就跳过 —— 打印尺寸还有 PDF 那条路兜底，
    **不值得为它让一次导出整体失败**。
    """
    try:
        import piexif
    except ImportError:
        return False
    try:
        try:
            ex = piexif.load(str(path))
        except Exception:                                        # noqa: BLE001 - 无 EXIF 的图很常见
            ex = {"0th": {}, "Exif": {}, "GPS": {}, "1st": {}, "Interop": {}, "thumbnail": None}
        t = ex.setdefault("0th", {})
        t[piexif.ImageIFD.XResolution] = (int(dpi), 1)
        t[piexif.ImageIFD.YResolution] = (int(dpi), 1)
        t[piexif.ImageIFD.ResolutionUnit] = 2                    # 2 = inch
        piexif.insert(piexif.dump(ex), str(path))
        return True
    except Exception:                                            # noqa: BLE001
        return False


def describe(path) -> dict:
    """只读头部信息（不解码全图），给队列缩略图与预检用。"""
    p = Path(path)
    with Image.open(p) as im:
        w, h = im.size
        return {"path": str(p), "format": im.format, "size": [w, h], "long_side": max(w, h),
                "mode": im.mode, "dpi": im.info.get("dpi"),
                "exif_orientation": _exif_orientation(im),
                "estimate": printable_dpi(max(w, h), min(w, h)).as_dict()}
