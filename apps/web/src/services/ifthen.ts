/**
 * ifthen — M2C·C3·B 实施意图脚手架（如果〔情境/时间〕，那么我就〔具体动作〕）。
 *
 * 纪律：
 *  - 行动被判为"模糊"（过短/缺可观察动作）时提供结构，帮助落成有时间/地点/情境的一句话；
 *  - AI 只补全成"行动草稿"，用户可整段弃用；接受表达方式 ≠ 也不自动形成承诺/目标（不写内核）；
 *  - 无模型时 buildIfThenSkeleton 空结构照常自填（关 AI 路径不变）。
 */
import { z } from 'zod';
import { PrivacyLevel } from '@growth-partner/model-gateway';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { parseLlmJson } from './llm';
import {
  createCandidateEnvelope, type CandidateEnvelope,
} from './candidate-envelope';
import { buildContextPackage, buildContextUsage, type ContextUsage } from './context-budget';

export interface IfThenDraftPayload {
  /** 完整的"如果…那么我就…"行动草稿（只回填输入框，不落库为承诺） */
  draft: string;
  when: string;
  then: string;
}
export type IfThenEnvelope = CandidateEnvelope<IfThenDraftPayload>;

/** 空结构（无 AI 也能用）：返回占位与拼装函数 */
export const IFTHEN_PLACEHOLDER = '如果〔什么时候/在什么情境〕，那么我就〔一个具体、能看见的动作〕';

export function buildIfThenSkeleton(when: string, then: string): string {
  const w = when.trim();
  const t = then.trim();
  if (!w && !t) return '';
  return `如果${w || '〔情境/时间〕'}，那么我就${t || '〔具体动作〕'}`;
}

/** 粗略判断行动描述是否偏模糊：过短、或短且缺少情境结构（仅决定是否提示脚手架，不做评分） */
export function looksVague(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (t.length < 6) return true;
  if (/如果|那么|当.*时|在.*时/.test(t)) return false; // 已含情境结构视为已具体化
  return t.length < 12; // 无情境结构且很短，提示脚手架；足够长则不打扰
}

const DraftSchema = z.object({
  when: z.string().min(1).max(60),
  then: z.string().min(1).max(80),
});

export interface IfThenResult {
  envelope: IfThenEnvelope | null;
  usage: ContextUsage | null;
  degraded: boolean;
  degradedReason?: string;
}

/** 用户主动请求 AI 把一个模糊想法补成 if-then 行动草稿（仍是草稿，需用户采用才写入行动标题） */
export async function completeIfThen(args: {
  gateway: ModelGateway;
  /** 用户已输入的粗略想法 */
  rawIdea: string;
  route?: 'local' | 'cloud';
}): Promise<IfThenResult> {
  const { gateway, rawIdea } = args;
  const route = args.route ?? 'cloud';
  const idea = rawIdea.trim();
  const pkg = buildContextPackage({
    currentQuestion: `把粗略行动补成 if-then：${idea || '（用户尚未填写）'}`,
  });
  const usage = buildContextUsage(pkg, route === 'cloud' ? 'cloud' : 'local', {
    why: '只用你刚输入的这句粗略想法补成具体一步，不读取其它个人记录。',
  });

  const prompt = `把用户一个粗略的行动想法，补成一条"如果…那么我就…"的具体行动草稿。
粗略想法：${idea || '（空，请给一个最小、可观察的示例，保持中性）'}
只输出 JSON：{"when":"情境/时间，不超过30字","then":"一个具体、能被看见的动作，不超过40字"}
要求：动作小而具体、可在当下或近期执行；不替用户承诺、不上升为目标；语气中性，不评判。`;

  let raw;
  try {
    raw = await gateway.generate({
      systemPrompt: '你是成长合伙人的行动脚手架，只输出 JSON。把想法落成具体可观察的一小步，不替用户做承诺。',
      prompt,
      temperature: 0.5,
      privacy: PrivacyLevel.Personal,
    });
  } catch (err) {
    return { envelope: null, usage, degraded: true, degradedReason: `模型调用失败：${(err as Error).message}` };
  }

  const parsed = parseLlmJson(raw.text, DraftSchema);
  if (!parsed) {
    return { envelope: null, usage, degraded: true, degradedReason: '模型返回无法解析，可直接用空结构自己填' };
  }
  const draft = buildIfThenSkeleton(parsed.when, parsed.then);
  const envelope = createCandidateEnvelope<IfThenDraftPayload>({
    candidate_type: 'action-step',
    source_refs: [],
    context_used: usage,
    fact_vs_inference: { facts: [`你的粗略想法：${idea || '（空）'}`], inferences: [draft] },
    model: raw.model ?? null,
    payload: { draft, when: parsed.when.trim(), then: parsed.then.trim() },
  });
  return { envelope, usage, degraded: false };
}
