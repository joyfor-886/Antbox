"""证件照算法层迁入内核后的钉子（M-1 第 3 步）。

三件事必须能被机器回答，而不是靠「我看过了」：

1. `matting / face / blur_check / swap_bg` 四个模块**能直接 import**：不拖 Qt、
   不靠 `sys.path` 魔法、不在导入期把 rembg 或 224MB 权重拉起来。
2. **缺权重是装机状态，不是程序故障**：`weight_ready()` 回 False、`weight_path()` 回
   None，都不抛异常（idphoto 的 `app.py --selftest` 就是把「我没放权重」抛成
   「N 项异常，把本文件发给我」的工单，这个坑不许进内核）。
3. `MODELS` 与 `BUILDERS` 的**不对称是有意的**，钉住它：`birefnet-general-lite` 在清单里
   但没有 builder，靠 `_rembg_runner` 兜；`rvm_mobilenetv3` 已下架（权重无商用授权）不进
   清单，但 builder 故意留着当对照基线。少了这些钉子，下一个人会以为漏写了一个 builder
   或者顺手把 `_rvm_runner` 删了。

另有一条**「只搬不改」的证据测试**：拿冻结源 `v9-algo-freeze` 逐行比，只允许白名单里
那几行（import 与权重寻址）不同 —— 算法本体被改动时这条会先炸。
"""

import ast
import difflib
import importlib
import os
import sys
from pathlib import Path

import pytest

from kernel.engine.idphoto import blur_check, face, matting, swap_bg
from kernel.shared import paths

ENGINE_DIR = Path(__file__).resolve().parents[1] / "engine" / "idphoto"
MODULE_NAMES = ("matting", "face", "blur_check", "swap_bg")

# 内核允许出现的第三方/标准库依赖。UI 框架一律不在其中（§10 铁律）。
ALLOWED_TOP_LEVEL_DEPS = {
    "numpy", "PIL", "cv2", "onnxruntime", "rembg", "shutil", "pathlib", "json",
    "argparse", "sys", "dataclasses", "datetime", "kernel", "itertools", "io",
    "os",      # matting: 把 U2NET_HOME 指到内核找到的权重目录（rembg 目录对齐，§7）
    "piexif",  # 只在 swap_bg.stamp_exif() 里可选使用，缺了只打印提示、不报错
}
UI_MODULES = {"PySide6", "PySide2", "PyQt5", "PyQt6", "qtpy", "tkinter"}

# 冻结源 v9-algo-freeze @ 71bd49f 的四个文件已内联进 baselines/source-v9-algo-freeze/，
# 因为 idphoto 原目录在 M-1 第 8 步删除了 —— 护栏不能依赖一个已经不存在的外部目录，
# 否则它会静默退化成 skip，而「只搬不改」这条恰恰是最需要长期有人守的。
FROZEN_SRC = Path(__file__).resolve().parent / "baselines" / "source-v9-algo-freeze"

