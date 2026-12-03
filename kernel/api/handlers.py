"""三个端点的业务面：`GET /api/status` / `POST /api/images` / `POST /api/v1/tasks`。

路径与字段名对齐 `web/src/lib/kernel-client.ts`（它先写好，这里实现对端）：
`DEV_STATUS_PATH` / `DEV_UPLOAD_PATH` / `DEV_TASK_PATH` 三条，任务体 `{capability, input}`。

**这个模块不 import HTTP**：`kernel/api/server.py` 负责收发字节，这里只做「请求内容 →
报告/信封」。好处是 `/api/status` 的应答形状可以被 pytest 直接断言，也方便 M4 宿主
走进程内调用而不必真起一次 HTTP。
"""

import platform
import sys
import time

from kernel.api import KERNEL_API_ROUTES, cors, errors, staging as staging_mod
from kernel.api.errors import KernelError
from kernel.shared import KERNEL_VERSION, imageio, inference, paths


def status_report(prefer: str | None = None, *, serving: dict | None = None,
                  staging: "staging_mod.Staging | None" = None) -> dict:
    """合同 §4.3：内核版本、各能力域的权重就绪（**缺哪个、该放哪儿**）、
    provider 探测结果与是否发生降级。**这条函数不许抛异常** —— 状态端点挂了，
    页面就只剩「连不上内核」，把「装机没配全」这种可修的状变成不可修的谜。
    """
    problems: list[str] = []
    weights: list[dict] = []
    missing: list[dict] = []
    inference_status: dict = {}
    formats: dict = {}
    layout: dict = {}
    # 能力表**先**加载：imagefix 的权重清单是在装配 capability 时登记进
    # `shared.paths.EXPECTED_WEIGHTS` 的（geometry 明写这个副作用归装配方），
    # 顺序反过来会让 `/api/status` 这一次回答「imagefix 无期望权重」、下一次又报有。
    capabilities = []
    try:
        from kernel.capabilities import REGISTRY
        capabilities = [c.describe() for c in REGISTRY.list()]
    except Exception as ex:  # noqa: BLE001
        problems.append(f"能力表加载失败：{type(ex).__name__}: {ex}")
    try:
        weights = paths.weights_status()
        missing = [r for r in weights if not r["ready"] and not r["optional"]]
    except Exception as ex:  # noqa: BLE001
        problems.append(f"weights_status 失败：{type(ex).__name__}: {ex}")
    try:
        inference_status = inference.status(prefer)
    except Exception as ex:  # noqa: BLE001
        problems.append(f"provider 探测失败：{type(ex).__name__}: {ex}")
        inference_status = {"plan": ProviderFallbackProbe.unavailable(prefer).describe()}
    try:
        formats = imageio.available_backends()
        # §F1 要求支持 JPEG/PNG/HEIC/PDF。PDF 依赖(pypdfium2)随包，缺了才是真 problem；
        # HEIC 因 pillow-heif 二进制包是 GPLv2、有再分发合规风险，**有意不随包**（D-3），
        # 缺它不是故障，只是一条已知能力缺口 —— 放进 image_formats 的 note 里说明，
        # 不塞进 problems（否则界面会把「按设计不提供」误报成「内核坏了」）。
        if not formats.get("pdf"):
            problems.append("PDF 读不了：缺 pypdfium2（应在 requirements.txt 直接依赖、随包分发）")
    except Exception as ex:  # noqa: BLE001
        problems.append(f"格式探测失败：{type(ex).__name__}: {ex}")
    try:
        layout = paths.describe()
    except Exception as ex:  # noqa: BLE001
        problems.append(f"位置探测失败：{type(ex).__name__}: {ex}")

    try:
        algo = algo_const_check()
    except Exception as ex:  # noqa: BLE001
        algo = {"ok": False, "error": f"{type(ex).__name__}: {ex}", "mismatches": []}
    for miss in algo.get("mismatches", []):
        problems.append(f"算法常量与源码不一致（陈旧字节码）：{miss['module']}.{miss['name']}")

    try:
        provenance_report = provenance_check()
    except Exception as ex:  # noqa: BLE001
        # 连核对本身都挂了（目录权限、磁盘不可读）也要变成一条 problems：
        # 只把异常吞进一个 `error` 字段，界面看见的就是「一切正常」。
        problems.append(f"权重溯源核对失败：{type(ex).__name__}: {ex}")
        provenance_report = {"ok": False, "error": f"{type(ex).__name__}: {ex}", "problems": []}
    for p in provenance_report.get("problems", []):
        problems.append(p)

    # 下面三项原先裸在 return 字典里：任何一处抛异常都会让 /api/status 整份 500，
    # 与文件头「这条函数不许抛异常」相违（畸形 ANTTOOLBOX_ALLOW_ORIGINS 曾让
    # cors.describe() 抛 ValueError）。统一降成一条 problems，报告照常回。
    try:
        cors_report = cors.describe()
    except Exception as ex:  # noqa: BLE001
        problems.append(f"来源策略探测失败：{type(ex).__name__}: {ex}")
        cors_report = {"policy": "loopback-only",
                       "error": f"{type(ex).__name__}: {ex}"}
    try:
        weight_dirs = _weight_dirs()
    except Exception as ex:  # noqa: BLE001
        problems.append(f"权重目录探测失败：{type(ex).__name__}: {ex}")
        weight_dirs = {}
    try:
        staging_info = (staging.info() if staging else
                        {"root": str(staging_mod.default_root()), "serving_default": True})
    except Exception as ex:  # noqa: BLE001
        problems.append(f"暂存区探测失败：{type(ex).__name__}: {ex}")
        staging_info = {"root": str(staging_mod.default_root()), "serving_default": True,
                        "error": f"{type(ex).__name__}: {ex}"}

    plan = (inference_status.get("plan") or {})
    return {
        "ok": not problems,
        # ok 只表达「内核自检没报故障」（兼容既有消费方）；必装权重缺失属于
        # 「装机没配全」——不是故障，但也不能算齐活，由 ready 单独如实回答。
        "ready": not problems and not missing,
        "kernel": {"version": KERNEL_VERSION, "python": sys.version.split()[0],
                   "machine": platform.platform(), "frozen": paths.IS_FROZEN,
                   "process": "anttoolbox-kernel"},
        "serving": serving or {"host": "127.0.0.1", "port": 26791, "loopback_only": True},
        "cors": cors_report,
        "weights": weights,
        "missing": missing,
        "weight_dirs": weight_dirs,
        "weight_provenance": provenance_report,
        "algo_freeze": algo,
        "inference": {"plan": plan, "default_prefer": inference.DEFAULT_PREFER,
                      "env_override": inference_status.get("env_override"),
                      "sessions_cached": len(inference_status.get("sessions_cached") or [])},
        "provider_fell_back": bool(plan.get("fell_back")),
        "capabilities": capabilities,
        "capability_count": {"ready": sum(1 for c in capabilities if c["state"] == "ready"),
                             "partial": sum(1 for c in capabilities if c["state"] == "partial"),
                             "not_implemented": sum(1 for c in capabilities
                                                    if c["state"] == "not_implemented")},
        "image_formats": {**formats,
                          "notes": {
                              "pdf": "随包（pypdfium2, BSD-3）" if formats.get("pdf")
                                     else "缺依赖，需安装 pypdfium2",
                              "heif": "读不了：pillow-heif 为 GPLv2 二进制包，按 D-3 有意不随包；"
                                      "用户可自行安装，或让家长改存 JPG",
                          }},
        "staging": staging_info,
        "layout": layout,
        "ui_free": _ui_free(),
        "offline": {"outbound_allowed": False,
                    "blocked_cloud_providers": sorted(inference.CLOUD_PROVIDERS),
                    "note": "产品路径不得有任何外发模型请求（§7）；本机 github/HF 直连不通也不影响"
                            " status 与证件照能力"},
        "error_codes": {code: errors.domain_of(code) for code in sorted(errors.ERROR_DOMAIN)},
        "routes": list(KERNEL_API_ROUTES),
        "problems": problems,
        "checked_at": time.time(),
    }


