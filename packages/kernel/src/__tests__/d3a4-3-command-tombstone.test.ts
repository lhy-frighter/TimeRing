/**
 * D3a-4-3 命令幂等墓碑三后端契约测试（设计 v0.2 §7）。
 * 覆盖：
 *  - 文件端：markCommandErased 后同实例 + 销毁重建，appendEvent 与 commitDomain
 *    两条重放路径恒 ERR_CONTENT_ERASED；storage-meta 中墓碑只有
 *    {command,tombstone_token,erased_at} 三字段，旧 fingerprint/正文哨兵不残留；
 *  - 文件端：gcIdempotency 激进策略只淘汰正常台账，墓碑结构上豁免（GC 后 + 重启仍拒重放）；
 *  - 文件端：redactEventTriples 原语不自动标记命令墓碑（原命令幂等键仍 hit，可重放取原回执）；
 *  - 内存端：两条重放路径拒绝、墓碑/台账内部形状；生产 redaction 仍恒抛（4-1 已覆盖，此处不重复）。
 * Browser WAL 崩溃收敛见 apps/web/src/lib/__tests__/browser-d3a4-3-tombstone-wal.test.ts。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, unlinkSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import { JsonFileStorage } from '../storage/json-file-storage';
import { MemoryStorage } from '../storage/memory-storage';
import { isStorageError, StorageError } from '../storage/errors';
import { checksumOf } from '../storage/receipt';
import { createEvent, LedgerEventSchema, type LedgerEvent } from '../schema/events';
import type { AnyObject } from '../schema/objects';
import { planEventRedaction, buildRedactionChanges } from '../schema/event-redaction';
import type { RedactionStorageRequest } from '../storage/adapter';

const NOW = '2026-09-17T08:00:00.000Z';
const U = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SENTINEL = '用户私人原话哨兵句-command-tombstone-不得复活-43';

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-d3a4-3-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function expectStorageCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (e) {
    expect(isStorageError(e) && (e as StorageError).code === code, (e as Error)?.message).toBe(true);
    return;
  }
  throw new Error(`expected StorageError ${code}, but no throw`);
}

function note(id: string, content = 'c'): AnyObject {
  return {
    id, type: 'note', title: 't-' + id, content, status: 'active',
    tags: [], confidence: null, context_refs: [],
    created_at: NOW, updated_at: NOW, source: 'user',
  } as AnyObject;
}

/** 追加一条携带命令幂等键与唯一指纹的 created 事件（内联 + 三层影子） */
function appendKeyedCreated(
  s: JsonFileStorage,
  key: string,
  fp: string,
  seq: number,
  content = 'c',
): LedgerEvent {
  const objId = U(5000 + seq);
  const obj = {
    id: objId, type: 'action', title: '行动-' + seq, status: 'active',
    content, created_at: NOW, updated_at: NOW, source: 'user',
  } as unknown as AnyObject;
  const evt = LedgerEventSchema.parse(
    createEvent('created', objId, 'action', 'user', 'user', { object: obj }),
  );
  evt.id = U(9000 + seq);
  evt.timestamp = NOW;
  evt.idempotency_key = key;
  s.appendEvent(evt, { command: 'CreateAction', fingerprint: fp });
  return evt;
}

/** 构造一条携带同键的重放事件（新 event id，模拟旧客户端重试同一命令） */
function replayEvent(key: string, seq: number): LedgerEvent {
  const objId = U(6000 + seq);
  const evt = LedgerEventSchema.parse(
    createEvent('created', objId, 'action', 'user', 'user', {
      object: {
        id: objId, type: 'action', title: '重放-' + seq, status: 'active',
        content: 'c', created_at: NOW, updated_at: NOW, source: 'user',
      },
    }),
  );
  evt.id = U(9500 + seq);
  evt.timestamp = NOW;
  evt.idempotency_key = key;
  return evt;
}

function metaJson(dir: string): { data: Record<string, any> } {
  return JSON.parse(readFileSync(join(dir, 'storage-meta.json'), 'utf8'));
}

/** 逐文件 SHA-256 快照（含文件集合），用于证明失败后目录零字节变化 */
function hashDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, prefix: string): void => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = statSync(full);
      if (st.isDirectory()) walk(full, rel);
      else out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  walk(dir, '');
  return out;
}

