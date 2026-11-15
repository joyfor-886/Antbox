"""批量套打能力：底图载入点几何识别 + 标签 OCR/列绑定/字体字号建议。

    toolbox.batch.detect_slots@1   in {"image": 句柄}
    toolbox.batch.detect_labels@1  in {"image": 句柄, "columns": [数据表列名…]}

两条都只回**建议**：坐标是解码后像素（响应带 width/height，页面按模板 mm 换算），
不写任何状态、不改模板 —— 采纳与否完全由页面/用户决定。
detect_slots 几何只依赖 cv2，内部并跑 OCR 给每个候选挂类别/列/字体建议；
OCR 缺引擎时降级为空 labels + warning，几何候选照常回。detect_labels 缺引擎
回 DEPENDENCY_MISSING（装机状态与故障分开，§4.3 降级不许静默）。
"""

from __future__ import annotations

import re

from kernel.api.errors import KernelError
from kernel.capabilities.registry import Registry

MODULE = "batch"

# 常见表头别名：数据表用英文 key 时，中文标签也能绑上
ALIASES = {
    "姓名": "name", "名字": "name", "部门": "dept", "单位": "dept",
    "职务": "title", "职位": "title", "职称": "title",
    "编号": "id", "证号": "id", "工号": "id", "学号": "id",
    "电话": "phone", "手机": "phone", "班级": "class",
    "照片": "photo", "相片": "photo", "头像": "photo",
}


def _norm(text: str) -> str:
    return re.sub(r"[\s:：·・/\\-]+", "", text).lower()


def _canon(text: str) -> str:
    """归一到语义键：别名表里的词（编号/工号/证号…）都收成同一个 key，
    这样中文标签能绑到中文别名列，而不只是英文字面列。"""
    t = text.strip().rstrip(":：")
    return ALIASES.get(t, _norm(t))


def _match_column(text: str, columns: list[str]) -> str | None:
    t = _norm(text)
    if not t:
        return None
    for col in columns:
        if _norm(col) == t:
            return col
    for col in columns:
        c = _norm(col)
        if c and (c in t or t in c):
            return col
    canon = _canon(text)
    for col in columns:
        if _canon(col) == canon:
            return col
    return None


def _looks_like_label(text: str) -> bool:
    t = text.strip()
    if not (1 <= len(t) <= 12):
        return False
    if re.search(r"[一-鿿]", t) or t.endswith((":", "：")):
        return True
    # 英文表头常为单个大写词（NAME / DEPT / ID）；带空格的标题不算标签
    return bool(re.fullmatch(r"[A-Z]{2,10}", t))


def _columns_of(input: dict) -> list[str]:
    columns = input.get("columns") or []
    if not isinstance(columns, list):
        raise KernelError("BAD_REQUEST", "columns 必须是字符串数组（数据表列名）", retryable=False)
    return [str(c) for c in columns][:200]


def _field_type(slot: dict) -> str:
    """几何建议类别：竖长空框/格 → 照片，填空线/横格 → 文本。只建议，页面可改。"""
    if slot["type"] in ("box", "cell") and slot["h"] >= slot["w"] * 1.1:
        return "photo"
    return "text"


def _photo_column(columns: list[str]) -> str | None:
    for col in columns:
        t = _norm(col)
        if any(k in t for k in ("照片", "相片", "头像", "photo", "image")):
            return col
    return None


def _nearest_label(slot: dict, labels: list[dict]) -> dict | None:
    """离载入点最近的标签：优先同行左邻（姓名：___），其次正上方（照片题头）。
    像素距离；左邻比上邻优先（+20 惩罚），只给建议。"""
    sx, sy, sw, sh = slot["x"], slot["y"], slot["w"], slot["h"]
    best, best_d = None, None
    for lab in labels:
        lx, ly, lw, lh = lab["x"], lab["y"], lab["w"], lab["h"]
        v_ov = min(sy + sh, ly + lh) - max(sy, ly)
        left_gap = sx - (lx + lw)
        # 左邻距离上限按标签自身高度算：竖长框若按框高放宽，会抢走远处别的行的标签
        if v_ov > 0.4 * min(sh, lh) and -0.2 * sw <= left_gap <= max(60, lh * 3):
            d = max(0.0, left_gap)
        else:
            h_ov = min(sx + sw, lx + lw) - max(sx, lx)
            up_gap = sy - (ly + lh)
            if h_ov > 0.4 * min(sw, lw) and -0.2 * sh <= up_gap <= max(40, sh):
                d = max(0.0, up_gap) + 20
            else:
                continue
        if best_d is None or d < best_d:
            best, best_d = lab, d
    return best


