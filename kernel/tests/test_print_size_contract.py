"""打印中心物理尺寸合同：内核 PDF 与 Web 打印文档必须落在同一个物理矩形。

合同值在 `docs/print-size-contract.json`；`web/src/lib/imagefix/print-size-contract.test.ts`
读同一份文件。两边任一改坏，都会有一侧红 —— 这是 Phase 0 的验收门禁（§7）。
"""

import json
from pathlib import Path

import numpy as np
import pytest

from kernel.shared import imageio, pdf

CONTRACT_PATH = Path(__file__).resolve().parents[2] / "docs" / "print-size-contract.json"


def _contract() -> dict:
    return json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))


def _content(w: int, h: int) -> np.ndarray:
    return np.full((h, w, 3), 255, dtype=np.uint8)


def test_contract_file_is_the_a4_300dpi_baseline():
    c = _contract()
    assert c["paper"] == "a4"
    assert c["paperMm"] == [210, 297]
    assert c["pagePx"] == list(pdf.page_px("a4", 300))
    assert c["pagePt"] == list(pdf.page_pt("a4"))
    assert [s["name"] for s in c["samples"]] == ["500x700", "1080x2400", "2480x3508"]


@pytest.mark.parametrize("sample", _contract()["samples"], ids=lambda s: s["name"])
def test_pdf_placement_matches_the_same_physical_rect(sample, tmp_path):
    """三张样张的 PDF 放置矩形必须逐像素等于合同，且 MediaBox 是 A4。"""
    c = _contract()
    out = tmp_path / f"{sample['name']}.pdf"
    made = pdf.export(
        [_content(sample["widthPx"], sample["heightPx"])],
        out,
        page=c["paper"],
        dpi=c["dpi"],
        margin_mm=c["marginMm"],
        orientation="keep",
        scale=1.0,
    )
    placement = made["placements"][0][0]
    assert placement["rect"] == sample["rectPx"]
    assert placement["canvas"] == c["pagePx"]
    assert placement["inside"] is True

    # PDF 页面的物理尺寸与打印文档的 @page 同值：A4 = 595.28×841.89pt。
    data = out.read_bytes()
    assert b"/MediaBox [0 0 595.28 841.89]" in data

    # 像素矩形换算成毫米后也要与合同一致（两条路径共用的换算口径）。
    mm = [round(v / c["dpi"] * 25.4, 4) for v in placement["rect"]]
    assert mm == sample["rectMm"]


def test_photo_and_sra3_paper_are_in_the_shared_table():
    """6 寸照片纸与 SRA3 必须能进内核版面：1200×1800 / 3780×5315 @300dpi。"""
    assert imageio.PAGE_MM["4x6"] == (101.6, 152.4)
    assert imageio.PAGE_MM["sra3"] == (320.0, 450.0)
    assert pdf.page_px("4x6", 300) == (1200, 1800)
    assert pdf.page_px("sra3", 300) == (3780, 5315)


def test_landscape_pdf_matches_the_landscape_print_document(tmp_path):
    """REVIEW-2026-12-03 P1-4：横向打印与横向导出 PDF 必须是同一个物理矩形（A4 横版）。"""
    c = _contract()["landscapeSample"]
    out = tmp_path / "landscape.pdf"
    made = pdf.export(
        [_content(c["widthPx"], c["heightPx"])],
        out,
        page="a4",
        dpi=c["dpi"],
        margin_mm=3,
        orientation="landscape",
        scale=1.0,
    )
    placement = made["placements"][0][0]
    assert placement["rect"] == c["rectPx"]
    assert placement["canvas"] == c["pagePx"]
    assert placement["landscape"] is True
    mm = [round(v / c["dpi"] * 25.4, 4) for v in placement["rect"]]
    assert mm == c["rectMm"]
    assert b"/MediaBox [0 0 841.89 595.28]" in out.read_bytes()
