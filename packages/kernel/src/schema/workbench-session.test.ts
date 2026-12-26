/**
 * W4：临时工作台会话状态机单测（契约 docs/WORKBENCH-SESSION-CONTRACT.md v2）。
 */
import { describe, expect, it } from 'vitest';
import {
  WorkbenchSessionFileEnvelopeSchema,
  WorkbenchSessionError,
  WORKBENCH_SESSION_TTL_MS,
  applyWorkbenchSessionAbandon,
  applyWorkbenchSessionArchive,
  applyWorkbenchSessionAttachAction,
  applyWorkbenchSessionUpdate,
  buildWorkbenchSessionCreate,
  isWorkbenchSessionExpired,
} from './workbench-session';
import type { WorkbenchSession } from './workbench-session';

const NOW = '2026-11-24T03:00:00.000Z';
const EXPIRES = '2026-12-24T03:00:00.000Z';
const SID = '11111111-1111-4111-8111-111111111111';
const AID = '22222222-2222-4222-8222-222222222222';
const AID2 = '33333333-3333-4333-8333-333333333333';
const MAT = '44444444-4444-4444-8444-444444444444';
const MAT2 = '55555555-5555-4555-8555-555555555555';

function create(overrides: Record<string, unknown> = {}): WorkbenchSession {
  return buildWorkbenchSessionCreate({
    session_id: SID,
    title: '准备数学建模比赛',
    request_text: '我要准备数学建模比赛，帮我整理资料并制定计划。',
    origin: 'chat',
    created_at: NOW,
    expires_at: EXPIRES,
    ...overrides,
  });
}

describe('WorkbenchSession Create', () => {
  it('构造 draft 初态：revision=1、change_log 恰一条 create、keep_plan/快照为空', () => {
    const s = create();
    expect(s.phase).toBe('draft');
    expect(s.revision).toBe(1);
    expect(s.change_log).toHaveLength(1);
    expect(s.change_log[0]).toMatchObject({ seq: 1, intent: 'create', actor: 'user' });
    expect(s.keep_plan).toEqual({ action_ids: [], reflection_ids: [], knowledge_ids: [] });
    expect(s.confirmed_snapshot).toBeNull();
    expect(s.saved_action_id).toBeNull();
    expect(s.archive_receipt_id).toBeNull();
  });

  it('V5 只保存来源消息身份；旧档缺省为 null，不复制回复正文', () => {
    const s = create({ source_thread_id: 'thread-a', source_message_id: 'message-b' });
    expect(s.source_thread_id).toBe('thread-a');
    expect(s.source_message_id).toBe('message-b');
    expect(s).not.toHaveProperty('source_note');
    const legacy: Record<string, unknown> = { ...s };
    delete legacy.source_thread_id;
    delete legacy.source_message_id;
    const parsed = WorkbenchSessionFileEnvelopeSchema.parse({ schema_version: 1, sessions: [legacy] });
    expect(parsed.sessions[0]!.source_thread_id).toBeNull();
    expect(parsed.sessions[0]!.source_message_id).toBeNull();
  });

  it('未知字段拒绝（strict）', () => {
    expect(() => create({ sneaky: 1 })).toThrow();
  });

  it('空标题/空 request_text 拒绝', () => {
    expect(() => create({ title: '  ' })).toThrow();
    expect(() => create({ request_text: '' })).toThrow();
  });
});

