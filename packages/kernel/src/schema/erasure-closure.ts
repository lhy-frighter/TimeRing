/**
 * D3b-0 擦除规划纯函数（设计 v0.2.1 收口①、Q1/Q7/Q9、§4）：
 * - classifyObjectMembership：成员证据（切点前/后/无证据阻断）；
 * - detectErasureScopeDrift：登记切点后的 scope drift，唯一出路是撤回重新登记；
 * - computeInboundReferenceClosure：入向引用闭包（删除对象后，剩余对象不得再指向它）；
 * - diffErasureCoverageMatrix / validateHardDeleteGroupCoverage：矩阵安全下限；
 * - selectBackupsForRevocation：v1 保守吊销全部 active 备份（不用 covered_generation 筛选）；
 * - classifyCommandKeys：Q9 非治理命令键归属（blocking / 保守全墓碑）；
 * - locateGovernanceSelfCleanup：请求自身事件的治理自清理定位（不受业务 cutoff 约束）。
 *
 * 全部纯函数、零 IO；对象引用字段清单与 objects.ts 逐 Schema 核实。
 */
import { StorageError } from '../storage/errors';
import type { AnyObject } from './objects';
import { ErasureScopeSnapshotSchema } from './objects';
import { ObjectTypeEnum, type ObjectType } from './common';
import type { EventTriple } from './event-layers';
import { z } from 'zod';
import { canonicalJson, sha256Bytes } from '../storage/receipt';

/* ------------------------------ 封闭原因码 ------------------------------ */

export const ClosureBlockingReasonEnum = [
  'open_dict_contains_target', // 开放字典（metadata/generation_meta/review_answers）深扫命中目标 UUID
  'required_reference_to_target', // 必填（不可置 null）引用指向被删对象
  'scope_ref_contains_target', // ContextInput.scope_ref 含被删线程 ID
  'missing_idempotency_key', // 台账引用了命令键但幂等存储中缺键（清单漂移）
  'unmappable_command_key', // 无法归属到 scope 的非治理命令键
] as const;
export type ClosureBlockingReason = (typeof ClosureBlockingReasonEnum)[number];

export const ScopeDriftReasonEnum = [
  'mutated_after_cutoff', // 切点前已存在的 scope 对象在切点后有事件
  'thread_grew_after_cutoff', // scope 线程在切点后新增成员
  'thread_shrunk_after_cutoff', // scope 线程成员在登记后减少（结构变化，同样是 drift）
  'member_set_changed', // scope 成员集合相对登记快照发生变化
] as const;
export type ScopeDriftReason = (typeof ScopeDriftReasonEnum)[number];

/* ------------------------------ 切点/快照类型 ------------------------------ */

export interface ErasureHead {
  generation: number;
  next_event_seq: number;
}

/** 登记时刻冻结的 scope 成员快照（与 objects.ts ErasureRequest.scope_snapshot 同构） */
export interface ErasureScopeSnapshot {
  cutoff_event_seq: number;
  cutoff_generation: number;
  scope_object_ids: string[];
  thread_message_counts: Record<string, number>;
  head: ErasureHead;
}

/* ------------------------------ 成员证据 ------------------------------ */

export type ObjectMembership =
  | { status: 'in_scope'; created_seq: number }
  | { status: 'after_cutoff'; created_seq: number }
  | { status: 'no_evidence_blocking'; created_seq: null };

function linkObjectId(link: EventTriple['link']): string | null {
  if (!link || link.link_status === 'redacted') return null;
  const o = (link as { object_id?: unknown }).object_id;
  return typeof o === 'string' ? o : null;
}

function envelopeEventType(triple: EventTriple): string | null {
  return triple.envelope.event_type_envelope_safe ?? null;
}

/**
 * 判定对象在切点的成员身份（v1 不接受 stub/provenance 旁路）：
 * 找 present link 且 object_id 命中、event_type='created' 的最小 ledger_seq；
 * 无 created 证据 → no_evidence_blocking；seq < cutoff → in_scope，否则 after_cutoff。
 */
export function classifyObjectMembership(
  objectId: string,
  triples: EventTriple[],
  cutoffEventSeq: number,
): ObjectMembership {
  let createdSeq: number | null = null;
  for (const t of triples) {
    if (envelopeEventType(t) !== 'created') continue;
    if (linkObjectId(t.link) !== objectId) continue;
    const seq = t.envelope.ledger_seq;
    if (createdSeq === null || seq < createdSeq) createdSeq = seq;
  }
  if (createdSeq === null) return { status: 'no_evidence_blocking', created_seq: null };
  return createdSeq < cutoffEventSeq
    ? { status: 'in_scope', created_seq: createdSeq }
    : { status: 'after_cutoff', created_seq: createdSeq };
}

/* ------------------------------ scope drift ------------------------------ */

export interface ErasureScopeDriftResult {
  drift: boolean;
  reasons: ScopeDriftReason[];
  /**
   * 登记快照中的成员在当前态拿不到"最后事件序号"证据（object_last_event_seq 缺键）。
   * 这不是普通 drift，而是证据缺失：规划器必须 fail-closed（assertErasureScopePlanReady），
   * 禁止在证据不全时冻结执行计划。
   */
  evidenceMissing: string[];
}

/**
 * 切点漂移检测（v0.2.1①）：登记切点后 scope 内出现任何对象新增/成员增减/对象更新即 drift，
 * 唯一出路是撤回并重新登记（新 cutoff）；global 同样守 cutoff，不例外吞入切点后数据。
 * current.objectLastEventSeq：scope 内每个对象当前可见的最大 present-link 事件 seq；
 * 快照成员缺该证据（键缺失）一律计入 evidenceMissing，fail-closed，不得静默跳过。
 */
export function detectErasureScopeDrift(input: {
  snapshot: ErasureScopeSnapshot;
  current: {
    scope_object_ids: string[];
    thread_message_counts: Record<string, number>;
    object_last_event_seq: Record<string, number>;
  };
}): ErasureScopeDriftResult {
  const reasons = new Set<ScopeDriftReason>();
  const evidenceMissing: string[] = [];
  const { snapshot, current } = input;
  const cutoff = snapshot.cutoff_event_seq;

  const snapMembers = new Set(snapshot.scope_object_ids);
  const nowMembers = new Set(current.scope_object_ids);
  let memberSetChanged = false;
  for (const id of nowMembers) if (!snapMembers.has(id)) memberSetChanged = true;
  for (const id of snapMembers) if (!nowMembers.has(id)) memberSetChanged = true;
  if (memberSetChanged) reasons.add('member_set_changed');

  // 切点前已存在对象在切点后被更新（global 下切点后新建对象已由 member_set_changed 捕获）。
  // 快照成员当前态缺少最后事件序号证据 = 证据缺失，fail-closed（typeof 守卫不得放过缺键）。
  for (const id of snapshot.scope_object_ids) {
    const lastSeq = current.object_last_event_seq[id];
    if (typeof lastSeq !== 'number') {
      evidenceMissing.push(id);
      continue;
    }
    if (lastSeq >= cutoff) {
      reasons.add('mutated_after_cutoff');
    }
  }

  // 线程成员数双向 diff：切点后新增（grew）或登记后减少（shrunk，如消息被删）都是结构变化。
  const threadIds = new Set([
    ...Object.keys(snapshot.thread_message_counts),
    ...Object.keys(current.thread_message_counts),
  ]);
  for (const threadId of threadIds) {
    const snapCount = snapshot.thread_message_counts[threadId] ?? 0;
    const nowCount = current.thread_message_counts[threadId] ?? 0;
    if (nowCount > snapCount) {
      reasons.add('thread_grew_after_cutoff');
    } else if (nowCount < snapCount) {
      reasons.add('thread_shrunk_after_cutoff');
    }
  }

  return {
    drift: reasons.size > 0,
    reasons: Array.from(reasons),
    evidenceMissing,
  };
}

/**
 * 规划冻结闸：drift 或证据缺失都 fail-closed，抛稳定错误码（drift 唯一出路=撤回重新登记；
 * 证据缺失不得在证据不全时进入 processing）。
 */
export function assertErasureScopePlanReady(result: ErasureScopeDriftResult): void {
  if (result.evidenceMissing.length > 0) {
    throw new StorageError(
      'ERR_ERASURE_SCOPE_DRIFT',
      `缺少 ${result.evidenceMissing.length} 个 scope 成员的最后事件序号证据，无法冻结执行计划，请重新登记`,
    );
  }
  if (result.drift) {
    throw new StorageError(
      'ERR_ERASURE_SCOPE_DRIFT',
      `scope 相对登记快照已变化（${result.reasons.join(',')}），唯一出路是撤回并重新登记`,
    );
  }
}

/* ------------------------------ 登记快照采集 ------------------------------ */

/** 治理记录类型：不进入 scope 业务成员集合（其可擦内容由治理自清理/矩阵另行处理） */
const GOVERNANCE_OBJECT_TYPES: ReadonlySet<ObjectType> = new Set<ObjectType>([
  'erasure_request',
  'migration_ledger',
  // M4 步 2：来源授权/撤销是治理记录（consent_state + cleanup 状态机），
  // 不是业务内容——不随全局擦除被当作业务成员清扫，也不能被 single_object 当业务对象擦除
  //（撤销授权走 RevokeSourceConsent，不走擦除）。与 domains.ts 的 GOVERNANCE_RECORD_TYPES 对齐。
  'source_authorization',
]);

