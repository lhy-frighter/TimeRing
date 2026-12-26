/**
 * W2 时之环回流 · 行动回看纯读模型。
 *
 * 只读既有对象与引用，不新增对象类型、不新增 IPC：
 *   Action     —— action_status / completed_at / completion_mode
 *   Reflection —— action_ref_id 归属；completion-note|brief = 完成说明，full-reflection = 个人判断
 *
 * 与 QuestionBranch.reviewOf 同一口径：完成说明只取完成时记录的那条
 * （completion-note / brief），个人判断取最新一条 full-reflection；
 * 直接完成（无任何复盘）只显示完成事实。
 */

export type BackflowRecord = Record<string, unknown>;

export interface ActionBackflow {
  /** 实际发生了什么：完成时记录的说明（completion-note / brief） */
  resultNote: string;
  /** 自己留下了什么判断：最新一条 full-reflection 正文 */
  judgment: string;
  /** 是否存在完成说明记录（direct 完成没有） */
  hasResultRecord: boolean;
  /** 是否存在个人判断记录 */
  hasJudgmentRecord: boolean;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function isResultReflection(record: BackflowRecord): boolean {
  return record.reflection_kind === 'completion-note' || record.reflection_source === 'brief';
}

function contentOf(record: BackflowRecord): string {
  return asString(record.content).trim();
}

/**
 * P7/R5：按源记录的**权威时间**排序，时间相同用**稳定 ID** 决胜。
 * 这样同一批复盘以任意顺序送入读模型，回看结果都一致（顺序无关）。
 * 权威时间取 created_at（ISO 串可直接字典序比较）；缺失排最前；ID 用字典序决胜。
 */
export function orderByAuthority(records: readonly BackflowRecord[]): BackflowRecord[] {
  return (records ?? []).slice().sort((a, b) => {
    const ta = asString(a?.created_at);
    const tb = asString(b?.created_at);
    if (ta !== tb) return ta < tb ? -1 : 1;
    const ia = asString(a?.id);
    const ib = asString(b?.id);
    if (ia !== ib) return ia < ib ? -1 : 1;
    return 0;
  });
}

export function buildActionBackflow(
  action: BackflowRecord | null | undefined,
  reflections: readonly BackflowRecord[],
): ActionBackflow {
  const actionId = asString(action?.id);
  const own = actionId
    ? orderByAuthority((reflections ?? []).filter((r) => r && asString(r.action_ref_id) === actionId))
    : [];
  // resultNotes / judgments 均按权威时间升序 + ID 决胜；结果与判断分列。
  const resultNotes = own.filter(isResultReflection).map(contentOf).filter(Boolean);
  const judgments = own.filter((r) => !isResultReflection(r)).map(contentOf).filter(Boolean);
  return {
    resultNote: resultNotes[0] ?? '',
    judgment: judgments.length > 0 ? judgments[judgments.length - 1] : '',
    hasResultRecord: resultNotes.length > 0,
    hasJudgmentRecord: judgments.length > 0,
  };
}

/** 同名行动按实际 ID 区分：列表里显示短后缀，详情里给完整 ID。 */
export function sameNameSuffix(id: string): string {
  const value = String(id ?? '');
  return value.length > 6 ? `…${value.slice(-6)}` : value;
}

export function completionStateLabel(action: BackflowRecord | null | undefined): string {
  const status = asString(action?.action_status);
  if (status === 'done') return '已完成';
  if (status === 'cancelled') return '已取消';
  return '待完成';
}

export function completionModeLabel(action: BackflowRecord | null | undefined): string {
  const mode = asString(action?.completion_mode);
  if (mode === 'direct') return '直接完成';
  if (mode === 'brief') return '完成时留了说明';
  if (mode === 'with_reflection') return '完成时写了复盘';
  return '尚未完成';
}

export function completedAtLabel(action: BackflowRecord | null | undefined): string {
  return asString(action?.completed_at);
}
