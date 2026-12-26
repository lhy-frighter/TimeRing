/**
 * TimeRing MCP · 渲染端共享清单与「今天」载荷组装。
 *
 * 边界：
 *  - 共享是**会话级**的：重启默认关闭，临时授权在选择时清空（见 main.tsx 的
 *    `resetMcpSharingSession()`）。主进程的 enabled 也从不落盘。
 *  - 只组装「今天」的、用户逐条勾选的排期；标题用用户写的短名（默认空），
 *    不带正文、备注、修正原因、日历原文、画像或路径。
 *  - 行动状态来自正式行动投影；排期来自 `loadActionPlans()`（本机覆盖层）。
 *  - 归档/取消/孤儿排期不进载荷（与 TimePlanBoard 的孤儿判断一致）。
 */
import { loadActionPlans, type ActionPlan } from './action-schedule';

export const MCP_SHARING_KEY = 'gp:mcp-sharing-v1';
export const MCP_SHARING_EVENT = 'gp:mcp-sharing-changed';

export interface McpShare {
  action_id: string;
  /** 用户给这条排期起的短名（可选；空则桌面端用「已共享的排期」）。 */
  display_name: string;
}

/** 明确勾选授权给 AI 连接的一条旧经验（复盘）。 */
export interface McpExperienceShare {
  reflection_id: string;
  display_name: string;
}

/** 明确勾选授权给 AI 连接的一条知识单元。 */
export interface McpKnowledgeShare {
  knowledge_unit_id: string;
  display_name: string;
}

/**
 * 明确勾选授权给 AI 连接的「本周」排期。
 *
 * 为什么和 `shares`（今天）分开：`timering_week` 要的是整周数据，但「今天授权」
 * 不能自动扩大成「整周授权」。两条清单各自独立写盘、独立发布：
 *  - `shares`  → 快照 `plans`      → `timering_today` 只按今天切段
 *  - `week`    → 快照 `week_plans` → `timering_week` 只按本周切段
 * 用户只勾今天那一条时，周视图里不会凭空多出别的日期。
 */
export interface McpWeekShare {
  action_id: string;
  display_name: string;
}

/**
 * 授权池：用户在这里逐条勾选「可以被 AI 连接读到什么」。
 *
 * 连接（每条独立凭据）只会拿到这里的子集：scope_mode='pool' 拿全部，
 * 'selected' 只拿主进程记录的 id 白名单。所以撤回一条 = 从池里移除，
 * 任何连接都不可能再读到它（不需要逐个连接改）。
 */
export interface McpSharingState {
  shares: McpShare[];
  experiences: McpExperienceShare[];
  knowledge: McpKnowledgeShare[];
  /** 本周授权（与「今天」分开，见 McpWeekShare）。 */
  week: McpWeekShare[];
}

export interface PublishPlan {
  action_id: string;
  display_name: string;
  planned_start: string;
  planned_end: string;
  estimated_minutes: number;
  status: 'scheduled' | 'running' | 'completed';
  started_at: string | null;
  completed_at: string | null;
}

const MAX_SHARES = 200;

export function emptySharing(): McpSharingState {
  return { shares: [], experiences: [], knowledge: [], week: [] };
}

/**
 * 会话内授权状态：**这是判断「现在共享了什么」的唯一真相**。
 *
 * 为什么不能只信 localStorage：写入可能失败（配额、隐私模式、策略）。若失败后
 * 仍然从旧存储里读，就会出现「界面已经取消勾选、客户端还能读到旧范围」——
 * 这是授权撤回失效，属于必须 fail-closed 的缺陷。
 */
let sessionState: McpSharingState | null = null;
let storageError: string | null = null;
/**
 * 写盘失败降级标记：授权范围不可靠时，主进程对查询返回「共享已停止」
 * （不是旧范围，也不是「今天没有排期」），直到一次成功写盘恢复。
 */
let degraded = false;

