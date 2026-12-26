'use strict';
/**
 * D3a-3-4 唯一激活提交器（设计 v0.2.2 §3/§4/§5/§6/§9）。
 *
 * 把账本从 inline_with_validated_shadow 单事务切到 triple_authoritative（仅 Electron/file；
 * Web/Memory 由各自存储层返回 ERR_ACTIVATION_UNSUPPORTED_PLATFORM，本 CJS 不提供 Web 路径）。
 *
 * 固定顺序（commitActivation）：
 *  1. prepared activation journal 先落盘（activation_id 在 payload/stage/密封之前冻结，
 *     崩溃重跑复用盘上 id；committed 不重跑，交 bootstrap）；在此之前不写任何业务/源文件；
 *  2. ActivationFileTransaction.recover 收敛/丢弃上次崩溃事务（绝不重密封 stage 字节）；
 *  3. A/B 只读适配器构造 ActivationPayload（唯一 Registry + RFC4122 v5 身份）；
 *  4. 冻结预检：当前六源重算必须等于 payload.source_snapshot，否则零修改；
 *  5. 双密文双 DEK 一次性密封（内联账本原始字节 + provenance canonical JSON）；
 *  6. 终态 Receipt/封套/receipt_ref（无自引用 digest）；
 *  7. 精确 10 写 + 1 删（event-ledger.json）经独立 ActivationFileTransaction 提交，
 *     preCommitGuard 在真正提交点重核六源、stage、在线内联仍存在与新产物归属 CAS；
 *     B 路由缺 stubs 时，空包装只作为本事务的新建目标生成（hardening P0-1，绝不预写）；
 *  8. 返回 committed_restart_required；当前会话保持维护态，受控重启由 3-4-3 bootstrap 负责。
 *
 * abortActivation：仅 journal 不存在/prepared 可中止；先清 txn-activation，最后删 persistent
 * journal；committing/committed 拒绝。业务桶零修改。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = require('../../vendor/kernel-main.cjs');
const R = require('./activation-receipt.cjs');
const Archive = require('./legacy-event-archive.cjs');
const { buildAPayloadFromCutover } = require('./a-payload-from-cutover.cjs');
const { buildBPayloadFromShadow } = require('./b-payload-from-shadow.cjs');

function sha256Text(text) {
  return 'sha256:' + crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 四件激活新产物（receipt/双密文/keys）的归属校验器 */
function makeProductOwnershipChecks(activationId, seal) {
  return [
    {
      file: B.ACTIVATION_RECEIPT_FILE,
      owned: (text) => {
        let env;
        try { env = JSON.parse(text); } catch { return false; }
        const v = B.verifyReceiptEnvelope(env);
        return v.ok && v.envelope.receipt.activation_id === activationId;
      },
    },
    {
      file: Archive.INLINE_ARCHIVE_FILE,
      owned: (text) => {
        try {
          const enc = JSON.parse(text);
          return enc && enc.key_id === seal.inline.keyId;
        } catch { return false; }
      },
    },
    {
      file: Archive.PROVENANCE_ARCHIVE_FILE,
      owned: (text) => {
        try {
          const enc = JSON.parse(text);
          return enc && enc.key_id === seal.provenance.keyId;
        } catch { return false; }
      },
    },
    {
      file: Archive.ARCHIVE_KEYS_FILE,
      owned: (text) => {
        try {
          const doc = JSON.parse(text);
          if (!doc || doc.version !== Archive.ARCHIVE_KEYS_VERSION || !Array.isArray(doc.entries)) return false;
          if (doc.entries.length !== 2) return false;
          const keyIds = doc.entries.map((e) => e.key_id).sort();
          const expected = [seal.inline.keyId, seal.provenance.keyId].sort();
          return doc.entries.every((e) => e.activation_id === activationId && e.status === 'active')
            && keyIds.length === expected.length && keyIds.every((k, i) => k === expected[i]);
        } catch { return false; }
      },
    },
  ];
}

/**
 * 构造 preCommitGuard（在 stage 全部 fsync/回读后、committing 翻转前由事务调用）。
 * 抛错=零修改终止（事务内部 abort stage 与事务 journal，persistent prepared journal 保留）。
 */
