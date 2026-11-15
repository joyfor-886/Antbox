"""试卷扫描能力：几何段三条 + 增强 + 手写擦除已接线，整页编排仍是桩。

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
    """`toolbox.docscan.detect@1.0`：找边 + 与置信度无关的几何自检。

    判不出来**不是错误**：返回 `quad:null` + `needs_review:true` + `reason`，
    让页面把「重拍 / 拖四角」这条产品动作做出来（§4.4 algorithm 域）。

    `model` 三档：`auto`（默认）先跑 DocQuadNet-256 四角模型，四角过自检且没有结构硬伤
    就采用，否则落回经典档；`classical` 只跑无模型几何档；`docquadnet256` 显式指定模型档，
    不可用/被否决时同样落回经典档（`quad_model` 会写明原因）。响应里的 `model`/`weight`
    如实写**实际给四角的那一档**，`quad_source` 说明来源（字段只加不减）。
    """
    from kernel.engine.docscan import geometry

    ref = ctx.image_from(input)
    model = str(input.get("model") or "auto").strip().lower()
    if model not in geometry.EDGE_MODELS:
        raise KernelError("BAD_REQUEST",
                          f"model 只有 {geometry.EDGE_MODELS} 三档：auto 优先四角模型、"
                          "classical 只跑经典档、docquadnet256 只跑模型；heatmap / point 是 "
                          "DocAligner 的两档，权重已因许可出局、不再提供",
                          retryable=False, details={"allowed": list(geometry.EDGE_MODELS),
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
        "model": res.get("model"),
        "weight": res["weight"],
        "quad_source": res.get("quad_source"),
        "quad_model": res.get("quad_model"),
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
def rectify(ctx, input: dict) -> dict:
    """`toolbox.docscan.rectify@1.0`：透视校正，自带 ≥2mm 安全边（实测现成件 0 张自带）。

    `paper="auto"`（默认）保持纸的真实比例，**不再强制拉伸成 A4**；`paper="a4"` 才出
    2480×3508。`dpi` 按成品长边如实估算（auto 档可能是 137dpi，不再一律写 300）。

    `quad` 由 detect 自动给出或页面手动拖出，**两条都过同一个几何自检**（C-4 裁定 3）。
    自检判疑时这一条**不硬拦**：成品照样出（页面得让人看到裁完是什么样），
    但 `needs_review` 与 NEEDS_REVIEW 警告必须带上；打印/导出前由界面提示人工确认。

    直线修正（正文倾斜）在校正之后做：文本行 ≥3 行、|角| 在 0.3°~5°、行间 MAD ≤0.7° 才转，
    否则 `skew_applied=false` 并把原因写进 `skew_reason`（量不出就不动，绝不猜）。
    """
    from kernel.engine.docscan import geometry

    ref = ctx.image_from(input)
    paper = str(input.get("paper") or "auto").strip().lower()
    if paper not in geometry.PAPERS:
        raise KernelError("BAD_REQUEST",
                          f"`paper` 只能是 {geometry.PAPERS}，收到 {input.get('paper')!r}",
                          retryable=False,
                          details={"allowed": list(geometry.PAPERS)})
    quad = _quad_input(input)
    ordered = geometry.order_points(quad)                  # TL/TR/BR/BL，与 detect 同口径
    chk = geometry.check_quad(ref.rgb, ordered)
    if chk["quad"] is None:                                # 形状本身就不可用：连裁切框都给不出
        raise edge_not_found(chk.get("reason") or "四角不可用", flags=chk["flags"])

    t0 = time.perf_counter()
    res = geometry.rectify(ref.rgb, ordered, paper=paper)
    rectify_ms = _ms(time.perf_counter() - t0)
    arr = res["image"]
    h, w = int(arr.shape[0]), int(arr.shape[1])

    dst_file = _tmp_path(".jpg")
    try:
        imageio.save_image(arr, dst_file, dpi=int(res["dpi"]))
        handle = ctx.put_artifact(dst_file, filename=f"docscan-page-{w}x{h}.jpg",
                                  mime="image/jpeg", module=MODULE)
    except Exception:
        dst_file.unlink(missing_ok=True)
        raise

    content_cut = res["content_rect"]
    out = {
        "result": handle,
        "width": w, "height": h,
        "margin_px": int(res["margin_px"]),
        "content_cut": content_cut,
        "timings": {"rectify_ms": rectify_ms},
        # 契约之外只加不减：安全边够不够、切没切内容，界面都要显示
        "required_margin_px": int(res["required_margin_px"]),
        "margin_ok": bool(res["margin_ok"]),
        "safety_mm": geometry.SAFETY_MM,
        # 正文倾斜修正：量不出/太小/太大都如实写原因，applied=false 时成品就是没转的
        "skew_deg": res.get("skew_deg"),
        "skew_applied": bool(res.get("skew_applied")),
        "skew_mad_deg": res.get("skew_mad_deg"),
        "skew_reason": res.get("skew_reason"),
        "flags": list(res["flags"]),
        "content_cut_risk": bool(res["content_cut"]),
        "needs_review": bool(chk["flags"]),
        "quad": [[round(float(x), 2), round(float(y), 2)] for x, y in ordered],
        "quad_used": [[round(float(x), 2), round(float(y), 2)] for x, y in res["quad_used"]],
        "paper": paper, "dpi": int(res["dpi"]),
        "dpi_note": "按 A4 长边估算，不是相机 EXIF 的 300",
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
    """`toolbox.docscan.dewarp@1.0`：弯曲拉直，两档实现。

    * `method="text"`：无模型文本行拉直，随包可用；
    * `method="uvdoc"`：UVDoc ONNX 权重在位时的模型档，缺权重只做裁切。

    **必须 gate 在裁边成功之后**：`quad` 缺省且 `cropped=false` 表示整帧原图，UVDoc
    会把背景一起拉歪（REPORT §5）。网页 v17 传的是已裁切页，用 `cropped=true` 放行。
    """
    from kernel.engine.docscan import geometry

    ref = ctx.image_from(input)
    method = str(input.get("method") or "auto").strip().lower()
    if method not in geometry.DEWARP_METHODS:
        raise KernelError("BAD_REQUEST",
                          f"`method` 只能是 {geometry.DEWARP_METHODS}，收到 "
                          f"{input.get('method')!r}", retryable=False,
                          details={"allowed": list(geometry.DEWARP_METHODS)})
    paper = str(input.get("paper") or "auto").strip().lower()
    if paper not in geometry.PAPERS:
        raise KernelError("BAD_REQUEST",
                          f"`paper` 只能是 {geometry.PAPERS}，收到 {input.get('paper')!r}",
                          retryable=False, details={"allowed": list(geometry.PAPERS)})
    cropped = bool(input.get("cropped"))
    quad = input.get("quad")
    ordered = geometry.order_points(_quad_input(input, key="quad")) if quad is not None else None
    t0 = time.perf_counter()
    res = geometry.dewarp(ref.rgb, ordered, method=method, cropped=cropped, paper=paper)
    arr = res["image"]
    h, w = int(arr.shape[0]), int(arr.shape[1])
    dst_file = _tmp_path(".jpg")
    try:
        imageio.save_image(arr, dst_file, dpi=int(res["dpi"]))
        handle = ctx.put_artifact(dst_file, filename=f"docscan-dewarp-{w}x{h}.jpg",
                                  mime="image/jpeg", module=MODULE)
    except Exception:
        dst_file.unlink(missing_ok=True)
        raise
    out = {"result": handle, "applied": bool(res["applied"]), "reason": res["reason"],
           "width": w, "height": h, "method": res.get("method"),
           "paper": paper, "dpi": int(res["dpi"]),
           "skew_deg": res.get("skew_deg"),
           "skew_applied": bool(res.get("skew_applied")),
           "skew_reason": res.get("skew_reason"),
           "metrics": res.get("metrics") or {},
           "timings": {"dewarp_ms": _ms(time.perf_counter() - t0)},
           "text_available": True, "cropped": cropped,
           "uvdoc_available": bool(geometry.describe()["dewarp"]["ready"])}
    if method == "uvdoc" and not out["uvdoc_available"]:
        ctx.warn("DEPENDENCY_MISSING",
                 f"模型档未随包提供（权重 {geometry.UVDOC_WEIGHT} 不在位或 onnxruntime 缺席）："
                 "本条只做了裁切；文本行档（method=text）不受影响（D-4）")
    return out


# ── 3a. 曲边自动识别（只读）────────────────────────────────────────────────
def detect_curves(ctx, input: dict) -> dict:
    """`toolbox.docscan.detect_curves@1.0`：在**原始照片**上自动贴合四条纸边。

    只读：不落产物，只回四条三次贝塞尔的 8 个控制手柄初值 + 每条边能不能信的判据。
    `usable=false` 的边会回退成直边种子（C1/C2 落在弦的 1/3、2/3），界面据此
    提示用户手动拖 —— 找不准就说找不准，不拿「看起来平滑」硬套一条假边界。
    这也是 D 档「自动识别 + 人工微调」的自动那一步：先预置，再让人拖。

    初值来源：页面给了 `quad` 就用它；没给就用 `classical.detect_quad` 在原图上
    检一次（量的是同一坐标系），仍然没有才退到整幅内缩 2%。
    """
    from kernel.engine.docscan import classical, edgesnap, edgefit, geometry, quadmodel

    ref = ctx.image_from(input)
    if input.get("quad") is not None:
        quad = geometry.order_points(_quad_input(input))
        quad_source = "input"
        model = {"available": False, "reason": "NOT_NEEDED", "detail": None, "model": None}
    else:
        model = quadmodel.detect(ref.rgb) if input.get("use_model", True) is not False \
            else {"available": False, "reason": "DISABLED", "detail": None, "model": None}
        if model.get("applied"):
            quad = geometry.order_points(model["quad"])
            quad_source = "model"
        else:
            det = classical.detect_quad(ref.rgb)
            quad = geometry.order_points(det["quad"]) if det["quad"] is not None else None
            quad_source = "detected" if quad is not None else "default"
    res = edgefit.detect(ref.rgb, quad)

    # P2-A：edgefit 给的是「角点连线上的边」，卷边/角点贴画幅时会整体偏在纸边外侧。
    # 再以**它给的曲线**为基线做一次法线方向吸附；失败的边原样保留。
    snap = edgesnap.snap_curves(ref.rgb, res["curves"], quad=res["quad"])

    edges = {}
    effective = 0
    for key in edgefit.EDGES:
        row = dict(res["edges"][key])
        row["snapped"] = bool(snap["edges"][key]["applied"])
        row["snap_reason"] = snap["edges"][key]["reason"]
        row["snap_shift_px"] = snap["edges"][key]["shift_px"]
        if row["usable"] or row["snapped"]:
            effective += 1
        edges[key] = row
    usable = effective == 4
    return {
        "curves": snap["curves"] if snap["applied"] else res["curves"],
        "edges": edges,
        "usable": usable,
        "detected_edges": effective,
        "snapped_edges": int(snap["snapped_edges"]),
        "confidence": float(res["confidence"]),
        "reason": None if usable else res["reason"],
        "reasons": list(res["reasons"]),
        "quad": snap["corners"] if snap["applied"] else res["quad"],
        "quad_source": quad_source,
        "quad_changed": bool(snap["applied"] and snap["quad_changed"]),
        "quad_model": {"available": bool(model.get("available")),
                       "reason": model.get("reason"),
                       "detail": model.get("detail"),
                       "model": model.get("model")},
        "snap": {"applied": bool(snap["applied"]),
                 "snapped_edges": int(snap["snapped_edges"]),
                 "edges": snap["edges"]},
        "metrics": {**res["metrics"], "snap": snap["metrics"]},
        "timings": {"detect_ms": float(res["elapsed_ms"]),
                    "snap_ms": float(snap["elapsed_ms"])},
        "source": _image_block(ref),
        "note": "curves 坐标 = 本图（原始照片）像素，每条 4 点 = 起点/C1/C2/终点；"
                "先沿边找纸边再做一次吸附（snap），仍不可信的边是直边种子，请让用户手动拖",
    }


# ── 3b. 手动曲边拉直 ────────────────────────────────────────────────────────
CURVE_EDGES = ("top", "right", "bottom", "left")


def _curves_input(input: dict, width: int, height: int) -> dict:
    """校验四条边界。**只认形状与有限值/在画内**；曲不曲、弯多少是用户的事。"""
    raw = input.get("curves")
    if not isinstance(raw, dict):
        raise KernelError(
            "BAD_REQUEST",
            "input 里必须带 `curves`：{top, right, bottom, left}，每条 2~64 个 [x,y]。"
            "顺序 top 左上→右上、right 右上→右下、bottom 右下→左下、left 左下→左上",
            retryable=False, details={"required": ["curves"]})
    out = {}
    for key in CURVE_EDGES:
        pts = raw.get(key)
        try:
            arr = np.asarray(pts, dtype=np.float64)
        except (TypeError, ValueError):
            raise KernelError("BAD_REQUEST", f"`curves.{key}` 不是数字点列",
                              retryable=False) from None
        if arr.ndim != 2 or arr.shape[1] != 2 or not (2 <= arr.shape[0] <= 64):
            raise KernelError("BAD_REQUEST",
                              f"`curves.{key}` 要 2~64 个 [x,y]，收到 shape={arr.shape}",
                              retryable=False)
        if not np.isfinite(arr).all():
            raise KernelError("BAD_REQUEST", f"`curves.{key}` 含 NaN/Inf", retryable=False)
        if (arr[:, 0].min() < -1 or arr[:, 0].max() > width + 1
                or arr[:, 1].min() < -1 or arr[:, 1].max() > height + 1):
            raise KernelError("BAD_REQUEST",
                              f"`curves.{key}` 有点落在画面外（画幅 {width}x{height}）",
                              retryable=False,
                              details={"width": width, "height": height})
        out[key] = arr.astype(np.float32)
    return out


def dewarp_curves(ctx, input: dict) -> dict:
    """`toolbox.docscan.dewarp_curves@1.0`：人工曲边 → Coons 映射 → 摊平成品。

    与 `rectify` 的差别：边界是用户贴出来的，**不做安全边外扩**（再外扩会带进
    画面外的东西），输出直接铺满成品。`paper`：`auto`（默认）按四边摊平后的
    真实长度出图、保持纸的比例；`a4` 是旧行为（2480×3508）。
    """
    from kernel.engine.docscan import curves, geometry

    ref = ctx.image_from(input)
    paper = str(input.get("paper") or "auto").strip().lower()
    if paper not in curves.PAPERS:
        raise KernelError("BAD_REQUEST",
                          f"`paper` 只能是 {curves.PAPERS}（auto=保持纸的真实比例，"
                          f"a4=旧行为），收到 {input.get('paper')!r}", retryable=False,
                          details={"allowed": list(curves.PAPERS)})
    payload = _curves_input(input, ref.result.width, ref.result.height)
    t0 = time.perf_counter()
    res = curves.warp(ref.rgb, payload, paper)
    arr = res["image"]
    h, w = int(arr.shape[0]), int(arr.shape[1])
    dpi = geometry.estimate_dpi(w, h, paper)
    dst_file = _tmp_path(".jpg")
    try:
        imageio.save_image(arr, dst_file, dpi=dpi)
        handle = ctx.put_artifact(dst_file, filename=f"docscan-curves-{w}x{h}.jpg",
                                  mime="image/jpeg", module=MODULE)
    except Exception:
        dst_file.unlink(missing_ok=True)
        raise
    return {"result": handle, "width": w, "height": h, "paper": paper, "dpi": dpi,
            "applied": bool(res["applied"]), "reason": res["reason"],
            "margin_px": 0, "safety_mm": 0,
            "metrics": res.get("metrics") or {},
            "timings": {"curves_ms": _ms(time.perf_counter() - t0)},
            "reversible": "重新拖四角或曲边手柄即可覆盖（本产物不做安全边外扩）"}


def snap_curves(ctx, input: dict) -> dict:
    """`toolbox.docscan.snap_curves@1.0`：把「差一点」的曲边吸到真纸边上（只读）。

    交互配套：用户粗拖四角 / 边中段松手后调这个，只修控制点、不动角点（贴画幅的
    角点会自动放开并回报重算后的 `corners`）。认不出的边如实 `applied=false` 且
    原样回显输入曲线 —— 不拿假边界硬套。
    """
    from kernel.engine.docscan import edgesnap

    ref = ctx.image_from(input)
    payload = _curves_input(input, ref.result.width, ref.result.height)
    quad = None
    if input.get("quad") is not None:
        from kernel.engine.docscan import geometry
        quad = geometry.order_points(_quad_input(input))
    t0 = time.perf_counter()
    res = edgesnap.snap_curves(ref.rgb, payload, quad=quad)
    return {
        "curves": res["curves"],
        "edges": res["edges"],
        "corners": res["corners"],
        "quad": res["quad"],
        "quad_changed": res["quad_changed"],
        "applied": res["applied"],
        "snapped_edges": res["snapped_edges"],
        "band_frac": res["band_frac"],
        "metrics": res["metrics"],
        "source": _image_block(ref),
        "timings": {"snap_ms": _ms(time.perf_counter() - t0), "engine_ms": res["elapsed_ms"]},
        "note": "只读：不产出图。角点是用户确认的锚点（贴画幅的会自动放开并重算）；"
                "applied=false 的边原样回显，请用户手动微调或重拍",
    }


# ── 4. 彩色/黑白判定 + 分路增强 ─────────────────────────────────────────────
def classify_enhance(ctx, input: dict) -> dict:
    """`toolbox.docscan.classify_enhance@1.0`：去阴影 → 分路增强，输出扫描件观感。

    `mode`：`auto`（默认，只分彩色/灰度）/ `color` / `gray` / `bw`。
    **黑白档只能显式选择**：自动档绝不输出二值图（C-3：淡色底纹与铅笔字是真实内容）。
    """
    from kernel.engine.docscan import color, geometry

    ref = ctx.image_from(input)
    mode = str(input.get("mode") or "auto").strip().lower()
    if mode not in color.MODES:
        raise KernelError("BAD_REQUEST",
                          f"`mode` 只能是 {color.MODES}（auto=只分彩色/灰度，"
                          f"white=白平衡，shadow=强去阴影，contrast=高对比，"
                          f"bw=显式黑白），收到 {input.get('mode')!r}", retryable=False,
                          details={"allowed": list(color.MODES)})

    t0 = time.perf_counter()
    raw_params = input.get("params")
    if raw_params is not None and not isinstance(raw_params, dict):
        raise KernelError("BAD_REQUEST", "`params` 必须是对象（0–100 滑杆值）",
                          retryable=False)
    try:
        params = color.normalize_params(mode if mode != "auto" else "color", raw_params)
    except (TypeError, ValueError) as exc:
        raise KernelError("BAD_REQUEST", f"`params` 不合法：{exc}", retryable=False,
                          details={"allowed": list(color.PARAM_KEYS)}) from exc
    res = color.enhance(ref.rgb, mode, params)
    arr = res["image"]
    h, w = int(arr.shape[0]), int(arr.shape[1])

    dpi = geometry.estimate_dpi(w, h, "auto")
    dst_file = _tmp_path(".jpg")
    try:
        imageio.save_image(arr, dst_file, dpi=dpi)
        handle = ctx.put_artifact(dst_file, filename=f"docscan-scan-{w}x{h}.jpg",
                                  mime="image/jpeg", module=MODULE)
    except Exception:
        dst_file.unlink(missing_ok=True)
        raise

    return {
        "result": handle, "width": w, "height": h,
        "mode": res["mode"], "source_mode": res["source_mode"],
        "color_ratio": res["color_ratio"], "confidence": res["confidence"],
        "applied": bool(res["applied"]), "reason": res["reason"],
        "metrics": res["metrics"], "params": res["params"], "dpi": dpi,
        "timings": {"enhance_ms": _ms(res["ms"])},
        # 契约之外只加不减：页面要能解释「为什么这一页变灰了」
        "note": ("自动档只在彩色/灰度之间分路；要纯黑白请显式选 bw"
                 if mode == "auto" else "按用户选择分路"),
    }


# ── 5. 手写擦除（半自动档）────────────────────────────────────────────────
DEFAULT_BRUSH_RADIUS_PX = 12
MAX_BRUSH_STROKES = 256


def _rasterize_strokes(raw, shape, field: str = "brush") -> tuple:
    """把一组笔画光栅成 uint8 掩码；坐标与 `image` 同口径（EXIF 归正像素）。

    这里是**用户意图**，不做任何自动识别（C-2）：页面画到哪儿就擦到哪儿。
    `field` 只用于报错信息（brush / restore）。
    """
    import cv2

    if raw is None:
        raw = []
    if not isinstance(raw, list):
        raise KernelError("BAD_REQUEST",
                          f"`{field}` 必须是笔画数组：[{{points: [[x,y], …], radius: 像素}}, …]",
                          retryable=False, details={"got": type(raw).__name__})
    if len(raw) > MAX_BRUSH_STROKES:
        raise KernelError("BAD_REQUEST",
                          f"一次最多 {MAX_BRUSH_STROKES} 笔，{field} 收到 {len(raw)}",
                          retryable=False)
    h, w = int(shape[0]), int(shape[1])
    mask = np.zeros((h, w), np.uint8)
    for idx, stroke in enumerate(raw):
        if not isinstance(stroke, dict):
            raise KernelError("BAD_REQUEST",
                              f"{field}[{idx}] 必须是对象 {{points: [[x,y], …], radius: 像素}}",
                              retryable=False)
        pts_raw = stroke.get("points")
        if not isinstance(pts_raw, list) or not pts_raw:
            raise KernelError("BAD_REQUEST",
                              f"{field}[{idx}].points 必须是非空 [[x,y], …]", retryable=False)
        try:
            pts = np.asarray(pts_raw, np.float64)
        except (TypeError, ValueError):
            pts = np.empty((0, 0))
        if pts.ndim != 2 or pts.shape[1] != 2 or not np.isfinite(pts).all():
            raise KernelError("BAD_REQUEST",
                              f"{field}[{idx}].points 必须是 [[x,y], …]（有限数值）",
                              retryable=False)
        radius = stroke.get("radius", DEFAULT_BRUSH_RADIUS_PX)
        try:
            r = float(radius)
        except (TypeError, ValueError):
            raise KernelError("BAD_REQUEST",
                              f"{field}[{idx}].radius 要一个正数像素值，收到 {radius!r}",
                              retryable=False) from None
        if not np.isfinite(r) or r <= 0:
            raise KernelError("BAD_REQUEST",
                              f"{field}[{idx}].radius 要一个正数像素值，收到 {radius!r}",
                              retryable=False)
        r = max(1, int(round(r)))
        # 越界点夹回画幅：页面缩放/取整偶尔会多出半像素，不值得整笔拒收。
        pts = np.clip(np.round(pts), [0.0, 0.0], [w - 1.0, h - 1.0]).astype(np.int32)
        if len(pts) == 1:
            cv2.circle(mask, (int(pts[0][0]), int(pts[0][1])), r, 255, -1)
            continue
        cv2.polylines(mask, [pts.reshape(-1, 1, 2)], False, 255, thickness=max(2 * r, 1))
        for x, y in pts:                       # 圆头，折线端不留方角
            cv2.circle(mask, (int(x), int(y)), r, 255, -1)
    return mask, len(raw)


def _brush_mask(input: dict, shape) -> tuple:
    """擦除笔刷掩码（兼容旧签名，只处理 brush）。"""
    return _rasterize_strokes(input.get("brush"), shape, "brush")


def erase_handwriting(ctx, input: dict) -> dict:
    """`toolbox.docscan.erase_handwriting@1.0`：笔刷 → 7px 外扩 → NS 填补。

    `avoid_printed_lines` **默认关**是量出来的（probe `results/protect_v1`）：开启后
    印刷线断口 9 处/187px → 0，但手写残留 4.0% → 16.9%，越过「残留 ≤10%」验收线。
    所以内核不替用户默认开，页面要以显式开关暴露（店员主动保线时才打开）。

    `restore`（恢复笔刷，可空）：与 `brush` 同格式的笔画，**从擦除掩码里扣掉**。
    为让「恢复」精确且不叠加伪影，页面应始终把**擦除前的原图**作为 `image` 传进来，
    并把累计的「擦」与「恢复」两批笔画一起送：本次结果 = 从原图擦掉
    `dilate(brush & ~restore)`，与之前擦了几次无关（幂等、可反复撤销/恢复）。
    """
    from kernel.engine.docscan import erase as engine_erase

    ref = ctx.image_from(input)
    avoid = bool(input.get("avoid_printed_lines"))
    h, w = ref.rgb.shape[:2]
    brush_mask, n_strokes = _rasterize_strokes(input.get("brush"), (h, w), "brush")
    restore_raw = input.get("restore")
    restore_mask, n_restore = _rasterize_strokes(restore_raw, (h, w), "restore")
    # 先扣掉恢复区再膨胀：恢复区原样保留、不参与外扩，语义是「这一块我不擦了」。
    mask = brush_mask.copy()
    if n_restore:
        mask[restore_mask > 0] = 0

    t0 = time.perf_counter()
    res = engine_erase.erase(ref.rgb, mask, protect_enabled=avoid)
    arr = res["rgb"]
    h, w = int(arr.shape[0]), int(arr.shape[1])
    # D-1：物理 DPI 一律走几何口径（长边铺满 A4 长边 11.69in）。这里曾用
    # `printable_dpi`（文档旧口径 long_side/8.27in），同一张 2480×3508 成品会被
    # 盖成 424dpi 而不是 300dpi，按实际大小送印时页宽从 8.27in 缩到 5.85in。
    # 其它能力都用 conservative_dpi / geometry.estimate_dpi，擦除不能另立一套。
    dpi = int(getattr(ref.result.estimate, "conservative_dpi", 0) or 300)

    # 擦除是可反复叠加的动作，用 PNG 无损，别每刷一笔再压一次 JPEG。
    dst_file = _tmp_path(".png")
    try:
        imageio.save_image(arr, dst_file, dpi=dpi)
        handle = ctx.put_artifact(dst_file, filename=f"docscan-erase-{w}x{h}.png",
                                  mime="image/png", module=MODULE)
    except Exception:
        dst_file.unlink(missing_ok=True)
        raise

    applied = n_strokes > 0 and int((mask > 0).sum()) > 0
    prot, fill = res["protection"], res["fill"]
    return {
        "result": handle, "width": w, "height": h,
        "applied": bool(applied),
        "reason": None if applied else ("ALL_RESTORED" if n_strokes and n_restore else "BRUSH_EMPTY"),
        "strokes": n_strokes,
        "restore_strokes": n_restore,
        "brush_px": int((mask > 0).sum()),
        "dilate_px": engine_erase.BRUSH_DILATE_PX,
        # 只回给界面能看懂的标量/列表，掩码数组不外传（响应必须是可序列化 JSON）。
        "protection": {"enabled": avoid,
                       "n_rules": int(prot["n_rules"]),
                       "protected_px": int(prot["protected_px"]),
                       "removed_px": int(prot["removed_px"]),
                       "components": prot["components"]},
        "fill": {"method": fill["method"], "radius": int(fill["radius"]),
                 "n_regions": int(fill["n_regions"]), "ms": float(fill["ms"])},
        "dpi": dpi,
        "source": _image_block(ref),
        "timings": {"erase_ms": _ms(time.perf_counter() - t0)},
        "note": "笔刷先外扩 %dpx 再填补（墨晕在框外，紧掩码实测无效）；"
                "avoid_printed_lines=false 时不碰印刷规则线，开启后实测残留升到约 17%%；"
                "restore 会在膨胀前从掩码扣掉（恢复笔刷）"
                % engine_erase.BRUSH_DILATE_PX,
    }


# ── 6. 版面归一 + PDF 导出 ─────────────────────────────────────────────────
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


def export_sheets(ctx, input: dict) -> dict:
    """`toolbox.docscan.export_sheets@1.0`：已拼好的整版图 → 自定义纸张多页 PDF。

    拼版在浏览器侧完成（按 `page_mm` @300dpi 出整版图）；这里**只写 PDF 壳**，
    不再缩放/加边距。整版图比例与纸张不一致时直接拒收，绝不静默拉伸。
    """
    from kernel.shared import pdf

    items = [ctx.image(h) for h in _handles(input)]
    layout = input.get("layout")
    if not isinstance(layout, dict):
        raise KernelError("BAD_REQUEST", "layout 必须是对象 {page_mm:[宽mm,高mm], filename?}",
                          retryable=False)
    page_mm = layout.get("page_mm")
    if not (isinstance(page_mm, (list, tuple)) and len(page_mm) == 2):
        raise KernelError("BAD_REQUEST", "layout.page_mm 必须是 [宽mm, 高mm]", retryable=False,
                          details={"got": str(page_mm)[:120]})
    try:
        w_mm, h_mm = float(page_mm[0]), float(page_mm[1])
    except (TypeError, ValueError):
        raise KernelError("BAD_REQUEST", "page_mm 必须是两个数字", retryable=False) from None
    if not (10.0 <= w_mm <= 2000.0 and 10.0 <= h_mm <= 2000.0):
        raise KernelError("BAD_REQUEST", f"page_mm 要在 10–2000mm，收到 {w_mm}×{h_mm}",
                          retryable=False)

    target_ratio = w_mm / h_mm
    for i, it in enumerate(items):
        r = it.result
        if r.width <= 0 or r.height <= 0:
            raise KernelError("BAD_REQUEST", f"第 {i + 1} 张整版图是空的", retryable=False)
        ratio = r.width / r.height
        if abs(ratio - target_ratio) > 0.01:
            raise KernelError(
                "BAD_REQUEST",
                f"第 {i + 1} 张整版图比例 {ratio:.4f} 与纸张 {target_ratio:.4f} 不一致；"
                "浏览器拼版要按 page_mm@300dpi 出图，内核不做拉伸",
                retryable=False)

    filename = str(layout.get("filename") or pdf.out_name("套打", index=1))
    out_file = _tmp_path(".pdf")
    try:
        made = pdf.to_pdf([it.rgb for it in items], out_file, dpi=imageio.TARGET_DPI,
                          page_mm=(w_mm, h_mm), title=filename)
        handle = ctx.put_artifact(out_file, filename=filename, mime="application/pdf",
                                  module=MODULE)
    except Exception:
        out_file.unlink(missing_ok=True)
        raise
    return {
        "result": handle,
        "filename": filename,
        "pages": len(items),
        "page_mm": [round(w_mm, 2), round(h_mm, 2)],
        "bytes": int(handle["bytes"]),
        "pdf": str(made),
    }


# ── 注册 ───────────────────────────────────────────────────────────────────
def register(reg: Registry) -> None:
    from kernel.engine.docscan import geometry, quadmodel

    # 权重清单登记给底座（§4.3「缺哪个、放哪儿」）；engine 自己的注释就说了
    # 「副作用留给主线在装配 capability 时显式调用」，接线这一刻正是那个时刻。
    geometry.register_expected_weights()
    quadmodel.register_expected_weights()

    reg.add(name="toolbox.docscan.detect", version="1.0", module=MODULE,
            title="找边 + 四角检出（含几何自检）", handler=detect, weights=(),
            input={"image": "sha256:<64hex>（POST /api/images 的句柄）",
                   "model": "auto（默认，先跑 DocQuadNet-256 四角模型，过自检且无结构硬伤"
                            "才采用，否则回经典档）| classical（纯几何档，实测中位 0.07s）"
                            "| docquadnet256（显式模型档，不可用或被否决同样回经典档）"},
            note="已接线 kernel/engine/docscan/geometry.find_edges：阈值 0.6 + 与置信度无关的"
                 "几何自检（C-4）；判不出四角回 EDGE_NOT_FOUND、自检判疑回 GEOMETRY_CHECK，"
                 "都是数据不是异常。本来会放行（或整帧）的候选再量一次正文行数/纸面占比，"
                 "人像/风景等非文档追加 non_document_target 转人工，不自动裁剪。"
                 "默认档的四角模型是可选项（Apache-2.0），缺席或被否决时"
                 "如实落回经典档；DocAligner 三枚权重 2026-10-17 已出局、不再加载")
    reg.add(name="toolbox.docscan.rectify", version="1.0", module=MODULE,
            title="透视校正（自带 2mm 安全边，默认保持纸真实比例）", handler=rectify, weights=(),
            input={"image": "句柄", "quad": "[[x,y]×4] 顺序 左上/右上/右下/左下，像素坐标",
                   "paper": "auto（默认，保持纸的真实比例）| a4（2480×3508）"},
            note="已接线 geometry.rectify：自动角与手动角共用同一个几何自检（C-4 裁定 3），"
                 "判疑照出成品但带 NEEDS_REVIEW，由 C-1 拦送印；dpi 按成品长边估算，不谎报 300")
    reg.add(name="toolbox.docscan.export_pdf", version="1.0", module=MODULE,
            title="版面归一 + A4/Letter PDF 导出", handler=export_pdf, weights=(),
            input={"images": "[句柄, …]（顺序即页序）",
                   "layout": "{paper: a4|letter, margin_mm: 0–10, "
                             "fit: contain|stretch, filename: 可选}"},
            note="已接线 shared/pdf.export（/Contents 裸流 bug 已修）；D-1：主数字报 "
                 "conservative_dpi，printable_dpi 一并回显，按最差那页算")
    reg.add(name="toolbox.docscan.export_sheets", version="1.0", module=MODULE,
            title="自定义纸张整版 PDF（拼版后入）", handler=export_sheets, weights=(),
            input={"images": "[整版图句柄, …]（按 page_mm@300dpi 预先拼好）",
                   "layout": "{page_mm: [宽mm, 高mm], filename: 可选}"},
            note="shared/pdf 只写 PDF 壳；拼版在浏览器侧完成，不缩放/不加边距；"
                 "整版图比例与纸张不一致直接拒收，不静默拉伸")

    reg.add(name="toolbox.docscan.dewarp", version="1.0", module=MODULE,
            title="弯曲拉直（文本行 / UVDoc）", handler=dewarp, weights=(),
            input={"image": "句柄",
                   "quad": "[[x,y]×4]（可选：不给表示入参已是校正后的页面）",
                   "method": "auto|text|uvdoc（默认 auto）",
                   "cropped": "bool（可选：入参已是裁切页时传 true，UVDoc 才会在无 quad 时启用）",
                   "paper": "auto（默认）| a4"},
            note="已接线 geometry.dewarp：text 档走 kernel/engine/docscan/textdewarp.py"
                 "（无模型、随包可用，文本行残差下降不足 30% 时如实不拉）；"
                 "UVDoc 档走 ONNX（onnxruntime，不再依赖 torch），缺权重只做裁切（D-4）。"
                 "仍必须 gate 在裁边成功之后（实测整帧边失败时连背景一起拉歪）")
    reg.add(name="toolbox.docscan.detect_curves", version="1.0", module=MODULE,
            title="曲边自动识别（四边 8 个贝塞尔手柄初值）", handler=detect_curves,
            weights=(),
            input={"image": "句柄（**原始照片**）",
                   "quad": "[[x,y]×4]（可选：预期四角，原图像素；缺省先试四角模型，"
                            "没有模型才用 classical 自动检一次）",
                   "use_model": "bool（可选，默认 true；false = 不用四角模型，直接走 classical）"},
            note="已接线 geometry 段：kernel/engine/docscan/edgefit.py；"
                 "沿四边法线找纸边并拟合三次贝塞尔，覆盖/对比/残差/拱高任一不过关、"
                 "或端点/控制点贴画幅（≤2px）的边如实标 usable=false（回退直边种子），"
                 "用于 D 档「自动预置 + 人工微调」；初值来源写进 quad_source"
                 "（input / model / detected / default），quad_model 里给出模型是否可用与原因")
    reg.add(name="toolbox.docscan.snap_curves", version="1.0", module=MODULE,
            title="曲边吸附到真纸边（只读）", handler=snap_curves, weights=(),
            input={"image": "句柄（**原始照片**）",
                   "curves": "{top,right,bottom,left}，每条 2~64 个 [x,y]（当前曲线）",
                   "quad": "[[x,y]×4]（可选：纸四角，用于估纸色；缺省由 curves 推）"},
            note="已接线 kernel/engine/docscan/edgesnap.py（geometry 段）：纸色 ΔE 场 + 内外上下文对比 + "
                 "一维动态规划 + 鲁棒三次贝塞尔；正文横线两侧都是纸、响应≈0，不会被当纸边；"
                 "认不出的边 applied=false 并原样回显；可选模型初值走 quadmodel"
                 "（缺 onnxruntime/权重时如实报未启用）")
    reg.add(name="toolbox.docscan.dewarp_curves", version="1.0", module=MODULE,
            title="手动曲边拉直（Coons）", handler=dewarp_curves, weights=(),
            input={"image": "句柄（与 curves 同一坐标系：原始照片）",
                   "curves": "{top,right,bottom,left}，每条 2~64 个 [x,y]；"
                             "3 点 = 过中点的二次曲线，4 点 = 三次贝塞尔",
                   "paper": "auto（默认，保持纸的真实比例）| a4"},
            note="已接线 geometry 段：kernel/engine/docscan/curves.py；"
                 "四条曲边直接映射成成品，不做安全边外扩（边界由人贴出）；"
                 "默认按四边摊平后的真实长度出图（长边夹 1000–4000），A4 只作导出排版；无模型")

    reg.add(name="toolbox.docscan.classify_enhance", version="1.0", module=MODULE,
            title="彩色/黑白判定 + 分路增强", handler=classify_enhance, weights=(),
            input={"image": "句柄",
                   "mode": "auto|color|gray|bw|white|shadow|contrast（默认 auto）",
                   "params": "可选 {shadow,contrast,white,bw}，各 0–100；缺省按档取历史默认"},
            note="已接线 kernel/engine/docscan/color.py：背景估计去阴影 + 黑/白点拉伸；"
                 "auto 只在彩色/灰度分路，bw 必须显式选择（C-3）；white=灰世界白平衡、"
                 "shadow=强去阴影、contrast=高对比，三档都是显式预设；params 滑杆中点 50 "
                 "与无参数历史观感逐位等价；无模型（§6.8）")

    # state=ready：C-2 五件配套已齐（涂抹/恢复笔刷 + 单页撤销 + 擦除前后分别导出 + 原图不覆盖）。
    # 早先是 partial（当时 web 侧只有四角手柄、缺配套），2026-11-07 补齐后升 ready。
    # 与 §13「结构性误擦 0」那条质量验收线是两回事：那条待店主重写为可测线（见 §11 M2 / §14.2 Q7）。
    reg.add(name="toolbox.docscan.erase_handwriting", version="1.0", module=MODULE,
            title="手写擦除（半自动档：涂抹笔刷 + 恢复笔刷 + NS 填补）", handler=erase_handwriting,
            weights=(), state="ready",
            input={"image": "句柄（笔刷坐标与它同一像素口径）；做恢复时应传**擦除前的原图**",
                   "brush": "[{points: [[x,y], …], radius: px}]；半径默认 12",
                   "restore": "同 brush 格式；从擦除掩码里扣掉（恢复笔刷，可空）",
                   "avoid_printed_lines": "bool（默认 false；开启后剔除印刷规则线，残留约 17%）"},
            note="【ready：C-2 五件配套已齐（涂抹笔刷/恢复笔刷/单页撤销/擦除前后分别导出/原图不覆盖）】已接线 "
                 "kernel/engine/docscan/erase.py：笔刷先 7px 外扩（紧掩码实测失效），"
                 "再 cv2.inpaint NS r1（LaMa 2026-10-17 已出局）；avoid_printed_lines "
                 "默认关（开启后印刷线断口 9→0，但手写残留 4.0%→16.9%）；"
                 "SAM2 吸附未接，v1 不做自动手写检测（C-2）。web 侧已接涂抹笔刷 + "
                 "**恢复笔刷（restore，从底图重算、区域精确还原）** + 擦除前后滑动对比 + 单页撤销 + "
                 "擦除前后分别导出；原图始终以擦除前句柄为底、不被覆盖")

    for name, title, note in (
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
