"""多页合成与 PDF 输出（§F7：按原始长宽比贴白底、安全边距、300dpi、命名规则）。

**不引第三方 PDF 库**：内核环境里一个 PDF 库都没有（pypdfium2 / PyMuPDF / img2pdf 均未装），
而「把每页 JPEG 贴到定尺寸页面上」本身只需要一个能把交叉引用表写对的壳。
xref 偏移写错的 PDF 会被打印驱动直接拒收，所以这里只写最小结构，测试里逐条回读校验偏移。
**读** PDF（§F1「会话里混着 PDF 文件」）需要渲染引擎，那是 imageio 的可选依赖，缺席时如实报缺。
"""

from dataclasses import dataclass
from datetime import date as _date
from io import BytesIO
from pathlib import Path
import zlib

import numpy as np
from PIL import Image

from kernel.shared import imageio

MM_PER_IN = 25.4
PT_PER_MM = 72.0 / MM_PER_IN               # 1mm = 2.8346pt：PDF 页面尺寸以 pt 计
PAGE_MM = dict(imageio.PAGE_MM)            # 与 imageio 共用同一张标准纸表（a3…16k/letter/legal）
DEFAULT_DPI = imageio.TARGET_DPI           # 300dpi（§F7）
DEFAULT_MARGIN_MM = 3.0
# 2026-12-01 由 0–10 放宽到 0–30：A5/16K 这类小纸装订留白经常要 15–20mm，
# 10mm 的上限会把「按文件选纸」这件事堵死。仍然越界即报错，不静默夹值。
MARGIN_MIN_MM, MARGIN_MAX_MM = 0.0, 30.0
NUP_CHOICES = (1, 2)
# 文件在纸上的大小：1.0 = 适应可印区。>1 是显式放大 + 裁边（placements 会如实报 inside=False）。
SCALE_MIN, SCALE_MAX = 0.25, 2.0


def check_scale(scale: float = 1.0) -> float:
    s = float(scale)
    if not (SCALE_MIN <= s <= SCALE_MAX):
        raise ValueError(f"缩放要在 {SCALE_MIN}–{SCALE_MAX} 之间，收到 {scale}")
    return s


def page_px(page: object = "a4", dpi: int = DEFAULT_DPI, *, landscape: bool = False) -> tuple[int, int]:
    """页面的像素尺寸；A4@300dpi 竖版 = 2480×3508。

    `page` 接受预设 id 或 `(宽mm, 高mm)` 自定义尺寸（解析与护栏在 `imageio.resolve_page_mm`）。
    """
    w_mm, h_mm = imageio.resolve_page_mm(page)
    w = int(round(w_mm / MM_PER_IN * dpi))
    h = int(round(h_mm / MM_PER_IN * dpi))
    return (h, w) if landscape else (w, h)


def page_pt(page: object = "a4", *, landscape: bool = False) -> tuple[float, float]:
    w_mm, h_mm = imageio.resolve_page_mm(page)
    w, h = round(w_mm * PT_PER_MM, 2), round(h_mm * PT_PER_MM, 2)
    return (h, w) if landscape else (w, h)


def check_margin(margin_mm: float) -> float:
    """安全边距限定 0–30mm（§F7 2026-12-01 放宽）。越界就报错：静默钳值会让人以为边距生效了。"""
    m = float(margin_mm)
    if not (MARGIN_MIN_MM <= m <= MARGIN_MAX_MM):
        raise ValueError(f"安全边距要在 {MARGIN_MIN_MM}–{MARGIN_MAX_MM}mm 之间，收到 {margin_mm}")
    return m


def margin_px(margin_mm: float, dpi: int = DEFAULT_DPI) -> int:
    return int(round(check_margin(margin_mm) / MM_PER_IN * dpi))


@dataclass
class Placement:
    """一页内容落在画布上的矩形 —— 「有没有裁到内容」这条验收判据就靠它（§8 裁切安全）。"""

    rect: tuple[int, int, int, int]        # x, y, w, h（画布坐标）
    canvas: tuple[int, int]                # 画布 w, h
    margin: int
    source: tuple[int, int]                # 原始 w, h
    landscape: bool = False
    scaled: bool = False                   # 是否被缩小过（永远只缩不放）

    def inside(self) -> bool:
        x, y, w, h = self.rect
        cw, ch = self.canvas
        return (x >= self.margin and y >= self.margin
                and x + w <= cw - self.margin and y + h <= ch - self.margin)

    def as_dict(self) -> dict:
        return {"rect": list(self.rect), "canvas": list(self.canvas), "margin": self.margin,
                "source": list(self.source), "landscape": self.landscape,
                "scaled": self.scaled, "inside": self.inside()}


