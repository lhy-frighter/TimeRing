/**
 * D3a-3-3B 契约测试：B 类既有三层影子的离线校验、原样晋升与缺失补建（只准备、不激活）。
 * 覆盖设计 v0.2.1 §4/§5.2/§6/§9：
 *   - 合法 validated_shadow：既有影子全部 promoted，身份（event_id/audit_token/body_id/seq）零改动；
 *   - 缺失项 backfilled，身份由 activation_id+legacy_event_id 经 RFC4122 v5 确定性派生，重跑逐字节一致；
 *   - 篡改正文并同步重算 content_sha256 仍 shadow_conflict 阻断（3-1 全字段深比较保证）；
 *   - 孤儿信封/重复信封/层结构损坏/no_existing_shadow 全部 blocking；
 *   - 补建无空位会迫使既有身份改号 → sequence_break；导入存根 carried_stub 且交错序正确；
 *   - activation_id 非 UUID 等结构级错误 fail-closed 直接抛。
 */
import { describe, it, expect } from 'vitest';
import { planShadowPromotion, type ExistingShadowLayer } from '../schema/shadow-promotion';
import { projectLegacyEvent } from '../schema/event-registry';
import { LEGACY_MIGRATION_ID_NAMESPACE } from '../schema/event-activation';
import { uuidV5 } from '../schema/name-uuid';
import { checksumOf } from '../storage/receipt';
import { isStorageError } from '../storage/errors';
import type { LedgerEvent } from '../schema/events';
import type { EventTriple, ImportAlignmentStub, MinimalEventEnvelope, EventLinkBody, EventBody } from '../schema/event-layers';

const ACT = '8b2a1c3d-4e5f-4a6b-9c8d-0e1f2a3b4c5d';
const OID = '550e8400-e29b-41d4-a716-446655440000';
const OID2 = '660e8400-e29b-41d4-a716-446655440001';
const TS = '2026-09-01T00:00:00.000Z';

