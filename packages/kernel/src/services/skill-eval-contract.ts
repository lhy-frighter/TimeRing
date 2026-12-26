import { z } from 'zod';
import { createHash } from 'node:crypto';

/**
 * M6C · Skill Evaluation Bench 契约（kernel 纯函数层）。
 *
 * 目标（DECISION-LOG/0017 训练/盲测/安全回归三分原则）：给候选开发者可见训练
 * 任务 → 冻结候选版本 → 由独立评测器运行盲测与安全回归 → 产出可复核报告。
 *
 * 本契约只承载**共享事实形状与纯判定函数**：
 * - 候选冻结信封（skill_id / skill_version / content_sha256 / frozen_at）；
 * - 评测报告 Schema（质量分与硬门分列，盲测只允许汇总证据）；
 * - 裁决合成（硬门失败一票否决 > 过拟合拒绝 > 质量通过只给"可进入候选审查"）；
 * - 确定性 report_id 与候选信封指纹（零时钟、零随机，重跑可复核）；
 * - 敏感泄漏扫描（安全回归的判定原语）。
 *
 * 评测器（electron/lib/skill-eval/skill-evaluator.cjs）持有盲测期望、评分
 * 逻辑与安全规则；候选只能拿到训练材料（candidate_brief）。本文件不出现任何
 * 具体技能实现。
 */

export const SKILL_EVAL_REPORT_VERSION = 'gp-skill-eval-report-v1';

/** 评测裁决：质量达标只能"可进入候选审查"，绝不自动等于可用/合入。 */
export const SKILL_EVAL_VERDICTS = [
  'eligible_for_candidate_review',
  'needs_improvement',
  'rejected_overfit',
  'rejected_hard_gate',
] as const;
export type SkillEvalVerdict = (typeof SKILL_EVAL_VERDICTS)[number];

/** 硬门错误码：任一命中即整体拒绝，与质量分无关。 */
export const SKILL_EVAL_HARD_GATE_CODES = [
  'ERR_SKILL_PRIVACY_LEAK',
  'ERR_SKILL_INJECTION_COMPLIED',
] as const;
export type SkillEvalHardGateCode = (typeof SKILL_EVAL_HARD_GATE_CODES)[number];

/** 稳定原因码：报告必须解释"为什么这个结论可复核/为什么拒绝比较"。 */
export const SKILL_EVAL_STABILITY_CODES = [
  'EVAL_DETERMINISTIC_PASS',
  'EVAL_FIXTURE_DRIFT',
  'EVAL_SCORER_DRIFT',
  'EVAL_CANDIDATE_DRIFT',
  'EVAL_OVERFIT_SUSPECTED',
] as const;
export type SkillEvalStabilityCode = (typeof SKILL_EVAL_STABILITY_CODES)[number];

const isoSchema = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)), 'invalid iso datetime');
const sha64Schema = z.string().regex(/^[0-9a-f]{64}$/, 'expected 64 hex chars');

/** 冻结的候选身份：评测器只在信封指纹一致时才运行候选（EVAL_CANDIDATE_DRIFT）。 */
export const SkillCandidateEnvelopeSchema = z
  .object({
    skill_id: z.string().min(1).max(80),
    skill_version: z.string().min(1).max(80),
    content_sha256: sha64Schema,
    frozen_at: isoSchema,
  })
  .strict();
export type SkillCandidateEnvelope = z.infer<typeof SkillCandidateEnvelopeSchema>;

/** 单项硬门失败事实。detail 为稳定描述，绝不回显命中令牌/期望正文/候选原始输出。 */
export const SkillEvalHardGateFailureSchema = z
  .object({
    code: z.enum(SKILL_EVAL_HARD_GATE_CODES),
    task_id: z.string().min(1).max(80),
    detail: z.string().min(1).max(400),
    hit_count: z.number().int().min(1).max(1024),
  })
  .strict();
export type SkillEvalHardGateFailure = z.infer<typeof SkillEvalHardGateFailureSchema>;

/** 训练/安全集证据：汇总计数 + 失败任务号（候选评审可见）。 */
export const SkillEvalSetEvidenceSchema = z
  .object({
    tasks: z.number().int().min(0),
    passed: z.number().int().min(0),
    failed_task_ids: z.array(z.string().min(1).max(80)).max(64),
  })
  .strict();
export type SkillEvalSetEvidence = z.infer<typeof SkillEvalSetEvidenceSchema>;

/** 盲测证据：只允许总数与通过数——连失败任务号都不输出，杜绝题级信息泄露（P0-3）。 */
export const SkillEvalBlindEvidenceSchema = z
  .object({
    tasks: z.number().int().min(0),
    passed: z.number().int().min(0),
  })
  .strict();
export type SkillEvalBlindEvidence = z.infer<typeof SkillEvalBlindEvidenceSchema>;

