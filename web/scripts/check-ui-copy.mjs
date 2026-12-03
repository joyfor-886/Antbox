#!/usr/bin/env node
/**
 * 界面文案门禁：拦截实现解释型常驻文案。
 * 规则 owner：docs/UIUX.md 第 2 节「文案底线」。
 *
 * 只拦留在界面上、解释系统怎么实现/怎么筛选/会自动做什么的文案；
 * 空态、错误态、权限提示、危险确认、字段约束、首次操作引导不在此列——
 * 它们回答的是「用户不照做会犯错」，不是「系统内部怎么跑」。
 *
 * 例外按「文件 + 文案片段」登记，不按行号；不再命中的登记会被判失效。
 * 用法：node scripts/check-ui-copy.mjs [--root <web目录>]
 * 自测：node --test scripts/check-ui-copy.test.mjs
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function cliRoot(argv = process.argv.slice(2)) {
  const i = argv.indexOf('--root');
  return i >= 0 && argv[i + 1] ? resolve(argv[i + 1]) : scriptRoot;
}

function* walk(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else yield p;
  }
}

export function collectScannedFiles(rootDir) {
  const out = [];
  for (const file of walk(join(rootDir, 'src'))) {
    if (/\.tsx$/.test(file)) out.push(file);
  }
  return out;
}

/** 技术标识扫描面：.tsx + .ts（不含测试），规则见 scanTechCopyViolations。 */
export function collectTechScannedFiles(rootDir) {
  const out = [];
  for (const file of walk(join(rootDir, 'src'))) {
    if (/\.(tsx|ts)$/.test(file) && !/\.test\.(tsx|ts)$/.test(file)) out.push(file);
  }
  return out;
}

function relPath(rootDir, file) {
  return relative(rootDir, file).split('\\').join('/');
}

/** 例外：文件 + 文案片段 + 理由。文案片段变了就重新审。 */
export const uiCopyExceptions = [
  {
    file: 'src/pages/PrintPage.tsx',
    text: '网页版会打开系统打印对话框。',
    reason: '网页版没有「直接送印」时说明打印入口的实际行为，属于可用性约束，不是实现解释',
  },
  {
    file: 'src/pages/BatchPage.tsx',
    text: '按文件名匹配照片。',
    reason: '匹配方式决定用户怎么命名照片，删掉会让用户按内容而非文件名准备素材',
  },
];

const hintCopyRules = [
  // 排除「按住/按下」：那是必须知道的操作约束，不是口径说明
  { id: 'page-parenthetical', re: /（\s*(?:按(?!住|下)|仅|用于|支持|自动)[^）]{1,24}）/ },
  // 排除引号：避免把相邻的 JSX 字符串拼成假命中
  { id: 'filter-copy', re: /按[^，。；、）"'`]{1,12}(?:筛选|排序|匹配)/ },
  { id: 'process-here', re: /(?:会|将)(?:在)?这里/ },
  { id: 'auto-open', re: /会(?:自动)?打开[^，。；]{0,12}(?:对话框|窗口|页面)/ },
  { id: 'impl-reuse', re: /复用\s*[A-Za-z]/ },
  { id: 'on-demand', re: /按需生成/ },
];

const commentStarts = ['//', '*', '/*', '{/*'];

/** 扫描实现解释型常驻文案；返回错误字符串数组（可测试）。 */
export function scanHintCopyViolations(files, rootDir, { checkStaleExceptions = false } = {}) {
  const out = [];
  const hits = [];
  const consumed = new Set();

  for (const file of files) {
    const rel = relPath(rootDir, file);
    if (!/\.tsx$/.test(rel)) continue;
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      const trimmed = line.trim();
      if (!trimmed || commentStarts.some((prefix) => trimmed.startsWith(prefix))) return;
      // aria-label 是读屏文案，不承担视觉提示职责
      if (/aria-label=/.test(line)) return;
      const visible = line.replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
      for (const rule of hintCopyRules) {
        const match = visible.match(rule.re);
        if (!match) continue;
        const text = match[0];
        const exception = uiCopyExceptions.find(
          (entry) => entry.file === rel && (text.includes(entry.text) || entry.text.includes(text)),
        );
        if (exception) {
          consumed.add(exception);
          return;
        }
        hits.push(`${rel}:${i + 1}: [${rule.id}] ${trimmed.slice(0, 140)}`);
        return;
      }
    });
  }

  for (const exception of checkStaleExceptions ? uiCopyExceptions : []) {
    if (!consumed.has(exception)) {
      out.push(`界面文案例外登记已失效（该行不再命中，确认后请删除登记）：${exception.file} «${exception.text}»`);
    }
  }
  if (hits.length) {
    out.push(
      `界面禁止实现解释型常驻文案（空态/错误/权限/危险确认/字段约束/首次操作引导除外）：\n  ${hits.join('\n  ')}`,
    );
  }
  return out;
}

