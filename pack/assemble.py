# -*- coding: utf-8 -*-
"""把 PyInstaller 的产物拼成可交付的绿色包，并压成 zip。

    cd anttoolbox
    .venv\\Scripts\\python.exe  pack\\assemble.py

权重不进 exe、不进 `_internal`，而是和 exe 同级，且**按模块分子目录**
（`models\\idphoto\\`、`models\\imagefix\\`，ANTBOX.md §10）：买家要能自己看见 models、
换权重也用不着找我重打包，门店补档只拷这个目录就行。

两步走，一步都不能省（证件照那条线上是为了下架一个无授权权重才补的第二步）：

1. 只拷不删：按清单把权重放到 `models\\<module>\\`。
2. 显式清清单外：`assemble` 只拷不删，而 zip 是 `rglob("*")` 全量打包 —— 上一轮构建留在
   dist 里的、运营手工塞进来的、以及明确不许出货的下架权重，不主动清就照样发出去。
   清理范围按**扩展名集合**判定，不是只看 `.onnx`：`big-lama.pt`、UVDoc 的 `.pkl`
   这些同类风险文件必须是同一张网里捞，只 glob `*.onnx` 会漏。
"""

import argparse
import hashlib
import json
import os
import shutil
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]          # anttoolbox/
NAME = "anttoolbox-kernel"                          # §4.1 进程名，不可变
DEFAULT_DIST = ROOT / "pack" / "dist" / NAME
DEFAULT_RELEASE = ROOT / "pack" / "release"

# 出货清单：按模块分子目录，与 kernel/shared/paths.py 的 EXPECTED_WEIGHTS 对齐。
# src= 只是开发机上这份文件的出处，交给 source_dirs() 的候选链去兜（迁移期权重还没搬完）。
MANIFEST = {
    "idphoto": [
        {"name": "modnet.onnx", "required": True,
         "why": "抠图默认档，26MB。缺了证件照换底不可用"},
        {"name": "face_detection_yunet_2023mar.onnx", "required": True,
         "why": "取景与眼区判定的人脸框/5 关键点，0.2MB。缺了取景体检降级为未识别"},
        {"name": "birefnet-general-lite.onnx", "required": False, "needs": "rembg",
         "why": "可选：单张精修档 224MB，只在 rembg 档打包（ANTTOOLBOX_PACK_REMBG=1）时随包；"
                "默认包不含 rembg，shipping 这枚权重只会白吃体积"},
    ],
    # imagefix 的权重都在 paths.EXPECTED_WEIGHTS["imagefix"] 有登记（geometry/quadmodel 自己
    # 调 register_expected_weights），清单与 status 端点说同一句话。
    # DocAligner 三枚（fastvit / lcnet050 / lcnet100）2026-10-17 出局，不进包；
    # UVDoc 运行态用 ONNX（onnxruntime 随包），原始 pkl 不发放、不给 torch 加体积。
    "imagefix": [
        {"name": "docquadnet256.ort", "required": False,
         "why": "可选：四角初值模型 DocQuadNet-256（Apache-2.0，13MB），"
                "缺失回退经典找边，不影响出图"},
        {"name": "uvdoc_best_model.onnx", "required": False,
         "why": "可选：UVDoc 弯曲拉直（MIT，32MB，由官方 pkl 等价导出），"
                "缺失则用文本行拉直"},
        {"name": "docshadow.onnx", "required": False,
         "why": "可选：DocShadow AI 强去阴影（120MB，导出件 MIT、权重许可未闭环，"
                "见 docs/MODEL-LIBRARY.md §4）；缺失时这一档自动回退常规去阴影，"
                "门店机器也可以只在「设置 → 本地模型」里自备"},
    ],
}

