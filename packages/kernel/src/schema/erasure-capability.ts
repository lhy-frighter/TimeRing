/**
 * D3b 擦除协调器的进程内能力票据（设计 v0.2.1 收口⑦、Q2；D3b-2 v0.2.2 §5.1 三层票据）。
 *
 * 普通 {request_id, phase, nonce} 对象不构成能力——主进程其它模块可自行构造。
 * 这里采用**进程内不可序列化的对象身份票据**：
 * - token 是一个冻结的空对象，仅以引用相等（WeakMap 命中）作为有效凭证；
 * - 权威登记保存在协调器私有的 WeakMap 中，token 自身无可枚举权威字段；
 * - JSON.stringify(token) === '{}'，structuredClone/跨进程/IPC 传递得到的新对象不在 WeakMap，
 *   同形伪造对象一律 verify=false；
 * - 票据绑定三层证据（§5.1）：
 *   L0：requestId + phase + 允许端口集合 + 签发时刻（registry 自身核对）；
 *   L1：planBodyCommitment（活动槽字节承诺，64hex）+ activeSlot（'a'|'b'），由 journal CAS 核对；
 *   L2：executionPlanCommitment（完整执行计划承诺，64hex）+ executionVersion（非负整数），
 *       由存储端口按请求核对（状态端口另核 expected 版本、redaction 批次核冻结 redaction_id）；
 * - verify 的期望字段采用“提供即严格相等”：存储侧持维护绑定上下文调用，副本/跨 request/跨
 *   phase/跨 port/错 L1/错 L2/旧版本全部 false；
 * - 票据绝不进入文件、日志、IPC、preload、renderer；重启后先验证 journal/PlanBody 再重新签发。
 *
 * D3b-0 提供纯内存登记/校验；D3b-2 步骤 2 完成 L1/L2 分层与维护态绑定接线。
 */

import { z } from 'zod';
import { StorageError } from '../storage/errors';
import type { ErasurePlanStage } from './erasure-journal';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 协调器各阶段允许调用的存储/协调端口（封闭枚举，新增端口必须显式登记） */
export const ErasureCapabilityPortEnum = [
  'eraseDomainObjects', // D3b-1 业务对象删除/引用解除
  'redactEventTriples', // 三层内容体/关联体擦除
  'markCommandErased', // 命令幂等台账墓碑化
  'clearCachesAndDerivatives', // 缓存/派生索引清理
  'updateErasureRequest', // ErasureRequest 状态推进（持票 + expected 版本 CAS）
  'batchRevokeBackups', // D3b-3 备份批量吊销
  'settleLegacyArchives', // 归档双 DEK 吊销/重密封
  'cleanQuarantine', // quarantine 清理
  'selfCleanGovernanceEvents', // 请求自身事件治理自清理
  'sealEvidenceAndIssueReceipt', // D3b-4 EvidenceBody 密封 + 回执签发
  'writeErasureJournal', // 擦除 journal/PlanBody 写入与收敛
  'blockBusinessWritesAndEgress', // 维护期业务写/数据外发封锁
] as const;
export type ErasureCapabilityPort = (typeof ErasureCapabilityPortEnum)[number];

export const ErasureCapabilityPhaseEnum = ['prepared', 'committing', 'committed'] as const;
export type ErasureCapabilityPhase = (typeof ErasureCapabilityPhaseEnum)[number];

/**
 * D3b-2 hardening-2 P0-1：唯一封闭的 **阶段(stage) → port** 允许表（v0.2.2 §5.3）。
 * 新增阶段端口必须在此显式登记；票据签发原语保持通用，但存储能力门必须按本表执行，
 * 任何 stage × port 组合不在表中即 ERR_ERASURE_CAPABILITY（不允许“票据带了就放行”）。
 * committing 内阶段 2/3/4/5 端口严格隔离，不再同时开放。
 *
 * 注：阶段 2 的 growth-drafts 草稿清理由主进程 erasure-drafts 持票直接执行，
 * 不经 storage clearCachesAndDerivatives 端口；该端口只在阶段 5 开放（复签卡裁决）。
 * committed 六阶段（备份/归档/quarantine/治理自清理/Receipt/journal 收敛）在本片
 * 只登记：绑定与 advance 均不允许进入 committed（D3b-3/4 片才启用）。
 */
