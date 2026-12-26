/**
 * D3a-3-1：历史内联事件 → 三层权威的第二阶段纯函数（设计 v0.2.1 §4/§6）。
 *
 * 两阶段拆分（§4.1）：
 *   projectLegacyEventSemantics（event-registry.ts）只做**语义投影**，不生成身份；
 *   本模块 materializeEventIdentity 只按显式 IdentityContext **物化身份**：
 *     - first_cutover：A 类 D2 首次 cutover，身份由 migration_id + legacy_event_id
 *       经固定命名空间确定性派生，崩溃重跑逐字节一致；
 *     - backfill：B 类既有影子缺失项在激活维护态补建，身份由**已持久化**的
 *       activation_id + legacy_event_id 确定性派生；
 *     - promote_shadow：B 类已有影子原样晋升，函数体内禁止重新分配任何身份，
 *       并逐条闭合校验语义与既有三层一致。
 *
 * 纪律：
 *   - 确定性路径禁止随机 UUID 源、当前时钟、文件路径、机器名入种子；
 *   - 六类 quarantine 全部 blocking，用户接受也不放行（§4.3）；
 *   - 本模块只出纯函数与类型，不落盘、不迁移、不写 journal、不激活（3-1 边界）。
 */
import { z } from 'zod';
import type { LedgerEvent } from './events';
import {
  MinimalEventEnvelopeSchema,
  UnsequencedEventDraftSchema,
  EventLinkBodySchema,
  EventBodySchema,
  type EventTriple,
  type EventTripleDraft,
} from './event-layers';
import {
  assembleTripleFromSemantics,
  projectLegacyEventSemantics,
  validateTripleConsistency,
  type LegacyEventSemantics,
} from './event-registry';
import { uuidV5 } from './name-uuid';
import { deepEqual } from '../storage/receipt';
import { StorageError } from '../storage/errors';

/* ------------------------------------------------------------------ */
/* 确定性命名 UUID（RFC4122 v5，唯一实现见 name-uuid.ts）               */
/* ------------------------------------------------------------------ */

/**
 * D3a-3 历史迁移身份派生命名空间（固定 UUID，冻结值，禁止改动）。
 * 刻意区别于 import-triple 的 omitted 占位命名空间
 * （6f1d8b34-9c2a-4e77-b2e5-4a91f6c0d321），两条派生链永不碰撞。
 * 与 electron/lib/migration/finalize-cutover.cjs 的 D2 命名空间是同一个值，
 * A 类迁移与 D2 finalize 必须复用同一 uuidV5、同一 name 规范，保证身份不分叉。
 */
export const LEGACY_MIGRATION_ID_NAMESPACE = '9f1c3b7a-4d2e-4a6f-8b0c-1d2e3f405162';

/* ------------------------------------------------------------------ */
/* IdentityContext：身份来源三判别（§4.1）                              */
/* ------------------------------------------------------------------ */

const UuidString = z.string().uuid();

export type IdentityContext =
  | { kind: 'first_cutover'; migration_id: string }
  | { kind: 'backfill'; activation_id: string; legacy_event_id: string }
  | { kind: 'promote_shadow'; existing: EventTriple | EventTripleDraft };

export const FirstCutoverIdentitySchema = z
  .object({ kind: z.literal('first_cutover'), migration_id: UuidString })
  .strict();
export const BackfillIdentitySchema = z
  .object({
    kind: z.literal('backfill'),
    activation_id: UuidString,
    legacy_event_id: UuidString,
  })
  .strict();

export interface MaterializeOptions {
  /** 目标账本序号：number=正式三层；null/缺省=未排序 draft（staging） */
  ledgerSeq?: number | null;
  /** 覆盖来源 schema 版本（默认用语义结果的 gp-inline-v0） */
  sourceSchemaVersion?: string;
}

function assertSafeNonnegInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new StorageError('ERR_INVALID_STATE', `${label} 必须是非负安全整数`);
  }
}

