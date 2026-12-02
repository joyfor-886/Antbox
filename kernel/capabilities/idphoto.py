"""证件照七条能力 —— 把 `kernel/engine/idphoto/` 的算法本体包成 `name@version` 可调用面。

**冻结的四个 engine 模块一行都不改**（`matting` / `face` / `blur_check` / `swap_bg` 在
`v9-algo-freeze` 上刚做完逐位零回归验证，改了基线就白测；`head_geom` 是内核侧新增的
取景模块，不在那条冻结线上）。
这一层只做四件事：句柄换像素、参数校验与归一、把异常映射成带域错误码、产物落暂存回句柄。

第五条 `fit_size` 不在那四件事的延长线上，它是**流水线之后的一步**：engine 的换底把压缩
质量写死在 95（`swap_bg.save_result`），那是冻结面，给它加一个 `quality` 参数就会把
`EXPECTED_DIFF` 判据点红。所以定大小这条**另起一个 handler**：吃一条已经出好图的句柄，
只重新编码、不重跑算法，现有那条线一个字没动。

第六、七条 `preflight` / `compose` 是产品路径上的取景线，走 `head_geom`
（MODNet alpha 取头顶 + YuNet 人脸框底边取下巴，0.2MB 权重）。RetinaFace 的授权链
按店主 2026-10-17 裁定不成立，2026-10-18 起已从产品路径与打包清单移除：
`detect_face` 的脸框/5 点、`blur_check` 的眼区判定都改用 YuNet；
engine 的 `face.py` 只作为冻结回归基线保留，能力层不再调用。
`preflight` 一次给出头高/留白判定与清晰度；`compose` 按「目标头高/留白」反推取景框，
自然模式保持源图比例，一键修正传 clamp 后的目标值。

能力 provider 都是 cpu 档（合同 D-2：证件照默认 cpu 把回归锁死，
独显要调用方**显式**点名）；engine 内部本来就写死 CPUExecutionProvider，
`prefer` 参数在这里只影响 `/api/status` 的探测回显，不会偷偷改算法档 —— 这一点在
`Context.provider()` 的 `engine_note` 里如实带着，别让界面以为切了 GPU。
"""

import hashlib
import io
import tempfile
import threading
import time
from pathlib import Path

import numpy as np

from kernel.api.errors import KernelError
from kernel.capabilities import idphoto_framing as framing_math
from kernel.capabilities.registry import Registry
from kernel.shared import imageio, inference, model_registry, paths

_ONNX_SESSIONS: dict[tuple[str, int, str], object] = {}
_ONNX_LOCK = threading.Lock()
_ONNX_VERIFIED: set[tuple[str, int, str]] = set()


def _reset_onnx_sessions() -> None:
    with _ONNX_LOCK:
        _ONNX_SESSIONS.clear()


inference.register_cache_reset(_reset_onnx_sessions)

MODEL_DEFAULT = "modnet"

# 抠图模型 → 权重文件名。birefnet 走 rembg 的 ~/.u2net 目录，**权重不在位时必须当场拒**：
# rembg 的默认行为是「没有就去 HuggingFace 下」，那是一次外发网络请求（§7 红线），
# 而且本机 HF 直连不通、必然挂在这里更难排。所以每个 model 参数都先过 _require_weight。
MODEL_WEIGHTS = {
    "modnet": "modnet.onnx",
    "rvm_mobilenetv3": "rvm_mobilenetv3.onnx",
    "birefnet-general-lite": "birefnet-general-lite.onnx",
}


def _require_weight(model: str) -> str:
    fname = MODEL_WEIGHTS.get(model, f"{model}.onnx")
    if paths.weight_path(fname, "idphoto") is None:
        cands = [str(p) for p in paths.weight_candidates(fname, "idphoto")]
        why = dict(paths.EXPECTED_WEIGHTS.get("idphoto", [])).get(fname, "")
        raise KernelError(
            "WEIGHT_MISSING",
            f"抠图模型 {model!r} 的权重 {fname} 不在位。放到以下任一位置后重试："
            f"{' 或  '.join(cands[:2])}" + (f"。用途：{why}" if why else "") +
            "（内核不会自己去下载：外发网络请求在产品路径里是禁止的）",
            retryable=False,
            details={"model": model, "weight": fname, "put_it_at": cands[:2]})
    return fname


def _num(value, default, *, name, lo=None, hi=None):
    if value is None:
        return default
    try:
        out = float(value)
    except (TypeError, ValueError):
        raise KernelError("BAD_REQUEST", f"参数 {name} 要一个数字，收到 {value!r}",
                          retryable=False) from None
    if lo is not None and out < lo or hi is not None and out > hi:
        raise KernelError("BAD_REQUEST", f"参数 {name}={out} 超出可用区间 [{lo}, {hi}]",
                          retryable=False, details={"param": name})
    return out


def _trap_system_exit(fn, *a, **kw):
    """engine 的 `parse_color` / `parse_size` 是 CLI 时代的 `raise SystemExit`。
    在服务进程里 SystemExit 会把整个内核干掉，所以在这里兜住并翻译成 BAD_REQUEST；
    engine 不改一行。"""
    try:
        return fn(*a, **kw)
    except SystemExit as ex:
        raise KernelError("BAD_REQUEST", str(ex.args[0] if ex.args else "参数不对"),
                          retryable=False) from ex


def _alpha_for(ref, model: str, post: bool = False) -> np.ndarray:
    """句柄 → alpha 0..1。权重先校验（缺了就 WEIGHT_MISSING），异常统一映射。"""
    from kernel.engine.idphoto import matte_refine
    from kernel.engine.idphoto import matting as matting_mod

    _require_weight(model)
    try:
        if model == "modnet" and not post:
            return matte_refine.infer_modnet_aspect(ref.rgb)
        runner = matting_mod.get_runner(model)
        return np.asarray(runner(ref.rgb, post), dtype=np.float32)
    except KernelError:
        raise
    except inference.WeightMissing as ex:
        raise KernelError.from_exception(ex) from ex
    except Exception as ex:                        # noqa: BLE001 - 权重损坏/会话加载失败
        raise KernelError.from_exception(ex) from ex


def _extract_foreground(ref, *, model: str, post: bool, shrink: int):
    """抠像 → 边缘引导精修 → 多尺度无色溢前景重建。

    统一服务 `prepare` / `swap_bg` / `compose` 三条换底路径：
    默认 `shrink=1` 的去白边职责由 `matte_refine.refine_matte` 无损承担；仅 `shrink>=2` 时
    额外调用冻结引擎的 `shrink_alpha`，同时保留对 `shrink_alpha` / `estimate_bg` 的单测桩兼容。
    """
    from kernel.engine.idphoto import matte_refine
    from kernel.engine.idphoto import swap_bg as sb

    alpha = _alpha_for(ref, model, post=post)
    old_bg = sb.estimate_bg(ref.rgb, alpha <= 0.08)
    alpha = sb.shrink_alpha(alpha, max(0, shrink - 1))
    fg, alpha = matte_refine.refine_matte(ref.rgb, alpha, shrink=shrink)
    ys, xs = np.where(alpha > 0.5)
    if len(xs) < 50:
        raise KernelError(
            "NEEDS_REVIEW",
            "换底给不出可信人像：抠图结果里人像像素不足，"
            "请换一张正脸照或转人工确认",
            retryable=False,
        )
    bbox = (int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max()))
    return fg, alpha, tuple(int(v) for v in old_bg), bbox