let seqCounter = 0;
function uuid(): string {
  // 确定性 UUID（仅测试夹具；生产身份走 v5/既有随机身份）
  const n = ++seqCounter;
  const hex = n.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex.padStart(12, '0')}`;
}

function created(id: string, oid: string, secret: string, ts = TS): LedgerEvent {
  return {
    id, event_type: 'created', object_id: oid, object_type: 'note', timestamp: ts,
    actor: 'user', source: 'user',
    payload: { object: { id: oid, type: 'note', status: 'active', content: secret } },
    idempotency_key: null,
  } as LedgerEvent;
}
function updated(id: string, oid: string): LedgerEvent {
  return {
    id, event_type: 'updated', object_id: oid, object_type: 'note', timestamp: TS,
    actor: 'user', source: 'user',
    payload: { before: { content: 'a' }, after: { content: 'b' }, changed_fields: ['content'] },
    idempotency_key: null,
  } as LedgerEvent;
}

/** 模拟运行期影子：内联事件经 projectLegacyEvent 落三层（audit/body 为随机持久身份） */
function shadowOf(triples: EventTriple[]): ExistingShadowLayer {
  const envelopes: MinimalEventEnvelope[] = [];
  const links: Record<string, EventLinkBody> = {};
  const bodies: Record<string, EventBody> = {};
  for (const t of triples) {
    envelopes.push(t.envelope);
    if (t.link) links[t.link.event_id] = t.link;
    if (t.body) bodies[t.body.body_id] = t.body;
  }
  return { envelopes, links, bodies, stubs: {} };
}

function runtimeTriple(ev: LedgerEvent, seq: number): EventTriple {
  return projectLegacyEvent(ev, { ledgerSeq: seq });
}

function expectStorageCode(fn: () => unknown, code: string) {
  try { fn(); } catch (e) {
    expect(isStorageError(e) && (e as { code: string }).code === code).toBe(true);
    return;
  }
  throw new Error(`expected StorageError ${code}, got no throw`);
}

describe('D3a-3-3B happy path：全晋升、身份零改动、确定性补建', () => {
  it('完整 validated_shadow 全部 promoted，身份逐字节不变，seq 连续', () => {
    const e0 = created(uuid(), OID, 'SENTINEL-私密甲');
    const e1 = updated(uuid(), OID);
    const inline = [e0, e1];
    const existing = shadowOf([runtimeTriple(e0, 0), runtimeTriple(e1, 1)]);
    const before = JSON.stringify(existing);
    const r = planShadowPromotion({ activationId: ACT, inlineEvents: inline, existing });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.promoted).toHaveLength(2);
    expect(r.backfilled).toHaveLength(0);
    expect(r.carriedStubs).toHaveLength(0);
    expect(r.intended.map((t) => t.envelope.ledger_seq)).toEqual([0, 1]);
    // 身份零改动：promoted 结果与输入影子 canonical 相等，且不修改入参
    r.items.forEach((it, i) => {
      expect(it.identity_unchanged).toBe(true);
      expect(it.identity.event_id).toBe(inline[i].id);
      expect(it.triple.envelope.audit_token).toBe(existing.envelopes[i].audit_token);
    });
    expect(JSON.stringify(existing)).toBe(before);
    // 最小信封不含正文，正文只在内容体
    expect(JSON.stringify(r.intended.map((t) => t.envelope))).not.toContain('SENTINEL-私密甲');
    expect(r.gate.ok).toBe(true);
    expect(r.counts.promoted_count).toBe(2);
  });

  it('尾部缺失项 backfilled：身份=v5(activation_id:legacy_id)，补全后 seq 接续', () => {
    const e0 = created(uuid(), OID, 'x');
    const e1 = created(uuid(), OID2, 'y');
    const inline = [e0, e1];
    const existing = shadowOf([runtimeTriple(e0, 0)]); // 只落了第一条影子
    const r = planShadowPromotion({ activationId: ACT, inlineEvents: inline, existing });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.promoted).toHaveLength(1);
    expect(r.backfilled).toHaveLength(1);
    const bf = r.backfilled[0];
    expect(bf.legacy_event_id).toBe(e1.id);
    expect(bf.target_seq).toBe(1);
    expect(bf.identity_unchanged).toBe(false); // 缺失项身份为新派生，不是既有身份保留
    expect(bf.identity.event_id).toBe(uuidV5(LEGACY_MIGRATION_ID_NAMESPACE, `${ACT}:${e1.id}`));
    expect(bf.identity.audit_token).toBe(uuidV5(LEGACY_MIGRATION_ID_NAMESPACE, `${ACT}:${e1.id}:audit`));
    expect(r.intended.map((t) => t.envelope.ledger_seq)).toEqual([0, 1]);
  });

  it('backfill 确定性：同 activation_id 重跑逐字节一致；不同 activation_id 只改补建身份', () => {
    const e0 = created(uuid(), OID, 'x');
    const e1 = updated(uuid(), OID);
    const inline = [e0, e1];
    // 既有影子只建一次（运行期 audit/body 为随机持久身份）；规划器对同一既有影子必须确定性
    const existing = shadowOf([runtimeTriple(e0, 0)]);
    const mk = () => planShadowPromotion({ activationId: ACT, inlineEvents: inline, existing });
    const a = mk(); const b = mk();
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const other = '11111111-2222-4333-8444-555555555555';
    const c = planShadowPromotion({ activationId: other, inlineEvents: inline, existing });
    expect(a.ok && c.ok).toBe(true);
    if (!a.ok || !c.ok) throw new Error('expected ok');
    // promoted 身份不变；backfilled 身份随 activation_id 变化
    expect(a.promoted[0].identity.audit_token).toBe(c.promoted[0].identity.audit_token);
    expect(a.backfilled[0].identity.event_id).not.toBe(c.backfilled[0].identity.event_id);
  });
});

describe('D3a-3-3B 阻断：篡改、孤儿、重复、层结构、序列断裂', () => {
  it('篡改正文并同步重算 content_sha256 → shadow_conflict，整计划 ok:false', () => {
    const e0 = created(uuid(), OID, '原文');
    const t = runtimeTriple(e0, 0);
    // 攻击者改 payload 并重算 body 自身哈希，使一致性校验通过
    const tamperedPayload = { object: { id: OID, type: 'note', status: 'active', content: '被篡改' } };
    if (t.body) {
      (t.body as { payload: Record<string, unknown> }).payload = tamperedPayload;
      (t.body as { content_sha256: string }).content_sha256 = checksumOf(tamperedPayload);
    }
    const r = planShadowPromotion({ activationId: ACT, inlineEvents: [e0], existing: shadowOf([t]) });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((x) => x.reason_code === 'shadow_conflict')).toBe(true);
  });

  it('既有信封在内联与存根中都无来源 → orphan_shadow', () => {
    const e0 = created(uuid(), OID, 'x');
    const ghost = created(uuid(), OID2, 'ghost');
    const existing = shadowOf([runtimeTriple(e0, 0), runtimeTriple(ghost, 1)]);
    const r = planShadowPromotion({ activationId: ACT, inlineEvents: [e0], existing });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((x) => x.reason_code === 'orphan_shadow' && x.legacy_event_id === ghost.id)).toBe(true);
  });

  it('既有信封 event_id 重复 → duplicate_shadow_envelope', () => {
    const e0 = created(uuid(), OID, 'x');
    const layer = shadowOf([runtimeTriple(e0, 0)]);
    layer.envelopes.push({ ...layer.envelopes[0] });
    const r = planShadowPromotion({ activationId: ACT, inlineEvents: [e0], existing: layer });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((x) => x.reason_code === 'duplicate_shadow_envelope')).toBe(true);
  });

  it('B 类要求既有影子非空：envelopes 为空 → no_existing_shadow（这是 A 类首迁场景）', () => {
    const e0 = created(uuid(), OID, 'x');
    const r = planShadowPromotion({ activationId: ACT, inlineEvents: [e0], existing: shadowOf([]) });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((x) => x.reason_code === 'no_existing_shadow')).toBe(true);
  });

  it('补建无空位（既有 seq 连续、缺的内联夹在中间）→ sequence_break，禁止重排既有身份', () => {
    const e0 = created(uuid(), OID, 'x');
    const e1 = created(uuid(), OID2, 'mid');
    const e2 = updated(uuid(), OID);
    // e0→seq0、e2→seq1（连续占满），物理上夹在中间的 e1 缺影子 → 无空位
    const existing = shadowOf([runtimeTriple(e0, 0), runtimeTriple(e2, 1)]);
    const r = planShadowPromotion({ activationId: ACT, inlineEvents: [e0, e1, e2], existing });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((x) => x.reason_code === 'sequence_break')).toBe(true);
  });

  it('关联体外层键与内部 event_id 不符 → shadow_layer_shape', () => {
    const e0 = created(uuid(), OID, 'x');
    const existing = shadowOf([runtimeTriple(e0, 0)]);
    const link = Object.values(existing.links)[0];
    delete existing.links[link.event_id];
    existing.links['00000000-0000-4000-8000-000000000bad'] = link;
    const r = planShadowPromotion({ activationId: ACT, inlineEvents: [e0], existing });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((x) => x.reason_code === 'shadow_layer_shape')).toBe(true);
  });
});

describe('D3a-3-3B 导入存根 carried_stub 与交错序', () => {
  function stubFor(triple: EventTriple, sourceSeq: number): ImportAlignmentStub {
    const env = triple.envelope;
    return {
      event_id: env.event_id,
      ledger_seq: env.ledger_seq,
      source_ledger_seq: sourceSeq,
      event_type_family: env.event_type_family,
      event_type_envelope_safe: env.event_type_envelope_safe,
      occurred_at: env.occurred_at,
      actor_class: env.actor_class,
      source_class: env.source_class,
      origin: 'v4_import',
    };
  }

  it('存根事件无内联、原样携带，且与内联事件交错序正确（既有 seq 即 rank）', () => {
    const e0 = created(uuid(), OID, 'a');
    const e1 = updated(uuid(), OID);
    // 内联 e0→seq0、e1→seq2，导入存根占 seq1
    const t0 = runtimeTriple(e0, 0);
    const stubEv = created(uuid(), OID2, 'imported');
    const tStub = runtimeTriple(stubEv, 1);
    const t1 = runtimeTriple(e1, 2);
    const existing = shadowOf([t0, tStub, t1]);
    existing.stubs = { [tStub.envelope.event_id]: stubFor(tStub, 7) };
    const r = planShadowPromotion({ activationId: ACT, inlineEvents: [e0, e1], existing });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.intended.map((t) => t.envelope.event_id)).toEqual([
      t0.envelope.event_id, tStub.envelope.event_id, t1.envelope.event_id,
    ]);
    expect(r.promoted).toHaveLength(2);
    expect(r.carriedStubs).toHaveLength(1);
    expect(r.carriedStubs[0].identity.event_id).toBe(tStub.envelope.event_id);
    expect(r.carriedStubs[0].identity.ledger_seq).toBe(1);
  });

  it('存根 ledger_seq 与既有信封 seq 不一致 → sequence_break', () => {
    const e0 = created(uuid(), OID, 'a');
    const stubEv = created(uuid(), OID2, 'imp');
    const t0 = runtimeTriple(e0, 0);
    const tStub = runtimeTriple(stubEv, 1);
    const existing = shadowOf([t0, tStub]);
    const stub = stubFor(tStub, 0);
    stub.ledger_seq = 9; // 与信封 seq=1 不一致
    existing.stubs = { [tStub.envelope.event_id]: stub };
    const r = planShadowPromotion({ activationId: ACT, inlineEvents: [e0], existing });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((x) => x.reason_code === 'sequence_break')).toBe(true);
  });
});

describe('D3a-3-3B 结构级 fail-closed', () => {
  it('activation_id 非 UUID → 抛 ERR_INVALID_STATE', () => {
    const e0 = created(uuid(), OID, 'x');
    expectStorageCode(
      () => planShadowPromotion({ activationId: 'not-uuid', inlineEvents: [e0], existing: shadowOf([runtimeTriple(e0, 0)]) }),
      'ERR_INVALID_STATE',
    );
  });

  it('inlineEvents 非数组 → 抛 ERR_EVENT_CORRUPT', () => {
    expectStorageCode(
      () => planShadowPromotion({ activationId: ACT, inlineEvents: {} as unknown as LedgerEvent[], existing: shadowOf([]) }),
      'ERR_EVENT_CORRUPT',
    );
  });

  it('未知 event_type（语义层六类 quarantine）→ ok:false 且不产目标三层', () => {
    const bad = {
      id: uuid(), event_type: 'not_a_type', object_id: OID, object_type: 'note', timestamp: TS,
      actor: 'user', source: 'user', payload: { x: 1 }, idempotency_key: null,
    } as unknown as LedgerEvent;
    // 手工构造一个最小既有信封形状（绕过运行期投影，因为运行期投影本身就会拒绝未知类型）
    const env = {
      event_id: bad.id, ledger_seq: 0, event_type_family: 'lifecycle', event_type_envelope_safe: null,
      occurred_at: TS, actor_class: 'user', source_class: 'user', envelope_schema_version: 1,
      has_link_body: false, has_content_body: false, audit_token: uuid(), audit_metadata: null,
    } as unknown as MinimalEventEnvelope;
    const r = planShadowPromotion({
      activationId: ACT, inlineEvents: [bad],
      existing: { envelopes: [env], links: {}, bodies: {}, stubs: {} },
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((x) => x.stage === 'semantics')).toBe(true);
  });
});
