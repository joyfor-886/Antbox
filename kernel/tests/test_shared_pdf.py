"""kernel/shared/pdf.py 的测试：安全边距不裁内容、不拉伸、只缩不放、PDF 结构自洽。"""

import re
from datetime import date
from pathlib import Path

import numpy as np
import pytest
from PIL import Image
import io

from kernel.shared import pdf


def _content(w, h):
    """四周画 1px 黑框：内容有没有被裁掉，看这四条边还在不在就知道。"""
    a = np.full((h, w, 3), 255, dtype=np.uint8)
    a[:, :] = 255
    a[:2, :] = 0
    a[-2:, :] = 0
    a[:, :2] = 0
    a[:, -2:] = 0
    return a


# ---------- 版面 ----------

def test_a4_at_300dpi_pixel_size():
    assert pdf.page_px("a4", 300) == (2480, 3508)
    assert pdf.page_pt("a4") == (595.28, 841.89)


def test_margin_is_three_mm_by_default():
    canvas, pl = pdf.compose_page(_content(2400, 3400), page="a4", dpi=300)
    assert pl.margin == int(round(3.0 / pdf.MM_PER_IN * 300)) == 35


@pytest.mark.parametrize("w,h", [(2400, 3400), (3400, 2400), (100, 100), (4000, 4000), (2000, 200)])
def test_safe_margin_never_crops_content(w, h):
    """§8「无任何一页切到题干/页码/装订线」：内容矩形必须在边距之内，且四边完整保留。"""
    canvas, pl = pdf.compose_page(_content(w, h), page="a4", dpi=300, margin_mm=3.0)
    assert pl.inside(), f"越界：{pl.rect} vs canvas {pl.canvas} margin {pl.margin}"
    x, y, fw, fh = pl.rect
    placed = canvas[y:y + fh, x:x + fw]
    assert placed.shape[:2] == (fh, fw)
    assert (placed[:2, :].mean() < 250) and (placed[-2:, :].mean() < 250), "上下边被裁"
    assert (placed[:, :2].mean() < 250) and (placed[:, -2:].mean() < 250), "左右边被裁"
    m = pl.margin
    assert (canvas[:m, :] == 255).all() and (canvas[:, :m] == 255).all(), "边距区被内容占掉"


def test_small_content_is_not_upscaled():
    """只缩不放：100×100 的页面贴到 A4 上仍是 100px，宁可留白也不放大造糊。"""
    canvas, pl = pdf.compose_page(_content(100, 100), dpi=300)
    assert pl.rect[2:] == (100, 100)
    assert pl.scaled is False
    assert canvas.shape[:2] == (3508, 2480)


def test_aspect_ratio_is_preserved_not_stretched():
    canvas, pl = pdf.compose_page(_content(3000, 1000), dpi=300)
    x, y, w, h = pl.rect
    assert abs(w / h - 3.0) < 0.01, "被拉伸填满了"
    assert w <= 2480 - 2 * pl.margin


def test_margin_bounds_reject_out_of_range():
    """§F7 自 2026-12-01 放宽到 0–30mm：越界要报错，静默钳值会让人以为边距生效了。"""
    for bad in (-1, 30.5, 40):
        with pytest.raises(ValueError):
            pdf.compose_page(_content(800, 800), margin_mm=bad)
    pdf.compose_page(_content(800, 800), margin_mm=0)
    pdf.compose_page(_content(800, 800), margin_mm=30)


def test_margin_extremes_still_produce_a_usable_page():
    """0mm 与 30mm 是 §F7 的两个端点：端点上仍要出得来图，且边距值如实反映在矩形里。"""
    _, tight = pdf.compose_page(_content(500, 500), dpi=72, margin_mm=0)
    assert tight.margin == 0 and tight.inside()
    _, wide = pdf.compose_page(_content(500, 500), dpi=72, margin_mm=30)
    assert wide.margin == round(30 / pdf.MM_PER_IN * 72) and wide.inside()


def test_orientation_keep_does_not_rotate():
    """方向纠正属于 §F5 算法层，底座不许自作主张转方向。"""
    canvas, pl = pdf.compose_page(_content(2000, 500), orientation="keep")
    assert pl.landscape is False
    assert pl.rect[2] > pl.rect[3], "内容被转成竖的了"


def test_orientation_auto_follows_content():
    canvas, pl = pdf.compose_page(_content(2000, 500), orientation="auto")
    assert pl.landscape is True
    assert canvas.shape[:2] == (2480, 3508)


