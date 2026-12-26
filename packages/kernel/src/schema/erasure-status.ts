/**
 * D3b-2 ErasureRequest 状态推进纯函数层（设计 v0.2.2 §3.3/§3.5，步骤 2）。
 *
 * 只覆盖协调器维护期允许的状态转移，全部经持票 updateErasureRequestStatus 端口落盘：
 *  - begin_processing：recorded → processing，execution_version n → n+1，写入执行计划承诺；
 *  - abort_to_recorded / abort_to_withdrawn：processing → recorded/withdrawn（仅 prepared 阶段，
 *    由调用方/票据 phase 保证），版本不变、承诺置 null，withdrawn 写 withdrawn_at；
 *  - set_recovery / clear_recovery：processing 子态 execution_state 置位/清除，版本/承诺不变，
 *    且**不产生治理事件**（请求当前态更新：不分配 seq、不建信封/关联体，generation+1/seq+0）。
 *
 * 本步骤明确**不实现** completed / failed 终态转移（留 D3b-4），partially_completed 永不签发；
 * 任何非法跳转、陈旧 expected 版本、终态写入一律 fail-closed。
 *
 * 状态推进三层草稿为原生治理事件（event_type='governance'、governance_kind='erasure_request'、
 * system/system、有关联体无内容体），逐字消费预分配事件 ID，不走 updated 路由
 * （erasure_request 不存在合法 updated 负载）。纯函数不落盘、不分配 seq。
 */
import { z } from 'zod';
import type { AnyObject } from './objects';
import { StorageError } from '../storage/errors';
import type { ErasureCapabilityPhase } from './erasure-capability';
import {
  ENVELOPE_SCHEMA_VERSION,
  GovernanceEventLinkSchema,
  UnsequencedEventDraftSchema,
  type EventTripleDraft,
} from './event-layers';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

/** 本步骤允许的状态转移（completed/failed 终态不在其中，出现即拒绝） */
export const ErasureStatusTransitionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('begin_processing'),
      execution_plan_commitment: z.string().regex(HEX64_RE),
    })
    .strict(),
  z.object({ kind: z.literal('abort_to_recorded') }).strict(),
  z.object({ kind: z.literal('abort_to_withdrawn') }).strict(),
  z.object({ kind: z.literal('set_recovery') }).strict(),
  z.object({ kind: z.literal('clear_recovery') }).strict(),
  // D3b-4：processing → completed（全部可控组终验通过 + Receipt 签发后；
  // receipt_ref/evidence_ref 与治理关联体收口字段同源）
  z
    .object({
      kind: z.literal('complete_with_receipt'),
      receipt_ref: z.string().min(1).max(260),
      evidence_ref: z.string().min(1).max(260),
    })
    .strict(),
  // D3b-4：processing → failed（终止诊断，未签 Receipt；稳定码 + 脱敏摘要，无正文/路径）
  z
    .object({
      kind: z.literal('fail_terminal'),
      failure_code: z.string().min(1).max(80),
      failure_summary: z.string().max(400),
    })
    .strict(),
]);
export type ErasureStatusTransition = z.infer<typeof ErasureStatusTransitionSchema>;

export const ErasureStatusTransitionKindEnum = [
  'begin_processing',
  'abort_to_recorded',
  'abort_to_withdrawn',
  'set_recovery',
  'clear_recovery',
  'complete_with_receipt',
  'fail_terminal',
] as const;
export type ErasureStatusTransitionKind = (typeof ErasureStatusTransitionKindEnum)[number];

/**
 * D3b-2 v0.2.2 §3.3/§3.4/§5.3 唯一封闭的维护阶段 → 状态转移允许表。
 * - prepared：只允许 begin_processing 与两种 abort（journal 尚未翻转 committing）；
 * - committing：只允许 recovery 子态切换；committing 之后禁止 abort（验收 #8），
 *   只能 resume/repair；
 * - committed：D3b-4 立法——允许 complete_with_receipt（终验+Receipt 签发）、
 *   fail_terminal（终止诊断）与 recovery 子态切换（completed 收敛前可标 recovery）；禁止 abort。
 * 纯函数 buildErasureRequestStatusUpdate 只校验请求状态机；阶段门由存储端持票事务
 * 结合 maintenance.phase 调用 assertTransitionAllowedInPhase 强制执行。
 */
export const ERASURE_TRANSITIONS_BY_PHASE: Readonly<
  Record<ErasureCapabilityPhase, readonly ErasureStatusTransitionKind[]>
