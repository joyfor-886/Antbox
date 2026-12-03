"""打印：**不自研打印引擎**，只把参数预设好交给系统能力（§F12）。

macOS 走 CUPS 的 `lp`/`lpr`；Windows 分支在这里只是桩，**必须在 Windows 上实测**
（见 `windows_stub()` 的说明）。§12.4 讲得很直白：开发机是 mac，打印链路真正的
验收在 Windows，所以本模块把所有能测的东西（参数映射、门禁、渲染管线）都做成
纯函数 + 可注入 runner，方便单测；把不能测的东西（驱动对 print-color-mode、
print-scaling 的实际响应）明列为待验，**绝不当成已验证交付**。

缩放这条线是踩过的坑：默认「适合纸张」会让驱动把图重采样一次，字口直接发虚，
所以默认「实际大小 100%」（`print-scaling=none`），`fit/fill/full` 必须调用方点名。
"""

import platform
import re
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

from kernel.shared import imageio as _img
from kernel.shared import pdf as _pdf

SCALINGS = ("actual", "none", "fit", "fill", "shrink", "full")
DEFAULT_SCALING = "actual"               # = IPP print-scaling=none；**别改回 fit**
COLOR_MODES = ("color", "gray", "auto")
DUPLEX = ("simple", "long", "short")
NUP = (1, 2)

_LP_SCALING = {"actual": "none", "none": "none", "fit": "fit", "fill": "fill",
               "shrink": "shrink", "full": "full"}
# IPP / CUPS `orientation-requested` 的枚举值：3=portrait、4=landscape、
# 5=reverse-landscape、6=reverse-portrait。早先把 portrait/landscape 写反了
# （portrait→4、landscape→3），会把竖版页当横版送印；这里按标准改正。
_LP_ORIENT = {"portrait": "3", "landscape": "4", "reverse-portrait": "6",
              "reverse-landscape": "5", "auto": "3"}
_LP_DUPLEX = {"simple": "one-sided", "long": "two-sided-long-edge",
              "short": "two-sided-short-edge"}
_MEDIA = {"a4": "a4", "letter": "letter", "A4": "a4", "Letter": "letter",
          # 6 寸照片纸与 SRA3 用 CUPS/IPP 标准 media 名。其余预设（b5/16k…）
          # 仍故意不收：没有通用 media 名的值发给驱动只会静默失败，
          # 与其「看起来送印成功」，不如在 validate 里明确拒绝（§3.2.1）。
          "4x6": "na_index-4x6_4x6in",
          "sra3": "sra3"}


@dataclass
class PrintOptions:
    printer: str | None = None
    paper: str = "a4"
    orientation: str = "portrait"
    scaling: str = DEFAULT_SCALING       # 默认「实际大小 100%」
    color_mode: str = "auto"
    duplex: str = "simple"
    copies: int = 1
    nup: int = 1                         # 拼版由内核排（见 render_pages），不下发给驱动
    page_ranges: str | None = None
    dialog: bool = False                 # macOS: 走系统打印对话框（lpr -W ask）
    hold: bool = False                   # 先排队不启动，让店员在队列里再确认一次
    description: str | None = None
    margin_mm: float = _pdf.DEFAULT_MARGIN_MM
    dpi: int = _pdf.DEFAULT_DPI

    def validate(self) -> list[str]:
        """硬错误：值本身不合法。`force=True` 也不许绕过 —— 把 media=b5 发给驱动
        只会在对端静默失败，比在这里报错难查十倍。
        """
        errs: list[str] = []
        if self.paper not in _MEDIA:
            errs.append(f"纸张只支持 {sorted(_MEDIA)}，收到 {self.paper!r}")
        if self.scaling not in SCALINGS:
            errs.append(f"缩放只支持 {SCALINGS}，收到 {self.scaling!r}")
        if self.color_mode not in COLOR_MODES:
            errs.append(f"彩色模式只支持 {COLOR_MODES}，收到 {self.color_mode!r}")
        if self.duplex not in DUPLEX:
            errs.append(f"单双面只支持 {DUPLEX}，收到 {self.duplex!r}")
        if self.nup not in NUP:
            errs.append(f"拼版只支持 {NUP}合1，收到 {self.nup!r}")
        if int(self.copies) < 1:
            errs.append(f"份数至少 1，收到 {self.copies!r}")
        if self.orientation not in _LP_ORIENT:
            errs.append(f"方向只支持 {sorted(_LP_ORIENT)}，收到 {self.orientation!r}")
        try:
            _pdf.check_margin(self.margin_mm)
        except ValueError as ex:
            errs.append(str(ex))
        return errs

    def risky(self) -> list[str]:
        """合法但违反产品规则的选项：只有 `force=True` 才放行（§F12 缩放那条）。"""
        r = []
        if self.scaling in ("fit", "fill", "full"):
            r.append(f"缩放={self.scaling} 会由驱动重采样，字口会糊（§F12 禁止默认这样）；"
                     "确认要这样再用 force=True 送印")
        return r

    def warnings(self) -> list[str]:
        """能打印但要说清楚的代价。§6.7：彩色单页耗材 0.5–1.5 元，可能已高于 1 元/页售价。"""
        w = []
        if self.color_mode == "color":
            w.append("彩色打印耗材约 0.5–1.5 元/页（§6.7），可能已高于 1 元/页的对客价；"
                     "可切「转灰度打印」")
        if self.scaling == "actual" and self.dpi != _pdf.DEFAULT_DPI:
            w.append(f"实际大小 100% + dpi={self.dpi}：像素按 {self.dpi}dpi 排版，"
                     "与源图 300dpi 不一致时物理尺寸会变")
        if self.nup == 2:
            w.append("2合1 由内核拼版（不用驱动 number-up），每张逻辑页的物理尺寸减半")
        return w

    def as_dict(self) -> dict:
        return {**self.__dict__}


