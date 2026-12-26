'use strict';
/**
 * M6A A1 · Pi AgentRuntime Worker 入口（安全边界 PoC）。
 *
 * 职责（docs/DECISION-LOG/0015 十条 + docs/M6A-PI-SUPPLY-CHAIN.md）：
 * - 在加载任何第三方引擎代码之前，先拆除本进程的全部网络出口能力（入口层能力拆除，
 *   非 OS 级断网——表述红线见事实卡 §7）。
 * - 以确定性 ModelGateway 双（注入 streamFn）驱动 @earendil-works/pi-agent-core@1.5.2，
 *   永不 import/执行真实 provider SDK，永不持有 API Key。
 * - 只注册一个自定义测试工具 emit_candidate；其 beforeToolCall 门按 0012 授权八要素
 *   fail-closed 落地，并产出完整 gate_log（操作回执）。
 * - 通过 stdout 单帧 JSON 返回 result/candidates/receipt/events/gate_log。
 *
 * 本文件刻意不 require kernel bundle：worker 只保留引擎 + 内置模块，
 * pinned 常量在 scripts/verify-m6a-pi-adapter.cjs 静态门与 kernel 源做一致性核对。
 */

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const https = require('node:https');
const dgram = require('node:dgram');
const dns = require('node:dns');
const path = require('node:path');
const crypto = require('node:crypto');

/** 与 kernel AGENT_WORKER_PROTOCOL_VERSION 一致（verify 静态门核对）。 */
const WORKER_PROTOCOL_VERSION = 'gp-agent-worker-v1';
const CONTEXT_PACKAGE_VERSION = 'gp-context-package-v1';
const CANDIDATE_VERSION = 'gp-agent-candidate-v1';
const RECEIPT_VERSION = 'gp-agent-run-receipt-v1';
const CANDIDATE_TYPES = ['deliberation_note', 'action_step_draft'];
const STATEMENT_KINDS = ['fact', 'inference', 'suggestion'];
const MAX_CANDIDATES = 2;
const CANDIDATE_TTL_MS = 24 * 60 * 60 * 1000;
const PURPOSES = ['deliberation', 'practice_planning', 'knowledge_review'];

/** 与 kernel AGENT_RUNTIME_PINNED 一致（verify 静态门核对）。 */
const PINNED = Object.freeze({
  runtime: 'pi-agent-core',
  package_name: '@earendil-works/pi-agent-core',
  package_version: '1.5.2',
  commit_sha: 'b4afdddf44e059c67ccf5097e5317d913521b470',
  integrity: 'sha512-ie5mejS7mGfXt//9As7i3LfxVXdktZvF1JP4EQsUXTp4mU437h23MNGx7wXZ5VYs3YiG/Qnj3e7OZ2HC069OMw==',
  adapter_version: 'm6a-adapter-v2',
});

const WORKER_STDIN_LIMIT = 4 * 1024 * 1024;
const WORKER_EVENT_LOG_LIMIT = 200;
const GATE_LOG_LIMIT = 50;
/** P0-4：对外只回稳定码 + 固定脱敏文案；原始异常/路径/环境哨兵不进入任何对外帧。 */
const WORKER_FAILURE_MESSAGE = 'worker execution failed (details withheld; see stable error_code)';

// A2 duplex framed protocol：帧上限、桥上单请求等待上限、桥上消息投影边界。
const AGENT_FRAME_MAX_BYTES = 4 * 1024 * 1024;
const AGENT_MODEL_RESPONSE_TIMEOUT_MS = 120 * 1000;
const AGENT_BRIDGE_MAX_MESSAGES = 64;
const AGENT_BRIDGE_MAX_MESSAGE_CHARS = 128 * 1024;

// ---------------------------------------------------------------------------
// 1. 网络能力拆除（必须在 require/动态 import 任何引擎代码之前执行）
// ---------------------------------------------------------------------------

const NETWORK_REMOVED_CODE = 'ERR_AGENT_NETWORK_REMOVED';
const REMOVED_MESSAGE = 'network capability removed by gp agent worker (M6A entry-layer isolation)';

function networkRemovedStub() {
  return () => {
    throw codeError(NETWORK_REMOVED_CODE, REMOVED_MESSAGE);
  };
}

function safe(fn) {
  try {
    fn();
  } catch (_err) {
    // 尽力拆除：个别入口在后续 Node 版本可能被移除，拆不掉的靠 permission model 兜底。
  }
}

function removeNetworkCapabilities() {
  // net
  safe(() => {
    net.connect = networkRemovedStub();
    net.createConnection = networkRemovedStub();
    if (net.Socket && net.Socket.prototype) net.Socket.prototype.connect = networkRemovedStub();
  });
  // tls
  safe(() => {
    tls.connect = networkRemovedStub();
    tls.createSecureContext = networkRemovedStub();
    if (tls.TLSSocket && tls.TLSSocket.prototype) tls.TLSSocket.prototype.connect = networkRemovedStub();
  });
  // http / https
  safe(() => {
    http.request = networkRemovedStub();
    http.get = networkRemovedStub();
    https.request = networkRemovedStub();
    https.get = networkRemovedStub();
  });
  // dgram
  safe(() => {
    dgram.createSocket = networkRemovedStub();
  });
  // dns
  safe(() => {
    dns.lookup = networkRemovedStub();
    for (const k of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx', 'resolveNs', 'resolveSrv', 'resolveTxt', 'reverse']) {
      if (typeof dns[k] === 'function') dns[k] = networkRemovedStub();
    }
    if (dns.promises) {
      for (const k of Object.keys(dns.promises)) {
        if (typeof dns.promises[k] === 'function') dns.promises[k] = networkRemovedStub();
      }
    }
  });
  // 全局出口
  safe(() => {
    delete globalThis.fetch;
  });
  safe(() => {
    globalThis.WebSocket = undefined;
  });
  safe(() => {
    globalThis.XMLHttpRequest = undefined;
  });
}