# 「只搬不改」白名单：源侧被删掉的行 / 内核侧新增的行（去掉缩进后比对）。
# 全部落在三类：import 行、权重目录寻址、会话缓存失效登记（卸载模型前统一清会话）。
# 算法本体（数值逻辑、阈值、输入尺寸、量化方式、注释里的实测数据）一行都不在这里。
EXPECTED_DIFF = {
    "matting.py": {
        "removed": {
            "onnxruntime。两处的权重目录由 paths.py 给：开发态是 ~/.u2net 和 idphoto/models，",
            "import paths",
            "WEIGHTS = paths.WEIGHTS",
            "U2NET_DIR = paths.U2NET_DIR",
            "p = WEIGHTS / name",
            "if not p.exists():",
            'raise FileNotFoundError(f"缺少权重文件 {p}")',
            'for p in (WEIGHTS / f"{model}.onnx", WEIGHTS / f"{model}.tflite",',
            "U2NET_DIR / f\"{model}.onnx\"):",
            "if p.exists():",
        },
        "added": {
            "onnxruntime。权重目录由内核的 kernel.shared.paths 给：开发态是 kernel/models/idphoto",
            "（可用环境变量 ANTTOOLBOX_WEIGHT_DIRS 挂载历史目录）和 ~/.u2net，",
            "from kernel.shared import inference, paths",
            'WEIGHTS = paths.models_dir("idphoto")      # 内核约定：kernel/models/idphoto/',
            "U2NET_DIR = paths.u2net_dir()              # rembg 的目录，只为 birefnet-general-lite",
            '"""加载期定位：内核查找链里没有这个文件就报 WeightMissing（FileNotFoundError 的子类），',
            '文案自带「放哪儿」—— 缺权重是装机状态，不是程序故障。查找本身不抛，见 weight_path()。"""',
            'p = paths.weight_path(name, "idphoto")',
            "if p is None:",
            "raise inference.WeightMissing(",
            'name, [str(c) for c in paths.weight_candidates(name, "idphoto")][:2])',
            '"""查找语义不变：先 .onnx 再 .tflite，全不命中返回 None，**不抛异常**。',
            "目录换成内核查找链（models/idphoto → models → 挂载目录 → ~/.u2net），见 shared.paths。",
            '"""',
            'for suffix in (".onnx", ".tflite"):',
            'p = paths.weight_path(f"{model}{suffix}", "idphoto")',
            "if p is not None:",
    # 会话缓存失效登记：卸载/覆盖模型前统一清空的钩子（model_registry → inference.reset_all_caches）
            "def _reset_matting_caches() -> None:",
            "_REMBG_CACHE.clear()",
            "_ORT_CACHE.clear()",
            "inference.register_cache_reset(_reset_matting_caches)",
    # rembg 目录对齐：把内核查找链找到的权重目录交给只认 U2NET_HOME 的 rembg（§7 外发红线）
            "import os",
            "def _align_u2net_home(name):",
            '"""rembg 只认 U2NET_HOME（缺省 ~/.u2net），与内核查找链不是同一套；',
            "守卫按内核链放行后，这里把权重实际所在目录交给 rembg，",
            "否则开发态会出现「守卫说在位、rembg 却去 HuggingFace 自行下载」（§7 外发红线）。",
            '打包态 paths.py 顶层已设 U2NET_HOME，不覆盖。"""',
            'if os.environ.get("U2NET_HOME"):',
            "return",
            'w = paths.weight_path(f"{name}.onnx", "idphoto")',
            "if w is not None:",
            'os.environ.setdefault("U2NET_HOME", str(w.parent))',
            "_align_u2net_home(name)",
        },
    },
    "face.py": {
        "removed": {
            "from pathlib import Path",
            'WEIGHTS = Path(__file__).parent / "models" / "retinaface-resnet50.onnx"',
        },
        "added": {
            "from kernel.shared import paths",
            'WEIGHT_NAME = "retinaface-resnet50.onnx"',
            "# 权重位置改由内核查找链给（models/idphoto → models → 挂载目录 → ~/.u2net）。",
            "# 找不到时退回默认摆放位置，好让 blur_check.py --face 能如实说「放哪儿」；",
            '# 查找本身不抛异常，与原仓库那条硬编码路径同样的「是个路径而不是判决」。',
            'WEIGHTS = paths.weight_path(WEIGHT_NAME, "idphoto") or paths.models_dir("idphoto") / WEIGHT_NAME',
        },
    },
    "blur_check.py": {
        "removed": {
            "import face as _f",
            "EYE_SHARP_MIN = 160.0        # 有效锐度低于此 → 判糊。9 张清晰样张最小 243.3，留 1.52 倍余量；",
            "# 实测该值能抓住 σ≥3 的全部、σ≥2 的大部分，抓不住 σ≤1.5 的轻糊",
        },
        "added": {
            "from kernel.engine.idphoto import face as _f",
            "EYE_SHARP_MIN = 100.0        # 有效锐度低于此 → 判糊。2026-10-20 用 21 张门店客片重标：",
            "# 眼区真糊 82 / 可用最低 107，取 100 只拦真糊（宁可漏判不误杀）。",
        },
    },
    "swap_bg.py": {
        "removed": {"import matting"},
        "added": {
            "from kernel.engine.idphoto import matting",
            'def refine_alpha(rgb, alpha01, *, bg=None, radius=3.0):',
            '"""零权重边缘净化：把软 alpha 斜坡按局部前景色投影收成发丝级边缘。',
            '抠图模型在发丝/背景交界给的是几十行宽的半透明斜坡（实测胡刚发顶 alpha',
            '0.03→0.32 缓升 50 行），换底后表现为灰色光晕、细白发丝被吞。这里只动半透明带',
            '(0.05, 0.95)，用「窗口内置信前景色的局部均值 F」与「置信背景局部均值 B」对',
            "每个边缘像素的颜色 C 做投影：a' = (C−B)·(F−B) / |F−B|² —— 颜色贴近发丝就抬",
            'alpha（救回被吞的发丝），贴近旧底就压低（去掉光晕）。F≈B（无颜色对比，如白发',
            '对白底）时不投影，保住模型原有的判断。核心区 (a≥0.95) 与背景 (a≤0.05) 不动。',
            '纯 numpy/cv2，零权重，不引入新依赖。',
            '"""',
            'import cv2',
            'a = np.clip(alpha01, 0.0, 1.0).astype(np.float32)',
            'edge = (a > 0.05) & (a < 0.95)',
            'if not edge.any():',
            'return a',
            'rgb32 = rgb.astype(np.float32)',
            '# 局部前景色 F：只在 a>0.5 的置信区内取色，归一化卷积平滑（不发散进背景）',
            'fg_mask = (a > 0.5).astype(np.float32)',
            'if float(fg_mask.sum()) < 50:',
            'return a',
            'fg_rgb = rgb32 * fg_mask[..., None]',
            'fg_sum = cv2.GaussianBlur(fg_rgb, (0, 0), radius)',
            'fg_w = cv2.GaussianBlur(fg_mask, (0, 0), radius)[..., None]',
            'F = fg_sum / np.clip(fg_w, 1e-4, None)',
            '# 局部背景色 B：置信背景 (a<=0.05) 的局部均值；窗口里没有就退回整体旧底色',
            'if bg is None:',
            'bg = np.array([255.0, 255.0, 255.0], np.float32)',
            'bg_mask = (a <= 0.05).astype(np.float32)',
            'bg_rgb = rgb32 * bg_mask[..., None]',
            'b_sum = cv2.GaussianBlur(bg_rgb, (0, 0), radius)',
            'b_w = cv2.GaussianBlur(bg_mask, (0, 0), radius)[..., None]',
            'B = np.where(b_w > 1e-3, b_sum / np.clip(b_w, 1e-4, None), bg[None, None, :])',
            'd = F - B',
            'd2 = (d * d).sum(axis=2)',
            '# 颜色对比太小（白发对白底之类）不投影，保住模型判断',
            'ok = (d2 > 250.0) & edge',
            'if not ok.any():',
            'return a',
            'a_proj = ((rgb32 - B) * d).sum(axis=2) / np.clip(d2, 1e-4, None)',
            'out = np.where(ok, np.clip(a_proj, 0.0, 1.0), a)',
            'return out.astype(np.float32)',
            'alpha = refine_alpha(rgb, alpha, bg=old_bg)   # 零权重边缘净化：收软斜坡、救发丝',
        },
    },
}


