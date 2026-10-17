"""`python -m kernel.api` —— 内核 HTTP 服务的进程入口。

    python -m kernel.api                             # 权重在 kernel/models/ 下，无需额外挂载
    ANTTOOLBOX_WEIGHT_DIRS=<某目录> python -m kernel.api   # 临时挂一份历史权重
    python -m kernel.api --json-status          # 不起服务，只打一份状态报告

进程名按合同 §4.1 是 `anttoolbox-kernel`（打包态由 spec 指定）；
M4 之前开发态就这么直跑，页面直连 `http://127.0.0.1:26791`。
"""

import sys

from kernel.api.server import main

if __name__ == "__main__":
    sys.exit(main())
