/**
 * goal-resolution — 方向假设（exploring goal）"结束探索"的三级纯逻辑与落库。
 *
 * 与 completion-flow（行动完成）同构，但语义是"一次方向假设探索的收尾"：
 *  - L0 直接结束：一键把假设置为完成，不要求写任何东西（保留"不解释"权）；
 *  - L1 留一句：写一句"这次探索让我知道了什么"→ 一条简短 reflection，假设置完成；
 *  - L2 探索复盘：用户先判断假设结论（证实/证伪/仍不确定，AI 不预选），
 *      可选填 学到什么/意外/另一种解释 → reflection；AI 梳理只在 UI 层另产认识候选。
 *
 * 纪律：
 *  - 用户先判断，结论三选不被 AI 锚定；全部可空，零评分、零催促、拒绝不要理由；
 *  - 不新增 Schema 字段：复盘内容汇编进 reflection.content；
 *  - 只有点最终"结束"才落库，Esc/再想想/点遮罩 = 中途退出，无任何脏写入；
 *  - 认识（insight）候选不在本服务自动生成，由 insight-assist 走确认门 proposeChange。
 */
import type { Kernel } from '@growth-partner/kernel';

export type GoalResolutionLevel = 0 | 1 | 2;

/** 假设结论（人话）：被证实 / 被证伪 / 仍不确定 */
export type GoalVerdict = 'confirmed' | 'disproved' | 'unclear';

export const GOAL_VERDICTS: { id: GoalVerdict; label: string; hint: string }[] = [
  { id: 'confirmed', label: '被证实', hint: '探索支持这个方向，假设成立' },
  { id: 'disproved', label: '被证伪', hint: '探索说明这个方向不适合，安心放下' },
  { id: 'unclear', label: '仍不确定', hint: '证据还不够，转入继续观察/重新考虑' },
];

/** 结论 → 目标状态机：证实=completed / 证伪=released / 不确定=revised */
const VERDICT_TO_STATUS: Record<GoalVerdict, 'completed' | 'released' | 'revised'> = {
  confirmed: 'completed',
  disproved: 'released',
  unclear: 'revised',
};

export interface GoalResolutionRequest {
  goalId: string;
  level: GoalResolutionLevel;
  /** L1/L2：这次探索让我知道了什么（可空） */
  learned?: string;
  /** L2：假设结论；空 = 不判断，按 completed 平静结束 */
  verdict?: GoalVerdict | '';
  /** L2 可选：意外 */
  surprise?: string;
  /** L2 可选：另一种解释 */
  alternative?: string;
}

export interface GoalResolutionOutcome {
  goalId: string;
  level: GoalResolutionLevel;
  /** 最终落到的目标状态 */
  status: 'completed' | 'released' | 'revised';
  reflectionId: string | null;
}

/** 把探索复盘文本汇编成 reflection.content（纯函数）。全空返回空串。 */
export function buildGoalReflectionContent(
  learned: string | undefined,
  surprise: string | undefined,
  alternative: string | undefined,
): string {
  const parts: [string, string | undefined][] = [
    ['这次探索让我知道', learned],
    ['意外', surprise],
    ['另一种解释', alternative],
  ];
  return parts
    .map(([label, v]) => {
      const t = (v ?? '').trim();
      return t ? `【${label}】${t}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

/** 结束一次方向假设探索（三级统一入口）。中途退出不调用本函数即无写入。 */
export function finishGoalExploration(kernel: Kernel, req: GoalResolutionRequest): GoalResolutionOutcome {
  // 状态：L0/L1 与"未选结论"都平静置 completed；L2 选了结论按结论映射
  const status: GoalResolutionOutcome['status'] =
    req.level === 2 && req.verdict ? VERDICT_TO_STATUS[req.verdict] : 'completed';

  kernel.transitionTypeStatus(req.goalId, status);

  let reflectionId: string | null = null;
  if (req.level >= 1) {
    const content = buildGoalReflectionContent(
      req.learned,
      req.level === 2 ? req.surprise : undefined,
      req.level === 2 ? req.alternative : undefined,
    );
    if (content) {
      const r = kernel.recordObject({
        type: 'reflection',
        content,
        trigger_event_ids: [req.goalId],
      } as never);
      reflectionId = r.id;
    }
  }

  return { goalId: req.goalId, level: req.level, status, reflectionId };
}
