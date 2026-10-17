"""试卷扫描能力：几何段三条已在 M0 接线，其余仍是桩。

冻结契约（web 泳道据此并行开发；字段名与形状不许改，只允许**加键**）：

    toolbox.docscan.detect@1.0      in {"image": "<句柄>"}
    toolbox.docscan.rectify@1.0     in {"image": "<句柄>", "quad": [[x,y]×4]}
    toolbox.docscan.export_pdf@1.0  in {"images": ["<句柄>", …], "layout": {...}}

传输面沿用 `POST /api/v1/tasks` + `name@version`（§4.1/§4.2），**没有新增端点**：
M4 宿主换的是传输端，不是能力名，所以这里也不许给 docscan 开第二条路。

engine 本体 `kernel/engine/docscan/geometry.py` 不改一行（签名归主线定），这一层只做四件事：
句柄换像素、参数校验与归一、把 engine 的判决映射成 §4.4 的带域错误码、产物落暂存回句柄。

**一处与冻结契约不同的地方（必须写在代码旁边）**：`detect` 的 `reason` 除了
`EDGE_NOT_FOUND` / `LOW_CONFIDENCE` / `null`，还会给出 **`GEOMETRY_CHECK`**。
C-4 裁定 2 要求「与置信度无关的几何自检」能独立把页面推到需人工确认，而那种页面的
成因既不是「四角没检出」也不是「置信度低」，硬塞进那两个值里就是在骗界面
（实测那 4 例静默出错的置信度 0.64~0.80 与干净检出完全重叠）。人话文案在 `reason_detail`。

坐标口径（三条能力共用，界面画手柄就按这个算）：`quad` 用的是 **imageio 解码并 EXIF 归正之后**
的像素坐标，尺寸见响应里的 `image.width/height`；文件原始尺寸与之不等时（超长边>12000px
才会缩），按 `width/source_width` 缩放，响应里 `downscaled` 已如实带着。
"""

import re
import tempfile
import time
from pathlib import Path

import numpy as np

from kernel.api.errors import ERROR_DOMAIN, KernelError
from kernel.capabilities.registry import Registry
from kernel.shared import imageio

MODULE = "docscan"

WIRING = "kernel/engine/docscan/（另一条泳道在写，函数签名归主线定，这里只留接线位）"

# 找边失败的产品动作是「提示重拍 / 拖四角手柄」，不是报错。这里把映射函数先落好，
# 接线时直接用，避免每条能力各写一份文案（历史上 §4.4 的码就是这么散掉的）。
EDGE_MESSAGE = ("四角不可见或四边形退化：内核不猜裁切框（C-4 明写几何自检判疑一律转人工）。"
                "请重拍，或在页面上手动拖四个角")

REASON_EDGE_NOT_FOUND = "EDGE_NOT_FOUND"
REASON_LOW_CONFIDENCE = "LOW_CONFIDENCE"
REASON_GEOMETRY_CHECK = "GEOMETRY_CHECK"      # 见模块 docstring：契约之外多给的第三个值

PAPERS = ("a4", "letter")                     # 与 shared.imageio.PAGE_MM 同表
FITS = ("contain", "stretch")


def edge_not_found(detail: str = "", **details) -> KernelError:
    return KernelError("EDGE_NOT_FOUND",
                       EDGE_MESSAGE + (f"（{detail}）" if detail else ""),
                       retryable=False, details=details)


def needs_review(detail: str, **details) -> KernelError:
    return KernelError("NEEDS_REVIEW", f"该页需要人工确认：{detail}", retryable=False,
                       details=details)


def _ms(seconds) -> float:
    return round(float(seconds) * 1000.0, 1)


def _image_block(ref) -> dict:
    """响应里的 `image`：界面画四角手柄要用的是**解码后**尺寸，不是文件头尺寸。"""
    r = ref.result
    return {"width": r.width, "height": r.height,
            "source_width": r.source_width, "source_height": r.source_height,
            "downscaled": r.downscaled, "format": r.format, "long_side": r.long_side,
            "exif_orientation": r.exif_orientation,
            "print": {"printable_dpi": r.estimate.printable_dpi,
                      "conservative_dpi": r.estimate.conservative_dpi,
                      "level": r.estimate.level, "message": r.estimate.message},
            "note": "quad 坐标口径 = 本块 width/height（EXIF 归正后的像素）；"
                    "与 source_width/height 不等时按 width/source_width 换算手柄位置"}


