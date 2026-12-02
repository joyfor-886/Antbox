"""内核根目录、权重位置与可写位置 —— 迁自 idphoto `paths.py`，泛化给两个产品。

开发态一切照旧跟着源码走；PyInstaller 打包后 `__file__` 落在 `_internal` 里，
让买家去 `_internal` 找权重、删配置是不合理的，所以统一改成 exe 旁边。

**权重永远外置，绝不打进可执行文件**（§6.1、§12.3）：一是体积（BiRefNet 单个
224MB），二是换权重不用重打包，三是门店机器可以只拷 models 目录补档。

缺权重**不抛异常**，一律回结构化状态：idphoto 的 `app.py --selftest` 曾因为清单里
的权重缺文件而伪造出「N 项异常」的工单，把「没装权重」上报成「产品有 bug」。
"""

import os
import sys
import tempfile
from pathlib import Path

IS_FROZEN = bool(getattr(sys, "frozen", False))

if IS_FROZEN:
    APP_DIR = Path(sys.executable).resolve().parent
else:
    APP_DIR = Path(__file__).resolve().parents[1]      # .../anttoolbox/kernel

MODELS_ROOT = APP_DIR / "models"

MODULES = ("idphoto", "imagefix")

# 开发态 idphoto 的权重还在原目录里，M-1 期间靠 register_weights_dir 挂进来，
# 让底座不必知道「证件照还没搬完」这件事；engine/idphoto 迁完后这行调用会消失。
_EXTRA_DIRS: list[tuple[Path, str | None]] = []

# 期望的权重清单（用于「缺哪个、放哪儿」的人话提示）。文件名一律小写比对。
# capabilities/engine 可以在运行时覆盖本表，底座不硬绑算法选型。
EXPECTED_WEIGHTS: dict[str, list[tuple[str, str]]] = {
    "idphoto": [
        ("modnet.onnx", "抠图默认档，26MB，缺失则证件照换底不可用"),
        ("face_detection_yunet_2023mar.onnx", "取景与眼区判定的人脸框/5 关键点，0.2MB，缺失则体检降级为未识别"),
        ("birefnet-general-lite.onnx", "可选：单张精修档 224MB，缺失不影响默认流程"),
    ],
    "imagefix": [],   # M-1 只建空壳，模型选型见 §6.8，M0 之后由 capabilities 登记
}


def models_dir(module: str | None = None, *, create: bool = False) -> Path:
    """权重目录；按模块分子目录（models/idphoto/、models/imagefix/）。"""
    d = MODELS_ROOT if module is None else MODELS_ROOT / module
    if create:
        d.mkdir(parents=True, exist_ok=True)
    return d


def register_weights_dir(dir_: str | Path, module: str | None = None) -> Path:
    """把一个既有权重目录挂进查找链（开发态指向 idphoto/models 这种历史位置）。"""
    p = Path(dir_).expanduser().resolve()
    if (p, module) not in _EXTRA_DIRS:
        _EXTRA_DIRS.append((p, module))
    return p


def _register_from_env() -> list[str]:
    """环境变量 `ANTTOOLBOX_WEIGHT_DIRS`（os.pathsep 分隔）挂额外权重目录。

    权重正常就放在 kernel/models/<模块>/ 下，这个挂载口是给「机器上别处已有一份、
    不想重复占几百 MB」用的（例如从归档目录直接挂）。用环境变量而不是把机器绝对路径
    写进代码，是因为打包态绝不能带上这种行 —— 门店机器上没有开发机的目录布局。
    """
    raw = os.environ.get("ANTTOOLBOX_WEIGHT_DIRS", "")
    added: list[str] = []
    for chunk in raw.split(os.pathsep):
        chunk = chunk.strip()
        if chunk and Path(chunk).is_dir():
            added.append(str(register_weights_dir(chunk)))
    return added


_REGISTERED_FROM_ENV = _register_from_env()


def weight_candidates(name: str, module: str | None = None) -> list[Path]:
    """权重的查找链，顺序即优先级：模块目录 → 内核 models/ → 挂载目录 → rembg 目录。

    三处查找是 idphoto `matting.weight_path` 的既有行为（同一份权重可能平铺在
    models/、挂在 models/idphoto/、或躺在 ~/.u2net），别简化成一处。
    「设置 → 本地模型」的安装件不在这条链里：它按模型 id 分目录，
    由各自的引擎模块（如 `shadow_model`）走 `model_registry.resolve` 取。
    """
    stem = Path(name).name.lower()
    out = [models_dir(module) / stem]
    if module is not None:
        out.append(MODELS_ROOT / stem)
    out.extend(d / stem for d, m in _EXTRA_DIRS if m in (None, module))
    out.append(u2net_dir() / stem)
    seen: list[Path] = []
    for p in out:
        if p not in seen:
            seen.append(p)
    return seen


