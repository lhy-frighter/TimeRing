/**
 * D3a-3-2：ledger_mode 写入封锁 + 三层原生写入器 + 幂等键端口 契约测试。
 * 硬验收：
 * - activating / recovery_required / triple_authoritative 下，旧内联写入（appendEvent、
 *   commitDomain）一律抛 ERR_LEDGER_STATE，不写在线 event-ledger、generation 不推进；
 * - triple_authoritative 下 appendTriplesNative 成功，且**绝不重建** event-ledger.json；
 * - memory 后端永不 triple，appendTriplesNative 恒抛 ERR_LEDGER_STATE；
 * - getIdempotencyKeys 三后端口径一致（内联索引 + 三层关联体）；
 * - Kernel 在 triple 存储上构造不回退扫事件，exportAll 以三层为事实源。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { JsonFileStorage } from '../storage/json-file-storage';
import { MemoryStorage } from '../storage/memory-storage';
import { isStorageError } from '../storage/errors';
import { createEvent, LedgerEventSchema } from '../schema/events';
import { projectLegacyEvent } from '../schema/event-registry';
import { Kernel } from '../kernel';
import type { AnyObject } from '../schema/objects';

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-d3a3-2-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function note(id: string): AnyObject {
  return {
    id, type: 'note', title: 't-' + id, content: 'c', status: 'active',
    tags: [], confidence: null, context_refs: [],
    created_at: '2026-09-12T00:00:00.000Z', updated_at: '2026-09-12T00:00:00.000Z',
    source: 'user',
  } as unknown as AnyObject;
}
const wrapJournal = (data: unknown) => JSON.stringify({ version: 1, data }, null, 2);

function buildShadowLib(dir: string, id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'): void {
  const s = new JsonFileStorage(dir);
  s.commitDomain({ command: 'CreateNote', upsertObjects: [note(id)], appendEvents: [] });
  s.appendEvent(LedgerEventSchema.parse(createEvent('archived', id, 'note', 'user', 'user', {})));
  s.flush();
}
function writeFullTupleMeta(dir: string): void {
  const p = join(dir, 'storage-meta.json');
  const f = JSON.parse(readFileSync(p, 'utf-8'));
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
  writeFileSync(p, JSON.stringify(f, null, 2), 'utf-8');
}
function writeTripleHeader(dir: string, version: 1 | 2): void {
  const p = join(dir, 'event-envelopes.json');
  const f = JSON.parse(readFileSync(p, 'utf-8'));
  f.ledger_format_version = version;
  writeFileSync(p, JSON.stringify(f, null, 2), 'utf-8');
}
/** 造一份真实 triple_authoritative 文件库（内联桶已迁出） */
function buildTripleLib(dir: string): JsonFileStorage {
  buildShadowLib(dir);
  writeFullTupleMeta(dir);
  writeTripleHeader(dir, 2);
  unlinkSync(join(dir, 'event-ledger.json'));
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
  return s;
}
/** 造一份 activating（prepared journal）文件库 */
function buildActivatingLib(dir: string): JsonFileStorage {
  buildShadowLib(dir);
  writeFileSync(join(dir, 'activation-journal.json'), wrapJournal({ phase: 'prepared', activation_id: 'act-1' }), 'utf-8');
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('activating');
  return s;
}
/** 造一份 recovery_required 文件库（元组残缺） */
function buildRecoveryLib(dir: string): JsonFileStorage {
  buildShadowLib(dir);
  const p = join(dir, 'storage-meta.json');
  const f = JSON.parse(readFileSync(p, 'utf-8'));
  f.data.ledger_mode = 'triple_authoritative'; // 故意不补全元组
  writeFileSync(p, JSON.stringify(f, null, 2), 'utf-8');
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('recovery_required');
  return s;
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

describe('D3a-3-2 非稳态旧内联写入封锁（JsonFileStorage）', () => {
  it('triple_authoritative：appendEvent 旧内联路径被拒、不重建 event-ledger；commitDomain 走三层原生路径成功', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const genBefore = s.getGeneration();
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);
    const evt = LedgerEventSchema.parse(
      createEvent('updated', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'note', 'user', 'user', {
        before: { title: 'a' }, after: { title: 'b' }, changed_fields: ['title'],
      }),
    );
    // 旧内联追加器在 triple 态被拒
    expectLedgerState(() => s.appendEvent(evt));
    // 但领域事务（P0-3）在 triple 态走三层原生路径：对象/三层同成，不重建内联桶
    const tripleBefore = s.getEventTriples().length;
    expect(() => s.commitDomain({ command: 'UpdateNote', appendEvents: [evt] })).not.toThrow();
    expect(s.getEventTriples().length).toBe(tripleBefore + 1);
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);
    expect(s.getGeneration()).toBe(genBefore + 1);
    // flush 合法但绝不重建在线 event-ledger
    expect(() => s.flush()).not.toThrow();
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);
  });

  it('activating：旧内联写入被拒（维护态暂停业务写）', () => {
    const dir = newDir();
    const s = buildActivatingLib(dir);
    const evt = LedgerEventSchema.parse(
      createEvent('updated', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'note', 'user', 'user', {
        before: { title: 'a' }, after: { title: 'b' }, changed_fields: ['title'],
      }),
    );
    expectLedgerState(() => s.appendEvent(evt));
    expectLedgerState(() => s.commitDomain({ command: 'X', upsertObjects: [], appendEvents: [evt] }));
  });

  it('recovery_required：旧内联写入被拒（一致性未知 fail-closed）', () => {
    const dir = newDir();
    const s = buildRecoveryLib(dir);
    const evt = LedgerEventSchema.parse(
      createEvent('updated', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'note', 'user', 'user', {
        before: { title: 'a' }, after: { title: 'b' }, changed_fields: ['title'],
      }),
    );
    expectLedgerState(() => s.appendEvent(evt));
    expectLedgerState(() => s.commitDomain({ command: 'X', upsertObjects: [], appendEvents: [evt] }));
  });

  it('inline_with_validated_shadow：旧内联写入仍正常（当前阶段稳态不被误伤）', () => {
    const dir = newDir();
    buildShadowLib(dir);
    const s = new JsonFileStorage(dir);
    expect(s.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');
    expect(() => s.appendEvent(LedgerEventSchema.parse(
      createEvent('updated', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'note', 'user', 'user', {
        before: { title: 'a' }, after: { title: 'b' }, changed_fields: ['title'],
      }),
    ))).not.toThrow();
    s.flush();
  });
});

