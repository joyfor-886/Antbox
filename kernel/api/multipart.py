"""`multipart/form-data` 的最小解析器 —— 标准库实现，不引第三方。

为什么要自己写这二十几行：Python 3.12 还留着 `cgi.parse_multipart`，3.13 就把整个
`cgi` 模块删了（PEP 594）。内核将来要在 Windows 打包机上用 PyInstaller 重编
（§11），依赖 `cgi` 等于埋一颗「换台机器就起不来」的雷；而 `email` 那套解析器
是为文本邮件设计的，喂二进制图片要处理 boundary 编码，比按字节切还麻烦。
页面上 `FormData.append('file', blob)` 发的就是最规整的一层 multipart，
按 boundary 切字节 + 读 part 头就够了，**不需要也不会写**嵌套 multipart。

只做三件事：取字段（文本）、取文件（字节 + 文件名 + mime）、拒超大包。

**资源上限是硬性的**：`body.split(marker)` 在短 boundary 下能把 32MiB 的 body 切成
上千万个 bytes 对象（一次上传就把内存放大到几百 MB）。所以这里改成按 marker 的
`find()` 顺序扫描，并对 boundary 长度、分片数、文本字段长度、单 part 字节数各设上限；
**解析不动的片段跳过并回 problems，绝不整体 500**（调用方按「没收到 file」处理）。
"""

from dataclasses import dataclass

MIN_BOUNDARY_LEN = 8
MAX_BOUNDARY_LEN = 200
MAX_PARTS = 32
MAX_TEXT_FIELD_BYTES = 4 * 1024
# 调用方会按自己的上限传入（暂存区 32MiB / 本地模型库 512MiB）；缺省时以
# body 自身长度为界 —— 单个 part 本来就不可能比整个 body 大。
DEFAULT_MAX_PART_BYTES = None


@dataclass
class Part:
    name: str
    filename: str | None
    content_type: str
    data: bytes

    @property
    def is_file(self) -> bool:
        return self.filename is not None


def boundary_of(content_type: str) -> str | None:
    """从 `multipart/form-data; boundary=----WebKitFormBoundaryXXX` 取 boundary。

    引号形态浏览器两种都会发（`boundary="x"` 与 `boundary=x`），都要能吃。
    """
    for chunk in (content_type or "").split(";")[1:]:
        key, _, value = chunk.strip().partition("=")
        if key.lower() == "boundary":
            return value.strip().strip('"').strip("'")
    return None


def _header_value(headers: dict[str, str], key: str) -> str:
    for k, v in headers.items():
        if k.lower() == key.lower():
            return v
    return ""


def _param(header: str, key: str) -> str | None:
    """`form-data; name="file"; filename="a.jpg"` 里取一个参数（带引号也带裸值）。"""
    for chunk in header.split(";")[1:]:
        k, _, v = chunk.strip().partition("=")
        if k.lower() == key.lower():
            return v.strip().strip('"')
    return None


def _parse_part(raw: bytes) -> Part | None:
    head, sep, body = raw.partition(b"\r\n\r\n")
    if not sep:
        return None
    headers: dict[str, str] = {}
    for line in head.split(b"\r\n"):
        name, _, value = line.partition(b":")
        if value.startswith(b" "):
            value = value[1:]
        headers[name.decode("latin-1")] = value.decode("latin-1")
    disposition = _header_value(headers, "content-disposition")
    name = _param(disposition, "name") or ""
    filename = _param(disposition, "filename")
    if filename is not None:
        filename = _fix_filename(filename)
    return Part(name=name, filename=filename or None,
                content_type=_header_value(headers, "content-type") or "application/octet-stream",
                data=body)


