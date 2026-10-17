"""证件照四条能力 —— 把 `kernel/engine/idphoto/` 的算法本体包成 `name@version` 可调用面。

**engine 一行都不改**（它在 `v9-algo-freeze` 上刚做完逐位零回归验证，改了基线就白测）。
这一层只做四件事：句柄换像素、参数校验与归一、把异常映射成带域错误码、产物落暂存回句柄。

四条能力的 provider 都是 cpu 档（合同 D-2：证件照默认 cpu 把回归锁死，
独显要调用方**显式**点名）；engine 内部本来就写死 CPUExecutionProvider，
`prefer` 参数在这里只影响 `/api/status` 的探测回显，不会偷偷改算法档 —— 这一点在
`Context.provider()` 的 `engine_note` 里如实带着，别让界面以为切了 GPU。
"""

import tempfile
from pathlib import Path

import numpy as np

from kernel.api.errors import KernelError
from kernel.capabilities.registry import Registry
from kernel.shared import inference, paths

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


# ── 1. 人脸度量 ────────────────────────────────────────────────────────────
def detect_face(ctx, input: dict) -> dict:
    """RetinaFace 出脸框 + 5 关键点 + 取景指标。检不到脸 = **判不出来**，不是程序坏了。"""
    from kernel.engine.idphoto import face as face_mod

    ref = ctx.image_from(input)
    faces = face_mod.detect_faces(ref.rgb)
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
    data["primary"] = _round_metrics(face_mod.measure(ref.rgb))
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

    判定走 `assess()` 原样，阈值一个不碰。没有 retinaface 权重时退回中心区判定 ——
    这是 engine 自己支持的降级（`blur_check.py` 不带 `--face` 就是这个行为），
    但**必须让界面看见**：所以发一条 WEIGHT_MISSING 警告，而不是静默换个判据。
    """
    from kernel.engine.idphoto import blur_check as bc
    from kernel.engine.idphoto import face as face_mod

    ref = ctx.image_from(input)
    want_face = input.get("use_face") is not False
    fm = None
    if want_face:
        if paths.weight_path("retinaface-resnet50.onnx", "idphoto") is None:
            ctx.warn("WEIGHT_MISSING",
                     "缺 retinaface-resnet50.onnx，眼区判定用不了，已退回中心区判定"
                     "（判据更松，可能漏掉轻度偏软的照片）。补档位置："
                     f"{' 或  '.join([str(p) for p in paths.weight_candidates('retinaface-resnet50.onnx', 'idphoto')][:2])}")
        else:
            fm = face_mod.measure(ref.rgb)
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


# ── 4. 换底 ────────────────────────────────────────────────────────────────
def swap_bg(ctx, input: dict) -> dict:
    """抠像 → 反解前景 → 取景 → 换底（纯色/渐变/透明）。参数表与 engine CLI 同名同默认值。"""
    from kernel.engine.idphoto import matting as matting_mod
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
    im = Image.fromarray(ref.rgb)
    try:
        out_img, info = sb.process_image(im, matting_mod.get_runner(model), opts)
    except KernelError:
        raise
    except inference.WeightMissing as ex:          # 加载期掉链子（rembg 档的目录里没有文件）
        raise KernelError.from_exception(ex) from ex
    except RuntimeError as ex:                     # engine 的「没检测到人像」
        raise KernelError("NEEDS_REVIEW",
                          f"{ex} —— 换底给不出可信人像，转人工确认或换一张，"
                          "内核不会硬裁一个取景框出来", retryable=False) from ex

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


# ── 注册 ───────────────────────────────────────────────────────────────────
def register(reg: Registry) -> None:
    reg.add(name="toolbox.idphoto.detect_face", version="1", module="idphoto",
            title="人脸度量（RetinaFace 框 + 5 关键点）", handler=detect_face,
            weights=("retinaface-resnet50.onnx",),
            input={"image": "sha256:<64hex>（POST /api/images 的句柄）"},
            note="engine 本体 kernel/engine/idphoto/face.py，未改动")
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
            input={"image": "句柄", "use_face": "bool，默认 true；缺 retinaface 自动降级"},
            note="阈值/归一长边 1024 只缩不放都取自 engine 原样，一个数字没动")
    reg.add(name="toolbox.idphoto.swap_bg", version="1", module="idphoto",
            title="换底色（纯色/渐变/透明底）", handler=swap_bg,
            weights=(),
            input={"image": "句柄", "color": "red/white/blue/darkblue/darkred/gray 或 #RRGGBB",
                   "color2": "渐变第二色", "grad": "none|vertical|radial",
                   "size": "keep|一寸|二寸|小二|大一寸|宽x高", "fill": "0.72",
                   "headroom": "0.10", "shrink": "1", "post": "false",
                   "transparent": "false", "dpi": "300", "model": "modnet"},
            note="反解前景 + 先取景再合成，都是 engine 原函数")


def _tmp_path(suffix: str) -> Path:
    """能力产物的中间文件：只落系统临时目录，写完即由 `Context.put_artifact` 转成
    内容寻址对象并删除。**不落仓库、不落 exe 旁** —— 成品里可能有真人照片。"""
    import os
    fd, name = tempfile.mkstemp(prefix="anttoolbox-out-", suffix=suffix)
    os.close(fd)                       # 只要名字，句柄留着会挡住后面的写入语义
    return Path(name)
