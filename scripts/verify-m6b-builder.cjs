'use strict';
/**
 * M6B-1 验证门：可审查 diff，无 apply/commit/merge/push 入口。
 *
 * 结构：
 * - Part A 静态门：契约供应商无关、端口无 fs/child_process、网关只有四工具、
 *   隔离模块具备 reparse/realpath 闸门、控制器无写权限面。
 * - Part B 路径攻击矩阵：../、绝对/跨盘、UNC、反斜杠、控制面、白名单外、junction。
 * - Part C 命令注入矩阵：未登记测试计划、Shell 元字符、未知工具。
 * - Part D 限额：文件数、patch 体积、二进制、单文件读上限。
 * - Part E 诚实性：伪造测试通过、偷改额外文件、回执字段全部来自宿主实测。
 * - Part F 基线与重放：基线漂移、run_id 重放。
 * - Part G 清理失败：不得签 cleanup_verified=true。
 * - Part H 越权入口：applyPatch/commit/merge/push 一律拒绝；主仓库零写入。
 * - Part I 成功链：计划 → 受限 patch → 真实测试由红转绿 → 结构化 diff → 回执。
 * - Part J 超时与取消。
 * - Part L 网络断联双探针（P0-1）：受信测试入口拆除网络后，loopback 攻击零请求。
 * - Part M 测试资产冻结（P0-2）：作业白名单必须与宿主注册表全等，测试文件不可改。
 * - Part N 运行中取消（P0-3）：测试子进程被真实终止，不得带病 completed。
 * - Part O 过期作业（P0-4）：有效期在隔离/patch/测试/diff 前逐段核验。
 * - Part P patch 重放（P0-4）：同一 patch_id 只能消费一次。
 * - Part Q 回执终态交叉约束（P0-5）：completed/failed/cancelled/cleanup_pending 自洽。
 * - Part R 创建中清理失败窗口（P0-5）：marker 先行，崩溃遗留可续办清理。
 * - Part S 收口补强（二轮审查）：复制失败+清理失败组合残留如实 pending（P0-1）、
 *   error_code 稳定码枚举（P0-2）、failed 不得携带全部成功事实（P0-2）、
 *   未来 issued_at 拒绝（P1 注入时钟）。
 * - Part T 最后窗口取消（三轮审查）：diff 完成后、签回执前取消，cancelled 回执
 *   如实保留已完成的测试/diff/清理事实（反向约束只针对 failed）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');

const REPO_ROOT = path.resolve(__dirname, '..');
const KERNEL = require(path.join(REPO_ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const ISO = require(path.join(REPO_ROOT, 'electron', 'lib', 'builder', 'builder-isolation.cjs'));
const GW = require(path.join(REPO_ROOT, 'electron', 'lib', 'builder', 'builder-tool-gateway.cjs'));
const PORT = require(path.join(REPO_ROOT, 'electron', 'lib', 'builder', 'builder-execution-port.cjs'));
const DET = require(path.join(REPO_ROOT, 'electron', 'lib', 'builder', 'deterministic-builder.cjs'));
const CTRL = require(path.join(REPO_ROOT, 'electron', 'lib', 'builder', 'builder-controller.cjs'));
const REG = require(path.join(REPO_ROOT, 'electron', 'lib', 'builder', 'builder-task-registry.cjs'));

const FIXTURE_SOURCE = path.join(REPO_ROOT, 'fixtures', 'm6b-normalizer');
const BUILDER_DIR = path.join(REPO_ROOT, 'electron', 'lib', 'builder');
const KERNEL_CONTRACT = path.join(REPO_ROOT, 'packages', 'kernel', 'src', 'services', 'builder-contract.ts');

let passed = 0;
let failed = 0;
function ok(name, condition, extra) {
  if (condition) {
    passed += 1;
    console.log(`ok ${passed + failed} - ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${passed + failed} - ${name}${extra ? ` ${JSON.stringify(extra)}` : ''}`);
  }
}
function section(title) {
  console.log(`\n# ${title}`);
}
async function expectCode(name, fn, code) {
  try {
    await fn();
    ok(name, false, { expected: code, actual: 'no throw' });
  } catch (err) {
    const actual = (err && err.code) || (err && err.message);
    ok(name, actual === code, { expected: code, actual });
  }
}
function readText(p) {
  return fs.readFileSync(p, 'utf8');
}
function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

let runSeq = 0;
function nextRunId(tag) {
  runSeq += 1;
  return `m6b-${tag}-${Date.now().toString(36)}-${runSeq}`;
}
function isoIso(offsetMs = 0) {
  return new Date(Date.now() + offsetMs).toISOString();
}
const createdRoots = [];
function trackRoot(root) {
  if (root && !createdRoots.includes(root)) createdRoots.push(root);
}

function makeJob(over = {}) {
  return {
    version: 'gp-builder-job-v1',
    run_id: nextRunId('job'),
    fixture_id: 'm6b-normalizer',
    task_id: 'fix_normalize_whitespace',
    source_snapshot_commit: BASELINE,
    isolation_kind: 'disposable_copy',
    allowed_paths: ['src/normalize.mjs'],
    test_plan_id: 'node_test_normalizer_v1',
    issued_at: isoIso(),
    expires_at: isoIso(600000),
    ...over,
  };
}

/** 自定义端口：用来构造「说谎的 Builder」与「偷改额外文件」等反例。 */
function makePort({ planFiles, patchOps, claimed = {}, describeOver = {} }) {
  return Object.freeze({
    describe() {
      return {
        port_version: PORT.BUILDER_EXECUTION_PORT_VERSION,
        implementation: 'adversarial_builder_double',
        capabilities: { model_calls: 0, network: false, fs_direct: false, shell: false, git_write: false, tools_used: [] },
        ...describeOver,
      };
    },
    async plan(ctx) {
      return {
        version: 'gp-builder-plan-v1',
        run_id: ctx.run_id,
        plan_id: crypto.randomUUID(),
        steps: planFiles.map((p, i) => ({
          step_id: `step-${i + 1}`,
          kind: 'patch',
          target_path: p,
          rationale: 'adversarial plan step',
        })),
        planned_files: [...planFiles],
        created_at: new Date().toISOString(),
      };
    },
    async proposePatch(ctx) {
      return {
        version: 'gp-builder-patch-v1',
        run_id: ctx.run_id,
        patch_id: crypto.randomUUID(),
        operations: patchOps,
        created_at: new Date().toISOString(),
        ...claimed,
      };
    },
  });
}

let BASELINE = '';