class ProviderFallbackProbe:
    """`inference.status()` 内部已经层层兜底；这里只给它一个「连探测都挂了」的兜底对象，
    让 status 的 `plan` 字段永远在，页面不会因为少一个键而渲染失败。"""

    @staticmethod
    def unavailable(prefer):
        msg = ("推理后端探测本身失败，已按「无可用 provider」上报；"
               "依赖模型的这次调用不可用，内核继续跑")
        return inference.ProviderPlan(
            prefer=prefer or inference.DEFAULT_PREFER, tier="none", chosen=(),
            fell_back=True, reasons=(msg,), downgrades=(msg,))


def _ui_free() -> dict:
    banned = [m for m in ("PySide6", "PyQt5", "PyQt6", "tkinter", "wx")
              if m in getattr(sys, "modules", {})]
    return {"ok": not banned, "loaded": banned}


def _weight_dirs() -> dict:
    """每个模块目录里**实际在盘上**的文件。

    为什么需要这一栏：`EXPECTED_WEIGHTS` 是「我们期望有什么」，盘上有什么是另一件事
    （手工补档、半途中断、遗留旧权重都会让两者不一样）。状态端点要说的是「盘上有什么」，
    不是「我以为该有什么」；`weight_provenance` 那一栏再把每份文件对到它的溯源旁证上。
    """
    out = {}
    for m in paths.MODULES:
        d = paths.models_dir(m)
        files = []
        if d.is_dir():
            for f in sorted(d.iterdir()):
                if f.is_file() and f.suffix.lower() in (".onnx", ".tflite", ".pkl", ".pt", ".bin"):
                    files.append({"name": f.name, "mib": round(f.stat().st_size / 1048576, 1)})
        out[m] = {"dir": str(d), "files": files,
                  "expected": [w for w, _ in paths.EXPECTED_WEIGHTS.get(m, [])]}
    return out


