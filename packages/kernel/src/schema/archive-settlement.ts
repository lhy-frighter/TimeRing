/**
 * D3b-3（3-3-0）备份批量吊销与归档事务的 kernel 纯函数 / 严格 Schema（设计 v0.2.2 §3–§8）。
 *
 * 本片零 IO，覆盖：
 * - 备份：BackupRecord active/key_revoked 判别联合、registry 文档、**带完整身份字段的
 *   registry txn journal** 与崩溃恢复分类（rename 前回滚 / rename 后 commit-forward / 身份不符 preserve）；
 * - 归档：archive-keys **v2**（current 指针 + 历史 entry，active/revoked 真判别联合）、
 *   不可变 ArchiveSettlementManifest、current pointer、独立 **archive-txn transaction.json**
 *   （pointer 为最终提交点）与 commit-forward 步骤分类；
 * - 明文删除：per-request ErasureDeleteManifest 严格 Schema（phase⇔收敛不变量）与承诺；
 * - settlement 链：从 current pointer 沿 previous_settlement_id 回溯（同 activation、全 committed、
 *   根 previous 双 null、pointer 锚定当前 manifest）+ 逐 purpose 状态向量（none 原样 /
 *   revoke_whole 终态不得再 reseed / reseed source 必须等于上一跳 new）。
 *
 * 哈希域统一：归档 ciphertext 哈希 = base64 解码后的 GCM ciphertext 字节 SHA-256（与
 * ActivationReceipt / verifyArchiveIntegrity 一致），不是整个 .enc 文件字节。
 */
import { z } from 'zod';
import { canonicalJson, sha256Bytes } from '../storage/receipt';
import { StorageError } from '../storage/errors';
import { LedgerEventSchema } from './events';
// 仅类型引用（编译期擦除，不形成运行时 import 循环；运行时依赖方向保持
// erasure-journal → archive-settlement 单向）。
import type { ErasurePlanBody } from './erasure-journal';

/* ------------------------------ 基础形状 ------------------------------ */

const Uuid = z.string().uuid();
const Iso = z.string().datetime();
const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const NonNegInt = z.number().int().nonnegative();

export const ARCHIVE_PURPOSES = [
  'gp-legacy-inline-archive',
  'gp-migration-provenance',
] as const;
export const ArchivePurposeEnum = z.enum(ARCHIVE_PURPOSES);
export type ArchivePurpose = z.infer<typeof ArchivePurposeEnum>;

/** 固定双 purpose 严格对象（键集封闭，缺/多 purpose 一律拒绝） */
function perPurpose<V extends z.ZodTypeAny>(value: V) {
  return z
    .object({
      'gp-legacy-inline-archive': value,
      'gp-migration-provenance': value,
    })
    .strict();
}

/* ================================================================== */
/* 0. 真实归档制品严格 Schema（hardening-2 P0-2：进入正式态前 fail-closed）*/
/* ================================================================== */

/** .enc 外部密文信封（与 legacy-event-archive sealOne 输出逐字一致） */
export const ArchiveEncEnvelopeSchema = z
  .object({
    alg: z.literal('AES-256-GCM'),
    key_id: z.string().min(1).max(160),
    iv: z.string().min(1).max(160),
    tag: z.string().min(1).max(160),
    ciphertext: z.string().min(1),
  })
  .strict();
export type ArchiveEncEnvelope = z.infer<typeof ArchiveEncEnvelopeSchema>;

/** archive-keys v1 entry（legacy-event-archive sealOne 输出；恒 active） */
export const ArchiveKeysV1EntrySchema = z
  .object({
    key_id: z.string().min(1).max(160),
    purpose: ArchivePurposeEnum,
    activation_id: z.string().min(1).max(160),
    alg: z.string().min(1).max(160),
    /** KeyProtector 包装后的 DEK（safeStorage/测试 KEK 形状不同，只要求在场） */
    wrapped_dek: z.unknown().refine((v) => v !== undefined && v !== null, {
      message: 'v1 entry wrapped_dek 必须在场',
    }),
    kek_ref: z.string().min(1).max(160),
    created_at: Iso,
    status: z.literal('active'),
  })
  .strict();
export type ArchiveKeysV1Entry = z.infer<typeof ArchiveKeysV1EntrySchema>;

/** archive-keys v1 doc（恰好双 purpose、各一条 active entry、key_id 唯一） */
export const ArchiveKeysV1DocSchema = z
  .object({
    version: z.literal(1),
    entries: z.array(ArchiveKeysV1EntrySchema).length(2),
  })
  .strict()
  .superRefine((doc, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    const keyIds = doc.entries.map((e) => e.key_id);
    if (new Set(keyIds).size !== keyIds.length) issue('v1 entries key_id 必须唯一');
    const gotPurposes = doc.entries.map((e) => e.purpose).sort();
    const expectedPurposes = [...ARCHIVE_PURPOSES].sort();
    if (gotPurposes.length !== expectedPurposes.length
      || gotPurposes.some((p, i) => p !== expectedPurposes[i])) {
      issue('v1 entries 必须恰好覆盖双 purpose 且不重复');
    }
    const activationIds = new Set(doc.entries.map((e) => e.activation_id));
    if (activationIds.size !== 1) issue('v1 entries 必须同属一个 activation_id');
  });
export type ArchiveKeysV1Doc = z.infer<typeof ArchiveKeysV1DocSchema>;

/**
 * 内联归档正文 DataFile 信封（真实 event-ledger.json 磁盘形态）：
 * `{version:2, data: LedgerEvent[]}`，LedgerEvent 主键 `id`。
 */
export const ArchiveInlineLedgerDataSchema = z
  .object({
    version: z.literal(2),
    data: z.array(LedgerEventSchema),
  })
  .strict();
export type ArchiveInlineLedgerData = z.infer<typeof ArchiveInlineLedgerDataSchema>;

/* ================================================================== */
/* 1. 备份 registry：record 联合 / 文档 / txn journal / 恢复分类          */
/* ================================================================== */

export const BACKUP_REGISTRY_FILE = 'backup-registry.json';
export const BACKUP_REGISTRY_STAGE = 'backup-registry.stage';
export const BACKUP_REGISTRY_TXN = 'backup-registry.txn';
export const BACKUP_FORMAT_VERSION = 'gp-encrypted-backup-v1';
export const BACKUP_REGISTRY_SCHEMA = 'gp-backup-registry-v1';
export const BACKUP_REGISTRY_TXN_SCHEMA = 'gp-backup-registry-txn-v1';

const BackupRetentionSchema = z
  .object({ policy: z.string().min(1).max(120) })
  .strict();

const BackupRecordFields = {
  backup_id: Uuid,
  format_version: z.literal(BACKUP_FORMAT_VERSION),
  reason: z.string().min(1).max(120),
  created_at: Iso,
  migration_id: z.string().min(1).max(160),
  source_snapshot_id: z.string().min(1).max(160),
  covered_generation: NonNegInt.nullable(),
  content_sha256: Hex64,
  content_bytes: NonNegInt,
  dek_wrap_alg: z.string().min(1).max(120),
  retention: BackupRetentionSchema,
  file: z.string().min(1).max(260),
};

