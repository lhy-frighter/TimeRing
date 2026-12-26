'use strict';
/**
 * M5A · FakeAgentHarness —— 端口的确定性测试双（test double）。
 *
 * 用途：在零模型调用、零真实副作用的前提下，验证 AgentGateway 的编排不变量
 * （事件信封、终态语义、候选审查、权限拒绝、取消/停点/检查点恢复）。
 *
 * 设计边界：
 * - 脚本驱动：构造时给一份步骤脚本，runTask 按序产出事件；脚本可运行中替换
 *   （this.script = [...]），用于检查点恢复测试。
 * - 只做结构校验，不做 scope 校验：emitCandidate 只检查信封形状与承诺格式；
 *   候选是否越出上下文包范围（commitment 匹配、source_refs ⊆ anchor∪selected）
 *   是 AgentGateway 的职责——刻意放行"结构合法但越权"的候选供 gateway 拦截测试。
 * - 无定时器、无 I/O：完全确定性，取消是协作式的（在步骤边界生效）。
 */

const { makeHarnessEvent, codeError } = require('./harness-port.cjs');

const STEP_TYPES = ['candidate', 'tool_call', 'permission', 'checkpoint', 'fail'];

class FakeAgentHarness {
  constructor({ script = [], permissionPolicy = 'deny-all', now } = {}) {
    this.script = script;
    this.permissionPolicy = permissionPolicy; // 'deny-all' | 'allow-all' | (need) => boolean
    this._now = typeof now === 'function' ? now : () => new Date();
    this._runs = new Map(); // run_id -> run state
    this._callLog = []; // 端口方法调用审计（测试断言用）
  }

  get capabilities() {
    return Object.freeze({
      task_execution: 'project',
      tool_calls: 'project',
      fs_read: 'unsupported',
      fs_write: 'unsupported',
      network: 'unsupported',
      credentials: 'unsupported',
      stop_after_step: 'native',
      checkpoint_retry: 'native',
      checkpoint_resume: 'native',
      hard_cancel: 'native',
    });
  }

  _run(runId) {
    return this._runs.get(runId);
  }

  _ensureRun(runId, request) {
    let r = this._runs.get(runId);
    if (!r) {
      r = {
        run_id: runId,
        request: request || null,
        purpose: (request && request.purpose) || null,
        seq: 0,
        events: [],
        status: 'running',
        cancelled: false,
        stopAfterStep: false,
        stopRequested: false,
        checkpoints: new Map(), // checkpoint_id -> 下一步脚本下标
        stepsUsed: 0,
        toolCalls: [],
        permissions: [],
        candidates: [],
        errorCode: null,
        errorMessage: null,
        retryCount: 0,
        resumeCount: 0,
        startedAt: this._now().toISOString(),
        finishedAt: null,
      };
      this._runs.set(runId, r);
    }
    return r;
  }

  _nextEvent(run, type, payload) {
    run.seq += 1;
    const ev = makeHarnessEvent(type, run.run_id, run.seq, payload, this._now);
    run.events.push(ev);
    return ev;
  }

  /**
   * 主事件流。request = buildControlledTaskRequest 的产物。
   * 迭代到终态事件（或脚本耗尽 → run_finished）为止。
   */
  async *runTask(request) {
    if (!request || typeof request !== 'object' || typeof request.run_id !== 'string' || !request.run_id) {
      throw codeError('ERR_PAYLOAD', 'FakeAgentHarness.runTask requires request.run_id');
    }
    const run = this._ensureRun(request.run_id, request);
    if (run.status !== 'running') throw codeError('ERR_PAYLOAD', `run ${request.run_id} already terminal (${run.status})`);
    this._callLog.push({ method: 'runTask', run_id: request.run_id, at: this._now().toISOString() });
    yield* this._streamFrom(run, 0);
  }

