"""HTTP 服务：`ThreadingHTTPServer` + 只绑回环 + 本地来源放行。

起不来就**明确报错退出**（`BindFailedError` → 非零码 + 一条落到可写位置的说明），
绝不静默换端口：门店排障时「到底哪个进程在服务 26791」必须唯一确定，
换端口 = 换个进程 = 上一次排障结论全废。测试里要临时端口只能显式传 `port=0`，
这条口子不给生产默认值。

只用标准库：`http.server.ThreadingHTTPServer` + `socketserver`，没有 fastapi/flask/uvicorn。
`protocol_version` 是 HTTP/1.1 但每个响应都带 `Connection: close` —— 页面每次请求
新开一条连接，服务端不留挂着线程的空闲连接，12 项能力 + 3 个端点的量级这样最稳。
"""

import argparse
import ipaddress
import json
import os
import re
import shutil
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

from kernel.api import KERNEL_API_ROUTES, cors, errors, handlers, staging as staging_mod
from kernel.api.errors import KernelError
from kernel.shared import KERNEL_VERSION, model_registry, paths

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 26791
LOOPBACK_BIND_HOSTS = ("127.0.0.1", "::1")

#: 取回暂存产物的前缀。句柄本身就是内容寻址的 sha256，所以这条路由**不给路径**、
#: 只给 id —— 能拼进 URL 的永远是 64 位十六进制，遍历不了文件系统。
STAGED_PREFIX = "/api/staged/"

#: 暂存区清扫节奏：不是定时器（多一根线程就多一个「谁在动我的文件」的疑点），
#: 而是「每隔 ≥60s 的第一条请求顺手清一次」。没人访问就不清，重启也会清。
SWEEP_INTERVAL_SECONDS = 60.0

#: 单条连接的 socket 读写超时（秒）。只挡「连上了却不发/不发完 body」的连接，
#: 不打断能力里的 CPU 推理 —— 推理期间没有 socket I/O，计时器不会走。
REQUEST_SOCKET_TIMEOUT_SECONDS = 30

#: POST 的 Host 头白名单（防 DNS rebinding）。浏览器一定带 Host；curl/CLI 带的也是
#: 回环地址。加上可选端口，IPv6 写 `[::1]:port`。
LOOPBACK_HOST_HEADERS = frozenset({"localhost", "127.0.0.1", "[::1]", "::1"})


class BindFailedError(RuntimeError):
    """端口/地址绑不上。文案是给店员看的，必须带「谁来占着」和「怎么看」。"""


def ensure_loopback(host: str) -> str:
    """只允许回环地址当监听面。写成显式判据而不是「交给操作系统挑」，
    是因为 `0.0.0.0` 一旦绑定，局域网里任何机器都能让这台电脑跑模型、读暂存图片。"""
    h = (host or "").strip()
    if h not in LOOPBACK_BIND_HOSTS:
        raise KernelError(
            "BAD_REQUEST",
            f"内核只允许绑定回环地址 {LOOPBACK_BIND_HOSTS}，收到 {host!r}。"
            "绑 0.0.0.0 等于把模型面和暂存图片开放给整个局域网（§7 未成年人个人信息）",
            retryable=False, details={"host": host, "allowed": list(LOOPBACK_BIND_HOSTS)})
    try:
        if not ipaddress.ip_address(h).is_loopback:
            raise ValueError
    except ValueError:
        raise KernelError("BAD_REQUEST", f"{host!r} 不是回环地址", retryable=False) from None
    return h


# 上传/模型安装专用并发闸：_TASK_SEM 只闸能力调用，整包读入 + multipart 再切一份
# （峰值约 2×body）会随并发线性放大内存；门店弱机上两个 512MB 安装就能顶穿。
_INGEST_SEM = threading.BoundedSemaphore(2)

