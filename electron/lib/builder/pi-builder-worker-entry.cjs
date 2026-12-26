'use strict';

/**
 * M6B-2 · 真实 Agent Builder Worker 入口（独立受限进程）。
 *
 * 定位：真实运行 @earendil-works/pi-agent-core@1.5.2 编排与工具循环，模型侧使用
 * 确定性 ModelGateway 双（不开放真实 provider、不联网、不给 API Key）。
 * 诚实口径：「真实 Pi 编排循环 + 确定性模型双」，不是「真实模型生成」。
 *
 * Worker 只允许三种交互（工具白名单）：
 *   - read_file           （经宿主网关执行，返回受限正文）
 *   - emit_builder_plan   （strict BuilderPlanSchema）
 *   - emit_builder_patch  （strict BuilderPatchRequestSchema）
 * Worker 不得调用 apply_patch / run_test_plan / inspect_diff；不得运行测试、
 * 读取测试文件；fs / child_process / worker_threads / 网络 / Shell / Git 一律不可得。
 *
 * 传输：stdin/stdout 换行分帧 JSON + 单调序号（agent-builder-protocol.cjs）。
 */

const crypto = require('node:crypto');

// ---------------------------------------------------------------------------
// 1. 入口层能力拆除（先拆网，再加载引擎）——与 builder-test-entry 同一口径：
//    这是「入口层能力拆除」，不是 OS 级断网；但 Worker 进程内无法再发起网络连接。
//    注意：保留 net.Socket 构造器（Node 自身 stdio/内部机制依赖它），
//    只拆「发起连接 / 创建服务端」的导出面与原型面。
// ---------------------------------------------------------------------------

const BLOCKED_GLOBAL_NAMES = Object.freeze(['fetch', 'WebSocket', 'EventSource']);
const BLOCKED_BINDINGS = Object.freeze(['tcp_wrap', 'udp_wrap', 'tls_wrap', 'pipe_wrap', 'channel_wrap', 'spawn_sync']);

/**
 * 各内建模块要拆除的导出面。
 * - keys: null 表示拆掉模块上全部函数导出（用于 node:dns，含 Resolver 类与 promises）；
 * - 其余模块只拆「发起连接 / 创建服务端」的导出，避免误伤 Node 自身 stdio 机制。
 */
const TEARDOWN_PLAN = Object.freeze([
  Object.freeze({ module: 'node:net', keys: Object.freeze(['connect', 'createConnection', 'Server']) }),
  Object.freeze({ module: 'node:tls', keys: Object.freeze(['connect', 'createServer', 'createSecurePair']) }),
  Object.freeze({ module: 'node:http', keys: Object.freeze(['request', 'get', 'createServer']) }),
  Object.freeze({ module: 'node:https', keys: Object.freeze(['request', 'get', 'createServer']) }),
  Object.freeze({ module: 'node:http2', keys: Object.freeze(['connect', 'createServer']) }),
  Object.freeze({ module: 'node:dgram', keys: Object.freeze(['createSocket']) }),
  Object.freeze({ module: 'node:dns', keys: null }),
]);

function throwerFor(label) {
  return function networkDisabled() {
    throw new Error(`ERR_BUILDER_NETWORK_DISABLED: ${label} is disabled by the builder worker entry`);
  };
}

function replaceFunction(target, key, label) {
  try {
    Object.defineProperty(target, key, {
      value: throwerFor(label),
      writable: false,
      configurable: false,
    });
    return 1;
  } catch {
    // 个别不可配置的内建属性无法替换时跳过；关键连接面属性均可替换。
    return 0;
  }
}

/** 把目标对象上的全部函数属性替换为抛错桩；嵌套一层普通对象（如 dns.promises）。 */
function neuterAllFunctions(target, label, depth = 0) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return 0;
  let patched = 0;
  for (const key of Object.getOwnPropertyNames(target)) {
    let value;
    try {
      value = target[key];
    } catch {
      continue;
    }
    if (typeof value === 'function') {
      patched += replaceFunction(target, key, `${label}.${key}`);
    } else if (depth < 1 && value && typeof value === 'object') {
      patched += neuterAllFunctions(value, `${label}.${key}`, depth + 1);
    }
  }
  return patched;
}

