/**
 * D3a-4-0 redaction 纯函数层测试（设计 v0.2 §5、§10 验收 1-5）。
 * 覆盖：
 *  1) RedactionEventLink / body_redacted 输入 Schema 的双 target refine 与 strict 反例；
 *  2) Registry body_redacted 生产者投影（family=audit、system-only、目标进关联体、信封零正文）；
 *  3) planEventRedaction 五种 disposition + blocking（missing/corrupt）+ objects 闭包；
 *  4) buildRedactionChanges 墓碑替换、审计草稿、计数对账、sentinel 不复活；
 *  5) 规划后快照篡改（body_id/合法 link/ledger_seq/disposition）整批 ERR_VERSION_CONFLICT；
 *  6) 纯函数不落盘（无存储端口参与）。
 */
import { describe, it, expect } from 'vitest';
import { createEvent, EventTypeEnum, ProposalSchema, type LedgerEvent } from '../schema/events';
import {
  projectLegacyEvent,
  projectLegacyEventDraft,
  validateTripleConsistency,
} from '../schema/event-registry';
import {
  RedactionEventLinkSchema,
  RedactedEventLinkSchema,
  RedactedEventBodySchema,
  OmittedEventBodySchema,
  UnsequencedEventDraftSchema,
  type EventTriple,
} from '../schema/event-layers';
import { parseEventPayloadInput } from '../schema/event-payload-schemas';
import {
  planEventRedaction,
  buildRedactionChanges,
  REDACTION_SYSTEM_OBJECT_ID,
  type RedactionPlan,
} from '../schema/event-redaction';
import { isStorageError, StorageError } from '../storage/errors';

const NOW = '2026-09-16T08:00:00.000Z';
const REDACTION_ID = '8b2a1c3d-4e5f-4a6b-9c8d-0e1f2a3b4c5d';
/** 确定性合法 UUID（版本 4 形状） */
const U = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SENTINEL = '用户私人原话哨兵句-redaction-不得复活-9f3a';

function expectStorageCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (e) {
    expect(isStorageError(e) && (e as StorageError).code === code, (e as Error)?.message).toBe(true);
    return;
  }
  throw new Error(`expected StorageError ${code}, but no throw`);
}

function ev(
  type: Parameters<typeof createEvent>[0],
  objectType: Parameters<typeof createEvent>[2],
  objectId: string,
  payload: Record<string, unknown>,
  extra: {
    proposalId?: string;
    actor?: 'user' | 'ai' | 'system';
    source?: 'user' | 'ai-proposal' | 'ai-inference' | 'system' | 'tool';
  } = {},
): LedgerEvent {
  const e = createEvent(
    type,
    objectId,
    objectType,
    extra.actor ?? 'user',
    extra.source ?? 'user',
    payload,
    extra.proposalId,
  );
  e.timestamp = NOW;
  e.id = U(9000 + seqCounter++);
  return e;
}
let seqCounter = 0;

/** 正式三层（带序号）；身份全部固定，保证测试可重复 */
function formal(e: LedgerEvent, seq: number): EventTriple {
  return projectLegacyEvent(e, {
    ledgerSeq: seq,
    auditToken: U(7000 + seq),
    bodyId: U(8000 + seq),
  });
}

/* --------------------------------- fixtures --------------------------------- */

const OBJ_ACTION = U(101);
const OBJ_COMMITMENT = U(102);
const OBJ_NOTE = U(103);
const OBJ_PROPOSAL_TARGET = U(104);
const MSG_ID = U(105);
const CTX_ID = U(106);
const ERASURE_REQ_ID = U(107);
const PROPOSAL_ID = U(108);

