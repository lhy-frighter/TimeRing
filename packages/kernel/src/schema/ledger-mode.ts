/**
 * D3a-3-0：ledger_mode 五态识别（**纯只读**，不执行迁移、不写 mode、不生成 activation_id）。
 *
 * 五态（设计方案 v0.2.1 §3）：
 * - inline_only：旧内联库，无三层影子；
 * - inline_with_validated_shadow：内联仍在线权威，三层是已校验影子（D3a-1/2 后当前正常态）；
 * - activating：激活事务进行中（activation journal 为证）；
 * - triple_authoritative：三层为唯一运行权威，旧内联已迁出在线命名空间（仅 electron/file 可达）；
 * - recovery_required：凭证/文件头/三层状态不一致，拒绝猜测，不自动续跑。
 *
 * 两条工程护栏（D3a-3-0 签认口径 + boundary hardening）：
 * 1. 稳态事实源 = storage-meta（+activation journal 收敛记录）；journal 只是"未完成事务证据"，
 *    不是第二个稳态事实源；两类文件头都只是交叉校验副本（inline_header=在线内联账本头、
 *    triple_header=在线三层权威清单头）；任意不一致 → recovery_required。
 * 2. recovery_required 不会自动变回 activating：解析只给出 recovery_hint（可收敛/可回退/不可恢复），
 *    真正继续激活必须经用户确认/恢复协调器；普通启动看到 journal 也不得自动续跑迁移。
 * 3. 有效 triple_authoritative 采用**完整激活元组、全有或全无**（v0.2.1 §6）：
 *    ledger_mode=triple_authoritative + activation_id + activated_at +
 *    activation_generation_exclusive + activation_event_seq_exclusive + receipt_ref +
 *    ledger_format_version=2，缺一即 recovery_required，不做宽松兼容。
 * 4. reason_codes 是封闭枚举（供程序判断）；动态细节（zod 路径、字段名等）只进 diagnostics。
 * 5. activation journal（prepared/committed）必须携带非空 activation_id 且 committed 时与
 *    meta.activation_id 严格一致（v0.2.1 §9.4：activation_id 在 staging 前持久化、崩溃重跑身份不变）。
 * 6. triple 声明下内联账本已迁出在线命名空间，inline_header 自然消失；此时必须由仍在线的
 *    **三层权威清单头**（triple_header，event-envelopes.json / gp:event-erasable 的显式
 *    ledger_format_version）承担一致性副本；{version:2}/{v:2} 文件包装版本不是它，缺失即 recovery。
 */
import { z } from 'zod';

/* ------------------------------------------------------------------ */
/* 枚举与 Schema                                                        */
/* ------------------------------------------------------------------ */

export const LEDGER_MODES = [
  'inline_only',
  'inline_with_validated_shadow',
  'activating',
  'triple_authoritative',
  'recovery_required',
] as const;
export const LedgerModeEnum = z.enum(LEDGER_MODES);
export type LedgerMode = z.infer<typeof LedgerModeEnum>;

/** 稳态模式（可长期停留）；activating/recovery 是过渡态 */
export const STEADY_LEDGER_MODES = ['inline_only', 'inline_with_validated_shadow', 'triple_authoritative'] as const;

export const PLATFORM_KINDS = ['electron', 'web', 'memory'] as const;
export const PlatformKindEnum = z.enum(PLATFORM_KINDS);
export type PlatformKind = z.infer<typeof PlatformKindEnum>;

/**
 * activation journal 阶段：
 * prepared=事务已准备未提交；committed=已提交待重启验证收敛；malformed=日志存在但无法解析。
 */
export const ACTIVATION_JOURNAL_PHASES = ['prepared', 'committed', 'malformed'] as const;
export const ActivationJournalPhaseEnum = z.enum(ACTIVATION_JOURNAL_PHASES);
export type ActivationJournalPhase = z.infer<typeof ActivationJournalPhaseEnum>;

export const RECOVERY_HINTS = ['convergeable', 'rollbackable', 'unrecoverable'] as const;
export const RecoveryHintEnum = z.enum(RECOVERY_HINTS);
export type RecoveryHint = z.infer<typeof RecoveryHintEnum>;

