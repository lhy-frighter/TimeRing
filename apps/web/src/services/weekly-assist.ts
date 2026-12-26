/**
 * weekly-assist —— M4 步 3「本周闭环」的 AI 辅助整理（零业务写入）。
 *
 * 铁律（TimeRing-M4-STEP3-WEEKLY-LOOP-START.md §2.2 / §2.3）：
 *  - AI 只辅助整理，不是执行者；生成草案/候选**零业务写入**，退出/失败/不采纳均不落库；
 *  - 输入只含用户明确选中的行动、用户主动写的现实约束、已授权且当前可读的日程摘要；
 *    默认不带入其他记忆/来源正文/个人模型；
 *  - 输出是**可编辑草案/候选**（假设式措辞，fact_vs_inference 分离），用户确认后才由
 *    窄命令经主进程单写队列落库；
 *  - 无足够证据时如实返回「本周不形成候选」，不硬凑。
 *
 * 与 integration-assist / insight-assist 同一范式：gateway.generate → parseLlmJson+zod →
 * CandidateEnvelope；模型失败 → degraded，不抛到 UI。
 */
import { z } from 'zod';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { PrivacyLevel } from '@growth-partner/model-gateway';
import { parseLlmJson } from './llm';
import { createCandidateEnvelope, type CandidateEnvelope } from './candidate-envelope';
import { buildContextPackage, buildContextUsage } from './context-budget';

/**
 * P0-5：模型失败只给稳定码 + 固定文案，绝不把底层异常原文（路径 / endpoint / token）
 * 带进 `degradedReason` —— 那会原样渲染到界面上。
 * `err.code` 同样不可信：只放行固定稳定码，其余（含可能的哨兵值）一律归一化。
 */
const WEEKLY_ASSIST_ALLOWED_CODES = new Set<string>([
  'ERR_WEEKLY_ASSIST_UNAVAILABLE',
  'ERR_MODEL_UNAVAILABLE',
  'ERR_MODEL_TIMEOUT',
  'ERR_MODEL_RATE_LIMITED',
  'ERR_MODEL_AUTH_FAILED',
  'ERR_MODEL_BAD_REQUEST',
]);

export function describeWeeklyAssistFailure(err: unknown): string {
  const raw =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const code = WEEKLY_ASSIST_ALLOWED_CODES.has(raw) ? raw : 'ERR_WEEKLY_ASSIST_UNAVAILABLE';
  return `模型助手暂不可用（${code}），可稍后再试；本次没有写入任何数据。`;
}

/** 一次「AI 整理行动办法」的返回 */
export interface WeeklyPlanResult {
  envelope: CandidateEnvelope<WeeklyPlanPayload> | null;
  degraded: boolean;
  degradedReason: string | null;
}

/** 整理草案 payload：建议下一步 / 主要约束 / 完成判据（全部可被用户编辑） */
export interface WeeklyPlanPayload {
  suggestedNextStep: string;
  keyConstraints: string[];
  doneCriteria: string;
  /** 如实说明：AI 只基于用户给的信息整理，未读取其他记忆 */
  basisNote: string;
}

/** 一次「周复盘候选」的返回 */
export interface WeeklyCandidatesResult {
  envelope: CandidateEnvelope<WeeklyCandidatesPayload> | null;
  degraded: boolean;
  degradedReason: string | null;
}

/** 周复盘候选 payload：最多一条方向假设 + 一条个人模型候选；证据不足时两者皆空 */
export interface WeeklyCandidatesPayload {
  direction: { title: string; rationale: string } | null;
  model: { dimension: string; content: string; rationale: string } | null;
  /** 为什么出现（引用了哪些闭环事实） */
  basisNote: string;
}

const PlanSchema = z.object({
  suggestedNextStep: z.string().min(1),
  keyConstraints: z.array(z.string().min(1)).max(6).default([]),
  doneCriteria: z.string().min(1),
});

const CandidatesSchema = z.object({
  direction: z
    .object({
      title: z.string().min(1),
      rationale: z.string().min(1),
    })
    .nullable()
    .optional(),
  model: z
    .object({
      dimension: z.string().min(1),
      content: z.string().min(1),
      rationale: z.string().min(1),
    })
    .nullable()
    .optional(),
  basisNote: z.string().min(1).default(''),
});