function parseStored(raw: string | null): McpSharingState {
  if (!raw) return emptySharing();
  try {
    const parsed = JSON.parse(raw) as { shares?: unknown; experiences?: unknown; knowledge?: unknown; week?: unknown };
    const shares: McpShare[] = [];
    for (const item of (Array.isArray(parsed.shares) ? parsed.shares : []).slice(0, MAX_SHARES)) {
      const row = item as Record<string, unknown>;
      if (!row || typeof row.action_id !== 'string' || !row.action_id) continue;
      shares.push({
        action_id: row.action_id,
        display_name: typeof row.display_name === 'string' ? row.display_name.slice(0, 24) : '',
      });
    }
    const experiences: McpExperienceShare[] = [];
    for (const item of (Array.isArray(parsed.experiences) ? parsed.experiences : []).slice(0, MAX_SHARES)) {
      const row = item as Record<string, unknown>;
      if (!row || typeof row.reflection_id !== 'string' || !row.reflection_id) continue;
      experiences.push({
        reflection_id: row.reflection_id,
        display_name: typeof row.display_name === 'string' ? row.display_name.slice(0, 24) : '',
      });
    }
    const knowledge: McpKnowledgeShare[] = [];
    for (const item of (Array.isArray(parsed.knowledge) ? parsed.knowledge : []).slice(0, MAX_SHARES)) {
      const row = item as Record<string, unknown>;
      if (!row || typeof row.knowledge_unit_id !== 'string' || !row.knowledge_unit_id) continue;
      knowledge.push({
        knowledge_unit_id: row.knowledge_unit_id,
        display_name: typeof row.display_name === 'string' ? row.display_name.slice(0, 24) : '',
      });
    }
    return { shares, experiences, knowledge, week: parseWeek(parsed.week) };
  } catch {
    return emptySharing();
  }
}

function parseWeek(raw: unknown): McpWeekShare[] {
  const week: McpWeekShare[] = [];
  for (const item of (Array.isArray(raw) ? raw : []).slice(0, MAX_SHARES)) {
    const row = item as Record<string, unknown>;
    if (!row || typeof row.action_id !== 'string' || !row.action_id) continue;
    week.push({
      action_id: row.action_id,
      display_name: typeof row.display_name === 'string' ? row.display_name.slice(0, 24) : '',
    });
  }
  return week;
}

/** 只读存储（启动清理与诊断用；业务判断请用 loadMcpSharing）。 */
export function readStoredSharing(): McpSharingState {
  try {
    return parseStored(window.localStorage.getItem(MCP_SHARING_KEY));
  } catch {
    return emptySharing();
  }
}

/** 会话优先：内存里已有的范围永远压过存储（撤回立刻生效，不等写盘）。 */
export function loadMcpSharing(): McpSharingState {
  if (sessionState) return sessionState;
  sessionState = readStoredSharing();
  return sessionState;
}

export function sharingHealth(): { ok: boolean; error: string | null } {
  return { ok: !storageError && !degraded, error: storageError };
}

function describeStorageError(err: unknown): string {
  const name = (err as { name?: string })?.name || '';
  const message = (err as { message?: string })?.message || String(err);
  if (name === 'QuotaExceededError' || /quota/i.test(message)) {
    return '本机存储空间不足，这次范围没能写进磁盘（QuotaExceededError）。';
  }
  return `本机存储写入失败：${message.slice(0, 120)}`;
}

/** 清掉主进程里的旧快照：撤回授权的瞬间就不能再有旧范围可读（fail-closed）。 */
function invalidatePublishedScope() {
  try {
    const api = (window as unknown as {
      electronAPI?: { gpData?: { mcpInvalidate?: () => Promise<unknown> } };
    }).electronAPI?.gpData;
    const call = api?.mcpInvalidate?.();
    if (call && typeof call.catch === 'function') void call.catch(() => {});
  } catch {
    /* 没有桥时只影响本机，不影响内存里的真相 */
  }
}

