"""docscan 三条冻结契约能力的真跑（detect / rectify / export_pdf）+ D-4 的拉直可用性。

形状是**冻结契约**（web 泳道并行开发），所以这里断言的是字段名与取值口径，
而不只是「没抛异常」：

    toolbox.docscan.detect@1.0      → quad/confidence/flags/needs_review/reason/image/timings
    toolbox.docscan.rectify@1.0     → result/width/height/margin_px/content_cut/timings
    toolbox.docscan.export_pdf@1.0  → result/filename/pages/bytes/conservative_dpi/printable_dpi

找边的**判决**用假热图会话测（与 `test_docscan_geometry.py` 同一套合成样张，
逐位确定、不依赖权重）；校正与导出是纯 cv2/PDF，直接跑真实路径。
「算法判不出来」必须回数据（quad:null + reason + needs_review），
「装机缺件」必须回 WEIGHT_MISSING（setup），「句柄过期」必须回 HANDLE_NOT_FOUND（transport）
—— 三者在测试里分别是三条，不许混（§4.4）。
"""

import json
import threading
import urllib.request
from io import BytesIO

import numpy as np
import pytest
from PIL import Image

from kernel.api import handlers, server
from kernel.api.errors import KernelError
from kernel.api.staging import Staging
from kernel.capabilities.context import Context
from kernel.engine.docscan import geometry as G
from kernel.shared import imageio, paths, pdf
from kernel.tests.test_docscan_geometry import fake_detect, make_page


def _have_torch() -> bool:
    import importlib.util
    try:
        return importlib.util.find_spec("torch") is not None
    except (ImportError, ValueError):
        return False


@pytest.fixture
def ctx(tmp_path):
    return Context(staging=Staging(tmp_path / "st", ttl=120))


@pytest.fixture
def live(tmp_path):
    st = Staging(tmp_path / "live", ttl=120)
    srv = server.create_server("127.0.0.1", 0, staging=st, quiet=True)
    thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    try:
        yield st, srv.server_address[1]
    finally:
        srv.shutdown()
        srv.server_close()
        thread.join(timeout=3)


def page_png(w=900, h=700, **kw) -> tuple[bytes, np.ndarray]:
    rgb, quad = make_page(w, h, **kw)
    buf = BytesIO()
    Image.fromarray(rgb).save(buf, format="PNG")
    return buf.getvalue(), quad


def upload(ctx, data, name="page.png", module="docscan"):
    return ctx.staging.put(data, filename=name, mime="image/png", module=module)


def call(ctx, ref, inp):
    return handlers.run_task(ctx.staging, {"capability": ref, "input": inp},
                             prefer=getattr(ctx, "prefer", None))


def expect_error(ctx, ref, inp):
    with pytest.raises(KernelError) as ex:
        call(ctx, ref, inp)
    return ex.value


def use_fake(monkeypatch, quad, conf):
    """把无模型检测器换成替身：只钉「判决」，不钉「候选怎么来的」。"""
    monkeypatch.setattr(G.classical, "detect_quad", fake_detect(quad, conf))


# ═══════════════════════════ detect ═══════════════════════════════════════
DETECT = "toolbox.docscan.detect@1.0"
CONTRACT_DETECT_KEYS = {"quad", "confidence", "flags", "needs_review", "reason",
                        "image", "timings"}