export const ERASURE_STAGE_ALLOWED_PORTS: Readonly<
  Record<ErasurePlanStage, readonly ErasureCapabilityPort[]>
> = {
  plan_committed: ['writeErasureJournal', 'updateErasureRequest', 'blockBusinessWritesAndEgress'],
  business_erased: ['eraseDomainObjects', 'updateErasureRequest', 'writeErasureJournal'],
  events_redacted: ['redactEventTriples', 'updateErasureRequest', 'writeErasureJournal'],
  commands_tombstoned: ['markCommandErased', 'updateErasureRequest', 'writeErasureJournal'],
  caches_and_derivatives_cleared: [
    'clearCachesAndDerivatives',
    'updateErasureRequest',
    'writeErasureJournal',
  ],
  backups_settled: ['batchRevokeBackups', 'writeErasureJournal'],
  archives_settled: ['settleLegacyArchives', 'writeErasureJournal'],
  quarantine_cleaned: ['cleanQuarantine', 'writeErasureJournal'],
  governance_self_cleaned: ['selfCleanGovernanceEvents', 'writeErasureJournal'],
  // D3b-4：收口阶段需要请求状态推进（complete_with_receipt / fail_terminal /
  // recovery 子态），否则 completed 请求无法落盘、committed 后重验失败也无法标
  // recovery_required（设计 §6.3 恢复矩阵）。故与前面各阶段一致放行状态端口。
  evidence_and_receipt_committed: [
    'sealEvidenceAndIssueReceipt',
    'updateErasureRequest',
    'writeErasureJournal',
  ],
  journal_committed: ['updateErasureRequest', 'writeErasureJournal'],
};

/** phase → 归属阶段集合（阶段必须与 phase 归属一致，否则绑定/推进 fail-closed） */
export const ERASURE_STAGE_BY_PHASE: Readonly<
  Record<ErasureCapabilityPhase, readonly ErasurePlanStage[]>
> = {
  prepared: ['plan_committed'],
  committing: [
    'business_erased',
    'events_redacted',
    'commands_tombstoned',
    'caches_and_derivatives_cleared',
  ],
  committed: [
    'backups_settled',
    'archives_settled',
    'quarantine_cleaned',
    'governance_self_cleaned',
    'evidence_and_receipt_committed',
    'journal_committed',
  ],
};

/** 阶段是否归属给定 phase */
export function stageMatchesPhase(phase: ErasureCapabilityPhase, stage: ErasurePlanStage): boolean {
  return ERASURE_STAGE_BY_PHASE[phase].includes(stage);
}

/** 唯一权威判定：某端口是否允许在给定阶段调用（存储能力门与协调器共用，禁止各写一份） */
export function isPortAllowedInStage(stage: ErasurePlanStage, port: ErasureCapabilityPort): boolean {
  return ERASURE_STAGE_ALLOWED_PORTS[stage].includes(port);
}

function derivePhasePorts(phase: ErasureCapabilityPhase): ErasureCapabilityPort[] {
  const out: ErasureCapabilityPort[] = [];
  for (const stage of ERASURE_STAGE_BY_PHASE[phase]) {
    for (const p of ERASURE_STAGE_ALLOWED_PORTS[stage]) {
      if (!out.includes(p)) out.push(p);
    }
  }
  return out;
}

/**
 * phase → port 粗粒度并集（阶段表的派生物，仅保留给纯票据校验与诊断；
 * 存储能力门以 ERASURE_STAGE_ALLOWED_PORTS 为准）。
 * hardening-2 P0-2：备份吊销/归档重密封/quarantine/治理自清理四端口归位 committed，
 * committing 不再放行。
 */