def _imported_names(path: Path) -> set[str]:
    """源码里出现过的顶层模块名（含函数内的延迟 import，一个都不放过）。"""
    tree = ast.parse(path.read_text("utf-8"), filename=str(path))
    out: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            out |= {alias.name.split(".")[0] for alias in node.names}
        elif isinstance(node, ast.ImportFrom):
            if node.level == 0 and node.module:
                out.add(node.module.split(".")[0])
    return out


# ---------- ① 能 import：无 Qt、无 sys.path 魔法、导入期不拉重依赖 ----------

@pytest.mark.parametrize("name", MODULE_NAMES)
def test_module_lives_in_kernel_and_imports_cleanly(name):
    mod = importlib.import_module(f"kernel.engine.idphoto.{name}")
    assert mod.__name__ == f"kernel.engine.idphoto.{name}"
    assert Path(mod.__file__).resolve().parent == ENGINE_DIR.resolve()


def test_rembg_home_aligned_to_kernel_weight_dir(tmp_path, monkeypatch):
    """守卫按内核查找链放行，rembg 却只认 U2NET_HOME；不对齐就会「守卫说在位、
    rembg 去 HuggingFace 自行下载」（§7 外发红线）。"""
    w = tmp_path / "birefnet-general-lite.onnx"
    w.write_bytes(b"x")
    monkeypatch.delenv("U2NET_HOME", raising=False)
    monkeypatch.setattr(matting.paths, "weight_path", lambda name, module: w)
    matting._align_u2net_home("birefnet-general-lite")
    assert os.environ.get("U2NET_HOME") == str(tmp_path)   # teardown 由 monkeypatch.delenv 还原


def test_rembg_home_respects_explicit_env(tmp_path, monkeypatch):
    custom = str(tmp_path / "custom")
    monkeypatch.setenv("U2NET_HOME", custom)
    monkeypatch.setattr(matting.paths, "weight_path", lambda name, module: tmp_path / f"{name}")
    matting._align_u2net_home("birefnet-general-lite")
    assert os.environ["U2NET_HOME"] == custom


