/**
 * M4 步 2 集中收口（m15038）边界单测：
 *  - §3 便携出口与导入的同一来源边界：导出同时排除来源对象与来源关联体（含文件名/授权状态）；
 *    仅携带来源关联体（无来源对象）的包、以及携带来源对象的包，导入都必须整包拒绝、零写入。
 * 不依赖 Electron。登记走存储层 commitDomain（与主进程 gp:data:ics-read 同一生产路径）。
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStorage } from '../storage/memory-storage';
import { JsonFileStorage } from '../storage/json-file-storage';
import type { DomainCommitRequest, DomainCommitResult } from '../storage/adapter';
import { Kernel } from '../kernel';
import { buildSourceEvidenceRegistration, buildSourceAuthorizationRegistration } from '../schema/domain-source';
import type { AnyObject } from '../schema/objects';
import type { LedgerEvent } from '../schema/events';

const SOURCE_ID = 'ics:0123456789abcdef';
const CONTENT_VERSION = 'a'.repeat(64);

type CommitStore = { commitDomain: (req: DomainCommitRequest) => DomainCommitResult };


function registerSources(store: CommitStore): void {
  const evidence = buildSourceEvidenceRegistration(
    {
      source_id: SOURCE_ID,
      content_version: CONTENT_VERSION,
      adapter: 'local-ics',
      account_id: 'local-file',
      display_name: 'calendar-a.ics',
      scopes: ['calendar.events.read'],
      entries: [
        {
          uid: 'ev-1',
          title: '数学建模答疑（A）',
          start: '2026-11-17T05:00:00.000Z',
          end: null,
          all_day: false,
          interpretable: true,
          counted: true,
          unsupported_reason: null,
        },
      ],
      content_sha256: CONTENT_VERSION,
      event_count: 1,
    },
    new Date('2026-11-14T10:00:00.000Z'),
  );
  const auth = buildSourceAuthorizationRegistration(
    {
      source_id: SOURCE_ID,
      content_version: CONTENT_VERSION,
      adapter: 'local-ics',
      account_id: 'local-file',
      display_name: 'calendar-a.ics',
      scopes: ['calendar.events.read'],
    },
    new Date('2026-11-14T10:00:00.000Z'),
  );
  store.commitDomain({
    command: 'TestRegisterSources',
    idempotencyKey: 'test-register-sources-1',
    fingerprint: 'fp-register-1',
    upsertObjects: [...evidence.objects, ...auth.objects] as AnyObject[],
    appendEvents: [...evidence.events, ...auth.events] as LedgerEvent[],
  });
}

function seedOneNote(store: CommitStore): void {
  const at = '2026-11-14T09:00:00.000Z';
  store.commitDomain({
    command: 'TestSeedNote',
    idempotencyKey: 'test-seed-note-1',
    fingerprint: 'fp-seed-note-1',
    upsertObjects: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        created_at: at,
        updated_at: at,
        source: 'user',
        confidence: null,
        tags: [],
        type: 'note',
        status: 'active',
        title: '基线笔记',
        content: '基线内容',
      } as unknown as AnyObject,
    ],
    appendEvents: [] as LedgerEvent[],
  });
}

type Pkg = {
  growth_records: Array<Record<string, unknown>>;
  workspace_records: Array<Record<string, unknown>>;
  governance_records: Array<Record<string, unknown>>;
  event_triples?: { envelopes: unknown[]; links: Array<Record<string, unknown>>; bodies: unknown[] };
};

describe('M4 步 2 集中收口：来源证据/授权边界', () => {
  it('导出（portable 与 full_audit）都排除来源对象与来源关联体', () => {
    const store = new MemoryStorage();
    registerSources(store);
    const k = new Kernel({ storage: store });

    for (const mode of ['portable', 'full_audit'] as const) {
      const pkg = k.exportAll({ mode }) as unknown as Pkg;
      const json = JSON.stringify(pkg);
      expect(json.includes('source_evidence')).toBe(false);
      expect(json.includes('source_authorization')).toBe(false);
      expect(json.includes(SOURCE_ID)).toBe(false);
      expect(json.includes('数学建模答疑（A）')).toBe(false);
      expect(json.includes('calendar-a.ics')).toBe(false);
      expect(pkg.workspace_records.some((o) => o.type === 'source_evidence')).toBe(false);
      expect(pkg.governance_records.some((o) => o.type === 'source_authorization')).toBe(false);
      expect((pkg.event_triples?.links ?? []).some((l) => l.link_kind === 'source')).toBe(false);
    }
  });

  it('仅携带来源关联体（完整合法 source triple、无来源对象）的包：命中来源专门门、整包拒绝、零写入', () => {
    // 用真实生产路径构造**结构完整、三层闭合**的 source triple（信封+关联体，body=null），
    // 使其先通过三层引用闭合校验，从而精确命中 kernel 的「来源关联体」专门策略门，
    // 而不是被更早的孤儿 link 校验拦截（那无法证明来源门生效）。
    const srcStore = new MemoryStorage();
    seedOneNote(srcStore);
    registerSources(srcStore);
    const srcKernel = new Kernel({ storage: srcStore });
    const pkg = srcKernel.exportAll({ mode: 'full_audit' }) as unknown as Pkg;
    // exportAll 已按来源边界排除 source 三元组；这里把**完整**三层（含 source）原样塞回，
    // 模拟「包里带着来源关联体（以及对应信封）」的篡改/越权包。
    const all = srcStore.getEventTriples();
    pkg.event_triples = {
      envelopes: all.map((t) => t.envelope),
      links: all.filter((t) => t.link !== null).map((t) => t.link as Record<string, unknown>),
      bodies: all.filter((t) => t.body !== null).map((t) => t.body as Record<string, unknown>),
    };
    // 该包必须真的含有 source 关联体（否则说明夹具失效）。
    expect((pkg.event_triples?.links ?? []).some((l) => l.link_kind === 'source')).toBe(true);

    // 目标库保持全新（不预置与包内同 id 的对象，避免 ERR_ID_CONFLICT 抢先于来源门），
    // 这样「导入失败后仍为空」即可证明来源门在任何写入发生前整包拒绝。
    const dstStore = new MemoryStorage();
    const dst = new Kernel({ storage: dstStore });
    const before = snapshotOf(dstStore);
    let thrown: unknown = null;
    try { dst.importFromExport(pkg as never); } catch (e) { thrown = e; }
    expect(thrown).not.toBeNull();
    // 命中来源专门门：稳定码 ERR_IMPORT_INVALID（不是三层闭合的孤儿/结构错误）。
    const code = (thrown as { code?: string } | null)?.code;
    expect(code).toBe('ERR_IMPORT_INVALID');
    // 零写入：对象、generation、事件三层、proposal、幂等台账全部不变。
    expect(snapshotOf(dstStore)).toEqual(before);
  });

  it('携带来源对象的包：导入整包拒绝、零写入', () => {
    const srcStore = new JsonFileStorage(tempDir());
    registerSources(srcStore);
    const src = new Kernel({ storage: srcStore });
    const pkg = src.exportAll({ mode: 'full_audit' }) as unknown as Pkg;
    // 正常导出已排除来源对象；这里手工塞回一个，模拟篡改/旧版本包。
    pkg.workspace_records = [
      ...pkg.workspace_records,
      {
        id: '44444444-4444-4444-8444-444444444444',
        created_at: '2026-11-14T10:00:00.000Z',
        updated_at: '2026-11-14T10:00:00.000Z',
        source: 'system',
        confidence: null,
        tags: [],
        type: 'source_evidence',
        status: 'active',
        source_id: SOURCE_ID,
        content_version: CONTENT_VERSION,
        adapter: 'local-ics',
        account_id: 'local-file',
        display_name: 'calendar-a.ics',
        scopes: ['calendar.events.read'],
        entries: [],
        content_sha256: CONTENT_VERSION,
        event_count: 1,
      },
    ];

    const dstStore = new MemoryStorage();
    const dst = new Kernel({ storage: dstStore });
    const before = dstStore.getAllObjects().length;
    expect(() => dst.importFromExport(pkg as never)).toThrow();
    expect(dstStore.getAllObjects().length).toBe(before);
  });
});

/** 导入前后全现场快照：对象、generation、事件三层、proposal、幂等台账，任一变化即失败。 */
function snapshotOf(store: MemoryStorage): Record<string, unknown> {
  const triples = typeof store.getEventTriples === 'function' ? store.getEventTriples() : [];
  return {
    objects: store.getAllObjects().map((o) => o.id).sort(),
    generation: typeof store.getGeneration === 'function' ? store.getGeneration() : null,
    envelopes: triples.map((t) => t.envelope.event_id).sort(),
    links: triples.filter((t) => t.link !== null).map((t) => (t.link as { event_id: string }).event_id).sort(),
    bodies: triples.filter((t) => t.body !== null).map((t) => (t.body as { event_id: string }).event_id).sort(),
    proposals: typeof store.getProposalRecords === 'function'
      ? store.getProposalRecords().map((p) => p.id).sort()
      : [],
    idem: typeof store.getIdempotencyKeys === 'function' ? store.getIdempotencyKeys().slice().sort() : [],
  };
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gp-src-boundary-'));
}
