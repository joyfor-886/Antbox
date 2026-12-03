"""HTTP 入口：能力路由 + 本地来源放行 + 大图暂存。

M-1 的空壳在这里落地（ANTBOX.md §4.2/§4.3/§4.4）。三条不可让的形态：

1. **只绑回环**。默认 `127.0.0.1:26791`，绑不上就明确报错退出，**绝不静默换端口** ——
   门店排障时「到底哪个进程在服务」必须唯一确定；换端口等于换个进程。
   本机开发想换端口只能显式 `--port`，测试里才允许 `port=0`（显式要临时端口）。
2. **页面直连内核**（开发态）。M4 换成宿主 `invoke` 转发时改的是传输端不是路由，
   所以端点形状照 `web/src/lib/kernel-client.ts` 的既有约定实现：
   `GET /api/status` / `POST /api/images` / `POST /api/v1/tasks`，能力名 `name@version`。
3. **业务错误走信封不走 HTTP 码**。`kernel-client.ts:222` 在 `!res.ok` 时丢掉响应体、
   只按状态码归一成 `bad_request`/`upstream_error`。所以「缺权重」「算法判不出来」
   「打印门禁拦截」这些**必须**用 HTTP 200 + `{ok:false, error:{code,...}}` 回，
   界面才看得到 code；4xx/5xx 只留给真正的传输级错误（body 读不出、路径不存在、超大包）。

只用标准库（`ThreadingHTTPServer` 那一路）：店主明确不要把包搞重，
fastapi/flask/uvicorn 一律不引。内核不得 import 任何 UI 框架。
"""

KERNEL_API_ROUTES = ("GET /api/status", "POST /api/images", "POST /api/v1/tasks",
                     "POST /api/staging/purge",
                     "GET /api/models", "POST /api/models/install",
                     "POST /api/models/remove", "GET /api/staged/<sha256>")
