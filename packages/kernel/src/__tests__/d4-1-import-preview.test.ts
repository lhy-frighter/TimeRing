/**
 * M3·D4-1 只读导入预览（kernel 层）。
 *
 * 验收要点（用户裁决）：
 *  - 预览调用**真实只读校验链**（与正式导入共用 preflight），不是"调 importer 再回滚"；
 *  - 预览**零写入**：不追加审计、不推进 generation、不创建任何持久文件；
 *  - 新格式/旧格式合法包均有真实预览；
 *  - 未知版本、畸形包、同 ID 异内容、已擦内容均被正确阻断；
 *  - 相同字节 + 相同目标状态 ⇒ 相同 content_digest（preview_id 无关）；
 *  - 目标库状态变化 ⇒ 摘要变化（"文件不变不代表导入仍安全"）。
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createHash, randomUUID } from 'crypto';
import { JsonFileStorage } from '../storage/json-file-storage';
import { MemoryStorage } from '../storage/memory-storage';
import { Kernel } from '../kernel';
import { createEvent, LedgerEventSchema } from '../schema/events';
import { AnyObjectSchema, type AnyObject } from '../schema/objects';
import { EXPORT_FORMAT_VERSION, EXPORT_FORMAT_VERSION_FIELD } from '../schema/import-triple';

const TMP: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-d4-1-'));
  TMP.push(d);
  return d;
}
function cleanupAll(): void {
  for (const d of TMP.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

/** 逐文件 SHA（零写入断言用） */
function treeSha(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string): void => {
    let names: string[];
    try { names = readdirSync(d); } catch { return; }
    for (const name of names.sort()) {
      const p = join(d, name);
      const r = rel ? rel + '/' + name : name;
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p, r);
      else out[r] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(dir, '');
  return out;
}

function seed(storage: JsonFileStorage | MemoryStorage): Kernel {
  const now = '2026-10-29T00:00:00.000Z';
  const note = AnyObjectSchema.parse({
    id: randomUUID(),
    type: 'note',
    content: 'D4-1 预览用例正文',
    status: 'active',
    tags: [],
    confidence: null,
    context_refs: [],
    created_at: now,
    updated_at: now,
    source: 'user',
  }) as AnyObject;
  storage.insertObject(note);
  storage.appendEvent(
    LedgerEventSchema.parse(createEvent('created', note.id, 'note', 'user', 'user', { object: note })),
  );
  return new Kernel({ storage });
}

describe('D4-1 预览：新格式与旧格式合法包', () => {
  it('新格式包（显式格式版本）产出真实预览，统计与摘要齐备', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'full_audit' });
    expect(pkg.export_format_version).toBe(EXPORT_FORMAT_VERSION);

    const dir = tempDir();
    const storage = new JsonFileStorage(dir);
    const dst = new Kernel({ storage });
    const p = dst.previewImportFromExport(pkg);

    expect(p.export_format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(p.export_format_source).toBe('explicit');
    expect(p.export_mode).toBe('full_audit');
    expect(p.conflict_policy).toBe('abort');
    expect(p.objects_to_insert).toBeGreaterThan(0);
    expect(p.events_to_append).toBeGreaterThan(0);
    expect(p.counts_by_type.length).toBeGreaterThan(0);
    expect(p.content_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    cleanupAll();
  });

  it('旧格式包（缺格式版本字段）同样产出真实预览，来源为 legacy_absent', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const full = src.exportAll({ mode: 'full_audit' });
    const legacy = { ...full } as Record<string, unknown>;
    delete legacy[EXPORT_FORMAT_VERSION_FIELD];

    const dst = new Kernel({ storage: new JsonFileStorage(tempDir()) });
    const p = dst.previewImportFromExport(legacy);
    expect(p.export_format_source).toBe('legacy_absent');
    expect(p.objects_to_insert).toBeGreaterThan(0);
    cleanupAll();
  });

  it('portable 包预览标注 portable 并报告内容的省略数（不冒充完整备份）', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const portable = src.exportAll({ mode: 'portable' });
    const dst = new Kernel({ storage: new JsonFileStorage(tempDir()) });
    const p = dst.previewImportFromExport(portable);
    expect(p.export_mode).toBe('portable');
    // present 正文被省略不进入 bodies，导入侧以 omitted 占位计
    expect(p.content_body_omitted).toBeGreaterThanOrEqual(0);
    cleanupAll();
  });
});

