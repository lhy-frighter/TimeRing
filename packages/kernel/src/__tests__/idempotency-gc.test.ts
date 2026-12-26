import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonFileStorage } from '../storage/json-file-storage';
import { createEvent } from '../schema/events';
import {
  planIdempotencyGc,
  validateIdempotencyKey,
  defaultIdempotencyGcPolicy,
  IDEMPOTENCY_KEY_MAX_LENGTH,
  type IdempotencyGcPolicy,
} from '../storage/idempotency-gc';
import type { IdemRecord } from '../storage/receipt';

function rec(command: string, persistedAt: string | null): IdemRecord {
  return {
    command,
    fingerprint: 'sha256:' + 'a'.repeat(64),
    receipt: {
      ok: true,
      commit_id: 'c',
      generation: 1,
      seq: 0,
      checksum: 'sha256:' + 'b'.repeat(64),
      checksum_algorithm: 'sha256',
      canonicalization_version: 1,
      fast_fingerprint: 'fnv1a-00000000',
      persisted_at: (persistedAt ?? '') as string,
      scope: 'file',
      changed: true,
    },
  };
}

function policy(over: Partial<IdempotencyGcPolicy> = {}): IdempotencyGcPolicy {
  return { ...defaultIdempotencyGcPolicy(Date.parse('2026-09-09T00:00:00Z')), ...over };
}

describe('idempotency key validation', () => {
  it('accepts normal printable keys', () => {
    expect(validateIdempotencyKey('turn-550e8400-e29b-41d4-a716-446655440000').ok).toBe(true);
  });
  it('rejects empty / non-string / overlong / control chars', () => {
    expect(validateIdempotencyKey('')).toMatchObject({ ok: false, reason: 'empty_or_non_string' });
    expect((validateIdempotencyKey(123 as unknown as string)).ok).toBe(false);
    expect(validateIdempotencyKey('a'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH + 1))).toMatchObject({ ok: false, reason: 'too_long' });
    expect(validateIdempotencyKey('line\nbreak')).toMatchObject({ ok: false, reason: 'bad_charset' });
  });
});

describe('planIdempotencyGc', () => {
  it('keeps permanent governance/migration/erasure records regardless of age', () => {
    const records: Record<string, IdemRecord> = {
      g: rec('RecordGovernanceDecision', '2000-01-01T00:00:00Z'),
      e: rec('RequestErasure', '2000-01-01T00:00:00Z'),
      old: rec('CreateAction', '2000-01-01T00:00:00Z'),
    };
    const plan = planIdempotencyGc(records, policy());
    expect(plan.keptKeys.sort()).toEqual(['e', 'g']);
    expect(plan.evicted.map((x) => x.key)).toEqual(['old']);
    expect(plan.evicted[0].reason).toBe('ttl');
    expect(plan.protectedCount).toBe(2);
  });

  it('treats undated non-protected records as evictable, undated protected ones stay', () => {
    const records: Record<string, IdemRecord> = {
      g: rec('RecordGovernanceDecision', null),
      x: rec('AppendUserMessage', null),
    };
    const plan = planIdempotencyGc(records, policy());
    expect(plan.keptKeys).toEqual(['g']);
    expect(plan.evicted[0]).toMatchObject({ key: 'x', reason: 'legacy_undated' });
  });

  it('per-command retention override applies', () => {
    const records = { a: rec('AppendUserMessage', '2026-09-08T12:00:00Z') };
    const plan = planIdempotencyGc(records, policy({ defaultTtlMs: 1000, retentionByCommand: { AppendUserMessage: 'permanent' as const, RecordGovernanceDecision: 'permanent' as const, RequestErasure: 'permanent' as const, AdvanceMigration: 'permanent' as const } }));
    expect(plan.keptKeys).toEqual(['a']);
  });

  it('capacity eviction is oldest-first and never touches protected records', () => {
    const records: Record<string, IdemRecord> = {};
    records.perm = rec('RecordGovernanceDecision', '2000-01-01T00:00:00Z');
    records.new = rec('CreateAction', '2026-09-08T00:00:00Z');
    records.mid = rec('CreateAction', '2026-09-05T00:00:00Z');
    records.old = rec('CreateAction', '2026-09-01T00:00:00Z');
    const plan = planIdempotencyGc(records, policy({ defaultTtlMs: 10 ** 12, maxEntries: 3 }));
    expect(plan.keptKeys.sort()).toEqual(['mid', 'new', 'perm']);
    expect(plan.evicted.map((x) => x.key)).toEqual(['old']);
    expect(plan.evicted[0].reason).toBe('capacity');
  });

  it('flags overflowProtected when protected records alone exceed cap (never hard-deletes them)', () => {
    const records: Record<string, IdemRecord> = {};
    for (let i = 0; i < 3; i++) records['p' + i] = rec('RequestErasure', '2026-09-01T00:00:00Z');
    const plan = planIdempotencyGc(records, policy({ maxEntries: 1 }));
    expect(plan.keptKeys).toHaveLength(3);
    expect(plan.overflowProtected).toBe(true);
    expect(plan.evicted).toHaveLength(0);
  });

  it('does not mutate its input', () => {
    const records = { a: rec('CreateAction', '2000-01-01T00:00:00Z') };
    const snapshot = JSON.stringify(records);
    planIdempotencyGc(records, policy());
    expect(JSON.stringify(records)).toBe(snapshot);
  });
});