def test_detect_contract_shape_and_corner_order(ctx, monkeypatch):
    """契约的七个键一个不许少；四角顺序左上/右上/右下/左下。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    H, W = 700, 900
    use_fake(monkeypatch, quad, 0.92)
    out = call(ctx, DETECT, {"image": stored.id})
    assert CONTRACT_DETECT_KEYS <= set(out), sorted(CONTRACT_DETECT_KEYS - set(out))
    assert out["quad"] is not None and len(out["quad"]) == 4
    assert all(len(p) == 2 for p in out["quad"])
    got = np.asarray(out["quad"], np.float32)
    assert got[0][0] < got[1][0] and got[0][1] < got[2][1]        # TL 在 TR 左、BR 下
    assert float(np.abs(got - quad).max()) < 60.0
    assert out["needs_review"] is False and out["reason"] is None
    assert out["flags"] == []
    assert set(out["timings"]) == {"model_ms", "check_ms"}
    assert out["image"]["width"] == W and out["image"]["height"] == H
    assert json.dumps(out, ensure_ascii=False, default=str)       # 必须可序列化


def test_detect_quad_is_in_original_pixels_not_model_space(ctx, monkeypatch):
    """坐标口径：原图像素，不是模型的 256×256。这条一旦退回模型空间，界面的手柄会整体错位。"""
    data, quad = page_png(w=1400, h=1000)
    stored = upload(ctx, data, "big.png")
    use_fake(monkeypatch, quad, 0.9)
    out = call(ctx, DETECT, {"image": stored.id})
    assert out["quad"] is not None
    xs = [p[0] for p in out["quad"]]
    assert max(xs) > 256.0, "角点全挤在 256 以内 = 回成了模型空间"
    assert out["image"]["width"] == 1400


def test_detect_edge_not_found_is_data_not_an_error(ctx, monkeypatch):
    """四角不满 4 个：返回 quad:null + needs_review，**不是**异常信封。
    产品动作是「提示重拍 / 拖四角」，页面必须拿得到数据才能做这个动作。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    use_fake(monkeypatch, None, 0.05)
    out = call(ctx, DETECT, {"image": stored.id})
    assert out["quad"] is None and out["needs_review"] is True
    assert out["reason"] == "EDGE_NOT_FOUND"
    assert "edge_not_found" in out["flags"]
    assert out["confidence"] <= 0.1          # 第 4 角丢检，峰值里最差那个就是它
    assert any(w["code"] == "EDGE_NOT_FOUND" and w["domain"] == "algorithm"
               for w in out["warnings"])


def test_detect_low_confidence_reason(ctx, monkeypatch):
    data, quad = page_png()
    stored = upload(ctx, data)
    use_fake(monkeypatch, quad, 0.52)
    out = call(ctx, DETECT, {"image": stored.id})
    assert out["reason"] == "LOW_CONFIDENCE"
    assert "low_confidence" in out["flags"] and out["needs_review"] is True
    assert out["confidence"] < out["confidence_threshold"] == 0.6      # C-4 裁定 1


def test_detect_geometry_check_beats_high_confidence(ctx, monkeypatch):
    """C-4 的核心钉子，也是契约多给 `GEOMETRY_CHECK` 这个值的理由：
    实测 4 例静默出错的置信度 0.64~0.80 与干净检出重叠，光靠阈值拦不住。"""
    data, _ = page_png()
    stored = upload(ctx, data)
    bad = np.array([[140, 120], [520, 130], [500, 430], [141, 124]], np.float32)
    use_fake(monkeypatch, bad, 0.97)
    out = call(ctx, DETECT, {"image": stored.id})
    assert out["confidence"] > 0.6
    assert out["reason"] == "GEOMETRY_CHECK"
    assert "degenerate_quad" in out["flags"] and out["needs_review"] is True
    assert out["reason_detail"]                                   # 人话文案另放，别塞进枚举


def test_detect_has_no_weight_to_miss(ctx, monkeypatch):
    """找边这一路没有权重可缺：DocAligner 出局后 `weight` 恒 null、`WEIGHT_MISSING` 不可能出现。

    留这条是因为它守的是**产品**问题：一个永远不会绿的「权重缺失」红灯会把
    `/api/status` 训练成没人看的字段（§6 C-4 / 2026-10-17 裁定）。
    """
    data, quad = page_png()
    stored = upload(ctx, data)
    use_fake(monkeypatch, quad, 0.9)
    monkeypatch.setattr(paths, "weight_path", lambda name, module=None: None)
    out = call(ctx, DETECT, {"image": stored.id})
    assert out["weight"] is None and out["model"] == "classical"
    assert out["needs_review"] is False and "weight_missing" not in out["flags"]
    err = expect_error(ctx, DETECT, {"image": stored.id, "model": "heatmap"})
    assert err.code == "BAD_REQUEST" and "DocAligner" in err.message


