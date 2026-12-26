'use strict';
/**
 * D3a-3-4 启动激活决策树（设计 v0.2.2 §8/§9）。
 *
 * 新主进程启动、构造任何业务存储之前，必须先跑本模块；任一激活证据存在则激活 bootstrap
 * 独占，D2 bootstrap 不运行：
 *   1) ActivationFileTransaction.recover 先收敛 txn-activation（committing/committed 复用 stage
 *      续成，prepared 丢弃，孤儿 stage 清理），绝不触碰 persistent activation-journal.json；
 *   2) 无任何激活证据 → {action:'no_activation'}，交回普通/D2 启动路径；
 *   3) persistent journal=prepared → 维护态，不自动续跑、不开放业务写；
 *   4) journal=committed，或 journal 不在但 meta+Receipt 完整 → verifyActivationTriple 三证；
 *      通过后幂等删除 committed journal（删除前再核 id），删除失败保持维护态；
 *      journal 在/不在均可重新验证；二次启动无 journal 仍稳定 activated；
 *   5) 其余不一致（malformed journal、三证失败、恢复分叉）→ recovery_required，不猜数据源。
 *
 * 纯 FS + bundle 纯函数，不引 Electron、不删业务数据、不回写凭证；归档只验“存在”，
 * 不在启动路径解密（DEK 解封不属于启动验证）。
 */
const fs = require('fs');
const path = require('path');
const B = require('../../vendor/kernel-main.cjs');
const R = require('./activation-receipt.cjs');
const Archive = require('./legacy-event-archive.cjs');

function exists(dataDir, file) {
  return fs.existsSync(path.join(dataDir, file));
}

function readTripleLayers(dataDir) {
  const readWrap = (file, mustBeArray) => {
    const raw = fs.readFileSync(path.join(dataDir, file), 'utf8');
    const wrap = JSON.parse(raw);
    if (!wrap || wrap.version !== R.DATA_FILE_VERSION || wrap.data == null) {
      throw new Error(`${file} 不是 {version:2,data} 包装`);
    }
    if (mustBeArray) {
      if (!Array.isArray(wrap.data)) throw new Error(`${file}.data 不是数组`);
    } else if (typeof wrap.data !== 'object' || Array.isArray(wrap.data)) {
      throw new Error(`${file}.data 不是记录对象`);
    }
    return wrap;
  };
  const envelopesWrap = readWrap(B.ENVELOPES_FILE, true);
  const linksWrap = readWrap(B.LINKS_FILE, false);
  const bodiesWrap = readWrap(B.BODIES_FILE, false);
  const stubsWrap = readWrap(B.STUBS_FILE, false);
  return {
    envelopes: envelopesWrap.data,
    links: linksWrap.data,
    bodies: bodiesWrap.data,
    stubs: stubsWrap.data,
    triple_header_version:
      typeof envelopesWrap.ledger_format_version === 'number'
        ? envelopesWrap.ledger_format_version
        : null,
  };
}

/**
 * 启动激活决策。
 * @param {string} dataDir 数据目录（userData/growth-data）
 * @returns {{action:'no_activation'}
 *   | {action:'activation_prepared', activation_id:string}
 *   | {action:'activated', activation_id:string, route:string, boundary:object,
 *      head:{generation:number,next_event_seq:number}, journal_removed:boolean}
 *   | {action:'maintenance', reason:string, activation_id?:string, mismatches?:string[]}
 *   | {action:'recovery_required', mismatches:string[], activation_id?:string}}
 */
