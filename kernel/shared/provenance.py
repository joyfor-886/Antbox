"""权重溯源旁证（§8.1 第 4 条：借竞品那 509 字节 JSON 的字段形状，我们全配）。

每个权重旁边一份 `kernel/models/<模块>/<权重文件>.provenance.json`，字段固定：

    name / source / sourceRevision / sourceModelSha256 /
    conversion{tool,version,opset} / onnxSha256 / license / licenseFile

为什么值得为每份权重配一张：这条路线的代价之一是**权重外置、换权重不用重打包**（§8），
代价的另一面就是「这台机器上这份 .onnx 到底从哪儿来、许可是什么」必须当场答得出来。
证件照那条线上 `RobustVideoMatting` 的教训是「仓库通篇没有 License 章节、唯一声明是
GPL-3.0 且权重无单独授权」，结果是**下架不发** —— 旁证文件就是把这类问题留在装机台账上、
而不是等到法务邮件里才发现。

本模块**只读、只如实上报、绝不抛异常**（同 `shared.paths.weights_status` 的口径）：
缺文件、JSON 坏了、哈希对不上，都只是一条 `problems` 文案，状态端点照常应答。

哈希是有代价的（本机六个权重合计约 250MB），所以按 `(路径, mtime_ns, 大小)` 缓存；
`/api/status` 是宿主探针，轮询它不该把磁盘读满一遍。
"""

import hashlib
import json
import threading
from pathlib import Path

WEIGHT_SUFFIXES = (".onnx", ".ort", ".tflite", ".pkl", ".pt", ".bin")
SIDECAR_SUFFIX = ".provenance.json"
REQUIRED_FIELDS = ("name", "source", "sourceRevision", "sourceModelSha256", "conversion",
                   "onnxSha256", "license", "licenseFile", "usage")
REQUIRED_CONVERSION = ("tool", "version", "opset")

#: 许可「看过原文」才算数。这一列只能由人（或跑脚本的泳道）核实后写进旁证文件，
#: 代码不许猜：`license` 缺省或写成 UNVERIFIED 就是没核实，§8 的许可纪律吃过这个亏。
LICENSE_UNVERIFIED = "UNVERIFIED"

_CACHE: dict[tuple[str, int, int], str] = {}
_LOCK = threading.Lock()


def sha256_file(path: Path) -> str:
    """文件内容哈希（带缓存）。缓存键含 mtime_ns 与大小，所以换档/覆盖会重新算。"""
    st = path.stat()
    key = (str(path), st.st_mtime_ns, st.st_size)
    with _LOCK:
        hit = _CACHE.get(key)
    if hit is not None:
        return hit
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    digest = h.hexdigest()
    with _LOCK:
        _CACHE[key] = digest
    return digest


def sidecar_path(weight_path: Path) -> Path:
    """`modnet.onnx` → `modnet.onnx.provenance.json`（同名前缀，一眼配对）。"""
    return weight_path.with_name(weight_path.name + SIDECAR_SUFFIX)


def load_sidecar(weight_path: Path) -> tuple[dict | None, str | None]:
    """读旁证。返回 (内容, 问题)；**读不出来不是异常，是一条问题描述**。"""
    sp = sidecar_path(weight_path)
    if not sp.is_file():
        return None, None
    try:
        data = json.loads(sp.read_text("utf-8"))
    except (OSError, ValueError) as ex:
        return None, f"溯源旁证读不出来：{sp.name}（{type(ex).__name__}: {ex}）"
    if not isinstance(data, dict):
        return None, f"溯源旁证不是对象：{sp.name}"
    return data, None


def missing_fields(entry: dict) -> list[str]:
    miss = [f for f in REQUIRED_FIELDS if f not in entry]
    usage = entry.get("usage")
    if "usage" in entry and (not isinstance(usage, str) or not usage.strip()):
        miss.append("usage（须为一句话用途说明，不许空）")
    conv = entry.get("conversion")
    if isinstance(conv, dict):
        miss += [f"conversion.{c}" for c in REQUIRED_CONVERSION if c not in conv]
    elif conv is not None:
        miss.append("conversion{tool,version,opset}")
    return miss


