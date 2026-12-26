'use strict';

/**
 * M6A A2 · AgentRun duplex framed protocol（换行分帧 JSON）。
 *
 * 复用 A1 的稳定常量与 schema；帧格式全部 fail-closed：
 * 未知帧、缺字段、超尺寸、坏 JSON 一律拒绝并给出稳定码。
 *
 * 方向（main -> worker）：init / model_response / cancel
 * 方向（worker -> main）：ready / model_request / progress / result
 */

const { z } = require('zod');

const AGENT_WORKER_PROTOCOL_VERSION = 'gp-agent-worker-v1';

// 单帧硬上限（与 M5B/Worker stdout 防御一致）。
const AGENT_FRAME_MAX_BYTES = 4 * 1024 * 1024;
// 模型响应帧等待上限（broker 单请求计时；超时即 fail-closed）。
const AGENT_MODEL_RESPONSE_TIMEOUT_MS = 120 * 1000;

/** worker -> main：模型请求帧（Pi loop -> 父进程 ModelGateway 桥）。 */
const AgentModelRequestFrameSchema = z
  .object({
    f: z.literal('model_request'),
    request_id: z.string().min(8).max(64),
    round: z.number().int().positive(),
    // 桥上只传对话投影（role + 文本/工具声明），不传凭据或环境。
    messages: z
      .array(
        z
          .object({
            role: z.enum(['system', 'user', 'assistant', 'tool']),
            text: z.string().max(128 * 1024),
          })
          .strict(),
      )
      .max(64),
  })
  .strict();

/** main -> worker：模型响应帧（脱敏后的纯文本/工具调用载荷）。 */
const AgentModelResponseFrameSchema = z
  .object({
    f: z.literal('model_response'),
    request_id: z.string().min(8).max(64),
    ok: z.boolean(),
    // ok=true：桥回的助手消息投影；ok=false：稳定错误码。
    content: z
      .array(
        z.union([
          z.object({ type: z.literal('text'), text: z.string().max(1024 * 1024) }).strict(),
          z
            .object({
              type: z.literal('toolCall'),
              id: z.string().min(1).max(128),
              name: z.string().min(1).max(80),
              arguments: z.record(z.string(), z.unknown()),
            })
            .strict(),
        ]),
      )
      .max(32)
      .optional(),
    stop_reason: z.enum(['stop', 'toolUse', 'length']).optional(),
    error_code: z.string().min(3).max(80).optional(),
  })
  .strict();

/** main -> worker：init 帧（brokered 模式的首帧，替代 A1 的整段 stdin）。 */
const AgentWorkerInitFrameSchema = z
  .object({
    f: z.literal('init'),
    request: z.record(z.string(), z.unknown()),
  })
  .strict();

/** main -> worker：cancel 帧（软取消；硬取消仍由宿主 SIGKILL 兜底）。 */
const AgentWorkerCancelFrameSchema = z
  .object({
    f: z.literal('cancel'),
    reason: z.string().max(80).optional(),
  })
  .strict();

/** worker -> main：就绪/进度/结果帧。 */
const AgentWorkerReadyFrameSchema = z
  .object({
    f: z.literal('ready'),
    protocol: z.literal(AGENT_WORKER_PROTOCOL_VERSION),
    run_id: z.string().min(1).max(80),
    pid: z.number().int().positive(),
  })
  .strict();

const AgentWorkerProgressFrameSchema = z
  .object({
    f: z.literal('progress'),
    run_id: z.string().min(1).max(80),
    events: z.array(z.record(z.string(), z.unknown())).max(64),
  })
  .strict();

const AgentWorkerResultFrameSchema = z
  .object({
    f: z.literal('result'),
    protocol: z.literal(AGENT_WORKER_PROTOCOL_VERSION),
    run_id: z.string().min(1).max(80),
    result: z.record(z.string(), z.unknown()),
    candidates: z.array(z.record(z.string(), z.unknown())).max(2),
    receipt: z.record(z.string(), z.unknown()).nullable(),
    events: z.array(z.record(z.string(), z.unknown())).max(200),
    gate_log: z.array(z.record(z.string(), z.unknown())).max(50),
  })
  .strict();

