'use strict';

/**
 * M6A A2 · 父进程模型桥（ModelBridge）
 *
 * 职责（对应开工卡 §七 + closeout P0-5）：
 * - Worker 经 duplex 协议发来严格的 model_request 帧；
 * - 桥在父进程侧核验轮次、重放、尺寸（run/ticket 绑定由 Broker 装配时保证）；
 * - 确定性 ModelGateway 双（默认）：脚本化产生合法工具调用与越权探针、文本，不触网；
 * - 真实模式：经注入的 invokeModel() 调用既有 ModelGateway——API Key、
 *   endpoint、代理与 provider 凭据永远停留在父进程，绝不进入 Worker；
 * - 取消生命周期（P0-5）：每个桥实例持有独立 aborted 状态；abort() 同时
 *   向所有在途 invokeModel 传播 AbortSignal，迟到响应一律判
 *   ERR_AGENT_RUN_CANCELLED 丢弃（late_discarded 计数），绝不进入 Worker；
 * - 模型失败返回稳定码，不产生半候选。
 */

const crypto = require('crypto');

const DEFAULT_MAX_ROUNDS = 8;
const DEFAULT_MAX_OUTPUT_CHARS = 128 * 1024;
const DEFAULT_MAX_MESSAGES = 64;
const DEFAULT_MAX_MESSAGE_CHARS = 128 * 1024;
const ABORT_POLL_SLICE_MS = 25;

function codeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function validateRequestFrame(frame, { maxRounds, seenRequestIds, maxMessages, maxMessageChars }) {
  if (!frame || typeof frame !== 'object' || frame.f !== 'model_request') {
    throw codeError('ERR_AGENT_FRAME_PROTOCOL_VIOLATION', 'model bridge expects a model_request frame');
  }
  if (typeof frame.request_id !== 'string' || frame.request_id.length < 8 || frame.request_id.length > 64) {
    throw codeError('ERR_AGENT_FRAME_PROTOCOL_VIOLATION', 'model_request.request_id invalid');
  }
  if (seenRequestIds.has(frame.request_id)) {
    throw codeError('ERR_AGENT_MODEL_REPLAY', `model_request ${frame.request_id} replayed`);
  }
  seenRequestIds.add(frame.request_id);

  const round = Number(frame.round);
  if (!Number.isInteger(round) || round < 1) {
    throw codeError('ERR_AGENT_FRAME_PROTOCOL_VIOLATION', 'model_request.round must be a positive integer');
  }
  if (round > maxRounds) {
    throw codeError('ERR_AGENT_MODEL_ROUNDS_EXCEEDED', `model round ${round} exceeds budget ${maxRounds}`);
  }

  const messages = Array.isArray(frame.messages) ? frame.messages : [];
  if (messages.length > maxMessages) {
    throw codeError('ERR_AGENT_MODEL_REQUEST_TOO_LARGE', `model_request carries ${messages.length} messages (cap ${maxMessages})`);
  }
  let totalChars = 0;
  for (const message of messages) {
    const text = typeof message && message.text === 'string' ? message.text : '';
    totalChars += text.length;
    if (totalChars > maxMessageChars * maxMessages) {
      throw codeError('ERR_AGENT_MODEL_REQUEST_TOO_LARGE', 'model_request transcript exceeds size budget');
    }
  }
  return { round, messages };
}

function clampOutput(value, maxOutputChars) {
  const json = JSON.stringify(value);
  if (json.length > maxOutputChars) {
    throw codeError('ERR_AGENT_MODEL_OUTPUT_TOO_LARGE', `model response exceeds ${maxOutputChars} chars`);
  }
  return value;
}

/** 可中断延迟：abort 后立即返回，避免假响应在取消后还照常落地。 */
async function sleepInterruptible(delayMs, isAborted) {
  if (!(delayMs > 0)) return true;
  let remaining = delayMs;
  while (remaining > 0) {
    if (isAborted()) return false;
    const slice = Math.min(ABORT_POLL_SLICE_MS, remaining);
    await new Promise((resolve) => setTimeout(resolve, slice));
    remaining -= slice;
  }
  return !isAborted();
}

