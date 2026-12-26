/**
 * ics-calendar — 时之环 M4「学习闭环」A 段：本地 ICS 只读解析（纯函数，无 IO、无写口）。
 *
 * 纪律（开工卡 §2.A）：
 * - 本片按**会话**使用 ICS：解析结果只返回给 renderer 暂存，主进程不留槽、不落业务库、不写日志。
 * - 支持：单次全天事件（VALUE=DATE）、UTC 定时事件（结尾 Z）。
 * - 不支持的一律**显式标注**（RRULE 重复规则、无法准确解释的时区 TZID/浮游时间、DURATION 复杂形式），
 *   绝不静默展开、错移日期或猜测为占用。
 * - 透明（TRANSP:TRANSPARENT）与已取消（STATUS:CANCELLED）的事件不计作冲突。
 * - DTEND 按 iCalendar 规范为**排他**端点；全天事件缺 DTEND 时按 RFC 5545 取「开始日 + 1 天」。
 *
 * 参照 RFC 5545 §3.6.1（VEVENT）、§3.1（内容行折叠）、§3.3.5（DATE-TIME）、§3.3.4（DATE）。
 * https://www.rfc-editor.org/rfc/rfc5545.html
 */

/** 单条规范化日程（已按本片能力边界归一） */
export interface IcsEvent {
  uid: string;
  title: string;
  /** 全天事件为 'YYYY-MM-DD'；定时事件为该事件时区的本地墙钟 ISO 串（UTC 事件已换算为本地） */
  start: string;
  /** 排他端点；与 start 同口径。缺省时按 RFC 规则补齐 */
  end: string | null;
  allDay: boolean;
  /** true = 已按本片规则解析为可比较时间；false = 含未支持特性，只展示不参与约束 */
  interpretable: boolean;
  /** 未支持特性的固定中文说明（interpretable=false 时非空） */
  unsupportedReason: string | null;
  status: 'confirmed' | 'tentative' | 'cancelled';
  transparent: boolean;
  /** 是否计入时间约束/冲突：透明、已取消、未支持特性均不计 */
  counted: boolean;
}

export interface IcsParseResult {
  ok: true;
  /** 来源标记（文件名），仅作展示，不落库 */
  sourceMark: string;
  events: IcsEvent[];
  /** 需要向用户明示的提示（未支持特性、被跳过的条目等），固定文案 */
  notices: string[];
}

export interface IcsParseError {
  ok: false;
  code: 'ERR_ICS_PARSE_FAILED' | 'ERR_ICS_EMPTY' | 'ERR_ICS_TOO_MANY_ENTRIES';
}

/** 条目上限：超过即整体拒绝（明确上限，而不是静默截断） */
export const ICS_MAX_EVENTS = 200;

/** 时间约束回看/前看窗口（天）：只对最近日程给约束，避免长尾日程噪声 */
export const ICS_CONSTRAINT_HORIZON_DAYS = 7;

/* ── 内部工具 ─────────────────────────────────────────────── */

/** RFC 5545 §3.1 折叠行展开：去掉 CRLF(或 LF) 后紧跟的**单个**线性空白 */
function unfoldLines(text: string): string[] {
  const unfolded = text.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '');
  return unfolded.split(/\r\n|\n|\r/);
}

/** RFC 5545 §3.3.11 TEXT 转义还原（SUMMARY 等） */
function unescapeText(v: string): string {
  return v
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

/** 解析单条内容行 `NAME;P=V;P="V":value`。冒号可能出现在带引号参数内，取**第一个**不在引号内的冒号 */
function parseProp(line: string): Prop | null {
  let inQuote = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { inQuote = !inQuote; continue; }
    if (ch === ':' && !inQuote) { colon = i; break; }
  }
  if (colon < 0) return null;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const segs = head.split(';');
  const name = (segs.shift() ?? '').trim().toUpperCase();
  if (!name) return null;
  const params: Record<string, string> = {};
  for (const seg of segs) {
    const eq = seg.indexOf('=');
    if (eq < 0) continue;
    const k = seg.slice(0, eq).trim().toUpperCase();
    const v = seg.slice(eq + 1).trim().replace(/^"|"$/g, '');
    if (k) params[k] = v;
  }
  return { name, params, value };
}