def _quad_input(input: dict, *, key: str = "quad"):
    """校验页面给的四个角点。**只认形状与有限值**，判不判得出来交给几何自检。"""
    raw = input.get(key)
    if raw is None:
        raise KernelError(
            "BAD_REQUEST",
            f"input 里必须带 `{key}`：[[x,y]×4]，顺序 左上/右上/右下/左下，像素坐标。"
            "自动找边不可用时由页面拖四个角给出（C-4 裁定 3：手动四角是主路径不是兜底）",
            retryable=False, details={"required": [key]})
    try:
        arr = np.asarray(raw, dtype=np.float64)
    except (TypeError, ValueError):
        raise KernelError("BAD_REQUEST",
                          f"`{key}` 要 4 个 [x, y] 数字对，收到 {str(raw)[:120]!r}",
                          retryable=False) from None
    if arr.shape != (4, 2) or not np.isfinite(arr).all():
        raise KernelError("BAD_REQUEST",
                          f"`{key}` 必须是 4×2 的有限数字矩阵（顺序 左上/右上/右下/左下），"
                          f"收到 shape={arr.shape}", retryable=False,
                          details={"got": str(raw)[:120]})
    return arr.astype(np.float32)


def _detect_reason(res: dict):
    """geometry 的 flags → 契约的 reason 枚举。顺序即优先级：判不出四角 > 形状可疑 > 置信度低。"""
    if res.get("quad") is None:
        return REASON_EDGE_NOT_FOUND
    flags = [f for f in res["flags"] if f != "low_confidence"]
    if flags:
        return REASON_GEOMETRY_CHECK
    if "low_confidence" in res["flags"]:
        return REASON_LOW_CONFIDENCE
    return None


# ── 1. 找边 ────────────────────────────────────────────────────────────────
def detect(ctx, input: dict) -> dict:
    """`toolbox.docscan.detect@1.0`：**无模型**检角 + 与置信度无关的几何自检。

    判不出来**不是错误**：返回 `quad:null` + `needs_review:true` + `reason`，
    让页面把「重拍 / 拖四角」这条产品动作做出来（§4.4 algorithm 域）。

    2026-10-17 起找边不再有权重可缺：DocAligner 三枚 ONNX 因许可未闭环出局，
    这一条改跑 `engine/docscan/classical.py`，所以 `WEIGHT_MISSING` 在这条能力上
    已经不可能出现（`weight` 恒为 null，字段留着是给界面不改形状用的）。
    """
    from kernel.engine.docscan import geometry

    ref = ctx.image_from(input)
    model = str(input.get("model") or geometry.EDGE_MODEL)
    if model != geometry.EDGE_MODEL:
        raise KernelError("BAD_REQUEST",
                          f"model 只有 {geometry.EDGE_MODEL!r} 一档（无模型几何档）："
                          "heatmap / point 是 DocAligner 的两档，权重已因许可出局、不再提供",
                          retryable=False, details={"allowed": [geometry.EDGE_MODEL],
                                                    "got": model})

    res = geometry.find_edges(ref.rgb, model=model)
    reason = _detect_reason(res)
    out = {
        "quad": res["quad"],
        "confidence": float(res["confidence"]),
        "flags": list(res["flags"]),
        "needs_review": bool(res["needs_review"]),
        "reason": reason,
        "image": _image_block(ref),
        "timings": {"model_ms": _ms(res["timings"]["model"]),
                    "check_ms": _ms(res["timings"]["check"])},
        "reason_detail": res.get("reason"),
        "confidence_threshold": geometry.CONF_THRESHOLD,
        "model": model, "weight": res["weight"],
        "metrics": res.get("metrics") or {},
    }
    if reason == REASON_EDGE_NOT_FOUND:
        ctx.warn("EDGE_NOT_FOUND", EDGE_MESSAGE, flags=out["flags"])
    elif out["needs_review"]:
        ctx.warn("NEEDS_REVIEW",
                 f"这一页自动找边不可信（{reason}）：{(res.get('reason') or '')[:200]}；"
                 "请人工确认四个角再继续，几何自检判疑一律转人工（C-4）",
                 flags=out["flags"], confidence=out["confidence"])
    out["provider"] = ctx.provider()
    return out