describe('D4-1 预览：零写入', () => {
  it('成功预览：目标库逐文件 SHA 不变、generation 不变', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'full_audit' });

    const dir = tempDir();
    const storage = new JsonFileStorage(dir);
    const dst = new Kernel({ storage });
    const before = treeSha(dir);
    const genBefore = storage.getGeneration();

    dst.previewImportFromExport(pkg);

    expect(treeSha(dir)).toEqual(before);
    expect(storage.getGeneration()).toBe(genBefore);
    cleanupAll();
  });

  it('重复预览不产生任何副作用（多次调用后仍零写入）', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'full_audit' });

    const dir = tempDir();
    const storage = new JsonFileStorage(dir);
    const dst = new Kernel({ storage });
    const before = treeSha(dir);
    const genBefore = storage.getGeneration();

    dst.previewImportFromExport(pkg);
    dst.previewImportFromExport(pkg);
    dst.previewImportFromExport(pkg);

    expect(treeSha(dir)).toEqual(before);
    expect(storage.getGeneration()).toBe(genBefore);
    cleanupAll();
  });

  it('失败预览同样零写入（畸形包）', () => {
    const dir = tempDir();
    const storage = new JsonFileStorage(dir);
    const dst = new Kernel({ storage });
    const before = treeSha(dir);
    const genBefore = storage.getGeneration();

    expect(() => dst.previewImportFromExport({ schema_version: 4, event_triples: { envelopes: 'x' } }))
      .toThrow();

    expect(treeSha(dir)).toEqual(before);
    expect(storage.getGeneration()).toBe(genBefore);
    cleanupAll();
  });
});

describe('D4-1 预览：阻断路径', () => {
  it('未知/未来版本被阻断（不猜测降级）', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'full_audit' });
    const dst = new Kernel({ storage: new JsonFileStorage(tempDir()) });

    for (const bad of [EXPORT_FORMAT_VERSION + 1, 999, '2', 0, -1, 1.5, true, null]) {
      const evil = { ...pkg, [EXPORT_FORMAT_VERSION_FIELD]: bad };
      expect(() => dst.previewImportFromExport(evil), 'bad=' + JSON.stringify(bad)).toThrow();
    }
    cleanupAll();
  });

  it('畸形包被阻断（event_triples 结构非法）', () => {
    const dst = new Kernel({ storage: new JsonFileStorage(tempDir()) });
    expect(() => dst.previewImportFromExport({
      schema_version: 4, export_mode: 'portable', event_triples: { envelopes: [{}, {}] },
    })).toThrow();
    cleanupAll();
  });

  it('同 ID 异内容被阻断（与正式导入同一判据）', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'full_audit' });

    const dir = tempDir();
    const storage = new JsonFileStorage(dir);
    const dst = new Kernel({ storage });
    dst.importFromExport(pkg); // 先建立同 id 现场

    const tampered = JSON.parse(JSON.stringify(pkg)) as Record<string, unknown>;
    const growth = tampered.growth_records as Array<Record<string, unknown>>;
    growth[0] = { ...growth[0], content: '被篡改的正文' };

    expect(() => dst.previewImportFromExport(tampered)).toThrow(/ERR_ID_CONFLICT|同 id 异内容/);
    cleanupAll();
  });

  it('已擦内容被阻断（ERR_CONTENT_ERASED，预览不得绕过）', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const fullGood = src.exportAll({ mode: 'full_audit' });

    const dir = tempDir();
    const storage = new JsonFileStorage(dir);
    const dst = new Kernel({ storage });

    // 先以 redacted 变体建立擦除终态
    const redacted = JSON.parse(JSON.stringify(fullGood)) as Record<string, unknown>;
    const et = redacted.event_triples as { bodies?: Array<Record<string, unknown>> };
    et.bodies = (et.bodies ?? []).map((b) => ({
      ...b, body_status: 'redacted', payload: null, content_sha256: null,
      redacted_at: '2026-10-29T00:00:00.000Z',
    }));
    dst.importFromExport(redacted);

    const genBefore = storage.getGeneration();
    expect(() => dst.previewImportFromExport(fullGood)).toThrow(/ERR_CONTENT_ERASED|擦除/);
    expect(storage.getGeneration()).toBe(genBefore);
    cleanupAll();
  });

  it('同 id 全同内容时预览显示为幂等跳过（不是新增）', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'full_audit' });

    const dir = tempDir();
    const dst = new Kernel({ storage: new JsonFileStorage(dir) });
    dst.importFromExport(pkg);

    const p = dst.previewImportFromExport(pkg);
    expect(p.objects_to_insert).toBe(0);
    expect(p.events_to_append).toBe(0);
    expect(p.objects_skipped_same).toBeGreaterThan(0);
    expect(p.events_skipped_same).toBeGreaterThan(0);
    cleanupAll();
  });
});