def _ocr_labels(ref, columns: list[str]) -> tuple[list[dict], str]:
    from kernel.engine.batch import fonts, ocr
    import cv2
    gray = cv2.cvtColor(ref.rgb, cv2.COLOR_RGB2GRAY)
    boxes, engine = ocr.ocr_boxes(ref.rgb)
    labels = []
    for b in boxes:
        text = b["text"].strip()
        if not _looks_like_label(text):
            continue
        x, y = int(b["x"]), int(b["y"])
        w, h = int(b["w"]), int(b["h"])
        if w < 6 or h < 6:
            continue
        if h > ref.result.height * 0.06:
            continue               # 大标题（工作证/EVENT PASS）不是数据标签
        crop = gray[max(0, y):y + h, max(0, x):x + w]
        font = fonts.match_font(crop, text.rstrip(":："))
        labels.append({
            "text": text, "x": x, "y": y, "w": w, "h": h,
            "fontSizePx": h,
            "font": font,
            "column": _match_column(text, columns),
            "confidence": round(float(b["confidence"]), 2),
        })
    labels.sort(key=lambda r: (r["y"], r["x"]))
    return labels[:60], engine


def detect_slots(ctx, input: dict) -> dict:
    """几何载入点 + 建议类别/列/字体：内部并跑 OCR，把最近标签的绑定建议
    挂到每个载入点上；照片框无标签时按照片列启发预绑。OCR 缺引擎时几何
    候选照常回（labels 空 + warning），两条路装机状态分开（§4.3）。"""
    from kernel.engine.batch import slots
    ref = ctx.image_from(input)
    found = slots.detect_slots(ref.rgb)
    columns = _columns_of(input)
    try:
        labels, engine = _ocr_labels(ref, columns)
    except KernelError as ex:
        labels, engine = [], "none"
        ctx.warn(ex.code, f"标签识别不可用：{ex.message}；载入点类别/列建议降级为几何推断")
    for s in found:
        lab = _nearest_label(s, labels)
        ftype = _field_type(s)
        column = (lab["column"] if lab else None) or (
            _photo_column(columns) if ftype == "photo" else None)
        s.update({
            "field_type": ftype,
            "label": lab["text"] if lab else None,
            "column": column,
            "font": lab["font"] if lab else None,
            "fontSizePx": lab["fontSizePx"] if lab else None,
        })
    return {"width": ref.result.width, "height": ref.result.height,
            "slots": found, "count": len(found), "labels": labels, "engine": engine}


def detect_labels(ctx, input: dict) -> dict:
    ref = ctx.image_from(input)
    labels, engine = _ocr_labels(ref, _columns_of(input))
    return {"width": ref.result.width, "height": ref.result.height,
            "engine": engine, "labels": labels, "count": len(labels)}


def register(reg: Registry) -> None:
    reg.add(name="toolbox.batch.detect_slots", version="1", module=MODULE,
            title="底图载入点识别（填空线/表格 cell/空白框）+ 类别/列/字体建议", handler=detect_slots,
            input={"image": "sha256:<64hex>（POST /api/images 的句柄）",
                   "columns": "数据表列名数组（可选，用于绑定建议）"},
            note="纯 cv2 形态学 + 内部 OCR 关联：每个候选带 field_type/label/column/font 建议；"
                 "OCR 缺引擎时几何候选照常、labels 空并 warning；只回建议不自动改模板")
    reg.add(name="toolbox.batch.detect_labels", version="1", module=MODULE,
            title="底图标签 OCR + 列绑定 + 字体字号建议", handler=detect_labels,
            input={"image": "句柄", "columns": "数据表列名数组（可选，用于绑定建议）"},
            note="OCR 优先 rapidocr-onnxruntime，macOS 缺包回退系统 Vision；"
                 "字体按系统字形渲染 IoU 匹配黑/宋/楷三档，字号取框高；均为建议不自动改模板")