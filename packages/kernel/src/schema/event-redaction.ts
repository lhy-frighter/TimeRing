/**
 * D3a-4 redaction 纯函数层（设计 v0.2 §5）：
 * - planEventRedaction：只读闭包规划，决定每个目标事件的 disposition；
 * - buildRedactionChanges：为「实际擦除」目标构造墓碑替换与 body_redacted 审计事件草稿。
 *
 * 本文件不落盘、不分配正式 ledger_seq（审计信封为 UnsequencedEventDraft，序号由存储端
 * 在单事务内分配）、不触碰对象当前态/备份/激活期加密归档；全域擦除编排属于 D3b。
 */
import { z } from 'zod';
import type { LedgerEvent } from './events';
import { StorageError } from '../storage/errors';
import { checksumOf } from '../storage/receipt';
import {
  RedactedEventBodySchema,
  RedactedEventLinkSchema,
  type EventTriple,
  type EventTripleDraft,
  type PresentEventLink,
  type RedactedEventBody,
  type RedactedEventLink,
} from './event-layers';
import {
  EVENT_REGISTRY,
  projectLegacyEventSemantics,
  assembleTripleFromSemantics,
  validateTripleConsistency,
} from './event-registry';

/** 系统审计事件使用的 nil 对象 ID（合法 UUID，占位表示不绑定人生对象；与 exported 同口径） */
export const REDACTION_SYSTEM_OBJECT_ID = '00000000-0000-0000-0000-000000000000';

export type RedactionDisposition =
  | 'redact_body_and_link'
  | 'redact_link_only'
  | 'already_redacted'
  | 'target_omitted'
  | 'nothing_to_redact'
  | 'unknown_event'
  | 'envelope_missing'
  | 'corrupt_triple';

/** blocking 类 disposition：出现即整规划失败，不产生部分计划 */
export const BLOCKING_DISPOSITIONS: ReadonlySet<RedactionDisposition> = new Set([
  'unknown_event',
  'envelope_missing',
  'corrupt_triple',
]);

export type RedactionScope =
  | { kind: 'events'; event_ids: string[] }
  | { kind: 'objects'; object_ids: string[]; proposal_ids?: string[] };

export interface RedactionTargetPlan {
  event_id: string;
  /** 目标当前 ledger_seq（审计事件排序用） */
  ledger_seq: number;
  /** present 内容体的 body_id；无 present body 时为 null */
  target_body_id: string | null;
  /** 被擦关联体定位符，语义冻结为目标自身 event_id；无 present link 时为 null */
  target_link_id: string | null;
  disposition: RedactionDisposition;
  /** 规划快照指纹：信封/present link/present body 的规范化摘要，构造前必须与当前三层一致；envelope_missing 占位为 null */
  envelope_fingerprint: string | null;
  link_fingerprint: string | null;
  body_fingerprint: string | null;
}

export interface RedactionPlanCounts {
  /** 去重后的目标事件总数 */
  requested: number;
  /** 本批次将实际擦除的目标数（redact_body_and_link + redact_link_only） */
  changed: number;
  already_redacted: number;
  target_omitted: number;
  nothing_to_redact: number;
  /** blocking 计数；非 0 时规划器直接抛错，正常返回的计划恒为 0 */
  blocking: number;
}

export interface RedactionPlan {
  /** 调用期关联（不落任何永久记录；非持久幂等键，见设计 v0.2 §6.4） */
  redaction_id: string;
  /** 按 ledger_seq 升序 */
  targets: RedactionTargetPlan[];
  counts: RedactionPlanCounts;
}

const UuidSchema = z.string().uuid();

function uniqueSorted(ids: string[]): string[] {
  return Array.from(new Set(ids));
}

/** objects 闭包命中规则（设计 v0.2 §5.3）：lifecycle/conversation/context 按 object_id，candidate 按 proposal_id */
function linkMatchesObjects(
  link: PresentEventLink,
  objectIds: ReadonlySet<string>,
  proposalIds: ReadonlySet<string>,
): boolean {
  switch (link.link_kind) {
    case 'lifecycle':
    case 'conversation':
    case 'context':
      return objectIds.has(link.object_id);
    case 'candidate':
      return proposalIds.has(link.proposal_id);
    default:
      // governance/migration/redaction 关联体不属于成长对象闭包（D3b 治理闭包另行编排）
      return false;
  }
}

/**
 * 只读闭包规划。纯函数：同输入同输出，redaction_id 不影响目标解析，不读 payload 内容。
 * 出现 unknown_event/envelope_missing/corrupt_triple 即 fail-closed 抛 StorageError。
 */
