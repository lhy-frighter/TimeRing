/**
 * chat-threads 单测 — 多线程增删切换、自动标题、最旧优先修剪、配额容错、损坏恢复。
 */
import { describe, it, expect } from 'vitest';
import {
  CHAT_THREADS_KEY,
  autoTitle,
  emptyState,
  createThread,
  selectThread,
  renameThread,
  deleteThread,
  appendMessage,
  activeThread,
  evictToFit,
  loadState,
  saveState,
  measureChars,
  type KV,
  type ThreadsState,
} from '../chat-threads';

/** 内存 KV 假实现 */
function memKV(initial?: Record<string, string>): KV & { map: Record<string, string> } {
  const map: Record<string, string> = initial ? { ...initial } : {};
  return {
    map,
    getItem: (k) => (k in map ? map[k] : null),
    setItem: (k, v) => { map[k] = v; },
  };
}

let seq = 0;
const id = () => `id-${++seq}`;
const at = (n: number) => new Date(2026, 7, 1, 0, n).toISOString(); // 不同分钟 → 不同 updatedAt

describe('autoTitle', () => {
  it('折叠空白并截断', () => {
    expect(autoTitle('  你好\n 世界 ')).toBe('你好 世界');
    expect(autoTitle('')).toBe('新对话');
    const long = 'a'.repeat(30);
    expect(autoTitle(long)).toBe(`${'a'.repeat(18)}…`);
  });
});

describe('线程增删切换', () => {
  it('新建并选中', () => {
    const s = createThread(emptyState(), 't1', at(1));
    expect(s.threads).toHaveLength(1);
    expect(s.activeId).toBe('t1');
  });

  it('追加首条消息时自动建线程并用首句做标题', () => {
    const { state, threadId } = appendMessage(emptyState(), null, { id: 'm1', role: 'user', content: '数学建模怎么备赛' }, id, at(1));
    expect(threadId).toBeTruthy();
    expect(activeThread(state)?.title).toBe('数学建模怎么备赛');
    expect(activeThread(state)?.messages).toHaveLength(1);
  });

  it('多路线程按最新排序，切换不改内容', () => {
    let s = appendMessage(emptyState(), null, { id: 'a', role: 'user', content: '线程甲' }, id, at(1)).state;
    const firstId = s.activeId!;
    s = appendMessage(s, null, { id: 'b', role: 'user', content: '线程乙' }, id, at(2)).state;
    expect(s.threads[0].title).toBe('线程乙'); // 最新在前
    s = selectThread(s, firstId);
    expect(activeThread(s)?.title).toBe('线程甲');
  });

  it('重命名与删除（删当前则回退到最新剩余）', () => {
    let s = appendMessage(emptyState(), null, { id: 'a', role: 'user', content: '甲' }, id, at(1)).state;
    const old = s.activeId!;
    s = appendMessage(s, null, { id: 'b', role: 'user', content: '乙' }, id, at(2)).state;
    const newer = s.activeId!;
    s = renameThread(s, newer, '  新名字  ');
    expect(activeThread(s)?.title).toBe('新名字');
    expect(renameThread(s, newer, '   ').threads.find((t) => t.id === newer)?.title).toBe('新名字'); // 空标题忽略
    s = selectThread(s, old); // 切到旧的，再删它
    s = deleteThread(s, old);
    expect(s.activeId).toBe(newer); // 回到最新剩余
    expect(s.threads).toHaveLength(1);
  });
});