/**
 * B 类晋升：用旧事件重新投影语义，**复用既有全部身份**重组一份"应得三层"，
 * 再与既有影子做全字段 canonical 深比较（白名单制：允许差异为空——身份值就是
 * 从 existing 取的，迁移元数据不进三层本体）。任何非身份语义差异（关联体目标、
 * idempotency_key、audit_metadata、body payload、content_sha256、source_schema_version
 * 等）一律 ERR_EVENT_CORRUPT；即使攻击者篡改正文后同步重算 body 自身 checksum，
 * 也会因与旧事件重投出的 contentSha256 不一致而被阻断。
 * 函数体内不允许出现任何身份分配；通过后返回重新过严格 Schema 的既有记录，
 * event_id/audit_token/body_id/ledger_seq 逐字节不变。
 */
function promoteShadow(
  sem: LegacyEventSemantics,
  existing: EventTriple | EventTripleDraft,
  overrideSeq: number | null | undefined,
): EventTriple | EventTripleDraft {
  validateTripleConsistency(existing);
  const env = existing.envelope;
  if (overrideSeq !== undefined && overrideSeq !== env.ledger_seq) {
    throw new StorageError(
      'ERR_INVALID_STATE',
      'promote_shadow 禁止重新分配 ledger_seq（既有影子身份必须零改动）',
    );
  }
  // 现行影子 event_id 沿用旧内联 ID（运行期投影规则）；不一致说明不是同一事件
  if (env.event_id !== sem.legacy_event_id) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'promote_shadow 的既有 event_id 与旧事件不一致');
  }

  // ① 复用既有身份，用唯一装配实现重组"应得三层"
  let expected: EventTriple | EventTripleDraft;
  try {
    expected = assembleTripleFromSemantics(
      sem,
      {
        eventId: env.event_id,
        auditToken: env.audit_token,
        bodyId: existing.body ? existing.body.body_id : null,
      },
      env.ledger_seq,
    );
  } catch (e) {
    if (e instanceof StorageError) throw e;
    throw new StorageError('ERR_EVENT_CORRUPT', 'promote_shadow 无法用既有身份重组预期三层');
  }

  // ② 既有三层重新过严格 Schema（深拷贝且验证）
  const envelope =
    env.ledger_seq === null
      ? UnsequencedEventDraftSchema.parse(env)
      : MinimalEventEnvelopeSchema.parse(env);
  const link = existing.link ? EventLinkBodySchema.parse(existing.link) : null;
  const body = existing.body ? EventBodySchema.parse(existing.body) : null;
  const reparsed = { envelope, link, body } as EventTriple | EventTripleDraft;

  // ③ 全字段 canonical 深比较（键序无关；逐字节语义相等才放行）
  if (!deepEqual(expected.envelope, reparsed.envelope)) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'promote_shadow 信封非身份字段与旧事件投影不一致');
  }
  if (!deepEqual(expected.link, reparsed.link)) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'promote_shadow 关联体全字段与旧事件投影不一致');
  }
  if (!deepEqual(expected.body, reparsed.body)) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'promote_shadow 内容体（payload/哈希/来源版本）与旧事件投影不一致');
  }
  return reparsed;
}

/**
 * 第二阶段：为一条语义投影结果物化三层身份。
 * 确定性路径（first_cutover/backfill）不读随机源；promote_shadow 只复用既有身份。
 */