function makePreCommitGuard(args) {
  const { dataDir, payload, seal, productTexts } = args;
  const ownership = makeProductOwnershipChecks(payload.activation_id, seal);
  // stubs 新建判定：A 路由恒为新建（A 六源不含 stubs）；B 路由仅当冻结快照中
  // stubs hash=null（源目录本无该文件）时才是本次事务的新建目标。stubs 无身份字段，
  // 归属判定=与本次 stage 逐字节一致（通用循环已先比对内容，这里 owned 恒真即可）。
  const stubsCreated = payload.route === 'a_first_cutover'
    || (payload.route === 'b_shadow_promotion'
      && payload.source_snapshot.hashes[B.STUBS_FILE] === null);
  if (stubsCreated) {
    ownership.push({ file: B.STUBS_FILE, owned: () => true });
  }
  return function preCommitGuard(ctx) {
    if (ctx.activationId !== payload.activation_id) {
      throw R.activationError('ERR_ACTIVATION_IDENTITY_CONFLICT', 'guard: activation_id 不一致');
    }
    if (ctx.sourceSnapshotDigest !== payload.source_snapshot_digest) {
      throw R.activationError('ERR_ACTIVATION_SOURCE_MUTATED', 'guard: source_snapshot_digest 不一致');
    }

    // (a) 提交点重核当前六源（hex64 无前缀）必须与冻结快照逐字节一致；在线内联仍存在
    const liveSnapshot = R.captureRouteSnapshot(dataDir, payload.route);
    if (B.canonicalJson(liveSnapshot) !== B.canonicalJson(payload.source_snapshot)) {
      throw R.activationError('ERR_ACTIVATION_SOURCE_MUTATED',
        'guard: 提交点六源与冻结快照不一致，零修改终止');
    }
    if (!fs.existsSync(path.join(dataDir, B.INLINE_LEDGER_FILE))) {
      throw R.activationError('ERR_ACTIVATION_SOURCE_MUTATED',
        'guard: 在线内联账本在提交前已不存在，零修改终止');
    }

    // (b) stage 目标必须与事务 journal 记录的 sha 一致；删除目标必须仍在
    for (const t of ctx.targets) {
      const livePath = path.join(dataDir, t.file);
      if (t.sha === null) {
        if (!fs.existsSync(livePath)) {
          throw R.activationError('ERR_ACTIVATION_GUARD_FAILED', `guard: 待删除目标 ${t.file} 已不存在`);
        }
        continue;
      }
      const stagePath = path.join(ctx.stageDir, t.file + '.stage');
      if (!fs.existsSync(stagePath)) {
        throw R.activationError('ERR_ACTIVATION_GUARD_FAILED', `guard: 缺少 stage 文件 ${t.file}`);
      }
      const stageSha = sha256Text(fs.readFileSync(stagePath, 'utf8'));
      if (stageSha !== t.sha) {
        throw R.activationError('ERR_ACTIVATION_GUARD_FAILED', `guard: stage 哈希与事务记录不符 ${t.file}`);
      }
    }

    // (c) 四件新产物旧状态 CAS：不存在；或存在则必须归属同一 activation 且与本次 stage 逐字节一致
    for (const check of ownership) {
      const livePath = path.join(dataDir, check.file);
      const stageText = productTexts[check.file];
      if (typeof stageText !== 'string') {
        throw R.activationError('ERR_ACTIVATION_GUARD_FAILED', `guard: 缺少新产物文本 ${check.file}`);
      }
      if (fs.existsSync(livePath)) {
        const liveText = fs.readFileSync(livePath, 'utf8');
        if (sha256Text(liveText) !== sha256Text(stageText)) {
          throw R.activationError('ERR_ACTIVATION_PRODUCT_CONFLICT',
            `guard: 新产物 ${check.file} 已存在但内容与本次激活不一致，零修改拒绝（不覆盖无归属残留）`);
        }
        if (!check.owned(liveText)) {
          throw R.activationError('ERR_ACTIVATION_PRODUCT_CONFLICT',
            `guard: 新产物 ${check.file} 已存在但不归属本 activation，零修改拒绝`);
        }
      }
    }
  };
}

/** 提交前冻结预检（密封前）：当前六源必须仍等于适配器冻结的快照 */
function assertSourceFrozen(dataDir, payload) {
  const live = R.captureRouteSnapshot(dataDir, payload.route);
  if (B.canonicalJson(live) !== B.canonicalJson(payload.source_snapshot)) {
    throw R.activationError('ERR_ACTIVATION_SOURCE_MUTATED',
      '适配器冻结后六源发生变化，拒绝密封/提交（零修改）');
  }
}

/**
 * 唯一激活提交入口。
 * @param {object} input
 * @param {'a_first_cutover'|'b_shadow_promotion'} input.route
 * @param {string} input.dataDir 激活目标数据目录（A=D2 finalDir；B=在线 validated shadow 目录）
 * @param {object} input.protector KeyProtector（生产 createSafeStorageKeyProtector；测试 createTestKeyProtector）
 * @param {string} [input.activationId] 期望/复用的 activation UUID（通常缺省，由 prepared journal 冻结）
 * @param {Function} [input.now] 返回 ISO 字符串的时钟（测试注入）
 * A 路由另需：migrationId、liveEvents、archive（StagingStore assembled）。
 * B 路由另需：stagingDir（3-3B complete 的离线 staging）。
 */
