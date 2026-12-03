'use strict';
/**
 * 打印文档解码探针（真 Electron 运行时，白名单外的机制验证）：
 *
 *   A 旧路对照：data: 文档 + 应用源 blob: 图 → decode 必失败（复现过 REVIEW-2026-12-03 P1-2 缺陷）
 *   B 修复路：临时文件 + data: 图 → decode 必须通过（main.js 现行加载方式）
 *   C 反证：临时文件 + 跨源 blob: 图 → 仍失败（证明只换加载方式不够，图必须内联 data URL）
 *
 * 用法（仓库根）：cd desktop && ./node_modules/.bin/electron --no-sandbox scripts/print-doc-probe.js
 * 不打印真实内容、不依赖内核与 dev server；Windows 重打包后可用同一探针复验。
 */
//   C 反证：临时文件 + 跨源 blob: 图 → 仍失败（说明只换加载方式不够，图必须内联 data URL）
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

app.disableHardwareAcceleration();

function decodeCheck(contents) {
  return contents.executeJavaScript(`(async () => {
    const images = Array.from(document.images);
    const failed = [];
    await Promise.all(images.map((img) => img.decode().then(() => undefined,
      () => { failed.push(String(img.currentSrc || img.src || 'unknown').slice(0, 48)); })));
    return { images: images.length, failed };
  })()`);
}

async function main() {
  // 起个本地 http 源来创建 blob URL（与应用同构：blob 属于 http 源，打印窗口是另一个源）
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<!doctype html><title>origin</title>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}/`;

  const results = {};
  const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true } });
  await win.loadURL(origin);
  const blobUrl = await win.webContents.executeJavaScript(`(async () => {
    const c = document.createElement('canvas'); c.width = 8; c.height = 8;
    const x = c.getContext('2d'); x.fillStyle = '#c33'; x.fillRect(0, 0, 8, 8);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    return URL.createObjectURL(blob);
  })()`);
  const dataUrl = await win.webContents.executeJavaScript(`
    (() => { const c = document.createElement('canvas'); c.width = 8; c.height = 8;
      const x = c.getContext('2d'); x.fillStyle = '#3c3'; x.fillRect(0, 0, 8, 8);
      return c.toDataURL('image/png'); })()`);

  // A：旧路 data: 文档 + blob 图
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<img src="${blobUrl}">`));
  results.oldDataDocBlobImg = await decodeCheck(win.webContents);

  // B：修复路 临时 HTML 文件 + data: 图
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antbox-probe-'));
  const file = path.join(dir, 'print.html');
  fs.writeFileSync(file, `<!doctype html><img src="${dataUrl}"><img src="${dataUrl}">`, 'utf8');
  await win.loadFile(file);
  results.fileDocDataImg = await decodeCheck(win.webContents);

  // C：反证 临时文件 + 跨源 blob 图
  fs.writeFileSync(file, `<!doctype html><img src="${blobUrl}">`, 'utf8');
  await win.loadFile(file);
  results.fileDocBlobImg = await decodeCheck(win.webContents);

  fs.rmSync(dir, { recursive: true, force: true });
  win.destroy();
  server.close();

  const ok = results.oldDataDocBlobImg.failed.length === 1
    && results.fileDocDataImg.images === 2 && results.fileDocDataImg.failed.length === 0
    && results.fileDocBlobImg.failed.length === 1;
  console.log('RESULTS ' + JSON.stringify({ ok, ...results }));
  console.log(ok ? 'ELECTRON PROBE PASS' : 'ELECTRON PROBE FAIL');
  app.exit(ok ? 0 : 1);
}

app.whenReady().then(main).catch((err) => {
  console.error('PROBE ERROR', err && err.stack || err);
  app.exit(2);
});