/** active：wrapped_dek 在场、revoked_at=null、related_erasure_credentials 必须为空 */
export const ActiveBackupRecordSchema = z
  .object({
    ...BackupRecordFields,
    wrapped_dek: z.string().min(1),
    status: z.literal('active'),
    revoked_at: z.null(),
    related_erasure_credentials: z.array(Uuid).length(0),
  })
  .strict();

/** key_revoked：wrapped_dek=null、revoked_at 合法、挂本次凭证 */
export const RevokedBackupRecordSchema = z
  .object({
    ...BackupRecordFields,
    wrapped_dek: z.null(),
    status: z.literal('key_revoked'),
    revoked_at: Iso,
    related_erasure_credentials: z.array(Uuid).min(1),
  })
  .strict();

export const BackupRecordSchema = z.discriminatedUnion('status', [
  ActiveBackupRecordSchema,
  RevokedBackupRecordSchema,
]);
export type BackupRecord = z.infer<typeof BackupRecordSchema>;

const GPBACKUP_FILE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.gpbackup$/i;

export const BackupRegistryDocSchema = z
  .object({
    schema: z.literal(BACKUP_REGISTRY_SCHEMA),
    protector_alg: z.string().min(1).max(120),
    backups: z.record(BackupRecordSchema),
  })
  .strict()
  .refine((doc) => {
    for (const [key, rec] of Object.entries(doc.backups)) {
      // 外层键 === backup_id；file 固定根 <uuid>.gpbackup，无路径分隔/逃逸
      if (key !== rec.backup_id) return false;
      if (!GPBACKUP_FILE_RE.test(rec.file)) return false;
      if (rec.file !== `${rec.backup_id}.gpbackup`) return false;
    }
    return true;
  }, { message: 'registry 外层键必须 === backup_id，file 必须为固定根 <uuid>.gpbackup' });
export type BackupRegistryDoc = z.infer<typeof BackupRegistryDocSchema>;

/**
 * registry txn journal（v0.2.2 P0-1）：携带恢复所需的旧/新 formal SHA 与完整请求身份。
 * source_sha256 = 提交前 formal 旧字节 SHA；expected_sha256 = 提交后 formal 新字节 SHA。
 */
export const BackupRegistryTxnJournalSchema = z
  .object({
    schema: z.literal(BACKUP_REGISTRY_TXN_SCHEMA),
    transaction_id: z.string().min(1).max(160),
    phase: z.enum(['prepared', 'committed']),
    erasure_request_id: Uuid,
    erasure_credential_id: Uuid,
    execution_plan_commitment: Hex64,
    source_sha256: Hex64,
    expected_sha256: Hex64,
    created_at: Iso,
  })
  .strict();
export type BackupRegistryTxnJournal = z.infer<typeof BackupRegistryTxnJournalSchema>;

export type BackupRegistryRecoveryDecision =
  | 'authoritative_no_journal' // 无 journal：formal 权威，清理孤儿 stage
  | 'rollback_before_rename' // prepared，rename 未发生：删 stage+journal，formal 零修改
  | 'commit_forward_after_rename' // prepared/committed，formal=expected：以 formal 采用新 live
  | 'recovery_indeterminate' // formal SHA 非旧非新 / committed 但 formal≠expected
  | 'recovery_identity_preserve'; // journal 损坏或身份（含 transaction_id）与 PlanBody 不符

export interface BackupRegistryRecoveryInput {
  /** 已解析 journal；null=缺失；undefined=损坏 */
  journal: BackupRegistryTxnJournal | null | undefined;
  formalSha: string;
  /** stage SHA；stage 缺失传 null（rename 后 stage 缺失是合法 pending） */
  stageSha: string | null;
  /** 当前 PlanBody 身份（用于核对 journal） */
  planBody: {
    erasure_request_id: string;
    erasure_credential_id: string;
    execution_plan_commitment: string;
  };
  /** 协调器确定性推导出的本次 registry 事务 txid（核对 journal.transaction_id） */
  expectedTransactionId: string;
}

export interface BackupRegistryRecovery {
  decision: BackupRegistryRecoveryDecision;
  journal: BackupRegistryTxnJournal | null;
}

/**
 * registry 崩溃恢复分类（纯函数，§3.2）。
 * 先核 journal↔PlanBody 身份（含确定性 transaction_id）；身份不符（残留他请求 journal）
 * 一律零修改 preserve。rename 前（formal=source）回滚；rename 后（formal=expected）
 * commit-forward；不要求 stage 始终在场。
 */
export function classifyBackupRegistryRecovery(
  input: BackupRegistryRecoveryInput,
): BackupRegistryRecovery {
  const journal = input.journal ?? null;

  // journal 损坏
  if (input.journal === undefined) {
    return { decision: 'recovery_identity_preserve', journal: null };
  }
  if (journal) {
    const pb = input.planBody;
    if (
      journal.transaction_id !== input.expectedTransactionId ||
      journal.erasure_request_id !== pb.erasure_request_id ||
      journal.erasure_credential_id !== pb.erasure_credential_id ||
      journal.execution_plan_commitment !== pb.execution_plan_commitment
    ) {
      return { decision: 'recovery_identity_preserve', journal };
    }
  } else {
    return { decision: 'authoritative_no_journal', journal: null };
  }

  const { formalSha, stageSha } = input;
  if (formalSha === journal.expected_sha256) {
    // rename 已完成：仅当 stage 缺失（合法 pending）或 stage=expected 时 commit-forward
    // 采用新 live；stage 为第三方 SHA（非空、非 expected）说明磁盘与任何已知制品都不符
    // → 结果不确定，禁止采用新 live，fail-closed。
    if (stageSha === null || stageSha === journal.expected_sha256) {
      return { decision: 'commit_forward_after_rename', journal };
    }
    return { decision: 'recovery_indeterminate', journal };
  }
  if (journal.phase === 'prepared' && formalSha === journal.source_sha256) {
    // rename 未发生：stage 缺失或 stage=expected 都回滚
    if (stageSha === null || stageSha === journal.expected_sha256) {
      return { decision: 'rollback_before_rename', journal };
    }
  }
  return { decision: 'recovery_indeterminate', journal };
}

/* ================================================================== */
/* 2. archive-keys v2（active/revoked 真判别联合）                       */
/* ================================================================== */

export const ARCHIVE_KEYS_VERSION = 2 as const;

const KeyEntryCommon = {
  key_id: z.string().min(1).max(160),
  purpose: ArchivePurposeEnum,
  activation_id: Uuid,
  alg: z.string().min(1).max(120),
  kek_ref: z.string().min(1).max(160),
  created_at: Iso,
};

/** active：wrapped_dek 在场、revoked_at/settlement_id=null、凭证数组为空 */
export const ActiveArchiveKeyEntryV2Schema = z
  .object({
    ...KeyEntryCommon,
    wrapped_dek: z.string().min(1),
    status: z.literal('active'),
    revoked_at: z.null(),
    settlement_id: z.null(),
    related_erasure_credentials: z.array(Uuid).length(0),
  })
  .strict();

/** key_revoked：wrapped_dek=null、revoked_at 合法、settlement_id=UUID、凭证数组非空 */
export const RevokedArchiveKeyEntryV2Schema = z
  .object({
    ...KeyEntryCommon,
    wrapped_dek: z.null(),
    status: z.literal('key_revoked'),
    revoked_at: Iso,
    settlement_id: Uuid,
    related_erasure_credentials: z.array(Uuid).min(1),
  })
  .strict();

