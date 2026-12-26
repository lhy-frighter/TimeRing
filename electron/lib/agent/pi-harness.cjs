'use strict';
/**
 * M6A A1 · Pi AgentRuntime Harness（供应商无关端口的具体适配）。
 *
 * - 实现 M5A harness-port 的 9 方法端口；能力分级如实申报（0016 v2·C）：
 *   stop_after_step / checkpoint_* 在 Pi 上不可靠实现 → 'unsupported'，
 *   不伪装、不把 abort 包装成 resume（M5 交接红线）。
 * - runTask 把 AgentWorkerRequest 发给 pi-worker-host，并把 worker 单帧事件
 *   翻译为供应商无关的 harness 事件流（seq 严格递增、终态收尾）。
 * - 工具白名单 fail-closed（双层）：授权随 AgentWorkerRequest.tool_allowlist 下发，
 *   Worker 的 beforeToolCall 在执行前拦截未授权工具（P0-1）；harness 层再把
 *   未授权的 tool_call_started / candidate_emitted 事件过滤为 permission_denied 审计，
 *   保证 M5 网关（空白名单=硬失败）语义下不外泄未授权事件。
 * - A2 closeout（P0-3/P0-5）：按 run 保留宿主验真后的 Worker 回执与模型桥统计，
 *   经 getRunEvidence/getExecutionReceipt 交给 Broker 构建实测 Receipt；
 *   cancel 同时中止 Worker 与父进程模型桥（AbortSignal 传播）。
 */

const path = require('node:path');
const {
  makeHarnessEvent,
  codeError,
  assertCapabilityManifest,
  CAPABILITY_KEYS,
} = require('../agent-runtime/harness-port.cjs');
const { runPiWorker } = require('./pi-worker-host.cjs');
const KERNEL = require(path.join(__dirname, '..', '..', 'vendor', 'kernel-main.cjs'));

const RUNTIME_NAME = KERNEL.AGENT_RUNTIME_PINNED.runtime; // 'pi-agent-core'

/** 能力分级：hook = 通过引擎钩子/适配层实现；unsupported = 如实不可用。 */
const PI_CAPABILITIES = Object.freeze({
  task_execution: 'hook',
  tool_calls: 'hook',
  fs_read: 'unsupported',
  fs_write: 'unsupported',
  network: 'unsupported',
  credentials: 'unsupported',
  stop_after_step: 'unsupported',
  checkpoint_retry: 'unsupported',
  checkpoint_resume: 'unsupported',
  hard_cancel: 'native',
});

/** P0-4：对外只回稳定码 + 固定脱敏文案；原始异常文本不进入 harness 事件流。 */
const SANITIZED_MESSAGES = {
  ERR_AGENT_RUNTIME_NODE_UNSUPPORTED: 'standalone Node runtime unavailable or below pinned minimum',
  ERR_AGENT_RUNTIME_ENGINE_DRIFT: 'pinned engine files failed integrity verification',
  ERR_AGENT_RUNTIME_REQUEST_INVALID: 'worker request failed schema validation',
  ERR_AGENT_RUNTIME_AUTHORIZATION_EXPIRED: 'authorization window expired before worker spawn',
  ERR_AGENT_RUNTIME_WORKER_TIMEOUT: 'worker exceeded time budget',
  ERR_AGENT_RUNTIME_WORKER_OUTPUT_OVERFLOW: 'worker output exceeded cap',
  ERR_AGENT_RUNTIME_WORKER_SPAWN_FAILED: 'worker spawn failed',
  ERR_AGENT_RUNTIME_WORKER_RESULT_INVALID: 'worker result failed schema validation',
  ERR_AGENT_RUNTIME_TERMINATION_PENDING: 'worker did not terminate within grace period',
  ERR_AGENT_RUNTIME_WORKER_FAILED: 'worker execution failed (details withheld; see stable error_code)',
};

