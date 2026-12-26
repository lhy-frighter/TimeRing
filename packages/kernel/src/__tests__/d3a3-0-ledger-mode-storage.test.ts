/**
 * D3a-3-0（boundary hardening）：ledger_mode 识别在文件/内存后端的**真实存储**契约测试。
 * 硬验收：
 * - 纯旧库 → inline_only；当前 D3a-2 形态（内联+闭合三层影子）→ inline_with_validated_shadow；
 * - P0-2：旧库本会话首次三层落盘后不重启立即识别 validated_shadow，重建后一致；
 * - P0-1：activation journal（prepared/committed/malformed）、完整激活元组 triple、
 *   meta/header 冲突、元组残缺都能被**真实文件后端**识别（不只是纯函数）；
 * - recognizeLedgerMode 全程只读：识别前后目录文件字节级零变化、不新增文件；
 * - 销毁实例、同目录重新构造后识别结论一致（不只测同一实例）。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, unlinkSync, readdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { JsonFileStorage } from '../storage/json-file-storage';
import { MemoryStorage } from '../storage/memory-storage';
import { createEvent, LedgerEventSchema } from '../schema/events';
import { LEDGER_MODE_REASONS as R, resolveLedgerMode } from '../schema/ledger-mode';
import type { AnyObject } from '../schema/objects';

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-d3a3-0-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function note(id: string): AnyObject {
  return {
    id,
    type: 'note',
    title: 't-' + id,
    content: 'c',
    status: 'active',
    tags: [],
    confidence: null,
    context_refs: [],
    created_at: '2026-09-12T00:00:00.000Z',
    updated_at: '2026-09-12T00:00:00.000Z',
    source: 'user',
  } as unknown as AnyObject;
}

const wrap = (data: unknown) => JSON.stringify({ version: 2, data }, null, 2);
/** activation journal 固定信封版本 1（独立于业务文件 version:2） */
const wrapJournal = (data: unknown) => JSON.stringify({ version: 1, data }, null, 2);
/** 直接写 activation-journal.json 原文（用于严格信封负向矩阵） */
function writeJournalRaw(dir: string, text: string): void {
  writeFileSync(join(dir, 'activation-journal.json'), text, 'utf-8');
}

/** 目录字节级快照（文件名 → 内容） */
function snapshotDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir)) {
    if (name === 'txn') continue; // 事务目录只在写入时出现，识别路径不触碰
    out[name] = readFileSync(join(dir, name), 'utf-8');
  }
  return out;
}

/** 把完整激活元组写入 storage-meta.json（保留 generation/seq 等既有字段） */
function writeFullTupleMeta(dir: string, over: Record<string, unknown> = {}): void {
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
  }, over);
  writeFileSync(p, JSON.stringify(f, null, 2), 'utf-8');
}

function writeJournal(dir: string, data: unknown): void {
  writeFileSync(join(dir, 'activation-journal.json'), wrapJournal(data), 'utf-8');
}

/**
 * 第二轮加固 P0-2：给三层权威清单（event-envelopes.json）**信封层**写显式
 * ledger_format_version（与 {version,data} 包装同层）。未来 3-4 激活器才会写它。
 */
function writeTripleHeader(dir: string, version: 1 | 2): void {
  const p = join(dir, 'event-envelopes.json');
  const f = JSON.parse(readFileSync(p, 'utf-8'));
  f.ledger_format_version = version;
  writeFileSync(p, JSON.stringify(f, null, 2), 'utf-8');
}

/** 用正常后端造一份 D3a-2 影子并行形态库（内联事件 + 三层文件 + meta） */
function buildShadowLib(dir: string, id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'): void {
  const s = new JsonFileStorage(dir);
  s.commitDomain({ command: 'CreateNote', upsertObjects: [note(id)], appendEvents: [] });
  s.appendEvent(
    LedgerEventSchema.parse(createEvent('archived', id, 'note', 'user', 'user', {})),
  );
  s.flush();
}

