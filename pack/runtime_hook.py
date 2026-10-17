# -*- coding: utf-8 -*-
"""蚂蚁工具箱内核 · 启动前兜底（由 anttoolbox-kernel.spec 的 runtime_hooks 挂载）。

证件照那份 hook 的思路照搬，但内核更要这三条，因为它天生没有窗口：

1. **stdout/stderr 落到 exe 旁的日志文件**。窗口化 exe（console=False）没有控制台，
   `sys.stdout` 是 `None`，任何一处 `print()` 都会炸成
   `AttributeError: 'NoneType' object has no attribute 'write'` —— 而进程已经起来了，
   宿主只会看到「点了没反应」。内核的日志更容易撞上 print：现役代码里 `rembg/bg.py`
   在缺 onnxruntime 时直接 print 再 sys.exit，`kernel/cli/__main__.py` 整个 status
   输出全靠 print。所以这里不给黑洞，给一份能直接发给人的文件。
2. **U2NET_HOME 必须在 `import rembg` 之前设好**，指到 exe 旁的 `models\\idphoto`
   （与 `kernel/shared/paths.py` 的冻结态默认值一致）。没设上 rembg 首次使用会自己去
   HuggingFace 拉 224MB：既是外发网络请求（§7 红线），也一定失败。
3. **未捕获异常写进「启动失败.log」**。console=False 下崩溃是彻底无声的；顺带顶掉
   PyInstaller 窗口化模式那个 MessageBox 报错框 —— 被宿主拉起的后台服务不该弹模态框。

日志目录沿用 `paths.writable_dir()` 的「写不进 exe 目录就退回 TEMP」回退：那是唯一的
沟通渠道，宁可落到 %TEMP% 也不能不写。**这份回退在本文件里重复实现了一遍，是刻意的** ——
hook 跑在内核代码之前，万一 `kernel.shared.paths` 自己就 import 失败（打包缺文件、
dll 不在位），报错渠道不能跟着一起死。改的时候两处一起改。
"""

import atexit
import datetime
import os
import sys
import tempfile
import traceback

LOG_NAME = "内核运行.log"
CRASH_NAME = "启动失败.log"
ENV_LOG = "ANTTOOLBOX_KERNEL_LOG"        # 0/off/no = 只走原 stream 不落盘；给了路径 = 用那个文件
MAX_LOG_BYTES = 8 * 1024 * 1024          # 长跑的服务不能把日志写成磁盘黑洞


class _Null:
    """日志也开不了时的兜底：宁可丢掉输出，也不能让 print() 炸掉进程。"""

    def write(self, *a):
        return 0

    def flush(self):
        pass

    def isatty(self):
        return False

    def fileno(self):
        raise OSError("no stream in frozen kernel")


class _Tee:
    """把一行同时交给原 stream（宿主/重定向在收）与日志文件（门店排障在看）。

    两个方向的写都吞异常：日志盘满了不能拖挂推理，宿主提前关掉管道
    （BrokenPipeError）也不能拖挂推理。
    """

    def __init__(self, stream, log):
        self._stream = stream
        self._log = log

    def write(self, text):
        if self._stream is not None:
            try:
                self._stream.write(text)
            except Exception:
                self._stream = None
        if self._log is not None:
            try:
                self._log.write(text)
            except Exception:
                self._log = None
        return len(text) if isinstance(text, str) else 0

    def flush(self):
        for target in (self._stream, self._log):
            try:
                if target is not None:
                    target.flush()
            except Exception:
                pass

    def isatty(self):
        if self._stream is not None:
            try:
                return bool(self._stream.isatty())
            except Exception:
                pass
        return False

    def fileno(self):
        # 交给原 stream 的 fd，让 tqdm/pooch 这类「按是不是终端决定要不要进度条」的代码
        # 拿到诚实的答案；没有控制台时报 UnsupportedOperation，比 AttributeError 好查。
        if self._stream is not None:
            return self._stream.fileno()
        raise OSError("kernel has no console in frozen mode")

    @property
    def encoding(self):
        return getattr(self._stream, "encoding", None) or "utf-8"

    def __getattr__(self, name):
        stream = self.__dict__.get("_stream")
        if stream is not None and hasattr(stream, name):
            return getattr(stream, name)
        raise AttributeError(name)


