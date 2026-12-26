'use strict';
/**
 * 迁移会话与维护态门控（M3·D2-2，主进程、无 Electron 依赖）。
 *
 * 对应 D2 v0.2 §4/§8：
 *  - maintenance_entered 起向所有窗口要求确认停写；窗口未全部确认不得进入 source_frozen；
 *  - source_frozen 起停止全部 legacy 业务写，迁移期不排队业务写（直接拒绝，提示稍后重试）；
 *  - source_frozen 后签发绑定 migration_id/有效期/状态的一次性迁移会话 token，
 *    renderer 只能凭 token 分块提交旧数据；token 不匹配状态/过期一律拒绝。
 *
 * 本模块只做规则与内存状态，不碰磁盘与 localStorage。
 */
const crypto = require('crypto');

const SESSION_TTL_MS = 10 * 60 * 1000; // 10 分钟，冻结态传输窗口；过期可在同状态下重签

/** 进入维护态后即阻断业务写的主链阶段（直到 cutover 完成或回滚） */
const MAINTENANCE_BLOCK_STAGES = new Set([
  'maintenance_entered',
  'source_frozen',
  'snapshot_received',
  'backup_verified',
  'staging_ready',
  'verification_passed',
  'cutover_manifest_committed',
  'restart_required',
]);
/** 只有该阶段允许签发/使用分块传输 token（冻结完成、备份前后的复制窗口） */
const TOKEN_ALLOWED_STAGES = new Set(['source_frozen', 'snapshot_received', 'backup_verified', 'staging_ready']);

/**
 * 业务写门：返回 {allowed:true} 或 {allowed:false,code,reason}。
 * cutover 前回滚/失败后恢复 legacy 可写；终态 completed 时权威已是 file（由存储模式门另行处理）。
 */
function assertBusinessWriteAllowed(stage) {
  if (MAINTENANCE_BLOCK_STAGES.has(stage)) {
    return {
      allowed: false,
      code: 'ERR_MIGRATION_MAINTENANCE',
      reason: '迁移维护中，写入已暂停，请稍后重试',
      stage,
    };
  }
  return { allowed: true, stage };
}

function createMigrationSession(opts) {
  const migrationId = opts && opts.migrationId;
  if (!migrationId) throw new Error('createMigrationSession 需要 migrationId');
  const now = (opts && opts.now) || Date.now();
  const ttlMs = (opts && opts.ttlMs) || SESSION_TTL_MS;
  const windows = ((opts && opts.windows) || []).slice();
  const token = crypto.randomBytes(32).toString('hex');
  return {
    schema: 'gp-migration-session-v1',
    token,
    migration_id: migrationId,
    issued_at: now,
    expires_at: now + ttlMs,
    stage_issued: opts.stage || 'source_frozen',
    /** 窗口确认停写表：windowId → acknowledged_at（null=未确认） */
    windowAcks: Object.fromEntries(windows.map((w) => [w, null])),
    chunksAccepted: 0,
    revoked: false,
  };
}

function ackWindow(session, windowId, at) {
  if (!session || !Object.prototype.hasOwnProperty.call(session.windowAcks, windowId)) {
    return { ok: false, code: 'ERR_UNKNOWN_WINDOW', reason: '未知迁移窗口：' + windowId };
  }
  session.windowAcks[windowId] = at || Date.now();
  return { ok: true };
}

/** 登记一个新窗口（维护期间新开窗也必须确认停写） */
function registerWindow(session, windowId) {
  if (!Object.prototype.hasOwnProperty.call(session.windowAcks, windowId)) session.windowAcks[windowId] = null;
}

function allWindowsAcknowledged(session) {
  const entries = Object.entries(session.windowAcks);
  if (entries.length === 0) return { ok: false, pending: [], code: 'ERR_NO_WINDOWS' };
  const pending = entries.filter(([, ack]) => ack == null).map(([id]) => id);
  return pending.length === 0 ? { ok: true, pending: [] } : { ok: false, pending, code: 'ERR_WINDOWS_PENDING' };
}

/**
 * 校验分块提交凭证。stage=台账当前阶段；now 可注入。
 * 通过返回 {ok:true}；否则 {ok:false,code}。
 */
function validateChunkToken(session, token, stage, now) {
  const t = now || Date.now();
  if (!session) return { ok: false, code: 'ERR_NO_MIGRATION_SESSION' };
  if (session.revoked) return { ok: false, code: 'ERR_SESSION_REVOKED' };
  if (token !== session.token) return { ok: false, code: 'ERR_BAD_MIGRATION_TOKEN' };
  if (!TOKEN_ALLOWED_STAGES.has(stage)) return { ok: false, code: 'ERR_STAGE_NOT_FROZEN' };
  if (t >= session.expires_at) return { ok: false, code: 'ERR_MIGRATION_SESSION_EXPIRED' };
  return { ok: true };
}

function revokeSession(session) { if (session) session.revoked = true; }

module.exports = {
  SESSION_TTL_MS,
  MAINTENANCE_BLOCK_STAGES,
  TOKEN_ALLOWED_STAGES,
  assertBusinessWriteAllowed,
  createMigrationSession,
  ackWindow,
  registerWindow,
  allWindowsAcknowledged,
  validateChunkToken,
  revokeSession,
};
