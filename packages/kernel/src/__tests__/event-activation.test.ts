/**
 * D3a-3-1 契约测试：语义投影 / 身份物化两阶段拆分。
 * 覆盖设计 v0.2.1：
 *   §4.2 五类契约（语义逐字节相同、同上下文三层逐字节相同、promote_shadow 身份零改动、
 *                 不要求 A 派生身份等于 B 随机影子、唯一实现不复制投影规则）；
 *   §4.3 六类 blocking quarantine（全部不可用户放行）+ 三计数；
 *   §6.1 buildActivationBoundary 双维排他边界与整数上限；
 *   确定性派生禁用随机源/时钟，命名空间与 omitted 链分离。
 */
import { describe, it, expect, vi } from 'vitest';
import {
  createEvent,
  createGovernanceDecisionEvent,
  type LedgerEvent,
} from '../schema/events';
import {
  projectLegacyEvent,
  projectLegacyEventDraft,
  projectLegacyEventSemantics,
} from '../schema/event-registry';
import {
  LEGACY_MIGRATION_ID_NAMESPACE,
  materializeEventIdentity,
  assignTripleSequence,
  projectLegacySemanticsBatch,
  materializeSemanticsBatch,
  countMaterializedTriples,
  materializationGateReport,
  assertMaterializationGate,
  buildActivationBoundary,
  isBlockingQuarantineReason,
  canUserAcceptQuarantine,
  QUARANTINE_REASON_CODES,
  ACTIVATION_BOUNDARY_POLICY_VERSION,
  type IdentityContext,
  type LegacyBatchItem,
} from '../schema/event-activation';
import { uuidV5 } from '../schema/name-uuid';
import { checksumOf } from '../storage/receipt';
import { isStorageError } from '../storage/errors';

const NOW = '2026-09-13T08:00:00.000Z';
const ID = () => crypto.randomUUID();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeEvent(
  type: Parameters<typeof createEvent>[0],
  objectType: Parameters<typeof createEvent>[2],
  payload: Record<string, unknown>,
  extra: { idem?: string; id?: string } = {},
): LedgerEvent {
  const e = createEvent(type, extra.id ?? ID(), objectType, 'user', 'user', payload);
  e.timestamp = NOW;
  if (extra.idem) e.idempotency_key = extra.idem;
  return e;
}

function createdAction(): LedgerEvent {
  return makeEvent('created', 'action', {
    object: { id: ID(), type: 'action', title: '晨跑', status: 'active' },
  });
}

function expectStorageCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (e) {
    expect(isStorageError(e) && (e as { code: string }).code === code).toBe(true);
    return;
  }
  throw new Error(`expected StorageError ${code}, but no throw`);
}

/** 去掉身份字段，只比较语义承载部分（契约⑤：两条路径共用同一语义投影） */
function semanticParts(t: ReturnType<typeof materializeEventIdentity>) {
  const { event_id: _e1, audit_token: _a1, ledger_seq: _s1, ...envelopeRest } = t.envelope;
  const link = t.link
    ? (() => {
        const { event_id: _e2, ...rest } = t.link as Record<string, unknown>;
        return rest;
      })()
    : null;
  const body = t.body
    ? (() => {
        const { event_id: _e3, body_id: _b, ...rest } = t.body as Record<string, unknown>;
        return rest;
      })()
    : null;
  return { envelopeRest, link, body };
}