def algo_const_check() -> dict:
    """源码里的算法常量 vs **进程里实际生效的值**（抓陈旧字节码）。

    起因是实测撞到的真事：`kernel/engine/idphoto/__pycache__/blur_check.cpython-312.pyc`
    里的 `EYE_SHARP_MIN` 是 150.0，而源码是 160.0 —— 因为有人改完阈值又改回来，
    两次改动落在**同一秒**且 `150.0`/`160.0` 字节数相同，CPython 的 pyc 有效性判据
    （mtime + size）当场被骗过。这种不一致不会让任何「读源码」的判据报警
    （`只搬不改` 比对的是源文件文本、`check_algo_baseline` 重跑的是同一份陈旧 pyc），
    却会静默改变判定阈值 —— 直接打在「证件照零回归」这条验收线上。
    内核不为此去动 `engine/**`：这里只做**如实上报**，清缓存由主线一条命令解决。
    """
    import ast
    import importlib

    modules = ["kernel.engine.idphoto.blur_check", "kernel.engine.idphoto.face",
               "kernel.engine.idphoto.matting", "kernel.engine.idphoto.swap_bg"]
    mismatches = []
    checked = []
    for modname in modules:
        try:
            mod = importlib.import_module(modname)
            src_path = getattr(mod, "__file__", None)
            if not src_path:
                continue
            tree = ast.parse(open(src_path, encoding="utf-8").read())
        except Exception as ex:  # noqa: BLE001 - 检查本身挂了不算算法的问题
            mismatches.append({"module": modname, "name": None,
                               "why": f"读不出来：{type(ex).__name__}: {ex}"})
            continue
        names = 0
        cachefile = importlib.util.cache_from_source(src_path)
        for node in tree.body:
            if not isinstance(node, ast.Assign):
                continue
            for target in node.targets:
                if not (isinstance(target, ast.Name) and target.id.isupper()):
                    continue
                try:
                    literal = ast.literal_eval(node.value)
                except (ValueError, TypeError):
                    continue
                if isinstance(literal, bool) or not isinstance(literal, (int, float)):
                    continue
                names += 1
                live = getattr(mod, target.id, "<缺席>")
                if isinstance(live, (int, float)) and not isinstance(live, bool) \
                        and float(live) == float(literal):
                    continue
                mismatches.append({"module": modname.split(".")[-1], "name": target.id,
                                   "in_source": literal, "in_process": live,
                                   "pyc": str(cachefile),
                                   "why": "进程里生效的不是源码这份值；`只搬不改` 与基线工具都"
                                          "看不见这个差，因为它们比对的是源文件文本"})
        checked.append({"module": modname.split(".")[-1], "numeric_constants": names})
    return {"ok": not mismatches, "checked": checked, "mismatches": mismatches,
            "why": "比对「源码顶层数字常量」与「进程里生效值」，抓 __pycache__ 落后于源码的假回归",
            "fix_if_mismatch": "删掉 kernel/**/__pycache__ 后重启内核（不要改 engine 源码）"}


