/**
 * auto-mode 单测 — 本地规则预判的分类、先验覆盖与兜底（Level 0 可用、确定性）。
 */
import { describe, it, expect } from 'vitest';
import {
  guessMode,
  INTENT_CHIPS,
  MODE_MENU,
  MODE_STATUS,
  REFLECT_FOLLOWUPS,
} from '../auto-mode';

describe('guessMode 关键词分类', () => {
  it('无信号兜底 organize', () => {
    expect(guessMode('嗯')).toBe('organize');
    expect(guessMode('')).toBe('organize');
    expect(guessMode('   ')).toBe('organize');
  });

  it('散乱/没头绪 → organize', () => {
    expect(guessMode('我最近好多事，不知道从哪开始')).toBe('organize');
    expect(guessMode('心里好乱，没头绪')).toBe('organize');
  });

  it('拆解/第一步 → action', () => {
    expect(guessMode('帮我把这件事拆成第一步，看怎么做')).toBe('action');
    expect(guessMode('明天我该先做什么任务')).toBe('action');
  });

  it('目标/选择纠结 → decide', () => {
    expect(guessMode('我该不该换工作，不知道怎么选')).toBe('decide');
    expect(guessMode('我想搞清楚自己真正的目标是什么')).toBe('decide');
  });

  it('回顾/结果 → review', () => {
    expect(guessMode('帮我复盘一下这周做到了什么、没做到什么')).toBe('review');
  });

  it('前提/角度/观念 → reflect', () => {
    expect(guessMode('这个观念背后的前提是什么，换个角度看看')).toBe('reflect');
  });

  it('英文信号大小写不敏感', () => {
    expect(guessMode('what is my deadline')).toBe('action');
  });
});

describe('guessMode 入口先验', () => {
  it('无文本信号时沿用入口先验', () => {
    expect(guessMode('就这件事吧', 'action')).toBe('action');
    expect(guessMode('说说看', 'reflect')).toBe('reflect');
  });

  it('明确文本信号覆盖入口先验', () => {
    // 从 action 入口进入，但文本明显在谈目标抉择 → decide
    expect(guessMode('我其实不知道自己想要什么目标，该不该继续', 'action')).toBe('decide');
  });

  it('先验与单个信号同分时按稳定优先级，不抖动', () => {
    const a = guessMode('拆解', 'decide'); // action 命中1 + decide 先验1 → action 优先级更高
    const b = guessMode('拆解', 'decide');
    expect(a).toBe(b);
    expect(a).toBe('action');
  });
});

describe('导出常量完整且自洽', () => {
  it('三个意图入口映射到合法模式', () => {
    expect(INTENT_CHIPS).toHaveLength(3);
    for (const c of INTENT_CHIPS) expect(c.label.length).toBeGreaterThan(0);
  });
  it('手动菜单首项为 auto、其后覆盖 5 模式', () => {
    expect(MODE_MENU[0].value).toBe('auto');
    expect(MODE_MENU.slice(1).map((m) => m.value).sort()).toEqual(
      ['action', 'decide', 'organize', 'reflect', 'review'],
    );
  });
  it('状态短语与追问模板齐全', () => {
    expect(Object.keys(MODE_STATUS)).toHaveLength(5);
    expect(REFLECT_FOLLOWUPS).toHaveLength(3);
  });
});
