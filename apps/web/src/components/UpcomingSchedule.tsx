// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage/IndexedDB），不具 hard-delete 资格。
// 复判裁决：本组件为**只读展示**——日程数据来自主进程授权通道，本组件不写任何存储。

/**
 * UpcomingSchedule — 时之环 M4「学习闭环」A 段 + 收口 §1：本地 ICS 只读导入 + 近期日程展示。
 *
 * 收口后的读取边界：通用会话投影已排除来源对象；本组件通过主进程**授权通道**
 * （gp:data:source-schedule / gp:data:ics-read）取得日程视图所需最少字段。
 * - 授权中的来源：冷重启后仍能从这里读回实际条目与时间约束（持久化证据投影）。
 * - 已撤销来源：主进程不再返回 → 界面即时停读，即使清理尚未收敛。
 * - 未授权来源：绝不出现。
 *
 * 纪律（开工卡 A + 收口卡）：
 * - 多来源并存：A、B 各自独立展示与撤销，互不影响。
 * - 只读：不 commitDomain、不建影子文件、不写业务库/日志；原文与文件路径不下发、不展示。
 * - 不确定的事明确提示：重复规则/未知时区经 notices 上浮，绝不静默展开或猜测占用。
 * - 取消选择或解析失败：保留原界面，错误用稳定码 + 固定文案。
 * - 没有导入任何日历时保持安静（只留一个不起眼的导入入口）。
 */
import { useEffect, useState } from 'react';

/** 主进程返回的规范化日程事件（已按 RFC 5545 处理排他 DTEND）。 */
interface IcsEventView {
  uid: string;
  title: string;
  start: string;
  end: string | null;
  allDay: boolean;
  interpretable: boolean;
  unsupportedReason: string | null;
  status: string | null;
  transparent: boolean;
  counted: boolean;
}

/** 一条实际影响安排的时间约束。 */
interface IcsConstraintView {
  level: 'info' | 'warning';
  eventId: string;
  text: string;
}

interface IcsReadOk {
  ok: true;
  canceled: boolean;
  fileName: string;
  sourceMark: string;
  events: IcsEventView[];
  notices: string[];
  constraint: IcsConstraintView | null;
  source?: {
    sourceId: string;
    accountId: string;
    scopes: readonly string[];
    displayName: string;
    version: string;
    /** P12：导入回执与冷重启读回同一口径。 */
    purpose?: string;
    connectionState?: 'active' | 'disabled';
  };
  cursor?: { sourceId: string; contractVersion: number; version: string; itemCount: number; readAt: string };
  items?: Array<{ itemId: string; title: string; start: string; counted: boolean }>;
}
interface IcsReadErr { ok: false; code: string; message: string }
type IcsReadResult = IcsReadOk | IcsReadErr;

interface SourceRevokeOk {
  ok: true;
  revoked: boolean;
  alreadyRevoked: boolean;
  sourceId: string;
  invalidatedScopes: readonly string[];
  voidedCursor: boolean;
  clearedRanges: readonly string[];
  /** 持久化证据的清理结果：completed 仅在擦除回执核验通过后返回。 */
  cleanup?: 'completed' | 'pending';
  cleanupError?: string | null;
}
interface SourceRevokeErr { ok: false; code: string; message: string }
type SourceRevokeResult = SourceRevokeOk | SourceRevokeErr;

/** M4 收口 §1：授权通道返回的持久化来源（规范化最小条目）。 */
interface SourceScheduleOk {
  ok: true;
  sources: Array<{
    sourceId: string;
    displayName: string;
    version: string;
    scopes: readonly string[];
    items: Array<{
      itemId: string; title: string; start: string; end: string | null;
      allDay: boolean; counted: boolean; unsupportedReason: string | null;
    }>;
  }>;
}
interface SourceScheduleErr { ok: false; code: string; message: string }
type SourceScheduleResult = SourceScheduleOk | SourceScheduleErr;