def test_rembg_home_untouched_when_weight_missing(monkeypatch):
    monkeypatch.delenv("U2NET_HOME", raising=False)
    monkeypatch.setattr(matting.paths, "weight_path", lambda name, module: None)
    matting._align_u2net_home("birefnet-general-lite")
    assert "U2NET_HOME" not in os.environ


@pytest.mark.parametrize("name", MODULE_NAMES)
def test_no_ui_framework_and_no_sys_path_magic(name):
    src = (ENGINE_DIR / f"{name}.py").read_text("utf-8")
    assert "sys.path" not in src, f"{name}.py 里不许出现 sys.path 魔法"
    deps = _imported_names(ENGINE_DIR / f"{name}.py")
    assert not (deps & UI_MODULES), f"{name}.py 依赖了 UI 框架：{sorted(deps & UI_MODULES)}"
    assert deps <= ALLOWED_TOP_LEVEL_DEPS, f"{name}.py 冒出没登记过的依赖：{sorted(deps - ALLOWED_TOP_LEVEL_DEPS)}"


def test_importing_engine_does_not_pull_ui_or_rembg():
    """内核要能在无显示环境跑；rembg 只在 birefnet 真被用时才延迟加载（224MB 档）。"""
    assert not (set(sys.modules) & UI_MODULES)
    for banned in ("PySide6", "PySide2", "PyQt5", "PyQt6"):
        assert banned not in sys.modules
    assert "rembg" not in sys.modules, "rembg 被导入期拉起来了，启动成本与离线红线都要重新审"


def test_blur_check_runs_without_weights_and_without_ui():
    """纯 OpenCV 段不依赖任何权重：给一张无脸图也要给出结构化判定（region 退到 center）。"""
    import numpy as np

    rgb = np.zeros((900, 700, 3), np.uint8)
    rgb[:, :, :] = (200, 200, 205)
    result = blur_check.assess(rgb, None)
    assert set(result) >= {"passes", "issues", "values", "region"}
    assert result["region"] == "center"
    assert result["values"]["long_side"] == 900
    assert all(i["code"] in blur_check.ISSUES for i in result["issues"])


# ---------- ② 缺权重是状态，不是异常工单 ----------

ABSENT = "no-such-model-not-installed"


def test_weight_ready_is_false_not_an_exception_when_missing(monkeypatch):
    monkeypatch.setattr(paths, "_EXTRA_DIRS", [])
    assert matting.weight_path(ABSENT) is None                 # 查找本身永不抛
    assert matting.weight_ready(ABSENT) is False               # 缺就是 False，不是异常


def test_weight_lookup_survives_missing_models_dir(monkeypatch, tmp_path):
    """整棵 models 目录都不存在（空装机）时也只回 False —— weights_status() 同一条铁律。"""
    monkeypatch.setattr(paths, "MODELS_ROOT", tmp_path / "还没有这个目录")
    monkeypatch.setattr(paths, "_EXTRA_DIRS", [])
    monkeypatch.setenv("U2NET_HOME", str(tmp_path / "也没有这个目录"))
    assert matting.weight_path("modnet") is None
    assert matting.weight_ready("modnet") is False


def test_loading_a_missing_weight_reports_where_to_put_it(monkeypatch):
    """真去加载才报错，而且报的是「缺文件、放哪儿」，不是「程序坏了」的工单。"""
    monkeypatch.setattr(paths, "_EXTRA_DIRS", [])
    with pytest.raises(matting.inference.WeightMissing) as excinfo:
        matting._weight(f"{ABSENT}.onnx")
    message = str(excinfo.value)
    assert "不是异常故障" in message and "放到以下任一位置后重试" in message
    assert isinstance(excinfo.value, FileNotFoundError)       # 与原实现同类，调用方不必改


def test_weight_ready_true_when_weight_is_registered(tmp_path):
    """反向也要成立：挂上目录 + 放对文件名，查找链就得认。"""
    (tmp_path / f"{ABSENT}.onnx").write_bytes(b"stub")
    paths.register_weights_dir(tmp_path)
    try:
        assert matting.weight_ready(ABSENT) is True
        assert matting.weight_path(ABSENT) == tmp_path / f"{ABSENT}.onnx"
    finally:
        paths._EXTRA_DIRS[:] = [(d, m) for d, m in paths._EXTRA_DIRS if d != tmp_path]