const PLAN_CONTRACT =
  '只输出 JSON：{"suggestedNextStep":"建议的下一个具体动作，≤80字","keyConstraints":["主要约束/风险，每条≤40字，最多6条"],"doneCriteria":"怎样才算真的完成了，≤80字"}。' +
  '不得编造用户没给的事实；不得替用户决定要不要做；语气平实，不制造焦虑、不做人格判断。';

const CANDIDATES_CONTRACT =
  '只输出 JSON：{"direction":{"title":"方向假设一句话，≤60字，假设式（用「可能/或许/值得观察」），不用断言式措辞","rationale":"为什么会出现这个假设，≤120字，只引用上面给到的事实"},"model":{"dimension":"个人模型维度，≤20字（如：精力管理/学习方法/协作方式）","content":"假设式的自我理解，≤120字","rationale":"为什么值得作为候选，≤120字"},"basisNote":"本周闭环里哪些事实支撑了这些候选，≤120字"}。' +
  '证据不足时把 direction 或 model 置为 null（也可以都为 null），不要硬凑；个人模型候选只是假设，绝不能写成「你就是…」这类定性结论。';

/**
 * W2：AI 辅助整理行动办法（草案）。
 * 输入只有：选中的行动标题/说明、用户主动写的现实约束、已授权且当前可读的日程摘要。
 */
export async function suggestWeeklyPlan(
  args: {
    gateway: ModelGateway;
    actionTitle: string;
    actionDetail?: string;
    constraintText?: string;
    scheduleSummary?: string;
    sourceRefs?: { object_id: string; object_type?: string; title?: string }[];
  },
): Promise<WeeklyPlanResult> {
  const { gateway, actionTitle } = args;
  const detail = (args.actionDetail ?? '').trim();
  const constraint = (args.constraintText ?? '').trim();
  const schedule = (args.scheduleSummary ?? '').trim();

  const prompt = `用户从本周待办里明确选定了这一件事，想请你帮忙整理「怎么把它做扎实」。

本周行动：${actionTitle}
${detail ? `行动说明：${detail}` : ''}
${constraint ? `用户主动补充的现实约束：${constraint}` : '用户没有补充现实约束。'}
${schedule ? `已授权且当前可读的日程摘要（只作时间参考）：${schedule}` : '没有可读的日程信息。'}

请只依据以上信息，把「下一步怎么做、要注意什么、怎样算完成」整理成一份可编辑的草案。
${PLAN_CONTRACT}`;

  let raw;
  try {
    raw = await gateway.generate({
      systemPrompt:
        '你是成长合伙人的整理助手。用户已经自己决定要做这件事，你只帮忙把步骤、约束和完成判据整理清楚；不替用户决定做不做，不新增事实，只输出 JSON。',
      prompt,
      temperature: 0.4,
      privacy: PrivacyLevel.Personal,
    });
  } catch (err) {
    return { envelope: null, degraded: true, degradedReason: describeWeeklyAssistFailure(err) };
  }

  const parsed = parseLlmJson(raw.text, PlanSchema);
  if (!parsed) {
    return { envelope: null, degraded: true, degradedReason: '整理结果无法解析，可稍后再试' };
  }

  const facts = [`本周行动：${actionTitle}`];
  if (constraint) facts.push(`用户补充的现实约束：${constraint}`);
  if (schedule) facts.push('已授权的日程摘要（时间参考）');
  const usage = buildContextUsage(
    buildContextPackage({ currentQuestion: `本周行动：${actionTitle}` }),
    'cloud',
    { why: '只用你选定的本周行动、你主动补充的现实约束和已授权日程摘要做整理，不读取其他记忆或来源正文。' },
  );
  const envelope = createCandidateEnvelope<WeeklyPlanPayload>({
    candidate_type: 'weekly_plan',
    source_refs: args.sourceRefs ?? [],
    context_used: usage,
    fact_vs_inference: {
      facts,
      inferences: [parsed.suggestedNextStep.trim(), parsed.doneCriteria.trim()],
    },
    model: raw.model ?? null,
    expires_in_ms: 14 * 24 * 3600 * 1000,
    payload: {
      suggestedNextStep: parsed.suggestedNextStep.trim(),
      keyConstraints: parsed.keyConstraints.map((c) => c.trim()).filter(Boolean),
      doneCriteria: parsed.doneCriteria.trim(),
      basisNote: '只基于你选定的行动与你主动补充的约束整理，未读取其他记忆或来源正文。',
    },
  });
  return { envelope, degraded: false, degradedReason: null };
}

