// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage），本机排期覆盖层。
// 边界：行动本身仍由内核对象持有；这里只存“我打算什么时候做、实际做了多久”的
// 日历排期与计时，不复制行动正文、不建第二套业务台账。换设备时要重新排期。

/**
 * action-schedule — T1 时间规划的本机排期层。
 *
 * 为什么不进 kernel schema：行动对象已经是权威来源，T1 加的是“打算何时做 /
 * 实际花了多久”这层个人日历覆盖；它不改变行动语义，也不参与完成判定。
 * 因此保持在 renderer 的 device 偏好存储里，键与值都只在本机使用。
 *
 * 可信度纪律（T1 复验退回后收紧）：
 * - 写不进去就如实报错，不假装保存成功（`ScheduleResult` 带 `ERR_SCHEDULE_STORAGE`）。
 * - 已结算的排期不能被普通编辑或“移除排期”抹掉；要改只能走显式修正，并留下修正记录。
 * - 进行中的排期不能静默删除计时；只能显式归档（归档保留完整记录）。
 * - 归档记录只追加，不删除；审计与周复盘都还能读回。
 */

export const ACTION_SCHEDULE_KEY = 'gp:action-schedule-v1';
/** 新写入用 v2（多出 archive / corrections）；读取兼容 v1。 */
export const ACTION_SCHEDULE_SCHEMA = 'gp-action-schedule-v2';
const LEGACY_SCHEMA_V1 = 'gp-action-schedule-v1';
/** 经验召回里显式采纳的参考耗时：只在本机作下次排期默认值，不写行动、不写排期。 */
export const ESTIMATE_HINT_KEY = 'gp:action-estimate-hint-v1';
/**
 * 排期粒度下限（分钟）。真实耗时低于它时，**排期按这个下限安排，历史实际值不改**：
 * 界面必须同时显示「上次实际用了 3 分钟，按最短 5 分钟安排」，不能把 3 分钟改写成 5 分钟。
 */
export const MIN_ESTIMATED_MINUTES = 5;

export interface PlanCorrection {
  at: string;
  reason: string;
  before: { planned_start: string; estimated_minutes: number; actual_minutes: number | null };
  after: { planned_start: string; estimated_minutes: number; actual_minutes: number | null };
}

export interface ActionPlan {
  action_id: string;
  planned_start: string;
  planned_end: string;
  estimated_minutes: number;
  started_at: string | null;
  completed_at: string | null;
  actual_minutes: number | null;
  updated_at: string;
  /** 显式修正历史（只追加）。普通编辑不会写这里。 */
  corrections?: PlanCorrection[];
}

export interface ArchivedPlan {
  plan: ActionPlan;
  archived_at: string;
  reason: string;
}

interface ScheduleFile {
  schema: string;
  plans: Record<string, ActionPlan>;
  archive?: ArchivedPlan[];
}

export type ScheduleResult =
  | { ok: true; plan: ActionPlan }
  | { ok: false; code: string; message: string };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const SCHEDULE_MESSAGES = {
  storage: '本机保存失败，排期没有写入。请检查浏览器存储空间或隐私模式后重试。',
  settled: '这条排期已经结算过实际用时，不能直接改期或移除。要修正请走「修正记录」。',
  running: '这条排期正在计时，直接移除会丢掉已经记下的时间。要整理请用「归档这条排期」。',
  missing: '这条排期已经不在了，刷新后再试。',
  reason: '请写一句修正原因，方便以后回看时知道为什么改。',
} as const;

function fail(code: string, message: string): ScheduleResult {
  return { ok: false, code, message };
}

function isPlan(value: unknown): value is ActionPlan {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return typeof p.action_id === 'string'
    && typeof p.planned_start === 'string'
    && Number.isFinite(Date.parse(p.planned_start))
    && typeof p.planned_end === 'string'
    && Number.isFinite(Date.parse(p.planned_end))
    && typeof p.estimated_minutes === 'number'
    && Number.isFinite(p.estimated_minutes);
}

interface ScheduleSnapshot {
  plans: Record<string, ActionPlan>;
  archive: ArchivedPlan[];
}

