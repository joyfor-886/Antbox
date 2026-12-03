'use strict';

const { app, BrowserWindow, Menu, dialog, shell, ipcMain } = require('electron');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const APP_NAME = '蚂蚁工具箱';
const EXPECTED_KERNEL_VERSION = '0.1.0-m1';
const KERNEL_ORIGIN = 'http://127.0.0.1:26791';
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const SMOKE = process.env.ANTBOX_SMOKE === '1' || process.argv.includes('--smoke');
const PACKAGED = fs.existsSync(path.join(process.resourcesPath, 'web')) && fs.existsSync(path.join(process.resourcesPath, 'kernel'));
const RESOURCES = PACKAGED ? process.resourcesPath : path.join(__dirname, 'build');

let kernelProc = null;
let kernelSpawned = false;
let kernelRestartCount = 0;
let kernelRestartTimer = null;
let appQuitting = false;
let staticServer = null;
let mainWindow = null;

app.setName(APP_NAME);

ipcMain.on('window-control', (event, action) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  if (!win || win.isDestroyed()) return;
  if (action === 'minimize') win.minimize();
  else if (action === 'toggle-maximize') {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  } else if (action === 'close') win.close();
});

ipcMain.handle('window-state', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  return { maximized: !!win && !win.isDestroyed() && win.isMaximized() };
});

/** 系统默认打印机的名字：Windows 取 Win32_Printer 的默认项，macOS/Linux 取 lpstat。 */
function detectDefaultPrinter() {
  return new Promise((resolve) => {
    if (IS_WIN) {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', "(Get-CimInstance Win32_Printer -Filter 'Default=True').Name"],
        { timeout: 4000, windowsHide: true },
        (error, stdout) => resolve(!error && stdout ? stdout.trim() : ''),
      );
      return;
    }
    execFile('lpstat', ['-d'], { timeout: 2000 }, (error, stdout) => {
      if (error || !stdout) return resolve('');
      const match = stdout.match(/destination:\s*(.+)$/m);
      resolve(match ? match[1].trim() : '');
    });
  });
}

/**
 * 真实打印机列表：交给 Chromium 的 `getPrintersAsync()`，不再写死型号。
 * 默认项优先按系统默认打印机匹配，匹配不到时由界面落到「系统默认」。
 */
ipcMain.handle('list-printers', async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return { printers: [], defaultName: '' };
  try {
    const [raw, systemDefault] = await Promise.all([
      mainWindow.webContents.getPrintersAsync(),
      detectDefaultPrinter(),
    ]);
    const printers = (raw || []).map((printer) => ({
      name: printer.name,
      displayName: printer.displayName || printer.name,
      description: printer.description || '',
      // 驱动给的纸张/方向原样带出去（Windows=CUPS 风格键名因驱动而异，macOS=CUPS）。
      // 解析放在渲染层（web/src/lib/print-paper.ts），这里只做"有几项就报几项"，
      // 读不到就是空串 —— 界面据此如实显示"这台打印机没报纸张"，不猜。
      media: String((printer.options && (printer.options.media || printer.options.PageSize
        || printer.options['media-size'] || printer.options['printer-paper'])) || ''),
      orientation: String((printer.options && (printer.options['orientation-requested']
        || printer.options.dmOrientation)) || ''),
    }));
    const hit = printers.find((printer) => printer.name === systemDefault || printer.displayName === systemDefault);
    return { printers, defaultName: hit ? hit.name : '' };
  } catch (error) {
    console.warn('[print] list printers failed:', error.message);
    return { printers: [], defaultName: '' };
  }
});

/**
 * 送印纸张：Electron 有名字的预设用名字（驱动兼容最好），没有的用 {width,height}
 * 微米对象（4×6、SRA3 与自定义；Chromium 文档单位就是 micron）。
 *
 * ⚠️ `paperWmm/paperHmm` 必须是**竖版物理尺寸**，横向只由 `landscape` 布尔控制。
 * 渲染层若传已经互换过的尺寸再带 landscape=true，Chromium 会二次旋转，
 * 打出来是横纸套竖版（PRINT-CENTER 方案 §3.1.2）。
 * 纸张真源在 `web/src/lib/paper-catalog.ts`，这里只保留 Electron 认得的名字。
 */
