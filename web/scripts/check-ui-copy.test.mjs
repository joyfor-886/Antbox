import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { scanHintCopyViolations, collectScannedFiles, uiCopyExceptions } from './check-ui-copy.mjs';

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'antbox-ui-copy-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

function scan(root) {
  return scanHintCopyViolations(collectScannedFiles(root), root);
}

test('拦截实现解释型文案', () => {
  const root = fixture({
    'src/pages/Demo.tsx': [
      'export const A = () => <p title="文件名先精确、再包含；多张命中进异常">按文件名匹配照片。</p>',
      'export const B = () => <p>先选择文件夹，明细会在这里展开。</p>',
      'export const C = () => <p>（按文件名筛选）</p>',
    ].join('\n'),
  });
  try {
    const errors = scan(root).join('\n');
    assert.match(errors, /Demo\.tsx:1/);
    assert.match(errors, /Demo\.tsx:2/);
    assert.match(errors, /Demo\.tsx:3/);
    assert.match(errors, /filter-copy/);
    assert.match(errors, /process-here/);
    assert.match(errors, /page-parenthetical/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('放行约束、读屏文案与注释', () => {
  const root = fixture({
    'src/pages/Demo.tsx': [
      'export const A = () => <select><option>边距（可选）</option></select>',
      'export const B = () => <span title="拖动旋转（按住 Shift 吸附 15°）" />',
      'export const C = () => <button aria-label="按文件名匹配">匹配</button>',
      '// 按文件名匹配照片',
      '{/* 规则先精确、再包含 */}',
    ].join('\n'),
  });
  try {
    assert.deepEqual(scan(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('例外按文件 + 片段消费，改到别的文件不生效', () => {
  const entry = uiCopyExceptions[0];
  const okRoot = fixture({ [entry.file]: `export const A = () => <p>${entry.text}</p>` });
  const otherRoot = fixture({
    'src/pages/Other.tsx': `export const A = () => <p>${entry.text}</p>`,
  });
  try {
    assert.deepEqual(scan(okRoot), []);
    assert.match(scan(otherRoot).join('\n'), /Other\.tsx:1/);
  } finally {
    rmSync(okRoot, { recursive: true, force: true });
    rmSync(otherRoot, { recursive: true, force: true });
  }
});

test('例外不再命中时报失效', () => {
  const entry = uiCopyExceptions[0];
  const root = fixture({ [entry.file]: 'export const A = () => null' });
  try {
    const errors = scanHintCopyViolations(
      collectScannedFiles(root),
      root,
      { checkStaleExceptions: true },
    ).join('\n');
    assert.match(errors, /例外登记已失效/);
    assert.match(errors, /«/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
