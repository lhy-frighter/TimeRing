/**
 * TimePlanBoard — T1 时间规划（日 / 周 / 月）。
 *
 * 把“打算什么时候做”和“实际做了多久”放在行动旁边，但**不替代行动本身**：
 * 行动仍是内核对象，排期只是本机覆盖层（见 lib/action-schedule.ts）。
 * 日程只读接入已授权的 ICS 来源；外部日程不可拖动、不写入来源。
 *
 * 退回后收紧的几处口径：
 * - 时间轴是完整 00:00–24:00；跨午夜排期/日程在两天各画一段，并参与冲突判定。
 * - 月视图同样可拖动改期（保留时刻与时长），不是只读缩略。
 * - 已结算（或行动已完成）的排期进历史查看态：不可拖动、不可再“开始做”，
 *   要改只能走显式修正并留原因；计时中的排期不能静默移除，只能显式归档。
 * - 任何本机写入失败都如实回显，不假装保存成功。
 * - 排期编辑器默认时长可来自经验召回的显式采纳（只作默认值，不改行动）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { AnyObject } from '@growth-partner/kernel';
import { IconCheck, IconNow } from './icons';
import { objectTitle } from '../lib/format';
import {
  addLocalDays, archiveActionPlan, buildTimePlanReview, correctSettledPlan, formatMinutes,
  getEstimateHint, getEstimateHintEntry, isRunningPlan, isSettledPlan, loadActionPlans, loadArchivedPlans,
  localDateKey, moveActionPlan, parseEstimatedMinutes, removeActionPlan, scheduleAction, startActionTiming,
  startOfLocalDay, type ActionPlan, type EstimateHint,
} from '../lib/action-schedule';

type ViewMode = 'day' | 'week' | 'month';

/** 只用到 dragstart/drop 上的这几个字段，不依赖完整 DragEvent 类型。 */
type DragEventLike = {
  dataTransfer?: { getData?: (format: string) => string; setData?: (format: string, data: string) => void } | null;
};

interface ExternalEvent {
  id: string;
  title: string;
  start: string;
  end: string | null;
  allDay: boolean;
}

interface ScheduleBridge {
  /** 只读回已授权来源；不调用 icsRead（那是用户点“导入”才触发的文件选择与登记）。 */
  sourceSchedule?: () => Promise<{ ok?: boolean; sources?: Array<{ sourceId: string; displayName: string; items?: Array<{ itemId: string; title: string; start: string; end: string | null; allDay: boolean; counted: boolean }> }> }>;
}

function scheduleBridge(): ScheduleBridge | null {
  const api = (window as unknown as { electronAPI?: { gpData?: unknown } }).electronAPI;
  const gp = api?.gpData as ScheduleBridge | undefined;
  if (!gp) return null;
  const out: ScheduleBridge = {};
  if (typeof gp.sourceSchedule === 'function') out.sourceSchedule = gp.sourceSchedule.bind(gp);
  return out;
}

/** 完整一天：00:00–24:00。轴长 24 小时，容器内滚动。 */
const HOUR_START = 0;
const HOUR_END = 24;
const SLOT_MINUTES = 30;
const SLOT_HEIGHT = 26;
const HOUR_PX = (60 / SLOT_MINUTES) * SLOT_HEIGHT;
const DAY_MINUTES = 24 * 60;
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const DURATIONS = [15, 25, 30, 45, 60, 90, 120, 180];

const btn: CSSProperties = {
  border: '1px solid var(--color-divider)', background: 'transparent', cursor: 'pointer',
  borderRadius: 'var(--radius-input)', padding: '2px 9px', minHeight: '24px',
  fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)',
};

function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function fmtTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function fmtRange(startISO: string, endISO: string): string {
  return `${fmtTime(startISO)}–${fmtTime(endISO)}`;
}

function monthTitle(date: Date): string {
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long' });
}

function weekTitle(date: Date): string {
  const start = startOfLocalDay(date);
  const monday = addLocalDays(start, -((start.getDay() + 6) % 7));
  const sunday = addLocalDays(monday, 6);
  return `${monday.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })} – ${sunday.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}`;
}

function dayTitle(date: Date): string {
  return date.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
}

function isoAt(date: Date, hour: number, minute: number): string {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute, 0, 0).toISOString();
}

/** 投放点稳定键：小时/分钟都补零，拖放提示与 data-slot 用同一套。 */
function slotKey(day: Date, hour: number, minute: number): string {
  return `${localDateKey(day)}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** datetime-local 需要本地时间；存档是 UTC ISO，不能直接切字符串。 */
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day}T${hh}:${mm}`;
}

/** 本地日界（不用 86400000，避免夏令时那天算错）。 */
function dayBounds(day: Date): { start: number; end: number } {
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, 0, 0, 0);
  const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 0, 0, 0, 0);
  return { start: start.getTime(), end: next.getTime() };
}

/**
 * 一段绝对时间在某一天的可见片段（分钟，0–1440）。
 * 跨午夜的事件/排期因此能在两天各画一段，而不是被整天过滤掉。
 */
function segmentOnDay(startMs: number, endMs: number, day: Date): { from: number; to: number } | null {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  const { start, end } = dayBounds(day);
  const from = Math.max(startMs, start);
  const to = Math.min(endMs, end);
  if (to <= from) return null;
  return { from: (from - start) / 60_000, to: (to - start) / 60_000 };
}

function eventEnd(ev: ExternalEvent): number {
  const start = Date.parse(ev.start);
  if (ev.end && Number.isFinite(Date.parse(ev.end))) return Date.parse(ev.end);
  return start + 30 * 60_000;
}