export function materializeEventIdentity(
  sem: LegacyEventSemantics,
  ctx: IdentityContext,
  opts: MaterializeOptions = {},
): EventTriple | EventTripleDraft {
  const seq = opts.ledgerSeq ?? null;
  if (seq !== null) assertSafeNonnegInt(seq, 'ledgerSeq');

  if (ctx.kind === 'promote_shadow') {
    return promoteShadow(sem, ctx.existing, opts.ledgerSeq);
  }

  let scopeId: string;
  if (ctx.kind === 'first_cutover') {
    const parsed = FirstCutoverIdentitySchema.safeParse(ctx);
    if (!parsed.success) {
      throw new StorageError(
        'ERR_INVALID_STATE',
        `first_cutover 身份上下文非法: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message ?? ''}`,
      );
    }
    scopeId = parsed.data.migration_id;
  } else {
    const parsed = BackfillIdentitySchema.safeParse(ctx);
    if (!parsed.success) {
      throw new StorageError(
        'ERR_INVALID_STATE',
        `backfill 身份上下文非法: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message ?? ''}`,
      );
    }
    if (parsed.data.legacy_event_id !== sem.legacy_event_id) {
      throw new StorageError(
        'ERR_INVALID_STATE',
        'backfill 的 legacy_event_id 必须与语义投影的旧事件 ID 一致',
      );
    }
    scopeId = parsed.data.activation_id;
  }

  // RFC4122 v5：name 规范必须与 D2 finalize-cutover 完全一致
  // （`${scopeId}:${legacyId}`，无任何算法前缀），保证 A 类迁移与 D2 既有 target ID 不分叉。
  const ns = LEGACY_MIGRATION_ID_NAMESPACE;
  const legacyId = sem.legacy_event_id;
  const eventId = uuidV5(ns, `${scopeId}:${legacyId}`);
  const auditToken = uuidV5(ns, `${scopeId}:${legacyId}:audit`);
  const bodyId = sem.hasBody ? uuidV5(ns, `${scopeId}:${legacyId}:body`) : null;
  return assembleTripleFromSemantics(sem, { eventId, auditToken, bodyId }, seq, opts.sourceSchemaVersion);
}

/**
 * 为未排序 draft 分配目标账本序号，产出正式三层记录（只改序号，不触碰其他身份）。
 * 源/目标序号是两个概念：目标 seq 由此处分配，旧 seq 只作为 source_ledger_seq 旁存。
 */
export function assignTripleSequence(draft: EventTripleDraft, ledgerSeq: number): EventTriple {
  assertSafeNonnegInt(ledgerSeq, 'ledgerSeq');
  if (draft.envelope.ledger_seq !== null) {
    throw new StorageError('ERR_INVALID_STATE', 'assignTripleSequence 只接受 ledger_seq=null 的 draft');
  }
  const envelope = MinimalEventEnvelopeSchema.parse({ ...draft.envelope, ledger_seq: ledgerSeq });
  const link = draft.link ? EventLinkBodySchema.parse(draft.link) : null;
  const body = draft.body ? EventBodySchema.parse(draft.body) : null;
  return { envelope, link, body };
}

/* ------------------------------------------------------------------ */
/* 六类 blocking quarantine（§4.3）与三计数（§6.3）                    */
/* ------------------------------------------------------------------ */

/**
 * 六类阻断型隔离原因，全部 blocking、用户接受也不放行：
 * - unknown_event_type：未知 event_type（Registry 未登记）；
 * - undeterminable_family：无法确定事件族/关联支系；
 * - duplicate_event_id：批次内重复 legacy event id；
 * - physical_order_break：物理顺序断裂（legacy_index 与位置不一致）；
 * - governance_semantics_unrecognizable：治理授权语义无法识别；
 * - unsafe_envelope：无法建立安全信封（负载形状/严格 Schema 失败）。
 */
export const QUARANTINE_REASON_CODES = [
  'unknown_event_type',
  'undeterminable_family',
  'duplicate_event_id',
  'physical_order_break',
  'governance_semantics_unrecognizable',
  'unsafe_envelope',
] as const;
export const QuarantineReasonCodeEnum = z.enum(QUARANTINE_REASON_CODES);
export type QuarantineReasonCode = z.infer<typeof QuarantineReasonCodeEnum>;

/** 六类原因恒为阻断；展示性缺损（未来扩展）才允许 user-accepted，本片不产生 */
const BLOCKING_REASONS: ReadonlySet<QuarantineReasonCode> = new Set(QUARANTINE_REASON_CODES);

export function isBlockingQuarantineReason(code: QuarantineReasonCode): boolean {
  return BLOCKING_REASONS.has(code);
}

/** 六类 blocking 一律不允许"用户接受后放行"；本函数对六类恒返回 false */
export function canUserAcceptQuarantine(code: QuarantineReasonCode): boolean {
  return !BLOCKING_REASONS.has(code);
}

export interface QuarantinedLegacyEvent {
  /** 输入批次中的物理位置 */
  legacy_index: number;
  /** 旧事件 ID（损坏到无法读取时为 null） */
  legacy_event_id: string | null;
  reason_code: QuarantineReasonCode;
  /** 六类恒 true */
  blocking: true;
  /** 六类恒 false */
  user_accept_allowed: false;
  /** 非稳定调试细节（不进正式账本、不进永久信封） */
  diagnostics: string;
}