describe('D4-1 预览：内容摘要稳定性与目标状态绑定', () => {
  it('相同字节 + 相同目标状态 ⇒ 相同 content_digest', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'full_audit' });

    const dstA = new Kernel({ storage: new JsonFileStorage(tempDir()) });
    const dstB = new Kernel({ storage: new JsonFileStorage(tempDir()) });
    const a = dstA.previewImportFromExport(pkg);
    const b = dstB.previewImportFromExport(pkg);

    // 两个全新的空库：同一份包 ⇒ 同摘要
    expect(a.content_digest).toBe(b.content_digest);
    cleanupAll();
  });

  it('摘要不含 preview_id（随机值不参与比较）', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'full_audit' });
    const dst = new Kernel({ storage: new JsonFileStorage(tempDir()) });

    const a = dst.previewImportFromExport(pkg);
    const b = dst.previewImportFromExport(pkg);
    // 同一实例重复预览：摘要必须稳定
    expect(a.content_digest).toBe(b.content_digest);
    // 预览结果里不存在 preview_id 字段（那是主进程侧的不透明句柄）
    expect(Object.prototype.hasOwnProperty.call(a, 'preview_id')).toBe(false);
    cleanupAll();
  });

  it('目标库状态变化 ⇒ 摘要变化（文件不变不代表导入仍安全）', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'full_audit' });

    const dst = new Kernel({ storage: new JsonFileStorage(tempDir()) });
    const before = dst.previewImportFromExport(pkg);
    expect(before.objects_to_insert).toBeGreaterThan(0);

    // 目标库先导入同一份包（库状态改变），再来预览同一份字节
    dst.importFromExport(pkg);
    const after = dst.previewImportFromExport(pkg);

    expect(after.objects_to_insert).toBe(0);
    expect(after.content_digest).not.toBe(before.content_digest);
    cleanupAll();
  });

  it('摘要不因内存实例不同而漂移（无随机成分）', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'full_audit' });

    const dir = tempDir();
    const s1 = new JsonFileStorage(dir);
    const k1 = new Kernel({ storage: s1 });
    const one = k1.previewImportFromExport(pkg);

    // 同一目录重建实例（模拟重启后同库状态）
    const s2 = new JsonFileStorage(dir);
    const k2 = new Kernel({ storage: s2 });
    const two = k2.previewImportFromExport(pkg);

    expect(two.content_digest).toBe(one.content_digest);
    cleanupAll();
  });
});
