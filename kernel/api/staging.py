"""大图暂存与「传引用」句柄（合同 §4.2 / D 段：单页 A4@300dpi 原始 RGB 24.89MB、
base64 ≈1.5MB，20 页批次内联就是 30MB 量级的无谓编解码 —— 所以线上传的必须是引用）。

机制照 AntMate 侧 `SceneAssetStaging.cs:22-32` 已有的形态对齐，M4 换传输端时不用重设计：

    句柄 id  = `sha256:<64hex>`        内容寻址，同一张图重复导入天然去重
    TTL      = 900s 滑动               调用命中即续期；到期由 sweep() 物理删除
    体积上限 = 32 MiB 上传 / 128 MiB 产物   上传与产物分开：产物是整批导出的 PDF，
                                           沿用上传上限会让批量套打必然撞墙
    目录     = <临时目录>/anttoolbox-kernel/staging

为什么默认落**临时目录**而不是仓库/ exe 旁：① 门店真实照片含未成年人个人信息
（§7），绝不能被 git 看见（`.gitignore` 里没这条，不能指望它兜底）；② Windows 打包态
exe 可能躺在只读目录里；③ `shared.paths.writable_dir()` 的教训就是「可写位置」和
「体面位置」不是一回事。要换位置用 `ANTTOOLBOX_STAGING_DIR`（测试与装机都用它）。

**原图永不覆盖**（§7）：这里只存副本，删除只动暂存区，永远不碰调用方给的路径。
彻底删除一条 `sweep(all=True)` 或 `purge()` 就能清空，符合「一键彻底删除」。
"""

import hashlib
import json
import os
import re
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from kernel.api.errors import KernelError

ENV_STAGING_DIR = "ANTTOOLBOX_STAGING_DIR"
ENV_STAGING_TTL = "ANTTOOLBOX_STAGING_TTL"

TTL_SECONDS = 900                       # 滑动续期；够店员传完再调参重试一轮回
MAX_UPLOAD_BYTES = 32 * 1024 * 1024     # 与 AntMate SceneAssetStaging 同口径
# 恰好 32MiB 的文件加上 multipart 头/边界会超过整包上限：给封套留 64KiB 余量，
# 单件大小仍由 part 级判据卡在 max_bytes（超限在 parse 里留下专门的问题串）。
MULTIPART_OVERHEAD_BYTES = 64 * 1024
#: 能力产物的单件上限，与上传上限**解耦**。产物不是店员传进来的文件：批量套打一次
#: 出几十版 A4@300dpi 无损整版（实测 3.2MiB/版），沿用 32MiB 会让「导出整批 PDF」
#: 在 10 版左右必然撞墙，而报错文案还是给上传者的。整批仍受 MAX_STAGED_BYTES 钳制。
MAX_ARTIFACT_BYTES = 128 * 1024 * 1024
#: 像素闸门，与 `shared.imageio.MAX_IMAGE_PIXELS` 同口径（60M）。
#: 32MiB 的 PNG 可以解压成 20000×20000：只按字节数放行的话，preview 一解码就是 1.2GB。
MAX_IMAGE_PIXELS = 60_000_000
HANDLE_RE = re.compile(r"^(?:sha256:)?([0-9a-f]{64})$")

#: 滑动续期的**总寿命上限**：命中可以把 900s 往后推，但不能靠轮询让一张含
#: 未成年人信息的试卷在盘上永生。到点后 resolve 直接判过期并物理删除。
MAX_LIFETIME_SECONDS = 24 * 3600
#: 暂存区整体配额：单件 32MiB 之外再挡「无限次上传把磁盘写满」。
MAX_STAGED_OBJECTS = 512
MAX_STAGED_BYTES = 512 * 1024 * 1024

#: 数据文件后缀黑名单：这些名字是元数据/临时/溯源文件的路径，落上去就会把
#: 原始字节写进 `<digest>.json` 再被 `_write_meta` 覆盖，句柄当场失效。
RESERVED_SUFFIXES = frozenset({"json", "tmp", "meta", "provenance"})

