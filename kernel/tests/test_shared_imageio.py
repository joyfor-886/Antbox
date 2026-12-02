"""kernel/shared/imageio.py 的测试：只缩不放、EXIF 兜底、分辨率评估、格式缺席不崩。"""

import numpy as np
import pytest
from PIL import Image

from kernel.shared import imageio


def _img(w, h, color=(10, 20, 30)):
    return np.full((h, w, 3), color, dtype=np.uint8)


# ---------- 只缩不放（放大造高频那条坑） ----------

def test_downscale_never_upscales():
    """103×155 的低清图曾被「归一到统一尺寸」放大，锐度从 31 冲到 76 —— 假高频。
    归一化必须原样返回小图，让它老老实实走分辨率闸门。
    """
    small = _img(103, 155)
    out = imageio.downscale_to(small, 1024)
    assert out.shape == small.shape
    assert out is small or np.array_equal(out, small)


def test_downscale_reduces_and_keeps_aspect():
    big = _img(2000, 1000)
    out = imageio.downscale_to(big, 1000)
    h, w = out.shape[:2]
    assert max(h, w) <= 1000
    assert abs((w / h) - 2.0) < 0.02


def test_fit_within_does_not_upscale_or_stretch():
    small = _img(200, 100)
    canvas, (x, y, w, h) = imageio.fit_within(small, 2480, 3508)
    assert (w, h) == (200, 100), "小图被放大了"
    assert canvas.shape[:2] == (3508, 2480)
    assert abs(w / h - 2.0) < 1e-6


def test_fit_within_shrinks_keeping_aspect():
    big = _img(4000, 2000)
    _, (x, y, w, h) = imageio.fit_within(big, 1000, 1000)
    assert max(w, h) <= 1000
    assert abs(w / h - 2.0) < 0.02


# ---------- 分辨率评估 ----------

def test_d1_interface_number_is_conservative_dpi():
    """§4.5 D-1：2480 是 A4@300dpi 的**短边**，长边是 3508；界面主数字、判级、
    文案一律用 conservative_dpi（长边↔11.69in）。旧 brief 口径 printable_dpi 仍回显，
    但既不参与判级也不是界面主数字 —— 这组断言就是防它悄悄爬回界面。
    """
    a4 = imageio.printable_dpi(2480)
    assert abs(a4.printable_dpi - 300) < 1             # 旧口径字段保留、值不变
    assert abs(a4.conservative_dpi - 212.1) < 1        # 几何真值：2480/11.69in
    assert a4.needs_long_side == 3508                   # 长边，不是 2480（D-1）
    assert a4.level == "marginal"                       # 212dpi 落在 200~250，不许报 good
    assert a4.message.startswith("约 212 dpi")         # 主数字是 212，不是 300
    assert "3508" in a4.message                        # 达标提示也用几何口径

    wx = imageio.printable_dpi(1280, 720)
    assert 105 <= wx.conservative_dpi <= 115            # 1280 铺 A4 长边实为 109dpi，不是 150
    assert abs(wx.printable_dpi - 154.8) < 1            # 旧口径仍回显
    assert wx.level == "insufficient"
    assert "109" in wx.message and "原图" in wx.message  # §6.6：低于 200dpi 必须提示发原图


def test_d1_full_a4_page_is_reported_as_300_dpi():
    """3508px 长边才是「A4@300dpi 足够」，3508 与此同时是 needs_long_side。"""
    e = imageio.printable_dpi(3508)
    assert abs(e.conservative_dpi - 300) < 1            # 长边↔297mm 那个数
    assert e.printable_dpi > e.conservative_dpi          # 两个字段都保留，不许删
    assert e.level == "good" and "约 300 dpi" in e.message
    assert e.needs_long_side == 3508


def test_unknown_page_raises_clearly_and_b5_is_a_real_preset():
    """2026-12-01 起纸表含 a3…16k：b5 从「未知」变成真预设，未知的仍要明确报错。"""
    with pytest.raises(ValueError, match="未知纸张"):
        imageio.printable_dpi(1000, page="b7")
    est = imageio.printable_dpi(4000, page="b5")
    assert est.page == "b5"
    assert est.needs_long_side == 2953        # B5 长边 250mm=9.84in × 300dpi
    assert "B5" in est.message                # 文案跟着纸走，不再一律喊 A4