function buildFixtureTriples(): EventTriple[] {
  // seq 0：created action（正文快照 present + lifecycle link）
  const createdAction = formal(
    ev('created', 'action', OBJ_ACTION, {
      object: { id: OBJ_ACTION, type: 'action', title: '晨跑', status: 'active', content: SENTINEL },
    }),
    0,
  );
  // seq 1：updated commitment（delta present + lifecycle link）
  const updatedCommitment = formal(
    ev('updated', 'commitment', OBJ_COMMITMENT, {
      before: { content: '旧承诺' },
      after: { content: '新承诺' },
      changed_fields: ['content'],
    }),
    1,
  );
  // seq 2：archived note（link-only）
  const archivedNote = formal(ev('archived', 'note', OBJ_NOTE, { previous_status: 'active' }), 2);
  // seq 3：proposed insight（proposal body present + candidate link）
  const proposal = ProposalSchema.parse({
    id: PROPOSAL_ID,
    created_at: NOW,
    object_type: 'insight',
    proposed_object: {
      id: OBJ_PROPOSAL_TARGET,
      type: 'insight',
      created_at: NOW,
      updated_at: NOW,
      source: 'ai-proposal',
      confidence: 0.6,
      content: 'AI 候选认识全文',
    },
    rationale: '因为',
    impact: 'low',
  });
  const proposedInsight = formal(
    ev('proposed', 'insight', OBJ_PROPOSAL_TARGET, { proposal }, {
      actor: 'ai',
      source: 'ai-proposal',
      proposalId: PROPOSAL_ID,
    }),
    3,
  );
  // seq 4：message created（conversation link，无 body）
  const messageCreated = formal(
    ev('created', 'message', MSG_ID, {
      thread_id: U(201),
      role: 'user',
      provenance: { source: 'user', provider: null, model: null },
      turn_id: 'turn-1',
      reply_to: null,
      context_used_ref: null,
    }),
    4,
  );
  // seq 5：context_input created（context link，无 body）
  const contextCreated = formal(
    ev('created', 'context_input', CTX_ID, {
      scope_ref: 'global_workspace',
      origin: 'user_statement',
      status: 'active',
      memory_policy: 'temporary',
      effective_sensitivity: 'personal',
      data_categories: ['ordinary'],
      is_current: true,
      reference_kind: 'none',
      source_ref: null,
      is_ai_candidate: false,
    }, { actor: 'system', source: 'system' }),
    5,
  );
  // seq 6：erasure_request created（governance link，无 body；不参与成长对象闭包）
  const erasureCreated = formal(
    ev('created', 'erasure_request', ERASURE_REQ_ID, {
      request_status: 'recorded',
      execution_availability: 'unavailable_until_d3b',
      hard_delete: false,
      scope_kind: 'global',
      subject_ref: 'global',
      target_kinds: ['message'],
      expanded_target_kinds: ['message'],
      coverage_matrix_version: 'gp-erasure-matrix-v1',
      target_policy_version: 'gp-erasure-v1',
      cutoff_generation: 1,
      cutoff_event_seq: 7,
    }),
    6,
  );
  // seq 7：exported（linkless 审计标记）
  const exportedEv = ev('exported', 'document', REDACTION_SYSTEM_OBJECT_ID, {
    object_count: 1, workspace_record_count: 0, governance_record_count: 0,
    event_count: 1, format: 'json',
  }, { actor: 'system', source: 'system' });
  const exportedTriple = formal(exportedEv, 7);

  // seq 8：已擦除目标（redacted body + redacted link）
  const redactedBase = formal(
    ev('created', 'action', U(109), {
      object: { id: U(109), type: 'action', title: '已删行动', status: 'active' },
    }),
    8,
  );
  const redactedTarget: EventTriple = {
    envelope: redactedBase.envelope,
    link: RedactedEventLinkSchema.parse({
      link_kind: 'lifecycle',
      link_status: 'redacted',
      event_id: redactedBase.envelope.event_id,
      event_type: 'created',
      redacted_at: NOW,
      tombstone_token: U(301),
    }),
    body: RedactedEventBodySchema.parse({
      body_id: redactedBase.body!.body_id,
      event_id: redactedBase.envelope.event_id,
      body_kind: 'snapshot',
      payload: null,
      body_status: 'redacted',
      content_sha256: null,
      source_schema_version: redactedBase.body!.source_schema_version,
      created_at: redactedBase.body!.created_at,
      redacted_at: NOW,
    }),
  };

  // seq 9：omitted 目标（present link + omitted_by_export body）
  const omittedBase = formal(
    ev('updated', 'action', U(110), {
      before: { title: 'a' }, after: { title: 'b' }, changed_fields: ['title'],
    }),
    9,
  );
  const omittedTarget: EventTriple = {
    envelope: omittedBase.envelope,
    link: omittedBase.link,
    body: OmittedEventBodySchema.parse({
      body_id: U(8009),
      event_id: omittedBase.envelope.event_id,
      source_schema_version: omittedBase.body!.source_schema_version,
      created_at: omittedBase.envelope.occurred_at,
      body_status: 'omitted_by_export',
      payload: null,
      content_sha256: null,
      omitted_by: 'portable_export',
    }),
  };

  return [
    createdAction,
    updatedCommitment,
    archivedNote,
    proposedInsight,
    messageCreated,
    contextCreated,
    erasureCreated,
    exportedTriple,
    redactedTarget,
    omittedTarget,
  ];
}

