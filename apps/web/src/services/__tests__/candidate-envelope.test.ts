/**
 * candidate-envelope 单测（M2C·C1）：
 * 信封必填与默认值、裁决状态机、过期、类型守卫、假设式措辞检测与保守改写。
 */
import { describe, it, expect } from 'vitest';
import {
  AI_CANDIDATE_LABEL,
  PROMPT_CONTRACT_VERSION,
  createCandidateEnvelope,
  decideCandidate,
  isExpiredCandidate,
  expireIfDue,
  isCandidateEnvelope,
  findDirectivePhrases,
  isHypothetical,
  toHypothetical,
} from '../candidate-envelope';
import type { ContextUsage } from '../context-budget';

const usage: ContextUsage = {
  allowed: ['current_question'],
  used: [{ category: 'current_question', items: 1 }],
  why: 'test',
  containsSensitive: false,
  route: 'rule',
  disposal: 'd',
};

const base = {
  candidate_type: 'gap' as const,
  context_used: usage,
  payload: { reason: 'vague-action' },
};

describe('createCandidateEnvelope', () => {
  it('补齐固定标注/契约版本/时间/pending 状态等默认值', () => {
    const env = createCandidateEnvelope(base);
    expect(env.ai_label).toBe(AI_CANDIDATE_LABEL);
    expect(env.wording).toBe('hypothetical');
    expect(env.prompt_contract_version).toBe(PROMPT_CONTRACT_VERSION);
    expect(env.state).toBe('pending');
    expect(env.confirmation).toBeNull();
    expect(env.allow_reappear).toBe(true);
    expect(env.model).toBeNull();
    expect(env.expires_at).toBeNull();
    expect(typeof env.id).toBe('string');
    expect(Number.isNaN(Date.parse(env.created_at))).toBe(false);
  });

  it('缺类型/上下文/产物时抛错，不造来源不明的候选', () => {
    expect(() => createCandidateEnvelope({ ...base, candidate_type: '' })).toThrow();
    // @ts-expect-error 故意缺 context_used
    expect(() => createCandidateEnvelope({ candidate_type: 'gap', payload: {} })).toThrow();
    expect(() => createCandidateEnvelope({ ...base, payload: null })).toThrow();
  });

  it('expires_in_ms 生成未来失效时间', () => {
    const now = new Date('2026-09-01T00:00:00.000Z');
    const env = createCandidateEnvelope({ ...base, expires_in_ms: 60_000, now });
    expect(env.expires_at).toBe('2026-09-01T00:01:00.000Z');
  });
});

describe('decideCandidate 状态机', () => {
  it('接受/改后接受带确认记录，不改原对象', () => {
    const env = createCandidateEnvelope(base);
    const acc = decideCandidate(env, 'accepted', { now: new Date('2026-09-01T00:00:00Z') });
    expect(acc.state).toBe('accepted');
    expect(acc.confirmation?.decided).toBe(true);
    expect(acc.confirmation?.decision).toBe('accepted');
    expect(env.state).toBe('pending'); // 不可变
    const mod = decideCandidate(env, 'modified', { modifiedPayload: { reason: 'x' } });
    expect(mod.confirmation?.modified).toBe(true);
    expect(mod.payload).toEqual({ reason: 'x' });
  });

  it('拒绝后不允许再次出现', () => {
    const env = createCandidateEnvelope(base);
    const rej = decideCandidate(env, 'rejected');
    expect(rej.state).toBe('rejected');
    expect(rej.allow_reappear).toBe(false);
  });
});

describe('过期', () => {
  it('到点把 pending 标 expired，未到期不动', () => {
    const env = createCandidateEnvelope({ ...base, expires_in_ms: 1000, now: new Date('2026-09-01Z') });
    expect(isExpiredCandidate(env, new Date('2026-09-01T00:00:00.500Z'))).toBe(false);
    expect(isExpiredCandidate(env, new Date('2026-09-01T00:00:02Z'))).toBe(true);
    const expired = expireIfDue(env, new Date('2026-09-01T00:00:02Z'));
    expect(expired.state).toBe('expired');
    // 已裁决的不再被过期覆盖
    const accepted = decideCandidate(env, 'accepted');
    expect(expireIfDue(accepted, new Date('2030-01-01Z')).state).toBe('accepted');
  });
});

describe('isCandidateEnvelope', () => {
  it('识别真信封、拒绝普通对象', () => {
    expect(isCandidateEnvelope(createCandidateEnvelope(base))).toBe(true);
    expect(isCandidateEnvelope({ id: 'x' })).toBe(false);
    expect(isCandidateEnvelope(null)).toBe(false);
  });
});

describe('假设式措辞', () => {
  it('命中指令性/断言式表达', () => {
    expect(findDirectivePhrases('你应该立刻报名')).toContain('你应该');
    expect(findDirectivePhrases('你就是能力不够')).toHaveLength(1);
    expect(findDirectivePhrases('系统判断你适合科研')).toContain('系统判断你');
    expect(isHypothetical('这可能与你最近的节奏有关，是否成立由你判断')).toBe(true);
    expect(isHypothetical('你必须坚持')).toBe(false);
  });
  it('toHypothetical 做保守替换', () => {
    expect(toHypothetical('你应该先拆成小步')).toBe('这可能需要先拆成小步');
    expect(toHypothetical('普通文本保持不变')).toBe('普通文本保持不变');
  });
});
