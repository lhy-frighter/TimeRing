import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  ActiveBackupRecordSchema,
  RevokedBackupRecordSchema,
  BackupRegistryDocSchema,
  BackupRegistryTxnJournalSchema,
  classifyBackupRegistryRecovery,
  ArchiveKeysV2DocSchema,
  ArchiveSettlementManifestSchema,
  ArchiveSettlementCurrentPointerSchema,
  computeSettlementManifestCommitment,
  ErasureArchivePlanSchema,
  computeRemovedEventIdsCommitment,
  assertPointerAnchorsManifest,
  assertManifestMatchesArchivePlan,
  acceptArchiveSettlement,
  ArchiveTransactionJsonSchema,
  nextArchiveForwardSteps,
  ErasureDeleteManifestSchema,
  computeDeleteManifestCommitment,
  deleteManifestConverged,
  walkSettlementChain,
  computePurposeStateVector,
  verifyArchiveSettlementChain,
  ARCHIVE_PURPOSES,
  type ArchiveSettlementManifest,
} from '../schema/archive-settlement';
import {
  ErasureStageResultsSchema,
  computeErasurePlanExecutionCommitment,
  executionPlanFromPlanBody,
  createInitialStageBitmap,
  createInitialStageResults,
  type ErasurePlanBody,
} from '../schema/erasure-journal';

const P0 = ARCHIVE_PURPOSES[0];
const P1 = ARCHIVE_PURPOSES[1];

const HEX = 'a'.repeat(64);
const H0 = '0'.repeat(64);
const H1 = '1'.repeat(64);
const Q0 = '2'.repeat(64);
const KEYS_OLD = '3'.repeat(64);
const KEYS_NEW = '4'.repeat(64);
const SRC = 'b'.repeat(64);
const EXP = 'c'.repeat(64);
const ISO = '2026-09-25T00:00:00.000Z';
const uuid = randomUUID;

const ACTIVATION_ID = uuid();
const REQUEST_ID = uuid();
const CREDENTIAL_ID = uuid();
const PROV_ACTIVATION = uuid();
const EV1 = uuid();

/* ============================ 备份 record ============================ */

function activeRecord(over: Record<string, unknown> = {}) {
  const id = uuid();
  return {
    backup_id: id,
    format_version: 'gp-encrypted-backup-v1',
    reason: 'pre-migration',
    created_at: ISO,
    migration_id: 'mig-1',
    source_snapshot_id: 'snap-1',
    covered_generation: 3,
    content_sha256: HEX,
    content_bytes: 10,
    dek_wrap_alg: 'safeStorage',
    wrapped_dek: 'wrapped',
    status: 'active',
    revoked_at: null,
    retention: { policy: 'retain-until-d3b-verified' },
    related_erasure_credentials: [],
    file: `${id}.gpbackup`,
    ...over,
  };
}

function revokedRecord(over: Record<string, unknown> = {}) {
  const credential = uuid();
  return activeRecord({
    wrapped_dek: null,
    status: 'key_revoked',
    revoked_at: ISO,
    related_erasure_credentials: [credential],
    ...over,
  });
}

describe('备份 record 判别联合', () => {
  it('active / revoked 合法', () => {
    expect(ActiveBackupRecordSchema.safeParse(activeRecord()).success).toBe(true);
    expect(RevokedBackupRecordSchema.safeParse(revokedRecord()).success).toBe(true);
  });

  it('active 不得携带擦除凭证或 revoked_at', () => {
    expect(
      ActiveBackupRecordSchema.safeParse(
        activeRecord({ related_erasure_credentials: [uuid()] }),
      ).success,
    ).toBe(false);
    expect(
      ActiveBackupRecordSchema.safeParse(activeRecord({ revoked_at: ISO })).success,
    ).toBe(false);
    expect(
      ActiveBackupRecordSchema.safeParse(activeRecord({ wrapped_dek: null })).success,
    ).toBe(false);
  });

  it('revoked 必须 wrapped_dek=null 且挂凭证', () => {
    expect(
      RevokedBackupRecordSchema.safeParse(
        revokedRecord({ related_erasure_credentials: [] }),
      ).success,
    ).toBe(false);
    expect(
      RevokedBackupRecordSchema.safeParse(revokedRecord({ revoked_at: null })).success,
    ).toBe(false);
  });
});

describe('备份 registry 文档', () => {
  it('外层键===backup_id、file 固定根', () => {
    const a = activeRecord();
    expect(
      BackupRegistryDocSchema.safeParse({
        schema: 'gp-backup-registry-v1',
        protector_alg: 'safeStorage',
        backups: { [a.backup_id]: a },
      }).success,
    ).toBe(true);
  });

  it('外层键不匹配 / file 路径逃逸拒绝', () => {
    const a = activeRecord();
    expect(
      BackupRegistryDocSchema.safeParse({
        schema: 'gp-backup-registry-v1',
        protector_alg: 'safeStorage',
        backups: { [uuid()]: a },
      }).success,
    ).toBe(false);
    const b = activeRecord({ file: `../${a.backup_id}.gpbackup` });
    expect(
      BackupRegistryDocSchema.safeParse({
        schema: 'gp-backup-registry-v1',
        protector_alg: 'safeStorage',
        backups: { [b.backup_id]: b },
      }).success,
    ).toBe(false);
  });
});

/* ===================== registry txn journal / 恢复 ===================== */

const PB = {
  erasure_request_id: uuid(),
  erasure_credential_id: uuid(),
  execution_plan_commitment: HEX,
};
const TXID = 'txn-1';

function journal(over: Record<string, unknown> = {}) {
  return {
    schema: 'gp-backup-registry-txn-v1',
    transaction_id: TXID,
    phase: 'prepared',
    ...PB,
    source_sha256: SRC,
    expected_sha256: EXP,
    created_at: ISO,
    ...over,
  };
}

function classify(over: Partial<Parameters<typeof classifyBackupRegistryRecovery>[0]> = {}) {
  return classifyBackupRegistryRecovery({
    journal: null,
    formalSha: SRC,
    stageSha: null,
    planBody: PB,
    expectedTransactionId: TXID,
    ...over,
  });
}

describe('registry txn journal 与恢复分类', () => {
  it('journal Schema 合法', () => {
    expect(BackupRegistryTxnJournalSchema.safeParse(journal()).success).toBe(true);
  });

  it('无 journal → authoritative', () => {
    expect(classify({ journal: null }).decision).toBe('authoritative_no_journal');
  });

  it('journal 损坏 → preserve', () => {
    expect(classify({ journal: undefined }).decision).toBe('recovery_identity_preserve');
  });

  it('身份不符（他请求 journal）→ preserve', () => {
    expect(
      classify({ journal: journal({ erasure_request_id: uuid() }) as never }).decision,
    ).toBe('recovery_identity_preserve');
  });

  it('transaction_id 与确定性预期 txid 不符 → preserve', () => {
    expect(
      classify({
        journal: journal() as never,
        expectedTransactionId: 'txn-other',
      }).decision,
    ).toBe('recovery_identity_preserve');
  });

  it('rename 前（formal=source）→ rollback', () => {
    expect(
      classify({ journal: journal() as never, formalSha: SRC, stageSha: EXP }).decision,
    ).toBe('rollback_before_rename');
  });

  it('rename 后（formal=expected，stage 缺失）→ commit-forward', () => {
    expect(
      classify({
        journal: journal({ phase: 'committed' }) as never,
        formalSha: EXP,
        stageSha: null,
      }).decision,
    ).toBe('commit_forward_after_rename');
  });

  it('formal 非旧非新 → indeterminate', () => {
    expect(
      classify({ journal: journal() as never, formalSha: 'd'.repeat(64) }).decision,
    ).toBe('recovery_indeterminate');
  });
});

