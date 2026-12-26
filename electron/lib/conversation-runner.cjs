'use strict';
/**
 * 对话轮次编排器（M3·D1·9A-2b-1.1，主进程内部；不进 renderer 白名单）。
 *
 * 三个"只发生一次"：
 *  1) 用户消息只正式保存一次——StartConversationTurn 原子事务 + 存储幂等；
 *  2) 模型只实际调用一次——activeRuns 按 turn_id+attempt 去重，并发/双击/IPC 重发复用同一 run，
 *     终态 Turn 重放原命令不再触网，"重问"必须显式更大 attempt 或 successor turn；
 *  3) AI 回复只正式提交一次——Complete 原子事务 + expected_from=model_running，
 *     Abort 抢先则 Complete ERR_INVALID_STATE 不写 assistant，终态不可互相覆盖。
 *
 * 其它边界：
 *  - 网络/流式在数据写入队列之外执行（不阻塞行动/草稿/治理等其它写入）；
 *  - 云端发送前必须有有效治理授权（authorizeSend 注入，主进程从治理事件读取；renderer 的布尔不算）；
 *  - 无授权：保留用户消息与 Turn，转 awaiting_consent，不触网，返回 ERR_CONSENT_REQUIRED；
 *  - token 只作只读投影，回推该 run 的全部订阅窗口（每事件带 turn_id）。
 */
const GW = require('./model-gateway.cjs');

/** 9B-2a 情境选择策略版本（current ≠ 本次给 AI 用；只有显式 selected 的情境才进入模型上下文） */
const CONTEXT_POLICY_VERSION = 'gp-context-v1';

