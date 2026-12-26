'use strict';
/**
 * D3b-5 hardening-3/5：后台分步执行器（可注入、可测试的状态机模块）。
 *
 * 评审三轮 P0-1/P0-2 的结构性修复：
 *  - 每次 start 分配**不可复用 epoch**；scheduled 回调与 enqueue 回调在执行前都核对
 *    epoch——abort/重启原子失效旧 epoch 后，任何未入队或已在队列中的回调都不会再调用
 *    runNextStage（P0-2）；
 *  - start 对 alive 条目幂等返回；对已失败条目（alive=false 且带 errorCode）清除错误
 *    并以新 epoch 重启——恢复（resume）后 runner 真正重新推进（P0-1）；
 *  - abort 成功后调用 stop()：原子失效 epoch 并删除条目；条目不存在时返回 false；
 *  - 阶段推进经调用方注入的 enqueue 串行（与 abort/状态查询同队列）；schedule 注入
 *    使测试可确定性地驱动时间。
 *
 * hardening-5（评审五轮 P0）：driveExecutionAction 把 main.cjs execute 的
 * "分流 + runner 启动"决策提取为可测单元——**仅 prepare/reconfirm/resume 启动后台
 * runner；abort_cleanup 表示协调器已幂等续完 abort（journal/槽已删、维护锁已释放），
 * 不存在后续执行阶段，started=false**——否则会在无 journal 的已撤销请求上调用
 * runNextStage 制造伪 recovery_required。
 *
 * 注入接口：
 *  - enqueue(task)：串行写队列（生产=main.cjs dataChain enqueue）；
 *  - schedule(fn)：延迟调度（生产=setTimeout(fn,25)；测试=queueMicrotask/setTimeout(0)）。
 *  - onSettled(requestId, result)（可选，hardening-13）：后台推进到达终态时回调——
 *    正常收敛 result={ok:true}，阶段失败 result={ok:false,errorCode}；abort 的 stop()
 *    不是终态（由 abort 通道自行收尾），不触发。生产侧借此在同一串行队列内刷新
 *    bootstrap decision 缓存，使同进程 resume 收敛后业务写与 UI 投影立即读到 idle。
 */
