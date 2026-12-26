/**
 * D3b-1 对象物理擦除端口的纯事务变换（D3b 设计 v0.2.1 §3.1/§7）。
 *
 * 不落盘、不推进 generation、不分配 activation 身份、不接触 DEK/journal：只在给定的
 * 领域+三层状态快照上完成
 *   ① 请求自洽校验（UUID/去重/解除指令形状/审计草稿与解除计数一致）；
 *   ② 快照闸门：目标对象/候选存在性、治理对象禁物理删除、重算入向引用闭包
 *      （blocking 必须为空、与规划器冻结指令 canonical 一致）、审计草稿逐字段白名单；
 *   ③ 物理删除 objects/objectSeq、proposalRecords、关联 reminder 项；
 *   ④ 对幸存对象执行引用解除（single 置 null、array 按冻结 remove_ids 移成员），
 *      每条幸存对象经 AnyObjectSchema 重解析；
 *   ⑤ changed 批次物化恰好一条 erasure_references_unlinked 完成凭证三层（连续 seq，
 *      解除计数允许为 0；全 no-op 批次不物化）；
 *   ⑥ recognizeCompletedErasure 识别崩溃后同 request 同计划的成功重放（零写入收敛）。
 *
 * 文件端在克隆 WorkView 上调用、单 FileTransaction 提交后才交换 live；Memory 测试替身
 * （仅测试可见 harness）复用同一实现。任何预检失败抛 StorageError；函数内部先克隆，
 * 绝不修改入参状态，不产生部分应用。
 *
 * 本模块不删除任何事件信封/内容体/关联体（事件层 redaction 是独立阶段事务）、
 * 不立对象墓碑（"曾存在"由信封骨架 + 计数型审计事件承担）。
 */
import { AnyObjectSchema, type AnyObject } from '../schema/objects';
import { computeInboundReferenceClosure, type UnlinkInstruction } from '../schema/erasure-closure';
import {
  ENVELOPE_SCHEMA_VERSION,
  ErasureReferencesEventLinkSchema,
  MinimalEventEnvelopeSchema,
  UnsequencedEventDraftSchema,
  type EventBody,
  type EventLinkBody,
  type EventTriple,
  type EventTripleDraft,
  type MinimalEventEnvelope,
} from '../schema/event-layers';
import { validateTripleConsistency } from '../schema/event-registry';
import type { ProposalRecord } from '../schema/proposal-record';
import { canonicalJson, sha256Bytes } from './receipt';
import { StorageError } from './errors';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * 治理/迁移对象不得经本端口物理删除：它们有专门的治理自清理（D3b-4）与迁移闭包，
 * 普通对象擦除请求携带这些类型一律 fail-closed。
 */
const NON_PHYSICAL_DELETE_TYPES: ReadonlySet<string> = new Set(['erasure_request', 'migration_ledger']);

/** 文件端擦除请求（内部端口；不进 IPC/preload/renderer，D3b-2 协调器持票调用） */
export interface EraseDomainObjectsRequest {
  /** 触发本次擦除的 ErasureRequest 对象 ID（同时绑定能力票据与审计关联体） */
  erasure_request_id: string;
  /** 待物理删除的成长对象 ID */
  object_ids: string[];
  /** 待物理删除的候选当前态记录 ID */
  proposal_ids: string[];
  /** 规划器冻结的入向引用解除指令（存储端重算闭包并 canonical 比对，不信任入参） */
  unlink: UnlinkInstruction[];
  /** 关联 reminder 可重建项键名（缺失按 no-op；growth-drafts 草稿删除在 D3b-2 主进程侧） */
  reminder_keys: string[];
  /**
   * changed 批次必须恰好一条 erasure_references_unlinked 草稿（解除计数允许为 0：
   * 纯对象删除批次也必须留下一条完成凭证）；全 no-op 批次必须为 null。
   */
  audit_triple: EventTripleDraft | null;
  /**
   * 冻结计划承诺：canonical(对象/候选/reminder/解除指令集合) 的 SHA-256（64 位小写
   * 十六进制）。存储端重算并比对，不信任入参；随完成凭证审计信封持久化，供崩溃重放
   * 识别“同 request 同计划”的成功重放与“同 request 异计划”的冲突。
   */
  plan_commitment: string;
  /** 乐观并发基线 */
  expected: { generation: number; next_event_seq: number };
  /** 批次时间（审计信封 occurred_at 必须绑定此值） */
  now: string;
  /**
   * D3b-2 步骤 2：预分配 business_audit_event_id（PreallocatedEvents.business_audit_event_id）。
   * 维护绑定态必须提供，存储端核对物化审计 applied.auditEventId 与此逐字相等，不符即整批拒绝；
   * 非维护态（D3b-1 直连/测试）省略时保持随机草稿路径不变。
   */
  frozen_audit_event_id?: string;
}

