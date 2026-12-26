'use strict';
/**
 * 归档结算文件端事务（M3·D3b-3-3-2；设计 v0.2.2 §5–§7）。
 *
 * 阶段 7（archives_settled）的文件端原语，严格 commit-forward：
 *
 *   prepareArchiveSettlement  只做 prepare：读正式态 → 对账旧前像 → 可信开封并按冻结
 *                             archive_plan 过滤 → 构造 keys v2 / 不可变 manifest /
 *                             transaction(prepared) → **联合验收（acceptArchiveSettlement）
 *                             在任何 mkdir/write 之前** → 才写 stage；不授权提交。
 *   beginArchiveCommit        授权提交：source/pointer/occupancy CAS 全通过后，耐久翻转
 *                             transaction prepared→committing，重新验收得到 committing
 *                             acceptance；prepared 阶段绝不自动 forward。
 *   commitArchiveSettlement   commit-forward：每个正式制品在被替换前必须是“冻结前像”或
 *                             “目标后像”，第三方状态零修改 recovery；rename 前对 stage
 *                             做完整绑定（alg/key_id/iv/tag/ciphertext）+ 用新 DEK 实际
 *                             验封并比对过滤后明文；切换顺序 enc→keys→manifest→pointer。
 *   recoverArchiveSettlements 崩溃恢复：prepared 不自动 forward（仅列出）；committing/
 *                             committed 续跑；.discard 标记目录与空目录直接收敛，绝不
 *                             因描述文件缺失而永久锁死。
 *
 * 全域 hard_delete：两 purpose 同 settlement 全 revoke_whole（enc 不动、DEK 吊销）；
 * 范围 reseed：inline 按 removed_event_ids 过滤、provenance 按 target_event_id 同步过滤。
 * 已 revoked purpose 是不可恢复终态，后续 settlement action=none 原样传递。
 *
 * 本模块只操作归档固定根，时间一律由调用方注入（at），不自行取时钟。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = require('../../vendor/kernel-main.cjs');
const Efs = require('../erasure/erasure-fs.cjs');
const Legacy = require('./legacy-event-archive.cjs');
const { gcmDecrypt } = require('./key-protector.cjs');
const {
  sha256File,
  renameWithRetry,
  fsyncDir,
  writeFileAtomicFsync,
} = require('../erasure/erasure-fs.cjs');

const SETTLEMENTS_DIR = 'archive-settlements';
const POINTER_FILE = 'archive-settlement-current.json';
const TXN_ROOT = 'archive-txn';
const KEYS_STAGE = 'archive-keys.stage';
const MANIFEST_STAGE = 'settlement.stage';
const TXN_JSON = 'transaction.json';
const DISCARD_SUFFIX = '.discard';

const PURPOSE_INLINE = Legacy.PURPOSE_INLINE;
const PURPOSE_PROVENANCE = Legacy.PURPOSE_PROVENANCE;
const PURPOSES = Legacy.PURPOSES.slice();

const ENC_FILE = {
  [PURPOSE_INLINE]: Legacy.INLINE_ARCHIVE_FILE,
  [PURPOSE_PROVENANCE]: Legacy.PROVENANCE_ARCHIVE_FILE,
};
const KEYS_FILE = Legacy.ARCHIVE_KEYS_FILE;

function encStageName(purpose) {
  return `${purpose}.enc.stage`;
}
function txnSlug(id) {
  return String(id).replace(/[^A-Za-z0-9._-]/g, '_');
}
function discardName(slug) {
  return slug + DISCARD_SUFFIX;
}
/** 由 transaction_id 构造唯一 txn 目录（commit 直接消费 acceptance，不运行时扫描）。 */
function txnDirFor(dir, transaction) {
  return joinPath(dir, TXN_ROOT, txnSlug(transaction.transaction_id));
}
/**
 * 单笔事务冻结：prepare 前 archive-txn 根必须为空（任何活动/discard 残留都由
 * recover 先收敛）；非空拒绝新建，避免两笔事务并存导致永久锁定。
 */
function assertTxnRootEmpty(dir) {
  const root = joinPath(dir, TXN_ROOT);
  if (!fs.existsSync(root)) return;
  const entries = fs.readdirSync(root);
  if (entries.length !== 0) {
    const e = new Error('archive-txn 根非空（存在未收敛事务/discard 残留），拒绝新建结算');
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }
}

/**
 * 固定根 containment 守卫（prepare/begin/commit/recover/finishDiscard 共用）：
 * 候选必须是 root 内的真实目录，且其 realpath 的父目录就是 root 的 realpath；
 * 拒绝 symlink / Windows junction / reparse 点，防止跟随链接越出固定根删除
 * 外部文件。任何读取、rename、unlink 前执行。
 */
function assertContainedDir(root, name) {
  const full = joinPath(root, name);
  let lst;
  try {
    lst = fs.lstatSync(full);
  } catch (e) {
    const ee = new Error('候选路径不可 lstat，零修改拒绝: ' + name);
    ee.code = 'ERR_ERASURE_RECOVERY';
    throw ee;
  }
  // lstat 不跟随链接：symlink/junction/reparse 在此即被拒。
  if (lst.isSymbolicLink()) {
    const e = new Error('拒绝符号链接/junction（固定根 containment）: ' + name);
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }
  if (!lst.isDirectory()) {
    const e = new Error('固定根下候选不是目录: ' + name);
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }
  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch (e) {
    const ee = new Error('固定根不可 realpath，零修改拒绝');
    ee.code = 'ERR_ERASURE_RECOVERY';
    throw ee;
  }
  let realParent;
  try {
    realParent = path.dirname(fs.realpathSync(full));
  } catch (e) {
    const ee = new Error('候选目录不可 realpath，零修改拒绝: ' + name);
    ee.code = 'ERR_ERASURE_RECOVERY';
    throw ee;
  }
  if (realParent !== realRoot) {
    const e = new Error('候选真实父目录不是固定根（containment 越界），零修改拒绝: ' + name);
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }
}
function joinPath() {
  return path.join.apply(path, arguments);
}
function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function sha256Text(text) {
  return sha256Buf(Buffer.from(text, 'utf8'));
}

/** 严格解析 archive-keys（v1/v2 各自封闭 Schema；损坏归一抛错，不进 live）。 */
function parseKeysDoc(keysText) {
  let raw;
  try {
    raw = JSON.parse(keysText);
  } catch (e) {
    throw new Error('archive-keys 不是合法 JSON');
  }
  if (!raw || typeof raw !== 'object') throw new Error('archive-keys 结构非法');
  if (raw.version === 1) return B.ArchiveKeysV1DocSchema.parse(raw);
  if (raw.version === 2) return B.ArchiveKeysV2DocSchema.parse(raw);
  throw new Error('未知 archive-keys version: ' + raw.version);
}

/** 严格解析 .enc 外部密文信封（alg/key_id/iv/tag/ciphertext）。 */
function parseEnc(text, file) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error('归档密文不是合法 JSON: ' + file);
  }
  return B.ArchiveEncEnvelopeSchema.parse(raw);
}

/* ------------------------------------------------------------------ *
 * 正式态读取
 * ------------------------------------------------------------------ */

function readTextIfExists(file) {
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, 'utf8');
}

/**
 * 读归档正式态。keys/enc 任一缺失即抛错（归档结算要求三份固定根齐备）。
 */
function readFormalState(input) {
  const dir = typeof input === 'string' ? input : input.dir;
  const keysPath = joinPath(dir, KEYS_FILE);
  if (!fs.existsSync(keysPath)) {
    throw new Error('archive-keys.json 不存在，无法结算归档');
  }
  const keysText = fs.readFileSync(keysPath, 'utf8');
  const keysDoc = parseKeysDoc(keysText);
  const enc = {};
  const encText = {};
  for (const p of PURPOSES) {
    const encPath = joinPath(dir, ENC_FILE[p]);
    if (!fs.existsSync(encPath)) throw new Error('归档密文缺失: ' + ENC_FILE[p]);
    encText[p] = fs.readFileSync(encPath, 'utf8');
    enc[p] = parseEnc(encText[p], ENC_FILE[p]);
  }
  const pointerPath = joinPath(dir, POINTER_FILE);
  const pointerText = readTextIfExists(pointerPath);
  return {
    keysText,
    keysDoc,
    enc,
    encText,
    keysSha256: sha256Text(keysText),
    encCiphertextSha: encCiphertextShaFromText(encText),
    pointerText,
    pointer: pointerText ? JSON.parse(pointerText) : null,
  };
}

function encCiphertextShaFromText(encText) {
  const out = {};
  for (const p of PURPOSES) {
    const obj = JSON.parse(encText[p]);
    out[p] = sha256Buf(Buffer.from(obj.ciphertext, 'base64'));
  }
  return out;
}

function encCiphertextSha(enc) {
  const out = {};
  for (const p of PURPOSES) out[p] = sha256Buf(Buffer.from(enc[p].ciphertext, 'base64'));
  return out;
}

/* ------------------------------------------------------------------ *
 * 可信开封（v1 / v2 keys 通用）
 * ------------------------------------------------------------------ */

/** 在 keysDoc 中定位某 purpose 的当前 entry（v1 active / v2 current 指针）。 */
function findCurrentEntry(keysDoc, purpose) {
  if (!keysDoc || typeof keysDoc !== 'object') throw new Error('archive-keys 结构非法');
  if (keysDoc.version === 1) {
    if (!Array.isArray(keysDoc.entries)) throw new Error('archive-keys v1 结构非法');
    const entry = keysDoc.entries.find((e) => e && e.purpose === purpose);
    if (!entry) throw new Error('archive-keys 缺少 purpose: ' + purpose);
    return entry;
  }
  if (keysDoc.version === 2) {
    const cur = keysDoc.current && keysDoc.current[purpose];
    if (!cur) throw new Error('archive-keys v2 缺少 current: ' + purpose);
    const entry = (keysDoc.entries || []).find((e) => e && e.key_id === cur.key_id && e.purpose === purpose);
    if (!entry) throw new Error('archive-keys v2 current 无匹配 entry: ' + purpose);
    return entry;
  }
  throw new Error('未知 archive-keys version');
}