def test_detect_unknown_model_param_is_bad_request(ctx):
    data, _ = page_png()
    stored = upload(ctx, data)
    err = expect_error(ctx, DETECT, {"image": stored.id, "model": "vit-gpt"})
    assert err.code == "BAD_REQUEST" and err.domain == "transport"


def test_detect_unknown_handle_is_transport_error_saying_reupload(ctx):
    """句柄没传过/已被清掉：`HANDLE_NOT_FOUND`（页面要显示「重新上传即可」）。"""
    err = expect_error(ctx, DETECT, {"image": "sha256:" + "0" * 64})
    assert err.code == "HANDLE_NOT_FOUND" and err.domain == "transport"
    assert err.retryable is True and "重新走一次 POST /api/images" in err.message


def test_detect_inlined_base64_is_refused(ctx):
    """只认句柄：base64/路径不是合法入参形态（§4.2 传引用不传内联）。"""
    err = expect_error(ctx, DETECT, {"image": "data:image/png;base64,iVBORw0KGgo="})
    assert err.code == "BAD_REQUEST"
    assert "sha256:" in err.message


def test_detect_expired_handle_says_expired(ctx, tmp_path):
    """TTL 到期的句柄要说「已过期，重新上传即可」，不能报成「没传过」。"""
    data, _ = page_png()
    stale = Staging(tmp_path / "stale", ttl=-1)          # 负 TTL：落盘即过期，只用于本条
    stored = stale.put(data, filename="p.png", mime="image/png", module="docscan")
    with pytest.raises(KernelError) as ex:
        handlers.run_task(stale, {"capability": DETECT, "input": {"image": stored.id}})
    err = ex.value
    assert err.code == "HANDLE_NOT_FOUND"
    assert "过期" in err.message or "TTL" in err.message


def test_detect_runs_on_the_real_detector_without_weights(ctx):
    """真检测器（不打桩、不加载任何权重）走一遍合成页：不判错误、不假死。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    out = call(ctx, DETECT, {"image": stored.id})
    assert CONTRACT_DETECT_KEYS <= set(out)
    assert out["timings"]["model_ms"] > 0
    assert out["weight"] is None and out["model"] == "classical"
    assert out["quad"] is not None and not out["needs_review"], out["flags"]
    assert out["provider"]["tier"] == "cpu"                       # D-2 默认 cpu


# ═══════════════════════════ rectify ═══════════════════════════════════════
RECTIFY = "toolbox.docscan.rectify@1.0"
CONTRACT_RECTIFY_KEYS = {"result", "width", "height", "margin_px", "content_cut", "timings"}


def test_rectify_contract_shape_and_a4_output(ctx):
    data, quad = page_png()
    stored = upload(ctx, data)
    out = call(ctx, RECTIFY, {"image": stored.id, "quad": quad.tolist()})
    assert CONTRACT_RECTIFY_KEYS <= set(out), sorted(CONTRACT_RECTIFY_KEYS - set(out))
    assert out["result"]["id"].startswith("sha256:") and out["result"]["kind"] == "artifact"
    assert sorted((out["width"], out["height"])) == sorted(G.A4_PORTRAIT)
    assert out["margin_px"] >= G.SAFETY_PX == 24                  # 自带 ≥2mm 安全边
    assert set(out["content_cut"]) == {"x", "y", "w", "h"}
    assert set(out["timings"]) == {"rectify_ms"}
    cc = out["content_cut"]
    assert 0 < cc["x"] and 0 < cc["y"]
    assert cc["x"] + cc["w"] <= out["width"] and cc["y"] + cc["h"] <= out["height"]
    assert out["needs_review"] is False


def test_rectify_result_is_a_real_jpeg_at_the_reported_size(ctx):
    """回显的 width/height 必须是**成品**的尺寸（页面按它铺预览）。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    out = call(ctx, RECTIFY, {"image": stored.id, "quad": quad.tolist()})
    got = ctx.staging.resolve(out["result"]["id"])
    with Image.open(got.path) as im:
        assert im.format == "JPEG"
        assert im.size == (out["width"], out["height"])
        assert round(im.info.get("dpi", (0, 0))[0]) == G.TARGET_DPI