export function planEventRedaction(input: {
  triples: EventTriple[];
  scope: RedactionScope;
  redaction_id: string;
}): RedactionPlan {
  if (!UuidSchema.safeParse(input.redaction_id).success) {
    throw new StorageError('ERR_PAYLOAD', 'redaction_id 必须是合法 UUID');
  }

  const byId = new Map<string, EventTriple>();
  for (const t of input.triples) byId.set(t.envelope.event_id, t);

  // ① 解析目标事件集合
  let targetIds: string[];
  if (input.scope.kind === 'events') {
    targetIds = uniqueSorted(input.scope.event_ids);
  } else {
    const objectIds = new Set(input.scope.object_ids);
    const proposalIds = new Set(input.scope.proposal_ids ?? []);
    const matched = new Set<string>();
    for (const t of input.triples) {
      if (t.link && t.link.link_status === 'present') {
        if (linkMatchesObjects(t.link, objectIds, proposalIds)) matched.add(t.envelope.event_id);
      }
    }
    targetIds = Array.from(matched).sort(
      (a, b) => byId.get(a)!.envelope.ledger_seq - byId.get(b)!.envelope.ledger_seq,
    );
  }

  // ② 逐目标定性
  const targets: RedactionTargetPlan[] = [];
  const blocking: RedactionTargetPlan[] = [];
  for (const eventId of targetIds) {
    const t = byId.get(eventId);
    if (!t) {
      blocking.push({
        event_id: eventId,
        ledger_seq: -1,
        target_body_id: null,
        target_link_id: null,
        disposition: 'envelope_missing',
        envelope_fingerprint: null,
        link_fingerprint: null,
        body_fingerprint: null,
      });
      continue;
    }
    const disposition = classifyTarget(t);
    const target: RedactionTargetPlan = {
      event_id: eventId,
      ledger_seq: t.envelope.ledger_seq,
      target_body_id:
        disposition === 'redact_body_and_link' && t.body && t.body.body_status === 'present'
          ? t.body.body_id
          : null,
      target_link_id:
        (disposition === 'redact_body_and_link' || disposition === 'redact_link_only') &&
        t.link &&
        t.link.link_status === 'present'
          ? eventId
          : null,
      disposition,
      envelope_fingerprint: checksumOf(t.envelope),
      link_fingerprint: t.link && t.link.link_status === 'present' ? checksumOf(t.link) : null,
      body_fingerprint:
        t.body && t.body.body_status === 'present' ? checksumOf(t.body) : null,
    };
    targets.push(target);
    if (BLOCKING_DISPOSITIONS.has(disposition)) blocking.push(target);
  }

  if (blocking.length > 0) {
    const first = blocking[0];
    const code = first.disposition === 'envelope_missing' ? 'ERR_NOT_FOUND' : 'ERR_EVENT_CORRUPT';
    throw new StorageError(
      code,
      `redaction 规划存在 blocking 目标：${first.disposition}（${first.event_id}）`,
      { blocking: blocking.map((b) => ({ event_id: b.event_id, disposition: b.disposition })) },
    );
  }

  const count = (d: RedactionDisposition) => targets.filter((t) => t.disposition === d).length;
  const counts: RedactionPlanCounts = {
    requested: targets.length,
    changed: count('redact_body_and_link') + count('redact_link_only'),
    already_redacted: count('already_redacted'),
    target_omitted: count('target_omitted'),
    nothing_to_redact: count('nothing_to_redact'),
    blocking: 0,
  };

  targets.sort((a, b) => a.ledger_seq - b.ledger_seq);
  return { redaction_id: input.redaction_id, targets, counts };
}

/** 单目标定性（present/redacted/omitted 三态 + linkless；任何半成品组合判 corrupt） */
function classifyTarget(t: EventTriple): RedactionDisposition {
  const { envelope, link, body } = t;

  // present 关联体的精确事件类型必须仍在 Registry 登记（先于一致性校验，给出确定 disposition）
  if (link && link.link_status === 'present' && !EVENT_REGISTRY[link.event_type]) {
    return 'unknown_event';
  }

  // 三层一致性重验（篡改/缺层直接 blocking）
  try {
    validateTripleConsistency(t);
  } catch {
    return 'corrupt_triple';
  }

  const bodyStatus = body ? body.body_status : null;
  const linkStatus = link ? link.link_status : null;

  if (bodyStatus === 'present') {
    // 有正文就必须有 present 关联体（redaction 原语总是同批擦两者；半成品即损坏）
    if (linkStatus !== 'present') return 'corrupt_triple';
    return 'redact_body_and_link';
  }
  if (bodyStatus === 'redacted') {
    if (linkStatus === 'present') return 'corrupt_triple'; // 正文已擦而关系仍在：半成品
    return 'already_redacted';
  }
  if (bodyStatus === 'omitted_by_export') {
    // 设计 v0.2 Q3：omitted 永不转 redacted，整目标跳过（两态永不互转）
    return 'target_omitted';
  }
  // 无内容体
  if (linkStatus === 'present') return 'redact_link_only';
  if (linkStatus === 'redacted') return 'already_redacted';
  // 既无正文也无关联：只可能是 export 族 linkless 审计标记
  if (envelope.event_type_family === 'export' && envelope.has_link_body === false) {
    return 'nothing_to_redact';
  }
  return 'corrupt_triple';
}

