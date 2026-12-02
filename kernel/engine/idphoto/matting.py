"""抠图模型统一适配层：每个模型都返回 alpha(H,W) float32 0..1，尺寸与输入一致。

    runner = matting.get_runner("modnet")
    alpha = runner(rgb)          # rgb 是 HxWx3 uint8

rembg 系（birefnet-general-lite）走 rembg 的 session，其余（MODNet / RVM）直接跑
onnxruntime。权重目录由内核的 kernel.shared.paths 给：开发态是 kernel/models/idphoto
（可用环境变量 ANTTOOLBOX_WEIGHT_DIRS 挂载历史目录）和 ~/.u2net，
打包版统一是 exe 旁的 models\。
"""

import os
import shutil
from pathlib import Path

import numpy as np
from PIL import Image

from kernel.shared import inference, paths

WEIGHTS = paths.models_dir("idphoto")      # 内核约定：kernel/models/idphoto/
U2NET_DIR = paths.u2net_dir()              # rembg 的目录，只为 birefnet-general-lite

_REMBG_CACHE = {}
_ORT_CACHE = {}


def _reset_matting_caches() -> None:
    _REMBG_CACHE.clear()
    _ORT_CACHE.clear()


inference.register_cache_reset(_reset_matting_caches)


# ---------- rembg 系 ----------

def _align_u2net_home(name):
    """rembg 只认 U2NET_HOME（缺省 ~/.u2net），与内核查找链不是同一套；
    守卫按内核链放行后，这里把权重实际所在目录交给 rembg，
    否则开发态会出现「守卫说在位、rembg 却去 HuggingFace 自行下载」（§7 外发红线）。
    打包态 paths.py 顶层已设 U2NET_HOME，不覆盖。"""
    if os.environ.get("U2NET_HOME"):
        return
    w = paths.weight_path(f"{name}.onnx", "idphoto")
    if w is not None:
        os.environ.setdefault("U2NET_HOME", str(w.parent))


def _rembg_runner(name):
    from rembg import new_session, remove
    _align_u2net_home(name)

    def run(rgb, post=False):
        sess = _REMBG_CACHE.get(name) or _REMBG_CACHE.setdefault(name, new_session(name))
        m = np.asarray(remove(Image.fromarray(rgb), session=sess,
                              only_mask=True, post_process_mask=post), dtype=np.float32)
        if m.ndim == 3:
            m = m[..., 3]
        return m / 255.0

    return run


# ---------- 通用小工具 ----------

def _ort(path):
    import onnxruntime as ort
    key = str(path)
    if key not in _ORT_CACHE:
        _ORT_CACHE[key] = ort.InferenceSession(key, providers=["CPUExecutionProvider"])
    return _ORT_CACHE[key]


def _resize_alpha(a, size):
    """alpha 0..1 缩放到 (w,h)。"""
    im = Image.fromarray((np.clip(a, 0, 1) * 255).astype(np.uint8))
    return np.asarray(im.resize(size, Image.BILINEAR), dtype=np.float32) / 255.0


