"""`python -m kernel.api` —— 内核 HTTP 服务的进程入口。

    ANTTOOLBOX_WEIGHT_DIRS=../idphoto/models python -m kernel.api
    python -m kernel.api --json-status          # 不起服务，只打一份状态报告

进程名按合同 §4.1 是 `anttoolbox-kernel`（打包态由 spec 指定）；
M4 之前开发态就这么直跑，页面直连 `http://127.0.0.1:26791`。
"""

import sys

from kernel.api.server import main

if __name__ == "__main__":
    sys.exit(main())