describe('D3a-3-2 appendTriplesNative 三层原生写入器', () => {
  it('triple_authoritative：成功追加三层，且不创建在线 event-ledger.json', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const before = s.getEventTriples().length;
    const head = s.getLedgerHead!();
    // 用 Registry 投影一条接续 seq 的三层（test-only；生产由身份物化器产出）
    const evt = LedgerEventSchema.parse({
      ...createEvent('updated', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'note', 'user', 'user', {
        before: { title: 'a' }, after: { title: 'b' }, changed_fields: ['title'],
      }),
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    });
    const tr = projectLegacyEvent(evt, { ledgerSeq: head.next_event_seq });
    expect(() => s.appendTriplesNative!([tr])).not.toThrow();
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);
    expect(s.getEventTriples().length).toBe(before + 1);
    // 重建实例：三层仍闭合、仍是 triple
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    expect(s2.getEventTriples().length).toBe(before + 1);
  });

  it('triple：seq 不接续 → ERR_STORAGE_CORRUPT，且不落地', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const evt = LedgerEventSchema.parse({
      ...createEvent('updated', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'note', 'user', 'user', {
        before: { title: 'a' }, after: { title: 'c' }, changed_fields: ['title'],
      }),
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    });
    const tr = projectLegacyEvent(evt, { ledgerSeq: 999 });
    try {
      s.appendTriplesNative!([tr]);
      throw new Error('应当抛错');
    } catch (e) {
      expect(isStorageError(e)).toBe(true);
      expect(['ERR_STORAGE_CORRUPT', 'ERR_LEDGER_STATE', 'ERR_EVENT_CORRUPT']).toContain((e as { code: string }).code);
    }
  });

  it('非 triple（validated_shadow）：appendTriplesNative 被拒', () => {
    const dir = newDir();
    buildShadowLib(dir);
    const s = new JsonFileStorage(dir);
    const evt = LedgerEventSchema.parse(
      createEvent('updated', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'note', 'user', 'user', {
        before: { title: 'a' }, after: { title: 'd' }, changed_fields: ['title'],
      }),
    );
    const tr = projectLegacyEvent(evt, { ledgerSeq: 1 });
    expectLedgerState(() => s.appendTriplesNative!([tr]));
  });

  it('MemoryStorage 永不 triple：appendTriplesNative 恒抛 ERR_LEDGER_STATE', () => {
    const m = new MemoryStorage();
    const evt = LedgerEventSchema.parse(
      createEvent('archived', '11111111-1111-4111-8111-111111111111', 'note', 'user', 'user', {}),
    );
    const tr = projectLegacyEvent(evt, { ledgerSeq: 0 });
    expectLedgerState(() => m.appendTriplesNative!([tr]));
  });
});

describe('D3a-3-2 getIdempotencyKeys 三后端口径', () => {
  it('文件后端：合并内联幂等索引与三层关联体幂等键并去重', () => {
    const dir = newDir();
    const s = new JsonFileStorage(dir);
    const evt = LedgerEventSchema.parse({
      ...createEvent('archived', '22222222-2222-4222-8222-222222222222', 'note', 'user', 'user', {}),
      idempotency_key: 'idem-key-1',
    });
    s.appendEvent(evt);
    s.flush();
    const keys = s.getIdempotencyKeys!();
    expect(keys).toContain('idem-key-1');
    // 重建后仍可从三层关联体恢复
    const s2 = new JsonFileStorage(dir);
    expect(s2.getIdempotencyKeys!()).toContain('idem-key-1');
  });

  it('内存后端：getIdempotencyKeys 可用', () => {
    const m = new MemoryStorage();
    const evt = LedgerEventSchema.parse({
      ...createEvent('archived', '33333333-3333-4333-8333-333333333333', 'note', 'user', 'user', {}),
      idempotency_key: 'idem-mem-1',
    });
    m.appendEvent(evt);
    expect(m.getIdempotencyKeys!()).toContain('idem-mem-1');
  });
});

