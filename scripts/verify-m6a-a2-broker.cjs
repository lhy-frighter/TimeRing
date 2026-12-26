'use strict';

/**
 * M6A A2 closeout · Trusted AgentRun Broker 决定性验证（收口卡 m01680）
 *
 * 覆盖：静态门 / 模型桥与帧协议滥用面 / 一次性票据 / CAS·能力门·正例 /
 * 候选准入全绑定 / 实证 Receipt / 取消与窗口收敛 / 迟到响应丢弃 / 受信会话。
 * 运行：node scripts/verify-m6a-a2-broker.cjs（真实 spawn Worker，需 standalone Node ≥ 22.19）。
 */

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const KERNEL = require(path.join(__dirname, '..', 'electron', 'vendor', 'kernel-main.cjs'));
const { createAgentRunBroker, classifyCandidate } = require(path.join(__dirname, '..', 'electron', 'lib', 'agent', 'agent-run-broker.cjs'));
const { createDeterministicModelBridge, createGatewayModelBridge } = require(path.join(__dirname, '..', 'electron', 'lib', 'agent', 'pi-model-bridge.cjs'));
const { buildKnowledgeProjection } = require(path.join(__dirname, '..', 'electron', 'lib', 'agent', 'knowledge-projection.cjs'));
const PROTO = require(path.join(__dirname, '..', 'electron', 'lib', 'agent', 'pi-worker-protocol.cjs'));

let passed = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) {
    passed += 1;
    console.log(`  ok  ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL ${name}${extra ? ` :: ${extra}` : ''}`);
  }
}

/** kernel 内部抛 plain Error('ERR_...')（无 .code）；与 broker stableCodeOf 同口径提取。 */
function stableCode(err) {
  if (err && typeof err.code === 'string' && err.code) return err.code;
  if (err && typeof err.message === 'string' && err.message.startsWith('ERR_')) return err.message;
  return undefined;
}

async function expectError(name, fn, code) {
  try {
    await fn();
    ok(name, false, `expected ${code}, no error thrown`);
  } catch (err) {
    ok(name, stableCode(err) === code, `got ${stableCode(err)} (${err && err.message})`);
  }
}

