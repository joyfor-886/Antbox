"""断网要求（brief §6.5 / 合同 §7）：**没有网络也必须能跑完**。

判据不是「看起来没联网」，而是**把出站连接真的掐掉**再跑一遍：
`socket.create_connection` / `socket.socket.connect` 打到非回环地址一律抛错，
然后 `GET /api/status` 与证件照能力照常应答。这样任何「顺手去下载权重 / 调云端 EP」
的代码路径都会当场暴露，而不是等门店断网时才发现。

顺带钉住 §4.5 D-2 的合规红线：onnxruntime 1.31 会把 `AzureExecutionProvider`
列为可用，而它会真往外发请求 —— 底座已拉黑，这里验证拉黑没被绕过。
"""

import json
import socket
import threading
import urllib.request
from pathlib import Path

import pytest

from kernel.api import handlers, server
from kernel.api.staging import Staging
from kernel.shared import inference, paths

LOOPBACK = {"127.0.0.1", "::1", "localhost"}


@pytest.fixture
def airgapped(monkeypatch):
    """掐掉一切非回环出站。回环保留：内核自己的 HTTP 就在 127.0.0.1 上。"""
    real_connect = socket.socket.connect
    real_create = socket.create_connection

    def guard_connect(self, address, *a, **k):
        host = address[0] if isinstance(address, tuple) else address
        if isinstance(host, str) and host not in LOOPBACK:
            raise OSError(f"断网模拟：拒绝对外连接 {address!r}")
        return real_connect(self, address, *a, **k)

    def guard_create(address, *a, **k):
        host = address[0] if isinstance(address, tuple) else address
        if isinstance(host, str) and host not in LOOPBACK:
            raise OSError(f"断网模拟：拒绝对外连接 {address!r}")
        return real_create(address, *a, **k)

    monkeypatch.setattr(socket.socket, "connect", guard_connect, raising=False)
    monkeypatch.setattr(socket, "create_connection", guard_create)
    yield


@pytest.fixture
def live(tmp_path):
    st = Staging(tmp_path / "st", ttl=120)
    srv = server.create_server("127.0.0.1", 0, staging=st, quiet=True)
    thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05},
                              daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{srv.server_address[1]}", st, srv
    finally:
        srv.shutdown()
        srv.server_close()
        thread.join(timeout=3)


def fetch(url, headers=None):
    req = urllib.request.Request(url, headers=headers or {})
    with urllib.request.urlopen(req, timeout=30) as res:
        return res.status, dict(res.headers), res.read()


def test_status_answers_without_network(airgapped, live):
    base, _st, _srv = live
    status, _h, body = fetch(f"{base}/api/status")
    report = json.loads(body)
    assert status == 200
    assert report["kernel"]["version"]
    assert report["weights"], "状态报告必须带着权重清单"
    assert report["inference"]["plan"]["backend"] == "onnxruntime"
    assert report["offline"]["outbound_allowed"] is False


def test_capability_answers_without_network(airgapped, live):
    base, _st, srv = live
    demo = Path(__file__).resolve().parent / "baselines" / "inputs" / "张三.jpg"
    if paths.weight_path("modnet.onnx", "idphoto") is None:
        pytest.skip("没挂 idphoto 权重，离线跑不了真算法")
    if not demo.is_file():
        pytest.skip(f"离线用例需要真样张：{demo} 不在")
    sample = demo.read_bytes()
    boundary = "----offlineBoundary"
    body = ((f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; "
             f"filename=\"zhangsan.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n").encode()
            + sample + b"\r\n"
            + f"--{boundary}--\r\n".encode())
    req = urllib.request.Request(f"{base}/api/images", data=body,
                                 headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(req, timeout=60) as res:
        handle = json.loads(res.read())["data"]["id"]
    task = json.dumps({"capability": "toolbox.idphoto.swap_bg@1",
                       "input": {"image": handle, "color": "blue", "size": "一寸"}}).encode()
    req2 = urllib.request.Request(f"{base}/api/v1/tasks", data=task,
                                  headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req2, timeout=180) as res:
        payload = json.loads(res.read())
    assert payload["ok"] is True, payload
    assert payload["data"]["provider"]["tier"] == "cpu"


def test_cloud_provider_is_blocked_even_though_available():
    """本机 ort 1.31 的 available 里就有 Azure EP —— 它**绝不能**被选进 chosen。"""
    plan = inference.detect_providers("auto")
    available = plan.available
    if "AzureExecutionProvider" not in available:
        pytest.skip("这台机器的 onnxruntime 没把 Azure EP 列为可用")
    assert "AzureExecutionProvider" not in plan.chosen
    assert any("屏蔽" in r for r in plan.reasons)


def test_openai_http_endpoints_are_not_imported_by_kernel():
    """产品路径里不得存在任何外发模型服务的代码（§7）。
    内核 import 面里出现云 SDK 就算越线 —— 连实验代码也不写（店主已裁定）。"""
    import sys

    banned = [m for m in sys.modules
              if m.split(".")[0] in ("openai", "anthropic", "requests", "httpx", "urllib3",
                                     "boto3", "google", "azure")]
    assert banned == [], f"内核拖进了云端依赖：{banned}"
