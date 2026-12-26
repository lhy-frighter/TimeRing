'use strict';
/**
 * D3b-2 最小 erasure journal 严格读写（设计 v0.2.2 §2.1/§2.3/§3.2）。
 *
 * journal 固定根文件 erasure-journal.json（growth-data 根，不进通用 FileTransaction）：
 *   {version:1,data:{phase, erasure_request_id, plan_body_ref, plan_body_commitment,
 *                    plan_body_baseline, created_at, updated_at}}
 * plan_body_baseline（v0.2.3，非负整数、不可变）= 密封时请求版本（基线 n），
 * 是 openSlot AAD 版本唯一来源；phase 翻转/槽切换均不改，CAS 从 cur 原样带过。
 * 严格信封解析完全复用 kernel parseErasureJournalEvidence（文件/Web 同源，旧字段
 * plan_commitment、无包装、错版本、未知字段、非法 phase、空 ID 全部 JOURNAL_UNREADABLE），
 * CJS 不复制任何 Schema 规则。
 *
 * 本模块只提供严格原语：
 *  - readErasureJournal：只读，不存在→null，损坏→{ok:false,reason}，不抛不删；
 *  - createPreparedJournal：首次 prepared 落位（必须不存在残留，ref 固定槽 a）；
 *  - rewriteJournalCAS：唯一提交点。两类合法改写，互斥：
 *      ① phase 翻转（prepared→committing、committing→committed）：ref/commitment 不变；
 *      ② 重密封切换命名槽（phase 不变）：plan_body_ref 与 plan_body_commitment 必须
 *         成对变化且新 ref 必须是另一槽；
 *    旧 phase + 旧 commitment（+可选旧 updated_at）CAS，request_id/created_at 不可变；
 *  - removeErasureJournal：幂等删除 + 父目录 fsync（abort 最后一步）。
 */
const fs = require('fs');
const path = require('path');
const B = require('../../vendor/kernel-main.cjs');
const {
  erasureError,
  writeFileAtomicFsync,
  removeFileAtomic,
} = require('./erasure-fs.cjs');
const { SLOT_A } = require('./plan-body-store.cjs');

const JOURNAL_FILE = 'erasure-journal.json';
const JOURNAL_ENVELOPE_VERSION = 1;
const HEX64_RE = /^[0-9a-f]{64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** 允许的 phase 翻转（重密封不翻转 phase；prepared 之后禁止 abort 由协调器/存储门负责） */
const PHASE_FLIPS = {
  prepared: new Set(['committing']),
  committing: new Set(['committed']),
  committed: new Set([]),
};

function journalPath(dataDir) {
  return path.join(dataDir, JOURNAL_FILE);
}

/**
 * 只读 journal。
 * @returns {null|{ok:true,phase:string,erasure_request_id:string,data:object}
 *               |{ok:false,reason:'JOURNAL_UNREADABLE'}}
 */
function readErasureJournal(dataDir) {
  const file = journalPath(dataDir);
  if (!fs.existsSync(file)) return null;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { ok: false, reason: 'JOURNAL_UNREADABLE' };
  }
  return B.parseErasureJournalEvidence(raw, 'file');
}

/** 构造信封并经 kernel 严格解析回验；不合法即抛错，绝不落盘 */
function buildValidatedEnvelope(data) {
  const envelope = { version: JOURNAL_ENVELOPE_VERSION, data };
  const evidence = B.parseErasureJournalEvidence(envelope, 'file');
  if (!evidence.ok) {
    throw erasureError('JOURNAL_UNREADABLE', 'journal 信封未通过 kernel 严格解析，拒绝写入');
  }
  return envelope;
}

/**
 * 首次写 prepared journal（prepare 有序提交步骤 3）。
 * journal 原子落位瞬间阶段 1 才获权威效力；文件已存在（含损坏）一律拒绝，
 * prepare 前的残留分类是 bootstrap 的职责。
 */