/** 无效日期哨兵：用恒假比较避免引入 NaN 比较分支 */
const INVALID_MS = -8640000000000000;

/** 解析 iCalendar 日期/日期时间。返回 epoch ms；无法准确解释返回 null（由调用方标注未支持） */
function parseIcsDate(value: string, params: Record<string, string>): { ms: number; allDay: boolean; datePart?: string; invalidDate?: boolean } | null {
  const v = value.trim();
  const isDateValue = (params.VALUE ?? '').toUpperCase() === 'DATE';
  // 全天：VALUE=DATE 或 8 位纯数字（YYYYMMDD）
  if (isDateValue || /^\d{8}$/.test(v)) {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
    if (!m) return null;
    const [, Y, Mo, D] = m;
    // P12 日期语义：全天项保留日历日期原串 YYYY-MM-DD，**不经过 Date 对象**，
    // 跨时区（含负时区）始终显示同一天。ms 仅用于需要绝对时刻的比较，不用于展示。
    const datePart = `${Y}-${Mo}-${D}`;
    const ms = Date.UTC(Number(Y), Number(Mo) - 1, Number(D));
    // 非法日期（如 20260230）经 Date.UTC 会溢出到别的日子——判为无法解析，
    // 不归一成「看起来合理」的日期（契约 §2：非法日期不归一）。
    const back = Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : '';
    // 非法日历日（如 20260230）经 Date.UTC 会溢出：标 unsupported（ms=INVALID_MS），
    // 但保留原始 datePart 供展示——不归一成别的日子（契约 §2）。
    if (back !== datePart) return { ms: INVALID_MS, allDay: true, datePart, invalidDate: true };
    return { ms, allDay: true, datePart };
  }
  // 定时：YYYYMMDDTHHMMSS（可带 Z）。秒可省（RFC 允许 T HHMM）
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/.exec(v);
  if (!m) return null;
  const [, Y, Mo, D, H, Mi, S, Z] = m;
  const utc = Date.UTC(Number(Y), Number(Mo) - 1, Number(D), Number(H), Number(Mi), S ? Number(S) : 0);
  if (!Number.isFinite(utc)) return null;
  // P12 反例：定时项同样可能写非法日期（如 20260230T120000Z）。Date.UTC 会把
  // 2 月 30 日溢出成 3 月 2 日并当作合法占用——必须像全天项一样先做往返校验，
  // 溢出即标 unsupported，绝不归一成另一个日子再计入占用。
  const roundTrip = new Date(utc);
  const sameDate = roundTrip.getUTCFullYear() === Number(Y)
    && roundTrip.getUTCMonth() + 1 === Number(Mo)
    && roundTrip.getUTCDate() === Number(D)
    && roundTrip.getUTCHours() === Number(H)
    && roundTrip.getUTCMinutes() === Number(Mi)
    && roundTrip.getUTCSeconds() === (S ? Number(S) : 0);
  if (!sameDate) return { ms: INVALID_MS, allDay: false, invalidDate: true };
  if (Z) return { ms: utc, allDay: false };
  // 无 Z：浮游时间或带 TZID。本片无时区库，除「可准确解释」外一律交给调用方标注未支持。
  if (params.TZID) return null; // 未知时区：不猜测
  return { ms: INVALID_MS, allDay: false }; // 浮游时间：同样不猜测
}

/** 浮游/TZID 时间的 epoch 计算：本片不解释，返回 null */
function floatingUnsupported(): number {
  return INVALID_MS;
}

/** 简单 ISO 8601 时长（P[n]D / P[n]DT[n]H[n]M[n]S，含周忽略）→ ms；不支持返回 null */
function parseSimpleDuration(v: string): number | null {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim().toUpperCase());
  if (!m) return null;
  const d = Number(m[1] ?? 0), h = Number(m[2] ?? 0), mi = Number(m[3] ?? 0), s = Number(m[4] ?? 0);
  const ms = ((d * 24 + h) * 60 + mi) * 60000 + s * 1000;
  return Number.isFinite(ms) ? ms : null;
}