function planEvents(triples: EventTriple[], eventIds: string[]): RedactionPlan {
  return planEventRedaction({
    triples,
    scope: { kind: 'events', event_ids: eventIds },
    redaction_id: REDACTION_ID,
  });
}

/* --------------------------- 1) Schema refine 反例 --------------------------- */

describe('D3a-4-0 RedactionEventLink / 输入 Schema 双 target 约束', () => {
  it('link-only（target_body_id=null + target_link_id 非空）与双 target 均合法', () => {
    const linkOnly = RedactionEventLinkSchema.parse({
      link_status: 'present',
      redacted_at: null,
      link_kind: 'redaction',
      event_id: U(1),
      event_type: 'body_redacted',
      target_body_id: null,
      target_link_id: U(2),
      redaction_id: REDACTION_ID,
    });
    expect(linkOnly.target_body_id).toBeNull();
    expect(linkOnly.target_link_id).toBe(U(2));
    const both = RedactionEventLinkSchema.parse({
      link_status: 'present',
      redacted_at: null,
      link_kind: 'redaction',
      event_id: U(1),
      event_type: 'body_redacted',
      target_body_id: 'body-locator-1',
      target_link_id: U(2),
      erasure_request_ref: U(3),
      redaction_id: REDACTION_ID,
    });
    expect(both.target_body_id).toBe('body-locator-1');
  });

  it('双 target 同时为空 → RedactionEventLinkSchema 与严格输入 Schema 双重拒绝', () => {
    expect(RedactionEventLinkSchema.safeParse({
      link_status: 'present', redacted_at: null, link_kind: 'redaction',
      event_id: U(1), event_type: 'body_redacted',
      target_body_id: null,
      redaction_id: REDACTION_ID,
    }).success).toBe(false);
    expectStorageCode(
      () => parseEventPayloadInput('body_redacted', 'document', { target_body_id: null, redaction_id: REDACTION_ID }),
      'ERR_EVENT_UNKNOWN_FIELD',
    );
    expectStorageCode(
      () => parseEventPayloadInput('body_redacted', 'document', {
        target_body_id: null, target_link_id: null, redaction_id: REDACTION_ID,
      }),
      'ERR_EVENT_UNKNOWN_FIELD',
    );
  });

  it('target_link_id 必须是 UUID；credential 枚举封闭；未知字段 strict 拒绝', () => {
    expectStorageCode(
      () => parseEventPayloadInput('body_redacted', 'document', {
        target_body_id: null, target_link_id: 'not-a-uuid', redaction_id: REDACTION_ID,
      }),
      'ERR_EVENT_UNKNOWN_FIELD',
    );
    expectStorageCode(
      () => parseEventPayloadInput('body_redacted', 'document', {
        target_body_id: 'b1', credential_alg_version: 'hmac-md5', redaction_id: REDACTION_ID,
      }),
      'ERR_EVENT_UNKNOWN_FIELD',
    );
    expectStorageCode(
      () => parseEventPayloadInput('body_redacted', 'document', {
        target_body_id: 'b1', reason: '用户自由文本不该出现在这里', redaction_id: REDACTION_ID,
      }),
      'ERR_EVENT_UNKNOWN_FIELD',
    );
    expectStorageCode(
      () => parseEventPayloadInput('body_redacted', 'document', {
        target_body_id: 'b1', object_id: U(9), redaction_id: REDACTION_ID,
      }),
      'ERR_EVENT_UNKNOWN_FIELD',
    );
  });
});

/* ------------------------ 2) Registry body_redacted 投影 ------------------------ */

