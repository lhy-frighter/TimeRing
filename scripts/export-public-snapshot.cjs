#!/usr/bin/env node
/**
 * 导出一份「拟公开源码快照」到仓库外的独立目录。
 *
 * 为什么需要它：`verify-public-snapshot.cjs` 只回答「哪些文件该公开」，从未回答
 * 「这 800 多个文件离开原仓库、少了另外 98 个之后还能不能独立跑起来」。这两件事
 * 不能互相替代——某个构建脚本完全可能依赖一个准备排除的内部文档或私人夹具。
 *
 * 复用 `verify-public-snapshot.cjs` 的完整审查结果，只复制检查通过的文件。
 *
 * 快照里没有：.git、未跟踪素材（assets/ shots/ 等）、本机配置、真实用户数据目录。
 * 快照里一定有：PUBLIC-SNAPSHOT.json（逐文件 sha256）与 PUBLIC-FILES.md（清单）。
 *
 * 用法：
 *   node scripts/export-public-snapshot.cjs                 # 导出到 %TEMP%\timerring-public-<时间戳>
 *   node scripts/export-public-snapshot.cjs --out <盘符>:\tmp\snapshot
 *   node scripts/export-public-snapshot.cjs --force         # 目标目录非空时先清空
 *   node scripts/export-public-snapshot.cjs --json
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ROOT, inspectSnapshot, blockingIssues } = require('./verify-public-snapshot.cjs');

const argv = process.argv.slice(2);
const JSON_OUT = argv.includes('--json');
const FORCE = argv.includes('--force');
const outArg = (() => {
  const i = argv.indexOf('--out');
  return i >= 0 ? argv[i + 1] : null;
})();

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
const OUT = path.resolve(outArg || path.join(os.tmpdir(), `timerring-public-${stamp}`));

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function fail(msg) {
  console.error('EXPORT_FAIL ' + msg);
  process.exit(1);
}

function main() {
  // 安全闸①：绝不能往仓库内部写快照（否则会被当成未跟踪素材，还可能被自己导进去）。
  const rel = path.relative(ROOT, OUT);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    fail(`目标目录在仓库内部：${OUT}（快照必须导出到仓库外）`);
  }
  // 审查失败时连 --force 的输出目录也不触碰。
  const check = inspectSnapshot();
  const issues = blockingIssues(check);
  if (issues.length) fail('公开审查未通过：\n' + issues.join('\n'));

  // 安全闸②：目标必须是空目录或不存在，否则需要显式 --force。
  if (fs.existsSync(OUT)) {
    const entries = fs.readdirSync(OUT);
    if (entries.length) {
      if (!FORCE) fail(`目标目录非空：${OUT}（确认要覆盖请加 --force）`);
      for (const e of entries) fs.rmSync(path.join(OUT, e), { recursive: true, force: true });
    }
  }
  fs.mkdirSync(OUT, { recursive: true });

  const files = [];
  for (const f of check.publicSet) {
    const src = path.join(ROOT, f);
    const dst = path.join(OUT, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    const st = fs.statSync(dst);
    const h = sha256(dst);
    const srcHash = sha256(src);
    if (h !== srcHash) fail(`复制后校验不过：${f}`);
    files.push({ path: f, bytes: st.size, sha256: h });
  }

  // 逐目录计数，供 PUBLIC-FILES.md 的概览表用。
  const byTop = new Map();
  for (const f of files) {
    const seg = f.path.includes('/') ? f.path.split('/')[0] : '(根目录)';
    const cur = byTop.get(seg) || { files: 0, bytes: 0 };
    cur.files += 1; cur.bytes += f.bytes;
    byTop.set(seg, cur);
  }
  const totalBytes = files.reduce((n, f) => n + f.bytes, 0);

  const manifest = {
    schema: 'gp-public-snapshot-v2',
    generated_at: new Date().toISOString(),
    counts: { public: files.length, bytes: totalBytes },
    files,
  };
  fs.writeFileSync(path.join(OUT, 'PUBLIC-SNAPSHOT.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const kb = (n) => (n / 1024).toFixed(1) + ' KB';
  const mb = (n) => (n / 1024 / 1024).toFixed(2) + ' MB';
  const lines = [];
  lines.push('# 公开快照文件清单');
  lines.push('');
  lines.push('本目录由 `node scripts/export-public-snapshot.cjs` 从私有开发仓库导出的**拟公开子集**，');
  lines.push('不含 `.git`、不含开发历史、不含未跟踪素材与本机配置。逐文件 SHA-256 见 `PUBLIC-SNAPSHOT.json`。');
  lines.push('');
  lines.push(`- 导出时间：${manifest.generated_at}`);
  lines.push(`- 公开文件：${files.length} 个（${mb(totalBytes)}）`);
  lines.push('');
  lines.push('## 一级目录概览');
  lines.push('');
  lines.push('| 目录 | 文件数 | 体积 |');
  lines.push('| --- | ---: | ---: |');
  for (const [k, v] of [...byTop.entries()].sort((a, b) => b[1].files - a[1].files)) {
    lines.push(`| \`${k}\` | ${v.files} | ${v.bytes >= 1024 * 1024 ? mb(v.bytes) : kb(v.bytes)} |`);
  }
  lines.push('');
  lines.push('## 完整清单');
  lines.push('');
  for (const f of files) lines.push(`- \`${f.path}\` (${f.bytes >= 1024 ? kb(f.bytes) : f.bytes + ' B'})`);
  lines.push('');
  fs.writeFileSync(path.join(OUT, 'PUBLIC-FILES.md'), lines.join('\n'), 'utf8');

  const report = {
    ok: true,
    out: OUT,
    counts: manifest.counts,
    manifest: path.join(OUT, 'PUBLIC-SNAPSHOT.json'),
    fileList: path.join(OUT, 'PUBLIC-FILES.md'),
  };
  if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`已导出 public=${files.length} excluded=${check.excludedCount} bytes=${totalBytes}`);
    console.log(`目录 ${OUT}`);
    console.log(`PUBLIC_SNAPSHOT_EXPORT_OK files=${files.length} excluded=${check.excludedCount}`);
  }
}

main();
