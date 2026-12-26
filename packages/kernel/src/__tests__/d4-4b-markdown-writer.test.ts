/**
 * M3·D4-4b Markdown 文件集写盘：规划与校验（纯函数层）。
 *
 * 架构说明（重要）：
 * fs 写操作**不在**本模块（markdown-export-writer.cjs），而在 main.cjs 的登记原语里。
 * 原因是仓库有冻结的静态门证明"生产源无绕过 PersistenceGate 的裸写"，
 * 其模块级白名单封闭（子片 5b-2 的 N-6e6 硬编码成员与数量）——为导出扩充白名单
 * 等于削弱门的证明力。而 Markdown 写的是**用户选定的外部目录**，不属于内核持久化路径。
 * 因此这里只测纯规划/校验逻辑；真实写盘由 E2E（场景 R）在真机上验证。
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { join } from 'path';
import {
  mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import { buildMarkdownExport } from '../export/markdown-export';
import { MemoryStorage } from '../storage/memory-storage';
import { Kernel } from '../kernel';
import { createEvent, LedgerEventSchema } from '../schema/events';
import { AnyObjectSchema, type AnyObject } from '../schema/objects';
import { randomUUID } from 'crypto';
import { REPO_ROOT } from './repo-root';

const nodeRequire = createRequire(import.meta.url);
const writer = nodeRequire(
  join(REPO_ROOT, 'electron', 'lib', 'transfer', 'markdown-export-writer.cjs'),
) as {
  isSafeRelativePath: (p: string) => boolean;
  planWrite: (files: Array<{ path: string; bytes: Buffer }>) =>
    | { ok: true; dirs: string[]; writes: Array<{ path: string; bytes: Buffer }> }
    | { ok: false; code: string; message: string };
  verifyAgainstDisk: (
    files: Array<{ path: string; bytes: Buffer; sha256: string }>,
    objectsCount: number,
    disk: { actualPaths: string[]; readFile: (p: string) => Buffer },
  ) => { ok: boolean; code?: string };
  targetDirName: (iso: string) => string;
  tempDirName: () => string;
};

const TMP: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-md-w-'));
  TMP.push(d);
  return d;
}
function cleanupAll(): void {
  for (const d of TMP.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

function makeNote(extra: Record<string, unknown> = {}): AnyObject {
  const now = '2026-10-31T00:00:00.000Z';
  return AnyObjectSchema.parse({
    id: randomUUID(), type: 'note', status: 'active', tags: [], confidence: null,
    created_at: now, updated_at: now, source: 'user', content: '正文', ...extra,
  }) as AnyObject;
}

function buildSample(count = 2) {
  const s = new MemoryStorage();
  const objs = Array.from({ length: count }, () => makeNote());
  for (const o of objs) {
    s.insertObject(o);
    s.appendEvent(LedgerEventSchema.parse(
      createEvent('created', o.id, 'note', 'user', 'user', { object: o }),
    ));
  }
  const pkg = new Kernel({ storage: s }).exportAll({ mode: 'portable' });
  return buildMarkdownExport(pkg as never, { generatedAt: '2026-10-31T00:00:00.000Z' });
}

/** 把文件集落盘到临时目录，返回磁盘视图（模拟 main.cjs 原语的行为） */
function materialize(files: Array<{ path: string; bytes: Buffer }>): {
  root: string;
  view: { actualPaths: string[]; readFile: (p: string) => Buffer };
} {
  const root = tempDir();
  for (const f of files) {
    const abs = join(root, f.path);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, f.bytes);
  }
  const rels: string[] = [];
  const walk = (rel: string) => {
    const base = rel ? join(root, rel) : root;
    for (const name of require('fs').readdirSync(base)) {
      const childRel = rel ? rel + '/' + name : name;
      const st = require('fs').lstatSync(join(root, childRel));
      if (st.isDirectory()) walk(childRel);
      else rels.push(childRel);
    }
  };
  walk('');
  return { root, view: { actualPaths: rels, readFile: (p) => readFileSync(join(root, p)) } };
}

describe('D4-4b 路径安全（防穿越）', () => {
  it('只放行契约声明的形状', () => {
    expect(writer.isSafeRelativePath('index.md')).toBe(true);
    expect(writer.isSafeRelativePath('manifest.json')).toBe(true);
    expect(writer.isSafeRelativePath('governance.json')).toBe(true);
    expect(writer.isSafeRelativePath('objects/11111111-1111-4111-8111-111111111111.md')).toBe(true);
    for (const bad of ['../x.md', '/abs.md', 'objects/../x.md', 'objects/x.md',
      'objects/11111111-1111-4111-8111-11111111111G.md', 'a\\b.md', '', 'other.md',
      'objects/11111111-1111-4111-8111-111111111111.txt']) {
      expect(writer.isSafeRelativePath(bad), bad).toBe(false);
    }
  });
});

