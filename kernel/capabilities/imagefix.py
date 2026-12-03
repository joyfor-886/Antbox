"""试卷扫描能力：几何段三条 + 增强 + 手写擦除已接线，整页编排仍是桩。

冻结契约（web 泳道据此并行开发；字段名与形状不许改，只允许**加键**）：

    toolbox.imagefix.detect@1.0      in {"image": "<句柄>"}
    toolbox.imagefix.rectify@1.0     in {"image": "<句柄>", "quad": [[x,y]×4]}
    toolbox.imagefix.export_pdf@1.0  in {"images": ["<句柄>", …], "layout": {...}}

传输面沿用 `POST /api/v1/tasks` + `name@version`（§4.1/§4.2），**没有新增端点**：
M4 宿主换的是传输端，不是能力名，所以这里也不许给 imagefix 开第二条路。

engine 本体 `kernel/engine/imagefix/geometry.py` 不改一行（签名归主线定），这一层只做四件事：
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

MODULE = "imagefix"

WIRING = "kernel/engine/imagefix/（另一条泳道在写，函数签名归主线定，这里只留接线位）"

# 找边失败的产品动作是「提示重拍 / 拖四角手柄」，不是报错。这里把映射函数先落好，
# 接线时直接用，避免每条能力各写一份文案（历史上 §4.4 的码就是这么散掉的）。
EDGE_MESSAGE = ("四角不可见或四边形退化：内核不猜裁切框（C-4 明写几何自检判疑一律转人工）。"
                "请重拍，或在页面上手动拖四个角")

REASON_EDGE_NOT_FOUND = "EDGE_NOT_FOUND"
REASON_LOW_CONFIDENCE = "LOW_CONFIDENCE"
REASON_GEOMETRY_CHECK = "GEOMETRY_CHECK"      # 见模块 docstring：契约之外多给的第三个值

# 导出可选的纸张预设，与共享纸表同源（2026-12-01 起含 a3…16k/letter/legal）。
# 注意别和 geometry/curves 的 `PAPERS = ("auto","a4")` 混了：那两个说的是裁切后的画幅比例。
EXPORT_PAPERS = tuple(sorted(imageio.PAGE_MM))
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
    """`toolbox.imagefix.detect@1.0`：找边 + 与置信度无关的几何自检。

    判不出来**不是错误**：返回 `quad:null` + `needs_review:true` + `reason`，
    让页面把「重拍 / 拖四角」这条产品动作做出来（§4.4 algorithm 域）。

    `model` 三档：`auto`（默认）先跑 DocQuadNet-256 四角模型，四角过自检且没有结构硬伤
    就采用，否则落回经典档；`classical` 只跑无模型几何档；`docquadnet256` 显式指定模型档，
    不可用/被否决时同样落回经典档（`quad_model` 会写明原因）。响应里的 `model`/`weight`
    如实写**实际给四角的那一档**，`quad_source` 说明来源（字段只加不减）。
    """
    from kernel.engine.imagefix import geometry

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
                    "classical_ms": _ms(res["timings"]["classical"]),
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


# ── 1b. 空白页检测 ────────────────────────────────────────────────────────
def detect_blank(ctx, input: dict) -> dict:
    """`toolbox.imagefix.detect_blank@1.0`：双面扫描空白背面的保守判据。

    只在墨量覆盖率、边缘密度、连通块数三项同时很低时判 `blank=true`；
    不做自动删除/跳过，是否排除由页面与打印计划决定。
    """
    from kernel.engine.imagefix import blank as blank_mod

    ref = ctx.image_from(input)
    t0 = time.perf_counter()
    res = blank_mod.analyze_blank(ref.rgb)
    res["timings"] = {"ms": _ms(time.perf_counter() - t0)}
    res["image"] = {"width": ref.result.width, "height": ref.result.height}
    return res


# ── 1c. 方向检测（只给建议） ─────────────────────────────────────────────────
def detect_orientation(ctx, input: dict) -> dict:
    """`toolbox.imagefix.detect_orientation@1.0`：OCR 0°/180° 双跑，判断是否上下颠倒。

    只返回建议，不自动旋转；无 OCR 依赖时如实报 DEPENDENCY_MISSING。
    """
    from kernel.engine.imagefix import orient

    ref = ctx.image_from(input)
    t0 = time.perf_counter()
    res = orient.detect(ref.rgb)
    res["timings"] = {"ms": _ms(time.perf_counter() - t0)}
    res["image"] = {"width": ref.result.width, "height": ref.result.height}
    return res


# ── 2. 透视校正 ────────────────────────────────────────────────────────────
def rectify(ctx, input: dict) -> dict:
    """`toolbox.imagefix.rectify@1.0`：透视校正，自带 ≥2mm 安全边（实测现成件 0 张自带）。

    `paper="auto"`（默认）保持纸的真实比例，**不再强制拉伸成 A4**；`paper="a4"` 才出
    2480×3508。`dpi` 按成品长边如实估算（auto 档可能是 137dpi，不再一律写 300）。

    `quad` 由 detect 自动给出或页面手动拖出，**两条都过同一个几何自检**（C-4 裁定 3）。
    自检判疑时这一条**不硬拦**：成品照样出（页面得让人看到裁完是什么样），
    但 `needs_review` 与 NEEDS_REVIEW 警告必须带上；打印/导出前由界面提示人工确认。

    直线修正（正文倾斜）在校正之后做：文本行 ≥3 行、|角| 在 0.3°~5°、行间 MAD ≤0.7° 才转，
    否则 `skew_applied=false` 并把原因写进 `skew_reason`（量不出就不动，绝不猜）。
    """
    from kernel.engine.imagefix import geometry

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
        handle = ctx.put_artifact(dst_file, filename=f"imagefix-page-{w}x{h}.jpg",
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


def _dewarp_model_selection(input: dict) -> dict:
    from kernel.shared import model_registry

    model_id = str(input.get("model") or "").strip()
    if not model_id or model_id == "default":
        return {}
    model = model_registry.resolve_doc_dewarp_model(model_id)
    return {
        "model_path": model["filePaths"][0],
        "model_input_size": model["inputSize"],
        "model_id": model["id"],
        "model_name": model["name"],
    }


# ── 3. 拉直（D-4：不随包提供时要在能力清单里如实显示）───────────────────────
def dewarp(ctx, input: dict) -> dict:
    """`toolbox.imagefix.dewarp@1.0`：弯曲拉直，两档实现。

    * `method="text"`：无模型文本行拉直，随包可用；
    * `method="uvdoc"`：UVDoc ONNX 权重在位时的模型档，缺权重只做裁切。

    **必须 gate 在裁边成功之后**：`quad` 缺省且 `cropped=false` 表示整帧原图，UVDoc
    会把背景一起拉歪（REPORT §5）。网页端 传的是已裁切页，用 `cropped=true` 放行。
    """
    from kernel.engine.imagefix import geometry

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
    selection = _dewarp_model_selection(input)
    try:
        res = geometry.dewarp(ref.rgb, ordered, method=method, cropped=cropped, paper=paper,
                              **selection)
    except (RuntimeError, ValueError) as ex:
        if not selection:
            raise
        raise KernelError("PROVIDER_FALLBACK",
                          f"所选模型“{selection['model_name']}”推理失败：{ex}。"
                          "本次没有替换成其他模型，请检查模型兼容性或改用默认模型。",
                          retryable=True, details={"model": selection["model_id"]}) from ex
    arr = res["image"]
    h, w = int(arr.shape[0]), int(arr.shape[1])
    dst_file = _tmp_path(".png")
    try:
        imageio.save_image(arr, dst_file, dpi=int(res["dpi"]))
        handle = ctx.put_artifact(dst_file, filename=f"imagefix-dewarp-{w}x{h}.png",
                                  mime="image/png", module=MODULE)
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
           "uvdoc_available": bool(res.get("uvdoc_available", geometry.describe()["dewarp"]["ready"])),
           "model": res.get("model_id"), "model_name": res.get("model_name") or "默认展平模型",
           "model_used": bool(res.get("model_used"))}
    if not selection and method == "uvdoc" and not out["uvdoc_available"]:
        ctx.warn("DEPENDENCY_MISSING",
                 f"模型档未随包提供（权重 {geometry.UVDOC_WEIGHT} 不在位或 onnxruntime 缺席）："
                 "本条只做了裁切；文本行档（method=text）不受影响（D-4）")
    return out


# ── 3a. 曲边自动识别（只读）────────────────────────────────────────────────
def detect_curves(ctx, input: dict) -> dict:
    """`toolbox.imagefix.detect_curves@1.0`：在**原始照片**上自动贴合四条纸边。

    只读：不落产物，只回四条三次贝塞尔的 8 个控制手柄初值 + 每条边能不能信的判据。
    `usable=false` 的边会回退成直边种子（C1/C2 落在弦的 1/3、2/3），界面据此
    提示用户手动拖 —— 找不准就说找不准，不拿「看起来平滑」硬套一条假边界。
    这也是 D 档「自动识别 + 人工微调」的自动那一步：先预置，再让人拖。

    初值来源：页面给了 `quad` 就用它；没给就用 `classical.detect_quad` 在原图上
    检一次（量的是同一坐标系），仍然没有才退到整幅内缩 2%。
    """
    from kernel.engine.imagefix import classical, edgesnap, edgefit, geometry, quadmodel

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
    # 自动入口先把 4 点曲线展开为 17 个吸附节点，保留局部 S 弯；手动吸附接口仍保持原语义。
    snap_seeds = {key: edgesnap.cubic_to_polyline(np.asarray(res["curves"][key], np.float32), 17)
                  for key in edgefit.EDGES}
    snap = edgesnap.snap_curves(ref.rgb, snap_seeds, quad=res["quad"])
    for key in edgefit.EDGES:
        if not snap["edges"][key]["applied"]:
            # 没吸上的边只还原表示，不把“换了采样方式”误报成一次有效吸附。
            snap["curves"][key] = res["curves"][key]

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
        "note": "curves 坐标 = 本图（原始照片）像素；吸附成功的边返回 17 节点轨迹，"
                "未吸附的边保留 4 点贝塞尔种子（起点/C1/C2/终点）；"
                "仍不可信的边请让用户手动拖",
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
        margin = 0.12 * max(width, height)
        if (arr[:, 0].min() < -margin or arr[:, 0].max() > width - 1 + margin
                or arr[:, 1].min() < -margin or arr[:, 1].max() > height - 1 + margin):
            raise KernelError("BAD_REQUEST",
                              f"`curves.{key}` 有点落在画面外（画幅 {width}x{height}）",
                              retryable=False,
                              details={"width": width, "height": height})
        arr[:, 0] = np.clip(arr[:, 0], 0.0, float(width - 1))
        arr[:, 1] = np.clip(arr[:, 1], 0.0, float(height - 1))
        out[key] = arr.astype(np.float32)
    return out


def _ranges_input(input: dict) -> dict | None:
    """局部重吸区间：`ranges = {edge: [u0, u1]}`，u 是沿该边弧长归一化到 0~1 的位置。

    None = 整边吸附（老行为）。给了 ranges 时只改写这些边段的曲线，段外与其它边
    原样回显，避免一次全局吸附把用户刚手调好的形状整体推翻。
    """
    raw = input.get("ranges")
    if raw is None:
        return None
    if not isinstance(raw, dict) or not raw:
        raise KernelError("BAD_REQUEST", "`ranges` 要写成 {edge: [u0, u1]}，u 取 0~1",
                          retryable=False)
    out = {}
    for key, value in raw.items():
        if key not in CURVE_EDGES:
            raise KernelError("BAD_REQUEST",
                              f"`ranges` 的边名只能是 {list(CURVE_EDGES)}",
                              retryable=False)
        arr = np.asarray(value, dtype=np.float64)
        if arr.shape != (2,) or not np.isfinite(arr).all():
            raise KernelError("BAD_REQUEST", f"`ranges.{key}` 要是两个 0~1 的数",
                              retryable=False)
        u0, u1 = float(arr[0]), float(arr[1])
        if not (0.0 <= u0 < u1 <= 1.0):
            raise KernelError("BAD_REQUEST",
                              f"`ranges.{key}` 要求 0 ≤ u0 < u1 ≤ 1，收到 {value!r}",
                              retryable=False)
        out[key] = (u0, u1)
    return out


def _blend_range(orig, snapped, u0: float, u1: float, feather: float = 0.08):
    """只在 [u0,u1] 内采用吸附结果，两端余弦羽化回原曲线；两个角点位置不动。

    羽化是必须的：DP 路径在区间边界会有一个跳跃，硬切会让成品在纸边上出现台阶。
    """
    a = np.asarray(orig, np.float32)
    b = np.asarray(snapped, np.float32)
    if a.shape != b.shape or a.ndim != 2 or len(a) < 2:
        return a
    arc = np.r_[0.0, np.cumsum(np.hypot(*np.diff(a, axis=0).T))]
    total = float(arc[-1])
    if total <= 1e-6:
        return a
    u = arc / total
    f = max(1e-4, float(feather))
    w = np.zeros_like(u)
    w[(u >= u0) & (u <= u1)] = 1.0
    lo = (u < u0) & (u > u0 - f)
    w[lo] = 0.5 * (1.0 - np.cos(np.pi * (u[lo] - (u0 - f)) / f))
    hi = (u > u1) & (u < u1 + f)
    w[hi] = 0.5 * (1.0 + np.cos(np.pi * (u[hi] - u1) / f))
    w[0] = w[-1] = 0.0                      # 端点 = 用户确认的角点，局部吸附不挪它
    return (w[:, None] * b + (1.0 - w)[:, None] * a).astype(np.float32)


def _folds_input(input: dict, width: int, height: int):
    """折痕线：每条给两个端点，坐标与 curves 同为原图像素。"""
    raw = input.get("folds")
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > 4:
        raise KernelError("BAD_REQUEST", "`folds` 要是 0~4 条折痕线，每条两个 [x,y]",
                          retryable=False)
    out = []
    margin = 0.12 * max(width, height)
    for i, line in enumerate(raw):
        try:
            arr = np.asarray(line, dtype=np.float64)
        except (TypeError, ValueError):
            raise KernelError("BAD_REQUEST", f"`folds[{i}]` 不是两个数字点",
                              retryable=False) from None
        if arr.shape != (2, 2) or not np.isfinite(arr).all():
            raise KernelError("BAD_REQUEST", f"`folds[{i}]` 要两个有限的 [x,y]",
                              retryable=False)
        if (arr[:, 0].min() < -margin or arr[:, 0].max() > width - 1 + margin
                or arr[:, 1].min() < -margin or arr[:, 1].max() > height - 1 + margin):
            raise KernelError("BAD_REQUEST",
                              f"`folds[{i}]` 有点落在画面外（画幅 {width}x{height}）",
                              retryable=False)
        arr[:, 0] = np.clip(arr[:, 0], 0.0, float(width - 1))
        arr[:, 1] = np.clip(arr[:, 1], 0.0, float(height - 1))
        out.append(arr.astype(np.float32))
    return out


def dewarp_curves(ctx, input: dict) -> dict:
    """`toolbox.imagefix.dewarp_curves@1.0`：人工曲边 → 摊平成品。

    默认走透视单应 + 曲边残差（无权重）；`spatial=true` 时先在**原图**上取 UVDoc
    网格作基底，再把四条人工边界作为硬约束贴上去——不先裁边，保留折页/透视的
    空间上下文；模型缺席或推理失败时退回原来的几何映射并如实回报。
    `folds` 是可选折痕线：只在折痕附近换成片单应，远处保留 UVDoc 展平，避免把
    整页都换成低自由度单应；分片失败时如实 `folds_applied=false` 并说明原因。

    与 `rectify` 的差别：边界是用户贴出来的，**不做安全边外扩**（再外扩会带进
    画面外的东西），输出直接铺满成品。`paper`：`auto`（默认）跟随原图画幅比例；
    `a4` 是旧行为（2480×3508）。
    """
    from kernel.engine.imagefix import curves, geometry

    ref = ctx.image_from(input)
    paper = str(input.get("paper") or "auto").strip().lower()
    if paper not in curves.PAPERS:
        raise KernelError("BAD_REQUEST",
                          f"`paper` 只能是 {curves.PAPERS}（auto=跟随纸/原图画幅比例，"
                          f"a4=旧行为），收到 {input.get('paper')!r}", retryable=False,
                          details={"allowed": list(curves.PAPERS)})
    payload = _curves_input(input, ref.result.width, ref.result.height)
    folds = _folds_input(input, ref.result.width, ref.result.height)
    spatial = bool(input.get("spatial", False))
    t0 = time.perf_counter()
    dewarp_info: dict = {"applied": False, "method": None, "reason": None}
    uvdoc_ms = None
    selection = _dewarp_model_selection(input) if spatial or input.get("dewarp") else {}
    if spatial:
        t_grid = time.perf_counter()
        try:
            grid = geometry.uvdoc_grid(ref.rgb, **{
                key: selection[key] for key in ("model_path", "model_input_size") if key in selection
            }) if selection else geometry.uvdoc_grid(ref.rgb)
        except Exception as ex:               # noqa: BLE001 - 内置模型失败退回几何档
            if selection:
                raise KernelError("PROVIDER_FALLBACK",
                                  f"所选模型“{selection['model_name']}”推理失败：{ex}。"
                                  "本次没有替换成其他模型，请检查模型兼容性或改用默认模型。",
                                  retryable=True, details={"model": selection["model_id"]}) from ex
            grid = None
        uvdoc_ms = _ms(time.perf_counter() - t_grid)
        if grid is not None:
            res = curves.warp_grid_folds(ref.rgb, payload, grid, folds, paper) if folds \
                else curves.warp_grid(ref.rgb, payload, grid, paper)
            dewarp_info = {"applied": True, "method": "uvdoc", "reason": res["reason"],
                           "folds_applied": bool(res.get("folds_applied")),
                           "fold_reason": res.get("fold_reason"),
                           "model": selection.get("model_id"),
                           "model_name": selection.get("model_name") or "默认展平模型",
                           "model_used": True}
        else:
            res = curves.warp(ref.rgb, payload, paper)
            dewarp_info = {"applied": False, "method": None,
                           "folds_applied": False,
                           "fold_reason": "UVDoc 权重不在位，折痕线未生效" if folds else None,
                           "reason": "UVDoc 权重不在位或推理失败，已退回透视/曲边映射",
                           "model": selection.get("model_id"),
                           "model_name": selection.get("model_name") or "默认展平模型",
                           "model_used": False}
    else:
        res = curves.warp(ref.rgb, payload, paper)
        if folds:
            dewarp_info = {"applied": False, "method": None, "folds_applied": False,
                           "fold_reason": "折痕线需要 spatial 模型档才生效",
                           "reason": "折痕线需要 spatial 模型档才生效"}
    arr = res["image"]
    if not spatial and bool(input.get("dewarp", False)):
        dw_method = str(input.get("dewarp_method") or "auto").strip().lower()
        if dw_method in geometry.DEWARP_METHODS:
            try:
                dw = geometry.dewarp(arr, method=dw_method, cropped=True, paper=paper, **selection)
            except (RuntimeError, ValueError) as ex:
                if not selection:
                    raise
                raise KernelError("PROVIDER_FALLBACK",
                                  f"所选模型“{selection['model_name']}”推理失败：{ex}。"
                                  "本次没有替换成其他模型，请检查模型兼容性或改用默认模型。",
                                  retryable=True, details={"model": selection["model_id"]}) from ex
            dewarp_info = {
                "applied": bool(dw.get("applied")),
                "method": dw.get("method"),
                "reason": dw.get("reason"),
                "model": dw.get("model_id"),
                "model_name": dw.get("model_name") or "默认展平模型",
                "model_used": bool(dw.get("model_used")),
            }
            if dw.get("applied") and dw.get("image") is not None:
                arr = dw["image"]
    h, w = int(arr.shape[0]), int(arr.shape[1])
    dpi = geometry.estimate_dpi(w, h, paper)
    dst_file = _tmp_path(".png")
    try:
        imageio.save_image(arr, dst_file, dpi=dpi)
        handle = ctx.put_artifact(dst_file, filename=f"imagefix-curves-{w}x{h}.png",
                                  mime="image/png", module=MODULE)
    except Exception:
        dst_file.unlink(missing_ok=True)
        raise
    timings = {"curves_ms": _ms(time.perf_counter() - t0)}
    if uvdoc_ms is not None:
        timings["uvdoc_ms"] = uvdoc_ms
    return {"result": handle, "width": w, "height": h, "paper": paper, "dpi": dpi,
            "applied": bool(res["applied"]), "reason": res["reason"],
            "margin_px": 0, "safety_mm": 0,
            "spatial": bool(dewarp_info["applied"]),
            "folds_applied": bool(dewarp_info.get("folds_applied")),
            "fold_reason": dewarp_info.get("fold_reason"),
            "dewarp": dewarp_info,
            "metrics": res.get("metrics") or {},
            "timings": timings,
            "reversible": "重新拖四角或边线锚点即可覆盖（本产物不做安全边外扩）"}


def snap_curves(ctx, input: dict) -> dict:
    """`toolbox.imagefix.snap_curves@1.0`：把「差一点」的曲边吸到真纸边上（只读）。

    交互配套：用户粗拖四角 / 边中段松手后调这个，只修控制点、不动角点（贴画幅的
    角点会自动放开并回报重算后的 `corners`）。认不出的边如实 `applied=false` 且
    原样回显输入曲线 —— 不拿假边界硬套。

    可选 `ranges`（局部重吸）：{edge: [u0, u1]}。给了它就**只改这些边段的曲线**，
    段外用余弦羽化回到手调结果，其余边原样回显并标 `skipped=true`，角点也保持
    输入值 —— 用户刚调好的整体形状不会被一次吸附推翻。
    """
    from kernel.engine.imagefix import edgesnap

    ref = ctx.image_from(input)
    payload = _curves_input(input, ref.result.width, ref.result.height)
    ranges = _ranges_input(input)
    quad = None
    if input.get("quad") is not None:
        from kernel.engine.imagefix import geometry
        quad = geometry.order_points(_quad_input(input))
    t0 = time.perf_counter()
    res = edgesnap.snap_curves(ref.rgb, payload, quad=quad)
    if ranges is not None:
        q = np.asarray(res["quad"], np.float32) if quad is None else np.asarray(quad, np.float32)
        out_curves = {}
        edges_out = {}
        applied_n = 0
        for key in CURVE_EDGES:
            orig = np.asarray(payload[key], np.float32)
            if key not in ranges:
                out_curves[key] = orig.round(2).tolist()
                edges_out[key] = {"applied": False, "reason": None, "coverage": 0.0,
                                  "shift_px": 0.0, "residual_px": None, "confidence": 0.0,
                                  "skipped": True}
                continue
            row = dict(res["edges"][key])
            if row["applied"]:
                out_curves[key] = _blend_range(orig, res["curves"][key], *ranges[key]).round(2).tolist()
                applied_n += 1
            else:
                out_curves[key] = orig.round(2).tolist()   # 没吸上：如实保留手调结果
            row.pop("skipped", None)
            edges_out[key] = row
        return {
            "curves": out_curves,
            "edges": edges_out,
            "corners": [[round(float(x), 2), round(float(y), 2)] for x, y in q],
            "quad": [[round(float(x), 2), round(float(y), 2)] for x, y in q],
            "quad_changed": False,
            "applied": applied_n > 0,
            "snapped_edges": applied_n,
            "band_frac": res["band_frac"],
            "ranges": {k: [float(v[0]), float(v[1])] for k, v in ranges.items()},
            "metrics": {**res["metrics"], "ranges": {k: list(v) for k, v in ranges.items()}},
            "source": _image_block(ref),
            "timings": {"snap_ms": _ms(time.perf_counter() - t0), "engine_ms": res["elapsed_ms"]},
            "note": "局部吸附：只改写请求的边段（u0~u1，两端羽化），段外与其它边原样保留；"
                    "角点不动。applied=false = 这一段没认出来，保留手调形状",
        }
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
    """`toolbox.imagefix.classify_enhance@1.0`：去阴影 → 分路增强，输出扫描件观感。

    `mode`：`auto`（默认，只分彩色/灰度）/ `color` / `gray` / `bw`。
    **黑白档只能显式选择**：自动档绝不输出二值图（C-3：淡色底纹与铅笔字是真实内容）。
    """
    from kernel.engine.imagefix import color, geometry

    ref = ctx.image_from(input)
    mode = str(input.get("mode") or "auto").strip().lower()
    if mode not in color.MODES:
        raise KernelError("BAD_REQUEST",
                          f"`mode` 只能是 {color.MODES}（auto=只分彩色/灰度，"
                          f"white=白平衡，shadow=强去阴影，contrast=高对比，"
                          f"stamp_bw=增白留彩，bw=显式黑白），收到 {input.get('mode')!r}", retryable=False,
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
    raw_ds = input.get("deshadow_ai", "off")
    if isinstance(raw_ds, bool):
        deshadow_ai = "force" if raw_ds else "off"
    else:
        deshadow_ai = str(raw_ds or "off").strip().lower()
    if deshadow_ai not in ("off", "auto", "force"):
        raise KernelError("BAD_REQUEST",
                          f"`deshadow_ai` 只能是 ('off', 'auto', 'force') 或布尔值，收到 {raw_ds!r}",
                          retryable=False)
    if deshadow_ai == "force":
        from kernel.engine.imagefix import shadow_model
        avail = shadow_model.availability()
        if not avail.get("available"):
            raise KernelError("WEIGHT_MISSING",
                              avail.get("detail") or "需在本地模型库安装 AI 去阴影模型",
                              retryable=False)
    demoire_enabled = bool(input.get("demoire", False))
    res = color.enhance(ref.rgb, mode, params, deshadow_ai=deshadow_ai, demoire_enabled=demoire_enabled)
    arr = res["image"]
    h, w = int(arr.shape[0]), int(arr.shape[1])

    dpi = geometry.estimate_dpi(w, h, "auto")
    dst_file = _tmp_path(".png")
    try:
        imageio.save_image(arr, dst_file, dpi=dpi)
        handle = ctx.put_artifact(dst_file, filename=f"imagefix-scan-{w}x{h}.png",
                                  mime="image/png", module=MODULE)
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
    """`toolbox.imagefix.erase_handwriting@1.0`：笔刷 → 7px 外扩 → 非墨纸底场重建 / 光谱消元。

    `mode`：`manual`（默认，手动笔刷）、`color_ink`（免模型去红蓝批注 + 可叠加手动笔刷）、
    `auto_ai`（可选本地手写擦除模型）。
    `avoid_printed_lines` **默认开启**（`True`），配合非墨纸底场重建可同时实现印刷线 0 断口与低残留。

    `restore`（恢复笔刷，可空）：与 `brush` 同格式的笔画，**从擦除掩码里扣掉**。
    """
    from kernel.engine.imagefix import erase as engine_erase

    ref = ctx.image_from(input)
    mode = str(input.get("mode") or "manual").strip().lower()
    if mode not in ("manual", "color_ink", "auto_ai", "fingers"):
        raise KernelError("BAD_REQUEST",
                          f"`mode` 只能是 ('manual', 'color_ink', 'auto_ai', 'fingers')，收到 {input.get('mode')!r}",
                          retryable=False)
    if mode == "auto_ai":
        from kernel.engine.imagefix import erase_model
        avail = erase_model.availability()
        if not avail.get("available"):
            raise KernelError("WEIGHT_MISSING",
                              avail.get("detail") or "需在本地模型库安装手写擦除模型",
                              retryable=False)

    avoid = bool(input.get("avoid_printed_lines", True))
    h, w = ref.rgb.shape[:2]
    brush_mask, n_strokes = _rasterize_strokes(input.get("brush"), (h, w), "brush")
    restore_raw = input.get("restore")
    restore_mask, n_restore = _rasterize_strokes(restore_raw, (h, w), "restore")
    # 先扣掉恢复区再膨胀：恢复区原样保留、不参与外扩，语义是「这一块我不擦了」。
    mask = brush_mask.copy()
    if n_restore:
        mask[restore_mask > 0] = 0

    t0 = time.perf_counter()
    work_rgb = ref.rgb
    color_ink_removed = 0
    ai_hw_px = 0
    finger_px = 0
    ai_model = None
    if mode == "auto_ai":
        from kernel.engine.imagefix import erase_model
        res = erase_model.erase_handwriting_ai(
            work_rgb,
            brush=mask if n_strokes else None,
            restore=restore_mask if n_restore else None,
            avoid_printed_lines=avoid,
        )
        if not res.get("applied"):
            raise KernelError("INFER_FAILED",
                              f"AI 手写分割执行失败：{res.get('reason')}",
                              retryable=False)
        ai_hw_px = int(res.get("hw_px", 0))
        ai_model = res.get("model")
    elif mode == "fingers":
        res = engine_erase.remove_fingers(
            work_rgb,
            extra_brush=mask if n_strokes else None,
            restore=restore_mask if n_restore else None,
            protect_enabled=avoid,
        )
        finger_px = int(res.get("finger_px", 0))
    else:
        if mode == "color_ink":
            ci = engine_erase.erase_color_ink(
                work_rgb,
                remove_red=bool(input.get("remove_red", True)),
                remove_blue=bool(input.get("remove_blue", True)),
            )
            work_rgb = ci["rgb"]
            color_ink_removed = int(ci["removed_px"])
            if n_restore:
                work_rgb[restore_mask > 0] = ref.rgb[restore_mask > 0]

        res = engine_erase.erase(work_rgb, mask, protect_enabled=avoid)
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
        handle = ctx.put_artifact(dst_file, filename=f"imagefix-erase-{w}x{h}.png",
                                  mime="image/png", module=MODULE)
    except Exception:
        dst_file.unlink(missing_ok=True)
        raise

    applied = (
        (n_strokes > 0 and int((mask > 0).sum()) > 0)
        or (mode == "color_ink" and color_ink_removed > 0)
        or (mode == "fingers" and (finger_px > 0 or (n_strokes > 0 and int((mask > 0).sum()) > 0)))
        or (mode == "auto_ai" and (ai_hw_px > 0 or (n_strokes > 0 and int((mask > 0).sum()) > 0)))
    )
    prot, fill = res["protection"], res["fill"]
    return {
        "result": handle, "width": w, "height": h,
        "mode": mode,
        "applied": bool(applied),
        "reason": None if applied else ("ALL_RESTORED" if n_strokes and n_restore else "BRUSH_EMPTY"),
        "strokes": n_strokes,
        "restore_strokes": n_restore,
        "brush_px": int((mask > 0).sum()),
        "color_ink_px": color_ink_removed,
        "finger_px": finger_px,
        "ai_hw_px": ai_hw_px,
        "model": ai_model,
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
        "note": "笔刷先外扩 %dpx 再用非墨纸底场重建（默认开启印刷规则线保护）；"
                "color_ink 模式可免模型去除红蓝批注并保留下方黑字；"
                "restore 会在膨胀前从掩码扣掉（恢复笔刷）"
                % engine_erase.BRUSH_DILATE_PX,
    }


# ── 5b. 书籍双页拆页 ────────────────────────────────────────────────────────
def split_spread(ctx, input: dict) -> dict:
    """`toolbox.imagefix.split_spread@1.0`：双页书籍中缝检测 + 拆分为左右两页并分别展平。"""
    from kernel.engine.imagefix import geometry

    ref = ctx.image_from(input)
    raw_sx = input.get("split_x")
    split_x = int(raw_sx) if raw_sx is not None else None
    dewarp_method = str(input.get("dewarp_method") or "auto").strip().lower()
    if dewarp_method not in geometry.DEWARP_METHODS:
        raise KernelError("BAD_REQUEST",
                          f"`dewarp_method` 只能是 {geometry.DEWARP_METHODS}，收到 {input.get('dewarp_method')!r}",
                          retryable=False)

    t0 = time.perf_counter()
    res = geometry.split_book_spread(ref.rgb, split_x=split_x, dewarp_method=dewarp_method)
    if not res.get("applied"):
        return {
            "applied": False,
            "is_spread": False,
            "split_x": res.get("split_x"),
            "confidence": res.get("confidence", 0.0),
            "valley_depth": res.get("valley_depth", 0.0),
            "reason": res.get("reason"),
            "pages": [],
            "dewarp": [],
            "timings": {"split_ms": _ms(time.perf_counter() - t0)},
        }

    handles = []
    for idx, page_arr in enumerate(res["pages"]):
        ph, pw = int(page_arr.shape[0]), int(page_arr.shape[1])
        dpi = geometry.estimate_dpi(pw, ph, "auto")
        dst_file = _tmp_path(".png")
        try:
            imageio.save_image(page_arr, dst_file, dpi=dpi)
            side = "left" if idx == 0 else "right"
            h = ctx.put_artifact(dst_file, filename=f"imagefix-spread-{side}-{pw}x{ph}.png",
                                 mime="image/png", module=MODULE)
            handles.append({"handle": h, "width": pw, "height": ph, "dpi": dpi, "side": side})
        except Exception:
            dst_file.unlink(missing_ok=True)
            raise

    return {
        "applied": True,
        "is_spread": True,
        "split_x": res["split_x"],
        "confidence": res["confidence"],
        "valley_depth": res["valley_depth"],
        "reason": None,
        "pages": handles,
        "dewarp": res["dewarp"],
        "timings": {"split_ms": _ms(time.perf_counter() - t0)},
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
    """`{"paper","margin_mm","fit","filename"}`。默认 a4 / 3mm / contain。

    `paper` 可以是预设 id（`a3/a4/a5/a6/b5/b6/16k/letter/legal` 之一），
    也可以是 `[宽mm, 高mm]` 或 `{"w_mm","h_mm"}` 的自定义尺寸（50–1000mm）。

    ⚠️ 冻结契约的示例值 `margin_mm: 12` 原先**超出 §F7 规定的可调区间 0–10mm**；
    §F7 已于 2026-12-01 放宽到 0–30mm（A5/16K 装订留白要得下），越界仍如实拒绝
    而不是替页面悄悄夹值。
    """
    raw = input.get("layout")
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise KernelError("BAD_REQUEST", "layout 必须是对象 "
                          "{paper, margin_mm, fit, filename}", retryable=False)
    paper_raw = raw.get("paper") or "a4"
    try:
        if isinstance(paper_raw, str):
            paper = paper_raw.strip().lower()
            if paper not in imageio.PAGE_MM:
                raise ValueError(f"未知纸张 {paper_raw!r}")
        else:
            paper = imageio.resolve_page_mm(paper_raw)
    except ValueError as ex:
        raise KernelError("BAD_REQUEST",
                          f"paper 只能是 {list(EXPORT_PAPERS)} 之一，或 [宽mm, 高mm] "
                          f"自定义尺寸（50–1000mm）；收到 {paper_raw!r}（{ex}）",
                          retryable=False,
                          details={"allowed": list(EXPORT_PAPERS)}) from None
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
    scale_raw = raw.get("scale", 1.0)
    try:
        scale = float(scale_raw)
    except (TypeError, ValueError):
        raise KernelError("BAD_REQUEST", f"scale 要一个数字，收到 {scale_raw!r}",
                          retryable=False) from None
    if not (pdf.SCALE_MIN <= scale <= pdf.SCALE_MAX):
        raise KernelError(
            "BAD_REQUEST",
            f"scale 要在 {pdf.SCALE_MIN}–{pdf.SCALE_MAX} 之间（1 = 适应可印区，"
            f">1 是放大并裁边），收到 {scale}",
            retryable=False, details={"allowed": [pdf.SCALE_MIN, pdf.SCALE_MAX]})
    orientation_raw = raw.get("orientation")
    if orientation_raw is None:
        # 兼容前端只发布尔值；缺省仍是 A4 竖版（旧行为）。
        orientation_raw = "landscape" if raw.get("landscape") is True else "keep"
    orientation = str(orientation_raw).strip().lower()
    if orientation not in ("keep", "auto", "portrait", "landscape"):
        raise KernelError(
            "BAD_REQUEST",
            "orientation 只能是 keep/auto/portrait/landscape，"
            f"收到 {orientation_raw!r}",
            retryable=False,
            details={"allowed": ["keep", "auto", "portrait", "landscape"]})
    return {"paper": paper, "margin_mm": margin, "fit": fit, "scale": scale,
            "orientation": orientation, "filename": _safe_filename(raw.get("filename"))}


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
    """`toolbox.imagefix.export_pdf@1.0`：多页版面归一 → A4/Letter PDF。

    版面与边距全部走 `shared/pdf.py`（`/Contents` 裸流那个 bug 已修，别再退回去），
    这一层不自己写 PDF 壳、不再做一次缩放 —— 二次缩放就是 §F12 禁止的糊字。

    **D-1 口径**：界面主数字必须是 `conservative_dpi`（几何口径），`printable_dpi`
    只是对齐旧文档的第二个数；两个都给，且按「最不清醒的那一页」报，批次里有一页糊
    就不能说整批清楚。
    """
    from kernel.shared import pdf

    handles = _handles(input)
    stored_list = [ctx.resolve_stored(h) for h in handles]
    layout = _layout(input)
    paper, margin_mm, fit = layout["paper"], layout["margin_mm"], layout["fit"]
    scale = layout["scale"]
    orientation = layout["orientation"]
    filename = layout["filename"] or pdf.out_name("试卷", index=1)

    # dpi 按**源内容**算：stretch 只是把像素插值铺满，分辨率不会因为拉伸而变高。
    per_page = []

    def _iter_pages():
        cv2 = None
        box_w = box_h = 0
        if fit == "stretch":
            import cv2 as _cv2
            cv2 = _cv2
            # 横版导出必须用横版可印框；否则 stretch 先按竖版铺满、再被横版裁掉一圈。
            landscape_box = orientation == "landscape"
            box_w = pdf.page_px(paper, imageio.TARGET_DPI, landscape=landscape_box)[0] - 2 * pdf.margin_px(
                margin_mm, imageio.TARGET_DPI)
            box_h = pdf.page_px(paper, imageio.TARGET_DPI, landscape=landscape_box)[1] - 2 * pdf.margin_px(
                margin_mm, imageio.TARGET_DPI)
        for i, stored in enumerate(stored_list):
            try:
                r = imageio.open_image(stored.path)
            except imageio.ImageReadError as ex:
                raise KernelError.from_exception(ex) from ex
            est = imageio.printable_dpi(r.long_side, min(r.width, r.height), page=paper)
            per_page.append({"page": i + 1, "size": [r.width, r.height],
                             "printable_dpi": est.printable_dpi,
                             "conservative_dpi": est.conservative_dpi,
                             "level": est.level, "message": est.message})
            arr = r.array
            if fit == "stretch":
                # 先自己铺满可印区，再交给 compose_page：它「只缩不放」，尺寸正好等于可印框
                # 时 fit_within 原样接受，于是拉伸发生在这里（一次、可控），而不是打印机上。
                arr = cv2.resize(arr, (box_w, box_h),
                                 interpolation=(cv2.INTER_AREA
                                                if arr.shape[1] * arr.shape[0]
                                                > box_w * box_h else cv2.INTER_CUBIC))
            yield arr

    out_file = _tmp_path(".pdf")
    try:
        made = pdf.export(_iter_pages(), out_file, page=paper, dpi=imageio.TARGET_DPI,
                          margin_mm=margin_mm, orientation=orientation, title=filename,
                          scale=scale)
        handle = ctx.put_artifact(out_file, filename=filename, mime="application/pdf",
                                  module=MODULE)
    except Exception:
        out_file.unlink(missing_ok=True)
        raise

    worst = min(per_page, key=lambda p: p["conservative_dpi"])

    out = {
        "result": handle,
        "filename": filename,
        "pages": int(made["sheets"]),
        "bytes": int(handle["bytes"]),
        "conservative_dpi": worst["conservative_dpi"],
        "printable_dpi": worst["printable_dpi"],
        "layout": {"paper": paper, "margin_mm": margin_mm, "fit": fit,
                   "scale": scale, "orientation": orientation, "dpi": imageio.TARGET_DPI},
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


# 产物上限是 128MiB（staging.MAX_ARTIFACT_BYTES）。PDF 壳还有 xref/对象字典等开销，
# 所以给编码流留 8MiB 余量；超过就先尝试把线稿页转成照片编码，而不是等 put_artifact
# 在最后一步才报「减少页数」——20 页实拍/扫描件正好会撞上这个边界（2026-12-03 实测
# 20 页 A4@300dpi 真实图片无损输出 142.6MiB）。
PDF_STREAM_SOFT_LIMIT = 120 * 1024 * 1024


def _sheet_looks_photo(arr) -> bool:
    """粗判整版图更像照片/扫描件，还是更像纯线稿套打。

    只抽样看色度、墨量、量化后的灰阶数，不追求语义分类；真正兜底的是
    `_encode_sheet_pages` 的体积回退。宁可把带纹理的文档判成照片（q95 仍可读），
    也不把彩色照片硬塞 FlateDecode 撞 128MiB。
    """
    if arr is None or getattr(arr, "size", 0) == 0:
        return False
    step_y = max(1, arr.shape[0] // 256)
    step_x = max(1, arr.shape[1] // 256)
    sub = arr[::step_y, ::step_x]
    if sub.ndim == 3 and sub.shape[2] >= 3:
        rgb = sub[:, :, :3].astype(np.int16)
        chroma = rgb.max(axis=2) - rgb.min(axis=2)
        if float((chroma > 16).mean()) > 0.02:
            return True
        gray = rgb.mean(axis=2)
    else:
        gray = sub.astype(np.float32)
    ink = float((gray < 240).mean())
    if ink > 0.35:
        return True
    tones = int(np.unique((gray // 16).astype(np.uint8)).size)
    return tones >= 32 and ink > 0.01


def _encode_sheet_pages(stored_list, target_ratio: float, *, photo: bool,
                        quality: int = imageio.JPEG_QUALITY) -> list[tuple[bytes, int, int, str, str]]:
    """逐页校验比例并编码；不在内存里同时保留 20 张 RGB 画布。"""
    from kernel.shared import pdf

    pages: list[tuple[bytes, int, int, str, str]] = []
    for i, stored in enumerate(stored_list):
        try:
            r = imageio.open_image(stored.path)
        except imageio.ImageReadError as ex:
            raise KernelError.from_exception(ex) from ex
        try:
            if r.width <= 0 or r.height <= 0:
                raise KernelError("BAD_REQUEST", f"第 {i + 1} 张整版图是空的", retryable=False)
            ratio = r.width / r.height
            if abs(ratio - target_ratio) > 0.01:
                raise KernelError(
                    "BAD_REQUEST",
                    f"第 {i + 1} 张整版图比例 {ratio:.4f} 与纸张 {target_ratio:.4f} 不一致；"
                    "浏览器拼版要按 page_mm@300dpi 出图，内核不做拉伸",
                    retryable=False)
            pages.append(
                pdf.page_image(r.array, dpi=imageio.TARGET_DPI, quality=quality,
                               lossless=not photo)
            )
        finally:
            del r
    return pages


def export_sheets(ctx, input: dict) -> dict:
    """`toolbox.imagefix.export_sheets@1.0`：已拼好的整版图 → 自定义纸张多页 PDF。

    拼版在浏览器侧完成（按 `page_mm` @300dpi 出整版图）；这里**只写 PDF 壳**，
    不再缩放/加边距。整版图比例与纸张不一致时直接拒收，绝不静默拉伸。

    `compression`：
      - `auto`（默认）：按每页内容粗判；线稿走 FlateDecode，照片/扫描件走 DCTDecode q95；
        若总量超过 120MiB，再整批回退到照片编码，避免 20 页实拍撞 128MiB 产物上限。
      - `photo`：全部 DCTDecode q95。
      - `lossless`：全部 FlateDecode（纯线稿套打）；超过产物上限时如实报错，不偷偷降质。
    """
    from kernel.shared import pdf

    handles = _handles(input)
    stored_list = [ctx.resolve_stored(h) for h in handles]
    layout = input.get("layout")
    if not isinstance(layout, dict):
        raise KernelError("BAD_REQUEST", "layout 必须是对象 {page_mm:[宽mm,高mm], filename?}",
                          retryable=False)
    compression = input.get("compression", layout.get("compression", "auto"))
    if compression not in ("auto", "photo", "lossless"):
        raise KernelError("BAD_REQUEST", "compression 必须是 auto | photo | lossless",
                          retryable=False, details={"got": str(compression)[:40]})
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
    page_modes: list[str] = []
    used_fallback = False
    if compression == "auto":
        # 先按每页内容分别判；这里只读一遍像素，不缓存 20 份 RGB。
        encoded_pages: list[tuple[bytes, int, int, str, str]] = []
        for i, stored in enumerate(stored_list):
            try:
                r = imageio.open_image(stored.path)
            except imageio.ImageReadError as ex:
                raise KernelError.from_exception(ex) from ex
            try:
                if r.width <= 0 or r.height <= 0:
                    raise KernelError("BAD_REQUEST", f"第 {i + 1} 张整版图是空的", retryable=False)
                ratio = r.width / r.height
                if abs(ratio - target_ratio) > 0.01:
                    raise KernelError(
                        "BAD_REQUEST",
                        f"第 {i + 1} 张整版图比例 {ratio:.4f} 与纸张 {target_ratio:.4f} 不一致；"
                        "浏览器拼版要按 page_mm@300dpi 出图，内核不做拉伸",
                        retryable=False)
                photo = _sheet_looks_photo(r.array)
                page_modes.append("photo" if photo else "lossless")
                encoded_pages.append(
                    pdf.page_image(r.array, dpi=imageio.TARGET_DPI,
                                   quality=imageio.JPEG_QUALITY, lossless=not photo)
                )
            finally:
                del r
        if sum(len(p[0]) for p in encoded_pages) > PDF_STREAM_SOFT_LIMIT:
            # 实拍/扫描件哪怕被判成线稿，也不能让 PDF 直接撞 128MiB；整批换照片编码。
            encoded_pages.clear()
            encoded_pages = _encode_sheet_pages(stored_list, target_ratio, photo=True)
            page_modes = ["photo"] * len(stored_list)
            used_fallback = True
            if sum(len(p[0]) for p in encoded_pages) > PDF_STREAM_SOFT_LIMIT:
                # 极端噪点页：q95 仍超限时再降一档，仍保住 300dpi 几何。
                encoded_pages.clear()
                encoded_pages = _encode_sheet_pages(stored_list, target_ratio, photo=True,
                                                    quality=90)
                page_modes = ["photo-q90"] * len(stored_list)
                used_fallback = "photo-q90"
    else:
        encoded_pages = _encode_sheet_pages(stored_list, target_ratio,
                                            photo=(compression == "photo"))
        page_modes = [compression] * len(stored_list)

    filename = _safe_filename(layout.get("filename")) or pdf.out_name("套打", index=1)
    release_inputs = bool(input.get("release_inputs"))
    out_file = _tmp_path(".pdf")
    try:
        # encoded_pages 已经是带 /Filter 的元组；这里再传 lossless 不会二次编码。
        pdf.to_pdf(encoded_pages, out_file, dpi=imageio.TARGET_DPI,
                   page_mm=(w_mm, h_mm), title=filename, lossless=False)
        handle = ctx.put_artifact(out_file, filename=filename, mime="application/pdf",
                                  module=MODULE)
    except Exception:
        out_file.unlink(missing_ok=True)
        raise
    if release_inputs:
        out_sha = handle.get("sha256")
        for stored in stored_list:
            digest = stored.meta.get("sha256")
            if digest and digest != out_sha:
                ctx.staging.release(digest)
    return {
        "result": handle,
        "filename": filename,
        "pages": len(encoded_pages),
        "page_mm": [round(w_mm, 2), round(h_mm, 2)],
        "bytes": int(handle["bytes"]),
        "compression": {
            "requested": compression,
            "pages": page_modes,
            "fallback": used_fallback,
        },
    }


# ── 注册 ───────────────────────────────────────────────────────────────────
def register(reg: Registry) -> None:
    from kernel.engine.imagefix import geometry, quadmodel, shadow_model

    # 权重清单登记给底座（§4.3「缺哪个、放哪儿」）；engine 自己的注释就说了
    # 「副作用留给主线在装配 capability 时显式调用」，接线这一刻正是那个时刻。
    geometry.register_expected_weights()
    quadmodel.register_expected_weights()
    shadow_model.register_expected_weights()

    reg.add(name="toolbox.imagefix.detect", version="1.0", module=MODULE,
            title="找边 + 四角检出（含几何自检）", handler=detect, weights=(),
            input={"image": "sha256:<64hex>（POST /api/images 的句柄）",
                   "model": "auto（默认，先跑 DocQuadNet-256 四角模型，过自检且无结构硬伤"
                            "才采用，否则回经典档）| classical（纯几何档，实测中位 0.07s）"
                            "| docquadnet256（显式模型档，不可用或被否决同样回经典档）"},
            note="已接线 kernel/engine/imagefix/geometry.find_edges：阈值 0.6 + 与置信度无关的"
                 "几何自检（C-4）；判不出四角回 EDGE_NOT_FOUND、自检判疑回 GEOMETRY_CHECK，"
                 "都是数据不是异常。本来会放行（或整帧）的候选再量一次正文行数/纸面占比，"
                 "人像/风景等非文档追加 non_document_target 转人工，不自动裁剪。"
                 "默认档的四角模型是可选项（Apache-2.0），缺席或被否决时"
                 "如实落回经典档；DocAligner 三枚权重 2026-10-17 已出局、不再加载")
    reg.add(name="toolbox.imagefix.detect_blank", version="1.0", module=MODULE,
            title="空白页检测（保守判据）", handler=detect_blank, weights=(),
            input={"image": "sha256:<64hex>（POST /api/images 的句柄）"},
            note="已接线 kernel/engine/imagefix/blank.py：先裁扫描仪黑边，按墨量覆盖率、边缘密度、"
                 "连通块数输出 blank/suspect/content 三态；只有全部低于低阈值才判空白，"
                 "疑似默认按内容处理，宁可漏判也不误跳；阈值可用 tools/calibrate_blank.py 校准；无模型")
    reg.add(name="toolbox.imagefix.detect_orientation", version="1.0", module=MODULE,
            title="方向检测（0°/180°，只给建议）", handler=detect_orientation, weights=(),
            input={"image": "sha256:<64hex>（POST /api/images 的句柄）"},
            note="方向检测已接线 kernel/engine/imagefix/orient.py：关闭角度分类器的 RapidOCR 对原图与 180° 各识别一次，"
                 "按有效文本行数与置信度给建议；只建议不自动翻，无文本/过少返回 null；"
                 "未安装 rapidocr-onnxruntime 时报 DEPENDENCY_MISSING")
    reg.add(name="toolbox.imagefix.rectify", version="1.0", module=MODULE,
            title="透视校正（自带 2mm 安全边，默认保持纸真实比例）", handler=rectify, weights=(),
            input={"image": "句柄", "quad": "[[x,y]×4] 顺序 左上/右上/右下/左下，像素坐标",
                   "paper": "auto（默认，保持纸的真实比例）| a4（2480×3508）"},
            note="已接线 geometry.rectify：自动角与手动角共用同一个几何自检（C-4 裁定 3），"
                 "判疑照出成品但带 NEEDS_REVIEW，由 C-1 拦送印；dpi 按成品长边估算，不谎报 300")
    reg.add(name="toolbox.imagefix.export_pdf", version="1.0", module=MODULE,
            title="版面归一 + 标准/自定义纸张 PDF 导出", handler=export_pdf, weights=(),
            input={"images": "[句柄, …]（顺序即页序）",
                   "layout": "{paper: " + "|".join(EXPORT_PAPERS) +
                             " 或 [宽mm, 高mm] 自定义（50–1000）, margin_mm: 0–30, "
                             "fit: contain|stretch, filename: 可选}"},
            note="已接线 shared/pdf.export（/Contents 裸流 bug 已修）；D-1：主数字报 "
                 "conservative_dpi，printable_dpi 一并回显，按最差那页算；"
                 "边距 2026-12-01 由 0–10 放宽到 0–30（A5/16K 装订留白）")
    reg.add(name="toolbox.imagefix.export_sheets", version="1.0", module=MODULE,
            title="自定义纸张整版 PDF（拼版后入）", handler=export_sheets, weights=(),
            input={"images": "[整版图句柄, …]（按 page_mm@300dpi 预先拼好）",
                   "layout": "{page_mm: [宽mm, 高mm], filename: 可选}",
                   "compression": "auto（默认，线稿 Flate / 照片 DCT，超软限回退）| photo | lossless"},
            note="shared/pdf 只写 PDF 壳；拼版在浏览器侧完成，不缩放/不加边距；"
                 "整版图比例与纸张不一致直接拒收，不静默拉伸；"
                 "auto 会按内容选 DCTDecode/FlateDecode，并在 120MiB 软限回退到照片编码，"
                 "避免 20 页 A4@300dpi 实拍撞 128MiB 产物上限")

    reg.add(name="toolbox.imagefix.dewarp", version="1.0", module=MODULE,
            title="弯曲拉直（文本行 / UVDoc）", handler=dewarp, weights=(),
            input={"image": "句柄",
                   "quad": "[[x,y]×4]（可选：不给表示入参已是校正后的页面）",
                   "method": "auto|text|uvdoc（默认 auto）",
                   "model": "可选：已安装的 doc-dewarp 模型 id；省略/default 使用内置模型",
                   "cropped": "bool（可选：入参已是裁切页时传 true，模型才会在无 quad 时启用）",
                   "paper": "auto（默认）| a4"},
            note="已接线 geometry.dewarp：text 档走 kernel/engine/imagefix/textdewarp.py"
                 "（无模型、随包可用，文本行残差下降不足 30% 时如实不拉）；"
                 "模型档默认走 UVDoc ONNX（onnxruntime，不再依赖 torch）；可选用户自备 uvdoc-grid-v1 模型，"
                 "安装时校验商用授权确认和 RGB→双通道网格契约，推理前校验 SHA256。"
                 "内置模型缺权重只做裁切（D-4）；所选自定义模型失败不静默替换。"
                 "仍必须 gate 在裁边成功之后（实测整帧边失败时连背景一起拉歪）")
    reg.add(name="toolbox.imagefix.detect_curves", version="1.0", module=MODULE,
            title="曲边自动识别（四边 8 个贝塞尔手柄初值）", handler=detect_curves,
            weights=(),
            input={"image": "句柄（**原始照片**）",
                   "quad": "[[x,y]×4]（可选：预期四角，原图像素；缺省先试四角模型，"
                            "没有模型才用 classical 自动检一次）",
                   "use_model": "bool（可选，默认 true；false = 不用四角模型，直接走 classical）"},
            note="已接线 geometry 段：kernel/engine/imagefix/edgefit.py；"
                 "沿四边法线找纸边并拟合三次贝塞尔，覆盖/对比/残差/拱高任一不过关、"
                 "或端点/控制点贴画幅（≤2px）的边如实标 usable=false（回退直边种子），"
                 "用于 D 档「自动预置 + 人工微调」；初值来源写进 quad_source"
                 "（input / model / detected / default），quad_model 里给出模型是否可用与原因")
    reg.add(name="toolbox.imagefix.snap_curves", version="1.0", module=MODULE,
            title="曲边吸附到真纸边（只读）", handler=snap_curves, weights=(),
            input={"image": "句柄（**原始照片**）",
                   "curves": "{top,right,bottom,left}，每条 2~64 个 [x,y]（当前曲线）",
                   "quad": "[[x,y]×4]（可选：纸四角，用于估纸色；缺省由 curves 推）",
                   "ranges": "（可选）{edge: [u0,u1]}，u=沿边弧长 0~1；只重吸这些边段，"
                             "段外羽化回原曲线、其余边原样回显、角点不动"},
            note="已接线 kernel/engine/imagefix/edgesnap.py（geometry 段）：纸色 ΔE 场 + 内外上下文对比 + "
                 "一维动态规划 + 鲁棒三次贝塞尔；正文横线两侧都是纸、响应≈0，不会被当纸边；"
                 "认不出的边 applied=false 并原样回显；可选模型初值走 quadmodel"
                 "（缺 onnxruntime/权重时如实报未启用）")
    reg.add(name="toolbox.imagefix.dewarp_curves", version="1.0", module=MODULE,
            title="手动曲边拉直（UVDoc 网格 + 透视兜底）", handler=dewarp_curves, weights=(),
            input={"image": "句柄（与 curves 同一坐标系：原始照片）",
                   "curves": "{top,right,bottom,left}，每条 2~64 个 [x,y]；"
                             "3 点 = 过中点的二次曲线，4 点 = 三次贝塞尔",
                   "spatial": "bool（可选；true = 原图网格作基底，内置模型缺席退回几何映射）",
                   "model": "可选：已安装的 doc-dewarp 模型 id；自定义模型失败不静默替换",
                   "folds": "[[[x,y],[x,y]], …]（可选 0~4 条折痕线，原图像素；spatial 档才生效）",
                   "paper": "auto（默认，跟随原图画幅比例）| a4"},
            note="已接线 geometry 段：kernel/engine/imagefix/curves.py；"
                 "四条曲边直接映射成成品，不做安全边外扩（边界由人贴出）；"
                 "spatial=true 时先在原图取 UVDoc 网格、再用人工边界作硬约束，"
                 "folds 只在折痕附近换成片单应；模型缺席/分片失败退回曲面展开；A4 只作导出排版")

    reg.add(name="toolbox.imagefix.classify_enhance", version="1.0", module=MODULE,
            title="彩色/黑白判定 + 分路增强", handler=classify_enhance, weights=(),
            input={"image": "句柄",
                   "mode": "auto|color|gray|bw|white|shadow|contrast（默认 auto）",
                   "params": "可选 {shadow,contrast,white,bw}，各 0–100；缺省按档取历史默认",
                   "deshadow_ai": "off（默认）|auto|force|bool；auto/true 走 DocShadow-ONNX 低频增益场，"
                                  "权重不在时 auto 回退经典档、force 报 WEIGHT_MISSING"},
            note="已接线 kernel/engine/imagefix/color.py：背景估计去阴影 + 黑/白点拉伸；"
                 "auto 只在彩色/灰度分路，bw 必须显式选择（C-3）；white=灰世界白平衡、"
                 "shadow=强去阴影、contrast=高对比，三档都是显式预设；params 滑杆中点 50 "
                 "与无参数历史观感逐位等价；deshadow_ai=auto/force 时前置 "
                 "kernel/engine/imagefix/shadow_model.py（DocShadow-ONNX，BYOM：权重需自备或在"
                 "「设置 → 本地模型」安装），命中时 metrics.background_method=docshadow_onnx、"
                 "metrics.deshadow_ai.applied=true，缺席时回退 guided_filter 并在 metrics 里给原因")

    # state=ready：C-2 五件配套已齐（涂抹/恢复笔刷 + 单页撤销 + 擦除前后分别导出 + 原图不覆盖）。
    # 早先是 partial（当时 web 侧只有四角手柄、缺配套），2026-11-07 补齐后升 ready。
    # 与 §13「结构性误擦 0」那条质量验收线是两回事：那条待店主重写为可测线（见 §11 M2 / §14.2 Q7）。
    reg.add(name="toolbox.imagefix.erase_handwriting", version="1.0", module=MODULE,
            title="手写擦除（半自动档：涂抹笔刷 + 恢复笔刷 + NS 填补）", handler=erase_handwriting,
            weights=(), state="ready",
            input={"image": "句柄（笔刷坐标与它同一像素口径）；做恢复时应传**擦除前的原图**",
                   "brush": "[{points: [[x,y], …], radius: px}]；半径默认 12",
                   "restore": "同 brush 格式；从擦除掩码里扣掉（恢复笔刷，可空）",
                   "avoid_printed_lines": "bool（默认 true，与实现一致；设为 false 时手写残留更低"
                                          "（4.0%），但印刷规则线会出现约 9 处断口）"},
            note="【ready：C-2 五件配套已齐（涂抹笔刷/恢复笔刷/单页撤销/擦除前后分别导出/原图不覆盖）】已接线 "
                 "kernel/engine/imagefix/erase.py：笔刷先 7px 外扩（紧掩码实测失效），"
                 "再 cv2.inpaint NS r1（LaMa 2026-10-17 已出局）；avoid_printed_lines "
                 "**默认开**（关掉后手写残留 4.0%→ 但印刷线断口 0→9）；"
                 "SAM2 吸附未接，v1 不做自动手写检测（C-2）。web 侧已接涂抹笔刷 + "
                 "**恢复笔刷（restore，从底图重算、区域精确还原）** + 擦除前后滑动对比 + 单页撤销 + "
                 "擦除前后分别导出；原图始终以擦除前句柄为底、不被覆盖")

    reg.add(name="toolbox.imagefix.split_spread", version="1.0", module=MODULE,
            title="书籍双页自动拆页并分别展平", handler=split_spread, weights=(),
            input={"image": "句柄（已裁切或整页双页书籍图）",
                   "split_x": "可选整数：手动指定中缝 x 像素；缺省自动检测装订谷底",
                   "dewarp_method": "auto|text|uvdoc（默认 auto）"},
            note="已接线 geometry.split_book_spread：检测横向双页装订阴影谷底，按中缝拆分为左右两页并各自运行 dewarp")

    for name, title, note in (
        ("toolbox.imagefix.scan", "整页流水线（找边→校正→增强→导出）",
         "编排层，M0 之后再定：要么前端串、要么后端串，只允许一种形状"),
    ):
        reg.add(name=name, version="1", module=MODULE, title=title,
                state="not_implemented", handler=None, weights=(),
                note=f"未接线：{WIRING}。{note}",
                input={"image": "sha256:<64hex>（POST /api/images 的句柄）"})


def _domain_check() -> None:
    """导入期自证：源码里出现的每个 `KernelError("…")` 字面量码都必须在 ERROR_DOMAIN 里。

    只查合同点名的五个码挡不住新码裸奔——INFER_FAILED 曾这样静默落进 internal，
    页面把「AI 没跑成」渲染成「程序坏了」（§4.4）。这里做一次 kernel/ 全树 AST 扫描：
    只认字面量码（动态拼码本来就该避免），测试树豁免（会故意构造脏码）。
    """
    import ast
    root = Path(__file__).resolve().parents[1]          # kernel/
    seen: set[str] = set()
    for py in sorted(root.rglob("*.py")):
        rel = py.relative_to(root).parts
        if rel and rel[0] == "tests":
            continue
        try:
            tree = ast.parse(py.read_text("utf-8"))
        except (OSError, SyntaxError):
            continue
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call) or not node.args:
                continue
            fn = node.func
            name = fn.id if isinstance(fn, ast.Name) else fn.attr if isinstance(fn, ast.Attribute) else ""
            if name not in ("KernelError", "cls"):
                continue
            first = node.args[0]
            if isinstance(first, ast.Constant) and isinstance(first.value, str):
                seen.add(first.value)
    missing = sorted(c for c in seen if c not in ERROR_DOMAIN)
    for c in ("EDGE_NOT_FOUND", "NEEDS_REVIEW", "WEIGHT_MISSING",
              "PROVIDER_FALLBACK", "PRINT_BLOCKED"):
        if c not in ERROR_DOMAIN and c not in missing:
            missing.append(c)
    if missing:
        raise RuntimeError(f"错误码没登记域（§4.4）：{missing}")


_domain_check()


def _tmp_path(suffix: str) -> Path:
    """能力产物的中间文件只落系统临时目录，写完立刻由 `Context.put_artifact`
    转成内容寻址对象并删除 —— 成品里可能有真人试卷，不落仓库、不落 exe 旁（§7）。"""
    fd, name = tempfile.mkstemp(prefix="anttoolbox-imagefix-", suffix=suffix)
    import os
    os.close(fd)
    return Path(name)
