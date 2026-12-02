"""本地模型库：只登记元数据，权重由用户从模型页面下载后在本机安装。

三条边界（这是 BYOM 壳的底线，不是可选优化）：

1. **不内置、不镜像权重**。仓库里只有 `catalog.json`（来源、许可、SHA256、大小），
   安装动作由用户在本机选文件完成。
2. **安装前校验大小与 SHA256**。推荐模型按 catalog 的指纹核对；不一致直接拒装，
   不允许“先装进去再跑跑看”。
3. **用户模型目录与内核自带权重分开**。自带权重在 `kernel/models/<module>/`，
   用户模型在 `kernel/models/user/<id>/`（打包态/只读时退回可写目录），
   两者都不进版本库。用户模型目录里的 `model.json` 是唯一真源，文件缺失按 broken 报。

模型运行时（onnx/pytorch）不在本模块：这里只管“安装态/路径”，
`kernel/capabilities/idphoto.py` 的 upscale 能力负责加载与推理。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import threading
import time
from pathlib import Path
from urllib.parse import urlparse

from kernel.api.errors import KernelError
from kernel.shared import inference, paths

MAX_MODEL_BYTES = 512 * 1024 * 1024
ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,80}$")
_SAFE_NAME_RE = re.compile(r"^[^/\\\x00]+$")
_LOCK = threading.Lock()
DEWARP_ADAPTER = "uvdoc-grid-v1"
COMMERCIAL_LICENSES = frozenset({
    "MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0", "commercial-written",
})


def _safe_source_url(value: str) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    try:
        parsed = urlparse(text)
        valid = parsed.scheme in ("http", "https") and bool(parsed.netloc) and not parsed.username
    except ValueError:
        valid = False
    return text if valid else ""


def catalog_path() -> Path:
    return paths.MODELS_ROOT / "catalog.json"


def user_root(*, create: bool = False) -> Path:
    """用户模型目录。优先 `models/user`；装进只读目录时退回可写位置。"""
    target = paths.MODELS_ROOT / "user"
    try:
        if create:
            target.mkdir(parents=True, exist_ok=True)
        return target
    except OSError:
        fallback = paths.writable_dir() / "models"
        if create:
            fallback.mkdir(parents=True, exist_ok=True)
        return fallback


def _load_catalog(path: Path | None = None) -> tuple[dict, str | None]:
    p = Path(path or catalog_path())
    try:
        data = json.loads(p.read_text("utf-8"))
    except FileNotFoundError:
        return {"version": 1, "models": []}, f"模型目录不存在：{p}"
    except (OSError, ValueError) as ex:
        return {"version": 1, "models": []}, f"模型目录读不出来：{type(ex).__name__}: {ex}"
    if not isinstance(data, dict) or not isinstance(data.get("models"), list):
        return {"version": 1, "models": []}, "模型目录格式不对：缺少 models 数组"
    return data, None


def _safe_id(model_id: str) -> str:
    if not isinstance(model_id, str) or not ID_RE.match(model_id):
        raise KernelError("BAD_REQUEST", f"模型 id 不合法：{model_id!r}", retryable=False)
    return model_id


def _safe_filename(name: str) -> str:
    text = str(name or "").strip()
    if not text or len(text) > 180 or not _SAFE_NAME_RE.match(text) or text in (".", ".."):
        raise KernelError("BAD_REQUEST", f"模型文件名不合法：{name!r}", retryable=False)
    return text


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _read_model_json(dir_: Path) -> dict | None:
    p = dir_ / "model.json"
    try:
        data = json.loads(p.read_text("utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _model_file_path(dir_: Path, entry: dict) -> Path:
    name = _safe_filename(str(entry.get("name") or ""))
    path = dir_ / name
    try:
        path.resolve().relative_to(dir_.resolve())
    except (ValueError, OSError):
        raise KernelError("WEIGHT_MISSING", "模型文件路径不合法，请卸载后重新安装", retryable=False) from None
    return path


def _file_status(dir_: Path, entry: dict) -> dict:
    name = str(entry.get("name") or "")
    try:
        path = _model_file_path(dir_, entry)
        present = path.is_file()
        actual = path.stat().st_size if present else None
    except KernelError:
        present, actual = False, None
    expected = entry.get("bytes")
    return {
        "name": name,
        "bytes": expected,
        "actualBytes": actual,
        "sha256": entry.get("sha256"),
        "present": present and (expected is None or actual == expected),
    }


def _public(record: dict, dir_: Path) -> dict:
    files = [_file_status(dir_, f) for f in record.get("files", []) if isinstance(f, dict)]
    ready = bool(files) and all(f["present"] for f in files)
    total = sum(int(f.get("bytes") or 0) for f in files)
    return {
        "id": record.get("id"),
        "name": record.get("name"),
        "task": record.get("task"),
        "runtime": record.get("runtime"),
        "scale": record.get("scale"),
        "adapter": record.get("adapter") or "",
        "inputSize": record.get("inputSize"),
        "license": record.get("license"),
        "licenseNote": record.get("licenseNote"),
        "commercialUse": record.get("commercialUse"),
        "licenseConfirmedAt": record.get("licenseConfirmedAt"),
        "sourceUrl": _safe_source_url(str(record.get("sourceUrl") or "")),
        "sourceNote": str(record.get("sourceNote") or "")[:500],
        "mirrorUrl": _safe_source_url(str(record.get("mirrorUrl") or "")),
        "notes": record.get("notes"),
        "warning": record.get("warning") or "",
        "custom": bool(record.get("custom")),
        "recommended": bool(record.get("recommended")),
        "installedAt": record.get("installedAt"),
        "bytes": total,
        "files": files,
        "status": "ready" if ready else "broken",
    }


def scan_installed() -> list[dict]:
    root = user_root(create=False)
    out: list[dict] = []
    if not root.is_dir():
        return out
    for d in sorted(root.iterdir(), key=lambda x: x.name.lower()):
        if not d.is_dir() or not ID_RE.match(d.name):
            continue
        rec = _read_model_json(d)
        if not rec:
            continue
        rec["id"] = rec.get("id") or d.name
        if rec["id"] != d.name:
            continue
        out.append(_public(rec, d))
    return out


def installed_path_for(filename: str) -> Path | None:
    """按文件名在**已安装模型**里找路径；找不到返回 None，不抛异常。

    给装机自检（`paths.weights_status`）兜这一层：按 id 分目录的安装件不在
    `weight_candidates` 的扁平链里，不查它就会同时出现「界面上已经装好」和
    「状态端点说这个权重不在」两个相反结论。
    """
    stem = str(filename or "").strip().lower()
    if not stem:
        return None
    root = user_root(create=False)
    for record in scan_installed():
        for entry in record.get("files") or []:
            if str(entry.get("name") or "").lower() != stem:
                continue
            candidate = root / str(record.get("id") or "") / stem
            if candidate.is_file():
                return candidate
    return None


def report(catalog_file: Path | None = None) -> dict:
    catalog, error = _load_catalog(catalog_file)
    installed = {m["id"]: m for m in scan_installed()}
    models = []
    for entry in catalog.get("models", []):
        if not isinstance(entry, dict):
            continue
        item = dict(entry)
        hit = installed.get(entry.get("id"))
        if hit:
            hit["recommended"] = bool(entry.get("recommended"))
        item["installed"] = bool(hit and hit["status"] == "ready")
        item["installedState"] = hit["status"] if hit else "missing"
        item["installedAt"] = hit.get("installedAt") if hit else None
        item["installedFiles"] = hit.get("files", []) if hit else []
        models.append(item)
    return {
        "catalog": models,
        "installed": [m for m in installed.values() if m.get("custom")],
        "models": models,
        "installedAll": list(installed.values()),
        "root": str(user_root(create=True)),
        "maxUploadMb": MAX_MODEL_BYTES // 1048576,
        "catalogError": error,
        "policy": {"hostWeights": False, "userInstalled": True, "hashChecked": True},
        "checkedAt": time.time(),
    }


def _entry(model_id: str, catalog_file: Path | None = None) -> dict:
    catalog, error = _load_catalog(catalog_file)
    if error:
        raise KernelError("WEIGHT_MISSING", error, retryable=False)
    for entry in catalog.get("models", []):
        if isinstance(entry, dict) and entry.get("id") == model_id:
            return entry
    raise KernelError("NOT_FOUND", f"模型目录里没有 {model_id!r}", retryable=False)


def _replace_file(tmp: Path, dst: Path) -> None:
    """落盘替换：Windows 上旧会话还持有目标文件时 os.replace 会抛 PermissionError，
    归成带人话的错误，而不是一条裸 500。"""
    try:
        os.replace(tmp, dst)
    except PermissionError as ex:
        raise KernelError(
            "INTERNAL_ERROR",
            "模型文件仍被占用，安装没有完成。请重启工具箱后再试（旧的推理会话还没释放权重）",
            retryable=True) from ex


def _write_record(dir_: Path, record: dict) -> None:
    dir_.mkdir(parents=True, exist_ok=True)
    tmp = dir_ / ".model.json.tmp"
    tmp.write_text(json.dumps(record, ensure_ascii=False, indent=2), "utf-8")
    _replace_file(tmp, dir_ / "model.json")


def install_catalog(model_id: str, filename: str, data: bytes,
                    catalog_file: Path | None = None) -> dict:
    model_id = _safe_id(model_id)
    filename = _safe_filename(filename)
    entry = _entry(model_id, catalog_file)
    if not entry.get("installable"):
        raise KernelError("BAD_REQUEST",
                          f"{entry.get('name') or model_id} 当前没有可安装的运行时适配器；"
                          "先只登记元数据，等运行时接入后再装。", retryable=False)
    files = [f for f in entry.get("files", []) if isinstance(f, dict)]
    if len(files) != 1:
        raise KernelError("BAD_REQUEST",
                          "当前版本只支持单文件 ONNX 模型；多文件模型需要运行时适配器。",
                          retryable=False, details={"files": [f.get("name") for f in files]})
    expected = files[0]
    expected_name = str(expected.get("name") or filename)
    if not filename.lower().endswith(".onnx") and not expected_name.lower().endswith(".onnx"):
        raise KernelError("BAD_REQUEST",
                          "这一档只接受 .onnx 单文件模型", retryable=False)
    if not data:
        raise KernelError("BAD_REQUEST", "收到的模型文件是空的", retryable=False)
    if len(data) > MAX_MODEL_BYTES:
        raise KernelError("PAYLOAD_TOO_LARGE",
                          f"模型文件 {len(data) / 1048576:.1f}MB 超过上限 "
                          f"{MAX_MODEL_BYTES // 1048576}MB", retryable=True)
    digest = _sha256(data)
    if expected.get("bytes") is not None and int(expected["bytes"]) != len(data):
        raise KernelError("BAD_REQUEST",
                          f"模型大小不对：需要 {expected['bytes']} 字节，收到 {len(data)} 字节。"
                          "请确认下载完整，没有换成别的版本。",
                          retryable=False, details={"expectedBytes": expected["bytes"],
                                                   "actualBytes": len(data)})
    if expected.get("sha256") and str(expected["sha256"]).lower() != digest:
        raise KernelError("BAD_REQUEST",
                          "模型 SHA256 与目录记录不一致，已拒绝安装。"
                          "请从目录里的模型页面重新下载，不要用同名但不同版本的权重。",
                          retryable=False,
                          details={"expectedSha256": expected["sha256"], "actualSha256": digest})
    with _LOCK:
        root = user_root(create=True)
        dir_ = root / model_id
        dir_.mkdir(parents=True, exist_ok=True)
        stored_name = expected_name
        tmp = dir_ / f".{stored_name}.tmp"
        tmp.write_bytes(data)
        _replace_file(tmp, dir_ / stored_name)
        record = {
            "id": model_id,
            "name": entry.get("name") or model_id,
            "task": entry.get("task") or "upscale",
            "runtime": entry.get("runtime") or "onnx",
            "scale": int(entry.get("scale") or 2),
            "license": entry.get("license") or "",
            "licenseNote": entry.get("licenseNote") or "",
            "commercialUse": entry.get("commercialUse") or "unknown",
            "sourceUrl": entry.get("sourceUrl") or "",
            "mirrorUrl": entry.get("mirrorUrl") or "",
            "notes": entry.get("notes") or "",
            "warning": entry.get("warning") or "",
            "custom": False,
            "recommended": bool(entry.get("recommended")),
            "installedAt": time.time(),
            "files": [{"name": stored_name, "bytes": len(data), "sha256": digest}],
        }
        _write_record(dir_, record)
        result = _public(record, dir_)
    inference.reset_all_caches()   # 新旧文件都可能被旧会话持有，装完统一失效
    return result


def _doc_grid_contract(data: bytes) -> tuple[int, int]:
    try:
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 1
        opts.inter_op_num_threads = 1
        opts.log_severity_level = 3
        session = ort.InferenceSession(data, sess_options=opts,
                                       providers=["CPUExecutionProvider"])
        sources, targets = session.get_inputs(), session.get_outputs()
        if len(sources) != 1 or len(targets) != 1:
            raise ValueError("必须只有一个输入和一个输出")
        source, target = sources[0], targets[0]
        if source.type != "tensor(float)" or target.type != "tensor(float)":
            raise ValueError("输入和输出必须是 float32")
        dims = source.shape
        if len(dims) != 4 or dims[0] != 1 or dims[1] != 3:
            raise ValueError("输入形状必须是 [1, 3, 高, 宽]")
        width, height = 488, 712
        for index, default in ((2, height), (3, width)):
            dim = dims[index]
            if isinstance(dim, int):
                if dim < 1 or dim > 4096:
                    raise ValueError("输入高宽必须在 1–4096 像素之间")
                if index == 2:
                    height = dim
                else:
                    width = dim
        out_dims = target.shape
        if len(out_dims) != 4 or out_dims[0] != 1 or out_dims[1] != 2:
            raise ValueError("输出形状必须是 [1, 2, 网格高, 网格宽]")
        for dim in out_dims[2:]:
            if isinstance(dim, int) and dim < 2:
                raise ValueError("采样网格至少为 2×2")
        return width, height
    except Exception as ex:
        raise KernelError(
            "BAD_REQUEST",
            "这个文件不是可用的单文件网格展平模型。仅支持输入 RGB、"
            "输出 [1,2,高,宽] 归一化采样网格的 UVDoc 兼容 ONNX。",
            retryable=False, details={"contract": DEWARP_ADAPTER, "reason": str(ex)[:500]},
        ) from ex


def install_custom(name: str, filename: str, data: bytes, *, scale: int = 2,
                   task: str = "upscale", license_id: str = "", source_url: str = "",
                   source_note: str = "", license_note: str = "",
                   commercial_confirmed: bool = False) -> dict:
    clean_name = str(name or "").strip()
    if not clean_name or len(clean_name) > 60:
        raise KernelError("BAD_REQUEST", "自定义模型名要 1–60 个字符", retryable=False)
    task = str(task or "upscale")
    if task not in ("upscale", "doc-dewarp"):
        raise KernelError("BAD_REQUEST",
                          "自定义模型只支持图片放大和文档展平；多文件模型暂不支持。", retryable=False)
    license_id = str(license_id or "").strip()
    source_url = str(source_url or "").strip()
    source_note = str(source_note or "").strip()
    license_note = str(license_note or "").strip()
    confirmed = commercial_confirmed is True or commercial_confirmed in ("yes", "true", "1")
    input_size = None
    if task == "doc-dewarp":
        if license_id not in COMMERCIAL_LICENSES or not confirmed:
            raise KernelError("BAD_REQUEST",
                              "安装展平模型前，必须选择许可并确认拥有商用授权。", retryable=False)
        if license_id == "commercial-written" and not license_note:
            raise KernelError("BAD_REQUEST",
                              "书面商业授权需填写授权方、授权范围和证明留存位置。", retryable=False)
        if source_url and not _safe_source_url(source_url):
            raise KernelError("BAD_REQUEST", "模型来源链接必须是有效的 HTTP 或 HTTPS 地址。", retryable=False)
        if not source_url and not source_note:
            raise KernelError("BAD_REQUEST", "请填写模型来源链接或来源说明。", retryable=False)
        if len(source_note) > 500 or len(license_note) > 500:
            raise KernelError("BAD_REQUEST", "来源和授权说明不能超过 500 个字符。", retryable=False)
        input_size = _doc_grid_contract(data)
    try:
        scale = int(scale)
    except (TypeError, ValueError):
        scale = 0
    if task == "upscale" and scale not in (2, 4):
        raise KernelError("BAD_REQUEST", "自定义 ONNX 的放大倍数只支持 2 或 4", retryable=False)
    if task == "doc-dewarp":
        scale = 1
    filename = _safe_filename(filename)
    if not filename.lower().endswith(".onnx"):
        raise KernelError("BAD_REQUEST", "自定义模型只接受 .onnx 单文件", retryable=False)
    if not data:
        raise KernelError("BAD_REQUEST", "收到的模型文件是空的", retryable=False)
    if len(data) > MAX_MODEL_BYTES:
        raise KernelError("PAYLOAD_TOO_LARGE",
                          f"模型文件 {len(data) / 1048576:.1f}MB 超过上限 "
                          f"{MAX_MODEL_BYTES // 1048576}MB", retryable=True)
    digest = _sha256(data)
    slug = re.sub(r"[^a-z0-9]+", "-", clean_name.lower()).strip("-")[:24] or "model"
    model_id = f"custom-{slug}-{digest[:8]}"
    with _LOCK:
        root = user_root(create=True)
        dir_ = root / model_id
        dir_.mkdir(parents=True, exist_ok=True)
        stored_name = "model.onnx"
        tmp = dir_ / f".{stored_name}.tmp"
        tmp.write_bytes(data)
        _replace_file(tmp, dir_ / stored_name)
        record = {
            "id": model_id,
            "name": clean_name,
            "task": task,
            "runtime": "onnx",
            "scale": scale,
            "adapter": DEWARP_ADAPTER if task == "doc-dewarp" else "",
            "inputSize": list(input_size) if input_size else None,
            "license": license_id if task == "doc-dewarp" else "user-provided",
            "licenseNote": (license_note or "用户确认已核对模型权重的商用许可。")
                           if task == "doc-dewarp"
                           else "用户自行提供的模型；许可、来源与商用权限由用户负责。",
            "commercialUse": "confirmed" if task == "doc-dewarp" else "unknown",
            "licenseConfirmedAt": time.time() if task == "doc-dewarp" else None,
            "sourceUrl": _safe_source_url(source_url) if task == "doc-dewarp" else "",
            "sourceNote": source_note[:500] if task == "doc-dewarp" else "",
            "mirrorUrl": "",
            "notes": ("用户自备网格展平模型；仅在本机运行，兼容性以安装时校验为准。"
                      if task == "doc-dewarp"
                      else "自定义 ONNX；壳只做通用 RGB→NCHW 推理，兼容性由用户负责。"),
            "warning": "",
            "custom": True,
            "installedAt": time.time(),
            "files": [{"name": stored_name, "bytes": len(data), "sha256": digest}],
        }
        _write_record(dir_, record)
        result = _public(record, dir_)
    inference.reset_all_caches()   # 新旧文件都可能被旧会话持有，装完统一失效
    return result


def resolve(model_id: str) -> dict:
    model_id = _safe_id(model_id)
    root = user_root(create=False)
    dir_ = root / model_id
    try:
        dir_.resolve().relative_to(root.resolve())
    except (ValueError, OSError):
        raise KernelError("NOT_FOUND", f"模型 {model_id!r} 不在模型目录里", retryable=False) from None
    record = _read_model_json(dir_)
    if not record:
        raise KernelError("WEIGHT_MISSING",
                          f"模型 {model_id!r} 还没安装；先到「设置 → 本地模型」安装。",
                          retryable=False)
    files = [f for f in record.get("files", []) if isinstance(f, dict)]
    file_paths = []
    for entry in files:
        p = _model_file_path(dir_, entry)
        if not p.is_file():
            raise KernelError("WEIGHT_MISSING",
                              f"模型 {record.get('name') or model_id} 的文件 {p.name!r} 不在了；"
                              "到「设置 → 本地模型」卸载后重新安装。",
                              retryable=False)
        expected = entry.get("bytes")
        if expected is not None and p.stat().st_size != int(expected):
            raise KernelError("WEIGHT_MISSING",
                              f"模型 {record.get('name') or model_id} 的文件大小不对；"
                              "可能没拷完，重新安装一次。", retryable=False)
        file_paths.append(str(p))
    public = _public(record, dir_)
    return {**public, "dir": str(dir_), "filePaths": file_paths}


_VERIFIED_FILES: set[tuple[str, int, str]] = set()

#: 指纹采样窗口：首尾各 64KB。足够抓住「整份换掉」「半截拷贝」「中间被替换」，
#: 成本只有 128KB 读取，可以每次推理前都跑，不必依赖 mtime 偷懒。
_FP_CHUNK = 64 * 1024


def sha256_file(path: Path) -> str:
    """流式 SHA256：512MiB 的模型不整份读进内存。"""
    digest = hashlib.sha256()
    with Path(path).open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def weight_fingerprint(path: Path) -> tuple[str, int, str]:
    """权重文件的快速指纹：(路径, 体积, 首尾 64KB + 体积的 SHA256)。

    旧实现用 `(路径, mtime_ns, size)` 当缓存键，命中就跳过 SHA256 复核 —— 但
    `touch` 能改 mtime，替换文件也能照着原 size 伪造，等于把「推理前必验」的承诺
    交给了文件系统时间戳。换成内容指纹后，只有「首尾 128KB 与体积都没变」的替换
    才可能蒙过去，构造成本远高于直接改 mtime。
    """
    p = Path(path)
    size = p.stat().st_size
    with p.open("rb") as fh:
        head = fh.read(_FP_CHUNK)
        if size > _FP_CHUNK * 2:
            fh.seek(-_FP_CHUNK, os.SEEK_END)
            tail = fh.read(_FP_CHUNK)
        else:
            tail = head
    digest = hashlib.sha256(head + b"\0" + tail + f"\0{size}".encode()).hexdigest()
    return (str(p), size, digest)


def resolve_doc_dewarp_model(model_id: str) -> dict:
    model = resolve(model_id)
    if (not model.get("custom") or model.get("task") != "doc-dewarp"
            or model.get("adapter") != DEWARP_ADAPTER):
        raise KernelError("BAD_REQUEST", "所选模型不是可用的文档展平模型。", retryable=False)
    if (model.get("license") not in COMMERCIAL_LICENSES
            or model.get("commercialUse") != "confirmed"
            or not model.get("licenseConfirmedAt")):
        raise KernelError("BAD_REQUEST", "所选展平模型缺少商用授权确认，请卸载后重新安装。", retryable=False)
    if len(model["filePaths"]) != 1:
        raise KernelError("BAD_REQUEST", "展平模型必须是单文件 ONNX。", retryable=False)
    path = Path(model["filePaths"][0])
    key = weight_fingerprint(path)
    if key not in _VERIFIED_FILES:
        entry = model["files"][0]
        expected = str(entry.get("sha256") or "").lower()
        digest = sha256_file(path)
        if len(expected) != 64 or digest != expected:
            raise KernelError("WEIGHT_MISSING",
                              "展平模型文件与安装记录不一致，已停止使用。请卸载后重新安装。",
                              retryable=False)
        _VERIFIED_FILES.add(key)
    size = model.get("inputSize")
    if not isinstance(size, list) or len(size) != 2 or not all(isinstance(v, int) and v > 0 for v in size):
        raise KernelError("WEIGHT_MISSING", "展平模型的输入尺寸记录缺失，请重新安装。", retryable=False)
    return model


def remove(model_id: str) -> dict:
    model_id = _safe_id(model_id)
    root = user_root(create=False)
    dir_ = root / model_id
    try:
        dir_.resolve().relative_to(root.resolve())
    except (ValueError, OSError):
        raise KernelError("NOT_FOUND", f"模型 {model_id!r} 不在模型目录里", retryable=False) from None
    if not dir_.is_dir():
        raise KernelError("NOT_FOUND", f"模型 {model_id!r} 还没安装", retryable=False)
    with _LOCK:
        # 先让所有引擎会话缓存失效，再删文件。顺序反了在 Windows 上必挂：
        # ORT 会话仍持有 .onnx 句柄时 rmtree 抛 PermissionError。
        # 失效口是 inference.register_cache_reset 的注册表（本模块 _SESSIONS +
        # idphoto._ONNX_SESSIONS + geometry 的 UVDoc/网格 + matting 的 rembg/ORT）。
        inference.reset_all_caches()
        try:
            shutil.rmtree(dir_)
        except PermissionError as ex:
            raise KernelError(
                "INTERNAL_ERROR",
                "模型文件仍被占用，卸载没有完成。请重启工具箱后再卸载",
                retryable=True) from ex
    return {"removed": model_id}
