/**
 * D3a-4-2：redaction 后的导出/重导不复活、session/history 投影失效、权限静态守卫。
 *
 * 覆盖设计 v0.2 §10 验收：
 * - 13：redacted 后 portable/full_audit 导出均为墓碑，空 triple 库重导入不复活
 *   （含擦前 full_audit「复活攻击包」导入擦后库被整包拒绝、redacted→omitted 拒绝）；
 * - 14：redaction 后 session DTO、ObjectHistory rows、view-cache 不含被擦目标的
 *   正文/reason/changed_fields/哈希，redacted 行呈已擦除形状；
 * - 15（kernel 侧静态断言）：preload/main/kernel/web 适配器源码无 redaction 写通道，
 *   生产 MemoryStorage 恒抛；Browser 行为断言见
 *   apps/web/src/lib/__tests__/browser-d3a4-2-redaction-guard.test.ts。
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from 'fs';
import { fileURLToPath } from 'url';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { JsonFileStorage } from '../storage/json-file-storage';
import { MemoryStorage } from '../storage/memory-storage';
import { createEvent, LedgerEventSchema, type LedgerEvent } from '../schema/events';
import { projectLegacyEvent, validateTripleConsistency } from '../schema/event-registry';
import {
  OmittedEventBodySchema,
  type EventTriple,
  type RedactionEventLink,
} from '../schema/event-layers';
import {
  planEventRedaction,
  buildRedactionChanges,
  REDACTION_SYSTEM_OBJECT_ID,
} from '../schema/event-redaction';
import type { RedactionStorageRequest } from '../storage/adapter';
import { Kernel } from '../kernel';

const NOW = '2026-09-16T08:00:00.000Z';
const REDACTION_ID = '8b2a1c3d-4e5f-4a6b-9c8d-0e1f2a3b4c5d';
const U = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SENTINEL = '用户私人原话哨兵句-redaction-export-不得复活-42';

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-d3a4-2-'));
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
    expect((e as { code?: string }).code === code, (e as Error)?.message).toBe(true);
    return;
  }
  throw new Error(`expected StorageError ${code}, but no throw`);
}

/* --------------------------- triple 文件库夹具 --------------------------- */

function note(id: string, content = 'c') {
  return {
    id, type: 'note', title: 't-' + id, content, status: 'active',
    tags: [], confidence: null, context_refs: [],
    created_at: '2026-09-12T00:00:00.000Z', updated_at: '2026-09-12T00:00:00.000Z',
    source: 'user',
  } as never;
}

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
function switchToTriple(dir: string): JsonFileStorage {
  writeFullTupleMeta(dir);
  writeTripleHeader(dir, 2);
  unlinkSync(join(dir, 'event-ledger.json'));
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
  return s;
}
/** 内容完整的 triple_authoritative 文件库（含 shadow 期 note + archived） */
function buildTripleLib(dir: string): JsonFileStorage {
  buildShadowLib(dir);
  return switchToTriple(dir);
}
/** 空 triple_authoritative 文件库（用于导入目标） */
function buildEmptyTripleLib(dir: string): JsonFileStorage {
  const s0 = new JsonFileStorage(dir);
  s0.flush();
  expect(existsSync(join(dir, 'event-envelopes.json'))).toBe(true);
  expect(existsSync(join(dir, 'storage-meta.json'))).toBe(true);
  return switchToTriple(dir);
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
function seedFixture(storage: JsonFileStorage): SeededIds {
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
      reason: SENTINEL,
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
    action: createdAction.envelope.event_id,
    commitment: updatedCommitment.envelope.event_id,
    noteArchived: archivedNote.envelope.event_id,
    exported: exportedEv.envelope.event_id,
    omitted: omittedTriple.envelope.event_id,
  };
}

let randCounter = 0;
const deterministicRandom = (): string => U(6000 + randCounter++);

function planRedaction(storage: JsonFileStorage, eventIds: string[]) {
  const triples = storage.getEventTriples!();
  const plan = planEventRedaction({
    triples,
    scope: { kind: 'events', event_ids: eventIds },
    redaction_id: REDACTION_ID,
  });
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
  return { req, plan };
}
function redact(storage: JsonFileStorage, eventIds: string[]) {
  const { req } = planRedaction(storage, eventIds);
  return storage.redactEventTriples!(req);
}