def test_rectify_content_cut_rect_matches_the_margin_it_claimed(ctx):
    """`content_cut` 与 `margin_px` 必须来自同一个变换：界面靠前者画安全边、
    靠后者判定「够不够 2mm」，两者对不上就是骗界面。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    out = call(ctx, RECTIFY, {"image": stored.id, "quad": quad.tolist()})
    cc, w, h = out["content_cut"], out["width"], out["height"]
    assert out["margin_px"] == min(cc["x"], cc["y"],
                                  w - cc["x"] - cc["w"], h - cc["y"] - cc["h"])


def test_rectify_manual_corner_is_the_main_path_not_an_error(ctx):
    """页面拖出来的四角（哪怕很歪）走同一条能力：出成品，但 needs_review 与警告必须带上。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    skewed = [[200, 120], [560, 130], [640, 300], [160, 305]]      # test_docscan_geometry 的梯形
    out = call(ctx, RECTIFY, {"image": stored.id, "quad": skewed})
    assert out["result"]["id"].startswith("sha256:")
    assert out["needs_review"] is True and "degenerate_quad" in out["flags"]
    assert any(w["code"] == "NEEDS_REVIEW" for w in out["warnings"])


def test_rectify_flags_a_crop_line_inside_the_paper(ctx):
    """四角整体往纸里缩 = 这一刀会切掉题干：成品照出，但要看得见 NEEDS_REVIEW（C-1 的依据）。"""
    data, quad = page_png(inset=150)
    stored = upload(ctx, data)
    out = call(ctx, RECTIFY, {"image": stored.id, "quad": quad.tolist()})
    assert out["content_cut_risk"] is True
    assert set(G.CONTENT_CUT_FLAGS) & set(out["flags"])
    assert any(w["code"] == "NEEDS_REVIEW" for w in out["warnings"])


def test_rectify_requires_a_quad(ctx):
    data, _ = page_png()
    stored = upload(ctx, data)
    err = expect_error(ctx, RECTIFY, {"image": stored.id})
    assert err.code == "BAD_REQUEST"
    assert "quad" in err.message and "左上" in err.message


@pytest.mark.parametrize("bad", [
    [[0, 0], [1, 1], [2, 2]],                                     # 只有三个角
    [[0, 0], [1, 1], [2, 2], [3, "x"]],                           # 混进非数字
    [[0, 0], [1, float("nan")], [2, 2], [3, 3]],                  # NaN：形状对但不是坐标
    "quad=auto",                                                  # 干脆不是数组
])
def test_rectify_ragged_quad_is_bad_request_not_internal(ctx, bad):
    data, _ = page_png()
    stored = upload(ctx, data)
    err = expect_error(ctx, RECTIFY, {"image": stored.id, "quad": bad})
    assert err.code == "BAD_REQUEST" and err.domain == "transport"