/** subject_ref 形如 `<object_type>:<uuid>`；UUID 部分严格 8-4-4-4-12，拒绝 36 个连字符等伪 UUID */
const SUBJECT_REF_RE = /^([a-z_]+):([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const STRICT_UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function isUuid(s: unknown): s is string {
  return typeof s === 'string' && STRICT_UUID_RE.test(s);
}

function scopeInvalid(message: string): never {
  throw new StorageError('ERR_ERASURE_SCOPE_INVALID', message);
}

/**
 * 登记时刻冻结 scope 成员快照（P0-1）：只依赖当前态对象地面真值 + 账本头，
 * 不读取 EventBody 正文（不把 present body 拉进快照）。
 * - time_range：v1 只登记不执行，快照为 null；
 * - single_object：仅 subject 对象；
 * - conversation_thread：线程 + 归属它的 message/conversation_turn + 这些 turn 引用的 context_input；
 * - global：全部非治理业务对象（global 同守 cutoff，切点后新增由 drift 捕获）。
 * thread_message_counts 按 message.thread_id 统计成员线程当前消息数（双向 drift 基线）。
 */
export function buildErasureScopeSnapshot(input: {
  scopeKind: 'single_object' | 'conversation_thread' | 'global' | 'time_range';
  subjectRef?: string | null;
  objects: AnyObject[];
  head: ErasureHead;
  cutoffs: { cutoff_event_seq: number; cutoff_generation: number };
}): ErasureScopeSnapshot | null {
  const { scopeKind, subjectRef, objects, head, cutoffs } = input;
  if (scopeKind === 'time_range') return null;

  const business = objects.filter((o) => !GOVERNANCE_OBJECT_TYPES.has(o.type as ObjectType));
  const byId = new Map<string, AnyObject>();
  for (const o of business) byId.set(o.id, o);

  const memberIds = new Set<string>();
  const addMember = (id: unknown): void => {
    if (isUuid(id) && byId.has(id)) memberIds.add(id);
  };

  /** 解析并严格校验 subject_ref：必须是 `<合法业务对象类型>:<严格 UUID>` */
  const parseSubject = (): { typePrefix: string; id: string } => {
    if (typeof subjectRef !== 'string' || subjectRef.length === 0) {
      scopeInvalid('擦除范围缺少 subject_ref，无法冻结 scope 快照');
    }
    const m = subjectRef.match(SUBJECT_REF_RE);
    if (!m) {
      scopeInvalid(`subject_ref 格式非法（应为 <对象类型>:<UUID>）：${subjectRef.slice(0, 40)}`);
    }
    const [, typePrefix, id] = m;
    if (!ObjectTypeEnum.options.includes(typePrefix as ObjectType)) {
      scopeInvalid(`subject_ref 对象类型未知：${typePrefix}`);
    }
    if (GOVERNANCE_OBJECT_TYPES.has(typePrefix as ObjectType)) {
      scopeInvalid(`治理记录类型 ${typePrefix} 不进入业务 scope 成员快照`);
    }
    return { typePrefix, id };
  };

  if (scopeKind === 'global') {
    for (const o of business) memberIds.add(o.id);
  } else if (scopeKind === 'single_object') {
    const { typePrefix, id } = parseSubject();
    const target = byId.get(id);
    if (!target) {
      scopeInvalid(`subject 对象不存在，不能登记空擦除请求：${typePrefix}:${id}`);
    }
    if (target.type !== typePrefix) {
      scopeInvalid(
        `subject 类型前缀 ${typePrefix} 与对象实际类型 ${target.type} 不匹配，拒绝冻结 scope`,
      );
    }
    addMember(id);
  } else if (scopeKind === 'conversation_thread') {
    const { typePrefix, id: threadId } = parseSubject();
    if (typePrefix !== 'conversation_thread') {
      scopeInvalid(`conversation_thread scope 的 subject_ref 必须是 conversation_thread:<UUID>`);
    }
    const thread = byId.get(threadId);
    if (!thread || thread.type !== 'conversation_thread') {
      scopeInvalid(`目标线程不存在或类型不是 conversation_thread：${threadId}`);
    }
    addMember(threadId);
    const turnIds = new Set<string>();
    for (const o of business) {
      const rec = o as unknown as Record<string, unknown>;
      if (o.type === 'message' && rec.thread_id === threadId) addMember(o.id);
      if (o.type === 'conversation_turn' && rec.thread_id === threadId) {
        addMember(o.id);
        turnIds.add(o.id);
      }
    }
    // context_input 成员种子：① 被本线程 turn 的 used_context_input_ids 引用；
    // ② scope_ref 直接归属本线程（conversation_thread:<id>），即使尚未被任何 turn 使用。
    const contextById = new Map<string, AnyObject>();
    for (const o of business) {
      if (o.type === 'context_input') contextById.set(o.id, o);
    }
    const seedContexts = new Set<string>();
    for (const turnId of turnIds) {
      const turn = byId.get(turnId) as unknown as Record<string, unknown> | undefined;
      const used = Array.isArray(turn?.used_context_input_ids)
        ? (turn!.used_context_input_ids as unknown[])
        : [];
      for (const ref of used) {
        if (isUuid(ref) && contextById.has(ref)) seedContexts.add(ref);
      }
    }
    for (const ctx of contextById.values()) {
      const scopeRef = (ctx as unknown as Record<string, unknown>).scope_ref;
      if (scopeRef === `conversation_thread:${threadId}`) seedContexts.add(ctx.id);
    }
    // source_ref / derived_from 引用链闭包（有方向、有归属门，仅限 context_input 节点）：
    //  · 向来源祖先（source_ref/derived_from 指向的节点）无条件遍历——线程情境的来源材料
    //    即使 scope_ref=global 也属于线程成员；
    //  · 反向纳入派生项时必须过归属门：scope_ref 直挂本线程，或被本线程 turn 明确使用；
    //  · 因此共享祖先 S 同时被 T1 的 A 与 T2 的 B 引用时，只纳入 A/S，绝不从 S 跨进 T2 的 B。
    const contextParents = new Map<string, Set<string>>();
    const contextChildren = new Map<string, Set<string>>();
    const addEdge = (childId: unknown, parentId: unknown): void => {
      if (!isUuid(childId) || !isUuid(parentId)) return;
      if (!contextById.has(childId) || !contextById.has(parentId)) return;
      if (!contextParents.has(childId)) contextParents.set(childId, new Set());
      if (!contextChildren.has(parentId)) contextChildren.set(parentId, new Set());
      contextParents.get(childId)!.add(parentId);
      contextChildren.get(parentId)!.add(childId);
    };
    const threadScopeRef = `conversation_thread:${threadId}`;
    const belongsToThread = (ctxId: string): boolean => {
      if (seedContexts.has(ctxId)) return true; // 被本线程 turn 明确使用
      const ctx = contextById.get(ctxId);
      if (!ctx) return false;
      return (ctx as unknown as Record<string, unknown>).scope_ref === threadScopeRef;
    };
    for (const ctx of contextById.values()) {
      const rec = ctx as unknown as Record<string, unknown>;
      addEdge(ctx.id, rec.source_ref);
      addEdge(ctx.id, rec.derived_from);
    }
    const contextQueue = Array.from(seedContexts);
    while (contextQueue.length > 0) {
      const id = contextQueue.pop()!;
      if (!contextById.has(id)) continue;
      addMember(id);
      // 来源祖先：无条件纳入（线程内容的来源材料，scope_ref 可以是 global_workspace）
      for (const parent of contextParents.get(id) ?? []) {
        if (!memberIds.has(parent)) contextQueue.push(parent);
      }
      // 派生后代：仅当归属本线程（直挂本线程 scope，或被本线程 turn 使用），
      // 禁止经共享祖先跨进其他线程的兄弟分支
      for (const child of contextChildren.get(id) ?? []) {
        if (!memberIds.has(child) && belongsToThread(child)) contextQueue.push(child);
      }
    }
  }

  // 成员线程的当前消息计数（只统计成员集合内的 conversation_thread）
  const threadMessageCounts: Record<string, number> = {};
  for (const id of memberIds) {
    const o = byId.get(id);
    if (o?.type === 'conversation_thread') threadMessageCounts[id] = 0;
  }
  for (const o of business) {
    if (o.type !== 'message') continue;
    const threadId = (o as unknown as Record<string, unknown>).thread_id;
    if (typeof threadId === 'string' && Object.prototype.hasOwnProperty.call(threadMessageCounts, threadId)) {
      threadMessageCounts[threadId] += 1;
    }
  }

  return ErasureScopeSnapshotSchema.parse({
    cutoff_event_seq: cutoffs.cutoff_event_seq,
    cutoff_generation: cutoffs.cutoff_generation,
    scope_object_ids: Array.from(memberIds).sort(),
    thread_message_counts: Object.fromEntries(
      Object.entries(threadMessageCounts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
    head: { generation: head.generation, next_event_seq: head.next_event_seq },
  }) as ErasureScopeSnapshot;
}

/* ------------------------------ 入向引用闭包 ------------------------------ */

type RefKind =
  | 'uuid-array'
  | 'nullable-uuid'
  | 'required-uuid'
  | 'open-dict'
  | 'scope-ref'
  | 'turn-business-ref';

interface RefDescriptor {
  field: string;
  kind: RefKind;
}

/**
 * 每个对象类型的引用字段描述符（与 objects.ts 各 Schema 逐字段核实；含 CommonFields.previous_version_id）。
 * 穷尽映射 Record&lt;ObjectType, ...&gt;：新增对象类型而不登记引用字段会在 tsc 期报错，
 * 运行期仍保留 fail-closed 守卫（未登记类型不得默认放行）。
 */
const REFERENCE_FIELDS: Record<ObjectType, RefDescriptor[]> = {
  note: [{ field: 'context_refs', kind: 'uuid-array' }],
  question: [
    { field: 'related_domain_ids', kind: 'uuid-array' },
    { field: 'related_goal_ids', kind: 'uuid-array' },
    { field: 'answer_ref_ids', kind: 'uuid-array' },
  ],
  document: [{ field: 'metadata', kind: 'open-dict' }],
  event: [
    { field: 'participant_refs', kind: 'uuid-array' },
    { field: 'related_object_ids', kind: 'uuid-array' },
  ],
  action: [
    { field: 'parent_goal_id', kind: 'nullable-uuid' },
    { field: 'related_question_ids', kind: 'uuid-array' },
    { field: 'why_ref_ids', kind: 'uuid-array' },
    { field: 'commitment_ref_id', kind: 'nullable-uuid' },
  ],
  commitment: [{ field: 'related_goal_id', kind: 'nullable-uuid' }],
  goal: [
    { field: 'value_alignment', kind: 'uuid-array' },
    { field: 'related_question_ids', kind: 'uuid-array' },
    { field: 'supporting_evidence_ids', kind: 'uuid-array' },
    { field: 'counter_evidence_ids', kind: 'uuid-array' },
  ],
  reflection: [
    { field: 'trigger_event_ids', kind: 'uuid-array' },
    { field: 'insights_gained', kind: 'uuid-array' },
    { field: 'action_implications', kind: 'uuid-array' },
    { field: 'reflection_series_id', kind: 'nullable-uuid' },
    { field: 'revision_of', kind: 'nullable-uuid' },
    { field: 'action_ref_id', kind: 'nullable-uuid' },
    { field: 'review_answers', kind: 'open-dict' },
  ],
  insight: [{ field: 'supporting_evidence_ids', kind: 'uuid-array' }],
  value: [
    { field: 'evidence_ids', kind: 'uuid-array' },
    { field: 'counter_evidence_ids', kind: 'uuid-array' },
  ],
  model: [
    { field: 'supporting_evidence_ids', kind: 'uuid-array' },
    { field: 'counter_evidence_ids', kind: 'uuid-array' },
  ],
  derived_artifact: [
    { field: 'source_object_ids', kind: 'uuid-array' },
    { field: 'source_document_id', kind: 'nullable-uuid' },
    { field: 'generation_meta', kind: 'open-dict' },
  ],
  conversation_thread: [{ field: 'message_ids', kind: 'uuid-array' }],
  message: [
    // thread_id/user 归属：消息通常随线程一起删除；若残留消息指向被删线程，必填引用无法安全置空
    { field: 'thread_id', kind: 'required-uuid' },
    // turn_id 是业务轮次号（不是 Turn 对象 UUID）：仅当与被删 conversation_turn 的业务 turn_id
    // 相等（或历史 UUID 形态且命中删除集）时随轮次删除置空，不能按 Turn 对象 UUID 字面值误匹配
    { field: 'turn_id', kind: 'turn-business-ref' },
    { field: 'context_used_ref', kind: 'nullable-uuid' },
    { field: 'reply_to', kind: 'nullable-uuid' },
  ],
  conversation_turn: [
    { field: 'thread_id', kind: 'required-uuid' },
    { field: 'user_message_id', kind: 'required-uuid' },
    { field: 'assistant_message_id', kind: 'nullable-uuid' },
    { field: 'used_message_ids', kind: 'uuid-array' },
    { field: 'used_context_input_ids', kind: 'uuid-array' },
    { field: 'consent_ref', kind: 'nullable-uuid' },
  ],
  context_input: [
    { field: 'scope_ref', kind: 'scope-ref' },
    { field: 'source_ref', kind: 'nullable-uuid' },
    { field: 'derived_from', kind: 'nullable-uuid' },
    { field: 'candidate_ref', kind: 'nullable-uuid' },
    { field: 'superseded_by', kind: 'nullable-uuid' },
  ],
  // 治理记录无成长对象入向引用字段；显式登记空数组以满足穷尽映射（previous_version_id 仍统一扫描）
  erasure_request: [],
  migration_ledger: [],
  // M4 步 2：来源证据（工作空间记录）与来源授权（治理记录）。
  // `source_id` 是普通字符串（不透明登记身份，形如 `ics:<16hex>`），**不是** UUID 引用字段，
  // 仅用于与对方对象对账追溯；因此两者都**没有**入向 UUID 引用字段，登记为空数组。
  // 这不是擦除矩阵扩容：矩阵按存储位置分组，本处只声明「无引用字段可解链」。
  source_evidence: [],
  source_authorization: [],
  // M4 步 4A 知识枝条：
  // - knowledge_unit 的 source_document_ids 走 uuid-array（unlink）；来源文档本身被擦除时
  //   由 expandKnowledgeErasureCascade 把依赖它的知识单元/实践一并纳入擦除范围（卡片 3.3）。
  // - source_locations 内含 excerpt（正文片段），但不作为 open-dict 阻断来源擦除——
  //   级联清理保证 excerpt 不残留。
  knowledge_unit: [
    { field: 'source_document_ids', kind: 'uuid-array' },
    // M4 Step 4A 复核：反证引用也要进引用闭包（被引对象被擦时 unlink，不悬挂）。
    { field: 'counter_evidence_ids', kind: 'uuid-array' },
  ],
  // 集合只组织知识：擦知识单元时从成员数组 unlink，集合本身存活。
  knowledge_collection: [{ field: 'member_unit_ids', kind: 'uuid-array' }],
  // 实践证据与知识/行动/复盘同生命周期：目标被擦时由级联一并清理（不阻断目标擦除）。
  knowledge_practice: [
    { field: 'knowledge_unit_id', kind: 'nullable-uuid' },
    { field: 'action_id', kind: 'nullable-uuid' },
    { field: 'reflection_id', kind: 'nullable-uuid' },
  ],
};

const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;

/** 深扫任意 JSON：发现字符串中的目标 UUID 字面值即命中（开放字典不能安全解链） */
function deepContainsTargetUuid(value: unknown, deleted: Set<string>): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') {
    const matches = value.match(UUID_RE);
    return !!matches && matches.some((m) => deleted.has(m.toLowerCase()));
  }
  if (Array.isArray(value)) return value.some((v) => deepContainsTargetUuid(v, deleted));
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (deepContainsTargetUuid(v, deleted)) return true;
    }
  }
  return false;
}

