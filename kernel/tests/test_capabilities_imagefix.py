"""imagefix 三条冻结契约能力的真跑（detect / rectify / export_pdf）+ D-4 的拉直可用性。

形状是**冻结契约**（web 泳道并行开发），所以这里断言的是字段名与取值口径，
而不只是「没抛异常」：

    toolbox.imagefix.detect@1.0      → quad/confidence/flags/needs_review/reason/image/timings
    toolbox.imagefix.rectify@1.0     → result/width/height/margin_px/content_cut/timings
    toolbox.imagefix.export_pdf@1.0  → result/filename/pages/bytes/conservative_dpi/printable_dpi

找边的**判决**用假热图会话测（与 `test_imagefix_geometry.py` 同一套合成样张，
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
from kernel.engine.imagefix import edgesnap as ES
from kernel.engine.imagefix import geometry as G
from kernel.shared import imageio, model_registry, paths, pdf
from kernel.tests.test_imagefix_geometry import fake_detect, make_page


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


def upload(ctx, data, name="page.png", module="imagefix"):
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


@pytest.fixture(autouse=True)
def _quad_model_off(monkeypatch):
    """detect 默认 auto 会加载 13MB 真权重；本文件钉的是判决路径，统一让模型报不可用。

    单条用例要测模型路径时，在用例里再 `setattr` 覆盖这一层即可（后设置者生效）。
    """
    monkeypatch.setattr(G.quadmodel, "detect", lambda rgb, path=None: {
        "available": False, "reason": "WEIGHT_MISSING", "detail": "测试替身：模型不可用",
        "model": None, "applied": False, "quad": None, "confidence": 0.0})


def stub_model(monkeypatch, quad, *, applied=True, available=True,
               model="/tmp/docquadnet256.ort"):
    monkeypatch.setattr(G.quadmodel, "detect", lambda rgb, path=None: {
        "available": available, "reason": None if available else "WEIGHT_MISSING",
        "detail": None, "model": model if available else None, "applied": applied,
        "quad": None if quad is None else np.asarray(quad, np.float32),
        "confidence": 0.99})


# ═══════════════════════════ detect ═══════════════════════════════════════
DETECT = "toolbox.imagefix.detect@1.0"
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
    assert set(out["timings"]) == {"model_ms", "classical_ms", "check_ms"}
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
    assert out["quad_source"] == "classical"
    assert out["quad_model"]["reason"] == "WEIGHT_MISSING"
    assert out["needs_review"] is False and "weight_missing" not in out["flags"]
    err = expect_error(ctx, DETECT, {"image": stored.id, "model": "heatmap"})
    assert err.code == "BAD_REQUEST" and "DocAligner" in err.message


def test_detect_unknown_model_param_is_bad_request(ctx):
    data, _ = page_png()
    stored = upload(ctx, data)
    err = expect_error(ctx, DETECT, {"image": stored.id, "model": "vit-gpt"})
    assert err.code == "BAD_REQUEST" and err.domain == "transport"


def test_detect_defaults_to_model_quad_and_reports_source(ctx, monkeypatch):
    """默认 auto：模型四角过自检就采用，`model`/`weight`/`quad_source` 如实写模型档。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    stub_model(monkeypatch, quad)
    out = call(ctx, DETECT, {"image": stored.id})
    assert out["quad_source"] == "model"
    assert out["model"] == "docquadnet256" and out["weight"] == "docquadnet256.ort"
    assert out["quad_model"]["available"] is True and out["quad_model"]["reason"] is None
    assert out["quad"] is not None and len(out["quad"]) == 4
    assert float(np.abs(np.asarray(out["quad"], np.float32) - quad).max()) < 60.0


def test_detect_falls_back_when_model_quad_has_a_structural_flag(ctx, monkeypatch):
    """模型四角撞上 `degenerate_quad` 这类硬伤时必须落经典档，并把否决原因写清。

    像素证据类 flags（crop_line_inside_page 等）不触发回退 —— 那是人工确认信号。
    """
    data, quad = page_png()
    stored = upload(ctx, data)
    bad = np.array([[140, 120], [520, 130], [500, 430], [141, 124]], np.float32)
    stub_model(monkeypatch, bad)
    use_fake(monkeypatch, quad, 0.92)
    out = call(ctx, DETECT, {"image": stored.id})
    assert out["quad_source"] == "classical" and out["model"] == "classical"
    assert out["weight"] is None
    assert out["quad_model"]["reason"] == "REJECTED_BY_CHECK"
    assert "degenerate_quad" in out["quad_model"]["detail"]
    assert out["quad"] is not None and out["needs_review"] is False


def test_detect_classical_param_never_touches_the_model(ctx, monkeypatch):
    """显式 classical 时不许跑模型（排障用：把两档的差异钉死）。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    stub_model(monkeypatch, quad)
    use_fake(monkeypatch, quad, 0.92)
    out = call(ctx, DETECT, {"image": stored.id, "model": "classical"})
    assert out["quad_source"] == "classical" and out["model"] == "classical"
    assert out["quad_model"]["reason"] == "DISABLED"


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
    stored = stale.put(data, filename="p.png", mime="image/png", module="imagefix")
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
    # classical 档不跑模型：model_ms 应为 0，"找边耗时"看 classical_ms。
    assert out["timings"]["model_ms"] == 0
    assert out["timings"]["classical_ms"] > 0
    assert out["timings"]["check_ms"] > 0
    assert out["weight"] is None and out["model"] == "classical"
    assert out["quad_source"] == "classical"
    assert out["quad"] is not None and not out["needs_review"], out["flags"]
    assert out["provider"]["tier"] == "cpu"                       # D-2 默认 cpu


# ═══════════════════════════ rectify ═══════════════════════════════════════
RECTIFY = "toolbox.imagefix.rectify@1.0"
CONTRACT_RECTIFY_KEYS = {"result", "width", "height", "margin_px", "content_cut", "timings"}


def test_rectify_reports_the_skew_decision(ctx):
    """倾斜修正的四个字段必须回给界面；没转也要写清原因（量不出就不动，不猜）。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    out = call(ctx, RECTIFY, {"image": stored.id, "quad": quad.tolist()})
    assert {"skew_deg", "skew_applied", "skew_mad_deg", "skew_reason"} <= set(out)
    assert isinstance(out["skew_applied"], bool) and out["skew_reason"]
    if out["skew_applied"]:
        assert out["skew_deg"] is not None
    assert out["width"] > 0 and out["height"] > 0


