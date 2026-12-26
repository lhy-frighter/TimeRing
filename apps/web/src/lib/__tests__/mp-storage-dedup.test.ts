/**
 * D3a-3-2 hardening P1：MainProcessAdapter 启动水合去重。
 * 兼容输入同时携带 event_triples（三层事实源）与 events（过渡期内联增量）时，
 * 同一 event_id 只能投影一次——hydrateTriples 必须把三层 event_id 登记进 eventSeq，
 * 否则构造器兼容分支会把同一事件再 ingest 一遍（重复三层/重复计数）。
 */
import { describe, it, expect } from 'vitest';
import { MainProcessAdapter, type StorageSession } from '../mp-storage';
import {
  createEvent,
  LedgerEventSchema,
  projectLegacyEvent,
  type AnyObject,
} from '@growth-partner/kernel';

const OID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
function action(): AnyObject {
  const now = '2026-09-12T00:00:00.000Z';
  return {
    id: OID, type: 'action', status: 'active', source: 'user', title: 't', detail: '',
    commitment_id: null, tags: [], context_refs: [], created_at: now, updated_at: now,
  } as unknown as AnyObject;
}
const EID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function sessionWith(triples: unknown[], events: unknown[]): StorageSession {
  return {
    ok: true,
    mode: 'file',
    schema_version: 2,
    generation: 1,
    projection: {
      objects: [action()],
      event_triples: triples as never,
      events: events as never,
    },
    migration_state: 'none',
  };
}

describe('D3a-3-2 hardening P1 MainProcessAdapter 混合输入去重', () => {
  it('同一 event_id 同时出现在 event_triples 与 events：只投影一次，不重复三层', () => {
    const evt = LedgerEventSchema.parse({
      ...createEvent('created', OID, 'action', 'user', 'user', { object: action() }),
      id: EID,
    });
    const tr = projectLegacyEvent(evt, { ledgerSeq: 0 });
    const adapter = new MainProcessAdapter(sessionWith([tr], [evt]));
    const triples = adapter.getSessionEventViews();
    expect(triples.length).toBe(1);
    expect(triples[0].envelope.event_id).toBe(EID);
    // 三层信封不重复
    const ids = triples.map((t: { envelope: { event_id: string } }) => t.envelope.event_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('只有 event_triples（正常启动快照）：正常水合', () => {
    const evt = LedgerEventSchema.parse({
      ...createEvent('created', OID, 'action', 'user', 'user', { object: action() }),
      id: EID,
    });
    const tr = projectLegacyEvent(evt, { ledgerSeq: 0 });
    const adapter = new MainProcessAdapter(sessionWith([tr], []));
    expect(adapter.getSessionEventViews().length).toBe(1);
  });

  it('events 中出现 event_triples 没有的新事件（回执增量）：仍会补投影', () => {
    const evt1 = LedgerEventSchema.parse({
      ...createEvent('created', OID, 'action', 'user', 'user', { object: action() }),
      id: EID,
    });
    const tr1 = projectLegacyEvent(evt1, { ledgerSeq: 0 });
    const otherId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const evt2 = LedgerEventSchema.parse({
      ...createEvent('archived', OID, 'action', 'user', 'user', {}),
      id: otherId,
    });
    const adapter = new MainProcessAdapter(sessionWith([tr1], [evt1, evt2]));
    const ids = adapter.getSessionEventViews().map((t: { envelope: { event_id: string } }) => t.envelope.event_id).sort();
    expect(ids).toEqual([EID, otherId].sort());
  });
});