def _as_rgb(arr) -> np.ndarray:
    a = np.asarray(arr)
    if a.dtype != np.uint8:
        a = a.astype(np.uint8)
    if a.ndim == 2:
        a = np.repeat(a[:, :, None], 3, axis=2)
    if a.ndim != 3 or a.shape[2] not in (3, 4):
        raise ValueError(f"只接受 HxWx3 / HxW / HxWx4，收到 shape={a.shape}")
    return a[:, :, :3] if a.shape[2] == 4 else a


def _fit_scaled(arr: np.ndarray, box_w: int, box_h: int, scale: float) -> tuple[np.ndarray, int, int]:
    """按 box 的 100% 适应尺寸再乘 scale 缩放；只缩不放是 s=1 的默认行为。"""
    h, w = arr.shape[:2]
    base = min(1.0, box_w / w, box_h / h)
    out_w = max(1, int(round(w * base * scale)))
    out_h = max(1, int(round(h * base * scale)))
    if out_w == w and out_h == h:
        return arr, out_w, out_h
    import cv2
    img = cv2.resize(arr, (out_w, out_h),
                     interpolation=cv2.INTER_AREA if out_w < w else cv2.INTER_CUBIC)
    return img, out_w, out_h


def _paste_clipped(canvas: np.ndarray, img: np.ndarray, x: int, y: int) -> None:
    """把 img 贴到 (x, y)；越出画布的部分裁掉（scale>1 的放大就是这样裁边的）。"""
    ch, cw = canvas.shape[:2]
    ih, iw = img.shape[:2]
    x0, y0 = max(0, x), max(0, y)
    x1, y1 = min(cw, x + iw), min(ch, y + ih)
    if x1 > x0 and y1 > y0:
        canvas[y0:y1, x0:x1] = img[y0 - y:y0 - y + (y1 - y0), x0 - x:x0 - x + (x1 - x0)]


