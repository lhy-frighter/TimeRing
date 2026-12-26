/**
 * D3b-0 擦除协调器纯函数层契约测试（零 IO）。
 * 覆盖：RFC 2104 HMAC 已知向量与三域承诺、永久 Receipt/证据体四态验证、
 * journal 信封严格解析、恢复矩阵、不可伪造能力票据、成员证据/drift、入向引用闭包、
 * 矩阵安全下限、保守备份选择、Q9 命令键分类、治理自清理定位、新审计事件投影。
 */
import { describe, it, expect } from 'vitest';
import { createEvent, EventTypeEnum } from '../schema/events';
import {
  hmacSha256Hex,
  domainHmacHex,
  ERASURE_HMAC_DOMAINS,
  ERASURE_HMAC_ALG,
  generateErasureHmacKey,
  timingSafeEqualHex,
} from '../schema/erasure-hmac';
import {
  issueErasureReceipt,
  verifyErasureReceipt,
  toUnsignedReceipt,
  ErasureEvidenceBodySchema,
  type ErasureEvidenceBody,
} from '../schema/erasure-receipt';
import {
  parseErasureJournalEvidence,
  classifyErasureRecovery,
  ErasurePlanBodySchema,
  ERASURE_PLAN_STAGES,
  createInitialStageBitmap,
  createInitialStageResults,
  computeErasurePlanExecutionCommitment,
  executionPlanFromPlanBody,
  type ErasurePlanBody,
} from '../schema/erasure-journal';
import {
  classifyObjectMembership,
  detectErasureScopeDrift,
  assertErasureScopePlanReady,
  buildErasureScopeSnapshot,
  computeInboundReferenceClosure,
  diffErasureCoverageMatrix,
  validateHardDeleteGroupCoverage,
  HARD_DELETE_REQUIRED_GROUPS,
  EXTENDED_ERASURE_LOCATIONS,
  selectBackupsForRevocation,
  classifyCommandKeys,
  assertNoBlockingCommandKeys,
  locateGovernanceSelfCleanup,
  type ErasureScopeSnapshot,
} from '../schema/erasure-closure';
import { createErasureCapabilityRegistry } from '../schema/erasure-capability';
import { projectLegacyEvent } from '../schema/event-registry';
import { parseEventPayloadInput } from '../schema/event-payload-schemas';
import { REDACTION_SYSTEM_OBJECT_ID } from '../schema/event-redaction';
import type { AnyObject } from '../schema/objects';
import type { EventTriple } from '../schema/event-layers';

const RID = '22222222-2222-4222-8222-222222222222';
const OID = '33333333-3333-4333-8333-333333333333';
const TID = '44444444-4444-4444-8444-444444444444';
const EID = '55555555-5555-4555-8555-555555555555';
const ISO = '2026-09-17T08:00:00.000Z';
const H64 = 'a'.repeat(64);

function obj(partial: Record<string, unknown>): AnyObject {
  return partial as unknown as AnyObject;
}

function createdTriple(eventId: string, seq: number, objectId: string): EventTriple {
  return {
    envelope: {
      event_id: eventId,
      ledger_seq: seq,
      event_type_family: 'lifecycle',
      event_type_envelope_safe: 'created',
      occurred_at: ISO,
      actor_class: 'user',
      source_class: 'user',
      envelope_schema_version: 2,
      has_link_body: true,
      has_content_body: false,
      audit_token: eventId,
      audit_metadata: null,
    },
    link: { link_status: 'present', link_kind: 'lifecycle', object_id: objectId } as never,
    body: null,
  } as unknown as EventTriple;
}

/* ------------------------------- 1) HMAC ------------------------------- */

