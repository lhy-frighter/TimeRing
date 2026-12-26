/**
 * vendor bundle 防漂移校验（M3·D1 加固）：
 * 1) 用同一构建器把 bundle 重建到临时文件；
 * 2) 与入库的 electron/vendor/kernel-main.cjs 逐字节比对，必须零 diff；
 * 3) 扫描产物，确认没有混入浏览器适配器、内存后端、测试代码或本机绝对路径。
 * 退出码 0 = 通过。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const node = process.execPath;
const committed = path.join(root, 'electron/vendor/kernel-main.cjs');
const tmp = path.join(os.tmpdir(), 'kernel-main.rebuild.cjs');

if (!fs.existsSync(committed)) {
  console.error('FAIL: 入库产物不存在 electron/vendor/kernel-main.cjs');
  process.exit(1);
}

execFileSync(node, [path.join(root, 'scripts/build-kernel-main.cjs'), '--out', tmp], {
  cwd: root,
  stdio: 'inherit',
});

const a = fs.readFileSync(committed);
const b = fs.readFileSync(tmp);
const ha = crypto.createHash('sha256').update(a).digest('hex');
const hb = crypto.createHash('sha256').update(b).digest('hex');
fs.unlinkSync(tmp);

let fail = false;
if (ha !== hb) {
  fail = true;
  console.error('FAIL: 重建产物与入库产物不一致（需要重新 npm run build:kernel-main 并提交）');
  console.error('  committed', ha);
  console.error('  rebuilt  ', hb);
} else {
  console.log('PASS: 重建零 diff', ha.slice(0, 16));
}

const text = a.toString('utf8');
const forbidden = [
  'browser-storage',
  'BrowserStorageAdapter',
  'memory-storage',
  'MemoryStorage',
  '.test.',
  'vitest',
  'D:\\\\vibe', // 本机绝对路径泄漏
  'C:\\\\Users',
  // D1：来源注释不得带**安装布局**依赖（pnpm 虚拟目录 / 反斜杠路径 / 盘符绝对路径）。
  // 否则同一份源码在 `npm ci` 与 pnpm 安装下重建出不同字节，干净克隆直接构建失败。
  'node_modules/.pnpm',
  'node_modules\\\\.pnpm',
];
for (const needle of forbidden) {
  if (text.includes(needle)) {
    fail = true;
    console.error('FAIL: 产物混入不应包含的内容 ->', needle);
  }
}

// D1：逐行审来源注释，确认只剩 `// node_modules/<pkg>/...` 这种与安装方式无关的形状。
const layoutDependent = [];
for (const line of text.split('\n')) {
  if (!line.startsWith('// ') || line.indexOf('node_modules') < 0) continue;
  const p = line.slice(3).trim();
  const okShape = /^node_modules\/[A-Za-z0-9@][^\\]*$/.test(p) && p.indexOf('/.pnpm/') < 0;
  if (!okShape) layoutDependent.push(p);
}
if (layoutDependent.length) {
  fail = true;
  console.error('FAIL: 产物来源注释仍与安装布局相关（应为 // node_modules/<pkg>/...）：');
  for (const p of layoutDependent.slice(0, 10)) console.error('  ' + p);
}
if (!fail) console.log('PASS: 产物未混入浏览器/内存后端、测试代码或本机路径');
if (!fail) console.log('PASS: 来源注释与安装布局无关（' + (text.match(/^\/\/ node_modules\//gm) || []).length + ' 处）');

process.exit(fail ? 1 : 0);
