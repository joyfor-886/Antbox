"""微信文件名的时间戳解析与页序排列。

§F1/§6.6：`mmexport<ms>.jpg`、`微信图片_YYYYMMDDHHMMSS.jpg` 都带时间戳，按它自动排页序
能省掉店员手工拖拽。§8 的验收线是「排页序正确率 ≥ 95%」，所以这里把**排序依据**做成
一等公民：每页都带 `basis`，整批带 `mixed` 标记与缺时间戳清单 —— 排错了要能一眼看出
是「解析不出来」还是「解析出来了但顺序不对」，否则那个百分比没法复现。

兜底次序是可预测的：时间戳（任一可信格式）→ mtime → 文件名字典序。
不猜「大概率的页序」，也不做内容识别排序（那是 engine 的事，不在底座）。
"""

import re
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

# 排序依据的优先级：数字越小越可信。混排时先按依据分组再排，避免「靠文件名兜底的那几张」
# 被插进时间戳序列中间 —— 那种错法比整体乱序更难被店员发现。
BASIS_RANK = {
    "mmexport_ms": 1, "wechat_ts": 1, "wechat_digit_ts": 1, "epoch_ms": 1, "epoch_s": 1,
    "date_only": 3, "mtime": 4, "filename": 5,
}
TIMESTAMP_BASES = ("mmexport_ms", "wechat_ts", "wechat_digit_ts", "epoch_ms", "epoch_s")
BASIS_LABEL = {
    "mmexport_ms": "mmexport 毫秒时间戳", "wechat_ts": "微信图片名里的日期时间",
    "wechat_digit_ts": "微信图片名（带重名后缀）", "epoch_ms": "通用毫秒时间戳",
    "epoch_s": "通用秒级时间戳", "date_only": "仅日期（当天内先后未知）",
    "mtime": "文件系统修改时间", "filename": "文件名字典序（兜底，不保证页序）",
}

_TS14 = re.compile(r"^(?P<y>\d{4})(?P<mo>\d{2})(?P<d>\d{2})(?P<h>\d{2})(?P<mi>\d{2})(?P<s>\d{2})"
                   r"(?P<extra>\d*)$")
_RUN = re.compile(r"\d+")
_KEYWORDS = ("微信图片", "wechat", "weixin")

EPOCH_MIN = 946_684_800.0          # 2000-01-01：再早的时间戳不可能是这批扫描件
EPOCH_MAX = 4_102_444_800.0        # 2100-01-01：把位数撞车的误命中挡在外面


@dataclass
class Parsed:
    ts: float | None = None        # 可比较的数值（epoch 秒；微信名里的本地时间已转本地 epoch）
    basis: str = "filename"
    sub: int = 0                   # 同一秒内的次序：微信重名后缀 / MMSSsss
    detail: str = ""


def _mk(y, mo, d, h, mi, s) -> float | None:
    try:
        return datetime(int(y), int(mo), int(d), int(h), int(mi), int(s)).timestamp()
    except (ValueError, TypeError):        # 2 月 30 日这类脏数字：算解析失败，走兜底，不抛
        return None


def _epoch(run: str) -> tuple[float | None, str]:
    if len(run) == 13 and run[0] in "12":
        v = int(run) / 1000.0
        return (v, "epoch_ms") if EPOCH_MIN <= v <= EPOCH_MAX else (None, "filename")
    if len(run) == 10:
        v = float(run)
        return (v, "epoch_s") if EPOCH_MIN <= v <= EPOCH_MAX else (None, "filename")
    return None, "filename"


def _ts14(run: str) -> tuple[float | None, str]:
    m = _TS14.match(run)
    if not m:
        return None, "filename"
    ts = _mk(m["y"], m["mo"], m["d"], m["h"], m["mi"], m["s"])
    return ts, ("wechat_ts" if not m["extra"] else "wechat_digit_ts")


def _date_only(run: str) -> float | None:
    return _mk(run[:4], run[4:6], run[6:8], 0, 0, 0) if 1990 <= int(run[:4]) <= 2100 else None


def _sub_of(extra: str) -> int:
    """同秒内的次序。7 位按 `MMSSsss`（分秒毫秒）解，其余当微信的重名计数器 `_1/_2`。"""
    d = _RUN.search(extra or "")
    if not d:
        return 0
    t = d.group()
    if len(t) == 7:
        return int(t[0:2]) * 60_000 + int(t[2:4]) * 1000 + int(t[4:7])
    return int(t) if len(t) <= 3 else 0    # 位数对不上任何已知形态时不参与次序，只保留名字兜底


def _after_keyword(s: str) -> int | None:
    low = s.lower()
    for kw in _KEYWORDS:
        i = low.find(kw)
        if i >= 0:
            return i + len(kw)
    return None