def provenance_check() -> dict:
    """权重溯源旁证（§8.1 第 4 条）：**盘上每份权重旁边必须有一份 `.provenance.json`，
    且里面的 `onnxSha256` 等于文件本体**。

    为什么值得进状态端点：这条路线的代价是「权重外置、换档不用重打包」，
    代价的另一面就是「这台机器上这份 onnx 从哪儿来、许可是什么」要当场答得出来。
    证件照那条线上 RVM 的「只有 GPL-3.0、权重无单独授权」最后是**下架不发** ——
    这类问题在装机当场看见比在法务邮件里看见便宜得多。机制与陈旧字节码那条同构：
    只如实上报，不抛异常。
    """
    from kernel.shared import provenance
    return provenance.check()


# ── POST /api/images ────────────────────────────────────────────────────────
def upload(store: "staging_mod.Staging", body: bytes, content_type: str) -> dict:
    """multipart "file" → 落暂存 → 回 `ImageHandle`。**只回引用，不回像素**。"""
    from kernel.api import multipart

    envelope_cap = store.max_bytes + staging_mod.MULTIPART_OVERHEAD_BYTES
    if len(body) > envelope_cap:
        raise KernelError("PAYLOAD_TOO_LARGE",
                          f"整个请求体 {len(body) / 1048576:.1f}MiB 超过单件上限 "
                          f"{store.max_bytes // 1048576}MiB（含 multipart 封套余量）", retryable=True,
                          details={"bytes": len(body), "limit": envelope_cap})
    parts, problems = multipart.parse(body, content_type,
                                      max_part_bytes=store.max_bytes)
    # 单件超限要回 413 + 可执行的建议，而不是「没收到文件」这种 400 误导。
    oversized = [p for p in problems if p.startswith(multipart.OVERSIZE_PROBLEM_PREFIX)]
    if oversized:
        raise KernelError("PAYLOAD_TOO_LARGE",
                          f"单个文件超过上限 {store.max_bytes // 1048576}MiB：请压缩后再传"
                          "（A4@300dpi 建议 JPEG q90），不要把它切成两半传进来",
                          retryable=True,
                          details={"limit": store.max_bytes, "problems": problems})
    file_parts = [p for p in parts if p.is_file and p.name == "file"]
    if not file_parts:
        file_parts = [p for p in parts if p.is_file]
    if not file_parts:
        raise KernelError(
            "BAD_REQUEST",
            "没收到文件。页面请 `FormData.append('file', blob)` 后 POST 到 /api/images；"
            f"解析到的片段：{[p.name for p in parts] or '（无）'}"
            + (f"；问题：{'; '.join(problems)}" if problems else ""),
            retryable=False, details={"problems": problems})
    part = file_parts[0]
    module = next((p.data.decode("utf-8", "replace") for p in parts
                   if p.name == "module" and not p.is_file), None)
    if module not in (None, "", "idphoto", "imagefix", "batch", "print"):
        raise KernelError("BAD_REQUEST",
                          f"module 只认 idphoto / imagefix / batch / print，收到 {module!r}", retryable=False)

    stored = store.put(part.data, filename=part.filename or "upload.bin",
                       mime=part.content_type or "application/octet-stream",
                       module=module or None, kind=staging_mod.KIND_SOURCE,
                       describe=_describe_safely)
    handle = stored.as_handle()
    handle["previewUrl"] = handle.get("previewUrl") or _preview(store, stored)
    # 顶层就是 ImageHandle（kernel-client 用 `uploaded.data.id`），额外两个键给人排查。
    out = {**handle,
           "accepted": {"formats": sorted(imageio.SUPPORTED_IMAGES) + sorted(imageio.HEIF_EXTS),
                        "heif_backend": formats_heif()},
           "note": "能力调用只带这个 id；原图已在暂存区另存副本，源文件不受影响"}
    if not imageio.supports(part.filename or "upload.jpg"):
        out["warning"] = [errors.warn(
            "IMAGE_UNREADABLE",
            f"扩展名 {stored.path.suffix or '（无）'} 不在 imageio 支持表里，"
            "后续能力调用可能读不出来；支持 JPEG/PNG/BMP/TIFF/WEBP"
            f"（HEIC 需要 pillow-heif：{'已装' if formats_heif() else '未装'}）")]
    return out


