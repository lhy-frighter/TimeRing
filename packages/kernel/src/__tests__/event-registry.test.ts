/**
 * D3a-0-hardening EventRegistry / 三层投影 / ProposalRecord 测试。
 * 覆盖出口标准：19 个 EventType 全登记、生产投影路径强制严格 Schema（输入先 parse、
 * link/body 真 parse）、八支 present + redacted 关联体 strict、永久信封无开放字段与
 * 身份关系/正文、5 个指定错误形状反例、sentinel 穿透、篡改矩阵、P1-1 null 语义、
 * P1-2 正式/draft 信封分型、ProposalRecord 可晋升白名单。
 */
import { describe, it, expect } from 'vitest';
import {
  createEvent,
  createGovernanceDecisionEvent,
  EventTypeEnum,
  ProposalSchema,
  type LedgerEvent,
} from '../schema/events';
import {
  EVENT_REGISTRY,
  assertRegistryComplete,
  projectLegacyEvent,
  projectLegacyEventDraft,
  sourceToClass,
  validateTripleConsistency,
} from '../schema/event-registry';
import {
  EventLinkBodySchema,
  EventBodySchema,
  MinimalEventEnvelopeSchema,
  UnsequencedEventDraftSchema,
  RedactedEventLinkSchema,
  ENVELOPE_SAFE_EVENT_TYPES,
  isLinklessAuditEnvelope,
} from '../schema/event-layers';
import { parseEventPayloadInput } from '../schema/event-payload-schemas';
import {
  ProposalRecordSchema,
  PromotableGrowthObjectTypeEnum,
  PROMOTABLE_GROWTH_OBJECT_TYPES,
  validateProposedObject,
  canTransitionProposal,
  isTerminalProposalStatus,
  transitionProposalRecord,
  type ProposalRecord,
} from '../schema/proposal-record';
import { isStorageError, StorageError } from '../storage/errors';

const NOW = '2026-09-09T08:00:00.000Z';
const ID = () => crypto.randomUUID();

function ev(
  type: Parameters<typeof createEvent>[0],
  objectType: Parameters<typeof createEvent>[2],
  payload: Record<string, unknown>,
  extra: {
    proposalId?: string;
    idem?: string;
    actor?: 'user' | 'ai' | 'system';
    source?: 'user' | 'ai-proposal' | 'ai-inference' | 'system' | 'tool';
  } = {},
): LedgerEvent {
  const e = createEvent(
    type,
    ID(),
    objectType,
    extra.actor ?? 'user',
    extra.source ?? 'user',
    payload,
    extra.proposalId,
  );
  e.timestamp = NOW;
  if (extra.idem) e.idempotency_key = extra.idem;
  return e;
}

function project(e: LedgerEvent) {
  return projectLegacyEvent(e, { ledgerSeq: 1, auditToken: ID(), bodyId: ID() });
}

/** hardening-2：EventBody 三态判别联合，领域投影路径只产生 present 体；测试断言前显式收窄 */
function presentBody(t: ReturnType<typeof project>) {
  if (t.body && t.body.body_status === 'present') return t.body;
  throw new Error('期望 present 内容体，实际: ' + (t.body?.body_status ?? 'null'));
}

/** 合法最小成长对象（insight；status/tags 有默认值，confidence 必填可空） */
function minimalInsight(over: Record<string, unknown> = {}) {
  return {
    id: ID(),
    type: 'insight' as const,
    created_at: NOW,
    updated_at: NOW,
    source: 'ai-proposal' as const,
    confidence: 0.7,
    content: '候选认识',
    ...over,
  };
}

/** 永久信封上禁止出现的身份关系/正文字段名（顶层） */
const FORBIDDEN_ENVELOPE_KEYS = [
  'object_id', 'proposal_id', 'idempotency_key', 'thread_id', 'turn_id',
  'subject_ref', 'scope_ref', 'content', 'object_snapshot', 'old_object',
  'before', 'after', 'proposal', 'filename', 'content_hash', 'safe_fields',
];

function assertEnvelopeClean(envelope: Record<string, unknown>) {
  for (const k of FORBIDDEN_ENVELOPE_KEYS) {
    expect(Object.hasOwn(envelope, k)).toBe(false);
  }
  // 信封键集合封闭（MinimalEventEnvelopeSchema.strict 已保证，这里再断言一次）
  expect(Object.keys(envelope).sort()).toEqual(
    [
      'actor_class', 'audit_metadata', 'audit_token', 'envelope_schema_version',
      'event_id', 'event_type_envelope_safe', 'event_type_family', 'has_content_body',
      'has_link_body', 'ledger_seq', 'occurred_at', 'source_class',
    ].sort(),
  );
}

function expectStorageCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (e) {
    expect(isStorageError(e) && (e as StorageError).code === code).toBe(true);
    return;
  }
  throw new Error(`expected StorageError ${code}, but no throw`);
}