/** 用指定 entry 开封某 purpose 密文。 */
function openWithEntry(protector, purpose, encObj, entry) {
  if (!entry || entry.status === 'key_revoked' || !entry.wrapped_dek) {
    const e = new Error('归档 DEK 已吊销，无法开封: ' + purpose);
    e.code = 'ERR_ARCHIVE_SETTLEMENT';
    throw e;
  }
  const aad = Legacy.aadFor(entry.activation_id, purpose);
  const dek = protector.unprotectBuffer(entry.wrapped_dek, aad);
  return gcmDecrypt(dek, { iv: encObj.iv, tag: encObj.tag, ct: encObj.ciphertext }, aad);
}

/** 用当前 entry 开封某 purpose 正式密文，返回明文 Buffer（revoked 不可开封）。 */
function openPurpose(protector, purpose, encObj, keysDoc) {
  return openWithEntry(protector, purpose, encObj, findCurrentEntry(keysDoc, purpose));
}

/* ------------------------------------------------------------------ *
 * 冻结过滤（纯函数：不开盘，只对已开封明文做过滤 + 双过滤器同步）
 * ------------------------------------------------------------------ */

const INLINE_DATA_KEY = 'data';
const INLINE_ID = 'id';
const PROV_ENTRIES_KEY = 'entries';

/**
 * 解析内联归档正文（真实 event-ledger.json DataFile 信封 `{version:2,data:[LedgerEvent]}`，
 * LedgerEvent 主键 `id`）；严格 kernel Schema，损坏/自造模型一律拒绝。
 */
function parseInlineLedger(buf) {
  let raw;
  try {
    raw = JSON.parse(buf.toString('utf8'));
  } catch (e) {
    throw new Error('内联归档正文不是合法 JSON');
  }
  try {
    return B.ArchiveInlineLedgerDataSchema.parse(raw);
  } catch (e) {
    throw new Error('内联归档正文不符合 DataFile/LedgerEvent 严格 Schema');
  }
}

/**
 * 解析溯源归档正文（真实 MigrationProvenanceBody，canonical 密封）；
 * 严格 kernel Schema，不只查 entries 数组。
 */
function parseProvenanceBody(buf) {
  let raw;
  try {
    raw = JSON.parse(buf.toString('utf8'));
  } catch (e) {
    throw new Error('溯源归档正文不是合法 JSON');
  }
  try {
    return B.MigrationProvenanceBodySchema.parse(raw);
  } catch (e) {
    throw new Error('溯源归档正文不符合 MigrationProvenanceBody 严格 Schema');
  }
}

/**
 * 依据冻结 archive_plan 对已开封明文做过滤 + 双过滤器同步校验。
 * @returns {{after:Object<string,Buffer|null>, removed:Object<string,number>}}
 *   reseed purpose → after Buffer；none/revoke → null。
 */
function applyFilters(input) {
  const { plain, archivePlan } = input;
  const planByPurpose = {};
  for (const pe of archivePlan) planByPurpose[pe.purpose] = pe;

  // 内联 purpose 提供权威 removed_event_ids（全域并集）。
  const removedTargetIds = new Set();
  for (const pe of archivePlan) {
    for (const id of pe.removed_event_ids || []) removedTargetIds.add(id);
  }

  const after = {};
  const removed = {};

  // ---- 内联 purpose ----
  const inlinePlan = planByPurpose[PURPOSE_INLINE];
  let inlineKeptIds = null;
  if (inlinePlan.action === 'reseed_filtered') {
    const doc = parseInlineLedger(plain[PURPOSE_INLINE]);
    const kept = doc[INLINE_DATA_KEY].filter((ev) => !removedTargetIds.has(ev[INLINE_ID]));
    const actualRemoved = doc[INLINE_DATA_KEY].length - kept.length;
    if (actualRemoved !== (inlinePlan.removed_event_ids || []).length) {
      throw new Error('内联归档实际过滤事件数与冻结 removed_event_ids 不符');
    }
    after[PURPOSE_INLINE] = Buffer.from(JSON.stringify({ ...doc, [INLINE_DATA_KEY]: kept }), 'utf8');
    removed[PURPOSE_INLINE] = actualRemoved;
    inlineKeptIds = new Set(kept.map((e) => e[INLINE_ID]));
  } else if (inlinePlan.action === 'none') {
    // 已吊销 purpose 不开封（plain=null）；none 仅原样传递，无保留集合。
    if (plain[PURPOSE_INLINE]) {
      const doc = parseInlineLedger(plain[PURPOSE_INLINE]);
      inlineKeptIds = new Set(doc[INLINE_DATA_KEY].map((e) => e[INLINE_ID]));
    } else {
      inlineKeptIds = null;
    }
    after[PURPOSE_INLINE] = null;
    removed[PURPOSE_INLINE] = 0;
  } else {
    // revoke_whole：整 purpose 吊销，无内联后像。
    after[PURPOSE_INLINE] = null;
    removed[PURPOSE_INLINE] = 0;
  }

  // ---- 溯源 purpose（无论 action 都需对账，防止 none 漏网）----
  const provPlan = planByPurpose[PURPOSE_PROVENANCE];
  const provDoc = plain[PURPOSE_PROVENANCE] ? parseProvenanceBody(plain[PURPOSE_PROVENANCE]) : null;
  const provTargetingRemoved = provDoc
    ? provDoc[PROV_ENTRIES_KEY].filter((en) => removedTargetIds.has(en.target_event_id))
    : [];

  if (provPlan.action === 'none') {
    if (provTargetingRemoved.length !== 0) {
      throw new Error('溯源仍引用待删内联事件，不能 action=none（双过滤器不同步）');
    }
    after[PURPOSE_PROVENANCE] = null;
    removed[PURPOSE_PROVENANCE] = 0;
  } else if (provPlan.action === 'reseed_filtered') {
    if (inlinePlan.action === 'revoke_whole') {
      throw new Error('内联整 purpose 吊销时溯源不得单独保留（应一并 revoke_whole）');
    }
    const keptEntries = provDoc[PROV_ENTRIES_KEY].filter((en) => !removedTargetIds.has(en.target_event_id));
    const actualRemoved = provDoc[PROV_ENTRIES_KEY].length - keptEntries.length;
    if (actualRemoved !== provPlan.removed_provenance_refs) {
      throw new Error('溯源实际过滤条目数与冻结 removed_provenance_refs 不符');
    }
    if (actualRemoved !== provTargetingRemoved.length) {
      throw new Error('溯源 removed 集合与待删内联事件引用不一致');
    }
    // 过滤后每条溯源 target 必须仍在过滤后内联事件集合（无悬挂）。
    for (const en of keptEntries) {
      if (!inlineKeptIds || !inlineKeptIds.has(en.target_event_id)) {
        throw new Error('过滤后溯源条目指向已删除内联事件（双过滤器不同步）');
      }
    }
    after[PURPOSE_PROVENANCE] = Buffer.from(
      JSON.stringify({ ...provDoc, [PROV_ENTRIES_KEY]: keptEntries }),
      'utf8',
    );
    removed[PURPOSE_PROVENANCE] = actualRemoved;
  } else {
    // revoke_whole：整 purpose 吊销。
    after[PURPOSE_PROVENANCE] = null;
    removed[PURPOSE_PROVENANCE] = 0;
  }

  return { after, removed };
}

/* ------------------------------------------------------------------ *
 * keys v2 装配
 * ------------------------------------------------------------------ */

function toV2ActiveEntry(v1Entry) {
  return {
    key_id: v1Entry.key_id,
    purpose: v1Entry.purpose,
    activation_id: v1Entry.activation_id,
    alg: v1Entry.alg,
    wrapped_dek: v1Entry.wrapped_dek,
    kek_ref: v1Entry.kek_ref,
    created_at: v1Entry.created_at,
    status: 'active',
    revoked_at: null,
    settlement_id: null,
    related_erasure_credentials: [],
  };
}

function toRevokedEntry(activeEntry, settlementId, credentialId, at) {
  return {
    key_id: activeEntry.key_id,
    purpose: activeEntry.purpose,
    activation_id: activeEntry.activation_id,
    alg: activeEntry.alg,
    wrapped_dek: null,
    kek_ref: activeEntry.kek_ref,
    created_at: activeEntry.created_at,
    status: 'key_revoked',
    revoked_at: at,
    settlement_id: settlementId,
    related_erasure_credentials: [credentialId],
  };
}

function removedCountFor(planEntry) {
  if (planEntry.purpose === PURPOSE_PROVENANCE) return planEntry.removed_provenance_refs;
  return (planEntry.removed_event_ids || []).length;
}

/**
 * 构造本次结算的 keys v2（entries + current）。
 * @param {object} a
 * @param {object} a.keysDoc       旧 keys（v1/v2）
 * @param {object[]} a.archivePlan 冻结双 purpose 计划
 * @param {string} a.settlementId
 * @param {string} a.credentialId
 * @param {string} a.at
 * @param {object} a.newSeal       reseed purpose → {enc, entry}（sealOne 产物）
 */