function commitActivation(input) {
  if (!input || typeof input !== 'object') {
    throw R.activationError('ERR_ACTIVATION_INPUT_INVALID', '缺少激活输入');
  }
  const { route, dataDir, protector } = input;
  if (route !== 'a_first_cutover' && route !== 'b_shadow_promotion') {
    throw R.activationError('ERR_ACTIVATION_INPUT_INVALID', `未知激活路由: ${String(route)}`);
  }
  if (typeof dataDir !== 'string' || !dataDir) {
    throw R.activationError('ERR_ACTIVATION_INPUT_INVALID', '缺少 dataDir');
  }
  if (!protector || typeof protector.protectBuffer !== 'function') {
    // Web/Memory 无安全密钥后端：稳定平台门错误码（设计 §10），不进入任何激活流程
    throw R.activationError('ERR_ACTIVATION_UNSUPPORTED_PLATFORM',
      '激活密封需要 KeyProtector；Web/Memory 平台不支持激活');
  }
  const nowIso = typeof input.now === 'function' ? input.now() : new Date().toISOString();

  // 1) B 路由参数校验（stubs 缺失不再预写：空包装只能作为激活事务目标产物生成）
  if (route === 'b_shadow_promotion') {
    if (typeof input.stagingDir !== 'string' || !input.stagingDir) {
      throw R.activationError('ERR_ACTIVATION_INPUT_INVALID', 'B 路由缺少 stagingDir');
    }
  }

  // 2) prepared journal 先落盘，冻结 activation_id
  const acquired = R.acquirePreparedActivation(dataDir, input.activationId);
  const activationId = acquired.activationId;
  if (acquired.committed) {
    // 已提交：协调器绝不重密封/重跑，交 3-4-3 bootstrap 验证
    return { status: 'already_committed', activation_id: activationId, restart_required: true };
  }

  // 3) 收敛/丢弃上次崩溃事务（prepared stage 可丢弃；committing/committed 复用既有 stage 续成）
  const recovered = B.ActivationFileTransaction.recover(dataDir, { expectedActivationId: activationId });
  if (recovered.committed.length > 0) {
    // 事务已续成：persistent journal 必须已是 committed；否则是不可自动裁决的分叉
    const after = R.readPersistentJournal(dataDir);
    if (after && after.phase === 'committed') {
      return { status: 'already_committed', activation_id: activationId, restart_required: true };
    }
    throw R.activationError('ERR_ACTIVATION_RECOVERY_AMBIGUOUS',
      '崩溃恢复续成了激活事务，但 persistent journal 不是 committed，拒绝自动重跑（进入恢复协调）');
  }

  // 4) 只读适配器构造 payload（唯一 Registry/RFC v5 身份；内部含全部三计数/闭合/身份对账闸门）
  let payload;
  if (route === 'a_first_cutover') {
    payload = buildAPayloadFromCutover({
      dataDir,
      migrationId: input.migrationId,
      activationId,
      liveEvents: input.liveEvents,
      archive: input.archive,
    }).payload;
  } else {
    payload = buildBPayloadFromShadow({
      dataDir,
      stagingDir: input.stagingDir,
      activationId,
    }).payload;
  }

  // 5) 密封前冻结预检
  assertSourceFrozen(dataDir, payload);

  // 6) 双密文双 DEK 一次性密封（内联账本原始字节；provenance canonical JSON）
  const inlineLedgerBytes = fs.readFileSync(path.join(dataDir, B.INLINE_LEDGER_FILE));
  const provenanceText = B.canonicalJson(payload.provenance);
  const seal = Archive.sealArchiveBundle(protector, {
    activationId,
    inlineLedger: inlineLedgerBytes,
    provenance: provenanceText,
    now: () => new Date(nowIso),
  });

  // 7) 终态 Receipt + 封套 + receipt_ref
  const receipt = B.buildActivationReceipt({
    activation_id: activationId,
    activated_at: nowIso,
    route,
    boundary: payload.post_head.boundary,
    counts: payload.receipt_counts,
    archive: {
      legacy_inline: {
        ciphertext_sha256: seal.inline.ciphertextSha256,
        alg: B.ACTIVATION_CIPHER_ALG,
        key_id: seal.inline.keyId,
      },
      provenance: {
        ciphertext_sha256: seal.provenance.ciphertextSha256,
        alg: B.ACTIVATION_CIPHER_ALG,
        key_id: seal.provenance.keyId,
      },
    },
  });
  const receiptEnvelope = B.sealActivationReceipt(receipt);
  const receiptRef = B.encodeReceiptRef(receiptEnvelope.digest);

  // 8) 激活后 meta（保留全部业务字段，世代 g+1 / seq n，完整激活元组，旧 dual_body_* 置 null）
  const currentMetaWrap = R.readStorageMetaWrap(dataDir);
  const metaText = R.buildPostActivationMetaText(currentMetaWrap, {
    generation: payload.post_head.generation,
    nextEventSeq: payload.post_head.next_event_seq,
    activationId,
    activatedAt: nowIso,
    activationGenerationExclusive: payload.post_head.boundary.activation_generation_exclusive,
    activationEventSeqExclusive: payload.post_head.boundary.activation_event_seq_exclusive,
    receiptRef,
  });

  // 9) 精确 10 写（event-ledger.json 不在其中，由事务固定删除）
  const productTexts = {
    [B.ENVELOPES_FILE]: R.envelopesText(payload.final.envelopes),
    [B.LINKS_FILE]: R.wrappedDataText(payload.final.links),
    [B.BODIES_FILE]: R.wrappedDataText(payload.final.bodies),
    [B.STUBS_FILE]: R.wrappedDataText(payload.final.stubs),
    [B.META_FILE]: metaText,
    [B.ACTIVATION_JOURNAL_FILE]: R.committedJournalText(activationId),
    [B.ACTIVATION_RECEIPT_FILE]: R.receiptEnvelopeText(receiptEnvelope),
    [Archive.INLINE_ARCHIVE_FILE]: seal.files[Archive.INLINE_ARCHIVE_FILE],
    [Archive.PROVENANCE_ARCHIVE_FILE]: seal.files[Archive.PROVENANCE_ARCHIVE_FILE],
    [Archive.ARCHIVE_KEYS_FILE]: seal.files[Archive.ARCHIVE_KEYS_FILE],
  };

  const guard = makePreCommitGuard({ dataDir, payload, seal, productTexts });
  new B.ActivationFileTransaction(dataDir).run(
    productTexts,
    activationId,
    payload.source_snapshot_digest,
    { preCommitGuard: guard, now: () => nowIso },
  );

  return {
    status: 'committed_restart_required',
    activation_id: activationId,
    route,
    receipt_ref: receiptRef,
    receipt_id: receipt.receipt_id,
    post_head: payload.post_head,
    counts: payload.receipt_counts,
    restart_required: true,
  };
}

