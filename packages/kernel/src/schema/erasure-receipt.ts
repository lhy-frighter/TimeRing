/**
 * D3b 全域擦除"完成回执"与"证据体"（设计 v0.2.1 收口②③、Q8）。
 *
 * 关键边界：
 * - 永久 ErasureCompletionReceipt 只证明"系统曾在某 cutoff 前对某 scope 完成过某类擦除"，
 *   不含 subject_ref、不含 event_id/tombstone_token/备份 ID/归档 ID 等任何可重新关联到
 *   具体人生对象的枚举；这些枚举只存在于可擦、可密封（hard_delete 后立即吊销 DEK）的
 *   ErasureEvidenceBody。
 * - HMAC 三域隔离：scope_commitment / evidence_commitment / receipt_hmac；
 *   receipt_hmac 覆盖"未签名回执"（不含 credential.hmac 自身，避免自引用）。
 * - EvidenceBody DEK 被吊销后，回执仍可凭已保存的 evidence_commitment 自验签名，
 *   进入稳定 evidence_revoked 状态；丢钥进入 key_unavailable。
 *
 * D3b-0 只定义 Schema 与纯签发/验证函数；密封、DEK 吊销与落盘在 D3b-3/4。
 * 命名刻意避开 governance.ts 既有的 ErasureReceipt（旧治理形态回执）。
 */
import { z } from 'zod';
import { ERASURE_MATRIX_VERSION, ERASURE_POLICY_VERSION } from './domain-erasure';
import {
  ERASURE_HMAC_ALG,
  computeEvidenceCommitment,
  computeReceiptHmac,
  computeScopeCommitment,
  timingSafeEqualHex,
} from './erasure-hmac';
import { StorageError } from '../storage/errors';
import { canonicalJson } from '../storage/receipt';

const Uuid = z.string().uuid();
const Iso = z.string().datetime();
const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const NonNegInt = z.number().int().nonnegative();

/** scope 种类（与 ErasureScopeKindEnum 同源，此处字面封闭避免循环依赖） */
const ErasureScopeKindLiteral = z.enum([
  'single_object',
  'conversation_thread',
  'global',
  'time_range',
]);

/** 单个副本组的处理结果（封闭枚举，不接受自由文本） */
export const ErasureGroupResultEnum = z.enum([
  'cleaned', // 组内目标已实际清除/解除/墓碑化
  'already_empty', // 组内本就无目标
  'retained_minimal', // 按策略保留最小无语义残留（如命令墓碑）
  'revoked', // 密钥/凭证已吊销（备份/归档）
  'reseeded', // 归档开封过滤后以新 DEK 重密封
  'out_of_scope_by_kinds', // 该组不在本次 target_kinds 内
]);
export type ErasureGroupResult = z.infer<typeof ErasureGroupResultEnum>;

/** 保留原因封闭码（动态细节不得进入永久回执） */
export const ErasureRetainedReasonEnum = z.enum([
  'minimal_command_tombstone',
  'external_manual_copy',
  'policy_v2_deferred',
  'not_present',
]);

/** 旧内联/迁移溯源归档的状态（启动核验器需正式识别 revoked 为合法态） */
export const LegacyArchiveStatusEnum = z.enum(['revoked', 'reseeded', 'untouched']);
export type LegacyArchiveStatus = z.infer<typeof LegacyArchiveStatusEnum>;

/** 回执验证状态（读取时派生，不持久化进回执） */
export const ErasureVerificationStateEnum = z.enum([
  'verified', // 签名有效且 EvidenceBody 在场、承诺匹配
  'evidence_revoked', // hard_delete：EvidenceBody DEK 已吊销，回执自验仍有效
  'evidence_absent', // 非 hard_delete 但 EvidenceBody 不在场
  'key_unavailable', // HMAC 密钥丢失，无法验签
]);
export type ErasureVerificationState = z.infer<typeof ErasureVerificationStateEnum>;

/** 组级计数（全部可选、非负；不出现目标身份） */
const ErasureGroupCountsSchema = z
  .object({
    objects: NonNegInt.optional(),
    links: NonNegInt.optional(),
    bodies: NonNegInt.optional(),
    commands: NonNegInt.optional(),
    references: NonNegInt.optional(),
    backups: NonNegInt.optional(),
    archives: NonNegInt.optional(),
  })
  .strict();

/** 永久完成回执中的单组结果 */
const ErasureGroupOutcomeSchema = z
  .object({
    group: z.string().min(1).max(80),
    kind: z.string().min(1).max(80),
    result: ErasureGroupResultEnum,
    counts: ErasureGroupCountsSchema.optional(),
    retained_reason: ErasureRetainedReasonEnum.optional(),
  })
  .strict();

