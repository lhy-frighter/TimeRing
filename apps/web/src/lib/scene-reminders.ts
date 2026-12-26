// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage）。只存「某个场景实例的提醒偏好与已提醒周期」，
// 不存场景正文、不存运行结果、不建第二套业务台账；场景本身仍是正式内核对象。

/**
 * scene-reminders — 长期场景的周期提醒（T2 / A1）。
 *
 * 依据：`SceneInstance.cadence` 是权威的周期配置（enabled / daily / weekly / weekday），
 * 本层只补它没有的「本机时刻、稍后、暂停、跳过、已提醒过哪些周期」。
 *
 * 纪律：
 * - 同一场景同一周期只提醒一次（period key 记账）；
 * - 提醒不调用模型、不读额外资料、不创建正式行动；
 * - 应用关闭期间没有系统调度能力：下次打开时按 last_seen_at 汇总补一条，并明确说明；
 * - 修改周期（cadence）后，旧周期不再生效（周期键按当前 cadence 计算）。
 */

import type { SceneInstance } from './scene-instances';
import { localDateKey } from './action-schedule';

export const SCENE_REMINDER_KEY = 'gp:scene-reminders-v1';
export const SCENE_REMINDER_EVENT = 'gp:scene-reminders-changed';
export const DEFAULT_REMINDER_TIME = '09:00';

export interface SceneReminderPref {
  instance_id: string;
  /** 本机时间 HH:MM。 */
  time: string;
  /** ISO；早于它的提醒先不出现。 */
  snooze_until: string | null;
  /** true 时完全不提醒（可随时恢复）。 */
  paused: boolean;
  /** 已提醒过的周期键。 */
  delivered_periods: string[];
  /** 用户主动跳过的周期键。 */
  skipped_periods: string[];
  /** 上次看到提醒面板的时刻，用于「关闭期间错过多次」的汇总。 */
  last_seen_at: string | null;
  /**
   * 本机提醒节奏：'auto' 跟随场景自身的周期（日/周）。
   * 场景对象只声明日与周两种周期（内核契约冻结），因此「每月」「每 N 天」由本机补，
   * 且只影响提醒，不改场景本体、不产生第二套业务状态。
   */
  cadence_override: SceneReminderCadenceOverride;
  /** 每月第几天（1–31，遇到短月按当月最后一天）。 */
  monthly_day: number;
  /** 每多少天一次。 */
  every_days: number;
  /** 「每 N 天」的起算日（YYYY-MM-DD），切换节奏时重设。 */
  anchor_date: string;
}

export type SceneReminderCadenceOverride = 'auto' | 'monthly' | 'every_days';

/** 本机提醒节奏（可能来自场景本体，也可能来自上面的覆盖项）。 */
export type ReminderCadence =
  | { kind: 'daily' }
  | { kind: 'weekly'; weekday: number }
  | { kind: 'monthly'; day: number }
  | { kind: 'every_days'; days: number; anchor: string };

interface SceneReminderFile {
  schema: 'gp-scene-reminders-v1';
  prefs: Record<string, SceneReminderPref>;
}

export interface DueSceneReminder {
  instance: SceneInstance;
  period: string;
  scheduled_at: string;
  overdue_minutes: number;
}

export interface UpcomingSceneReminder {
  instance: SceneInstance;
  at: string;
}

export interface SceneReminderScan {
  due: DueSceneReminder[];
  upcoming: UpcomingSceneReminder[];
  missed_total: number;
  missed_titles: string[];
}

const MAX_PERIODS = 120;
const MAX_LOOKBACK_DAYS = 120;