def _exe_dir():
    return os.path.dirname(os.path.abspath(sys.executable))


def _probe_writable(dir_):
    """与 paths._can_write 同一件事：真写一个文件再删掉，mkdir 成功不代表能写。"""
    try:
        os.makedirs(dir_, exist_ok=True)
        probe = os.path.join(dir_, ".write_test")
        with open(probe, "w", encoding="utf-8") as fh:
            fh.write("ok")
        os.remove(probe)
        return True
    except Exception:
        return False


def _fallback_dir():
    tmp = os.environ.get("TEMP") or os.environ.get("TMP")
    return tmp if tmp and os.path.isabs(tmp) else tempfile.gettempdir()


def _log_dir():
    exe = _exe_dir()
    for cand in (exe, _fallback_dir()):
        if _probe_writable(cand):
            return cand
    return None


def _open_log():
    """返回 (日志文件, 落盘位置说明)。失败返回 (None, 原因)，调用方自己吞掉。"""
    override = os.environ.get(ENV_LOG, "").strip()
    if override.lower() in ("0", "off", "no", "none"):
        return None, "落盘已用 %s=0 关掉" % ENV_LOG
    where = override if override and os.path.isabs(override) else None
    if where is None:
        d = _log_dir()
        if d is None:
            return None, "没有可写位置：试过 exe 目录与 TEMP"
        where = os.path.join(d, LOG_NAME)
    try:
        if os.path.isfile(where) and os.path.getsize(where) > MAX_LOG_BYTES:
            with open(where, "w", encoding="utf-8") as fh:
                fh.write("--- 日志超过 8MB，已截断 ---\n")
        fh = open(where, "a", encoding="utf-8", errors="replace", buffering=1)
        return fh, where
    except Exception as ex:
        return None, "日志打不开（%s: %s）" % (type(ex).__name__, ex)


def _write_crash(text):
    for d in (_log_dir(), _fallback_dir()):
        try:
            if d and _probe_writable(d):
                with open(os.path.join(d, CRASH_NAME), "w", encoding="utf-8") as fh:
                    fh.write(text)
                return os.path.join(d, CRASH_NAME)
        except Exception:
            continue
    return None


def _excepthook(kind, value, tb):
    text = "".join(traceback.format_exception(kind, value, tb))
    sys.stderr.write(text)
    try:
        _write_crash("[%s] 未捕获异常\n%s\n" % (
            datetime.datetime.now().isoformat(timespec="seconds"), text))
    except Exception:
        pass


def _stamp():
    return datetime.datetime.now().isoformat(timespec="seconds")


if getattr(sys, "frozen", False):
    # 2. rembg 的权重根目录必须在它被 import 之前定下来（paths.py 里同注；这里更早一层）。
    os.environ.setdefault("U2NET_HOME", os.path.join(_exe_dir(), "models", "idphoto"))

    log, log_where = _open_log()
    for name in ("stdout", "stderr"):
        original = getattr(sys, name, None)
        if original is None:
            setattr(sys, name, log or _Null())
        elif log is not None:
            setattr(sys, name, _Tee(original, log))

    sys.excepthook = _excepthook

    if log is not None:
        # argv 里可能带门店的照片文件名（含学生姓名），日志就在本机 exe 旁；
        # 要发给外面的人之前先看一眼这一行。
        try:
            log.write("%s 内核启动 exe=%s frozen=1 stdin=%s U2NET_HOME=%s argv=%s\n" % (
                _stamp(), sys.executable,
                "ok" if sys.stdin is not None else "None",
                os.environ.get("U2NET_HOME"), " ".join(sys.argv)))
        except Exception:
            pass
        atexit.register(lambda: (sys.stdout.flush(), sys.stderr.flush()))
    elif log_where:
        try:
            sys.stderr.write("%s 内核日志未落盘：%s\n" % (_stamp(), log_where))
        except Exception:
            pass