/* --------------------------- 变更构造（墓碑 + 审计） --------------------------- */

export interface BuildRedactionOptions {
  now: string;
  /** 随机源（测试固定；生产 crypto.randomUUID） */
  randomUuid?: () => string;
  /** D3b 才传；D3a-4 恒省略 */
  erasure_request_ref?: string | null;
  /** 凭证算法位；D3a-4 恒 'none'，HMAC 属于 D3b */
  credential_alg_version?: 'none' | 'hmac-sha256-v1';
  /**
   * D3b-2 步骤 2：预分配 body_redacted 审计事件 ID（与 changedTargets 同序、全 UUID，
   * 长度必须等于 changed 目标数）。提供时审计信封 event_id 逐字取冻结值（audit_token
   * 仍随机）；省略时保持 D3a-4 随机路径，行为完全不变。
   */
  audit_event_ids?: string[];
}

export interface RedactionChanges {
  /** 调用期关联，唯一来源 plan.redaction_id（不落任何永久记录，见设计 v0.2 §6.4） */
  redaction_id: string;
  /** 以 event_id 为键的替换记录（存储端在单事务内原地替换） */
  replacements: {
    bodies: RedactedEventBody[];
    links: RedactedEventLink[];
  };
  /** 每实际擦除一个目标一条 body_redacted 草稿（seq 未分配，按目标 ledger_seq 升序） */
  audit_triples: EventTripleDraft[];
  changed_event_ids: string[];
  expected: {
    changed_targets: number;
    bodies_redacted: number;
    links_redacted: number;
    audit_envelopes: number;
  };
}

/**
 * 规划快照闸门（4-0 冻结语义；D3a-4-1 hardening 起 buildRedactionChanges 与存储端共用）：
 * 逐目标证明计划目标与当前三层状态来自同一快照——重跑 Registry 一致性与 disposition
 * 定性，严格核对 ledger_seq、target_body_id/target_link_id 与信封/关联体/内容体指纹。
 * 覆盖全部目标，含 already_redacted/target_omitted/nothing_to_redact 三类 no-op：
 * 伪造的“无需擦除”回执、过期计划、定位符或指纹漂移同样无法通过。任一不一致
 * 一律 ERR_VERSION_CONFLICT 整批拒绝（先全量校验，绝不部分通过）。
 */
export function assertRedactionTargetsMatchState(
  targets: RedactionTargetPlan[],
  triples: EventTriple[],
): void {
  const byId = new Map<string, EventTriple>();
  for (const t of triples) byId.set(t.envelope.event_id, t);

  for (const target of targets) {
    const current = byId.get(target.event_id);
    if (!current) {
      throw new StorageError(
        'ERR_VERSION_CONFLICT',
        `redaction 快照漂移：规划目标已消失（${target.event_id}）`,
        { event_id: target.event_id, field: 'envelope' },
      );
    }
    const drift = (field: string): never => {
      throw new StorageError(
        'ERR_VERSION_CONFLICT',
        `redaction 快照漂移：${field} 在规划后发生变化（${target.event_id}）`,
        { event_id: target.event_id, field },
      );
    };
    if (current.envelope.ledger_seq !== target.ledger_seq) drift('ledger_seq');
    if (checksumOf(current.envelope) !== target.envelope_fingerprint) drift('envelope');
    if (classifyTarget(current) !== target.disposition) drift('disposition');

    const expectedBodyId =
      target.disposition === 'redact_body_and_link' &&
      current.body &&
      current.body.body_status === 'present'
        ? current.body.body_id
        : null;
    const expectedLinkId =
      (target.disposition === 'redact_body_and_link' ||
        target.disposition === 'redact_link_only') &&
      current.link &&
      current.link.link_status === 'present'
        ? target.event_id
        : null;
    if (expectedBodyId !== target.target_body_id) drift('target_body_id');
    if (expectedLinkId !== target.target_link_id) drift('target_link_id');

    const currentLinkFp =
      current.link && current.link.link_status === 'present' ? checksumOf(current.link) : null;
    const currentBodyFp =
      current.body && current.body.body_status === 'present' ? checksumOf(current.body) : null;
    if (currentLinkFp !== target.link_fingerprint) drift('link');
    if (currentBodyFp !== target.body_fingerprint) drift('body');
  }
}