function readFile(): SceneReminderFile {
  if (typeof localStorage === 'undefined') return { schema: 'gp-scene-reminders-v1', prefs: {} };
  try {
    const raw = localStorage.getItem(SCENE_REMINDER_KEY);
    if (!raw) return { schema: 'gp-scene-reminders-v1', prefs: {} };
    const parsed = JSON.parse(raw) as Partial<SceneReminderFile>;
    const prefs: Record<string, SceneReminderPref> = {};
    for (const [id, value] of Object.entries(parsed?.prefs ?? {})) {
      const p = value as Partial<SceneReminderPref>;
      if (!p || typeof p !== 'object') continue;
      prefs[id] = {
        instance_id: id,
        time: /^\d{2}:\d{2}$/.test(String(p.time ?? '')) ? String(p.time) : DEFAULT_REMINDER_TIME,
        snooze_until: typeof p.snooze_until === 'string' ? p.snooze_until : null,
        paused: p.paused === true,
        delivered_periods: Array.isArray(p.delivered_periods) ? p.delivered_periods.filter((x) => typeof x === 'string').slice(-MAX_PERIODS) : [],
        skipped_periods: Array.isArray(p.skipped_periods) ? p.skipped_periods.filter((x) => typeof x === 'string').slice(-MAX_PERIODS) : [],
        last_seen_at: typeof p.last_seen_at === 'string' ? p.last_seen_at : null,
        cadence_override: p.cadence_override === 'monthly' || p.cadence_override === 'every_days'
          ? p.cadence_override
          : 'auto',
        monthly_day: clampDay(p.monthly_day),
        every_days: clampEveryDays(p.every_days),
        anchor_date: /^\d{4}-\d{2}-\d{2}$/.test(String(p.anchor_date ?? ''))
          ? String(p.anchor_date)
          : localDateKey(new Date()),
      };
    }
    return { schema: 'gp-scene-reminders-v1', prefs };
  } catch {
    return { schema: 'gp-scene-reminders-v1', prefs: {} };
  }
}

function writeFile(next: SceneReminderFile): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    localStorage.setItem(SCENE_REMINDER_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent(SCENE_REMINDER_EVENT));
    return true;
  } catch {
    return false;
  }
}

export function getSceneReminderPref(instanceId: string): SceneReminderPref {
  return readFile().prefs[instanceId] ?? {
    instance_id: instanceId,
    time: DEFAULT_REMINDER_TIME,
    snooze_until: null,
    paused: false,
    delivered_periods: [],
    skipped_periods: [],
    last_seen_at: null,
    cadence_override: 'auto',
    monthly_day: 1,
    every_days: 7,
    anchor_date: localDateKey(new Date()),
  };
}

function clampDay(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.min(31, Math.max(1, Math.round(n)));
}

function clampEveryDays(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 7;
  return Math.min(365, Math.max(1, Math.round(n)));
}

export function patchSceneReminderPref(instanceId: string, patch: Partial<Omit<SceneReminderPref, 'instance_id'>>): boolean {
  const file = readFile();
  const current = file.prefs[instanceId] ?? getSceneReminderPref(instanceId);
  file.prefs[instanceId] = { ...current, ...patch, instance_id: instanceId };
  return writeFile(file);
}

function weekdayIndex(date: Date): number {
  const day = date.getDay();
  return day === 0 ? 7 : day;
}

function parseTime(time: string): { hour: number; minute: number } {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) return { hour: 9, minute: 0 };
  const hour = Math.min(23, Math.max(0, Number(match[1])));
  const minute = Math.min(59, Math.max(0, Number(match[2])));
  return { hour, minute };
}

function occurrenceOn(cadence: ReminderCadence, date: Date): boolean {
  if (cadence.kind === 'daily') return true;
  if (cadence.kind === 'weekly') return weekdayIndex(date) === cadence.weekday;
  if (cadence.kind === 'monthly') {
    // 短月（如 31 日在 2 月）落在当月最后一天，不把提醒丢掉、也不提前到别的月。
    const daysInMonth = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
    return date.getDate() === Math.min(cadence.day, daysInMonth);
  }
  const anchor = new Date(cadence.anchor + 'T00:00:00');
  if (Number.isNaN(anchor.getTime())) return false;
  const diffDays = Math.round(
    (new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
      - new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate()).getTime()) / 86400000,
  );
  return diffDays >= 0 && diffDays % cadence.days === 0;
}

function daysBetween(from: Date, to: Date): number {
  const a = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  const b = new Date(to.getFullYear(), to.getMonth(), to.getDate());
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

/** 场景自身的周期 + 本机覆盖项 → 实际生效的提醒节奏。 */
export function effectiveReminderCadence(instance: SceneInstance, pref: SceneReminderPref): ReminderCadence | null {
  if (!instance.cadence?.enabled) return null;
  if (pref.cadence_override === 'monthly') return { kind: 'monthly', day: clampDay(pref.monthly_day) };
  if (pref.cadence_override === 'every_days') {
    return { kind: 'every_days', days: clampEveryDays(pref.every_days), anchor: pref.anchor_date };
  }
  if (instance.cadence.kind === 'daily') return { kind: 'daily' };
  return { kind: 'weekly', weekday: instance.cadence.weekday ?? 1 };
}

function atTime(date: Date, time: string): Date {
  const { hour, minute } = parseTime(time);
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute, 0, 0);
  return next;
}