def _fit_side(src, max_side=1024, multiple=32):
    """等比缩到长边 <= max_side，且宽高都是 multiple 的倍数。"""
    w, h = src
    s = min(1.0, max_side / max(w, h))
    return (max(multiple, int(w * s) // multiple * multiple),
            max(multiple, int(h * s) // multiple * multiple))


def _weight(name):
    """加载期定位：内核查找链里没有这个文件就报 WeightMissing（FileNotFoundError 的子类），
    文案自带「放哪儿」—— 缺权重是装机状态，不是程序故障。查找本身不抛，见 weight_path()。"""
    p = paths.weight_path(name, "idphoto")
    if p is None:
        raise inference.WeightMissing(
            name, [str(c) for c in paths.weight_candidates(name, "idphoto")][:2])
    return p


# ---------- MODNet ----------

def _modnet_runner():
    sess = _ort(_weight("modnet.onnx"))
    inp = sess.get_inputs()[0].name

    def run(rgb, post=False):
        im = Image.fromarray(rgb).resize((512, 512), Image.BILINEAR)
        x = (np.asarray(im, np.float32) - 127.5) / 127.5
        out = sess.run(None, {inp: x.transpose(2, 0, 1)[np.newaxis, ...]})[0][0, 0]
        return _resize_alpha(out, (rgb.shape[1], rgb.shape[0]))

    return run


# ---------- RVM ----------

def _rvm_runner():
    sess = _ort(_weight("rvm_mobilenetv3.onnx"))
    names = {i.name for i in sess.get_inputs()}

    def run(rgb, post=False):
        w, h = _fit_side((rgb.shape[1], rgb.shape[0]), max_side=1024)
        im = Image.fromarray(rgb).resize((w, h), Image.BILINEAR)
        src = np.asarray(im, np.float32).transpose(2, 0, 1)[np.newaxis, ...] / 255.0
        feeds = {"src": src, "downsample_ratio": np.array([1.0], np.float32)}
        for name, ch, div in (("r1i", 16, 2), ("r2i", 20, 4), ("r3i", 40, 8), ("r4i", 64, 16)):
            if name in names:
                feeds[name] = np.zeros((1, ch, h // div, w // div), np.float32)
        pha = sess.run(None, feeds)[1][0, 0]
        return _resize_alpha(pha, (rgb.shape[1], rgb.shape[0]))

    return run


# ---------- 模型清单 ----------

# key, 界面显示名（下拉框宽度有限）, 备注（体积 / 单张耗时 / 取舍）
# 耗时是本机 CPU 实测区间（三张样片 1051×1500 / 690×1035 / 960×1438），不是估算。
# 其余候选（u2net_human_seg / u2netp / silueta / PP-HumanSeg / MediaPipe / hivision 微调权重）
# 已实测淘汰并删掉，理由见每条备注对应的失效模式；别因为它们体积小就加回来。
MODELS = [
    ("modnet", "MODNet", "26MB · 0.2–0.3s/张 · 512px 推理，飘丝保得住、批量最快，当前默认；亮底照片头顶会有一圈浅色光晕"),
    ("birefnet-general-lite", "BiRefNet-lite", "224MB · 7–15s/张 · 边缘最干净：发饰、单根发丝完整，无光晕无残留；"
     "代价是常驻内存约 7GB、慢 30–70 倍，留给单张精修，别拿来跑整批"),
    # rvm_mobilenetv3 已下架、不进包（权重无商用授权，见 pack/assemble.py 同注）。
    # 下面 BUILDERS 里的 _rvm_runner 故意留着：它是「不打洞不吃肉」那一档的对照基线，
    # 换替代时要拿真实发丝样张跟它比，别顺手删掉。
]

BUILDERS = {
    "modnet": _modnet_runner,
    "rvm_mobilenetv3": _rvm_runner,
}

_CACHE = {}


def get_runner(model):
    """返回 runner(rgb, post=False) -> alpha(H,W) float32 0..1。"""
    if model in _CACHE:
        return _CACHE[model]
    _CACHE[model] = fn = BUILDERS[model]() if model in BUILDERS else _rembg_runner(model)
    return fn


def weight_path(model):
    """查找语义不变：先 .onnx 再 .tflite，全不命中返回 None，**不抛异常**。
    目录换成内核查找链（models/idphoto → models → 挂载目录 → ~/.u2net），见 shared.paths。
    """
    for suffix in (".onnx", ".tflite"):
        p = paths.weight_path(f"{model}{suffix}", "idphoto")
        if p is not None:
            return p
    return None


def weight_ready(model):
    return weight_path(model) is not None


def install_weight(model, src):
    """把已下载的权重放进 models/ 或 ~/.u2net/。"""
    src = Path(src)
    dst = (WEIGHTS if model in BUILDERS else U2NET_DIR) / src.name
    dst.parent.mkdir(parents=True, exist_ok=True)
    if not src.samefile(dst):
        shutil.copy2(src, dst)
    return dst