# ---------- 读图 / EXIF ----------

def test_read_png_without_exif_does_not_crash(tmp_path):
    p = tmp_path / "a.png"
    Image.fromarray(_img(640, 480)).save(p)
    r = imageio.open_image(p)
    assert r.exif_orientation is None                 # 微信常剥 EXIF：这是正常情况
    assert r.orientation_applied is False
    assert (r.width, r.height) == (640, 480)
    assert r.estimate.long_side == 640


def test_read_applies_exif_orientation(tmp_path):
    """Orientation=6 的竖拍 JPEG：读出来必须已经转正，队列里的长宽才可信。"""
    p = tmp_path / "rot.jpg"
    ex = Image.Exif()
    ex[274] = 6
    Image.fromarray(_img(200, 400)).save(p, exif=ex.tobytes())
    r = imageio.open_image(p)
    assert r.exif_orientation == 6
    assert r.orientation_applied is True
    assert (r.width, r.height) == (400, 200), "方向没归正"


def test_read_with_downscale_marks_flag(tmp_path):
    p = tmp_path / "big.jpg"
    Image.fromarray(_img(3000, 2000)).save(p, quality=90)
    r = imageio.open_image(p, long_side=1024)
    assert r.downscaled is True
    assert r.long_side <= 1024
    assert max(r.source_width, r.source_height) == 3000


def test_oversized_page_is_skipped_not_crash(tmp_path):
    """§F1：超长边 > 12000px 标「跳过」并给原因，不阻塞整批。"""
    p = tmp_path / "huge.png"
    Image.fromarray(_img(13000, 10)).save(p)
    with pytest.raises(imageio.ImageReadError) as e:
        imageio.open_image(p)
    assert e.value.code == "too_large"


def test_missing_file_and_corrupt_are_typed_errors(tmp_path):
    with pytest.raises(imageio.ImageReadError) as e1:
        imageio.open_image(tmp_path / "没有这个.jpg")
    assert e1.value.code == "not_found"

    bad = tmp_path / "坏.jpg"
    bad.write_bytes(b"\xff\xd8\xffnot really a jpeg")
    with pytest.raises(imageio.ImageReadError) as e2:
        imageio.open_image(bad)
    assert e2.value.code in ("corrupt", "missing_dependency")


@pytest.mark.parametrize("ext,lib", [(".heic", "pillow-heif"), (".pdf", "pypdfium2")])
def test_absent_optional_decoder_reports_what_to_install(tmp_path, ext, lib):
    """环境里没装 HEIC/PDF 解码：要给出「装什么 + 备选人工路径」，而不是崩或含糊报错。"""
    p = tmp_path / f"x{ext}"
    p.write_bytes(b"pretend")
    backends = imageio.available_backends()
    installed = backends["heif"] if ext == ".heic" else backends["pdf"]
    try:
        imageio.open_image(p)
    except imageio.ImageReadError as ex:
        assert ex.code in ("missing_dependency", "corrupt")
        if not installed:
            assert ex.code == "missing_dependency"
            assert lib in ex.message, "要指名装哪个包"
            assert "转成" in ex.message or "导出成" in ex.message, "要给店员的替代路径"
    except Exception as ex:                            # noqa: BLE001
        pytest.fail(f"缺席依赖不该抛非受控异常：{type(ex).__name__}: {ex}")
    else:
        pytest.skip(f"本机装了 {lib}，缺席分支这条跑不了")


def test_format_capability_is_reported_not_assumed():
    """CLI status 要能如实说 HEIC/PDF 支不支持（本机两个都不支持，就不许吹成支持）。"""
    b = imageio.available_backends()
    assert set(b) == {"pillow", "heif", "pdf"}
    assert imageio.supports("a.JPG") and imageio.supports("a.pdf")
    assert not imageio.supports("a.docx")


