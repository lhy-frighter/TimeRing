/**
 * M3·D3a-2(+hardening) 浏览器后端：WAL 崩溃收敛 + 严格 journal 校验 +
 * 三层并行权威 + 候选桶 + erased 墓碑。
 * hardening 新增：journal 必须带 after_checksum、tx_id 为 UUID、after 键白名单；
 * unknown state / 坏 checksum / 非白名单键 fail-closed 且不删日志；clear 的 after 不含 journal。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  BrowserStorageAdapter,
  convergeWalBeforeReset,
  GP_BUSINESS_KEYS,
} from '../browser-storage';
import { createEvent, checksumOf, StorageError, Kernel, MemoryStorage } from '@growth-partner/kernel';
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

const OID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeAction(): AnyObject {
  const now = new Date().toISOString();
  return {
    id: OID,
    type: 'action',
    status: 'active',
    source: 'user',
    confidence: null,
    created_at: now,
    updated_at: now,
    title: '行动正文',
    description: '',
    tags: [],
    action_status: 'pending',
  } as unknown as AnyObject;
}

function appendCreated(adapter: BrowserStorageAdapter, key?: string) {
  const evt = createEvent('created', OID, 'action', 'user', 'user', { object: makeAction() });
  if (key) evt.idempotency_key = key;
  return adapter.appendEvent(evt, key ? { command: 'CreateAction', fingerprint: 'fp-' + key } : undefined);
}

/** 构造一份通过严格 Schema 的 prepared journal（after_checksum 与内容一致） */
function makePreparedJournal(after: Record<string, string | null>, txId = '11111111-1111-4111-8111-111111111111') {
  return JSON.stringify({
    state: 'prepared',
    tx_id: txId,
    at: new Date().toISOString(),
    after,
    after_checksum: checksumOf(after),
  });
}