export interface EraseDomainObjectsReceipt {
  erasure_request_id: string;
  /** 是否发生任何持久化变化（全 no-op 与成功重放均为 false，零事务零推进） */
  changed: boolean;
  /** true 表示本次调用识别到该 request 的批次此前已提交，直接返回稳定完成结果（零写入） */
  replayed: boolean;
  deleted_object_ids: string[];
  deleted_proposal_ids: string[];
  removed_reminder_keys: string[];
  /** 实际解除的入向引用条数（single=1，array=remove_ids 成员数） */
  unlinked_reference_count: number;
  audit_event_id: string | null;
  audit_event_seq: number | null;
  head_before: { generation: number; next_event_seq: number };
  head_after: { generation: number; next_event_seq: number };
}

/** 擦除应用前的领域+三层状态视图（文件端取自克隆 WorkView；测试替身自行构造） */
export interface DomainErasureStateView {
  objects: Map<string, AnyObject>;
  objectSeq: Map<string, number>;
  proposalRecords: Map<string, ProposalRecord>;
  reminderState: Record<string, unknown>;
  envelopes: MinimalEventEnvelope[];
  /** event_id -> 关联体 */
  links: Map<string, EventLinkBody>;
  /** body_id -> 内容体 */
  bodiesById: Map<string, EventBody>;
  /** event_id -> body_id */
  bodyEventIndex: Map<string, string>;
  /** 当前账本下一序号（= max(envelope.ledger_seq)+1） */
  nextEventSeq: number;
}

export interface AppliedDomainErasure {
  objects: Map<string, AnyObject>;
  objectSeq: Map<string, number>;
  proposalRecords: Map<string, ProposalRecord>;
  reminderState: Record<string, unknown>;
  envelopes: MinimalEventEnvelope[];
  links: Map<string, EventLinkBody>;
  bodiesById: Map<string, EventBody>;
  bodyEventIndex: Map<string, string>;
  nextEventSeq: number;
  deletedObjectIds: string[];
  deletedProposalIds: string[];
  removedReminderKeys: string[];
  touchedObjectIds: string[];
  unlinkedReferenceCount: number;
  auditEventId: string | null;
  auditEventSeq: number | null;
}

/** 解除指令聚合计数：single 计 1；array 计 remove_ids 成员数 */
export function countUnlinked(instructions: readonly UnlinkInstruction[]): number {
  let n = 0;
  for (const ins of instructions) {
    if (ins.container === 'single') n += 1;
    else n += ins.remove_ids?.length ?? 0;
  }
  return n;
}

function assertUuid(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new StorageError('ERR_PAYLOAD', `${label} 必须是合法 UUID`);
  }
}

function assertUniqueIds(ids: readonly string[], label: string): void {
  const seen = new Set<string>();
  for (const id of ids) {
    const key = id.toLowerCase();
    if (seen.has(key)) throw new StorageError('ERR_PAYLOAD', `${label} 存在重复项: ${id}`);
    seen.add(key);
  }
}

/** 指令排序键（canonical 比对前归一化顺序） */
function instructionKey(ins: UnlinkInstruction): string {
  return `${ins.object_id}|${ins.field}|${ins.container}|${(ins.remove_ids ?? []).slice().sort().join(',')}`;
}

function sortInstructions(instructions: readonly UnlinkInstruction[]): UnlinkInstruction[] {
  return instructions
    .map((ins) =>
      ins.container === 'array'
        ? { ...ins, remove_ids: ins.remove_ids!.slice().sort() }
        : { ...ins },
    )
    .sort((a, b) => (instructionKey(a) < instructionKey(b) ? -1 : 1));
}

/** 请求是否包含任何待执行工作（对象/候选/reminder/解除指令任一非空） */
export function eraseRequestHasWork(req: Pick<EraseDomainObjectsRequest, 'object_ids' | 'proposal_ids' | 'reminder_keys' | 'unlink'>): boolean {
  return (
    req.object_ids.length > 0 ||
    req.proposal_ids.length > 0 ||
    req.reminder_keys.length > 0 ||
    req.unlink.length > 0
  );
}

/**
 * 冻结计划承诺（D3b-1 hardening）：对规范化后的计划内容（排序后的对象/候选/reminder
 * 集合与排序后的解除指令；排除 expected/now/随机审计 ID）做 canonical JSON + SHA-256。
 * 只含 ID 集合的哈希，不含用户文本；同一计划跨崩溃重放稳定，计划任何成员变化即不同。
 */
export function computeErasurePlanCommitment(plan: {
  object_ids: readonly string[];
  proposal_ids: readonly string[];
  reminder_keys: readonly string[];
  unlink: readonly UnlinkInstruction[];
}): string {
  const canonical = canonicalJson({
    object_ids: [...plan.object_ids].slice().sort(),
    proposal_ids: [...plan.proposal_ids].slice().sort(),
    reminder_keys: [...plan.reminder_keys].slice().sort(),
    unlink: sortInstructions(plan.unlink),
  });
  return sha256Bytes(new TextEncoder().encode(canonical));
}

/**
 * 请求级自洽校验（文件端与 Memory 测试替身共用，早于任何克隆/事务）。
 */
