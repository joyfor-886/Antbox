# -*- coding: utf-8 -*-
r"""蚂蚁工具箱内核 · 绿色版打包配置（无 UI 的本地服务）

PyInstaller **不能跨平台编译**，这份 spec 只在 Windows 上出交付物（步骤见 pack/README.md）：

    cd anttoolbox
    .venv\Scripts\pyinstaller.exe pack\anttoolbox-kernel.spec --noconfirm
    .venv\Scripts\python.exe  pack\assemble.py

入口是 `kernel/cli/__main__.py`，不是任何 app.py：同一个 exe 既能被宿主当本地服务拉起，
也能脱离宿主单独跑 `anttoolbox-kernel.exe status`（§10「CLI 必须能脱离 UI 与 HTTP 服务跑」）。
进程/目录名 `anttoolbox-kernel` 由 ANTBOX.md §4.1 定死，不可变。

刻意不做的事 —— 四条都是证件照那条线上踩过坑写下的，别当冗余清理掉：

1. **不把 onnx 权重塞进 exe 或 `_internal`**。买家要能自己看见并换 `models\` 目录，
   重打包也不该带上几百 MB；运行时位置由 `kernel/shared/paths.py` 决定（exe 旁的
   `models\<module>\`），拷贝动作在 `pack/assemble.py`。
2. **不用 UPX**。压缩过的 dll 是杀软误报的头号来源，绿色版被人举报「有病毒」最难解释。
3. **不打安装器**。解压即用、不要管理员权限、出事整个文件夹删掉就行。
4. **不碰 Qt**。内核无 UI，PySide6 那套 datas/metadata/excludes 已全部删除；留着等于
   把 655MB 白拖进来。下面 `_assert_ui_free()` 在构建期硬拦，不是装饰。
"""

import os
import sys
from pathlib import Path

from PyInstaller.utils.hooks import (collect_data_files, collect_dynamic_libs,
                                     collect_submodules, copy_metadata)

ROOT = Path(SPECPATH).resolve().parent          # anttoolbox/
NAME = "anttoolbox-kernel"                       # §4.1 进程名，不可变
# 入口 = 内核 HTTP 服务（`python -m kernel.api` 的打包态替身），不是任何 app.py：
# 宿主拉起来的就是这个进程，默认 serve 在 127.0.0.1:26791，`--json-status` 是它的排障模式。
# CLI（`python -m kernel.cli`）继续在源码态跑，不进 exe 的 argv 形状；两个入口共用同一份
# kernel 包，所以本文件收的是整个包，不是某一条 import 链。
ENTRY = ROOT / "kernel" / "api" / "__main__.py"

# collect_submodules("kernel") 要能在 spec 求值时 import 到 kernel 包：
# pathex 只影响产物分析，不影响本文件自己执行，所以显式塞一次 sys.path。
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


# ---------- 数据与动态库 ----------

# onnxruntime 的 pyd/dll 与 protobuf 定义文件，PyInstaller 自带的钩子收不全（继承 idphoto 同注）。
datas = collect_data_files("onnxruntime")
binaries = collect_dynamic_libs("onnxruntime")

# PDF 读图依赖 pypdfium2 带原生二进制，缺席时静默降级成「读不了 PDF」，所以构建机上
# 装了就必须显式收一遍（pdfium 在 `pypdfium2_raw` 包里，只收 `pypdfium2` 会漏 dll）。
# pillow_heif 反过来：GPLv2 二进制，D-3 决定**有意不随包**（HEIC 不提供是既定能力缺口，
# 不是故障）——这里不收、METADATA 不列、hiddenimports 不挂，EXCLUDES 再排一刀，
# 最后 `_assert_no_gpl_heif()` 在构建期硬拦：构建机装过也进不了包。
for _pkg, _kind in (("pypdfium2_raw", "libs"), ("pypdfium2", "data")):
    try:
        if _kind == "libs":
            binaries += collect_dynamic_libs(_pkg)
        else:
            datas += collect_data_files(_pkg)
    except Exception:
        pass

