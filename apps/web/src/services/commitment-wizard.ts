/**
 * commitment-wizard — M2B·B1 阶段承诺向导的纯逻辑与落库。
 *
 * 设计纪律（见 docs/M2B-PLAN.md v2 · B1）：
 * - 单一权威关联：commitment 是承诺本体、goal 是其可执行目标；只在 commitment.related_goal_id
 *   存单值权威关联，goal 上不回存 commitment id；"这个目标的承诺"由查询反向派生，避免双源不一致。
 * - exploring（方向假设）只建/更新 goal，不产生 commitment；trying/committed 才建承诺。
 * - 取消不落任何对象（组件层取消即不调用 createFromWizard）。
 * - 重复提交幂等：同一向导 token 只落一次库，连点/重试不会生成两个承诺。
 * - 愿四问非必答：title 是唯一必填（可只写一句模糊承诺），origin/why/cost 均可空。
 * - 不新增 Schema 字段：why/cost 自由文本拼进 goal.description，不造未注册字段。
 */
import type { Kernel, AnyObject } from '@growth-partner/kernel';

export type WizardOrigin =
  | 'necessary'
  | 'external-expectation'
  | 'self-chosen'
  | 'exploratory'
  | 'unknown';

export type CommitmentLevel = 'exploring' | 'trying' | 'committed';

export interface CommitmentWizardInput {
  /** 承诺/目标的一句话表述（唯一必填） */
  title: string;
  /** 愿①：这是我想要的还是别人要求的（可空 = 不标记） */
  origin?: WizardOrigin;
  /** 愿②：从哪来、和什么有关（可空，自由文本） */
  whyText?: string;
  /** 愿③：愿意承担什么（可空，自由文本） */
  costText?: string;
  /** 愿④：承诺程度（默认 exploring 方向假设） */
  level: CommitmentLevel;
}

export interface WizardResult {
  goal: AnyObject;
  commitment: AnyObject | null;
}

export const COMMITMENT_LEVELS: { value: CommitmentLevel; label: string; hint: string; confirmLabel: string }[] = [
  { value: 'exploring', label: '方向假设', hint: '先放着看看，不构成承诺；只建一个方向假设。', confirmLabel: '记为方向假设' },
  { value: 'trying', label: '试着做', hint: '我愿意先试一段，可随时暂停或重新考虑。', confirmLabel: '开始试着做' },
  { value: 'committed', label: '阶段承诺', hint: '这一阶段我认真承担，并落到一个可执行目标。', confirmLabel: '形成阶段承诺' },
];

export function levelMeta(level: CommitmentLevel) {
  return COMMITMENT_LEVELS.find((l) => l.value === level) ?? COMMITMENT_LEVELS[0];
}

/** 愿②③ 可空自由文本 → goal.description（不新增字段） */
export function buildGoalDescription(input: Pick<CommitmentWizardInput, 'whyText' | 'costText'>): string {
  const parts: string[] = [];
  const why = (input.whyText ?? '').trim();
  const cost = (input.costText ?? '').trim();
  if (why) parts.push(`来源/相关：${why}`);
  if (cost) parts.push(`愿意承担：${cost}`);
  return parts.join('\n');
}

/** 纯函数：构造 goal 的落库输入（不含 id/时间戳，由 kernel.recordObject 补全） */
export function buildGoalRecord(input: CommitmentWizardInput): Record<string, unknown> {
  const title = input.title.trim();
  const rec: Record<string, unknown> = {
    type: 'goal',
    title,
    description: buildGoalDescription(input),
    // exploring 落方向假设；trying/committed 落进行中目标
    goal_status: input.level === 'exploring' ? 'exploring' : 'active',
    commitment_level: input.level,
  };
  if (input.origin) rec.goal_origin = input.origin;
  return rec;
}

/** 纯函数：构造 commitment 的落库输入；related_goal_id 在 goal 落库后注入（单一权威关联） */
export function buildCommitmentRecord(title: string, goalId: string): Record<string, unknown> {
  return {
    type: 'commitment',
    content: title.trim(),
    commitment_status: 'active',
    related_goal_id: goalId,
  };
}

/** 已消费的向导 token → 结果，保证同一向导重复提交幂等 */
const consumedTokens = new Map<string, WizardResult>();

/**
 * 落库：先建 goal，trying/committed 再建 commitment 并回填 related_goal_id（单值）。
 * 同一 token 的第二次调用直接返回首次结果，不再写库。
 */
export function createFromWizard(kernel: Kernel, rawInput: CommitmentWizardInput, token: string): WizardResult {
  const hit = consumedTokens.get(token);
  if (hit) return hit;

  const input: CommitmentWizardInput = { ...rawInput, title: rawInput.title.trim() };
  if (!input.title) throw new Error('阶段承诺内容为空，无法落下');

  const goal = kernel.recordObject(buildGoalRecord(input) as never);

  let commitment: AnyObject | null = null;
  if (input.level !== 'exploring') {
    commitment = kernel.recordObject(buildCommitmentRecord(input.title, goal.id) as never);
  }

  const result: WizardResult = { goal, commitment };
  consumedTokens.set(token, result);
  return result;
}

/** 反向派生：查询某 goal 当前有效的阶段承诺（单一权威关联的反向读法） */
export function findCommitmentByGoal(kernel: Kernel, goalId: string): AnyObject | null {
  const list = kernel
    .queryContext({ type: 'commitment', status: 'active' })
    .filter((c) => (c as Record<string, unknown>).related_goal_id === goalId);
  return list[0] ?? null;
}

/** 测试辅助：清空幂等表 */
export function __resetWizardTokens(): void {
  consumedTokens.clear();
}
