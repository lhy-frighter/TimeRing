/**
 * execution-mode — M2C·C5 协作方式 → AI 行为映射。
 *
 * 铁律（docs/M2C-PLAN.md C5，已签认）：
 *  - self：AI 不继续生成方案（本文件不提供 self 的任何生成）；
 *  - collaborate：AI 只生成"逐项候选步骤"，每一步都要用户逐项采纳（走确认门 proposeChange），不自动落子行动；
 *  - delegate：M2C 只生成"委托草稿 + 所需权限清单"，显著标注尚未执行，不产生任何执行动作、不留半成品任务；
 *    真正执行在 M5（AgentRuntime，0012/0015）。
 * 最小上下文：只用这一条行动，不读取其它个人记录。
 */
import { z } from 'zod';
import type { AnyObject } from '@growth-partner/kernel';
import { normalizeExecutionMode, type ExecutionMode } from '@growth-partner/kernel';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { PrivacyLevel } from '@growth-partner/model-gateway';
import { parseLlmJson } from './llm';
import { createCandidateEnvelope, type CandidateEnvelope } from './candidate-envelope';
import { buildContextPackage, buildContextUsage, type ContextUsage } from './context-budget';
import { objectTitle } from '../lib/format';

export const DELEGATE_NOT_EXECUTED = '尚未执行：执行能力将在受控扩展阶段（M5）启用；现在只准备草稿与所需权限。';

export interface CollaborativePayload {
  steps: string[];
}
export type CollaborativeEnvelope = CandidateEnvelope<CollaborativePayload>;

export interface DelegationPayload {
  draft: string;
  permissions: string[];
  notExecuted: true;
}
export type DelegationEnvelope = CandidateEnvelope<DelegationPayload>;

interface BaseArgs {
  gateway: ModelGateway;
  action: AnyObject;
  route?: 'local' | 'cloud';
}
interface GenResult<T> {
  envelope: CandidateEnvelope<T> | null;
  usage: ContextUsage | null;
  degraded: boolean;
  degradedReason?: string;
}

function actionTitle(action: AnyObject): string {
  return objectTitle(action as unknown as Record<string, unknown>) ?? '';
}
function singleActionPackage(action: AnyObject, route: 'local' | 'cloud', why: string) {
  const pkg = buildContextPackage({ currentQuestion: actionTitle(action) });
  return { pkg, usage: buildContextUsage(pkg, route, { why }) };
}

/** collaborate：把一条行动拆成最多 5 个候选步骤（仅候选，逐项由用户采纳） */
export async function planCollaborativeSteps(args: BaseArgs): Promise<GenResult<CollaborativePayload>> {
  const { gateway, action } = args;
  const route = args.route ?? 'cloud';
  const mode = normalizeExecutionMode((action as Record<string, unknown>).execution_mode);
  if (mode !== 'collaborate') {
    return { envelope: null, usage: null, degraded: true, degradedReason: '只有"和 AI 一起"才拆候选步骤' };
  }
  const { usage } = singleActionPackage(action, route, '只用这一条行动拆候选步骤，不读取其它记录。');
  const title = actionTitle(action);

  const StepsSchema = z.object({ steps: z.array(z.string().min(1).max(40)) });
  let raw;
  try {
    raw = await gateway.generate({
      systemPrompt: '你是成长合伙人的协作助手。只把一条行动拆成小而具体、用户可逐项确认的候选步骤，不替用户执行、不制造承诺，只输出 JSON。',
      prompt: `行动：${title}\n\n把它拆成 3–5 个能直接动手的小步骤（每步≤20字、按顺序、具体可看见），只输出 JSON：{"steps":["步骤1","步骤2"]}。不添加行动之外的新目标。`,
      temperature: 0.5, privacy: PrivacyLevel.Personal,
    });
  } catch (err) {
    return { envelope: null, usage, degraded: true, degradedReason: `模型调用失败：${(err as Error).message}` };
  }
  const parsed = parseLlmJson(raw.text, StepsSchema);
  if (!parsed || parsed.steps.length === 0) {
    return { envelope: null, usage, degraded: true, degradedReason: '没能拆出候选步骤，可自己加或稍后再试' };
  }
  const steps = parsed.steps.map((s) => s.trim()).filter(Boolean).slice(0, 5);
  const envelope = createCandidateEnvelope<CollaborativePayload>({
    candidate_type: 'action-step',
    source_refs: [{ object_id: action.id, title }],
    context_used: usage,
    fact_vs_inference: { facts: [`行动：${title}`], inferences: steps.map((s) => `候选步骤：${s}`) },
    model: raw.model ?? null,
    payload: { steps },
  });
  return { envelope, usage, degraded: false };
}

/** delegate：只准备委托草稿 + 所需权限清单，标注尚未执行（M5 才真正执行） */
export async function prepareDelegationDraft(args: BaseArgs): Promise<GenResult<DelegationPayload>> {
  const { gateway, action } = args;
  const route = args.route ?? 'cloud';
  const mode = normalizeExecutionMode((action as Record<string, unknown>).execution_mode);
  if (mode !== 'delegate') {
    return { envelope: null, usage: null, degraded: true, degradedReason: '只有"委托 AI"才准备委托草稿' };
  }
  const { usage } = singleActionPackage(action, route, '只用这一条行动说明委托意图与所需权限，不读取其它记录。');
  const title = actionTitle(action);

  const DraftSchema = z.object({
    draft: z.string().min(1).max(140),
    permissions: z.array(z.string().min(1).max(30)),
  });
  let raw;
  try {
    raw = await gateway.generate({
      systemPrompt: '你是成长合伙人的委托规划助手。你只写"如果将来委托 AI 执行，需要做什么、需要哪些权限"，现在不执行任何动作，只输出 JSON。',
      prompt: `用户考虑委托 AI 处理的行动：${title}\n\n只输出 JSON：{"draft":"若委托执行，打算让 AI 做什么（≤70字，说明边界）","permissions":["所需权限1，如 只读指定资料"]}。权限最小化、逐条具体；不得包含真正执行。`,
      temperature: 0.4, privacy: PrivacyLevel.Personal,
    });
  } catch (err) {
    return { envelope: null, usage, degraded: true, degradedReason: `模型调用失败：${(err as Error).message}` };
  }
  const parsed = parseLlmJson(raw.text, DraftSchema);
  if (!parsed) {
    return { envelope: null, usage, degraded: true, degradedReason: '委托草稿无法解析，可稍后再试' };
  }
  const envelope = createCandidateEnvelope<DelegationPayload>({
    candidate_type: 'delegate-draft',
    source_refs: [{ object_id: action.id, title }],
    context_used: usage,
    fact_vs_inference: { facts: [`行动：${title}`, DELEGATE_NOT_EXECUTED], inferences: [parsed.draft.trim()] },
    model: raw.model ?? null,
    payload: {
      draft: parsed.draft.trim(),
      permissions: parsed.permissions.map((s) => s.trim()).filter(Boolean).slice(0, 6),
      notExecuted: true,
    },
  });
  return { envelope, usage, degraded: false };
}

export function modeOf(action: AnyObject): ExecutionMode {
  return normalizeExecutionMode((action as Record<string, unknown>).execution_mode);
}