def test_face_weight_lookup_never_raises_at_import():
    """face.WEIGHTS 是「路径」而不是「判决」：装了给真位置，没装给默认摆放位置。"""
    assert face.WEIGHT_NAME == "retinaface-resnet50.onnx"
    assert face.WEIGHTS.name == face.WEIGHT_NAME
    found = paths.weight_path(face.WEIGHT_NAME, "idphoto")
    assert face.WEIGHTS == (found or paths.models_dir("idphoto") / face.WEIGHT_NAME)
    assert isinstance(face.WEIGHTS.exists(), bool)            # blur_check --face 直接用它


# ---------- ③ MODELS / BUILDERS / rembg 兜底的不对称是有意的 ----------

def test_models_list_contents():
    assert [key for key, _, _ in matting.MODELS] == ["modnet", "birefnet-general-lite"]
    for key, label, note in matting.MODELS:
        assert key and label and note, f"{key} 的显示名或备注不能空着"


def test_birefnet_has_no_builder_on_purpose():
    """清单里有 birefnet-general-lite 但 BUILDERS 里没有 —— 它走 rembg，不是漏写。"""
    assert "birefnet-general-lite" not in matting.BUILDERS
    assert "birefnet-general-lite" in [k for k, _, _ in matting.MODELS]


def test_retired_rvm_builder_is_kept_as_reference_baseline():
    """rvm_mobilenetv3 已下架（权重无商用授权）：不进清单，但 builder 故意留着做对照。"""
    assert "rvm_mobilenetv3" in matting.BUILDERS
    assert "rvm_mobilenetv3" not in [k for k, _, _ in matting.MODELS]


def test_runner_dispatch_uses_builder_for_known_and_rembg_for_rest(monkeypatch):
    """分派规则钉死：BUILDERS 里有的一律直接跑 onnxruntime，其余一律 rembg 兜底。

    桩替身换掉整张 BUILDERS 表，避免测试去加载 26MB/224MB 权重。
    """
    seen: list[tuple[str, str]] = []

    def ort_builder(key):
        def build():
            seen.append(("ort", key))
            return lambda rgb, post=False: key
        return build

    def rembg_stub(name):
        seen.append(("rembg", name))
        return lambda rgb, post=False: name

    monkeypatch.setattr(matting, "BUILDERS", {k: ort_builder(k) for k in matting.BUILDERS})
    monkeypatch.setattr(matting, "_rembg_runner", rembg_stub)
    monkeypatch.setattr(matting, "_CACHE", {})

    assert matting.get_runner("modnet")(None) == "modnet"
    assert matting.get_runner("birefnet-general-lite")(None) == "birefnet-general-lite"
    assert matting.get_runner("rvm_mobilenetv3")(None) == "rvm_mobilenetv3"
    assert seen == [("ort", "modnet"), ("rembg", "birefnet-general-lite"),
                    ("ort", "rvm_mobilenetv3")]
    # 清单里的每一个模型都必须真的走到一条分派支路（builder 或 rembg 兜底），
    # 谁也不要以为 birefnet-general-lite 少写了一个 builder 就顺手补一个。
    for key in [k for k, _, _ in matting.MODELS]:
        assert ("ort", key) in seen or ("rembg", key) in seen


# ---------- ④「只搬不改」的证据：与冻结源逐行比，只许白名单里的行不同 ----------

@pytest.mark.skipif(not FROZEN_SRC.is_dir(), reason=f"本机没有冻结源仓库 {FROZEN_SRC}")
@pytest.mark.parametrize("name", MODULE_NAMES)
def test_only_allowlisted_lines_differ_from_frozen_source(name):
    src_file = FROZEN_SRC / f"{name}.py"
    if not src_file.is_file():
        pytest.skip(f"冻结源缺 {name}.py")
    a = [ln.strip() for ln in src_file.read_text("utf-8").splitlines()]
    b = [ln.strip() for ln in (ENGINE_DIR / f"{name}.py").read_text("utf-8").splitlines()]
    removed: set[str] = set()
    added: set[str] = set()
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        removed |= {ln for ln in a[i1:i2] if ln}
        added |= {ln for ln in b[j1:j2] if ln}
    expect = EXPECTED_DIFF[f"{name}.py"]
    assert removed == {ln.strip() for ln in expect["removed"]}, f"{name} 多了白名单外的删行"
    assert added == {ln.strip() for ln in expect["added"]}, f"{name} 多了白名单外的增行"