export function validateEraseDomainObjectsRequest(req: EraseDomainObjectsRequest): { changed: boolean } {
  assertUuid(req.erasure_request_id, 'erasure_request_id');
  if (!ISO_RE.test(req.now)) throw new StorageError('ERR_PAYLOAD', '擦除批次时间 now 必须是 UTC ISO datetime');
  for (const id of req.object_ids) assertUuid(id, 'object_ids 中的对象 ID');
  for (const id of req.proposal_ids) assertUuid(id, 'proposal_ids 中的候选 ID');
  assertUniqueIds(req.object_ids, 'object_ids');
  assertUniqueIds(req.proposal_ids, 'proposal_ids');
  assertUniqueIds(req.reminder_keys, 'reminder_keys');

  const seenIns = new Set<string>();
  for (const ins of req.unlink) {
    assertUuid(ins.object_id, 'unlink 指令的 object_id');
    if (typeof ins.field !== 'string' || ins.field.length === 0 || ins.field.length > 80) {
      throw new StorageError('ERR_PAYLOAD', 'unlink 指令 field 必须是非空短字段名');
    }
    if (ins.container === 'single') {
      if (ins.remove_ids != null) throw new StorageError('ERR_PAYLOAD', 'single 解除指令不得携带 remove_ids');
    } else if (ins.container === 'array') {
      if (!Array.isArray(ins.remove_ids) || ins.remove_ids.length === 0) {
        throw new StorageError('ERR_PAYLOAD', 'array 解除指令必须冻结非空 remove_ids 成员集合');
      }
      for (const rid of ins.remove_ids) assertUuid(rid, 'unlink 指令 remove_ids');
    } else {
      throw new StorageError('ERR_PAYLOAD', `unlink 指令 container 非法: ${String(ins.container)}`);
    }
    const key = instructionKey(ins);
    if (seenIns.has(key)) throw new StorageError('ERR_PAYLOAD', `unlink 指令重复: ${key}`);
    seenIns.add(key);
  }

  const count = countUnlinked(req.unlink);
  const changed = eraseRequestHasWork(req);
  if (changed && req.audit_triple == null) {
    throw new StorageError(
      'ERR_PAYLOAD',
      count > 0
        ? `存在 ${count} 条引用解除但缺少 erasure_references_unlinked 完成凭证审计草稿`
        : 'changed 擦除批次（即使无引用解除）必须携带一条 erasure_references_unlinked 完成凭证审计草稿',
    );
  }
  if (!changed && req.audit_triple != null) {
    throw new StorageError('ERR_PAYLOAD', '全 no-op 擦除批次不得携带 erasure_references_unlinked 审计草稿');
  }

  if (typeof req.plan_commitment !== 'string' || !SHA256_HEX_RE.test(req.plan_commitment)) {
    throw new StorageError('ERR_PAYLOAD', 'plan_commitment 必须是 64 位小写十六进制 SHA-256');
  }
  const recomputedCommitment = computeErasurePlanCommitment(req);
  if (recomputedCommitment !== req.plan_commitment) {
    throw new StorageError(
      'ERR_ERASURE_PLAN_CONFLICT',
      'plan_commitment 与请求冻结计划重算结果不一致（计划内容被改写），拒绝执行',
    );
  }

  return { changed };
}

/**
 * 规划器审计草稿构造器（D3b-2 协调器/测试共用；纯函数，随机源显式注入）。
 * 产出严格通过 UnsequencedEventDraftSchema + ErasureReferencesEventLinkSchema 的三层草稿，
 * 关联体含 erasure_request_ref、解除计数、冻结计划承诺与可选凭证算法位（关联体整体可擦，
 * D3b-2 治理自清理时一并擦除），绝不含被删目标 ID；永久信封元数据只留聚合计数。
 * unlinked_reference_count 允许为 0：纯对象删除批次同样必须留下一条完成凭证。
 */
export function buildErasureReferencesAuditDraft(input: {
  erasure_request_id: string;
  unlinked_reference_count: number;
  /** 本批次冻结计划承诺（computeErasurePlanCommitment 输出），随完成凭证持久化 */
  plan_commitment: string;
  now: string;
  randomUuid: () => string;
  credential_alg_version?: 'none' | 'gp-erasure-hmac-v1' | null;
  /**
   * D3b-2 步骤 2：预分配 business_audit_event_id（UUID）。提供时完成凭证信封 event_id
   * 逐字取冻结值（audit_token 仍随机）；省略时保持随机路径不变。
   */
  event_id?: string;
}): EventTripleDraft {
  assertUuid(input.erasure_request_id, 'erasure_request_id');
  if (input.event_id !== undefined) assertUuid(input.event_id, 'event_id（business_audit_event_id）');
  if (!Number.isInteger(input.unlinked_reference_count) || input.unlinked_reference_count < 0) {
    throw new StorageError('ERR_PAYLOAD', 'erasure_references_unlinked 审计草稿的解除计数必须是非负整数');
  }
  if (typeof input.plan_commitment !== 'string' || !SHA256_HEX_RE.test(input.plan_commitment)) {
    throw new StorageError('ERR_PAYLOAD', 'erasure_references_unlinked 审计草稿 plan_commitment 必须是 64 位小写十六进制');
  }
  const eventId = input.event_id ?? input.randomUuid();
  const auditToken = input.randomUuid();
  const envelope = UnsequencedEventDraftSchema.parse({
    event_id: eventId,
    event_type_family: 'audit',
    event_type_envelope_safe: 'erasure_references_unlinked',
    occurred_at: input.now,
    actor_class: 'system',
    source_class: 'system',
    envelope_schema_version: ENVELOPE_SCHEMA_VERSION,
    has_link_body: true,
    has_content_body: false,
    audit_token: auditToken,
    audit_metadata: {
      metadata_kind: 'erasure_references_unlinked',
      unlinked_reference_count: input.unlinked_reference_count,
    },
    ledger_seq: null,
  });
  const link = ErasureReferencesEventLinkSchema.parse({
    link_status: 'present',
    redacted_at: null,
    link_kind: 'erasure',
    event_id: eventId,
    event_type: 'erasure_references_unlinked',
    erasure_request_ref: input.erasure_request_id,
    unlinked_reference_count: input.unlinked_reference_count,
    plan_commitment: input.plan_commitment,
    ...(input.credential_alg_version != null
      ? { credential_alg_version: input.credential_alg_version }
      : {}),
  });
  return { envelope, link, body: null };
}

