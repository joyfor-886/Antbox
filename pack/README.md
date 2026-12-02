# pack/ — Windows 绿色包构建

入口与产物：

| 步骤 | 文件 | 产物 |
|---|---|---|
| 打内核 | `anttoolbox-kernel.spec`（PyInstaller） | `pack/dist/anttoolbox-kernel/` |
| 拼包 | `assemble.py` | `pack/release/anttoolbox-kernel.zip` |

## 步骤（Windows）

1. 构建机 Python 与 `requirements.txt` 对齐，另装构建工具：`pip install pyinstaller`
   （PyInstaller 是构建依赖，不进 requirements.txt 的运行时清单）。
2. 打内核。**distpath 必须指到 `pack/dist`**——PyInstaller 默认输出 `./dist`，而
   assemble 默认读 `pack/dist/anttoolbox-kernel`，不指就会「先跑 pyinstaller」都过了还找不到产物：

       pyinstaller pack\anttoolbox-kernel.spec --noconfirm --distpath pack\dist --workpath pack\build

3. 把权重放进候选目录（默认链：exe 旁 `models\`、`kernel/models`、`~/.u2net`；
   也可用 `ANTTOOLBOX_WEIGHT_DIRS` 或 `--weights-dir` 显式给），然后拼包：

       python pack\assemble.py

   可选开关（与 spec 同环境变量）：

   - `ANTTOOLBOX_PACK_REMBG=1`：带 rembg 依赖链 + birefnet 权重；默认关闭，
     关闭时清单里 `needs=rembg` 的 birefnet 会打印「跳过」且不随包。
   - `ANTTOOLBOX_PACK_TORCH=1`：带 torch / UVDoc `.pkl` 回退档。

## assemble 内置的出包三闸（自动执行，失败即中止）

1. **BANNED 全目录扫**：下架权重出现在 `dist` 任何位置（含 `_internal`）都会被删并记账。
2. **清单 provenance/sha 核验**：清单内权重必须有 `<name>.provenance.json` 旁证，
   且旁证的 `onnxSha256` 与实物一致；篡改/缺旁证中止出包。许可缺失或 `UNVERIFIED`
   只打印警示、不拦（法务闭环属 MANIFEST/BANNED 决策层）。
3. **GPL 读图依赖**：`pillow_heif` / `libheif` / `de265` / `x265` 出现在产物任何位置
   都会中止（spec 端另有构建期 `_assert_no_gpl_heif` 同判）。

## 约束

- PyInstaller 不能跨平台：这份 spec 只在 Windows 出交付物。
- 权重永远外置（exe 旁的 `models\`），不进 exe / `_internal`；换权重不用重打包。
- 许可未闭环的权重（`docshadow` / `birefnet` 等）默认不随包，
  台账见 `docs/MODEL-LIBRARY.md`，依赖许可见 `docs/THIRD_PARTY_NOTICES.md`。
- 自检：双击 `自检.bat` 或 `anttoolbox-kernel.exe --json-status`，输出逐项权重/降级原因。
