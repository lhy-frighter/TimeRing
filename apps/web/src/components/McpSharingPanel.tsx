import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { McpProposalInbox } from './McpProposalInbox';
import { loadActionPlans, type ActionPlan } from '../lib/action-schedule';
import {
  MCP_SHARING_EVENT,
  loadMcpSharing,
  localDayRange,
  localWeekRange,
  renameShare,
  resetMcpSharingSession,
  setExperienceShare,
  setKnowledgeShare,
  setShare,
  setWeekShare,
  sharingHealth,
  systemTimeZone,
  type McpSharingState,
} from '../lib/mcp-sharing';

interface McpToolSpec {
  name: string;
  title?: string;
  kind?: 'read' | 'draft';
  description?: string;
}

/** 权限档位（自主程度）：只读 / 建议 / 协作 / 自定义。由主进程按 tools + scope_mode 反推。 */
interface McpPresetSpec {
  key: string;
  label: string;
  tools: string[] | null;
  scope_mode: 'pool' | 'selected' | null;
  hint: string;
}

interface McpClientRow {
  id: string;
  name: string;
  enabled: boolean;
  tools: string[];
  scope_mode: 'pool' | 'selected';
  action_ids: string[];
  reflection_ids: string[];
  knowledge_unit_ids: string[];
  expires_at: string | null;
  long_term: boolean;
  legacy: boolean;
  created_at: string | null;
  last_access_at: string | null;
  has_credential: boolean;
  status?: 'active' | 'paused' | 'expired';
  token_protected?: boolean;
  shared_count?: number;
  renderer_ready?: boolean;
  scope_unsafe?: boolean;
  preset?: string;
}

interface McpStatusView {
  ok: boolean;
  enabled?: boolean;
  paired?: boolean;
  token_protected?: boolean;
  protected_storage_available?: boolean;
  endpoint?: string | null;
  port?: number | null;
  tool?: string;
  tools?: string[];
  last_access_at?: string | null;
  last_query_at?: string | null;
  last_error?: string | null;
  renderer_ready?: boolean;
  snapshot_age_ms?: number | null;
  shared_count?: number;
  clients?: McpClientRow[];
  code?: string;
}

interface McpBridge extends McpStatusView {
  token?: string | null;
  client?: McpClientRow;
}

interface GpDataBridge {
  mcpStatus: () => Promise<McpStatusView>;
  mcpEnable: () => Promise<McpBridge>;
  mcpDisable: () => Promise<McpStatusView>;
  mcpRotate: () => Promise<McpBridge>;
  mcpRevoke: () => Promise<McpStatusView>;
  mcpClients?: () => Promise<{
    ok?: boolean;
    clients?: McpClientRow[];
    tools?: McpToolSpec[];
    presets?: McpPresetSpec[];
    default_preset?: string;
  }>;
  mcpClientAdd?: (arg: unknown) => Promise<McpBridge>;
  mcpClientUpdate?: (arg: unknown) => Promise<{ ok?: boolean; client?: McpClientRow; code?: string }>;
  mcpClientPause?: (arg: unknown) => Promise<{ ok?: boolean; client?: McpClientRow; code?: string }>;
  mcpClientResume?: (arg: unknown) => Promise<{ ok?: boolean; client?: McpClientRow; code?: string }>;
  mcpClientRotate?: (arg: unknown) => Promise<McpBridge>;
  mcpClientRemove?: (arg: unknown) => Promise<{ ok?: boolean; code?: string }>;
  mcpStopAll?: () => Promise<{ ok?: boolean; code?: string }>;
}

function bridge(): GpDataBridge | null {
  const gp = (window as unknown as { electronAPI?: { gpData?: GpDataBridge } }).electronAPI?.gpData;
  return gp || null;
}

const panelStyle: React.CSSProperties = {
  border: 'var(--stroke-thin) solid var(--color-divider)',
  borderRadius: 'var(--radius-card)',
  padding: 'var(--spacing-md)',
  background: 'var(--color-paper)',
  display: 'grid',
  gap: 'var(--spacing-sm)',
};

const buttonStyle: React.CSSProperties = {
  padding: '6px 12px',
  borderRadius: 'var(--radius-pill)',
  border: 'var(--stroke-thin) solid var(--color-divider)',
  background: 'var(--color-paper)',
  color: 'var(--color-ink)',
  cursor: 'pointer',
};

const inputStyle: React.CSSProperties = {
  padding: '4px 8px',
  borderRadius: 'var(--radius-card)',
  border: 'var(--stroke-thin) solid var(--color-divider)',
  background: 'var(--color-paper)',
  color: 'var(--color-ink)',
};

const mutedStyle: React.CSSProperties = { color: 'var(--color-ink-soft)', fontSize: '0.86rem', lineHeight: 1.6 };
const tagStyle: React.CSSProperties = {
  fontSize: '0.72rem',
  padding: '0 6px',
  borderRadius: '999px',
  border: 'var(--stroke-thin) solid var(--color-divider)',
  color: 'var(--color-ink-soft)',
  lineHeight: 1.6,
};

const cardStyle: React.CSSProperties = {
  display: 'grid',
  gap: '6px',
  padding: '10px',
  border: 'var(--stroke-thin) solid var(--color-divider)',
  borderRadius: 'var(--radius-card)',
};

function shortTime(iso: string | null | undefined): string {
  if (!iso) return '还没有';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '还没有';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const EXPIRY_OPTIONS: Array<{ key: string; label: string }> = [
  { key: 'session', label: '仅本次（重启失效）' },
  { key: '24h', label: '24 小时' },
  { key: '7d', label: '7 天' },
  { key: '30d', label: '30 天' },
  { key: 'long', label: '长期（需你明确开启）' },
];

function expiryKeyOf(row: McpClientRow): string {
  if (row.long_term && !row.expires_at) return 'long';
  if (!row.expires_at) return 'session';
  const ms = Date.parse(row.expires_at) - Date.now();
  if (!Number.isFinite(ms)) return 'session';
  if (ms <= 26 * 3600_000) return '24h';
  if (ms <= 8 * 86400_000) return '7d';
  return '30d';
}

function expiryValueOf(key: string): { expires_at: string | null; long_term: boolean } {
  const now = Date.now();
  if (key === 'long') return { expires_at: null, long_term: true };
  if (key === 'session') return { expires_at: null, long_term: false };
  const days = key === '24h' ? 1 : key === '7d' ? 7 : 30;
  return { expires_at: new Date(now + days * 86400_000).toISOString(), long_term: true };
}

const STATUS_LABEL: Record<string, string> = {
  active: '授权有效',
  paused: '已暂停',
  expired: '已到期',
};

/** 把某个时刻说成「今天 / 明天 / 周三」这种人话，避免在周列表里看到一堆 ISO 时间。 */
function dayLabelOf(ms: number): string {
  const tz = systemTimeZone();
  const key = (n: number) => {
    const dtf = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    const parts = dtf.formatToParts(new Date(n));
    const g = (t: string) => (parts.find((p) => p.type === t) || {}).value || '';
    return `${g('year')}-${g('month')}-${g('day')}`;
  };
  const todayKey = key(Date.now());
  const targetKey = key(ms);
  if (targetKey === todayKey) return '今天';
  const [y, m, d] = targetKey.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][dow];
}

