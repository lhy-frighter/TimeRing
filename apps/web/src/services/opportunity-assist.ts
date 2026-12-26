/**
 * opportunity-assist — M2C·C4a 单材料、单成长机会候选。
 *
 * 铁律（docs/M2C-PLAN.md C4a + 0013，已签认）：
 *  - 仅由用户主动选中"一段已有材料/当前问题"触发，不自动扫全库、不抓外部信息；
 *  - 一次至多 1 个机会候选，包 CandidateEnvelope(type=opportunity)；
 *  - 展示来源、为什么相关、事实 vs 推断、还缺什么、一个最小验证动作、"为什么也可以不做"（必填）；
 *  - 命中八维只分类、不打分、不合成人生价值总分；
 *  - 四种"处置动作"（非出口）：忽略（不要理由）/只收藏（不提醒、不等于认同）/
 *    继续了解（不等于承诺）/形成行动草稿（过确认门，不直接建 Goal/Commitment）；并保留"只记录、不处理"；
 *  - 本期忽略/收藏/了解只在内存态，不写 localStorage、不做跨会话同簇抑制（M4 随正式载体做）。
 */
import { z } from 'zod';
import type { AnyObject } from '@growth-partner/kernel';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { PrivacyLevel } from '@growth-partner/model-gateway';
import { parseLlmJson } from './llm';
import {
  createCandidateEnvelope, type CandidateEnvelope,
} from './candidate-envelope';
import { buildContextPackage, buildContextUsage, type ContextUsage } from './context-budget';
import { objectTitle } from '../lib/format';

/** 多维成长八分类（0013：只分类，不打分、不排序人生价值） */
export const GROWTH_DIMENSIONS = [
  '学习与能力',
  '身体与生活质量',
  '关系与共同体验',
  '公共参与',
  '创造与审美',
  '自我理解',
  '责任与使命',
  '创业与经济回报',
] as const;
const DIM_SET = new Set<string>(GROWTH_DIMENSIONS);

/** 机会候选四种处置动作（注意：不是"出口"，分层见 0013） */
export const OPPORTUNITY_DISPOSITIONS = [
  { id: 'ignore', label: '忽略' },
  { id: 'collect', label: '只收藏' },
  { id: 'learn-more', label: '继续了解' },
  { id: 'action-draft', label: '形成行动草稿' },
] as const;
export type OpportunityDisposition = (typeof OPPORTUNITY_DISPOSITIONS)[number]['id'];

export interface OpportunityPayload {
  title: string;
  /** 为什么可能与"此刻的我"相关（假设式） */
  whyRelevant: string;
  /** 材料里的事实依据（ grounded，不超出材料） */
  facts: string[];
  /** AI 推断（可能打开什么，需用户判断） */
  inferences: string[];
  /** 还缺什么信息 / 不确定性 */
  missingInfo: string;
  /** 一个最小了解或验证动作（小而具体） */
  minimalAction: string;
  /** 为什么也可以不做（必填，对冲"必须抓住"的焦虑） */
  whySkip: string;
  /** 命中的成长维度（只分类，≤3，不打分） */
  dimensions: string[];
}

export type OpportunityEnvelope = CandidateEnvelope<OpportunityPayload>;

export interface OpportunityResult {
  envelope: OpportunityEnvelope | null;
  usage: ContextUsage | null;
  degraded: boolean;
  degradedReason?: string;
}

const OpportunitySchema = z.object({
  title: z.string().min(1).max(60),
  whyRelevant: z.string().min(1).max(200),
  facts: z.array(z.string().min(1)).max(3).default([]),
  inferences: z.array(z.string().min(1)).max(3).default([]),
  missingInfo: z.string().min(1).max(200),
  minimalAction: z.string().min(1).max(120),
  /** 为什么也可以不做（必填，由【AI】对每张候选生成的反面理由；不要求用户填写，用户可直接忽略且无需解释） */
  whySkip: z.string().min(1).max(200),
  dimensions: z.array(z.string()).max(3).default([]),
});

/** 从一份材料抽取供模型阅读的有限文本（单材料，不外借其它个人数据） */
export function materialExcerpt(source: AnyObject, max = 1200): string {
  const o = source as unknown as Record<string, unknown>;
  const title = objectTitle(o) ?? '';
  const body = typeof o.content === 'string' ? o.content : typeof o.summary === 'string' ? o.summary : '';
  const text = `${title ? `标题：${title}\n` : ''}${body}`.trim();
  return text.length > max ? `${text.slice(0, max)}…（材料截断）` : text;
}