# ── 2. 透视校正 ────────────────────────────────────────────────────────────
def _content_rect(cv2, ordered_quad, quad_used, size):
    """把**原始四角**（不含外扩）映射进输出，得到内容矩形。

    算法与 `geometry.rectify` 内部算 `margin_px` 时用的是同一个变换：
    外扩后的 `quad_used` 恰好铺满输出画框，所以这里按同一组对应点重建 M 即可，
    不必回头改 engine 的返回值。`content_cut` 就是这个矩形 —— 界面用它显示
    「安全边在这儿、再往外就是切内容」。
    """
    w, h = size
    dst = np.array([[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]], np.float32)
    M = cv2.getPerspectiveTransform(np.asarray(quad_used, np.float32), dst)
    inner = cv2.perspectiveTransform(
        np.asarray(ordered_quad, np.float32).reshape(-1, 1, 2), M).reshape(-1, 2)
    x0 = int(max(0.0, np.floor(inner[:, 0].min())))
    y0 = int(max(0.0, np.floor(inner[:, 1].min())))
    x1 = int(min(w - 1.0, np.ceil(inner[:, 0].max())))
    y1 = int(min(h - 1.0, np.ceil(inner[:, 1].max())))
    return {"x": x0, "y": y0, "w": max(0, x1 - x0 + 1), "h": max(0, y1 - y0 + 1)}


def rectify(ctx, input: dict) -> dict:
    """`toolbox.docscan.rectify@1.0`：透视校正到 A4，自带 ≥2mm 安全边（实测现成件 0 张自带）。

    `quad` 由 detect 自动给出或页面手动拖出，**两条都过同一个几何自检**（C-4 裁定 3）。
    自检判疑时这一条**不硬拦**：成品照样出（页面得让人看到裁完是什么样），
    但 `needs_review` 与 NEEDS_REVIEW 警告必须带上，C-1 打印门禁据此拦送印。
    """
    import cv2

    from kernel.engine.docscan import geometry

    ref = ctx.image_from(input)
    quad = _quad_input(input)
    ordered = geometry.order_points(quad)                  # TL/TR/BR/BL，与 detect 同口径
    chk = geometry.check_quad(ref.rgb, ordered)
    if chk["quad"] is None:                                # 形状本身就不可用：连裁切框都给不出
        raise edge_not_found(chk.get("reason") or "四角不可用", flags=chk["flags"])

    t0 = time.perf_counter()
    res = geometry.rectify(ref.rgb, ordered)
    rectify_ms = _ms(time.perf_counter() - t0)
    arr = res["image"]
    h, w = int(arr.shape[0]), int(arr.shape[1])

    dst_file = _tmp_path(".jpg")
    try:
        imageio.save_image(arr, dst_file, dpi=geometry.TARGET_DPI)
        handle = ctx.put_artifact(dst_file, filename=f"docscan-page-{w}x{h}.jpg",
                                  mime="image/jpeg", module=MODULE)
    except Exception:
        dst_file.unlink(missing_ok=True)
        raise

    out = {
        "result": handle,
        "width": w, "height": h,
        "margin_px": int(res["margin_px"]),
        "content_cut": _content_rect(cv2, ordered, res["quad_used"], (w, h)),
        "timings": {"rectify_ms": rectify_ms},
        # 契约之外只加不减：安全边够不够、切没切内容，界面都要显示
        "required_margin_px": int(res["required_margin_px"]),
        "margin_ok": bool(res["margin_ok"]),
        "safety_mm": geometry.SAFETY_MM,
        "flags": list(res["flags"]),
        "content_cut_risk": bool(res["content_cut"]),
        "needs_review": bool(chk["flags"]),
        "quad": [[round(float(x), 2), round(float(y), 2)] for x, y in ordered],
        "quad_used": [[round(float(x), 2), round(float(y), 2)] for x, y in res["quad_used"]],
        "paper": "a4", "dpi": geometry.TARGET_DPI,
        "source": _image_block(ref),
    }
    if out["needs_review"]:
        ctx.warn("NEEDS_REVIEW",
                 f"几何自检判疑（{'、'.join(chk['flags'])}）：这一页的裁切框不可信，"
                 "成品可以预览，但送印前必须人工确认（C-1）", flags=out["flags"])
    if out["content_cut_risk"]:
        ctx.warn("NEEDS_REVIEW",
                 "裁切线落在同一张纸内部（线外还是纸/还有正文）：这一刀会切掉题干，"
                 "宁可少裁也不许裁进内容", content_cut=out["content_cut"])
    if not out["margin_ok"]:
        ctx.warn("NEEDS_REVIEW",
                 f"实际安全边 {out['margin_px']}px 不足 2mm（{out['required_margin_px']}px）："
                 "纸角本来就出了画框，外扩被画面边界夹住，这是真实上限不是 bug",
                 margin_px=out["margin_px"])
    out["provider"] = ctx.provider()
    return out