/* =========================== archive-keys v2 =========================== */

function keyEntry(over: Record<string, unknown> = {}) {
  return {
    key_id: 'k0',
    purpose: P0,
    activation_id: ACTIVATION_ID,
    alg: 'AES-256-GCM',
    kek_ref: 'safeStorage',
    wrapped_dek: 'wrapped',
    status: 'active',
    created_at: ISO,
    revoked_at: null,
    settlement_id: null,
    related_erasure_credentials: [],
    ...over,
  };
}

function revokedKeyEntry(over: Record<string, unknown> = {}) {
  return keyEntry({
    key_id: 'k1',
    status: 'key_revoked',
    wrapped_dek: null,
    revoked_at: ISO,
    settlement_id: uuid(),
    related_erasure_credentials: [uuid()],
    ...over,
  });
}

const PROV_ENTRY = {
  key_id: 'p0',
  purpose: P1,
  activation_id: PROV_ACTIVATION,
  alg: 'AES-256-GCM',
  kek_ref: 'safeStorage',
  wrapped_dek: 'wrapped',
  status: 'active',
  created_at: ISO,
  revoked_at: null,
  settlement_id: null,
  related_erasure_credentials: [],
};

function keysDoc(legacyEntries: Record<string, unknown>[], legacyCurrent: Record<string, unknown>) {
  return ArchiveKeysV2DocSchema.safeParse({
    version: 2,
    current: {
      [P0]: legacyCurrent,
      [P1]: { key_id: 'p0', status: 'active', activation_id: PROV_ACTIVATION },
    },
    entries: [...legacyEntries, PROV_ENTRY],
  });
}

describe('archive-keys v2', () => {
  it('合法 current/active', () => {
    const r = keysDoc(
      [keyEntry()],
      { key_id: 'k0', status: 'active', activation_id: ACTIVATION_ID },
    );
    expect(r.success).toBe(true);
  });

  it('current 指向缺失 entry 拒绝', () => {
    const r = keysDoc(
      [keyEntry()],
      { key_id: 'missing', status: 'active', activation_id: ACTIVATION_ID },
    );
    expect(r.success).toBe(false);
  });

  it('current.activation_id 与 entry 不一致拒绝', () => {
    const r = keysDoc(
      [keyEntry()],
      { key_id: 'k0', status: 'active', activation_id: uuid() },
    );
    expect(r.success).toBe(false);
  });

  it('current.status 与 entry 不一致拒绝', () => {
    const r = keysDoc(
      [keyEntry()],
      { key_id: 'k0', status: 'key_revoked', activation_id: ACTIVATION_ID },
    );
    expect(r.success).toBe(false);
  });

  it('revoked entry 的 settlement_id=null 拒绝', () => {
    const r = keysDoc(
      [keyEntry(), revokedKeyEntry({ settlement_id: null })],
      { key_id: 'k0', status: 'active', activation_id: ACTIVATION_ID },
    );
    expect(r.success).toBe(false);
  });

  it('revoked entry 的凭证数组为空拒绝', () => {
    const r = keysDoc(
      [keyEntry(), revokedKeyEntry({ related_erasure_credentials: [] })],
      { key_id: 'k0', status: 'active', activation_id: ACTIVATION_ID },
    );
    expect(r.success).toBe(false);
  });

  it('revoked entry 残留 wrapped_dek 拒绝', () => {
    const r = keysDoc(
      [keyEntry(), revokedKeyEntry({ wrapped_dek: 'still-here' })],
      { key_id: 'k0', status: 'active', activation_id: ACTIVATION_ID },
    );
    expect(r.success).toBe(false);
  });

  it('重复 key_id（全局）拒绝', () => {
    // 一条 revoked legacy 复用 provenance 的 key_id 'p0'
    const r = keysDoc(
      [keyEntry(), revokedKeyEntry({ key_id: 'p0', purpose: P0 })],
      { key_id: 'k0', status: 'active', activation_id: ACTIVATION_ID },
    );
    expect(r.success).toBe(false);
  });

  it('每 purpose 两个 active 拒绝', () => {
    const r = keysDoc(
      [keyEntry(), keyEntry({ key_id: 'k2' })],
      { key_id: 'k0', status: 'active', activation_id: ACTIVATION_ID },
    );
    expect(r.success).toBe(false);
  });
});

/* --------------------------- settlement 链构造 --------------------------- */

function revokeAction(purpose: string = P0, over: Record<string, unknown> = {}) {
  return {
    purpose,
    kind: 'revoke_whole',
    old_key_id: 'k0',
    new_key_id: null,
    old_ciphertext_sha256: H0,
    new_ciphertext_sha256: null,
    removed_event_ids_commitment: HEX,
    removed_count: 1,
    ...over,
  };
}

function reseedAction(purpose: string = P0, over: Record<string, unknown> = {}) {
  return {
    purpose,
    kind: 'reseed_filtered',
    old_key_id: 'k0',
    new_key_id: 'k1',
    old_ciphertext_sha256: H0,
    new_ciphertext_sha256: H1,
    removed_event_ids_commitment: HEX,
    removed_count: 1,
    ...over,
  };
}

function buildChain(specs: Array<{ actions: Record<string, unknown>[] }>) {
  const manifestsById: Record<string, ArchiveSettlementManifest> = {};
  const ordered: ArchiveSettlementManifest[] = [];
  let prevId: string | null = null;
  let prevCommitment: string | null = null;

  for (const spec of specs) {
    const id = uuid();
    const m = {
      schema: 'gp-archive-settlement-manifest-v1',
      settlement_id: id,
      previous_settlement_id: prevId,
      previous_settlement_commitment: prevCommitment,
      activation_id: ACTIVATION_ID,
      erasure_request_id: REQUEST_ID,
      erasure_credential_id: CREDENTIAL_ID,
      execution_plan_commitment: HEX,
      source_cas: {
        archive_keys_sha256: HEX,
        enc_ciphertext_sha256: { [P0]: H0, [P1]: Q0 },
      },
      actions: spec.actions,
      transaction_id: `txn-${id}`,
      phase: 'committed',
      created_at: ISO,
      updated_at: ISO,
    };
    const parsed = ArchiveSettlementManifestSchema.parse(m);
    const commitment = computeSettlementManifestCommitment(parsed);
    manifestsById[id] = parsed;
    ordered.push(parsed);
    prevId = id;
    prevCommitment = commitment;
  }

  const last = ordered[ordered.length - 1];
  const pointer = ArchiveSettlementCurrentPointerSchema.parse({
    schema: 'gp-archive-settlement-current-v1',
    current_settlement_id: last.settlement_id,
    current_commitment: computeSettlementManifestCommitment(last),
    previous_settlement_id: last.previous_settlement_id,
    previous_settlement_commitment: last.previous_settlement_commitment,
    updated_at: ISO,
  });
  return { manifestsById, pointer, ordered };
}