describe('WorkbenchSession Update', () => {
  it('覆盖 title/request_text、追加材料去重、revision+1、change_log 追加 seq=2', () => {
    const s = create({ selected_material_ids: [MAT] });
    const next = applyWorkbenchSessionUpdate(s, {
      session_id: SID,
      base_revision: 1,
      request_text: '更新后的需求描述。',
      append_material_ids: [MAT, MAT2],
      at: '2026-11-24T03:05:00.000Z',
      detail: '补充了新资料',
    });
    expect(next.revision).toBe(2);
    expect(next.request_text).toBe('更新后的需求描述。');
    expect(next.title).toBe(s.title);
    expect(next.selected_material_ids).toEqual([MAT, MAT2]);
    expect(next.change_log).toHaveLength(2);
    expect(next.change_log[1]).toMatchObject({ seq: 2, intent: 'update', actor: 'user' });
    expect(next.change_log[1]!.fields).toContain('selected_material_ids');
    expect(next.updated_at).toBe('2026-11-24T03:05:00.000Z');
  });

  it('base_revision 不符 → ERR_SESSION_REVISION_CONFLICT', () => {
    const s = create();
    expect(() =>
      applyWorkbenchSessionUpdate(s, {
        session_id: SID,
        base_revision: 2,
        title: '新标题',
        at: NOW,
      }),
    ).toThrowError(WorkbenchSessionError);
    try {
      applyWorkbenchSessionUpdate(s, { session_id: SID, base_revision: 2, title: 'x', at: NOW });
    } catch (err) {
      expect((err as WorkbenchSessionError).code).toBe('ERR_SESSION_REVISION_CONFLICT');
    }
  });

  it('非法相位迁移 draft→archived 拒绝；合法 draft→awaiting_confirmation 允许', () => {
    const s = create();
    expect(() =>
      applyWorkbenchSessionUpdate(s, {
        session_id: SID,
        base_revision: 1,
        advance_phase_to: 'archived',
        at: NOW,
      }),
    ).toThrowError(/非法相位迁移/);
    const next = applyWorkbenchSessionUpdate(s, {
      session_id: SID,
      base_revision: 1,
      advance_phase_to: 'awaiting_confirmation',
      at: NOW,
    });
    expect(next.phase).toBe('awaiting_confirmation');
  });

  it('空更新无操作：不推进 revision、不写 change_log', () => {
    const s = create();
    const next = applyWorkbenchSessionUpdate(s, {
      session_id: SID,
      base_revision: 1,
      append_material_ids: [],
      append_capability_ids: [],
      at: NOW,
    });
    expect(next).toBe(s);
  });

  it('合法 draft→awaiting_confirmation 允许并写入 confirmed_snapshot；running 下写快照拒绝', () => {
    const s = create();
    const next = applyWorkbenchSessionUpdate(s, {
      session_id: SID,
      base_revision: 1,
      advance_phase_to: 'awaiting_confirmation',
      confirmed_snapshot: { request_text: '我要准备数学建模比赛', selected_material_ids: [MAT] },
      at: NOW,
    });
    expect(next.phase).toBe('awaiting_confirmation');
    expect(next.confirmed_snapshot).toMatchObject({ request_text: '我要准备数学建模比赛' });
    expect(next.change_log.at(-1)!.fields).toContain('confirmed_snapshot');
    const running = { ...next, phase: 'running' as const };
    expect(() =>
      applyWorkbenchSessionUpdate(running, {
        session_id: SID,
        base_revision: next.revision,
        confirmed_snapshot: { x: 1 },
        at: NOW,
      }),
    ).toThrowError(/confirmed_snapshot/);
  });

  it('终态会话拒绝更新', () => {
    const s = { ...create(), phase: 'abandoned' as const };
    expect(() =>
      applyWorkbenchSessionUpdate(s, { session_id: SID, base_revision: 1, title: 'x', at: NOW }),
    ).toThrowError(/终态/);
  });
});

describe('WorkbenchSession AttachAction', () => {
  it('running → action_created：saved_action_id/reflection_ids/run_status 落位', () => {
    const s = { ...create(), phase: 'running' as const };
    const { session: next, existing } = applyWorkbenchSessionAttachAction(s, {
      session_id: SID,
      base_revision: 1,
      action_id: AID,
      reflection_ids: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      run_status: { run_id: 'run-1', status: 'completed', steps: 3, ended_at: NOW },
      at: NOW,
    });
    expect(existing).toBe(false);
    expect(next.phase).toBe('action_created');
    expect(next.saved_action_id).toBe(AID);
    expect(next.run_status).toMatchObject({ run_id: 'run-1', steps: 3 });
    expect(next.change_log.at(-1)).toMatchObject({ intent: 'attach_action', actor: 'system' });
  });

  it('同 action 幂等命中（existing=true，不改 revision）', () => {
    const s = { ...create(), phase: 'running' as const, saved_action_id: AID };
    const { session: next, existing } = applyWorkbenchSessionAttachAction(s, {
      session_id: SID,
      base_revision: 1,
      action_id: AID,
      at: NOW,
    });
    expect(existing).toBe(true);
    expect(next).toBe(s);
  });

  it('异 action 冲突 → ERR_SESSION_ACTION_CONFLICT', () => {
    const s = { ...create(), phase: 'running' as const, saved_action_id: AID };
    expect(() =>
      applyWorkbenchSessionAttachAction(s, {
        session_id: SID,
        base_revision: 1,
        action_id: AID2,
        at: NOW,
      }),
    ).toThrowError(/拒绝改挂/);
  });

  it('draft 相位拒绝挂回（确认链未发生）', () => {
    const s = create();
    expect(() =>
      applyWorkbenchSessionAttachAction(s, { session_id: SID, base_revision: 1, action_id: AID, at: NOW }),
    ).toThrowError(/挂回行动/);
  });
});

