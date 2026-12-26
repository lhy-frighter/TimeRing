/**
 * 擦除请求领域命令（M3·D1；语义收口版：只登记删除意图，hardDelete 执行能力在 D3b 前不开放）。
 *
 * 多轮评审冻结的边界：
 * 1) 区分两件事——"用户请求已被听见"(request_status=recorded) 与"系统当前能否执行"
 *    (execution_availability=unavailable_until_d3b)。D1 创建后恒为 recorded + unavailable_until_d3b，
 *    表达为"擦除请求已登记；当前版本尚未执行实际擦除"，而不是"请求被阻止/擦除失败"。
 *    hardDelete=BLOCKED 描述的是**执行能力**，不否定用户已经提出的请求。
 * 2) erasure_request 属 **GovernanceRecord（治理域）**，既不是成长对象，也不是普通工作空间记录：
 *    不进成长投影/个人模型/Context Compiler，也不因清除对话工作空间而消失；导出独立 governance_records。
 * 3) 时间边界：请求冻结 requested_at / cutoff_generation / cutoff_event_seq，只覆盖该切点之前、符合
 *    scope 的数据；请求之后新产生的数据不自动纳入（D1 不支持"持续范围"）。'all' 在创建时按**当时版本**
 *    展开并固定为 expanded_target_kinds，以后矩阵新增类别不会静默扩大历史请求范围（需新请求/用户确认）。
 * 4) 事件审计信封**不是**普通擦除目标：信封顺序保留，只擦 event_content_bodies / event_derived_payloads；
 *    最小审计信封（event_id/sequence/event_type/occurred_at/已擦除标记/删除凭证引用）原则上保留。
 * 5) reason 是**可擦除内容体**：不进事件、不进永久审计信封、不进日志、不影响批准；D3b 擦除后可只留
 *    "用户曾发起请求"的最小记录。删除仍然不要求理由（reason 可空）。
 * 6) 幂等台账不无差别删除：含正文 canonical fingerprint 的普通记录必须删；防重复执行所需的最小
 *    tombstone（erasure_request_id/随机删除凭证/首次处理结果/policy_version）可保留且不可用于恢复内容。
 */
import { z } from 'zod';
import { AnyObjectSchema, ErasureScopeSnapshotSchema, type AnyObject } from './objects';
import { createEvent, LedgerEventSchema, type LedgerEvent } from './events';
import { StorageError } from '../storage/errors';

export interface BuiltErasureCommand {
  objects: AnyObject[];
  events: LedgerEvent[];
}

/** 擦除策略版本（D3b 真实擦除链路据此回溯口径） */
export const ERASURE_POLICY_VERSION = 'gp-erasure-v1';
/** 全域擦除覆盖矩阵版本（矩阵分组/类别变化时升版，历史请求固定在创建时版本） */
export const ERASURE_MATRIX_VERSION = 'gp-erasure-matrix-v1';

/**
 * D1 阶段执行能力未开放说明（常量，UI/日志统一引用；描述"尚未执行"而非"阻止/失败"）。
 * 开放顺序：D2 迁移与备份治理 → D3a 事件双体 → D3b 全域擦除+备份过滤+恢复不复活全部验收。
 */
export const EXECUTION_UNAVAILABLE_NOTE =
  '擦除请求已登记；当前版本尚未执行实际擦除，将在迁移、事件双体与全域擦除链路（D2/D3a/D3b）验收后执行';

/**
 * D3b-0 执行能力说明（按 scope/库形态分流，UI/日志统一引用）。
 * 未激活库：只登记，执行需先完成 D2 迁移与事件三层激活（Q4），不造 legacy 第二实现。
 */
export const EXECUTION_REQUIRES_TRIPLE_NOTE =
  '擦除请求已登记；当前数据库尚未进入三层权威态（triple_authoritative），需先完成迁移与事件三层激活后才能执行';
/** time_range 请求：v1 只登记不执行，真实按时间区间擦除留待 policy v2（Q3）。 */
export const EXECUTION_TIME_RANGE_POLICY_V2_NOTE =
  '按时间区间擦除请求已登记；该能力将在擦除策略 v2 开放，当前版本只登记不执行';

