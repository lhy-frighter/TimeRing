/**
 * plan-parse — 把 AI"行动模式"回复里的多步计划，规则解析成可逐条确认的行动草稿（M2A 反馈⑥/B）。
 *
 * 定位与边界（诚实）：
 * - 这是 **Level 0 可用的规则解析**，不联网、不调模型；AI 自由文本千变万化，这里只做保守、可预测的抽取，
 *   抽不准的部分交给"多行动草稿卡"由人勾选/编辑，绝不静默替用户决定。
 * - 只识别"列表行"（1. / 1、 / - / • ）。真正的时间轴/日程属于后续里程碑（行动无计划钟点字段，见 BACKLOG）；
 *   这里把"下午3:15"这类时间词**原样保留进标题**（加 [时间] 前缀），保证肉眼可见、不丢，但不做自动排期。
 */

export interface ActionStepDraft {
  /** 清理后的步骤标题（已去 markdown/序号，时间词以 [..] 前缀保留，截断到 TITLE_CAP） */
  title: string;
  /** 提取到的具体钟点/相对日（如 下午3:15 / 明天）；没有则空 */
  timeHint: string | null;
  /** 提取到的耗时分钟数（如"15 分钟"→15）；没有则空 */
  minutes: number | null;
}

const TITLE_CAP = 50;
const MAX_STEPS = 12;

const ORDERED_RE = /^\s*\d+[.、)]\s*(.*)$/;
const BULLET_RE = /^\s*(?:[-•]|\*(?!\*))\s*(.*)$/;
// 具体钟点：下午3:15 / 3:15 / 下午3点 / 3点15分
const CLOCK_RE = /((?:上午|下午|中午|早上|晚上|凌晨)\s*)?\d{1,2}\s*(?:[:：]\s*\d{1,2}|点(?:\s*\d{1,2}\s*分?)?)/;
// 相对日：今天/今晚/明天/明早/后天
const DAY_RE = /(今天|今晚|今早|明天|明早|明晚|后天|大后天)/;
const MIN_RE = /(\d{1,3})\s*分钟/;