/** event-ledger 磁盘格式版本（只表达磁盘结构，不单独决定权威归属）；缺省=null 表示无声明 */
export const LedgerFormatVersionEnum = z.union([z.literal(1), z.literal(2), z.null()]);

const NonEmptyString = z.string().min(1);

/** storage-meta 中与激活相关的字段（本片只读，不写入；完整元组见模块底部校验） */
const MetaEvidenceSchema = z
  .object({
    /** 未来由激活协调器写入的稳态模式；本片产生的库均无此字段 */
    ledger_mode: LedgerModeEnum.nullable().optional(),
    /** D3a-1/2 时期字段（激活代的旧称）；与完整元组并存时也参与"是否存在声明"判断 */
    dual_body_activation_generation: z.number().int().nonnegative().nullable().optional(),
    dual_body_activated_at: z.string().nullable().optional(),
    // ── v0.2.1 §6 完整激活元组（全有或全无）──
    activation_id: NonEmptyString.nullable().optional(),
    activated_at: NonEmptyString.nullable().optional(),
    activation_generation_exclusive: z.number().int().nonnegative().nullable().optional(),
    activation_event_seq_exclusive: z.number().int().nonnegative().nullable().optional(),
    receipt_ref: NonEmptyString.nullable().optional(),
    /** meta 内的格式副本（与在线文件头交叉校验；triple 稳态时以内联迁出后的 meta 副本为准） */
    ledger_format_version: LedgerFormatVersionEnum.optional(),
  })
  .strict();

const HeaderEvidenceSchema = z
  .object({
    /** 在线**内联**账本（event-ledger）文件头的格式副本；内联迁出在线命名空间时为 null */
    ledger_format_version: LedgerFormatVersionEnum.optional(),
  })
  .strict();

const TripleHeaderEvidenceSchema = z
  .object({
    /**
     * 在线**三层权威清单**（event-envelopes.json / gp:event-erasable）头部显式 ledger_format_version。
     * 注意不是 {version:2}/{v:2} 文件包装版本；triple 稳态/committed 收敛时必须为 2，缺省=null。
     */
    ledger_format_version: LedgerFormatVersionEnum.optional(),
  })
  .strict();

const TriplesEvidenceSchema = z
  .object({
    envelopeCount: z.number().int().nonnegative(),
    linkCount: z.number().int().nonnegative(),
    bodyCount: z.number().int().nonnegative(),
    stubCount: z.number().int().nonnegative(),
    /** 加载期三层闭合校验是否通过（seq 连续、无孤儿、meta 头一致等） */
    closed: z.boolean(),
    /** 是否已持久化任何三层数据（空 stubs 桶不算持久化） */
    persisted: z.boolean(),
    /**
     * 全部持久化信封都由导入对齐存根覆盖、且没有任何内联事件（portable/full 导入库）。
     * 这种库在线内联账本可以为空甚至尚未建文件，但仍属激活前的影子并行态，允许续写内联；
     * 只要有一条非存根信封缺内联权威即为悬空 recovery。
     */
    importStubOnly: z.boolean(),
  })
  .strict();

const InlineEvidenceSchema = z
  .object({
    eventCount: z.number().int().nonnegative(),
    /** 旧内联账本是否仍处于在线命名空间（激活隔离后应为 false；来自磁盘事实而非硬编码） */
    onlinePresent: z.boolean(),
  })
  .strict();

const JournalEvidenceSchema = z
  .object({
    phase: ActivationJournalPhaseEnum,
    activation_id: NonEmptyString.nullable().optional(),
  })
  .strict();

/* ------------------------------------------------------------------ */
/* activation journal 磁盘/存储原文的严格解析（文件端与 Web 端共用一套规则） */
/* ------------------------------------------------------------------ */

/**
 * activation journal 信封的固定格式版本（D3a-3-4 是唯一写入者；当前只识别）。
 * 文件端信封：{version: ACTIVATION_JOURNAL_ENVELOPE_VERSION, data:{phase,activation_id}}；
 * Web 端信封：{v: 同版本, data:{phase,activation_id}}（沿用 localStorage 的 v 包裹键名）。
 * 错误版本、缺信封、未知外层/内层字段、非法 phase、空/非字符串 activation_id 一律 malformed。
 */