describe('WorkbenchSession Archive', () => {
  const base = () => ({ ...create(), phase: 'action_created' as const, saved_action_id: AID });
  const keep = { action_ids: [AID], reflection_ids: [], knowledge_ids: [] };

  it('action_created → archived：keep_plan/archived_refs/回执落位', () => {
    const { session: next, existing } = applyWorkbenchSessionArchive(base(), {
      session_id: SID,
      base_revision: 1,
      keep_plan: keep,
      archived_refs: [{ id: AID, kind: 'action', title: '完成数学建模时间规划' }],
      archive_receipt_id: 'arch-1',
      at: NOW,
    });
    expect(existing).toBe(false);
    expect(next.phase).toBe('archived');
    expect(next.keep_plan).toEqual(keep);
    expect(next.archive_receipt_id).toBe('arch-1');
    expect(next.archived_refs).toHaveLength(1);
  });

  it('同回执同 keep_plan 幂等命中；同回执异 keep_plan 冲突', () => {
    const s = base();
    const { session: archived } = applyWorkbenchSessionArchive(s, {
      session_id: SID,
      base_revision: 1,
      keep_plan: keep,
      archived_refs: [{ id: AID, kind: 'action', title: '完成数学建模时间规划' }],
      archive_receipt_id: 'arch-1',
      at: NOW,
    });
    const replay = applyWorkbenchSessionArchive(archived, {
      session_id: SID,
      base_revision: archived.revision,
      keep_plan: keep,
      archive_receipt_id: 'arch-1',
      at: NOW,
    });
    expect(replay.existing).toBe(true);
    expect(() =>
      applyWorkbenchSessionArchive(archived, {
        session_id: SID,
        base_revision: archived.revision,
        keep_plan: { action_ids: [], reflection_ids: [], knowledge_ids: [] },
        archive_receipt_id: 'arch-1',
        at: NOW,
      }),
    ).toThrowError(/保留计划/);
  });

  it('running 相位不可直接归档', () => {
    const s = { ...create(), phase: 'running' as const };
    expect(() =>
      applyWorkbenchSessionArchive(s, {
        session_id: SID,
        base_revision: 1,
        keep_plan: keep,
        archive_receipt_id: 'arch-2',
        at: NOW,
      }),
    ).toThrowError(/仅 action_created 可归档/);
  });
});