/**
 * D3b-2 步骤 7 hardening-3：business 完成凭证（erasure_references_unlinked）账实核对。
 * 崩溃重放只凭“预分配 event_id 在场 + 目标对象消失”不足以判完成——同一 ID 下事件类型、
 * request、计划承诺、解除计数任一被替换/伪造都必须 fail-closed。这里对持久化凭证三层做
 * 严格 Schema 解析并逐字核对四个绑定维度；audit_token/ledger_seq/occurred_at 是写时落定、
 * 无需重算的字段（Schema 已保证形状）。任何不符抛 ERR_EVENT_CORRUPT。
 */
export function verifyErasureBusinessCredential(input: {
  triple: EventTriple;
  erasure_request_id: string;
  plan_commitment: string;
  unlinked_reference_count: number;
}): void {
  const { triple } = input;
  const corrupt = (msg: string): never => {
    throw new StorageError('ERR_EVENT_CORRUPT', 'business 完成凭证' + msg);
  };
  const envParse = MinimalEventEnvelopeSchema.safeParse(triple.envelope);
  if (!envParse.success) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'business 完成凭证信封不符合严格 Schema，拒绝封位');
  }
  const env = envParse.data;
  if (env.event_type_family !== 'audit') corrupt('事件族必须为 audit，拒绝封位');
  if (env.event_type_envelope_safe !== 'erasure_references_unlinked') {
    corrupt('事件类型必须为 erasure_references_unlinked，拒绝封位');
  }
  if (env.actor_class !== 'system' || env.source_class !== 'system') {
    corrupt('必须为 system actor + system source，拒绝封位');
  }
  if (!env.has_link_body || env.has_content_body) corrupt('信封三层标志错误，拒绝封位');
  if (triple.body != null) corrupt('不得携带内容体，拒绝封位');
  const linkParse = ErasureReferencesEventLinkSchema.safeParse(triple.link);
  if (!linkParse.success) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'business 完成凭证关联体不符合严格 Schema，拒绝封位');
  }
  const link = linkParse.data;
  if (link.erasure_request_ref !== input.erasure_request_id) {
    corrupt('关联体 request 被替换，拒绝封位');
  }
  if (link.plan_commitment !== input.plan_commitment) {
    corrupt('关联体计划承诺被替换，拒绝封位');
  }
  if (link.unlinked_reference_count !== input.unlinked_reference_count) {
    corrupt('关联体解除计数错误，拒绝封位');
  }
  if (
    env.audit_metadata == null ||
    env.audit_metadata.metadata_kind !== 'erasure_references_unlinked' ||
    env.audit_metadata.unlinked_reference_count !== input.unlinked_reference_count
  ) {
    corrupt('信封审计元数据计数错误，拒绝封位');
  }
}