/** 一个已授权来源的日程视图（界面渲染与撤销的最小单位）。 */
interface SourceScheduleView {
  sourceId: string;
  displayName: string;
  version: string;
  /** 授权范围（只读展示，如 calendar.events.read）。 */
  scopes: readonly string[];
  events: IcsEventView[];
  notices: string[];
  constraint: IcsConstraintView | null;
  /** 是否来自持久化证据（冷重启读回），用于界面标注。 */
  fromPersisted: boolean;
  /** P12：三态正交口径（撤销 > 停用 > 正常），界面唯一状态展示。 */
  status?: 'active' | 'disabled' | 'revoked';
  /** P12：这条来源连接被用于什么（用途读回，不写死在组件里）。 */
  purpose?: string;
}

/** P12：来源只读清单返回体（含停用/撤销/清理状态与用途）。 */
interface SourceListOk {
  ok: true;
  sources: Array<{
    sourceId: string;
    scopes: readonly string[];
    status: 'active' | 'disabled' | 'revoked';
    consentState: 'granted' | 'revoked';
    connectionState: 'active' | 'disabled';
    cleanupState: 'none' | 'pending' | 'completed' | 'failed';
    purpose: string;
  }>;
}
interface SourceListErr { ok: false; code: string; message: string }
type SourceListResult = SourceListOk | SourceListErr;

/** P12：连接停用/启用返回体。 */
interface SourceConnectionOk { ok: true; sourceId: string; connectionState: 'active' | 'disabled'; unchanged: boolean }
interface SourceConnectionErr { ok: false; code: string; message: string }
type SourceConnectionResult = SourceConnectionOk | SourceConnectionErr;

function icsBridge(): {
  icsRead: () => Promise<IcsReadResult>;
  sourceRevoke: (sourceId: string) => Promise<SourceRevokeResult>;
  sourceSchedule?: () => Promise<SourceScheduleResult>;
  sourceList?: () => Promise<SourceListResult>;
  sourceDisable?: (sourceId: string) => Promise<SourceConnectionResult>;
  sourceEnable?: (sourceId: string) => Promise<SourceConnectionResult>;
} | null {
  const api = (window as unknown as { electronAPI?: { gpData?: unknown } }).electronAPI;
  const gp = api?.gpData as {
    icsRead?: () => Promise<IcsReadResult>;
    sourceRevoke?: (sourceId: string) => Promise<SourceRevokeResult>;
    sourceSchedule?: () => Promise<SourceScheduleResult>;
    sourceList?: () => Promise<SourceListResult>;
    sourceDisable?: (sourceId: string) => Promise<SourceConnectionResult>;
    sourceEnable?: (sourceId: string) => Promise<SourceConnectionResult>;
  } | undefined;
  if (!gp || typeof gp.icsRead !== 'function' || typeof gp.sourceRevoke !== 'function') return null;
  return {
    icsRead: gp.icsRead.bind(gp),
    sourceRevoke: gp.sourceRevoke.bind(gp),
    sourceSchedule: typeof gp.sourceSchedule === 'function' ? gp.sourceSchedule.bind(gp) : undefined,
    sourceList: typeof gp.sourceList === 'function' ? gp.sourceList.bind(gp) : undefined,
    sourceDisable: typeof gp.sourceDisable === 'function' ? gp.sourceDisable.bind(gp) : undefined,
    sourceEnable: typeof gp.sourceEnable === 'function' ? gp.sourceEnable.bind(gp) : undefined,
  };
}

/** P12：把三态状态翻成固定中文口径，界面与回执用词一致。 */
const STATUS_LABEL: Record<string, string> = {
  active: '正常授权',
  disabled: '连接已停用',
  revoked: '授权已撤销',
};

const BTN: React.CSSProperties = {
  border: '1px solid var(--color-divider)', background: 'transparent', cursor: 'pointer',
  borderRadius: 'var(--radius-input)', padding: '2px 8px',
  fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)',
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** P12：全天项的 start/end 是 YYYY-MM-DD 日历日原串。手工拆出「M月D日 周X」，不构造 Date。 */
function formatAllDayCalendarDate(datePart: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datePart);
  if (!m) return datePart;
  const [, Y, Mo, D] = m;
  // 用 UTC 正午构造仅用于取星期，避免任何时区把日期退回前一天。
  const weekday = new Date(Date.UTC(Number(Y), Number(Mo) - 1, Number(D), 12)).getUTCDay();
  const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return `${Number(Mo)}月${Number(D)}日 ${names[weekday]}`;
}

