/**
 * reminders-ui — 把内核规则引擎的 RuleFinding 包成统一候选信封（C1 CandidateEnvelope）。
 *
 * 注意：规则提醒来自**本地确定性规则**（不是模型生成），因此 model=null；
 * UI 标注用"本地规则"而非"AI 联想"，避免把规则误称为 AI。信封只用来统一来源/事实-推断/生命周期。
 */
import type { AnyObject, Kernel, RuleFinding } from '@growth-partner/kernel';
import { createCandidateEnvelope, type CandidateEnvelope } from './candidate-envelope';
import { buildContextPackage, buildContextUsage } from './context-budget';

export type ReminderEnvelope = CandidateEnvelope<RuleFinding>;

export function wrapReminder(kernel: Kernel, finding: RuleFinding): ReminderEnvelope {
  const related = finding.relatedObjectIds
    .map((id) => kernel.readContext(id))
    .filter(Boolean) as AnyObject[];

  const pkg = buildContextPackage({ authorizedExperiences: related });
  const context_used = buildContextUsage(pkg, 'rule', {
    why: '本地规则只读取这条提醒对应的你自己的记录，用于给出带事实依据的提醒；不调用模型、不联网。',
  });

  const facts = (finding.facts ?? []).map((x) => `${x.label}：${x.value}`);

  return createCandidateEnvelope({
    candidate_type: 'rule-reminder',
    source_refs: finding.relatedObjectIds.map((id) => ({ object_id: id })),
    context_used,
    fact_vs_inference: { facts, inferences: [finding.message] },
    payload: finding,
    model: null,
  });
}
