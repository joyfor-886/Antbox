"""证件照批量换底色。

用法:
    python swap_bg.py --in 输入目录 --out 输出目录 --color white
    python swap_bg.py --in 一张.jpg --out 输出目录 --color blue --size 一寸

原理: 人像分割出 alpha 后按 c = a*F + (1-a)*B旧 反解出前景色 F, 再与 B新 重新合成。
这样半透明边缘携带的旧底色在数学上被解掉, 不需要额外去色溢。
"""

import argparse
import json
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from PIL import Image

from kernel.engine.idphoto import matting

Image.MAX_IMAGE_PIXELS = None

COLORS = {
    "red": (212, 0, 0),
    "darkred": (155, 17, 20),
    "white": (255, 255, 255),
    "blue": (67, 142, 219),
    "darkblue": (0, 60, 130),
    "gray": (200, 200, 200),
}

# 300dpi 下的常见证件照像素尺寸
SIZES = {
    "一寸": (295, 413),
    "二寸": (413, 579),
    "小二": (260, 378),
    "大一寸": (330, 450),
    "1r": (295, 413),
    "2r": (413, 579),
}

SUPPORTED = {".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff", ".webp"}


def parse_color(text):
    key = text.lower()
    if key in COLORS:
        return COLORS[key]
    t = text.lstrip("#")
    if len(t) == 6:
        try:
            return tuple(int(t[i:i + 2], 16) for i in (0, 2, 4))
        except ValueError:
            pass
    raise SystemExit(f"不认识的底色: {text}（可用 red/white/blue/darkblue/darkred/gray 或 #RRGGBB）")


def parse_size(text):
    if not text or text == "keep":
        return None
    if text in SIZES:
        return SIZES[text]
    try:
        w, h = text.lower().split("x")
        return int(w), int(h)
    except ValueError:
        raise SystemExit(f"不认识的尺寸: {text}（可用 一寸/二寸/小二/大一寸 或 宽x高）")