def test_rectify_degenerate_to_no_usable_quad_is_edge_not_found(ctx, monkeypatch):
    """四角退化到 check_quad 给不出可用框时 → EDGE_NOT_FOUND（algorithm 域），
    而不是硬 warp 出一张垃圾图。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    monkeypatch.setattr(G, "check_quad", lambda rgb, q: {
        "quad": None, "flags": ["edge_not_found"], "needs_review": True,
        "reason": "四角数据不完整", "metrics": {}})
    err = expect_error(ctx, RECTIFY, {"image": stored.id, "quad": quad.tolist()})
    assert err.code == "EDGE_NOT_FOUND" and err.domain == "algorithm"
    assert err.status == 200                                      # 业务域走信封


def test_rectify_never_touches_the_source_file(ctx):
    """原图永不覆盖（§7）：成品是暂存区里另一份内容寻址对象。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    before = stored.path.read_bytes()
    out = call(ctx, RECTIFY, {"image": stored.id, "quad": quad.tolist()})
    assert stored.path.read_bytes() == before
    assert out["result"]["id"] != stored.id


# ═══════════════════════════ export_pdf ═══════════════════════════════════
EXPORT = "toolbox.docscan.export_pdf@1.0"
CONTRACT_EXPORT_KEYS = {"result", "filename", "pages", "bytes",
                        "conservative_dpi", "printable_dpi"}


def _rectified_handle(ctx, **kw):
    data, quad = page_png(**kw)
    stored = upload(ctx, data)
    return call(ctx, RECTIFY, {"image": stored.id, "quad": quad.tolist()})["result"]["id"]


def test_export_pdf_contract_shape_and_dpi_both_reported(ctx):
    h1 = _rectified_handle(ctx)
    h2 = _rectified_handle(ctx, w=1200, h=1600)
    out = call(ctx, EXPORT, {"images": [h1, h2],
                             "layout": {"paper": "a4", "margin_mm": 10, "fit": "contain"}})
    assert CONTRACT_EXPORT_KEYS <= set(out), sorted(CONTRACT_EXPORT_KEYS - set(out))
    assert out["pages"] == 2 and out["bytes"] > 1000
    assert out["bytes"] == int(out["result"]["bytes"])
    assert out["result"]["mime"] == "application/pdf"
    # D-1：界面主数字是 conservative_dpi（几何口径），两个都必须给
    assert out["conservative_dpi"] < out["printable_dpi"]
    assert out["limited_by_page"] in (1, 2)
    assert out["filename"].endswith(".pdf")


def test_export_pdf_bytes_are_a_real_pdf_with_length_bearing_streams(ctx):
    """回读结构：`/Contents` 必须是带 /Length 的流对象（当年裸流写法的页面是整页空白）。"""
    h = _rectified_handle(ctx)
    out = call(ctx, EXPORT, {"images": [h]})
    raw = ctx.staging.resolve(out["result"]["id"]).path.read_bytes()
    assert raw.startswith(b"%PDF-1.4") and raw.rstrip().endswith(b"%%EOF")
    assert b"/Contents" in raw and b"/Length" in raw
    assert raw.count(b"\nstream\n") == raw.count(b"\nendstream") >= 2
    assert b"/Filter /DCTDecode" in raw
    startxref = int(raw.rsplit(b"startxref", 1)[1].split(b"%%EOF")[0].strip())
    assert raw[startxref:startxref + 4] == b"xref", "交叉引用表偏移写错，打印驱动会直接拒收"


def test_export_pdf_default_layout_is_a4_contain_and_keeps_aspect(ctx):
    h = _rectified_handle(ctx)
    out = call(ctx, EXPORT, {"images": [h]})
    pl = out["placements"][0][0]
    assert pl["canvas"] == list(G.A4_PORTRAIT)
    assert pl["inside"] is True and pl["scaled"] is True         # 只缩不放（§F7）
    src_w, src_h = pl["source"]
    assert abs((pl["rect"][2] / pl["rect"][3]) - (src_w / src_h)) < 0.02, "contain 不许改长宽比"


