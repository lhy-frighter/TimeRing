'use strict';

/**
 * P2-2 三次收口（第 1 项）：场景运行的**归属台账**与**归属判定**。
 *
 * 为什么单独成模块：
 * 1. 台账有上限（不能无限增长），但「淘汰」与「运行记录还能不能读到」是两件事。
 *    第三次复验的边界反例：第 501 条进入时最旧的归属被淘汰，而 Broker 仍保留
 *    旧运行记录——此时同窗口另一个实例又能读到它的终态。归属判定因此必须能
 *    从**多个权威来源**取证，且优先取寿命与运行记录一致的那一份（Broker 记录）。
 * 2. 判定逻辑集中在一处，读取（AgentRunStatus）与取消（AgentRunCancel）共用，
 *    避免两条路径各自写一遍 `claimedInstanceId &&` 这种带短路漏洞的判据。
 *
 * 本模块纯内存、零 IO、无副作用（除自身台账增删）。
 */

const DEFAULT_MAX_BINDINGS = 500;

/**
 * 归属台账：run_id → { run_id, window_id, instance_id, summary_id, terminal }。
 * 插入顺序即 Map 迭代顺序，用于 FIFO 淘汰；**只淘汰已终态**的条目，
 * 未结算的运行永远不会被淘汰（它的归属必须一直在）。
 */
function createSceneRunBindings({ max = DEFAULT_MAX_BINDINGS } = {}) {
  const limit = Number.isInteger(max) && max > 0 ? max : DEFAULT_MAX_BINDINGS;
  const entries = new Map();

  function bind({ runId, windowId, instanceId, summaryId }) {
    if (!runId || !instanceId || !summaryId) return null;
    const binding = {
      run_id: String(runId),
      window_id: Number(windowId),
      instance_id: String(instanceId),
      summary_id: String(summaryId),
      terminal: false,
    };
    entries.set(binding.run_id, binding);
    if (entries.size > limit) {
      for (const [key, value] of entries) {
        if (entries.size <= limit) break;
        if (value && value.terminal) entries.delete(key);
      }
    }
    return binding;
  }

  function get(runId) {
    if (!runId) return null;
    return entries.get(String(runId)) || null;
  }

  /** 结算后不释放归属：终态运行仍要能被自己的实例读到、被别人读到时被拒。 */
  function markTerminal(runId) {
    if (!runId) return;
    const binding = entries.get(String(runId));
    if (binding) binding.terminal = true;
  }

  function release(runId) {
    if (runId) entries.delete(String(runId));
  }

  function size() {
    return entries.size;
  }

  return { bind, get, markTerminal, release, size, max: limit };
}

/**
 * 归属判定：读取状态与取消都必须过这里。
 *
 * 取证顺序（先到先得，两者都存在时必须一致，不一致按拒绝处理）：
 * 1. `brokerOwnership`——Broker 运行记录里的归属，**寿命与运行记录相同**；
 * 2. `ledgerBinding`——主进程台账，有上限、会淘汰，但覆盖结算前后。
 *
 * 返回：
 * - `{ ok: true, sceneOwned: false }`：该运行不属于任何场景实例（普通思辨 / W4 工作台），
 *   保持原合同语义，调用方按既有窗口规则继续；
 * - `{ ok: true, sceneOwned: true, instance_id }`：归属已证实且与声明一致；
 * - `{ ok: false, code, message }`：归属不可证实或与声明不符，调用方必须拒绝。
 */
function resolveSceneRunOwnership({
  ledgerBinding = null,
  brokerOwnership = null,
  windowId,
  claimedInstanceId = '',
  action = 'read',
} = {}) {
  const ledgerInstance = ledgerBinding ? String(ledgerBinding.instance_id || '') : '';
  const brokerInstance = brokerOwnership ? String(brokerOwnership.instance_id || '') : '';
  const authoritative = brokerInstance || ledgerInstance;
  if (!authoritative) return { ok: true, sceneOwned: false };

  const verb = action === 'cancel' ? '终止' : '读取状态';
  const mismatch = () => ({
    ok: false,
    code: 'ERR_SCENE_RUN_MISMATCH',
    message: `该运行属于另一个场景实例（运行归属不符或未声明归属），拒绝${verb}`,
  });

  // 两个来源都在却指向不同实例：说明台账与运行记录不一致，任何一方都不能单独采信。
  if (ledgerInstance && brokerInstance && ledgerInstance !== brokerInstance) return mismatch();

  const claimed = typeof claimedInstanceId === 'string' ? claimedInstanceId.trim() : '';
  if (!claimed) return mismatch();
  if (claimed !== authoritative) return mismatch();

  // 窗口仍须一致：台账有就按台账（它记录的是启动时的窗口），否则按运行记录。
  const expectedWindow = ledgerBinding && typeof ledgerBinding.window_id === 'number'
    ? ledgerBinding.window_id
    : (brokerOwnership && typeof brokerOwnership.window_id === 'number' ? brokerOwnership.window_id : null);
  if (expectedWindow !== null && Number(windowId) !== expectedWindow) return mismatch();

  return { ok: true, sceneOwned: true, instance_id: authoritative };
}

module.exports = {
  DEFAULT_MAX_BINDINGS,
  createSceneRunBindings,
  resolveSceneRunOwnership,
};