# ---------- 写图 ----------

def test_save_jpeg_carries_dpi(tmp_path):
    p = imageio.save_image(_img(1240, 1748), tmp_path / "out.jpg", dpi=300)
    with Image.open(p) as im:
        assert im.info.get("dpi", (0, 0))[0] == pytest.approx(300, abs=2)


def test_save_png_carries_dpi(tmp_path):
    p = imageio.save_image(_img(300, 300), tmp_path / "out.png", dpi=300)
    with Image.open(p) as im:
        assert im.info.get("dpi")[0] == pytest.approx(300, abs=2)


def test_stamp_dpi_failure_is_not_fatal(tmp_path, monkeypatch):
    """没装 piexif 也要出片：明确返回 False、不抛、且不动已写好的 JPEG。

    （原来断言 `in (True, False)` 恒真，等于什么都没测；这里把 piexif 打成缺席再验。）
    """
    import builtins
    p = imageio.save_image(_img(100, 100), tmp_path / "q.jpg")
    before = p.read_bytes()
    real_import = builtins.__import__

    def no_piexif(name, *args, **kwargs):
        if name == "piexif":
            raise ImportError("piexif 缺席")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", no_piexif)
    assert imageio.stamp_dpi(p, 300) is False
    assert p.read_bytes() == before, "缺席 piexif 不该改动已写好的 JPEG"


def test_pixel_bomb_is_skipped_before_full_decode(tmp_path, monkeypatch):
    """解压炸弹：总像素超上限必须在 im.load() 之前拦下，且回 too_large（不阻塞整批）。

    用 monkeypatch 把上限压到 1000，一张 100×100（10000 像素）的普通 PNG 就成了
    「超上限」，无需真造 60M 像素的大图；同时验 _finish 那条 PDF/后期路径的总像素闸门。
    """
    p = tmp_path / "bomb.png"
    Image.fromarray(_img(100, 100)).save(p)
    monkeypatch.setattr(imageio, "MAX_IMAGE_PIXELS", 1000)
    with pytest.raises(imageio.ImageReadError) as e:
        imageio.open_image(p)
    assert e.value.code == "too_large"
    assert "像素" in e.value.message

    # _finish 是 PDF 首页渲染与 EXIF 归正后的共同出口，也要按总像素拦。
    with pytest.raises(imageio.ImageReadError) as e2:
        imageio._finish(Image.fromarray(_img(100, 100)), p, "png",
                        long_side=None, max_long_side=imageio.MAX_LONG_SIDE, page="a4",
                        exif_orientation=None, orientation_applied=False, source_dpi=None)
    assert e2.value.code == "too_large"


def test_describe_reads_header_without_full_decode(tmp_path):
    p = tmp_path / "d.jpg"
    Image.fromarray(_img(1000, 500)).save(p)
    d = imageio.describe(p)
    assert d["long_side"] == 1000
    assert d["estimate"]["needs_long_side"] == 3508     # §4.5 D-1：长边 3508，不是短边 2480


def test_pdf_first_page_renders_when_backend_present(tmp_path):
    """PDF 依赖随包（pypdfium2，BSD-3）：装了就真能读首页成 RGB，不是只报「支持」。

    本条在没装 pypdfium2 的环境跳过（缺席分支由上面 test_absent_optional_decoder 守）。
    """
    if not imageio.available_backends()["pdf"]:
        pytest.skip("本机没装 pypdfium2")
    import numpy as np
    from kernel.shared import pdf
    body = np.full((1600, 1200, 3), 255, np.uint8)
    body[400:800, 300:900] = 0                          # 一块实心黑，证明真渲染出内容
    canvas = pdf.compose_page(body, dpi=300)[0]
    out = tmp_path / "t.pdf"
    pdf.to_pdf([canvas], out)
    r = imageio.open_image(out)
    assert r.width > 1000 and r.height > 1000
    arr = np.asarray(r.rgb if hasattr(r, "rgb") else r.image)
    assert (arr < 128).sum() > 0, "PDF 渲染出来一片白，等于没读到内容"
