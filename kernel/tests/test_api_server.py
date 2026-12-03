"""HTTP 服务的启动面与 CORS 放行（合同 §4.2 只绑回环 + §4.4 错误码走信封）。

这些测试是**真起服务真发请求**的：CORS 预检、跨源头、状态码这些行为没法靠读代码确认，
而「内核明明活着、界面显示连不上」这种假故障正是跨源没做对的样子。
默认端口 26791 上可能已经有常驻内核（开发态就是这么跑的），所以测试一律用 `port=0`
拿临时端口 —— 那是**显式**要的临时端口，不是服务自己换的端口，两回事。
"""

import json
import socket
import threading
import urllib.error
import urllib.request

import pytest

from kernel.api import cors, server
from kernel.api.errors import KernelError
from kernel.api.staging import Staging

CONTRACT_CODES = ("EDGE_NOT_FOUND", "NEEDS_REVIEW", "WEIGHT_MISSING",
                  "PROVIDER_FALLBACK", "PRINT_BLOCKED")


@pytest.fixture
def live(tmp_path):
    """起一个真的内核服务，返回 (base_url, staging, server)。"""
    st = Staging(tmp_path / "staging", ttl=60, max_bytes=1024 * 1024)
    srv = server.create_server("127.0.0.1", 0, staging=st, quiet=True)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.1},
                              daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{port}", st, srv
    finally:
        srv.shutdown()
        srv.server_close()
        thread.join(timeout=3)