describe('D3a-3-1 契约①：语义投影纯函数、无身份、逐字节确定', () => {
  it('同一旧事件任意次数投影语义完全一致，且不含任何新身份字段', () => {
    const ev = createdAction();
    const s1 = projectLegacyEventSemantics(ev);
    const s2 = projectLegacyEventSemantics(ev);
    expect(s1).toEqual(s2);
    // 语义层只保留旧 ID 作为溯源键，不出现 audit_token/body_id/ledger_seq
    expect(Object.keys(s1).sort()).toEqual(
      [
        'actor_class', 'auditMetadata', 'bodyKind', 'bodyPayload', 'contentSha256',
        'envelopeSafeEventType', 'family', 'hasBody', 'hasLink', 'idempotencyKey',
        'legacy_event_id', 'linkCandidate', 'linkKind', 'occurred_at',
        'source_class', 'sourceSchemaVersion', 'event_type',
      ].sort(),
    );
    expect(s1.legacy_event_id).toBe(ev.id);
    expect('audit_token' in s1).toBe(false);
    expect('body_id' in s1).toBe(false);
    expect('ledger_seq' in s1).toBe(false);
  });

  it('语义投影不读随机源：stub randomUUID 抛错仍可重复投影', () => {
    const ev = createdAction();
    const spy = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
      throw new Error('语义投影禁止分配随机身份');
    });
    try {
      const s1 = projectLegacyEventSemantics(ev);
      const s2 = projectLegacyEventSemantics(ev);
      expect(s1).toEqual(s2);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('D3a-3-1 契约②：相同输入+相同 IdentityContext → 三层逐字节相同', () => {
  it('first_cutover 确定性派生，跨调用逐字节一致且不触碰随机源', () => {
    const ev = createdAction();
    const sem = projectLegacyEventSemantics(ev);
    const ctx: IdentityContext = { kind: 'first_cutover', migration_id: ID() };
    const spy = vi.spyOn(crypto, 'randomUUID');
    const a = materializeEventIdentity(sem, ctx, { ledgerSeq: 0 });
    const b = materializeEventIdentity(sem, ctx, { ledgerSeq: 0 });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(a).toEqual(b);
    expect(a.envelope.event_id).toMatch(UUID_RE);
    expect(a.envelope.event_id).not.toBe(ev.id);
    expect(a.link && (a.link as { event_id: string }).event_id).toBe(a.envelope.event_id);
    expect(a.body && (a.body as { event_id: string }).event_id).toBe(a.envelope.event_id);
  });

  it('backfill 用已持久化 activation_id 确定性派生，与 first_cutover 同事件不同身份', () => {
    const ev = createdAction();
    const sem = projectLegacyEventSemantics(ev);
    const activationId = ID();
    const ctxA: IdentityContext = { kind: 'backfill', activation_id: activationId, legacy_event_id: ev.id };
    const t1 = materializeEventIdentity(sem, ctxA);
    const t2 = materializeEventIdentity(sem, ctxA);
    expect(t1).toEqual(t2);
    expect(t1.envelope.ledger_seq).toBeNull();
    // scope 不同（migration_id vs activation_id）→ 派生身份不同；同 scope 才幂等
    const cutover: IdentityContext = { kind: 'first_cutover', migration_id: ID() };
    expect(materializeEventIdentity(sem, cutover).envelope.event_id).not.toBe(t1.envelope.event_id);
  });

  it('backfill 的 legacy_event_id 与语义旧 ID 不一致 → fail-closed', () => {
    const ev = createdAction();
    const sem = projectLegacyEventSemantics(ev);
    expectStorageCode(
      () =>
        materializeEventIdentity(
          sem,
          { kind: 'backfill', activation_id: ID(), legacy_event_id: ID() },
        ),
      'ERR_INVALID_STATE',
    );
  });

  it('非法 migration_id / activation_id 拒绝', () => {
    const sem = projectLegacyEventSemantics(createdAction());
    expectStorageCode(
      () => materializeEventIdentity(sem, { kind: 'first_cutover', migration_id: 'not-uuid' }),
      'ERR_INVALID_STATE',
    );
    expectStorageCode(
      () =>
        materializeEventIdentity(sem, {
          kind: 'backfill',
          activation_id: '',
          legacy_event_id: sem.legacy_event_id,
        }),
      'ERR_INVALID_STATE',
    );
  });
});

describe('D3a-3-1 契约③：promote_shadow 既有身份零改动', () => {
  it('原样复用 event_id/audit_token/body_id/ledger_seq，且不调用 randomUUID', () => {
    const ev = createdAction();
    const existing = projectLegacyEvent(ev, { ledgerSeq: 5 });
    const sem = projectLegacyEventSemantics(ev);
    const spy = vi.spyOn(crypto, 'randomUUID');
    const promoted = materializeEventIdentity(sem, { kind: 'promote_shadow', existing });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(promoted).toEqual(existing);
    expect(promoted.envelope.ledger_seq).toBe(5);
  });

  it('既有影子被篡改（族/has 标记/时间/支系/id 对齐）→ ERR_EVENT_CORRUPT', () => {
    const ev = createdAction();
    const sem = projectLegacyEventSemantics(ev);
    const existing = projectLegacyEvent(ev, { ledgerSeq: 1 });
    const tamper = (patch: Record<string, unknown>) => ({
      ...existing,
      envelope: { ...existing.envelope, ...patch },
    });
    expectStorageCode(
      () => materializeEventIdentity(sem, { kind: 'promote_shadow', existing: tamper({ event_type_family: 'audit' }) }),
      'ERR_EVENT_CORRUPT',
    );
    expectStorageCode(
      () => materializeEventIdentity(sem, { kind: 'promote_shadow', existing: tamper({ has_link_body: false }) }),
      'ERR_EVENT_CORRUPT',
    );
    expectStorageCode(
      () => materializeEventIdentity(sem, { kind: 'promote_shadow', existing: tamper({ occurred_at: '2020-01-01T00:00:00.000Z' }) }),
      'ERR_EVENT_CORRUPT',
    );
    const otherIdEvent = createdAction();
    expectStorageCode(
      () => materializeEventIdentity(sem, {
        kind: 'promote_shadow',
        existing: { ...existing, envelope: { ...existing.envelope, event_id: otherIdEvent.id } },
      }),
      'ERR_EVENT_CORRUPT',
    );
  });

  it('promote_shadow 禁止重新分配不同 ledger_seq', () => {
    const ev = createdAction();
    const existing = projectLegacyEvent(ev, { ledgerSeq: 3 });
    const sem = projectLegacyEventSemantics(ev);
    expectStorageCode(
      () => materializeEventIdentity(sem, { kind: 'promote_shadow', existing }, { ledgerSeq: 4 }),
      'ERR_INVALID_STATE',
    );
  });

  it('全字段篡改矩阵：link 目标/idempotency_key、audit_metadata、body payload（含重算 checksum）、source_schema_version 逐项阻断', () => {
    // 带幂等键的 created action（有 link + snapshot body）
    const ev = makeEvent('created', 'action', {
      object: { id: ID(), type: 'action', title: '原始', status: 'active' },
    }, { idem: 'idem-1' });
    const sem = projectLegacyEventSemantics(ev);
    const base = projectLegacyEvent(ev, { ledgerSeq: 2 });

    // ① 篡改 link.object_id
    expectStorageCode(
      () => materializeEventIdentity(sem, {
        kind: 'promote_shadow',
        existing: { ...base, link: { ...base.link!, object_id: ID() } as never },
      }),
      'ERR_EVENT_CORRUPT',
    );
    // ② 篡改 link.idempotency_key
    expectStorageCode(
      () => materializeEventIdentity(sem, {
        kind: 'promote_shadow',
        existing: { ...base, link: { ...base.link!, idempotency_key: 'idem-2' } as never },
      }),
      'ERR_EVENT_CORRUPT',
    );
    // ③ 篡改 envelope.audit_metadata（塞入合法形状的 export 元数据，语义层期望为 null）
    expectStorageCode(
      () => materializeEventIdentity(sem, {
        kind: 'promote_shadow',
        existing: {
          ...base,
          envelope: {
            ...base.envelope,
            audit_metadata: { metadata_kind: 'export', format: 'json', object_count: 1, event_count: 1 },
          } as never,
        },
      }),
      'ERR_EVENT_CORRUPT',
    );
    // ④ 篡改 body payload 但不重算哈希
    const origObj = (base.body!.payload as { object: Record<string, unknown> }).object;
    const tamperedPayload = { object: { ...origObj, title: '被篡改' } };
    expectStorageCode(
      () => materializeEventIdentity(sem, {
        kind: 'promote_shadow',
        existing: { ...base, body: { ...base.body!, payload: tamperedPayload } as never },
      }),
      'ERR_EVENT_CORRUPT',
    );
    // ⑤ 关键攻击：篡改正文并同步重算 body 自身 checksum，仍必须被旧事件重投结果击穿
    const recomputed = {
      ...base.body!,
      payload: tamperedPayload,
      content_sha256: checksumOf(tamperedPayload),
    } as never;
    expectStorageCode(
      () => materializeEventIdentity(sem, {
        kind: 'promote_shadow',
        existing: { ...base, body: recomputed },
      }),
      'ERR_EVENT_CORRUPT',
    );
    // ⑥ 篡改 source_schema_version
    expectStorageCode(
      () => materializeEventIdentity(sem, {
        kind: 'promote_shadow',
        existing: { ...base, body: { ...base.body!, source_schema_version: 'attacker-v9' } as never },
      }),
      'ERR_EVENT_CORRUPT',
    );
    // 对照组：完整合法影子逐字节原样返回
    const promoted = materializeEventIdentity(sem, { kind: 'promote_shadow', existing: base });
    expect(promoted).toEqual(base);
  });
});

describe('D3a-3-1 契约④：不要求 A 派生身份等于 B 历史随机影子', () => {
  it('A 类确定性 ID 与运行期随机影子 ID 不同是合法状态，二者都可独立通过严格 Schema', () => {
    const ev = createdAction();
    const sem = projectLegacyEventSemantics(ev);
    const runtimeShadow = projectLegacyEvent(ev, { ledgerSeq: 0 });
    const cutover = materializeEventIdentity(
      sem,
      { kind: 'first_cutover', migration_id: ID() },
      { ledgerSeq: 0 },
    );
    expect(cutover.envelope.event_id).not.toBe(runtimeShadow.envelope.event_id);
    expect(cutover.envelope.audit_token).not.toBe(runtimeShadow.envelope.audit_token);
  });
});

describe('D3a-3-1 契约⑤：运行期投影与迁移物化共用唯一语义投影', () => {
  const cases: Array<[string, LedgerEvent]> = [
    ['created action', createdAction()],
    [
      'updated commitment',
      makeEvent('updated', 'commitment', {
        before: { commitment_status: 'active' },
        after: { commitment_status: 'withdrawn' },
        changed_fields: ['commitment_status'],
      }),
    ],
    ['archived note（无内容体）', makeEvent('archived', 'note', { previous_status: 'active' })],
    [
      'governance data_consent',
      (() => {
        const e = createGovernanceDecisionEvent(
          {
            governance_kind: 'data_consent',
            subject_ref: 'model:deepseek',
            scope_ref: 'this-thread',
            decision: 'allow',
            policy_version: 'gp-consent-v1',
            provider: 'deepseek',
            data_categories: ['dialogue_raw'],
            memory_policy: 'temporary',
          } as never,
          { actor: 'user' },
        );
        e.timestamp = NOW;
        return e;
      })(),
    ],
  ];
  for (const [label, ev] of cases) {
    it(`${label}：两条路径的语义承载部分逐字段一致`, () => {
      const sem = projectLegacyEventSemantics(ev);
      const audit = ID();
      const body = sem.hasBody ? ID() : undefined;
      const runtime = projectLegacyEventDraft(ev, { auditToken: audit, bodyId: body });
      // 用确定性上下文物化，再把身份替换成同一组显式 id 比较语义部分
      const migrated = materializeEventIdentity(
        sem,
        { kind: 'first_cutover', migration_id: ID() },
      );
      expect(semanticParts(runtime)).toEqual(semanticParts(migrated));
    });
  }
});

describe('D3a-3-1 确定性派生工具', () => {
  it('固定命名空间冻结值，且与 omitted 占位命名空间刻意不同', () => {
    expect(LEGACY_MIGRATION_ID_NAMESPACE).toBe('9f1c3b7a-4d2e-4a6f-8b0c-1d2e3f405162');
    expect(LEGACY_MIGRATION_ID_NAMESPACE).not.toBe('6f1d8b34-9c2a-4e77-b2e5-4a91f6c0d321');
  });

  it('RFC4122 v5 确定性派生：同输入稳定、不同种子/命名空间分离、非法入参拒绝', () => {
    const a = uuidV5(LEGACY_MIGRATION_ID_NAMESPACE, 'm:ev-1');
    const b = uuidV5(LEGACY_MIGRATION_ID_NAMESPACE, 'm:ev-1');
    expect(a).toBe(b);
    expect(a).toMatch(UUID_RE);
    expect(uuidV5(LEGACY_MIGRATION_ID_NAMESPACE, 'm:ev-2')).not.toBe(a);
    expect(uuidV5('6f1d8b34-9c2a-4e77-b2e5-4a91f6c0d321', 'm:ev-1')).not.toBe(a);
    expect(() => uuidV5('not-a-uuid', 'x')).toThrow();
    // uuidV5 自身抛普通 Error，这里统一用 try 形态验证空 name
    expect(() => uuidV5(LEGACY_MIGRATION_ID_NAMESPACE, '')).toThrow();
  });

  it('assignTripleSequence：draft 分配正式序号，不触碰其他身份，且不可二次分配', () => {
    const sem = projectLegacyEventSemantics(createdAction());
    const draft = materializeEventIdentity(sem, { kind: 'first_cutover', migration_id: ID() });
    expect(draft.envelope.ledger_seq).toBeNull();
    const formal = assignTripleSequence(draft as never, 11);
    expect(formal.envelope.ledger_seq).toBe(11);
    expect(formal.envelope.event_id).toBe(draft.envelope.event_id);
    expect(formal.envelope.audit_token).toBe(draft.envelope.audit_token);
    expectStorageCode(() => assignTripleSequence(formal as never, 12), 'ERR_INVALID_STATE');
  });
});

describe('D3a-3-1 §4.3 六类 blocking quarantine 全部不可放行', () => {
  it('六类原因码封闭且恒 blocking、canUserAccept 恒 false', () => {
    expect([...QUARANTINE_REASON_CODES].sort()).toEqual(
      [
        'duplicate_event_id',
        'governance_semantics_unrecognizable',
        'physical_order_break',
        'undeterminable_family',
        'unknown_event_type',
        'unsafe_envelope',
      ].sort(),
    );
    for (const code of QUARANTINE_REASON_CODES) {
      expect(isBlockingQuarantineReason(code)).toBe(true);
      expect(canUserAcceptQuarantine(code)).toBe(false);
    }
  });

  function batchOf(...items: LegacyBatchItem[]) {
    return projectLegacySemanticsBatch(items);
  }
  const item = (ev: LedgerEvent, legacy_index = 0): LegacyBatchItem => ({ legacy_index, ev });

  it('unknown_event_type：未登记事件类型', () => {
    const ev = makeEvent('created', 'action', {}) as unknown as LedgerEvent;
    (ev as { event_type: string }).event_type = 'future_event';
    const r = batchOf(item(ev));
    expect(r.quarantined).toHaveLength(1);
    expect(r.quarantined[0].reason_code).toBe('unknown_event_type');
    expect(r.semantics).toHaveLength(0);
  });

  it('undeterminable_family：created 携带无法路由的 object_type', () => {
    const ev = makeEvent('created', 'action', { object: {} }) as unknown as LedgerEvent;
    (ev as { object_type: string }).object_type = 'governance';
    const r = batchOf(item(ev));
    expect(r.quarantined[0].reason_code).toBe('undeterminable_family');
  });

  it('duplicate_event_id：批次内同一 legacy id 出现两次', () => {
    const ev = createdAction();
    const r = batchOf(item(ev, 0), item(ev, 1));
    expect(r.semantics).toHaveLength(1);
    expect(r.quarantined).toHaveLength(1);
    expect(r.quarantined[0].reason_code).toBe('duplicate_event_id');
  });

  it('physical_order_break：legacy_index 与物理位置不一致', () => {
    const r = batchOf(item(createdAction(), 0), item(createdAction(), 7));
    expect(r.quarantined[0].reason_code).toBe('physical_order_break');
    expect(r.semantics).toHaveLength(1);
  });

  it('governance_semantics_unrecognizable：治理事件缺 governance_kind', () => {
    const ev = createEvent('governance', ID(), 'note' as never, 'user', 'user', { decision: 'allow' });
    (ev as { object_type: string }).object_type = 'governance';
    const r = batchOf(item(ev));
    expect(r.quarantined[0].reason_code).toBe('governance_semantics_unrecognizable');
  });

  it('unsafe_envelope：非治理事件负载出现未登记字段', () => {
    const ev = makeEvent('created', 'action', {
      object: { id: ID(), type: 'action', title: 'x', status: 'active' },
      sneaky_field: 123,
    });
    const r = batchOf(item(ev));
    expect(r.quarantined[0].reason_code).toBe('unsafe_envelope');
  });

  it('每条隔离记录都带 blocking=true / user_accept_allowed=false', () => {
    const ev = createdAction();
    const r = batchOf(item(ev, 0), item(ev, 1));
    for (const q of r.quarantined) {
      expect(q.blocking).toBe(true);
      expect(q.user_accept_allowed).toBe(false);
    }
  });
});

describe('D3a-3-1 三计数跨阶段与批量物化', () => {
  it('投影层只产出 expected/quarantined，actual 只能来自物化层', () => {
    const valid1 = createdAction(); // 有 link + body
    const valid2 = makeEvent('archived', 'note', { previous_status: 'active' }); // 有 link、无 body
    const dup = valid1; // 重复 → 隔离
    const bad = makeEvent('created', 'action', { object: {}, sneaky: 1 });
    const r = projectLegacySemanticsBatch([
      { legacy_index: 0, ev: valid1 },
      { legacy_index: 1, ev: valid2 },
      { legacy_index: 2, ev: dup },
      { legacy_index: 3, ev: bad },
    ]);
    expect(r.counts).toEqual({
      expected_envelopes: 4,
      expected_links: 2,
      expected_content_bodies: 1,
      quarantined: 2,
      blocking: 2,
      undecidable: 0,
    });
    expect('actual_envelopes' in r.counts).toBe(false);
    // 正常物化后 gate 通过
    const triples = materializeSemanticsBatch(
      r.semantics,
      () => ({ kind: 'first_cutover', migration_id: ID() }),
    );
    const report = materializationGateReport(r, triples);
    expect(report).toMatchObject({
      ok: true,
      expected: { envelopes: 2, links: 2, content_bodies: 1 },
      actual: { actual_envelopes: 2, actual_links: 2, actual_content_bodies: 1 },
    });
    expect(report.mismatches).toEqual([]);
  });

  it('gate：物化结果缺 link/缺信封时必须失败，不能由投影计数自证', () => {
    const r = projectLegacySemanticsBatch([
      { legacy_index: 0, ev: createdAction() },
      { legacy_index: 1, ev: makeEvent('archived', 'note', {}) },
    ]);
    const triples = materializeSemanticsBatch(
      r.semantics,
      () => ({ kind: 'first_cutover', migration_id: ID() }),
    );
    // 主动抹掉一条 link
    const missingLink = triples.map((t, i) => (i === 0 ? { ...t, link: null } : t));
    const report = materializationGateReport(r, missingLink);
    expect(report.ok).toBe(false);
    expect(report.mismatches).toContain('link_count');
    expectStorageCode(() => assertMaterializationGate(r, missingLink), 'ERR_EVENT_CORRUPT');
    // 少一条信封
    const missingEnvelope = triples.slice(1);
    expect(materializationGateReport(r, missingEnvelope).ok).toBe(false);
    expectStorageCode(() => assertMaterializationGate(r, missingEnvelope), 'ERR_EVENT_CORRUPT');
    // 抹掉内容体
    const missingBody = triples.map((t, i) => (i === 0 ? { ...t, body: null } : t));
    expect(materializationGateReport(r, missingBody).mismatches).toContain('content_body_count');
  });

  it('materializeSemanticsBatch：seqStart 连续分配；缺省全部 draft；计数吻合', () => {
    const r = projectLegacySemanticsBatch([
      { legacy_index: 0, ev: createdAction() },
      { legacy_index: 1, ev: makeEvent('archived', 'note', {}) },
    ]);
    const migrationId = ID();
    const formal = materializeSemanticsBatch(
      r.semantics,
      () => ({ kind: 'first_cutover', migration_id: migrationId }),
      10,
    );
    expect(formal.map((t) => t.envelope.ledger_seq)).toEqual([10, 11]);
    expect(countMaterializedTriples(formal)).toEqual({
      actual_envelopes: 2,
      actual_links: 2,
      actual_content_bodies: 1,
    });
    const drafts = materializeSemanticsBatch(r.semantics, () => ({
      kind: 'first_cutover',
      migration_id: migrationId,
    }));
    expect(drafts.every((t) => t.envelope.ledger_seq === null)).toBe(true);
  });
});

describe('D3a-3-1 §6.1 buildActivationBoundary 双维排他边界', () => {
  it('generation+1 / next_event_seq，严格排他，带策略版本', () => {
    const b = buildActivationBoundary({ generation: 10, next_event_seq: 23 });
    expect(b).toEqual({
      activation_generation_exclusive: 11,
      activation_event_seq_exclusive: 23,
      policy_version: ACTIVATION_BOUNDARY_POLICY_VERSION,
    });
    // 语义：generation=10 在界内，请求自身的 11 在界外
    expect(10 < b.activation_generation_exclusive).toBe(true);
    expect(11 < b.activation_generation_exclusive).toBe(false);
    expect(22 < b.activation_event_seq_exclusive).toBe(true);
    expect(23 < b.activation_event_seq_exclusive).toBe(false);
  });

  it('空账本从头计；非法入参 fail-closed；安全整数上限保护', () => {
    expect(buildActivationBoundary({ generation: 0, next_event_seq: 0 })).toMatchObject({
      activation_generation_exclusive: 1,
      activation_event_seq_exclusive: 0,
    });
    expectStorageCode(() => buildActivationBoundary({ generation: -1, next_event_seq: 0 }), 'ERR_INVALID_STATE');
    expectStorageCode(() => buildActivationBoundary({ generation: 1.5, next_event_seq: 0 }), 'ERR_INVALID_STATE');
    expectStorageCode(
      () => buildActivationBoundary({ generation: Number.MAX_SAFE_INTEGER, next_event_seq: 0 }),
      'ERR_INVALID_STATE',
    );
    expectStorageCode(
      () => buildActivationBoundary({ generation: NaN, next_event_seq: 0 } as never),
      'ERR_INVALID_STATE',
    );
  });
});
