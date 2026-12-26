'use strict';
/**
 * D3b-2 步骤 4：主进程侧 PREPARING 进程内门 + 在途任务登记表 + 屏障排空
 * （设计 v0.2.2 §3.0、§5.4）。
 *
 * 纯内存模块：不引用 fs/electron，不做任何 IO；持久维护门在 kernel 存储侧
 * （步骤 2 已封板的 bindErasureMaintenance），本模块只负责 journal durable 之前
 * 的进程内封锁与排空，以及给主进程各入口提供统一的 assertErasureIdle()。
 *
 * 状态机：
 *   idle ──beginPreparing──▶ preparing ──upgradeToPersistent──▶ persistent
 *    ▲                          │                                   │
 *    └──────── release ─────────┴──────────── release ──────────────┘
 *   preparing 排空超时自动回到 idle（稳定失败，不强行取消在途任务）；
 *   bootstrap（步骤 5）用 adoptPersistent 在 storage 构造前直接装持久门。
 *
 * 封锁语义（稳定码 ERR_ERASURE_IN_PROGRESS，可带 request_id）：
 *   preparing/persistent 期间，新的业务写、草稿写、导出/备份/迁移/激活/重置、
 *   模型外发登记一律拒绝；门安装前已准入的在途任务允许正常结束并计入排空。
 */
const { erasureError } = require('./erasure-fs.cjs');

/** 在途任务封闭枚举：模型/Context Compiler 编译、加密备份、D2 迁移、激活协调器 */
const ERASURE_ACTIVITY_KINDS = Object.freeze([
  'model_compile',
  'backup',
  'migration',
  'activation',
]);

const STATE_IDLE = 'idle';
const STATE_PREPARING = 'preparing';
const STATE_PERSISTENT = 'persistent';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v);
}

function inProgress(requestId, message) {
  const e = erasureError('ERR_ERASURE_IN_PROGRESS',
    message || '擦除维护进行中，该入口暂时关闭');
  e.request_id = requestId || null;
  return e;
}

/**
 * 创建一个进程内维护门（每个 dataChain 进程一个实例，由协调器持有）。
 */