export const ACTIVATION_JOURNAL_ENVELOPE_VERSION = 1 as const;

/** journal data 内层：只允许 prepared/committed 且必须带非空 activation_id，无多余字段 */
const ActivationJournalDataSchema = z
  .object({
    phase: z.enum(['prepared', 'committed']),
    activation_id: NonEmptyString,
  })
  .strict();

/** 文件端外层信封（{version,data}，strict 拒绝未知外层字段） */
const ActivationJournalFileEnvelopeSchema = z
  .object({
    version: z.literal(ACTIVATION_JOURNAL_ENVELOPE_VERSION),
    data: ActivationJournalDataSchema,
  })
  .strict();

/** Web 端外层信封（{v,data}，strict 拒绝未知外层字段） */
const ActivationJournalWebEnvelopeSchema = z
  .object({
    v: z.literal(ACTIVATION_JOURNAL_ENVELOPE_VERSION),
    data: ActivationJournalDataSchema,
  })
  .strict();

/** 适配器层 journal 证据（phase=malformed 表示文件/键存在但原文不合法） */
export type ActivationJournalEvidence = {
  phase: ActivationJournalPhase;
  activation_id: string | null;
};

const MALFORMED_JOURNAL_EVIDENCE: ActivationJournalEvidence = Object.freeze({
  phase: 'malformed',
  activation_id: null,
});

/**
 * 严格解析 activation journal 原文（已 JSON.parse 的 unknown 值）。
 * 两后端共用，禁止各自手工摘字段：任何结构/版本/字段/类型违规都返回 malformed 标记，
 * 绝不静默丢弃未知字段；调用方负责区分"不存在（null）"与"存在但非法（malformed）"，
 * 且只读——不删除、不改写坏 journal。
 */
export function parseActivationJournalEvidence(
  raw: unknown,
  wrapper: 'file' | 'web',
): ActivationJournalEvidence {
  const schema = wrapper === 'file'
    ? ActivationJournalFileEnvelopeSchema
    : ActivationJournalWebEnvelopeSchema;
  const result = schema.safeParse(raw);
  if (!result.success) return { ...MALFORMED_JOURNAL_EVIDENCE };
  return { phase: result.data.data.phase, activation_id: result.data.data.activation_id };
}

/** 状态识别证据（由各存储后端在构造/水合阶段缓存；recognize 本身零 IO、零写入） */
export const LedgerModeEvidenceSchema = z
  .object({
    platform: PlatformKindEnum,
    meta: MetaEvidenceSchema.nullable(),
    /** inline_header：在线内联账本文件头副本 */
    header: HeaderEvidenceSchema.nullable().optional(),
    /** triple_header：在线三层权威清单头副本（内联迁出后由它承担一致性副本职责） */
    tripleHeader: TripleHeaderEvidenceSchema.nullable().optional(),
    triples: TriplesEvidenceSchema,
    inline: InlineEvidenceSchema,
    journal: JournalEvidenceSchema.nullable().optional(),
  })
  .strict();
export type LedgerModeEvidence = z.infer<typeof LedgerModeEvidenceSchema>;

/* ------------------------------------------------------------------ */
/* 原因码（封闭词表）——机器判断只允许使用这些值                            */
/* ------------------------------------------------------------------ */

