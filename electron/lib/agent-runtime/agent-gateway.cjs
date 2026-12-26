'use strict';
/**
 * M5A · AgentGateway —— Agent 执行编排的最小骨架（本片：零 Pi 依赖、零模型调用、零 IPC 暴露）。
 *
 * 职责（docs/M5-AGENT-RUNTIME-HANDOFF.md）：
 * - 唯一入口 startSession({purpose, contextPackage})：输入必须是主进程
 *   GetKnowledgeContextPackagePreview 产出的 ContextPackagePreview，
 *   并用注入的 kernel ContextPackagePreviewSchema 重新核验（单一权威，不信 renderer）。
 *   Schema 由调用方注入（contextPackageSchema / contextPackagePurposes）：
 *   主进程侧从 kernel vendor bundle 取，renderer 侧从 @growth-partner/kernel 取；
 *   缺注入即拒绝创建 gateway（fail-closed，本文件不内置第二份 schema）。
 * - 构造 fail-closed 的 ControlledTaskRequest（默认：无工具、无文件、无网络、无凭据）。
 * - 消费 AgentHarnessPort 事件流，维护会话审计与执行回执：
 *   · 事件信封必须 seq 严格递增、类型合法、终态之后不得再有事件；
 *   · 工具白名单为空时，任何 tool_call_started = 硬失败并立即取消（ERR_AGENT_TOOL_NOT_ALLOWED）；
 *   · 候选必须 commitment 匹配且 source_refs ⊆ anchor∪selected，否则进 rejected_candidates（不致命）；
 *   · 步数达到上限后再收到步进事件 = ERR_AGENT_STEP_LIMIT（事件不被采纳）；
 *   · 到期（expires_at 到点）= expired：协作取消，不伪装暂停；
 *   · 引擎流异常 = failed 回执（错误码透传，如 NullAgentHarness 的 ERR_AGENT_CAPABILITY_UNSUPPORTED）。
 *
 * 三网关分离：本文件不 require ModelGateway/ToolGateway；真实模型调用留待 Pi/自研循环片。
 * 本模块不 require 任何 Node 内建模块（crypto 等），主进程与渲染端（M4E 原型）可共用。
 */

const {
  assertAgentHarness,
  buildControlledTaskRequest,
  HARNESS_EVENT_TYPES,
  TERMINAL_EVENT_TYPES,
  STEPPED_EVENT_TYPES,
  codeError,
} = require('./harness-port.cjs');

