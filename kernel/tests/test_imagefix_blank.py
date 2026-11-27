import cv2
import numpy as np

from kernel.engine.imagefix import blank


def _paper(h=1400, w=1000, level=245):
    rng = np.random.default_rng(7)
    base = np.full((h, w, 3), level, np.uint8)
    noise = rng.normal(0, 3, (h, w, 1)).astype(np.int16)
    return np.clip(base.astype(np.int16) + noise, 0, 255).astype(np.uint8)


def test_clean_blank_is_blank():
    res = blank.analyze_blank(_paper())
    assert res["blank"] is True
    assert res["coverage"] < 0.001


def test_blank_with_scanner_dark_border_is_blank():
    img = _paper()
    img[:90, :] = 12
    img[-90:, :] = 12
    img[:, :40] = 10
    res = blank.analyze_blank(img)
    assert res["blank"] is True
    assert res["trimmed"]["top"] > 0 or res["trimmed"]["bottom"] > 0


def test_page_with_printed_block_is_not_blank():
    img = _paper()
    cv2.rectangle(img, (120, 200), (880, 260), (25, 25, 25), -1)
    for y in range(340, 1200, 46):
        cv2.line(img, (140, y), (760, y), (60, 60, 60), 3)
    res = blank.analyze_blank(img)
    assert res["blank"] is False
    assert res["coverage"] > 0.0015


def test_single_printed_line_is_not_blank():
    img = _paper()
    cv2.line(img, (160, 700), (840, 700), (40, 40, 40), 5)
    res = blank.analyze_blank(img)
    assert res["blank"] is False


def test_dark_border_does_not_mask_content():
    img = _paper()
    img[:100, :] = 8
    img[-100:, :] = 8
    cv2.rectangle(img, (200, 400), (800, 460), (20, 20, 20), -1)
    res = blank.analyze_blank(img)
    assert res["blank"] is False


def test_faint_small_mark_is_suspect_not_blank():
    img = _paper()
    cv2.line(img, (300, 700), (380, 700), (160, 160, 160), 2)
    res = blank.analyze_blank(img)
    assert res["category"] == "suspect"
    assert res["blank"] is False
    assert res["uncertain"] is True