describe('D3a-4-0 Registry body_redacted 生产者', () => {
  function redactionEvent(payload: Record<string, unknown>, actor: 'user' | 'system' = 'system'): LedgerEvent {
    const e = createEvent(
      'body_redacted',
      REDACTION_SYSTEM_OBJECT_ID,
      'document',
      actor,
      actor === 'system' ? 'system' : 'user',
      payload,
    );
    e.timestamp = NOW;
    e.id = U(6001);
    return e;
  }

  it('body+link 擦除审计：family=audit、目标进 redaction 关联体、信封只有算法位、无内容体', () => {
    const t = projectLegacyEventDraft(
      redactionEvent({
        target_body_id: 'body-locator-9',
        target_link_id: U(6002),
        erasure_request_ref: U(6003),
        credential_alg_version: 'none',
        redaction_id: REDACTION_ID,
      }),
      { auditToken: U(6004) },
    );
    UnsequencedEventDraftSchema.parse(t.envelope);
    expect(t.envelope.ledger_seq).toBeNull();
    expect(t.envelope.event_type_family).toBe('audit');
    expect(t.envelope.event_type_envelope_safe).toBe('body_redacted');
    expect(t.envelope.actor_class).toBe('system');
    expect(t.envelope.source_class).toBe('system');
    expect(t.envelope.has_link_body).toBe(true);
    expect(t.envelope.has_content_body).toBe(false);
    expect(t.envelope.audit_metadata).toEqual({
      metadata_kind: 'body_redacted',
      credential_alg_version: 'none',
    });
    expect(t.link).toMatchObject({
      link_kind: 'redaction',
      link_status: 'present',
      target_body_id: 'body-locator-9',
      target_link_id: U(6002),
      erasure_request_ref: U(6003),
    });
    expect(t.body).toBeNull();
    validateTripleConsistency(t);
    // 信封序列化不含任何目标定位符之外的人生内容
    expect(JSON.stringify(t.envelope)).not.toContain('body-locator-9');
    expect(JSON.stringify(t.envelope)).not.toContain(U(6002));
  });

  it('link-only 审计（target_body_id=null）合法；缺省 credential 落为 none', () => {
    const t = projectLegacyEventDraft(
      redactionEvent({ target_body_id: null, target_link_id: U(6002), redaction_id: REDACTION_ID }),
      { auditToken: U(6005) },
    );
    expect((t.link as { target_body_id: string | null }).target_body_id).toBeNull();
    expect(t.envelope.audit_metadata).toEqual({
      metadata_kind: 'body_redacted',
      credential_alg_version: 'none',
    });
    validateTripleConsistency(t);
  });

  it('非 system actor/source 伪造 body_redacted → 拒绝', () => {
    expectStorageCode(
      () => projectLegacyEventDraft(redactionEvent({ target_body_id: 'b1', redaction_id: REDACTION_ID }, 'user')),
      'ERR_EVENT_UNREGISTERED',
    );
  });

  it('Registry 完备性：EventType 共 19 个，body_redacted 已登记且在信封白名单', () => {
    expect(EventTypeEnum.options).toHaveLength(19);
    expect(EventTypeEnum.options).toContain('body_redacted');
  });
});

/* --------------------------- 3) planEventRedaction --------------------------- */