/** worker -> main 的任意帧判别（未知帧由接收方 fail-closed）。 */
const AgentWorkerFrameSchema = z.discriminatedUnion('f', [
  AgentWorkerReadyFrameSchema,
  AgentModelRequestFrameSchema,
  AgentWorkerProgressFrameSchema,
  AgentWorkerResultFrameSchema,
]);

/** main -> worker 的任意帧判别。 */
const AgentHostFrameSchema = z.discriminatedUnion('f', [
  AgentWorkerInitFrameSchema,
  AgentModelResponseFrameSchema,
  AgentWorkerCancelFrameSchema,
]);

function encodeFrame(value) {
  const line = JSON.stringify(value);
  const bytes = Buffer.byteLength(line, 'utf8');
  if (bytes > AGENT_FRAME_MAX_BYTES) {
    throw Object.assign(new Error('agent frame exceeds hard limit'), {
      code: 'ERR_AGENT_FRAME_TOO_LARGE',
    });
  }
  return line + '\n';
}

/**
 * 行分帧读取器：把可读流切成 JSON 帧；超尺寸/坏 JSON/半途结束都 fail-closed。
 * 返回 { frames: AsyncIterable<any>, close() }。
 */
function createFrameReader(readable, { maxBytes = AGENT_FRAME_MAX_BYTES } = {}) {
  let buffer = '';
  let truncated = false;
  let closed = false;
  const pending = [];
  let waiting = null;
  let error = null;
  let done = false;

  const fail = (err) => {
    error = err;
    done = true;
    if (waiting) {
      const w = waiting;
      waiting = null;
      w.reject(err);
    }
  };

  const onData = (chunk) => {
    if (closed) return;
    buffer += chunk.toString('utf8');
    if (Buffer.byteLength(buffer, 'utf8') > maxBytes) {
      // 超尺寸：丢弃缓冲并判死（fail-closed，不尝试恢复）。
      truncated = true;
      buffer = '';
      fail(Object.assign(new Error('agent frame exceeds hard limit'), {
        code: 'ERR_AGENT_FRAME_TOO_LARGE',
      }));
      return;
    }
    let idx;
    // eslint-disable-next-line no-cond-assign
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        fail(Object.assign(new Error('agent frame is not valid json'), {
          code: 'ERR_AGENT_FRAME_INVALID',
        }));
        return;
      }
      pending.push(frame);
      if (waiting) {
        const w = waiting;
        waiting = null;
        const next = pending.shift();
        if (next !== undefined) w.resolve({ value: next, done: false });
      }
    }
  };

  const onEnd = () => {
    done = true;
    if (waiting) {
      const w = waiting;
      waiting = null;
      w.resolve({ value: undefined, done: true });
    }
  };

  const onError = (err) => {
    fail(err && err.code === 'EPIPE' ? Object.assign(new Error('worker stream closed'), { code: 'ERR_AGENT_STREAM_CLOSED' }) : err);
  };

  readable.on('data', onData);
  readable.on('end', onEnd);
  readable.on('error', onError);

  return {
    isTruncated: () => truncated,
    close() {
      closed = true;
      buffer = '';
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (pending.length > 0) {
            return Promise.resolve({ value: pending.shift(), done: false });
          }
          if (error) return Promise.reject(error);
          if (done) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve, reject) => {
            waiting = { resolve, reject };
          });
        },
      };
    },
  };
}

module.exports = {
  AGENT_WORKER_PROTOCOL_VERSION,
  AGENT_FRAME_MAX_BYTES,
  AGENT_MODEL_RESPONSE_TIMEOUT_MS,
  AgentModelRequestFrameSchema,
  AgentModelResponseFrameSchema,
  AgentWorkerInitFrameSchema,
  AgentWorkerCancelFrameSchema,
  AgentWorkerReadyFrameSchema,
  AgentWorkerProgressFrameSchema,
  AgentWorkerResultFrameSchema,
  AgentWorkerFrameSchema,
  AgentHostFrameSchema,
  encodeFrame,
  createFrameReader,
};
