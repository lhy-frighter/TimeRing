/**
 * M3·D4-1 导入预览记录存储（主进程内存）。
 *
 * 验收要点：
 *  - 数量上限与有效期；过期项不可取出；
 *  - preview_id 随机且不参与内容比较；
 *  - 绑定窗口身份与目标库身份，可按键批量作废；
 *  - 消费恰一次。
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { join } from 'path';
import { REPO_ROOT } from './repo-root';

/**
 * 被测模块是 Electron 主进程侧的 CommonJS 文件（不在 kernel 的 src 里，
 * 由 vitest 的 include 范围之外）。用 createRequire 按**真实路径**加载真实实现，
 * 不复制一份同构实现来测——否则测的就不是生产代码。
 */
const nodeRequire = createRequire(import.meta.url);
const STORE_PATH = join(REPO_ROOT, 'electron', 'lib', 'transfer', 'import-preview-store.cjs');
const { createImportPreviewStore, DEFAULT_MAX_ENTRIES } = nodeRequire(STORE_PATH) as {
  createImportPreviewStore: (opts?: {
    maxEntries?: number; ttlMs?: number; now?: () => number; randomId?: () => string;
  }) => {
    put: (rec: Record<string, unknown>) => string;
    get: (id: unknown) => Record<string, unknown> | null;
    consume: (id: unknown) => Record<string, unknown> | null;
    revoke: (id: unknown) => boolean;
    revokeWhere: (p: (rec: Record<string, unknown>) => boolean) => number;
    clear: () => void;
    size: () => number;
  };
  DEFAULT_MAX_ENTRIES: number;
};

/** 可控时钟 */
function makeClock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

describe('D4-1 预览存储：容量与有效期', () => {
  it('超出上限时淘汰最旧', () => {
    const clock = makeClock();
    const store = createImportPreviewStore({ maxEntries: 2, now: clock.now });
    const a = store.put({ tag: 'a' });
    const b = store.put({ tag: 'b' });
    const c = store.put({ tag: 'c' });
    expect(store.size()).toBe(2);
    expect(store.get(a)).toBeNull();
    expect(store.get(b)).not.toBeNull();
    expect(store.get(c)).not.toBeNull();
  });

  it('过期项不可取出，且被惰性清理', () => {
    const clock = makeClock();
    const store = createImportPreviewStore({ ttlMs: 1000, now: clock.now });
    const id = store.put({ tag: 'x' });
    expect(store.get(id)).not.toBeNull();
    clock.advance(999);
    expect(store.get(id)).not.toBeNull();
    clock.advance(1);
    expect(store.get(id)).toBeNull();
    expect(store.size()).toBe(0);
  });

  it('每次 put 都刷新插入顺序（淘汰按插入序而非创建序号）', () => {
    const clock = makeClock();
    const store = createImportPreviewStore({ maxEntries: 2, now: clock.now });
    const a = store.put({ tag: 'a' });
    store.put({ tag: 'b' });
    store.put({ tag: 'c' }); // 淘汰 a
    expect(store.get(a)).toBeNull();
  });
});

describe('D4-1 预览存储：身份与作废', () => {
  it('预览 id 为随机字符串且两次不同', () => {
    const store = createImportPreviewStore();
    const a = store.put({ tag: 'a' });
    const b = store.put({ tag: 'b' });
    expect(typeof a).toBe('string');
    expect(a.length).toBeGreaterThan(0);
    expect(a).not.toBe(b);
  });

  it('按窗口批量作废：只影响该窗口的记录', () => {
    const store = createImportPreviewStore();
    const w1a = store.put({ webContentsId: 1, tag: 'w1a' });
    const w1b = store.put({ webContentsId: 1, tag: 'w1b' });
    const w2 = store.put({ webContentsId: 2, tag: 'w2' });

    const n = store.revokeWhere((rec) => rec && rec.webContentsId === 1);
    expect(n).toBe(2);
    expect(store.get(w1a)).toBeNull();
    expect(store.get(w1b)).toBeNull();
    expect(store.get(w2)).not.toBeNull();
  });

  it('单条作废与清空', () => {
    const store = createImportPreviewStore();
    const a = store.put({ tag: 'a' });
    expect(store.revoke(a)).toBe(true);
    expect(store.get(a)).toBeNull();
    expect(store.revoke(a)).toBe(false);

    store.put({ tag: 'x' });
    store.put({ tag: 'y' });
    store.clear();
    expect(store.size()).toBe(0);
  });

  it('consume 恰一次（下一片确认导入时使用）', () => {
    const store = createImportPreviewStore();
    const id = store.put({ tag: 'once' });
    const first = store.consume(id);
    expect(first).not.toBeNull();
    expect(first?.tag).toBe('once');
    expect(store.consume(id)).toBeNull();
    expect(store.get(id)).toBeNull();
  });

  it('非法 id 返回 null，不抛错', () => {
    const store = createImportPreviewStore();
    for (const bad of [null, undefined, '', 0, 123, {}, []]) {
      expect(store.get(bad)).toBeNull();
      expect(store.consume(bad)).toBeNull();
    }
  });
});

describe('D4-1 预览存储：记录内容契约', () => {
  it('保存的字段可原样取回（byteSha256/targetIdentity/parsed/preview/conflictPolicy）', () => {
    const store = createImportPreviewStore();
    const rec = {
      byteSha256: 'sha256:' + 'a'.repeat(64),
      byteLength: 1234,
      formatVersion: 1,
      schemaVersion: 4,
      targetIdentity: { userData: '/tmp/x', storageMode: 'file', dataDir: '/tmp/x/growth-data' },
      webContentsId: 7,
      fileName: 'example.json',
      parsed: { schema_version: 4 },
      preview: { content_digest: 'sha256:' + 'b'.repeat(64) },
      conflictPolicy: 'abort',
    };
    const id = store.put(rec);
    const got = store.get(id);
    expect(got).not.toBeNull();
    expect(got?.byteSha256).toBe(rec.byteSha256);
    expect(got?.byteLength).toBe(1234);
    expect(got?.formatVersion).toBe(1);
    expect((got?.targetIdentity as { storageMode?: string })?.storageMode).toBe('file');
    expect(got?.webContentsId).toBe(7);
    expect(got?.fileName).toBe('example.json');
    expect((got?.preview as { content_digest?: string })?.content_digest).toBe(rec.preview.content_digest);
    expect(got?.conflictPolicy).toBe('abort');
  });

  it('默认上限为 4（够用又不长期滞留）', () => {
    expect(DEFAULT_MAX_ENTRIES).toBe(4);
    const store = createImportPreviewStore();
    for (let i = 0; i < DEFAULT_MAX_ENTRIES + 2; i += 1) store.put({ i });
    expect(store.size()).toBe(DEFAULT_MAX_ENTRIES);
  });
});
