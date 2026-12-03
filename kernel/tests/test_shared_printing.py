"""kernel/shared/printing.py 的测试。

mac 上能验的全验（参数映射、门禁、渲染管线一致性、dry-run 不碰硬件）；
**驱动对 print-scaling / print-color-mode 的实际响应验不了** —— 那属于
「Windows 待验」，见 `test_windows_branch_is_declared_unverified`。
"""

from kernel.shared import pdf, printing


class FakeRun:
    """假 subprocess.run：记录 argv，返回预设结果，绝不碰真打印机。"""

    def __init__(self, returncode=0, stdout="", stderr=""):
        self.calls, self.rc, self.out, self.err = [], returncode, stdout, stderr

    def __call__(self, argv, **kw):
        self.calls.append(list(argv))
        return type("R", (), {"returncode": self.rc, "stdout": self.out, "stderr": self.err})()


def _opts(**kw):
    return printing.PrintOptions(**kw)


def test_defaults_are_actual_size_not_fit_to_page():
    """§F12 硬线：默认「实际大小 100%」。改成 fit 会把图交给驱动重采样，字口糊。"""
    o = _opts()
    assert o.scaling == "actual" == printing.DEFAULT_SCALING
    args = printing.build_lp_args(o)
    assert "print-scaling=none" in " ".join(args)
    assert not any("fit" in a for a in args)


def test_every_required_option_maps():
    args = " ".join(printing.build_lp_args(_opts(
        printer="门店彩机", paper="a4", orientation="landscape", scaling="actual",
        color_mode="gray", duplex="long", copies=3, page_ranges="1-5,8")))
    for expect in ("-d 门店彩机", "-n 3", "media=a4", "orientation-requested=4",
                   "print-scaling=none", "sides=two-sided-long-edge",
                   "print-color-mode=monochrome", "page-ranges=1-5,8"):
        assert expect in args, f"{expect} 没映射出来：{args}"


def test_orientation_requested_follows_ipp_enum():
    """IPP/CUPS：3=portrait、4=landscape、5=reverse-landscape、6=reverse-portrait。

    早先把 portrait/landscape 写反（portrait→4、landscape→3），会把竖版页当横版送印；
    这条把四个值逐个钉住，防止再被「顺手对齐」回去。
    """
    assert printing._LP_ORIENT == {
        "portrait": "3", "landscape": "4", "reverse-portrait": "6",
        "reverse-landscape": "5", "auto": "3",
    }
    for orient, expected in (("portrait", "3"), ("landscape", "4"),
                             ("reverse-portrait", "6"), ("reverse-landscape", "5")):
        args = " ".join(printing.build_lp_args(_opts(orientation=orient)))
        assert f"orientation-requested={expected}" in args, f"{orient}: {args}"


def test_color_and_paper_variants():
    assert "print-color-mode=color" in " ".join(printing.build_lp_args(_opts(color_mode="color")))
    assert "print-color-mode" not in " ".join(printing.build_lp_args(_opts(color_mode="auto")))
    assert "media=letter" in " ".join(printing.build_lp_args(_opts(paper="letter")))
    # 6 寸照片纸用 CUPS/IPP 标准名送驱动；SRA3 走 PPD 名。
    assert "media=na_index-4x6_4x6in" in " ".join(printing.build_lp_args(_opts(paper="4x6")))
    assert "media=sra3" in " ".join(printing.build_lp_args(_opts(paper="sra3")))
    assert "sides=one-sided" in " ".join(printing.build_lp_args(_opts(duplex="simple")))


def test_nup_is_imposed_by_kernel_not_the_driver():
    """2合1 由内核排版，驱动永远收到 number-up=1，否则预览与实打会分叉（§F12）。"""
    args = " ".join(printing.build_lp_args(_opts(nup=2)))
    assert "number-up=1" in args and "number-up=2" not in args


def test_validate_rejects_the_two_scaling_traps():
    """fit/fill/full 是「合法但违反产品规则」，归 risky()；硬错误归 validate()。"""
    for bad in ("fit", "fill", "full"):
        assert any("重采样" in e or "糊" in e for e in _opts(scaling=bad).risky())
    assert _opts(scaling="actual").risky() == []
    assert _opts(scaling="shrink").validate() == []
    assert any("纸张" in e for e in _opts(paper="b5").validate())
    assert any("拼版" in e for e in _opts(nup=4).validate())
    assert any("份数" in e for e in _opts(copies=0).validate())


def test_color_mode_carries_a_cost_warning():
    """§6.7：彩色单页耗材可能已高于 1 元/页售价，必须让店员看见，不能静默。"""
    assert any("耗材" in w for w in _opts(color_mode="color").warnings())
    assert not any("耗材" in w for w in _opts(color_mode="gray").warnings())


# ---------- 门禁 ----------

def test_pages_needing_review_warn_but_still_print():
    """C-1 改判：未确认页只提示，不阻断；不静默跳过。"""
    r = printing.submit(["p01.jpg", "p02.jpg"], _opts(), needs_review={"p02.jpg"},
                        dry_run=True)
    assert r.ok is True and r.code == "" and r.argv[0] == "lp"
    assert r.blocked_by == []
    assert any("C-1" in w and "仍按当前结果送印" in w for w in r.warnings)