function buildKeysV2(a) {
  const { keysDoc, archivePlan, settlementId, credentialId, at, newSeal } = a;
  const planByPurpose = {};
  for (const pe of archivePlan) planByPurpose[pe.purpose] = pe;

  // 起点：v2 深克隆既有 entries；v1 从空开始。
  const entries = keysDoc.version === 2 ? JSON.parse(JSON.stringify(keysDoc.entries)) : [];
  const current = {};

  const dropEntry = (purpose, keyId) => {
    const idx = entries.findIndex((e) => e && e.purpose === purpose && e.key_id === keyId);
    if (idx >= 0) entries.splice(idx, 1);
  };

  for (const p of PURPOSES) {
    const pe = planByPurpose[p];
    const curEntry = findCurrentEntry(keysDoc, p);

    if (pe.action === 'none') {
      if (curEntry.status === 'key_revoked') {
        // revoked 终态原样传递：保留既有 revoked entry，current 仍 key_revoked。
        if (keysDoc.version !== 2) throw new Error('v1 keys 不可能存在 revoked entry');
        if (!entries.some((e) => e && e.purpose === p && e.key_id === curEntry.key_id)) {
          entries.push(JSON.parse(JSON.stringify(curEntry)));
        }
        current[p] = {
          key_id: curEntry.key_id,
          status: 'key_revoked',
          activation_id: curEntry.activation_id,
        };
      } else {
        if (keysDoc.version === 1) entries.push(toV2ActiveEntry(curEntry));
        current[p] = {
          key_id: curEntry.key_id,
          status: 'active',
          activation_id: curEntry.activation_id,
        };
      }
    } else if (pe.action === 'revoke_whole') {
      if (curEntry.status === 'key_revoked') {
        throw new Error('不能对已吊销 purpose 再次吊销: ' + p);
      }
      if (keysDoc.version === 2) dropEntry(p, curEntry.key_id);
      entries.push(toRevokedEntry(curEntry, settlementId, credentialId, at));
      current[p] = {
        key_id: curEntry.key_id,
        status: 'key_revoked',
        activation_id: curEntry.activation_id,
      };
    } else if (pe.action === 'reseed_filtered') {
      if (curEntry.status === 'key_revoked') {
        throw new Error('不能对已吊销 purpose 重新密封: ' + p);
      }
      const seal = newSeal[p];
      if (!seal) throw new Error('缺少 reseed stage: ' + p);
      if (keysDoc.version === 2) dropEntry(p, curEntry.key_id);
      entries.push(toRevokedEntry(curEntry, settlementId, credentialId, at));
      entries.push(toV2ActiveEntry(seal.entry));
      current[p] = {
        key_id: seal.entry.key_id,
        status: 'active',
        activation_id: seal.entry.activation_id,
      };
    } else {
      throw new Error('未知归档 action: ' + pe.action);
    }
  }

  const doc = { version: 2, current, entries };
  B.ArchiveKeysV2DocSchema.parse(doc);
  return doc;
}

/* ------------------------------------------------------------------ *
 * manifest / transaction 构造
 * ------------------------------------------------------------------ */

function buildManifest(a) {
  const { archivePlan, settlementId, previous, activationId, requestId, credentialId, executionCommitment, source, at } = a;
  const actions = [];
  for (const pe of archivePlan) {
    const action = {
      purpose: pe.purpose,
      kind: pe.action,
      old_key_id: pe.old_key_id,
      old_ciphertext_sha256: pe.old_ciphertext_sha256,
      removed_event_ids_commitment: B.computeRemovedEventIdsCommitment(pe.removed_event_ids || []),
      removed_count: removedCountFor(pe),
    };
    if (pe.action === 'revoke_whole') {
      action.new_key_id = null;
      action.new_ciphertext_sha256 = null;
    } else if (pe.action === 'reseed_filtered') {
      const seal = a.newSeal[pe.purpose];
      action.new_key_id = seal.entry.key_id;
      action.new_ciphertext_sha256 = seal.ciphertextSha256;
    } else {
      // none：不进入 manifest actions（无变更）。
      continue;
    }
    actions.push(action);
  }

  const manifest = {
    schema: 'gp-archive-settlement-manifest-v1',
    settlement_id: settlementId,
    previous_settlement_id: previous ? previous.current_settlement_id : null,
    previous_settlement_commitment: previous ? previous.current_commitment : null,
    activation_id: activationId,
    erasure_request_id: requestId,
    erasure_credential_id: credentialId,
    execution_plan_commitment: executionCommitment,
    source_cas: {
      archive_keys_sha256: source.archive_keys_sha256,
      enc_ciphertext_sha256: { ...source.enc_ciphertext_sha256 },
    },
    actions,
    transaction_id: a.transactionId,
    phase: 'committed',
    created_at: at,
    updated_at: at,
  };
  B.ArchiveSettlementManifestSchema.parse(manifest);
  return manifest;
}

function buildTransaction(a) {
  const { phase, settlementId, transactionId, requestId, credentialId, executionCommitment, oldPointer, newPointer, stageSha, formalSha, at } = a;
  const txn = {
    schema: 'gp-archive-txn-v1',
    transaction_id: transactionId,
    phase,
    settlement_id: settlementId,
    erasure_request_id: requestId,
    erasure_credential_id: credentialId,
    execution_plan_commitment: executionCommitment,
    old_pointer: oldPointer
      ? {
          current_settlement_id: oldPointer.current_settlement_id,
          current_commitment: oldPointer.current_commitment,
          previous_settlement_id: oldPointer.previous_settlement_id,
          previous_settlement_commitment: oldPointer.previous_settlement_commitment,
        }
      : null,
    new_pointer: {
      current_settlement_id: newPointer.current_settlement_id,
      current_commitment: newPointer.current_commitment,
      previous_settlement_id: newPointer.previous_settlement_id,
      previous_settlement_commitment: newPointer.previous_settlement_commitment,
    },
    stage_sha: {
      enc: { ...stageSha.enc },
      archive_keys: stageSha.archive_keys,
      manifest: stageSha.manifest,
    },
    formal_sha: {
      enc_ciphertext: { ...formalSha.enc_ciphertext },
      archive_keys: formalSha.archive_keys,
    },
    created_at: at,
    updated_at: at,
  };
  B.ArchiveTransactionJsonSchema.parse(txn);
  return txn;
}

/* ------------------------------------------------------------------ *
 * prepare
 * ------------------------------------------------------------------ */

/**
 * prepare 一次归档结算（不授权提交）。
 * @param {object} input
 * @param {string} input.dir
 * @param {object} input.protector
 * @param {object} input.planBody   已验证的 ErasurePlanBody（含 archive_plan / credential）
 * @param {string} input.at         ISO 时间（协调器注入）
 * @param {string} input.settlementId
 * @param {string} input.transactionId
 */