/**
 * 技术标识门禁（UIUX §2）：端口/回环地址、模型文件名、内核内部目录、裁定编号
 * 不许作为可见文案上屏。「可见」的判据：命中点前后 40 字符内出现中文——
 * 纯标识符（权重名匹配、accept 属性、传输层常量）不在此列。
 */
export const techCopyRules = [
  { id: 'section-mark', re: /§[A-Z]\d+/g, requireCjk: false },
  { id: 'model-file', re: /\b[\w-]+\.(?:onnx|ort|pkl)\b/g, requireCjk: true },
  { id: 'internal-dir', re: /\bmodels\/(?:idphoto|imagefix|user)\b/g, requireCjk: true },
  { id: 'loopback-addr', re: /(?:127\.0\.0\.1|localhost)(?::\d{2,5})?/g, requireCjk: true },
];

const CJK_RE = /[\u4e00-\u9fff]/;

/** 扫描技术标识上屏；返回错误字符串数组（可测试）。 */
export function scanTechCopyViolations(files, rootDir) {
  const hits = [];
  for (const file of files) {
    const rel = relPath(rootDir, file);
    if (!/\.(tsx|ts)$/.test(rel)) continue;
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      const trimmed = line.trim();
      if (!trimmed || commentStarts.some((prefix) => trimmed.startsWith(prefix))) return;
      if (/aria-label=|accept=/.test(line)) return;
      for (const rule of techCopyRules) {
        rule.re.lastIndex = 0;
        for (const match of line.matchAll(rule.re)) {
          const around = line.slice(Math.max(0, (match.index ?? 0) - 40), (match.index ?? 0) + match[0].length + 40);
          if (rule.requireCjk && !CJK_RE.test(around)) continue;
          const hitText = match[0];
          const exception = uiCopyExceptions.find(
            (entry) => entry.file === rel && (hitText.includes(entry.text) || entry.text.includes(hitText)),
          );
          if (exception) continue;
          hits.push(`${rel}:${i + 1}: [${rule.id}] ${trimmed.slice(0, 140)}`);
          break;
        }
      }
    });
  }
  if (hits.length) {
    return [`界面禁止技术标识上屏（端口/回环地址/模型文件名/内部目录/裁定编号）：\n  ${hits.join('\n  ')}`];
  }
  return [];
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = cliRoot();
  const tsxFiles = collectScannedFiles(root);
  const techFiles = collectTechScannedFiles(root);
  const errors = [
    ...scanHintCopyViolations(tsxFiles, root, { checkStaleExceptions: true }),
    ...scanTechCopyViolations(techFiles, root),
  ];
  if (errors.length) {
    console.error('UI copy check: FAILED');
    for (const e of errors) console.error(`- ${e}`);
    process.exit(1);
  }
  console.log('UI copy check: PASS');
  console.log(`- 扫描面：${tsxFiles.length} 个 .tsx + ${techFiles.length} 个 .ts/.tsx（技术标识）`);
}