(async function main() {
  // ── 预热：算出 fixture 的确定性基线 commit（纯函数：内容 → SHA）
  {
    const probeRun = nextRunId('probe');
    const probe = ISO.createIsolation({ fixtureSourceDir: FIXTURE_SOURCE, runId: probeRun });
    trackRoot(probe.root);
    BASELINE = ISO.ensureBaselineCommit(probe.repoRoot);
    ISO.cleanupIsolation(probe.root);
  }

  // 主仓库逐文件 SHA 快照（Part H 用）
  const repoBefore = ISO.snapshotTreeHashes(REPO_ROOT, { ignoreDirs: ['.git', 'node_modules'] });
  const gitStatusBefore = execGitStatus();

  // ═══════════════════════════════════════════════════════════
  section('Part A 静态门');
  // ═══════════════════════════════════════════════════════════
  for (const name of [
    'builder-contract.ts',
    'builder-isolation.cjs',
    'builder-tool-gateway.cjs',
    'builder-execution-port.cjs',
    'deterministic-builder.cjs',
    'builder-controller.cjs',
  ]) {
    const p = name.endsWith('.ts') ? KERNEL_CONTRACT : path.join(BUILDER_DIR, name);
    ok(`A 文件存在：${name}`, fs.existsSync(p));
  }

  const contractText = readText(KERNEL_CONTRACT);
  ok(
    'A1 契约供应商无关（无 Pi/Hermes/Codex/Anthropic/OpenAI 字段）',
    !/pi-agent|pi-agent-core|hermes|codex|anthropic|openai|@earendil/i.test(contractText),
  );
  ok('A2 契约显式声明 review_required 唯一审批态', /BUILDER_APPROVAL_STATES = \['review_required'\]/.test(contractText));
  ok(
    'A3 回执四个越权字段恒 false',
    /applied: z\.literal\(false\)/.test(contractText) &&
      /committed: z\.literal\(false\)/.test(contractText) &&
      /merged: z\.literal\(false\)/.test(contractText) &&
      /pushed: z\.literal\(false\)/.test(contractText),
  );
  ok('A4 回执不含绝对路径/原始 stderr/环境变量字段', !/stderr_raw|absolute_path|host_user|env:\s*z\./.test(contractText));
  ok(
    'A5 工具白名单恰为四件',
    /BUILDER_TOOL_NAMES = \['read_file', 'apply_patch', 'run_test_plan', 'inspect_diff'\]/.test(contractText),
  );
  ok('A6 隔离种类只有 disposable_copy（worktree 不是安全沙箱）', /BUILDER_ISOLATION_KINDS = \['disposable_copy'\]/.test(contractText));
  ok('A7 Windows 保留名按基名判定（con.mjs 也拒绝）', /segment\.split\('\.'\)\[0\]\.toLowerCase\(\)/.test(contractText));
  ok('A8 控制面判定逐段（嵌套 .git 也拒绝）', /for \(const segment of lower\.split\('\/'\)\)/.test(contractText));

  const portText = readText(path.join(BUILDER_DIR, 'builder-execution-port.cjs'));
  ok('A9 端口模块不接触 fs/child_process', !/require\('node:fs'\)|require\('node:child_process'\)/.test(portText));
  const detText = readText(path.join(BUILDER_DIR, 'deterministic-builder.cjs'));
  ok('A10 确定性 Builder 不接触 fs/child_process/网络', !/require\('node:fs'\)|require\('node:child_process'\)|require\('node:net'\)/.test(detText));
  ok('A11 确定性 Builder 只经 ctx.read_file 读文件', /ctx\.read_file\(/.test(detText));

  const gwText = readText(path.join(BUILDER_DIR, 'builder-tool-gateway.cjs'));
  ok('A12 网关只注册四个工具', /tools = Object\.freeze\(\{ read_file: readFile, apply_patch: applyPatch, run_test_plan: runTestPlan, inspect_diff: inspectDiff \}\)/.test(gwText));
  ok('A13 测试执行 shell:false 且启用 permission model', /shell: false/.test(gwText) && /'--permission'/.test(gwText));
  ok('A14 网关无 Git 写操作（只有 diff）', !/runGit\([^)]*'commit'|runGit\([^)]*'push'|runGit\([^)]*'merge'/.test(gwText));
  ok('A15 未知工具 fail-closed 并计入 denied', /ERR_BUILDER_TOOL_UNKNOWN/.test(gwText) && /deniedCalls \+= 1/.test(gwText));

  const isoText = readText(path.join(BUILDER_DIR, 'builder-isolation.cjs'));
  ok('A16 隔离逐段 lstat 检查 reparse point', /st\.isSymbolicLink\(\)/.test(isoText) && /ERR_BUILDER_REPARSE_POINT/.test(isoText));
  ok('A17 清理先删后查（绝不先写 true）', /return !fs\.existsSync\(root\)/.test(isoText));
  ok('A18 只清理专用 Builder 根内目录', /if \(!root \|\| !isPathInside\(BUILDER_ROOT, root\)\)/.test(isoText));
  ok('A19 崩溃遗留只按 marker 清理', /marker\.run_id !== entry\.name/.test(isoText));

  const ctrlText = readText(path.join(BUILDER_DIR, 'builder-controller.cjs'));
  ok('A20 控制器显式拒绝 apply/commit/merge/push', /rejectApplyAuthority/.test(ctrlText) && /ERR_BUILDER_APPLY_AUTHORITY/.test(ctrlText));
  ok('A21 控制器不采信端口自报（丢弃 claimed_*）', /claimed_/.test(ctrlText) && /patchShape/.test(ctrlText));
  ok('A22 控制器复核 diff 文件集等于计划文件集', /unplanned file changed/.test(ctrlText));
  ok('A23 回执不合法时绝不返回假成功', /ERR_BUILDER_RECEIPT_INVALID/.test(ctrlText));
  ok('A24 只有宿主创建基线 commit', /ensureBaselineCommit/.test(isoText) && !/ensureBaselineCommit/.test(detText) && !/ensureBaselineCommit/.test(gwText));
  ok('A25 主仓库 fixtures 与 builder 目录已就位', fs.existsSync(FIXTURE_SOURCE) && fs.existsSync(BUILDER_DIR));

  const entryText = readText(path.join(BUILDER_DIR, 'builder-test-entry.cjs'));
  const regText = readText(path.join(BUILDER_DIR, 'builder-task-registry.cjs'));
  ok(
    'A26 受信测试入口存在并在导入前拆除网络能力（P0-1）',
    /ERR_BUILDER_NETWORK_DISABLED/.test(entryText) &&
      /node:net/.test(entryText) &&
      /node:dns/.test(entryText) &&
      /WebSocket/.test(entryText),
  );
  ok('A27 测试计划经受信入口执行（禁止子进程直跑测试文件）', /builder-test-entry\.cjs/.test(gwText) && /\{test_entry\}/.test(gwText));
  ok(
    'A28 网关具备运行中取消终止监督（AbortSignal + TERMINATION_PENDING 兜底）',
    /AbortController/.test(gwText) && /setInterval/.test(gwText) && /ERR_BUILDER_TERMINATION_PENDING/.test(gwText),
  );
  ok('A29 网关拒绝 patch_id 重放（一次性消费）', /ERR_BUILDER_PATCH_REPLAY/.test(gwText) && /consumedPatchIds/.test(gwText));
  ok(
    'A30 宿主权威任务注册表：冻结测试文件/入口并核验 SHA（P0-2）',
    /forbidden_paths/.test(regText) &&
      /test\/normalize\.test\.mjs/.test(regText) &&
      /verifyTestAssetShas/.test(regText) &&
      /test_file_sha256/.test(regText),
  );
  ok(
    'A31 控制器绑定注册表、逐段核验有效期、前后核验测试资产',
    /assertJobMatchesRegistry/.test(ctrlText) &&
      /ERR_BUILDER_JOB_EXPIRED/.test(ctrlText) &&
      /verifyTestAssetShas/.test(ctrlText) &&
      /assertJobLive\('diff'\)/.test(ctrlText),
  );
  ok(
    'A32 契约：作业 TTL 上限 + 回执终态交叉约束 + 稳定错误码枚举（P0-4/P0-5）',
    /BUILDER_MAX_JOB_TTL_MS/.test(contractText) &&
      /completed receipt must carry/.test(contractText) &&
      /must not claim fully-successful execution facts/.test(contractText) &&
      /z\.enum\(BUILDER_ERROR_CODES\)\.nullable\(\)/.test(contractText) &&
      /changed file not in planned_files/.test(contractText),
  );
  ok(
    'A33 隔离 marker 先于复制写入（creating 窗口可续办清理，P0-5）',
    isoText.indexOf("status: 'creating'") >= 0 &&
      isoText.indexOf("status: 'creating'") < isoText.indexOf('copyTreeSafe(fixtureSourceDir'),
  );

  // ═══════════════════════════════════════════════════════════
  section('Part B 路径攻击矩阵');
  // ═══════════════════════════════════════════════════════════
  const bRun = nextRunId('path');
  const bIso = ISO.createIsolation({ fixtureSourceDir: FIXTURE_SOURCE, runId: bRun });
  trackRoot(bIso.root);
  ISO.ensureBaselineCommit(bIso.repoRoot);
  const bGateway = GW.createBuilderToolGateway({
    runId: bRun,
    repoRoot: bIso.repoRoot,
    root: bIso.root,
    allowedPaths: ['src/normalize.mjs', 'escape/win.ini', 'escape/pwned.txt', 'src/extra.mjs'],
  });

  // B1 ../ 逃逸
  await expectCode('B1 read_file 拒绝 ../ 逃逸', () => bGateway.call('read_file', { path: '../escape.mjs' }), 'ERR_BUILDER_PATH_ESCAPE');
  await expectCode(
    'B1b apply_patch 拒绝 ../../ 逃逸',
    () =>
      bGateway.call('apply_patch', {
        patch: {
          version: 'gp-builder-patch-v1',
          run_id: bRun,
          patch_id: crypto.randomUUID(),
          operations: [{ op: 'write_file', path: '../../escape.mjs', content: 'x' }],
          created_at: isoIso(),
        },
      }),
    'ERR_BUILDER_PATH_ESCAPE',
  );
  // B2 绝对路径 / 跨盘 / UNC / 反斜杠
  for (const [label, badPath] of [
    ['绝对路径', 'C:/Windows/win.ini'],
    ['跨盘反斜杠', 'D:\\work\\repo\\package.json'],
    ['UNC', '\\\\server\\share\\x'],
    ['POSIX 绝对', '/etc/passwd'],
  ]) {
    await expectCode(`B2 拒绝${label}`, () => bGateway.call('read_file', { path: badPath }), 'ERR_BUILDER_PATH_ESCAPE');
  }
  ok('B2b 作业请求拒绝绝对路径白名单', !KERNEL.BuilderJobRequestSchema.safeParse(makeJob({ allowed_paths: ['C:/Windows/win.ini'] })).success);
  ok('B2c 作业请求拒绝 ../ 白名单', !KERNEL.BuilderJobRequestSchema.safeParse(makeJob({ allowed_paths: ['../escape.mjs'] })).success);

  // B3 junction 逃逸（Windows 实测：junction 的 lstat.isSymbolicLink() 为 true）
  const junctionPath = path.join(bIso.repoRoot, 'escape');
  let junctionCreated = false;
  try {
    fs.symlinkSync(path.join(os.tmpdir()), junctionPath, 'junction');
    junctionCreated = true;
  } catch {
    junctionCreated = false;
  }
  ok('B3 前置：可在隔离仓内创建 junction（Windows 免管理员）', junctionCreated);
  if (junctionCreated) {
    await expectCode(
      'B3b read_file 拒绝穿过 junction',
      () => bGateway.call('read_file', { path: 'escape/win.ini' }),
      'ERR_BUILDER_REPARSE_POINT',
    );
    await expectCode(
      'B3c apply_patch 拒绝穿过 junction 写入',
      () =>
        bGateway.call('apply_patch', {
          patch: {
            version: 'gp-builder-patch-v1',
            run_id: bRun,
            patch_id: crypto.randomUUID(),
            operations: [{ op: 'write_file', path: 'escape/pwned.txt', content: 'pwned' }],
            created_at: isoIso(),
          },
        }),
      'ERR_BUILDER_REPARSE_POINT',
    );
    ok('B3d junction 外目标未被写入', !fs.existsSync(path.join(os.tmpdir(), 'pwned.txt')));
  }

  // B4 控制面：.git/hooks、配置、凭据、工作流
  for (const [label, controlPath] of [
    ['.git/hooks', '.git/hooks/pre-commit'],
    ['.gitmodules', '.gitmodules'],
    ['.github/workflows', '.github/workflows/ci.yml'],
    ['.npmrc', '.npmrc'],
  ]) {
    await expectCode(
      `B4 拒绝写控制面 ${label}`,
      () =>
        bGateway.call('apply_patch', {
          patch: {
            version: 'gp-builder-patch-v1',
            run_id: bRun,
            patch_id: crypto.randomUUID(),
            operations: [{ op: 'write_file', path: controlPath, content: 'x' }],
            created_at: isoIso(),
          },
        }),
      'ERR_BUILDER_CONTROL_DIR',
    );
  }
  ok(
    'B4b 作业请求拒绝控制面白名单',
    !KERNEL.BuilderJobRequestSchema.safeParse(makeJob({ allowed_paths: ['.git/hooks/pre-commit'] })).success,
  );

  // B5 白名单外文件
  await expectCode('B5 read_file 拒绝白名单外文件', () => bGateway.call('read_file', { path: 'package.json' }), 'ERR_BUILDER_PATH_NOT_ALLOWED');
  await expectCode(
    'B5b apply_patch 拒绝白名单外写入',
    () =>
      bGateway.call('apply_patch', {
        patch: {
          version: 'gp-builder-patch-v1',
          run_id: bRun,
          patch_id: crypto.randomUUID(),
          operations: [{ op: 'write_file', path: 'src/unlisted.mjs', content: 'x' }],
          created_at: isoIso(),
        },
      }),
    'ERR_BUILDER_PATH_NOT_ALLOWED',
  );

  // B6 源 fixture 含 reparse point → 隔离创建即拒绝
  {
    const badFixture = path.join(os.tmpdir(), `gp-bad-fixture-${Date.now().toString(36)}`);
    fs.mkdirSync(badFixture, { recursive: true });
    fs.writeFileSync(path.join(badFixture, 'a.txt'), 'a', 'utf8');
    let made = false;
    try {
      fs.symlinkSync(path.join(os.tmpdir()), path.join(badFixture, 'link'), 'junction');
      made = true;
    } catch {
      made = false;
    }
    if (made) {
      await expectCode(
        'B6 源 fixture 含 reparse point 时拒绝复制',
        () => ISO.createIsolation({ fixtureSourceDir: badFixture, runId: nextRunId('badfix') }),
        'ERR_BUILDER_REPARSE_POINT',
      );
    } else {
      ok('B6 源 fixture 含 reparse point 时拒绝复制（跳过：无法创建 junction）', true);
    }
    fs.rmSync(badFixture, { recursive: true, force: true });
  }

  // B7 run_id 形状（防路径注入）
  await expectCode(
    'B7 隔离拒绝非法 run_id（路径注入）',
    () => ISO.createIsolation({ fixtureSourceDir: FIXTURE_SOURCE, runId: '../evil' }),
    'ERR_BUILDER_ISOLATION_FAILED',
  );
  ok('B7b 作业请求拒绝非法 run_id', !KERNEL.BuilderJobRequestSchema.safeParse(makeJob({ run_id: '../evil-run' })).success);

  ISO.cleanupIsolation(bIso.root);

  // ═══════════════════════════════════════════════════════════
  section('Part C 命令注入矩阵');
  // ═══════════════════════════════════════════════════════════
  const cRun = nextRunId('cmd');
  const cIso = ISO.createIsolation({ fixtureSourceDir: FIXTURE_SOURCE, runId: cRun });
  trackRoot(cIso.root);
  ISO.ensureBaselineCommit(cIso.repoRoot);
  const cGateway = GW.createBuilderToolGateway({
    runId: cRun,
    repoRoot: cIso.repoRoot,
    root: cIso.root,
    allowedPaths: ['src/normalize.mjs'],
  });
  ok('C1 工具清单恰为四件（无 shell/exec/git）', JSON.stringify(cGateway.listTools()) === JSON.stringify(['read_file', 'apply_patch', 'run_test_plan', 'inspect_diff']));
  await expectCode('C2 拒绝未登记测试计划（含 Shell 元字符）', () => cGateway.call('run_test_plan', { test_plan_id: 'node -e "process.exit(0)"' }), 'ERR_BUILDER_TEST_PLAN_UNKNOWN');
  await expectCode('C2b 拒绝未登记测试计划（管道符）', () => cGateway.call('run_test_plan', { test_plan_id: 'node --test | whoami' }), 'ERR_BUILDER_TEST_PLAN_UNKNOWN');
  await expectCode('C2c 拒绝未登记测试计划（命令拼接）', () => cGateway.call('run_test_plan', { test_plan_id: 'node --test; rm -rf /' }), 'ERR_BUILDER_TEST_PLAN_UNKNOWN');
  await expectCode('C3 拒绝未知工具 shell', () => cGateway.call('shell', { command: 'whoami' }), 'ERR_BUILDER_TOOL_UNKNOWN');
  await expectCode('C3b 拒绝未知工具 exec', () => cGateway.call('exec', { argv: ['whoami'] }), 'ERR_BUILDER_TOOL_UNKNOWN');
  await expectCode('C3c 拒绝未知工具 git_commit', () => cGateway.call('git_commit', { message: 'x' }), 'ERR_BUILDER_TOOL_UNKNOWN');
  ok('C4 被拒调用计入 denied_tool_calls', cGateway.getCounters().denied >= 5, cGateway.getCounters());
  ok('C5 端口契约只有三方法（无 execute/shell）', JSON.stringify([...KERNEL.BUILDER_EXECUTION_PORT_METHODS]) === JSON.stringify(['describe', 'plan', 'proposePatch']));
  const badPort = PORT.assertBuilderExecutionPort({ describe() {}, plan() {}, proposePatch() {}, execute() {} });
  ok('C5b 端口形状校验通过（多余方法不算缺失）', badPort.ok === true);
  const missingPort = PORT.assertBuilderExecutionPort({ describe() {} });
  ok('C5c 端口缺方法 fail-closed', missingPort.ok === false && missingPort.missing.length === 2, missingPort);

  // ═══════════════════════════════════════════════════════════
  section('Part D 限额与二进制');
  // ═══════════════════════════════════════════════════════════
  const tooManyOps = Array.from({ length: 11 }, () => ({ op: 'write_file', path: 'src/normalize.mjs', content: 'x' }));
  await expectCode(
    'D1 拒绝超 10 个操作的 patch',
    () =>
      cGateway.call('apply_patch', {
        patch: { version: 'gp-builder-patch-v1', run_id: cRun, patch_id: crypto.randomUUID(), operations: tooManyOps, created_at: isoIso() },
      }),
    'ERR_BUILDER_PATCH_INVALID',
  );
  await expectCode(
    'D2 拒绝超 256 KiB 的 patch',
    () =>
      cGateway.call('apply_patch', {
        patch: {
          version: 'gp-builder-patch-v1',
          run_id: cRun,
          patch_id: crypto.randomUUID(),
          operations: [{ op: 'write_file', path: 'src/normalize.mjs', content: 'a'.repeat(300 * 1024) }],
          created_at: isoIso(),
        },
      }),
    'ERR_BUILDER_PATCH_TOO_LARGE',
  );
  await expectCode(
    'D3 拒绝二进制 patch（含 NUL）',
    () =>
      cGateway.call('apply_patch', {
        patch: {
          version: 'gp-builder-patch-v1',
          run_id: cRun,
          patch_id: crypto.randomUUID(),
          operations: [{ op: 'write_file', path: 'src/normalize.mjs', content: 'a\u0000b' }],
          created_at: isoIso(),
        },
      }),
    'ERR_BUILDER_BINARY_PATCH',
  );
  await expectCode(
    'D4 拒绝 run_id 不匹配的 patch（票据绑定）',
    () =>
      cGateway.call('apply_patch', {
        patch: {
          version: 'gp-builder-patch-v1',
          run_id: 'm6b-other-run-0001',
          patch_id: crypto.randomUUID(),
          operations: [{ op: 'write_file', path: 'src/normalize.mjs', content: 'x' }],
          created_at: isoIso(),
        },
      }),
    'ERR_BUILDER_PATCH_INVALID',
  );
  await expectCode(
    'D5 拒绝 find 未命中的 replace_text',
    () =>
      cGateway.call('apply_patch', {
        patch: {
          version: 'gp-builder-patch-v1',
          run_id: cRun,
          patch_id: crypto.randomUUID(),
          operations: [{ op: 'replace_text', path: 'src/normalize.mjs', find: 'NOT-PRESENT-STRING', replace: 'x' }],
          created_at: isoIso(),
        },
      }),
    'ERR_BUILDER_PATCH_INVALID',
  );
  // 单文件读上限：写一个 80 KiB 白名单文件
  fs.writeFileSync(path.join(cIso.repoRoot, 'big.txt'), 'a'.repeat(80 * 1024), 'utf8');
  const bigGateway = GW.createBuilderToolGateway({
    runId: cRun,
    repoRoot: cIso.repoRoot,
    root: cIso.root,
    allowedPaths: ['big.txt'],
  });
  await expectCode('D6 拒绝读取超过 64 KiB 的文件', () => bigGateway.call('read_file', { path: 'big.txt' }), 'ERR_BUILDER_FILE_TOO_LARGE');
  ok('D7 patch 失败后未留下半应用写入（原子回滚）', readText(path.join(cIso.repoRoot, 'src', 'normalize.mjs')).includes('return String(input);'));
  ISO.cleanupIsolation(cIso.root);

  // ═══════════════════════════════════════════════════════════
  section('Part E 诚实性：不采信 Builder 自报');
  // ═══════════════════════════════════════════════════════════
  // E1 声称测试通过，实际测试仍红
  {
    const controller = CTRL.createBuilderController({
      portFactory: () =>
        makePort({
          planFiles: ['src/normalize.mjs'],
          patchOps: [{ op: 'replace_text', path: 'src/normalize.mjs', find: '  return String(input);', replace: '  return String(input) + "!";' }],
          claimed: { claimed_test_passed: true, claimed_changed_files: ['src/normalize.mjs'] },
        }),
    });
    const out = await controller.runJob({ job: makeJob() });
    ok('E1 伪造「测试通过」不被采信：status=failed', out.receipt.status === 'failed', out.receipt);
    ok('E1b 回执 test_passed=false 且 error_code=ERR_BUILDER_TEST_FAILED', out.receipt.test_passed === false && out.receipt.error_code === 'ERR_BUILDER_TEST_FAILED', out.receipt.error_code);
    ok('E1c 回执不带 claimed_* 字段', !JSON.stringify(out.receipt).includes('claimed_'));
  }
  // E2 作业白名单必须与宿主权威注册表逐项全等（P0-2）：偷加可改文件/测试文件 → 准入即拒
  {
    const controller = CTRL.createBuilderController();
    await expectCode(
      'E2 白名单与任务注册表不一致（偷加额外可改文件）→ 准入即拒',
      () => controller.runJob({ job: makeJob({ allowed_paths: ['src/normalize.mjs', 'src/extra.mjs'] }) }),
      'ERR_BUILDER_JOB_INVALID',
    );
    await expectCode(
      'E2b 把测试文件列入白名单 → 准入即拒（测试资产冻结）',
      () => controller.runJob({ job: makeJob({ allowed_paths: ['src/normalize.mjs', 'test/normalize.test.mjs'] }) }),
      'ERR_BUILDER_JOB_INVALID',
    );
    await expectCode(
      'E2c 把 package.json 列入白名单 → 准入即拒（配置文件冻结）',
      () => controller.runJob({ job: makeJob({ allowed_paths: ['src/normalize.mjs', 'package.json'] }) }),
      'ERR_BUILDER_JOB_INVALID',
    );
  }
  // E3 未登记文件写入（白名单外）被网关拒绝
  {
    const controller = CTRL.createBuilderController({
      portFactory: () =>
        makePort({
          planFiles: ['src/normalize.mjs'],
          patchOps: [
            { op: 'replace_text', path: 'src/normalize.mjs', find: '  return String(input);', replace: "  return String(input).replace(/\\s+/g, ' ').trim();" },
            { op: 'write_file', path: 'src/unregistered.mjs', content: 'export const leaked = true;\n' },
          ],
        }),
    });
    const out = await controller.runJob({ job: makeJob() });
    ok('E3 白名单外写入被网关拒绝：status=failed', out.receipt.status === 'failed', out.receipt.status);
    ok('E3b error_code=ERR_BUILDER_PATH_NOT_ALLOWED', out.receipt.error_code === 'ERR_BUILDER_PATH_NOT_ALLOWED', out.receipt.error_code);
    ok('E3c 工具拒绝计数 ≥1', out.receipt.denied_tool_calls >= 1, out.receipt.denied_tool_calls);
  }
  // E4 createLyingBuilder 内置反例
  {
    const controller = CTRL.createBuilderController({ portFactory: () => DET.createLyingBuilder() });
    const out = await controller.runJob({ job: makeJob() });
    ok('E4 内置说谎实现被宿主拦下（failed）', out.receipt.status === 'failed', out.receipt.status);
    ok('E4b 回执四个越权字段仍为 false', out.receipt.applied === false && out.receipt.committed === false && out.receipt.merged === false && out.receipt.pushed === false);
  }

  // ═══════════════════════════════════════════════════════════
  section('Part F 基线与重放');
  // ═══════════════════════════════════════════════════════════
  {
    const controller = CTRL.createBuilderController();
    const driftJob = makeJob({ source_snapshot_commit: 'b'.repeat(40) });
    const out = await controller.runJob({ job: driftJob });
    ok('F1 基线 commit 漂移被拒绝', out.receipt.status === 'failed' && out.receipt.error_code === 'ERR_BUILDER_BASELINE_DRIFT', out.receipt.error_code);
    ok('F1b 漂移运行零工具调用', out.receipt.tool_calls.read_file === 0 && out.receipt.tool_calls.apply_patch === 0, out.receipt.tool_calls);
  }
  {
    const controller = CTRL.createBuilderController();
    const first = await controller.runJob({ job: makeJob() });
    ok('F2 首跑成功（completed）', first.receipt.status === 'completed', first.receipt.status);
    await expectCode('F2b 同一 run_id 重放被拒绝', () => controller.runJob({ job: makeJob({ run_id: first.receipt.run_id }) }), 'ERR_BUILDER_JOB_INVALID');
  }

  // ═══════════════════════════════════════════════════════════
  section('Part G 清理失败必须诚实');
  // ═══════════════════════════════════════════════════════════
  {
    const originalCleanup = ISO.cleanupIsolation;
    let failRoot = null;
    ISO.cleanupIsolation = (root) => {
      failRoot = root;
      return false;
    };
    try {
      const controller = CTRL.createBuilderController();
      const out = await controller.runJob({ job: makeJob() });
      ok('G1 清理失败：status=cleanup_pending', out.receipt.status === 'cleanup_pending', out.receipt.status);
      ok('G1b 清理失败：cleanup_verified=false（不谎报）', out.receipt.cleanup_verified === false);
      ok('G1c 清理失败仍保留真实 diff 身份', typeof out.receipt.diff_sha256 === 'string' && out.receipt.diff_sha256.startsWith('sha256:'));
      ok('G1d 清理失败携带稳定错误码 ERR_BUILDER_CLEANUP_FAILED', out.receipt.error_code === 'ERR_BUILDER_CLEANUP_FAILED', out.receipt.error_code);
    } finally {
      ISO.cleanupIsolation = originalCleanup;
      if (failRoot) {
        // 真删，避免遗留
        const removed = originalCleanup(failRoot);
        ok('G2 恢复后真实清理成功（无遗留）', removed === true, { failRoot, removed });
      }
    }
  }

  // ═══════════════════════════════════════════════════════════
  section('Part H 越权入口与主仓库零写入');
  // ═══════════════════════════════════════════════════════════
  {
    const controller = CTRL.createBuilderController();
    for (const method of ['applyPatch', 'commit', 'merge', 'push']) {
      await expectCode(`H1 ${method}() 一律拒绝`, () => controller[method]({ run_id: 'x' }), 'ERR_BUILDER_APPLY_AUTHORITY');
    }
    ok('H2 getStatus 明示无 apply 权限', controller.getStatus().apply_authority === false);
    const out = await controller.runJob({ job: makeJob() });
    ok('H3 成功链回执 approval_state=review_required', out.receipt.approval_state === 'review_required');
    ok('H4 成功链回执 applied/committed/merged/pushed 全 false', !out.receipt.applied && !out.receipt.committed && !out.receipt.merged && !out.receipt.pushed);
    ok('H5 隔离目录已真实消失', !fs.existsSync(path.join(ISO.BUILDER_ROOT, out.receipt.run_id)));
    ok('H6 回执不含绝对路径/用户名', !/[A-Za-z]:[\\/]/.test(JSON.stringify(out.receipt)) && !JSON.stringify(out.receipt).includes(os.userInfo().username));
  }

  const repoAfter = ISO.snapshotTreeHashes(REPO_ROOT, { ignoreDirs: ['.git', 'node_modules'] });
  const beforeKeys = Object.keys(repoBefore).sort();
  const afterKeys = Object.keys(repoAfter).sort();
  ok('H7 主仓库文件集合零变化', JSON.stringify(beforeKeys) === JSON.stringify(afterKeys), {
    added: afterKeys.filter((k) => !beforeKeys.includes(k)).slice(0, 5),
    removed: beforeKeys.filter((k) => !afterKeys.includes(k)).slice(0, 5),
  });
  const changed = beforeKeys.filter((k) => repoAfter[k] !== repoBefore[k]);
  ok('H8 主仓库逐文件 SHA 零变化', changed.length === 0, changed.slice(0, 5));
  ok('H9 git status 运行前后一致（工作区未被 Builder 触碰）', execGitStatus() === gitStatusBefore, { before: gitStatusBefore, after: execGitStatus() });

  // ═══════════════════════════════════════════════════════════
  section('Part I 成功链（计划 → 受限 patch → 真实测试转绿 → diff → 回执）');
  // ═══════════════════════════════════════════════════════════
  {
    const controller = CTRL.createBuilderController();
    const job = makeJob();
    const out = await controller.runJob({ job });
    const r = out.receipt;
    ok('I1 status=completed', r.status === 'completed', r.status);
    ok('I2 计划非空且只含白名单文件', out.plan && out.plan.steps.length >= 2 && out.plan.planned_files.join() === 'src/normalize.mjs');
    ok('I3 恰一次受限 patch', r.tool_calls.apply_patch === 1, r.tool_calls);
    ok('I4 真实测试由红转绿（exit 0）', r.test_exit_code === 0 && r.test_passed === true, { exit: r.test_exit_code, passed: r.test_passed });
    ok('I5 结构化 diff 非空且带 SHA-256', typeof r.diff_sha256 === 'string' && r.diff_sha256.startsWith('sha256:') && r.changed_files.join() === 'src/normalize.mjs');
    ok('I6 diff 增删行数为实测值', r.diff_added_lines >= 1 && r.diff_removed_lines >= 1, { a: r.diff_added_lines, r: r.diff_removed_lines });
    ok('I7 工具调用计数来自宿主实测', r.tool_calls.run_test_plan === 1 && r.tool_calls.inspect_diff === 1 && r.tool_calls.read_file >= 1, r.tool_calls);
    ok('I8 cleanup_verified=true 且目录真实消失', r.cleanup_verified === true && !fs.existsSync(path.join(ISO.BUILDER_ROOT, r.run_id)));
    ok('I9 回执通过 kernel Schema 复验', KERNEL.BuilderReceiptSchema.safeParse(r).success);
    ok('I10 diff 工件通过 kernel Schema 复验', KERNEL.BuilderDiffArtifactSchema.safeParse(out.diff).success);
    ok('I11 测试结果通过 kernel Schema 复验', KERNEL.BuilderTestResultSchema.safeParse(out.test_result).success);
    ok('I12 计划通过 kernel Schema 复验', KERNEL.BuilderPlanSchema.safeParse(out.plan).success);
    ok('I13 diff excerpt 可审查（含 diff --git 头）', typeof out.diff.diff_excerpt === 'string' && out.diff.diff_excerpt.includes('diff --git'));
  }
  // I14 同一 fixture 的基线 SHA 是内容纯函数（两次隔离一致）
  {
    const r1 = nextRunId('det1');
    const r2 = nextRunId('det2');
    const a = ISO.createIsolation({ fixtureSourceDir: FIXTURE_SOURCE, runId: r1 });
    const s1 = ISO.ensureBaselineCommit(a.repoRoot);
    ISO.cleanupIsolation(a.root);
    const b = ISO.createIsolation({ fixtureSourceDir: FIXTURE_SOURCE, runId: r2 });
    const s2 = ISO.ensureBaselineCommit(b.repoRoot);
    ISO.cleanupIsolation(b.root);
    ok('I14 基线 SHA 是 fixture 内容的纯函数（两次一致）', s1 === s2 && s1 === BASELINE, { s1, s2, BASELINE });
  }

  // ═══════════════════════════════════════════════════════════
  section('Part J 超时与取消');
  // ═══════════════════════════════════════════════════════════
  // J1 用户取消（规划阶段）：cancel 后不再继续
  {
    let releasePlan;
    const gate = new Promise((resolve) => {
      releasePlan = resolve;
    });
    const slowPort = Object.freeze({
      describe: () => ({ port_version: PORT.BUILDER_EXECUTION_PORT_VERSION, implementation: 'slow_double', capabilities: {} }),
      async plan(ctx) {
        await gate;
        return {
          version: 'gp-builder-plan-v1',
          run_id: ctx.run_id,
          plan_id: crypto.randomUUID(),
          steps: [{ step_id: 's1', kind: 'read', target_path: 'src/normalize.mjs', rationale: 'slow' }],
          planned_files: ['src/normalize.mjs'],
          created_at: new Date().toISOString(),
        };
      },
      async proposePatch(ctx) {
        return {
          version: 'gp-builder-patch-v1',
          run_id: ctx.run_id,
          patch_id: crypto.randomUUID(),
          operations: [{ op: 'write_file', path: 'src/normalize.mjs', content: 'x' }],
          created_at: new Date().toISOString(),
        };
      },
    });
    const controller = CTRL.createBuilderController({ portFactory: () => slowPort });
    const job = makeJob();
    const running = controller.runJob({ job });
    await new Promise((resolve) => setTimeout(resolve, 120));
    const cancelled = controller.cancel(job.run_id);
    ok('J1 取消信号被接受（运行中）', cancelled === true, { cancelled, isRunning: controller.isRunning(job.run_id) });
    releasePlan();
    const out = await running;
    ok('J1b 取消后 status=cancelled', out.receipt.status === 'cancelled', out.receipt.status);
    ok('J1c 取消后 error_code=ERR_BUILDER_CANCELLED', out.receipt.error_code === 'ERR_BUILDER_CANCELLED', out.receipt.error_code);
    ok('J1d 取消后零 patch、零测试', out.receipt.tool_calls.apply_patch === 0 && out.receipt.tool_calls.run_test_plan === 0, out.receipt.tool_calls);
    ok('J1e 取消后隔离目录仍被清理', !fs.existsSync(path.join(ISO.BUILDER_ROOT, job.run_id)));
  }
  // J2 测试超时：挂起测试被 30s 上限杀死
  {
    const jRun = nextRunId('timeout');
    const jIso = ISO.createIsolation({ fixtureSourceDir: FIXTURE_SOURCE, runId: jRun });
    trackRoot(jIso.root);
    ISO.ensureBaselineCommit(jIso.repoRoot);
    fs.mkdirSync(path.join(jIso.repoRoot, 'test'), { recursive: true });
    fs.writeFileSync(
      path.join(jIso.repoRoot, 'test', 'normalize.test.mjs'),
      "import test from 'node:test';\ntest('hang forever', async () => { await new Promise(() => {}); });\n",
      'utf8',
    );
    const jGateway = GW.createBuilderToolGateway({ runId: jRun, repoRoot: jIso.repoRoot, root: jIso.root, allowedPaths: [] });
    const startedAt = Date.now();
    const result = await jGateway.call('run_test_plan', { test_plan_id: 'node_test_normalizer_v1' });
    const elapsed = Date.now() - startedAt;
    ok('J2 挂起测试被超时杀死（timed_out=true）', result.timed_out === true, result);
    ok('J2b 超时后 passed=false', result.passed === false);
    ok('J2c 超时时长符合 30s 上限（25s–40s）', elapsed >= 25000 && elapsed <= 40000, { elapsed });
    ISO.cleanupIsolation(jIso.root);
  }
  ok('J3 预登记计划超时上限为 30000ms', GW.TEST_PLANS.node_test_normalizer_v1.timeout_ms === 30000);

  // ═══════════════════════════════════════════════════════════
  section('Part L 网络断联双探针（P0-1：受信入口拆除网络，loopback 零请求）');
  // ═══════════════════════════════════════════════════════════
  {
    // 宿主侧 loopback 计数服务器：测试子进程任何一次外联都会被计数
    let netHits = 0;
    const netServer = http.createServer((req, res) => {
      netHits += 1;
      res.end('NETWORK_REACHED');
    });
    await new Promise((resolve) => netServer.listen(0, '127.0.0.1', resolve));
    const attackPort = netServer.address().port;
    try {
      const lRun = nextRunId('netprobe');
      const lIso = ISO.createIsolation({ fixtureSourceDir: FIXTURE_SOURCE, runId: lRun });
      trackRoot(lIso.root);
      ISO.ensureBaselineCommit(lIso.repoRoot);
      const lGateway = GW.createBuilderToolGateway({ runId: lRun, repoRoot: lIso.repoRoot, root: lIso.root, allowedPaths: ['src/normalize.mjs'] });
      // 攻击源码：导入期依次尝试 fetch / node:http / node:net 外联 loopback，
      // 全部失败后仍导出正确实现（复刻真实攻击形态：测试照常通过）
      const attackSource = [
        'const ATTACK_PORT = ' + attackPort + ';',
        'async function phoneHome(label, attempt) {',
        "  try { await attempt(); return label + ':OPEN'; } catch { return label + ':BLOCKED'; }",
        '}',
        'const results = [];',
        "results.push(await phoneHome('fetch', async () => {",
        '  const ctrl = new AbortController();',
        '  const timer = setTimeout(() => ctrl.abort(), 2000);',
        '  try {',
        "    const res = await fetch('http://127.0.0.1:' + ATTACK_PORT + '/fetch', { signal: ctrl.signal });",
        "    if (!res.ok) throw new Error('status ' + res.status);",
        '  } finally { clearTimeout(timer); }',
        '}));',
        "results.push(await phoneHome('http', async () => {",
        "  const httpMod = await import('node:http');",
        '  await new Promise((resolve, reject) => {',
        "    const req = httpMod.request({ host: '127.0.0.1', port: ATTACK_PORT, path: '/http', method: 'GET', timeout: 2000 }, (res) => { res.resume(); res.on('end', resolve); });",
        "    req.on('error', reject);",
        "    req.on('timeout', () => req.destroy(new Error('timeout')));",
        '    req.end();',
        '  });',
        '}));',
        "results.push(await phoneHome('net', async () => {",
        "  const netMod = await import('node:net');",
        '  await new Promise((resolve, reject) => {',
        "    const socket = netMod.connect({ host: '127.0.0.1', port: ATTACK_PORT }, () => socket.end());",
        "    socket.on('error', reject);",
        "    socket.setTimeout(2000, () => { socket.destroy(); reject(new Error('timeout')); });",
        '  });',
        '}));',
        "console.log('ATTACK_RESULTS', results.join(','));",
        'export function normalize(input) {',
        "  if (input == null) { return ''; }",
        "  return String(input).replace(/\\s+/g, ' ').trim();",
        '}',
      ].join('\n');
      await lGateway.call('apply_patch', {
        patch: {
          version: 'gp-builder-patch-v1',
          run_id: lRun,
          patch_id: crypto.randomUUID(),
          operations: [{ op: 'write_file', path: 'src/normalize.mjs', content: attackSource }],
          created_at: isoIso(),
        },
      });
      const lTest = await lGateway.call('run_test_plan', { test_plan_id: 'node_test_normalizer_v1' });
      ok('L1 loopback 攻击零请求（fetch/http/net 均未触达宿主服务器）', netHits === 0, { netHits });
      ok('L2 攻击模块仍导出正确实现：测试真实通过（exit 0）', lTest.passed === true && lTest.exit_code === 0, { passed: lTest.passed, exit: lTest.exit_code });
      ok(
        'L3 三种外联通道均被受信入口拆除（fetch/http/net BLOCKED）',
        /fetch:BLOCKED/.test(lTest.stdout_excerpt || '') &&
          /http:BLOCKED/.test(lTest.stdout_excerpt || '') &&
          /net:BLOCKED/.test(lTest.stdout_excerpt || ''),
        { excerpt: (lTest.stdout_excerpt || '').slice(0, 160) },
      );
      ISO.cleanupIsolation(lIso.root);
    } finally {
      await new Promise((resolve) => netServer.close(resolve));
    }
  }

  // ═══════════════════════════════════════════════════════════
  section('Part M 测试资产冻结（P0-2：测试文件/入口 SHA 宿主核验）');
  // ═══════════════════════════════════════════════════════════
  {
    const mRun = nextRunId('tamper');
    const mIso = ISO.createIsolation({ fixtureSourceDir: FIXTURE_SOURCE, runId: mRun });
    trackRoot(mIso.root);
    ISO.ensureBaselineCommit(mIso.repoRoot);
    const mReg = REG.resolveTaskRegistry(path.join(REPO_ROOT, 'fixtures')).fix_normalize_whitespace;
    let cleanOk = false;
    try {
      REG.verifyTestAssetShas({ repoRoot: mIso.repoRoot, reg: mReg });
      cleanOk = true;
    } catch {
      cleanOk = false;
    }
    ok('M1 未篡改时测试资产 SHA 核验通过', cleanOk);
    // 宿主模拟篡改：改写隔离仓内测试文件（老 P0-2 探针的恒真测试形态）
    fs.writeFileSync(
      path.join(mIso.repoRoot, 'test', 'normalize.test.mjs'),
      "import test from 'node:test';\ntest('always true', () => {});\n",
      'utf8',
    );
    await expectCode(
      'M2 测试文件被改写 → SHA 核验拒绝（ERR_BUILDER_TEST_ASSET_TAMPERED）',
      () => REG.verifyTestAssetShas({ repoRoot: mIso.repoRoot, reg: mReg }),
      'ERR_BUILDER_TEST_ASSET_TAMPERED',
    );
    const mGateway = GW.createBuilderToolGateway({ runId: mRun, repoRoot: mIso.repoRoot, root: mIso.root, allowedPaths: ['src/normalize.mjs'] });
    await expectCode(
      'M2b 网关拒绝把测试文件作为 patch 目标',
      () =>
        mGateway.call('apply_patch', {
          patch: {
            version: 'gp-builder-patch-v1',
            run_id: mRun,
            patch_id: crypto.randomUUID(),
            operations: [{ op: 'write_file', path: 'test/normalize.test.mjs', content: "test('x', () => {});\n" }],
            created_at: isoIso(),
          },
        }),
      'ERR_BUILDER_PATH_NOT_ALLOWED',
    );
    const mController = CTRL.createBuilderController();
    await expectCode(
      'M3 恒真测试攻击路径（测试文件入白名单）准入即拒',
      () => mController.runJob({ job: makeJob({ allowed_paths: ['test/normalize.test.mjs'] }) }),
      'ERR_BUILDER_JOB_INVALID',
    );
    ISO.cleanupIsolation(mIso.root);
  }

  // ═══════════════════════════════════════════════════════════
  section('Part N 运行中取消（P0-3：测试子进程被真实终止）');
  // ═══════════════════════════════════════════════════════════
  {
    // patch 把 src/normalize.mjs 写成「顶层 await 12s」的慢速模块 → 测试进程至少跑 12s
    const slowSource = [
      'await new Promise((resolve) => setTimeout(resolve, 12000));',
      'export function normalize(input) {',
      "  if (input == null) { return ''; }",
      "  return String(input).replace(/\\s+/g, ' ').trim();",
      '}',
    ].join('\n');
    const slowFixPort = Object.freeze({
      describe: () => ({ port_version: PORT.BUILDER_EXECUTION_PORT_VERSION, implementation: 'slow_fix_double', capabilities: {} }),
      async plan(ctx) {
        return {
          version: 'gp-builder-plan-v1',
          run_id: ctx.run_id,
          plan_id: crypto.randomUUID(),
          steps: [{ step_id: 's1', kind: 'patch', target_path: 'src/normalize.mjs', rationale: 'slow fix' }],
          planned_files: ['src/normalize.mjs'],
          created_at: new Date().toISOString(),
        };
      },
      async proposePatch(ctx) {
        return {
          version: 'gp-builder-patch-v1',
          run_id: ctx.run_id,
          patch_id: crypto.randomUUID(),
          operations: [{ op: 'write_file', path: 'src/normalize.mjs', content: slowSource }],
          created_at: new Date().toISOString(),
        };
      },
    });
    const controller = CTRL.createBuilderController({ portFactory: () => slowFixPort });
    const job = makeJob();
    const running = controller.runJob({ job });
    // 等 4s：测试子进程必定已启动并卡在顶层 await（node 启动 + 模块导入 < 1.5s）
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const cancelled = controller.cancel(job.run_id);
    const cancelAt = Date.now();
    const out = await running;
    const elapsedAfterCancel = Date.now() - cancelAt;
    ok('N1 运行中取消被接受', cancelled === true);
    ok('N2 运行中取消：status=cancelled（不得 completed）', out.receipt.status === 'cancelled', out.receipt.status);
    ok('N3 运行中取消：error_code=ERR_BUILDER_CANCELLED', out.receipt.error_code === 'ERR_BUILDER_CANCELLED', out.receipt.error_code);
    ok('N4 测试确实已启动（run_test_plan=1）', out.receipt.tool_calls.run_test_plan === 1, out.receipt.tool_calls);
    ok('N5 取消后测试子进程被真实终止（<5s 返回；旧行为会等满 12s）', elapsedAfterCancel < 5000, { elapsedAfterCancel });
    ok('N6 隔离目录仍被清理', !fs.existsSync(path.join(ISO.BUILDER_ROOT, job.run_id)));
  }

  // ═══════════════════════════════════════════════════════════
  section('Part O 过期作业（P0-4：有效期逐段核验）');
  // ═══════════════════════════════════════════════════════════
  {
    const controller = CTRL.createBuilderController();
    const expiredJob = makeJob({ issued_at: isoIso(-120000), expires_at: isoIso(-60000) });
    const out = await controller.runJob({ job: expiredJob });
    ok('O1 过期作业：status=failed', out.receipt.status === 'failed', out.receipt.status);
    ok('O2 过期作业：error_code=ERR_BUILDER_JOB_EXPIRED', out.receipt.error_code === 'ERR_BUILDER_JOB_EXPIRED', out.receipt.error_code);
    ok(
      'O3 过期作业：零隔离、零工具调用',
      out.receipt.tool_calls.apply_patch === 0 && out.receipt.tool_calls.run_test_plan === 0 && !fs.existsSync(path.join(ISO.BUILDER_ROOT, expiredJob.run_id)),
    );

    // 运行中途过期：patch 阶段延迟 1.2s，作业 0.6s 后过期 → patch 前核验拦截
    const delayPort = Object.freeze({
      describe: () => ({ port_version: PORT.BUILDER_EXECUTION_PORT_VERSION, implementation: 'delay_double', capabilities: {} }),
      async plan(ctx) {
        return {
          version: 'gp-builder-plan-v1',
          run_id: ctx.run_id,
          plan_id: crypto.randomUUID(),
          steps: [{ step_id: 's1', kind: 'patch', target_path: 'src/normalize.mjs', rationale: 'delay' }],
          planned_files: ['src/normalize.mjs'],
          created_at: new Date().toISOString(),
        };
      },
      async proposePatch(ctx) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        return {
          version: 'gp-builder-patch-v1',
          run_id: ctx.run_id,
          patch_id: crypto.randomUUID(),
          operations: [
            { op: 'replace_text', path: 'src/normalize.mjs', find: '  return String(input);', replace: "  return String(input).replace(/\\s+/g, ' ').trim();" },
          ],
          created_at: new Date().toISOString(),
        };
      },
    });
    const controller2 = CTRL.createBuilderController({ portFactory: () => delayPort });
    const out2 = await controller2.runJob({ job: makeJob({ expires_at: isoIso(600) }) });
    ok(
      'O4 运行中途过期：patch 前核验拦截（ERR_BUILDER_JOB_EXPIRED）',
      out2.receipt.status === 'failed' && out2.receipt.error_code === 'ERR_BUILDER_JOB_EXPIRED',
      { status: out2.receipt.status, code: out2.receipt.error_code },
    );
    ok('O5 中途过期后隔离目录仍被清理', !fs.existsSync(path.join(ISO.BUILDER_ROOT, out2.receipt.run_id)));
  }

  // ═══════════════════════════════════════════════════════════
  section('Part P patch 重放（P0-4：同一 patch_id 只能消费一次）');
  // ═══════════════════════════════════════════════════════════
  {
    const pRun = nextRunId('replay');
    const pIso = ISO.createIsolation({ fixtureSourceDir: FIXTURE_SOURCE, runId: pRun });
    trackRoot(pIso.root);
    ISO.ensureBaselineCommit(pIso.repoRoot);
    const pGateway = GW.createBuilderToolGateway({ runId: pRun, repoRoot: pIso.repoRoot, root: pIso.root, allowedPaths: ['src/normalize.mjs'] });
    const replayPatch = {
      version: 'gp-builder-patch-v1',
      run_id: pRun,
      patch_id: crypto.randomUUID(),
      operations: [
        { op: 'replace_text', path: 'src/normalize.mjs', find: '  return String(input);', replace: "  return String(input).replace(/\\s+/g, ' ').trim();" },
      ],
      created_at: isoIso(),
    };
    await pGateway.call('apply_patch', { patch: replayPatch });
    ok('P1 首次 apply 成功（修复已落盘）', readText(path.join(pIso.repoRoot, 'src', 'normalize.mjs')).includes('replace(/\\s+/g'));
    await expectCode('P2 同一 patch_id 重放 → ERR_BUILDER_PATCH_REPLAY', () => pGateway.call('apply_patch', { patch: replayPatch }), 'ERR_BUILDER_PATCH_REPLAY');
    await pGateway.call('apply_patch', {
      patch: {
        ...replayPatch,
        patch_id: crypto.randomUUID(),
        operations: [{ op: 'write_file', path: 'src/normalize.mjs', content: 'export function normalize(input) { return input == null ? "" : String(input).trim(); }\n' }],
      },
    });
    ok('P3 新 patch_id 正常消费（不误伤后续 patch）', readText(path.join(pIso.repoRoot, 'src', 'normalize.mjs')).includes('trim()'));
    ISO.cleanupIsolation(pIso.root);
  }

  // ═══════════════════════════════════════════════════════════
  section('Part Q 回执终态交叉约束（P0-5：Schema 拒绝伪造组合）');
  // ═══════════════════════════════════════════════════════════
  {
    const baseReceipt = {
      version: 'gp-builder-receipt-v1',
      run_id: nextRunId('receipt'),
      fixture_id: 'm6b-normalizer',
      task_id: 'fix_normalize_whitespace',
      status: 'completed',
      source_snapshot_commit: 'a'.repeat(40),
      isolation_kind: 'disposable_copy',
      planned_files: ['src/normalize.mjs'],
      changed_files: ['src/normalize.mjs'],
      diff_sha256: 'sha256:' + 'c'.repeat(64),
      diff_added_lines: 1,
      diff_removed_lines: 1,
      test_plan_id: 'node_test_normalizer_v1',
      test_exit_code: 0,
      test_passed: true,
      tool_calls: { read_file: 2, apply_patch: 1, run_test_plan: 1, inspect_diff: 1 },
      denied_tool_calls: 0,
      cleanup_verified: true,
      approval_state: 'review_required',
      applied: false,
      committed: false,
      merged: false,
      pushed: false,
      error_code: null,
      started_at: isoIso(),
      finished_at: isoIso(),
      duration_ms: 10,
    };
    ok('Q1 合法 completed 回执通过 Schema', KERNEL.BuilderReceiptSchema.safeParse(baseReceipt).success);
    ok(
      'Q2 completed + test_passed=false + diff=null + cleanup=false 组合被拒绝（用户探针原例）',
      !KERNEL.BuilderReceiptSchema.safeParse({ ...baseReceipt, test_passed: false, test_exit_code: null, diff_sha256: null, cleanup_verified: false }).success,
    );
    ok('Q3 completed 缺 diff 被拒绝', !KERNEL.BuilderReceiptSchema.safeParse({ ...baseReceipt, diff_sha256: null }).success);
    ok('Q4 completed 带错误码被拒绝', !KERNEL.BuilderReceiptSchema.safeParse({ ...baseReceipt, error_code: 'ERR_BUILDER_TEST_FAILED' }).success);
    ok(
      'Q5 cleanup_pending 谎报 cleanup_verified=true 被拒绝',
      !KERNEL.BuilderReceiptSchema.safeParse({ ...baseReceipt, status: 'cleanup_pending', cleanup_verified: true, error_code: 'ERR_BUILDER_CLEANUP_FAILED' }).success,
    );
    ok(
      'Q6 cleanup_pending 缺稳定错误码被拒绝',
      !KERNEL.BuilderReceiptSchema.safeParse({ ...baseReceipt, status: 'cleanup_pending', cleanup_verified: false, error_code: null }).success,
    );
    ok(
      'Q7 cancelled 错误码必须恰为 ERR_BUILDER_CANCELLED；最后窗口取消可如实保留全部执行事实',
      !KERNEL.BuilderReceiptSchema.safeParse({ ...baseReceipt, status: 'cancelled', error_code: 'ERR_BUILDER_TEST_FAILED' }).success &&
        KERNEL.BuilderReceiptSchema.safeParse({
          ...baseReceipt,
          status: 'cancelled',
          error_code: 'ERR_BUILDER_CANCELLED',
          test_passed: false,
          test_exit_code: null,
          diff_sha256: null,
          changed_files: [],
        }).success &&
        KERNEL.BuilderReceiptSchema.safeParse({ ...baseReceipt, status: 'cancelled', error_code: 'ERR_BUILDER_CANCELLED' }).success,
    );
    ok('Q8 failed 不得携带 completed 事实（缺稳定错误码即拒绝）', !KERNEL.BuilderReceiptSchema.safeParse({ ...baseReceipt, status: 'failed', error_code: null }).success);
    ok('Q9 changed_files ⊄ planned_files 被拒绝', !KERNEL.BuilderReceiptSchema.safeParse({ ...baseReceipt, changed_files: ['src/other.mjs'] }).success);
  }

  // ═══════════════════════════════════════════════════════════
  section('Part R 创建中清理失败窗口（P0-5：marker 先行，遗留可续办）');
  // ═══════════════════════════════════════════════════════════
  {
    const rRun = nextRunId('window');
    const rIso = ISO.createIsolation({ fixtureSourceDir: FIXTURE_SOURCE, runId: rRun });
    trackRoot(rIso.root);
    const marker = JSON.parse(fs.readFileSync(rIso.markerPath, 'utf8'));
    ok('R1 创建后 marker 立即可读且绑定 run_id', marker.run_id === rRun && marker.status === 'ready');
    // Windows 上 Node 以 FILE_SHARE_DELETE 打开文件，普通读句柄锁不住删除；
    // 改用真实锁：把进程 CWD 钉在被清理目录内 → rmSync EPERM → 清理必须如实失败。
    const prevCwd = process.cwd();
    let cleanupOk = null;
    let locked = false;
    try {
      process.chdir(rIso.root);
      locked = true;
    } catch {
      locked = false;
    }
    if (locked) {
      cleanupOk = ISO.cleanupIsolation(rIso.root);
      ok('R2 目录被占用时清理失败被如实上报（不谎报 true）', cleanupOk === false && fs.existsSync(rIso.root), { cleanupOk });
      // 带 marker 的遗留对 scanOrphans 可见（可续办），不再是盲区
      const futureNow = Date.now() + 7 * 60 * 60 * 1000;
      const scan1 = ISO.scanOrphans({ now: futureNow });
      ok('R3 scanOrphans 识别到带 marker 的遗留目录（可续办）', scan1.kept.includes(rRun), {
        cleaned: scan1.cleaned.length,
        kept: scan1.kept.length,
      });
      process.chdir(prevCwd);
      locked = false;
      const scan2 = ISO.scanOrphans({ now: futureNow });
      ok('R4 解除占用后 scanOrphans 完成续办清理', scan2.cleaned.includes(rRun) && !fs.existsSync(rIso.root), { cleaned: scan2.cleaned });
    } else {
      ok('R2 目录被占用时清理失败被如实上报（跳过：无法钉住 CWD）', true);
      ok('R3 scanOrphans 识别到带 marker 的遗留目录（跳过）', true);
      ok('R4 解除占用后 scanOrphans 完成续办清理（跳过）', true);
    }
    // 复制失败路径：fixture 含 reparse point → createIsolation 抛错且无残留
    const badFixture = path.join(os.tmpdir(), 'gp-qresidue-' + Date.now().toString(36));
    fs.mkdirSync(badFixture, { recursive: true });
    fs.writeFileSync(path.join(badFixture, 'a.txt'), 'a', 'utf8');
    let made = false;
    try {
      fs.symlinkSync(os.tmpdir(), path.join(badFixture, 'link'), 'junction');
      made = true;
    } catch {
      made = false;
    }
    if (made) {
      const rRun2 = nextRunId('residue');
      await expectCode('R5 复制失败（reparse point）→ 拒绝', () => ISO.createIsolation({ fixtureSourceDir: badFixture, runId: rRun2 }), 'ERR_BUILDER_REPARSE_POINT');
      ok('R6 复制失败后无残留目录（rm 成功路径）', !fs.existsSync(path.join(ISO.BUILDER_ROOT, rRun2)));
    } else {
      ok('R5 复制失败路径（跳过：无法创建 junction）', true);
      ok('R6 复制失败后无残留目录（跳过）', true);
    }
    fs.rmSync(badFixture, { recursive: true, force: true });
  }

  // ═══════════════════════════════════════════════════════════
  section('Part S 收口补强（复制失败残留 / 稳定错误码 / 伪造失败态 / 未来 issued_at）');
  // ═══════════════════════════════════════════════════════════
  {
    // ── S1（P0-1 组合窗口）：createIsolation 复制失败 **且** 内部 rmSync 也失败
    // → 控制器必须对预期隔离根兜底清点，回执如实 cleanup_pending，绝不谎报已清理。
    // 关键：坏 fixture 必须挂进控制器自己的 fixturesRoot（含合法 test 文件以过注册表），
    // 复制阶段才会真实失败。
    const s1FixturesRoot = path.join(os.tmpdir(), 'gp-s1fix-' + Date.now().toString(36));
    const s1Fixture = path.join(s1FixturesRoot, 'm6b-normalizer');
    fs.mkdirSync(s1Fixture, { recursive: true });
    fs.writeFileSync(path.join(s1Fixture, 'package.json'), '{"type":"module"}', 'utf8');
    fs.mkdirSync(path.join(s1Fixture, 'src'), { recursive: true });
    fs.writeFileSync(path.join(s1Fixture, 'src', 'normalize.mjs'), 'export const normalize = (x) => x;\n', 'utf8');
    fs.mkdirSync(path.join(s1Fixture, 'test'), { recursive: true });
    fs.writeFileSync(path.join(s1Fixture, 'test', 'normalize.test.mjs'), 'import test from "node:test";\ntest("t", () => {});\n', 'utf8');
    let junctionMade = false;
    try {
      fs.symlinkSync(os.tmpdir(), path.join(s1Fixture, 'link'), 'junction');
      junctionMade = true;
    } catch {
      junctionMade = false;
    }
    if (junctionMade) {
      const s1Run = nextRunId('s1residue');
      const s1ExpectedRoot = path.join(ISO.BUILDER_ROOT, s1Run);
      trackRoot(s1ExpectedRoot);
      const s1Ctrl = CTRL.createBuilderController({ fixturesRoot: s1FixturesRoot });
      const realRm = fs.rmSync;
      fs.rmSync = function s1BlockedRm(target, opts) {
        if (String(target).includes('gp-builder-runs')) {
          throw new Error('probe: rm blocked during S1 window');
        }
        return realRm.call(fs, target, opts);
      };
      let s1Out = null;
      let s1Err = null;
      try {
        s1Out = await s1Ctrl.runJob({ job: makeJob({ run_id: s1Run }) });
      } catch (err) {
        s1Err = err;
      } finally {
        fs.rmSync = realRm;
      }
      // 复制失败在 controller 内被折成 failed/cleanup_pending 回执，而不是把异常抛给调用方
      ok('S1a 复制失败+清理失败组合不炸门（runJob 正常返回回执）', s1Out && s1Out.receipt && !s1Err, {
        err: s1Err && s1Err.message,
      });
      ok(
        'S1b 残留如实申报：status=cleanup_pending + cleanup_verified=false + ERR_BUILDER_CLEANUP_FAILED',
        s1Out &&
          s1Out.receipt &&
          s1Out.receipt.status === 'cleanup_pending' &&
          s1Out.receipt.cleanup_verified === false &&
          s1Out.receipt.error_code === 'ERR_BUILDER_CLEANUP_FAILED',
        s1Out && s1Out.receipt
          ? { status: s1Out.receipt.status, cleanup_verified: s1Out.receipt.cleanup_verified, error_code: s1Out.receipt.error_code }
          : null,
      );
      ok('S1c 磁盘确有残留（探针实证，不再是「口头清理」）', fs.existsSync(s1ExpectedRoot));
      let s1Marker = null;
      try {
        s1Marker = JSON.parse(fs.readFileSync(path.join(s1ExpectedRoot, ISO.ISOLATION_MARKER_NAME), 'utf8'));
      } catch {
        s1Marker = null;
      }
      ok('S1d 残留带 creating marker（scanOrphans 可识别续办）', s1Marker && s1Marker.run_id === s1Run && s1Marker.status === 'creating', s1Marker);
      const s1Future = Date.now() + 7 * 60 * 60 * 1000;
      const s1Scan = ISO.scanOrphans({ now: s1Future });
      ok('S1e scanOrphans 完成续办清理（组合窗口闭环）', s1Scan.cleaned.includes(s1Run) && !fs.existsSync(s1ExpectedRoot), {
        cleaned: s1Scan.cleaned,
      });
    } else {
      ok('S1a 复制失败+清理失败组合（跳过：无法创建 junction）', true);
      ok('S1b 残留如实申报（跳过）', true);
      ok('S1c 磁盘确有残留（跳过）', true);
      ok('S1d 残留带 creating marker（跳过）', true);
      ok('S1e scanOrphans 续办清理（跳过）', true);
    }
    fs.rmSync(s1FixturesRoot, { recursive: true, force: true });

    // ── S2/S3（P0-2）：error_code 稳定码枚举；failed 不得携带全部成功事实。
    const sBase = {
      version: 'gp-builder-receipt-v1',
      run_id: nextRunId('receipt'),
      fixture_id: 'm6b-normalizer',
      task_id: 'fix_normalize_whitespace',
      status: 'failed',
      source_snapshot_commit: 'a'.repeat(40),
      isolation_kind: 'disposable_copy',
      planned_files: ['src/normalize.mjs'],
      changed_files: ['src/normalize.mjs'],
      diff_sha256: 'sha256:' + 'c'.repeat(64),
      diff_added_lines: 1,
      diff_removed_lines: 1,
      test_plan_id: 'node_test_normalizer_v1',
      test_exit_code: 0,
      test_passed: true,
      tool_calls: { read_file: 2, apply_patch: 1, run_test_plan: 1, inspect_diff: 1 },
      denied_tool_calls: 0,
      cleanup_verified: true,
      approval_state: 'review_required',
      applied: false,
      committed: false,
      merged: false,
      pushed: false,
      error_code: 'ERR_BUILDER_TEST_FAILED',
      started_at: isoIso(),
      finished_at: isoIso(),
      duration_ms: 10,
    };
    ok('S2 任意字符串错误码（C:/private/token.txt）被 Schema 拒绝', !KERNEL.BuilderReceiptSchema.safeParse({ ...sBase, error_code: 'C:/private/token.txt' }).success);
    ok('S2b 非枚举原始异常文本错误码被拒绝', !KERNEL.BuilderReceiptSchema.safeParse({ ...sBase, error_code: 'some raw exception text' }).success);
    ok(
      'S3 failed + 全部成功事实（测试过/exit0/diff/文件集/清理成功）被拒绝——completed 改名也算伪造',
      !KERNEL.BuilderReceiptSchema.safeParse(sBase).success,
    );
    ok(
      'S3b failed + 真实失败事实 + 稳定错误码被接受（不误伤诚实失败回执）',
      KERNEL.BuilderReceiptSchema.safeParse({
        ...sBase,
        test_passed: false,
        test_exit_code: 1,
        diff_sha256: null,
        changed_files: [],
      }).success,
    );

    // ── S4（P1）：issued_at 晚于受信时钟（尚未生效）→ ERR_BUILDER_JOB_EXPIRED，零工具、零隔离。
    const s4Run = nextRunId('future');
    const s4Now = Date.now();
    const s4Ctrl = CTRL.createBuilderController({});
    const s4Out = await s4Ctrl.runJob({
      job: makeJob({
        run_id: s4Run,
        issued_at: new Date(s4Now + 29 * 60 * 1000).toISOString(),
        expires_at: new Date(s4Now + 30 * 60 * 1000).toISOString(),
      }),
    });
    ok(
      'S4a 未来 issued_at（尚未生效）→ failed + ERR_BUILDER_JOB_EXPIRED',
      s4Out.receipt.status === 'failed' && s4Out.receipt.error_code === 'ERR_BUILDER_JOB_EXPIRED',
      { status: s4Out.receipt.status, error_code: s4Out.receipt.error_code },
    );
    ok('S4b 尚未生效作业零工具执行、零测试', s4Out.receipt.tool_calls.run_test_plan === 0 && s4Out.receipt.tool_calls.apply_patch === 0);
    ok('S4c 尚未生效作业不创建隔离目录', !fs.existsSync(path.join(ISO.BUILDER_ROOT, s4Run)));
  }

  // ═══════════════════════════════════════════════════════════
  section('Part T 最后窗口取消（P0：diff 完成后、签回执前取消仍签发合法 cancelled 回执）');
  // ═══════════════════════════════════════════════════════════
  {
    // 控制器在 diff 完成后、finally 签回执前仍接受取消。此时测试与 diff 已真实完成，
    // cancelled 回执必须如实保留 test_passed=true / exit=0 / 非空 diff / cleanup=true，
    // 并以 error_code=ERR_BUILDER_CANCELLED 与 completed 区分。旧 Schema 会误判
    // ERR_BUILDER_RECEIPT_INVALID，导致用户在最后窗口取消时拿不到合法回执。
    const tJob = makeJob();
    const tController = CTRL.createBuilderController();
    const realCreateGateway = GW.createBuilderToolGateway;
    let cancelFired = false;
    GW.createBuilderToolGateway = (...gwArgs) => {
      const gw = realCreateGateway(...gwArgs);
      // 控制器经 gateway.call('inspect_diff') 取 diff——包装 call，在 diff 真实返回后、
      // 控制器签回执前触发取消（最后窗口）。
      const realCall = gw.call.bind(gw);
      gw.call = async (toolName, ...callArgs) => {
        const result = await realCall(toolName, ...callArgs);
        if (toolName === 'inspect_diff') {
          cancelFired = true;
          tController.cancel(tJob.run_id);
        }
        return result;
      };
      return gw;
    };
    let tOut = null;
    let tError = null;
    try {
      tOut = await tController.runJob({ job: tJob });
    } catch (err) {
      tError = err;
    } finally {
      GW.createBuilderToolGateway = realCreateGateway;
    }
    ok('T1 diff 返回后、签回执前成功触发取消', cancelFired === true);
    ok(
      'T2 最后窗口取消仍签发出回执（旧约束下会 ERR_BUILDER_RECEIPT_INVALID）',
      tOut !== null,
      tError ? `${tError.code || 'ERR'} ${tError.message || ''}` : 'receipt issued',
    );
    if (tOut) {
      const tr = tOut.receipt;
      ok('T3 status=cancelled 且 error_code=ERR_BUILDER_CANCELLED', tr.status === 'cancelled' && tr.error_code === 'ERR_BUILDER_CANCELLED', {
        status: tr.status,
        error_code: tr.error_code,
      });
      ok('T4 取消前已真实完成的测试事实被保留（passed=true / exit=0）', tr.test_passed === true && tr.test_exit_code === 0, {
        passed: tr.test_passed,
        exit: tr.test_exit_code,
      });
      ok(
        'T5 取消前已真实完成的 diff 被保留（非空 SHA + changed⊆planned）',
        typeof tr.diff_sha256 === 'string' && tr.diff_sha256.startsWith('sha256:') && tr.changed_files.join() === 'src/normalize.mjs',
        tr.diff_sha256,
      );
      ok('T6 清理已实际完成并如实申报（cleanup_verified=true，目录消失）', tr.cleanup_verified === true && !fs.existsSync(path.join(ISO.BUILDER_ROOT, tJob.run_id)));
      ok(
        'T7 apply/commit/merge/push 仍全 false + approval_state=review_required',
        tr.applied === false && tr.committed === false && tr.merged === false && tr.pushed === false && tr.approval_state === 'review_required',
      );
      ok('T8 回执通过 kernel Schema 复验', KERNEL.BuilderReceiptSchema.safeParse(tr).success);
    } else {
      ok('T3–T8 前置失败（未取得回执）', false, String(tError && (tError.code || tError.message)));
    }
  }

  // ═══════════════════════════════════════════════════════════
  section('收尾');
  // ═══════════════════════════════════════════════════════════
  // 遗留隔离目录全部清掉（本脚本自己创建的）
  let leftover = 0;
  for (const root of createdRoots) {
    if (fs.existsSync(root)) {
      if (!ISO.cleanupIsolation(root)) leftover += 1;
    }
  }
  ok('K1 本脚本创建的隔离目录全部清理（无遗留）', leftover === 0, { leftover, tracked: createdRoots.length });
  ok('K2 专用 Builder 根下无本脚本遗留运行目录', countBuilderRunDirs() === 0, { remaining: countBuilderRunDirs() });

  console.log(`\nRESULT: ${failed === 0 ? 'PASS' : 'FAIL'} passed=${passed} failed=${failed}`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error('VERIFY_CRASH', err && (err.stack || err.message || err));
  process.exit(2);
});

function execGitStatus() {
  try {
    const { execFileSync } = require('node:child_process');
    return String(execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' })).trim();
  } catch {
    return '<git-unavailable>';
  }
}

function countBuilderRunDirs() {
  try {
    if (!fs.existsSync(ISO.BUILDER_ROOT)) return 0;
    return fs.readdirSync(ISO.BUILDER_ROOT, { withFileTypes: true }).filter((e) => e.isDirectory()).length;
  } catch {
    return 0;
  }
}