export const ERASURE_PHASE_ALLOWED_PORTS: Readonly<
  Record<ErasureCapabilityPhase, readonly ErasureCapabilityPort[]>
> = {
  prepared: derivePhasePorts('prepared'),
  committing: derivePhasePorts('committing'),
  committed: derivePhasePorts('committed'),
};

/** phase 粗粒度判定（阶段表的派生并集；存储门使用 isPortAllowedInStage） */
export function isPortAllowedInPhase(
  phase: ErasureCapabilityPhase,
  port: ErasureCapabilityPort,
): boolean {
  return ERASURE_PHASE_ALLOWED_PORTS[phase].includes(port);
}

const HEX64_RE = /^[0-9a-f]{64}$/;

interface CapabilityRecord {
  requestId: string;
  phase: ErasureCapabilityPhase;
  ports: ReadonlySet<ErasureCapabilityPort>;
  issuedAt: string;
  // L1（journal CAS 层；未携带维护计划的早期/测试票据为 null）
  planBodyCommitment: string | null;
  activeSlot: 'a' | 'b' | null;
  // L2（执行计划层）
  executionPlanCommitment: string | null;
  executionVersion: number | null;
}

/** 不透明票据类型：对外不暴露任何权威字段 */
export interface ErasureCapabilityToken {
  readonly __erasureCapabilityBrand: unique symbol;
}

export interface IssueCapabilityInput {
  requestId: string;
  phase: ErasureCapabilityPhase;
  ports: readonly ErasureCapabilityPort[];
  now?: () => string;
  // L1/L2 为可选输入：维护态票据由协调器按 journal/PlanBody 携带；不提供时记录为 null，
  // 存储侧在维护绑定下会要求票据必须给出与绑定一致的非空 L1/L2（verify 期望不匹配即拒）。
  planBodyCommitment?: string | null;
  activeSlot?: 'a' | 'b' | null;
  executionPlanCommitment?: string | null;
  executionVersion?: number | null;
}

export interface VerifyCapabilityInput {
  requestId: string;
  phase: ErasureCapabilityPhase;
  port: ErasureCapabilityPort;
  /** L1 期望（维护绑定下由存储侧传入；提供即必须与票据记录严格相等） */
  expectPlanBodyCommitment?: string;
  expectActiveSlot?: 'a' | 'b';
  /** L2 期望 */
  expectExecutionPlanCommitment?: string;
  expectExecutionVersion?: number;
}

/**
 * D3b-2 §5.2：维护态绑定上下文。存储端绑定后：
 *  - 一切普通业务持久化端口拒绝（ERR_ERASURE_IN_PROGRESS，读端口不封锁）；
 *  - 持票端口按本上下文核对 requestId/phase/port 与 L1/L2，任一不符 ERR_ERASURE_CAPABILITY。
 * 仅存在于进程内，不持久化、不进 IPC/preload/renderer；重启后先 bootstrap 再重新绑定。
 */
/** 冻结事件身份授权批次：redaction_id 与该批次审计事件 ID 切片逐字对齐 */
export interface ErasureFrozenRedactionBatch {
  redaction_id: string;
  audit_event_ids: readonly string[];
}

/**
 * D3b-2 hardening-2 P0-3：维护绑定携带的冻结事件身份授权声明。
 * 来自 PlanBody preallocated_events 与冻结 redaction 批次；存储端把请求参数
 * 与本声明逐字比较——持合法端口票据但传任意 UUID 一律 ERR_ERASURE_CAPABILITY。
 * set_recovery/clear_recovery 不产生治理事件（请求当前态更新），故无对应授权 ID。
 */