/**
 * D3b-5 ready 说明（triple 权威库且现场空闲时，请求可执行；hardening-8 P0-2）。
 * 登记即 ready 与"激活后一次性升级历史请求"共用同一常量，避免两处文案漂移。
 */
export const EXECUTION_READY_NOTE =
  '本地数据已完成迁移与激活，可以执行；执行前仍会先展示完整预览并要求确认（不是一键立即删除）';

/**
 * 全域擦除覆盖矩阵（原"八处擦除"正名；"八处"仅作历史名称，验收以版本化矩阵为准，不声称始终八项）。
 * 按域分组；每新增一处可残留用户数据的位置，都要加进对应分组并在 D3b 验证。
 */
export const ERASURE_TARGET_GROUPS: Record<string, { label: string; kinds: string[] }> = {
  authoritative_business_content: {
    label: '权威业务内容',
    kinds: ['growth_object', 'content_body'],
  },
  workspace_content: {
    label: '工作空间内容（对话/情境/知识枝条及其引用链）',
    kinds: [
      'conversation_thread',
      'message',
      'conversation_turn',
      'context_input',
      'source_evidence',
      'knowledge_unit',
      'knowledge_collection',
      'knowledge_practice',
    ],
  },
  drafts_and_temp: {
    label: '草稿与临时状态',
    // W4：临时工作台会话（growth-data/workbench-sessions.json）纳入本组；
    // 硬删除清空临时实例文件内容，子集按会话引用归属。
    // P2-2：长期场景实例与运行摘要（growth-data/scene-instances.json）纳入本组；
    // 实例无 TTL，子集按资料授权/成果引用归属，删实例连带删其运行摘要。
    kinds: ['draft', 'workbench_session', 'scene_instance'],
  },
  event_content: {
    label: '事件内容体（信封顺序保留）',
    kinds: ['event_content_bodies', 'event_derived_payloads'],
  },
  derived_index_and_cache: {
    label: '派生索引与缓存',
    kinds: ['derived_index', 'export_cache'],
  },
  backup_and_recovery: {
    label: '备份与恢复点（含历史 gp:backup-* 明文、临时/恢复文件）',
    kinds: ['backup'],
  },
  external_residue: {
    label: '外部技能与连接器残留',
    kinds: ['external_residue'],
  },
  idempotency_and_execution_ledger: {
    label: '幂等与执行台账（最小 tombstone 保留，见 IDEMPOTENCY_LEDGER_RETENTION）',
    kinds: ['idempotency_ledger'],
  },
  governance_erasable_content: {
    label: '治理记录中的可擦除内容体（最小审计信封保留）',
    kinds: ['governance_record'],
  },
};

/** 扁平化的全部擦除目标类别（矩阵 v1），'all' 即按此展开 */
export const ERASURE_TARGET_KINDS = Object.values(ERASURE_TARGET_GROUPS).flatMap((g) => g.kinds);

/**
 * v0.2.1 扩展擦除位置的 kind（与 erasure-closure.ts 的 EXTENDED_ERASURE_LOCATIONS 同源）。
 * D3b-6-3：此处**本地定义**而非 import，避免 domain-erasure ↔ erasure-closure
 * 循环依赖（erasure-closure 已 import 本文件的 ERASURE_MATRIX_VERSION）。
 * 若 EXTENDED_ERASURE_LOCATIONS 变更，必须同步此处——两侧由
 * `scripts/verify-m3-d3b.cjs` 的 K 段一致性断言看守。
 */
export const EXTENDED_ERASURE_COVERAGE_KINDS: string[] = [
  'proposal_records',
  'reminders',
  'alignment_stubs',
  'erasure_plan_evidence',
  'activation_archives',
  'quarantine',
  'view_cache',
  'export_cache',
];
export const ErasureTargetKindEnum = z.enum(
  [...ERASURE_TARGET_KINDS, 'all'] as unknown as [string, ...string[]],
);
export type ErasureTargetKind = z.infer<typeof ErasureTargetKindEnum>;

