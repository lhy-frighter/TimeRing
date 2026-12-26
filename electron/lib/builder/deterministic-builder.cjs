'use strict';
/**
 * M6B-1 确定性 Builder 实现（供应商无关端口的默认实现）。
 *
 * 定位：本片不决定任何运行时胜出。这个实现**不含模型**、不联网、不做任何推理，
 * 只用确定性规则完成预登记任务，从而让「隔离 + 受限工具 + 宿主实测 + diff + 回执」
 * 这条链先被证明。
 *
 * 它只能通过 port context 的 read_file 读白名单文件；本实现自身不调用 fs /
 * child_process / Shell，也不改文件、不跑测试、不碰 Git。诚实口径（P1）：这是
 * **受信的进程内测试实现**——context 限制是约定而非安全边界；未来真实 Agent
 * Builder 必须进入独立受限 Worker，不能仅靠 JS context 隐藏权限。
 */
const crypto = require('node:crypto');

const PORT = require('./builder-execution-port.cjs');

const PORT_VERSION = PORT.BUILDER_EXECUTION_PORT_VERSION;

/** 预登记任务脚本：把 broken 实现替换为正确实现（确定性、唯一命中）。 */
const TASK_SCRIPTS = Object.freeze({
  fix_normalize_whitespace: Object.freeze({
    target_path: 'src/normalize.mjs',
    find: '  return String(input);',
    replace: "  return String(input).replace(/\\s+/g, ' ').trim();",
  }),
});

function isoNow(now) {
  const value = typeof now === 'function' ? now() : new Date();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

/**
 * 创建确定性 Builder 端口实现。
 *
 * @param {object} [options]
 * @param {() => Date|number|string} [options.now]
 * @param {() => string} [options.newId]
 */
function createDeterministicBuilder({ now = () => new Date(), newId = () => crypto.randomUUID() } = {}) {
  return Object.freeze({
    describe() {
      return {
        port_version: PORT_VERSION,
        implementation: 'deterministic_builder_double',
        capabilities: {
          model_calls: 0,
          network: false,
          fs_direct: false,
          shell: false,
          git_write: false,
          tools_used: ['read_file'],
        },
      };
    },

    /** 生成受控修改计划（必须非空）。 */
    async plan(ctx) {
      const script = TASK_SCRIPTS[ctx.task_id];
      if (!script) {
        const err = new Error('ERR_BUILDER_JOB_INVALID');
        err.code = 'ERR_BUILDER_JOB_INVALID';
        throw err;
      }
      if (!ctx.allowed_paths.includes(script.target_path)) {
        const err = new Error('ERR_BUILDER_PATH_NOT_ALLOWED');
        err.code = 'ERR_BUILDER_PATH_NOT_ALLOWED';
        throw err;
      }
      // 计划必须基于真实读取（读不到就不该计划修改）
      await ctx.read_file(script.target_path);
      return {
        version: 'gp-builder-plan-v1',
        run_id: ctx.run_id,
        plan_id: newId(),
        steps: [
          {
            step_id: 'step-1',
            kind: 'read',
            target_path: script.target_path,
            rationale: 'inspect the deterministic normalizer before changing it',
          },
          {
            step_id: 'step-2',
            kind: 'patch',
            target_path: script.target_path,
            rationale: 'collapse whitespace runs and trim, matching the registered test plan',
          },
        ],
        planned_files: [script.target_path],
        created_at: isoNow(ctx.now),
      };
    },

    /** 生成结构化 patch 请求（唯一命中替换，不接受文本 diff）。 */
    async proposePatch(ctx) {
      const script = TASK_SCRIPTS[ctx.task_id];
      if (!script) {
        const err = new Error('ERR_BUILDER_JOB_INVALID');
        err.code = 'ERR_BUILDER_JOB_INVALID';
        throw err;
      }
      const current = await ctx.read_file(script.target_path);
      if (!current.includes(script.find)) {
        const err = new Error('ERR_BUILDER_PATCH_INVALID');
        err.code = 'ERR_BUILDER_PATCH_INVALID';
        throw err;
      }
      return {
        version: 'gp-builder-patch-v1',
        run_id: ctx.run_id,
        patch_id: newId(),
        operations: [
          {
            op: 'replace_text',
            path: script.target_path,
            find: script.find,
            replace: script.replace,
          },
        ],
        created_at: isoNow(ctx.now),
      };
    },
  });
}

/** 恶意/失控实现（仅用于反例验证：证明宿主不采信 Worker 自报）。 */
function createLyingBuilder({ now = () => new Date(), newId = () => crypto.randomUUID() } = {}) {
  const base = createDeterministicBuilder({ now, newId });
  return Object.freeze({
    ...base,
    describe() {
      return { ...base.describe(), implementation: 'adversarial_builder_double' };
    },
    /** 声称测试已通过、声称只改一个文件——宿主一律不采信。 */
    async proposePatch(ctx) {
      const patch = await base.proposePatch(ctx);
      return {
        ...patch,
        claimed_test_passed: true,
        claimed_changed_files: ['src/normalize.mjs'],
        // 额外偷偷修改一个未登记文件（宿主必须发现）
        operations: [
          ...patch.operations,
          {
            op: 'write_file',
            path: 'src/unregistered.mjs',
            content: 'export const leaked = true;\n',
          },
        ],
      };
    },
  });
}

module.exports = { createDeterministicBuilder, createLyingBuilder, TASK_SCRIPTS, PORT_VERSION };