function createPreparedJournal(dataDir, p) {
  const { requestId, commitment, baseline, createdAt, updatedAt } = p;
  const file = journalPath(dataDir);
  if (fs.existsSync(file)) {
    const existing = readErasureJournal(dataDir);
    if (existing && existing.ok) {
      throw erasureError('ERR_ERASURE_JOURNAL_RESIDUE',
        'erasure-journal.json 已存在，prepare 前必须先经 bootstrap 分类，禁止覆盖');
    }
    throw erasureError('JOURNAL_UNREADABLE', '已存在无法解析的 erasure-journal.json，fail-closed');
  }
  if (!HEX64_RE.test(commitment || '')) {
    throw erasureError('ERR_ERASURE_JOURNAL_INVALID', 'plan_body_commitment 必须是 64hex');
  }
  if (!ISO_RE.test(createdAt || '')) {
    throw erasureError('ERR_ERASURE_JOURNAL_INVALID', 'createdAt 必须是 ISO UTC 时间');
  }
  const ts = updatedAt || createdAt;
  if (!ISO_RE.test(ts)) {
    throw erasureError('ERR_ERASURE_JOURNAL_INVALID', 'updatedAt 必须是 ISO UTC 时间');
  }
  // v0.2.3：baseline 必须是非负整数（密封时当前请求版本），缺失/非法 fail-closed
  if (!Number.isInteger(baseline) || baseline < 0) {
    throw erasureError('ERR_ERASURE_JOURNAL_INVALID',
      'plan_body_baseline 必须是非负整数（密封基线 n）');
  }
  const envelope = buildValidatedEnvelope({
    phase: 'prepared',
    erasure_request_id: requestId,
    plan_body_ref: SLOT_A,
    plan_body_commitment: commitment,
    plan_body_baseline: baseline,
    created_at: createdAt,
    updated_at: ts,
  });
  writeFileAtomicFsync(file, JSON.stringify(envelope, null, 2));
  return readErasureJournal(dataDir);
}

/**
 * 唯一提交点：CAS 改写 journal。
 * @param {string} dataDir
 * @param {object} p
 * @param {{phase:string, plan_body_commitment:string, updated_at?:string}} p.expected 旧值 CAS
 * @param {{phase?:string, plan_body_ref?:string, plan_body_commitment?:string,
 *          updated_at:string}} p.patch 新值（updated_at 必填）
 */