def test_rectify_contract_shape_and_a4_output(ctx):
    data, quad = page_png()
    stored = upload(ctx, data)
    out = call(ctx, RECTIFY, {"image": stored.id, "quad": quad.tolist(), "paper": "a4"})
    assert CONTRACT_RECTIFY_KEYS <= set(out), sorted(CONTRACT_RECTIFY_KEYS - set(out))
    assert out["result"]["id"].startswith("sha256:") and out["result"]["kind"] == "artifact"
    assert sorted((out["width"], out["height"])) == sorted(G.A4_PORTRAIT)
    assert out["margin_px"] >= G.SAFETY_PX == 24                  # 自带 ≥2mm 安全边
    assert set(out["content_cut"]) == {"x", "y", "w", "h"}
    assert set(out["timings"]) == {"rectify_ms"}
    assert out["paper"] == "a4" and out["dpi"] == G.TARGET_DPI
    cc = out["content_cut"]
    assert 0 < cc["x"] and 0 < cc["y"]
    assert cc["x"] + cc["w"] <= out["width"] and cc["y"] + cc["h"] <= out["height"]
    assert out["needs_review"] is False


def test_rectify_defaults_to_the_papers_true_aspect_and_honest_dpi(ctx):
    """默认不再硬拉成 A4：比例跟随四角围出的纸，dpi 按成品长边 / A4 长边估算。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    out = call(ctx, RECTIFY, {"image": stored.id, "quad": quad.tolist()})
    assert out["paper"] == "auto"
    src_w = (float(np.linalg.norm(quad[1] - quad[0])) + float(np.linalg.norm(quad[2] - quad[3]))) / 2.0
    src_h = (float(np.linalg.norm(quad[3] - quad[0])) + float(np.linalg.norm(quad[2] - quad[1]))) / 2.0
    assert abs(out["width"] / out["height"] - src_w / src_h) < 0.03, (out["width"], out["height"])
    assert out["dpi"] == max(1, int(round(max(out["width"], out["height"]) / G.A4_LONG_IN)))
    assert out["dpi"] != G.TARGET_DPI                            # 小图不许谎报 300
    assert out["margin_px"] >= int(round(2.0 * out["dpi"] / 25.4))


def test_rectify_result_is_a_real_jpeg_at_the_reported_size(ctx):
    """回显的 width/height 必须是**成品**的尺寸（页面按它铺预览）。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    out = call(ctx, RECTIFY, {"image": stored.id, "quad": quad.tolist()})
    got = ctx.staging.resolve(out["result"]["id"])
    with Image.open(got.path) as im:
        assert im.format == "JPEG"
        assert im.size == (out["width"], out["height"])
        assert round(im.info.get("dpi", (0, 0))[0]) == out["dpi"]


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
    skewed = [[200, 120], [560, 130], [640, 300], [160, 305]]      # test_imagefix_geometry 的梯形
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
EXPORT = "toolbox.imagefix.export_pdf@1.0"
CONTRACT_EXPORT_KEYS = {"result", "filename", "pages", "bytes",
                        "conservative_dpi", "printable_dpi"}


def _rectified_handle(ctx, paper="auto", **kw):
    data, quad = page_png(**kw)
    stored = upload(ctx, data)
    return call(ctx, RECTIFY,
                {"image": stored.id, "quad": quad.tolist(), "paper": paper})["result"]["id"]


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
    h = _rectified_handle(ctx, paper="a4")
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


def test_export_pdf_margin_range_is_0_to_30_and_outside_is_refused_not_clamped(ctx):
    """§F7 自 2026-12-01 放宽到 0–30mm：A5/16K 的装订留白要得下。

    12mm（当年冻结契约的示例值）现在必须**真的生效**；越界仍然如实拒绝、
    绝不静默夹到 30（那样界面会以为 40mm 生效了）。
    """
    h = _rectified_handle(ctx)
    ok = call(ctx, EXPORT, {"images": [h], "layout": {"margin_mm": 12}})
    assert ok["layout"]["margin_mm"] == 12 and ok["pages"] == 1

    err = expect_error(ctx, EXPORT, {"images": [h], "layout": {"margin_mm": 40}})
    assert err.code == "BAD_REQUEST"
    assert "§F7" in err.message and "0.0–30.0" in err.message
    assert err.details["allowed"] == [0.0, 30.0]


def test_export_pdf_accepts_custom_paper_size(ctx):
    h = _rectified_handle(ctx)
    out = call(ctx, EXPORT, {"images": [h],
                             "layout": {"paper": [148, 210], "margin_mm": 5, "fit": "contain"}})
    pl = out["placements"][0][0]
    assert pl["canvas"] == [1748, 2480], "A5@300dpi 应是 1748×2480"
    assert pl["inside"] is True
    assert list(out["layout"]["paper"]) == [148.0, 210.0]

    err = expect_error(ctx, EXPORT, {"images": [h], "layout": {"paper": [10, 210]}})
    assert err.code == "BAD_REQUEST" and "50" in err.message