/**
 * 语义/形状错误 → 封闭原因码。默认 fail-closed 归 unsafe_envelope，
 * 绝不"归不了类就静默丢弃"。
 */
function classifySemanticsError(ev: LedgerEvent, err: unknown): QuarantineReasonCode {
  const code = err instanceof StorageError ? err.code : '';
  const message = err instanceof Error ? err.message : String(err);
  if (ev.event_type === 'governance') {
    // 治理事件任何形状失败都视为治理语义不可识别（授权语义不能猜）
    return 'governance_semantics_unrecognizable';
  }
  if (code === 'ERR_EVENT_UNREGISTERED') {
    if (message.includes('未登记事件类型') || message.includes('未登记严格输入 Schema')) {
      return 'unknown_event_type';
    }
    return 'undeterminable_family';
  }
  if (code === 'ERR_EVENT_UNKNOWN_FIELD') return 'unsafe_envelope';
  if (code === 'ERR_EVENT_CORRUPT') return 'undeterminable_family';
  return 'unsafe_envelope';
}

/**
 * 投影层计数（v0.2.1 §6.3 / D3a-2 P1：信封/关联体/内容体分别计数，
 * 不用 has_payload 统一公式）。**只统计语义投影阶段的期望值**：
 * actual_* 属于物化阶段，由 countMaterializedTriples 从真实三层结果计算，
 * 禁止在投影阶段把 actual 提前填成 expected（否则计数成为恒等式，
 * 发现不了物化阶段丢失 link/body）。
 */
export interface ProjectionCounts {
  /** 输入旧事件总数（期望信封数，含被隔离项） */
  expected_envelopes: number;
  /** 可投影事件中应带关联体的数量 */
  expected_links: number;
  /** 可投影事件中应带内容体的数量 */
  expected_content_bodies: number;
  /** 被隔离条数（六类全部 blocking） */
  quarantined: number;
  blocking: number;
  /** 连事件族都无法判定的隔离条数（无法计入 expected_links/bodies） */
  undecidable: number;
}

/** 物化层计数：只允许从物化后的真实 triples 计算 */
export interface MaterializedCounts {
  actual_envelopes: number;
  actual_links: number;
  actual_content_bodies: number;
}

/** 统一物化闸门报告：expected 来自语义层，actual 来自物化层，逐项对比 */
export interface MaterializationGateReport {
  ok: boolean;
  expected: { envelopes: number; links: number; content_bodies: number };
  actual: MaterializedCounts;
  /** 不一致项的稳定原因码（不携带正文） */
  mismatches: string[];
}

export interface LegacyBatchItem {
  /** 旧账本物理位置（从 0 起、必须连续且与数组位置一致） */
  legacy_index: number;
  ev: LedgerEvent;
}

export interface SemanticsBatchResult {
  /** 按物理顺序排列的可投影语义结果 */
  semantics: LegacyEventSemantics[];
  quarantined: QuarantinedLegacyEvent[];
  counts: ProjectionCounts;
}

const UNDECIDABLE_REASONS: ReadonlySet<QuarantineReasonCode> = new Set([
  'unknown_event_type',
  'undeterminable_family',
  'governance_semantics_unrecognizable',
]);

/**
 * 批量语义投影（纯函数）：逐事件 projectLegacyEventSemantics，
 * 同时完成物理顺序检查、批次内 legacy id 去重与六类 blocking 归类、三计数。
 * 不按时间戳重排（§4.4：旧事件严格保留原物理顺序）。
 */