/** archive-keys v2 单条 entry（status 真判别联合） */
export const ArchiveKeyEntryV2Schema = z.discriminatedUnion('status', [
  ActiveArchiveKeyEntryV2Schema,
  RevokedArchiveKeyEntryV2Schema,
]);
export type ArchiveKeyEntryV2 = z.infer<typeof ArchiveKeyEntryV2Schema>;

const ArchiveKeyCurrentRefSchema = z
  .object({
    key_id: z.string().min(1).max(160),
    status: z.enum(['active', 'key_revoked']),
    activation_id: Uuid,
  })
  .strict();

export const ArchiveKeysV2DocSchema = z
  .object({
    version: z.literal(ARCHIVE_KEYS_VERSION),
    current: perPurpose(ArchiveKeyCurrentRefSchema),
    entries: z.array(ArchiveKeyEntryV2Schema).min(2),
  })
  .strict()
  .refine((doc) => {
    // key_id 全局唯一（禁止重复 key_id 被 find() 任取）
    const allKeyIds = doc.entries.map((e) => e.key_id);
    if (new Set(allKeyIds).size !== allKeyIds.length) return false;

    for (const purpose of ARCHIVE_PURPOSES) {
      const cur = doc.current[purpose];
      const samePurpose = doc.entries.filter((e) => e.purpose === purpose);
      // current.key_id 必须在同 purpose entries 中唯一存在；key/status/activation_id 逐字匹配
      const pointed = samePurpose.filter((e) => e.key_id === cur.key_id);
      if (pointed.length !== 1) return false;
      const entry = pointed[0];
      if (entry.status !== cur.status) return false;
      if (entry.activation_id !== cur.activation_id) return false;
      // 每 purpose 至多一个 active
      const actives = samePurpose.filter((e) => e.status === 'active');
      if (actives.length > 1) return false;
    }
    return true;
  }, {
    message:
      'keys v2：key_id 全局唯一；每 purpose current 逐字匹配唯一 entry（key/status/activation_id）；至多一个 active',
  });
export type ArchiveKeysV2Doc = z.infer<typeof ArchiveKeysV2DocSchema>;

/* ================================================================== */
/* 3. 不可变 ArchiveSettlementManifest + current pointer                 */
/* ================================================================== */

export const SETTLEMENT_MANIFEST_SCHEMA = 'gp-archive-settlement-manifest-v1';
export const SETTLEMENT_CURRENT_SCHEMA = 'gp-archive-settlement-current-v1';

const ActionCommon = {
  purpose: ArchivePurposeEnum,
  old_key_id: z.string().min(1).max(160),
  old_ciphertext_sha256: Hex64,
  removed_event_ids_commitment: Hex64,
  removed_count: NonNegInt,
};

/** revoke_whole：new_key_id / new_ciphertext_sha256 必须为 null */
const RevokeWholeActionSchema = z
  .object({
    ...ActionCommon,
    kind: z.literal('revoke_whole'),
    new_key_id: z.null(),
    new_ciphertext_sha256: z.null(),
  })
  .strict();

/** reseed_filtered：new_key_id 非空、new_ciphertext_sha256 为 Hex64 */
const ReseedFilteredActionSchema = z
  .object({
    ...ActionCommon,
    kind: z.literal('reseed_filtered'),
    new_key_id: z.string().min(1).max(160),
    new_ciphertext_sha256: Hex64,
  })
  .strict();

export const ArchiveSettlementActionSchema = z.discriminatedUnion('kind', [
  RevokeWholeActionSchema,
  ReseedFilteredActionSchema,
]);
export type ArchiveSettlementAction = z.infer<typeof ArchiveSettlementActionSchema>;

export const ArchiveSettlementManifestSchema = z
  .object({
    schema: z.literal(SETTLEMENT_MANIFEST_SCHEMA),
    settlement_id: Uuid,
    previous_settlement_id: Uuid.nullable(),
    previous_settlement_commitment: Hex64.nullable(),
    activation_id: Uuid,
    erasure_request_id: Uuid,
    erasure_credential_id: Uuid,
    execution_plan_commitment: Hex64,
    source_cas: z
      .object({
        archive_keys_sha256: Hex64,
        enc_ciphertext_sha256: perPurpose(Hex64),
      })
      .strict(),
    actions: z.array(ArchiveSettlementActionSchema).max(8),
    transaction_id: z.string().min(1).max(160),
    phase: z.enum(['prepared', 'committing', 'committed']),
    created_at: Iso,
    updated_at: Iso,
  })
  .strict()
  .superRefine((m, ctx) => {
    // previous id / commitment 必须同时为 null 或同时非 null
    if ((m.previous_settlement_id === null) !== (m.previous_settlement_commitment === null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'previous_settlement_id 与 previous_settlement_commitment 必须同时为 null/非 null',
      });
    }
    // actions：purpose 唯一且按 ARCHIVE_PURPOSES 固定顺序排列
    const order = new Map(ARCHIVE_PURPOSES.map((p, i) => [p, i]));
    let lastOrder = -1;
    const seenPurpose = new Set<string>();
    for (const a of m.actions) {
      if (seenPurpose.has(a.purpose)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `actions 中 purpose 重复：${a.purpose}`,
        });
      }
      seenPurpose.add(a.purpose);
      const o = order.get(a.purpose)!;
      if (o <= lastOrder) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'actions 必须按固定 purpose 顺序排列，禁止乱序',
        });
      }
      lastOrder = o;
    }
  });
export type ArchiveSettlementManifest = z.infer<typeof ArchiveSettlementManifestSchema>;

const PointerFields = {
  current_settlement_id: Uuid,
  current_commitment: Hex64,
  previous_settlement_id: Uuid.nullable(),
  previous_settlement_commitment: Hex64.nullable(),
};

/** pointer 快照（不含 schema/updated_at），用于 transaction.json 的 old/new pointer */
const PointerSnapshotSchema = z.object(PointerFields).strict();

export const ArchiveSettlementCurrentPointerSchema = PointerSnapshotSchema.extend({
  schema: z.literal(SETTLEMENT_CURRENT_SCHEMA),
  updated_at: Iso,
})
  .strict()
  .refine(
    (p) => (p.previous_settlement_id === null) === (p.previous_settlement_commitment === null),
    { message: 'pointer previous id/commitment 必须同时为 null/非 null' },
  );
export type ArchiveSettlementCurrentPointer = z.infer<
  typeof ArchiveSettlementCurrentPointerSchema
>;

/** 不可变 manifest 的字节承诺（canonical JSON SHA-256，完整性/意外损坏检测） */
export function computeSettlementManifestCommitment(manifest: unknown): string {
  const parsed = ArchiveSettlementManifestSchema.parse(manifest);
  return sha256Bytes(new TextEncoder().encode(canonicalJson(parsed)));
}

/* ================================================================== */
/* 3b. 冻结 archive_plan + manifest/pointer 锚定交叉核对（§2.3 / §5.1）   */
/* ================================================================== */