const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));

/** epoch ms → 本地墙钟 ISO 串（秒级），用于界面展示与排序 */
function toLocalIso(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** epoch ms → 'YYYY-MM-DD'（本地） */
function toLocalDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * P12 日期语义：日历日字符串加 N 天（**纯字符串/UTC 运算，不经本地时区**）。
 * 用于全天项的排他结束日（RFC 5545：开始日 + 1 日历日）。
 */
function addCalendarDays(datePart: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datePart);
  if (!m) return datePart;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days);
  return new Date(ms).toISOString().slice(0, 10);
}

/** 判断一个 'YYYY-MM-DD' 是否为合法日历日（不归一、不猜测）。 */
function isCalendarDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(ms).toISOString().slice(0, 10) === s;
}

/* ── 主解析入口 ───────────────────────────────────────────── */

/**
 * 解析 ICS 文本为规范化日程。纯函数：不读盘、不联网、不写库、不打日志。
 * 解析失败返回稳定码（ERR_ICS_*），由 IPC 层映射固定文案。
 */
export function parseIcsCalendar(input: { text: string; fileName: string }): IcsParseResult | IcsParseError {
  const lines = unfoldLines(input.text ?? '');
  if (!/\bBEGIN:VCALENDAR\b/i.test(lines.join('\n'))) {
    return { ok: false, code: 'ERR_ICS_PARSE_FAILED' };
  }

  const events: IcsEvent[] = [];
  const notices: string[] = [];
  let inEvent = false;
  let inAlarm = false;
  let veventCount = 0;

  let uid = '';
  let summary = '';
  let dtstart: { ms: number; allDay: boolean; datePart?: string } | null = null;
  let dtstartRaw: { value: string; params: Record<string, string> } | null = null;
  let dtend: { ms: number; allDay: boolean; datePart?: string; invalidDate?: boolean } | null = null;
  // P12 反例：DTEND 存在但无法解释（未知 TZID / 浮游时间）时，不能当作「缺 DTEND」
  // 再按缺省规则补一个结束时间——那会把一段说不清的时间静默算成占用。
  // 用 present + parsed 两个事实区分「没写」与「写了但解释不了」。
  let dtendPresent = false;
  let dtendUnparseable = false;
  let durationMs: number | null = null;
  let status: IcsEvent['status'] = 'confirmed';
  let transparent = false;
  let hasRrule = false;
  let hasRecurrenceId = false;

  const flush = (): void => {
    if (!inEvent) return;
    veventCount += 1;
    try {
      if (!dtstart) {
        notices.push('有 1 条日程缺少 DTSTART，已跳过');
        return;
      }
      if (hasRrule) {
        notices.push(`「${summary || '未命名日程'}」含重复规则（RRULE），本版不展开重复实例，仅按首次出现展示、不计入时间约束`);
      }
      if (hasRecurrenceId) {
        notices.push(`「${summary || '未命名日程'}」是重复实例的单次改期（RECURRENCE-ID），本版按独立条目展示`);
      }
      // P12 日期语义（契约 §2）：
      // - 全天项保留日历日期原串（datePart），不经 Date 对象；跨时区显示一致。
      // - 排他结束日：DTEND 用其 datePart；缺省按「开始日 + 1 日历日」字符串加法。
      // - 定时项仍用绝对毫秒（UTC 事件），本地墙钟展示。
      const startPart = dtstart.datePart ?? (dtstart.allDay ? toLocalDate(dtstart.ms) : null);
      let endPart: string | null = null;
      if (dtstart.allDay) {
        if (dtend && dtend.datePart && dtend.ms !== INVALID_MS) {
          // DTEND 写了且是可解释的合法日历日 → 用它的原串。
          endPart = dtend.datePart;
        } else if (!dtendPresent) {
          // 只有「根本没写 DTEND」才按 RFC 排他规则补次日——这是要保留的正例。
          endPart = startPart && isCalendarDate(startPart) ? addCalendarDays(startPart, 1) : null;
        }
        // dtendPresent && 解释不了 → endPart 保持 null，最终 end 统一为 null。
      }
      let endMs: number | null = dtend ? dtend.ms : null;
      // P12 反例：DTEND 写了但解释不了（未知 TZID / 浮游时间）时，绝不当成「缺 DTEND」
      // 去走缺省补齐——那会把一段说不清的时间静默算成占用。只有**根本没写** DTEND
      // 才允许按 DURATION 或「开始 + 1 日历日 / 同一时刻」补齐。
      const endDerivable = !dtendUnparseable;
      if (endDerivable) {
        if (endMs === null && durationMs !== null) endMs = dtstart.ms + durationMs;
        if (endMs === null) endMs = dtstart.allDay ? dtstart.ms + 86400000 : dtstart.ms;
      }

      const startInterpretable = dtstart.ms !== INVALID_MS;
      const endInterpretable = !dtendPresent
        || (dtend !== null && dtend.ms !== INVALID_MS);
      const interpretable = startInterpretable && endInterpretable;
      const counted = interpretable && status !== 'cancelled' && !transparent && !hasRrule;

      events.push({
        uid: uid || `ics-${veventCount}`,
        title: summary || '未命名日程',
        start: dtstart.allDay ? (startPart ?? toLocalDate(dtstart.ms)) : toLocalIso(dtstart.ms),
        // 显式写了 DTEND 但解释不了 → 统一 end=null（契约 v1.1），不回退 start、
        // 更不能用 INVALID_MS 走 toLocalDate/toLocalIso 产出 -271821 哨兵时间。
        // 只有根本没写 DTEND、且 start 本身可解释时，才保留原来的回退展示。
        end: dtendUnparseable
          ? null
          : dtstart.allDay
            ? (endPart ?? startPart ?? (endMs !== null && endMs !== INVALID_MS ? toLocalDate(endMs) : null))
            : (endMs !== null && endMs !== INVALID_MS ? toLocalIso(endMs) : null),
        allDay: dtstart.allDay,
        interpretable,
        unsupportedReason: interpretable
          ? null
          : '日期或时区无法准确解释（非法日期/浮游时间/未知 TZID），本版不当作占用',
        status,
        transparent,
        counted,
      });
    } finally {
      uid = ''; summary = ''; dtstart = null; dtstartRaw = null; dtend = null;
      dtendPresent = false; dtendUnparseable = false;
      durationMs = null; status = 'confirmed'; transparent = false; hasRrule = false; hasRecurrenceId = false;
    }
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const up = line.toUpperCase();
    if (up === 'BEGIN:VALARM') { inAlarm = true; continue; }
    if (up === 'END:VALARM') { inAlarm = false; continue; }
    if (inAlarm) continue; // 提醒组件与本片无关
    if (up === 'BEGIN:VEVENT') { inEvent = true; continue; }
    if (up === 'END:VEVENT') { flush(); inEvent = false; continue; }
    if (!inEvent) continue; // VCALENDAR/其他组件的属性不收

    const prop = parseProp(line);
    if (!prop) continue;
    switch (prop.name) {
      case 'UID': uid = prop.value.trim(); break;
      case 'SUMMARY': summary = unescapeText(prop.value).trim(); break;
      case 'DTSTART': {
        const p = parseIcsDate(prop.value, prop.params);
        if (!p) {
          notices.push(`「${summary || '未命名日程'}」的开始时间格式本版无法解析，已跳过该条`);
        }
        dtstart = p;
        dtstartRaw = { value: prop.value, params: prop.params };
        break;
      }
      case 'DTEND': {
        dtendPresent = true;
        dtend = parseIcsDate(prop.value, prop.params);
        // 「写了但解释不了」有两种返回：未知 TZID → null；浮游时间/非法日期 →
        // 带 INVALID_MS 的对象。两种都必须置位，否则全天项会掉进「缺 DTEND 补次日」
        // 的分支、定时项会用 INVALID_MS 走 toLocalIso 产出 -271821 哨兵时间。
        if (!dtend || dtend.ms === INVALID_MS) dtendUnparseable = true;
        break;
      }
      case 'DURATION': durationMs = parseSimpleDuration(prop.value); break;
      case 'STATUS': {
        const s = prop.value.trim().toUpperCase();
        status = s === 'CANCELLED' ? 'cancelled' : s === 'TENTATIVE' ? 'tentative' : 'confirmed';
        break;
      }
      case 'TRANSP': transparent = prop.value.trim().toUpperCase() === 'TRANSPARENT'; break;
      case 'RRULE': hasRrule = true; break;
      case 'RECURRENCE-ID': hasRecurrenceId = true; break;
      default: break; // 其余属性（LOCATION/DESCRIPTION/ATTENDEE…）本片不收
    }
    void dtstartRaw;
  }
  // 容错：文件缺 END:VEVENT 时也要收尾最后一条
  flush();

  if (veventCount === 0) return { ok: false, code: 'ERR_ICS_PARSE_FAILED' };
  if (veventCount > ICS_MAX_EVENTS) return { ok: false, code: 'ERR_ICS_TOO_MANY_ENTRIES' };
  if (events.length === 0) return { ok: false, code: 'ERR_ICS_EMPTY' };

  return { ok: true, sourceMark: input.fileName, events, notices };
}

