/**
 * D3a-4-1 redaction 存储原语测试（设计 v0.2 §6、§10 验收 6-12）。
 * 覆盖：
 *  - JsonFileStorage triple_authoritative：changed 批次 generation+1 / seq+N、
 *    body_redacted 审计连续接尾、link-only 的 target_body_id=null / target_link_id=原 event_id；
 *  - 墓碑落盘字节断言：正文/正文哈希/关系字段从 bodies、links 文件消失，目标信封逐字节不变；
 *  - 失败回滚：篡改请求、乐观门过期、事务 IO 失败后同实例 + 销毁重建双零变化；
 *  - 全 no-op（already_redacted / target_omitted / nothing_to_redact、重放）：
 *    changed=false、不推进、目录零写入、tombstone_token 不变；
 *  - 非 triple 四态（inline_only / validated_shadow / activating / recovery）拒绝且零写入；
 *  - 生产 MemoryStorage 恒抛 ERR_LEDGER_STATE；仅测试可见 harness 与文件端同契约；
 *  - objects 闭包端到端（scope kind='objects' 经 lifecycle link 命中）。
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  readdirSync,
  statSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import { JsonFileStorage } from '../storage/json-file-storage';
import { MemoryStorage } from '../storage/memory-storage';
import { isStorageError, StorageError } from '../storage/errors';
import { createEvent, LedgerEventSchema, type LedgerEvent } from '../schema/events';
import { projectLegacyEvent, validateTripleConsistency } from '../schema/event-registry';
import {
  OmittedEventBodySchema,
  type EventBody,
  type EventLinkBody,
  type EventTriple,
  type MinimalEventEnvelope,
} from '../schema/event-layers';
import {
  planEventRedaction,
  buildRedactionChanges,
  REDACTION_SYSTEM_OBJECT_ID,
} from '../schema/event-redaction';
import {
  applyRedactionChanges,
  redactionReceiptBuckets,
  validateRedactionRequest,
  verifyRedactionRequestAgainstState,
} from '../storage/redaction-transaction';
import type { RedactionStorageRequest, RedactionReceipt } from '../storage/adapter';

const NOW = '2026-09-16T08:00:00.000Z';
const REDACTION_ID = '8b2a1c3d-4e5f-4a6b-9c8d-0e1f2a3b4c5d';
const U = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SENTINEL = '用户私人原话哨兵句-redaction-storage-不得复活-41';

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-d3a4-1-'));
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

/* --------------------------- triple 文件库夹具 --------------------------- */

