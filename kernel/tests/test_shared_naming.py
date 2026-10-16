"""kernel/shared/naming.py 的测试：两种微信命名 + 兜底次序可追溯（§8 排页序 ≥95%）。"""

import os
from datetime import datetime
from pathlib import Path

from kernel.shared import naming


def _touch(tmp_path: Path, name: str, mtime: float | None = None) -> str:
    p = tmp_path / name
    p.write_bytes(b"x")
    if mtime is not None:
        os.utime(p, (mtime, mtime))
    return str(p)


def _mk(y, mo, d, h, mi, s) -> float:
    return datetime(y, mo, d, h, mi, s).timestamp()


# ---------- 解析 ----------

def test_mmexport_ms():
    r = naming.parse_stem("mmexport1699123456789")
    assert r.basis == "mmexport_ms"
    assert abs(r.ts - 1699123456.789) < 0.01


def test_mmexport_epoch_seconds_variant():
    assert naming.parse_stem("mmexport1699123456").basis == "epoch_s"


def test_wechat_image_14digit():
    r = naming.parse_stem("微信图片_20260923154534")
    assert r.basis == "wechat_ts"
    assert datetime.fromtimestamp(r.ts).strftime("%Y%m%d%H%M%S") == "20260923154534"


def test_wechat_image_with_mmssss_suffix():
    """同一秒连存两张：7 位尾巴按 MMSSsss 当同秒内次序用，不能被当成第二个时间戳。"""
    a = naming.parse_stem("微信图片_20260923154534_1030450")
    b = naming.parse_stem("微信图片_20260923154534_1030999")
    assert a.basis == b.basis == "wechat_digit_ts"
    assert datetime.fromtimestamp(a.ts).strftime("%Y%m%d%H%M%S") == "20260923154534"
    assert a.sub < b.sub


def test_wechat_image_collision_counter():
    a = naming.parse_stem("微信图片_20260923154534_1")
    b = naming.parse_stem("微信图片_20260923154534_2")
    assert a.ts == b.ts and a.sub < b.sub


def test_date_only_is_lower_confidence_than_full_timestamp():
    r = naming.parse_stem("微信图片_20260923")
    assert r.basis == "date_only"
    assert naming.BASIS_RANK["date_only"] > naming.BASIS_RANK["wechat_ts"]


def test_unparsable_name_never_raises():
    r = naming.parse_stem("数学第三单元卷")
    assert r.ts is None and r.basis == "filename"


def test_dirty_digits_fall_back_instead_of_guessing():
    """2 月 30 日这类脏数字：算解析失败走兜底，不许抛异常。"""
    r = naming.parse_stem("微信图片_20260230154534")
    assert r.basis in ("filename", "date_only") or r.ts is None


# ---------- 排序与依据 ----------

def test_mmexport_batch_sorted_by_timestamp(tmp_path):
    files = [_touch(tmp_path, f"mmexport169912345{i:04d}.jpg") for i in (3, 1, 2)]
    res = naming.order_paths(files)
    assert [Path(x.path).name for x in res.pages] == [
        "mmexport1699123450001.jpg", "mmexport1699123450002.jpg", "mmexport1699123450003.jpg"]
    assert [p.index for p in res.pages] == [1, 2, 3]
    assert res.basis_counts == {"mmexport_ms": 3}
    assert res.mixed is False and res.unresolved == []


def test_wechat_batch_sorted_with_same_second_tiebreak(tmp_path):
    files = [
        _touch(tmp_path, "微信图片_20260923154540.jpg"),
        _touch(tmp_path, "微信图片_20260923154534_2.jpg"),
        _touch(tmp_path, "微信图片_20260923154534_1.jpg"),
        _touch(tmp_path, "微信图片_20260923154520.jpg"),
    ]
    res = naming.order_paths(files)
    assert [p.name for p in res.pages] == [
        "微信图片_20260923154520.jpg", "微信图片_20260923154534_1.jpg",
        "微信图片_20260923154534_2.jpg", "微信图片_20260923154540.jpg"]


def test_fallback_to_mtime_is_recorded(tmp_path):
    """解析不出时间戳 → mtime 兜底，并且 basis 里写明用的是文件系统时间。"""
    a = _touch(tmp_path, "第一页.jpg", mtime=_mk(2023, 11, 5, 10, 5, 0))
    b = _touch(tmp_path, "第二页.jpg", mtime=_mk(2023, 11, 5, 9, 5, 0))
    res = naming.order_paths([a, b])
    assert [p.name for p in res.pages] == ["第二页.jpg", "第一页.jpg"]
    assert res.basis_counts == {"mtime": 2}
    assert all(p.basis_label == "文件系统修改时间" for p in res.pages)


def test_filename_fallback_is_flagged_for_human_check(tmp_path):
    """没有任何时间信息又不让用 mtime：落到字典序，并明确「需店员核对」。"""
    files = [_touch(tmp_path, f"扫描页 {i}.jpg") for i in (2, 10, 1)]
    res = naming.order_paths(files, use_mtime=False)
    assert res.basis_counts == {"filename": 3}
    assert len(res.unresolved) == 3
    assert "需店员核对" in res.message
    assert res.pages[0].name == "扫描页 1.jpg"


def test_mixed_basis_is_not_silent(tmp_path):
    """一批里一半有时间戳一半没有：必须报 mixed，否则页序正确率没法追溯。"""
    files = [_touch(tmp_path, "微信图片_20260923154534.jpg"),
             _touch(tmp_path, "随手拍.jpg", mtime=_mk(2023, 11, 5, 8, 0, 0))]
    res = naming.order_paths(files)
    assert res.mixed is True
    assert res.basis_counts == {"wechat_ts": 1, "mtime": 1}
    assert "混用" in res.message


def test_timestamp_group_never_interleaves_with_fallback(tmp_path):
    """按依据分组：兜底的那几张排在可信时间戳之后，不插进时间戳序列中间。"""
    files = [_touch(tmp_path, "无名.jpg", mtime=_mk(2001, 1, 1, 0, 0, 0)),
             _touch(tmp_path, "mmexport1699123456789.jpg")]
    res = naming.order_paths(files)
    assert res.pages[0].name == "mmexport1699123456789.jpg"
    assert res.pages[1].basis == "mtime"


def test_missing_file_does_not_break_ordering():
    """队列里可能有还没落盘的项：不许崩，退到文件名依据。"""
    res = naming.order_paths(["微信图片_20260923154534.jpg", "根本不存在.jpg"])
    assert [p.basis for p in res.pages] == ["wechat_ts", "filename"]


def test_page_name_padding_avoids_lexical_trap():
    """第 10 页不能因为 `_1` `_10` 的字典序排到第 2 页前面。"""
    assert naming.page_name(3, 12) == "03"
    assert naming.page_name(10, 120) == "010"


def test_natural_key_sorts_numbers_as_numbers():
    assert sorted(["页10", "页2", "页1"], key=naming.natural_key) == ["页1", "页2", "页10"]


def test_as_dict_carries_basis_for_the_processing_record(tmp_path):
    d = naming.order_paths([_touch(tmp_path, "mmexport1699123456789.jpg")]).as_dict()
    assert d["pages"][0]["basis"] == "mmexport_ms"
    assert d["pages"][0]["index"] == 1
    assert d["pages"][0]["timestamp"].startswith("2023-")