export interface ErasureFrozenEventAuthority {
  request_processing_event_id: string;
  abort_recorded_event_id: string;
  abort_withdrawn_event_id: string;
  business_audit_event_id: string;
  /** D3b-4：完成收口预分配事件 ID（preallocated_events.request_completed_event_id） */
  request_completed_event_id: string;
  /** D3b-4：失败终止预分配事件 ID（preallocated_events.request_failed_event_id） */
  request_failed_event_id: string;
  /** D3b-4：治理自清理事件 ID（= PlanBody.governance_self_cleanup_event_ids 冻结切片） */
  governance_self_cleanup_event_ids: readonly string[];
  redaction_batches: readonly ErasureFrozenRedactionBatch[];
}

const AuthorityUuidSchema = z.string().uuid();
export const ErasureFrozenEventAuthoritySchema = z
  .object({
    request_processing_event_id: AuthorityUuidSchema,
    abort_recorded_event_id: AuthorityUuidSchema,
    abort_withdrawn_event_id: AuthorityUuidSchema,
    business_audit_event_id: AuthorityUuidSchema,
    request_completed_event_id: AuthorityUuidSchema,
    request_failed_event_id: AuthorityUuidSchema,
    governance_self_cleanup_event_ids: z.array(AuthorityUuidSchema).max(10000),
    redaction_batches: z
      .array(
        z
          .object({
            redaction_id: AuthorityUuidSchema,
            audit_event_ids: z.array(AuthorityUuidSchema).max(100000),
          })
          .strict(),
      )
      .max(10000),
  })
  .strict();

export interface ErasureMaintenanceBinding {
  requestId: string;
  phase: ErasureCapabilityPhase;
  /** 当前开放阶段（必须与 phase 归属一致；存储门按阶段表核对端口） */
  currentStage: ErasurePlanStage;
  /** L1：活动 PlanBody 槽字节承诺 */
  planBodyCommitment: string;
  /** L1：当前活动槽 */
  activeSlot: 'a' | 'b';
  /** L2：完整冻结执行计划承诺 */
  executionPlanCommitment: string;
  /** L2：请求当前 execution_version */
  executionVersion: number;
  /** 冻结事件身份授权声明（bind 后不可变，advance 不得替换） */
  authority: ErasureFrozenEventAuthority;
}

/**
 * D3b-2 hardening-2：维护锁租约。进程内不可序列化的对象身份凭证（与能力票据同构：
 * 冻结空原型对象 + 不可枚举 toJSON），bind 时签发，advance/unbind 必须逐字持同一引用；
 * 不进入文件、日志、IPC、preload、renderer，重启后先 bootstrap 再重新绑定签发。
 */
export interface ErasureMaintenanceLease {
  readonly __erasureMaintenanceLeaseBrand: unique symbol;
}