function prepareArchiveSettlement(input) {
  const { dir, protector, planBody, at, settlementId, transactionId } = input;
  if (!dir || !protector || !planBody) throw new Error('prepareArchiveSettlement 缺少参数');
  if (!settlementId || !transactionId) throw new Error('prepareArchiveSettlement 缺少身份 id');

  const archivePlan = planBody.archive_plan;
  if (!Array.isArray(archivePlan) || archivePlan.length !== PURPOSES.length) {
    throw new Error('归档结算需要完整双 purpose archive_plan');
  }
  const requestId = planBody.erasure_request_id;
  const credentialId = planBody.erasure_credential_id;
  if (!credentialId) throw new Error('归档结算需要 erasure_credential_id');
  const executionCommitment = planBody.execution_plan_commitment;

  // 单笔事务冻结：txn 根必须为空。
  assertTxnRootEmpty(dir);

  // hard_delete 文件端纵深核对（kernel Schema 已强制；此处再封一层）：
  // hard_delete=true 必须双 purpose revoke_whole，缺一/任一非 revoke 拒绝。
  if (planBody.coverage && planBody.coverage.hard_delete) {
    if (
      archivePlan.length !== PURPOSES.length ||
      !archivePlan.every((pe) => pe.action === 'revoke_whole')
    ) {
      const e = new Error('hard_delete 必须双 purpose 同 settlement revoke_whole（文件端纵深核对）');
      e.code = 'ERR_ARCHIVE_SETTLEMENT';
      throw e;
    }
  }

  // 读正式态并对账旧前像。
  const formal = readFormalState({ dir });
  const planByPurpose = {};
  for (const pe of archivePlan) planByPurpose[pe.purpose] = pe;
  for (const p of PURPOSES) {
    const pe = planByPurpose[p];
    const curEntry = findCurrentEntry(formal.keysDoc, p);
    if (pe.old_key_id !== curEntry.key_id) {
      const e = new Error('归档旧 key_id 与正式态不符: ' + p);
      e.code = 'ERR_ERASURE_SCOPE_DRIFT';
      throw e;
    }
    if (pe.old_ciphertext_sha256 !== formal.encCiphertextSha[p]) {
      const e = new Error('归档旧密文 sha 与正式态不符: ' + p);
      e.code = 'ERR_ERASURE_SCOPE_DRIFT';
      throw e;
    }
  }
  for (const p of PURPOSES) {
    const curEntry = findCurrentEntry(formal.keysDoc, p);
    if (curEntry.status === 'key_revoked' && planByPurpose[p].action !== 'none') {
      const e = new Error('已吊销 purpose 仅允许 action=none: ' + p);
      e.code = 'ERR_ARCHIVE_SETTLEMENT';
      throw e;
    }
  }

  // 可信开封 + 冻结过滤。
  // D3b-6-2f 修复：`revoke_whole` 是整包密码学吊销，**不生成 filtered plaintext**——
  // 该路径下不读明文（既无必要，也避免逐事件证据被消费）。仅 soft 的
  // reseed_filtered/none 需要开封。已吊销 purpose 本就无需开封。
  const plain = {};
  const planByPurposeForOpen = {};
  for (const pe of archivePlan) planByPurposeForOpen[pe.purpose] = pe;
  for (const p of PURPOSES) {
    const curEntry = findCurrentEntry(formal.keysDoc, p);
    const action = planByPurposeForOpen[p] ? planByPurposeForOpen[p].action : 'none';
    if (curEntry.status === 'key_revoked') {
      // 已吊销 purpose 无需开封（none 透传；reseed/revoke 已在 buildKeysV2 拒绝）。
      plain[p] = null;
    } else if (action === 'revoke_whole') {
      // 整包吊销：不开封明文，无后像。
      plain[p] = null;
    } else {
      plain[p] = openPurpose(protector, p, formal.enc[p], formal.keysDoc);
    }
  }
  const filtered = applyFilters({ plain, archivePlan });

  // reseed purpose 用新 DEK 密封（activation 沿用当前 entry）。
  const newSeal = {};
  for (const p of PURPOSES) {
    if (filtered.after[p]) {
      const curEntry = findCurrentEntry(formal.keysDoc, p);
      newSeal[p] = Legacy.sealOne(protector, curEntry.activation_id, p, filtered.after[p], at);
    }
  }

  // keys v2。
  const keysV2 = buildKeysV2({
    keysDoc: formal.keysDoc,
    archivePlan,
    settlementId,
    credentialId,
    at,
    newSeal,
  });
  const keysV2Text = JSON.stringify(keysV2, null, 2);

  // 指针快照。
  const oldPointer = formal.pointer
    ? {
        current_settlement_id: formal.pointer.current_settlement_id,
        current_commitment: formal.pointer.current_commitment,
        previous_settlement_id: formal.pointer.previous_settlement_id,
        previous_settlement_commitment: formal.pointer.previous_settlement_commitment,
      }
    : null;

  // manifest（先构造，供 stage sha / pointer commitment）。
  const source = {
    archive_keys_sha256: formal.keysSha256,
    enc_ciphertext_sha256: formal.encCiphertextSha,
  };

  const manifest0 = buildManifest({
    archivePlan,
    settlementId,
    previous: oldPointer,
    activationId: findCurrentEntry(formal.keysDoc, PURPOSE_INLINE).activation_id,
    requestId,
    credentialId,
    executionCommitment,
    source,
    at,
    newSeal,
    transactionId,
  });
  const manifestCommitment = B.computeSettlementManifestCommitment(manifest0);
  const newPointer = {
    current_settlement_id: settlementId,
    current_commitment: manifestCommitment,
    previous_settlement_id: oldPointer ? oldPointer.current_settlement_id : null,
    previous_settlement_commitment: oldPointer ? oldPointer.current_commitment : null,
  };

  // stage / formal sha。
  const stageSha = { enc: {}, archive_keys: sha256Text(keysV2Text), manifest: manifestCommitment };
  const formalSha = { enc_ciphertext: {}, archive_keys: sha256Text(keysV2Text) };
  for (const p of PURPOSES) {
    const pe = planByPurpose[p];
    if (pe.action === 'reseed_filtered') {
      stageSha.enc[p] = newSeal[p].ciphertextSha256;
      formalSha.enc_ciphertext[p] = newSeal[p].ciphertextSha256;
    } else {
      stageSha.enc[p] = formal.encCiphertextSha[p];
      formalSha.enc_ciphertext[p] = formal.encCiphertextSha[p];
    }
  }

  const transaction = buildTransaction({
    phase: 'prepared',
    settlementId,
    transactionId,
    requestId,
    credentialId,
    executionCommitment,
    oldPointer,
    newPointer,
    stageSha,
    formalSha,
    at,
  });

  // 联合验收：必须在任何 mkdir/write 之前；planBody 被篡改在此抛错，磁盘零改动。
  const acceptance = B.acceptArchiveSettlement({ transaction, manifest: manifest0, planBody });

  // 验收通过后才落盘 stage。
  const slug = txnSlug(transactionId);
  const txnDir = joinPath(dir, TXN_ROOT, slug);
  if (fs.existsSync(txnDir)) {
    const e = new Error('归档事务目录已存在: ' + slug);
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }
  fs.mkdirSync(txnDir, { recursive: true });
  for (const p of PURPOSES) {
    if (newSeal[p]) writeFileAtomicFsync(joinPath(txnDir, encStageName(p)), JSON.stringify(newSeal[p].enc, null, 2));
  }
  writeFileAtomicFsync(joinPath(txnDir, KEYS_STAGE), keysV2Text);
  writeFileAtomicFsync(joinPath(txnDir, MANIFEST_STAGE), JSON.stringify(manifest0, null, 2));
  // transaction.json 是唯一身份，原子落盘（tmp→rename），不留“存在但截断”的假身份。
  writeFileAtomicFsync(joinPath(txnDir, TXN_JSON), JSON.stringify(transaction, null, 2));
  fsyncDir(txnDir);

  return {
    phase: 'prepared',
    acceptance,
    transaction,
    manifest: manifest0,
    txnDir,
    newSeal,
  };
}

/* ------------------------------------------------------------------ *
 * begin commit（prepared → committing，CAS；全量 stage 验封 + 原子翻转）
 * ------------------------------------------------------------------ */

/**
 * begin 前对磁盘 stage 做全量只读验封（P0-1）：
 * - 磁盘 transaction.json 内容必须与 prepared acceptance 逐字一致（canonical 比对）；
 * - txn 目录文件严格白名单（transaction/keys/manifest + reseed enc stage），未知文件拒绝；
 * - keys stage 解析 v2 且字节承诺 === formal 目标；manifest stage 承诺 === acceptance manifest；
 * - 每个 reseed purpose 的 enc stage 用新 DEK 实际验封并比对过滤后明文（verifyEncStage）；
 *   none/revoke purpose 不得有 enc stage。
 * 任一不符抛错（零修改），保证不把损坏 stage 推进不可回退的 committing。
 */
function verifyPreparedStages(a) {
  const { dir, protector, txnDir, acceptance, planBody, formal } = a;
  const manifest = acceptance.manifest;
  const transaction = acceptance.transaction;

  // 磁盘 transaction 逐字一致。
  let diskTxn;
  try {
    diskTxn = JSON.parse(fs.readFileSync(joinPath(txnDir, TXN_JSON), 'utf8'));
  } catch (e) {
    const ee = new Error('磁盘 transaction.json 损坏，拒绝提交');
    ee.code = 'ERR_ERASURE_RECOVERY';
    throw ee;
  }
  if (B.canonicalJson(diskTxn) !== B.canonicalJson(transaction)) {
    const e = new Error('磁盘 transaction 与 acceptance 不一致，拒绝提交');
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }

  // 白名单。
  const allowed = new Set(
    [TXN_JSON, KEYS_STAGE, MANIFEST_STAGE].concat(PURPOSES.map(encStageName)),
  );
  const files = fs.readdirSync(txnDir);
  for (const f of files) {
    if (!allowed.has(f)) {
      const e = new Error('txn 目录存在未知文件: ' + f);
      e.code = 'ERR_ERASURE_RECOVERY';
      throw e;
    }
  }
  for (const req of [TXN_JSON, KEYS_STAGE, MANIFEST_STAGE]) {
    if (!files.includes(req)) {
      const e = new Error('txn 目录缺少必需 stage: ' + req);
      e.code = 'ERR_ERASURE_RECOVERY';
      throw e;
    }
  }

  // keys stage：严格 Schema + 原始字节 SHA（必须核对磁盘原始字节，不重序列化）。
  const keysStagePath = joinPath(txnDir, KEYS_STAGE);
  B.ArchiveKeysV2DocSchema.parse(JSON.parse(fs.readFileSync(keysStagePath, 'utf8')));
  if (sha256File(keysStagePath) !== transaction.formal_sha.archive_keys) {
    const e = new Error('keys stage 原始字节承诺漂移，拒绝提交');
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }

  // manifest stage。
  const manifestStage = JSON.parse(fs.readFileSync(joinPath(txnDir, MANIFEST_STAGE), 'utf8'));
  if (
    B.computeSettlementManifestCommitment(manifestStage) !==
    B.computeSettlementManifestCommitment(manifest)
  ) {
    const e = new Error('manifest stage 承诺漂移，拒绝提交');
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }

  // enc stage 逐 purpose。
  for (const p of PURPOSES) {
    const pe = acceptance.archivePlan.find((x) => x.purpose === p);
    if (pe.action === 'reseed_filtered') {
      if (!files.includes(encStageName(p))) {
        const e = new Error('缺少 enc stage: ' + p);
        e.code = 'ERR_ERASURE_RECOVERY';
        throw e;
      }
      verifyEncStage({ dir, protector, txnDir, purpose: p, manifest, planBody, formal });
    } else if (files.includes(encStageName(p))) {
      const e = new Error('非 reseed purpose 不应存在 enc stage: ' + p);
      e.code = 'ERR_ERASURE_RECOVERY';
      throw e;
    }
  }
}

/**
 * 授权提交：source/pointer/occupancy CAS 与全量 stage 验封通过后，原子翻转 phase。
 * @param {object} input
 * @param {string} input.dir
 * @param {object} input.protector
 * @param {object} input.planBody
 * @param {object} input.acceptance  prepare 返回的 prepared acceptance
 * @param {string} input.at
 */