/** 审计草稿逐字段白名单校验（伪造的三层对象不能借存储端口落账） */
function verifyAuditDraft(state: DomainErasureStateView, req: EraseDomainObjectsRequest, count: number): void {
  const draft = req.audit_triple;
  const changed = eraseRequestHasWork(req);
  // changed 批次（含纯对象删除、解除计数为 0）必须恰好一条完成凭证；全 no-op 必须无草稿。
  // validateEraseDomainObjectsRequest 已做同口径前置校验，这里在状态闸门处再锁一次。
  if (!changed) {
    if (draft != null) {
      throw new StorageError('ERR_PAYLOAD', '全 no-op 擦除批次不得携带 erasure_references_unlinked 审计草稿');
    }
    return;
  }
  if (draft == null) {
    throw new StorageError('ERR_PAYLOAD', 'changed 擦除批次必须携带一条 erasure_references_unlinked 完成凭证审计草稿（计数允许为 0）');
  }
  if (draft.body != null) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 审计事件不得携带内容体');
  }
  const draftEnv = UnsequencedEventDraftSchema.parse(draft.envelope);
  const auditId = draftEnv.event_id;
  if (state.envelopes.some((e) => e.event_id === auditId)) {
    throw new StorageError('ERR_ID_CONFLICT', 'erasure_references_unlinked 审计信封 id 已存在: ' + auditId);
  }
  if (draftEnv.event_type_family !== 'audit') {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 审计信封 family 必须为 audit: ' + auditId);
  }
  if (draftEnv.event_type_envelope_safe !== 'erasure_references_unlinked') {
    throw new StorageError(
      'ERR_EVENT_CORRUPT',
      'erasure_references_unlinked 审计信封安全类型必须为 erasure_references_unlinked: ' + auditId,
    );
  }
  if (draftEnv.actor_class !== 'system' || draftEnv.source_class !== 'system') {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 审计信封只能由 system/system 产生: ' + auditId);
  }
  if (draftEnv.occurred_at !== req.now) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 审计信封 occurred_at 必须绑定批次时间: ' + auditId);
  }
  if (draftEnv.has_link_body !== true || draftEnv.has_content_body !== false) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 审计信封 has_link_body/has_content_body 组合不合法: ' + auditId);
  }
  const meta = draftEnv.audit_metadata;
  if (
    !meta ||
    meta.metadata_kind !== 'erasure_references_unlinked' ||
    meta.unlinked_reference_count !== count
  ) {
    throw new StorageError(
      'ERR_EVENT_CORRUPT',
      'erasure_references_unlinked 审计元数据必须且只能携带与实际解除数一致的计数: ' + auditId,
    );
  }
  if (!draft.link) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 审计事件必须携带 erasure 关联体: ' + auditId);
  }
  const auditLink = ErasureReferencesEventLinkSchema.parse(draft.link);
  if (auditLink.event_id !== auditId) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 审计关联体 event_id 必须与信封一致: ' + auditId);
  }
  if (auditLink.link_status !== 'present' || auditLink.redacted_at !== null) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 审计关联体必须为 present: ' + auditId);
  }
  if (auditLink.link_kind !== 'erasure' || auditLink.event_type !== 'erasure_references_unlinked') {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 审计关联体 link_kind/event_type 不合法: ' + auditId);
  }
  if (auditLink.erasure_request_ref !== req.erasure_request_id) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 关联体必须引用本次擦除请求: ' + auditId);
  }
  if (auditLink.unlinked_reference_count !== count) {
    throw new StorageError(
      'ERR_EVENT_CORRUPT',
      `erasure_references_unlinked 关联体计数 ${auditLink.unlinked_reference_count} 与实际解除数 ${count} 不一致: ${auditId}`,
    );
  }
  if (auditLink.idempotency_key != null) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 关联体不得携带 idempotency_key: ' + auditId);
  }
  if (auditLink.plan_commitment !== req.plan_commitment) {
    throw new StorageError(
      'ERR_ERASURE_PLAN_CONFLICT',
      'erasure_references_unlinked 关联体 plan_commitment 与冻结计划不一致: ' + auditId,
    );
  }
}

/**
 * 快照闸门（克隆/事务之前对 live 状态执行；apply 在克隆上会再算一次）。
 * - 每个目标对象/候选必须存在；治理/迁移对象拒绝物理删除；
 * - 重算入向引用闭包：blocking 非空整批拒绝；指令与重算结果 canonical 不一致整批拒绝；
 * - 审计草稿逐字段白名单锁死。
 * 返回重算闭包（apply 复用同一结果，避免二次分叉）。
 */
export function verifyErasurePlanAgainstState(
  state: DomainErasureStateView,
  req: EraseDomainObjectsRequest,
): { unlink: UnlinkInstruction[]; count: number; removedReminderKeys: string[] } {
  for (const id of req.object_ids) {
    const obj = state.objects.get(id);
    if (!obj) throw new StorageError('ERR_NOT_FOUND', '擦除目标对象不存在: ' + id);
    if (NON_PHYSICAL_DELETE_TYPES.has(obj.type)) {
      throw new StorageError(
        'ERR_ERASURE_PLAN_CONFLICT',
        `治理/迁移对象 ${obj.type} 不得经对象擦除端口物理删除（走治理自清理/迁移闭包）: ${id}`,
      );
    }
  }
  for (const id of req.proposal_ids) {
    if (!state.proposalRecords.has(id)) {
      throw new StorageError('ERR_NOT_FOUND', '擦除目标候选记录不存在: ' + id);
    }
  }
  // reminder 是可重建项：缺失按 no-op，只记录实际存在的键
  const removedReminderKeys = req.reminder_keys.filter((k) => Object.prototype.hasOwnProperty.call(state.reminderState, k));

  const deletedIds = new Set(req.object_ids);
  const closure = computeInboundReferenceClosure({
    objects: Array.from(state.objects.values()),
    deletedIds,
  });
  if (closure.blocking.length > 0) {
    const b = closure.blocking[0];
    throw new StorageError(
      'ERR_ERASURE_PLAN_CONFLICT',
      `入向引用闭包存在 ${closure.blocking.length} 个 blocking（${b.object_id}.${b.field}: ${b.reason}），拒绝物理删除`,
      { blocking_count: closure.blocking.length, first: b },
    );
  }

  const expectedCanonical = canonicalJson(sortInstructions(closure.unlink));
  const plannedCanonical = canonicalJson(sortInstructions(req.unlink));
  if (expectedCanonical !== plannedCanonical) {
    throw new StorageError(
      'ERR_ERASURE_PLAN_CONFLICT',
      '擦除请求冻结的引用解除指令与当前状态重算闭包不一致（对象集可能已漂移），拒绝执行',
      { expected: closure.unlink, planned: req.unlink },
    );
  }
  const count = countUnlinked(closure.unlink);

  verifyAuditDraft(state, req, count);
  return { unlink: closure.unlink, count, removedReminderKeys };
}

