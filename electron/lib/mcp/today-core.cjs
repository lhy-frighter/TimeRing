'use strict';

/**
 * timering_today 的纯函数内核（无 Electron、无网络、无磁盘）。
 *
 * 设计约束（来自产品卡）：
 *  - 只回答「桌面当前本地日」，不接受调用者传入日期/路径/档案/ID；
 *  - 单项只给本次结果内的短编号、授权显示名、带偏移的起止时间、预计分钟、状态；
 *  - 跨午夜沿用日历切段，保留原预计时长；
 *  - 已开始且未结束的排期优先，其次按开始时间排序，同一时刻稳定；
 *  - 已完成不再列为下一项；
 *  - 空列表必须显式说明「今天没有共享的排期」，不能伪装成「没有安排」以外的含义。
 *
 * 标题按数据处理：本模块只做字符串裁剪与转义，不解释、不执行任何指令。
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

/** 某个瞬间在指定时区的日历字段。 */
function zonedParts(ms, timeZone) {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const out = {};
  for (const p of dtf.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = p.value;
  }
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour === '24' ? '0' : out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
  };
}

/** 该瞬间时区相对 UTC 的偏移（毫秒，东八区为 +8h）。 */
function offsetMsAt(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function localDateKey(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** 某本地日的 [start, end) 绝对毫秒。用两次偏移迭代处理 DST。 */
function dayRange(dateKey, timeZone) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, 0, 0);
  let start = guess - offsetMsAt(guess, timeZone);
  start = guess - offsetMsAt(start, timeZone);
  const nextGuess = Date.UTC(y, m - 1, d + 1, 0, 0, 0);
  let end = nextGuess - offsetMsAt(nextGuess, timeZone);
  end = nextGuess - offsetMsAt(end, timeZone);
  if (!(end > start)) end = start + DAY;
  return { start, end };
}

/** 带偏移的 ISO 时间（2026-12-17T10:00:00+08:00）。 */
function formatOffsetIso(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  const off = Math.round(offsetMsAt(ms, timeZone) / MINUTE);
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** 显示名只做长度裁剪与空白收敛；不改变语义、不拼接正文。 */
function cleanTitle(name, fallback) {
  const s = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  if (!s) return fallback;
  return s.length > 24 ? `${s.slice(0, 24)}…` : s;
}

const STATUSES = new Set(['running', 'scheduled', 'completed']);

/**
 * @param {{now:number,timeZone:string,plans:Array<{
 *   action_id:string, display_name?:string, planned_start:string, planned_end:string,
 *   estimated_minutes:number, status?:string, started_at?:string|null, completed_at?:string|null
 * }>}} input
 */
function buildTodayView(input) {
  const now = Number(input && input.now);
  const timeZone = String((input && input.timeZone) || 'Asia/Shanghai');
  const date = localDateKey(now, timeZone);
  const { start: dayStart, end: dayEnd } = dayRange(date, timeZone);

  const rows = [];
  const seen = new Set();
  for (const plan of Array.isArray(input && input.plans) ? input.plans : []) {
    if (!plan || typeof plan.action_id !== 'string' || !plan.action_id) continue;
    if (seen.has(plan.action_id)) continue;
    const ps = Date.parse(plan.planned_start);
    const pe = Date.parse(plan.planned_end);
    if (!Number.isFinite(ps) || !Number.isFinite(pe) || pe <= ps) continue;
    if (pe <= dayStart || ps >= dayEnd) continue;
    const from = Math.max(ps, dayStart);
    const to = Math.min(pe, dayEnd);
    if (to <= from) continue;
    seen.add(plan.action_id);
    const status = STATUSES.has(String(plan.status)) ? String(plan.status) : 'scheduled';
    rows.push({
      action_id: plan.action_id,
      title: cleanTitle(plan.display_name, '已共享的排期'),
      start_ms: from,
      end_ms: to,
      planned_minutes: Math.max(1, Math.round(Number(plan.estimated_minutes) || Math.round((pe - ps) / MINUTE))),
      status,
      running: status === 'running',
      started_at: plan.started_at || null,
      completed_at: plan.completed_at || null,
    });
  }

  rows.sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1;
    if (a.start_ms !== b.start_ms) return a.start_ms - b.start_ms;
    return a.action_id < b.action_id ? -1 : a.action_id > b.action_id ? 1 : 0;
  });

  const items = rows.map((r, i) => ({
    id: String(i + 1),
    title: r.title,
    start: formatOffsetIso(r.start_ms, timeZone),
    end: formatOffsetIso(r.end_ms, timeZone),
    planned_minutes: r.planned_minutes,
    status: r.status,
  }));

  // 下一项：运行中优先；否则最早开始、且「还没结束」、且未完成；已完成的永不作为下一项。
  //
  // 「还没结束」（end > now）是刻意的：把已经过去的时间段答成「下一件要做的事」会直接误导
  // 客户端——13:06 查询却回答 07:30 那条，用户会以为服务端根本没看时间。过去但未完成的条目
  // 仍然留在 items 里（带自己的 start/end/status），由调用者解读为「过期未完成」，而不是被藏起来。
  // now 缺失或非法时退化为「最早一条未完成」，与旧行为一致。
  const nowMs = Number.isFinite(now) ? now : -Infinity;
  let nextIdx = -1;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].running) { nextIdx = i; break; }
  }
  if (nextIdx < 0) {
    for (let i = 0; i < rows.length; i += 1) {
      if (rows[i].status === 'completed') continue;
      if (rows[i].end_ms > nowMs) { nextIdx = i; break; }
    }
  }
  const next = nextIdx >= 0 ? items[nextIdx] : null;

  return {
    date,
    timezone: timeZone,
    as_of: formatOffsetIso(now, timeZone),
    items,
    next_item: next,
    note: items.length === 0 ? '今天没有共享的排期' : null,
  };
}

