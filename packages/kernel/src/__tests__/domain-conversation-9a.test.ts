/**
 * M3·D1·9A：对话线程与消息领域命令纯构造测试。
 * 红线：
 * - 消息正文只在 Message 对象一份，事件 payload 绝不出现 content；
 * - 追加消息同事务更新线程 message_ids（有序）；
 * - 归档线程不能再追加/改名；线程不存在 → ERR_NOT_FOUND；
 * - AI 回复 role=assistant/provenance.source=model、actor=system；
 * - 未知字段 strict 拒绝；改名未变化不产生事件；重复归档幂等无事件。
 */
import { describe, it, expect } from 'vitest';
import {
  buildCreateConversationThread,
  buildAppendUserMessage,
  buildRecordAssistantResponse,
  buildArchiveConversationThread,
  buildRenameConversationThread,
  buildOpenTurn,
  buildAdvanceTurn,
  assertTurnTransition,
  TURN_TRANSITIONS,
  buildStartConversationTurn,
  buildMarkTurnRunning,
  buildCompleteConversationTurn,
  buildSettleTurn,
} from '../schema/domain-conversation';
import { isWorkspaceRecordType, partitionByDomain } from '../schema/domains';
import { StorageError } from '../storage/errors';

function makeThread(entryMode?: string) {
  const built = buildCreateConversationThread({ title: '', entry_mode: entryMode ?? 'organize' });
  return built.objects[0] as Record<string, unknown>;
}

describe('buildCreateConversationThread', () => {
  it('创建空线程：active、空 message_ids、created 事件', () => {
    const { objects, events } = buildCreateConversationThread({ entry_mode: 'reflect' });
    const t = objects[0] as Record<string, unknown>;
    expect(t.type).toBe('conversation_thread');
    expect(t.thread_status).toBe('active');
    expect(t.message_ids).toEqual([]);
    expect(t.entry_mode).toBe('reflect');
    expect(events).toHaveLength(1);
    expect(events[0].object_type).toBe('conversation_thread');
    expect(events[0].event_type).toBe('created');
  });

  it('拒绝未知字段（strict）', () => {
    expect(() => buildCreateConversationThread({ evil: 1 } as never)).toThrow();
  });
});

describe('buildAppendUserMessage', () => {
  it('用户消息：Message(role=user,provenance.source=user) + 线程 message_ids 追加，事件不含正文', () => {
    const thread = makeThread();
    const built = buildAppendUserMessage(thread, { thread_id: thread.id, content: '你好，帮我梳理一下' });
    expect(built.objects).toHaveLength(2);
    const msg = built.objects[0] as Record<string, unknown>;
    const updated = built.objects[1] as Record<string, unknown>;
    expect(msg.type).toBe('message');
    expect(msg.role).toBe('user');
    expect(msg.content).toBe('你好，帮我梳理一下');
    expect((msg.provenance as Record<string, unknown>).source).toBe('user');
    expect(msg.message_status).toBe('complete');
    expect(String(msg.content_fingerprint)).toMatch(/^fnv1a-/);
    expect(updated.message_ids).toEqual([msg.id]);
    // 两个事件：消息 created（元数据）+ 线程 updated
    expect(built.events).toHaveLength(2);
    const msgEvtPayload = JSON.stringify(built.events[0].payload);
    expect(msgEvtPayload).not.toContain('你好，帮我梳理一下'); // 正文不进事件
    expect(built.events[0].payload).toMatchObject({ role: 'user', thread_id: thread.id });
    expect(built.events[1].payload).toMatchObject({ changed_fields: ['message_ids'], message_count: 1 });
    // 正文指纹不得进入不可擦除事件信封（9A-2a P0-4）
    expect(JSON.stringify(built.events)).not.toContain('content_fingerprint');
  });

  it('两条消息有序追加到 message_ids', () => {
    let thread = makeThread();
    const m1 = buildAppendUserMessage(thread, { thread_id: thread.id, content: '第一条' });
    thread = m1.objects[1] as Record<string, unknown>;
    const m2 = buildAppendUserMessage(thread, { thread_id: thread.id, content: '第二条' });
    const updated = m2.objects[1] as Record<string, unknown>;
    expect((updated.message_ids as string[])).toHaveLength(2);
    expect((updated.message_ids as string[])[0]).toBe((m1.objects[0] as Record<string, unknown>).id);
  });

  it('空内容拒绝；超长拒绝', () => {
    const thread = makeThread();
    expect(() => buildAppendUserMessage(thread, { thread_id: thread.id, content: '' })).toThrow();
    expect(() =>
      buildAppendUserMessage(thread, { thread_id: thread.id, content: 'x'.repeat(64 * 1024 + 1) }),
    ).toThrow();
  });

  it('线程不存在 → ERR_NOT_FOUND；归档线程追加 → ERR_INVALID_STATE', () => {
    const thread = makeThread();
    expect(() => buildAppendUserMessage(null, { thread_id: thread.id, content: 'a' })).toThrow(StorageError);
    const archived = buildArchiveConversationThread(thread, { thread_id: thread.id }).objects[0];
    expect(() => buildAppendUserMessage(archived, { thread_id: thread.id, content: 'a' })).toThrow(StorageError);
  });
});