describe('D3a-3-0 JsonFileStorage 只读识别', () => {
  it('空新库 → inline_only，且识别不产生任何文件变化', () => {
    const dir = newDir();
    const s = new JsonFileStorage(dir);
    const before = snapshotDir(dir);
    const r1 = s.recognizeLedgerMode!();
    const r2 = s.recognizeLedgerMode!();
    const after = snapshotDir(dir);
    expect(r1.mode).toBe('inline_only');
    expect(r2).toEqual(r1);
    expect(after).toEqual(before);
  });

  it('提交事件后（内联+闭合三层影子）→ validated_shadow；重建实例结论一致', () => {
    const dir = newDir();
    const s1 = new JsonFileStorage(dir);
    s1.commitDomain({ command: 'CreateNote', upsertObjects: [note('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')], appendEvents: [] });
    s1.appendEvent(
      LedgerEventSchema.parse(
        createEvent('archived', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'note', 'user', 'user', {}),
      ),
    );
    s1.flush();
    expect(s1.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');

    const s2 = new JsonFileStorage(dir);
    const before = snapshotDir(dir);
    const r = s2.recognizeLedgerMode!();
    const after = snapshotDir(dir);
    expect(r.mode).toBe('inline_with_validated_shadow');
    expect(r.reason_codes).toEqual([R.VALIDATED_SHADOW_PARALLEL]);
    expect(after).toEqual(before);
  });

  it('P0-2：纯旧库加载为 inline_only → 本会话首次三层落盘后立即 validated_shadow → 重建仍一致', () => {
    const dir = newDir();
    const evt = LedgerEventSchema.parse(
      createEvent('archived', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'note', 'user', 'user', {}),
    );
    writeFileSync(join(dir, 'raw-materials.json'), wrap([note('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')]), 'utf-8');
    writeFileSync(join(dir, 'event-ledger.json'), wrap([evt]), 'utf-8');
    writeFileSync(
      join(dir, 'storage-meta.json'),
      wrap({
        generation: 1, nextEventSeq: 1, nextObjectSeq: 1,
        objectSeq: { 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb': 0 },
        idem: {}, idemErased: {},
        dual_body_activation_generation: null, dual_body_activated_at: null,
      }),
      'utf-8',
    );
    const s1 = new JsonFileStorage(dir);
    expect(s1.recognizeLedgerMode!().mode).toBe('inline_only');
    expect(existsSync(join(dir, 'event-envelopes.json'))).toBe(false);

    // 本会话首次把三层随事务落盘（不重启）
    s1.appendEvent(
      LedgerEventSchema.parse(
        createEvent('updated', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'note', 'user', 'user', {
          before: { title: 'a' }, after: { title: 'b' }, changed_fields: ['title'],
        }),
      ),
    );
    s1.flush();
    expect(existsSync(join(dir, 'event-envelopes.json'))).toBe(true);
    expect(s1.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');

    // 销毁重建仍是同一结论
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');
  });

  it('纯旧库夹具（只有 raw/event-ledger/meta，无三层文件）→ inline_only', () => {
    const dir = newDir();
    const evt = LedgerEventSchema.parse(
      createEvent('archived', '11111111-1111-4111-8111-111111111111', 'note', 'user', 'user', {}),
    );
    writeFileSync(join(dir, 'raw-materials.json'), wrap([note('11111111-1111-4111-8111-111111111111')]), 'utf-8');
    writeFileSync(join(dir, 'event-ledger.json'), wrap([evt]), 'utf-8');
    writeFileSync(
      join(dir, 'storage-meta.json'),
      wrap({
        generation: 1, nextEventSeq: 1, nextObjectSeq: 1,
        objectSeq: { '11111111-1111-4111-8111-111111111111': 0 },
        idem: {}, idemErased: {},
        dual_body_activation_generation: null, dual_body_activated_at: null,
      }),
      'utf-8',
    );
    const s = new JsonFileStorage(dir);
    expect(existsSync(join(dir, 'event-envelopes.json'))).toBe(false);
    expect(s.recognizeLedgerMode!().mode).toBe('inline_only');
  });

  it('P0-1：prepared activation journal 夹具 → activating/rollbackable，识别零写入', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeJournal(dir, { phase: 'prepared', activation_id: 'act-1' });
    const s = new JsonFileStorage(dir);
    const before = snapshotDir(dir);
    const r = s.recognizeLedgerMode!();
    const after = snapshotDir(dir);
    expect(r.mode).toBe('activating');
    expect(r.journal_phase).toBe('prepared');
    expect(r.recovery_hint).toBe('rollbackable');
    expect(after).toEqual(before);
  });

  it('P0-1：committed journal + 完整元组 + 内联已迁出 → activating/convergeable（不自动升 triple）', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeFullTupleMeta(dir);
    writeTripleHeader(dir, 2); // 三层权威清单头显式 v2
    unlinkSync(join(dir, 'event-ledger.json')); // 内联桶已迁出在线命名空间
    writeJournal(dir, { phase: 'committed', activation_id: 'act-1' });
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('activating');
    expect(r.journal_phase).toBe('committed');
    expect(r.recovery_hint).toBe('convergeable');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_COMMITTED_PENDING_VERIFY);
  });

  it('P0-1/P0-3：完整元组 + 三层持久闭合 + 内联已迁出、无 journal → 真实 triple_authoritative', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeFullTupleMeta(dir);
    writeTripleHeader(dir, 2); // 内联迁出后由三层权威清单头承担一致性副本
    unlinkSync(join(dir, 'event-ledger.json'));
    const s = new JsonFileStorage(dir); // 构造不抛错
    const before = snapshotDir(dir);
    const r = s.recognizeLedgerMode!();
    const after = snapshotDir(dir);
    expect(r.mode).toBe('triple_authoritative');
    expect(r.reason_codes).toEqual([R.TRIPLE_AUTHORITATIVE_STEADY]);
    expect(after).toEqual(before);
    // 重建一致
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('triple_authoritative');
  });

  it('P0-2：完整元组但三层清单只有 {version:2} 包装版本（无显式 ledger_format_version）→ recovery', () => {
    const dir = newDir();
    buildShadowLib(dir); // event-envelopes.json 只有 {version:2,data:[...]}
    writeFullTupleMeta(dir);
    unlinkSync(join(dir, 'event-ledger.json'));
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.ACTIVATION_CLAIM_BUT_TRIPLE_HEADER_NOT_V2);
  });

  it('P0-2：完整元组但三层清单头=1（与 meta=2 冲突）→ META_HEADER_MISMATCH', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeFullTupleMeta(dir);
    writeTripleHeader(dir, 1);
    unlinkSync(join(dir, 'event-ledger.json'));
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.META_HEADER_MISMATCH);
  });

  it('final-closeout：prepared journal 缺 activation_id → 严格信封在解析层判 malformed/UNREADABLE，识别零写入', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeJournal(dir, { phase: 'prepared' }); // 无 activation_id：严格 data Schema 拒绝
    const s = new JsonFileStorage(dir);
    const before = snapshotDir(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_UNREADABLE);
    expect(snapshotDir(dir)).toEqual(before);
  });

  it('final-closeout：committed journal 缺 activation_id → 严格信封 malformed/UNREADABLE', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeFullTupleMeta(dir);
    writeTripleHeader(dir, 2);
    unlinkSync(join(dir, 'event-ledger.json'));
    writeJournal(dir, { phase: 'committed' });
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_UNREADABLE);
  });

  it('P0-1：committed journal.activation_id 与 meta 不一致 → META_JOURNAL_CONFLICT', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeFullTupleMeta(dir);
    writeTripleHeader(dir, 2);
    unlinkSync(join(dir, 'event-ledger.json'));
    writeJournal(dir, { phase: 'committed', activation_id: 'act-other' });
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.META_JOURNAL_CONFLICT);
  });

  it('P0-1：committed journal 缺三层清单头 → ARTIFACTS_MISSING（即使 id/元组齐全）', () => {
    const dir = newDir();
    buildShadowLib(dir); // 不写 triple header
    writeFullTupleMeta(dir);
    unlinkSync(join(dir, 'event-ledger.json'));
    writeJournal(dir, { phase: 'committed', activation_id: 'act-1' });
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_COMMITTED_ARTIFACTS_MISSING);
  });

  it('P0-3：元组残缺（只有 ledger_mode=triple）→ ACTIVATION_TUPLE_INCOMPLETE recovery', () => {
    const dir = newDir();
    buildShadowLib(dir); // 内联仍在（结构合法），合法性裁判交给 recognize
    const p = join(dir, 'storage-meta.json');
    const f = JSON.parse(readFileSync(p, 'utf-8'));
    f.data.ledger_mode = 'triple_authoritative'; // 故意不补其他元组字段
    writeFileSync(p, JSON.stringify(f, null, 2), 'utf-8');
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes).toContain(R.ACTIVATION_TUPLE_INCOMPLETE);
  });

  it('P0-3：完整元组但在线内联仍在 → ACTIVATION_CLAIM_BUT_INLINE_STILL_ONLINE（convergeable）', () => {
    const dir = newDir();
    buildShadowLib(dir); // event-ledger.json 仍在；元组完整（含 format=2），在线文件头为 null
    writeFullTupleMeta(dir);
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.ACTIVATION_CLAIM_BUT_INLINE_STILL_ONLINE);
    expect(r.recovery_hint).toBe('convergeable');
  });

  it('P0-1：activation journal 损坏 → JOURNAL_UNREADABLE recovery', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeFileSync(join(dir, 'activation-journal.json'), '{ not json', 'utf-8');
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_UNREADABLE);
  });

  it('P0-1：activation journal phase 非法 → malformed recovery', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeJournal(dir, { phase: 'weird' });
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_UNREADABLE);
  });

  it('final-closeout P0-1：journal 无信封（裸 data）→ 严格信封拒绝 malformed', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeJournalRaw(dir, JSON.stringify({ phase: 'prepared', activation_id: 'act-1' }));
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_UNREADABLE);
  });

  it('final-closeout P0-1：journal 信封版本错误（version:2）→ malformed', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeJournalRaw(dir, JSON.stringify({ version: 2, data: { phase: 'prepared', activation_id: 'act-1' } }));
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_UNREADABLE);
  });

  it('final-closeout P0-1：journal 外层未知字段 → .strict() 拒绝 malformed', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeJournalRaw(dir, JSON.stringify({ version: 1, data: { phase: 'prepared', activation_id: 'act-1' }, extra: 'x' }));
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_UNREADABLE);
  });

  it('final-closeout P0-1：journal data 内层未知字段 → .strict() 拒绝 malformed', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeJournalRaw(dir, JSON.stringify({ version: 1, data: { phase: 'prepared', activation_id: 'act-1', sneaky: 1 } }));
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.JOURNAL_UNREADABLE);
  });

  it('final-closeout P0-1：journal activation_id 缺失/空串 → malformed', () => {
    const dir1 = newDir();
    buildShadowLib(dir1);
    writeJournalRaw(dir1, JSON.stringify({ version: 1, data: { phase: 'prepared' } }));
    const r1 = new JsonFileStorage(dir1).recognizeLedgerMode!();
    expect(r1.mode).toBe('recovery_required');
    expect(r1.reason_codes[0]).toBe(R.JOURNAL_UNREADABLE);

    const dir2 = newDir();
    buildShadowLib(dir2);
    writeJournalRaw(dir2, JSON.stringify({ version: 1, data: { phase: 'prepared', activation_id: '' } }));
    const r2 = new JsonFileStorage(dir2).recognizeLedgerMode!();
    expect(r2.mode).toBe('recovery_required');
    expect(r2.reason_codes[0]).toBe(R.JOURNAL_UNREADABLE);
  });

  it('final-closeout P0-1：合法固定信封 version:1 prepared → activating（正例对照）', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeJournalRaw(dir, JSON.stringify({ version: 1, data: { phase: 'prepared', activation_id: 'act-1' } }));
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('activating');
    expect(r.journal_phase).toBe('prepared');
  });

  it('final-closeout P0-2：缺新 activated_at、仅有旧 dual_body_activated_at → 元组不完整，不得 triple', () => {
    const dir = newDir();
    buildShadowLib(dir);
    writeFullTupleMeta(dir);
    const p = join(dir, 'storage-meta.json');
    const f = JSON.parse(readFileSync(p, 'utf-8'));
    delete f.data.activated_at; // 新字段缺失
    f.data.dual_body_activated_at = '2026-09-12T00:00:00.000Z'; // 旧字段存在，不得补齐
    writeFileSync(p, JSON.stringify(f, null, 2), 'utf-8');
    const s = new JsonFileStorage(dir);
    const r = s.recognizeLedgerMode!();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes).toContain(R.ACTIVATION_TUPLE_INCOMPLETE);
    expect(r.reason_codes).not.toContain(R.TRIPLE_AUTHORITATIVE_STEADY);
  });

  it('P0-1：meta 格式副本=2 但在线文件头=1 → META_HEADER_MISMATCH recovery，识别零写入', () => {
    const dir = newDir();
    buildShadowLib(dir);
    const ep = join(dir, 'event-ledger.json');
    const ef = JSON.parse(readFileSync(ep, 'utf-8'));
    ef.ledger_format_version = 1; // 文件头交叉校验副本
    writeFileSync(ep, JSON.stringify(ef, null, 2), 'utf-8');
    const mp = join(dir, 'storage-meta.json');
    const mf = JSON.parse(readFileSync(mp, 'utf-8'));
    mf.data.ledger_format_version = 2;
    writeFileSync(mp, JSON.stringify(mf, null, 2), 'utf-8');
    const s = new JsonFileStorage(dir);
    const before = snapshotDir(dir);
    const r = s.recognizeLedgerMode!();
    const after = snapshotDir(dir);
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.META_HEADER_MISMATCH);
    expect(after).toEqual(before);
  });
});

