/**
 * M3·D1 UI 纵切：保存流可控故障注入测试（draft_id 与 submission key 分离版）。
 * 覆盖：首次提交生成并冻结 submission key；同键同语义重放；内容修改后换新键 + supersedes；
 * VERSION_CONFLICT 重水合同键继续；SCOPE_DENIED/NOT_MIGRATED 停止；IDEMPOTENCY_CONFLICT 不换键。
 */
import { describe, it, expect, vi } from 'vitest';
import { runCreateActionFlow, classifySaveFailure } from '../action-save-flow';

const INPUT = { title: '写实验报告', due_date: '2026-09-10' as string | undefined };

function stableFp(input: { title: string; due_date?: string | null }): string {
  return JSON.stringify([input.title, input.due_date ?? null]);
}

function makeDeps(overrides: Partial<Parameters<typeof runCreateActionFlow>[0]> = {}) {
  const calls = {
    commands: [] as { idempotencyKey?: string; input?: unknown }[],
    draftSaves: [] as Record<string, unknown>[],
    deleted: [] as string[],
    remoteCommits: [] as unknown[],
    rehydrates: 0,
    states: [] as string[],
    serverDraft: null as { draft_id: string; submission_idempotency_key?: string | null; submission_fingerprint?: string | null; supersedes_submission_key?: string | null; title?: string; due_date?: string | null } | null,
    commandOk: true as boolean,
    commandCode: undefined as string | undefined,
  };
  const deps = {
    command: vi.fn(async (cmd: { idempotencyKey?: string; input?: unknown }) => {
      calls.commands.push({ idempotencyKey: cmd.idempotencyKey, input: cmd.input });
      if (!calls.commandOk) return { ok: false, code: calls.commandCode };
      return {
        ok: true,
        receipt: { commit_id: 'c-' + calls.commands.length, generation: calls.commands.length },
        object: { id: 'a-' + calls.commands.length, type: 'action', title: 't' },
        event: { id: 'e-' + calls.commands.length, event_type: 'created' },
      };
    }),
    fingerprintOf: vi.fn(stableFp),
    saveDraft: vi.fn(async (draft: Record<string, unknown>) => {
      calls.draftSaves.push({ ...draft });
      // 模拟主进程 upsertDraft：按 draft_id 合并（保留此前已冻结的提交字段）
      const prev = calls.serverDraft;
      calls.serverDraft = {
        ...(prev ?? { draft_id: 'draft-1' }),
        ...draft,
        draft_id: (draft.draft_id as string) ?? prev?.draft_id ?? 'draft-1',
      };
      return { draft: calls.serverDraft };
    }),
    deleteDraft: vi.fn(async (key: string) => {
      calls.deleted.push(key);
    }),
    applyRemoteCommit: vi.fn((remote: unknown) => {
      calls.remoteCommits.push(remote);
    }),
    rehydrateSession: vi.fn(async () => {
      calls.rehydrates += 1;
    }),
    onState: vi.fn((s: string) => {
      calls.states.push(s);
    }),
    ...overrides,
  };
  return { deps, calls };
}

describe('classifySaveFailure（按稳定错误码分流）', () => {
  it('VERSION_CONFLICT → 重水合 + 可同键重试', () => {
    const info = classifySaveFailure('ERR_VERSION_CONFLICT');
    expect(info.rehydrate).toBe(true);
    expect(info.retryableSameKey).toBe(true);
  });
  it('SCOPE_DENIED / NOT_MIGRATED → 停止写入', () => {
    expect(classifySaveFailure('ERR_SCOPE_DENIED').stopWrites).toBe(true);
    expect(classifySaveFailure('ERR_NOT_MIGRATED').stopWrites).toBe(true);
  });
  it('IDEMPOTENCY_CONFLICT → 不换键绕过', () => {
    expect(classifySaveFailure('ERR_IDEMPOTENCY_CONFLICT').retryableSameKey).toBe(false);
  });
});