# ── 3. 拉直（D-4：不随包提供时要在能力清单里如实显示）───────────────────────
def dewarp(ctx, input: dict) -> dict:
    """`toolbox.docscan.dewarp@1.0`：UVDoc 弯曲拉直。**必须 gate 在裁边成功之后**。

    只有在默认包真带了 torch 时这条才是 `ready`；不带时它登记成 `not_implemented`
    并把「未随包提供」写进 note（D-4：不许在界面上装看不见，也不许显示成
    「已尝试且无需拉直」）。
    """
    from kernel.engine.docscan import geometry

    ref = ctx.image_from(input)
    quad = input.get("quad")
    ordered = geometry.order_points(_quad_input(input, key="quad")) if quad is not None else None
    t0 = time.perf_counter()
    res = geometry.dewarp(ref.rgb, ordered)
    arr = res["image"]
    h, w = int(arr.shape[0]), int(arr.shape[1])
    dst_file = _tmp_path(".jpg")
    try:
        imageio.save_image(arr, dst_file, dpi=geometry.TARGET_DPI)
        handle = ctx.put_artifact(dst_file, filename=f"docscan-dewarp-{w}x{h}.jpg",
                                  mime="image/jpeg", module=MODULE)
    except Exception:
        dst_file.unlink(missing_ok=True)
        raise
    out = {"result": handle, "applied": bool(res["applied"]), "reason": res["reason"],
           "width": w, "height": h,
           "timings": {"dewarp_ms": _ms(time.perf_counter() - t0)},
           "uvdoc_available": geometry.describe()["dewarp"]["ready"]}
    if not out["uvdoc_available"]:
        ctx.warn("DEPENDENCY_MISSING",
                 f"拉直档未随包提供（torch 依赖或权重 {geometry.UVDOC_WEIGHT} 不在位）："
                 "本条只做了裁切，不是「已尝试且无需拉直」（D-4）")
    return out


# ── 4. 版面归一 + PDF 导出 ─────────────────────────────────────────────────
def _handles(input: dict) -> list:
    raw = input.get("images")
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, list) or not raw:
        raise KernelError("BAD_REQUEST",
                          "input.images 必须是**非空**句柄数组（每页一个 sha256: 句柄）；"
                          "顺序即页序，先按时间戳/页码排好再传", retryable=False,
                          details={"got": type(raw).__name__})
    return list(raw)