describe('WorkbenchSession Abandon / TTL / Envelope', () => {
  it('非终态 → abandoned（幂等重放 existing=true）', () => {
    const s = create();
    const { session: next } = applyWorkbenchSessionAbandon(s, {
      session_id: SID,
      base_revision: 1,
      reason: '用户放弃',
      at: NOW,
    });
    expect(next.phase).toBe('abandoned');
    expect(next.failure_note).toBe('用户放弃');
    const replay = applyWorkbenchSessionAbandon(next, {
      session_id: SID,
      base_revision: next.revision,
      reason: '用户放弃',
      at: NOW,
    });
    expect(replay.existing).toBe(true);
  });

  it('TTL 判断：过期/未过期/非法时间', () => {
    const s = create();
    expect(isWorkbenchSessionExpired(s, Date.parse(EXPIRES) - 1)).toBe(false);
    expect(isWorkbenchSessionExpired(s, Date.parse(EXPIRES))).toBe(true);
    expect(isWorkbenchSessionExpired({ ...s, expires_at: 'not-a-date' }, Date.now())).toBe(false);
  });

  it('TTL 常量为 30 天（契约 v2）', () => {
    expect(WORKBENCH_SESSION_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it('文件信封 strict：未知键拒绝、超量会话拒绝', () => {
    expect(() => WorkbenchSessionFileEnvelopeSchema.parse({ schema_version: 1, sessions: [], extra: 1 })).toThrow();
    const s = create();
    expect(() => WorkbenchSessionFileEnvelopeSchema.parse({ schema_version: 2, sessions: [s] })).toThrow();
    expect(WorkbenchSessionFileEnvelopeSchema.parse({ schema_version: 1, sessions: [s] }).sessions).toHaveLength(1);
  });
});

describe('WorkbenchSession W4 收口（退回卡四项）', () => {
  it('能力 ID 允许非 UUID 内置标识（builtin.*），空串仍拒绝', () => {
    const s = create({ selected_capability_ids: ['builtin.deterministic-filter'] });
    expect(s.selected_capability_ids).toEqual(['builtin.deterministic-filter']);
    const next = applyWorkbenchSessionUpdate(s, {
      session_id: SID,
      base_revision: s.revision,
      append_capability_ids: ['builtin.web-search'],
      at: NOW,
    });
    expect(next.selected_capability_ids).toEqual(['builtin.deterministic-filter', 'builtin.web-search']);
    expect(() => create({ selected_capability_ids: ['   '] })).toThrow();
  });

  it('running → awaiting_confirmation 允许（运行中断后重新确认）', () => {
    const s = { ...create(), phase: 'running' as const };
    const next = applyWorkbenchSessionUpdate(s, {
      session_id: SID,
      base_revision: s.revision,
      advance_phase_to: 'awaiting_confirmation',
      at: NOW,
      detail: '运行中断，重新确认发送范围',
    });
    expect(next.phase).toBe('awaiting_confirmation');
  });

  it('pending_action：Update 可写、attach 消费置 null', () => {
    const s = { ...create(), phase: 'running' as const };
    const withPending = applyWorkbenchSessionUpdate(s, {
      session_id: SID,
      base_revision: s.revision,
      pending_action: { title: '完成一次灵敏度分析练习', due_date: null },
      at: NOW,
    });
    expect(withPending.pending_action).toEqual({ title: '完成一次灵敏度分析练习', due_date: null });
    const attached = applyWorkbenchSessionAttachAction(withPending, {
      session_id: SID,
      base_revision: withPending.revision,
      action_id: AID,
      at: NOW,
    });
    expect(attached.session.pending_action).toBeNull();
    expect(attached.session.phase).toBe('action_created');
  });

  it('archived_refs 未镜像 keep_plan 冲突（缺引用/异类别）', () => {
    const s = { ...create(), phase: 'action_created' as const, saved_action_id: AID };
    const keep = { action_ids: [AID], reflection_ids: [], knowledge_ids: [] };
    expect(() =>
      applyWorkbenchSessionArchive(s, {
        session_id: SID,
        base_revision: 1,
        keep_plan: keep,
        archived_refs: [],
        archive_receipt_id: 'arch-9',
        at: NOW,
      }),
    ).toThrowError(/镜像/);
    expect(() =>
      applyWorkbenchSessionArchive(s, {
        session_id: SID,
        base_revision: 1,
        keep_plan: keep,
        archived_refs: [{ id: AID, kind: 'reflection', title: 'x' }],
        archive_receipt_id: 'arch-9',
        at: NOW,
      }),
    ).toThrowError(/应为 action/);
  });

  it('归档清理临时内容：request_text 清空、confirmed_snapshot/selected_*/pending_action 置空', () => {
    const s = {
      ...create({ selected_capability_ids: ['builtin.deterministic-filter'] }),
      phase: 'action_created' as const,
      saved_action_id: AID,
      confirmed_snapshot: { request_text: '我要准备数学建模比赛', knowledge_ids: [MAT] },
      pending_action: { title: '完成一次灵敏度分析练习', due_date: null },
    };
    const { session: next } = applyWorkbenchSessionArchive(s, {
      session_id: SID,
      base_revision: 1,
      keep_plan: { action_ids: [AID], reflection_ids: [], knowledge_ids: [] },
      archived_refs: [{ id: AID, kind: 'action', title: '完成一次灵敏度分析练习' }],
      archive_receipt_id: 'arch-10',
      at: NOW,
    });
    expect(next.request_text).toBe('');
    expect(next.confirmed_snapshot).toBeNull();
    expect(next.selected_material_ids).toEqual([]);
    expect(next.selected_capability_ids).toEqual([]);
    expect(next.pending_action).toBeNull();
    expect(next.keep_plan).toEqual({ action_ids: [AID], reflection_ids: [], knowledge_ids: [] });
  });

  it('Abandon 输入接受 run_id（主进程据此终止运行）', () => {
    const s = { ...create(), phase: 'running' as const };
    const { session: next } = applyWorkbenchSessionAbandon(s, {
      session_id: SID,
      base_revision: s.revision,
      reason: '运行中放弃',
      run_id: 'run-123',
      at: NOW,
    });
    expect(next.phase).toBe('abandoned');
    expect(next.failure_note).toBe('运行中放弃');
  });
});