function expectSameSnapshot(a: Record<string, string>, b: Record<string, string>): void {
  expect(Object.keys(b).sort()).toEqual(Object.keys(a).sort());
  for (const k of Object.keys(a)) expect(b[k], `文件 ${k} 发生变化`).toBe(a[k]);
}

/** 读取存储私有 CommitState（仅测试可见） */
function privateErasedEntries(s: JsonFileStorage | MemoryStorage): Record<string, {
  command: string;
  tombstone_token: string;
  erased_at: string;
}> {
  return (s as unknown as {
    commit: { erasedEntries(): Record<string, { command: string; tombstone_token: string; erased_at: string }> };
  }).commit.erasedEntries();
}

/* ================================ 文件端 ================================ */

describe('D3a-4-3 JsonFileStorage.markCommandErased 墓碑契约', () => {
  it('墓碑持久化：appendEvent 与 commitDomain 两条重放路径同实例+重启恒拒，meta 墓碑仅三字段', () => {
    const dir = newDir();
    const s = new JsonFileStorage(dir);
    s.commitDomain({ command: 'CreateNote', upsertObjects: [note(U(1))], appendEvents: [] });

    const keyA = 'erase-append-1';
    const fpA = checksumOf({ marker: 'fp-canary-append-43' });
    appendKeyedCreated(s, keyA, fpA, 1, SENTINEL);

    const keyB = 'erase-domain-1';
    const fpB = checksumOf({ marker: 'fp-canary-domain-43' });
    const objB = note(U(2), SENTINEL);
    s.commitDomain({
      command: 'CreateNote', idempotencyKey: keyB, fingerprint: fpB,
      upsertObjects: [objB], appendEvents: [],
    });
    s.flush();

    s.markCommandErased!(keyA, 'CreateAction');
    s.markCommandErased!(keyB, 'CreateNote');

    // 同实例：两条重放路径都拒绝
    expectStorageCode(
      () => s.appendEvent(replayEvent(keyA, 11), { command: 'CreateAction', fingerprint: fpA }),
      'ERR_CONTENT_ERASED',
    );
    expectStorageCode(
      () => s.commitDomain({ command: 'CreateNote', idempotencyKey: keyB, fingerprint: fpB }),
      'ERR_CONTENT_ERASED',
    );

    // 落盘形状：墓碑只有三字段；正常台账无该键；指纹与正文哨兵不进 meta
    const meta = metaJson(dir).data;
    for (const [key, command] of [[keyA, 'CreateAction'], [keyB, 'CreateNote']] as const) {
      const tomb = meta.idemErased[key];
      expect(tomb).toBeTruthy();
      expect(Object.keys(tomb).sort()).toEqual(['command', 'erased_at', 'tombstone_token']);
      expect(tomb.command).toBe(command);
      expect(typeof tomb.tombstone_token).toBe('string');
      expect(tomb.tombstone_token.length).toBeGreaterThan(0);
      expect(meta.idem?.[key]).toBeUndefined();
    }
    const metaText = readFileSync(join(dir, 'storage-meta.json'), 'utf8');
    expect(metaText).not.toContain(fpA);
    expect(metaText).not.toContain(fpB);
    expect(metaText).not.toContain(SENTINEL);

    // 销毁重建：墓碑随 meta 持久化，两条路径仍拒绝
    const s2 = new JsonFileStorage(dir);
    expectStorageCode(
      () => s2.appendEvent(replayEvent(keyA, 12), { command: 'CreateAction', fingerprint: fpA }),
      'ERR_CONTENT_ERASED',
    );
    expectStorageCode(
      () => s2.commitDomain({ command: 'CreateNote', idempotencyKey: keyB, fingerprint: fpB }),
      'ERR_CONTENT_ERASED',
    );
  });

  it('GC 豁免：激进 TTL/容量策略淘汰正常台账但永不淘汰墓碑（含重启）', () => {
    const dir = newDir();
    const s = new JsonFileStorage(dir);
    s.commitDomain({ command: 'CreateNote', upsertObjects: [note(U(3))], appendEvents: [] });

    const normalKey1 = 'gc-normal-1';
    const normalKey2 = 'gc-normal-2';
    const erasedKey = 'gc-erased-1';
    appendKeyedCreated(s, normalKey1, checksumOf({ k: normalKey1 }), 21);
    appendKeyedCreated(s, normalKey2, checksumOf({ k: normalKey2 }), 22);
    appendKeyedCreated(s, erasedKey, checksumOf({ k: erasedKey }), 23);
    s.flush();

    s.markCommandErased!(erasedKey, 'CreateAction');
    s.flush();

    // TTL=0、容量=0：所有普通命令台账都应被淘汰
    const plan = s.gcIdempotency!({ defaultTtlMs: 0, maxEntries: 0 }, Date.now() + 1000);
    expect(plan.evicted.map((e) => e.key).sort()).toEqual([normalKey1, normalKey2]);
    const meta = metaJson(dir).data;
    expect(meta.idem?.[normalKey1]).toBeUndefined();
    expect(meta.idem?.[normalKey2]).toBeUndefined();
    expect(meta.idemErased[erasedKey]).toBeTruthy();

    // 被擦命令重放仍拒绝（同实例）
    expectStorageCode(
      () => s.appendEvent(replayEvent(erasedKey, 24), {
        command: 'CreateAction', fingerprint: checksumOf({ k: erasedKey }),
      }),
      'ERR_CONTENT_ERASED',
    );

    // 重启后墓碑仍在、仍拒绝；被 GC 的普通键可作为新命令重新提交（不被误判冲突）
    const s2 = new JsonFileStorage(dir);
    expectStorageCode(
      () => s2.appendEvent(replayEvent(erasedKey, 25), {
        command: 'CreateAction', fingerprint: checksumOf({ k: erasedKey }),
      }),
      'ERR_CONTENT_ERASED',
    );
    const replayNormal = replayEvent(normalKey1, 26);
    replayNormal.idempotency_key = normalKey1;
    expect(() => s2.appendEvent(replayNormal, {
      command: 'CreateAction', fingerprint: checksumOf({ k: normalKey1 }),
    })).not.toThrow();
  });
});