export const LEDGER_MODE_REASONS = {
  PURE_INLINE_NO_SHADOW: 'pure_inline_no_shadow',
  VALIDATED_SHADOW_PARALLEL: 'validated_shadow_parallel',
  JOURNAL_PREPARED_IN_FLIGHT: 'journal_prepared_in_flight',
  JOURNAL_COMMITTED_PENDING_VERIFY: 'journal_committed_pending_restart_verify',
  TRIPLE_AUTHORITATIVE_STEADY: 'triple_authoritative_steady',
  META_JOURNAL_CONFLICT: 'meta_journal_conflict',
  JOURNAL_COMMITTED_ARTIFACTS_MISSING: 'journal_committed_artifacts_missing',
  JOURNAL_COMMITTED_INLINE_STILL_ONLINE: 'journal_committed_inline_still_online',
  JOURNAL_PREPARED_HEADER_V2: 'journal_prepared_header_already_v2',
  JOURNAL_UNREADABLE: 'activation_journal_unreadable',
  JOURNAL_IDENTITY_MISSING: 'activation_journal_identity_missing',
  WEB_FORBIDS_TRIPLE_AUTHORITATIVE: 'web_forbids_triple_authoritative',
  MEMORY_FORBIDS_TRIPLE_AUTHORITATIVE: 'memory_non_persistent_forbids_triple_authoritative',
  ACTIVATION_CLAIM_BUT_TRIPLES_MISSING: 'activation_claim_but_triples_missing',
  ACTIVATION_CLAIM_BUT_TRIPLES_NOT_CLOSED: 'activation_claim_but_triples_not_closed',
  ACTIVATION_CLAIM_BUT_INLINE_STILL_ONLINE: 'triple_claim_but_inline_still_online',
  ACTIVATION_CLAIM_BUT_HEADER_NOT_V2: 'triple_claim_but_header_not_v2',
  ACTIVATION_CLAIM_BUT_TRIPLE_HEADER_NOT_V2: 'triple_claim_but_triple_header_not_v2',
  ACTIVATION_TUPLE_INCOMPLETE: 'activation_tuple_incomplete',
  META_ACTIVATION_FIELDS_INCONSISTENT: 'meta_activation_fields_inconsistent',
  META_HEADER_MISMATCH: 'meta_header_format_mismatch',
  SHADOW_NOT_CLOSED: 'shadow_persisted_but_not_closed',
  SHADOW_WITHOUT_INLINE_AUTHORITY: 'shadow_without_inline_authority_and_without_activation',
  HEADER_V2_WITHOUT_ACTIVATION: 'header_v2_without_activation_claim',
  META_MODE_CONFLICTS_WITH_EVIDENCE: 'meta_ledger_mode_conflicts_with_evidence',
  ILLEGAL_EVIDENCE: 'illegal_evidence',
} as const;

const reasonCodeList = Object.values(LEDGER_MODE_REASONS) as [string, ...string[]];
export const LedgerModeReasonCodeEnum = z.enum(reasonCodeList);
export type LedgerModeReasonCode = z.infer<typeof LedgerModeReasonCodeEnum>;

export const LedgerModeResolutionSchema = z
  .object({
    mode: LedgerModeEnum,
    /** 封闭枚举原因码（程序判断与测试断言只依赖它；至少一个） */
    reason_codes: z.array(LedgerModeReasonCodeEnum).min(1),
    /** 非稳定调试细节（字段名、zod 路径等）；调用方不得据其分支恢复行为 */
    diagnostics: z.array(z.string()),
    /** recovery/activating 的处置提示：仅建议，绝不自动执行 */
    recovery_hint: RecoveryHintEnum.nullable(),
    journal_phase: ActivationJournalPhaseEnum.nullable(),
  })
  .strict();
export type LedgerModeResolution = z.infer<typeof LedgerModeResolutionSchema>;

/* ------------------------------------------------------------------ */
/* 纯解析器                                                             */
/* ------------------------------------------------------------------ */

type MetaEvidence = z.infer<typeof MetaEvidenceSchema>;

function isNonEmpty(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}
function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/** 是否存在任何激活相关声明（任一元组字段/模式声明非空即算） */
function anyActivationField(meta: MetaEvidence): boolean {
  return meta.ledger_mode === 'triple_authoritative'
    || meta.dual_body_activation_generation != null
    || isNonEmpty(meta.dual_body_activated_at)
    || isNonEmpty(meta.activation_id)
    || isNonEmpty(meta.activated_at)
    || isNonNegInt(meta.activation_generation_exclusive)
    || isNonNegInt(meta.activation_event_seq_exclusive)
    || isNonEmpty(meta.receipt_ref)
    || meta.ledger_format_version != null;
}

/**
 * 完整激活元组校验（全有或全无，v0.2.1 §6.1/§6.3）：
 * ledger_mode=triple + 五个凭证字段齐备且类型正确 + meta 格式副本=2。
 */
function activationTupleComplete(meta: MetaEvidence): boolean {
  return meta.ledger_mode === 'triple_authoritative'
    && isNonEmpty(meta.activation_id)
    && isNonEmpty(meta.activated_at)
    && isNonNegInt(meta.activation_generation_exclusive)
    && isNonNegInt(meta.activation_event_seq_exclusive)
    && isNonEmpty(meta.receipt_ref)
    && meta.ledger_format_version === 2;
}