var PAGE_SIZE_NAMES = {
  a3: 'A3', a4: 'A4', a5: 'A5', a6: 'A6', letter: 'Letter', legal: 'Legal',
  // Electron 没有 4×6 / SRA3 的命名预设，按微米对象给（Chromium Size 的单位是 micron）。
  '4x6': { width: 101600, height: 152400 },
  sra3: { width: 320000, height: 450000 },
};
function electronPageSize(options) {
  const key = typeof options.paper === 'string' ? options.paper : '';
  if (PAGE_SIZE_NAMES[key]) return PAGE_SIZE_NAMES[key];
  const w = Number(options.paperWmm), h = Number(options.paperHmm);
  if (Number.isFinite(w) && Number.isFinite(h) && w >= 10 && h >= 10 && w <= 2000 && h <= 2000) {
    return { width: Math.round(w * 1000), height: Math.round(h * 1000) };
  }
  return 'A4';
}

/** 等打印文档里的每一张成品图真正解码完成，再提交打印；有图挂掉就拒绝打印。 */
function waitForPrintRender(contents) {
  return contents.executeJavaScript(`(async () => {
    const images = Array.from(document.images);
    const failed = [];
    // 解码并发压到 2：20 页 300dpi 同时 decode 会在弱机上申请多份整页缓冲。
    let cursor = 0;
    const worker = async () => {
      while (cursor < images.length) {
        const index = cursor;
        const img = images[cursor];
        cursor += 1;
        try {
          await img.decode();
        } catch {
          failed.push(index + 1);
        }
      }
    };
    await Promise.all([worker(), worker()]);
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { images: images.length, failed };
  })()`);
}

/**
 * 桌面打印：渲染层给的是与 PDF 导出同版面的完整 HTML（每页一张校正成品图）。
 * 这里只负责把 Chromium 的打印参数如实传下去，并把失败原因回给界面。
 *
 * 文档落临时文件再 loadFile，而不是 loadURL('data:text/html,…')：
 * data: 文档是 opaque origin，读不到应用源的 blob: 图（自由排版合成图曾是这种），
 * 图片全挂时 waitForPrintRender 会报「图片没有加载成功」并把打印停掉；
 * 文件源 + data:/http: 图片没有这个跨源问题，也不受 data: URL 长度上限约束。
 */