# `pymatting/__init__.py` 一上来就 `importlib.metadata.version("pymatting")`，而 PyInstaller
# 默认不搬 `*.dist-info`，冻结环境里这行直接抛 PackageNotFoundError —— 表现是 rembg 整个
# import 失败、BiRefNet 那档在别人机器上永远加载不出来。
# 同一条坑在现役依赖上逐个 grep 过，还有两处真会炸：`jsonschema/__init__.py:38`
# 用 metadata.version("jsonschema")（rembg 的核心依赖，走 session 校验就要它），
# `numba/core/entrypoints.py` 也读 metadata。其余按同样理由顺带收一遍，缺包不拦构建。
METADATA = ["pymatting", "rembg", "jsonschema", "numba", "llvmlite",
            "scikit-image", "scipy", "onnxruntime", "numpy", "pillow",
            "platformdirs", "pooch", "requests", "packaging", "piexif",
            "pypdfium2", "opencv-python-headless", "opencv-python"]
for pkg in METADATA:
    try:
        datas += copy_metadata(pkg)
    except Exception:
        pass                                     # 本机没装的包不拦构建


# ---------- 排除 ----------

# 内核不该出现的 UI / 桌面框架。证件照那版是「PySide6 只用 QtCore/QtGui/QtWidgets/QtSvg，
# 其余子模块逐个排掉」；内核连 QtCore 都不该有，所以整个 Qt 家族一次排干净。
UI_EXCLUDES = [
    "PySide6", "PySide2", "shiboken6", "qtpy", "qt_material", "qfluentwidgets",
    "PyQt6", "PyQt5", "PyQt4", "PySide", "pyqtgraph",
    "tkinter", "turtle", "idlelib", "customtkinter", "wx", "kivy", "pygame",
    "gi", "matplotlib", "pandas", "IPython", "pytest", "_pytest",
    # api/ 只用标准库 ThreadingHTTPServer（kernel/api/__init__.py 第 17 行写明「fastapi/
    # flask/uvicorn 一律不引」），这里排一遍是防 rembg[cli] 那套 extras 被误装后顺手拖进来。
    "gradio", "streamlit", "tensorboard", "fastapi", "uvicorn", "aiohttp",
    "pip", "setuptools", "pkg_resources", "test", "xmlrpc",
]

# torch 不是 UI 框架，它是一个**体积决策**，所以单独放这里、单独说清楚：
# UVDoc 拉直**默认走 ONNX**（`uvdoc_best_model.onnx` + onnxruntime，都随包），torch 只服务
# 开发机的 `.pkl` 回退（`uvdoc_net.py` 顶层 import torch，只有这条回退路需要它）。
# 所以**默认包不带 torch 不影响拉直**：只要 `models\imagefix\uvdoc_best_model.onnx` 在位即可。
# 摘掉 `uvdoc_net` 只是不想往包里塞一个「顶层 import torch 必然失败」的模块；`geometry`
# 在函数内懒 import 且整段 try/except，摘掉无副作用。默认包因此少 700MB～1GB。
# 真要开 pkl 回退：构建机装 torch 并 `set ANTTOOLBOX_PACK_TORCH=1`，别改代码。
PACK_TORCH = os.environ.get("ANTTOOLBOX_PACK_TORCH", "").strip() in ("1", "true", "yes")
HEAVY_EXCLUDES = [] if PACK_TORCH else ["torch", "torchvision", "tensorflow", "keras", "jax"]

# rembg 只为 birefnet-general-lite 一档服务（用户自带 224MB 权重才会用到），但它的
# 依赖链在 _internal 里是 200MB 量级：pymatting → numba → llvmlite（117MB）、
# scipy（49MB + 20MB OpenBLAS）、scikit-image（11MB）。而 birefnet 权重按
# pack/assemble.py 的 MANIFEST 默认不出货（可选档、224MB），默认流程只走 modnet。
# 所以默认不打这条链：matting.py 对 rembg 是函数内延迟 import，只有 birefnet 被
# 真正选中且权重在位时才会碰它；缺权重时 capabilities 的 _require_weight 先拒，
# 不会走到 import。要恢复「用户自己放 birefnet 权重」这一档：构建机照旧装 rembg
# 依赖，并 set ANTTOOLBOX_PACK_REMBG=1 再跑本 spec。
PACK_REMBG = os.environ.get("ANTTOOLBOX_PACK_REMBG", "").strip() in ("1", "true", "yes")
REMBG_EXCLUDES = [] if PACK_REMBG else [
    "rembg", "pymatting", "scipy", "skimage", "numba", "llvmlite",
    "pooch", "tqdm", "requests", "certifi", "charset_normalizer",
    "jsonschema", "jsonschema_specifications", "referencing", "rpds", "attrs",
    "urllib3", "idna", "imageio", "tifffile", "lazy_loader", "networkx",
]
# D-3 / §8.3：pillow-heif 的二进制（libheif 等）是 GPLv2，有再分发合规风险，
# **有意不随包**。EXCLUDES 是「构建机装过也不收」的那道门：即使依赖图里有懒 import，
# PyInstaller 也不会把模块和它的动态库收进产物；构建期由 _assert_no_gpl_heif 硬拦。
LICENSE_EXCLUDES = ["pillow_heif"]
EXCLUDES = UI_EXCLUDES + HEAVY_EXCLUDES + REMBG_EXCLUDES + LICENSE_EXCLUDES