function bootstrapActivation(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) {
    return { action: 'recovery_required', mismatches: ['bootstrap_data_dir_invalid'] };
  }

  // ① persistent journal（只读；malformed 直接 recovery，不删）。
  //    注意 recover 续成时 persistent journal 是第 6 个收敛目标，会从 prepared 翻为
  //    committed，因此 recover 之后必须重新严格读盘（hardening P0-2），这里先 let。
  let journal = R.readPersistentJournal(dataDir);
  if (journal && journal.phase === 'malformed') {
    return { action: 'recovery_required', mismatches: ['journal_malformed'] };
  }

  // ② 先收敛 txn-activation（身份明确时带 expectedActivationId）
  let recovered;
  try {
    recovered = B.ActivationFileTransaction.recover(
      dataDir,
      journal && journal.activation_id ? { expectedActivationId: journal.activation_id } : {},
    );
  } catch (e) {
    return {
      action: 'recovery_required',
      mismatches: ['txn_recovery_failed:' + (e.code || 'unknown')],
      activation_id: journal ? journal.activation_id : undefined,
    };
  }

  // ②b recover 可能已续成 committing 事务（含把 persistent journal 从 prepared 收敛为
  //     committed；续成后 txn 目录可能已被清理，因此这里无条件重读 persistent journal）。
  //     后续证据判断/三证/删 journal 全部以刷新值为准。
  let activationId = journal && journal.activation_id ? journal.activation_id : null;
  if (recovered.committed.length > 0 && !activationId) {
    activationId = recovered.committed[0].activationId;
  }
  {
    const refreshed = R.readPersistentJournal(dataDir);
    if (refreshed && refreshed.phase === 'malformed') {
      return { action: 'recovery_required', mismatches: ['journal_malformed'] };
    }
    journal = refreshed && refreshed.phase !== 'absent' ? refreshed : null;
    if (recovered.committed.length > 0) {
      if (!journal || journal.phase !== 'committed'
        || (activationId && journal.activation_id !== activationId)) {
        // 事务已续成但 persistent journal 不是匹配的 committed（prepared/缺失/异主）：
        // 不自动重密封、不猜测，交恢复协调器。
        return {
          action: 'recovery_required',
          mismatches: ['txn_converged_journal_not_committed'],
          activation_id: activationId || undefined,
        };
      }
    }
  }

  // ③ 证据采集
  let metaWrap = null;
  let metaReadable = false;
  if (exists(dataDir, B.META_FILE)) {
    try {
      metaWrap = R.readStorageMetaWrap(dataDir);
      metaReadable = true;
    } catch (e) {
      metaReadable = false;
    }
  }
  const receiptExists = exists(dataDir, B.ACTIVATION_RECEIPT_FILE);
  const archivesPresent = {
    legacy: exists(dataDir, Archive.INLINE_ARCHIVE_FILE),
    provenance: exists(dataDir, Archive.PROVENANCE_ARCHIVE_FILE),
    keys: exists(dataDir, Archive.ARCHIVE_KEYS_FILE),
  };
  // 三证不只检查存在性（hardening P0-3）：齐备时采集原文，交由 kernel 做结构/密文哈希/
  // alg/key_id/keys 绑定核对（启动路径不解密）。读取失败传空串 → archives_integrity。
  let archiveFiles = null;
  if (archivesPresent.legacy && archivesPresent.provenance && archivesPresent.keys) {
    const readTextOrEmpty = (name) => {
      try {
        return fs.readFileSync(path.join(dataDir, name), 'utf8');
      } catch {
        return '';
      }
    };
    // D3b-3 v2（hardening-8 P0-1）：keys 升 v2 后，启动三证必须凭 current pointer +
    // 不可变 manifest 链复核现势密文。采集归档结算制品（v1 无这些文件，传 null 不影响 v1）；
    // v2 缺 pointer/manifest 时 kernel 严格 fail-closed。固定根名与 archive-settlement-store 对齐。
    const SETTLEMENT_POINTER_FILE = 'archive-settlement-current.json';
    const SETTLEMENTS_DIR = 'archive-settlements';
    let settlementPointer = null;
    if (fs.existsSync(path.join(dataDir, SETTLEMENT_POINTER_FILE))) {
      settlementPointer = readTextOrEmpty(SETTLEMENT_POINTER_FILE);
    }
    let settlementManifests = null;
    const settlementsDirPath = path.join(dataDir, SETTLEMENTS_DIR);
    if (fs.existsSync(settlementsDirPath)) {
      settlementManifests = {};
      let manifestNames = [];
      try {
        manifestNames = fs
          .readdirSync(settlementsDirPath)
          .filter((n) => n.endsWith('.json') && fs.statSync(path.join(settlementsDirPath, n)).isFile());
      } catch {
        manifestNames = [];
      }
      for (const name of manifestNames) {
        const id = name.slice(0, -'.json'.length);
        settlementManifests[id] = readTextOrEmpty(path.join(SETTLEMENTS_DIR, name));
      }
    }
    archiveFiles = {
      legacy: readTextOrEmpty(Archive.INLINE_ARCHIVE_FILE),
      provenance: readTextOrEmpty(Archive.PROVENANCE_ARCHIVE_FILE),
      keys: readTextOrEmpty(Archive.ARCHIVE_KEYS_FILE),
      settlementPointer,
      settlementManifests,
    };
  }
  const metaHasTripleClaim = !!(metaWrap && metaWrap.data && metaWrap.data.ledger_mode === 'triple_authoritative');
  const anyActivationEvidence =
    !!journal ||
    metaHasTripleClaim ||
    receiptExists ||
    archivesPresent.legacy ||
    archivesPresent.provenance ||
    archivesPresent.keys ||
    recovered.committed.length > 0;

  if (!anyActivationEvidence) {
    // 无激活现场：普通 legacy/shadow 启动（recover 可能仅清理了无主 prepared stage）
    return { action: 'no_activation', cleaned_orphan_stages: recovered.discardedPrepared.length };
  }

  // ④ prepared：维护态，绝不自动续跑
  if (journal && journal.phase === 'prepared') {
    return { action: 'activation_prepared', activation_id: journal.activation_id };
  }

  // ⑤ 进入三证验证（journal=committed，或 journal 已删但 meta/receipt 构成完整激活声明）
  if (!metaReadable || !metaWrap) {
    return {
      action: 'recovery_required',
      mismatches: ['meta_unreadable'],
      activation_id: journal ? journal.activation_id : undefined,
    };
  }
  const meta = metaWrap.data;

  let receiptEnvelope = null;
  if (receiptExists) {
    try {
      receiptEnvelope = JSON.parse(fs.readFileSync(path.join(dataDir, B.ACTIVATION_RECEIPT_FILE), 'utf8'));
    } catch {
      receiptEnvelope = null; // verifyActivationTriple 会给 receipt_missing
    }
  }

  let layers;
  try {
    layers = readTripleLayers(dataDir);
  } catch (e) {
    return {
      action: 'recovery_required',
      mismatches: ['layers_unreadable:' + (e.message || 'unknown')],
      activation_id: meta.activation_id || (journal ? journal.activation_id : undefined),
    };
  }

  const verifyInput = {
    meta: {
      ledger_mode: meta.ledger_mode ?? null,
      activation_id: meta.activation_id ?? null,
      activated_at: meta.activated_at ?? null,
      activation_generation_exclusive: meta.activation_generation_exclusive ?? null,
      activation_event_seq_exclusive: meta.activation_event_seq_exclusive ?? null,
      receipt_ref: meta.receipt_ref ?? null,
      ledger_format_version: meta.ledger_format_version ?? null,
      generation: meta.generation,
      nextEventSeq: meta.nextEventSeq,
    },
    receiptEnvelope,
    triple_header_version: layers.triple_header_version,
    layers: { envelopes: layers.envelopes, links: layers.links, bodies: layers.bodies, stubs: layers.stubs },
    inline_online: exists(dataDir, B.INLINE_LEDGER_FILE),
    journal: journal && journal.phase === 'committed'
      ? { phase: 'committed', activation_id: journal.activation_id }
      : null,
    archives_present: archivesPresent,
    archive_files: archiveFiles,
  };

  const result = B.verifyActivationTriple(verifyInput);
  if (!result.ok) {
    return {
      action: 'recovery_required',
      mismatches: result.mismatches,
      activation_id: meta.activation_id || (journal ? journal.activation_id : undefined),
    };
  }

  // ⑥ 三证通过：幂等删除 committed journal（过渡凭证），删除失败保持维护态
  let journalRemoved = false;
  if (journal && journal.phase === 'committed') {
    if (journal.activation_id !== meta.activation_id) {
      return { action: 'recovery_required', mismatches: ['journal_activation_id_mismatch'] };
    }
    try {
      journalRemoved = R.removePersistentJournal(dataDir);
    } catch {
      return {
        action: 'maintenance',
        reason: 'journal_delete_failed',
        activation_id: meta.activation_id,
        mismatches: [],
      };
    }
    if (!journalRemoved) {
      return { action: 'maintenance', reason: 'journal_delete_failed', activation_id: meta.activation_id };
    }
    // 删除后必须仍能凭 meta+Receipt+triple 验证为 activated
    const reVerify = B.verifyActivationTriple({ ...verifyInput, journal: null });
    if (!reVerify.ok) {
      return {
        action: 'recovery_required',
        mismatches: ['post_delete_verify_failed'].concat(reVerify.mismatches),
        activation_id: meta.activation_id,
      };
    }
  }

  const route = receiptEnvelope && receiptEnvelope.receipt ? receiptEnvelope.receipt.route : null;
  return {
    action: 'activated',
    activation_id: meta.activation_id,
    route,
    boundary: {
      activation_generation_exclusive: meta.activation_generation_exclusive,
      activation_event_seq_exclusive: meta.activation_event_seq_exclusive,
    },
    head: { generation: meta.generation, next_event_seq: meta.nextEventSeq },
    journal_removed: journalRemoved,
  };
}

module.exports = { bootstrapActivation };