def weight_files(module: str | None = None) -> list[Path]:
    """盘上**实际存在**的权重文件（同 `_weight_dirs` 那张后缀表）。

    按盘上文件走而不是按 `EXPECTED_WEIGHTS` 走，理由与那条注释一样：状态端点要说的是
    「盘上有什么」，手工补档进来的一份权重没登记进期望表也必须能被溯源检查看见。
    """
    from kernel.shared import paths

    mods = [module] if module else list(paths.MODULES)
    out: list[Path] = []
    for m in mods:
        d = paths.models_dir(m)
        if not d.is_dir():
            continue
        for f in sorted(d.iterdir()):
            if f.is_file() and f.suffix.lower() in WEIGHT_SUFFIXES:
                out.append(f)
    return out


def verify(weight_path: Path) -> dict:
    """一份权重 + 它的旁证 → 一条结构化核对结果。永不抛。"""
    from kernel.shared import paths

    module = weight_path.parent.name if weight_path.parent.name in paths.MODULES else None
    row: dict = {"module": module, "weight": weight_path.name,
                 "path": str(weight_path),
                 "mib": round(weight_path.stat().st_size / 1048576, 1),
                 "sidecar": str(sidecar_path(weight_path)), "has_sidecar": False,
                 "license": None, "source": None, "onnx_sha256": None,
                 "hash_matches": None, "problems": []}
    try:
        actual = sha256_file(weight_path)
    except OSError as ex:
        row["problems"].append(f"权重文件读不出来：{weight_path.name}（{ex}）")
        return row
    row["onnx_sha256"] = actual
    entry, err = load_sidecar(weight_path)
    if err:
        row["problems"].append(err)
        return row
    if entry is None:
        row["problems"].append(
            f"权重缺溯源旁证：{module or '?'}/{weight_path.name}"
            f"（该放的位置：{row['sidecar']}；字段：{'/'.join(REQUIRED_FIELDS)}）")
        return row
    row["has_sidecar"] = True
    row["license"] = entry.get("license")
    row["source"] = entry.get("source")
    declared = str(entry.get("onnxSha256") or "").strip().lower()
    miss = missing_fields(entry)
    if miss:
        row["problems"].append(f"溯源旁证缺字段：{weight_path.name}.provenance.json → "
                               f"{'、'.join(miss)}")
    if not declared:
        row["hash_matches"] = False
        row["problems"].append(f"溯源旁证没写 onnxSha256：{weight_path.name}"
                               "（所以无法核对盘上这份是不是那一版）")
    elif declared != actual:
        row["hash_matches"] = False
        row["problems"].append(
            f"权重与溯源旁证不一致：{module or '?'}/{weight_path.name} 盘上 sha256={actual[:16]}… "
            f"旁证写的是 {declared[:16]}… —— 这是**换过档**（覆盖/半途中断/手改 JSON）；"
            f"来源 {entry.get('source') or '?'}")
    else:
        row["hash_matches"] = True
    return row


def check(module: str | None = None) -> dict:
    """全量核对。`problems` 直接进 `/api/status` 的 problems 数组（同陈旧字节码那条机制）。"""
    rows = [verify(p) for p in weight_files(module)]
    problems = [p for r in rows for p in r["problems"]]
    return {"ok": not problems,
            "problems": problems,
            "checked": [{"module": r["module"], "weight": r["weight"], "mib": r["mib"],
                         "has_sidecar": r["has_sidecar"], "hash_matches": r["hash_matches"],
                         "license": r["license"], "source": r["source"],
                         "onnx_sha256": r["onnx_sha256"]} for r in rows],
            "unverified_license": [f"{r['module']}/{r['weight']}" for r in rows
                                   if r["has_sidecar"]
                                   and str(r["license"] or "").upper() == LICENSE_UNVERIFIED],
            "no_sidecar": [f"{r['module']}/{r['weight']}" for r in rows if not r["has_sidecar"]],
            "fields": list(REQUIRED_FIELDS),
            "why": "每个权重旁边一份 <文件>.provenance.json（§8.1 第 4 条）；"
                   "缺旁证或哈希对不上就进 problems，许可必须读 LICENSE 原文核实（§8）",
            "fix_if_mismatch": "重新按旁证里的 source/sourceRevision 取档并核对 sha256，"
                               "然后把旁证一起更新（不要只改 JSON 让台账自证通过）"}


def write_sidecar(weight_path: Path, entry: dict) -> Path:
    """给 tools/ 用的落盘口：**只校验必填字段，不校验许可**（许可归读原文的人）。"""
    miss = missing_fields(entry)
    if miss:
        raise ValueError(f"旁证字段不全：{'、'.join(miss)}")
    p = sidecar_path(Path(weight_path))
    text = json.dumps(entry, ensure_ascii=False, indent=2) + "\n"
    p.write_text(text, "utf-8")
    return p