describe('D4-4b 写入规划', () => {
  it('空文件集被拒绝', () => {
    const r = writer.planWrite([]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ERR_EXPORT_WRITE_FAILED');
  });

  it('含非法路径的文件集被整体拒绝（不部分写入）', () => {
    const built = buildSample(1);
    const evil = [...built.files, { path: '../../evil.md', bytes: Buffer.from('x') }];
    const r = writer.planWrite(evil);
    expect(r.ok).toBe(false);
  });

  it('规划结果：dirs 只含 objects，写入按 path 升序', () => {
    const built = buildSample(2);
    const r = writer.planWrite(built.files);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.dirs).toEqual(['objects']);
      const paths = r.writes.map((w) => w.path);
      expect(paths).toEqual(paths.slice().sort());
      expect(r.writes.length).toBe(built.files.length);
    }
  });

  it('非 Buffer 内容被拒绝', () => {
    const r = writer.planWrite([{ path: 'index.md', bytes: 'not a buffer' as never }]);
    expect(r.ok).toBe(false);
  });
});

describe('D4-4b 磁盘校验', () => {
  it('正确落盘 ⇒ 校验通过', () => {
    const built = buildSample(2);
    const { view } = materialize(built.files);
    const r = writer.verifyAgainstDisk(built.files, built.counts.objects, view);
    expect(r.ok).toBe(true);
    cleanupAll();
  });

  it('少一个文件 ⇒ 校验失败', () => {
    const built = buildSample(2);
    const { view } = materialize(built.files.filter((f) => !f.path.startsWith('objects/')));
    const r = writer.verifyAgainstDisk(built.files, built.counts.objects, view);
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ERR_EXPORT_VERIFY_FAILED');
    cleanupAll();
  });

  it('多一个文件 ⇒ 校验失败', () => {
    const built = buildSample(1);
    const { root, view } = materialize(built.files);
    writeFileSync(join(root, 'extra.txt'), 'x', 'utf8');
    const r = writer.verifyAgainstDisk(built.files, built.counts.objects, {
      actualPaths: [...view.actualPaths, 'extra.txt'],
      readFile: view.readFile,
    });
    expect(r.ok).toBe(false);
    cleanupAll();
  });

  it('内容被篡改 ⇒ 摘要不符，校验失败', () => {
    const built = buildSample(1);
    const { root, view } = materialize(built.files);
    const target = built.files.find((f) => f.path.startsWith('objects/'))!;
    writeFileSync(join(root, target.path), 'tampered', 'utf8');
    const r = writer.verifyAgainstDisk(built.files, built.counts.objects, view);
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ERR_EXPORT_VERIFY_FAILED');
    cleanupAll();
  });

  it('对象数谎报 ⇒ 文件数检查失败', () => {
    const built = buildSample(2);
    const { view } = materialize(built.files);
    const r = writer.verifyAgainstDisk(built.files, built.counts.objects + 1, view);
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ERR_EXPORT_VERIFY_FAILED');
    cleanupAll();
  });

  it('manifest 与磁盘不一致 ⇒ 校验失败', () => {
    const built = buildSample(1);
    const { root, view } = materialize(built.files);
    const mPath = join(root, 'manifest.json');
    const m = JSON.parse(readFileSync(mPath, 'utf8')) as { files: unknown[] };
    m.files = []; // 清空清单
    writeFileSync(mPath, JSON.stringify(m), 'utf8');
    // 用篡改后的 manifest 字节重建 files，让摘要检查先过、再由 manifest 自洽检查拦住
    const tampered = built.files.map((f) => (f.path === 'manifest.json'
      ? { ...f, bytes: readFileSync(mPath), sha256: 'sha256:' + createHash('sha256').update(readFileSync(mPath)).digest('hex') }
      : f));
    const r = writer.verifyAgainstDisk(tampered, built.counts.objects, view);
    expect(r.ok).toBe(false);
    cleanupAll();
  });
});

describe('D4-4b 命名', () => {
  it('目标目录名带日期，可重复推导', () => {
    expect(writer.targetDirName('2026-10-31T11:00:00.000Z'))
      .toBe('成长合伙人-导出-2026-10-31-markdown');
    expect(writer.targetDirName('2026-10-31T23:59:59.000Z'))
      .toBe(writer.targetDirName('2026-10-31T00:00:00.000Z'));
  });

  it('临时目录名随机且带固定前缀', () => {
    const a = writer.tempDirName();
    const b = writer.tempDirName();
    expect(a.startsWith('.gp-md-export-tmp-')).toBe(true);
    expect(a).not.toBe(b);
  });
});