function recovery(
  reasonCodes: LedgerModeReasonCode[],
  hint: RecoveryHint | null,
  diagnostics: string[] = [],
): LedgerModeResolution {
  return {
    mode: 'recovery_required',
    reason_codes: reasonCodes,
    diagnostics,
    recovery_hint: hint,
    journal_phase: null,
  };
}

/**
 * 从证据解析 ledger_mode。纯函数：相同证据必相同结果；不修改入参、不做 IO。
 * 判定顺序：先校验证据 → 再看 journal（在途事务）→ 无 journal 时按稳态证据判定。
 */
export function resolveLedgerMode(rawEvidence: LedgerModeEvidence): LedgerModeResolution {
  const parsed = LedgerModeEvidenceSchema.safeParse(rawEvidence);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    // 原因码保持封闭；zod 路径与 code 只进 diagnostics
    return recovery(
      [LEDGER_MODE_REASONS.ILLEGAL_EVIDENCE],
      'unrecoverable',
      issue ? [`${issue.path.join('.')}:${issue.code}`] : [],
    );
  }
  // 不再触碰原始对象（Schema parse 已产出新对象）
  const ev = parsed.data;
  const meta: MetaEvidence = ev.meta ?? {
    dual_body_activation_generation: null,
  };
  const headerVersion = ev.header?.ledger_format_version ?? null;
  const tripleHeaderVersion = ev.tripleHeader?.ledger_format_version ?? null;
  const metaFormat = meta.ledger_format_version ?? null;
  const journal = ev.journal ?? null;
  const metaMode = meta.ledger_mode ?? null;
  const t = ev.triples;

  // meta 格式副本与在线文件头交叉校验：两者都在时必须一致（文件头只是副本，不是第二事实源）
  if (metaFormat != null && headerVersion != null && metaFormat !== headerVersion) {
    return recovery(
      [LEDGER_MODE_REASONS.META_HEADER_MISMATCH],
      'unrecoverable',
      [`meta=${metaFormat},inline_header=${headerVersion}`],
    );
  }
  if (metaFormat != null && tripleHeaderVersion != null && metaFormat !== tripleHeaderVersion) {
    return recovery(
      [LEDGER_MODE_REASONS.META_HEADER_MISMATCH],
      'unrecoverable',
      [`meta=${metaFormat},triple_header=${tripleHeaderVersion}`],
    );
  }

  /* ── 第一阶段：在途 activation journal（不是稳态事实源） ── */
  if (journal) {
    if (journal.phase === 'malformed') {
      return recovery([LEDGER_MODE_REASONS.JOURNAL_UNREADABLE], 'unrecoverable');
    }
    // Web/memory 不具备激活资格（无 safeStorage / 非持久），出现 journal 本身即异常
    if (ev.platform === 'web') {
      return recovery(
        [LEDGER_MODE_REASONS.WEB_FORBIDS_TRIPLE_AUTHORITATIVE],
        'unrecoverable',
        ['activation_journal_present_on_web'],
      );
    }
    if (ev.platform === 'memory') {
      return recovery(
        [LEDGER_MODE_REASONS.MEMORY_FORBIDS_TRIPLE_AUTHORITATIVE],
        'unrecoverable',
        ['activation_journal_present_on_memory'],
      );
    }
    // P0-1：prepared/committed journal 必须携带非空 activation_id（staging 前持久化、崩溃重跑身份不变）
    if (!isNonEmpty(journal.activation_id)) {
      return recovery(
        [LEDGER_MODE_REASONS.JOURNAL_IDENTITY_MISSING],
        journal.phase === 'prepared' ? 'rollbackable' : 'unrecoverable',
        [journal.phase + '_journal_missing_activation_id'],
      );
    }
    if (journal.phase === 'prepared') {
      // prepared：事务尚未提交，不应已有稳态激活声明，也不应已写 format2 文件头
      if (anyActivationField(meta)) {
        return recovery(
          [LEDGER_MODE_REASONS.META_JOURNAL_CONFLICT],
          'rollbackable',
          ['prepared_but_activation_field_present'],
        );
      }
      if (headerVersion === 2 || metaFormat === 2) {
        return recovery([LEDGER_MODE_REASONS.JOURNAL_PREPARED_HEADER_V2], 'rollbackable');
      }
      return {
        mode: 'activating',
        reason_codes: [LEDGER_MODE_REASONS.JOURNAL_PREPARED_IN_FLIGHT],
        diagnostics: [],
        recovery_hint: 'rollbackable',
        journal_phase: 'prepared',
      };
    }
    // committed：激活事务已提交但重启验证/收敛尚未完成 → 仍是 activating（可收敛），
    // 普通启动不得据此自动进入 triple_authoritative；完整元组必须已经齐备。
    if (!activationTupleComplete(meta)) {
      return recovery(
        [LEDGER_MODE_REASONS.META_JOURNAL_CONFLICT],
        'unrecoverable',
        ['committed_but_activation_tuple_incomplete'],
      );
    }
    if (metaMode === 'inline_only' || metaMode === 'inline_with_validated_shadow') {
      return recovery(
        [LEDGER_MODE_REASONS.META_JOURNAL_CONFLICT],
        'unrecoverable',
        ['committed_but_meta_mode_inline'],
      );
    }
    // P0-1：committed journal 的 activation_id 必须与 meta 严格一致（细节只进 diagnostics）
    if (journal.activation_id !== meta.activation_id) {
      return recovery(
        [LEDGER_MODE_REASONS.META_JOURNAL_CONFLICT],
        'unrecoverable',
        ['committed_journal_meta_activation_id_mismatch'],
      );
    }
    if (!t.persisted || metaFormat !== 2) {
      return recovery(
        [LEDGER_MODE_REASONS.JOURNAL_COMMITTED_ARTIFACTS_MISSING],
        'unrecoverable',
        [!t.persisted ? 'triples_not_persisted' : 'meta_format_not_v2'],
      );
    }
    if (!t.closed) {
      return recovery(
        [LEDGER_MODE_REASONS.JOURNAL_COMMITTED_ARTIFACTS_MISSING],
        'unrecoverable',
        ['triples_not_closed'],
      );
    }
    if (ev.inline.onlinePresent) {
      return recovery([LEDGER_MODE_REASONS.JOURNAL_COMMITTED_INLINE_STILL_ONLINE], 'convergeable');
    }
    // 内联已迁出，三层权威清单头必须显式为 ledger_format_version=2（包装版本不算）
    if (tripleHeaderVersion !== 2) {
      return recovery(
        [LEDGER_MODE_REASONS.JOURNAL_COMMITTED_ARTIFACTS_MISSING],
        'unrecoverable',
        ['triple_header_not_v2'],
      );
    }
    return {
      mode: 'activating',
      reason_codes: [LEDGER_MODE_REASONS.JOURNAL_COMMITTED_PENDING_VERIFY],
      diagnostics: [],
      recovery_hint: 'convergeable',
      journal_phase: 'committed',
    };
  }

  /* ── 第二阶段：无 journal，按稳态证据判定 ── */

  const hasClaim = anyActivationField(meta);

  if (hasClaim) {
    // 非激活稳态模式与激活字段同时存在 → 模式自相矛盾
    if (metaMode === 'inline_only' || metaMode === 'inline_with_validated_shadow') {
      return recovery(
        [LEDGER_MODE_REASONS.META_MODE_CONFLICTS_WITH_EVIDENCE],
        'unrecoverable',
        [`meta_mode=${metaMode}_but_activation_fields_present`],
      );
    }
    // 全有或全无：声明存在但元组不完整 → recovery，不做宽松兼容
    if (!activationTupleComplete(meta)) {
      return recovery([LEDGER_MODE_REASONS.ACTIVATION_TUPLE_INCOMPLETE], 'unrecoverable');
    }
    // 元组完整：只有 electron/file 允许成为 triple 权威
    if (ev.platform === 'web') {
      return recovery([LEDGER_MODE_REASONS.WEB_FORBIDS_TRIPLE_AUTHORITATIVE], 'unrecoverable');
    }
    if (ev.platform === 'memory') {
      return recovery([LEDGER_MODE_REASONS.MEMORY_FORBIDS_TRIPLE_AUTHORITATIVE], 'unrecoverable');
    }
    if (!t.persisted) {
      return recovery([LEDGER_MODE_REASONS.ACTIVATION_CLAIM_BUT_TRIPLES_MISSING], 'unrecoverable');
    }
    if (!t.closed) {
      return recovery([LEDGER_MODE_REASONS.ACTIVATION_CLAIM_BUT_TRIPLES_NOT_CLOSED], 'unrecoverable');
    }
    if (ev.inline.onlinePresent) {
      return recovery([LEDGER_MODE_REASONS.ACTIVATION_CLAIM_BUT_INLINE_STILL_ONLINE], 'convergeable');
    }
    // 内联已迁出在线命名空间时 inline header 为 null 是正常的；仍在线时文件头必须是 v2
    if (headerVersion != null && headerVersion !== 2) {
      return recovery([LEDGER_MODE_REASONS.ACTIVATION_CLAIM_BUT_HEADER_NOT_V2], 'convergeable');
    }
    // P0-2：内联迁出后由仍在线的三层权威清单头承担一致性副本，必须显式为 v2；
    // {version:2}/{v:2} 文件包装版本不是 ledger_format_version，缺失/为 1 一律 recovery。
    if (tripleHeaderVersion !== 2) {
      return recovery(
        [LEDGER_MODE_REASONS.ACTIVATION_CLAIM_BUT_TRIPLE_HEADER_NOT_V2],
        'unrecoverable',
        ['triple_header=' + String(tripleHeaderVersion)],
      );
    }
    return {
      mode: 'triple_authoritative',
      reason_codes: [LEDGER_MODE_REASONS.TRIPLE_AUTHORITATIVE_STEADY],
      diagnostics: [],
      recovery_hint: null,
      journal_phase: null,
    };
  }

  // 无激活声明：任一文件头不得自称为 format2（inline_header 或三层权威清单头都不行）
  if (headerVersion === 2 || metaFormat === 2 || tripleHeaderVersion === 2) {
    return recovery([LEDGER_MODE_REASONS.HEADER_V2_WITHOUT_ACTIVATION], 'unrecoverable');
  }

  // meta 显式声明 activating 但无 journal → 在途证据缺失
  if (metaMode === 'activating') {
    return recovery(
      [LEDGER_MODE_REASONS.META_MODE_CONFLICTS_WITH_EVIDENCE],
      'rollbackable',
      ['activating_without_journal'],
    );
  }

  if (!t.persisted) {
    // 纯内联库（含空新库）
    if (metaMode != null && metaMode !== 'inline_only') {
      return recovery(
        [LEDGER_MODE_REASONS.META_MODE_CONFLICTS_WITH_EVIDENCE],
        'unrecoverable',
        ['expect_inline_only'],
      );
    }
    return {
      mode: 'inline_only',
      reason_codes: [LEDGER_MODE_REASONS.PURE_INLINE_NO_SHADOW],
      diagnostics: [],
      recovery_hint: null,
      journal_phase: null,
    };
  }

  // 三层已持久化：必须闭合，且内联仍是在线权威（影子并行态）
  if (!t.closed) {
    return recovery([LEDGER_MODE_REASONS.SHADOW_NOT_CLOSED], 'unrecoverable');
  }
  if (!ev.inline.onlinePresent && !t.importStubOnly) {
    // 三层在、内联在线权威却不在，又没有激活声明，且并非"纯导入存根库" —— 悬空状态
    return recovery([LEDGER_MODE_REASONS.SHADOW_WITHOUT_INLINE_AUTHORITY], 'unrecoverable');
  }
  if (metaMode != null && metaMode !== 'inline_with_validated_shadow') {
    return recovery(
      [LEDGER_MODE_REASONS.META_MODE_CONFLICTS_WITH_EVIDENCE],
      'unrecoverable',
      ['expect_shadow'],
    );
  }
  return {
    mode: 'inline_with_validated_shadow',
    reason_codes: [LEDGER_MODE_REASONS.VALIDATED_SHADOW_PARALLEL],
    diagnostics: [],
    recovery_hint: null,
    journal_phase: null,
  };
}