describe('settlement manifest / pointer', () => {
  it('manifest Schema 与承诺确定', () => {
    const { manifestsById, pointer } = buildChain([{ actions: [] }]);
    const id = pointer.current_settlement_id;
    expect(computeSettlementManifestCommitment(manifestsById[id])).toBe(
      pointer.current_commitment,
    );
  });

  it('根 manifest previous id=null 但 commitment 非 null（dangling root）Schema 拒绝', () => {
    const r = ArchiveSettlementManifestSchema.safeParse({
      schema: 'gp-archive-settlement-manifest-v1',
      settlement_id: uuid(),
      previous_settlement_id: null,
      previous_settlement_commitment: HEX,
      activation_id: ACTIVATION_ID,
      erasure_request_id: REQUEST_ID,
      erasure_credential_id: CREDENTIAL_ID,
      execution_plan_commitment: HEX,
      source_cas: {
        archive_keys_sha256: HEX,
        enc_ciphertext_sha256: { [P0]: H0, [P1]: Q0 },
      },
      actions: [],
      transaction_id: 'txn-1',
      phase: 'committed',
      created_at: ISO,
      updated_at: ISO,
    });
    expect(r.success).toBe(false);
  });

  it('source_cas enc 集合缺 purpose / 带未知键拒绝', () => {
    function rawEnc(enc: unknown) {
      return ArchiveSettlementManifestSchema.safeParse({
        schema: 'gp-archive-settlement-manifest-v1',
        settlement_id: uuid(),
        previous_settlement_id: null,
        previous_settlement_commitment: null,
        activation_id: ACTIVATION_ID,
        erasure_request_id: REQUEST_ID,
        erasure_credential_id: CREDENTIAL_ID,
        execution_plan_commitment: HEX,
        source_cas: { archive_keys_sha256: HEX, enc_ciphertext_sha256: enc },
        actions: [],
        transaction_id: 'txn-1',
        phase: 'committed',
        created_at: ISO,
        updated_at: ISO,
      }).success;
    }
    expect(rawEnc({})).toBe(false);
    expect(rawEnc({ [P0]: H0 })).toBe(false);
    expect(rawEnc({ [P0]: H0, [P1]: Q0, extra: HEX })).toBe(false);
  });

  it('actions purpose 重复 / 乱序拒绝', () => {
    expect(() =>
      buildChain([{ actions: [revokeAction(), revokeAction(P0, { removed_count: 2 })] }]),
    ).toThrow();
    expect(() =>
      buildChain([
        {
          actions: [
            revokeAction(P1, { old_key_id: 'p0', old_ciphertext_sha256: Q0 }),
            revokeAction(),
          ],
        },
      ]),
    ).toThrow();
  });

  it('action kind 与 new 字段矛盾拒绝', () => {
    const badRevoke = ArchiveSettlementManifestSchema.safeParse({
      schema: 'gp-archive-settlement-manifest-v1',
      settlement_id: uuid(),
      previous_settlement_id: null,
      previous_settlement_commitment: null,
      activation_id: ACTIVATION_ID,
      erasure_request_id: REQUEST_ID,
      erasure_credential_id: CREDENTIAL_ID,
      execution_plan_commitment: HEX,
      source_cas: {
        archive_keys_sha256: HEX,
        enc_ciphertext_sha256: { [P0]: H0, [P1]: Q0 },
      },
      actions: [revokeAction(P0, { new_key_id: 'k1' })],
      transaction_id: 'txn-1',
      phase: 'committed',
      created_at: ISO,
      updated_at: ISO,
    });
    expect(badRevoke.success).toBe(false);

    const badReseed = ArchiveSettlementManifestSchema.safeParse({
      schema: 'gp-archive-settlement-manifest-v1',
      settlement_id: uuid(),
      previous_settlement_id: null,
      previous_settlement_commitment: null,
      activation_id: ACTIVATION_ID,
      erasure_request_id: REQUEST_ID,
      erasure_credential_id: CREDENTIAL_ID,
      execution_plan_commitment: HEX,
      source_cas: {
        archive_keys_sha256: HEX,
        enc_ciphertext_sha256: { [P0]: H0, [P1]: Q0 },
      },
      actions: [reseedAction(P0, { new_ciphertext_sha256: null })],
      transaction_id: 'txn-1',
      phase: 'committed',
      created_at: ISO,
      updated_at: ISO,
    });
    expect(badReseed.success).toBe(false);
  });
});

describe('settlement 链遍历', () => {
  it('两跳链 root→current 有序', () => {
    const { manifestsById, pointer, ordered } = buildChain([
      { actions: [] },
      { actions: [] },
    ]);
    const walked = walkSettlementChain({
      pointer,
      manifestsById,
      expectedActivationId: ACTIVATION_ID,
    });
    expect(walked.map((m) => m.settlement_id)).toEqual(
      ordered.map((m) => m.settlement_id),
    );
  });

  it('缺环 / 环 / 承诺不符 fail-closed', () => {
    const { pointer } = buildChain([{ actions: [] }, { actions: [] }]);
    expect(() =>
      walkSettlementChain({
        pointer,
        manifestsById: {},
        expectedActivationId: ACTIVATION_ID,
      }),
    ).toThrow();

    const single = buildChain([{ actions: [] }]);
    const tampered = {
      ...single.manifestsById,
      [single.pointer.current_settlement_id]: {
        ...single.manifestsById[single.pointer.current_settlement_id],
        execution_plan_commitment: 'd'.repeat(64),
      },
    };
    expect(() =>
      walkSettlementChain({
        pointer: single.pointer,
        manifestsById: tampered,
        expectedActivationId: ACTIVATION_ID,
      }),
    ).toThrow();
  });

  it('expected activation 不符（跨 activation manifest）fail-closed', () => {
    const { manifestsById, pointer } = buildChain([{ actions: [] }]);
    expect(() =>
      walkSettlementChain({
        pointer,
        manifestsById,
        expectedActivationId: uuid(),
      }),
    ).toThrow();
  });

  it('链中存在非 committed phase manifest fail-closed', () => {
    const single = buildChain([{ actions: [] }]);
    const id = pointerId(single);
    const prepared = {
      ...single.manifestsById,
      [id]: { ...single.manifestsById[id], phase: 'prepared' },
    };
    expect(() =>
      walkSettlementChain({
        pointer: single.pointer,
        manifestsById: prepared as never,
        expectedActivationId: ACTIVATION_ID,
      }),
    ).toThrow();
  });

  it("pointer 的 previous 双字段与当前 manifest 不一致 fail-closed", () => {
    const single = buildChain([{ actions: [] }]);
    const badPointer = { ...single.pointer, previous_settlement_commitment: HEX };
    expect(() =>
      walkSettlementChain({
        pointer: badPointer,
        manifestsById: single.manifestsById,
        expectedActivationId: ACTIVATION_ID,
      }),
    ).toThrow();
  });
});

function pointerId(c: { pointer: { current_settlement_id: string } }): string {
  return c.pointer.current_settlement_id;
}

describe('逐 purpose 状态向量', () => {
  const receiptArchive = {
    legacy_inline: { key_id: 'k0', ciphertext_sha256: H0 },
    provenance: { key_id: 'p0', ciphertext_sha256: Q0 },
  };

  it('none 原样传递', () => {
    const { ordered } = buildChain([{ actions: [] }]);
    const states = computePurposeStateVector({ receiptArchive, chain: ordered });
    expect(states[P0]).toEqual({ key_id: 'k0', ciphertext_sha256: H0, status: 'active' });
  });

  it('revoke_whole → key_revoked（sha 不变，终态）', () => {
    const { ordered } = buildChain([{ actions: [revokeAction()] }]);
    const states = computePurposeStateVector({ receiptArchive, chain: ordered });
    expect(states[P0].status).toBe('key_revoked');
    expect(states[P0].ciphertext_sha256).toBe(H0);
  });

  it('reseed_filtered → new key/new sha', () => {
    const { ordered } = buildChain([{ actions: [reseedAction()] }]);
    const states = computePurposeStateVector({ receiptArchive, chain: ordered });
    expect(states[P0]).toEqual({ key_id: 'k1', ciphertext_sha256: H1, status: 'active' });
  });

  it('对已 revoked purpose 再 reseed fail-closed；source 不符 fail-closed', () => {
    const { ordered } = buildChain([
      { actions: [revokeAction()] },
      { actions: [reseedAction()] },
    ]);
    expect(() => computePurposeStateVector({ receiptArchive, chain: ordered })).toThrow();

    const c2 = buildChain([{ actions: [reseedAction(P0, { old_key_id: 'kx' })] }]);
    expect(() => computePurposeStateVector({ receiptArchive, chain: c2.ordered })).toThrow();
  });
});

