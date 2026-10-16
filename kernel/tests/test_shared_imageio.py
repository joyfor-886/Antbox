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

def test_printable_dpi_matches_brief_numbers():
    """§F1「A4@300dpi 需长边约 2480px」/ §6.6「1280px 长边 ≈150dpi」，验收要 ≤5% 对齐。"""
    a4 = imageio.printable_dpi(2480)
    assert a4.needs_long_side == 2480
    assert abs(a4.printable_dpi - 300) < 1
    assert a4.level == "good"

    wx = imageio.printable_dpi(1280, 720)
    assert 145 <= wx.printable_dpi <= 160, f"微信压缩档应该落在约 150dpi，实得 {wx.printable_dpi}"
    assert wx.level == "insufficient"
    assert "原图" in wx.message                      # §6.6：低于 200dpi 必须提示发原图


def test_printable_dpi_conservative_axis_is_also_reported():
    e = imageio.printable_dpi(3508)
    assert abs(e.conservative_dpi - 300) < 1          # 长边↔297mm 那个数
    assert e.printable_dpi > e.conservative_dpi


def test_unknown_page_raises_clearly():
    with pytest.raises(ValueError):
        imageio.printable_dpi(1000, page="b5")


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


def test_stamp_dpi_failure_is_not_fatal(tmp_path):
    """没装 piexif 也要出片：返回 False，别让一次导出整体失败。"""
    p = imageio.save_image(_img(100, 100), tmp_path / "q.jpg")
    assert imageio.stamp_dpi(p, 300) in (True, False)


def test_describe_reads_header_without_full_decode(tmp_path):
    p = tmp_path / "d.jpg"
    Image.fromarray(_img(1000, 500)).save(p)
    d = imageio.describe(p)
    assert d["long_side"] == 1000
    assert d["estimate"]["needs_long_side"] == 2480