> = {
  prepared: ['begin_processing', 'abort_to_recorded', 'abort_to_withdrawn'],
  committing: ['set_recovery', 'clear_recovery', 'fail_terminal'],
  committed: ['complete_with_receipt', 'fail_terminal', 'set_recovery', 'clear_recovery'],
};

/** 阶段 × 转移门：不在允许表中即 ERR_ERASURE_PHASE（零写入，由调用方在任何落盘前调用） */
export function assertTransitionAllowedInPhase(
  phase: ErasureCapabilityPhase,
  kind: ErasureStatusTransitionKind,
): void {
  if (!ERASURE_TRANSITIONS_BY_PHASE[phase].includes(kind)) {
    throw new StorageError(
      'ERR_ERASURE_PHASE',
      `状态转移 ${kind} 不允许在维护阶段 ${phase} 执行：begin_processing/abort 仅 prepared，` +
        'set_recovery/clear_recovery 仅 committing；committing 后禁止 abort',
    );
  }
}

/** updateErasureRequestStatus 存储端口请求（持票；@internal 不进 IPC/preload/renderer） */
export interface UpdateErasureRequestStatusRequest {
  erasure_request_id: string;
  /** CAS 基线：必须等于当前对象 execution_version，否则 ERR_VERSION_CONFLICT 零写入 */
  expected_execution_version: number;
  transition: ErasureStatusTransition;
  /**
   * 预分配治理事件 ID（PreallocatedEvents 之一）：begin/abort 必须逐字消费，不得重新随机；
   * set_recovery/clear_recovery 是不产生事件的请求当前态更新，必须传 null（非空即 ERR_PAYLOAD）。
   */
  audit_event_id: string | null;
  /** 状态更新时间（同时是治理信封 occurred_at；withdrawn 时写入 withdrawn_at） */
  now: string;
  /** 审计 token 随机源（事件 ID 已冻结，仅 audit_token 随机） */
  randomUuid: () => string;
}

/** 状态更新结果：对象字段补丁 + 一条原生治理三层草稿 */
export interface ErasureStatusUpdate {
  /** 与现对象合并后必须通过 ErasureRequestSchema 严格解析 */
  patch: {
    request_status: 'recorded' | 'withdrawn' | 'processing' | 'completed' | 'failed';
    execution_state: 'recovery_required' | null;
    execution_version: number;
    execution_plan_commitment: string | null;
    updated_at: string;
    withdrawn_at?: string | null;
    completed_at?: string | null;
    receipt_ref?: string | null;
  };
  /** begin/abort/complete/fail 产出治理三层草稿；set/clear_recovery 不产生事件，为 null */
  triple: EventTripleDraft | null;
}

function currentVersion(current: AnyObject): number {
  const v = (current as { execution_version?: unknown }).execution_version;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_request 的 execution_version 缺失或非法');
  }
  return v;
}

function currentStatus(current: AnyObject): string {
  const s = (current as { request_status?: unknown }).request_status;
  if (typeof s !== 'string' || s.length === 0) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_request 的 request_status 缺失或非法');
  }
  return s;
}

/**
 * 计算状态转移（纯函数）。校验 CAS 基线与状态机，产出对象补丁与治理三层草稿；
 * 不修改入参。任何非法转移/陈旧版本/终态写入均抛 StorageError，不产生部分结果。
 */