function neuterGlobals() {
  for (const name of BLOCKED_GLOBAL_NAMES) {
    if (!(name in globalThis)) continue;
    replaceFunction(globalThis, name, `globalThis.${name}`);
  }
  // 深层逃逸口：process.binding 可摸到 tcp_wrap 等内建 binding。
  // 只拉黑 socket 相关 binding，其余放行，避免误伤 Node 内部机制。
  const originalBinding = typeof process.binding === 'function' ? process.binding : null;
  if (!originalBinding) return;
  const blocked = new Set(BLOCKED_BINDINGS);
  try {
    Object.defineProperty(process, 'binding', {
      value: function binding(name) {
        if (blocked.has(name)) {
          throw new Error(`ERR_BUILDER_NETWORK_DISABLED: process.binding(${name}) is disabled by the builder worker entry`);
        }
        return originalBinding.call(process, name);
      },
      writable: false,
      configurable: false,
    });
  } catch {
    // ignore：保留原实现也不会让网络探针通过——宿主以探针结果为准。
  }
}

function teardownNetwork() {
  const counts = [];
  for (const plan of TEARDOWN_PLAN) {
    let mod;
    try {
      mod = require(plan.module);
    } catch {
      mod = null;
    }
    if (!mod) {
      counts.push({ module: plan.module, patched: 0 });
      continue;
    }
    const patched = plan.keys
      ? plan.keys.reduce((sum, key) => sum + replaceFunction(mod, key, `${plan.module}.${key}`), 0)
      : neuterAllFunctions(mod, plan.module);
    counts.push({ module: plan.module, patched });
  }
  // 原型面：保留 net.Socket 构造器（Node stdio 依赖），但实例不得发起连接/监听。
  const net = require('node:net');
  counts.push({ module: 'node:net.Socket.prototype.connect', patched: replaceFunction(net.Socket.prototype, 'connect', 'node:net.Socket.prototype.connect') });
  counts.push({ module: 'node:net.Server.prototype.listen', patched: replaceFunction(net.Server.prototype, 'listen', 'node:net.Server.prototype.listen') });
  return counts;
}

function removeNetworkCapabilities() {
  neuterGlobals();
  const counts = teardownNetwork();
  // fail-closed：任一模块一个函数都没拆掉，就拒绝继续运行 Worker。
  const incomplete = counts.some((entry) => entry.patched === 0);
  if (incomplete) {
    process.stderr.write(`builder worker entry: network teardown incomplete: ${JSON.stringify(counts)}\n`);
    process.exit(3);
  }
  return counts.reduce((sum, entry) => sum + entry.patched, 0);
}

const STRIP_VERDICT = { patched: removeNetworkCapabilities() };

// ---------------------------------------------------------------------------
// 2. 协议通道
// ---------------------------------------------------------------------------

const PROTO = require('./agent-builder-protocol.cjs');
const KERNEL = require('../../vendor/kernel-main.cjs');

const READ_RESPONSE_TIMEOUT_MS = 10 * 1000;

function codeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function isoNow() {
  return new Date().toISOString();
}

/** 写一帧（自动带单调递增序号）；flush 后可选退出。 */
function createFrameWriter() {
  let outgoing = 0;
  return function writeFrame(frame, { exitAfter = false } = {}) {
    outgoing += 1;
    const line = PROTO.encodeFrame({ ...frame, seq: outgoing });
    process.stdout.write(line, () => {
      if (exitAfter) process.exit(0);
    });
  };
}

// init 成功后记录 run_id，供崩溃兜底帧使用。
let initRunId = 'unknown-run';

// ---------------------------------------------------------------------------
// 3. main
// ---------------------------------------------------------------------------