/* ----------------- hardening：原子性与重试身份 ----------------- */

describe('D3a-4-3 hardening 文件端 markCommandErased 原子性', () => {
  it('meta 文件事务失败：同实例内存与磁盘都保持旧态（仍 hit），重启一致，恢复后可正常标墓碑', () => {
    const dir = newDir();
    const s = new JsonFileStorage(dir);
    const key = 'atomic-erase-1';
    const fp = checksumOf({ marker: 'atomic-erase-43' });
    appendKeyedCreated(s, key, fp, 31, SENTINEL);
    s.flush();

    const headBefore = s.getLedgerHead!();
    const snap = hashDir(dir);
    expect(s.lookupIdempotency!(key, 'CreateAction', fp).status).toBe('hit');

    const txn = (s as unknown as { txn: { run: () => never } }).txn;
    const original = txn.run.bind(txn);
    txn.run = () => {
      throw new StorageError('ERR_WRITE_FAILED', 'injected tombstone io failure');
    };
    try {
      expectStorageCode(() => s.markCommandErased!(key, 'CreateAction'), 'ERR_WRITE_FAILED');
    } finally {
      txn.run = original;
    }

    // 同实例：没有半墓碑，旧台账仍 hit，账本头不变
    expect(s.lookupIdempotency!(key, 'CreateAction', fp).status).toBe('hit');
    expect(privateErasedEntries(s)[key]).toBeUndefined();
    const idx = (s as unknown as { idempotencyIndex: Map<string, string> }).idempotencyIndex;
    expect(idx.has(key)).toBe(true);
    expect(s.getLedgerHead!()).toEqual(headBefore);
    // 磁盘逐文件零变化
    expectSameSnapshot(snap, hashDir(dir));

    // 销毁重建：磁盘仍旧态
    const s2 = new JsonFileStorage(dir);
    expect(s2.lookupIdempotency!(key, 'CreateAction', fp).status).toBe('hit');
    expect(privateErasedEntries(s2)[key]).toBeUndefined();

    // 恢复后同一实例可正常标墓碑
    const r = s.markCommandErased!(key, 'CreateAction');
    expect(r.outcome).toBe('erased');
    expectStorageCode(
      () => s.appendEvent(replayEvent(key, 32), { command: 'CreateAction', fingerprint: fp }),
      'ERR_CONTENT_ERASED',
    );
  });
});

