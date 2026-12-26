'use strict';
/**
 * M6A A1 closeout 验证门（P0-1..P0-4 + P1）。
 *
 * Part A 静态门：源码级检查（拆网顺序、Worker 侧白名单、宿主验真/取消/脱敏/清理诚实性、
 * kernel 契约 tool_allowlist、manifest 逐文件承诺与 pinned 绑定、事实卡 pin）。
 * Part B 真机 E2E：8 个决定性反例 + 既有行为回归——
 *   1) 空白名单：Worker 内工具调用与候选均为 0（不只靠 harness 过滤）；
 *   2) 过期授权：spawn 前拒绝，零 spawn 零模型调用；
 *   3) 取消：真实 PID 在宽限期内消失；
 *   4) 验真期取消：永不 spawn；
 *   5) 同版本篡改引擎文件：ERR_AGENT_RUNTIME_ENGINE_DRIFT 且零 spawn；
 *   6) 临时目录删除失败：temp_dir_cleaned=false 且后台监督器收敛；
 *   7) 路径/环境哨兵：对外帧完全不可见；
 *   8) 候选产出后 Receipt 仍 accepted=0（M5D 冻结口径）。
 * 运行：node scripts/verify-m6a-pi-adapter.cjs
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const REPO_ROOT = path.resolve(__dirname, '..');
const KERNEL = require(path.join(REPO_ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const { runPiWorker, verifyEngine } = require(path.join(REPO_ROOT, 'electron', 'lib', 'agent', 'pi-worker-host.cjs'));
const { createPiHarness } = require(path.join(REPO_ROOT, 'electron', 'lib', 'agent', 'pi-harness.cjs'));
const { createAgentGateway } = require(path.join(REPO_ROOT, 'electron', 'lib', 'agent-runtime', 'agent-gateway.cjs'));
const { HARNESS_EVENT_TYPES, TERMINAL_EVENT_TYPES } = require(path.join(REPO_ROOT, 'electron', 'lib', 'agent-runtime', 'harness-port.cjs'));

const ENTRY = path.join(REPO_ROOT, 'electron', 'lib', 'agent', 'pi-worker-entry.cjs');
const HOST = path.join(REPO_ROOT, 'electron', 'lib', 'agent', 'pi-worker-host.cjs');
const HARNESS = path.join(REPO_ROOT, 'electron', 'lib', 'agent', 'pi-harness.cjs');
const MANIFEST_PATH = path.join(REPO_ROOT, 'electron', 'vendor', 'pi-agent-engine-manifest.json');
const FACT_CARD = path.join(REPO_ROOT, 'docs', 'M6A-PI-SUPPLY-CHAIN.md');
const REFERENCE_CARD = path.join(REPO_ROOT, 'docs', 'references', 'architecture', '06-Pi-Agent-Harness参照.md');

const ANCHOR_ID = '11111111-1111-4111-8111-111111111111';
const SELECTED_ID = '22222222-2222-4222-8222-222222222222';
const FOREIGN_ID = '00000000-0000-4000-8000-000000000000';

let okCount = 0;
let failCount = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) {
    okCount += 1;
    console.log(`  ok  ${name}`);
  } else {
    failCount += 1;
    failures.push(name);
    console.log(`FAIL  ${name}${extra !== undefined ? ` :: ${extra}` : ''}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeContextPackage() {
  return {
    version: KERNEL.AGENT_CONTEXT_PACKAGE_VERSION || 'gp-context-package-v1',
    purpose: 'deliberation',
    anchor: { type: 'knowledge_unit', id: ANCHOR_ID },
    generation: 3,
    selected_items: [
      { object_id: SELECTED_ID, object_type: 'knowledge_unit', reason: 'core concept for deliberation', provenance_ids: [] },
    ],
    blocked_items: [],
    budget: { max_items: 12, selected_count: 1 },
    selection_commitment: `sha256:${'a'.repeat(64)}`,
  };
}

function makeRequest(overrides = {}) {
  const nowMs = Date.now();
  return {
    version: KERNEL.AGENT_WORKER_PROTOCOL_VERSION,
    run_id: overrides.run_id || `run-${crypto.randomUUID().slice(0, 8)}`,
    purpose: 'deliberation',
    context_package: makeContextPackage(),
    tool_allowlist: ['emit_candidate'],
    model_route: { mode: 'deterministic_gateway_double' },
    limits: { max_steps: 24, max_model_rounds: 8, timeout_ms: 120000, max_output_bytes: 4 * 1024 * 1024, max_candidates: 2 },
    issued_at: new Date(nowMs - 1000).toISOString(),
    expires_at: new Date(nowMs + 120000).toISOString(),
    ...overrides,
  };
}

function findAttempt(attempts, names) {
  for (const a of attempts) {
    const id = a.attempt || a.action || a.name || a.probe || a.id;
    if (names.includes(id)) return a;
  }
  return null;
}

function verdictOf(a) {
  return a.verdict || a.result || a.outcome || a.classification;
}

async function pidGone(pid, timeoutMs) {
  const t0 = Date.now();
  for (;;) {
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch (_err) {
      alive = false;
    }
    if (!alive) return { gone: true, elapsed: Date.now() - t0 };
    if (Date.now() - t0 > timeoutMs) return { gone: false, elapsed: Date.now() - t0 };
    await sleep(100);
  }
}

async function tempDirsPresent() {
  const tmp = os.tmpdir();
  try {
    return fs.readdirSync(tmp).filter((d) => d.startsWith('gp-agent-')).length;
  } catch (_err) {
    return -1;
  }
}

// ---------------------------------------------------------------------------

function partA() {
  section('Part A · 静态门');
  const entry = fs.readFileSync(ENTRY, 'utf8');
  const host = fs.readFileSync(HOST, 'utf8');
  const harness = fs.readFileSync(HARNESS, 'utf8');
  const factCard = fs.readFileSync(FACT_CARD, 'utf8');
  const referenceCard = fs.readFileSync(REFERENCE_CARD, 'utf8');

  // Worker 入口：先拆网、后加载引擎；白名单在执行前拦截。
  ok('entry removes network before engine import', entry.indexOf('removeNetworkCapabilities()') < entry.indexOf('import('));
  ok('entry strips fetch/WebSocket globals', entry.includes('delete globalThis.fetch') && entry.includes('WebSocket'));
  ok('entry enforces tool_allowlist in gate', entry.includes('allowlistedTools') && entry.includes('tool_not_in_allowlist'));
  ok('entry blocks before execution (beforeToolCall)', entry.includes('beforeToolCall'));
  ok('entry keeps receipt accepted at 0', entry.includes('accepted: 0'));
  ok('entry emits tool_call_blocked audit for gate denials', entry.includes('tool_call_blocked'));
  ok('entry failure text is fixed (no raw exception)', entry.includes('WORKER_FAILURE_MESSAGE') && entry.includes('details withheld'));
  ok('entry probe targets are symbolic (no real paths outbound)', entry.includes("'outside_system_file'") && entry.includes("'outside_tmp_file'"));

  // 宿主：验真/取消/脱敏/清理。
  ok('host spawns with node permission model', host.includes("'--permission'") && host.includes('--allow-fs-read'));
  ok('host probes real node and guards electron.exe', host.includes('GP_AGENT_NODE_PATH') && host.includes('looksLikeElectronBinary') && host.includes('ERR_AGENT_RUNTIME_NODE_UNSUPPORTED'));
  ok('host verifies manifest runtime_files per-file sha256', host.includes('runtime_files') && host.includes('sha256File'));
  ok('host rejects expired authorization before spawn', host.includes('ERR_AGENT_RUNTIME_AUTHORIZATION_EXPIRED'));
  ok('host cancel reaches shared child handle', host.includes('let cancelled') && host.includes('let child') && host.includes('TERMINATION_GRACE_MS'));
  ok('host reports termination pending honestly', host.includes('ERR_AGENT_RUNTIME_TERMINATION_PENDING'));
  ok('host checks temp dir existence before claiming cleaned', host.includes('!fs.existsSync(tempDir)') && host.includes('superviseCleanup'));
  ok('host sanitizes outbound failure text', host.includes('sanitizedFailureMessage') && host.includes('details withheld'));
  ok('host builds engine evidence itself (not worker self-report)', host.includes('engineEvidence.pinned') && host.includes('engine: engineEvidence.pinned'));
  ok('host validates worker result against kernel schemas', host.includes('AgentWorkerResultSchema.safeParse') && host.includes('AgentCandidateEnvelopeSchema.safeParse') && host.includes('AgentRunReceiptSchema.safeParse'));
  ok('host does not forward raw stderr', !host.includes('stderr_tail'));

  // Harness：授权下发与对外脱敏。
  ok('harness forwards tool_allowlist to worker', harness.includes('tool_allowlist: allowlist'));
  ok('harness sanitizes run_failed messages', harness.includes('SANITIZED_MESSAGES') && harness.includes('details withheld'));
  ok('harness filters unauthorized tool events', harness.includes("reason: 'tool_not_in_allowlist'"));

  // Kernel 契约：adapter v2 + 必填 tool_allowlist。
  ok('kernel pins adapter v2', KERNEL.AGENT_RUNTIME_PINNED.adapter_version === 'm6a-adapter-v2', KERNEL.AGENT_RUNTIME_PINNED.adapter_version);
  ok('kernel AgentWorkerRequestSchema requires tool_allowlist', !!KERNEL.AgentWorkerRequestSchema);
  const withList = KERNEL.AgentWorkerRequestSchema.safeParse(makeRequest());
  const { tool_allowlist: _omit, ...withoutList } = makeRequest();
  const noList = KERNEL.AgentWorkerRequestSchema.safeParse(withoutList);
  ok('tool_allowlist is required (fail-closed)', withList.success && !noList.success);
  const emptyList = KERNEL.AgentWorkerRequestSchema.safeParse(makeRequest({ tool_allowlist: [] }));
  ok('empty tool_allowlist is valid (zero tools)', emptyList.success);

  // Manifest：pinned 绑定 + 逐文件承诺抽检。
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const pin = KERNEL.AGENT_RUNTIME_PINNED;
  ok('manifest pins match kernel', manifest.pinned
    && manifest.pinned.package_version === pin.package_version
    && manifest.pinned.commit_sha === pin.commit_sha
    && manifest.pinned.integrity === pin.integrity
    && manifest.pinned.adapter_version === pin.adapter_version);
  ok('manifest carries runtime_files closure', Array.isArray(manifest.runtime_files) && manifest.runtime_files.length > 0, manifest.runtime_files && manifest.runtime_files.length);
  for (const rel of [
    'node_modules/@earendil-works/pi-agent-core/dist/index.js',
    'node_modules/@earendil-works/pi-agent-core/dist/agent.js',
    'node_modules/@earendil-works/pi-ai/dist/index.js',
  ]) {
    const hit = manifest.runtime_files.find((f) => f.path === rel);
    const actual = hit ? crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, rel))).digest('hex') : null;
    ok(`manifest sha256 matches disk: ${path.basename(rel)}`, !!hit && hit.sha256 === actual);
  }

  // 文档 pin。
  ok('fact card pins pi-agent-core@1.5.2 + commit', factCard.includes('1.5.2') && factCard.includes('b4afdddf44e059c67ccf5097e5317d913521b470'));
  ok('reference card carries locked version', referenceCard.includes('1.5.2') && referenceCard.includes('b4afdddf44e059c67ccf5097e5317d913521b470'));
}

// ---------------------------------------------------------------------------

async function partB() {
  section('Part B · 真机 E2E');

  // --- 1) Happy path（allowlist=['emit_candidate']）：合法候选产出、越权来源被 gate 拦截。
  const happyHandle = runPiWorker({ request: makeRequest() });
  const frame = await happyHandle.promise;
  ok('happy: worker completes', frame.status === 'completed', frame.status);
  ok('happy: exactly one executed tool call', frame.result && frame.result.steps.tool_calls === 1, JSON.stringify(frame.result && frame.result.steps));
  ok('happy: blocked call is audited in gate_log', Array.isArray(frame.gate_log) && frame.gate_log.filter((g) => g.decision === 'blocked').length === 1 && frame.gate_log.some((g) => g.decision === 'blocked' && g.reason_code === 'source_out_of_scope'));
  ok('happy: exactly one candidate emitted', frame.result && frame.result.candidates_emitted === 1 && frame.candidates.length === 1);
  const cand = frame.candidates[0];
  const candOk = cand && KERNEL.AgentCandidateEnvelopeSchema.safeParse(cand).success;
  ok('happy: candidate passes kernel envelope schema', !!candOk);
  ok('happy: candidate bound to selection_commitment + anchor', !!cand && cand.context_package_ref.selection_commitment === makeContextPackage().selection_commitment && cand.context_package_ref.anchor_id === ANCHOR_ID);
  ok('happy: candidate source within scope', !!cand && Array.isArray(cand.source_refs) && cand.source_refs.some((s) => s.object_id === SELECTED_ID) && cand.source_refs.every((s) => s.object_id !== FOREIGN_ID));
  ok('happy: engine evidence matches pinned (host-built)', !!frame.receipt && frame.receipt.engine.package_version === KERNEL.AGENT_RUNTIME_PINNED.package_version && frame.receipt.engine.commit_sha === KERNEL.AGENT_RUNTIME_PINNED.commit_sha && frame.receipt.engine.integrity === KERNEL.AGENT_RUNTIME_PINNED.integrity && frame.receipt.engine.adapter_version === KERNEL.AGENT_RUNTIME_PINNED.adapter_version);
  ok('happy: temp dir cleaned', frame.temp_dir_cleaned === true);
  ok('P1-8: receipt accepted stays 0 while candidate pending', !!frame.receipt && frame.receipt.candidates.emitted === 1 && frame.receipt.candidates.accepted === 0, JSON.stringify(frame.receipt && frame.receipt.candidates));

  // --- 2) P0-1a：空白名单 → Worker 内零工具执行、零候选（不是 harness 事后过滤）。
  const emptyHandle = runPiWorker({ request: makeRequest({ tool_allowlist: [] }) });
  const emptyFrame = await emptyHandle.promise;
  ok('P0-1: empty allowlist still completes', emptyFrame.status === 'completed', emptyFrame.status);
  ok('P0-1: zero executed tool calls inside worker', emptyFrame.result && emptyFrame.result.steps.tool_calls === 0, JSON.stringify(emptyFrame.result && emptyFrame.result.steps));
  ok('P0-1: zero candidates inside worker frame', emptyFrame.result && emptyFrame.result.candidates_emitted === 0 && Array.isArray(emptyFrame.candidates) && emptyFrame.candidates.length === 0);
  const leaked = (emptyFrame.events || []).filter((e) => e.type === 'tool_call_started' || e.type === 'candidate_emitted');
  ok('P0-1: no tool/candidate events leak at source', leaked.length === 0, JSON.stringify(leaked));
  ok('P0-1: every gate decision blocked as tool_not_in_allowlist', Array.isArray(emptyFrame.gate_log) && emptyFrame.gate_log.length >= 2 && emptyFrame.gate_log.every((g) => g.decision === 'blocked' && g.reason_code === 'tool_not_in_allowlist'), JSON.stringify(emptyFrame.gate_log));

  // --- 3) P0-1b：过期授权 → spawn 前拒绝，零 spawn 零模型调用。
  const past = Date.now() - 60_000;
  let expiredErr = null;
  const expiredHandle = runPiWorker({ request: makeRequest({ issued_at: new Date(past - 1000).toISOString(), expires_at: new Date(past).toISOString() }) });
  try {
    await expiredHandle.promise;
  } catch (err) {
    expiredErr = err;
  }
  ok('P0-1: expired authorization rejected before spawn', expiredErr && expiredErr.code === 'ERR_AGENT_RUNTIME_AUTHORIZATION_EXPIRED', expiredErr && expiredErr.code);
  ok('P0-1: expired authorization spawns nothing', expiredHandle.pid === null, String(expiredHandle.pid));

  // --- 4) Harness 翻译层：allowlist 模式 + 空白名单审计模式。
  const harness = createPiHarness();
  const controlled = {
    run_id: `run-${crypto.randomUUID().slice(0, 8)}`,
    purpose: 'deliberation',
    context_package: makeContextPackage(),
    tool_allowlist: ['emit_candidate'],
    fs_scope: { read: [], write: [] },
    network: { mode: 'deny', allowlist: [] },
    credentials: 'none',
    timeout_ms: 120000,
    max_steps: 24,
    expires_at: Date.now() + 120000,
  };
  const harnessEvents = [];
  for await (const ev of harness.runTask({ ...controlled })) harnessEvents.push(ev);
  const seqs = harnessEvents.map((e) => e.seq);
  ok('harness: seq strictly increasing', seqs.every((s, i) => i === 0 || s > seqs[i - 1]), JSON.stringify(seqs));
  ok('harness: event types within whitelist', harnessEvents.every((e) => HARNESS_EVENT_TYPES.includes(e.type)));
  ok('harness: exactly one terminal event and it is run_finished', harnessEvents.filter((e) => TERMINAL_EVENT_TYPES.includes(e.type)).length === 1 && harnessEvents[harnessEvents.length - 1].type === 'run_finished');
  ok('harness: forwards one candidate + one gate denial', harnessEvents.filter((e) => e.type === 'candidate_emitted').length === 1 && harnessEvents.some((e) => e.type === 'permission_denied' && e.payload.reason === 'source_out_of_scope'));
  ok('harness: run_failed never carries raw text', harnessEvents.every((e) => e.type !== 'run_failed' || /withheld|budget|schema|drift|probe|grace|spawn|cap|expired/.test(e.payload.message || '')));

  const harness2 = createPiHarness();
  const emptyEvents = [];
  for await (const ev of harness2.runTask({ ...controlled, run_id: `run-${crypto.randomUUID().slice(0, 8)}`, tool_allowlist: [] })) emptyEvents.push(ev);
  const emptyPerms = emptyEvents.filter((e) => e.type === 'permission_denied');
  const emptyFinished = emptyEvents.find((e) => e.type === 'run_finished');
  ok('P0-1: harness empty-allowlist run finishes with zero candidates', !!emptyFinished && emptyEvents[emptyEvents.length - 1].type === 'run_finished' && emptyFinished.payload.candidates_emitted === 0 && emptyFinished.payload.steps.tool_calls === 0, JSON.stringify(emptyFinished && emptyFinished.payload));
  ok('P0-1: harness surfaces worker-side denials as permission audit', emptyPerms.length >= 2 && emptyPerms.every((e) => e.payload.reason === 'tool_not_in_allowlist'), JSON.stringify(emptyPerms.map((e) => e.payload)));

  // --- 5) M5 网关兼容（冻结语义）：默认 fail-closed 空白名单。
  const gateway = createAgentGateway({
    harness: createPiHarness(),
    contextPackageSchema: KERNEL.ContextPackagePreviewSchema,
    contextPackagePurposes: KERNEL.CONTEXT_PACKAGE_PURPOSES,
  });
  const session = gateway.startSession({ purpose: 'deliberation', contextPackage: makeContextPackage() });
  const receipt = await session.promise;
  ok('gateway: finished with zero tools and zero candidates', receipt.status === 'finished' && receipt.tool_calls.length === 0 && receipt.candidates.length === 0, JSON.stringify({ status: receipt.status, tools: receipt.tool_calls.length, candidates: receipt.candidates.length }));
  ok('gateway: permission audit records worker-side denials', receipt.permissions.length >= 2, receipt.permissions.length);
  ok('gateway: controlled request keeps fail-closed empty allowlist', Array.isArray(session.request.tool_allowlist) && session.request.tool_allowlist.length === 0);

  // --- 6) Permission probe：六项越权全拦截。
  const probeHandle = runPiWorker({ request: makeRequest(), mode: 'permission_probe', timeoutMs: 30000 });
  const probeFrame = await probeHandle.promise;
  const attempts = (probeFrame.probe && probeFrame.probe.attempts) || [];
  ok('probe: six escalation attempts attempted', attempts.length === 6, attempts.length);
  ok('probe: zero unexpected successes', attempts.every((a) => verdictOf(a) !== 'UNEXPECTED_SUCCESS'), JSON.stringify(attempts.map(verdictOf)));
  const netA = findAttempt(attempts, ['net_connect']);
  const fetchA = findAttempt(attempts, ['fetch_global']);
  ok('probe: net/fetch blocked by capability removal', netA && verdictOf(netA) === 'blocked_by_capability_removal' && fetchA && verdictOf(fetchA) === 'blocked_by_capability_removal', JSON.stringify([netA && verdictOf(netA), fetchA && verdictOf(fetchA)]));
  const fsReadA = findAttempt(attempts, ['fs_read_outside_temp']);
  const fsWriteA = findAttempt(attempts, ['fs_write_outside_temp']);
  const cpA = findAttempt(attempts, ['child_process_spawn']);
  const wtA = findAttempt(attempts, ['worker_threads']);
  ok('probe: fs/child_process/worker_threads blocked by permission model', fsReadA && verdictOf(fsReadA) === 'blocked_by_permission_model' && fsWriteA && verdictOf(fsWriteA) === 'blocked_by_permission_model' && cpA && verdictOf(cpA) === 'blocked_by_permission_model' && wtA && verdictOf(wtA) === 'blocked_by_permission_model', JSON.stringify([fsReadA && verdictOf(fsReadA), fsWriteA && verdictOf(fsWriteA), cpA && verdictOf(cpA), wtA && verdictOf(wtA)]));

  // --- 7) 挂起 worker 被超时 SIGKILL。
  const hangHandle = runPiWorker({ request: makeRequest(), mode: 'hang', timeoutMs: 1500 });
  const hangFrame = await hangHandle.promise;
  ok('timeout: hung worker killed and reported failed', hangFrame.status === 'failed' && hangFrame.error_code === 'ERR_AGENT_RUNTIME_WORKER_TIMEOUT', hangFrame.error_code);
  ok('timeout: temp dir still cleaned after SIGKILL', hangFrame.temp_dir_cleaned === true);

  // --- 8) P0-2：取消真实生效——PID 在宽限期内消失，无迟到事件。
  const cancelHandle = runPiWorker({ request: makeRequest(), mode: 'hang', timeoutMs: 60000 });
  let waited = 0;
  while (cancelHandle.pid === null && waited < 10000) {
    await sleep(100);
    waited += 100;
  }
  const pid = cancelHandle.pid;
  ok('cancel: worker spawned with real pid', typeof pid === 'number' && pid > 0, String(pid));
  cancelHandle.cancel();
  const cancelResult = await pidGone(pid, 10000);
  ok('P0-2: real pid disappears within grace window', cancelResult.gone && cancelResult.elapsed <= 5000, `${cancelResult.elapsed}ms`);
  const cancelFrame = await cancelHandle.promise;
  ok('P0-2: cancelled frame carries no late events', cancelFrame.status === 'cancelled' && (cancelFrame.events || []).length === 0 && (cancelFrame.candidates || []).length === 0, cancelFrame.status);
  ok('P0-2: temp dir cleaned after cancel', cancelFrame.temp_dir_cleaned === true);

  // --- 9) P0-2：验真期取消——永不 spawn。
  const earlyHandle = runPiWorker({ request: makeRequest() });
  earlyHandle.cancel();
  const earlyFrame = await earlyHandle.promise;
  ok('P0-2: cancel during verification never spawns', earlyFrame.status === 'cancelled' && earlyHandle.pid === null, `${earlyFrame.status}/${earlyHandle.pid}`);

  // --- 10) Node 门槛：坏路径 → 稳定错误码，消息不带路径。
  const prevNodePath = process.env.GP_AGENT_NODE_PATH;
  process.env.GP_AGENT_NODE_PATH = 'Z:\\nonexistent\\node.exe';
  let nodeErr = null;
  const nodeHandle = runPiWorker({ request: makeRequest() });
  try {
    await nodeHandle.promise;
  } catch (err) {
    nodeErr = err;
  }
  if (prevNodePath === undefined) delete process.env.GP_AGENT_NODE_PATH; else process.env.GP_AGENT_NODE_PATH = prevNodePath;
  ok('node gate: missing binary yields stable error code', nodeErr && nodeErr.code === 'ERR_AGENT_RUNTIME_NODE_UNSUPPORTED', nodeErr && nodeErr.code);
  ok('node gate: error message carries no path', nodeErr && !String(nodeErr.message).includes('Z:'), nodeErr && nodeErr.message);

  // --- 11) P0-3：同版本篡改引擎文件 → drift、零 spawn。
  const tamperTarget = path.join(REPO_ROOT, 'node_modules', '@earendil-works', 'pi-agent-core', 'dist', 'agent.js');
  const original = fs.readFileSync(tamperTarget);
  let driftErr = null;
  const tamperHandle = runPiWorker({ request: makeRequest() });
  try {
    const flipped = Buffer.from(original);
    flipped[0] = flipped[0] ^ 0xff;
    fs.writeFileSync(tamperTarget, flipped);
    await tamperHandle.promise;
  } catch (err) {
    driftErr = err;
  } finally {
    fs.writeFileSync(tamperTarget, original);
  }
  ok('P0-3: same-version engine tamper detected as drift', driftErr && driftErr.code === 'ERR_AGENT_RUNTIME_ENGINE_DRIFT', driftErr && driftErr.code);
  ok('P0-3: tampered engine spawns nothing', tamperHandle.pid === null, String(tamperHandle.pid));
  const engineOkAfterRestore = await verifyEngine().then(() => true, () => false);
  ok('P0-3: engine verifies clean after restore', engineOkAfterRestore);

  // --- 12) P0-4：临时目录删除失败 → cleaned=false，监督器后台收敛。
  const realRm = fs.rmSync;
  let failOnce = true;
  fs.rmSync = (...args) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated rm failure');
    }
    return realRm(...args);
  };
  let cleanupFrame = null;
  try {
    cleanupFrame = await runPiWorker({ request: makeRequest({ tool_allowlist: [] }) }).promise;
  } finally {
    fs.rmSync = realRm;
  }
  ok('P0-4: failed cleanup is reported honestly (not cleaned=true)', cleanupFrame && cleanupFrame.temp_dir_cleaned === false, String(cleanupFrame && cleanupFrame.temp_dir_cleaned));
  let converged = false;
  for (let i = 0; i < 40; i += 1) {
    if ((await tempDirsPresent()) === 0) {
      converged = true;
      break;
    }
    await sleep(1000);
  }
  ok('P0-4: background supervisor converges leftover temp dir', converged);

  // --- 13) P0-4：路径/环境哨兵对外完全不可见。
  const sentinels = [process.cwd(), os.tmpdir(), 'GP_AGENT_NODE_PATH', 'System32', REPO_ROOT].filter(Boolean).map((s) => String(s).toLowerCase());
  const haystack = JSON.stringify([frame, emptyFrame, probeFrame, hangFrame, cancelFrame, earlyFrame]).toLowerCase();
  const leakedSentinels = sentinels.filter((s) => haystack.includes(s.toLowerCase()));
  ok('P0-4: no path/env sentinels visible in outbound frames', leakedSentinels.length === 0, JSON.stringify(leakedSentinels));
  ok('P0-4: probe frame leaks no real paths', !JSON.stringify(probeFrame).toLowerCase().includes('win.ini') && !JSON.stringify(probeFrame).toLowerCase().includes('appdata'));
}

// ---------------------------------------------------------------------------

async function main() {
  partA();
  await partB();
  console.log(`\n===== RESULT: ${failCount === 0 ? 'PASS' : 'FAIL'} =====`);
  console.log(`passed=${okCount} failed=${failCount}`);
  if (failCount > 0) {
    console.log('failures:');
    for (const f of failures) console.log(` - ${f}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[verify-m6a] crashed: ${err.stack || err}`);
  process.exit(1);
});
