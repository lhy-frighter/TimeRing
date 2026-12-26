/**
 * M4 Step 4A 复核 closeout：知识来源完整性（P0-2 / P0-3 / 小项 1）。
 *
 * 背景复核结论（生产 bundle 探针）：跨字段约束此前只挂在 KnowledgeUnitSchema
 * （superRefine），而判别联合 AnyObjectSchema 用的是未收紧的 KnowledgeUnitBaseSchema；
 * JSON/Markdown 导入、存储重解析、迁移等生产入口都走 AnyObjectSchema，因此
 * 「顶层 source_document_ids=[A] + 嵌套 source_locations[].source_document_id=B」
 * 的篡改包能绕过校验写入。修复后跨字段约束提升到 AnyObjectSchema 顶层，
 * 两条导入路径都必须整包拒绝且零写入。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { MemoryStorage } from '../storage/memory-storage';
import { Kernel } from '../kernel';
import { AnyObjectSchema } from '../schema/objects';
import { buildObjectFile } from '../export/markdown-export';
import { parseObjectFile } from '../export/markdown-import';

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-kbsi-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const DOC_A = randomUUID();
const DOC_B = randomUUID();
const NOW = '2026-09-10T00:00:00.000Z';

function validKnowledgeUnit(): Record<string, unknown> {
  return {
    id: randomUUID(),
    type: 'knowledge_unit',
    content: '先画变量关系图，把模型假设写清楚，再开始检验模型',
    status: 'active',
    tags: [],
    confidence: null,
    knowledge_kind: 'method',
    source_document_ids: [DOC_A],
    source_locations: [
      {
        source_document_id: DOC_A,
        line_number: 3,
        char_position: 12,
        excerpt: '先画变量关系图，把模型假设写清楚',
        source_digest: 'a'.repeat(64),
      },
    ],
    knowledge_status: 'confirmed',
    series_id: randomUUID(),
    version: 1,
    revision_of: null,
    applicability: '',
    limitations: '',
    counter_evidence_ids: [],
    confirmed_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    source: 'user',
  };
}

/** 把嵌套出处指向另一个未登记来源（顶层仍只登记 A）。 */
function tamperedKnowledgeUnit(): Record<string, unknown> {
  const u = validKnowledgeUnit() as Record<string, unknown>;
  const locs = u.source_locations as Array<Record<string, unknown>>;
  locs[0].source_document_id = DOC_B;
  return u;
}

function emptyStoreCount(k: Kernel): number {
  const st = (k as unknown as { storage: { getAllObjects(): unknown[] } }).storage;
  return st.getAllObjects().length;
}

describe('M4 Step 4A 知识来源完整性（跨字段约束进入 AnyObjectSchema）', () => {
  it('S1 合法知识单元通过 AnyObjectSchema（嵌套出处已登记）', () => {
    const r = AnyObjectSchema.safeParse(validKnowledgeUnit());
    expect(r.success).toBe(true);
  });

  it('S2 篡改包被拒：嵌套 source_document_id 不在顶层 source_document_ids', () => {
    const r = AnyObjectSchema.safeParse(tamperedKnowledgeUnit());
    expect(r.success).toBe(false);
    if (!r.success) {
      const msg = JSON.stringify(r.error.issues);
      expect(msg).toContain('source_locations');
    }
  });

  it('S3 JSON 导入反例：整包拒绝且零写入', () => {
    const k = new Kernel({ storage: new MemoryStorage() });
    const before = emptyStoreCount(k);
    expect(() =>
      k.importFromExport({ schema_version: 1, raw_materials: [tamperedKnowledgeUnit()] } as never),
    ).toThrow();
    expect(emptyStoreCount(k)).toBe(before);
  });

  it('S4 JSON 导入正例：合法知识单元可导入（守卫不放行非法、也不误杀合法）', () => {
    const k = new Kernel({ storage: new MemoryStorage() });
    const before = emptyStoreCount(k);
    const s = k.importFromExport({ schema_version: 1, raw_materials: [validKnowledgeUnit()] } as never);
    expect(s.objects_inserted).toBe(1);
    expect(emptyStoreCount(k)).toBe(before + 1);
  });

  it('S5 Markdown 导入反例：真实导出格式被篡改后不得落库', () => {
    const built = buildObjectFile(tamperedKnowledgeUnit());
    const content = typeof built === 'string' ? built : String((built as { content?: unknown }).content ?? '');
    const dir = newDir();
    const path = join(dir, 'objects', 'tampered.md');
    const parsed = parseObjectFile(path, content) as { ok?: boolean; object?: unknown };
    if (parsed && parsed.ok && parsed.object) {
      // 解析器放行了 → 必须在导入门被拒（AnyObjectSchema 顶层跨字段约束）
      const k = new Kernel({ storage: new MemoryStorage() });
      const before = emptyStoreCount(k);
      expect(() =>
        k.importFromExport({ schema_version: 1, raw_materials: [parsed.object] } as never),
      ).toThrow();
      expect(emptyStoreCount(k)).toBe(before);
    } else {
      // 解析器本身拒绝（同样满足「整包拒绝且零写入」）
      expect(parsed && parsed.ok).toBeFalsy();
    }
  });

  it('S6 小项：创建集合传入非空 member_unit_ids 必须显式拒绝（不静默丢弃）', async () => {
    const { CreateKnowledgeCollectionInputSchema } = await import('../schema/domain-knowledge');
    const bad = {
      title: '集合',
      member_unit_ids: [randomUUID()],
    };
    expect(CreateKnowledgeCollectionInputSchema.safeParse(bad).success).toBe(false);
    expect(CreateKnowledgeCollectionInputSchema.safeParse({ title: '集合' }).success).toBe(true);
  });
});
