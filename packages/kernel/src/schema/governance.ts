/**
 * 治理事件结构（M3·D1；第二纵切开工前按评审收口）。
 *
 * 关键边界：
 * 1) RecordGovernanceDecision 只接受"用户/系统的治理决定"三类：
 *    data_consent / memory_policy / exit_choice。
 *    **erasure_receipt 不属于治理决定**——它是主进程 EraseContent 协调器在真实完成并验证
 *    擦除后才能产生的证明，渲染端没有任何命令可以直接造出一张"已擦除"回执。
 * 2) 敏感等级不完全信任调用方：调用方只能"声明" declared_sensitivity；
 *    主进程按数据类别计算 effective_sensitivity（只能升不能降）并写 classification_reason。
 */
import { z } from 'zod';

/** 用户可发起的治理决定类别（判别字段；erasure_receipt 刻意不在其中） */
export const GovernanceDecisionKindEnum = z.enum([
  'data_consent', // 云端/数据发送授权、撤销
  'memory_policy', // 本次记忆策略（临时/候选/长期）
  'exit_choice', // 探索三出口等有范围、有期限的行为决定
]);
export type GovernanceDecisionKind = z.infer<typeof GovernanceDecisionKindEnum>;

/** 数据敏感等级（低→高） */
export const SensitivityEnum = z.enum(['low', 'personal', 'sensitive']);
export type Sensitivity = z.infer<typeof SensitivityEnum>;
const LEVEL: Record<Sensitivity, number> = { low: 0, personal: 1, sensitive: 2 };
function maxLevel(a: Sensitivity, b: Sensitivity): Sensitivity {
  return LEVEL[a] >= LEVEL[b] ? a : b;
}

const iso = z.string().datetime();

/** 所有治理决定共有的结构化字段 */
const GovernanceDecisionBase = {
  /** 作用对象（稳定 ID；如 'thread:<id>' / 'model:deepseek'） */
  subject_ref: z.string().min(1),
  /** 作用范围（如 'this-thread' / 'this-candidate' / 'device'，必须显式，不允许空泛全局） */
  scope_ref: z.string().min(1),
  /** 决定结果（allow/deny/revoke，或 exit_choice 的具体选项；语义随 kind） */
  decision: z.string().min(1),
  /** 生效时间（ISO，结尾 Z），缺省由解析补当前时间 */
  effective_at: iso,
  /** 失效时间（可空；空表示不自动失效，撤销仍以 revoked_at 为准） */
  expires_at: iso.nullable().optional(),
  /** 撤销时间（可空） */
  revoked_at: iso.nullable().optional(),
  /** 做出该决定时依据的策略/契约版本，便于回溯 */
  policy_version: z.string().min(1),
  /** 关联的 AI 上下文回执 ID（无 AI 参与时为 null） */
  context_receipt_ref: z.string().nullable().optional(),
  /** 调用方"声明"的敏感等级（只是建议，主进程可上调但不下调）；缺省 personal */
  declared_sensitivity: SensitivityEnum.default('personal'),
};

export const DataConsentSchema = z.object({
  ...GovernanceDecisionBase,
  governance_kind: z.literal('data_consent'),
  /** 服务商，如 deepseek / zhipu */
  provider: z.string().optional(),
  /** 模型名 */
  model: z.string().optional(),
  /** 本次授权涉及的数据类别 */
  data_categories: z.array(z.string()).max(16).optional(),
  /** 授权对应的记忆策略 */
  memory_policy: z.enum(['temporary', 'candidate', 'long_term']).optional(),
});

export const MemoryPolicySchema = z.object({
  ...GovernanceDecisionBase,
  governance_kind: z.literal('memory_policy'),
  policy: z.enum(['temporary', 'candidate', 'long_term']),
});

export const ExitChoiceSchema = z.object({
  ...GovernanceDecisionBase,
  governance_kind: z.literal('exit_choice'),
  /** 具体出口选项 */
  choice: z.string().min(1),
  /** 该行为决定的有效范围层级 */
  choice_scope: z.enum(['candidate', 'thread', 'subject']),
});

/** 用户治理决定判别联合——RecordGovernanceDecision 只接受这三种之一 */
export const GovernanceDecisionSchema = z.discriminatedUnion('governance_kind', [
  DataConsentSchema,
  MemoryPolicySchema,
  ExitChoiceSchema,
]);
export type GovernanceDecision = z.infer<typeof GovernanceDecisionSchema>;

