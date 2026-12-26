/**
 * ReviewService — 每周复盘编排（从 WeeklyReview 抽出）。
 * - AI 复盘与洞察提取的提示词/解析集中于此（过 zod）
 * - 提取的洞察是"关于自己的暂时认识"提案（candidate），不是结论
 */
import { z } from 'zod';
import type { Kernel } from '@growth-partner/kernel';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { PrivacyLevel } from '@growth-partner/model-gateway';
import { parseLlmJson } from './llm';
import { formatMinutes } from '../lib/action-schedule';

export interface WeekFacts {
  goalTitles: string[];
  completedActions: Array<{ title: string; resultNote?: string }>;
  reflections: string[];
  insights: string[];
  /** T1：本机时间规划的计划/实际对照；只作复盘证据，不参与完成判定。 */
  timePlan?: {
    plannedMinutes: number;
    actualMinutes: number;
    lines: string[];
  };
}

const InsightsSchema = z.object({
  insights: z.array(z.string().min(1)).max(5).default([]),
});

export async function generateWeeklyReview(
  kernel: Kernel,
  gateway: ModelGateway,
  facts: WeekFacts,
): Promise<string> {
  const ctx = kernel.assembleContext();
  const goals = facts.goalTitles.join('、') || '无';

  const actionList = facts.completedActions
    .map((a) => `- 完成：${a.title}${a.resultNote ? `（结果：${a.resultNote}）` : ''}`)
    .join('\n');
  const reflectionList = facts.reflections.map((r) => `- 反思：${r}`).join('\n');
  const insightList = facts.insights.map((i) => `- 洞察：${i}`).join('\n');
  const timePlanList = facts.timePlan && facts.timePlan.lines.length
    ? `\n本周计划与实际用时（本机排期，仅作参考）：计划 ${formatMinutes(facts.timePlan.plannedMinutes)}，已结算实际 ${formatMinutes(facts.timePlan.actualMinutes)}\n${facts.timePlan.lines.map((l) => `- ${l}`).join('\n')}\n`
    : '';

  const prompt = `请基于以下本周成长数据，生成一份结构化周复盘。

本周目标：${goals}

${actionList || '本周没有完成的行动。'}
${reflectionList || ''}
${insightList || ''}
${timePlanList}

请按以下结构输出：
1. **本周结果**：实际完成了什么，与目标的关系
2. **体验与感受**：过程中的状态、情绪、能量水平
3. **证据与发现**：从行动结果中看到了什么模式或新认识
4. **责任与限制**：这次真正由用户自己作出的决定是什么？哪部分结果需要TA承担？哪部分是环境或现实限制（学业、经济、家庭、健康），不应转化为自我责备？是否有需要修复、补偿或重新承诺的事？
5. **下周调整建议**：具体的、可执行的调整方向

语言简洁真诚，不要套话。每个部分 2-4 句话。
注意三点：
- 没有完成事项不代表没有成长——维持、休息和探索同样值得记录。
- "责任与限制"部分必须把个人责任与外部限制分开说，不混谈、不全部归因于个人。
- 全篇是"暂时假设"的口吻，不下人格结论（不说"你是…的人"）。`;

  const result = await gateway.generate({
    systemPrompt: '你是成长合伙人的复盘助手，帮助用户从一周的真实经历中提炼认识。语气真诚、简洁、不评判。不用"效率""产出"衡量一个人的价值；把个人责任与外部限制分开；所有认识以"暂时假设"的口吻表达。',
    prompt,
    temperature: 0.6,
    privacy: PrivacyLevel.Personal,
  });
  void ctx;
  return result.text;
}

/** 从复盘中提取"关于自己的暂时认识"候选（每条都是待确认提案） */
export async function extractInsightCandidates(
  gateway: ModelGateway,
  reviewText: string,
): Promise<string[]> {
  const prompt = `基于以下周复盘，提取 1-3 条关于用户的认识（insight）。
要求：每条一句话；是"暂时假设"而非定论；具体而非空泛；只基于复盘中的证据。
只输出 JSON：{"insights": ["认识1", "认识2"]}

复盘内容：
${reviewText}`;

  const result = await gateway.generate({
    systemPrompt: '你是成长助手，只输出 JSON。提取的是"关于用户的暂时假设"，不是人格判定。',
    prompt,
    temperature: 0.4,
    privacy: PrivacyLevel.Personal,
  });

  const parsed = parseLlmJson(result.text, InsightsSchema);
  return parsed?.insights.filter((s) => s.trim()) ?? [];
}