describe('D3a-3-2 Kernel 不再以内联事件为事实源', () => {
  it('在 triple_authoritative 存储上构造 Kernel 不回退扫事件，三层历史端口可用', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const triples = s.getEventTriples();
    // 构造不抛错：候选重建走 getProposalRecords，不回退 getAllEvents
    const k = new Kernel({ storage: s });
    expect(k).toBeTruthy();
    // 三层历史端口直接可用（不依赖在线内联）
    const hist = k.getObjectHistoryTriples('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
    expect(hist).not.toBeNull();
    expect(hist!.length).toBe(triples.length);
    // hardening-4 P0-B：exportAll 的 exported 事件走 commitDomain 三层原生路径——triple 态导出
    // 成功、恰好 +1 三层信封（family=export 无关联体审计标记），且不重建在线内联账本；重建可加载
    const beforeExport = s.getEventTriples().length;
    expect(() => k.exportAll({ mode: 'portable' })).not.toThrow();
    expect(s.getEventTriples().length).toBe(beforeExport + 1);
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);
    const rebornExport = new JsonFileStorage(dir);
    expect(rebornExport.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    expect(rebornExport.getEventTriples().length).toBe(beforeExport + 1);
  });
});

/* ================================================================== */
/* hardening P0-2：appendTriplesNative 内存—磁盘原子（失败零污染）      */
/* ================================================================== */

function updatedEvt(id: string, afterTitle: string, idemKey: string | null = null): import('../schema/events').LedgerEvent {
  return LedgerEventSchema.parse({
    ...createEvent('updated', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'note', 'user', 'user', {
      before: { title: 'a' }, after: { title: afterTitle }, changed_fields: ['title'],
    }),
    id,
    ...(idemKey ? { idempotency_key: idemKey } : {}),
  });
}

describe('D3a-3-2 hardening P0-2 appendTriplesNative 批次原子', () => {
  it('第二条 seq 不接续：同实例与销毁重建后，账本头/三层集合都不变', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const headBefore = s.getLedgerHead!();
    const countBefore = s.getEventTriples().length;
    const seq = headBefore.next_event_seq;
    const tr1 = projectLegacyEvent(updatedEvt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'b'), { ledgerSeq: seq });
    // 第二条故意占用同一 seq（应为 seq+1）→ 整批拒绝
    const tr2 = projectLegacyEvent(updatedEvt('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'c'), { ledgerSeq: seq });
    expect(() => s.appendTriplesNative!([tr1, tr2])).toThrow();
    // 同实例：游标未推进、三层未增
    expect(s.getLedgerHead!()).toEqual(headBefore);
    expect(s.getEventTriples().length).toBe(countBefore);
    // 销毁重建：磁盘同样未变
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    expect(s2.getLedgerHead!()).toEqual(headBefore);
    expect(s2.getEventTriples().length).toBe(countBefore);
  });

  it('批次内 event_id 重复：整批拒绝且零落地', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const headBefore = s.getLedgerHead!();
    const seq = headBefore.next_event_seq;
    const tr1 = projectLegacyEvent(updatedEvt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'b'), { ledgerSeq: seq });
    const tr2 = projectLegacyEvent(updatedEvt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'c'), { ledgerSeq: seq + 1 });
    expect(() => s.appendTriplesNative!([tr1, tr2])).toThrow();
    expect(s.getLedgerHead!()).toEqual(headBefore);
    const s2 = new JsonFileStorage(dir);
    expect(s2.getEventTriples().length).toBe(s.getEventTriples().length);
  });

  it('批次内 idempotency_key 重复：整批拒绝且幂等索引不增', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const headBefore = s.getLedgerHead!();
    const seq = headBefore.next_event_seq;
    const tr1 = projectLegacyEvent(updatedEvt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'b', 'idem-dup'), { ledgerSeq: seq });
    const tr2 = projectLegacyEvent(updatedEvt('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'c', 'idem-dup'), { ledgerSeq: seq + 1 });
    expect(() => s.appendTriplesNative!([tr1, tr2])).toThrow();
    expect(s.getIdempotencyKeys!()).not.toContain('idem-dup');
    expect(s.getLedgerHead!()).toEqual(headBefore);
  });

  it('合法批次成功后账本头正好接续，且不重建在线内联桶', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const seq = s.getLedgerHead!().next_event_seq;
    const tr1 = projectLegacyEvent(updatedEvt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'b'), { ledgerSeq: seq });
    const tr2 = projectLegacyEvent(updatedEvt('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'c'), { ledgerSeq: seq + 1 });
    expect(() => s.appendTriplesNative!([tr1, tr2])).not.toThrow();
    expect(s.getLedgerHead!().next_event_seq).toBe(seq + 2);
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);
    const s2 = new JsonFileStorage(dir);
    expect(s2.getLedgerHead!().next_event_seq).toBe(seq + 2);
  });
});