describe('buildRecordAssistantResponse（仅主进程内部）', () => {
  it('AI 回复：role=assistant、provenance.source=model、带 turn_id/provider/model/context_used_ref，事件无正文无指纹', () => {
    const thread = makeThread();
    const ctx = '33333333-3333-4333-8333-333333333333';
    const built = buildRecordAssistantResponse(thread, {
      thread_id: thread.id,
      turn_id: 'turn-abc12345',
      content: '这是 AI 的完整回复正文，不应出现在事件里',
      provider: 'zhipu',
      model: 'glm-4-flash',
      context_used_ref: ctx,
    });
    const msg = built.objects[0] as Record<string, unknown>;
    expect(msg.role).toBe('assistant');
    expect(msg.turn_id).toBe('turn-abc12345');
    expect(msg.provenance).toMatchObject({ source: 'model', provider: 'zhipu', model: 'glm-4-flash' });
    expect(msg.context_used_ref).toBe(ctx);
    expect(msg.source).toBe('system');
    expect(built.events[0].actor).toBe('system');
    expect(built.events[0].payload).toMatchObject({ turn_id: 'turn-abc12345', role: 'assistant' });
    expect(JSON.stringify(built.events[0].payload)).not.toContain('完整回复正文');
    expect(JSON.stringify(built.events)).not.toContain('content_fingerprint');
  });

  it('AI 回复缺 turn_id 拒绝（幂等必须基于主进程 turn，而非 renderer 临时值）', () => {
    const thread = makeThread();
    expect(() =>
      buildRecordAssistantResponse(thread, { thread_id: thread.id, content: 'x' } as never),
    ).toThrow();
  });
});

describe('ConversationTurn 生命周期（9A-2a，执行态非成长态）', () => {
  it('合法主链 queued→user_committed→model_running→completed；事件无正文', () => {
    const thread = makeThread();
    const open = buildOpenTurn(thread, { thread_id: thread.id, turn_id: 'turn-0001', provider: 'p', model: 'm' });
    let turn = open.objects[0] as Record<string, unknown>;
    expect(turn.turn_status).toBe('queued');
    turn = buildAdvanceTurn(turn, { to: 'user_committed', user_message_id: crypto.randomUUID() }).objects[0] as Record<string, unknown>;
    turn = buildAdvanceTurn(turn, { to: 'model_running' }).objects[0] as Record<string, unknown>;
    const done = buildAdvanceTurn(turn, { to: 'completed', assistant_message_id: crypto.randomUUID() });
    expect((done.objects[0] as Record<string, unknown>).turn_status).toBe('completed');
  });

  it('model_running 可转 failed/aborted/interrupted；interrupted 可回 model_running 重试；终态不可再变', () => {
    expect(TURN_TRANSITIONS.model_running).toEqual(['completed', 'failed', 'aborted', 'interrupted', 'awaiting_consent']);
    expect(TURN_TRANSITIONS.awaiting_consent).toEqual(['model_running', 'failed', 'aborted']);
    assertTurnTransition('interrupted', 'model_running'); // 不抛
    expect(() => assertTurnTransition('completed', 'model_running')).toThrow(StorageError);
    expect(() => assertTurnTransition('queued', 'completed')).toThrow(StorageError); // 不能跳级
  });

  it('归档线程不能开轮次', () => {
    const thread = makeThread();
    const archived = buildArchiveConversationThread(thread, { thread_id: thread.id }).objects[0];
    expect(() => buildOpenTurn(archived, { thread_id: thread.id, turn_id: 'turn-x1234567' })).toThrow(StorageError);
  });
});

