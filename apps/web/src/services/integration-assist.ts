/**
 * integration-assist — M2C·C4b 同一焦点下的少量整合（不做推荐系统）。
 *
 * 铁律（docs/M2C-PLAN.md C4b + 0013，已签认）：
 *  - 只整合"当前焦点"下 3–5 条用户已有输入，一次成组、可整组忽略；
 *  - 选条与排序是**确定性**的：先按与焦点的词面重合度，再按时间新近；可向用户解释；
 *    不按点击/停留/使用时长优化，不做跨来源复杂排序、不做远域/破壁、不做无限流；
 *  - 不抓外部信息；整组包成 1 个 CandidateEnvelope(type=integration)，不落任何内核对象、不写长期抑制。
 */
import { z } from 'zod';
import type { AnyObject } from '@growth-partner/kernel';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { PrivacyLevel } from '@growth-partner/model-gateway';
import { parseLlmJson } from './llm';
import { createCandidateEnvelope, type CandidateEnvelope } from './candidate-envelope';
import { buildContextPackage, buildContextUsage, type ContextUsage } from './context-budget';
import { objectTitle } from '../lib/format';

export const INTEGRATION_MAX = 5; // 焦点 + 相关，整组最多 5 条
const RELATED_MAX = INTEGRATION_MAX - 1;

export interface IntegrationItem {
  id: string;
  type: string;
  title: string;
  brief: string;
  overlap: number;
  /** AI 给的"可能联系点"（假设式），选条阶段为空，模型阶段回填 */
  note?: string;
}

export interface IntegrationPayload {
  focusTitle: string;
  /** 整组可能的联系（假设式，需用户判断） */
  connection: string;
  items: IntegrationItem[];
  orderReason: string;
}

export type IntegrationEnvelope = CandidateEnvelope<IntegrationPayload>;

export const INTEGRATION_ORDER_REASON =
  '按与当前焦点的词面重合度、再按记录时间新近排序；不按点击或停留优化。';

/** 对象的短文本（选条用，避免把长文全塞进打分） */
export function objectBrief(o: AnyObject, max = 160): string {
  const rec = o as unknown as Record<string, unknown>;
  const title = objectTitle(rec) ?? '';
  const body =
    typeof rec.content === 'string' ? rec.content
      : typeof rec.summary === 'string' ? rec.summary
        : typeof rec.description === 'string' ? rec.description : '';
  const text = `${title}。${body}`.trim();
  return text.length > max ? text.slice(0, max) : text;
}

/** 中文按 2-gram、拉丁按单词切分，去停用词；确定性、无模型 */
function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  const cleaned = text.toLowerCase();
  const latin = cleaned.match(/[a-z0-9]{2,}/g) ?? [];
  latin.forEach((w) => out.add(w));
  const cjk = cleaned.replace(/[^\u4e00-\u9fa5]+/g, ' ');
  for (const seg of cjk.split(/\s+/)) {
    for (let i = 0; i + 1 < seg.length; i++) out.add(seg.slice(i, i + 2));
  }
  return out;
}

/**
 * 确定性选条：与焦点词面重合的其它记录，重合度降序、同分时新近降序；取最多 RELATED_MAX 条。
 * 重合为 0 的不选（不硬凑）。
 */
export function selectRelated(
  focus: AnyObject,
  pool: AnyObject[],
  now: Date = new Date(),
): IntegrationItem[] {
  const focusTokens = tokenize(objectBrief(focus, 400));
  const scored: IntegrationItem[] = [];
  for (const o of pool) {
    if (o.id === focus.id) continue;
    const brief = objectBrief(o);
    const tokens = tokenize(brief);
    let overlap = 0;
    for (const t of focusTokens) if (tokens.has(t)) overlap += 1;
    if (overlap === 0) continue;
    scored.push({
      id: o.id,
      type: String((o as Record<string, unknown>).type ?? ''),
      title: objectTitle(o as unknown as Record<string, unknown>) ?? '未命名',
      brief,
      overlap,
    });
  }
  const age = (id: string): number => {
    const obj = pool.find((x) => x.id === id);
    const c = String((obj as Record<string, unknown>)?.created_at ?? '');
    const t = Date.parse(c);
    return Number.isFinite(t) ? now.getTime() - t : Number.MAX_SAFE_INTEGER;
  };
  scored.sort((a, b) => (b.overlap - a.overlap) || (age(a.id) - age(b.id)) || a.id.localeCompare(b.id));
  return scored.slice(0, RELATED_MAX);
}