def get(url, headers=None):
    req = urllib.request.Request(url, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            return res.status, dict(res.headers), res.read()
    except urllib.error.HTTPError as ex:
        return ex.code, dict(ex.headers), ex.read()


def request(url, body, headers=None, method="POST"):
    req = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            return res.status, dict(res.headers), res.read()
    except urllib.error.HTTPError as ex:
        return ex.code, dict(ex.headers), ex.read()


# ── 只绑回环 ────────────────────────────────────────────────────────────────
def test_default_bind_is_the_contract_address():
    assert server.DEFAULT_HOST == "127.0.0.1"
    assert server.DEFAULT_PORT == 26791          # ANTBOX.md §4.1，不撞宿主 26789


@pytest.mark.parametrize("host", ["0.0.0.0", "::", "192.168.1.20", "localhost", ""])
def test_refuses_any_non_loopback_bind(host):
    """`localhost` 也拒：要的是**数字回环地址**，避免 hosts 文件被改后悄悄绑到别处。"""
    with pytest.raises(KernelError) as ex:
        server.ensure_loopback(host)
    assert ex.value.code == "BAD_REQUEST"
    assert ex.value.domain == "transport"


def test_accepts_loopback_forms():
    assert server.ensure_loopback("127.0.0.1") == "127.0.0.1"
    assert server.ensure_loopback("::1") == "::1"


def test_port_taken_exits_loudly_does_not_switch(live):
    """端口被占 → BindFailedError + 非零退出文案，**绝不退到别的端口**。"""
    base, _st, srv = live
    busy = srv.server_address[1]
    with pytest.raises(server.BindFailedError) as ex:
        server.create_server("127.0.0.1", busy)
    text = str(ex.value)
    assert f"127.0.0.1:{busy}" in text
    assert "不会自动换端口" in text
    assert "lsof" in text                       # 排障第一步就写在报错里


def test_bind_hint_names_the_port_when_occupied(tmp_path, monkeypatch):
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen(1)
    port = sock.getsockname()[1]
    try:
        with pytest.raises(server.BindFailedError) as ex:
            server.create_server("127.0.0.1", port, staging=Staging(tmp_path))
        assert str(port) in str(ex.value)
    finally:
        sock.close()


# ── CORS ────────────────────────────────────────────────────────────────────
def test_preflight_echoes_local_origin(live):
    base, _st, _srv = live
    status, headers, _body = request(
        f"{base}/api/v1/tasks", b"",
        {"Origin": "http://localhost:5174", "Access-Control-Request-Method": "POST",
         "Access-Control-Request-Headers": "content-type"}, method="OPTIONS")
    assert status == 204
    assert headers["Access-Control-Allow-Origin"] == "http://localhost:5174"
    assert headers["Access-Control-Allow-Origin"] != "*"
    assert "POST" in headers["Access-Control-Allow-Methods"]
    assert "Content-Type" in headers["Access-Control-Allow-Headers"]
    assert headers["Access-Control-Allow-Private-Network"] == "true"   # Chrome PNA
    assert headers["Vary"] == "Origin"


def test_preflight_denies_foreign_origin(live):
    base, _st, _srv = live
    status, headers, body = request(
        f"{base}/api/v1/tasks", b"",
        {"Origin": "https://evil.example.com", "Access-Control-Request-Method": "POST"},
        method="OPTIONS")
    assert status == 403
    assert "Access-Control-Allow-Origin" not in headers
    assert json.loads(body)["error"]["code"] == "ORIGIN_DENIED"


@pytest.mark.parametrize("origin", [
    "http://localhost:5174", "http://localhost:4173", "http://127.0.0.1:5173",
    "http://127.0.0.7:9999", "https://localhost:3000"])
def test_local_origins_allowed_regardless_of_port(origin):
    """Vite `strictPort:false` 会自己往后找端口，所以放行按**主机**不按端口。"""
    assert cors.is_allowed_origin(origin) is True
    assert cors.cors_headers(origin)["Access-Control-Allow-Origin"] == origin


@pytest.mark.parametrize("origin", [
    "https://evil.example", "http://192.168.1.7:5174", "http://example.com.localhost.evil",
    "null", "file://"])
def test_non_local_origins_denied(origin):
    assert cors.is_allowed_origin(origin) is False
    assert cors.cors_headers(origin) == {}


def test_no_origin_means_not_a_browser_request(live):
    """curl / CLI 没有 Origin：正常应答但不发 CORS 头（发了会让缓存按来源分键）。"""
    base, _st, _srv = live
    status, headers, body = get(f"{base}/api/status")
    assert status == 200
    assert "Access-Control-Allow-Origin" not in headers
    assert json.loads(body)["kernel"]["process"] == "anttoolbox-kernel"


def test_cross_origin_get_carries_cors_headers(live):
    base, _st, _srv = live
    status, headers, _body = get(f"{base}/api/status", {"Origin": "http://localhost:5174"})
    assert status == 200
    assert headers["Access-Control-Allow-Origin"] == "http://localhost:5174"
    assert "X-Anttoolbox-Error" in headers["Access-Control-Expose-Headers"]


def test_wildcard_in_env_is_rejected_not_applied(monkeypatch):
    monkeypatch.setenv(cors.ENV_ALLOW_ORIGINS, "*, https://evil.example, http://127.0.0.1:6173")
    good, denied = cors._extra_origins()
    assert "http://127.0.0.1:6173" in good
    assert "*" in denied and "https://evil.example" in denied
    assert cors.is_allowed_origin("https://evil.example") is False


# ── 错误信封：业务失败必须带 code 到达页面 ──────────────────────────────────
def test_business_error_is_http_200_with_code(live):
    """§4.4 的码要能到界面。非 2xx 会被 kernel-client.ts:222 丢掉响应体、
    只剩 `upstream_error`，「算法判不出来」就退化成「程序坏了」—— 所以必须 200。"""
    base, _st, _srv = live
    status, headers, body = request(
        f"{base}/api/v1/tasks",
        json.dumps({"capability": "toolbox.idphoto.detect_face@1",
                    "input": {"image": "sha256:" + "0" * 64}}).encode(),
        {"Content-Type": "application/json"})
    assert status == 200
    payload = json.loads(body)
    assert payload["ok"] is False
    assert payload["error"]["code"] in {"HANDLE_NOT_FOUND", "WEIGHT_MISSING", "NEEDS_REVIEW"}
    assert headers["X-Anttoolbox-Error"] == payload["error"]["code"]


def test_unknown_capability_codes_as_not_registered(live):
    base, _st, _srv = live
    status, _h, body = request(
        f"{base}/api/v1/tasks",
        json.dumps({"capability": "toolbox.imagefix.find_edges@99", "input": {}}).encode(),
        {"Content-Type": "application/json"})
    assert status == 200
    err = json.loads(body)["error"]
    assert err["code"] == "CAPABILITY_NOT_REGISTERED"
    assert err["code_alias"] == "capability_not_registered"


def test_malformed_json_is_transport_error(live):
    base, _st, _srv = live
    status, _h, body = request(f"{base}/api/v1/tasks", b"{not json",
                                {"Content-Type": "application/json"})
    assert status == 400
    assert json.loads(body)["error"]["code"] == "BAD_REQUEST"


def test_unknown_path_404(live):
    base, _st, _srv = live
    status, _h, body = get(f"{base}/api/nope")
    assert status == 404
    assert json.loads(body)["error"]["code"] == "NOT_FOUND"


def test_routes_are_the_ones_kernel_client_promises(live):
    """三条路径是 `kernel-client.ts:174-176` 先写死的，内核实现对端 —— 改一个字就是两边对不上。"""
    base, _st, _srv = live
    assert get(f"{base}/api/status")[0] == 200
    # 空任务体是「请求本身不对」→ 4xx；而能力失败一律 200 信封（见上面那条测试）。
    status, _h, body = request(f"{base}/api/v1/tasks", b"{}",
                               {"Content-Type": "application/json"})
    assert status == 400
    assert json.loads(body)["error"]["code"] == "BAD_REQUEST"
    assert request(f"{base}/api/images", b"")[0] in (400, 415)


def test_error_table_covers_the_contract_codes():
    from kernel.api import errors
    for code in CONTRACT_CODES:
        assert code in errors.ERROR_DOMAIN, f"{code} 没登记域：§4.4 点名的码不能少"
    assert errors.domain_of("NEEDS_REVIEW") == "algorithm"
    assert errors.domain_of("PRINT_BLOCKED") == "policy"
    assert errors.domain_of("WEIGHT_MISSING") == "setup"
    assert errors.domain_of("PROVIDER_FALLBACK") == "runtime"
    assert errors.domain_of("INTERNAL_ERROR") == "internal"


def test_status_endpoint_never_raises_even_if_probing_breaks(live, monkeypatch):
    """§4.3 的硬要求：状态端点不许抛。探测挂了也只是少一项，回 200 + 一份如实的报告。"""
    from kernel.shared import paths

    def boom(*a, **k):
        raise RuntimeError("权重表读挂了")
    monkeypatch.setattr(paths, "weights_status", boom)
    base, _st, _srv = live
    status, _h, body = get(f"{base}/api/status")
    assert status == 200
    report = json.loads(body)
    assert report["weights"] == []
    assert any("weights_status 失败" in p for p in report["problems"])


# ── GET /api/staged/<sha256>：把产物取回页面 ────────────────────────────────
def _put(st, data=b"%PDF-1.4 fake", filename="试卷_20261017_01.pdf",
         mime="application/pdf"):
    return st.put(data, filename=filename, mime=mime, module="imagefix",
                  kind="artifact")


def test_staged_route_is_advertised():
    assert "GET /api/staged/<sha256>" in server.KERNEL_API_ROUTES


def test_staging_purge_route_deletes_unexpired_objects(live):
    """POST /api/staging/purge = 「一键清空今日客户文件」的内核一半（§5.3）。

    不能只清过期对象：用户点清场时，900s 内还活着的客片也必须物理删掉。
    """
    base, st, _srv = live
    stored = _put(st)
    assert stored.path.exists()

    status, _headers, body = request(f"{base}/api/staging/purge", b"")
    assert status == 200
    payload = json.loads(body)
    assert payload["ok"] is True
    assert payload["data"]["purged"]["removed"] == 1
    assert payload["data"]["purged"]["all"] is True
    assert st.info()["live_objects"] == 0
    assert not stored.path.exists()

    # 清场后再取同一个句柄：走 200 信封的 HANDLE_NOT_FOUND，页面才知道要重新上传。
    status, _h, body = get(f"{base}/api/staged/{stored.id}")
    assert status == 200
    assert json.loads(body)["error"]["code"] == "HANDLE_NOT_FOUND"


def test_staging_purge_is_in_the_advertised_routes():
    assert "POST /api/staging/purge" in server.KERNEL_API_ROUTES


def test_staged_get_returns_the_bytes_verbatim(live):
    base, st, _srv = live
    stored = _put(st)
    status, hdr, body = get(f"{base}/api/staged/{stored.id}")
    assert status == 200
    assert body == b"%PDF-1.4 fake"
    assert hdr["Content-Type"] == "application/pdf"
    assert hdr["Content-Length"] == str(len(body))
    assert hdr["Cache-Control"] == "no-store"


def test_staged_get_refreshes_ttl_so_a_slow_download_survives(live):
    base, st, _srv = live
    stored = _put(st)
    before = st.resolve(stored.id, refresh=False).meta["expires_at"]
    get(f"{base}/api/staged/{stored.id}")
    assert st.resolve(stored.id, refresh=False).meta["expires_at"] >= before


def test_staged_get_missing_handle_is_an_envelope_not_a_dropped_connection(live):
    """回归用例：早先 do_GET 没有错误兜底，不存在的句柄会让线程抛出去、
    连接被直接掐断，页面只能报「连不上内核」——那是最容易被误诊成装机坏了。"""
    base, _st, _srv = live
    status, _hdr, body = get(f"{base}/api/staged/sha256:{'0' * 64}")
    assert status == 200                     # 业务错误走 200 信封，页面才拿得到「重新上传」
    assert json.loads(body)["error"]["code"] == "HANDLE_NOT_FOUND"


@pytest.mark.parametrize("junk", ["notahandle",
                                  "../../../etc/passwd",
                                  "%2f%2e%2e%2fetc%2fpasswd",
                                  "sha256:zz" + "0" * 62,
                                  ""])
def test_staged_get_refuses_anything_that_is_not_a_sha256_handle(live, junk):
    """句柄是唯一能拼进文件系统路径的入参，所以形状不对必须在 resolve 之前就被拒。"""
    base, _st, _srv = live
    status, _hdr, body = get(f"{base}/api/staged/{junk}")
    assert status == 400
    assert json.loads(body)["error"]["code"] == "BAD_REQUEST"


def test_staged_get_denies_foreign_origin(live):
    base, st, _srv = live
    stored = _put(st)
    status, _hdr, body = get(f"{base}/api/staged/{stored.id}",
                             headers={"Origin": "https://evil.example"})
    assert status == 403
    assert json.loads(body)["error"]["code"] == "ORIGIN_DENIED"


def test_staged_get_allows_loopback_origin_and_echoes_it(live):
    base, st, _srv = live
    stored = _put(st)
    status, hdr, _body = get(f"{base}/api/staged/{stored.id}",
                             headers={"Origin": "http://127.0.0.1:5175"})
    assert status == 200
    assert hdr["Access-Control-Allow-Origin"] == "http://127.0.0.1:5175"


def test_staged_filename_header_cannot_be_injected(live):
    """文件名只用于下载建议，但带引号/换行的名字会把响应头切开 —— 必须洗。"""
    base, st, _srv = live
    evil = 'a.pdf"\r\nX-Injected: yes\r\n名前.xlsx'
    stored = _put(st, filename=evil)
    _status, hdr, _body = get(f"{base}/api/staged/{stored.id}")
    assert "X-Injected" not in hdr
    disp = hdr["Content-Disposition"]
    assert "\r\n" not in disp and '"' not in disp


def test_doc_dewarp_install_multipart_forwards_compliance_fields(live, tmp_path, monkeypatch):
    from kernel.shared import model_registry, paths

    monkeypatch.setattr(paths, "MODELS_ROOT", tmp_path / "models")
    monkeypatch.setattr(model_registry, "_doc_grid_contract", lambda _data: (488, 712))
    base, _st, _srv = live
    boundary = "anttoolbox-dewarp-test"
    fields = {
        "modelId": "custom",
        "name": "接口展平模型",
        "task": "doc-dewarp",
        "license": "commercial-written",
        "sourceUrl": "https://example.com/model",
        "sourceNote": "作者提供的权重",
        "licenseNote": "书面授权覆盖本产品商业使用",
        "commercialConfirmed": "yes",
        "scale": "2",
    }
    segments = []
    for name, value in fields.items():
        segments.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode()
        )
    segments.append(
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="grid.onnx"\r\n'
        "Content-Type: application/octet-stream\r\n\r\nfake-onnx\r\n".encode()
    )
    body = b"".join(segments) + f"--{boundary}--\r\n".encode()
    status, _headers, response = request(
        f"{base}/api/models/install", body,
        {"Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    assert status == 200
    payload = json.loads(response)
    assert payload["ok"] is True, payload
    installed = payload["data"]
    assert installed["task"] == "doc-dewarp"
    assert installed["license"] == "commercial-written"
    assert installed["commercialUse"] == "confirmed"
    assert installed["sourceNote"] == "作者提供的权重"
    assert installed["licenseNote"] == "书面授权覆盖本产品商业使用"
    assert installed["adapter"] == "uvdoc-grid-v1"
    assert installed["inputSize"] == [488, 712]
    assert installed["scale"] == 1


# ── POST 来源门禁（2026-11-06 安全修复回归）───────────────────────────────────
# CORS 只挡浏览器「读响应」，挡不住 text/plain、multipart/form-data 这类**简单请求**
# 造成的副作用（调能力 / 装删模型 / 写盘）。所以 POST 必须在服务端自己校验 Origin + Host。
# 无 Origin 的 curl / CLI / 宿主进程按 cors.is_loopback_origin(None)=True 的既有语义放行。

TASK_BODY = json.dumps({"capability": "toolbox.imagefix.detect@1.0", "input": {}})
JSON_HDR = {"Content-Type": "application/json"}


def test_post_rejects_cross_site_origin(live):
    """任意网页带 evil Origin 发简单 POST，必须 403 ORIGIN_DENIED，不能触发能力。"""
    base, _st, _srv = live
    status, hdr, body = request(f"{base}/api/v1/tasks", TASK_BODY.encode(),
                                {**JSON_HDR, "Origin": "http://evil.example.com"})
    assert status == 403
    assert hdr.get("X-Anttoolbox-Error") == "ORIGIN_DENIED"
    assert b"ORIGIN_DENIED" in body


def test_post_rejects_dns_rebinding_host(live):
    """DNS rebinding：Origin 看着是本机、但 Host 是攻击者域名，也要拒。"""
    base, _st, _srv = live
    status, hdr, body = request(
        f"{base}/api/v1/tasks", TASK_BODY.encode(),
        {**JSON_HDR, "Origin": "http://localhost:5173", "Host": "evil.example.com"})
    assert status == 403
    assert hdr.get("X-Anttoolbox-Error") == "ORIGIN_DENIED"


def test_post_allows_loopback_origin(live):
    """本机页面（回环 Origin + 回环 Host）必须能过门禁，只按业务逻辑回 400。"""
    base, _st, _srv = live
    status, hdr, body = request(f"{base}/api/v1/tasks", TASK_BODY.encode(),
                                {**JSON_HDR, "Origin": "http://127.0.0.1:5173"})
    assert status == 400                              # 空 input → BAD_REQUEST，不是被门禁挡
    assert hdr.get("X-Anttoolbox-Error") != "ORIGIN_DENIED"


def test_get_rejects_dns_rebinding_host(live):
    """GET 也要判 Host：读状态/读产物同样会泄露（原实现只挡了 POST）。"""
    base, _st, _srv = live
    status, hdr, body = get(f"{base}/api/status", {"Host": "evil.example.com"})
    assert status == 403
    assert hdr.get("X-Anttoolbox-Error") == "ORIGIN_DENIED"
    assert "ORIGIN_DENIED" in body.decode()


def test_put_returns_error_envelope_not_html(live):
    """未支持的动词回错误信封，不再落 BaseHTTPRequestHandler 的 501 HTML。"""
    base, _st, _srv = live
    status, hdr, body = request(f"{base}/api/status", b"", method="PUT")
    assert status == 405
    assert hdr.get("X-Anttoolbox-Error") == "METHOD_NOT_ALLOWED"
    assert "METHOD_NOT_ALLOWED" in body.decode()


def test_head_mirrors_get_without_body(live):
    base, _st, _srv = live
    status, hdr, body = request(f"{base}/api/status", b"", method="HEAD")
    assert status == 200
    assert body == b"" or body is None
    assert hdr.get("X-Anttoolbox-Kernel")


def test_post_allows_no_origin_client(live):
    """curl / CLI / 宿主无 Origin：按既有语义放行，不被来源门禁误伤。"""
    base, _st, _srv = live
    status, hdr, _body = request(f"{base}/api/v1/tasks", TASK_BODY.encode(), JSON_HDR)
    assert status == 400                              # 业务回 400，不是 403
    assert hdr.get("X-Anttoolbox-Error") != "ORIGIN_DENIED"


def test_json_body_over_limit_is_rejected_not_truncated(live):
    """超长任务体要显式 PAYLOAD_TOO_LARGE，不能静默截断（截断的 JSON 会报成「非法 JSON」）。"""
    base, st, _srv = live
    huge = b"x" * (st.max_bytes + 1024)
    try:
        status, hdr, _body = request(f"{base}/api/v1/tasks", huge,
                                     {**JSON_HDR, "Content-Length": str(len(huge))})
    except (urllib.error.URLError, ConnectionError, OSError):
        # 服务端不读 body 就拒绝并关连接，客户端写 body 时可能先撞到 broken pipe；
        # 这本身就是「没被静默接受」的证据，放行。
        return
    assert status == 413
    assert hdr.get("X-Anttoolbox-Error") == "PAYLOAD_TOO_LARGE"
