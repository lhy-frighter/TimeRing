/**
 * M3·D4-0 导出包格式版本兼容矩阵。
 *
 * 本文件是 `export_format_version` 兼容契约的**唯一验收来源**，覆盖：
 *  - 权威定义（常量/字段名/分类函数）与导出端显式写入
 *  - 历史合法包（缺字段）继续可导入
 *  - 新版本包可导出可导入
 *  - 同包重复导入幂等（不重复追加业务事件）
 *  - 未知/非法/矛盾版本 preflight 拒绝且逐文件 SHA 零写入
 *  - 同 ID 异内容仍整包拒绝
 *  - 已擦内容仍 ERR_CONTENT_ERASED，不得被兼容分支绕过
 *  - portable/full_audit 正文与墓碑处理不退化
 *  - 格式版本不污染对象级幂等比较
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import { JsonFileStorage } from '../storage/json-file-storage';
import { MemoryStorage } from '../storage/memory-storage';
import { Kernel } from '../kernel';
import { createEvent, LedgerEventSchema } from '../schema/events';
import { AnyObjectSchema, type AnyObject } from '../schema/objects';
import { randomUUID } from 'crypto';
import {
  EXPORT_FORMAT_VERSION,
  LEGACY_EXPORT_FORMAT_VERSION,
  EXPORT_FORMAT_VERSION_FIELD,
  classifyExportFormatCompat,
} from '../schema/import-triple';

type AnyKernel = Kernel;

const TMP: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-d4-0-'));
  TMP.push(d);
  return d;
}
function cleanup(): void {
  for (const d of TMP.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* 清理失败不阻断 */ }
  }
}

/** 逐文件 SHA 快照（用于「零写入」断言；目录不存在视为空） */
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

