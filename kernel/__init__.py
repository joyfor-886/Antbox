"""蚂蚁工具箱内核（anttoolbox-kernel）。

无 UI 的本地服务：AntMate 桌面宿主按「本地服务托管」把它拉起在 127.0.0.1:26791，
页面零直连，所有能力调用经宿主签名转发。也可以脱离 UI 用 `python -m kernel.cli` 直接跑。

顶层只放子包，不放业务代码；能力归属见 ANTOOLBOX.md。
"""