describe('runCreateActionFlow（draft_id/submission 分离）', () => {
  it('首次提交：纯编辑态草稿 → 冻结 submission key + 指纹 → 回执 → 删草稿', async () => {
    const { deps, calls } = makeDeps();
    const res = await runCreateActionFlow(deps, INPUT, null);
    expect(res.kind).toBe('saved');
    // 第一次 saveDraft：无 submission key（纯编辑态）
    expect(calls.draftSaves[0].submission_idempotency_key).toBeUndefined();
    // 第二次 saveDraft：冻结提交身份
    expect(calls.draftSaves[1].submission_idempotency_key).toBe(res.idempotencyKey);
    expect(calls.draftSaves[1].submission_fingerprint).toBe(stableFp(INPUT));
    expect(calls.deleted).toEqual([res.draftId]);
    expect(calls.states).toEqual(['saving', 'saved']);
  });

  it('来源经验引用不通过 renderer 命令注入：由主进程按草稿身份复核后写入', async () => {
    const { deps, calls } = makeDeps();
    const res = await runCreateActionFlow(deps, INPUT, null);
    expect(res.kind).toBe('saved');
    expect(calls.commands[0].input).toEqual(INPUT);
    expect(calls.commands[0].input).not.toHaveProperty('why_ref_ids');
    expect(calls.commands[0].input).not.toHaveProperty('source_action_ref');
  });

  it('同草稿同语义重试：沿用同一 submission key（不换键）', async () => {
    const { deps, calls } = makeDeps();
    const first = await runCreateActionFlow(deps, INPUT, null);
    const second = await runCreateActionFlow(deps, INPUT, {
      draftId: first.draftId,
      submissionIdempotencyKey: first.idempotencyKey,
      submissionFingerprint: stableFp(INPUT),
    });
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(calls.commands[1].idempotencyKey).toBe(first.idempotencyKey);
  });

  it('内容修改后再提交：新 submission key + supersedes 旧键（溯源）', async () => {
    const { deps, calls } = makeDeps();
    const first = await runCreateActionFlow(deps, INPUT, null);
    const changed = await runCreateActionFlow(
      deps,
      { title: '写实验报告（修订版）', due_date: '2026-09-10' },
      { draftId: first.draftId, submissionIdempotencyKey: first.idempotencyKey, submissionFingerprint: stableFp(INPUT) },
    );
    expect(changed.idempotencyKey).not.toBe(first.idempotencyKey);
    const freeze = calls.draftSaves.at(-1)!;
    expect(freeze.supersedes_submission_key).toBe(first.idempotencyKey);
  });

  it('VERSION_CONFLICT：重水合 + 草稿保留原 submission key', async () => {
    const { deps, calls } = makeDeps({
      command: vi.fn(async () => ({ ok: false, code: 'ERR_VERSION_CONFLICT' })),
    });
    const res = await runCreateActionFlow(deps, INPUT, null);
    expect(res.kind).toBe('failed');
    expect(res.failure?.rehydrate).toBe(true);
    expect(calls.rehydrates).toBe(1);
    expect(calls.deleted).toHaveLength(0);
    expect(calls.draftSaves.at(-1)!.submission_idempotency_key).toBe(res.idempotencyKey);
  });

  it('SCOPE_DENIED / NOT_MIGRATED：停止写入、不重水合、草稿保留', async () => {
    for (const code of ['ERR_SCOPE_DENIED', 'ERR_NOT_MIGRATED']) {
      const { deps, calls } = makeDeps({
        command: vi.fn(async () => ({ ok: false, code })),
      });
      const res = await runCreateActionFlow(deps, INPUT, null);
      expect(res.failure?.stopWrites).toBe(true);
      expect(calls.rehydrates).toBe(0);
      expect(calls.deleted).toHaveLength(0);
    }
  });

  it('IDEMPOTENCY_CONFLICT：conflict 态，不得换键绕过', async () => {
    const { deps, calls } = makeDeps({
      command: vi.fn(async () => ({ ok: false, code: 'ERR_IDEMPOTENCY_CONFLICT' })),
    });
    const res = await runCreateActionFlow(deps, INPUT, null);
    expect(res.kind).toBe('failed');
    expect(calls.states.at(-1)).toBe('conflict');
    expect(calls.deleted).toHaveLength(0);
  });
});