def _fix_filename(value: str) -> str | None:
    """把 `filename` 归一成能看的基名。三件必须做的事：

    1. **只留基名**：`..\\a.jpg`、`/etc/passwd` 这类参与路径拼接就是目录穿越，
       暂存区本来就按内容哈希命名，文件名只用于回显，绝不能进路径。
    2. **中文文件名还原**：HTTP 头按 latin-1 解，微信/门店的照片名是 UTF-8 字节，
       不解回来队列里就是一串 `å¤æèæ¯.png`（实测 curl 上传中文名的就是这个）。
    3. `filename*=UTF-8''%E4%B8%AD.jpg`（RFC 5987）这种百分号形态也认。
    """
    from urllib.parse import unquote

    value = value.replace("\\", "/").rsplit("/", 1)[-1]
    if not value:
        return None
    if "%" in value:
        value = unquote(value, "utf-8", errors="replace")
    try:
        value = value.encode("latin-1").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        pass
    return value.strip() or None


# 调用方据此把「单件超限」映射成 413 PAYLOAD_TOO_LARGE，而不是笼统的「没收到文件」。
OVERSIZE_PROBLEM_PREFIX = "有一段 part 数据"


def parse(body: bytes, content_type: str, *, max_part_bytes: int | None = DEFAULT_MAX_PART_BYTES,
          max_parts: int = MAX_PARTS) -> tuple[list[Part], list[str]]:
    """返回 (parts, 问题列表)。问题列表非空不代表要报错 —— 解析不动的片段跳过去、
    让调用方按「没收到 file」处理，比整体 500 好排障。

    按 marker 顺序 `find()` 而不是 `body.split(marker)`：后者在短 boundary 下会为
    每个分隔点都造一个 bytes 对象，32MiB 的 body 足以放大成上千万个对象。
    """
    problems: list[str] = []
    boundary = boundary_of(content_type)
    if not boundary:
        return [], ["content-type 里没有 boundary"]
    if not (MIN_BOUNDARY_LEN <= len(boundary) <= MAX_BOUNDARY_LEN):
        return [], [f"boundary 长度不合法（要 {MIN_BOUNDARY_LEN}–{MAX_BOUNDARY_LEN} 字符）；"
                    "过短的 boundary 会让一次解析切出上百万片段"]
    try:
        marker = b"--" + boundary.encode("latin-1")
    except UnicodeEncodeError:
        return [], ["boundary 不是 latin-1 可编码的 ASCII 字节"]
    cap = len(body) if max_part_bytes is None else int(max_part_bytes)

    parts: list[Part] = []
    segments = 0
    pos = body.find(marker)
    if pos < 0:
        return [], ["body 里没有 boundary 分隔"]
    pos += len(marker)
    while True:
        if body.startswith(b"--", pos):           # 结束标记 `--boundary--`
            break
        if body.startswith(b"\r\n", pos):
            pos += 2
        end = body.find(marker, pos)
        if end < 0:
            problems.append("最后一段 part 没有收尾 boundary，已跳过")
            break
        segments += 1
        if segments > max_parts:
            problems.append(f"part 数量超过上限 {max_parts}，其余片段已跳过（防分片放大）")
            break
        chunk = body[pos:end]
        pos = end + len(marker)
        # 只去掉**恰好一个**结尾 CRLF（RFC 2046：body 与下一个 boundary 之间是 CRLF）。
        # 千万别 rstrip(b"\r\n")：二进制图片的最后一字节可能就是 0x0A，那样会被悄悄吃掉。
        if chunk.endswith(b"\r\n"):
            chunk = chunk[:-2]
        if len(chunk) > cap:
            problems.append(f"{OVERSIZE_PROBLEM_PREFIX} {len(chunk)} 字节超过上限 {cap}，已跳过")
            continue
        part = _parse_part(chunk)
        if part is None:
            problems.append("有一段 part 头读不出来")
            continue
        if not part.name:
            problems.append("有一段 part 缺 name")
            continue
        if not part.is_file and len(part.data) > MAX_TEXT_FIELD_BYTES:
            problems.append(f"文本字段 {part.name!r} 超过 {MAX_TEXT_FIELD_BYTES} 字节，已跳过")
            continue
        parts.append(part)
    return parts, problems