ipcMain.handle('print-document', async (event, payload) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    return { ok: false, error: '打印请求来源无效' };
  }
  const html = payload && typeof payload.html === 'string' ? payload.html : '';
  if (!html) return { ok: false, error: '打印文档为空' };
  const options = payload && typeof payload.options === 'object' && payload.options ? payload.options : {};
  const silent = !!options.silent;

  let printWindow = null;
  let tmpDir = '';
  try {
    printWindow = new BrowserWindow({
      width: 820,
      height: 1080,
      show: !silent,
      center: true,
      title: '打印预览',
      backgroundColor: '#ffffff',
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antbox-print-'));
    const tmpFile = path.join(tmpDir, 'print.html');
    fs.writeFileSync(tmpFile, html, 'utf8');
    await printWindow.loadFile(tmpFile);
    const rendered = await waitForPrintRender(printWindow.webContents);
    if (!rendered || rendered.images === 0) return { ok: false, error: '打印文档里没有可打印的页面' };
    if (rendered.failed.length > 0) {
      const pages = [...rendered.failed].sort((a, b) => a - b).join('、');
      return { ok: false, error: `第 ${pages} 页图片没有加载成功，已停止打印` };
    }

    const copies = Number.isFinite(options.copies) ? Math.max(1, Math.min(99, Math.floor(options.copies))) : 1;
    const printOptions = {
      silent,
      printBackground: true,
      color: options.color !== false,
      margins: { marginType: 'none' },
      landscape: !!options.landscape,
      pageSize: electronPageSize(options),
      copies,
      collate: copies > 1,
      duplexMode: ['simplex', 'shortEdge', 'longEdge'].includes(options.duplexMode) ? options.duplexMode : 'simplex',
      ...(typeof options.deviceName === 'string' && options.deviceName ? { deviceName: options.deviceName } : {}),
    };

    const outcome = await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      // 用户手动关掉打印预览窗口时，Chromium 的回调可能不回来，别让 IPC 永久挂起。
      printWindow.once('closed', () => finish({ success: false, reason: '打印窗口已关闭' }));
      printWindow.webContents.print(printOptions, (success, failureReason) => {
        finish({ success: !!success, reason: String(failureReason || '') });
      });
    });

    if (!outcome.success) {
      if (/cancel|取消|abort/i.test(outcome.reason)) return { ok: false, canceled: true, error: '已取消打印' };
      return { ok: false, error: outcome.reason || '打印任务提交失败（请检查打印机是否在线）' };
    }
    return { ok: true, pages: rendered.images };
  } catch (error) {
    return { ok: false, error: `打印失败：${error && error.message ? error.message : error}` };
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (printWindow && !printWindow.isDestroyed()) printWindow.destroy();
  }
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probeKernel() {
  return new Promise((resolve) => {
    const req = http.get(`${KERNEL_ORIGIN}/api/status`, (res) => {
      res.resume();
      const ver = res.headers['x-anttoolbox-kernel'];
      resolve(res.statusCode === 200 && Boolean(ver) && (!PACKAGED || ver === EXPECTED_KERNEL_VERSION));
    });
    req.on('error', () => resolve(false));
    req.setTimeout(900, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function mimeOf(ext) {
  return {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.map': 'application/json; charset=utf-8',
  }[ext] || 'application/octet-stream';
}

/**
 * 本地静态服端口：固定优先 26792，已被占用时只在 26793–26799 里有限递增。
 *
 * 为什么必须固定：Electron 每次重启若换随机端口，页面 origin 就变一次，
 * IndexedDB / localStorage（收件箱目录句柄、最近批次元数据）跨启动全部失效，
 * 旧 origin 的客片缓存也再也清不到（PRINT-CENTER 方案 §5.1）。
 * 只递增 7 个端口是刻意的：冲突要能被看见，而不是悄悄换到一个没人知道的端口。
 */
const STATIC_PORT_FIRST = 26792;
const STATIC_PORT_LAST = 26799;

function createStaticServer(root) {
  return http.createServer((req, res) => {
    // 请求 URL 可能带照片文件名/学生姓名，不落原始串：只打方法 + 去查询串与文件名的目录前缀。
    let logPath = '';
    try {
      logPath = new URL(req.url, 'http://127.0.0.1').pathname.replace(/[^/]*$/, '');
    } catch (error) {
      logPath = '';
    }
    console.log('[web]', req.method, logPath);
    try {
      const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
      const relative = path.normalize(pathname).replace(/^([/\\]|\.\.([/\\]|$))+/, '');
      const file = path.join(root, relative);
      if (!file.startsWith(root)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      const send = (target) => {
        const ext = path.extname(target).toLowerCase();
        res.writeHead(200, {
          'Content-Type': mimeOf(ext),
          'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
        });
        const stream = fs.createReadStream(target);
        stream.on('error', (error) => {
          console.error('[web] read error', target, error);
          if (!res.headersSent) res.writeHead(500);
          res.end('read error');
        });
        stream.pipe(res);
      };
      fs.stat(file, (err, stat) => {
        if (!err && stat.isFile()) {
          send(file);
          return;
        }
        if (path.extname(pathname)) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        send(path.join(root, 'index.html'));
      });
    } catch (error) {
      res.writeHead(500);
      res.end(String(error));
    }
  });
}

function listenServer(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

async function startStaticServer(root) {
  for (let port = STATIC_PORT_FIRST; port <= STATIC_PORT_LAST; port += 1) {
    const server = createStaticServer(root);
    try {
      await listenServer(server, port);
      server.on('error', (error) => console.error('[web] server error', error));
      console.log('[web] root', root);
      console.log(`[web] http://127.0.0.1:${port}`);
      return { server, port };
    } catch (error) {
      try {
        server.close();
      } catch {
        // 没进入 listening 的 server 关不关都不影响下一次 bind；这里只防抛。
      }
      if (error && error.code === 'EADDRINUSE') {
        console.warn(`[web] 端口 ${port} 被占用，尝试 ${port + 1}`);
        continue;
      }
      throw error;
    }
  }
  throw new Error(
    `本地页面起不来：${STATIC_PORT_FIRST}–${STATIC_PORT_LAST} 都被占用。`
    + '请先关掉占用这些端口的程序再启动；端口固定才能保住批次记录与本地缓存。',
  );
}

/**
 * 启动时清扫上一次异常退出遗留的打印临时目录（正常路径在 print-document 的 finally 里自清）。
 * 只认本应用自己的 `antbox-print-*` 前缀；不碰其它临时文件。
 */
function sweepStalePrintTemps() {
  const base = os.tmpdir();
  let removed = 0;
  let names = [];
  try {
    names = fs.readdirSync(base);
  } catch (error) {
    console.warn('[print] 读不到临时目录，跳过清扫:', error.message);
    return;
  }
  for (const name of names) {
    if (!name.startsWith('antbox-print-')) continue;
    const target = path.join(base, name);
    try {
      if (!fs.lstatSync(target).isDirectory()) continue;   // 符号链接一律不跟
      fs.rmSync(target, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      console.warn(`[print] 清理遗留目录失败 ${name}:`, error.message);
    }
  }
  if (removed > 0) console.log(`[print] 已清理 ${removed} 个遗留打印临时目录`);
}

function kernelPaths() {
  const dir = path.join(RESOURCES, 'kernel');
  const name = IS_WIN ? 'anttoolbox-kernel.exe' : 'anttoolbox-kernel';
  const candidates = [
    path.join(dir, name),
    path.join(dir, 'anttoolbox-kernel', name),
    path.join(dir, 'anttoolbox-kernel.app', 'Contents', 'MacOS', name),
  ];
  return { dir, bin: candidates.find((candidate) => fs.existsSync(candidate)) || null };
}

async function ensureKernel() {
  if (await probeKernel()) {
    kernelRestartCount = 0;
    return { reused: true };
  }
  const { dir, bin } = kernelPaths();
  if (!bin) throw new Error(`安装包里找不到内核：${path.join(dir, IS_WIN ? 'anttoolbox-kernel.exe' : 'anttoolbox-kernel')}`);
  try {
    fs.chmodSync(bin, 0o755);
  } catch (error) {
    console.warn('[kernel] chmod failed:', error.message);
  }
  let stderr = '';
  let kernelReady = false;
  kernelProc = spawn(bin, PACKAGED ? ['--quiet'] : [], {
    cwd: dir,
    env: { ...process.env, PYTHONUNBUFFERED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  kernelSpawned = true;
  kernelProc.stdout.on('data', (data) => process.stdout.write(`[kernel] ${data}`));
  kernelProc.stderr.on('data', (data) => {
    const text = data.toString();
    stderr += text;
    if (stderr.length > 4096) stderr = stderr.slice(-4096);
    process.stderr.write(`[kernel] ${text}`);
  });
  kernelProc.on('error', (error) => {
    stderr += `\nspawn error: ${error.message}`;
  });
  kernelProc.on('exit', (code, signal) => {
    console.log(`[kernel] exited code=${code} signal=${signal}`);
    kernelProc = null;
    if (kernelReady && !appQuitting && !SMOKE && code !== 0 && kernelRestartCount < 5) {
      const delay = Math.min(1000 * (2 ** kernelRestartCount), 10000);
      kernelRestartCount += 1;
      console.warn(`[kernel] crashed, scheduling restart #${kernelRestartCount} in ${delay}ms`);
      if (kernelRestartTimer) clearTimeout(kernelRestartTimer);
      kernelRestartTimer = setTimeout(() => {
        ensureKernel()
          .then(() => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents
                .executeJavaScript("window.dispatchEvent(new CustomEvent('anttoolbox:kernel-restarted'))")
                .catch(() => {});
            }
          })
          .catch((err) => console.error('[kernel] auto-restart failed:', err));
      }, delay);
    }
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await probeKernel()) {
      kernelReady = true;
      kernelRestartCount = 0;
      return { reused: false };
    }
    if (!kernelProc) break;
    await sleep(300);
  }
  throw new Error(`内核没有起来。${stderr.slice(-1200) || '没有更多错误信息'}`);
}

function createWindow(url) {
  // Windows 也沿用 Mac 的左上角三色圆点：无边框窗口 + Web 自绘按钮，
  // 绿色按钮是最大化/还原（不做全屏），系统边缘缩放由 thickFrame 保留。
  const chrome = IS_MAC
    ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 16 } }
    : { frame: false, thickFrame: true };
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 640,
    title: APP_NAME,
    backgroundColor: '#eaf5f2',
    show: false,
    ...chrome,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('maximize', () => mainWindow?.webContents.send('window-state', { maximized: true }));
  mainWindow.on('unmaximize', () => mainWindow?.webContents.send('window-state', { maximized: false }));
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // 主窗只允许导航回本 App 的静态服务器源；打印预览/打印排版是独立 BrowserWindow，
  // 走各自的 webContents，不受这条限制（blob:/data: 开窗也不受影响）。
  let allowedOrigin = null;
  try {
    allowedOrigin = new URL(url).origin;
  } catch (error) {
    console.error('[window] 启动 URL 不合法，禁止一切跳转');
  }

  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (target === 'about:blank' || target.startsWith('blob:') || target.startsWith('data:')) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 760,
          height: 920,
          title: '打印排版',
          webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
        },
      };
    }
    // 只放行 http(s) 外链：file:// / smb:// / 自定义协议一律拒绝，避免把本地文件
    // 或任意协议交给系统默认程序（渲染层被 XSS 时这是最容易被借用的出口）。
    // 畸形 URL 直接 deny，不把异常抛回渲染层。
    try {
      const parsed = new URL(target);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        shell.openExternal(target);
      }
    } catch (error) {
      // 解析失败即拒绝，无需额外处理。
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, target) => {
    let sameOrigin = false;
    if (allowedOrigin) {
      try {
        sameOrigin = new URL(target, allowedOrigin).origin === allowedOrigin;
      } catch (error) {
        sameOrigin = false;
      }
    }
    if (!sameOrigin) event.preventDefault();
  });

  mainWindow.webContents.on('did-fail-load', (_event, code, description, failedUrl) => {
    console.error('[window] did-fail-load', code, description, failedUrl);
  });

  if (SMOKE) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const smokeDir = IS_WIN ? app.getPath('temp') : '/tmp';
          const image = await mainWindow.webContents.capturePage();
          fs.writeFileSync(path.join(smokeDir, 'antbox-smoke.png'), image.toPNG());
          const details = await mainWindow.webContents.executeJavaScript(
            '({ title: document.title, text: document.body.innerText.slice(0, 500), url: location.href })',
          );
          fs.writeFileSync(path.join(smokeDir, 'antbox-smoke.json'), JSON.stringify(details, null, 2));
          console.log('[smoke]', smokeDir, details);
          if (IS_WIN) {
            await mainWindow.webContents.executeJavaScript("document.querySelector('.win-light.is-max')?.click()");
            await sleep(700);
            const maximized = mainWindow.isMaximized();
            const maxLabel = await mainWindow.webContents.executeJavaScript(
              "document.querySelector('.win-light.is-max')?.getAttribute('aria-label')",
            );
            await mainWindow.webContents.executeJavaScript("document.querySelector('.win-light.is-max')?.click()");
            await sleep(700);
            const restored = !mainWindow.isMaximized();
            console.log('[smoke] window-controls', { maximized, maxLabel, restored });
          }
        } catch (error) {
          console.error('[smoke] capture failed', error);
        } finally {
          app.quit();
        }
      }, 6000);
    });
  }

  mainWindow.loadURL(url);
}