# /api/status 的 TTL 缓存：首页 4s 轮询每次都重跑 AST 常量核对 + 两遍权重表。
# 只在 HTTP 层缓存（handlers.status_report 保持无状态，测试与 CLI 不受影响）；
# 装机态变化（模型装/卸）走 invalidate_status_cache() 立即失效。
_STATUS_CACHE: dict = {}
_STATUS_TTL_SECONDS = 5.0
_STATUS_LOCK = threading.Lock()


def invalidate_status_cache() -> None:
    with _STATUS_LOCK:
        _STATUS_CACHE.clear()


class KernelHandler(BaseHTTPRequestHandler):
    server_version = f"anttoolbox-kernel/{KERNEL_VERSION}"
    protocol_version = "HTTP/1.1"
    sys_version = ""

    # 由 create_server() 注入
    staging: staging_mod.Staging
    prefer: str | None = None
    started_at: float = 0.0
    request_seq: int = 0
    _sweep_lock = threading.Lock()
    _last_sweep = 0.0

    def setup(self) -> None:
        """给 socket 读写加超时：慢速/半截请求不能再永久占住一条 daemon 线程。"""
        super().setup()
        self.connection.settimeout(REQUEST_SOCKET_TIMEOUT_SECONDS)

    # ── 出 ─────────────────────────────────────────────────────────────────
    def _write(self, status: int, payload: dict, *, code_header: str | None = None) -> None:
        body = json.dumps(payload, ensure_ascii=False, default=str).encode("utf-8")
        origin = self.headers.get("Origin")
        headers = cors.cors_headers(origin)
        headers.update({"Content-Type": "application/json; charset=utf-8",
                        "Content-Length": str(len(body)),
                        "Connection": "close",
                        "X-Anttoolbox-Kernel": KERNEL_VERSION,
                        "Cache-Control": "no-store"})
        if code_header:
            headers["X-Anttoolbox-Error"] = code_header
        self.send_response(status)
        for k, v in headers.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)
        # 文件头承诺「每个响应都带 Connection: close」：光发响应头不会改
        # BaseHTTPRequestHandler 的 self.close_connection，HTTP/1.1 下线程会
        # 回到 handle() 继续等下一条请求，把空闲连接挂在线程池里。
        self.close_connection = True

    def _send_error_envelope(self, err: KernelError) -> None:
        status = err.status if err.domain == "transport" or err.code == "INTERNAL_ERROR" else 200
        self._write(status, err.as_envelope(), code_header=err.code)

    def _write_staged(self, handle_id: str) -> None:
        """按句柄回字节。走 staging.resolve()，所以「句柄形状不合法」「已过期」
        这两种情况由暂存层给同一套错误码，页面不用在这里学第二套判据。"""
        origin = self.headers.get("Origin")
        if origin and not cors.is_allowed_origin(origin):
            self._send_error_envelope(KernelError(
                "ORIGIN_DENIED", f"来源 {origin!r} 不在放行名单，取不回产物", retryable=False))
            return
        stored = self.staging.resolve(handle_id)
        try:
            size = stored.path.stat().st_size
        except OSError as ex:
            raise KernelError("HANDLE_NOT_FOUND",
                              f"句柄在，文件却读不到（被清理了？）：{ex}",
                              retryable=True) from ex
        # 文件名只用于下载建议，进不了内核的路径判定；这里清一遍纯粹是防止
        # 引号/换行把响应头切开。
        safe = re.sub(r"[^0-9A-Za-z._一-鿿 -]", "",
                      Path(stored.meta.get("filename") or "").name).strip()
        safe = (safe or f"{stored.meta['sha256'][:12]}.bin")[:120]
        self.send_response(200)
        for k, v in cors.cors_headers(origin).items():
            self.send_header(k, v)
        self.send_header("Content-Type", stored.meta.get("mime") or "application/octet-stream")
        self.send_header("Content-Length", str(size))
        self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quote(safe)}")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Anttoolbox-Kernel", KERNEL_VERSION)
        self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            # 分块泵出去：128MiB 产物不能整份读进内存翻倍，也会拖慢首字节。
            with stored.path.open("rb") as fh:
                shutil.copyfileobj(fh, self.wfile, 256 * 1024)
        self.close_connection = True

    # ── 入 ─────────────────────────────────────────────────────────────────
    def _method_not_allowed(self) -> None:
        self._send_error_envelope(KernelError(
            "METHOD_NOT_ALLOWED",
            f"{self.command} 不支持：内核只提供 GET / POST / OPTIONS，"
            "别的动词请改调用方而不是等 501 HTML", retryable=False))

    def do_HEAD(self) -> None:                         # noqa: N802
        # HEAD 与 GET 同语义；_write 对 HEAD 已省略 body。
        self.do_GET()

    def do_PUT(self) -> None:                          # noqa: N802
        self._method_not_allowed()

    def do_DELETE(self) -> None:                       # noqa: N802
        self._method_not_allowed()

    def do_PATCH(self) -> None:                        # noqa: N802
        self._method_not_allowed()

    def do_OPTIONS(self) -> None:                      # noqa: N802
        origin = self.headers.get("Origin")
        if not cors.is_allowed_origin(origin):
            self._write(403, KernelError(
                "ORIGIN_DENIED",
                f"来源 {origin!r} 不在放行名单：只有本机页面（http(s)://localhost / "
                "127.0.0.1，端口不限）可以跨源调用内核。内核不写 `*`",
                retryable=False,
                details={"origin": origin, "policy": cors.describe()}).as_envelope())
            return
        # 预检本身不发 body；ACAO 必须在 204 上也在（Chrome 两种都检）。
        self.send_response(204)
        for k, v in cors.cors_headers(origin, preflight=True).items():
            self.send_header(k, v)
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

    def do_GET(self) -> None:                          # noqa: N802
        self._maybe_sweep()
        # GET 同样判 Host：DNS rebinding 下 evil.com 解析到 127.0.0.1 后，
        # 浏览器 GET 的 Host 仍是 evil.com —— 只挡 POST 会漏掉「读状态/读产物」。
        if not self._host_is_loopback():
            self._send_error_envelope(KernelError(
                "ORIGIN_DENIED",
                f"GET 被拒：Host {self.headers.get('Host')!r} 不是本机（防 DNS rebinding）",
                retryable=False))
            return
        path = urlsplit(self.path).path
        if path == "/api/status":
            serving = self._serving_info()
            key = (self.prefer, tuple(sorted(serving.items())))
            now = time.monotonic()
            with _STATUS_LOCK:
                hit = _STATUS_CACHE.get(key)
            if hit is not None and now - hit[0] < _STATUS_TTL_SECONDS:
                self._write(200, hit[1])
                return
            report = handlers.status_report(
                prefer=self.prefer, serving=serving, staging=self.staging)
            with _STATUS_LOCK:
                _STATUS_CACHE.clear()
                _STATUS_CACHE[key] = (now, report)
            self._write(200, report)
            return
        if path in ("/", "/api", "/api/routes"):
            self._write(200, {"ok": True, "kernel": {"version": KERNEL_VERSION},
                              "routes": list(KERNEL_API_ROUTES),
                              "hint": "GET /api/status 看权重与 provider；"
                                      "POST /api/v1/tasks 调能力；POST /api/images 传图拿句柄；"
                                      "GET /api/models 看本地模型库"})
            return
        if path == "/api/models":
            try:
                self._write(200, errors.ok(handlers.models_report()))
            except KernelError as ex:
                self._send_error_envelope(ex)
            except Exception as ex:                # noqa: BLE001
                self._fail_internal(ex)
            return
        if path.startswith(STAGED_PREFIX):
            try:
                self._write_staged(unquote(path[len(STAGED_PREFIX):]))
            except KernelError as ex:
                self._send_error_envelope(ex)
            except Exception as ex:                # noqa: BLE001 - 程序坏了才走这里
                self._fail_internal(ex)
            return
        self._send_error_envelope(KernelError("NOT_FOUND",
                                             f"没有这个端点：{path}。"
                                             "内核只提供 GET /api/status、POST /api/images、"
                                             "POST /api/v1/tasks、GET/POST /api/models…、"
                                             "GET /api/staged/<sha256>",
                                             retryable=False))

    def do_POST(self) -> None:                         # noqa: N802
        self._maybe_sweep()
        # 写操作（上传 / 调能力 / 装删模型）必须先过来源门禁。CORS 只挡浏览器
        # 「读响应」，挡不住简单请求（text/plain、multipart/form-data）造成的副作用，
        # 所以这里不能只依赖预检。Host 另判一次是防 DNS rebinding：把 evil.com
        # 的 DNS 指到 127.0.0.1 后，Origin/Host 都会是 evil.com。
        # 无 Origin 的 curl/CLI/宿主进程按 is_loopback_origin(None)=True 放行。
        origin = self.headers.get("Origin")
        host = self.headers.get("Host")
        if not cors.is_allowed_origin(origin) or not self._host_is_loopback():
            self._send_error_envelope(KernelError(
                "ORIGIN_DENIED",
                f"POST 被拒：来源 {origin!r} / Host {host!r} 不在本机放行名单。"
                "只有本机页面 + 本机 Host 可以调用内核（防跨站写与 DNS rebinding）",
                retryable=False,
                details={"origin": origin, "host": host, "policy": cors.describe()}))
            return
        path = urlsplit(self.path).path
        try:
            if path == "/api/images":
                # 整包上限给 multipart 封套留 1MiB；单件大小仍由 part 级判据卡住
                self._write(200, self._ingest(lambda: errors.ok(handlers.upload(
                    self.staging,
                    self._body(limit=self.staging.max_bytes + staging_mod.MULTIPART_OVERHEAD_BYTES),
                    self.headers.get("Content-Type", "")))))
                return
            if path == "/api/staging/purge":
                # 「一键清空今日客户文件」的内核一半：物理删掉全部暂存对象（含未过期）。
                # 页面同时 revoke 队列 objectUrl 并清内存队列，两边都清才算清场（§5.3）。
                purged = self.staging.purge()
                invalidate_status_cache()      # /api/status 的暂存计数别再报旧值
                self._write(200, errors.ok({"purged": purged}))
                return
            if path == "/api/v1/tasks":
                payload = self._json_body()
                self._write(200, errors.ok(handlers.run_task(self.staging, payload,
                                                             prefer=self.prefer)))
                return
            if path == "/api/models/install":
                self._write(200, self._ingest(lambda: errors.ok(handlers.install_model(
                    self._body(limit=model_registry.MAX_MODEL_BYTES, what="模型文件"),
                    self.headers.get("Content-Type", "")))))
                invalidate_status_cache()
                return
            if path == "/api/models/remove":
                self._write(200, errors.ok(handlers.remove_model(self._json_body())))
                invalidate_status_cache()
                return
            if path == "/api/status":
                raise KernelError("METHOD_NOT_ALLOWED", "/api/status 只接受 GET", retryable=False)
            raise KernelError("NOT_FOUND", f"没有这个端点：{path}", retryable=False)
        except KernelError as ex:
            self._send_error_envelope(ex)
        except Exception as ex:                        # noqa: BLE001 - 程序坏了才走这里
            self._fail_internal(ex)

    # ── 内部 ───────────────────────────────────────────────────────────────
    def _ingest(self, fn):
        """上传/模型安装专用闸：整包读入 + 暂存/落盘全程占坑，峰值内存不随并发叠加。
        排队超时给 SERVER_BUSY（可重试），而不是拖死线程。"""
        if not _INGEST_SEM.acquire(timeout=30):
            raise KernelError("SERVER_BUSY",
                              "本地处理服务正忙：同时上传/安装的任务太多，请稍后重试",
                              retryable=True)
        try:
            return fn()
        finally:
            _INGEST_SEM.release()

    def _host_is_loopback(self) -> bool:
        """Host 头必须是回环主机名/地址 + 可选端口。浏览器发的 Host 是按目标 URL
        填的，DNS rebinding 到 127.0.0.1 时 Host 仍是攻击者域名，这里就拦得住。"""
        raw = (self.headers.get("Host") or "").strip()
        if not raw:
            # HTTP/1.0 / 非浏览器客户端可能不带 Host。浏览器一定带，所以放行
            # 缺席不会削弱上面的判据；且与「无 Origin 放行 curl/CLI」口径一致。
            return True
        if raw.startswith("["):                    # [::1] 或 [::1]:26791
            end = raw.find("]")
            if end < 0:
                return False
            host, rest = raw[1:end].lower(), raw[end + 1:]
            if rest and not (rest.startswith(":") and rest[1:].isdigit()):
                return False
        elif raw.count(":") == 1:                 # host:port
            host, _, port = raw.rpartition(":")
            if not port.isdigit():
                return False
            host = host.lower()
        else:
            host = raw.lower()                    # 裸主机名 / 裸 IPv6
        if host in LOOPBACK_HOST_HEADERS:
            return True
        try:                                      # 127.0.0.7 之类同样是回环
            return ipaddress.ip_address(host).is_loopback
        except ValueError:
            return False

    def _checked_length(self, *, limit: int | None = None) -> int:
        """解析并校验 Content-Length，**不读 body** —— `_body` / `_json_body`
        各自只读一次，不能读两次，也不能把超限的 body 留在连接里。"""
        length = self.headers.get("Content-Length")
        try:
            n = int(length) if length else 0
        except ValueError:
            raise KernelError("BAD_REQUEST", f"Content-Length 不是数字：{length!r}",
                              retryable=False) from None
        cap = int(limit or self.staging.max_bytes)
        if n > cap:
            # 不读 body 就拒，所以连接必须关掉：否则未读字节会被 HTTP/1.1 当成
            # 下一条请求解析，污染同一条连接。
            self.close_connection = True
            raise KernelError(
                "PAYLOAD_TOO_LARGE",
                f"请求体 {n / 1048576:.1f}MiB 超过上限 {cap // 1048576}MiB", retryable=True,
                details={"bytes": n, "limit": cap})
        return n

    def _read_body(self, n: int) -> bytes:
        try:
            raw = self.rfile.read(n)
        except TimeoutError as ex:
            self.close_connection = True
            raise KernelError("BAD_REQUEST", f"读取请求体超时（{n} 字节没读全）",
                              retryable=False) from ex
        if len(raw) != n:
            self.close_connection = True
            raise KernelError("BAD_REQUEST",
                              f"请求体只收到 {len(raw)}/{n} 字节（连接提前关闭）",
                              retryable=False)
        return raw

    def _body(self, *, limit: int | None = None, what: str = "图片") -> bytes:
        n = self._checked_length(limit=limit)
        if n <= 0:
            raise KernelError("BAD_REQUEST", f"请求体是空的；{what}要以 multipart/form-data "
                              "发送（字段名 file）", retryable=False)
        return self._read_body(n)

    def _json_body(self) -> dict:
        n = self._checked_length()
        if n <= 0:
            raise KernelError("BAD_REQUEST",
                              "POST /api/v1/tasks 要带 JSON 体：{\"capability\": \"name@1\", "
                              "\"input\": {...}}", retryable=False)
        raw = self._read_body(n)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as ex:
            raise KernelError("BAD_REQUEST", f"任务体不是合法 JSON：{ex}", retryable=False) from ex
        if not isinstance(data, dict):
            raise KernelError("BAD_REQUEST", "任务体必须是对象 {capability, input}",
                              retryable=False)
        return data

    def _fail_internal(self, ex: Exception) -> None:
        import traceback
        print(f"[kernel] 未预期异常 {type(ex).__name__}: {ex}\n{traceback.format_exc()}",
              file=sys.stderr)
        try:
            self._send_error_envelope(KernelError.from_exception(ex))
        except Exception:                              # noqa: BLE001 - 头已经发出去了
            pass

    def _serving_info(self) -> dict:
        host, port = self.server.server_address[0], self.server.server_address[1]
        return {"host": host, "port": port, "loopback_only": host in LOOPBACK_BIND_HOSTS,
                "uptime_seconds": round(time.time() - (self.started_at or time.time()), 1),
                "requests": self.server.request_count}

    def _maybe_sweep(self) -> None:
        now = time.time()
        # 用 type(self) 而不是 KernelHandler：create_server 会给每个 server 单独注入
        # `_sweep_lock/_last_sweep`（测试里多实例并行时各自的时钟才独立）。写死基类
        # 等于把注入全废掉，一个实例扫过之后另一个也被当成「刚扫过」。
        cls = type(self)
        if now - cls._last_sweep < SWEEP_INTERVAL_SECONDS:
            return
        with cls._sweep_lock:
            if now - cls._last_sweep < SWEEP_INTERVAL_SECONDS:
                return
            cls._last_sweep = now
            try:
                self.staging.sweep()
            except OSError:                            # noqa: PERF203 - 清不干净不影响服务
                pass

    def log_message(self, fmt, *args) -> None:
        if getattr(self.server, "quiet", False):
            return
        origin = self.headers.get("Origin") or "-"
        sys.stderr.write("%s %s %s → %s (origin=%s)\n" % (
            time.strftime("%H:%M:%S"), self.command, self.path,
            fmt % args, origin))


class KernelServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True        # 只解决 TIME_WAIT，不解决「别的进程在 LISTEN」
    request_queue_size = 16
    quiet = False

    @property
    def request_count(self) -> int:
        return getattr(self, "_request_count", 0)

    def process_request(self, request, client_address):    # noqa: D102
        self._request_count = self.request_count + 1
        super().process_request(request, client_address)


def create_server(host: str = DEFAULT_HOST, port: int = DEFAULT_PORT, *,
                  staging: staging_mod.Staging | None = None, prefer: str | None = None,
                  quiet: bool = False) -> KernelServer:
    """建服务。**端口绑不上就抛 `BindFailedError`，绝不退到别的端口。**"""
    ensure_loopback(host)
    st = staging or staging_mod.Staging()
    handler = type("BoundKernelHandler", (KernelHandler,),
                   {"staging": st, "prefer": prefer,
                    "started_at": time.time(), "_sweep_lock": threading.Lock(),
                    "_last_sweep": 0.0})
    try:
        srv = KernelServer((host, int(port)), handler)
    except OSError as ex:
        hint = _bind_hint(host, int(port), ex)
        paths.write_note("蚂蚁工具箱内核-起不来.txt", hint)
        raise BindFailedError(hint) from ex
    srv.staging = st
    srv.prefer = prefer
    srv.quiet = quiet
    srv._request_count = 0
    return srv