KIND_SOURCE = "source"      # 店员导入的原图
KIND_ARTIFACT = "artifact"  # 能力产物（alpha、换底成品），同样只回引用


def default_root() -> Path:
    env = os.environ.get(ENV_STAGING_DIR)
    if env:
        return Path(env).expanduser()
    tmp = os.environ.get("TEMP") or os.environ.get("TMP")
    base = Path(tmp) if tmp and Path(tmp).is_absolute() else Path(tempfile.gettempdir())
    return base / "anttoolbox-kernel" / "staging"


@dataclass
class Stored:
    id: str
    path: Path
    meta: dict

    def as_handle(self) -> dict:
        """线上形状 = `kernel-client.ts` 的 `ImageHandle`：id 必带，其余供队列回显。"""
        m = self.meta
        out = {"id": self.id, "bytes": m["bytes"], "mime": m["mime"],
               "width": m.get("width"), "height": m.get("height"),
               "name": m.get("filename"), "kind": m.get("kind"),
               "module": m.get("module"), "sha256": m["sha256"],
               "expires_at": m["expires_at"], "previewUrl": m.get("preview_url")}
        return {k: v for k, v in out.items() if v is not None}


class Staging:
    """内容寻址的暂存区。线程安全：服务是 ThreadingHTTPServer，多个页面请求会并发进来。"""

    def __init__(self, root: Path | str | None = None, *, ttl: int | None = None,
                 max_bytes: int = MAX_UPLOAD_BYTES,
                 artifact_max_bytes: int = MAX_ARTIFACT_BYTES):
        self.root = Path(root) if root else default_root()
        # 显式参数优先，只有调用方没给 ttl 时才落到环境变量，最后才是默认值。
        # 旧写法 env 压在入参上，`--ttl 60` 会被环境里残留的 ANTTOOLBOX_STAGING_TTL
        # 悄悄盖掉，排查「为什么对象一直不过期」时最容易被骗。
        self.ttl = int(ttl or 0) or int(os.environ.get(ENV_STAGING_TTL) or 0) or TTL_SECONDS
        self.max_bytes = max_bytes
        self.artifact_max_bytes = artifact_max_bytes
        # RLock：resolve() 会整段持锁，并在过期分支里调同样持锁的 _drop()。
        # 换成 RLock 才不会自死锁。
        self._lock = threading.RLock()
        self.max_objects = MAX_STAGED_OBJECTS
        self.max_total_bytes = max(MAX_STAGED_BYTES, 8 * self.max_bytes)
        self._dropped = 0
        self._index: dict[str, dict] = {}
        self._persisted_at: dict[str, float] = {}
        self.root.mkdir(parents=True, exist_ok=True)
        self._load_index()

    # ── 写 ────────────────────────────────────────────────────────────────
    def put(self, data: bytes, *, filename: str = "", mime: str = "application/octet-stream",
            module: str | None = None, kind: str = KIND_SOURCE,
            describe=None) -> Stored:
        """落一份字节。`describe` 是可选的「读头部信息」回调（由 handlers 注入
        shared.imageio），暂存层自己不解码图像 —— 那玩意儿底座已经有了，别再写一份。"""
        if not data:
            raise KernelError("BAD_REQUEST", "收到的文件是空的", retryable=False)
        limit = self.artifact_max_bytes if kind == KIND_ARTIFACT else self.max_bytes
        if len(data) > limit:
            if kind == KIND_ARTIFACT:
                # 产物超限时用户正在「导出」，说「请压缩后再传」等于让人无从下手。
                raise KernelError(
                    "PAYLOAD_TOO_LARGE",
                    f"这次产出 {len(data) / 1048576:.1f}MiB，超过产物上限 "
                    f"{limit // 1048576}MiB。请减少这一批的版数或页数，分批导出",
                    retryable=True,
                    details={"bytes": len(data), "limit": limit, "kind": kind})
            raise KernelError(
                "PAYLOAD_TOO_LARGE",
                f"单个文件 {len(data) / 1048576:.1f}MiB 超过上限 "
                f"{limit // 1048576}MiB。请压缩后再传（A4@300dpi 建议 JPEG q90），"
                "不要把它切成两半传进来", retryable=True,
                details={"bytes": len(data), "limit": limit, "kind": kind})
        digest = hashlib.sha256(data).hexdigest()
        sid = f"sha256:{digest}"
        path = self._bin_path(digest, _suffix_of(filename, mime))
        # 双保险：数据文件绝不能与元数据同名。上传 `a.json` 曾让 `write_bytes`
        # 把原始字节写进 `<digest>.json`，紧接着 `_write_meta` 又把它替换成元数据，
        # 结果返回一个 resolve 不到的 ok 句柄（静默丢数据）。
        if path == self._meta_path(digest):
            path = self._bin_path(digest, ".bin")
        assert path != self._meta_path(digest), "暂存数据文件不能落在元数据路径上"
        with self._lock:
            existed = self._locate(digest) is not None
            if not existed:
                live = self._live_stats()
                if (live["objects"] >= self.max_objects
                        or live["bytes"] + len(data) > self.max_total_bytes):
                    raise KernelError(
                        "PAYLOAD_TOO_LARGE",
                        f"暂存区已满（{live['objects']} 个对象 / "
                        f"{live['bytes'] / 1048576:.1f}MiB）：请先导出并清空，"
                        "或等过期对象被清扫后再传", retryable=True,
                        details={"objects": live["objects"], "live_bytes": live["bytes"],
                                 "max_objects": self.max_objects,
                                 "max_total_bytes": self.max_total_bytes})
        # 写盘与图像头解码放锁外：原实现整段持锁，把并发上传串行化到解码速度上
        # （MAX_CONCURRENT_TASKS=2 形同虚设）。容量判据仍是近似值：并发同传可能
        # 短暂超出配额——清扫与 TTL 会收敛，正确性不受影响。
        path.write_bytes(data)
        created = time.time()
        meta = {
            "id": sid, "sha256": digest, "bytes": len(data), "mime": mime,
            "filename": filename, "kind": kind, "module": module,
            "path": str(path),
            "created_at": created, "expires_at": created + self.ttl,
            "max_expires_at": created + MAX_LIFETIME_SECONDS,
            "hits": 0,
        }
        if describe is not None:
            info = describe(path) or {}
            meta.update(info)
            w, h = info.get("width"), info.get("height")
            if (isinstance(w, int) and isinstance(h, int) and w > 0 and h > 0
                    and w * h > MAX_IMAGE_PIXELS):
                if not existed:
                    path.unlink(missing_ok=True)
                raise KernelError(
                    "PAYLOAD_TOO_LARGE",
                    f"图像 {w}×{h}（{w * h / 1e6:.0f} 百万像素）超过上限 "
                    f"{MAX_IMAGE_PIXELS // 1_000_000} 百万像素：请先缩小再导入",
                    retryable=True,
                    details={"width": w, "height": h, "limit": MAX_IMAGE_PIXELS})
        with self._lock:
            # hits 在锁内重读：两次写盘之间可能有同 digest 的并发上传
            meta["hits"] = 0 if not existed else int((self._read_meta(digest) or {}).get("hits", 0)) + 1
            self._write_meta(digest, meta)
        return Stored(id=sid, path=path, meta=meta)

    def add_file(self, path: Path | str, *, filename: str = "", mime: str = "",
                 module: str | None = None, kind: str = KIND_ARTIFACT, describe=None) -> Stored:
        p = Path(path)
        return self.put(p.read_bytes(), filename=filename or p.name,
                        mime=mime or _guess_mime(p), module=module, kind=kind,
                        describe=describe)

    def release(self, handle_id: str) -> bool:
        """按句柄释放一份暂存对象，返回是否真的删到了东西。

        能力层的 `release_inputs` 用它，而不是直接调 `_drop()`：释放是**幂等清理**，
        不存在不抛（并发的 TTL 清扫可能已经删了），只有句柄形状不对才拒。
        这也是「原图不覆盖」的另一半：释放只动暂存区副本。
        """
        m = HANDLE_RE.match((handle_id or "").strip())
        if not m:
            raise KernelError(
                "BAD_REQUEST",
                f"句柄形状不对，无法释放：{handle_id!r}（要 `sha256:<64hex>`）",
                retryable=False, details={"handle": handle_id})
        digest = m.group(1)
        if self._locate(digest) is None:
            return False
        self._drop(digest)
        return True

    # ── 读 ────────────────────────────────────────────────────────────────
    def resolve(self, handle_id: str, *, refresh: bool = True) -> Stored:
        """句柄 → 本地路径。**只认 sha256 形态**，别的（含 `../`、绝对路径）一律拒：
        页面传来的字符串不能参与文件系统路径拼接，这是唯一那条注入面。"""
        m = HANDLE_RE.match((handle_id or "").strip())
        if not m:
            raise KernelError(
                "BAD_REQUEST",
                f"图像句柄形状不对：{handle_id!r}。要用 POST /api/images 返回的 "
                "`sha256:<64hex>`，能力调用只传这个 id，不要传路径、不要传 base64 像素",
                retryable=False, details={"handle": handle_id})
        digest = m.group(1)
        # 整段持锁：原先 _locate/_read_meta/_drop/_write_meta 都是裸调用，
        # 与 sweep()/put() 并发时会出现「删了文件却复活一份没有数据的 meta」。
        with self._lock:
            path = self._locate(digest)
            meta = self._read_meta(digest)
            if path is None or not path.is_file() or meta is None:
                self._index.pop(digest, None)
                self._persisted_at.pop(digest, None)
                raise KernelError(
                    "HANDLE_NOT_FOUND",
                    f"句柄 {handle_id} 不在暂存区里（没传过、或已被 TTL 清掉）。"
                    "重新走一次 POST /api/images 拿新句柄；这条走 200 信封不走 404，"
                    "因为 404 会让页面丢掉「重新上传」这句话", retryable=True,
                    details={"handle": handle_id, "ttl_seconds": self.ttl})
            now = time.time()
            created = float(meta.get("created_at", 0)) or now
            hard_limit = float(meta.get("max_expires_at", 0) or
                               created + MAX_LIFETIME_SECONDS)
            if float(meta.get("expires_at", 0)) < now or now >= hard_limit:
                self._drop(digest)
                raise KernelError("HANDLE_NOT_FOUND",
                                  f"句柄已过期（TTL {self.ttl}s）。重新上传即可",
                                  retryable=True, details={"handle": handle_id})
            if refresh:
                # 滑动续期保留，但夹在总寿命上限里：轮询不能让对象永生。
                meta["expires_at"] = min(now + self.ttl, hard_limit)
                meta["hits"] = int(meta.get("hits", 0)) + 1
                self._index[digest] = dict(meta)
                last_flush = self._persisted_at.get(digest, 0.0)
                flush_interval = min(5.0, max(0.0, self.ttl * 0.25))
                if now - last_flush >= flush_interval:
                    self._write_meta(digest, meta)
            return Stored(id=f"sha256:{digest}", path=path, meta=meta)

    # ── 清理 ──────────────────────────────────────────────────────────────
    def sweep(self, *, all_: bool = False) -> dict:
        """删过期对象。`all_=True` 是「一键彻底删除」（§7：原图与中间产物必须可彻底删）。"""
        removed = 0
        freed = 0
        orphans = 0
        now = time.time()
        with self._lock:
            for meta_file in sorted(self.root.glob("*.json")):
                # stem 来自盘上文件名，拼进 glob 前先确认它就是 64hex —— 否则
                # 一个含 `*`/`[` 的 .json 文件名会把删除范围放大到别的文件。
                m = HANDLE_RE.match(meta_file.stem)
                if not m:
                    continue
                digest = m.group(1)
                meta = self._read_meta(digest) or {}
                if all_ or float(meta.get("expires_at", 0)) < now:
                    freed += int(meta.get("bytes", 0))
                    removed += 1
                    # 删**同 digest 的全部后缀**：同一份字节换扩展名再传会留下
                    # 第二个数据文件，只删 _locate() 返回的那个就永远清不掉。
                    for p in sorted(self.root.glob(f"{digest}.*")):
                        p.unlink(missing_ok=True)
                    meta_file.unlink(missing_ok=True)
                    self._index.pop(digest, None)
                    self._persisted_at.pop(digest, None)
            # 二遍：无 meta 的数据文件与陈旧 .tmp（写盘后崩溃、旧版本 _drop 的孤儿）。
            # 这类文件没有任何句柄能指到，留着就是永久残留；不随 all_ 开关，扫到即删。
            for p in sorted(self.root.iterdir()):
                if not p.is_file() or p.suffix == ".json":
                    continue
                name = p.name
                if name.startswith(".") and name.endswith(".tmp"):
                    try:
                        if now - p.stat().st_mtime > 3600:   # 1h 内可能是别人正在写的临时文件
                            p.unlink(missing_ok=True)
                            orphans += 1
                    except OSError:
                        pass
                    continue
                m = HANDLE_RE.match(name.split(".", 1)[0])
                if not m:
                    continue
                digest = m.group(1)
                if digest in self._index or self._meta_path(digest).exists():
                    continue
                try:
                    freed += p.stat().st_size
                except OSError:
                    pass
                p.unlink(missing_ok=True)
                orphans += 1
        self._dropped += removed
        return {"removed": removed, "freed_bytes": freed, "orphans": orphans, "all": all_, "at": now}

    def purge(self) -> dict:
        return self.sweep(all_=True)

    def info(self) -> dict:
        with self._lock:
            live = self._live_stats()
            dropped = self._dropped
        return {"root": str(self.root), "ttl_seconds": self.ttl,
                "max_bytes": self.max_bytes, "max_mib": round(self.max_bytes / 1048576, 1),
                "live_objects": live["objects"], "live_bytes": live["bytes"],
                "max_objects": self.max_objects, "max_total_bytes": self.max_total_bytes,
                "max_lifetime_seconds": MAX_LIFETIME_SECONDS,
                "dropped_total": dropped, "handle_shape": "sha256:<64hex>",
                "why": "大图传引用不传内联（§4.2）；默认落临时目录，避免真实样张进版本库"}

    # ── 内部 ──────────────────────────────────────────────────────────────
    def _load_index(self) -> None:
        """启动时从磁盘一次性装入元信息索引，后续统计与命中续期直接走内存。"""
        with self._lock:
            for meta_file in self.root.glob("*.json"):
                m = HANDLE_RE.match(meta_file.stem)
                if not m:
                    continue
                digest = m.group(1)
                data = self._read_meta_disk(digest)
                if isinstance(data, dict):
                    self._index[digest] = data
                    self._persisted_at[digest] = float(data.get("created_at") or time.time())

    def _live_stats(self) -> dict:
        """当前未过期对象数与总字节。**调用方须持有 self._lock**。"""
        objects = 0
        total = 0
        now = time.time()
        for meta in self._index.values():
            if float(meta.get("expires_at", 0)) >= now:
                objects += 1
                total += int(meta.get("bytes", 0))
        return {"objects": objects, "bytes": total}

    def _locate(self, digest: str) -> Path | None:
        """按内容哈希找落盘文件（扩展名跟着原文件走，所以得 glob）。"""
        for p in sorted(self.root.glob(f"{digest}.*")):
            if p.suffix not in (".json", ".tmp"):
                return p
        return None

    def _bin_path(self, digest: str, suffix: str = ".bin") -> Path:
        """文件名带上原扩展名：`imageio.open_image` 是按扩展名分派 HEIC/PDF 解码路径的，
        全存成 `.bin` 会让 heic 走不进 pillow-heif 那条兜底（§4.5 D-3）。"""
        return self.root / f"{digest}{suffix or '.bin'}"

    def _meta_path(self, digest: str) -> Path:
        return self.root / f"{digest}.json"

    def _read_meta_disk(self, digest: str) -> dict | None:
        try:
            data = json.loads(self._meta_path(digest).read_text("utf-8"))
            return data if isinstance(data, dict) else None
        except (OSError, ValueError):
            return None

    def _read_meta(self, digest: str) -> dict | None:
        hit = self._index.get(digest)
        if hit is not None:
            return dict(hit)
        data = self._read_meta_disk(digest)
        if data is not None:
            self._index[digest] = dict(data)
            self._persisted_at.setdefault(digest, float(data.get("created_at") or time.time()))
        return data

    def _write_meta(self, digest: str, meta: dict) -> None:
        """Write metadata atomically.

        Concurrent calls for the same handle are legal (detect_face + blur_check);
        a shared `<digest>.tmp` path makes one replace the other's temp and the
        second os.replace fails with FileNotFoundError. Use a unique temp in the
        same directory, then atomic replace.
        """
        fd, name = tempfile.mkstemp(prefix=f".{digest}.", suffix=".tmp", dir=self.root)
        tmp = Path(name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(json.dumps(meta, ensure_ascii=False))
            tmp.replace(self._meta_path(digest))
            self._index[digest] = dict(meta)
            self._persisted_at[digest] = time.time()
        finally:
            tmp.unlink(missing_ok=True)

    def _drop(self, digest: str) -> None:
        with self._lock:
            # 同一份字节换扩展名再传会落多个数据文件；释放/过期必须删**全后缀**。
            # 只删 _locate() 返回的第一个，meta 一删，其余文件就成了 sweep（按 *.json
            # 遍历）永远看不到的孤儿 —— §7「一键彻底删除」会静默漏删。
            for p in sorted(self.root.glob(f"{digest}.*")):
                p.unlink(missing_ok=True)
            self._index.pop(digest, None)
            self._persisted_at.pop(digest, None)
            self._dropped += 1


def looks_like_handle(value) -> bool:
    return isinstance(value, str) and bool(HANDLE_RE.match(value.strip()))


def _suffix_of(filename: str, mime: str) -> str:
    """把上传文件名归一成**安全扩展名**：只留 ASCII `[a-z0-9]{1,5}`，其余一律 `.bin`。
    绝不能用 `Path(filename).with_name(...)` 之类直接拼 —— 文件名来自页面，
    `../../x.jpg` 这种东西一旦参与路径拼接就是目录穿越。

    还要排除 `json`/`tmp`/`meta`/`provenance`：这些是元数据/溯源文件的后缀，
    数据文件落上去会与 `<digest>.json` 撞名（见 put() 的双保险注释）。
    """
    ext = Path(filename or "").suffix.lower().lstrip(".")
    if (ext and len(ext) <= 5 and ext not in RESERVED_SUFFIXES
            and all(c.isascii() and c.isalnum() for c in ext)):
        return f".{ext}"
    return ".bin"


def _guess_mime(p: Path) -> str:
    ext = p.suffix.lower().lstrip(".")
    return {"jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png",
            "webp": "image/webp", "bmp": "image/bmp", "tif": "image/tiff",
            "tiff": "image/tiff"}.get(ext, f"image/{ext}" if ext else "application/octet-stream")