@dataclass
class PrintResult:
    ok: bool
    action: str
    platform: str
    argv: list[str] = field(default_factory=list)
    code: str = ""
    message: str = ""
    returncode: int | None = None
    stdout: str = ""
    stderr: str = ""
    job_id: str | None = None
    blocked_by: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {**self.__dict__}


def is_mac() -> bool:
    return platform.system() == "Darwin"


def is_windows() -> bool:
    return platform.system() == "Windows"


def system_has_lpr() -> bool:
    return shutil.which("lp") is not None


def build_lp_args(opts: PrintOptions) -> list[str]:
    """PrintOptions → CUPS `lp` 参数。纯函数，mac/单测都能逐条对着文档核。"""
    args: list[str] = []
    if opts.printer:
        args += ["-d", opts.printer]
    if int(opts.copies) > 1:
        args += ["-n", str(int(opts.copies))]
    if opts.hold:
        args += ["-H", "hold"]
    if opts.description:
        args += ["-t", opts.description]
    o = [f"media={_MEDIA.get(opts.paper, opts.paper)}",
         f"orientation-requested={_LP_ORIENT.get(opts.orientation, '3')}",
         f"print-scaling={_LP_SCALING.get(opts.scaling, 'none')}",
         f"sides={_LP_DUPLEX.get(opts.duplex, 'one-sided')}"]
    if opts.color_mode in ("color", "gray"):
        o.append(f"print-color-mode={'monochrome' if opts.color_mode == 'gray' else 'color'}")
    if opts.page_ranges:
        o.append(f"page-ranges={opts.page_ranges}")
    if opts.nup != 1:
        o.append("number-up=1")           # 拼版已在内核里排完，这里显式禁止驱动再排一次
    for item in o:
        args += ["-o", item]
    return args


def build_command(files, opts: PrintOptions) -> PrintResult:
    """构造命令但不执行。dialog=True 时走 `lpr -W ask`（系统打印对话框）。"""
    paths = [str(f) for f in files]
    if is_windows():
        return windows_stub(paths, opts)
    if not system_has_lpr():
        return PrintResult(ok=False, action="build", platform=platform.system(),
                           code="no_cups", message="本机没有 lp 命令，无法走系统打印")
    if opts.dialog:
        argv = ["lpr", "-W", "ask"]
        if opts.printer:
            argv += ["-P", opts.printer]
        if int(opts.copies) > 1:
            argv += ["-n", str(int(opts.copies))]
        if opts.hold:
            argv += ["-h"]
        return PrintResult(ok=True, action="dialog", platform=platform.system(),
                           argv=argv + ["--"] + paths,
                           message="已按系统打印对话框构造命令（macOS lpr -W ask）")
    return PrintResult(ok=True, action="submit", platform=platform.system(),
                       argv=["lp", *build_lp_args(opts), "--"] + paths,
                       message="已按 CUPS lp 构造命令")