describe('D3a-4-0 planEventRedaction 定性与闭包', () => {
  it('五种正常 disposition 正确分类，target 定位符冻结', () => {
    const triples = buildFixtureTriples();
    const ids = {
      bodyAndLink: triples[0].envelope.event_id,
      linkOnly: triples[2].envelope.event_id,
      already: triples[8].envelope.event_id,
      omitted: triples[9].envelope.event_id,
      nothing: triples[7].envelope.event_id,
    };
    const plan = planEvents(triples, [
      ids.bodyAndLink, ids.linkOnly, ids.already, ids.omitted, ids.nothing,
    ]);
    const byId = new Map(plan.targets.map((t) => [t.event_id, t]));
    expect(byId.get(ids.bodyAndLink)!.disposition).toBe('redact_body_and_link');
    expect(byId.get(ids.bodyAndLink)!.target_body_id).toBe(triples[0].body!.body_id);
    expect(byId.get(ids.bodyAndLink)!.target_link_id).toBe(ids.bodyAndLink);
    expect(byId.get(ids.linkOnly)!.disposition).toBe('redact_link_only');
    expect(byId.get(ids.linkOnly)!.target_body_id).toBeNull();
    expect(byId.get(ids.linkOnly)!.target_link_id).toBe(ids.linkOnly);
    expect(byId.get(ids.already)!.disposition).toBe('already_redacted');
    expect(byId.get(ids.omitted)!.disposition).toBe('target_omitted');
    expect(byId.get(ids.nothing)!.disposition).toBe('nothing_to_redact');
    expect(plan.counts).toEqual({
      requested: 5, changed: 2, already_redacted: 1, target_omitted: 1,
      nothing_to_redact: 1, blocking: 0,
    });
    // 按 ledger_seq 升序
    const seqs = plan.targets.map((t) => t.ledger_seq);
    expect([...seqs]).toEqual([...seqs].sort((a, b) => a - b));
  });

  it('显式事件不存在 → envelope_missing，整规划 fail-closed（ERR_NOT_FOUND）', () => {
    const triples = buildFixtureTriples();
    try {
      planEvents(triples, [U(4040)]);
      throw new Error('expected throw');
    } catch (e) {
      expect(isStorageError(e)).toBe(true);
      expect((e as StorageError).code).toBe('ERR_NOT_FOUND');
      expect((e as StorageError).details).toMatchObject({
        blocking: [{ event_id: U(4040), disposition: 'envelope_missing' }],
      });
    }
  });

  it('损坏三层（信封声称有 body 但 body 缺失）→ corrupt_triple 阻断', () => {
    const triples = buildFixtureTriples();
    const corrupt: EventTriple = {
      envelope: { ...triples[1].envelope, has_content_body: true },
      link: triples[1].link,
      body: null,
    };
    expectStorageCode(
      () => planEvents([...triples, corrupt], [corrupt.envelope.event_id]),
      'ERR_EVENT_CORRUPT',
    );
  });

  it('一个 blocking 目标毒化整批：同批合法目标也不出现在计划里', () => {
    const triples = buildFixtureTriples();
    let threw = false;
    try {
      planEvents(triples, [triples[0].envelope.event_id, U(4041)]);
    } catch (e) {
      threw = true;
      expect(isStorageError(e)).toBe(true);
    }
    expect(threw).toBe(true);
  });

  it('objects 闭包：lifecycle/conversation/context 按 object_id、candidate 按 proposal_id；治理关联不命中', () => {
    const triples = buildFixtureTriples();
    const plan = planEventRedaction({
      triples,
      scope: {
        kind: 'objects',
        object_ids: [OBJ_ACTION, MSG_ID, CTX_ID, ERASURE_REQ_ID],
        proposal_ids: [PROPOSAL_ID],
      },
      redaction_id: REDACTION_ID,
    });
    const hit = new Set(plan.targets.map((t) => t.event_id));
    expect(hit.has(triples[0].envelope.event_id)).toBe(true); // created action
    expect(hit.has(triples[4].envelope.event_id)).toBe(true); // message
    expect(hit.has(triples[5].envelope.event_id)).toBe(true); // context
    expect(hit.has(triples[3].envelope.event_id)).toBe(true); // proposed（proposal_id 命中）
    expect(hit.has(triples[6].envelope.event_id)).toBe(false); // governance 不随对象闭包
    expect(hit.has(triples[7].envelope.event_id)).toBe(false); // exported
    // updated commitment 的 object_id 不在范围
    expect(hit.has(triples[1].envelope.event_id)).toBe(false);
  });

  it('确定性：redaction_id 不影响目标解析；重复 event_id 去重', () => {
    const triples = buildFixtureTriples();
    const id = triples[0].envelope.event_id;
    const a = planEvents(triples, [id, id]);
    const b = planEventRedaction({
      triples,
      scope: { kind: 'events', event_ids: [id] },
      redaction_id: U(9999),
    });
    expect(a.counts.requested).toBe(1);
    expect(a.targets).toEqual(b.targets);
  });

  it('非法 redaction_id → ERR_PAYLOAD', () => {
    const triples = buildFixtureTriples();
    expectStorageCode(
      () => planEventRedaction({
        triples,
        scope: { kind: 'events', event_ids: [triples[0].envelope.event_id] },
        redaction_id: 'not-uuid',
      }),
      'ERR_PAYLOAD',
    );
  });
});

/* -------------------------- 4) buildRedactionChanges -------------------------- */

