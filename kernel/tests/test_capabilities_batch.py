"""批量套打能力：载入点建议类别/列关联 + OCR 降级不拖垮几何识别。"""

import numpy as np
import pytest

from kernel.api.errors import KernelError
from kernel.capabilities import batch


class _Result:
    def __init__(self, w, h):
        self.width, self.height = w, h


class _Ref:
    def __init__(self, rgb):
        self.rgb = rgb
        self.result = _Result(rgb.shape[1], rgb.shape[0])


class _Ctx:
    def __init__(self, rgb):
        self._ref = _Ref(rgb)
        self.warnings = []

    def image_from(self, input):
        return self._ref

    def warn(self, code, message, **details):
        self.warnings.append({"code": code, "message": message})


def _blank(w=800, h=600):
    return np.full((h, w, 3), 255, dtype=np.uint8)


def _draw_template(rgb):
    import cv2
    cv2.line(rgb, (200, 300), (600, 300), (0, 0, 0), 2)          # 填空线
    cv2.rectangle(rgb, (620, 100), (740, 260), (0, 0, 0), 2)    # 竖长照片框
    return rgb


def test_field_type_geometry():
    assert batch._field_type({"type": "box", "w": 100, "h": 140}) == "photo"
    assert batch._field_type({"type": "box", "w": 140, "h": 100}) == "text"
    assert batch._field_type({"type": "cell", "w": 60, "h": 90}) == "photo"
    assert batch._field_type({"type": "underline", "w": 300, "h": 40}) == "text"


def test_match_column_aliases_both_sides():
    cols = ["姓名", "部门", "工号", "照片文件名"]
    assert batch._match_column("编号：", cols) == "工号"
    assert batch._match_column("姓名", cols) == "姓名"
    assert batch._match_column("照片", cols) == "照片文件名"
    assert batch._match_column("无关词", cols) is None


def test_photo_column_heuristic():
    assert batch._photo_column(["姓名", "照片文件名"]) == "照片文件名"
    assert batch._photo_column(["name", "dept"]) is None


def test_nearest_label_left_and_above():
    slot = {"x": 200, "y": 228, "w": 400, "h": 74}
    left = {"text": "姓名：", "x": 120, "y": 270, "w": 70, "h": 30}
    above = {"text": "照片", "x": 640, "y": 60, "w": 60, "h": 30}
    far = {"text": "部门：", "x": 20, "y": 500, "w": 70, "h": 30}
    assert batch._nearest_label(slot, [far, left]) is left
    box = {"x": 620, "y": 100, "w": 120, "h": 160}
    assert batch._nearest_label(box, [above, far]) is above
    assert batch._nearest_label(slot, [far]) is None
    # 竖长框不得抢走远处左邻标签（左邻上限按标签高度，不按框高）
    assert batch._nearest_label({"x": 620, "y": 100, "w": 120, "h": 430}, [left]) is None


def test_detect_slots_attaches_suggestions(monkeypatch):
    rgb = _draw_template(_blank())
    labels = [
        {"text": "姓名：", "x": 120, "y": 270, "w": 70, "h": 30,
         "fontSizePx": 30, "font": {"key": "song", "label": "宋体", "css": "serif", "score": 0.8},
         "column": "姓名", "confidence": 0.9},
    ]
    monkeypatch.setattr(batch, "_ocr_labels", lambda ref, cols: (labels, "test"))
    ctx = _Ctx(rgb)
    out = batch.detect_slots(ctx, {"columns": ["姓名", "照片文件名"]})
    assert out["engine"] == "test"
    assert out["labels"] == labels
    by_type = {s["type"]: s for s in out["slots"]}
    under = by_type["underline"]
    assert under["field_type"] == "text"
    assert under["label"] == "姓名："
    assert under["column"] == "姓名"
    assert under["font"]["label"] == "宋体"
    photo = next(s for s in out["slots"] if s["field_type"] == "photo")
    assert photo["type"] in ("box", "cell")
    assert photo["label"] is None
    assert photo["column"] == "照片文件名"   # 无标签 → 照片列启发
    assert ctx.warnings == []


def test_detect_slots_ocr_missing_degrades(monkeypatch):
    rgb = _draw_template(_blank())

    def boom(ref, cols):
        raise KernelError("DEPENDENCY_MISSING", "缺 OCR 引擎", retryable=False)

    monkeypatch.setattr(batch, "_ocr_labels", boom)
    ctx = _Ctx(rgb)
    out = batch.detect_slots(ctx, {"columns": ["姓名"]})
    assert out["count"] >= 2                     # 几何候选照常
    assert out["labels"] == [] and out["engine"] == "none"
    assert all(s["column"] is None for s in out["slots"])
    assert len(ctx.warnings) == 1
    assert ctx.warnings[0]["code"] == "DEPENDENCY_MISSING"


def test_detect_slots_columns_bad_request():
    ctx = _Ctx(_blank())
    with pytest.raises(KernelError):
        batch.detect_slots(ctx, {"columns": "姓名"})