function formatWhen(ev: IcsEventView): string {
  // P12 日期语义：全天项保留日历日原串，跨时区始终显示同一天；
  // 绝不走 new Date('YYYY-MM-DD') → toLocaleDateString（负时区会退回前一天）。
  if (ev.allDay) return `${formatAllDayCalendarDate(ev.start)}（全天）`;
  const d = new Date(ev.start);
  if (Number.isNaN(d.getTime())) return ev.start;
  const date = d.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric', weekday: 'short' });
  const time = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  return `${date} ${time}`;
}

/** 从规范化条目派生一条「实际影响安排」的时间约束（最近一个计入约束的将来条目）。 */
function deriveConstraint(events: IcsEventView[]): IcsConstraintView | null {
  const now = Date.now();
  const upcoming = events
    .filter((ev) => ev.counted && ev.interpretable)
    .map((ev) => ({
      ev,
      // P12：全天项按日历日（UTC 午夜）比较，定时项按绝对毫秒；口径与内核一致。
      t: ev.allDay ? Date.parse(`${ev.start}T00:00:00Z`) : new Date(ev.start).getTime(),
    }))
    .filter((x) => !Number.isNaN(x.t) && x.t >= now - DAY_MS && x.t <= now + 7 * DAY_MS)
    .sort((a, b) => a.t - b.t)[0];
  if (!upcoming) return null;
  const hours = Math.max(0, Math.round((upcoming.t - now) / (60 * 60 * 1000)));
  const when = formatWhen(upcoming.ev);
  return {
    level: 'info',
    eventId: upcoming.ev.uid,
    text: `距「${upcoming.ev.title}」开始还剩约 ${hours} 小时（${when}），安排前请预留准备窗口`,
  };
}

function notifyCalendarSourcesChanged(): void {
  window.dispatchEvent(new CustomEvent('gp:calendar-sources-changed'));
}