export interface UnlinkInstruction {
  object_id: string;
  type: string;
  field: string;
  container: 'array' | 'single';
  /** array 容器：需要移除的目标 ID */
  remove_ids?: string[];
}

export interface ClosureBlocking {
  object_id: string;
  type: string;
  field: string;
  reason: ClosureBlockingReason;
}

export interface InboundReferenceClosure {
  unlink: UnlinkInstruction[];
  blocking: ClosureBlocking[];
}

/**
 * 计算入向引用闭包：扫描全部"幸存对象"（deletedIds 之外），
 * - uuid 数组：移除指向被删对象的成员，产出 array unlink；
 * - 可空单值：置 null，产出 single unlink；
 * - 必填单值指向被删对象：blocking（无法安全解除）；
 * - 开放字典/scope_ref 深扫命中目标 UUID：blocking（不能从不透明 blob 安全解链）。
 * 引用解除事件不得复制目标 ID（erasure_references_unlinked 只记计数）。
 */
export function computeInboundReferenceClosure(input: {
  objects: AnyObject[];
  deletedIds: ReadonlySet<string>;
  /**
   * 被删 conversation_turn 的业务轮次号集合（turn_id 字段，非对象 UUID）。
   * 可显式传入；缺省时从 input.objects 中 id∈deletedIds 的 conversation_turn 自动收集，
   * 因此调用方把被删 turn 对象一并传入即可。
   */
  deletedTurnBusinessIds?: ReadonlySet<string>;
}): InboundReferenceClosure {
  const deleted = new Set(Array.from(input.deletedIds).map((id) => id.toLowerCase()));
  const unlink: UnlinkInstruction[] = [];
  const blocking: ClosureBlocking[] = [];

  // 被删 conversation_turn 的业务 turn_id：幸存 message.turn_id 命中即置 null。
  // ConversationTurn.id 是对象 UUID，而 Message.turn_id 是业务轮次号，二者不是同一标识。
  const deletedTurnBusinessIds = new Set<string>(
    Array.from(input.deletedTurnBusinessIds ?? []).map((v) => v.toLowerCase()),
  );
  for (const o of input.objects) {
    if (o.type !== 'conversation_turn') continue;
    if (!deleted.has(o.id.toLowerCase())) continue;
    const businessTurnId = (o as unknown as Record<string, unknown>).turn_id;
    if (typeof businessTurnId === 'string' && businessTurnId.length > 0) {
      deletedTurnBusinessIds.add(businessTurnId.toLowerCase());
    }
  }

  for (const obj of input.objects) {
    if (deleted.has(obj.id.toLowerCase())) continue; // 已删对象不扫描
    // 穷尽注册表：未登记对象类型不得默认放行（Record<ObjectType> 在 tsc 期保证，运行期再 fail-closed）
    const descriptors = REFERENCE_FIELDS[obj.type];
    if (!descriptors) {
      throw new StorageError(
        'ERR_ERASURE_GROUP_UNAVAILABLE',
        `入向引用注册表缺少对象类型 ${obj.type} 的穷尽登记，拒绝默认放行`,
      );
    }
    // CommonFields.previous_version_id 对所有成长对象生效
    const allDescriptors: RefDescriptor[] = [
      { field: 'previous_version_id', kind: 'nullable-uuid' },
      ...descriptors,
    ];
    const record = obj as unknown as Record<string, unknown>;

    for (const d of allDescriptors) {
      const value = record[d.field];
      switch (d.kind) {
        case 'uuid-array': {
          if (!Array.isArray(value)) break;
          const removeIds = value.filter(
            (v): v is string => typeof v === 'string' && deleted.has(v.toLowerCase()),
          );
          // 数组中非 UUID 自由文本若夹带目标 UUID 字面值，无法按成员安全移除 → blocking
          const taintedText = value.some(
            (v) =>
              typeof v === 'string' &&
              !deleted.has(v.toLowerCase()) &&
              deepContainsTargetUuid(v, deleted),
          );
          if (taintedText) {
            blocking.push({ object_id: obj.id, type: obj.type, field: d.field, reason: 'open_dict_contains_target' });
          } else if (removeIds.length > 0) {
            unlink.push({
              object_id: obj.id,
              type: obj.type,
              field: d.field,
              container: 'array',
              remove_ids: Array.from(new Set(removeIds.map((v) => v.toLowerCase()))),
            });
          }
          break;
        }
        case 'nullable-uuid': {
          if (typeof value === 'string' && deleted.has(value.toLowerCase())) {
            unlink.push({ object_id: obj.id, type: obj.type, field: d.field, container: 'single' });
          }
          break;
        }
        case 'required-uuid': {
          if (typeof value === 'string' && deleted.has(value.toLowerCase())) {
            blocking.push({
              object_id: obj.id,
              type: obj.type,
              field: d.field,
              reason: 'required_reference_to_target',
            });
          }
          break;
        }
        case 'scope-ref': {
          if (typeof value === 'string' && deepContainsTargetUuid(value, deleted)) {
            blocking.push({
              object_id: obj.id,
              type: obj.type,
              field: d.field,
              reason: 'scope_ref_contains_target',
            });
          }
          break;
        }
        case 'turn-business-ref': {
          if (typeof value !== 'string' || value.length === 0) break;
          // 命中被删 turn 的业务轮次号；历史 UUID 形态 turn_id 命中删除集也兼容置空
          const hitBusiness = deletedTurnBusinessIds.has(value.toLowerCase());
          const hitLegacyUuid =
            STRICT_UUID_RE.test(value) && deleted.has(value.toLowerCase());
          if (hitBusiness || hitLegacyUuid) {
            unlink.push({ object_id: obj.id, type: obj.type, field: d.field, container: 'single' });
          }
          break;
        }
        case 'open-dict': {
          if (value !== null && value !== undefined && deepContainsTargetUuid(value, deleted)) {
            blocking.push({
              object_id: obj.id,
              type: obj.type,
              field: d.field,
              reason: 'open_dict_contains_target',
            });
          }
          break;
        }
      }
    }
  }

  return { unlink, blocking };
}

/* ------------------------------ 矩阵安全下限 ------------------------------ */

/**
 * 扩展擦除位置（v0.2.1 新增的可控副本组）：proposal/reminder/stub/计划证据体/
 * 激活归档/quarantine/view_cache/export_cache。映射到 target kind。
 */
export const EXTENDED_ERASURE_LOCATIONS: Record<string, string[]> = {
  candidate_domain: ['proposal_records'],
  workspace_derived: ['reminders', 'alignment_stubs'],
  erasure_maintenance: ['erasure_plan_evidence'],
  activation_archive: ['activation_archives'],
  quarantine: ['quarantine'],
  derived_cache: ['view_cache', 'export_cache'],
};

/**
 * 已登记请求（target_kinds 冻结在旧矩阵）在新安全下限下需要补确认的类别。
 * - hard_delete / 全域：全部扩展副本组都是必需，缺一即需重新确认；
 * - 普通子集擦除：只对本次规划实际在范围的副本组（inScopeGroups）应用安全下限，
 *   不得把候选域/激活归档等与本次选择无关的组强加为全域闭包。
 * 返回缺失 kinds；非空即 requiresReconfirm，历史请求不得按旧矩阵漏擦。
 */
export interface CoverageMatrixDiffInput {
  expandedTargetKinds: readonly string[];
  /** 普通子集擦除：本次规划实际在范围的副本组名（EXTENDED_ERASURE_LOCATIONS 的键） */
  inScopeGroups?: readonly string[];
  /** hard_delete=true 或全域擦除：要求全部扩展组 */
  hardDelete?: boolean;
}
export function diffErasureCoverageMatrix(input: CoverageMatrixDiffInput): {
  missingKinds: string[];
  requiresReconfirm: boolean;
} {
  const required = new Set<string>();
  const requireAll = input.hardDelete === true;
  const groups = requireAll
    ? Object.keys(EXTENDED_ERASURE_LOCATIONS)
    : (input.inScopeGroups ?? []);
  for (const group of groups) {
    const kinds = EXTENDED_ERASURE_LOCATIONS[group];
    if (kinds) kinds.forEach((k) => required.add(k));
  }
  const have = new Set(input.expandedTargetKinds);
  const missingKinds = Array.from(required).filter((k) => !have.has(k));
  return { missingKinds, requiresReconfirm: missingKinds.length > 0 };
}

/**
 * hard_delete 必须覆盖全部可控副本组（含备份/归档/quarantine/命令台账/缓存/证据计划体）；
 * 缺组直接 ERR_ERASURE_GROUP_UNAVAILABLE，拒绝进入 processing。
 * availableGroups 为本次执行实际可控的组集合；requiredGroups 为 hard_delete 必需组。
 */
export const HARD_DELETE_REQUIRED_GROUPS = [
  'authoritative_business_content',
  'workspace_content',
  'drafts_and_temp',
  'event_content',
  'governance_erasable_content',
  'derived_index_and_cache',
  'backup_and_recovery',
  'idempotency_and_execution_ledger',
  'candidate_domain',
  'workspace_derived',
  'erasure_maintenance',
  'activation_archive',
  'quarantine',
] as const;