describe('D3a-2 WAL gp:tx-journal', () => {
  it('prepared journal 在构造时幂等重放并立即清除，业务键收敛到完整新值', () => {
    let a = new BrowserStorageAdapter();
    appendCreated(a);
    a.flush();
    // 手工构造一个 prepared journal（模拟崩溃在逐键写入之间），带合法 checksum
    const after = {
      'gp:raw-materials': stub.__store['gp:raw-materials'],
      'gp:event-ledger': stub.__store['gp:event-ledger'],
      'gp:meta': stub.__store['gp:meta'],
    };
    stub.__store['gp:tx-journal'] = makePreparedJournal(after);
    // 重放两次结果一致（幂等）
    const r1 = convergeWalBeforeReset();
    expect(r1.replayed).toBe(true);
    const r2 = convergeWalBeforeReset();
    expect(r2.replayed).toBe(false);
    expect(stub.__store['gp:tx-journal']).toBeUndefined();
    a = new BrowserStorageAdapter();
    expect(a.getAllEvents()).toHaveLength(1);
  });

  it('journal 损坏 → 构造 fail-closed（ERR_STORAGE_CORRUPT），不猜测覆盖业务键', () => {
    new BrowserStorageAdapter(); // 先建空库
    stub.__store['gp:tx-journal'] = '{ not json';
    expect(() => new BrowserStorageAdapter()).toThrow(StorageError);
    try {
      new BrowserStorageAdapter();
    } catch (e) {
      expect((e as StorageError).code).toBe('ERR_STORAGE_CORRUPT');
    }
  });

  it('显式重置协调器对损坏 journal 判废（用户本就要清空）', () => {
    stub.__store['gp:tx-journal'] = '{ not json';
    const r = convergeWalBeforeReset();
    expect(r.discarded).toBe(true);
    expect(stub.__store['gp:tx-journal']).toBeUndefined();
  });

  it('② journal after 含非白名单键（含 journal 自身）→ fail-closed，不重放任意键', () => {
    new BrowserStorageAdapter();
    const after = {
      'gp:raw-materials': JSON.stringify({ v: 2, data: {} }),
      // 攻击：试图让恢复流程改写 journal 自身 / 写入未知键
      'gp:tx-journal': 'tampered',
      'gp:evil-key': 'whatever',
    } as unknown as Record<string, string | null>;
    stub.__store['gp:tx-journal'] = makePreparedJournal(after);
    expect(() => new BrowserStorageAdapter()).toThrow(/白名单|严格校验/);
    // 日志不被删除，业务键未被覆盖
    expect(stub.__store['gp:tx-journal']).toBeDefined();
    expect(stub.__store['gp:evil-key']).toBeUndefined();
  });

  it('③ unknown state 拒绝且不删 journal', () => {
    new BrowserStorageAdapter();
    const j = {
      state: 'committed', // 只允许 prepared
      tx_id: '11111111-1111-4111-8111-111111111111',
      at: new Date().toISOString(),
      after: { 'gp:raw-materials': 'x' },
      after_checksum: checksumOf({ 'gp:raw-materials': 'x' }),
    };
    stub.__store['gp:tx-journal'] = JSON.stringify(j);
    expect(() => new BrowserStorageAdapter()).toThrow(StorageError);
    expect(stub.__store['gp:tx-journal']).toBeDefined();
  });

  it('③ after_checksum 不符（意外损坏/被改动；只做损坏检测）拒绝且不删 journal', () => {
    new BrowserStorageAdapter();
    const j = JSON.parse(makePreparedJournal({ 'gp:raw-materials': 'a' }));
    j.after['gp:raw-materials'] = 'tampered-after'; // 改内容但不改 checksum
    stub.__store['gp:tx-journal'] = JSON.stringify(j);
    expect(() => new BrowserStorageAdapter()).toThrow(/完整性校验|校验和/);
    expect(stub.__store['gp:tx-journal']).toBeDefined();
  });

  it('③ tx_id 非 UUID / 多余未知字段 → strict 拒绝', () => {
    new BrowserStorageAdapter();
    const j = JSON.parse(makePreparedJournal({ 'gp:raw-materials': 'a' }, 'not-a-uuid'));
    stub.__store['gp:tx-journal'] = JSON.stringify(j);
    expect(() => new BrowserStorageAdapter()).toThrow(StorageError);

    const j2 = JSON.parse(makePreparedJournal({ 'gp:raw-materials': 'a' }));
    j2.extra = 1; // .strict() 拒绝未知字段
    stub.__store['gp:tx-journal'] = JSON.stringify(j2);
    expect(() => new BrowserStorageAdapter()).toThrow(StorageError);
  });

  it('④ clear() 的 after 只含业务白名单键，绝不含 gp:tx-journal；journal 被单独移除', () => {
    const a = new BrowserStorageAdapter();
    appendCreated(a);
    a.flush();
    // 捕获每次写入 journal 的 after-image（WAL 自身写入不算违规，违规的是 after 里带 journal 键）
    const afterImages: Array<Record<string, unknown>> = [];
    const origSet = stub.setItem.bind(stub);
    vi.stubGlobal('localStorage', {
      ...stub,
      setItem: (k: string, v: string) => {
        if (k === 'gp:tx-journal') {
          try { afterImages.push(JSON.parse(v).after); } catch { /* ignore */ }
        }
        origSet(k, v);
      },
    });
    a.clear();
    expect(afterImages.length).toBeGreaterThan(0);
    for (const after of afterImages) {
      expect(Object.keys(after)).not.toContain('gp:tx-journal');
      for (const k of Object.keys(after)) expect(GP_BUSINESS_KEYS).toContain(k);
    }
    // 全部业务键被清空，journal 也被单独移除
    for (const k of GP_BUSINESS_KEYS) expect(stub.__store[k]).toBeUndefined();
    expect(stub.__store['gp:tx-journal']).toBeUndefined();
    expect(a.getAllEvents()).toHaveLength(0);
  });
});

