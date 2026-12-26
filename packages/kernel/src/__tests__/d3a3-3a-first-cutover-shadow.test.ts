/**
 * D3a-3-3A 契约测试：A 类 D2 首次 cutover 由 live+archive 生成三层 shadow/staging（只准备、不激活）。
 * 覆盖设计 v0.2.1 §5.1/§9/§11：
 *   - 正文只来自 archive（内联标记事件无正文），archive 完整性重算 + has_payload 双射；
 *   - 复用唯一语义投影器 + first_cutover 身份物化（RFC4122 v5 公式），同输入逐字节确定；
 *   - 信封 event_id 与内联 target id 公式一致、seq 按物理序连续、records 外层键闭合；
 *   - 六类 quarantine / archive 对账全部 blocking（ok:false，不产 triples）；
 *   - 物理序断裂与非 UUID migration_id fail-closed；shadow 不携带激活代/ledger_format_version。
 */
import { describe, it, expect } from 'vitest';
import {
  buildFirstCutoverShadow,
  type LegacyLiveEvent,
  type LegacyArchiveEntry,
} from '../schema/first-cutover-shadow';
import { LEGACY_MIGRATION_ID_NAMESPACE } from '../schema/event-activation';
import { uuidV5 } from '../schema/name-uuid';
import { checksumOf } from '../storage/receipt';
import { isStorageError } from '../storage/errors';

const MID = '7c1e9d2a-3b4c-4e5f-8a9b-0c1d2e3f4051';
const OID = '550e8400-e29b-41d4-a716-446655440000';
const TS = '2026-09-01T00:00:00.000Z';

interface RawLike {
  id: string;
  event_type: string;
  object_id: string;
  object_type: string;
  timestamp: string;
  payload: Record<string, unknown> | null;
}

/** 模拟 D2 prepareLegacyEvents：raw → live（+archive） */
function prepare(raw: RawLike[]): { live: LegacyLiveEvent[]; archive: LegacyArchiveEntry[] } {
  const live: LegacyLiveEvent[] = [];
  const archive: LegacyArchiveEntry[] = [];
  raw.forEach((ev, i) => {
    const hasPayload = ev.payload != null;
    live.push({
      legacy_event_id: ev.id,
      legacy_index: i,
      event_type: ev.event_type,
      object_id: ev.object_id,
      object_type: ev.object_type,
      timestamp: ev.timestamp,
      actor: 'user',
      source: 'user',
      has_payload: hasPayload,
      body_ref: hasPayload ? ev.id : null,
    });
    if (hasPayload) {
      archive.push({
        legacy_event_id: ev.id,
        legacy_index: i,
        body_sha256: checksumOf(ev.payload as Record<string, unknown>),
        payload: ev.payload as Record<string, unknown>,
        captured_at: TS,
      });
    }
  });
  return { live, archive };
}

function createdNote(id: string, oid: string, secret: string): RawLike {
  return {
    id, event_type: 'created', object_id: oid, object_type: 'note', timestamp: TS,
    payload: { object: { id: oid, type: 'note', status: 'active', content: secret } },
  };
}

function expectStorageCode(fn: () => unknown, code: string) {
  try { fn(); } catch (e) {
    expect(isStorageError(e) && (e as { code: string }).code === code).toBe(true);
    return;
  }
  throw new Error(`expected StorageError ${code}, got no throw`);
}