/** archive_plan 单 purpose 条目（§2.3；action 三态闭合，none 也保留旧前像） */
export const ErasureArchivePlanEntrySchema = z
  .object({
    purpose: ArchivePurposeEnum,
    action: z.enum(['revoke_whole', 'reseed_filtered', 'none']),
    /** 被移除事件 ID：必须为 UUID、唯一；action='none' 时必须为空 */
    removed_event_ids: z.array(Uuid).max(100000),
    removed_provenance_refs: NonNegInt,
    old_key_id: z.string().min(1).max(160),
    old_ciphertext_sha256: Hex64,
  })
  .strict()
  .superRefine((entry, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    const seen = new Set<string>();
    for (const id of entry.removed_event_ids) {
      if (seen.has(id)) issue(`archive_plan removed_event_ids 重复：${id}`);
      seen.add(id);
    }
    // action 字段闭合：none 必须零移除（事件与 provenance refs 均为 0）
    if (
      entry.action === 'none' &&
      (entry.removed_event_ids.length !== 0 || entry.removed_provenance_refs !== 0)
    ) {
      issue("action='none' 时 removed_event_ids 与 removed_provenance_refs 必须为 0");
    }
  });
export type ErasureArchivePlanEntry = z.infer<typeof ErasureArchivePlanEntrySchema>;

/**
 * 冻结 archive_plan（PlanBody 层，向后兼容）：
 * - 允许空计划：frozen D3b-2 PlanBody 无 archive_plan，经 default([]) 落定，且必须可往返
 *   （重解析显式 [] 不触发内层 length 校验）；
 * - 非空必须恰好双 purpose、按 ARCHIVE_PURPOSES 固定顺序、purpose 唯一。
 * 真实归档结算的“必须完整双 purpose”由 acceptArchiveSettlement 额外强制。
 */
export const ErasureArchivePlanSchema = z
  .array(ErasureArchivePlanEntrySchema)
  .superRefine((entries, ctx) => {
    if (entries.length === 0) return;
    if (entries.length !== ARCHIVE_PURPOSES.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'archive_plan 非空时必须恰好包含双 purpose 条目',
      });
      return;
    }
    const order = new Map(ARCHIVE_PURPOSES.map((p, i) => [p, i]));
    let lastOrder = -1;
    const seen = new Set<string>();
    for (const e of entries) {
      if (seen.has(e.purpose)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `archive_plan purpose 重复：${e.purpose}`,
        });
      }
      seen.add(e.purpose);
      const o = order.get(e.purpose)!;
      if (o <= lastOrder) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'archive_plan 必须按固定 purpose 顺序排列，禁止乱序',
        });
      }
      lastOrder = o;
    }
  });
export type ErasureArchivePlan = z.infer<typeof ErasureArchivePlanSchema>;

/** removed_event_ids 的域隔离承诺（canonical + SHA-256，完整性/意外损坏检测） */
export function computeRemovedEventIdsCommitment(eventIds: readonly string[]): string {
  return sha256Bytes(
    new TextEncoder().encode(
      canonicalJson({ commitment_kind: 'gp-archive-removed-event-ids-v1', event_ids: eventIds }),
    ),
  );
}

/** pointer 锚定单一 manifest 所需的最小字段集（current id/commitment + previous 双字段） */
export interface PointerAnchor {
  current_settlement_id: string;
  current_commitment: string;
  previous_settlement_id: string | null;
  previous_settlement_commitment: string | null;
}

/**
 * pointer 严格锚定单一 manifest（P0-C）：
 * - current_settlement_id === manifest.settlement_id；
 * - current_commitment === manifest 字节承诺；
 * - previous_settlement_id / previous_settlement_commitment 与 manifest 逐字一致。
 * 任一不符 → ERR_ARCHIVE_SETTLEMENT。供链遍历首节点与协调器 staged 新 pointer/manifest
 * 配对校验复用。
 */
export function assertPointerAnchorsManifest(
  pointer: PointerAnchor,
  manifest: ArchiveSettlementManifest,
): void {
  if (pointer.current_settlement_id !== manifest.settlement_id) {
    throw new StorageError(
      'ERR_ARCHIVE_SETTLEMENT',
      'pointer.current_settlement_id 必须等于 manifest.settlement_id',
    );
  }
  if (pointer.current_commitment !== computeSettlementManifestCommitment(manifest)) {
    throw new StorageError(
      'ERR_ARCHIVE_SETTLEMENT',
      'pointer.current_commitment 必须等于其锚定 manifest 的承诺',
    );
  }
  if (pointer.previous_settlement_id !== manifest.previous_settlement_id) {
    throw new StorageError(
      'ERR_ARCHIVE_SETTLEMENT',
      'pointer.previous_settlement_id 必须等于 manifest.previous_settlement_id',
    );
  }
  if (pointer.previous_settlement_commitment !== manifest.previous_settlement_commitment) {
    throw new StorageError(
      'ERR_ARCHIVE_SETTLEMENT',
      'pointer.previous_settlement_commitment 必须等于 manifest.previous_settlement_commitment',
    );
  }
}

/**
 * manifest actions 与冻结 archive_plan 逐 purpose 精确对应（§5.1，P0-B）：
 * - plan action='none'：manifest 不得有该 purpose 的 action；
 * - plan action≠'none'：manifest 必须恰有一条同 purpose action，kind/old_key_id/
 *   old_ciphertext_sha256 一致，removed_event_ids_commitment === 按冻结 removed_event_ids
 *   重算，removed_count 与 purpose 对应（inline=removed_event_ids.length，
 *   provenance=removed_provenance_refs）；
 * - 漏项、额外项、kind/old 前像/removed IDs 不一致 → ERR_ARCHIVE_SETTLEMENT。
 */
export function assertManifestMatchesArchivePlan(
  manifest: ArchiveSettlementManifest,
  archivePlan: ErasureArchivePlan,
): void {
  const parsedPlan = ErasureArchivePlanSchema.parse(archivePlan);
  const actionByPurpose = new Map(manifest.actions.map((a) => [a.purpose, a]));
  for (const entry of parsedPlan) {
    const action = actionByPurpose.get(entry.purpose);
    if (entry.action === 'none') {
      if (action) {
        throw new StorageError(
          'ERR_ARCHIVE_SETTLEMENT',
          `archive_plan 中 ${entry.purpose} 为 none，但 manifest 多出 action`,
        );
      }
      continue;
    }
    if (!action) {
      throw new StorageError(
        'ERR_ARCHIVE_SETTLEMENT',
        `manifest 缺少 ${entry.purpose} 的 action（archive_plan 非 none）`,
      );
    }
    if (action.kind !== entry.action) {
      throw new StorageError(
        'ERR_ARCHIVE_SETTLEMENT',
        `manifest action kind 与 archive_plan 不一致（${entry.purpose}）`,
      );
    }
    if (
      action.old_key_id !== entry.old_key_id ||
      action.old_ciphertext_sha256 !== entry.old_ciphertext_sha256
    ) {
      throw new StorageError(
        'ERR_ARCHIVE_SETTLEMENT',
        `manifest action 旧 key/sha 与 archive_plan 不一致（${entry.purpose}）`,
      );
    }
    if (
      action.removed_event_ids_commitment !==
      computeRemovedEventIdsCommitment(entry.removed_event_ids)
    ) {
      throw new StorageError(
        'ERR_ARCHIVE_SETTLEMENT',
        `manifest removed_event_ids_commitment 与冻结 removed_event_ids 不一致（${entry.purpose}）`,
      );
    }
    const expectedCount =
      entry.purpose === 'gp-migration-provenance'
        ? entry.removed_provenance_refs
        : entry.removed_event_ids.length;
    if (action.removed_count !== expectedCount) {
      throw new StorageError(
        'ERR_ARCHIVE_SETTLEMENT',
        `manifest removed_count 与 archive_plan 计数不一致（${entry.purpose}）`,
      );
    }
  }
  const nonNoneCount = parsedPlan.filter((e) => e.action !== 'none').length;
  if (manifest.actions.length !== nonNoneCount) {
    throw new StorageError(
      'ERR_ARCHIVE_SETTLEMENT',
      'manifest actions 数量与 archive_plan 非 none 条目不符（额外/遗漏 action）',
    );
  }
}