/** 签发维护锁租约（空原型冻结对象，structuredClone/IPC 副本引用不等，天然不可伪造） */
export function createErasureMaintenanceLease(): ErasureMaintenanceLease {
  const lease = Object.create(null) as object;
  Object.defineProperty(lease, 'toJSON', {
    value: () => ({}),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  Object.freeze(lease);
  return lease as unknown as ErasureMaintenanceLease;
}

/** advanceErasureMaintenance 允许变更的字段补丁（requestId/authority 永不可变） */
export interface ErasureMaintenanceAdvance {
  phase?: ErasureCapabilityPhase;
  currentStage?: ErasurePlanStage;
  planBodyCommitment?: string;
  activeSlot?: 'a' | 'b';
  executionPlanCommitment?: string;
  executionVersion?: number;
}

/**
 * 绑定形状严格校验（存储 bind 入口调用，零 IO）：requestId UUID、phase/stage 归属一致、
 * L1/L2 成对合法、授权声明 strict + 全 UUID；步骤 2 不允许绑定 committed（D3b-3/4 启用）。
 */
export function assertMaintenanceBindingShape(binding: ErasureMaintenanceBinding): void {
  if (!binding || typeof binding !== 'object') {
    throw new StorageError('ERR_ERASURE_CAPABILITY', '维护绑定必须是对象');
  }
  if (!UUID_RE.test(binding.requestId)) {
    throw new StorageError('ERR_ERASURE_CAPABILITY', '维护绑定 requestId 必须是合法 UUID');
  }
  if (!ErasureCapabilityPhaseEnum.includes(binding.phase)) {
    throw new StorageError('ERR_ERASURE_CAPABILITY', '维护绑定 phase 非法');
  }
  if (!binding.currentStage || !stageMatchesPhase(binding.phase, binding.currentStage)) {
    throw new StorageError(
      'ERR_ERASURE_CAPABILITY',
      `维护阶段 ${binding.currentStage} 不属于 phase ${binding.phase}`,
    );
  }
  // D3b-4：committed 期的 bind 合法——重启后协调器必须能凭 journal+PlanBody 重新绑定并
  // 从位图续跑收口阶段（备份/归档/quarantine/治理自清理/Receipt/收敛）。
  // 绑定本身不授权任何端口：端口仍按 ERASURE_STAGE_ALLOWED_PORTS 的 stage 严格隔离，
  // 且 committed 期的解锁只能走 releaseConvergedErasureMaintenance（终态三门）。
  if (
    !HEX64_RE.test(binding.planBodyCommitment) ||
    (binding.activeSlot !== 'a' && binding.activeSlot !== 'b')
  ) {
    throw new StorageError('ERR_ERASURE_CAPABILITY', '维护绑定 L1（planBodyCommitment/activeSlot）非法');
  }
  if (
    !HEX64_RE.test(binding.executionPlanCommitment) ||
    !Number.isInteger(binding.executionVersion) ||
    binding.executionVersion < 0
  ) {
    throw new StorageError(
      'ERR_ERASURE_CAPABILITY',
      '维护绑定 L2（executionPlanCommitment/executionVersion）非法',
    );
  }
  const parsed = ErasureFrozenEventAuthoritySchema.safeParse(binding.authority);
  if (!parsed.success) {
    throw new StorageError('ERR_ERASURE_CAPABILITY', '维护绑定冻结事件身份授权声明非法');
  }
}

/**
 * hardening-3 P0-1：维护绑定深冻结。bind/advance 的入参与返回值都不得与存储内部
 * 共享可变引用：调用方事后修改入参顶层字段或嵌套 authority（含 redaction_batches 与
 * audit_event_ids）不得改变内部阶段/授权。先严格校验形状，再逐层克隆并 Object.freeze。
 */
export function freezeMaintenanceBinding(binding: ErasureMaintenanceBinding): ErasureMaintenanceBinding {
  assertMaintenanceBindingShape(binding);
  const authority: ErasureFrozenEventAuthority = Object.freeze({
    request_processing_event_id: binding.authority.request_processing_event_id,
    abort_recorded_event_id: binding.authority.abort_recorded_event_id,
    abort_withdrawn_event_id: binding.authority.abort_withdrawn_event_id,
    business_audit_event_id: binding.authority.business_audit_event_id,
    request_completed_event_id: binding.authority.request_completed_event_id,
    request_failed_event_id: binding.authority.request_failed_event_id,
    governance_self_cleanup_event_ids: Object.freeze([
      ...binding.authority.governance_self_cleanup_event_ids,
    ]),
    redaction_batches: Object.freeze(
      binding.authority.redaction_batches.map((batch) =>
        Object.freeze({
          redaction_id: batch.redaction_id,
          audit_event_ids: Object.freeze([...batch.audit_event_ids]),
        }),
      ),
    ),
  });
  return Object.freeze({
    requestId: binding.requestId,
    phase: binding.phase,
    currentStage: binding.currentStage,
    planBodyCommitment: binding.planBodyCommitment,
    activeSlot: binding.activeSlot,
    executionPlanCommitment: binding.executionPlanCommitment,
    executionVersion: binding.executionVersion,
    authority,
  });
}

/**
 * hardening-3 P0-1：冻结授权声明结构化相等。内部持有冻结副本，调用方 expected 不共享
 * 引用，advance CAS 不能再用引用相等，逐字段（含批次与审计 ID 切片）深比较。
 */
export function frozenAuthorityEqual(
  a: ErasureFrozenEventAuthority | null | undefined,
  b: ErasureFrozenEventAuthority | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.request_processing_event_id !== b.request_processing_event_id ||
    a.abort_recorded_event_id !== b.abort_recorded_event_id ||
    a.abort_withdrawn_event_id !== b.abort_withdrawn_event_id ||
    a.business_audit_event_id !== b.business_audit_event_id ||
    a.redaction_batches.length !== b.redaction_batches.length
  ) {
    return false;
  }
  for (let i = 0; i < a.redaction_batches.length; i += 1) {
    const x = a.redaction_batches[i];
    const y = b.redaction_batches[i];
    if (x.redaction_id !== y.redaction_id || x.audit_event_ids.length !== y.audit_event_ids.length) {
      return false;
    }
    for (let j = 0; j < x.audit_event_ids.length; j += 1) {
      if (x.audit_event_ids[j] !== y.audit_event_ids[j]) return false;
    }
  }
  return true;
}

/**
 * 能力登记处（每个协调器实例一个；进程内私有，不导出底层 Map）。
 */
export interface ErasureCapabilityRegistry {
  /** 签发一张绑定 requestId/phase/端口（可选 L1/L2）的票据 */
  issue(input: IssueCapabilityInput): ErasureCapabilityToken;
  /** 引用相等 + requestId + phase + port 成员校验 + 可选 L1/L2 严格核对；不符均 false */
  verify(token: unknown, check: VerifyCapabilityInput): boolean;
  /** 吊销单张票据 */
  revoke(token: ErasureCapabilityToken): void;
  /** 吊销某请求在某阶段（或全部阶段）的所有票据 */
  revokeRequest(requestId: string, phase?: ErasureCapabilityPhase): void;
}

function assertLayer1(input: IssueCapabilityInput): {
  planBodyCommitment: string | null;
  activeSlot: 'a' | 'b' | null;
} {
  const commitment = input.planBodyCommitment ?? null;
  const slot = input.activeSlot ?? null;
  if (commitment != null && !HEX64_RE.test(commitment)) {
    throw new Error('capability L1 planBodyCommitment 必须是 64 位小写十六进制');
  }
  if (slot != null && slot !== 'a' && slot !== 'b') {
    throw new Error('capability L1 activeSlot 必须是 a 或 b');
  }
  // L1 两字段要么同时在场（维护态票据），要么同时缺席
  if ((commitment == null) !== (slot == null)) {
    throw new Error('capability L1 planBodyCommitment 与 activeSlot 必须同时提供或同时省略');
  }
  return { planBodyCommitment: commitment, activeSlot: slot };
}

function assertLayer2(input: IssueCapabilityInput): {
  executionPlanCommitment: string | null;
  executionVersion: number | null;
} {
  const commitment = input.executionPlanCommitment ?? null;
  const version = input.executionVersion ?? null;
  if (commitment != null && !HEX64_RE.test(commitment)) {
    throw new Error('capability L2 executionPlanCommitment 必须是 64 位小写十六进制');
  }
  if (version != null && (!Number.isInteger(version) || version < 0)) {
    throw new Error('capability L2 executionVersion 必须是非负整数');
  }
  // L2 两字段要么同时在场，要么同时缺席（版本 0 也是合法在场值）
  if ((commitment == null) !== (version == null)) {
    throw new Error('capability L2 executionPlanCommitment 与 executionVersion 必须同时提供或同时省略');
  }
  return { executionPlanCommitment: commitment, executionVersion: version };
}

export function createErasureCapabilityRegistry(): ErasureCapabilityRegistry {
  // 私有：外部无法枚举或自行构造命中项
  const records = new WeakMap<object, CapabilityRecord>();

  function issue(input: IssueCapabilityInput): ErasureCapabilityToken {
    if (!input.requestId) throw new Error('capability requires requestId');
    if (!ErasureCapabilityPhaseEnum.includes(input.phase)) {
      throw new Error('capability requires valid phase');
    }
    if (input.ports.length === 0) throw new Error('capability requires at least one port');
    const portSet = new Set(input.ports);
    for (const p of portSet) {
      if (!ErasureCapabilityPortEnum.includes(p)) throw new Error(`unknown capability port: ${p}`);
    }
    const l1 = assertLayer1(input);
    const l2 = assertLayer2(input);
    // 空对象作为唯一身份载体：无权威可枚举字段；先挂不可枚举 toJSON 再冻结
    const token = Object.create(null) as object;
    Object.defineProperty(token, 'toJSON', {
      value: () => ({}),
      enumerable: false,
      configurable: false,
      writable: false,
    });
    Object.freeze(token);
    records.set(token, {
      requestId: input.requestId,
      phase: input.phase,
      ports: portSet,
      issuedAt: (input.now ?? (() => new Date().toISOString()))(),
      planBodyCommitment: l1.planBodyCommitment,
      activeSlot: l1.activeSlot,
      executionPlanCommitment: l2.executionPlanCommitment,
      executionVersion: l2.executionVersion,
    });
    return token as unknown as ErasureCapabilityToken;
  }

  function verify(token: unknown, check: VerifyCapabilityInput): boolean {
    if (token === null || typeof token !== 'object') return false;
    const rec = records.get(token as object);
    if (!rec) return false; // 同形伪造对象 / 结构化克隆副本不在 WeakMap
    if (rec.requestId !== check.requestId) return false;
    if (rec.phase !== check.phase) return false;
    if (!rec.ports.has(check.port)) return false;
    // L1：提供期望即严格相等；票据未携带 L1（null）而维护绑定要求核对时必然不等 → false
    if (check.expectPlanBodyCommitment !== undefined) {
      if (rec.planBodyCommitment !== check.expectPlanBodyCommitment) return false;
    }
    if (check.expectActiveSlot !== undefined) {
      if (rec.activeSlot !== check.expectActiveSlot) return false;
    }
    // L2
    if (check.expectExecutionPlanCommitment !== undefined) {
      if (rec.executionPlanCommitment !== check.expectExecutionPlanCommitment) return false;
    }
    if (check.expectExecutionVersion !== undefined) {
      if (rec.executionVersion !== check.expectExecutionVersion) return false;
    }
    return true;
  }

  function revoke(token: ErasureCapabilityToken): void {
    const t = token as unknown as object;
    const rec = records.get(t);
    records.delete(t);
    // 同步清理请求级强引用索引，避免吊销后 token 被 byRequest 永久持有
    if (rec) {
      const set = byRequest.get(rec.requestId);
      if (set) {
        set.delete(t);
        if (set.size === 0) byRequest.delete(rec.requestId);
      }
    }
  }

  function revokeRequest(requestId: string, phase?: ErasureCapabilityPhase): void {
    // WeakMap 不可枚举；以令牌引用集合做请求级索引，吊销时同步摘除索引项
    const set = byRequest.get(requestId);
    if (!set) return;
    for (const token of Array.from(set)) {
      const rec = records.get(token);
      if (rec && (!phase || rec.phase === phase)) {
        records.delete(token);
        set.delete(token);
      }
    }
    // 不按阶段过滤时整请求摘除；按阶段过滤但该阶段票据已清空时也摘除空 Set
    if (!phase || set.size === 0) byRequest.delete(requestId);
  }

  // 请求 → 票据的强引用索引（仅用于吊销；票据身份仍以 WeakMap 为准）
  const byRequest = new Map<string, Set<object>>();
  const originalIssue = issue;
  function issueIndexed(input: IssueCapabilityInput): ErasureCapabilityToken {
    const token = originalIssue(input) as unknown as object;
    let set = byRequest.get(input.requestId);
    if (!set) {
      set = new Set();
      byRequest.set(input.requestId, set);
    }
    set.add(token);
    return token as unknown as ErasureCapabilityToken;
  }

  return { issue: issueIndexed, verify, revoke, revokeRequest };
}