/** 便捷判定：是否稳态（可长期停留的模式） */
export function isSteadyLedgerMode(mode: LedgerMode): boolean {
  return (STEADY_LEDGER_MODES as readonly string[]).includes(mode);
}

/* ------------------------------------------------------------------ */
/* D3a-3-2：旧内联写入路径的模式门控（非稳态/三层权威态禁止在线内联写）      */
/* ------------------------------------------------------------------ */

/**
 * 允许走**旧内联写入路径**（在线 event-ledger.json / gp:event-ledger 与三层并行写）
 * 的模式：只有两种 inline 稳态。
 *
 * - activating：维护态，业务写必须暂停（不排队、提示稍后重试）；
 * - recovery_required：内存与磁盘一致性未知，拒绝一切业务写，等恢复协调器；
 * - triple_authoritative：在线内联账本已迁出，**禁止重建** event-ledger，
 *   新事件只能走三层原生写入器（只持久化信封/关联/内容体）。
 */
export const INLINE_WRITABLE_MODES = [
  'inline_only',
  'inline_with_validated_shadow',
] as const;

/** 允许走三层原生写入器（只写三层、不碰在线内联桶）的模式：仅三层权威态 */
export const TRIPLE_NATIVE_WRITABLE_MODES = ['triple_authoritative'] as const;