function note(id: string) {
  return {
    id, type: 'note', title: 't-' + id, content: 'c', status: 'active',
    tags: [], confidence: null, context_refs: [],
    created_at: '2026-09-12T00:00:00.000Z', updated_at: '2026-09-12T00:00:00.000Z',
    source: 'user',
  } as never;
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
function buildTripleLib(dir: string): JsonFileStorage {
  buildShadowLib(dir);
  writeFullTupleMeta(dir);
  writeTripleHeader(dir, 2);
  unlinkSync(join(dir, 'event-ledger.json'));
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
  return s;
}
function buildActivatingLib(dir: string): JsonFileStorage {
  buildShadowLib(dir);
  writeFileSync(
    join(dir, 'activation-journal.json'),
    wrapJournal({ phase: 'prepared', activation_id: 'act-1' }),
    'utf-8',
  );
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('activating');
  return s;
}
function buildRecoveryLib(dir: string): JsonFileStorage {
  buildShadowLib(dir);
  const p = join(dir, 'storage-meta.json');
  const f = JSON.parse(readFileSync(p, 'utf-8'));
  f.data.ledger_mode = 'triple_authoritative'; // 故意不补全激活元组
  writeFileSync(p, JSON.stringify(f, null, 2), 'utf-8');
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('recovery_required');
  return s;
}

/* ------------------------------ 事件夹具 ------------------------------ */

const OBJ_ACTION = U(101);
const OBJ_COMMITMENT = U(102);
const OBJ_NOTE = U(103);
const OBJ_OMITTED = U(110);

let evCounter = 0;
function ev(
  type: Parameters<typeof createEvent>[0],
  objectType: Parameters<typeof createEvent>[2],
  objectId: string,
  payload: Record<string, unknown>,
  extra: {
    actor?: 'user' | 'ai' | 'system';
    source?: 'user' | 'ai-proposal' | 'ai-inference' | 'system' | 'tool';
  } = {},
): LedgerEvent {
  const e = createEvent(
    type,
    objectId,
    objectType,
    extra.actor ?? 'user',
    extra.source ?? 'user',
    payload,
  );
  e.timestamp = NOW;
  e.id = U(9000 + evCounter++);
  return e;
}
function formal(e: LedgerEvent, seq: number): EventTriple {
  return projectLegacyEvent(e, { ledgerSeq: seq, auditToken: U(7000 + seq), bodyId: U(8000 + seq) });
}

interface SeededIds {
  action: string;
  commitment: string;
  noteArchived: string;
  exported: string;
  omitted: string;
}

/** 在 triple 库上原生注入含 SENTINEL 的成长事件 + linkless 审计 + omitted 占位 */
function seedFixture(storage: JsonFileStorage): { ids: SeededIds; triples: EventTriple[] } {
  const start = storage.getLedgerHead!().next_event_seq;
  const triples: EventTriple[] = [];
  const createdAction = formal(
    ev('created', 'action', OBJ_ACTION, {
      object: { id: OBJ_ACTION, type: 'action', title: '晨跑', status: 'active', content: SENTINEL },
    }),
    start,
  );
  const updatedCommitment = formal(
    ev('updated', 'commitment', OBJ_COMMITMENT, {
      before: { content: '旧承诺' },
      after: { content: '新承诺' },
      changed_fields: ['content'],
    }),
    start + 1,
  );
  const archivedNote = formal(
    ev('archived', 'note', OBJ_NOTE, { previous_status: 'active' }),
    start + 2,
  );
  const exportedEv = formal(
    ev(
      'exported',
      'document',
      REDACTION_SYSTEM_OBJECT_ID,
      { object_count: 1, workspace_record_count: 0, governance_record_count: 0, event_count: 1, format: 'json' },
      { actor: 'system', source: 'system' },
    ),
    start + 3,
  );
  const omittedBase = formal(
    ev('updated', 'action', OBJ_OMITTED, {
      before: { title: 'a' }, after: { title: 'b' }, changed_fields: ['title'],
    }),
    start + 4,
  );
  const omittedTriple: EventTriple = {
    envelope: omittedBase.envelope,
    link: omittedBase.link,
    body: OmittedEventBodySchema.parse({
      body_id: U(8000 + start + 4),
      event_id: omittedBase.envelope.event_id,
      source_schema_version: omittedBase.body!.source_schema_version,
      created_at: omittedBase.envelope.occurred_at,
      body_status: 'omitted_by_export',
      payload: null,
      content_sha256: null,
      omitted_by: 'portable_export',
    }),
  };
  triples.push(createdAction, updatedCommitment, archivedNote, exportedEv, omittedTriple);
  storage.appendTriplesNative!(triples);
  return {
    ids: {
      action: createdAction.envelope.event_id,
      commitment: updatedCommitment.envelope.event_id,
      noteArchived: archivedNote.envelope.event_id,
      exported: exportedEv.envelope.event_id,
      omitted: omittedTriple.envelope.event_id,
    },
    triples,
  };
}

let randCounter = 0;
const deterministicRandom = (): string => U(6000 + randCounter++);

function planAndBuild(storage: JsonFileStorage, scope: Parameters<typeof planEventRedaction>[0]['scope']) {
  const triples = storage.getEventTriples!();
  const plan = planEventRedaction({ triples, scope, redaction_id: REDACTION_ID });
  const changes = buildRedactionChanges(plan, triples, { now: NOW, randomUuid: deterministicRandom });
  const head = storage.getLedgerHead!();
  const req: RedactionStorageRequest = {
    redaction_id: plan.redaction_id,
    targets: plan.targets,
    replacements: changes.replacements,
    audit_triples: changes.audit_triples,
    expected: { generation: head.generation, next_event_seq: head.next_event_seq },
    now: NOW,
  };
  return { plan, changes, req, triples, head };
}

/* ------------------------------ 目录快照 ------------------------------ */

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

function readJsonFile<T>(dir: string, name: string): T {
  return JSON.parse(readFileSync(join(dir, name), 'utf-8')) as T;
}

/* ================================ 测试 ================================ */

describe('D3a-4-1 JsonFileStorage.redactEventTriples（triple_authoritative）', () => {
  it('changed 批次：body+link 与 link-only 墓碑落盘、审计连续接尾、generation+1/seq+N、重启闭合', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const { ids } = seedFixture(s);
    const headBefore = s.getLedgerHead!();
    const actionBodySha = s
      .getEventTriples!()
      .find((t) => t.envelope.event_id === ids.action)!.body!;
    expect(actionBodySha.body_status).toBe('present');
    const actionSha = (actionBodySha as { content_sha256: string }).content_sha256;
    const envelopeBefore = JSON.stringify(
      s.getEventTriples!().find((t) => t.envelope.event_id === ids.action)!.envelope,
    );

    const { req } = planAndBuild(s, { kind: 'events', event_ids: [ids.action, ids.noteArchived] });
    const receipt = s.redactEventTriples!(req);

    // 回执
    expect(receipt.changed).toBe(true);
    expect(receipt.redacted_event_ids).toEqual([ids.action, ids.noteArchived]);
    expect(receipt.audit_event_ids).toHaveLength(2);
    expect(receipt.audit_event_seqs).toEqual([
      headBefore.next_event_seq,
      headBefore.next_event_seq + 1,
    ]);
    expect(receipt.head_before).toEqual({
      generation: headBefore.generation,
      next_event_seq: headBefore.next_event_seq,
    });
    expect(receipt.head_after).toEqual({
      generation: headBefore.generation + 1,
      next_event_seq: headBefore.next_event_seq + 2,
    });
    expect(receipt.legacy_archive_still_contains).toBe(true);
    expect([
      ...receipt.already_redacted,
      ...receipt.target_omitted,
      ...receipt.nothing_to_redact,
    ]).toEqual([]);

    // 内存态：审计信封形状
    const after = s.getEventTriples!();
    expect(after).toHaveLength(headBefore.next_event_seq + 2);
    const audits = after.slice(-2);
    for (const t of audits) {
      expect(t.envelope.event_type_family).toBe('audit');
      expect(t.envelope.event_type_envelope_safe).toBe('body_redacted');
      expect(t.envelope.has_link_body).toBe(true);
      expect(t.envelope.has_content_body).toBe(false);
      expect(t.body).toBeNull();
      expect(t.link!.link_kind).toBe('redaction');
      expect(t.link!.link_status).toBe('present');
    }
    const auditLinks = audits.map((t) => t.link as never as {
      target_body_id: string | null;
      target_link_id: string | null;
    });
    // 与目标同序：action(body+link) → note(link-only)
    expect(auditLinks[0].target_link_id).toBe(ids.action);
    expect(auditLinks[0].target_body_id).toBe(U(8000 + 1)); // action 在 seq1
    expect(auditLinks[1].target_link_id).toBe(ids.noteArchived);
    expect(auditLinks[1].target_body_id).toBeNull(); // link-only

    // 墓碑内存态
    const actionTriple = after.find((t) => t.envelope.event_id === ids.action)!;
    expect(actionTriple.body!.body_status).toBe('redacted');
    expect((actionTriple.body as { payload: unknown }).payload).toBeNull();
    expect((actionTriple.body as { content_sha256: unknown }).content_sha256).toBeNull();
    expect((actionTriple.body as { body_id: string }).body_id).toBe(U(8000 + 1));
    expect(actionTriple.link!.link_status).toBe('redacted');
    expect((actionTriple.link as { object_id?: unknown }).object_id).toBeUndefined();
    const noteTriple = after.find((t) => t.envelope.event_id === ids.noteArchived)!;
    expect(noteTriple.body).toBeNull();
    expect(noteTriple.link!.link_status).toBe('redacted');

    // 三层一致性全过
    for (const t of after) validateTripleConsistency(t);

    // 磁盘字节断言
    const bodiesRaw = readFileSync(join(dir, 'event-bodies.json'), 'utf-8');
    const linksRaw = readFileSync(join(dir, 'event-links.json'), 'utf-8');
    const envelopesRaw = readFileSync(join(dir, 'event-envelopes.json'), 'utf-8');
    expect(bodiesRaw).not.toContain(SENTINEL);
    expect(bodiesRaw).not.toContain(actionSha);
    expect(linksRaw).not.toContain(SENTINEL);
    expect(linksRaw).not.toContain(OBJ_ACTION);
    expect(linksRaw).not.toContain(OBJ_NOTE);
    expect(envelopesRaw).not.toContain(SENTINEL);
    // 目标信封逐字节不变
    const envelopeAfterDisk = JSON.stringify(
      (readJsonFile<{ data: { event_id: string }[] }>(dir, 'event-envelopes.json')).data.find(
        (e) => e.event_id === ids.action,
      ),
    );
    expect(envelopeAfterDisk).toBe(envelopeBefore);
    // link-only 墓碑关联体只剩最小字段
    const linksOnDisk = readJsonFile<{ data: Record<string, Record<string, unknown>> }>(dir, 'event-links.json');
    const noteLink = linksOnDisk.data[ids.noteArchived];
    expect(noteLink.link_status).toBe('redacted');
    expect(noteLink.object_id).toBeUndefined();
    expect(noteLink.idempotency_key).toBeUndefined();
    expect(noteLink.tombstone_token).toBeTruthy();
    // 不复活内联桶、txn 已收敛
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);
    const txnDir = join(dir, 'txn');
    if (existsSync(txnDir)) expect(readdirSync(txnDir)).toHaveLength(0);

    // 重启闭合
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    const head2 = s2.getLedgerHead!();
    expect(head2.generation).toBe(headBefore.generation + 1);
    expect(head2.next_event_seq).toBe(headBefore.next_event_seq + 2);
    const restarted = s2.getEventTriples!();
    for (const t of restarted) validateTripleConsistency(t);
    expect(readFileSync(join(dir, 'event-bodies.json'), 'utf-8')).not.toContain(SENTINEL);
    expect(restarted.find((t) => t.envelope.event_id === ids.action)!.body!.body_status).toBe('redacted');
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);
  });

  it('objects 闭包：scope=objects 经 lifecycle link 命中目标并完成 body+link 擦除', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const { ids } = seedFixture(s);
    const headBefore = s.getLedgerHead!();
    const { req } = planAndBuild(s, { kind: 'objects', object_ids: [OBJ_ACTION] });
    const receipt = s.redactEventTriples!(req);
    expect(receipt.changed).toBe(true);
    expect(receipt.redacted_event_ids).toEqual([ids.action]);
    expect(receipt.head_after.next_event_seq).toBe(headBefore.next_event_seq + 1);
    const t = s.getEventTriples!().find((x) => x.envelope.event_id === ids.action)!;
    expect(t.body!.body_status).toBe('redacted');
    expect(t.link!.link_status).toBe('redacted');
    // 同对象的其他事件（无）不误伤；commitment 原样 present
    const c = s.getEventTriples!().find((x) => x.envelope.event_id === ids.commitment)!;
    expect(c.body!.body_status).toBe('present');
  });

  it('全 no-op（omitted + linkless）：changed=false、generation/seq 不推进、目录零写入', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const { ids } = seedFixture(s);
    const headBefore = s.getLedgerHead!();
    const snap = hashDir(dir);

    const { req } = planAndBuild(s, { kind: 'events', event_ids: [ids.omitted, ids.exported] });
    const receipt = s.redactEventTriples!(req);

    expect(receipt.changed).toBe(false);
    expect(receipt.redacted_event_ids).toEqual([]);
    expect(receipt.audit_event_ids).toEqual([]);
    expect(receipt.audit_event_seqs).toEqual([]);
    expect(receipt.target_omitted).toEqual([ids.omitted]);
    expect(receipt.nothing_to_redact).toEqual([ids.exported]);
    expect(receipt.head_after).toEqual(receipt.head_before);
    expect(receipt.head_after).toEqual({
      generation: headBefore.generation,
      next_event_seq: headBefore.next_event_seq,
    });
    expectSameSnapshot(snap, hashDir(dir));
    expect(s.getLedgerHead!()).toEqual(headBefore);
  });

  it('重放：首次 changed 后再次规划同目标 → already_redacted no-op，tombstone_token 不变、零写入', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const { ids } = seedFixture(s);
    const { req: req1 } = planAndBuild(s, { kind: 'events', event_ids: [ids.action] });
    const r1 = s.redactEventTriples!(req1);
    expect(r1.changed).toBe(true);
    const linksDisk = readJsonFile<{ data: Record<string, { tombstone_token?: string }> }>(
      dir,
      'event-links.json',
    );
    const tombstone1 = linksDisk.data[ids.action].tombstone_token;
    const snap = hashDir(dir);
    const headAfter1 = s.getLedgerHead!();

    // 基于当前（已擦除）三层重新规划
    const { req: req2 } = planAndBuild(s, { kind: 'events', event_ids: [ids.action] });
    const r2 = s.redactEventTriples!(req2);
    expect(r2.changed).toBe(false);
    expect(r2.already_redacted).toEqual([ids.action]);
    expect(r2.audit_event_ids).toHaveLength(0);
    expect(s.getLedgerHead!()).toEqual(headAfter1);
    expectSameSnapshot(snap, hashDir(dir));
    const linksDisk2 = readJsonFile<{ data: Record<string, { tombstone_token?: string }> }>(
      dir,
      'event-links.json',
    );
    expect(linksDisk2.data[ids.action].tombstone_token).toBe(tombstone1);
    // 审计信封只有第一条
    const audits = s
      .getEventTriples!()
      .filter((t) => t.envelope.event_type_envelope_safe === 'body_redacted');
    expect(audits).toHaveLength(1);
  });

  it('篡改第二个目标的墓碑形状：整批拒绝，同实例与重启后状态/字节零变化', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const { ids } = seedFixture(s);
    const headBefore = s.getLedgerHead!();
    const { req } = planAndBuild(s, { kind: 'events', event_ids: [ids.action, ids.noteArchived] });
    // 篡改 link-only 目标的关联体墓碑 event_type（Schema 合法但与现状不符 → 语义校验拒绝）
    const tamperedLink = req.replacements.links.find((l) => l.event_id === ids.noteArchived)!;
    (tamperedLink as { event_type: string }).event_type = 'updated';

    expectStorageCode(() => s.redactEventTriples!(req), 'ERR_EVENT_CORRUPT');

    // 同实例：head 不推进、正文仍在
    expect(s.getLedgerHead!()).toEqual(headBefore);
    const t = s.getEventTriples!().find((x) => x.envelope.event_id === ids.action)!;
    expect(t.body!.body_status).toBe('present');
    expect(readFileSync(join(dir, 'event-bodies.json'), 'utf-8')).toContain(SENTINEL);
    // 重启：磁盘零变化
    const s2 = new JsonFileStorage(dir);
    expect(s2.getLedgerHead!()).toEqual(headBefore);
    const t2 = s2.getEventTriples!().find((x) => x.envelope.event_id === ids.action)!;
    expect(t2.body!.body_status).toBe('present');
    expect(readFileSync(join(dir, 'event-bodies.json'), 'utf-8')).toContain(SENTINEL);
  });

  it('乐观门过期：ERR_VERSION_CONFLICT，目录零写入，存储仍可继续服务', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const { ids } = seedFixture(s);
    const headBefore = s.getLedgerHead!();
    const { req } = planAndBuild(s, { kind: 'events', event_ids: [ids.action] });
    const staleReq: RedactionStorageRequest = {
      ...req,
      expected: { generation: headBefore.generation - 1, next_event_seq: headBefore.next_event_seq },
    };
    const snap = hashDir(dir);
    expectStorageCode(() => s.redactEventTriples!(staleReq), 'ERR_VERSION_CONFLICT');
    expectSameSnapshot(snap, hashDir(dir));
    expect(s.getLedgerHead!()).toEqual(headBefore);
    // 正确基线仍可成功
    const good = s.redactEventTriples!(req);
    expect(good.changed).toBe(true);
  });

  it('事务 IO 失败：commitBuckets 抛错后同实例内存与磁盘都回到提交前，重启一致', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const { ids } = seedFixture(s);
    const headBefore = s.getLedgerHead!();
    const { req } = planAndBuild(s, { kind: 'events', event_ids: [ids.action, ids.commitment] });
    const snap = hashDir(dir);

    const txn = (s as unknown as { txn: { run: () => never } }).txn;
    const original = txn.run.bind(txn);
    txn.run = () => {
      throw new StorageError('ERR_WRITE_FAILED', 'injected redaction io failure');
    };
    try {
      expectStorageCode(() => s.redactEventTriples!(req), 'ERR_WRITE_FAILED');
    } finally {
      txn.run = original;
    }

    // 同实例零污染
    expect(s.getLedgerHead!()).toEqual(headBefore);
    const t = s.getEventTriples!().find((x) => x.envelope.event_id === ids.action)!;
    expect(t.body!.body_status).toBe('present');
    expect(readFileSync(join(dir, 'event-bodies.json'), 'utf-8')).toContain(SENTINEL);
    expectSameSnapshot(snap, hashDir(dir));
    // 重启一致且恢复后可正常提交
    const s2 = new JsonFileStorage(dir);
    expect(s2.getLedgerHead!()).toEqual(headBefore);
    const t2 = s2.getEventTriples!().find((x) => x.envelope.event_id === ids.action)!;
    expect(t2.body!.body_status).toBe('present');
  });

  it('非 triple 四态一律 ERR_LEDGER_STATE 且目录零写入', () => {
    const dummyReq: RedactionStorageRequest = {
      redaction_id: REDACTION_ID,
      targets: [],
      replacements: { bodies: [], links: [] },
      audit_triples: [],
      expected: { generation: 0, next_event_seq: 0 },
      now: NOW,
    };
    // inline_only
    {
      const dir = newDir();
      const s = new JsonFileStorage(dir);
      expect(s.recognizeLedgerMode!().mode).toBe('inline_only');
      const snap = hashDir(dir);
      expectStorageCode(() => s.redactEventTriples!(dummyReq), 'ERR_LEDGER_STATE');
      expectSameSnapshot(snap, hashDir(dir));
    }
    // inline_with_validated_shadow
    {
      const dir = newDir();
      buildShadowLib(dir);
      const s = new JsonFileStorage(dir);
      expect(s.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');
      const snap = hashDir(dir);
      expectStorageCode(() => s.redactEventTriples!(dummyReq), 'ERR_LEDGER_STATE');
      expectSameSnapshot(snap, hashDir(dir));
    }
    // activating
    {
      const dir = newDir();
      const s = buildActivatingLib(dir);
      const snap = hashDir(dir);
      expectStorageCode(() => s.redactEventTriples!(dummyReq), 'ERR_LEDGER_STATE');
      expectSameSnapshot(snap, hashDir(dir));
    }
    // recovery_required
    {
      const dir = newDir();
      const s = buildRecoveryLib(dir);
      const snap = hashDir(dir);
      expectStorageCode(() => s.redactEventTriples!(dummyReq), 'ERR_LEDGER_STATE');
      expectSameSnapshot(snap, hashDir(dir));
    }
  });
});