export function validateHardDeleteGroupCoverage(input: {
  hardDelete: boolean;
  availableGroups: ReadonlySet<string>;
}): void {
  if (!input.hardDelete) return;
  const missing = HARD_DELETE_REQUIRED_GROUPS.filter((g) => !input.availableGroups.has(g));
  if (missing.length > 0) {
    throw new StorageError(
      'ERR_ERASURE_GROUP_UNAVAILABLE',
      `hard_delete 缺少可控副本组: ${Array.from(missing).join(',')}`,
    );
  }
}

/* ------------------------------ 备份保守选择（Q7） ------------------------------ */

export interface ActiveBackupInfo {
  backup_id: string;
  status: 'active' | 'key_revoked';
  /** 仅快照头，不是成员证明；v1 不据此筛选 */
  covered_generation?: number;
}

/**
 * v1 保守吊销：计划快照中全部 status=active 备份一律吊销，忽略 covered_generation
 * （快照头不能证明不含目标——generation=50 的整库备份仍可能含 generation=10 的目标）。
 * journal 建立后封锁新备份由协调器保证。
 */
export function selectBackupsForRevocation(backups: readonly ActiveBackupInfo[]): string[] {
  return backups.filter((b) => b.status === 'active').map((b) => b.backup_id);
}

/* ------------------------------ Q9 命令键闭包 ------------------------------ */

export interface CommandKeyEntry {
  key: string;
  command: string;
  fingerprint?: string;
}

export type CommandKeyPolicy = 'blocking' | 'conservative_tombstone_all_nongovernance';

/* --------------------- 命令键后缀归一（事件后缀键 → 台账主键） --------------------- */

/**
 * 命令幂等键后缀文法（与 electron/main.cjs、conversation-runner.cjs 真实生成器逐处对齐）：
 * 命令台账（CommitState.idem）只存命令级主键；事件 link / idempotencyIndex 存带后缀键。
 * 合法后缀段只有三类封闭 token：
 *  1. 整数拆分序号 `:<i>`：commitInternal 等 `idemKey + ':' + i`；
 *  2. 对象类型后缀 `:goal` / `:commitment` 等：CreateCommitment `cmdKey + ':' + objectType`；
 *  3. 封闭阶段词：`:start/:run/:complete/:aborted/:failed/:interrupted/:consent/
 *     :ctxfail/:upd/:cancel`（含多段组合 `:cancel:goal`、`:complete:0`）。
 * 任何不在封闭集合内的段（如自身含冒号的 `known:foreign`）都不是合法拆分后缀。
 */
export const COMMAND_KEY_SUFFIX_STAGE_WORDS = [
  'start',
  'run',
  'complete',
  'aborted',
  'failed',
  'interrupted',
  'consent',
  'ctxfail',
  'upd',
  'cancel',
] as const;

const COMMAND_KEY_SUFFIX_OBJECT_TYPES: ReadonlySet<string> = new Set(ObjectTypeEnum.options);
const COMMAND_KEY_SUFFIX_STAGE_SET: ReadonlySet<string> = new Set(
  COMMAND_KEY_SUFFIX_STAGE_WORDS as readonly string[],
);
const COMMAND_KEY_INTEGER_RE = /^\d+$/;

/** 段是否为合法命令键后缀 token（整数｜对象类型｜封闭阶段词） */
export function isCommandKeySuffixToken(segment: string): boolean {
  return (
    COMMAND_KEY_INTEGER_RE.test(segment) ||
    COMMAND_KEY_SUFFIX_OBJECT_TYPES.has(segment) ||
    COMMAND_KEY_SUFFIX_STAGE_SET.has(segment)
  );
}

/**
 * 把事件侧（可能带后缀的）幂等键归一到命令台账主键：
 *  - 自身就在台账 → 原样返回；
 *  - 否则从末尾逐段剥离 `:segment`，每段都必须是合法后缀 token，最长前缀优先，
 *    每剥一段即查台账，第一个命中的前缀即主键；
 *  - 任一段非法、或没有任何前缀命中台账 → 返回 null（fail-closed）。
 *
 * 返回 null 的键调用方必须按"无法归一的独立引用键"处理（计入 missing 或保持独立），
 * 绝不允许再用盲目的 lastIndexOf(':') 把 `known:foreign` 误判成 known 的拆分事件。
 */
export function resolveCommandPrimaryKey(
  eventKey: string,
  ledgerKeySet: ReadonlySet<string>,
): string | null {
  if (typeof eventKey !== 'string' || eventKey.length === 0) return null;
  if (ledgerKeySet.has(eventKey)) return eventKey;
  let current = eventKey;
  for (;;) {
    const idx = current.lastIndexOf(':');
    if (idx <= 0) return null; // 已无带非空前缀的冒号可剥
    const segment = current.slice(idx + 1);
    if (!isCommandKeySuffixToken(segment)) return null; // 非法段：立即 fail-closed，不得跨段继续剥
    current = current.slice(0, idx);
    if (ledgerKeySet.has(current)) return current; // 最长前缀优先命中
    if (!current.includes(':')) return null; // 已退到最左一段仍未命中
  }
}

export interface ClassifiedCommandKeys {
  /** 治理键：保留最小，不墓碑化 */
  keep_governance: string[];
  /** 可证明归属 scope 的非治理键：墓碑化 */
  tombstone: string[];
  /** 阻断项（无法归属 / 缺键漂移） */
  blocking: { key: string; reason: ClosureBlockingReason }[];
}

/**
 * 分类命令幂等键：
 * - governanceKeys：治理命令键，保留；
 * - scopeCommandKeys：有证据证明作用于 scope 的非治理键，墓碑化；
 * - 其余非治理键：blocking 策略下报 ERR_ERASURE_UNMAPPABLE_KEYS；
 *   conservative 策略下全部墓碑化；
 * - referencedMissingKeys：台账/历史引用了但幂等存储缺键，属清单漂移，一律 blocking。
 */
export function classifyCommandKeys(input: {
  entries: readonly CommandKeyEntry[];
  governanceKeys: ReadonlySet<string>;
  scopeCommandKeys: ReadonlySet<string>;
  referencedMissingKeys?: readonly string[];
  policy: CommandKeyPolicy;
}): ClassifiedCommandKeys {
  const keepGovernance: string[] = [];
  const tombstone: string[] = [];
  const blocking: { key: string; reason: ClosureBlockingReason }[] = [];

  for (const k of input.referencedMissingKeys ?? []) {
    blocking.push({ key: k, reason: 'missing_idempotency_key' });
  }

  for (const e of input.entries) {
    if (input.governanceKeys.has(e.key)) {
      keepGovernance.push(e.key);
      continue;
    }
    if (input.scopeCommandKeys.has(e.key)) {
      tombstone.push(e.key);
      continue;
    }
    if (input.policy === 'conservative_tombstone_all_nongovernance') {
      tombstone.push(e.key);
    } else {
      blocking.push({ key: e.key, reason: 'unmappable_command_key' });
    }
  }

  return {
    keep_governance: keepGovernance,
    tombstone,
    blocking,
  };
}

/**
 * 存在阻断命令键时抛稳定错误码（Q9 blocking 策略的执行入口）。
 * 错误文本只给稳定码、总数与按原因聚合计数，绝不回显原始幂等键（键本身可能可关联用户内容）；
 * 调用方内部需要明细时直接消费 ClassifiedCommandKeys.blocking（仅内存，不落盘/不进日志）。
 */
export function assertNoBlockingCommandKeys(classified: ClassifiedCommandKeys): void {
  if (classified.blocking.length > 0) {
    const byReason = new Map<string, number>();
    for (const b of classified.blocking) {
      byReason.set(b.reason, (byReason.get(b.reason) ?? 0) + 1);
    }
    const detail = Array.from(byReason.entries())
      .map(([reason, n]) => `${reason}=${n}`)
      .join(',');
    throw new StorageError(
      'ERR_ERASURE_UNMAPPABLE_KEYS',
      `存在 ${classified.blocking.length} 条无法归属或缺失的命令幂等键（${detail}）；范围擦除请改用保守墓碑策略或重新登记，全域擦除必须确认强制闭包`,
    );
  }
}

/* ------------------------------ 子集草稿多跳键链归属（P0 closeout-3） ------------------------------ */

export interface DraftAttributionItem {
  draft_id: string;
  submission_idempotency_key: string | null;
  supersedes_submission_key: string | null;
}

export interface DraftAttributionResult {
  planned_ids: string[];
  unattributed_count: number;
}

/**
 * 子集（single_object / conversation_thread）草稿归属：沿 submission → supersedes 多跳命令键链判定。
 *  · 完整链、且链上任一键命中 scope 命令键 → 归属（planned）；
 *  · supersedes 指向命令键全集（台账 ∪ 关联体引用）之外的键 = 断链 → 不归属（unattributed）；
 *  · 键链出现环、或两条 live 草稿共用同一 submission 键 = 循环/重复归属 → fail-closed
 *    抛 ERR_ERASURE_BLOCKING，prepare 零写入。
 * 全程只读，禁止匹配 title 自由文本。
 */
export function resolveSubsetDraftAttribution(input: {
  liveDrafts: readonly DraftAttributionItem[];
  scopeCommandKeys: ReadonlySet<string>;
  knownCommandKeys: ReadonlySet<string>;
}): DraftAttributionResult {
  const { liveDrafts, scopeCommandKeys, knownCommandKeys } = input;

  // submission 键 → draft_id；重复 submission 键 = 重复归属，fail-closed
  const bySubmission = new Map<string, string>();
  for (const d of liveDrafts) {
    const sk = d.submission_idempotency_key;
    if (typeof sk !== 'string') continue;
    if (bySubmission.has(sk)) {
      throw new StorageError(
        'ERR_STORAGE_CORRUPT',
        '草稿提交键链存在重复 submission 键，growth-drafts 内部不一致，阻断 prepare',
      );
    }
    bySubmission.set(sk, d.draft_id);
  }

  const planned: string[] = [];
  let unattributed = 0;
  for (const d of liveDrafts) {
    let attributed = false;
    let broken = false;
    const visited = new Set<string>();
    // 自身未提交（submission 键为 null）是合法路径：从其 supersedes 键起走归属链；
    // submission 与 supersedes 皆 null 才是无任何键证据（unattributed）
    let current: string | null =
      typeof d.submission_idempotency_key === 'string'
        ? d.submission_idempotency_key
        : d.supersedes_submission_key;
    while (typeof current === 'string') {
      if (visited.has(current)) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          '草稿提交键链存在循环，growth-drafts 内部不一致，阻断 prepare',
        );
      }
      visited.add(current);
      if (scopeCommandKeys.has(current)) attributed = true;
      const ownerDraftId = bySubmission.get(current);
      let next: string | null = null;
      if (ownerDraftId) {
        const owner = liveDrafts.find((x) => x.draft_id === ownerDraftId);
        next = owner ? owner.supersedes_submission_key : null;
      }
      if (next === null) {
        current = null;
      } else if (typeof next !== 'string') {
        broken = true;
        break;
      } else if (bySubmission.has(next) || knownCommandKeys.has(next)) {
        current = next; // 跳到下一草稿，或终止于非草稿命令键（顶部会核对 scope）
      } else {
        broken = true; // 断链：supersedes 指向草稿与命令键全集之外
        break;
      }
    }
    if (attributed && !broken) planned.push(d.draft_id);
    else unattributed += 1;
  }

  return { planned_ids: planned, unattributed_count: unattributed };
}

/* ------------------------------ 请求自身治理自清理定位（收口④） ------------------------------ */

/**
 * 定位擦除请求自身 created/updated 治理事件中携带 subject_ref/reason 的可擦 link/body。
 * 这是治理闭包例外：按 erasure_request_id 精确定位，**不受业务 cutoff 约束**
 * （请求自身永久信封保留，只清理其可擦关联体/内容体中的 subject/reason）。
 */