def parse_stem(stem: str) -> Parsed:
    """从文件名主干解析时间戳。解析不出来返回 basis=filename，**不抛异常**。"""
    s = stem.strip()

    # 1) mmexport<epoch ms>.jpg —— 微信「另存为」的主形态；旧版也有 10 位秒的。
    if s[:8].lower() == "mmexport":
        tail = s[8:].lstrip("_- ")
        if _RUN.fullmatch(tail or ""):
            ts, basis = _epoch(tail)
            if ts is not None:
                return Parsed(ts, "mmexport_ms" if len(tail) == 13 else basis,
                              detail=f"mmexport{tail}")

    # 2) 微信图片_YYYYMMDDHHMMSS(_MMSSsss | _重名号).jpg
    pos = _after_keyword(s)
    if pos is not None:
        m = _RUN.search(s, pos)
        if m:
            run = m.group()
            if len(run) >= 14:
                ts, _ = _ts14(run)
                if ts is not None:
                    extra = _TS14.match(run).group("extra") or _next_run(s, m.end()) or ""
                    # 带了尾巴（重名号 / MMSSsss）就换个 basis，让记录里看得出这条不是干净秒级
                    return Parsed(ts, "wechat_digit_ts" if extra else "wechat_ts",
                                  _sub_of(extra), run)
            if len(run) == 8:
                ts = _date_only(run)
                if ts is not None:
                    return Parsed(ts, "date_only",
                                  _sub_of(_next_run(s, m.end()) or ""), run)

    # 3) 通用形态：名字里任意一段 14 位日期时间 / 13 位毫秒 / 10 位秒（IMG_、截图、相机原图）
    for run in _RUN.findall(s):
        if len(run) >= 14:
            ts, basis = _ts14(run[:14])
            if ts is not None:
                return Parsed(ts, basis, _sub_of(run[14:]), run)
        ts, basis = _epoch(run)
        if ts is not None:
            return Parsed(ts, basis, detail=run)

    return Parsed(None, "filename", detail=s)


def _next_run(s: str, pos: int) -> str | None:
    m = _RUN.search(s, pos)
    return m.group() if m else None


@dataclass
class Page:
    path: str
    name: str
    ts: float | None
    basis: str
    sub: int = 0
    index: int = 0                    # 排好之后的页序，从 1 开始
    detail: str = ""
    mtime: float | None = None

    @property
    def basis_label(self) -> str:
        return BASIS_LABEL.get(self.basis, self.basis)

    def as_dict(self) -> dict:
        return {"path": self.path, "name": self.name, "index": self.index,
                "basis": self.basis, "basis_label": self.basis_label,
                "timestamp": (_iso(self.ts) if self.ts else None),
                "sub": self.sub, "detail": self.detail,
                "mtime": (_iso(self.mtime) if self.mtime else None)}


def _iso(v) -> str | None:
    try:
        return datetime.fromtimestamp(v).isoformat(timespec="seconds")
    except (ValueError, OSError, OverflowError):
        return None


@dataclass
class OrderResult:
    pages: list[Page]
    basis_counts: dict = field(default_factory=dict)
    unresolved: list[str] = field(default_factory=list)
    mixed: bool = False
    message: str = ""

    def as_dict(self) -> dict:
        return {"pages": [p.as_dict() for p in self.pages], "basis_counts": self.basis_counts,
                "unresolved": self.unresolved, "mixed": self.mixed, "message": self.message}


def order_paths(paths, *, use_mtime: bool = True) -> OrderResult:
    """按时间戳排页序；解析失败的落到 mtime → 文件名的可预测兜底，并标明用了哪种依据。"""
    items: list[Page] = []
    for raw in paths:
        p = Path(raw)
        parsed = parse_stem(p.stem)
        mt = None
        if use_mtime:
            try:
                mt = p.stat().st_mtime
            except OSError:
                mt = None                 # 队列里可能有还没落盘的项：不许崩
        ts, basis = parsed.ts, parsed.basis
        if ts is None:
            ts, basis = (mt, "mtime") if mt is not None else (None, "filename")
        items.append(Page(path=str(p), name=p.name, ts=ts, basis=basis, sub=parsed.sub,
                          detail=parsed.detail, mtime=mt))

    items.sort(key=lambda x: (BASIS_RANK.get(x.basis, 9), x.ts if x.ts is not None else 0.0,
                              x.sub, x.name))
    for n, x in enumerate(items, 1):
        x.index = n

    counts: dict[str, int] = {}
    for x in items:
        counts[x.basis] = counts.get(x.basis, 0) + 1
    ts_n = sum(counts.get(b, 0) for b in TIMESTAMP_BASES)
    unresolved = [x.name for x in items if x.basis == "filename"]
    mixed = ts_n and (ts_n < len(items))
    msg = (f"{len(items)} 页：时间戳 {ts_n}、mtime 兜底 {counts.get('mtime', 0)}、"
           f"文件名兜底 {counts.get('filename', 0)}")
    if unresolved:
        msg += f"；{len(unresolved)} 个文件没有任何时间信息，页序由文件名字典序决定，需店员核对"
    if mixed:
        msg += "；本批混用了时间戳与非时间戳依据，跨组之间的先后不保证"
    return OrderResult(pages=items, basis_counts=counts, unresolved=unresolved,
                       mixed=bool(mixed), message=msg)


def page_name(index: int, total: int) -> str:
    """页序位宽按总量定，避开 `_1` 排在 `_10` 后面的字典序陷阱。"""
    return str(index).zfill(max(2, len(str(total))))


def natural_key(name: str):
    """给人看的「数字按数值比」次序，文件名兜底时比纯字典序靠谱。"""
    return [int(x) if x.isdigit() else x.lower() for x in re.split(r"(\d+)", name)]