def compose_page(rgb, *, page: object = "a4", dpi: int = DEFAULT_DPI,
                 margin_mm: float = DEFAULT_MARGIN_MM,
                 orientation: str = "keep", scale: float = 1.0) -> tuple[np.ndarray, Placement]:
    """把一页内容按**原始长宽比**贴到白底页面：不拉伸填满、四周留安全边距。

    默认只缩不放（§F7）；显式 `scale` 是「文件在纸上大小」：1.0 = 适应可印区，
    <1 缩小留白，>1 放大并裁边 —— 裁掉多少由 `Placement.inside()`/`cropped` 如实报。

    这里**一律不旋转**。方向纠正（§F5）与分辨率提升都是 engine 的事，
    底座擅自转方向会让「预览所见即所打」变成「预览和被打的东西不是同一张」。

    `orientation`：
      keep（默认）   用纸张本身的方向（A4/Letter 都是竖版）；
      auto          纸张方向跟随内容长轴（横版扫描件不必店员手工选）；
      portrait / landscape  强制按该方向排版。
    """
    m = check_margin(margin_mm)
    s = check_scale(scale)
    arr = _as_rgb(rgb)
    src_h, src_w = arr.shape[:2]
    if min(src_h, src_w) < 1:
        raise ValueError("空白图：没有可放置的内容")

    long_content = src_w >= src_h
    if orientation == "landscape":
        landscape = True
    elif orientation == "portrait":
        landscape = False
    elif orientation == "auto":
        landscape = long_content
    elif orientation == "keep":
        w0, h0 = page_px(page, dpi)
        landscape = w0 > h0
    else:
        raise ValueError(f"orientation 只能是 keep/auto/portrait/landscape，收到 {orientation}")

    pw, ph = page_px(page, dpi, landscape=landscape)
    mp = margin_px(m, dpi)
    if mp * 2 >= min(pw, ph):
        raise ValueError(f"边距 {m}mm 在 {page}@{dpi}dpi 下把版面吃光了，请减小边距或换纸")

    box_w, box_h = pw - 2 * mp, ph - 2 * mp
    img, out_w, out_h = _fit_scaled(arr, box_w, box_h, s)
    canvas = np.full((ph, pw, 3), 255, dtype=np.uint8)
    _paste_clipped(canvas, img, mp + (box_w - out_w) // 2, mp + (box_h - out_h) // 2)
    return canvas, Placement((mp + (box_w - out_w) // 2, mp + (box_h - out_h) // 2, out_w, out_h),
                             (pw, ph), mp, (src_w, src_h), landscape,
                             scaled=(out_w < src_w or out_h < src_h))


def _iter_sheets(pages, *, nup: int = 1, page: object = "a4", dpi: int = DEFAULT_DPI,
                 margin_mm: float = DEFAULT_MARGIN_MM, gap_mm: float = 0.0,
                 orientation: str = "keep", scale: float = 1.0):
    """逐张物理页产出 `(canvas_ndarray, placements)`，供列表拼版和流式 PDF 导出共用。"""
    if nup not in NUP_CHOICES:
        raise ValueError(f"拼版只支持 {NUP_CHOICES}，收到 {nup}")
    m = check_margin(margin_mm)
    s = check_scale(scale)
    if nup == 1:
        for im in pages:
            c, pl = compose_page(im, page=page, dpi=dpi, margin_mm=m,
                                 orientation=orientation, scale=s)
            yield c, [pl]
        return

    landscape = orientation == "landscape"
    pw, ph = page_px(page, dpi, landscape=landscape)
    mp, gap = margin_px(m, dpi), int(round(gap_mm / MM_PER_IN * dpi))
    slot_h = (ph - 2 * mp - gap) // 2
    it = iter(pages)
    while True:
        pair = [next(it, None), next(it, None)]
        if pair[0] is None:
            break
        sheet = np.full((ph, pw, 3), 255, dtype=np.uint8)
        places = []
        for slot, img in enumerate(pair):
            if img is None:
                continue
            top = mp + slot * (slot_h + gap)
            arr = _as_rgb(img)
            fitted, fw, fh = _fit_scaled(arr, pw - 2 * mp, slot_h, s)
            x, y = mp + (pw - 2 * mp - fw) // 2, top + (slot_h - fh) // 2
            _paste_clipped(sheet, fitted, x, y)
            places.append(Placement((x, y, fw, fh), (pw, ph), mp,
                                    (arr.shape[1], arr.shape[0]), landscape,
                                    scaled=(fw < arr.shape[1] or fh < arr.shape[0])))
        yield sheet, places


def compose_sheet(pages, *, nup: int = 1, page: object = "a4", dpi: int = DEFAULT_DPI,
                  margin_mm: float = DEFAULT_MARGIN_MM, gap_mm: float = 0.0,
                  orientation: str = "keep",
                  scale: float = 1.0) -> list[tuple[np.ndarray, list[Placement]]]:
    """拼版 1合1 / 2合1，返回每张**物理页**的画布与其上各逻辑页的矩形。

    2合1 由内核自己排，**不用 CUPS 的 `number-up`**：各家驱动的缩法不一样，
    而 §F12 要求「预览与实际输出走同一渲染管线」—— 只有内核排出来的这一份
    能同时当预览和打印输入。每张逻辑页仍各自守安全边距。
    """
    sheets = list(_iter_sheets(pages, nup=nup, page=page, dpi=dpi,
                               margin_mm=margin_mm, gap_mm=gap_mm,
                               orientation=orientation, scale=scale))
    if not sheets:
        raise ValueError("没有任何页可合成")
    return sheets


# ---------- PDF ----------

def _page_image(item, *, dpi: int, quality: int,
                lossless: bool = False) -> tuple[bytes, int, int, str, str]:
    """页 → 已编码的图像流字节与滤波器（DCTDecode / FlateDecode）。

    已是 JPEG 文件（lossless=False 时）或已编码元组直接原样嵌入，不重压缩不缩放；
    `lossless=True` 走 zlib 压缩原始像素（/FlateDecode），适合文字与细线为主的批量套打。
    """
    if isinstance(item, tuple):
        if len(item) == 5 and isinstance(item[0], (bytes, bytearray)):
            return bytes(item[0]), int(item[1]), int(item[2]), str(item[3]), str(item[4])
        if len(item) == 4 and isinstance(item[0], (bytes, bytearray)):
            return bytes(item[0]), int(item[1]), int(item[2]), str(item[3]), "DCTDecode"
    if isinstance(item, (str, Path)):
        p = Path(item)
        with Image.open(p) as im:
            cs = "DeviceGray" if im.mode == "L" else "DeviceRGB"
            w, h = im.size
            if lossless:
                converted = im.convert("L" if cs == "DeviceGray" else "RGB")
                raw = zlib.compress(np.ascontiguousarray(np.asarray(converted)).tobytes(), level=6)
                return raw, w, h, cs, "FlateDecode"
            if p.suffix.lower() in (".jpg", ".jpeg") and cs == "DeviceRGB":
                return p.read_bytes(), w, h, cs, "DCTDecode"
            buf = BytesIO()
            im.convert("L" if cs == "DeviceGray" else "RGB").save(
                buf, "JPEG", quality=quality, dpi=(dpi, dpi))
            return buf.getvalue(), w, h, cs, "DCTDecode"
    arr = np.asarray(item)
    gray = arr.ndim == 2
    a = (arr if arr.dtype == np.uint8 else arr.astype(np.uint8)) if gray else _as_rgb(arr)
    cs = "DeviceGray" if gray else "DeviceRGB"
    if lossless:
        raw = zlib.compress(np.ascontiguousarray(a).tobytes(), level=6)
        return raw, a.shape[1], a.shape[0], cs, "FlateDecode"
    buf = BytesIO()
    Image.fromarray(a).save(buf, "JPEG", quality=quality, dpi=(dpi, dpi))
    return buf.getvalue(), a.shape[1], a.shape[0], cs, "DCTDecode"


def page_image(item, *, dpi: int = DEFAULT_DPI, quality: int = imageio.JPEG_QUALITY,
               lossless: bool = False) -> tuple[bytes, int, int, str, str]:
    """`_page_image` 的公开入口：能力层拼整版 PDF（批量套打）时用它。

    加这一层不是为了改名，是为了让 `kernel/capabilities/` 不必再伸手摸下划线函数 ——
    私有函数随时可能改签名，跨层调用却没有编译期保护。
    """
    return _page_image(item, dpi=dpi, quality=quality, lossless=lossless)


def to_pdf(pages, out, *, dpi: int = DEFAULT_DPI, page: object = "a4",
           quality: int = imageio.JPEG_QUALITY, title: str | None = None,
           page_mm: tuple[float, float] | None = None,
           lossless: bool = False) -> Path:
    """把若干页（ndarray 或 JPEG/PNG 路径）合成一个 PDF。

    版面与边距在 `compose_page`/`compose_sheet` 里已经算完，这里**不再做任何缩放**：
    每页图像恰好铺满页面（像素尺寸与页面像素尺寸一致）。打印机再缩放一次
    就是 §F12 禁止的「二次缩放糊字」。

    `page_mm` 给定时用自定义纸张（宽mm, 高mm，10–2000）；不给时沿用 page 预设。
    `lossless=True` 用 FlateDecode 无损嵌入，适合批量套打/文字线稿。
    """
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    items = [_page_image(p, dpi=dpi, quality=quality, lossless=lossless) for p in pages]
    if not items:
        raise ValueError("没有页可写 PDF")

    if page_mm is not None:
        try:
            w_mm, h_mm = float(page_mm[0]), float(page_mm[1])
        except (TypeError, ValueError, IndexError):
            raise ValueError(f"page_mm 必须是 [宽mm, 高mm]，收到 {page_mm!r}") from None
        if not (10.0 <= w_mm <= 2000.0 and 10.0 <= h_mm <= 2000.0):
            raise ValueError(f"page_mm 超出 10–2000mm：{w_mm}×{h_mm}")
        wpt, hpt = round(w_mm * PT_PER_MM, 2), round(h_mm * PT_PER_MM, 2)
    else:
        wpt, hpt = page_pt(page, landscape=items[0][1] > items[0][2])
    n = len(items)
    first_page, first_content, first_img = 3, 3 + n, 3 + 2 * n
    kids = " ".join(f"{first_page + i} 0 R" for i in range(n)).encode()

    objs: list[bytes] = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [%s] /Count %d >>" % (kids, n),
    ]
    for i in range(n):
        objs.append(b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %.2f %.2f] "
                    b"/Resources << /XObject << /Im%d %d 0 R >> /ProcSet [/PDF /ImageC] >> "
                    b"/Contents %d 0 R >>" % (wpt, hpt, i, first_img + i, first_content + i))
    for i in range(n):
        # /Contents 必须指向**流对象**（带 /Length 的字典 + stream/endstream）。
        # 裸写 `q ... Q` 会被解析器当成畸形对象，页面结构合法但内容整个不显示 ——
        # macOS Quartz 实测过：能打开、缩略图尺寸对，却是一片纯白。
        body = b"q %.6f 0 0 %.6f 0 0 cm /Im%d Do Q" % (wpt, hpt, i)
        objs.append(b"<< /Length %d >>\nstream\n" % len(body) + body + b"\nendstream")
    for i, (raw, w, h, cs, flt) in enumerate(items):
        objs.append(b"<< /Type /XObject /Subtype /Image /Width %d /Height %d "
                    b"/ColorSpace /%s /BitsPerComponent 8 /Filter /%s /Length %d >>\n"
                    b"stream\n" % (w, h, cs.encode(), flt.encode(), len(raw)) + raw + b"\nendstream")

    buf = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for i, body in enumerate(objs, 1):
        offsets.append(len(buf))
        buf += b"%d 0 obj\n" % i + body + b"\nendobj\n"
    info_id = 0
    if title:
        safe = str(title).encode("utf-8", "replace").replace(b"(", b"\\(").replace(b")", b"\\)")
        info_id = len(objs) + 1
        offsets.append(len(buf))
        buf += (b"%d 0 obj\n<< /Title (%s) /Producer (AntToolbox kernel) >>\nendobj\n"
                % (info_id, safe))
    xref_at = len(buf)
    size = len(offsets) + 1
    buf += b"xref\n0 %d\n" % size + b"0000000000 65535 f \n"
    for off in offsets:
        buf += b"%010d 00000 n \n" % off
    buf += b"trailer\n<< /Size %d /Root 1 0 R" % size
    if info_id:
        buf += b" /Info %d 0 R" % info_id
    buf += b" >>\nstartxref\n%d\n%%%%EOF\n" % xref_at

    out.write_bytes(bytes(buf))
    return out