# 明确不许出货的文件，比清单优先级高：出现在任何位置都直接删，
# 而且写进清单会当场中止构建（见 _check_manifest）。
BANNED = {
    "retinaface-resnet50.onnx": "授权链两跳都断、中间人不明（kernel/models/LICENSE-AUDIT.md #2），"
                                "2026-10-18 起产品路径已改用 YuNet —— 不进包；写进清单会中止构建",
    "rvm_mobilenetv3.onnx": "RobustVideoMatting 仓库通篇没有 License 章节，唯一声明是 "
                            "GPL-3.0 且权重无单独授权 —— 下架不发（见 idphoto/pack/assemble.py 同注）",
    "big-lama.pt": "LaMa / IOPaint 的 big-lama.pt 与 LaMa-ONNX 权重均无授权声明，法务未闭环"
                   "（ANTBOX.md §8）—— 闭环之前不进包",
    "lama-fp32.onnx": "同上：LaMa 系 ONNX 转换件同样没有授权声明",
    # DocAligner 三枚（2026-10-17 出局）：台账 §3 与 ANTBOX §8.3 都写「不得找回或下载等价替代」，
    # 但此前只靠注释 + 文件缺失，没有机械闸门。补进来让「写进清单会中止构建」真正覆盖它们。
    "fastvit_sa24_h_e_bifpn_256_fp32.onnx":
        "DocAligner 找边权重，权重许可未闭环，2026-10-17 出局 —— 不得找回，也不得下载等价替代",
    "lcnet050_p_multi_decoder_l3_d64_256_fp32.onnx":
        "同上：DocAligner 找边权重，许可未闭环，不得找回",
    "lcnet100_h_e_bifpn_256_fp32.onnx":
        "同上：DocAligner 找边权重，许可未闭环，不得找回",
}

# 判定「这是个权重文件」的扩展名集合，与 shared/inference.py `_resolve_weight`
# 会尝试的后缀 (.onnx/.tflite/.ngc/.bin) 一致，再加上训练/转换产物常见后缀。
WEIGHT_SUFFIXES = {".onnx", ".ort", ".tflite", ".ngc", ".bin", ".pt", ".pth", ".ckpt",
                   ".pkl", ".pickle", ".h5", ".pb", ".tflite.bin"}

# D-3 / §8.3：产物里不许出现 GPLv2 的 HEIC 读图二进制（pillow_heif / libheif / de265 / x265）。
# 旧安装包曾把 pillow_heif-1.8.1 + libheif-*.dll 打进 _internal 并随 NSIS 发出
# （2026-12-01 审计 P0-4）；spec 已收口，这里对最终目录再扫一遍，拿旧产物或手工塞东西拼包一律拦下。
GPL_HEIF_TOKENS = ("pillow_heif", "libheif", "libde265", "libx265")


def assert_no_gpl_heif(dist):
    hits = [str(p.relative_to(dist)) for p in dist.rglob("*")
            if p.is_file() and any(tok in p.name.lower() for tok in GPL_HEIF_TOKENS)]
    if hits:
        sample = "、".join(hits[:5]) + (" 等" if len(hits) > 5 else "")
        raise SystemExit(f"产物里出现 GPLv2 的 HEIC 读图依赖：{sample}。"
                         "D-3/§8.3 决定 pillow-heif/libheif 有意不随包 —— "
                         "请用当前 pack/anttoolbox-kernel.spec 重新构建，别拿旧产物拼包。")

MODULES = list(MANIFEST)

# 与 spec 的 PACK_REMBG 同一开关：默认包不带 rembg 依赖链，birefnet 权重也不该白吃 224MB。
PACK_REMBG = os.environ.get("ANTTOOLBOX_PACK_REMBG", "").strip() in ("1", "true", "yes")

SELFTEST_BAT = """@echo off
rem 自检：跑一份 /api/status 报告（不起服务），写进「自检结果.txt」并自动打开。
rem 内核是后台服务，双击 exe 本来就没窗口，所以排障靠这个批处理。
rem 报告里带：内核版本、权重缺哪个该放哪儿、provider 档位与是否降级、能力在册情况。
cd /d "%~dp0"
for %%f in ("%~dp0anttoolbox-kernel*.exe") do "%%f" --json-status > "%~dp0自检结果.txt" 2>&1
if exist "%~dp0自检结果.txt" (start "" "%~dp0自检结果.txt") else (start "" "%TEMP%\\自检结果.txt")
"""


def source_dirs(weights_dir=None, use_defaults=True):
    """权重出处候选链，与 kernel/shared/paths.py 的查找链同序：
    显式目录 → 环境变量 → 内核 models → 证件照原目录（M-1 迁移期）→ ~/.u2net。

    `--no-default-dirs` 只留显式目录：构建机上要「进包的就是我点的那批文件」时，
    不让 ~/.u2net 或兄弟仓库里的遗留权重被顺手打进去。
    """
    out = list(weights_dir or [])
    if use_defaults:
        out += [chunk.strip() for chunk in os.environ.get("ANTTOOLBOX_WEIGHT_DIRS", "").split(os.pathsep)
                if chunk.strip()]
        out += [ROOT / "kernel" / "models", ROOT.parent / "idphoto" / "models",
                Path.home() / ".u2net"]
    return [Path(d).expanduser() for d in out if Path(d).expanduser().is_dir()]