export function locateGovernanceSelfCleanup(
  triples: EventTriple[],
  erasureRequestId: string,
): string[] {
  const eventIds: string[] = [];
  for (const t of triples) {
    const link = t.link;
    if (!link || link.link_status === 'redacted') continue;
    const l = link as Record<string, unknown>;
    if (l.link_kind !== 'governance') continue;
    if (l.governance_kind !== 'erasure_request') continue;
    if (l.object_id !== erasureRequestId) continue;
    eventIds.push(t.envelope.event_id);
  }
  return eventIds;
}

/* ---------------------- D3b-6-5b-2 缓存 provider 注册表（版本化非物化证明） ---------------------- */

/**
 * 缓存 provider 注册表（**显式覆盖五类**，判别联合，零 IO）。
 *
 * D3b-6-5b-2 设计 v0.2 §2（必修 P0-1 + P0-2）：
 *
 * **① 不得由"已注册集合的补集"推导 `not_materialized`**（v0.1 的 fail-open）：
 * "未注册"同时兼容两种完全不同的现实——"立法规定不物化"与
 * "**新增产生方后忘记注册**"。后者恰恰是最危险的现实，却被自动当作合法缺席。
 * 故本表**逐类显式声明状态**，缺任何一类即 fail-closed。
 *
 * **② 版本唯一权威**：直接以 `ERASURE_MATRIX_VERSION` 绑定，**不维护第二个
 * 可独立漂移的版本字面量**。纪律：registry 内容发生语义变化（新增/移除物化类、
 * 改变某类状态）⇒ **必须提升擦除矩阵版本**，不存在"registry 单独升版"的路径。
 *
 * **③ 派生来源**：`CACHE_NOT_MATERIALIZED_KINDS` 由本表的**显式状态声明**派生
 * （`status === 'not_materialized'`），不是由"未注册"派生。
 *
 * 现状（v0.2 §0.1，已核源码）：五类中仅 `view_cache` 有真实生产副本
 * （`<dataDir>/view-cache.json` + `JsonFileStorage.viewCache`）；其余四类无生产
 * 产生方、无持久化根、无 epoch 来源，**不得**为它们新造目录/计数器/假端口
 * （那正是 D3b-6-0 起被反复消灭的声明式自证）。
 */
import { ERASURE_MATRIX_VERSION } from './domain-erasure';

/** 缓存类别的物化状态（封闭枚举） */
export const CACHE_MATERIALIZATION_STATUS = Object.freeze([
  'materialized',
  'not_materialized',
] as const);
export type CacheMaterializationStatus = (typeof CACHE_MATERIALIZATION_STATUS)[number];

/**
 * 注册表单条目：**逐类显式**，判别联合在 `kind` 上。
 *
 * `matrix_version` 一律 `z.literal(ERASURE_MATRIX_VERSION)`——版本权威唯一
 * （必修 P0-2），不是可自由填写的字段。
 */
export const CacheProviderEntrySchema = z.discriminatedUnion('kind', [
  // materialized：必须有真实四要素（当前仅 view_cache）
  z.object({
    kind: z.literal('view_cache'),
    status: z.literal('materialized'),
    matrix_version: z.literal(ERASURE_MATRIX_VERSION),
  }).strict(),
  // not_materialized ×4：显式声明 + 矩阵版本绑定
  z.object({
    kind: z.literal('session_projection'),
    status: z.literal('not_materialized'),
    matrix_version: z.literal(ERASURE_MATRIX_VERSION),
  }).strict(),
  z.object({
    kind: z.literal('derived_index'),
    status: z.literal('not_materialized'),
    matrix_version: z.literal(ERASURE_MATRIX_VERSION),
  }).strict(),
  z.object({
    kind: z.literal('export_cache'),
    status: z.literal('not_materialized'),
    matrix_version: z.literal(ERASURE_MATRIX_VERSION),
  }).strict(),
  z.object({
    kind: z.literal('coordinator_temp'),
    status: z.literal('not_materialized'),
    matrix_version: z.literal(ERASURE_MATRIX_VERSION),
  }).strict(),
]);
export type CacheProviderEntry = z.infer<typeof CacheProviderEntrySchema>;

/**
 * 完整注册表：**恰五类、无重复、固定 canonical 顺序**。
 *
 * canonical 顺序的唯一来源是 `CACHE_LOCATOR_KIND_ORDER`（定义在本文件下方，
 * 由 `ErasureClearedCacheKindEnum.options` 派生）——不写第二份字面量
 * （D3b-6-0 "矩阵版本单一来源"同型纪律）。
 *
 * 注意：本 Schema 定义在 `CACHE_LOCATOR_KIND_ORDER` 之前，故顺序校验用
 * `.length(5)` + 运行时逐位比对（superRefine 内引用该常量，无循环依赖——
 * 常量在同一模块内，函数体延迟求值）。
 */
export const CacheProviderRegistrySchema = z
  .array(CacheProviderEntrySchema)
  .length(5)
  .superRefine((v, ctx) => {
    const kinds = v.map((x) => x.kind);
    // 无重复
    if (new Set(kinds).size !== kinds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'provider registry 含重复 kind：' + kinds.join(','),
      });
      return;
    }
    // 固定 canonical 顺序（顺序源 = CACHE_LOCATOR_KIND_ORDER，单一来源）
    const expected = CACHE_LOCATOR_KIND_ORDER;
    for (let i = 0; i < expected.length; i += 1) {
      if (kinds[i] !== expected[i]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'provider registry 必须按固定 canonical 顺序恰含五类（第 ' + i
            + ' 位应为 ' + expected[i] + '，实为 ' + kinds[i] + '）',
        });
        return;
      }
    }
  });
export type CacheProviderRegistry = z.infer<typeof CacheProviderRegistrySchema>;

/**
 * 当前平台的缓存 provider 注册表（**唯一权威**，版本 = `ERASURE_MATRIX_VERSION`）。
 *
 * 这是一份**平台事实**（当前平台物化哪些类），不是每请求的冻结证据——
 * 后者是 PlanBody 的 `cache_locators`，且必须与本表一致（见 coordinator 阶段 5）。
 *
 * 注意：**不导出独立的 registry 版本常量**（v0.1 的 fail-open 教训）——
 * 版本权威唯一就是 `ERASURE_MATRIX_VERSION`，任何"registry 版本"别名都会成为
 * 可独立漂移的第二个字面量。
 */
export const CACHE_PROVIDER_REGISTRY: readonly CacheProviderEntry[] = Object.freeze([
  { kind: 'view_cache', status: 'materialized', matrix_version: ERASURE_MATRIX_VERSION },
  { kind: 'session_projection', status: 'not_materialized', matrix_version: ERASURE_MATRIX_VERSION },
  { kind: 'derived_index', status: 'not_materialized', matrix_version: ERASURE_MATRIX_VERSION },
  { kind: 'export_cache', status: 'not_materialized', matrix_version: ERASURE_MATRIX_VERSION },
  { kind: 'coordinator_temp', status: 'not_materialized', matrix_version: ERASURE_MATRIX_VERSION },
]);

/** 由**显式状态声明**派生的已物化集合（不是由"未注册"派生） */
export const CACHE_MATERIALIZED_KINDS: readonly CacheLocatorKind[] = Object.freeze(
  CACHE_PROVIDER_REGISTRY
    .filter((e): e is Extract<CacheProviderEntry, { status: 'materialized' }> =>
      e.status === 'materialized')
    .map((e) => e.kind),
);

/** 由**显式状态声明**派生的非物化集合（不是由"未注册补集"派生） */
export const CACHE_NOT_MATERIALIZED_KINDS: readonly CacheLocatorKind[] = Object.freeze(
  CACHE_PROVIDER_REGISTRY
    .filter((e): e is Extract<CacheProviderEntry, { status: 'not_materialized' }> =>
      e.status === 'not_materialized')
    .map((e) => e.kind),
);

/**
 * 查询某类在注册表中的状态（纯函数，零 IO）。
 *
 * 未在注册表中出现的类返回 `null`——**不是** `not_materialized`
 * （必修 P0-1："未注册" ≠ "立法不物化"，可能是忘记注册）。
 */
export function cacheProviderStatus(kind: string): {
  status: CacheMaterializationStatus;
  matrix_version: string;
} | null {
  const hit = CACHE_PROVIDER_REGISTRY.find((e) => e.kind === kind);
  if (!hit) return null;
  return { status: hit.status, matrix_version: hit.matrix_version };
}

/** 某类是否为注册表中的已物化类 */
export function isCacheMaterialized(kind: string): boolean {
  const s = cacheProviderStatus(kind);
  return s !== null && s.status === 'materialized';
}

/** 某类是否为注册表中的显式非物化类（未注册返回 false，不是 true） */
export function isCacheNotMaterialized(kind: string): boolean {
  const s = cacheProviderStatus(kind);
  return s !== null && s.status === 'not_materialized';
}

/**
 * 注册表完整性自检（供静态门与专项复用）。
 *
 * 判据：恰五类、无重复、固定 canonical 顺序、全部条目 `matrix_version`
 * 与 `ERASURE_MATRIX_VERSION` 逐字一致、显式状态与派生集合互补。
 */
export function assertCacheProviderRegistryIntegrity(): void {
  const parsed = CacheProviderRegistrySchema.safeParse(CACHE_PROVIDER_REGISTRY);
  if (!parsed.success) {
    throw new Error('缓存 provider registry 完整性自检失败：'
      + String(parsed.error && parsed.error.message).slice(0, 160));
  }
  // 派生集合必须互补且并集恰为覆盖范围（防"派生丢失"）
  const union = new Set([...CACHE_MATERIALIZED_KINDS, ...CACHE_NOT_MATERIALIZED_KINDS]);
  if (union.size !== CACHE_LOCATOR_KIND_ORDER.length) {
    throw new Error('派生物化/非物化集合之并集不等于固定覆盖范围：'
      + [...union].join(','));
  }
  for (const e of CACHE_PROVIDER_REGISTRY) {
    if (e.matrix_version !== ERASURE_MATRIX_VERSION) {
      throw new Error('registry 条目矩阵版本与权威不一致：' + e.kind);
    }
  }
}

/* ---------------------- D3b-6-5b 缓存定位符（prepare 期冻结） ---------------------- */

/**
 * `derived_index_and_cache` 组的 prepare 期定位符（D3b-6-5b 设计 v0.3）。
 *
 * 现状（v0.3 §0.1，已核源码）：五类缓存中**仅 `view_cache` 有真实生产副本**
 * （`<dataDir>/view-cache.json` + `JsonFileStorage.viewCache`）；其余四类
 * `session_projection` / `derived_index` / `export_cache` / `coordinator_temp`
 * 均无生产证据源，必须保持 `plan_bound=false` 的诚实缺口。
 *
 * 设计冻结（v0.3）：
 *  - 五分支 `kind: z.literal(...)` + `z.discriminatedUnion('kind', [...])`，
 *    **不用** `z.union(...).superRefine`（复验裁决①）；
 *  - 顶层 `cache_locators` 必须**恰含五类、无重复、固定 canonical 顺序**，
 *    四类 gap 各自成为明确分支，避免"部分清单"被误作完整盘点；
 *  - canonical 顺序从 `ErasureClearedCacheKindEnum.options` **派生**，
 *    不写第二份字面量（D3b-6-0 单一来源纪律）；
 *  - `view_cache` 的 `entries: []` = **已扫描且为空**（可信空集），与
 *    "无 locator 对象"（legacy-soft 历史计划）严格区分；
 *  - 未实现四类不得被赋予伪造 `entries` / `epoch` 来通过能力门。
 */