/** 造一个带对象 + created 事件的最小库 */
function seed(storage: JsonFileStorage | MemoryStorage): AnyKernel {
  const now = '2026-10-28T00:00:00.000Z';
  const note = AnyObjectSchema.parse({
    id: randomUUID(),
    type: 'note',
    content: 'D4-0 导出格式版本兼容用例正文',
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

describe('D4-0 权威定义', () => {
  it('常量与字段名是单一来源，当前格式版本为 2（M4 步 4A 知识命名空间）', () => {
    expect(EXPORT_FORMAT_VERSION).toBe(2);
    expect(LEGACY_EXPORT_FORMAT_VERSION).toBe(1);
    expect(EXPORT_FORMAT_VERSION).toBeGreaterThan(LEGACY_EXPORT_FORMAT_VERSION);
    expect(EXPORT_FORMAT_VERSION_FIELD).toBe('export_format_version');
  });

  it('缺字段 ⇒ 识别为历史格式（不是按最新版猜测）', () => {
    const r = classifyExportFormatCompat({ schema_version: 4 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.formatVersion).toBe(LEGACY_EXPORT_FORMAT_VERSION);
      expect(r.source).toBe('legacy_absent');
    }
  });

  it('显式当前版本 ⇒ 接受且来源为 explicit', () => {
    const r = classifyExportFormatCompat({ export_format_version: EXPORT_FORMAT_VERSION });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.formatVersion).toBe(EXPORT_FORMAT_VERSION);
      expect(r.source).toBe('explicit');
    }
  });

  it('非法类型（字符串/浮点/布尔/null/对象）全部拒绝', () => {
    for (const bad of ['1', 1.5, true, null, {}, []]) {
      const r = classifyExportFormatCompat({ export_format_version: bad });
      expect(r.ok, 'bad=' + JSON.stringify(bad)).toBe(false);
      if (!r.ok) expect(r.code).toBe('ERR_EXPORT_FORMAT_INVALID');
    }
  });

  it('0 与负数拒绝（历史包不带字段，不会出现 0）', () => {
    for (const bad of [0, -1, -99]) {
      const r = classifyExportFormatCompat({ export_format_version: bad });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('ERR_EXPORT_FORMAT_INVALID');
    }
  });

  it('未来版本拒绝且不猜测降级', () => {
    const r = classifyExportFormatCompat({ export_format_version: EXPORT_FORMAT_VERSION + 1 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ERR_EXPORT_FORMAT_TOO_NEW');
  });

  it('非对象输入拒绝；数组无该字段落到 legacy 分支（由后续 schema_version 校验把关）', () => {
    for (const bad of [null, undefined, 1, 'x']) {
      const r = classifyExportFormatCompat(bad);
      expect(r.ok).toBe(false);
    }
    // 数组是对象但没有 export_format_version 字段 ⇒ 按历史包处理，
    // 真正的类型错误由 schema_version 与整包严格校验拦截（本函数不越权）。
    const arr = classifyExportFormatCompat([]);
    expect(arr.ok).toBe(true);
    if (arr.ok) expect(arr.source).toBe('legacy_absent');
  });
});

describe('D4-0 导出端：显式携带格式版本', () => {
  it('导出包显式带 export_format_version，且 schema_version 保持原义 4', () => {
    const dir = tempDir();
    const k = seed(new JsonFileStorage(dir));
    const pkg = k.exportAll({ mode: 'portable' });
    expect(pkg.export_format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(pkg.schema_version).toBe(4);
    expect(pkg.export_mode).toBe('portable');
    cleanup();
  });

  it('full_audit 同样携带格式版本，且两档位格式版本一致', () => {
    const dir = tempDir();
    const k = seed(new JsonFileStorage(dir));
    const p = k.exportAll({ mode: 'portable' });
    const f = k.exportAll({ mode: 'full_audit' });
    expect(p.export_format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(f.export_format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(p.export_mode).toBe('portable');
    expect(f.export_mode).toBe('full_audit');
    cleanup();
  });
});

describe('D4-0 兼容矩阵：导入', () => {
  it('新版本包（显式格式版本）可导入，摘要上报来源 explicit', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'portable' });
    expect(pkg.export_format_version).toBe(EXPORT_FORMAT_VERSION);

    const dstDir = tempDir();
    const dst = new Kernel({ storage: new JsonFileStorage(dstDir) });
    const s = dst.importFromExport(pkg);
    expect(s.source_export_format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(s.export_format_source).toBe('explicit');
    expect(s.objects_inserted + s.objects_skipped_same).toBeGreaterThan(0);
    cleanup();
  });

  it('历史合法包（缺字段）继续可导入，摘要上报 legacy_absent', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const full = src.exportAll({ mode: 'full_audit' });
    const legacy = { ...full } as Record<string, unknown>;
    delete legacy[EXPORT_FORMAT_VERSION_FIELD];

    const dst = new Kernel({ storage: new JsonFileStorage(tempDir()) });
    const s = dst.importFromExport(legacy);
    expect(s.export_format_source).toBe('legacy_absent');
    expect(s.source_export_format_version).toBe(LEGACY_EXPORT_FORMAT_VERSION);
    expect(s.objects_inserted + s.objects_skipped_same).toBeGreaterThan(0);
    cleanup();
  });

  it('同包重复导入幂等：不重复追加业务事件', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'full_audit' });

    const dir = tempDir();
    const dst = new Kernel({ storage: new JsonFileStorage(dir) });
    const first = dst.importFromExport(pkg);
    const second = dst.importFromExport(pkg);

    expect(second.objects_inserted).toBe(0);
    expect(second.events_appended).toBe(0);
    expect(second.objects_skipped_same).toBeGreaterThan(0);
    expect(second.events_skipped_same).toBeGreaterThan(0);
    expect(first.import_id).toBe(second.import_id);
    cleanup();
  });

  it('未知/非法/未来版本 ⇒ preflight 拒绝，逐文件 SHA 零写入', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const base = src.exportAll({ mode: 'full_audit' });

    const bads: Array<[string, unknown]> = [
      ['字符串', '1'],
      ['浮点', 1.5],
      ['布尔', true],
      ['null', null],
      ['对象', {}],
      ['数组', []],
      ['0', 0],
      ['负数', -5],
      ['未来版本', EXPORT_FORMAT_VERSION + 1],
      ['超远未来', 999],
    ];

    for (const [label, bad] of bads) {
      const dir = tempDir();
      const dstStorage = new JsonFileStorage(dir);
      const dst = new Kernel({ storage: dstStorage });
      // 先建一个基线库（保证目录已存在、有文件），再断言导入不改变任何字节
      seed(new JsonFileStorage(tempDir())); // 建独立源，避免影响 dir
      const before = treeSha(dir);
      const evil = { ...base, [EXPORT_FORMAT_VERSION_FIELD]: bad };
      expect(() => dst.importFromExport(evil), label).toThrow();
      const after = treeSha(dir);
      expect(after, label + ' 必须零写入').toEqual(before);
    }
    cleanup();
  });

  it('同 ID 异内容仍整包拒绝（兼容分支不放宽冲突门）', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'full_audit' });

    const dir = tempDir();
    const dst = new Kernel({ storage: new JsonFileStorage(dir) });
    dst.importFromExport(pkg);

    // 篡改一个对象的内容（保持同 id），应整包拒绝
    const tampered = JSON.parse(JSON.stringify(pkg)) as Record<string, unknown>;
    const growth = tampered.growth_records as Array<Record<string, unknown>>;
    const ws = tampered.workspace_records as Array<Record<string, unknown>>;
    const gov = tampered.governance_records as Array<Record<string, unknown>>;
    // seed 造的是 note（属 growth 域），直接改其 content 才是"同 id 异内容"
    const bucket = growth.length > 0 ? growth : (ws.length > 0 ? ws : gov);
    expect(bucket.length).toBeGreaterThan(0);
    bucket[0] = { ...bucket[0], content: '被篡改的正文内容' };
    expect(() => dst.importFromExport(tampered)).toThrow(/ERR_ID_CONFLICT|同 id 异内容/);
    cleanup();
  });
});