function beginArchiveCommit(input) {
  const { dir, protector, planBody, acceptance, at } = input;
  if (!acceptance || acceptance.transaction.phase !== 'prepared') {
    throw new Error('beginArchiveCommit 需要 prepared acceptance');
  }
  const manifest = acceptance.manifest;
  const transaction = acceptance.transaction;
  const slug = txnSlug(transaction.transaction_id);
  assertContainedDir(joinPath(dir, TXN_ROOT), slug);
  const txnDir = joinPath(dir, TXN_ROOT, slug);

  // 重新读正式态做 CAS（只读；任何不符零修改）。
  const formal = readFormalState({ dir });

  // 1) keys 仍是冻结前像。
  if (formal.keysSha256 !== manifest.source_cas.archive_keys_sha256) {
    const e = new Error('归档 keys 已漂移，拒绝提交');
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }
  // 2) enc 逐 purpose 仍是冻结前像。
  for (const p of PURPOSES) {
    if (formal.encCiphertextSha[p] !== manifest.source_cas.enc_ciphertext_sha256[p]) {
      const e = new Error('归档 enc 已漂移，拒绝提交: ' + p);
      e.code = 'ERR_ERASURE_RECOVERY';
      throw e;
    }
  }
  // 3) pointer 仍是旧 pointer（old_pointer null 时正式 pointer 必须不存在）。
  if (transaction.old_pointer) {
    if (
      !formal.pointer ||
      formal.pointer.current_settlement_id !== transaction.old_pointer.current_settlement_id ||
      formal.pointer.current_commitment !== transaction.old_pointer.current_commitment
    ) {
      const e = new Error('归档 pointer 已漂移，拒绝提交');
      e.code = 'ERR_ERASURE_RECOVERY';
      throw e;
    }
  } else if (formal.pointer) {
    const e = new Error('不应存在的归档 pointer，拒绝提交');
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }
  // 4) 目标不可变 manifest 未被占用。
  const targetManifest = joinPath(dir, SETTLEMENTS_DIR, manifest.settlement_id + '.json');
  if (fs.existsSync(targetManifest)) {
    const e = new Error('目标 manifest 已被占用，拒绝覆盖');
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }
  // 5) 全量 stage 验封（磁盘 transaction 逐字一致 + 白名单 + keys/manifest + reseed 实际验封）。
  verifyPreparedStages({ dir, protector, txnDir, acceptance, planBody, formal });

  // 原子翻转 prepared → committing（tmp→fsync→rename→父目录 fsync），不原地截断唯一身份。
  const committing = JSON.parse(JSON.stringify(transaction));
  committing.phase = 'committing';
  committing.updated_at = at;
  B.ArchiveTransactionJsonSchema.parse(committing);
  writeFileAtomicFsync(joinPath(txnDir, TXN_JSON), JSON.stringify(committing, null, 2));
  fsyncDir(txnDir);

  // 重新验收得到 committing acceptance（WeakSet 登记）。
  const committingAcceptance = B.acceptArchiveSettlement({ transaction: committing, manifest, planBody });

  return { phase: 'committing', acceptance: committingAcceptance, transaction: committing, manifest, txnDir };
}

/* ------------------------------------------------------------------ *
 * commit-forward
 * ------------------------------------------------------------------ */

/** 正式 enc 当前 ciphertext sha 必须是冻结前像或目标后像，否则第三方状态 recovery。 */
function assertEncSourceOrTarget(formalShaValue, sourceSha, targetSha, purpose) {
  if (formalShaValue === targetSha) return 'target';
  if (formalShaValue === sourceSha) return 'source'; // 仍是前像，可继续 rename
  const e = new Error('归档正式 enc 处于第三方状态: ' + purpose);
  e.code = 'ERR_ERASURE_RECOVERY';
  throw e;
}

/**
 * rename 前对 enc stage 做完整绑定 + 用新 DEK 实际验封并比对过滤后明文。
 */
function verifyEncStage(input) {
  const { dir, protector, txnDir, purpose, manifest, planBody, formal } = input;
  const stageText = fs.readFileSync(joinPath(txnDir, encStageName(purpose)), 'utf8');
  // 严格 Schema 解析（拒绝未知字段/缺字段/非法 alg，损坏 stage 不得进入 committing）。
  const stageEnc = B.ArchiveEncEnvelopeSchema.parse(JSON.parse(stageText));

  // 绑定冻结 action（key_id）。
  const action = manifest.actions.find((ac) => ac.purpose === purpose);
  if (!action || action.new_key_id !== stageEnc.key_id) {
    throw new Error('enc stage key_id 未绑定冻结 action: ' + purpose);
  }
  const ctSha = sha256Buf(Buffer.from(stageEnc.ciphertext, 'base64'));
  if (ctSha !== action.new_ciphertext_sha256) {
    throw new Error('enc stage ciphertext sha 漂移: ' + purpose);
  }

  // 从 keys stage 取新 active DEK，实际验封。
  const keysStage = JSON.parse(fs.readFileSync(joinPath(txnDir, KEYS_STAGE), 'utf8'));
  B.ArchiveKeysV2DocSchema.parse(keysStage);
  const newActive = keysStage.entries.find((e) => e.purpose === purpose && e.status === 'active');
  if (!newActive || newActive.key_id !== stageEnc.key_id) {
    throw new Error('keys stage 缺少与 enc stage 匹配的新 active DEK: ' + purpose);
  }
  const aad = Legacy.aadFor(newActive.activation_id, purpose);
  const dek = protector.unprotectBuffer(newActive.wrapped_dek, aad);
  let stagePlain;
  try {
    stagePlain = gcmDecrypt(dek, { iv: stageEnc.iv, tag: stageEnc.tag, ct: stageEnc.ciphertext }, aad);
  } catch (e) {
    throw new Error('enc stage 无法用新 DEK 验封（iv/tag/key 被篡改）: ' + purpose);
  }

  // 比对：从正式旧 enc 重新开封并过滤，必须与 stage 明文逐字节一致。
  const expected = rederiveAfterForPurpose({ formal, protector, planBody, txnDir, purpose });
  if (!stagePlain.equals(expected)) {
    throw new Error('enc stage 明文与冻结过滤结果不一致: ' + purpose);
  }
}

/* -------- 目的局部重导（commit-forward 中其它 purpose 可能已切换） -------- */

function removedSetFromPlan(archivePlan) {
  const s = new Set();
  for (const pe of archivePlan) for (const id of pe.removed_event_ids || []) s.add(id);
  return s;
}

function filterInlineEvents(events, removedSet) {
  const kept = events.filter((ev) => !removedSet.has(ev[INLINE_ID]));
  return { kept, removed: events.length - kept.length };
}

function filterProvEntries(entries, removedSet, inlineKeptIds, expectedRemoved) {
  const kept = entries.filter((en) => !removedSet.has(en.target_event_id));
  const targetingRemoved = entries.filter((en) => removedSet.has(en.target_event_id));
  const n = entries.length - kept.length;
  if (expectedRemoved != null && n !== expectedRemoved) {
    throw new Error('溯源实际过滤条目数与冻结 removed_provenance_refs 不符');
  }
  if (n !== targetingRemoved.length) {
    throw new Error('溯源 removed 集合与待删内联事件引用不一致');
  }
  if (inlineKeptIds) {
    for (const en of kept) {
      if (!inlineKeptIds.has(en.target_event_id)) {
        throw new Error('过滤后溯源条目指向已删除内联事件（双过滤器不同步）');
      }
    }
  }
  return { kept, removed: n };
}

/** 找 keys stage（优先）或正式 keys v2 中某 purpose 的唯一 active entry。 */
function findNewActiveEntry({ formal, txnDir, purpose }) {
  let doc = null;
  const stageKeys = txnDir ? joinPath(txnDir, KEYS_STAGE) : null;
  if (stageKeys && fs.existsSync(stageKeys)) {
    doc = JSON.parse(fs.readFileSync(stageKeys, 'utf8'));
  } else {
    doc = formal.keysDoc;
  }
  if (!doc || doc.version !== 2 || !Array.isArray(doc.entries)) {
    throw new Error('新 active entry 需要 keys v2');
  }
  const act = doc.entries.filter((e) => e.purpose === purpose && e.status === 'active');
  if (act.length !== 1) throw new Error('keys v2 中 purpose active entry 不唯一: ' + purpose);
  return act[0];
}

/** 解析内联（P0）保留事件 id 集合：P0 仍 source 则开封过滤；已 target 则用新 DEK 开封。 */
function resolveInlineKeptIds({ formal, protector, txnDir, planBody }) {
  const archivePlan = planBody.archive_plan || [];
  const removedSet = removedSetFromPlan(archivePlan);
  const pe0 = archivePlan.find((x) => x.purpose === PURPOSE_INLINE);
  if (!pe0) throw new Error('archive_plan 缺 inline purpose');
  const cur = formal.encCiphertextSha[PURPOSE_INLINE];

  if (pe0.action === 'none') {
    const plain = openPurpose(protector, PURPOSE_INLINE, formal.enc[PURPOSE_INLINE], formal.keysDoc);
    return new Set(parseInlineLedger(plain)[INLINE_DATA_KEY].map((e) => e[INLINE_ID]));
  }
  if (pe0.action === 'revoke_whole') return null;

  // reseed_filtered
  if (cur === pe0.old_ciphertext_sha256) {
    const plain = openPurpose(protector, PURPOSE_INLINE, formal.enc[PURPOSE_INLINE], formal.keysDoc);
    const { kept } = filterInlineEvents(parseInlineLedger(plain)[INLINE_DATA_KEY], removedSet);
    return new Set(kept.map((e) => e[INLINE_ID]));
  }
  // P0 已切换为 target：用新 active entry 开封（已是过滤后内容）。
  const newEntry = findNewActiveEntry({ formal, txnDir, purpose: PURPOSE_INLINE });
  const plain = openWithEntry(protector, PURPOSE_INLINE, formal.enc[PURPOSE_INLINE], newEntry);
  const doc = parseInlineLedger(plain);
  const ids = new Set(doc[INLINE_DATA_KEY].map((e) => e[INLINE_ID]));
  for (const id of ids) {
    if (removedSet.has(id)) throw new Error('目标 P0 仍含待删事件');
  }
  return ids;
}

/**
 * 目的局部重导：仅重算指定 purpose 的期望 after。
 * 被验证 purpose 的正式 enc 必须仍是 source（门已确认）；其它 purpose 可能已 target。
 */