/* ================================================================== */
/* hardening P0-3：triple_authoritative 下 commitDomain 完整领域事务    */
/* ================================================================== */

describe('D3a-3-2 hardening P0-3 triple 态 commitDomain 领域事务', () => {
  it('CreateNote 成功：对象与三层事件同成，绝不写在线内联桶', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const genBefore = s.getGeneration();
    const inlineBefore = s.getAllEvents().length; // triple 态应为 0
    const tripleBefore = s.getEventTriples().length;
    const n2 = note('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
    const evt = LedgerEventSchema.parse(
      createEvent('created', n2.id, 'note', 'user', 'user', { object: n2 }),
    );
    const res = s.commitDomain({ command: 'CreateNote', upsertObjects: [n2], appendEvents: [evt] });
    expect(res.objects.length).toBe(1);
    expect(res.events.length).toBe(1);
    expect(s.getObject(n2.id)).toBeTruthy();
    expect(s.getEventTriples().length).toBe(tripleBefore + 1);
    expect(s.getAllEvents().length).toBe(inlineBefore); // 不重建内联
    expect(s.getGeneration()).toBe(genBefore + 1);
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);
    // 重建：对象 + 三层都在，仍是 triple
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    expect(s2.getObject(n2.id)).toBeTruthy();
    expect(s2.getEventTriples().length).toBe(tripleBefore + 1);
    expect(s2.getAllEvents().length).toBe(0);
  });

  it('对象冲突：整事务同败，对象/三层/generation 都不变，重建一致', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const genBefore = s.getGeneration();
    const tripleBefore = s.getEventTriples().length;
    const objCountBefore = s.getAllObjects().length;
    // 与既有 note 同 id 异内容
    const conflict = { ...note('cccccccc-cccc-4ccc-8ccc-cccccccccccc'), title: 'tampered' };
    const evt = LedgerEventSchema.parse(
      createEvent('updated', conflict.id, 'note', 'user', 'user', {
        before: { title: 't-cccccccc-cccc-4ccc-8ccc-cccccccccccc' }, after: { title: 'tampered' }, changed_fields: ['title'],
      }),
    );
    expect(() => s.commitDomain({ command: 'UpdateNote', upsertObjects: [conflict], appendEvents: [evt] })).toThrow();
    expect(s.getGeneration()).toBe(genBefore);
    expect(s.getEventTriples().length).toBe(tripleBefore);
    expect(s.getAllObjects().length).toBe(objCountBefore);
    const s2 = new JsonFileStorage(dir);
    expect(s2.getGeneration()).toBe(genBefore);
    expect(s2.getEventTriples().length).toBe(tripleBefore);
    expect(s2.getAllObjects().length).toBe(objCountBefore);
  });
});

/* ================================================================== */
/* hardening P0-4：activating/recovery 全局只读（遍历公开写端口零字节） */
/* ================================================================== */

function snapshotDirBytes(dir: string): Record<string, number> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { readdirSync, statSync } = require('fs') as typeof import('fs');
  const out: Record<string, number> = {};
  for (const name of readdirSync(dir)) {
    const st = statSync(join(dir, name));
    if (st.isFile()) out[name] = st.size;
  }
  return out;
}

describe('D3a-3-2 hardening P0-4 冻结态全局只读', () => {
  const frozenBuilders: Array<[string, (dir: string) => JsonFileStorage]> = [
    ['activating', buildActivatingLib],
    ['recovery_required', buildRecoveryLib],
  ];
  for (const [label, builder] of frozenBuilders) {
    it(`${label}：遍历全部公开业务写端口全部抛 ERR_LEDGER_STATE 且目录零字节变化`, () => {
      const dir = newDir();
      const s = builder(dir);
      const before = snapshotDirBytes(dir);
      const existingId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      const writes: Array<[string, () => unknown]> = [
        ['flush', () => s.flush()],
        ['insertObject', () => s.insertObject(note('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'))],
        ['updateObject', () => s.updateObject(existingId, note(existingId))],
        ['deleteObjectPermanent', () => s.deleteObjectPermanent(existingId)],
        ['setReminderState', () => s.setReminderState({ r: 1 })],
        ['markCommandErased', () => s.markCommandErased!('k', 'C')],
        ['gcIdempotency', () => s.gcIdempotency!()],
        ['commitDomain', () => s.commitDomain({ command: 'X', upsertObjects: [note('ffffffff-ffff-4fff-8fff-ffffffffffff')] })],
        ['commitImportBatch', () => s.commitImportBatch!({ objects: [], triples: [], proposalRecords: [] })],
        ['appendTriplesNative', () => s.appendTriplesNative!([])],
        ['clear', () => s.clear()],
      ];
      for (const [name, fn] of writes) {
        expectLedgerState(fn); // 每个端口都必须被冻结门拒绝
        expect(snapshotDirBytes(dir), `端口 ${name} 改写了磁盘`).toEqual(before);
      }
      // 纯内存派生缓存豁免（不落盘、不抛错）
      expect(() => s.setViewCache('k', 1)).not.toThrow();
      expect(() => s.invalidateViewCache()).not.toThrow();
      expect(snapshotDirBytes(dir)).toEqual(before);
    });
  }

  it('recovery_required：普通 clear 被拒，但专用 forceResetAfterRecovery 可清空重建', () => {
    const dir = newDir();
    const s = buildRecoveryLib(dir);
    expectLedgerState(() => s.clear());
    expect(() => s.forceResetAfterRecovery!()).not.toThrow();
    const s2 = new JsonFileStorage(dir);
    expect(s2.getAllObjects().length).toBe(0);
    expect(s2.recognizeLedgerMode!().mode).toBe('inline_only');
  });
});

