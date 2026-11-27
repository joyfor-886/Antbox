"""试卷扫描算法层。M-1 只建空壳，业务逻辑在 M0 之后写。

规划的四段：geometry（找边→透视→拉直）/ color（彩黑判定→分路增强）/
erase（手写 mask→抹除→修补→质检）/ layout（归一→多页→PDF/JPEG）。
"""