describe('D3a-2 三层并行权威（shadow，激活留 D3a-3）', () => {
  it('旧库无 erasable 键时按内联事件回填三层，重载后对齐', () => {
    const a = new BrowserStorageAdapter();
    appendCreated(a);
    const triples = a.getEventTriples();
    expect(triples).toHaveLength(1);
    expect(triples[0].envelope.event_id).toBe(a.getAllEvents()[0].id);
    expect(triples[0].link).not.toBeNull();
    expect(triples[0].body).not.toBeNull();
    // 落盘后重建：数量与按序 event_id 对齐
    a.flush();
    const reloaded = new BrowserStorageAdapter();
    expect(reloaded.getEventTriples()).toHaveLength(1);
    expect(reloaded.getEventTriplesByObject(OID)).toHaveLength(1);
  });

  it('erasable 信封数与内联事件数不一致 / 孤儿关联体 → ERR_STORAGE_CORRUPT', () => {
    const a = new BrowserStorageAdapter();
    appendCreated(a);
    a.flush();
    const layer = JSON.parse(stub.__store['gp:event-erasable']).data;
    layer.envelopes.pop();
    stub.__store['gp:event-erasable'] = JSON.stringify({ v: 2, data: layer });
    // 信封缺失后剩余 link 成为孤儿（P1-1 闭合先报孤儿；数量不一致同属损坏类）
    expect(() => new BrowserStorageAdapter()).toThrow(/不一致|孤儿/);
  });

  it('P1-1：外层 map key 与内部 id 不一致 / 一个事件两个 body → ERR_STORAGE_CORRUPT', () => {
    const a = new BrowserStorageAdapter();
    appendCreated(a);
    a.flush();
    const layer = JSON.parse(stub.__store['gp:event-erasable']).data;
    // 把 link 外层键改成错误 id
    const realKey = Object.keys(layer.links)[0];
    const link = layer.links[realKey];
    delete layer.links[realKey];
    layer.links['99999999-9999-4999-8999-999999999999'] = link;
    stub.__store['gp:event-erasable'] = JSON.stringify({ v: 2, data: layer });
    expect(() => new BrowserStorageAdapter()).toThrow(/不一致|孤儿|外层/);
  });

  it('候选权威桶随 appendEvent 第三参落盘并重载', () => {
    const a = new BrowserStorageAdapter();
    const now = new Date().toISOString();
    const record = {
      type: 'proposal_record' as const,
      record_domain: 'workspace_candidate' as const,
      schema_version: 'gp-proposal-record-v1' as const,
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      object_type: 'action' as const,
      proposed_object: {
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        type: 'action',
        status: 'proposed',
        source: 'ai-proposal',
        confidence: null,
        created_at: now,
        updated_at: now,
        title: '候选',
        tags: [],
        action_status: 'pending',
      },
      rationale: '',
      impact: 'low' as const,
      proposal_status: 'pending' as const,
      created_at: now,
      updated_at: now,
    };
    const evt = createEvent('proposed', OID, 'action', 'ai', 'ai-proposal', {
      proposal: { id: record.id, object_type: 'action', proposed_object: record.proposed_object },
    });
    a.appendEvent(evt, undefined, [record]);
    expect(a.getProposalRecord(record.id)?.proposal_status).toBe('pending');
    const reloaded = new BrowserStorageAdapter();
    expect(reloaded.getProposalRecord(record.id)?.id).toBe(record.id);
  });

  it('markCommandErased 后同幂等键重放抛 ERR_CONTENT_ERASED，重载后墓碑仍在', () => {
    const a = new BrowserStorageAdapter();
    appendCreated(a, 'idem-1');
    a.markCommandErased('idem-1', 'CreateAction');
    expect(() => appendCreated(a, 'idem-1')).toThrow(/已被擦除/);
    const reloaded = new BrowserStorageAdapter();
    expect(() => appendCreated(reloaded, 'idem-1')).toThrow(/已被擦除/);
  });
});