describe('D3a-3-0 MemoryStorage 只读识别', () => {
  it('空内存库 → inline_only', () => {
    const m = new MemoryStorage();
    expect(m.recognizeLedgerMode!().mode).toBe('inline_only');
  });

  it('提交后三层随内联同步存在 → inline_with_validated_shadow', () => {
    const m = new MemoryStorage();
    m.commitDomain({ command: 'CreateNote', upsertObjects: [note('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')], appendEvents: [] });
    m.appendEvent(
      LedgerEventSchema.parse(
        createEvent('archived', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'note', 'user', 'user', {}),
      ),
    );
    expect(m.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');
  });

  it('内存后端永不激活：即使完整元组也判 recovery（非持久后端）', () => {
    const r = resolveLedgerModeMemory();
    expect(r.mode).toBe('recovery_required');
    expect(r.reason_codes[0]).toBe(R.MEMORY_FORBIDS_TRIPLE_AUTHORITATIVE);
  });
});

// 辅助：构造一份"证据齐全但平台=memory"的解析输入（完整元组）
function resolveLedgerModeMemory() {
  return resolveLedgerMode({
    platform: 'memory',
    meta: {
      ledger_mode: 'triple_authoritative',
      dual_body_activation_generation: null,
      activation_id: 'act-1',
      activated_at: '2026-09-12T00:00:00.000Z',
      activation_generation_exclusive: 2,
      activation_event_seq_exclusive: 1,
      receipt_ref: 'r',
      ledger_format_version: 2,
    },
    header: { ledger_format_version: null },
    triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
    inline: { eventCount: 0, onlinePresent: false },
    journal: null,
  });
}