/** 'all' 展开为矩阵当前全部类别（创建时固定；去重保序） */
export const ERASURE_ALL_COVERAGE: string[] = [...ERASURE_TARGET_KINDS];

/** 擦除后仍原则上保留的最小审计信封字段（不得含正文/正文哈希/敏感 subject_ref/可反推 payload） */
export const RETAINED_AUDIT_ENVELOPE_FIELDS = [
  'event_id',
  'sequence',
  'event_type',
  'occurred_at',
  'erased_marker',
  'tombstone_ref',
] as const;

/** 幂等台账擦除纪律：含正文的必须删，防重复的最小 tombstone 可留且不可恢复内容 */
export const IDEMPOTENCY_LEDGER_RETENTION = {
  mustDelete: [
    '含正文的 canonical fingerprint',
    '可关联私人内容的请求参数',
    '已擦除对象的内容校验信息',
  ],
  minimalKeep: ['erasure_request_id', '随机删除凭证/HMAC', '首次处理结果', '防重复 tombstone', 'policy_version'],
} as const;

/** 请求作用范围形态 */
export const ErasureScopeKindEnum = z.enum([
  'single_object', // 删某一个对象（subject_ref = <type>:<uuid>）
  'conversation_thread', // 删整条对话及其消息/轮次/该线程情境
  'global', // 全局范围（如清空全部成长内容 / 全部工作空间记录）
  'time_range', // 按时间范围（D3b 才支持真实执行，D1 仅登记）
]);
export type ErasureScopeKind = z.infer<typeof ErasureScopeKindEnum>;

/**
 * 请求生命周期（描述"用户请求"的状态，区别于系统执行能力）。
 * D1 的 buildRequestErasure 永远只产出 'recorded'；其余状态由 D3b 擦除协调器推进。
 */
export const ErasureRequestStatusEnum = z.enum([
  'recorded', // 已成功登记（D1 唯一产出）
  'withdrawn', // 用户撤回请求
  'processing', // D3b：执行中
  'completed', // D3b：全部目标处理完成且回执已签发
  'partially_completed', // D3b：部分完成（只出部分完成报告，不伪造成功）
  'failed', // D3b：失败
]);
export type ErasureRequestStatus = z.infer<typeof ErasureRequestStatusEnum>;

/**
 * 系统执行能力（D3b-0 细化；旧值 unavailable_until_d3b 保留以兼容自用库历史请求）：
 * - unavailable_until_d3b：D1 历史值；
 * - requires_migration_and_activation：库尚未 triple_authoritative，只登记不执行（Q4）；
 * - time_range_policy_v2_unavailable：time_range 请求 policy v2 前只登记不执行（Q3）；
 * - ready：triple 权威库且策略允许，可由 D3b 协调器覆盖为可执行。
 */
export const ExecutionAvailabilityEnum = z.enum([
  'unavailable_until_d3b',
  'requires_migration_and_activation',
  'time_range_policy_v2_unavailable',
  'ready',
  'available',
]);
export type ExecutionAvailability = z.infer<typeof ExecutionAvailabilityEnum>;

const cutoff = z.number().int().nonnegative().nullable().optional();

/**
 * cutoff 排他边界语义（final-invariant-fix 冻结，D3b 必须照此实现）：
 * - 事件在擦除范围内 ⇔ ledger_seq < cutoff_event_seq（严格小于，排他上界）；
 * - 世代在范围内 ⇔ generation < cutoff_generation（同为排他上界）；
 * - 两个切点取值不同（封板修正 off-by-one，方案 A）：
 *   · cutoff_event_seq = getLedgerHead().next_event_seq（"下一条新事件将拿到的序号"）；
 *   · cutoff_generation = getLedgerHead().generation + 1（传入的 generation 是请求前最后一个
 *     已存在世代，必须落在范围内；请求自身提交后世代才推进到 generation+1=cutoff，恰好被排除）；
 * - 因此擦除请求自身及其后新事件/新世代都不在范围内，禁止 D3b 用 <= 把请求事件纳入；
 * - 字段名保留 cutoff_event_seq（兼容已登记请求），语义等同 cutoff_event_seq_exclusive。
 */