describe('D4-0 兼容矩阵：擦除契约不被绕过', () => {
  const REDACTED_AT = '2026-10-28T00:00:00.000Z';

  /** 把 full_audit 包的 present 体改造成 redacted 墓碑（同源变体） */
  function toRedacted(pkg: Record<string, unknown>): Record<string, unknown> {
    const clone = JSON.parse(JSON.stringify(pkg)) as Record<string, unknown>;
    const et = clone.event_triples as { bodies?: Array<Record<string, unknown>> };
    et.bodies = (et.bodies ?? []).map((b) => ({
      ...b,
      body_status: 'redacted',
      payload: null,
      content_sha256: null,
      redacted_at: REDACTED_AT,
    }));
    return clone;
  }

  it('判定函数不携带任何放行开关：legacy 与显式同版本只差 source 标记', () => {
    const a = classifyExportFormatCompat({ schema_version: 4 });
    const b = classifyExportFormatCompat({
      schema_version: 4, export_format_version: LEGACY_EXPORT_FORMAT_VERSION,
    });
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) {
      expect(a.formatVersion).toBe(b.formatVersion);
      // 返回形状固定为 {ok, formatVersion, source}，不得出现 skip*/allow*/bypass* 之类字段
      expect(Object.keys(a).sort()).toEqual(['formatVersion', 'ok', 'source']);
      expect(Object.keys(b).sort()).toEqual(['formatVersion', 'ok', 'source']);
    }
  });

  it('已擦内容即使包带**合法显式格式版本**也仍 ERR_CONTENT_ERASED', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const fullGood = src.exportAll({ mode: 'full_audit' });
    expect(fullGood.export_format_version).toBe(EXPORT_FORMAT_VERSION);

    const dir = tempDir();
    const storage = new JsonFileStorage(dir);
    const dst = new Kernel({ storage });
    // 目标库先以 redacted 变体建立擦除终态
    const redacted = toRedacted(fullGood as unknown as Record<string, unknown>);
    dst.importFromExport(redacted);
    const genBefore = storage.getGeneration();

    // 再导入同源 present 正文：必须被擦除门拒绝（而非被格式版本分支放行）
    expect(() => dst.importFromExport(fullGood)).toThrow(/ERR_CONTENT_ERASED|擦除/);
    expect(storage.getGeneration()).toBe(genBefore);
    // 断言库里没有任何 present 体（擦除未被绕过）
    const triples = storage.getEventTriples!();
    expect(triples.some((tr) => tr.body?.body_status === 'present')).toBe(false);
    cleanup();
  });

  it('缺字段的历史包同样不得绕过擦除门（兼容分支无放行开关）', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const fullGood = src.exportAll({ mode: 'full_audit' });
    const legacyGood = { ...fullGood } as Record<string, unknown>;
    delete legacyGood[EXPORT_FORMAT_VERSION_FIELD];

    const dir = tempDir();
    const storage = new JsonFileStorage(dir);
    const dst = new Kernel({ storage });
    const legacyRedacted = toRedacted(legacyGood);
    dst.importFromExport(legacyRedacted);
    const genBefore = storage.getGeneration();

    expect(() => dst.importFromExport(legacyGood)).toThrow(/ERR_CONTENT_ERASED|擦除/);
    expect(storage.getGeneration()).toBe(genBefore);
    cleanup();
  });
});

describe('D4-0 不退化：portable/full_audit 正文与墓碑', () => {
  it('portable 省略 present 正文、full_audit 全量；两档 export_mode 正确', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const p = src.exportAll({ mode: 'portable' });
    const f = src.exportAll({ mode: 'full_audit' });

    const pb = p.event_triples?.bodies ?? [];
    const fb = f.event_triples?.bodies ?? [];
    // portable 只带非 present（墓碑/占位），不出现 present
    expect(pb.every((b) => b.body_status !== 'present')).toBe(true);
    // full_audit 至少不比重 portable 少
    expect(fb.length).toBeGreaterThanOrEqual(pb.length);
    cleanup();
  });

  it('格式版本字段不进入对象级幂等比较（import_id 与格式版本无关）', () => {
    const src = seed(new JsonFileStorage(tempDir()));
    const pkg = src.exportAll({ mode: 'full_audit' });
    const withOut = { ...pkg } as Record<string, unknown>;
    delete withOut[EXPORT_FORMAT_VERSION_FIELD];
    const withHigh = { ...pkg, [EXPORT_FORMAT_VERSION_FIELD]: EXPORT_FORMAT_VERSION };

    const d1 = new Kernel({ storage: new JsonFileStorage(tempDir()) });
    const s1 = d1.importFromExport(withOut);
    const d2 = new Kernel({ storage: new JsonFileStorage(tempDir()) });
    const s2 = d2.importFromExport(withHigh);

    // 同一份内容、仅格式版本声明不同 ⇒ 包指纹必须一致（不污染幂等身份）
    expect(s1.import_id).toBe(s2.import_id);
    cleanup();
  });
});