# 纯构建/测试残留：`collect_submodules("kernel")` 会把 kernel/tests 一并列出，
# 而 tests 里 import pytest，excludes 又排掉了 pytest —— 两边一撞就是冻结环境里的
# 假 ImportError。测试目录根本不该进产物，先在这里摘干净（别指望 excludes）。
TEST_HINTS = (".tests", ".test_", "conftest")


def _kernel_modules():
    """kernel 全量子模块，去掉测试树与（默认档下去不掉的）torch 专属模块。

    必须整包收集：CLI 只 import `kernel.shared.*`，api/capabilities/engine 三条链之间
    也没有把彼此拉齐的静态 import —— 不显式收，抠图、BiRefNet、imagefix 就压根不在 exe 里，
    而构建照样"成功"。`kernel.api` / `kernel.capabilities` 后续长出什么都不用回来改这份 spec。
    """
    out = []
    for m in collect_submodules("kernel"):
        tail = m.split(".")
        if any(h in m for h in TEST_HINTS) or tail[-1] in ("tests", "test"):
            continue
        if not PACK_TORCH and m == "kernel.engine.imagefix.uvdoc_net":
            # 不带 torch 就别把「顶层 import torch 必然失败」的网络定义塞进包里。
            # geometry.py 是在函数内 import 它的，且整段包在 try/except 里，摘掉无副作用。
            continue
        out.append(m)
    return sorted(out)


KERNEL_MODULES = _kernel_modules()
hiddenimports = ["kernel", "numpy", "PIL.Image", "cv2", "piexif",
                 "onnxruntime"] + KERNEL_MODULES
if PACK_REMBG:
    hiddenimports += ["rembg", "rembg.sessions", "pymatting"]

# 装了才声明：没装依赖的机器上别在 warn 文件里堆一串假告警（PDF 是 D-3 的可选依赖）。
# pillow_heif 永远不收（见文件头与 _assert_no_gpl_heif）。
for _opt in ("pypdfium2", "fitz"):
    try:
        __import__(_opt)
    except Exception:
        continue
    hiddenimports.append(_opt)