def _bind_hint(host: str, port: int, ex: OSError) -> str:
    import errno
    addr_ok = getattr(ex, "errno", None) == errno.EADDRINUSE
    who = ""
    if not addr_ok:
        who = (f"（errno={getattr(ex, 'errno', None)}）这不是端口被占，是这台机器不允许绑 "
               f"{host} —— 检查网络栈或权限")
    return (
        f"蚂蚁工具箱内核起不来：绑不上 {host}:{port}（{type(ex).__name__}: {ex}）。\n"
        f"{'这个端口已经被另一个进程占着。' if addr_ok else who}\n"
        "\n"
        "内核**不会自动换端口**：门店排障必须能唯一确定「谁在服务 26791」。\n"
        "先看是谁占着：\n"
        f"  macOS/Linux： lsof -nP -iTCP:{port} -sTCP:LISTEN\n"
        f"  Windows：      netstat -ano | findstr :{port}   （再 tasklist /pid <PID>）\n"
        "如果那是**另一个蚂蚁工具箱内核**（比如上次没退干净），把它停掉再起就行；\n"
        "只有确实需要并排跑第二个实例时，才显式加 --port 指定端口（并记到装机台账上）。\n"
        f"\n本文件位置：{paths.writable_dir()} 目录下的 蚂蚁工具箱内核-起不来.txt")


