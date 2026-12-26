/**
 * completion-flow 单测（M2B·B3）：
 * L0 一键完成不写备注/校准；L1 留一句（感受拼接）；L2 六问→reflection（全空不建）；
 * 六出口；修正认识只产 candidate insight 不自动 confirmed；不处理/关闭不写 next_resolution。
 */
import { describe, it, expect } from 'vitest';
import type { Kernel, AnyObject } from '@growth-partner/kernel';
import {
  buildReflectionContent, buildResultNote, finishAction, finishActionFile, REVIEW_QUESTIONS, RESOLUTION_CLOSE,
} from '../completion-flow';

function makeFakeKernel() {
  const store: AnyObject[] = [{
    id: 'a1', type: 'action', status: 'active', action_status: 'pending', title: '一件事',
  } as unknown as AnyObject];
  let n = 0;
  const completed: Record<string, unknown>[] = [];
  const kernel = {
    store, completed,
    completeAction(id: string, note?: string, calib?: { gap_reason?: string | null; next_resolution?: string | null }) {
      const idx = store.findIndex((o) => o.id === id);
      const patch: Record<string, unknown> = { action_status: 'done', completed_at: 'now' };
      if (note !== undefined) patch.result_note = note;
      if (calib !== undefined) { patch.gap_reason = calib.gap_reason ?? null; patch.next_resolution = calib.next_resolution ?? null; }
      store[idx] = { ...store[idx], ...patch } as AnyObject;
      completed.push({ id, note, calib });
      return store[idx];
    },
    recordObject(input: Record<string, unknown>): AnyObject {
      const o = { id: `new-${++n}`, source: 'user', status: 'active', ...input } as unknown as AnyObject;
      store.push(o);
      return o;
    },
  };
  return kernel as unknown as Kernel & { store: AnyObject[]; completed: Record<string, unknown>[] };
}
const action = () => ({
  id: 'a1',
  action: (k: Kernel & { store: AnyObject[] }) => k.store.find((o) => o.id === 'a1') as Record<string, unknown>,
});

describe('纯函数', () => {
  it('buildResultNote：实际发生+感受拼接；全空返回 undefined', () => {
    expect(buildResultNote('做完了', '比预期顺')).toBe('做完了\n感受/变化：比预期顺');
    expect(buildResultNote('只发生', '')).toBe('只发生');
    expect(buildResultNote('  ', undefined)).toBeUndefined();
  });
  it('buildReflectionContent：只汇编非空答案，带问题标签', () => {
    const text = buildReflectionContent({ [REVIEW_QUESTIONS[0].id]: '我决定先做小的', 'other': '', [REVIEW_QUESTIONS[3].id]: '时间不够是环境' });
    expect(text).toContain('【真正由我作出的决定是哪些？】我决定先做小的');
    expect(text).toContain('环境');
    expect(text).not.toContain('other');
    expect(buildReflectionContent({ a: '  ' })).toBe('');
    expect(buildReflectionContent(undefined)).toBe('');
  });
});

describe('finishAction 三级路径', () => {
  it('L0 直接完成：无 result_note、无校准、无衍生对象', () => {
    const k = makeFakeKernel();
    const out = finishAction(k, { actionId: 'a1', level: 0 });
    const a = action().action(k);
    expect(a.action_status).toBe('done');
    expect(a.result_note).toBeUndefined();
    expect(a.gap_reason).toBeUndefined();
    expect(k.store.filter((o) => o.type !== 'action').length).toBe(0);
    expect(out.reflectionId).toBeNull();
    expect(out.insightCandidateId).toBeNull();
  });

  it('L1 留一句：result_note 落库，不建 reflection/insight，不写校准', () => {
    const k = makeFakeKernel();
    finishAction(k, { actionId: 'a1', level: 1, happened: '看了两章', feeling: '还行' });
    const a = action().action(k);
    expect(a.result_note).toBe('看了两章\n感受/变化：还行');
    expect(a.next_resolution).toBeUndefined();
    expect(k.store.length).toBe(1);
  });

  it('L2 六问全空：不建 reflection；选了出口才写 next_resolution', () => {
    const k = makeFakeKernel();
    finishAction(k, { actionId: 'a1', level: 2, resolution: 'continue' });
    const a = action().action(k);
    expect(a.next_resolution).toBe('continue');
    expect(k.store.length).toBe(1);
  });

  it('L2 有六问答案：建一条 reflection 并链到行动', () => {
    const k = makeFakeKernel();
    const out = finishAction(k, { actionId: 'a1', level: 2, review: { [REVIEW_QUESTIONS[1].id]: '影响了室友' } });
    const r = k.store.find((o) => o.type === 'reflection') as Record<string, unknown>;
    expect(r).toBeTruthy();
    expect(r.trigger_event_ids).toEqual(['a1']);
    expect(out.reflectionId).toBe(r.id);
  });

  it('修正认识：只产 candidate 洞察（source=user），绝不 confirmed、不自动进内核', () => {
    const k = makeFakeKernel();
    const out = finishAction(k, {
      actionId: 'a1', level: 2, resolution: 'revise-understanding', newUnderstanding: '我其实不喜欢被催着做',
    });
    const ins = k.store.find((o) => o.type === 'insight') as Record<string, unknown>;
    expect(ins).toBeTruthy();
    expect(ins.insight_status).toBe('candidate');
    expect(ins.source).toBe('user');
    expect(ins.supporting_evidence_ids).toEqual(['a1']);
    expect(out.insightCandidateId).toBe(ins.id);
  });

  it('修正认识但没写内容：不产生空 insight', () => {
    const k = makeFakeKernel();
    finishAction(k, { actionId: 'a1', level: 2, resolution: 'revise-understanding', newUnderstanding: '   ' });
    expect(k.store.some((o) => o.type === 'insight')).toBe(false);
  });

  it('差距可"这次不解释"（空）；不处理/关闭时整体不写校准', () => {
    const k = makeFakeKernel();
    finishAction(k, { actionId: 'a1', level: 2, gapReason: '', resolution: RESOLUTION_CLOSE });
    const a = action().action(k);
    expect(a.gap_reason).toBeUndefined();
    expect(a.next_resolution).toBeUndefined();
  });
});