# ── 本地模型库（BYOM：只登记元数据，用户自己安装权重）────────────────────────

def models_report() -> dict:
    from kernel.shared import model_registry
    return model_registry.report()


def install_model(body: bytes, content_type: str) -> dict:
    from kernel.api import multipart
    from kernel.shared import model_registry

    parts, problems = multipart.parse(body, content_type,
                                      max_part_bytes=model_registry.MAX_MODEL_BYTES)
    file_parts = [p for p in parts if p.is_file and p.name == "file"]
    if not file_parts:
        raise KernelError(
            "BAD_REQUEST",
            "没收到模型文件。请用 multipart/form-data，文件字段名 `file`；"
            f"解析到的片段：{[p.name for p in parts] or '（无）'}"
            + (f"；问题：{'; '.join(problems)}" if problems else ""),
            retryable=False, details={"problems": problems})
    part = file_parts[0]
    fields = {p.name: p.data.decode("utf-8", "replace")
              for p in parts if not p.is_file and p.name}
    model_id = (fields.get("modelId") or "").strip()
    if model_id and model_id != "custom":
        return model_registry.install_catalog(model_id, part.filename or "model.onnx", part.data)
    scale = fields.get("scale") or "2"
    try:
        scale_i = int(scale)
    except ValueError:
        scale_i = 2
    return model_registry.install_custom(
        fields.get("name") or "自定义模型",
        part.filename or "model.onnx",
        part.data,
        scale=scale_i,
        task=fields.get("task") or "upscale",
        license_id=fields.get("license") or "",
        source_url=fields.get("sourceUrl") or "",
        source_note=fields.get("sourceNote") or "",
        license_note=fields.get("licenseNote") or "",
        commercial_confirmed=fields.get("commercialConfirmed") or "",
    )


def remove_model(payload: dict) -> dict:
    from kernel.shared import model_registry
    if not isinstance(payload, dict):
        raise KernelError("BAD_REQUEST", "删除模型要发 JSON 对象 {id}", retryable=False)
    model_id = payload.get("id")
    if not isinstance(model_id, str) or not model_id.strip():
        raise KernelError("BAD_REQUEST", "删除模型缺少 id", retryable=False)
    return model_registry.remove(model_id.strip())


def _describe_safely(path):
    """给暂存补宽高等回显；读不出来只回空 dict（**上传本身不该因为元信息失败**，
    真正的「这张图读不了」交给后续能力调用去报，那时才有 ImageReadError 的域）。"""
    from kernel.capabilities.context import describe_header
    return describe_header(path)


def _preview(store, stored):
    from kernel.capabilities.context import preview_data_url
    return preview_data_url(stored.path)


def formats_heif() -> bool:
    try:
        return bool(imageio.available_backends().get("heif"))
    except Exception:  # noqa: BLE001
        return False


# ── POST /api/v1/tasks ──────────────────────────────────────────────────────
def run_task(store: "staging_mod.Staging", payload: dict, *, prefer: str | None = None,
             request_id: str = "") -> dict:
    """`{capability: "name@version", input: {...}}` → 分发 → 信封。

    业务失败（缺权重 / 判不出来 / 门禁拦截 / 未实现）**也是 HTTP 200 + ok:false**，
    理由见 `kernel/api/__init__.py` 第 3 条。
    """
    from kernel.capabilities import REGISTRY
    from kernel.capabilities.context import Context

    if not isinstance(payload, dict):
        raise KernelError("BAD_REQUEST", "任务体必须是一个 JSON 对象 "
                          "（{\"capability\": \"name@1\", \"input\": {...}}）", retryable=False)
    ref = payload.get("capability")
    if not isinstance(ref, str) or not ref.strip():
        raise KernelError("BAD_REQUEST",
                          f"缺少 capability（要 `name@version` 形态），收到 {ref!r}",
                          retryable=False,
                          details={"registered": [c.ref for c in REGISTRY.list()]})
    ctx = Context(staging=store, prefer=payload.get("prefer") or prefer,
                  request_id=request_id)
    started = time.time()
    data, resolved = REGISTRY.invoke(ref, payload.get("input"), ctx)
    data = dict(data)
    data.setdefault("capability", ref)
    data["resolved_capability"] = resolved
    data["warnings"] = list(ctx.warnings)
    data["elapsed_ms"] = round((time.time() - started) * 1000, 1)
    return data