export function projectLegacySemanticsBatch(items: LegacyBatchItem[]): SemanticsBatchResult {
  const semantics: LegacyEventSemantics[] = [];
  const quarantined: QuarantinedLegacyEvent[] = [];
  const seenIds = new Map<string, number>();

  items.forEach((item, position) => {
    const index = item.legacy_index;
    const ev = item.ev;
    const quarantine = (reason_code: QuarantineReasonCode, diagnostics: string): void => {
      quarantined.push({
        legacy_index: index,
        legacy_event_id: typeof ev?.id === 'string' ? ev.id : null,
        reason_code,
        blocking: true,
        user_accept_allowed: false,
        diagnostics: diagnostics.slice(0, 300),
      });
    };

    if (!Number.isSafeInteger(index) || index !== position) {
      quarantine('physical_order_break', `期望物理位置 ${position}，实际 legacy_index=${String(index)}`);
      return;
    }
    if (!ev || typeof ev.id !== 'string') {
      quarantine('unsafe_envelope', '批次项缺少合法 LedgerEvent');
      return;
    }
    const firstSeen = seenIds.get(ev.id);
    if (firstSeen !== undefined) {
      quarantine('duplicate_event_id', `legacy event id 重复，首次出现于位置 ${firstSeen}`);
      return;
    }
    try {
      const sem = projectLegacyEventSemantics(ev);
      seenIds.set(ev.id, position);
      semantics.push(sem);
    } catch (err) {
      const reason = classifySemanticsError(ev, err);
      seenIds.set(ev.id, position);
      quarantine(reason, err instanceof Error ? err.message : String(err));
    }
  });

  const counts: ProjectionCounts = {
    expected_envelopes: items.length,
    expected_links: semantics.reduce((n, s) => n + (s.hasLink ? 1 : 0), 0),
    expected_content_bodies: semantics.reduce((n, s) => n + (s.hasBody ? 1 : 0), 0),
    quarantined: quarantined.length,
    blocking: quarantined.filter((q) => isBlockingQuarantineReason(q.reason_code)).length,
    undecidable: quarantined.filter((q) => UNDECIDABLE_REASONS.has(q.reason_code)).length,
  };
  return { semantics, quarantined, counts };
}

/** 统计一批已物化三层的实际信封/关联体/内容体数量（actual 的唯一合法来源） */
export function countMaterializedTriples(triples: ReadonlyArray<EventTriple | EventTripleDraft>): MaterializedCounts {
  return {
    actual_envelopes: triples.length,
    actual_links: triples.filter((t) => t.link !== null).length,
    actual_content_bodies: triples.filter((t) => t.body !== null).length,
  };
}

/**
 * 统一物化闸门（纯函数）：语义层期望 vs 物化层实际逐项对比。
 * - 期望信封数 = 可投影语义条数（= 输入数 - 隔离数，由批次结果内部自洽校验）；
 * - 任一 expected != actual 即 ok=false，调用方必须阻断，不得继续激活/落位。
 */
export function materializationGateReport(
  batch: SemanticsBatchResult,
  triples: ReadonlyArray<EventTriple | EventTripleDraft>,
): MaterializationGateReport {
  const expected = {
    envelopes: batch.semantics.length,
    links: batch.counts.expected_links,
    content_bodies: batch.counts.expected_content_bodies,
  };
  const actual = countMaterializedTriples(triples);
  const mismatches: string[] = [];
  // 批次内部自洽：输入数 = 可投影 + 隔离
  if (batch.counts.expected_envelopes !== batch.semantics.length + batch.counts.quarantined) {
    mismatches.push('projection_counts_inconsistent');
  }
  if (actual.actual_envelopes !== expected.envelopes) mismatches.push('envelope_count');
  if (actual.actual_links !== expected.links) mismatches.push('link_count');
  if (actual.actual_content_bodies !== expected.content_bodies) mismatches.push('content_body_count');
  return { ok: mismatches.length === 0, expected, actual, mismatches };
}

/** 断言版闸门：不一致直接 ERR_EVENT_CORRUPT fail-closed（错误信息不含正文） */
export function assertMaterializationGate(
  batch: SemanticsBatchResult,
  triples: ReadonlyArray<EventTriple | EventTripleDraft>,
): MaterializationGateReport {
  const report = materializationGateReport(batch, triples);
  if (!report.ok) {
    throw new StorageError(
      'ERR_EVENT_CORRUPT',
      `三层物化数量与语义期望不一致: ${report.mismatches.join(',')}`,
    );
  }
  return report;
}

