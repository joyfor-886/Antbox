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

from kernel.api.errors import KernelError
from kernel.shared import paths

MAX_MODEL_BYTES = 512 * 1024 * 1024
ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,80}$")
_SAFE_NAME_RE = re.compile(r"^[^/\\\x00]+$")
_LOCK = threading.Lock()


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
    if not text or not _SAFE_NAME_RE.match(text) or text in (".", ".."):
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


def _file_status(dir_: Path, entry: dict) -> dict:
    name = str(entry.get("name") or "")
    path = dir_ / name
    present = bool(name) and path.is_file()
    actual = path.stat().st_size if present else None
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
        "license": record.get("license"),
        "licenseNote": record.get("licenseNote"),
        "commercialUse": record.get("commercialUse"),
        "sourceUrl": record.get("sourceUrl"),
        "mirrorUrl": record.get("mirrorUrl") or "",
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


def _write_record(dir_: Path, record: dict) -> None:
    dir_.mkdir(parents=True, exist_ok=True)
    tmp = dir_ / ".model.json.tmp"
    tmp.write_text(json.dumps(record, ensure_ascii=False, indent=2), "utf-8")
    os.replace(tmp, dir_ / "model.json")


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
        os.replace(tmp, dir_ / stored_name)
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
        return _public(record, dir_)


def install_custom(name: str, filename: str, data: bytes, *, scale: int = 2,
                   task: str = "upscale") -> dict:
    clean_name = str(name or "").strip()
    if not clean_name or len(clean_name) > 60:
        raise KernelError("BAD_REQUEST", "自定义模型名要 1–60 个字符", retryable=False)
    task = str(task or "upscale")
    if task != "upscale":
        raise KernelError("BAD_REQUEST",
                          "当前壳只接了 upscale 的通用 ONNX 运行时；"
                          "人脸修复等多文件模型暂不支持。", retryable=False)
    try:
        scale = int(scale)
    except (TypeError, ValueError):
        scale = 0
    if scale not in (2, 4):
        raise KernelError("BAD_REQUEST", "自定义 ONNX 的放大倍数只支持 2 或 4", retryable=False)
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
        os.replace(tmp, dir_ / stored_name)
        record = {
            "id": model_id,
            "name": clean_name,
            "task": task,
            "runtime": "onnx",
            "scale": scale,
            "license": "user-provided",
            "licenseNote": "用户自行提供的模型；许可、来源与商用权限由用户负责。",
            "commercialUse": "unknown",
            "sourceUrl": "",
            "mirrorUrl": "",
            "notes": "自定义 ONNX；壳只做通用 RGB→NCHW 推理，兼容性由用户负责。",
            "warning": "",
            "custom": True,
            "installedAt": time.time(),
            "files": [{"name": stored_name, "bytes": len(data), "sha256": digest}],
        }
        _write_record(dir_, record)
        return _public(record, dir_)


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
    for entry in files:
        name = str(entry.get("name") or "")
        p = dir_ / name
        if not name or not p.is_file():
            raise KernelError("WEIGHT_MISSING",
                              f"模型 {record.get('name') or model_id} 的文件 {name!r} 不在了；"
                              "到「设置 → 本地模型」卸载后重新安装。",
                              retryable=False)
        expected = entry.get("bytes")
        if expected is not None and p.stat().st_size != int(expected):
            raise KernelError("WEIGHT_MISSING",
                              f"模型 {record.get('name') or model_id} 的文件大小不对；"
                              "可能没拷完，重新安装一次。", retryable=False)
    public = _public(record, dir_)
    return {**public, "dir": str(dir_), "filePaths": [str(dir_ / f["name"]) for f in files]}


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
        shutil.rmtree(dir_)
    return {"removed": model_id}