def find_source(name, module, src_dirs):
    """按名字（不区分大小写，Windows 文件系统本来就不敏感）在候选链里找一个权重。"""
    stem = name.lower()
    for d in src_dirs:
        for cand in (d / module, d):
            if not cand.is_dir():
                continue
            for f in cand.iterdir():
                if f.is_file() and f.name.lower() == stem:
                    return f
    return None


def _check_manifest():
    """把下架权重写进清单 = 配置事故，构建期先炸，别到拼包时才静默删掉让人以为发出去了。"""
    bad = [w["name"] for rows in MANIFEST.values() for w in rows if w["name"].lower() in BANNED]
    if bad:
        raise SystemExit(f"清单里出现了禁止出货的权重 {bad}：{BANNED[bad[0]]}")


def copy_weights(dist, src_dirs, dry, report):
    models = dist / "models"
    for module in MODULES:
        (models / module).mkdir(parents=True, exist_ok=True)
    for module, rows in MANIFEST.items():
        dst_dir = models / module
        for row in rows:
            if row.get("needs") == "rembg" and not PACK_REMBG:
                report["skipped"].append(
                    (module, row["name"],
                     "rembg 档未打包（ANTTOOLBOX_PACK_REMBG 未开），权重不随包"))
                continue
            dst = dst_dir / row["name"]
            src = find_source(row["name"], module, src_dirs)
            if src is None:
                report["missing"].append((module, row))
                continue
            if dst.exists() and dst.stat().st_size == src.stat().st_size:
                report["kept"].append((module, row["name"], dst.stat().st_size))
                continue
            report["copied"].append((module, row["name"], src, dst.stat().st_size
                                     if dst.exists() else 0, src.stat().st_size))
            if not dry:
                shutil.copy2(src, dst)
    return models


def copy_model_meta(dist, src_dirs, dry, report):
    """补齐运行时要读的模型元数据（不是权重，sweep_stale 不会碰）。

    `kernel/shared/model_registry.py:catalog_path()` 直接读 `models/catalog.json`；
    缺了它，「模型库」整页会退化成「模型目录不存在」，用户以为包坏了。
    `*.provenance.json` 决定 status 里每个权重的来源/许可能不能答出来。
    现行流程靠人工把这两类文件拷进 dist，重打一次就漏一次，所以在拼包步骤里钉死。
    """
    models = dist / "models"
    models.mkdir(parents=True, exist_ok=True)
    for name in ("catalog.json", "LICENSE-AUDIT.md"):
        src = next((d / name for d in src_dirs if (d / name).is_file()), None)
        if src is None:
            continue
        dst = models / name
        if not dry and not (dst.is_file() and dst.stat().st_size == src.stat().st_size):
            shutil.copy2(src, dst)
        report["meta"].append((name, src.stat().st_size))
    for module, rows in MANIFEST.items():
        wanted = {f"{w['name']}.provenance.json".lower() for w in rows}
        dst_dir = models / module
        for d in src_dirs:
            mdir = d / module
            if not mdir.is_dir():
                continue
            for f in mdir.iterdir():
                if f.is_file() and f.name.lower() in wanted:
                    dst = dst_dir / f.name
                    if not dry and not (dst.is_file() and dst.stat().st_size == f.stat().st_size):
                        shutil.copy2(f, dst)
                    report["meta"].append((f"{module}/{f.name}", f.stat().st_size))


def sweep_stale(models, dry, report):
    """第二步：显式清掉清单外与下架的权重。

    允许留在盘上的只有：本模块清单里的名字；平铺在 `models\\` 下的清单名字
    （paths.weight_candidates 会把 `models\\<file>` 也当合法位置，别把人家的补档删了）。
    其余按扩展名命中一律删。
    """
    allowed_flat = {w["name"].lower() for rows in MANIFEST.values() for w in rows}
    allowed_by_module = {m: {w["name"].lower() for w in rows} for m, rows in MANIFEST.items()}
    for path in sorted(models.rglob("*")):
        if not path.is_file():
            continue
        low = path.name.lower()
        rel = path.relative_to(models)
        module = rel.parts[0] if len(rel.parts) > 1 else None
        if low in BANNED:
            report["banned"].append((str(rel), BANNED[low]))
            if not dry:
                path.unlink()
            continue
        if path.suffix.lower() not in WEIGHT_SUFFIXES:
            continue                                  # 说明.txt 之类不是权重，不动
        keep = (low in allowed_flat) if module is None else (low in allowed_by_module.get(module, set()))
        if not keep:
            report["stale"].append((str(rel), path.stat().st_size))
            if not dry:
                path.unlink()


