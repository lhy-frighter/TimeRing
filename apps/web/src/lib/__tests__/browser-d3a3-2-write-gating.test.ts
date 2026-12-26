/**
 * D3a-3-2：BrowserStorageAdapter 写入门控契约（Web 无 safeStorage，永不 triple）。
 * - inline 稳态正常写；
 * - appendTriplesNative 在任何 Web 模式下恒抛 ERR_LEDGER_STATE；
 * - getIdempotencyKeys 可用（内联索引 + 三层关联体）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BrowserStorageAdapter } from '../browser-storage';
import {
  createEvent,
  LedgerEventSchema,
  projectLegacyEvent,
  isStorageError,
} from '@growth-partner/kernel';
import type { AnyObject } from '@growth-partner/kernel';

type Store = Record<string, string>;
function makeLocalStorageStub() {
  const store: Store = {};
  return {
    getItem: (k: string) => (k in store ? store[k] : null),
    setItem: (k: string, v: string) => { store[k] = String(v); },
    removeItem: (k: string) => { delete store[k]; },
    key: (i: number) => Object.keys(store)[i] ?? null,
    get length() { return Object.keys(store).length; },
    __store: store,
  };
}
let stub: ReturnType<typeof makeLocalStorageStub>;
beforeEach(() => { stub = makeLocalStorageStub(); vi.stubGlobal('localStorage', stub); });
afterEach(() => { vi.unstubAllGlobals(); });

const OID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
function makeAction(): AnyObject {
  const now = '2026-09-12T00:00:00.000Z';
  return {
    id: OID, type: 'action', status: 'active', source: 'user', title: 't', detail: '',
    commitment_id: null, tags: [], context_refs: [], created_at: now, updated_at: now,
  } as unknown as AnyObject;
}

describe('D3a-3-2 BrowserStorage 写入门控', () => {
  it('inline 稳态：commitDomain/appendEvent 正常', () => {
    const a = new BrowserStorageAdapter();
    expect(() => a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] })).not.toThrow();
    expect(() => a.appendEvent(
      LedgerEventSchema.parse(createEvent('created', OID, 'action', 'user', 'user', { object: makeAction() })),
    )).not.toThrow();
    a.flush();
  });

  it('Web 永不 triple：appendTriplesNative 恒抛 ERR_LEDGER_STATE', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.appendEvent(
      LedgerEventSchema.parse(createEvent('created', OID, 'action', 'user', 'user', { object: makeAction() })),
    );
    a.flush();
    const evt = LedgerEventSchema.parse(
      createEvent('updated', OID, 'action', 'user', 'user', {
        before: { title: 'a' }, after: { title: 'b' }, changed_fields: ['title'],
      }),
    );
    const tr = projectLegacyEvent(evt, { ledgerSeq: 1 });
    try {
      a.appendTriplesNative!([tr]);
      throw new Error('应当抛 ERR_LEDGER_STATE');
    } catch (e) {
      expect(isStorageError(e)).toBe(true);
      expect((e as { code: string }).code).toBe('ERR_LEDGER_STATE');
    }
  });

  it('getIdempotencyKeys：内联幂等键可取，重建后从三层关联体恢复', () => {
    const a = new BrowserStorageAdapter();
    a.appendEvent(LedgerEventSchema.parse({
      ...createEvent('created', OID, 'action', 'user', 'user', { object: makeAction() }),
      idempotency_key: 'web-idem-1',
    }));
    a.flush();
    expect(a.getIdempotencyKeys!()).toContain('web-idem-1');
    const reloaded = new BrowserStorageAdapter();
    expect(reloaded.getIdempotencyKeys!()).toContain('web-idem-1');
  });
});

describe('D3a-3-2 hardening P0-4 BrowserStorage 冻结态全局只读', () => {
  /** Web 端出现 prepared activation journal → 平台禁入，识别为 recovery_required */
  function buildFrozen(): BrowserStorageAdapter {
    localStorage.setItem(
      'gp:activation-journal',
      JSON.stringify({ v: 1, data: { phase: 'prepared', activation_id: 'act-web-1' } }),
    );
    const a = new BrowserStorageAdapter();
    expect(a.recognizeLedgerMode!().mode).toBe('recovery_required');
    return a;
  }
  function expectLedgerState(fn: () => unknown): void {
    try {
      fn();
      throw new Error('应当抛 ERR_LEDGER_STATE');
    } catch (e) {
      expect(isStorageError(e)).toBe(true);
      expect((e as { code: string }).code).toBe('ERR_LEDGER_STATE');
    }
  }

  it('recovery_required：全部公开业务写端口抛 ERR_LEDGER_STATE，localStorage 业务键零变化', () => {
    const a = buildFrozen();
    const before = JSON.stringify((stub as unknown as { __store: Store }).__store);
    const writes: Array<[string, () => unknown]> = [
      ['insertObject', () => a.insertObject(makeAction())],
      ['updateObject', () => a.updateObject(OID, makeAction())],
      ['deleteObjectPermanent', () => a.deleteObjectPermanent(OID)],
      ['setReminderState', () => a.setReminderState({ r: 1 })],
      ['markCommandErased', () => a.markCommandErased!('k', 'C')],
      ['commitDomain', () => a.commitDomain!({ command: 'X', upsertObjects: [makeAction()] })],
      ['appendEvent', () => a.appendEvent(LedgerEventSchema.parse(
        createEvent('archived', OID, 'action', 'user', 'user', {}),
      ))],
      ['appendTriplesNative', () => a.appendTriplesNative!([])],
      ['flush', () => a.flush()],
      ['clear', () => a.clear()],
    ];
    for (const [, fn] of writes) expectLedgerState(fn);
    const after = JSON.stringify((stub as unknown as { __store: Store }).__store);
    expect(after).toBe(before);
  });

  it('recovery_required：普通 clear 被拒，forceResetAfterRecovery 可恢复为空库', () => {
    const a = buildFrozen();
    expectLedgerState(() => a.clear());
    expect(() => a.forceResetAfterRecovery!()).not.toThrow();
    const reloaded = new BrowserStorageAdapter();
    expect(reloaded.getAllObjects().length).toBe(0);
    expect(['inline_only', 'inline_with_validated_shadow']).toContain(reloaded.recognizeLedgerMode!().mode);
  });
});