export function buildErasureRequestStatusUpdate(
  current: AnyObject,
  req: UpdateErasureRequestStatusRequest,
): ErasureStatusUpdate {
  if (!UUID_RE.test(req.erasure_request_id)) {
    throw new StorageError('ERR_PAYLOAD', 'erasure_request_id 必须是合法 UUID');
  }
  if (!ISO_RE.test(req.now)) {
    throw new StorageError('ERR_PAYLOAD', '状态推进时间 now 必须是 UTC ISO datetime');
  }
  if (
    typeof req.expected_execution_version !== 'number' ||
    !Number.isInteger(req.expected_execution_version) ||
    req.expected_execution_version < 0
  ) {
    throw new StorageError('ERR_PAYLOAD', 'expected_execution_version 必须是非负整数');
  }
  const parsedTransition = ErasureStatusTransitionSchema.safeParse(req.transition);
  if (!parsedTransition.success) {
    throw new StorageError('ERR_PAYLOAD', '非法 erasure 状态转移（终态/未知转移本步骤一律拒绝）');
  }
  const transition = parsedTransition.data;

  if (current.type !== 'erasure_request' || current.id !== req.erasure_request_id) {
    throw new StorageError(
      'ERR_NOT_FOUND',
      `状态推进目标不是指定 erasure_request：${req.erasure_request_id}`,
    );
  }

  const status = currentStatus(current);
  const version = currentVersion(current);

  // CAS：陈旧写入零容忍（§3.3 所有请求写走 expected 版本 CAS）
  if (version !== req.expected_execution_version) {
    throw new StorageError(
      'ERR_VERSION_CONFLICT',
      `erasure_request execution_version CAS 失败：expected ${req.expected_execution_version}，当前 ${version}`,
    );
  }

  const cur = current as unknown as Record<string, unknown>;
  const currentCommitment =
    typeof cur.execution_plan_commitment === 'string' ? cur.execution_plan_commitment : null;

  let patch: ErasureStatusUpdate['patch'];
  switch (transition.kind) {
    case 'begin_processing': {
      // recorded → processing，n → n+1，承诺落盘；processing/withdrawn/终态一律拒绝
      if (status !== 'recorded') {
        throw new StorageError(
          'ERR_ERASURE_PHASE',
          `begin_processing 只允许从 recorded 出发，当前 request_status=${status}`,
        );
      }
      patch = {
        request_status: 'processing',
        execution_state: null,
        execution_version: version + 1,
        execution_plan_commitment: transition.execution_plan_commitment,
        updated_at: req.now,
      };
      break;
    }
    case 'abort_to_recorded':
    case 'abort_to_withdrawn': {
      // 仅 processing（prepared 阶段由票据 phase=prepared 与 journal 状态在调用方保证）；
      // 版本不变、承诺置 null、execution_state 清空；withdrawn 写 withdrawn_at。
      if (status !== 'processing') {
        throw new StorageError(
          'ERR_ERASURE_PHASE',
          `abort 只允许从 processing 出发，当前 request_status=${status}`,
        );
      }
      const target = transition.kind === 'abort_to_withdrawn' ? 'withdrawn' : 'recorded';
      patch = {
        request_status: target,
        execution_state: null,
        execution_version: version,
        execution_plan_commitment: null,
        updated_at: req.now,
        ...(target === 'withdrawn' ? { withdrawn_at: req.now } : {}),
      };
      break;
    }
    case 'set_recovery':
    case 'clear_recovery': {
      // 版本/承诺/状态均不变，只改 execution_state。
      // D3b-4 hardening P0-1：completed 也允许标 recovery_required —— 收敛期重验/清理
      // 未完成时必须保持 completed + recovery_required 并维持维护锁（设计 §6.3），
      // **Receipt 不得因此改成 failed**。failed 终态则不再切子态。
      if (status !== 'processing' && status !== 'completed') {
        throw new StorageError(
          'ERR_ERASURE_PHASE',
          `execution_state 只允许在 processing/completed 子态切换，当前 request_status=${status}`,
        );
      }
      patch = {
        // 状态**保持不变**：recovery 子态是正交标记。completed 被写成 processing
        // 会把已签发的完成态降级（Receipt 与 completed 语义同时丢失），是回归。
        request_status: status,
        execution_state: transition.kind === 'set_recovery' ? 'recovery_required' : null,
        execution_version: version,
        execution_plan_commitment: currentCommitment,
        updated_at: req.now,
      };
      break;
    }
    case 'complete_with_receipt': {
      // D3b-4：全部可控组终验通过 + Receipt 签发 → completed。
      // subject_ref 由治理自清理阶段先抹（本分支不改 subject——对象当前态由自清理负责）。
      if (status !== 'processing') {
        throw new StorageError(
          'ERR_ERASURE_PHASE',
          `complete_with_receipt 只允许从 processing 出发，当前 request_status=${status}`,
        );
      }
      patch = {
        request_status: 'completed',
        execution_state: null,
        execution_version: version + 1,
        execution_plan_commitment: currentCommitment,
        receipt_ref: transition.receipt_ref,
        completed_at: req.now,
        updated_at: req.now,
      };
      break;
    }
    case 'fail_terminal': {
      // D3b-4：终止诊断（未签 Receipt）。承诺保留供诊断；failed 不可 resume/回退。
      if (status !== 'processing') {
        throw new StorageError(
          'ERR_ERASURE_PHASE',
          `fail_terminal 只允许从 processing 出发，当前 request_status=${status}`,
        );
      }
      patch = {
        request_status: 'failed',
        execution_state: null,
        execution_version: version,
        execution_plan_commitment: currentCommitment,
        updated_at: req.now,
      };
      break;
    }
  }

  // hardening-2 P0-3：recovery 子态切换是“不生成事件的请求当前态更新”——
  // PreallocatedEvents 没有 set/clear_recovery 事件 ID，不分配 seq、不建信封/关联体。
  if (transition.kind === 'set_recovery' || transition.kind === 'clear_recovery') {
    if (req.audit_event_id !== null) {
      throw new StorageError(
        'ERR_PAYLOAD',
        'set_recovery/clear_recovery 不产生治理事件，audit_event_id 必须为 null',
      );
    }
    return { patch, triple: null };
  }
  if (req.audit_event_id === null || !UUID_RE.test(req.audit_event_id)) {
    throw new StorageError(
      'ERR_PAYLOAD',
      'begin_processing/abort/complete/fail 状态推进必须携带合法的预分配治理事件 ID',
    );
  }
  const triple = buildErasureRequestGovernanceDraft(current, patch, req);
  return { patch, triple };
}