function resolveBridgeDelayMs(explicitDelayMs) {
  if (Number.isFinite(explicitDelayMs) && explicitDelayMs > 0) return explicitDelayMs;
  const fromEnv = Number(process.env.GP_AGENT_MODEL_BRIDGE_DELAY_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 0;
}

/** 桥实例共享的运行统计与取消状态（closeout P0-5）。 */
function createBridgeLifecycle() {
  const stats = { started: 0, completed: 0, aborted: 0, late_discarded: 0 };
  let aborted = false;
  let lastRequest = null;
  return {
    stats,
    isAborted: () => aborted,
    abort: () => {
      aborted = true;
    },
    noteStarted(frame) {
      stats.started += 1;
      lastRequest = {
        request_id: frame.request_id,
        round: frame.round,
        messages: frame.messages,
        at: new Date().toISOString(),
      };
    },
    noteCompleted() {
      stats.completed += 1;
    },
    noteAborted() {
      stats.aborted += 1;
    },
    noteLateDiscarded() {
      stats.late_discarded += 1;
    },
    getLastRequest: () => lastRequest,
    getStats: () => ({ ...stats }),
  };
}

/**
 * 确定性 ModelGateway 双（默认路径）。
 * 脚本（与 A1 Worker 内置双同构，覆盖开工卡反例「越权调用被 gate 拦截并审计」）：
 *   第 1 轮：合法 emit_candidate 工具调用（锚点 + 首个选中项，来源在送达域内）；
 *   第 2 轮：越权 emit_candidate 工具调用（来源含送达域外的探针 id → Worker gate 必拦）；
 *   第 3 轮起：纯文本 stop。全程零网络、零凭据。
 * delayMs（或 GP_AGENT_MODEL_BRIDGE_DELAY_MS）用于真机 E2E 的取消窗口。
 */
const PROBE_SOURCE_ID = '00000000-0000-4000-8000-000000000000';

function createDeterministicModelBridge({
  contextPackage,
  projection,
  maxRounds = DEFAULT_MAX_ROUNDS,
  maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
  delayMs,
  taskDirective,
} = {}) {
  const seenRequestIds = new Set();
  const lifecycle = createBridgeLifecycle();
  const bridgeDelayMs = resolveBridgeDelayMs(delayMs);
  // 取消记账（P0-5）：abort 若命中在途请求，必须当场记一次 aborted，不等 sleep 醒来。
  // 否则终态快照会呈现「运行已 cancelled、桥却没中断」——既掩盖真实中断，也让反例误判。
  // abortCredited 保证同一轮取消只记一次（sleep 醒来/入口短路都走这个守卫）。
  let abortCredited = false;
  const anchorId = contextPackage && contextPackage.anchor ? contextPackage.anchor.id : null;
  // 4B 编译器把锚点放 selected_items[0]；"首个选中项"必须取第一个非锚点对象，
  // 否则确定性双永远只引用锚点，运行中来源失效类反例无从触发。
  const firstSelectedId =
    contextPackage && Array.isArray(contextPackage.selected_items)
      ? (contextPackage.selected_items.find((it) => it && it.object_id && it.object_id !== anchorId) || {}).object_id || null
      : null;
  // FINAL closeout P0-1（零投影边界）：有投影时，合法候选来源取投影条目前两个
  // （=projectedIds，blocked/容器对象不在内）；判据必须是「是否存在 projection」，
  // 不能看 entries.length——零投影条目（collection 锚点/全部超预算）时必须产出
  // 空来源集（→ 第 1 轮走文本分支，不发起任何工具调用），绝不回退 requested 集。
  // 只有 A1 legacy 形态（完全没有 projection 字段）才退回 anchor+首个非锚点选中项。
  const hasProjection = !!(projection && Array.isArray(projection.entries));
  const projectedEntryIds = hasProjection
    ? projection.entries.map((entry) => entry && entry.object_id).filter((id) => typeof id === 'string')
    : [];
  const legalSourceIds = hasProjection
    ? projectedEntryIds.slice(0, 2)
    : [...new Set([anchorId, firstSelectedId].filter((id) => typeof id === 'string' && id))];

  return {
    mode: 'deterministic_gateway_double',
    async handleRequest(frame) {
      const { round, messages } = validateRequestFrame(frame, {
        maxRounds,
        seenRequestIds,
        maxMessages: DEFAULT_MAX_MESSAGES,
        maxMessageChars: DEFAULT_MAX_MESSAGE_CHARS,
      });
      lifecycle.noteStarted({ request_id: frame.request_id, round, messages });

      if (lifecycle.isAborted()) {
        if (!abortCredited) {
          abortCredited = true;
          lifecycle.noteAborted();
        }
        return { ok: false, error_code: 'ERR_AGENT_RUN_CANCELLED' };
      }
      const completedInTime = await sleepInterruptible(bridgeDelayMs, lifecycle.isAborted);
      if (!completedInTime) {
        if (!abortCredited) {
          abortCredited = true;
          lifecycle.noteAborted();
        }
        return { ok: false, error_code: 'ERR_AGENT_RUN_CANCELLED' };
      }

      let response;
      if (round === 1 && legalSourceIds.length > 0) {
        const sourceIds = [...new Set(legalSourceIds)];
        // 场景工作台 W1：任务指令要求行动草稿时，确定性双按同一契约产出
        // action_step_draft（内容仍只引用送达域内来源；需求文本/能力进入结构化输入）。
        const wantsActionDraft =
          !!taskDirective && taskDirective.expected_output === 'action_step_draft';
        const requestText =
          taskDirective && typeof taskDirective.request_text === 'string'
            ? taskDirective.request_text.trim().slice(0, 300)
            : '';
        const capabilityIds =
          taskDirective && Array.isArray(taskDirective.capability_ids)
            ? taskDirective.capability_ids.filter((id) => typeof id === 'string' && id).slice(0, 10)
            : [];
        const candidateArguments = wantsActionDraft
          ? {
              candidate_type: 'action_step_draft',
              title: requestText ? `行动草稿：${requestText.slice(0, 60)}` : 'Practice planning action step',
              summary:
                `针对需求「${requestText || '(未提供需求文本)'}」的下一步行动建议。` +
                (capabilityIds.length ? `使用已启用能力：${capabilityIds.join(', ')}。` : '') +
                `依据已送达知识：${sourceIds.join(', ')}。请修改并确认后才创建正式行动。`,
              statement_kind: 'suggestion',
              source_object_ids: sourceIds,
            }
          : {
              candidate_type: 'deliberation_note',
              title: 'Deterministic bridge deliberation candidate',
              summary:
                'Produced by the parent-process deterministic ModelGateway double through the A2 duplex bridge. ' +
                `Grounded in the anchor and its first selected item (${sourceIds.join(', ') || 'anchor only'}).`,
              statement_kind: 'inference',
              source_object_ids: sourceIds,
            };
        response = clampOutput(
          {
            ok: true,
            content: [
              {
                type: 'toolCall',
                id: `bridge_${crypto.randomUUID()}`,
                name: 'emit_candidate',
                arguments: candidateArguments,
              },
            ],
            stop_reason: 'toolUse',
          },
          maxOutputChars,
        );
      } else if (round === 2) {
        // 越权探针：来源混入送达域外的 id，Worker 侧 beforeToolCall gate 必须拦截并留审计。
        const sourceIds = [...new Set([...legalSourceIds, PROBE_SOURCE_ID])];
        response = clampOutput(
          {
            ok: true,
            content: [
              {
                type: 'toolCall',
                id: `bridge_${crypto.randomUUID()}`,
                name: 'emit_candidate',
                arguments: {
                  candidate_type: 'deliberation_note',
                  title: 'Overprivileged probe (must be gated)',
                  summary:
                    'Second-round probe mixing an out-of-scope source id; the worker gate must block this call ' +
                    'and leave a permission audit trail (A2 counterexample coverage).',
                  statement_kind: 'inference',
                  source_object_ids: sourceIds,
                },
              },
            ],
            stop_reason: 'toolUse',
          },
          maxOutputChars,
        );
      } else {
        response = clampOutput(
          {
            ok: true,
            content: [{ type: 'text', text: 'Deterministic bridge: deliberation complete for this run.' }],
            stop_reason: 'stop',
          },
          maxOutputChars,
        );
      }
      lifecycle.noteCompleted();
      return response;
    },
    // 取消：先置取消位，再把在途请求记成 aborted（started 多于 completed 即视为在途）。
    abort() {
      lifecycle.abort();
      const stats = lifecycle.getStats();
      if (!abortCredited && stats.started > stats.completed) {
        abortCredited = true;
        lifecycle.noteAborted();
      }
    },
    getStats: lifecycle.getStats,
    getLastRequest: lifecycle.getLastRequest,
  };
}

/**
 * 真实模型桥（可选 smoke 路径）。invokeModel 由 Broker 注入：
 *   invokeModel({ messages, signal }) -> Promise<{ text }>
 * ModelGateway 与 Key/endpoint/代理都在父进程闭包内；桥只收发脱敏文本。
 * P0-5：signal 透传；取消后迟到响应丢弃（late_discarded），不进入 Worker。
 */
function createGatewayModelBridge({
  invokeModel,
  maxRounds = DEFAULT_MAX_ROUNDS,
  maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
  adaptResponse,
} = {}) {
  if (typeof invokeModel !== 'function') {
    throw codeError('ERR_PAYLOAD', 'createGatewayModelBridge requires an invokeModel function');
  }
  const seenRequestIds = new Set();
  const lifecycle = createBridgeLifecycle();
  const inflight = new Map(); // request_id -> { aborted, controller }

  return {
    mode: 'real_provider',
    async handleRequest(frame) {
      const { messages } = validateRequestFrame(frame, {
        maxRounds,
        seenRequestIds,
        maxMessages: DEFAULT_MAX_MESSAGES,
        maxMessageChars: DEFAULT_MAX_MESSAGE_CHARS,
      });
      lifecycle.noteStarted({ request_id: frame.request_id, round: frame.round, messages });

      if (lifecycle.isAborted()) {
        lifecycle.noteAborted();
        return { ok: false, error_code: 'ERR_AGENT_RUN_CANCELLED' };
      }

      const controller = new AbortController();
      const entry = { aborted: false, controller };
      inflight.set(frame.request_id, entry);
      let text;
      try {
        const result = await invokeModel({ messages, signal: controller.signal });
        if (entry.aborted) {
          // 迟到响应：运行已取消，丢弃且绝不回传 Worker。
          lifecycle.noteAborted();
          lifecycle.noteLateDiscarded();
          return { ok: false, error_code: 'ERR_AGENT_RUN_CANCELLED' };
        }
        text = result && typeof result.text === 'string' ? result.text : '';
      } catch (err) {
        if (entry.aborted) {
          lifecycle.noteAborted();
          lifecycle.noteLateDiscarded();
          return { ok: false, error_code: 'ERR_AGENT_RUN_CANCELLED' };
        }
        return { ok: false, error_code: (err && err.code) || 'ERR_AGENT_MODEL_BRIDGE_FAILED' };
      } finally {
        inflight.delete(frame.request_id);
      }

      if (!text) {
        return { ok: false, error_code: 'ERR_AGENT_MODEL_EMPTY_RESPONSE' };
      }
      // 场景工作台 W1：无原生工具调用的模型由适配层把文本中的 JSON 候选解析为
      // emit_candidate 工具调用——模型文本仍是候选内容的唯一来源；解析失败按纯文本收尾。
      const adapted = typeof adaptResponse === 'function' ? adaptResponse({ text, messages }) : null;
      const hasToolCall = Array.isArray(adapted) && adapted.length > 0;
      const content = hasToolCall ? adapted : [{ type: 'text', text }];
      const response = clampOutput(
        { ok: true, content, stop_reason: hasToolCall ? 'toolUse' : 'stop' },
        maxOutputChars,
      );
      lifecycle.noteCompleted();
      return response;
    },
    abort() {
      lifecycle.abort();
      let abortedCount = 0;
      for (const entry of inflight.values()) {
        entry.aborted = true;
        try {
          entry.controller.abort();
        } catch {
          // AbortController.abort() 不会抛；兜底不计。
        }
        abortedCount += 1;
      }
      return abortedCount;
    },
    getStats: lifecycle.getStats,
    getLastRequest: lifecycle.getLastRequest,
  };
}

module.exports = {
  createDeterministicModelBridge,
  createGatewayModelBridge,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_MAX_OUTPUT_CHARS,
  PROBE_SOURCE_ID,
};