function rederiveAfterForPurpose({ formal, protector, planBody, txnDir, purpose }) {
  const archivePlan = planBody.archive_plan || [];
  const removedSet = removedSetFromPlan(archivePlan);
  const pe = archivePlan.find((x) => x.purpose === purpose);
  if (!pe) throw new Error('archive_plan 缺 purpose: ' + purpose);

  if (formal.encCiphertextSha[purpose] !== pe.old_ciphertext_sha256) {
    const e = new Error('重导时正式 enc 已非冻结前像: ' + purpose);
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }

  if (purpose === PURPOSE_INLINE) {
    const oldPlain = openPurpose(protector, purpose, formal.enc[purpose], formal.keysDoc);
    const oldDoc = parseInlineLedger(oldPlain);
    const { kept } = filterInlineEvents(oldDoc[INLINE_DATA_KEY], removedSet);
    return Buffer.from(JSON.stringify({ ...oldDoc, [INLINE_DATA_KEY]: kept }), 'utf8');
  }

  const oldProvPlain = openPurpose(protector, purpose, formal.enc[purpose], formal.keysDoc);
  const oldProvDoc = parseProvenanceBody(oldProvPlain);
  const inlineKeptIds = resolveInlineKeptIds({ formal, protector, txnDir, planBody });
  const { kept } = filterProvEntries(
    oldProvDoc[PROV_ENTRIES_KEY],
    removedSet,
    inlineKeptIds,
    pe.removed_provenance_refs,
  );
  return Buffer.from(JSON.stringify({ ...oldProvDoc, [PROV_ENTRIES_KEY]: kept }), 'utf8');
}

/** 观察正式态（结合 acceptance 判定 manifest/pointer/txn 收敛）。 */
function observeFormal(dir, acceptance) {
  const manifest = acceptance.manifest;
  const txn = acceptance.transaction;
  const out = {
    enc_ciphertext: {},
    archive_keys: null,
    manifest_written: false,
    pointer_switched: false,
    txn_cleaned: false,
  };
  const keysPath = joinPath(dir, KEYS_FILE);
  out.archive_keys = fs.existsSync(keysPath) ? sha256File(keysPath) : null;
  for (const p of PURPOSES) {
    const encPath = joinPath(dir, ENC_FILE[p]);
    if (!fs.existsSync(encPath)) {
      out.enc_ciphertext[p] = null;
      continue;
    }
    const obj = JSON.parse(fs.readFileSync(encPath, 'utf8'));
    out.enc_ciphertext[p] = sha256Buf(Buffer.from(obj.ciphertext, 'base64'));
  }
  // manifest 物化（不可变文件存在且承诺匹配）。
  const mf = joinPath(dir, SETTLEMENTS_DIR, manifest.settlement_id + '.json');
  if (fs.existsSync(mf)) {
    const existing = JSON.parse(fs.readFileSync(mf, 'utf8'));
    if (B.computeSettlementManifestCommitment(existing) === B.computeSettlementManifestCommitment(manifest)) {
      out.manifest_written = true;
    }
  }
  // pointer 切换。
  const pp = joinPath(dir, POINTER_FILE);
  if (fs.existsSync(pp)) {
    const cur = JSON.parse(fs.readFileSync(pp, 'utf8'));
    if (
      cur.current_settlement_id === manifest.settlement_id &&
      cur.current_commitment === B.computeSettlementManifestCommitment(manifest)
    ) {
      out.pointer_switched = true;
    }
  }
  // txn 目录清理。
  const slug = txnSlug(txn.transaction_id);
  if (!fs.existsSync(joinPath(dir, TXN_ROOT, slug))) out.txn_cleaned = true;
  return out;
}

/** 执行单个 forward step（txnDir 由 acceptance 直接锚定，不运行时扫描）。 */
function applyStep(dir, step, txnDir) {
  const v = step.split(':');
  const kind = v[0];

  if (kind === 'rename_enc') {
    const p = v.slice(1).join(':');
    const stage = joinPath(txnDir, encStageName(p));
    const target = joinPath(dir, ENC_FILE[p]);
    renameWithRetry(stage, target);
    fsyncDir(dir);
    return;
  }
  if (kind === 'rename_keys') {
    renameWithRetry(joinPath(txnDir, KEYS_STAGE), joinPath(dir, KEYS_FILE));
    fsyncDir(dir);
    return;
  }
  if (kind === 'write_manifest') {
    const manifestStage = joinPath(txnDir, MANIFEST_STAGE);
    const manifest = JSON.parse(fs.readFileSync(manifestStage, 'utf8'));
    const targetDir = joinPath(dir, SETTLEMENTS_DIR);
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
    const target = joinPath(targetDir, manifest.settlement_id + '.json');
    if (fs.existsSync(target)) {
      const existing = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (B.computeSettlementManifestCommitment(existing) !== B.computeSettlementManifestCommitment(manifest)) {
        const e = new Error('不可变 manifest 已被不同内容占用');
        e.code = 'ERR_ARCHIVE_SETTLEMENT';
        throw e;
      }
      fs.unlinkSync(manifestStage); // 已存在且同承诺，幂等收敛 stage
      fsyncDir(txnDir);
      return;
    }
    renameWithRetry(manifestStage, target);
    fsyncDir(targetDir);
    fsyncDir(dir);
    return;
  }
  if (kind === 'switch_pointer') {
    // manifest 已在 write_manifest 阶段物化为正式不可变文件，从正式态读取。
    const txn = JSON.parse(fs.readFileSync(joinPath(txnDir, TXN_JSON), 'utf8'));
    const formalManifest = joinPath(dir, SETTLEMENTS_DIR, txn.settlement_id + '.json');
    const manifest = JSON.parse(fs.readFileSync(formalManifest, 'utf8'));
    const pointer = {
      schema: 'gp-archive-settlement-current-v1',
      current_settlement_id: manifest.settlement_id,
      current_commitment: B.computeSettlementManifestCommitment(manifest),
      previous_settlement_id: manifest.previous_settlement_id,
      previous_settlement_commitment: manifest.previous_settlement_commitment,
      updated_at: manifest.updated_at,
    };
    writeFileAtomicFsync(joinPath(dir, POINTER_FILE), JSON.stringify(pointer, null, 2));
    fsyncDir(dir);
    return;
  }
  if (kind === 'cleanup_txn') {
    cleanupTxn(dir, txnDir);
    return;
  }
  throw new Error('未知归档 forward step: ' + step);
}

/**
 * cleanup：pointer 切换后，删 stage → 原子改名 .discard → 删 transaction.json → rmdir。
 */
function cleanupTxn(dir, txnDir) {
  const root = joinPath(dir, TXN_ROOT);
  const base = path.basename(txnDir);

  // 1) 删除 stage（保留 transaction.json 作为身份）。
  for (const f of fs.readdirSync(txnDir)) {
    if (f === TXN_JSON) continue;
    fs.unlinkSync(joinPath(txnDir, f));
  }
  fsyncDir(txnDir);

  // 2) 原子改名 .discard（身份仍在内部 transaction.json）。
  const discard = joinPath(root, discardName(base));
  if (fs.existsSync(discard)) {
    const e = new Error('discard 目录已存在: ' + base);
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }
  renameWithRetry(txnDir, discard);
  fsyncDir(root);

  // 3) 删除 transaction.json（最后身份）。
  fs.unlinkSync(joinPath(discard, TXN_JSON));
  fsyncDir(root);

  // 4) rmdir discard。
  fs.rmdirSync(discard);
  fsyncDir(root);
}

/**
 * commit-forward 主循环。
 * @param {object} input {dir, protector, planBody, acceptance}
 */
function commitArchiveSettlement(input) {
  const { dir, protector, planBody, acceptance } = input;
  if (!acceptance || (acceptance.transaction.phase !== 'committing' && acceptance.transaction.phase !== 'committed')) {
    throw new Error('commitArchiveSettlement 需要 committing/committed acceptance');
  }
  // txn 目录直接由 acceptance 的 transaction_id 锚定（不运行时扫描“唯一目录”）。
  assertContainedDir(joinPath(dir, TXN_ROOT), txnSlug(acceptance.transaction.transaction_id));
  const txnDir = txnDirFor(dir, acceptance.transaction);
  let guard = 0;
  for (;;) {
    guard++;
    if (guard > 200) throw new Error('归档 commit-forward 步数异常');
    const formal = readFormalState({ dir });
    const observed = observeFormal(dir, acceptance);
    const steps = B.nextArchiveForwardSteps(acceptance, observed);
    if (!steps.length) return { committed: true };
    const step = steps[0];

    // 替换前的第三方状态门 + stage 完整绑定。
    const v = step.split(':');
    if (v[0] === 'rename_enc') {
      const p = v.slice(1).join(':');
      const src = manifestSource(acceptance.manifest, p);
      const tgt = acceptance.transaction.formal_sha.enc_ciphertext[p];
      const encState = assertEncSourceOrTarget(observed.enc_ciphertext[p], src, tgt, p);
      if (encState === 'source') {
        verifyEncStage({ dir, protector, txnDir, purpose: p, manifest: acceptance.manifest, planBody, formal });
      }
    } else if (v[0] === 'rename_keys') {
      const src = acceptance.manifest.source_cas.archive_keys_sha256;
      const tgt = acceptance.transaction.formal_sha.archive_keys;
      if (observed.archive_keys !== tgt && observed.archive_keys !== src) {
        const e = new Error('归档正式 keys 处于第三方状态');
        e.code = 'ERR_ERASURE_RECOVERY';
        throw e;
      }
      if (observed.archive_keys === src) {
        const keysStagePath = joinPath(txnDir, KEYS_STAGE);
        const keysStage = JSON.parse(fs.readFileSync(keysStagePath, 'utf8'));
        B.ArchiveKeysV2DocSchema.parse(keysStage);
        if (sha256File(keysStagePath) !== tgt) {
          throw new Error('keys stage sha 漂移');
        }
      }
    } else if (v[0] === 'write_manifest') {
      const target = joinPath(dir, SETTLEMENTS_DIR, acceptance.manifest.settlement_id + '.json');
      if (fs.existsSync(target)) {
        const existing = JSON.parse(fs.readFileSync(target, 'utf8'));
        if (B.computeSettlementManifestCommitment(existing) !== B.computeSettlementManifestCommitment(acceptance.manifest)) {
          const e = new Error('目标 manifest 已被不同内容占用');
          e.code = 'ERR_ARCHIVE_SETTLEMENT';
          throw e;
        }
      }
    } else if (v[0] === 'switch_pointer') {
      const pointerPath = joinPath(dir, POINTER_FILE);
      if (fs.existsSync(pointerPath)) {
        const cur = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
        const anchorsNew = cur.current_settlement_id === acceptance.manifest.settlement_id;
        const anchorsOld =
          acceptance.transaction.old_pointer &&
          cur.current_settlement_id === acceptance.transaction.old_pointer.current_settlement_id &&
          cur.current_commitment === acceptance.transaction.old_pointer.current_commitment;
        if (!anchorsNew && !anchorsOld) {
          const e = new Error('归档 pointer 处于第三方状态');
          e.code = 'ERR_ERASURE_RECOVERY';
          throw e;
        }
      } else if (acceptance.transaction.old_pointer) {
        const e = new Error('旧 pointer 缺失，拒绝提交');
        e.code = 'ERR_ERASURE_RECOVERY';
        throw e;
      }
    }

    applyStep(dir, step, txnDir);
  }
}