/** 读取全量排期；坏数据只丢坏条目，绝不让今日页整页失败。v1 存档自动按 v2 口径读。 */
function readSnapshot(): ScheduleSnapshot {
  if (typeof localStorage === 'undefined') return { plans: {}, archive: [] };
  try {
    const raw = localStorage.getItem(ACTION_SCHEDULE_KEY);
    if (!raw) return { plans: {}, archive: [] };
    const parsed = JSON.parse(raw) as Partial<ScheduleFile>;
    const schemaOk = parsed?.schema === ACTION_SCHEDULE_SCHEMA || parsed?.schema === LEGACY_SCHEMA_V1;
    if (!schemaOk || !parsed.plans || typeof parsed.plans !== 'object') return { plans: {}, archive: [] };
    const plans: Record<string, ActionPlan> = {};
    for (const [id, plan] of Object.entries(parsed.plans)) {
      if (isPlan(plan) && plan.action_id === id) plans[id] = plan;
    }
    const archive: ArchivedPlan[] = [];
    for (const entry of Array.isArray(parsed.archive) ? parsed.archive : []) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Partial<ArchivedPlan>;
      if (!isPlan(e.plan)) continue;
      archive.push({ plan: e.plan, archived_at: String(e.archived_at ?? ''), reason: String(e.reason ?? '') });
    }
    return { plans, archive };
  } catch {
    return { plans: {}, archive: [] };
  }
}

/** 写入成功才派发变更事件；失败返回 false，调用方必须如实提示。 */
function persist(next: ScheduleSnapshot): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    localStorage.setItem(ACTION_SCHEDULE_KEY, JSON.stringify({
      schema: ACTION_SCHEDULE_SCHEMA,
      plans: next.plans,
      archive: next.archive,
    } satisfies ScheduleFile));
  } catch {
    return false;
  }
  window.dispatchEvent(new CustomEvent('gp:action-schedule-changed'));
  return true;
}

export function loadActionPlans(): Record<string, ActionPlan> {
  return readSnapshot().plans;
}

export function loadArchivedPlans(): ArchivedPlan[] {
  return readSnapshot().archive;
}

export function getActionPlan(actionId: string): ActionPlan | null {
  return readSnapshot().plans[actionId] ?? null;
}

export function isSettledPlan(plan: ActionPlan | null | undefined): boolean {
  return !!plan && (plan.completed_at != null || plan.actual_minutes != null);
}

export function isRunningPlan(plan: ActionPlan | null | undefined): boolean {
  return !!plan && plan.started_at != null && plan.completed_at == null;
}

function normalize(plan: ActionPlan): ActionPlan {
  const minutes = Math.max(MIN_ESTIMATED_MINUTES, Math.round(plan.estimated_minutes));
  const start = Date.parse(plan.planned_start);
  return {
    ...plan,
    estimated_minutes: minutes,
    planned_end: new Date(start + minutes * MINUTE).toISOString(),
    updated_at: new Date().toISOString(),
  };
}

function writePlan(plan: ActionPlan): ScheduleResult {
  const snap = readSnapshot();
  const next = normalize(plan);
  snap.plans[next.action_id] = next;
  if (!persist(snap)) return fail('ERR_SCHEDULE_STORAGE', SCHEDULE_MESSAGES.storage);
  return { ok: true, plan: next };
}

/** 新建/改写排期（保留已经开始的计时，不把“重排”当成“重新开始”）。 */
export function scheduleAction(actionId: string, startISO: string, minutes: number): ScheduleResult {
  if (!Number.isFinite(Date.parse(startISO))) return fail('ERR_BAD_START', '开始时间不合法，请重新选择。');
  const prev = getActionPlan(actionId);
  if (isSettledPlan(prev)) return fail('ERR_PLAN_SETTLED', SCHEDULE_MESSAGES.settled);
  return writePlan({
    action_id: actionId,
    planned_start: startISO,
    planned_end: new Date(Date.parse(startISO) + Math.max(MIN_ESTIMATED_MINUTES, Math.round(minutes)) * MINUTE).toISOString(),
    estimated_minutes: Math.max(MIN_ESTIMATED_MINUTES, Math.round(minutes)),
    started_at: prev?.started_at ?? null,
    completed_at: prev?.completed_at ?? null,
    actual_minutes: prev?.actual_minutes ?? null,
    updated_at: new Date().toISOString(),
    corrections: prev?.corrections,
  });
}

