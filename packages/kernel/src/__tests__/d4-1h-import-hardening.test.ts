/**
 * M3·D4 导入 hardening（复核报告四项 + D4-2 P10c 缺口）。
 *
 * 覆盖：
 *  1. 包级严格识别：`{}`/`[]`/`schema_version:"4"`/`4.5`/`99` 全部拒绝；
 *  2. 逐记录判定摘要：计数相同但操作身份不同 ⇒ 摘要必须不同；
 *     restore 与 append 分开统计；
 *  3. legacy proposal 确定性转换：同包重复预览稳定、导入后可幂等重导；
 *  4. 脱敏：恶意 id 携带路径/正文哨兵时，错误文案不泄漏（主进程映射层）。
 */
import { describe, it, expect } from 'vitest';

/** 断言抛出的是指定稳定码（StorageError.code），而非匹配 message 文本 */
function expectCode(fn: () => unknown, pattern: RegExp): void {
  let caught: unknown = null;
  try { fn(); } catch (e) { caught = e; }
  expect(caught, '应当抛出错误').not.toBeNull();
  const code = String((caught as { code?: string })?.code || '');
  expect(code, 'code=' + code).toMatch(pattern);
}
import { MemoryStorage } from '../storage/memory-storage';
import { JsonFileStorage } from '../storage/json-file-storage';
import { Kernel } from '../kernel';
import { createEvent, LedgerEventSchema } from '../schema/events';
import { AnyObjectSchema, type AnyObject } from '../schema/objects';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createRequire } from 'module';
import { REPO_ROOT } from './repo-root';

const nodeRequire = createRequire(import.meta.url);
const errMod = nodeRequire(
  join(REPO_ROOT, 'electron', 'lib', 'transfer', 'import-error-messages.cjs'),
) as {
  toImportErrorEnvelope: (
    err: unknown, fallbackCode?: string,
  ) => { ok: false; code: string; message: string };
  IMPORT_ERROR_MESSAGES: Record<string, string>;
  IMPORT_ERROR_FALLBACK_MESSAGE: string;
};