/**
 * 原生治理三层草稿：family=governance、信封 safe 类型为 null、system/system、
 * 有关联体无内容体；event_id 逐字取预分配值，audit_token 仍随机。
 * 关联体只携带状态推进相关下沉字段（request_status/execution_state/版本/承诺），
 * 不含 reason 等可擦正文；关联体整体可在 D3b-4 治理自清理阶段擦除。
 */
function buildErasureRequestGovernanceDraft(
  current: AnyObject,
  patch: ErasureStatusUpdate['patch'],
  req: UpdateErasureRequestStatusRequest,
): EventTripleDraft {
  const cur = current as unknown as Record<string, unknown>;
  const subjectRef = cur.subject_ref;
  // D3b-4：治理自清理之后 subject_ref 为 null 是**合法稳定态**——此时装配的收口
  // 关联体按立法带 subject_ref=null（身份已抹，不得由收口事件复活）。
  // 只有"该抹却没抹"（既非字符串也非 null）才是账实不符。
  if (subjectRef !== null && (typeof subjectRef !== 'string' || subjectRef.length === 0)) {
    throw new StorageError('ERR_EVENT_CORRUPT', 'erasure_request subject_ref 非法（非字符串且非 null）');
  }
  const eventId = req.audit_event_id;
  const auditToken = req.randomUuid();
  if (!UUID_RE.test(auditToken)) {
    throw new StorageError('ERR_PAYLOAD', '治理事件 audit_token 必须是合法 UUID');
  }

  const envelope = UnsequencedEventDraftSchema.parse({
    event_id: eventId,
    event_type_family: 'governance',
    // governance 登记 envelopeSafeType=false：信封不保留事件安全类型
    event_type_envelope_safe: null,
    occurred_at: req.now,
    actor_class: 'system',
    source_class: 'system',
    envelope_schema_version: ENVELOPE_SCHEMA_VERSION,
    has_link_body: true,
    has_content_body: false,
    audit_token: auditToken,
    audit_metadata: null,
    ledger_seq: null,
  });

  const link = GovernanceEventLinkSchema.parse({
    link_status: 'present',
    redacted_at: null,
    link_kind: 'governance',
    event_id: eventId,
    event_type: 'governance',
    governance_kind: 'erasure_request',
    object_id: req.erasure_request_id,
    // D3b-4：completed/failed 收口形态 subject_ref 必须为 null（治理自清理已抹除）——
    // schema superRefine 在 event-layers 强制；此处以清理后的当前态为准。
    subject_ref: cur.subject_ref ?? null,
    request_status: patch.request_status,
    execution_state: patch.execution_state,
    execution_version: patch.execution_version,
    execution_plan_commitment: patch.execution_plan_commitment,
    ...(req.transition.kind === 'complete_with_receipt'
      ? {
          receipt_ref: req.transition.receipt_ref,
          evidence_ref: req.transition.evidence_ref,
        }
      : {}),
    ...(req.transition.kind === 'fail_terminal'
      ? {
          failure_code: req.transition.failure_code,
          failure_summary: req.transition.failure_summary,
        }
      : {}),
  });

  return { envelope, link, body: null };
}