/** 拖动改期：只改开始，保留计时状态；已结算的排期拒绝直接改期。 */
export function moveActionPlan(actionId: string, startISO: string): ScheduleResult {
  const prev = getActionPlan(actionId);
  if (!prev) return fail('ERR_PLAN_MISSING', SCHEDULE_MESSAGES.missing);
  if (isSettledPlan(prev)) return fail('ERR_PLAN_SETTLED', SCHEDULE_MESSAGES.settled);
  if (!Number.isFinite(Date.parse(startISO))) return fail('ERR_BAD_START', '开始时间不合法，请重新选择。');
  return writePlan({ ...prev, planned_start: startISO });
}

/** 移除未结算、未计时的排期。已结算/计时中必须走修正或归档。 */
export function removeActionPlan(actionId: string): ScheduleResult {
  const snap = readSnapshot();
  const prev = snap.plans[actionId];
  if (!prev) return fail('ERR_PLAN_MISSING', SCHEDULE_MESSAGES.missing);
  if (isSettledPlan(prev)) return fail('ERR_PLAN_SETTLED', SCHEDULE_MESSAGES.settled);
  if (isRunningPlan(prev)) return fail('ERR_PLAN_RUNNING', SCHEDULE_MESSAGES.running);
  delete snap.plans[actionId];
  if (!persist(snap)) return fail('ERR_SCHEDULE_STORAGE', SCHEDULE_MESSAGES.storage);
  return { ok: true, plan: prev };
}

/** 显式归档：把这条排期（含已计时/已结算数据）移到只追加的归档里，不删除任何数字。 */
export function archiveActionPlan(actionId: string, reason: string): ScheduleResult {
  const text = String(reason ?? '').trim();
  if (!text) return fail('ERR_CORRECTION_REASON', SCHEDULE_MESSAGES.reason);
  const snap = readSnapshot();
  const prev = snap.plans[actionId];
  if (!prev) return fail('ERR_PLAN_MISSING', SCHEDULE_MESSAGES.missing);
  snap.archive = [...snap.archive, { plan: prev, archived_at: new Date().toISOString(), reason: text }];
  delete snap.plans[actionId];
  if (!persist(snap)) return fail('ERR_SCHEDULE_STORAGE', SCHEDULE_MESSAGES.storage);
  return { ok: true, plan: prev };
}

/**
 * 显式修正（只对已结算排期开放）：改计划时间/预计时长/实际时长都必须写原因，
 * 修正前后值一起留痕；普通编辑与移除排期都碰不到这条路径。
 */
export function correctSettledPlan(
  actionId: string,
  patch: { planned_start?: string; estimated_minutes?: number; actual_minutes?: number | null },
  reason: string,
): ScheduleResult {
  const text = String(reason ?? '').trim();
  if (!text) return fail('ERR_CORRECTION_REASON', SCHEDULE_MESSAGES.reason);
  const prev = getActionPlan(actionId);
  if (!prev) return fail('ERR_PLAN_MISSING', SCHEDULE_MESSAGES.missing);
  if (!isSettledPlan(prev)) return fail('ERR_NOT_SETTLED', '这条排期还没结算，直接改计划时间即可。');
  const nextStart = patch.planned_start ?? prev.planned_start;
  if (!Number.isFinite(Date.parse(nextStart))) return fail('ERR_BAD_START', '开始时间不合法，请重新选择。');
  const nextMinutes = patch.estimated_minutes != null ? Math.max(MIN_ESTIMATED_MINUTES, Math.round(patch.estimated_minutes)) : prev.estimated_minutes;
  const nextActual = patch.actual_minutes !== undefined
    ? (patch.actual_minutes == null ? null : Math.max(0, Math.min(24 * 60, Math.round(patch.actual_minutes))))
    : prev.actual_minutes;
  const correction: PlanCorrection = {
    at: new Date().toISOString(),
    reason: text,
    before: { planned_start: prev.planned_start, estimated_minutes: prev.estimated_minutes, actual_minutes: prev.actual_minutes },
    after: { planned_start: nextStart, estimated_minutes: nextMinutes, actual_minutes: nextActual },
  };
  return writePlan({
    ...prev,
    planned_start: nextStart,
    estimated_minutes: nextMinutes,
    actual_minutes: nextActual,
    corrections: [...(prev.corrections ?? []), correction],
  });
}

