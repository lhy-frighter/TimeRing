/**
 * 知行校准回路 · 差距分类器（无分数版）——0007。
 *
 * 上位：产品宪法第 17 条（知行相互校准）、HUMAN-KERNEL-SPEC §十五。
 * 铁律：
 *   - 差距是"理解处境与调整行动的线索"，不是道德评价，也不是人格证据——系统内禁止出现任何"知行一致度"分数或仪表盘；
 *   - 差距原因由用户自选，AI 至多给候选并标注"AI 联想"；"这次不解释"永远可选（不被分析权，宪法第 9 条）；
 *   - 每类原因对应一种系统回应（帮助下一步），不得转译为人格结论（宪法第 11 条）。
 */

export interface GapReasonOption {
  id: string;
  label: string;
  /** 系统回应：面向下一步，不面向评价人 */
  response: string;
}

/** 知行差距十分类（0007 §六；顺序即 UI 展示顺序） */
export const GAP_REASONS: readonly GapReasonOption[] = [
  { id: 'knowledge-gap', label: '认识不足', response: '补充一点信息，或者做一次更小的实验' },
  { id: 'not-own-goal', label: '目标不是自己的', response: '它可以被拒绝或重新命名——别人的期待不欠一个完成' },
  { id: 'value-conflict', label: '几件在意的事在冲突', response: '先看见取舍本身；怎么选由你决定' },
  { id: 'vague-action', label: '行动太模糊', response: '把它落成有时间、地点、情境的一句话' },
  { id: 'capability-gap', label: '还缺一点能力', response: '需要的是练习和脚手架，不是催促' },
  { id: 'resource-gap', label: '时间/钱/支持不够', response: '把规模调小，或找能分担的人' },
  { id: 'body-mind-resistance', label: '情绪或身体暂时不允许', response: '缩小一步、休息，或寻求帮助——状态是处境，不是缺陷' },
  { id: 'structural-constraint', label: '现实结构在挡路', response: '记录这个限制；它不该被解释成"不够努力"（宪法第 11 条）' },
  { id: 'hypothesis-disconfirmed', label: '做了之后发现方向不适合', response: '这是有效信息——修正方向，而不是强迫坚持' },
  { id: 'reprioritized', label: '主动改变了优先级', response: '暂缓和结束都是合法选择' },
] as const;

/** "省"的六种出口（0007 §二：复盘允许的五种结果 + 暂缓） */
export const NEXT_RESOLUTIONS: readonly { id: string; label: string }[] = [
  { id: 'continue', label: '继续行动' },
  { id: 'adjust-method', label: '改变行动方法' },
  { id: 'revise-goal', label: '修正目标' },
  { id: 'revise-understanding', label: '修正对自己的认识' },
  { id: 'pause', label: '暂缓' },
  { id: 'release', label: '放下' },
] as const;

export function getGapLabel(id: string | null | undefined): string | null {
  if (!id) return null;
  return GAP_REASONS.find((r) => r.id === id)?.label ?? null;
}

export function getGapResponse(id: string | null | undefined): string | null {
  if (!id) return null;
  return GAP_REASONS.find((r) => r.id === id)?.response ?? null;
}

export function getNextResolutionLabel(id: string | null | undefined): string | null {
  if (!id) return null;
  return NEXT_RESOLUTIONS.find((r) => r.id === id)?.label ?? null;
}

export function isValidGapReason(id: string): boolean {
  return GAP_REASONS.some((r) => r.id === id);
}

export function isValidNextResolution(id: string): boolean {
  return NEXT_RESOLUTIONS.some((r) => r.id === id);
}