/**
 * 仅对 plan 中 redact_* 目标产出变更；确定性（除注入随机源外）。
 *
 * 快照一致性（P0）：plan 是只读闭包规划，构造前必须重新证明传入 triples 与 plan
 * 来自同一快照（assertRedactionTargetsMatchState，存储端提交前复用同一闸门）。
 * 任一不一致一律 ERR_VERSION_CONFLICT 整批拒绝（先全量校验、后构造，绝不返回部分
 * changes），不依赖调用方口头保证同一快照。
 */
export function buildRedactionChanges(
  plan: RedactionPlan,
  triples: EventTriple[],
  opts: BuildRedactionOptions,
): RedactionChanges {
  const rand = opts.randomUuid ?? (() => crypto.randomUUID());
  const credential = opts.credential_alg_version ?? 'none';
  const byId = new Map<string, EventTriple>();
  for (const t of triples) byId.set(t.envelope.event_id, t);

  // ① 快照重验：全部目标（含 no-op）通过后才允许构造任何变更
  assertRedactionTargetsMatchState(plan.targets, triples);

  const bodies: RedactedEventBody[] = [];
  const links: RedactedEventLink[] = [];
  const auditTriples: EventTripleDraft[] = [];
  const changedIds: string[] = [];

  const changedTargets = plan.targets
    .filter((t) => t.disposition === 'redact_body_and_link' || t.disposition === 'redact_link_only')
    .sort((a, b) => a.ledger_seq - b.ledger_seq);

  // D3b-2 步骤 2：冻结审计事件 ID 活体核对（与 changedTargets 同序、全 UUID、长度相等）。
  // 提供时审计信封逐字消费预分配 ID；长度/形状不符直接 fail-closed，绝不部分构造。
  const frozenAuditIds = opts.audit_event_ids;
  if (frozenAuditIds !== undefined) {
    if (
      !Array.isArray(frozenAuditIds) ||
      frozenAuditIds.length !== changedTargets.length ||
      frozenAuditIds.some((id) => !UuidSchema.safeParse(id).success)
    ) {
      throw new StorageError(
        'ERR_PAYLOAD',
        `audit_event_ids 必须与 changed 目标同序、等长且全为 UUID（changed=${changedTargets.length}）`,
      );
    }
  }

  for (const [index, target] of changedTargets.entries()) {
    const t = byId.get(target.event_id);
    if (!t) {
      // 不可达：已在快照重验阶段证明存在
      throw new StorageError('ERR_EVENT_CORRUPT', `redaction 规划目标在快照中消失：${target.event_id}`);
    }
    const { link, body } = t;

    // ① 内容体墓碑（保留 body_id/body_kind/source_schema_version/created_at 形状事实）
    if (target.disposition === 'redact_body_and_link' && body && body.body_status === 'present') {
      bodies.push(
        RedactedEventBodySchema.parse({
          body_id: body.body_id,
          event_id: body.event_id,
          body_kind: body.body_kind,
          payload: null,
          body_status: 'redacted',
          content_sha256: null,
          source_schema_version: body.source_schema_version,
          created_at: body.created_at,
          redacted_at: opts.now,
        }),
      );
    }

    // ② 关联体墓碑（只留支系/类型形状标记 + 随机 tombstone_token）
    if (link && link.link_status === 'present') {
      links.push(
        RedactedEventLinkSchema.parse({
          link_kind: link.link_kind,
          link_status: 'redacted',
          event_id: target.event_id,
          event_type: link.event_type,
          redacted_at: opts.now,
          tombstone_token: rand(),
        }),
      );
    }

    // ③ body_redacted 审计事件（system/system；经 Registry 唯一投影 + 严格 Schema 装配）
    const payload: Record<string, unknown> = {
      target_body_id: target.target_body_id,
      target_link_id: target.target_link_id,
      redaction_id: plan.redaction_id,
      credential_alg_version: credential,
    };
    if (opts.erasure_request_ref) payload.erasure_request_ref = opts.erasure_request_ref;

    const evt: LedgerEvent = {
      id: frozenAuditIds ? frozenAuditIds[index] : rand(),
      event_type: 'body_redacted',
      object_id: REDACTION_SYSTEM_OBJECT_ID,
      object_type: 'document',
      timestamp: opts.now,
      actor: 'system',
      source: 'system',
      payload,
      proposal_id: null,
      idempotency_key: null,
    };
    const sem = projectLegacyEventSemantics(evt);
    const draft = assembleTripleFromSemantics(
      sem,
      { eventId: evt.id, auditToken: rand(), bodyId: null },
      null,
    ) as EventTripleDraft;
    auditTriples.push(draft);
    changedIds.push(target.event_id);
  }

  return {
    redaction_id: plan.redaction_id,
    replacements: { bodies, links },
    audit_triples: auditTriples,
    changed_event_ids: changedIds,
    expected: {
      changed_targets: changedIds.length,
      bodies_redacted: bodies.length,
      links_redacted: links.length,
      audit_envelopes: auditTriples.length,
    },
  };
}