def write_module_notes(models, dry):
    """每个模块目录留一份「放这里」：目录必须是实打实进 zip 的，
    空目录在 zip 里没有条目，解压出来就消失了，门店照着 `status` 的提示找不着地方。
    """
    for module, rows in MANIFEST.items():
        note = models / module / "放这里.txt"
        lines = [f"蚂蚁工具箱内核 · {module} 权重目录",
                 "权重永远外置：不打进 exe，也不放进 _internal。换权重不用重新打包。",
                 "本目录的位置由 kernel/shared/paths.py 决定（exe 旁的 models\\%s）。" % module,
                 "", "清单："]
        if rows:
            for w in rows:
                lines.append("  [%s] %-28s %s" % ("必需" if w["required"] else "可选",
                                                  w["name"], w["why"]))
        else:
            lines.append("  （M-1 阶段此模块没有权重；选型与许可见 ANTBOX.md §8）")
        lines += ["", "下架清单 —— 这些文件即使放到这里也会被打包脚本删掉："]
        for name, why in sorted(BANNED.items()):
            lines.append("  %s —— %s" % (name, why))
        if not dry:
            note.write_text("\n".join(lines) + "\n", encoding="utf-8")


def sweep_banned_anywhere(dist, dry, report):
    """BANNED 是「出现在任何位置都不许出货」：清单目录之外（_internal、根目录、
    手工塞进 dist 的副本）也一并扫掉并记账。"""
    for path in sorted(dist.rglob("*")):
        if not path.is_file() or path.name.lower() not in BANNED:
            continue
        rel = str(path.relative_to(dist))
        if any(rel == r for r, _w in report["banned"]):
            continue
        report["banned"].append((rel, BANNED[path.name.lower()]))
        if not dry:
            path.unlink()


def _sha256(path):
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_weights(dist, report):
    """出包前的权重复核（P2-12）：清单里的权重必须有 provenance 旁证、sha256 对得上。
    许可未核实只警示不拦 —— 法务闭环是 BANNED/MANIFEST 决策层的事，这里只保证
    「包里是什么，旁证就说什么」。"""
    models = dist / "models"
    for module, rows in MANIFEST.items():
        for row in rows:
            if row.get("needs") == "rembg" and not PACK_REMBG:
                continue
            weight = models / module / row["name"]
            if not weight.is_file():
                continue                                   # 缺失由必需件检查负责
            side = weight.with_name(f"{weight.name}.provenance.json")
            if not side.is_file():
                raise SystemExit(
                    f"{module}/{row['name']} 缺少 provenance 旁证（{side.name}）："
                    "把来源/许可/哈希补齐后重跑 assemble")
            try:
                meta = json.loads(side.read_text("utf-8"))
            except (OSError, ValueError) as ex:
                raise SystemExit(f"{side.name} 读不了：{ex}")
            expected = str(meta.get("onnxSha256") or "").lower()
            if len(expected) != 64 or any(c not in "0123456789abcdef" for c in expected):
                raise SystemExit(f"{side.name} 缺 onnxSha256（或不是 64 位十六进制）")
            digest = _sha256(weight)
            if digest != expected:
                raise SystemExit(
                    f"{module}/{row['name']} 的 sha256 与旁证不一致："
                    f"{digest[:12]}… != {expected[:12]}…（包里的文件和台账不是同一份）")
            license_ = str(meta.get("license") or "").strip()
            if not license_ or license_.upper() == "UNVERIFIED":
                report["license_unverified"].append((module, row["name"]))


