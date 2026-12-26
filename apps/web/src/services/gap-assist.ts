/**
 * gap-assist — M2C·C3 知行校准的"AI 后补充"。
 *
 * 铁律（docs/M2C-PLAN.md C3）：
 *  - 用户先判断：差距十分类默认由用户自己选/自由填写，本服务不主动弹、不预选；
 *  - 仅当用户主动点"帮我看看"才调用；AI 最多给 3 个候选，假设式口吻 + 「AI 联想」标注；
 *  - 候选只能落在既有十分类 id 内（不新造分类），点击也只是替用户选中，仍可改/弃；
 *  - 永远保留「以上都不是 / 自己填写 / 这次不解释」出口（在 UI 层）；
 *  - 最小上下文：只用"本行动 + 本次复盘/实际发生文本"，不借全量人生记忆（0012/0013）；
 *  - 一切产出包 CandidateEnvelope；模型 JSON 过 zod，失败/无模型一律降级为空，绝不塞内核。
 */
import { z } from 'zod';
import { GAP_REASONS } from '@growth-partner/kernel';
import type { AnyObject } from '@growth-partner/kernel';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { PrivacyLevel } from '@growth-partner/model-gateway';
import { parseLlmJson } from './llm';
import {
  createCandidateEnvelope, type CandidateEnvelope,
} from './candidate-envelope';
import {
  buildContextPackage, buildContextUsage, type ContextUsage,
} from './context-budget';
import { objectTitle } from '../lib/format';

/** AI 差距候选载荷：映射到十分类之一 + 一句假设式理由 */
export interface GapCandidatePayload {
  gapId: string;
  label: string;
  /** 假设式、面向下一步的一句话，不是人格结论 */
  hypothesis: string;
}

export type GapEnvelope = CandidateEnvelope<GapCandidatePayload>;

export interface GapAssistResult {
  envelopes: GapEnvelope[];
  usage: ContextUsage | null;
  /** true = 未能产出可用候选（无模型/解析失败/无合法 id），UI 回落到用户自选，不报错弹窗 */
  degraded: boolean;
  degradedReason?: string;
}

const MAX_GAP_CANDIDATES = 3;

const GapListSchema = z.object({
  // 不在 zod 限 3：模型若多给，由下面去重/校验后截断，避免整包解析失败而无任何候选
  gaps: z.array(z.object({ id: z.string(), hypothesis: z.string().min(1).max(140) })).default([]),
});

const VALID_IDS = new Set(GAP_REASONS.map((r) => r.id));
const labelOf = (id: string): string => GAP_REASONS.find((r) => r.id === id)?.label ?? id;

/**
 * 用户主动请求"帮我看看差距可能在哪"。
 * @param route 实际路由（local/cloud），由调用方按 modelLevel 传入；用于回执与信封。
 */
export async function suggestGapCandidates(args: {
  gateway: ModelGateway;
  action: AnyObject;
  /** 本次复盘/实际发生文本（最小包的 current_question），可空 */
  reviewText?: string;
  route?: 'local' | 'cloud';
}): Promise<GapAssistResult> {
  const { gateway, action, reviewText } = args;
  const route = args.route ?? 'cloud';
  const title = objectTitle(action as Record<string, unknown>);
  const review = (reviewText ?? '').trim();

  // 最小上下文包：当前问题（本次复盘文本）+ 仅授权的这一条行动经历
  const pkg = buildContextPackage({
    currentQuestion: review || `完成「${title}」时，差距可能发生在哪？`,
    authorizedExperiences: [action],
  });
  const usage = buildContextUsage(pkg, route === 'cloud' ? 'cloud' : 'local', {
    why: '只用这一条行动和你本次写的复盘来推测差距原因，不读取其它个人记录。',
  });

  const catalog = GAP_REASONS.map((r) => `- ${r.id}：${r.label}`).join('\n');
  const prompt = `用户刚完成一个行动，正在做"知行差距"复盘。请只依据下面这一条行动和用户自己写的复盘，推测最可能的差距原因，最多 ${MAX_GAP_CANDIDATES} 个。

可选差距分类（id 必须从这里挑，不许新造）：
${catalog}

行动：${title}
用户写的实际情况/复盘：${review || '（用户没写，依据很弱，请谨慎，宁可少给）'}

要求：
1. 只输出 JSON：{"gaps":[{"id":"上面的某个id","hypothesis":"一句假设式、面向下一步的话"}]}
2. hypothesis 用"可能/也许/不妨看看"这类假设口吻，面向下一步怎么做，不评价人格，禁止"你就是/你应该/你总是"。
3. 证据不足就少给或给空数组；不要凑满 3 个；id 不要重复。`;

  let raw;
  try {
    raw = await gateway.generate({
      systemPrompt:
        '你是成长合伙人的校准助手。差距是调整行动的线索，不是道德或人格评价。只输出 JSON，假设式口吻，不贴标签、不定性人。',
      prompt,
      temperature: 0.4,
      privacy: PrivacyLevel.Personal,
    });
  } catch (err) {
    return { envelopes: [], usage, degraded: true, degradedReason: `模型调用失败：${(err as Error).message}` };
  }

  const parsed = parseLlmJson(raw.text, GapListSchema);
  if (!parsed) {
    return { envelopes: [], usage, degraded: true, degradedReason: '模型返回无法解析，已回落到你自己选择' };
  }

  const facts = [`行动：${title}`];
  if (review) facts.push(`你写的实际情况：${review}`);

  const seen = new Set<string>();
  const envelopes: GapEnvelope[] = [];
  for (const item of parsed.gaps) {
    if (envelopes.length >= MAX_GAP_CANDIDATES) break;
    if (!VALID_IDS.has(item.id) || seen.has(item.id)) continue; // 非法/重复 id 丢弃，不新造分类
    seen.add(item.id);
    const hypothesis = item.hypothesis.trim();
    if (!hypothesis) continue;
    envelopes.push(
      createCandidateEnvelope<GapCandidatePayload>({
        candidate_type: 'gap',
        source_refs: [{ object_id: action.id, title }],
        context_used: usage,
        fact_vs_inference: { facts, inferences: [hypothesis] },
        model: raw.model ?? null,
        payload: { gapId: item.id, label: labelOf(item.id), hypothesis },
      }),
    );
  }

  if (envelopes.length === 0) {
    return { envelopes: [], usage, degraded: true, degradedReason: '没有得到落在既有分类内的候选，可直接自己选' };
  }
  return { envelopes, usage, degraded: false };
}