/** 某本地日所在周的周一 00:00 对应的日期键（周一为一周开始）。 */
function weekStartKey(ms, timeZone) {
  const dateKey = localDateKey(ms, timeZone);
  const [y, m, d] = dateKey.split('-').map(Number);
  const utc = Date.UTC(y, m - 1, d);
  const dow = new Date(utc).getUTCDay(); // 0=周日
  const back = dow === 0 ? 6 : dow - 1;
  const startUtc = new Date(utc - back * DAY);
  return `${startUtc.getUTCFullYear()}-${pad(startUtc.getUTCMonth() + 1)}-${pad(startUtc.getUTCDate())}`;
}

/** 逐日视图的内部构造：给定某一天，返回该天可见条目（与 buildTodayView 同一规则）。 */
function dayItems(plans, date, timeZone) {
  const { start: dayStart, end: dayEnd } = dayRange(date, timeZone);
  const rows = [];
  const seen = new Set();
  for (const plan of Array.isArray(plans) ? plans : []) {
    if (!plan || typeof plan.action_id !== 'string' || !plan.action_id) continue;
    const ps = Date.parse(plan.planned_start);
    const pe = Date.parse(plan.planned_end);
    if (!Number.isFinite(ps) || !Number.isFinite(pe) || pe <= ps) continue;
    if (pe <= dayStart || ps >= dayEnd) continue;
    const from = Math.max(ps, dayStart);
    const to = Math.min(pe, dayEnd);
    if (to <= from) continue;
    const key = `${plan.action_id}@${from}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const status = STATUSES.has(String(plan.status)) ? String(plan.status) : 'scheduled';
    rows.push({
      action_id: plan.action_id,
      title: cleanTitle(plan.display_name, '已共享的排期'),
      start_ms: from,
      end_ms: to,
      planned_minutes: Math.max(1, Math.round(Number(plan.estimated_minutes) || Math.round((pe - ps) / MINUTE))),
      status,
      running: status === 'running',
    });
  }
  rows.sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1;
    if (a.start_ms !== b.start_ms) return a.start_ms - b.start_ms;
    return a.action_id < b.action_id ? -1 : a.action_id > b.action_id ? 1 : 0;
  });
  return rows.map((r, i) => ({
    id: String(i + 1),
    title: r.title,
    start: formatOffsetIso(r.start_ms, timeZone),
    end: formatOffsetIso(r.end_ms, timeZone),
    planned_minutes: r.planned_minutes,
    status: r.status,
  }));
}

/**
 * timering_week：桌面本地周一至周日的逐日排期（只包含已授权的条目）。
 * 与 timering_today 使用同一套日历规则：跨午夜按日切段，保留原预计时长。
 */
function buildWeekView(input) {
  const now = Number(input && input.now);
  const timeZone = String((input && input.timeZone) || 'Asia/Shanghai');
  const plans = Array.isArray(input && input.plans) ? input.plans : [];
  const mondayKey = weekStartKey(now, timeZone);
  const [y, m, d] = mondayKey.split('-').map(Number);
  const days = [];
  for (let i = 0; i < 7; i += 1) {
    const dt = new Date(Date.UTC(y, m - 1, d + i));
    const key = `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
    const items = dayItems(plans, key, timeZone);
    days.push({ date: key, items, note: items.length === 0 ? '这一天没有共享的排期' : null });
  }
  const total = days.reduce((n, day) => n + day.items.length, 0);
  return {
    week_start: mondayKey,
    week_end: days[6].date,
    timezone: timeZone,
    as_of: formatOffsetIso(now, timeZone),
    days,
    note: total === 0 ? '本周没有共享的排期' : null,
  };
}

/**
 * timering_list_actions：授权范围内的行动清单（短名称、状态、已允许的时间字段）。
 * 不接受按名称或原始 ID 反查；数量有上限。
 */
function buildActionListView(input) {
  const now = Number(input && input.now);
  const limit = Math.max(1, Math.min(50, Math.round(Number(input && input.limit) || 20)));
  const rows = Array.isArray(input && input.actions) ? input.actions : [];
  const out = [];
  for (const row of rows) {
    if (out.length >= limit) break;
    if (!row || typeof row.action_id !== 'string' || !row.action_id) continue;
    const status = ['pending', 'in-progress', 'done', 'cancelled'].includes(String(row.action_status))
      ? String(row.action_status)
      : 'pending';
    out.push({
      id: String(out.length + 1),
      title: cleanTitle(row.display_name, '已授权的行动'),
      status,
      due_date: typeof row.due_date === 'string' && row.due_date ? row.due_date : null,
      planned_start: typeof row.planned_start === 'string' && row.planned_start ? row.planned_start : null,
      planned_end: typeof row.planned_end === 'string' && row.planned_end ? row.planned_end : null,
    });
  }
  return {
    as_of: formatOffsetIso(now, 'Asia/Shanghai'),
    items: out,
    truncated: rows.length > out.length,
    note: out.length === 0 ? '没有已授权的行动' : null,
  };
}

module.exports = { buildTodayView, buildWeekView, buildActionListView, localDateKey, dayRange, formatOffsetIso, cleanTitle };
