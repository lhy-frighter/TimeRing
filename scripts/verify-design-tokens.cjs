#!/usr/bin/env node
/**
 * 设计令牌完整性静态检查（防回潮）。
 *
 * 为什么需要它：内联样式里写 `border: '1px solid var(--color-border)'` 而 `--color-border`
 * 从来没被定义时，浏览器不报错，只是把整条声明丢掉——卡片静默没有边框、文字颜色退回继承。
 * 这类错误在截图里像是「设计变朴素了」，很难靠肉眼定位。本脚本把这类静默失败变成硬失败。
 *
 * 判据（只读，不改任何源码）：
 *   1) 收集 apps/web/src 下所有 css 里 `--name:` 定义，作为定义集；
 *   2) 收集 tsx/ts/css 里所有 `var(--name)`、`var(--name, fallback)` 用法；
 *   3) 未定义且**没有 fallback** 的用法 → 失败（静默丢样式）；
 *   4) 未定义但**带 fallback** 的用法 → 只报告，不失败（有兜底，不影响可读性）；
 *   5) 定义了但没人用 → 只报告（便于清理，不失败）。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'apps', 'web', 'src');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(css|tsx|ts)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const files = walk(SRC);
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');

/**
 * 把注释整段抹掉但保留换行数量——行号才不会漂。
 * 文档注释里常写 `var(--xxx)` 当示例，那不是在用变量。
 */
function stripComments(text) {
  let out = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  // 行注释：只处理 ts/tsx 里成行的 // （css 里没有行注释，避免误伤 url(http://...)）
  out = out.split(/\r?\n/).map((line) => {
    const i = line.indexOf('//');
    if (i === -1) return line;
    if (/https?:/.test(line.slice(Math.max(0, i - 12), i + 3))) return line;
    return line.slice(0, i) + ' '.repeat(line.length - i);
  }).join('\n');
  return out;
}

const defined = new Map(); // name -> first file
const used = [];           // { name, file, line, hasFallback }
const cssFiles = files.filter((f) => f.endsWith('.css'));

for (const file of cssFiles) {
  const lines = stripComments(fs.readFileSync(file, 'utf8')).split(/\r?\n/);
  lines.forEach((line, i) => {
    const m = /^\s*(--[a-zA-Z0-9-]+)\s*:/.exec(line);
    if (m && !defined.has(m[1])) defined.set(m[1], `${rel(file)}:${i + 1}`);
  });
}

for (const file of files) {
  const lines = stripComments(fs.readFileSync(file, 'utf8')).split(/\r?\n/);
  lines.forEach((line, i) => {
    const re = /var\(\s*(--[a-zA-Z0-9-]+)\s*(,)?/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      used.push({ name: m[1], file: rel(file), line: i + 1, hasFallback: Boolean(m[2]) });
    }
  });
}

const missingHard = used.filter((u) => !defined.has(u.name) && !u.hasFallback);
const missingSoft = used.filter((u) => !defined.has(u.name) && u.hasFallback);

// 一个变量只要在任意 css 里定义过就算存在；同名重复定义（深浅色两套）不算问题。
const usedNames = new Set(used.map((u) => u.name));
const unused = [...defined.keys()].filter((n) => !usedNames.has(n));

let failed = 0;
function ok(label, pass, detail) {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ::  ${detail}` : ''}`);
  if (!pass) failed += 1;
}

const byName = (list) => {
  const map = new Map();
  for (const u of list) {
    if (!map.has(u.name)) map.set(u.name, []);
    map.get(u.name).push(`${u.file}:${u.line}`);
  }
  return map;
};

const hardMap = byName(missingHard);
const softMap = byName(missingSoft);

ok('T1 扫描到设计令牌定义（tokens.css 存在且非空）', defined.size > 0, `definitions=${defined.size}, css_files=${cssFiles.length}`);
ok(
  'T2 没有「未定义且无 fallback」的变量用法',
  missingHard.length === 0,
  missingHard.length === 0
    ? `usages=${used.length}`
    : [...hardMap.entries()].map(([n, where]) => `${n} @ ${where.join(',')}`).join(' | ')
);
ok(
  'T3 tokens.css 里存在兼容别名层（--color-text / --color-border 等）',
  ['--color-text', '--color-text-secondary', '--color-border', '--color-rule', '--color-surface', '--danger', '--warning', '--font-size-title', '--text-muted']
    .every((n) => defined.has(n)),
  ['--color-text', '--color-text-secondary', '--color-border', '--color-rule', '--color-surface', '--danger', '--warning', '--font-size-title', '--text-muted']
    .filter((n) => !defined.has(n))
    .join(',') || 'all present'
);
ok(
  'T4 别名指向真实令牌（不指向别的别名）',
  (() => {
    const aliases = {
      '--color-text': '--color-ink',
      '--color-text-secondary': '--color-ink-soft',
      '--text-muted': '--color-text-muted',
      '--color-border': '--color-divider',
      '--color-rule': '--color-divider',
      '--color-line': '--color-divider',
      '--border-subtle': '--color-divider',
      '--color-bg': '--color-paper',
      '--color-surface': '--surface-card',
      '--color-surface-alt': '--surface-sunken',
      '--danger': '--color-danger',
      '--warning': '--color-warning',
      '--font-size-title': '--font-size-page-title',
    };
    const css = fs.readFileSync(path.join(SRC, 'styles', 'tokens.css'), 'utf8');
    const wrong = Object.entries(aliases).filter(([alias, target]) => {
      const re = new RegExp(`${alias}\\s*:\\s*var\\(\\s*${target}\\s*\\)`);
      return !re.test(css);
    });
    return wrong.length === 0 ? '' : wrong.map(([a, t]) => `${a} !-> ${t}`).join(', ');
  })() === ''
);

if (missingSoft.length > 0) {
  console.log(`NOTE  有 ${missingSoft.length} 处未定义变量但带 fallback（可用，建议收敛）：`);
  for (const [name, where] of softMap) console.log(`        ${name} @ ${where.slice(0, 6).join(',')}${where.length > 6 ? ` …+${where.length - 6}` : ''}`);
}
if (unused.length > 0) {
  console.log(`NOTE  ${unused.length} 个变量已定义但当前没人用（清理线索，不算失败）：${unused.slice(0, 12).join(', ')}${unused.length > 12 ? ' …' : ''}`);
}

if (failed > 0) {
  console.error(`\nVERIFY_DESIGN_TOKENS_FAIL (${failed} failed)`);
  process.exit(1);
}
console.log('\nVERIFY_DESIGN_TOKENS_PASS');
