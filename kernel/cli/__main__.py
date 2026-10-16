"""内核命令行入口：批量回归与门店脚本的复用面。

**必须能完全脱离 UI 与 HTTP 服务跑通**（§12.2 第 3 步的完成判据就是这句话）。
所以这里只依赖 `kernel.shared` 与标准库，不起服务、不碰 `kernel/api/`
（接口冻结前 api/ 归主线，别人不动）。

    python -m kernel.cli status
    python -m kernel.cli probe 一张图.jpg --long-side 2480
    python -m kernel.cli run toolbox.docscan.scan --input a.jpg --json

第一轮只有 status / probe 是真做的，`run` 是骨架：能力实现层 `kernel/capabilities/`
还没接线，跑到这里就明确回「未接线」，不猜一个假结果出来。
"""

import argparse
import json
import platform
import sys
from pathlib import Path

from kernel.shared import KERNEL_VERSION, imageio, inference, naming, paths, printing

# 能力清单的**占位**登记表：名字对齐 §6.1 的能力端点形态，实现在 kernel/capabilities/
# （接口冻结前归主线）。放在这里而不是去 capabilities/ 里加文件，是因为那一层现在
# 是冻结区；`run` 只需要知道「有没有这个能力名」，不需要碰它的实现。
CAPABILITIES = {
    "toolbox.idphoto.swap_bg": "证件照换底",
    "toolbox.idphoto.blur_check": "模糊预检",
    "toolbox.docscan.scan": "试卷找边→校正→增强→导出",
    "toolbox.print.submit": "送印（系统打印能力）",
}


def cmd_status(args) -> int:
    report = {
        "ok": True,
        "kernel": {"version": KERNEL_VERSION, "python": sys.version.split()[0],
                   "machine": platform.platform(), "frozen": paths.IS_FROZEN},
        "layout": paths.describe(),
        "weights": paths.weights_status(),
        "missing": paths.missing_weights(),
        "inference": inference.status(args.prefer),
        "image_formats": imageio.available_backends(),
        "printing": printing.selftest(),
        "ui_free": _ui_free(),
    }
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0
    k = report["kernel"]
    print(f"蚂蚁工具箱内核 {k['version']} · python {k['python']} · {k['machine']}")
    print(f"  位置：{'打包态 ' + report['layout']['app_dir'] if report['layout']['frozen'] else '开发态 ' + report['layout']['app_dir']}")
    print(f"  权重根：{report['layout']['models_root']}（按模块分子目录，外置不打进 exe）")
    for w in report["weights"]:
        mark = "就绪" if w["ready"] else ("缺失(可选)" if w["optional"] else "缺失")
        print(f"  [{mark}] {w['module']}/{w['weight']}"
              + (f" → {w['path']}" if w["ready"] else f" → 请放到：{' 或  '.join(w['put_it_at'])}"))
    plan = report["inference"]["plan"]
    print(f"  provider：{plan['prefer']} → {plan['providers'] or '（无）'}"
          f"（档位 {plan['tier']}，后端 {plan['backend']} {plan['backend_version'] or '-'}）")
    for r in plan["reasons"]:
        print(f"    ! {r}")
    print(f"  图像格式：{report['image_formats']}")
    pr = report["printing"]
    print(f"  打印：platform={pr['platform']} lp={pr['lp_available']} "
          f"默认缩放={pr['default_scaling']}（实际大小 100%，不默认「适合纸张」）")
    if pr["printers"] and pr["printers"][0].get("name"):
        for p in pr["printers"]:
            print(f"    打印机：{p['name']}")
    else:
        print(f"    打印机：{(pr['printers'] or [{}])[0].get('error', '没查到')}")
    print(f"  Windows 待验：{len(pr['windows_pending'])} 项（详见 kernel.shared.printing.selftest）")
    print(f"  无 UI 依赖：{'通过' if report['ui_free']['ok'] else '未通过 ' + str(report['ui_free']['loaded'])}")
    return 0


def _ui_free() -> dict:
    """内核不得拖进 Qt：跑一遍导入后回看 sys.modules，比读代码靠得住。"""
    banned = [m for m in ("PySide6", "PyQt5", "PyQt6", "tkinter", "wx")
              if m in getattr(sys, "modules", {})]
    return {"ok": not banned, "loaded": banned}


def cmd_probe(args) -> int:
    p = Path(args.path)
    out: dict = {"ok": True, "path": str(p)}
    try:
        res = imageio.open_image(p, long_side=args.long_side, page=args.page)
        out["image"] = res.as_dict()
        out["image"]["message"] = res.estimate.message
    except imageio.ImageReadError as ex:
        out.update(ok=False, code=ex.code, message=ex.message)
    parsed = naming.parse_stem(p.stem)
    out["naming"] = {"stem": p.stem, "basis": parsed.basis,
                     "basis_label": naming.BASIS_LABEL.get(parsed.basis, parsed.basis),
                     "timestamp": parsed.ts, "sub": parsed.sub, "detail": parsed.detail}
    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0 if out["ok"] else 1
    if not out["ok"]:
        print(f"读不出来（{out['code']}）：{out['message']}")
        return 1
    img = out["image"]
    print(f"{p.name}：{img['width']}×{img['height']}（源 {img['source'][0]}×{img['source'][1]}）"
          f" 长边 {img['long_side']}px")
    print(f"  EXIF 方向：{img['exif_orientation'] or '没有（微信常剥，交给 F5 文字行判定）'}"
          f"，已归正={img['orientation_applied']}")
    print(f"  {img['message']}")
    print(f"  页序依据：{out['naming']['basis_label']}")
    return 0


def cmd_run(args) -> int:
    """能力调用的骨架：`kernel/capabilities/` 接线前一律明确回未接线。"""
    reg = CAPABILITIES
    if args.capability not in reg:
        print(f"未知能力 {args.capability!r}。已登记（占位）的有：{', '.join(sorted(reg)) or '（空）'}",
              file=sys.stderr)
        return 2
    payload = {"ok": False, "capability": args.capability, "code": "not_wired",
               "message": f"{args.capability} 的实现层 kernel/capabilities/ 尚未接线"
                          "（接口冻结后由主线落），内核 CLI 不会伪造结果",
               "args": dict(args.extra)}
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 3


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="python -m kernel.cli",
                                 description="蚂蚁工具箱内核命令行（无 UI、无 HTTP 服务）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("status", help="内核版本 / 权重就绪 / provider 探测 / 打印自检")
    s.add_argument("--prefer", default=None, help="provider 档位：cpu(默认)/gpu/auto/EP 名")
    s.add_argument("--json", action="store_true")
    s.set_defaults(fn=cmd_status)

    pr = sub.add_parser("probe", help="走 imageio 出分辨率/dpi 评估/页序依据")
    pr.add_argument("path")
    pr.add_argument("--long-side", type=int, default=None, help="归一到该长边，只缩不放")
    pr.add_argument("--page", default="a4", choices=sorted(imageio.PAGE_MM))
    pr.add_argument("--json", action="store_true")
    pr.set_defaults(fn=cmd_probe)

    rn = sub.add_parser("run", help="调用一个能力（第一轮为占位骨架）")
    rn.add_argument("capability")
    rn.add_argument("--input", action="append", default=[], help="可重复")
    rn.add_argument("-x", "--extra", action="append", default=[], metavar="K=V")
    rn.set_defaults(fn=cmd_run)
    return ap


def main(argv=None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    if args.cmd == "run":
        args.extra = dict(kv.split("=", 1) for kv in args.extra if "=" in kv)
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
