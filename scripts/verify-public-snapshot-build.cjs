#!/usr/bin/env node
/**
 * 在「拟公开快照」里独立验证它能自成一体地跑起来。
 *
 * 为什么单独一支：`verify-clean-clone-build.cjs` 验证的是**完整开发仓库**（含 98 个内部文件）
 * 能否干净克隆后构建；`verify-public-snapshot.cjs` 只验证**该公开哪些文件**。
 * 两者都不回答「把这些内部文件真的拿走之后，剩下的 800 多个文件还能不能 npm ci / build / test / 启动」。
 * 一个构建脚本依赖一份内部文档或私人夹具，就会在公开发布当天炸掉，而上面两支全绿。
 *
 * 用法：
 *   node scripts/export-public-snapshot.cjs --out <dir>
 *   node scripts/verify-public-snapshot-build.cjs --dir <dir>
 *   node scripts/verify-public-snapshot-build.cjs --export --dir <dir>   # 先导出再验证
 *   ... --integrity-only  # 只验 E1–E4，不安装依赖或启动应用
 *   ... --skip-electron   # 只验 npm 侧（无显示环境时）
 */
const { execFileSync, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isExcluded, SNAPSHOT_REPORTS } = require('./verify-public-snapshot.cjs');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d = null) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : d;
};

const DIR = path.resolve(opt('--dir', path.join(os.tmpdir(), 'tr-public-verify')));
const SKIP_ELECTRON = flag('--skip-electron');
const DO_EXPORT = flag('--export');

let passed = 0;
let failed = 0;
const log = [];
function ok(name, extra = '') {
  passed += 1;
  const line = `  ok ${name}${extra ? ' — ' + extra : ''}`;
  console.log(line); log.push(line);
}
function bad(name, detail) {
  failed += 1;
  const line = `  FAIL ${name} — ${detail}`;
  console.error(line); log.push(line);
}
function assert(cond, name, detail = '') {
  if (cond) ok(name, detail); else bad(name, detail);
}
function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32' && cmd === 'npm',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CI: '1', npm_config_audit: 'false', npm_config_fund: 'false' },
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