describe('终态 verifyArchiveSettlementChain', () => {
  const receiptArchive = {
    legacy_inline: { key_id: 'k0', ciphertext_sha256: H0 },
    provenance: { key_id: 'p0', ciphertext_sha256: Q0 },
  };

  function verify(over: Record<string, unknown> = {}) {
    const { manifestsById, pointer } = buildChain([{ actions: [] }]);
    return verifyArchiveSettlementChain({
      receiptArchive,
      pointer,
      manifestsById,
      expectedActivationId: ACTIVATION_ID,
      keysCurrent: {
        [P0]: { key_id: 'k0', status: 'active' },
        [P1]: { key_id: 'p0', status: 'active' },
      },
      currentEncCiphertext: { [P0]: H0, [P1]: Q0 },
      ...over,
    });
  }

  it('无动作链一致 → ok', () => {
    expect(verify().ok).toBe(true);
  });

  it('keys current 与状态向量不符 → mismatch', () => {
    const r = verify({
      keysCurrent: {
        [P0]: { key_id: 'other', status: 'active' },
        [P1]: { key_id: 'p0', status: 'active' },
      },
    });
    expect(r.ok).toBe(false);
  });
});

/* ================= archive transaction.json / commit-forward ================= */

function txnRaw(over: Record<string, unknown> = {}) {
  const sid = uuid();
  return {
    schema: 'gp-archive-txn-v1',
    transaction_id: 'txn-1',
    phase: 'committing',
    settlement_id: sid,
    erasure_request_id: REQUEST_ID,
    erasure_credential_id: CREDENTIAL_ID,
    execution_plan_commitment: HEX,
    old_pointer: null,
    new_pointer: {
      current_settlement_id: sid,
      current_commitment: HEX,
      previous_settlement_id: null,
      previous_settlement_commitment: null,
    },
    stage_sha: {
      enc: { [P0]: H1, [P1]: Q0 },
      archive_keys: KEYS_NEW,
      manifest: HEX,
    },
    formal_sha: {
      enc_ciphertext: { [P0]: H1, [P1]: Q0 },
      archive_keys: KEYS_NEW,
    },
    created_at: ISO,
    updated_at: ISO,
    ...over,
  };
}

/**
 * 构造携带完整冻结字段的权威 PlanBody（参照 d3b0 makeValidPlanBody 形状）：
 * - archive_plan 由参数注入（可为非法形状，此时承诺重算会抛错——调用方按需处理）；
 * - execution_plan_commitment 在函数内由冻结字段现算（不接受外部传入的承诺字符串）。
 */
function buildPlanBody(
  archivePlan: unknown,
  opts: { credentialId?: string; requestId?: string } = {},
): ErasurePlanBody {
  const body = {
    schema: 'gp-erasure-plan-v1',
    erasure_request_id: opts.requestId ?? REQUEST_ID,
    erasure_credential_id: opts.credentialId ?? CREDENTIAL_ID,
    execution_version: 0,
    cutoff: { event_seq: 20, generation: 11 },
    expected_head: { generation: 10, next_event_seq: 20 },
    scope_descriptor: { scope_kind: 'global' },
    coverage: {
      target_kinds: ['growth_object'],
      expanded_target_kinds: ['growth_object', 'content_body'],
      coverage_matrix_version: 'gp-erasure-matrix-v1',
      target_policy_version: 'gp-erasure-v1',
      hard_delete: false,
    },
    target_groups: [
      {
        group: 'authoritative_business_content',
        kinds: ['growth_object', 'content_body'],
        object_ids: [],
        expected_count: 0,
        event_ids: [],
        command_keys: [],
        draft_ids: [],
        unlink_instructions: [],
        proposal_ids: [],
        reminder_keys: [],
      },
      {
        group: 'event_content',
        kinds: ['event_content_bodies', 'event_derived_payloads'],
        object_ids: [],
        expected_count: 0,
        event_ids: [],
        command_keys: [],
        draft_ids: [],
        unlink_instructions: [],
        proposal_ids: [],
        reminder_keys: [],
      },
    ],
    candidate_backup_ids: [],
    archive_purposes: [],
    archive_plan: archivePlan,
    quarantine_locators: [],
    governance_self_cleanup_event_ids: [],
    preallocated_events: {
      existing_request_governance_event_ids: [],
      request_processing_event_id: 'aaaaaaaa-0000-4000-8000-000000000001',
      request_completed_event_id: 'aaaaaaaa-0000-4000-8000-000000000002',
      request_failed_event_id: 'aaaaaaaa-0000-4000-8000-000000000003',
      abort_recorded_event_id: 'aaaaaaaa-0000-4000-8000-000000000004',
      abort_withdrawn_event_id: 'aaaaaaaa-0000-4000-8000-000000000005',
      business_audit_event_id: 'aaaaaaaa-0000-4000-8000-000000000006',
      redaction_audit_event_ids: [],
    },
    drafts_plan: null,
    unmapped_keys_policy: 'blocking',
    redaction_batch_size: 200,
    redaction_batch_ids: [],
    redaction_batch_changed_counts: [],
    redaction_changed_event_ids: [],
    redaction_target_dispositions: [],
    business_plan_commitment: HEX,
    stage_bitmap: createInitialStageBitmap(),
    stage_results: createInitialStageResults(ISO),
    hmac: { key_id: null, alg: null },
    created_at: ISO,
    updated_at: ISO,
  } as unknown as ErasurePlanBody;
  body.execution_plan_commitment = computeErasurePlanExecutionCommitment(
    executionPlanFromPlanBody(body),
  );
  return body;
}

/**
 * 构造真实对齐的归档结算现场：权威 PlanBody（携带 archive_plan + credential）↔
 * manifest ↔ transaction 三方一致、new_pointer 锚定 manifest，返回
 * acceptArchiveSettlement 的权威 acceptance 及部件。
 *
 * 默认 P0 = reseed_filtered（k0/H0 → k1/H1，移除 EV1），P1 = none（p0/Q0 原样）；
 * bothNone=true 时两 purpose 均 none（无动作验收）。
 */