def _layout(input: dict) -> dict:
    """`{"paper","margin_mm","fit","filename"}`。默认 a4 / 10mm / contain。

    ⚠️ 冻结契约的示例值 `margin_mm: 12` **超出 §F7 规定的可调区间 0–10mm**
    （`shared/pdf.py:MARGIN_MAX_MM`，那里明写「越界就报错：静默钳值会让人以为边距生效了」）。
    内核按合同如实拒绝而不是替页面悄悄夹到 10，越界的请求该由调用方改。
    """
    raw = input.get("layout")
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise KernelError("BAD_REQUEST", "layout 必须是对象 "
                          "{paper, margin_mm, fit, filename}", retryable=False)
    paper = str(raw.get("paper") or "a4").strip().lower()
    if paper not in PAPERS:
        raise KernelError("BAD_REQUEST",
                          f"paper 只能是 {PAPERS}，收到 {raw.get('paper')!r}", retryable=False)
    fit = str(raw.get("fit") or "contain").strip().lower()
    if fit not in FITS:
        raise KernelError("BAD_REQUEST",
                          f"fit 只能是 {FITS}（contain=按原长宽比只缩不放，"
                          f"stretch=铺满可印区、会改变长宽比），收到 {raw.get('fit')!r}",
                          retryable=False)
    margin_raw = raw.get("margin_mm", None)
    from kernel.shared import pdf
    if margin_raw is None:
        margin = float(pdf.DEFAULT_MARGIN_MM)
    else:
        try:
            margin = float(margin_raw)
        except (TypeError, ValueError):
            raise KernelError("BAD_REQUEST",
                              f"margin_mm 要一个数字，收到 {margin_raw!r}", retryable=False) from None
        if not (pdf.MARGIN_MIN_MM <= margin <= pdf.MARGIN_MAX_MM):
            raise KernelError(
                "BAD_REQUEST",
                f"margin_mm={margin} 超出 §F7 规定的安全边距区间 "
                f"{pdf.MARGIN_MIN_MM}–{pdf.MARGIN_MAX_MM}mm（内核不静默夹值）。"
                "要更大边距请先改 §F7 的区间并同步界面",
                retryable=False,
                details={"allowed": [pdf.MARGIN_MIN_MM, pdf.MARGIN_MAX_MM]})
    return {"paper": paper, "margin_mm": margin, "fit": fit,
            "filename": _safe_filename(raw.get("filename"))}


def _safe_filename(raw) -> str:
    """成品名只当**标签**用（暂存文件名是内容寻址的 sha256，绝不拿它拼路径），
    但回显给界面和写进 PDF /Title 之前仍然先过白名单：去掉目录成分与奇奇怪怪的字符。"""
    text = str(raw).strip() if raw not in (None, "") else ""
    if text:
        text = Path(text).name                       # 任何 `../` 或绝对路径只留最后一段
        text = re.sub(r"[^\w\u4e00-\u9fff.\- ]", "_", text, flags=re.UNICODE)
        text = text.strip(" .")[:100]
    if not text:
        return ""
    if not text.lower().endswith(".pdf"):
        text = f"{text}.pdf"
    return text