function manifestSource(manifest, purpose) {
  return manifest.source_cas.enc_ciphertext_sha256[purpose];
}

/* ------------------------------------------------------------------ *
 * recover（只读全解析前置；多事务/未知文件/跨请求零修改拒绝）
 * ------------------------------------------------------------------ */

/** 收敛一个 .discard 目录（标记即授权，删除全部内容后 rmdir）。 */
function finishDiscard(root, name) {
  assertContainedDir(root, name);
  const d = joinPath(root, name);
  for (const f of fs.readdirSync(d)) {
    fs.unlinkSync(joinPath(d, f));
  }
  fsyncDir(root);
  fs.rmdirSync(d);
  fsyncDir(root);
}

/**
 * 非空 .discard 的完整授权身份：必须是已进入 commit-forward 清理阶段的尾态
 * （pointer 已切换、不可变 manifest 已落位）。逐项核对：
 *  - request / credential / execution_plan_commitment 与权威 PlanBody 一致；
 *  - transaction phase ∈ {committing, committed}（prepared→discard 不是合法窗口）；
 *  - 正式 pointer 在场并逐字锚定 dtxn.new_pointer；
 *  - 目标不可变 manifest 在场且承诺匹配。
 * 任一不符零修改拒绝：旧计划/未提交/伪造尾态不得被当前计划删除。
 */
function assertDiscardCleanupIdentity({ dir, planBody, dtxn, name }) {
  const fail = (m) => {
    const e = new Error('.discard 授权身份不成立，零修改拒绝: ' + m + ' (' + name + ')');
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  };
  if (dtxn.erasure_request_id !== planBody.erasure_request_id) fail('request 不符');
  if (dtxn.erasure_credential_id !== planBody.erasure_credential_id) fail('credential 不符');
  if (dtxn.execution_plan_commitment !== planBody.execution_plan_commitment) {
    fail('execution commitment 不符');
  }
  if (dtxn.phase !== 'committing' && dtxn.phase !== 'committed') {
    fail('phase 未进入 commit-forward');
  }

  // 正式 pointer 必须在场并逐字锚定 dtxn.new_pointer。
  const pointerPath = joinPath(dir, POINTER_FILE);
  if (!fs.existsSync(pointerPath)) fail('正式 pointer 缺失');
  let pointerDoc;
  try {
    pointerDoc = B.ArchiveSettlementCurrentPointerSchema.parse(
      JSON.parse(fs.readFileSync(pointerPath, 'utf8')),
    );
  } catch (e) {
    fail('正式 pointer 损坏');
  }
  const np = dtxn.new_pointer;
  if (
    pointerDoc.current_settlement_id !== np.current_settlement_id ||
    pointerDoc.current_commitment !== np.current_commitment ||
    pointerDoc.previous_settlement_id !== np.previous_settlement_id ||
    pointerDoc.previous_settlement_commitment !== np.previous_settlement_commitment
  ) {
    fail('正式 pointer 未逐字锚定 new_pointer');
  }

  // 目标不可变 manifest 必须在场且承诺匹配。
  const manifestPath = joinPath(dir, SETTLEMENTS_DIR, dtxn.settlement_id + '.json');
  if (!fs.existsSync(manifestPath)) fail('目标 manifest 缺失');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    fail('目标 manifest 损坏');
  }
  if (B.computeSettlementManifestCommitment(manifest) !== np.current_commitment) {
    fail('目标 manifest 承诺不匹配');
  }
}

/** txn 目录内部文件白名单（固定集合）。 */
function txnInnerWhitelist() {
  return new Set(
    [TXN_JSON, KEYS_STAGE, MANIFEST_STAGE].concat(PURPOSES.map(encStageName)),
  );
}

/**
 * 崩溃恢复。先完整只读解析全部目录，发现多事务/未知文件/跨请求/身份冲突时
 * 在任何清理/forward 之前零修改拒绝；只有读完全部且单事务成立后才执行写。
 * @returns {{recovered:object[], prepared:object[], discarded:string[]}}
 */
function recoverArchiveSettlements(input) {
  const { dir, protector } = input;
  // 入口首先经唯一权威验证器：严格 Schema + execution commitment 重算一致。
  // discard-only 路径不经过 acceptArchiveSettlement，故必须在此封死伪 PlanBody。
  const planBody = B.assertErasurePlanBodyCommitment(input.planBody);
  const requestId = planBody.erasure_request_id;
  const root = joinPath(dir, TXN_ROOT);
  const recovered = [];
  const prepared = [];
  const discarded = [];
  if (!fs.existsSync(root)) return { recovered, prepared, discarded };

  // ---- 只读分类（不写）----
  const discardNames = [];
  const emptyDirs = [];
  const txns = [];
  const allowed = txnInnerWhitelist();

  for (const name of fs.readdirSync(root)) {
    const full = joinPath(root, name);
    // containment：lstat 拒绝 symlink/junction，realpath 确认真实父目录即 root。
    assertContainedDir(root, name);

    if (name.endsWith(DISCARD_SUFFIX)) {
      const discardFull = joinPath(root, name);
      const innerD = fs.readdirSync(discardFull);
      // 空 .discard：transaction 身份已删后的合法尾态，仅 rmdir。
      if (innerD.length === 0) {
        discardNames.push(name);
        continue;
      }
      // 非空 .discard：只能恰含严格合法的 transaction.json。
      if (innerD.length !== 1 || innerD[0] !== TXN_JSON) {
        const e = new Error('.discard 目录含未知文件，零修改拒绝: ' + name);
        e.code = 'ERR_ERASURE_RECOVERY';
        throw e;
      }
      let dtxn;
      try {
        dtxn = B.ArchiveTransactionJsonSchema.parse(
          JSON.parse(fs.readFileSync(joinPath(discardFull, TXN_JSON), 'utf8')),
        );
      } catch (e) {
        const ee = new Error('.discard transaction 损坏: ' + name);
        ee.code = 'ERR_ERASURE_RECOVERY';
        throw ee;
      }
      // 目录 slug ↔ transaction_id，再核对完整 PlanBody 身份与已提交事实。
      if (name !== discardName(txnSlug(dtxn.transaction_id))) {
        const e = new Error('.discard slug 与 transaction_id 不符: ' + name);
        e.code = 'ERR_ERASURE_RECOVERY';
        throw e;
      }
      assertDiscardCleanupIdentity({ dir, planBody, dtxn, name });
      discardNames.push(name);
      continue;
    }

    const inner = fs.readdirSync(full);
    // 内部文件白名单。
    for (const f of inner) {
      if (!allowed.has(f)) {
        const e = new Error('归档事务目录存在未知文件: ' + f);
        e.code = 'ERR_ERASURE_RECOVERY';
        throw e;
      }
    }

    const txnJson = joinPath(full, TXN_JSON);
    if (!fs.existsSync(txnJson)) {
      if (inner.length === 0) {
        emptyDirs.push(name);
        continue;
      }
      const e = new Error('归档事务目录非空但缺少 transaction.json: ' + name);
      e.code = 'ERR_ERASURE_RECOVERY';
      throw e;
    }

    // 严格解析 transaction。
    let transaction;
    try {
      transaction = B.ArchiveTransactionJsonSchema.parse(
        JSON.parse(fs.readFileSync(txnJson, 'utf8')),
      );
    } catch (e) {
      const ee = new Error('归档 transaction 损坏: ' + name);
      ee.code = 'ERR_ERASURE_RECOVERY';
      throw ee;
    }

    // slug ↔ transaction_id 双向绑定。
    if (txnSlug(transaction.transaction_id) !== name) {
      const e = new Error('事务目录 slug 与 transaction_id 不符: ' + name);
      e.code = 'ERR_ERASURE_RECOVERY';
      throw e;
    }
    // 跨请求零修改拒绝。
    if (transaction.erasure_request_id !== requestId) {
      const e = new Error('归档事务属于另一擦除请求: ' + transaction.transaction_id);
      e.code = 'ERR_ERASURE_RECOVERY';
      throw e;
    }

    // manifest（正式优先，否则 stage）。
    const formalManifestPath = joinPath(dir, SETTLEMENTS_DIR, transaction.settlement_id + '.json');
    let manifest;
    if (fs.existsSync(formalManifestPath)) {
      manifest = JSON.parse(fs.readFileSync(formalManifestPath, 'utf8'));
    } else {
      const stageManifest = joinPath(full, MANIFEST_STAGE);
      if (!fs.existsSync(stageManifest)) {
        const e = new Error('归档事务缺少 manifest（正式/stage 均无）: ' + name);
        e.code = 'ERR_ERASURE_RECOVERY';
        throw e;
      }
      manifest = JSON.parse(fs.readFileSync(stageManifest, 'utf8'));
    }

    const acceptance = B.acceptArchiveSettlement({ transaction, manifest, planBody });
    txns.push({ name, transaction, manifest, acceptance });
  }

  // 单笔事务冻结：活动事务至多一笔；多事务零修改拒绝（不猜测）。
  if (txns.length > 1) {
    const e = new Error('存在多笔归档事务（' + txns.length + '），拒绝猜测，零修改');
    e.code = 'ERR_ERASURE_RECOVERY';
    throw e;
  }

  // ---- 只读全解析通过后才执行写 ----
  for (const name of discardNames) {
    finishDiscard(root, name);
    discarded.push(name);
  }
  for (const name of emptyDirs) {
    fs.rmdirSync(joinPath(root, name));
    fsyncDir(root);
    discarded.push(name);
  }

  if (txns.length === 1) {
    const t = txns[0];
    if (t.transaction.phase === 'prepared') {
      // prepared 绝不自动 forward，仅列出交协调器决定（begin 或 abort）。
      prepared.push({ transactionId: t.transaction.transaction_id, settlementId: t.transaction.settlement_id });
    } else {
      commitArchiveSettlement({ dir, protector, planBody, acceptance: t.acceptance });
      recovered.push({ transactionId: t.transaction.transaction_id, settlementId: t.transaction.settlement_id });
    }
  }

  return { recovered, prepared, discarded };
}

