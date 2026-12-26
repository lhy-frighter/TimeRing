/**
 * plan-parse 单测：多步计划抽取、时间词/耗时、通用块+具体块取舍、纯标签跳过、规则模式识别。
 */
import { describe, it, expect } from 'vitest';
import { parseActionSteps, isRuleResponse, extractTheme, parseClockMinutes, formatClockMinutes, staggerPlanTitles } from '../plan-parse';

describe('parseActionSteps', () => {
  it('截图结构：先通用 1/2/3，再给带钟点的具体安排 → 只取带钟点的最后一块', () => {
    const md = `学习建议：
1.**整理学习资料**：将流程整理成笔记。
2.**分块学习**：分成小模块。
3.**制定学习计划**：每个模块分配15分钟。

现在，我们来具体操作：
-**今天**：
-**下午3点**：开始整理WPS操作流程成笔记。
-**下午3:15**：休息5分钟。
-**下午3:20**：开始学习文档操作模块。

你觉得这个计划怎么样？`;
    const steps = parseActionSteps(md);
    expect(steps).toHaveLength(3);
    expect(steps[0].title).toContain('[下午3点]');
    expect(steps[0].title).toContain('开始整理WPS');
    expect(steps[1].timeHint).toBe('下午3:15');
    expect(steps[1].minutes).toBe(5);
    expect(steps[2].timeHint).toBe('下午3:20');
  });

  it('单个有序块全部保留，提取耗时', () => {
    const steps = parseActionSteps('1. 先列大纲\n2. 写第一段，限时20分钟\n3. 通读修改');
    expect(steps).toHaveLength(3);
    expect(steps[1].minutes).toBe(20);
    expect(steps.map((s) => s.timeHint)).toEqual([null, null, null]);
  });

  it('纯分组小标题（今天：/具体操作：）被跳过', () => {
    const steps = parseActionSteps('- 今天：\n- 上午9点：开始背单词\n- 具体操作：');
    // 只剩一条真正行动
    expect(steps).toHaveLength(1);
    expect(steps[0].title).toContain('开始背单词');
  });

  it('无序列表点号后无空格也能识别', () => {
    const steps = parseActionSteps('-**明天**先做真题一套\n-**后天**订正错题');
    expect(steps).toHaveLength(2);
    expect(steps[0].timeHint).toBe('明天');
  });

  it('没有列表行 → 空数组（调用方回退单条沉淀）', () => {
    expect(parseActionSteps('这只是一段普通的话，没有任何列表。')).toEqual([]);
  });

  it('两块都不带钟点 → 全部保留（不做取舍）', () => {
    const steps = parseActionSteps('1. 甲\n2. 乙\n\n中间一句\n- 丙\n- 丁');
    expect(steps).toHaveLength(4);
  });

  it('最多保留 12 条', () => {
    const md = Array.from({ length: 20 }, (_, i) => `${i + 1}. 第${i + 1}步行动`).join('\n');
    expect(parseActionSteps(md)).toHaveLength(12);
  });
});

describe('isRuleResponse', () => {
  it('规则模式回应被识别（应强制走单条沉淀）', () => {
    expect(isRuleResponse('【规则模式】当前未连接 AI 模型。\n- 直接记录')).toBe(true);
    expect(isRuleResponse('1. 正常云端计划')).toBe(false);
  });
});

describe('extractTheme', () => {
  it('准备XX考试 / XX考试 → 准备…考试', () => {
    expect(extractTheme('我现在在准备9月19号的计算机二级WPS考试，主要刷题')).toContain('考试');
    expect(extractTheme('准备WPS考试'.padEnd(0)).replace(/\s/g, '')).toBe('准备WPS考试');
    expect(extractTheme('马上要考计算机二级考试了')).toBe('准备计算机二级考试');
  });
  it('XX备考 → XX备考', () => {
    expect(extractTheme('帮我把 WPS 备考拆成今天的安排').replace(/\s/g, '')).toBe('WPS备考');
  });
  it('空输入回退任务清单；其它情况给非空默认值', () => {
    expect(extractTheme('')).toBe('任务清单');
    expect(extractTheme('我想安排一下明天的复习').length).toBeGreaterThan(0);
  });
});

describe('钟点解析与格式化', () => {
  it('parseClockMinutes 处理时段词与 12 小时制', () => {
    expect(parseClockMinutes('下午3点')).toBe(15 * 60);
    expect(parseClockMinutes('[下午3:15] 休息')).toBe(15 * 60 + 15);
    expect(parseClockMinutes('上午9点')).toBe(9 * 60);
    expect(parseClockMinutes('中午12点')).toBe(12 * 60);
    expect(parseClockMinutes('晚上8点')).toBe(20 * 60);
    expect(parseClockMinutes('没有时间')).toBeNull();
  });
  it('formatClockMinutes 往返', () => {
    expect(formatClockMinutes(15 * 60)).toBe('下午3点');
    expect(formatClockMinutes(15 * 60 + 15)).toBe('下午3:15');
    expect(formatClockMinutes(0)).toBe('凌晨12点'); // 0 点按 12 小时制显示
  });
});

describe('staggerPlanTitles 自动错开', () => {
  it('同起点的两步，第二步按第一步耗时顺延', () => {
    const r = staggerPlanTitles([
      { title: '[下午3点] 刷题', minutes: 30 },
      { title: '[下午3点] 对答案', minutes: 15 },
    ]);
    expect(r.changedCount).toBe(1);
    expect(r.titles[0]).toBe('[下午3点] 刷题');
    expect(r.titles[1]).toBe('[下午3:30] 对答案');
  });
  it('第二步起点早于第一步结束 → 顺延到结束', () => {
    const r = staggerPlanTitles([
      { title: '[下午3点] 学习', minutes: 30 },
      { title: '[下午3:15] 休息', minutes: 10 },
    ]);
    expect(r.titles[1]).toBe('[下午3:30] 休息');
  });
  it('避开已有待办占用区间（跨清单错开）', () => {
    const r = staggerPlanTitles(
      [{ title: '[下午3点] 建模讨论', minutes: 20 }],
      [{ start: 15 * 60, end: 15 * 60 + 30 }],
    );
    expect(r.titles[0]).toBe('[下午3:30] 建模讨论');
  });
  it('本就不冲突则不改，无钟点步骤原样保留', () => {
    const r = staggerPlanTitles([
      { title: '[下午3点] A', minutes: 10 },
      { title: '[下午3:20] B', minutes: 10 },
      { title: '没有钟点的一步', minutes: 10 },
    ]);
    expect(r.changedCount).toBe(0);
    expect(r.titles).toEqual(['[下午3点] A', '[下午3:20] B', '没有钟点的一步']);
  });
});