/**
 * 「我的 → 连接」里的 AI 连接（TimeRing MCP）。
 *
 * 默认关闭；每条连接独立凭据、独立工具授权、独立对象范围、独立期限；
 * 授权池在这里逐条勾选，连接只能读到池里（且在自己范围内）的条目。
 * 这里不提供任何直接改行动/改排期的能力：唯一写入是让客户端提交待确认草稿。
 */
export function McpSharingPanel({ onGoSchedule }: { onGoSchedule?: () => void } = {}) {
  const { kernel } = useKernel();
  const [status, setStatus] = useState<McpStatusView | null>(null);
  const [sharing, setSharing] = useState<McpSharingState>(() => loadMcpSharing());
  const [tools, setTools] = useState<McpToolSpec[]>([]);
  const [presets, setPresets] = useState<McpPresetSpec[]>([]);
  const [notice, setNotice] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [shareError, setShareError] = useState<string>('');
  const [degraded, setDegraded] = useState<boolean>(() => !sharingHealth().ok);
  const [issuedToken, setIssuedToken] = useState<string>('');
  const [issuedFor, setIssuedFor] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [openClient, setOpenClient] = useState<string>('');
  const [tab, setTab] = useState<'plans' | 'experience' | 'knowledge'>('plans');
  const [tick, setTick] = useState(0);
  const alive = useRef(true);

  const api = bridge();

  const refresh = useCallback(async () => {
    if (!api?.mcpStatus) return;
    try {
      const res = (await api.mcpStatus()) as McpStatusView;
      if (!alive.current) return;
      if (res?.ok === false && res.code) {
        setError(`读不到共享状态：${res.code}`);
        return;
      }
      setStatus(res);
      if (Array.isArray(res.clients)) setStatus((prev) => ({ ...(prev || res), clients: res.clients }));
      setError('');
    } catch (err) {
      if (alive.current) setError(`读不到共享状态：${(err as Error).message}`);
    }
  }, [api]);

  const refreshTools = useCallback(async () => {
    if (!api?.mcpClients) return;
    try {
      const res = await api.mcpClients();
      if (!alive.current) return;
      if (Array.isArray(res?.tools)) setTools(res.tools);
      if (Array.isArray(res?.presets)) setPresets(res.presets);
      if (Array.isArray(res?.clients)) {
        setStatus((prev) => ({ ...(prev || { ok: true }), clients: res.clients }));
      }
    } catch {
      /* ignore */
    }
  }, [api]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    void refreshTools();
    const timer = window.setInterval(() => {
      setTick((n) => n + 1);
      void refresh();
      void refreshTools();
    }, 3000);
    const onSharing = () => {
      setSharing(loadMcpSharing());
      setDegraded(!sharingHealth().ok);
    };
    window.addEventListener(MCP_SHARING_EVENT, onSharing);
    return () => {
      alive.current = false;
      window.clearInterval(timer);
      window.removeEventListener(MCP_SHARING_EVENT, onSharing);
    };
  }, [refresh, refreshTools]);

  const actions = useMemo(
    () => kernel.queryContext({ type: 'action', status: 'active' }) as Array<Record<string, unknown>>,
    [kernel, tick],
  );
  const reflections = useMemo(
    () => kernel.queryContext({ type: 'reflection', status: 'active' }) as Array<Record<string, unknown>>,
    [kernel, tick],
  );
  const units = useMemo(
    () => kernel.queryContext({ type: 'knowledge_unit' }) as Array<Record<string, unknown>>,
    [kernel, tick],
  );

  const plans = useMemo<Record<string, ActionPlan>>(() => loadActionPlans(), [tick]);
  const today = useMemo(() => localDayRange(Date.now(), systemTimeZone()), [tick]);
  const todayRows = useMemo(() => {
    const byId = new Map(actions.map((a) => [String(a.id), a]));
    const rows: Array<{ plan: ActionPlan; title: string; status: string }> = [];
    for (const [id, plan] of Object.entries(plans)) {
      const action = byId.get(id);
      if (!action) continue;
      const state = String(action.action_status || '');
      if (state === 'done' || state === 'cancelled') continue;
      const ps = Date.parse(plan.planned_start);
      const pe = Date.parse(plan.planned_end);
      if (!Number.isFinite(ps) || !Number.isFinite(pe)) continue;
      if (pe <= today.start || ps >= today.end) continue;
      rows.push({ plan, title: String(action.title || '未命名行动'), status: state });
    }
    rows.sort((a, b) => Date.parse(a.plan.planned_start) - Date.parse(b.plan.planned_start));
    return rows;
  }, [actions, plans, today]);

  const week = useMemo(() => localWeekRange(Date.now(), systemTimeZone()), [tick]);
  const weekRows = useMemo(() => {
    const byId = new Map(actions.map((a) => [String(a.id), a]));
    const rows: Array<{ plan: ActionPlan; title: string; status: string; dayLabel: string }> = [];
    for (const [id, plan] of Object.entries(plans)) {
      const action = byId.get(id);
      if (!action) continue;
      const state = String(action.action_status || '');
      if (state === 'done' || state === 'cancelled') continue;
      const ps = Date.parse(plan.planned_start);
      const pe = Date.parse(plan.planned_end);
      if (!Number.isFinite(ps) || !Number.isFinite(pe)) continue;
      if (pe <= week.start || ps >= week.end) continue;
      rows.push({ plan, title: String(action.title || '未命名行动'), status: state, dayLabel: dayLabelOf(ps) });
    }
    rows.sort((a, b) => Date.parse(a.plan.planned_start) - Date.parse(b.plan.planned_start));
    return rows;
  }, [actions, plans, week]);

  const experienceRows = useMemo(() => {
    const rows: Array<{ id: string; title: string }> = [];
    for (const r of reflections) {
      const id = String(r.id || '');
      if (!id) continue;
      const content = typeof r.content === 'string' ? r.content : '';
      const gained = typeof r.insights_gained === 'string' ? r.insights_gained : '';
      const text = (content || gained).trim();
      if (!text) continue;
      rows.push({ id, title: text.slice(0, 40) });
    }
    return rows.slice(0, 50);
  }, [reflections]);

  const knowledgeRows = useMemo(() => {
    const rows: Array<{ id: string; title: string }> = [];
    for (const u of units) {
      const id = String(u.id || '');
      if (!id) continue;
      if (String(u.knowledge_status || 'confirmed') !== 'confirmed') continue;
      const content = typeof u.content === 'string' ? u.content : '';
      if (!content.trim()) continue;
      rows.push({ id, title: content.trim().split(/\n|。|！|？/)[0].slice(0, 40) });
    }
    return rows.slice(0, 50);
  }, [units]);

  const enabled = !!status?.enabled;
  const clients = status?.clients || [];
  const shareMap = useMemo(() => new Map(sharing.shares.map((s) => [s.action_id, s])), [sharing]);
  const weekMap = useMemo(() => new Map((sharing.week || []).map((s) => [s.action_id, s])), [sharing]);
  const actionTitles = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of actions) {
      const id = String(a.id || '');
      if (id) m.set(id, String(a.title || ''));
    }
    return m;
  }, [actions]);
  const expMap = useMemo(() => new Map(sharing.experiences.map((s) => [s.reflection_id, s])), [sharing]);
  // 行动候选 = 今日清单 ∪ 本周清单，按 action_id 去重；同一条两边都出现就打两个标签。
  const actionChoices = useMemo(() => {
    const map = new Map<string, { action_id: string; label: string; today: boolean; week: boolean }>();
    for (const s of sharing.shares) {
      if (!s || !s.action_id) continue;
      map.set(s.action_id, {
        action_id: s.action_id,
        label: actionTitles.get(s.action_id) || s.display_name || `行动 ${s.action_id.slice(0, 8)}`,
        today: true,
        week: false,
      });
    }
    for (const s of sharing.week || []) {
      if (!s || !s.action_id) continue;
      const hit = map.get(s.action_id);
      if (hit) hit.week = true;
      else {
        map.set(s.action_id, {
          action_id: s.action_id,
          label: actionTitles.get(s.action_id) || s.display_name || `行动 ${s.action_id.slice(0, 8)}`,
          today: false,
          week: true,
        });
      }
    }
    return [...map.values()];
  }, [sharing, actionTitles]);
  const knowMap = useMemo(() => new Map(sharing.knowledge.map((s) => [s.knowledge_unit_id, s])), [sharing]);
  const sharedCount = sharing.shares.length;

  const run = async (fn: () => Promise<McpStatusView>, okText: string) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await fn();
      if (res?.ok === false) {
        setError(mapCode(res.code));
      } else {
        setNotice(okText);
        setStatus(res);
      }
    } catch (err) {
      setError(`操作失败：${(err as Error).message}`);
    } finally {
      if (alive.current) setBusy(false);
      void refresh();
      void refreshTools();
    }
  };

  const toggle = async () => {
    if (!api) {
      setError('当前不在桌面应用里运行（读不到本机共享通道），开启共享只在这个应用内可用。');
      return;
    }
    if (enabled) {
      await run(() => api.mcpDisable() as Promise<McpStatusView>, '已暂停全部共享。客户端下一次查询会得到「共享已关闭」。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = (await api.mcpEnable()) as McpBridge;
      if (res?.ok === false) setError(mapCode(res.code));
      else {
        setStatus(res);
        setNotice('已开启共享。只返回「共享清单」里勾选、且落在每条连接范围内的条目。');
        if (res.token) {
          setIssuedToken(res.token);
          setIssuedFor(res.client?.name || '本次共享');
        }
      }
    } catch (err) {
      setError(`开启失败：${(err as Error).message}`);
    } finally {
      if (alive.current) setBusy(false);
      void refresh();
      void refreshTools();
    }
  };

  const rotate = async () => {
    if (!api) return;
    setBusy(true);
    setError('');
    try {
      const res = (await api.mcpRotate()) as McpBridge;
      if (res?.ok === false) setError(mapCode(res.code));
      else {
        setStatus(res);
        setIssuedToken(res.token || '');
        setIssuedFor(res.client?.name || '本次共享');
        setNotice('已换新令牌。旧令牌立刻失效，需要把新令牌重新填进对应客户端。');
      }
    } finally {
      if (alive.current) setBusy(false);
      void refresh();
      void refreshTools();
    }
  };

  const revoke = async () => {
    if (!api) return;
    setBusy(true);
    setError('');
    try {
      const res = (await api.mcpRevoke()) as McpStatusView;
      if (res?.ok === false) setError(mapCode(res.code));
      else {
        setStatus(res);
        setIssuedToken('');
        resetMcpSharingSession();
        setSharing({ shares: [], experiences: [], knowledge: [], week: [] });
        setNotice('已撤销「本次共享」连接：共享关闭、凭据删除，客户端连接会立刻失败。');
      }
    } finally {
      if (alive.current) setBusy(false);
      void refresh();
      void refreshTools();
    }
  };

  const addClient = async () => {
    if (!api?.mcpClientAdd) return;
    setBusy(true);
    setError('');
    try {
      const res = (await api.mcpClientAdd({ name: `AI 连接 ${clients.length + 1}` })) as McpBridge;
      if (res?.ok === false) setError(mapCode(res.code));
      else {
        setStatus((prev) => ({ ...(prev || { ok: true }), enabled: true, endpoint: res.endpoint, clients: undefined }));
        setIssuedToken(res.token || '');
        setIssuedFor(res.client?.name || '新连接');
        setOpenClient(res.client?.id || '');
        setNotice(
          '已添加一条新连接，默认「只读」档位。它现在还没有任何数据：先在「共享清单」里勾选它能看的内容，再把访问码填进客户端。',
        );
      }
    } catch (err) {
      setError(`添加失败：${(err as Error).message}`);
    } finally {
      if (alive.current) setBusy(false);
      void refresh();
      void refreshTools();
    }
  };

  const patchClient = async (id: string, patch: Record<string, unknown>, okText: string) => {
    if (!api?.mcpClientUpdate) return;
    setError('');
    try {
      const res = await api.mcpClientUpdate({ id, ...patch });
      if (res?.ok === false) setError(mapCode(res.code));
      else {
        if (okText) setNotice(okText);
        // 范围变了就要立刻重推，不等下一个 10 秒心跳。
        window.dispatchEvent(new CustomEvent('gp:mcp-clients-changed'));
      }
    } catch (err) {
      setError(`更新失败：${(err as Error).message}`);
    } finally {
      void refresh();
      void refreshTools();
    }
  };

  const pauseClient = async (row: McpClientRow) => {
    if (!api) return;
    const fn = row.enabled ? api.mcpClientPause : api.mcpClientResume;
    if (!fn) return;
    setError('');
    try {
      const res = await fn({ id: row.id });
      if (res?.ok === false) setError(mapCode(res.code));
      else setNotice(row.enabled ? '已暂停这条连接：它下次查询会得到「已暂停」。' : '已恢复这条连接。');
    } catch (err) {
      setError(`操作失败：${(err as Error).message}`);
    } finally {
      void refresh();
      void refreshTools();
    }
  };

  const rotateClient = async (row: McpClientRow) => {
    if (!api?.mcpClientRotate) return;
    setError('');
    try {
      const res = (await api.mcpClientRotate({ id: row.id })) as McpBridge;
      if (res?.ok === false) setError(mapCode(res.code));
      else {
        setIssuedToken(res.token || '');
        setIssuedFor(row.name);
        setNotice('已换新令牌：旧令牌立刻失效，请把新令牌重新填进这个客户端。');
      }
    } finally {
      void refresh();
      void refreshTools();
    }
  };

  const removeClient = async (row: McpClientRow) => {
    if (!api?.mcpClientRemove) return;
    setError('');
    try {
      const res = await api.mcpClientRemove({ id: row.id });
      if (res?.ok === false) setError(mapCode(res.code));
      else setNotice('已移除这条连接：它的令牌立刻失效，待确认提案一并清除。');
    } finally {
      void refresh();
      void refreshTools();
    }
  };

  const stopAll = async () => {
    if (!api?.mcpStopAll) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.mcpStopAll();
      if (res?.ok === false) setError(mapCode(res.code));
      else {
        setIssuedToken('');
        resetMcpSharingSession();
        setSharing({ shares: [], experiences: [], knowledge: [], week: [] });
        setNotice('已一键停止全部共享：所有连接立刻失效，客户端查询会被拒绝。');
      }
    } finally {
      if (alive.current) setBusy(false);
      void refresh();
      void refreshTools();
    }
  };

  const applyShareResult = (result: ReturnType<typeof setShare>, on: boolean, onText: string, offText: string) => {
    setSharing(result.state);
    if (!result.ok) {
      setDegraded(true);
      setShareError(
        `${result.error || '本机存储写入失败。'}授权范围没能可靠保存，共享已进入不可用状态：` +
          '客户端不会再拿到任务数据（不是「今天没有排期」）。' +
          '恢复方法：清理本机存储空间（或退出无痕模式）后重新勾选一次；重启应用后共享会回到关闭状态。',
      );
      setNotice('');
      return;
    }
    setDegraded(false);
    setShareError('');
    setNotice(on ? onText : offText);
  };

  const onToggleWeekShare = (actionId: string, name: string, on: boolean) => {
    applyShareResult(
      setWeekShare(sharing, actionId, name, on),
      on,
      '已加入「本周」授权：周视图里能看到这条排期的全部日期。',
      '已从「本周」授权移除。今日授权不受影响。',
    );
  };

  const onToggleShare = (actionId: string, name: string, on: boolean) => {
    applyShareResult(
      setShare(sharing, actionId, name, on),
      on,
      '已加入共享清单。只共享这一条排期的时间与预计时长。',
      '已从共享清单移除。下一次查询不会再返回它。',
    );
  };

  const copyToken = async () => {
    try {
      await navigator.clipboard.writeText(issuedToken);
      setNotice('令牌已复制。离开本页后不再显示，请现在填进对应客户端。');
    } catch {
      setError('复制失败，请手动选中令牌文本复制。');
    }
  };

  void tick;

  const noBridge = !api;

  return (
    <div
      style={panelStyle}
      data-testid="gp-mcp-panel"
      data-enabled={enabled ? '1' : '0'}
      data-degraded={degraded || shareError ? '1' : '0'}
      data-bridge={noBridge ? 'missing' : 'ok'}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--spacing-sm)' }}>
        <span data-testid="gp-mcp-state" style={{ fontSize: '0.9rem', color: 'var(--color-ink-soft)' }}>
          {degraded ? '共享已停止（授权保存失败）' : enabled ? '共享已开启' : '默认关闭'}
        </span>
        <button type="button" data-testid="gp-mcp-toggle" onClick={toggle} disabled={busy} style={buttonStyle}>
          {enabled ? '暂停共享' : '开启共享'}
        </button>
        <button type="button" data-testid="gp-mcp-client-add" onClick={addClient} disabled={busy || noBridge} style={buttonStyle}>
          添加连接
        </button>
        {enabled ? (
          <button type="button" data-testid="gp-mcp-revoke" onClick={revoke} disabled={busy} style={buttonStyle}>
            撤销配对
          </button>
        ) : null}
      </div>

      {enabled ? (
        <details data-testid="gp-mcp-more" style={mutedStyle}>
          <summary>更多操作</summary>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--spacing-sm)', margin: '6px 0' }}>
            <button type="button" data-testid="gp-mcp-rotate" onClick={rotate} disabled={busy} style={buttonStyle}>
              轮换令牌
            </button>
            <button type="button" data-testid="gp-mcp-stop-all" onClick={stopAll} disabled={busy} style={buttonStyle}>
              全部停止
            </button>
          </div>
          <p style={{ margin: 0 }}>
            轮换令牌：旧令牌立刻失效，正在用的客户端要换新令牌。全部停止：所有连接立刻失效，要重新开启才能再读。
          </p>
        </details>
      ) : null}

      {error ? (
        <p data-testid="gp-mcp-error" role="alert" style={{ ...mutedStyle, color: '#a33', margin: 0 }}>
          {error}
        </p>
      ) : null}
      {notice ? (
        <p data-testid="gp-mcp-notice" style={{ ...mutedStyle, color: 'var(--color-ink)', margin: 0 }}>
          {notice}
        </p>
      ) : null}

      <p style={mutedStyle} data-testid="gp-mcp-boundary">
        给外部 AI 的只读入口，默认关闭。
        <br />
        它只读你勾选、且在它自己范围内的条目；每条连接单独授权、单独暂停或撤销。
        <br />
        唯一的写入是「提交草稿」，会先进你的待确认队列，仍要你在桌面确认。
        <br />
        不发送行动正文、历史对话、日历原文与画像，也不会替你改行动或排期。
      </p>

      {status?.endpoint ? (
        <div style={{ display: 'grid', gap: '4px', fontSize: '0.9rem' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--spacing-md)' }}>
            <span>
              本机端点：<code data-testid="gp-mcp-endpoint">{status.endpoint}</code>
            </span>
            <span data-testid="gp-mcp-last-access">最近访问：{shortTime(status.last_access_at)}</span>
            <span>凭据：{status.token_protected ? '受系统保护存储' : '仅本次会话'}</span>
          </div>
          <details data-testid="gp-mcp-cross-endpoint" style={mutedStyle}>
            <summary>想在 iPad 上用？</summary>
            <p style={{ margin: '4px 0 0' }}>
              本机只在回环地址监听，iPad 不能直接填电脑的局域网 IP。请在这台电脑上用 Tailscale Serve 把
              <code>{status.endpoint}</code> 映射到 <code>/timering</code>，iPad 填形如
              <code>https://&lt;设备名&gt;.&lt;tailnet&gt;.ts.net/timering/mcp</code> 的私网地址。
              <code>scripts/mcp-serve-tailscale.ps1</code> 只维护这一条映射，不会动你其它服务；端口变化时只更新它。步骤见 <code>docs/MCP.md</code>。
            </p>
          </details>
        </div>
      ) : null}

      {issuedToken ? (
        <div style={{ display: 'grid', gap: '6px', padding: '10px', border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-card)' }}>
          <span style={{ fontSize: '0.86rem' }}>{issuedFor ? `${issuedFor} · ` : ''}令牌（只显示这一次）：</span>
          <code data-testid="gp-mcp-token" style={{ wordBreak: 'break-all', fontSize: '0.82rem' }}>
            {issuedToken}
          </code>
          <button type="button" data-testid="gp-mcp-token-copy" onClick={copyToken} style={buttonStyle}>
            复制令牌
          </button>
        </div>
      ) : null}

      <McpProposalInbox />

      <div data-testid="gp-mcp-clients" style={{ display: 'grid', gap: '8px' }}>
        <strong style={{ fontSize: '0.92rem' }}>已授权的连接（{clients.length} 条）</strong>
        {clients.length === 0 ? (
          <span style={mutedStyle}>还没有连接。点「开启共享」会建一条「本次共享」，或点「添加连接」新建一条。</span>
        ) : (
          clients.map((row) => {
            const open = openClient === row.id;
            const stateKey = row.status || (row.enabled ? 'active' : 'paused');
            return (
              <div key={row.id} data-testid={`gp-mcp-client-${row.id}`} style={cardStyle}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
                  <input
                    type="text"
                    data-testid={`gp-mcp-client-name-${row.id}`}
                    value={row.name}
                    maxLength={40}
                    onChange={(e) => void patchClient(row.id, { name: e.target.value }, '')}
                    style={{ ...inputStyle, flex: '1 1 160px', minWidth: 140, maxWidth: 260 }}
                  />
                  <div style={{ display: 'flex', gap: '6px', marginLeft: 'auto' }}>
                    <button
                      type="button"
                      data-testid={`gp-mcp-client-expand-${row.id}`}
                      onClick={() => setOpenClient(open ? '' : row.id)}
                      style={buttonStyle}
                    >
                      {open ? '收起' : '权限'}
                    </button>
                    <button
                      type="button"
                      data-testid={`gp-mcp-client-pause-${row.id}`}
                      onClick={() => void pauseClient(row)}
                      style={buttonStyle}
                    >
                      {row.enabled ? '暂停' : '恢复'}
                    </button>
                    <button
                      type="button"
                      data-testid={`gp-mcp-client-remove-${row.id}`}
                      onClick={() => void removeClient(row)}
                      style={buttonStyle}
                    >
                      移除
                    </button>
                  </div>
                </div>
                <span style={{ fontSize: '0.84rem', color: 'var(--color-ink-soft)' }}>
                  {STATUS_LABEL[stateKey] || stateKey} ·{' '}
                  {presets.find((p) => p.key === (row.preset || 'custom'))?.label || '自定义'} · {row.tools.length} 个工具 ·{' '}
                  {row.scope_mode === 'pool' ? '共享清单全部' : '仅我选中的条目'} · 最近访问 {shortTime(row.last_access_at)}
                </span>

                {open ? (
                  <div style={{ display: 'grid', gap: '8px', paddingTop: '4px' }}>
                    <div style={{ display: 'grid', gap: '4px' }}>
                      <span style={{ fontSize: '0.86rem' }}>它允许做什么</span>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
                        <select
                          data-testid={`gp-mcp-client-preset-${row.id}`}
                          value={row.preset || 'custom'}
                          disabled={row.legacy}
                          onChange={(e) => {
                            const key = e.target.value;
                            const spec = presets.find((p) => p.key === key);
                            void patchClient(
                              row.id,
                              { preset: key },
                              spec ? `已切到「${spec.label}」：${spec.hint}` : '已切到自定义。',
                            );
                          }}
                          style={inputStyle}
                        >
                          {(presets.length
                            ? presets
                            : [
                                { key: 'read', label: '只读', hint: '' },
                                { key: 'suggest', label: '建议', hint: '' },
                                { key: 'collab', label: '协作', hint: '' },
                                { key: 'custom', label: '自定义', hint: '' },
                              ]
                          ).map((p) => (
                            <option key={p.key} value={p.key}>
                              {p.label}
                            </option>
                          ))}
                        </select>
                        <span style={mutedStyle} data-testid={`gp-mcp-client-preset-hint-${row.id}`}>
                          {row.legacy
                            ? '旧配对迁移而来：固定只有「今天的排期」一个工具，不能提高档位。'
                            : (presets.find((p) => p.key === (row.preset || 'custom'))?.hint || '完全按你逐项勾选。')}
                        </span>
                      </div>
                    </div>

                    <div style={{ display: 'grid', gap: '4px' }}>
                      <span style={{ fontSize: '0.86rem' }}>它能用哪些工具（没勾的对它不存在）</span>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                        {tools.map((t) => (
                          <label key={t.name} style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '0.86rem' }}>
                            <input
                              type="checkbox"
                              data-testid={`gp-mcp-client-tool-${t.name}`}
                              checked={row.tools.includes(t.name)}
                              onChange={(e) => {
                                const next = e.target.checked
                                  ? [...row.tools, t.name]
                                  : row.tools.filter((x) => x !== t.name);
                                void patchClient(row.id, { tools: next }, '已更新工具授权。');
                              }}
                            />
                            <span title={t.description || ''}>{t.title || t.name}</span>
                            {t.kind === 'draft' ? <em style={{ color: 'var(--color-ink-soft)' }}>写草稿</em> : null}
                          </label>
                        ))}
                      </div>
                    </div>

                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px', fontSize: '0.86rem' }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                        能看哪些内容
                        <select
                          data-testid={`gp-mcp-client-scope-${row.id}`}
                          value={row.scope_mode}
                          onChange={(e) => void patchClient(row.id, { scope_mode: e.target.value }, '已更新数据范围。')}
                          style={inputStyle}
                        >
                          <option value="pool">共享清单全部</option>
                          <option value="selected">仅我选中的条目</option>
                        </select>
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                        有效期
                        <select
                          data-testid={`gp-mcp-client-expiry-${row.id}`}
                          value={expiryKeyOf(row)}
                          onChange={(e) => void patchClient(row.id, expiryValueOf(e.target.value), '已更新授权期限。')}
                          style={inputStyle}
                        >
                          {EXPIRY_OPTIONS.map((o) => (
                            <option key={o.key} value={o.key}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      {row.legacy ? <span style={mutedStyle}>旧配对迁移而来：只有「今天的排期」一个工具</span> : null}
                    </div>

                    <details style={{ display: 'grid', gap: '4px' }} data-testid={`gp-mcp-client-advanced-${row.id}`}>
                      <summary style={{ fontSize: '0.84rem', color: 'var(--color-ink-soft)' }}>高级设置</summary>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px', fontSize: '0.84rem', paddingTop: '4px' }}>
                        <button
                          type="button"
                          data-testid={`gp-mcp-client-rotate-${row.id}`}
                          onClick={() => void rotateClient(row)}
                          style={buttonStyle}
                        >
                          换一个访问码
                        </button>
                        <span style={mutedStyle}>换掉后，旧访问码立刻失效，客户端要用新的重新配对。</span>
                      </div>
                    </details>

                    {row.scope_mode === 'selected' ? (
                      <div
                        data-testid={`gp-mcp-client-objects-${row.id}`}
                        style={{
                          display: 'grid',
                          gap: '6px',
                          padding: '8px',
                          border: '1px dashed var(--color-divider)',
                          borderRadius: 'var(--radius-card)',
                        }}
                      >
                        <span style={{ fontSize: '0.86rem' }}>这条连接具体能读哪几条</span>
                        <span style={{ ...mutedStyle, fontSize: '0.8rem' }}>
                          只能从「共享清单」里挑；清单里移除后，所有助手都会跟着失去这条内容。
                        </span>
                        {sharing.shares.length === 0 && sharing.experiences.length === 0 && sharing.knowledge.length === 0 ? (
                          <span data-testid={`gp-mcp-client-pool-empty-${row.id}`} style={mutedStyle}>
                            还没有可共享的内容。先在下面选好今天或本周的排期、经验与资料。
                          </span>
                        ) : null}
                        {actionChoices.length > 0 ? (
                          <div style={{ display: 'grid', gap: '4px' }}>
                            <span style={{ fontSize: '0.82rem', color: 'var(--color-ink-soft)' }}>
                              行动 已选 {row.action_ids.filter((id) => actionChoices.some((c) => c.action_id === id)).length}/
                              {actionChoices.length}
                            </span>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                              {actionChoices.map((s) => (
                                <label
                                  key={s.action_id}
                                  style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '0.84rem' }}
                                >
                                  <input
                                    type="checkbox"
                                    data-testid={`gp-mcp-client-pick-action-${row.id}-${s.action_id}`}
                                    checked={row.action_ids.includes(s.action_id)}
                                    onChange={(e) =>
                                      void patchClient(
                                        row.id,
                                        {
                                          action_ids: e.target.checked
                                            ? [...row.action_ids, s.action_id]
                                            : row.action_ids.filter((x) => x !== s.action_id),
                                        },
                                        '已更新这条连接的行动范围。',
                                      )
                                    }
                                  />
                                  <span>{s.label}</span>
                                  {s.today ? <span style={tagStyle}>今天</span> : null}
                                  {s.week ? <span style={tagStyle}>本周</span> : null}
                                </label>
                              ))}
                            </div>
                          </div>
                        ) : null}
                        {sharing.experiences.length > 0 ? (
                          <div style={{ display: 'grid', gap: '4px' }}>
                            <span style={{ fontSize: '0.82rem', color: 'var(--color-ink-soft)' }}>
                              经验 {row.reflection_ids.length}/{sharing.experiences.length}
                            </span>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                              {sharing.experiences.map((s) => (
                                <label
                                  key={s.reflection_id}
                                  style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '0.84rem' }}
                                >
                                  <input
                                    type="checkbox"
                                    data-testid={`gp-mcp-client-pick-exp-${row.id}-${s.reflection_id}`}
                                    checked={row.reflection_ids.includes(s.reflection_id)}
                                    onChange={(e) =>
                                      void patchClient(
                                        row.id,
                                        {
                                          reflection_ids: e.target.checked
                                            ? [...row.reflection_ids, s.reflection_id]
                                            : row.reflection_ids.filter((x) => x !== s.reflection_id),
                                        },
                                        '已更新这条连接的经验范围。',
                                      )
                                    }
                                  />
                                  <span>{s.display_name || '旧经验'}</span>
                                </label>
                              ))}
                            </div>
                          </div>
                        ) : null}
                        {sharing.knowledge.length > 0 ? (
                          <div style={{ display: 'grid', gap: '4px' }}>
                            <span style={{ fontSize: '0.82rem', color: 'var(--color-ink-soft)' }}>
                              资料 {row.knowledge_unit_ids.length}/{sharing.knowledge.length}
                            </span>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                              {sharing.knowledge.map((s) => (
                                <label
                                  key={s.knowledge_unit_id}
                                  style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '0.84rem' }}
                                >
                                  <input
                                    type="checkbox"
                                    data-testid={`gp-mcp-client-pick-know-${row.id}-${s.knowledge_unit_id}`}
                                    checked={row.knowledge_unit_ids.includes(s.knowledge_unit_id)}
                                    onChange={(e) =>
                                      void patchClient(
                                        row.id,
                                        {
                                          knowledge_unit_ids: e.target.checked
                                            ? [...row.knowledge_unit_ids, s.knowledge_unit_id]
                                            : row.knowledge_unit_ids.filter((x) => x !== s.knowledge_unit_id),
                                        },
                                        '已更新这条连接的资料范围。',
                                      )
                                    }
                                  />
                                  <span>{s.display_name || '资料'}</span>
                                </label>
                              ))}
                            </div>
                          </div>
                        ) : null}
                        <span data-testid={`gp-mcp-client-scope-summary-${row.id}`} style={mutedStyle}>
                          已选：行动 {row.action_ids.filter((id) => actionChoices.some((c) => c.action_id === id)).length} 条 · 经验{' '}
                          {row.reflection_ids.filter((id) => expMap.has(id)).length} 条 · 资料{' '}
                          {row.knowledge_unit_ids.filter((id) => knowMap.has(id)).length} 条（以发布后实际读到的为准）
                        </span>
                      </div>
                    ) : (
                      <span data-testid={`gp-mcp-client-scope-summary-${row.id}`} style={mutedStyle}>
                        这条连接能读「共享清单」里的全部内容：行动 {sharing.shares.length} 条 · 经验 {sharing.experiences.length} 条 · 资料{' '}
                        {sharing.knowledge.length} 条
                      </span>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
        <button
          type="button"
          data-testid="gp-mcp-tab-plans"
          onClick={() => setTab('plans')}
          style={{ ...buttonStyle, fontWeight: tab === 'plans' ? 700 : 400 }}
        >
          排期（今天 {sharing.shares.length} · 本周 {sharing.week.length}）
        </button>
        <button
          type="button"
          data-testid="gp-mcp-tab-experience"
          onClick={() => setTab('experience')}
          style={{ ...buttonStyle, fontWeight: tab === 'experience' ? 700 : 400 }}
        >
          经验（{sharing.experiences.length}）
        </button>
        <button
          type="button"
          data-testid="gp-mcp-tab-knowledge"
          onClick={() => setTab('knowledge')}
          style={{ ...buttonStyle, fontWeight: tab === 'knowledge' ? 700 : 400 }}
        >
          资料（{sharing.knowledge.length}）
        </button>
      </div>

      {tab === 'plans' ? (
        <div style={{ display: 'grid', gap: '6px' }}>
          <strong style={{ fontSize: '0.92rem' }}>今天共享哪几条排期（{sharedCount} 条已选）</strong>
          {todayRows.length === 0 ? (
            <div data-testid="gp-mcp-empty" style={{ display: 'grid', gap: '6px' }}>
              <span style={mutedStyle}>今天还没有可共享的排期。先在「此刻」给行动排个时间，再回来勾选。</span>
              <span style={{ ...mutedStyle, fontSize: '0.8rem' }}>
                排期 = 给一条行动指定「今天几点到几点」。它只存在本机，不改行动状态；
                只有排到今天、且还没完成的行动才会出现在下面。
              </span>
              {onGoSchedule ? (
                <button
                  type="button"
                  data-testid="gp-mcp-go-schedule"
                  onClick={onGoSchedule}
                  style={{ ...buttonStyle, justifySelf: 'start' }}
                >
                  去「此刻」排期
                </button>
              ) : null}
            </div>
          ) : (
            <div data-testid="gp-mcp-list" style={{ display: 'grid', gap: '4px' }}>
              {todayRows.map(({ plan, title }) => {
                const share = shareMap.get(plan.action_id);
                return (
                  <div
                    key={plan.action_id}
                    data-testid={`gp-mcp-row-${plan.action_id}`}
                    style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', fontSize: '0.88rem' }}
                  >
                    <input
                      type="checkbox"
                      data-testid={`gp-mcp-check-${plan.action_id}`}
                      checked={!!share}
                      onChange={(e) => onToggleShare(plan.action_id, share?.display_name || '', e.target.checked)}
                    />
                    <span style={{ minWidth: 120 }}>{title}</span>
                    <span style={{ color: 'var(--color-ink-soft)' }}>
                      {new Date(plan.planned_start).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} ·{' '}
                      {plan.estimated_minutes} 分钟
                    </span>
                    <input
                      type="text"
                      data-testid={`gp-mcp-name-${plan.action_id}`}
                      value={share?.display_name || ''}
                      placeholder="给客户端看的短名（可选）"
                      maxLength={24}
                      disabled={!share}
                      onChange={(e) => {
                        const r = renameShare(sharing, plan.action_id, e.target.value);
                        setSharing(r.state);
                        if (!r.ok) {
                          setDegraded(true);
                          setShareError(`${r.error || '本机存储写入失败。'}授权范围没能可靠保存，共享已进入不可用状态。`);
                        } else {
                          setDegraded(false);
                          setShareError('');
                        }
                      }}
                      style={inputStyle}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}

      {tab === 'plans' ? (
        <div style={{ display: 'grid', gap: '6px' }}>
          <strong style={{ fontSize: '0.92rem' }}>本周共享哪几条排期（{sharing.week.length} 条已选）</strong>
          <span style={{ ...mutedStyle, fontSize: '0.8rem' }}>
            周视图（timering_week）只读这里勾选的行动，覆盖本周一到周日；今天也包含在这周里。
            今日授权不会自动扩成整周 —— 上面勾了「今天」，这里不勾，周视图就看不到后面几天。
          </span>
          {weekRows.length === 0 ? (
            <span data-testid="gp-mcp-week-empty" style={mutedStyle}>
              本周还没有可共享的排期。先在「此刻」给行动排到本周的某一天，再回来勾选。
            </span>
          ) : (
            <div data-testid="gp-mcp-week-list" style={{ display: 'grid', gap: '4px' }}>
              {weekRows.map(({ plan, title, dayLabel }) => {
                const share = weekMap.get(plan.action_id);
                return (
                  <div
                    key={plan.action_id}
                    data-testid={`gp-mcp-week-row-${plan.action_id}`}
                    style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', fontSize: '0.88rem' }}
                  >
                    <input
                      type="checkbox"
                      data-testid={`gp-mcp-week-check-${plan.action_id}`}
                      checked={!!share}
                      onChange={(e) => onToggleWeekShare(plan.action_id, share?.display_name || '', e.target.checked)}
                    />
                    <span style={{ minWidth: 120 }} title={title}>
                      {title}
                    </span>
                    <span style={{ color: 'var(--color-ink-soft)' }}>
                      {dayLabel}{' '}
                      {new Date(plan.planned_start).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}–
                      {new Date(plan.planned_end).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                    </span>
                    <input
                      type="text"
                      data-testid={`gp-mcp-week-name-${plan.action_id}`}
                      value={share?.display_name || ''}
                      placeholder="给客户端看的短名（可选）"
                      maxLength={24}
                      disabled={!share}
                      onChange={(e) => {
                        const r = setWeekShare(sharing, plan.action_id, e.target.value, true);
                        applyShareResult(r, true, '', '');
                      }}
                      style={inputStyle}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}

      {tab === 'experience' ? (
        <div style={{ display: 'grid', gap: '4px' }}>
          <strong style={{ fontSize: '0.92rem' }}>哪些旧经验可以被读到（{sharing.experiences.length} 条已选）</strong>
          <span style={{ ...mutedStyle, fontSize: '0.8rem' }}>
            只发短摘要与适用理由，不搬完整复盘；来源被擦除或失效后立刻不再返回。
          </span>
          {experienceRows.length === 0 ? (
            <span data-testid="gp-mcp-experience-empty" style={mutedStyle}>
              还没有可以授权的经验。完成一次行动并写下复盘后，这里会出现。
            </span>
          ) : (
            experienceRows.map((row) => {
              const share = expMap.get(row.id);
              return (
                <div key={row.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.88rem' }}>
                  <input
                    type="checkbox"
                    data-testid={`gp-mcp-check-exp-${row.id}`}
                    checked={!!share}
                    onChange={(e) => {
                      const r = setExperienceShare(sharing, row.id, share?.display_name || '', e.target.checked);
                      setSharing(r.state);
                      if (!r.ok) {
                        setDegraded(true);
                        setShareError(`${r.error || '本机存储写入失败。'}授权范围没能可靠保存，共享已进入不可用状态。`);
                      } else {
                        setDegraded(false);
                        setShareError('');
                      }
                    }}
                  />
                  <span>{row.title || '（无正文）'}</span>
                </div>
              );
            })
          )}
        </div>
      ) : null}

      {tab === 'knowledge' ? (
        <div style={{ display: 'grid', gap: '4px' }}>
          <strong style={{ fontSize: '0.92rem' }}>哪些资料可以被检索（{sharing.knowledge.length} 条已选）</strong>
          <span style={{ ...mutedStyle, fontSize: '0.8rem' }}>
            只发标题、短摘录与来源编号；不在授权里的资料不会出现在结果里，也不会暴露命中数量。
          </span>
          {knowledgeRows.length === 0 ? (
            <span data-testid="gp-mcp-knowledge-empty" style={mutedStyle}>
              还没有确认过的知识单元。在知识工作台确认一条后，这里会出现。
            </span>
          ) : (
            knowledgeRows.map((row) => {
              const share = knowMap.get(row.id);
              return (
                <div key={row.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.88rem' }}>
                  <input
                    type="checkbox"
                    data-testid={`gp-mcp-check-know-${row.id}`}
                    checked={!!share}
                    onChange={(e) => {
                      const r = setKnowledgeShare(sharing, row.id, share?.display_name || '', e.target.checked);
                      setSharing(r.state);
                      if (!r.ok) {
                        setDegraded(true);
                        setShareError(`${r.error || '本机存储写入失败。'}授权范围没能可靠保存，共享已进入不可用状态。`);
                      } else {
                        setDegraded(false);
                        setShareError('');
                      }
                    }}
                  />
                  <span>{row.title || '（无正文）'}</span>
                </div>
              );
            })
          )}
        </div>
      ) : null}

      <p style={mutedStyle} data-testid="gp-mcp-scope-note">
        授权在服务端执行：客户端不能自己扩大范围，也拿不到别的连接的数据。若某个客户端不能限制会话，这里就是设备级范围：
        任何拿到那条令牌的客户端都能读到它范围内的条目。结果可能进入该会话使用的外部模型；撤销只阻止后续查询，
        已经发出去的内容无法保证收回。只在本机回环地址使用；跨设备请用你验证过的加密转发。
      </p>

      {shareError ? (
        <p data-testid="gp-mcp-share-error" role="alert" style={{ ...mutedStyle, color: '#a33' }}>
          {shareError}
        </p>
      ) : null}
      <p style={{ ...mutedStyle, fontSize: '0.8rem' }}>
        调试用：在支持 HTTP MCP 的客户端里填上面的端点与某条连接的 Bearer 令牌；可用工具见该连接的权限。
        {status?.renderer_ready === false && enabled ? '（桌面数据还没就绪，客户端会得到「桌面未就绪」。）' : ''}
      </p>
    </div>
  );
}

function mapCode(code?: string): string {
  switch (code) {
    case 'ERR_NOT_MIGRATED':
      return '这一步要等档案存到本机之后才能做。';
    case 'ERR_UNTRUSTED_SENDER':
      return '调用来源不受信任，已拒绝。';
    case 'ERR_MCP_DISABLED':
      return '共享已关闭。';
    case 'ERR_MCP_LISTEN_FAILED':
      return '本机端口没能监听成功（可能被别的程序占用），请稍后重试或先关掉占用端口的程序。';
    case 'ERR_MCP_NO_SUCH_CONNECTION':
      return '这条连接已不存在（可能刚被移除）。';
    case 'ERR_MCP_TOO_MANY_CONNECTIONS':
      return '连接数量已达上限，请先移除不用的连接。';
    case 'ERR_MCP_STALE_SCOPE':
      return '授权范围刚变过，这次推送已过期（会自动重推）。';
    case 'ERR_MCP_NO_SUCH_PROPOSAL':
      return '这条待确认提案已不存在（可能已被处理）。';
    case 'ERR_MCP_PROPOSAL_CLOSED':
      return '这条提案已经处理过了。';
    case 'ERR_MCP_PROPOSAL_NEEDS_ACTION':
      return '需要先创建正式行动，再把这条提案记为已接受。';
    default:
      return code ? `操作失败：${code}` : '操作失败。';
  }
}
