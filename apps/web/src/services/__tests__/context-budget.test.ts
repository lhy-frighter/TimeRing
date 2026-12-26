/**
 * context-budget 单测（M2C·C1）：
 * 白名单闭集、未确认内容不进上下文、最小包组装、对话回执计数、六段回执可读。
 */
import { describe, it, expect } from 'vitest';
import {
  ALLOWED_CATEGORIES,
  filterConfirmedOnly,
  buildContextPackage,
  buildContextUsage,
  buildDialogueUsage,
  formatContextReceipt,
} from '../context-budget';

describe('filterConfirmedOnly', () => {
  it('只放行 confirmed，剔除 candidate/proposed', () => {
    const items = [
      { id: '1', insight_status: 'confirmed' },
      { id: '2', insight_status: 'candidate' },
      { id: '3', status: 'proposed' },
      { id: '4', status: 'active' },
    ];
    const out = filterConfirmedOnly(items).map((x) => x.id);
    expect(out).toEqual(['1', '4']);
  });
});

describe('buildContextPackage 最小包', () => {
  it('只收非空白名单内容，空类别不出现', () => {
    const pkg = buildContextPackage({
      currentQuestion: '我最近有点乱',
      chosenDomains: [],
      confirmedDirections: [{ id: 'g1', title: '数学建模', insight_status: 'confirmed' as const }],
      confirmedCommitments: [{ id: 'c1', title: '未确认承诺', insight_status: 'candidate' as const }],
      authorizedExperiences: [],
    });
    expect(Object.keys(pkg).sort()).toEqual(['confirmed_direction', 'current_question']);
  });

  it('白名单是闭集，类别数不被私自扩展', () => {
    expect(ALLOWED_CATEGORIES).toHaveLength(5);
  });
});

describe('buildContextUsage 六段回执', () => {
  it('used 只含非空类别，默认处置与路由正确', () => {
    const pkg = buildContextPackage({
      currentQuestion: 'q',
      confirmedDirections: [{ title: '方向A' }],
    });
    const u = buildContextUsage(pkg, 'cloud', { containsSensitive: false });
    expect(u.used.map((x) => x.category)).toEqual(['current_question', 'confirmed_direction']);
    expect(u.route).toBe('cloud');
    expect(u.containsSensitive).toBe(false);
    expect(u.allowed).toHaveLength(5);
    expect(u.disposal).toContain('确认门');
  });
});

describe('buildDialogueUsage 对话回执', () => {
  it('把组装上下文映射计数，候选洞察不混入', () => {
    const u = buildDialogueUsage(
      {
        activeGoals: [{ id: 'g', title: '数学建模' }],
        pendingActions: [{ id: 'a1', title: '梳理赛题' }, { id: 'a2', title: '组队' }],
        recentCompletedActions: [],
        recentReflections: [],
        confirmedInsights: [
          { id: 'i1', content: '我适合小步推进', insight_status: 'confirmed' },
          { id: 'i2', content: '不该出现的候选', insight_status: 'candidate' },
        ],
        openQuestions: [],
      },
      'rule',
      '我今天怎么安排',
    );
    const cats = Object.fromEntries(u.used.map((x) => [x.category, x.items]));
    expect(cats.current_question).toBe(1);
    expect(cats.confirmed_direction).toBe(1);
    // 2 待办 + 1 已确认洞察 = 3；候选洞察被剔除
    expect(cats.authorized_experience).toBe(3);
  });
});

describe('formatContextReceipt', () => {
  it('空上下文与非空上下文都可读，含去向与处置', () => {
    const empty = buildContextUsage({}, 'rule');
    const t1 = formatContextReceipt(empty).join('\n');
    expect(t1).toContain('只使用了你刚输入');
    expect(t1).toContain('本地规则');

    const u = buildContextUsage(
      buildContextPackage({ currentQuestion: '考研还是工作', confirmedDirections: [{ title: '考研方向' }] }),
      'cloud',
    );
    const t2 = formatContextReceipt(u).join('\n');
    expect(t2).toContain('你本次说的问题：1 条');
    expect(t2).toContain('云端');
    expect(t2).toContain('之后：');
  });
});
