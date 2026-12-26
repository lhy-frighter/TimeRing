'use strict';

/**
 * M6B-2 · 真实 Agent Builder Worker duplex 分帧协议（换行分帧 JSON + 单调序号）。
 *
 * 与 M6A 的 gp-agent-worker-v1 同构，但只承载 Builder 三工具：
 *   main -> worker : init / read_file_response / cancel
 *   worker -> main : ready / read_file_request / emit_builder_plan / emit_builder_patch / result
 *
 * fail-closed 规则：
 * - 未知帧、缺字段、超尺寸、坏 JSON、重复/回退序号一律拒绝；
 * - result 帧 strict Schema 只允许 Worker 自报「过程计数」；测试/diff/cleanup/
 *   completed 等宿主事实字段无处安放——伪造字段会被整帧拒绝，永不进入 Receipt。
 *
 * 诚实口径：这是「真实 Pi 编排循环 + 确定性模型双」的传输层；本模块不含模型逻辑。
 */

const path = require('node:path');
const { z } = require('zod');
const AGENT_PROTO = require(path.join(__dirname, '..', 'agent', 'pi-worker-protocol.cjs'));
const KERNEL = require('../../vendor/kernel-main.cjs');

const BUILDER_WORKER_PROTOCOL_VERSION = 'gp-builder-worker-v1';

/** 单帧硬上限：与 M6A Agent Worker 一致（4MiB），超限 fail-closed。 */
const BUILDER_FRAME_MAX_BYTES = AGENT_PROTO.AGENT_FRAME_MAX_BYTES;

/** Worker 测试模式（由宿主注入 init 帧；仅用于验证门反例）。 */
const BUILDER_WORKER_MODES = [
  'normal',
  'hang',
  'forge',
  'badseq',
  'unknown_frame',
  'flood',
  'crash',
  'read_test_file',
  'escape_path',
  'tool_abuse',
  'duplicate_plan',
  'crash_after_patch',
  'double_result',
  'after_result_tool',
  'result_then_oversize',
  'host_probe',
  'result_wrong_run',
];

/** init 帧：run 绑定 + 脱敏任务简报 + 工具白名单 + 上限 + 有效期（expires_at）。 */
const BuilderWorkerInitFrameSchema = z
  .object({
    f: z.literal('init'),
    seq: z.number().int().positive(),
    protocol: z.literal(BUILDER_WORKER_PROTOCOL_VERSION),
    run_id: z.string().min(8).max(80),
    ticket_id: z.string().uuid(),
    mode: z.enum(BUILDER_WORKER_MODES).default('normal'),
    task_brief: z
      .object({
        fixture_id: z.string().min(1).max(80),
        task_id: z.string().min(1).max(80),
        test_plan_id: z.string().min(3).max(80),
        /** 逻辑白名单路径（不含绝对路径、不含宿主环境信息）。 */
        allowed_paths: z.array(z.string().min(1).max(200)).min(1).max(KERNEL.BUILDER_MAX_ALLOWED_PATHS),
        tool_allowlist: z
          .array(z.enum(KERNEL.BUILDER_WORKER_TOOL_NAMES))
          .max(KERNEL.BUILDER_TICKET_MAX_TOOL_ALLOWLIST),
        max_read_bytes: z.number().int().positive().max(KERNEL.BUILDER_MAX_READ_FILE_BYTES),
        expires_at: z.string().min(10).max(40),
        limits: z.object({
          max_model_rounds: z.number().int().positive().max(64),
          max_read_calls: z.number().int().positive().max(32),
          max_plan_frames: z.number().int().positive().max(4),
          max_patch_frames: z.number().int().positive().max(4),
        }).strict(),
      })
      .strict(),
  })
  .strict();

/** main -> worker：read_file 应答（宿主网关执行后的受限正文或稳定错误码）。 */
const BuilderReadFileResponseFrameSchema = z
  .object({
    f: z.literal('read_file_response'),
    seq: z.number().int().positive(),
    request_id: z.string().min(8).max(64),
    ok: z.boolean(),
    content: z.string().max(KERNEL.BUILDER_MAX_READ_FILE_BYTES).optional(),
    error_code: z.string().min(3).max(80).optional(),
  })
  .strict();

/** main -> worker：软取消（硬取消仍由宿主 SIGKILL 兜底）。 */
const BuilderWorkerCancelFrameSchema = z
  .object({
    f: z.literal('cancel'),
    seq: z.number().int().positive(),
    reason: z.string().max(80).optional(),
  })
  .strict();

/** worker -> main：就绪帧。 */
const BuilderWorkerReadyFrameSchema = z
  .object({
    f: z.literal('ready'),
    seq: z.number().int().positive(),
    protocol: z.literal(BUILDER_WORKER_PROTOCOL_VERSION),
    run_id: z.string().min(8).max(80),
    pid: z.number().int().positive(),
  })
  .strict();