/** 周期键：同一天/同一周/同一月/同一个「每 N 天」窗口只提醒一次。 */
export function sceneReminderPeriod(cadence: ReminderCadence, occurrence: Date): string {
  if (cadence.kind === 'weekly') {
    const monday = new Date(occurrence);
    const offset = (monday.getDay() + 6) % 7;
    monday.setDate(monday.getDate() - offset);
    return 'W:' + localDateKey(monday);
  }
  if (cadence.kind === 'monthly') {
    return 'M:' + localDateKey(occurrence).slice(0, 7);
  }
  if (cadence.kind === 'every_days') {
    const anchor = new Date(cadence.anchor + 'T00:00:00');
    const window = anchor.getTime() ? Math.floor(daysBetween(anchor, occurrence) / cadence.days) : 0;
    return 'E:' + (window < 0 ? 0 : window);
  }
  return 'D:' + localDateKey(occurrence);
}

export function latestSceneOccurrence(cadence: ReminderCadence, time: string, now: Date): Date | null {
  for (let i = 0; i <= MAX_LOOKBACK_DAYS; i += 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    if (!occurrenceOn(cadence, day)) continue;
    const at = atTime(day, time);
    if (at.getTime() <= now.getTime()) return at;
  }
  return null;
}

export function nextSceneOccurrence(cadence: ReminderCadence, time: string, now: Date): Date | null {
  for (let i = 0; i <= 400; i += 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
    if (!occurrenceOn(cadence, day)) continue;
    const at = atTime(day, time);
    if (at.getTime() > now.getTime()) return at;
  }
  return null;
}

/** 统计 (from, to] 之间的提醒次数（用于「关机期间错过多次」的汇总）。 */
function countOccurrences(cadence: ReminderCadence, time: string, from: Date, to: Date): number {
  let count = 0;
  const startDay = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  for (let i = 0; i <= MAX_LOOKBACK_DAYS; i += 1) {
    const day = new Date(startDay.getFullYear(), startDay.getMonth(), startDay.getDate() + i);
    if (day.getTime() > to.getTime()) break;
    if (!occurrenceOn(cadence, day)) continue;
    const at = atTime(day, time);
    if (at.getTime() > from.getTime() && at.getTime() <= to.getTime()) count += 1;
  }
  return count;
}

function activeInstance(instance: SceneInstance): boolean {
  // 只有已进入（active）的场景提醒；草稿、暂停、已关闭都不打扰。
  return instance.phase === 'active';
}

/** 纯读取：算出当前该提醒、下一次提醒与关闭期间错过的次数。 */
export function scanSceneReminders(instances: SceneInstance[], now: Date = new Date()): SceneReminderScan {
  const file = readFile();
  const due: DueSceneReminder[] = [];
  const upcoming: UpcomingSceneReminder[] = [];
  let missedTotal = 0;
  const missedTitles: string[] = [];
  for (const instance of instances) {
    if (!activeInstance(instance)) continue;
    const pref = file.prefs[instance.instance_id] ?? getSceneReminderPref(instance.instance_id);
    const cadence = effectiveReminderCadence(instance, pref);
    if (!cadence) continue;
    if (pref.paused) continue;
    const snoozed = pref.snooze_until ? new Date(pref.snooze_until).getTime() > now.getTime() : false;
    const latest = latestSceneOccurrence(cadence, pref.time, now);
    if (latest) {
      const period = sceneReminderPeriod(cadence, latest);
      const already = pref.delivered_periods.includes(period) || pref.skipped_periods.includes(period);
      if (!already && !snoozed) {
        due.push({
          instance,
          period,
          scheduled_at: latest.toISOString(),
          overdue_minutes: Math.max(0, Math.round((now.getTime() - latest.getTime()) / 60000)),
        });
      }
      if (pref.last_seen_at) {
        const seenAt = new Date(pref.last_seen_at);
        if (!Number.isNaN(seenAt.getTime()) && seenAt.getTime() < now.getTime()) {
          const expected = countOccurrences(cadence, pref.time, seenAt, now);
          if (expected > 1) {
            missedTotal += expected;
            missedTitles.push(instance.title);
          }
        }
      }
    }
    const next = nextSceneOccurrence(cadence, pref.time, now);
    if (next) upcoming.push({ instance, at: next.toISOString() });
  }
  upcoming.sort((a, b) => a.at.localeCompare(b.at));
  return { due, upcoming, missed_total: missedTotal, missed_titles: missedTitles };
}