# ---------- 拼版 ----------

def test_nup_two_halves_the_sheet_without_cropping():
    sheets = pdf.compose_sheet([_content(2000, 2600), _content(2000, 2600), _content(2000, 2600)],
                               nup=2, dpi=300, margin_mm=3)
    assert len(sheets) == 2
    canvas, places = sheets[0]
    assert len(places) == 2
    assert all(p.inside() for p in places)
    (x1, y1, _, h1), (x2, y2, _, h2) = places[0].rect, places[1].rect
    assert y1 < y1 + h1 <= y2 < y2 + h2, "上下两格重叠或越界"
    assert len(sheets[1][1]) == 1, "第三页应单独成张"


def test_nup_only_supports_one_and_two():
    with pytest.raises(ValueError):
        pdf.compose_sheet([_content(400, 400)], nup=4)


# ---------- PDF 结构 ----------

def _read_pdf(path):
    """自己解析一遍 xref：偏移错位会让 CUPS/驱动静默拒收，只能逐字节回读才验得出。"""
    raw = path.read_bytes()
    assert raw.startswith(b"%PDF-1.")
    assert raw.rstrip().endswith(b"%%EOF")
    m = re.search(rb"startxref\s+(\d+)\s+%%EOF", raw)
    assert m, "找不到 startxref"
    xref_at = int(m.group(1))
    assert raw[xref_at:xref_at + 4] == b"xref", "startxref 没指到 xref 表上"

    # 表体形如 b"xref\n0 N\n<20字节条目>..."：subsection 头是第 2 行，随后 N 条各 20 字节
    lines = raw[xref_at:].split(b"\n")
    assert lines[0] == b"xref"
    first, count = (int(v) for v in lines[1].split())
    assert first == 0
    table = raw[xref_at + len(b"xref\n") + len(lines[1]) + 1:]
    entries = []
    for i in range(count):
        line = table[i * 20:(i + 1) * 20]
        assert len(line) == 20, f"xref 第 {i} 条长度 {len(line)}≠20，驱动会拒收"
        assert line.endswith(b" \n") or line.endswith(b"\r\n"), f"第 {i} 条行尾不是 2 字节 EOL"
        off, gen, kind = line.split()
        entries.append((int(off), int(gen), kind.decode()))
    assert entries[0] == (0, 65535, "f"), "空闲表项写错"
    assert all(e[2] == "n" for e in entries[1:])
    assert int(re.search(rb"/Size (\d+)", raw).group(1)) == count
    return raw, count, entries


def _assert_offsets_point_at_objects(raw, entries):
    """每条 `n` 项的偏移都必须正好落在 "<i> 0 obj" 的字节上。"""
    for i, (off, _gen, kind) in enumerate(entries[1:], start=1):
        tag = f"{i} 0 obj".encode()
        assert raw[off:off + len(tag)] == tag, f"对象 {i} 偏移错位：{off}"


def test_pdf_object_offsets_are_correct_and_pages_are_declared(tmp_path):
    canvases = [pdf.compose_page(_content(2000, 2600), dpi=300)[0] for _ in range(3)]
    out = pdf.to_pdf(canvases, tmp_path / "试卷.pdf", page="a4", dpi=300, title="三年级数学")
    raw, size, entries = _read_pdf(out)
    assert size == 13                    # Catalog+Pages+3×(Page+Content+Image)+Info
    _assert_offsets_point_at_objects(raw, entries)
    assert b"/Count 3" in raw
    assert raw.count(b"/Type /Page ") == 3
    assert b"/Producer (AntToolbox kernel)" in raw          # Info 对象带上了
    assert b"MediaBox [0 0 595.28 841.89]" in raw


def test_pdf_title_escapes_parentheses(tmp_path):
    """PDF 字符串里裸括号会截断对象，标题带 () 也不能把文件写坏。"""
    out = pdf.to_pdf([pdf.compose_page(_content(800, 1000), dpi=300)[0]],
                     tmp_path / "t.pdf", title="三年(上) 数学 (1)")
    raw = out.read_bytes()
    assert rb"\(" in raw and rb"\)" in raw
    _read_pdf(out)