def windows_stub(files, opts: PrintOptions) -> PrintResult:
    """Windows 分支：**只是桩，必须在 Windows 上实测，不得当作已验证交付。**

    待验的具体问题（mac 上答不了）：
      1. 走 PowerShell + `System.Printing`（PrintTicket 能设纸张/双面/灰度/份数/100% 缩放）
         还是 `Start-Process -Verb PrintTo`（后者只吃驱动预设，参数不可控）；
      2. `PrintTicket` 的 `DeviceScaling=None` 是否真等于「实际大小 100%」
         （多家驱动会把 None 解释成「按可打印区适配」，那就是 §F12 禁止的二次缩放）；
      3. `print-color-mode=monochrome` 在 HP/Canon/Epson 驱动上的灰度实现是否一致；
      4. 中文打印机名与 `--` 参数分隔在 PowerShell 引号规则下的转义；
      5. 缺纸/离线/取消任务的错误码回传形态（§F12 要求不得静默失败）。
    """
    return PrintResult(
        ok=False, action="windows-stub", platform="Windows", code="windows_pending",
        argv=[], message="Windows 打印分支未实现也未实测：需在 Windows 机器上按 "
                         "System.Printing 的 PrintTicket 实测纸张/双面/灰度/份数/"
                         "100% 缩放五项后再接线（本模块不作为已验证交付）。"
                         f"待打印文件 {len(files)} 个，预设 {opts.as_dict()}")