# ── 1. 人脸度量 ────────────────────────────────────────────────────────────
def detect_face(ctx, input: dict) -> dict:
    """YuNet 出脸框 + 5 关键点 + 取景指标。检不到脸 = **判不出来**，不是程序坏了。"""
    from kernel.engine.idphoto import head_geom

    ref = ctx.image_from(input)
    faces = head_geom.detect_faces(ref.rgb)
    data = {"faces": [_face_out(f) for f in faces], "count": len(faces), **ref.describe()}
    data["provider"] = ctx.provider()
    if not faces:
        raise KernelError(
            "NEEDS_REVIEW",
            f"这张图里找不到可信的人脸（{ref.result.width}×{ref.result.height}）。"
            "证件照只接受单张正脸：请让店员确认是本人正脸照，或换一张重拍 —— "
            "内核不会拿中心区硬凑一个取景标尺出来",
            retryable=False, details={**data, "reason": "face_not_found"})
    if len(faces) > 1:
        ctx.warn("NEEDS_REVIEW",
                 f"检出 {len(faces)} 张脸，默认按面积最大的那张取景（blur_check 在多脸时"
                 "会退回中心区，不猜是哪张脸）", count=len(faces))
    data["primary"] = _round_metrics(head_geom.face_metrics(ref.rgb))
    return data


def _face_out(f) -> dict:
    return {"box": [round(v, 2) for v in f["box"]], "score": round(f["score"], 4),
            "lm": [[round(float(x), 2), round(float(y), 2)] for x, y in f["lm"]]}


def _round_metrics(m) -> dict:
    if m is None:
        return {}
    out = {"n": m["n"], "box": [round(v, 2) for v in m["box"]], "score": round(m["score"], 4),
           "roll": round(m["roll"], 3), "top_ratio": round(m["top_ratio"], 4),
           "width_ratio": round(m["width_ratio"], 4), "eye_y_ratio": round(m["eye_y_ratio"], 4),
           "lm": [[round(float(x), 2), round(float(y), 2)] for x, y in m["lm"]]}
    return out


# ── 2. 抠图 ────────────────────────────────────────────────────────────────
def matting(ctx, input: dict) -> dict:
    """出一张 alpha（8bit PNG，走暂存回句柄）+ 人像包围盒。

    alpha 先量化 uint8 再编码 —— 与回归基线同一个做法，避开 float 末位抖动的假回归。
    """
    from kernel.engine.idphoto import matting as matting_mod

    ref = ctx.image_from(input)
    model = str(input.get("model") or MODEL_DEFAULT)
    post = bool(input.get("post"))
    _require_weight(model)
    try:
        runner = matting_mod.get_runner(model)
    except Exception as ex:                        # noqa: BLE001 - rembg 缺席/权重损坏
        raise KernelError.from_exception(ex) from ex
    alpha = np.asarray(runner(ref.rgb, post), dtype=np.float32)
    q = (np.clip(alpha, 0, 1) * 255).astype(np.uint8)

    from PIL import Image
    dst = _tmp_path(".png")
    Image.fromarray(q, "L").save(dst, format="PNG")
    ys, xs = np.where(alpha > 0.5)
    bbox = [int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())] if len(xs) >= 50 else None
    out = {"alpha": ctx.put_artifact(dst, filename=f"alpha-{model}.png", mime="image/png",
                                    module="idphoto"),
           "model": model, "post": post, "weight_ready": True,
           "coverage": round(float((alpha > 0.5).mean()), 5), "bbox": bbox,
           **ref.describe()}
    out["provider"] = ctx.provider()
    if bbox is None:
        ctx.warn("NEEDS_REVIEW",
                 f"抠图结果里人像像素不足（alpha>0.5 只有 {int((alpha > 0.5).sum())} 个），"
                 "取景会不稳；建议换一张正脸照或改用 birefnet 档再试",
                 coverage=out["coverage"])
    return out


# ── 3. 模糊预检 ────────────────────────────────────────────────────────────
def blur_check(ctx, input: dict) -> dict:
    """三类硬失败（分辨率不足 / 糊 / 噪点），**不输出 0–100 分**（§3.2）。

    判定走 `assess()` 原样，阈值一个不碰。没有 YuNet 权重时退回中心区判定 ——
    这是 engine 自己支持的降级（`blur_check.py` 不带 `--face` 就是这个行为），
    但**必须让界面看见**：所以发一条 WEIGHT_MISSING 警告，而不是静默换个判据。
    """
    from kernel.engine.idphoto import blur_check as bc
    from kernel.engine.idphoto import head_geom

    ref = ctx.image_from(input)
    want_face = input.get("use_face") is not False
    fm = None
    if want_face:
        if paths.weight_path(head_geom.YUNET_WEIGHT, "idphoto") is None:
            ctx.warn("WEIGHT_MISSING",
                     f"缺 {head_geom.YUNET_WEIGHT}，眼区判定用不了，已退回中心区判定"
                     "（判据更松，可能漏掉轻度偏软的照片）。补档位置："
                     f"{' 或  '.join([str(p) for p in paths.weight_candidates(head_geom.YUNET_WEIGHT, 'idphoto')][:2])}")
        else:
            fm = head_geom.face_metrics(ref.rgb)
            if fm and fm["n"] != 1:
                fm = None          # 多人脸不猜是哪张脸（engine CLI 同样这么处理）
    verdict = bc.assess(ref.rgb, face=fm)
    out = {"passes": verdict["passes"], "issues": verdict["issues"],
           "values": verdict["values"], "region": verdict["region"],
           "used_face": fm is not None,
           "thresholds": {"min_long_side": bc.MIN_LONG_SIDE,
                          "eye_sharp_min": bc.EYE_SHARP_MIN, "noise_max": bc.NOISE_MAX},
           "normalization": {"long_side": bc.NORM_LONG_SIDE, "only_downscale": True},
           **ref.describe()}
    out["provider"] = ctx.provider()
    if not verdict["passes"]:
        out["action"] = "建议重拍/换图"          # 算法给的确定判决，不是「判不出来」
    return out


# ── 4. 出片前体检（取景 + 清晰度，一次抠图）────────────────────────────────
def preflight(ctx, input: dict) -> dict:
    """一次给出「头高/留白是否在参考带内」与「清晰度三类硬失败」。

    取景走 `head_geom`，**不再调用 RetinaFace**：后者权重授权链不成立，且这里只需要
    发顶、下巴、中轴三个量。抠图 alpha 在这里只用于量头，不落产物句柄（`compose` 会
    自己再抠一次，实测 0.2s，比多存一份 alpha 更省心）。

    判定是**建议**不是门禁：取景不合格只提示「可一键修正」，清晰度不合格只提示重拍；
    两者都不否决出图（店主裁定：预检宁可漏判也不误杀）。
    """
    from kernel.engine.idphoto import blur_check as bc
    from kernel.engine.idphoto import head_geom
    from kernel.engine.idphoto import swap_bg as sb

    ref = ctx.image_from(input)
    model = str(input.get("model") or MODEL_DEFAULT)
    target = _trap_system_exit(sb.parse_size, str(input.get("size") or "keep"))

    alpha = _alpha_for(ref, model)
    head = head_geom.measure(ref.rgb, alpha)
    source = framing_math.source_framing(head, ref.rgb.shape[1], ref.rgb.shape[0])

    if source is not None:
        verdict = framing_math.judge(source)
        framing = {
            "known": True,
            "passes": verdict["passes"],
            "issues": verdict["issues"],
            "band": verdict["band"],
            "correct": verdict["correct"],
            "note": None,
            "source": framing_math.head_out(source),
        }
        scale = framing_math.correction_scale(source, target)
        if scale is not None and scale > framing_math.CORRECTION_SOFT_SCALE:
            framing["note"] = (
                f"修正要把头部放大 {scale:.1f} 倍，画面会偏软：原图头部只有 "
                f"{source['head_px']:.0f}px，建议换一张更大的原图。")
        used_head = head is not None and head.get("n") == 1 and head.get("lm") is not None
    else:
        framing = {
            "known": False,
            "passes": None,
            "issues": [],
            "band": {"head": list(framing_math.HEAD_BAND),
                     "top": list(framing_math.TOP_BAND)},
            "correct": None,
            "note": None,
            "source": {"found": False},
            "text": "没认出头部轮廓，出图按常规人像比例；取景请人工看一眼",
        }
        used_head = False

    blur = bc.assess(ref.rgb, face=head if used_head else None)
    out = {
        "framing": framing,
        "head": framing_math.head_out(source),
        "blur": {"passes": blur["passes"], "issues": blur["issues"],
                 "values": blur["values"], "region": blur["region"],
                 "used_head": used_head},
        "reference": framing_math.reference_out(),
        "target_size": list(target) if target else None,
        **ref.describe(),
    }
    out["provider"] = ctx.provider()
    if not blur["passes"]:
        out["action"] = "建议重拍/换图"
    return out


