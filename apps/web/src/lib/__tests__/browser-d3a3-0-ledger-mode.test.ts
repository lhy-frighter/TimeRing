/**
 * D3a-3-0（boundary hardening）：BrowserStorageAdapter 的 ledger_mode 只读识别契约。
 * - 空库 → inline_only；写入三层后 → inline_with_validated_shadow；
 * - P0-2：旧库本会话首次 erasable 落盘后不刷新立即 validated_shadow，重建后一致；
 * - P0-1：gp:activation-journal（prepared/committed/malformed）能被真实 localStorage 识别；
 * - Web 无 safeStorage：即使完整激活元组也永远 recovery_required，不可能 triple_authoritative；
 * - recognizeLedgerMode 全程只读：识别前后 localStorage 字节级零变化、不新增键。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BrowserStorageAdapter } from '../browser-storage';
import {
  createEvent,
  LedgerEventSchema,
  LEDGER_MODE_REASONS,
} from '@growth-partner/kernel';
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

function snapshotLs(): Store {
  return { ...stub.__store };
}

const OID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
function makeAction(): AnyObject {
  const now = '2026-09-12T00:00:00.000Z';
  return {
    id: OID,
    type: 'action',
    status: 'active',
    source: 'user',
    title: 't',
    detail: '',
    commitment_id: null,
    tags: [],
    context_refs: [],
    created_at: now,
    updated_at: now,
  } as unknown as AnyObject;
}

/** 把完整激活元组写入 gp:storage-meta（保留既有字段） */
function writeFullTupleMeta(): void {
  const metaKey = 'gp:storage-meta';
  const f = JSON.parse(stub.__store[metaKey]);
  Object.assign(f.data, {
    ledger_mode: 'triple_authoritative',
    activation_id: 'act-1',
    activated_at: '2026-09-12T00:00:00.000Z',
    activation_generation_exclusive: f.data.generation + 1,
    activation_event_seq_exclusive: f.data.nextEventSeq,
    receipt_ref: 'receipt-1',
    ledger_format_version: 2,
    dual_body_activation_generation: null,
    dual_body_activated_at: null,
  });
  stub.__store[metaKey] = JSON.stringify(f);
}

/** activation journal 固定信封版本 1（独立于业务值 {v:2,data} 包裹） */
function writeJournal(data: unknown): void {
  stub.__store['gp:activation-journal'] = JSON.stringify({ v: 1, data });
}
/** 直接写 journal 原文（严格信封负向矩阵） */
function writeJournalRaw(text: string): void {
  stub.__store['gp:activation-journal'] = text;
}