describe('数据域隔离（9A-2a P0-1）', () => {
  it('conversation_thread/message/conversation_turn 是工作空间记录，其余为成长域', () => {
    expect(isWorkspaceRecordType('message')).toBe(true);
    expect(isWorkspaceRecordType('conversation_turn')).toBe(true);
    expect(isWorkspaceRecordType('action')).toBe(false);
    expect(isWorkspaceRecordType('reflection')).toBe(false);
    const parts = partitionByDomain([
      { type: 'action' }, { type: 'message' }, { type: 'conversation_thread' }, { type: 'note' },
    ] as never);
    expect(parts.workspace).toHaveLength(2);
    expect(parts.growth).toHaveLength(2);
  });
});

describe('archive / rename', () => {
  it('归档：thread_status=archived + archived_at + updated 事件；重复归档幂等无事件', () => {
    const thread = makeThread();
    const a1 = buildArchiveConversationThread(thread, { thread_id: thread.id });
    expect((a1.objects[0] as Record<string, unknown>).thread_status).toBe('archived');
    expect(a1.events).toHaveLength(1);
    const a2 = buildArchiveConversationThread(a1.objects[0], { thread_id: thread.id });
    expect(a2.events).toHaveLength(0);
  });

  it('改名：标题更新 + 事件；标题未变不产生事件；归档后改名报错', () => {
    const thread = makeThread();
    const r1 = buildRenameConversationThread(thread, { thread_id: thread.id, title: 'WPS 考试准备' });
    expect((r1.objects[0] as Record<string, unknown>).title).toBe('WPS 考试准备');
    expect(r1.events).toHaveLength(1);
    const same = buildRenameConversationThread(r1.objects[0], { thread_id: thread.id, title: 'WPS 考试准备' });
    expect(same.events).toHaveLength(0);
    const archived = buildArchiveConversationThread(thread, { thread_id: thread.id }).objects[0];
    expect(() => buildRenameConversationThread(archived, { thread_id: thread.id, title: 'x' })).toThrow(
      StorageError,
    );
  });
});