# ── 4.5 取景母版 ───────────────────────────────────────────────────────────
def prepare(ctx, input: dict) -> dict:
    """一次抠像 → 全分辨率透明前景 + 头部几何，供页面实时手动取景。

    与 `compose` 的分工：`compose` 是「参数进去、成品出来」，每次调用都重跑抠像；
    手动缩放/平移/旋转如果每拖一下都调它，3000×4000 的图一次要 4 秒（2026-10-18 实测）。
    这里把最贵的那步只做一次，返回**未裁切、带 alpha 的 PNG 母版**和源图头高/留白，
    页面在母版上实时裁切，导出时再按目标像素合成。背景由页面填，所以换底也不用重跑抠像。
    """
    from PIL import Image

    from kernel.engine.idphoto import blur_check as bc
    from kernel.engine.idphoto import head_geom
    from kernel.engine.idphoto import swap_bg as sb

    ref = ctx.image_from(input)
    model = str(input.get("model") or MODEL_DEFAULT)
    post = bool(input.get("post"))
    shrink = int(_num(input.get("shrink"), 1, name="shrink", lo=0, hi=8))
    dpi = int(_num(input.get("dpi"), 300, name="dpi", lo=72, hi=1200))
    target = _trap_system_exit(sb.parse_size, str(input.get("size") or "keep"))

    # 人像检测前置（2026-11-07）：先确认图里有人脸，再跑昂贵的抠图。
    # 此前 prepare 对任何上传图都直接抠图，风景/文档也会被抠出一块「人像」。
    # 门禁只在 YuNet 权重在位时生效；缺权重按硬约束降级（不门禁、保持旧行为），
    # 不因装机缺东西把整条流程堵死。检不到脸 = 算法判不出来（algorithm 域），
    # 产品动作是「换一张人像照」，不是报错重启。
    if paths.weight_path(head_geom.YUNET_WEIGHT, "idphoto") is not None:
        if not head_geom.detect_faces(ref.rgb):
            raise KernelError(
                "PERSON_NOT_FOUND",
                "未检测到人像，请重新上传。证件照需要一张清晰的正脸人像照片，"
                "请换一张本人正面照，或重新拍一张再上传。",
                retryable=False,
                details={"reason": "person_not_found", **ref.describe()})

    _require_weight(model)
    fg, alpha, old_bg, bbox = _extract_foreground(ref, model=model, post=post, shrink=shrink)

    head = head_geom.measure(ref.rgb, alpha)
    source = framing_math.source_framing(head, ref.rgb.shape[1], ref.rgb.shape[0])
    rgba = np.dstack([fg, (np.clip(alpha, 0, 1) * 255).astype(np.uint8)])
    dst = _tmp_path(".png")
    try:
        Image.fromarray(rgba, "RGBA").save(dst, format="PNG", compress_level=3,
                                           dpi=(dpi, dpi))
    except Exception as ex:                        # noqa: BLE001
        dst.unlink(missing_ok=True)
        raise KernelError("INTERNAL_ERROR", f"母版写出失败：{type(ex).__name__}: {ex}") from ex

    if source is not None:
        verdict = framing_math.judge(source)
        scale = framing_math.correction_scale(source, target)
        note = None
        if scale is not None and scale > framing_math.CORRECTION_SOFT_SCALE:
            note = (f"修正要把头部放大 {scale:.1f} 倍，画面会偏软：原图头部只有 "
                    f"{source['head_px']:.0f}px，建议换一张更大的原图。")
        framing = {
            "known": True,
            "passes": verdict["passes"],
            "issues": verdict["issues"],
            "band": verdict["band"],
            "correct": verdict["correct"],
            "note": note,
            "source": framing_math.head_out(source),
        }
    else:
        framing = {
            "known": False,
            "passes": None,
            "issues": [],
            "band": {"head": list(framing_math.HEAD_BAND),
                     "top": list(framing_math.TOP_BAND)},
            "correct": None,
            "note": None,
            "source": {"found": False},
            "text": "没认出头部轮廓，按人像比例给初始取景；请在预览里手动调",
        }

    used_head = head is not None and head.get("n") == 1 and head.get("lm") is not None
    blur = bc.assess(ref.rgb, face=head if used_head else None)
    out = {
        "image": ctx.put_artifact(dst, filename="idphoto-master.png",
                                  mime="image/png", module="idphoto"),
        "framing": framing,
        "head": framing_math.head_out(source),
        "blur": {"passes": blur["passes"], "issues": blur["issues"],
                 "values": blur["values"], "region": blur["region"],
                 "used_head": used_head},
        "reference": framing_math.reference_out(),
        "target_size": list(target) if target else None,
        "bbox": list(bbox),
        "person_h": int(bbox[3] - bbox[1]),
        "old_bg": tuple(int(v) for v in old_bg),
        "dpi": dpi,
        **ref.describe(),
    }
    out["provider"] = ctx.provider()
    return out


