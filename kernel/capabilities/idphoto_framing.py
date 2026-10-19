"""取景标尺与取景框数学 —— `preflight` / `compose` 共用的纯函数。

这里不碰像素、不读权重，只做三件事：
  1. 把 `head_geom.measure()` 的头部几何读成「头高占画面多少、头顶留白多少」；
  2. 按店内参考带判定合格与否，并给出**最小改动**的修正目标（贴到最近的那条边界）；
  3. 由「头高像素 ÷ 目标占比」反推取景框，保证输出里的头高/留白就是要求的数。

参考带的出处（这是本店自己的尺子，不是公告里的硬指标）：
  - 公告口径：国考 / 经济师 / 软考报名照普遍写「头部约占照片高度的 2/3」；
    研招 / 学信网 480×640 也写「头部占约 2/3」。
  - 竞品实测：爱印 480×640 构图面板目标头高 63.5%、留白 8.0%；2026-10-18
    直接量它的裁切截图，成品头高 61.8%–67.7%。旧注释里的「爱印 40.35%」
    与这次实测不符，旧值作废。
  - 因此头高取 63%–70%、留白取 5%–9%：下沿贴爱印目标，上沿给「约 2/3」
    留偏差。范围比单点宽，是为了不把已经合格的棚拍照因为 1% 的差距离判成
    不合格；界面上也写明「不是公告硬指标」。
  - 公告若另给头部比例，以公告为准 —— 本模块不冒充官方口径。

只依赖 `head_geom` 里靠得住的量：发顶（crown）、下巴（chin）、中轴（cx）。
头宽（head_w）在披肩发/半身取景上会把肩膀算进去，实测偏差可达 50%，
所以取景框的宽**不由头宽决定**，只由目标画幅比例决定，左右按中轴居中。
"""

HEAD_BAND = (0.63, 0.70)
TOP_BAND = (0.05, 0.09)
MIN_HEAD_PX = 24              # 再小的头，下巴外推的误差已经大于头高本身
CORRECTION_SOFT_SCALE = 1.5   # 修正要放大超过这个倍数就提示会变软

REFERENCE_BASIS = (
    "取景参考按公告「头部约占画面 2/3」与爱印 480×640 实测（目标 63.5%）归纳："
    "头高 63%–70%、头顶留白 5%–9%；这是本店参考带，不是公告硬指标，"
    "公告另有规定时以公告为准。"
)


def source_framing(head, width: int, height: int):
    """`head_geom.measure()` 的结果 → 源图取景指标；认不出来返回 None。

    返回的头高/留白都是**占整张源图**的比例，尚未经过任何裁切。
    """
    if not head or head.get("n") != 1 or not head.get("geom") or not head.get("face"):
        return None
    if width <= 0 or height <= 0:
        return None
    crown = float(head["geom"]["crown"])
    chin = float(head["face"]["chin"])
    cx = float(head["geom"]["cx"])
    head_px = chin - crown
    if head_px < MIN_HEAD_PX or chin > height + 8:
        return None
    head_ratio = head_px / height
    top_ratio = crown / height
    center_ratio = cx / width
    if not (0.0 < head_ratio < 0.95) or not (-0.05 <= top_ratio < 0.95):
        return None
    if not (0.0 <= center_ratio <= 1.0):
        return None
    return {
        "head_ratio": head_ratio,
        "top_ratio": top_ratio,
        "center_ratio": center_ratio,
        "head_px": head_px,
        "crown_px": crown,
        "chin_px": chin,
        "cx_px": cx,
        "width": int(width),
        "height": int(height),
    }


def _pct(v):
    return f"{round(float(v) * 100):d}%"


