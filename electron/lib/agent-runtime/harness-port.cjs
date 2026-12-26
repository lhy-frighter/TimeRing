'use strict';
/**
 * M5A · AgentHarnessPort —— 供应商无关的 Agent 执行端口（契约层）。
 *
 * 依据（均为已签认决策，本文件只做契约，不接入任何具体引擎）：
 * - DECISION-LOG/0015：供应商无关最小端口；不暴露任何引擎专属（如 Pi）类型；
 *   明确不做 pause/resume（abort+continue ≠ 无损暂停恢复）。
 * - DECISION-LOG/0016 v2·C：停复用细化为 requestStopAfterStep / resumeFromCheckpoint /
 *   retryFromCheckpoint / cancel，运行时须声明支持位，不支持返回 unsupported，不伪装。
 * - docs/M5-AGENT-RUNTIME-HANDOFF.md：M5 合法输入只能是主进程解析后的
 *   ContextPackagePreview；默认无文件/网络/Shell/凭据权限；三网关分离。
 *
 * 本片（M5A 第一片）只提供：契约常量 + 结构校验 + 受控任务请求的 fail-closed 默认值。
 * 具体引擎（Pi 候选）在后续片接入；本文件不得出现任何引擎名。
 */

/** 端口方法全集（0015 八个 + 0016 v2 增补 resumeFromCheckpoint）。 */
const AGENT_HARNESS_PORT_METHODS = Object.freeze([
  'runTask',
  'cancel',
  'requestStopAfterStep',
  'retryFromCheckpoint',
  'resumeFromCheckpoint',
  'requestPermission',
  'emitCandidate',
  'getStatus',
  'getExecutionReceipt',
]);

/** 能力分级（0015）：每个能力标注引擎侧可得性。 */
const CAPABILITY_GRADES = Object.freeze(['native', 'hook', 'project', 'unsupported']);

/** 能力清单键：适配器应返回其中每一项的分级。 */
const CAPABILITY_KEYS = Object.freeze([
  'task_execution', // 能否执行一次受控任务
  'tool_calls', // 能否执行白名单内工具调用
  'fs_read', // 文件系统读
  'fs_write', // 文件系统写
  'network', // 网络访问
  'credentials', // 凭据接触
  'stop_after_step', // 协作停点（不承诺立即暂停）
  'checkpoint_retry', // 失败后从检查点恢复
  'checkpoint_resume', // 用户主动从检查点续跑
  'hard_cancel', // 硬取消（不保证可续）
]);

/** 生命周期/过程事件类型（供应商无关，禁止携带引擎专属类型）。 */
const HARNESS_EVENT_TYPES = Object.freeze([
  'run_started',
  'permission_requested',
  'permission_granted',
  'permission_denied',
  'tool_call_started',
  'tool_call_finished',
  'checkpoint_saved',
  'candidate_emitted',
  'stop_requested',
  'run_finished',
  'run_cancelled',
  'run_stopped_after_step',
  'run_failed',
  'run_expired',
]);

/** 终态事件：其后不得再有任何事件。 */
const TERMINAL_EVENT_TYPES = Object.freeze([
  'run_finished',
  'run_cancelled',
  'run_stopped_after_step',
  'run_failed',
  'run_expired',
]);

/** 计入步数上限的事件（防止无限工具循环/候选轰炸）。 */
const STEPPED_EVENT_TYPES = Object.freeze(['tool_call_started', 'candidate_emitted']);

/** 结构校验：对象是否实现了完整端口（不校验行为，只校验方法存在）。 */
function assertAgentHarness(obj) {
  const missing = [];
  if (!obj || typeof obj !== 'object') {
    return { ok: false, missing: AGENT_HARNESS_PORT_METHODS.slice() };
  }
  for (const m of AGENT_HARNESS_PORT_METHODS) {
    if (typeof obj[m] !== 'function') missing.push(m);
  }
  return { ok: missing.length === 0, missing };
}

/** 能力清单校验：每一项都必须给出 CAPABILITY_GRADES 之一的分级。 */
function assertCapabilityManifest(manifest) {
  const problems = [];
  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, problems: ['capability manifest must be an object'] };
  }
  for (const k of CAPABILITY_KEYS) {
    if (!CAPABILITY_GRADES.includes(manifest[k])) {
      problems.push(`capability "${k}" must be one of ${CAPABILITY_GRADES.join('|')}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/**
 * 构造受控任务请求（ControlledTaskRequest，0015）。
 * 一律 fail-closed：不给白名单就是不给能力。
 */
function buildControlledTaskRequest({ runId, purpose, contextPackage, now, timeoutMs = 120000, maxSteps = 24 }) {
  if (typeof runId !== 'string' || !runId) throw codeError('ERR_PAYLOAD', 'runId required');
  if (typeof purpose !== 'string' || !purpose) throw codeError('ERR_PAYLOAD', 'purpose required');
  if (!contextPackage || typeof contextPackage !== 'object') throw codeError('ERR_PAYLOAD', 'contextPackage required');
  const startedAt = typeof now === 'function' ? now() : new Date();
  const startedMs = startedAt instanceof Date ? startedAt.getTime() : Number(startedAt) || Date.now();
  const timeout = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 120000;
  const steps = Number.isInteger(maxSteps) && maxSteps > 0 ? maxSteps : 24;
  return {
    run_id: runId,
    purpose,
    /** 限定上下文包：M5 的唯一合法输入（handoff §2）。 */
    context_package: contextPackage,
    /** 工具白名单：默认空 = 不允许任何工具。 */
    tool_allowlist: [],
    /** 目录范围 + 读写分离：默认无任何文件系统访问。 */
    fs_scope: { read: [], write: [] },
    /** 网络范围：默认断网；白名单模式留给后续片按需启用。 */
    network: { mode: 'deny', allowlist: [] },
    /** 凭据：默认不接触任何凭据（密钥托管由主进程负责，运行时不得接触明文）。 */
    credentials: 'none',
    /** 超时与资源上限。 */
    timeout_ms: timeout,
    max_steps: steps,
    /** 到期时间（毫秒 epoch）：超过即应被取消，不得继续产出事件。 */
    expires_at: startedMs + timeout,
  };
}

/** 事件信封工厂：统一 seq/run_id/at，禁止缺环。 */
function makeHarnessEvent(type, runId, seq, payload, now) {
  if (!HARNESS_EVENT_TYPES.includes(type)) throw codeError('ERR_PAYLOAD', `unknown harness event type: ${type}`);
  if (typeof runId !== 'string' || !runId) throw codeError('ERR_PAYLOAD', 'run_id required');
  if (!Number.isInteger(seq) || seq < 1) throw codeError('ERR_PAYLOAD', 'seq must be a positive integer');
  const at = typeof now === 'function' ? now() : new Date();
  const atIso = at instanceof Date
    ? at.toISOString()
    : (typeof at === 'number' ? new Date(at).toISOString() : String(at));
  return {
    seq,
    run_id: runId,
    type,
    at: atIso,
    payload: payload && typeof payload === 'object' ? payload : {},
  };
}

function codeError(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

module.exports = {
  AGENT_HARNESS_PORT_METHODS,
  CAPABILITY_GRADES,
  CAPABILITY_KEYS,
  HARNESS_EVENT_TYPES,
  TERMINAL_EVENT_TYPES,
  STEPPED_EVENT_TYPES,
  assertAgentHarness,
  assertCapabilityManifest,
  buildControlledTaskRequest,
  makeHarnessEvent,
  codeError,
};