describe('D3a-3-0 BrowserStorage 只读识别', () => {
  it('空 localStorage → inline_only，识别零写入', () => {
    const a = new BrowserStorageAdapter();
    const before = snapshotLs();
    const r1 = a.recognizeLedgerMode!();
    const r2 = a.recognizeLedgerMode!();
    expect(r1.mode).toBe('inline_only');
    expect(r2).toEqual(r1);
    expect(snapshotLs()).toEqual(before);
  });

  it('写入事件并 flush 后 → validated_shadow；重建实例结论一致且识别不改存储', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.appendEvent(
      LedgerEventSchema.parse(createEvent('created', OID, 'action', 'user', 'user', { object: makeAction() })),
    );
    a.flush();
    expect(a.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');

    const reloaded = new BrowserStorageAdapter();
    const before = snapshotLs();
    const r = reloaded.recognizeLedgerMode!();
    expect(r.mode).toBe('inline_with_validated_shadow');
    expect(snapshotLs()).toEqual(before);
  });

  it('旧库（只有 gp:event-ledger 无 gp:event-erasable）→ inline_only（回填不算影子）', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.appendEvent(
      LedgerEventSchema.parse(createEvent('created', OID, 'action', 'user', 'user', { object: makeAction() })),
    );
    a.flush();
    delete stub.__store['gp:event-erasable'];

    const old = new BrowserStorageAdapter();
    expect(old.recognizeLedgerMode!().mode).toBe('inline_only');
  });

  it('P0-2：旧库加载 inline_only → 本会话首次 erasable 落盘立即 validated_shadow → 重建一致', () => {
    // 造一份只有内联事件的旧库
    const a0 = new BrowserStorageAdapter();
    a0.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a0.appendEvent(
      LedgerEventSchema.parse(createEvent('created', OID, 'action', 'user', 'user', { object: makeAction() })),
    );
    a0.flush();
    delete stub.__store['gp:event-erasable'];

    const a1 = new BrowserStorageAdapter();
    expect(a1.recognizeLedgerMode!().mode).toBe('inline_only');
    // 本会话再写一条事件（erasable 随 WAL 事务落盘）
    a1.appendEvent(
      LedgerEventSchema.parse(
        createEvent('updated', OID, 'action', 'user', 'user', {
          before: { title: 'a' }, after: { title: 'b' }, changed_fields: ['title'],
        }),
      ),
    );
    a1.flush();
    expect(stub.__store['gp:event-erasable']).toBeTruthy();
    expect(a1.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');
    const a2 = new BrowserStorageAdapter();
    expect(a2.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');
  });

  it('Web 即使完整激活元组也永远判 recovery_required（WEB_FORBIDS，不可能 triple）', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.appendEvent(
      LedgerEventSchema.parse(createEvent('created', OID, 'action', 'user', 'user', { object: makeAction() })),
    );
    a.flush();
    writeFullTupleMeta();
    delete stub.__store['gp:event-ledger']; // 内联退出在线键

    const reloaded = new BrowserStorageAdapter();
    const before = snapshotLs();
    const r = reloaded.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(LEDGER_MODE_REASONS.WEB_FORBIDS_TRIPLE_AUTHORITATIVE);
    expect(snapshotLs()).toEqual(before);
  });

  it('P0-1：prepared activation journal → recovery（Web 平台禁入激活），识别零写入', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.appendEvent(
      LedgerEventSchema.parse(createEvent('created', OID, 'action', 'user', 'user', { object: makeAction() })),
    );
    a.flush();
    writeJournal({ phase: 'prepared', activation_id: 'act-1' });

    const reloaded = new BrowserStorageAdapter();
    const before = snapshotLs();
    const r = reloaded.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(LEDGER_MODE_REASONS.WEB_FORBIDS_TRIPLE_AUTHORITATIVE);
    // recovery 结论不暴露在途 phase（平台禁入优先于 activating）
    expect(snapshotLs()).toEqual(before);
  });

  it('final-closeout：prepared journal 缺 activation_id → 严格信封 malformed（先于平台门）→ JOURNAL_UNREADABLE', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.flush();
    writeJournal({ phase: 'prepared' }); // 严格 data Schema 直接判 malformed

    const reloaded = new BrowserStorageAdapter();
    const before = snapshotLs();
    const r = reloaded.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(LEDGER_MODE_REASONS.JOURNAL_UNREADABLE);
    expect(snapshotLs()).toEqual(before);
  });

  it('P0-1：activation journal 损坏 → JOURNAL_UNREADABLE recovery', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.flush();
    stub.__store['gp:activation-journal'] = '{broken';

    const reloaded = new BrowserStorageAdapter();
    const r = reloaded.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(LEDGER_MODE_REASONS.JOURNAL_UNREADABLE);
  });

  it('P0-1：activation journal phase 非法 → malformed recovery', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.flush();
    writeJournal({ phase: 'nope' });

    const reloaded = new BrowserStorageAdapter();
    const r = reloaded.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(LEDGER_MODE_REASONS.JOURNAL_UNREADABLE);
  });

  it('final-closeout P0-1：journal 无信封（裸 data）→ 严格信封拒绝 malformed', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.flush();
    writeJournalRaw(JSON.stringify({ phase: 'prepared', activation_id: 'act-1' }));
    const r = new BrowserStorageAdapter().recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(LEDGER_MODE_REASONS.JOURNAL_UNREADABLE);
  });

  it('final-closeout P0-1：journal 包裹版本错误（v:2）→ malformed', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.flush();
    writeJournalRaw(JSON.stringify({ v: 2, data: { phase: 'prepared', activation_id: 'act-1' } }));
    const r = new BrowserStorageAdapter().recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(LEDGER_MODE_REASONS.JOURNAL_UNREADABLE);
  });

  it('final-closeout P0-1：journal 外层/内层未知字段 → .strict() 拒绝 malformed', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.flush();
    writeJournalRaw(JSON.stringify({ v: 1, data: { phase: 'prepared', activation_id: 'act-1' }, extra: 'x' }));
    const r1 = new BrowserStorageAdapter().recognizeLedgerMode!();
    expect(r1.reason_codes[0]).toBe(LEDGER_MODE_REASONS.JOURNAL_UNREADABLE);

    writeJournalRaw(JSON.stringify({ v: 1, data: { phase: 'prepared', activation_id: 'act-1', sneaky: 1 } }));
    const r2 = new BrowserStorageAdapter().recognizeLedgerMode!();
    expect(r2.reason_codes[0]).toBe(LEDGER_MODE_REASONS.JOURNAL_UNREADABLE);
  });

  it('final-closeout P0-1：journal activation_id 缺失/空串 → malformed（先于平台门）', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.flush();
    writeJournalRaw(JSON.stringify({ v: 1, data: { phase: 'prepared' } }));
    const r1 = new BrowserStorageAdapter().recognizeLedgerMode!();
    expect(r1.reason_codes[0]).toBe(LEDGER_MODE_REASONS.JOURNAL_UNREADABLE);

    writeJournalRaw(JSON.stringify({ v: 1, data: { phase: 'prepared', activation_id: '' } }));
    const r2 = new BrowserStorageAdapter().recognizeLedgerMode!();
    expect(r2.reason_codes[0]).toBe(LEDGER_MODE_REASONS.JOURNAL_UNREADABLE);
  });

  it('final-closeout P0-2：缺新 activated_at、仅有旧 dual_body_activated_at → 元组不完整（旧字段不补齐）', () => {
    const a = new BrowserStorageAdapter();
    a.commitDomain!({ command: 'CreateAction', upsertObjects: [makeAction()], appendEvents: [] });
    a.flush();
    writeFullTupleMeta();
    const f = JSON.parse(stub.__store['gp:storage-meta']);
    delete f.data.activated_at;
    f.data.dual_body_activated_at = '2026-09-12T00:00:00.000Z';
    stub.__store['gp:storage-meta'] = JSON.stringify(f);

    const r = new BrowserStorageAdapter().recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(LEDGER_MODE_REASONS.ACTIVATION_TUPLE_INCOMPLETE);
  });
});