async function main() {
  if (DO_EXPORT) {
    const r = run(process.execPath, [path.join(ROOT, 'scripts', 'export-public-snapshot.cjs'), '--out', DIR], ROOT);
    assert(r.code === 0, 'E0 快照导出成功', r.out.trim().split('\n').slice(-1)[0]);
    if (r.code !== 0) throw new Error(r.out);
  }

  // —— E1–E4 快照自身完整性（在 npm ci 之前做，避免 node_modules 干扰计数） ——
  const pkgPath = path.join(DIR, 'package.json');
  assert(fs.existsSync(pkgPath), 'E1 快照里存在 package.json', DIR);
  assert(!fs.existsSync(path.join(DIR, '.git')), 'E1 快照里没有 .git（不携带私人历史）');
  assert(!fs.existsSync(path.join(DIR, 'node_modules')), 'E1 快照里没有 node_modules');

  const manifestPath = path.join(DIR, 'PUBLIC-SNAPSHOT.json');
  assert(fs.existsSync(manifestPath), 'E2 存在 PUBLIC-SNAPSHOT.json 清单');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert(manifest.schema === 'gp-public-snapshot-v2' &&
    !('source' in manifest || 'excluded_files' in manifest || 'excluded_rules' in manifest),
    'E2 公开清单不带私仓来源或排除表');
  assert(fs.existsSync(path.join(DIR, 'PUBLIC-FILES.md')), 'E2 存在 PUBLIC-FILES.md 清单');

  const listed = manifest.files.map((f) => f.path);
  assert(listed.length === manifest.counts.public, 'E2 清单文件数与计数字段一致', `${listed.length}`);

  // 磁盘上实际的文件（排除清单自身与清单文件）
  const onDisk = [];
  (function walk(rel) {
    const abs = path.join(DIR, rel);
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const sub = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(sub);
      else if (!SNAPSHOT_REPORTS.has(sub)) onDisk.push(sub);
    }
  })('');
  assert(onDisk.length === listed.length, 'E2 磁盘文件数与清单一致', `${onDisk.length} vs ${listed.length}`);
  const setListed = new Set(listed);
  const notListed = onDisk.filter((f) => !setListed.has(f));
  assert(notListed.length === 0, 'E2 没有清单之外的文件', notListed.slice(0, 3).join(', '));
  // 每个文件 SHA-256 与清单一致（等于「逐字节就是源仓库里那份」）
  const diskFiles = new Set(onDisk);
  const mismatched = [];
  for (const f of manifest.files) {
    if (!diskFiles.has(f.path)) { mismatched.push(f.path + '(缺失)'); continue; }
    const abs = path.join(DIR, f.path);
    if (!fs.lstatSync(abs).isFile() || sha256(abs) !== f.sha256) mismatched.push(f.path + '(哈希不符)');
  }
  assert(mismatched.length === 0, 'E3 全部文件 SHA-256 与清单一致', `${manifest.files.length} 个`);

  // 由运行校验的源仓库提供规则，不相信快照自报的排除列表。
  const leaked = onDisk.filter(isExcluded);
  assert(!leaked.length, 'E4 没有命中源仓库排除规则的文件', `${leaked.length} 项命中`);
  if (failed) throw new Error('快照完整性校验失败');
  if (flag('--integrity-only')) {
    console.log(`PUBLIC_SNAPSHOT_INTEGRITY_PASS (${passed} assertions)`);
    return;
  }

  // 基线源码哈希，用于 E10 判断构建/测试是否改动了源码
  const sourceHashes = new Map(manifest.files.map((f) => [f.path, f.sha256]));

  // —— E5 npm ci ——
  let r = run('npm', ['ci', '--no-audit', '--no-fund'], DIR);
  assert(r.code === 0, 'E5 npm ci 成功', `exit ${r.code}`);

  // —— E6 构建（含 kernel-main 与持久化写点清单） ——
  r = run('npm', ['run', 'build'], DIR);
  const manifestOk = /MANIFEST_OK files=(\d+)/.exec(r.out);
  assert(r.code === 0, 'E6 npm run build 成功', `exit ${r.code}`);
  assert(!!manifestOk, 'E6 构建输出持久化写点清单 MANIFEST_OK', manifestOk ? manifestOk[0] : r.out.slice(-300));
  for (const artifact of ['electron/vendor/kernel-main.cjs', 'electron/vendor/kernel-main.manifest.json']) {
    assert(fs.existsSync(path.join(DIR, artifact)), `E6 产出 ${artifact}`);
  }

  // —— E7 测试 ——
  r = run('npm', ['test'], DIR);
  assert(r.code === 0, 'E7 npm test 全绿', `exit ${r.code}`);
  const sum = /Tests\s+(\d+) passed/.exec(r.out);
  assert(!!sum, 'E7 测试有实际用例数', sum ? sum[0] : r.out.slice(-300));

  // —— E8 单独跑一次写点清单校验（不依赖 build 的顺带调用） ——
  r = run('npm', ['run', 'verify:persistence-manifest'], DIR);
  assert(r.code === 0, 'E8 持久化写点清单校验独立通过', `exit ${r.code}`);

  // —— E9 第三方署名可复现 ——
  r = run('npm', ['run', 'verify:notices'], DIR);
  assert(r.code === 0, 'E9 第三方署名清单可复现', `exit ${r.code}`);

  // —— E10 构建与测试没有偷偷改源码 ——
  const changed = [];
  for (const [p, h] of sourceHashes) {
    const abs = path.join(DIR, p);
    if (!fs.existsSync(abs)) { changed.push(p + '(被删除)'); continue; }
    if (sha256(abs) !== h) changed.push(p);
  }
  assert(changed.length === 0, 'E10 构建/测试后源码逐字节未变', changed.slice(0, 3).join(', '));

  // —— E11 Electron 真实启动 ——
  if (SKIP_ELECTRON) {
    console.log('  skip E11 Electron 启动（--skip-electron）');
  } else {
    const ud = path.join(os.tmpdir(), 'tr-public-verify-userdata-' + Date.now());
    fs.mkdirSync(ud, { recursive: true });
    const { _electron } = require(path.join(DIR, 'node_modules', '@playwright', 'test'));
    const exe = path.join(DIR, 'node_modules', 'electron', 'dist', 'electron.exe');
    assert(fs.existsSync(exe), 'E11 快照自带 electron 可执行文件');
    const env = { ...process.env, ELECTRON_MODE: 'prod' };
    delete env.ELECTRON_RUN_AS_NODE;
    const app = await _electron.launch({
      executablePath: fs.existsSync(exe) ? exe : undefined,
      args: [DIR, '--gp-user-data=' + ud, '--gp-storage-mode=file'],
      cwd: DIR,
      env,
      timeout: 120000,
    });
    const win = await app.firstWindow({ timeout: 120000 });
    await win.waitForSelector('.gp-sidebar', { timeout: 120000 });
    const paint = await win.evaluate(() => ({
      title: document.title,
      sidebar: !!document.querySelector('.gp-sidebar'),
      nav: document.querySelectorAll('.gp-sidebar [data-page]').length,
      bodyLen: (document.body.innerText || '').length,
    }));
    assert(paint.sidebar && paint.nav > 0, 'E11 快照应用真实启动并渲染出侧边栏', `nav=${paint.nav} body=${paint.bodyLen}`);
    await app.close();
    fs.rmSync(ud, { recursive: true, force: true });
  }

  console.log('');
  if (failed) {
    console.error(`PUBLIC_SNAPSHOT_BUILD_FAIL (${failed} failed / ${passed} passed)`);
    process.exit(1);
  }
  console.log(`PUBLIC_SNAPSHOT_BUILD_PASS (${passed} assertions) dir=${DIR}`);
}

main().catch((e) => {
  console.error('PUBLIC_SNAPSHOT_BUILD_FAIL ' + (e && e.stack || e));
  process.exit(1);
});