def export_pdf(ctx, input: dict) -> dict:
    """`toolbox.docscan.export_pdf@1.0`：多页版面归一 → A4/Letter PDF。

    版面与边距全部走 `shared/pdf.py`（`/Contents` 裸流那个 bug 已修，别再退回去），
    这一层不自己写 PDF 壳、不再做一次缩放 —— 二次缩放就是 §F12 禁止的糊字。

    **D-1 口径**：界面主数字必须是 `conservative_dpi`（几何口径），`printable_dpi`
    只是对齐旧文档的第二个数；两个都给，且按「最不清醒的那一页」报，批次里有一页糊
    就不能说整批清楚。
    """
    from kernel.shared import pdf

    items = [ctx.image(h) for h in _handles(input)]
    layout = _layout(input)
    paper, margin_mm, fit = layout["paper"], layout["margin_mm"], layout["fit"]
    filename = layout["filename"] or pdf.out_name("试卷", index=1)

    pages = []
    if fit == "stretch":
        import cv2
        box_w = pdf.page_px(paper, imageio.TARGET_DPI)[0] - 2 * pdf.margin_px(margin_mm,
                                                                             imageio.TARGET_DPI)
        box_h = pdf.page_px(paper, imageio.TARGET_DPI)[1] - 2 * pdf.margin_px(margin_mm,
                                                                             imageio.TARGET_DPI)
        for it in items:
            arr = it.rgb
            # 先自己铺满可印区，再交给 compose_page：它「只缩不放」，尺寸正好等于可印框
            # 时 fit_within 原样接受，于是拉伸发生在这里（一次、可控），而不是打印机上。
            pages.append(cv2.resize(arr, (box_w, box_h),
                                    interpolation=(cv2.INTER_AREA
                                                   if arr.shape[1] * arr.shape[0]
                                                   > box_w * box_h else cv2.INTER_CUBIC)))
    else:
        pages = [it.rgb for it in items]

    out_file = _tmp_path(".pdf")
    try:
        made = pdf.export(pages, out_file, page=paper, dpi=imageio.TARGET_DPI,
                          margin_mm=margin_mm, orientation="keep", title=filename)
        handle = ctx.put_artifact(out_file, filename=filename, mime="application/pdf",
                                  module=MODULE)
    except Exception:
        out_file.unlink(missing_ok=True)
        raise

    # dpi 按**源内容**算：stretch 只是把像素插值铺满，分辨率不会因为拉伸而变高。
    per_page = []
    for i, it in enumerate(items):
        r = it.result
        est = imageio.printable_dpi(r.long_side, min(r.width, r.height), page=paper)
        per_page.append({"page": i + 1, "size": [r.width, r.height],
                         "printable_dpi": est.printable_dpi,
                         "conservative_dpi": est.conservative_dpi,
                         "level": est.level, "message": est.message})
    worst = min(per_page, key=lambda p: p["conservative_dpi"])

    out = {
        "result": handle,
        "filename": filename,
        "pages": int(made["sheets"]),
        "bytes": int(handle["bytes"]),
        "conservative_dpi": worst["conservative_dpi"],
        "printable_dpi": worst["printable_dpi"],
        "layout": {"paper": paper, "margin_mm": margin_mm, "fit": fit,
                   "dpi": imageio.TARGET_DPI},
        "limited_by_page": worst["page"],
        "pages_detail": per_page,
        "placements": made["placements"],
    }
    if made["cropped"]:
        ctx.warn("NEEDS_REVIEW",
                 f"有 {len(made['cropped'])} 页的内容超出了安全边距矩形："
                 "送印前确认一下有没有切到题干/页码/装订线（验收 §8 裁切安全）",
                 cropped=len(made["cropped"]))
    if worst["level"] != "good":
        ctx.warn("NEEDS_REVIEW",
                 f"第 {worst['page']} 页清晰度只有 {worst['conservative_dpi']}dpi"
                 f"（几何口径）：{worst['message']}；"
                 "D-1：界面主数字用 conservative_dpi，别拿 printable_dpi 充数",
                 page=worst["page"])
    return out


# ── 注册 ───────────────────────────────────────────────────────────────────
def _torch_present() -> bool:
    """D-4：默认包不带 torch，所以拉直档默认不可用 —— 但**要在能力清单里显示出来**。

    探测放在这里而不是 import 期去 try/except 拉 engine：UVDoc 那条路的可用性
    是进程级状态（torch 装没装不会中途变），而 `/api/status` 的能力表要能如实回答。
    """
    import importlib.util
    try:
        return importlib.util.find_spec("torch") is not None
    except (ImportError, ValueError):
        return False


