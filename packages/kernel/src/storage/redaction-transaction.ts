/**
 * D3a-4-1 redaction 存储原语的纯事务变换（设计 v0.2 §4/§6）。
 *
 * 不落盘、不推进 generation、不分配 activation 身份：只在给定的三层状态快照上完成
 *   ① 请求自洽校验（changed 目标数 = 墓碑关联体数 = body_redacted 审计数）；
 *   ② 逐目标现状重验（信封存在且 seq 一致、present 关联/内容体与计划 disposition 相符）；
 *   ③ 墓碑替换（内容体沿用原 body_id 原地替换、关联体按 event_id 原地替换）；
 *   ④ body_redacted 审计草稿物化正式 seq（从 nextEventSeq 连续分配）。
 *
 * 文件端在克隆 WorkView 上调用、单 FileTransaction 提交后才交换 live；Memory 测试替身
 * （仅测试可见 harness）复用同一实现，保证三后端 generation/seq/失败回滚语义同源。
 * 任何预检失败抛 StorageError；函数内部先克隆，绝不修改入参状态，不产生部分应用。
 *
 * 本模块不触碰对象当前态、备份、激活期加密归档（legacy-event-archive.enc 等）；
 * redaction_id 仅调用期关联，不写进任何信封/关联体/内容体（设计 v0.2 §6.4）。
 */
import {
  MinimalEventEnvelopeSchema,
  RedactedEventBodySchema,
  RedactedEventLinkSchema,
  RedactionEventLinkSchema,
  UnsequencedEventDraftSchema,
  type MinimalEventEnvelope,
  type EventLinkBody,
  type EventBody,
  type EventTriple,
  type RedactedEventBody,
} from '../schema/event-layers';
import { validateTripleConsistency } from '../schema/event-registry';
import { assertRedactionTargetsMatchState, type RedactionTargetPlan } from '../schema/event-redaction';
import { StorageError } from './errors';
import type { RedactionStorageRequest } from './adapter';