/**
 * 原子中止激活（v0.2.2 §9）。
 * 仅 journal 不存在或 prepared 可中止；committed/committing 已续成一律拒绝。
 * 顺序：先核对身份 → recover 清 txn-activation（prepared 丢弃；若续成 committed 则拒绝）→
 * 最后删 persistent journal。业务六源零修改。
 */
function abortActivation(dataDir, expectedActivationId) {
  const journal = R.readPersistentJournal(dataDir);
  if (journal && journal.phase === 'malformed') {
    throw R.activationError('ERR_ACTIVATION_JOURNAL_MALFORMED',
      'activation-journal.json 原文不合法，拒绝自动中止，进入恢复协调');
  }
  if (journal && journal.phase === 'committed') {
    throw R.activationError('ERR_ACTIVATION_CANNOT_ABORT_COMMITTED',
      '激活已 committed，不能中止（只能由 bootstrap 验证后进入 triple，或走单独补偿流程）');
  }
  if (journal && expectedActivationId && journal.activation_id !== expectedActivationId) {
    throw R.activationError('ERR_ACTIVATION_IDENTITY_CONFLICT',
      `prepared activation_id=${journal.activation_id} 与请求 ${expectedActivationId} 不一致，拒绝中止`);
  }
  const activationId = journal ? journal.activation_id : expectedActivationId || null;

  let recovered = { committed: [], discardedPrepared: [] };
  if (activationId) {
    recovered = B.ActivationFileTransaction.recover(dataDir, { expectedActivationId: activationId });
  } else {
    // 无 journal 且未指定 id：只有 txn-activation 目录完全不存在才允许空操作成功
    const txnDir = path.join(dataDir, B.ACTIVATION_TXN_DIR);
    if (fs.existsSync(txnDir)) {
      throw R.activationError('ERR_ACTIVATION_IDENTITY_CONFLICT',
        '存在 txn-activation 残留但无 persistent journal/activation_id，拒绝无主清理');
    }
  }
  if (recovered.committed.length > 0) {
    const after = R.readPersistentJournal(dataDir);
    if (after && after.phase === 'committed') {
      throw R.activationError('ERR_ACTIVATION_CANNOT_ABORT_COMMITTED',
        '恢复时发现激活事务已续成 committed，不能中止');
    }
    throw R.activationError('ERR_ACTIVATION_RECOVERY_AMBIGUOUS',
      '恢复续成了事务但 persistent journal 未 committed，拒绝自动中止');
  }

  const journalRemoved = R.removePersistentJournal(dataDir);
  return {
    aborted: true,
    activation_id: activationId,
    journal_removed: journalRemoved,
    discarded_prepared: recovered.discardedPrepared,
  };
}

module.exports = {
  commitActivation,
  abortActivation,
  makePreCommitGuard,
};
