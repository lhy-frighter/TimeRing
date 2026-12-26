/**
 * D3a-3-2 hardening-3 P0-1：桌面「便携导出 → 可重导入 v4」纵向回环（主进程权威路径，无需 GUI）。
 *
 * 背景教训：静态/单测全绿，但 renderer 的 MainProcessAdapter 只有会话 DTO（缺 body_id/正文），
 * 本地 kernel.exportAll 会产出无效包。真实桌面导出必须由主进程对 JsonFileStorage 直接构造
 * Kernel 生成 portable 包（exported 事件在主进程串行领域写内落账），renderer 只负责落盘。
 * 本测试用 node 可跑的存储回环等价模拟主进程：
 *   源库(JsonFileStorage + Kernel).exportAll(portable)
 *     → 新空库(JsonFileStorage + Kernel).importFromExport(pkg)
 * 冻结：
 *  - portable 包不含 present 正文/快照哨兵；
 *  - 缺内容体是合法 omitted_by_export（不计 parse failure、不丢信封/关联）；
 *  - 重导入后信封+关联数量闭合，销毁重建仍可加载；
 *  - 同一包第二次导入幂等（不重复、不冲突、generation 不重复推进）。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { JsonFileStorage } from '../storage/json-file-storage';
import { Kernel } from '../kernel';
import { createEvent, LedgerEventSchema } from '../schema/events';
import type { AnyObject } from '../schema/objects';

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-export-loop-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const NOTE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
// 对象当前态正文（portable 合法携带）；历史事件正文哨兵（portable 必须剥离）
const CURRENT = 'current-note-content';
const BODY_SECRET = 'PORTABLE-BODY-SENTINEL-秘';

function seedNote(): AnyObject {
  const now = '2026-09-12T00:00:00.000Z';
  return {
    id: NOTE_ID, type: 'note', title: 't', content: CURRENT, status: 'active',
    tags: [], confidence: null, context_refs: [],
    created_at: now, updated_at: now, source: 'user',
  } as unknown as AnyObject;
}

/** 等价主进程：对权威 JsonFileStorage 直接构造 Kernel（renderer 永远拿不到这条路径） */
function mainProcessExport(dir: string) {
  const store = new JsonFileStorage(dir);
  const kernel = new Kernel({ storage: store });
  return kernel.exportAll({ mode: 'portable' });
}

describe('D3a-3-2 hardening-3 桌面便携导出→重导入回环', () => {
  it('portable 包不含 present 正文；重导入恢复对象+信封+关联，内容体为 omitted_by_export，重建可加载', () => {
    const src = newDir();
    // 造源库：一条 note + 一条 updated（present body 内含正文哨兵）
    const sStore = new JsonFileStorage(src);
    sStore.commitDomain({ command: 'CreateNote', upsertObjects: [seedNote()], appendEvents: [] });
    sStore.appendEvent(LedgerEventSchema.parse(
      createEvent('updated', NOTE_ID, 'note', 'user', 'user', {
        before: { content: 'old' }, after: { content: BODY_SECRET }, changed_fields: ['content'], reason: BODY_SECRET,
      }),
    ));
    sStore.flush();
    const envCountBefore = sStore.getEventTriples().length;
    expect(envCountBefore).toBeGreaterThan(0);

    // 主进程权威导出
    const pkg = mainProcessExport(src);
    expect(pkg.schema_version).toBe(4);
    expect(pkg.export_mode).toBe('portable');
    const et = pkg.event_triples!;
    expect(et).toBeTruthy();
    // portable 不携带任何 present 内容体（只剩可能的 redacted/omitted，本例应为 0）
    expect(et.bodies.length).toBe(0);
    // 整包序列化不含历史事件正文/快照/reason 哨兵（对象当前态 CURRENT 合法保留）
    expect(JSON.stringify(pkg)).not.toContain(BODY_SECRET);
    expect(JSON.stringify(pkg)).toContain(CURRENT);
    // 信封与关联完整带出（exported 审计事件在快照之后追加，不计入本次导出包）
    expect(et.envelopes.length).toBe(envCountBefore);
    expect(et.links.length).toBeGreaterThan(0);

    // 导入全新空库
    const dst = newDir();
    const dStore = new JsonFileStorage(dst);
    const dKernel = new Kernel({ storage: dStore });
    const summary = dKernel.importFromExport(pkg);
    expect(summary.event_parse_failures).toBe(0);
    expect(summary.content_body_omitted).toBe(et.envelopes.length);
    // 对象恢复
    expect(dStore.getObject(NOTE_ID)).toBeTruthy();
    // 信封+关联闭合（会话视图可读到全部事件，且内容体状态为 omitted_by_export）
    const views = dStore.getSessionEventViews!();
    expect(views.length).toBe(et.envelopes.length);
    for (const v of views) {
      expect(v.body?.body_status === 'present').toBe(false);
    }
    dStore.flush();

    // 销毁重建：仍可加载、不判坏、信封数量一致
    const reborn = new JsonFileStorage(dst);
    expect(reborn.getEventTriples().length).toBe(et.envelopes.length);
    expect(reborn.getSessionEventViews!().length).toBe(et.envelopes.length);
  });

  it('同一 portable 包第二次导入幂等：不重复、不冲突', () => {
    const src = newDir();
    const sStore = new JsonFileStorage(src);
    sStore.commitDomain({ command: 'CreateNote', upsertObjects: [seedNote()], appendEvents: [] });
    sStore.flush();
    const pkg = mainProcessExport(src);

    const dst = newDir();
    const dStore = new JsonFileStorage(dst);
    const dKernel = new Kernel({ storage: dStore });
    const first = dKernel.importFromExport(pkg);
    expect(first.objects_inserted).toBeGreaterThan(0);
    const genAfterFirst = dStore.getGeneration();
    // 第二次：同源重放，对象全部 skipped_same，事件不重复落地
    const second = dKernel.importFromExport(pkg);
    expect(second.object_conflicts).toEqual([]);
    expect(second.objects_inserted).toBe(0);
    const envCount = pkg.event_triples!.envelopes.length;
    expect(dStore.getEventTriples().length).toBe(envCount);
    // 幂等重放不产生额外 generation 推进（导入批次无新内容）
    expect(dStore.getGeneration()).toBe(genAfterFirst);
  });
});