export function UpcomingSchedule() {
  const [sources, setSources] = useState<SourceScheduleView[]>([]);
  const [openIds, setOpenIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 撤销回执：显式区分「界面即时失效」与「持久化清理」，不夸大已清理范围。 */
  const [revoked, setRevoked] = useState<SourceRevokeOk | null>(null);

  // M4 收口 §1 + P12：冷重启后读回来源。sourceSchedule 只给 active 来源的条目
  // （停用即时停读）；sourceList 给全部来源的三态与用途，界面据此显示停用来源
  // 并提供「启用」入口，撤销来源只读身份不再读条目。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const bridge = icsBridge();
      if (!bridge || !bridge.sourceSchedule) return;
      try {
        const [listRes, schedRes] = await Promise.all([
          bridge.sourceList ? bridge.sourceList() : Promise.resolve(null),
          bridge.sourceSchedule(),
        ]);
        if (cancelled) return;
        const statusById = new Map<string, { status: SourceScheduleView['status']; purpose: string }>();
        if (listRes && listRes.ok) {
          for (const s of listRes.sources) {
            statusById.set(s.sourceId, { status: s.status, purpose: s.purpose });
          }
        }
        const restored: SourceScheduleView[] = [];
        if (schedRes && schedRes.ok) {
          for (const s of schedRes.sources) {
            const events: IcsEventView[] = (s.items || []).map((it) => ({
              uid: it.itemId, title: it.title, start: it.start, end: it.end,
              allDay: !!it.allDay, interpretable: true, unsupportedReason: it.unsupportedReason,
              status: null, transparent: false, counted: !!it.counted,
            }));
            const meta = statusById.get(s.sourceId) || { status: 'active' as const, purpose: '' };
            restored.push({
              sourceId: s.sourceId, displayName: s.displayName, version: s.version,
              scopes: s.scopes,
              events, notices: [], constraint: deriveConstraint(events), fromPersisted: true,
              status: meta.status, purpose: meta.purpose,
            });
          }
        }
        // 停用/撤销来源不在 schedule 里，但从 list 补一条只显示状态的记录，
        // 让「启用」入口可见；撤销来源只读身份、不提供启用。
        if (listRes && listRes.ok) {
          for (const s of listRes.sources) {
            if (s.status === 'active' || restored.some((v) => v.sourceId === s.sourceId)) continue;
            restored.push({
              sourceId: s.sourceId, displayName: s.sourceId, version: '', scopes: s.scopes,
              events: [], notices: [], constraint: null, fromPersisted: true,
              status: s.status, purpose: s.purpose,
            });
          }
        }
        if (restored.length > 0) setSources(restored);
      } catch { /* 冷重启读回失败保持安静，用户仍可重新导入 */ }
    })();
    return () => { cancelled = true; };
  }, []);

  async function handleSelect() {
    const bridge = icsBridge();
    if (!bridge || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await bridge.icsRead();
      // 取消选择：保留原界面，不清空已有日程
      if (res.ok && res.canceled) return;
      if (!res.ok) {
        setError(`${res.message}（${res.code}）`);
        return;
      }
      if (!res.source) {
        setError('读取日历失败，请重试。（ERR_ICS_READ_FAILED）');
        return;
      }
      // 多来源并存：同 sourceId 覆盖，不同 sourceId 追加（A、B 可同时可读）。
      const view: SourceScheduleView = {
        sourceId: res.source.sourceId,
        displayName: res.source.displayName,
        version: res.source.version,
        scopes: res.source.scopes,
        events: res.events,
        notices: res.notices,
        constraint: res.constraint,
        fromPersisted: false,
        // P12：导入回执自带用途与连接状态，界面口径与冷重启读回一致。
        status: res.source.connectionState === 'disabled' ? 'disabled' : 'active',
        purpose: res.source.purpose || '',
      };
      setSources((prev) => [...prev.filter((s) => s.sourceId !== view.sourceId), view]);
      setRevoked(null);
      notifyCalendarSourcesChanged();
    } catch {
      setError('读取日历失败，请重试。（ERR_ICS_READ_FAILED）');
    } finally {
      setBusy(false);
    }
  }

  /** 撤销来源：授权立即失效（主进程授权通道不再返回该来源）→ 界面即时停读。 */
  async function handleRevoke(sourceId: string) {
    const bridge = icsBridge();
    if (!bridge || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await bridge.sourceRevoke(sourceId);
      if (!res.ok) {
        setError(`${res.message}（${res.code}）`);
        return;
      }
      // 界面即时失效：立刻停止展示该来源的约束与日程（其余来源不受影响）。
      setSources((prev) => prev.filter((s) => s.sourceId !== sourceId));
      setOpenIds((prev) => prev.filter((id) => id !== sourceId));
      setRevoked(res);
      notifyCalendarSourcesChanged();
    } catch {
      setError('撤销来源失败，请重试。（ERR_SOURCE_REVOKE_FAILED）');
    } finally {
      setBusy(false);
    }
  }

  /** P12：停用/启用连接——可逆开关，与授权/擦除正交，不触发清理。 */
  async function handleToggleConnection(sourceId: string, intent: 'disable' | 'enable') {
    const bridge = icsBridge();
    const fn = intent === 'disable' ? bridge?.sourceDisable : bridge?.sourceEnable;
    if (!bridge || !fn || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fn(sourceId);
      if (!res.ok) {
        setError(`${res.message}（${res.code}）`);
        return;
      }
      const state = res.connectionState;
      setSources((prev) => prev.map((s) => (s.sourceId === sourceId
        ? { ...s, status: state }
        : s)));
      // 停用后即时停条目展示；启用后需要从 schedule 重读回条目。
      if (intent === 'enable' && bridge.sourceSchedule) {
        try {
          const sched = await bridge.sourceSchedule();
          if (sched.ok) {
            const fresh = sched.sources.find((x) => x.sourceId === sourceId);
            if (fresh) {
              const events: IcsEventView[] = (fresh.items || []).map((it) => ({
                uid: it.itemId, title: it.title, start: it.start, end: it.end,
                allDay: !!it.allDay, interpretable: true, unsupportedReason: it.unsupportedReason,
                status: null, transparent: false, counted: !!it.counted,
              }));
              setSources((prev) => prev.map((s) => (s.sourceId === sourceId
                ? { ...s, events, version: fresh.version, constraint: deriveConstraint(events), status: 'active' }
                : s)));
            }
          }
        } catch { /* 启用后重读失败保持状态，用户可刷新 */ }
      } else if (intent === 'disable') {
        setSources((prev) => prev.map((s) => (s.sourceId === sourceId
          ? { ...s, events: [], constraint: null }
          : s)));
      }
      notifyCalendarSourcesChanged();
    } catch {
      setError(`${intent === 'disable' ? '停用' : '启用'}连接失败，请重试。（ERR_SOURCE_CONNECTION_FAILED）`);
    } finally {
      setBusy(false);
    }
  }

  function toggleOpen(sourceId: string) {
    setOpenIds((prev) => (prev.includes(sourceId) ? prev.filter((x) => x !== sourceId) : [...prev, sourceId]));
  }

  return (
    <div style={{ marginBottom: 'var(--spacing-md)' }}>
      {revoked ? (
        <div
          role="status"
          id="gp-ics-revoked"
          style={{ marginBottom: 'var(--spacing-sm)', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}
        >
          已撤销来源 {revoked.sourceId}：授权失效、游标作废，界面不再显示该来源的时间约束。
          <span id="gp-ics-revoke-ranges">
            {' '}已清理：{revoked.clearedRanges.join(' / ') || '无'}；持久化证据清理：
            {revoked.cleanup === 'completed'
              ? '已完成（删除记录核验通过）'
              : revoked.cleanup === 'pending'
                ? '已受理（正在删除，核验通过后才记为完成）'
                : '待重试'}
            {revoked.cleanupError ? '（' + revoked.cleanupError + '）' : ''}
          </span>
        </div>
      ) : null}
      {sources.length === 0 ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
          <button type="button" onClick={handleSelect} disabled={busy} className="gp-btn-secondary" id="gp-ics-select">
            {busy ? '读取中…' : '导入本地日历（.ics）'}
          </button>
          <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
            只读查看近期时间约束，不会写入你的记录
          </span>
        </div>
      ) : (
        <div>
          {error ? (
            <div role="alert" style={{ marginBottom: 'var(--spacing-xs)', fontSize: 'var(--font-size-caption)', color: 'var(--color-danger, #b42318)' }}>
              {error}
            </div>
          ) : null}
          {sources.map((s, idx) => {
            const isOpen = openIds.includes(s.sourceId);
            const upcoming = s.events
              .filter((ev) => ev.interpretable)
              .filter((ev) => {
                // P12：全天项按日历日 UTC 午夜比较，定时项按绝对毫秒；跨时区同一天。
                const t = ev.allDay ? Date.parse(`${ev.start}T00:00:00Z`) : new Date(ev.start).getTime();
                if (Number.isNaN(t)) return false;
                const now = Date.now();
                return t >= now - DAY_MS && t <= now + 7 * DAY_MS;
              })
              .sort((a, b) => a.start.localeCompare(b.start))
              .slice(0, 8);
            return (
              <div
                key={s.sourceId}
                data-source-block={s.sourceId}
                style={{ marginBottom: 'var(--spacing-sm)', paddingBottom: 'var(--spacing-xs)', borderBottom: '1px solid var(--color-divider)' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={() => toggleOpen(s.sourceId)}
                    aria-expanded={isOpen}
                    className="gp-btn-secondary"
                    id={idx === 0 ? 'gp-ics-toggle' : undefined}
                    data-ics-toggle={s.sourceId}
                  >
                    近期日程（{upcoming.length}）
                  </button>
                  <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                    来源：{s.displayName}
                    <span
                      id={idx === 0 ? 'gp-ics-source-id' : undefined}
                      data-source-id={s.sourceId}
                    >
                      {' '}· 标识 {s.sourceId} · 版本 {s.version} · 范围 {s.scopes.join(' / ')}
                    </span>
                    {s.fromPersisted ? '（已从本机库读回）' : ''}
                  </span>
                  <span
                    data-ics-status={s.sourceId}
                    id={idx === 0 ? 'gp-ics-status' : undefined}
                    style={{ fontSize: 'var(--font-size-caption)', color: s.status === 'active' ? 'var(--color-text-muted)' : 'var(--color-danger, #b42318)' }}
                  >
                    {STATUS_LABEL[s.status || 'active'] || '正常授权'}
                  </span>
                  {s.purpose ? (
                    <span data-ics-purpose={s.sourceId} style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                      用途：{s.purpose}
                    </span>
                  ) : null}
                  {s.status === 'disabled' ? (
                    <button
                      type="button"
                      onClick={() => { void handleToggleConnection(s.sourceId, 'enable'); }}
                      disabled={busy}
                      style={BTN}
                      data-ics-enable={s.sourceId}
                      id={idx === 0 ? 'gp-ics-enable' : undefined}
                    >
                      {busy ? '启用中…' : '启用连接'}
                    </button>
                  ) : s.status === 'active' ? (
                    <button
                      type="button"
                      onClick={() => { void handleToggleConnection(s.sourceId, 'disable'); }}
                      disabled={busy}
                      style={BTN}
                      data-ics-disable={s.sourceId}
                      id={idx === 0 ? 'gp-ics-disable' : undefined}
                    >
                      {busy ? '停用中…' : '停用连接'}
                    </button>
                  ) : null}
                  <button type="button" onClick={() => handleRevoke(s.sourceId)} disabled={busy} style={BTN} id={idx === 0 ? 'gp-ics-revoke' : undefined} data-ics-revoke={s.sourceId}>
                    {busy ? '撤销中…' : '撤销来源'}
                  </button>
                  <button type="button" onClick={() => setSources((prev) => prev.filter((x) => x.sourceId !== s.sourceId))} style={BTN} id={idx === 0 ? 'gp-ics-remove' : undefined} data-ics-remove={s.sourceId}>
                    移除
                  </button>
                  <button type="button" onClick={handleSelect} disabled={busy} style={BTN} id={idx === 0 ? 'gp-ics-reselect' : undefined}>
                    换一份
                  </button>
                </div>

                {s.constraint ? (
                  <div
                    role="status"
                    id={idx === 0 ? 'gp-ics-constraint' : undefined}
                    data-ics-constraint={s.sourceId}
                    style={{
                      marginTop: 'var(--spacing-sm)', padding: '6px 10px',
                      borderLeft: '3px solid var(--color-accent, var(--color-divider))',
                      background: 'var(--color-surface-raised, transparent)',
                      fontSize: 'var(--font-size-caption)', color: 'var(--color-text)',
                    }}
                  >
                    {s.constraint.text}
                  </div>
                ) : null}

                {s.notices.length > 0 ? (
                  <div style={{ marginTop: 'var(--spacing-xs)', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                    {s.notices.map((n, i) => <div key={i}>· {n}</div>)}
                  </div>
                ) : null}

                {isOpen ? (
                  <ul style={{ margin: 'var(--spacing-sm) 0 0', paddingLeft: '18px', fontSize: 'var(--font-size-caption)', color: 'var(--color-text)' }}>
                    {upcoming.length === 0 ? (
                      <li style={{ color: 'var(--color-text-muted)' }}>近 7 天没有可解释的日程条目。</li>
                    ) : (
                      upcoming.map((ev) => (
                        <li key={ev.uid || ev.start + ev.title} style={{ marginBottom: 2 }}>
                          {formatWhen(ev)} · {ev.title}
                          {ev.counted ? '' : '（不计入约束）'}
                        </li>
                      ))
                    )}
                  </ul>
                ) : null}
              </div>
            );
          })}
          <div style={{ marginTop: 'var(--spacing-xs)' }}>
            <button type="button" onClick={handleSelect} disabled={busy} style={BTN} data-ics-add="1">
              {busy ? '读取中…' : '导入本地日历（.ics）'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
