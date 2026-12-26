// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage），不具 hard-delete 资格。
// P7 任务级召回设置：只存用户显式表达的偏好（带回/关闭 + 学习目标 + 频率 + 忽略记录），
// **绝不存复盘正文、旧行动标题或匹配词**（隐私铁律）。

/**
 * P7 · 任务级召回设置（用户档案作用域）。
 *
 * 设计约束（开工卡二）：
 * - 持久设置按「稳定任务或会话 ID + 用户档案作用域」存取；两条同名任务互不影响。
 * - 用户可为某任务选「下次打开时带回」(auto) 或「关闭」(off)，并调整学习目标。
 * - 关闭后该任务不再自动召回，但用户显式打开时仍可查看（off 只影响自动展示）。
 * - 存储只含偏好字段，不含任何来源正文；来源是每次从权威读模型实时解析的活体引用。
 *
 * P5 增补（时机与频率）：
 * - `cadence` 控制「带回一次之后，多久才再提一次」：every=每次打开都提，
 *   daily=同一天最多提一次，weekly=七天内最多提一次。用户可以把频率调低，
 *   调低不会丢掉设置本身，只是让同一段经验别反复出现。
 * - `lastShownAt` 记录上一次**真正展示**的时间（ISO），只用于节流判定。
 * - `ignoredRefs` 记录用户点过「忽略」的来源引用（复盘 ID / 证据条目 ID）。
 *   忽略是**按引用**的：同一任务下换一条经验仍会出现，只压掉被忽略的那一条。
 *   只存 ID，不存标题或正文。
 *
 * 旧档兼容：缺失/损坏的键按空处理，不抛错、不污染其它任务；单任务设置上限 200 字，
 * 防止把大段正文塞进偏好（学习目标本应是短句）。
 */

export type RecallMode = 'auto' | 'off';

/** 召回频率：每次 / 每天最多一次 / 每周最多一次 */
export type RecallCadence = 'every' | 'daily' | 'weekly';

export interface RecallSetting {
  /** auto = 下次打开时带回；off = 关闭自动召回 */
  mode: RecallMode;
  /** 用户为该任务写的学习目标（短句，不含来源正文） */
  learningGoal: string;
  /** 频率（P5）：带回一次之后多久才再提一次 */
  cadence: RecallCadence;
  /** 上一次真正展示的时间（ISO）；只用于节流判定 */
  lastShownAt: string | null;
  /** 被用户点过「忽略」的来源引用 ID（复盘 / 证据条目）；只存 ID */
  ignoredRefs: string[];
}

const SETTINGS_KEY = 'gp:p7-recall-settings';
const DEFAULT_PROFILE = 'local-profile';
const MAX_GOAL_CHARS = 200;
const MAX_ENTRIES = 200;
const MAX_IGNORED = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_RECALL_SETTING: RecallSetting = {
  mode: 'auto',
  learningGoal: '',
  cadence: 'every',
  lastShownAt: null,
  ignoredRefs: [],
};

function storageKey(profileKey: string): string {
  return `${SETTINGS_KEY}:${profileKey}`;
}

function normalizeCadence(v: unknown): RecallCadence {
  return v === 'daily' || v === 'weekly' ? v : 'every';
}

function readAll(profileKey: string): Record<string, RecallSetting> {
  try {
    const raw = localStorage.getItem(storageKey(profileKey));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, RecallSetting> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const rec = v as Record<string, unknown>;
      const mode: RecallMode = rec.mode === 'off' ? 'off' : 'auto';
      const goal = typeof rec.learningGoal === 'string' ? rec.learningGoal.slice(0, MAX_GOAL_CHARS) : '';
      const cadence = normalizeCadence(rec.cadence);
      const lastShownAt = typeof rec.lastShownAt === 'string' && rec.lastShownAt ? rec.lastShownAt : null;
      const ignoredRefs = Array.isArray(rec.ignoredRefs)
        ? rec.ignoredRefs.filter((x): x is string => typeof x === 'string').slice(0, MAX_IGNORED)
        : [];
      out[k] = { mode, learningGoal: goal, cadence, lastShownAt, ignoredRefs };
    }
    return out;
  } catch {
    return {};
  }
}

function writeAll(profileKey: string, all: Record<string, RecallSetting>): void {
  try {
    localStorage.setItem(storageKey(profileKey), JSON.stringify(all));
  } catch {
    // 偏好写入失败不影响主流程：召回退化为默认 auto，本次会话内仍可用
  }
}