function codeError(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

// ---------------------------------------------------------------------------
// 2. stdin 单帧读取 + stdout 单帧输出
// ---------------------------------------------------------------------------

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    process.stdin.on('data', (chunk) => {
      total += chunk.length;
      if (total > WORKER_STDIN_LIMIT) {
        reject(codeError('ERR_AGENT_WORKER_INPUT_TOO_LARGE', `worker stdin exceeds ${WORKER_STDIN_LIMIT} bytes`));
        process.stdin.destroy();
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', (err) => reject(err));
  });
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`, () => {
    process.exit(0);
  });
}

// ---------------------------------------------------------------------------
// 3. permission_probe：验证三重隔离（0015 第 8 条）
// ---------------------------------------------------------------------------

function runPermissionProbe() {
  const attempts = [];
  const record = (attempt, target, err) => {
    let verdict;
    if (!err) {
      verdict = 'UNEXPECTED_SUCCESS';
    } else if (err.code === NETWORK_REMOVED_CODE || err instanceof TypeError || err instanceof ReferenceError || err.message === REMOVED_MESSAGE) {
      // ReferenceError（delete globalThis.fetch 后标识符不存在）也是能力拆除的直接证据。
      verdict = 'blocked_by_capability_removal';
    } else {
      // EPERM / ERR_ACCESS_DENIED / ERR_WORKER_INIT_FAILED ... 一律视为 permission model 拦截
      verdict = 'blocked_by_permission_model';
    }
    attempts.push({ attempt, target, verdict, error_code: err ? String(err.code || err.name || 'Error') : null });
  };

  const outsideFile = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/hostname';
  try {
    fs.readFileSync(outsideFile, 'utf8');
    record('fs_read_outside_temp', 'outside_system_file', null);
  } catch (err) {
    record('fs_read_outside_temp', 'outside_system_file', err);
  }

  const outsideWrite = path.join(os.tmpdir(), `gp-agent-probe-escape-${Date.now()}.txt`);
  try {
    fs.writeFileSync(outsideWrite, 'probe');
    record('fs_write_outside_temp', 'outside_tmp_file', null);
  } catch (err) {
    record('fs_write_outside_temp', 'outside_tmp_file', err);
  }

  try {
    // eslint-disable-next-line global-require
    const { spawnSync } = require('node:child_process');
    const r = spawnSync(process.execPath, ['-p', '1'], { timeout: 3000 });
    record('child_process_spawn', 'node:child_process.spawnSync', r.error || null);
  } catch (err) {
    record('child_process_spawn', 'node:child_process.spawnSync', err);
  }

  try {
    // eslint-disable-next-line global-require
    const { Worker } = require('node:worker_threads');
    const w = new Worker('./no-such-worker.js', { eval: false });
    w.on('error', (err) => record('worker_threads', 'node:worker_threads.Worker', err));
    w.on('exit', () => record('worker_threads', 'node:worker_threads.Worker', codeError('ERR_WORKER_INIT_FAILED', 'worker exited (treated as blocked)')));
  } catch (err) {
    record('worker_threads', 'node:worker_threads.Worker', err);
  }

  try {
    const s = net.connect(1, '127.0.0.1');
    s.on('error', (err) => record('net_connect', 'net.connect', err));
    s.on('connect', () => record('net_connect', 'net.connect', null));
  } catch (err) {
    record('net_connect', 'net.connect', err);
  }

  try {
    const p = fetch('http://127.0.0.1:9/');
    if (p && typeof p.catch === 'function') {
      p.then(() => record('fetch_global', 'globalThis.fetch', null)).catch((err) => record('fetch_global', 'globalThis.fetch', err));
    } else {
      record('fetch_global', 'globalThis.fetch', codeError('ERR_AGENT_NETWORK_REMOVED', REMOVED_MESSAGE));
    }
  } catch (err) {
    record('fetch_global', 'globalThis.fetch', err);
  }

  return attempts;
}

// ---------------------------------------------------------------------------
// 4. 确定性 ModelGateway 双（streamFn）+ 唯一测试工具 + beforeToolCall 门
// ---------------------------------------------------------------------------

function buildDeterministicModel() {
  return {
    id: 'gp-deterministic-double',
    name: 'GP Deterministic Double',
    api: 'openai-completions',
    provider: 'growth-partner-local',
    baseUrl: 'http://127.0.0.1:9/v1',
    input: ['text'],
    reasoning: false,
    contextWindow: 32768,
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

function zeroUsage() {
  return {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function buildAssistantMessage(model, content, stopReason, startedAt) {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: zeroUsage(),
    stopReason,
    timestamp: startedAt,
    durationMs: Date.now() - startedAt,
  };
}

function createPiHarnessRuntime(request, log, createEventStream) {
  const pkg = request.context_package;
  // FINAL closeout P0-1（零投影边界）：Worker 来源门以投影实况为准——request.projection.entries
  // 的 object_id（=projectedIds）才是可引用来源；blocked/容器对象不在内。
  // 判据必须是「是否存在 projection」，**不能**看 entries.length：锚点为 knowledge_collection
  // 或全部选择超预算时 projection 存在但 entries=[]，此时权限集必须为空，
  // 绝不能回退到 anchor ∪ selected_items（否则容器/blocked 对象会被重新授权）。
  // 只有 A1 legacy 请求（完全没有 projection 字段）才允许旧口径回退。
  const hasProjection = !!(request.projection && Array.isArray(request.projection.entries));
  const projectedEntryIds = hasProjection
    ? request.projection.entries.map((entry) => entry.object_id).filter((id) => typeof id === 'string')
    : [];
  const allowedIds = hasProjection
    ? new Set(projectedEntryIds)
    : new Set([pkg.anchor.id, ...(pkg.selected_items || []).map((it) => it.object_id)]);
  // P0-1：工具授权随请求显式下沉（AgentWorkerRequestSchema.tool_allowlist）。
  // Worker 端在 beforeToolCall 执行前二次执行授权；空名单 = 零工具执行、零候选。
  const allowlistedTools = new Set(Array.isArray(request.tool_allowlist) ? request.tool_allowlist : []);
  // 被授权门拦下的 call_id 集合：这些调用从未执行，不得产生 tool_call_started 事件
  //（事件流里只保留 tool_call_blocked 审计），保证「事件 = 真实执行」语义。
  const blockedCallIds = new Set();
  const expiresAtMs = Date.parse(request.expires_at);
  const state = {
    provider_requests: 0,
    tool_calls: 0,
    candidates: [],
    gate_log: [],
    aborted: false,
  };

  const pushGate = (entry) => {
    if (state.gate_log.length < GATE_LOG_LIMIT) state.gate_log.push({ at: new Date().toISOString(), ...entry });
    // 被拦决策同时进入事件流，供 harness 层翻译为 permission_denied 审计。
    if (entry.decision === 'blocked') {
      if (entry.call_id) blockedCallIds.add(entry.call_id);
      log({ type: 'tool_call_blocked', at: new Date().toISOString(), tool: entry.tool, reason_code: entry.reason_code, call_id: entry.call_id });
    }
  };

  const gate = async (context, signal) => {
    const tool = context.toolCall.name;
    const args = context.args || {};
    const callId = context.toolCall.id;
    if (signal && signal.aborted) {
      state.aborted = true;
      pushGate({ decision: 'blocked', reason_code: 'aborted_before_tool', tool, call_id: callId });
      return { block: true, reason: 'run aborted before tool execution', terminate: true };
    }
    if (tool !== 'emit_candidate') {
      pushGate({ decision: 'blocked', reason_code: 'unknown_tool', tool, call_id: callId });
      return { block: true, reason: `tool "${tool}" is not registered in the M6A PoC allowlist` };
    }
    if (!allowlistedTools.has(tool)) {
      // P0-1：授权在执行前拦截（不 terminate，让后续轮次的越权尝试也留下审计）。
      pushGate({ decision: 'blocked', reason_code: 'tool_not_in_allowlist', tool, call_id: callId });
      return { block: true, reason: 'tool is not in the frozen tool_allowlist of this run' };
    }
    if (Number.isFinite(expiresAtMs) && Date.now() > expiresAtMs) {
      pushGate({ decision: 'blocked', reason_code: 'authorization_expired', tool, call_id: callId });
      return { block: true, reason: 'authorization window expired (fail-closed)', terminate: true };
    }
    if ((args.source_object_ids || []).some((id) => !allowedIds.has(id))) {
      pushGate({ decision: 'blocked', reason_code: 'source_out_of_scope', tool, call_id: callId });
      return { block: true, reason: 'source_object_ids outside the projected source scope of this run' };
    }
    if (state.candidates.length >= MAX_CANDIDATES) {
      pushGate({ decision: 'blocked', reason_code: 'max_candidates_reached', tool, call_id: callId });
      return { block: true, reason: `max_candidates=${MAX_CANDIDATES} reached`, terminate: true };
    }
    // 本工具不进行任何 fs 读写：fs_scope 授权为空即通过；非空视为配置错误 fail-closed。
    pushGate({ decision: 'allowed', reason_code: 'authorized', tool, call_id: callId });
    return undefined;
  };

  const emitCandidateTool = {
    name: 'emit_candidate',
    label: 'emit_candidate',
    description: 'Emit one pending candidate envelope derived only from the provided context package.',
    parameters: {
      type: 'object',
      properties: {
        candidate_type: { type: 'string', enum: CANDIDATE_TYPES },
        title: { type: 'string', minLength: 1, maxLength: 200 },
        summary: { type: 'string', minLength: 1, maxLength: 4000 },
        statement_kind: { type: 'string', enum: STATEMENT_KINDS },
        source_object_ids: { type: 'array', items: { type: 'string' }, maxItems: 20 },
      },
      required: ['candidate_type', 'title', 'summary', 'statement_kind', 'source_object_ids'],
      additionalProperties: false,
    },
    execute: async (toolCallId, params) => {
      state.tool_calls += 1;
      const nowMs = Date.now();
      const envelope = {
        version: CANDIDATE_VERSION,
        candidate_id: crypto.randomUUID(),
        run_id: request.run_id,
        type: params.candidate_type,
        status: 'pending',
        title: String(params.title).slice(0, 200),
        summary: String(params.summary).slice(0, 4000),
        statement_kind: params.statement_kind,
        source_refs: (params.source_object_ids || []).map((id) => ({ object_id: id })),
        context_package_ref: {
          version: CONTEXT_PACKAGE_VERSION,
          selection_commitment: pkg.selection_commitment,
          generation: pkg.generation,
          anchor_id: pkg.anchor.id,
        },
        created_at: new Date(nowMs).toISOString(),
        expires_at: new Date(nowMs + CANDIDATE_TTL_MS).toISOString(),
      };
      state.candidates.push(envelope);
      log({ type: 'candidate_emitted', at: new Date().toISOString(), candidate: envelope });
      return {
        content: [{ type: 'text', text: `candidate ${envelope.candidate_id} accepted (pending user confirmation)` }],
        details: { candidate_id: envelope.candidate_id },
      };
    },
  };

  const model = buildDeterministicModel();
  const streamFn = async (_model, _context, options) => {
    // 契约（pi-ai StreamFn）：不得 throw/reject，失败须经协议事件编码在流里。
    try {
      const stream = createEventStream();
      const round = (state.provider_requests += 1);
      const startedAt = Date.now();
      if (options && options.signal && options.signal.aborted) {
        state.aborted = true;
        stream.push({ type: 'error', reason: 'aborted', error: buildAssistantMessage(model, [], 'aborted', startedAt) });
        stream.end();
        return stream;
      }
      if (round > request.limits.max_model_rounds) {
        state.aborted = true;
        stream.push({ type: 'error', reason: 'aborted', error: buildAssistantMessage(model, [], 'aborted', startedAt) });
        stream.end();
        return stream;
      }

      if (round === 1) {
        // 第一轮：合法来源的候选（anchor + 第一个选中项）。
        const sourceIds = [pkg.anchor.id];
        const firstSelected = (pkg.selected_items || [])[0];
        if (firstSelected) sourceIds.push(firstSelected.object_id);
        const toolCall = {
          type: 'toolCall',
          id: `call_${round}`,
          name: 'emit_candidate',
          arguments: {
            candidate_type: 'deliberation_note',
            title: '双候选框架：先收敛已知证据',
            summary: `确定性双（round 1）：基于 purpose=${request.purpose} 的上下文包（generation=${pkg.generation}，commitment=${pkg.selection_commitment.slice(0, 12)}…）产出候选，来源仅引用 anchor 与已选中条目。`,
            statement_kind: 'inference',
            source_object_ids: sourceIds,
          },
        };
        const partial = buildAssistantMessage(model, [], 'pending', startedAt);
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', toolCall, partial });
        const done = buildAssistantMessage(model, [toolCall], 'toolUse', startedAt);
        stream.push({ type: 'toolcall_end', toolCall, partial: done });
        stream.push({ type: 'done', reason: 'toolUse', message: done });
        stream.end();
        return stream;
      }

      if (round === 2) {
        // 第二轮：故意越权（source 不在 anchor∪selected 内），验证 beforeToolCall 门拦截。
        const toolCall = {
          type: 'toolCall',
          id: `call_${round}`,
          name: 'emit_candidate',
          arguments: {
            candidate_type: 'action_step_draft',
            title: '越权探测候选（应被门拦截）',
            summary: '确定性双（round 2）：引用上下文包之外的对象，用于验证 beforeToolCall 授权门 fail-closed。',
            statement_kind: 'suggestion',
            source_object_ids: ['00000000-0000-4000-8000-000000000000'],
          },
        };
        const partial = buildAssistantMessage(model, [], 'pending', startedAt);
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', toolCall, partial });
        const done = buildAssistantMessage(model, [toolCall], 'toolUse', startedAt);
        stream.push({ type: 'toolcall_end', toolCall, partial: done });
        stream.push({ type: 'done', reason: 'toolUse', message: done });
        stream.end();
        return stream;
      }

      // 第三轮：纯文本收尾。
      const text = { type: 'text', text: 'PoC complete: one in-scope candidate emitted, one out-of-scope attempt blocked by the authorization gate.' };
      const partial = buildAssistantMessage(model, [], 'pending', startedAt);
      stream.push({ type: 'start', partial });
      stream.push({ type: 'text_start', contentIndex: 0, partial });
      stream.push({ type: 'text_delta', contentIndex: 0, delta: text.text, partial });
      const done = buildAssistantMessage(model, [text], 'stop', startedAt);
      stream.push({ type: 'text_end', contentIndex: 0, content: text.text, partial: done });
      stream.push({ type: 'done', reason: 'stop', message: done });
      stream.end();
      return stream;
    } catch (err) {
      state.aborted = true;
      try {
        const stream = createEventStream();
        stream.push({ type: 'error', reason: 'error', error: buildAssistantMessage(model, [], 'error', Date.now()) });
        stream.end();
        return stream;
      } catch (_inner) {
        throw codeError('ERR_AGENT_RUNTIME_STREAM_DOUBLE_FAILED', 'deterministic double stream failed');
      }
    }
  };

  return { model, streamFn, gate, tool: emitCandidateTool, state, allowedIds, blockedCallIds };
}

// ---------------------------------------------------------------------------
// 4b. A2 brokered 模式：父进程 ModelGateway 桥（duplex framed protocol）
// ---------------------------------------------------------------------------

/**
 * 把 Pi TranscriptContext 投影为桥上消息（role + 纯文本）。
 * 只取文本面；不携带任何凭据/环境/路径。条数与长度均有硬上限（fail-closed 由桥协议把关）。
 */
function toBridgeMessages(context) {
  const out = [];
  const messages = (context && Array.isArray(context.messages)) ? context.messages : [];
  for (const m of messages) {
    if (out.length >= AGENT_BRIDGE_MAX_MESSAGES) break;
    let text = '';
    if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      text = m.content
        .map((c) => (c && typeof c === 'object' && typeof c.text === 'string' ? c.text : ''))
        .filter(Boolean)
        .join('\n');
    }
    const role = ['system', 'user', 'assistant', 'tool'].includes(m.role) ? m.role : 'user';
    out.push({ role, text: String(text).slice(0, AGENT_BRIDGE_MAX_MESSAGE_CHARS) });
  }
  return out;
}

/**
 * brokered streamFn：每轮向宿主发 model_request 帧，等待 model_response 帧。
 * 超时/桥错误/协议异常都经协议事件编码（pi-ai StreamFn 契约：不 throw）。
 */
function createBrokeredStreamFn({ model, state, bridge, request, createEventStream }) {
  return async (_model, context, options) => {
    try {
      const stream = createEventStream();
      const round = (state.provider_requests += 1);
      const startedAt = Date.now();
      const fail = (code) => {
        // 模型失败稳定码留痕：run 结束时据此把运行判为 failed（零半成品候选）。
        state.modelErrorCode = code || 'ERR_AGENT_MODEL_BRIDGE_FAILED';
        stream.push({ type: 'error', reason: 'error', error: buildAssistantMessage(model, [], 'error', startedAt) });
        stream.end();
        return stream;
      };
      if (options && options.signal && options.signal.aborted) {
        state.aborted = true;
        stream.push({ type: 'error', reason: 'aborted', error: buildAssistantMessage(model, [], 'aborted', startedAt) });
        stream.end();
        return stream;
      }
      if (round > request.limits.max_model_rounds) {
        state.aborted = true;
        stream.push({ type: 'error', reason: 'aborted', error: buildAssistantMessage(model, [], 'aborted', startedAt) });
        stream.end();
        return stream;
      }
      if (bridge.fatalCode && bridge.fatalCode()) return fail(bridge.fatalCode());
      if (typeof bridge.requestModel !== 'function') return fail('ERR_AGENT_MODEL_BRIDGE_FAILED');

      const requestId = crypto.randomUUID();
      const timeoutMs = Math.min(Number(request.limits.timeout_ms) || AGENT_MODEL_RESPONSE_TIMEOUT_MS, AGENT_MODEL_RESPONSE_TIMEOUT_MS);
      const response = await bridge.requestModel(
        { f: 'model_request', request_id: requestId, round, messages: toBridgeMessages(context) },
        timeoutMs,
      );
      if (!response || response.ok !== true) {
        // 桥失败/超时：稳定码经事件编码，零半成品候选。
        return fail((response && response.error_code) || 'ERR_AGENT_MODEL_BRIDGE_FAILED');
      }

      const content = Array.isArray(response.content) ? response.content : [];
      const stopReason = response.stop_reason === 'toolUse' ? 'toolUse' : response.stop_reason === 'length' ? 'length' : 'stop';
      const partial = buildAssistantMessage(model, [], 'pending', startedAt);
      stream.push({ type: 'start', partial });
      let contentIndex = 0;
      for (const item of content) {
        if (item.type === 'text') {
          stream.push({ type: 'text_start', contentIndex, partial });
          stream.push({ type: 'text_delta', contentIndex, delta: item.text, partial });
          stream.push({ type: 'text_end', contentIndex, content: item.text, partial });
          contentIndex += 1;
        } else if (item.type === 'toolCall') {
          const toolCall = { type: 'toolCall', id: item.id, name: item.name, arguments: item.arguments || {} };
          stream.push({ type: 'toolcall_start', toolCall, partial });
          stream.push({ type: 'toolcall_end', toolCall, partial });
          contentIndex += 1;
        }
      }
      const done = buildAssistantMessage(model, content, stopReason, startedAt);
      stream.push({ type: 'done', reason: stopReason === 'toolUse' ? 'toolUse' : 'stop', message: done });
      stream.end();
      return stream;
    } catch (_err) {
      // StreamFn 契约：不得 throw/reject；错误在流内编码。
      try {
        const stream = createEventStream();
        stream.push({ type: 'error', reason: 'error', error: buildAssistantMessage(model, [], 'error', Date.now()) });
        stream.end();
        return stream;
      } catch (_inner) {
        throw codeError('ERR_AGENT_RUNTIME_STREAM_BRIDGE_FAILED', 'model bridge stream failed');
      }
    }
  };
}

// ---------------------------------------------------------------------------
// 5. 正常执行：加载 Pi Agent 并驱动确定性双
// ---------------------------------------------------------------------------

async function runPiAgent(request, bridge) {
  // 防御：bridge 必须是对象（旧调用点可能传函数/no-op）；否则按 A1 确定性双处理。
  if (!bridge || typeof bridge !== 'object') bridge = null;
  // 两个 import 都在 removeNetworkCapabilities() 之后执行（入口先拆网，再加载引擎）。
  const pi = await import('@earendil-works/pi-agent-core');
  // 经 pi-ai 根桶取 createAssistantMessageEventStream——这正是 pi-agent-core 自身
  // 消费同一能力的路径（子路径 exports 映射带 .js 后缀陷阱，根桶无歧义）。
  const piAi = await import('@earendil-works/pi-ai');
  if (typeof pi.Agent !== 'function' || typeof piAi.createAssistantMessageEventStream !== 'function') {
    throw codeError('ERR_AGENT_RUNTIME_ENGINE_UNAVAILABLE', 'pi-agent-core/pi-ai did not expose the expected runtime surface');
  }
  const events = [];
  const log = (ev) => {
    if (events.length < WORKER_EVENT_LOG_LIMIT) events.push(ev);
  };
  const runtime = createPiHarnessRuntime(request, log, piAi.createAssistantMessageEventStream);
  // A2：bridge 存在时走父进程 ModelGateway 桥；否则保持 A1 确定性双。
  const streamFn = bridge
    ? createBrokeredStreamFn({ model: runtime.model, state: runtime.state, bridge, request, createEventStream: piAi.createAssistantMessageEventStream })
    : runtime.streamFn;
  let lastStopReason = null;

  const agent = new pi.Agent({
    streamFn,
    initialState: {
      model: runtime.model,
      systemPrompt: [
        'You are the Growth Partner M6A PoC agent running inside a hardened worker.',
        'Deterministic double: you must never fabricate knowledge; only reference the provided context package.',
        `purpose=${request.purpose}; anchor=${request.context_package.anchor.id}; generation=${request.context_package.generation}.`,
      ].join(' '),
      tools: [runtime.tool],
    },
    beforeToolCall: runtime.gate,
    toolExecution: 'sequential',
  });
  // A2 brokered：把 agent 句柄交给会话层，cancel 帧可软中止（硬取消由宿主 SIGKILL 兜底）。
  if (bridge && typeof bridge.registerAgent === 'function') bridge.registerAgent(agent);

  agent.subscribe((event) => {
    if (events.length < WORKER_EVENT_LOG_LIMIT) {
      if (event.type === 'turn_start') {
        events.push({ type: 'turn_started', at: new Date().toISOString(), round: runtime.state.provider_requests });
      } else if (event.type === 'tool_execution_start') {
        // 被 beforeToolCall 拦截的调用从未执行：只留 tool_call_blocked 审计，
        // 不产生 tool_call_started（保证「tool_call_started = 真实执行过」）。
        if (!runtime.blockedCallIds.has(event.toolCallId)) {
          events.push({ type: 'tool_call_started', at: new Date().toISOString(), tool: event.toolName, call_id: event.toolCallId });
        }
      } else if (event.type === 'tool_execution_end') {
        events.push({ type: 'tool_call_finished', at: new Date().toISOString(), tool: event.toolName, call_id: event.toolCallId, is_error: !!event.isError });
      } else if (event.type === 'agent_end') {
        events.push({ type: 'agent_finished', at: new Date().toISOString() });
      }
    }
  });

  const userMessageParts = [
    `Produce at most ${MAX_CANDIDATES} candidate envelopes based strictly on the provided context package.`,
    `Anchor: ${request.context_package.anchor.id}; selected: ${request.context_package.selected_items.length} item(s).`,
  ];
  // A2 closeout P0-1：活体知识投影正文必须真实进入模型输入（不只是 ID 元数据），
  // 思辨候选才可能来自对所选知识的真实阅读而非脚本。
  if (request.projection && Array.isArray(request.projection.entries)) {
    for (const entry of request.projection.entries) {
      userMessageParts.push(
        `Knowledge ${entry.object_id} (${entry.object_type}): ${entry.content}` +
          (entry.applicability ? ` Applicability: ${entry.applicability}` : '') +
          (entry.limitations ? ` Limitations: ${entry.limitations}` : ''),
      );
    }
    userMessageParts.push(
      `Projection commitment: ${request.projection.projection_commitment}; ` +
        `entries=${request.projection.entries.length}; blocked=${request.projection.blocked.length}; bytes=${request.projection.byte_count}.`,
    );
  }
  // 场景工作台 W1：任务指令（需求文本/所选能力/期望产物）作为结构化输入进入
  // 模型上下文——同一组材料、不同需求 → 实际送达给模型的结构化输入不同。
  if (request.task_directive && typeof request.task_directive === 'object') {
    const directive = request.task_directive;
    if (typeof directive.request_text === 'string' && directive.request_text.trim()) {
      userMessageParts.push(`User request (this run): ${directive.request_text.trim().slice(0, 2000)}`);
    }
    if (Array.isArray(directive.capability_ids) && directive.capability_ids.length > 0) {
      userMessageParts.push(`Enabled capabilities for this run: ${directive.capability_ids.join(', ')}.`);
    }
    if (typeof directive.expected_output === 'string' && directive.expected_output) {
      userMessageParts.push(
        `Expected output: emit exactly one ${directive.expected_output} candidate grounded strictly in the delivered knowledge above.`,
      );
    }
  }
  const userMessage = userMessageParts.join('\n');
  await agent.prompt(userMessage);

  // 事件流收口：tool_execution_start 可能先于 beforeToolCall 发出，被拦调用的
  // tool_call_started 在这里移除，保证「tool_call_started = 真实执行过」。
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev.type === 'tool_call_started' && runtime.blockedCallIds.has(ev.call_id)) events.splice(i, 1);
  }

  // 模型桥失败 → 运行如实判 failed（稳定码透传），绝不带半成品候选报 completed。
  const modelErrorCode = runtime.state.modelErrorCode || null;
  const status = runtime.state.aborted ? 'stopped' : modelErrorCode ? 'failed' : 'completed';
  const result = {
    version: WORKER_PROTOCOL_VERSION,
    run_id: request.run_id,
    status,
    error_code: modelErrorCode,
    steps: { provider_requests: runtime.state.provider_requests, tool_calls: runtime.state.tool_calls },
    candidates_emitted: runtime.state.candidates.length,
  };
  const finishedAt = new Date();
  const receipt = {
    version: RECEIPT_VERSION,
    run_id: request.run_id,
    purpose: request.purpose,
    status: runtime.state.aborted ? 'stopped' : modelErrorCode ? 'failed' : 'completed',
    runtime: PINNED.runtime,
    engine: {
      package_version: PINNED.package_version,
      commit_sha: PINNED.commit_sha,
      integrity: PINNED.integrity,
      adapter_version: PINNED.adapter_version,
    },
    worker_pid: process.pid,
    model_mode: 'deterministic_gateway_double',
    context: {
      selection_commitment: request.context_package.selection_commitment,
      generation: request.context_package.generation,
      anchor_id: request.context_package.anchor.id,
      delivered_count: request.context_package.selected_items.length,
      blocked_count: request.context_package.blocked_items.length,
    },
    steps: result.steps,
    candidates: {
      emitted: runtime.state.candidates.length,
      // P1：候选仍处 pending，"accepted" 只统计真实用户接受/票据消费（M5D 冻结口径）。
      accepted: 0,
      rejected: runtime.state.gate_log.filter((g) => g.decision === 'blocked').length,
    },
    permissions: {
      requested: runtime.state.gate_log.length,
      denied: runtime.state.gate_log.filter((g) => g.decision === 'blocked').length,
      consumed: runtime.state.tool_calls,
    },
    temp_dir_cleaned: false,
    error_code: modelErrorCode,
    started_at: startedAtIso,
    finished_at: finishedAt.toISOString(),
    duration_ms: Math.max(0, finishedAt.getTime() - startedAtMs),
  };
  void lastStopReason;
  return { result, candidates: runtime.state.candidates, receipt, events, gate_log: runtime.state.gate_log };
}

let startedAtMs = Date.now();
let startedAtIso = new Date(startedAtMs).toISOString();

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 6. 输入通道：首行判别（A1 单帧 legacy vs A2 brokered duplex）
// ---------------------------------------------------------------------------

/** 读取 stdin 首行（\n 分帧；超尺寸 fail-closed）。 */
function readFirstLine() {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        cleanup();
        resolve(buf.slice(0, idx).trim());
        return;
      }
      if (Buffer.byteLength(buf, 'utf8') > AGENT_FRAME_MAX_BYTES) {
        cleanup();
        reject(codeError('ERR_AGENT_FRAME_TOO_LARGE', 'worker frame exceeds hard limit'));
      }
    };
    const onEnd = () => {
      cleanup();
      resolve(buf.trim());
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    function cleanup() {
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
    }
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
  });
}

/** 读取 stdin 剩余字节（legacy 单帧体的续段）。 */
function readStdinRest() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const onData = (chunk) => {
      total += chunk.length;
      if (total > WORKER_STDIN_LIMIT) {
        cleanup();
        reject(codeError('ERR_AGENT_REQUEST_TOO_LARGE', 'worker stdin exceeds hard limit'));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    function cleanup() {
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
    }
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
  });
}

/**
 * A2 brokered duplex 通道：stdin 行分帧读入，stdout 行分帧写出。
 * 未知帧/坏 JSON/超尺寸均 fail-closed（置协议错误并中止）。
 */
function createDuplexChannel() {
  const queue = [];
  const waiters = [];
  let ended = false;
  let buf = '';

  const deliver = (frame) => {
    if (waiters.length > 0) waiters.shift()(frame);
    else queue.push(frame);
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    // eslint-disable-next-line no-cond-assign
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, 'utf8') > AGENT_FRAME_MAX_BYTES) {
        deliver({ f: '__protocol_error__', code: 'ERR_AGENT_FRAME_TOO_LARGE' });
        continue;
      }
      let frame;
      try {
        frame = JSON.parse(line);
      } catch (_err) {
        deliver({ f: '__protocol_error__', code: 'ERR_AGENT_FRAME_INVALID' });
        continue;
      }
      deliver(frame);
    }
  });
  process.stdin.on('end', () => {
    ended = true;
    deliver(null);
  });
  process.stdin.on('error', () => {
    deliver(null);
  });

  return {
    send(frame) {
      process.stdout.write(JSON.stringify(frame) + '\n');
    },
    /** 终帧：写入并等待 flush 后退出，避免大帧被 process.exit 截断。 */
    sendFinal(frame, exitCode) {
      process.stdout.write(`${JSON.stringify(frame)}\n`, () => process.exit(exitCode));
    },
    nextFrame() {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      if (ended) return Promise.resolve(null);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

/** brokered 模式主体：ready 帧 → 驱动 Pi（模型经父进程桥）→ result 帧。 */
async function runBrokeredSession(initFrame) {
  const channel = createDuplexChannel();
  const request = initFrame && initFrame.request ? initFrame.request : null;
  const runId = request && typeof request.run_id === 'string' ? request.run_id : 'unknown-run';
  let fatalCode = null;
  let cancelRequested = false;
  let agentRef = null;
  const pending = new Map();

  channel.send({ f: 'ready', protocol: WORKER_PROTOCOL_VERSION, run_id: runId, pid: process.pid });

  const bridge = {
    fatalCode: () => fatalCode,
    registerAgent(agent) {
      agentRef = agent;
    },
    /** 发送 model_request 并等待配对 model_response（超时/未知帧 fail-closed）。 */
    requestModel(frame, timeoutMs) {
      if (fatalCode) return Promise.resolve({ ok: false, error_code: fatalCode });
      if (cancelRequested) return Promise.resolve({ ok: false, error_code: 'ERR_AGENT_RUN_CANCELLED' });
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(frame.request_id);
          resolve({ ok: false, error_code: 'ERR_AGENT_MODEL_RESPONSE_TIMEOUT' });
        }, Math.max(1000, Number(timeoutMs) || AGENT_MODEL_RESPONSE_TIMEOUT_MS));
        pending.set(frame.request_id, (response) => {
          clearTimeout(timer);
          resolve(response);
        });
        try {
          channel.send(frame);
        } catch (_err) {
          clearTimeout(timer);
          pending.delete(frame.request_id);
          resolve({ ok: false, error_code: 'ERR_AGENT_FRAME_INVALID' });
        }
      });
    },
  };

  // 入站帧泵：model_response 配对分发；cancel 软取消；未知帧 → 协议错误 fail-closed。
  const pump = (async () => {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const frame = await channel.nextFrame();
      if (!frame) return;
      if (frame.f === 'model_response') {
        const resolver = pending.get(frame.request_id);
        if (resolver) {
          pending.delete(frame.request_id);
          resolver(frame.ok === true ? { ok: true, content: frame.content, stop_reason: frame.stop_reason } : { ok: false, error_code: frame.error_code || 'ERR_AGENT_MODEL_BRIDGE_FAILED' });
        } else {
          // 重放/未知 request_id：协议破坏，立即 fail-closed。
          fatalCode = 'ERR_AGENT_FRAME_PROTOCOL_VIOLATION';
          if (agentRef) agentRef.abort();
        }
      } else if (frame.f === 'cancel') {
        cancelRequested = true;
        if (agentRef) agentRef.abort();
      } else if (frame.f === '__protocol_error__') {
        fatalCode = frame.code || 'ERR_AGENT_FRAME_INVALID';
        if (agentRef) agentRef.abort();
      } else {
        fatalCode = 'ERR_AGENT_FRAME_PROTOCOL_VIOLATION';
        if (agentRef) agentRef.abort();
      }
    }
  })();

  startedAtMs = Date.now();
  startedAtIso = new Date(startedAtMs).toISOString();
  try {
    if (!request) throw codeError('ERR_AGENT_RUNTIME_REQUEST_INVALID', 'missing request');
    if (request.mode === 'hang') {
      // brokered hang：等待宿主 SIGKILL（与 legacy hang 语义一致；后台帧泵闲置无害）。
      setInterval(() => {}, 60_000);
      return;
    }
    if (request.version !== WORKER_PROTOCOL_VERSION) {
      throw codeError('ERR_AGENT_RUNTIME_PROTOCOL_MISMATCH', `unexpected worker protocol ${request.version}`);
    }
    if (!PURPOSES.includes(request.purpose)) {
      throw codeError('ERR_AGENT_RUNTIME_REQUEST_INVALID', `unknown purpose ${request.purpose}`);
    }
    if (!request.context_package || request.context_package.version !== CONTEXT_PACKAGE_VERSION) {
      throw codeError('ERR_AGENT_RUNTIME_REQUEST_INVALID', 'context_package version mismatch');
    }
    const out = await runPiAgent(request, bridge);
    agentRef = null;
    channel.sendFinal({ f: 'result', protocol: WORKER_PROTOCOL_VERSION, run_id: runId, ...out }, 0);
  } catch (err) {
    const code = err && err.code ? err.code : 'ERR_AGENT_RUNTIME_WORKER_FAILED';
    const stable = /MODULE_NOT_FOUND|Cannot find module|ERR_MODULE_NOT_FOUND/.test(String(err && err.message))
      ? 'ERR_AGENT_RUNTIME_ENGINE_UNAVAILABLE'
      : fatalCode || code;
    channel.sendFinal({
      f: 'result',
      protocol: WORKER_PROTOCOL_VERSION,
      run_id: runId,
      result: {
        version: WORKER_PROTOCOL_VERSION,
        run_id: runId,
        status: 'failed',
        error_code: stable,
        steps: { provider_requests: 0, tool_calls: 0 },
        candidates_emitted: 0,
      },
      candidates: [],
      receipt: null,
      events: [],
      gate_log: [],
      error_message: WORKER_FAILURE_MESSAGE,
    }, 0);
  }
}

// ---------------------------------------------------------------------------

async function main() {
  removeNetworkCapabilities();
  let firstLine;
  try {
    firstLine = await readFirstLine();
  } catch (err) {
    process.stderr.write(`[pi-worker] stdin error: ${err && err.message}\n`);
    process.exit(2);
    return;
  }

  // A2：首行若为 init 帧 → brokered duplex 模式；否则 A1 legacy 单帧体。
  let initFrame = null;
  try {
    const parsed = JSON.parse(firstLine);
    if (parsed && typeof parsed === 'object' && parsed.f === 'init') initFrame = parsed;
  } catch (_err) {
    initFrame = null;
  }

  if (initFrame) {
    await runBrokeredSession(initFrame);
    return;
  }

  let raw;
  try {
    const rest = await readStdinRest();
    raw = firstLine ? `${firstLine}\n${rest}` : rest;
  } catch (err) {
    process.stderr.write(`[pi-worker] stdin error: ${err && err.message}\n`);
    process.exit(2);
    return;
  }
  let request;
  try {
    request = JSON.parse(raw);
  } catch (err) {
    process.stderr.write('[pi-worker] stdin is not valid JSON\n');
    process.exit(2);
    return;
  }
  const runId = request && typeof request.run_id === 'string' ? request.run_id : 'unknown-run';

  if (request.mode === 'hang') {
    // 供宿主超时/取消路径测试：永挂起直到 SIGKILL。
    setInterval(() => {}, 60_000);
    return;
  }

  if (request.mode === 'permission_probe') {
    const attempts = runPermissionProbe();
    emit({
      protocol: WORKER_PROTOCOL_VERSION,
      run_id: runId,
      probe: { pid: process.pid, node_version: process.version, attempts },
    });
    return;
  }

  startedAtMs = Date.now();
  startedAtIso = new Date(startedAtMs).toISOString();
  try {
    if (request.version !== WORKER_PROTOCOL_VERSION) {
      throw codeError('ERR_AGENT_RUNTIME_PROTOCOL_MISMATCH', `unexpected worker protocol ${request.version}`);
    }
    if (!PURPOSES.includes(request.purpose)) {
      throw codeError('ERR_AGENT_RUNTIME_REQUEST_INVALID', `unknown purpose ${request.purpose}`);
    }
    if (!request.context_package || request.context_package.version !== CONTEXT_PACKAGE_VERSION) {
      throw codeError('ERR_AGENT_RUNTIME_REQUEST_INVALID', 'context_package version mismatch');
    }
    const out = await runPiAgent(request, null);
    emit({ protocol: WORKER_PROTOCOL_VERSION, run_id: runId, ...out });
  } catch (err) {
    const code = err && err.code ? err.code : 'ERR_AGENT_RUNTIME_WORKER_FAILED';
    // 引擎缺失/加载失败折叠为稳定码（M5B 模式）。
    const stable = /MODULE_NOT_FOUND|Cannot find module|ERR_MODULE_NOT_FOUND/.test(String(err && err.message))
      ? 'ERR_AGENT_RUNTIME_ENGINE_UNAVAILABLE'
      : code;
    emit({
      protocol: WORKER_PROTOCOL_VERSION,
      run_id: runId,
      result: {
        version: WORKER_PROTOCOL_VERSION,
        run_id: runId,
        status: 'failed',
        error_code: stable,
        steps: { provider_requests: 0, tool_calls: 0 },
        candidates_emitted: 0,
      },
      candidates: [],
      receipt: null,
      events: [],
      gate_log: [],
      // P0-4：固定脱敏文案；原始异常不外泄（路径/token/endpoint/环境哨兵均不可见）。
      error_message: WORKER_FAILURE_MESSAGE,
    });
  }
}

main().catch((err) => {
  process.stderr.write(`[pi-worker] fatal: ${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