export const ERASURE_CUTOFF_IS_EXCLUSIVE = true;

/**
 * 由权威账本头一次性冻结两个排他切点（主进程与测试共用，禁止各自手算）。
 * 带非负整数与安全整数上限保护；任何一项不合法直接 fail-closed。
 */
export function buildErasureCutoffs(ledgerHead: {
  next_event_seq: number;
  generation: number;
}): { cutoff_event_seq: number; cutoff_generation: number } {
  const { next_event_seq: nextSeq, generation } = ledgerHead;
  if (!Number.isInteger(nextSeq) || nextSeq < 0) {
    throw new StorageError('ERR_INVALID_STATE', '账本头 next_event_seq 必须是非负整数');
  }
  if (!Number.isInteger(generation) || generation < 0) {
    throw new StorageError('ERR_INVALID_STATE', '账本头 generation 必须是非负整数');
  }
  if (generation >= Number.MAX_SAFE_INTEGER) {
    throw new StorageError('ERR_INVALID_STATE', 'generation 已达安全整数上限，无法冻结排他世代切点（+1 会溢出）');
  }
  return { cutoff_event_seq: nextSeq, cutoff_generation: generation + 1 };
}

export const RequestErasureInputSchema = z
  .object({
    /** 目标描述符：single_object=`<type>:<uuid>`；conversation_thread=`conversation_thread:<uuid>`；global=`all-growth`/`all-workspace` */
    subject_ref: z.string().min(1).max(200),
    /** 可选显式请求 ID（合法 UUID）；不传则随机生成。用于确定性/重放场景 */
    request_id: z.string().uuid().nullable().optional(),
    scope_kind: ErasureScopeKindEnum,
    /** 本次请求覆盖的类别（至少一类）；'all' 表示请求全量擦除（创建时按当前矩阵展开固定） */
    target_kinds: z.array(ErasureTargetKindEnum).min(1).max(32),
    /** 用户可写、也可留空——删除不要求解释；属可擦除内容体，不进事件/日志/永久信封 */
    reason: z.string().max(500).nullable().optional(),
    /** 是否要求不可恢复物理擦除（区别于可恢复软删/重置）；D1 不执行，只随请求冻结 */
    hard_delete: z.boolean().optional(),
    /**
     * 世代切点（由可信主进程经 buildErasureCutoffs 从权威账本头冻结；排他上界：
     * 只覆盖 generation < cutoff_generation 的数据，取值=登记时 generation+1）。
     * final-invariant-fix：严格小于语义见 ERASURE_CUTOFF_IS_EXCLUSIVE，D3b 不得用 <=。
     */
    cutoff_generation: cutoff,
    /**
     * 事件切点（由可信主进程经 buildErasureCutoffs 从权威账本头冻结；排他上界：
     * 只覆盖 ledger_seq < cutoff_event_seq 的事件，取值=getLedgerHead().next_event_seq，
     * 覆盖内联事件 + 三层导入存根，禁止用 getAllEvents().length 推断）。
     */
    cutoff_event_seq: cutoff,
    /**
     * 登记时刻冻结的 scope 成员快照（由可信主进程经 buildErasureScopeSnapshot 从当前态采集；
     * drift 检测唯一权威基线）。time_range 为 null；renderer 不得自带，主进程注入并复验。
     */
    scope_snapshot: ErasureScopeSnapshotSchema.nullable().optional(),
  })
  .strict();
export type RequestErasureInput = z.infer<typeof RequestErasureInputSchema>;