function buildAcceptance(opts: { bothNone?: boolean } = {}) {
  const sid = uuid();
  const bothNone = opts.bothNone === true;

  const archivePlan = [
    {
      purpose: P0,
      action: (bothNone ? 'none' : 'reseed_filtered') as 'none' | 'reseed_filtered',
      removed_event_ids: bothNone ? [] : [EV1],
      removed_provenance_refs: 0,
      old_key_id: 'k0',
      old_ciphertext_sha256: H0,
    },
    {
      purpose: P1,
      action: 'none' as const,
      removed_event_ids: [],
      removed_provenance_refs: 0,
      old_key_id: 'p0',
      old_ciphertext_sha256: Q0,
    },
  ];

  const actions = bothNone
    ? []
    : [
        {
          purpose: P0,
          kind: 'reseed_filtered' as const,
          old_key_id: 'k0',
          new_key_id: 'k1',
          old_ciphertext_sha256: H0,
          new_ciphertext_sha256: H1,
          removed_event_ids_commitment: computeRemovedEventIdsCommitment([EV1]),
          removed_count: 1,
        },
      ];

  const planBody = buildPlanBody(archivePlan);
  const execCommitment = planBody.execution_plan_commitment;

  const manifest = ArchiveSettlementManifestSchema.parse({
    schema: 'gp-archive-settlement-manifest-v1',
    settlement_id: sid,
    previous_settlement_id: null,
    previous_settlement_commitment: null,
    activation_id: ACTIVATION_ID,
    erasure_request_id: REQUEST_ID,
    erasure_credential_id: CREDENTIAL_ID,
    execution_plan_commitment: execCommitment,
    source_cas: {
      archive_keys_sha256: KEYS_OLD,
      enc_ciphertext_sha256: { [P0]: H0, [P1]: Q0 },
    },
    actions,
    transaction_id: 'txn-1',
    phase: 'committed',
    created_at: ISO,
    updated_at: ISO,
  });
  const manifestCommitment = computeSettlementManifestCommitment(manifest);

  const newPointer = {
    current_settlement_id: sid,
    current_commitment: manifestCommitment,
    previous_settlement_id: null,
    previous_settlement_commitment: null,
  };

  const txnObj = ArchiveTransactionJsonSchema.parse({
    schema: 'gp-archive-txn-v1',
    transaction_id: 'txn-1',
    phase: 'committing',
    settlement_id: sid,
    erasure_request_id: REQUEST_ID,
    erasure_credential_id: CREDENTIAL_ID,
    execution_plan_commitment: execCommitment,
    old_pointer: null,
    new_pointer: newPointer,
    stage_sha: {
      enc: { [P0]: bothNone ? H0 : H1, [P1]: Q0 },
      archive_keys: bothNone ? KEYS_OLD : KEYS_NEW,
      manifest: manifestCommitment,
    },
    formal_sha: {
      enc_ciphertext: { [P0]: bothNone ? H0 : H1, [P1]: Q0 },
      archive_keys: bothNone ? KEYS_OLD : KEYS_NEW,
    },
    created_at: ISO,
    updated_at: ISO,
  });

  const acceptance = acceptArchiveSettlement({
    transaction: txnObj,
    manifest,
    planBody,
  });

  return { sid, manifest, manifestCommitment, archivePlan, txnObj, planBody, acceptance };
}

describe('archive transaction.json 与 commit-forward 步骤', () => {
  it('合法 Schema', () => {
    expect(ArchiveTransactionJsonSchema.safeParse(txnRaw()).success).toBe(true);
  });

  it('new_pointer.current_settlement_id 不等于 settlement_id 拒绝', () => {
    expect(
      ArchiveTransactionJsonSchema.safeParse(
        txnRaw({ new_pointer: { ...(txnRaw().new_pointer), current_settlement_id: uuid() } }),
      ).success,
    ).toBe(false);
  });

  it('old_pointer=null 但 new previous 非 null 拒绝', () => {
    const base = txnRaw();
    expect(
      ArchiveTransactionJsonSchema.safeParse({
        ...base,
        new_pointer: { ...base.new_pointer, previous_settlement_id: uuid() },
      }).success,
    ).toBe(false);
  });

  it('old_pointer 在场但 new previous 不对应 old current 拒绝', () => {
    const sid = uuid();
    const oldPointer = {
      current_settlement_id: uuid(),
      current_commitment: H0,
      previous_settlement_id: null,
      previous_settlement_commitment: null,
    };
    const good = ArchiveTransactionJsonSchema.safeParse(
      txnRaw({
        settlement_id: sid,
        old_pointer: oldPointer,
        new_pointer: {
          current_settlement_id: sid,
          current_commitment: HEX,
          previous_settlement_id: oldPointer.current_settlement_id,
          previous_settlement_commitment: H0,
        },
      }),
    );
    expect(good.success).toBe(true);

    const bad = ArchiveTransactionJsonSchema.safeParse(
      txnRaw({
        settlement_id: sid,
        old_pointer: oldPointer,
        new_pointer: {
          current_settlement_id: sid,
          current_commitment: HEX,
          previous_settlement_id: uuid(),
          previous_settlement_commitment: H0,
        },
      }),
    );
    expect(bad.success).toBe(false);
  });

  it('stage_sha 任意文件名 / 缺必须制品拒绝；formal enc 缺 purpose 拒绝', () => {
    expect(
      ArchiveTransactionJsonSchema.safeParse(txnRaw({ stage_sha: { s1: HEX } })).success,
    ).toBe(false);
    expect(
      ArchiveTransactionJsonSchema.safeParse(
        txnRaw({
          formal_sha: { enc_ciphertext: { [P0]: H1 }, archive_keys: KEYS_NEW },
        }),
      ).success,
    ).toBe(false);
  });

  it('未推进时按固定顺序给出全部步骤', () => {
    const { acceptance } = buildAcceptance();
    const steps = nextArchiveForwardSteps(acceptance, {
      enc_ciphertext: { [P0]: H0, [P1]: Q0 },
      archive_keys: KEYS_OLD,
      manifest_written: false,
      pointer_switched: false,
      txn_cleaned: false,
    });
    expect(steps).toEqual([
      `rename_enc:${P0}`,
      'rename_keys',
      'write_manifest',
      'switch_pointer',
    ]);
  });

  it('pointer 已切、txn 未清 → 仅 cleanup_txn', () => {
    const { acceptance } = buildAcceptance();
    const steps = nextArchiveForwardSteps(acceptance, {
      enc_ciphertext: { [P0]: H1, [P1]: Q0 },
      archive_keys: KEYS_NEW,
      manifest_written: true,
      pointer_switched: true,
      txn_cleaned: false,
    });
    expect(steps).toEqual(['cleanup_txn']);
  });
});

/* ================= acceptArchiveSettlement 唯一联合验收 ================= */