function clonePlainObject(obj: AnyObject): AnyObject {
  return JSON.parse(JSON.stringify(obj)) as AnyObject;
}

/**
 * 在状态快照上执行擦除（内部先克隆，绝不修改入参）。调用方应已通过
 * verifyErasurePlanAgainstState；本函数在克隆上重算闭包并再次闸门校验。
 */
export function applyDomainObjectErasure(
  state: DomainErasureStateView,
  req: EraseDomainObjectsRequest,
): AppliedDomainErasure {
  // ── 克隆：任何失败都不污染调用方状态 ──
  const objects = new Map(state.objects);
  const objectSeq = new Map(state.objectSeq);
  const proposalRecords = new Map(state.proposalRecords);
  const reminderState: Record<string, unknown> = { ...state.reminderState };
  const envelopes = [...state.envelopes];
  const links = new Map(state.links);
  const bodiesById = new Map(state.bodiesById);
  const bodyEventIndex = new Map(state.bodyEventIndex);
  let nextEventSeq = state.nextEventSeq;

  const deletedIds = new Set(req.object_ids);
  const closure = computeInboundReferenceClosure({
    objects: Array.from(objects.values()),
    deletedIds,
  });
  if (closure.blocking.length > 0) {
    const b = closure.blocking[0];
    throw new StorageError(
      'ERR_ERASURE_PLAN_CONFLICT',
      `入向引用闭包存在 ${closure.blocking.length} 个 blocking（${b.object_id}.${b.field}: ${b.reason}），拒绝物理删除`,
    );
  }
  const count = countUnlinked(closure.unlink);

  // ── ① 对幸存对象执行引用解除（先解除后删除，解除指令只指向幸存对象）──
  const touchedObjectIds: string[] = [];
  for (const ins of closure.unlink) {
    const target = objects.get(ins.object_id);
    if (!target) {
      throw new StorageError('ERR_ERASURE_PLAN_CONFLICT', '引用解除指令指向的幸存对象不存在: ' + ins.object_id);
    }
    if (deletedIds.has(ins.object_id)) {
      throw new StorageError('ERR_ERASURE_PLAN_CONFLICT', '引用解除指令不得指向被删对象: ' + ins.object_id);
    }
    const cloned = clonePlainObject(target);
    const record = cloned as unknown as Record<string, unknown>;
    if (ins.container === 'single') {
      record[ins.field] = null;
    } else {
      const remove = new Set(ins.remove_ids!.map((id) => id.toLowerCase()));
      const current = record[ins.field];
      if (!Array.isArray(current)) {
        throw new StorageError('ERR_ERASURE_PLAN_CONFLICT', `数组解除目标字段不是数组: ${ins.object_id}.${ins.field}`);
      }
      record[ins.field] = current.filter((v) => !(typeof v === 'string' && remove.has(v.toLowerCase())));
    }
    // 解除后的幸存对象必须仍满足对象严格 Schema（必填关系不允许被置空——那种情况已 blocking）
    const reparsed = AnyObjectSchema.parse(cloned);
    objects.set(ins.object_id, reparsed);
    if (!touchedObjectIds.includes(ins.object_id)) touchedObjectIds.push(ins.object_id);
  }

  // ── ② 物理删除对象与序号登记（序号游标单调不倒退，不立对象墓碑）──
  for (const id of req.object_ids) {
    objects.delete(id);
    objectSeq.delete(id);
  }
  // ── ③ 物理删除候选当前态记录 ──
  for (const id of req.proposal_ids) {
    proposalRecords.delete(id);
  }
  // ── ④ 关联 reminder 可重建项（缺失按 no-op）──
  const removedReminderKeys: string[] = [];
  for (const key of req.reminder_keys) {
    if (Object.prototype.hasOwnProperty.call(reminderState, key)) {
      delete reminderState[key];
      removedReminderKeys.push(key);
    }
  }

  // ── ⑤ erasure_references_unlinked 完成凭证物化正式 seq（changed 批次恰好一条，计数可 0）──
  let auditEventId: string | null = null;
  let auditEventSeq: number | null = null;
  const draft = req.audit_triple;
  if (eraseRequestHasWork(req)) {
    if (draft == null) {
      throw new StorageError('ERR_PAYLOAD', 'changed 擦除批次缺少 erasure_references_unlinked 完成凭证审计草稿');
    }
    const draftEnv = UnsequencedEventDraftSchema.parse(draft.envelope);
    const auditId = draftEnv.event_id;
    if (envelopes.some((e) => e.event_id === auditId)) {
      throw new StorageError('ERR_ID_CONFLICT', 'erasure_references_unlinked 审计信封 id 重复或已存在: ' + auditId);
    }
    if (!draft.link) {
      throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 审计事件必须携带 erasure 关联体: ' + auditId);
    }
    if (draft.body) {
      throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 审计事件不得携带内容体: ' + auditId);
    }
    const auditLink = ErasureReferencesEventLinkSchema.parse(draft.link);
    if (auditLink.event_id !== auditId) {
      throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_references_unlinked 审计关联体 event_id 必须与信封一致: ' + auditId);
    }
    if (auditLink.unlinked_reference_count !== count) {
      throw new StorageError(
        'ERR_EVENT_CORRUPT',
        `erasure_references_unlinked 关联体计数 ${auditLink.unlinked_reference_count} 与实际解除数 ${count} 不一致: ${auditId}`,
      );
    }
    if (auditLink.plan_commitment !== req.plan_commitment) {
      throw new StorageError(
        'ERR_ERASURE_PLAN_CONFLICT',
        'erasure_references_unlinked 关联体 plan_commitment 与本批次冻结计划不一致: ' + auditId,
      );
    }
    const draftMeta = draftEnv.audit_metadata;
    if (
      !draftMeta ||
      draftMeta.metadata_kind !== 'erasure_references_unlinked' ||
      draftMeta.unlinked_reference_count !== count
    ) {
      throw new StorageError(
        'ERR_EVENT_CORRUPT',
        'erasure_references_unlinked 审计元数据计数与本批次不一致（计划承诺只允许在关联体）: ' + auditId,
      );
    }
    const seq = nextEventSeq;
    nextEventSeq += 1;
    const envelope = MinimalEventEnvelopeSchema.parse({ ...draftEnv, ledger_seq: seq });
    validateTripleConsistency({ envelope, link: auditLink, body: null });
    envelopes.push(envelope);
    links.set(auditId, auditLink);
    auditEventId = auditId;
    auditEventSeq = seq;
  } else if (draft != null) {
    throw new StorageError('ERR_PAYLOAD', '全 no-op 擦除批次不得携带 erasure_references_unlinked 审计草稿');
  }

  // ── 闭合：序号分配器与信封最大 seq 一致 ──
  const maxSeq = envelopes.reduce((m, e) => (e.ledger_seq > m ? e.ledger_seq : m), -1);
  if (nextEventSeq !== maxSeq + 1) {
    throw new StorageError('ERR_STORAGE_CORRUPT', '对象擦除批次后账本序号与信封不闭合，已整批放弃');
  }

  return {
    objects,
    objectSeq,
    proposalRecords,
    reminderState,
    envelopes,
    links,
    bodiesById,
    bodyEventIndex,
    nextEventSeq,
    deletedObjectIds: [...req.object_ids],
    deletedProposalIds: [...req.proposal_ids],
    removedReminderKeys,
    touchedObjectIds,
    unlinkedReferenceCount: count,
    auditEventId,
    auditEventSeq,
  };
}

