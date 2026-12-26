/**
 * D3a-2-hardening：导出 v4 两档（portable/full_audit）、v1-v4 导入兼容。
 * hardening 语义（评审 P0-3/P0-4/P0-5/P0-6/P1-2）：
 * - v4 原生三层导入，绝不逆向拼回旧 LedgerEvent；portable 缺内容体是合法 content_body_omitted；
 * - redacted 关联体是合法墓碑，原生保留（可导入、仍是 redacted）；
 * - 整包唯一/引用闭合由 validateImportTriplePackage 在写入前严格校验；
 * - 导入经 commitImportBatch 单次原子化，后端抛错不留半导入库；
 * - commitDomain 不传显式指纹也能跨“重启”幂等重放（fingerprintDomainRequest 统一口径）；
 * - v4 JSON 不再序列化 legacy proposals。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, unlinkSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { JsonFileStorage } from '../storage/json-file-storage';
import { MemoryStorage } from '../storage/memory-storage';
import { Kernel } from '../kernel';
import { createEvent, LedgerEventSchema } from '../schema/events';
import { AnyObjectSchema, type AnyObject } from '../schema/objects';
import { validateImportTriplePackage, classifyBodyTransition } from '../schema/import-triple';
import { projectLegacyEvent } from '../schema/event-registry';
import type { EventLinkBody, EventBody, EventTriple } from '../schema/event-layers';
import { StorageError } from '../storage/errors';
import type { StorageAdapter, DomainCommitRequest, DomainCommitResult, ImportBatchRequest, LedgerHead } from '../storage/adapter';

/* eslint-disable @typescript-eslint/no-explicit-any */
/** Kernel.storage 为私有，测试通过 unknown 旁路读取（仅测试用） */
function rawStorage(k: Kernel): any {
  return (k as unknown as { storage: unknown }).storage;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-d3a2-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeNote(content = '一段需要被内容体承载的正文'): AnyObject {
  const now = '2026-09-10T00:00:00.000Z';
  return AnyObjectSchema.parse({
    id: randomUUID(),
    type: 'note',
    content,
    status: 'active',
    tags: [],
    confidence: null,
    context_refs: [],
    created_at: now,
    updated_at: now,
    source: 'user',
  }) as AnyObject;
}

function seedKernel(Storage: new () => MemoryStorage | JsonFileStorage): Kernel {
  const storage = new Storage();
  const k = new Kernel({ storage });
  const n = makeNote();
  storage.insertObject(n);
  storage.appendEvent(
    LedgerEventSchema.parse(createEvent('created', n.id, 'note', 'user', 'user', { object: n })),
  );
  return k;
}

describe('D3a-2 导出 v4 两档', () => {
  it('portable 默认：schema_version=4、有信封与关联体；present 正文省略，bodies 固定为空数组（不重复导出正文）', () => {
    const k = seedKernel(MemoryStorage);
    const exp = k.exportAll();
    expect(exp.schema_version).toBe(4);
    expect(exp.export_mode).toBe('portable');
    expect(exp.event_ledger).toBeUndefined();
    expect(exp.event_triples!.envelopes.length).toBeGreaterThan(0);
    expect(exp.event_triples!.links.length).toBeGreaterThan(0);
    // hardening-2：固定包形状——portable 也始终带 bodies 数组；本种子只有 present 体，故为空
    expect(Array.isArray(exp.event_triples!.bodies)).toBe(true);
    expect(exp.event_triples!.bodies).toHaveLength(0);
    expect(Array.isArray(exp.proposal_records)).toBe(true);
  });

  it('full_audit：携带 present 内容体（正文可往返）', () => {
    const k = seedKernel(MemoryStorage);
    const exp = k.exportAll({ mode: 'full_audit' });
    expect(exp.export_mode).toBe('full_audit');
    expect(exp.event_triples!.bodies!.length).toBeGreaterThan(0);
    const createdBody = exp.event_triples!.bodies!.find((b) => b.body_status === 'present');
    expect(createdBody).toBeTruthy();
  });

  it('文件端与内存端导出结构一致', () => {
    const dir = newDir();
    const kf = seedKernel(class extends JsonFileStorage {
      constructor() { super(dir); }
    } as unknown as new () => JsonFileStorage);
    const km = seedKernel(MemoryStorage);
    const ef = kf.exportAll({ mode: 'full_audit' });
    const em = km.exportAll({ mode: 'full_audit' });
    expect(ef.event_triples!.envelopes.length).toBe(em.event_triples!.envelopes.length);
    expect(ef.event_triples!.bodies!.length).toBe(em.event_triples!.bodies!.length);
  });

  it('P1-2：v4 序列化结果不含 legacy "proposals" 键（候选只保留 proposal_records）', () => {
    const k = seedKernel(MemoryStorage);
    k.proposeChange({
      object_type: 'note',
      proposed_object: { ...makeNote(), content: '候选正文' },
      rationale: 'r',
      impact: 'low',
    });
    const json = JSON.stringify(k.exportAll());
    expect(json).not.toContain('"proposals"');
    expect(json).toContain('"proposal_records"');
  });
});

describe('D3a-2-hardening 原生三层导入', () => {
  it('v4 full_audit 往返：对象与事件数一致，再导一次全部幂等跳过', () => {
    const src = seedKernel(MemoryStorage);
    const data = src.exportAll({ mode: 'full_audit' });

    const dst = new Kernel({ storage: new MemoryStorage() });
    const s1 = dst.importFromExport(data);
    expect(s1.objects_inserted).toBe(1);
    expect(s1.events_appended).toBeGreaterThan(0);
    expect(s1.object_conflicts).toHaveLength(0);
    expect(s1.event_parse_failures).toBe(0);

    const s2 = dst.importFromExport(data);
    expect(s2.objects_inserted).toBe(0);
    expect(s2.objects_skipped_same).toBe(1);
    expect(s2.events_appended).toBe(0);
    expect(s2.events_skipped_same).toBeGreaterThan(0);
  });

  it('⑤ portable：信封+link 原生导入，缺 present 内容体落 omitted_by_export 占位（不是 parse failure），不伪造正文', () => {
    const src = seedKernel(MemoryStorage);
    const data = src.exportAll(); // portable：present 体省略
    expect(data.event_triples!.bodies).toEqual([]);
    const dst = new Kernel({ storage: new MemoryStorage() });
    const s = dst.importFromExport(data);
    expect(s.objects_inserted).toBe(1);
    // link-only 事件（created 生命周期 + exported 系统事件）原生导入，不逆向拼旧事件
    expect(s.events_appended).toBeGreaterThan(0);
    expect(s.event_parse_failures).toBe(0);
    expect(s.content_body_omitted).toBeGreaterThan(0);
    // 当前态对象仍在
    expect(dst.queryContext()).toHaveLength(1);
    // 导入的 created 关联体保留真实对象关联（link-only 对话/治理事件同路径）
    const triples = rawStorage(dst).getEventTriples() as Array<{
      link: { link_kind?: string } | null;
      body: { body_status: string; payload: unknown; content_sha256: unknown } | null;
    }>;
    const lifecycle = triples.find((tr) => {
      const l = tr.link;
      return l && l.link_kind === 'lifecycle';
    }) as { link: { object_id: string } } | undefined;
    expect(lifecycle).toBeTruthy();
    // present 正文确实缺席：每个 body 都是 omitted_by_export 占位，无 payload、无哈希
    const withBody = triples.filter((tr) => tr.body !== null);
    expect(withBody.length).toBeGreaterThan(0);
    for (const tr of withBody) {
      expect(tr.body!.body_status).toBe('omitted_by_export');
      expect(tr.body!.payload).toBeNull();
      expect(tr.body!.content_sha256).toBeNull();
    }
    // 再次导出仍是合法 portable；占位延续（omitted 非 present，portable 仍携带）
    const again = dst.exportAll();
    expect(again.schema_version).toBe(4);
    expect(Array.isArray(again.event_triples!.bodies)).toBe(true);
    for (const b of again.event_triples!.bodies!) expect(b.body_status).not.toBe('present');
  });

  it('⑦ 不做 source_class→旧 Source 伪逆映射：导入事件不进 getAllEvents，三层信封 source_class 仍是 ai', () => {
    const storage = new MemoryStorage();
    const k = new Kernel({ storage });
    const proposal = k.proposeChange({
      object_type: 'note',
      proposed_object: { ...makeNote(), content: '候选' },
      rationale: 'r',
      impact: 'low',
    });
    expect(proposal.proposal_status).toBe('pending');
    const data = k.exportAll(); // portable
    const dst = new Kernel({ storage: new MemoryStorage() });
    dst.importFromExport(data);
    // hardening-2：导入事件不再伪造内联 LedgerEvent，getAllEvents 中没有任何导入事件
    const inline = rawStorage(dst).getAllEvents() as Array<{ source: string; event_type: string }>;
    expect(inline.find((e) => e.event_type === 'proposed')).toBeUndefined();
    // 真实来源保存在三层信封 source_class（三值 user/ai/system），不逆映射为旧五值 Source；
    // 精确事件类型在可擦关联体 event_type，信封只保留 family
    const triples = rawStorage(dst).getEventTriples() as Array<{
      envelope: { source_class: string; event_type_family: string };
      link: { event_type: string } | null;
    }>;
    const proposedEnv = triples.find(
      (tr) => tr.envelope.event_type_family === 'candidate' && tr.link?.event_type === 'proposed',
    );
    expect(proposedEnv).toBeTruthy();
    expect(proposedEnv!.envelope.source_class).toBe('ai');
  });

  it('redacted 关联（关系已擦除）原生保留：可导入、link 仍是 redacted 墓碑、不带关系', () => {
    const src = seedKernel(MemoryStorage);
    const data = src.exportAll({ mode: 'full_audit' });
    data.event_triples!.links = data.event_triples!.links!.map((l) => ({
      event_id: l.event_id,
      link_kind: l.link_kind,
      link_status: 'redacted' as const,
      event_type: l.event_type,
      redacted_at: '2026-09-10T00:00:00.000Z',
      tombstone_token: randomUUID(),
      // 故意不带 object_id
    })) as EventLinkBody[];
    const dst = new Kernel({ storage: new MemoryStorage() });
    const s = dst.importFromExport(data);
    expect(s.event_parse_failures).toBe(0);
    expect(s.events_appended).toBeGreaterThan(0);
    const triples = rawStorage(dst).getEventTriples() as Array<{
      link: { link_status: string; object_id?: string } | null;
    }>;
    const redacted = triples.filter((tr) => tr.link && tr.link.link_status === 'redacted');
    expect(redacted.length).toBeGreaterThan(0);
    for (const tr of redacted) expect(tr.link!.object_id).toBeUndefined();
  });

  it('兼容 v3：三分区 + 内联 event_ledger，导入时投影为三层', () => {
    const n = makeNote();
    const evt = LedgerEventSchema.parse(createEvent('created', n.id, 'note', 'user', 'user', { object: n }));
    const legacy = {
      exported_at: new Date().toISOString(),
      version: '0.2.0',
      schema_version: 3,
      growth_records: [n],
      workspace_records: [],
      governance_records: [],
      event_ledger: [evt],
      proposals: [],
    };
    const dst = new Kernel({ storage: new MemoryStorage() });
    const s = dst.importFromExport(legacy);
    expect(s.objects_inserted).toBe(1);
    expect(s.events_appended).toBe(1);
    expect(s.source_schema_version).toBe(3);
  });

  it('兼容 v1：raw_materials（数组）导入', () => {
    const n = makeNote();
    const legacy = { schema_version: 1, raw_materials: [n] };
    const dst = new Kernel({ storage: new MemoryStorage() });
    const s = dst.importFromExport(legacy);
    expect(s.objects_inserted).toBe(1);
  });

  it('同 ID 异内容整包 fail-closed（boundary-closeout P0-1）：抛 ERR_ID_CONFLICT 且不覆盖', () => {
    const n = makeNote('原版');
    const dst = new Kernel({ storage: new MemoryStorage() });
    dst.importFromExport({ schema_version: 1, raw_materials: [n] });
    const modified = { ...n, content: '被篡改版正文' };
    expect(() => dst.importFromExport({ schema_version: 1, raw_materials: [modified] })).toThrow(/ERR_ID_CONFLICT|同 id 异内容/);
    expect((dst.queryContext()[0] as unknown as { content: string }).content).toBe('原版');
  });
});

describe('D3a-2-hardening 整包严格校验（写入前 fail-closed）', () => {
  function oneTriplePackage() {
    const src = seedKernel(MemoryStorage);
    return src.exportAll({ mode: 'full_audit' }).event_triples!;
  }

  it('⑧ 重复 event_id 的信封被拒', () => {
    const pkg = oneTriplePackage();
    pkg.envelopes = [pkg.envelopes[0], pkg.envelopes[0]];
    expect(() => validateImportTriplePackage(pkg, 'full_audit')).toThrow(StorageError);
  });

  it('⑧ 孤儿 link（无对应信封）被拒', () => {
    const pkg = oneTriplePackage();
    pkg.links = [
      ...pkg.links,
      { ...pkg.links[0], event_id: randomUUID() },
    ] as typeof pkg.links;
    expect(() => validateImportTriplePackage(pkg, 'full_audit')).toThrow(/孤儿/);
  });

  it('⑧ orphan body（引用不存在的信封）被拒', () => {
    const pkg = oneTriplePackage();
    pkg.bodies = [
      ...(pkg.bodies ?? []),
      { ...(pkg.bodies![0]), body_id: randomUUID(), event_id: randomUUID() },
    ];
    expect(() => validateImportTriplePackage(pkg, 'full_audit')).toThrow(/孤儿|不存在/);
  });

  it('⑧ 一个事件携带两个 body 被拒', () => {
    const pkg = oneTriplePackage();
    pkg.bodies = [pkg.bodies![0], { ...pkg.bodies![0], body_id: randomUUID() }] as typeof pkg.bodies;
    expect(() => validateImportTriplePackage(pkg, 'full_audit')).toThrow(/多个/);
  });

  it('⑧ redacted body 携带 payload/hash 被拒', () => {
    const pkg = oneTriplePackage();
    pkg.bodies = [{
      ...pkg.bodies![0],
      body_status: 'redacted',
      payload: null,
      content_sha256: null,
      redacted_at: '2026-09-10T00:00:00.000Z',
    // 故意再塞回 payload（绕过字面类型）
    }] as unknown as typeof pkg.bodies;
    (pkg.bodies![0] as unknown as Record<string, unknown>).payload = { x: 1 };
    expect(() => validateImportTriplePackage(pkg, 'full_audit')).toThrow();
  });

  it('⑧ full_audit 缺声明存在的 body 被阻断；portable 同包则合法计 omitted', () => {
    const src = seedKernel(MemoryStorage);
    const full = src.exportAll({ mode: 'full_audit' }).event_triples!;
    expect(full.bodies!.length).toBeGreaterThan(0);
    const stripped = { envelopes: full.envelopes, links: full.links };
    expect(() => validateImportTriplePackage(stripped, 'full_audit')).toThrow(/full_audit|内容体/);
    const portable = validateImportTriplePackage(stripped, 'portable');
    expect(portable.contentBodyOmitted).toBeGreaterThan(0);
  });
});

describe('D3a-2-hardening 原子导入', () => {
  it('⑤ commitImportBatch 抛错时整批不落地（无半导入库）', () => {
    let insertCalls = 0;
    const failing: StorageAdapter = {
      getAllObjects: () => [],
      getObject: () => null,
      insertObject: () => { insertCalls += 1; },
      updateObject: () => { throw new Error('unused'); },
      getAllEvents: () => [],
      appendEvent: () => { throw new Error('unused'); },
      commitDomain(_req: DomainCommitRequest): DomainCommitResult {
        throw new StorageError('ERR_WRITE_FAILED', '模拟磁盘故障，原子批次失败');
      },
      commitImportBatch() {
        throw new StorageError('ERR_WRITE_FAILED', '模拟磁盘故障，原子批次失败');
      },
      flush() {},
    } as unknown as StorageAdapter;
    const k = new Kernel({ storage: failing });
    const data = seedKernel(MemoryStorage).exportAll({ mode: 'full_audit' });
    expect(() => k.importFromExport(data)).toThrow(/模拟磁盘故障/);
    // 预检阶段不允许逐条写入
    expect(insertCalls).toBe(0);
    expect(failing.getAllObjects()).toHaveLength(0);
  });

  it('只读后端（无 commitImportBatch 端口）fail-closed：ERR_NOT_MIGRATED', () => {
    const readOnly: StorageAdapter = {
      getAllObjects: () => [],
      getObject: () => null,
      insertObject: () => {},
      updateObject: () => {},
      getAllEvents: () => [],
      appendEvent: () => ({}) as never,
      flush() {},
    } as unknown as StorageAdapter;
    const k = new Kernel({ storage: readOnly });
    const data = seedKernel(MemoryStorage).exportAll();
    expect(() => k.importFromExport(data)).toThrow(/不支持原子导入批次/);
  });
});

describe('D3a-2-hardening commitDomain 默认指纹三后端同口径', () => {
  it('⑩ 内存端：不传 fingerprint，同请求第二次命令命中幂等', () => {
    const m = new MemoryStorage();
    const n = makeNote();
    const req: DomainCommitRequest = { command: 'CreateNote', upsertObjects: [n] };
    const r1 = m.commitDomain(req);
    expect(r1.receipt.existing).toBeUndefined();
    const r2 = m.commitDomain({ ...req, idempotencyKey: 'k1' });
    const r3 = m.commitDomain({ ...req, idempotencyKey: 'k1' });
    expect(r2.receipt.existing).toBeUndefined();
    expect(r3.receipt.existing).toBe(true);
    expect(m.getAllObjects()).toHaveLength(1);
  });

  it('⑩ 文件端：不传 fingerprint，跨“重启”（新实例加载同一目录）同键命中', () => {
    const dir = newDir();
    const n = makeNote();
    const s1 = new JsonFileStorage(dir);
    s1.commitDomain({ command: 'CreateNote', idempotencyKey: 'persist-key', upsertObjects: [n] });
    s1.flush();
    const s2 = new JsonFileStorage(dir); // 模拟重启水合
    const again = s2.commitDomain({ command: 'CreateNote', idempotencyKey: 'persist-key', upsertObjects: [n] });
    expect(again.receipt.existing).toBe(true);
    expect(s2.getAllObjects()).toHaveLength(1);
  });
});

describe('D3a-2 内存端 C2 投影指纹', () => {
  it('无显式指纹时同事件重放命中、异内容同键冲突（走 projectedFingerprint）', () => {
    const m = new MemoryStorage();
    const id = randomUUID();
    const mk = (v: number) =>
      LedgerEventSchema.parse(
        createEvent('updated', id, 'note', 'user', 'user', {
          before: { v: 1 },
          after: { v },
          changed_fields: ['v'],
        }),
      );
    const evt1 = mk(2);
    evt1.idempotency_key = 'cmd-1';
    m.appendEvent(evt1);
    const evtSame = LedgerEventSchema.parse({ ...evt1, id: randomUUID() });
    const r1 = m.appendEvent(evtSame);
    expect(r1.existing).toBe(true);

    const evtDiff = mk(3);
    evtDiff.id = randomUUID();
    evtDiff.idempotency_key = 'cmd-1';
    expect(() => m.appendEvent(evtDiff)).toThrow(/幂等/);
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any */
describe('D3a-2-hardening-2 三态 / 销毁重建 / 二次导入幂等 / 文件端内存原子', () => {
  const REDACTED_AT = '2026-09-10T01:00:00.000Z';

  /**
   * full_audit 包（含 created + updated 两个内容体），并把第一条 present 内容体
   * 改写成 redacted 墓碑（其余保持 present），用于同时覆盖 present/redacted 两态。
   */
  function fullPackageWithOneRedacted() {
    const storage = new MemoryStorage();
    const k = new Kernel({ storage });
    const n = makeNote();
    storage.insertObject(n);
    storage.appendEvent(
      LedgerEventSchema.parse(createEvent('created', n.id, 'note', 'user', 'user', { object: n })),
    );
    storage.appendEvent(
      LedgerEventSchema.parse(createEvent('updated', n.id, 'note', 'user', 'user', {
        before: { v: 1 }, after: { v: 2 }, changed_fields: ['v'],
      })),
    );
    const pkg = k.exportAll({ mode: 'full_audit' });
    expect(pkg.event_triples!.bodies!.length).toBeGreaterThanOrEqual(2);
    const first = pkg.event_triples!.bodies![0];
    pkg.event_triples!.bodies![0] = {
      ...first,
      body_status: 'redacted' as const,
      payload: null,
      content_sha256: null,
      redacted_at: REDACTED_AT,
    } as EventBody;
    return pkg;
  }

  function portablePackage() {
    return seedKernel(MemoryStorage).exportAll();
  }

  it('硬验收：导入落盘→销毁实例→同目录重建加载成功，present/redacted/omitted 三态不混淆', () => {
    const dir = newDir();
    const s1 = new JsonFileStorage(dir);
    const k1 = new Kernel({ storage: s1 });
    // 第一批：full_audit（含 1 条改写为 redacted 的墓碑，其余 present）
    const full = fullPackageWithOneRedacted();
    const r1 = k1.importFromExport(full);
    expect(r1.event_parse_failures).toBe(0);
    // 第二批：另一个种子的 portable → omitted 占位
    const r2 = k1.importFromExport(portablePackage());
    expect(r2.content_body_omitted).toBeGreaterThan(0);
    s1.flush();

    // 销毁适配器，同目录重新构造（模拟用户关闭应用后重开）
    const s2 = new JsonFileStorage(dir);
    const triples = s2.getEventTriples!();
    const statuses = triples.map((tr) => tr.body?.body_status ?? '(no-body)');
    expect(statuses).toContain('present');
    expect(statuses).toContain('redacted');
    expect(statuses).toContain('omitted_by_export');
    // redacted 仍是墓碑：无正文、无哈希、有 redacted_at
    const redacted = triples.filter((tr) => tr.body?.body_status === 'redacted');
    expect(redacted.length).toBeGreaterThan(0);
    for (const tr of redacted) {
      expect(tr.body!.payload).toBeNull();
      expect((tr.body as Record<string, unknown>).redacted_at).toBe(REDACTED_AT);
    }
    // 导入事件全部不进内联账本
    expect(s2.getAllEvents()).toHaveLength(0);
  });

  it('redacted 墓碑走 portable 往返仍是 redacted，不会被降级成 omitted_by_export', () => {
    const k1 = new Kernel({ storage: new MemoryStorage() });
    k1.importFromExport(fullPackageWithOneRedacted());
    const portableAgain = k1.exportAll(); // portable
    const carried = portableAgain.event_triples!.bodies!;
    expect(carried.some((b) => b.body_status === 'redacted')).toBe(true);
    expect(carried.some((b) => b.body_status === 'present')).toBe(false);

    const k2 = new Kernel({ storage: new MemoryStorage() });
    const s = k2.importFromExport(portableAgain);
    expect(s.event_parse_failures).toBe(0);
    const triples = rawStorage(k2).getEventTriples() as Array<{ body: { body_status: string } | null }>;
    expect(triples.some((tr) => tr.body?.body_status === 'redacted')).toBe(true);
    expect(triples.some((tr) => tr.body?.body_status === 'omitted_by_export')).toBe(true);
  });

  it('redacted 关联/内容体不产生 body_redacted 业务事件，getAllEvents 读不到任何导入事件', () => {
    const dst = new Kernel({ storage: new MemoryStorage() });
    dst.importFromExport(fullPackageWithOneRedacted());
    const inline = rawStorage(dst).getAllEvents() as Array<{ event_type: string }>;
    expect(inline).toHaveLength(0);
  });

  it('P0-4：目标库已有事件（目标 seq 不从 0 起），同源包连续导入两次：第二次全 skip、generation 不增', () => {
    const dst = new Kernel({ storage: new MemoryStorage() });
    // 目标库先有自己的一条对象 + 事件
    const own = makeNote('目标库原有内容');
    rawStorage(dst).insertObject(own);
    rawStorage(dst).appendEvent(
      LedgerEventSchema.parse(createEvent('created', own.id, 'note', 'user', 'user', { object: own })),
    );
    const genBefore = rawStorage(dst).getGeneration();
    expect(genBefore).toBeGreaterThan(0);

    const pkg = seedKernel(MemoryStorage).exportAll({ mode: 'full_audit' });
    const first = dst.importFromExport(pkg);
    expect(first.events_appended).toBeGreaterThan(0);
    const genAfterFirst = rawStorage(dst).getGeneration();
    expect(genAfterFirst).toBeGreaterThan(genBefore);

    const second = dst.importFromExport(pkg);
    expect(second.events_appended).toBe(0);
    expect(second.objects_inserted).toBe(0);
    expect(second.events_skipped_same).toBeGreaterThan(0);
    expect(rawStorage(dst).getGeneration()).toBe(genAfterFirst);
    // import_id 稳定：同一包两次摘要指纹相同
    expect(second.import_id).toBe(first.import_id);
  });

  it('P0-3a：文件端批次内第二条事件三层冲突 → 整批拒，同实例与磁盘都保持导入前', () => {
    const dir = newDir();
    const storage = new JsonFileStorage(dir);
    const pkg = seedKernel(MemoryStorage).exportAll({ mode: 'full_audit' });
    const base: ImportBatchRequest = {
      objects: pkg.growth_records as AnyObject[],
      triples: pkg.event_triples!.envelopes.map((envelope) => ({
        envelope,
        link: pkg.event_triples!.links.find((l) => l.event_id === envelope.event_id) ?? null,
        body: pkg.event_triples!.bodies?.find((b) => b.event_id === envelope.event_id) ?? null,
      })) as ImportBatchRequest['triples'],
      proposalRecords: pkg.proposal_records ?? [],
    };
    storage.commitImportBatch(base);
    storage.flush();
    const genAfterFirst = storage.getGeneration();
    const tripleCountAfterFirst = storage.getEventTriples!().length;

    // 同 event_id 但信封 audit_token 被改 → 三层不一致，真冲突
    const conflict: ImportBatchRequest = {
      objects: [],
      triples: base.triples.map((tr, i) => i === 0
        ? { ...tr, envelope: { ...tr.envelope, audit_token: randomUUID() } } as typeof tr
        : tr),
      proposalRecords: [],
    };
    expect(() => storage.commitImportBatch(conflict)).toThrow(/不一致|冲突/);
    // 同实例立即读取：仍是导入前
    expect(storage.getGeneration()).toBe(genAfterFirst);
    expect(storage.getEventTriples!().length).toBe(tripleCountAfterFirst);
    // 磁盘也未被污染：重建加载数量一致
    const reloaded = new JsonFileStorage(dir);
    expect(reloaded.getEventTriples!().length).toBe(tripleCountAfterFirst);
  });

  it('P0-3b：文件端后续候选记录冲突 → 整批拒，事件与对象都不落地', () => {
    const dir = newDir();
    const src = seedKernel(MemoryStorage);
    src.proposeChange({
      object_type: 'note',
      proposed_object: { ...makeNote(), content: '候选 A' },
      rationale: 'r',
      impact: 'low',
    });
    const pkg = src.exportAll({ mode: 'full_audit' });
    const storage = new JsonFileStorage(dir);
    const batch: ImportBatchRequest = {
      objects: pkg.growth_records as AnyObject[],
      triples: pkg.event_triples!.envelopes.map((envelope) => ({
        envelope,
        link: pkg.event_triples!.links.find((l) => l.event_id === envelope.event_id) ?? null,
        body: pkg.event_triples!.bodies?.find((b) => b.event_id === envelope.event_id) ?? null,
      })) as ImportBatchRequest['triples'],
      proposalRecords: pkg.proposal_records ?? [],
    };
    storage.commitImportBatch(batch);
    storage.flush();
    const objsAfterFirst = storage.getAllObjects().length;
    const propsAfterFirst = storage.getProposalRecords!().length;

    // 同候选 id、不同内容（篡改 rationale 投影出的记录）
    const tampered: ImportBatchRequest = {
      objects: [],
      triples: [],
      proposalRecords: batch.proposalRecords.map((r, i) => i === 0
        ? { ...r, rationale: '被改写的不同理由' }
        : r),
    };
    expect(() => storage.commitImportBatch(tampered)).toThrow(/冲突/);
    expect(storage.getAllObjects().length).toBe(objsAfterFirst);
    expect(storage.getProposalRecords!().length).toBe(propsAfterFirst);
  });

  it('P0-3c：FileTransaction.run 打桩抛错 → work 丢弃，同实例内存零推进、磁盘无文件', () => {
    const dir = newDir();
    const storage = new JsonFileStorage(dir);
    const pkg = seedKernel(MemoryStorage).exportAll({ mode: 'full_audit' });
    const batch: ImportBatchRequest = {
      objects: pkg.growth_records as AnyObject[],
      triples: pkg.event_triples!.envelopes.map((envelope) => ({
        envelope,
        link: pkg.event_triples!.links.find((l) => l.event_id === envelope.event_id) ?? null,
        body: pkg.event_triples!.bodies?.find((b) => b.event_id === envelope.event_id) ?? null,
      })) as ImportBatchRequest['triples'],
      proposalRecords: [],
    };
    (storage as any).txn.run = () => {
      throw new StorageError('ERR_WRITE_FAILED', '模拟磁盘事务失败');
    };
    expect(() => storage.commitImportBatch(batch)).toThrow(/模拟磁盘事务失败/);
    // 内存零推进
    expect(storage.getAllObjects()).toHaveLength(0);
    expect(storage.getEventTriples!()).toHaveLength(0);
    expect(storage.getGeneration()).toBe(0);
    // 恢复事务能力后，同批次可正常提交（证明没留下半态）
    const fresh = new JsonFileStorage(dir);
    expect(fresh.getEventTriples!()).toHaveLength(0);
    fresh.commitImportBatch(batch);
    fresh.flush();
    expect(fresh.getAllObjects().length).toBeGreaterThan(0);
  });
});
/* eslint-enable @typescript-eslint/no-explicit-any */

/* eslint-disable @typescript-eslint/no-explicit-any */
describe('D3a-2-boundary-closeout P0-1 Kernel 公开导入整包 fail-closed', () => {
  it('事件同 id 异三层内容：Kernel.importFromExport 整包拒绝，同行的无辜新对象也不落地、generation 不推进', () => {
    const src = seedKernel(MemoryStorage);
    const pkg = src.exportAll({ mode: 'full_audit' });
    const dst = new Kernel({ storage: new MemoryStorage() });
    dst.importFromExport(pkg);
    const genBefore = rawStorage(dst).getGeneration();

    const conflict = JSON.parse(JSON.stringify(pkg)) as typeof pkg;
    conflict.event_triples!.envelopes[0].audit_token = randomUUID();
    const bystander = makeNote('事件冲突的无辜旁观者');
    conflict.growth_records.push(bystander);

    expect(() => dst.importFromExport(conflict)).toThrow(/冲突|不一致/);
    // 预检阶段收集的旁观者对象随整包一起被拒
    expect(rawStorage(dst).getObject(bystander.id)).toBeNull();
    expect(rawStorage(dst).getGeneration()).toBe(genBefore);
  });

  it('对象同 id 异内容：整包拒绝，同行的第二个新对象不落地', () => {
    const n1 = makeNote('原版对象');
    const n2 = makeNote('无辜新对象');
    const dst = new Kernel({ storage: new MemoryStorage() });
    dst.importFromExport({ schema_version: 1, raw_materials: [n1] });
    const tampered = { ...n1, content: '被篡改的对象正文' };
    expect(() => dst.importFromExport({ schema_version: 1, raw_materials: [tampered, n2] })).toThrow(/同 id 异内容|冲突/);
    expect(rawStorage(dst).getObject(n2.id)).toBeNull();
    expect((dst.queryContext().find((o) => o.id === n1.id) as unknown as { content: string }).content).toBe('原版对象');
  });

  it('候选记录同 id 异内容：整包拒绝，同行无辜对象不落地、generation 不推进', () => {
    const src = seedKernel(MemoryStorage);
    src.proposeChange({
      object_type: 'note',
      proposed_object: { ...makeNote(), content: '候选正文' },
      rationale: '原始理由',
      impact: 'low',
    });
    const pkg = src.exportAll({ mode: 'full_audit' });
    const dst = new Kernel({ storage: new MemoryStorage() });
    dst.importFromExport(pkg);
    const genBefore = rawStorage(dst).getGeneration();

    const conflict = JSON.parse(JSON.stringify(pkg)) as typeof pkg;
    conflict.proposal_records![0].rationale = '被改写的不同理由';
    const bystander = makeNote('候选冲突的无辜旁观者');
    conflict.growth_records.push(bystander);

    expect(() => dst.importFromExport(conflict)).toThrow(/候选记录同 id 异内容|冲突/);
    expect(rawStorage(dst).getObject(bystander.id)).toBeNull();
    expect(rawStorage(dst).getGeneration()).toBe(genBefore);
  });
});

describe('D3a-2-boundary-closeout P0-2 内容体三态转换', () => {
  const REDACTED_AT = '2026-09-10T01:00:00.000Z';

  /** 同源两档：full 与 portable 信封/关联体完全一致（portable 不重新导出，避免多出 exported 事件） */
  function sameSourceTwoTiers() {
    const src = seedKernel(MemoryStorage);
    const full = src.exportAll({ mode: 'full_audit' });
    const portable: typeof full = {
      ...full,
      export_mode: 'portable',
      event_triples: {
        envelopes: full.event_triples!.envelopes,
        links: full.event_triples!.links,
        bodies: [], // present 全部省略 → 导入侧落 omitted 占位
      },
    };
    return { full, portable };
  }

  it('内存端：portable 先导入（omitted）→ 同源 full_audit 补全为 present；不增信封、计数正确、generation 推进一次', () => {
    const { full, portable } = sameSourceTwoTiers();
    const dst = new Kernel({ storage: new MemoryStorage() });
    const s1 = dst.importFromExport(portable);
    expect(s1.content_body_omitted).toBeGreaterThan(0);
    const envelopeCountAfterPortable = rawStorage(dst).getEventTriples().length;

    const s2 = dst.importFromExport(full);
    expect(s2.events_appended).toBe(0);
    expect(s2.content_bodies_restored).toBe(full.event_triples!.bodies!.length);
    // 补全不追加信封/存根
    expect(rawStorage(dst).getEventTriples().length).toBe(envelopeCountAfterPortable);
    const triples = rawStorage(dst).getEventTriples() as Array<{ body: { body_status: string } | null }>;
    for (const tr of triples) if (tr.body) expect(tr.body.body_status).toBe('present');
  });

  it('文件端：portable→full 补全后销毁实例、同目录重建，正文仍为 present 且信封数不增', () => {
    const { full, portable } = sameSourceTwoTiers();
    const dir = newDir();
    const s1Storage = new JsonFileStorage(dir);
    const k1 = new Kernel({ storage: s1Storage });
    k1.importFromExport(portable);
    s1Storage.flush();

    const s2Storage = new JsonFileStorage(dir);
    const k2 = new Kernel({ storage: s2Storage });
    const beforeCount = s2Storage.getEventTriples!().length;
    const r = k2.importFromExport(full);
    expect(r.content_bodies_restored).toBeGreaterThan(0);
    expect(r.events_appended).toBe(0);
    s2Storage.flush();

    const reloaded = new JsonFileStorage(dir);
    const triples = reloaded.getEventTriples!();
    expect(triples.length).toBe(beforeCount); // 补全不新增信封
    for (const tr of triples) {
      if (tr.body) expect(tr.body.body_status).toBe('present');
    }
  });

  it('redacted 之后即使导入同源 full_audit 也永久拒绝复活（ERR_CONTENT_ERASED），整包不落地', () => {
    const src = seedKernel(MemoryStorage);
    const fullGood = src.exportAll({ mode: 'full_audit' });
    // 同源 redacted 变体：全部 present 体改墓碑
    const redactedPkg = JSON.parse(JSON.stringify(fullGood)) as typeof fullGood;
    redactedPkg.event_triples!.bodies = redactedPkg.event_triples!.bodies!.map((b) => ({
      ...b,
      body_status: 'redacted' as const,
      payload: null,
      content_sha256: null,
      redacted_at: REDACTED_AT,
    })) as EventBody[];

    const dst = new Kernel({ storage: new MemoryStorage() });
    dst.importFromExport(redactedPkg);
    const genBefore = rawStorage(dst).getGeneration();
    expect(() => dst.importFromExport(fullGood)).toThrow(/ERR_CONTENT_ERASED|擦除/);
    expect(rawStorage(dst).getGeneration()).toBe(genBefore);
    const triples = rawStorage(dst).getEventTriples() as Array<{ body: { body_status: string } | null }>;
    expect(triples.some((tr) => tr.body?.body_status === 'present')).toBe(false);
  });

  it('本地 present 再导入 portable（omitted）：幂等跳过、不降级，content_bodies_restored=0', () => {
    const { full, portable } = sameSourceTwoTiers();
    const dst = new Kernel({ storage: new MemoryStorage() });
    dst.importFromExport(full);
    const s = dst.importFromExport(portable);
    expect(s.content_bodies_restored).toBe(0);
    expect(s.events_appended).toBe(0);
    const triples = rawStorage(dst).getEventTriples() as Array<{ body: { body_status: string } | null }>;
    for (const tr of triples) if (tr.body) expect(tr.body.body_status).toBe('present');
  });

  it('文件端：补全批次事务失败时 work 丢弃——同实例与磁盘都仍是 omitted，generation 不推进', () => {
    const { full, portable } = sameSourceTwoTiers();
    const dir = newDir();
    const storage = new JsonFileStorage(dir);
    const k = new Kernel({ storage });
    k.importFromExport(portable);
    storage.flush();
    const genAfterPortable = storage.getGeneration();

    (storage as any).txn.run = () => {
      throw new StorageError('ERR_WRITE_FAILED', '模拟补全事务失败');
    };
    expect(() => k.importFromExport(full)).toThrow(/模拟补全事务失败/);
    expect(storage.getGeneration()).toBe(genAfterPortable);
    let triples = storage.getEventTriples!();
    expect(triples.some((tr) => tr.body?.body_status === 'present')).toBe(false);
    expect(triples.some((tr) => tr.body?.body_status === 'omitted_by_export')).toBe(true);

    const reloaded = new JsonFileStorage(dir);
    triples = reloaded.getEventTriples!();
    expect(triples.some((tr) => tr.body?.body_status === 'present')).toBe(false);
    expect(triples.some((tr) => tr.body?.body_status === 'omitted_by_export')).toBe(true);
  });
});

describe('D3a-2-boundary-closeout P0-3 权威账本头 getLedgerHead', () => {
  function inlineSeededMemory() {
    const m = new MemoryStorage();
    const n = makeNote('内联种子');
    m.insertObject(n);
    m.appendEvent(
      LedgerEventSchema.parse(createEvent('created', n.id, 'note', 'user', 'user', { object: n })),
    );
    return m;
  }

  it('内存端：空库 last=null/next=0；内联+导入存根混合时头覆盖三层最后一条，且大于内联数组长度', () => {
    const empty = new MemoryStorage();
    expect(empty.getLedgerHead!()).toEqual({ next_event_seq: 0, last_event_seq: null, generation: 0 } satisfies LedgerHead);

    const m = inlineSeededMemory();
    const inlineCount = m.getAllEvents().length;
    expect(m.getLedgerHead!().next_event_seq).toBe(inlineCount);

    const k = new Kernel({ storage: m });
    const pkg = seedKernel(MemoryStorage).exportAll({ mode: 'full_audit' });
    k.importFromExport(pkg);
    const tripleCount = m.getEventTriples!().length;
    const head = m.getLedgerHead!();
    expect(head.next_event_seq).toBe(tripleCount);
    expect(head.last_event_seq).toBe(tripleCount - 1);
    // 关键不变量：存根不进 getAllEvents，数组长度小于三层总数，切点不能再用它推断
    expect(m.getAllEvents().length).toBeLessThan(tripleCount);
  });

  it('文件端：导入存根落盘后重建，账本头仍覆盖三层最后一条', () => {
    const dir = newDir();
    const storage = new JsonFileStorage(dir);
    const n = makeNote('文件端内联种子');
    storage.insertObject(n);
    storage.appendEvent(
      LedgerEventSchema.parse(createEvent('created', n.id, 'note', 'user', 'user', { object: n })),
    );
    const k = new Kernel({ storage });
    k.importFromExport(seedKernel(MemoryStorage).exportAll({ mode: 'full_audit' }));
    storage.flush();
    const tripleCount = storage.getEventTriples!().length;

    const reloaded = new JsonFileStorage(dir);
    const head = reloaded.getLedgerHead!();
    expect(head.next_event_seq).toBe(tripleCount);
    expect(reloaded.getAllEvents().length).toBeLessThan(tripleCount);
  });
});

describe('D3a-2-boundary-closeout classifyBodyTransition 状态机纯函数', () => {
  const present = { body_status: 'present' } as EventBody;
  const present2 = { body_status: 'present', payload: { x: 1 } } as unknown as EventBody;
  const omitted = { body_status: 'omitted_by_export' } as EventBody;
  const redacted = { body_status: 'redacted' } as EventBody;
  const kind = (
    existingBody: EventBody | null,
    incomingBody: EventBody | null,
    envelopeEqual = true,
    linkEqual = true,
  ) => classifyBodyTransition({ existingBody, incomingBody, envelopeEqual, linkEqual }).kind;

  it('双 null / 完全一致 → idempotent', () => {
    expect(kind(null, null)).toBe('idempotent');
    expect(kind(present, present)).toBe('idempotent');
    expect(kind(omitted, omitted)).toBe('idempotent');
    expect(kind(redacted, redacted)).toBe('idempotent');
  });

  it('omitted→present：信封/关联体一致才 restore；任一不一致降为 conflict', () => {
    expect(kind(omitted, present)).toBe('restore');
    expect(kind(omitted, present, false, true)).toBe('conflict');
    expect(kind(omitted, present, true, false)).toBe('conflict');
  });

  it('redacted 永不复活：来 present/omitted 都是 reject_redacted_revival', () => {
    expect(kind(redacted, present)).toBe('reject_redacted_revival');
    expect(kind(redacted, omitted)).toBe('reject_redacted_revival');
  });

  it('present→omitted 幂等跳过不降级；present/omitted→redacted 拒绝由导入执行擦除', () => {
    expect(kind(present, omitted)).toBe('skip_downgrade');
    expect(kind(present, redacted)).toBe('reject_redaction_by_import');
    expect(kind(omitted, redacted)).toBe('reject_redaction_by_import');
  });

  it('同态异内容 / 单边 null → conflict', () => {
    expect(kind(present, present2)).toBe('conflict');
    expect(kind(null, present)).toBe('conflict');
    expect(kind(present, null)).toBe('conflict');
  });
});

describe('D3a-2-final-invariant-fix P0-1 present→omitted 跳过前三层必须一致（Kernel 公开路径）', () => {
  /** 同源 portable 派生包（不重新导出，避免多出 exported 事件） */
  function sameSourcePortable() {
    const src = seedKernel(MemoryStorage);
    const full = src.exportAll({ mode: 'full_audit' });
    const portable: typeof full = {
      ...full,
      export_mode: 'portable',
      event_triples: {
        envelopes: full.event_triples!.envelopes,
        links: full.event_triples!.links,
        bodies: [],
      },
    };
    return { full, portable };
  }

  /** 深克隆一份 portable，便于篡改单条三层而不污染原包 */
  function clonePkg<T>(p: T): T {
    return JSON.parse(JSON.stringify(p)) as T;
  }

  /** 找一条 lifecycle 关联体（种子 created 事件必有） */
  function firstLifecycleLink(portable: ReturnType<typeof sameSourcePortable>['portable']) {
    const link = portable.event_triples!.links.find((l) => l.link_kind === 'lifecycle');
    if (!link) throw new Error('测试夹具缺少 lifecycle 关联体');
    return link;
  }

  it('三层一致：本地 present 再导同源 portable → 幂等跳过，generation 不变、正文仍 present', () => {
    const { full, portable } = sameSourcePortable();
    const dst = new Kernel({ storage: new MemoryStorage() });
    dst.importFromExport(full);
    const genBefore = rawStorage(dst).getGeneration();
    const s = dst.importFromExport(portable);
    expect(s.events_appended).toBe(0);
    expect(s.content_bodies_restored).toBe(0);
    expect(rawStorage(dst).getGeneration()).toBe(genBefore);
    const triples = rawStorage(dst).getEventTriples() as Array<{ body: { body_status: string } | null }>;
    for (const tr of triples) if (tr.body) expect(tr.body.body_status).toBe('present');
  });

  it('关联体被篡改：portable 同 event_id 改 object_id → 整包 ERR_ID_CONFLICT，旁观者对象不落地、generation 不推进', () => {
    const { full, portable } = sameSourcePortable();
    const dst = new Kernel({ storage: new MemoryStorage() });
    dst.importFromExport(full);
    const genBefore = rawStorage(dst).getGeneration();

    const evil = clonePkg(portable);
    const target = firstLifecycleLink(evil);
    (target as any).object_id = randomUUID();
    // 旁观者：包内夹带一个全新合法对象，冲突时它也不得落地
    const bystander = makeNote('冲突包内的旁观者对象');
    evil.growth_records = [...(evil.growth_records as AnyObject[]), bystander];

    expect(() => dst.importFromExport(evil)).toThrow(/ERR_ID_CONFLICT|不一致|冲突|整包拒绝/);
    expect(rawStorage(dst).getGeneration()).toBe(genBefore);
    expect(rawStorage(dst).getObject(bystander.id) ?? null).toBeNull();
  });

  it('永久信封被篡改：portable 同 event_id 改 audit_token/source_class → 整包拒绝、generation 不推进', () => {
    const { full, portable } = sameSourcePortable();
    const dst = new Kernel({ storage: new MemoryStorage() });
    dst.importFromExport(full);
    const genBefore = rawStorage(dst).getGeneration();

    const evil1 = clonePkg(portable);
    evil1.event_triples!.envelopes[0].audit_token = randomUUID();
    expect(() => dst.importFromExport(evil1)).toThrow(/ERR_ID_CONFLICT|不一致|冲突|整包拒绝/);
    expect(rawStorage(dst).getGeneration()).toBe(genBefore);

    const evil2 = clonePkg(portable);
    (evil2.event_triples!.envelopes[0] as any).source_class = 'ai';
    expect(() => dst.importFromExport(evil2)).toThrow(/ERR_ID_CONFLICT|不一致|冲突|整包拒绝/);
    expect(rawStorage(dst).getGeneration()).toBe(genBefore);
  });

  it('纯函数：present→omitted 仅在 envelopeEqual&&linkEqual 时 skip_downgrade，任一为 false 即 conflict', () => {
    const present = { body_status: 'present' } as EventBody;
    const omitted = { body_status: 'omitted_by_export' } as EventBody;
    expect(classifyBodyTransition({
      existingBody: present, incomingBody: omitted, envelopeEqual: true, linkEqual: true,
    }).kind).toBe('skip_downgrade');
    expect(classifyBodyTransition({
      existingBody: present, incomingBody: omitted, envelopeEqual: false, linkEqual: true,
    }).kind).toBe('conflict');
    expect(classifyBodyTransition({
      existingBody: present, incomingBody: omitted, envelopeEqual: true, linkEqual: false,
    }).kind).toBe('conflict');
  });
});

describe('D3a-2-final-invariant-fix P0-2 文件端 meta 与 seq 分配器加载期闭合', () => {
  /** 造一个含导入存根的三层持久库（portable 导入 → omitted 占位 + stubs + meta） */
  function seededDirWithStubs(): { dir: string; storage: JsonFileStorage; tripleCount: number } {
    const dir = newDir();
    const storage = new JsonFileStorage(dir);
    const k = new Kernel({ storage });
    const portable = seedKernel(MemoryStorage).exportAll(); // portable 省略正文 → 存根事件
    k.importFromExport(portable);
    storage.flush();
    const tripleCount = storage.getEventTriples!().length;
    return { dir, storage, tripleCount };
  }

  function rewriteMeta(dir: string, mutate: (meta: any) => void): void {
    const mp = join(dir, 'storage-meta.json');
    const raw = JSON.parse(readFileSync(mp, 'utf-8')) as { data: any };
    mutate(raw.data);
    writeFileSync(mp, JSON.stringify(raw, null, 2), 'utf-8');
  }

  it('三层信封/存根已持久化但 storage-meta.json 缺失：重建必须 fail-closed，不回退事件数，且不改持久数据', () => {
    const { dir, tripleCount } = seededDirWithStubs();
    const envelopesPath = join(dir, 'event-envelopes.json');
    expect(existsSync(envelopesPath)).toBe(true);
    unlinkSync(join(dir, 'storage-meta.json'));
    expect(() => new JsonFileStorage(dir)).toThrow(/ERR_STORAGE_CORRUPT|storage-meta/);
    // 失败加载不修改任何持久数据：信封仍在、meta 仍缺
    expect(existsSync(envelopesPath)).toBe(true);
    expect(existsSync(join(dir, 'storage-meta.json'))).toBe(false);
    expect(tripleCount).toBeGreaterThan(0);
  });

  it('meta.nextEventSeq 小于信封 max+1：重建拒绝', () => {
    const { dir, tripleCount } = seededDirWithStubs();
    rewriteMeta(dir, (m) => { m.nextEventSeq = tripleCount - 1; });
    expect(() => new JsonFileStorage(dir)).toThrow(/ERR_STORAGE_CORRUPT|不一致/);
  });

  it('meta.nextEventSeq 大于信封 max+1：重建同样拒绝（不允许跳跃 seq）', () => {
    const { dir, tripleCount } = seededDirWithStubs();
    rewriteMeta(dir, (m) => { m.nextEventSeq = tripleCount + 2; });
    expect(() => new JsonFileStorage(dir)).toThrow(/ERR_STORAGE_CORRUPT|不一致/);
  });

  it('正常 portable 导入→销毁重建→追加内联事件，新事件 seq 正好接续三层信封；账本头与分配器一致', () => {
    const { dir, tripleCount } = seededDirWithStubs();
    const reloaded = new JsonFileStorage(dir);
    expect(reloaded.getLedgerHead!().next_event_seq).toBe(tripleCount);

    const n2 = makeNote('重建后续写的第二条');
    reloaded.insertObject(n2);
    reloaded.appendEvent(
      LedgerEventSchema.parse(createEvent('created', n2.id, 'note', 'user', 'user', { object: n2 })),
    );
    reloaded.flush();

    const triples = reloaded.getEventTriples!();
    const newEnv = triples.find((tr) => tr.envelope.event_id === reloaded.getAllEvents().at(-1)!.id)!;
    expect(newEnv.envelope.ledger_seq).toBe(tripleCount);
    expect(reloaded.getLedgerHead!().next_event_seq).toBe(tripleCount + 1);

    // 再重启一次仍然闭合（meta 已由正式事务写回）
    const again = new JsonFileStorage(dir);
    expect(again.getLedgerHead!().next_event_seq).toBe(tripleCount + 1);
  });

  it('真正的旧内联库（无任何三层文件、无 meta）仍允许从内联投影派生初始序号', () => {
    const dir = newDir();
    const s1 = new JsonFileStorage(dir);
    const n = makeNote('旧库内联事件');
    s1.insertObject(n);
    s1.appendEvent(
      LedgerEventSchema.parse(createEvent('created', n.id, 'note', 'user', 'user', { object: n })),
    );
    // 旧库场景：删掉 meta 与三层文件，只留内联账本和对象（模拟 D3a-1 之前的库）
    s1.flush();
    unlinkSync(join(dir, 'storage-meta.json'));
    for (const f of ['event-envelopes.json', 'event-links.json', 'event-bodies.json']) {
      const fp = join(dir, f);
      if (existsSync(fp)) unlinkSync(fp);
    }
    const reloaded = new JsonFileStorage(dir); // 不应抛错
    expect(reloaded.getLedgerHead!().next_event_seq).toBe(1);
  });
});
/* eslint-enable @typescript-eslint/no-explicit-any */

describe('hardening-5 P0-2 公开导入路径无关联信封白名单', () => {
  const NOW = '2026-09-14T08:00:00.000Z';
  function proj(
    type: Parameters<typeof createEvent>[0],
    objectType: Parameters<typeof createEvent>[2],
    payload: Record<string, unknown>,
    actor: 'user' | 'system' = 'user',
    source: 'user' | 'system' = 'user',
    seq = 0,
  ): EventTriple {
    const e = createEvent(type, randomUUID(), objectType, actor, source, payload);
    e.timestamp = NOW;
    return projectLegacyEvent(e, { ledgerSeq: seq, auditToken: randomUUID(), bodyId: randomUUID() });
  }
  function pkgOf(t: EventTriple, dropLink = false) {
    return {
      envelopes: [t.envelope],
      links: !dropLink && t.link ? [t.link] : [],
      bodies: t.body ? [t.body] : [],
    };
  }

  it('lifecycle/governance/conversation 伪造 has_link_body=false 且无 link → 整包拒绝', () => {
    const lifecycle = proj('updated', 'action', { before: { a: 1 }, after: { a: 2 }, changed_fields: ['a'] });
    const governance = proj('created', 'erasure_request', {
      request_status: 'recorded', execution_availability: 'unavailable_until_d3b',
      hard_delete: false, scope_kind: 'global', subject_ref: 'global',
      target_kinds: ['message'], expanded_target_kinds: ['message'],
      coverage_matrix_version: 'gp-erasure-matrix-v1', target_policy_version: 'gp-erasure-v1',
      cutoff_generation: 2, cutoff_event_seq: 5,
    });
    const conversation = proj('created', 'message', {
      thread_id: randomUUID(), role: 'user',
      provenance: { source: 'user', provider: null, model: null },
      turn_id: 'turn-1', reply_to: null, context_used_ref: null,
    });
    for (const [label, t] of [['lifecycle', lifecycle], ['governance', governance], ['conversation', conversation]] as const) {
      const forged = pkgOf({ ...t, envelope: { ...t.envelope, has_link_body: false }, link: null }, true);
      expect(() => validateImportTriplePackage(forged, 'portable'), label).toThrow(/无关联体/);
    }
  });

  it('合法 exported 无关联信封可导入；safe/audit_metadata 错配或携带 link 全部拒绝', () => {
    const exported = proj('exported', 'document', {
      object_count: 0, workspace_record_count: 0, governance_record_count: 0,
      event_count: 1, format: 'json',
    }, 'system', 'system');
    type Env = typeof exported.envelope;
    const forgeEnv = (patch: Partial<Env>): Env => ({ ...exported.envelope, ...patch } as Env);
    // 合法：portable 下无 link 无 body 通过
    expect(() => validateImportTriplePackage(pkgOf(exported, true), 'portable')).not.toThrow();

    // safe 类型缺失
    expect(() => validateImportTriplePackage(
      pkgOf({ ...exported, envelope: forgeEnv({ event_type_envelope_safe: null }) }, true),
      'portable',
    )).toThrow(/无关联体/);
    // audit_metadata 缺失
    expect(() => validateImportTriplePackage(
      pkgOf({ ...exported, envelope: forgeEnv({ audit_metadata: null }) }, true),
      'portable',
    )).toThrow(/无关联体/);
    // metadata_kind 与 safe 错配
    expect(() => validateImportTriplePackage(
      pkgOf({
        ...exported,
        envelope: forgeEnv({ audit_metadata: { ...(exported.envelope.audit_metadata as object), metadata_kind: 'import' } as Env['audit_metadata'] }),
      }, true),
      'portable',
    )).toThrow(/无关联体/);
    // export 族携带关联体（has_link_body=true + link，event_id 对齐信封以越过孤儿检查）
    const lifecycle = proj('updated', 'action', { before: { a: 1 }, after: { a: 2 }, changed_fields: ['a'] }, 'user', 'user', 1);
    const alignedLink = { ...(lifecycle.link as object), event_id: exported.envelope.event_id } as typeof lifecycle.link;
    expect(() => validateImportTriplePackage({
      envelopes: [forgeEnv({ has_link_body: true })],
      links: [alignedLink],
      bodies: [],
    }, 'portable')).toThrow(/不得携带关联体|无关联纯审计/);
  });
});