describe('D3a-2-hardening-2 recovery 锁与 forceResetAfterRecovery', () => {
  /** 断言被 recovery_required 锁拒绝（消息为中文，稳定的是错误码） */
  function expectRecoveryLocked(fn: () => unknown) {
    try {
      fn();
      throw new Error('应当被 recovery_required 锁拒绝');
    } catch (e) {
      expect((e as StorageError).code).toBe('ERR_STORAGE_RECOVERY_REQUIRED');
    }
  }

  /** 让业务键写入在 prepared journal 之后抛错，把适配器打入 recovery_required */
  function crashAfterPrepared(adapter: BrowserStorageAdapter) {
    const origSet = stub.setItem.bind(stub);
    const origGet = stub.getItem.bind(stub);
    const origRemove = stub.removeItem.bind(stub);
    vi.stubGlobal('localStorage', {
      getItem: origGet,
      removeItem: origRemove,
      key: stub.key,
      setItem: (k: string, v: string) => {
        // journal（prepared）允许写入，之后第一个业务键即崩溃
        if (k === 'gp:tx-journal') origSet(k, v);
        else throw new Error('模拟逐键写入中断');
      },
      get length() { return Object.keys(stub.__store).length; },
    });
    expect(() => appendCreated(adapter)).toThrow();
    // 恢复正常 localStorage（模拟刷新前环境仍在，但本实例已锁）
    vi.stubGlobal('localStorage', stub);
  }

  it('recovery_required 后普通读写与 clear() 全部拒绝，不能借清空绕过锁定', () => {
    const a = new BrowserStorageAdapter();
    appendCreated(a);
    a.flush();
    crashAfterPrepared(a);

    expectRecoveryLocked(() => a.getAllObjects());
    expectRecoveryLocked(() => appendCreated(a));
    expectRecoveryLocked(() => a.clear());
    // prepared journal 仍保留，等待重新构造或显式恢复
    expect(stub.__store['gp:tx-journal']).toBeDefined();
  });

  it('健康实例调用 forceResetAfterRecovery 抛 ERR_LEDGER_STATE（该入口只服务 recovery_required）', () => {
    const a = new BrowserStorageAdapter();
    appendCreated(a);
    try {
      a.forceResetAfterRecovery();
      throw new Error('应当拒绝健康实例调用');
    } catch (e) {
      expect((e as StorageError).code).toBe('ERR_LEDGER_STATE');
    }
    // 健康数据不受影响
    expect(a.getAllEvents()).toHaveLength(1);
  });

  it('forceResetAfterRecovery 仅在 recovery_required 可用：先收敛 WAL 再清空，之后实例恢复可用', () => {
    const a = new BrowserStorageAdapter();
    appendCreated(a);
    a.flush();
    crashAfterPrepared(a);
    expectRecoveryLocked(() => a.clear());

    // 经用户确认的重置协调器显式恢复
    a.forceResetAfterRecovery();
    expect(a.getAllEvents()).toHaveLength(0);
    for (const k of GP_BUSINESS_KEYS) expect(stub.__store[k]).toBeUndefined();
    expect(stub.__store['gp:tx-journal']).toBeUndefined();
    // 恢复后可正常写入
    appendCreated(a);
    a.flush();
    expect(a.getAllEvents()).toHaveLength(1);
    const reloaded = new BrowserStorageAdapter();
    expect(reloaded.getAllEvents()).toHaveLength(1);
  });
});

describe('D3a-2-boundary-closeout 浏览器端账本头与内容补全契约', () => {
  /** 内存端造一份 full_audit 包（note + created 内联事件 + exported 系统事件） */
  function seedFullPackage() {
    const src = new MemoryStorage();
    const now = new Date().toISOString();
    const note: AnyObject = {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      type: 'note',
      content: '浏览器契约种子正文',
      status: 'active',
      tags: [],
      confidence: null,
      context_refs: [],
      created_at: now,
      updated_at: now,
      source: 'user',
    } as AnyObject;
    src.insertObject(note);
    src.appendEvent(createEvent('created', note.id, 'note', 'user', 'user', { object: note }));
    return new Kernel({ storage: src }).exportAll({ mode: 'full_audit' });
  }

  it('getLedgerHead：空库→0/null；内联+导入存根混合时头覆盖三层最后一条，重载一致', () => {
    const a = new BrowserStorageAdapter();
    expect(a.getLedgerHead!()).toEqual({ next_event_seq: 0, last_event_seq: null, generation: 0 });
    appendCreated(a);
    const inlineCount = a.getAllEvents().length;
    expect(a.getLedgerHead!().next_event_seq).toBe(inlineCount);

    const k = new Kernel({ storage: a });
    k.importFromExport(seedFullPackage());
    const tripleCount = a.getEventTriples!().length;
    const head = a.getLedgerHead!();
    expect(head.next_event_seq).toBe(tripleCount);
    expect(head.last_event_seq).toBe(tripleCount - 1);
    // 存根不进内联账本：数组长度仍小于三层总数
    expect(a.getAllEvents().length).toBe(inlineCount);
    expect(inlineCount).toBeLessThan(tripleCount);

    a.flush();
    const reloaded = new BrowserStorageAdapter();
    expect(reloaded.getLedgerHead!().next_event_seq).toBe(tripleCount);
    expect(reloaded.getAllEvents().length).toBe(inlineCount);
  });

  it('portable→full_audit：omitted 占位被补全为 present（content_bodies_restored），重载保持', () => {
    const full = seedFullPackage();
    const portable = {
      ...full,
      export_mode: 'portable' as const,
      event_triples: {
        envelopes: full.event_triples!.envelopes,
        links: full.event_triples!.links,
        bodies: [],
      },
    };
    const a = new BrowserStorageAdapter();
    const k = new Kernel({ storage: a });
    k.importFromExport(portable);
    expect(a.getEventTriples!().some((t) => t.body?.body_status === 'omitted_by_export')).toBe(true);

    const r = k.importFromExport(full);
    expect(r.events_appended).toBe(0);
    expect(r.content_bodies_restored).toBe(full.event_triples!.bodies!.length);
    expect(a.getEventTriples!().every((t) => !t.body || t.body.body_status === 'present')).toBe(true);

    a.flush();
    const reloaded = new BrowserStorageAdapter();
    expect(reloaded.getEventTriples!().every((t) => !t.body || t.body.body_status === 'present')).toBe(true);
  });
});

