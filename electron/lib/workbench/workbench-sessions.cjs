'use strict';
/**
 * W4：临时工作台会话存储（应用侧 CRUD；契约 docs/WORKBENCH-SESSION-CONTRACT.md v2）。
 *
 * - 独立文件 growth-data/workbench-sessions.json（信封 {schema_version:1,sessions:[]}）；
 *   不入 kernel 正式对象账本、不进 portable 导出。
 * - 单一写者：所有调用都必须在 main.cjs 的单写队列内串行执行；本模块不做自己的锁。
 * - 写盘走 erasure-fs 原子写原语（tmp→fsync→回读→rename→父目录 fsync）；
 *   读取/校验与擦除侧共用 erasure-workbench-sessions.cjs 的严格实现（同一口径，
 *   损坏 fail-closed，不静默修复）。
 * - 状态转换一律经 kernel 纯函数（WorkbenchSessionSchema/apply*），本模块不自行改字段。
 * - 幂等：create 由调用方（main）按 idempotencyKey 派生确定性 session_id 后传入；
 *   同 session_id 重复创建返回原会话（existing:true）。
 */
const path = require('path');
const K = require('../../vendor/kernel-main.cjs');
const Wbs = require('../erasure/erasure-workbench-sessions.cjs');
const { writeFileAtomicFsync } = require('../erasure/erasure-fs.cjs');

function assertDir(growthDataDir) {
  if (!growthDataDir || typeof growthDataDir !== 'string') {
    const e = new Error('缺少 growth-data 目录参数');
    e.code = 'ERR_SESSION_STORAGE_UNAVAILABLE';
    throw e;
  }
}

function readAll(growthDataDir) {
  const { present, sessions } = Wbs.readSessionsStrict(growthDataDir);
  return present ? sessions : [];
}

function writeAll(growthDataDir, sessions) {
  const err = Wbs.validateSessionEnvelope({ schema_version: 1, sessions });
  if (err) {
    const e = new Error('会话信封校验失败：' + err);
    e.code = 'ERR_STORAGE_CORRUPT';
    throw e;
  }
  fsMkdir(growthDataDir);
  writeFileAtomicFsync(
    Wbs.sessionsPath(growthDataDir),
    JSON.stringify({ schema_version: 1, sessions }, null, 2),
  );
}

function fsMkdir(dir) {
  // 目录由主进程启动时保证存在；此处防御性补建（mkdirSync 仅目录原语，无业务写点）。
  require('fs').mkdirSync(dir, { recursive: true });
}

function findIndex(sessions, sessionId) {
  return sessions.findIndex((s) => s.session_id === sessionId);
}

function mapKernelError(err) {
  if (err instanceof K.WorkbenchSessionError) {
    const e = new Error(err.message);
    e.code = err.code;
    throw e;
  }
  if (err && Array.isArray(err.issues)) {
    // ZodError（kernel 输入 Schema strict 校验）→ 稳定错误码。
    const first = err.issues[0];
    const e = new Error('会话输入不合法: ' + (first && first.message ? first.message : 'payload invalid'));
    e.code = 'ERR_PAYLOAD';
    throw e;
  }
  throw err;
}

/**
 * 列出会话（默认排除已过期；TTL 只读排除，不重写文件）。
 * 返回按 updated_at 倒序（最近动的在前）。
 */
function listSessions(growthDataDir, options = {}) {
  assertDir(growthDataDir);
  const now = options.now instanceof Date ? options.now : new Date();
  const includeExpired = options.includeExpired === true;
  const { live, expired } = Wbs.partitionLiveSessions(readAll(growthDataDir), now);
  const rows = includeExpired ? [...live, ...expired] : live;
  return rows.slice().sort((a, b) => {
    if (a.updated_at === b.updated_at) return 0;
    return a.updated_at < b.updated_at ? 1 : -1;
  });
}

/** 读取单条；不存在返回 null（过期会话按 includeExpired 决定是否可见）。 */
function getSession(growthDataDir, sessionId, options = {}) {
  assertDir(growthDataDir);
  const now = options.now instanceof Date ? options.now : new Date();
  const sessions = readAll(growthDataDir);
  const idx = findIndex(sessions, sessionId);
  if (idx < 0) return null;
  const session = sessions[idx];
  if (!options.includeExpired && Wbs.partitionLiveSessions([session], now).live.length === 0) {
    return null;
  }
  return session;
}