function persist(state: McpSharingState): ShareMutationResult {
  try {
    window.localStorage.setItem(
      MCP_SHARING_KEY,
      JSON.stringify({
        shares: state.shares.slice(0, MAX_SHARES),
        experiences: state.experiences.slice(0, MAX_SHARES),
        knowledge: state.knowledge.slice(0, MAX_SHARES),
        week: state.week.slice(0, MAX_SHARES),
      }),
    );
    storageError = null;
    if (degraded) {
      // 写盘恢复成功：解除降级，让主进程恢复接受快照。
      degraded = false;
      clearUnsafeScope();
    }
    return { ok: true, state, error: null, code: null };
  } catch (err) {
    storageError = describeStorageError(err);
    // 写盘失败 → 共享范围不可靠：通知主进程停在这里（不再给出任何数据）。
    degraded = true;
    markUnsafeScope();
    return { ok: false, state, error: storageError, code: 'storage_failed' };
  } finally {
    // 无论写盘成功与否都要广播：发布者以会话状态为准，界面必须立刻看到真实范围。
    window.dispatchEvent(new CustomEvent(MCP_SHARING_EVENT));
  }
}

function markUnsafeScope() {
  try {
    const api = (window as unknown as {
      electronAPI?: { gpData?: { mcpMarkUnsafe?: (arg: { unsafe: boolean }) => Promise<unknown> } };
    }).electronAPI?.gpData;
    const call = api?.mcpMarkUnsafe?.({ unsafe: true });
    if (call && typeof call.catch === 'function') void call.catch(() => {});
  } catch {
    /* ignore */
  }
}

function clearUnsafeScope() {
  try {
    const api = (window as unknown as {
      electronAPI?: { gpData?: { mcpMarkUnsafe?: (arg: { unsafe: boolean }) => Promise<unknown> } };
    }).electronAPI?.gpData;
    const call = api?.mcpMarkUnsafe?.({ unsafe: false });
    if (call && typeof call.catch === 'function') void call.catch(() => {});
  } catch {
    /* ignore */
  }
}

export interface ShareMutationResult {
  /** 写盘是否成功。失败时界面必须如实说明，但内存范围已经生效。 */
  ok: boolean;
  state: McpSharingState;
  error: string | null;
  code: 'storage_failed' | null;
}

export function setShare(state: McpSharingState, actionId: string, displayName: string, on: boolean): ShareMutationResult {
  const next = state.shares.filter((s) => s.action_id !== actionId);
  if (on) next.push({ action_id: actionId, display_name: String(displayName || '').trim().slice(0, 24) });
  const out = { ...state, shares: next };
  sessionState = out;
  if (!on) invalidatePublishedScope();
  return persist(out);
}

/** 勾选/取消一条「本周」排期授权。取消时同样先打掉旧快照（fail-closed）。 */
export function setWeekShare(state: McpSharingState, actionId: string, displayName: string, on: boolean): ShareMutationResult {
  const next = state.week.filter((s) => s.action_id !== actionId);
  if (on) next.push({ action_id: actionId, display_name: String(displayName || '').trim().slice(0, 24) });
  const out = { ...state, week: next };
  sessionState = out;
  if (!on) invalidatePublishedScope();
  return persist(out);
}

export function renameShare(state: McpSharingState, actionId: string, displayName: string): ShareMutationResult {
  const out = {
    ...state,
    shares: state.shares.map((s) => (s.action_id === actionId ? { ...s, display_name: String(displayName || '').trim().slice(0, 24) } : s)),
  };
  sessionState = out;
  return persist(out);
}

/** 勾选/取消一条经验授权。取消时先打掉旧快照（fail-closed），再写盘。 */
export function setExperienceShare(
  state: McpSharingState,
  reflectionId: string,
  displayName: string,
  on: boolean,
): ShareMutationResult {
  const next = state.experiences.filter((s) => s.reflection_id !== reflectionId);
  if (on) next.push({ reflection_id: reflectionId, display_name: String(displayName || '').trim().slice(0, 24) });
  const out = { ...state, experiences: next };
  sessionState = out;
  if (!on) invalidatePublishedScope();
  return persist(out);
}

/** 勾选/取消一条知识授权。 */
export function setKnowledgeShare(
  state: McpSharingState,
  knowledgeUnitId: string,
  displayName: string,
  on: boolean,
): ShareMutationResult {
  const next = state.knowledge.filter((s) => s.knowledge_unit_id !== knowledgeUnitId);
  if (on) next.push({ knowledge_unit_id: knowledgeUnitId, display_name: String(displayName || '').trim().slice(0, 24) });
  const out = { ...state, knowledge: next };
  sessionState = out;
  if (!on) invalidatePublishedScope();
  return persist(out);
}