/**
 * 活体权威链核验（hardening-3 P0-2）：从磁盘重新读 pointer / 全部 manifest / keys v2 /
 * 两份 enc，并调用 kernel 冻结的 `verifyArchiveSettlementChain` 逐跳重算状态向量。
 *
 * 为什么放在这里而不是协调器：settlement 链的语义（哈希域=解码后 ciphertext 字节、
 * previous id/commitment 成对、action 三态、keys v2 current 指向）全部由 D3b-3 冻结在
 * kernel 里；协调器再手写一份不完整的比对，迟早会漏项（上一版就漏了 keys v2 状态、
 * manifest 承诺与凭证绑定）。这里是唯一复用点。
 *
 * @param {object} input {dir, activationId, receiptArchive}
 *   receiptArchive 来自 ActivationReceipt.archive（{legacy_inline:{key_id,ciphertext_sha256},
 *   provenance:{...}}）——它是链的起点，没有它就无法证明"从激活那一刻到现在没有被绕过"。
 * @returns {{ok:true, pointer:object, keysCurrent:object}} | {ok:false, mismatch:string, reason?:string}
 */
function verifySettlementChainFromDisk(input) {
  const { dir, activationId, receiptArchive } = input;
  let formal;
  try {
    formal = readFormalState({ dir });
  } catch (e) {
    return { ok: false, mismatch: 'formal_unreadable', reason: String(e.message) };
  }
  // 无 settlement（pointer 不存在）：库处于"激活后未结算"态——权威态就是
  // ActivationReceipt.archive 本身。核 receipt 的 key_id/ciphertext_sha256 与
  // 当前 keys/enc 逐字相符，通过即返回（无链可走）。
  if (!formal.pointer || typeof formal.pointer.current_settlement_id !== 'string') {
    if (!receiptArchive) {
      return { ok: false, mismatch: 'receipt_missing', reason: '无 pointer 且无 receipt：无可信起点' };
    }
    for (const purpose of PURPOSES) {
      const ref = purpose === PURPOSE_INLINE ? receiptArchive.legacy_inline : receiptArchive.provenance;
      let entry;
      try {
        entry = findCurrentEntry(formal.keysDoc, purpose);
      } catch (e) {
        return { ok: false, mismatch: 'keys_current_unreadable', reason: purpose + ':' + e.message };
      }
      if (!entry || entry.activation_id !== activationId
        || entry.key_id !== ref.key_id || entry.status === 'key_revoked') {
        return { ok: false, mismatch: 'keys_receipt_mismatch', reason: purpose };
      }
      if (formal.encCiphertextSha[purpose] !== ref.ciphertext_sha256) {
        return { ok: false, mismatch: 'enc_receipt_mismatch', reason: purpose };
      }
    }
    return {
      ok: true,
      pointer: null,
      keysCurrent: Object.fromEntries(PURPOSES.map((p) => {
        const e = findCurrentEntry(formal.keysDoc, p);
        return [p, { key_id: e.key_id, status: e.status === 'key_revoked' ? 'key_revoked' : 'active' }];
      })),
      encCiphertextSha: formal.encCiphertextSha,
      keysSha256: formal.keysSha256,
    };
  }
  // 全部 manifest（按 id 寻址）
  const manifestsDir = path.join(dir, SETTLEMENTS_DIR);
  const manifestsById = {};
  if (fs.existsSync(manifestsDir)) {
    for (const name of fs.readdirSync(manifestsDir)) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      try {
        manifestsById[id] = B.ArchiveSettlementManifestSchema.parse(
          JSON.parse(fs.readFileSync(path.join(manifestsDir, name), 'utf8')),
        );
      } catch (e) {
        return { ok: false, mismatch: 'manifest_unparsable', reason: id + ':' + e.message };
      }
    }
  }
  // keys v2 current：逐 purpose 解析当前条目（active / key_revoked）
  const keysCurrent = {};
  for (const purpose of PURPOSES) {
    let entry;
    try {
      entry = findCurrentEntry(formal.keysDoc, purpose);
    } catch (e) {
      return { ok: false, mismatch: 'keys_current_unreadable', reason: purpose + ':' + e.message };
    }
    if (!entry || entry.activation_id !== activationId) {
      return { ok: false, mismatch: 'keys_activation_mismatch', reason: purpose };
    }
    keysCurrent[purpose] = {
      key_id: entry.key_id,
      status: entry.status === 'key_revoked' ? 'key_revoked' : 'active',
    };
  }
  // 链起点（hardening-4 P0-2）：**只认 ActivationReceipt.archive**。
  // 上一版在 receipt 与根 manifest 前像不符时，用根 manifest 自己记录的
  // old_key_id/old_ciphertext_sha256 构造起点再验同一条链——那等于让一套被整体替换
  // 但内部自洽的 root manifest + keys + enc 成为自己的信任根，ActivationReceipt 的
  // 不可绕过价值被取消。现在必须逐字命中：命中才验链，不命中 fail-closed。
  // （staging→formal 的重密封差异若真实存在，需要独立、不可变的桥接凭证，不是本片权限。）
  // 根 manifest = 链的**最老**一跳（walkSettlementChain 内部已 reverse，
  // [0] = 最老一跳；上一版曾误取 [length-1]，第二次擦除后 receipt 对不上新前像）。
  let chain0 = null;
  try {
    chain0 = B.walkSettlementChain({
      pointer: formal.pointer, manifestsById, expectedActivationId: activationId,
    });
  } catch (e) {
    return { ok: false, mismatch: 'chain_unwalkable', reason: String(e.message) };
  }
  // walkSettlementChain 内部已 reverse：[0] = 根（最老一跳），[last] = 最新一跳
  const rootManifest0 = chain0.length > 0 ? chain0[0] : null;
  if (rootManifest0 && receiptArchive) {
    const rootActionByPurpose = new Map(rootManifest0.actions.map((a) => [a.purpose, a]));
    const receiptMatchesRoot = PURPOSES.every((p) => {
      const ref = p === PURPOSE_INLINE ? receiptArchive.legacy_inline : receiptArchive.provenance;
      const act = rootActionByPurpose.get(p);
      const preKeyId = act ? act.old_key_id : keysCurrent[p].key_id;
      const preSha = act ? act.old_ciphertext_sha256 : rootManifest0.source_cas.enc_ciphertext_sha256[p];
      return !!(ref && ref.key_id === preKeyId && ref.ciphertext_sha256 === preSha);
    });
    if (!receiptMatchesRoot) {
      return {
        ok: false,
        mismatch: 'receipt_not_anchored_to_root',
        reason: 'ActivationReceipt 与根 manifest 前像不符：拒绝以 manifest 自证（整链替换防护）',
      };
    }
  } else if (!receiptArchive) {
    return { ok: false, mismatch: 'receipt_missing', reason: '无 ActivationReceipt.archive 即无可信链起点' };
  }

  const result = B.verifyArchiveSettlementChain({
    receiptArchive,
    pointer: formal.pointer,
    manifestsById,
    expectedActivationId: activationId,
    keysCurrent,
    currentEncCiphertext: formal.encCiphertextSha,
  });
  if (!result.ok) {
    return { ok: false, mismatch: 'chain_mismatch', reason: result.mismatch };
  }
  return {
    ok: true,
    pointer: formal.pointer,
    keysCurrent,
    encCiphertextSha: formal.encCiphertextSha,
    keysSha256: formal.keysSha256,
  };
}

/**
 * 终态快照（hardening-3 P0-1）：把三组副本的"活体事实"打包成可封进哨兵的承诺块。
 * 收敛重启后 PlanBody 已吊销，这块承诺是唯一能让协调器**重新**核验副本的依据。
 */
function captureSettlementTerminalState(input) {
  const { dir, activationId, receiptArchive } = input;
  const chain = verifySettlementChainFromDisk({ dir, activationId, receiptArchive });
  if (!chain.ok) return null;
  const manifestsDir = path.join(dir, SETTLEMENTS_DIR);
  const pointerId = chain.pointer.current_settlement_id;
  const manifestFile = path.join(manifestsDir, pointerId + '.json');
  const manifestSha = fs.existsSync(manifestFile) ? Efs.sha256File(manifestFile) : null;
  return {
    settlement_id: pointerId,
    pointer_commitment: chain.pointer.current_commitment,
    manifest_sha256: manifestSha,
    keys_sha256: chain.keysSha256,
    keys_current: chain.keysCurrent,
    enc_ciphertext_sha256: chain.encCiphertextSha,
  };
}

module.exports = {
  SETTLEMENTS_DIR,
  verifySettlementChainFromDisk,
  captureSettlementTerminalState,
  POINTER_FILE,
  TXN_ROOT,
  ENC_FILE,
  DISCARD_SUFFIX,
  readFormalState,
  encCiphertextSha,
  prepareArchiveSettlement,
  beginArchiveCommit,
  commitArchiveSettlement,
  recoverArchiveSettlements,
};