/** 当前模式是否允许旧内联写入路径 */
export function isInlineWritableMode(mode: LedgerMode | null | undefined): boolean {
  return mode != null && (INLINE_WRITABLE_MODES as readonly string[]).includes(mode);
}

/** 当前模式是否允许三层原生写入器 */
export function isTripleNativeWritableMode(mode: LedgerMode | null | undefined): boolean {
  return mode != null && (TRIPLE_NATIVE_WRITABLE_MODES as readonly string[]).includes(mode);
}

/**
 * 旧内联写入被拒时的稳定原因码（供存储层抛 ERR_LEDGER_STATE 与测试断言）。
 * 返回 null 表示允许写入。
 */
export function inlineWriteBlockCode(mode: LedgerMode | null | undefined): string | null {
  if (isInlineWritableMode(mode)) return null;
  if (mode === 'activating') return 'ERR_LEDGER_ACTIVATING';
  if (mode === 'recovery_required') return 'ERR_LEDGER_RECOVERY_REQUIRED';
  if (mode === 'triple_authoritative') return 'ERR_INLINE_LEDGER_RETIRED';
  return 'ERR_LEDGER_NOT_INLINE_WRITABLE';
}

/* ------------------------------------------------------------------ */
/* D3a-3-2 hardening P0-4：统一业务写路由（frozen 态全局只读）            */
/* ------------------------------------------------------------------ */

