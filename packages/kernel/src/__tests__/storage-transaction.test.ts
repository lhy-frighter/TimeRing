/**
 * 多文件事务（M3·D1，方案见 docs/M3-D1-TRANSACTION.md）测试：
 * - commitDomain 让对象+事件+meta 原子提交、只推进一次 generation；
 * - 幂等重放不产生第二份、同键异指纹冲突、stale generation 拒绝；
 * - 崩溃矩阵：prepared 回滚 / committing 中途收敛 / committed 清理 / stage 损坏显式失败。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { JsonFileStorage } from '../storage/json-file-storage';
import {
  MemoryStorage,
  isStorageError,
  sha256Text,
  type StorageAdapter,
} from '../storage';
import { createEvent, type LedgerEvent } from '../schema/events';
import type { AnyObject } from '../schema/objects';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  renameSync,
  existsSync,
  cpSync,
  rmdirSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-txn-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function action(title: string): AnyObject {
  return { id: randomUUID(), type: 'action', title, status: 'pending', tags: [] } as unknown as AnyObject;
}
function createdEvent(obj: AnyObject): LedgerEvent {
  // D3a-1：created/action 必须符合登记 Schema（GrowthCreated：携带 object 全量快照）
  return createEvent('created', obj.id, 'action', 'user', 'user', { object: obj as unknown as Record<string, unknown> });
}
function expectCode(fn: () => unknown, code: string) {
  try { fn(); } catch (e) {
    expect(isStorageError(e) && e.code === code).toBe(true);
    return;
  }
  throw new Error('expected ' + code);
}

describe('commitDomain atomic object+event (Memory + File)', () => {
  function makeBackend(kind: 'memory' | 'file'): { storage: StorageAdapter; reopen?: () => StorageAdapter } {
    if (kind === 'memory') return { storage: new MemoryStorage() };
    const dir = newDir();
    return { storage: new JsonFileStorage(dir), reopen: () => new JsonFileStorage(dir) };
  }

  for (const kind of ['memory', 'file'] as const) {
    it(`[${kind}] one commit adds object+event together, generation +1`, () => {
      const { storage } = makeBackend(kind);
      const a = action('写周报');
      const e = createdEvent(a);
      const r = storage.commitDomain({
        command: 'CreateAction',
        upsertObjects: [a],
        appendEvents: [e],
      });
      expect(r.objects).toHaveLength(1);
      expect(r.events).toHaveLength(1);
      expect(storage.getObject(a.id)).not.toBeNull();
      expect(storage.getEventsByObject(a.id)).toHaveLength(1);
      expect(storage.getGeneration()).toBe(1);
      expect(r.receipt.checksum_algorithm).toBe('sha256');
      expect(r.receipt.canonicalization_version).toBe(1);
    });

    it(`[${kind}] idempotent replay returns first receipt, no duplicate`, () => {
      const { storage, reopen } = makeBackend(kind);
      const a = action('刷题');
      const e = createdEvent(a);
      const fp = 'sha256:fixed';
      const first = storage.commitDomain({
        command: 'CreateAction', idempotencyKey: 'k1', fingerprint: fp,
        upsertObjects: [a], appendEvents: [e],
      });
      const e2 = createdEvent(a); // 新 event.id，但同命令同指纹
      const again = storage.commitDomain({
        command: 'CreateAction', idempotencyKey: 'k1', fingerprint: fp,
        upsertObjects: [a], appendEvents: [e2],
      });
      expect(again.receipt.existing).toBe(true);
      expect(again.receipt.commit_id).toBe(first.receipt.commit_id);
      expect(storage.getAllObjects()).toHaveLength(1);
      expect(storage.getAllEvents()).toHaveLength(1);

      if (reopen) {
        const r = reopen();
        const e3 = createdEvent(a);
        const afterRestart = r.commitDomain({
          command: 'CreateAction', idempotencyKey: 'k1', fingerprint: fp,
          upsertObjects: [a], appendEvents: [e3],
        });
        expect(afterRestart.receipt.existing).toBe(true);
        expect(afterRestart.receipt.commit_id).toBe(first.receipt.commit_id);
        expect(r.getAllObjects()).toHaveLength(1);
        expect(r.getAllEvents()).toHaveLength(1);
      }
    });

    it(`[${kind}] same key different fingerprint -> conflict, no generation bump`, () => {
      const { storage } = makeBackend(kind);
      const a = action('a');
      storage.commitDomain({
        command: 'CreateAction', idempotencyKey: 'k2', fingerprint: 'sha256:1',
        upsertObjects: [a], appendEvents: [createdEvent(a)],
      });
      const g = storage.getGeneration();
      const b = action('b');
      expectCode(() => storage.commitDomain({
        command: 'CreateAction', idempotencyKey: 'k2', fingerprint: 'sha256:2',
        upsertObjects: [b], appendEvents: [createdEvent(b)],
      }), 'ERR_IDEMPOTENCY_CONFLICT');
      expect(storage.getGeneration()).toBe(g);
      expect(storage.getAllObjects()).toHaveLength(1);
    });

    it(`[${kind}] stale baseGeneration -> VERSION_CONFLICT`, () => {
      const { storage } = makeBackend(kind);
      const a = action('a');
      expectCode(() => storage.commitDomain({
        command: 'CreateAction', baseGeneration: 99,
        upsertObjects: [a], appendEvents: [createdEvent(a)],
      }), 'ERR_VERSION_CONFLICT');
      expect(storage.getAllObjects()).toHaveLength(0);
    });
  }
});

describe('FileTransaction crash matrix (file backend only)', () => {
  // D3a-1：一次事务现在同时落事件三层桶（CreateAction 不写 proposals.json）
  const FILES = [
    'raw-materials.json',
    'event-ledger.json',
    'storage-meta.json',
    'event-envelopes.json',
    'event-links.json',
    'event-bodies.json',
  ];

  /** 在 clone 目录成功提交，产出"目标新内容"三件套 */
  function buildIntended(baseDir: string, next: (s: JsonFileStorage) => void) {
    const clone = mkdtempSync(join(tmpdir(), 'gp-txn-clone-'));
    dirs.push(clone);
    cpSync(baseDir, clone, { recursive: true });
    // clone 里不能带 txn
    rmSync(join(clone, 'txn'), { recursive: true, force: true });
    const s = new JsonFileStorage(clone);
    next(s);
    const texts: Record<string, string> = {};
    for (const f of FILES) texts[f] = readFileSync(join(clone, f), 'utf-8');
    rmSync(clone, { recursive: true, force: true });
    return texts;
  }

  function layTxn(baseDir: string, txid: string, state: 'prepared' | 'committing', texts: Record<string, string>) {
    const stageDir = join(baseDir, 'txn', txid);
    mkdirSync(stageDir, { recursive: true });
    const targets = [];
    for (const f of FILES) {
      writeFileSync(join(stageDir, f + '.stage'), texts[f], 'utf-8');
      targets.push({ file: f, sha: sha256Text(texts[f]) });
    }
    const journal = {
      txid, state, targets,
      created_at: '2026-09-05T00:00:00.000Z', updated_at: '2026-09-05T00:00:00.000Z',
    };
    writeFileSync(join(baseDir, 'txn', txid + '.journal.json'), JSON.stringify(journal, null, 2), 'utf-8');
    return stageDir;
  }

  it('prepared crash -> rollback: object/event both absent, txn cleaned', () => {
    const dir = newDir();
    const base = new JsonFileStorage(dir);
    const a1 = action('base');
    base.commitDomain({ command: 'CreateAction', upsertObjects: [a1], appendEvents: [createdEvent(a1)] });

    const intended = buildIntended(dir, (s) => {
      const a2 = action('second');
      s.commitDomain({ command: 'CreateAction', upsertObjects: [a2], appendEvents: [createdEvent(a2)] });
    });
    layTxn(dir, 'tx-prep', 'prepared', intended); // 未翻 committing，正式文件全旧

    const reopened = new JsonFileStorage(dir); // 构造时恢复
    expect(reopened.getAllObjects()).toHaveLength(1); // 第二笔被回滚
    expect(reopened.getAllEvents()).toHaveLength(1);
    expect(existsSync(join(dir, 'txn'))).toBe(false);
  });

  it('committing crash mid-rename -> recovery converges: object+event both present', () => {
    const dir = newDir();
    const base = new JsonFileStorage(dir);
    const a1 = action('base');
    base.commitDomain({ command: 'CreateAction', upsertObjects: [a1], appendEvents: [createdEvent(a1)] });

    const a2 = action('second');
    const intended = buildIntended(dir, (s) => {
      s.commitDomain({ command: 'CreateAction', upsertObjects: [a2], appendEvents: [createdEvent(a2)] });
    });
    const stageDir = layTxn(dir, 'tx-mid', 'committing', intended);
    // 模拟只完成第一个 rename（raw-materials），其余停在旧版
    renameSync(join(stageDir, 'raw-materials.json.stage'), join(dir, 'raw-materials.json'));

    const reopened = new JsonFileStorage(dir); // 恢复器补齐 event-ledger/meta
    expect(reopened.getAllObjects()).toHaveLength(2);
    expect(reopened.getAllEvents()).toHaveLength(2);
    expect(reopened.getObject(a2.id)).not.toBeNull();
    expect(reopened.getEventsByObject(a2.id)).toHaveLength(1);
    expect(reopened.getGeneration()).toBe(2);
    expect(existsSync(join(dir, 'txn'))).toBe(false);
  });

  it('committed leftover -> cleaned, data intact', () => {
    const dir = newDir();
    const base = new JsonFileStorage(dir);
    const a1 = action('base');
    base.commitDomain({ command: 'CreateAction', upsertObjects: [a1], appendEvents: [createdEvent(a1)] });
    const stageDir = join(dir, 'txn', 'tx-done');
    mkdirSync(stageDir, { recursive: true });
    writeFileSync(join(stageDir, 'x.stage'), 'junk', 'utf-8');
    writeFileSync(join(dir, 'txn', 'tx-done.journal.json'), JSON.stringify({
      txid: 'tx-done', state: 'committed', targets: [],
      created_at: 'x', updated_at: 'x',
    }), 'utf-8');

    const reopened = new JsonFileStorage(dir);
    expect(reopened.getAllObjects()).toHaveLength(1);
    expect(existsSync(join(dir, 'txn'))).toBe(false);
  });

  it('committing with a missing/corrupt stage -> ERR_STORAGE_CORRUPT, no half commit', () => {
    const dir = newDir();
    const base = new JsonFileStorage(dir);
    const a1 = action('base');
    base.commitDomain({ command: 'CreateAction', upsertObjects: [a1], appendEvents: [createdEvent(a1)] });
    const a2 = action('second');
    const intended = buildIntended(dir, (s) => {
      s.commitDomain({ command: 'CreateAction', upsertObjects: [a2], appendEvents: [createdEvent(a2)] });
    });
    const stageDir = layTxn(dir, 'tx-bad', 'committing', intended);
    // 删掉 event-ledger stage，恢复无法收敛
    rmSync(join(stageDir, 'event-ledger.json.stage'));
    expectCode(() => new JsonFileStorage(dir), 'ERR_STORAGE_CORRUPT');
    void rmdirSync;
  });
});