interface SourceLib {
  dir: string;
  storage: JsonFileStorage;
  ids: SeededIds;
}
/** 造一份含 SENTINEL 事件正文、SENTINEL 对象当前态的 triple 源库 */
function buildSourceLib(dir: string): SourceLib {
  const s = buildTripleLib(dir);
  // 对象当前态也含 SENTINEL：对象擦除属 D3b，本片断言只针对 event_triples
  s.commitDomain({ command: 'CreateNote', upsertObjects: [note(OBJ_NOTE, SENTINEL)], appendEvents: [] });
  const ids = seedFixture(s);
  return { dir, storage: s, ids };
}

type ExportPackage = ReturnType<Kernel['exportAll']>;
/** v4 包 event_triples 在类型上可选；测试包必然存在，取出并断言 */
function triplesOf(p: ExportPackage): NonNullable<ExportPackage['event_triples']> {
  if (!p.event_triples) throw new Error('导出包缺少 event_triples');
  return p.event_triples;
}

/* ================================ 测试 ================================ */

describe('D3a-4-2 验收13：redaction 后导出只含墓碑、重导不复活', () => {
  it('portable/full_audit 导出为 redacted 墓碑（无正文/哈希/关系），审计事件在包内，对象当前态边界显式', () => {
    const dir = newDir();
    const src = buildSourceLib(dir);

    // 擦前 full_audit：确实携带 present 正文（留作后面的复活攻击包）
    const preFull = new Kernel({ storage: src.storage }).exportAll({ mode: 'full_audit' });
    expect(JSON.stringify(triplesOf(preFull))).toContain(SENTINEL);

    const receipt = redact(src.storage, [src.ids.action, src.ids.commitment, src.ids.noteArchived]);
    expect(receipt.changed).toBe(true);
    expect(receipt.redacted_event_ids.slice().sort()).toEqual(
      [src.ids.action, src.ids.commitment, src.ids.noteArchived].sort(),
    );
    expect(receipt.audit_event_ids.length).toBe(3);
    expect(receipt.legacy_archive_still_contains).toBe(true);

    const postPortable = new Kernel({ storage: src.storage }).exportAll({ mode: 'portable' });
    const postFull = new Kernel({ storage: src.storage }).exportAll({ mode: 'full_audit' });

    for (const pkg of [postPortable, postFull]) {
      const json = JSON.stringify(triplesOf(pkg));
      // 任何档位都不得再带出被擦正文或正文哈希
      expect(json).not.toContain(SENTINEL);
      expect(json).not.toContain('"content_sha256":"sha256:');
    }
    // portable 不携带任何 present 内容体（redacted/omitted 墓碑必须携带）
    expect(triplesOf(postPortable).bodies.every((b) => b.body_status !== 'present')).toBe(true);

    const liveById = new Map(src.storage.getEventTriples().map((t) => [t.envelope.event_id, t]));
    for (const id of [src.ids.action, src.ids.commitment, src.ids.noteArchived]) {
      // 关联体：RedactedEventLink 形状，无任何关系字段
      for (const pkg of [postPortable, postFull] as ExportPackage[]) {
        const link = triplesOf(pkg).links.find((l) => l.event_id === id)!;
        expect(link.link_status).toBe('redacted');
        expect('object_id' in link).toBe(false);
        expect('proposal_id' in link).toBe(false);
        expect('thread_id' in link).toBe(false);
        expect('idempotency_key' in link).toBe(false);
        expect('tombstone_token' in link).toBe(true);
        // 永久信封逐字节未改
        expect(triplesOf(pkg).envelopes.find((e) => e.event_id === id)).toEqual(
          liveById.get(id)!.envelope,
        );
      }
    }
    // body+link 目标：redacted 内容体墓碑（portable 也必须携带，不得变 omitted）
    for (const id of [src.ids.action, src.ids.commitment]) {
      for (const pkg of [postPortable, postFull] as ExportPackage[]) {
        const body = triplesOf(pkg).bodies.find((b) => b.event_id === id)!;
        expect(body.body_status).toBe('redacted');
        if (body.body_status !== 'redacted') throw new Error('期望 redacted 内容体');
        expect(body.payload).toBeNull();
        expect(body.content_sha256).toBeNull();
        expect(body.redacted_at).toBeTruthy();
      }
    }
    // link-only 目标（archived 无正文）：包内不存在其内容体
    expect(
      triplesOf(postPortable).bodies.some((b) => b.event_id === src.ids.noteArchived),
    ).toBe(false);
    expect(
      triplesOf(postFull).bodies.some((b) => b.event_id === src.ids.noteArchived),
    ).toBe(false);
    // omitted 占位仍为 omitted（两态不互转，portable 必须携带）
    expect(
      triplesOf(postPortable).bodies.find((b) => b.event_id === src.ids.omitted)!.body_status,
    ).toBe('omitted_by_export');

    // 审计事件：每目标一条 body_redacted，有 link 无 body，system/system，seq 不进包内断言
    const auditEnvs = triplesOf(postPortable).envelopes.filter(
      (e) => e.event_type_envelope_safe === 'body_redacted',
    );
    expect(auditEnvs.length).toBe(3);
    for (const env of auditEnvs) {
      expect(env.event_type_family).toBe('audit');
      expect(env.actor_class).toBe('system');
      expect(env.source_class).toBe('system');
      expect(env.has_link_body).toBe(true);
      expect(env.has_content_body).toBe(false);
    }
    const auditLinks = triplesOf(postPortable).links.filter(
      (l): l is RedactionEventLink => l.link_kind === 'redaction',
    );
    expect(auditLinks.length).toBe(3);
    // target_link_id 冻结为被擦关联体所属原事件 event_id
    const byTarget = (id: string) => auditLinks.find((l) => l.target_link_id === id)!;
    const redactedBodyId = (id: string) =>
      triplesOf(postPortable).bodies.find((b) => b.event_id === id)!.body_id;
    expect(byTarget(src.ids.action).target_body_id).toBe(redactedBodyId(src.ids.action));
    expect(byTarget(src.ids.commitment).target_body_id).toBe(redactedBodyId(src.ids.commitment));
    // link-only 目标：target_body_id=null
    const noteAudit = byTarget(src.ids.noteArchived);
    expect(noteAudit.target_body_id).toBeNull();
    expect(noteAudit.target_link_id).toBe(src.ids.noteArchived);
    // 审计事件无内容体
    expect(
      triplesOf(postPortable).bodies.some((b) => auditEnvs.some((e) => e.event_id === b.event_id)),
    ).toBe(false);

    // 边界显式记录：对象当前态擦除属 D3b，本档导出 growth_records 仍含 SENTINEL
    expect(JSON.stringify(postPortable.growth_records)).toContain(SENTINEL);
    expect(JSON.stringify(triplesOf(postPortable))).not.toContain(SENTINEL);
  });

  it('portable 墓碑往返：导入空 triple 库→销毁重建仍 redacted（不与 omitted 混淆），三层闭合', () => {
    const srcDir = newDir();
    const src = buildSourceLib(srcDir);
    new Kernel({ storage: src.storage }).exportAll({ mode: 'full_audit' });
    redact(src.storage, [src.ids.action, src.ids.commitment, src.ids.noteArchived]);
    const postPortable = new Kernel({ storage: src.storage }).exportAll({ mode: 'portable' });

    const targetDir = newDir();
    const target = buildEmptyTripleLib(targetDir);
    const summary = new Kernel({ storage: target }).importFromExport(postPortable);
    expect(summary.event_parse_failures).toBe(0);

    // 销毁适配器重建（硬验收：不能只验证同一实例）
    const restarted = new JsonFileStorage(targetDir);
    expect(restarted.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    const triples = restarted.getEventTriples();
    for (const t of triples) validateTripleConsistency(t);
    for (const id of [src.ids.action, src.ids.commitment]) {
      const tr = triples.find((t) => t.envelope.event_id === id)!;
      expect(tr.body!.body_status).toBe('redacted');
      expect(tr.link!.link_status).toBe('redacted');
    }
    // link-only 目标：无内容体，关联体为 redacted
    const noteTr = triples.find((t) => t.envelope.event_id === src.ids.noteArchived)!;
    expect(noteTr.body).toBeNull();
    expect(noteTr.link!.link_status).toBe('redacted');
    // omitted 往返后仍为 omitted，redacted 墓碑没有被 portable 改写成占位
    const omitted = triples.find((t) => t.envelope.event_id === src.ids.omitted)!;
    expect(omitted.body!.body_status).toBe('omitted_by_export');
    // 审计事件一并迁入
    expect(
      triples.filter((t) => t.envelope.event_type_envelope_safe === 'body_redacted').length,
    ).toBe(3);
    // 三层文件字节级无正文残留（对象文件 raw-materials 不在本断言范围）
    for (const name of ['event-bodies.json', 'event-links.json', 'event-envelopes.json']) {
      expect(readFileSync(join(targetDir, name), 'utf-8')).not.toContain(SENTINEL);
    }
    expect(existsSync(join(targetDir, 'event-ledger.json'))).toBe(false);
  });

  it('full_audit 墓碑往返同样保持 redacted，不借完整审计档复活正文', () => {
    const srcDir = newDir();
    const src = buildSourceLib(srcDir);
    new Kernel({ storage: src.storage }).exportAll({ mode: 'full_audit' });
    redact(src.storage, [src.ids.action, src.ids.commitment, src.ids.noteArchived]);
    const postFull = new Kernel({ storage: src.storage }).exportAll({ mode: 'full_audit' });

    const targetDir = newDir();
    const target = buildEmptyTripleLib(targetDir);
    new Kernel({ storage: target }).importFromExport(postFull);

    const restarted = new JsonFileStorage(targetDir);
    const triples = restarted.getEventTriples();
    for (const id of [src.ids.action, src.ids.commitment]) {
      const tr = triples.find((t) => t.envelope.event_id === id)!;
      expect(tr.body!.body_status).toBe('redacted');
      expect(tr.body!.payload).toBeNull();
      expect(tr.link!.link_status).toBe('redacted');
    }
    const noteTr = triples.find((t) => t.envelope.event_id === src.ids.noteArchived)!;
    expect(noteTr.body).toBeNull();
    expect(noteTr.link!.link_status).toBe('redacted');
    for (const name of ['event-bodies.json', 'event-links.json']) {
      expect(readFileSync(join(targetDir, name), 'utf-8')).not.toContain(SENTINEL);
    }
  });

  it('防复活：擦前 full_audit（含 present 正文）导入擦后目标库，整包 ERR_CONTENT_ERASED 且零落地', () => {
    const srcDir = newDir();
    const src = buildSourceLib(srcDir);
    const preFull = new Kernel({ storage: src.storage }).exportAll({ mode: 'full_audit' });
    redact(src.storage, [src.ids.action, src.ids.commitment, src.ids.noteArchived]);
    const postPortable = new Kernel({ storage: src.storage }).exportAll({ mode: 'portable' });

    const targetDir = newDir();
    const target = buildEmptyTripleLib(targetDir);
    new Kernel({ storage: target }).importFromExport(postPortable);

    const restarted = new JsonFileStorage(targetDir);
    const triplesBefore = restarted.getEventTriples().length;
    const objectsBefore = restarted.getAllObjects().length;

    // 擦前 full_audit 试图把 redacted 目标以 present 带回 → 整包拒绝
    expectStorageCode(
      () => new Kernel({ storage: restarted }).importFromExport(preFull),
      'ERR_CONTENT_ERASED',
    );

    // 同实例零落地
    expect(restarted.getEventTriples().length).toBe(triplesBefore);
    expect(restarted.getAllObjects().length).toBe(objectsBefore);
    // 销毁重建：仍是擦后状态，未被半导入污染
    const again = new JsonFileStorage(targetDir);
    expect(again.getEventTriples().length).toBe(triplesBefore);
    expect(again.getAllObjects().length).toBe(objectsBefore);
    const tr = again.getEventTriples().find((t) => t.envelope.event_id === src.ids.action)!;
    expect(tr.body!.body_status).toBe('redacted');
    for (const name of ['event-bodies.json', 'event-links.json']) {
      expect(readFileSync(join(targetDir, name), 'utf-8')).not.toContain(SENTINEL);
    }
  });

  it('redacted→omitted 永久拒绝：portable 包不得把已擦墓碑改写成占位', () => {
    const srcDir = newDir();
    const src = buildSourceLib(srcDir);
    new Kernel({ storage: src.storage }).exportAll({ mode: 'full_audit' });
    redact(src.storage, [src.ids.action]);
    const postPortable = new Kernel({ storage: src.storage }).exportAll({ mode: 'portable' });

    const targetDir = newDir();
    const target = buildEmptyTripleLib(targetDir);
    new Kernel({ storage: target }).importFromExport(postPortable);
    const restarted = new JsonFileStorage(targetDir);
    const countBefore = restarted.getEventTriples().length;

    // 把包内 redacted 墓碑篡改为 omitted 占位（其余不动）
    const mutated: ExportPackage = structuredClone(postPortable) as ExportPackage;
    const mt = triplesOf(mutated);
    const idx = mt.bodies.findIndex((b) => b.event_id === src.ids.action);
    expect(idx).toBeGreaterThan(-1);
    const redactedBody = mt.bodies[idx] as Record<string, unknown>;
    mt.bodies[idx] = OmittedEventBodySchema.parse({
      body_id: redactedBody.body_id,
      event_id: redactedBody.event_id,
      source_schema_version: redactedBody.source_schema_version,
      created_at: redactedBody.created_at,
      body_status: 'omitted_by_export',
      payload: null,
      content_sha256: null,
      omitted_by: 'portable_export',
    }) as (typeof mt.bodies)[number];

    expectStorageCode(
      () => new Kernel({ storage: restarted }).importFromExport(mutated),
      'ERR_CONTENT_ERASED',
    );
    expect(restarted.getEventTriples().length).toBe(countBefore);
    const tr = restarted.getEventTriples().find((t) => t.envelope.event_id === src.ids.action)!;
    expect(tr.body!.body_status).toBe('redacted');
  });
});

describe('D3a-4-2 验收14：session/history 投影失效与 view-cache 同事务清空', () => {
  it('redaction 后 session DTO 呈已擦除形状且无正文/哈希/reason；ObjectHistory 被擦事件消失；view-cache 清空并落盘', () => {
    const dir = newDir();
    // 先完成造数（appendTriplesNative 立即落盘），再预置含 SENTINEL 的 view-cache，
    // 然后重新构造实例让缓存从磁盘水合
    let s = buildTripleLib(dir);
    s.commitDomain({ command: 'CreateNote', upsertObjects: [note(OBJ_NOTE, SENTINEL)], appendEvents: [] });
    const ids = seedFixture(s);
    writeFileSync(
      join(dir, 'view-cache.json'),
      JSON.stringify({ version: 2, data: { dash: { quote: SENTINEL } } }, null, 2),
      'utf-8',
    );
    s = new JsonFileStorage(dir);
    expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    expect(s.getViewCache<{ quote: string }>('dash')).toEqual({ quote: SENTINEL });

    // 擦前基线：历史投影能看到 reason/changed_fields，session DTO 为 present
    const rowsBefore = s.getObjectHistoryView!(OBJ_COMMITMENT);
    expect(JSON.stringify(rowsBefore)).toContain(SENTINEL);
    const actionBefore = s.getSessionEventViews().find((v) => v.envelope.event_id === ids.action)!;
    expect(actionBefore.body!.body_status).toBe('present');
    expect(actionBefore.link!.object_id).toBe(OBJ_ACTION);

    redact(s, [ids.action, ids.commitment, ids.noteArchived]);

    // ── session DTO ──
    const views = s.getSessionEventViews();
    const json = JSON.stringify(views);
    expect(json).not.toContain(SENTINEL);
    expect(json).not.toContain('content_sha256');
    expect(json).not.toContain('"body_id"');
    expect(json).not.toContain('"payload"');
    for (const id of [ids.action, ids.commitment, ids.noteArchived]) {
      const v = views.find((x) => x.envelope.event_id === id)!;
      expect(v.link!.link_status).toBe('redacted');
      expect(v.link!.object_id).toBeNull();
      expect(v.link!.changed_fields).toEqual([]);
      expect(v.link!.idempotency_key).toBeNull();
      expect(v.link!.redacted_at).toBeTruthy();
    }
    // body+link 目标：DTO 内容体为 redacted 墓碑形状
    for (const id of [ids.action, ids.commitment]) {
      const v = views.find((x) => x.envelope.event_id === id)!;
      expect(v.body!.body_status).toBe('redacted');
      expect(v.body!.body_kind).toBeNull();
      expect(v.body!.redacted_at).toBeTruthy();
    }
    // link-only 目标（archived 无正文）：DTO 无内容体
    const noteView = views.find((x) => x.envelope.event_id === ids.noteArchived)!;
    expect(noteView.body).toBeNull();

    // ── ObjectHistory：redacted link 失去对象归属，被擦事件直接从该对象历史消失 ──
    const rowsAction = s.getObjectHistoryView!(OBJ_ACTION);
    expect(rowsAction.some((r) => r.event_id === ids.action)).toBe(false);
    expect(JSON.stringify(rowsAction)).not.toContain(SENTINEL);
    const rowsCommitment = s.getObjectHistoryView!(OBJ_COMMITMENT);
    expect(rowsCommitment.some((r) => r.event_id === ids.commitment)).toBe(false);
    expect(JSON.stringify(rowsCommitment)).not.toContain(SENTINEL);
    // 对照：未擦的 omitted 事件仍归属原对象（present link 未动）
    const rowsOmitted = s.getObjectHistoryView!(OBJ_OMITTED);
    expect(rowsOmitted.some((r) => r.event_id === ids.omitted)).toBe(true);

    // ── view-cache：同实例清空，并随 redaction 事务落盘为空 ──
    expect(s.getViewCache('dash')).toBeNull();
    expect(readFileSync(join(dir, 'view-cache.json'), 'utf-8')).not.toContain(SENTINEL);

    // 销毁重建：缓存仍为空、投影仍不泄露
    const s2 = new JsonFileStorage(dir);
    expect(s2.getViewCache('dash')).toBeNull();
    const json2 = JSON.stringify(s2.getSessionEventViews());
    expect(json2).not.toContain(SENTINEL);
    expect(json2).not.toContain('content_sha256');
    expect(readFileSync(join(dir, 'view-cache.json'), 'utf-8')).not.toContain(SENTINEL);
  });
});

describe('D3a-4-2 验收15（kernel 侧）：redaction 写通道权限静态守卫', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(here, '..', '..', '..', '..');
  const readRepo = (rel: string): string => readFileSync(join(repoRoot, rel), 'utf-8');

  it('preload 只暴露 session/objectHistory/exportPortable，无任何 redaction 通道', () => {
    const text = readRepo(join('electron', 'preload.cjs'));
    expect(/redact/i.test(text)).toBe(false);
    expect(/fullAudit|getEventBody|getEventTriples/i.test(text)).toBe(false);
  });

  it('electron/main.cjs 无 redaction IPC 与 redactEventTriples 调用', () => {
    const text = readRepo(join('electron', 'main.cjs'));
    expect(/redact/i.test(text)).toBe(false);
  });

  it('Kernel 公共 API 不调用 redactEventTriples（仅存储 @internal 端口 + 未来 ErasureCoordinator）', () => {
    const text = readRepo(join('packages', 'kernel', 'src', 'kernel.ts'));
    expect(/redactEventTriples/.test(text)).toBe(false);
  });

  it('Web 两侧适配器源码无 redactEventTriples 端口（Browser 不实现、MainProcess 不实现）', () => {
    expect(/redactEventTriples/.test(readRepo(join('apps', 'web', 'src', 'lib', 'browser-storage.ts')))).toBe(false);
    expect(/redactEventTriples/.test(readRepo(join('apps', 'web', 'src', 'lib', 'mp-storage.ts')))).toBe(false);
  });

  it('生产 MemoryStorage.redactEventTriples 恒抛 ERR_LEDGER_STATE（无 triple 测试开关）', () => {
    const m = new MemoryStorage();
    expectStorageCode(
      () =>
        m.redactEventTriples!({
          redaction_id: REDACTION_ID,
          targets: [],
          replacements: { bodies: [], links: [] },
          audit_triples: [],
          expected: { generation: 0, next_event_seq: 0 },
          now: NOW,
        }),
      'ERR_LEDGER_STATE',
    );
  });
});