const Hex64 = /^[0-9a-f]{64}$/;

/** File/Triple 后端 view cache 的**唯一**固定根文件名（v0.3 裁决③） */
export const VIEW_CACHE_FILE_NAME = 'view-cache.json';

/**
 * ① `view_cache`：唯一有真实副本的类（File/Triple 后端，根 = `<dataDir>/view-cache.json`）。
 *
 * hardening P0-1（复验）：旧实现允许 `rel` 为任意无分隔符名称、`entries` 最多 10000 条、
 * `before_commitment` 只检查 64hex——而 executor 只消费 `entries[0]`。于是
 * **额外条目 / 错误根名 / 伪造 commitment 都能通过 Schema**，冻结内容与执行内容不一致。
 * 现收紧为：
 *  - `rel` 必须是固定字面量 `view-cache.json`（该根只有一个文件）；
 *  - `entries.max(1)`（0 条 = 可信空集，1 条 = 该文件前像）；
 *  - `before_commitment` **必须等于由 entries 重算的承诺**（域标签 + canonical 输入），
 *    不得只验形状——否则伪造承诺即可与执行内容脱钩。
 *    该跨字段核对在**顶层** `ErasureCacheLocatorsSchema` 的 superRefine 内执行
 *    （`discriminatedUnion` 只接受 ZodObject 分支，故不能在分支上加 superRefine）。
 */
export const ViewCacheLocatorSchema = z
  .object({
    kind: z.literal('view_cache'),
    /** 固定根内定位符；`[]` = 扫描器已运行且证明无副本（可信空集），至多一条 */
    entries: z
      .array(
        z
          .object({
            rel: z.literal(VIEW_CACHE_FILE_NAME),
            before_sha256: z.string().regex(Hex64),
          })
          .strict(),
      )
      .max(1),
    /** 前像承诺：**必须**由 entries 按域标签 canonical 重算得出（顶层核对） */
    before_commitment: z.string().regex(Hex64),
  })
  .strict();

/**
 * ②~⑤ 未实现类 gap 分支：**各自成为独立的 `kind: z.literal(...)` 分支**
 * （复验裁决①：五个 literal 分支，不是 view + 四值 enum 两分支）。
 *
 * D3b-6-5b-2（v0.2 §4）：`evidence_gap` 由 `no_production_provider` 升级为
 * **`not_materialized`**（版本化非物化证明），并**绑定矩阵版本**：
 *  - `no_production_provider` = "没有证据源"（不可核验的一句注释）；
 *  - `not_materialized` = "**在当前矩阵版本下，本类被立法规定不物化**"
 *    （正面声明，必须携带 `matrix_version` 且与权威逐字一致）。
 *
 * 该升级不是"缺口变齐备"——四类仍无 scanner/executor/verifier 端口。
 * 它做的是：让缺口的**理由可机器核验**（版本绑定 + registry 显式声明 +
 * 静态产生方门），并据此完成"非物化类不需要 executor/verifier"的义务立法
 * （见 `erasure-hard-delete-capability.ts` 的逐类义务判定）。
 *
 * 四类各自独立可读——"部分清单"在顶层 `.length(5)` + 顺序校验处即被拒。
 */
export const SessionProjectionGapSchema = z
  .object({
    kind: z.literal('session_projection'),
    evidence_gap: z.literal('not_materialized'),
    matrix_version: z.literal(ERASURE_MATRIX_VERSION),
  })
  .strict();

export const DerivedIndexGapSchema = z
  .object({
    kind: z.literal('derived_index'),
    evidence_gap: z.literal('not_materialized'),
    matrix_version: z.literal(ERASURE_MATRIX_VERSION),
  })
  .strict();

export const ExportCacheGapSchema = z
  .object({
    kind: z.literal('export_cache'),
    evidence_gap: z.literal('not_materialized'),
    matrix_version: z.literal(ERASURE_MATRIX_VERSION),
  })
  .strict();

export const CoordinatorTempGapSchema = z
  .object({
    kind: z.literal('coordinator_temp'),
    evidence_gap: z.literal('not_materialized'),
    matrix_version: z.literal(ERASURE_MATRIX_VERSION),
  })
  .strict();

/** 五个 literal 分支（view + 四类 gap），顺序与 `CACHE_LOCATOR_KIND_ORDER` 一致 */
export const ErasureCacheLocatorSchema = z.discriminatedUnion('kind', [
  ViewCacheLocatorSchema,
  SessionProjectionGapSchema,
  DerivedIndexGapSchema,
  ExportCacheGapSchema,
  CoordinatorTempGapSchema,
]);
export type ErasureCacheLocator = z.infer<typeof ErasureCacheLocatorSchema>;

/** 未实现四类的 kind 封闭集合（从五个分支派生，供谓词复用） */
export const CACHE_LOCATOR_GAP_KINDS = Object.freeze([
  'session_projection',
  'derived_index',
  'export_cache',
  'coordinator_temp',
] as const);

/**
 * 顶层 `cache_locators`：**恰含五类、无重复、固定 canonical 顺序**。
 * 顺序取自 `CACHE_LOCATOR_KIND_ORDER`（单一来源，见其注释）。
 * `.length(5)` + 顺序 superRefine 在 Schema 层保证"部分清单"被拒。
 *
 * hardening P0-1：`view_cache` 的 `before_commitment` **必须**等于由 `entries`
 * 重算的承诺——否则伪造承诺即可与执行内容脱钩（executor 只消费 entries）。
 * 该跨字段核对在此执行（`discriminatedUnion` 只接受 ZodObject 分支）。
 */
export const ErasureCacheLocatorsSchema = z
  .array(ErasureCacheLocatorSchema)
  .length(5)
  .superRefine((v, ctx) => {
    const expected = CACHE_LOCATOR_KIND_ORDER;
    const kinds = v.map((x) => x.kind);
    for (let i = 0; i < expected.length; i += 1) {
      if (kinds[i] !== expected[i]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `cache_locators 必须按固定 canonical 顺序恰含五类（第 ${i} 位应为 ${expected[i]}，实为 ${kinds[i]}）`,
        });
        return;
      }
    }
    // view_cache 的承诺必须由 entries 重算得出（冻结内容与执行内容不得脱钩）
    const view = v[0];
    if (view && view.kind === 'view_cache') {
      const recomputed = computeViewCacheBeforeCommitment(view.entries);
      if (view.before_commitment !== recomputed) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'view_cache.before_commitment 必须等于由 entries 重算的承诺（不得伪造）',
        });
      }
    }
  });
export type ErasureCacheLocators = z.infer<typeof ErasureCacheLocatorsSchema>;

/** 缓存类别的域标签（承诺防跨用途混淆） */
export const CACHE_LOCATOR_DOMAIN = 'erasure-cache-locator/view-cache/v1';

/**
 * 缓存类别的 **canonical 顺序单一来源**（D3b-6-5b v0.3 裁决①）。
 *
 * 定义在本模块而非 erasure-journal：journal 反向依赖本模块的 PlanBody 校验钩子，
 * 若在此静态 import journal 的 `ErasureClearedCacheKindEnum` 会形成模块环。
 * 因此顺序常量在此定义，`ErasureClearedCacheKindEnum`（erasure-journal.ts）
 * 由本常量派生——仍是单一来源，且方向为 journal → closure（无环）。
 */
export const CACHE_LOCATOR_KIND_ORDER = [
  'view_cache',
  'session_projection',
  'derived_index',
  'export_cache',
  'coordinator_temp',
] as const;

export type CacheLocatorKind = (typeof CACHE_LOCATOR_KIND_ORDER)[number];

/**
 * 计算 `view_cache` 的前像承诺（v0.3 §3.2）。
 * canonical 输入 = `canonicalJson({domain, entries})`，entries 按 rel 排序后序列化。
 */
export function computeViewCacheBeforeCommitment(
  entries: ReadonlyArray<{ rel: string; before_sha256: string }>,
): string {
  const sorted = [...entries].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const canonical = canonicalJson({ domain: CACHE_LOCATOR_DOMAIN, entries: sorted });
  return sha256Bytes(new TextEncoder().encode(canonical));
}

/** 可信空集承诺：扫描器已运行且 `view-cache.json` 不存在或为空 */
export const VIEW_CACHE_EMPTY_COMMITMENT = computeViewCacheBeforeCommitment([]);

/* ----------------------------- 收敛哨兵缓存终态承诺 ----------------------------- */

/**
 * D3b-6-5b hardening P0-2：收敛哨兵 `cache_terminal` 的**权威严格 Schema**。
 *
 * 收尾重启（convergence-only）时 PlanBody 可能已不可开封，缓存终验只能靠哨兵承载的
 * 终态承诺。旧实现只存 `{kind, evidence_gap}` 且只查 `Array.isArray`——
 * `cache_terminal: []` 合法通过，恢复遍历空数组即**完全跳过**缓存活体重验（fail-open）。
 *
 * 判别联合（与 `ErasureCacheLocatorSchema` 同构、同源顺序）：
 *  - 真实类（`view_cache`）：必须携带固定 `after_commitment`（64hex 终态承诺）；
 *  - gap 四类：只记 `evidence_gap: 'no_production_provider'`，`after_commitment` 必为 null
 *    （无证据源，不得伪造承诺）。
 * 顶层要求**恰含五类、固定 canonical 顺序**——空数组、缺项、多项、未知 kind、
 * 未知字段一律拒绝。
 */
/**
 * gap 原因的**权威封闭枚举**（单一来源）。
 *
 * hardening P1（复判）：此前 terminal 侧（本文件）与 stage 侧（`erasure-journal.ts`）
 * 各写一份相同字面量，值虽一致却不是单一来源，未来仍可能重复漂移。
 * 现由本文件导出，journal 直接复用。
 *
 * D3b-6-5b-2（v0.2 §4.2）：三种取值语义不同、**不得互相冒充**：
 *  - `not_materialized`：**新计划**的版本化非物化证明——"在当前矩阵版本下，
 *    本类被立法规定不物化"。必须与 `matrix_version` 一同出现（见 `*GapSchema`），
 *    是唯一可参与 hard-delete 能力证明的缺口声明；
 *  - `legacy_soft_no_prepare_locator`：legacy-soft 计划**字段缺席**
 *    （旧 prepared/committing 现场续跑），仅 soft 可用；
 *  - `no_production_provider`：legacy-soft 计划**字段在场但为旧声明**
 *    （D3b-6-5b 冻结期写出的值）。**不再是新计划的合法值**；仅在
 *    `hard_delete=false` 且 PlanBody 核验通过时允许窄兼容续跑，
 *    不参与 hard-delete 能力证明。
 */
export const CACHE_EVIDENCE_GAP_SCHEMA = z.enum([
  'not_materialized',
  'legacy_soft_no_prepare_locator',
  'no_production_provider',
]);
export type CacheEvidenceGap = z.infer<typeof CACHE_EVIDENCE_GAP_SCHEMA>;
export const CACHE_GAP_NOT_MATERIALIZED = 'not_materialized';
export const CACHE_GAP_LEGACY_NO_LOCATOR = 'legacy_soft_no_prepare_locator';
export const CACHE_GAP_NO_PROVIDER = 'no_production_provider';

const CacheTerminalRealSchema = z
  .object({
    kind: z.literal('view_cache'),
    /** 三方锁定：真实类的终态承诺**恒为固定空态承诺**（与阶段 5 evidence 同一字面量） */
    after_commitment: z.literal(VIEW_CACHE_EMPTY_COMMITMENT),
    evidence_gap: z.null(),
  })
  .strict();