/** 清空全部共享：内存先空、旧快照立即失效，再尝试清盘。 */
export function clearShares(): ShareMutationResult {
  sessionState = emptySharing();
  invalidatePublishedScope();
  let error: string | null = null;
  try {
    window.localStorage.removeItem(MCP_SHARING_KEY);
  } catch (err) {
    error = describeStorageError(err);
    storageError = error;
    degraded = true;
    markUnsafeScope();
  }
  if (!error) {
    storageError = null;
    degraded = false;
    clearUnsafeScope();
  }
  window.dispatchEvent(new CustomEvent(MCP_SHARING_EVENT));
  return { ok: !error, state: sessionState, error, code: error ? 'storage_failed' : null };
}

/**
 * 应用启动时调用：重启默认关闭并清掉临时授权。
 * 会话状态直接置空（哪怕清盘失败，本次会话也不会恢复旧范围）。
 */
export function resetMcpSharingSession(): void {
  sessionState = emptySharing();
  storageError = null;
  degraded = false;
  try {
    window.localStorage.removeItem(MCP_SHARING_KEY);
  } catch {
    /* 清不掉也不影响本次会话：内存已经是空范围 */
  }
  window.dispatchEvent(new CustomEvent(MCP_SHARING_EVENT));
}

export function localDateKeyOf(ms: number, timeZone: string): string {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = dtf.formatToParts(new Date(ms));
  const get = (t: string) => (parts.find((p) => p.type === t) || {}).value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function localDayRange(now: number, timeZone: string): { start: number; end: number; date: string } {
  const date = localDateKeyOf(now, timeZone);
  const [y, m, d] = date.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, 0, 0);
  const offsetAt = (ms: number) => {
    const p = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(ms));
    const g = (t: string) => Number((p.find((x) => x.type === t) || {}).value || 0);
    const hour = g('hour') === 24 ? 0 : g('hour');
    return Date.UTC(g('year'), g('month') - 1, g('day'), hour, g('minute'), g('second')) - Math.floor(ms / 1000) * 1000;
  };
  let start = guess - offsetAt(guess);
  start = guess - offsetAt(start);
  const nextGuess = Date.UTC(y, m - 1, d + 1, 0, 0, 0);
  let end = nextGuess - offsetAt(nextGuess);
  end = nextGuess - offsetAt(end);
  if (!(end > start)) end = start + 86400000;
  return { start, end, date };
}

interface ActionLike {
  id?: string;
  title?: string;
  action_status?: string;
  status?: string;
}

/** 某本地日所在周的周一 00:00 起，到下一周周一 00:00 止（周一只是一周开始，不是周日）。 */
export function localWeekRange(
  now: number,
  timeZone: string,
): { start: number; end: number; week_start: string; week_end: string } {
  const date = localDateKeyOf(now, timeZone);
  const [y, m, d] = date.split('-').map(Number);
  const utc = Date.UTC(y, m - 1, d);
  const dow = new Date(utc).getUTCDay(); // 0=周日
  const back = dow === 0 ? 6 : dow - 1;
  const mondayUtc = utc - back * 86400000;
  const mon = new Date(mondayUtc);
  // 取「周一/下周一」的本地正午作为锚点，再交给 localDayRange 求当天真实起点（含夏令时偏移）。
  const startDay = localDayRange(
    Date.UTC(mon.getUTCFullYear(), mon.getUTCMonth(), mon.getUTCDate(), 12),
    timeZone,
  );
  const endDay = localDayRange(
    Date.UTC(mon.getUTCFullYear(), mon.getUTCMonth(), mon.getUTCDate() + 7, 12),
    timeZone,
  );
  const endProbe = Date.UTC(mon.getUTCFullYear(), mon.getUTCMonth(), mon.getUTCDate() + 6, 12);
  return {
    start: startDay.start,
    end: endDay.start,
    week_start: startDay.date,
    week_end: localDateKeyOf(endProbe, timeZone),
  };
}

/**
 * 按给定时间窗组装排期载荷（today / week 共用同一套口径，只是窗口不同）。
 * - 只保留：仍在进行中的行动（action_status 非 done/cancelled）、有排期、且与窗口相交。
 * - 跨午夜：原样交给主进程的纯函数按日切段（这里不做裁剪，避免两处口径）。
 * - 已完成的行动 → status='completed'（保留在列表里，让「今天做过什么」可见，但不做下一项）。
 */