/**
 * 成功重放识别（D3b-1 hardening P0）：崩溃窗口=对象事务已提交、协调器阶段位尚未推进，
 * 重启后重放同一阶段。存储端不能再执行一遍删除（目标已不存在会报 NOT_FOUND），也不能
 * 凭“目标缺失”就宣称完成（可能只是部分应用）。完成凭证是本 request 此前提交的恰好一条
 * erasure_references_unlinked 三层事件，其可擦关联体携带冻结计划承诺（永久信封只留计数）。
 *
 * - 无凭证（含完成凭证关联体已被 D3b-2 治理自清理擦除的情形）：返回 null，调用方走正常
 *   规划/闸门路径（此时部分目标缺失会由闸门报 ERR_NOT_FOUND，绝不会被误判为完成；关联体
 *   擦除后不得再依赖该凭证重放早期阶段）；
 * - 凭证在场且计划承诺一致、计数一致、全部目标已不存在、幸存对象上的解除指令均已落实：
 *   返回稳定完成回执（replayed=true、changed=false、零写入、head 不推进，审计 id/seq 取自已存事件）；
 * - 凭证在场但计划承诺/计数不一致：ERR_ERASURE_PLAN_CONFLICT（同 request 异计划，fail-closed）；
 * - 凭证在场但任一目标仍存在、或解除未落实：ERR_ERASURE_PLAN_CONFLICT（凭证与状态分叉，原子事务
 *   正常不会产生，属于损坏/篡改信号）；
 * - 同一 request 出现多条完成凭证、或凭证信封缺关联体：ERR_STORAGE_CORRUPT。
 *
 * 纯函数、零 IO；调用方必须在乐观基线门之前调用，使携带提交前旧 expected 的重放也能收敛。
 */