/**
 * 批量身份物化：对每条语义按 ctxFor 返回的 IdentityContext 物化身份。
 * - seqStart 缺省：全部产出未排序 draft（staging）；
 * - seqStart 提供：按物理顺序从 seqStart 连续分配目标账本序号，产出正式三层。
 * 语义层已过滤形状错误，这里再出错属于编程/身份错误，fail-closed 直接抛出。
 */
export function materializeSemanticsBatch(
  semantics: LegacyEventSemantics[],
  ctxFor: (sem: LegacyEventSemantics, position: number) => IdentityContext,
  seqStart?: number,
): Array<EventTriple | EventTripleDraft> {
  if (seqStart !== undefined) assertSafeNonnegInt(seqStart, 'seqStart');
  const triples = semantics.map((sem, position) => {
    const ctx = ctxFor(sem, position);
    if (ctx.kind === 'promote_shadow') {
      return materializeEventIdentity(sem, ctx);
    }
    const seq = seqStart === undefined ? null : seqStart + position;
    return materializeEventIdentity(sem, ctx, { ledgerSeq: seq });
  });
  // 物化层自检：actual 必须等于语义层期望（缺 link/body/信封在此被拦截，
  // 不依赖调用方记得跑闸门）。
  const expected = {
    envelopes: semantics.length,
    links: semantics.reduce((n, s) => n + (s.hasLink ? 1 : 0), 0),
    content_bodies: semantics.reduce((n, s) => n + (s.hasBody ? 1 : 0), 0),
  };
  const actual = countMaterializedTriples(triples);
  const mismatches: string[] = [];
  if (actual.actual_envelopes !== expected.envelopes) mismatches.push('envelope_count');
  if (actual.actual_links !== expected.links) mismatches.push('link_count');
  if (actual.actual_content_bodies !== expected.content_bodies) mismatches.push('content_body_count');
  if (mismatches.length > 0) {
    throw new StorageError('ERR_EVENT_CORRUPT', `批量物化数量与语义期望不一致: ${mismatches.join(',')}`);
  }
  return triples;
}

/* ------------------------------------------------------------------ */
/* 激活边界纯函数（§6.1；与 D3a-2 cutoff 同口径的严格排他语义）         */
/* ------------------------------------------------------------------ */

export const ACTIVATION_BOUNDARY_POLICY_VERSION = 'gp-activation-boundary-v1';

export interface ActivationLedgerHead {
  /** 激活提交前的当前 generation */
  generation: number;
  /** 激活提交前的下一事件序号（= max(ledger_seq)+1，空账本为 0） */
  next_event_seq: number;
}

export interface ActivationBoundary {
  /** 激活前提交：generation < activation_generation_exclusive（故取 generation+1） */
  activation_generation_exclusive: number;
  /** 激活前事件：ledger_seq < activation_event_seq_exclusive（取 next_event_seq） */
  activation_event_seq_exclusive: number;
  policy_version: typeof ACTIVATION_BOUNDARY_POLICY_VERSION;
}

/**
 * 由激活前账本头计算双维排他边界（纯函数，不读时钟）。
 * 世代与事件都用严格小于：请求/激活提交自身的新 generation 不在范围内。
 * 整数上限保护，溢出直接 fail-closed。
 */
export function buildActivationBoundary(head: ActivationLedgerHead): ActivationBoundary {
  if (!head || typeof head !== 'object') {
    throw new StorageError('ERR_INVALID_STATE', 'buildActivationBoundary 需要账本头入参');
  }
  assertSafeNonnegInt(head.generation, 'generation');
  assertSafeNonnegInt(head.next_event_seq, 'next_event_seq');
  const generationExclusive = head.generation + 1;
  if (generationExclusive > Number.MAX_SAFE_INTEGER) {
    throw new StorageError('ERR_INVALID_STATE', 'activation_generation_exclusive 超出安全整数上限');
  }
  if (head.next_event_seq > Number.MAX_SAFE_INTEGER) {
    throw new StorageError('ERR_INVALID_STATE', 'activation_event_seq_exclusive 超出安全整数上限');
  }
  return {
    activation_generation_exclusive: generationExclusive,
    activation_event_seq_exclusive: head.next_event_seq,
    policy_version: ACTIVATION_BOUNDARY_POLICY_VERSION,
  };
}