/**
 * 允许**任何业务持久化**的稳态模式：两个 inline 稳态 + triple 权威态。
 * activating（维护态）/ recovery_required（一致性未知）下所有公开业务写端口一律拒绝，
 * 只有专用激活/恢复协调器可写；setViewCache/invalidateViewCache 是纯内存派生缓存，不落盘、可豁免。
 */
export const BUSINESS_WRITABLE_MODES = [
  'inline_only',
  'inline_with_validated_shadow',
  'triple_authoritative',
] as const;

/** 当前模式是否允许业务持久化（activating/recovery 为冻结只读态） */
export function isBusinessWritableMode(mode: LedgerMode | null | undefined): boolean {
  return mode != null && (BUSINESS_WRITABLE_MODES as readonly string[]).includes(mode);
}

/** 冻结（全局只读）模式：activating / recovery_required */
export const FROZEN_LEDGER_MODES = ['activating', 'recovery_required'] as const;
export function isFrozenLedgerMode(mode: LedgerMode | null | undefined): boolean {
  return mode === 'activating' || mode === 'recovery_required';
}

/**
 * 业务写被拒时的稳定原因码。返回 null 表示允许业务写。
 */
export function businessWriteBlockCode(mode: LedgerMode | null | undefined): string | null {
  if (isBusinessWritableMode(mode)) return null;
  if (mode === 'activating') return 'ERR_LEDGER_ACTIVATING';
  if (mode === 'recovery_required') return 'ERR_LEDGER_RECOVERY_REQUIRED';
  return 'ERR_LEDGER_BUSINESS_FROZEN';
}