def estimate_bg(rgb, bg_mask):
    """从人物轮廓外的高置信背景区取样, 中位数当旧底色。"""
    h, w = bg_mask.shape
    band = max(2, int(min(h, w) * 0.03))
    pts = []
    ys = range(0, h, max(1, h // 150))
    xs = list(range(0, w, max(1, w // 150)))
    for y in ys:
        for x in list(range(0, band)) + list(range(w - band, w)):
            if bg_mask[y, x]:
                pts.append(rgb[y, x])
    for x in xs:
        for y in list(range(0, band)) + list(range(h - band, h)):
            if bg_mask[y, x]:
                pts.append(rgb[y, x])
    if len(pts) < 20:
        return np.array([255.0, 255.0, 255.0])
    return np.median(np.array(pts, dtype=np.float32), axis=0)


def shrink_alpha(alpha01, px):
    """边缘整体内收若干像素, 收掉一圈旧底色光晕。进出都是 0..1。"""
    if px <= 0:
        return alpha01.astype(np.float32)
    import cv2
    k = np.ones((3, 3), np.uint8)
    a = (np.clip(alpha01, 0, 1) * 255).astype(np.uint8)
    for _ in range(int(px)):
        a = cv2.erode(a, k)
        a = cv2.GaussianBlur(a, (3, 3), 0)
    return a.astype(np.float32) / 255.0


def refine_alpha(rgb, alpha01, *, bg=None, radius=3.0):
    """零权重边缘净化：把软 alpha 斜坡按局部前景色投影收成发丝级边缘。

    抠图模型在发丝/背景交界给的是几十行宽的半透明斜坡（实测胡刚发顶 alpha
    0.03→0.32 缓升 50 行），换底后表现为灰色光晕、细白发丝被吞。这里只动半透明带
    (0.05, 0.95)，用「窗口内置信前景色的局部均值 F」与「置信背景局部均值 B」对
    每个边缘像素的颜色 C 做投影：a' = (C−B)·(F−B) / |F−B|² —— 颜色贴近发丝就抬
    alpha（救回被吞的发丝），贴近旧底就压低（去掉光晕）。F≈B（无颜色对比，如白发
    对白底）时不投影，保住模型原有的判断。核心区 (a≥0.95) 与背景 (a≤0.05) 不动。
    纯 numpy/cv2，零权重，不引入新依赖。
    """
    import cv2

    a = np.clip(alpha01, 0.0, 1.0).astype(np.float32)
    edge = (a > 0.05) & (a < 0.95)
    if not edge.any():
        return a

    rgb32 = rgb.astype(np.float32)
    # 局部前景色 F：只在 a>0.5 的置信区内取色，归一化卷积平滑（不发散进背景）
    fg_mask = (a > 0.5).astype(np.float32)
    if float(fg_mask.sum()) < 50:
        return a
    fg_rgb = rgb32 * fg_mask[..., None]
    fg_sum = cv2.GaussianBlur(fg_rgb, (0, 0), radius)
    fg_w = cv2.GaussianBlur(fg_mask, (0, 0), radius)[..., None]
    F = fg_sum / np.clip(fg_w, 1e-4, None)

    # 局部背景色 B：置信背景 (a<=0.05) 的局部均值；窗口里没有就退回整体旧底色
    if bg is None:
        bg = np.array([255.0, 255.0, 255.0], np.float32)
    bg_mask = (a <= 0.05).astype(np.float32)
    bg_rgb = rgb32 * bg_mask[..., None]
    b_sum = cv2.GaussianBlur(bg_rgb, (0, 0), radius)
    b_w = cv2.GaussianBlur(bg_mask, (0, 0), radius)[..., None]
    B = np.where(b_w > 1e-3, b_sum / np.clip(b_w, 1e-4, None), bg[None, None, :])

    d = F - B
    d2 = (d * d).sum(axis=2)
    # 颜色对比太小（白发对白底之类）不投影，保住模型判断
    ok = (d2 > 250.0) & edge
    if not ok.any():
        return a
    a_proj = ((rgb32 - B) * d).sum(axis=2) / np.clip(d2, 1e-4, None)
    out = np.where(ok, np.clip(a_proj, 0.0, 1.0), a)
    return out.astype(np.float32)


def unmix(rgb, alpha01, old_bg):
    """按 c = a*F + (1-a)*B旧 反解前景色 F（直线 alpha, 边缘不再带旧底色）。"""
    a = alpha01[..., None]
    c = rgb.astype(np.float32)
    fg = (c - (1.0 - a) * old_bg[None, None, :]) / np.clip(a, 1e-3, 1.0)
    fg = np.clip(fg, 0, 255)
    return np.where(a >= 0.999, c, fg)


def over(fg, alpha01, new_bg):
    """new_bg 允许是 (3,) 纯色，也可能是 HxWx3 的逐像素渐变底。"""
    a = alpha01[..., None]
    bg = np.asarray(new_bg, np.float32)
    if bg.ndim == 1:
        bg = bg[None, None, :]
    return np.clip(a * fg + (1.0 - a) * bg, 0, 255).astype(np.uint8)


def make_bg(h, w, c1, c2=None, mode="none"):
    """生成 HxWx3 的背景。mode: none 纯色 / vertical 上→下 / radial 中心→四周。"""
    c1 = np.asarray(c1, np.float32)
    if mode == "none" or c2 is None:
        return c1
    c2 = np.asarray(c2, np.float32)
    if mode == "vertical":
        t = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None, None]
        return c1[None, None, :] * (1.0 - t) + c2[None, None, :] * t
    if mode == "radial":   # 证件照常用的中心打光：中间是 c1，四角渐变成 c2
        yy = np.linspace(-1.0, 1.0, h, dtype=np.float32)[:, None]
        xx = np.linspace(-1.0, 1.0, w, dtype=np.float32)[None, :]
        r = np.clip(np.hypot(xx, yy) / np.sqrt(2.0), 0.0, 1.0)[..., None]
        return c1[None, None, :] * (1.0 - r) + c2[None, None, :] * r
    raise SystemExit(f"不认识的渐变模式: {mode}（none/vertical/radial）")


def _frame_plane(plane, frame_w, frame_h, ox, oy, target, resample):
    """把原图坐标系里的平面平移到取景框再缩放到 target 像素。越界处留 0，由背景补。"""
    h, w = plane.shape[:2]
    x0, y0 = max(ox, 0), max(oy, 0)
    x1, y1 = min(ox + frame_w, w), min(oy + frame_h, h)
    canvas = np.zeros((frame_h, frame_w) + plane.shape[2:], plane.dtype)
    if x1 > x0 and y1 > y0:
        canvas[y0 - oy:y1 - oy, x0 - ox:x1 - ox] = plane[y0:y1, x0:x1]
    return np.asarray(Image.fromarray(canvas).resize(target, resample))


def frame_arrays(fg, alpha, bbox, size, fill, headroom):
    """先取景再合成，这样渐变底永远铺满最终画面而不是原图。

    用 BICUBIC 而不是 LANCZOS：画布外是补的 0，LANCZOS 的负瓣会在人像被裁到的边上振出暗边。
    """
    x0, y0, x1, y1 = bbox
    tw, th = size
    ph = max(8, y1 - y0)
    frame_h = int(round(ph / fill))
    frame_w = int(round(frame_h * tw / th))
    ox = int(round((x0 + x1) / 2 - frame_w / 2))
    oy = int(round(y0 - frame_h * headroom))
    return (_frame_plane(fg, frame_w, frame_h, ox, oy, size, Image.BICUBIC),
            np.clip(_frame_plane(alpha, frame_w, frame_h, ox, oy, size, Image.BILINEAR), 0.0, 1.0))


def stamp_exif(path, dpi=300):
    """piexif 只改 APP1, 不重压缩图像数据。insert 会丢掉 JFIF 密度, 所以这里补写 EXIF 分辨率。"""
    try:
        import piexif
        try:
            ex = piexif.load(str(path))
        except Exception:
            ex = {"0th": {}, "Exif": {}, "GPS": {}, "1st": {}, "Interop": {}, "thumbnail": None}
        t = ex.setdefault("0th", {})
        t[piexif.ImageIFD.XResolution] = (dpi, 1)
        t[piexif.ImageIFD.YResolution] = (dpi, 1)
        t[piexif.ImageIFD.ResolutionUnit] = 2
        piexif.insert(piexif.dump(ex), str(path))
    except ImportError:
        print("  i 未装 piexif, 跳过 EXIF 分辨率（pip install piexif）", file=sys.stderr)
    except Exception as ex:
        print(f"  ! EXIF 分辨率写入失败 {path.name}: {ex}", file=sys.stderr)


@dataclass
class Options:
    bg: tuple = (255, 255, 255)
    bg2: tuple = None
    grad: str = "none"
    size: tuple = None
    fill: float = 0.72
    headroom: float = 0.10
    shrink: int = 1
    post: bool = False
    transparent: bool = False
    dpi: int = 300
    model: str = "modnet"
    color_label: str = "white"

    @property
    def ext(self):
        return ".png" if self.transparent else ".jpg"

    @property
    def bg_desc(self):
        if self.transparent:
            return "transparent"
        return self.color_label if self.grad == "none" else f"{self.color_label}->{self.grad}"


def process_image(im, runner, opts):
    """单张：抠像 -> 反解前景 -> 取景 -> 换底。返回 (图像, 信息)。

    runner 由 matting.get_runner() 给出，签名 runner(rgb_uint8, post) -> alpha01。
    """
    rgb = np.asarray(im, dtype=np.uint8)  # 颜色一律用原图: rembg 新版会把 mask 外像素清零
    alpha = np.asarray(runner(rgb, opts.post), dtype=np.float32)

    old_bg = estimate_bg(rgb, alpha <= 0.08)
    alpha = shrink_alpha(alpha, opts.shrink)
    alpha = refine_alpha(rgb, alpha, bg=old_bg)   # 零权重边缘净化：收软斜坡、救发丝
    ys, xs = np.where(alpha > 0.5)
    if len(xs) < 50:
        raise RuntimeError("没检测到人像")
    bbox = (int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max()))

    fg = unmix(rgb, alpha, old_bg).astype(np.uint8)  # PIL 不接受 float 三通道，且最终也是 8bit
    if opts.size:
        fg, alpha = frame_arrays(fg, alpha, bbox, opts.size, opts.fill, opts.headroom)

    if opts.transparent:
        out_img = Image.fromarray(np.dstack([fg, (np.clip(alpha, 0, 1) * 255).astype(np.uint8)]), "RGBA")
    else:
        h, w = alpha.shape
        bg = make_bg(h, w, opts.bg, opts.bg2, opts.grad)
        out_img = Image.fromarray(over(fg, alpha, bg), "RGB")
    return out_img, {"old_bg": tuple(int(v) for v in old_bg),
                     "person_h": int(bbox[3] - bbox[1]),
                     "bbox": bbox}


def save_result(out_img, path, opts, src_name=""):
    path = Path(path)
    if opts.transparent:
        out_img.save(path, format="PNG", dpi=(opts.dpi, opts.dpi))
        return path
    out_img.save(path, format="JPEG", quality=95, optimize=True, subsampling=0,
                 dpi=(opts.dpi, opts.dpi))
    stamp_exif(path, opts.dpi)
    return path


def write_manifest(out_dir, opts, total, done, failed, tool="swap_bg.py"):
    """换底流水记录，方便回溯哪张出自哪批参数。"""
    manifest = {
        "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "tool": tool,
        "model": opts.model,
        "background": None if opts.transparent else list(opts.bg),
        "gradient": opts.grad if opts.grad != "none" else None,
        "background2": list(opts.bg2) if opts.bg2 else None,
        "size": list(opts.size) if opts.size else "keep",
        "fill": opts.fill,
        "headroom": opts.headroom,
        "shrink": opts.shrink,
        "post": opts.post,
        "dpi": opts.dpi,
        "total": total,
        "done": done,
        "failed": failed,
    }
    p = Path(out_dir) / "_manifest.json"
    p.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), "utf-8")
    return p


def main():
    ap = argparse.ArgumentParser(description="证件照批量换底色")
    ap.add_argument("--in", dest="src", required=True, help="图片或目录")
    ap.add_argument("--out", required=True, help="输出目录")
    ap.add_argument("--color", default="white", help="red/white/blue/darkblue/darkred/gray 或 #RRGGBB")
    ap.add_argument("--color2", default=None, help="渐变第二色，配合 --grad 用")
    ap.add_argument("--grad", default="none", choices=["none", "vertical", "radial"],
                    help="背景渐变：none 纯色 / vertical 上下 / radial 中心向四周")
    ap.add_argument("--size", default="keep", help="keep/一寸/二寸/小二/大一寸 或 宽x高")
    ap.add_argument("--fill", type=float, default=0.72, help="人像占画面高度比例")
    ap.add_argument("--headroom", type=float, default=0.10, help="头顶留白占画面高度比例")
    ap.add_argument("--transparent", action="store_true", help="输出透明底 PNG, 不换色")
    ap.add_argument("--shrink", type=int, default=1, help="边缘内收像素, 去光晕; 0 关闭")
    ap.add_argument("--post", action="store_true", help="对 mask 做闭运算/填洞, 边缘更干净")
    ap.add_argument("--model", default="modnet", help="抠图模型名，见 matting.MODELS")
    ap.add_argument("--dpi", type=int, default=300)
    ap.add_argument("--limit", type=int, default=0, help="只处理前 N 张, 试跑用")
    args = ap.parse_args()

    opts = Options(bg=parse_color(args.color), size=parse_size(args.size), fill=args.fill,
                   headroom=args.headroom, shrink=args.shrink, post=args.post,
                   transparent=args.transparent, dpi=args.dpi, model=args.model,
                   color_label=args.color, grad=args.grad,
                   bg2=parse_color(args.color2) if args.color2 else None)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    src = Path(args.src)
    files = [src] if src.is_file() else sorted(p for p in src.rglob("*") if p.suffix.lower() in SUPPORTED)
    if args.limit:
        files = files[: args.limit]
    if not files:
        raise SystemExit(f"没找到图片: {src}")

    print(f"加载模型 {opts.model} ...")
    runner = matting.get_runner(opts.model)

    done, failed = 0, []
    for i, f in enumerate(files, 1):
        try:
            im = Image.open(f).convert("RGB")
            w0, h0 = im.size
            out_img, info = process_image(im, runner, opts)
            jp = out_dir / (f.stem + opts.ext)
            save_result(out_img, jp, opts, f.name)
            done += 1
            print(f"[{i}/{len(files)}] {f.name} {w0}x{h0} 旧底≈{info['old_bg']} "
                  f"人像{info['person_h']}px -> {jp.name} {out_img.size[0]}x{out_img.size[1]}")
        except Exception as ex:
            failed.append({"file": f.name, "error": str(ex)})
            print(f"[{i}/{len(files)}] 失败 {f.name}: {ex}", file=sys.stderr)

    write_manifest(out_dir, opts, len(files), done, failed)
    print(f"\n完成 {done}/{len(files)} -> {out_dir}")
    if failed:
        print(f"失败 {len(failed)} 张，明细见 {out_dir / '_manifest.json'}")


if __name__ == "__main__":
    main()