describe('D3a-3-3A happy path：闭合 shadow、确定性、身份公式、records 形态', () => {
  it('live+archive 生成闭合三层，信封 id 等于内联 target id 公式、seq 连续', () => {
    const { live, archive } = prepare([
      createdNote('old-1', OID, 'SENTINEL-甲'),
      { id: 'old-2', event_type: 'updated', object_id: OID, object_type: 'note', timestamp: TS,
        payload: { before: { content: 'a' }, after: { content: 'b' }, changed_fields: ['content'] } },
    ]);
    const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.envelopes).toHaveLength(2);
    expect(r.envelopes.map((e) => e.ledger_seq)).toEqual([0, 1]);
    r.envelopes.forEach((env, i) => {
      const expectId = uuidV5(LEGACY_MIGRATION_ID_NAMESPACE, `${MID}:old-${i + 1}`);
      expect(env.event_id).toBe(expectId);
    });
    // links 外层键 = event_id；bodies 外层键 = body_id，且每条信封都能在 records 找到对应
    for (const env of r.envelopes) {
      expect(Object.prototype.hasOwnProperty.call(r.links, env.event_id)).toBe(true);
      expect(r.links[env.event_id].event_id).toBe(env.event_id);
    }
    const bodyIds = Object.keys(r.bodies);
    expect(bodyIds.length).toBe(2);
    for (const bid of bodyIds) expect(r.bodies[bid].body_id).toBe(bid);
    // 正文来自 archive：bodies 携带原文，最小信封不携带正文
    expect(JSON.stringify(r.bodies)).toContain('SENTINEL-甲');
    expect(JSON.stringify(r.envelopes)).not.toContain('SENTINEL-甲');
    // 三计数与闸门闭合
    expect(r.gate.ok).toBe(true);
    expect(r.counts.envelope_count).toBe(2);
    expect(r.counts.link_count).toBe(2);
    expect(r.counts.body_count).toBe(2);
    expect(r.reconciliation).toHaveLength(2);
  });

  it('同输入 + 同 IdentityContext 任意次数逐字节相同（无随机/时钟）', () => {
    const { live, archive } = prepare([createdNote('old-1', OID, 'x')]);
    const a = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    const b = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('不同 migration_id 派生不同信封身份（迁移隔离）', () => {
    const { live, archive } = prepare([createdNote('old-1', OID, 'x')]);
    const a = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    const other = '11111111-2222-4333-8444-555555555555';
    const c = buildFirstCutoverShadow({ migrationId: other, liveEvents: live, archive });
    expect(a.ok && c.ok).toBe(true);
    if (!a.ok || !c.ok) throw new Error('expected ok');
    expect(a.envelopes[0].event_id).not.toBe(c.envelopes[0].event_id);
  });

  it('linkless 审计事件（exported）不产 link/body 但仍产信封，archive 仅承载 audit 元数据', () => {
    const payload = { format: 'json', object_count: 0, event_count: 0 };
    const live: LegacyLiveEvent[] = [{
      legacy_event_id: 'old-1', legacy_index: 0, event_type: 'exported', object_id: OID,
      object_type: 'governance', timestamp: TS, actor: 'system', source: 'system',
      has_payload: true, body_ref: 'old-1',
    }];
    const archive: LegacyArchiveEntry[] = [{
      legacy_event_id: 'old-1', legacy_index: 0, body_sha256: checksumOf(payload), payload, captured_at: TS,
    }];
    const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.envelopes).toHaveLength(1);
    expect(Object.keys(r.links)).toHaveLength(0);
    expect(Object.keys(r.bodies)).toHaveLength(0);
    expect(r.counts.link_count).toBe(0);
    expect(r.counts.body_count).toBe(0);
  });
});

describe('D3a-3-3A archive 对账：篡改/缺失/重复/孤儿全部 blocking', () => {
  it('archive 正文被篡改（重算 sha 不符）→ ok:false archive_sha_mismatch，不产三层', () => {
    const { live, archive } = prepare([createdNote('old-1', OID, 'orig')]);
    archive[0].payload = { object: { id: OID, type: 'note', content: 'TAMPERED' } }; // body_sha256 未同步
    const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((b) => b.reason_code === 'archive_sha_mismatch')).toBe(true);
  });

  it('live 声明有正文但 archive 缺失 → archive_missing', () => {
    const { live } = prepare([createdNote('old-1', OID, 'x')]);
    const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive: [] });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((b) => b.reason_code === 'archive_missing')).toBe(true);
  });

  it('archive 同一 legacy_event_id 重复 → archive_duplicate', () => {
    const { live, archive } = prepare([createdNote('old-1', OID, 'x')]);
    archive.push({ ...archive[0] });
    const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((b) => b.reason_code === 'archive_duplicate')).toBe(true);
  });

  it('live 声明无正文却存在 archive 条目 → archive_unexpected', () => {
    const live: LegacyLiveEvent[] = [{
      legacy_event_id: 'old-1', legacy_index: 0, event_type: 'created', object_id: OID,
      object_type: 'note', timestamp: TS, actor: 'user', source: 'user', has_payload: false, body_ref: null,
    }];
    const archive: LegacyArchiveEntry[] = [{
      legacy_event_id: 'old-1', legacy_index: 0, body_sha256: checksumOf({}), payload: {}, captured_at: TS,
    }];
    const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((b) => b.reason_code === 'archive_unexpected')).toBe(true);
  });

  it('archive 存在 live 不引用的孤儿正文 → archive_unexpected', () => {
    const { live, archive } = prepare([createdNote('old-1', OID, 'x')]);
    archive.push({ legacy_event_id: 'ghost', legacy_index: 9, body_sha256: checksumOf({ z: 1 }), payload: { z: 1 } });
    const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((b) => b.legacy_event_id === 'ghost')).toBe(true);
  });
});

