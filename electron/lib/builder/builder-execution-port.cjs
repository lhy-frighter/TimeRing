'use strict';
/**
 * M6B-1 Builder 执行端口（供应商无关，开工卡 §3.1）。
 *
 * 端口是 Builder 与「某个具体运行时实现」之间唯一接触面。本片提供两种实现：
 * - deterministic-builder.cjs：确定性实现（默认，无模型、无网络）；
 * - 未来任何真实运行时都必须实现同一端口，且**不得**获得端口之外的权限。
 *
 * 端口方法（与 kernel BUILDER_EXECUTION_PORT_METHODS 对齐）：
 * - describe()      → { port_version, implementation, capabilities }
 * - plan(ctx)       → BuilderPlan
 * - proposePatch(ctx) → BuilderPatchRequest
 *
 * ctx 只含：run_id、task_id、fixture_id、allowed_paths、read_file 回调、测试计划 id。
 * 诚实口径（P1）：ctx 只投递受限能力，但「只给 context」不是安全边界——同进程恶意
 * 端口实现仍可自行取得文件系统与子进程等能力。确定性端口是**受信的进程内测试实现**；
 * 未来真实 Agent Builder 必须进入独立受限 Worker，不能仅靠 JS context 隐藏权限。
 */
const KERNEL = require('../../vendor/kernel-main.cjs');

const { BUILDER_EXECUTION_PORT_METHODS, builderErrorCodeOf } = KERNEL;

/** 端口版本（与 Builder 契约版本独立演进）。 */
const BUILDER_EXECUTION_PORT_VERSION = 'gp-builder-port-v1';

/** 校验端口实现形状；不满足即 fail-closed。 */
function assertBuilderExecutionPort(port) {
  const missing = [];
  if (!port || typeof port !== 'object') {
    return { ok: false, missing: [...BUILDER_EXECUTION_PORT_METHODS] };
  }
  for (const method of BUILDER_EXECUTION_PORT_METHODS) {
    if (typeof port[method] !== 'function') missing.push(method);
  }
  return { ok: missing.length === 0, missing };
}

/** 构造端口上下文（只投递受限能力；但 context 本身不是安全边界，见文件头口径）。 */
function createPortContext({ runId, job, gateway, now }) {
  return Object.freeze({
    run_id: runId,
    task_id: job.task_id,
    fixture_id: job.fixture_id,
    test_plan_id: job.test_plan_id,
    allowed_paths: Object.freeze([...job.allowed_paths]),
    /** 唯一读文件通道：经网关白名单与尺寸校验。 */
    read_file: async (relativePath) => {
      if (!job.allowed_paths.includes(relativePath)) {
        const err = new Error('ERR_BUILDER_PATH_NOT_ALLOWED');
        err.code = 'ERR_BUILDER_PATH_NOT_ALLOWED';
        throw err;
      }
      const result = await gateway.call('read_file', { path: relativePath });
      return result.content;
    },
    now: () => (typeof now === 'function' ? now() : new Date()),
  });
}

/** 把端口抛出的异常折叠为稳定码（不泄露原始消息）。 */
function portFailure(err, fallback = 'ERR_BUILDER_JOB_INVALID') {
  const err2 = new Error(builderErrorCodeOf(err, fallback));
  err2.code = err2.message;
  return err2;
}

module.exports = {
  BUILDER_EXECUTION_PORT_VERSION,
  assertBuilderExecutionPort,
  createPortContext,
  portFailure,
};
