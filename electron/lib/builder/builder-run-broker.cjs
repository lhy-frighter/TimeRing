'use strict';

/**
 * M6B-2 · Builder 运行票据 broker（主进程私有状态机）。
 *
 * - issue(): 签发一次性票据，绑定 run / job 承诺 / 基线 / Worker 引擎承诺 /
 *   工具白名单 / 有效期（issued_at/expires_at；无调用方绑定字段——唯一消费
 *   入口是宿主 spawn 链）；
 * - consume(): spawn 前消费——错 run、错 job、错基线、错引擎、过期、重放一律拒绝（零 spawn）；
 * - voidTicket(): 取消 / 超时 / Worker 崩溃后作废，票据从此不可重放；
 * - 票据原文不离开主进程；renderer 不接触（本片无产品 IPC/UI）。
 *
 * 消费语义：一张票据只能被消费一次；消费后即使原样重放同一证明也会被
 * ERR_BUILDER_TICKET_ALREADY_CONSUMED 拒绝。进程内状态即权威（本片诚实口径：
 * 不夸大为跨进程重启的持久保证）。
 */

const crypto = require('node:crypto');
const KERNEL = require('../../vendor/kernel-main.cjs');

function toIso(value) {
  const v = typeof value === 'function' ? value() : value;
  return (v instanceof Date ? v : new Date(v)).toISOString();
}

function codeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

/**
 * @param {object} [options]
 * @param {() => Date|number|string} [options.now] 注入时钟（验证门用）。
 */
function createBuilderRunBroker({ now = () => new Date() } = {}) {
  /** @type {Map<string, {ticket: object, state: 'active'|'consumed'|'voided', void_reason: string|null}>} */
  const tickets = new Map();

  function issue({ run_id, job, worker_engine_commitment, tool_allowlist, ttl_ms }) {
    if (!job || typeof job !== 'object') {
      throw codeError('ERR_BUILDER_TICKET_INVALID', 'job required to bind ticket');
    }
    const ttl = ttl_ms === undefined ? KERNEL.BUILDER_RUN_TICKET_MAX_TTL_MS : ttl_ms;
    if (!Number.isInteger(ttl) || ttl <= 0 || ttl > KERNEL.BUILDER_RUN_TICKET_MAX_TTL_MS) {
      throw codeError('ERR_BUILDER_TICKET_INVALID', 'ticket ttl exceeds BUILDER_RUN_TICKET_MAX_TTL_MS');
    }
    const issuedMs = Date.parse(toIso(now()));
    const ticket = KERNEL.BuilderRunTicketSchema.parse({
      version: KERNEL.BUILDER_RUN_TICKET_VERSION,
      ticket_id: crypto.randomUUID(),
      run_id,
      job_commitment: KERNEL.computeBuilderJobCommitment(job),
      source_snapshot_commit: job.source_snapshot_commit,
      allowed_paths: [...job.allowed_paths],
      test_plan_id: job.test_plan_id,
      worker_engine_commitment,
      tool_allowlist: [...tool_allowlist],
      issued_at: new Date(issuedMs).toISOString(),
      expires_at: new Date(issuedMs + ttl).toISOString(),
      consumed_at: null,
    });
    tickets.set(ticket.ticket_id, { ticket, state: 'active', void_reason: null });
    return ticket;
  }

  /**
   * spawn 前消费票据。证明字段必须与票据绑定逐项吻合；消费后票据立即失效。
   * @returns {{ticket: object}} 消费后的票据（consumed_at 已落）。
   */
  function consume(ticket_id, proof) {
    const entry = tickets.get(ticket_id);
    if (!entry) {
      throw codeError('ERR_BUILDER_TICKET_INVALID', 'unknown builder run ticket');
    }
    const verdict = KERNEL.validateBuilderTicketConsumption(entry.ticket, proof, {
      nowMs: Date.parse(toIso(now())),
      state: entry.state,
    });
    if (!verdict.ok) {
      throw codeError(verdict.code, verdict.reason);
    }
    entry.state = 'consumed';
    entry.ticket = Object.freeze({
      ...entry.ticket,
      consumed_at: toIso(now()),
    });
    return { ticket: entry.ticket };
  }

  /** 作废票据（取消 / 超时 / 崩溃后调用；此后任何消费尝试都报 VOIDED）。 */
  function voidTicket(ticket_id, reason) {
    const entry = tickets.get(ticket_id);
    if (!entry) return false;
    if (entry.state === 'active') {
      entry.state = 'voided';
      entry.void_reason = typeof reason === 'string' ? reason.slice(0, 200) : 'voided by host';
    }
    return true;
  }

  /** 验证门观测用：读票据状态（不授权任何操作）。 */
  function inspect(ticket_id) {
    const entry = tickets.get(ticket_id);
    if (!entry) return null;
    return { state: entry.state, void_reason: entry.void_reason, ticket: entry.ticket };
  }

  return { issue, consume, voidTicket, inspect };
}

module.exports = { createBuilderRunBroker };
