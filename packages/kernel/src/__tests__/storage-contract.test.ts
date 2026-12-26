/**
 * M3·D1 统一存储语义契约测试（M3-D1-STORAGE-CONTRACT；D1 加固版）。
 * 同一组用例参数化跑 MemoryStorage 与 JsonFileStorage，锁死统一语义；
 * 另对 JsonFileStorage 验证原子落盘、meta 持久化、幂等重放与重启恢复。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Kernel } from '../kernel';
import { MemoryStorage } from '../storage/memory-storage';
import { JsonFileStorage } from '../storage/json-file-storage';
import { StorageError, isStorageError, type StorageAdapter } from '../storage';
import type { AnyObject } from '../schema/objects';
function expectCode(fn: () => unknown, code: string) {
  try { fn(); } catch (e) {
    expect(isStorageError(e) && e.code === code).toBe(true);
    return;
  }
  throw new Error('expected StorageError ' + code);
}
import { createEvent } from '../schema/events';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

type Factory = () => { storage: StorageAdapter; reopen?: () => StorageAdapter };

const tmpDirs: string[] = [];
const factories: Record<string, Factory> = {
  MemoryStorage: () => ({ storage: new MemoryStorage() }),
  JsonFileStorage: () => {
    const dir = mkdtempSync(join(tmpdir(), 'gp-contract-'));
    tmpDirs.push(dir);
    const make = () => new JsonFileStorage(dir);
    return { storage: make(), reopen: make };
  },
};

for (const [name, factory] of Object.entries(factories)) {
  describe(`storage contract · ${name}`, () => {
    let storage: StorageAdapter;
    let reopen: (() => StorageAdapter) | undefined;
    let kernel: Kernel;

    beforeEach(() => {
      const made = factory();
      storage = made.storage;
      reopen = made.reopen;
      kernel = new Kernel({ storage });
    });

    function note(content: string) {
      return kernel.recordObject({ type: 'note', content });
    }

    it('insert returns receipt; generation advances only on real change', () => {
      const n = note('a');
      const g1 = storage.getGeneration();
      expect(g1).toBeGreaterThan(0);

      // 同 id 同内容：幂等成功、不推进 generation
      const same = storage.insertObject(storage.getObject(n.id)!);
      expect(same.changed).toBe(false);
      expect(same.existing).toBe(true);
      expect(storage.getGeneration()).toBe(g1);

      // 同 id 异内容：冲突
      const conflict = { ...storage.getObject(n.id)!, content: 'different' } as AnyObject;
      expectCode(() => storage.insertObject(conflict), 'ERR_ID_CONFLICT');
    });

    it('update missing -> NOT_FOUND; same content idempotent; changed advances', () => {
      const n = note('b');
      const cur = storage.getObject(n.id)!;
      const noop = storage.updateObject(n.id, cur);
      expect(noop.changed).toBe(false);

      expectCode(() => storage.updateObject('does-not-exist', cur), 'ERR_NOT_FOUND');

      const g = storage.getGeneration();
      const r = storage.updateObject(n.id, { ...cur, content: 'b2' } as AnyObject);
      expect(r.changed).toBe(true);
      expect(storage.getGeneration()).toBe(g + 1);
    });

    it('delete missing is idempotent (alreadyAbsent); present deletes once', () => {
      const miss = storage.deleteObjectPermanent('nope');
      expect(miss.changed).toBe(false);
      expect(miss.alreadyAbsent).toBe(true);

      const n = note('c');
      const g = storage.getGeneration();
      const r = storage.deleteObjectPermanent(n.id);
      expect(r.changed).toBe(true);
      expect(storage.getObject(n.id)).toBeNull();
      expect(storage.getGeneration()).toBe(g + 1);
      // 再删幂等
      expect(storage.deleteObjectPermanent(n.id).alreadyAbsent).toBe(true);
    });

    it('appendEvent: same id / same idempotency key yields single event', () => {
      const n = note('d');
      const e1 = createEvent('archived', n.id, 'note', 'user', 'user', {});
      e1.idempotency_key = 'k-1';
      const r1 = storage.appendEvent(e1);
      expect(r1.changed).toBe(true);

      const sameId = { ...e1 };
      expect(storage.appendEvent(sameId).existing).toBe(true);

      // 同键 + 同命令 + 同 canonical 内容（新 event.id 不影响）→ 幂等命中
      const e2 = createEvent('archived', n.id, 'note', 'user', 'user', {});
      e2.idempotency_key = 'k-1';
      const r2 = storage.appendEvent(e2);
      expect(r2.changed).toBe(false);
      expect(r2.existing).toBe(true);

      expect(storage.getAllEvents().filter((e) => e.idempotency_key === 'k-1')).toHaveLength(1);
    });

    it('idempotency: same key but DIFFERENT payload -> ERR_IDEMPOTENCY_CONFLICT, no generation bump', () => {
      const n = note('idem-payload');
      const g0 = storage.getGeneration();
      const a = createEvent('archived', n.id, 'note', 'user', 'user', { previous_status: 'active' });
      a.idempotency_key = 'key-x';
      expect(storage.appendEvent(a).changed).toBe(true);
      const gAfterFirst = storage.getGeneration();

      const b = createEvent('archived', n.id, 'note', 'user', 'user', { previous_status: 'archived' });
      b.idempotency_key = 'key-x';
      expectCode(() => storage.appendEvent(b), 'ERR_IDEMPOTENCY_CONFLICT');
      // 冲突不推进 generation、不产生第二条事件
      expect(storage.getGeneration()).toBe(gAfterFirst);
      expect(storage.getAllEvents().filter((e) => e.idempotency_key === 'key-x')).toHaveLength(1);
      expect(gAfterFirst).toBeGreaterThan(g0);
    });

    it('idempotency: same key but DIFFERENT command(event_type) -> conflict', () => {
      const n = note('idem-cmd');
      const a = createEvent('archived', n.id, 'note', 'user', 'user', { previous_status: 'x1' });
      a.idempotency_key = 'key-cmd';
      storage.appendEvent(a);
      const b = createEvent('updated', n.id, 'note', 'user', 'user', { before: { x: 1 }, after: { x: 2 }, changed_fields: ['x'] });
      b.idempotency_key = 'key-cmd';
      expectCode(() => storage.appendEvent(b), 'ERR_IDEMPOTENCY_CONFLICT');
    });

    it('idempotency: payload key ORDER differs but canonical-equal -> still idempotent hit', () => {
      const n = note('idem-order');
      const a = createEvent('updated', n.id, 'note', 'user', 'user', { before: { a: 1, b: 2 }, after: { a: 1, b: 2 }, changed_fields: ['a'] });
      a.idempotency_key = 'key-order';
      storage.appendEvent(a);
      const b = createEvent('updated', n.id, 'note', 'user', 'user', { after: { a: 1, b: 2 }, changed_fields: ['a'], before: { b: 2, a: 1 } });
      b.idempotency_key = 'key-order';
      const hit = storage.appendEvent(b);
      expect(hit.changed).toBe(false);
      expect(hit.existing).toBe(true);
      expect(storage.getAllEvents().filter((e) => e.idempotency_key === 'key-order')).toHaveLength(1);
    });

    it('event seq is monotonic and getAllEvents stays in append order', () => {
      const n = note('e');
      const seqs: number[] = [];
      for (let i = 0; i < 3; i++) {
        const ev = createEvent('updated', n.id, 'note', 'user', 'user', { before: { i }, after: { i }, changed_fields: ['i'] });
        seqs.push(storage.appendEvent(ev).seq);
      }
      expect(seqs).toEqual([seqs[0], seqs[0] + 1, seqs[0] + 2]);
      expect(storage.getAllEvents().map((e) => e.id)).toHaveLength(3 + 1); // +1 created
    });

    it('objects read in stable insertion (seq) order regardless of timestamps', () => {
      const a = note('first');
      const b = note('second');
      // 即使把后插入对象的 created_at 改早，读取顺序仍按 seq
      const bb = storage.getObject(b.id)!;
      storage.updateObject(b.id, { ...bb, created_at: '2000-01-01T00:00:00.000Z' } as AnyObject);
      const ids = storage.getAllObjects().map((o) => o.id);
      expect(ids.indexOf(a.id)).toBeLessThan(ids.indexOf(b.id));
    });

    it('receipt carries SHA-256 checksum, FNV fast fingerprint, commit id and ISO timestamp', () => {
      const n = note('f');
      const r = storage.insertObject(storage.getObject(n.id)!); // idempotent receipt still shaped
      expect(r.ok).toBe(true);
      expect(r.checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(r.fast_fingerprint).toMatch(/^fnv1a-/);
      expect(r.commit_id).toBeTruthy();
      expect(r.persisted_at).toMatch(/Z$/);
    });

    if (name === 'JsonFileStorage') {
      it('file backend: meta/generation survive reopen; half-written tmp is ignored', () => {
        note('persist');
        const ev = createEvent('archived', note('g').id, 'note', 'user', 'user', {});
        storage.appendEvent(ev);
        const genBefore = storage.getGeneration();
        storage.flush();

        // 制造一个半截 tmp 文件，重启不应读取它、不应损坏加载
        const dir = (storage as unknown as { dataDir: string }).dataDir;
        writeFileSync(join(dir, 'event-ledger.json.tmp'), '{ broken json', 'utf-8');

        const reopened = reopen!();
        expect(reopened.getGeneration()).toBe(genBefore);
        expect(reopened.getAllObjects().length).toBeGreaterThanOrEqual(2);
        expect(reopened.getAllEvents().length).toBeGreaterThanOrEqual(1);
      });

      it('file backend: idempotent replay after reopen returns ORIGINAL receipt, no duplicate', () => {
        const n = note('replay');
        const first = createEvent('updated', n.id, 'note', 'user', 'user', { before: { v: 1 }, after: { v: 2 }, changed_fields: ['v'] });
        first.idempotency_key = 'replay-key';
        const r1 = storage.appendEvent(first);
        storage.flush();
        const eventCount = storage.getAllEvents().length;

        const reopened = reopen!();
        const replay = createEvent('updated', n.id, 'note', 'user', 'user', { after: { v: 2 }, changed_fields: ['v'], before: { v: 1 } });
        replay.idempotency_key = 'replay-key';
        const r2 = reopened.appendEvent(replay);
        expect(r2.changed).toBe(false);
        expect(r2.existing).toBe(true);
        expect(r2.commit_id).toBe(r1.commit_id); // 回第一次的原始回执
        expect(reopened.getAllEvents()).toHaveLength(eventCount); // 不重复生成事件
      });

      it('file backend: corrupt critical file -> ERR_STORAGE_CORRUPT', () => {
        note('corrupt');
        storage.flush();
        const dir = (storage as unknown as { dataDir: string }).dataDir;
        writeFileSync(join(dir, 'raw-materials.json'), '{ not json', 'utf-8');
        expectCode(() => reopen!(), 'ERR_STORAGE_CORRUPT');
      });
    }
  });
}

describe('StorageError shape', () => {
  it('exposes stable code', () => {
    const e = new StorageError('ERR_NOT_FOUND', 'x');
    expect(isStorageError(e)).toBe(true);
    expect(e.code).toBe('ERR_NOT_FOUND');
  });
});

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// existsSync 用于文件后端断言，保留引用以防 tree-shake 告警
void existsSync;
