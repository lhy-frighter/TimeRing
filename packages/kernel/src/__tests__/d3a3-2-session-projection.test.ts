/**
 * D3a-3-2 hardening-2 P0-1：renderer 会话投影 DTO + 按对象历史投影测试。
 * 冻结：
 *  - 会话 DTO 的内容体只有状态字段（body_status/body_kind/redacted_at/omitted_by），
 *    绝不携带 payload（reason/快照/object/自由正文）、content_sha256、body_id、
 *    source_schema_version、created_at；
 *  - 自由文本 reason 只能经 projectObjectHistoryRows 按 object_id 限域返回且限长，
 *    changed_fields 取自关联体；入参只接受合法对象 UUID，拒绝 body_id 通用取正文；
 *  - 不匹配对象、redacted link 的事件不进入历史行。
 */
import { describe, it, expect } from 'vitest';
import { LedgerEventSchema } from '../schema/events';
import { createEvent } from '../schema/events';
import { projectLegacyEvent } from '../schema/event-registry';
import {
  projectBodyForSession,
  projectTripleForSession,
  projectTriplesForSession,
  projectObjectHistoryRows,
  projectLinkForSession,
  GovernanceEventLinkSchema,
  OBJECT_HISTORY_REASON_MAX_LEN,
  type EventTriple,
} from '../schema/event-layers';

const SECRET = 'PRIVATE-SNAPSHOT-SENTINEL-秘';
const OBJ_A = '11111111-1111-4111-8111-111111111111';
const OBJ_B = '22222222-2222-4222-8222-222222222222';

function presentTriple(objectId = OBJ_A, seq = 0, reason = 'user edited'): EventTriple {
  const evt = LedgerEventSchema.parse(
    createEvent('updated', objectId, 'note', 'user', 'user', {
      before: { title: 'old' },
      after: { title: 'new' },
      changed_fields: ['title'],
      reason,
    }),
  );
  const tr = projectLegacyEvent({ ...evt, id: objectId }, { ledgerSeq: seq });
  if (tr.body && tr.body.body_status === 'present') {
    tr.body.payload = {
      ...tr.body.payload,
      before: { title: 'old', secret: SECRET },
      after: { title: 'new', secret: SECRET },
      object: { id: 'obj-1', dump: SECRET },
      free_text: SECRET,
    };
  }
  return tr;
}

describe('projectBodyForSession 状态 DTO', () => {
  it('present：只留状态/类型，剥离 payload/content_sha256/body_id 等全部正文材料', () => {
    const tr = presentTriple();
    const dto = projectBodyForSession(tr.body);
    expect(dto).not.toBeNull();
    expect(dto!.body_status).toBe('present');
    expect(typeof dto!.body_kind).toBe('string');
    expect(dto).not.toHaveProperty('payload');
    expect(dto).not.toHaveProperty('content_sha256');
    expect(dto).not.toHaveProperty('body_id');
    expect(dto).not.toHaveProperty('source_schema_version');
    expect(dto).not.toHaveProperty('created_at');
    expect(JSON.stringify(dto)).not.toContain(SECRET);
    expect(JSON.stringify(dto)).not.toContain('user edited');
  });

  it('redacted/omitted：状态字段如实，无正文', () => {
    const redacted = presentTriple();
    redacted.body = {
      body_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      event_id: OBJ_A,
      source_schema_version: 'gp-inline-v0',
      created_at: '2026-09-12T00:00:00.000Z',
      body_kind: 'snapshot',
      body_status: 'redacted',
      payload: null,
      content_sha256: null,
      redacted_at: '2026-09-12T01:00:00.000Z',
    };
    const dto = projectBodyForSession(redacted.body);
    expect(dto!.body_status).toBe('redacted');
    expect(dto!.body_kind).toBeNull();
    expect(dto!.redacted_at).toBe('2026-09-12T01:00:00.000Z');
    expect(dto).not.toHaveProperty('payload');
  });

  it('null body → null DTO', () => {
    expect(projectBodyForSession(null)).toBeNull();
  });
});

describe('projectTripleForSession', () => {
  it('present：envelope/link 保留，body 变状态 DTO，整树无哨兵/无 reason/无哈希', () => {
    const tr = presentTriple();
    const projected = projectTripleForSession(tr);
    const json = JSON.stringify(projected);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain('user edited');
    expect(json).not.toContain('content_sha256');
    expect(projected.envelope).toBe(tr.envelope);
    // hardening-3 P1：link 现在是裁剪 DTO（新对象引用），不再原样下发完整关联体
    expect(projected.link).not.toBe(tr.link);
    expect(projected.link!.object_id).toBe(OBJ_A);
    expect(projected.link).not.toHaveProperty('object_type');
    expect(projected.body!.body_status).toBe('present');
    expect(projected.body).not.toHaveProperty('payload');
  });

  it('不修改原始 triple', () => {
    const tr = presentTriple();
    const before = JSON.stringify(tr);
    projectTripleForSession(tr);
    expect(JSON.stringify(tr)).toBe(before);
  });

  it('批量投影按 ledger_seq 升序', () => {
    const later = presentTriple(OBJ_A, 3);
    const earlier = presentTriple(OBJ_B, 1);
    const list = projectTriplesForSession([later, earlier]);
    expect(list.map((t) => t.envelope.ledger_seq)).toEqual([1, 3]);
    expect(JSON.stringify(list)).not.toContain(SECRET);
  });
});