def test_export_pdf_stretch_fills_the_box_but_does_not_invent_resolution(ctx):
    """stretch 铺满可印区，但 **dpi 按源内容算**：插值不涨分辨率，
    否则界面会显示一个凭空缺来的清晰度。"""
    buf = BytesIO()
    Image.fromarray(np.full((600, 400, 3), 200, np.uint8)).save(buf, format="PNG")
    small = upload(ctx, buf.getvalue(), "small.png").id
    out = call(ctx, EXPORT, {"images": [small],
                             "layout": {"paper": "a4", "margin_mm": 10, "fit": "stretch"}})
    pl = out["placements"][0][0]
    box = pdf.page_px("a4", imageio.TARGET_DPI)[0] - 2 * pdf.margin_px(10, imageio.TARGET_DPI)
    assert pl["rect"][2] == box, "stretch 必须正好铺满可印区，且只在这里拉伸一次"
    est = imageio.printable_dpi(600, 400, page="a4")
    assert out["conservative_dpi"] == est.conservative_dpi
    assert out["printable_dpi"] == est.printable_dpi


def test_export_pdf_margin_outside_f7_range_is_refused_not_clamped(ctx):
    """§F7 的区间是 0–10mm。**冻结契约的示例值 12 在这儿会撞车** ——
    内核如实拒绝并说明区间，绝不静默夹到 10（那样界面会以为 12mm 生效了）。"""
    h = _rectified_handle(ctx)
    err = expect_error(ctx, EXPORT, {"images": [h], "layout": {"margin_mm": 12}})
    assert err.code == "BAD_REQUEST"
    assert "§F7" in err.message and "0.0–10.0" in err.message
    assert err.details["allowed"] == [0.0, 10.0]


@pytest.mark.parametrize("layout,msg", [({"paper": "legal"}, "paper"),
                                        ({"fit": "squish"}, "fit"),
                                        ({"margin_mm": "宽"}, "margin_mm")])
def test_export_pdf_bad_layout_fields_are_bad_request(ctx, layout, msg):
    h = _rectified_handle(ctx)
    err = expect_error(ctx, EXPORT, {"images": [h], "layout": layout})
    assert err.code == "BAD_REQUEST" and msg in err.message


def test_export_pdf_layout_must_be_an_object(ctx):
    h = _rectified_handle(ctx)
    err = expect_error(ctx, EXPORT, {"images": [h], "layout": "a4"})
    assert err.code == "BAD_REQUEST"


@pytest.mark.parametrize("images", [None, [], "sha256:" + "1" * 64 + "x", [123]])
def test_export_pdf_needs_a_non_empty_handle_list(ctx, images):
    err = expect_error(ctx, EXPORT, {"images": images})
    assert err.code == "BAD_REQUEST"


def test_export_pdf_one_dead_handle_fails_the_whole_call_with_transport_code(ctx):
    """批次里有一个句柄过期：报 HANDLE_NOT_FOUND（transport、retryable），
    而不是出一本少一页的 PDF。"""
    h = _rectified_handle(ctx)
    err = expect_error(ctx, EXPORT, {"images": [h, "sha256:" + "7" * 64]})
    assert err.code == "HANDLE_NOT_FOUND" and err.domain == "transport"


def test_export_pdf_filename_is_sanitized_and_never_a_path(ctx):
    """文件名只是**标签**：暂存对象是内容寻址的，名字不参与路径拼接；
    但回显与写进 PDF /Title 之前仍先去掉目录成分（页面传什么都不能带出路径语义）。"""
    h = _rectified_handle(ctx)
    out = call(ctx, EXPORT, {"images": [h],
                             "layout": {"filename": "../../etc/passwd"}})
    assert "/" not in out["filename"] and ".." not in out["filename"]
    assert out["filename"].endswith(".pdf") and "passwd" in out["filename"]
    assert out["result"]["name"] == out["filename"]


def test_export_pdf_default_filename_follows_f7_naming(ctx):
    h = _rectified_handle(ctx)
    out = call(ctx, EXPORT, {"images": [h]})
    stem, date, seq = out["filename"][:-4].split("_")
    assert stem == "试卷" and len(date) == 8 and date.isdigit()