interface TimePlanBoardProps {
  actions: AnyObject[];
  onStartAction?: (action: AnyObject) => boolean | Promise<boolean>;
  scheduleRequest?: string | null;
  onScheduleOpened?: () => void;
  onOpenSyllabus?: () => void;
}

export function TimePlanBoard({ actions, onStartAction, scheduleRequest, onScheduleOpened, onOpenSyllabus }: TimePlanBoardProps) {
  const [view, setView] = useState<ViewMode>('week');
  const [anchor, setAnchor] = useState(() => startOfLocalDay(new Date()));
  const [plans, setPlans] = useState<Record<string, ActionPlan>>(() => loadActionPlans());
  const [archivedCount, setArchivedCount] = useState(() => loadArchivedPlans().length);
  const [events, setEvents] = useState<ExternalEvent[]>([]);
  const [calendarNote, setCalendarNote] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formStart, setFormStart] = useState('');
  const [formMinutes, setFormMinutes] = useState('30');
  const [formActual, setFormActual] = useState('');
  const [formReason, setFormReason] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  /** 非空时说明当前默认时长来自哪条经验参考（真实耗时低于排期下限时也要说清）。 */
  const [formHint, setFormHint] = useState<EstimateHint | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  /**
   * 拖动中的排期 id 必须同步可读：drop 与 dragstart 可能落在同一个任务里
   * （合成拖放、辅助工具、快速拖放），此时 state 还没提交，闭包里是 null，
   * 就会把整次拖动静默丢掉。ref 立即写入，state 只负责高亮等渲染效果。
   */
  const dragIdRef = useRef<string | null>(null);
  const [dropHint, setDropHint] = useState('');
  const [tick, setTick] = useState(0);
  const [calendarTick, setCalendarTick] = useState(0);
  const formRef = useRef<HTMLInputElement>(null);
  const savedAction = useRef<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const refreshPlans = useCallback(() => {
    setPlans(loadActionPlans());
    setArchivedCount(loadArchivedPlans().length);
  }, []);

  useEffect(() => {
    const onChange = () => refreshPlans();
    window.addEventListener('gp:action-schedule-changed', onChange);
    const timer = window.setInterval(() => setTick((n) => n + 1), 30_000);
    return () => {
      window.removeEventListener('gp:action-schedule-changed', onChange);
      window.clearInterval(timer);
    };
  }, [refreshPlans]);

  useEffect(() => {
    const onChange = () => setCalendarTick((n) => n + 1);
    window.addEventListener('gp:calendar-sources-changed', onChange);
    return () => window.removeEventListener('gp:calendar-sources-changed', onChange);
  }, []);

  useEffect(() => {
    let alive = true;
    async function load() {
      const bridge = scheduleBridge();
      if (!bridge) {
        if (alive) setCalendarNote('本机没有可读的日程来源。');
        return;
      }
      const list: ExternalEvent[] = [];
      const seen = new Set<string>();
      try {
        if (bridge.sourceSchedule) {
          const res = await bridge.sourceSchedule();
          for (const source of res?.sources ?? []) {
            for (const item of source.items ?? []) {
              if (item.counted === false) continue;
              const key = `${item.title}|${item.start}`;
              if (seen.has(key)) continue;
              seen.add(key);
              list.push({ id: `src:${source.sourceId}:${item.itemId}`, title: item.title, start: item.start, end: item.end, allDay: item.allDay });
            }
          }
        }
      } catch {
        if (alive) setCalendarNote('日程暂时读不到；排期本身不受影响。');
      }
      if (alive) {
        setEvents(list);
        if (!list.length) setCalendarNote('还没有读到已授权的日程。你仍可以给行动排期。');
        else setCalendarNote('');
      }
    }
    void load();
    return () => { alive = false; };
  }, [calendarTick]);

  /** 打开日/周视图时滚到有意义的位置：今天看当前时刻，其它日子看 07:00。 */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const now = new Date();
    const isToday = localDateKey(anchor) === localDateKey(now);
    const targetMinute = view !== 'month' && isToday ? (now.getHours() * 60 + now.getMinutes() - 60) : 7 * 60;
    // 日期头与「全天」行是 sticky 的，会盖住最上面约 54px；滚动时把这部分让出来，
    // 否则目标时刻正好被压在表头下面，看起来像「从下一个整点才开始」。
    const headRow = el.querySelector('.gp-plan-days');
    const allDayRow = el.querySelector('.gp-plan-allday');
    const sticky = (headRow ? headRow.getBoundingClientRect().height : 0)
      + (allDayRow ? allDayRow.getBoundingClientRect().height : 0);
    el.scrollTop = Math.max(0, (Math.max(0, targetMinute) / 60) * HOUR_PX - sticky);
  }, [view, anchor]);

  // 从清单底部保存后，定位到新时段。仅响应本次保存，不干扰拖动、轮询或切换视图。
  useEffect(() => {
    const id = savedAction.current;
    if (!id) return;
    savedAction.current = null;
    const block = document.querySelector<HTMLElement>(`[data-testid="gp-plan-block-${CSS.escape(id)}"]`);
    block?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    block?.focus({ preventScroll: true });
  }, [plans]);

  const actionById = useMemo(() => new Map(actions.map((a) => [a.id, a])), [actions]);
  const statusOf = useCallback((id: string): string => {
    const action = actionById.get(id) as Record<string, unknown> | undefined;
    return String(action?.action_status ?? '');
  }, [actionById]);
  const openActions = useMemo(() => actions.filter((a) => {
    const r = a as Record<string, unknown>;
    return r.status === 'active' && r.action_status !== 'done' && r.action_status !== 'cancelled';
  }), [actions]);
  const unscheduled = useMemo(() => openActions.filter((a) => !plans[a.id]).slice(0, 8), [openActions, plans]);

  /** 已结算或行动已完成 → 历史查看态：不可拖动、不可重新开始。 */
  const locked = useCallback((plan: ActionPlan): boolean => {
    const status = statusOf(plan.action_id);
    return isSettledPlan(plan) || status === 'done' || status === 'cancelled';
  }, [statusOf]);

  const conflicted = useMemo(() => {
    const set = new Map<string, string[]>();
    function mark(id: string, other: string) {
      const arr = set.get(id) ?? [];
      arr.push(other);
      set.set(id, arr);
    }
    // 找不到对应行动的排期是孤儿（行动被取消/擦除/移出清单）：它不参与冲突，
    // 否则用户会在今天看到一条根本点不开的“幽灵冲突”。
    const planList = Object.values(plans).filter((p) => actionById.has(p.action_id));
    for (let i = 0; i < planList.length; i += 1) {
      const aStart = Date.parse(planList[i].planned_start);
      const aEnd = Date.parse(planList[i].planned_end);
      if (!Number.isFinite(aStart) || !Number.isFinite(aEnd)) continue;
      // 已结算的历史不再参与冲突提示：过去的重叠不是需要现在处理的事
      const aHistory = locked(planList[i]);
      for (let j = i + 1; j < planList.length; j += 1) {
        if (aHistory && locked(planList[j])) continue;
        const bStart = Date.parse(planList[j].planned_start);
        const bEnd = Date.parse(planList[j].planned_end);
        if (!Number.isFinite(bStart) || !Number.isFinite(bEnd)) continue;
        if (overlaps(aStart, aEnd, bStart, bEnd)) {
          mark(planList[i].action_id, planList[j].action_id);
          mark(planList[j].action_id, planList[i].action_id);
        }
      }
      if (aHistory) continue;
      for (const ev of events) {
        if (ev.allDay) continue;
        const start = Date.parse(ev.start);
        if (!Number.isFinite(start)) continue;
        if (overlaps(aStart, aEnd, start, eventEnd(ev))) mark(planList[i].action_id, ev.id);
      }
    }
    return set;
  }, [plans, events, locked, actionById]);

  const review = useMemo(() => buildTimePlanReview(
    actions.map((a) => {
      const r = a as Record<string, unknown>;
      return {
        id: a.id,
        title: objectTitle(r),
        estimated_cost: (r.estimated_cost as string | null) ?? null,
        action_status: String(r.action_status ?? ''),
        due_date: (r.due_date as string | null) ?? null,
        completed_at: (r.completed_at as string | null) ?? null,
        parent_goal_id: (r.parent_goal_id as string | null) ?? null,
      };
    }),
  ), [actions, plans, tick]);

  const days = useMemo(() => {
    if (view === 'day') return [anchor];
    if (view === 'week') {
      const monday = addLocalDays(anchor, -((anchor.getDay() + 6) % 7));
      return Array.from({ length: 7 }, (_, i) => addLocalDays(monday, i));
    }
    const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
    const gridStart = addLocalDays(first, -((first.getDay() + 6) % 7));
    return Array.from({ length: 42 }, (_, i) => addLocalDays(gridStart, i));
  }, [anchor, view]);

  /** 该天可见的排期片段（含跨午夜的另一半）；行动已不在视图里的孤儿排期不画。 */
  function plansOn(day: Date): Array<{ plan: ActionPlan; from: number; to: number }> {
    const out: Array<{ plan: ActionPlan; from: number; to: number }> = [];
    for (const plan of Object.values(plans)) {
      if (!actionById.has(plan.action_id)) continue;
      const seg = segmentOnDay(Date.parse(plan.planned_start), Date.parse(plan.planned_end), day);
      if (!seg) continue;
      out.push({ plan, from: seg.from, to: seg.to });
    }
    return out.sort((a, b) => a.from - b.from);
  }

  function eventsOn(day: Date): Array<{ ev: ExternalEvent; from: number; to: number }> {
    const out: Array<{ ev: ExternalEvent; from: number; to: number }> = [];
    for (const ev of events) {
      if (ev.allDay) continue;
      const start = Date.parse(ev.start);
      if (!Number.isFinite(start)) continue;
      const seg = segmentOnDay(start, eventEnd(ev), day);
      if (!seg) continue;
      out.push({ ev, from: seg.from, to: seg.to });
    }
    return out.sort((a, b) => a.from - b.from);
  }

  function allDayEventsOn(day: Date): ExternalEvent[] {
    const key = localDateKey(day);
    return events.filter((e) => e.allDay && localDateKey(e.start) === key);
  }

  /** 同一天里互相重叠的排期必须分栏，否则后画的块会把前一块完全盖住、点不到。 */
  function layoutPlans(day: Date): Map<string, { lane: number; laneCount: number }> {
    const list = plansOn(day).map((p) => ({ id: p.plan.action_id, s: p.from, e: p.to }));
    const out = new Map<string, { lane: number; laneCount: number }>();
    const done = new Set<string>();
    for (const seed of list) {
      if (done.has(seed.id)) continue;
      const cluster: typeof list = [];
      const queue = [seed];
      done.add(seed.id);
      while (queue.length) {
        const cur = queue.shift()!;
        cluster.push(cur);
        for (const other of list) {
          if (done.has(other.id)) continue;
          if (overlaps(cur.s, cur.e, other.s, other.e)) {
            done.add(other.id);
            queue.push(other);
          }
        }
      }
      cluster.sort((a, b) => a.s - b.s);
      const laneEnds: number[] = [];
      const laneOf = new Map<string, number>();
      for (const item of cluster) {
        let lane = laneEnds.findIndex((end) => end <= item.s);
        if (lane < 0) { lane = laneEnds.length; laneEnds.push(item.e); } else { laneEnds[lane] = item.e; }
        laneOf.set(item.id, lane);
      }
      const laneCount = Math.max(1, laneEnds.length);
      for (const item of cluster) out.set(item.id, { lane: laneOf.get(item.id) ?? 0, laneCount });
    }
    return out;
  }

  function shift(dir: -1 | 1) {
    if (view === 'day') setAnchor((d) => addLocalDays(d, dir));
    else if (view === 'week') setAnchor((d) => addLocalDays(d, dir * 7));
    else setAnchor((d) => new Date(d.getFullYear(), d.getMonth() + dir, 1));
  }

  const openEditor = useCallback((actionId: string) => {
    const plan = plans[actionId];
    const action = actionById.get(actionId) as Record<string, unknown> | undefined;
    const hint = getEstimateHint(actionId);
    setEditingId(actionId);
    setFormError(null);
    setFormReason('');
    setFormHint(null);
    setFormActual(plan?.actual_minutes != null ? String(plan.actual_minutes) : '');
    if (plan) {
      setFormStart(toLocalInput(plan.planned_start));
      setFormMinutes(String(plan.estimated_minutes));
    } else {
      setFormStart(toLocalInput(isoAt(anchor, 9, 0)));
      setFormMinutes(String(hint ?? parseEstimatedMinutes(action?.estimated_cost as string | null | undefined, 30)));
      // 默认时长来自经验参考时，把「实际多久 → 为什么按这个值排」写在同一处。
      const entry = getEstimateHintEntry(actionId);
      if (entry) setFormHint(entry);
    }
    window.setTimeout(() => formRef.current?.focus(), 0);
  }, [actionById, anchor, plans]);

  // 由安排表点名打开，不依赖「未排期」列表的排序、标题或显示上限。
  useEffect(() => {
    if (!scheduleRequest) return;
    if (openActions.some((action) => action.id === scheduleRequest)) {
      openEditor(scheduleRequest);
      const plan = plans[scheduleRequest];
      if (plan) setAnchor(startOfLocalDay(new Date(plan.planned_start)));
    } else {
      setBoardError('这条行动已结束或已移除，请重新选择。');
    }
    onScheduleOpened?.();
  }, [scheduleRequest, openActions, openEditor, onScheduleOpened, plans]);

  function reportError(message: string | null) {
    setBoardError(message);
    setFormError(message);
  }

  function saveEditor() {
    if (!editingId) return;
    const plan = plans[editingId];
    if (plan && locked(plan)) {
      reportError('这条排期已经结算，改动请用「修正记录」并写明原因。');
      return;
    }
    const when = new Date(formStart);
    if (!Number.isFinite(when.getTime())) {
      reportError('开始时间不合法，请重新选择。');
      return;
    }
    const minutes = Math.max(5, Math.round(Number(formMinutes) || 30));
    const res = scheduleAction(editingId, when.toISOString(), minutes);
    if (!res.ok) {
      reportError(res.message);
      return;
    }
    reportError(null);
    setEditingId(null);
    savedAction.current = editingId;
    if (localDateKey(anchor) !== localDateKey(when)) setAnchor(startOfLocalDay(when));
    refreshPlans();
  }

  function submitCorrection() {
    if (!editingId) return;
    const when = new Date(formStart);
    if (!Number.isFinite(when.getTime())) {
      reportError('开始时间不合法，请重新选择。');
      return;
    }
    const actual = formActual.trim() === '' ? null : Number(formActual);
    if (actual != null && !Number.isFinite(actual)) {
      reportError('实际时长请填分钟数。');
      return;
    }
    const res = correctSettledPlan(editingId, {
      planned_start: when.toISOString(),
      estimated_minutes: Math.max(5, Math.round(Number(formMinutes) || 30)),
      actual_minutes: actual,
    }, formReason);
    if (!res.ok) {
      reportError(res.message);
      return;
    }
    reportError(null);
    setEditingId(null);
    refreshPlans();
  }

  function archiveEditorPlan() {
    if (!editingId) return;
    const res = archiveActionPlan(editingId, formReason);
    if (!res.ok) {
      reportError(res.message);
      return;
    }
    reportError(null);
    setEditingId(null);
    refreshPlans();
  }

  function removeEditorPlan() {
    if (!editingId) return;
    const res = removeActionPlan(editingId);
    if (!res.ok) {
      reportError(res.message);
      return;
    }
    reportError(null);
    setEditingId(null);
    refreshPlans();
  }

  async function startEditorPlan() {
    if (!editingId) return;
    const action = actionById.get(editingId);
    const ok = action && onStartAction ? await onStartAction(action) : true;
    if (ok === false) {
      reportError('没能把行动切到进行中，计时未开始。');
      return;
    }
    const res = startActionTiming(editingId);
    if (!res.ok) {
      reportError(res.message);
      return;
    }
    reportError(null);
    setEditingId(null);
    refreshPlans();
  }

  /** 正在被拖动的排期 id：优先读 dataTransfer，其次读同步 ref，最后才读 state。 */
  function draggedId(ev?: DragEventLike): string | null {
    const carried = ev && ev.dataTransfer && ev.dataTransfer.getData ? String(ev.dataTransfer.getData('text/plain') || '') : '';
    return carried || dragIdRef.current || dragId || null;
  }

  function endDrag() {
    dragIdRef.current = null;
    setDragId(null);
    setDropHint('');
  }

  function dropAt(ev: DragEventLike, target: Date, hour: number, minute: number) {
    const id = draggedId(ev);
    setDropHint('');
    endDrag();
    if (!id) return;
    const plan = plans[id];
    if (plan && locked(plan)) {
      reportError('已结算的排期不能拖动改期。');
      return;
    }
    const res = moveActionPlan(id, isoAt(target, hour, minute));
    if (!res.ok) reportError(res.message);
    else reportError(null);
    refreshPlans();
  }

  /** 月视图投放：保留原来的时刻与时长，只换日期。 */
  function dropOnDay(ev: DragEventLike, target: Date) {
    const id = draggedId(ev);
    setDropHint('');
    endDrag();
    if (!id) return;
    const plan = plans[id];
    if (plan && locked(plan)) {
      reportError('已结算的排期不能拖动改期。');
      return;
    }
    const old = plan ? new Date(plan.planned_start) : null;
    const when = old
      ? new Date(target.getFullYear(), target.getMonth(), target.getDate(), old.getHours(), old.getMinutes())
      : new Date(target.getFullYear(), target.getMonth(), target.getDate(), 9, 0);
    const res = moveActionPlan(id, when.toISOString());
    if (!res.ok) reportError(res.message);
    else reportError(null);
    refreshPlans();
  }

  function conflictText(): string[] {
    const out: string[] = [];
    for (const [id, others] of conflicted) {
      const action = actionById.get(id);
      if (!action) continue;
      const plan = plans[id];
      if (!plan || locked(plan)) continue;
      const otherNames = others.map((oid) => {
        const otherAction = actionById.get(oid);
        if (otherAction) return `「${objectTitle(otherAction as Record<string, unknown>)}」`;
        return events.find((e) => e.id === oid)?.title ?? '外部日程';
      });
      out.push(`「${objectTitle(action as Record<string, unknown>)}」与 ${otherNames.join('、')} 时间重叠`);
    }
    return out.slice(0, 3);
  }

  const visiblePlans = useMemo(() => {
    const seen = new Set<string>();
    for (const day of days) for (const item of plansOn(day)) seen.add(item.plan.action_id);
    return [...seen].map((id) => plans[id]).filter((p): p is ActionPlan => !!p);
    // plansOn 依赖 plans/days，这里显式列出避免 stale
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plans, days]);

  const conflicts = conflictText();
  const editingPlan = editingId ? plans[editingId] ?? null : null;
  const editingLocked = !!editingPlan && locked(editingPlan);
  const now = new Date();
  const nowMinute = now.getHours() * 60 + now.getMinutes();

  function renderPlanBlock(item: { plan: ActionPlan; from: number; to: number }, day: Date, compact = false, layout?: { lane: number; laneCount: number }) {
    const plan = item.plan;
    const action = actionById.get(plan.action_id);
    if (!action) return null;
    const isLocked = locked(plan);
    const running = isRunningPlan(plan);
    const topPx = (item.from / 60) * HOUR_PX;
    const heightPx = Math.max(compact ? 0 : 22, ((item.to - item.from) / 60) * HOUR_PX);
    const lane = layout?.lane ?? 0;
    const laneCount = layout?.laneCount ?? 1;
    const widthPct = 100 / laneCount;
    const isConflict = conflicted.has(plan.action_id) && !isLocked;
    const crossDay = item.to >= DAY_MINUTES - 0.01 && Date.parse(plan.planned_end) > dayBounds(day).end;
    const title = objectTitle(action as Record<string, unknown>);
    return (
      <button
        key={`${plan.action_id}:${localDateKey(day)}`}
        type="button"
        data-testid={`gp-plan-block-${plan.action_id}`}
        data-locked={isLocked ? 'true' : 'false'}
        draggable={!isLocked}
        onDragStart={(ev) => {
          if (isLocked) return;
          dragIdRef.current = plan.action_id;
          setDragId(plan.action_id);
          ev.dataTransfer?.setData('text/plain', plan.action_id);
        }}
        onDragEnd={endDrag}
        onClick={() => openEditor(plan.action_id)}
        className={`gp-plan-block${isConflict ? ' is-conflict' : ''}${running ? ' is-running' : ''}${isLocked ? ' is-done' : ''}${compact ? ' is-compact' : ''}${!compact && heightPx < 40 ? ' is-short' : ''}`}
        style={compact ? undefined : {
          top: `${topPx}px`,
          height: `${heightPx}px`,
          left: `calc(4px + ${lane * widthPct}%)`,
          width: `calc(${widthPct}% - 6px)`,
          right: 'auto',
        }}
        title={`${title} ${fmtRange(plan.planned_start, plan.planned_end)}${isConflict ? '（时间冲突）' : ''}${isLocked ? '（已结算）' : ''}`}
      >
        <span className="gp-plan-block-time">{fmtTime(plan.planned_start)}{crossDay ? '→次日' : ''}</span>
        <span className="gp-plan-block-title">{title}</span>
        {!compact && plan.actual_minutes != null && <span className="gp-plan-block-meta">实际 {formatMinutes(plan.actual_minutes)}</span>}
        {running && <span className="gp-plan-block-meta">计时中</span>}
      </button>
    );
  }

  return (
    <section className="gp-card gp-plan-board" aria-label="时间规划" data-testid="gp-time-plan">
      <div className="gp-plan-head">
        <div>
          <p className="gp-plan-eyebrow">时间规划</p>
          <h3 className="gp-plan-title">
            {view === 'day' ? dayTitle(anchor) : view === 'week' ? weekTitle(anchor) : monthTitle(anchor)}
          </h3>
          <p className="gp-plan-sub">
            排期保存在本机。导入的日历仅供查看。
          </p>
        </div>
        <div className="gp-plan-toolbar">
          <div className="gp-plan-segment" role="tablist" aria-label="时间视图">
            {(['day', 'week', 'month'] as ViewMode[]).map((mode) => (
              <button
                key={mode}
                role="tab"
                aria-selected={view === mode}
                data-testid={`gp-plan-view-${mode}`}
                className={view === mode ? 'is-active' : ''}
                onClick={() => setView(mode)}
              >
                {mode === 'day' ? '日' : mode === 'week' ? '周' : '月'}
              </button>
            ))}
          </div>
          <button style={btn} onClick={() => shift(-1)} aria-label="上一段">‹</button>
          <button style={btn} onClick={() => setAnchor(startOfLocalDay(new Date()))}>今天</button>
          <button style={btn} onClick={() => shift(1)} aria-label="下一段">›</button>
        </div>
      </div>

      <div className="gp-plan-stats">
        <span><IconNow size={14} /> 本段计划 {visiblePlans.length} 件</span>
        <span>合计 {formatMinutes(visiblePlans.reduce((sum, p) => sum + p.estimated_minutes, 0))}</span>
        <span>本周已结算 {review.completed_count} 件</span>
        {review.average_delta != null && (
          <span>平均偏差 {review.average_delta >= 0 ? '+' : ''}{review.average_delta} 分钟</span>
        )}
        {archivedCount > 0 && <span>已归档 {archivedCount} 条</span>}
      </div>

      {calendarNote && <p className="gp-plan-note">{calendarNote}</p>}
      {boardError && (
        <p className="gp-plan-note is-error" role="alert" data-testid="gp-plan-error">{boardError}</p>
      )}
      {conflicts.length > 0 && (
        <div className="gp-plan-conflicts" role="status" data-testid="gp-plan-conflicts">
          <strong>时间冲突</strong>
          <ul>{conflicts.map((text) => <li key={text}>{text}</li>)}</ul>
        </div>
      )}

      {view === 'month' ? (
        <div className="gp-plan-month" aria-label="月视图" data-testid="gp-plan-month">
          <div className="gp-plan-month-head">{WEEKDAYS.map((w) => <span key={w}>{w}</span>)}</div>
          <div className="gp-plan-month-grid">
            {days.map((day) => {
              const dayPlans = plansOn(day);
              const dayEvents = eventsOn(day);
              const outside = day.getMonth() !== anchor.getMonth();
              return (
                <div
                  key={localDateKey(day)}
                  className={`gp-plan-month-cell${outside ? ' is-outside' : ''}${localDateKey(day) === localDateKey(new Date()) ? ' is-today' : ''}${dropHint === localDateKey(day) ? ' is-drop' : ''}`}
                  data-date={localDateKey(day)}
                  onDragOver={(e) => { e.preventDefault(); setDropHint(localDateKey(day)); }}
                  onDragLeave={() => setDropHint('')}
                  onDrop={(e) => { e.preventDefault(); dropOnDay(e, day); }}
                >
                  <span className="gp-plan-month-date">{day.getDate()}</span>
                  <div className="gp-plan-month-items">
                    {dayPlans.map((item) => renderPlanBlock(item, day, true))}
                    {dayEvents.slice(0, 2).map(({ ev }) => (
                      <span key={ev.id} className="gp-plan-ext-chip" title={`${ev.title} ${fmtTime(ev.start)}`}>{ev.title || '（无标题日程）'}</span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div
          ref={scrollRef}
          className={`gp-plan-grid-wrap gp-plan-grid-wrap--${view}`}
          aria-label={view === 'day' ? '日视图' : '周视图'}
          data-testid={view === 'day' ? 'gp-plan-day' : 'gp-plan-week'}
        >
          <div className="gp-plan-days">
            <div className="gp-plan-gutter-head" />
            {days.map((day) => (
              <div key={localDateKey(day)} className={`gp-plan-day-head${localDateKey(day) === localDateKey(new Date()) ? ' is-today' : ''}`}>
                <span>{view === 'day' ? dayTitle(day) : `周${WEEKDAYS[(day.getDay() + 6) % 7]}`}</span>
                {view === 'week' && <strong>{day.getDate()}</strong>}
              </div>
            ))}
          </div>
          <div className="gp-plan-allday">
            <div className="gp-plan-gutter-head">全天</div>
            {days.map((day) => (
              <div key={localDateKey(day)} className={`gp-plan-allday-cell${localDateKey(day) === localDateKey(new Date()) ? ' is-today' : ''}`}>
                {allDayEventsOn(day).map((ev) => <span key={ev.id} className="gp-plan-ext-chip">{ev.title || '（无标题）'}</span>)}
                {eventsOn(day).length > 0 && <span className="gp-plan-ext-count">{eventsOn(day).length} 个日程</span>}
              </div>
            ))}
          </div>
          <div className="gp-plan-body">
            <div className="gp-plan-hours">
              {Array.from({ length: HOUR_END - HOUR_START }, (_, i) => (
                <div key={i} className="gp-plan-hour-label" style={{ height: `${HOUR_PX}px` }}>{String(HOUR_START + i).padStart(2, '0')}:00</div>
              ))}
            </div>
            {days.map((day) => {
              const layouts = layoutPlans(day);
              const isToday = localDateKey(day) === localDateKey(now);
              return (
              <div key={localDateKey(day)} className={`gp-plan-col${isToday ? ' is-today' : ''}`} data-day={localDateKey(day)}>
                {Array.from({ length: (HOUR_END - HOUR_START) * (60 / SLOT_MINUTES) }, (_, i) => {
                  const total = HOUR_START * 60 + i * SLOT_MINUTES;
                  const hour = Math.floor(total / 60);
                  const minute = total % 60;
                  return (
                    <div
                      key={i}
                      className={`gp-plan-slot${dropHint === slotKey(day, hour, minute) ? ' is-drop' : ''}`}
                      style={{ height: `${SLOT_HEIGHT}px` }}
                      data-slot={slotKey(day, hour, minute)}
                      onDragOver={(e) => { e.preventDefault(); setDropHint(slotKey(day, hour, minute)); }}
                      onDragLeave={() => setDropHint('')}
                      onDrop={(e) => { e.preventDefault(); dropAt(e, day, hour, minute); }}
                    />
                  );
                })}
                {eventsOn(day).map(({ ev, from, to }) => (
                  <div
                    key={ev.id}
                    className="gp-plan-ext-block"
                    style={{ top: `${(from / 60) * HOUR_PX}px`, height: `${Math.max(18, ((to - from) / 60) * HOUR_PX)}px` }}
                    title={`${ev.title} ${fmtTime(ev.start)}`}
                  >
                    <span>{ev.title || '（无标题日程）'}</span>
                    <small>{fmtTime(ev.start)}</small>
                  </div>
                ))}
                {isToday && (
                  <div className="gp-plan-now" style={{ top: `${(nowMinute / 60) * HOUR_PX}px` }} aria-hidden="true" />
                )}
                {plansOn(day).map((item) => renderPlanBlock(item, day, false, layouts.get(item.plan.action_id)))}
              </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="gp-plan-lower">
        <div className="gp-plan-unscheduled">
          <div className="gp-plan-list-head">
            <p className="gp-plan-section-label">还没排期的行动</p>
            {onOpenSyllabus && <button type="button" className="gp-text-link" onClick={onOpenSyllabus}>打开安排表</button>}
          </div>
          {unscheduled.length === 0 ? (
            <p className="gp-plan-empty">暂无待排期的行动。</p>
          ) : (
            <ul>
              {unscheduled.map((action) => {
                const r = action as Record<string, unknown>;
                const hint = getEstimateHint(action.id);
                return (
                  <li key={action.id}>
                    <span>{objectTitle(r)}</span>
                    <span className="gp-plan-unsched-meta">
                      {r.estimated_cost ? String(r.estimated_cost) : '时长未填'}
                      {hint != null ? ` · 参考 ${formatMinutes(hint)}` : ''}
                    </span>
                    <button type="button" className="gp-btn-ghost" onClick={() => openEditor(action.id)}>排期</button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <div className="gp-plan-review" data-testid="gp-time-plan-review">
          <p className="gp-plan-section-label">计划与实际</p>
          {review.completed_count === 0 ? (
            <p className="gp-plan-empty">开始并完成行动后，可在这里对比计划和实际用时。</p>
          ) : (
            <>
              <p className="gp-plan-review-total">
                本周计划 {formatMinutes(review.planned_minutes)} · 实际 {formatMinutes(review.actual_minutes)}
              </p>
              <ul>{review.lines.map((line) => <li key={line}>{line}</li>)}</ul>
              <p className="gp-plan-review-hint">这份时间账会跟着周复盘一起看，不用单独再记一遍。
                {review.untimed_count > 0 ? ` 另有 ${review.untimed_count} 件完成了但没有点“开始”，不计入实际用时。` : ''}
              </p>
            </>
          )}
        </div>
      </div>

      {editingId && (
        <div className="gp-plan-editor" role="dialog" aria-label="排期" data-testid="gp-time-plan-editor" data-locked={editingLocked ? 'true' : 'false'}>
          <div className="gp-plan-editor-card">
            <p className="gp-plan-eyebrow">{editingLocked ? '这条排期的记录' : '安排时间'}</p>
            <p className="gp-plan-editor-title">{(() => { const a = actionById.get(editingId); return a ? objectTitle(a as Record<string, unknown>) : '（行动已不在当前视图）'; })()}</p>

            {editingPlan && editingLocked && (
              <div className="gp-plan-detail" data-testid="gp-plan-detail">
                <p>计划 {fmtRange(editingPlan.planned_start, editingPlan.planned_end)}（{formatMinutes(editingPlan.estimated_minutes)}）</p>
                <p>
                  实际 {editingPlan.actual_minutes != null
                    ? formatMinutes(editingPlan.actual_minutes)
                    : '没有计时（完成时没点“开始”）'}
                  {editingPlan.actual_minutes != null && (
                    <> · 偏差 {editingPlan.actual_minutes - editingPlan.estimated_minutes >= 0 ? '+' : ''}{editingPlan.actual_minutes - editingPlan.estimated_minutes} 分钟</>
                  )}
                </p>
                <p className="gp-plan-detail-source" data-testid="gp-plan-detail-source">
                  出处：行动「{(() => { const a = actionById.get(editingPlan.action_id); return a ? objectTitle(a as Record<string, unknown>) : '（行动已不在当前视图）'; })()}」
                  {editingPlan.started_at ? ` · 开始于 ${new Date(editingPlan.started_at).toLocaleString('zh-CN')}` : ''}
                  {editingPlan.completed_at ? ` · 完成于 ${new Date(editingPlan.completed_at).toLocaleString('zh-CN')}` : ''}
                  {editingPlan.actual_minutes == null ? ' · 没有计时记录' : ''}
                </p>
                <p className="gp-plan-detail-note">已结算的排期不再参与冲突提示，也不会被普通改期覆盖。</p>
                {editingPlan.corrections && editingPlan.corrections.length > 0 && (
                  <ul className="gp-plan-corrections">
                    {editingPlan.corrections.map((c) => (
                      <li key={c.at}>
                        {new Date(c.at).toLocaleString('zh-CN')} 修正：{c.reason}（计划 {formatMinutes(c.before.estimated_minutes)} → {formatMinutes(c.after.estimated_minutes)}；实际 {c.before.actual_minutes == null ? '—' : formatMinutes(c.before.actual_minutes)} → {c.after.actual_minutes == null ? '—' : formatMinutes(c.after.actual_minutes)}）
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <label className="gp-plan-field">{editingLocked ? '计划开始（修正）' : '开始'}
              <input ref={formRef} type="datetime-local" value={formStart} onChange={(e) => setFormStart(e.target.value)} data-testid="gp-plan-form-start" />
            </label>
            <label className="gp-plan-field">{editingLocked ? '预计时长（修正）' : '预计'}
              {editingLocked ? (
                <input type="number" min={5} step={5} value={formMinutes} onChange={(e) => setFormMinutes(e.target.value)} data-testid="gp-plan-form-minutes" />
              ) : (
                <select value={formMinutes} onChange={(e) => setFormMinutes(e.target.value)} data-testid="gp-plan-form-minutes">
                  {[...new Set([...DURATIONS, Number(formMinutes) || 30])].sort((a, b) => a - b).map((m) => <option key={m} value={m}>{formatMinutes(m)}</option>)}
                </select>
              )}
            </label>
            {editingLocked && (
              <>
                <label className="gp-plan-field">实际时长（分钟）
                  <input type="number" min={0} step={1} value={formActual} onChange={(e) => setFormActual(e.target.value)} placeholder="留空表示没有计时" data-testid="gp-plan-form-actual" />
                </label>
                <label className="gp-plan-field">修正原因
                  <input value={formReason} onChange={(e) => setFormReason(e.target.value)} placeholder="例如：当时忘了点开始，实际做了 40 分钟" data-testid="gp-plan-form-reason" />
                </label>
              </>
            )}
            {!editingLocked && formHint ? (
              <p className="gp-plan-editor-hint" data-testid="gp-plan-hint-note">
                默认时长来自上次的经验参考：
                {formHint.source_actual_minutes != null
                  ? `上次实际用了 ${formHint.source_actual_minutes} 分钟`
                  : '上次的记录'}
                ；排期最短 {formatMinutes(formHint.minutes)}
                {formHint.source_actual_minutes != null && formHint.source_actual_minutes < formHint.minutes
                  ? `，所以按 ${formatMinutes(formHint.minutes)} 安排（历史实际用时不变）`
                  : `，采纳后按 ${formatMinutes(formHint.minutes)} 安排`}
                。这条默认值只影响还没排期的编辑框；已有排期不会被改写。
              </p>
            ) : null}
            {!editingLocked && (
              <p className="gp-plan-editor-hint">点「开始做」后才计时。</p>
            )}
            {formError && <p className="gp-plan-editor-error" role="alert" data-testid="gp-plan-form-error">{formError}</p>}
            <div className="gp-plan-editor-actions">
              {editingLocked ? (
                <button type="button" className="gp-btn-primary" onClick={submitCorrection} data-testid="gp-plan-correct-save"><IconCheck size={13} /> 保存修正</button>
              ) : (
                <button type="button" className="gp-btn-primary" onClick={saveEditor} data-testid="gp-plan-save"><IconCheck size={13} /> 保存排期</button>
              )}
              {editingPlan && !editingLocked && !isRunningPlan(editingPlan) && (
                <button type="button" className="gp-btn-ghost" onClick={() => void startEditorPlan()} data-testid="gp-plan-start">开始做</button>
              )}
              {editingPlan && !editingLocked && !isRunningPlan(editingPlan) && (
                <button type="button" className="gp-btn-ghost" onClick={removeEditorPlan} data-testid="gp-plan-remove">移除排期</button>
              )}
              {editingPlan && isRunningPlan(editingPlan) && (
                <>
                  <span className="gp-plan-editor-hint">正在计时；移除会丢掉已记下的时间。</span>
                  <label className="gp-plan-field">归档原因
                    <input value={formReason} onChange={(e) => setFormReason(e.target.value)} placeholder="例如：这件事不做了，保留已投入的时间" data-testid="gp-plan-form-reason" />
                  </label>
                  <button type="button" className="gp-btn-ghost" onClick={archiveEditorPlan} data-testid="gp-plan-archive">归档这条排期</button>
                </>
              )}
              <button type="button" className="gp-btn-ghost" onClick={() => { setEditingId(null); setFormError(null); }} data-testid="gp-plan-cancel">关闭</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