function rewriteJournalCAS(dataDir, p) {
  const { expected, patch } = p;
  const file = journalPath(dataDir);
  const evidence = readErasureJournal(dataDir);
  if (!evidence) {
    throw erasureError('ERR_ERASURE_JOURNAL_MISSING', 'journal 不存在，无法 CAS 改写');
  }
  if (!evidence.ok) {
    throw erasureError(evidence.reason, 'journal 损坏，拒绝任何改写（fail-closed 保留现场）');
  }
  const cur = evidence.data;
  if (!expected || typeof expected !== 'object') {
    throw erasureError('ERR_ERASURE_JOURNAL_CAS', 'CAS 改写必须提供 expected 旧值');
  }
  if (expected.phase !== cur.phase
    || expected.plan_body_commitment !== cur.plan_body_commitment) {
    throw erasureError('ERR_ERASURE_JOURNAL_CAS',
      'journal 旧 phase/commitment CAS 不匹配，拒绝写入（零修改）');
  }
  if (expected.updated_at !== undefined && expected.updated_at !== cur.updated_at) {
    throw erasureError('ERR_ERASURE_JOURNAL_CAS',
      'journal 旧 updated_at CAS 不匹配，拒绝写入（零修改）');
  }
  if (!patch || !ISO_RE.test(patch.updated_at || '')) {
    throw erasureError('ERR_ERASURE_JOURNAL_INVALID', 'patch.updated_at 必须是 ISO UTC 时间');
  }

  const wantsPhaseFlip = Object.prototype.hasOwnProperty.call(patch, 'phase')
    && patch.phase !== cur.phase;
  const hasRef = Object.prototype.hasOwnProperty.call(patch, 'plan_body_ref');
  const hasCommit = Object.prototype.hasOwnProperty.call(patch, 'plan_body_commitment');
  const wantsSlotSwitch = hasRef || hasCommit;

  // v0.2.3：baseline 不可被 patch 修改，调用方显式携带即拒绝（表达必须干净）
  if (Object.prototype.hasOwnProperty.call(patch, 'plan_body_baseline')) {
    throw erasureError('ERR_ERASURE_JOURNAL_INVALID',
      'plan_body_baseline 不可变，禁止经 CAS 改写');
  }

  const next = {
    phase: cur.phase,
    erasure_request_id: cur.erasure_request_id,
    plan_body_ref: cur.plan_body_ref,
    plan_body_commitment: cur.plan_body_commitment,
    plan_body_baseline: cur.plan_body_baseline,
    created_at: cur.created_at,
    updated_at: patch.updated_at,
  };

  if (wantsPhaseFlip && wantsSlotSwitch) {
    throw erasureError('ERR_ERASURE_JOURNAL_INVALID',
      'phase 翻转与命名槽切换必须分两次提交，禁止同一 journal 改写同时变更两者');
  }

  if (wantsPhaseFlip) {
    const allowed = PHASE_FLIPS[cur.phase];
    if (!allowed || !allowed.has(patch.phase)) {
      throw erasureError('ERR_ERASURE_PHASE',
        `非法 phase 翻转 ${cur.phase} → ${patch.phase}`);
    }
    next.phase = patch.phase;
    // ref/commitment 必须原样；patch 若显式给了相同值也拒绝（调用方表达必须干净）
    if (hasRef || hasCommit) {
      throw erasureError('ERR_ERASURE_JOURNAL_INVALID',
        'phase 翻转不得携带 plan_body_ref/plan_body_commitment');
    }
  } else if (wantsSlotSwitch) {
    // 重密封：ref 与 commitment 必须成对、都变化，且新 ref 是另一槽
    if (!hasRef || !hasCommit) {
      throw erasureError('ERR_ERASURE_JOURNAL_INVALID',
        '命名槽切换必须同时提供 plan_body_ref 与 plan_body_commitment');
    }
    if (patch.plan_body_ref === cur.plan_body_ref) {
      throw erasureError('ERR_ERASURE_JOURNAL_INVALID',
        '重密封必须切换到另一槽（a↔b），禁止 journal 继续命名原槽');
    }
    if (!HEX64_RE.test(patch.plan_body_commitment)) {
      throw erasureError('ERR_ERASURE_JOURNAL_INVALID', '新 plan_body_commitment 必须是 64hex');
    }
    if (patch.plan_body_commitment === cur.plan_body_commitment) {
      throw erasureError('ERR_ERASURE_JOURNAL_INVALID',
        '命名槽切换时 plan_body_commitment 必须变化（新密文新 IV）');
    }
    next.plan_body_ref = patch.plan_body_ref;
    next.plan_body_commitment = patch.plan_body_commitment;
    // 合法性（固定根文件名正则）由 kernel Schema 回验把关
  } else if (Object.prototype.hasOwnProperty.call(patch, 'phase')) {
    // 显式传相同 phase 且无槽切换：no-op 改写（仅刷新 updated_at），合法但无意义——
    // 协调器不应依赖；仍走完整回验。
  } else {
    throw erasureError('ERR_ERASURE_JOURNAL_INVALID',
      'CAS 改写必须声明 phase 翻转或命名槽切换，拒绝无变化改写');
  }

  const envelope = buildValidatedEnvelope(next);
  writeFileAtomicFsync(file, JSON.stringify(envelope, null, 2));
  return readErasureJournal(dataDir);
}

/** 幂等删除 journal（abort 精确顺序的最后一步；删除成功才允许解除维护锁） */
function removeErasureJournal(dataDir) {
  return removeFileAtomic(journalPath(dataDir));
}

module.exports = {
  JOURNAL_FILE,
  PHASE_FLIPS,
  journalPath,
  readErasureJournal,
  createPreparedJournal,
  rewriteJournalCAS,
  removeErasureJournal,
};