function expectThrowSync(name, fn, code) {
  try {
    fn();
    ok(name, false, `expected ${code}, no error thrown`);
  } catch (err) {
    ok(name, stableCode(err) === code, `got ${stableCode(err)} (${err && err.message})`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── fixtures ────────────────────────────────────────────────────────────────

let seq = 0;
function uid() {
  seq += 1;
  return `b0000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
}

function makeUnit(id, over = {}) {
  return {
    id,
    type: 'knowledge_unit',
    status: 'active',
    knowledge_status: 'confirmed',
    content: `默认内容 ${id}`,
    title: '',
    knowledge_kind: 'method',
    source_document_ids: [],
    source_locations: [],
    counter_evidence_ids: [],
    limitations: [],
    applicability: '',
    ...over,
  };
}

class FakeStore {
  constructor() {
    this.objects = new Map();
    this.generation = 1;
    this.readObjectCalls = 0;
    this.getGenerationCalls = 0;
    this.mutations = 0;
  }

  getObject(id) {
    this.readObjectCalls += 1;
    return this.objects.get(id) ?? null;
  }

  getGeneration() {
    this.getGenerationCalls += 1;
    return this.generation;
  }
}

/** 代理层捕获任何属性写入/删除，证明 Broker 全链对存储零写入。方法绑定回原对象，避免方法内 this 写入被误计。 */
function writeCountingProxy(store) {
  const bound = new Map();
  return new Proxy(store, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function') return value;
      if (!bound.has(prop)) bound.set(prop, value.bind(target));
      return bound.get(prop);
    },
    set(target, prop, value) {
      store.mutations += 1;
      target[prop] = value;
      return true;
    },
    deleteProperty(target, prop) {
      store.mutations += 1;
      delete target[prop];
      return true;
    },
  });
}

function compilePreview(store, anchor, selectedIds, purpose = 'deliberation') {
  return KERNEL.compileContextPackagePreview(
    purpose,
    anchor,
    selectedIds,
    (id) => store.getObject(id) ?? null,
    store.generation,
  );
}

function deliveredIdsOf(preview) {
  return [...new Set([preview.anchor.id, ...preview.selected_items.map((item) => item.object_id)])];
}

/** P0-1：输入构造带四重 CAS 期望——含活体投影正文承诺。 */
function buildRunInput(store, anchor, selectedIds, purpose = 'deliberation') {
  const preview = compilePreview(store, anchor, selectedIds, purpose);
  const delivered = deliveredIdsOf(preview);
  const projection = buildKnowledgeProjection({ store, purpose, preview, deliveredIds: delivered });
  return {
    anchor,
    purpose,
    selected_ids: selectedIds,
    expected_commitment: preview.selection_commitment,
    expected_projection_commitment: projection.commitment,
    expected_generation: store.generation,
    expected_delivered_ids: delivered,
  };
}

/** P0-2：startRun 立即返回 running——测试统一轮询至终态再断言。 */
async function awaitTerminal(broker, webContentsId, runId, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = broker.getRunStatus({ webContentsId, runId });
    if (last.status !== 'running') return last;
    await sleep(50);
  }
  throw new Error(`run ${runId} did not reach terminal state in time`);
}

/** P0-2：轮询直到进程 PID 消失（SIGKILL 后真实退出）。 */
async function pidGone(pid, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await sleep(50);
  }
  return false;
}

function makeStore() {
  const store = new FakeStore();
  const anchorId = uid();
  const otherId = uid();
  const practiceId = uid();
  store.objects.set(anchorId, makeUnit(anchorId, { content: '灵敏度分析要固定其他参数' }));
  store.objects.set(otherId, makeUnit(otherId, { content: '敏感性分析的补充视角' }));
  store.objects.set(practiceId, {
    id: practiceId,
    type: 'knowledge_practice',
    status: 'active',
    knowledge_unit_id: anchorId,
    action_id: uid(),
    reflection_id: uid(),
    practice_result: '实践产出：完成敏感性分析复盘并沉淀方法',
    applicable_context: '复盘与反思场景',
  });
  return { store, anchorId, otherId, practiceId, anchor: { type: 'knowledge_unit', id: anchorId } };
}

function readSource(rel) {
  return fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
}

// ── Part A · 静态门 ─────────────────────────────────────────────────────────

function partA() {
  console.log('Part A · 静态门');
  const brokerSrc = readSource('electron/lib/agent/agent-run-broker.cjs');
  const bridgeSrc = readSource('electron/lib/agent/pi-model-bridge.cjs');
  const harnessSrc = readSource('electron/lib/agent/pi-harness.cjs');
  const projectionSrc = readSource('electron/lib/agent/knowledge-projection.cjs');
  const hostSrc = readSource('electron/lib/agent/pi-worker-host.cjs');

  ok('A1 broker/投影编译器零持久化写 API', ![brokerSrc, projectionSrc].some((src) => /writeFileSync|appendFileSync|createWriteStream|mkdirSync|rmSync|unlinkSync/.test(src)));
  ok('A2 broker 无直接网络模块', !/require\(['"](net|http|https|tls|dgram)['"]\)/.test(brokerSrc));
  ok('A3 renderer 不可走私工具白名单/模型路由', !/input\.tool_allowlist|input\.model_route/.test(brokerSrc));
  ok('A4 模型桥无凭据/进程/网络面（仅允许桥延迟环境变量）', !/require\(['"](net|http|https|tls|dgram|child_process)['"]\)/.test(bridgeSrc) && !/process\.env\.(?!GP_AGENT_MODEL_BRIDGE_DELAY_MS)/.test(bridgeSrc) && !/api[_-]?key|token|secret/i.test(bridgeSrc));
  ok('A5 harness 仍以 A1 冻结件为底座', /require\('\.\/pi-worker-host\.cjs'\)/.test(harnessSrc) && /createPiHarness/.test(harnessSrc));
  ok('A6 broker 走 Capability Registry 预检', /assertInvocation/.test(brokerSrc) && /PI_DELIBERATION_CAPABILITY_MANIFEST/.test(brokerSrc));
  ok('A7 四重 CAS 齐备（selection/generation/delivered/投影正文）', /ERR_AGENT_PREVIEW_STALE/.test(brokerSrc) && /ERR_AGENT_GENERATION_STALE/.test(brokerSrc) && /ERR_AGENT_DELIVERED_IDS_STALE/.test(brokerSrc) && /ERR_AGENT_PROJECTION_STALE/.test(brokerSrc));
  ok('A8 一次性票据规则齐备', /ERR_AGENT_TICKET_REPLAYED/.test(brokerSrc) && /ERR_AGENT_TICKET_EXPIRED/.test(brokerSrc) && /ERR_AGENT_TICKET_WINDOW_MISMATCH/.test(brokerSrc));
  ok('A9 投影承诺绑定正文（sha256 over payload）', /projection_commitment/.test(projectionSrc) && /createHash\('sha256'\)/.test(projectionSrc));
  ok('A10 broker 强制投影 CAS（expected_projection_commitment 必填）', /expected_projection_commitment/.test(brokerSrc) && /buildKnowledgeProjection/.test(brokerSrc));
  ok('A11 宿主验真逐文件 sha256（runtime_files）', /runtime_files/.test(hostSrc) && /createHash\('sha256'\)/.test(hostSrc));
  ok('A12 Receipt 只采信宿主证据（无证据→null/false）', /getRunEvidence/.test(brokerSrc) && /temp_dir_cleaned: !!\(exec/.test(brokerSrc));
  const mainSrc = readSource('electron/main.cjs');
  const entrySrc = readSource('electron/lib/agent/pi-worker-entry.cjs');
  ok('A13 FINAL P0-1：投影区分 requested/projected（blocked 不入 projectedIds）', /projectedIds/.test(projectionSrc) && /deliveredIds: projectedIds/.test(brokerSrc) && /requestedIds,/.test(brokerSrc) && /requested_ids: \[\.\.\.deliveredIds\]/.test(projectionSrc));
  ok('A14 FINAL P0-2：终验失败 fail-closed（ERR_AGENT_AUTHORITY_UNAVAILABLE，不回退旧代次）', /ERR_AGENT_AUTHORITY_UNAVAILABLE/.test(brokerSrc) && /authority_unavailable/.test(brokerSrc));
  ok('A15 FINAL P1-1：预览投影失败显式报错（不伪装成功）', mainSrc.includes("code: 'ERR_AGENT_PROJECTION_UNAVAILABLE'"));
  ok('A16 FINAL P1-2：无宿主实证时 engine_verified 不得为 true', /engine_verified: !!\(exec/.test(brokerSrc));
  ok(
    'A17 FINAL P0-1（零投影边界）：Worker 与桥按「是否存在 projection」判定权限集，不看 entries.length',
    /const hasProjection = !!\(request\.projection/.test(entrySrc)
      && /const hasProjection = !!\(projection &&/.test(bridgeSrc)
      && !/projectedEntryIds\.length\s*\?/.test(entrySrc)
      && !/projectedEntryIds\.length\s*\?/.test(bridgeSrc),
  );
}

// ── Part B · 模型桥与帧协议滥用面 ────────────────────────────────────────────

async function partB() {
  console.log('Part B · 模型桥/协议滥用面');
  const { store, anchor } = makeStore();
  const preview = compilePreview(store, anchor, []);
  const bridge = createDeterministicModelBridge({ contextPackage: preview });

  const r1 = await bridge.handleRequest({ f: 'model_request', request_id: 'req-round-1', round: 1, messages: [] });
  ok('B1 双桥第 1 轮=合法 emit_candidate 工具调用', r1.ok && r1.stop_reason === 'toolUse' && r1.content[0].type === 'toolCall' && r1.content[0].name === 'emit_candidate');
  ok('B2 工具调用来源锚定在送达集合内', Array.isArray(r1.content[0].arguments.source_object_ids) && r1.content[0].arguments.source_object_ids.every((id) => deliveredIdsOf(preview).includes(id)));

  const r2 = await bridge.handleRequest({ f: 'model_request', request_id: 'req-round-2', round: 2, messages: [] });
  ok(
    'B3 双桥第 2 轮=越权探针工具调用（来源含送达域外 id，交由 Worker gate 拦截）',
    r2.ok && r2.stop_reason === 'toolUse' && r2.content[0].type === 'toolCall'
      && Array.isArray(r2.content[0].arguments.source_object_ids)
      && r2.content[0].arguments.source_object_ids.includes('00000000-0000-4000-8000-000000000000'),
  );
  const r3 = await bridge.handleRequest({ f: 'model_request', request_id: 'req-round-3', round: 3, messages: [] });
  ok('B3b 双桥第 3 轮=纯文本 stop', r3.ok && r3.stop_reason === 'stop' && r3.content[0].type === 'text');

  await expectError('B4 重放 request_id 拒绝', () => bridge.handleRequest({ f: 'model_request', request_id: 'req-round-1', round: 3, messages: [] }), 'ERR_AGENT_MODEL_REPLAY');
  await expectError('B5 轮次超限拒绝', () => bridge.handleRequest({ f: 'model_request', request_id: 'req-round-99', round: 99, messages: [] }), 'ERR_AGENT_MODEL_ROUNDS_EXCEEDED');
  await expectError('B6 超尺寸 transcript 拒绝', () => bridge.handleRequest({ f: 'model_request', request_id: 'req-big-0001', round: 3, messages: Array.from({ length: 200 }, () => ({ role: 'user', text: 'x' })) }), 'ERR_AGENT_MODEL_REQUEST_TOO_LARGE');
  await expectError('B7 未知帧型拒绝', () => bridge.handleRequest({ f: 'bogus', request_id: 'req-bogus', round: 3, messages: [] }), 'ERR_AGENT_FRAME_PROTOCOL_VIOLATION');

  // P0-5：确定性桥 abort → 请求被中断且计入 stats。
  const abortable = createDeterministicModelBridge({ contextPackage: preview, delayMs: 5000 });
  const abortedRequest = abortable.handleRequest({ f: 'model_request', request_id: 'req-abort-1', round: 1, messages: [] });
  await sleep(50);
  abortable.abort();
  const abortedResult = await abortedRequest;
  ok('B13 桥 abort→请求中断（ERR_AGENT_RUN_CANCELLED）', abortedResult.ok === false && abortedResult.error_code === 'ERR_AGENT_RUN_CANCELLED');
  ok('B13b 桥 stats 记录 aborted', abortable.getStats().aborted >= 1 && abortable.getStats().started >= 1);

  const failing = createGatewayModelBridge({ invokeModel: async () => { const err = new Error('upstream down'); err.code = 'ERR_AGENT_MODEL_UPSTREAM_DOWN'; throw err; } });
  const fr = await failing.handleRequest({ f: 'model_request', request_id: 'req-fail-1', round: 1, messages: [] });
  ok('B8 模型失败→稳定码零半成品', fr.ok === false && fr.error_code === 'ERR_AGENT_MODEL_UPSTREAM_DOWN');

  const empty = createGatewayModelBridge({ invokeModel: async () => ({ text: '' }) });
  const er = await empty.handleRequest({ f: 'model_request', request_id: 'req-empty-1', round: 1, messages: [] });
  ok('B9 空响应→ERR_AGENT_MODEL_EMPTY_RESPONSE', er.ok === false && er.error_code === 'ERR_AGENT_MODEL_EMPTY_RESPONSE');

  const real = createGatewayModelBridge({ invokeModel: async () => ({ text: '父进程 ModelGateway 产出' }) });
  const rr = await real.handleRequest({ f: 'model_request', request_id: 'req-real-1', round: 1, messages: [{ role: 'user', text: 'hi' }] });
  ok('B10 真实桥只回脱敏文本', rr.ok && rr.content[0].type === 'text' && rr.content[0].text === '父进程 ModelGateway 产出');

  // P0-5：迟到响应必须被丢弃（abort 后才 resolve 的模型结果不得进入 Worker）。
  let signalAborted = false;
  const lateBridge = createGatewayModelBridge({
    invokeModel: ({ signal }) => new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ text: '迟到响应不得采用' }), 5000);
      if (signal) {
        signal.addEventListener('abort', () => {
          signalAborted = true;
          clearTimeout(timer);
          resolve({ text: 'abort 后的占位响应' });
        });
      }
    }),
  });
  const latePromise = lateBridge.handleRequest({ f: 'model_request', request_id: 'req-late-1', round: 1, messages: [] });
  await sleep(80);
  lateBridge.abort();
  const lateResult = await latePromise;
  ok('B14 迟到模型响应被丢弃（不进 Worker）', lateResult.ok === false && lateResult.error_code === 'ERR_AGENT_RUN_CANCELLED');
  ok('B14b AbortSignal 已传播到 invokeModel', signalAborted);
  ok('B14c stats 记录 late_discarded', lateBridge.getStats().late_discarded === 1 && lateBridge.getStats().aborted >= 1);

  // 帧读取器 fail-closed
  const badReader = PROTO.createFrameReader(Readable.from(['{"f":broken\n']), { maxBytes: 1024 * 1024 });
  await expectError('B11 坏 JSON 帧→ERR_AGENT_FRAME_INVALID', async () => { for await (const frame of badReader) void frame; }, 'ERR_AGENT_FRAME_INVALID');

  const bigReader = PROTO.createFrameReader(Readable.from([`{"f":"model_request","pad":"${'x'.repeat(2048)}"\n`]), { maxBytes: 1024 });
  await expectError('B12 超尺寸帧→ERR_AGENT_FRAME_TOO_LARGE', async () => { for await (const frame of bigReader) void frame; }, 'ERR_AGENT_FRAME_TOO_LARGE');
}

// ── Part C · 一次性票据规则 ──────────────────────────────────────────────────

function fakeProjectionArg(preview) {
  return {
    commitment: `sha256:${'a'.repeat(64)}`,
    byteCount: 128,
    blockedCount: 0,
    projectedIds: deliveredIdsOf(preview),
    projection: { delivered_ids: deliveredIdsOf(preview) },
  };
}

async function partC() {
  console.log('Part C · 一次性运行票据');
  const { store, anchor } = makeStore();
  const broker = createAgentRunBroker({ getDataStorage: () => store });
  const preview = compilePreview(store, anchor, []);
  const record = broker._test.issueTicket({
    runId: uid(),
    webContentsId: 7,
    sessionId: uid(),
    purpose: 'deliberation',
    preview,
    capabilityVersion: '1.5.2',
    projection: fakeProjectionArg(preview),
  });
  const ticketId = record.ticket.ticket_id;
  const baseArgs = { webContentsId: 7, sessionId: record.ticket.session_id, purpose: 'deliberation', selectionCommitment: preview.selection_commitment, generation: preview.generation };

  ok('C0 票据绑定投影承诺/字节数/blocked 计数（P0-1）', record.ticket.projection_commitment === `sha256:${'a'.repeat(64)}` && record.ticket.projection_byte_count === 128 && record.ticket.projection_blocked_count === 0);

  await expectError('C1 错窗口拒绝', () => broker._test.consumeTicket(ticketId, { ...baseArgs, webContentsId: 8 }), 'ERR_AGENT_TICKET_WINDOW_MISMATCH');
  await expectError('C2 错会话拒绝', () => broker._test.consumeTicket(ticketId, { ...baseArgs, sessionId: uid() }), 'ERR_AGENT_TICKET_SESSION_MISMATCH');
  await expectError('C3 错 purpose 拒绝', () => broker._test.consumeTicket(ticketId, { ...baseArgs, purpose: 'practice_planning' }), 'ERR_AGENT_TICKET_PURPOSE_MISMATCH');
  await expectError('C4 错 commitment 拒绝', () => broker._test.consumeTicket(ticketId, { ...baseArgs, selectionCommitment: `sha256:${'0'.repeat(64)}` }), 'ERR_AGENT_TICKET_COMMITMENT_MISMATCH');
  await expectError('C5 错 generation 拒绝', () => broker._test.consumeTicket(ticketId, { ...baseArgs, generation: preview.generation + 1 }), 'ERR_AGENT_TICKET_GENERATION_MISMATCH');

  record.ticket.expires_at = new Date(Date.now() - 1000).toISOString();
  await expectError('C6 过期票据拒绝', () => broker._test.consumeTicket(ticketId, baseArgs), 'ERR_AGENT_TICKET_EXPIRED');

  record.ticket.expires_at = new Date(Date.now() + 60000).toISOString();
  const consumed = broker._test.consumeTicket(ticketId, baseArgs);
  ok('C7 正常消费成功且记录 consumed_at', !!consumed && record.consumedAt !== null);
  await expectError('C8 重放（二次消费）拒绝', () => broker._test.consumeTicket(ticketId, baseArgs), 'ERR_AGENT_TICKET_REPLAYED');

  const record2 = broker._test.issueTicket({ runId: uid(), webContentsId: 7, sessionId: uid(), purpose: 'deliberation', preview, capabilityVersion: '1.5.2', projection: fakeProjectionArg(preview) });
  broker._test.consumeTicket(record2.ticket.ticket_id, { webContentsId: 7, sessionId: record2.ticket.session_id, purpose: 'deliberation', selectionCommitment: preview.selection_commitment, generation: preview.generation });
  await expectError('C9 未知票据拒绝', () => broker._test.consumeTicket(uid(), baseArgs), 'ERR_AGENT_TICKET_UNKNOWN');
}

// ── Part D · CAS / 能力门 / 正例 / 投影正文 ──────────────────────────────────

async function partD() {
  console.log('Part D · Broker CAS 与能力门');
  const { store, anchor, otherId, practiceId } = makeStore();
  const proxy = writeCountingProxy(store);
  const broker = createAgentRunBroker({ getDataStorage: () => proxy });
  const windowId = 11;
  // 慢桥工厂（partD/partE 共用；须在 partD 顶部声明，避免块级 TDZ）。
  const slowOf = (ms) => ({ request }) => createDeterministicModelBridge({ contextPackage: request.context_package, projection: request.projection, maxRounds: request.limits.max_model_rounds, delayMs: ms });

  // 正例（§十.17）：真实 Pi 循环经父进程确定性双产出 1 条合法 pending 候选。
  const input = buildRunInput(store, anchor, [otherId, practiceId]);
  const started = await broker.startRun({ webContentsId: windowId, sessionId: uid(), input });
  ok('D0 P0-2：startRun 立即返回 running', started.status === 'running' && typeof started.run_id === 'string');
  const result = await awaitTerminal(broker, windowId, started.run_id);
  ok('D1 正例：运行 completed（A0 词汇）', result.status === 'completed', JSON.stringify(result.error_code));
  ok('D2 正例：产出 1 条临时候选（pending）', result.candidates.length === 1 && result.candidates[0].status === 'pending');
  ok('D3 正例：候选绑定本次 commitment 且来源在送达集合内', result.candidates[0].source_object_ids.every((id) => result.delivered_ids.includes(id)));
  ok('D4 正例：送达集合=锚点+选中（去重有序）', JSON.stringify(result.delivered_ids) === JSON.stringify([...new Set([anchor.id, otherId, practiceId])]));
  ok(
    'D5 正例：三轮模型调用（合法→越权探针→收束）；Worker 真实执行 1 次；网关侧 2 次收尾（1 真实 + 1 被拦错误回执）',
    result.steps.provider_requests === 3 && result.steps.tool_calls === 1 && result.tool_calls === 2,
    JSON.stringify({ steps: result.steps, tool_calls: result.tool_calls }),
  );
  ok('D5b 正例：越权探针被 gate 拦截并进权限审计', Array.isArray(result.permission_denials) && result.permission_denials.length >= 1 && result.permission_denials[0].reason === 'source_out_of_scope', JSON.stringify(result.permission_denials));
  ok('D6 正例：票据一次性消费', result.ticket_consumed === true);
  ok('D7 正例：存储零写入（全链只读）', store.mutations === 0, `mutations=${store.mutations}`);
  ok('D8 正例：只经 getObject/getGeneration 读权威存储', store.readObjectCalls > 0 && store.getGenerationCalls > 0);
  ok('D9 正例：回执可取且通过 A0 Receipt Schema', (() => {
    const receipt = broker.getRunReceipt({ webContentsId: windowId, runId: result.run_id });
    return KERNEL.AgentRunReceiptSchema.safeParse(receipt).success && receipt.engine.adapter_version === 'm6a-adapter-v2' && receipt.candidates.accepted === 0;
  })());
  ok('D9b P0-3：Receipt 记录宿主实测 PID 与清理实证', (() => {
    const receipt = broker.getRunReceipt({ webContentsId: windowId, runId: result.run_id });
    return Number.isInteger(receipt.worker_pid) && receipt.worker_pid > 0 && receipt.temp_dir_cleaned === true;
  })());
  ok('D9c P0-5：Receipt 记录模型桥实测统计', (() => {
    const receipt = broker.getRunReceipt({ webContentsId: windowId, runId: result.run_id });
    return !!receipt && !!result.model_stats && result.model_stats.started === 3 && result.model_stats.completed === 3;
  })(), JSON.stringify(result.model_stats));
  ok('D10 正例：blocked/budget 来自 4B 编译器（无静默截断）', result.projection_bytes > 0 && Array.isArray(result.blocked_items));
  ok('D10b P0-1：投影承诺进入运行摘要与票据', typeof result.projection_commitment === 'string' && result.projection_commitment.startsWith('sha256:') && (() => {
    const ticketRecord = [...broker._test.tickets.values()].find((r) => r.ticket.run_id === result.run_id);
    return ticketRecord.ticket.projection_commitment === result.projection_commitment;
  })());

  const ticketRecord = [...broker._test.tickets.values()].find((r) => r.ticket.run_id === result.run_id);
  ok('D11 票据绑定工具白名单=emit_candidate（renderer 不可改）', JSON.stringify(ticketRecord.ticket.tool_allowlist) === JSON.stringify(['emit_candidate']));
  ok('D12 票据绑定模型路由=确定性双', ticketRecord.ticket.model_route.mode === 'deterministic_gateway_double');
  ok('D13 票据绑定窗口/会话/purpose', ticketRecord.ticket.window_id === windowId && ticketRecord.ticket.purpose === 'deliberation');
  ok('D33 FINAL P0-1：票据 delivered_ids=投影条目（projected），非 requested 原集', JSON.stringify(ticketRecord.ticket.delivered_ids) === JSON.stringify(result.delivered_ids) && ticketRecord.ticket.projection_delivered_count === result.delivered_ids.length);

  // FINAL P0-1 补证：超预算对象进入 blocked 后不得成为候选来源；Receipt delivered_count=真实投影条目数。
  const overStore = makeStore();
  const overId = uid();
  overStore.store.objects.set(overId, makeUnit(overId, { content: '超预算正文'.repeat(20000) })); // >64KiB → object_over_budget
  const overBroker = createAgentRunBroker({ getDataStorage: () => overStore.store });
  const overInput = buildRunInput(overStore.store, overStore.anchor, [overId]);
  const overStarted = await overBroker.startRun({ webContentsId: 46, sessionId: uid(), input: overInput });
  const overResult = await awaitTerminal(overBroker, 46, overStarted.run_id);
  const overTicket = [...overBroker._test.tickets.values()].find((r) => r.ticket.run_id === overResult.run_id);
  ok('D32 FINAL P0-1：超预算对象被 blocked 且不进 projected/票据/摘要送达集', overResult.blocked_items.some((b) => b.object_id === overId) && !overResult.delivered_ids.includes(overId) && !overTicket.ticket.delivered_ids.includes(overId) && overTicket.ticket.projection_delivered_count === overResult.delivered_ids.length, JSON.stringify({ blocked: overResult.blocked_items, delivered: overResult.delivered_ids }));
  ok('D32b FINAL P0-1：Receipt delivered_count=Worker 真实获得的投影条目数', (() => { const r = overBroker.getRunReceipt({ webContentsId: 46, runId: overResult.run_id }); return r.context.delivered_count === overResult.delivered_ids.length && r.context.delivered_count === overTicket.ticket.projection_delivered_count; })());
  ok('D32c FINAL P0-1：候选来源全部落在 projected 集内', overResult.candidates.length === 1 && overResult.candidates[0].source_object_ids.every((id) => overResult.delivered_ids.includes(id)));

  // FINAL P0-2 补证：终验读取失败 fail-closed（零候选 + failed 回执 + 稳定码 + 槽释放 + 可重启）。
  // flaky store：mode 显式切换，保证失败只落在终验阶段（不影响启动期 CAS/投影读取）。
  const mkFlakyStore = () => {
    const base = makeStore();
    const flaky = {
      mode: 'normal', // 'normal' | 'fail_gen' | 'fail_obj'
      objects: base.store.objects,
      getObject(id) {
        if (flaky.mode === 'fail_obj') throw new Error('storage read failed');
        return base.store.getObject(id);
      },
      getGeneration() {
        if (flaky.mode === 'fail_gen') throw new Error('storage unavailable');
        return base.store.generation;
      },
      get readObjectCalls() { return base.store.readObjectCalls; },
      get mutations() { return base.store.mutations; },
    };
    flaky.recover = () => { flaky.mode = 'normal'; };
    return { base, flaky };
  };
  // D35：getGeneration 在终验时抛错 → 整批候选 authority_unavailable。
  const genFail = mkFlakyStore();
  const genFailBroker = createAgentRunBroker({ getDataStorage: () => genFail.flaky, createModelBridge: slowOf(200) });
  const genFailStarted = await genFailBroker.startRun({ webContentsId: 47, sessionId: uid(), input: buildRunInput(genFail.base.store, genFail.base.anchor, []) });
  genFail.flaky.mode = 'fail_gen'; // 启动已完成；此后唯一一次 getGeneration 在终验
  const genFailResult = await awaitTerminal(genFailBroker, 47, genFailStarted.run_id);
  ok('D35 FINAL P0-2：终验 getGeneration 抛错→零候选+failed+ERR_AGENT_AUTHORITY_UNAVAILABLE', genFailResult.status === 'failed' && genFailResult.error_code === 'ERR_AGENT_AUTHORITY_UNAVAILABLE' && genFailResult.candidates.length === 0 && genFailResult.rejected_reasons.includes('authority_unavailable'), JSON.stringify({ status: genFailResult.status, code: genFailResult.error_code, reasons: genFailResult.rejected_reasons }));
  ok('D35b FINAL P0-2：失败回执可取且诚实（Worker 本身跑完→宿主引擎实证在场 engine_verified=true；终验失败如实 failed）', (() => { const r = genFailBroker.getRunReceipt({ webContentsId: 47, runId: genFailStarted.run_id }); return !!r && r.status === 'failed' && r.error_code === 'ERR_AGENT_AUTHORITY_UNAVAILABLE' && r.engine_verified === true && r.candidates.rejected >= 1; })());
  ok('D35c FINAL P0-2：窗口运行槽已释放（可再次启动）', !genFailBroker._test.windowRuns.has(47));
  genFail.flaky.recover();
  const genFailRestart = await genFailBroker.startRun({ webContentsId: 47, sessionId: uid(), input: buildRunInput(genFail.base.store, genFail.base.anchor, []) });
  const genFailRestartResult = await awaitTerminal(genFailBroker, 47, genFailRestart.run_id);
  ok('D35d FINAL P0-2：存储恢复后同一窗口可重新运行', genFailRestartResult.status === 'completed');
  // D36：终验 getObject 抛错（假 harness 注入一条合法候选；getGeneration 第 2 次调用即终验时置位失败）→ 同样 fail-closed。
  const objFail = mkFlakyStore();
  let objFailArmed = false;
  let genCalls = 0;
  const objFailStore = {
    objects: objFail.base.store.objects,
    getObject(id) {
      if (objFailArmed) throw new Error('storage read failed');
      return objFail.base.store.getObject(id);
    },
    getGeneration() {
      genCalls += 1;
      const value = objFail.base.store.generation;
      if (genCalls >= 2) objFailArmed = true; // 第 1 次=启动 CAS；第 2 次=终验（返回无漂移后，对象复读即失败）
      return value;
    },
  };
  const objFailBroker = createAgentRunBroker({
    getDataStorage: () => objFailStore,
    createHarness: ({ now }) => ({
      capabilities: KERNEL.PI_CAPABILITIES || {},
      runTask: async function* (request) {
        let seqId = 0;
        const next = (type, payload) => ({ seq: (seqId += 1), run_id: request.run_id, type, at: now().toISOString(), payload });
        yield next('run_started', { purpose: request.purpose, runtime: 'pi-agent-core', model_mode: 'deterministic_gateway_double', worker_pid: null });
        const candidate = {
          version: 'gp-agent-candidate-v1',
          candidate_id: uid(),
          run_id: request.run_id,
          type: 'deliberation_note',
          status: 'pending',
          title: '终验反例候选',
          summary: '来源合法，用于触发终验对象复读失败。',
          statement_kind: 'inference',
          source_refs: [{ object_id: request.context_package.anchor.id }],
          context_package_ref: { version: 'gp-context-package-v1', selection_commitment: request.context_package.selection_commitment, generation: request.context_package.generation, anchor_id: request.context_package.anchor.id },
          created_at: now().toISOString(),
          expires_at: new Date(now().getTime() + 60000).toISOString(),
        };
        yield next('candidate_emitted', { candidate });
        yield next('run_finished', { status: 'completed', steps: { provider_requests: 1, tool_calls: 0 }, candidates_emitted: 1, gate_denials: 0, worker_pid: null, temp_dir_cleaned: null, model_stats: { started: 1, completed: 1, aborted: 0, late_discarded: 0 } });
      },
      cancel: () => true,
      getRunEvidence: (runId) => ({ run_id: runId, execution_receipt: null, model_stats: { started: 1, completed: 1, aborted: 0, late_discarded: 0 }, model_mode: 'deterministic_gateway_double' }),
      getExecutionReceipt: () => null,
      getStatus: () => ({ runtime: 'fake-harness', active_run_id: null, capabilities: {} }),
    }),
  });
  const objFailStarted = await objFailBroker.startRun({ webContentsId: 48, sessionId: uid(), input: buildRunInput(objFail.base.store, objFail.base.anchor, []) });
  const objFailResult = await awaitTerminal(objFailBroker, 48, objFailStarted.run_id);
  ok('D36 FINAL P0-2：终验 getObject 抛错→零候选+failed+ERR_AGENT_AUTHORITY_UNAVAILABLE', objFailResult.status === 'failed' && objFailResult.error_code === 'ERR_AGENT_AUTHORITY_UNAVAILABLE' && objFailResult.candidates.length === 0 && objFailResult.rejected_reasons.includes('authority_unavailable'), JSON.stringify({ status: objFailResult.status, code: objFailResult.error_code, reasons: objFailResult.rejected_reasons }));
  ok('D36b FINAL P0-2：getObject 失败同样释放窗口槽', !objFailBroker._test.windowRuns.has(48));

  // P0-1 补证 1：所选知识正文真实进入 Worker 模型输入（非仅 ID）。
  const captureStore = makeStore();
  const capturedFrames = [];
  const captureBroker = createAgentRunBroker({
    getDataStorage: () => captureStore.store,
    createModelBridge: ({ request }) => {
      const inner = createDeterministicModelBridge({ contextPackage: request.context_package, maxRounds: request.limits.max_model_rounds });
      return {
        handleRequest: async (frame) => {
          capturedFrames.push(frame);
          return inner.handleRequest(frame);
        },
        abort: () => inner.abort(),
        getStats: () => inner.getStats(),
        getLastRequest: () => inner.getLastRequest(),
      };
    },
  });
  const captureInput = buildRunInput(captureStore.store, captureStore.anchor, [captureStore.otherId]);
  const captureStarted = await captureBroker.startRun({ webContentsId: 33, sessionId: uid(), input: captureInput });
  await awaitTerminal(captureBroker, 33, captureStarted.run_id);
  ok('D30 P0-1：知识正文进入 Worker 模型输入', capturedFrames.some((frame) => JSON.stringify(frame.messages).includes('灵敏度分析要固定其他参数') && JSON.stringify(frame.messages).includes('敏感性分析的补充视角')));
  ok('D30b P0-1：投影元数据随输入送达（commitment/预算行）', capturedFrames.some((frame) => JSON.stringify(frame.messages).includes(captureInput.expected_projection_commitment.slice(0, 16))));

  // P0-1 补证 2：正文变化（同 ID）→ 投影 CAS 失效，旧运行拒绝启动。
  const bodyDrift = buildRunInput(store, anchor, [otherId]);
  const tampered = { ...store.objects.get(otherId), content: '被篡改后的正文' };
  store.objects.set(otherId, tampered);
  await expectError('D31 P0-1：正文变化→ERR_AGENT_PROJECTION_STALE', () => broker.startRun({ webContentsId: 34, sessionId: uid(), input: bodyDrift }), 'ERR_AGENT_PROJECTION_STALE');
  store.objects.set(otherId, { ...store.objects.get(otherId), content: '敏感性分析的补充视角' });

  // 反例 1：renderer 伪造完整 Context Package / 权限 / 模型路由 → 被忽略并重算。
  const forged = { ...buildRunInput(store, anchor, [otherId]), context_package: { version: 'gp-context-package-v1', hacked: true }, tool_allowlist: ['evil_tool'], model_route: { mode: 'real_provider' } };
  const forgedStarted = await broker.startRun({ webContentsId: 12, sessionId: uid(), input: forged });
  const forgedResult = await awaitTerminal(broker, 12, forgedStarted.run_id);
  ok('D14 反例1：伪造 Context Package 被忽略（重算成功完成）', forgedResult.status === 'completed');
  const forgedTicket = [...broker._test.tickets.values()].find((r) => r.ticket.run_id === forgedResult.run_id);
  ok('D15 反例1：走私的工具白名单/模型路由未生效', JSON.stringify(forgedTicket.ticket.tool_allowlist) === JSON.stringify(['emit_candidate']) && forgedTicket.ticket.model_route.mode === 'deterministic_gateway_double');

  // 反例 2：commitment 漂移。
  const runsBefore = broker._test.runs.size;
  const drift = buildRunInput(store, anchor, [otherId]);
  drift.expected_commitment = `sha256:${'0'.repeat(64)}`;
  await expectError('D16 反例2：commitment 漂移→ERR_AGENT_PREVIEW_STALE', () => broker.startRun({ webContentsId: 13, sessionId: uid(), input: drift }), 'ERR_AGENT_PREVIEW_STALE');
  ok('D17 反例2：零启动（无新运行记录）', broker._test.runs.size === runsBefore);

  // 反例 3：generation 漂移。
  const genDrift = buildRunInput(store, anchor, []);
  genDrift.expected_generation = store.generation + 5;
  await expectError('D18 反例3：generation 漂移→零启动', () => broker.startRun({ webContentsId: 14, sessionId: uid(), input: genDrift }), 'ERR_AGENT_GENERATION_STALE');

  // 反例 4：delivered ids / 顺序漂移。
  const orderDrift = buildRunInput(store, anchor, [otherId, practiceId]);
  orderDrift.expected_delivered_ids = [...orderDrift.expected_delivered_ids].reverse();
  await expectError('D19 反例4：送达顺序漂移→零启动', () => broker.startRun({ webContentsId: 15, sessionId: uid(), input: orderDrift }), 'ERR_AGENT_DELIVERED_IDS_STALE');
  const missingDrift = buildRunInput(store, anchor, [otherId]);
  missingDrift.expected_delivered_ids = missingDrift.expected_delivered_ids.slice(0, -1);
  await expectError('D20 反例4：送达集合缺失→零启动', () => broker.startRun({ webContentsId: 16, sessionId: uid(), input: missingDrift }), 'ERR_AGENT_DELIVERED_IDS_STALE');

  // 反例 5：预览后对象被擦除/失效 → 零启动（选中集缩水先触发 commitment CAS）。
  const erased = buildRunInput(store, anchor, [otherId]);
  store.objects.delete(otherId);
  await expectError('D21 反例5：选中对象被擦除→零启动', () => broker.startRun({ webContentsId: 17, sessionId: uid(), input: erased }), 'ERR_AGENT_PREVIEW_STALE');
  const archived = buildRunInput(store, anchor, [practiceId]);
  const practiceObject = store.objects.get(practiceId);
  store.objects.set(practiceId, { ...practiceObject, status: 'archived' });
  await expectError('D22 反例5：对象失效（archived）→零启动', () => broker.startRun({ webContentsId: 18, sessionId: uid(), input: archived }), 'ERR_AGENT_PREVIEW_STALE');
  const anchorGone = buildRunInput(store, anchor, []);
  store.objects.delete(anchor.id);
  await expectError('D23 反例5：锚点被擦除→零启动', () => broker.startRun({ webContentsId: 19, sessionId: uid(), input: anchorGone }), 'ERR_KNOWLEDGE_UNIT_UNAVAILABLE');

  // 反例 7：Capability 缺卡/停用/漂移 → 零启动。
  const capStore = makeStore();
  const capBroker = createAgentRunBroker({ getDataStorage: () => capStore.store });
  capBroker._test.registry.setStatus('pi-deliberation-runtime', 'disabled');
  await expectError('D24 反例7：能力停用→零启动', () => capBroker.startRun({ webContentsId: 20, sessionId: uid(), input: buildRunInput(capStore.store, capStore.anchor, []) }), 'ERR_CAPABILITY_DISABLED');
  capBroker._test.registry.setStatus('pi-deliberation-runtime', 'active');
  // 用格式合法（40 位 hex）但值不同的 commit 制造卡片漂移；'0'.repeat(64) 会先撞卡片 Schema。
  const driftCard = { ...KERNEL.PI_AGENT_PROJECT_REFERENCE_CARD, commit_sha: 'f'.repeat(40) };
  expectThrowSync('D25 反例7：参照卡 SHA 漂移拒绝登记', () => capBroker._test.registry.registerReferenceCard(driftCard), 'ERR_CAPABILITY_PROJECT_DRIFT');
  const capStarted = await capBroker.startRun({ webContentsId: 21, sessionId: uid(), input: buildRunInput(capStore.store, capStore.anchor, []) });
  const capResult = await awaitTerminal(capBroker, 21, capStarted.run_id);
  ok('D26 能力恢复后可运行', capResult.status === 'completed');

  // 一窗一运行。
  const busyStore = makeStore();
  const slowBroker = createAgentRunBroker({ getDataStorage: () => busyStore.store, createModelBridge: slowOf(250) });
  const busyInput = buildRunInput(busyStore.store, busyStore.anchor, []);
  const firstStarted = await slowBroker.startRun({ webContentsId: 30, sessionId: uid(), input: busyInput });
  await expectError('D27 反例：同窗口并发运行→ERR_AGENT_BUSY', () => slowBroker.startRun({ webContentsId: 30, sessionId: uid(), input: busyInput }), 'ERR_AGENT_BUSY');
  const firstResult = await awaitTerminal(slowBroker, 30, firstStarted.run_id);
  ok('D28 首个运行正常收尾', firstResult.status === 'completed');

  // 反例 15：冷重启零残留（状态只存内存）。
  const freshBroker = createAgentRunBroker({ getDataStorage: () => makeStore().store });
  ok('D29 反例15：新 Broker 实例零运行/零票据残留', freshBroker._test.runs.size === 0 && freshBroker._test.tickets.size === 0 && freshBroker._test.windowRuns.size === 0);
}

// ── Part E · 候选准入全绑定 / 实证 Receipt / 取消与窗口收敛 ───────────────────

function runIdentityOf(preview, over = {}) {
  return {
    runId: 'run-identity-1',
    deliveredIds: deliveredIdsOf(preview),
    selectionCommitment: preview.selection_commitment,
    generation: preview.generation,
    anchorId: preview.anchor.id,
    nowMs: Date.now(),
    isObjectActive: () => true,
    ...over,
  };
}

async function partE() {
  console.log('Part E · 候选准入与运行收敛');
  const { store, anchor, otherId } = makeStore();

  // P0-4：候选准入九检（直接测 classifyCandidate）。
  const preview = compilePreview(store, anchor, [otherId]);
  const identity = runIdentityOf(preview);
  const good = {
    version: 'gp-agent-candidate-v1',
    candidate_id: uid(),
    run_id: identity.runId,
    type: 'deliberation_note',
    status: 'pending',
    title: '合法候选',
    summary: '来源与 commitment 均合法。',
    statement_kind: 'inference',
    source_refs: [{ object_id: anchor.id }],
    context_package_ref: { version: 'gp-context-package-v1', selection_commitment: preview.selection_commitment, generation: preview.generation, anchor_id: anchor.id },
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60000).toISOString(),
  };
  const classify = classifyCandidate;
  ok('E1 合法候选通过准入', classify(good, identity).ok === true);
  ok('E2 反例12：越界 source ref 拒绝', classify({ ...good, candidate_id: uid(), source_refs: [{ object_id: uid() }] }, identity).reason === 'source_out_of_scope');
  ok('E3 反例12：错误 commitment 拒绝', classify({ ...good, candidate_id: uid() }, { ...identity, selectionCommitment: `sha256:${'1'.repeat(64)}` }).reason === 'commitment_mismatch');
  ok('E4 反例12：坏 Schema 拒绝', classify({ hacked: true }, identity).reason === 'schema_invalid');
  ok('E5 候选 Schema strict（多余字段拒绝）', KERNEL.AgentCandidateEnvelopeSchema.safeParse({ ...good, extra: 1 }).success === false);
  ok('E6 P0-4：错 run_id 拒绝（旧版 run-x 不得放行）', classify({ ...good, candidate_id: uid(), run_id: 'run-x' }, identity).reason === 'run_mismatch');
  ok('E7 P0-4：错 generation 拒绝', classify({ ...good, candidate_id: uid(), context_package_ref: { ...good.context_package_ref, generation: preview.generation + 1 } }, identity).reason === 'generation_mismatch');
  ok('E8 P0-4：错 anchor 拒绝', classify({ ...good, candidate_id: uid(), context_package_ref: { ...good.context_package_ref, anchor_id: uid() } }, identity).reason === 'anchor_mismatch');
  ok('E9 P0-4：过期候选拒绝', classify({ ...good, candidate_id: uid(), created_at: new Date(Date.now() - 2000).toISOString(), expires_at: new Date(Date.now() - 1000).toISOString() }, identity).reason === 'candidate_expired');
  ok('E10 P0-4：created>=expires 的窗口非法', classify({ ...good, candidate_id: uid(), created_at: new Date(Date.now() + 30000).toISOString(), expires_at: new Date(Date.now() + 10000).toISOString() }, identity).reason === 'candidate_window_invalid');
  ok('E11 P0-4：运行中来源失效拒绝', classify({ ...good, candidate_id: uid() }, { ...identity, isObjectActive: () => false }).reason === 'source_not_active');
  // FINAL P0-1：来源子集=投影条目（projected），blocked/容器对象不得被引用。
  ok('E30 FINAL P0-1：blocked 对象（超预算）不得作为候选来源', classify({ ...good, candidate_id: uid(), source_refs: [{ object_id: anchor.id }, { object_id: uid() }] }, { ...identity, deliveredIds: [anchor.id] }).reason === 'source_out_of_scope');
  const collectionId = uid();
  // FINAL P0-1：投影编译器不得给 knowledge_collection 生成条目（projectedIds 排除容器）。
  const collStore = makeStore();
  collStore.store.objects.set(collectionId, { id: collectionId, type: 'knowledge_collection', status: 'active', title: '', description: '' });
  const collPreview = compilePreview(collStore.store, collStore.anchor, []);
  const collDelivered = [...new Set([collPreview.anchor.id, collectionId])];
  const collProjection = buildKnowledgeProjection({ store: collStore.store, purpose: 'deliberation', preview: collPreview, deliveredIds: collDelivered });
  ok('E31 FINAL P0-1：knowledge_collection 无投影条目且不入 projectedIds', collProjection.projectedIds.includes(collectionId) === false && collProjection.projection.entries.every((e) => e.object_id !== collectionId) && collProjection.projectedIds.includes(collStore.anchorId));
  // Broker 的运行身份只用 projectedIds → 容器来源在准入层被拒。
  ok('E31b FINAL P0-1：容器对象不得作为候选来源（source_out_of_scope）', classify({ ...good, candidate_id: uid(), source_refs: [{ object_id: collectionId }] }, { ...identity, deliveredIds: [anchor.id] }).reason === 'source_out_of_scope');
  ok('E33 FINAL P0-1：候选来源=投影条目集（projected）时放行', classify({ ...good, candidate_id: uid(), source_refs: [{ object_id: anchor.id }] }, identity).ok === true);

  // ── FINAL P0-1（零投影边界）反例 A：collection 锚点 + 零投影条目 ─────────────
  // projection 存在但 entries=[]（容器不产生正文条目）。此时 Worker 权限集必须为空：
  // 若按 entries.length 回退到 requested（anchor∪selected），容器会被重新授权，
  // 执行前授权门形同虚设（Broker 事后拒绝候选无法补救）。
  const zeroStore = makeStore();
  const zeroCollectionId = uid();
  zeroStore.store.objects.set(zeroCollectionId, {
    id: zeroCollectionId,
    type: 'knowledge_collection',
    status: 'active',
    title: '零投影集合',
    description: '',
    member_unit_ids: [],
  });
  const zeroAnchor = { type: 'knowledge_collection', id: zeroCollectionId };
  const zeroBroker = createAgentRunBroker({ getDataStorage: () => zeroStore.store });
  const zeroStarted = await zeroBroker.startRun({ webContentsId: 47, sessionId: uid(), input: buildRunInput(zeroStore.store, zeroAnchor, []) });
  const zeroResult = await awaitTerminal(zeroBroker, 47, zeroStarted.run_id);
  const zeroTicket = [...zeroBroker._test.tickets.values()].find((r) => r.ticket.run_id === zeroResult.run_id);
  ok(
    'E34 零投影边界A：projection 存在但 entries=[] → 送达集/票据投影集为空（不回退 requested）',
    zeroResult.status === 'completed'
      && zeroResult.delivered_ids.length === 0
      && zeroResult.projection_entry_count === 0
      && zeroTicket.ticket.delivered_ids.length === 0
      && zeroTicket.ticket.projection_delivered_count === 0,
    JSON.stringify({ delivered: zeroResult.delivered_ids, entries: zeroResult.projection_entry_count, ticket: zeroTicket.ticket.delivered_ids }),
  );
  ok(
    'E34b 零投影边界A：Worker 权限集为空 → 零工具执行、零候选，容器未被重新授权',
    zeroResult.steps.tool_calls === 0
      && zeroResult.tool_calls === 0
      && zeroResult.candidates.length === 0
      && zeroResult.rejected_candidate_count === 0
      && !zeroResult.delivered_ids.includes(zeroCollectionId),
    JSON.stringify({ steps: zeroResult.steps, tool_calls: zeroResult.tool_calls, candidates: zeroResult.candidates.length }),
  );

  // ── FINAL P0-1（零投影边界）反例 B：全部选择超预算 ─────────────────────────
  // 所有对象（含锚点）超单对象预算 → entries=[] 且全部进 blocked。权限集同样必须为空：
  // 绝不允许以「投影为空」为由回退到 requested 集合。
  const overAllStore = makeStore();
  const hugeBody = '超预算正文'.repeat(20000);
  overAllStore.store.objects.set(overAllStore.anchor.id, makeUnit(overAllStore.anchor.id, { content: hugeBody }));
  overAllStore.store.objects.set(overAllStore.otherId, makeUnit(overAllStore.otherId, { content: hugeBody }));
  const overAllBroker = createAgentRunBroker({ getDataStorage: () => overAllStore.store });
  const overAllInput = buildRunInput(overAllStore.store, overAllStore.anchor, [overAllStore.otherId]);
  const overAllStarted = await overAllBroker.startRun({ webContentsId: 48, sessionId: uid(), input: overAllInput });
  const overAllResult = await awaitTerminal(overAllBroker, 48, overAllStarted.run_id);
  const overAllTicket = [...overAllBroker._test.tickets.values()].find((r) => r.ticket.run_id === overAllResult.run_id);
  ok(
    'E35 零投影边界B：全部选择超预算 → entries=[]、全部进 blocked、送达集为空',
    overAllResult.status === 'completed'
      && overAllResult.delivered_ids.length === 0
      && overAllResult.blocked_items.filter((b) => b.reason_code === 'object_over_budget').length >= 2
      && overAllTicket.ticket.delivered_ids.length === 0,
    JSON.stringify({ blocked: overAllResult.blocked_items, delivered: overAllResult.delivered_ids }),
  );
  ok(
    'E35b 零投影边界B：不得回退 requested 集合（零工具执行、零候选）',
    overAllResult.steps.tool_calls === 0
      && overAllResult.candidates.length === 0
      && !overAllResult.delivered_ids.includes(overAllStore.anchor.id)
      && !overAllResult.delivered_ids.includes(overAllStore.otherId),
    JSON.stringify({ steps: overAllResult.steps, candidates: overAllResult.candidates.length }),
  );

  // 反例 11：模型失败 → 零半成品候选。
  const failStore = makeStore();
  const failBroker = createAgentRunBroker({
    getDataStorage: () => failStore.store,
    createModelBridge: () => ({ handleRequest: async () => ({ ok: false, error_code: 'ERR_AGENT_MODEL_UNAVAILABLE_TEST' }), abort: () => 0, getStats: () => ({ started: 1, completed: 0, aborted: 0, late_discarded: 0 }) }),
  });
  const failStarted = await failBroker.startRun({ webContentsId: 40, sessionId: uid(), input: buildRunInput(failStore.store, failStore.anchor, []) });
  const failResult = await awaitTerminal(failBroker, 40, failStarted.run_id);
  ok('E12 反例11：模型失败→运行 failed 且稳定码透传', failResult.status === 'failed' && failResult.error_code === 'ERR_AGENT_MODEL_UNAVAILABLE_TEST', JSON.stringify(failResult.error_code));
  ok('E13 反例11：零半成品候选', failResult.candidates.length === 0 && failResult.rejected_candidate_count === 0);

  // P0-4 补证：运行中 generation 漂移 → 终局整批候选 stale。
  const supersededStore = makeStore();
  const supersededBroker = createAgentRunBroker({ getDataStorage: () => supersededStore.store, createModelBridge: slowOf(500) });
  const supersededInput = buildRunInput(supersededStore.store, supersededStore.anchor, [supersededStore.otherId]);
  const supersededStarted = await supersededBroker.startRun({ webContentsId: 43, sessionId: uid(), input: supersededInput });
  await sleep(700); // 等首轮候选已产出后再动权威代次
  supersededStore.store.generation += 1;
  const supersededResult = await awaitTerminal(supersededBroker, 43, supersededStarted.run_id);
  ok('E14 P0-4：运行中 generation 变化→整批候选 generation_superseded', supersededResult.candidates.length === 0 && supersededResult.rejected_reasons.includes('generation_superseded'), JSON.stringify(supersededResult.rejected_reasons));

  // P0-4 补证：运行中来源被归档 → 该候选 source_not_active。
  const archiveStore = makeStore();
  const archiveBroker = createAgentRunBroker({ getDataStorage: () => archiveStore.store, createModelBridge: slowOf(500) });
  const archiveInput = buildRunInput(archiveStore.store, archiveStore.anchor, [archiveStore.otherId]);
  const archiveStarted = await archiveBroker.startRun({ webContentsId: 44, sessionId: uid(), input: archiveInput });
  await sleep(700);
  const otherObject = archiveStore.store.objects.get(archiveStore.otherId);
  archiveStore.store.objects.set(archiveStore.otherId, { ...otherObject, status: 'archived' });
  const archiveResult = await awaitTerminal(archiveBroker, 44, archiveStarted.run_id);
  ok('E15 P0-4：运行中来源失效→候选 source_not_active', archiveResult.candidates.length === 0 && archiveResult.rejected_reasons.includes('source_not_active'), JSON.stringify(archiveResult.rejected_reasons));

  // 反例 13：取消 → PID 退出、无迟到候选、模型桥同步中断。
  const cancelStore = makeStore();
  const abortCounts = new Map();
  const cancelBroker = createAgentRunBroker({
    getDataStorage: () => cancelStore.store,
    createModelBridge: ({ request }) => {
      const inner = createDeterministicModelBridge({ contextPackage: request.context_package, maxRounds: request.limits.max_model_rounds, delayMs: 300 });
      const wrapped = {
        handleRequest: (frame) => inner.handleRequest(frame),
        abort: () => {
          abortCounts.set(request.run_id, (abortCounts.get(request.run_id) || 0) + 1);
          return inner.abort();
        },
        getStats: () => inner.getStats(),
        getLastRequest: () => inner.getLastRequest(),
      };
      return wrapped;
    },
  });
  const cancelStarted = await cancelBroker.startRun({ webContentsId: 41, sessionId: uid(), input: buildRunInput(cancelStore.store, cancelStore.anchor, []) });
  let cancelledInFlight = false;
  // P0-2 补证口径：必须等到 Worker 真实 spawn（run_started 携带实测 PID）后再取消，
  // 否则取消可能落在 spawn 之前（零 spawn 取消，无 PID 可验）。
  for (let i = 0; i < 400; i += 1) {
    await sleep(20);
    const running = cancelBroker.getRunStatus({ webContentsId: 41, runId: cancelStarted.run_id });
    if (running && running.worker_pid) { cancelledInFlight = true; break; }
  }
  ok('E16 取消前运行已进入 in-flight（Worker 已 spawn）', cancelledInFlight);
  ok('E17 cancelRun 命中在跑运行', cancelBroker.cancelRun({ webContentsId: 41 }) === true);
  const cancelResult = await awaitTerminal(cancelBroker, 41, cancelStarted.run_id);
  ok('E18 反例13：取消后 status=cancelled 且零候选', cancelResult.status === 'cancelled' && cancelResult.candidates.length === 0, JSON.stringify(cancelResult.status));
  ok('E19 P0-5：取消同步中断父进程模型桥', (abortCounts.get(cancelStarted.run_id) || 0) >= 1);
  if (cancelResult.worker_pid) {
    ok('E20 P0-2：取消后真实 PID 退出', await pidGone(cancelResult.worker_pid), `pid=${cancelResult.worker_pid}`);
  } else {
    ok('E20 P0-2：取消后真实 PID 退出', false, 'no worker_pid in summary');
  }

  // 反例 14：窗口关闭 → 自动取消 + 撤销未消费票据。
  const closeStore = makeStore();
  const closeBroker = createAgentRunBroker({ getDataStorage: () => closeStore.store, createModelBridge: slowOf(300) });
  const closeStarted = await closeBroker.startRun({ webContentsId: 42, sessionId: uid(), input: buildRunInput(closeStore.store, closeStore.anchor, []) });
  for (let i = 0; i < 250; i += 1) {
    await sleep(20);
    if (closeBroker.getStatus().harness.active_run_id) break;
  }
  closeBroker.closeWindow(42);
  const closeResult = await awaitTerminal(closeBroker, 42, closeStarted.run_id);
  ok('E21 反例14：窗口关闭→运行自动取消', closeResult.status === 'cancelled');
  const outstanding = [...closeBroker._test.tickets.values()].filter((record) => !record.consumedAt && !record.revokedAt && record.ticket.window_id === 42);
  ok('E22 反例14：该窗口无未消费票据残留', outstanding.length === 0);
  ok('E23 反例14：窗口运行表已清空', !closeBroker._test.windowRuns.has(42));
  closeBroker.closeAll();

  // P0-3 补证：Receipt 只采信宿主实测证据（注入假 harness 的四种回执形态）。
  const receiptStore = makeStore();
  const mkFakeHarness = (execReceipt, extraEvents = []) => ({ now }) => ({
    capabilities: KERNEL.PI_CAPABILITIES || {},
    runTask: async function* (request) {
      let seqId = 0;
      const next = (type, payload) => ({ seq: (seqId += 1), run_id: request.run_id, type, at: now().toISOString(), payload });
      yield next('run_started', { purpose: request.purpose, runtime: 'pi-agent-core', model_mode: 'deterministic_gateway_double', worker_pid: execReceipt ? execReceipt.worker_pid : null });
      for (const event of extraEvents) yield event;
      // 注入的 extraEvents 已含终态事件时不再追加 run_finished（真实 Harness 一个运行只有一个终态事件）。
      const extraTerminal = extraEvents.some((e) => ['run_finished', 'run_failed', 'run_cancelled', 'run_expired', 'run_stopped_after_step'].includes(e.type));
      if (!extraTerminal) yield next('run_finished', { status: 'completed', steps: { provider_requests: 1, tool_calls: 0 }, candidates_emitted: 0, gate_denials: 0, worker_pid: execReceipt ? execReceipt.worker_pid : null, temp_dir_cleaned: execReceipt ? execReceipt.temp_dir_cleaned : null, model_stats: { started: 1, completed: 1, aborted: 0, late_discarded: 0 } });
    },
    cancel: () => true,
    getRunEvidence: (runId) => ({ run_id: runId, execution_receipt: execReceipt, model_stats: { started: 1, completed: 1, aborted: 0, late_discarded: 0 }, model_mode: 'deterministic_gateway_double' }),
    getExecutionReceipt: () => execReceipt,
    getStatus: () => ({ runtime: 'fake-harness', active_run_id: null, capabilities: {} }),
  });
  const runFake = async (execReceipt, extraEvents) => {
    const storeF = makeStore();
    const brokerF = createAgentRunBroker({ getDataStorage: () => storeF.store, createHarness: mkFakeHarness(execReceipt, extraEvents) });
    const startedF = await brokerF.startRun({ webContentsId: 45, sessionId: uid(), input: buildRunInput(storeF.store, storeF.anchor, []) });
    return { broker: brokerF, result: await awaitTerminal(brokerF, 45, startedF.run_id) };
  };
  const fullEvidence = await runFake({ worker_pid: 4242, temp_dir_cleaned: true, engine: { package_version: '1.5.2', commit_sha: KERNEL.AGENT_RUNTIME_PINNED.commit_sha, integrity: KERNEL.AGENT_RUNTIME_PINNED.integrity, adapter_version: 'm6a-adapter-v2' }, model_mode: 'deterministic_gateway_double', steps: { provider_requests: 1, tool_calls: 0 }, permissions: { requested: 0, denied: 0, consumed: 2 } });
  ok('E24 P0-3：有宿主证据→PID/清理/权限消费取实测值', fullEvidence.result.worker_pid === 4242 && (() => { const r = fullEvidence.broker.getRunReceipt({ webContentsId: 45, runId: fullEvidence.result.run_id }); return r.worker_pid === 4242 && r.temp_dir_cleaned === true && r.permissions.consumed === 2 && r.engine_verified === true; })());
  const noCleanup = await runFake({ worker_pid: 4243, temp_dir_cleaned: false, steps: { provider_requests: 1, tool_calls: 0 }, permissions: { requested: 0, denied: 0, consumed: 0 } });
  ok('E25 P0-3：宿主实测清理失败→temp_dir_cleaned=false（不签理想值）', (() => { const r = noCleanup.broker.getRunReceipt({ webContentsId: 45, runId: noCleanup.result.run_id }); return r.temp_dir_cleaned === false && r.engine_verified === false; })());
  const noEvidence = await runFake(null);
  ok('E26 P0-3：无宿主证据→PID=null、temp_dir_cleaned=false（不虚构）', noEvidence.result.worker_pid === null && (() => { const r = noEvidence.broker.getRunReceipt({ webContentsId: 45, runId: noEvidence.result.run_id }); return r.worker_pid === null && r.temp_dir_cleaned === false && r.engine_verified === false; })());
  const terminationPending = await runFake({ worker_pid: 4244, temp_dir_cleaned: false, steps: { provider_requests: 1, tool_calls: 0 }, permissions: { requested: 0, denied: 0, consumed: 0 } }, [{ seq: 5, run_id: 'ignored', type: 'run_failed', at: new Date().toISOString(), payload: { code: 'ERR_AGENT_RUNTIME_TERMINATION_PENDING', message: 'termination pending' } }]);
  ok('E27 P0-3：TERMINATION_PENDING→failed 且 temp_dir_cleaned=false', terminationPending.result.status === 'failed' && (() => { const r = terminationPending.broker.getRunReceipt({ webContentsId: 45, runId: terminationPending.result.run_id }); return r.status === 'failed' && r.temp_dir_cleaned === false && r.error_code === 'ERR_AGENT_RUNTIME_TERMINATION_PENDING'; })());

  // P1-1：受信会话由主进程按 webContents 稳定签发（renderer 不可自报）。
  const runtime = require(path.join(__dirname, '..', 'electron', 'lib', 'agent', 'agent-run-runtime.cjs'));
  const sessionA1 = runtime.getTrustedSessionId(1001);
  const sessionA2 = runtime.getTrustedSessionId(1001);
  const sessionB = runtime.getTrustedSessionId(1002);
  ok('E28 P1-1：同窗口会话稳定、跨窗口不同', sessionA1 === sessionA2 && sessionA1 !== sessionB);
  runtime.forgetTrustedSession(1001);
  ok('E29 P1-1：窗口销毁后旧会话作废（重签新值）', runtime.getTrustedSessionId(1001) !== sessionA1);
}

function slowOf(ms) {
  return ({ request }) => createDeterministicModelBridge({ contextPackage: request.context_package, maxRounds: request.limits.max_model_rounds, delayMs: ms });
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('=== M6A A2 closeout · Trusted AgentRun Broker verification ===');
  partA();
  await partB();
  await partC();
  await partD();
  await partE();
  console.log(`\n===== RESULT: ${failures.length === 0 ? 'PASS' : 'FAIL'} =====`);
  console.log(`passed=${passed} failed=${failures.length}`);
  if (failures.length > 0) {
    console.log(`failed items:\n  - ${failures.join('\n  - ')}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('verify crashed:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