const CacheTerminalGapSchema = z
  .object({
    kind: z.enum(['session_projection', 'derived_index', 'export_cache', 'coordinator_temp']),
    /**
     * gap 原因：见 `CACHE_EVIDENCE_GAP_SCHEMA`（权威单一来源，三种语义不得互相冒充）。
     * D3b-6-5b-2：新计划为 `not_materialized`（版本化证明）；legacy 两分支
     * （字段缺席 / 旧声明）分别为 `legacy_soft_no_prepare_locator` /
     * `no_production_provider`。三者由**计划变体**裁决，不得混用。
     */
    evidence_gap: CACHE_EVIDENCE_GAP_SCHEMA,
    after_commitment: z.null(),
  })
  .strict();
const CacheTerminalEntrySchema = z.discriminatedUnion(
  'kind', [CacheTerminalRealSchema, CacheTerminalGapSchema],
);
export const ErasureCacheTerminalSchema = z
  .array(CacheTerminalEntrySchema)
  .length(5)
  .superRefine((v, ctx) => {
    const want = CACHE_LOCATOR_KIND_ORDER;
    const got = v.map((x) => x.kind);
    // 逐位比对固定 canonical 顺序
    for (let i = 0; i < want.length; i += 1) {
      if (got[i] !== want[i]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `cache_terminal 必须按固定 canonical 顺序恰含五类（第 ${i} 位应为 ${want[i]}，实为 ${got[i]}）`,
        });
        return;
      }
    }
  });
export type ErasureCacheTerminal = z.infer<typeof ErasureCacheTerminalSchema>;

/* --------------------- workspace_content 冻结定位符 --------------------- */

/**
 * workspace_content 的四个 kind（D3b-6-5；与 `ERASURE_TARGET_GROUPS` 逐字一致）。
 *
 * 这五类是**真实对象类型**（`objects.ts` 有独立 Schema，`domains.ts` 定义为
 * workspace records），且在引用闭包注册表里有**独立的引用字段**
 * （`message.thread_id` 是 `required-uuid`：不可置空，必须随线程删除）。
 * 因此该组不能简单并入 authoritative_business_content 了事——它有独立的
 * 引用语义，需要独立的扫描/执行/终验证据。
 */
export const WORKSPACE_CONTENT_KINDS = Object.freeze([
  'conversation_thread',
  'message',
  'conversation_turn',
  'context_input',
  'source_evidence',
  'knowledge_unit',
  'knowledge_collection',
  'knowledge_practice',
] as const);
export type WorkspaceContentKind = (typeof WORKSPACE_CONTENT_KINDS)[number];

/**
 * M4 最终复验 §3：`source_evidence` 加入前（`bbcee1d` 及更早）落盘的 workspace
 * locator 是**四类**。locator 属可恢复持久事实（journal / 双槽 / 收敛哨兵），
 * 因此恢复读取路径必须容忍旧四类现场——否则一次历史中断的擦除将永远无法分类续跑。
 *
 * 口径（与最终复验短卡一致）：**允许四类旧 locator 只在已密封的恢复现场续跑；
 * 新 prepare 必须写五类**（写入侧仍用严格的 `ErasureWorkspaceLocatorsSchema`）。
 * 升级方式：仅在 `kinds` 末位补 `source_evidence`，`object_ids`/`thread_ids`/
 * `thread_message_counts` 保持原样——旧 locator 本就未冻结任何来源证据，
 * 升级后 verifier 仍只对**被冻结的 id** 判残留，不会误伤未扫描的来源证据。
 */
export const LEGACY_WORKSPACE_CONTENT_KINDS = Object.freeze([
  'conversation_thread',
  'message',
  'conversation_turn',
  'context_input',
] as const);

/**
 * M4 Step 4A（卡面第四部分）：**旧五类** locator 形态。
 * `source_evidence` 加入后、知识三类加入前（`bbcee1d`→`825b85f` 之间）落盘的
 * workspace locator 是**五类**。它既不是旧四类，也不是当前八类，若不显式接纳，
 * 这段窗口内一次历史中断的擦除将永远无法分类续跑。与旧四类同规：只在已密封的
 * 恢复现场续跑；新 prepare 仍只写当前 canonical 八类。
 */
export const LEGACY5_WORKSPACE_CONTENT_KINDS = Object.freeze([
  ...LEGACY_WORKSPACE_CONTENT_KINDS,
  'source_evidence',
] as const);

export function normalizePersistedWorkspaceLocators(
  list: ReadonlyArray<unknown> | null | undefined,
): Array<unknown> {
  return deriveRuntimeWorkspaceLocators(list);
}

/**
 * `workspace_content` prepare 期冻结定位符（D3b-6-5）。
 *
 * **为什么需要独立定位符**：此前该组四项恒假（coordinator 硬编码返回），
 * 而这四个 kind 的对象实际由 `authoritative_business_content` 的
 * `target_groups[].object_ids` 统一携带、走同一个 `eraseDomainObjects` 端口擦除。
 * 也就是说：**workspace 对象已被擦，但没有独立的证据证明这件事**——
 * 这正是 `isGroupPlanBound('workspace_content')` 恒假的真实原因（D3b-6-0 F1 已列）。
 *
 * 现按 D3b-6-5（路径 A：补独立证据源）冻结独立定位符：
 *  - `kinds`：恰为五类，固定 canonical 顺序（顺序错乱即拒，防"重排冒充"）；
 *  - `thread_ids` / `object_ids`：本次闭包覆盖的线程与对象（空数组合法 = 已证明为空，
 *    与 cache_locators 同口径：**扫描器跑过且证明为空** ≠ 没有扫描器）；
 *  - `thread_message_counts`：每线程成员计数快照（drift 检测基线，
 *    与登记 scope_snapshot 的 `thread_message_counts` 同源）；
 *  - `unlink_instructions`：入向引用解除指令（残留对象不得再指向被删 workspace 对象，
 *    `message.thread_id` 为 required-uuid，必须随线程删除而非置空）；
 *  - `before_commitment`：由以上内容重算的承诺（顶层 superRefine 核对，
 *    防止伪造承诺与冻结内容脱钩——与 view_cache 的 hardening P0-1 同构）。
 *
 * 键必填、数组可空：计划必须显式冻结"此处无"，崩溃恢复据此执行原计划，
 * 缺键即拒绝（不得留待恢复时重新扫描得出新集合）。
 */
export const ErasureWorkspaceLocatorSchema = z
  .object({
    /** 恰为五类且固定 canonical 顺序（顺序错乱即拒） */
    kinds: z.array(z.enum(WORKSPACE_CONTENT_KINDS)).length(WORKSPACE_CONTENT_KINDS.length),
    /** 闭包覆盖的对话线程 ID（空数组 = 扫描器已运行且证明无线程） */
    thread_ids: z.array(z.string().uuid()).max(10000),
    /** 闭包覆盖的 workspace 对象 ID（线程+消息+轮次+情境，与 thread_ids 可交集） */
    object_ids: z.array(z.string().uuid()).max(10000),
    /** 每线程成员计数快照（drift 基线；键为线程 UUID，值为非负整数） */
    thread_message_counts: z.record(z.string().uuid(), z.number().int().nonnegative()),
    /** 入向引用解除指令（残留对象不得再指向被删 workspace 对象） */
    unlink_instructions: z.array(z.unknown()).max(10000),
    /** 前像承诺：**必须**由以上内容按域标签 canonical 重算得出（顶层核对） */
    before_commitment: z.string().regex(Hex64),
  })
  .strict();
export type ErasureWorkspaceLocator = z.infer<typeof ErasureWorkspaceLocatorSchema>;

/** workspace 定位符的域标签（承诺防跨用途混淆） */
export const WORKSPACE_LOCATOR_DOMAIN = 'erasure-workspace-locator/v1';

/**
 * 计算 `workspace_content` 的前像承诺（与 `computeViewCacheBeforeCommitment` 同构）。
 * canonical 输入 = `canonicalJson({domain, kinds, thread_ids, object_ids,
 * thread_message_counts, unlink_instructions})`；数组排序后序列化，保证确定性。
 */
export function computeWorkspaceBeforeCommitment(input: {
  kinds: readonly string[];
  thread_ids: readonly string[];
  object_ids: readonly string[];
  thread_message_counts: Readonly<Record<string, number>>;
  unlink_instructions: readonly unknown[];
}): string {
  const sortedKeys = Object.keys(input.thread_message_counts).sort();
  const counts: Record<string, number> = {};
  for (const k of sortedKeys) counts[k] = input.thread_message_counts[k];
  const canonical = canonicalJson({
    domain: WORKSPACE_LOCATOR_DOMAIN,
    kinds: [...input.kinds].sort(),
    thread_ids: [...input.thread_ids].sort(),
    object_ids: [...input.object_ids].sort(),
    thread_message_counts: counts,
    unlink_instructions: input.unlink_instructions,
  });
  return sha256Bytes(new TextEncoder().encode(canonical));
}

/**
 * 顶层 `workspace_locator`：恰一条、kinds 固定顺序、承诺由内容重算。
 *
 * 与 `ErasureCacheLocatorsSchema` 的 hardening 同构：承诺若可伪造，
 * 冻结内容与执行内容即脱钩（executor 只消费 object_ids/thread_ids）。
 */
export const ErasureWorkspaceLocatorsSchema = z
  .array(ErasureWorkspaceLocatorSchema)
  .length(1)
  .superRefine((v, ctx) => {
    const entry = v[0];
    if (!entry) return;
    // ① kinds 必须恰为固定 canonical 顺序（不得重排/重复/缺项）
    for (let i = 0; i < WORKSPACE_CONTENT_KINDS.length; i += 1) {
      if (entry.kinds[i] !== WORKSPACE_CONTENT_KINDS[i]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `workspace_locator.kinds 必须按固定 canonical 顺序恰含当前全部 ${WORKSPACE_CONTENT_KINDS.length} 类（第 ${i} 位应为 ${WORKSPACE_CONTENT_KINDS[i]}，实为 ${entry.kinds[i]}）`,
        });
        return;
      }
    }
    // ② 承诺必须由内容重算得出（防伪造承诺与冻结内容脱钩）
    const recomputed = computeWorkspaceBeforeCommitment({
      kinds: entry.kinds as string[],
      thread_ids: entry.thread_ids as string[],
      object_ids: entry.object_ids as string[],
      thread_message_counts: entry.thread_message_counts as Record<string, number>,
      unlink_instructions: entry.unlink_instructions as unknown[],
    });
    if (entry.before_commitment !== recomputed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'workspace_locator.before_commitment 必须由内容重算得出（不得伪造）',
      });
    }
  });
export type ErasureWorkspaceLocators = z.infer<typeof ErasureWorkspaceLocatorsSchema>;

/* ------------- 旧四类 locator 的兼容读取与运行时派生（M4 最终复验） ------------- */

/**
 * 旧四类 locator 的**严格** Schema（`bbcee1d` 及更早落盘形态）。
 *
 * 与五类版同构，但 `kinds` 恰为旧四类、固定 canonical 顺序，且
 * `before_commitment` 必须按**旧四类**重算得出——即先承认盘上原形的完整性，
 * 再谈升级。这样「追加第五类后保留旧承诺」的篡改形态会被此处拒绝，
 * 也会被五类 Schema 拒绝（承诺对不上），两条路都封死。
 */