def judge(source, head_band=HEAD_BAND, top_band=TOP_BAND):
    """源图取景 → 合格判定 + 最小修正目标。不合格只给「贴边」的值，不追求居中。"""
    issues = []
    hr, tr = source["head_ratio"], source["top_ratio"]
    if hr < head_band[0]:
        issues.append({"code": "head_small",
                       "text": f"头偏小：头高占画面 {_pct(hr)}，参考 {_pct(head_band[0])}–{_pct(head_band[1])}"})
    elif hr > head_band[1]:
        issues.append({"code": "head_large",
                       "text": f"头偏大：头高占画面 {_pct(hr)}，参考 {_pct(head_band[0])}–{_pct(head_band[1])}"})
    if tr < top_band[0]:
        issues.append({"code": "top_tight",
                       "text": f"头顶留白偏少：留白 {_pct(tr)}，参考 {_pct(top_band[0])}–{_pct(top_band[1])}"})
    elif tr > top_band[1]:
        issues.append({"code": "top_loose",
                       "text": f"头顶留白偏多：留白 {_pct(tr)}，参考 {_pct(top_band[0])}–{_pct(top_band[1])}"})
    return {
        "known": True,
        "passes": not issues,
        "issues": issues,
        "band": {"head": list(head_band), "top": list(top_band)},
        "correct": {
            "head_ratio": round(min(max(hr, head_band[0]), head_band[1]), 4),
            "top_margin": round(min(max(tr, top_band[0]), top_band[1]), 4),
        },
    }


def frame_rect(source, target_size, head_ratio=None, top_margin=None):
    """由目标头高/留白反推源图坐标里的取景框。

    `head_ratio` = 头高 ÷ 取景框高；`top_margin` = 发顶到取景框顶 ÷ 取景框高。
    左右永远以中轴 cx 居中（头宽不可信，见模块说明）。
    """
    tw, th = int(target_size[0]), int(target_size[1])
    if tw < 8 or th < 8:
        raise ValueError("目标尺寸太小")
    hr = float(source["head_ratio"] if head_ratio is None else head_ratio)
    tm = float(source["top_ratio"] if top_margin is None else top_margin)
    # 自然模式会把源图实测值原样传进来（可能远小于参考带），所以这里的硬边界
    # 只防退化；「修正目标必须在 0.2–0.7」由 compose 的入参校验负责。
    if not (0.05 <= hr <= 0.9):
        raise ValueError(f"头部占比 {hr} 超出可出图区间 [0.05, 0.9]")
    if not (-0.05 <= tm <= 0.4):
        raise ValueError(f"头顶留白 {tm} 超出可出图区间 [-0.05, 0.4]")
    frame_h = source["head_px"] / hr
    frame_w = frame_h * tw / th
    if frame_h < 8 or frame_w < 8:
        raise ValueError("取景框退化")
    ox = source["cx_px"] - frame_w / 2.0
    oy = source["crown_px"] - tm * frame_h
    return {
        "ox": ox, "oy": oy, "frame_w": frame_w, "frame_h": frame_h,
        "head_ratio": hr, "top_margin": tm, "center_ratio": 0.5,
    }


def result_framing(rect):
    """取景框 → 成品里能保证的指标（缩放不改变比例）。"""
    return {
        "head_ratio": round(float(rect["head_ratio"]), 4),
        "top_ratio": round(float(rect["top_margin"]), 4),
        "center_ratio": 0.5,
    }


def correction_scale(source, target_size):
    """按参考带修正后，头部需要被放大多少倍；不需要修正或算不出就返回 None。"""
    if not source or not target_size:
        return None
    verdict = judge(source)
    if verdict["passes"]:
        return None
    need_head_px = float(target_size[1]) * verdict["correct"]["head_ratio"]
    return need_head_px / max(1.0, source["head_px"])


def head_out(source):
    if not source:
        return {"found": False}
    return {
        "found": True,
        "head_ratio": round(source["head_ratio"], 4),
        "top_ratio": round(source["top_ratio"], 4),
        "center_ratio": round(source["center_ratio"], 4),
        "head_px": round(source["head_px"], 2),
        "crown_px": round(source["crown_px"], 2),
        "chin_px": round(source["chin_px"], 2),
        "width": source["width"],
        "height": source["height"],
    }


def reference_out():
    return {"head_band": list(HEAD_BAND), "top_band": list(TOP_BAND),
            "basis": REFERENCE_BASIS}