describe('acceptArchiveSettlement 唯一联合验收', () => {
  function accept(
    parts: ReturnType<typeof buildAcceptance>,
    over: Record<string, unknown> = {},
  ) {
    return acceptArchiveSettlement({
      transaction: parts.txnObj,
      manifest: parts.manifest,
      planBody: parts.planBody,
      ...over,
    });
  }

  it('both-none 与 reseed 两变体均通过', () => {
    expect(() => accept(buildAcceptance({ bothNone: true }))).not.toThrow();
    expect(() => accept(buildAcceptance())).not.toThrow();
  });

  it('权威 PlanBody 缺/空 archive_plan（必须完整双 purpose）→ 拒绝', () => {
    const p = buildAcceptance({ bothNone: true });
    expect(() => accept(p, { planBody: buildPlanBody([]) })).toThrow();
    expect(() => accept(p, { planBody: buildPlanBody(undefined) })).toThrow();
  });

  it('权威 PlanBody 缺 erasure_credential_id → 拒绝', () => {
    const p = buildAcceptance();
    const noCred = buildPlanBody(p.archivePlan);
    delete (noCred as Record<string, unknown>).erasure_credential_id;
    expect(() => accept(p, { planBody: noCred })).toThrow();
  });

  it('身份（txn/manifest request/credential/exec 与权威 PlanBody 不符）→ 拒绝', () => {
    const p = buildAcceptance();
    // txn request / credential / exec 不符
    expect(() =>
      accept(p, { transaction: { ...p.txnObj, erasure_request_id: uuid() } }),
    ).toThrow();
    expect(() =>
      accept(p, { transaction: { ...p.txnObj, erasure_credential_id: uuid() } }),
    ).toThrow();
    expect(() =>
      accept(p, { transaction: { ...p.txnObj, execution_plan_commitment: H1 } }),
    ).toThrow();
    // manifest request / credential / exec 不符
    expect(() =>
      accept(p, { manifest: { ...p.manifest, erasure_request_id: uuid() } }),
    ).toThrow();
    expect(() =>
      accept(p, { manifest: { ...p.manifest, erasure_credential_id: uuid() } }),
    ).toThrow();
    expect(() =>
      accept(p, { manifest: { ...p.manifest, execution_plan_commitment: H1 } }),
    ).toThrow();
  });

  it('manifest settlement_id / transaction_id 与 transaction 不符 → 拒绝', () => {
    const p = buildAcceptance();
    expect(() =>
      accept(p, { manifest: { ...p.manifest, settlement_id: uuid() } }),
    ).toThrow();
    expect(() =>
      accept(p, { manifest: { ...p.manifest, transaction_id: 'txn-other' } }),
    ).toThrow();
  });

  it('new_pointer 不锚定 manifest（commitment 漂移）→ 拒绝', () => {
    const p = buildAcceptance();
    const badTxn = {
      ...p.txnObj,
      new_pointer: { ...p.txnObj.new_pointer, current_commitment: H1 },
    };
    expect(() => accept(p, { transaction: badTxn })).toThrow();
  });

  it('manifest 与 archive_plan 不匹配（reseed 却缺 action）→ 拒绝', () => {
    const p = buildAcceptance();
    expect(() => accept(p, { manifest: { ...p.manifest, actions: [] } })).toThrow();
  });

  it('archive_plan removed_event_ids 非 UUID / 重复 / none 非空 → 拒绝', () => {
    const p = buildAcceptance();
    expect(() =>
      accept(p, {
        planBody: buildPlanBody([
          { ...p.archivePlan[0], removed_event_ids: ['not-a-uuid'] },
          p.archivePlan[1],
        ]),
      }),
    ).toThrow();
    expect(() =>
      accept(p, {
        planBody: buildPlanBody([
          { ...p.archivePlan[0], removed_event_ids: [EV1, EV1] },
          p.archivePlan[1],
        ]),
      }),
    ).toThrow();
    expect(() =>
      accept(p, {
        planBody: buildPlanBody([
          { ...p.archivePlan[0], action: 'none', removed_event_ids: [EV1] },
          p.archivePlan[1],
        ]),
      }),
    ).toThrow();
  });

  /* ----------------------- 复验卡四类负向探针（P0-1/2/3） ----------------------- */

  it('P0-1：替换 archive_plan 但保留原 commitment 字符串 → 重算不符拒绝', () => {
    const p = buildAcceptance();
    const swapped = structuredClone(p.planBody);
    // 形状合法地把 P0 改为 none，但刻意不重算 commitment（保留原字符串）
    swapped.archive_plan = [
      { ...p.archivePlan[0], action: 'none', removed_event_ids: [] },
      p.archivePlan[1],
    ];
    expect(swapped.execution_plan_commitment).toBe(p.planBody.execution_plan_commitment);
    expect(() => accept(p, { planBody: swapped })).toThrow();
  });

  it('P0-2：伪造 acceptance（非 accept 返回）→ nextArchiveForwardSteps 拒绝', () => {
    const p = buildAcceptance();
    const forged = {
      transaction: p.txnObj,
      manifest: p.manifest,
      archivePlan: p.archivePlan,
    };
    expect(() =>
      nextArchiveForwardSteps(forged as never, {
        enc_ciphertext: { [P0]: H0, [P1]: Q0 },
        archive_keys: KEYS_OLD,
        manifest_written: false,
        pointer_switched: false,
        txn_cleaned: false,
      }),
    ).toThrow(/acceptArchiveSettlement/);
  });

  it('P0-3a：篡改 stage_sha.manifest → 拒绝', () => {
    const p = buildAcceptance();
    const badTxn = {
      ...p.txnObj,
      stage_sha: { ...p.txnObj.stage_sha, manifest: H1 },
    };
    expect(() => accept(p, { transaction: badTxn })).toThrow();
  });

  it('P0-3b：篡改 formal enc（reseed 落旧 SHA / none 落错 SHA）→ 拒绝', () => {
    const p = buildAcceptance();
    // reseed P0 应=H1；落旧 H0
    const badReseed = {
      ...p.txnObj,
      formal_sha: {
        ...p.txnObj.formal_sha,
        enc_ciphertext: { [P0]: H0, [P1]: Q0 },
      },
    };
    expect(() => accept(p, { transaction: badReseed })).toThrow();
    // none P1 应保持 Q0；落错 H1
    const badNone = {
      ...p.txnObj,
      formal_sha: {
        ...p.txnObj.formal_sha,
        enc_ciphertext: { [P0]: H1, [P1]: H1 },
      },
    };
    expect(() => accept(p, { transaction: badNone })).toThrow();
  });

  it('P0-3c：篡改 stage_sha.enc（reseed/none 两 purpose）→ 拒绝', () => {
    const p = buildAcceptance();
    // reseed P0 stage enc 应=H1；落旧 H0
    const badReseedStage = {
      ...p.txnObj,
      stage_sha: {
        ...p.txnObj.stage_sha,
        enc: { [P0]: H0, [P1]: Q0 },
      },
    };
    expect(() => accept(p, { transaction: badReseedStage })).toThrow();
    // none P1 stage enc 应保持 Q0；落错 H1
    const badNoneStage = {
      ...p.txnObj,
      stage_sha: {
        ...p.txnObj.stage_sha,
        enc: { [P0]: H1, [P1]: H1 },
      },
    };
    expect(() => accept(p, { transaction: badNoneStage })).toThrow();
  });

  it('P0-3d：篡改 stage_sha.archive_keys（与 formal 不同一制品）→ 拒绝', () => {
    const p = buildAcceptance();
    const badKeysStage = {
      ...p.txnObj,
      stage_sha: { ...p.txnObj.stage_sha, archive_keys: KEYS_OLD },
    };
    expect(() => accept(p, { transaction: badKeysStage })).toThrow();
  });

  it('P0-3e：篡改 manifest.source_cas enc 旧前像 → 拒绝', () => {
    const p = buildAcceptance();
    // P0 旧前像应=H0；改成 H1（形状仍合法，对账失败）
    const badSource = {
      ...p.manifest,
      source_cas: {
        ...p.manifest.source_cas,
        enc_ciphertext_sha256: { [P0]: H1, [P1]: Q0 },
      },
    };
    expect(() => accept(p, { manifest: badSource })).toThrow();
  });
});

/* =========================== 明文删除 manifest =========================== */

function deleteLocator(over: Record<string, unknown> = {}) {
  return {
    kind: 'local_file',
    rel: 'gp-backup-temp.json',
    before_sha256: HEX,
    state: 'pending',
    ...over,
  };
}

function deleteDoc(over: Record<string, unknown> = {}) {
  return {
    schema: 'gp-erasure-delete-manifest-v1',
    erasure_request_id: REQUEST_ID,
    erasure_credential_id: CREDENTIAL_ID,
    execution_plan_commitment: HEX,
    locators: [deleteLocator()],
    phase: 'prepared',
    created_at: ISO,
    updated_at: ISO,
    ...over,
  };
}