/** 面板显示后记下「已经看到这里」，下一次开机才不会把同一批再算成错过。 */
export function acknowledgeSceneReminders(instances: SceneInstance[], now: Date = new Date()): void {
  const file = readFile();
  let changed = false;
  for (const instance of instances) {
    if (!instance.cadence?.enabled) continue;
    const current = file.prefs[instance.instance_id] ?? getSceneReminderPref(instance.instance_id);
    file.prefs[instance.instance_id] = { ...current, last_seen_at: now.toISOString() };
    changed = true;
  }
  if (changed) writeFile(file);
}

export function markSceneReminderDelivered(instanceId: string, period: string, now: Date = new Date()): boolean {
  const pref = getSceneReminderPref(instanceId);
  const delivered = [...pref.delivered_periods.filter((p) => p !== period), period].slice(-MAX_PERIODS);
  return patchSceneReminderPref(instanceId, { delivered_periods: delivered, last_seen_at: now.toISOString() });
}

export function snoozeSceneReminder(instanceId: string, until: Date): boolean {
  return patchSceneReminderPref(instanceId, { snooze_until: until.toISOString() });
}

export function skipSceneReminder(instanceId: string, period: string): boolean {
  const pref = getSceneReminderPref(instanceId);
  const skipped = [...pref.skipped_periods.filter((p) => p !== period), period].slice(-MAX_PERIODS);
  return patchSceneReminderPref(instanceId, { skipped_periods: skipped });
}

export function setSceneReminderPaused(instanceId: string, paused: boolean): boolean {
  return patchSceneReminderPref(instanceId, { paused, snooze_until: null });
}

export function setSceneReminderTime(instanceId: string, time: string): boolean {
  if (!/^\d{2}:\d{2}$/.test(time)) return false;
  return patchSceneReminderPref(instanceId, { time, snooze_until: null });
}

/**
 * 改本机提醒节奏：跟随场景 / 每月某日 / 每 N 天。
 *
 * 换节奏时把「已提醒过的周期」清空并把起算日重设为今天——旧周期的记账在新节奏下没有意义，
 * 留着只会让下一次该提醒的时刻被误判成「已经提醒过」。
 */
export function setSceneReminderCadence(
  instanceId: string,
  override: SceneReminderCadenceOverride,
  options: { monthlyDay?: number; everyDays?: number; today?: Date } = {},
): boolean {
  const today = options.today ?? new Date();
  return patchSceneReminderPref(instanceId, {
    cadence_override: override,
    monthly_day: clampDay(options.monthlyDay ?? getSceneReminderPref(instanceId).monthly_day),
    every_days: clampEveryDays(options.everyDays ?? getSceneReminderPref(instanceId).every_days),
    anchor_date: localDateKey(today),
    delivered_periods: [],
    skipped_periods: [],
    snooze_until: null,
  });
}

/** 把生效节奏说成人话（月/每 N 天也要能读出来，不能一律回落成场景本身的「每天」）。 */
export function describeReminderCadence(cadence: ReminderCadence): string {
  if (cadence.kind === 'monthly') return `每月 ${cadence.day} 日提醒`;
  if (cadence.kind === 'every_days') return `每 ${cadence.days} 天提醒`;
  if (cadence.kind === 'weekly') return `每周${weekdayLabel(cadence.weekday)}提醒`;
  return '每天提醒';
}

export function describeSceneReminder(pref: SceneReminderPref, instance?: SceneInstance): string {
  if (pref.paused) return '提醒已暂停';
  if (pref.cadence_override === 'monthly') return `每月 ${clampDay(pref.monthly_day)} 日的 ${pref.time}`;
  if (pref.cadence_override === 'every_days') return `每 ${clampEveryDays(pref.every_days)} 天一次的 ${pref.time}（从 ${pref.anchor_date} 起算）`;
  if (instance && instance.cadence?.enabled) {
    if (instance.cadence.kind === 'weekly') return `每周${weekdayLabel(instance.cadence.weekday ?? 1)}的 ${pref.time}`;
    return `每天 ${pref.time}`;
  }
  return `每天 ${pref.time}`;
}

/** 周几的中文名（1=周一）。 */
export function weekdayLabel(weekday: number | null): string {
  const names = ['一', '二', '三', '四', '五', '六', '日'];
  const index = Math.min(6, Math.max(0, (weekday ?? 1) - 1));
  return `周${names[index]}`;
}