const { classifyPreparedResume } = require('./erasure-runtime.cjs');
function createErasureBackgroundRunner({ enqueue, schedule, onSettled }) {
  if (typeof enqueue !== 'function') throw new Error('createErasureBackgroundRunner 需要 enqueue');
  if (typeof schedule !== 'function') throw new Error('createErasureBackgroundRunner 需要 schedule');
  const settledHook = typeof onSettled === 'function' ? onSettled : null;
  function notifySettled(requestId, result) {
    if (!settledHook) return;
    try { settledHook(requestId, result); } catch (e) {
      // 钩子失败不得影响 runner 终态（真实原因只进本地日志）
      console.error('[erasure] 终态刷新钩子失败', requestId, e && e.code, e && e.message);
    }
  }

  /** requestId -> { epoch:number, alive:boolean, errorCode:string|null } */
  const entries = new Map();
  let epochSeq = 0;

  function scheduleNext(requestId, runNextStage, epoch) {
    schedule(() => {
      // epoch 核对（入队前）：条目被 stop/重启后旧回调直接作废
      const pre = entries.get(requestId);
      if (!pre || pre.epoch !== epoch || !pre.alive) return;
      enqueue(() => {
        // epoch 核对（执行前）：已入队但 stop 发生在执行前 → 不调用 runNextStage
        const cur = entries.get(requestId);
        if (!cur || cur.epoch !== epoch || !cur.alive) return;
        try {
          const s = runNextStage(requestId);
          if (s && s.done) {
            cur.alive = false;
            entries.delete(requestId);
            notifySettled(requestId, { ok: true });
          } else {
            scheduleNext(requestId, runNextStage, epoch);
          }
        } catch (err) {
          // 阶段失败：alive 置 false、记录稳定码，条目保留供 status 暴露 recovery；
          // start() 可对失败条目重启（P0-1）。真实原因只进本地日志（脱敏下发由 main.cjs 负责）。
          console.error('[erasure] 阶段失败', requestId, err && err.code, err && err.message);
          cur.alive = false;
          cur.errorCode = err && typeof err.code === 'string' ? err.code : 'ERR_ERASURE_STAGE';
          notifySettled(requestId, { ok: false, errorCode: cur.errorCode });
        }
      });
    });
  }

  /**
   * 启动/恢复一个请求的后台推进。
   * - 已在运行（alive）→ 幂等返回 {started:false}；
   * - 失败条目（alive=false）→ 清除 errorCode、分配新 epoch 重启；
   * - 无条目 → 新启动。
   */
  function start(requestId, runNextStage) {
    if (typeof runNextStage !== 'function') throw new Error('start 需要 runNextStage');
    const cur = entries.get(requestId);
    if (cur && cur.alive) return { started: false, reason: 'already_running', epoch: cur.epoch };
    const epoch = ++epochSeq;
    entries.set(requestId, { epoch, alive: true, errorCode: null });
    scheduleNext(requestId, runNextStage, epoch);
    return { started: true, reason: cur ? 'restarted_after_failure' : 'started', epoch };
  }

  /** abort 成功后原子失效：旧 epoch 永久作废 + 删除条目。返回是否存在过条目。 */
  function stop(requestId) {
    const entry = entries.get(requestId);
    if (!entry) return false;
    entry.alive = false;
    entry.epoch = -1; // 不可复用：旧 epoch 永不匹配
    entries.delete(requestId);
    return true;
  }

  /** 只读视图：{ epoch, alive, errorCode } 或 null（不暴露内部引用） */
  function get(requestId) {
    const e = entries.get(requestId);
    return e ? { epoch: e.epoch, alive: e.alive, errorCode: e.errorCode } : null;
  }

  function hasAlive(requestId) {
    const e = entries.get(requestId);
    return !!(e && e.alive);
  }

  /**
   * execute 的调度决策（分流 + runner 启动），hardening-5 从 main.cjs 提取。
   * 分流（P0-2 hardening-3/hardening-4；hardening-13 按 journal phase 细分 processing）：
   * processing + prepared journal → coordinator.resume（基线关系门）；processing +
   * committing/committed journal → 直接启动 runner（runNextStage→loadExecution 重绑维护态
   * 并按位图续跑）；processing 但无可读 journal → fail-closed；
   * prepared+commitment=null → classifyPreparedResume（abort_tuple→幂等 abort cleanup /
   * awaiting_begin→reconfirm / 其他→invalid）；其余 → prepare。
   * **仅 prepare/reconfirm/resume 启动后台 runner；abort_cleanup 不存在后续执行阶段，
   * 直接返回终态 started=false**（评审五轮 P0：否则在无 journal 的已撤销请求上调用
   * runNextStage 并制造伪 recovery_required）。
   * D3b-6-3 authorizePrepare：**新开 prepare 分支**的前置授权钩子（hard 短语+预览绑定+
   * 一次性授权在 main 侧同一串行队列实现）。resume/reconfirm/abort_cleanup 是已授权
   * 计划的续行/收敛，不经过钩子（不创建新擦除任务）。钩子拒绝 → 抛调用方给的稳定码，
   * coordinator.prepare 与 runner 均不被调用（零写入）。
   * @param {object} p {coordinator, runner, requestId, req, journal, options, authorizePrepare?}
   * @returns {Promise<{action:string, started:boolean}>}
   */
  async function driveExecutionAction({ coordinator, runner, requestId, req, journal, options, authorizePrepare }) {
    // 先无副作用判定分支：只有“将新开 prepare”需要授权（续行沿用已授权计划）
    const willPrepare = !(
      req.request_status === 'processing'
      || (journal && journal.data && journal.data.phase === 'prepared'
        && req.execution_plan_commitment == null)
    );
    if (willPrepare && typeof authorizePrepare === 'function') {
      const verdict = await authorizePrepare();
      if (!verdict || verdict.ok !== true) {
        const e = new Error((verdict && verdict.message) || '执行授权未通过');
        e.code = (verdict && verdict.code) || 'ERR_ERASURE_CONFIRM_REQUIRED';
        throw e;
      }
    }
    let action;
    if (req.request_status === 'processing') {
      // 重启后的 processing 现场（ready_processing / recovery_required）→ resume 续跑。
      // hardening-13：必须按 journal phase 路由——resume() 的 rehydrate 只接受 prepared
      // （begin CAS 已落、阶段 2 尚未翻转 journal 的窗口）；阶段 2 及之后的崩溃窗口
      // journal 已为 committing/committed，此时由 runner 首 tick 的 runNextStage→
      // loadExecution 自行重绑维护态并按位图续跑（loadExecution 同样核对三方承诺）。
      const phase = journal && journal.ok && journal.data && journal.data.phase;
      if (phase === 'prepared') {
        await coordinator.resume(requestId);
      } else if (phase !== 'committing' && phase !== 'committed') {
        // processing 却没有可读 journal：无法证明续跑身份，fail-closed 交恢复，绝不盲跑
        const e = new Error('processing 请求缺少可读 journal，无法续跑，保留现场交恢复');
        e.code = (journal && journal.ok === false)
          ? 'ERR_ERASURE_JOURNAL_UNREADABLE'
          : 'ERR_ERASURE_JOURNAL_MISSING';
        throw e;
      }
      action = 'resume';
    } else if (
      journal && journal.data && journal.data.phase === 'prepared'
      && req.execution_plan_commitment == null
    ) {
      const cls = classifyPreparedResume(journal, req);
      if (cls.action === 'abort') {
        // abort_tuple：幂等续完 abort cleanup，target 必须等于请求当前冻结终态
        await coordinator.abort(requestId, cls.target);
        action = 'abort_cleanup';
      } else if (cls.action === 'reconfirm') {
        // awaiting_begin：precommit 崩溃，请求仍是 recorded/withdrawn → reconfirm
        await coordinator.reconfirm(requestId);
        action = 'reconfirm';
      } else {
        const e = new Error('prepared 现场与请求状态/版本关系矛盾，保留现场交恢复');
        e.code = 'ERR_ERASURE_PHASE';
        throw e;
      }
    } else {
      await coordinator.prepare(requestId, options);
      action = 'prepare';
    }
    const shouldRun = action !== 'abort_cleanup';
    let started = false;
    if (shouldRun) {
      started = runner.start(requestId, () => coordinator.runNextStage(requestId)).started;
    }
    return { action, started };
  }

  return Object.freeze({ start, stop, get, hasAlive, driveExecutionAction });
}

module.exports = { createErasureBackgroundRunner };