/**
 * 把 target_kinds 展开为矩阵覆盖类别。
 * `'all'` → 当前矩阵全部类别（v1 的 ERASURE_TARGET_KINDS + v0.2.1 扩展位置
 * EXTENDED_ERASURE_LOCATIONS 的 kind），去重保序。
 *
 * D3b-6-3 修复：此前 `'all'` 只展开 v1 的 20 类，缺 8 个扩展 kind
 * （proposal_records / reminders / alignment_stubs / erasure_plan_evidence /
 * activation_archives / quarantine / view_cache / export_cache）。而
 * `diffErasureCoverageMatrix({hardDelete:true})` 要求全部扩展组 ⇒ 任何 hard
 * 请求恒 `requiresReconfirm` ⇒ UI 确认按钮永不渲染 ⇒ hard 产品链不可达
 * （D3b-6-3 M 场景实测 blocked）。两侧口径必须同源。
 */
export function expandErasureCoverage(targetKinds: readonly string[]): string[] {
  if (targetKinds.includes('all')) {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const k of [...ERASURE_ALL_COVERAGE, ...EXTENDED_ERASURE_COVERAGE_KINDS]) {
      if (!seen.has(k)) { seen.add(k); out.push(k); }
    }
    return out;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of targetKinds) {
    if (!seen.has(k)) { seen.add(k); out.push(k); }
  }
  return out;
}

/**
 * renderer 可调用：登记一条擦除请求。
 * 纯构造、不落盘、不删任何数据、不产生擦除回执；request_status 恒 recorded。
 * execution_availability 按 scope 分流（D3b-0）：
 * - time_range → time_range_policy_v2_unavailable（policy v2 前只登记不执行，Q3）；
 * - 其余 scope → requires_migration_and_activation（库未 triple_authoritative，Q4）；
 * 真正 'ready' 只能由 D3b 协调器在 triple 权威库覆盖，工厂不直接产出 ready。
 */
export function buildRequestErasure(rawInput: unknown): BuiltErasureCommand {
  const input = RequestErasureInputSchema.parse(rawInput ?? {});
  const strictSubjectRefRe =
    /^[a-z_]+:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
  if (
    (input.scope_kind === 'single_object' || input.scope_kind === 'conversation_thread') &&
    !strictSubjectRefRe.test(input.subject_ref)
  ) {
    throw new StorageError(
      'ERR_ERASURE_SCOPE_INVALID',
      'subject_ref 应为 <type>:<严格 UUID>，拒绝伪 UUID/36 个连字符',
    );
  }
  const now = new Date().toISOString();
  // 创建时按当前矩阵版本展开并固定，未来新增类别不回溯扩大本请求
  const expanded = expandErasureCoverage(input.target_kinds);
  const isTimeRange = input.scope_kind === 'time_range';
  const availability = isTimeRange
    ? ('time_range_policy_v2_unavailable' as const)
    : ('requires_migration_and_activation' as const);
  const availabilityNote = isTimeRange
    ? EXECUTION_TIME_RANGE_POLICY_V2_NOTE
    : EXECUTION_REQUIRES_TRIPLE_NOTE;

  const record = {
    id: input.request_id ?? crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: 'user' as const,
    confidence: null,
    tags: [] as string[],
    type: 'erasure_request' as const,
    // 通用对象生命周期保持 active；请求状态机走 request_status
    status: 'active' as const,
    subject_ref: input.subject_ref,
    scope_kind: input.scope_kind,
    target_kinds: input.target_kinds,
    expanded_target_kinds: expanded,
    coverage_matrix_version: ERASURE_MATRIX_VERSION,
    target_policy_version: ERASURE_POLICY_VERSION,
    // 请求状态 vs 执行能力（两件事）
    request_status: 'recorded' as const,
    execution_availability: availability,
    execution_note: availabilityNote,
    // D3b-2 执行版本/计划承诺：登记恒为 0/null，prepare 成功后才由协调器 CAS 推进
    execution_version: 0,
    execution_plan_commitment: null,
    // 时间边界（切点之前才在范围内；之后新数据不自动纳入）
    requested_at: now,
    cutoff_generation: input.cutoff_generation ?? null,
    cutoff_event_seq: input.cutoff_event_seq ?? null,
    // 登记时刻冻结的 scope 成员快照（drift 基线）；time_range 为 null
    scope_snapshot: input.scope_snapshot ?? null,
    // reason 是可擦除内容体
    reason: input.reason ?? null,
    reason_storage: 'erasable_body' as const,
    hard_delete: input.hard_delete ?? true,
    withdrawn_at: null,
    completed_at: null,
    receipt_ref: null,
  };
  const obj = AnyObjectSchema.parse(record);

  // 事件只留元数据：不含 reason、不含任何待删正文
  const ev = LedgerEventSchema.parse(
    createEvent('created', record.id, 'erasure_request', 'user', 'user', {
      request_status: 'recorded',
      execution_availability: availability,
      hard_delete: record.hard_delete,
      scope_kind: record.scope_kind,
      subject_ref: record.subject_ref,
      target_kinds: record.target_kinds,
      expanded_target_kinds: expanded,
      coverage_matrix_version: ERASURE_MATRIX_VERSION,
      target_policy_version: ERASURE_POLICY_VERSION,
      cutoff_generation: record.cutoff_generation,
      cutoff_event_seq: record.cutoff_event_seq,
      // 登记即版本 0；execution_plan_commitment 登记为 null，不进 created 事件
      execution_version: 0,
    }),
  );

  return { objects: [obj], events: [ev] };
}

