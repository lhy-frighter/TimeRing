/**
 * M4 学习闭环·D：后台快照刷新的顺序守卫。
 * 场景：后台先发出一次读取（拿到旧 generation 快照），随后本窗经 applyRemoteCommit
 * 合入了较新的权威回执，最后那份旧快照才送达。旧快照**不得**覆盖较新读模型——
 * applySessionSnapshot 必须比较适配器**实际持有**的 generation，而不是轮询基线。
 * 同时保留：较新的权威快照仍可正常应用；刚保存的对象不因旧快照晚到而消失。
 */
import { describe, it, expect } from 'vitest';
import { MainProcessAdapter, type StorageSession } from '../mp-storage';
import {
  createEvent,
  LedgerEventSchema,
  projectLegacyEvent,
  type AnyObject,
} from '@growth-partner/kernel';

const NOW = '2026-11-13T00:00:00.000Z';

function action(id: string, title: string): AnyObject {
  return {
    id, type: 'action', status: 'active', source: 'user', title, detail: '',
    commitment_id: null, tags: [], context_refs: [], created_at: NOW, updated_at: NOW,
  } as unknown as AnyObject;
}

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

/** 构造一个 file 模式会话快照：指定 generation 与对象集，附一条对应对象的 created 事件三层。 */
function snapshotAt(generation: number, objs: AnyObject[]): StorageSession {
  const triples: unknown[] = [];
  const events: unknown[] = [];
  objs.forEach((obj, i) => {
    const evt = LedgerEventSchema.parse({
      ...createEvent('created', obj.id, 'action', 'user', 'user', { object: obj }),
      id: `${obj.id.slice(0, 8)}-0000-4000-8000-00000000000${i}`,
    });
    events.push(evt);
    triples.push(projectLegacyEvent(evt, { ledgerSeq: i }));
  });
  return {
    ok: true,
    mode: 'file',
    schema_version: 2,
    generation,
    projection: {
      objects: objs,
      event_triples: triples as never,
      events: events as never,
    },
    migration_state: 'none',
  };
}

function titles(adapter: MainProcessAdapter): string[] {
  return (adapter.getAllObjects() as unknown as Array<{ title?: string }>)
    .map((o) => o.title ?? '')
    .sort();
}

describe('M4 学习闭环·D 后台快照顺序守卫', () => {
  it('较新回执先合入后，晚到的旧快照被跳过：刚保存对象仍可见、generation 不倒退', () => {
    // 启动水合：generation 1，只有对象 A
    const adapter = new MainProcessAdapter(snapshotAt(1, [action(A, '整理实验数据')]));
    expect(adapter.getGeneration()).toBe(1);

    // 本窗合入较新回执（generation 2，新增对象 B）——模拟刚保存成功
    adapter.applyRemoteCommit({
      receipt: { generation: 2 } as never,
      objects: [action(B, '画变量关系图')] as never,
      events: [] as never,
    });
    expect(adapter.getGeneration()).toBe(2);
    expect(titles(adapter)).toContain('画变量关系图');

    // 后台那份**旧**快照（generation 1，没有 B）此刻才送达：必须被跳过
    const appliedOld = adapter.applySessionSnapshot(snapshotAt(1, [action(A, '整理实验数据')]));
    expect(appliedOld).toBe(false);
    // generation 不倒退，刚保存的对象 B 仍可见
    expect(adapter.getGeneration()).toBe(2);
    expect(titles(adapter)).toContain('画变量关系图');
    expect(titles(adapter)).toContain('整理实验数据');
  });

  it('较新的权威快照仍可正常应用（守卫不误伤正常刷新）', () => {
    const adapter = new MainProcessAdapter(snapshotAt(1, [action(A, '整理实验数据')]));
    const applied = adapter.applySessionSnapshot(
      snapshotAt(3, [action(A, '整理实验数据'), action(C, '准备模型验证')]),
    );
    expect(applied).toBe(true);
    expect(adapter.getGeneration()).toBe(3);
    expect(titles(adapter)).toContain('准备模型验证');
  });

  it('连续快照按 generation 单调推进：同代重放不回退、跨代回退被拒', () => {
    const adapter = new MainProcessAdapter(snapshotAt(1, [action(A, 'A')]));
    // 同代重放（generation 相同）：允许应用（内容可能补全），不视为回退
    expect(adapter.applySessionSnapshot(snapshotAt(1, [action(A, 'A')]))).toBe(true);
    // 升代：应用
    expect(adapter.applySessionSnapshot(snapshotAt(2, [action(A, 'A'), action(B, 'B')]))).toBe(true);
    // 旧代回放：拒绝
    expect(adapter.applySessionSnapshot(snapshotAt(1, [action(A, 'A')]))).toBe(false);
    expect(adapter.getGeneration()).toBe(2);
    expect(titles(adapter)).toEqual(['A', 'B']);
  });
});