/* ================================================================== */
/* 4. archive-txn transaction.json（pointer 为最终提交点）                */
/* ================================================================== */

export const ARCHIVE_TXN_SCHEMA = 'gp-archive-txn-v1';

/** 固定 stage 制品（键名封闭：enc per purpose、archive_keys、manifest） */
const ArchiveStageShaSchema = z
  .object({
    enc: perPurpose(Hex64),
    archive_keys: Hex64,
    manifest: Hex64,
  })
  .strict();

/** 提交目标正式制品 SHA：enc（解码 ciphertext，per purpose）与 keys v2 */
const ArchiveFormalShaSchema = z
  .object({
    enc_ciphertext: perPurpose(Hex64),
    archive_keys: Hex64,
  })
  .strict();

export const ArchiveTransactionJsonSchema = z
  .object({
    schema: z.literal(ARCHIVE_TXN_SCHEMA),
    transaction_id: z.string().min(1).max(160),
    phase: z.enum(['prepared', 'committing', 'committed']),
    settlement_id: Uuid,
    erasure_request_id: Uuid,
    erasure_credential_id: Uuid,
    execution_plan_commitment: Hex64,
    old_pointer: PointerSnapshotSchema.nullable(),
    new_pointer: PointerSnapshotSchema,
    stage_sha: ArchiveStageShaSchema,
    formal_sha: ArchiveFormalShaSchema,
    created_at: Iso,
    updated_at: Iso,
  })
  .strict()
  .superRefine((txn, ctx) => {
    // new_pointer 必须锚定本次 settlement
    if (txn.new_pointer.current_settlement_id !== txn.settlement_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'new_pointer.current_settlement_id 必须等于 transaction.settlement_id',
      });
    }
    const np = txn.new_pointer;
    if (txn.old_pointer === null) {
      // 首次 settlement：new pointer previous 双字段必须为 null
      if (np.previous_settlement_id !== null || np.previous_settlement_commitment !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'old_pointer 为 null 时，new_pointer 的 previous 双字段必须为 null',
        });
      }
    } else {
      // 后续 settlement：new previous 必须逐字等于 old pointer 的 current
      const op = txn.old_pointer;
      if (
        np.previous_settlement_id !== op.current_settlement_id ||
        np.previous_settlement_commitment !== op.current_commitment
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'new_pointer 的 previous 双字段必须逐字等于 old_pointer 的 current 双字段',
        });
      }
    }
  });
export type ArchiveTransactionJson = z.infer<typeof ArchiveTransactionJsonSchema>;

/* 4.1 事务＋manifest＋权威 PlanBody 的唯一联合验收入口（§5.1 / §6；P0-1/2/3 权威链） */

/** PlanBody 权威验证器签名（严格 Schema + execution 承诺重算一致，返回验证后本体） */
type PlanBodyVerifier = (rawBody: unknown) => ErasurePlanBody;

let planBodyVerifier: PlanBodyVerifier | null = null;

/**
 * 注册 PlanBody 权威验证器（由 erasure-journal 模块加载时一次性注册
 * assertErasurePlanBodyCommitment）。模块初始化先于任何调用方代码，真实验证器
 * 在调用方有机会运行前已注册；槽位只接受首次注册、之后忽略，故无法被抢先
 * 替换或伪造。刻意不加入 kernel-main-entry 策展面（仅供内核模块内部接线）。
 */
export function registerErasurePlanBodyVerifier(verifier: PlanBodyVerifier): void {
  if (planBodyVerifier === null) planBodyVerifier = verifier;
}

export interface ArchiveSettlementAcceptance {
  transaction: ArchiveTransactionJson;
  manifest: ArchiveSettlementManifest;
  archivePlan: ErasureArchivePlan;
}

/**
 * acceptance 运行时身份登记（模块私有，不导出）：只有 acceptArchiveSettlement
 * 内部构造并登记的对象才被 nextArchiveForwardSteps 接受；外部手搓的、结构相同
 * 的普通对象不在集合中，一律拒绝（P0-2，杜绝 TS 之外的伪造 acceptance）。
 */
const acceptedSet = new WeakSet<ArchiveSettlementAcceptance>();

/** 递归深冻结：返回的 acceptance 及其嵌套制品不可被回灌篡改（与 D3b-2 维护绑定一致）。 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const child = (value as Record<string, unknown>)[key];
    if (child !== null && typeof child === 'object' && !Object.isFrozen(child)) {
      deepFreeze(child);
    }
  }
  return Object.freeze(value);
}

/**
 * 归档结算唯一联合验收，commit-forward 只能消费本函数返回的 acceptance：
 * 1. 在函数内部用权威验证器校验 raw PlanBody（严格 Schema + execution 承诺重算一致），
 *    request/credential/execution 承诺与 archive_plan 只从验证后的 body 提取（P0-1），
 *    调用方无法提供真实承诺字符串同时替换 archive_plan；
 * 2. 严格解析 archive-txn transaction.json 与不可变 manifest；
 * 3. transaction/manifest 的 request/credential/execution 承诺必须与权威 body 逐字一致，
 *    manifest settlement_id/transaction_id 必须与 transaction 一致；
 * 4. P0-3：transaction.stage_sha.manifest 必须等于实际 manifest 承诺；formal enc 逐
 *    purpose 绑定——reseed=manifest action 新 ciphertext SHA，none/revoke_whole=冻结
 *    旧 ciphertext SHA；
 * 5. P0-C：transaction.new_pointer 必须锚定 manifest；P0-B：manifest actions 与冻结
 *    archive_plan 逐 purpose 一致。
 * 任一不符 → ERR_ARCHIVE_SETTLEMENT（形状错误抛对应解析错误），fail-closed。
 */