describe('finishActionFile 文件后端（M3·D1 第七纵切 + 8A）', () => {
  function makeSink() {
    const calls: Record<string, unknown>[] = [];
    const reflCalls: Record<string, unknown>[] = [];
    const sink = {
      async completeAction(cmd: Record<string, unknown>) {
        calls.push(cmd);
        return {};
      },
      async completeActionWithReflection(cmd: Record<string, unknown>) {
        reflCalls.push(cmd);
        return { reflection: { id: 'r-1' } };
      },
    };
    return { sink, calls, reflCalls };
  }

  it('L0：direct 判别位，只发 action_id，不带 result_note/校准', async () => {
    const { sink, calls } = makeSink();
    const out = await finishActionFile(sink, { actionId: 'a1', level: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ action_id: 'a1', completion_mode: 'direct' });
    expect(out.reflectionId).toBeNull();
  });

  it('简短完成：result_note / 差距出口随 brief 命令下发', async () => {
    const s1 = makeSink();
    await finishActionFile(s1.sink, { actionId: 'a1', level: 1, happened: '看了两章' });
    expect(s1.calls[0]).toMatchObject({ action_id: 'a1', completion_mode: 'brief', result_note: '看了两章' });

    const s2 = makeSink();
    await finishActionFile(s2.sink, { actionId: 'a1', level: 2, gapReason: 'capability-gap', resolution: 'adjust-method' });
    expect(s2.calls[0]).toMatchObject({ action_id: 'a1', completion_mode: 'brief', gap_reason: 'capability-gap', next_resolution: 'adjust-method' });
  });

  it('8A：L2 六问正文走 completeActionWithReflection（不再拦截），回带 reflectionId', async () => {
    const { sink, calls, reflCalls } = makeSink();
    const out = await finishActionFile(sink, {
      actionId: 'a1', level: 2,
      review: { [REVIEW_QUESTIONS[1].id]: '影响了室友', blank: '   ' },
      gapReason: 'capability-gap', resolution: 'adjust-method',
    });
    // 不再走 brief completeAction
    expect(calls).toHaveLength(0);
    expect(reflCalls).toHaveLength(1);
    expect(reflCalls[0]).toMatchObject({
      action_id: 'a1',
      reflection_source: 'six-questions',
      gap_reason: 'capability-gap',
      next_resolution: 'adjust-method',
    });
    expect(String(reflCalls[0].content)).toContain('影响了室友');
    // 空白答案被剔除
    expect((reflCalls[0].review_answers as Record<string, unknown>).blank).toBeUndefined();
    expect(out.reflectionId).toBe('r-1');
  });

  it('修正认识写了新理解 → 抛 insight 未迁移（8B）且不调用任何 sink；空白理解不拦截', async () => {
    const blocked = makeSink();
    await expect(
      finishActionFile(blocked.sink, {
        actionId: 'a1', level: 2, resolution: 'revise-understanding', newUnderstanding: '我需要更小一步',
      }),
    ).rejects.toMatchObject({ part: 'insight' });
    expect(blocked.calls).toHaveLength(0);
    expect(blocked.reflCalls).toHaveLength(0);

    const ok = makeSink();
    await finishActionFile(ok.sink, {
      actionId: 'a1', level: 2, resolution: 'revise-understanding', newUnderstanding: '   ',
    });
    expect(ok.calls).toHaveLength(1);
  });
});