describe('D3a-3-2 hardening-2 BrowserStorage forceReset/abort 状态门与幂等守卫', () => {
  function expectCode(fn: () => unknown, code: string): void {
    try {
      fn();
      throw new Error('应当抛 ' + code);
    } catch (e) {
      expect(isStorageError(e)).toBe(true);
      expect((e as { code: string }).code).toBe(code);
    }
  }
  function updatedEvt(id: string, title: string, idemKey: string | null = null) {
    return LedgerEventSchema.parse({
      ...createEvent('updated', OID, 'action', 'user', 'user', {
        before: { title: 'a' }, after: { title }, changed_fields: ['title'],
      }),
      id,
      ...(idemKey ? { idempotency_key: idemKey } : {}),
    });
  }

  it('健康 inline 库 forceResetAfterRecovery 拒绝（只有 recovery_required 可重置）', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.flush();
    const before = JSON.stringify((stub as unknown as { __store: Store }).__store);
    expectCode(() => a.forceResetAfterRecovery!(), 'ERR_LEDGER_STATE');
    // 数据未被清空
    expect(a.getAllObjects().length).toBe(1);
    const after = JSON.stringify((stub as unknown as { __store: Store }).__store);
    expect(after).toBe(before);
  });

  it('Web 永不 activating：健康库与 recovery 库调 abortActivation 都拒绝', () => {
    const healthy = new BrowserStorageAdapter();
    expectCode(() => healthy.abortActivation!('act-x'), 'ERR_LEDGER_STATE');

    localStorage.setItem(
      'gp:activation-journal',
      JSON.stringify({ v: 1, data: { phase: 'prepared', activation_id: 'act-web-1' } }),
    );
    const frozen = new BrowserStorageAdapter();
    expect(frozen.recognizeLedgerMode!().mode).toBe('recovery_required');
    expectCode(() => frozen.abortActivation!('act-web-1'), 'ERR_LEDGER_STATE');
  });

  it('commitDomain：两条不同事件复用同一幂等键 → ERR_IDEMPOTENCY_CONFLICT 且零推进', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    const genBefore = a.getGeneration();
    const e1 = updatedEvt('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b', 'web-idem-shared');
    const e2 = updatedEvt('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'c', 'web-idem-shared');
    expectCode(
      () => a.commitDomain!({ command: 'UpdateAction', appendEvents: [e1, e2] }),
      'ERR_IDEMPOTENCY_CONFLICT',
    );
    expect(a.getGeneration()).toBe(genBefore);
    expect(a.getIdempotencyKeys!()).not.toContain('web-idem-shared');
    const reloaded = new BrowserStorageAdapter();
    expect(reloaded.getGeneration()).toBe(genBefore);
  });
});

describe('hardening-5 P0-2 BrowserStorage 伪造无关联信封加载即拒绝', () => {
  it('lifecycle 信封伪造 has_link_body=false 并删关联体 → 重建抛 ERR_STORAGE_CORRUPT', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.appendEvent(
      LedgerEventSchema.parse(createEvent('created', OID, 'action', 'user', 'user', { object: makeAction() })),
    );
    a.flush();
    // 篡改 erasable 层：把第一条 lifecycle 信封标记为无关联，并删除其关联体
    const raw = JSON.parse(localStorage.getItem('gp:event-erasable')!);
    const target = raw.data.envelopes[0];
    target.has_link_body = false;
    delete raw.data.links[target.event_id];
    localStorage.setItem('gp:event-erasable', JSON.stringify(raw));
    try {
      new BrowserStorageAdapter();
      throw new Error('应当抛 ERR_EVENT_CORRUPT');
    } catch (e) {
      expect(isStorageError(e)).toBe(true);
      expect((e as { code: string }).code).toBe('ERR_EVENT_CORRUPT');
    }
  });
});