describe('JsonFileStorage.gcIdempotency', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gp-gc-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function noteObj(id: string) {
    return {
      id, type: 'note' as const, created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
      source: 'user' as const, confidence: null, tags: [] as string[], status: 'active' as const, content: id,
      context_refs: [] as string[],
    };
  }

  it('rejects malformed idempotency keys on commitDomain', () => {
    const s = new JsonFileStorage(dir);
    expect(() => s.commitDomain({ command: 'CreateAction', idempotencyKey: 'bad\nkey', upsertObjects: [noteObj(cryptoId())] }))
      .toThrowError(/ERR_BAD_IDEMPOTENCY_KEY/);
    expect(s.getAllObjects()).toHaveLength(0);
  });

  it('gc evicts expired ordinary records, keeps protected, persists across reopen, and preserves objects/events', () => {
    const now = Date.parse('2026-09-09T00:00:00Z');
    let s = new JsonFileStorage(dir);
    const govObj = noteObj(cryptoId());
    s.commitDomain({ command: 'CreateAction', idempotencyKey: 'ordinary-old', fingerprint: 'sha256:ord', upsertObjects: [noteObj(cryptoId())] });
    s.commitDomain({ command: 'RecordGovernanceDecision', idempotencyKey: 'gov-perm', fingerprint: 'sha256:gov', upsertObjects: [govObj] });
    // 把普通记录的 persisted_at 人为改老（直接改 meta 模拟 31 天前）
    const metaPath = join(dir, 'storage-meta.json');
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    meta.data.idem['ordinary-old'].receipt.persisted_at = '2026-08-01T00:00:00Z';
    const { writeFileSync } = require('fs');
    writeFileSync(metaPath, JSON.stringify(meta, null, 2));

    s = new JsonFileStorage(dir); // 重载入
    const plan = s.gcIdempotency({}, now);
    expect(plan.evicted.map((x) => x.key)).toEqual(['ordinary-old']);
    expect(plan.keptKeys).toEqual(['gov-perm']);
    // 对象与事件未受影响
    expect(s.getAllObjects()).toHaveLength(2);

    s = new JsonFileStorage(dir);
    const plan2 = s.gcIdempotency({}, now);
    expect(plan2.before).toBe(1);
    expect(plan2.evicted).toHaveLength(0);
    // 受保护命令仍可幂等重放（记录还在 → hit，不产生第二个对象）
    const before = s.getAllObjects().length;
    const r = s.commitDomain({ command: 'RecordGovernanceDecision', idempotencyKey: 'gov-perm', fingerprint: 'sha256:gov', upsertObjects: [govObj] });
    expect(r.receipt.existing).toBe(true);
    expect(s.getAllObjects()).toHaveLength(before);
    expect(existsSync(metaPath)).toBe(true);
  });
});

describe('JsonFileStorage.getObjectIdByIdempotencyKey（W4 收口 1）', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gp-idem-obj-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function noteObj(id: string) {
    return {
      id, type: 'note' as const, created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
      source: 'user' as const, confidence: null, tags: [] as string[], status: 'active' as const, content: id,
      context_refs: [] as string[],
    };
  }
  // 镜像 main.cjs CreateAction 的事件接线：事件携带命令幂等键（idempotency_key）。
  function createdEvt(obj: ReturnType<typeof noteObj>, idemKey: string) {
    const evt = createEvent('created', obj.id, 'note', 'user', 'user', { object: obj as unknown as Record<string, unknown> });
    evt.idempotency_key = idemKey;
    return evt;
  }

  it('resolves the original object id from the idempotency key (inline + reopened link tiers)', () => {
    let s = new JsonFileStorage(dir);
    const obj = noteObj(cryptoId());
    s.commitDomain({ command: 'CreateAction', idempotencyKey: 'wb-action:s1', fingerprint: 'sha256:s1', upsertObjects: [obj], appendEvents: [createdEvt(obj, 'wb-action:s1')] });
    // 首次提交后（内联事件层）即可解析
    expect(s.getObjectIdByIdempotencyKey('wb-action:s1')).toBe(obj.id);
    // 重启水合后（事件可能已入三层关联体）仍解析到同一对象
    s = new JsonFileStorage(dir);
    expect(s.getObjectIdByIdempotencyKey('wb-action:s1')).toBe(obj.id);
    // 未提交过的键 → null（调用方据此 fail-closed，不返回幽灵对象）
    expect(s.getObjectIdByIdempotencyKey('wb-action:missing')).toBeNull();
  });

  it('still resolves via the links fallback when the index lacks the key', () => {
    const s = new JsonFileStorage(dir);
    const obj = noteObj(cryptoId());
    s.commitDomain({ command: 'CreateAction', idempotencyKey: 'wb-action:s2', fingerprint: 'sha256:s2', upsertObjects: [obj], appendEvents: [createdEvt(obj, 'wb-action:s2')] });
    // 模拟索引缺失：清空 idempotencyIndex 后应经关联体兜底扫描解析
    (s as unknown as { idempotencyIndex: Map<string, string> }).idempotencyIndex.clear();
    expect(s.getObjectIdByIdempotencyKey('wb-action:s2')).toBe(obj.id);
  });
});

function cryptoId() {
  return globalThis.crypto.randomUUID();
}
