'use strict';

/**
 * M6A A2：Trusted AgentRun Broker 运行时装配（主进程单例）。
 * 与 scene-runtime.cjs 同一模式：惰性创建、进程内唯一、退出时统一收敛。
 * renderer 永远不接触本模块；IPC 层只转交「选择意图」与受信 webContentsId。
 *
 * P1-1 受信 session：主进程为每个 webContents 建立稳定 session ID（不信任
 * renderer 自报），start/status/cancel/closeWindow 全部使用同一受信会话绑定。
 */

const crypto = require('crypto');
const { createAgentRunBroker } = require('./agent-run-broker.cjs');

let singleton = null;
/** webContentsId -> 稳定 session UUID（主进程权威，renderer 不可自报） */
const sessionsByWindow = new Map();

function getAgentRunBroker(getDataStorage, options = {}) {
  if (!singleton) {
    // 场景工作台 W1：额外 options（capabilityManifests/createModelBridge 等）只在
    // 首次创建时生效；单例进程内唯一，后续调用共用同一 Broker。
    singleton = createAgentRunBroker({
      getDataStorage,
      now: () => new Date(),
      newId: () => crypto.randomUUID(),
      ...options,
    });
  }
  return singleton;
}

/**
 * P11 收口第 3 项：同进程安装后补登记能力。
 *
 * 复验反例：Broker 是进程内单例，能力清单只在首建时读一次。用户先跑普通思辨、
 * 再安装 Skill，同一进程里新能力永远进不来（「先创建 Broker、再传新清单，
 * 返回同一实例，新清单读取次数为零」）。所以补登记必须走 Broker 的正式入口，
 * 而不是重建单例（重建会丢掉在跑的运行、票据与受信会话）。
 *
 * 未创建时返回 `{created:false}`——调用方据此在下次创建时带全清单即可。
 */
function registerCapabilitiesIntoBroker({ referenceCards = [], capabilityManifests = [] } = {}) {
  if (!singleton) return { created: false, registered: [], skipped: [] };
  const result = singleton.registerCapabilitySet({ referenceCards, capabilityManifests });
  return { created: true, ...result };
}

/** 受信会话：同一 webContents 生命周期内稳定；不接受 renderer 自报 session。 */
function getTrustedSessionId(webContentsId) {
  if (!sessionsByWindow.has(webContentsId)) {
    sessionsByWindow.set(webContentsId, crypto.randomUUID());
  }
  return sessionsByWindow.get(webContentsId);
}

/** webContents 销毁时遗忘其会话（票据/运行收敛由 broker.closeWindow 负责）。 */
function forgetTrustedSession(webContentsId) {
  sessionsByWindow.delete(webContentsId);
}

/** 测试专用：重置单例（真实进程生命周期内不应调用）。 */
function resetAgentRunBrokerForTests() {
  singleton = null;
  sessionsByWindow.clear();
}

module.exports = {
  getAgentRunBroker,
  registerCapabilitiesIntoBroker,
  getTrustedSessionId,
  forgetTrustedSession,
  resetAgentRunBrokerForTests,
};