# ── 5. 换底 ────────────────────────────────────────────────────────────────
def swap_bg(ctx, input: dict) -> dict:
    """抠像 → 边缘精修 → 取景 → 换底（纯色/渐变/透明）。参数表与 engine CLI 同名同默认值。"""
    from kernel.engine.idphoto import swap_bg as sb

    ref = ctx.image_from(input)
    model = str(input.get("model") or MODEL_DEFAULT)
    grad = str(input.get("grad") or "none")
    if grad not in ("none", "vertical", "radial"):
        raise KernelError("BAD_REQUEST",
                          f"grad 只能是 none/vertical/radial，收到 {grad!r}", retryable=False)
    # 参数**先**校验、权重**后**校验：请求本身拼错了就该说拼错了，
    # 不要让一个打错的 color 顶着 WEIGHT_MISSING 回去，把店员的排障方向整个带偏。
    color_label = str(input.get("color") or "white")
    transparent = bool(input.get("transparent"))
    opts = sb.Options(
        bg=_trap_system_exit(sb.parse_color, color_label),
        bg2=_trap_system_exit(sb.parse_color, input["color2"]) if input.get("color2") else None,
        grad=grad,
        size=_trap_system_exit(sb.parse_size, str(input.get("size") or "keep")),
        fill=_num(input.get("fill"), 0.72, name="fill", lo=0.2, hi=0.98),
        headroom=_num(input.get("headroom"), 0.10, name="headroom", lo=0.0, hi=0.6),
        shrink=int(_num(input.get("shrink"), 1, name="shrink", lo=0, hi=8)),
        post=bool(input.get("post")), transparent=transparent,
        dpi=int(_num(input.get("dpi"), 300, name="dpi", lo=72, hi=1200)),
        model=model, color_label=color_label)
    _require_weight(model)

    from PIL import Image
    fg, alpha, old_bg, bbox = _extract_foreground(ref, model=model, post=opts.post, shrink=opts.shrink)
    if opts.size:
        fg, alpha = sb.frame_arrays(fg, alpha, bbox, opts.size, opts.fill, opts.headroom)
    if opts.transparent:
        out_img = Image.fromarray(
            np.dstack([fg, (np.clip(alpha, 0, 1) * 255).astype(np.uint8)]), "RGBA")
    else:
        bg = sb.make_bg(alpha.shape[0], alpha.shape[1], opts.bg, opts.bg2, opts.grad)
        out_img = Image.fromarray(sb.over(fg, alpha, bg), "RGB")

    info = {
        "old_bg": old_bg,
        "person_h": int(bbox[3] - bbox[1]),
        "bbox": bbox,
    }

    ext = ".png" if opts.transparent else ".jpg"
    dst = _tmp_path(ext)
    try:
        sb.save_result(out_img, dst, opts, str(ref.stored.get("filename") or ""))
    except Exception as ex:                        # noqa: BLE001
        dst.unlink(missing_ok=True)
        raise KernelError("INTERNAL_ERROR", f"成品写出失败：{type(ex).__name__}: {ex}") from ex
    out = {"image": ctx.put_artifact(dst, filename=f"idphoto{opts.ext}",
                                    mime="image/png" if opts.transparent else "image/jpeg",
                                    module="idphoto"),
           "background": opts.bg_desc, "size": list(opts.size) if opts.size else "keep",
           "dpi": opts.dpi, "model": model, "old_bg": info["old_bg"],
           "person_h": info["person_h"], "bbox": list(info["bbox"]),
           "lossless_source": True, **ref.describe()}
    out["provider"] = ctx.provider()
    return out


# ── 6. 按取景标尺出片（自然 / 一键修正 / 无人像降级）────────────────────────
def compose(ctx, input: dict) -> dict:
    """抠像 → 反解前景 → **按头高/留白取景** → 换底。

    与 `swap_bg` 的差别只在取景框怎么定：`swap_bg` 按人像包围盒高度（fill=0.72），
    头会随肩膀/衣服一起被缩；这里按 `head_geom` 量到的头高反推取景框，
    传 `head_ratio`/`top_margin` 就是「一键修正」，不传则保持源图的头高/留白。

    认不出头时退回 `swap_bg` 的人像包围盒取景（mode=fallback），并把
    `framing.known=false` 如实带回去 —— 不拿一个猜出来的头框冒充合格。
    """
    from PIL import Image

    from kernel.engine.idphoto import head_geom
    from kernel.engine.idphoto import swap_bg as sb

    ref = ctx.image_from(input)
    model = str(input.get("model") or MODEL_DEFAULT)
    grad = str(input.get("grad") or "none")
    if grad not in ("none", "vertical", "radial"):
        raise KernelError("BAD_REQUEST",
                          f"grad 只能是 none/vertical/radial，收到 {grad!r}", retryable=False)
    target = _trap_system_exit(sb.parse_size, str(input.get("size") or "keep"))
    if target is None:
        raise KernelError("BAD_REQUEST",
                          "出片要给一个目标尺寸（例如 480x640 或 一寸），不能是 keep；"
                          "取景标尺需要一个确定的画幅", retryable=False)
    color_label = str(input.get("color") or "white")
    transparent = bool(input.get("transparent"))
    opts = sb.Options(
        bg=_trap_system_exit(sb.parse_color, color_label),
        bg2=_trap_system_exit(sb.parse_color, input["color2"]) if input.get("color2") else None,
        grad=grad, size=target,
        fill=_num(input.get("fill"), 0.72, name="fill", lo=0.2, hi=0.98),
        headroom=_num(input.get("headroom"), 0.10, name="headroom", lo=0.0, hi=0.6),
        shrink=int(_num(input.get("shrink"), 1, name="shrink", lo=0, hi=8)),
        post=bool(input.get("post")), transparent=transparent,
        dpi=int(_num(input.get("dpi"), 300, name="dpi", lo=72, hi=1200)),
        model=model, color_label=color_label)
    head_ratio = _num(input.get("head_ratio"), None, name="头部占比", lo=0.2, hi=0.7)
    top_margin = _num(input.get("top_margin"), None, name="头顶留白", lo=-0.02, hi=0.35)

    fg, alpha, old_bg, bbox = _extract_foreground(ref, model=model, post=opts.post, shrink=opts.shrink)
    head = head_geom.measure(ref.rgb, alpha)
    source = framing_math.source_framing(head, ref.rgb.shape[1], ref.rgb.shape[0])
    if source is not None:
        mode = "target" if (head_ratio is not None or top_margin is not None) else "natural"
        rect = framing_math.frame_rect(source, target, head_ratio, top_margin)
        fw, fh = int(round(rect["frame_w"])), int(round(rect["frame_h"]))
        ox, oy = int(round(rect["ox"])), int(round(rect["oy"]))
        fg = sb._frame_plane(fg, fw, fh, ox, oy, target, Image.BICUBIC)
        alpha = np.clip(sb._frame_plane(alpha, fw, fh, ox, oy, target, Image.BILINEAR),
                        0.0, 1.0)
    else:
        mode = "fallback"
        rect = None
        fg, alpha = sb.frame_arrays(fg, alpha, bbox, target, opts.fill, opts.headroom)

    if opts.transparent:
        out_img = Image.fromarray(
            np.dstack([fg, (np.clip(alpha, 0, 1) * 255).astype(np.uint8)]), "RGBA")
    else:
        bg = sb.make_bg(alpha.shape[0], alpha.shape[1], opts.bg, opts.bg2, opts.grad)
        out_img = Image.fromarray(sb.over(fg, alpha, bg), "RGB")

    dst = _tmp_path(opts.ext)
    try:
        sb.save_result(out_img, dst, opts, str(ref.stored.get("filename") or ""))
    except Exception as ex:                        # noqa: BLE001
        dst.unlink(missing_ok=True)
        raise KernelError("INTERNAL_ERROR", f"成品写出失败：{type(ex).__name__}: {ex}") from ex

    if source is not None:
        framing = {
            "mode": mode,
            "known": True,
            "source": framing_math.head_out(source),
            "result": framing_math.result_framing(rect),
            "judgement": framing_math.judge(source),
            "requested": {"head_ratio": head_ratio, "top_margin": top_margin},
            "reference": framing_math.reference_out(),
        }
    else:
        framing = {
            "mode": "fallback",
            "known": False,
            "source": {"found": False},
            "result": None,
            "judgement": None,
            "requested": {"head_ratio": head_ratio, "top_margin": top_margin},
            "reference": framing_math.reference_out(),
            "text": "没认出头部轮廓，按常规人像比例出图",
        }

    out = {"image": ctx.put_artifact(dst, filename=f"idphoto{opts.ext}",
                                    mime="image/png" if opts.transparent else "image/jpeg",
                                    module="idphoto"),
           "background": opts.bg_desc, "size": list(target), "dpi": opts.dpi,
           "model": model, "old_bg": tuple(int(v) for v in old_bg),
           "person_h": int(bbox[3] - bbox[1]), "bbox": list(bbox),
           "framing": framing, **ref.describe()}
    out["provider"] = ctx.provider()
    return out