def serve(host: str = DEFAULT_HOST, port: int = DEFAULT_PORT, *,
          staging: staging_mod.Staging | None = None, prefer: str | None = None,
          quiet: bool = False, banner: bool = True):
    srv = create_server(host, port, staging=staging, prefer=prefer, quiet=quiet)
    if banner:
        _print_banner(srv)
    try:
        srv.serve_forever(poll_interval=0.3)
    except KeyboardInterrupt:
        pass
    finally:
        srv.shutdown()
        srv.server_close()
    return srv


def _print_banner(srv: KernelServer) -> None:
    report = handlers.status_report(prefer=srv.prefer or None,
                                    serving=None, staging=srv.staging)
    plan = report["inference"]["plan"]
    print(f"蚂蚁工具箱内核 {KERNEL_VERSION} 已在 http://{srv.server_address[0]}:"
          f"{srv.server_address[1]} 提供服务（只绑回环，端口被占则直接退出）")
    print(f"  端点：GET /api/status · POST /api/images · POST /api/v1/tasks")
    print(f"  能力：{len(report['capabilities'])} 条在册，"
          f"就绪 {report['capability_count']['ready']}、"
          f"未接线 {report['capability_count']['not_implemented']}")
    print(f"  provider：{plan['prefer']} → {plan['providers'] or '（无）'}"
          f"（档位 {plan['tier']}，降级={plan['fell_back']}）")
    for r in plan["reasons"]:
        print(f"    ! {r}")
    miss = [w for w in report["weights"] if not w["ready"]]
    for w in miss:
        print(f"  [缺{'' if not w['optional'] else '（可选）'}] {w['module']}/{w['weight']}"
              f" → 请放到：{' 或  '.join(w['put_it_at'])}")
    if not miss:
        print("  权重：清单内全部在位")
    print(f"  暂存：{srv.staging.info()['root']}（TTL {srv.staging.ttl}s / "
          f"单件上限 {srv.staging.max_bytes // 1048576}MiB）")
    print("  Ctrl-C 退出。开发态页面直连本地址，跨源由这里发 CORS（只放本机来源）。")


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="python -m kernel.api",
                                 description="蚂蚁工具箱内核 HTTP 服务（只绑回环，无 UI）")
    ap.add_argument("--host", default=os.environ.get("ANTTOOLBOX_HOST", DEFAULT_HOST),
                    help=f"监听地址，只接受回环：{LOOPBACK_BIND_HOSTS}")
    ap.add_argument("--port", type=int,
                    default=int(os.environ.get("ANTTOOLBOX_PORT") or DEFAULT_PORT),
                    help=f"端口，默认 {DEFAULT_PORT}；绑不上直接退出，不会换端口")
    ap.add_argument("--prefer", default=None, help="provider 档位：cpu(默认)/gpu/auto/EP 名")
    ap.add_argument("--staging-dir", default=None, help="大图暂存目录（默认临时目录下）")
    ap.add_argument("--ttl", type=int, default=None, help="暂存 TTL 秒，默认 900（滑动）")
    ap.add_argument("--max-mib", type=int, default=None, help="单件上限 MiB，默认 32")
    ap.add_argument("--quiet", action="store_true", help="不打访问日志")
    ap.add_argument("--json-status", action="store_true", help="只打一份 /api/status 报告后退出")
    return ap


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    if args.json_status:
        print(json.dumps(handlers.status_report(prefer=args.prefer), ensure_ascii=False, indent=2))
        return 0
    staging = staging_mod.Staging(args.staging_dir, ttl=args.ttl,
                                  max_bytes=(args.max_mib * 1048576) if args.max_mib else
                                  staging_mod.MAX_UPLOAD_BYTES)
    try:
        serve(args.host, args.port, staging=staging, prefer=args.prefer, quiet=args.quiet)
    except BindFailedError as ex:
        print(str(ex), file=sys.stderr)
        return 2
    except KernelError as ex:                     # 例如 --host 0.0.0.0
        print(json.dumps(ex.as_envelope(), ensure_ascii=False), file=sys.stderr)
        print(f"内核拒绝启动：{ex.message}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