/** 开始计时：只记录第一次开始；重复点击不重置，避免误点把实际用时洗掉。 */
export function startActionTiming(actionId: string, at: number | string = Date.now()): ScheduleResult {
  const prev = getActionPlan(actionId);
  if (!prev) return fail('ERR_PLAN_MISSING', SCHEDULE_MESSAGES.missing);
  if (isSettledPlan(prev)) return fail('ERR_PLAN_SETTLED', SCHEDULE_MESSAGES.settled);
  if (prev.started_at) return { ok: true, plan: prev };
  return writePlan({ ...prev, started_at: new Date(at).toISOString() });
}

/** 完成时结算实际用时；完成提交成功后才调用。 */
export function finishActionTiming(actionId: string, at: number | string = Date.now()): ScheduleResult {
  const prev = getActionPlan(actionId);
  if (!prev) return fail('ERR_PLAN_MISSING', SCHEDULE_MESSAGES.missing);
  if (prev.completed_at) return { ok: true, plan: prev };
  const end = Date.parse(new Date(at).toISOString());
  // 没点过“开始”就不编造实际用时；只记完成，避免把计划与实际的差额算成真实耗时
  if (!prev.started_at) {
    return writePlan({ ...prev, completed_at: new Date(at).toISOString(), actual_minutes: null });
  }
  const started = Date.parse(prev.started_at);
  const elapsed = Number.isFinite(started) && Number.isFinite(end) ? Math.round((end - started) / MINUTE) : 0;
  // 实际完成通常不足一分钟；记 0 会让「计划 vs 实际」看起来没做事，最低记 1 分钟。
  const actual = Math.max(1, Math.min(24 * 60, elapsed));
  return writePlan({ ...prev, completed_at: new Date(at).toISOString(), actual_minutes: actual });
}

/** 从自由文本的预计耗时里取出分钟数（`20 分钟` / `1.5 小时` / `90min`）；取不出时给一个可改的默认值。 */
export function parseEstimatedMinutes(text: string | null | undefined, fallback = 30): number {
  const raw = String(text ?? '').trim();
  if (!raw) return fallback;
  const match = raw.match(/(\d+(?:\.\d+)?)\s*(小时|钟头|h|hr|hours?|分钟|分|min|minutes?)/i);
  if (!match) return fallback;
  const n = Number(match[1]);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const unit = match[2].toLowerCase();
  return Math.max(MIN_ESTIMATED_MINUTES, Math.round(/小时|钟头|h|hr|hour/.test(unit) ? n * 60 : n));
}