a = Analysis(
    [str(ENTRY)],
    pathex=[str(ROOT)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    excludes=EXCLUDES,
    noarchive=False,
    runtime_hooks=[str(Path(SPECPATH) / "runtime_hook.py")],
)

# ---------- 体积裁剪（只动 DLL，不动模块）----------
# cv2 的视频解码后端是独立插件 dll（30MB），由 videoio 在真正调 VideoCapture 时
# LoadLibrary 加载，不参与 `import cv2`；两条产品线只处理静态图，代码里没有
# VideoCapture/VideoWriter（grep 为空）。默认裁掉。
# pillow_heif/libheif 按 D-3 不进包（LICENSE_EXCLUDES + _assert_no_gpl_heif），
# 所以不再有「为 HEIC 读图保留 x265」这回事；真有 dll 把 de265/x265 拖进来，硬闸中止构建。
TRIM_CV2_VIDEO = os.environ.get("ANTTOOLBOX_TRIM_CV2_VIDEO", "1").strip().lower() not in (
    "0", "false", "no")
if TRIM_CV2_VIDEO:
    _CV2_VIDEO_PREFIXES = ("opencv_videoio_ffmpeg",)
    def _is_cv2_video(item):
        base = os.path.basename(str(item[1]).replace("\\", "/")).lower()
        return base.startswith(_CV2_VIDEO_PREFIXES)
    _dropped = [e for e in a.binaries if _is_cv2_video(e)]
    a.binaries = [e for e in a.binaries if not _is_cv2_video(e)]
    print(f"[{NAME}] 裁掉 {len(_dropped)} 个 cv2 视频后端 dll："
          + "  ".join(os.path.basename(str(e[1])) for e in _dropped))


# ---------- 构建期硬闸 ----------

# 判据分两套：模块名只比顶层包名，路径段比对只留名字够独特的（免得 "gi"/"wx"
# 这种两三个字的目录名撞上无关路径造成假中断）。
# 这张表**只管 UI/桌面框架**：torch 那种是体积决策，走上面的 HEAVY_EXCLUDES，
# 混进这张表会让人以为断言在管体积，也会在 scipy 的 vendored 垫片上误报。
_UI_MODNAMES = {n.lower() for n in (
    "PySide6", "PySide2", "shiboken6", "qtpy", "qt_material", "qfluentwidgets",
    "PyQt6", "PyQt5", "PyQt4", "PySide", "pyqtgraph", "tkinter", "turtle", "idlelib",
    "customtkinter", "wx", "kivy", "pygame", "gi", "gradio", "streamlit")}
_UI_DIRNAMES = {n.lower() for n in (
    "PySide6", "PySide2", "shiboken6", "qtpy", "qt_material", "qfluentwidgets",
    "PyQt6", "PyQt5", "PySide", "pyqtgraph", "tkinter", "customtkinter",
    "gradio", "streamlit")}


def _hit_ui_module(name):
    """模块名只比**顶层包名**。子模块不算：scipy 自带 `_external/array_api_compat/torch/`
    这种 vendored 兼容垫片，按路径段比会把好端端的 scipy 判成「拖进了 PyTorch」，
    一次假中断比漏判更糟 —— 它会教会人把这个断言注释掉。"""
    return str(name).split(".")[0].lower() if str(name).split(".")[0].lower() in _UI_MODNAMES else None


def _hit_ui_path(name):
    """datas/binaries 比源路径与包内路径的目录名，只认名字够独特的（_UI_DIRNAMES）。
    Qt 的 dll 一定是从 `PySide6\\` 这种目录里搬进来的，撞不了误。"""
    for seg in str(name).replace("\\", "/").split("/"):
        if seg.lower() in _UI_DIRNAMES:
            return seg.lower()
    return None


def _assert_ui_free(analysis):
    """内核不得 import 任何 UI 框架（§10）—— 跑一遍依赖图，别读代码猜。

    排除项挡不住「没被 excludes 点名的新 UI 库」，也挡不住 datas/binaries 里漏进来的
    Qt dll。所以这里对 Analysis 的结果做全量比对：命中就中断构建，宁可不出包。
    与 `kernel/cli/__main__.py:_ui_free()` 是同一条纪律的两个时点（构建期 / 运行期）。

    注意三种 TOC 的元组形状不一样：pure 是 (模块名, 源文件, 类型码)，
    datas/binaries 是 (源文件绝对路径, 包内相对路径) —— 拿 t[0] 当模块名比会全漏。
    """
    hits = set()
    for name, _src, _typ in analysis.pure:
        if (got := _hit_ui_module(name)):
            hits.add(f"pure:{got}")
    for coll, items in (("datas", analysis.datas), ("binaries", analysis.binaries)):
        for item in items:
            src, dest = str(item[0]), str(item[1]) if len(item) > 1 else ""
            got = _hit_ui_path(dest) or _hit_ui_path(src)
            if got:
                hits.add(f"{coll}:{got}")
    if hits:
        raise SystemExit(f"[{NAME}] 构建中止：依赖图里出现 UI/桌面框架 —— {sorted(hits)}。"
                         "内核必须零 Qt（ANTBOX.md §10）。查是谁把 UI 拖进来的，"
                         "别靠加 excludes 蒙过去。")


# D-3 / §8.3：pillow-heif（libheif/de265/x265）是 GPLv2 系二进制，随包再分发有
# 合规风险，产品决定**有意不随包**。旧包曾把 pillow_heif-1.8.1 + libheif-*.dll
# 打进 _internal 并随 NSIS 安装器发出（2026-12-01 审计 P0-4），这道闸就是防复发：
# 构建机装过 pillow_heif、PyInstaller 钩子自动收、有人手工加回 hiddenimports，
# 只要依赖图里出现这些名字就中止构建。
_GPL_HEIF_TOKENS = ("pillow_heif", "libheif", "libde265", "libx265")


def _assert_no_gpl_heif(analysis):
    hits = set()
    for name, _src, _typ in analysis.pure:
        low = str(name).lower()
        if any(tok in low for tok in _GPL_HEIF_TOKENS):
            hits.add(f"pure:{name}")
    for coll, items in (("datas", analysis.datas), ("binaries", analysis.binaries)):
        for item in items:
            low = " ".join(str(part).lower() for part in item)
            for tok in _GPL_HEIF_TOKENS:
                if tok in low:
                    hits.add(f"{coll}:{tok}")
    if hits:
        raise SystemExit(f"[{NAME}] 构建中止：依赖图里出现 GPLv2 的 HEIC 读图依赖 —— {sorted(hits)}。"
                         "D-3/§8.3 决定 pillow-heif/libheif 有意不随包（HEIC 不提供是既定缺口）。"
                         "查是谁把它收进了依赖图，别删这道断言。")


def _where_bundled(analysis, mod):
    """一个模块到底在不在包里 —— 必须三种 TOC 一起看。

    `pure` 段是模块名，`datas`/`binaries` 段是 (源文件路径, 包内路径)：拿 t[0] 当模块名比
    会全漏；反过来只盯 `pure` 也会误判 —— cv2 这种「扩展包」（__init__.py + 一堆 .so/.pyd）
    的条目会被分到非 pure 段去。本函数返回命中的段名，命中不了返回 None。
    """
    if any(t[0] == mod or str(t[0]).startswith(mod + ".") for t in analysis.pure):
        return "pure"
    tail = "/" + mod.replace(".", "/") + "/"
    for coll in ("binaries", "datas"):
        for item in getattr(analysis, coll):
            joined = "/".join(str(part).replace("\\", "/") for part in item)
            if tail in "/" + joined or ("/" + mod.lower() + ".") in joined.lower():
                return coll
    return None


def _assert_engine_present(analysis):
    """算法层没进包 = 出个能跑但不能干活的空壳，这种「构建成功」比失败更难查。"""
    must = ["kernel", "kernel.shared.paths", "kernel.shared.inference", "kernel.shared.imageio",
            "kernel.engine.idphoto.matting", "kernel.engine.idphoto.face",
            "kernel.engine.idphoto.blur_check", "kernel.engine.idphoto.swap_bg",
            "kernel.capabilities", "kernel.api", "kernel.api.server", "kernel.api.handlers",
            "kernel.capabilities.registry", "kernel.cli", "kernel.engine.imagefix.geometry",
            "kernel.engine.imagefix.classical", "kernel.engine.imagefix.quadmodel",
            "kernel.engine.imagefix.textdewarp",
            "onnxruntime", "numpy", "PIL", "cv2"]
    if PACK_REMBG:
        must += ["rembg", "rembg.sessions", "pymatting"]
    found = {m: _where_bundled(analysis, m) for m in must}
    missing = [m for m, w in found.items() if w is None]
    print(f"[{NAME}] 必备模块落位： " + "  ".join(f"{m}@{found[m]}" for m in must))
    if missing:
        raise SystemExit(f"[{NAME}] 构建中止：以下模块不在包里 {missing}。"
                         "多半是 hiddenimports 的收包范围被改坏了（见本文件 _kernel_modules 的注释）。")


_assert_ui_free(a)
_assert_no_gpl_heif(a)
_assert_engine_present(a)
print(f"[{NAME}] torch 档：" + ("开（UVDoc pkl 回退可用，包体积翻倍；ONNX 档不受影响）" if PACK_TORCH else
      "关（默认）—— UVDoc 拉直仍走 ONNX（需 models\\imagefix\\uvdoc_best_model.onnx + onnxruntime），"
      "只失去 pkl+torch 回退；要开就装 torch 并 set ANTTOOLBOX_PACK_TORCH=1"))
print(f"[{NAME}] rembg 档：" + ("开（birefnet 自带权重可用，含 numba/llvmlite/scipy/scikit-image）"
      if PACK_REMBG else
      "关（默认）—— birefnet 档缺权重时由 capabilities 直接拒；要恢复就 set "
      "ANTTOOLBOX_PACK_REMBG=1"))
print(f"[{NAME}] 依赖图 {len(a.pure)} 模块 / datas {len(a.datas)} / binaries {len(a.binaries)}，"
      f"kernel 子模块 {len(KERNEL_MODULES)} 个，无 UI 框架。")

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name=NAME,
    debug=False,
    strip=False,
    upx=False,
    # 无控制台：内核是被宿主/脚本拉起的后台服务，双击或误启不该闪出个黑窗。
    # 代价由 pack/runtime_hook.py 兜住 —— 冻结态 sys.stdout/stderr 是 None 时接到
    # exe 旁的日志文件（写不进 exe 目录就退回 %TEMP%，与 paths.writable_dir 同一套回退），
    # 所以 print() 不会炸、门店排障也有一份能直接发给人的东西。
    # 反过来 console=True 会把黑窗留在每个门店机器上，还会在被拉起时闪一下。
    console=False,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name=NAME,
)
