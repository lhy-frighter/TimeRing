/**
 * M3·D1/D3a-2 浏览器后端 commitDomain 原子性测试。
 *
 * D3a-2 起多键提交走 gp:tx-journal WAL；D3a-2-hardening 收紧为：
 *  - journal 写入失败（含配额）→ 业务键一个没动，等价事务未开始；
 *  - 业务键逐写中途失败（journal 已 prepared）→ 当前实例立即 recovery_required，
 *    拒绝后续一切读写（防止磁盘已收敛/内存回旧的分叉）；只有重新构造按 after
 *    前向收敛到完整目标态（要么旧值、要么完整新值，永不半态）；
 *  - 持久故障（配额仍耗尽）下重建 → fail-closed 抛错，不猜测覆盖业务键。
 * 能力边界：localStorage 无 fsync，WAL 提供键级崩溃收敛，不等同文件端 fsync 级耐久。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BrowserStorageAdapter } from '../browser-storage';
import type { AnyObject } from '@growth-partner/kernel';

type Store = Record<string, string>;

function makeLocalStorageStub() {
  const store: Store = {};
  let failOnKey: string | null = null;
  const stub = {
    getItem: (k: string) => (k in store ? store[k] : null),
    setItem: (k: string, v: string) => {
      if (failOnKey !== null && k === failOnKey) {
        throw new DOMException('Exceeded the quota', 'QuotaExceededError');
      }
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
    __failOn: (k: string | null) => {
      failOnKey = k;
    },
  };
  return stub;
}

type Stub = ReturnType<typeof makeLocalStorageStub>;
let stub: Stub;

beforeEach(() => {
  stub = makeLocalStorageStub();
  vi.stubGlobal('localStorage', stub);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeActionObj(id: string): AnyObject {
  const now = new Date().toISOString();
  return {
    id,
    type: 'action',
    status: 'active',
    source: 'user',
    confidence: null,
    created_at: now,
    updated_at: now,
    title: '测试行动',
    description: '',
    tags: [],
    action_status: 'pending',
  } as unknown as AnyObject;
}

const OID = '22222222-2222-4222-8222-222222222222';

function makeCommit(idempotencyKey: string, oid = OID) {
  return {
    command: 'CreateAction' as const,
    idempotencyKey,
    upsertObjects: [makeActionObj(oid)],
    appendEvents: [
      {
        id: crypto.randomUUID(),
        event_type: 'created' as const,
        object_id: oid,
        object_type: 'action' as const,
        timestamp: new Date().toISOString(),
        actor: 'user' as const,
        source: 'user' as const,
        payload: { object: makeActionObj(oid) },
      },
    ],
  };
}

describe('BrowserStorage commitDomain WAL 原子性', () => {
  it('成功提交：对象+事件+三层+meta 落 localStorage，journal 已清除，generation=1', () => {
    const a = new BrowserStorageAdapter();
    const res = a.commitDomain(makeCommit('k1', '11111111-1111-4111-8111-111111111111'));
    expect(res.receipt.generation).toBe(1);
    expect(a.getObject('11111111-1111-4111-8111-111111111111')).not.toBeNull();
    expect(JSON.parse(stub.__store['gp:raw-materials']).data).toBeTruthy();
    expect(JSON.parse(stub.__store['gp:event-erasable']).data.envelopes).toHaveLength(1);
    expect(stub.__store['gp:tx-journal']).toBeUndefined(); // 收敛后立即清 journal
  });

  it('journal 自身写入失败（配额）→ 业务键一个没动，内存回滚，generation 不推进', () => {
    const a = new BrowserStorageAdapter();
    const gen0 = a.getGeneration();
    stub.__failOn('gp:tx-journal'); // WAL 都写不进去：事务未开始
    expect(() => a.commitDomain(makeCommit('k-fail'))).toThrowError(/事务日志|业务数据保持原状/);

    expect(a.getObject(OID)).toBeNull();
    expect(a.getAllEvents()).toHaveLength(0);
    expect(a.getGeneration()).toBe(gen0);
    expect(stub.__store['gp:raw-materials']).toBeUndefined();
    expect(stub.__store['gp:event-ledger']).toBeUndefined();

    // 重建仍是空库（没有任何半态）
    const reloaded = new BrowserStorageAdapter();
    expect(reloaded.getObject(OID)).toBeNull();
    expect(reloaded.getAllEvents()).toHaveLength(0);
  });

  it('① 业务键中途失败（prepared 后）：当前实例进入 recovery_required，拒绝继续读写；重建才按 journal 收敛', () => {
    const a = new BrowserStorageAdapter();
    stub.__failOn('gp:event-ledger'); // journal 已 prepared，写第二个业务键时失败
    expect(() => a.commitDomain(makeCommit('k-mid'))).toThrow();

    // P0-1：prepared 之后失败，内存与磁盘是否一致已不可知——同一实例拒绝继续读写
    expect(() => a.getObject(OID)).toThrowError(/RECOVERY_REQUIRED|一致性未知/);
    expect(() => a.getAllEvents()).toThrowError(/RECOVERY_REQUIRED|一致性未知/);
    // 不重启直接发第二条普通领域命令：必须被拒绝，不能用旧内存覆盖可能已收敛的磁盘
    expect(() => a.commitDomain(makeCommit('k-mid-2', '44444444-4444-4444-8444-444444444444'))).toThrowError(
      /RECOVERY_REQUIRED|一致性未知/,
    );
    // journal 保留 prepared（未被业务路径删除）
    expect(JSON.parse(stub.__store['gp:tx-journal']).state).toBe('prepared');

    // 故障消除，重新构造：prepared 重放 → 对象/事件/三层全部到位（非半态）
    stub.__failOn(null);
    const reloaded = new BrowserStorageAdapter();
    expect(reloaded.getObject(OID)).not.toBeNull();
    expect(reloaded.getAllEvents()).toHaveLength(1);
    expect(reloaded.getEventTriples()).toHaveLength(1);
    expect(stub.__store['gp:tx-journal']).toBeUndefined();
    // 被拒绝的第二条命令没有留下任何对象
    expect(reloaded.getObject('44444444-4444-4444-8444-444444444444')).toBeNull();
  });

  it('持久故障下重建 fail-closed（不猜测覆盖业务键）', () => {
    const a = new BrowserStorageAdapter();
    stub.__failOn('gp:event-ledger');
    expect(() => a.commitDomain(makeCommit('k-persist'))).toThrow();
    // 故障不解除：重放仍失败 → 构造抛错，而不是带着半态启动
    expect(() => new BrowserStorageAdapter()).toThrow();
  });

  it('失败后同命令重放可干净成功，成功后重放回第一次回执', () => {
    const a = new BrowserStorageAdapter();
    stub.__failOn('gp:tx-journal');
    const req = makeCommit('k-retry', '33333333-3333-4333-8333-333333333333');
    expect(() => a.commitDomain(req)).toThrow();

    stub.__failOn(null);
    const ok = a.commitDomain(req);
    expect(ok.receipt.changed).toBe(true);
    const replay = a.commitDomain(req);
    expect(replay.receipt.existing).toBe(true);
    expect(replay.receipt.commit_id).toBe(ok.receipt.commit_id);
    expect(a.getGeneration()).toBe(ok.receipt.generation);
  });

  it('⑩ 不传显式 fingerprint：默认指纹随 meta 落盘，刷新重建后同键同内容仍命中', () => {
    let a = new BrowserStorageAdapter();
    const req = makeCommit('k-default-fp', '55555555-5555-4555-8555-555555555555');
    const ok = a.commitDomain(req); // 无 fingerprint 字段
    expect(ok.receipt.existing).toBeUndefined();
    a.flush();
    a = new BrowserStorageAdapter(); // 模拟刷新水合
    const replay = a.commitDomain({ ...req, appendEvents: req.appendEvents.map((e) => ({ ...e })) });
    expect(replay.receipt.existing).toBe(true);
    expect(replay.receipt.commit_id).toBe(ok.receipt.commit_id);
  });
});