const ErasureHeadSchema = z
  .object({ generation: NonNegInt, next_event_seq: NonNegInt })
  .strict();

const LegacyArchiveStatusPairSchema = z
  .object({ inline: LegacyArchiveStatusEnum, provenance: LegacyArchiveStatusEnum })
  .strict();

const ErasureBackupStatusSchema = z
  .object({
    /** 终验必须为 0：仍 active 的备份意味着目标可恢复，不得签 completed */
    active_remaining: NonNegInt,
    revoked_count: NonNegInt,
    plaintext_deleted_count: NonNegInt,
  })
  .strict();

/** 回执本机 HMAC 凭证（alg/key_id/issued_at 可留，hmac 自身从不参与签名输入） */
const ErasureReceiptCredentialSchema = z
  .object({
    alg: z.literal(ERASURE_HMAC_ALG),
    key_id: z.string().min(1).max(160),
    hmac: Hex64,
    issued_at: Iso,
  })
  .strict();

/**
 * 永久擦除完成回执（.strict）。无 subject_ref / 无 event_id/tombstone/备份/归档 ID。
 */
export const ErasureCompletionReceiptSchema = z
  .object({
    schema: z.literal('gp-erasure-completion-receipt-v1'),
    id: Uuid,
    type: z.literal('erasure_receipt'),
    status: z.literal('active'),
    created_at: Iso,
    erasure_request_id: Uuid,
    policy_version: z.literal(ERASURE_POLICY_VERSION),
    matrix_version: z.literal(ERASURE_MATRIX_VERSION),
    scope_kind: ErasureScopeKindLiteral,
    /** scope 描述符的承诺（HMAC），不保存 scope 明文枚举 */
    scope_commitment: Hex64,
    cutoff_event_seq: NonNegInt,
    cutoff_generation: NonNegInt,
    head_at_execution: ErasureHeadSchema,
    hard_delete: z.boolean(),
    groups: z.array(ErasureGroupOutcomeSchema).max(64),
    /** 密封证据体定位符（hard_delete 后 DEK 吊销，定位符仍指向不可开封残件） */
    evidence_ref: z.string().min(1).max(260),
    /** 证据体承诺；DEK 吊销后回执仍凭此自验 */
    evidence_commitment: Hex64,
    credential: ErasureReceiptCredentialSchema,
    completion: z.literal('completed'),
    completed_at: Iso,
    legacy_archive_status: LegacyArchiveStatusPairSchema,
    backup_status: ErasureBackupStatusSchema,
  })
  .strict();
export type ErasureCompletionReceipt = z.infer<typeof ErasureCompletionReceiptSchema>;

/** 未签名回执：保留 alg/key_id/issued_at，仅剥离 hmac（参与 receipt_hmac 计算） */
export interface UnsignedErasureReceipt
  extends Omit<ErasureCompletionReceipt, 'credential'> {
  credential: { alg: typeof ERASURE_HMAC_ALG; key_id: string; issued_at: string };
}

/** 取未签名回执（剥离 credential.hmac；不改变其它任何字段） */
export function toUnsignedReceipt(receipt: ErasureCompletionReceipt): UnsignedErasureReceipt {
  const { hmac: _hmac, ...credentialWithoutHmac } = receipt.credential;
  void _hmac;
  return { ...receipt, credential: credentialWithoutHmac };
}

/* ------------------------------- 可擦证据体 ------------------------------- */

/** 证据体中的 scope 描述符（含 subject/thread 身份，因此必须密封、可擦） */
export const ErasureScopeDescriptorSchema = z
  .object({
    scope_kind: ErasureScopeKindLiteral,
    subject_ref: z.string().min(1).max(200).optional(),
    thread_id: Uuid.optional(),
  })
  .strict();
export type ErasureScopeDescriptor = z.infer<typeof ErasureScopeDescriptorSchema>;

const EvidenceTargetSchema = z
  .object({
    event_id: Uuid,
    tombstone_token: Uuid.optional(),
    object_id: Uuid.optional(),
    disposition: z.string().min(1).max(80),
  })
  .strict();

const EvidenceUnlinkedRefSchema = z
  .object({ object_id: Uuid, field: z.string().min(1).max(120), action: z.string().min(1).max(40) })
  .strict();

const EvidenceRevokedBackupSchema = z
  .object({ backup_id: z.string().min(1).max(160), credential_id: z.string().min(1).max(160) })
  .strict();

