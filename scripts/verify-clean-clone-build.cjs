'use strict';
/**
 * D1 干净克隆构建验收：**从当前 HEAD 重建一个独立副本**，只做三件事 ——
 *   git clone --no-local --single-branch → npm ci → npm run build → npm test
 * 并且不许任何人工改动、不许预先重生成持久化写点清单。
 *
 * 为什么需要它：开发机的工作区长期处于「被本地工具改过」的状态，只有真正
 * 从提交里复制一份干净目录，才能证明外部用户 `git clone` 之后能直接构建。
 * 历史上这里踩过两次：
 *   ① 工作区 CRLF / 仓库 LF ⇒ 写点清单的文件承诺过期（MANIFEST_FAIL）；
 *   ② kernel 测试用 process.cwd() 定位仓库根 ⇒ npm workspaces 下 10 组 suite 加载失败。
 *
 * 用法：
 *   node scripts/verify-clean-clone-build.cjs                # 全链路
 *   node scripts/verify-clean-clone-build.cjs --skip-test    # 只验构建（更快）
 *   node scripts/verify-clean-clone-build.cjs --keep         # 保留临时目录便于排查
 *   node scripts/verify-clean-clone-build.cjs --ref <sha>    # 指定要验的提交
 *
 * 断言（任一不满足即退出码 1）：
 *   E1 克隆成功且 HEAD 与预期提交一致
 *   E2 工作区与仓库内字节一致（clone 后 git status 必须干净）
 *   E3 npm ci 成功
 *   E4 npm run build 成功，且日志出现 MANIFEST_OK（清单校验真的跑过并放行）
 *   E5 三份生成物与当前工作区逐字节相同（kernel-main.cjs / kernel-main.manifest.json /
 *      erasure-persistence-manifest.json）——证明产物与安装布局、工作区状态无关
 *   E6 （默认）npm test 成功，且能看到三包测试汇总
 *   E7 克隆目录里没有未跟踪残留（证明仓库没有靠 `.gitignore` 兜住的脏文件）
 */
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const SKIP_TEST = argv.includes('--skip-test');
const KEEP = argv.includes('--keep');
const refIdx = argv.indexOf('--ref');
const TARGET_REF = refIdx >= 0 ? argv[refIdx + 1] : 'HEAD';

const isWin = process.platform === 'win32';
const NPM = isWin ? 'npm.cmd' : 'npm';

let passed = 0;
const failures = [];
function assert(cond, id, msg) {
  if (cond) { passed++; console.log('  ok ' + id + ' ' + msg); return true; }
  failures.push(id + ' ' + msg);
  console.error('  FAIL ' + id + ' ' + msg);
  return false;
}

function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, {
    cwd: (opts && opts.cwd) || ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // 只有 npm.cmd 走 shell（Windows 上它是批处理）；git/node 一律直接起进程，
    // 否则含空格的仓库路径会被 shell 拆参数。
    shell: !!(opts && opts.shell),
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...((opts && opts.env) || {}) },
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function main() {
  const headSha = execFileSync('git', ['rev-parse', TARGET_REF], { cwd: ROOT, encoding: 'utf8' }).trim();
  const dir = path.join(os.tmpdir(), 'gp-clean-clone-' + headSha.slice(0, 8) + '-' + process.pid);
  console.log('clean clone target: ' + dir);
  console.log('  ref: ' + TARGET_REF + ' @ ' + headSha.slice(0, 12));

  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });

  console.log('\n[1/5] git clone --no-local --single-branch');
  const clone = run('git', ['clone', '--no-local', '--single-branch', ROOT, dir]);
  if (!assert(clone.code === 0, 'E1', '克隆成功（exit ' + clone.code + '）')) {
    console.error(clone.out.split('\n').slice(-15).join('\n'));
    process.exit(1);
  }
  const cloneHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  assert(cloneHead === headSha, 'E1b', '克隆 HEAD 与被验提交一致');

  console.log('\n[2/5] 克隆工作区必须干净（无脏文件、无换行漂移）');
  const status = run('git', ['status', '--porcelain'], { cwd: dir });
  assert(status.out.trim() === '', 'E2', 'git status 为空' + (status.out.trim() ? '（实际有 ' + status.out.trim().split('\n').length + ' 行）' : ''));

  console.log('\n[3/5] npm ci');
  const ci = run(NPM, ['ci'], { cwd: dir, shell: isWin });
  if (!assert(ci.code === 0, 'E3', 'npm ci 成功（exit ' + ci.code + '）')) {
    console.error(ci.out.split('\n').slice(-20).join('\n'));
  }

  console.log('\n[4/5] npm run build（含持久化写点清单校验）');
  const build = run(NPM, ['run', 'build'], { cwd: dir, shell: isWin });
  const buildOk = assert(build.code === 0, 'E4', 'npm run build 成功（exit ' + build.code + '）');
  assert(/MANIFEST_OK files=\d+/.test(build.out), 'E4b', 'build 日志出现 MANIFEST_OK（清单校验真的执行并放行）');
  if (!buildOk) console.error(build.out.split('\n').slice(-30).join('\n'));

  console.log('\n[5/5] 生成物逐字节比对 + 测试');
  for (const rel of [
    'electron/vendor/kernel-main.cjs',
    'electron/vendor/kernel-main.manifest.json',
    'electron/vendor/erasure-persistence-manifest.json',
  ]) {
    const a = path.join(dir, rel);
    const b = path.join(ROOT, rel);
    const same = fs.existsSync(a) && fs.existsSync(b) && sha256File(a) === sha256File(b);
    assert(same, 'E5', rel + ' 与工作区逐字节相同');
  }

  if (!SKIP_TEST) {
    const test = run(NPM, ['test'], { cwd: dir, shell: isWin });
    const ok = assert(test.code === 0, 'E6', 'npm test 成功（exit ' + test.code + '）');
    const summaries = (test.out.match(/Test Files\s+\d+ passed/g) || []).length;
    assert(summaries >= 2, 'E6b', '至少两包给出 "Test Files N passed"（实际 ' + summaries + ' 处）');
    if (!ok) console.error(test.out.split('\n').slice(-40).join('\n'));
  } else {
    console.log('  skip E6（--skip-test）');
  }

  const after = run('git', ['status', '--porcelain'], { cwd: dir });
  assert(after.out.trim() === '', 'E7', '构建+测试后克隆目录仍无未跟踪残留');

  if (KEEP) console.log('\n保留临时目录：' + dir);
  else fs.rmSync(dir, { recursive: true, force: true });

  if (failures.length) {
    console.error('\nCLEAN_CLONE_FAIL (' + failures.length + ' failed / ' + (passed + failures.length) + ')');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  console.log('\nCLEAN_CLONE_PASS (' + passed + ' assertions)  ref=' + headSha.slice(0, 12));
  process.exit(0);
}

main();