/** redaction 应用前的三层状态视图（文件端取自克隆 WorkView；测试替身自行构造） */
export interface RedactionStateView {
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

export interface AppliedRedaction {
  envelopes: MinimalEventEnvelope[];
  links: Map<string, EventLinkBody>;
  bodiesById: Map<string, EventBody>;
  bodyEventIndex: Map<string, string>;
  /** 审计信封全部物化后的下一序号 */
  nextEventSeq: number;
  auditEventIds: string[];
  auditEventSeqs: number[];
  /** 实际擦除目标的 event_id（按 ledger_seq 升序） */
  redactedEventIds: string[];
}

const CHANGE_DISPOSITIONS = new Set(['redact_body_and_link', 'redact_link_only']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 请求级自洽校验（文件端与 Memory 测试替身共用，早于任何克隆/事务）：
 * redaction_id 合法 UUID；disposition 全部合法；changed 目标数 = 墓碑关联体数 =
 * body_redacted 审计数；墓碑内容体数 = redact_body_and_link 目标数。
 */
export function validateRedactionRequest(req: RedactionStorageRequest): { changed: number } {
  if (!UUID_RE.test(req.redaction_id)) {
    throw new StorageError('ERR_PAYLOAD', 'redaction_id 必须是合法 UUID');
  }
  let changed = 0;
  let bodyAndLink = 0;
  const seenTargetIds = new Set<string>();
  for (const t of req.targets) {
    if (seenTargetIds.has(t.event_id)) {
      throw new StorageError('ERR_PAYLOAD', 'redaction 请求包含重复目标 event_id: ' + t.event_id);
    }
    seenTargetIds.add(t.event_id);
    if (t.disposition === 'redact_body_and_link') {
      changed += 1;
      bodyAndLink += 1;
    } else if (t.disposition === 'redact_link_only') {
      changed += 1;
    } else if (
      t.disposition !== 'already_redacted' &&
      t.disposition !== 'target_omitted' &&
      t.disposition !== 'nothing_to_redact'
    ) {
      throw new StorageError(
        'ERR_PAYLOAD',
        `redaction 请求包含 blocking/非法 disposition：${t.disposition}（${t.event_id}）`,
      );
    }
  }
  if (
    req.audit_triples.length !== changed ||
    req.replacements.links.length !== changed ||
    req.replacements.bodies.length !== bodyAndLink
  ) {
    throw new StorageError(
      'ERR_PAYLOAD',
      `redaction 请求计数不自洽：changed=${changed} links=${req.replacements.links.length} ` +
        `bodies=${req.replacements.bodies.length} audits=${req.audit_triples.length}`,
    );
  }
  return { changed };
}

/** 从计划目标组装回执三分桶 + changed 列表（纯函数，文件端与测试替身共用口径） */
export function redactionReceiptBuckets(targets: RedactionTargetPlan[]): {
  redacted_event_ids: string[];
  already_redacted: string[];
  target_omitted: string[];
  nothing_to_redact: string[];
} {
  const redacted_event_ids: string[] = [];
  const already_redacted: string[] = [];
  const target_omitted: string[] = [];
  const nothing_to_redact: string[] = [];
  for (const t of targets) {
    if (t.disposition === 'redact_body_and_link' || t.disposition === 'redact_link_only') {
      redacted_event_ids.push(t.event_id);
    } else if (t.disposition === 'already_redacted') {
      already_redacted.push(t.event_id);
    } else if (t.disposition === 'target_omitted') {
      target_omitted.push(t.event_id);
    } else if (t.disposition === 'nothing_to_redact') {
      nothing_to_redact.push(t.event_id);
    }
    // blocking disposition（unknown_event/envelope_missing/corrupt_triple）不可能到达存储端：
    // planEventRedaction 已在规划阶段 fail-closed。这里遇到即视为请求非法。
  }
  return { redacted_event_ids, already_redacted, target_omitted, nothing_to_redact };
}

function corrupt(message: string, details?: Record<string, unknown>): never {
  throw new StorageError('ERR_EVENT_CORRUPT', message, details);
}

/**
 * 规划快照闸门（存储端，P0）：在任何克隆/事务之前，对**全部 targets**（含 no-op）
 * 与当前三层状态执行与规划器同源的完整快照校验（4-0 冻结闸门
 * assertRedactionTargetsMatchState）：
 *   - 目标信封存在且 ledger_seq 一致；
 *   - 当前状态重算出的 disposition 必须与 target.disposition 严格一致
 *     （present 目标伪装 already_redacted 等伪造 no-op 无法通过）；
 *   - envelope/link/body 三份 fingerprint 必须匹配；
 *   - changed 目标 target_link_id 必须严格等于其 event_id，target_body_id 与当前
 *     内容体一致；no-op 目标定位符必须为 null。
 * 只读、全量校验、不修改状态；任一漂移 ERR_VERSION_CONFLICT 整批拒绝。
 */
export function verifyRedactionRequestAgainstState(
  state: RedactionStateView,
  req: RedactionStorageRequest,
): void {
  const triples: EventTriple[] = [];
  const seenEnv = new Set<string>();
  for (const envelope of state.envelopes) {
    if (seenEnv.has(envelope.event_id)) {
      throw new StorageError(
        'ERR_STORAGE_CORRUPT',
        '三层账本存在重复信封 event_id: ' + envelope.event_id,
      );
    }
    seenEnv.add(envelope.event_id);
    const link = state.links.get(envelope.event_id) ?? null;
    const bodyId = state.bodyEventIndex.get(envelope.event_id) ?? null;
    const body = bodyId ? (state.bodiesById.get(bodyId) ?? null) : null;
    triples.push({ envelope, link, body } as EventTriple);
  }
  assertRedactionTargetsMatchState(req.targets, triples);
}

/**
 * 在三层状态快照上应用一次 redaction 批次。纯函数：同输入同输出，不修改入参。
 * 仅处理 changed 批次（audit_triples 非空）；全 no-op 由调用方在发起事务前短路。
 */
export function applyRedactionChanges(
  state: RedactionStateView,
  req: RedactionStorageRequest,
): AppliedRedaction {
  // ── 克隆：任何失败都不污染调用方状态 ──
  const envelopes = [...state.envelopes];
  const links = new Map(state.links);
  const bodiesById = new Map(state.bodiesById);
  const bodyEventIndex = new Map(state.bodyEventIndex);
  let nextEventSeq = state.nextEventSeq;

  // ── ① 请求自洽校验 ──
  const changedTargets = req.targets
    .filter((t) => CHANGE_DISPOSITIONS.has(t.disposition))
    .sort((a, b) => a.ledger_seq - b.ledger_seq);
  const otherTargets = req.targets.filter((t) => !CHANGE_DISPOSITIONS.has(t.disposition));
  for (const t of otherTargets) {
    if (
      t.disposition !== 'already_redacted' &&
      t.disposition !== 'target_omitted' &&
      t.disposition !== 'nothing_to_redact'
    ) {
      throw new StorageError(
        'ERR_PAYLOAD',
        `redaction 请求包含 blocking/非法 disposition：${t.disposition}（${t.event_id}）`,
      );
    }
  }

  const bodyReplByEvent = new Map<string, RedactedEventBody>();
  for (const b of req.replacements.bodies) {
    const parsed = RedactedEventBodySchema.parse(b);
    if (bodyReplByEvent.has(parsed.event_id)) {
      throw new StorageError('ERR_PAYLOAD', 'redaction 替换内容体出现重复 event_id: ' + parsed.event_id);
    }
    bodyReplByEvent.set(parsed.event_id, parsed);
  }
  const linkReplByEvent = new Map<string, ReturnType<typeof RedactedEventLinkSchema.parse>>();
  for (const l of req.replacements.links) {
    const parsed = RedactedEventLinkSchema.parse(l);
    if (linkReplByEvent.has(parsed.event_id)) {
      throw new StorageError('ERR_PAYLOAD', 'redaction 替换关联体出现重复 event_id: ' + parsed.event_id);
    }
    linkReplByEvent.set(parsed.event_id, parsed);
  }

  if (req.audit_triples.length !== changedTargets.length) {
    throw new StorageError(
      'ERR_PAYLOAD',
      `redaction 审计事件数 ${req.audit_triples.length} 与实际擦除目标数 ${changedTargets.length} 不一致`,
    );
  }
  if (req.replacements.links.length !== changedTargets.length) {
    throw new StorageError(
      'ERR_PAYLOAD',
      `redaction 墓碑关联体数 ${req.replacements.links.length} 与实际擦除目标数 ${changedTargets.length} 不一致`,
    );
  }
  const expectedBodyRepls = changedTargets.filter((t) => t.disposition === 'redact_body_and_link').length;
  if (req.replacements.bodies.length !== expectedBodyRepls) {
    throw new StorageError(
      'ERR_PAYLOAD',
      `redaction 墓碑内容体数 ${req.replacements.bodies.length} 与 body+link 擦除目标数 ${expectedBodyRepls} 不一致`,
    );
  }

  const envelopeIndexById = new Map<string, number>();
  envelopes.forEach((e, i) => envelopeIndexById.set(e.event_id, i));

  // ── ② 逐目标现状重验 + ③ 墓碑替换 ──
  for (const target of changedTargets) {
    const envIdx = envelopeIndexById.get(target.event_id);
    if (envIdx == null) {
      corrupt('redaction 目标信封不存在: ' + target.event_id, { event_id: target.event_id });
    }
    const envelope = envelopes[envIdx];
    if (envelope.ledger_seq !== target.ledger_seq) {
      corrupt('redaction 目标 ledger_seq 与当前账本不一致: ' + target.event_id, {
        event_id: target.event_id,
      });
    }

    const currentLink = links.get(target.event_id);
    if (!currentLink || currentLink.link_status !== 'present') {
      corrupt('redaction 目标缺少 present 关联体: ' + target.event_id, { event_id: target.event_id });
    }
    const replLink = linkReplByEvent.get(target.event_id);
    if (!replLink) {
      corrupt('redaction 缺少目标关联体墓碑: ' + target.event_id);
    }
    if (replLink.link_kind !== currentLink.link_kind || replLink.event_type !== currentLink.event_type) {
      corrupt('redaction 关联体墓碑支系/类型与现状不一致: ' + target.event_id);
    }
    if (replLink.event_id !== target.event_id || replLink.redacted_at !== req.now) {
      corrupt('redaction 关联体墓碑 event_id/redacted_at 不合法: ' + target.event_id);
    }

    const currentBodyId = bodyEventIndex.get(target.event_id) ?? null;
    const currentBody = currentBodyId ? (bodiesById.get(currentBodyId) ?? null) : null;

    if (target.disposition === 'redact_body_and_link') {
      if (!target.target_body_id) corrupt('redact_body_and_link 目标缺少 target_body_id: ' + target.event_id);
      if (!currentBody || currentBody.body_status !== 'present') {
        corrupt('redact_body_and_link 目标缺少 present 内容体: ' + target.event_id);
      }
      if (currentBody.body_id !== target.target_body_id || currentBodyId !== target.target_body_id) {
        corrupt('redaction target_body_id 与当前内容体不一致: ' + target.event_id);
      }
      const replBody = bodyReplByEvent.get(target.event_id);
      if (!replBody) corrupt('redaction 缺少目标内容体墓碑: ' + target.event_id);
      if (
        replBody.body_id !== currentBody.body_id ||
        replBody.event_id !== target.event_id ||
        replBody.body_kind !== currentBody.body_kind ||
        replBody.source_schema_version !== currentBody.source_schema_version ||
        replBody.created_at !== currentBody.created_at ||
        replBody.redacted_at !== req.now ||
        replBody.payload !== null ||
        replBody.content_sha256 !== null
      ) {
        corrupt('redaction 内容体墓碑形状字段不合法: ' + target.event_id);
      }
      // 原地替换（body_id 不变，bodyEventIndex 不动）
      bodiesById.set(replBody.body_id, replBody);
    } else {
      // redact_link_only：目标当前必须没有内容体
      if (target.target_body_id !== null) {
        corrupt('redact_link_only 目标不得携带 target_body_id: ' + target.event_id);
      }
      if (currentBody) {
        corrupt('redact_link_only 目标却存在内容体: ' + target.event_id);
      }
      if (bodyReplByEvent.has(target.event_id)) {
        corrupt('redact_link_only 目标不得携带内容体墓碑: ' + target.event_id);
      }
    }

    // 关联体原地替换（key=event_id 不变）
    links.set(target.event_id, replLink);
  }

  // ── ④ body_redacted 审计草稿物化正式 seq（与 changedTargets 同序一一对应） ──
  const auditEventIds: string[] = [];
  const auditEventSeqs: number[] = [];
  const batchAuditIds = new Set<string>();
  for (let i = 0; i < req.audit_triples.length; i++) {
    const draft = req.audit_triples[i];
    const target = changedTargets[i];
    const draftEnv = UnsequencedEventDraftSchema.parse(draft.envelope);
    const auditId = draftEnv.event_id;
    if (batchAuditIds.has(auditId) || envelopeIndexById.has(auditId)) {
      throw new StorageError('ERR_ID_CONFLICT', 'body_redacted 审计信封 id 重复或已存在: ' + auditId);
    }
    batchAuditIds.add(auditId);

    if (!draft.link) {
      corrupt('body_redacted 审计事件必须携带 redaction 关联体: ' + auditId);
    }
    if (draft.body) {
      corrupt('body_redacted 审计事件不得携带内容体: ' + auditId);
    }

    // P0 生产者/时间绑定：Registry 的 system-only producer guard 只在投影期生效，
    // 而审计草稿是直接传入的三层对象（可能被伪造），物化前必须逐字段白名单锁死，
    // 任何 family/安全类型/actor/source/时间/metadata 漂移都整批拒绝。
    if (draftEnv.event_type_family !== 'audit') {
      corrupt('body_redacted 审计信封 family 必须为 audit: ' + auditId);
    }
    if (draftEnv.event_type_envelope_safe !== 'body_redacted') {
      corrupt('body_redacted 审计信封安全类型必须为 body_redacted: ' + auditId);
    }
    if (draftEnv.actor_class !== 'system' || draftEnv.source_class !== 'system') {
      corrupt('body_redacted 审计信封只能由 system/system 产生: ' + auditId);
    }
    if (draftEnv.occurred_at !== req.now) {
      corrupt('body_redacted 审计信封 occurred_at 必须绑定批次时间 req.now: ' + auditId);
    }
    if (draftEnv.has_link_body !== true || draftEnv.has_content_body !== false) {
      corrupt('body_redacted 审计信封 has_link_body/has_content_body 组合不合法: ' + auditId);
    }
    const auditMetadata = draftEnv.audit_metadata;
    if (!auditMetadata || auditMetadata.metadata_kind !== 'body_redacted') {
      corrupt('body_redacted 审计信封必须携带 metadata_kind=body_redacted 的审计元数据: ' + auditId);
    }
    if (
      auditMetadata.credential_alg_version !== 'none' &&
      auditMetadata.credential_alg_version !== 'hmac-sha256-v1'
    ) {
      corrupt('body_redacted 审计元数据 credential_alg_version 不合法: ' + auditId);
    }

    // 关联体必须严格通过 redaction 专用 Schema（而非通用 EventLinkBody 联合 + 断言）
    const auditLink = RedactionEventLinkSchema.parse(draft.link);
    if (auditLink.event_id !== auditId) {
      corrupt('body_redacted 审计关联体 event_id 必须与信封一致: ' + auditId);
    }
    if (auditLink.link_status !== 'present' || auditLink.redacted_at !== null) {
      corrupt('body_redacted 审计关联体必须为 present 状态: ' + auditId);
    }
    if (auditLink.link_kind !== 'redaction' || auditLink.event_type !== 'body_redacted') {
      corrupt('body_redacted 审计关联体 link_kind/event_type 不合法: ' + auditId);
    }
    // 凭证算法位只进信封 audit_metadata；关联体不得另带凭证位或幂等键
    if (auditLink.credential_alg_version != null) {
      corrupt('body_redacted 审计关联体不得携带 credential_alg_version: ' + auditId);
    }
    if (auditLink.idempotency_key != null) {
      corrupt('body_redacted 审计关联体不得携带 idempotency_key: ' + auditId);
    }
    // 审计关联体的目标定位必须与同序 changed 目标一致
    if (auditLink.target_link_id !== target.event_id) {
      corrupt('body_redacted 审计关联体 target_link_id 与擦除目标不一致: ' + auditId);
    }
    if (auditLink.target_body_id !== target.target_body_id) {
      corrupt('body_redacted 审计关联体 target_body_id 与擦除目标不一致: ' + auditId);
    }

    const seq = nextEventSeq;
    nextEventSeq += 1;
    const envelope = MinimalEventEnvelopeSchema.parse({ ...draftEnv, ledger_seq: seq });
    validateTripleConsistency({ envelope, link: auditLink, body: null });
    envelopes.push(envelope);
    envelopeIndexById.set(auditId, envelopes.length - 1);
    links.set(auditId, auditLink);
    auditEventIds.push(auditId);
    auditEventSeqs.push(seq);
  }

  // ── 闭合：序号分配器与信封最大 seq 一致 ──
  const maxSeq = envelopes.reduce((m, e) => (e.ledger_seq > m ? e.ledger_seq : m), -1);
  if (nextEventSeq !== maxSeq + 1) {
    throw new StorageError('ERR_STORAGE_CORRUPT', 'redaction 批次后账本序号与信封不闭合，已整批放弃');
  }

  return {
    envelopes,
    links,
    bodiesById,
    bodyEventIndex,
    nextEventSeq,
    auditEventIds,
    auditEventSeqs,
    redactedEventIds: changedTargets.map((t) => t.event_id),
  };
}