const TMP: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-d4h-'));
  TMP.push(d);
  return d;
}
function cleanupAll(): void {
  for (const d of TMP.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

function makeNote(content: string): AnyObject {
  const now = '2026-10-30T00:00:00.000Z';
  return AnyObjectSchema.parse({
    id: randomUUID(), type: 'note', content, status: 'active', tags: [],
    confidence: null, context_refs: [], created_at: now, updated_at: now, source: 'user',
  }) as AnyObject;
}

function kernelWith(notes: AnyObject[]): Kernel {
  const s = new MemoryStorage();
  for (const n of notes) {
    s.insertObject(n);
    s.appendEvent(LedgerEventSchema.parse(
      createEvent('created', n.id, 'note', 'user', 'user', { object: n }),
    ));
  }
  return new Kernel({ storage: s });
}

/* ═══ 1. 包级严格识别 ═══ */
describe('D4-1h 包级严格识别', () => {
  it('{} 被拒绝（不得伪装成"导入 0 条"）', () => {
    const k = new Kernel({ storage: new MemoryStorage() });
    expectCode(() => k.previewImportFromExport({}), /ERR_IMPORT_SCHEMA_INVALID|ERR_IMPORT_PACKAGE_INVALID/);
    expect(() => k.importFromExport({})).toThrow();
  });

  it('[] 被拒绝（顶层必须是对象）', () => {
    const k = new Kernel({ storage: new MemoryStorage() });
    expectCode(() => k.previewImportFromExport([]), /ERR_IMPORT_PACKAGE_INVALID/);
  });

  it('schema_version 缺失被拒绝', () => {
    const k = new Kernel({ storage: new MemoryStorage() });
    expectCode(() => k.previewImportFromExport({ growth_records: [] }), /ERR_IMPORT_SCHEMA_INVALID/);
  });

  it('schema_version:"4"（字符串）被拒绝，不落到 legacy 静默忽略 event_triples', () => {
    const src = kernelWith([makeNote('x')]);
    const pkg = src.exportAll({ mode: 'full_audit' });
    const k = new Kernel({ storage: new MemoryStorage() });
    expectCode(() => k.previewImportFromExport({ ...pkg, schema_version: '4' }), /ERR_IMPORT_SCHEMA_INVALID/);
  });

  it('schema_version:4.5（非整数）被拒绝', () => {
    const src = kernelWith([makeNote('x')]);
    const pkg = src.exportAll({ mode: 'full_audit' });
    const k = new Kernel({ storage: new MemoryStorage() });
    expectCode(() => k.previewImportFromExport({ ...pkg, schema_version: 4.5 }), /ERR_IMPORT_SCHEMA_INVALID/);
  });

  it('schema_version:99（未来版本）被拒绝，不猜测降级', () => {
    const src = kernelWith([makeNote('x')]);
    const pkg = src.exportAll({ mode: 'full_audit' });
    const k = new Kernel({ storage: new MemoryStorage() });
    expectCode(() => k.previewImportFromExport({ ...pkg, schema_version: 99 }), /ERR_IMPORT_SCHEMA_UNSUPPORTED/);
  });

  it('schema_version:0 / 负数被拒绝', () => {
    const src = kernelWith([makeNote('x')]);
    const pkg = src.exportAll({ mode: 'full_audit' });
    const k = new Kernel({ storage: new MemoryStorage() });
    for (const v of [0, -1]) {
      expectCode(() => k.previewImportFromExport({ ...pkg, schema_version: v }), /ERR_IMPORT_SCHEMA_UNSUPPORTED/);
    }
  });

  it('v4 包缺 event_triples 被拒绝', () => {
    const k = new Kernel({ storage: new MemoryStorage() });
    expectCode(() => k.previewImportFromExport({ schema_version: 4 }), /ERR_IMPORT_PACKAGE_INVALID/);
  });

  it('legacy 包无任何可识别桶被拒绝', () => {
    const k = new Kernel({ storage: new MemoryStorage() });
    expectCode(() => k.previewImportFromExport({ schema_version: 2 }), /ERR_IMPORT_PACKAGE_INVALID/);
  });

  it('合法 v4 包仍可预览（不放宽正确路径）', () => {
    const src = kernelWith([makeNote('ok')]);
    const pkg = src.exportAll({ mode: 'full_audit' });
    const dst = new Kernel({ storage: new MemoryStorage() });
    const p = dst.previewImportFromExport(pkg);
    expect(p.objects_to_insert).toBeGreaterThan(0);
  });

  it('合法 legacy 包仍可预览（v1 带 raw_materials）', () => {
    const note = makeNote('legacy');
    const k = new Kernel({ storage: new MemoryStorage() });
    const p = k.previewImportFromExport({ schema_version: 1, raw_materials: [note] });
    expect(p.objects_to_insert).toBe(1);
  });
});

/* ═══ 2. 逐记录判定摘要 ═══ */
describe('D4-1h 逐记录判定摘要', () => {
  it('计数相同、类型相同，但操作对象不同 ⇒ 摘要必须不同', () => {
    const noteA = makeNote('A 的正文');
    const noteB = makeNote('B 的正文');
    const pkg = kernelWith([noteA, noteB]).exportAll({ mode: 'full_audit' });

    // 场景 A：库中有 B ⇒ A 新增、B 跳过
    const dstA = kernelWith([noteB]);
    const pA = dstA.previewImportFromExport(pkg);

    // 场景 B：库中有 A ⇒ B 新增、A 跳过
    const dstB = kernelWith([noteA]);
    const pB = dstB.previewImportFromExport(pkg);

    // 计数与类型分布完全相同
    expect(pA.objects_to_insert).toBe(pB.objects_to_insert);
    expect(pA.objects_skipped_same).toBe(pB.objects_skipped_same);
    expect(JSON.stringify(pA.counts_by_type)).toBe(JSON.stringify(pB.counts_by_type));
    // 但摘要必须不同（这是 D4-1h 的核心修复）
    expect(pA.content_digest).not.toBe(pB.content_digest);
  });

  it('同现场重复预览摘要稳定（规范化排序生效）', () => {
    const notes = [makeNote('n1'), makeNote('n2'), makeNote('n3')];
    const pkg = kernelWith(notes).exportAll({ mode: 'full_audit' });
    const dst = kernelWith([]);
    const a = dst.previewImportFromExport(pkg);
    const b = dst.previewImportFromExport(pkg);
    expect(a.content_digest).toBe(b.content_digest);
  });

  it('restore 与 append 分开统计（补全不计入 events_to_append）', () => {
    const src = kernelWith([makeNote('补全目标')]);
    const portable = src.exportAll({ mode: 'portable' });
    const full = src.exportAll({ mode: 'full_audit' });

    const dst = kernelWith([]);
    dst.importFromExport(portable); // 目标库此时是 omitted 占位
    const p = dst.previewImportFromExport(full);

    // full 相对 portable 的差异主要是"补全 present 正文"，不是新增事件。
    // 注意：每次 exportAll 都会追加一条 exported 审计事件，因此 full 包比 portable
    // 包**多一个真实新事件**，events_to_append 至少为 1 是正常的。
    // 关键断言：补全被**单独**统计，且未被算进 events_to_append。
    expect(p.content_bodies_to_restore).toBeGreaterThan(0);
    const envFull = (full.event_triples?.envelopes ?? []).length;
    const envPortable = (portable.event_triples?.envelopes ?? []).length;
    // 真实新增事件数 = 两包信封数差（本场景为 1，即那条 exported 审计事件）
    expect(p.events_to_append).toBe(Math.max(0, envFull - envPortable));
    // 若补全被误计入 append，该值会包含补全数量（> 1）
    expect(p.events_to_append).toBeLessThanOrEqual(1);
  });

  it('补全前态变化会改变摘要（前态参与绑定）', () => {
    const src = kernelWith([makeNote('前态')]);
    const portable = src.exportAll({ mode: 'portable' });
    const full = src.exportAll({ mode: 'full_audit' });

    const dst = kernelWith([]);
    dst.importFromExport(portable);
    const before = dst.previewImportFromExport(full);

    // 目标库补全后再预览：不再需要补全 ⇒ 摘要在 restored 维度上不同
    dst.importFromExport(full);
    const after = dst.previewImportFromExport(full);
    expect(after.content_bodies_to_restore).toBe(0);
    expect(after.content_digest).not.toBe(before.content_digest);
  });

  it('包外对象变化不改变摘要（不误拒）', () => {
    const noteA = makeNote('包内');
    const pkg = kernelWith([noteA]).exportAll({ mode: 'full_audit' });
    const dst = kernelWith([]);

    const before = dst.previewImportFromExport(pkg);
    // 往目标库加一个**不在包内**的对象
    const outsider = makeNote('包外');
    (dst as unknown as { storage: MemoryStorage }).storage.insertObject(outsider);
    const after = dst.previewImportFromExport(pkg);

    expect(after.content_digest).toBe(before.content_digest);
  });
});

/* ═══ 3. legacy proposal 确定性转换 ═══ */
describe('D4-1h legacy proposal 确定性转换', () => {
  function legacyProposalPkg(): Record<string, unknown> {
    const actionId = randomUUID();
    return {
      schema_version: 1,
      raw_materials: [],
      proposals: [{
        id: randomUUID(),
        object_type: 'action',
        proposed_object: {
          id: actionId,
          type: 'action',
          title: 'legacy 提案行动',
          description: '',
          due_date: null,
          parent_goal_id: null,
          why_ref_ids: [],
          commitment_ref_id: null,
          related_question_ids: [],
          status: 'active',
          tags: [],
          confidence: null,
          created_at: '2026-09-01T00:00:00.000Z',
          updated_at: '2026-09-02T00:00:00.000Z',
          source: 'user',
        },
        rationale: '理由',
        impact: 'low',
        proposal_status: 'pending',
        created_at: '2026-09-01T00:00:00.000Z',
      }],
    };
  }

  it('同一包重复预览摘要稳定（不读系统时间）', () => {
    const pkg = legacyProposalPkg();
    const k1 = new Kernel({ storage: new MemoryStorage() });
    const a = k1.previewImportFromExport(pkg);
    const t0 = Date.now();
    while (Date.now() - t0 < 10) { /* 等时间前进 */ }
    const k2 = new Kernel({ storage: new MemoryStorage() });
    const b = k2.previewImportFromExport(pkg);
    expect(a.content_digest).toBe(b.content_digest);
  });

  it('预览后执行：执行结果与预览判定一致（proposal 记为新增）', () => {
    const pkg = legacyProposalPkg();
    const dst = new Kernel({ storage: new MemoryStorage() });
    const p = dst.previewImportFromExport(pkg);
    expect(p.proposal_records_to_upsert).toBe(1);
    const s = dst.importFromExport(pkg);
    expect(s.proposal_records_upserted).toBe(1);
  });

  it('同包重复导入幂等（不再因 updated_at 漂移报冲突）', () => {
    const pkg = legacyProposalPkg();
    const dst = new Kernel({ storage: new MemoryStorage() });
    const first = dst.importFromExport(pkg);
    expect(first.proposal_records_upserted).toBe(1);
    const t0 = Date.now();
    while (Date.now() - t0 < 10) { /* 等时间前进 */ }
    // 第二次必须幂等跳过，而不是 ERR_ID_CONFLICT
    const second = dst.importFromExport(pkg);
    expect(second.proposal_records_upserted).toBe(0);
  });
});

/* ═══ 4. 错误文案脱敏（主进程映射层） ═══ */
describe('D4-1h 错误文案脱敏', () => {
  const SENTINEL_PATH = 'C:\\secret\\user\\path\\leak.json';
  const SENTINEL_BODY = '机密正文哨兵';

  it('恶意 id 含路径/正文时，映射后的文案不含它们', () => {
    // 模拟 kernel 抛出的错误（message 里拼了未经校验的 candidate id）
    const evilErr = Object.assign(new Error(
      '导入对象 Schema 校验失败，整包拒绝: ' + SENTINEL_PATH + ' ' + SENTINEL_BODY,
    ), { code: 'ERR_IMPORT_INVALID' });

    const env = errMod.toImportErrorEnvelope(evilErr, 'ERR_IMPORT_INVALID');
    expect(env.ok).toBe(false);
    expect(env.code).toBe('ERR_IMPORT_INVALID');
    expect(env.message).not.toContain(SENTINEL_PATH);
    expect(env.message).not.toContain(SENTINEL_BODY);
    expect(env.message).not.toContain('\\');
    // 文案必须是登记表里的固定值
    expect(env.message).toBe(errMod.IMPORT_ERROR_MESSAGES.ERR_IMPORT_INVALID);
  });

  it('真实链路：恶意 candidate id 携带路径/正文时，映射后文案不泄漏', () => {
    // 构造一个 id 含哨兵的非法对象。kernel 在 Schema 校验失败时会把
    // **未经校验的 candidate id** 拼进 message——这正是攻击面：
    // 恶意包可以把路径或正文片段塞进 id 字段，让错误文案带回给 renderer。
    const evilPkg = {
      schema_version: 4,
      event_triples: { envelopes: [], links: [], bodies: [] },
      growth_records: [{ id: SENTINEL_PATH + '|' + SENTINEL_BODY, type: 'note' }],
    };
    const k = new Kernel({ storage: new MemoryStorage() });
    let kernelMsg = '';
    let kernelCode = '';
    try { k.previewImportFromExport(evilPkg); } catch (e) {
      kernelMsg = String((e as Error).message);
      kernelCode = String((e as { code?: string }).code || '');
    }
    // 前提：kernel 原始 message 确实带回了哨兵（证明泄漏面真实存在）
    expect(kernelMsg).toContain(SENTINEL_PATH);

    // 经主进程映射后必须不含任何哨兵
    const env = errMod.toImportErrorEnvelope(
      Object.assign(new Error(kernelMsg), { code: kernelCode || 'ERR_IMPORT_INVALID' }),
    );
    expect(env.message).not.toContain(SENTINEL_PATH);
    expect(env.message).not.toContain(SENTINEL_BODY);
    expect(env.message).not.toContain('secret');
  });

  it('未登记错误码 ⇒ 兜底文案（不含原文）', () => {
    const weird = Object.assign(new Error('内部细节 ' + SENTINEL_PATH), { code: 'ERR_SOMETHING_NEW' });
    const env = errMod.toImportErrorEnvelope(weird);
    expect(env.ok).toBe(false);
    expect(env.code).toBe('ERR_SOMETHING_NEW');
    expect(env.message).toBe(errMod.IMPORT_ERROR_FALLBACK_MESSAGE);
    expect(env.message).not.toContain(SENTINEL_PATH);
  });

  it('无稳定码的异常 ⇒ 兜底码 + 兜底文案', () => {
    const env = errMod.toImportErrorEnvelope(new Error('随便什么 ' + SENTINEL_BODY));
    expect(env.code).toBe('ERR_IMPORT_FAILED');
    expect(env.message).toBe(errMod.IMPORT_ERROR_FALLBACK_MESSAGE);
    expect(env.message).not.toContain(SENTINEL_BODY);
  });

  it('所有登记文案均不含动态内容（无占位符、无路径分隔符）', () => {
    for (const [code, msg] of Object.entries(errMod.IMPORT_ERROR_MESSAGES)) {
      expect(msg, code).not.toMatch(/[\\/]/);
      expect(msg, code).not.toContain('${');
      expect(msg.length, code).toBeGreaterThan(0);
    }
  });
});

/* ═══ 5. 文件端：零写入仍成立 ═══ */
describe('D4-1h 文件端零写入', () => {
  it('非法包预览零写入（逐文件 SHA 不变）', async () => {
    const { readdirSync, readFileSync, statSync } = await import('fs');
    const { createHash } = await import('crypto');
    const treeSha = (dir: string): Record<string, string> => {
      const out: Record<string, string> = {};
      const walk = (d: string, rel: string): void => {
        let names: string[] = [];
        try { names = readdirSync(d); } catch { return; }
        for (const n of names.sort()) {
          const p = join(d, n);
          const r = rel ? rel + '/' + n : n;
          let st;
          try { st = statSync(p); } catch { continue; }
          if (st.isDirectory()) walk(p, r);
          else out[r] = createHash('sha256').update(readFileSync(p)).digest('hex');
        }
      };
      walk(dir, '');
      return out;
    };

    const dir = tempDir();
    const k = new Kernel({ storage: new JsonFileStorage(dir) });
    const before = treeSha(dir);
    const genBefore = (k as unknown as { storage: JsonFileStorage }).storage.getGeneration();

    for (const bad of [{}, [], { schema_version: '4' }, { schema_version: 4.5 },
      { schema_version: 99 }, { schema_version: 4 }]) {
      expect(() => k.previewImportFromExport(bad)).toThrow();
    }

    expect(treeSha(dir)).toEqual(before);
    expect((k as unknown as { storage: JsonFileStorage }).storage.getGeneration()).toBe(genBefore);
    cleanupAll();
  });
});