def pack_zip(dist, release, dry):
    release.mkdir(parents=True, exist_ok=True)
    zpath = release / f"{NAME}.zip"
    total = sum(f.stat().st_size for f in dist.rglob("*") if f.is_file())
    print(f"{NAME}  目录 {total / 2**20:.0f} MB")
    if dry:
        print(f"[dry-run] zip -> {zpath}")
        return zpath, total, 0
    # 权重压不动（本来就是近似随机数据），但 onnxruntime / scipy 的 dll 能压掉一半
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED, compresslevel=6,
                         allowZip64=True) as z:
        for f in sorted(dist.rglob("*")):
            if f.is_file():
                z.write(f, f"{NAME}/{f.relative_to(dist).as_posix()}")
    size = zpath.stat().st_size
    print(f"zip    {size / 2**20:.0f} MB  ->  {zpath}")
    return zpath, total, size


def main(argv=None):
    ap = argparse.ArgumentParser(prog="assemble.py", description="内核绿色包拼包 + 压 zip")
    ap.add_argument("--dist", default=str(DEFAULT_DIST), help="PyInstaller 产物目录")
    ap.add_argument("--release", default=str(DEFAULT_RELEASE), help="zip 输出目录")
    ap.add_argument("--weights-dir", action="append", default=[],
                    help="权重出处目录，可重复；不给就走候选链")
    ap.add_argument("--dry-run", action="store_true", help="只报告将拷贝/删除什么，一个字节不动")
    ap.add_argument("--skip-zip", action="store_true", help="只拼包，不压 zip")
    ap.add_argument("--allow-missing", action="store_true",
                    help="必需权重缺失也继续（只用于文档/流程演练，别拿去出货）")
    ap.add_argument("--no-default-dirs", action="store_true",
                    help="只认 --weights-dir 与环境变量给的目录，不去内核 models/证件照 models/~/.u2net 里捞")
    args = ap.parse_args(argv)

    _check_manifest()
    dist, release = Path(args.dist), Path(args.release)
    if not dist.is_dir():
        raise SystemExit(f"先跑 pyinstaller，没有 {dist}")
    assert_no_gpl_heif(dist)

    src_dirs = source_dirs(args.weights_dir, use_defaults=not args.no_default_dirs)
    print("权重出处候选链：\n" + ("\n".join(f"  {d}" for d in src_dirs) or "  （空）"))

    report = {"copied": [], "kept": [], "missing": [], "stale": [], "banned": [],
              "skipped": [], "license_unverified": [], "meta": []}
    models = copy_weights(dist, src_dirs, args.dry_run, report)
    copy_model_meta(dist, src_dirs, args.dry_run, report)
    sweep_stale(models, args.dry_run, report)
    sweep_banned_anywhere(dist, args.dry_run, report)
    verify_weights(dist, report)
    write_module_notes(models, args.dry_run)

    for module, name, src, _old, size in report["copied"]:
        print(f"复制权重 {module}/{name}  {size / 2**20:.0f} MB  <- {src}")
    for module, name, size in report["kept"]:
        print(f"权重已在位（大小一致，跳过）{module}/{name}  {size / 2**20:.0f} MB")
    for rel, why in report["banned"]:
        print(f"删除下架权重 {rel} —— {why}")
    for rel, size in report["stale"]:
        print(f"删除清单外权重 {rel}  {size / 2**20:.0f} MB")
    for module, name, why in report["skipped"]:
        print(f"跳过权重 {module}/{name} —— {why}")
    for module, name in report["license_unverified"]:
        print(f"[许可未核实] {module}/{name} —— 旁证的 license 缺失或 UNVERIFIED（不拦出包，出货前需闭环）")

    required_missing = [(m, w) for m, w in report["missing"] if w["required"]]
    for m, w in report["missing"]:
        where = "必需" if w["required"] else "可选"
        print(f"[缺权重/{where}] {m}/{w['name']} —— {w['why']}"
              f"；放到 {dist / 'models' / m}\\ 后重跑")
    if required_missing and not args.allow_missing:
        raise SystemExit(f"必需权重不在位：{[w['name'] for _m, w in required_missing]}。"
                         "内核照样能起、status 会如实报告缺哪个，但交付包不许带缺件出货。")

    if not args.dry_run:
        # cmd.exe 按系统 ANSI 代码页读 .bat，中文必须 GBK；写成 UTF-8 就是一串乱码命令
        (dist / "自检.bat").write_bytes(SELFTEST_BAT.encode("gbk"))

    if args.skip_zip:
        return 0
    pack_zip(dist, release, args.dry_run)
    return 0


if __name__ == "__main__":
    sys.exit(main())