# ── 7. 按目标文件大小重编码 ────────────────────────────────────────────────
# 门店返工量最大的一条其实不是「拍得糊」，是**报名系统按文件大小把文件退回**
# （店员原话：「上传说不能超过 50KB」）。这一条动不了 engine（见模块 docstring），
# 于是做成流水线之后独立的一步：输入 = 一条已经出好的图（换底成品或任意一张成图），
# 输出 = 重新编码后的另一条句柄。
#
# 三条口径写死在这里：
#   1. **默认像素一动不动**（`keep_px` 默认 true）。报名系统除了体积还查尺寸，
#      偷偷缩小正是那句「无法在保持 295×413px 的前提下满足 50KB」存在的理由 ——
#      我们宁可回一句做不到的话，也不交一张被尺寸判回来的图。
#   2. 质量档天花板取 `shared.imageio.JPEG_QUALITY`（95，与换底那一步同源）；
#      只有「文件太小也会被退回」这种要往**大里**够的场合才临时放到 100。
#   3. 探测与成图走**同一个编码器**：报出去的 bytes 就是文件真实字节数，
#      店员在自己电脑上量出来必须对得上，不许有两套数。
Q_CEILING = int(imageio.JPEG_QUALITY)          # 95
Q_PUSH_CEILING = 100                           # 仅在下限够不着时才往上探
Q_MIN = 1
MAX_PROBES = 16                                # 1–100 二分 7 档就够，余量给降尺寸那几趟
DOWNSCALE_STEPS = (0.90, 0.80, 0.70, 0.60, 0.50, 0.42, 0.35, 0.28)
MIN_LONG_SIDE_AFTER_SCALE = 240                # 再小就不是证件照了，这条轴到此为止
KB = 1024


def _kb(value, *, which: str, limit_kb: int):
    """KB → 字节。null / 缺席 = 这一头不限；非数字、0、负数、超过单件体积上限都当场拒。
    文案里**不出现参数名**（合同 §14.1：界面可见的字符串不得带内部标识）。"""
    if value is None:
        return None
    try:
        n = float(value)
    except (TypeError, ValueError):
        raise KernelError("BAD_REQUEST", f"{which}要一个数字，单位 KB，收到 {value!r}",
                          retryable=False) from None
    if n != n or n in (float("inf"), float("-inf")):
        raise KernelError("BAD_REQUEST", f"{which}要一个正常的数字，单位 KB", retryable=False)
    if n <= 0:
        raise KernelError("BAD_REQUEST", f"{which}要大于 0，单位 KB", retryable=False)
    if n > limit_kb:
        raise KernelError(
            "BAD_REQUEST",
            f"{which} {n:g}KB 太大：这台机器一次最多收 {limit_kb // 1024}MB 的图，"
            "请把要求改小一点再试", retryable=False, details={"limit_kb": limit_kb})
    return int(round(n * KB))


def _keep_px_flag(value) -> bool:
    """「是否保持像素尺寸」。JSON 里 true/false 是真布尔，但脚本与表单常传 "false" 字符串 ——
    直接 `bool("false")` 会把「放开尺寸」读成「保持尺寸」（或反过来），这是会**静默改变
    成品尺寸**的错，所以这里只认明确的几种写法，别的当场拒。"""
    if value is None:
        return True
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        text = value.strip().lower()
        if text in ("1", "true", "yes", "y", "on", "keep"):
            return True
        if text in ("0", "false", "no", "n", "off", "scale"):
            return False
    if isinstance(value, (int, float)) and not isinstance(value, bool) and value in (0, 1):
        return bool(value)
    raise KernelError("BAD_REQUEST", "是否保持像素尺寸要的是「勾上 / 不勾」这两种，"
                      f"收到 {value!r}", retryable=False)


def _flatten_alpha(path, arr: np.ndarray) -> np.ndarray:
    """带透明通道的源（透明底成品）按**白底**铺平。
    `imageio.open_image` 统一转 RGB，透明区底下那层是什么颜色就露什么颜色，常见是黑底 ——
    一张黑底证件照就这样出去了。要交的文件本来就是 JPG（没有透明这一说），所以显式铺白。"""
    from PIL import Image

    try:
        with Image.open(path) as im:
            if "A" not in im.getbands():
                return arr
            alpha = im.getchannel("A")
            if alpha.getextrema()[0] >= 255:          # 全不透明：等于没有透明区
                return arr
            flat = Image.new("RGBA", im.size, (255, 255, 255, 255))
            out = np.asarray(Image.alpha_composite(flat, im.convert("RGBA")).convert("RGB"),
                             dtype=np.uint8)
    except Exception:                                 # noqa: BLE001 - 铺不平就按原样继续
        return arr
    return out if out.shape == arr.shape else arr     # 尺寸口径不一致（解码时缩过/转过）就别动


def _dpi_of(ref) -> int:
    """写进文件的点数跟着**源文件**走：这一步只重压，不重新声明一张图是多少点数。
    源文件没带点数才退回店里惯用的 300。"""
    dpi = ref.result.source_dpi
    for v in (dpi[0] if dpi else 0, dpi[1] if dpi else 0):
        if v and v > 0:
            return int(round(v))
    return imageio.TARGET_DPI


def _encode_jpeg(arr: np.ndarray, quality: int, dpi: int) -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.fromarray(np.asarray(arr, dtype=np.uint8)).save(
        buf, format="JPEG", quality=int(quality), dpi=(dpi, dpi), optimize=True)
    return buf.getvalue()


def _in_range(size: int, min_b, max_b) -> bool:
    return (max_b is None or size <= max_b) and (min_b is None or size >= min_b)


class _Probe:
    """质量轴上的搜索。同一份像素 + 同一个质量档只编一次码，编过的字节留着直接落盘，
    所以「探测到的大小」与「给出的文件大小」天然是同一个数。"""

    def __init__(self, dpi: int):
        self.dpi = dpi
        self.cache: dict[tuple[int, int, int], bytes] = {}
        self.attempts = 0

    def encode(self, arr: np.ndarray, quality: int) -> bytes:
        h, w = arr.shape[:2]
        key = (w, h, int(quality))
        data = self.cache.get(key)
        if data is None:
            data = _encode_jpeg(arr, quality, self.dpi)
            self.cache[key] = data
            self.attempts += 1
        return data

    def size(self, arr: np.ndarray, quality: int) -> int:
        return len(self.encode(arr, quality))

    def best_under(self, arr: np.ndarray, cap: int, ceiling: int):
        """固定像素下**不超过 cap** 的最高一档。连最低档都进不去 → None（不许偷偷缩）。"""
        if self.size(arr, ceiling) <= cap:
            return ceiling
        if self.size(arr, Q_MIN) > cap:
            return None
        lo, hi = Q_MIN, ceiling
        while hi - lo > 1 and self.attempts < MAX_PROBES:
            mid = (lo + hi) // 2
            if self.size(arr, mid) <= cap:
                lo = mid
            else:
                hi = mid
        return lo

    def smallest_over(self, arr: np.ndarray, floor: int, low: int, ceiling: int):
        """固定像素下**不低于 floor** 的最低一档（文件太小也会被退回的场合）。
        天花板都不够 → None：这时唯一的出路是换一张更大的原图，**不是把像素放大**。"""
        if self.size(arr, ceiling) < floor:
            return None
        if self.size(arr, low) >= floor:
            return low
        lo, hi = low, ceiling
        while hi - lo > 1 and self.attempts < MAX_PROBES:
            mid = (lo + hi) // 2
            if self.size(arr, mid) >= floor:
                hi = mid
            else:
                lo = mid
        return hi

    def attempt(self, arr: np.ndarray, min_b, max_b):
        """在这份像素上给出最理想的一档，返回 (数组, 质量, 字节数)。"""
        if max_b is not None:
            q = self.best_under(arr, max_b, Q_CEILING)
            if q is None:                        # 压不进也要把最接近上限的那一档给出去
                q = Q_MIN
        else:
            q = Q_CEILING
            if min_b is not None and self.size(arr, q) < min_b:
                up = self.smallest_over(arr, min_b, q, Q_PUSH_CEILING)
                q = up if up is not None else Q_PUSH_CEILING
        return arr, q, self.size(arr, q)


