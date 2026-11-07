# 蚂蚁工具箱（AntBox）内核 · 打包（pack/）

**只能在 Windows 上出交付包**：PyInstaller 不能跨平台编译。macOS 上跑这份 spec 只能证明
「spec 本身不炸、冻结态逻辑走得通」，产出的 `anttoolbox-kernel` 是 Mach-O，不是门店机器上
能用的东西。mac 上验内核请直接 `python -m kernel.api` / `python -m kernel.cli`。

| 文件 | 干什么 |
|---|---|
| `anttoolbox-kernel.spec` | 内部文件名暂不改；PyInstaller 配置。入口 `kernel/api/__main__.py`（HTTP 服务本体），进程名 `anttoolbox-kernel`（ANTBOX.md §4.1，不可变；内部标识暂沿用 anttoolbox*） |
| `runtime_hook.py` | 冻结态启动前兜底：stdout/stderr 落日志、`U2NET_HOME` 提前设好、崩溃写「启动失败.log」 |
| `assemble.py` | 把 dist 拼成绿色包：拷权重到 `models\<module>\` → 清清单外 → 压 zip |

---

## 一、Windows 上的步骤

```bat
cd anttoolbox

rem 0) 权重不进版本库（kernel\models\** 已被 ignore）：构建机先放好
rem    kernel\models\docscan\{docquadnet256.ort, uvdoc_best_model.onnx}
rem    kernel\models\idphoto\{modnet.onnx, face_detection_yunet_2023mar.onnx}
rem    或在另一处权重目录上 set ANTTOOLBOX_WEIGHT_DIRS=D:\weights
rem    出包前先确认这两个目录里文件名都在（可选件缺了只会降级，不会拦构建）

rem 1) 干净 venv（别复用证件照那个 .venv，那个装着 PySide6 655MB）
py -3.13 -m venv .venv
.venv\Scripts\python.exe -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple ^
    numpy pillow opencv-python-headless "rembg[cpu]" pymatting scikit-image scipy ^
    numba llvmlite piexif jsonschema platformdirs pooch requests packaging ^
    pypdfium2 onnxruntime pyinstaller
rem 2) 出 exe（产物在 pack\dist\anttoolbox-kernel\）
.venv\Scripts\pyinstaller.exe pack\anttoolbox-kernel.spec --noconfirm