describe('D3a-4-3 hardening 墓碑重试身份稳定与冲突 fail-closed', () => {
  it('文件端：同键同命令重放返回原墓碑零写入；异命令/台账命令不匹配/缺键全部稳定拒绝', () => {
    const dir = newDir();
    const s = new JsonFileStorage(dir);

    const keySame = 'retry-same';
    const fpSame = checksumOf({ marker: 'retry-same-43' });
    appendKeyedCreated(s, keySame, fpSame, 41);
    const keyMismatch = 'retry-mismatch';
    const fpMismatch = checksumOf({ marker: 'retry-mismatch-43' });
    appendKeyedCreated(s, keyMismatch, fpMismatch, 42);
    s.flush();

    // 首次标墓碑
    const first = s.markCommandErased!(keySame, 'CreateAction');
    expect(first.outcome).toBe('erased');
    const metaHashAfterFirst = hashDir(dir)['storage-meta.json'];
    const headAfterFirst = s.getLedgerHead!();

    // 同键同命令：返回同一墓碑（token/erased_at 不漂移），零事务零写入
    const second = s.markCommandErased!(keySame, 'CreateAction');
    expect(second.outcome).toBe('already_erased');
    expect(second.tombstone).toEqual(first.tombstone);
    expect(hashDir(dir)['storage-meta.json']).toBe(metaHashAfterFirst);
    expect(s.getLedgerHead!()).toEqual(headAfterFirst);

    // 重启后同键同命令仍是同一墓碑
    const s2 = new JsonFileStorage(dir);
    const afterRestart = s2.markCommandErased!(keySame, 'CreateAction');
    expect(afterRestart.outcome).toBe('already_erased');
    expect(afterRestart.tombstone).toEqual(first.tombstone);

    // 同键不同命令：稳定冲突，不覆盖原墓碑、零写入
    const metaHashBeforeConflicts = hashDir(dir)['storage-meta.json'];
    expectStorageCode(() => s2.markCommandErased!(keySame, 'CreateNote'), 'ERR_IDEMPOTENCY_CONFLICT');
    expect(s2.markCommandErased!(keySame, 'CreateAction').tombstone).toEqual(first.tombstone);
    expect(hashDir(dir)['storage-meta.json']).toBe(metaHashBeforeConflicts);

    // 正常台账存在但 command 不匹配：拒绝误标，台账仍 hit
    expectStorageCode(() => s2.markCommandErased!(keyMismatch, 'CreateNote'), 'ERR_IDEMPOTENCY_CONFLICT');
    expect(s2.lookupIdempotency!(keyMismatch, 'CreateAction', fpMismatch).status).toBe('hit');

    // 既无台账也无墓碑：ERR_NOT_FOUND，不凭空造墓碑
    expectStorageCode(() => s2.markCommandErased!('no-such-key-43', 'CreateAction'), 'ERR_NOT_FOUND');
    expect(privateErasedEntries(s2)['no-such-key-43']).toBeUndefined();
    expect(hashDir(dir)['storage-meta.json']).toBe(metaHashBeforeConflicts);
  });

  it('内存端：同键同命令返回原墓碑零变更；异命令冲突、台账命令不匹配冲突、缺键 NOT_FOUND', () => {
    const m = new MemoryStorage();
    const key = 'mem-retry-1';
    const fp = checksumOf({ marker: 'mem-retry-43' });
    const evt = LedgerEventSchema.parse(
      createEvent('created', U(7201), 'action', 'user', 'user', {
        object: {
          id: U(7201), type: 'action', title: 't', status: 'active', content: 'c',
          created_at: NOW, updated_at: NOW, source: 'user',
        },
      }),
    );
    evt.idempotency_key = key;
    m.appendEvent(evt, { command: 'CreateAction', fingerprint: fp });

    const first = m.markCommandErased!(key, 'CreateAction');
    expect(first.outcome).toBe('erased');
    const second = m.markCommandErased!(key, 'CreateAction');
    expect(second).toEqual({ outcome: 'already_erased', tombstone: first.tombstone });
    expectStorageCode(() => m.markCommandErased!(key, 'CreateNote'), 'ERR_IDEMPOTENCY_CONFLICT');
    expectStorageCode(() => m.markCommandErased!('mem-missing-43', 'CreateAction'), 'ERR_NOT_FOUND');

    // 正常台账命令不匹配
    const key2 = 'mem-retry-2';
    const evt2 = LedgerEventSchema.parse(
      createEvent('created', U(7202), 'action', 'user', 'user', {
        object: {
          id: U(7202), type: 'action', title: 't', status: 'active', content: 'c',
          created_at: NOW, updated_at: NOW, source: 'user',
        },
      }),
    );
    evt2.idempotency_key = key2;
    m.appendEvent(evt2, { command: 'CreateAction', fingerprint: checksumOf({ k: key2 }) });
    expectStorageCode(() => m.markCommandErased!(key2, 'ArchiveAction'), 'ERR_IDEMPOTENCY_CONFLICT');
    expect(m.lookupIdempotency!(key2, 'CreateAction', checksumOf({ k: key2 })).status).toBe('hit');
  });

  it('内存端：commitDomain 幂等台账保留并回放归属元数据（M5D closeout P1）', () => {
    const m = new MemoryStorage();
    const key = 'mem-meta-1';
    const fp = checksumOf({ marker: 'mem-meta-43' });
    const meta = { web_contents_id: 42, draft_id: 'draft-1', action_id: 'action-1' };
    const res = m.commitDomain({
      command: 'ConfirmSceneActionDraft',
      idempotencyKey: key,
      fingerprint: fp,
      idempotencyMeta: meta,
      upsertObjects: [note(U(7301))],
      appendEvents: [],
    });
    expect(res.receipt).toBeTruthy();
    const hit = m.lookupIdempotency!(key, 'ConfirmSceneActionDraft', fp);
    expect(hit.status).toBe('hit');
    if (hit.status === 'hit') {
      expect(hit.record.meta).toEqual(meta);
    }
    // 同键异指纹 conflict，同样携带同一归属元数据
    const conflict = m.lookupIdempotency!(key, 'ConfirmSceneActionDraft', checksumOf({ other: 1 }));
    expect(conflict.status).toBe('conflict');
    if (conflict.status === 'conflict') {
      expect(conflict.record.meta).toEqual(meta);
    }
  });
});