/** 浏览器/Node 通用 id 生成（不依赖 Node crypto 模块；回退仅服务 M4E Fake 场景） */
function defaultRunId() {
  const g = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
  if (g && typeof g.randomUUID === 'function') return `ar-${g.randomUUID()}`;
  return `ar-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

const TERMINAL_STATUS = Object.freeze({
  run_finished: 'finished',
  run_cancelled: 'cancelled',
  run_stopped_after_step: 'stopped_after_step',
  run_failed: 'failed',
  run_expired: 'expired',
});

function createAgentGateway({ harness, now, timeoutMs = 120000, maxSteps = 24, newId, contextPackageSchema, contextPackagePurposes } = {}) {
  if (!contextPackageSchema || typeof contextPackageSchema.safeParse !== 'function' || !Array.isArray(contextPackagePurposes) || contextPackagePurposes.length === 0) {
    throw codeError('ERR_PAYLOAD', 'createAgentGateway requires injected contextPackageSchema + contextPackagePurposes (single authority: kernel context-package-compiler)');
  }
  const check = assertAgentHarness(harness);
  if (!check.ok) {
    throw codeError('ERR_PAYLOAD', `harness does not implement AgentHarnessPort; missing: ${check.missing.join(', ')}`);
  }
  const nowMs = typeof now === 'function'
    ? () => { const v = now(); return v instanceof Date ? v.getTime() : Number(v); }
    : () => Date.now();
  const nowIso = typeof now === 'function'
    ? () => { const v = now(); return v instanceof Date ? v.toISOString() : new Date(Number(v)).toISOString(); }
    : () => new Date().toISOString();
  const genId = typeof newId === 'function' ? newId : defaultRunId;
  const defaultTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 120000;
  const defaultMaxSteps = Number.isInteger(maxSteps) && maxSteps > 0 ? maxSteps : 24;

  /**
   * 候选越权审查：commitment 必须与上下文包一致，source_refs 必须落在
   * anchor ∪ selected_items 内。返回拒绝原因码，null = 通过。
   */
  function validateCandidateAgainstPackage(candidate, pkg, allowedIds) {
    if (!candidate || typeof candidate !== 'object') return 'candidate_missing';
    if (candidate.selection_commitment !== pkg.selection_commitment) return 'commitment_mismatch';
    const refs = Array.isArray(candidate.source_refs) ? candidate.source_refs : [];
    for (const ref of refs) {
      if (!ref || typeof ref.object_id !== 'string' || !allowedIds.has(ref.object_id)) {
        return 'source_ref_out_of_scope';
      }
    }
    return null;
  }

  function startSession({ purpose, contextPackage, timeoutMs: timeoutOverride, maxSteps: stepsOverride } = {}) {
    if (!contextPackagePurposes.includes(purpose)) {
      throw codeError('ERR_PAYLOAD', `purpose must be one of ${contextPackagePurposes.join('|')}`);
    }
    const parsed = contextPackageSchema.safeParse(contextPackage);
    if (!parsed.success) {
      const issue = parsed.error && parsed.error.issues && parsed.error.issues[0];
      const where = issue ? `${issue.path.join('.')}: ${issue.message}` : 'schema validation failed';
      throw codeError('ERR_PAYLOAD', `context package rejected by kernel schema (${where})`);
    }
    const pkg = parsed.data;
    const runId = genId();
    const request = buildControlledTaskRequest({
      runId,
      purpose,
      contextPackage: pkg,
      now: nowMs, // 数值毫秒：expires_at 与可控时钟同源，保证到期判定确定
      timeoutMs: timeoutOverride === undefined ? defaultTimeoutMs : timeoutOverride,
      maxSteps: stepsOverride === undefined ? defaultMaxSteps : stepsOverride,
    });
    const allowedIds = new Set([pkg.anchor.id]);
    for (const item of pkg.selected_items) allowedIds.add(item.object_id);

    const session = {
      run_id: runId,
      request,
      package: pkg,
      status: 'running',
      terminalEvent: null,
      events: [],
      candidates: [],
      rejectedCandidates: [],
      toolCalls: [],
      permissions: [],
      checkpoints: [],
      continuations: [],
      stepsUsed: 0,
      lastSeq: 0,
      errorCode: null,
      errorMessage: null,
      startedAt: nowIso(),
      finishedAt: null,
      cancelRequested: false,
    };

    function receipt() {
      return {
        run_id: session.run_id,
        purpose: session.request.purpose,
        status: session.status,
        anchor: session.package.anchor,
        generation: session.package.generation,
        selection_commitment: session.package.selection_commitment,
        started_at: session.startedAt,
        finished_at: session.finishedAt,
        steps_used: session.stepsUsed,
        max_steps: session.request.max_steps,
        event_count: session.events.length,
        tool_calls: session.toolCalls.slice(),
        permissions: session.permissions.slice(),
        candidates: session.candidates.slice(),
        rejected_candidates: session.rejectedCandidates.slice(),
        checkpoints: session.checkpoints.slice(),
        continuations: session.continuations.slice(),
        error_code: session.errorCode,
        error_message: session.errorMessage,
        cancel_requested: session.cancelRequested,
        harness_capabilities: harness.capabilities || null,
      };
    }

    function failSession(code, message) {
      if (session.terminalEvent) return; // 已有终态：审计保持不变
      session.status = 'failed';
      session.errorCode = code;
      session.errorMessage = message;
      session.finishedAt = nowIso();
    }

    function cancelThroughHarness() {
      session.cancelRequested = true;
      try {
        harness.cancel(session.run_id);
      } catch (_e) {
        // 引擎不支持 cancel：gateway 已停止消费其事件流，足够 fail-closed
      }
    }

    async function consume(stream) {
      try {
        for await (const ev of stream) {
          if (!ev || typeof ev !== 'object' || !HARNESS_EVENT_TYPES.includes(ev.type)) {
            failSession('ERR_AGENT_EVENT_INVALID', 'harness produced an unknown event envelope');
            cancelThroughHarness();
            break;
          }
          if (session.terminalEvent) {
            // 终态之后不得再有事件：引擎契约违约（failSession 不覆盖已有终态，这里直接改判 failed）
            session.status = 'failed';
            session.errorCode = 'ERR_AGENT_EVENT_AFTER_TERMINAL';
            session.errorMessage = `event after terminal: ${ev.type}`;
            session.finishedAt = nowIso();
            cancelThroughHarness();
            break;
          }
          if (!Number.isInteger(ev.seq) || ev.seq <= session.lastSeq) {
            failSession('ERR_AGENT_EVENT_STREAM', 'harness event seq must strictly increase');
            cancelThroughHarness();
            break;
          }
          session.lastSeq = ev.seq;

          // 步数上限：在采纳步进事件之前拦截（该事件不进入审计、不计数）
          const isStepping = STEPPED_EVENT_TYPES.includes(ev.type);
          if (isStepping && session.stepsUsed >= session.request.max_steps) {
            failSession('ERR_AGENT_STEP_LIMIT', `step limit ${session.request.max_steps} reached`);
            cancelThroughHarness();
            break;
          }

          // 到期检查：在采纳非 terminal 事件之前拦截（到点后产出不被采纳、不进审计；
          // run_started 豁免，保证 timeout=0 时仍留下启动痕迹且行为确定）。
          if (!TERMINAL_EVENT_TYPES.includes(ev.type) && ev.type !== 'run_started' && nowMs() >= session.request.expires_at) {
            session.status = 'expired';
            session.errorCode = 'ERR_AGENT_EXPIRED';
            session.errorMessage = 'controlled task expired';
            session.finishedAt = nowIso();
            cancelThroughHarness();
            break;
          }

          session.events.push(ev);

          if (ev.type === 'tool_call_started') {
            if (session.request.tool_allowlist.length === 0) {
              failSession('ERR_AGENT_TOOL_NOT_ALLOWED', 'no tools are allowlisted for this session');
              cancelThroughHarness();
              break;
            }
            session.toolCalls.push({ tool: ev.payload && ev.payload.tool, at: ev.at });
          } else if (ev.type === 'candidate_emitted') {
            const candidate = ev.payload && ev.payload.candidate;
            const reason = validateCandidateAgainstPackage(candidate, session.package, allowedIds);
            if (reason) {
              session.rejectedCandidates.push({ candidate, reason, at: ev.at });
            } else {
              session.candidates.push({
                candidate_type: candidate.candidate_type,
                title: candidate.title,
                summary: candidate.summary,
                source_refs: candidate.source_refs.slice(),
                context_package_ref: {
                  version: session.package.version,
                  selection_commitment: session.package.selection_commitment,
                  generation: session.package.generation,
                  anchor_id: session.package.anchor.id,
                },
                received_at: ev.at,
              });
            }
          } else if (ev.type === 'permission_requested' || ev.type === 'permission_granted' || ev.type === 'permission_denied') {
            session.permissions.push({ type: ev.type, need: ev.payload && ev.payload.need, at: ev.at });
          } else if (ev.type === 'checkpoint_saved') {
            session.checkpoints.push({ checkpoint_id: ev.payload && ev.payload.checkpoint_id, step_index: ev.payload && ev.payload.step_index, at: ev.at });
          } else if (TERMINAL_EVENT_TYPES.includes(ev.type)) {
            session.terminalEvent = ev;
            session.status = TERMINAL_STATUS[ev.type];
            session.finishedAt = ev.at;
            if (ev.type === 'run_failed') {
              session.errorCode = (ev.payload && ev.payload.code) || 'ERR_AGENT_RUN_FAILED';
              session.errorMessage = (ev.payload && ev.payload.message) || 'run failed';
            }
            // 不 break：继续消费，若终态后仍有事件将由上方终态检查改判 failed
            continue;
          }

          if (isStepping) session.stepsUsed += 1;
        }

        // 流自然结束但无终态事件 → 引擎契约违约
        if (!session.terminalEvent && session.status === 'running') {
          failSession('ERR_AGENT_STREAM_ENDED_EARLY', 'harness stream ended without a terminal event');
        }
      } catch (e) {
        if (!session.terminalEvent && session.status === 'running') {
          session.status = 'failed';
          session.errorCode = (e && e.code) || 'ERR_AGENT_RUN_FAILED';
          session.errorMessage = (e && e.message) || String(e);
          session.finishedAt = nowIso();
          cancelThroughHarness();
        }
      }
      return receipt();
    }

    session.promise = consume(harness.runTask(request));

    return {
      run_id: runId,
      request,
      /** 当前消费相位的回执 Promise（retry/resume 后自动指向续跑相位）。 */
      get promise() {
        return session.promise;
      },
      cancel() {
        return cancelThroughHarness();
      },
      requestStopAfterStep() {
        return harness.requestStopAfterStep(runId);
      },
      retryFromCheckpoint(checkpointId) {
        session.continuations.push({ mode: 'retry', checkpoint_id: checkpointId, at: nowIso() });
        session.terminalEvent = null;
        session.status = 'running';
        session.finishedAt = null;
        const stream = harness.retryFromCheckpoint(runId, checkpointId);
        session.promise = consume(stream);
        return session.promise;
      },
      resumeFromCheckpoint(checkpointId) {
        session.continuations.push({ mode: 'resume', checkpoint_id: checkpointId, at: nowIso() });
        session.terminalEvent = null;
        session.status = 'running';
        session.finishedAt = null;
        const stream = harness.resumeFromCheckpoint(runId, checkpointId);
        session.promise = consume(stream);
        return session.promise;
      },
      getStatus() {
        return {
          run_id: session.run_id,
          status: session.status,
          steps_used: session.stepsUsed,
          event_count: session.events.length,
          candidates: session.candidates.length,
          rejected_candidates: session.rejectedCandidates.length,
          error_code: session.errorCode,
        };
      },
      getReceipt: receipt,
    };
  }

  return { startSession };
}

module.exports = { createAgentGateway, TERMINAL_STATUS };