describe('明文删除 manifest', () => {
  it('合法 / 路径逃逸拒绝', () => {
    expect(ErasureDeleteManifestSchema.safeParse(deleteDoc()).success).toBe(true);
    expect(
      ErasureDeleteManifestSchema.safeParse(
        deleteDoc({ locators: [deleteLocator({ rel: '../x.json' })] }),
      ).success,
    ).toBe(false);
  });

  it('kind 封闭枚举：未知 kind 拒绝', () => {
    expect(
      ErasureDeleteManifestSchema.safeParse(
        deleteDoc({ locators: [deleteLocator({ kind: 'plaintext_temp' })] }),
      ).success,
    ).toBe(false);
  });

  it('(kind,rel) 重复拒绝', () => {
    expect(
      ErasureDeleteManifestSchema.safeParse(
        deleteDoc({ locators: [deleteLocator(), deleteLocator({ state: 'deleted' })] }),
      ).success,
    ).toBe(false);
  });

  it('phase=committed 但存在 pending locator 拒绝', () => {
    expect(
      ErasureDeleteManifestSchema.safeParse(deleteDoc({ phase: 'committed' })).success,
    ).toBe(false);
  });

  it('承诺确定；全部收敛才 committed', () => {
    const converged = ErasureDeleteManifestSchema.parse(
      deleteDoc({
        phase: 'committed',
        locators: [deleteLocator({ state: 'deleted' })],
      }),
    );
    expect(computeDeleteManifestCommitment(converged)).toMatch(/^[0-9a-f]{64}$/);
    expect(deleteManifestConverged(converged)).toBe(true);

    const pending = ErasureDeleteManifestSchema.parse(deleteDoc());
    expect(deleteManifestConverged(pending)).toBe(false);
  });
});

/* ===================== 阶段 6–8 stage result 账实闭合 ===================== */

const PLAN_COMMITTED = { prepared_at: ISO, journal_phase: 'prepared' as const };

function stageResults(extra: Record<string, unknown>) {
  return ErasureStageResultsSchema.safeParse({ plan_committed: PLAN_COMMITTED, ...extra });
}

function backupsResult(over: Record<string, unknown> = {}) {
  return {
    completed_at: ISO,
    credential_id: CREDENTIAL_ID,
    revoked_backup_ids: [REQUEST_ID],
    revoked_count: 1,
    backup_registry_committed_sha256: HEX,
    delete_manifest_commitment: HEX,
    plaintext_deleted_count: 0,
    active_remaining: 2,
    ...over,
  };
}

function purposeResult(over: Record<string, unknown> = {}) {
  return {
    purpose: P0,
    kind: 'none',
    old_key_id: 'k0',
    new_key_id: null,
    new_ciphertext_sha256: null,
    removed_count: 0,
    ...over,
  };
}

function archivesResult(over: Record<string, unknown> = {}) {
  return {
    completed_at: ISO,
    settlement_id: uuid(),
    settlement_manifest_sha256: HEX,
    per_purpose: [purposeResult(), { ...purposeResult(), purpose: P1, old_key_id: 'p0' }],
    double_revoked: false,
    ...over,
  };
}

function quarantineResult(over: Record<string, unknown> = {}) {
  return {
    completed_at: ISO,
    records_removed: 0,
    remaining_count: 1,
    whole_deleted: false,
    // D3b-4 hardening：隔离组"从未建立"与"整包删除"是两回事，单列 group_absent
    group_absent: false,
    resealed: false,
    expected_after_records_commitment: HEX,
    quarantine_after: { kind: 'file', quarantine_file_sha256: HEX },
    ...over,
  };
}

describe('阶段 6–8 结果账实闭合', () => {
  it('backups：revoked_count 必须等于 revoked_backup_ids.length', () => {
    expect(stageResults({ backups_settled: backupsResult() }).success).toBe(true);
    expect(
      stageResults({ backups_settled: backupsResult({ revoked_count: 2 }) }).success,
    ).toBe(false);
    expect(
      stageResults({
        backups_settled: backupsResult({ revoked_backup_ids: [uuid(), uuid()], revoked_count: 1 }),
      }).success,
    ).toBe(false);
  });

  it('archives：per_purpose 必须唯一且按固定顺序', () => {
    expect(stageResults({ archives_settled: archivesResult() }).success).toBe(true);
    const swapped = archivesResult();
    swapped.per_purpose = [swapped.per_purpose[1], swapped.per_purpose[0]] as never;
    expect(stageResults({ archives_settled: swapped }).success).toBe(false);
  });

  it('archives：double_revoked 当且仅当两个 purpose revoke_whole', () => {
    const double = archivesResult({
      double_revoked: true,
      per_purpose: [
        purposeResult({ kind: 'revoke_whole', removed_count: 1 }),
        { purpose: P1, kind: 'revoke_whole', old_key_id: 'p0', new_key_id: null, new_ciphertext_sha256: null, removed_count: 1 },
      ],
    });
    expect(stageResults({ archives_settled: double }).success).toBe(true);

    expect(
      stageResults({ archives_settled: archivesResult({ double_revoked: true }) }).success,
    ).toBe(false);

    const falseDouble = archivesResult({
      double_revoked: false,
      per_purpose: [
        purposeResult({ kind: 'revoke_whole', removed_count: 1 }),
        { purpose: P1, kind: 'revoke_whole', old_key_id: 'p0', new_key_id: null, new_ciphertext_sha256: null, removed_count: 1 },
      ],
    });
    expect(stageResults({ archives_settled: falseDouble }).success).toBe(false);
  });

  it('quarantine：whole_deleted 与 resealed 互斥，after 分支一致', () => {
    expect(stageResults({ quarantine_cleaned: quarantineResult() }).success).toBe(true);

    expect(
      stageResults({
        quarantine_cleaned: quarantineResult({ whole_deleted: true, resealed: true }),
      }).success,
    ).toBe(false);

    // whole_deleted → absence、remaining 0
    expect(
      stageResults({
        quarantine_cleaned: quarantineResult({
          whole_deleted: true,
          remaining_count: 0,
          quarantine_after: { kind: 'absence', quarantine_absence_marker: HEX },
        }),
      }).success,
    ).toBe(true);
    expect(
      stageResults({
        quarantine_cleaned: quarantineResult({
          whole_deleted: true,
          remaining_count: 0,
          quarantine_after: { kind: 'file', quarantine_file_sha256: HEX },
        }),
      }).success,
    ).toBe(false);
    expect(
      stageResults({
        quarantine_cleaned: quarantineResult({ whole_deleted: true, remaining_count: 1 }),
      }).success,
    ).toBe(false);

    // absence 分支但 resealed=true 拒绝；file 分支但 whole_deleted=true 拒绝
    expect(
      stageResults({
        quarantine_cleaned: quarantineResult({
          whole_deleted: true,
          resealed: true,
          remaining_count: 0,
          quarantine_after: { kind: 'absence', quarantine_absence_marker: HEX },
        }),
      }).success,
    ).toBe(false);

    // D3b-4：group_absent（组从未建立）必须 absence + 未 resealed + 剩余 0，
    // 且**不得**同时声称删了整包
    expect(
      stageResults({
        quarantine_cleaned: quarantineResult({
          group_absent: true,
          whole_deleted: false,
          remaining_count: 0,
          quarantine_after: { kind: 'absence', quarantine_absence_marker: HEX },
        }),
      }).success,
    ).toBe(true);
    expect(
      stageResults({
        quarantine_cleaned: quarantineResult({
          group_absent: true,
          whole_deleted: true,
          remaining_count: 0,
          quarantine_after: { kind: 'absence', quarantine_absence_marker: HEX },
        }),
      }).success,
    ).toBe(false);
    expect(
      stageResults({
        quarantine_cleaned: quarantineResult({
          group_absent: true,
          resealed: true,
          remaining_count: 0,
          quarantine_after: { kind: 'file', quarantine_file_sha256: HEX },
        }),
      }).success,
    ).toBe(false);
  });
});