function sanitizedFailureMessage(code, fallbackMessage) {
  return SANITIZED_MESSAGES[code] || (fallbackMessage ? String(fallbackMessage).slice(0, 200) : 'worker execution failed (details withheld; see stable error_code)');
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function createPiHarness({ now = () => new Date(), createModelBridge } = {}) {
  const manifestCheck = assertCapabilityManifest(PI_CAPABILITIES);
  if (!manifestCheck.ok) {
    throw codeError('ERR_AGENT_CAPABILITY_MANIFEST', manifestCheck.problems.join('; '));
  }
  let activeRun = null;
  // A2 closeout P0-3：按 run 保留宿主验真后的执行证据（Worker 回执 + 模型桥统计），
  // 供 Broker 构建产品 Receipt 时取实测值，而不是自行拼理想值。
  const runRecords = new Map();
  let lastRunId = null;
  // A2：可选的模型桥工厂。给定运行上下文返回 {handleRequest(frame)->Promise<response>}
  // 或 null（保持 A1 确定性双内嵌脚本）。桥的凭据永远不进入 Worker 进程。
  const bridgeFactory = typeof createModelBridge === 'function' ? createModelBridge : null;

  function unsupported(method, capability) {
    throw codeError(
      'ERR_AGENT_CAPABILITY_UNSUPPORTED',
      `${method} is graded "${capability}" for the ${RUNTIME_NAME} adapter (M6A PoC); refusing to fake it`,
    );
  }

  return {
    capabilities: PI_CAPABILITIES,
    runtime: RUNTIME_NAME,

    runTask(request) {
      if (!request || typeof request !== 'object') {
        throw codeError('ERR_PAYLOAD', 'controlled task request required');
      }
      if (typeof request.run_id !== 'string' || !request.run_id) {
        throw codeError('ERR_PAYLOAD', 'run_id required');
      }
      if (!KERNEL.CONTEXT_PACKAGE_PURPOSES.includes(request.purpose)) {
        throw codeError('ERR_PAYLOAD', `purpose "${request.purpose}" is not a valid context package purpose`);
      }
      const pkgCheck = KERNEL.ContextPackagePreviewSchema.safeParse(request.context_package);
      if (!pkgCheck.success) {
        throw codeError('ERR_PAYLOAD', 'context_package failed ContextPackagePreviewSchema');
      }
      const allowlist = Array.isArray(request.tool_allowlist) ? request.tool_allowlist.filter((t) => typeof t === 'string') : [];
      const timeoutMs = clampInt(request.timeout_ms, 1000, 600000, 120000);

      const workerRequest = {
        version: KERNEL.AGENT_WORKER_PROTOCOL_VERSION,
        run_id: request.run_id,
        purpose: request.purpose,
        context_package: pkgCheck.data,
        // P0-1：把冻结后的工具授权带给 Worker，由 beforeToolCall 在执行前强制校验；
        // 空白名单 = Worker 内零工具执行、零候选，而非仅靠 Harness 事后过滤。
        tool_allowlist: allowlist,
        // A2 closeout P0-1：活体知识投影（正文级承诺）随请求下发；A1 legacy 请求无此字段。
        projection: request.projection ?? undefined,
        // 场景工作台 W1：需求文本与所选能力随请求下发（Worker 注入模型输入；
        // 确定性双按 expected_output 产出对应候选类型）。无任务指令时缺省缺省。
        task_directive: request.task_directive ?? undefined,
        // W1 最后一轮收口：model_route 由 Broker 票据/主进程路由判定下发
        // （真实模型 vs 确定性回退），不再硬编码；scenario_authorization 仅
        // 已确认的场景工作台运行携带（每次真实外发前由桥核验路由承诺）。
        model_route:
          request.model_route && request.model_route.mode === 'real_provider'
            ? { mode: 'real_provider' }
            : { mode: 'deterministic_gateway_double' },
        scenario_authorization:
          request.scenario_authorization && typeof request.scenario_authorization === 'object'
            ? {
                confirmation_id: String(request.scenario_authorization.confirmation_id),
                model_route_commitment: String(request.scenario_authorization.model_route_commitment),
              }
            : undefined,
        limits: {
          max_steps: clampInt(request.max_steps, 1, 64, 24),
          max_model_rounds: 8,
          timeout_ms: timeoutMs,
          max_output_bytes: 4 * 1024 * 1024,
          max_candidates: KERNEL.AGENT_MAX_CANDIDATES,
        },
        issued_at: new Date(now()).toISOString(),
        expires_at: new Date(
          Number.isFinite(request.expires_at) ? request.expires_at : Date.now() + timeoutMs,
        ).toISOString(),
      };

      const runId = request.run_id;
      const self = this;
      async function* run() {
        let seq = 0;
        const next = (type, payload) => makeHarnessEvent(type, runId, (seq += 1), payload, now());
        const runRecord = {
          run_id: runId,
          handle: null,
          modelBridge: null,
          modelMode: 'deterministic_gateway_double',
          executionReceipt: null,
          modelStats: null,
          startedAt: now(),
        };
        runRecords.set(runId, runRecord);
        lastRunId = runId;

        let handle = null;
        let modelBridge = null;
        try {
          // A2 closeout：先创建 handle（worker/桥生命周期），再发 run_started，
          // 使 cancel 可在事件流任意时点生效（P0-2/P0-5）。
          try {
            modelBridge = bridgeFactory ? bridgeFactory({ runId, request: workerRequest }) : null;
          } catch (err) {
            yield next('run_failed', {
              code: 'ERR_AGENT_MODEL_BRIDGE_FAILED',
              message: sanitizedFailureMessage('ERR_AGENT_MODEL_BRIDGE_FAILED'),
            });
            return;
          }
          runRecord.modelBridge = modelBridge;
          runRecord.modelMode = modelBridge && modelBridge.mode ? modelBridge.mode : 'deterministic_gateway_double';

          try {
            handle = runPiWorker({ request: workerRequest, timeoutMs, modelBridge });
          } catch (err) {
            yield next('run_failed', {
              code: err && err.code ? err.code : 'ERR_AGENT_RUNTIME_WORKER_FAILED',
              message: sanitizedFailureMessage(err && err.code, err && err.message),
            });
            return;
          }
          runRecord.handle = handle;
          activeRun = runRecord;
          // A2 closeout P0-2/P0-3：等真实 spawn 完成后再发 run_started，保证 worker_pid 是实测值
          //（子进程要等 Node 探测 + 引擎逐文件验真之后才 spawn，同步返回 handle 时 pid 尚不存在）。
          if (handle.whenSpawned && typeof handle.whenSpawned.then === 'function') {
            await handle.whenSpawned;
          }
          yield next('run_started', {
            purpose: request.purpose,
            runtime: RUNTIME_NAME,
            model_mode: runRecord.modelMode,
            worker_pid: handle.pid ?? null,
          });

          let frame;
          try {
            frame = await handle.promise;
          } catch (err) {
            runRecord.modelStats = modelBridge && typeof modelBridge.getStats === 'function' ? modelBridge.getStats() : null;
            yield next('run_failed', {
              code: err && err.code ? err.code : 'ERR_AGENT_RUNTIME_WORKER_FAILED',
              message: sanitizedFailureMessage(err && err.code, err && err.message),
              model_stats: runRecord.modelStats,
            });
            return;
          }

          // P0-3：只采信宿主验真后的 Worker 回执与桥统计（frame.receipt 已由
          // pi-worker-host 做 Schema + engine 绑定校验并覆写 worker_pid/temp_dir_cleaned）。
          runRecord.executionReceipt = frame.receipt || null;
          runRecord.modelStats = modelBridge && typeof modelBridge.getStats === 'function' ? modelBridge.getStats() : null;

          if (frame.status === 'cancelled') {
            yield next('run_cancelled', { reason: 'hard_cancel', runtime: RUNTIME_NAME, model_stats: runRecord.modelStats });
            return;
          }
          if (frame.status === 'failed') {
            yield next('run_failed', {
              code: frame.error_code || 'ERR_AGENT_RUNTIME_WORKER_FAILED',
              message: sanitizedFailureMessage(frame.error_code, frame.error_message),
              model_stats: runRecord.modelStats,
            });
            return;
          }

          const allowedTools = new Set(allowlist);
          for (const ev of frame.events || []) {
            switch (ev.type) {
              case 'tool_call_started': {
                if (allowedTools.has(ev.tool)) {
                  yield next('tool_call_started', { tool: ev.tool, call_id: ev.call_id });
                } else {
                  yield next('permission_denied', { type: 'tool', need: `tool:${ev.tool}`, reason: 'tool_not_in_allowlist' });
                }
                break;
              }
              case 'tool_call_blocked': {
                yield next('permission_denied', { type: 'gate', need: `tool:${ev.tool}`, reason: ev.reason_code || 'gate_blocked' });
                break;
              }
              case 'tool_call_finished': {
                if (allowedTools.has(ev.tool)) {
                  yield next('tool_call_finished', { tool: ev.tool, call_id: ev.call_id, is_error: !!ev.is_error });
                }
                break;
              }
              case 'candidate_emitted': {
                if (allowedTools.has('emit_candidate')) {
                  yield next('candidate_emitted', { candidate: ev.candidate });
                }
                break;
              }
              default:
                break;
            }
          }

          if (frame.result && frame.result.status === 'completed') {
            yield next('run_finished', {
              status: 'completed',
              steps: frame.result.steps,
              candidates_emitted: frame.result.candidates_emitted,
              gate_denials: (frame.gate_log || []).filter((g) => g.decision === 'blocked').length,
              worker_pid: (frame.receipt && frame.receipt.worker_pid) ?? null,
              temp_dir_cleaned: (frame.receipt && frame.receipt.temp_dir_cleaned) ?? null,
              model_stats: runRecord.modelStats,
            });
          } else if (frame.result && frame.result.status === 'stopped') {
            yield next('run_stopped_after_step', { reason: 'agent_stopped', steps: frame.result.steps, model_stats: runRecord.modelStats });
          } else {
            const failCode = (frame.result && frame.result.error_code) || 'ERR_AGENT_RUNTIME_WORKER_FAILED';
            yield next('run_failed', {
              code: failCode,
              message: sanitizedFailureMessage(failCode, frame.error_message),
              model_stats: runRecord.modelStats,
            });
          }
        } finally {
          if (activeRun && activeRun.run_id === runId) activeRun = null;
          if (handle && typeof handle.cancel === 'function') {
            // 生成器被提前关闭（网关取消/迭代中断）时，确保 worker 被回收；
            // 对已终态运行是 no-op（settle-once）。
            handle.cancel();
          }
        }
      }

      return run.call(self);
    },

    cancel(runId) {
      if (!activeRun || (runId !== undefined && activeRun.run_id !== runId)) {
        return false;
      }
      // P0-5：取消同时命中 Worker（SIGKILL）与父进程模型桥（AbortSignal + 迟到丢弃）。
      if (activeRun.modelBridge && typeof activeRun.modelBridge.abort === 'function') {
        activeRun.modelBridge.abort();
      }
      if (activeRun.handle && typeof activeRun.handle.cancel === 'function') {
        activeRun.handle.cancel();
      }
      return true;
    },

    requestStopAfterStep() {
      unsupported('requestStopAfterStep', PI_CAPABILITIES.stop_after_step);
    },

    retryFromCheckpoint() {
      unsupported('retryFromCheckpoint', PI_CAPABILITIES.checkpoint_retry);
    },

    resumeFromCheckpoint() {
      unsupported('resumeFromCheckpoint', PI_CAPABILITIES.checkpoint_resume);
    },

    requestPermission() {
      unsupported('requestPermission', 'unsupported');
    },

    emitCandidate() {
      unsupported('emitCandidate', 'unsupported');
    },

    getStatus() {
      return {
        runtime: RUNTIME_NAME,
        active_run_id: activeRun ? activeRun.run_id : null,
        capabilities: PI_CAPABILITIES,
      };
    },

    /** A2 closeout P0-3：宿主验真后的执行证据（Worker 回执 + 模型桥统计）。 */
    getRunEvidence(runId) {
      const record = runRecords.get(runId ?? lastRunId);
      if (!record) return null;
      // 运行中 frame 尚未到达时，model_stats 取桥的实时统计（供 Broker/UI 观测在途轮次）。
      const liveStats = record.modelBridge && typeof record.modelBridge.getStats === 'function'
        ? record.modelBridge.getStats()
        : null;
      return {
        run_id: record.run_id,
        execution_receipt: record.executionReceipt,
        model_stats: record.modelStats || liveStats,
        model_mode: record.modelMode,
      };
    },

    getExecutionReceipt(runId) {
      const record = runRecords.get(runId ?? lastRunId);
      return record ? record.executionReceipt : null;
    },
  };
}

module.exports = { createPiHarness, PI_CAPABILITIES, CAPABILITY_KEYS };