export const LegacyErasureWorkspaceLocatorSchema = z
  .object({
    /** 恰为旧四类且固定 canonical 顺序 */
    kinds: z.array(z.enum(LEGACY_WORKSPACE_CONTENT_KINDS)).length(LEGACY_WORKSPACE_CONTENT_KINDS.length),
    thread_ids: z.array(z.string().uuid()).max(10000),
    object_ids: z.array(z.string().uuid()).max(10000),
    thread_message_counts: z.record(z.string().uuid(), z.number().int().nonnegative()),
    unlink_instructions: z.array(z.unknown()).max(10000),
    /** 前像承诺：按**旧四类**内容重算（顶层核对） */
    before_commitment: z.string().regex(Hex64),
  })
  .strict()
  .superRefine((entry, ctx) => {
    for (let i = 0; i < LEGACY_WORKSPACE_CONTENT_KINDS.length; i += 1) {
      if (entry.kinds[i] !== LEGACY_WORKSPACE_CONTENT_KINDS[i]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `legacy workspace_locator.kinds 必须按旧四类固定顺序（第 ${i} 位应为 ${LEGACY_WORKSPACE_CONTENT_KINDS[i]}，实为 ${entry.kinds[i]}）`,
        });
        return;
      }
    }
    const recomputed = computeWorkspaceBeforeCommitment({
      kinds: entry.kinds as string[],
      thread_ids: entry.thread_ids as string[],
      object_ids: entry.object_ids as string[],
      thread_message_counts: entry.thread_message_counts as Record<string, number>,
      unlink_instructions: entry.unlink_instructions as unknown[],
    });
    if (entry.before_commitment !== recomputed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'legacy workspace_locator.before_commitment 必须由旧四类内容重算得出（不得伪造）',
      });
    }
  });
export type LegacyErasureWorkspaceLocator = z.infer<typeof LegacyErasureWorkspaceLocatorSchema>;

/** 顶层旧四类 locator：恰一条、顺序与承诺按旧四类核对。 */
export const LegacyErasureWorkspaceLocatorsSchema = z
  .array(LegacyErasureWorkspaceLocatorSchema)
  .length(1)
  .superRefine((v, ctx) => {
    const entry = v[0];
    if (!entry) return;
    for (let i = 0; i < LEGACY_WORKSPACE_CONTENT_KINDS.length; i += 1) {
      if (entry.kinds[i] !== LEGACY_WORKSPACE_CONTENT_KINDS[i]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `legacy workspace_locator.kinds 必须按旧四类固定顺序（第 ${i} 位应为 ${LEGACY_WORKSPACE_CONTENT_KINDS[i]}，实为 ${entry.kinds[i]}）`,
        });
        return;
      }
    }
    const recomputed = computeWorkspaceBeforeCommitment({
      kinds: entry.kinds as string[],
      thread_ids: entry.thread_ids as string[],
      object_ids: entry.object_ids as string[],
      thread_message_counts: entry.thread_message_counts as Record<string, number>,
      unlink_instructions: entry.unlink_instructions as unknown[],
    });
    if (entry.before_commitment !== recomputed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'legacy workspace_locator.before_commitment 必须由旧四类内容重算得出（不得伪造）',
      });
    }
  });
export type LegacyErasureWorkspaceLocators = z.infer<typeof LegacyErasureWorkspaceLocatorsSchema>;

/**
 * 旧五类 locator Schema（M4 Step 4A 卡面第四部分）。
 * 与旧四类同规：`kinds` 恰为「旧四类 + source_evidence」固定顺序，且
 * `before_commitment` 必须按**这五类**重算得出——先承认盘上原形完整性，再谈升级。
 */
export const Legacy5ErasureWorkspaceLocatorSchema = z
  .object({
    /** 恰为旧五类且固定 canonical 顺序 */
    kinds: z.array(z.enum(LEGACY5_WORKSPACE_CONTENT_KINDS)).length(LEGACY5_WORKSPACE_CONTENT_KINDS.length),
    thread_ids: z.array(z.string().uuid()).max(10000),
    object_ids: z.array(z.string().uuid()).max(10000),
    thread_message_counts: z.record(z.string().uuid(), z.number().int().nonnegative()),
    unlink_instructions: z.array(z.unknown()).max(10000),
    /** 前像承诺：按**旧五类**内容重算（顶层核对） */
    before_commitment: z.string().regex(Hex64),
  })
  .strict()
  .superRefine((entry, ctx) => {
    for (let i = 0; i < LEGACY5_WORKSPACE_CONTENT_KINDS.length; i += 1) {
      if (entry.kinds[i] !== LEGACY5_WORKSPACE_CONTENT_KINDS[i]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `legacy5 workspace_locator.kinds 必须按旧五类固定顺序（第 ${i} 位应为 ${LEGACY5_WORKSPACE_CONTENT_KINDS[i]}，实为 ${entry.kinds[i]}）`,
        });
        return;
      }
    }
    const recomputed = computeWorkspaceBeforeCommitment({
      kinds: entry.kinds as string[],
      thread_ids: entry.thread_ids as string[],
      object_ids: entry.object_ids as string[],
      thread_message_counts: entry.thread_message_counts as Record<string, number>,
      unlink_instructions: entry.unlink_instructions as unknown[],
    });
    if (entry.before_commitment !== recomputed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'legacy5 workspace_locator.before_commitment 必须由旧五类内容重算得出（不得伪造）',
      });
    }
  });
export type Legacy5ErasureWorkspaceLocator = z.infer<typeof Legacy5ErasureWorkspaceLocatorSchema>;

/** 顶层旧五类 locator：恰一条。 */
export const Legacy5ErasureWorkspaceLocatorsSchema = z
  .array(Legacy5ErasureWorkspaceLocatorSchema)
  .length(1);
export type Legacy5ErasureWorkspaceLocators = z.infer<typeof Legacy5ErasureWorkspaceLocatorsSchema>;

/**
 * 持久化读取口径：**当前 canonical 八类** / **旧五类** / **旧四类** 三者之一。
 *
 * 用于 PlanBody 的恢复读取——盘上原形是哪种就按哪种解析（不预先改字段），
 * 从而 execution commitment 始终按盘上原形重算。三种形态都必须先按自身
 * 原始 kinds 重算并验证 commitment，验签通过后才允许派生运行时视图。
 */
export const PersistedWorkspaceLocatorsSchema = z.union([
  ErasureWorkspaceLocatorsSchema,
  Legacy5ErasureWorkspaceLocatorsSchema,
  LegacyErasureWorkspaceLocatorsSchema,
]);
export type PersistedWorkspaceLocators = z.infer<typeof PersistedWorkspaceLocatorsSchema>;

/**
 * 判定单个 locator 是否为「合法持久化形态」（旧四类或新五类均可）。
 * 供能力门（`isGroupPlanBound('workspace_content')`）与恢复路径复用：
 * 旧计划确实已绑定 workspace_content，不得因 kinds 少一类而判未绑定。
 */
export function isValidPersistedWorkspaceLocator(entry: unknown): boolean {
  if (ErasureWorkspaceLocatorsSchema.safeParse([entry]).success) return true;
  if (Legacy5ErasureWorkspaceLocatorsSchema.safeParse([entry]).success) return true;
  if (LegacyErasureWorkspaceLocatorsSchema.safeParse([entry]).success) return true;
  return false;
}

/**
 * 派生**仅供运行时使用**的五类 locator 视图。
 *
 * 输入是盘上持久化形态（旧四类或新五类）。旧四类先通过 legacy Schema 的
 * 完整性校验（含按旧四类重算的承诺），再派生出补齐 `source_evidence` 的
 * 五类副本，并**重算 before_commitment**——派生副本只活在运行时
 * （verifier / 收敛哨兵），**绝不写回密封计划**。
 *
 * 已是五类的条目原样返回；既非合法五类也非合法旧四类的条目原样返回，
 * 交由严格 Schema 给出真实错误（不在此处吞错）。
 */
export function deriveRuntimeWorkspaceLocators(
  list: ReadonlyArray<unknown> | null | undefined,
): Array<unknown> {
  const arr = Array.isArray(list) ? list : [];
  return arr.map((raw) => {
    // 已是合法五类：原样返回
    if (ErasureWorkspaceLocatorsSchema.safeParse([raw]).success) return raw;
    // 合法旧四类 / 旧五类：派生**当前 canonical** 运行时副本（重算承诺）。
    // kinds 取当前 WORKSPACE_CONTENT_KINDS 全集（成员集 thread_ids/object_ids 不变），
    // 使历史密封计划在运行时始终按最新 kind 清单解释，而非钉死在某一代 kind 数上。
    if (
      LegacyErasureWorkspaceLocatorsSchema.safeParse([raw]).success ||
      Legacy5ErasureWorkspaceLocatorsSchema.safeParse([raw]).success
    ) {
      const loc = raw as Record<string, unknown>;
      const kinds = [...WORKSPACE_CONTENT_KINDS] as string[];
      const thread_ids = loc.thread_ids as string[];
      const object_ids = loc.object_ids as string[];
      const thread_message_counts = loc.thread_message_counts as Record<string, number>;
      const unlink_instructions = loc.unlink_instructions as unknown[];
      return {
        ...loc,
        kinds,
        before_commitment: computeWorkspaceBeforeCommitment({
          kinds,
          thread_ids,
          object_ids,
          thread_message_counts,
          unlink_instructions,
        }),
      };
    }
    // 皆非：原样返回，交由严格 Schema 给出真实错误
    return raw;
  });
}

/**
 * M4 步 4A 知识枝条擦除级联（卡片 3.3）。
 *
 * 现有入向引用闭包只做「unlink 或 blocking」，没有「随目标一起删除引用方」的语义；
 * 但知识枝条要求：
 *  - 擦 `document` → 依赖该来源的 `knowledge_unit`（含 excerpt/source_digest）与其
 *    `knowledge_practice` 必须一并清理，不得留下可还原正文；
 *  - 擦 `action` / `reflection` → 对应 `knowledge_practice` 一并清理，
 *    `knowledge_unit` 保留为 K3；
 *  - 擦 `knowledge_unit` → 其 `knowledge_practice` 一并清理，并从集合成员数组 unlink。
 *
 * 因此在闭包计算前，把命中级联规则的对象并入擦除成员集，再走常规闭包
 * （practice 的 nullable-uuid 引用在成员集扩大后自然不必 unlink）。
 * 返回值是**新增**需要一并擦除的对象 id（不含调用方已传入的成员）。
 */
export function expandKnowledgeErasureCascade(
  all: ReadonlyArray<AnyObject>,
  memberIds: ReadonlySet<string>,
): string[] {
  const extra = new Set<string>();
  // 不动点扩散：document→unit→practice、action/reflection→practice、unit→practice
  let changed = true;
  while (changed) {
    changed = false;
    for (const obj of all) {
      const rec = obj as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id : '';
      if (!id || memberIds.has(id) || extra.has(id)) continue;
      const type = typeof rec.type === 'string' ? rec.type : '';
      let depends = false;
      if (type === 'knowledge_unit') {
        const srcs = Array.isArray(rec.source_document_ids) ? (rec.source_document_ids as unknown[]) : [];
        depends = srcs.some((s) => typeof s === 'string' && (memberIds.has(s) || extra.has(s)));
      } else if (type === 'knowledge_practice') {
        const refs = [rec.knowledge_unit_id, rec.action_id, rec.reflection_id];
        depends = refs.some((r) => typeof r === 'string' && (memberIds.has(r) || extra.has(r)));
      }
      if (depends) {
        extra.add(id);
        changed = true;
      }
    }
  }
  return [...extra];
}