def export(pages, out, *, page: object = "a4", dpi: int = DEFAULT_DPI,
           margin_mm: float = DEFAULT_MARGIN_MM, nup: int = 1,
           orientation: str = "keep", title: str | None = None,
           scale: float = 1.0) -> dict:
    """一条命令走完「归一 → 多页 → PDF」，返回每页的放置矩形（供质检与记录）。

    逐张合成后立即编码成 JPEG 字节再释放画布数组，避免多页批导出时同时把几十张
    A4@300dpi 全分辨率 RGB（每张约 25MB）驻留在内存里。
    """
    encoded: list[tuple[bytes, int, int, str]] = []
    placements: list[list[Placement]] = []
    for canvas, pls in _iter_sheets(pages, nup=nup, page=page, dpi=dpi,
                                    margin_mm=margin_mm, orientation=orientation, scale=scale):
        encoded.append(_page_image(canvas, dpi=dpi, quality=imageio.JPEG_QUALITY))
        del canvas
        placements.append(pls)
    if not encoded:
        raise ValueError("没有任何页可合成")
    path = to_pdf(encoded, out, dpi=dpi, page=page, title=title)
    return {"pdf": str(path), "sheets": len(encoded),
            "placements": [[p.as_dict() for p in pls] for pls in placements],
            "cropped": [p.as_dict() for pls in placements for p in pls if not p.inside()]}


def out_name(customer: str, when=None, index: int | str = 1, ext: str = "pdf") -> str:
    """`<客户标识>_<日期>_<页序>`（§F7）。日期 YYYYMMDD、页序补零，便于二次排序。"""
    d = when or _date.today()
    ds = d.strftime("%Y%m%d") if hasattr(d, "strftime") else str(d)
    cust = "".join(c for c in str(customer).strip().replace(" ", "_") if c not in '\\/:*?"<>|')
    idx = index if isinstance(index, str) else f"{int(index):02d}"
    return f"{cust or '客户'}_{ds}_{idx}.{str(ext).lstrip('.')}"