def _fit_note(*, min_b, max_b, size, src_wh, out_wh, scaled, keep_px) -> str | None:
    """给店员看的一句话。**合格且没动尺寸就回 None**（没什么要解释的别啰嗦）。
    可见文案里不许出现内部标识（§14.1）：不写参数名、不写能力名、不写裁定号。"""
    def kb(b):
        return f"{b / KB:g}KB" if b is not None else ""
    px = f"{out_wh[0]}×{out_wh[1]} 像素"
    src_px = f"{src_wh[0]}×{src_wh[1]} 像素"
    if _in_range(size, min_b, max_b):
        # 压进去了，但尺寸是被放开那一档降下来的：这一点必须说，报名系统多半也查尺寸。
        if scaled:
            return (f"为了压进{kb(max_b)}，尺寸从{src_px}降到了{px}。"
                    "报名系统一般也会核对像素尺寸，这一版能不能过由它说了算；"
                    "要按原尺寸交，请勾回「保持像素尺寸」再出一版。")
        return None
    # 到这里一定不合格，而 `min < max` 在入口已经锁死，所以「超上限」与「不到下限」
    # 必有其一、只有一：两条分支就是全部情况，不需要第三条兜底。
    if max_b is not None and size > max_b:
        how = "保持像素尺寸不动" if keep_px else f"已经一路降到{px}"
        return (f"没能在{how}的前提下把文件压进{kb(max_b)}以内：这一版{size / KB:.1f}KB，"
                f"是{src_px}这张图能给出的最小一档。要么把大小要求放宽一点，"
                "要么在出图那一步就把尺寸改小；不会为了凑数偷偷把照片缩掉。")
    both = f"在上限{kb(max_b)}以内" if max_b is not None else ""
    return (f"这一版{size / KB:.1f}KB，达不到「不小于{kb(min_b)}」的要求："
            f"{src_px}这张图{both}压到最高质量也只有这么大。文件偏小一般是原图本身就不够大，"
            "建议换一张更大的原图重出（把像素放大只会更糊，不会更清楚）。")