export function acceptArchiveSettlement(input: {
  transaction: unknown;
  manifest: unknown;
  planBody: unknown;
}): ArchiveSettlementAcceptance {
  if (planBodyVerifier === null) {
    throw new StorageError(
      'ERR_ARCHIVE_SETTLEMENT',
      'PlanBody 权威验证器未就绪（erasure-journal 未加载），fail-closed',
    );
  }
  // 权威验证 PlanBody；身份只从验证后的本体提取
  const verifiedBody = planBodyVerifier(input.planBody);
  const archivePlan = verifiedBody.archive_plan;
  if (!archivePlan || archivePlan.length !== ARCHIVE_PURPOSES.length) {
    throw new StorageError(
      'ERR_ARCHIVE_SETTLEMENT',
      '联合验收要求权威 PlanBody 携带完整双 purpose archive_plan（缺失/空计划不得结算）',
    );
  }
  const credentialId = verifiedBody.erasure_credential_id;
  if (!credentialId) {
    throw new StorageError(
      'ERR_ARCHIVE_SETTLEMENT',
      '联合验收要求权威 PlanBody 携带 erasure_credential_id',
    );
  }
  const requestId = verifiedBody.erasure_request_id;
  const executionCommitment = verifiedBody.execution_plan_commitment;

  const transaction = ArchiveTransactionJsonSchema.parse(input.transaction);
  const manifest = ArchiveSettlementManifestSchema.parse(input.manifest);
  const fail = (message: string): never => {
    throw new StorageError('ERR_ARCHIVE_SETTLEMENT', message);
  };
  if (transaction.erasure_request_id !== requestId) {
    fail('transaction.erasure_request_id 与权威 PlanBody 不一致');
  }
  if (transaction.erasure_credential_id !== credentialId) {
    fail('transaction.erasure_credential_id 与权威 PlanBody 不一致');
  }
  if (transaction.execution_plan_commitment !== executionCommitment) {
    fail('transaction.execution_plan_commitment 与权威 PlanBody 不一致');
  }
  if (manifest.erasure_request_id !== requestId) {
    fail('manifest.erasure_request_id 与权威 PlanBody 不一致');
  }
  if (manifest.erasure_credential_id !== credentialId) {
    fail('manifest.erasure_credential_id 与权威 PlanBody 不一致');
  }
  if (manifest.execution_plan_commitment !== executionCommitment) {
    fail('manifest.execution_plan_commitment 与权威 PlanBody 不一致');
  }
  if (manifest.settlement_id !== transaction.settlement_id) {
    fail('manifest.settlement_id 必须等于 transaction.settlement_id');
  }
  if (manifest.transaction_id !== transaction.transaction_id) {
    fail('manifest.transaction_id 必须等于 transaction.transaction_id');
  }

  // P0-3 (a)：stage manifest SHA 必须等于实际 manifest 承诺
  if (transaction.stage_sha.manifest !== computeSettlementManifestCommitment(manifest)) {
    fail('transaction.stage_sha.manifest 必须等于实际 manifest 承诺');
  }
  // P0-3 (b)：formal enc 逐 purpose 绑定 manifest/plan
  const actionByPurpose = new Map<string, ArchiveSettlementAction>(
    manifest.actions.map(
      (a) => [a.purpose, a] as [string, ArchiveSettlementAction],
    ),
  );
  for (const entry of archivePlan) {
    let expected: string;
    if (entry.action === 'reseed_filtered') {
      const action = actionByPurpose.get(entry.purpose);
      if (!action || action.kind !== 'reseed_filtered') {
        throw new StorageError(
          'ERR_ARCHIVE_SETTLEMENT',
          `manifest 缺少 ${entry.purpose} 的 reseed_filtered action`,
        );
      }
      expected = action.new_ciphertext_sha256;
    } else {
      // none / revoke_whole：正式 enc 保持冻结旧 ciphertext
      expected = entry.old_ciphertext_sha256;
    }
    if (transaction.formal_sha.enc_ciphertext[entry.purpose] !== expected) {
      fail(
        `transaction.formal_sha.enc_ciphertext.${entry.purpose} 未绑定 manifest/plan（应${
          entry.action === 'reseed_filtered' ? '为新' : '保持旧'
        } ciphertext SHA）`,
      );
    }
    // stage enc：<purpose>.enc.stage rename 后即正式 enc，stage SHA 必须同为 expected
    if (transaction.stage_sha.enc[entry.purpose] !== expected) {
      fail(
        `transaction.stage_sha.enc.${entry.purpose} 未绑定 manifest/plan 制品（应与 formal 同为${
          entry.action === 'reseed_filtered' ? '新' : '旧'
        } ciphertext SHA）`,
      );
    }
    // source_cas：manifest 记录的旧 ciphertext 前像必须逐 purpose 等于冻结 archive_plan 旧 SHA
    if (manifest.source_cas.enc_ciphertext_sha256[entry.purpose] !== entry.old_ciphertext_sha256) {
      fail(
        `manifest.source_cas.enc_ciphertext_sha256.${entry.purpose} 必须等于冻结 archive_plan 的旧前像`,
      );
    }
  }
  // stage archive_keys：archive-keys.stage rename 后即正式 archive-keys.json，二者必须为同一制品
  if (transaction.stage_sha.archive_keys !== transaction.formal_sha.archive_keys) {
    fail('transaction.stage_sha.archive_keys 必须与 formal archive_keys 为同一制品');
  }

  assertPointerAnchorsManifest(transaction.new_pointer, manifest);
  assertManifestMatchesArchivePlan(manifest, archivePlan);

  const acceptance = deepFreeze({ transaction, manifest, archivePlan });
  acceptedSet.add(acceptance);
  return acceptance;
}

/** 固定 commit-forward 步骤（顺序即切换顺序；pointer 为最终提交点，txn 清理最后） */
export type ArchiveForwardStep =
  | `rename_enc:${ArchivePurpose}`
  | 'rename_keys'
  | 'write_manifest'
  | 'switch_pointer'
  | 'cleanup_txn';

export interface ArchiveObservedState {
  /** per purpose 当前正式 enc 解码 ciphertext SHA */
  enc_ciphertext: Record<string, string>;
  /** 当前正式 archive-keys 字节 SHA */
  archive_keys: string;
  /** 新 manifest 是否已物化（不可变文件存在且承诺匹配） */
  manifest_written: boolean;
  /** current pointer 是否已切到新 settlement */
  pointer_switched: boolean;
  /** txn 目录（transaction.json）是否已清理 */
  txn_cleaned: boolean;
}

/**
 * 据 acceptArchiveSettlement 返回值与当前正式态，按固定顺序给出剩余 commit-forward 步骤
 * （纯函数 §6.2）。只接受联合验收通过的 acceptance；prepared 允许整体回滚（调用方另行
 * 处理），committing/committed 只能向前。
 */
export function nextArchiveForwardSteps(
  acceptance: ArchiveSettlementAcceptance,
  observed: ArchiveObservedState,
): ArchiveForwardStep[] {
  // P0-2：只接受 acceptArchiveSettlement 内部登记的 acceptance；外部手搓/复制的
  // 普通对象即使结构相同也不在集合中，fail-closed。
  if (!acceptedSet.has(acceptance)) {
    throw new StorageError(
      'ERR_ARCHIVE_SETTLEMENT',
      'acceptance 非法：必须来自 acceptArchiveSettlement（伪造/复制对象不可用）',
    );
  }
  const txn = acceptance.transaction;
  const steps: ArchiveForwardStep[] = [];

  // 1. enc 切换：仅 reseed purpose 的正式 enc 应变为 new ciphertext
  for (const purpose of ARCHIVE_PURPOSES) {
    const target = txn.formal_sha.enc_ciphertext[purpose];
    if (observed.enc_ciphertext[purpose] !== target) {
      steps.push(`rename_enc:${purpose}`);
    }
  }
  // 2. keys v2 切换
  if (observed.archive_keys !== txn.formal_sha.archive_keys) steps.push('rename_keys');
  // 3. 不可变 manifest 物化
  if (!observed.manifest_written) steps.push('write_manifest');
  // 4. pointer 切换（最终提交点）
  if (!observed.pointer_switched) steps.push('switch_pointer');
  // 5. txn 目录清理（仅当 pointer 已切换才应到达）
  if (observed.pointer_switched && !observed.txn_cleaned) steps.push('cleanup_txn');
  return steps;
}