function buildPlansInRange(input: {
  actions: ActionLike[];
  plans?: Record<string, ActionPlan>;
  shares: McpShare[] | McpWeekShare[];
  range: { start: number; end: number };
}): PublishPlan[] {
  const plans = input.plans || loadActionPlans();
  const byId = new Map<string, ActionLike>();
  for (const a of input.actions || []) {
    if (a && typeof a.id === 'string') byId.set(a.id, a);
  }
  const { start, end } = input.range;
  const shareMap = new Map(input.shares.map((s) => [s.action_id, s]));
  const out: PublishPlan[] = [];
  for (const [actionId, plan] of Object.entries(plans)) {
    const share = shareMap.get(actionId);
    if (!share) continue;
    const action = byId.get(actionId);
    if (!action) continue; // 孤儿排期不出现
    const status = String(action.action_status || '');
    if (status === 'cancelled') continue;
    const ps = Date.parse(plan.planned_start);
    const pe = Date.parse(plan.planned_end);
    if (!Number.isFinite(ps) || !Number.isFinite(pe) || pe <= ps) continue;
    if (pe <= start || ps >= end) continue;
    const completed = status === 'done' || !!plan.completed_at;
    const running = !completed && !!plan.started_at && !plan.completed_at;
    out.push({
      action_id: actionId,
      display_name: String(share.display_name || '').slice(0, 24),
      planned_start: new Date(ps).toISOString(),
      planned_end: new Date(pe).toISOString(),
      estimated_minutes: Math.max(1, Math.round(Number(plan.estimated_minutes) || Math.round((pe - ps) / 60000))),
      status: completed ? 'completed' : running ? 'running' : 'scheduled',
      started_at: plan.started_at || null,
      completed_at: plan.completed_at || null,
    });
  }
  return out;
}

/**
 * 组装「今天」的共享载荷（`shares`）。只发今天窗口内的排期。
 *
 * 注意：这是 timering_today 的来源，**不**作为周视图的来源——周视图走
 * buildWeekPublish，两者的授权清单各自独立（今日授权不会自动扩大为整周授权）。
 */
export function buildTodayPublish(input: {
  now: number;
  timeZone: string;
  actions: ActionLike[];
  plans?: Record<string, ActionPlan>;
  shares: McpShare[];
}): PublishPlan[] {
  return buildPlansInRange({
    actions: input.actions,
    plans: input.plans,
    shares: input.shares,
    range: localDayRange(input.now, input.timeZone),
  });
}

/** 组装「本周」的共享载荷（`week`）。窗口 = 本地周一 00:00 → 下周一 00:00。 */
export function buildWeekPublish(input: {
  now: number;
  timeZone: string;
  actions: ActionLike[];
  plans?: Record<string, ActionPlan>;
  shares: McpWeekShare[];
}): PublishPlan[] {
  const week = localWeekRange(input.now, input.timeZone);
  return buildPlansInRange({
    actions: input.actions,
    plans: input.plans,
    shares: input.shares,
    range: { start: week.start, end: week.end },
  });
}

/** 桌面端当前时区（Electron 渲染进程与系统一致）。 */
export function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

/* ───────────────── 行动 / 经验 / 知识的对外载荷 ─────────────────
 * 只发「用户在授权池里勾选过」的条目，并且只发对外字段：
 * 行动不带正文与原因，经验只带短摘要与适用理由，知识只带标题、短摘录与来源编号。
 * 已擦除/已归档/已取消的来源一律不发（valid=false 也不发，避免暴露「曾经有过」）。
 */

export interface PublishAction {
  action_id: string;
  display_name: string;
  action_status: string;
  due_date: string | null;
  planned_start: string | null;
  planned_end: string | null;
}

export interface PublishExperience {
  reflection_id: string;
  action_id: string | null;
  summary: string;
  applicable_reason: string;
  source_label: string;
  valid: boolean;
}

export interface PublishKnowledge {
  knowledge_unit_id: string;
  title: string;
  excerpt: string;
  source_ref: string;
  valid: boolean;
}