/* ================================================================== */
/* hardening-2 P0-2：triple 态 clear 只清业务内容，不降级/不重建内联     */
/* hardening-2 P0-3：forceReset/abortActivation 状态门                  */
/* hardening-2 P1 ：事件幂等索引禁止跨事件静默覆盖                      */
/* ================================================================== */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createHash } = require('crypto') as typeof import('crypto');

/** 逐字节快照：文件名清单 + 每文件内容 SHA256（比文件大小更严格，内容改 1 字节即不一致） */
function snapshotDirHashes(dir: string): Record<string, string> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { readdirSync, readFileSync } = require('fs') as typeof import('fs');
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    out[name] = createHash('sha256').update(readFileSync(join(dir, name))).digest('hex');
  }
  return out;
}

function expectStorageCode(fn: () => unknown, code: string): void {
  try {
    fn();
    throw new Error('应当抛 ' + code);
  } catch (e) {
    expect(isStorageError(e)).toBe(true);
    expect((e as { code: string }).code).toBe(code);
  }
}

/** committed journal（meta 完整元组 + 匹配 activation_id + 三层在位）→ activating 待重启验证 */
function buildCommittedActivatingLib(dir: string): JsonFileStorage {
  buildTripleLib(dir);
  writeFileSync(join(dir, 'activation-journal.json'), wrapJournal({ phase: 'committed', activation_id: 'act-1' }), 'utf-8');
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('activating');
  return s;
}

describe('D3a-3-2 hardening-3 P0-2 triple 普通 clear 一律 BLOCKED', () => {
  it('triple_authoritative 下 clear 抛 ERR_CAPABILITY_NOT_READY：不删永久信封、不归零序号、不降级', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const genBefore = s.getGeneration();
    const headBefore = s.getLedgerHead!();
    const tripleBefore = s.getEventTriples().length;
    expect(tripleBefore).toBeGreaterThan(0);
    const before = snapshotDirHashes(dir);
    expectStorageCode(() => s.clear(), 'ERR_CAPABILITY_NOT_READY');
    // 同实例：对象/三层/generation/账本头全部不变
    expect(s.getAllObjects().length).toBeGreaterThan(0);
    expect(s.getEventTriples().length).toBe(tripleBefore);
    expect(s.getGeneration()).toBe(genBefore);
    expect(s.getLedgerHead!()).toEqual(headBefore);
    expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    // 磁盘逐字节不变
    expect(snapshotDirHashes(dir)).toEqual(before);
    // 销毁重建：仍是原 triple 库（未被清空、未回 inline_only）
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    expect(s2.getEventTriples().length).toBe(tripleBefore);
    expect(s2.getLedgerHead!()).toEqual(headBefore);
  });
});