describe('D3a-3-3A 六类 quarantine 与结构级 fail-closed', () => {
  it('未知 event_type → 语义层 quarantine，ok:false 不放行', () => {
    const live: LegacyLiveEvent[] = [{
      legacy_event_id: 'old-1', legacy_index: 0, event_type: 'not_a_real_type', object_id: OID,
      object_type: 'note', timestamp: TS, actor: 'user', source: 'user', has_payload: true, body_ref: 'old-1',
    }];
    const archive: LegacyArchiveEntry[] = [{
      legacy_event_id: 'old-1', legacy_index: 0, body_sha256: checksumOf({ x: 1 }), payload: { x: 1 },
    }];
    const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((b) => b.stage === 'semantics')).toBe(true);
  });

  it('legacy_index 与物理位置不一致 → 抛 ERR_EVENT_CORRUPT（staging 结构损坏）', () => {
    const { live, archive } = prepare([createdNote('old-1', OID, 'x')]);
    live[0].legacy_index = 5; // 物理位置 0
    expectStorageCode(
      () => buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive }),
      'ERR_EVENT_CORRUPT',
    );
  });

  it('migration_id 非 UUID → 抛 ERR_INVALID_STATE（first_cutover 身份命名空间输入）', () => {
    const { live, archive } = prepare([createdNote('old-1', OID, 'x')]);
    expectStorageCode(
      () => buildFirstCutoverShadow({ migrationId: 'mig-not-uuid', liveEvents: live, archive }),
      'ERR_INVALID_STATE',
    );
  });

  it('时间戳为数字时归一为 ISO（与 finalize isoTimestamp 同口径）', () => {
    const payload = { format: 'json', object_count: 0, event_count: 0 };
    const live: LegacyLiveEvent[] = [{
      legacy_event_id: 'old-1', legacy_index: 0, event_type: 'exported', object_id: OID,
      object_type: 'governance', timestamp: 0, actor: 'system', source: 'system',
      has_payload: true, body_ref: 'old-1',
    }];
    const archive: LegacyArchiveEntry[] = [{
      legacy_event_id: 'old-1', legacy_index: 0, body_sha256: checksumOf(payload), payload,
    }];
    const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.envelopes[0].occurred_at).toBe('1970-01-01T00:00:00.000Z');
  });
});

describe('D3a-3-3A boundary hardening：输入结构 fail-closed，绝不静默置空/跳过校验', () => {
  it('archive 非数组（对象/字符串/null 形态）→ 抛 ERR_EVENT_CORRUPT，不静默当空数组', () => {
    const { live } = prepare([createdNote('old-1', OID, 'x')]);
    for (const bad of [{ 'old-1': {} }, 'not-array']) {
      expectStorageCode(
        () => buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive: bad as unknown as LegacyArchiveEntry[] }),
        'ERR_EVENT_CORRUPT',
      );
    }
  });

  it('liveEvents 非数组 → 抛 ERR_EVENT_CORRUPT', () => {
    expectStorageCode(
      () => buildFirstCutoverShadow({ migrationId: MID, liveEvents: { x: 1 } as unknown as LegacyLiveEvent[], archive: [] }),
      'ERR_EVENT_CORRUPT',
    );
  });

  it('archive 缺 body_sha256（null）→ archive_shape_invalid blocking，不跳过完整性校验', () => {
    const { live, archive } = prepare([createdNote('old-1', OID, 'x')]);
    archive[0].body_sha256 = null;
    const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((b) => b.reason_code === 'archive_shape_invalid')).toBe(true);
  });

  it('archive body_sha256 为空串 → archive_shape_invalid blocking', () => {
    const { live, archive } = prepare([createdNote('old-1', OID, 'x')]);
    archive[0].body_sha256 = '' as unknown as string;
    const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((b) => b.reason_code === 'archive_shape_invalid')).toBe(true);
  });

  it('archive legacy_index 与 live 物理位置错位 → archive_shape_invalid blocking', () => {
    const { live, archive } = prepare([createdNote('old-1', OID, 'x')]);
    archive[0].legacy_index = 9; // live 位置为 0
    const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((b) => b.reason_code === 'archive_shape_invalid')).toBe(true);
  });

  it('archive 条目 payload 非对象/缺 legacy_event_id → archive_shape_invalid blocking', () => {
    const { live } = prepare([createdNote('old-1', OID, 'x')]);
    const archive = [
      { legacy_event_id: 'old-1', legacy_index: 0, body_sha256: checksumOf({ x: 1 }), payload: [1, 2] },
    ] as unknown as LegacyArchiveEntry[];
    const r = buildFirstCutoverShadow({ migrationId: MID, liveEvents: live, archive });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.blocking.some((b) => b.reason_code === 'archive_shape_invalid')).toBe(true);
  });
});
