"""本地来源放行（开发态页面 `http://localhost:5174` → 内核 `127.0.0.1:26791` 跨源）。

为什么必须做而不是关：内核只绑回环并不能挡住浏览器 —— 页面在 `localhost:5174`，
fetch 到 `127.0.0.1:26791` 是两个源（端口不同即不同源），没有 CORS 头页面拿到的就是
`TypeError: Failed to fetch`，而 `kernel-client.ts:198` 会把它归一成
`kernel_unreachable`，于是「内核明明活着，界面显示连不上」。这类假故障最难排，
所以预检与响应头两处都得发对。

只放行本地来源，**绝不写 `*`**：内核的能力面将来要被宿主广播转发（§4.2），
一旦允许任意源，任何网页都能让这台机器跑模型、读暂存图片。判据按**来源本身**而不按端口：
`http://` + 回环主机名（localhost / 127.0.0.1 / [::1]），端口不限 ——
Vite 的 `strictPort:false` 会自己往后找端口（本机实测 5173、5174 同时被占），
把端口写死成 allowlist 会在别人换端口起跑时莫名其妙 403。这不是放宽：主机名仍是回环。

`ANTTOOLBOX_ALLOW_ORIGINS` 可以补精确来源（逗号分隔），用来放宿主 WebView 的自定义源；
通配 `*` 在这个变量里也会被拒绝，且拒绝是显式的、不是默默忽略。
"""

from ipaddress import ip_address
from urllib.parse import urlsplit

ENV_ALLOW_ORIGINS = "ANTTOOLBOX_ALLOW_ORIGINS"

#: 回环主机名 / 网段。浏览器只会用 localhost 或 127.x.x.x 访问本机；
#: `0.0.0.0` **不在**这里 —— 它是「绑所有网卡」的写法，不是「本机来源」的写法，
#: 放行它等于给局域网页面开了口子。
LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "[::1]", "::1"})

#: 明确登记过的开发端口，只用于文案与测试，不作为放行判据（见模块 docstring）。
KNOWN_DEV_PORTS = (5173, 5174, 5175, 4173)

ALLOW_METHODS = "GET, POST, OPTIONS"
ALLOW_HEADERS = "Content-Type, Accept, X-Anttoolbox-Token"
EXPOSE_HEADERS = "X-Anttoolbox-Error, X-Anttoolbox-Kernel"
MAX_AGE_SECONDS = 600


def _extra_origins(raw: str | None = None) -> tuple[frozenset[str], tuple[str, ...]]:
    """`ANTTOOLBOX_ALLOW_ORIGINS` 的解析结果 = (放行的精确来源, 被拒绝的条目)。

    通配 `*` 与任何非 http/回环的条目**会被拒绝并且回显原因**，不是默默丢掉 ——
    店主以为配上了 `*` 结果一直 403 是最难排的那种「配置没生效」。
    """
    import os
    chunks = (raw if raw is not None else os.environ.get(ENV_ALLOW_ORIGINS, "")).split(",")
    good: set[str] = set()
    denied: list[str] = []
    for chunk in chunks:
        chunk = chunk.strip().rstrip("/")
        if not chunk:
            continue
        if chunk == "*" or not is_loopback_origin(chunk):
            denied.append(chunk)
            continue
        good.add(chunk)
    return frozenset(good), tuple(denied)


def is_loopback_origin(origin: str | None) -> bool:
    """来源是否本机页面。`None`（curl / 非浏览器）也算放行 —— CORS 只约束浏览器。

    http 与 https 都收：开发态 Vite 是 http，宿主 WebView（M4）常用 `https://localhost`
    或自带 scheme 的本地源；判据是**主机必须在回环**，scheme 放宽不改变这一点。
    """
    if origin is None:
        return True
    if not origin or origin == "null":
        return False        # 沙箱 iframe / file:// 的 null 源不是「本机页面」，拒
    try:
        parts = urlsplit(origin)
        host = (parts.hostname or "").lower()
    except ValueError:
        # `ANTTOOLBOX_ALLOW_ORIGINS` 里写错一个 IPv6 源（如 `http://[::1`）会让
        # urlsplit/parts.hostname 抛 ValueError。这条判据会被 /api/status 的
        # cors.describe() 调到，未捕获就是状态端点整份 500（§4.3 不许抛）。
        return False
    if parts.scheme not in ("http", "https"):
        return False
    if host in LOOPBACK_HOSTS:
        return True
    try:                                   # 127.0.0.2 / 127.1 之类同样是回环
        return ip_address(host).is_loopback
    except ValueError:
        return False


def is_allowed_origin(origin: str | None) -> bool:
    good, _denied = _extra_origins()
    if origin and origin.strip().rstrip("/") in good:
        return True
    return is_loopback_origin(origin)


def cors_headers(origin: str | None, *, preflight: bool = False) -> dict[str, str]:
    """要发到头上的字段。来源不在白名单 → 返回空 dict（不发 ACAO，浏览器自然拦下）。"""
    if not is_allowed_origin(origin):
        return {}
    if not origin:
        # 没有 Origin 就不是跨源请求（同源页面 / curl / CLI）：不必发头，发了反而
        # 让中间缓存按来源分键变复杂。`null`（file://、沙箱 iframe）已在放行判据里拒掉。
        return {}
    out = {
        "Access-Control-Allow-Origin": origin,      # 回显具体来源，不用 `*`
        "Vary": "Origin",                            # 回显必须声明随来源变
        "Access-Control-Expose-Headers": EXPOSE_HEADERS,
    }
    if preflight:
        out["Access-Control-Allow-Methods"] = ALLOW_METHODS
        out["Access-Control-Allow-Headers"] = ALLOW_HEADERS
        out["Access-Control-Max-Age"] = str(MAX_AGE_SECONDS)
        # Chrome 的 Private Network Access 预检：页面从本地往回环端口发，
        # 少了这个头会被 PNA 单独拦一次（报错长得像连不上，最难排）。
        out["Access-Control-Allow-Private-Network"] = "true"
    return out


def describe() -> dict:
    """给 /api/status 看：放行判据 + 显式配了但被拒的条目（配错要看得见，别静默丢）。"""
    good, denied = _extra_origins()
    return {"policy": "loopback-only", "wildcard_allowed": False,
            "loopback_hosts": sorted(LOOPBACK_HOSTS), "schemes": ["http", "https"],
            "ports": "any (Vite strictPort:false 会自己往后找端口)",
            "extra_origins": sorted(good), "rejected_origins": list(denied),
            "env": ENV_ALLOW_ORIGINS}
