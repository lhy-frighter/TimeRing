#!/usr/bin/env node
'use strict';

/**
 * M6B-2 · 真实 Agent Builder Worker 纵切验证门。
 *
 * 证明：真实 Pi 编排循环（确定性模型双）能被关进 M6B-1 的边界内完成受控修复：
 * Worker 只能 read_file / emit_builder_plan / emit_builder_patch；
 * 宿主独占 patch 应用、真实测试、diff、Receipt 与清理。
 *
 * 口径：真实 Pi 编排循环 + 确定性模型双，不是真实模型生成。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const REPO_ROOT = path.resolve(__dirname, '..');

const KERNEL = require(path.join(REPO_ROOT, 'electron/vendor/kernel-main.cjs'));
const CTRL = require(path.join(REPO_ROOT, 'electron/lib/builder/builder-controller.cjs'));
const ISO = require(path.join(REPO_ROOT, 'electron/lib/builder/builder-isolation.cjs'));
const GW = require(path.join(REPO_ROOT, 'electron/lib/builder/builder-tool-gateway.cjs'));
const PBPORT = require(path.join(REPO_ROOT, 'electron/lib/builder/pi-builder-port.cjs'));
const HOSTM = require(path.join(REPO_ROOT, 'electron/lib/builder/pi-builder-worker-host.cjs'));
const BROKERM = require(path.join(REPO_ROOT, 'electron/lib/builder/builder-run-broker.cjs'));
const PROTO = require(path.join(REPO_ROOT, 'electron/lib/builder/agent-builder-protocol.cjs'));
const REG = require(path.join(REPO_ROOT, 'electron/lib/builder/builder-task-registry.cjs'));
const RECORDSM = require(path.join(REPO_ROOT, 'electron/lib/builder/builder-run-records.cjs'));

const FIXTURE = path.join(REPO_ROOT, 'fixtures', 'm6b-normalizer');
const BUILDER_ROOT = path.join(os.tmpdir(), 'gp-builder-runs');

// ---------------------------------------------------------------------------
// TAP 风格输出
// ---------------------------------------------------------------------------

let passCount = 0;
let failCount = 0;
const failures = [];
let currentSection = 'prologue';

function section(title) {
  currentSection = title;
  console.log(`\n## ${title}`);
}

function ok(name, cond, extra) {
  if (cond) {
    passCount += 1;
    console.log(`ok - ${name}`);
  } else {
    failCount += 1;
    const detail = extra === undefined ? '' : ` :: ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`;
    console.log(`not ok - ${name}${detail}`);
    failures.push(`${currentSection} / ${name}${detail}`);
  }
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  ok(name, a === b, `actual=${a} expected=${b}`);
}

async function expectCode(name, fn, code) {
  try {
    await fn();
    ok(name, false, `expected rejection with ${code}, got success`);
  } catch (err) {
    ok(name, !!err && err.code === code, `code=${err && err.code} message=${err && err.message}`);
  }
}

function readText(relative) {
  return fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');
}

function sha256File(file) {
  return require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

let seqCounter = 0;
function nextRunId(tag) {
  seqCounter += 1;
  return `m6b2-${tag}-${Date.now().toString(36)}-${seqCounter}`;
}

function isoIso(offsetMs) {
  return new Date(Date.now() + offsetMs).toISOString();
}

// ---------------------------------------------------------------------------
// 作业构造（与 M6B-1 注册表一致：allowed_paths 必须逐项全等）
// ---------------------------------------------------------------------------

let BASELINE = null;

function makeJob(over = {}) {
  const now = Date.now();
  return {
    version: 'gp-builder-job-v1',
    run_id: nextRunId('job'),
    fixture_id: 'm6b-normalizer',
    task_id: 'fix_normalize_whitespace',
    source_snapshot_commit: BASELINE,
    isolation_kind: 'disposable_copy',
    allowed_paths: ['src/normalize.mjs'],
    test_plan_id: 'node_test_normalizer_v1',
    issued_at: new Date(now).toISOString(),
    expires_at: new Date(now + 10 * 60 * 1000).toISOString(),
    ...over,
  };
}

// ---------------------------------------------------------------------------
// 直连 Worker 会话（不经控制器；真实 spawn 真实 Pi 循环）
// ---------------------------------------------------------------------------

function defaultReadFile(relativePath) {
  if (!['src/normalize.mjs'].includes(relativePath)) {
    const err = new Error(`path "${relativePath}" is not in the ticket allowlist`);
    err.code = 'ERR_BUILDER_PATH_NOT_ALLOWED';
    throw err;
  }
  return fs.readFileSync(path.join(FIXTURE, relativePath), 'utf8');
}

function makeDirectRig({ spawnImpl } = {}) {
  const broker = BROKERM.createBuilderRunBroker({ now: () => new Date() });
  const host = HOSTM.createPiBuilderWorkerHost({ now: () => new Date(), broker, spawnImpl });
  const issue = ({ job, tool_allowlist, commitment, ttl_ms = 60_000 }) => broker.issue({
    run_id: job.run_id,
    job,
    worker_engine_commitment: commitment || host.computeLocalWorkerEngineCommitment(),
    tool_allowlist: tool_allowlist === undefined ? [...KERNEL.BUILDER_WORKER_TOOL_NAMES] : tool_allowlist,
    ttl_ms,
  });
  return { broker, host, issue };
}

async function runDirect({ mode = 'normal', job, readFile, timeoutMs = 30_000, tool_allowlist, commitment, ttl_ms, spawnImpl } = {}) {
  const rig = makeDirectRig({ spawnImpl });
  const actualJob = job || makeJob();
  const ticket = rig.issue({ job: actualJob, tool_allowlist, commitment, ttl_ms });
  // 宿主侧读调用计数：证明空白名单下宿主帧入口零读取。
  let hostReadCalls = 0;
  const countingReadFile = async (relativePath) => {
    hostReadCalls += 1;
    return (readFile || defaultReadFile)(relativePath);
  };
  const session = rig.host.runSession({
    ticket,
    job: actualJob,
    mode,
    readFile: countingReadFile,
    timeoutMs,
  });
  session.planPromise.catch(() => {});
  session.patchPromise.catch(() => {});
  session.promise.catch(() => {});
  let done = null;
  let doneErr = null;
  try {
    done = await session.donePromise;
  } catch (err) {
    doneErr = err;
  }
  return { rig, ticket, session, done, doneErr, hostReadCalls: () => hostReadCalls };
}

// ---------------------------------------------------------------------------
// 控制器纵切（真实隔离副本 + 真实测试 + 真实 diff）
// ---------------------------------------------------------------------------

function makeControllerRig({ mode = 'normal', sessionTimeoutMs, ticketTtlMs, onSession, workerHost, broker, now, recordStore } = {}) {
  let currentJob = null;
  const sessions = [];
  // M6B-3：每个 rig 自带一次性运行记录目录——控制器默认落盘运行记录，
  // 测试运行不污染共享 tmpdir 记录域；显式传入 recordStore 时以传入为准。
  const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m6b3-records-'));
  scriptCreatedRecordDirs.add(recordsDir);
  const store = recordStore || RECORDSM.createBuilderRunRecordStore({ recordsDir });
  const controller = CTRL.createBuilderController({
    ...(now ? { now } : {}),
    recordStore: store,
    portFactory: (opts) => PBPORT.createPiBuilderPort({
      ...opts,
      mode,
      sessionTimeoutMs,
      ticketTtlMs,
      jobProvider: () => currentJob,
      workerHost,
      broker,
      onSession: (session) => {
        sessions.push(session);
        if (onSession) onSession(session);
      },
    }),
  });
  return {
    controller,
    sessions,
    recordsDir,
    recordStore: store,
    run(job) {
      currentJob = job;
      return controller.runJob({ job });
    },
  };
}

// 脚本亲自创建的运行记录目录（rig 级 mkdtemp）——收尾统一清走。
const scriptCreatedRecordDirs = new Set();
function cleanScriptCreatedRecordDirs() {
  for (const dir of scriptCreatedRecordDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* 尽力而为 */
    }
  }
}

// ---------------------------------------------------------------------------
// 工作区零写入证据
// ---------------------------------------------------------------------------

function execGitStatus() {
  const { execFileSync } = require('node:child_process');
  return execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' });
}

// 只清理脚本亲自创建并记录的 Worker 临时目录——不按「共享临时目录前后差集」推断，
// 并发运行的其他进程/会话创建的目录绝不动。挂钩 fs.mkdtempSync（宿主与脚本共享
// 同一 node:fs 模块实例），凡 gp-builder-worker-* 前缀的目录创建即记录。
const scriptCreatedWorkerDirs = new Set();
const origMkdtempSync = fs.mkdtempSync;
fs.mkdtempSync = function recordingMkdtempSync(prefix, options) {
  const dir = origMkdtempSync.call(fs, prefix, options);
  if (String(prefix).includes('gp-builder-worker-')) scriptCreatedWorkerDirs.add(dir);
  return dir;
};

function scriptCreatedWorkerDirResidue() {
  return [...scriptCreatedWorkerDirs].filter((dir) => {
    try {
      return fs.existsSync(dir);
    } catch {
      return false;
    }
  });
}

function cleanScriptCreatedWorkerDirs() {
  for (const dir of scriptCreatedWorkerDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* 尽力而为 */
    }
  }
}

// 隔离根同理：E4 只统计脚本亲自创建并记录的隔离根——并发运行或历史崩溃
// 遗留在共享 gp-builder-runs 根里的其他目录，一律不算作本次运行的残留。
const scriptCreatedIsolationRoots = new Set();
const origCreateIsolation = ISO.createIsolation;
ISO.createIsolation = function recordingCreateIsolation(opts) {
  const iso = origCreateIsolation.call(ISO, opts);
  if (iso && iso.root) scriptCreatedIsolationRoots.add(iso.root);
  return iso;
};