@pytest.mark.parametrize("layout,msg", [({"paper": "a7"}, "paper"),
                                        ({"fit": "squish"}, "fit"),
                                        ({"orientation": "sideways"}, "orientation"),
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


def test_export_pdf_landscape_uses_the_same_physical_page_as_print(ctx):
    """REVIEW-2026-12-03 P1-4：导出 PDF 的 orientation 必须真正作用到内核版面，不能永远 keep 竖版。"""
    h = _rectified_handle(ctx)
    out = call(ctx, EXPORT, {
        "images": [h],
        "layout": {"paper": "a4", "orientation": "landscape", "margin_mm": 3},
    })
    placement = out["placements"][0][0]
    assert placement["canvas"] == [3508, 2480]
    assert placement["landscape"] is True
    assert out["layout"]["orientation"] == "landscape"


# ═══════════════════════ export_sheets（批量套打拼版） ═══════════════════
EXPORT_SHEETS = "toolbox.imagefix.export_sheets@1.0"


def _sheet_handle(ctx, w, h):
    buf = BytesIO()
    Image.fromarray(np.full((h, w, 3), 255, np.uint8)).save(buf, format="PNG")
    return upload(ctx, buf.getvalue(), f"sheet-{w}x{h}.png").id


def test_export_sheets_custom_page_multi_page(ctx):
    """整版图按 page_mm@300dpi 预拼；这里只写壳：页数、纸张、PDF MediaBox 三样都要对。"""
    h1 = _sheet_handle(ctx, 1200, 600)     # 2:1
    h2 = _sheet_handle(ctx, 1200, 600)
    out = call(ctx, EXPORT_SHEETS, {"images": [h1, h2],
                                    "layout": {"page_mm": [200, 100], "filename": "套打-2版.pdf"}})
    assert {"result", "filename", "pages", "page_mm", "bytes"} <= set(out)
    assert out["pages"] == 2 and out["page_mm"] == [200, 100]
    assert out["filename"] == "套打-2版.pdf"
    assert out["result"]["mime"] == "application/pdf"
    raw = ctx.staging.resolve(out["result"]["id"]).path.read_bytes()
    assert raw.startswith(b"%PDF-1.4") and raw.rstrip().endswith(b"%%EOF")
    assert b"/Filter /FlateDecode" in raw
    assert "pdf" not in out
    assert raw.count(b"/MediaBox [0 0 566.93 283.46]") == 2, "每页都要用自定义纸张，不是 A4 预设"
    assert raw.count(b"\nstream\n") == raw.count(b"\nendstream") >= 3


def test_export_sheets_rejects_sheet_ratio_that_does_not_match_paper(ctx):
    """整版图比例和纸张不一致会直接拒收 —— 内核不做二次拉伸（糊字）。"""
    h = _sheet_handle(ctx, 1200, 600)
    err = expect_error(ctx, EXPORT_SHEETS, {"images": [h], "layout": {"page_mm": [210, 297]}})
    assert err.code == "BAD_REQUEST"
    assert "比例" in err.message and "不做拉伸" in err.message


@pytest.mark.parametrize("layout,msg", [
    ({"page_mm": [5, 100]}, "10–2000"),
    ({"page_mm": [200]}, "page_mm"),
    ({"page_mm": "200x100"}, "page_mm"),
    ({"page_mm": [200, "宽"]}, "两个数字"),
])
def test_export_sheets_bad_page_mm_is_bad_request(ctx, layout, msg):
    h = _sheet_handle(ctx, 1200, 600)
    err = expect_error(ctx, EXPORT_SHEETS, {"images": [h], "layout": layout})
    assert err.code == "BAD_REQUEST" and msg in err.message


def test_export_sheets_needs_layout_object_and_handles(ctx):
    h = _sheet_handle(ctx, 1200, 600)
    assert expect_error(ctx, EXPORT_SHEETS, {"images": [h], "layout": "200x100"}).code == "BAD_REQUEST"
    assert expect_error(ctx, EXPORT_SHEETS, {"images": [], "layout": {"page_mm": [200, 100]}}).code == "BAD_REQUEST"


def test_export_sheets_filename_is_sanitized_and_never_a_path(ctx):
    h = _sheet_handle(ctx, 1200, 600)
    out = call(ctx, EXPORT_SHEETS, {
        "images": [h],
        "layout": {"page_mm": [200, 100], "filename": "../../etc/passwd"},
    })
    assert "/" not in out["filename"] and ".." not in out["filename"]
    assert out["filename"].endswith(".pdf") and "passwd" in out["filename"]
    assert out["result"]["name"] == out["filename"]


def _noise_sheet_handle(ctx, w, h):
    rng = np.random.default_rng(11)
    arr = rng.integers(0, 256, (h, w, 3), dtype=np.uint8)
    buf = BytesIO()
    Image.fromarray(arr).save(buf, format="PNG")
    return upload(ctx, buf.getvalue(), f"noise-{w}x{h}.png").id


def test_export_sheets_photo_compression_uses_dctdecode(ctx):
    """显式 photo：20 页实拍不能再用 FlateDecode 撞 128MiB；PDF 里应是 DCTDecode。"""
    h = _noise_sheet_handle(ctx, 1200, 600)
    out = call(ctx, EXPORT_SHEETS, {
        "images": [h], "layout": {"page_mm": [200, 100]}, "compression": "photo",
    })
    raw = ctx.staging.resolve(out["result"]["id"]).path.read_bytes()
    assert b"/Filter /DCTDecode" in raw
    assert b"/Filter /FlateDecode" not in raw
    assert out["compression"] == {"requested": "photo", "pages": ["photo"], "fallback": False}


def test_export_sheets_auto_detects_photo_and_keeps_lineart_lossless(ctx):
    """auto 按内容分：纯白线稿仍 Flate，彩色噪点照片走 DCT。"""
    white = _sheet_handle(ctx, 1200, 600)
    out_white = call(ctx, EXPORT_SHEETS, {"images": [white], "layout": {"page_mm": [200, 100]}})
    raw_white = ctx.staging.resolve(out_white["result"]["id"]).path.read_bytes()
    assert b"/Filter /FlateDecode" in raw_white
    assert out_white["compression"]["pages"] == ["lossless"]

    photo = _noise_sheet_handle(ctx, 1200, 600)
    out_photo = call(ctx, EXPORT_SHEETS, {"images": [photo], "layout": {"page_mm": [200, 100]}})
    raw_photo = ctx.staging.resolve(out_photo["result"]["id"]).path.read_bytes()
    assert b"/Filter /DCTDecode" in raw_photo
    assert out_photo["compression"]["pages"] == ["photo"]


def test_export_sheets_auto_falls_back_to_photo_when_lossless_would_exceed(ctx, monkeypatch):
    """体积兜底：线稿判成 lossless 但总量过软限，整批换 photo，绝不能到 put_artifact 才报错。"""
    monkeypatch.setattr("kernel.capabilities.imagefix.PDF_STREAM_SOFT_LIMIT", 1024)
    h = _sheet_handle(ctx, 1200, 600)
    out = call(ctx, EXPORT_SHEETS, {"images": [h], "layout": {"page_mm": [200, 100]}})
    raw = ctx.staging.resolve(out["result"]["id"]).path.read_bytes()
    assert b"/Filter /DCTDecode" in raw
    assert out["compression"]["fallback"] in (True, "photo-q90")
    assert out["compression"]["pages"][0].startswith("photo")


def test_export_sheets_rejects_unknown_compression(ctx):
    h = _sheet_handle(ctx, 1200, 600)
    err = expect_error(ctx, EXPORT_SHEETS, {
        "images": [h], "layout": {"page_mm": [200, 100]}, "compression": "zip",
    })
    assert err.code == "BAD_REQUEST" and "auto | photo | lossless" in err.message


def test_export_sheets_release_inputs_frees_staging_objects(ctx):
    h1 = _sheet_handle(ctx, 1200, 600)
    # 造第二个不同内容句柄，避免内容寻址去重后只剩一个对象
    buf = BytesIO()
    Image.fromarray(np.full((600, 1200, 3), 240, np.uint8)).save(buf, format="PNG")
    h2 = upload(ctx, buf.getvalue(), "sheet-2.png").id
    out = call(ctx, EXPORT_SHEETS, {
        "images": [h1, h2],
        "layout": {"page_mm": [200, 100], "filename": "套打释放.pdf"},
        "release_inputs": True,
    })
    assert ctx.staging.resolve(out["result"]["id"]).path.is_file()
    for dead in (h1, h2):
        with pytest.raises(KernelError) as ex:
            ctx.staging.resolve(dead)
        assert ex.value.code == "HANDLE_NOT_FOUND"


# ═══════════════════════════ 拉直：文本行档常驻，模型档可选 ═══════════════
def test_dewarp_is_always_ready_with_text_method():
    """拉直不再随 torch 缺席降级：文本行档无模型随包可用，模型档只是可选。"""
    cap = [c for c in handlers.status_report()["capabilities"]
           if c["ref"] == "toolbox.imagefix.dewarp@1.0"]
    assert len(cap) == 1
    assert cap[0]["state"] == "ready"
    assert "文本行" in cap[0]["note"] and "UVDoc" in cap[0]["note"]


def test_dewarp_text_method_runs_without_torch(ctx):
    """调文本行档拿到真实产物；平纸/无字页会如实 applied=false，不抛错。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    out = call(ctx, "toolbox.imagefix.dewarp@1.0",
               {"image": stored.id, "quad": quad.tolist(), "method": "text"})
    assert {"result", "applied", "reason", "method", "metrics"} <= set(out)
    assert out["method"] == "text" and isinstance(out["applied"], bool)
    assert out["reason"]                      # 要么拉了，要么如实说为什么不拉
    assert out["width"] > 0 and out["height"] > 0
    assert out["result"]["mime"] == "image/png"
    with Image.open(ctx.staging.resolve(out["result"]["id"]).path) as im:
        assert im.format == "PNG"


def test_dewarp_custom_model_selection_is_forwarded(ctx, monkeypatch, tmp_path):
    data, _ = page_png()
    stored = upload(ctx, data)
    path = tmp_path / "grid.onnx"
    path.write_bytes(b"test")
    monkeypatch.setattr(model_registry, "resolve_doc_dewarp_model", lambda model_id: {
        "id": model_id, "name": "门店展平", "filePaths": [str(path)], "inputSize": [320, 480],
    })
    seen = {}

    def fake_dewarp(rgb, quad, **kwargs):
        seen.update(kwargs)
        return {"image": rgb, "applied": True, "reason": "已展平", "method": "uvdoc",
                "dpi": 300, "model_id": "custom-grid", "model_name": "门店展平",
                "model_used": True, "uvdoc_available": True}

    monkeypatch.setattr(G, "dewarp", fake_dewarp)
    out = call(ctx, "toolbox.imagefix.dewarp@1.0",
               {"image": stored.id, "method": "auto", "cropped": True, "model": "custom-grid"})
    assert seen["model_path"] == str(path) and seen["model_input_size"] == [320, 480]
    assert out["model"] == "custom-grid" and out["model_used"] is True


def test_dewarp_custom_model_failure_does_not_silently_fallback(ctx, monkeypatch):
    data, _ = page_png()
    stored = upload(ctx, data)
    monkeypatch.setattr(model_registry, "resolve_doc_dewarp_model", lambda model_id: {
        "id": model_id, "name": "门店展平", "filePaths": ["/tmp/grid.onnx"], "inputSize": [8, 8],
    })
    monkeypatch.setattr(G, "dewarp", lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("坏网格")))
    err = expect_error(ctx, "toolbox.imagefix.dewarp@1.0",
                       {"image": stored.id, "method": "uvdoc", "cropped": True, "model": "custom-grid"})
    assert err.code == "PROVIDER_FALLBACK" and "没有替换" in str(err)


def test_classify_enhance_outputs_lossless_png(ctx):
    """中间增强产物走无损 PNG，避免导出前反复有损重压。"""
    data, _ = page_png()
    stored = upload(ctx, data)
    out = call(ctx, "toolbox.imagefix.classify_enhance@1.0",
               {"image": stored.id, "mode": "auto"})
    assert out["result"]["mime"] == "image/png"
    with Image.open(ctx.staging.resolve(out["result"]["id"]).path) as im:
        assert im.format == "PNG"


def test_dewarp_curves_manual_bounds_map_to_a4(ctx):
    """人工曲边：直边（角点 + 边中点）摊平后保持纸的真实比例；a4 仍需显式指定。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    tl, tr, br, bl = (np.asarray(p, dtype=np.float64) for p in quad)
    curves = {"top": [tl.tolist(), ((tl + tr) / 2).tolist(), tr.tolist()],
              "right": [tr.tolist(), ((tr + br) / 2).tolist(), br.tolist()],
              "bottom": [br.tolist(), ((br + bl) / 2).tolist(), bl.tolist()],
              "left": [bl.tolist(), ((bl + tl) / 2).tolist(), tl.tolist()]}
    out = call(ctx, "toolbox.imagefix.dewarp_curves@1.0",
               {"image": stored.id, "curves": curves})
    assert out["applied"] is True and out["margin_px"] == 0
    assert out["paper"] == "auto"
    # 不再被强行拉成 A4：长边夹在 1000–4000，比例跟随四边围出的纸
    w_src = (float(np.linalg.norm(tr - tl)) + float(np.linalg.norm(br - bl))) / 2.0
    h_src = (float(np.linalg.norm(bl - tl)) + float(np.linalg.norm(br - tr))) / 2.0
    assert 1000 <= max(out["width"], out["height"]) <= 4000
    assert abs(out["width"] / out["height"] - w_src / h_src) < 0.03
    a4 = call(ctx, "toolbox.imagefix.dewarp_curves@1.0",
              {"image": stored.id, "curves": curves, "paper": "a4"})
    assert (a4["width"], a4["height"]) in ((2480, 3508), (3508, 2480))


def test_dewarp_curves_accepts_four_points_per_edge(ctx):
    """8 手柄方案：4 点 = 三次贝塞尔（起点/C1/C2/终点）也要能落到 A4。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    tl, tr, br, bl = (np.asarray(p, dtype=np.float64) for p in quad)

    def line(a, b):
        return [a.tolist(), (a + (b - a) / 3.0).tolist(),
                (a + (b - a) * 2.0 / 3.0).tolist(), b.tolist()]

    curves = {"top": line(tl, tr), "right": line(tr, br),
              "bottom": line(br, bl), "left": line(bl, tl)}
    out = call(ctx, "toolbox.imagefix.dewarp_curves@1.0",
               {"image": stored.id, "curves": curves})
    assert out["applied"] is True and out["width"] > 0 and out["height"] > 0


def _spatial_grid(w: int, h: int, inset: float = 10.0) -> np.ndarray:
    gw, gh = 31, 45
    sx = np.linspace(inset, w - 1 - inset, gw, dtype=np.float32)
    sy = np.linspace(inset, h - 1 - inset, gh, dtype=np.float32)
    gx, gy = np.meshgrid(sx, sy)
    return np.stack([gx / (w - 1) * 2.0 - 1.0,
                     gy / (h - 1) * 2.0 - 1.0]).astype(np.float32)


def _spatial_curves(w: int, h: int, inset: float = 20.0) -> dict:
    box = [(inset, inset), (w - 1 - inset, inset),
           (w - 1 - inset, h - 1 - inset), (inset, h - 1 - inset)]

    def line(a, b):
        return [[a[0], a[1]], [b[0], b[1]]]

    return {"top": line(box[0], box[1]), "right": line(box[1], box[2]),
            "bottom": line(box[2], box[3]), "left": line(box[3], box[0])}


def test_dewarp_curves_spatial_uses_full_frame_grid(ctx, monkeypatch):
    """spatial=true：原图 UVDoc 网格作基底，输出跟随原图画幅；模型缺席才退回几何映射。"""
    data, _ = page_png()
    stored = upload(ctx, data)
    w, h = 900, 700
    monkeypatch.setattr(G, "uvdoc_grid", lambda rgb: _spatial_grid(rgb.shape[1], rgb.shape[0]))
    out = call(ctx, "toolbox.imagefix.dewarp_curves@1.0",
               {"image": stored.id, "curves": _spatial_curves(w, h), "spatial": True})
    assert out["applied"] is True and out["spatial"] is True
    assert out["dewarp"]["applied"] is True and out["dewarp"]["method"] == "uvdoc"
    assert out["metrics"]["base"] == "uvdoc" and out["metrics"]["grid_correction_px"] > 0
    assert abs(out["width"] / out["height"] - w / h) < 0.01


def test_dewarp_curves_forwards_custom_model(ctx, monkeypatch):
    data, _ = page_png()
    stored = upload(ctx, data)
    monkeypatch.setattr(model_registry, "resolve_doc_dewarp_model", lambda model_id: {
        "id": model_id, "name": "门店展平", "filePaths": ["/tmp/grid.onnx"], "inputSize": [320, 480],
    })
    seen = {}

    def custom_grid(rgb, **kwargs):
        seen.update(kwargs)
        return _spatial_grid(rgb.shape[1], rgb.shape[0])

    monkeypatch.setattr(G, "uvdoc_grid", custom_grid)
    out = call(ctx, "toolbox.imagefix.dewarp_curves@1.0",
               {"image": stored.id, "curves": _spatial_curves(900, 700),
                "spatial": True, "model": "custom-grid"})
    assert seen == {"model_path": "/tmp/grid.onnx", "model_input_size": [320, 480]}
    assert out["dewarp"]["model"] == "custom-grid" and out["dewarp"]["model_used"] is True


def test_dewarp_curves_spatial_reports_fallback_without_hiding_it(ctx, monkeypatch):
    """模型缺席不是失败：曲边照做，但 spatial=false 且 reason 必须说清退回几何映射。"""
    data, _ = page_png()
    stored = upload(ctx, data)
    monkeypatch.setattr(G, "uvdoc_grid", lambda rgb: None)
    out = call(ctx, "toolbox.imagefix.dewarp_curves@1.0",
               {"image": stored.id, "curves": _spatial_curves(900, 700), "spatial": True})
    assert out["applied"] is True and out["spatial"] is False
    assert out["dewarp"]["applied"] is False and out["dewarp"]["reason"]


def test_dewarp_curves_spatial_accepts_fold_lines(ctx, monkeypatch):
    """折痕线只在折痕附近生效：top-level 与 dewarp 块都要如实回报 folds_applied。"""
    data, _ = page_png()
    stored = upload(ctx, data)
    monkeypatch.setattr(G, "uvdoc_grid", lambda rgb: _spatial_grid(rgb.shape[1], rgb.shape[0]))
    out = call(ctx, "toolbox.imagefix.dewarp_curves@1.0",
               {"image": stored.id, "curves": _spatial_curves(900, 700),
                "spatial": True, "folds": [[[0, 350], [899, 350]]]})
    assert out["folds_applied"] is True and out["fold_reason"] is None
    assert out["dewarp"]["folds_applied"] is True
    assert out["metrics"]["base"] == "uvdoc+folds"
    assert out["metrics"]["folds"] == 1


def test_dewarp_curves_reports_a_fold_that_cannot_split_the_page(ctx, monkeypatch):
    data, _ = page_png()
    stored = upload(ctx, data)
    monkeypatch.setattr(G, "uvdoc_grid", lambda rgb: _spatial_grid(rgb.shape[1], rgb.shape[0]))
    out = call(ctx, "toolbox.imagefix.dewarp_curves@1.0",
               {"image": stored.id, "curves": _spatial_curves(900, 700),
                "spatial": True, "folds": [[[0, 8], [899, 8]]]})
    assert out["applied"] is True and out["folds_applied"] is False
    assert out["fold_reason"]
    assert out["dewarp"]["folds_applied"] is False


def test_detect_curves_preserves_local_snap_tracks_and_is_read_only(ctx, monkeypatch, tmp_path):
    """自动识别只回边界 + 可信度；吸附种子必须保留局部节点，不落产物。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    seed_sizes = []
    real_snap = ES.snap_curves

    def spy_snap(img, curves, **kwargs):
        seed_sizes.append({key: len(value) for key, value in curves.items()})
        return real_snap(img, curves, **kwargs)

    monkeypatch.setattr(ES, "snap_curves", spy_snap)
    out = call(ctx, "toolbox.imagefix.detect_curves@1.0",
               {"image": stored.id, "quad": quad.tolist()})
    assert {"curves", "edges", "usable", "detected_edges", "confidence",
            "reason", "metrics", "timings"} <= set(out)
    assert set(out["curves"]) == {"top", "right", "bottom", "left"}
    assert seed_sizes[0] == {"top": 17, "right": 17, "bottom": 17, "left": 17}
    for key, pts in out["curves"].items():
        arr = np.asarray(pts, dtype=float)
        assert 2 <= len(pts) <= 64 and arr.ndim == 2 and arr.shape[1] == 2
        if out["snap"]["edges"][key]["applied"]:
            assert len(pts) == 17
    for row in out["edges"].values():
        assert {"usable", "source", "confidence", "reason"} <= set(row)
        assert row["source"] in ("detected", "seed")
    assert "result" not in out                    # 只读能力不产出句柄
    assert out["quad_source"] == "input"
    # 不给 quad 时先试四角模型（有可用权重就用），没有模型才回退 classical 原图检测，
    # 仍然检不到才退整幅内缩 —— 三种来源都必须如实写进 quad_source。
    # 这里把权重指到不存在的路径，让断言与本机是否装了 13MB 权重无关。
    monkeypatch.setenv("ANTTOOLBOX_DOCQUAD_MODEL", str(tmp_path / "missing.onnx"))
    auto = call(ctx, "toolbox.imagefix.detect_curves@1.0", {"image": stored.id})
    assert auto["quad_source"] in ("detected", "default")
    assert auto["quad_model"]["available"] is False
    assert auto["quad_model"]["reason"] in ("WEIGHT_MISSING", "DEPENDENCY_MISSING")
    assert np.asarray(auto["quad"], dtype=float).shape == (4, 2)
    # 明确关掉模型：必须走回退链路，并说明原因
    off = call(ctx, "toolbox.imagefix.detect_curves@1.0",
               {"image": stored.id, "use_model": False})
    assert off["quad_source"] in ("detected", "default")
    assert off["quad_model"]["reason"] == "DISABLED"


def test_snap_curves_pulls_edges_onto_the_page_and_is_read_only(ctx):
    """吸附只回修正后的曲线 + 每边判决，不落产物；角点确认过就别乱跑。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    tl, tr, br, bl = (np.asarray(p, dtype=np.float64) for p in quad)

    def line(a, b):
        return [a.tolist(), (a + (b - a) / 3.0).tolist(),
                (a + (b - a) * 2.0 / 3.0).tolist(), b.tolist()]

    curves = {"top": line(tl, tr), "right": line(tr, br),
              "bottom": line(br, bl), "left": line(bl, tl)}
    out = call(ctx, "toolbox.imagefix.snap_curves@1.0",
               {"image": stored.id, "curves": curves, "quad": quad.tolist()})
    assert {"curves", "edges", "corners", "applied", "snapped_edges",
            "quad_changed", "metrics", "timings"} <= set(out)
    assert out["applied"] is True and out["snapped_edges"] >= 3
    assert "result" not in out
    assert set(out["curves"]) == {"top", "right", "bottom", "left"}
    for key in ("top", "right", "bottom", "left"):
        row = out["edges"][key]
        assert {"applied", "reason", "coverage", "shift_px", "confidence"} <= set(row)
    # 四角离画幅足够远 → 是用户锚点，吸附不许把它们拖走
    assert np.allclose(np.asarray(out["corners"], dtype=float), quad, atol=2.0)
    assert out["quad_changed"] is False


def test_snap_curves_ranges_only_rewrite_the_requested_span(ctx):
    """局部重吸：只动请求的边段，段外与其它边原样回显，角点一个都不挪。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    tl, tr, br, bl = (np.asarray(p, dtype=np.float64) for p in quad)

    def line(a, b, bow=0.0):
        t = np.linspace(0, 1, 17)
        base = a[None, :] + (b - a)[None, :] * t[:, None]
        n = np.array([-(b - a)[1], (b - a)[0]], dtype=np.float64)
        n /= max(1e-9, float(np.linalg.norm(n)))
        return (base + n[None, :] * (bow * np.sin(np.pi * t))[:, None]).tolist()

    curves = {"top": line(tl, tr, 6.0), "right": line(tr, br),
              "bottom": line(br, bl), "left": line(bl, tl)}
    before = {k: np.asarray(v, dtype=np.float64) for k, v in curves.items()}
    out = call(ctx, "toolbox.imagefix.snap_curves@1.0",
               {"image": stored.id, "curves": curves, "quad": quad.tolist(),
                "ranges": {"top": [0.3, 0.7]}})
    assert out["ranges"] == {"top": [0.3, 0.7]}
    assert out["quad_changed"] is False
    assert np.allclose(np.asarray(out["corners"], dtype=float), quad, atol=1.0)
    for key in ("right", "bottom", "left"):
        assert out["edges"][key]["skipped"] is True
        assert np.allclose(np.asarray(out["curves"][key], dtype=float), before[key], atol=0.01)
    top = np.asarray(out["curves"]["top"], dtype=float)
    assert top.shape == before["top"].shape
    u = np.r_[0.0, np.cumsum(np.hypot(*np.diff(before["top"], axis=0).T))]
    u = u / u[-1]
    outside = (u < 0.2) | (u > 0.8)          # 羽化带之外必须一字不动
    assert np.allclose(top[outside], before["top"][outside], atol=0.05)
    assert np.allclose(top[0], before["top"][0], atol=0.05)      # 端点 = 角点
    assert np.allclose(top[-1], before["top"][-1], atol=0.05)


def test_snap_curves_ranges_reject_bad_shape(ctx):
    """区间写反 / 边名不认识 → BAD_REQUEST，而不是默默整边吸附。"""
    data, quad = page_png()
    stored = upload(ctx, data)
    tl, tr, br, bl = (np.asarray(p, dtype=np.float64) for p in quad)

    def line(a, b):
        return [a.tolist(), (a + (b - a) / 3.0).tolist(),
                (a + (b - a) * 2.0 / 3.0).tolist(), b.tolist()]

    curves = {"top": line(tl, tr), "right": line(tr, br),
              "bottom": line(br, bl), "left": line(bl, tl)}
    base = {"image": stored.id, "curves": curves, "quad": quad.tolist()}
    err = expect_error(ctx, "toolbox.imagefix.snap_curves@1.0",
                       {**base, "ranges": {"top": [0.7, 0.3]}})
    assert err.code == "BAD_REQUEST" and "u0 < u1" in err.message
    err = expect_error(ctx, "toolbox.imagefix.snap_curves@1.0",
                       {**base, "ranges": {"middle": [0.2, 0.6]}})
    assert err.code == "BAD_REQUEST" and "边名" in err.message


def test_blend_range_keeps_ends_and_feathers_the_seam():
    """_blend_range：区间内采用吸附值，羽化带外原样，两端角点永远不动。"""
    from kernel.capabilities import imagefix as IF
    orig = np.stack([np.linspace(0.0, 300.0, 21), np.full(21, 100.0)], axis=1).astype(np.float32)
    snapped = orig - np.array([0.0, 20.0], np.float32)
    out = IF._blend_range(orig, snapped, 0.4, 0.6)
    assert np.allclose(out[0], orig[0]) and np.allclose(out[-1], orig[-1])
    assert out.shape == orig.shape
    assert out[10, 1] == pytest.approx(80.0, abs=0.01)     # u=0.5：完整采用吸附值
    assert np.allclose(out[2], orig[2], atol=0.01)         # u=0.1：羽化带外原样


def test_snap_curves_is_honest_on_a_featureless_image(ctx):
    """没有纸、没有边界：四条边都必须 applied=false，并原样回显曲线。"""
    w, h = 400, 500
    rgb = np.full((h, w, 3), 128, np.uint8)
    buf = BytesIO()
    Image.fromarray(rgb).save(buf, format="PNG")
    stored = upload(ctx, buf.getvalue(), name="blank.png")
    rect = [[[20, 30], [380, 30]], [[380, 30], [380, 470]],
            [[380, 470], [20, 470]], [[20, 470], [20, 30]]]
    curves = {"top": rect[0], "right": rect[1], "bottom": rect[2], "left": rect[3]}
    out = call(ctx, "toolbox.imagefix.snap_curves@1.0",
               {"image": stored.id, "curves": curves})
    assert out["applied"] is False and out["snapped_edges"] == 0
    for key in ("top", "right", "bottom", "left"):
        assert out["edges"][key]["applied"] is False
        assert out["edges"][key]["reason"]
        assert np.allclose(np.asarray(out["curves"][key], dtype=float),
                           np.asarray(curves[key], dtype=float), atol=0.05)


# ═══════════════════════════ 手写擦除（半自动档） ═══════════════════════════
ERASE = "toolbox.imagefix.erase_handwriting@1.0"
ERASE_KEYS = {"result", "width", "height", "applied", "reason", "strokes", "restore_strokes", "brush_px",
              "dilate_px", "protection", "fill", "dpi", "source", "timings", "note"}


def erase_page():
    """与 engine 台架同一张合成页（缩小的 control_fx）：印刷下划线 + 压线手写 + 离线手写团。"""
    from kernel.tests.test_imagefix_erase import make_page as _make
    rgb, printed, gt, _brush = _make()
    buf = BytesIO()
    Image.fromarray(rgb).save(buf, format="PNG")
    return buf.getvalue(), printed, gt


def pen_strokes():
    """店员照着笔迹刷：压线一笔 + 离线手写团（半径 8/14，语义同 engine 的 16px 笔刷）。"""
    return [{"points": [[20, 180], [120, 85]], "radius": 8},
            {"points": [[430, 40], [500, 25]], "radius": 8},
            {"points": [[470, 55]], "radius": 14}]


def test_erase_contract_shape_and_really_removes_pen(ctx):
    data, printed, gt = erase_page()
    stored = upload(ctx, data)
    out = call(ctx, ERASE, {"image": stored.id, "brush": pen_strokes()})
    assert ERASE_KEYS <= set(out), sorted(ERASE_KEYS - set(out))
    assert out["applied"] is True and out["reason"] is None and out["strokes"] == 3
    assert (out["width"], out["height"]) == (640, 240)
    got = ctx.staging.resolve(out["result"]["id"])
    with Image.open(got.path) as im:
        assert im.format == "PNG" and im.size == (out["width"], out["height"])
        arr = np.asarray(im.convert("RGB"))
    d = np.abs(arr.astype(int) - printed.astype(int)).max(2)
    far = (gt > 0) & (np.arange(240)[:, None] < 110)      # 远离下划线的手写团
    assert (d[far] <= 40).mean() > 0.97, "笔刷内的手写没被擦净"


def test_restore_brush_unerases_only_the_restored_area(ctx):
    """恢复笔刷：restore 区从擦除掩码扣掉、原样保留，其它擦除区照常擦净。

    语义是「从底图重算」——页面会把擦除前原图 + 累计 brush + 累计 restore 一起送来，
    所以恢复是精确区域还原，可反复。
    """
    data, printed, gt = erase_page()
    stored = upload(ctx, data)
    stroke_a = {"points": [[430, 40], [500, 25]], "radius": 8}   # 离线手写团
    stroke_b = {"points": [[20, 180], [120, 85]], "radius": 8}   # 另一处
    out = call(ctx, ERASE, {"image": stored.id, "brush": [stroke_a, stroke_b],
                            "restore": [stroke_b]})
    assert out["restore_strokes"] == 1
    got = np.asarray(Image.open(ctx.staging.resolve(out["result"]["id"]).path).convert("RGB"))
    orig = np.asarray(Image.open(stored.path).convert("RGB"))
    # 恢复区(b) 必须与原图**逐位一致**（没被动过）；擦除区(a) 要比原图亮（手写被擦掉）。
    assert np.array_equal(got[85:180, 20:125], orig[85:180, 20:125]), "恢复区被动了，应该原样保留"
    assert got[25:60, 430:505].mean() > orig[25:60, 430:505].mean() + 10, "擦除区没被擦亮"


def test_restore_everything_clears_the_erase_layer(ctx):
    """把擦除区全用 restore 抵消掉 → applied=false（页面据此清空擦除层回原成品）。"""
    data, _printed, _gt = erase_page()
    stored = upload(ctx, data)
    stroke = {"points": [[430, 40], [500, 25]], "radius": 8}
    out = call(ctx, ERASE, {"image": stored.id, "brush": [stroke], "restore": [stroke]})
    assert out["applied"] is False and out["reason"] == "ALL_RESTORED"


def test_erase_protection_defaults_on_and_can_disable(ctx):
    """非墨纸底场重建就绪后，`avoid_printed_lines` 默认开启，也可显式关闭。"""
    data, _printed, _gt = erase_page()
    stored = upload(ctx, data)
    on = call(ctx, ERASE, {"image": stored.id, "brush": pen_strokes()})
    assert on["protection"]["enabled"] is True and on["protection"]["n_rules"] >= 1
    assert on["protection"]["removed_px"] > 0
    from kernel.engine.imagefix import erase as E
    assert on["protection"]["components"][0]["rule"] in E._PROTECTS
    off = call(ctx, ERASE, {"image": stored.id, "brush": pen_strokes(),
                            "avoid_printed_lines": False})
    assert off["protection"]["enabled"] is False and off["protection"]["n_rules"] == 0


def test_erase_color_ink_mode_and_auto_ai_missing_weight(ctx):
    data, _printed, _gt = erase_page()
    stored = upload(ctx, data)
    out = call(ctx, ERASE, {"image": stored.id, "mode": "color_ink"})
    assert out["mode"] == "color_ink"
    assert out["applied"] is True and out["color_ink_px"] > 0
    err = expect_error(ctx, ERASE, {"image": stored.id, "mode": "auto_ai"})
    assert err.code == "WEIGHT_MISSING"


def test_erase_empty_brush_is_a_noop_not_an_error(ctx):
    data, _printed, _gt = erase_page()
    stored = upload(ctx, data)
    out = call(ctx, ERASE, {"image": stored.id})
    assert out["applied"] is False and out["reason"] == "BRUSH_EMPTY"
    got = np.asarray(Image.open(ctx.staging.resolve(out["result"]["id"]).path).convert("RGB"))
    src = np.asarray(Image.open(stored.path).convert("RGB"))
    assert np.array_equal(got, src), "空笔刷必须原样直通"


def test_erase_is_registered_as_ready():
    """C-2 五件配套（涂抹笔刷/恢复笔刷/撤销/擦除前后导出/原图不覆盖）现已齐 → ready。"""
    cap = [c for c in handlers.status_report()["capabilities"]
           if c["ref"] == "toolbox.imagefix.erase_handwriting@1.0"]
    assert len(cap) == 1 and cap[0]["state"] == "ready"
    assert "笔刷" in cap[0]["note"] and "SAM2 吸附未接" in cap[0]["note"]


@pytest.mark.parametrize("brush", [
    "oops",
    [{}],
    [{"points": []}],
    [{"points": [[1, 2, 3]]}],
    [{"points": [[1, "a"]]}],
    [{"points": [[1, 2]], "radius": 0}],
    [{"points": [[1, 2]], "radius": "粗"}],
])
def test_erase_rejects_malformed_brush_as_bad_request(ctx, brush):
    data, _printed, _gt = erase_page()
    stored = upload(ctx, data)
    err = expect_error(ctx, ERASE, {"image": stored.id, "brush": brush})
    assert err.code == "BAD_REQUEST"


# ═══════════════════════════ 端点级：整条链路 ═════════════════════════════
def test_detect_then_rectify_then_pdf_over_http(live):
    """上传→找边→校正→PDF，全程只走三个端点、只传引用（§4.2）。"""
    st, port = live
    boundary = "----imagefixRoundTrip"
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


def test_export_pdf_honors_scale_and_rejects_out_of_range(ctx):
    """文件在纸上的大小：0.25–2.0；scale<1 的放置矩形必须真的更小，越界如实拒绝。"""
    h = _rectified_handle(ctx)
    full = call(ctx, EXPORT, {"images": [h], "layout": {"scale": 1}})
    small = call(ctx, EXPORT, {"images": [h], "layout": {"scale": 0.5}})
    assert small["layout"]["scale"] == 0.5
    fw = full["placements"][0][0]["rect"][2]
    sw = small["placements"][0][0]["rect"][2]
    assert abs(sw / fw - 0.5) < 0.02, f"scale 没进版面：{sw}/{fw}"

    err = expect_error(ctx, EXPORT, {"images": [h], "layout": {"scale": 3}})
    assert err.code == "BAD_REQUEST" and "scale" in err.message