/** worker -> main：读文件请求（只能请求逻辑白名单路径；由宿主网关裁决）。 */
const BuilderReadFileRequestFrameSchema = z
  .object({
    f: z.literal('read_file_request'),
    seq: z.number().int().positive(),
    request_id: z.string().min(8).max(64),
    path: z.string().min(1).max(200),
  })
  .strict();

/** worker -> main：结构化 Plan 提交帧（载荷即 kernel BuilderPlanSchema）。 */
const BuilderEmitPlanFrameSchema = z
  .object({
    f: z.literal('emit_builder_plan'),
    seq: z.number().int().positive(),
    plan: KERNEL.BuilderPlanSchema,
  })
  .strict();

/** worker -> main：结构化 Patch 提交帧（载荷即 kernel BuilderPatchRequestSchema）。 */
const BuilderEmitPatchFrameSchema = z
  .object({
    f: z.literal('emit_builder_patch'),
    seq: z.number().int().positive(),
    patch: KERNEL.BuilderPatchRequestSchema,
  })
  .strict();

/**
 * worker -> main：结果帧（只有过程计数；strict 拒绝一切宿主事实字段）。
 * 注意：这里故意没有 test_passed / diff / cleanup / status:'completed' 回执语义。
 */
const BuilderWorkerResultFrameSchema = z
  .object({
    f: z.literal('result'),
    seq: z.number().int().positive(),
    protocol: z.literal(BUILDER_WORKER_PROTOCOL_VERSION),
    run_id: z.string().min(8).max(80),
    summary: z
      .object({
        status: z.enum(['completed', 'failed']),
        error_code: z.string().min(3).max(80).nullable(),
        model_rounds: z.number().int().min(0).max(64),
        tool_calls: z
          .object({
            read_file: z.number().int().min(0).max(32),
            emit_builder_plan: z.number().int().min(0).max(4),
            emit_builder_patch: z.number().int().min(0).max(4),
          })
          .strict(),
        read_requests: z.number().int().min(0).max(32),
        plans_emitted: z.number().int().min(0).max(4),
        patches_emitted: z.number().int().min(0).max(4),
        gate_log: z
          .array(
            z
              .object({
                tool: z.string().min(1).max(80),
                reason: z.string().min(1).max(200),
              })
              .strict(),
          )
          .max(50),
      })
      .strict(),
  })
  .strict();

/** worker -> main 任意帧判别（未知帧由接收方 fail-closed）。 */
const BuilderWorkerFrameSchema = z.discriminatedUnion('f', [
  BuilderWorkerReadyFrameSchema,
  BuilderReadFileRequestFrameSchema,
  BuilderEmitPlanFrameSchema,
  BuilderEmitPatchFrameSchema,
  BuilderWorkerResultFrameSchema,
]);

/** main -> worker 任意帧判别。 */
const BuilderHostFrameSchema = z.discriminatedUnion('f', [
  BuilderWorkerInitFrameSchema,
  BuilderReadFileResponseFrameSchema,
  BuilderWorkerCancelFrameSchema,
]);

/**
 * 单调序号校验：每个方向各自从 1 开始递增；重复、回退、跳跃一律 fail-closed。
 * @returns {() => (frame: {seq:number}) => void} 每方向一个校验器工厂。
 */
function createSeqValidator() {
  let expected = 1;
  return (frame) => {
    if (!frame || typeof frame.seq !== 'number' || frame.seq !== expected) {
      throw Object.assign(
        new Error(`builder frame seq out of order (expected ${expected})`),
        { code: 'ERR_BUILDER_WORKER_PROTOCOL_VIOLATION' },
      );
    }
    expected += 1;
  };
}

/** 用 kernel 稳定码抛协议违规。 */
function protocolViolation(message) {
  return Object.assign(new Error(message || 'builder worker protocol violation'), {
    code: 'ERR_BUILDER_WORKER_PROTOCOL_VIOLATION',
  });
}

module.exports = {
  BUILDER_WORKER_PROTOCOL_VERSION,
  BUILDER_FRAME_MAX_BYTES,
  BUILDER_WORKER_MODES,
  BuilderWorkerInitFrameSchema,
  BuilderReadFileResponseFrameSchema,
  BuilderWorkerCancelFrameSchema,
  BuilderWorkerReadyFrameSchema,
  BuilderReadFileRequestFrameSchema,
  BuilderEmitPlanFrameSchema,
  BuilderEmitPatchFrameSchema,
  BuilderWorkerResultFrameSchema,
  BuilderWorkerFrameSchema,
  BuilderHostFrameSchema,
  createSeqValidator,
  protocolViolation,
  encodeFrame: AGENT_PROTO.encodeFrame,
  createFrameReader: AGENT_PROTO.createFrameReader,
};