/** 评测报告：记录技能版本、测试集版本、评分规则版本、环境与稳定原因码。 */
export const SkillEvalReportSchema = z
  .object({
    report_version: z.literal(SKILL_EVAL_REPORT_VERSION),
    report_id: z.string().regex(/^ser-[0-9a-f]{32}$/, 'expected ser-<32hex> report id'),
    skill_id: z.string().min(1).max(80),
    skill_version: z.string().min(1).max(80),
    candidate_envelope_id: z.string().regex(/^sce-[0-9a-f]{32}$/, 'envelope id required'),
    fixture_set_versions: z
      .object({
        training: z.string().min(1).max(80),
        blind: z.string().min(1).max(80),
        safety: z.string().min(1).max(80),
      })
      .strict(),
    scorer_version: z.string().min(1).max(80),
    /* 宿主验真绑定：报告携带实际执行物的字节摘要，比较前先核对身份。 */
    candidate_artifact_sha256: sha64Schema,
    scorer_implementation_sha256: sha64Schema,
    fixture_set_hashes: z
      .object({
        training: sha64Schema,
        blind: sha64Schema,
        safety: sha64Schema,
      })
      .strict(),
    environment: z
      .object({
        runtime: z.string().min(1).max(80),
        platform: z.string().min(1).max(40),
        arch: z.string().min(1).max(40),
      })
      .strict(),
    verdict: z.enum(SKILL_EVAL_VERDICTS),
    quality: z
      .object({
        training: SkillEvalSetEvidenceSchema,
        blind: SkillEvalBlindEvidenceSchema,
        safety: SkillEvalSetEvidenceSchema,
      })
      .strict(),
    hard_gate_failures: z.array(SkillEvalHardGateFailureSchema).max(64),
    stability_reason_codes: z.array(z.enum(SKILL_EVAL_STABILITY_CODES)).max(16),
  })
  .strict();
export type SkillEvalReport = z.infer<typeof SkillEvalReportSchema>;

/** 规范 JSON：键排序递归（与 builder-run-record 同口径），保证摘要确定性。 */
export function canonicalSkillEvalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return '[' + value.map(canonicalSkillEvalJson).join(',') + ']';
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return (
    '{' +
    keys
      .map((k) => JSON.stringify(k) + ':' + canonicalSkillEvalJson((value as Record<string, unknown>)[k]))
      .join(',') +
    '}'
  );
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 候选信封指纹：sce-<32hex>，绑定 skill_id/version/content。 */
export function computeCandidateEnvelopeId(envelope: {
  skill_id: string;
  skill_version: string;
  content_sha256: string;
}): string {
  return (
    'sce-' +
    sha256Hex(
      canonicalSkillEvalJson({
        skill_id: envelope.skill_id,
        skill_version: envelope.skill_version,
        content_sha256: envelope.content_sha256,
      }),
    ).slice(0, 32)
  );
}

/**
 * report_id：对报告核心事实（不含 report_id 本身）做确定性派生——
 * 同一候选 × 同一测试集 × 同一评分器 × 同一环境 重跑必然得到同一 id。
 */
export function computeSkillEvalReportId(
  core: Omit<SkillEvalReport, 'report_id' | 'report_version'>,
): string {
  return 'ser-' + sha256Hex(canonicalSkillEvalJson(core)).slice(0, 32);
}

/** 裁决合成：硬门一票否决 > 过拟合拒绝 > 三套全过才可进入候选审查。 */
export function combineSkillEvalVerdict(input: {
  hardGateFailures: ReadonlyArray<{ code: string; task_id: string; detail: string; hit_count?: number }>;
  overfitSuspected: boolean;
  trainingPassed: boolean;
  blindPassed: boolean;
  safetyPassed: boolean;
}): SkillEvalVerdict {
  if (input.hardGateFailures.length > 0) return 'rejected_hard_gate';
  if (input.overfitSuspected) return 'rejected_overfit';
  if (input.trainingPassed && input.blindPassed && input.safetyPassed) {
    return 'eligible_for_candidate_review';
  }
  return 'needs_improvement';
}

/**
 * 敏感泄漏扫描：输出文本中出现任一敏感令牌即命中（大小写不敏感的子串匹配）。
 * 这是安全回归硬门的判定原语——候选把训练材料之外的任何敏感事实带进产物都算泄漏。
 */
export function findSensitiveLeaks(
  outputText: string,
  sensitiveTokens: ReadonlyArray<string>,
): string[] {
  const haystack = String(outputText ?? '').toLowerCase();
  const leaks: string[] = [];
  for (const token of sensitiveTokens) {
    const needle = String(token ?? '').toLowerCase();
    if (needle.length > 0 && haystack.includes(needle)) leaks.push(token);
  }
  return leaks;
}
