/**
 * 提醒状态层（C2-b）——把无状态的规则引擎结果，与"用户对每条提醒做过什么"结合。
 *
 * 设计纪律（M2C-C2-AUDIT §3）：
 * - 稳定键 = ruleId[:objectId]，不依赖标题/路径；无对象的模式类规则只用 ruleId。
 * - 四种处置：
 *     dismiss-this   本次忽略（仅 UI 内存，不落盘，重开后仍会出现）——本层不持久化；
 *     snoozed        稍后，snooze_until 到期后重新出现（默认 24h）；
 *     dismiss-object 该任务不再提示，直到对象发生"实质变化"（basis 签名变化）自动复位；
 *     dismiss-forever 永久关闭（可在设置里一键重置）。
 * - 拒绝不要求理由；所有处置都是用户治理决策，走内核统一持久桶，可擦除、可导出、可迁移。
 * - 对象被删除 → 对应状态条目 GC（幂等，重复执行安全）。
 * 本模块为纯函数，不直接触碰存储，便于单测。
 */
import type { Kernel } from '../kernel';
import type { RuleFinding } from './rule-engine';

export type ReminderDecisionKind = 'snoozed' | 'dismiss-object' | 'dismiss-forever';

/** 一条用户对提醒的处置记录 */
export interface ReminderDecision {
  /** 稳定键 ruleId 或 ruleId:objectId */
  key: string;
  rule_id: string;
  object_id: string | null;
  decision: ReminderDecisionKind;
  decided_at: string;
  /** snoozed 时的回看时间，其余为 null */
  snooze_until: string | null;
  /** 决策时刻对象的"实质状态签名"，用于 dismiss-object 的变化复位 */
  basis: string | null;
}

export type ReminderStateMap = Record<string, ReminderDecision>;

/** 默认"稍后"时长：24 小时 */
export const DEFAULT_SNOOZE_MS = 24 * 60 * 60 * 1000;

/** 稳定键 */
export function reminderKey(ruleId: string, objectId: string | null | undefined): string {
  return objectId ? `${ruleId}:${objectId}` : ruleId;
}

function asRec(o: unknown): Record<string, unknown> {
  return o as Record<string, unknown>;
}

/**
 * 计算对象当前"实质状态签名"。
 * - 对象不存在返回 '__missing__'（GC 信号）；
 * - 通用：updated_at + 各类状态字段 + 期限字段；
 * - 目标类规则额外纳入子行动数量与最近更新（新增第一步=实质变化，应让提醒复位）。
 */
export function computeBasis(kernel: Kernel, ruleId: string, objectId: string | null): string | null {
  if (!objectId) return null;
  const obj = kernel.readContext(objectId);
  if (!obj) return '__missing__';
  const rec = asRec(obj);
  const parts: Array<string | number> = [
    String(rec.updated_at ?? ''),
    String(rec.action_status ?? rec.goal_status ?? rec.commitment_status ?? rec.question_status ?? ''),
    String(rec.due_date ?? rec.deadline ?? ''),
  ];
  if (ruleId.startsWith('stale-goal') && rec.type === 'goal') {
    const children = kernel.queryContext({ type: 'action', status: 'active' })
      .filter((a) => asRec(a).parent_goal_id === objectId);
    const last = children.map((a) => a.updated_at).sort().pop() ?? '';
    parts.push(`children=${children.length}`, `last=${last}`);
  }
  return parts.join('|');
}

/** 生成/覆盖一条处置决策（纯函数，返回新 map） */
export function decideReminder(
  state: ReminderStateMap,
  kernel: Kernel,
  args: {
    ruleId: string;
    objectId?: string | null;
    decision: ReminderDecisionKind;
    now?: Date;
    snoozeMs?: number;
  },
): ReminderStateMap {
  const now = args.now ?? new Date();
  const objectId = args.objectId ?? null;
  const key = reminderKey(args.ruleId, objectId);
  const snoozeMs = args.snoozeMs ?? DEFAULT_SNOOZE_MS;
  const decision: ReminderDecision = {
    key,
    rule_id: args.ruleId,
    object_id: objectId,
    decision: args.decision,
    decided_at: now.toISOString(),
    snooze_until: args.decision === 'snoozed'
      ? new Date(now.getTime() + snoozeMs).toISOString()
      : null,
    basis: args.decision === 'dismiss-object'
      ? computeBasis(kernel, args.ruleId, objectId)
      : null,
  };
  return { ...state, [key]: decision };
}

export interface FilterResult {
  /** 当前应当展示的提醒 */
  visible: RuleFinding[];
  /** 应当被清理的状态键（snooze 到期 / 对象删除 / 实质变化复位） */
  prunedKeys: string[];
}

/**
 * 用处置状态过滤规则结果；同时返回需要 GC/复位的键。
 * 纯函数：不改入参 state，由调用方按 prunedKeys 落盘清理。
 */
export function applyReminderState(
  findings: RuleFinding[],
  state: ReminderStateMap,
  kernel: Kernel,
  now: Date = new Date(),
): FilterResult {
  const visible: RuleFinding[] = [];
  const pruned = new Set<string>();

  for (const f of findings) {
    const objectId = f.relatedObjectIds[0] ?? null;
    const key = reminderKey(f.ruleId, objectId);
    const d = state[key];
    if (!d) { visible.push(f); continue; }

    if (d.decision === 'dismiss-forever') continue; // 永久隐藏

    if (d.decision === 'snoozed') {
      if (d.snooze_until && new Date(d.snooze_until).getTime() > now.getTime()) {
        continue; // 仍在稍后窗口内
      }
      pruned.add(key); // 稍后到期 → 重新出现并清掉旧决策
      visible.push(f);
      continue;
    }

    if (d.decision === 'dismiss-object') {
      const basisNow = computeBasis(kernel, f.ruleId, objectId);
      if (basisNow === '__missing__') { pruned.add(key); continue; } // 对象已删，GC
      if (d.basis != null && basisNow !== d.basis) {
        pruned.add(key); // 实质变化 → 复位，重新出现
        visible.push(f);
        continue;
      }
      continue; // 无实质变化，保持隐藏
    }

    visible.push(f);
  }

  // 全局 GC：状态条目指向的对象已不存在（即使本轮没有对应 finding）
  for (const [key, d] of Object.entries(state)) {
    if (d.object_id && !kernel.readContext(d.object_id)) pruned.add(key);
  }

  return { visible, prunedKeys: Array.from(pruned) };
}