/* ----------------- triple 权威态：原语不自动标命令墓碑 ----------------- */

function buildTripleLib(dir: string): JsonFileStorage {
  // 先造内联+影子库
  const shadow = new JsonFileStorage(dir);
  shadow.commitDomain({ command: 'CreateNote', upsertObjects: [note(U(4))], appendEvents: [] });
  const seed = LedgerEventSchema.parse(
    createEvent('archived', U(4), 'note', 'user', 'user', { previous_status: 'active' }),
  );
  seed.id = U(9100);
  seed.timestamp = NOW;
  shadow.appendEvent(seed);
  shadow.flush();
  // 翻成 triple_authoritative（与 4-1 测试同形的最小手工夹具）
  const p = join(dir, 'storage-meta.json');
  const f = JSON.parse(readFileSync(p, 'utf8'));
  Object.assign(f.data, {
    ledger_mode: 'triple_authoritative',
    activation_id: 'act-d3a4-3',
    activated_at: NOW,
    activation_generation_exclusive: f.data.generation + 1,
    activation_event_seq_exclusive: f.data.nextEventSeq,
    receipt_ref: 'receipt-d3a4-3',
    ledger_format_version: 2,
    dual_body_activation_generation: null,
    dual_body_activated_at: null,
  });
  writeFileSync(p, JSON.stringify(f, null, 2), 'utf-8');
  const ep = join(dir, 'event-envelopes.json');
  const ef = JSON.parse(readFileSync(ep, 'utf8'));
  ef.ledger_format_version = 2;
  writeFileSync(ep, JSON.stringify(ef, null, 2), 'utf-8');
  unlinkSync(join(dir, 'event-ledger.json'));
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
  return s;
}