export function formatMinutes(minutes: number | null | undefined): string {
  if (minutes == null || !Number.isFinite(minutes)) return '—';
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h} 小时 ${rest} 分钟` : `${h} 小时`;
}

export function localDateKey(value: string | number | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function startOfLocalDay(value: string | number | Date): Date {
  const d = value instanceof Date ? new Date(value) : new Date(value);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

export function addLocalDays(value: Date, days: number): Date {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate() + days, value.getHours(), value.getMinutes(), 0, 0);
}

/** 排期是否与某一天的时间窗有交集（跨午夜排期因此能在两天都画出来）。 */
export function planOverlapsWindow(plan: ActionPlan, windowStart: number, windowEnd: number): boolean {
  const start = Date.parse(plan.planned_start);
  const end = Date.parse(plan.planned_end);
  return start < windowEnd && windowStart < end;
}

export interface TimeReference {
  action_id: string;
  planned_minutes: number;
  actual_minutes: number;
  delta_minutes: number;
}

/** 某条行动的真实结算耗时（没有就返回 null，绝不编造）。 */
export function timeReferenceFor(actionId: string): TimeReference | null {
  if (!actionId) return null;
  const plan = getActionPlan(actionId);
  if (!plan || plan.actual_minutes == null) return null;
  return {
    action_id: actionId,
    planned_minutes: plan.estimated_minutes,
    actual_minutes: plan.actual_minutes,
    delta_minutes: plan.actual_minutes - plan.estimated_minutes,
  };
}

/** 「下次排期默认时长」的完整记录（含派生来源，擦除时据此判断是否失效）。 */
export interface EstimateHint {
  minutes: number;
  /** 这条默认值是从哪条行动的实际耗时派生的；用户手动改过则为 null。 */
  source_action_id: string | null;
  /** 派生时那条行动的真实实际耗时（未取整），用于「实际 3 分钟 → 按 5 分钟安排」的说明。 */
  source_actual_minutes?: number | null;
  at: string;
}

interface HintFile {
  schema: string;
  hints: Record<string, EstimateHint>;
}

const HINT_EVENT = 'gp:action-estimate-hint-changed';

function readHints(): Record<string, EstimateHint> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(ESTIMATE_HINT_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<HintFile>;
    if (!parsed?.hints || typeof parsed.hints !== 'object') return {};
    const hints: Record<string, EstimateHint> = {};
    for (const [id, value] of Object.entries(parsed.hints)) {
      if (!value || typeof value !== 'object') continue;
      const h = value as Partial<EstimateHint>;
      const minutes = Number(h.minutes);
      if (!Number.isFinite(minutes) || minutes <= 0) continue;
      hints[id] = {
        minutes: Math.round(minutes),
        source_action_id: typeof h.source_action_id === 'string' && h.source_action_id ? h.source_action_id : null,
        source_actual_minutes: Number.isFinite(Number(h.source_actual_minutes)) ? Number(h.source_actual_minutes) : null,
        at: String(h.at ?? ''),
      };
    }
    return hints;
  } catch {
    return {};
  }
}

/** 写入成功才派发提示变更事件；失败返回 false，调用方必须如实提示。 */
function writeHints(hints: Record<string, EstimateHint>): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    localStorage.setItem(ESTIMATE_HINT_KEY, JSON.stringify({ schema: 'gp-action-estimate-hint-v1', hints } satisfies HintFile));
  } catch {
    return false;
  }
  window.dispatchEvent(new CustomEvent(HINT_EVENT));
  return true;
}

/** 记录一条“下次排期默认时长”的参考（来自经验召回的显式采纳）；只在本机。 */
export function setEstimateHint(
  actionId: string,
  minutes: number,
  sourceActionId: string | null,
  /** 派生来源的真实实际耗时（可选）：保留原值，便于界面说清「实际 3 分钟，按最短 5 分钟排」。 */
  sourceActualMinutes: number | null = null,
): boolean {
  const hints = readHints();
  hints[actionId] = {
    minutes: Math.max(MIN_ESTIMATED_MINUTES, Math.round(minutes)),
    source_action_id: sourceActionId,
    source_actual_minutes: Number.isFinite(sourceActualMinutes as number) ? sourceActualMinutes : null,
    at: new Date().toISOString(),
  };
  return writeHints(hints);
}

export function getEstimateHint(actionId: string): number | null {
  return readHints()[actionId]?.minutes ?? null;
}

/** 读取完整记录（含派生来源）；界面用它显示“来自哪条行动的采纳”。 */
export function getEstimateHintEntry(actionId: string): EstimateHint | null {
  return readHints()[actionId] ?? null;
}

/**
 * 擦除收敛：清掉与某条已擦除行动相关的本机默认时长。
 *
 * 两类都清：
 * 1. 这条行动**自己**的默认值（hints[actionId]）；
 * 2. 由它的实际耗时**派生**出来的默认值（source_action_id === actionId）。
 *
 * 只清“参考性质”的默认值——它只在没有排期时作为编辑器默认，从不改写已保存的排期，
 * 所以清掉不会动到用户已经独立保存的计划。返回清掉的条数；写失败返回 -1。
 */
export function purgeEstimateHints(actionId: string): number {
  if (!actionId) return 0;
  const hints = readHints();
  let removed = 0;
  for (const [id, hint] of Object.entries(hints)) {
    if (id === actionId || hint.source_action_id === actionId) {
      delete hints[id];
      removed += 1;
    }
  }
  if (!removed) return 0;
  return writeHints(hints) ? removed : -1;
}

/** 擦除收敛的结果：写失败时必须如实回报，不能假装清理成功。 */
export interface SchedulePurgeResult {
  ok: boolean;
  removed_plans: number;
  removed_archived: number;
}

/**
 * 擦除收敛：把某条已擦除行动的排期与归档排期从本机覆盖层移除。
 *
 * 只按**行动 ID 精确匹配**，不看当前视图是否加载、是否被过滤/分页：
 * 因此不会因为页面没打开就漏删，也不会因为别的行动暂时读不到就误删。
 * 无关行动、无关排期一律不动；普通完成/暂停/归档不会调用这里。
 */
export function purgeActionSchedule(actionId: string): SchedulePurgeResult {
  if (!actionId) return { ok: true, removed_plans: 0, removed_archived: 0 };
  const snap = readSnapshot();
  const hasPlan = Object.prototype.hasOwnProperty.call(snap.plans, actionId);
  const archived = snap.archive.filter((entry) => entry.plan.action_id === actionId).length;
  if (!hasPlan && !archived) return { ok: true, removed_plans: 0, removed_archived: 0 };
  const plans: Record<string, ActionPlan> = {};
  for (const [id, plan] of Object.entries(snap.plans)) {
    if (id !== actionId) plans[id] = plan;
  }
  const archive = snap.archive.filter((entry) => entry.plan.action_id !== actionId);
  if (!persist({ plans, archive })) return { ok: false, removed_plans: 0, removed_archived: 0 };
  return { ok: true, removed_plans: hasPlan ? 1 : 0, removed_archived: archived };
}

export interface PreparedAction {
  id: string;
  title: string;
  estimated_cost: string | null;
  action_status: string;
  due_date: string | null;
  completed_at: string | null;
  parent_goal_id: string | null;
}

export interface TimePlanReview {
  planned_count: number;
  completed_count: number;
  untimed_count: number;
  planned_minutes: number;
  actual_minutes: number;
  average_delta: number | null;
  lines: string[];
}

/** 本周计划 vs 实际（只统计已结算的行动；没开始过的不编造实际值）。 */
export function buildTimePlanReview(actions: PreparedAction[], now = new Date()): TimePlanReview {
  const plans = loadActionPlans();
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  const weekEnd = addLocalDays(weekStart, 7);
  const byId = new Map(actions.map((a) => [a.id, a]));
  const lines: string[] = [];
  let plannedCount = 0;
  let completedCount = 0;
  let untimedCount = 0;
  let plannedMinutes = 0;
  let actualMinutes = 0;
  let deltaSum = 0;
  let deltaCount = 0;
  for (const plan of Object.values(plans)) {
    const start = new Date(plan.planned_start);
    if (start < weekStart || start >= weekEnd) continue;
    const action = byId.get(plan.action_id);
    // 行动被取消/擦除后不再计入，避免幽灵条目污染周复盘
    if (!action || action.action_status === 'cancelled') continue;
    plannedCount += 1;
    plannedMinutes += plan.estimated_minutes;
    if (plan.actual_minutes != null) {
      completedCount += 1;
      actualMinutes += plan.actual_minutes;
      deltaSum += plan.actual_minutes - plan.estimated_minutes;
      deltaCount += 1;
      lines.push(`「${action.title || '未命名行动'}」计划 ${formatMinutes(plan.estimated_minutes)}，实际 ${formatMinutes(plan.actual_minutes)}`);
    } else if (plan.completed_at || action.action_status === 'done') {
      untimedCount += 1;
    }
  }
  return {
    planned_count: plannedCount,
    completed_count: completedCount,
    untimed_count: untimedCount,
    planned_minutes: plannedMinutes,
    actual_minutes: actualMinutes,
    average_delta: deltaCount ? Math.round(deltaSum / deltaCount) : null,
    lines: lines.slice(0, 6),
  };
}

export const DAY_MS = 24 * HOUR;
