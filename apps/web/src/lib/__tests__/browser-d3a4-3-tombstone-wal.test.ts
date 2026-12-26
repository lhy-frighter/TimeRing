/**
 * D3a-4-3 浏览器后端命令墓碑 + WAL 崩溃收敛契约。
 * 覆盖：
 *  - markCommandErased 后同实例/重载重放恒 ERR_CONTENT_ERASED；
 *    gp:storage-meta 中墓碑只有 {command,tombstone_token,erased_at} 三字段，
 *    旧 fingerprint 与正文哨兵不进 meta；
 *  - prepared journal 之后业务键写入中断：本实例锁死，重新构造时 WAL 收敛，
 *    墓碑落盘、journal 清除，重放仍拒（绝不出现“键丢失变 new”的半态）；
 *  - journal 本身写入失败（prepared 之前）：业务键零改动，重载后旧台账仍 hit。
 * Browser 不实现 redactEventTriples（平台禁入），见 browser-d3a4-2 守卫测试。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BrowserStorageAdapter } from '../browser-storage';
import { createEvent, StorageError } from '@growth-partner/kernel';
import type { AnyObject } from '@growth-partner/kernel';

type Store = Record<string, string>;

function makeLocalStorageStub() {
  const store: Store = {};
  const stub = {
    getItem: (k: string) => (k in store ? store[k] : null),
    setItem: (k: string, v: string) => {
      store[k] = String(v);
    },
    removeItem: (k: string) => {
      delete store[k];
    },
    key: (i: number) => Object.keys(store)[i] ?? null,
    get length() {
      return Object.keys(store).length;
    },
    __store: store,
  };
  return stub;
}

let stub: ReturnType<typeof makeLocalStorageStub>;

beforeEach(() => {
  stub = makeLocalStorageStub();
  vi.stubGlobal('localStorage', stub);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const OID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SENTINEL = '用户私人原话哨兵句-browser-tombstone-不得复活-43';

function makeAction(title = '行动正文'): AnyObject {
  const now = new Date().toISOString();
  return {
    id: OID,
    type: 'action',
    status: 'active',
    source: 'user',
    confidence: null,
    created_at: now,
    updated_at: now,
    title,
    description: '',
    tags: [],
    action_status: 'pending',
  } as unknown as AnyObject;
}

function appendCreated(adapter: BrowserStorageAdapter, key: string, title = '行动正文') {
  const evt = createEvent('created', OID, 'action', 'user', 'user', { object: makeAction(title) });
  evt.idempotency_key = key;
  return adapter.appendEvent(evt, { command: 'CreateAction', fingerprint: 'fp-' + key });
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (e) {
    expect((e as StorageError).code, (e as Error)?.message).toBe(code);
    return;
  }
  throw new Error(`expected StorageError ${code}, but no throw`);
}

function readMeta(): { data: Record<string, any> } {
  return JSON.parse(stub.__store['gp:storage-meta']);
}

describe('D3a-4-3 BrowserStorage 命令墓碑持久化', () => {
  it('mark 后同实例与重载重放恒拒；meta 墓碑仅三字段，fingerprint/正文不残留', () => {
    const a = new BrowserStorageAdapter();
    appendCreated(a, 'idem-43-1', SENTINEL);
    a.flush();

    a.markCommandErased('idem-43-1', 'CreateAction');
    expectCode(() => appendCreated(a, 'idem-43-1'), 'ERR_CONTENT_ERASED');

    const meta = readMeta().data;
    const tomb = meta.idemErased['idem-43-1'];
    expect(tomb).toBeTruthy();
    expect(Object.keys(tomb).sort()).toEqual(['command', 'erased_at', 'tombstone_token']);
    expect(tomb.command).toBe('CreateAction');
    expect(meta.idem?.['idem-43-1']).toBeUndefined();
    const metaText = stub.__store['gp:storage-meta'];
    expect(metaText).not.toContain('fp-idem-43-1');
    expect(metaText).not.toContain(SENTINEL);

    // 重新构造（刷新）：WAL 已清、墓碑随 meta 持久化，重放仍拒
    expect(stub.__store['gp:tx-journal']).toBeUndefined();
    const reloaded = new BrowserStorageAdapter();
    expectCode(() => appendCreated(reloaded, 'idem-43-1'), 'ERR_CONTENT_ERASED');
  });

  it('prepared 之后业务键中断：本实例锁死；重新构造 WAL 收敛后墓碑落盘、重放仍拒', () => {
    const a = new BrowserStorageAdapter();
    appendCreated(a, 'idem-43-crash');
    a.flush();

    // journal（prepared）允许写入，随后第一个业务键（gp:storage-meta）抛错
    const origSet = stub.setItem.bind(stub);
    const origGet = stub.getItem.bind(stub);
    const origRemove = stub.removeItem.bind(stub);
    vi.stubGlobal('localStorage', {
      getItem: origGet,
      removeItem: origRemove,
      key: stub.key,
      setItem: (k: string, v: string) => {
        if (k === 'gp:tx-journal') origSet(k, v);
        else throw new Error('模拟逐键写入中断');
      },
      get length() { return Object.keys(stub.__store).length; },
    });

    expectCode(() => a.markCommandErased('idem-43-crash', 'CreateAction'), 'ERR_STORAGE_RECOVERY_REQUIRED');
    // prepared journal 保留现场
    expect(stub.__store['gp:tx-journal']).toBeDefined();
    // 本实例已锁死，不能继续读写
    expectCode(() => appendCreated(a, 'idem-43-crash'), 'ERR_STORAGE_RECOVERY_REQUIRED');

    // 刷新：恢复正常 localStorage 后重新构造，recoverPendingWal 收敛 after-image
    vi.stubGlobal('localStorage', stub);
    const reloaded = new BrowserStorageAdapter();
    expect(stub.__store['gp:tx-journal']).toBeUndefined();
    expectCode(() => appendCreated(reloaded, 'idem-43-crash'), 'ERR_CONTENT_ERASED');
    const tomb = readMeta().data.idemErased['idem-43-crash'];
    expect(Object.keys(tomb).sort()).toEqual(['command', 'erased_at', 'tombstone_token']);
  });

  it('journal 写入本身失败（prepared 之前）：磁盘零改动，重载后旧台账仍 hit', () => {
    const a = new BrowserStorageAdapter();
    appendCreated(a, 'idem-43-prefail');
    a.flush();
    const metaBefore = stub.__store['gp:storage-meta'];

    // journal 键写入即抛错：prepared 从未落盘，业务键一个都不能动
    const origGet = stub.getItem.bind(stub);
    vi.stubGlobal('localStorage', {
      getItem: origGet,
      removeItem: stub.removeItem.bind(stub),
      key: stub.key,
      setItem: (k: string) => {
        if (k === 'gp:tx-journal') throw new Error('模拟配额不足，journal 无法写入');
        throw new Error('prepared 之前不应写入任何业务键');
      },
      get length() { return Object.keys(stub.__store).length; },
    });

    expectCode(() => a.markCommandErased('idem-43-prefail', 'CreateAction'), 'ERR_WRITE_FAILED');
    vi.stubGlobal('localStorage', stub);

    // 磁盘 meta 原样、无 journal、无墓碑
    expect(stub.__store['gp:storage-meta']).toBe(metaBefore);
    expect(stub.__store['gp:tx-journal']).toBeUndefined();
    expect(readMeta().data.idemErased?.['idem-43-prefail']).toBeUndefined();

    // hardening P0：同一实例内存也必须回滚——旧台账仍 hit（不是 ERR_CONTENT_ERASED），
    // 实例未被锁死，可继续接收其他命令
    expect(() => appendCreated(a, 'idem-43-prefail')).not.toThrow();
    expect(a.getAllEvents()).toHaveLength(1);
    const internals = a as unknown as {
      commit: { erasedEntries(): Record<string, unknown> };
      idempotencyIndex: Map<string, string>;
    };
    expect(internals.commit.erasedEntries()['idem-43-prefail']).toBeUndefined();
    expect(internals.idempotencyIndex.has('idem-43-prefail')).toBe(true);
    expect(() => appendCreated(a, 'idem-43-prefail-other')).not.toThrow();

    // 重载后旧命令仍为正常台账：重放幂等 hit（不抛错、不重复）
    const reloaded = new BrowserStorageAdapter();
    expect(() => appendCreated(reloaded, 'idem-43-prefail')).not.toThrow();
    expect(reloaded.getAllEvents()).toHaveLength(2);
  });

  it('hardening：同键同命令重放返回原墓碑零写入；异命令冲突、台账命令不匹配冲突、缺键 NOT_FOUND', () => {
    const a = new BrowserStorageAdapter();
    appendCreated(a, 'idem-43-retry');
    a.flush();
    const metaHashBefore = stub.__store['gp:storage-meta'];

    const first = a.markCommandErased('idem-43-retry', 'CreateAction');
    expect(first.outcome).toBe('erased');
    const metaHashAfterFirst = stub.__store['gp:storage-meta'];
    expect(metaHashAfterFirst).not.toBe(metaHashBefore);

    // 同键同命令：同一墓碑（token/erased_at 不漂移），localStorage 零写入
    const second = a.markCommandErased('idem-43-retry', 'CreateAction');
    expect(second).toEqual({ outcome: 'already_erased', tombstone: first.tombstone });
    expect(stub.__store['gp:storage-meta']).toBe(metaHashAfterFirst);
    expect(stub.__store['gp:tx-journal']).toBeUndefined();

    // 重载后仍是同一墓碑
    const reloaded = new BrowserStorageAdapter();
    const afterRestart = reloaded.markCommandErased('idem-43-retry', 'CreateAction');
    expect(afterRestart).toEqual({ outcome: 'already_erased', tombstone: first.tombstone });

    // 同键不同命令：稳定冲突，不覆盖、零写入
    const metaHashBeforeConflict = stub.__store['gp:storage-meta'];
    expectCode(() => reloaded.markCommandErased('idem-43-retry', 'CreateNote'), 'ERR_IDEMPOTENCY_CONFLICT');
    expect(stub.__store['gp:storage-meta']).toBe(metaHashBeforeConflict);

    // 正常台账命令不匹配：拒绝误标，仍可重放 hit
    appendCreated(reloaded, 'idem-43-mismatch');
    expectCode(() => reloaded.markCommandErased('idem-43-mismatch', 'ArchiveAction'), 'ERR_IDEMPOTENCY_CONFLICT');
    expect(() => appendCreated(reloaded, 'idem-43-mismatch')).not.toThrow();

    // 缺键：NOT_FOUND，不凭空造墓碑
    expectCode(() => reloaded.markCommandErased('idem-43-missing', 'CreateAction'), 'ERR_NOT_FOUND');
    expect(readMeta().data.idemErased?.['idem-43-missing']).toBeUndefined();
  });
});
