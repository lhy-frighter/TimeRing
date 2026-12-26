/**
 * insight-assist — 结束一次方向假设探索时的"AI 梳理认识"（M2C 后真实使用补的纵切）。
 *
 * 铁律（与 gap/opportunity 同一套）：
 *  - 用户先判断、主动点"让 AI 梳理"才调用，不主动弹、不预选结论；
 *  - 只产出 1 条"认识候选"，假设式口吻 + 「AI 联想」标；
 *  - 最小上下文：只用"这条目标假设 + 它名下关联行动 + 用户本次写的探索复盘"，不借全量人生记忆；
 *  - 一切产出包 CandidateEnvelope；模型 JSON 过 zod，失败/无模型一律降级为空，绝不塞内核；
 *  - UI 采纳时走 kernel.proposeChange（insight 候选 impact low），经待确认确认门，绝不自动 confirmed、不改个人模型。
 */
import { z } from 'zod';
import type { AnyObject } from '@growth-partner/kernel';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { PrivacyLevel } from '@growth-partner/model-gateway';
import { parseLlmJson } from './llm';
import { createCandidateEnvelope, type CandidateEnvelope } from './candidate-envelope';
import { buildContextPackage, buildContextUsage, type ContextUsage } from './context-budget';
import { objectTitle } from '../lib/format';

/** AI 认识候选载荷：一条可沉淀的理解 + 一句面向下一步的话 */
export interface InsightCandidatePayload {
  /** 认识正文（≤160 字，假设式） */
  insight: string;
  /** 可选：这条认识对下一步的提示（不生成具体行动、不替用户决定） */
  nextHint: string;
}

export type InsightEnvelope = CandidateEnvelope<InsightCandidatePayload>;

export interface InsightAssistResult {
  envelope: InsightEnvelope | null;
  usage: ContextUsage | null;
  degraded: boolean;
  degradedReason?: string;
}

const InsightSchema = z.object({
  // zod 不设长度上限拦截整包；解析后代码截断，避免超长导致整包失败
  insight: z.string().min(1),
  nextHint: z.string().default(''),
});
const MAX_INSIGHT_LEN = 160;
const MAX_HINT_LEN = 120;

export async function suggestExplorationInsight(args: {
  gateway: ModelGateway;
  goal: AnyObject;
  /** 该目标名下的关联行动（最小上下文，已由调用方筛好，通常 ≤5 条） */
  relatedActions?: AnyObject[];
  /** 用户本次写的探索复盘（学到什么/意外/另一种解释），可空 */
  userText?: string;
  /** 用户选的假设结论，可空 */
  verdictLabel?: string;
  route?: 'local' | 'cloud';
}): Promise<InsightAssistResult> {
  const { gateway, goal, relatedActions = [] } = args;
  const route = args.route ?? 'cloud';
  const title = objectTitle(goal as Record<string, unknown>);
  const userText = (args.userText ?? '').trim();
  const actionsText = relatedActions
    .slice(0, 5)
    .map((a) => `- ${objectTitle(a as Record<string, unknown>)}（${(a as Record<string, unknown>).action_status ?? '?'}）`)
    .join('\n');

  const pkg = buildContextPackage({
    currentQuestion: userText || `结束方向假设「${title}」时，可以沉淀出什么认识？`,
    authorizedExperiences: [goal, ...relatedActions.slice(0, 5)],
  });
  const usage = buildContextUsage(pkg, route === 'cloud' ? 'cloud' : 'local', {
    why: '只用这一条方向假设、它名下的关联行动和你本次写的探索复盘来梳理，不读取其它个人记录。',
  });

  const prompt = `用户刚结束一次方向假设的探索。请只依据下面这份材料，帮他梳理出【1 条】可沉淀的认识。

方向假设：${title}
用户的结论：${args.verdictLabel || '（未明确下结论，请谨慎）'}
关联行动：
${actionsText || '（没有关联行动）'}
用户自己写的探索复盘：${userText || '（用户没写，依据很弱，宁可保守）'}

要求：
1. 只输出 JSON：{"insight":"一条假设式、可被后续验证的认识","nextHint":"一句面向下一步的提示，可不填"}
2. insight 用"可能/也许/看起来"这类假设口吻，是"暂时的理解"不是人格定论；禁止"你就是/你总是/你应该成为"。
3. 不编造材料里没有的事实，不生成具体待办，不替用户决定要不要继续这个方向；证据弱就给空字符串 insight。`;

  let raw;
  try {
    raw = await gateway.generate({
      systemPrompt:
        '你是成长合伙人的复盘助手。你帮助人从一次探索中提炼"暂时的理解"，这些理解必须由本人确认后才成立。只输出 JSON，假设式口吻，不贴人格标签、不替人决定。',
      prompt,
      temperature: 0.4,
      privacy: PrivacyLevel.Personal,
    });
  } catch (err) {
    return { envelope: null, usage, degraded: true, degradedReason: `模型调用失败：${(err as Error).message}` };
  }

  const parsed = parseLlmJson(raw.text, InsightSchema);
  if (!parsed) {
    return { envelope: null, usage, degraded: true, degradedReason: '模型返回无法解析，你可以自己写一句认识' };
  }
  const insight = parsed.insight.trim().slice(0, MAX_INSIGHT_LEN);
  if (!insight) {
    return { envelope: null, usage, degraded: true, degradedReason: '模型没有给出可用认识，可直接自己写或跳过' };
  }
  const nextHint = (parsed.nextHint ?? '').trim().slice(0, MAX_HINT_LEN);

  const facts = [`方向假设：${title}`];
  if (args.verdictLabel) facts.push(`你的结论：${args.verdictLabel}`);
  if (userText) facts.push(`你写的复盘：${userText}`);

  const envelope = createCandidateEnvelope<InsightCandidatePayload>({
    candidate_type: 'insight',
    source_refs: [{ object_id: goal.id, title }],
    context_used: usage,
    fact_vs_inference: { facts, inferences: [insight, nextHint].filter(Boolean) },
    model: raw.model ?? null,
    payload: { insight, nextHint },
  });
  return { envelope, usage, degraded: false };
}