describe('evictToFit 最旧优先', () => {
  function build(): ThreadsState {
    let s = emptyState();
    s = appendMessage(s, null, { id: '1', role: 'user', content: 'oldest' }, id, at(1)).state;
    const oldest = s.activeId!;
    s = appendMessage(s, null, { id: '2', role: 'user', content: 'middle' }, id, at(2)).state;
    const middle = s.activeId!;
    s = appendMessage(s, null, { id: '3', role: 'user', content: 'newest-active' }, id, at(3)).state;
    const active = s.activeId!;
    return { ...s, _ids: { oldest, middle, active } } as unknown as ThreadsState & { _ids: Record<string, string> };
  }

  it('单线程消息条数封顶，保留最近 N 条', () => {
    let s = createThread(emptyState(), 't', at(0));
    for (let i = 0; i < 10; i += 1) {
      s = appendMessage(s, 't', { id: `m${i}`, role: 'user', content: `msg${i}` }, id, at(i + 1)).state;
    }
    const out = evictToFit(s, { softChars: 1e9, perThreadCap: 4, maxThreads: 50 });
    expect(out.threads[0].messages).toHaveLength(4);
    expect(out.threads[0].messages.at(-1)?.content).toBe('msg9');
  });

  it('超软预算时从最旧的非当前线程开始删，当前线程始终保留', () => {
    const built = build();
    const ids = (built as unknown as { _ids: Record<string, string> })._ids;
    const out = evictToFit(built, { softChars: 5, perThreadCap: 200, maxThreads: 50 });
    const remaining = new Set(out.threads.map((t) => t.id));
    expect(remaining.has(ids.active)).toBe(true);
    expect(remaining.has(ids.oldest)).toBe(false); // 最旧先被删
  });

  it('线程数量封顶也保住当前线程', () => {
    let s = emptyState();
    for (let i = 0; i < 5; i += 1) s = appendMessage(s, null, { id: `x${i}`, role: 'user', content: `t${i}` }, id, at(i + 1)).state;
    const active = s.activeId!;
    const out = evictToFit(s, { softChars: 1e9, perThreadCap: 200, maxThreads: 2 });
    expect(out.threads.length).toBeLessThanOrEqual(3); // 前 2 + 被保住的当前
    expect(out.threads.some((t) => t.id === active)).toBe(true);
  });
});

describe('loadState 持久化与恢复', () => {
  it('空/损坏安全回到空状态', () => {
    expect(loadState(memKV()).threads).toEqual([]);
    expect(loadState(memKV({ [CHAT_THREADS_KEY]: 'not-json' })).threads).toEqual([]);
    expect(loadState(memKV({ [CHAT_THREADS_KEY]: JSON.stringify({ wrong: 1 }) })).threads).toEqual([]);
  });

  it('过滤非法消息、修正悬空 activeId，并往返', () => {
    const raw = {
      threads: [{
        id: 't1', title: '甲', createdAt: at(1), updatedAt: at(1),
        messages: [
          { id: 'ok', role: 'user', content: '保留' },
          { id: 'bad', role: 'weird', content: '丢' },
          { id: 'bad2', role: 'assistant' },
        ],
      }],
      activeId: '不存在',
    };
    const s = loadState(memKV({ [CHAT_THREADS_KEY]: JSON.stringify(raw) }));
    expect(s.threads[0].messages).toHaveLength(1);
    expect(s.activeId).toBe('t1'); // 悬空 → 回退到第一条
  });

  it('save→load 往返一致', () => {
    const kv = memKV();
    let s = appendMessage(emptyState(), null, { id: 'm', role: 'user', content: '往返' }, id, at(1)).state;
    const saved = saveState(kv, s);
    expect(saved.ok).toBe(true);
    const again = loadState(kv);
    expect(activeThread(again)?.messages[0].content).toBe('往返');
    expect(measureChars(again)).toBeGreaterThan(0);
  });
});

describe('saveState 配额容错', () => {
  it('setItem 持续失败时删到只剩当前线程也不抛', () => {
    let s = appendMessage(emptyState(), null, { id: 'a', role: 'user', content: '甲' }, id, at(1)).state;
    s = appendMessage(s, null, { id: 'b', role: 'user', content: '乙' }, id, at(2)).state;
    const active = s.activeId!;
    const failKV: KV = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } };
    const res = saveState(failKV, s);
    expect(res.ok).toBe(false);
    expect(res.state.threads).toHaveLength(1);
    expect(res.state.activeId).toBe(active);
  });

  it('失败两次后成功：逐步删旧线程并落盘', () => {
    let s = appendMessage(emptyState(), null, { id: 'a', role: 'user', content: '甲' }, id, at(1)).state;
    s = appendMessage(s, null, { id: 'b', role: 'user', content: '乙' }, id, at(2)).state;
    s = appendMessage(s, null, { id: 'c', role: 'user', content: '丙' }, id, at(3)).state;
    let calls = 0;
    const kv: KV = {
      getItem: () => null,
      setItem: () => { calls += 1; if (calls <= 2) throw new Error('retry'); },
    };
    const res = saveState(kv, s);
    expect(res.ok).toBe(true);
    expect(res.state.threads.length).toBeLessThan(3);
  });
});