function isLive(row: Record<string, unknown>): boolean {
  if (!row) return false;
  if (row.erased === true || row.tombstone === true) return false;
  const status = String(row.status || '');
  if (status === 'deleted' || status === 'archived') return false;
  return true;
}

/** 行动清单载荷：只含授权池里的行动，且只给短名/状态/允许的时间字段。 */
export function buildActionsPublish(input: {
  actions: Array<Record<string, unknown>>;
  plans?: Record<string, ActionPlan>;
  shares: McpShare[];
}): PublishAction[] {
  const plans = input.plans || loadActionPlans();
  const byId = new Map<string, Record<string, unknown>>();
  for (const a of input.actions || []) {
    if (a && typeof a.id === 'string') byId.set(a.id, a);
  }
  const out: PublishAction[] = [];
  for (const share of input.shares || []) {
    const action = byId.get(share.action_id);
    if (!action || !isLive(action)) continue;
    const status = String(action.action_status || 'pending');
    if (status === 'cancelled') continue;
    const plan = plans[share.action_id];
    out.push({
      action_id: share.action_id,
      display_name: String(share.display_name || '').slice(0, 24),
      action_status: status,
      due_date: typeof action.due_date === 'string' && action.due_date ? action.due_date : null,
      planned_start: plan && plan.planned_start ? new Date(plan.planned_start).toISOString() : null,
      planned_end: plan && plan.planned_end ? new Date(plan.planned_end).toISOString() : null,
    });
  }
  return out;
}

/**
 * 经验载荷：只含授权池里勾选的复盘。
 * 摘要取复盘正文前 240 字（不搬完整复盘）；适用理由取行动启示的首句。
 */
export function buildExperiencePublish(input: {
  reflections: Array<Record<string, unknown>>;
  shares: McpExperienceShare[];
}): PublishExperience[] {
  const byId = new Map<string, Record<string, unknown>>();
  for (const r of input.reflections || []) {
    if (r && typeof r.id === 'string') byId.set(r.id, r);
  }
  const out: PublishExperience[] = [];
  for (const share of input.shares || []) {
    const row = byId.get(share.reflection_id);
    if (!row || !isLive(row)) continue;
    const content = typeof row.content === 'string' ? row.content.trim() : '';
    const gained = typeof row.insights_gained === 'string' ? row.insights_gained.trim() : '';
    const implication = typeof row.action_implications === 'string' ? row.action_implications.trim() : '';
    const summary = (content || gained).slice(0, 240);
    if (!summary) continue;
    out.push({
      reflection_id: share.reflection_id,
      action_id: typeof row.action_ref_id === 'string' && row.action_ref_id ? row.action_ref_id : null,
      summary,
      applicable_reason: (implication || gained).slice(0, 240),
      source_label: String(share.display_name || '旧经验').slice(0, 24),
      valid: true,
    });
  }
  return out;
}

/** 知识载荷：只含授权池里勾选的知识单元；标题取正文首句，摘录截 240 字。 */
export function buildKnowledgePublish(input: {
  units: Array<Record<string, unknown>>;
  shares: McpKnowledgeShare[];
}): PublishKnowledge[] {
  const byId = new Map<string, Record<string, unknown>>();
  for (const u of input.units || []) {
    if (u && typeof u.id === 'string') byId.set(u.id, u);
  }
  const out: PublishKnowledge[] = [];
  for (const share of input.shares || []) {
    const row = byId.get(share.knowledge_unit_id);
    if (!row || !isLive(row)) continue;
    const status = String(row.knowledge_status || 'confirmed');
    if (status !== 'confirmed') continue;
    const content = typeof row.content === 'string' ? row.content.trim() : '';
    if (!content) continue;
    const firstLine = content.split(/\n|。|！|？/)[0].trim() || content;
    const docs = Array.isArray(row.source_document_ids) ? row.source_document_ids.length : 0;
    out.push({
      knowledge_unit_id: share.knowledge_unit_id,
      title: (String(share.display_name || '').trim() || firstLine).slice(0, 120),
      excerpt: content.slice(0, 240),
      source_ref: docs > 0 ? `来源文档 ${docs} 篇` : '本机资料',
      valid: true,
    });
  }
  return out;
}