export function recognizeCompletedErasure(
  state: DomainErasureStateView,
  req: EraseDomainObjectsRequest,
  head: { generation: number; next_event_seq: number },
): EraseDomainObjectsReceipt | null {
  const matches: Array<{ envelope: MinimalEventEnvelope; link: EventLinkBody }> = [];
  for (const envelope of state.envelopes) {
    if (envelope.event_type_envelope_safe !== 'erasure_references_unlinked') continue;
    const link = state.links.get(envelope.event_id);
    if (!link) {
      throw new StorageError(
        'ERR_STORAGE_CORRUPT',
        'erasure_references_unlinked 完成凭证信封缺少关联体: ' + envelope.event_id,
      );
    }
    if (link.link_status === 'redacted') {
      // 关联体已被治理自清理擦除：计划承诺与 request 定位符均已不存在，
      // 该完成凭证不再可用于重放，按“无可用凭证”处理（绝不据此返回重放回执）。
      continue;
    }
    if (link.link_status !== 'present' || link.link_kind !== 'erasure') {
      throw new StorageError(
        'ERR_STORAGE_CORRUPT',
        'erasure_references_unlinked 完成凭证关联体形状不合法: ' + envelope.event_id,
      );
    }
    const ref = (link as { erasure_request_ref?: unknown }).erasure_request_ref;
    if (ref === req.erasure_request_id) {
      matches.push({ envelope, link });
    }
  }
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new StorageError(
      'ERR_STORAGE_CORRUPT',
      `擦除请求 ${req.erasure_request_id} 存在 ${matches.length} 条完成凭证，账本已损坏`,
    );
  }
  const { envelope, link } = matches[0];
  const auditId = envelope.event_id;
  const erasureLink = link as Extract<EventLinkBody, { link_kind: 'erasure' }>;
  const meta = envelope.audit_metadata;
  const count = countUnlinked(req.unlink);
  if (!meta || meta.metadata_kind !== 'erasure_references_unlinked') {
    throw new StorageError(
      'ERR_STORAGE_CORRUPT',
      'erasure_references_unlinked 完成凭证永久信封元数据形状不合法: ' + auditId,
    );
  }
  // 计划承诺只存在于可擦关联体，不允许出现在永久信封元数据
  if (Object.prototype.hasOwnProperty.call(meta, 'plan_commitment')) {
    throw new StorageError(
      'ERR_STORAGE_CORRUPT',
      'erasure_references_unlinked 永久信封元数据不得携带 plan_commitment: ' + auditId,
    );
  }
  if (erasureLink.plan_commitment !== req.plan_commitment) {
    throw new StorageError(
      'ERR_ERASURE_PLAN_CONFLICT',
      '完成凭证的计划承诺与本次重放请求不一致（同一 request 携带了不同冻结计划）: ' + auditId,
    );
  }
  if (meta.unlinked_reference_count !== count || erasureLink.unlinked_reference_count !== count) {
    throw new StorageError(
      'ERR_ERASURE_PLAN_CONFLICT',
      `完成凭证计数 ${meta.unlinked_reference_count}/${erasureLink.unlinked_reference_count} 与重放计划解除数 ${count} 不一致: ${auditId}`,
    );
  }

  // 全部删除目标必须确实已不存在（对象/序号登记/候选/reminder 逐项核对）
  for (const id of req.object_ids) {
    if (state.objects.has(id) || state.objectSeq.has(id)) {
      throw new StorageError(
        'ERR_ERASURE_PLAN_CONFLICT',
        `完成凭证在场但目标对象仍存在（批次疑似部分应用）: ${id}`,
      );
    }
  }
  for (const id of req.proposal_ids) {
    if (state.proposalRecords.has(id)) {
      throw new StorageError(
        'ERR_ERASURE_PLAN_CONFLICT',
        `完成凭证在场但目标候选记录仍存在（批次疑似部分应用）: ${id}`,
      );
    }
  }
  for (const key of req.reminder_keys) {
    if (Object.prototype.hasOwnProperty.call(state.reminderState, key)) {
      throw new StorageError(
        'ERR_ERASURE_PLAN_CONFLICT',
        `完成凭证在场但目标 reminder 项仍存在（批次疑似部分应用）: ${key}`,
      );
    }
  }

  // 幸存对象上的冻结解除指令必须已落实；幸存对象若此后被其他请求删除则跳过（后续生命周期）
  for (const ins of req.unlink) {
    const survivor = state.objects.get(ins.object_id);
    if (!survivor) continue;
    const record = survivor as unknown as Record<string, unknown>;
    if (ins.container === 'single') {
      if (record[ins.field] !== null) {
        throw new StorageError(
          'ERR_ERASURE_PLAN_CONFLICT',
          `完成凭证在场但幸存对象 ${ins.object_id}.${ins.field} 的引用解除未落实`,
        );
      }
    } else {
      const current = record[ins.field];
      if (!Array.isArray(current)) {
        throw new StorageError(
          'ERR_ERASURE_PLAN_CONFLICT',
          `完成凭证在场但幸存对象 ${ins.object_id}.${ins.field} 不是数组，解除无法验证`,
        );
      }
      const removed = new Set(ins.remove_ids!.map((id) => id.toLowerCase()));
      const stillPresent = current.filter(
        (v): v is string => typeof v === 'string' && removed.has(v.toLowerCase()),
      );
      if (stillPresent.length > 0) {
        throw new StorageError(
          'ERR_ERASURE_PLAN_CONFLICT',
          `完成凭证在场但幸存对象 ${ins.object_id}.${ins.field} 仍含 ${stillPresent.length} 个应解除引用`,
        );
      }
    }
  }

  return {
    erasure_request_id: req.erasure_request_id,
    changed: false,
    replayed: true,
    deleted_object_ids: [...req.object_ids],
    deleted_proposal_ids: [...req.proposal_ids],
    removed_reminder_keys: [...req.reminder_keys],
    unlinked_reference_count: count,
    audit_event_id: auditId,
    audit_event_seq: envelope.ledger_seq,
    head_before: head,
    head_after: head,
  };
}