/* ================================================================== */
/* 5. 明文删除 per-request manifest（phase⇔收敛不变量）                  */
/* ================================================================== */

export const DELETE_MANIFEST_SCHEMA = 'gp-erasure-delete-manifest-v1';

/** 封闭删除目标 kind（v1 仅本地固定根文件；扩展须显式立法） */
export const DELETE_MANIFEST_KINDS = ['local_file'] as const;
export const DeleteManifestKindEnum = z.enum(DELETE_MANIFEST_KINDS);

/**
 * **冻结的明文/临时/恢复副本 locator**（D3b-3 §2 签认、D3b-6-1 closeout P0-2 落地）。
 *
 * 设计原文（M3-D3B-3-BACKUP-ARCHIVE-SETTLEMENT-DESIGN.md §2）：由可信扫描器枚举，
 * **无扫描器 → 该组不可用 fail-closed（禁空数组冒充）**。D3b-6-1 首版以"该字段不在
 * PlanBody Schema"为由省略该证据，等于把"没有扫描/冻结明文副本"宣称为备份组完整——
 * 这是把设计债当事实。本 Schema 让 prepare 能真正冻结该集合。
 *
 * kind 封闭枚举（固定根白名单语义，见 DELETE_MANIFEST_KINDS）；rel 禁目录分隔/../盘符/
 * 前导斜杠（与 ErasureDeleteManifestSchema 同口径，保证冻结集与执行期 manifest 一致）。
 */
export const ErasurePlaintextLocatorSchema = z
  .object({
    kind: DeleteManifestKindEnum,
    rel: z.string().min(1).max(260),
    before_sha256: Hex64,
    action: z.literal('delete'),
  })
  .strict()
  .superRefine((l, ctx) => {
    if (l.rel.includes('/') || l.rel.includes('\\') || l.rel.includes('..')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '明文副本 locator 的 rel 必须为固定根白名单相对路径',
      });
    }
  });
export type ErasurePlaintextLocator = z.infer<typeof ErasurePlaintextLocatorSchema>;

/** 冻结的明文副本 locator 全集（数组；空数组=可信扫描器已运行并证明无副本） */
export const ErasurePlaintextLocatorsSchema = z
  .array(ErasurePlaintextLocatorSchema)
  .max(10000)
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    for (const l of list) {
      const k = `${l.kind}|${l.rel}`;
      if (seen.has(k)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `明文副本 locator (kind,rel) 重复：${k}`,
        });
      }
      seen.add(k);
    }
  });
export type ErasurePlaintextLocators = z.infer<typeof ErasurePlaintextLocatorsSchema>;

export const DeleteManifestLocatorSchema = z
  .object({
    kind: DeleteManifestKindEnum,
    rel: z.string().min(1).max(260),
    before_sha256: Hex64,
    state: z.enum(['pending', 'deleted', 'already_absent']),
    /**
     * 初始存在分类（D3b-3-3-1 hardening P0-4）：任何删除前耐久记录，消除“rm 后、manifest
     * 落盘前崩溃”造成的 deleted↔already_absent 身份漂移。optional 以兼容旧制品（旧=未分类）。
     */
    initial_state: z.enum(['present', 'absent']).optional(),
  })
  .strict()
  .superRefine((l, ctx) => {
    // 已收敛状态必须与初始分类一致：初始 absent 只能 already_absent；初始 present 不得 already_absent。
    if (l.initial_state === 'absent' && l.state !== 'already_absent') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '初始分类 absent 的 locator 只能为 already_absent',
      });
    }
    if (l.initial_state === 'present' && l.state === 'already_absent') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '初始分类 present 的 locator 不得为 already_absent',
      });
    }
  });
export type DeleteManifestLocator = z.infer<typeof DeleteManifestLocatorSchema>;

export const ErasureDeleteManifestSchema = z
  .object({
    schema: z.literal(DELETE_MANIFEST_SCHEMA),
    erasure_request_id: Uuid,
    erasure_credential_id: Uuid,
    execution_plan_commitment: Hex64,
    locators: z.array(DeleteManifestLocatorSchema).max(10000),
    phase: z.enum(['prepared', 'committed']),
    created_at: Iso,
    updated_at: Iso,
  })
  .strict()
  .superRefine((doc, ctx) => {
    const seen = new Set<string>();
    for (const l of doc.locators) {
      // rel 固定根白名单：禁目录分隔/.. /盘符/前导斜杠
      if (l.rel.includes('/') || l.rel.includes('\\') || l.rel.includes('..')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '删除 manifest 的 rel 必须为固定根白名单相对路径',
        });
      }
      // (kind, rel) 唯一
      const k = `${l.kind}|${l.rel}`;
      if (seen.has(k)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `locator (kind,rel) 重复：${k}`,
        });
      }
      seen.add(k);
    }
    // committed ⇔ 全部 locator 收敛（无 pending）；prepared 允许 pending 与已收敛
    if (doc.phase === 'committed' && doc.locators.some((l) => l.state === 'pending')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'phase=committed 时不得存在 state=pending 的 locator',
      });
    }
  });
export type ErasureDeleteManifest = z.infer<typeof ErasureDeleteManifestSchema>;

/** 删除 manifest 字节承诺（写入 stage6 result） */
export function computeDeleteManifestCommitment(doc: unknown): string {
  const parsed = ErasureDeleteManifestSchema.parse(doc);
  return sha256Bytes(new TextEncoder().encode(canonicalJson(parsed)));
}

/** 全部 locators 收敛（deleted/already_absent）且 committed（Schema 已保证等价） */
export function deleteManifestConverged(doc: ErasureDeleteManifest): boolean {
  return (
    doc.phase === 'committed' &&
    doc.locators.every((l) => l.state === 'deleted' || l.state === 'already_absent')
  );
}

/* ================================================================== */
/* 6. settlement 链遍历 + 逐 purpose 状态向量                            */
/* ================================================================== */

export interface PurposeState {
  key_id: string;
  ciphertext_sha256: string;
  status: 'active' | 'key_revoked';
}

function settlementCommitment(manifest: ArchiveSettlementManifest): string {
  return sha256Bytes(new TextEncoder().encode(canonicalJson(manifest)));
}

export interface WalkSettlementChainInput {
  pointer: ArchiveSettlementCurrentPointer;
  manifestsById: Record<string, ArchiveSettlementManifest>;
  /** ActivationReceipt / 激活证据中的 activation_id（链中所有 manifest 必须同属） */
  expectedActivationId: string;
}

/**
 * 从 current pointer 沿 previous_settlement_id 回溯，返回 root→current 的有序 manifest。
 * 可直接寻址（不扫目录）。fail-closed 条件：
 * - pointer 锚定当前 manifest（current_commitment 与 previous 双字段逐字一致）；
 * - 所有 manifest phase='committed'、activation_id 全部等于 expectedActivationId；
 * - 根节点 previous_settlement_id 与 previous_commitment 必须同时为 null；
 * - 缺环、承诺不符、环、相邻 previous 字段不一致。
 */