export interface IntegrationResult {
  envelope: IntegrationEnvelope | null;
  usage: ContextUsage | null;
  degraded: boolean;
  degradedReason?: string;
}

const IntegrationSchema = z.object({
  connection: z.string().min(1).max(160),
  notes: z.array(z.object({ i: z.number().int().min(0), note: z.string().min(1).max(60) })),
});

/**
 * 用户主动对"当前焦点 + 已选出的相关记录"请求一次整组整合。
 * 选条由 selectRelated 确定性完成；模型只负责把它们串成一个"可能的联系"，不新增事实、不重新排序。
 */
export async function suggestIntegration(args: {
  gateway: ModelGateway;
  focus: AnyObject;
  related: IntegrationItem[];
  route?: 'local' | 'cloud';
}): Promise<IntegrationResult> {
  const { gateway, focus, related } = args;
  const route = args.route ?? 'cloud';
  const focusTitle = objectTitle(focus as unknown as Record<string, unknown>) ?? '当前焦点';

  if (related.length === 0) {
    return { envelope: null, usage: null, degraded: true, degradedReason: '没有找到与它词面相关的其它记录，不硬凑一组' };
  }

  const focusBrief = objectBrief(focus, 400);
  const pkg = buildContextPackage({
    currentQuestion: `当前焦点：${focusBrief}`,
    authorizedExperiences: related.map((r) => ({ id: r.id, title: r.title, content: r.brief } as unknown as AnyObject)),
  });
  const usage = buildContextUsage(pkg, route, {
    why: '只用当前焦点和你库里与它词面相关的少量记录做一次整合，不读取无关内容。',
  });

  const list = related.map((r, i) => `[${i}]（${r.type}）${r.title}：${r.brief}`).join('\n');
  const prompt = `当前焦点：${focusBrief}

下面是系统按词面重合度选出的相关记录（顺序已定，不要重新排序、不要增删）：
${list}

请只依据这些材料，指出它们"可能"怎样联系在一起（是候选，不是结论）。只输出 JSON：
{"connection":"这组材料放在一起可能说明什么，假设式，≤80字，不制造焦虑、不做人格判断",
 "notes":[{"i":0,"note":"第 i 条与焦点可能的联系点，≤30字"}]}
notes 必须为每条各给一项，i 为上面的编号；不许编造材料里没有的事实。`;

  let raw;
  try {
    raw = await gateway.generate({
      systemPrompt: '你是成长合伙人的整合助手。你只串联用户已有的记录，呈现可能的联系，不新增事实、不替用户下结论、不打分，只输出 JSON。',
      prompt, temperature: 0.5, privacy: PrivacyLevel.Personal,
    });
  } catch (err) {
    return { envelope: null, usage, degraded: true, degradedReason: `模型调用失败：${(err as Error).message}` };
  }

  const parsed = parseLlmJson(raw.text, IntegrationSchema);
  if (!parsed) return { envelope: null, usage, degraded: true, degradedReason: '整合结果无法解析，可稍后再试' };

  const noteByIdx = new Map<number, string>();
  for (const n of parsed.notes) noteByIdx.set(n.i, n.note.trim());
  const items = related.map((r, i) => ({ ...r, note: noteByIdx.get(i) ?? '' }));

  const envelope = createCandidateEnvelope<IntegrationPayload>({
    candidate_type: 'integration',
    source_refs: [{ object_id: focus.id, title: focusTitle }, ...related.map((r) => ({ object_id: r.id, title: r.title }))],
    context_used: usage,
    fact_vs_inference: {
      facts: items.map((r) => `记录：${r.title}`),
      inferences: [parsed.connection.trim()],
    },
    model: raw.model ?? null,
    expires_in_ms: 14 * 24 * 3600 * 1000,
    payload: {
      focusTitle,
      connection: parsed.connection.trim(),
      items,
      orderReason: INTEGRATION_ORDER_REASON,
    },
  });
  return { envelope, usage, degraded: false };
}