describe('D3b-0 HMAC-SHA256（RFC 2104 / 4231 已知向量）', () => {
  it('RFC 4231 case 1：key=0x0b×20, data="Hi There"', () => {
    const key = new Uint8Array(20).fill(0x0b);
    const msg = new TextEncoder().encode('Hi There');
    expect(hmacSha256Hex(key, msg)).toBe(
      'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7',
    );
  });

  it('RFC 4231 case 2：key="Jefe", data="what do ya want for nothing?"', () => {
    const key = new TextEncoder().encode('Jefe');
    const msg = new TextEncoder().encode('what do ya want for nothing?');
    expect(hmacSha256Hex(key, msg)).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
  });

  it('三域隔离：同值不同域产生不同承诺；键序不同的同语义值承诺相同', () => {
    const { keyBytes } = generateErasureHmacKey();
    const scopeA = domainHmacHex(keyBytes, ERASURE_HMAC_DOMAINS.scope, { a: 1, b: 2 });
    const scopeB = domainHmacHex(keyBytes, ERASURE_HMAC_DOMAINS.scope, { b: 2, a: 1 });
    const evidence = domainHmacHex(keyBytes, ERASURE_HMAC_DOMAINS.evidence, { a: 1, b: 2 });
    expect(scopeA).toBe(scopeB); // canonical 键排序
    expect(scopeA).not.toBe(evidence); // 域分隔防重放
  });

  it('篡改任一字节即验签失败；constant-time 比较长度不同返回 false', () => {
    const { keyBytes } = generateErasureHmacKey();
    const good = domainHmacHex(keyBytes, ERASURE_HMAC_DOMAINS.receipt, { x: 1 });
    expect(timingSafeEqualHex(good, good.slice(0, -1) + (good.endsWith('0') ? '1' : '0'))).toBe(false);
    expect(timingSafeEqualHex(good, good.slice(0, -2))).toBe(false);
    expect(timingSafeEqualHex(good, good)).toBe(true);
  });

  it('密钥记录带固定 alg 与随机 key_id', () => {
    const { record } = generateErasureHmacKey(() => ISO);
    expect(record.alg).toBe(ERASURE_HMAC_ALG);
    expect(record.created_at).toBe(ISO);
    expect(record.key_id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

/* --------------------------- 2) Receipt / Evidence --------------------------- */

function buildEvidence(): ErasureEvidenceBody {
  return {
    schema: 'gp-erasure-evidence-v1',
    erasure_request_id: RID,
    scope_descriptor: { scope_kind: 'single_object', subject_ref: `action:${OID}` },
    targets: [{ event_id: EID, tombstone_token: crypto.randomUUID(), object_id: OID, disposition: 'redact_body_and_link' }],
    unlinked_references: [{ object_id: crypto.randomUUID(), field: 'commitment_ref_id', action: 'set_null' }],
    revoked_backups: [{ backup_id: 'backup-1', credential_id: 'cred-1' }],
    archive_entries: [{ purpose: 'gp-legacy-inline-archive', key_id: 'archive-key-1', action: 'revoked' }],
    planning_counts: {
      target_objects: 1,
      target_events: 1,
      inbound_references: 1,
      command_keys: 0,
      backups: 1,
      archive_purposes: 1,
    },
  };
}

function issue(hardDelete = false) {
  const { record, keyBytes } = generateErasureHmacKey(() => ISO);
  const evidence = buildEvidence();
  const { receipt } = issueErasureReceipt({
    erasure_request_id: RID,
    scope_kind: 'single_object',
    scopeDescriptor: evidence.scope_descriptor,
    cutoff_event_seq: 20,
    cutoff_generation: 11,
    head_at_execution: { generation: 10, next_event_seq: 20 },
    hard_delete: hardDelete,
    groups: [
      { group: 'authoritative_business_content', kind: 'growth_object', result: 'cleaned', counts: { objects: 1 } },
      { group: 'backup_and_recovery', kind: 'backup', result: 'revoked', counts: { backups: 1 } },
    ],
    evidence_ref: 'erasure-evidence.enc',
    evidence,
    legacy_archive_status: { inline: 'revoked', provenance: 'untouched' },
    backup_status: { active_remaining: 0, revoked_count: 1, plaintext_deleted_count: 0 },
    key: keyBytes,
    keyRecord: record,
    now: () => ISO,
  });
  return { receipt, evidence, keyBytes };
}

describe('D3b-0 永久完成回执 / 证据体', () => {
  it('永久回执不含 subject_ref 与任何目标身份枚举', () => {
    const { receipt } = issue();
    const json = JSON.stringify(receipt);
    expect(json).not.toContain(OID);
    expect(json).not.toContain(EID);
    expect(json).not.toContain('backup-1');
    expect(json).not.toContain('subject_ref');
    expect(receipt.credential.hmac).toMatch(/^[0-9a-f]{64}$/);
  });

  it('未签名回执不含 credential.hmac（无自引用）', () => {
    const { receipt } = issue();
    const unsigned = toUnsignedReceipt(receipt);
    expect(unsigned.credential).not.toHaveProperty('hmac');
    expect(unsigned.credential.alg).toBe(ERASURE_HMAC_ALG);
  });

  it('四态验证：verified / evidence_revoked / evidence_absent / key_unavailable', () => {
    const { receipt, evidence, keyBytes } = issue();
    expect(verifyErasureReceipt({ receipt, hmacKey: keyBytes, evidenceBody: evidence })).toEqual({
      ok: true,
      state: 'verified',
    });
    expect(verifyErasureReceipt({ receipt, hmacKey: keyBytes, evidenceBody: 'revoked' })).toEqual({
      ok: true,
      state: 'evidence_revoked',
    });
    // 证据体缺失的语义由回执自身 hard_delete 声明决定（D3b-4）：
    // 非硬删除缺失 = evidence_absent（异常缺失）；硬删除收敛删除后 = evidence_revoked（预期稳定态）。
    expect(verifyErasureReceipt({ receipt, hmacKey: keyBytes, evidenceBody: null })).toEqual({
      ok: true,
      state: 'evidence_absent',
    });
    const hd = issue(true);
    expect(verifyErasureReceipt({ receipt: hd.receipt, hmacKey: hd.keyBytes, evidenceBody: null })).toEqual({
      ok: true,
      state: 'evidence_revoked',
    });
    expect(verifyErasureReceipt({ receipt, hmacKey: null, evidenceBody: evidence })).toEqual({
      ok: true,
      state: 'key_unavailable',
    });
  });

  it('篡改 receipt hmac → receipt_hmac_mismatch；篡改证据体 → evidence_commitment_mismatch', () => {
    const { receipt, evidence, keyBytes } = issue();
    const tampered = {
      ...receipt,
      credential: {
        ...receipt.credential,
        // 末位原本就是 0 时翻转成 1，否则篡改为 0，保证篡改一定生效（hmac 含随机证据体）
        hmac:
          receipt.credential.hmac.slice(0, -1) +
          (receipt.credential.hmac.endsWith('0') ? '1' : '0'),
      },
    };
    const r1 = verifyErasureReceipt({ receipt: tampered, hmacKey: keyBytes, evidenceBody: evidence });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toBe('receipt_hmac_mismatch');

    const tamperedEvidence: ErasureEvidenceBody = {
      ...evidence,
      targets: [{ ...evidence.targets[0], disposition: 'redact_link_only' }],
    };
    const r2 = verifyErasureReceipt({ receipt, hmacKey: keyBytes, evidenceBody: tamperedEvidence });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe('evidence_commitment_mismatch');
  });

  it('仍有 active 备份时拒绝签发 completed 回执', () => {
    const { record, keyBytes } = generateErasureHmacKey(() => ISO);
    const evidence = buildEvidence();
    expect(() =>
      issueErasureReceipt({
        erasure_request_id: RID,
        scope_kind: 'single_object',
        scopeDescriptor: evidence.scope_descriptor,
        cutoff_event_seq: 20,
        cutoff_generation: 11,
        head_at_execution: { generation: 10, next_event_seq: 20 },
        hard_delete: false,
        groups: [],
        evidence_ref: 'erasure-evidence.enc',
        evidence,
        legacy_archive_status: { inline: 'untouched', provenance: 'untouched' },
        backup_status: { active_remaining: 2, revoked_count: 0, plaintext_deleted_count: 0 },
        key: keyBytes,
        keyRecord: record,
        now: () => ISO,
      }),
    ).toThrow();
  });

  it('证据体严格 Schema：未知字段/超界被拒', () => {
    const e = buildEvidence() as Record<string, unknown>;
    expect(() => ErasureEvidenceBodySchema.omit({}).parse({ ...e, bogus: 1 })).toThrow();
  });

  it('P0-2 跨请求证据体错配 → ERR_ERASURE_EVIDENCE_MISMATCH，拒绝签票', () => {
    const { record, keyBytes } = generateErasureHmacKey(() => ISO);
    const evidence = buildEvidence();
    const otherRid = '66666666-6666-4666-8666-666666666666';
    let code: string | null = null;
    try {
      issueErasureReceipt({
        erasure_request_id: otherRid, // 与 evidence.erasure_request_id 不同
        scope_kind: 'single_object',
        scopeDescriptor: evidence.scope_descriptor,
        cutoff_event_seq: 20,
        cutoff_generation: 11,
        head_at_execution: { generation: 10, next_event_seq: 20 },
        hard_delete: false,
        groups: [],
        evidence_ref: 'erasure-evidence.enc',
        evidence,
        legacy_archive_status: { inline: 'untouched', provenance: 'untouched' },
        backup_status: { active_remaining: 0, revoked_count: 0, plaintext_deleted_count: 0 },
        key: keyBytes,
        keyRecord: record,
        now: () => ISO,
      });
    } catch (e) {
      code = (e as { code?: string }).code ?? null;
    }
    expect(code).toBe('ERR_ERASURE_EVIDENCE_MISMATCH');
  });

  it('P0-2 scope descriptor 与签票输入不一致（含 scope_kind 不一致）→ 拒绝签票', () => {
    const { record, keyBytes } = generateErasureHmacKey(() => ISO);
    const evidence = buildEvidence();
    const base = {
      erasure_request_id: RID,
      cutoff_event_seq: 20,
      cutoff_generation: 11,
      head_at_execution: { generation: 10, next_event_seq: 20 } as const,
      hard_delete: false,
      groups: [] as never[],
      evidence_ref: 'erasure-evidence.enc',
      evidence,
      legacy_archive_status: { inline: 'untouched' as const, provenance: 'untouched' as const },
      backup_status: { active_remaining: 0, revoked_count: 0, plaintext_deleted_count: 0 },
      key: keyBytes,
      keyRecord: record,
      now: () => ISO,
    };
    // descriptor 内容被换（subject_ref 指向别的对象）
    expect(
      (() => {
        try {
          issueErasureReceipt({
            ...base,
            scope_kind: 'single_object',
            scopeDescriptor: { scope_kind: 'single_object', subject_ref: `action:${TID}` },
          });
          return null;
        } catch (e) {
          return (e as { code?: string }).code ?? null;
        }
      })(),
    ).toBe('ERR_ERASURE_EVIDENCE_MISMATCH');
    // scope_kind 自身不一致
    expect(
      (() => {
        try {
          issueErasureReceipt({
            ...base,
            scope_kind: 'global',
            scopeDescriptor: evidence.scope_descriptor,
          });
          return null;
        } catch (e) {
          return (e as { code?: string }).code ?? null;
        }
      })(),
    ).toBe('ERR_ERASURE_EVIDENCE_MISMATCH');
  });

  it('P0-2 回执结构非法时先报 receipt_malformed，即使密钥缺失也不返回 key_unavailable', () => {
    const { receipt, evidence } = issue();
    // 缺字段
    const missingField = { ...receipt, credential: undefined };
    const r1 = verifyErasureReceipt({ receipt: missingField, hmacKey: null, evidenceBody: evidence });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toBe('receipt_malformed');
    // 未知字段
    const unknownField = { ...receipt, bogus: 1 };
    const r2 = verifyErasureReceipt({ receipt: unknownField, hmacKey: null, evidenceBody: evidence });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe('receipt_malformed');
    // null/垃圾输入
    const r3 = verifyErasureReceipt({ receipt: null, hmacKey: null, evidenceBody: null });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.reason).toBe('receipt_malformed');
  });
});

/* ----------------------------- 3) journal 信封 ----------------------------- */

const journalData = {
  phase: 'prepared' as const,
  erasure_request_id: RID,
  plan_body_ref: 'erasure-plan-a.enc',
  plan_body_commitment: H64,
  plan_body_baseline: 0,
  created_at: ISO,
  updated_at: ISO,
};

describe('D3b-0 擦除 journal 严格信封（文件/Web 共用解析）', () => {
  it('合法 prepared/committed 两 wrapper 均解析；A/B 双槽 ref 均合法', () => {
    const f = parseErasureJournalEvidence({ version: 1, data: journalData }, 'file');
    expect(f.ok).toBe(true);
    if (f.ok) expect(f.phase).toBe('prepared');
    const slotB = parseErasureJournalEvidence(
      { version: 1, data: { ...journalData, plan_body_ref: 'erasure-plan-b.enc' } },
      'file',
    );
    expect(slotB.ok).toBe(true);
    const w = parseErasureJournalEvidence({ v: 1, data: { ...journalData, phase: 'committed' } }, 'web');
    expect(w.ok).toBe(true);
    if (w.ok) expect(w.phase).toBe('committed');
    // v0.2.3：re-prepare 基线 n=1（非零基线）同样合法，data 原样返回该基线
    const rePrepare = parseErasureJournalEvidence(
      { version: 1, data: { ...journalData, plan_body_baseline: 1 } },
      'file',
    );
    expect(rePrepare.ok).toBe(true);
    if (rePrepare.ok) expect(rePrepare.data.plan_body_baseline).toBe(1);
  });

  it.each([
    ['无包装（裸 data）', journalData, 'file'],
    ['错误文件包装版本', { version: 9, data: journalData }, 'file'],
    ['错误 web 包装版本', { v: 2, data: journalData }, 'web'],
    ['外层未知字段', { version: 1, data: journalData, extra: 1 }, 'file'],
    ['data 未知字段', { version: 1, data: { ...journalData, extra: 1 } }, 'file'],
    ['非法 phase', { version: 1, data: { ...journalData, phase: 'done' } }, 'file'],
    ['空 request id', { version: 1, data: { ...journalData, erasure_request_id: '' } }, 'file'],
    ['plan_body_commitment 非 hex64', { version: 1, data: { ...journalData, plan_body_commitment: 'zz' } }, 'file'],
    ['旧字段名 plan_commitment 出现（必须正名 plan_body_commitment）', { version: 1, data: { ...journalData, plan_commitment: H64 } }, 'file'],
    ['新旧字段同时出现', { version: 1, data: { ...journalData, plan_commitment: H64, plan_body_commitment: H64 } }, 'file'],
    ['web 误用文件包装键', { version: 1, data: journalData }, 'web'],
    ['plan_body_ref 含目录逃逸 ..', { version: 1, data: { ...journalData, plan_body_ref: '../erasure-plan.enc' } }, 'file'],
    ['plan_body_ref 为绝对路径', { version: 1, data: { ...journalData, plan_body_ref: '/tmp/erasure-plan.enc' } }, 'file'],
    ['plan_body_ref 带盘符', { version: 1, data: { ...journalData, plan_body_ref: 'C:/erasure-plan.enc' } }, 'file'],
    ['plan_body_ref 为任意文件名', { version: 1, data: { ...journalData, plan_body_ref: 'other.json' } }, 'file'],
    ['plan_body_ref 含子目录', { version: 1, data: { ...journalData, plan_body_ref: 'sub/erasure-plan.enc' } }, 'file'],
    ['plan_body_ref 旧单槽名 erasure-plan.enc', { version: 1, data: { ...journalData, plan_body_ref: 'erasure-plan.enc' } }, 'file'],
    ['plan_body_ref 带 UUID 后缀', { version: 1, data: { ...journalData, plan_body_ref: `erasure-plan-${crypto.randomUUID()}.enc` } }, 'file'],
    ['plan_body_ref 槽位非 a/b', { version: 1, data: { ...journalData, plan_body_ref: 'erasure-plan-c.enc' } }, 'file'],
    ['缺 plan_body_baseline（v0.2.3 必填）', (() => { const { plan_body_baseline: _b, ...rest } = journalData; void _b; return { version: 1, data: rest }; })(), 'file'],
    ['plan_body_baseline 为负数', { version: 1, data: { ...journalData, plan_body_baseline: -1 } }, 'file'],
    ['plan_body_baseline 非整数', { version: 1, data: { ...journalData, plan_body_baseline: 1.5 } }, 'file'],
    ['plan_body_baseline 非数字', { version: 1, data: { ...journalData, plan_body_baseline: '0' } }, 'file'],
  ] as const)('%s → JOURNAL_UNREADABLE', (_name, raw, wrapper) => {
    const r = parseErasureJournalEvidence(raw, wrapper);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('JOURNAL_UNREADABLE');
  });
});

/**
 * v0.2.2 合法 PlanBody 基底：初始槽 a（位图恰 10000000000 + 唯一 plan_committed 结果），
 * 含完整冻结执行计划前像（16 字段）与 preallocated_events；execution_plan_commitment
 * 始终由本体冻结字段现算（hardening P0-2：禁止占位 64hex，重启后必须可重算核对）。
 * 各用例用 overrides 定点变异；显式覆盖 execution_plan_commitment 时尊重覆盖（负向例）。
 */
/** 按 g1 event_ids 与冻结 changed ids 派生逐目标 disposition（测试夹具用） */
function deriveTargetDispositions(
  target_groups: ReadonlyArray<{ group: string; event_ids: string[] }> | undefined,
  changedIds: ReadonlyArray<string> | undefined,
): string[] {
  const g1 = (target_groups || []).find((g) => g.group === 'event_content');
  const changedSet = new Set(changedIds || []);
  return g1 ? g1.event_ids.map((e) => (changedSet.has(e) ? 'redact_body_and_link' : 'already_redacted')) : [];
}

function makeValidPlanBody(overrides: Record<string, unknown> = {}): ErasurePlanBody {
  const body = {
    schema: 'gp-erasure-plan-v1',
    erasure_request_id: RID,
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
        group: 'authoritative_business_content', kinds: ['growth_object', 'content_body'], object_ids: [],
        expected_count: 0, event_ids: [], command_keys: [], draft_ids: [],
        unlink_instructions: [], proposal_ids: [], reminder_keys: [],
      },
      {
        group: 'event_content', kinds: ['event_content_bodies', 'event_derived_payloads'], object_ids: [],
        expected_count: 0, event_ids: [], command_keys: [], draft_ids: [],
        unlink_instructions: [], proposal_ids: [], reminder_keys: [],
      },
    ],
    candidate_backup_ids: [],
    archive_purposes: [],
    quarantine_locators: [],
    governance_self_cleanup_event_ids: [],
    preallocated_events: {
      existing_request_governance_event_ids: [],
      request_processing_event_id: 'aaaaaaaa-0000-4000-8000-000000000001',
      request_completed_event_id: 'aaaaaaaa-0000-4000-8000-000000000002',
      request_failed_event_id: 'aaaaaaaa-0000-4000-8000-000000000003',
      abort_recorded_event_id: 'aaaaaaaa-0000-4000-8000-000000000004',
      abort_withdrawn_event_id: 'aaaaaaaa-0000-4000-8000-000000000005',
      business_audit_event_id: EID,
      redaction_audit_event_ids: [],
    },
    drafts_plan: null,
    unmapped_keys_policy: 'blocking',
    redaction_batch_size: 200,
    redaction_batch_ids: [],
    redaction_batch_changed_counts: [],
    redaction_changed_event_ids: [],
    business_plan_commitment: H64,
    stage_bitmap: createInitialStageBitmap(),
    stage_results: createInitialStageResults(ISO),
    hmac: { key_id: null, alg: null },
    created_at: ISO,
    updated_at: ISO,
    ...overrides,
  } as unknown as ErasurePlanBody;
  if (!Object.prototype.hasOwnProperty.call(overrides, 'redaction_target_dispositions')) {
    (body as unknown as Record<string, unknown>).redaction_target_dispositions = deriveTargetDispositions(
      body.target_groups, body.redaction_changed_event_ids,
    );
  }
  if (!Object.prototype.hasOwnProperty.call(overrides, 'execution_plan_commitment')) {
    (body as unknown as Record<string, unknown>).execution_plan_commitment =
      computeErasurePlanExecutionCommitment(executionPlanFromPlanBody(body));
  }
  return body;
}

/** 合法阶段 2 business_erased 结果成员（位图前缀测试用） */
function businessErasedResult() {
  return {
    completed_at: ISO,
    audit_event_id: EID,
    audit_event_seq: 21,
    objects_removed: 1,
    proposals_removed: 0,
    reminders_removed: 0,
    unlinked_reference_count: 0,
    replayed: false,
    drafts: {
      mode: 'subset_filter' as const,
      file_present_at_plan: false,
      planned_ids: [],
      deleted_ids: [],
      already_absent_ids: [],
      unattributed_left: 0,
    },
    head_before: { generation: 10, next_event_seq: 20 },
    head_after: { generation: 11, next_event_seq: 21 },
  };
}

describe('D3b-0 崩溃恢复矩阵', () => {
  const base = {
    journalPhase: null,
    journalRequestId: null,
    planBodyPresent: false,
    requestStatus: 'recorded' as const,
    requestId: RID,
    committedReceiptPresent: false,
  };  it('无 journal + recorded → idle', () => {
    expect(classifyErasureRecovery(base).decision).toBe('idle');
  });
  it('计划体孤儿（有计划无 journal，recorded）→ orphan_plan_delete', () => {
    expect(classifyErasureRecovery({ ...base, planBodyPresent: true }).decision).toBe(
      'orphan_plan_delete',
    );
  });
  it('prepared + recorded → 可 abort/可重新确认', () => {
    const c = classifyErasureRecovery({
      ...base,
      journalPhase: 'prepared',
      journalRequestId: RID,
      planBodyPresent: true,
    });
    expect(c.decision).toBe('precommit_crash_abort_or_reconfirm');
    expect(c.canAbort).toBe(true);
  });
  it('committing + processing → 只能 resume/repair，禁止 abort', () => {
    const c = classifyErasureRecovery({
      ...base,
      journalPhase: 'committing',
      journalRequestId: RID,
      planBodyPresent: true,
      requestStatus: 'processing',
    });
    expect(c.decision).toBe('resume_or_repair_only');
    expect(c.canAbort).toBe(false);
    expect(c.canResume).toBe(true);
  });
  it('无 journal + processing → fail-closed，不得重开新事务', () => {
    const c = classifyErasureRecovery({ ...base, requestStatus: 'processing' });
    expect(c.decision).toBe('recovery_required_fail_closed');
    expect(c.mustPreserve).toBe(true);
  });
  it('committed + completed + Receipt 在场 → 重验/幂等收敛', () => {
    const c = classifyErasureRecovery({
      ...base,
      journalPhase: 'committed',
      journalRequestId: RID,
      planBodyPresent: true,
      requestStatus: 'completed',
      committedReceiptPresent: true,
    });
    expect(c.decision).toBe('committed_reverify_or_recovery');
  });
  it('P0-3 committed + completed 但 Receipt 缺失 → preserve（不进幂等收敛），canResume/canAbort 正确', () => {
    const c = classifyErasureRecovery({
      ...base,
      journalPhase: 'committed',
      journalRequestId: RID,
      planBodyPresent: true,
      requestStatus: 'completed',
      committedReceiptPresent: false,
    });
    expect(c.decision).toBe('recovery_required_preserve');
    expect(c.canAbort).toBe(false);
    expect(c.canResume).toBe(true);
    expect(c.mustPreserve).toBe(true);
  });
  it('P0-3 无 journal + completed 但 Receipt 缺失 → fail-closed', () => {
    const c = classifyErasureRecovery({
      ...base,
      requestStatus: 'completed',
      committedReceiptPresent: false,
    });
    expect(c.decision).toBe('recovery_required_fail_closed');
  });
  it('P0-3 无 journal + completed + Receipt 在场 → idle（journal 已幂等删除的稳态）', () => {
    const c = classifyErasureRecovery({
      ...base,
      requestStatus: 'completed',
      committedReceiptPresent: true,
    });
    expect(c.decision).toBe('idle');
  });
  it('final closeout：无 journal + completed + Receipt 在场但 PlanBody 残留 → orphan_plan_delete（不判 idle）', () => {
    const c = classifyErasureRecovery({
      ...base,
      requestStatus: 'completed',
      committedReceiptPresent: true,
      planBodyPresent: true,
    });
    expect(c.decision).toBe('orphan_plan_delete');
  });
  it('final closeout：无 journal + withdrawn + PlanBody 残留 → orphan_plan_delete；无残留 → idle', () => {
    const residual = classifyErasureRecovery({
      ...base,
      requestStatus: 'withdrawn',
      planBodyPresent: true,
    });
    expect(residual.decision).toBe('orphan_plan_delete');
    const clean = classifyErasureRecovery({ ...base, requestStatus: 'withdrawn' });
    expect(clean.decision).toBe('idle');
  });
  it('final closeout：journal 在场但缺请求 ID / 缺 PlanBody 一律 preserve，不给 abort/resume', () => {
    // prepared 但 journalRequestId 缺失
    expect(
      classifyErasureRecovery({
        ...base,
        journalPhase: 'prepared',
        journalRequestId: null,
        planBodyPresent: false,
      }).decision,
    ).toBe('recovery_required_preserve');
    // prepared 身份齐全但 PlanBody 缺失
    expect(
      classifyErasureRecovery({
        ...base,
        journalPhase: 'prepared',
        journalRequestId: RID,
        planBodyPresent: false,
      }).decision,
    ).toBe('recovery_required_preserve');
    // committed 但 journalRequestId 缺失
    expect(
      classifyErasureRecovery({
        ...base,
        journalPhase: 'committed',
        journalRequestId: null,
        planBodyPresent: true,
        requestStatus: 'completed',
        committedReceiptPresent: true,
      }).decision,
    ).toBe('recovery_required_preserve');
    // prepared 但请求记录侧 requestId 缺失
    expect(
      classifyErasureRecovery({
        ...base,
        journalPhase: 'prepared',
        journalRequestId: RID,
        requestId: null,
        planBodyPresent: true,
      }).decision,
    ).toBe('recovery_required_preserve');
  });
  it('P0-3 partially_completed 不是可恢复执行态：有 journal → preserve，无 journal → fail_closed', () => {
    const withJournal = classifyErasureRecovery({
      ...base,
      journalPhase: 'committing',
      journalRequestId: RID,
      planBodyPresent: true,
      requestStatus: 'partially_completed',
    });
    expect(withJournal.decision).toBe('recovery_required_preserve');
    expect(withJournal.canResume).toBe(false);
    const noJournal = classifyErasureRecovery({ ...base, requestStatus: 'partially_completed' });
    expect(noJournal.decision).toBe('recovery_required_fail_closed');
  });
  it('failed → 终止不可 resume', () => {
    const c = classifyErasureRecovery({
      ...base,
      journalPhase: 'prepared',
      journalRequestId: RID,
      planBodyPresent: true,
      requestStatus: 'failed',
    });
    expect(c.decision).toBe('terminal_failed_no_resume');
    expect(c.canResume).toBe(false);
  });
  it('journal 与请求 ID 不匹配 → 保留现场', () => {
    const c = classifyErasureRecovery({
      ...base,
      journalPhase: 'prepared',
      journalRequestId: '99999999-9999-4999-8999-999999999999',
    });
    expect(c.decision).toBe('recovery_required_preserve');
  });
  it('PlanBody 11 阶段位图严格；定位符/quarantine/治理自清理/预分配/双承诺键必填（可空数组）', () => {
    const validPlan = makeValidPlanBody({
      target_groups: [
        {
          group: 'authoritative_business_content',
          kinds: ['growth_object'],
          object_ids: [OID],
          expected_count: 1,
          event_ids: [EID],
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
      governance_self_cleanup_event_ids: [EID],
    });
    const parsed = ErasurePlanBodySchema.parse(validPlan);
    expect(Object.keys(parsed.stage_bitmap)).toHaveLength(ERASURE_PLAN_STAGES.length);
    // 位图严格：未知阶段键拒绝
    expect(() =>
      ErasurePlanBodySchema.parse({
        ...validPlan,
        stage_bitmap: { ...createInitialStageBitmap(), x: true },
      }),
    ).toThrow();
    // P0-4 缺定位符键即拒绝（不得留待恢复时重新扫描）
    const { event_ids: _e, ...groupWithoutLocators } = validPlan.target_groups[0];
    void _e;
    expect(() =>
      ErasurePlanBodySchema.parse({ ...validPlan, target_groups: [groupWithoutLocators] }),
    ).toThrow();
    expect(() =>
      ErasurePlanBodySchema.parse({ ...validPlan, quarantine_locators: undefined }),
    ).toThrow();
    expect(() =>
      ErasurePlanBodySchema.parse({ ...validPlan, governance_self_cleanup_event_ids: undefined }),
    ).toThrow();
    // v0.2.1/v0.2.2 新必填键缺失即拒绝
    expect(() => ErasurePlanBodySchema.parse({ ...validPlan, preallocated_events: undefined })).toThrow();
    expect(() => ErasurePlanBodySchema.parse({ ...validPlan, business_plan_commitment: undefined })).toThrow();
    expect(() => ErasurePlanBodySchema.parse({ ...validPlan, execution_plan_commitment: undefined })).toThrow();
    expect(() => ErasurePlanBodySchema.parse({ ...validPlan, stage_results: undefined })).toThrow();
    // 定位符未知字段拒绝
    expect(() =>
      ErasurePlanBodySchema.parse({
        ...validPlan,
        target_groups: [{ ...validPlan.target_groups[0], bogus: 1 }],
      }),
    ).toThrow();
    // PlanBody 顶层未知字段拒绝
    expect(() => ErasurePlanBodySchema.parse({ ...validPlan, bogus: 1 })).toThrow();
  });

  it('final closeout：remove_array_members 必须冻结非空 remove_ids 且 container=array；set_null 不得带 remove_ids', () => {
    const planWith = (unlink: unknown) =>
      makeValidPlanBody({
        target_groups: [
          {
            group: 'authoritative_business_content',
            kinds: ['growth_object'],
            object_ids: [OID],
            expected_count: 1,
            event_ids: [],
            command_keys: [],
            draft_ids: [],
            unlink_instructions: [unlink],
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
      });
    // 合法：数组解除冻结成员集合
    expect(() =>
      ErasurePlanBodySchema.parse(
        planWith({
          object_id: OID,
          field: 'message_ids',
          action: 'remove_array_members',
          container: 'array',
          remove_ids: [TID],
        }),
      ),
    ).not.toThrow();
    // 缺 remove_ids → 拒绝（恢复时不得重新扫描）
    expect(() =>
      ErasurePlanBodySchema.parse(
        planWith({
          object_id: OID,
          field: 'message_ids',
          action: 'remove_array_members',
          container: 'array',
        }),
      ),
    ).toThrow();
    // remove_ids 空数组 → 拒绝
    expect(() =>
      ErasurePlanBodySchema.parse(
        planWith({
          object_id: OID,
          field: 'message_ids',
          action: 'remove_array_members',
          container: 'array',
          remove_ids: [],
        }),
      ),
    ).toThrow();
    // container 不为 array → 拒绝
    expect(() =>
      ErasurePlanBodySchema.parse(
        planWith({
          object_id: OID,
          field: 'message_ids',
          action: 'remove_array_members',
          container: 'single',
          remove_ids: [TID],
        }),
      ),
    ).toThrow();
    // set_null 携带 remove_ids → 拒绝
    expect(() =>
      ErasurePlanBodySchema.parse(
        planWith({ object_id: OID, field: 'commitment_ref_id', action: 'set_null', remove_ids: [TID] }),
      ),
    ).toThrow();
    // set_null 合法
    expect(() =>
      ErasurePlanBodySchema.parse(
        planWith({ object_id: OID, field: 'commitment_ref_id', action: 'set_null' }),
      ),
    ).not.toThrow();
  });

  it('P0-4 阶段位图非单调前缀（中间 false 后又 true）→ 拒绝；合法前缀通过；6–11 置位一律拒绝', () => {
    const initialBitmap = createInitialStageBitmap();
    // 洞：第 1、3 阶段完成，第 2 阶段未完成（且无对应 stage_result）
    const holey = { ...initialBitmap, business_erased: false, events_redacted: true };
    expect(() => ErasurePlanBodySchema.parse(makeValidPlanBody({ stage_bitmap: holey }))).toThrow();
    // 合法单调前缀：前两阶段完成，stage_results 必须互证携带 business_erased 成员
    const prefixBitmap = { ...initialBitmap, business_erased: true };
    const prefixResults = { ...createInitialStageResults(ISO), business_erased: businessErasedResult() };
    expect(() =>
      ErasurePlanBodySchema.parse(
        makeValidPlanBody({ stage_bitmap: prefixBitmap, stage_results: prefixResults }),
      ),
    ).not.toThrow();
    // 位图 true 但缺对应 stage_result → 拒绝
    expect(() =>
      ErasurePlanBodySchema.parse(makeValidPlanBody({ stage_bitmap: prefixBitmap })),
    ).toThrow();
    // v0.2.2：阶段 6–11 在 D3b-3/4 立法前即使全部 true 也必须拒绝（无结果成员形状）
    const allTrue = Object.fromEntries(ERASURE_PLAN_STAGES.map((s) => [s, true]));
    expect(() => ErasurePlanBodySchema.parse(makeValidPlanBody({ stage_bitmap: allTrue }))).toThrow();
    // v0.2.2 P0-g：plan_committed 恒 true；全 false 位图非法
    const allFalse = Object.fromEntries(ERASURE_PLAN_STAGES.map((s) => [s, false]));
    expect(() => ErasurePlanBodySchema.parse(makeValidPlanBody({ stage_bitmap: allFalse }))).toThrow();
    // stage_results 出现 6–11 键（Schema 仅 5 键）→ strict 拒绝
    expect(() =>
      ErasurePlanBodySchema.parse(
        makeValidPlanBody({
          stage_bitmap: prefixBitmap,
          stage_results: { ...prefixResults, backups_settled: {} },
        }),
      ),
    ).toThrow();
    // stage_results 未知字段拒绝
    expect(() =>
      ErasurePlanBodySchema.parse(
        makeValidPlanBody({ stage_results: { ...createInitialStageResults(ISO), bogus: 1 } }),
      ),
    ).toThrow();
  });
});

/* ----------------------------- 4) 能力票据 ----------------------------- */

describe('D3b-0 不可伪造能力票据', () => {
  it('合法票据通过；同形空对象/结构化克隆/JSON 往返伪造均被拒', () => {
    const reg = createErasureCapabilityRegistry();
    const token = reg.issue({
      requestId: RID,
      phase: 'prepared',
      ports: ['redactEventTriples', 'markCommandErased'],
    });
    const check = { requestId: RID, phase: 'prepared' as const, port: 'redactEventTriples' as const };
    expect(reg.verify(token, check)).toBe(true);
    expect(reg.verify({}, check)).toBe(false);
    expect(reg.verify(structuredClone(token), check)).toBe(false);
    expect(reg.verify(JSON.parse(JSON.stringify(token)), check)).toBe(false);
    expect(JSON.stringify(token)).toBe('{}');
  });

  it('跨阶段 / 错端口 / 错请求 / 已吊销均拒绝', () => {
    const reg = createErasureCapabilityRegistry();
    const token = reg.issue({ requestId: RID, phase: 'prepared', ports: ['redactEventTriples'] });
    expect(
      reg.verify(token, { requestId: RID, phase: 'committing', port: 'redactEventTriples' }),
    ).toBe(false);
    expect(
      reg.verify(token, { requestId: RID, phase: 'prepared', port: 'batchRevokeBackups' }),
    ).toBe(false);
    expect(
      reg.verify(token, { requestId: TID, phase: 'prepared', port: 'redactEventTriples' }),
    ).toBe(false);
    reg.revoke(token);
    expect(
      reg.verify(token, { requestId: RID, phase: 'prepared', port: 'redactEventTriples' }),
    ).toBe(false);
  });

  it('revokeRequest 吊销该请求全部票据', () => {
    const reg = createErasureCapabilityRegistry();
    const t1 = reg.issue({ requestId: RID, phase: 'prepared', ports: ['redactEventTriples'] });
    const t2 = reg.issue({ requestId: TID, phase: 'prepared', ports: ['redactEventTriples'] });
    reg.revokeRequest(RID);
    expect(reg.verify(t1, { requestId: RID, phase: 'prepared', port: 'redactEventTriples' })).toBe(false);
    expect(reg.verify(t2, { requestId: TID, phase: 'prepared', port: 'redactEventTriples' })).toBe(true);
  });

  it('P1-A revoke 同步清理请求级索引：单张吊销后按阶段/整请求吊销仍正确收敛', () => {
    const reg = createErasureCapabilityRegistry();
    const t1 = reg.issue({ requestId: RID, phase: 'prepared', ports: ['redactEventTriples'] });
    const t2 = reg.issue({ requestId: RID, phase: 'committing', ports: ['batchRevokeBackups'] });
    const t3 = reg.issue({ requestId: TID, phase: 'prepared', ports: ['redactEventTriples'] });
    // 先吊销 t1（必须从 byRequest 摘除，不残留强引用）
    reg.revoke(t1);
    expect(reg.verify(t1, { requestId: RID, phase: 'prepared', port: 'redactEventTriples' })).toBe(false);
    // 按阶段只吊销 committing：t2 失效，prepared 无剩余票据，TID 不受影响
    reg.revokeRequest(RID, 'committing');
    expect(reg.verify(t2, { requestId: RID, phase: 'committing', port: 'batchRevokeBackups' })).toBe(false);
    expect(reg.verify(t3, { requestId: TID, phase: 'prepared', port: 'redactEventTriples' })).toBe(true);
    // 整请求吊销 RID 幂等安全（空 Set 已摘除，不抛错），TID 仍有效
    reg.revokeRequest(RID);
    expect(reg.verify(t3, { requestId: TID, phase: 'prepared', port: 'redactEventTriples' })).toBe(true);
    reg.revokeRequest(TID);
    expect(reg.verify(t3, { requestId: TID, phase: 'prepared', port: 'redactEventTriples' })).toBe(false);
  });
});

/* ------------------------ 5) 成员证据 / drift / 闭包 ------------------------ */

describe('D3b-0 成员证据', () => {
  it('created seq < cutoff → in_scope；>= cutoff → after_cutoff；无 created → 阻断', () => {
    const triples = [createdTriple(crypto.randomUUID(), 5, OID)];
    expect(classifyObjectMembership(OID, triples, 20).status).toBe('in_scope');
    expect(classifyObjectMembership(OID, triples, 5).status).toBe('after_cutoff');
    expect(classifyObjectMembership(TID, triples, 20).status).toBe('no_evidence_blocking');
  });
});

describe('D3b-0 scope drift（唯一出路撤回重登，global 也守 cutoff）', () => {
  const snapshot: ErasureScopeSnapshot = {
    cutoff_event_seq: 20,
    cutoff_generation: 11,
    scope_object_ids: [OID],
    thread_message_counts: { [TID]: 3 },
    head: { generation: 10, next_event_seq: 20 },
  };
  it('切点后对象被更新 → mutated_after_cutoff', () => {
    const r = detectErasureScopeDrift({
      snapshot,
      current: {
        scope_object_ids: [OID],
        thread_message_counts: { [TID]: 3 },
        object_last_event_seq: { [OID]: 21 },
      },
    });
    expect(r.drift).toBe(true);
    expect(r.reasons).toContain('mutated_after_cutoff');
  });
  it('线程切点后新增成员 → thread_grew_after_cutoff', () => {
    const r = detectErasureScopeDrift({
      snapshot,
      current: {
        scope_object_ids: [OID],
        thread_message_counts: { [TID]: 4 },
        object_last_event_seq: { [OID]: 5 },
      },
    });
    expect(r.reasons).toContain('thread_grew_after_cutoff');
  });
  it('成员集合新增 → member_set_changed；无变化 → 无 drift', () => {
    const drift = detectErasureScopeDrift({
      snapshot,
      current: {
        scope_object_ids: [OID, TID],
        thread_message_counts: { [TID]: 3 },
        object_last_event_seq: { [OID]: 5 },
      },
    });
    expect(drift.reasons).toContain('member_set_changed');
    const clean = detectErasureScopeDrift({
      snapshot,
      current: {
        scope_object_ids: [OID],
        thread_message_counts: { [TID]: 3 },
        object_last_event_seq: { [OID]: 5 },
      },
    });
    expect(clean.drift).toBe(false);
  });
  it('P0-6 线程切点后成员减少 → thread_shrunk_after_cutoff（双向计数）', () => {
    const r = detectErasureScopeDrift({
      snapshot,
      current: {
        scope_object_ids: [OID],
        thread_message_counts: { [TID]: 2 },
        object_last_event_seq: { [OID]: 5 },
      },
    });
    expect(r.drift).toBe(true);
    expect(r.reasons).toContain('thread_shrunk_after_cutoff');
  });
  it('P0-6 scope 成员缺 object_last_event_seq 证据 → evidenceMissing，assertErasureScopePlanReady fail-closed', () => {
    const r = detectErasureScopeDrift({
      snapshot,
      current: {
        scope_object_ids: [OID],
        thread_message_counts: { [TID]: 3 },
        object_last_event_seq: {}, // OID 缺证据
      },
    });
    expect(r.evidenceMissing).toContain(OID);
    expect(() => assertErasureScopePlanReady(r)).toThrow(/ERR_ERASURE_SCOPE_DRIFT|证据/);
    // 证据齐全且无 drift 时放行
    const ok = detectErasureScopeDrift({
      snapshot,
      current: {
        scope_object_ids: [OID],
        thread_message_counts: { [TID]: 3 },
        object_last_event_seq: { [OID]: 5 },
      },
    });
    expect(ok.evidenceMissing).toHaveLength(0);
    expect(() => assertErasureScopePlanReady(ok)).not.toThrow();
  });
});

describe('D3b-0 P0-1 登记 scope_snapshot 采集（不拉事件正文）', () => {
  const head = { generation: 10, next_event_seq: 20 };
  const cutoffs = { cutoff_event_seq: 20, cutoff_generation: 11 };
  it('time_range → null；global 含全部非治理对象且 ID 排序，排除治理记录', () => {
    expect(
      buildErasureScopeSnapshot({
        scopeKind: 'time_range',
        objects: [],
        head,
        cutoffs,
      }),
    ).toBeNull();
    const note = obj({ id: OID, type: 'note' });
    const req = obj({ id: RID, type: 'erasure_request' });
    const mig = obj({ id: EID, type: 'migration_ledger' });
    const snap = buildErasureScopeSnapshot({
      scopeKind: 'global',
      objects: [req, note, mig],
      head,
      cutoffs,
    }) as ErasureScopeSnapshot;
    expect(snap.scope_object_ids).toEqual([OID]);
    expect(snap.cutoff_event_seq).toBe(20);
    expect(snap.cutoff_generation).toBe(11);
    expect(snap.head).toEqual(head);
  });
  it('conversation_thread：线程 + 归属消息/轮次 + turn 引用的 context_input 成为成员，并冻结消息计数', () => {
    const msg1 = obj({ id: '11111111-1111-4111-8111-111111111111', type: 'message', thread_id: TID });
    const msg2 = obj({ id: '22222222-2222-4222-8222-222222222222', type: 'message', thread_id: TID });
    const otherMsg = obj({ id: '77777777-7777-4777-8777-777777777777', type: 'message', thread_id: OID });
    const turn = obj({
      id: '88888888-8888-4888-8888-888888888888',
      type: 'conversation_turn',
      thread_id: TID,
      used_context_input_ids: [EID],
    });
    const ctx = obj({ id: EID, type: 'context_input' });
    const orphanCtx = obj({ id: '99999999-9999-4999-8999-999999999999', type: 'context_input' });
    const thread = obj({ id: TID, type: 'conversation_thread', message_ids: [] });
    const snap = buildErasureScopeSnapshot({
      scopeKind: 'conversation_thread',
      subjectRef: `conversation_thread:${TID}`,
      objects: [thread, msg1, msg2, otherMsg, turn, ctx, orphanCtx],
      head,
      cutoffs,
    }) as ErasureScopeSnapshot;
    expect(snap.scope_object_ids.sort()).toEqual(
      [TID, msg1.id, msg2.id, turn.id, EID].sort(),
    );
    expect(snap.scope_object_ids).not.toContain(otherMsg.id);
    expect(snap.scope_object_ids).not.toContain(orphanCtx.id);
    expect(snap.thread_message_counts).toEqual({ [TID]: 2 });
  });
  it('final closeout：scope_ref 直挂线程但未被 turn 使用的 context_input 入成员；source/derived 链闭包，他线程不混入', () => {
    const directCtx = obj({
      id: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
      type: 'context_input',
      scope_ref: `conversation_thread:${TID}`,
    });
    // 来源材料（被直挂情境 source_ref 指向）
    const sourceCtx = obj({
      id: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
      type: 'context_input',
      scope_ref: 'global_workspace',
    });
    // 由来源材料派生的情境（derived_from 指向 sourceCtx）
    const derivedCtx = obj({
      id: 'cccccccc-cccc-4ccc-cccc-cccccccccccc',
      type: 'context_input',
      scope_ref: 'global_workspace',
      derived_from: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    });
    // 直挂情境又派生自来源材料
    const directWithSource = obj({
      id: 'dddddddd-dddd-4ddd-dddd-dddddddddddd',
      type: 'context_input',
      scope_ref: `conversation_thread:${TID}`,
      source_ref: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    });
    // 他线程直挂情境，绝不混入
    const otherThreadCtx = obj({
      id: 'eeeeeeee-eeee-4eee-eeee-eeeeeeeeeeee',
      type: 'context_input',
      scope_ref: `conversation_thread:${OID}`,
    });
    const thread = obj({ id: TID, type: 'conversation_thread', message_ids: [] });
    const otherThread = obj({ id: OID, type: 'conversation_thread', message_ids: [] });
    const snap = buildErasureScopeSnapshot({
      scopeKind: 'conversation_thread',
      subjectRef: `conversation_thread:${TID}`,
      objects: [thread, otherThread, directCtx, sourceCtx, derivedCtx, directWithSource, otherThreadCtx],
      head,
      cutoffs,
    }) as ErasureScopeSnapshot;
    const ids = new Set(snap.scope_object_ids);
    expect(ids.has(TID)).toBe(true);
    expect(ids.has(directCtx.id)).toBe(true);
    expect(ids.has(directWithSource.id)).toBe(true);
    expect(ids.has(sourceCtx.id)).toBe(true);
    // global 作用域的派生项若非本线程所有（未直挂本线程/未被本线程 turn 使用），
    // 反向遍历有归属门，不得经共享来源纳入
    expect(ids.has(derivedCtx.id)).toBe(false);
    expect(ids.has(otherThreadCtx.id)).toBe(false);
    expect(ids.has(OID)).toBe(false);
  });
  it('final closeout-2：共享来源菱形不跨线程——A(T1)→S←B(T2)，T1 快照不得纳入 B/T2', () => {
    // A(T1) → S ← B(T2)；A-derived(T1) → A
    const sharedSource = obj({
      id: '10101010-1010-4010-8010-101010101010',
      type: 'context_input',
      scope_ref: 'global_workspace',
    });
    const ctxA = obj({
      id: '11111111-1111-4111-8111-111111111112',
      type: 'context_input',
      scope_ref: `conversation_thread:${TID}`,
      source_ref: '10101010-1010-4010-8010-101010101010',
    });
    const ctxB = obj({
      id: '12121212-1212-4212-8212-121212121212',
      type: 'context_input',
      scope_ref: `conversation_thread:${OID}`,
      source_ref: '10101010-1010-4010-8010-101010101010',
    });
    const ctxADerived = obj({
      id: '13131313-1313-4313-8313-131313131313',
      type: 'context_input',
      scope_ref: `conversation_thread:${TID}`,
      derived_from: '11111111-1111-4111-8111-111111111112',
    });
    const t1 = obj({ id: TID, type: 'conversation_thread', message_ids: [] });
    const t2 = obj({ id: OID, type: 'conversation_thread', message_ids: [] });
    const snap = buildErasureScopeSnapshot({
      scopeKind: 'conversation_thread',
      subjectRef: `conversation_thread:${TID}`,
      objects: [t1, t2, sharedSource, ctxA, ctxB, ctxADerived],
      head,
      cutoffs,
    }) as ErasureScopeSnapshot;
    const ids = new Set(snap.scope_object_ids);
    expect(ids.has(TID)).toBe(true);
    expect(ids.has(ctxA.id)).toBe(true);
    expect(ids.has(sharedSource.id)).toBe(true);
    expect(ids.has(ctxADerived.id)).toBe(true);
    // 关键反例：不得经共享来源跨进 T2 的兄弟分支
    expect(ids.has(ctxB.id)).toBe(false);
    expect(ids.has(OID)).toBe(false);
  });
  it('single_object 仅含 subject 对象', () => {
    const snap = buildErasureScopeSnapshot({
      scopeKind: 'single_object',
      subjectRef: `note:${OID}`,
      objects: [obj({ id: OID, type: 'note' }), obj({ id: TID, type: 'goal' })],
      head,
      cutoffs,
    }) as ErasureScopeSnapshot;
    expect(snap.scope_object_ids).toEqual([OID]);
  });

  const expectScopeInvalid = (fn: () => unknown): void => {
    let code: string | null = null;
    try {
      fn();
    } catch (e) {
      code = (e as { code?: string }).code ?? null;
    }
    expect(code).toBe('ERR_ERASURE_SCOPE_INVALID');
  };

  it('final closeout：36 个连字符/非严格 UUID 的 subject_ref → ERR_ERASURE_SCOPE_INVALID，不冻结空集合', () => {
    const hyphens = '-'.repeat(36);
    expectScopeInvalid(() =>
      buildErasureScopeSnapshot({
        scopeKind: 'single_object',
        subjectRef: `note:${hyphens}`,
        objects: [obj({ id: OID, type: 'note' })],
        head,
        cutoffs,
      }),
    );
    expectScopeInvalid(() =>
      buildErasureScopeSnapshot({
        scopeKind: 'conversation_thread',
        subjectRef: `conversation_thread:${hyphens}`,
        objects: [],
        head,
        cutoffs,
      }),
    );
  });

  it('final closeout：对象不存在 / 类型前缀不符 / 治理类型 / subjectRef 缺失 → ERR_ERASURE_SCOPE_INVALID', () => {
    // 随机不存在的 UUID
    expectScopeInvalid(() =>
      buildErasureScopeSnapshot({
        scopeKind: 'single_object',
        subjectRef: `note:${crypto.randomUUID()}`,
        objects: [obj({ id: OID, type: 'note' })],
        head,
        cutoffs,
      }),
    );
    // 前缀 note 但对象实际是 conversation_thread
    expectScopeInvalid(() =>
      buildErasureScopeSnapshot({
        scopeKind: 'single_object',
        subjectRef: `note:${TID}`,
        objects: [obj({ id: TID, type: 'conversation_thread', message_ids: [] })],
        head,
        cutoffs,
      }),
    );
    // conversation_thread scope 指向非线程对象
    expectScopeInvalid(() =>
      buildErasureScopeSnapshot({
        scopeKind: 'conversation_thread',
        subjectRef: `conversation_thread:${OID}`,
        objects: [obj({ id: OID, type: 'note' })],
        head,
        cutoffs,
      }),
    );
    // 治理类型不进业务快照
    expectScopeInvalid(() =>
      buildErasureScopeSnapshot({
        scopeKind: 'single_object',
        subjectRef: `erasure_request:${RID}`,
        objects: [obj({ id: RID, type: 'erasure_request' })],
        head,
        cutoffs,
      }),
    );
    // subjectRef 缺失
    expectScopeInvalid(() =>
      buildErasureScopeSnapshot({ scopeKind: 'single_object', objects: [], head, cutoffs }),
    );
    // 线程不存在
    expectScopeInvalid(() =>
      buildErasureScopeSnapshot({
        scopeKind: 'conversation_thread',
        subjectRef: `conversation_thread:${crypto.randomUUID()}`,
        objects: [],
        head,
        cutoffs,
      }),
    );
  });
});

describe('D3b-0 入向引用闭包', () => {
  it('uuid 数组成员移除、可空单值置 null、CommonFields.previous_version_id 覆盖', () => {
    const survivorGoal = obj({
      id: crypto.randomUUID(),
      type: 'goal',
      supporting_evidence_ids: [OID, TID],
      previous_version_id: OID,
    });
    const survivorAction = obj({
      id: crypto.randomUUID(),
      type: 'action',
      commitment_ref_id: OID,
    });
    const r = computeInboundReferenceClosure({
      objects: [survivorGoal, survivorAction],
      deletedIds: new Set([OID]),
    });
    expect(r.blocking).toHaveLength(0);
    const arrayUnlink = r.unlink.find((u) => u.field === 'supporting_evidence_ids');
    expect(arrayUnlink?.container).toBe('array');
    expect(arrayUnlink?.remove_ids).toEqual([OID]);
    const singles = r.unlink.filter((u) => u.container === 'single').map((u) => u.field);
    expect(singles).toContain('previous_version_id');
    expect(singles).toContain('commitment_ref_id');
  });

  it('开放字典深扫命中目标 UUID → blocking（不能从不透明 blob 安全解链）', () => {
    const doc = obj({
      id: crypto.randomUUID(),
      type: 'document',
      metadata: { note: `see ${OID} later` },
    });
    const r = computeInboundReferenceClosure({ objects: [doc], deletedIds: new Set([OID]) });
    expect(r.blocking[0]?.reason).toBe('open_dict_contains_target');
  });

  it('必填引用（message.thread_id）指向被删线程 → required_reference_to_target 阻断', () => {
    const msg = obj({ id: crypto.randomUUID(), type: 'message', thread_id: TID });
    const r = computeInboundReferenceClosure({ objects: [msg], deletedIds: new Set([TID]) });
    expect(r.blocking[0]?.reason).toBe('required_reference_to_target');
  });

  it('ContextInput.scope_ref 含被删线程 ID → scope_ref_contains_target 阻断', () => {
    const ctx = obj({
      id: crypto.randomUUID(),
      type: 'context_input',
      scope_ref: `conversation_thread:${TID}`,
    });
    const r = computeInboundReferenceClosure({ objects: [ctx], deletedIds: new Set([TID]) });
    expect(r.blocking[0]?.reason).toBe('scope_ref_contains_target');
  });

  it('已删除对象自身不参与扫描；空 {} 开放字典安全', () => {
    const dead = obj({ id: OID, type: 'document', metadata: { x: OID } });
    const clean = obj({ id: TID, type: 'document', metadata: {} });
    const r = computeInboundReferenceClosure({
      objects: [dead, clean],
      deletedIds: new Set([OID]),
    });
    expect(r.blocking).toHaveLength(0);
    expect(r.unlink).toHaveLength(0);
  });

  it('final closeout：删除真实 conversation_turn 后，幸存 message.turn_id（业务轮次号）被发现并置 null', () => {
    const turnObjId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
    const businessTurnId = 'turn-20260917-01';
    const deadTurn = obj({
      id: turnObjId,
      type: 'conversation_turn',
      thread_id: TID,
      turn_id: businessTurnId,
      user_message_id: '11111111-1111-4111-8111-111111111111',
    });
    const survivingMsg = obj({
      id: crypto.randomUUID(),
      type: 'message',
      thread_id: TID,
      turn_id: businessTurnId,
    });
    const otherMsg = obj({
      id: crypto.randomUUID(),
      type: 'message',
      thread_id: TID,
      turn_id: 'turn-20260917-02',
    });
    const r = computeInboundReferenceClosure({
      objects: [deadTurn, survivingMsg, otherMsg],
      deletedIds: new Set([turnObjId]),
    });
    const unlink = r.unlink.find((u) => u.object_id === survivingMsg.id && u.field === 'turn_id');
    expect(unlink).toBeTruthy();
    expect(unlink?.container).toBe('single');
    // 他轮次消息不受影响
    expect(r.unlink.find((u) => u.object_id === otherMsg.id && u.field === 'turn_id')).toBeFalsy();
  });

  it('final closeout：业务轮次号恰为 UUID 字面值但不等于被删 Turn 对象 id 时不误伤；命中删除集仍兼容置空', () => {
    // 业务号是普通字符串，不会与 Turn 对象 UUID 比较
    const turnObjId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
    const deadTurn = obj({
      id: turnObjId,
      type: 'conversation_turn',
      thread_id: TID,
      turn_id: 'turn-plain-9',
      user_message_id: '11111111-1111-4111-8111-111111111111',
    });
    const legacyMsg = obj({
      id: crypto.randomUUID(),
      type: 'message',
      thread_id: TID,
      turn_id: 'turn-plain-9',
    });
    const r = computeInboundReferenceClosure({
      objects: [deadTurn, legacyMsg],
      deletedIds: new Set([turnObjId]),
    });
    expect(r.unlink.find((u) => u.field === 'turn_id')).toBeTruthy();
    // 历史 UUID 形态 turn_id 且恰在删除集：兼容置空
    const legacyUuidMsg = obj({
      id: crypto.randomUUID(),
      type: 'message',
      thread_id: TID,
      turn_id: turnObjId,
    });
    const r2 = computeInboundReferenceClosure({
      objects: [deadTurn, legacyUuidMsg],
      deletedIds: new Set([turnObjId]),
    });
    expect(r2.unlink.find((u) => u.object_id === legacyUuidMsg.id && u.field === 'turn_id')).toBeTruthy();
  });

  it('P0-6 erasure_request / migration_ledger 显式登记为空引用表（无成长入向引用，不阻断）', () => {
    const req = obj({ id: crypto.randomUUID(), type: 'erasure_request', request_status: 'recorded' });
    const mig = obj({ id: crypto.randomUUID(), type: 'migration_ledger' });
    const r = computeInboundReferenceClosure({
      objects: [req, mig],
      deletedIds: new Set([OID]),
    });
    expect(r.blocking).toHaveLength(0);
    expect(r.unlink).toHaveLength(0);
  });

  it('P0-6 未登记对象类型不得默认放行 → ERR_ERASURE_GROUP_UNAVAILABLE', () => {
    const rogue = obj({ id: crypto.randomUUID(), type: 'some_future_type', ref: OID });
    expect(() =>
      computeInboundReferenceClosure({ objects: [rogue], deletedIds: new Set([OID]) }),
    ).toThrow(/ERR_ERASURE_GROUP_UNAVAILABLE|穷尽登记/);
  });
});

/* --------------------- 6) 矩阵下限 / 备份 / 命令键 / 自清理 --------------------- */

describe('D3b-0 矩阵安全下限与 hard_delete 组覆盖', () => {
  it('旧矩阵缺扩展类别（全域/hard_delete 口径）→ requiresReconfirm；补齐后无需重确认', () => {
    const missing = diffErasureCoverageMatrix({
      expandedTargetKinds: ['growth_object'],
      hardDelete: true,
    });
    expect(missing.requiresReconfirm).toBe(true);
    expect(missing.missingKinds).toContain('proposal_records');
    const allExtendedKinds = Object.values(EXTENDED_ERASURE_LOCATIONS).flat();
    const full = diffErasureCoverageMatrix({
      expandedTargetKinds: allExtendedKinds,
      hardDelete: true,
    });
    expect(full.requiresReconfirm).toBe(false);
  });

  it('P0-5 普通子集擦除只要求 inScopeGroups 命中组，不被强加全域闭包', () => {
    // 未声明在范围的候选域/激活归档缺失，不判为缺失
    const subset = diffErasureCoverageMatrix({
      expandedTargetKinds: ['growth_object'],
      inScopeGroups: ['derived_cache'],
    });
    expect(subset.missingKinds.sort()).toEqual(['export_cache', 'view_cache']);
    expect(subset.requiresReconfirm).toBe(true);
    const subsetOk = diffErasureCoverageMatrix({
      expandedTargetKinds: ['growth_object', 'view_cache', 'export_cache'],
      inScopeGroups: ['derived_cache'],
    });
    expect(subsetOk.requiresReconfirm).toBe(false);
    // 非 hard_delete 且不给 inScopeGroups：不要求任何扩展组
    expect(
      diffErasureCoverageMatrix({ expandedTargetKinds: ['growth_object'] }).requiresReconfirm,
    ).toBe(false);
  });

  it('P0-5 hard_delete 必需组含 governance_erasable_content；缺组拒绝、齐全放行、非 hard_delete 不拦', () => {
    expect(HARD_DELETE_REQUIRED_GROUPS).toContain('governance_erasable_content');
    const partial = new Set(['authoritative_business_content']);
    expect(() =>
      validateHardDeleteGroupCoverage({ hardDelete: true, availableGroups: partial }),
    ).toThrow(/ERR_ERASURE_GROUP_UNAVAILABLE|可控副本组/);
    const full = new Set(HARD_DELETE_REQUIRED_GROUPS);
    expect(() =>
      validateHardDeleteGroupCoverage({ hardDelete: true, availableGroups: full }),
    ).not.toThrow();
    expect(() =>
      validateHardDeleteGroupCoverage({ hardDelete: false, availableGroups: partial }),
    ).not.toThrow();
  });
});

describe('D3b-0 备份保守选择（Q7，忽略 covered_generation）', () => {
  it('计划快照中全部 active 备份一律吊销，key_revoked 不重复', () => {
    const ids = selectBackupsForRevocation([
      { backup_id: 'b1', status: 'active', covered_generation: 50 },
      { backup_id: 'b2', status: 'active', covered_generation: 1 },
      { backup_id: 'b3', status: 'key_revoked', covered_generation: 5 },
    ]);
    expect(ids.sort()).toEqual(['b1', 'b2']);
  });
});

describe('D3b-0 Q9 命令键分类', () => {
  const entries = [
    { key: 'gov1', command: 'update_data_consent' },
    { key: 'scope1', command: 'update_action' },
    { key: 'weird1', command: 'unknown_command' },
  ];
  it('blocking 策略：无法归属非治理键阻断；缺键漂移阻断', () => {
    const c = classifyCommandKeys({
      entries,
      governanceKeys: new Set(['gov1']),
      scopeCommandKeys: new Set(['scope1']),
      referencedMissingKeys: ['ghost1'],
      policy: 'blocking',
    });
    expect(c.keep_governance).toEqual(['gov1']);
    expect(c.tombstone).toEqual(['scope1']);
    expect(c.blocking.map((b) => b.key).sort()).toEqual(['ghost1', 'weird1']);
    expect(() => assertNoBlockingCommandKeys(c)).toThrow(/ERR_ERASURE_UNMAPPABLE_KEYS|无法归属/);
  });
  it('conservative 策略：全部非治理键墓碑化，仅缺键仍阻断', () => {
    const c = classifyCommandKeys({
      entries,
      governanceKeys: new Set(['gov1']),
      scopeCommandKeys: new Set(['scope1']),
      policy: 'conservative_tombstone_all_nongovernance',
    });
    expect(c.tombstone.sort()).toEqual(['scope1', 'weird1']);
    expect(c.blocking).toHaveLength(0);
    expect(() => assertNoBlockingCommandKeys(c)).not.toThrow();
  });

  it('P1-B 阻断错误文本不回显原始幂等键，只给稳定码与按原因聚合计数', () => {
    const sentinel = 'SENTINEL-SECRET-IDEMPOTENCY-KEY-1234567890';
    const c = classifyCommandKeys({
      entries: [
        { key: sentinel, command: 'unknown_command' },
        { key: 'weird2', command: 'another_unknown' },
      ],
      governanceKeys: new Set(),
      scopeCommandKeys: new Set(),
      referencedMissingKeys: ['ghost-a', 'ghost-b', 'ghost-c'],
      policy: 'blocking',
    });
    expect(c.blocking).toHaveLength(5);
    let message = '';
    let errCode: string | null = null;
    try {
      assertNoBlockingCommandKeys(c);
    } catch (e) {
      const err = e as Error & { code?: string };
      message = err.message;
      errCode = err.code ?? null;
    }
    expect(errCode).toBe('ERR_ERASURE_UNMAPPABLE_KEYS');
    expect(message).toContain('unmappable_command_key=2');
    expect(message).toContain('missing_idempotency_key=3');
    expect(message).not.toContain(sentinel);
    expect(message).not.toContain('ghost-a');
    // blocking 内部仍保留明细供受保护诊断
    expect(c.blocking.map((b) => b.key)).toContain(sentinel);
  });
});

describe('D3b-0 请求自身治理自清理定位（不受 cutoff 约束）', () => {
  function govTriple(eventId: string, requestId: string, redacted = false): EventTriple {
    return {
      envelope: { event_id: eventId, ledger_seq: 99, event_type_envelope_safe: 'governance' } as never,
      link: redacted
        ? ({ link_status: 'redacted', link_kind: 'governance' } as never)
        : ({
            link_status: 'present',
            link_kind: 'governance',
            governance_kind: 'erasure_request',
            object_id: requestId,
            subject_ref: `action:${OID}`,
          } as never),
      body: null,
    } as unknown as EventTriple;
  }
  it('只定位 present 的 erasure_request 治理事件，跳过 redacted 与其它请求', () => {
    const triples = [
      govTriple('e1', RID),
      govTriple('e2', RID, true),
      govTriple('e3', TID),
    ];
    const located = locateGovernanceSelfCleanup(triples, RID);
    expect(located).toEqual(['e1']);
  });
});

/* ---------------------- 7) 新审计事件 erasure_references_unlinked ---------------------- */

describe('D3b-0 新审计事件 erasure_references_unlinked（family=audit，非 linkless）', () => {
  it('EventType 共 19 个且含新事件', () => {
    expect(EventTypeEnum.options).toHaveLength(19);
    expect(EventTypeEnum.options).toContain('erasure_references_unlinked');
  });

  it('system/system 投影：link_kind=erasure，只含请求定位符/计数/算法位，无目标 ID', () => {
    const ev = createEvent(
      'erasure_references_unlinked',
      REDACTION_SYSTEM_OBJECT_ID,
      'document',
      'system',
      'system',
      {
        erasure_request_ref: RID,
        unlinked_reference_count: 2,
        plan_commitment: '0'.repeat(64),
        credential_alg_version: 'gp-erasure-hmac-v1',
      },
    );
    const triple = projectLegacyEvent(ev, { ledgerSeq: 0 });
    expect(triple.envelope.event_type_envelope_safe).toBe('erasure_references_unlinked');
    expect(triple.envelope.event_type_family).toBe('audit');
    expect(triple.link).not.toBeNull();
    const link = triple.link as Record<string, unknown>;
    expect(link.link_kind).toBe('erasure');
    expect(link.erasure_request_ref).toBe(RID);
    expect(link.unlinked_reference_count).toBe(2);
    expect(link.credential_alg_version).toBe('gp-erasure-hmac-v1');
    // 计划承诺只允许存在于可擦关联体，绝不进入永久信封元数据
    expect(link.plan_commitment).toBe('0'.repeat(64));
    expect(
      Object.prototype.hasOwnProperty.call(triple.envelope.audit_metadata, 'plan_commitment'),
    ).toBe(false);
    // 不得携带任何被删目标身份
    expect(link).not.toHaveProperty('object_id');
    expect(JSON.stringify(triple.link)).not.toContain(OID);
    expect(triple.body).toBeNull();
    expect(triple.envelope.has_content_body).toBe(false);
    expect(triple.envelope.has_link_body).toBe(true);
  });

  it('非 system 生产者被拒（user/ai 不得伪造解除审计）', () => {
    const ev = createEvent(
      'erasure_references_unlinked',
      REDACTION_SYSTEM_OBJECT_ID,
      'document',
      'user',
      'user',
      { erasure_request_ref: RID, unlinked_reference_count: 1, plan_commitment: '0'.repeat(64) },
    );
    expect(() => projectLegacyEvent(ev, { ledgerSeq: 0 })).toThrow(/ERR_EVENT_UNREGISTERED|系统/);
  });

  it('输入负载严格：缺 erasure_request_ref / 缺 plan_commitment / 携带目标 object_id / 未知字段均拒', () => {
    expect(() =>
      parseEventPayloadInput('erasure_references_unlinked', 'document', { unlinked_reference_count: 1 }),
    ).toThrow();
    expect(() =>
      parseEventPayloadInput('erasure_references_unlinked', 'document', {
        erasure_request_ref: RID,
        unlinked_reference_count: 1,
      }),
    ).toThrow();
    expect(() =>
      parseEventPayloadInput('erasure_references_unlinked', 'document', {
        erasure_request_ref: RID,
        unlinked_reference_count: 1,
        plan_commitment: '0'.repeat(64),
        object_id: OID,
      }),
    ).toThrow();
    expect(() =>
      parseEventPayloadInput('erasure_references_unlinked', 'document', {
        erasure_request_ref: RID,
        unlinked_reference_count: 1,
        plan_commitment: '0'.repeat(64),
        bogus: 1,
      }),
    ).toThrow();
    // 合法最小形状（计数允许 0）
    expect(
      parseEventPayloadInput('erasure_references_unlinked', 'document', {
        erasure_request_ref: RID,
        unlinked_reference_count: 0,
        plan_commitment: '0'.repeat(64),
      }).erasure_request_ref,
    ).toBe(RID);
  });
});