describe('D3a-4-3 redactEventTriples 不自动标记命令墓碑', () => {
  it('事件三层擦除后，原命令幂等台账仍为 hit，可重放取原回执（同实例+重启）', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);

    const objId = U(7101);
    const key = 'cmd-redacted-event-1';
    const fp = checksumOf({ marker: 'primitive-no-auto-tombstone-43' });
    const evt = LedgerEventSchema.parse(
      createEvent('created', objId, 'action', 'user', 'user', {
        object: { id: objId, type: 'action', title: '晨跑', status: 'active', content: SENTINEL },
      }),
    );
    evt.id = U(9201);
    evt.timestamp = NOW;
    evt.idempotency_key = key + ':0';
    const rr = s.commitDomain({
      command: 'CreateAction', idempotencyKey: key, fingerprint: fp,
      upsertObjects: [{
        id: objId, type: 'action', title: '晨跑', status: 'active', content: SENTINEL,
        created_at: NOW, updated_at: NOW, source: 'user',
      } as unknown as AnyObject],
      appendEvents: [evt],
    });
    expect(rr.receipt.ok).toBe(true);

    // 规划并执行事件三层擦除
    const triples = s.getEventTriples!();
    const plan = planEventRedaction({
      triples, scope: { kind: 'events', event_ids: [evt.id] }, redaction_id: U(6403),
    });
    const changes = buildRedactionChanges(plan, triples, { now: NOW, randomUuid: () => U(6301) });
    const head = s.getLedgerHead!();
    const req: RedactionStorageRequest = {
      redaction_id: plan.redaction_id,
      targets: plan.targets,
      replacements: changes.replacements,
      audit_triples: changes.audit_triples,
      expected: { generation: head.generation, next_event_seq: head.next_event_seq },
      now: NOW,
    };
    const redactionReceipt = s.redactEventTriples!(req);
    expect(redactionReceipt.changed).toBe(true);

    // 原命令幂等台账仍是正常 hit（不是 erased），重放返回首次回执而非报错
    expect(s.lookupIdempotency!(key, 'CreateAction', fp).status).toBe('hit');
    const replay = s.commitDomain({ command: 'CreateAction', idempotencyKey: key, fingerprint: fp });
    expect(replay.receipt.existing).toBe(true);
    expect(replay.objects).toEqual([]);
    expect(replay.events).toEqual([]);

    // 重启后仍为 hit；事件三层保持 redacted
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    expect(s2.lookupIdempotency!(key, 'CreateAction', fp).status).toBe('hit');
    const t = s2.getEventTriples!().find((x) => x.envelope.event_id === evt.id)!;
    expect(t.body!.body_status).toBe('redacted');
    expect(t.link!.link_status).toBe('redacted');
  });
});

/* ================================ 内存端 ================================ */

describe('D3a-4-3 MemoryStorage.markCommandErased 墓碑契约', () => {
  it('两条重放路径拒绝；内部墓碑仅三字段、正常台账删除', () => {
    const m = new MemoryStorage();

    const keyA = 'mem-erase-append';
    const fpA = checksumOf({ marker: 'mem-fp-a' });
    const objA = U(7001);
    const evt = LedgerEventSchema.parse(
      createEvent('created', objA, 'action', 'user', 'user', {
        object: {
          id: objA, type: 'action', title: '内存行动', status: 'active', content: 'c',
          created_at: NOW, updated_at: NOW, source: 'user',
        },
      }),
    );
    evt.idempotency_key = keyA;
    m.appendEvent(evt, { command: 'CreateAction', fingerprint: fpA });

    const keyB = 'mem-erase-domain';
    const fpB = checksumOf({ marker: 'mem-fp-b' });
    m.commitDomain({
      command: 'CreateNote', idempotencyKey: keyB, fingerprint: fpB,
      upsertObjects: [note(U(7002))], appendEvents: [],
    });

    m.markCommandErased!(keyA, 'CreateAction');
    m.markCommandErased!(keyB, 'CreateNote');

    const replayObj = U(7003);
    const replayEvt = LedgerEventSchema.parse(
      createEvent('created', replayObj, 'action', 'user', 'user', {
        object: {
          id: replayObj, type: 'action', title: '内存重放', status: 'active', content: 'c',
          created_at: NOW, updated_at: NOW, source: 'user',
        },
      }),
    );
    replayEvt.idempotency_key = keyA;
    expectStorageCode(
      () => m.appendEvent(replayEvt, { command: 'CreateAction', fingerprint: fpA }),
      'ERR_CONTENT_ERASED',
    );
    expectStorageCode(
      () => m.commitDomain({ command: 'CreateNote', idempotencyKey: keyB, fingerprint: fpB }),
      'ERR_CONTENT_ERASED',
    );

    const internals = m as unknown as {
      commit: {
        erasedEntries(): Record<string, { command: string; tombstone_token: string; erased_at: string }>;
        idemEntries(): Record<string, unknown>;
      };
    };
    for (const key of [keyA, keyB]) {
      const tomb = internals.commit.erasedEntries()[key];
      expect(tomb).toBeTruthy();
      expect(Object.keys(tomb).sort()).toEqual(['command', 'erased_at', 'tombstone_token']);
      expect(internals.commit.idemEntries()[key]).toBeUndefined();
    }
  });
});