/** 稳定作用域键 = 档案 + 稳定任务/会话 ID。同名不同 ID 得到不同的键。 */
export function recallScopeKey(taskId: string, profileKey: string = DEFAULT_PROFILE): string {
  return `${profileKey}:${taskId}`;
}

export function getRecallSetting(
  taskId: string,
  profileKey: string = DEFAULT_PROFILE,
): RecallSetting {
  const all = readAll(profileKey);
  return all[recallScopeKey(taskId, profileKey)] ?? { ...DEFAULT_RECALL_SETTING, ignoredRefs: [] };
}

export function setRecallSetting(
  taskId: string,
  setting: RecallSetting,
  profileKey: string = DEFAULT_PROFILE,
): void {
  const all = readAll(profileKey);
  const key = recallScopeKey(taskId, profileKey);
  const trimmed: RecallSetting = {
    mode: setting.mode === 'off' ? 'off' : 'auto',
    learningGoal: String(setting.learningGoal ?? '').slice(0, MAX_GOAL_CHARS),
    cadence: normalizeCadence(setting.cadence),
    lastShownAt: typeof setting.lastShownAt === 'string' && setting.lastShownAt ? setting.lastShownAt : null,
    ignoredRefs: Array.isArray(setting.ignoredRefs)
      ? setting.ignoredRefs.filter((x): x is string => typeof x === 'string').slice(0, MAX_IGNORED)
      : [],
  };
  // 超上限时保留最近写入的若干任务，避免无限增长；按 key 排序保证确定性淘汰
  const keys = Object.keys(all).filter((k) => k !== key).sort();
  if (!all[key] && keys.length >= MAX_ENTRIES) {
    for (const old of keys.slice(0, keys.length - MAX_ENTRIES + 1)) delete all[old];
  }
  all[key] = trimmed;
  writeAll(profileKey, all);
}

/** 把某任务的偏好改成局部补丁（其余字段原样保留）。 */
export function patchRecallSetting(
  taskId: string,
  patch: Partial<RecallSetting>,
  profileKey: string = DEFAULT_PROFILE,
): RecallSetting {
  const current = getRecallSetting(taskId, profileKey);
  const next: RecallSetting = { ...current, ...patch };
  setRecallSetting(taskId, next, profileKey);
  return next;
}

/** 记录一次真正展示（节流用）。只在确实渲染出召回卡片时调用。 */
export function markRecallShown(
  taskId: string,
  at: string = new Date().toISOString(),
  profileKey: string = DEFAULT_PROFILE,
): RecallSetting {
  return patchRecallSetting(taskId, { lastShownAt: at }, profileKey);
}

/** 忽略一条来源引用（按 ID，不存正文）。 */
export function markRecallIgnored(
  taskId: string,
  refId: string,
  profileKey: string = DEFAULT_PROFILE,
): RecallSetting {
  const current = getRecallSetting(taskId, profileKey);
  if (!refId || current.ignoredRefs.includes(refId)) return current;
  const ignoredRefs = [...current.ignoredRefs, refId].slice(-MAX_IGNORED);
  return patchRecallSetting(taskId, { ignoredRefs }, profileKey);
}

/**
 * 节流判定：按 cadence 与 lastShownAt 决定「现在要不要自动提」。
 *
 * - `every`：每次打开都提；
 * - `daily`：同一天最多一次（按本地日历日）；
 * - `weekly`：七天内最多一次。
 *
 * 时间无法解析时按「可以提」处理（宁可提一次，也不要因为一条坏时间戳永久沉默）。
 */
export function shouldRecallNow(
  setting: RecallSetting,
  now: Date = new Date(),
): boolean {
  if (setting.mode === 'off') return false;
  if (setting.cadence === 'every') return true;
  if (!setting.lastShownAt) return true;
  const last = new Date(setting.lastShownAt);
  const lastMs = last.getTime();
  if (!Number.isFinite(lastMs)) return true;
  if (setting.cadence === 'daily') {
    return last.toLocaleDateString() !== now.toLocaleDateString();
  }
  return now.getTime() - lastMs >= 7 * DAY_MS;
}

/** 频率的中文标签（界面与回执共用）。 */
export const CADENCE_LABEL: Record<RecallCadence, string> = {
  every: '每次打开都提',
  daily: '每天最多一次',
  weekly: '每周最多一次',
};

/** 调低一档（every → daily → weekly；已是 weekly 时保持不变）。 */
export function lowerCadence(cadence: RecallCadence): RecallCadence {
  if (cadence === 'every') return 'daily';
  if (cadence === 'daily') return 'weekly';
  return 'weekly';
}