rem 3) 拼包 + 压 zip（产物在 pack\release\anttoolbox-kernel.zip）
.venv\Scripts\python.exe pack\assemble.py
```

`assemble.py` 常用开关：`--weights-dir DIR`（可重复，权重出处）、`--dry-run`（只报告将拷贝/
删除什么，一个字节不动）、`--skip-zip`、`--allow-missing`（缺必需权重也继续，只用于流程演练，
**别拿去出货**）、`--no-default-dirs`（只认显式目录，不去 `~/.u2net` 和兄弟仓库里捞遗留文件）。
`--dry-run` 仍要求 `pack\dist` 已存在（它是拼包演练，不是权重预检）；只想先验权重，直接看
`kernel\models\docscan` 与 `kernel\models\idphoto` 里的文件名即可。

几个依赖为什么在名单上：

- `pypdfium2`：D-3 决定读 PDF 首页要起它（几 MB，BSD-3 + PDFium/BSD-3、无 GPL，**随包**）。
  `pillow-heif` **不在名单里**：它的源码是 BSD-3、但二进制 wheel 是 GPLv2（捆 libheif/libde265/x265），
  随闭源产品分发有合规风险，故 HEIC 不随包，缺依赖时内核如实回 `missing_dependency` 并给
  「自行安装 / 让家长改存 JPG」两条路（见 ANTBOX.md D-3 2026-11-07 更新）。
- `opencv-python-headless` 而不是 `opencv-python`：内核没有 GUI，headless 少拖一套窗口栈。
- **名单里没有 torch**，见第三节。

## 二、产物长什么样

```
anttoolbox-kernel\
├─ anttoolbox-kernel.exe        进程名固定，console=False，起来就是 127.0.0.1:26791 的服务
├─ _internal\                   Python 与依赖的 dll/pyd；别删、别挪、买家不用管
├─ models\
│  ├─ idphoto\                  modnet / yunet / birefnet-lite + 放这里.txt
│  ├─ docscan\                  docquadnet256.ort / uvdoc_best_model.onnx（均 optional）+ 放这里.txt
│  └─ 平铺文件                  查找链也认（paths.weight_candidates 的第二站）
├─ 内核运行.log                 第一次跑之后出现；stdout/stderr 的落盘副本
├─ 启动失败.log                 正常情况下没有；出现 = 未捕获异常（hook 写的）
├─ 蚂蚁工具箱内核-起不来.txt     正常情况下没有；出现 = 端口绑不上（server.py 的 write_note）
└─ 自检.bat                     exe --json-status > 自检结果.txt 并打开
```

权重**永远在 exe 旁边，不在 exe 里，也不在 `_internal` 里**：买家要能自己看见并换 `models\`，
重打包用不着带上几百 MB，门店补档只拷这个目录。运行时位置由 `kernel/shared/paths.py` 决定。

清单以 `pack/assemble.py` 的 `MANIFEST` 为准；与 `paths.EXPECTED_WEIGHTS` 只有一处刻意差异：
`uvdoc_best_model.pkl` 登记在 EXPECTED 里只给开发机回退，**不发包**。docscan 现在实际出货两件，
都标 optional，缺席时能力层如实降级：

- `docquadnet256.ort` —— DocQuadNet-256 四角初值（Apache-2.0，13MB）。缺席 = 找边只用经典档。
- `uvdoc_best_model.onnx` —— UVDoc 拉直（MIT，32MB）。缺席 = 拉直只用文本行档，或原样返回。

DocAligner 的三枚找边权重 2026-10-17 已出局，**不进包、也不许作为「等价替代」下载回来**。
清单内每件权重会连同名 `.provenance.json` 一起拷；往 `models\docscan\` 塞清单外的文件，
仍会被拼包的第二步删掉。

## 三、几个决定，改动前请先读这段

**入口 = HTTP 服务，不是 CLI。** 打包出来那个进程是宿主拉起的本地服务（`kernel/api/`，
只用标准库 `ThreadingHTTPServer`）。CLI（`kernel.cli`）照样收进包里（`collect_submodules`），
但 exe 的 argv 形状是服务的形状：无参数 = 起服务，`--json-status` = 只打一份状态报告后退出。

**`console=False` + 日志落盘。** 内核是被宿主/脚本拉起的后台服务，双击或误启不该闪出黑窗。
代价由 `runtime_hook.py` 兜：冻结态 `sys.stdout/stderr` 是 `None` 时接到 exe 旁的 `内核运行.log`，
已经有 stream（从 cmd 起、被宿主用管道拉起、或 `> 文件` 重定向）时**双写** —— 管道/重定向里
拿到干净内容，日志里留一份副本（mac 实测：重定向文件是纯 JSON，banner 行只进日志）。
落点沿用 `paths.writable_dir()` 的回退：exe 目录写不进就退 `%TEMP%`，**唯一的沟通渠道不许静默消失**。
回退逻辑在 hook 里重复实现了一遍是刻意的：hook 跑在内核代码之前，万一 `kernel.shared.paths`
自己就 import 失败，报错渠道不能跟着一起死。改的时候两处一起改。

`disable_windowed_traceback` 故意没开：PyInstaller 自带的窗口化报错框只在「启动器自己崩、
日志文件还没建立」那种情况下才是唯一信号，留著比关掉好。

**端口 `127.0.0.1:26791`，绑不上就明确失败退出。** 这条由 `kernel/api/server.py` 实现：
`BindFailedError` → `main()` 打提示到 stderr 并 **返回 2**，`_bind_hint()` 原文写着
「内核**不会自动换端口**」，非回环 `--host` 直接 `KernelError`。打包层不改这件事，
只负责「冻结态下它仍然是这个行为」—— 见第四节第 5 条。宿主按固定端口找它，
静默换端口等于服务没起而没人知道。

**torch 默认不进包（`ANTTOOLBOX_PACK_TORCH`），但拉直不靠它。** UVDoc 运行态默认走 ONNX
（`uvdoc_best_model.onnx` + onnxruntime，两者都在包里），torch 只服务开发机的 `.pkl` 回退。
所以默认包**不带 torch 也能拉直**，前提是 `models\docscan\uvdoc_best_model.onnx` 在位；
只有想启用 pkl 回退时才 `pip install torch` + `set ANTTOOLBOX_PACK_TORCH=1`（CPU torch 打进
`_internal` 是 700MB～1GB，绿色包直接翻倍，§9 的成本线里没有这一笔）。`uvdoc_net` 仍从收集
名单里摘掉——它是「顶层 import torch 必然失败」的模块，只影响 pkl 那条回退路，摘掉无副作用。

**不用 UPX。** 压缩过的 dll 是杀软误报的头号来源，绿色版被人举报「有病毒」最难解释。
**不打安装器。** 解压即用、不要管理员权限、出事整个文件夹删掉。
**没有 Qt。** PySide6 的 datas / metadata / excludes 全部删掉了；构建期 `_assert_ui_free()`
扫依赖图三种 TOC（pure 比顶层包名、datas/binaries 比路径段），命中任何 UI 框架直接中断构建。
这条不是摆设：mac 上第一次跑就被 scipy 自带的 `_external/array_api_compat/torch/` 垫片
顶了一下 —— 所以判据改成「只比顶层包名」，误报的断言只会教会人把它注释掉。

**`collect_submodules("kernel")` 是必需的，不是保险。** 服务链与算法链之间没有把彼此拉齐的
静态 import（`matting` 用延迟 import 才碰 rembg），不显式收整个包，抠图、BiRefNet、docscan
就压根不在 exe 里，而构建照样「成功」。`_assert_engine_present()` 会打印每个必备模块落在
哪个 TOC 段（cv2 这类扩展包落在 binaries，不在 pure —— 只盯 pure 会误判）。
`kernel.api` / `kernel.capabilities` 后续长出什么都不必回来改这份 spec。

## 四、Windows 必验清单（这条线唯一的依据，逐条打勾）

mac 上已验的项在括号里标了「机制已验」，但**产物是 Mach-O，Windows 那遍一趟都不能省**。

- [ ] **真出包能起**：`pack\dist\anttoolbox-kernel\anttoolbox-kernel.exe` 双击后进程在任务管理器
      里叫 `anttoolbox-kernel.exe`、**没有黑窗**、`curl http://127.0.0.1:26791/api/status` 有应答
      （机制已验：mac 冻结包同一条路径应答）。
