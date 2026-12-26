'use strict';

/**
 * M6B-2 · 真实 Agent Builder 执行端口（Pi Worker 适配器）。
 *
 * 把 M6A 已验真的真实 pi-agent-core 编排循环装进 M6B-1 的 Builder 执行端口：
 * - Worker 只能 read_file / emit_builder_plan / emit_builder_patch；
 * - 真实补丁应用、测试、diff、Receipt 全部仍由 M6B-1 宿主控制器完成；
 * - 诚实口径：真实 Pi 编排循环 + 确定性模型双，不是真实模型生成。
 *
 * 供应商字段只存在于本适配器与 Worker 协议，不进入 kernel 契约。
 */

const KERNEL = require('../../vendor/kernel-main.cjs');
const HOST = require('./pi-builder-worker-host.cjs');
const BROKER = require('./builder-run-broker.cjs');
const PROTO = require('./agent-builder-protocol.cjs');

const BUILDER_EXECUTION_PORT_VERSION = 'gp-builder-port-v1';

/** 默认票据 TTL：5 分钟（上限 10 分钟由 kernel 常量约束）。 */
const DEFAULT_TICKET_TTL_MS = 5 * 60 * 1000;
/** Worker 会话默认超时。 */
const DEFAULT_SESSION_TIMEOUT_MS = HOST.DEFAULT_SESSION_TIMEOUT_MS;

function codeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

/**
 * 创建 Pi Builder 端口工厂。
 * @param {object} [options]
 * @param {() => Date|number|string} [options.now] 注入时钟（票据/会话共用）。
 * @param {object} [options.broker] 运行票据 broker；缺省自建。
 * @param {string} [options.mode] Worker 测试模式（normal/hang/forge/badseq/unknown_frame/flood/crash/read_test_file/escape_path）。
 * @param {number} [options.ticketTtlMs] 票据 TTL。
 * @param {number} [options.sessionTimeoutMs] Worker 会话超时。
 * @param {() => object} [options.jobProvider] 取当前作业请求（票据绑定与承诺重算需要完整 job）。
 * @param {(session: object) => void} [options.onSession] 会话创建钩子（验证门用它注入取消时机/检查 spawnCalls）。
 * @param {object} [options.workerHost] 预建 Worker 宿主（缺省自建；测试可注入 spawnImpl）。
 */
function createPiBuilderPort({
  now = () => new Date(),
  broker = null,
  mode = 'normal',
  ticketTtlMs = DEFAULT_TICKET_TTL_MS,
  sessionTimeoutMs = DEFAULT_SESSION_TIMEOUT_MS,
  jobProvider = null,
  onSession = null,
  workerHost = null,
} = {}) {
  const actualBroker = broker || BROKER.createBuilderRunBroker({ now });
  const host = workerHost || HOST.createPiBuilderWorkerHost({ now, broker: actualBroker });

  let session = null;
  let planDone = false;
  let patchDone = false;

  function requireJob(ctx) {
    const job = typeof jobProvider === 'function' ? jobProvider() : null;
    if (!job || job.run_id !== ctx.run_id) {
      const err = new Error('pi builder port requires the bound job for ticket issuance');
      err.code = 'ERR_BUILDER_TICKET_INVALID';
      throw err;
    }
    return job;
  }

  function startSession(ctx) {
    if (session) return session;
    const job = requireJob(ctx);
    // 一次性运行票据：绑定 run/job 承诺/baseline/引擎承诺/工具白名单/有效期
    // （无调用方绑定字段——本片唯一消费入口是宿主 spawn 链）。
    const ticket = actualBroker.issue({
      run_id: job.run_id,
      job,
      worker_engine_commitment: host.computeLocalWorkerEngineCommitment(),
      tool_allowlist: [...KERNEL.BUILDER_WORKER_TOOL_NAMES],
      ttl_ms: ticketTtlMs,
    });
    session = host.runSession({
      ticket,
      job,
      mode,
      readFile: (relativePath) => ctx.read_file(relativePath),
      timeoutMs: sessionTimeoutMs,
    });
    if (typeof onSession === 'function') {
      try { onSession(session); } catch { /* 钩子异常不影响会话 */ }
    }
    return session;
  }

  return {
    describe() {
      return {
        port_version: BUILDER_EXECUTION_PORT_VERSION,
        implementation: 'pi_builder_worker',
        worker_protocol: PROTO.BUILDER_WORKER_PROTOCOL_VERSION,
        capabilities: {
          model_calls: 'deterministic_double_driven',
          network: false,
          fs_direct: false,
          shell: false,
          git_write: false,
          tools_used: [...KERNEL.BUILDER_WORKER_TOOL_NAMES],
        },
      };
    },

    /**
     * M6B-2 收口：把控制器的正式取消入口（controller.cancel）传导到 Worker 会话。
     * 可选能力：M6B-1 确定性端口没有该方法，控制器按存在性调用。
     */
    cancel(reason) {
      if (session) {
        session.cancel(typeof reason === 'string' ? reason : 'cancelled by controller');
      }
    },

    async plan(ctx) {
      if (planDone) {
        const err = new Error('plan already produced for this run');
        err.code = 'ERR_BUILDER_PLAN_MISSING';
        throw err;
      }
      planDone = true;
      const s = startSession(ctx);
      // Worker 输出的 Plan 已在宿主泵内经过 strict Schema 校验。
      const plan = await s.planPromise;
      return plan;
    },

    async proposePatch(ctx) {
      if (patchDone) {
        const err = new Error('patch already produced for this run');
        err.code = 'ERR_BUILDER_PATCH_MISSING';
        throw err;
      }
      patchDone = true;
      const s = startSession(ctx);
      const patch = await s.patchPromise;
      // P0-3：收割终态——协议流与子进程都结束后（donePromise 落定），核验
      // 结果归属、Worker 自报状态、正常退出与真实清理；任何一项不满足都
      // fail-closed 拒绝交出补丁，绝不把带伤会话伪装成 completed。
      const outcome = await s.donePromise;
      if (!outcome || outcome.run_id !== ctx.run_id) {
        throw codeError('ERR_BUILDER_WORKER_PROTOCOL_VIOLATION', 'worker outcome ownership mismatch');
      }
      if (outcome.summary && outcome.summary.status !== 'completed') {
        throw codeError(outcome.summary.error_code || 'ERR_BUILDER_WORKER_CRASHED', 'worker reported a failed summary');
      }
      if (outcome.exit_code !== 0) {
        throw codeError('ERR_BUILDER_WORKER_CRASHED', `worker exited abnormally (code=${outcome.exit_code})`);
      }
      if (outcome.temp_dir_cleaned !== true) {
        throw codeError('ERR_BUILDER_CLEANUP_FAILED', 'worker temp directory was not cleaned');
      }
      return patch;
    },
  };
}

module.exports = {
  createPiBuilderPort,
  DEFAULT_TICKET_TTL_MS,
  DEFAULT_SESSION_TIMEOUT_MS,
};