def test_review_warning_is_same_with_or_without_confirmation():
    a = printing.submit(["p01.jpg", "p02.jpg"], _opts(), needs_review={"p02.jpg"},
                        dry_run=True)
    b = printing.submit(["p01.jpg", "p02.jpg"], _opts(), needs_review={"p02.jpg"},
                        confirmed=True, dry_run=True)
    assert a.ok is True and b.ok is True
    assert a.warnings == b.warnings          # confirmed 已不再改变放行结果


def test_bad_options_are_rejected_before_spawn():
    run = FakeRun()
    r = printing.submit(["a.jpg"], _opts(paper="b5"), runner=run, dry_run=False)
    assert r.ok is False and r.code == "bad_options" and run.calls == []
    # 硬错误（纸张不合法）连 force 都不该放过：media=b5 发给驱动只会静默失败
    forced = printing.submit(["a.jpg"], _opts(paper="b5"), runner=run, dry_run=False, force=True)
    assert forced.ok is False and forced.code == "bad_options" and run.calls == []
    # 而「合法但违反产品规则」的缩放，force 可以明确越权
    fit = printing.submit(["a.jpg"], _opts(scaling="fit"), runner=run, dry_run=True)
    assert fit.ok is False and fit.code == "risky_scaling"
    ok = printing.submit(["a.jpg"], _opts(scaling="fit"), runner=run, dry_run=True, force=True)
    assert ok.ok is True and "print-scaling=fit" in " ".join(ok.argv)


# ---------- 执行 / 平台分支 ----------

def test_dry_run_never_touches_the_printer():
    run = FakeRun()
    r = printing.submit(["a.jpg"], _opts(printer="P"), runner=run, dry_run=True)
    assert r.ok and run.calls == []
    assert r.argv[:2] == ["lp", "-d"] and "a.jpg" in r.argv[-1]


def test_submit_parses_job_id_and_keeps_output():
    run = FakeRun(stdout="request id is 门店彩机-7 (2 file(s))")
    r = printing.submit(["a.jpg"], _opts(printer="门店彩机"), runner=run, dry_run=False)
    assert r.ok and r.job_id == "门店彩机-7" and r.returncode == 0


def test_failure_is_not_silent():
    """§F12：缺纸/离线/被取消要能明确提示并允许重试，不得静默失败。"""
    r = printing.submit(["a.jpg"], _opts(), runner=FakeRun(returncode=1,
                                                            stderr="client-error-not-possible"),
                        dry_run=False)
    assert r.ok is False and r.code == "lp_failed" and "not-possible" in r.message

    class Boom:
        def __call__(self, argv, **kw):
            raise OSError("lp 没了")

    r2 = printing.submit(["a.jpg"], _opts(), runner=Boom(), dry_run=False)
    assert r2.ok is False and r2.code == "spawn_failed"


def test_dialog_uses_system_print_dialog():
    r = printing.build_command(["a.jpg"], _opts(printer="P", dialog=True))
    assert r.action == "dialog" and r.argv[:3] == ["lpr", "-W", "ask"] and "-P" in r.argv


def test_windows_branch_is_declared_unverified(monkeypatch):
    """不许把 mac 上跑通的 lp 参数当成 Windows 已验证：Windows 分支只回待验状态。"""
    monkeypatch.setattr(printing.platform, "system", lambda: "Windows")
    r = printing.submit(["a.jpg"], _opts(), dry_run=True)
    assert r.ok is False and r.code == "windows_pending" and "实测" in r.message
    assert printing.windows_stub(["a.jpg"], _opts()).code == "windows_pending"
    assert printing.list_printers()[0]["error"]


def test_selftest_lists_what_still_needs_windows():
    st = printing.selftest()
    assert st["default_scaling"] == "actual"
    assert st["windows_pending"], "Windows 待验项必须显式列出，不能被当成已完成"
    assert "sample_argv" in st and st["sample_argv"][0] == "lp"


# ---------- 预览与打印同一渲染管线 ----------

def test_preview_and_print_share_one_render():
    """§F12「预览所见即所打」：同一个 opts 排两次必须逐字节一致，且张数按拼版折。"""
    pages = [pdf.compose_page(_c(2000, 2600), dpi=300)[0] for _ in range(3)]
    o = _opts(nup=2, paper="a4", margin_mm=3)
    arrays = printing.render_arrays(pages, o)
    assert len(arrays) == 2, "3 页 2合1 应折成 2 张"
    files = printing.render_pages(pages, _tmpdir(), o)
    assert len(files) == 2 and all(f.is_file() for f in files)
    import numpy as np
    from PIL import Image
    saved = np.asarray(Image.open(files[0]).convert("RGB"), dtype=np.uint8)
    assert saved.shape == arrays[0].shape, "预览与打印的版面尺寸不一致"
    # 落盘走 JPEG，允许有损压缩的偏差；版面结构（哪块黑哪块白）必须一致
    assert np.abs(saved.astype(int) - arrays[0].astype(int)).mean() < 4.0, "两次渲染内容不同"
    assert (saved[:35] == 255).all() and (arrays[0][:35] == 255).all(), "边距区不该有内容"


def _tmpdir():
    import tempfile
    return tempfile.mkdtemp(prefix="anttoolbox-print-")


def _c(w, h):
    import numpy as np
    a = np.full((h, w, 3), 255, dtype=np.uint8)
    a[:2, :] = a[-2:, :] = a[:, :2] = a[:, -2:] = 0
    return a