/* ============ closeout：恢复 stage SHA / archive_plan 对账 / pointer 锚定（P0-A/B/C） ============ */

describe('P0-A 恢复分类 stage SHA 核对', () => {
  it('formal=expected + stage=expected → commit-forward', () => {
    expect(
      classify({
        journal: journal({ phase: 'committed' }) as never,
        formalSha: EXP,
        stageSha: EXP,
      }).decision,
    ).toBe('commit_forward_after_rename');
  });

  it('formal=expected 但 stage 为第三方 SHA → indeterminate（禁止采用新 live）', () => {
    expect(
      classify({
        journal: journal({ phase: 'committed' }) as never,
        formalSha: EXP,
        stageSha: 'e'.repeat(64),
      }).decision,
    ).toBe('recovery_indeterminate');
  });
});

function archivePlanEntry(over: Record<string, unknown> = {}) {
  return {
    purpose: P0,
    action: 'revoke_whole' as const,
    removed_event_ids: [EV1],
    removed_provenance_refs: 0,
    old_key_id: 'k0',
    old_ciphertext_sha256: H0,
    ...over,
  };
}

function validArchivePlan() {
  return [
    archivePlanEntry(),
    {
      purpose: P1,
      action: 'none' as const,
      removed_event_ids: [],
      removed_provenance_refs: 0,
      old_key_id: 'p0',
      old_ciphertext_sha256: Q0,
    },
  ];
}

/** 与 archive_plan（P0 revoke_whole，removed_event_ids=[EV1]）匹配的 manifest action */
const matchingRevoke = revokeAction(P0, {
  removed_event_ids_commitment: computeRemovedEventIdsCommitment([EV1]),
  removed_count: 1,
});

describe('P0-B archive_plan Schema 与 manifest 对账', () => {
  it('archive_plan 双 purpose 固定顺序合法', () => {
    expect(ErasureArchivePlanSchema.safeParse(validArchivePlan()).success).toBe(true);
  });

  it('archive_plan 缺 purpose / 乱序 / 重复拒绝', () => {
    expect(ErasureArchivePlanSchema.safeParse([archivePlanEntry()]).success).toBe(false);
    const reversed = [
      {
        purpose: P1,
        action: 'none',
        removed_event_ids: [],
        removed_provenance_refs: 0,
        old_key_id: 'p0',
        old_ciphertext_sha256: Q0,
      },
      archivePlanEntry(),
    ];
    expect(ErasureArchivePlanSchema.safeParse(reversed).success).toBe(false);
    expect(
      ErasureArchivePlanSchema.safeParse([
        archivePlanEntry(),
        archivePlanEntry({ old_key_id: 'k2' }),
      ]).success,
    ).toBe(false);
  });

  it('manifest actions 与 archive_plan 一致 → 通过', () => {
    const { ordered } = buildChain([{ actions: [matchingRevoke] }]);
    expect(() => assertManifestMatchesArchivePlan(ordered[0], validArchivePlan())).not.toThrow();
  });

  it('plan 非 none 但 manifest 缺 action → 拒绝', () => {
    const { ordered } = buildChain([{ actions: [] }]);
    expect(() => assertManifestMatchesArchivePlan(ordered[0], validArchivePlan())).toThrow();
  });

  it('plan none 但 manifest 多出 action → 拒绝', () => {
    const p1Revoke = revokeAction(P1, {
      old_key_id: 'p0',
      old_ciphertext_sha256: Q0,
      removed_event_ids_commitment: computeRemovedEventIdsCommitment([EV1]),
    });
    const { ordered } = buildChain([{ actions: [matchingRevoke, p1Revoke] }]);
    expect(() => assertManifestMatchesArchivePlan(ordered[0], validArchivePlan())).toThrow();
  });

  it('kind 不一致（plan revoke_whole，manifest reseed）→ 拒绝', () => {
    const wrongKind = reseedAction(P0, {
      removed_event_ids_commitment: computeRemovedEventIdsCommitment([EV1]),
      removed_count: 1,
    });
    const { ordered } = buildChain([{ actions: [wrongKind] }]);
    expect(() => assertManifestMatchesArchivePlan(ordered[0], validArchivePlan())).toThrow();
  });

  it('removed_event_ids_commitment 不一致 → 拒绝', () => {
    const bad = revokeAction(P0, { removed_event_ids_commitment: HEX, removed_count: 1 });
    const { ordered } = buildChain([{ actions: [bad] }]);
    expect(() => assertManifestMatchesArchivePlan(ordered[0], validArchivePlan())).toThrow();
  });

  it('old key / old sha 前像不一致 → 拒绝', () => {
    const badKey = revokeAction(P0, {
      old_key_id: 'kx',
      removed_event_ids_commitment: computeRemovedEventIdsCommitment([EV1]),
      removed_count: 1,
    });
    const c1 = buildChain([{ actions: [badKey] }]);
    expect(() => assertManifestMatchesArchivePlan(c1.ordered[0], validArchivePlan())).toThrow();

    const badSha = revokeAction(P0, {
      old_ciphertext_sha256: H1,
      removed_event_ids_commitment: computeRemovedEventIdsCommitment([EV1]),
      removed_count: 1,
    });
    const c2 = buildChain([{ actions: [badSha] }]);
    expect(() => assertManifestMatchesArchivePlan(c2.ordered[0], validArchivePlan())).toThrow();
  });

  it('removed_count 不一致 → 拒绝', () => {
    const bad = revokeAction(P0, {
      removed_event_ids_commitment: computeRemovedEventIdsCommitment([EV1]),
      removed_count: 2,
    });
    const { ordered } = buildChain([{ actions: [bad] }]);
    expect(() => assertManifestMatchesArchivePlan(ordered[0], validArchivePlan())).toThrow();
  });
});

describe('P0-C pointer 锚定 manifest', () => {
  it('assertPointerAnchorsManifest：一致通过', () => {
    const { pointer, ordered } = buildChain([{ actions: [matchingRevoke] }]);
    expect(() => assertPointerAnchorsManifest(pointer, ordered[0])).not.toThrow();
  });

  it('current_commitment / current_settlement_id / previous 字段不一致 → 拒绝', () => {
    const { pointer, ordered } = buildChain([{ actions: [matchingRevoke] }]);
    const manifest = ordered[0];
    expect(() =>
      assertPointerAnchorsManifest({ ...pointer, current_commitment: H1 }, manifest),
    ).toThrow();
    expect(() =>
      assertPointerAnchorsManifest({ ...pointer, current_settlement_id: uuid() }, manifest),
    ).toThrow();
    expect(() =>
      assertPointerAnchorsManifest({ ...pointer, previous_settlement_commitment: H1 }, manifest),
    ).toThrow();
  });

  it('walk：pointer.current_commitment 与 manifest 承诺不一致 fail-closed', () => {
    const { pointer, manifestsById } = buildChain([{ actions: [] }]);
    const badPointer = { ...pointer, current_commitment: H1 };
    expect(() =>
      walkSettlementChain({
        pointer: badPointer,
        manifestsById,
        expectedActivationId: ACTIVATION_ID,
      }),
    ).toThrow();
  });
});