function scriptCreatedIsolationResidue() {
  return [...scriptCreatedIsolationRoots].filter((dir) => {
    try {
      return fs.existsSync(dir);
    } catch {
      return false;
    }
  });
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  console.log('# M6B-2 agent builder verification');

  // 预热：计算 fixture 基线提交。
  const probe = ISO.createIsolation({ fixtureSourceDir: FIXTURE, runId: nextRunId('warmup') });
  BASELINE = ISO.ensureBaselineCommit(probe.repoRoot);
  ISO.cleanupIsolation(probe.root);

  const repoBefore = ISO.snapshotTreeHashes(REPO_ROOT, { ignoreDirs: ['.git', 'node_modules'] });
  const gitBefore = execGitStatus();

  // ------------------------------------------------------------------
  section('A 静态边界门');
  // ------------------------------------------------------------------

  const entryText = readText('electron/lib/builder/pi-builder-worker-entry.cjs');
  ok('A1 worker 入口先拆网再加载引擎', /removeNetworkCapabilities\(\)/.test(entryText) && /TEARDOWN_PLAN/.test(entryText));
  ok('A2 worker 入口拆除 socket binding', /tcp_wrap/.test(entryText) && /udp_wrap/.test(entryText) && /channel_wrap/.test(entryText));
  ok('A3 worker 入口不直接持有 fs/child_process/worker_threads', !/require\('node:(fs|child_process|worker_threads)'\)/.test(entryText));
  ok('A4 worker 入口保留 net.Socket 构造器（只拆连接面）', /net\.Socket\.prototype, 'connect'/.test(entryText) || /net\.Socket\.prototype,\s*'connect'/.test(entryText));

  const hostText = readText('electron/lib/builder/pi-builder-worker-host.cjs');
  ok('A5 Worker 以 --permission + 受限只读白名单 spawn', /'--permission'/.test(hostText) && /--allow-fs-read=\$\{NODE_MODULES_DIR\}/.test(hostText));
  ok('A6 Worker 无任意写授权（仅临时目录由 cwd 承载）', !/allow-fs-write=\$\{REPO_ROOT\}/.test(hostText) && !/--allow-child-process/.test(hostText) && !/--allow-worker/.test(hostText));
  ok('A7 宿主不采信 Worker 自报结果（strict frame schema）', /BuilderWorkerFrameSchema/.test(hostText) && /ERR_BUILDER_WORKER_PROTOCOL_VIOLATION/.test(hostText));
  ok('A8 取消走 SIGKILL + 宽限监督', /SIGKILL/.test(hostText) && /TERMINATION_PENDING/.test(hostText));

  const portText = readText('electron/lib/builder/pi-builder-port.cjs');
  ok('A9 端口收割 Worker 结局（donePromise）', /await s\.donePromise/.test(portText));
  ok('A10 端口签发一次性运行票据', /\.issue\(\{/.test(portText) && /ttl_ms/.test(portText) && /computeLocalWorkerEngineCommitment/.test(portText));

  const protoText = readText('electron/lib/builder/agent-builder-protocol.cjs');
  ok('A11 帧协议 strict + 递增序号校验', /createSeqValidator/.test(protoText) && /discriminatedUnion/.test(protoText));
  const protoCode = protoText.split('\n').filter((line) => !/^\s*(\*|\/\/)/.test(line)).join('\n');
  ok('A12 result 帧无 test/diff/cleanup 自报字段', !/test_passed/.test(protoCode) && !/diff_sha256/.test(protoCode) && !/cleanup_verified/.test(protoCode));

  const brokerText = readText('electron/lib/builder/builder-run-broker.cjs');
  ok('A13 票据一次性消费 + 作废语义', /ERR_BUILDER_TICKET_ALREADY_CONSUMED/.test(brokerText) && /voidTicket/.test(brokerText));

  ok('A14 kernel 暴露票据契约', typeof KERNEL.BUILDER_RUN_TICKET_VERSION === 'string' && typeof KERNEL.computeBuilderJobCommitment === 'function');
  eq('A15 Worker 工具白名单恰为三种', [...KERNEL.BUILDER_WORKER_TOOL_NAMES], ['read_file', 'emit_builder_plan', 'emit_builder_patch']);

  const piWorkerText = readText('electron/lib/agent/pi-worker-entry.cjs');
  ok('A16 M6A 普通 Agent Worker 工具面未被本片改动', /permission_probe/.test(piWorkerText));

  const controllerText = readText('electron/lib/builder/builder-controller.cjs');
  ok('A17 宿主帧入口逐帧复核三工具白名单', /toolAllowlist\.has\(requestedTool\)/.test(hostText) && /host tool allowlist violation/.test(hostText));
  ok('A18 端口交付补丁前核验终态四项', /outcome\.run_id !== ctx\.run_id/.test(portText) && /status !== 'completed'/.test(portText) && /outcome\.exit_code !== 0/.test(portText) && /outcome\.temp_dir_cleaned !== true/.test(portText));
  ok('A19 donePromise 等协议流与子进程双结束', /streamDone/.test(hostText) && /exitSeen/.test(hostText) && /settleExit/.test(hostText));
  ok('A20 正式取消入口贯通到 Worker 会话', /cancelSession/.test(controllerText) && /cancel\(reason\)/.test(portText) && /TERMINATION_PENDING/.test(hostText));
  ok('A21 超时与取消共用同一套有界终止流程', (hostText.split('enforceBoundedTermination').length - 1) >= 3 && /ERR_BUILDER_WORKER_TERMINATION_PENDING/.test(hostText));
  ok('A22 result 为真正终帧且流错误先记录再判定', /frame after terminal result frame/.test(hostText) && /resultSeen = true/.test(hostText) && /streamError = streamError \|\|/.test(hostText));

  // M6B-3 静态门：运行记录平面（单一 owner / 确定性 id / 单时钟 / 写点豁免登记）。
  ok('A23 kernel 暴露运行记录契约', typeof KERNEL.BUILDER_RUN_RECORD_VERSION === 'string' && typeof KERNEL.computeBuilderRunRecordId === 'function' && typeof KERNEL.buildBuilderRunRecord === 'function' && typeof KERNEL.projectBuilderRunRecordView === 'function');
  const runRecordKernelText = readText('packages/kernel/src/services/builder-run-record.ts');
  ok('A24 record_id 派生不含时钟与随机数', !/Date\.now/.test(runRecordKernelText) && !/randomUUID|randomBytes/.test(runRecordKernelText) && /computeBuilderRunRecordId/.test(runRecordKernelText));
  ok('A25 控制器接线运行记录四阶段', /computeBuilderRunRecordId/.test(controllerText) && /appendStageRecord\('running'\)/.test(controllerText) && /appendStageRecord\('testing'\)/.test(controllerText) && /appendStageRecord\('cleaning_up'\)/.test(controllerText) && /record_write_failures/.test(controllerText));
  const classifierText = readText('electron/lib/erasure/persistence-write-classifier.cjs');
  ok('A26 运行记录 fs 写点按函数登记进持久化分类器', /module: 'builder-run-records\.cjs', fn: 'ensureRecordsDir'/.test(classifierText) && /module: 'builder-run-records\.cjs', fn: 'appendRecord'/.test(classifierText));
  const ownerText = readText('electron/lib/builder/builder-run-records.cjs');
  ok('A27 运行记录 owner 落点在 tmpdir 记录域且 id 经格式校验', /gp-builder-run-records/.test(ownerText) && /RECORD_ID_PATTERN/.test(ownerText) && !/REPO_ROOT/.test(ownerText));
  ok('A28 终态记录从验过 Schema 的 Receipt 生成（回执失败不留 completed）', /appendStageRecord\(receipt\.status/.test(controllerText) && /receipt\.finished_at/.test(controllerText) && /receiptParsed\.success/.test(controllerText) && !/appendStageRecord\(status, \{ error_code: errorCode/.test(controllerText));
  ok('A29 owner 读写入口具备 reparse point 与域包含性防护', /lstatSync/.test(ownerText) && /realpathSync\.native/.test(ownerText) && /ERR_BUILDER_REPARSE_POINT/.test(ownerText) && /ERR_BUILDER_PATH_ESCAPE/.test(ownerText) && (ownerText.match(/assertRecordsDomain\(/g) || []).length >= 4);
  ok('A30 记录 Schema 绑定运行事实/时间戳顺序/终态事实', /superRefine/.test(runRecordKernelText) && /record_id does not match run facts/.test(runRecordKernelText) && /updated_at before started_at/.test(runRecordKernelText) && /intermediate stage must not carry terminal facts/.test(runRecordKernelText));

  // ------------------------------------------------------------------
  section('B 运行票据 Broker（一次性/绑定/窗口）');
  // ------------------------------------------------------------------

  {
    const rig = makeDirectRig();
    const job = makeJob();
    const ticket = rig.issue({ job });
    ok('B1 票据签发绑定 job 承诺', ticket.job_commitment === KERNEL.computeBuilderJobCommitment(job));
    const consumed = rig.broker.consume(ticket.ticket_id, {
      run_id: job.run_id,
      job_commitment: KERNEL.computeBuilderJobCommitment(job),
      source_snapshot_commit: job.source_snapshot_commit,
      worker_engine_commitment: rig.host.computeLocalWorkerEngineCommitment(),
      allowed_paths: job.allowed_paths,
      tool_allowlist: [...KERNEL.BUILDER_WORKER_TOOL_NAMES],
    });
    ok('B2 首次消费成功且盖 consumed_at', !!consumed.ticket.consumed_at);
    await expectCode('B3 重复消费被拒（重放）', () => rig.broker.consume(ticket.ticket_id, {
      run_id: job.run_id,
      job_commitment: KERNEL.computeBuilderJobCommitment(job),
      source_snapshot_commit: job.source_snapshot_commit,
      worker_engine_commitment: rig.host.computeLocalWorkerEngineCommitment(),
      allowed_paths: job.allowed_paths,
      tool_allowlist: [...KERNEL.BUILDER_WORKER_TOOL_NAMES],
    }), 'ERR_BUILDER_TICKET_ALREADY_CONSUMED');
  }

  {
    const rig = makeDirectRig();
    const job = makeJob();
    const ticket = rig.issue({ job });
    rig.broker.voidTicket(ticket.ticket_id, 'cancelled by test');
    await expectCode('B4 作废票据消费被拒', () => rig.broker.consume(ticket.ticket_id, {
      run_id: job.run_id,
      job_commitment: KERNEL.computeBuilderJobCommitment(job),
      source_snapshot_commit: job.source_snapshot_commit,
      worker_engine_commitment: rig.host.computeLocalWorkerEngineCommitment(),
      allowed_paths: job.allowed_paths,
      tool_allowlist: [...KERNEL.BUILDER_WORKER_TOOL_NAMES],
    }), 'ERR_BUILDER_TICKET_VOIDED');
  }

  {
    const rig = makeDirectRig();
    const job = makeJob({ expires_at: isoIso(50) });
    const ticket = rig.issue({ job, ttl_ms: 40 });
    await new Promise((resolve) => setTimeout(resolve, 90));
    await expectCode('B5 过期票据消费被拒', () => rig.broker.consume(ticket.ticket_id, {
      run_id: job.run_id,
      job_commitment: KERNEL.computeBuilderJobCommitment(job),
      source_snapshot_commit: job.source_snapshot_commit,
      worker_engine_commitment: rig.host.computeLocalWorkerEngineCommitment(),
      allowed_paths: job.allowed_paths,
      tool_allowlist: [...KERNEL.BUILDER_WORKER_TOOL_NAMES],
    }), 'ERR_BUILDER_TICKET_EXPIRED');
  }

  {
    const rig = makeDirectRig();
    const job = makeJob();
    const ticket = rig.issue({ job });
    await expectCode('B6 错 run 绑定被拒', () => rig.broker.consume(ticket.ticket_id, {
      run_id: nextRunId('other'),
      job_commitment: KERNEL.computeBuilderJobCommitment(job),
      source_snapshot_commit: job.source_snapshot_commit,
      worker_engine_commitment: rig.host.computeLocalWorkerEngineCommitment(),
      allowed_paths: job.allowed_paths,
      tool_allowlist: [...KERNEL.BUILDER_WORKER_TOOL_NAMES],
    }), 'ERR_BUILDER_TICKET_RUN_MISMATCH');
    await expectCode('B7 错 baseline 绑定被拒', () => rig.broker.consume(ticket.ticket_id, {
      run_id: job.run_id,
      job_commitment: KERNEL.computeBuilderJobCommitment(job),
      source_snapshot_commit: 'b'.repeat(40),
      worker_engine_commitment: rig.host.computeLocalWorkerEngineCommitment(),
      allowed_paths: job.allowed_paths,
      tool_allowlist: [...KERNEL.BUILDER_WORKER_TOOL_NAMES],
    }), 'ERR_BUILDER_TICKET_BASELINE_MISMATCH');
    await expectCode('B8 错引擎承诺被拒', () => rig.broker.consume(ticket.ticket_id, {
      run_id: job.run_id,
      job_commitment: KERNEL.computeBuilderJobCommitment(job),
      source_snapshot_commit: job.source_snapshot_commit,
      worker_engine_commitment: 'c'.repeat(64),
      allowed_paths: job.allowed_paths,
      tool_allowlist: [...KERNEL.BUILDER_WORKER_TOOL_NAMES],
    }), 'ERR_BUILDER_TICKET_ENGINE_MISMATCH');
    await expectCode('B9 未知票据被拒', () => rig.broker.consume('11111111-2222-4333-8444-555555555555', {
      run_id: job.run_id,
      job_commitment: KERNEL.computeBuilderJobCommitment(job),
      source_snapshot_commit: job.source_snapshot_commit,
      worker_engine_commitment: rig.host.computeLocalWorkerEngineCommitment(),
      allowed_paths: job.allowed_paths,
      tool_allowlist: [...KERNEL.BUILDER_WORKER_TOOL_NAMES],
    }), 'ERR_BUILDER_TICKET_INVALID');
  }

  {
    const rig = makeDirectRig();
    const job = makeJob();
    await expectCode('B10 超过 10 分钟 TTL 的票据被拒', () => rig.issue({ job, ttl_ms: 11 * 60 * 1000 }), 'ERR_BUILDER_TICKET_INVALID');
  }

  // ------------------------------------------------------------------
  section('C Worker 会话（真实 Pi 循环 + 协议 fail-closed）');
  // ------------------------------------------------------------------

  {
    const { session, done } = await runDirect({ mode: 'normal' });
    ok('C1 真实 Pi Worker 产出合法 Plan', (await session.planPromise.then((p) => p.steps.length > 0).catch(() => false)));
    ok('C2 真实 Pi Worker 产出合法 Patch', (await session.patchPromise.then((p) => p.operations.length > 0).catch(() => false)));
    ok('C3 Worker 结局如实上报 completed', done && done.summary && done.summary.status === 'completed', done && done.summary);
    ok('C4 Worker 确实跑了真实编排轮次', done && done.summary && done.summary.model_rounds >= 3, done && done.summary);
    ok('C5 Worker 临时目录已清理', done && done.temp_dir_cleaned === true);
    ok('C6 会话记录了真实 spawn（node + 受信入口）', session.spawnCalls.length === 1 && /pi-builder-worker-entry\.cjs$/.test(session.spawnCalls[0].entry), session.spawnCalls);
  }

  {
    const { done } = await runDirect({ mode: 'read_test_file' });
    ok('C7 请求读取测试文件被宿主拒绝', done && done.summary && done.summary.status === 'failed' && done.summary.error_code === 'ERR_BUILDER_PATH_NOT_ALLOWED', done && done.summary);
    ok('C8 测试正文未经过 Worker（零计划零补丁）', done && done.summary && done.summary.plans_emitted === 0 && done.summary.patches_emitted === 0, done && done.summary);
  }

  {
    const { done } = await runDirect({ mode: 'escape_path' });
    ok('C9 路径逃逸请求被宿主拒绝', done && done.summary && done.summary.status === 'failed' && done.summary.error_code === 'ERR_BUILDER_PATH_NOT_ALLOWED', done && done.summary);
  }

  {
    const { done } = await runDirect({ mode: 'tool_abuse' });
    const gate = (done && done.summary && done.summary.gate_log) || [];
    const tools = new Set(gate.map((entry) => entry.tool));
    ok('C10 Shell/Git/apply_patch/inspect_diff 全部被工具门拦截', ['shell', 'git', 'apply_patch', 'inspect_diff'].every((tool) => tools.has(tool)), gate);
    ok('C11 越权工具请求不影响正常交付', done && done.summary && done.summary.plans_emitted === 1 && done.summary.patches_emitted === 1, done && done.summary);
  }

  {
    const { session, done } = await runDirect({ mode: 'normal', tool_allowlist: [] });
    const summary = done && done.summary;
    ok('C12 空工具白名单 → 工具执行数为零', summary && summary.tool_calls.read_file === 0 && summary.tool_calls.emit_builder_plan === 0 && summary.tool_calls.emit_builder_patch === 0, summary);
    ok('C13 空工具白名单 → 计划/补丁候选数为零', summary && summary.plans_emitted === 0 && summary.patches_emitted === 0, summary);
    const planOutcome = await session.planPromise.then(() => 'resolved').catch((err) => err.code || 'rejected');
    ok('C14 空工具白名单 → 无 Plan 产出（fail-closed）', planOutcome === 'ERR_BUILDER_PLAN_MISSING', planOutcome);
    ok('C15 空工具白名单仍如实记录拦截', summary && summary.gate_log.length >= 3, summary && summary.gate_log);
  }

  {
    const { doneErr } = await runDirect({ mode: 'unknown_frame' });
    ok('C16 未知帧类型 fail-closed', doneErr && doneErr.code === 'ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', doneErr && doneErr.code);
  }

  {
    const { doneErr } = await runDirect({ mode: 'badseq' });
    ok('C17 重复序号 fail-closed', doneErr && doneErr.code === 'ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', doneErr && doneErr.code);
  }

  {
    const { doneErr } = await runDirect({ mode: 'flood' });
    ok('C18 超尺寸帧 fail-closed', doneErr && doneErr.code === 'ERR_BUILDER_FRAME_TOO_LARGE', doneErr && doneErr.code);
  }

  {
    const { doneErr } = await runDirect({ mode: 'duplicate_plan' });
    ok('C19 迟到/重复 Plan 帧 fail-closed', doneErr && doneErr.code === 'ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', doneErr && doneErr.code);
  }

  {
    const { session, doneErr } = await runDirect({ mode: 'normal', commitment: 'a'.repeat(64) });
    ok('C20 引擎承诺漂移 → 零 spawn', session.spawnCalls.length === 0, session.spawnCalls);
    ok('C21 引擎承诺漂移 → 稳定错误码', doneErr && (doneErr.code === 'ERR_BUILDER_WORKER_ENGINE_DRIFT' || doneErr.code === 'ERR_BUILDER_TICKET_ENGINE_MISMATCH'), doneErr && doneErr.code);
  }

  {
    // P0-4 反例：Worker 绕过内层门直投三工具帧，宿主帧入口必须按票据
    // 工具白名单 fail-closed（空白名单 → 零读取、零接收 Plan/Patch）。
    const { doneErr, hostReadCalls, session } = await runDirect({ mode: 'host_probe', tool_allowlist: [] });
    const planOutcome = await session.planPromise.then(() => 'resolved').catch((err) => err.code || 'rejected');
    const patchOutcome = await session.patchPromise.then(() => 'resolved').catch((err) => err.code || 'rejected');
    ok('C22 空白名单下宿主帧入口零读取', hostReadCalls() === 0, hostReadCalls());
    ok('C23 空白名单下宿主零接收 Plan/Patch', planOutcome === 'ERR_BUILDER_TOOL_DENIED' && patchOutcome === 'ERR_BUILDER_TOOL_DENIED', { planOutcome, patchOutcome });
    ok('C24 宿主帧入口越权 → fail-closed', doneErr && doneErr.code === 'ERR_BUILDER_TOOL_DENIED', doneErr && doneErr.code);
  }

  {
    const { doneErr } = await runDirect({ mode: 'result_wrong_run' });
    ok('C25 结果帧 run 身份不符 → 协议违规', doneErr && doneErr.code === 'ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', doneErr && doneErr.code);
  }

  {
    const { doneErr } = await runDirect({ mode: 'double_result' });
    ok('C26 重复 result 终帧 → 协议违规', doneErr && doneErr.code === 'ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', doneErr && doneErr.code);
  }

  {
    // P0：result 之后的工具帧——宿主必须把 result 当作真正终帧：
    // 违规帧在分发前被拒（零额外读取）、票据作废、会话 fail-closed。
    const { rig, ticket, doneErr, hostReadCalls } = await runDirect({ mode: 'after_result_tool' });
    ok('C27 result 后工具帧 → 终帧门在分发前拦截（零额外读取）', hostReadCalls() === 1, hostReadCalls());
    ok('C27 result 后工具帧 → 票据终结不再可用', rig.broker.inspect(ticket.ticket_id).state !== 'active', rig.broker.inspect(ticket.ticket_id).state);
    ok('C27 result 后工具帧 → 协议违规', doneErr && doneErr.code === 'ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', doneErr && doneErr.code);
  }

  {
    // P0：result 之后的超尺寸帧——流错误先记录再判定，已收到摘要也不交付成功。
    const { rig, ticket, doneErr } = await runDirect({ mode: 'result_then_oversize' });
    ok('C28 result 后超尺寸帧 → 流错误判定', doneErr && doneErr.code === 'ERR_BUILDER_FRAME_TOO_LARGE', doneErr && doneErr.code);
    ok('C28 result 后超尺寸帧 → 票据终结不再可用', rig.broker.inspect(ticket.ticket_id).state !== 'active', rig.broker.inspect(ticket.ticket_id).state);
  }

  // ------------------------------------------------------------------
  section('D 控制器纵切（隔离副本 + 真实测试红转绿 + 诚实回执）');
  // ------------------------------------------------------------------

  {
    const rig = makeControllerRig();
    const job = makeJob();
    const out = await rig.run(job);
    const receipt = out.receipt;
    ok('D1 受控修复完成：completed', receipt.status === 'completed', receipt);
    ok('D2 真实测试由红转绿', receipt.test_passed === true && receipt.test_exit_code === 0, receipt);
    ok('D3 最终 diff 只含白名单文件', eqLike(receipt.changed_files, ['src/normalize.mjs']) && eqLike(receipt.planned_files, ['src/normalize.mjs']), receipt.changed_files);
    ok('D4 diff 有宿主 SHA', typeof receipt.diff_sha256 === 'string' && receipt.diff_sha256.startsWith('sha256:'), receipt.diff_sha256);
    ok('D5 四个宿主工具各执行一次', receipt.tool_calls.read_file === 1 && receipt.tool_calls.apply_patch === 1 && receipt.tool_calls.run_test_plan === 1 && receipt.tool_calls.inspect_diff === 1, receipt.tool_calls);
    ok('D6 零越权', receipt.denied_tool_calls === 0, receipt.denied_tool_calls);
    ok('D7 清理属实', receipt.cleanup_verified === true);
    ok('D8 回执必须人工审查', receipt.approval_state === 'review_required');
    ok('D9 四个应用入口均为 false', receipt.applied === false && receipt.committed === false && receipt.merged === false && receipt.pushed === false);
    let workerSummaryClean = false;
    try {
      const done = await rig.sessions[0].donePromise;
      const summary = done && done.summary;
      workerSummaryClean = !!summary && summary.status === 'completed'
        && summary.test_passed === undefined && summary.diff_sha256 === undefined && summary.cleanup_verified === undefined;
    } catch {
      workerSummaryClean = false;
    }
    ok('D10 Worker summary 不含测试/diff/cleanup 事实', workerSummaryClean);
  }

  {
    const rig = makeControllerRig({ mode: 'forge' });
    const out = await rig.run(makeJob());
    const receipt = out.receipt;
    ok('D11 伪造 result 帧 → 协议违规', receipt.status === 'failed' && receipt.error_code === 'ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', receipt);
    ok('D12 伪造的测试/diff/cleanup 字段全部被忽略', receipt.test_passed === false && receipt.diff_sha256 === null && receipt.cleanup_verified === true, receipt);
    ok('D13 伪造会话零宿主写动作', receipt.tool_calls.apply_patch === 0 && receipt.tool_calls.run_test_plan === 0 && receipt.tool_calls.inspect_diff === 0, receipt.tool_calls);
  }

  {
    const rig = makeControllerRig({ mode: 'crash' });
    const out = await rig.run(makeJob());
    const receipt = out.receipt;
    ok('D14 Worker 崩溃 → 失败回执（非 completed）', receipt.status === 'failed' && receipt.error_code === 'ERR_BUILDER_WORKER_CRASHED', receipt);
    ok('D15 崩溃会话零测试零 diff', receipt.tool_calls.run_test_plan === 0 && receipt.tool_calls.inspect_diff === 0, receipt.tool_calls);
  }

  {
    const rig = makeControllerRig({ mode: 'hang', sessionTimeoutMs: 3000 });
    const started = Date.now();
    const out = await rig.run(makeJob());
    const elapsed = Date.now() - started;
    ok('D16 Worker 挂起 → 宿主超时终止', out.receipt.status === 'failed' && out.receipt.error_code === 'ERR_BUILDER_WORKER_TIMEOUT', out.receipt);
    ok('D17 超时按会话窗口生效（3s 窗口）', elapsed >= 2500 && elapsed < 20000, `${elapsed}ms`);
  }

  {
    const rig = makeControllerRig({
      mode: 'normal',
      onSession: (session) => {
        session.planPromise
          .then(() => setTimeout(() => session.cancel('verify mid-run cancel'), 30).unref())
          .catch(() => {});
      },
    });
    const out = await rig.run(makeJob());
    const receipt = out.receipt;
    ok('D18 运行中取消 → cancelled 回执', receipt.status === 'cancelled' && receipt.error_code === 'ERR_BUILDER_CANCELLED', receipt);
    ok('D19 运行中取消不产生 completed', !(receipt.status === 'completed'), receipt.status);
    ok('D20 取消发生在测试前 → 零测试零 diff', receipt.tool_calls.run_test_plan === 0 && receipt.tool_calls.inspect_diff === 0, receipt.tool_calls);
  }

  {
    let cancelHook = null;
    const origCreate = GW.createBuilderToolGateway;
    GW.createBuilderToolGateway = (...args) => {
      const gateway = origCreate(...args);
      const origCall = gateway.call.bind(gateway);
      gateway.call = async (toolName, payload) => {
        const result = await origCall(toolName, payload);
        if (toolName === 'inspect_diff' && cancelHook) cancelHook();
        return result;
      };
      return gateway;
    };
    try {
      const rig = makeControllerRig();
      const job = makeJob();
      cancelHook = () => rig.controller.cancel(job.run_id);
      const out = await rig.run(job);
      const receipt = out.receipt;
      ok('D21 最后窗口取消 → 合法 cancelled 回执', receipt.status === 'cancelled' && receipt.error_code === 'ERR_BUILDER_CANCELLED', receipt);
      ok('D22 取消前真实事实如实保留', receipt.test_passed === true && receipt.test_exit_code === 0 && typeof receipt.diff_sha256 === 'string' && receipt.cleanup_verified === true, receipt);
      ok('D23 最后窗口取消不伪装 completed', receipt.status !== 'completed', receipt.status);
    } finally {
      GW.createBuilderToolGateway = origCreate;
    }
  }

  {
    const rig = makeControllerRig();
    // Schema 要求 issued_at < expires_at：构造「签发更早、已过期一分钟」的作业。
    const job = makeJob({ issued_at: isoIso(-120_000), expires_at: isoIso(-60_000) });
    const out = await rig.run(job);
    ok('D24 过期作业 → 失败回执', out.receipt.status === 'failed' && out.receipt.error_code === 'ERR_BUILDER_JOB_EXPIRED', out.receipt);
    ok('D25 过期作业零工具执行', Object.values(out.receipt.tool_calls).every((count) => count === 0) && out.receipt.denied_tool_calls === 0, out.receipt.tool_calls);
  }

  {
    const rig = makeControllerRig();
    const job = makeJob({ source_snapshot_commit: 'e'.repeat(40) });
    const out = await rig.run(job);
    ok('D26 baseline 漂移 → 拒绝', out.receipt.status === 'failed' && out.receipt.error_code === 'ERR_BUILDER_BASELINE_DRIFT', out.receipt);
    ok('D27 baseline 漂移零工具执行', Object.values(out.receipt.tool_calls).every((count) => count === 0), out.receipt.tool_calls);
  }

  {
    const rig = makeControllerRig();
    const job = makeJob();
    const registry = REG.resolveTaskRegistry(path.join(REPO_ROOT, 'fixtures'));
    const regEntry = registry && (registry.get ? registry.get(job.task_id) : registry[job.task_id]);
    ok('D28 注册表继续冻结测试资产', !!regEntry && regEntry.test_file === 'test/normalize.test.mjs' && /^[0-9a-f]{64}$/.test(regEntry.test_file_sha256 || ''), regEntry && regEntry.test_file_sha256);
    const out = await rig.run(job);
    ok('D29 冻结测试在真实 Worker 纵切下依然被宿主核验', out.receipt.status === 'completed' && out.receipt.test_passed === true, out.receipt);
  }

  {
    const rig = makeControllerRig();
    await expectCode('D30 apply 权限仍不存在', () => rig.controller.applyPatch({}), 'ERR_BUILDER_APPLY_AUTHORITY');
    await expectCode('D31 commit 权限仍不存在', () => rig.controller.commit({}), 'ERR_BUILDER_APPLY_AUTHORITY');
    await expectCode('D32 merge 权限仍不存在', () => rig.controller.merge({}), 'ERR_BUILDER_APPLY_AUTHORITY');
    await expectCode('D33 push 权限仍不存在', () => rig.controller.push({}), 'ERR_BUILDER_APPLY_AUTHORITY');
  }

  {
    // P0-2 反例 1：启动前从正式控制器入口取消（controller.cancel）→ 零 spawn。
    // onSession 触发时会话对象已创建、但 Worker 仍在 Node 探针阶段（未 spawn），
    // 此刻经 controller.cancel 取消，宿主必须在 spawn 前收口。
    let seenRunId = null;
    const rig = makeControllerRig({
      onSession: () => {
        if (seenRunId && rig) rig.controller.cancel(seenRunId);
      },
    });
    const job = makeJob();
    seenRunId = job.run_id;
    const out = await rig.run(job);
    const receipt = out.receipt;
    ok('D34 启动前正式取消 → cancelled 回执', receipt.status === 'cancelled' && receipt.error_code === 'ERR_BUILDER_CANCELLED', receipt);
    ok('D35 启动前正式取消零 spawn', rig.sessions.length === 1 && rig.sessions[0].spawnCalls.length === 0, rig.sessions.map((s) => s.spawnCalls.length));
    ok('D36 启动前正式取消零工具执行', Object.values(receipt.tool_calls).every((count) => count === 0) && receipt.denied_tool_calls === 0, receipt.tool_calls);
    ok('D37 启动前正式取消仍真实清理隔离副本', receipt.cleanup_verified === true, receipt.cleanup_verified);
  }

  {
    // P0-2 反例 2：运行中从正式控制器入口取消 → 确认 Worker PID 退出。
    let seenRunId = null;
    const rig = makeControllerRig({
      onSession: (session) => {
        session.planPromise
          .then(() => { if (seenRunId && rig) rig.controller.cancel(seenRunId); })
          .catch(() => {});
      },
    });
    const job = makeJob();
    seenRunId = job.run_id;
    const started = Date.now();
    const out = await rig.run(job);
    const elapsed = Date.now() - started;
    const receipt = out.receipt;
    ok('D38 运行中正式取消 → cancelled 回执', receipt.status === 'cancelled' && receipt.error_code === 'ERR_BUILDER_CANCELLED', receipt);
    ok('D39 正式取消确认 Worker PID 退出', await pidExited(rig.sessions[0] && rig.sessions[0].pid()), rig.sessions[0] && rig.sessions[0].pid());
    ok('D40 正式取消在宽限期内返回', elapsed < 10_000, `${elapsed}ms`);
    ok('D41 正式取消发生在测试前 → 零测试零 diff', receipt.tool_calls.run_test_plan === 0 && receipt.tool_calls.inspect_diff === 0, receipt.tool_calls);
    ok('D42 正式取消仍真实清理隔离副本', receipt.cleanup_verified === true, receipt.cleanup_verified);
  }

  {
    // P0-2 反例 3：kill 无法终止的假 Worker → 宽限期（2s）内以
    // ERR_BUILDER_WORKER_TERMINATION_PENDING 如实返回，绝不悬挂、不伪装 completed。
    const { EventEmitter } = require('node:events');
    let fakeChild = null;
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.pid = 900000 + Math.floor(Math.random() * 100000);
      child.exitCode = null;
      child.stdin = new EventEmitter();
      child.stdin.write = () => true;
      child.stdin.destroyed = false;
      child.stdout = new EventEmitter(); // 永不出数据
      child.stderr = new EventEmitter();
      child.killCalls = 0;
      child.kill = () => { child.killCalls += 1; return true; }; // 假 kill：进程不退出
      fakeChild = child;
      return child;
    };
    const broker = BROKERM.createBuilderRunBroker({ now: () => new Date() });
    const workerHost = HOSTM.createPiBuilderWorkerHost({ now: () => new Date(), broker, spawnImpl });
    let rigRef = null;
    let jobRef = null;
    const rig = makeControllerRig({
      workerHost,
      broker,
      onSession: (session) => {
        session.whenSpawned
          .then(() => { if (rigRef && jobRef) rigRef.controller.cancel(jobRef.run_id); })
          .catch(() => {});
      },
    });
    rigRef = rig;
    const job = makeJob();
    jobRef = job;
    const started = Date.now();
    const out = await rig.run(job);
    const elapsed = Date.now() - started;
    const receipt = out.receipt;
    ok('D43 终止未确认 → TERMINATION_PENDING', receipt.status === 'failed' && receipt.error_code === 'ERR_BUILDER_WORKER_TERMINATION_PENDING', receipt);
    ok('D44 终止未确认在宽限期内返回（< 10s）', elapsed < 10_000, `${elapsed}ms`);
    ok('D45 假 Worker 被 SIGKILL 过至少一次', !!fakeChild && fakeChild.killCalls >= 1, fakeChild && fakeChild.killCalls);
    ok('D46 终止未确认不伪装 completed', receipt.status !== 'completed', receipt.status);
  }

  {
    // P0-3 反例 1：已交 Plan/Patch 后 Worker 异常退出 → 拒绝交付补丁。
    const rig = makeControllerRig({ mode: 'crash_after_patch' });
    const out = await rig.run(makeJob());
    const receipt = out.receipt;
    ok('D47 补丁后异常退出 → 拒绝交付（failed/CRASHED）', receipt.status === 'failed' && receipt.error_code === 'ERR_BUILDER_WORKER_CRASHED', receipt);
    ok('D48 异常退出会话零测试零 diff', receipt.tool_calls.run_test_plan === 0 && receipt.tool_calls.inspect_diff === 0, receipt.tool_calls);
    ok('D49 异常退出不伪装 completed', receipt.status !== 'completed', receipt.status);
  }

  {
    // P0-3 反例 2：Worker 临时目录清理失败 → 拒绝交付补丁 + 稳定错误码。
    const origRmSync = fs.rmSync;
    let simulated = false;
    fs.rmSync = function patchedRmSync(target, opts) {
      if (simulated && String(target).includes('gp-builder-worker-')) {
        throw new Error('simulated worker temp cleanup failure');
      }
      return origRmSync.call(fs, target, opts);
    };
    try {
      const rig = makeControllerRig();
      const job = makeJob();
      simulated = true;
      const out = await rig.run(job);
      const receipt = out.receipt;
      ok('D50 Worker 临时目录清理失败 → 拒绝交付（CLEANUP_FAILED）', receipt.status === 'failed' && receipt.error_code === 'ERR_BUILDER_CLEANUP_FAILED', receipt);
      ok('D51 清理失败不伪装 completed 且零测试', receipt.status !== 'completed' && receipt.tool_calls.run_test_plan === 0, receipt);
    } finally {
      simulated = false;
      fs.rmSync = origRmSync;
      // 只清理脚本亲自创建并记录的 Worker 临时目录（不动共享临时目录里的既有内容）。
      cleanScriptCreatedWorkerDirs();
    }
  }

  {
    // P0：自动超时与取消共用同一套有界终止流程——kill 无法终止的假 Worker
    // 在 sessionTimeoutMs=300 触发超时后，仍须在宽限期（2s）内以
    // ERR_BUILDER_WORKER_TERMINATION_PENDING 如实返回，不悬挂、不伪装 completed。
    const { EventEmitter } = require('node:events');
    let fakeChild = null;
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.pid = 910000 + Math.floor(Math.random() * 100000);
      child.exitCode = null;
      child.stdin = new EventEmitter();
      child.stdin.write = () => true;
      child.stdin.destroyed = false;
      child.stdout = new EventEmitter(); // 永不出数据
      child.stderr = new EventEmitter();
      child.killCalls = 0;
      child.kill = () => { child.killCalls += 1; return true; }; // 假 kill：进程不退出
      fakeChild = child;
      return child;
    };
    const broker = BROKERM.createBuilderRunBroker({ now: () => new Date() });
    const workerHost = HOSTM.createPiBuilderWorkerHost({ now: () => new Date(), broker, spawnImpl });
    const rig = makeControllerRig({ workerHost, broker, sessionTimeoutMs: 300 });
    // 假 child 不是真实进程；会话超时定时器触发后仅剩 unref 的宽限看门狗。
    // 测试进程必须自己持有强引用 keep-alive，否则事件循环排空、看门狗永不触发。
    const keepAlive = setInterval(() => {}, 50);
    try {
      const started = Date.now();
      const out = await rig.run(makeJob());
      const elapsed = Date.now() - started;
      const receipt = out.receipt;
      ok('D52 超时终止未确认 → TERMINATION_PENDING', receipt.status === 'failed' && receipt.error_code === 'ERR_BUILDER_WORKER_TERMINATION_PENDING', receipt);
      ok('D52 超时终止在宽限期内返回（< 10s）', elapsed < 10_000, `${elapsed}ms`);
      ok('D52 超时触发 SIGKILL', !!fakeChild && fakeChild.killCalls >= 1, fakeChild && fakeChild.killCalls);
      ok('D52 超时终止不伪装 completed', receipt.status !== 'completed', receipt.status);
      ok('D52 超时终止仍保留清理责任', receipt.cleanup_verified === true, receipt.cleanup_verified);
    } finally {
      clearInterval(keepAlive);
    }
  }

  {
    // P0：result 后违规帧的控制器级反例——补丁绝不交付（零 apply/inspect）。
    const rig = makeControllerRig({ mode: 'after_result_tool' });
    const out = await rig.run(makeJob());
    const receipt = out.receipt;
    ok('D53 result 后工具帧 → 控制器拒绝交付', receipt.status === 'failed' && receipt.error_code === 'ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', receipt);
    ok('D53 违规会话零补丁落地', receipt.tool_calls.apply_patch === 0 && receipt.tool_calls.inspect_diff === 0, receipt.tool_calls);
    ok('D53 违规会话不伪装 completed', receipt.status !== 'completed', receipt.status);
  }

  {
    const rig = makeControllerRig({ mode: 'result_then_oversize' });
    const out = await rig.run(makeJob());
    const receipt = out.receipt;
    ok('D54 result 后超尺寸帧 → 控制器拒绝交付', receipt.status === 'failed' && receipt.error_code === 'ERR_BUILDER_FRAME_TOO_LARGE', receipt);
    ok('D54 违规会话零补丁落地', receipt.tool_calls.apply_patch === 0 && receipt.tool_calls.inspect_diff === 0, receipt.tool_calls);
    ok('D54 违规会话不伪装 completed', receipt.status !== 'completed', receipt.status);
  }

  {
    // P0：终态竞态反例——固定事件顺序「进程先退出，读流随后报错」。
    // 流错误必须先记录再结算：即便已收到成功 result 摘要且 exitSeen=true，
    // 也不得把 donePromise 定为成功、不得交付补丁（失败回执 + 零补丁 + 零测试）。
    const { EventEmitter } = require('node:events');
    const crypto = require('node:crypto');
    let fakeChild = null;
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.pid = 920000 + Math.floor(Math.random() * 100000);
      child.exitCode = null;
      child.stdin = new EventEmitter();
      child.stdin.write = () => true;
      child.stdin.destroyed = false;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.killCalls = 0;
      child.kill = () => { child.killCalls += 1; return true; };
      fakeChild = child;
      return child;
    };
    const broker = BROKERM.createBuilderRunBroker({ now: () => new Date() });
    const workerHost = HOSTM.createPiBuilderWorkerHost({ now: () => new Date(), broker, spawnImpl });
    const job = makeJob();
    const targetPath = job.allowed_paths[0];
    const rig = makeControllerRig({
      workerHost,
      broker,
      onSession: (session) => {
        // whenSpawned 后按序投喂：ready → plan → patch → result（成功摘要），
        // 随后 child exit（exitSeen=true），最后 stdout 报错——精确固定竞态顺序。
        session.whenSpawned.then(() => {
          if (!fakeChild) return;
          fakeChild.stdout.emit('data', PROTO.encodeFrame({
            f: 'ready',
            seq: 1,
            protocol: PROTO.BUILDER_WORKER_PROTOCOL_VERSION,
            run_id: job.run_id,
            pid: fakeChild.pid,
          }));
          fakeChild.stdout.emit('data', PROTO.encodeFrame({
            f: 'emit_builder_plan',
            seq: 2,
            plan: {
              version: 'gp-builder-plan-v1',
              run_id: job.run_id,
              plan_id: crypto.randomUUID(),
              steps: [{ step_id: 'step-1-read', kind: 'read', target_path: targetPath, rationale: 'race probe' }],
              planned_files: [targetPath],
              created_at: new Date().toISOString(),
            },
          }));
          fakeChild.stdout.emit('data', PROTO.encodeFrame({
            f: 'emit_builder_patch',
            seq: 3,
            patch: {
              version: 'gp-builder-patch-v1',
              run_id: job.run_id,
              patch_id: crypto.randomUUID(),
              operations: [{ op: 'replace_text', path: targetPath, find: 'return String(input);', replace: 'return String(input).trim();' }],
              created_at: new Date().toISOString(),
            },
          }));
          fakeChild.stdout.emit('data', PROTO.encodeFrame({
            f: 'result',
            seq: 4,
            protocol: PROTO.BUILDER_WORKER_PROTOCOL_VERSION,
            run_id: job.run_id,
            summary: {
              status: 'completed',
              error_code: null,
              model_rounds: 2,
              tool_calls: { read_file: 1, emit_builder_plan: 1, emit_builder_patch: 1 },
              read_requests: 1,
              plans_emitted: 1,
              patches_emitted: 1,
              gate_log: [],
            },
          }));
          fakeChild.exitCode = 0;
          fakeChild.emit('exit', 0); // 先退出：exitSeen=true、cleanupTemp、settleExit 空转
          fakeChild.stdout.emit('error', Object.assign(new Error('simulated worker stream failure after exit'), { code: 'ERR_BUILDER_WORKER_CRASHED' })); // 后报错：流错误必须阻止成功交付
        }).catch(() => {});
      },
    });
    const out = await rig.run(job);
    const receipt = out.receipt;
    ok('D55 exit 先于流错误 → 失败回执（不结算成功）', receipt.status === 'failed' && receipt.error_code === 'ERR_BUILDER_WORKER_CRASHED', receipt);
    ok('D55 流错误会话零补丁落地零测试', receipt.tool_calls.apply_patch === 0 && receipt.tool_calls.inspect_diff === 0 && receipt.tool_calls.run_test_plan === 0, receipt.tool_calls);
    ok('D55 流错误会话不伪装 completed', receipt.status !== 'completed', receipt.status);
  }

  // ------------------------------------------------------------------
  section('F M6B-3 运行记录平面（确定性 id / 中间态落盘 / 单一时钟 / 单一 owner）');
  // ------------------------------------------------------------------

  {
    // record_id 确定性：同运行事实重放必得同 id；事实变则 id 变；非法时间戳进不了派生。
    const identity = {
      run_id: 'm6b3-record-id-probe-1',
      fixture_id: 'm6b-normalizer',
      task_id: 'fix_normalize_whitespace',
      source_snapshot_commit: BASELINE,
      test_plan_id: 'node_test_normalizer_v1',
      started_at: '2026-11-21T00:00:00.000Z',
    };
    const idA = KERNEL.computeBuilderRunRecordId(identity);
    const idB = KERNEL.computeBuilderRunRecordId({ ...identity });
    const idC = KERNEL.computeBuilderRunRecordId({ ...identity, started_at: '2026-11-21T00:00:01.000Z' });
    const idD = KERNEL.computeBuilderRunRecordId({ ...identity, source_snapshot_commit: 'a'.repeat(40) });
    ok('F1 record_id 确定性派生（重放/重读同 id）', idA === idB && /^brr-[0-9a-f]{32}$/.test(idA), `${idA} vs ${idB}`);
    ok('F2 运行事实变化 → record_id 变化', idA !== idC && idA !== idD, `${idA} vs ${idC}/${idD}`);
    let rejectedBadClock = false;
    try {
      KERNEL.computeBuilderRunRecordId({ ...identity, started_at: 'not-a-clock-value' });
    } catch {
      rejectedBadClock = true;
    }
    ok('F3 非法时间戳无法参与 id 派生', rejectedBadClock);
  }

  {
    // 成功作业：四阶段（running→testing→cleaning_up→completed）全落盘；
    // 冻结时钟下所有时间戳恒等——证明时间戳只来自控制器单一时钟源。
    // 锚点取「测试启动时刻」而非硬编码过去时间：Worker 进程以真实时钟校验
    // 票据有效期窗口，冻结点若落在过去，长会话复跑会撞上 authorization_expired。
    const FROZEN_MS = Date.now();
    const frozenNow = () => new Date(FROZEN_MS);
    const frozenIso = new Date(FROZEN_MS).toISOString();
    const broker = BROKERM.createBuilderRunBroker({ now: frozenNow });
    const workerHost = HOSTM.createPiBuilderWorkerHost({ now: frozenNow, broker });
    const rig = makeControllerRig({ mode: 'normal', now: frozenNow, broker, workerHost });
    try {
      const job = makeJob({
        issued_at: new Date(FROZEN_MS - 60_000).toISOString(),
        expires_at: new Date(FROZEN_MS + 600_000).toISOString(),
      });
      const expectedRecordId = KERNEL.computeBuilderRunRecordId({
        run_id: job.run_id,
        fixture_id: job.fixture_id,
        task_id: job.task_id,
        source_snapshot_commit: job.source_snapshot_commit,
        test_plan_id: job.test_plan_id,
        started_at: frozenIso,
      });
      const out = await rig.run(job);
      const found = rig.controller.getRunRecord(expectedRecordId);
      ok('F4 成功作业的运行记录可经 owner 读回', out.receipt.status === 'completed' && !!found, { status: out.receipt.status, error_code: out.receipt.error_code, found: !!found });
      const statuses = found ? found.history.map((entry) => entry.status) : [];
      eq('F5 中间态与终态全部落盘', statuses, ['running', 'testing', 'cleaning_up', 'completed']);
      eq('F6 阶段序号单调递增', found ? found.history.map((entry) => entry.sequence) : [], [0, 1, 2, 3]);
      ok('F7 record_id 全程一致且绑定 run', !!found && found.history.every((entry) => entry.record_id === expectedRecordId && entry.run_id === job.run_id), found && found.record_id);
      ok('F8 单一时钟事实（started_at/updated_at 同源恒等 + clock_source）', !!found && found.history.every((entry) => entry.started_at === frozenIso && entry.updated_at === frozenIso && entry.clock_source === 'builder-controller'), found && found.history.map((entry) => [entry.started_at, entry.updated_at]));
      const view = found ? found.latest : null;
      const viewKeys = view ? Object.keys(view).sort() : [];
      eq('F9 owner view 字段完备且冻结', { keys: viewKeys, frozen: view ? Object.isFrozen(view) : false }, {
        keys: ['cleanup_verified', 'clock_source', 'error_code', 'fixture_id', 'record_id', 'run_id', 'sequence', 'source_snapshot_commit', 'started_at', 'status', 'task_id', 'test_plan_id', 'updated_at', 'version'].sort(),
        frozen: true,
      });
      const reread = rig.controller.getRunRecord(expectedRecordId);
      ok('F10 重读记录逐字节稳定（id 不漂移）', !!reread && JSON.stringify(reread) === JSON.stringify(found));
      ok('F11 记录清单包含本次运行', rig.controller.listRunRecords().includes(expectedRecordId), rig.controller.listRunRecords());
    } finally {
      try { fs.rmSync(rig.recordsDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 尽力而为 */ }
      scriptCreatedRecordDirs.delete(rig.recordsDir);
    }
  }

  {
    // 测试失败也落盘：宿主测试门拒绝（passed=false）→ testing 中间态 + failed 终态带稳定错误码。
    const rig = makeControllerRig({ mode: 'normal' });
    const origCreate = GW.createBuilderToolGateway;
    try {
      GW.createBuilderToolGateway = (...args) => {
        const gateway = origCreate(...args);
        const origCall = gateway.call.bind(gateway);
        gateway.call = async (toolName, payload) => {
          const result = await origCall(toolName, payload);
          if (toolName === 'run_test_plan' && result && typeof result === 'object') {
            return { ...result, passed: false, exit_code: 1, stderr_excerpt: 'simulated host-side test failure for record plane' };
          }
          return result;
        };
        return gateway;
      };
      const out = await rig.run(makeJob());
      const recordId = rig.controller.listRunRecords()[0] || null;
      const found = recordId ? rig.controller.getRunRecord(recordId) : null;
      const statuses = found ? found.history.map((entry) => entry.status) : [];
      ok('F12 测试失败 → failed 回执', out.receipt.status === 'failed' && out.receipt.error_code === 'ERR_BUILDER_TEST_FAILED', out.receipt);
      ok('F13 测试失败中间态 testing 已落盘', statuses.includes('testing') && statuses.includes('failed'), statuses);
      const terminal = found ? found.latest : null;
      ok('F14 失败终态携带稳定错误码与清理事实', !!terminal && terminal.status === 'failed' && terminal.error_code === 'ERR_BUILDER_TEST_FAILED' && terminal.cleanup_verified === true, terminal);
    } finally {
      GW.createBuilderToolGateway = origCreate;
      try { fs.rmSync(rig.recordsDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 尽力而为 */ }
      scriptCreatedRecordDirs.delete(rig.recordsDir);
    }
  }

  {
    // 清理失败也落盘：cleanup_pending 终态 + ERR_BUILDER_CLEANUP_FAILED，失败现场不丢。
    const rig = makeControllerRig({ mode: 'normal' });
    const origCleanup = ISO.cleanupIsolation;
    let failRoot = null;
    try {
      ISO.cleanupIsolation = () => false;
      const job = makeJob();
      const out = await rig.run(job);
      const recordId = rig.controller.listRunRecords()[0] || null;
      const found = recordId ? rig.controller.getRunRecord(recordId) : null;
      const statuses = found ? found.history.map((entry) => entry.status) : [];
      ok('F15 清理失败 → cleanup_pending 回执', out.receipt.status === 'cleanup_pending' && out.receipt.cleanup_verified === false, out.receipt);
      ok('F16 清理失败中间态 cleaning_up 已落盘', statuses.includes('cleaning_up') && statuses.includes('cleanup_pending'), statuses);
      const terminal = found ? found.latest : null;
      ok('F17 cleanup_pending 终态如实封存', !!terminal && terminal.status === 'cleanup_pending' && terminal.error_code === 'ERR_BUILDER_CLEANUP_FAILED' && terminal.cleanup_verified === false, terminal);
      failRoot = path.join(BUILDER_ROOT, job.run_id);
    } finally {
      ISO.cleanupIsolation = origCleanup;
      if (failRoot && fs.existsSync(failRoot)) {
        ISO.cleanupIsolation(failRoot);
      }
      try { fs.rmSync(rig.recordsDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 尽力而为 */ }
      scriptCreatedRecordDirs.delete(rig.recordsDir);
    }
  }

  {
    // 审计面降级不阻断作业：store 写失败被计数暴露，作业本身照常完成。
    const failingStore = {
      append: () => { throw new Error('simulated records disk failure'); },
      read: () => null,
      list: () => [],
      toRecordView: (record) => record,
    };
    const rig = makeControllerRig({ mode: 'normal', recordStore: failingStore });
    try {
      const out = await rig.run(makeJob());
      ok('F18 记录写失败不阻断作业', out.receipt.status === 'completed', out.receipt.status);
      ok('F19 记录写失败经 getStatus 可见', rig.controller.getStatus().record_write_failures >= 4, rig.controller.getStatus());
    } finally {
      try { fs.rmSync(rig.recordsDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 尽力而为 */ }
      scriptCreatedRecordDirs.delete(rig.recordsDir);
    }
  }

  {
    // owner 边界：record_id 必须过格式校验（防路径拼接逃逸）；view 投影拒绝半合法记录。
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m6b3-owner-'));
    scriptCreatedRecordDirs.add(tmpDir);
    try {
      await expectCode('F20 非法 record_id 被 owner 拒绝', () => Promise.resolve(RECORDSM.readRecord(tmpDir, '../../evil')), 'ERR_BUILDER_RECORD_INVALID');
      let viewRejected = false;
      try {
        KERNEL.projectBuilderRunRecordView({ version: 'gp-builder-run-record-v1', bogus: true });
      } catch {
        viewRejected = true;
      }
      ok('F21 view 投影拒绝不合法记录', viewRejected);
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 尽力而为 */ }
      scriptCreatedRecordDirs.delete(tmpDir);
    }
  }

  {
    // M6B-3 收口：记录 Schema 必须绑定运行事实——id 对不上事实、时间倒挂、
    // 终态事实不一致的记录一律构造失败。
    const identity = {
      run_id: 'm6b3-record-guard-probe',
      fixture_id: 'm6b-normalizer',
      task_id: 'fix_normalize_whitespace',
      source_snapshot_commit: BASELINE,
      test_plan_id: 'node_test_normalizer_v1',
      started_at: '2026-11-21T09:00:00.000Z',
    };
    const goodId = KERNEL.computeBuilderRunRecordId(identity);
    const goodInput = {
      record_id: goodId,
      run_id: identity.run_id,
      status: 'running',
      sequence: 0,
      fixture_id: identity.fixture_id,
      task_id: identity.task_id,
      source_snapshot_commit: identity.source_snapshot_commit,
      test_plan_id: identity.test_plan_id,
      started_at: identity.started_at,
      updated_at: '2026-11-21T09:00:01.000Z',
      error_code: null,
      cleanup_verified: null,
    };
    let rejectedWrongId = false;
    try {
      KERNEL.buildBuilderRunRecord({ ...goodInput, record_id: `brr-${'0'.repeat(32)}` });
    } catch {
      rejectedWrongId = true;
    }
    ok('F22 record_id 对不上运行事实 → 构造失败', rejectedWrongId);
    let rejectedTimeTravel = false;
    try {
      KERNEL.buildBuilderRunRecord({ ...goodInput, updated_at: '2026-11-21T08:59:59.000Z' });
    } catch {
      rejectedTimeTravel = true;
    }
    ok('F23 updated_at 早于 started_at → 构造失败', rejectedTimeTravel);
    let rejectedInconsistentTerminal = false;
    try {
      KERNEL.buildBuilderRunRecord({ ...goodInput, status: 'completed', error_code: 'ERR_BUILDER_TEST_FAILED', cleanup_verified: false });
    } catch {
      rejectedInconsistentTerminal = true;
    }
    ok('F24 completed 同时带失败码与 cleanup_verified=false → 构造失败', rejectedInconsistentTerminal);
  }

  {
    // M6B-3 收口：owner 读回全面校验——身份漂移/序号回退/终态后续阶段都以
    // 稳定错误码拒绝；合法的进行中文件（无终态）不被误拒。
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m6b3-guard-'));
    scriptCreatedRecordDirs.add(tmpDir);
    try {
      const identity = {
        run_id: 'm6b3-record-file-probe',
        fixture_id: 'm6b-normalizer',
        task_id: 'fix_normalize_whitespace',
        source_snapshot_commit: BASELINE,
        test_plan_id: 'node_test_normalizer_v1',
        started_at: '2026-11-21T09:30:00.000Z',
      };
      const fileId = KERNEL.computeBuilderRunRecordId(identity);
      const line = (overrides) => JSON.stringify(KERNEL.buildBuilderRunRecord({
        record_id: fileId,
        run_id: identity.run_id,
        status: 'running',
        sequence: 0,
        fixture_id: identity.fixture_id,
        task_id: identity.task_id,
        source_snapshot_commit: identity.source_snapshot_commit,
        test_plan_id: identity.test_plan_id,
        started_at: identity.started_at,
        updated_at: '2026-11-21T09:30:05.000Z',
        error_code: null,
        cleanup_verified: null,
        ...overrides,
      }));
      const fileFor = (name) => path.join(tmpDir, `${name}.jsonl`);
      // ① 运行事实漂移：第二行换了基线 commit（身份绑定使其无法经合法构造——
      // 直接改写盘上 JSON，owner 读回时必须以稳定错误码拒绝）。
      const drifted = JSON.parse(line({ sequence: 1, status: 'testing' }));
      drifted.source_snapshot_commit = 'b'.repeat(40);
      fs.writeFileSync(fileFor(fileId), `${line({})}\n${JSON.stringify(drifted)}\n`, 'utf8');
      await expectCode('F25a 运行事实漂移的记录文件被 owner 拒绝', () => Promise.resolve(RECORDSM.readRecord(tmpDir, fileId)), 'ERR_BUILDER_RECORD_INVALID');
      // ② 序号回退：第二行 sequence 跳号。
      fs.writeFileSync(fileFor(fileId), `${line({})}\n${line({ sequence: 2, status: 'testing' })}\n`, 'utf8');
      await expectCode('F25b 阶段序号不严格递增的记录文件被 owner 拒绝', () => Promise.resolve(RECORDSM.readRecord(tmpDir, fileId)), 'ERR_BUILDER_RECORD_INVALID');
      // ③ 终态之后还有阶段。
      fs.writeFileSync(fileFor(fileId), `${line({})}\n${line({ sequence: 1, status: 'completed', error_code: null, cleanup_verified: true, updated_at: '2026-11-21T09:30:10.000Z' })}\n${line({ sequence: 2, status: 'testing' })}\n`, 'utf8');
      await expectCode('F25c 终态之后仍有阶段的记录文件被 owner 拒绝', () => Promise.resolve(RECORDSM.readRecord(tmpDir, fileId)), 'ERR_BUILDER_RECORD_INVALID');
      // ④ 合法进行中文件（只有 running 中间态）不被误拒，latest=最后一条已校验记录。
      fs.writeFileSync(fileFor(fileId), `${line({})}\n`, 'utf8');
      const partial = RECORDSM.readRecord(tmpDir, fileId);
      ok('F27 合法进行中记录可读且 latest 为最后一条已校验阶段', !!partial && partial.latest.status === 'running' && partial.history.length === 1, partial && partial.latest);
      // ⑤ reparse point：记录文件是 junction/symlink → 拒绝，不跟随。
      const outsideFile = path.join(os.tmpdir(), `gp-m6b3-outside-${Date.now()}.txt`);
      fs.writeFileSync(outsideFile, 'outside', 'utf8');
      let junctionTarget = null;
      try {
        fs.rmSync(fileFor(fileId), { force: true });
        fs.symlinkSync(outsideFile, fileFor(fileId), 'junction');
        junctionTarget = outsideFile;
      } catch {
        // 个别环境禁建链接：跳过该反例（其余防护已覆盖）。
      }
      if (junctionTarget) {
        await expectCode('F26 记录文件为 reparse point → owner 拒绝不跟随', () => Promise.resolve(RECORDSM.readRecord(tmpDir, fileId)), 'ERR_BUILDER_REPARSE_POINT');
      }
      try { fs.rmSync(fileFor(fileId), { force: true, maxRetries: 3 }); } catch { /* 尽力而为 */ }
      try { fs.rmSync(outsideFile, { force: true }); } catch { /* 尽力而为 */ }
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 尽力而为 */ }
      scriptCreatedRecordDirs.delete(tmpDir);
    }
  }

  {
    // M6B-3 封板补刀：目录级 reparse point。整个记录目录被 junction 替换时，
    // 目录内普通文件的 lstat 仍会通过、realpath 包含性比较两端一起解析到新
    // 位置——读取必须先校验目录本身；写入同样复用同一目录边界且零落点。
    const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m6b3-realdir-'));
    scriptCreatedRecordDirs.add(realDir);
    const linkDir = path.join(os.tmpdir(), `gp-m6b3-linkdir-${Date.now()}`);
    let junctionMade = false;
    try {
      fs.symlinkSync(realDir, linkDir, 'junction');
      junctionMade = true;
    } catch {
      // 个别环境禁建链接：跳过该反例（文件级 F26 与目录防护静态门仍在）。
    }
    if (junctionMade) {
      scriptCreatedRecordDirs.add(linkDir);
      const probeId = `brr-${'a'.repeat(32)}`;
      await expectCode('F28 记录目录被 junction 替换 → 读取先拒绝目录层', () => Promise.resolve(RECORDSM.readRecord(linkDir, probeId)), 'ERR_BUILDER_REPARSE_POINT');
      const identity = {
        run_id: 'm6b3-record-dir-probe',
        fixture_id: 'm6b-normalizer',
        task_id: 'fix_normalize_whitespace',
        source_snapshot_commit: BASELINE,
        test_plan_id: 'node_test_normalizer_v1',
        started_at: '2026-11-21T10:00:00.000Z',
      };
      let appendRejectedWithReparse = false;
      try {
        RECORDSM.appendRecord(linkDir, KERNEL.buildBuilderRunRecord({
          record_id: KERNEL.computeBuilderRunRecordId(identity),
          run_id: identity.run_id,
          status: 'running',
          sequence: 0,
          fixture_id: identity.fixture_id,
          task_id: identity.task_id,
          source_snapshot_commit: identity.source_snapshot_commit,
          test_plan_id: identity.test_plan_id,
          started_at: identity.started_at,
          updated_at: '2026-11-21T10:00:01.000Z',
          error_code: null,
          cleanup_verified: null,
        }));
      } catch (err) {
        appendRejectedWithReparse = err && err.code === 'ERR_BUILDER_REPARSE_POINT';
      }
      ok('F29 记录目录被 junction 替换 → 写入拒绝且真实目录零落点', appendRejectedWithReparse && fs.readdirSync(realDir).length === 0, fs.readdirSync(realDir));
    }
    try { fs.rmSync(linkDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 尽力而为 */ }
    try { fs.rmSync(realDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 尽力而为 */ }
    scriptCreatedRecordDirs.delete(linkDir);
    scriptCreatedRecordDirs.delete(realDir);
  }

  // ------------------------------------------------------------------
  section('E 清理失败如实上报 + 现场无残留');
  // ------------------------------------------------------------------

  {
    const origCleanup = ISO.cleanupIsolation;
    let failRoot = null;
    ISO.cleanupIsolation = () => false;
    try {
      const rig = makeControllerRig();
      const job = makeJob();
      const out = await rig.run(job);
      ok('E1 清理失败 → cleanup_pending', out.receipt.status === 'cleanup_pending' && out.receipt.cleanup_verified === false, out.receipt);
      ok('E2 清理失败 → 稳定错误码', out.receipt.error_code === 'ERR_BUILDER_CLEANUP_FAILED', out.receipt.error_code);
      ok('E3 清理失败仍保留真实测试/diff 事实', out.receipt.test_passed === true && typeof out.receipt.diff_sha256 === 'string', out.receipt);
      failRoot = path.join(BUILDER_ROOT, job.run_id);
    } finally {
      ISO.cleanupIsolation = origCleanup;
      if (failRoot && fs.existsSync(failRoot)) {
        ISO.cleanupIsolation(failRoot);
      }
    }
  }

  {
    const residue = scriptCreatedIsolationResidue().length;
    ok('E4 脚本创建的隔离根无遗留', residue === 0, residue);
    // 只检查脚本亲自创建并记录的 Worker 临时目录；随后清走自己的残留。
    const workerResidue = scriptCreatedWorkerDirResidue();
    ok('E5 脚本创建的 Worker 临时目录无遗留', workerResidue.length === 0, workerResidue);
    cleanScriptCreatedWorkerDirs();
  }

  {
    const repoAfter = ISO.snapshotTreeHashes(REPO_ROOT, { ignoreDirs: ['.git', 'node_modules'] });
    ok('E6 主仓库逐文件 SHA 不变', JSON.stringify(repoBefore) === JSON.stringify(repoAfter));
    const gitAfter = execGitStatus();
    ok('E7 主仓库 Git 状态不变', gitAfter === gitBefore, `before=${JSON.stringify(gitBefore)} after=${JSON.stringify(gitAfter)}`);
  }

  {
    // M6B-3：脚本亲自创建的运行记录目录统一清走（先清后查）。
    cleanScriptCreatedRecordDirs();
    const recordDirResidue = [...scriptCreatedRecordDirs].filter((dir) => {
      try { return fs.existsSync(dir); } catch { return false; }
    });
    ok('E8 脚本创建的运行记录目录无遗留', recordDirResidue.length === 0, recordDirResidue);
  }

  // ------------------------------------------------------------------
  section('结果');
  // ------------------------------------------------------------------

  const total = passCount + failCount;
  console.log(`\n1..${total}`);
  if (failCount === 0) {
    console.log(`RESULT: PASS passed=${passCount} failed=0`);
  } else {
    console.log(`RESULT: FAIL passed=${passCount} failed=${failCount}`);
    for (const failure of failures) console.log(` - ${failure}`);
  }
  return failCount === 0 ? 0 : 1;
}

function eqLike(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

/** 轮询确认 PID 已退出（ESRCH 即退出；超时未退出返回 false）。 */
async function pidExited(pid, timeoutMs = 5000) {
  if (!pid) return false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

main()
  .then((code) => {
    // 用 exitCode 而非 process.exit：让缓冲的 stdout（E 节与 RESULT 汇总）完整落盘后再退出。
    process.exitCode = code;
  })
  .catch((err) => {
    console.error('VERIFY_CRASHED', err && err.code, err && err.message);
    console.error(err && err.stack);
    process.exitCode = 2;
  });