function createErasureMaintenanceGate() {
  let state = STATE_IDLE;
  let requestId = null;
  let activeHandle = null;
  /** 在途任务：token -> {kind}，门安装前准入的任务允许登记并等待结束 */
  const inFlight = new Map();
  /** 本门签发过的 token / 已结束 token（WeakSet 不延长调用方 token 生命周期） */
  const issuedTokens = new WeakSet();
  const endedTokens = new WeakSet();
  let activitySeq = 0;
  let drainWaiter = null;
  /** preparing 周期内是否已完成屏障排空（waitForDrain 成功后置位，升级持久门的前置） */
  let drained = false;

  function snapshot() {
    return Object.freeze({
      state,
      request_id: requestId,
      in_flight_count: inFlight.size,
      in_flight_kinds: Object.freeze([...inFlight.values()].map((x) => x.kind)),
      draining: drainWaiter !== null,
    });
  }

  function assertErasureIdle() {
    if (state !== STATE_IDLE) {
      throw inProgress(requestId, '擦除维护进行中（' + state + '），业务写与数据外发入口关闭');
    }
  }

  /**
   * 登记一个长任务的开始。仅 idle 允许；门一旦安装（preparing/persistent），
   * 新任务一律 ERR_ERASURE_IN_PROGRESS。返回一次性 token，endActivity 结束。
   */
  function beginActivity(kind) {
    if (!ERASURE_ACTIVITY_KINDS.includes(kind)) {
      throw erasureError('ERR_ERASURE_ACTIVITY_INVALID',
        '未知在途任务类型：' + String(kind));
    }
    if (state !== STATE_IDLE) {
      throw inProgress(requestId, '擦除维护' + state + '期间拒绝新的在途任务：' + kind);
    }
    const token = Object.freeze({ id: ++activitySeq, kind, ended: false });
    issuedTokens.add(token);
    inFlight.set(token.id, { kind, ended: false });
    return token;
  }

  /** 结束在途任务（token 一次性，重复 end 幂等无副作用）。 */
  function endActivity(token) {
    if (!token || typeof token !== 'object' || !issuedTokens.has(token)) {
      throw erasureError('ERR_ERASURE_ACTIVITY_INVALID',
        'endActivity 收到未知或已失效的任务 token');
    }
    if (endedTokens.has(token)) return; // 幂等：同一 token 重复 end 无副作用
    endedTokens.add(token);
    inFlight.delete(token.id);
    if (drainWaiter && inFlight.size === 0) {
      drainWaiter.resolve();
    }
  }

  function makeHandle(phase) {
    return Object.freeze({ request_id: requestId, phase, is_erasure_gate_handle: true });
  }

  function assertHandle(handle, phase) {
    if (!handle || handle.is_erasure_gate_handle !== true
      || handle.request_id !== requestId || activeHandle !== handle
      || (phase && handle.phase !== phase)) {
      throw erasureError('ERR_ERASURE_GATE_HANDLE',
        '维护门句柄无效、已失效或阶段不符；只有签发句柄的协调器可推进/解锁');
    }
  }

  /**
   * 安装 PREPARING 门（§3.0 步骤 1）：即刻封锁新任务入口。
   * 已在途任务保留，随后由 waitForDrain 排空。返回 preparing 句柄。
   */
  function beginPreparing(reqId) {
    if (!isUuid(reqId)) {
      throw erasureError('ERR_ERASURE_GATE_INVALID_STATE',
        'beginPreparing 需要合法 erasure request UUID');
    }
    if (state !== STATE_IDLE) {
      throw inProgress(requestId, '已有擦除维护门处于 ' + state + '，不能重复 beginPreparing');
    }
    state = STATE_PREPARING;
    requestId = reqId;
    activeHandle = makeHandle(STATE_PREPARING);
    drained = false;
    return activeHandle;
  }

  /**
   * 屏障排空（§3.0 步骤 2）：等待门安装前准入的在途任务全部结束。
   * 仅 preparing 可调；有界超时，超时则稳定失败并释放门回 idle（不强行取消任务）。
   * @returns {Promise<{drained:true, waited_ms:number}>}
   */
  function waitForDrain(handle, opts) {
    assertHandle(handle, STATE_PREPARING);
    if (drainWaiter) {
      throw erasureError('ERR_ERASURE_GATE_INVALID_STATE',
        '同一 PREPARING 门只允许一个排空等待者');
    }
    const timeoutMs = Math.max(0, Math.floor((opts && opts.timeoutMs) || 30000));
    const pollMs = Math.max(1, Math.floor((opts && opts.pollMs) || 10));
    const started = Date.now();
    if (inFlight.size === 0) {
      drained = true;
      return Promise.resolve({ drained: true, waited_ms: 0 });
    }
    return new Promise((resolve, reject) => {
      let timer = null;
      let poll = null;
      const settle = (fn, arg) => {
        if (timer) clearTimeout(timer);
        if (poll) clearInterval(poll);
        drainWaiter = null;
        fn(arg);
      };
      drainWaiter = {
        resolve: () => { drained = true; settle(resolve, { drained: true, waited_ms: Date.now() - started }); },
      };
      // 兜底轮询（endActivity 已会主动唤醒，轮询只防止极端漏唤醒）
      poll = setInterval(() => {
        if (inFlight.size === 0) {
          drained = true;
          settle(resolve, { drained: true, waited_ms: Date.now() - started });
        }
      }, pollMs);
      timer = setTimeout(() => {
        // 超时稳定失败：释放 PREPARING 门回 idle，不取消在途任务
        const failedReq = requestId;
        state = STATE_IDLE;
        requestId = null;
        activeHandle = null;
        drained = false;
        settle(reject, erasureError('ERR_ERASURE_DRAIN_TIMEOUT',
          '擦除 prepare 排空在途任务超时（' + timeoutMs + 'ms），已释放维护门；request='
          + failedReq));
      }, timeoutMs);
      // 注：timer/poll 不 unref——排空超时必须真实触发；两者都在 settle 中清理，
      // 不会在协调器等待结束后残留。
    });
  }

  /**
   * journal durable 后升级为持久维护门（§3.0 步骤 5）。
   * 仅 preparing 且在途已排空可调；升级后句柄更换为 persistent 句柄。
   */
  function upgradeToPersistent(handle) {
    assertHandle(handle, STATE_PREPARING);
    if (drainWaiter) {
      throw erasureError('ERR_ERASURE_GATE_INVALID_STATE',
        '排空等待尚未结束，不能升级持久维护门');
    }
    if (!drained || inFlight.size !== 0) {
      throw erasureError('ERR_ERASURE_GATE_INVALID_STATE',
        '在途任务屏障未完成排空，不能升级持久维护门');
    }
    state = STATE_PERSISTENT;
    activeHandle = makeHandle(STATE_PERSISTENT);
    return activeHandle;
  }

  /**
   * bootstrap（步骤 5）在 storage 构造前按 journal 证据直接装持久门；
   * 仅 idle 可调，无 preparing/排空过程。返回 persistent 句柄。
   */
  function adoptPersistent(reqId) {
    if (!isUuid(reqId)) {
      throw erasureError('ERR_ERASURE_GATE_INVALID_STATE',
        'adoptPersistent 需要合法 erasure request UUID');
    }
    if (state !== STATE_IDLE) {
      throw inProgress(requestId, '维护门已处于 ' + state + '，不能 adoptPersistent');
    }
    state = STATE_PERSISTENT;
    requestId = reqId;
    activeHandle = makeHandle(STATE_PERSISTENT);
    return activeHandle;
  }

  /**
   * 解锁回 idle。preparing 句柄用于 prepare 失败/abort 前清理完成，
   * persistent 句柄仅允许协调器在 journal 最后删除（abort）或终态收敛（D3b-4）后调用。
   */
  function release(handle) {
    assertHandle(handle);
    if (drainWaiter) {
      throw erasureError('ERR_ERASURE_GATE_INVALID_STATE',
        '排空等待进行中不能直接释放；超时会自动释放或先结束等待');
    }
    state = STATE_IDLE;
    requestId = null;
    activeHandle = null;
    drained = false;
  }

  return Object.freeze({
    snapshot,
    assertErasureIdle,
    beginActivity,
    endActivity,
    beginPreparing,
    waitForDrain,
    upgradeToPersistent,
    adoptPersistent,
    release,
  });
}

module.exports = {
  createErasureMaintenanceGate,
  ERASURE_ACTIVITY_KINDS,
  ERASURE_GATE_STATES: Object.freeze({
    IDLE: STATE_IDLE,
    PREPARING: STATE_PREPARING,
    PERSISTENT: STATE_PERSISTENT,
  }),
};