describe('D3a-4-1 平台门与测试替身', () => {
  it('生产 MemoryStorage.redactEventTriples 恒抛 ERR_LEDGER_STATE（无测试开关）', () => {
    const m = new MemoryStorage();
    const req: RedactionStorageRequest = {
      redaction_id: REDACTION_ID,
      targets: [],
      replacements: { bodies: [], links: [] },
      audit_triples: [],
      expected: { generation: 0, next_event_seq: 0 },
      now: NOW,
    };
    expectStorageCode(() => m.redactEventTriples!(req), 'ERR_LEDGER_STATE');
  });

  /**
   * 仅测试可见的 redaction 事务模型替身（设计 v0.2 §2.3：生产 MemoryStorage 永不 triple，
   * 不在生产构造器加开关）。与文件端复用同一 applyRedactionChanges 纯变换，
   * 副本预检、成功才一次性交换、失败回滚，验证 generation/seq/no-op 同源语义。
   */
  class RedactionMemoryHarness {
    envelopes: MinimalEventEnvelope[] = [];
    links = new Map<string, EventLinkBody>();
    bodiesById = new Map<string, EventBody>();
    bodyEventIndex = new Map<string, string>();
    generation = 0;

    seed(triples: EventTriple[]): void {
      for (const t of triples) {
        this.envelopes.push(t.envelope);
        if (t.link) this.links.set(t.envelope.event_id, t.link);
        if (t.body) {
          this.bodiesById.set(t.body.body_id, t.body);
          this.bodyEventIndex.set(t.envelope.event_id, t.body.body_id);
        }
      }
      this.generation = 0;
    }

    get nextEventSeq(): number {
      return this.envelopes.reduce((m, e) => Math.max(m, e.ledger_seq + 1), 0);
    }

    redactEventTriples(req: RedactionStorageRequest): RedactionReceipt {
      const { changed } = validateRedactionRequest(req);
      const headBefore = { generation: this.generation, next_event_seq: this.nextEventSeq };
      const buckets = redactionReceiptBuckets(req.targets);
      if (
        req.expected.generation !== headBefore.generation ||
        req.expected.next_event_seq !== headBefore.next_event_seq
      ) {
        throw new StorageError('ERR_VERSION_CONFLICT', 'harness 乐观基线不匹配');
      }
      // 与文件端同一规划快照闸门（含 no-op 目标）
      verifyRedactionRequestAgainstState(
        {
          envelopes: this.envelopes,
          links: this.links,
          bodiesById: this.bodiesById,
          bodyEventIndex: this.bodyEventIndex,
          nextEventSeq: this.nextEventSeq,
        },
        req,
      );
      if (changed === 0) {
        return {
          redaction_id: req.redaction_id,
          changed: false,
          redacted_event_ids: [],
          already_redacted: buckets.already_redacted,
          target_omitted: buckets.target_omitted,
          nothing_to_redact: buckets.nothing_to_redact,
          audit_event_ids: [],
          audit_event_seqs: [],
          head_before: headBefore,
          head_after: headBefore,
          legacy_archive_still_contains: true,
        };
      }
      // 快照 → 纯变换 → 成功才交换；失败恢复
      const snap = {
        envelopes: [...this.envelopes],
        links: new Map(this.links),
        bodiesById: new Map(this.bodiesById),
        bodyEventIndex: new Map(this.bodyEventIndex),
        generation: this.generation,
      };
      try {
        const applied = applyRedactionChanges(
          {
            envelopes: this.envelopes,
            links: this.links,
            bodiesById: this.bodiesById,
            bodyEventIndex: this.bodyEventIndex,
            nextEventSeq: this.nextEventSeq,
          },
          req,
        );
        this.envelopes = applied.envelopes;
        this.links = applied.links;
        this.bodiesById = applied.bodiesById;
        this.bodyEventIndex = applied.bodyEventIndex;
        this.generation += 1;
        return {
          redaction_id: req.redaction_id,
          changed: true,
          redacted_event_ids: applied.redactedEventIds,
          already_redacted: buckets.already_redacted,
          target_omitted: buckets.target_omitted,
          nothing_to_redact: buckets.nothing_to_redact,
          audit_event_ids: applied.auditEventIds,
          audit_event_seqs: applied.auditEventSeqs,
          head_before: headBefore,
          head_after: { generation: this.generation, next_event_seq: applied.nextEventSeq },
          legacy_archive_still_contains: true,
        };
      } catch (e) {
        this.envelopes = snap.envelopes;
        this.links = snap.links;
        this.bodiesById = snap.bodiesById;
        this.bodyEventIndex = snap.bodyEventIndex;
        this.generation = snap.generation;
        throw e;
      }
    }
  }

  function harnessTriples(): EventTriple[] {
    return [
      formal(
        ev('created', 'action', OBJ_ACTION, {
          object: { id: OBJ_ACTION, type: 'action', title: '晨跑', status: 'active', content: SENTINEL },
        }),
        0,
      ),
      formal(ev('archived', 'note', OBJ_NOTE, { previous_status: 'active' }), 1),
    ];
  }

  function harnessPlan(h: RedactionMemoryHarness, eventIds: string[]) {
    const triples: EventTriple[] = h.envelopes.map((envelope) => ({
      envelope,
      link: h.links.get(envelope.event_id) ?? null,
      body: (() => {
        const bid = h.bodyEventIndex.get(envelope.event_id);
        return bid ? h.bodiesById.get(bid)! : null;
      })(),
    }));
    const plan = planEventRedaction({ triples, scope: { kind: 'events', event_ids: eventIds }, redaction_id: REDACTION_ID });
    const changes = buildRedactionChanges(plan, triples, { now: NOW, randomUuid: deterministicRandom });
    const req: RedactionStorageRequest = {
      redaction_id: plan.redaction_id,
      targets: plan.targets,
      replacements: changes.replacements,
      audit_triples: changes.audit_triples,
      expected: { generation: h.generation, next_event_seq: h.nextEventSeq },
      now: NOW,
    };
    return { req, triples };
  }

  it('测试 harness：changed generation+1/seq+N、重放 no-op、篡改失败回滚（与文件端同契约）', () => {
    const h = new RedactionMemoryHarness();
    h.seed(harnessTriples());
    const actionId = h.envelopes[0].event_id;
    const noteId = h.envelopes[1].event_id;

    const before = { generation: h.generation, seq: h.nextEventSeq };
    const { req } = harnessPlan(h, [actionId, noteId]);
    const r = h.redactEventTriples(req);
    expect(r.changed).toBe(true);
    expect(r.redacted_event_ids).toEqual([actionId, noteId]);
    expect(r.audit_event_seqs).toEqual([2, 3]);
    expect(h.generation).toBe(before.generation + 1);
    expect(h.nextEventSeq).toBe(before.seq + 2);
    for (const envelope of h.envelopes) {
      validateTripleConsistency({
        envelope,
        link: h.links.get(envelope.event_id) ?? null,
        body: (() => {
          const bid = h.bodyEventIndex.get(envelope.event_id);
          return bid ? h.bodiesById.get(bid)! : null;
        })(),
      });
    }

    // 重放 no-op
    const replay = harnessPlan(h, [actionId, noteId]);
    const r2 = h.redactEventTriples(replay.req);
    expect(r2.changed).toBe(false);
    expect(r2.already_redacted.sort()).toEqual([actionId, noteId].sort());
    expect(h.generation).toBe(before.generation + 1);
    expect(h.nextEventSeq).toBe(before.seq + 2);

    // 篡改失败回滚：新 harness，改第二个墓碑 event_type
    const h2 = new RedactionMemoryHarness();
    h2.seed(harnessTriples());
    const bad = harnessPlan(h2, [h2.envelopes[0].event_id, h2.envelopes[1].event_id]);
    const snapSerialized = JSON.stringify({
      e: h2.envelopes,
      l: [...h2.links.values()],
      b: [...h2.bodiesById.values()],
      g: h2.generation,
    });
    const targetLink = bad.req.replacements.links.find((l) => l.event_id === h2.envelopes[1].event_id)!;
    (targetLink as { event_type: string }).event_type = 'updated';
    expectStorageCode(() => h2.redactEventTriples(bad.req), 'ERR_EVENT_CORRUPT');
    expect(h2.generation).toBe(0);
    expect(h2.nextEventSeq).toBe(2);
    expect(
      JSON.stringify({
        e: h2.envelopes,
        l: [...h2.links.values()],
        b: [...h2.bodiesById.values()],
        g: h2.generation,
      }),
    ).toBe(snapSerialized);
  });

  /* ----------------- P0-1：存储端规划快照闸门（no-op/changed 共用） ----------------- */

  it('P0-1：伪造 no-op disposition（present 目标伪装 already_redacted）整批拒绝、零写入、重启不变', () => {
    const dir = newDir();
    const s = buildTripleLib(dir);
    const { ids } = seedFixture(s);
    const headBefore = s.getLedgerHead!();
    const countBefore = s.getEventTriples!().length;

    // present 的 action 目标 + 合法 changed 计划，再把它伪装成全 no-op 请求
    const built = planAndBuild(s, { kind: 'events', event_ids: [ids.action] });
    const forged: RedactionStorageRequest = {
      redaction_id: built.req.redaction_id,
      targets: [
        {
          ...structuredClone(built.req.targets[0]),
          disposition: 'already_redacted' as never,
          target_body_id: null,
          target_link_id: null,
        },
      ],
      replacements: { bodies: [], links: [] },
      audit_triples: [],
      expected: built.req.expected,
      now: NOW,
    };
    const snapshot = hashDir(dir);
    expectStorageCode(() => s.redactEventTriples!(forged), 'ERR_VERSION_CONFLICT');
    expectSameSnapshot(snapshot, hashDir(dir));
    const s2 = new JsonFileStorage(dir);
    expect(s2.getLedgerHead!()).toEqual(headBefore);
    expect(s2.getEventTriples!()).toHaveLength(countBefore);
    const action = s2.getEventTriples!().find((t) => t.envelope.event_id === ids.action)!;
    expect(action.body!.body_status).toBe('present');
    expect(action.link!.link_status).toBe('present');
    expect(JSON.stringify(action.body)).toContain(SENTINEL);
  });

  it('P0-1：三种 fingerprint 漂移、错误/空 target_link_id、重复目标全部整批拒绝且零写入', () => {
    const fp = (seed: string): string => 'sha256:' + createHash('sha256').update(seed).digest('hex');

    // 每个篡改维度独立建库，避免跨用例污染
    const runOne = (mutate: (req: RedactionStorageRequest) => void, code = 'ERR_VERSION_CONFLICT'): void => {
      const dir = newDir();
      const s = buildTripleLib(dir);
      const { ids } = seedFixture(s);
      const headBefore = s.getLedgerHead!();
      const countBefore = s.getEventTriples!().length;
      const built = planAndBuild(s, { kind: 'events', event_ids: [ids.action, ids.noteArchived] });
      const req = structuredClone(built.req);
      mutate(req);
      const snapshot = hashDir(dir);
      expectStorageCode(() => s.redactEventTriples!(req), code);
      expectSameSnapshot(snapshot, hashDir(dir));
      const s2 = new JsonFileStorage(dir);
      expect(s2.getLedgerHead!()).toEqual(headBefore);
      expect(s2.getEventTriples!()).toHaveLength(countBefore);
      const action = s2.getEventTriples!().find((t) => t.envelope.event_id === ids.action)!;
      expect(action.body!.body_status).toBe('present');
      expect(action.link!.link_status).toBe('present');
      expect(JSON.stringify(action.body)).toContain(SENTINEL);
    };

    runOne((req) => {
      req.targets[0].envelope_fingerprint = fp('tamper-envelope');
    });
    runOne((req) => {
      req.targets[0].link_fingerprint = fp('tamper-link');
    });
    runOne((req) => {
      req.targets[0].body_fingerprint = fp('tamper-body');
    });
    runOne((req) => {
      // body+link 目标的 target_link_id 必须严格等于其 event_id
      req.targets[0].target_link_id = U(9999);
    });
    runOne((req) => {
      req.targets[0].target_link_id = null;
    });
    runOne((req) => {
      // 重复 event_id 目标：请求自洽性校验阶段 ERR_PAYLOAD
      req.targets.push(structuredClone(req.targets[0]));
    }, 'ERR_PAYLOAD');
  });

  /* ----------------- P0-2：body_redacted 审计草稿生产者/时间绑定 ----------------- */

  it('P0-2：审计草稿 actor/source/family/safe 类型/时间/metadata/link 字段逐字段篡改均整批拒绝、零写入', () => {
    const tamperCases: Array<{
      name: string;
      tamper: (req: RedactionStorageRequest) => void;
    }> = [
      {
        name: 'envelope.actor_class=user',
        tamper: (req) => {
          (req.audit_triples[0].envelope as { actor_class: string }).actor_class = 'user';
        },
      },
      {
        name: 'envelope.source_class=ai',
        tamper: (req) => {
          (req.audit_triples[0].envelope as { source_class: string }).source_class = 'ai';
        },
      },
      {
        name: 'envelope.event_type_family=lifecycle',
        tamper: (req) => {
          (req.audit_triples[0].envelope as { event_type_family: string }).event_type_family =
            'lifecycle';
        },
      },
      {
        name: 'envelope.event_type_envelope_safe=exported',
        tamper: (req) => {
          (req.audit_triples[0].envelope as { event_type_envelope_safe: string }).event_type_envelope_safe =
            'exported';
        },
      },
      {
        name: 'envelope.occurred_at 漂移',
        tamper: (req) => {
          (req.audit_triples[0].envelope as { occurred_at: string }).occurred_at =
            '2026-09-16T09:00:00.000Z';
        },
      },
      {
        name: 'envelope.has_link_body=false',
        tamper: (req) => {
          (req.audit_triples[0].envelope as { has_link_body: boolean }).has_link_body = false;
        },
      },
      {
        name: 'envelope.has_content_body=true',
        tamper: (req) => {
          (req.audit_triples[0].envelope as { has_content_body: boolean }).has_content_body = true;
        },
      },
      {
        name: 'envelope.audit_metadata=null',
        tamper: (req) => {
          (req.audit_triples[0].envelope as { audit_metadata: unknown }).audit_metadata = null;
        },
      },
      {
        name: 'envelope.audit_metadata.metadata_kind=exported',
        tamper: (req) => {
          (req.audit_triples[0].envelope as { audit_metadata: unknown }).audit_metadata = {
            metadata_kind: 'export',
            format: 'json',
            object_count: 1,
            event_count: 1,
          };
        },
      },
      {
        name: 'link.event_type=created',
        tamper: (req) => {
          (req.audit_triples[0].link as { event_type: string }).event_type = 'created';
        },
      },
      {
        name: 'link.credential_alg_version 被塞值',
        tamper: (req) => {
          (req.audit_triples[0].link as { credential_alg_version: string | null }).credential_alg_version =
            'hmac-sha256-v1';
        },
      },
      {
        name: 'link.idempotency_key 被塞值',
        tamper: (req) => {
          (req.audit_triples[0].link as { idempotency_key: string | null }).idempotency_key =
            'forged-idempotency-key';
        },
      },
    ];

    for (const c of tamperCases) {
      const dir = newDir();
      const s = buildTripleLib(dir);
      const { ids } = seedFixture(s);
      const headBefore = s.getLedgerHead!();
      const countBefore = s.getEventTriples!().length;
      const built = planAndBuild(s, { kind: 'events', event_ids: [ids.action, ids.noteArchived] });
      const req = structuredClone(built.req);
      c.tamper(req);

      const snapshot = hashDir(dir);
      expectStorageCode(
        () => s.redactEventTriples!(req),
        'ERR_EVENT_CORRUPT',
      );
      expectSameSnapshot(snapshot, hashDir(dir));

      // 同实例仍可正常服务，且未被污染
      const headNow = s.getLedgerHead!();
      expect(headNow, c.name).toEqual(headBefore);

      // 销毁重建：零变化、正文仍 present
      const s2 = new JsonFileStorage(dir);
      expect(s2.getLedgerHead!(), c.name).toEqual(headBefore);
      expect(s2.getEventTriples!(), c.name).toHaveLength(countBefore);
      const action = s2.getEventTriples!().find((t) => t.envelope.event_id === ids.action)!;
      expect(action.body!.body_status, c.name).toBe('present');
      expect(action.link!.link_status, c.name).toBe('present');
      expect(JSON.stringify(action.body), c.name).toContain(SENTINEL);
    }
  });
});