/** 补默认值前的输入（effective_at / declared_sensitivity 可省略） */
export type GovernanceDecisionInput = {
  governance_kind: GovernanceDecisionKind;
  subject_ref: string;
  scope_ref: string;
  decision: string;
  policy_version: string;
  effective_at?: string;
  expires_at?: string | null;
  revoked_at?: string | null;
  context_receipt_ref?: string | null;
  declared_sensitivity?: Sensitivity;
  [k: string]: unknown;
};

/** 校验治理决定；不合法抛 zod 错误（由主进程转稳定错误码，不写入）。只产出 declared，effective 由可信主进程盖。 */
export function parseGovernanceDecision(input: GovernanceDecisionInput): GovernanceDecision {
  return GovernanceDecisionSchema.parse({
    declared_sensitivity: 'personal',
    effective_at: new Date().toISOString(),
    ...input,
  });
}

/**
 * 触发 sensitive 下限的数据类别关键词（健康/社交关系/身份/对话原文等）。
 * 命中即把下限抬到 sensitive。
 */
const SENSITIVE_CATEGORY_HINTS = [
  'health', // 健康
  'medical',
  'social', // 社交关系
  'relation',
  'identity', // 身份信息
  'dialogue', // 对话原文
  'chat',
  'conversation',
  'rawtext',
  'raw_text',
];

export interface SensitivityResolution {
  effective_sensitivity: Sensitivity;
  classification_reason: string;
}

/**
 * 由**可信主进程**计算有效敏感等级：effective = max(declared, 类别下限)，只能升不能降。
 * 调用方无法通过传 low 来降低保护等级。
 */
export function resolveEffectiveSensitivity(decision: GovernanceDecision): SensitivityResolution {
  const declared = decision.declared_sensitivity;
  let floor: Sensitivity = 'personal';
  const reasons: string[] = [];

  // 数据发送/云端授权本身涉及离开本机，下限抬到 sensitive
  if (decision.governance_kind === 'data_consent') {
    floor = 'sensitive';
    reasons.push('data_consent:数据可能离开本机发往云端');
  }

  const cats =
    decision.governance_kind === 'data_consent' ? (decision.data_categories ?? []) : [];
  const hit = cats.find((c) =>
    SENSITIVE_CATEGORY_HINTS.some((h) => String(c).toLowerCase().includes(h)),
  );
  if (hit) {
    floor = maxLevel(floor, 'sensitive');
    reasons.push('data_categories 命中高敏类别:' + hit);
  }

  const effective = maxLevel(declared, floor);
  const classification_reason =
    reasons.length > 0
      ? 'floor=' + floor + ';declared=' + declared + ';effective=' + effective + ';' + reasons.join('|')
      : 'floor=personal;declared=' + declared + ';effective=' + effective + ';无高敏类别命中';
  return { effective_sensitivity: effective, classification_reason };
}

/** 主进程盖章：把 effective_sensitivity / classification_reason 写入决定（渲染端无法自行盖）。 */
export function stampEffectiveSensitivity(
  decision: GovernanceDecision,
): GovernanceDecision & SensitivityResolution {
  const r = resolveEffectiveSensitivity(decision);
  return { ...decision, ...r };
}

/* ------------------------------------------------------------------ */
/* 擦除回执：独立于治理决定，只允许主进程 EraseContent 协调器在真实擦除后构造 */
/* ------------------------------------------------------------------ */

/** 单个擦除目标的结果（实际删了什么、备份如何处理、验证摘要） */
export const ErasureTargetResultSchema = z.object({
  target: z.string().min(1), // 擦除位置/桶，如 event-ledger / backup / derived-index
  status: z.enum(['erased', 'absent', 'failed']),
  detail: z.string().optional(),
});

/** 擦除回执（由主进程 EraseContent 协调器**生成**的系统结构化记录——HMAC 签名落地前不是密码学签发；
 *  部分失败不得产出 success 回执，outcome 必须由 EraseContent 对各删除目标的**逐项实际验证结果**计算，
 *  不存在"直接指定 success"的调用路径） */
export const ErasureReceiptSchema = z.object({
  governance_kind: z.literal('erasure_receipt'),
  subject_ref: z.string().min(1),
  scope_ref: z.string().min(1),
  /** 整体结论：只有全部目标 erased/absent 才允许 success */
  outcome: z.enum(['success', 'partial', 'failed']),
  erased_at: iso,
  /** 实际删除目标与各自结果 */
  targets: z.array(ErasureTargetResultSchema).min(1),
  /** 备份处理结果说明 */
  backup_handling: z.string().min(1),
  /** 验证摘要（如重扫确认不可恢复） */
  verification: z.string().min(1),
  policy_version: z.string().min(1),
  effective_sensitivity: SensitivityEnum,
});
export type ErasureReceipt = z.infer<typeof ErasureReceiptSchema>;
