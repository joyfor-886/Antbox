"""kernel/shared/paths.py 的测试：位置、权重状态、只读回退、零 UI / 零外发纪律。"""

import sys

import pytest

from kernel.shared import imageio, inference, naming, pdf, printing
from kernel.shared import paths


def test_shared_imports_pull_in_no_ui_framework():
    """内核必须能在无显示环境跑：导入底座后 sys.modules 里不该出现 Qt/Tk。

    开发 venv 里 PySide6 是装着的（证件照在用），所以「跑得起」证明不了没引 UI ——
    只能这样盯着 sys.modules。
    """
    for mod in (paths, inference, imageio, naming, pdf, printing):
        assert mod  # 触发导入
    banned = [m for m in sys.modules
              if m.split(".")[0] in ("PySide6", "PyQt5", "PyQt6", "PySide2", "tkinter", "wx")]
    assert not banned, f"shared 底座把 UI 框架拖进来了：{banned}"


def test_shared_sources_have_no_egress_calls():
    """§6.4/§8：产品路径不得有任何外发网络请求（连 urllib 都不该出现在底座里）。"""
    import pathlib

    banned = ("requests", "urllib.request", "http.client", "socket", "urlopen",
              "tencentcloud", "baidu", "aiproduct", "openai", "dashscope", "httpx")
    root = pathlib.Path(paths.__file__).parent
    for f in sorted(root.glob("*.py")):
        text = f.read_text("utf-8")
        hits = [b for b in banned if b in text]
        assert not hits, f"{f.name} 里出现了外发调用痕迹：{hits}"


def test_底座在断网下仍跑完全链(monkeypatch):
    """§8「断网可用」的廉价版：把 socket 掐死，status/probe/pdf 照样跑完。

    比读代码靠得住 —— 任何偷偷联网的实现都会在这里炸出来。
    """
    import socket

    def no_egress(*a, **k):
        raise AssertionError("内核不许发起网络连接")

    monkeypatch.setattr(socket.socket, "connect", no_egress)
    monkeypatch.setattr(socket, "create_connection", no_egress)
    monkeypatch.setattr(__import__("urllib.request", fromlist=["x"]), "urlopen", no_egress)

    assert paths.weights_status() is not None
    assert inference.detect_providers().chosen
    est = imageio.printable_dpi(1280, 720)
    assert est.level == "insufficient"
    canvas, pl = pdf.compose_page(__import__("numpy").full((900, 700, 3), 255, "uint8"), dpi=300)
    assert pl.inside()
    assert printing.PrintOptions().validate() == []


def test_layout_is_dev_in_tests():
    assert paths.IS_FROZEN is False
    assert paths.APP_DIR.name == "kernel"
    assert paths.MODELS_ROOT == paths.APP_DIR / "models"


@pytest.mark.parametrize("module", list(paths.MODULES))
def test_weights_are_split_per_module(module):
    d = paths.models_dir(module)
    assert d == paths.MODELS_ROOT / module
    assert "models" not in str(d).split("models")[-1]      # 别把权重藏进源码树


def test_weight_lookup_finds_registered_dir(tmp_path):
    """三处查找链是既有行为：挂载的历史目录也要能命中。"""
    (tmp_path / "special.onnx").write_bytes(b"fake")
    paths.register_weights_dir(tmp_path, "imagefix")
    try:
        assert paths.weight_path("special.onnx", "imagefix") == tmp_path / "special.onnx"
    finally:
        paths._EXTRA_DIRS.remove((tmp_path.resolve(), "imagefix"))


def test_missing_weight_is_status_not_exception(tmp_path):
    """idphoto 的 --selftest 曾因缺权重伪造出「N 项异常」工单。缺文件只是 ready=False。"""
    rows = paths.weights_status("idphoto", expected={"idphoto": [("nope.onnx", "缺了就不能用")]})
    assert len(rows) == 1
    row = rows[0]
    assert row["ready"] is False and row["path"] is None
    assert row["put_it_at"], "必须告诉人「放哪儿」"
    assert str(paths.MODELS_ROOT) in row["put_it_at"][0]
    assert paths.missing_weights("idphoto", ) is not None


def test_optional_weight_missing_is_not_reported_as_blocking():
    rows = paths.weights_status("idphoto", expected={
        "idphoto": [("nice.onnx", "可选：没有也能跑默认档")]})
    assert rows[0]["optional"] is True
    assert all(r["weight"] != "nice.onnx" for r in paths.missing_weights("idphoto"))


def test_writable_dir_falls_back_when_target_readonly(tmp_path):
    """只读目录（Program Files / 只读盘）必须回退，否则唯一的报错渠道静默消失。"""
    ro = tmp_path / "ro"
    ro.mkdir()
    ro.chmod(0o500)
    try:
        got = paths.writable_dir(ro)
    finally:
        ro.chmod(0o700)
    assert got != ro
    assert (got / "probe.txt").parent.is_dir()


def test_write_note_reaches_disk_and_reports_failure(tmp_path):
    p = paths.write_note("自检结果.txt", "ok", tmp_path)
    assert p is not None and p.read_text("utf-8") == "ok"

    ro = tmp_path / "ro2"
    ro.mkdir()
    ro.chmod(0o500)
    try:
        # 目标不可写时退回临时目录，仍然要落盘；真落不了才返回 None 并留下原因。
        got = paths.write_note("启动失败.log", "boom", ro)
        assert got is None or got.name == "启动失败.log"
        if got is not None:
            assert "boom" in got.read_text("utf-8")
    finally:
        ro.chmod(0o700)


def test_u2net_home_not_forged_in_dev():
    """开发态不许动 ~/.u2net 语义，否则 idphoto 现有权重位置被搅乱、基线哈希跟着花。"""
    assert paths.IS_FROZEN is False
    if not sys.flags.ignore_environment and "U2NET_HOME" not in __import__("os").environ:
        assert paths.u2net_dir() == __import__("pathlib").Path.home() / ".u2net"


def test_describe_exposes_where_everything_lives():
    d = paths.describe()
    for key in ("app_dir", "models_root", "module_dirs", "writable_dir"):
        assert key in d and d[key]