/** 创建会话（幂等：同 session_id 返回原会话）。input 为 kernel Create 输入（含注入的 id/时间）。 */
function createSession(growthDataDir, input) {
  assertDir(growthDataDir);
  const sessions = readAll(growthDataDir);
  let candidate;
  try {
    candidate = K.buildWorkbenchSessionCreate(input);
  } catch (err) {
    mapKernelError(err);
  }
  const idx = findIndex(sessions, candidate.session_id);
  if (idx >= 0) return { session: sessions[idx], existing: true };
  const err = Wbs.validateSessionItem(candidate, sessions.length);
  if (err) {
    const e = new Error('新会话记录不合法：' + err);
    e.code = 'ERR_STORAGE_CORRUPT';
    throw e;
  }
  sessions.push(candidate);
  writeAll(growthDataDir, sessions);
  return { session: candidate, existing: false };
}

/** 更新会话（title/request_text/追忆/相位推进/确认快照；base_revision 乐观并发）。 */
function updateSession(growthDataDir, input) {
  assertDir(growthDataDir);
  const sessions = readAll(growthDataDir);
  const idx = findIndex(sessions, input.session_id);
  if (idx < 0) {
    const e = new Error('工作台会话不存在：' + input.session_id);
    e.code = 'ERR_SESSION_NOT_FOUND';
    throw e;
  }
  try {
    const next = K.applyWorkbenchSessionUpdate(sessions[idx], input);
    if (next === sessions[idx]) return { session: next, changed: false }; // 空更新无操作
    sessions[idx] = next;
    writeAll(growthDataDir, sessions);
    return { session: next, changed: true };
  } catch (err) {
    mapKernelError(err);
  }
}

/** 行动创建成功后挂回会话（同 action 幂等；异 action 冲突）。 */
function attachAction(growthDataDir, input) {
  assertDir(growthDataDir);
  const sessions = readAll(growthDataDir);
  const idx = findIndex(sessions, input.session_id);
  if (idx < 0) {
    const e = new Error('工作台会话不存在：' + input.session_id);
    e.code = 'ERR_SESSION_NOT_FOUND';
    throw e;
  }
  try {
    const { session, existing } = K.applyWorkbenchSessionAttachAction(sessions[idx], input);
    if (!existing) {
      sessions[idx] = session;
      writeAll(growthDataDir, sessions);
    }
    return { session, existing };
  } catch (err) {
    mapKernelError(err);
  }
}

/** 归档会话（保留计划 + 归档快照；同回执同计划幂等）。 */
function archiveSession(growthDataDir, input) {
  assertDir(growthDataDir);
  const sessions = readAll(growthDataDir);
  const idx = findIndex(sessions, input.session_id);
  if (idx < 0) {
    const e = new Error('工作台会话不存在：' + input.session_id);
    e.code = 'ERR_SESSION_NOT_FOUND';
    throw e;
  }
  try {
    const { session, existing } = K.applyWorkbenchSessionArchive(sessions[idx], input);
    if (!existing) {
      sessions[idx] = session;
      writeAll(growthDataDir, sessions);
    }
    return { session, existing };
  } catch (err) {
    mapKernelError(err);
  }
}

/** 放弃会话（任意非终态 → abandoned；幂等）。 */
function abandonSession(growthDataDir, input) {
  assertDir(growthDataDir);
  const sessions = readAll(growthDataDir);
  const idx = findIndex(sessions, input.session_id);
  if (idx < 0) {
    const e = new Error('工作台会话不存在：' + input.session_id);
    e.code = 'ERR_SESSION_NOT_FOUND';
    throw e;
  }
  try {
    const { session, existing } = K.applyWorkbenchSessionAbandon(sessions[idx], input);
    if (!existing) {
      sessions[idx] = session;
      writeAll(growthDataDir, sessions);
    }
    return { session, existing };
  } catch (err) {
    mapKernelError(err);
  }
}

module.exports = {
  listSessions,
  getSession,
  createSession,
  updateSession,
  attachAction,
  archiveSession,
  abandonSession,
};