def list_printers(*, runner=subprocess.run) -> list[dict]:
    """列打印机：mac 走 `lpstat -p`，Windows 待验。解析不出就返回空表，不抛。"""
    if is_windows():
        return [{"name": None, "error": "Windows 取打印机列表未实测（用 Get-Printer）"}]
    if not system_has_lpr() and not shutil.which("lpstat"):
        return [{"name": None, "error": "本机没有 CUPS 命令行"}]
    try:
        r = runner(["lpstat", "-p", "-d"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError) as ex:
        return [{"name": None, "error": f"lpstat 跑不起来：{ex}"}]
    out = (r.stdout or "") + (r.stderr or "")
    found = [{"name": m.group(1),
              "state": "unknown",
              "default": None} for m in re.finditer(r"^printer\s+(\S+)", out, re.M)]
    dflt = re.search(r"system\s+default\s+destination:\s*(\S+)", out)
    if dflt:
        for p in found:
            if p["name"] == dflt.group(1):
                p["default"] = p["name"]
    if not found:
        return [{"name": None, "error": (out.strip() or "没有可用打印机")}]
    return found


def render_pages(pages, out_dir, opts: PrintOptions) -> list[Path]:
    """预览与打印**共用**这一份渲染：内核排好版面/边距/拼版后落成逐页 JPEG。

    §F12「预览所见即所打」要求两者同一管线；`nup` 也在这里消化掉，
    所以下发给驱动的永远是 `number-up=1`。
    """
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    sheets = _pdf.compose_sheet(pages, nup=opts.nup, page=opts.paper, dpi=opts.dpi,
                                margin_mm=opts.margin_mm,
                                orientation="landscape" if opts.orientation == "landscape"
                                else "keep")
    files: list[Path] = []
    for i, (canvas, _) in enumerate(sheets, 1):
        files.append(_img.save_image(canvas, out / f"sheet_{i:02d}.jpg", dpi=opts.dpi))
    return files


def render_arrays(pages, opts: PrintOptions) -> list["object"]:
    """只渲染成数组给界面当预览用，不落脚本文件（与 render_pages 同一套版面参数）。"""
    return [c for c, _ in _pdf.compose_sheet(pages, nup=opts.nup, page=opts.paper,
                                             dpi=opts.dpi, margin_mm=opts.margin_mm,
                                             orientation="landscape"
                                             if opts.orientation == "landscape" else "keep")]


def submit(files, opts: PrintOptions, *, needs_review=(), confirmed: bool = False,
           force: bool = False, dry_run: bool = True, runner=subprocess.run,
           on_job=None) -> PrintResult:
    """送印。`dry_run=True` 只构造命令（CI/mac 无打印机时就这么跑），不碰真硬件。

    C-1 已于 2026-10-18 改为提示：任一页处于「需人工确认」时**不阻断**，
    只把 warnings 带回结果；`confirmed` 保留为兼容参数，不再参与放行。
    """
    bad = opts.validate()
    risky = opts.risky()
    warns = opts.warnings()
    if bad:
        return PrintResult(ok=False, action="reject", platform=platform.system(),
                           code="bad_options", message="；".join(bad), warnings=warns)
    if risky and not force:
        return PrintResult(ok=False, action="reject", platform=platform.system(),
                           code="risky_scaling", message="；".join(risky), warnings=warns)
    review = set(needs_review)
    reviewed = [str(f) for f in files if Path(str(f)).name in review or str(f) in review]
    if reviewed:
        warns = warns + [f"{len(reviewed)} 页处于「需人工确认」或擦除质检不合格；"
                         "C-1 已改为提示，仍按当前结果送印"]
    cmd = build_command(files, opts)
    cmd.warnings = warns
    if cmd.code == "windows_pending":
        return cmd
    if not cmd.ok:
        return cmd
    if dry_run:
        cmd.message = "dry-run：" + cmd.message + f"；命令 {' '.join(cmd.argv[:6])} …"
        return cmd
    try:
        r = runner(cmd.argv, capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.SubprocessError) as ex:
        return PrintResult(ok=False, action=cmd.action, platform=cmd.platform, argv=cmd.argv,
                           code="spawn_failed", message=f"打印命令没跑起来：{ex}",
                           warnings=warns)
    m = re.search(r"(request id is \S+)", r.stdout or "")
    if on_job and m:
        on_job(m.group(1).split()[-1])
    return PrintResult(ok=r.returncode == 0, action=cmd.action, platform=cmd.platform,
                       argv=cmd.argv, code="ok" if r.returncode == 0 else "lp_failed",
                       message=(r.stdout or r.stderr or "").strip() or
                       ("任务已提交系统打印队列" if r.returncode == 0 else "提交失败"),
                       returncode=r.returncode, stdout=r.stdout or "", stderr=r.stderr or "",
                       job_id=(m.group(1).split()[-1] if m else None), warnings=warns)


def queue(job_id: str | None = None, *, runner=subprocess.run) -> PrintResult:
    """查队列；§F12 要求缺纸/卡纸/离线/被取消要能明确提示，不得静默失败。"""
    if is_windows():
        return PrintResult(ok=False, action="queue", platform="Windows",
                           code="windows_pending", message="Windows 队列查询未实测")
    try:
        argv = ["lpstat", "-l"] + ([job_id] if job_id else [])
        r = runner(argv, capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError) as ex:
        return PrintResult(ok=False, action="queue", platform=platform.system(),
                           code="spawn_failed", message=f"lpstat 跑不起来：{ex}")
    return PrintResult(ok=r.returncode == 0, action="queue", platform=platform.system(),
                       argv=argv, code="ok" if r.returncode == 0 else "lpstat_failed",
                       message=(r.stdout or r.stderr or "").strip(),
                       returncode=r.returncode, stdout=r.stdout or "", stderr=r.stderr or "")


def selftest() -> dict:
    """给 `cli status` 用：本机能验到哪一步就说到哪一步，剩下的写清是 Windows 待验。"""
    opt = PrintOptions()
    return {
        "platform": platform.system(),
        "lp_available": system_has_lpr(),
        "default_scaling": DEFAULT_SCALING,
        "options_ok": not opt.validate(),
        "sample_argv": build_command(["demo.jpg"], PrintOptions(
            printer="DemoPrinter", paper="a4", orientation="portrait", color_mode="gray",
            duplex="long", copies=2, nup=2)).argv,
        "printers": list_printers(),
        "verified_here": ["参数→lp 选项映射（纯函数，可单测）", "打印提示与参数校验", "渲染管线一致性"],
        "windows_pending": ["PrintTicket 的实际生效性（尤其 DeviceScaling=None）",
                            "灰度/双面/份数在各家驱动上的行为", "队列错误码与缺纸/离线提示",
                            "系统打印对话框（mac 用 lpr -W ask，Windows 侧形态不同）"],
    }