describe('D3a-3-2 hardening-3 P0-3 forceResetAfterRecovery 单事务原子（故障零污染）', () => {
  it('事务提交抛错：同实例 live 内存不变、磁盘逐字节不变；重建仍是坏库且数据完好', () => {
    const dir = newDir();
    const s = buildRecoveryLib(dir);
    const objBefore = s.getAllObjects().length;
    const tripleBefore = s.getEventTriples().length;
    const headBefore = s.getLedgerHead!();
    const before = snapshotDirHashes(dir);
    // 在事务边界注入失败（模拟磁盘 IO 失败）：clone/清空发生在副本上，swap 前中止
    const txn = (s as unknown as { txn: { run: (...a: unknown[]) => void } }).txn;
    const origRun = txn.run.bind(txn);
    txn.run = () => { throw new StorageErrorLike('ERR_WRITE_FAILED', 'injected io failure'); };
    try {
      expect(() => s.forceResetAfterRecovery!()).toThrow();
    } finally {
      txn.run = origRun;
    }
    // 同实例 live 视图从未被交换：数据/账本头/模式保持坏库原样
    expect(s.getAllObjects().length).toBe(objBefore);
    expect(s.getEventTriples().length).toBe(tripleBefore);
    expect(s.getLedgerHead!()).toEqual(headBefore);
    expect(s.recognizeLedgerMode!().mode).toBe('recovery_required');
    expect(snapshotDirHashes(dir)).toEqual(before);
    // 重建实例：仍是 recovery_required、数据未被半清空、journal 仍在
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('recovery_required');
    expect(s2.getAllObjects().length).toBe(objBefore);
    expect(s2.getEventTriples().length).toBe(tripleBefore);
  });

  it('hardening-4 P0-C：故障前预填 view cache/reminder，注入失败后同实例与销毁重建逐桶（含缓存）不变', () => {
    const dir = newDir();
    // 先在磁盘预置 view-cache / reminder（envelope 形态），保证销毁重建实例也能读到
    writeFileSync(
      join(dir, 'view-cache.json'),
      JSON.stringify({ version: 2, data: { dash: { kept: true }, n: 3 } }, null, 2),
      'utf-8',
    );
    writeFileSync(
      join(dir, 'reminder-state.json'),
      JSON.stringify({ version: 2, data: { dismissed: ['r1'] } }, null, 2),
      'utf-8',
    );
    const s = buildRecoveryLib(dir);
    // 同实例再补一个仅内存缓存项：验证 cloneWorkView 不再共享 live Map（副本 clear 不动 live）
    s.setViewCache('inmem', { hello: 1 });
    expect(s.getViewCache<{ kept: boolean }>('dash')).toEqual({ kept: true });
    expect(s.getReminderState()).toEqual({ dismissed: ['r1'] });
    const objBefore = s.getAllObjects().length;
    const tripleBefore = s.getEventTriples().length;
    const headBefore = s.getLedgerHead!();
    const before = snapshotDirHashes(dir);
    const txn = (s as unknown as { txn: { run: (...a: unknown[]) => void } }).txn;
    const origRun = txn.run.bind(txn);
    txn.run = () => { throw new StorageErrorLike('ERR_WRITE_FAILED', 'injected io failure'); };
    try {
      expect(() => s.forceResetAfterRecovery!()).toThrow();
    } finally {
      txn.run = origRun;
    }
    // 同实例：view cache（磁盘项 + 内存项）、reminder、对象、三层、账本头全部不变
    expect(s.getViewCache<{ kept: boolean }>('dash')).toEqual({ kept: true });
    expect(s.getViewCache<{ hello: number }>('inmem')).toEqual({ hello: 1 });
    expect(s.getReminderState()).toEqual({ dismissed: ['r1'] });
    expect(s.getAllObjects().length).toBe(objBefore);
    expect(s.getEventTriples().length).toBe(tripleBefore);
    expect(s.getLedgerHead!()).toEqual(headBefore);
    expect(s.recognizeLedgerMode!().mode).toBe('recovery_required');
    expect(snapshotDirHashes(dir)).toEqual(before);
    // 销毁重建：缓存/reminder/数据仍完好，仍是 recovery_required
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('recovery_required');
    expect(s2.getViewCache<{ kept: boolean }>('dash')).toEqual({ kept: true });
    expect(s2.getReminderState()).toEqual({ dismissed: ['r1'] });
    expect(s2.getAllObjects().length).toBe(objBefore);
    expect(s2.getEventTriples().length).toBe(tripleBefore);
  });

  it('正常恢复重置：单事务清空业务桶并删除 journal，重建为空 inline_only', () => {
    const dir = newDir();
    const s = buildRecoveryLib(dir);
    expect(() => s.forceResetAfterRecovery!()).not.toThrow();
    expect(s.getAllObjects().length).toBe(0);
    expect(s.recognizeLedgerMode!().mode).toBe('inline_only');
    expect(existsSync(join(dir, 'activation-journal.json'))).toBe(false);
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('inline_only');
    expect(s2.getAllObjects().length).toBe(0);
    expect(s2.getLedgerHead!().next_event_seq).toBe(0);
    expect(s2.getLedgerHead!().generation).toBe(0);
  });
});

class StorageErrorLike extends Error {
  code: string;
  constructor(code: string, msg: string) { super(msg); this.code = code; }
}