describe('D3a-2-final-invariant-fix P0-2 浏览器端 meta 与 seq 分配器加载期闭合', () => {
  /** 造一个含导入存根（erasable 已持久化）的 localStorage 库，返回三层信封数 */
  function seedWithStubs(): number {
    const a = new BrowserStorageAdapter();
    const full = (() => {
      const src = new MemoryStorage();
      const now = new Date().toISOString();
      const note: AnyObject = {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        type: 'note',
        content: '浏览器闭合种子',
        status: 'active',
        tags: [],
        confidence: null,
        context_refs: [],
        created_at: now,
        updated_at: now,
        source: 'user',
      } as AnyObject;
      src.insertObject(note);
      src.appendEvent(createEvent('created', note.id, 'note', 'user', 'user', { object: note }));
      return new Kernel({ storage: src }).exportAll({ mode: 'full_audit' });
    })();
    const portable = {
      ...full,
      export_mode: 'portable' as const,
      event_triples: {
        envelopes: full.event_triples!.envelopes,
        links: full.event_triples!.links,
        bodies: [],
      },
    };
    new Kernel({ storage: a }).importFromExport(portable);
    a.flush();
    return a.getEventTriples!().length;
  }

  function mutateMeta(mut: (meta: { nextEventSeq: number }) => void) {
    const raw = JSON.parse(stub.__store['gp:storage-meta']) as {
      v: number;
      data: { nextEventSeq: number };
    };
    mut(raw.data);
    stub.__store['gp:storage-meta'] = JSON.stringify(raw);
  }

  it('erasable 已持久化但 gp:storage-meta 缺失：构造 fail-closed，不按内联事件数回退', () => {
    const tripleCount = seedWithStubs();
    expect(tripleCount).toBeGreaterThan(0);
    expect(stub.__store['gp:event-erasable']).toBeDefined();
    delete stub.__store['gp:storage-meta'];
    expect(() => new BrowserStorageAdapter()).toThrow(/ERR_STORAGE_CORRUPT|gp:data:meta|meta/);
    // 失败加载不改动持久数据
    expect(stub.__store['gp:event-erasable']).toBeDefined();
    expect(stub.__store['gp:storage-meta']).toBeUndefined();
  });

  it('meta.nextEventSeq 小于/大于信封 max+1：构造均拒绝', () => {
    const n1 = seedWithStubs();
    mutateMeta((m) => { m.nextEventSeq = n1 - 1; });
    expect(() => new BrowserStorageAdapter()).toThrow(/ERR_STORAGE_CORRUPT|不一致/);

    // 重新造一份干净库再测偏大
    vi.unstubAllGlobals();
    stub = makeLocalStorageStub();
    vi.stubGlobal('localStorage', stub);
    const n2 = seedWithStubs();
    mutateMeta((m) => { m.nextEventSeq = n2 + 3; });
    expect(() => new BrowserStorageAdapter()).toThrow(/ERR_STORAGE_CORRUPT|不一致/);
  });

  it('meta 与信封闭合时正常加载，续写内联事件 seq 正好接续，重载一致', () => {
    const tripleCount = seedWithStubs();
    const a = new BrowserStorageAdapter();
    expect(a.getLedgerHead!().next_event_seq).toBe(tripleCount);
    appendCreated(a);
    a.flush();
    expect(a.getLedgerHead!().next_event_seq).toBe(tripleCount + 1);
    const reloaded = new BrowserStorageAdapter();
    expect(reloaded.getLedgerHead!().next_event_seq).toBe(tripleCount + 1);
  });
});