def test_export_pdf_letter_paper_changes_the_page_size(ctx):
    h = _rectified_handle(ctx)
    out = call(ctx, EXPORT, {"images": [h], "layout": {"paper": "letter"}})
    assert out["placements"][0][0]["canvas"] == list(pdf.page_px("letter", imageio.TARGET_DPI))


# ═══════════════════════════ D-4：拉直档不随包提供 ═════════════════════════
def test_dewarp_is_listed_even_when_it_does_not_ship():
    """D-4：torch 缺席时这条**必须还在能力清单里**，显示为「未随包提供」，
    不许从清单消失（消失=装看不见），也不许显示成「已尝试且无需拉直」。"""
    cap = [c for c in handlers.status_report()["capabilities"]
           if c["ref"] == "toolbox.docscan.dewarp@1.0"]
    assert len(cap) == 1
    if _have_torch():
        assert cap[0]["state"] == "ready"
    else:
        assert cap[0]["state"] == "not_implemented"
        assert "未随包提供" in cap[0]["note"] and "torch" in cap[0]["note"]


def test_dewarp_call_without_torch_says_not_shipped(ctx):
    """调它也要拿到人话，而不是 CAPABILITY_NOT_REGISTERED 那种「内核没这能力」。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    if _have_torch():
        out = call(ctx, "toolbox.docscan.dewarp@1.0",
                   {"image": stored.id, "quad": quad.tolist()})
        assert {"result", "applied", "reason"} <= set(out)
    else:
        err = expect_error(ctx, "toolbox.docscan.dewarp@1.0",
                           {"image": stored.id, "quad": quad.tolist()})
        assert err.code == "CAPABILITY_NOT_IMPLEMENTED"
        assert "未随包提供" in err.message and "ANTTOOLBOX_PACK_TORCH" in err.message


# ═══════════════════════════ 端点级：整条链路 ═════════════════════════════
def test_detect_then_rectify_then_pdf_over_http(live):
    """上传→找边→校正→PDF，全程只走三个端点、只传引用（§4.2）。"""
    st, port = live
    boundary = "----docscanRoundTrip"
    data, _ = page_png(w=1100, h=1500)
    body = ((f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; "
             f"filename=\"exam.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n").encode()
            + data + b"\r\n" + f"--{boundary}--\r\n".encode())
    req = urllib.request.Request(f"http://127.0.0.1:{port}/api/images", data=body,
                                 headers={"Content-Type": f"multipart/form-data; "
                                                          f"boundary={boundary}"})
    with urllib.request.urlopen(req, timeout=60) as res:
        handle = json.loads(res.read())["data"]["id"]

    def task(capability, inp):
        raw = json.dumps({"capability": capability, "input": inp}).encode()
        r = urllib.request.Request(f"http://127.0.0.1:{port}/api/v1/tasks", data=raw,
                                   headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(r, timeout=180) as res:
            return json.loads(res.read())

    det = task(DETECT, {"image": handle})
    assert det["ok"] is True, det
    # 合成样张不是真试卷，检不出角是**允许的结果**（C-4 六成页面要人工）：
    # 这一条链要钉的是「形状对、能串下去」，判决本身由假热图那几条负责。
    quad = det["data"]["quad"] or [[5, 5], [1095, 5], [1095, 1495], [5, 1495]]
    rec = task(RECTIFY, {"image": handle, "quad": quad})
    assert rec["ok"] is True, rec
    pdf = task(EXPORT, {"images": [rec["data"]["result"]["id"]],
                        "layout": {"paper": "a4", "margin_mm": 8}})
    assert pdf["ok"] is True, pdf
    assert pdf["data"]["pages"] == 1 and pdf["data"]["bytes"] > 1000
    assert st.resolve(pdf["data"]["result"]["id"]).path.is_file()
