# 蚂蚁工具箱 · 本地演示包（macOS / Windows）

这是一个 **本地测试壳**（Electron + 本地内核），当前版本 `0.0.1-alpha`，不是门店正式宿主。
正式链路仍是 Windows 上的 AntMate 宿主；本目录用于在 Mac / Windows 上双击试用。
内核自带的 `0.1.0-m1` 是内核协议版本，不跟产品版本号走。

## 打包步骤

```bash
# 1. Web
cd web && npm run build && cd ..

# 2. 内核（macOS 原生 Mach-O；PyInstaller 不能跨平台）
/Users/joyfor/Documents/idphoto-mac-env/bin/python -m PyInstaller pack/anttoolbox-kernel.spec --noconfirm

# 3. 暂存 Resources
rm -rf desktop/build/kernel desktop/build/web
mkdir -p desktop/build/kernel/models/idphoto
cp -R dist/anttoolbox-kernel/. desktop/build/kernel/
cp kernel/models/idphoto/modnet.onnx kernel/models/idphoto/face_detection_yunet_2023mar.onnx \
   desktop/build/kernel/models/idphoto/
cp -R web/dist desktop/build/web

# 4. 组装 .app（使用本地 Electron.app，避免打包器再下载）
#    见本次构建记录：release/蚂蚁工具箱.app
# 5. ad-hoc 签名 + DMG
codesign --deep --force --sign - "desktop/release/蚂蚁工具箱.app"
hdiutil create -volname "蚂蚁工具箱" -srcfolder "desktop/release/蚂蚁工具箱.app" \
  -ov -format UDZO "desktop/release/蚂蚁工具箱-macOS-arm64-0.0.1-alpha.dmg"
```

## Windows 安装包（x64）

内核必须先在 Windows 上构建（PyInstaller 不能跨平台）。本机用 Windows 11 VM 走过一遍：

```powershell
# Windows 侧：x64 Python 3.13（ARM64 Windows 上跑 x64 模拟也可以）
py -3.13 -m pip install numpy pillow opencv-python-headless "rembg[cpu]" pymatting ^
  scikit-image scipy numba llvmlite piexif jsonschema platformdirs pooch requests ^
  packaging pillow-heif pypdfium2 onnxruntime pyinstaller
python -m PyInstaller pack\anttoolbox-kernel.spec --noconfirm
# 产物：dist\anttoolbox-kernel\anttoolbox-kernel.exe（PE32+ x86-64）+ _internal
```

```bash
# Mac 侧：同步 Web 与 Windows 内核，打 NSIS
cd web && npm run build && cd ..
rm -rf desktop/build-win/web desktop/build-win/kernel
mkdir -p desktop/build-win/kernel/models/idphoto
cp -R web/dist desktop/build-win/web
cp -R /path/to/windows/dist/anttoolbox-kernel/. desktop/build-win/kernel/
cp kernel/models/idphoto/modnet.onnx kernel/models/idphoto/face_detection_yunet_2023mar.onnx \
   kernel/models/idphoto/*.provenance.json desktop/build-win/kernel/models/idphoto/
cp kernel/models/catalog.json desktop/build-win/kernel/models/
cd desktop
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
npm run dist:win
# 产物：desktop/release-win/蚂蚁工具箱-Windows-x64-0.0.1-alpha-Setup.exe
```

Windows 壳使用无边框窗口 + Web 自绘窗口按钮，保留 Mac 版的全出血布局：红黄绿三色圆点
同样在左上角，红色关闭、黄色最小化、绿色最大化/还原（不做全屏）；`thickFrame` 保留系统
边缘缩放。`preload` 按平台注入 `shell: 'win'`，Web 侧 `is-antbox-win` 负责渲染三色圆点。
外框圆角不做透明窗口方案，避免拖动残影和显卡兼容问题。安装器为 per-user（默认
`%LOCALAPPDATA%\Programs\蚂蚁工具箱`），不请求管理员权限。

> `desktop/build/{kernel,web}`、`desktop/build-win/`、`desktop/release*/` 都是可重建的本地产物，
> 交付包另存到 Downloads；清理时直接删，不影响源码。

## 边界

- 当前版本是 `0.0.1-alpha` 内部测试版，不是门店正式交付。
- macOS 只打 **arm64**；Windows 只打 **x64**（兼容 ARM64 Windows 的 x64 模拟）。
- 两端都未做代码签名 / Apple 公证；Windows 首次运行可能出现 SmartScreen「未知发布者」提示，
  需手动允许，这是未签名本地构建的预期行为（Win11 测试机上静默安装与启动均通过）。
- 随包只有证件照默认权重 `modnet` + `YuNet`；高清重绘模型由用户在 App 内安装（BYOM）。
- 桌面演示包只拷证件照权重；试卷扫描权重（`docquadnet256.ort` / `uvdoc_best_model.onnx`）
  未随包携带，扫描仍可用经典找边与文本行拉直；要启用模型档就把权重放进 `models\docscan\`。
- 内核固定 `127.0.0.1:26791`；App 会先探测已有内核，没有才拉起内置内核。