describe('原子 Turn 编排（9A-2b-1）', () => {
  it('StartConversationTurn 单事务同时产出 Thread+用户Message+Turn(user_committed)，落盘即 user_committed 不持久化 queued', () => {
    const built = buildStartConversationTurn(null, { content: '你好', turn_id: 'turn-start-001', entry_mode: 'decide' });
    const types = built.objects.map((o) => (o as Record<string, unknown>).type);
    expect(types).toEqual(['conversation_thread', 'message', 'conversation_turn']);
    const thread = built.objects[0] as Record<string, unknown>;
    const msg = built.objects[1] as Record<string, unknown>;
    const turn = built.objects[2] as Record<string, unknown>;
    expect(turn.turn_status).toBe('user_committed');
    expect(turn.user_message_id).toBe(msg.id);
    expect((thread.message_ids as string[])).toEqual([msg.id]);
    expect(msg.turn_id).toBe('turn-start-001');
    expect(msg.role).toBe('user');
    // 事件无正文无指纹
    expect(JSON.stringify(built.events)).not.toContain('你好');
    expect(JSON.stringify(built.events)).not.toContain('content_fingerprint');
  });

  it('已有线程开轮：不新建线程，只更新 message_ids', () => {
    const thread = makeThread();
    const built = buildStartConversationTurn(thread, { thread_id: thread.id, content: '继续', turn_id: 'turn-start-002' });
    expect(built.objects[0].id).toBe(thread.id);
    expect(built.objects.map((o) => o.type)).toEqual(['conversation_thread', 'message', 'conversation_turn']);
  });

  it('CompleteConversationTurn 单事务产出 assistant Message+Turn(completed)，带执行元数据，事件无正文', () => {
    const started = buildStartConversationTurn(null, { content: '问题', turn_id: 'turn-c-001' });
    const thread = started.objects[0];
    let turn = started.objects[2];
    turn = buildMarkTurnRunning(turn).objects[0];
    const done = buildCompleteConversationTurn(thread, turn, {
      turn_id: 'turn-c-001',
      content: '完整 AI 回答正文',
      request_id: 'req-1',
      provider: 'zhipu',
      model: 'glm-4-flash',
      prompt_policy_version: 'gp-dialogue-v1',
      used_message_ids: [started.objects[1].id],
    });
    const t = done.objects[0] as Record<string, unknown>;
    const ai = done.objects[1] as Record<string, unknown>;
    const tn = done.objects[2] as Record<string, unknown>;
    expect(ai.role).toBe('assistant');
    // P0-5：执行元数据归 Turn，Message 不再复制
    expect((ai as Record<string, unknown>).prompt_policy_version).toBeUndefined();
    expect((ai as Record<string, unknown>).completed_at).toBeUndefined();
    expect(tn.turn_status).toBe('completed');
    expect(tn.assistant_message_id).toBe(ai.id);
    expect(tn.prompt_policy_version).toBe('gp-dialogue-v1');
    expect(tn.completed_at).toBeTruthy();
    expect((tn.used_message_ids as string[]).length).toBeGreaterThanOrEqual(1);
    expect((t.message_ids as string[]).length).toBe(2);
    expect(JSON.stringify(done.events)).not.toContain('完整 AI 回答正文');
    expect(JSON.stringify(done.events)).not.toContain('content_fingerprint');
  });

  it('Turn 未到 model_running 不能 Complete（必须先 running）', () => {
    const started = buildStartConversationTurn(null, { content: 'q', turn_id: 'turn-x-0001' });
    expect(() =>
      buildCompleteConversationTurn(started.objects[0], started.objects[2], {
        turn_id: 'turn-x-0001', content: 'a', prompt_policy_version: 'v1', used_message_ids: [],
      }),
    ).toThrow(StorageError);
  });

  it('Fail/Abort/Interrupt 只改 Turn 不产生 assistant Message', () => {
    const started = buildStartConversationTurn(null, { content: 'q', turn_id: 'turn-s-0001' });
    let turn = buildMarkTurnRunning(started.objects[2]).objects[0];
    const failed = buildSettleTurn(turn, { outcome: 'failed', error_code: 'network' });
    expect(failed.objects).toHaveLength(1);
    expect((failed.objects[0] as Record<string, unknown>).turn_status).toBe('failed');
    expect(failed.objects[0] as unknown as Record<string, unknown>).not.toHaveProperty('content');
    // interrupted 可回 running 后完成
    const started2 = buildStartConversationTurn(null, { content: 'q2', turn_id: 'turn-s-0002' });
    let t2 = buildMarkTurnRunning(started2.objects[2]).objects[0];
    t2 = buildSettleTurn(t2, { outcome: 'interrupted' }).objects[0];
    expect((t2 as Record<string, unknown>).turn_status).toBe('interrupted');
    t2 = buildMarkTurnRunning(t2).objects[0];
    expect((t2 as Record<string, unknown>).turn_status).toBe('model_running');
  });
});