def weight_path(name: str, module: str | None = None) -> Path | None:
    for p in weight_candidates(name, module):
        if p.is_file():
            return p
    return None


def _installed_weight_path(name: str) -> Path | None:
    """安装件兜底：`models/user/<id>/<name>`。`weights_status` 只用它对齐「装好 vs 未就绪」两个口径。"""
    try:
        from kernel.shared import model_registry

        return model_registry.installed_path_for(name)
    except Exception:
        return None


def weights_status(module: str | None = None,
                   expected: dict[str, list[tuple[str, str]]] | None = None) -> list[dict]:
    """权重就绪情况。**永远不抛异常**，缺文件只是 ready=False 的一条记录。"""
    table = expected if expected is not None else EXPECTED_WEIGHTS
    mods = [module] if module else [m for m in MODULES if m in table]
    rows: list[dict] = []
    for m in mods:
        for fname, why in table.get(m, []):
            found = weight_path(fname, m) or _installed_weight_path(fname)
            rows.append({
                "module": m,
                "weight": fname,
                "ready": found is not None,
                "path": str(found) if found else None,
                "put_it_at": [str(p) for p in weight_candidates(fname, m)][:2],
                "why": why,
                "optional": "可选" in why,
            })
    return rows


def missing_weights(module: str | None = None) -> list[dict]:
    return [r for r in weights_status(module) if not r["ready"] and not r["optional"]]


# ---------- 可写位置 ----------

NOTE_ERRORS: dict[str, str] = {}


def _writable_fallback() -> Path:
    # Windows 打包态优先 %TEMP%（exe 被塞进 Program Files 时那里不可写，TEMP 一定可写）；
    # mac/linux 用平台临时目录，不去 ~/.xxx 里凭空开一个目录吓店主。
    tmp = os.environ.get("TEMP") or os.environ.get("TMP")
    return Path(tmp) if tmp and Path(tmp).is_absolute() else Path(tempfile.gettempdir())


def _can_write(dir_: Path) -> bool:
    try:
        dir_.mkdir(parents=True, exist_ok=True)
        probe = dir_ / ".write_test"
        probe.write_text("ok", "utf-8")
        probe.unlink()
        return True
    except OSError:
        return False


def writable_dir(dir_: Path | None = None) -> Path:
    """exe 所在目录可能被塞进 Program Files 或只读盘，写不进去就退回临时目录。

    不然「启动失败.log」和「自检结果.txt」这两个唯一的沟通渠道会静默消失 ——
    店主看不到报错，只能猜。宁可日志写到 %TEMP%，也不能不写。
    """
    target = Path(dir_ or APP_DIR)
    for cand in (target, _writable_fallback()):
        if _can_write(cand):
            return cand
    raise OSError(f"没有可写位置：试过 {target} 与 {_writable_fallback()}")


def write_note(name: str, text: str, dir_: Path | None = None):
    """把一条必须让人看见的信息落到可写位置（见 writable_dir 的教训）。

    写不出去时返回 None 并把原因留在 `note_error()` 里 —— 报错渠道自己掉进沟里，
    不该让调用方以为成功了（静默丢失就是这条要防的事）。
    """
    try:
        dst = writable_dir(dir_) / name
        dst.write_text(text, "utf-8")
        return dst
    except (OSError, UnicodeEncodeError) as ex:
        NOTE_ERRORS[name] = f"{type(ex).__name__}: {ex}"
        return None


def note_error(name: str) -> str | None:
    return NOTE_ERRORS.get(name)


# ---------- rembg（只为 birefnet-general-lite 这一个 session） ----------

def u2net_dir() -> Path:
    return Path(os.environ.get("U2NET_HOME") or (Path.home() / ".u2net"))


# 必须在 import rembg 之前设好，所以留在模块顶层（idphoto 同注）：打包版如果没设，
# rembg 首次使用会自己去 HuggingFace 拉 224MB —— 既是外发网络请求（§6.4 红线），
# 也一定会失败（本机 HF 直连不通）。开发态不动 ~/.u2net，免得把 idphoto 现有权重
# 位置搅乱、连带把基线哈希弄花。
if IS_FROZEN:
    os.environ.setdefault("U2NET_HOME", str(MODELS_ROOT / "idphoto"))


def describe() -> dict:
    """给 CLI/宿主自检用的一屏位置信息。"""
    return {
        "frozen": IS_FROZEN,
        "app_dir": str(APP_DIR),
        "models_root": str(MODELS_ROOT),
        "module_dirs": {m: str(models_dir(m)) for m in MODULES},
        "extra_weight_dirs": [str(d) for d, _ in _EXTRA_DIRS],
        "u2net_dir": str(u2net_dir()),
        "writable_dir": str(writable_dir()),
        "log_note": "写不进去时退回临时目录，位置见 writable_dir",
    }