export function walkSettlementChain(input: WalkSettlementChainInput): ArchiveSettlementManifest[] {
  const { pointer, manifestsById, expectedActivationId } = input;
  const ordered: ArchiveSettlementManifest[] = [];
  let currentId: string | null = pointer.current_settlement_id;
  let expectedCommitment: string | null = pointer.current_commitment;
  const visited = new Set<string>();

  while (currentId !== null) {
    if (visited.has(currentId)) {
      throw new StorageError('ERR_ARCHIVE_SETTLEMENT', 'settlement 链存在环，fail-closed');
    }
    visited.add(currentId);
    const manifest: ArchiveSettlementManifest = manifestsById[currentId];
    if (!manifest) {
      throw new StorageError('ERR_ARCHIVE_SETTLEMENT', `settlement 链缺环：${currentId}`);
    }
    if (manifest.activation_id !== expectedActivationId) {
      throw new StorageError('ERR_ARCHIVE_SETTLEMENT', 'settlement manifest 跨越 activation，fail-closed');
    }
    if (manifest.phase !== 'committed') {
      throw new StorageError('ERR_ARCHIVE_SETTLEMENT', 'settlement 链中存在非 committed manifest，fail-closed');
    }
    if (expectedCommitment !== null && settlementCommitment(manifest) !== expectedCommitment) {
      throw new StorageError(
        'ERR_ARCHIVE_SETTLEMENT',
        'settlement 承诺与 pointer/前驱记录不一致，链断裂',
      );
    }
    // 仅当前（pointer 直接锚定的）manifest：必须由 pointer 严格锚定
    // （current id/commitment + previous 双字段逐字一致）
    if (ordered.length === 0) {
      assertPointerAnchorsManifest(pointer, manifest);
    }
    // 根节点：previous id 与 commitment 必须同时为 null
    if (
      (manifest.previous_settlement_id === null) !==
      (manifest.previous_settlement_commitment === null)
    ) {
      throw new StorageError(
        'ERR_ARCHIVE_SETTLEMENT',
        '根节点 previous id/commitment 必须同时为 null（禁止 dangling root）',
      );
    }
    ordered.push(manifest);
    currentId = manifest.previous_settlement_id;
    expectedCommitment = manifest.previous_settlement_commitment;
  }

  ordered.reverse(); // root → current

  // 正向复核相邻链接：下一跳的 previous_* 必须等于上一跳 id + commitment
  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1];
    const cur = ordered[i];
    if (
      cur.previous_settlement_id !== prev.settlement_id ||
      cur.previous_settlement_commitment !== settlementCommitment(prev)
    ) {
      throw new StorageError(
        'ERR_ARCHIVE_SETTLEMENT',
        'settlement 相邻前驱字段不一致，链断裂',
      );
    }
  }
  return ordered;
}

/**
 * 逐 purpose 状态向量（§6.4 逐跳算法，纯函数）：
 * - 跳 0：取 ActivationReceipt.archive（active）；
 * - action 缺席（none）：原样传递；
 * - revoke_whole：enc 未动（sha 不变）、status→key_revoked，终态；
 * - reseed_filtered：source(old key/old sha) 必须等于当前状态且当前 active，
 *   然后 → new key/new sha/active；
 * 违例（对已 revoked purpose reseed、source≠上一跳状态）fail-closed。
 */
export function computePurposeStateVector(input: {
  receiptArchive: {
    legacy_inline: { key_id: string; ciphertext_sha256: string };
    provenance: { key_id: string; ciphertext_sha256: string };
  };
  chain: ArchiveSettlementManifest[];
}): Record<ArchivePurpose, PurposeState> {
  const states: Record<string, PurposeState> = {
    'gp-legacy-inline-archive': {
      key_id: input.receiptArchive.legacy_inline.key_id,
      ciphertext_sha256: input.receiptArchive.legacy_inline.ciphertext_sha256,
      status: 'active',
    },
    'gp-migration-provenance': {
      key_id: input.receiptArchive.provenance.key_id,
      ciphertext_sha256: input.receiptArchive.provenance.ciphertext_sha256,
      status: 'active',
    },
  };

  for (const manifest of input.chain) {
    const actionByPurpose = new Map(manifest.actions.map((a) => [a.purpose, a]));
    for (const purpose of ARCHIVE_PURPOSES) {
      const action = actionByPurpose.get(purpose);
      if (!action) continue; // none：原样传递
      const state = states[purpose];
      if (action.kind === 'revoke_whole') {
        // enc 保留：old sha 必须等于当前 sha；状态转 revoked（key_id 不变）
        if (
          action.old_key_id !== state.key_id ||
          action.old_ciphertext_sha256 !== state.ciphertext_sha256
        ) {
          throw new StorageError(
            'ERR_ARCHIVE_SETTLEMENT',
            `revoke_whole 前像与当前状态不符（${purpose}）`,
          );
        }
        states[purpose] = { ...state, status: 'key_revoked' };
      } else {
        // reseed_filtered：不得对已 revoked purpose reseed；source 必须等于当前状态
        if (state.status === 'key_revoked') {
          throw new StorageError(
            'ERR_ARCHIVE_SETTLEMENT',
            `已 revoked 的 purpose 不可再 reseed（${purpose}，终态）`,
          );
        }
        if (
          action.old_key_id !== state.key_id ||
          action.old_ciphertext_sha256 !== state.ciphertext_sha256 ||
          action.new_key_id === null ||
          action.new_ciphertext_sha256 === null
        ) {
          throw new StorageError(
            'ERR_ARCHIVE_SETTLEMENT',
            `reseed source 必须等于上一跳状态且 new 字段完整（${purpose}）`,
          );
        }
        states[purpose] = {
          key_id: action.new_key_id,
          ciphertext_sha256: action.new_ciphertext_sha256,
          status: 'active',
        };
      }
    }
  }

  return states as Record<ArchivePurpose, PurposeState>;
}

/** 终态核验：计算状态向量并与 keys v2 current + 当前 enc 解码 ciphertext SHA 比对 */
export function verifyArchiveSettlementChain(input: {
  receiptArchive: Parameters<typeof computePurposeStateVector>[0]['receiptArchive'];
  pointer: ArchiveSettlementCurrentPointer;
  manifestsById: Record<string, ArchiveSettlementManifest>;
  expectedActivationId: string;
  keysCurrent: Record<
    ArchivePurpose,
    { key_id: string; status: 'active' | 'key_revoked' }
  >;
  currentEncCiphertext: Record<string, string>;
}): { ok: true } | { ok: false; mismatch: string } {
  let chain: ArchiveSettlementManifest[];
  try {
    chain = walkSettlementChain({
      pointer: input.pointer,
      manifestsById: input.manifestsById,
      expectedActivationId: input.expectedActivationId,
    });
  } catch (e) {
    return { ok: false, mismatch: e instanceof StorageError ? e.code : 'settlement_chain' };
  }
  let states: Record<ArchivePurpose, PurposeState>;
  try {
    states = computePurposeStateVector({
      receiptArchive: input.receiptArchive,
      chain,
    });
  } catch (e) {
    return { ok: false, mismatch: e instanceof StorageError ? e.code : 'state_vector' };
  }
  for (const purpose of ARCHIVE_PURPOSES) {
    const s = states[purpose];
    const cur = input.keysCurrent[purpose];
    if (cur.key_id !== s.key_id || cur.status !== s.status) {
      return { ok: false, mismatch: 'keys_current_mismatch' };
    }
    if (input.currentEncCiphertext[purpose] !== s.ciphertext_sha256) {
      return { ok: false, mismatch: 'enc_ciphertext_mismatch' };
    }
  }
  return { ok: true };
}
