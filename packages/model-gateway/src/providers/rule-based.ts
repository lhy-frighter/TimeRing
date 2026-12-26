/**
 * RuleBasedProvider — Level 0 fallback.
 * Uses simple rules and templates instead of any AI model.
 */
import type { ModelProvider } from '../provider';
import type {
  GenerateRequest,
  GenerateResult,
  ExtractRequest,
  ExtractResult,
  ProviderHealth,
} from '../types';
import { ModelLevel } from '../types';

export class RuleBasedProvider implements ModelProvider {
  readonly name = 'rule-based';
  readonly type = 'rule' as const;
  readonly level = ModelLevel.Level0;
  readonly model = 'rule-based-v0';

  async checkHealth(): Promise<ProviderHealth> {
    return { available: true, latencyMs: 0, lastChecked: new Date().toISOString() };
  }

  async generate(request: GenerateRequest): Promise<GenerateResult> {
    const start = Date.now();
    const text = this.buildRuleResponse(request.prompt);
    return {
      text,
      provider: this.name,
      model: this.model,
      level: this.level,
      latencyMs: Date.now() - start,
    };
  }

  async extract<T>(request: ExtractRequest): Promise<ExtractResult<T>> {
    const start = Date.now();
    const data = this.basicExtract(request.text);
    return {
      data: data as T,
      rawText: JSON.stringify(data),
      success: true,
      provider: this.name,
      model: this.model,
      level: this.level,
      latencyMs: Date.now() - start,
    };
  }

  private buildRuleResponse(prompt: string): string {
    const p = prompt.toLowerCase();

    if (p.includes('goal') || p.includes('target') || prompt.includes('目标') || prompt.includes('想成为')) {
      return [
        '【规则模式】当前未连接模型，以下是引导问题供你思考：',
        '',
        '1. 这个目标为什么对你重要？',
        '2. 如果三个月后回头看，什么结果会让你觉得"值了"？',
        '3. 这个目标和你看重的什么价值有关？',
        '4. 第一步可以小到什么程度？',
        '',
        '你可以直接记录你的想法，连接模型后我可以帮你梳理。',
      ].join('\n');
    }
    if (p.includes('decide') || p.includes('choose') || prompt.includes('选') || prompt.includes('决定') || prompt.includes('还是')) {
      return [
        '【规则模式】当前未连接模型，试试这个决策框架：',
        '',
        '1. 两个选项各自最好的结果是什么？最坏的呢？',
        '2. 三年后回头看，你更可能后悔没选哪个？',
        '3. 哪个选择更接近你想成为的人？',
        '4. 能不能先做一个小实验，而不是一次性决定？',
      ].join('\n');
    }
    if (p.includes('review') || p.includes('reflect') || prompt.includes('复盘') || prompt.includes('反思') || prompt.includes('总结')) {
      return [
        '【规则模式】当前未连接模型，复盘四问：',
        '',
        '1. 预期发生什么？实际发生了什么？',
        '2. 哪里做得好？为什么？',
        '3. 哪里可以改进？具体怎么改？',
        '4. 下次遇到类似情况，你会怎么做？',
      ].join('\n');
    }
    return [
      '【规则模式】当前未连接 AI 模型。',
      '',
      `你说的是：${prompt.slice(0, 200)}`,
      '',
      '你可以：',
      '- 直接记录你的想法（我会原样保存）',
      '- 连接本地 Ollama 或配置 DeepSeek API Key 获得 AI 辅助',
      '- 问我一个具体问题，我可以用规则给你一些思考框架',
    ].join('\n');
  }

  private basicExtract(text: string): Record<string, unknown> {
    const result: Record<string, unknown> = {};

    const dateMatch = text.match(/(\d{4}[-/]\d{1,2}[-/]\d{1,2})/);
    if (dateMatch) result.date = dateMatch[1];

    const sentences = text.split(/[。！？\n.!?]/).filter((s) => s.trim().length > 2);
    const actionVerbs = ['完成', '开始', '联系', '准备', '复习', '阅读', '写', '做', '去', '参加', '提交',
      'finish', 'start', 'contact', 'prepare', 'review', 'read', 'write', 'submit', 'complete', 'join'];
    const actions = sentences.filter((s) => actionVerbs.some((v) => s.toLowerCase().includes(v)));
    if (actions.length > 0) result.possibleActions = actions.map((s) => s.trim());

    result.extractedAt = new Date().toISOString();
    result.method = 'rule-based';
    return result;
  }
}