/**
 * W4/W5：周复盘候选（最多一条方向假设 + 一条个人模型候选）。
 * 输入只含本周闭环事实：行动标题、用户复盘正文、用户保存的行动计划（可选）。
 * 证据不足 → direction/model 为 null（「本周不形成候选」），不硬凑。
 */
export async function suggestWeeklyCandidates(
  args: {
    gateway: ModelGateway;
    actionTitle: string;
    reflectionContent: string;
    planContent?: string;
    sourceRefs?: { object_id: string; object_type?: string; title?: string }[];
  },
): Promise<WeeklyCandidatesResult> {
  const { gateway, actionTitle } = args;
  const reflection = (args.reflectionContent ?? '').trim();
  const plan = (args.planContent ?? '').trim();

  if (!reflection) {
    return { envelope: null, degraded: true, degradedReason: '还没有本周复盘内容，证据不足，不形成候选' };
  }

  const prompt = `这是用户本周一条完整闭环的事实（只关于这一件事）：

本周行动：${actionTitle}
用户复盘（用户自己的原话）：${reflection}
${plan ? `用户保存的行动计划：${plan}` : '用户没有保存行动计划。'}

请只依据以上事实，判断是否值得提出一条「方向假设」候选和一条「个人模型」候选。
${CANDIDATES_CONTRACT}`;

  let raw;
  try {
    raw = await gateway.generate({
      systemPrompt:
        '你是成长合伙人的周复盘助手。你只从用户本周真实闭环的事实里提炼假设式候选；证据不足就如实说不形成候选；不替用户下结论、不更新任何个人模型、只输出 JSON。',
      prompt,
      temperature: 0.5,
      privacy: PrivacyLevel.Personal,
    });
  } catch (err) {
    return { envelope: null, degraded: true, degradedReason: describeWeeklyAssistFailure(err) };
  }

  const parsed = parseLlmJson(raw.text, CandidatesSchema);
  if (!parsed) {
    return { envelope: null, degraded: true, degradedReason: '候选结果无法解析，可稍后再试' };
  }

  const direction = parsed.direction ? { title: parsed.direction.title.trim(), rationale: parsed.direction.rationale.trim() } : null;
  const model = parsed.model
    ? { dimension: parsed.model.dimension.trim(), content: parsed.model.content.trim(), rationale: parsed.model.rationale.trim() }
    : null;
  const facts = [`本周行动：${actionTitle}`, '用户复盘（原话）'];
  if (plan) facts.push('用户保存的行动计划');
  const usage = buildContextUsage(
    buildContextPackage({ currentQuestion: `本周行动：${actionTitle}` }),
    'cloud',
    { why: '只用本周这条闭环的事实（行动、你的复盘、已保存的计划）提炼候选，不读取其他数据。' },
  );
  const envelope = createCandidateEnvelope<WeeklyCandidatesPayload>({
    candidate_type: 'weekly_candidates',
    source_refs: args.sourceRefs ?? [],
    context_used: usage,
    fact_vs_inference: {
      facts,
      inferences: [direction ? direction.title : '本周不形成方向假设', model ? model.content : '本周不形成个人模型候选'],
    },
    model: raw.model ?? null,
    expires_in_ms: 14 * 24 * 3600 * 1000,
    payload: {
      direction,
      model,
      basisNote: parsed.basisNote.trim() || '只基于本周这条闭环的事实（行动、复盘、已保存的计划）提炼，未读取其他数据。',
    },
  });
  return { envelope, degraded: false, degradedReason: null };
}
