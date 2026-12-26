import { describe, it, expect } from 'vitest';
import { fileThreadsFromProjection } from '../conversation-bridge';

describe('fileThreadsFromProjection（文件投影 → ChatPanel 线程视图）', () => {
  it('按 thread.message_ids 顺序组装消息，turn 执行态不进消息列表', () => {
    const objects = [
      { id: 't1', type: 'conversation_thread', title: 'T1', created_at: '2026-09-01T00:00:00.000Z', updated_at: '2026-09-02T00:00:00.000Z', message_ids: ['m1', 'm2'] },
      { id: 'm1', type: 'message', role: 'user', content: '你好', message_status: 'complete' },
      { id: 'm2', type: 'message', role: 'assistant', content: '在的', message_status: 'complete', provenance: { provider: 'deepseek' } },
      { id: 'turn1', type: 'conversation_turn', turn_status: 'completed' },
    ];
    const s = fileThreadsFromProjection(objects);
    expect(s.threads).toHaveLength(1);
    expect(s.threads[0].messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(s.threads[0].messages[1].provider).toBe('deepseek');
  });

  it('过滤未完成消息；线程按 updatedAt 倒序，activeId 取最新', () => {
    const objects = [
      { id: 'old', type: 'conversation_thread', title: '旧', created_at: '2026-09-01T00:00:00.000Z', updated_at: '2026-09-01T00:00:00.000Z', message_ids: ['a'] },
      { id: 'a', type: 'message', role: 'user', content: 'x', message_status: 'complete' },
      { id: 'new', type: 'conversation_thread', title: '新', created_at: '2026-09-03T00:00:00.000Z', updated_at: '2026-09-03T00:00:00.000Z', message_ids: ['b', 'c'] },
      { id: 'b', type: 'message', role: 'user', content: '流式中', message_status: 'streaming' },
      { id: 'c', type: 'message', role: 'assistant', content: '完成', message_status: 'complete' },
    ];
    const s = fileThreadsFromProjection(objects);
    expect(s.threads.map((t) => t.id)).toEqual(['new', 'old']);
    expect(s.activeId).toBe('new');
    // streaming 临时消息不进权威视图
    expect(s.threads[0].messages.map((m) => m.id)).toEqual(['c']);
  });

  it('空/异常输入安全回到空状态', () => {
    expect(fileThreadsFromProjection(undefined)).toEqual({ threads: [], activeId: null });
    expect(fileThreadsFromProjection([])).toEqual({ threads: [], activeId: null });
  });
});