function installMenu() {
  const template = [
    {
      label: APP_NAME,
      submenu: [
        { role: 'about', label: `关于${APP_NAME}` },
        { type: 'separator' },
        { role: 'hide', label: `隐藏${APP_NAME}` },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '显示全部' },
        { type: 'separator' },
        { role: 'quit', label: `退出${APP_NAME}` },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新载入' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { role: 'close', label: '关闭' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.setAboutPanelOptions({
  applicationName: APP_NAME,
  applicationVersion: app.getVersion(),
  version: app.getVersion(),
  credits: '本地证件照与试卷处理工具 · 图片只在本机处理',
});

if (IS_WIN) app.setAppUserModelId('com.antbox.toolbox');

app.whenReady().then(async () => {
  try {
    sweepStalePrintTemps();
    if (IS_MAC) installMenu();
    else Menu.setApplicationMenu(null);
    const { server, port } = await startStaticServer(path.join(RESOURCES, 'web'));
    staticServer = server;
    const kernel = await ensureKernel();
    console.log(`[app] kernel ${kernel.reused ? 'reused' : 'spawned'}, web on ${port}`);
    createWindow(`http://127.0.0.1:${port}/`);
  } catch (error) {
    console.error(error);
    dialog.showErrorBox(`${APP_NAME} 启动失败`, String(error && error.stack ? error.stack : error));
    app.quit();
  }
});

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', () => {
  appQuitting = true;
  if (kernelRestartTimer) {
    clearTimeout(kernelRestartTimer);
    kernelRestartTimer = null;
  }
  if (staticServer) {
    staticServer.close();
    staticServer = null;
  }
  if (kernelSpawned && kernelProc) {
    try {
      kernelProc.kill('SIGTERM');
    } catch (error) {
      console.warn('[kernel] kill failed:', error.message);
    }
    kernelProc = null;
  }
});