const EvidenceArchiveEntrySchema = z
  .object({
    purpose: z.enum(['gp-legacy-inline-archive', 'gp-migration-provenance']),
    key_id: z.string().min(1).max(160),
    /**
     * D3b-4 hardening P0-3：'untouched' = 冻结处置为 none（既未吊销也未重播种）。
     * 此前只有 revoked/reseeded 两态，导致执行器把 none 冒充 revoked——
     * 与 Receipt 的 legacy_archive_status=untouched 形成互相矛盾的治理证据。
     */
    action: z.enum(['revoked', 'reseeded', 'untouched']),
  })
  .strict();

const EvidencePlanningCountsSchema = z
  .object({
    target_objects: NonNegInt,
    target_events: NonNegInt,
    inbound_references: NonNegInt,
    command_keys: NonNegInt,
    backups: NonNegInt,
    archive_purposes: NonNegInt,
  })
  .strict();

/**
 * 可擦证据体（.strict 明文形态；D3b-4 才密封）。
 * 这是全链路唯一允许保存"目标身份 ↔ 擦除动作"枚举的地方；
 * hard_delete 完成并签回执后立即吊销其 DEK（Receipt 初始稳定态即 evidence_revoked）。
 */
export const ErasureEvidenceBodySchema = z
  .object({
    schema: z.literal('gp-erasure-evidence-v1'),
    erasure_request_id: Uuid,
    scope_descriptor: ErasureScopeDescriptorSchema,
    targets: z.array(EvidenceTargetSchema).max(10000),
    unlinked_references: z.array(EvidenceUnlinkedRefSchema).max(10000),
    revoked_backups: z.array(EvidenceRevokedBackupSchema).max(10000),
    archive_entries: z.array(EvidenceArchiveEntrySchema).max(64),
    planning_counts: EvidencePlanningCountsSchema,
  })
  .strict();
export type ErasureEvidenceBody = z.infer<typeof ErasureEvidenceBodySchema>;

/* --------------------------------- 签发 --------------------------------- */

export interface IssueErasureReceiptInput {
  erasure_request_id: string;
  scope_kind: z.infer<typeof ErasureScopeKindLiteral>;
  scopeDescriptor: ErasureScopeDescriptor;
  cutoff_event_seq: number;
  cutoff_generation: number;
  head_at_execution: { generation: number; next_event_seq: number };
  hard_delete: boolean;
  groups: z.infer<typeof ErasureGroupOutcomeSchema>[];
  evidence_ref: string;
  evidence: ErasureEvidenceBody;
  legacy_archive_status: z.infer<typeof LegacyArchiveStatusPairSchema>;
  backup_status: z.infer<typeof ErasureBackupStatusSchema>;
  key: Uint8Array;
  keyRecord: { key_id: string; created_at: string };
  now?: () => string;
}

/**
 * 签发完成回执：先算 scope/evidence 承诺，再对未签名回执算 receipt_hmac。
 * 终验前提（调用方负责，D3b-4）：全部所选可控组 cleaned/revoked/reseeded，
 * backup_status.active_remaining===0；hard_delete 顺序为 Receipt HMAC 持久化 →
 * EvidenceBody DEK 吊销成功 → 终验 → 请求 completed。
 */
export function issueErasureReceipt(input: IssueErasureReceiptInput): {
  receipt: ErasureCompletionReceipt;
  evidence: ErasureEvidenceBody;
} {
  const now = (input.now ?? (() => new Date().toISOString()))();
  // 先解析证据体，确保进入承诺的是严格合法形态
  const evidence = ErasureEvidenceBodySchema.parse(input.evidence);
  // 身份绑定（P0-2）：证据体必须属于本次请求，scope descriptor 必须与签票输入一致；
  // 禁止用请求 B 的证据体给请求 A 签回执。canonical 比较消除键序差异。
  if (evidence.erasure_request_id !== input.erasure_request_id) {
    throw new StorageError(
      'ERR_ERASURE_EVIDENCE_MISMATCH',
      '证据体 erasure_request_id 与回执请求不一致，拒绝签票',
    );
  }
  if (input.scopeDescriptor.scope_kind !== input.scope_kind) {
    throw new StorageError(
      'ERR_ERASURE_EVIDENCE_MISMATCH',
      'scope descriptor 的 scope_kind 与回执 scope_kind 不一致，拒绝签票',
    );
  }
  if (canonicalJson(evidence.scope_descriptor) !== canonicalJson(input.scopeDescriptor)) {
    throw new StorageError(
      'ERR_ERASURE_EVIDENCE_MISMATCH',
      '证据体 scope_descriptor 与签票输入不一致，拒绝签票',
    );
  }
  if (input.backup_status.active_remaining !== 0) {
    throw new Error('cannot issue completed erasure receipt while active backups remain');
  }
  const scopeCommitment = computeScopeCommitment(input.key, input.scopeDescriptor);
  const evidenceCommitment = computeEvidenceCommitment(input.key, evidence);

  const id = crypto.randomUUID();
  const unsigned: UnsignedErasureReceipt = {
    schema: 'gp-erasure-completion-receipt-v1',
    id,
    type: 'erasure_receipt',
    status: 'active',
    created_at: now,
    erasure_request_id: input.erasure_request_id,
    policy_version: ERASURE_POLICY_VERSION,
    matrix_version: ERASURE_MATRIX_VERSION,
    scope_kind: input.scope_kind,
    scope_commitment: scopeCommitment,
    cutoff_event_seq: input.cutoff_event_seq,
    cutoff_generation: input.cutoff_generation,
    head_at_execution: input.head_at_execution,
    hard_delete: input.hard_delete,
    groups: input.groups,
    evidence_ref: input.evidence_ref,
    evidence_commitment: evidenceCommitment,
    credential: {
      alg: ERASURE_HMAC_ALG,
      key_id: input.keyRecord.key_id,
      issued_at: input.keyRecord.created_at,
    },
    completion: 'completed',
    completed_at: now,
    legacy_archive_status: input.legacy_archive_status,
    backup_status: input.backup_status,
  };
  const hmac = computeReceiptHmac(input.key, unsigned);
  const receipt: ErasureCompletionReceipt = {
    ...unsigned,
    credential: { ...unsigned.credential, hmac },
  };
  return { receipt: ErasureCompletionReceiptSchema.parse(receipt), evidence };
}