describe('D3a-4-0 buildRedactionChanges 墓碑与审计草稿', () => {
  it('混合批次：body/link 墓碑形状正确，每目标一条 body_redacted 草稿，计数闭合', () => {
    const triples = buildFixtureTriples();
    // seq0 body+link、seq2 link-only、seq8 already、seq9 omitted、seq7 nothing
    const plan = planEvents(triples, [
      triples[0].envelope.event_id,
      triples[2].envelope.event_id,
      triples[8].envelope.event_id,
      triples[9].envelope.event_id,
      triples[7].envelope.event_id,
    ]);

    let counter = 5000;
    const changes = buildRedactionChanges(plan, triples, {
      now: NOW,
      randomUuid: () => U(counter++),
    });

    // redaction_id 唯一来源是 plan，显式回传（调用期关联，不落永久记录）
    expect(changes.redaction_id).toBe(REDACTION_ID);
    expect(changes.changed_event_ids).toEqual([
      triples[0].envelope.event_id,
      triples[2].envelope.event_id,
    ]);
    expect(changes.expected).toEqual({
      changed_targets: 2,
      bodies_redacted: 1,
      links_redacted: 2,
      audit_envelopes: 2,
    });
    expect(changes.replacements.bodies).toHaveLength(1);
    expect(changes.replacements.links).toHaveLength(2);
    expect(changes.audit_triples).toHaveLength(2);

    // body 墓碑：保留形状事实，正文/哈希摘除
    const bodyTomb = changes.replacements.bodies[0];
    expect(bodyTomb.event_id).toBe(triples[0].envelope.event_id);
    expect(bodyTomb.body_id).toBe(triples[0].body!.body_id);
    expect(bodyTomb.body_kind).toBe('snapshot');
    expect(bodyTomb.body_status).toBe('redacted');
    expect(bodyTomb.payload).toBeNull();
    expect(bodyTomb.content_sha256).toBeNull();
    expect(bodyTomb.redacted_at).toBe(NOW);
    expect(bodyTomb.created_at).toBe(triples[0].body!.created_at);
    expect(bodyTomb.source_schema_version).toBe(triples[0].body!.source_schema_version);

    // link 墓碑：只剩支系/类型形状 + 随机 token，不含 object_id 等关系
    for (const tomb of changes.replacements.links) {
      expect(tomb.link_status).toBe('redacted');
      expect(tomb.redacted_at).toBe(NOW);
      expect(Object.hasOwn(tomb, 'object_id')).toBe(false);
      expect(Object.hasOwn(tomb, 'proposal_id')).toBe(false);
      expect(Object.hasOwn(tomb, 'idempotency_key')).toBe(false);
      expect(tomb.tombstone_token).toMatch(/^00000000-0000-4000-8000-/);
      const serialized = JSON.stringify(tomb);
      expect(serialized).not.toContain(SENTINEL);
    }

    // 审计草稿：按目标 seq 升序、seq 未分配、全部过严格 Schema 与一致性闸门
    const auditLinks = changes.audit_triples.map((t) => t.link as {
      target_body_id: string | null;
      target_link_id: string;
    });
    expect(auditLinks[0]).toMatchObject({
      target_body_id: triples[0].body!.body_id,
      target_link_id: triples[0].envelope.event_id,
    });
    expect(auditLinks[1]).toMatchObject({
      target_body_id: null,
      target_link_id: triples[2].envelope.event_id,
    });
    for (const draft of changes.audit_triples) {
      UnsequencedEventDraftSchema.parse(draft.envelope);
      expect(draft.envelope.ledger_seq).toBeNull();
      expect(draft.envelope.event_type_envelope_safe).toBe('body_redacted');
      expect(draft.envelope.event_type_family).toBe('audit');
      expect(draft.body).toBeNull();
      validateTripleConsistency(draft);
      // 审计三层不得复活被擦正文
      expect(JSON.stringify(draft)).not.toContain(SENTINEL);
    }
  });

  it('全 no-op 计划（already/omitted/nothing）→ 零变更、零草稿', () => {
    const triples = buildFixtureTriples();
    const plan = planEvents(triples, [
      triples[8].envelope.event_id,
      triples[9].envelope.event_id,
      triples[7].envelope.event_id,
    ]);
    const changes = buildRedactionChanges(plan, triples, {
      now: NOW,
      randomUuid: () => U(5100),
    });
    expect(changes.expected.changed_targets).toBe(0);
    expect(changes.replacements.bodies).toHaveLength(0);
    expect(changes.replacements.links).toHaveLength(0);
    expect(changes.audit_triples).toHaveLength(0);
    expect(changes.changed_event_ids).toEqual([]);
  });

  it('注入相同随机源时结果逐字节稳定（重放不重复擦的依据是三层当前态，非 redaction_id）', () => {
    const triples = buildFixtureTriples();
    const plan = planEvents(triples, [triples[2].envelope.event_id]);
    const mk = () => {
      let n = 5200;
      return buildRedactionChanges(plan, triples, {
        now: NOW,
        randomUuid: () => U(n++),
      });
    };
    expect(JSON.stringify(mk())).toBe(JSON.stringify(mk()));
  });

  it('plan 与 triples 快照不一致（目标消失）→ ERR_VERSION_CONFLICT 整批拒绝', () => {
    const triples = buildFixtureTriples();
    const plan = planEvents(triples, [triples[0].envelope.event_id]);
    expectStorageCode(
      () => buildRedactionChanges(plan, triples.slice(1), { now: NOW }),
      'ERR_VERSION_CONFLICT',
    );
  });

  it('redaction_id 唯一来源是 plan：结果回传 plan.redaction_id，opts 不再接受第二份', () => {
    const triples = buildFixtureTriples();
    const otherId = U(6600);
    const plan = planEventRedaction({
      triples,
      scope: { kind: 'events', event_ids: [triples[0].envelope.event_id] },
      redaction_id: otherId,
    });
    const changes = buildRedactionChanges(plan, triples, {
      now: NOW,
      randomUuid: () => U(6610),
    });
    expect(changes.redaction_id).toBe(otherId);
  });
});