/**
 * 用户主动对"这一份材料"请求一个成长机会候选。最小上下文 = 仅这份材料（current_question），
 * 不读取其它目标/经历/画像（0012/0013 最小必要）。
 */
export async function suggestOpportunity(args: {
  gateway: ModelGateway;
  source: AnyObject;
  route?: 'local' | 'cloud';
}): Promise<OpportunityResult> {
  const { gateway, source } = args;
  const route = args.route ?? 'cloud';
  const title = objectTitle(source as unknown as Record<string, unknown>);
  const excerpt = materialExcerpt(source);

  const pkg = buildContextPackage({ currentQuestion: excerpt });
  const usage = buildContextUsage(pkg, route, {
    why: '只用你主动选中的这一份材料推测一个可能的成长机会，不读取其它个人记录。',
  });

  const dimList = GROWTH_DIMENSIONS.map((d) => `- ${d}`).join('\n');
  const prompt = `只依据下面这一份材料，为用户提出"至多一个"可能的成长机会候选。它是候选，不是必须抓住的机会。

材料：
${excerpt || '（空材料）'}

成长维度（dimensions 只能从这里挑，最多 3 个，只分类不打分）：
${dimList}

只输出 JSON：
{"title":"不超过30字的机会名","whyRelevant":"为什么可能与此刻的TA相关，假设式，≤80字",
 "facts":["材料里能支撑的事实，最多3条，不许超出材料"],
 "inferences":["可能打开什么，最多3条，明确是推断"],
 "missingInfo":"还缺什么信息/哪里不确定，≤80字",
 "minimalAction":"一个很小的了解或验证动作，≤50字",
 "whySkip":"为什么也可以安心不做，≤80字（必填，不许空）",
 "dimensions":["从上面维度里挑"]}

口吻要求：假设式（可能/也许/不妨看看），不制造"再不做就晚了"的焦虑，不做人格判断，不打分、不排序人生价值；证据不足就把 missingInfo 写清楚。`;

  let raw;
  try {
    raw = await gateway.generate({
      systemPrompt:
        '你是成长合伙人的机会梳理助手。你只把材料转化为"可供用户判断的可能性"，不替用户决定重要性，不制造焦虑，只输出 JSON。',
      prompt,
      temperature: 0.6,
      privacy: PrivacyLevel.Personal,
    });
  } catch (err) {
    return { envelope: null, usage, degraded: true, degradedReason: `模型调用失败：${(err as Error).message}` };
  }

  const parsed = parseLlmJson(raw.text, OpportunitySchema);
  if (!parsed) {
    return { envelope: null, usage, degraded: true, degradedReason: '模型返回无法解析，可换段材料或稍后再试' };
  }
  // 维度只保留八维内的（模型若造词则丢弃，不新造维度）
  const dimensions = parsed.dimensions.map((d) => d.trim()).filter((d) => DIM_SET.has(d));
  if (!parsed.whySkip.trim()) {
    return { envelope: null, usage, degraded: true, degradedReason: '候选缺少"为什么可以不做"，已拦下' };
  }

  const envelope = createCandidateEnvelope<OpportunityPayload>({
    candidate_type: 'opportunity',
    source_refs: [{ object_id: source.id, title: title ?? undefined }],
    context_used: usage,
    fact_vs_inference: { facts: parsed.facts, inferences: parsed.inferences },
    model: raw.model ?? null,
    expires_in_ms: 30 * 24 * 3600 * 1000, // 机会 30 天过期（候选层有效期，非持久承诺）
    payload: {
      title: parsed.title.trim(),
      whyRelevant: parsed.whyRelevant.trim(),
      facts: parsed.facts.map((s) => s.trim()).filter(Boolean),
      inferences: parsed.inferences.map((s) => s.trim()).filter(Boolean),
      missingInfo: parsed.missingInfo.trim(),
      minimalAction: parsed.minimalAction.trim(),
      whySkip: parsed.whySkip.trim(),
      dimensions,
    },
  });
  return { envelope, usage, degraded: false };
}