def fit_size(ctx, input: dict) -> dict:
    """`toolbox.idphoto.fit_size@1`：把一条已经出好的图重压到目标文件大小。

    搜索=质量轴二分（`Q_MIN`…`Q_CEILING`，只有下限够不着才探到 100）；
    只有 `keep_px` 明确放开时才走等比降尺寸台阶。进不了区间 → `satisfied:false` + 人话
    `note`，并把最接近要求的那一档照样给出去：**不偷偷缩图，也不偷偷超上限**。
    """
    ref = ctx.image_from(input)
    limit_kb = int(ctx.staging.max_bytes // KB)
    max_b = _kb(input.get("max_kb"), which="文件大小上限", limit_kb=limit_kb)
    min_b = _kb(input.get("min_kb"), which="文件大小下限", limit_kb=limit_kb)
    keep_px = _keep_px_flag(input.get("keep_px"))
    if max_b is None and min_b is None:
        raise KernelError("BAD_REQUEST",
                          "没提大小要求：要么给上限（不超过多少 KB），要么给下限"
                          "（不小于多少 KB），两个都给就是区间；什么都不填就不用压这一版",
                          retryable=False)
    if max_b is not None and min_b is not None and min_b >= max_b:
        raise KernelError("BAD_REQUEST",
                          f"大小要求里下限（{min_b / KB:g}KB）不能不低于上限（{max_b / KB:g}KB），"
                          "这个区间里没有文件放得进去", retryable=False)

    src_wh = (ref.result.width, ref.result.height)
    arr = _flatten_alpha(ref.path, ref.rgb)
    probe = _Probe(dpi=_dpi_of(ref))
    out_arr, quality, size = probe.attempt(arr, min_b, max_b)

    # 放开尺寸才允许走第二条轴；从大到小一档一档试，落进区间就停。
    if not _in_range(size, min_b, max_b) and not keep_px and max_b is not None:
        for step in DOWNSCALE_STEPS:
            target_ls = int(round(ref.result.long_side * step))
            if target_ls < MIN_LONG_SIDE_AFTER_SCALE:
                break
            small = imageio.downscale_to(arr, target_ls)      # 只缩不放（imageio 的口径）
            if small.shape[:2] == arr.shape[:2]:
                continue
            out_arr, quality, size = probe.attempt(small, min_b, max_b)
            if _in_range(size, min_b, max_b):
                break

    out_wh = (int(out_arr.shape[1]), int(out_arr.shape[0]))
    scaled = out_wh != src_wh
    satisfied = _in_range(size, min_b, max_b)
    note = _fit_note(min_b=min_b, max_b=max_b, size=size, src_wh=src_wh, out_wh=out_wh,
                     scaled=scaled, keep_px=keep_px)

    data = probe.encode(out_arr, quality)          # 与探测同一个编码器：bytes 就是文件真实字节
    if len(data) > ctx.staging.max_bytes:
        raise KernelError("PAYLOAD_TOO_LARGE",
                          f"这一版成品 {len(data) / 1048576:.1f}MB，超过这台机器一次能收的 "
                          f"{ctx.staging.max_bytes // 1048576}MB，请先在出图那一步把尺寸改小",
                          retryable=True, details={"bytes": len(data),
                                                   "limit": ctx.staging.max_bytes})
    dst = _tmp_path(".jpg")
    try:
        dst.write_bytes(data)
        handle = ctx.put_artifact(dst, filename=f"证件照-{out_wh[0]}x{out_wh[1]}"
                                                f"-{int(round(size / KB))}KB.jpg",
                                  mime="image/jpeg", module="idphoto")
    except KernelError:
        dst.unlink(missing_ok=True)
        raise
    except Exception as ex:                        # noqa: BLE001
        dst.unlink(missing_ok=True)
        raise KernelError("INTERNAL_ERROR", f"成品写出失败：{type(ex).__name__}: {ex}") from ex

    # `ref.describe()` 里的 width/height/format 是**源图**的回显，必须放在**前面**：
    # 它要是盖上去，界面就会把 600×800 的原图当成一张 540×720 的成品（同 `ImageRef.describe`
    # 里 `source_image` 改名避开撞键是同一件事）。成品口径以本函数这几个键为准。
    out = {**ref.describe(),
           "result": handle, "bytes": int(handle["bytes"]), "quality": int(quality),
           "attempts": int(probe.attempts),
           "target": {"max_kb": None if max_b is None else round(max_b / KB, 3),
                      "min_kb": None if min_b is None else round(min_b / KB, 3),
                      "keep_px": keep_px, "width": src_wh[0], "height": src_wh[1]},
           "satisfied": bool(satisfied), "note": note,
           "width": out_wh[0], "height": out_wh[1], "scaled_px": bool(scaled),
           "source_bytes": int(ref.stored.get("bytes") or 0),
           "source_size": list(src_wh), "format": "jpeg", "dpi": probe.dpi}
    out["provider"] = ctx.provider()
    if not satisfied:
        ctx.warn("NEEDS_REVIEW", note or "这一版没落进要求的大小里，请人工确认后再交",
                 bytes=size, satisfied=False)
    return out


# ── 注册 ───────────────────────────────────────────────────────────────────
def _onnx_session(path: Path, expected_sha: str | None):
    """按**内容指纹**缓存 ONNX 会话。模型由用户安装，跑之前对一次 SHA256。

    指纹是「首尾 64KB + 体积」，不是 mtime：mtime 可以 touch、可以伪造，旧实现
    一旦命中就跳过复核，等于把「推理前必验」的承诺交给了时间戳。
    """
    try:
        key = model_registry.weight_fingerprint(path)
    except OSError as ex:
        raise KernelError("WEIGHT_MISSING", f"模型文件读不到：{ex}", retryable=False) from ex
    if key not in _ONNX_VERIFIED:
        if expected_sha:
            actual = model_registry.sha256_file(path)
            if actual.lower() != str(expected_sha).lower():
                raise KernelError("WEIGHT_MISSING",
                                  "模型文件 SHA256 与安装记录不一致，已拒绝运行；"
                                  "到「设置 → 本地模型」卸载后重装。", retryable=False,
                                  details={"expectedSha256": expected_sha, "actualSha256": actual})
        _ONNX_VERIFIED.add(key)
    with _ONNX_LOCK:
        sess = _ONNX_SESSIONS.get(key)
        if sess is None:
            try:
                import onnxruntime as ort
            except ImportError as ex:
                raise KernelError(
                    "DEPENDENCY_MISSING",
                    "当前内核没有 onnxruntime，无法运行本地模型；请重新安装带运行时的版本。",
                    retryable=False) from ex
            try:
                sess = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
            except Exception as ex:  # noqa: BLE001 - 第三方模型报错原文要留给用户
                raise KernelError(
                    "BAD_REQUEST",
                    f"模型加载失败：{type(ex).__name__}: {str(ex)[:300]}。"
                    "请确认安装的是单文件 .onnx，且与模型目录记录的是同一份文件。",
                    retryable=False) from ex
            _ONNX_SESSIONS[key] = sess
        return sess


def upscale(ctx, input: dict) -> dict:
    """`toolbox.idphoto.upscale@1`：用用户安装的 ONNX 模型做整图高清重绘。

    BYOM 边界：这里**不下载、不内置**权重；模型必须先在「设置 → 本地模型」安装并通过
    catalog 的 SHA256 校验。x2 的 SceneWorks 模型内部有一次 pixel-unshuffle，
    宽/高为奇数会直接崩（实测 295×413 报 Reshape 错），所以入口统一补到偶数、
    跑完再裁回原尺寸的整数倍。
    """
    model_id = input.get("model")
    if not isinstance(model_id, str) or not model_id.strip():
        raise KernelError("BAD_REQUEST",
                          "input 里要带 `model` = 本地模型库安装的模型 id", retryable=False)
    try:
        outscale = int(input.get("outscale", 2))
    except (TypeError, ValueError):
        outscale = 0
    if outscale not in (2, 4):
        raise KernelError("BAD_REQUEST", "outscale 只支持 2 或 4", retryable=False)

    record = model_registry.resolve(model_id.strip())
    if record.get("runtime") != "onnx":
        raise KernelError("BAD_REQUEST",
                          f"{record.get('name') or model_id} 不是 ONNX 运行时；"
                          "当前高清重绘只接了 ONNX。", retryable=False)
    if record.get("task") != "upscale":
        raise KernelError("BAD_REQUEST",
                          f"{record.get('name') or model_id} 的任务是 {record.get('task')}，"
                          "不是放大；请换一个 upscale 模型。", retryable=False)
    files = record.get("files") or []
    if len(files) != 1:
        raise KernelError("BAD_REQUEST", "高清重绘只接受单文件 ONNX 模型", retryable=False)
    path = Path(record["filePaths"][0])
    expected_sha = files[0].get("sha256")
    session = _onnx_session(path, expected_sha)

    ref = ctx.image_from(input)
    arr = np.asarray(ref.rgb)
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise KernelError("BAD_REQUEST", "模型入口只接受 RGB 图片", retryable=False)
    h, w = arr.shape[:2]
    from PIL import Image
    # 抠像母版带 alpha：重绘 RGB 的同时保留透明通道，透明区先垫中性灰再跑模型。
    alpha = np.ones((h, w), np.float32)
    try:
        with Image.open(ref.path) as im:
            rgba = im.convert("RGBA")
            if rgba.size != (w, h):
                rgba = rgba.resize((w, h), Image.Resampling.LANCZOS)
            alpha = np.asarray(rgba.getchannel("A"), dtype=np.float32) / 255.0
    except Exception:  # noqa: BLE001 — 普通 JPEG 没有 alpha，按全不透明处理
        alpha = np.ones((h, w), np.float32)
    flat = arr.astype(np.float32) / 255.0 * alpha[..., None] + (1.0 - alpha[..., None]) * 0.5
    pad_h = (2 - h % 2) % 2
    pad_w = (2 - w % 2) % 2
    padded = np.pad(flat, ((0, pad_h), (0, pad_w), (0, 0)), mode="edge")
    inp = np.transpose(padded, (2, 0, 1))[None, ...]
    t0 = time.perf_counter()
    try:
        input_name = session.get_inputs()[0].name
        out = session.run(None, {input_name: inp})[0]
    except Exception as ex:  # noqa: BLE001
        raise KernelError(
            "BAD_REQUEST",
            f"模型没有跑通：{type(ex).__name__}: {str(ex)[:300]}。"
            "如果是自定义模型，请确认输入是 RGB NCHW、输出是同布局的放大图。",
            retryable=False) from ex
    inference_ms = (time.perf_counter() - t0) * 1000
    if not isinstance(out, np.ndarray) or out.ndim != 4 or out.shape[1] < 3:
        raise KernelError("BAD_REQUEST", "模型输出不是 NCHW 三通道图", retryable=False)
    out = np.clip(out[0, :3], 0, 1)
    out = np.transpose(out, (1, 2, 0))
    oh, ow = out.shape[:2]
    sy = oh / padded.shape[0]
    sx = ow / padded.shape[1]
    # 补边也会被模型放大：先裁回原图的有效区域，再按请求倍数缩放。
    oh = max(1, min(oh, int(round(h * sy))))
    ow = max(1, min(ow, int(round(w * sx))))
    out = out[:oh, :ow]
    target_w, target_h = int(round(w * outscale)), int(round(h * outscale))
    if (ow, oh) != (target_w, target_h):
        out = np.asarray(Image.fromarray((out * 255).round().astype(np.uint8))
                         .resize((target_w, target_h), Image.Resampling.LANCZOS)).astype(np.float32) / 255.0
    alpha_img = Image.fromarray((alpha * 255).round().clip(0, 255).astype(np.uint8), "L")
    if alpha_img.size != (target_w, target_h):
        alpha_img = alpha_img.resize((target_w, target_h), Image.Resampling.LANCZOS)
    alpha_out = np.asarray(alpha_img, dtype=np.float32) / 255.0
    rgba = np.dstack([out, alpha_out])
    tmp = _tmp_path(".png")
    Image.fromarray((rgba * 255).round().clip(0, 255).astype(np.uint8), "RGBA").save(tmp, "PNG")
    artifact = ctx.put_artifact(tmp, filename=f"idphoto-upscale-{target_w}x{target_h}.png",
                                mime="image/png", module="idphoto")
    return {
        "image": artifact,
        "model": {"id": record["id"], "name": record.get("name"),
                  "license": record.get("license"),
                  "commercialUse": record.get("commercialUse"),
                  "custom": bool(record.get("custom"))},
        "width": target_w, "height": target_h, "outscale": outscale,
        "source": ref.describe(),
        "timings": {"inference_ms": round(inference_ms, 1)},
        "note": "整图高清重绘；原图、模型与结果都在本机，未上传。",
    }


def register(reg: Registry) -> None:
    reg.add(name="toolbox.idphoto.detect_face", version="1", module="idphoto",
            title="人脸度量（YuNet 框 + 5 关键点）", handler=detect_face,
            weights=("face_detection_yunet_2023mar.onnx",),
            input={"image": "sha256:<64hex>（POST /api/images 的句柄）"},
            note="取景标尺与模糊预检共用同一份 YuNet；engine 的旧 RetinaFace 实现"
                 "只留作冻结基线，能力层不再调用")
    reg.add(name="toolbox.idphoto.matting", version="1", module="idphoto",
            title="抠图出 alpha", handler=matting,
            # 权重**不在这里静态声明**：`model` 是入参（modnet / birefnet-general-lite / …），
            # 登记表按默认值去查会给出与本次请求无关的「缺哪个」。缺哪份权重由 handler 里的
            # `_require_weight(model)` 判，错误码同样是 WEIGHT_MISSING + put_it_at。
            weights=(),
            input={"image": "句柄", "model": "modnet(默认)|birefnet-general-lite",
                   "post": "bool，闭运算/填洞，边缘更干净"},
            note="非默认 model 的权重在调用时逐个校验，缺了就 WEIGHT_MISSING，"
                 "绝不放行让 rembg 去 HuggingFace 下载（§7 外发红线）")
    reg.add(name="toolbox.idphoto.blur_check", version="1", module="idphoto",
            title="模糊预检（三类硬失败，不评分）", handler=blur_check,
            weights=(),
            input={"image": "句柄", "use_face": "bool，默认 true；缺 YuNet 自动降级"},
            note="阈值/归一长边 1024 只缩不放都取自 engine 原样，一个数字没动")
    reg.add(name="toolbox.idphoto.preflight", version="1", module="idphoto",
            title="出片前体检（取景头高/留白 + 清晰度）", handler=preflight,
            weights=(),
            input={"image": "句柄", "model": "modnet(默认)", "size": "目标尺寸，可选；用来估算修正放大倍数"},
            note="取景标尺走 head_geom（MODNet alpha 取头顶 + YuNet 人脸框底边取下巴），"
                 "已不再依赖 retinaface；参考带是店内实测归纳，不是公告硬指标。判定只提示，不否决出图；"
                 "前端已改走 prepare + 浏览器端合成，本能力保留供 CLI/兼容调用")
    reg.add(name="toolbox.idphoto.prepare", version="1", module="idphoto",
            title="取景母版（全分辨率透明前景 + 头部几何）", handler=prepare,
            weights=(),
            input={"image": "句柄", "model": "modnet(默认)|birefnet-general-lite",
                   "post": "bool，抠图后闭运算/填洞", "shrink": "1",
                   "dpi": "300（只写进母版元数据）", "size": "可选目标尺寸，用来估算修正放大倍数"},
            note="抠像只跑一次：返回未裁切 RGBA PNG 母版 + 源图头高/留白/清晰度。"
                 "页面在母版上实时缩放/平移/旋转，导出时按目标像素合成；换底不再重跑抠像")
    reg.add(name="toolbox.idphoto.swap_bg", version="1", module="idphoto",
            title="换底色（纯色/渐变/透明底）", handler=swap_bg,
            weights=(),
            input={"image": "句柄", "color": "red/white/blue/darkblue/darkred/gray 或 #RRGGBB",
                   "color2": "渐变第二色", "grad": "none|vertical|radial",
                   "size": "keep|一寸|二寸|小二|大一寸|宽x高", "fill": "0.72",
                   "headroom": "0.10", "shrink": "1", "post": "false",
                   "transparent": "false", "dpi": "300", "model": "modnet"},
            note="反解前景 + 先取景再合成，都是 engine 原函数；"
                 "前端已改走 prepare + 浏览器端合成，本能力保留供 CLI/兼容调用")
    reg.add(name="toolbox.idphoto.compose", version="1", module="idphoto",
            title="按头高/留白取景出片（自然 / 一键修正 / 降级）", handler=compose,
            weights=(),
            input={"image": "句柄", "color": "red/white/blue/darkblue/darkred/gray 或 #RRGGBB",
                   "grad": "none|vertical|radial", "size": "必填，480x640 或 一寸",
                   "head_ratio": "可选，成品头高 ÷ 画面高；不传＝保持源图比例",
                   "top_margin": "可选，头顶留白 ÷ 画面高；不传＝保持源图比例",
                   "dpi": "300", "shrink": "1", "model": "modnet",
                   "fill": "0.72（仅认不出头时降级用）", "headroom": "0.10（仅降级用）"},
            note="取景框按 head_geom（MODNet 头顶 + YuNet 下巴）量到的头高反推，左右按中轴居中；"
                 "传 head_ratio/top_margin 即一键修正。认不出头时退回人像包围盒取景，"
                 "framing.known=false 如实带回。engine 的 matting/unmix/frame/over 原函数未改；"
                 "前端已改走 prepare + 浏览器端合成，本能力保留供 CLI/兼容调用")
    # 版本形态跟着本模块在册的七条走 `@1`（imagefix 那组用 `@1.0` 是它自己的选择）：
    # 同一个 name 在页面上只对应一个版本串，别在 idphoto 里造出第三种写法。
    reg.add(name="toolbox.idphoto.upscale", version="1", module="idphoto",
            title="本地模型高清重绘（ONNX / BYOM）", handler=upscale, weights=(),
            input={"image": "句柄", "model": "设置 → 本地模型里安装的模型 id",
                   "outscale": "2|4，默认 2"},
            note="内核不内置、不下载权重；模型由用户自己安装并在 entry 校验 SHA256。"
                 "当前只接单文件 ONNX；奇数尺寸自动补齐后裁回整数倍")
    reg.add(name="toolbox.idphoto.fit_size", version="1", module="idphoto",
            title="按目标文件大小重压（上限 / 下限 / 区间）", handler=fit_size, weights=(),
            input={"image": "句柄（换底成品或任意一张已经出好的图）",
                   "max_kb": "上限 KB，可为 null", "min_kb": "下限 KB，可为 null；两个都给＝区间",
                   "keep_px": "true（默认）＝像素尺寸一动不动"},
            note="不碰 engine：它是流水线之后的一步，只重新编码。质量在 1–95 之间二分"
                 "（够不着下限才临时探到 100），`keep_px` 为假时才按 0.90→0.28 的等比台阶"
                 "降尺寸（长边不低于 240px，走 imageio.downscale_to 的只缩不放）。"
                 "进不了区间回 satisfied:false + 人话 note，并照样给出最接近要求的那一档："
                 "既不偷偷缩图，也不偷偷超上限。探测与成图同一个编码器，bytes 就是文件真实字节")


def _tmp_path(suffix: str) -> Path:
    """能力产物的中间文件：只落系统临时目录，写完即由 `Context.put_artifact` 转成
    内容寻址对象并删除。**不落仓库、不落 exe 旁** —— 成品里可能有真人照片。"""
    import os
    fd, name = tempfile.mkstemp(prefix="anttoolbox-out-", suffix=suffix)
    os.close(fd)                       # 只要名字，句柄留着会挡住后面的写入语义
    return Path(name)