/**
 * D3b-5 hardening-8 P0-2：把"激活前登记、随 B 路由 shadow promotion 进入 triple 库"
 * 的历史请求一次性升级为 ready（设计 Q4「先登记后激活」路径）。
 *
 * 背景：工厂恒产 requires_migration_and_activation；「登记即 ready」只覆盖先激活后登记。
 * 未激活库登记的请求随迁移进入 triple 库后此前没有任何升级点，而 coordinator prepare 硬要求
 * ready，导致它们永久不可执行。本纯函数只对**严格资格**的请求产出升级制品，否则返回 null：
 *  - type=erasure_request、request_status=recorded；
 *  - execution_availability=requires_migration_and_activation（已是 ready/其他态一律不动）；
 *  - scope_kind 非 time_range（policy v2 前恒不升级）；
 *  - execution_version=0 且 execution_plan_commitment=null（未 prepare，绝不碰在途请求）。
 * 调用方（主进程启动）还必须在**外层**确认库已 triple、维护门 idle、无 processing/completed/
 * withdrawn；本函数不读库，只负责对象/事件制品的严格构造。
 *
 * 产出：更新后的对象（execution_availability=ready + ready 说明 + updated_at）。
 *
 * 不产出事件：erasure_request 不存在合法的通用 'updated' 负载形态（见
 * event-payload-schemas.updatedSchemaFor 与 erasure-status 立法），维护期状态推进只走
 * 持票 updateErasureRequestStatus 的原生治理事件。启动可用性升级不是维护转移、没有
 * 预分配事件，故与 set_recovery/clear_recovery 同为“无事件的请求当前态更新”：
 * 调用方经 commitDomain 只提交 updateObjects（generation+1、seq+0），绝不 appendEvents。
 */
export function buildErasureAvailabilityPromotion(
  existing: unknown,
  nowIso?: string,
): BuiltErasureCommand | null {
  if (!existing || typeof existing !== 'object') return null;
  const cur = existing as Record<string, unknown>;
  const eligible =
    cur.type === 'erasure_request' &&
    cur.request_status === 'recorded' &&
    cur.execution_availability === 'requires_migration_and_activation' &&
    cur.scope_kind !== 'time_range' &&
    cur.execution_version === 0 &&
    (cur.execution_plan_commitment === null || cur.execution_plan_commitment === undefined);
  if (!eligible) return null;

  const now = nowIso ?? new Date().toISOString();
  const updated = AnyObjectSchema.parse({
    ...cur,
    execution_availability: 'ready',
    execution_note: EXECUTION_READY_NOTE,
    updated_at: now,
  });

  // 无事件：erasure_request 无合法 updated 负载；启动升级是请求当前态修复，
  // 由主进程经 commitDomain({ updateObjects: [updated] }) 落盘（不分配 seq）。
  return { objects: [updated], events: [] };
}
