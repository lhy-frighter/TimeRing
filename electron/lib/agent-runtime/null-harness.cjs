'use strict';
/**
 * M5A · NullAgentHarness —— 端口的 fail-closed 空实现。
 *
 * 用途：
 * - 作为默认装配：没有显式配置可用引擎时，任何 Agent 会话请求都必须立刻、
 *   响亮地失败（ERR_AGENT_CAPABILITY_UNSUPPORTED），绝不静默降级成"什么都不做"。
 * - 作为端口契约的参照实现：方法集与 0015/0016 v2 完全一致。
 *
 * 边界：不产生任何事件流、不接触模型/文件/网络/凭据、不注册任何工具。
 */

const { codeError, assertCapabilityManifest } = require('./harness-port.cjs');

const UNSUPPORTED = 'ERR_AGENT_CAPABILITY_UNSUPPORTED';

class NullAgentHarness {
  constructor() {
    /** 能力清单：全部不可靠实现（0015 分级口径）。 */
    this.capabilities = Object.freeze({
      task_execution: 'unsupported',
      tool_calls: 'unsupported',
      fs_read: 'unsupported',
      fs_write: 'unsupported',
      network: 'unsupported',
      credentials: 'unsupported',
      stop_after_step: 'unsupported',
      checkpoint_retry: 'unsupported',
      checkpoint_resume: 'unsupported',
      hard_cancel: 'unsupported',
    });
    const checked = assertCapabilityManifest(this.capabilities);
    if (!checked.ok) throw codeError('ERR_PAYLOAD', checked.problems.join('; '));
  }

  /** 不产生任何运行：迭代即抛错（fail-closed）。 */
  async *runTask(_request) {
    throw codeError(UNSUPPORTED, 'NullAgentHarness cannot execute tasks');
    // eslint-disable-next-line no-unreachable
    yield;
  }

  cancel(_runId) {
    throw codeError(UNSUPPORTED, 'NullAgentHarness cannot cancel');
  }

  requestStopAfterStep(_runId) {
    throw codeError(UNSUPPORTED, 'NullAgentHarness cannot stop after step');
  }

  retryFromCheckpoint(_runId, _checkpointId) {
    throw codeError(UNSUPPORTED, 'NullAgentHarness cannot retry from checkpoint');
  }

  resumeFromCheckpoint(_runId, _checkpointId) {
    throw codeError(UNSUPPORTED, 'NullAgentHarness cannot resume from checkpoint');
  }

  /** 权限请求：默认拒绝（fail-closed），且本身不可用。 */
  requestPermission(_runId, _need) {
    throw codeError(UNSUPPORTED, 'NullAgentHarness cannot grant permissions');
  }

  emitCandidate(_runId, _candidate) {
    throw codeError(UNSUPPORTED, 'NullAgentHarness cannot emit candidates');
  }

  getStatus(_runId) {
    throw codeError(UNSUPPORTED, 'NullAgentHarness has no run status');
  }

  getExecutionReceipt(_runId) {
    throw codeError(UNSUPPORTED, 'NullAgentHarness has no execution receipt');
  }
}

module.exports = { NullAgentHarness, UNSUPPORTED };
