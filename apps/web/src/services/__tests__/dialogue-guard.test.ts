/**
 * dialogue 上下文隔离护栏（反馈⑨）：sendDialogue 组装出的系统提示词必须把全局
 * 目标/待办标为"并行背景"并带独立性护栏，避免弱模型把不同任务强行因果化。
 */
import { describe, it, expect } from 'vitest';
import { Kernel, MemoryStorage } from '@growth-partner/kernel';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { ModelLevel } from '@growth-partner/model-gateway';
import { sendDialogue } from '../dialogue';

function captureGateway(captured: { sys?: string }) {
  return {
    generate: async (req: { systemPrompt: string }) => {
      captured.sys = req.systemPrompt;
      return { text: '好的', provider: 'mock', model: 'mock', level: ModelLevel.Level0 };
    },
  } as unknown as ModelGateway;
}

describe('sendDialogue 上下文隔离', () => {
  it('并行的目标/待办被标为背景且带"勿自动因果"护栏', async () => {
    const stash = (globalThis as { localStorage?: Storage }).localStorage;
    (globalThis as { localStorage?: Storage }).localStorage = {
      getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {}, key: () => null, length: 0,
    } as Storage;
    const kernel = new Kernel({ storage: new MemoryStorage() });
    kernel.recordObject({ type: 'goal', title: '计算机二级刷题', goal_status: 'active' });
    kernel.recordObject({ type: 'action', title: '[下午3点] 整理WPS', action_status: 'pending' });

    const captured: { sys?: string } = {};
    await sendDialogue(kernel, captureGateway(captured), {
      mode: 'action',
      text: '我是要去准备数学建模大赛',
      history: [],
    });
    (globalThis as { localStorage?: Storage }).localStorage = stash;
    const sys = captured.sys ?? '';
    expect(sys).toContain('彼此独立');
    expect(sys).toContain('除非用户在本次消息中明确');
    expect(sys).toContain('并行的目标');
    expect(sys).not.toContain('【用户当前情境】');
    expect(sys).not.toContain('参考用户当前的活跃目标和待办行动，给出与当前阶段相关的建议');
  });
});