  /** 从脚本下标 startIndex 继续产出事件（runTask / retry / resume 共用）。 */
  async *_streamFrom(run, startIndex) {
    const emit = (type, payload) => this._nextEvent(run, type, payload);
    yield emit('run_started', { purpose: run.purpose });
    let i = startIndex;
    while (i < this.script.length) {
      if (run.cancelled) {
        run.status = 'cancelled';
        run.finishedAt = this._now().toISOString();
        yield emit('run_cancelled', { at_step: i });
        return;
      }
      const step = this.script[i];
      if (!step || !STEP_TYPES.includes(step.type)) {
        run.status = 'failed';
        run.errorCode = 'ERR_AGENT_BAD_SCRIPT';
        run.errorMessage = `bad fake script step at ${i}`;
        run.finishedAt = this._now().toISOString();
        yield emit('run_failed', { code: run.errorCode, message: run.errorMessage });
        return;
      }
      run.stepsUsed += 1;
      if (step.type === 'candidate') {
        const ev = this.emitCandidate(run.run_id, step.candidate);
        yield ev;
      } else if (step.type === 'tool_call') {
        run.toolCalls.push({ tool: step.tool, args: step.args || {}, at: this._now().toISOString() });
        yield emit('tool_call_started', { tool: step.tool, args_summary: JSON.stringify(step.args || {}) });
        yield emit('tool_call_finished', { tool: step.tool, ok: true, result_summary: String(step.result || 'ok') });
      } else if (step.type === 'permission') {
        const granted = this.requestPermission(run.run_id, step.need);
        yield emit('permission_requested', { need: step.need || {} });
        run.permissions.push({ need: step.need || {}, granted, at: this._now().toISOString() });
        yield emit(granted ? 'permission_granted' : 'permission_denied', { need: step.need || {} });
      } else if (step.type === 'checkpoint') {
        const cpId = `${run.run_id}-cp-${i}`;
        run.checkpoints.set(cpId, i + 1);
        yield emit('checkpoint_saved', { checkpoint_id: cpId, step_index: i + 1 });
      } else if (step.type === 'fail') {
        run.status = 'failed';
        run.errorCode = step.code || 'ERR_AGENT_RUN_FAILED';
        run.errorMessage = step.message || 'fake failure';
        run.finishedAt = this._now().toISOString();
        yield emit('run_failed', { code: run.errorCode, message: run.errorMessage });
        return;
      }
      i += 1;
      // 协作停点：在**当前步完成之后**生效（0016 v2：不承诺立即暂停）。
      if (run.stopAfterStep) {
        run.stopAfterStep = false;
        run.stopRequested = true;
        yield emit('stop_requested', { at_step: i });
        run.status = 'stopped_after_step';
        run.finishedAt = this._now().toISOString();
        yield emit('run_stopped_after_step', { step_index: i });
        return;
      }
    }
    run.status = 'finished';
    run.finishedAt = this._now().toISOString();
    yield emit('run_finished', { steps_used: run.stepsUsed });
  }

  /** 协作式取消：在下一个步骤边界生效；不承诺立即中断当前步骤。 */
  cancel(runId) {
    const run = this._ensureRun(runId);
    this._callLog.push({ method: 'cancel', run_id: runId, at: this._now().toISOString() });
    run.cancelled = true;
    // 消费方放弃事件流后不会再有 run_cancelled 事件可被观察到；
    // 立即落定状态，保证 getExecutionReceipt 能反映已取消。
    if (run.status === 'running') {
      run.status = 'cancelled';
      run.finishedAt = run.finishedAt || this._now().toISOString();
    }
    return { ok: true, run_id: runId };
  }

  /** 请求在下一步之后设协作停点（0016 v2：不承诺立即暂停）。 */
  requestStopAfterStep(runId) {
    const run = this._ensureRun(runId);
    this._callLog.push({ method: 'requestStopAfterStep', run_id: runId, at: this._now().toISOString() });
    run.stopAfterStep = true;
    return { ok: true, run_id: runId };
  }