def test_pdf_embeds_jpeg_with_matching_pixel_dims(tmp_path):
    canvas, pl = pdf.compose_page(_content(1500, 2000), dpi=300)
    out = pdf.to_pdf([canvas], tmp_path / "一页.pdf", dpi=300)
    raw = out.read_bytes()
    assert b"/Filter /DCTDecode" in raw
    m = re.search(rb"/Width (\d+) /Height (\d+)", raw)
    assert m and (int(m.group(1)), int(m.group(2))) == (canvas.shape[1], canvas.shape[0])
    assert (pl.canvas[0], pl.canvas[1]) == (canvas.shape[1], canvas.shape[0])
    assert raw.count(b"stream") >= 2


def test_pdf_accepts_existing_jpeg_paths_without_recompression(tmp_path):
    """已有成品图（engine 的输出）直接嵌入，不再重编码 —— 二次压缩就是二次缩放的另一半。"""
    p = tmp_path / "page.jpg"
    Image.fromarray(_content(1200, 1600)).save(p, quality=95)
    out = pdf.to_pdf([p], tmp_path / "引用.pdf")
    raw = out.read_bytes()
    m = re.search(rb"/Width (\d+) /Height (\d+)", raw)
    assert (int(m.group(1)), int(m.group(2))) == (1200, 1600)
    with Image.open(io.BytesIO(raw[raw.index(b"/Filter /DCTDecode"):].split(b"stream\n", 1)[1]
                               .rsplit(b"\nendstream", 1)[0])) as im:
        assert im.size == (1200, 1600)


def test_content_streams_are_real_stream_objects(tmp_path):
    """回归用：曾经把 /Contents 写成裸 `q ... Q`（没有 /Length 字典 + stream 包装）。
    那种 PDF 结构上能打开、尺寸也对，但**整页空白** —— Quartz 实测渲染不出内容。
    """
    canvas = pdf.compose_page(_content(1200, 1600), dpi=300)[0]
    out = pdf.to_pdf([canvas, canvas], tmp_path / "cs.pdf")
    raw = out.read_bytes()
    assert raw.count(b">>\nstream\nq ") == 2, "内容流没有用流对象包起来"
    for m in re.finditer(rb"<< /Length (\d+) >>\nstream\n", raw):
        ln = int(m.group(1))
        start = m.end()
        assert raw[start + ln:start + ln + len(b"\nendstream")] == b"\nendstream", "流长度对不上"


@pytest.mark.skipif(not __import__("shutil").which("qlmanage"),
                    reason="只有 macOS 的 Quartz 能证明这页 PDF 真渲染得出内容")
def test_rendered_page_has_visible_content(tmp_path):   # pragma: no cover
    """结构自洽不等于能打出来：这一条用系统渲染器把 PDF 变成像素再查内容。"""
    import subprocess
    # 内容中间放一大块实心黑：缩略图只有 600px 高，2px 的边框会被抗锯齿冲淡，
    # 用大面积色块才判得出「内容到底渲染没渲染」。
    body = _content(1200, 1600)
    body[400:800, 300:900] = 0
    canvas = pdf.compose_page(body, dpi=300)[0]
    out = pdf.to_pdf([canvas], tmp_path / "v.pdf")
    subprocess.run(["qlmanage", "-t", "-s", "600", "-o", str(tmp_path), str(out)],
                   capture_output=True)
    png = tmp_path / "v.pdf.png"
    if not png.is_file():
        # 之前这里写「本机没有 qlmanage」是错的：qlmanage 可能装了但渲染失败
        # （例如沙箱里 Quartz 初始化被拒：`sandbox initialization failed`）。
        # 如实说明是「渲染器不可用」，别把人往「缺工具」上带偏。
        pytest.skip("系统 PDF 渲染器 qlmanage 不可用（未安装或沙箱内渲染被拒），无法验证真渲染")
    a = np.asarray(Image.open(png).convert("L"))
    assert (a < 128).sum() > 0, "渲染出来一片空白：内容流又写坏了"
    assert (a[:20, :] == 255).all(), "缩略图顶部边距区不该有内容"


def test_gray_array_produces_device_gray(tmp_path):
    arr = np.full((300, 200), 128, dtype=np.uint8)
    out = pdf.to_pdf([arr], tmp_path / "灰.pdf")
    assert b"/ColorSpace /DeviceGray" in out.read_bytes()


def test_export_reports_cropping_and_naming(tmp_path):
    res = pdf.export([_content(2000, 2600)], tmp_path / "批量.pdf", margin_mm=3)
    assert res["cropped"] == []
    assert res["sheets"] == 1
    assert Path(res["pdf"]).is_file()