/* --------------------------------- 验证 --------------------------------- */

export type VerifyErasureReceiptResult =
  | { ok: true; state: ErasureVerificationState }
  | {
      ok: false;
      reason: 'receipt_malformed' | 'receipt_hmac_mismatch' | 'evidence_commitment_mismatch';
    };

/**
 * 验证回执。
 * - 回执本身不满足严格 Schema → receipt_malformed（**先于**密钥判定；结构错不能被 key_unavailable 掩盖）；
 * - hmacKey 为 null（密钥丢失）→ key_unavailable（稳定状态，不抛错）；
 * - receipt_hmac 不符 → receipt_hmac_mismatch；
 * - evidenceBody='revoked'（hard_delete 已吊销 DEK）→ evidence_revoked（回执自验仍须通过）；
 * - evidenceBody 在场：重算 evidence（及 scope）承诺，匹配 → verified，否则 mismatch；
 * - evidenceBody 为 null（未吊销但不在场）→ evidence_absent。
 */
export function verifyErasureReceipt(params: {
  receipt: unknown;
  hmacKey: Uint8Array | null;
  evidenceBody: ErasureEvidenceBody | null | 'revoked';
}): VerifyErasureReceiptResult {
  const { hmacKey, evidenceBody } = params;
  // 结构优先：任何字段缺失/类型错/未知字段都先判 malformed，再谈密钥与承诺
  const receiptParsed = ErasureCompletionReceiptSchema.safeParse(params.receipt);
  if (!receiptParsed.success) {
    return { ok: false, reason: 'receipt_malformed' };
  }
  const receipt = receiptParsed.data;
  if (!hmacKey) return { ok: true, state: 'key_unavailable' };

  const expectedHmac = computeReceiptHmac(hmacKey, toUnsignedReceipt(receipt));
  if (!timingSafeEqualHex(expectedHmac, receipt.credential.hmac)) {
    return { ok: false, reason: 'receipt_hmac_mismatch' };
  }

  if (evidenceBody === 'revoked') {
    // DEK 已吊销：无法重开封验证据体，凭已保存 evidence_commitment 维持自验 → revoked 稳定态
    return { ok: true, state: 'evidence_revoked' };
  }
  if (evidenceBody === null) {
    // 证据体不在场：hard_delete 的收敛删除（DEK 吊销+尽力物理删除）后这是**预期稳定态**
    // evidence_revoked；非 hard_delete 的缺失才是 evidence_absent（异常缺失）。
    // 判定来源 = 回执自身 hard_delete 声明（回执自验已通过，声明可信）。
    return { ok: true, state: receipt.hard_delete ? 'evidence_revoked' : 'evidence_absent' };
  }

  const evidence = ErasureEvidenceBodySchema.parse(evidenceBody);
  const expectedEvidence = computeEvidenceCommitment(hmacKey, evidence);
  if (!timingSafeEqualHex(expectedEvidence, receipt.evidence_commitment)) {
    return { ok: false, reason: 'evidence_commitment_mismatch' };
  }
  const expectedScope = computeScopeCommitment(hmacKey, evidence.scope_descriptor);
  if (!timingSafeEqualHex(expectedScope, receipt.scope_commitment)) {
    return { ok: false, reason: 'evidence_commitment_mismatch' };
  }
  return { ok: true, state: 'verified' };
}