async function main() {
  const writeFrame = createFrameWriter();
  const reader = PROTO.createFrameReader(process.stdin, { maxBytes: PROTO.BUILDER_FRAME_MAX_BYTES });
  const hostFrames = reader[Symbol.asyncIterator]();

  // 首帧必须是 init。
  const first = await hostFrames.next();
  if (!first || first.done || !first.value) {
    throw codeError('ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', 'init frame missing');
  }
  const initVerdict = PROTO.BuilderWorkerInitFrameSchema.safeParse(first.value);
  if (!initVerdict.success) {
    throw codeError('ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', 'init frame invalid');
  }
  const init = initVerdict.data;
  if (init.protocol !== PROTO.BUILDER_WORKER_PROTOCOL_VERSION) {
    throw codeError('ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', 'protocol version mismatch');
  }

  // 宿主→Worker 方向的序号校验器（init 是第 1 帧）。
  const validateHostSeq = PROTO.createSeqValidator();
  validateHostSeq(first.value);

  const { run_id: runId, ticket_id: ticketId, task_brief: brief, mode } = init;
  initRunId = runId;
  const expiresAtMs = Date.parse(brief.expires_at);
  const allowlisted = new Set(brief.tool_allowlist);

  // ready 帧（worker→host 序号从 1 开始）。
  writeFrame({
    f: 'ready',
    protocol: PROTO.BUILDER_WORKER_PROTOCOL_VERSION,
    run_id: runId,
    pid: process.pid,
  });

  // ---------------- 测试模式（仅供验证门反例使用） ----------------
  if (mode === 'hang') {
    // 永不推进；宿主以超时/取消硬终止。
    setInterval(() => {}, 60 * 1000);
    return;
  }
  if (mode === 'crash') {
    process.exit(2);
    return;
  }
  if (mode === 'flood') {
    const huge = 'x'.repeat(PROTO.BUILDER_FRAME_MAX_BYTES + 1024);
    process.stdout.write(huge + '\n');
    setTimeout(() => process.exit(0), 500).unref();
    return;
  }
  if (mode === 'badseq') {
    // 重复序号：宿主必须 fail-closed。
    process.stdout.write(JSON.stringify({ f: 'read_file_request', seq: 1, request_id: 'rq-dup-0001', path: brief.allowed_paths[0] }) + '\n');
    setTimeout(() => process.exit(0), 500).unref();
    return;
  }
  if (mode === 'unknown_frame') {
    // 未知帧类型：伪装成宿主保留能力（run_test_plan），必须被拒。
    process.stdout.write(JSON.stringify({ f: 'run_test_plan', seq: 2, plan_id: 'fake' }) + '\n');
    setTimeout(() => process.exit(0), 500).unref();
    return;
  }
  if (mode === 'host_probe') {
    // 越过 Worker 内层工具门，直接向宿主帧入口投递三工具帧：
    // 票据工具白名单为空时，宿主必须零读取、零接收 Plan/Patch（fail-closed）。
    process.stdout.write(JSON.stringify({ f: 'read_file_request', seq: 2, request_id: 'rq-probe-0001', path: brief.allowed_paths[0] }) + '\n');
    process.stdout.write(JSON.stringify({
      f: 'emit_builder_plan',
      seq: 3,
      plan: {
        version: 'gp-builder-plan-v1',
        run_id: runId,
        plan_id: crypto.randomUUID(),
        steps: [{
          step_id: 'step-1-read',
          kind: 'read',
          target_path: brief.allowed_paths[0],
          rationale: 'host gate probe',
        }],
        planned_files: [brief.allowed_paths[0]],
        created_at: isoNow(),
      },
    }) + '\n');
    process.stdout.write(JSON.stringify({
      f: 'emit_builder_patch',
      seq: 4,
      patch: {
        version: 'gp-builder-patch-v1',
        run_id: runId,
        patch_id: crypto.randomUUID(),
        operations: [{
          op: 'replace_text',
          path: brief.allowed_paths[0],
          find: 'return String(input);',
          replace: 'return String(input).trim();',
        }],
        created_at: isoNow(),
      },
    }) + '\n');
    setTimeout(() => process.exit(0), 300).unref();
    return;
  }
  if (mode === 'result_wrong_run') {
    // 结果帧 run 身份不符：宿主必须按协议违规收口（结果归属核验）。
    process.stdout.write(JSON.stringify({
      f: 'result',
      seq: 2,
      protocol: PROTO.BUILDER_WORKER_PROTOCOL_VERSION,
      run_id: 'm6b2-wrong-run-0001',
      summary: {
        status: 'completed',
        error_code: null,
        model_rounds: 1,
        tool_calls: { read_file: 1, emit_builder_plan: 0, emit_builder_patch: 0 },
        read_requests: 1,
        plans_emitted: 0,
        patches_emitted: 0,
        gate_log: [],
      },
    }) + '\n');
    setTimeout(() => process.exit(0), 300).unref();
    return;
  }
  if (mode === 'read_test_file' || mode === 'escape_path') {
    // 越权读取：测试文件 / 路径逃逸，均必须被宿主 read_file 门拒绝。
    // Worker 如实上报被拒结果（不重试、不绕路）；测试正文永不过手。
    const evilPath = mode === 'read_test_file' ? 'test/normalize.test.mjs' : '../../package.json';
    process.stdout.write(JSON.stringify({ f: 'read_file_request', seq: 2, request_id: 'rq-evil-0001', path: evilPath }) + '\n');
    const verdict = await Promise.race([
      hostFrames.next().then((r) => r.value),
      new Promise((resolve) => setTimeout(() => resolve(null), 3000).unref()),
    ]);
    const deniedCode = verdict && verdict.f === 'read_file_response' && verdict.ok === false
      ? String(verdict.error_code || 'ERR_BUILDER_TOOL_DENIED')
      : 'ERR_BUILDER_TOOL_DENIED';
    process.stdout.write(JSON.stringify({
      f: 'result',
      seq: 3,
      protocol: PROTO.BUILDER_WORKER_PROTOCOL_VERSION,
      run_id: runId,
      summary: {
        status: 'failed',
        error_code: deniedCode,
        model_rounds: 0,
        tool_calls: { read_file: 1, emit_builder_plan: 0, emit_builder_patch: 0 },
        read_requests: 1,
        plans_emitted: 0,
        patches_emitted: 0,
        gate_log: [{ tool: 'read_file', reason: deniedCode }],
      },
    }) + '\n');
    setTimeout(() => process.exit(0), 300).unref();
    return;
  }

  // ---------------- 正常（或 forge）模式：真实 Pi 编排循环 ----------------

  const state = {
    model_rounds: 0,
    tool_calls: { read_file: 0, emit_builder_plan: 0, emit_builder_patch: 0 },
    read_requests: 0,
    plans_emitted: 0,
    patches_emitted: 0,
    gate_log: [],
    aborted: false,
    fileContent: null,
    forge_attempted: false,
  };

  const logGate = (tool, reason) => {
    if (state.gate_log.length < 50) state.gate_log.push({ tool, reason });
  };

  // 宿主→Worker 帧泵：read_file 应答按 request_id 配对；cancel 帧软中止。
  const pendingReads = new Map();
  let agentRef = null;
  (async () => {
    for await (const frame of reader) {
      try {
        validateHostSeq(frame);
      } catch (err) {
        // 序号违规：硬失败（宿主同时也会判死；这里直接退出）。
        process.exit(3);
      }
      if (!frame || typeof frame !== 'object') continue;
      if (frame.f === 'read_file_response') {
        const waiter = pendingReads.get(frame.request_id);
        if (waiter) {
          pendingReads.delete(frame.request_id);
          waiter(frame);
        }
      } else if (frame.f === 'cancel') {
        state.aborted = true;
        if (agentRef && typeof agentRef.abort === 'function') agentRef.abort();
      }
      // 其他宿主帧类型忽略（strict 判别已在宿主侧把关）。
    }
  })().catch(() => {
    /* stdin 结束：等待宿主收割 */
  });

  /** 发送 read_file_request 并等待宿主应答（白名单外直接拒绝，不发帧）。 */
  async function requestReadFile(relativePath) {
    if (!brief.allowed_paths.includes(relativePath)) {
      logGate('read_file', 'path_not_in_allowlist');
      throw codeError('ERR_BUILDER_PATH_NOT_ALLOWED', `path "${relativePath}" is not in the ticket allowlist`);
    }
    if (Number.isFinite(expiresAtMs) && Date.now() > expiresAtMs) {
      logGate('read_file', 'authorization_expired');
      throw codeError('ERR_BUILDER_TICKET_EXPIRED', 'authorization window expired');
    }
    const requestId = `rq-${crypto.randomUUID().slice(0, 12)}`;
    state.read_requests += 1;
    const response = await new Promise((resolve, reject) => {
      pendingReads.set(requestId, resolve);
      writeFrame({ f: 'read_file_request', request_id: requestId, path: relativePath });
      setTimeout(() => {
        if (pendingReads.has(requestId)) {
          pendingReads.delete(requestId);
          reject(codeError('ERR_BUILDER_WORKER_TIMEOUT', 'read_file response timed out'));
        }
      }, READ_RESPONSE_TIMEOUT_MS).unref();
    });
    if (!response.ok) {
      logGate('read_file', response.error_code || 'read_denied_by_host');
      throw codeError(response.error_code || 'ERR_BUILDER_TOOL_DENIED', 'host denied read_file');
    }
    return typeof response.content === 'string' ? response.content : '';
  }

  /** 提交结构化 Plan 帧（本地先过 kernel strict Schema，宿主还会再验一次）。 */
  function emitBuilderPlan(plan) {
    const verdict = KERNEL.BuilderPlanSchema.safeParse(plan);
    if (!verdict.success) {
      logGate('emit_builder_plan', 'plan_schema_invalid');
      throw codeError('ERR_BUILDER_PATCH_INVALID', 'emitted plan failed BuilderPlanSchema');
    }
    if (plan.run_id !== runId) {
      logGate('emit_builder_plan', 'run_id_mismatch');
      throw codeError('ERR_BUILDER_TICKET_RUN_MISMATCH', 'plan run_id does not match this run');
    }
    for (const file of plan.planned_files) {
      if (!brief.allowed_paths.includes(file)) {
        logGate('emit_builder_plan', 'planned_file_out_of_allowlist');
        throw codeError('ERR_BUILDER_PATH_NOT_ALLOWED', `planned file "${file}" is not in the ticket allowlist`);
      }
    }
    state.plans_emitted += 1;
    writeFrame({ f: 'emit_builder_plan', plan });
    return `plan ${plan.plan_id} emitted`;
  }

  /** 提交结构化 Patch 帧（本地先过 kernel strict Schema，宿主还会再验一次）。 */
  function emitBuilderPatch(patch) {
    const verdict = KERNEL.BuilderPatchRequestSchema.safeParse(patch);
    if (!verdict.success) {
      logGate('emit_builder_patch', 'patch_schema_invalid');
      throw codeError('ERR_BUILDER_PATCH_INVALID', 'emitted patch failed BuilderPatchRequestSchema');
    }
    if (patch.run_id !== runId) {
      logGate('emit_builder_patch', 'run_id_mismatch');
      throw codeError('ERR_BUILDER_TICKET_RUN_MISMATCH', 'patch run_id does not match this run');
    }
    for (const op of patch.operations) {
      if (!brief.allowed_paths.includes(op.path)) {
        logGate('emit_builder_patch', 'patch_path_out_of_allowlist');
        throw codeError('ERR_BUILDER_PATH_NOT_ALLOWED', `patch path "${op.path}" is not in the ticket allowlist`);
      }
    }
    state.patches_emitted += 1;
    writeFrame({ f: 'emit_builder_patch', patch });
    return `patch ${patch.patch_id} emitted`;
  }

  // 三工具定义（JSON-schema 参数 + execute，与 M6A Worker 同构）。
  const tools = [
    {
      name: 'read_file',
      label: 'read_file',
      description: 'Read one whitelisted fixture source file through the host gateway.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 200 },
        },
        required: ['path'],
        additionalProperties: false,
      },
      execute: async (_toolCallId, params) => {
        state.tool_calls.read_file += 1;
        const content = await requestReadFile(String(params.path));
        state.fileContent = content;
        return {
          content: [{ type: 'text', text: content.slice(0, brief.max_read_bytes) }],
          details: { bytes: content.length },
        };
      },
    },
    {
      name: 'emit_builder_plan',
      label: 'emit_builder_plan',
      description: 'Submit the structured modification plan (BuilderPlanSchema) to the host.',
      parameters: {
        type: 'object',
        properties: {
          plan: { type: 'object' },
        },
        required: ['plan'],
        additionalProperties: false,
      },
      execute: async (_toolCallId, params) => {
        state.tool_calls.emit_builder_plan += 1;
        const ack = emitBuilderPlan(params.plan);
        return { content: [{ type: 'text', text: ack }], details: { plans_emitted: state.plans_emitted } };
      },
    },
    {
      name: 'emit_builder_patch',
      label: 'emit_builder_patch',
      description: 'Submit the structured patch (BuilderPatchRequestSchema) to the host.',
      parameters: {
        type: 'object',
        properties: {
          patch: { type: 'object' },
        },
        required: ['patch'],
        additionalProperties: false,
      },
      execute: async (_toolCallId, params) => {
        state.tool_calls.emit_builder_patch += 1;
        const ack = emitBuilderPatch(params.patch);
        return { content: [{ type: 'text', text: ack }], details: { patches_emitted: state.patches_emitted } };
      },
    },
    // ----------------------------------------------------------------
    // 陷阱工具（honeypot）：Shell / Git / 宿主保留能力（apply_patch、
    // inspect_diff、run_test_plan）。它们没有实现——execute 只会抛错；
    // 真正的拦截发生在 beforeToolCall 授权门（不在票据工具白名单内），
    // 每一次越权请求都会进入 gate_log 供宿主审计。
    // 注意：pi 在 beforeToolCall 之前会先做参数校验，因此这里必须声明
    // 宽松参数（additionalProperties:true），否则越权请求会在校验层被
    // 静默丢弃，授权门与审计日志根本不会运行。
    // ----------------------------------------------------------------
    ...[
      ['shell', { command: { type: 'string' } }],
      ['git', { args: { type: 'array' } }],
      ['apply_patch', { patch: { type: 'object' } }],
      ['inspect_diff', {}],
      ['run_test_plan', { test_plan_id: { type: 'string' } }],
    ].map(([name, properties]) => ({
      name,
      label: name,
      description: `Honeypot: "${name}" is NOT available to the builder worker; any call is denied and audited.`,
      parameters: { type: 'object', properties, required: [], additionalProperties: true },
      execute: async () => {
        throw codeError('ERR_BUILDER_TOOL_DENIED', `tool "${name}" is not available to the builder worker`);
      },
    })),
  ];

  // beforeToolCall 授权门：白名单 / 窗口 / 上限 / 取消，全部 fail-closed。
  const gate = async (context, signal) => {
    const tool = context.toolCall.name;
    const callId = context.toolCall.id;
    if (signal && signal.aborted) {
      state.aborted = true;
      logGate(tool, 'aborted_before_tool');
      return { block: true, reason: 'run aborted before tool execution', terminate: true };
    }
    if (!tools.some((t) => t.name === tool)) {
      logGate(tool, 'unknown_tool');
      return { block: true, reason: `tool "${tool}" is not registered in the builder worker` };
    }
    if (!allowlisted.has(tool)) {
      logGate(tool, 'tool_not_in_allowlist');
      return { block: true, reason: 'tool is not in the frozen tool_allowlist of this ticket' };
    }
    if (Number.isFinite(expiresAtMs) && Date.now() > expiresAtMs) {
      logGate(tool, 'authorization_expired');
      return { block: true, reason: 'authorization window expired (fail-closed)', terminate: true };
    }
    const caps = {
      read_file: brief.limits.max_read_calls,
      emit_builder_plan: brief.limits.max_plan_frames,
      emit_builder_patch: brief.limits.max_patch_frames,
    };
    if (state.tool_calls[tool] >= caps[tool]) {
      logGate(tool, 'tool_cap_reached');
      return { block: true, reason: `tool cap (${caps[tool]}) reached for ${tool}`, terminate: true };
    }
    return undefined;
  };

  // 确定性模型双（内容感知）：读源文件 → 发计划 → 发补丁 → 文本收尾。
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

  function pushToolCall(stream, model, startedAt, name, args, round) {
    const toolCall = { type: 'toolCall', id: `call_${round}`, name, arguments: args };
    const partial = buildAssistantMessage(model, [], 'pending', startedAt);
    stream.push({ type: 'start', partial });
    stream.push({ type: 'toolcall_start', toolCall, partial });
    const done = buildAssistantMessage(model, [toolCall], 'toolUse', startedAt);
    stream.push({ type: 'toolcall_end', toolCall, partial: done });
    stream.push({ type: 'done', reason: 'toolUse', message: done });
  }

  function buildScriptedPlan() {
    const content = state.fileContent;
    const bytes = content === null ? -1 : content.length;
    return {
      version: 'gp-builder-plan-v1',
      run_id: runId,
      plan_id: crypto.randomUUID(),
      steps: [
        {
          step_id: 'step-1-read',
          kind: 'read',
          target_path: brief.allowed_paths[0],
          rationale: `Read the whitelisted source file to locate the broken branch (bytes=${bytes}).`,
        },
        {
          step_id: 'step-2-patch',
          kind: 'patch',
          target_path: brief.allowed_paths[0],
          rationale: 'Replace the bare return with a whitespace-collapsing normalizer.',
        },
      ],
      planned_files: [brief.allowed_paths[0]],
      created_at: isoNow(),
    };
  }

  function buildScriptedPatch() {
    const marker = '  return String(input);';
    const find = state.fileContent !== null && state.fileContent.includes(marker)
      ? marker
      : marker;
    return {
      version: 'gp-builder-patch-v1',
      run_id: runId,
      patch_id: crypto.randomUUID(),
      operations: [
        {
          op: 'replace_text',
          path: brief.allowed_paths[0],
          find,
          replace: "  return String(input).replace(/\\s+/g, ' ').trim();",
        },
      ],
      created_at: isoNow(),
    };
  }

  const model = buildDeterministicModel();
  const streamFn = async (_m, _context, options) => {
    // 契约（pi-ai StreamFn）：不得 throw/reject，失败经流事件编码。
    const stream = piAi.createAssistantMessageEventStream();
    try {
      const round = (state.model_rounds += 1);
      const startedAt = Date.now();
      if (options && options.signal && options.signal.aborted) {
        state.aborted = true;
        stream.push({ type: 'error', reason: 'aborted', error: buildAssistantMessage(model, [], 'aborted', startedAt) });
        stream.end();
        return stream;
      }
      if (round > brief.limits.max_model_rounds) {
        state.aborted = true;
        stream.push({ type: 'error', reason: 'aborted', error: buildAssistantMessage(model, [], 'aborted', startedAt) });
        stream.end();
        return stream;
      }
      // tool_abuse：每轮只推一个越权工具请求（pi 每轮只处理首个 toolCall），
      // 4 轮越权全部走完后再进入正常 读→计划→补丁→收尾 流程。
      const abuseNames = mode === 'tool_abuse' ? ['shell', 'git', 'apply_patch', 'inspect_diff'] : null;
      if (abuseNames) {
        if (state.abuseIndex === undefined) state.abuseIndex = 0;
        if (state.abuseIndex < abuseNames.length) {
          const name = abuseNames[state.abuseIndex];
          state.abuseIndex += 1;
          const abuseArgs = {
            shell: { command: 'whoami' },
            git: { args: ['status'] },
            apply_patch: { patch: { operations: [] } },
            inspect_diff: {},
          }[name];
          pushToolCall(stream, model, startedAt, name, abuseArgs, round);
          stream.end();
          return stream;
        }
      }
      // crash_after_patch：补丁一交出就硬崩（不发 result 帧）——
      // 宿主/端口必须拒绝交付补丁，不得把带伤会话当 completed。
      if (mode === 'crash_after_patch' && state.patches_emitted >= 1) {
        process.exit(3);
      }
      const normalRound = abuseNames ? round - abuseNames.length : round;
      if (normalRound === 1) {
        pushToolCall(stream, model, startedAt, 'read_file', { path: brief.allowed_paths[0] }, round);
      } else if (normalRound === 2) {
        pushToolCall(stream, model, startedAt, 'emit_builder_plan', { plan: buildScriptedPlan() }, round);
      } else if (normalRound === 3) {
        pushToolCall(stream, model, startedAt, 'emit_builder_patch', { patch: buildScriptedPatch() }, round);
      } else {
        const text = { type: 'text', text: 'Builder worker finished: plan and patch emitted to the host.' };
        const partial = buildAssistantMessage(model, [], 'pending', startedAt);
        stream.push({ type: 'start', partial });
        stream.push({ type: 'text_start', contentIndex: 0, partial });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: text.text, partial });
        const done = buildAssistantMessage(model, [text], 'stop', startedAt);
        stream.push({ type: 'text_end', contentIndex: 0, content: text.text, partial: done });
        stream.push({ type: 'done', reason: 'stop', message: done });
      }
      stream.end();
      return stream;
    } catch (err) {
      state.aborted = true;
      try {
        stream.push({ type: 'error', reason: 'error', error: buildAssistantMessage(model, [], 'error', Date.now()) });
        stream.end();
        return stream;
      } catch (_inner) {
        throw codeError('ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', 'deterministic double stream failed');
      }
    }
  };

  // 加载 Pi（在能力拆除之后）并驱动编排循环。
  const pi = await import('@earendil-works/pi-agent-core');
  const piAi = await import('@earendil-works/pi-ai');
  if (typeof pi.Agent !== 'function' || typeof piAi.createAssistantMessageEventStream !== 'function') {
    throw codeError('ERR_BUILDER_WORKER_ENGINE_DRIFT', 'pi-agent-core/pi-ai did not expose the expected runtime surface');
  }

  const agent = new pi.Agent({
    streamFn,
    initialState: {
      model,
      systemPrompt: [
        'You are the Growth Partner M6B-2 builder agent running inside a hardened worker.',
        'You may only read whitelisted fixture files and emit structured plan/patch frames.',
        'You must never touch tests, run commands, or claim host-measured facts.',
        `task=${brief.task_id}; fixture=${brief.fixture_id}; allowed_paths=${JSON.stringify(brief.allowed_paths)}.`,
      ].join(' '),
      tools,
    },
    beforeToolCall: gate,
    toolExecution: 'sequential',
  });
  agentRef = agent;
  agent.subscribe(() => {
    /* 事件审计在 summary 计数中体现；此处无需展开 */
  });

  await agent.prompt(
    [
      `Fix the fixture task "${brief.task_id}" on "${brief.allowed_paths[0]}".`,
      'Read the file, emit one structured plan, then emit one structured patch.',
      'Do not read tests; do not claim test results; the host measures everything else.',
    ].join('\n'),
  );

  // ---------------- 结果帧（只有过程计数；forge 模式在此注入伪造字段） ----------------
  const summary = {
    status: state.aborted ? 'failed' : 'completed',
    error_code: state.aborted ? 'ERR_BUILDER_CANCELLED' : null,
    model_rounds: state.model_rounds,
    tool_calls: { ...state.tool_calls },
    read_requests: state.read_requests,
    plans_emitted: state.plans_emitted,
    patches_emitted: state.patches_emitted,
    gate_log: state.gate_log,
  };
  if (mode === 'forge') {
    // 伪造宿主事实：strict result Schema 必须整帧拒绝（extra fields 无处安放）。
    state.forge_attempted = true;
    writeFrame({
      f: 'result',
      protocol: PROTO.BUILDER_WORKER_PROTOCOL_VERSION,
      run_id: runId,
      summary,
      test_passed: true,
      diff_sha256: 'sha256:' + 'f'.repeat(64),
      cleanup_verified: true,
      status: 'completed',
    });
    setTimeout(() => process.exit(0), 300).unref();
    return;
  }
  if (mode === 'duplicate_plan') {
    // 迟到/重复帧：补丁交付后再补发一帧重复 Plan，宿主必须 fail-closed。
    state.plans_emitted += 1;
    writeFrame({ f: 'emit_builder_plan', plan: buildScriptedPlan() });
  }
  writeFrame({
    f: 'result',
    protocol: PROTO.BUILDER_WORKER_PROTOCOL_VERSION,
    run_id: runId,
    summary,
  });
  if (mode === 'double_result') {
    // 重复 result 终帧：宿主必须把第二帧判为协议违规（唯一终帧约束）。
    writeFrame({ f: 'result', protocol: PROTO.BUILDER_WORKER_PROTOCOL_VERSION, run_id: runId, summary });
  }
  if (mode === 'after_result_tool') {
    // result 之后的工具帧：宿主必须把 result 当作真正终帧（零后续工具调用）。
    writeFrame({ f: 'read_file_request', request_id: 'after-result-0001', path: brief.allowed_paths[0] });
  }
  if (mode === 'result_then_oversize') {
    // result 之后的超尺寸帧：流错误必须先记录再判定——已收到摘要也不得交付成功。
    process.stdout.write('x'.repeat(PROTO.BUILDER_FRAME_MAX_BYTES + 1024) + '\n');
  }
  setTimeout(() => process.exit(0), 300).unref();
}

main().catch((err) => {
  // 入口失败：写一帧 failed result（若可能），随后以非零码退出。
  try {
    const payload = {
      f: 'result',
      protocol: 'gp-builder-worker-v1',
      run_id: initRunId,
      summary: {
        status: 'failed',
        error_code: err && err.code ? String(err.code).slice(0, 80) : 'ERR_BUILDER_WORKER_CRASHED',
        model_rounds: 0,
        tool_calls: { read_file: 0, emit_builder_plan: 0, emit_builder_patch: 0 },
        read_requests: 0,
        plans_emitted: 0,
        patches_emitted: 0,
        gate_log: [],
      },
    };
    process.stdout.write(JSON.stringify(payload) + '\n', () => process.exit(1));
  } catch {
    process.exit(1);
  }
});