/* -------- 5) 规划后快照篡改：构造器必须整批拒绝、不返回部分 changes（P0） -------- */

describe('D3a-4-0 buildRedactionChanges 快照一致性闸门', () => {
  /** 规划后篡改 triples[0]（redact_body_and_link 目标），构造必须 ERR_VERSION_CONFLICT */
  function assertTamperRejected(mutate: (cloned: EventTriple[]) => void, field: string) {
    const triples = buildFixtureTriples();
    const targetId = triples[0].envelope.event_id;
    const plan = planEvents(triples, [targetId, triples[2].envelope.event_id]);
    const tampered = structuredClone(triples);
    mutate(tampered);
    try {
      const result = buildRedactionChanges(plan, tampered, {
        now: NOW,
        randomUuid: () => U(7000),
      });
      throw new Error(`expected ERR_VERSION_CONFLICT(${field})，却返回 ${JSON.stringify(result.expected)}`);
    } catch (e) {
      expect(isStorageError(e), (e as Error)?.message).toBe(true);
      const err = e as StorageError;
      expect(err.code).toBe('ERR_VERSION_CONFLICT');
      expect(err.details).toMatchObject({ event_id: targetId, field });
    }
    // 原始 triples 未被污染，同 plan 仍可正常构造（证明拒绝发生在任何变更产出之前）
    const ok = buildRedactionChanges(plan, triples, { now: NOW, randomUuid: () => U(7100) });
    expect(ok.expected.changed_targets).toBe(2);
  }

  it('规划后替换 present body_id → 整批拒绝（target_body_id 漂移）', () => {
    assertTamperRejected((cloned) => {
      cloned[0].body = { ...cloned[0].body!, body_id: U(7701) } as EventTriple['body'];
    }, 'target_body_id');
  });

  it('规划后替换为另一合法 link（改 object_id）→ 整批拒绝（link 指纹漂移）', () => {
    assertTamperRejected((cloned) => {
      cloned[0].link = { ...cloned[0].link!, object_id: U(7702) } as EventTriple['link'];
    }, 'link');
  });

  it('规划后修改 ledger_seq → 整批拒绝（seq 漂移）', () => {
    assertTamperRejected((cloned) => {
      cloned[0].envelope = { ...cloned[0].envelope, ledger_seq: 999 };
    }, 'ledger_seq');
  });

  it('规划后改变 disposition（present 目标被换成已擦除态）→ 整批拒绝', () => {
    assertTamperRejected((cloned) => {
      const t = cloned[0];
      t.body = RedactedEventBodySchema.parse({
        ...t.body!,
        payload: null,
        content_sha256: null,
        body_status: 'redacted',
        redacted_at: NOW,
      });
      t.link = RedactedEventLinkSchema.parse({
        link_kind: 'lifecycle',
        link_status: 'redacted',
        event_id: t.envelope.event_id,
        event_type: 'created',
        redacted_at: NOW,
        tombstone_token: U(7704),
      });
    }, 'disposition');
  });
});