function createConversationRunner(deps) {
  const {
    commitBuilder, // (commandName,builder,existingArgs[],input,idemKey)
    loadObject,
    listTurns,
    findTurnByBusinessId, // (turn_id, attempt?) => persisted turn | null
    authorizeSend, // async ({provider,endpoint,isLocal,thread_id,authRef}) => {ok,consent_ref?} | {ok:false,code}
    resolveModelConfig, // async (selection,authRef) => {cfg}
    emitProjection,
    fetchImpl,
    bundle: B,
  } = deps;

  // turn_id+attempt -> { attempt, controller, scopes:Set, started_at, promise }
  const activeRuns = new Map();
  const runKey = (turnId, attempt) => turnId + '#a' + attempt;

  /** 启动恢复：model_running → interrupted（不自动重调模型，避免重复费用/不同答案） */
  async function recoverInterruptedTurns() {
    const recovered = [];
    for (const turn of listTurns()) {
      if (turn.turn_status === 'model_running') {
        await commitBuilder('InterruptConversationTurn', B.buildSettleTurn, [turn], { outcome: 'interrupted', expected_from: 'model_running' }, 'recover:' + turn.id).catch(() => null);
        recovered.push(turn.id);
      }
    }
    return recovered;
  }

  function emitAll(key, evt) {
    const run = activeRuns.get(key);
    if (run) for (const scope of run.scopes) emitProjection(scope, evt);
    else deps.emitProjection?.(null, evt);
  }

  /**
   * 9B-2a：把"本次明确选择的情境"解析为可进入模型的片段。
   * current 不等于允许使用——只认 context_selection.selected 列出的 ID，逐条主进程校验：
   * 存在 / 未归档 / 未过期 / scope 与本线程兼容（global_workspace 或 conversation_thread:<本线程>）。
   * A 线程的情境不能被 B 线程选择；不自动读取"所有当前情境"。
   */
  function resolveSelectedContexts(thread, selection) {
    if (!selection || selection.mode !== 'selected' || !Array.isArray(selection.context_input_ids) || !selection.context_input_ids.length) {
      return { ids: [], situation: null, contexts: [], sensitive: false };
    }
    const ids = [];
    const parts = [];
    const contexts = [];
    const allowedThreadScope = 'conversation_thread:' + thread.id;
    for (const cid of selection.context_input_ids) {
      const c = loadObject(String(cid));
      if (!c || c.type !== 'context_input') throw new GW.GatewayError('ERR_CONTEXT_INVALID', '情境不存在或不是情境对象');
      if (c.status === 'archived' || c.status === 'superseded') throw new GW.GatewayError('ERR_CONTEXT_INVALID', '情境已归档/被取代，不能使用');
      if (c.scope_ref !== 'global_workspace' && c.scope_ref !== allowedThreadScope) {
        throw new GW.GatewayError('ERR_CONTEXT_SCOPE', '该情境不属于当前对话范围');
      }
      if (c.expires_at && Date.parse(c.expires_at) <= Date.now()) {
        throw new GW.GatewayError('ERR_CONTEXT_EXPIRED', '情境可能已过期');
      }
      ids.push(c.id);
      contexts.push(c);
      parts.push(String(c.content));
    }
    const sensitive = contexts.some((c) => c.effective_sensitivity === 'sensitive' || c.effective_sensitivity === 'restricted');
    return { ids, situation: parts.join('\n'), contexts, sensitive };
  }

  async function executeRun(arg, key, attempt) {
    const { scope, selection, authRef, input, idemKey, signal } = arg;
    // ① 原子开轮（在数据队列内，尽快释放）
    const existingThread = input.thread_id ? loadObject(input.thread_id) : null;
    const started = await commitBuilder(
      'StartConversationTurn', B.buildStartConversationTurn, [existingThread],
      { ...input, attempt }, idemKey + ':start',
    );
    const objs = started.objects || [];
    const thread = objs.find((o) => o.type === 'conversation_thread');
    const userMsg = objs.find((o) => o.type === 'message' && o.role === 'user');
    let turn = objs.find((o) => o.type === 'conversation_turn');
    emitAll(key, { kind: 'turn_started', turn_id: input.turn_id, attempt, thread_id: thread.id, user_message_id: userMsg.id });

    // ② running（锁定前置态：首试 user_committed；授权后续试 awaiting_consent/interrupted 也允许）
    const before = turn.turn_status;
    const running = await commitBuilder('MarkTurnRunning', B.buildMarkTurnRunning, [turn], { expected_from: before }, idemKey + ':run');
    turn = running.objects[0];

    // ③ 从权威数据组装上下文（仅本线程 + 固定系统提示 + 用户本次明确选择的情境）
    const msgIds = thread.message_ids || [];
    const loadedMsgs = msgIds.map((id) => loadObject(id)).filter(Boolean);
    let selectedContexts;
    try {
      selectedContexts = resolveSelectedContexts(thread, input.context_selection);
    } catch (cerr) {
      // 情境选择不合法：Turn 收口 failed，不触网、不伪造回复
      const cur0 = loadObject(turn.id);
      await commitBuilder('FailContextTurn', B.buildSettleTurn, [cur0],
        { outcome: 'failed', error_code: String(cerr.code || 'ERR_CONTEXT_INVALID').slice(0, 120), expected_from: 'model_running' },
        idemKey + ':ctxfail').catch(() => null);
      emitAll(key, { kind: 'turn_failed', turn_id: input.turn_id, attempt, thread_id: thread.id, error_code: cerr.code || 'ERR_CONTEXT_INVALID' });
      return { ok: false, code: cerr.code || 'ERR_CONTEXT_INVALID', turn_id: input.turn_id, thread_id: thread.id, user_message_id: userMsg.id };
    }
    const { messages, usedIds, promptPolicyVersion } = GW.buildProviderMessages(
      loadedMsgs, null, { includeIds: msgIds, modeIntent: input.entry_mode, situation: selectedContexts.situation },
    );
    const { cfg } = await resolveModelConfig(selection, authRef);

    // ④ 云端治理授权门（本地模型走不同级别，但仍由主进程产出 context 回执）
    const consent = await authorizeSend({
      provider: cfg.provider, endpoint: cfg.endpoint, isLocal: !!cfg.local, thread_id: thread.id, authRef,
      contextSensitive: selectedContexts.sensitive,
    });
    if (!cfg.local && !(consent && consent.ok)) {
      const cur = loadObject(turn.id);
      await commitBuilder('AwaitConsentTurn', B.buildSettleTurn, [cur],
        { outcome: 'awaiting_consent', error_code: 'ERR_CONSENT_REQUIRED', expected_from: 'model_running' },
        idemKey + ':consent').catch(() => null);
      emitAll(key, { kind: 'turn_failed', turn_id: input.turn_id, attempt, thread_id: thread.id, error_code: 'ERR_CONSENT_REQUIRED', awaiting_consent: true });
      return { ok: false, code: 'ERR_CONSENT_REQUIRED', awaiting_consent: true, turn_id: input.turn_id, thread_id: thread.id, user_message_id: userMsg.id };
    }

    // ⑤ 网络在数据队列之外（await 期间不持写锁）
    try {
      const { text, requestId } = await GW.runStream(cfg, messages, {
        signal,
        fetchImpl,
        requestId: input.turn_id,
        onToken: (delta) => emitAll(key, { kind: 'token_delta', turn_id: input.turn_id, attempt, thread_id: thread.id, delta }),
      });
      if (!text || !text.trim()) throw new GW.GatewayError('ERR_EMPTY_RESPONSE', '空回复');
      // ⑥ 原子完成（expected_from=model_running；Abort 抢先会抛 ERR_INVALID_STATE，不写 assistant）
      const done = await commitBuilder(
        'CompleteConversationTurn', B.buildCompleteConversationTurn,
        [loadObject(thread.id), loadObject(turn.id)],
        {
          turn_id: input.turn_id,
          content: text,
          request_id: requestId,
          provider: cfg.provider,
          model: cfg.model,
          endpoint_ref: cfg.local ? null : cfg.endpoint,
          prompt_policy_version: promptPolicyVersion,
          used_message_ids: usedIds,
          used_context_input_ids: selectedContexts.ids,
          context_policy_version: selectedContexts.ids.length ? CONTEXT_POLICY_VERSION : null,
          consent_ref: consent?.consent_ref ?? null,
        },
        idemKey + ':complete',
      );
      const aiMsg = (done.objects || []).find((o) => o.type === 'message' && o.role === 'assistant');
      emitAll(key, { kind: 'turn_committed', turn_id: input.turn_id, attempt, thread_id: thread.id, message_id: aiMsg?.id ?? null });
      return { ok: true, thread_id: thread.id, turn_id: input.turn_id, attempt, assistant_message_id: aiMsg?.id ?? null, used_message_ids: usedIds };
    } catch (err) {
      const aborted = Boolean(signal?.aborted) || err?.code === 'ERR_ABORTED';
      const outcome = aborted ? 'aborted' : 'failed';
      const cur = loadObject(turn.id);
      // 终态竞争：若已被 Abort/Complete 收口（非 model_running），不再覆盖
      if (cur && cur.turn_status !== 'model_running' && cur.turn_status !== 'awaiting_consent') {
        return { ok: cur.turn_status === 'completed', settled: cur.turn_status, turn_id: input.turn_id, thread_id: thread.id, no_overwrite: true };
      }
      await commitBuilder(
        aborted ? 'AbortConversationTurn' : 'FailConversationTurn', B.buildSettleTurn, [cur],
        { outcome, error_code: aborted ? null : String(err?.code || 'model-error').slice(0, 120), expected_from: 'model_running' },
        idemKey + ':' + outcome,
      ).catch(() => null);
      emitAll(key, {
        kind: aborted ? 'turn_stopped' : 'turn_failed',
        turn_id: input.turn_id, attempt, thread_id: thread.id,
        error_code: aborted ? null : String(err?.code || 'model-error'),
      });
      return { ok: false, aborted, turn_id: input.turn_id, attempt, thread_id: thread.id, user_message_id: userMsg.id, code: err?.code || 'ERR_MODEL' };
    } finally {
      activeRuns.delete(key);
    }
  }

  /**
   * 运行一轮（对外唯一入口）。同 turn_id+attempt 的并发第二次调用只加入订阅、复用同一 run；
   * 终态 Turn 重放不触网；重问需显式更大 attempt。
   */
  async function runTurn(arg) {
    const attempt = Number.isInteger(arg.input?.attempt) ? arg.input.attempt : 1;
    const key = runKey(arg.input.turn_id, attempt);
    const existing = activeRuns.get(key);
    if (existing) {
      existing.scopes.add(arg.scope);
      return existing.promise; // 模型只调用一次：复用在途 run
    }
    // 持久 Turn 状态共同约束
    const persisted = findTurnByBusinessId ? findTurnByBusinessId(arg.input.turn_id, attempt) : null;
    if (persisted) {
      if (persisted.turn_status === 'completed') {
        return { ok: true, replay: true, settled: 'completed', turn_id: arg.input.turn_id, thread_id: persisted.thread_id, assistant_message_id: persisted.assistant_message_id };
      }
      if (persisted.turn_status === 'failed' || persisted.turn_status === 'aborted') {
        return { ok: false, replay: true, settled: persisted.turn_status, code: 'ERR_TURN_TERMINAL', turn_id: arg.input.turn_id, hint: '重问请用更大 attempt 或开 successor turn' };
      }
    }
    const controller = new AbortController();
    const record = { attempt, controller, scopes: new Set([arg.scope]), started_at: Date.now(), promise: null };
    const promise = executeRun({ ...arg, signal: controller.signal }, key, attempt);
    record.promise = promise;
    activeRuns.set(key, record);
    return promise;
  }

  /** 用户主动中止；已完成则返回 already，不覆盖终态 */
  function abort(turnId, attempt = 1) {
    const run = activeRuns.get(runKey(turnId, attempt));
    if (!run) {
      const t = findTurnByBusinessId ? findTurnByBusinessId(turnId, attempt) : null;
      return { ok: true, aborted: null, already: t?.turn_status ?? null };
    }
    run.controller.abort();
    return { ok: true, aborting: turnId };
  }

  return { runTurn, abort, recoverInterruptedTurns, _activeRuns: activeRuns };
}

module.exports = { createConversationRunner };