function stripMarkdown(s: string): string {
  return s.replace(/\*\*/g, '').replace(/__/g, '').replace(/`/g, '').trim();
}

/** "**今天**：" 这类纯分组小标题不算行动：短且以冒号结尾，或整句只是日/时段/"第N步" */
function isPureLabel(plain: string): boolean {
  const trimmed = plain.trim();
  const body = trimmed.replace(/[：:]\s*$/, '').trim();
  if (body.length === 0) return true;
  if (/[：:]$/.test(trimmed) && body.length <= 6) return true;
  if (/^(今天|明天|后天|今晚|今早|明早|明晚|大后天|上午|下午|中午|早上|晚上|凌晨|第[一二三四五六七八九十\d]+步)$/.test(body)) return true;
  return false;
}

function cleanStep(rawInner: string): ActionStepDraft | null {
  let inner = stripMarkdown(rawInner);
  if (!inner) return null;
  if (isPureLabel(inner)) return null;

  // 时间词：优先具体钟点，其次相对日
  const clock = inner.match(CLOCK_RE);
  const day = !clock ? inner.match(DAY_RE) : null;
  const timeHint = clock ? clock[0].replace(/\s+/g, '') : day ? day[0] : null;

  // 耗时
  const minMatch = inner.match(MIN_RE);
  const minutes = minMatch ? Number(minMatch[1]) : null;

  let title = inner.trim();
  if (timeHint) {
    // 从正文中去掉已提取的时间词，再以前缀保留，避免重复
    const escaped = timeHint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    title = title.replace(new RegExp(escaped), '').replace(/^[：:\s]+/, '').trim();
    title = `[${timeHint}] ${title}`;
  }
  title = title.replace(/\s+/g, ' ').trim();
  if (!title || title === `[${timeHint ?? ''}]`) return null;
  if (title.length > TITLE_CAP) title = `${title.slice(0, TITLE_CAP)}…`;
  return { title, timeHint, minutes };
}

/** 规则模式回应不是计划（其列表是功能说明），调用方据此强制走单条沉淀 */
export function isRuleResponse(content: string): boolean {
  return content.includes('【规则模式】');
}

/**
 * 从用户原话提取清单主题（Level 0 规则版，仅给可编辑的默认值；接 AI 后由模型生成更准）。
 * 例："我在准备计算机二级 WPS 考试" → "准备计算机二级WPS考试"；"WPS 备考怎么安排" → "WPS备考"。
 * 抽不准时回退到去口语的前 12 字，再不行 "任务清单"。
 */
export function extractTheme(userText: string): string {
  const t = (userText ?? '').replace(/\s+/g, '').trim();
  if (!t) return '任务清单';

  // 准备XX考试（XX 允许中英数字，非贪婪取到第一个"考试"）
  let m = t.match(/准备([一-龥A-Za-z0-9]{1,12}?考试)/);
  if (m) return `准备${m[1]}`;

  // 其余匹配先剥掉句首口语引导语，避免把"帮我把/马上要考"带进主题
  const s = t.replace(/^(我现在|我最近|我在|我想|我要|帮我把|帮我|请问|马上就要|马上|快要|即将|就要|正在|要考|在考|准备|安排一下|计划一下|想|要)+/, '');

  // XX考试（前面紧邻的中英数字片段）
  m = s.match(/([一-龥A-Za-z0-9]{2,12}考试)/);
  if (m) return `准备${m[1]}`;
  // XX备考
  m = s.match(/([一-龥A-Za-z0-9]{2,12})备考/);
  if (m) return `${m[1]}备考`;
  // 准备/完成/搞定 + 事项
  m = s.match(/(?:准备|完成|搞定)([一-龥A-Za-z0-9]{2,12})/);
  if (m) {
    const seg = m[1].replace(/[，。,.？?！!].*$/, '');
    if (seg) return `准备${seg}`;
  }
  // 兜底：取前 12 字
  return s.slice(0, 12) || '任务清单';
}

/* ------------------------- 钟点解析与自动错开（反馈⑧，Level 0） ------------------------- */

/** 无明确耗时的步骤，错排时按此时长占位（分钟），仅用于排时间，仍可在卡片里改 */
export const DEFAULT_BLOCK_MINUTES = 25;

/**
 * 从一段文本里取第一个钟点，换算成"一天内的分钟数"（0..1439）；识别不了返回 null。
 * 支持：下午3:15 / 下午3点15分 / 上午9点 / 中午12点 / 晚上8点 / 裸写 3:15。
 */
export function parseClockMinutes(text: string): number | null {
  if (!text) return null;
  const m = text.match(/(凌晨|早上|上午|中午|下午|晚上)?\s*(\d{1,2})\s*(?:[:：]\s*(\d{1,2})|点(?:\s*(\d{1,2})\s*分?)?)?/);
  if (!m) return null;
  let h = Number(m[2]);
  const min = m[3] != null ? Number(m[3]) : m[4] != null ? Number(m[4]) : 0;
  if (h > 24 || min > 59) return null;
  const period = m[1];
  if (period) {
    // 下午/晚上/中午的 1-11 点 +12；上午/早上/凌晨的 12 点归零
    if ((period === '下午' || period === '晚上' || period === '中午') && h < 12) h += 12;
    if ((period === '上午' || period === '早上' || period === '凌晨') && h === 12) h = 0;
  }
  if (h === 24) h = 0;
  return h * 60 + min;
}

/** 分钟数（0..1439）格式化回中文钟点：915 → "下午3:15"，900 → "下午3点"。 */
export function formatClockMinutes(total: number): string {
  const m = ((Math.round(total) % 1440) + 1440) % 1440;
  const h24 = Math.floor(m / 60);
  const mm = m % 60;
  const period = h24 < 6 ? '凌晨' : h24 < 9 ? '早上' : h24 < 12 ? '上午' : h24 === 12 ? '中午' : h24 < 18 ? '下午' : '晚上';
  let h12 = h24 % 12;
  if (h12 === 0) h12 = 12;
  return mm ? `${period}${h12}:${String(mm).padStart(2, '0')}` : `${period}${h12}点`;
}

/** 把标题里等于 oldMin 的钟点替换成 newMin（优先替换开头 [时间] 前缀，其次内联钟点）。 */
function replaceClockInTitle(title: string, oldMin: number, newMin: number): string {
  const bracket = title.match(/^\[([^\]]+)\]\s*/);
  if (bracket && parseClockMinutes(bracket[1]) === oldMin) {
    return `[${formatClockMinutes(newMin)}] ${title.slice(bracket[0].length)}`.trim();
  }
  const inline = title.match(CLOCK_RE);
  if (inline && parseClockMinutes(inline[0]) === oldMin) {
    return title.replace(inline[0], formatClockMinutes(newMin));
  }
  return title;
}

export interface StaggerItem {
  title: string;
  minutes: number | null;
}
export interface BusyInterval {
  start: number; // 分钟数
  end: number;
}
export interface StaggerResult {
  /** 与输入等长、调整过钟点后的新标题 */
  titles: string[];
  /** 实际被顺延的步骤数（0 表示本就不冲突） */
  changedCount: number;
}

/**
 * 自动错开：让带钟点的步骤按各自耗时顺序排布，且避开已有待办占用的时间段。
 * 纯规则、可预测；只改标题里的 [时间] 前缀，不新增字段（真正的时间轴属 M2B）。
 * 无钟点的步骤原样返回，绝不臆造时间。
 */
export function staggerPlanTitles(
  items: StaggerItem[],
  occupied: BusyInterval[] = [],
  defaultMin = DEFAULT_BLOCK_MINUTES,
): StaggerResult {
  const merged: BusyInterval[] = [];
  occupied
    .filter((iv) => Number.isFinite(iv.start) && iv.end > iv.start)
    .sort((a, b) => a.start - b.start)
    .forEach((iv) => {
      const last = merged[merged.length - 1];
      if (last && iv.start <= last.end) last.end = Math.max(last.end, iv.end);
      else merged.push({ start: iv.start, end: iv.end });
    });
  // 起点 t 若落在已占用区间内，顺延到该区间结束
  const freeFrom = (t: number): number => {
    for (const iv of merged) {
      if (t >= iv.start && t < iv.end) t = iv.end;
      else if (iv.start > t) break;
    }
    return t;
  };

  const order = items
    .map((it, i) => ({ i, start: parseClockMinutes(it.title) }))
    .filter((x): x is { i: number; start: number } => x.start != null)
    .sort((a, b) => a.start - b.start || a.i - b.i);

  const titles = items.map((it) => it.title);
  let prevEnd = -1;
  let changedCount = 0;
  for (const cur of order) {
    const dur = items[cur.i].minutes ?? defaultMin;
    let t = Math.max(cur.start, prevEnd);
    t = freeFrom(t);
    if (t !== cur.start) {
      changedCount += 1;
      titles[cur.i] = replaceClockInTitle(items[cur.i].title, cur.start, t);
    }
    prevEnd = t + dur;
  }
  return { titles, changedCount };
}

/**
 * 解析多步计划；不足两条时返回空数组或单条（调用方据此回退到单条沉淀）。
 * 启发式：若存在多个列表块，且只有最后一块带具体钟点、前面的块都不带，则只取最后一块
 * （对应"先讲通用方法 1/2/3，再给今天下午 3:00/3:15/3:20 具体安排"的常见结构，避免重复计数）。
 */
export function parseActionSteps(content: string): ActionStepDraft[] {
  const lines = (content ?? '').replace(/\r\n?/g, '\n').split('\n');
  interface Block { ordered: boolean; steps: ActionStepDraft[] }
  const blocks: Block[] = [];
  let cur: Block | null = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { cur = null; continue; }
    const om = line.match(ORDERED_RE);
    const bm = !om ? line.match(BULLET_RE) : null;
    if (!om && !bm) { cur = null; continue; } // 普通行打断列表块
    const ordered = !!om;
    const inner = (om ? om[1] : bm![1]);
    const step = cleanStep(inner);
    if (!step) continue;
    if (!cur || cur.ordered !== ordered) {
      cur = { ordered, steps: [] };
      blocks.push(cur);
    }
    cur.steps.push(step);
  }

  const nonEmpty = blocks.filter((b) => b.steps.length > 0);
  let picked: Block[];
  if (nonEmpty.length >= 2) {
    const last = nonEmpty[nonEmpty.length - 1];
    const earlier = nonEmpty.slice(0, -1);
    const hasClock = (b: Block) => b.steps.some((s) => !!s.timeHint && /\d/.test(s.timeHint));
    if (hasClock(last) && earlier.every((b) => !hasClock(b))) {
      picked = [last];
    } else {
      picked = nonEmpty;
    }
  } else {
    picked = nonEmpty;
  }

  return picked.flatMap((b) => b.steps).slice(0, MAX_STEPS);
}