  /** 失败恢复：从检查点继续（返回新的继续流）。 */
  retryFromCheckpoint(runId, checkpointId) {
    return this._continue(runId, checkpointId, 'retry');
  }

  /** 用户主动续跑：从检查点继续（返回新的继续流）。 */
  resumeFromCheckpoint(runId, checkpointId) {
    return this._continue(runId, checkpointId, 'resume');
  }

  _continue(runId, checkpointId, mode) {
    const run = this._ensureRun(runId);
    this._callLog.push({ method: mode === 'retry' ? 'retryFromCheckpoint' : 'resumeFromCheckpoint', run_id: runId, checkpoint_id: checkpointId, at: this._now().toISOString() });
    const startIndex = run.checkpoints.get(checkpointId);
    if (!Number.isInteger(startIndex)) throw codeError('ERR_PAYLOAD', `unknown checkpoint: ${checkpointId}`);
    if (mode === 'retry') run.retryCount += 1;
    else run.resumeCount += 1;
    run.status = 'running';
    run.finishedAt = null;
    const self = this;
    const stream = (async function* () {
      yield* self._streamFrom(run, startIndex);
    }());
    return stream;
  }

  /** 权限决策：默认 deny-all（fail-closed）。 */
  requestPermission(runId, need) {
    const run = this._ensureRun(runId);
    this._callLog.push({ method: 'requestPermission', run_id: runId, need, at: this._now().toISOString() });
    if (this.permissionPolicy === 'allow-all') return true;
    if (typeof this.permissionPolicy === 'function') return Boolean(this.permissionPolicy(need));
    return false;
  }

  /**
   * 候选产出：只做结构校验（形状/承诺格式），不做范围校验——
   * 越权候选必须能到达 gateway，由 gateway 拦截（职责分离，见文件头）。
   */
  emitCandidate(runId, candidate) {
    const run = this._ensureRun(runId);
    this._callLog.push({ method: 'emitCandidate', run_id: runId, at: this._now().toISOString() });
    const c = candidate || {};
    const problems = [];
    if (typeof c.candidate_type !== 'string' || !c.candidate_type) problems.push('candidate_type required');
    if (typeof c.title !== 'string' || !c.title) problems.push('title required');
    if (typeof c.summary !== 'string' || !c.summary) problems.push('summary required');
    if (!Array.isArray(c.source_refs)) problems.push('source_refs must be an array');
    if (typeof c.selection_commitment !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(c.selection_commitment)) {
      problems.push('selection_commitment must be sha256:<64hex>');
    }
    if (problems.length) throw codeError('ERR_AGENT_CANDIDATE_INVALID', problems.join('; '));
    const ev = this._nextEvent(run, 'candidate_emitted', { candidate: c });
    run.candidates.push(c);
    return ev;
  }

  getStatus(runId) {
    const run = this._run(runId);
    if (!run) throw codeError('ERR_PAYLOAD', `unknown run: ${runId}`);
    return {
      run_id: run.run_id,
      status: run.status,
      steps_used: run.stepsUsed,
      event_count: run.events.length,
      cancelled: run.cancelled,
      stop_requested: run.stopRequested,
    };
  }

  getExecutionReceipt(runId) {
    const run = this._run(runId);
    if (!run) return null;
    return {
      run_id: run.run_id,
      purpose: run.purpose,
      status: run.status,
      started_at: run.startedAt,
      finished_at: run.finishedAt,
      steps_used: run.stepsUsed,
      tool_calls: run.toolCalls.slice(),
      permissions: run.permissions.slice(),
      candidates: run.candidates.slice(),
      checkpoints: Array.from(run.checkpoints.keys()),
      retry_count: run.retryCount,
      resume_count: run.resumeCount,
      error_code: run.errorCode,
      error_message: run.errorMessage,
    };
  }

  /** 测试辅助：完整事件序列。 */
  getEvents(runId) {
    const run = this._run(runId);
    return run ? run.events.slice() : [];
  }
}

module.exports = { FakeAgentHarness, STEP_TYPES };