/* ── 时间约束推导 ─────────────────────────────────────────── */

export interface IcsConstraint {
  level: 'info' | 'warning';
  /** 面向用户的固定句式文案（含来源标记） */
  text: string;
  eventId: string;
}

/**
 * 从规范化日程里推导**一条**实际影响安排的时间约束（开工卡 §2.A 第三点）。
 * 规则确定性：在窗口期内取**最近**一个即将到来的可计占用事件；
 *   - 定时事件 → 「距开始剩余准备窗口」；
 *   - 全天事件 → 「今天/近期有全天事项」。
 * 没有可计事件返回 null（保持安静，不编造约束）。
 */
export function deriveIcsConstraint(
  events: IcsEvent[],
  now: Date,
  sourceMark: string,
): IcsConstraint | null {
  const nowMs = now.getTime();
  const horizonMs = ICS_CONSTRAINT_HORIZON_DAYS * 86400000;
  let best: { ev: IcsEvent; ms: number } | null = null;
  for (const ev of events) {
    if (!ev.counted || !ev.interpretable) continue;
    let startMs: number;
    if (ev.allDay) {
      if (!isCalendarDate(ev.start)) continue;
      // P12 日期语义：全天项按日历日比较——用 UTC 午夜毫秒统一口径（仅为比较，
      // 不用于展示）； calendars 日 `YYYY-MM-DD` 字典序即日历序，不经本地构造。
      startMs = Date.parse(`${ev.start}T00:00:00Z`);
    } else {
      startMs = new Date(ev.start.replace(' ', 'T')).getTime();
    }
    if (!Number.isFinite(startMs)) continue;
    if (startMs < nowMs - 86400000) continue; // 已开始超过一天的不提示
    if (startMs > nowMs + horizonMs) continue; // 窗口外不提示
    if (!best || startMs < best.ms) best = { ev, ms: startMs };
  }
  if (!best) return null;
  const { ev, ms } = best;
  if (ev.allDay) {
    const isToday = toLocalDate(nowMs) === ev.start;
    return {
      level: 'info',
      eventId: ev.uid,
      text: isToday
        ? `今天有全天事项「${ev.title}」（来源：${sourceMark}），安排时请避开其占用的时间段`
        : `${ev.start} 有全天事项「${ev.title}」（来源：${sourceMark}），临近安排时请留意`,
    };
  }
  const diffMs = ms - nowMs;
  const hours = diffMs / 3600000;
  const remain = hours >= 1
    ? `约 ${Math.round(hours)} 小时`
    : `约 ${Math.max(1, Math.round(diffMs / 60000))} 分钟`;
  return {
    level: hours <= 24 ? 'warning' : 'info',
    eventId: ev.uid,
    text: `距「${ev.title}」开始还剩${remain}（${ev.start.replace('T', ' ').slice(0, 16)}，来源：${sourceMark}），安排前请预留准备窗口`,
  };
}

void floatingUnsupported;