- [ ] **`--json-status` 可用**：`anttoolbox-kernel.exe --json-status > s.json` 得到纯 JSON，
      含 version / weights / inference / capabilities；中文不乱码（cmd 走 cp936，PowerShell 另算）。
- [ ] **`sys.frozen` 下权重目录定位对**（机制已验）：`layout.app_dir` = exe 目录、
      `models_root` = `exe\..\models`、`module_dirs.idphoto` = `models\idphoto`；
      把 `modnet.onnx` 放进 `models\idphoto\` 后 `ready` 翻 true（已验），
      平铺在 `models\` 也算 ready（查找链第二站，Windows 侧再验一遍）。
- [ ] **日志真落盘**：服务起来后 exe 旁出现 `内核运行.log`；把 exe 整个拷进只读目录或
      Program Files 再跑，确认日志退到 `%TEMP%` 而不是消失；`内核运行.log` 里能看到
      启动行（时间、exe 路径、`stdin=ok/None`、`U2NET_HOME`、argv）。
- [ ] **绑不上端口 = 明确失败退出**：先占住 26791 再起内核 → **返回码 2**、exe 旁出现
      「蚂蚁工具箱内核-起不来.txt」（`create_server` 调 `paths.write_note` 写的），
      内容含「绑不上 127.0.0.1:26791」与 `netstat -ano | findstr :26791` 的提示；
      `内核运行.log` 里也该有这一段。**不许**换端口继续 —— 验完用 `lsof`/`netstat` 确认
      26790-26793 里没有第二个监听。再验 `--host 0.0.0.0` 被 `KernelError` 拒掉。
      （mac 上这一条踩到过真 bug：`_bind_hint()` 当时写的是 `socket.EADDRINUSE`，
      Python 的 socket 模块没这个属性 → 冻结包里绑失败会先 AttributeError 崩掉、rc=1、
      提示语与那个 txt 都不会出现；api 侧已改成 `errno.EADDRINUSE`。Windows 上重新验一遍，
      **别只看有没有换端口**，要看返回码和提示文件。）
- [ ] **管道拉起**：宿主/脚本用 `subprocess` 拉起并 `capture_output` 时 stdout 读得到；
      把日志里 `stdin=ok` 还是 `stdin=None` 记下来 —— M4 的优雅退出契约是「往子进程 stdin
      写一行」，冻结态 stdin 是 None 的话这条路在打包版走不通，得换信道（命名事件 / HTTP 端点）。
- [ ] **CPU 回退可用**：无独显机器上 `inference.plan.tier="cpu"`、`fell_back` 与 `reasons` 如实；
      `--prefer gpu` 时降级可见而不是报错、更不是静默。
- [ ] **Azure EP 仍在黑名单**：`available` 里出现 `AzureExecutionProvider` 时 `reasons` 有
      「已屏蔽云端 provider」，`chosen` 里没有它（§7 合规红线，不许摘）。
- [ ] **BiRefNet 档加载得出来**：放好 `birefnet-general-lite.onnx`，走一次抠图，rembg 不报
      `PackageNotFoundError`（`copy_metadata` 那条坑）、断网也不往 HuggingFace 发请求
      （`U2NET_HOME` 必须在 import rembg 之前生效）。
- [ ] **拉直档在无 torch 的默认包里可用**：放好 `models\docscan\uvdoc_best_model.onnx` 后，
      `dewarp` 必须走 ONNX 路径并真实发生形变（**不要求 torch**）；只有把该权重拿掉时才应回
      「拉直不可用（权重不在位）…已只做裁切」。`uvdoc_net` 不在包里属于预期（只影响 pkl 回退）。
- [ ] **包内权重清单核对**：解压 zip 后确认 `models\docscan\` 有 `docquadnet256.ort` 与
      `uvdoc_best_model.onnx`（各带 `.provenance.json`）、`models\idphoto\` 有两件必需权重；
      `--json-status` 里它们 `ready=true`。可选件缺失只许降级，不许「以为带了、其实没带」。
- [ ] **找边 auto 档生效**：跑 3 页 detect，响应 `model=auto` 且 `quad_source` / `quad_model`
      有值；把 `models\docscan\docquadnet256.ort` 移走再跑，应回 `quad_source=classical`
      而不是报错或静默变空。
- [ ] **杀软误报**：Windows Defender + 门店实际装的那款各扫一次 zip 与解压目录；
      SmartScreen「未知发布者」照常出现（无代码签名），确认只是提示、能「仍要运行」。
- [ ] **零回归**：`tools/check_algo_baseline.py` 在冻结内核上仍零回归（基线那 4 个不同输入
      的输出逐位相等）；证件照模块不许因为换了传输层就变样。
- [ ] **体积与 Qt**：解压目录里没有 `PySide6`/`Qt6*.dll`/`shiboken6`；`_internal` 与 mac 包
      （390MB）同量级 ±30%，超预期就查是谁把大件拖进来的，别靠加 excludes 蒙过去。
- [ ] **删除即卸载**：整个文件夹删掉没有残留（注册表、%APPDATA% 都不该有东西）。

## 五、我在 macOS 上验到了什么 / 没验到什么

已验：spec 与两个 py 文件的语法；构建期两条硬闸的**正反例单测**（放行干净图 + 拦住
pure/PySide6、只漏 dll、只漏 datas、gradio 四种情况）；mac 上真跑一次 PyInstaller 出包
（**只是 spec 不炸的证明，不是 Windows 交付物**）；冻结包实跑 `--json-status`/服务应答、
`sys.frozen` 权重目录定位、日志落盘与 `%TEMP%` 回退、崩溃写「启动失败.log」、
双写不污染重定向文件；`runtime_hook.py` 的四条行为用伪造冻结态实测；
`assemble.py` 的干跑与实跑（清单外权重被清、下架 `.pt`/`.pkl`/`.onnx` 被清、平铺合法权重不误删、
必需权重缺失硬失败、下架权重写进清单则中止构建、`.bat` 是 GBK、zip 条目正确）。

未验：Windows 上的真出包与上面整节清单、DirectML/CUDA 加速档、打印全链、杀软误报。

## 六、纪律

- 不把权重打进 exe 或 `_internal`；不加 UPX；不打安装器；内核不 import 任何 UI 框架。
- 加权重进 `MANIFEST` 之前先按 §8 逐个核实**代码许可与权重许可两处**（`big-lama.pt` /
  LaMa-ONNX 无授权声明、`rvm_mobilenetv3.*` GPL-3.0 且权重无单独授权、`retinaface-resnet50.onnx`
  授权链两跳都断 → 都在 `BANNED` 里，写进清单会当场中止构建）。
- `pack\dist`、`pack\build`、`pack\release`、`*.log`、`自检结果.txt` 是产物，不进版本库
  （`.gitignore` 已挡这几条；权重侧 `kernel/models/**` 整目录不进库，后缀含 `.ort`/`.onnx`/
  `.pkl`，新增权重类型要先补 ignore 规则）。
- 门店真实样张与 `kernel/tests/actual/` 含未成年人个人信息，不进版本库、不转发。
  `内核运行.log` 的启动行里有 argv（可能是照片文件名），发给外面的人之前先看一眼。