describe('D3a-0-hardening EventRegistry 完备性', () => {
  it('覆盖 EventTypeEnum 全部 19 个成员，envelopeSafeType 与白名单一致，每项真带三层 Schema', () => {
    expect(EventTypeEnum.options).toHaveLength(19);
    assertRegistryComplete();
    for (const t of EventTypeEnum.options) {
      expect(EVENT_REGISTRY[t]).toBeDefined();
      const safe = (ENVELOPE_SAFE_EVENT_TYPES as readonly string[]).includes(t);
      expect(EVENT_REGISTRY[t].envelopeSafeType).toBe(safe);
      expect(EVENT_REGISTRY[t].envelopeSchema).toBe(MinimalEventEnvelopeSchema);
      expect(EVENT_REGISTRY[t].linkSchema).toBe(EventLinkBodySchema);
      expect(EVENT_REGISTRY[t].bodySchema).toBe(EventBodySchema);
    }
    expect(Object.keys(EVENT_REGISTRY).sort()).toEqual([...EventTypeEnum.options].sort());
  });

  it('imported 标记为当前无生产者（reserved）', () => {
    expect(EVENT_REGISTRY.imported.hasProducer).toBe(false);
    expect(EVENT_REGISTRY.created.hasProducer).toBe(true);
  });
});

