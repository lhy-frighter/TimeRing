'use strict';
/**
 * 幂等台账 GC 主进程运行器（M3·D2-6）。
 *
 * 纯编排：命令分类策略在主进程层（命令名归主进程所有），具体规划/删除在 bundle
 * JsonFileStorage.gcIdempotency 内完成。本模块不直接读写文件，避免绕过单写者。
 *
 * 纪律（D2 v0.2 §8）：
 * - 治理决定/擦除请求/迁移推进永久保留（安全重放与审计依赖）；
 * - 对话 Turn 类工作空间命令保留较短窗口；其余普通命令走默认 30 天；
 * - 只清理 storage-meta.idem，绝不删对象/事件；
 * - 受保护记录即使超总量也不硬删，只在报告里标 overflowProtected 供告警。
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** 永久保留（与 bundle PERMANENT_IDEM_COMMANDS 对齐，主进程层显式列出以便审计） */
const MAIN_PERMANENT_COMMANDS = [
  'RecordGovernanceDecision',
  'RequestErasure',
  'AdvanceMigration',
];

/** 工作空间 Turn 类命令保留 14 天（流式重放窗口短于普通成长命令） */
const TURN_TTL_COMMANDS = [
  'StartConversationTurn',
  'OpenConversationTurn',
  'AdvanceConversationTurn',
  'MarkTurnRunning',
  'CompleteConversationTurn',
  'FailConversationTurn',
  'AbortConversationTurn',
  'InterruptConversationTurn',
  'RecordAssistantResponse',
  'AppendUserMessage',
];

/** 主进程默认策略（可被调用方覆盖 TTL/上限，但永久清单不可缩短） */
function mainGcPolicy(now = Date.now()) {
  const retentionByCommand = {};
  for (const c of MAIN_PERMANENT_COMMANDS) retentionByCommand[c] = 'permanent';
  for (const c of TURN_TTL_COMMANDS) retentionByCommand[c] = 14 * DAY_MS;
  return {
    defaultTtlMs: 30 * DAY_MS,
    retentionByCommand,
    protectedCommands: [...MAIN_PERMANENT_COMMANDS],
    maxEntries: 5000,
    now,
  };
}

/**
 * 在已打开的权威存储上执行一次 GC。
 * @param {import('../../../electron/vendor/kernel-main.cjs').JsonFileStorage} store
 * @param {{now?:number, maxEntries?:number, defaultTtlMs?:number}} [opts]
 */
function runIdempotencyGc(store, opts = {}) {
  if (!store || typeof store.gcIdempotency !== 'function') {
    const e = new Error('runIdempotencyGc: store.gcIdempotency 不可用');
    e.code = 'ERR_GC_STORE_INVALID';
    throw e;
  }
  const base = mainGcPolicy(opts.now ?? Date.now());
  const policy = {
    ...base,
    ...(opts.maxEntries ? { maxEntries: opts.maxEntries } : {}),
    ...(opts.defaultTtlMs ? { defaultTtlMs: opts.defaultTtlMs } : {}),
    // 永久清单永远保留，不允许调用方覆盖掉
    protectedCommands: [...MAIN_PERMANENT_COMMANDS],
    retentionByCommand: {
      ...base.retentionByCommand,
      ...MAIN_PERMANENT_COMMANDS.reduce((acc, c) => {
        acc[c] = 'permanent';
        return acc;
      }, {}),
    },
  };
  const plan = store.gcIdempotency(policy, policy.now);
  return { ran_at: new Date(policy.now).toISOString(), ...plan };
}

module.exports = {
  DAY_MS,
  MAIN_PERMANENT_COMMANDS,
  TURN_TTL_COMMANDS,
  mainGcPolicy,
  runIdempotencyGc,
};