def register(reg: Registry) -> None:
    from kernel.engine.docscan import geometry

    # 权重清单登记给底座（§4.3「缺哪个、放哪儿」）；engine 自己的注释就说了
    # 「副作用留给主线在装配 capability 时显式调用」，接线这一刻正是那个时刻。
    geometry.register_expected_weights()

    reg.add(name="toolbox.docscan.detect", version="1.0", module=MODULE,
            title="找边 + 四角检出（含几何自检）", handler=detect, weights=(),
            input={"image": "sha256:<64hex>（POST /api/images 的句柄）",
                   "model": "classical(唯一一档，无模型几何档，实测中位 0.07s)"},
            note="已接线 kernel/engine/docscan/geometry.find_edges：阈值 0.6 + 与置信度无关的"
                 "几何自检（C-4）；判不出四角回 EDGE_NOT_FOUND、自检判疑回 GEOMETRY_CHECK，"
                 "都是数据不是异常。找边**不加载任何权重**（DocAligner 档 2026-10-17 出局）")
    reg.add(name="toolbox.docscan.rectify", version="1.0", module=MODULE,
            title="透视校正到 A4（自带 2mm 安全边）", handler=rectify, weights=(),
            input={"image": "句柄", "quad": "[[x,y]×4] 顺序 左上/右上/右下/左下，像素坐标"},
            note="已接线 geometry.rectify：自动角与手动角共用同一个几何自检（C-4 裁定 3），"
                 "判疑照出成品但带 NEEDS_REVIEW，由 C-1 拦送印")
    reg.add(name="toolbox.docscan.export_pdf", version="1.0", module=MODULE,
            title="版面归一 + A4/Letter PDF 导出", handler=export_pdf, weights=(),
            input={"images": "[句柄, …]（顺序即页序）",
                   "layout": "{paper: a4|letter, margin_mm: 0–10, "
                             "fit: contain|stretch, filename: 可选}"},
            note="已接线 shared/pdf.export（/Contents 裸流 bug 已修）；D-1：主数字报 "
                 "conservative_dpi，printable_dpi 一并回显，按最差那页算")

    dewarp_available = _torch_present()
    reg.add(name="toolbox.docscan.dewarp", version="1.0", module=MODULE,
            title="弯曲拉直（UVDoc）", handler=(dewarp if dewarp_available else None),
            weights=(), state=("ready" if dewarp_available else "not_implemented"),
            input={"image": "句柄", "quad": "[[x,y]×4]（可选：不给四角就不拉）"},
            note=("已接线 geometry.dewarp，仍必须 gate 在裁边成功之后"
                  "（实测边失败时连背景一起拉歪）" if dewarp_available else
                  "未随包提供：默认包不带 torch（D-4 的体积裁定），所以拉直不可用，"
                  "只有裁切。要开这一档：构建机装 torch 后用 ANTTOOLBOX_PACK_TORCH=1 重打，"
                  "不改代码。界面必须显示成「未随包提供」，不许显示成「已尝试且无需拉直」"))

    for name, title, note in (
        ("toolbox.docscan.classify_enhance", "彩色/黑白判定 + 分路增强",
         "这一环不需要模型（§6.8）；置信度低默认按彩色处理（C-3），淡色底纹禁当灰底抹"),
        ("toolbox.docscan.erase_handwriting", "手写擦除（半自动档）",
         "笔刷掩码 + SAM2 吸附 + LaMa 修补；v1 不做自动检测（C-2），"
         "质检不合格必须停下来等人工，不许整批静默通过"),
        ("toolbox.docscan.scan", "整页流水线（找边→校正→增强→导出）",
         "编排层，M0 之后再定：要么前端串、要么后端串，只允许一种形状"),
    ):
        reg.add(name=name, version="1", module=MODULE, title=title,
                state="not_implemented", handler=None, weights=(),
                note=f"未接线：{WIRING}。{note}",
                input={"image": "sha256:<64hex>（POST /api/images 的句柄）"})


def _domain_check() -> None:
    """导入期自证：§4.4 点名的码必须带域。少一个就直接在启动时炸出来，
    比等某个页面撞上「不知道是算法判不出来还是程序坏了」再回来查便宜得多。"""
    missing = [c for c in ("EDGE_NOT_FOUND", "NEEDS_REVIEW", "WEIGHT_MISSING",
                           "PROVIDER_FALLBACK", "PRINT_BLOCKED") if c not in ERROR_DOMAIN]
    if missing:
        raise RuntimeError(f"错误码表缺 §4.4 点名的码：{missing}")


_domain_check()


def _tmp_path(suffix: str) -> Path:
    """能力产物的中间文件只落系统临时目录，写完立刻由 `Context.put_artifact`
    转成内容寻址对象并删除 —— 成品里可能有真人试卷，不落仓库、不落 exe 旁（§7）。"""
    fd, name = tempfile.mkstemp(prefix="anttoolbox-docscan-", suffix=suffix)
    import os
    os.close(fd)
    return Path(name)