describe('D3a-0-hardening 成长生命周期事件投影', () => {
  const obj = { id: ID(), type: 'action', title: '晨跑', status: 'active' };

  it('created：对象快照进内容体（含 sha256），关系进关联体，信封干净', () => {
    const t = project(ev('created', 'action', { object: obj, supersedes: ID() }));
    expect(t.envelope.event_type_family).toBe('lifecycle');
    expect(t.envelope.event_type_envelope_safe).toBeNull();
    expect(t.link?.link_kind).toBe('lifecycle');
    expect(presentBody(t).body_kind).toBe('snapshot');
    expect(t.body?.body_status).toBe('present');
    expect(presentBody(t).payload).toMatchObject({ object: obj });
    expect(presentBody(t).content_sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(presentBody(t).redacted_at).toBeNull();
    assertEnvelopeClean(t.envelope as unknown as Record<string, unknown>);
  });

  it('updated：before/after 进内容体，changed_fields 进可擦关联体', () => {
    const t = project(ev('updated', 'commitment', {
      before: { content: '旧' }, after: { content: '新' }, changed_fields: ['content'],
    }));
    expect(presentBody(t).body_kind).toBe('delta');
    expect(presentBody(t).payload).toMatchObject({ before: { content: '旧' } });
    expect((t.link as Record<string, unknown>).changed_fields).toEqual(['content']);
    assertEnvelopeClean(t.envelope as unknown as Record<string, unknown>);
  });

  it('P1-1：after 中显式 null（解除关联）必须保留，不做全局 null 剔除', () => {
    const t = project(ev('updated', 'action', {
      before: { commitment_ref_id: 'x' },
      after: { commitment_ref_id: null },
      changed_fields: ['commitment_ref_id'],
    }));
    expect((t.body?.payload as { after: { commitment_ref_id: null } }).after.commitment_ref_id).toBeNull();
  });

  it('撤回 updated 的自由文本 reason 进内容体而非信封', () => {
    const t = project(ev('updated', 'commitment', {
      before: { commitment_status: 'active' },
      after: { commitment_status: 'withdrawn' },
      changed_fields: ['commitment_status'],
      reason: '我重新考虑了',
    }));
    expect(t.body?.payload).toMatchObject({ reason: '我重新考虑了' });
    expect(JSON.stringify(t.envelope)).not.toContain('重新考虑');
  });

  it('archived/soft_deleted/restored：状态字段进关联体，无内容体', () => {
    for (const [type, payload] of [
      ['archived', { previous_status: 'active' }],
      ['soft_deleted', { previous_status: 'active' }],
      ['restored', {}],
    ] as const) {
      const t = project(ev(type, 'note', payload));
      expect(t.body).toBeNull();
      expect(t.envelope.has_content_body).toBe(false);
      expect(t.link).not.toBeNull();
    }
  });

  it('superseded（kernel）：new_object_id 进关联体，old_object 全文进内容体', () => {
    const t = project(ev('superseded', 'reflection', {
      new_object_id: ID(), old_object: { ...obj, content: '旧理解全文' },
    }));
    expect(t.link?.link_kind).toBe('lifecycle');
    expect((t.link as Record<string, unknown>).new_object_id).toBeTruthy();
    expect(t.body?.payload).toMatchObject({ old_object: expect.any(Object) });
  });

  it('superseded（reflection 修订）：from_version/series_id 均在可擦关联体', () => {
    const t = project(ev('superseded', 'reflection', { from_version: 1, series_id: ID() }));
    expect((t.link as Record<string, unknown>).from_version).toBe(1);
    expect((t.link as Record<string, unknown>).series_id).toBeTruthy();
    expect(t.body).toBeNull();
  });

  it('hard_deleted：对象全文快照与理由进内容体，级联 ID 进关联体', () => {
    const t = project(ev('hard_deleted', 'document', {
      object_snapshot: { ...obj, content: '全文' },
      cascade_deleted_artifacts: [ID()],
      reason: '用户删除文档及派生物',
    }));
    expect(presentBody(t).body_kind).toBe('snapshot');
    expect(presentBody(t).payload).toMatchObject({ object_snapshot: expect.any(Object) });
    expect(Array.isArray((t.link as Record<string, unknown>).cascade_object_ids)).toBe(true);
  });

  it('document_imported：filename/content_hash 进内容体，格式/计数进关联体', () => {
    const t = project(ev('document_imported', 'document', {
      filename: '我的日记.md', format: 'markdown', file_size: 120,
      content_hash: 'sha256:' + 'a'.repeat(64), heading_count: 3, paragraph_count: 8,
    }));
    expect(t.body?.payload).toMatchObject({ filename: '我的日记.md' });
    expect((t.link as Record<string, unknown>).format).toBe('markdown');
    expect(JSON.stringify(t.envelope)).not.toContain('日记');
  });

  it('artifact_generated / derived_deleted：关系与固定词表/布尔进关联体', () => {
    const a = project(ev('artifact_generated', 'derived_artifact', {
      artifact_type: 'summary', source_document_id: ID(), model_used: null, version: 1,
    }));
    expect(a.body).toBeNull();
    expect((a.link as Record<string, unknown>).source_document_id).toBeTruthy();
    const d = project(ev('derived_deleted', 'derived_artifact', {
      source_document_id: ID(), reason: '原始文档删除，派生删除', hard_delete: false,
    }));
    expect((d.link as Record<string, unknown>).hard_delete).toBe(false);
  });
});

describe('D3a-0-hardening 候选事件投影', () => {
  function proposal() {
    return ProposalSchema.parse({
      id: ID(),
      created_at: NOW,
      object_type: 'insight',
      proposed_object: minimalInsight({ content: 'AI 候选认识全文' }),
      rationale: '因为',
      impact: 'low',
    });
  }

  it('proposed：完整提案进内容体，proposal_id 进关联体', () => {
    const p = proposal();
    const t = project(ev('proposed', 'insight', { proposal: p }, { actor: 'ai', source: 'ai-proposal' }));
    expect(t.envelope.event_type_family).toBe('candidate');
    expect(t.envelope.actor_class).toBe('ai');
    expect(presentBody(t).body_kind).toBe('proposal');
    expect((t.link as Record<string, unknown>).proposal_id).toBe(p.id);
    assertEnvelopeClean(t.envelope as unknown as Record<string, unknown>);
  });

  it('confirmed：确认对象快照进内容体；rejected/deferred 理由与时间各归其位', () => {
    const pid = ID();
    const c = project(ev('confirmed', 'insight', {
      proposal_id: pid, object: minimalInsight(),
    }, { proposalId: pid }));
    expect(presentBody(c).body_kind).toBe('snapshot');
    const r = project(ev('rejected', 'insight', { proposal_id: pid, reason: '不认同' }, { proposalId: pid }));
    expect(r.body?.payload).toMatchObject({ reason: '不认同' });
    const d = project(ev('deferred', 'insight', {
      proposal_id: pid, deferred_at: NOW, review_after: NOW, reason: null,
    }, { proposalId: pid }));
    expect((d.link as Record<string, unknown>).review_after).toBe(NOW);
    // P1-1 逐事件决定：deferred reason:null = 无理由，不产生内容体
    expect(d.body).toBeNull();
  });
});

describe('D3a-0-hardening 对话/情境/迁移/治理事件投影', () => {
  it('消息 created：全部为关系与枚举，无内容体', () => {
    const t = project(ev('created', 'message', {
      thread_id: ID(), role: 'user',
      provenance: { source: 'user', provider: null, model: null },
      turn_id: 'turn-1', reply_to: null, context_used_ref: null,
    }));
    expect(t.envelope.event_type_family).toBe('conversation');
    expect(t.body).toBeNull();
    expect(t.link?.link_kind).toBe('conversation');
    assertEnvelopeClean(t.envelope as unknown as Record<string, unknown>);
  });

  it('线程改名 updated：changed_fields 进关联体，标题值不落任何层', () => {
    const t = project(ev('updated', 'conversation_thread', { changed_fields: ['title'] }));
    expect((t.link as Record<string, unknown>).changed_fields).toEqual(['title']);
    expect(t.body).toBeNull();
  });

  it('轮次 updated（完成/异常收口）关系与枚举正确分层', () => {
    const done = project(ev('updated', 'conversation_turn', {
      turn_id: 't', from: 'model_running', to: 'completed',
      assistant_message_id: ID(), request_id: 'req-1',
      changed_fields: ['turn_status', 'assistant_message_id', 'request_id', 'completed_at'],
    }, { actor: 'system', source: 'system' }));
    expect((done.link as Record<string, unknown>).request_id).toBe('req-1');
    expect((done.link as Record<string, unknown>).to).toBe('completed');
    const fail = project(ev('updated', 'conversation_turn', {
      turn_id: 't', from: 'model_running', to: 'failed', error_code: 'ERR_NETWORK',
      changed_fields: ['turn_status'],
    }, { actor: 'system', source: 'system' }));
    expect((fail.link as Record<string, unknown>).error_code).toBe('ERR_NETWORK');
  });

  it('情境 created/updated：scope 与敏感类别进关联体（合法封闭枚举值）', () => {
    const c = project(ev('created', 'context_input', {
      scope_ref: 'conversation_thread:' + ID(), origin: 'source_material', status: 'active',
      memory_policy: 'temporary', effective_sensitivity: 'sensitive',
      data_categories: ['dialogue_raw'], is_current: true,
      reference_kind: 'none', source_ref: ID(), is_ai_candidate: false,
    }, { actor: 'system', source: 'system' }));
    expect(c.envelope.event_type_family).toBe('context');
    expect((c.link as Record<string, unknown>).scope_ref).toContain('conversation_thread:');
    expect((c.link as Record<string, unknown>).is_current).toBe(true);
    const u = project(ev('updated', 'context_input', {
      changed_fields: ['is_current', 'status'], scope_ref: 'global_workspace',
      superseded_context_id: ID(), superseded_by: ID(), effective_at: NOW, to: 'superseded',
    }, { actor: 'system', source: 'system' }));
    expect((u.link as Record<string, unknown>).superseded_by).toBeTruthy();
    expect((u.link as Record<string, unknown>).to).toBe('superseded');
  });

  it('迁移 created/updated/failed：family=migration，阶段/错误进关联体', () => {
    const c = project(ev('created', 'migration_ledger', {
      current_stage: 'not_started', policy_version: 'gp-migration-v1',
    }, { actor: 'system', source: 'system' }));
    expect(c.envelope.event_type_family).toBe('migration');
    expect((c.link as Record<string, unknown>).migration_id).toBeTruthy();
    const f = project(ev('updated', 'migration_ledger', {
      from: 'copying', to: 'failed', kind: 'fail', version: 3,
      error_code: 'ERR_CHECKSUM', error_step: 'verify',
    }, { actor: 'system', source: 'system' }));
    expect((f.link as Record<string, unknown>).error_step).toBe('verify');
  });

  it('擦除请求 created 走治理支系，target_kinds 等全部进可擦关联体', () => {
    const t = project(ev('created', 'erasure_request', {
      request_status: 'recorded', execution_availability: 'unavailable_until_d3b',
      hard_delete: false, scope_kind: 'conversation_thread', subject_ref: 'conversation_thread:' + ID(),
      target_kinds: ['message'], expanded_target_kinds: ['message', 'conversation_turn'],
      coverage_matrix_version: 'gp-erasure-matrix-v1', target_policy_version: 'gp-erasure-v1',
      cutoff_generation: 12, cutoff_event_seq: 34,
    }));
    expect(t.link?.link_kind).toBe('governance');
    expect((t.link as Record<string, unknown>).target_kinds).toEqual(['message']);
    expect((t.link as Record<string, unknown>).request_status).toBe('recorded');
  });

  it('治理决定（三类判别联合）逐字段白名单投影，信封无 subject_ref/policy_version', () => {
    for (const input of [
      { governance_kind: 'data_consent' as const, subject_ref: 'model:deepseek', scope_ref: 'this-thread',
        decision: 'allow', policy_version: 'gp-consent-v1', provider: 'deepseek',
        data_categories: ['dialogue_raw'], memory_policy: 'temporary' as const },
      { governance_kind: 'memory_policy' as const, subject_ref: 'device', scope_ref: 'device',
        decision: 'candidate', policy_version: 'gp-consent-v1', policy: 'candidate' as const },
      { governance_kind: 'exit_choice' as const, subject_ref: 'candidate:' + ID(), scope_ref: 'this-candidate',
        decision: 'record_only', policy_version: 'gp-consent-v1', choice: 'record_only',
        choice_scope: 'candidate' as const },
    ]) {
      const e = createGovernanceDecisionEvent(input, { actor: 'user' });
      const t = project(e);
      expect(t.envelope.event_type_family).toBe('governance');
      expect(t.link?.link_kind).toBe('governance');
      expect((t.link as Record<string, unknown>).policy_version).toBe('gp-consent-v1');
      expect(t.envelope.audit_metadata).toBeNull();
      expect(JSON.stringify(t.envelope)).not.toContain('subject_ref');
      expect(JSON.stringify(t.envelope)).not.toContain('gp-consent-v1');
    }
  });

  it('exported：family=export，精确类型与严格 audit_metadata 留信封，无关联/内容体', () => {
    const t = project(ev('exported', 'document', {
      object_count: 1, workspace_record_count: 2, governance_record_count: 0,
      event_count: 3, format: 'json',
    }, { actor: 'system', source: 'system' }));
    expect(t.envelope.event_type_family).toBe('export');
    expect(t.envelope.event_type_envelope_safe).toBe('exported');
    expect(t.envelope.audit_metadata).toMatchObject({
      metadata_kind: 'export', format: 'json', object_count: 1, event_count: 3,
      workspace_record_count: 2, governance_record_count: 0,
    });
    expect(t.link).toBeNull();
    expect(t.body).toBeNull();
  });
});

describe('D3a-0-hardening 严格输入 Schema：5 个指定错误形状反例', () => {
  it('反例1：created(action) 夹带 before/after → 拒绝', () => {
    expectStorageCode(
      () => project(ev('created', 'action', { object: { id: 'x' }, before: {}, after: {} })),
      'ERR_EVENT_UNKNOWN_FIELD',
    );
  });

  it('反例2：updated(action) 夹带 object（缺 before/after/changed_fields）→ 拒绝', () => {
    expectStorageCode(
      () => project(ev('updated', 'action', { object: { id: 'x' } })),
      'ERR_EVENT_UNKNOWN_FIELD',
    );
  });

  it('反例3：data_consent 夹带 erasure_receipt 专属字段 outcome → 拒绝', () => {
    // 直接打严格输入 Schema（createGovernanceDecisionEvent 的上游 zod 会剥离未知键，
    // 因此 fail-closed 必须在投影前的登记 Schema 这一层证明）
    expectStorageCode(
      () => parseEventPayloadInput('governance', 'governance', {
        governance_kind: 'data_consent',
        subject_ref: 'model:deepseek', scope_ref: 'this-thread',
        decision: 'allow', effective_at: NOW, policy_version: 'v1',
        outcome: 'success',
      }),
      'ERR_EVENT_UNKNOWN_FIELD',
    );
  });

  it('反例4：message created 夹带情境专属键 scope_ref → 拒绝', () => {
    expectStorageCode(
      () => project(ev('created', 'message', {
        thread_id: ID(), role: 'user',
        provenance: { source: 'user', provider: null, model: null },
        turn_id: null, reply_to: null, context_used_ref: null, scope_ref: 'global_workspace',
      })),
      'ERR_EVENT_UNKNOWN_FIELD',
    );
  });

  it('反例5：exported.format 传 xml / 夹带任意 scope 用户文本 → 拒绝', () => {
    expectStorageCode(
      () => parseEventPayloadInput('exported', 'document', {
        object_count: 1, event_count: 1, format: 'xml',
      }),
      'ERR_EVENT_UNKNOWN_FIELD',
    );
    expectStorageCode(
      () => parseEventPayloadInput('exported', 'document', {
        object_count: 1, event_count: 1, format: 'json', scope: '我导出的全部隐私',
      }),
      'ERR_EVENT_UNKNOWN_FIELD',
    );
  });

  it('changed_fields 传对象数组（非字符串数组）→ 拒绝', () => {
    expectStorageCode(
      () => project(ev('updated', 'action', {
        before: {}, after: {}, changed_fields: [{ x: 1 }] as unknown as string[],
      })),
      'ERR_EVENT_UNKNOWN_FIELD',
    );
  });

  it('未知 source/actor → ERR_EVENT_UNREGISTERED', () => {
    expect(() => sourceToClass('telepathy')).toThrow(/未知 source/);
    const bad = createEvent('archived', ID(), 'note', 'user', 'user', { previous_status: 'active' });
    (bad as { source: string }).source = 'telepathy';
    expect(() => project(bad)).toThrow();
  });

  it('governance 事件缺 governance_kind → 拒绝（不伪造类型兜底）', () => {
    const e = createEvent('governance', ID(), 'note' as never, 'user', 'user', { decision: 'allow' });
    (e as { object_type: string }).object_type = 'governance';
    expect(() => project(e)).toThrow();
  });
});

describe('D3a-0-hardening 永久信封 sentinel 穿透测试', () => {
  const SENTINEL = '用户私人原话哨兵句-绝不能出现在永久信封-7c2e';

  it('sentinel 从所有 string 入口进入后，只出现在可擦关联体/内容体，信封序列化不含', () => {
    const cases: Array<[string, LedgerEvent, 'body' | 'link' | 'none']> = [
      ['created.object 正文', ev('created', 'note', { object: minimalInsight({ content: SENTINEL }) }), 'body'],
      ['updated.reason', ev('updated', 'commitment', {
        before: {}, after: {}, changed_fields: ['x'], reason: SENTINEL,
      }), 'body'],
      ['rejected.reason', ev('rejected', 'insight', { proposal_id: ID(), reason: SENTINEL }), 'body'],
      ['document.filename', ev('document_imported', 'document', {
        filename: SENTINEL, format: 'md', file_size: 1,
        content_hash: 'sha256:' + 'a'.repeat(64), heading_count: 0, paragraph_count: 0,
      }), 'body'],
      ['context.scope_ref', ev('created', 'context_input', {
        scope_ref: SENTINEL, origin: 'user_statement', status: 'active', memory_policy: 'temporary',
        effective_sensitivity: 'personal', data_categories: ['ordinary'], is_current: false,
        reference_kind: 'none', source_ref: null, is_ai_candidate: false,
      }), 'link'],
    ];
    for (const [name, e, layer] of cases) {
      const t = project(e);
      expect(JSON.stringify(t.envelope), `信封泄漏@${name}`).not.toContain(SENTINEL);
      const blob = layer === 'body' ? JSON.stringify(t.body) : JSON.stringify(t.link);
      expect(blob, `可擦层应保留@${name}`).toContain(SENTINEL);
    }
  });
});

describe('D3a-0-hardening present/redacted 判别联合', () => {
  it('合法 redacted 关联体只留最小墓碑字段', () => {
    const ok = RedactedEventLinkSchema.parse({
      link_kind: 'lifecycle', link_status: 'redacted',
      event_id: ID(), event_type: 'updated', redacted_at: NOW, tombstone_token: ID(),
    });
    expect(ok.link_status).toBe('redacted');
  });

  it('redacted 关联体保留 object_id/thread_id/subject_ref/idempotency_key → 拒绝', () => {
    for (const forbidden of ['object_id', 'thread_id', 'subject_ref', 'idempotency_key', 'proposal_id']) {
      const r = EventLinkBodySchema.safeParse({
        link_kind: 'lifecycle', link_status: 'redacted',
        event_id: ID(), event_type: 'updated', redacted_at: NOW, tombstone_token: ID(),
        [forbidden]: ID(),
      });
      expect(r.success).toBe(false);
    }
  });

  it('present 内容体必须带合规 content_sha256 且 redacted_at=null；redacted 必须 payload/哈希为 null', () => {
    const base = { body_id: ID(), event_id: ID(), source_schema_version: 'gp-inline-v0', created_at: NOW };
    expect(EventBodySchema.safeParse({
      ...base, body_kind: 'delta', payload: { a: 1 }, body_status: 'present',
      content_sha256: 'bad-hash', redacted_at: null,
    }).success).toBe(false);
    expect(EventBodySchema.safeParse({
      ...base, body_kind: 'delta', payload: { a: 1 }, body_status: 'present',
      content_sha256: 'sha256:' + 'a'.repeat(64), redacted_at: NOW,
    }).success).toBe(false);
    const redacted = EventBodySchema.parse({
      ...base, body_kind: 'delta', payload: null, body_status: 'redacted',
      content_sha256: null, redacted_at: NOW,
    });
    expect(redacted.body_status).toBe('redacted');
    // redacted 却保留 payload → 拒绝
    expect(EventBodySchema.safeParse({
      ...base, body_kind: 'delta', payload: { a: 1 }, body_status: 'redacted',
      content_sha256: null, redacted_at: NOW,
    }).success).toBe(false);
  });

  it('七支关联体全部 .strict()：额外字段被拒（含通用 extra_refs 后门）', () => {
    const t = project(ev('created', 'message', {
      thread_id: ID(), role: 'user',
      provenance: { source: 'user', provider: null, model: null },
      turn_id: null, reply_to: null, context_used_ref: null,
    }));
    expect(EventLinkBodySchema.safeParse({ ...(t.link as object), extra_refs: { x: 1 } }).success).toBe(false);
  });
});

describe('D3a-0-hardening validateTripleConsistency 交叉校验', () => {
  const baseUpdated = () => ev('updated', 'action', {
    before: { a: 1 }, after: { a: 2 }, changed_fields: ['a'],
  }, { idem: 'idem-key-1' });

  it('正常三层：信封/关联体重解析通过，幂等键只在关联体', () => {
    const t = project(baseUpdated());
    MinimalEventEnvelopeSchema.parse(t.envelope);
    EventLinkBodySchema.parse(t.link);
    expect((t.link as Record<string, unknown>).idempotency_key).toBe('idem-key-1');
    expect(JSON.stringify(t.envelope)).not.toContain('idem-key-1');
    validateTripleConsistency(t);
  });

  it('篡改 has_link_body / link.event_id 不一致 / body.event_id 不一致 / link_kind 与族不符 → ERR_EVENT_CORRUPT', () => {
    const t = project(baseUpdated());
    expect(() => validateTripleConsistency({
      envelope: { ...t.envelope, has_link_body: false }, link: t.link, body: t.body,
    })).toThrow(/has_link_body/);
    expect(() => validateTripleConsistency({
      envelope: t.envelope,
      link: { ...(t.link as object), event_id: ID() },
      body: t.body,
    })).toThrow(/event_id/);
    const withBody = project(ev('created', 'action', { object: minimalInsight() }));
    expect(() => validateTripleConsistency({
      envelope: withBody.envelope,
      link: withBody.link,
      body: { ...(withBody.body as object), event_id: ID() },
    })).toThrow(/event_id/);
    expect(() => validateTripleConsistency({
      envelope: { ...t.envelope, event_type_family: 'conversation' },
      link: t.link,
      body: t.body,
    })).toThrow(/不匹配|不一致/);
  });

  it('被篡改的关联体/内容体（非法形状）→ ERR_EVENT_CORRUPT', () => {
    const t = project(baseUpdated());
    expect(() => validateTripleConsistency({
      envelope: t.envelope,
      link: { ...(t.link as object), link_kind: 'governance' },
      body: t.body,
    })).toThrow();
    expect(() => validateTripleConsistency({
      envelope: t.envelope,
      link: t.link,
      body: { bogus: true },
    })).toThrow();
  });
});

describe('hardening-5 P0-2 无关联信封白名单（isLinklessAuditEnvelope + validateTripleConsistency）', () => {
  const exportedTriple = () => project(ev('exported', 'document', {
    object_count: 1, workspace_record_count: 0, governance_record_count: 0,
    event_count: 1, format: 'json',
  }, { actor: 'system', source: 'system' }));
  const updatedAction = () => project(ev('updated', 'action', {
    before: { title: 'a' }, after: { title: 'b' }, changed_fields: ['title'],
  }, { idem: 'idem-linkless' }));

  it('唯一合法无关联信封：family=export 的 exported/imported 纯审计标记通过', () => {
    const t = exportedTriple();
    expect(t.link).toBeNull();
    expect(t.body).toBeNull();
    expect(isLinklessAuditEnvelope(t.envelope)).toBe(true);
    expect(() => validateTripleConsistency(t)).not.toThrow();
  });

  it('lifecycle/governance/conversation 伪造 has_link_body=false + link=null → ERR_EVENT_CORRUPT', () => {
    const lifecycle = updatedAction();
    const governance = project(ev('created', 'erasure_request', {
      request_status: 'recorded', execution_availability: 'unavailable_until_d3b',
      hard_delete: false, scope_kind: 'global', subject_ref: 'global',
      target_kinds: ['message'], expanded_target_kinds: ['message'],
      coverage_matrix_version: 'gp-erasure-matrix-v1', target_policy_version: 'gp-erasure-v1',
      cutoff_generation: 2, cutoff_event_seq: 5,
    }, { actor: 'user', source: 'user' }));
    const conversation = project(ev('created', 'message', {
      thread_id: ID(), role: 'user',
      provenance: { source: 'user', provider: null, model: null },
      turn_id: 'turn-1', reply_to: null, context_used_ref: null,
    }));
    for (const [label, t] of [
      ['lifecycle', lifecycle], ['governance', governance], ['conversation', conversation],
    ] as const) {
      expect(isLinklessAuditEnvelope({ ...t.envelope, has_link_body: false })).toBe(false);
      expect(
        () => validateTripleConsistency({ envelope: { ...t.envelope, has_link_body: false }, link: null, body: null }),
        label,
      ).toThrow(/无关联信封只允许/);
    }
  });

  it('export 族与 safe 类型/audit_metadata 不匹配的组合全部拒绝', () => {
    const t = exportedTriple();
    type Env = typeof t.envelope;
    const forge = (patch: Partial<Env>): Env => ({ ...t.envelope, ...patch } as Env);
    // safe 类型缺失（null）
    expect(() => validateTripleConsistency({
      envelope: forge({ event_type_envelope_safe: null }), link: null, body: null,
    })).toThrow(/无关联信封只允许/);
    // audit_metadata 缺失
    expect(() => validateTripleConsistency({
      envelope: forge({ audit_metadata: null }), link: null, body: null,
    })).toThrow(/无关联信封只允许/);
    // metadata_kind 与 safe 类型错配（exported 配 import）
    expect(() => validateTripleConsistency({
      envelope: forge({ audit_metadata: { ...(t.envelope.audit_metadata as object), metadata_kind: 'import' } as Env['audit_metadata'] }),
      link: null, body: null,
    })).toThrow(/无关联信封只允许/);
    // has_content_body=true 与无关联标记矛盾
    expect(isLinklessAuditEnvelope({ ...t.envelope, has_content_body: true })).toBe(false);
    // export 族携带关联体（has_link_body=true + link）→ 专门拒绝
    const lifecycle = updatedAction();
    const mismatchedLink = { ...(lifecycle.link as object), event_id: t.envelope.event_id } as typeof lifecycle.link;
    expect(() => validateTripleConsistency({
      envelope: forge({ has_link_body: true }), link: mismatchedLink, body: null,
    })).toThrow(/不得携带关联体|与信封事件族 export 不匹配/);
  });

  it('hardening-5.1：无关联审计信封必须 actor/source 均为 system，user/ai 伪造拒绝', () => {
    const t = exportedTriple();
    type Env = typeof t.envelope;
    const forge = (patch: Partial<Env>): Env => ({ ...t.envelope, ...patch } as Env);
    // 谓词层：非 system 直接 false
    expect(isLinklessAuditEnvelope(forge({ actor_class: 'user' }))).toBe(false);
    expect(isLinklessAuditEnvelope(forge({ source_class: 'ai' }))).toBe(false);
    expect(isLinklessAuditEnvelope(forge({ actor_class: 'ai', source_class: 'system' }))).toBe(false);
    // 一致性闸门：同样拒绝（无关联信封只允许纯系统审计标记）
    for (const patch of [
      { actor_class: 'user' as const },
      { source_class: 'ai' as const },
    ]) {
      expect(() => validateTripleConsistency({ envelope: forge(patch), link: null, body: null }))
        .toThrow(/无关联信封只允许/);
    }
    // 双 system 仍合法
    expect(isLinklessAuditEnvelope(forge({ actor_class: 'system', source_class: 'system' }))).toBe(true);
  });
});

describe('D3a-0-hardening P1-2 正式信封 / staging draft 分型', () => {
  it('projectLegacyEventDraft：ledger_seq=null 走 UnsequencedEventDraftSchema', () => {
    const e = ev('archived', 'note', { previous_status: 'active' });
    const audit = ID();
    const body = ID();
    const d = projectLegacyEventDraft(e, { auditToken: audit, bodyId: body });
    expect(d.envelope.ledger_seq).toBeNull();
    UnsequencedEventDraftSchema.parse(d.envelope);
    validateTripleConsistency(d);
  });

  it('正式投影缺 ledgerSeq → 信封 Schema 拒绝（序号不可在正式账本为 null）', () => {
    const e = ev('archived', 'note', { previous_status: 'active' });
    expect(() => (projectLegacyEvent as unknown as (a: LedgerEvent, b: unknown) => unknown)(e, {
      auditToken: ID(), bodyId: ID(),
    })).toThrow();
  });

  it('确定性投影：同输入同 audit/body id 与序号时结果稳定（迁移幂等基础）', () => {
    const e = ev('archived', 'note', { previous_status: 'active' });
    const audit = ID();
    const body = ID();
    const a = projectLegacyEvent(e, { ledgerSeq: 7, auditToken: audit, bodyId: body });
    const b = projectLegacyEvent(e, { ledgerSeq: 7, auditToken: audit, bodyId: body });
    expect(b.envelope).toEqual(a.envelope);
    expect(a.envelope.ledger_seq).toBe(7);
  });
});

describe('D3a-0-hardening ProposalRecord 白名单（P0-5）', () => {
  function record(over: Partial<ProposalRecord> = {}): ProposalRecord {
    return ProposalRecordSchema.parse({
      id: ID(),
      type: 'proposal_record',
      record_domain: 'workspace_candidate',
      schema_version: 'gp-proposal-record-v1',
      object_type: 'insight',
      proposed_object: minimalInsight(),
      rationale: '',
      impact: 'medium',
      proposal_status: 'pending',
      triggered_by: null,
      model_used: null,
      deferred_at: null,
      review_after: null,
      defer_reason: null,
      resumed_at: null,
      decided_at: null,
      created_at: NOW,
      updated_at: NOW,
      ...over,
    });
  }

  it('可晋升白名单与成长域解耦：13 类（12 原有 + knowledge_unit），知识集合/实践不可晋升', () => {
    // M4 Step 4A 卡面第三部分：可晋升集合不再等于 GROWTH_DOMAIN_TYPES 全集
    expect(PROMOTABLE_GROWTH_OBJECT_TYPES).toHaveLength(13);
    expect(PROMOTABLE_GROWTH_OBJECT_TYPES).not.toContain('message');
    expect(PROMOTABLE_GROWTH_OBJECT_TYPES).not.toContain('conversation_thread');
    expect(PROMOTABLE_GROWTH_OBJECT_TYPES).not.toContain('conversation_turn');
    expect(PROMOTABLE_GROWTH_OBJECT_TYPES).not.toContain('context_input');
    expect(PROMOTABLE_GROWTH_OBJECT_TYPES).not.toContain('erasure_request');
    expect(PROMOTABLE_GROWTH_OBJECT_TYPES).not.toContain('migration_ledger');
    // M4 步 2：来源证据/授权分属工作空间与治理域，不得被 AI 候选晋升
    expect(PROMOTABLE_GROWTH_OBJECT_TYPES).not.toContain('source_evidence');
    expect(PROMOTABLE_GROWTH_OBJECT_TYPES).not.toContain('source_authorization');
    // M4 步 4A：K1 原子知识候选必须能走 ProposalRecord 确认门（knowledge_unit 必须可晋升）
    expect(PROMOTABLE_GROWTH_OBJECT_TYPES).toContain('knowledge_unit');
    // 卡面第三部分：集合/实践属于成长域，但不得仅因属于成长域就自动变成 AI 可晋升类型
    expect(PROMOTABLE_GROWTH_OBJECT_TYPES).not.toContain('knowledge_collection');
    expect(PROMOTABLE_GROWTH_OBJECT_TYPES).not.toContain('knowledge_practice');
  });

  it('AI 候选不得创建工作空间/治理对象：六类 object_type 全部拒绝', () => {
    for (const forbidden of [
      'erasure_request', 'migration_ledger', 'message',
      'conversation_thread', 'conversation_turn', 'context_input',
    ]) {
      expect(PromotableGrowthObjectTypeEnum.safeParse(forbidden).success).toBe(false);
      const r = ProposalRecordSchema.safeParse({ ...record(), object_type: forbidden });
      expect(r.success, `应拒绝 ${forbidden}`).toBe(false);
    }
  });

  it('proposed_object 不符对象 Schema（缺 content）→ 记录拒绝；validateProposedObject 主进程重校验', () => {
    const bad = ProposalRecordSchema.safeParse({
      ...record(), proposed_object: { id: ID(), type: 'insight' },
    });
    expect(bad.success).toBe(false);
    expectStorageCode(() => validateProposedObject('message', {}), 'ERR_PROPOSAL_INVALID_TARGET');
    expectStorageCode(
      () => validateProposedObject('insight', { id: ID(), type: 'insight' }),
      'ERR_PROPOSAL_INVALID_TARGET',
    );
    const ok = validateProposedObject('insight', minimalInsight());
    expect((ok as { type: string }).type).toBe('insight');
  });

  it('Schema 拒绝开放字段（strict）', () => {
    const r = record();
    expect(ProposalRecordSchema.safeParse({ ...r, nope: 1 }).success).toBe(false);
  });

  it('合法转移：pending→deferred→pending / →confirmed；终态不可再转', () => {
    const def = transitionProposalRecord(record({ proposal_status: 'pending' }), 'deferred', NOW, { review_after: NOW });
    expect(def.proposal_status).toBe('deferred');
    expect(def.deferred_at).toBe(NOW);
    const back = transitionProposalRecord(def, 'pending', NOW);
    expect(back.proposal_status).toBe('pending');
    expect(back.resumed_at).toBe(NOW);
    const done = transitionProposalRecord(record({ proposal_status: 'pending' }), 'confirmed', NOW);
    expect(done.decided_at).toBe(NOW);
    expect(isTerminalProposalStatus('confirmed')).toBe(true);
    expect(canTransitionProposal('confirmed', 'pending')).toBe(false);
    expect(() => transitionProposalRecord(done, 'pending', NOW)).toThrow(/不允许/);
  });

  it('rejected/expired 终态；deferred 可直接 confirmed/rejected/expired', () => {
    expect(isTerminalProposalStatus('rejected')).toBe(true);
    expect(isTerminalProposalStatus('expired')).toBe(true);
    expect(canTransitionProposal('deferred', 'rejected')).toBe(true);
    expect(canTransitionProposal('deferred', 'expired')).toBe(true);
    expect(() => transitionProposalRecord(record({ proposal_status: 'rejected' }), 'pending', NOW)).toThrow();
  });

  it('deferred→deferred 合法（再暂缓：刷新回看时间）', () => {
    expect(canTransitionProposal('deferred', 'deferred')).toBe(true);
    const later = '2026-09-20T08:00:00.000Z';
    const again = transitionProposalRecord(
      record({ proposal_status: 'deferred', deferred_at: NOW, review_after: NOW }),
      'deferred',
      later,
      { review_after: later },
    );
    expect(again.proposal_status).toBe('deferred');
    expect(again.deferred_at).toBe(later);
    expect(again.review_after).toBe(later);
  });
});

describe('D3a-0-hardening source 收敛', () => {
  it('ai-proposal/ai-inference→ai；tool/system→system；user→user', () => {
    expect(sourceToClass('ai-proposal')).toBe('ai');
    expect(sourceToClass('ai-inference')).toBe('ai');
    expect(sourceToClass('tool')).toBe('system');
    expect(sourceToClass('system')).toBe('system');
    expect(sourceToClass('user')).toBe('user');
  });
});