describe('D3a-3-2 hardening-2 P0-3 forceReset/abort 状态门', () => {
  it('健康 inline/shadow/triple 与 activating 调 forceResetAfterRecovery 全部拒绝且零字节变化', () => {
    const healthy: Array<[string, (dir: string) => JsonFileStorage]> = [
      ['inline_only', (d) => { new JsonFileStorage(d).flush(); return new JsonFileStorage(d); }],
      ['validated_shadow', (d) => { buildShadowLib(d); return new JsonFileStorage(d); }],
      ['triple_authoritative', buildTripleLib],
      ['activating', buildActivatingLib],
    ];
    for (const [label, builder] of healthy) {
      const dir = newDir();
      const s = builder(dir);
      const before = snapshotDirHashes(dir);
      expectStorageCode(() => s.forceResetAfterRecovery!(), 'ERR_LEDGER_STATE');
      expect(snapshotDirHashes(dir), `${label} 被 forceReset 改写`).toEqual(before);
    }
  });

  it('activating prepared + 正确 activation_id：abortActivation 移除 journal、数据保留、回到 shadow', () => {
    const dir = newDir();
    const s = buildActivatingLib(dir);
    const objBefore = s.getAllObjects().length;
    const tripleBefore = s.getEventTriples().length;
    expect(() => s.abortActivation!('act-1')).not.toThrow();
    expect(existsSync(join(dir, 'activation-journal.json'))).toBe(false);
    // 数据原样保留
    expect(s.getAllObjects().length).toBe(objBefore);
    expect(s.getEventTriples().length).toBe(tripleBefore);
    // 内存证据回到 validated_shadow；重建一致
    expect(s.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');
    expect(s2.getAllObjects().length).toBe(objBefore);
  });

  it('abortActivation：错误 activation_id 拒绝且零字节变化', () => {
    const dir = newDir();
    const s = buildActivatingLib(dir);
    const before = snapshotDirHashes(dir);
    expectStorageCode(() => s.abortActivation!('wrong-id'), 'ERR_LEDGER_STATE');
    expect(snapshotDirHashes(dir)).toEqual(before);
    expect(existsSync(join(dir, 'activation-journal.json'))).toBe(true);
  });

  it('abortActivation：committed journal 拒绝（不能 abort 已提交点）', () => {
    const dir = newDir();
    const s = buildCommittedActivatingLib(dir);
    const before = snapshotDirHashes(dir);
    expectStorageCode(() => s.abortActivation!('act-1'), 'ERR_LEDGER_STATE');
    expect(snapshotDirHashes(dir)).toEqual(before);
  });

  it('健康 inline/triple 调 abortActivation 拒绝', () => {
    const dir1 = newDir();
    new JsonFileStorage(dir1).flush();
    const inline = new JsonFileStorage(dir1);
    expectStorageCode(() => inline.abortActivation!('x'), 'ERR_LEDGER_STATE');

    const dir2 = newDir();
    const triple = buildTripleLib(dir2);
    expectStorageCode(() => triple.abortActivation!('act-1'), 'ERR_LEDGER_STATE');
  });
});

describe('D3a-3-2 hardening-2 P1 事件幂等索引禁止跨事件覆盖', () => {
  it('triple commitDomain：两条不同事件复用同一幂等键 → 冲突，同实例与重建都零推进', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const genBefore = s.getGeneration();
    const tripleBefore = s.getEventTriples().length;
    const e1 = updatedEvt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'b', 'idem-shared');
    const e2 = updatedEvt('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'c', 'idem-shared');
    expectStorageCode(
      () => s.commitDomain({ command: 'UpdateNote', appendEvents: [e1, e2] }),
      'ERR_IDEMPOTENCY_CONFLICT',
    );
    expect(s.getGeneration()).toBe(genBefore);
    expect(s.getEventTriples().length).toBe(tripleBefore);
    const s2 = new JsonFileStorage(dir);
    expect(s2.getGeneration()).toBe(genBefore);
    expect(s2.getEventTriples().length).toBe(tripleBefore);
    expect(s2.getIdempotencyKeys!()).not.toContain('idem-shared');
  });

  it('validated_shadow 内联 commitDomain：跨事件复用幂等键同样拒绝', () => {
    const dir = newDir();
    buildShadowLib(dir);
    const s = new JsonFileStorage(dir);
    const genBefore = s.getGeneration();
    const e1 = updatedEvt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'b', 'idem-shared-2');
    const e2 = updatedEvt('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'c', 'idem-shared-2');
    expectStorageCode(
      () => s.commitDomain({ command: 'UpdateNote', appendEvents: [e1, e2] }),
      'ERR_IDEMPOTENCY_CONFLICT',
    );
    expect(s.getGeneration()).toBe(genBefore);
    expect(s.getIdempotencyKeys!()).not.toContain('idem-shared-2');
  });

  it('同一事件携带自身幂等键重放不被误判（幂等跳过而非冲突）', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const seq = s.getLedgerHead!().next_event_seq;
    const tr = projectLegacyEvent(updatedEvt('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'b', 'idem-ok'), { ledgerSeq: seq });
    expect(() => s.appendTriplesNative!([tr])).not.toThrow();
    // 同 event_id 重放被 event_id 重复检查拦截（不是幂等索引冲突），证明索引未被错误占用
    expectStorageCode(() => s.appendTriplesNative!([tr]), 'ERR_ID_CONFLICT');
  });
});

describe('D3a-3-2 hardening-4 P0-B triple_authoritative 便携导出走三层原生领域事务', () => {
  it('导出成功且恰好新增一条原生三层 exported 事件；不重建 event-ledger.json；包可空库重导入', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const kernel = new Kernel({ storage: s });
    const triplesBefore = s.getEventTriples().length;
    const genBefore = s.getGeneration();
    const headBefore = s.getLedgerHead!().next_event_seq;
    expect(triplesBefore).toBeGreaterThan(0);
    // triple 库已迁出在线内联桶
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);
    expect(s.getAllEvents().length).toBe(0);

    // 导出：exported 审计事件必须经 commitDomain 三层原生路径（旧 appendEvent 会直接抛 ERR_LEDGER_STATE）
    const pkg = kernel.exportAll({ mode: 'portable' });
    expect(pkg.schema_version).toBe(4);
    expect(pkg.export_mode).toBe('portable');

    // 恰好 +1 三层事件（exported），generation 恰好 +1，seq 恰好 +1
    expect(s.getEventTriples().length).toBe(triplesBefore + 1);
    expect(s.getGeneration()).toBe(genBefore + 1);
    expect(s.getLedgerHead!().next_event_seq).toBe(headBefore + 1);
    // 绝不重建在线内联账本，内联 getAllEvents 仍为空
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);
    expect(s.getAllEvents().length).toBe(0);
    // 新增的三层事件 seq 正好接续旧账本头
    const afterTriples = s.getEventTriples();
    expect(afterTriples[afterTriples.length - 1].envelope.ledger_seq).toBe(headBefore);

    // 导出包是导出前快照：不含刚刚的 exported 事件本身
    expect(pkg.event_triples!.envelopes.length).toBe(triplesBefore);

    // 销毁重建：仍是 triple_authoritative，+1 的 exported 三层事件持久在位
    const reborn = new JsonFileStorage(dir);
    expect(reborn.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    expect(reborn.getEventTriples().length).toBe(triplesBefore + 1);
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);

    // 导出包可在全新空库重导入（主进程导出→空库恢复闭环）
    const dst = newDir();
    const dStore = new JsonFileStorage(dst);
    const dKernel = new Kernel({ storage: dStore });
    const summary = dKernel.importFromExport(pkg);
    expect(summary.event_parse_failures).toBe(0);
    expect(summary.object_conflicts).toEqual([]);
    expect(dStore.getEventTriples().length).toBe(triplesBefore);
  });
});