describe('projectObjectHistoryRows 按对象限域历史', () => {
  it('只返回匹配对象的行，changed_fields 取关联体、reason 取 present 内容体', () => {
    const a = presentTriple(OBJ_A, 0, 'reason A');
    const b = presentTriple(OBJ_B, 1, 'reason B');
    const rows = projectObjectHistoryRows([b, a], OBJ_A);
    expect(rows).toHaveLength(1);
    expect(rows[0].changed_fields).toEqual(['title']);
    expect(rows[0].reason).toBe('reason A');
    expect(rows[0].body_status).toBe('present');
    expect(rows[0].body_redacted).toBe(false);
    expect(rows[0]).not.toHaveProperty('body_id');
    expect(rows[0]).not.toHaveProperty('content_sha256');
  });

  it('reason 超长截断并标记 reason_truncated', () => {
    const longReason = 'r'.repeat(OBJECT_HISTORY_REASON_MAX_LEN + 50);
    const tr = presentTriple(OBJ_A, 0, longReason);
    const rows = projectObjectHistoryRows([tr], OBJ_A);
    expect(rows[0].reason!.length).toBe(OBJECT_HISTORY_REASON_MAX_LEN);
    expect(rows[0].reason_truncated).toBe(true);
  });

  it('非 UUID 入参 fail-closed（拒绝 body_id 通用取正文）', () => {
    const tr = presentTriple();
    for (const bad of ['body-id-not-uuid', '']) {
      try {
        projectObjectHistoryRows([tr], bad);
        throw new Error('应当抛错');
      } catch (e) {
        expect((e as { code?: string }).code).toBe('ERR_PAYLOAD');
      }
    }
  });

  it('redacted link 不再归属任何对象；redacted body 标记 body_redacted', () => {
    const tr = presentTriple(OBJ_A, 0);
    tr.link = {
      link_kind: 'redacted',
      link_status: 'redacted',
      event_id: OBJ_A,
      redacted_at: '2026-09-12T01:00:00.000Z',
      tombstone_token: 'tombstone-token',
    } as unknown as EventTriple['link'];
    expect(projectObjectHistoryRows([tr], OBJ_A)).toHaveLength(0);
  });
});

describe('hardening-3 P1 SessionEventLinkDTO 裁剪治理关系', () => {
  const GOV_SENTINEL = 'GOV-RELATION-SENTINEL-秘';
  function governanceTriple(): EventTriple {
    const base = presentTriple();
    const link = GovernanceEventLinkSchema.parse({
      link_status: 'present',
      redacted_at: null,
      link_kind: 'governance',
      event_id: OBJ_A,
      event_type: 'governance',
      governance_kind: 'data_consent',
      object_id: OBJ_A,
      subject_ref: 'subject:' + GOV_SENTINEL,
      scope_ref: 'scope:' + GOV_SENTINEL,
      decision: 'cloud_allowed:' + GOV_SENTINEL,
      provider: 'provider-' + GOV_SENTINEL,
      model: 'model-' + GOV_SENTINEL,
      data_categories: ['health:' + GOV_SENTINEL],
      classification_reason: 'reason:' + GOV_SENTINEL,
      idempotency_key: 'idem-gov-1',
    });
    return { envelope: base.envelope, link, body: base.body };
  }

  it('治理关联体只下发 object_id/event_type/idempotency，subject_ref/scope_ref/decision/provider/model/data_categories 全部剥离', () => {
    const dtoLink = projectLinkForSession(governanceTriple().link!);
    const json = JSON.stringify(dtoLink);
    expect(json).not.toContain(GOV_SENTINEL);
    expect(dtoLink).not.toHaveProperty('subject_ref');
    expect(dtoLink).not.toHaveProperty('scope_ref');
    expect(dtoLink).not.toHaveProperty('decision');
    expect(dtoLink).not.toHaveProperty('provider');
    expect(dtoLink).not.toHaveProperty('model');
    expect(dtoLink).not.toHaveProperty('data_categories');
    expect(dtoLink).not.toHaveProperty('classification_reason');
    expect(dtoLink).not.toHaveProperty('governance_kind');
    expect(dtoLink.object_id).toBe(OBJ_A);
    expect(dtoLink.event_type).toBe('governance');
    expect(dtoLink.idempotency_key).toBe('idem-gov-1');
  });

  it('整树会话投影不含治理关系哨兵', () => {
    const projected = projectTripleForSession(governanceTriple());
    expect(JSON.stringify(projected)).not.toContain(GOV_SENTINEL);
    expect(projected.link).not.toHaveProperty('subject_ref');
  });
});