# ---------- 命名 ----------

def test_out_name_pattern():
    n = pdf.out_name("张三", date(2026, 10, 17), 3)
    assert n == "张三_20261017_03.pdf"
    assert re.match(r"^[^/\\:*?\"<>|]+_\d{8}_\d{2}\.pdf$", n)


def test_out_name_strips_illegal_chars_and_pads():
    assert pdf.out_name('李四/坏*名', date(2026, 1, 2), 12, "PDF").startswith("李四坏名_20260102_12.")
    assert pdf.out_name("   ", date(2026, 1, 2), "007").endswith("_007.pdf")
    assert pdf.out_name("王五", date(2026, 1, 2), 7).count("_") == 2


# ---------- 自定义纸张（批量套打/拼版） ----------

def test_to_pdf_custom_page_mm_writes_media_box(tmp_path):
    """page_mm 给定后页面尺寸必须按 mm 写进 MediaBox，不能用 A4 预设。"""
    out = tmp_path / "custom.pdf"
    pdf.to_pdf([_content(1000, 1500)], out, page_mm=(100.0, 150.0), title="套打")
    data = out.read_bytes()
    # 100mm=283.46pt / 150mm=425.20pt
    assert b"/MediaBox [0 0 283.46 425.20]" in data


def test_to_pdf_custom_page_mm_rejects_out_of_range(tmp_path):
    with pytest.raises(ValueError):
        pdf.to_pdf([_content(100, 100)], tmp_path / "bad.pdf", page_mm=(5.0, 100.0))


# ---------- 标准纸扩展 / 自定义尺寸 / 文件缩放 ----------

def test_preset_sizes_are_mm_accurate():
    assert pdf.page_px("a5", 300) == (1748, 2480)
    assert pdf.page_px("a3", 300) == (3508, 4961)
    assert pdf.page_px((148.0, 210.0), 300) == (1748, 2480), "自定义尺寸要和同尺寸预设一致"


def test_custom_page_size_is_validated():
    with pytest.raises(ValueError, match="50"):
        pdf.compose_page(_content(800, 800), page=(10, 210))
    with pytest.raises(ValueError, match="未知纸张"):
        pdf.compose_page(_content(800, 800), page="a7")
    canvas, pl = pdf.compose_page(_content(800, 800), page={"w_mm": 148, "h_mm": 210}, dpi=300)
    assert pl.canvas == (1748, 2480)


def test_scale_shrinks_inside_the_printable_box():
    """scale<1 = 文件缩小留白：放置矩形按比例变小、仍居中、仍守边距。"""
    _, full = pdf.compose_page(_content(1200, 1600), page="a4", dpi=300, margin_mm=0)
    _, half = pdf.compose_page(_content(1200, 1600), page="a4", dpi=300, margin_mm=0, scale=0.5)
    fx, fy, fw, fh = full.rect
    hx, hy, hw, hh = half.rect
    assert abs(hw / fw - 0.5) < 0.01 and abs(hh / fh - 0.5) < 0.01
    assert abs((hx + hw / 2) - (fx + fw / 2)) <= 1 and abs((hy + hh / 2) - (fy + fh / 2)) <= 1
    assert half.inside() is True


def test_scale_above_one_enlarges_and_reports_the_crop():
    """scale>1 = 放大裁边：必须真的变大，且 inside() 如实报 False（界面据此提示会裁到内容）。

    用一张 100% 恰好铺满可印区的图（2400×3400 @300dpi ≈ A4 内沿）放大 1.2 倍，
    它一定越界；小图放大后可能仍装得下，那不算裁切 —— 判据看的是与可印区的关系，不是倍数。
    """
    _, big = pdf.compose_page(_content(2400, 3400), page="a4", dpi=300, margin_mm=0, scale=1.2)
    _, one = pdf.compose_page(_content(2400, 3400), page="a4", dpi=300, margin_mm=0)
    assert abs(big.rect[2] / one.rect[2] - 1.2) < 0.01
    assert big.inside() is False, "放大到超出可印区却不报裁切，就是在静默切内容"


def test_scale_bounds_are_enforced():
    for bad in (0.1, 3.0):
        with pytest.raises(ValueError):
            pdf.compose_page(_content(400, 600), scale=bad)
    pdf.compose_page(_content(400, 600), scale=pdf.SCALE_MIN)
    pdf.compose_page(_content(400, 600), scale=pdf.SCALE_MAX)