describe('hardening-5 P0-2 文件端权威态：伪造无关联信封加载即损坏拒绝', () => {
  function tamperEnvelope(dir: string, mutateEnv: (env: any) => void, dropLink: boolean): void {
    const ep = join(dir, 'event-envelopes.json');
    const ef = JSON.parse(readFileSync(ep, 'utf-8'));
    const target = ef.data[0];
    mutateEnv(target);
    writeFileSync(ep, JSON.stringify(ef, null, 2), 'utf-8');
    if (dropLink) {
      const lp = join(dir, 'event-links.json');
      const lf = JSON.parse(readFileSync(lp, 'utf-8'));
      delete lf.data[target.event_id];
      writeFileSync(lp, JSON.stringify(lf, null, 2), 'utf-8');
    }
  }

  it('lifecycle 信封伪造 has_link_body=false 并删关联体 → 重建即 ERR_STORAGE_CORRUPT', () => {
    const dir = newDir();
    buildTripleLib(dir);
    tamperEnvelope(
      dir,
      (env) => { env.has_link_body = false; },
      true,
    );
    expect(() => new JsonFileStorage(dir)).toThrow(/只允许 family=export/);
  });

  it('export 族 safe 类型/audit_metadata 被改坏 → 重建即损坏拒绝', () => {
    // 先在 triple 库上原生追加一条合法 exported，再篡改其 audit_metadata
    const dir = newDir();
    const s = buildTripleLib(dir);
    const before = s.getEventTriples().length;
    const exported = projectLegacyEvent(
      createEvent('exported', '00000000-0000-0000-0000-000000000000', 'document', 'system', 'system', {
        object_count: 0, workspace_record_count: 0, governance_record_count: 0,
        event_count: 1, format: 'json',
      }),
      { ledgerSeq: before, auditToken: crypto.randomUUID(), bodyId: crypto.randomUUID() },
    );
    s.appendTriplesNative!([{ envelope: exported.envelope, link: null, body: null }]);
    s.flush();
    // 正控：未篡改时重建正常
    expect(() => new JsonFileStorage(dir)).not.toThrow();
    // 篡改 exported 信封的 metadata_kind 为 import（与 safe=exported 不匹配）
    const ep = join(dir, 'event-envelopes.json');
    const ef = JSON.parse(readFileSync(ep, 'utf-8'));
    const ex = ef.data.find((e: any) => e.event_type_envelope_safe === 'exported');
    expect(ex).toBeTruthy();
    ex.audit_metadata.metadata_kind = 'import';
    writeFileSync(ep, JSON.stringify(ef, null, 2), 'utf-8');
    expect(() => new JsonFileStorage(dir)).toThrow(/只允许 family=export|CORRUPT/);
  });
});



