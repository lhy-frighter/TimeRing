// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage/IndexedDB），不具 hard-delete 资格。
// 复判裁决：Browser 持久化整组豁免，逐写点不接入 PersistenceGate。

/**
 * NowPage — "此刻"页（今日页三组折叠，M2A）。
 *
 * 内部七区块（SOURCE-SPEC §七）→ 界面默认折叠为三组（M1B 物3 签认）：
 *   组一「今天发生了什么」：我现在在意什么（正在做的事 + 探索三出口）+ 今日事件/完成（账本投影）
 *   组二「需要我亲自判断或行动」：此刻最重要 / 今天最小的现实行动 / 尚未想清楚的问题 / 确认门待办
 *   组三「待确认候选」：等待用户确认的候选理解（pending proposals，复用 GatePanel）
 *
 * 探索三出口（HUMAN-KERNEL §五）：只记录（不分析）/ 先完成必要任务 / 我愿意探索——
 *   每个"正在做的事"都必须拥有探索三出口，闭环永远可被用户中断；绝不强制分析。
 *   "只记录/必要任务"选择持久化在 UI 偏好层（gp:exit-choice，非内核数据），随时可改主意。
 *   AI 联想机会生成归 M2C；本阶段只走 Level 0 启发式文案库路径（development.ts）。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useKernel } from '../lib/kernel-context';
import { Card, Tag, SourceLabel } from '../components/Card';
import { IconCheck, IconBulb, IconChat, IconArrowRight, IconExplore, IconPin } from '../components/icons';
import { timeAgo, objectTitle, TYPE_LABELS, confidenceLabel } from '../lib/format';
import { groupActionsByGoal } from '../lib/action-group';
import { addStepUnderGoal, attachActionToGoal, detachAction } from '../services/action-link';
import { KEYS, matchKey } from '../lib/keyboard';
import { getFlag } from '../lib/flags';
import { GatePanel } from '../components/ConfirmationGate';
import { CompleteActionDialog } from '../components/CompleteActionDialog';
import { ReflectionRecall } from '../components/ReflectionRecall';
import { ActionDraftBanner } from '../components/ActionDraftBanner';
// M4 学习闭环：ICS 只读日程 + 安排时主动带回经验（均只读/本页态，采纳走既有草稿路径）
import { UpcomingSchedule } from '../components/UpcomingSchedule';
import { TimePlanBoard } from '../components/TimePlanBoard';
import { finishActionTiming } from '../lib/action-schedule';
import { startWeeklyAction } from '../lib/data-command';
import WeeklyLoopPanel from '../components/WeeklyLoopPanel';
import { ExperienceRecall } from '../components/ExperienceRecall';
import { QuestionBranch } from '../components/QuestionBranch';
import { ReminderList } from '../components/ReminderList';
import { SceneReminderCard } from '../components/SceneReminderCard';
import { ExecutionModeControls } from '../components/ExecutionMode';
import type { ChatMode } from '../components/ChatPanel';
import {
  heuristicOpportunities,
  experimentFromOpportunity,
  ORIGIN_LABELS,
  type OpportunityCard,
} from '../services/development';
import { hasMainConversation, readConversationSession, fileThreadsFromProjection } from '../services/conversation-bridge';
import {
  contextsFromObjects,
  currentInScope,
  createUserContext,
  activateContext,
  archiveContext,
  confirmContextCandidate,
  isStale,
  type ContextInputObj,
} from '../services/context-bridge';
import type { AnyObject, Proposal } from '@growth-partner/kernel';

const CTX_MINI_BTN: React.CSSProperties = {
  border: 'none', background: 'transparent', cursor: 'pointer',
  fontSize: 'var(--font-size-caption)', color: 'var(--color-accent-strong)', padding: '0 2px',
};

const MODE_STYLE: Record<string, { bg: string; fg: string }> = {
  '探索': { bg: 'var(--color-accent-soft)', fg: 'var(--color-accent-strong)' },
  '尝试': { bg: 'var(--color-accent-soft)', fg: 'var(--color-accent-strong)' },
  '承诺': { bg: 'var(--color-kraft)', fg: 'var(--color-ink)' },
  '行动': { bg: 'var(--color-kraft)', fg: 'var(--color-ink)' },
  '复盘': { bg: 'var(--color-washi)', fg: 'var(--color-ink)' },
  '维持': { bg: 'transparent', fg: 'var(--color-text-muted)' },
  '恢复': { bg: 'var(--color-washi)', fg: 'var(--color-text-muted)' },
};

// ─── 探索三出口选择（UI 偏好层，不落内核；目的 = 不被分析权在重开后仍被尊重）───
const EXIT_CHOICE_KEY = 'gp:exit-choice';
type ExitChoice = 'record-only' | 'necessary-task';

function readExitChoices(): Record<string, ExitChoice> {
  try {
    const raw = localStorage.getItem(EXIT_CHOICE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, ExitChoice>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function getExitChoice(id: string): ExitChoice | null {
  return readExitChoices()[id] ?? null;
}

function setExitChoice(id: string, choice: ExitChoice): void {
  try {
    const map = readExitChoices();
    map[id] = choice;
    localStorage.setItem(EXIT_CHOICE_KEY, JSON.stringify(map));
  } catch { /* ignore */ }
}

function clearExitChoice(id: string): void {
  try {
    const map = readExitChoices();
    delete map[id];
    localStorage.setItem(EXIT_CHOICE_KEY, JSON.stringify(map));
  } catch { /* ignore */ }
}

/** 今天（本地日界；昨日内容可检索但不自动滚入今天，宪法第 10 条） */
function isToday(iso: string | null | undefined): boolean {
  if (!iso) return false;
  const d = new Date(iso);
  const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
      style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 200ms var(--ease-decelerate)' }}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function SubLabel({ children }: { children: ReactNode }) {
  return (
    <p style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', letterSpacing: '0.02em', fontWeight: 500 }}>
      {children}
    </p>
  );
}

/** 今日页三组折叠卡片（折叠是界面偏好，不落内核——Home 只是投影）
 *  variant：featured 主角卡（需要我亲自判断或行动，全页唯一强权重）/
 *           ledger 台账卡（今天发生了什么，弱化折叠）/
 *           candidate 虚线候选卡（待确认，朱印语义） */
function GroupCard({ title, count, open, onToggle, variant = 'ledger', children }: {
  title: string;
  count?: number;
  open: boolean;
  onToggle: () => void;
  variant?: 'featured' | 'ledger' | 'candidate';
  children: ReactNode;
}) {
  const cardClass =
    variant === 'featured' ? 'gp-card-featured'
    : variant === 'candidate' ? 'gp-card-dashed'
    : 'gp-card-ledger';
  const titleSize =
    variant === 'featured' ? 'var(--font-size-page-title)' : 'var(--font-size-section-title)';
  const titleColor = variant === 'ledger' ? 'var(--color-ink-soft)' : 'var(--color-ink)';
  const circleColor = variant === 'candidate' ? 'var(--color-danger)' : 'var(--color-accent)';
  return (
    <Card className={cardClass} style={{ position: 'relative' }}>
      <button
        onClick={onToggle}
        aria-expanded={open}
        className="gp-btn-ghost"
        style={{
          width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          padding: '0', minHeight: '36px', textAlign: 'left', color: titleColor,
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)' }}>
          <span style={{
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            width: '22px', height: '22px', borderRadius: '50%',
            border: `var(--stroke-main) solid ${circleColor}`, color: circleColor,
            fontSize: 'var(--font-size-micro)', fontFamily: 'var(--font-family-display)', flexShrink: 0,
          }}>
            {open ? '−' : '+'}
          </span>
          <span style={{ fontFamily: 'var(--font-family-display)', fontSize: titleSize, fontWeight: 500, textWrap: 'balance' }}>
            {title}
          </span>
          {typeof count === 'number' && count > 0 && <Tag variant="outline">{count}</Tag>}
        </span>
        <Chevron open={open} />
      </button>
      {open && <div style={{ marginTop: 'var(--spacing-md)' }}>{children}</div>}
    </Card>
  );
}

export function NowPage({ scheduleRequest, onScheduleOpened, onOpenSyllabus, onOpenChat, onCommitment, onOpenScene, onStartWork }: { onOpenChat: (mode?: ChatMode, seedText?: string, carryContextIds?: string[]) => void; onCommitment: () => void; onOpenScene?: (instanceId: string) => void; onStartWork?: () => void; scheduleRequest?: string | null; onScheduleOpened?: () => void; onOpenSyllabus?: () => void }) {
  const { kernel, version, commit, rehydrateSession } = useKernel();
  void version;
  const view = kernel.getNowView();

  // 待确认候选：pending + 暂缓到期（暂缓中的不出现，绝不催促）
  const pending = [...kernel.getPendingProposals(), ...kernel.getDueDeferredProposals()];
  const pendingCount = pending.length;

  // 今日页三组折叠（UI 偏好，非业务状态）：主角组默认展开；
  // 「今天发生了什么」是过去台账，空时默认折叠弱化——但若已有"正在做的事"则默认展开（不能藏住进行中的事）
  const hasDoingAtMount = kernel.queryContext({ type: 'action', status: 'active' })
    .some((a) => (a as Record<string, unknown>).action_status === 'in-progress');
  const [groups, setGroups] = useState<{ happened: boolean; act: boolean; candidates: boolean }>({
    happened: hasDoingAtMount,
    act: true,
    candidates: pendingCount > 0,
  });
  // 退出选择变更后强制本页刷新（读取 localStorage 偏好）
  const [exitTick, setExitTick] = useState(0);
  void exitTick;

  // 完成流（B3 三级完成路径，弹窗组件 CompleteActionDialog 内部自管级别与字段）
  const [completingAction, setCompletingAction] = useState<AnyObject | null>(null);
  /**
   * T1：实际用时结算失败时的提示。结算只写本机排期层，
   * 写不进去要明确告知，避免用户以为已经记下了真实耗时。
   */
  const [timingNotice, setTimingNotice] = useState<string | null>(null);
  // M4 纠偏片①：经验召回的**显式**锚点——用户亲自选当前任务，不再用 pendingAll[0] 猜。
  // null = 未选（保持安静，不渲染召回）。
  const [recallTaskId, setRecallTaskId] = useState<string | null>(null);
  const [draftOpen, setDraftOpen] = useState(false);
  const draftReturnFocus = useRef<HTMLButtonElement | null>(null);
  function closeDraft() {
    setDraftOpen(false);
    requestAnimationFrame(() => draftReturnFocus.current?.focus());
  }
  // 待确认候选 → 确认门面板
  const [gateProposal, setGateProposal] = useState<Proposal | null>(null);
  // 待确认候选批量勾选（UI 临时态，不入库）；批量接受/拒绝/暂缓，逐条修改仍走"看看"
  const [checkedCands, setCheckedCands] = useState<ReadonlySet<string>>(new Set());
  function toggleCand(id: string) {
    setCheckedCands((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }
  function toggleAllCands() {
    setCheckedCands((prev) => (prev.size >= pending.length ? new Set() : new Set(pending.map((p) => p.id))));
  }
  function runBatchCands(kind: 'accept' | 'reject' | 'defer') {
    pending.forEach((p) => {
      if (!checkedCands.has(p.id)) return;
      try {
        if (kind === 'accept') kernel.confirmProposal(p.id);
        else if (kind === 'defer') kernel.deferProposal(p.id);
        else if (p.proposal_status === 'pending') kernel.rejectProposal(p.id); // 暂缓到期项不支持直接拒绝，跳过避免抛错
      } catch (e) { console.warn('批量处理提案失败', p.id, e); }
    });
    setCheckedCands(new Set());
    commit();
  }
  const checkedCandList = pending.filter((p) => checkedCands.has(p.id));
  const checkedCandCount = checkedCandList.length;
  // 情境快照（legacy/web 单条字符串）
  const [editingContext, setEditingContext] = useState(false);
  const [contextInput, setContextInput] = useState(() => localStorage.getItem('gp:context-snapshot') ?? '');
  // 9B-2b file 权威情境：按 scope 分组；与 legacy 快照不双写，迁移留 D2
  const [ctxFileMode, setCtxFileMode] = useState<boolean | null>(null);
  const [fileContexts, setFileContexts] = useState<ContextInputObj[]>([]);
  const [ctxThreadTitles, setCtxThreadTitles] = useState<Record<string, string>>({});
  const [ctxDraft, setCtxDraft] = useState('');
  const [ctxBusy, setCtxBusy] = useState(false);
  async function hydrateFileContexts() {
    if (!hasMainConversation()) { setCtxFileMode(false); return; }
    const sess = await readConversationSession();
    if (!sess || sess.mode !== 'file') { setCtxFileMode(false); return; }
    setCtxFileMode(true);
    setFileContexts(contextsFromObjects(sess.projection?.objects as { type?: string }[] | undefined));
    const titles: Record<string, string> = {};
    fileThreadsFromProjection(sess.projection?.objects).threads.forEach((t) => { titles[t.id] = t.title; });
    setCtxThreadTitles(titles);
  }
  useEffect(() => { void hydrateFileContexts(); /* 挂载探测一次 */ }, []);
  async function ctxAct(fn: () => Promise<unknown>) {
    setCtxBusy(true);
    try { await fn(); await hydrateFileContexts(); } finally { setCtxBusy(false); }
  }
  async function ctxCreateGlobal() {
    const v = ctxDraft.trim();
    if (!v) return;
    setCtxBusy(true);
    try { await createUserContext({ scopeRef: 'global_workspace', content: v, makeCurrent: true }); setCtxDraft(''); await hydrateFileContexts(); }
    finally { setCtxBusy(false); }
  }
  const ctxGlobalLive = fileContexts.filter((c) => c.scope_ref === 'global_workspace' && c.status !== 'archived');
  const globalCurrentCtx = currentInScope(fileContexts, 'global_workspace');
  const globalOtherCtx = ctxGlobalLive.filter((c) => c.id !== globalCurrentCtx?.id);
  const threadCtxList = fileContexts.filter((c) => c.scope_ref.startsWith('conversation_thread:') && c.status !== 'archived');
  function renderCtxRow(c: ContextInputObj) {
    const stale = isStale(c);
    const tid = c.scope_ref.startsWith('conversation_thread:') ? c.scope_ref.slice('conversation_thread:'.length) : '';
    const scopeLabel = c.scope_ref === 'global_workspace' ? '全局' : `对话·${ctxThreadTitles[tid] ?? '未命名'}`;
    return (
      <span key={c.id} className="gp-tag" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--font-size-caption)', maxWidth: '100%' }}>
        <span style={{ color: 'var(--color-text-disabled)' }}>{scopeLabel}</span>
        {stale && <span style={{ color: 'var(--color-text-muted)' }}>可能已过时</span>}
        {c.status === 'proposed' && <span style={{ color: 'var(--color-accent-strong)' }}>待确认</span>}
        {c.is_current && c.status !== 'proposed' && <span>当前</span>}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 220 }}>{c.content}</span>
        {c.status === 'proposed' ? (
          <button type="button" disabled={ctxBusy} style={CTX_MINI_BTN} onClick={() => void ctxAct(async () => { await confirmContextCandidate(c.id); })}>确认</button>
        ) : (!c.is_current && (
          <button type="button" disabled={ctxBusy} style={CTX_MINI_BTN} onClick={() => void ctxAct(async () => { await activateContext(c.id); })}>设为当前</button>
        ))}
        <button type="button" disabled={ctxBusy} style={CTX_MINI_BTN} onClick={() => void ctxAct(async () => { await archiveContext(c.id); })}>归档</button>
      </span>
    );
  }
  // 正在展开机会卡片的"正在做"条目
  const [opportunitiesFor, setOpportunitiesFor] = useState<string | null>(null);
  // 就地编辑待办（改时间/内容）：editingId + 草稿
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editCost, setEditCost] = useState('');
  // B2：在目标清单下"加一步"的草稿（按目标 id 存，UI 层临时态，不入库）
  const [stepDraft, setStepDraft] = useState<Record<string, string>>({});
  // D-018①：此刻最重要（阶段承诺正文 / 目标标题）内联编辑，UI 临时态
  const [focusDraft, setFocusDraft] = useState<{ id: string; field: 'content' | 'title'; text: string } | null>(null);
  // 经验草稿确认后，即使“今日安排”重水合折叠，主区仍明确显示新行动回执。
  const [confirmedActionId, setConfirmedActionId] = useState<string | null>(null);
  // 展开的任务清单 id（默认折叠为标签行，多份清单可并排看到标签；展开偏好持久化在 UI 层，非内核数据）
  const [expandedLists, setExpandedLists] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem('gp:list-expanded') ?? '[]') as string[]; } catch { return []; }
  });
  function toggleList(id: string) {
    setExpandedLists((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      localStorage.setItem('gp:list-expanded', JSON.stringify(next));
      return next;
    });
  }

  // gp:flags 首个开关：分领域模式卡
  const showDomainModes = getFlag('domainModes');

  // 正在做的事：in-progress 行动（探索三出口）
  const doingActions = kernel.queryContext({ type: 'action', status: 'active' })
    .filter((a) => (a as Record<string, unknown>).action_status === 'in-progress')
    .slice(0, 5);

  // 记录后从无到有出现"正在做的事"时，自动展开台账组，避免新记录被折叠藏住（用户仍可手动收起）
  useEffect(() => {
    if (doingActions.length > 0) {
      setGroups((g) => (g.happened ? g : { ...g, happened: true }));
    }
  }, [doingActions.length]);

  // 全部 pending 行动（按到期排序）；同一份计划清单的步骤靠 parent_goal_id 收进一个框
  const activeGoals = kernel.queryContext({ type: 'goal', status: 'active' });
  const goalMap = new Map(activeGoals.map((g) => [g.id, g]));
  // B2：可挂接的目标（进行中/方向假设；已结束的不作为清单容器）
  const attachableGoals = activeGoals.filter((g) => {
    const gs = (g as Record<string, unknown>).goal_status as string;
    return gs === 'active' || gs === 'exploring';
  });
  const pendingAll = kernel.queryContext({ type: 'action', status: 'active' })
    .filter((a) => (a as Record<string, unknown>).action_status === 'pending')
    .sort((a, b) => {
      const da = (a as Record<string, unknown>).due_date as string | null;
      const db = (b as Record<string, unknown>).due_date as string | null;
      if (!da) return 1;
      if (!db) return -1;
      return da.localeCompare(db);
    });
  // T1 时间规划：排期覆盖层可引用任何仍在档案里的行动（含本周已完成，用于计划/实际对照）
  const planActions = kernel.queryContext({ type: 'action', status: 'active' });
  const groupedPending = groupActionsByGoal(pendingAll, (gid) => goalMap.has(gid));
  // 不属于清单的散行动，沿用旧的最多 5 条
  const orphanActions = groupedPending.orphanIds
    .map((id) => groupedPending.byId.get(id))
    .filter((x): x is AnyObject => !!x)
    .slice(0, 5);
  // D-018③：还没有任何待办步骤的清单也显示出来，给一个内联"加第一步"输入框（不必先 QuickRecord 再归入）
  const groupedGoalIds = new Set(groupedPending.groups.map((g) => g.goalId));
  const emptyListGoals = attachableGoals.filter((g) => !groupedGoalIds.has(g.id));
  const allPendingGroups: { goalId: string; actionIds: string[] }[] = [
    ...groupedPending.groups,
    ...emptyListGoals.map((g) => ({ goalId: g.id, actionIds: [] as string[] })),
  ];

  // 今天发生了什么（账本投影，仅今日；in-progress 不在此重复）
  const todayItems = [
    ...kernel.queryContext({ type: 'action', status: 'active' })
      .filter((a) => {
        const o = a as Record<string, unknown>;
        return o.action_status === 'done' && isToday(o.completed_at as string | null | undefined);
      })
      .map((o) => ({ obj: o, tag: '完成' as const, variant: 'experience' as const })),
    ...kernel.queryContext({ type: 'reflection', status: 'active' })
      .filter((r) => isToday((r as Record<string, unknown>).created_at as string))
      .map((o) => ({ obj: o, tag: '反思' as const, variant: 'reflection' as const })),
    ...kernel.queryContext({ type: 'note', status: 'active' })
      .filter((n) => isToday((n as Record<string, unknown>).created_at as string))
      .map((o) => ({ obj: o, tag: '笔记' as const, variant: 'default' as const })),
    ...kernel.queryContext({ type: 'event', status: 'active' })
      .filter((e) => isToday((e as Record<string, unknown>).created_at as string))
      .map((o) => ({ obj: o, tag: '经历' as const, variant: 'default' as const })),
  ]
    .sort((a, b) => {
      const ta = (a.obj as Record<string, unknown>).created_at as string;
      const tb = (b.obj as Record<string, unknown>).created_at as string;
      return tb.localeCompare(ta);
    });
  // 今日完成/反思/记录不设条数上限——一天可能完成很多事，全部展示（范围已由 isToday 限定为今天，区域可滚动）

  function toggleGroup(key: keyof typeof groups) {
    setGroups((g) => ({ ...g, [key]: !g[key] }));
  }

  function openComplete(action: AnyObject) {
    // 弹窗内部在 action.id 变化时重置为 L0 干净态
    setCompletingAction(action);
  }

  /** T1：从排期块点“开始做”——行动进入进行中，计时由本机排期层记录。 */
  async function startScheduledAction(action: AnyObject): Promise<boolean> {
    try {
      const r = action as Record<string, unknown>;
      if (r.action_status === 'pending') {
        // file 模式的 action 状态变更必须走主进程领域命令；读模型靠 rehydrate 刷新。
        // 键绑定当前对象版本：双击重放只落一次；取消后重新开始时版本已变，不会命中旧回执。
        await startWeeklyAction(action.id, { idempotencyKey: `t1-start-${action.id}-${String(r.updated_at ?? '')}` });
        await rehydrateSession();
      }
      return true;
    } catch (e) {
      console.warn('开始排期行动失败', action.id, e);
      return false;
    }
  }

  function pauseAction(action: AnyObject) {
    // "放一放"：取消状态可随时恢复（状态机 cancelled→pending）
    kernel.transitionTypeStatus(action.id, 'cancelled');
    commit();
  }

  // ─── B2 行动松耦合：目标下加一步 / 移出清单 / 归入清单 ───────────────
  function submitStep(goalId: string) {
    const title = (stepDraft[goalId] ?? '').trim();
    if (!title) return;
    addStepUnderGoal(kernel, { title, goalId });
    setStepDraft((d) => ({ ...d, [goalId]: '' }));
    // 空清单加第一步后保持展开，避免刚落下的步骤被折叠藏住
    setExpandedLists((prev) => {
      if (prev.includes(goalId)) return prev;
      const next = [...prev, goalId];
      localStorage.setItem('gp:list-expanded', JSON.stringify(next));
      return next;
    });
    commit();
  }
  // D-018①：开始编辑此刻最重要（承诺正文 content / 目标标题 title）
  function startEditFocus(obj: AnyObject) {
    const o = obj as Record<string, unknown>;
    const field = o.type === 'commitment' ? 'content' : 'title';
    setFocusDraft({ id: obj.id, field, text: String(o[field] ?? '') });
  }
  function saveEditFocus() {
    if (!focusDraft) return;
    const text = focusDraft.text.trim();
    if (text) kernel.updateObject(focusDraft.id, { [focusDraft.field]: text });
    setFocusDraft(null);
    commit();
  }
  function detachRow(action: AnyObject) {
    detachAction(kernel, action.id); // 只清挂接，行动保留为独立散行动
    commit();
  }
  function attachRow(action: AnyObject, goalId: string) {
    if (!goalId) return;
    attachActionToGoal(kernel, action.id, goalId);
    commit();
  }

  function startEditAction(action: AnyObject) {
    setEditingId(action.id);
    setEditTitle(objectTitle(action as Record<string, unknown>));
    setEditCost(((action as Record<string, unknown>).estimated_cost as string) ?? '');
  }

  function saveEditAction(action: AnyObject) {
    const title = editTitle.trim();
    if (title) {
      kernel.updateObject(action.id, {
        title,
        estimated_cost: editCost.trim() || null,
      });
      commit();
    }
    setEditingId(null);
  }

  /** 单个待办行：勾选完成 + 就地改时间/内容 + 放一放（清单框与散行动共用）。
   *  inList=true 表示它当前挂在某目标清单里，提供"移出清单"；否则是独立散行动，可"归入清单"。 */
  function renderActionRow(action: AnyObject, idx: number, inList = false) {
    const a = action as Record<string, unknown>;
    const dueDate = a.due_date as string | null;
    const isOverdue = !!(dueDate && new Date(dueDate) < new Date());
    const kind = (a.action_kind as string) ?? 'task';
    const editing = editingId === action.id;
    return (
      <div
        key={action.id}
        style={{
          display: 'flex', alignItems: 'flex-start', gap: 'var(--spacing-md)',
          padding: 'var(--spacing-sm) var(--spacing-sm)', borderRadius: 'var(--radius-tag)',
          margin: '0 -4px',
        }}
      >
        <button
          aria-label="标记完成"
          onClick={() => openComplete(action)}
          className="gp-checkbox"
          style={{ marginTop: '3px' }}
        >
          {idx === 0 && <IconCheck size={13} style={{ opacity: 0.5 }} />}
        </button>
        <div style={{ flex: 1, minWidth: 0 }}>
          {editing ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <input
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                autoFocus
                aria-label="行动内容"
                style={{
                  width: '100%', boxSizing: 'border-box',
                  border: '1px solid var(--color-ink)', borderRadius: 'var(--radius-input)',
                  padding: '4px 8px', fontSize: 'var(--font-size-body)',
                  fontFamily: 'var(--font-family-body)', background: 'var(--color-paper)', color: 'var(--color-ink)',
                }}
                onKeyDown={(e) => {
                  if (matchKey(e, KEYS.form.submitInline)) saveEditAction(action);
                  if (e.key === 'Escape') setEditingId(null);
                }}
              />
              <input
                value={editCost}
                onChange={(e) => setEditCost(e.target.value)}
                placeholder="预计耗时，如 15 分钟（可含时间，如 下午3:15）"
                style={{
                  width: '100%', boxSizing: 'border-box',
                  border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-input)',
                  padding: '3px 8px', fontSize: 'var(--font-size-aux)',
                  fontFamily: 'var(--font-family-body)', background: 'var(--color-paper)', color: 'var(--color-ink)',
                }}
              />
              <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
                <button onClick={() => saveEditAction(action)} className="gp-btn-primary" style={{ minHeight: '28px', fontSize: 'var(--font-size-aux)', padding: '0 12px' }}>保存</button>
                <button onClick={() => setEditingId(null)} className="gp-btn-ghost" style={{ minHeight: '28px', fontSize: 'var(--font-size-aux)' }}>取消</button>
              </div>
            </div>
          ) : (
            <>
              <p style={{ margin: 0, fontSize: 'var(--font-size-body)', lineHeight: 1.5 }}>
                {objectTitle(a)}
              </p>
              <div style={{ marginTop: '4px', display: 'flex', gap: 'var(--spacing-sm)', alignItems: 'center', flexWrap: 'wrap' }}>
                <Tag>{kind === 'experiment' ? '探索实验' : kind === 'exploration' ? '探索' : '行动'}</Tag>
                {!!a.estimated_cost && (
                  <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                    {String(a.estimated_cost)}
                  </span>
                )}
                {isOverdue && (
                  <span style={{ color: 'var(--color-paper)', fontSize: 'var(--font-size-micro)', backgroundColor: 'var(--color-accent)', padding: '1px 6px', borderRadius: 'var(--radius-tag)', fontWeight: 600 }}>
                    已到期
                  </span>
                )}
                {dueDate && !isOverdue && (
                  <span style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
                    截止 {new Date(dueDate).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })}
                  </span>
                )}
                <button
                  onClick={() => startEditAction(action)}
                  className="gp-btn-ghost"
                  style={{ padding: '0 4px', minHeight: '20px', fontSize: 'var(--font-size-caption)' }}
                >
                  改
                </button>
                <button
                  onClick={() => pauseAction(action)}
                  className="gp-btn-ghost"
                  style={{ padding: '0 4px', minHeight: '20px', fontSize: 'var(--font-size-caption)' }}
                >
                  放一放
                </button>
                {inList ? (
                  <button
                    onClick={() => detachRow(action)}
                    title="从这份清单移出，变为独立行动（不会删除）"
                    className="gp-btn-ghost"
                    style={{ padding: '0 4px', minHeight: '20px', fontSize: 'var(--font-size-caption)' }}
                  >
                    移出清单
                  </button>
                ) : attachableGoals.length > 0 ? (
                  <select
                    value=""
                    title="把这条独立行动归入某份目标清单（可不归）"
                    onChange={(e) => { attachRow(action, e.target.value); e.target.value = ''; }}
                    style={{
                      border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-input)',
                      padding: '0 4px', minHeight: '20px', fontSize: 'var(--font-size-caption)',
                      background: 'transparent', color: 'var(--color-text-muted)', cursor: 'pointer',
                    }}
                  >
                    <option value="">归入清单…</option>
                    {attachableGoals.map((g) => (
                      <option key={g.id} value={g.id}>{objectTitle(g as Record<string, unknown>)}</option>
                    ))}
                  </select>
                ) : null}
              </div>
              <ExecutionModeControls action={action} />
            </>
          )}
        </div>
      </div>
    );
  }

  function createExperiment(action: AnyObject, card: OpportunityCard) {
    const input = experimentFromOpportunity(card, objectTitle(action as Record<string, unknown>));
    kernel.recordObject({
      type: 'action',
      title: input.title,
      description: input.description,
      action_status: 'pending',
      action_kind: input.action_kind,
      expected_learning: input.expected_learning,
      estimated_cost: input.estimated_cost,
      reversibility: input.reversibility,
      origin: input.origin as never,
    });
    commit();
  }

  function formHypothesis(action: AnyObject) {
    const o = action as Record<string, unknown>;
    const origin = (o.origin as string) ?? 'unknown';
    kernel.recordObject({
      type: 'goal',
      title: `关于「${objectTitle(o)}」的新可能`,
      description: '从"正在做的事"里长出来的方向假设——完成相关探索后回来校准它。',
      goal_status: 'exploring',
      goal_origin: origin as never,
      certainty: 0.3,
    });
    commit();
  }

  // ─── 探索三出口 ─────────────────────────────────────────
  function chooseRecordOnly(action: AnyObject) {
    // 只记录，不分析：收起机会，持久化"不被分析"偏好
    setExitChoice(action.id, 'record-only');
    setOpportunitiesFor(null);
    setExitTick((t) => t + 1);
  }

  function chooseNecessaryTask(action: AnyObject) {
    // 这是必要任务，先完成：转入安静执行 + 打开完成流
    setExitChoice(action.id, 'necessary-task');
    setOpportunitiesFor(null);
    setExitTick((t) => t + 1);
    openComplete(action);
  }

  function resetExit(action: AnyObject) {
    // 随时可改主意（被放下的探索可重开）
    clearExitChoice(action.id);
    setExitTick((t) => t + 1);
  }

  const nowDetailsRef = useRef<HTMLDetailsElement | null>(null);
  /* 「更多安排」默认收起：首屏只回答「现在做什么」，其余交给上面那行交代，用户点了再展开。
     注意闭合的 <details> 会被 Chromium 施加 content-visibility:hidden，所以需要读到里面的
     自动化步骤必须先真实点一下「继续」把它展开，不能假设默认可见。 */
  const primaryAction = doingActions[0] ?? pendingAll[0] ?? null;
  const latestCompleted = todayItems.find((item) => item.tag === '完成')?.obj ?? null;
  const focusLabel = doingActions.length ? '进行中'
    : primaryAction ? '接下来'
    : latestCompleted ? '最近完成' : '今日行动';
  function revealToday() {
    if (nowDetailsRef.current) nowDetailsRef.current.open = true;
    setGroups((g) => ({ ...g, act: true }));
    requestAnimationFrame(() => nowDetailsRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  }

  return (
    <div className="gp-now-page" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-lg)' }}>
      <section className="gp-now-focus" aria-labelledby="gp-now-focus-title">
        <div className="gp-focus-copy">
          <span className="gp-focus-kicker">{focusLabel}</span>
          <h1 id="gp-now-focus-title">{primaryAction ? objectTitle(primaryAction as Record<string, unknown>) : latestCompleted ? objectTitle(latestCompleted as Record<string, unknown>) : '今天想做什么？'}</h1>
          {!!(primaryAction as Record<string, unknown> | null)?.due_date && <p className="gp-now-focus-meta">截止 {new Date(String((primaryAction as Record<string, unknown>).due_date)).toLocaleString('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</p>}
          <button className="gp-btn-primary gp-now-primary" data-testid="gp-now-primary-action" onClick={primaryAction ? revealToday : latestCompleted ? () => onOpenChat('reflect', `我想复盘今天完成的「${objectTitle(latestCompleted as Record<string, unknown>)}」。`) : onStartWork}>{primaryAction ? '继续' : latestCompleted ? '写一句复盘' : '写下想做的事'}<IconArrowRight size={15} /></button>
          {latestCompleted && primaryAction && (
            <p className="gp-now-glance" data-testid="gp-now-glance">
              <span>今天已完成 {todayItems.filter(item => item.tag === '完成').length} 件</span>
              <span>最近 · {objectTitle(latestCompleted as Record<string, unknown>)}</span>
            </p>
          )}
        </div>
        {confirmedActionId ? createPortal(<div role="status" className="gp-now-created" data-testid="gp-now-action-confirmed" data-action-id={confirmedActionId}><span>已创建行动，并保留经验来源。实际帮助留待行动结果与你的复盘判断。</span><button type="button" aria-label="关闭创建回执" onClick={() => setConfirmedActionId(null)}>×</button></div>, document.body) : null}
      </section>
      <SceneReminderCard onOpenScene={onOpenScene} />
      {/* 草稿不能藏在「今日安排」折叠里：从跨场景／经验卡存下的草稿必须在首页就能看到。 */}
      <ActionDraftBanner open={draftOpen} onOpen={() => setDraftOpen(true)} onClose={closeDraft} />
      {pendingCount > 0 && <button className="gp-now-decisions" onClick={() => { revealToday(); setGroups((g) => ({ ...g, candidates: true })); }}><span>有 {pendingCount} 件事等你决定</span><IconArrowRight size={14} /></button>}
      <details ref={nowDetailsRef} className="gp-now-details" hidden={pendingAll.length + doingActions.length + pendingCount === 0}>
        <summary>更多安排 <span>{pendingAll.length + doingActions.length}</span></summary>
      {/* ═══ 组二：需要我亲自判断或行动 ═══ */}
      <GroupCard title="需要我亲自判断或行动" variant="featured" open={groups.act} onToggle={() => toggleGroup('act')}>
        <ReminderList />
        <SubLabel>此刻最重要的一件事</SubLabel>
        {view.mostImportant.object ? (
          <>
            {focusDraft?.id === view.mostImportant.object.id ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
                <textarea
                  className="gp-input"
                  rows={3}
                  autoFocus
                  value={focusDraft.text}
                  onChange={(e) => setFocusDraft({ ...focusDraft, text: e.target.value })}
                  onKeyDown={(e) => {
                    if (matchKey(e, KEYS.form.submitInline)) { e.preventDefault(); saveEditFocus(); }
                    if (e.key === 'Escape') setFocusDraft(null);
                  }}
                  style={{ resize: 'vertical', width: '100%', fontSize: 'var(--font-size-stat)', fontFamily: 'var(--font-family-display)' }}
                />
                <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
                  <button onClick={saveEditFocus} className="gp-btn-primary" style={{ padding: '2px 10px', minHeight: '28px', fontSize: 'var(--font-size-caption)' }}>保存</button>
                  <button onClick={() => setFocusDraft(null)} className="gp-btn-ghost" style={{ padding: '2px 10px', minHeight: '28px', fontSize: 'var(--font-size-caption)' }}>取消</button>
                </div>
              </div>
            ) : (
              <p style={{
                margin: 0,
                fontSize: 'var(--font-size-stat)',
                fontFamily: 'var(--font-family-display)',
                lineHeight: 1.4,
                fontWeight: 400,
                letterSpacing: 'var(--letter-spacing-display)',
              }}>
                {objectTitle(view.mostImportant.object as Record<string, unknown>)}
              </p>
            )}
            <div style={{ marginTop: 'var(--spacing-md)', display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
              <span className="gp-sticker" style={{ transform: 'rotate(-1.5deg)' }}>
                {view.mostImportant.source}
              </span>
              <SourceLabel source={String(view.mostImportant.object.source)} time={timeAgo(view.mostImportant.object.created_at)} />
              {focusDraft?.id !== view.mostImportant.object.id && (
                <button
                  onClick={() => startEditFocus(view.mostImportant.object!)}
                  className="gp-btn-ghost" style={{ padding: '2px 8px', minHeight: '28px', fontSize: 'var(--font-size-caption)' }}
                  title={view.mostImportant.object.type === 'commitment' ? '修改这段阶段承诺的正文' : '修改这件事的标题'}
                >
                  改
                </button>
              )}
              {(view.mostImportant.object as Record<string, unknown>).type === 'goal' ? (
                <>
                  <button
                    onClick={() => { kernel.transitionTypeStatus(view.mostImportant.object!.id, 'completed'); commit(); }}
                    className="gp-btn-ghost" style={{ padding: '2px 8px', minHeight: '28px', fontSize: 'var(--font-size-caption)', marginLeft: 'auto' }}
                    title="这件事到此完成，从今日焦点移到成长记录"
                  >
                    标记完成
                  </button>
                  <button
                    onClick={() => { kernel.transitionTypeStatus(view.mostImportant.object!.id, 'released'); commit(); }}
                    className="gp-btn-ghost" style={{ padding: '2px 8px', minHeight: '28px', fontSize: 'var(--font-size-caption)' }}
                    title="先放下，以后还能重新捡起来"
                  >
                    先放下
                  </button>
                </>
              ) : (
                <>
                  <button
                    onClick={() => {
                      const c = view.mostImportant.object as Record<string, unknown>;
                      kernel.transitionTypeStatus(c.id as string, 'fulfilled');
                      // 连带结束其关联目标，保证一键从今日焦点消失（承诺是目标的派生）
                      const gid = c.related_goal_id as string | null | undefined;
                      if (gid) {
                        const g = kernel.queryContext({ type: 'goal', status: 'active' }).find((o) => o.id === gid) as Record<string, unknown> | undefined;
                        if (g && (g.goal_status === 'active' || g.goal_status === 'exploring')) {
                          kernel.transitionTypeStatus(gid, 'completed');
                        }
                      }
                      commit();
                    }}
                    className="gp-btn-ghost" style={{ padding: '2px 8px', minHeight: '28px', fontSize: 'var(--font-size-caption)', marginLeft: 'auto' }}
                    title="履行承诺并把关联目标标记完成，从今日焦点移到成长记录"
                  >
                    完成并结束
                  </button>
                  <button
                    onClick={() => {
                      const c = view.mostImportant.object as Record<string, unknown>;
                      kernel.transitionTypeStatus(c.id as string, 'withdrawn');
                      const gid = c.related_goal_id as string | null | undefined;
                      if (gid) {
                        const g = kernel.queryContext({ type: 'goal', status: 'active' }).find((o) => o.id === gid) as Record<string, unknown> | undefined;
                        if (g && (g.goal_status === 'active' || g.goal_status === 'exploring')) {
                          kernel.transitionTypeStatus(gid, 'released');
                        }
                      }
                      commit();
                    }}
                    className="gp-btn-ghost" style={{ padding: '2px 8px', minHeight: '28px', fontSize: 'var(--font-size-caption)' }}
                    title="撤回承诺并把关联目标先放下，以后还能重新捡起"
                  >
                    撤回
                  </button>
                </>
              )}
            </div>
          </>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-md)', flexWrap: 'wrap' }}>
            <p style={{ margin: 0, fontSize: 'var(--font-size-body)', color: 'var(--color-text-muted)' }}>
              还没有确认的目标或阶段承诺——没关系，方向可以慢慢长出来。
            </p>
            <button onClick={() => onOpenChat('decide')} className="gp-btn-secondary" style={{ padding: '4px var(--spacing-md)', minHeight: '32px', fontSize: 'var(--font-size-aux)' }}>
              聊聊你想做什么 <IconArrowRight size={13} />
            </button>
            <button onClick={() => onCommitment()} className="gp-btn-ghost" style={{ padding: '4px var(--spacing-md)', minHeight: '32px', fontSize: 'var(--font-size-aux)' }}>
              形成阶段承诺
            </button>
          </div>
        )}

        <hr className="gp-divider-wave" />

        {/* 时之环 Preview1 / M4 学习闭环 A / 找回经验这几块是「回看与前瞻」，
            不是今天待办清单的一部分：它们必须始终可见，不能被「今日安排」的折叠
            连坐（折叠区在零待办时整体隐藏，会让复盘和日程一起消失）。已移到
            </details> 之后，见下方「回看与前瞻」分组。 */}



        <SubLabel>今天最小的现实行动</SubLabel>
        {allPendingGroups.length === 0 && orphanActions.length === 0 ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-md)' }}>
            <p style={{ margin: 0, fontSize: 'var(--font-size-body)', color: 'var(--color-text-muted)' }}>
              没有待办——维持也是一种状态。
            </p>
            <button onClick={() => onOpenChat('action')} className="gp-btn-secondary" style={{ padding: '4px var(--spacing-md)', minHeight: '32px', fontSize: 'var(--font-size-aux)' }}>
              拆一个小步骤 <IconArrowRight size={13} />
            </button>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
            {/* 每份计划清单是一个可折叠框：折叠时只剩一行标签，多份可并排看到；空清单也显示以便内联加第一步 */}
            {allPendingGroups.map((grp) => {
              const goal = goalMap.get(grp.goalId);
              const children = grp.actionIds
                .map((id) => groupedPending.byId.get(id))
                .filter((x): x is AnyObject => !!x);
              // 空清单默认展开，直接露出"加第一步"输入框；有步骤的按用户折叠偏好
              const expanded = children.length === 0 || expandedLists.includes(grp.goalId);
              return (
                <div
                  key={grp.goalId}
                  style={{
                    border: '1px solid var(--color-divider)',
                    borderRadius: 'var(--radius-card)',
                    padding: expanded ? '6px 10px 8px' : '2px 10px',
                    background: 'color-mix(in srgb, var(--color-kraft) 18%, transparent)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => toggleList(grp.goalId)}
                    aria-expanded={expanded}
                    style={{
                      display: 'flex', alignItems: 'center', gap: '8px', width: '100%',
                      padding: '4px 0', border: 'none', background: 'transparent',
                      cursor: 'pointer', textAlign: 'left',
                    }}
                  >
                    <span aria-hidden style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', width: '12px', flexShrink: 0 }}>
                      {expanded ? '▾' : '▸'}
                    </span>
                    <Tag>清单</Tag>
                    <span style={{ fontSize: 'var(--font-size-aux)', fontWeight: 600, fontFamily: 'var(--font-family-display)' }}>
                      {goal ? objectTitle(goal as Record<string, unknown>) : '任务清单'}
                    </span>
                    <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                      {children.length} 步待做
                    </span>
                  </button>
                  {expanded && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                      {children.map((action, i) => renderActionRow(action, i, true))}
                      {/* B2：在这份清单下直接加一步（理由可空、不问协作方式） */}
                      <input
                        value={stepDraft[grp.goalId] ?? ''}
                        onChange={(e) => setStepDraft((d) => ({ ...d, [grp.goalId]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (matchKey(e, KEYS.form.submitInline)) { e.preventDefault(); submitStep(grp.goalId); }
                        }}
                        placeholder={children.length === 0 ? '＋ 写下第一步，回车落下（可不写理由）' : '＋ 加一步，回车落下（可不写理由）'}
                        aria-label="给这份清单加一步"
                        style={{
                          marginTop: '4px', width: '100%', boxSizing: 'border-box',
                          border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-input)',
                          padding: '4px 8px', fontSize: 'var(--font-size-aux)',
                          fontFamily: 'var(--font-family-body)', background: 'transparent', color: 'var(--color-ink)',
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
            {/* 不属于任何清单的散行动，平铺 */}
            {orphanActions.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                {orphanActions.map((action, i) => renderActionRow(action, i))}
              </div>
            )}
          </div>
        )}

        <hr className="gp-divider-wave" />

        <SubLabel>一个尚未想清楚的问题</SubLabel>
        <div style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 'var(--spacing-md)' }} onClick={() => onOpenChat('reflect')}>
          {view.openQuestion.question ? (
            <>
              <span style={{
                width: '44px', height: '44px', borderRadius: '50%',
                border: 'var(--stroke-main) solid var(--color-accent)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: 'var(--color-accent)', flexShrink: 0,
              }}>
                <IconBulb size={22} />
              </span>
              <div style={{ flex: 1 }}>
                <p style={{ margin: 0, fontSize: 'var(--font-size-body)', fontFamily: 'var(--font-family-display)', fontWeight: 500 }}>
                  {objectTitle(view.openQuestion.question as Record<string, unknown>)}
                </p>
                <p style={{ margin: '2px 0 0', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
                  点击进入对话与思考 · 思辨模式
                </p>
              </div>
              <IconChat size={18} style={{ color: 'var(--color-text-muted)' }} />
            </>
          ) : (
            <>
              <span style={{
                width: '44px', height: '44px', borderRadius: '50%',
                border: 'var(--stroke-main) dashed var(--color-divider)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: 'var(--color-text-muted)', flexShrink: 0,
              }}>
                <IconBulb size={22} />
              </span>
              <p style={{ margin: 0, fontSize: 'var(--font-size-body)', color: 'var(--color-text-muted)' }}>
                有什么想不清楚的？点击开始思辨（也可以不想）
              </p>
            </>
          )}
        </div>

        {/* M4 纠偏片：一根能回看的枝条（问题 → 证据 → 思辨 → 验证行动 → 结果与复盘 → 回看） */}
        <QuestionBranch onOpenChat={onOpenChat} onRequestComplete={openComplete} />

        {/* 确认门待办（"什么需要我亲自判断"）——指向组三 */}
        {pendingCount > 0 && (
          <div style={{
            marginTop: 'var(--spacing-md)',
            display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', flexWrap: 'wrap',
            border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-tag)',
            padding: 'var(--spacing-sm) var(--spacing-md)',
          }}>
            <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
              有 {pendingCount} 条来自 AI / 系统的提案需要你亲自判断（未确认前不会生效）
            </span>
            <button onClick={() => setGroups((g) => ({ ...g, candidates: true }))} className="gp-btn-ghost" style={{ fontSize: 'var(--font-size-caption)', minHeight: '26px', color: 'var(--color-accent)' }}>
              去看待确认候选 <IconArrowRight size={11} />
            </button>
          </div>
        )}
      </GroupCard>

      {/* ═══ 组一：今天发生了什么 ═══ */}
      <GroupCard
        title="今天发生了什么"
        count={doingActions.length + todayItems.length}
        open={groups.happened}
        onToggle={() => toggleGroup('happened')}
        variant="ledger"
      >
        <SubLabel>我现在在意什么 · 正在做的事（每件事都有探索三出口）</SubLabel>

        {/* 分领域模式 chips（gp:flags.domainModes 开关，非等级） */}
        {showDomainModes && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--spacing-xs)', marginBottom: 'var(--spacing-md)' }}>
            {view.domainModes.map((m, i) => {
              const style = MODE_STYLE[m.mode] ?? MODE_STYLE['维持'];
              return (
                <span
                  key={i}
                  title={m.basis}
                  style={{
                    display: 'inline-flex', alignItems: 'center', gap: '6px',
                    padding: '4px var(--spacing-md)',
                    border: 'var(--stroke-thin) solid var(--color-divider)',
                    borderRadius: 'var(--radius-tag)',
                    backgroundColor: style.bg,
                    color: style.fg,
                    fontSize: 'var(--font-size-aux)',
                    maxWidth: '100%',
                  }}
                >
                  <strong style={{ fontWeight: 600 }}>{m.mode}</strong>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.domain}</span>
                </span>
              );
            })}
          </div>
        )}

        {/* 正在做的事（探索三出口：只记录 / 先完成必要任务 / 我愿意探索） */}
        {doingActions.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-xs)' }}>
            {doingActions.map((a) => {
              const o = a as Record<string, unknown>;
              const origin = (o.origin as string) ?? 'unknown';
              const expanded = opportunitiesFor === a.id;
              const cards = expanded ? heuristicOpportunities(objectTitle(o), origin as never) : [];
              const exitChoice = getExitChoice(a.id);
              return (
                <div key={a.id} style={{ borderBottom: '1px dashed var(--color-divider)', paddingBottom: 'var(--spacing-sm)', marginBottom: 'var(--spacing-xs)' }}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 'var(--spacing-sm)' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <p style={{ margin: 0, fontSize: 'var(--font-size-body)', lineHeight: 1.5 }}>
                        {objectTitle(o)}
                      </p>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '2px' }}>
                        <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)' }}>
                          来源：{ORIGIN_LABELS[origin as never] ?? '还不确定'}
                        </span>
                        {exitChoice && (
                          <Tag variant="outline">{exitChoice === 'record-only' ? '只记录 · 不分析' : '必要任务 · 安静执行'}</Tag>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* 探索三出口操作行 */}
                  <div style={{ display: 'flex', gap: 'var(--spacing-xs)', flexWrap: 'wrap', marginTop: '6px', alignItems: 'center' }}>
                    {!exitChoice ? (
                      <>
                        <button onClick={() => chooseRecordOnly(a)} className="gp-btn-ghost" title="只记录，不分析——记录就是全部目的" style={{ fontSize: 'var(--font-size-caption)', minHeight: '24px', padding: '2px 8px' }}>
                          只记录
                        </button>
                        <button onClick={() => chooseNecessaryTask(a)} className="gp-btn-ghost" title="这是必要任务，先完成——转入安静执行，不再提供机会引导" style={{ fontSize: 'var(--font-size-caption)', minHeight: '24px', padding: '2px 8px' }}>
                          <IconCheck size={12} /> 先完成必要任务
                        </button>
                        <button
                          onClick={() => setOpportunitiesFor(expanded ? null : a.id)}
                          aria-expanded={expanded}
                          className="gp-btn-ghost"
                          style={{ fontSize: 'var(--font-size-caption)', minHeight: '24px', padding: '2px 8px', color: 'var(--color-accent)' }}
                        >
                          <IconExplore size={12} /> 我愿意探索
                        </button>
                        <button onClick={() => pauseAction(a)} className="gp-btn-ghost" title="放一放，可随时恢复" style={{ fontSize: 'var(--font-size-caption)', minHeight: '24px', padding: '2px 8px', color: 'var(--color-text-muted)' }}>
                          放一放
                        </button>
                      </>
                    ) : (
                      <>
                        <button onClick={() => openComplete(a)} className="gp-btn-ghost" style={{ fontSize: 'var(--font-size-caption)', minHeight: '24px', padding: '2px 8px' }}>
                          <IconCheck size={12} /> 完成
                        </button>
                        <button onClick={() => resetExit(a)} className="gp-btn-ghost" title="随时可以改主意" style={{ fontSize: 'var(--font-size-caption)', minHeight: '24px', padding: '2px 8px', color: 'var(--color-text-muted)' }}>
                          之后想探索也行
                        </button>
                        <button onClick={() => pauseAction(a)} className="gp-btn-ghost" title="放一放，可随时恢复" style={{ fontSize: 'var(--font-size-caption)', minHeight: '24px', padding: '2px 8px', color: 'var(--color-text-muted)' }}>
                          放一放
                        </button>
                      </>
                    )}
                  </div>

                  {/* 机会卡片（探索三出口之"我愿意进一步探索"才出现；Level 0 启发式文案库） */}
                  {expanded && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-xs)', padding: 'var(--spacing-sm)', border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-card)', marginTop: 'var(--spacing-xs)' }}>
                      <p style={{ margin: 0, fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                        这些只是本地启发式的联想，不是建议，更不是答案。不做也完全可以。
                      </p>
                      {cards.map((card, ci) => (
                        <div key={ci} style={{ padding: 'var(--spacing-xs) var(--spacing-sm)', border: 'var(--stroke-thin) solid var(--color-divider)', borderRadius: 'var(--radius-tag)', backgroundColor: 'var(--surface-veil)' }}>
                          <p style={{ margin: 0, fontSize: 'var(--font-size-caption)', fontWeight: 600 }}>
                            {card.kind === 'adjacent' ? '邻接' : '破壁'} · {card.title}
                          </p>
                          <p style={{ margin: '4px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-ink)', lineHeight: 1.6 }}>
                            {card.detail}
                          </p>
                          <p style={{ margin: '4px 0 0', fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)' }}>
                            成本 {card.estimatedCost} · {card.reversibility === 'reversible' ? '完全可逆' : '部分可逆'} · 可能了解到：{card.expectedLearning}
                          </p>
                          <p style={{ margin: '2px 0 0', fontSize: 'var(--font-size-micro)', color: 'var(--color-text-disabled)' }}>
                            {card.whySkippingIsOK}
                          </p>
                          <p style={{ margin: '2px 0 0', fontSize: 'var(--font-size-micro)', color: 'var(--color-text-disabled)' }}>
                            来源：{card.source}
                          </p>
                          <div style={{ display: 'flex', gap: 'var(--spacing-xs)', marginTop: '6px', flexWrap: 'wrap' }}>
                            <button onClick={() => createExperiment(a, card)} className="gp-btn-secondary" style={{ fontSize: 'var(--font-size-caption)', minHeight: '26px', padding: '2px 10px' }}>
                              生成探索实验
                            </button>
                            <button onClick={() => formHypothesis(a)} className="gp-btn-secondary" style={{ fontSize: 'var(--font-size-caption)', minHeight: '26px', padding: '2px 10px' }}>
                              形成方向假设
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <p style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
            没有正在进行的事。用 Ctrl+K 记一件"正在做的事"——只记录也可以，不分析。
          </p>
        )}

        {/* 情境：file 权威按 scope 分组（此刻页只把全局当前当作"当前处境"，线程情境单独标注、不自动发给 AI）；legacy/web 用单条快照，二者不双写 */}
        <div style={{ marginTop: 'var(--spacing-sm)', display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {ctxFileMode === true ? (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>当前处境</span>
                {globalCurrentCtx ? renderCtxRow(globalCurrentCtx) : (
                  <span style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>未设置全局情境</span>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <input
                  type="text"
                  value={ctxDraft}
                  onChange={(e) => setCtxDraft(e.target.value)}
                  placeholder="设置全局当前情境，如：期中周、求职季"
                  onKeyDown={(e) => { if (e.key === 'Enter') void ctxCreateGlobal(); if (e.key === 'Escape') setCtxDraft(''); }}
                  style={{
                    padding: '2px 8px', fontSize: 'var(--font-size-aux)',
                    border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-tag)',
                    fontFamily: 'var(--font-family-body)', background: 'var(--color-paper)', color: 'var(--color-ink)',
                    outline: 'none', width: '240px', minHeight: '24px',
                  }}
                />
                <button type="button" disabled={ctxBusy || !ctxDraft.trim()} onClick={() => void ctxCreateGlobal()} className="gp-btn-primary" style={{ padding: '2px 10px', fontSize: 'var(--font-size-caption)', minHeight: '24px' }}>
                  设为全局当前
                </button>
              </div>
              {globalOtherCtx.length > 0 && (
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>{globalOtherCtx.map(renderCtxRow)}</div>
              )}
              {threadCtxList.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-disabled)' }}>仅用于对话（不会作为全局处境，也不会自动发给 AI）</span>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>{threadCtxList.map(renderCtxRow)}</div>
                </div>
              )}
            </>
          ) : ctxFileMode === false ? (
            !editingContext ? (
              <button
                onClick={() => { setContextInput(localStorage.getItem('gp:context-snapshot') ?? ''); setEditingContext(true); }}
                className="gp-btn-ghost"
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: '4px', alignSelf: 'flex-start',
                  padding: '2px 10px', fontSize: 'var(--font-size-aux)',
                  border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-tag)',
                  color: contextInput ? 'var(--color-ink)' : 'var(--color-text-muted)',
                  minHeight: '24px',
                }}
                title="点击设置当前情境"
              >
                <IconPin size={12} />
                {contextInput || '设置当前情境（如：期中周、假期、求职季）'}
              </button>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                <input
                  type="text"
                  value={contextInput}
                  onChange={(e) => setContextInput(e.target.value)}
                  placeholder="期中周、假期、求职季…"
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      localStorage.setItem('gp:context-snapshot', contextInput.trim());
                      setEditingContext(false);
                      commit();
                    }
                    if (e.key === 'Escape') setEditingContext(false);
                  }}
                  style={{
                    padding: '2px 8px', fontSize: 'var(--font-size-aux)',
                    border: '1px solid var(--color-ink)', borderRadius: 'var(--radius-tag)',
                    fontFamily: 'var(--font-family-body)',
                    background: 'var(--color-paper)', color: 'var(--color-ink)',
                    outline: 'none', width: '200px', minHeight: '24px',
                  }}
                />
                <button
                  onClick={() => {
                    localStorage.setItem('gp:context-snapshot', contextInput.trim());
                    setEditingContext(false);
                    commit();
                  }}
                  className="gp-btn-primary"
                  style={{ padding: '2px 10px', fontSize: 'var(--font-size-caption)', minHeight: '24px' }}
                >
                  确定
                </button>
              </div>
            )
          ) : null}
        </div>

        <hr className="gp-divider-wave" />

        <SubLabel>今天发生了什么</SubLabel>
        {todayItems.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
            {todayItems.map((item, i, arr) => {
              const o = item.obj as Record<string, unknown>;
              const note = o.result_note as string | undefined;
              return (
                <div key={item.obj.id} style={{ display: 'flex', gap: 'var(--spacing-md)', alignItems: 'flex-start' }}>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flexShrink: 0, paddingTop: '4px' }}>
                    <span style={{
                      width: '10px', height: '10px', borderRadius: '50%',
                      border: 'var(--stroke-main) solid var(--color-ink)',
                      backgroundColor: item.variant === 'experience' ? 'var(--color-ink)' : 'var(--color-paper)',
                      flexShrink: 0,
                    }} />
                    {i < arr.length - 1 && (
                      <span style={{ width: '1.5px', flex: 1, minHeight: '20px', backgroundColor: 'var(--color-divider)', margin: '2px 0' }} />
                    )}
                  </div>
                  <div style={{ flex: 1, paddingBottom: i < arr.length - 1 ? 'var(--spacing-md)' : 0 }}>
                    <p style={{ margin: 0, fontSize: 'var(--font-size-body)', lineHeight: 1.5 }}>
                      {objectTitle(o)}
                    </p>
                    {note && (
                      <blockquote style={{
                        margin: '4px 0 0',
                        paddingLeft: 'var(--spacing-sm)',
                        borderLeft: '2px solid var(--color-kraft)',
                        fontSize: 'var(--font-size-aux)',
                        color: 'var(--color-text-muted)',
                        fontStyle: 'italic',
                        lineHeight: 1.5,
                      }}>
                        {note}
                      </blockquote>
                    )}
                    <div style={{ marginTop: '4px', display: 'flex', gap: 'var(--spacing-sm)', alignItems: 'center' }}>
                      <Tag variant={item.variant}>{item.tag}</Tag>
                      <SourceLabel source={String(o.source)} time={timeAgo((o.completed_at as string) ?? (o.created_at as string))} />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p style={{ margin: 0, fontSize: 'var(--font-size-body)', color: 'var(--color-text-muted)' }}>
            今天还没有记录。Ctrl+K 记点什么——只记录也可以，不需要想清楚。
          </p>
        )}
      </GroupCard>

      {/* ═══ 组三：待确认候选 ═══ */}
      <GroupCard title="待确认候选" variant="candidate" count={pendingCount} open={groups.candidates} onToggle={() => toggleGroup('candidates')}>
        <SubLabel>等待你确认的候选理解（AI / 系统提案，未确认前不会生效）</SubLabel>
        {pending.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={pending.length > 0 && checkedCandCount === pending.length}
                ref={(el) => { if (el) el.indeterminate = checkedCandCount > 0 && checkedCandCount < pending.length; }}
                onChange={toggleAllCands}
                aria-label="全选待确认候选"
              />
              全选
            </label>
            {checkedCandCount > 0 ? (
              <>
                <button onClick={() => runBatchCands('accept')} className="gp-btn-secondary" style={{ fontSize: 'var(--font-size-caption)', minHeight: '28px', padding: '2px 10px' }}>
                  批量接受（{checkedCandCount}）
                </button>
                <button onClick={() => runBatchCands('reject')} className="gp-btn-ghost" style={{ fontSize: 'var(--font-size-caption)', minHeight: '28px', padding: '2px 10px' }}>
                  批量拒绝（{checkedCandCount}）
                </button>
                <button onClick={() => runBatchCands('defer')} className="gp-btn-ghost" style={{ fontSize: 'var(--font-size-caption)', minHeight: '28px', padding: '2px 10px' }}>
                  批量暂缓（{checkedCandCount}）
                </button>
                <button onClick={() => setCheckedCands(new Set())} className="gp-btn-ghost" style={{ fontSize: 'var(--font-size-caption)', minHeight: '28px', padding: '2px 10px' }}>
                  取消选择
                </button>
              </>
            ) : (
              <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-disabled)' }}>
                勾选多条可批量处理；需要逐条改内容请点「看看」
              </span>
            )}
          </div>
        )}
        {pending.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
            {pending.map((p) => {
              const proposed = p.proposed_object as Record<string, unknown>;
              const title = typeof proposed.title === 'string' ? proposed.title
                : typeof proposed.content === 'string' ? (proposed.content as string).slice(0, 80)
                : TYPE_LABELS[p.object_type] ?? p.object_type;
              const isDueDeferred = p.proposal_status === 'deferred';
              const confLabel = confidenceLabel(proposed.confidence as number | undefined);
              return (
                <div key={p.id} style={{
                  border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-tag)',
                  padding: 'var(--spacing-sm) var(--spacing-md)',
                  display: 'flex', alignItems: 'center', gap: 'var(--spacing-md)',
                }}>
                  <input
                    type="checkbox"
                    checked={checkedCands.has(p.id)}
                    onChange={() => toggleCand(p.id)}
                    aria-label={`勾选候选 ${title}`}
                    style={{ flexShrink: 0 }}
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', gap: 'var(--spacing-xs)', flexWrap: 'wrap', alignItems: 'center', marginBottom: '2px' }}>
                      <Tag variant="proposal">{isDueDeferred ? '暂缓到期' : '待确认'}</Tag>
                      <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)' }}>
                        {TYPE_LABELS[p.object_type] ?? p.object_type}
                      </span>
                      {confLabel && (
                        <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)' }}>
                          · {confLabel}
                        </span>
                      )}
                    </div>
                    <p style={{ margin: 0, fontSize: 'var(--font-size-body)', lineHeight: 1.5 }}>
                      {title}
                    </p>
                    {p.rationale && (
                      <p style={{ margin: '2px 0 0', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', lineHeight: 1.5 }}>
                        {p.rationale.slice(0, 120)}
                      </p>
                    )}
                  </div>
                  <button onClick={() => setGateProposal(p)} className="gp-btn-secondary" style={{ fontSize: 'var(--font-size-caption)', minHeight: '28px', padding: '2px 12px', flexShrink: 0 }}>
                    看看
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <p style={{ margin: 0, fontSize: 'var(--font-size-body)', color: 'var(--color-text-muted)' }}>
            目前没有等待你确认的候选理解。
          </p>
        )}
      </GroupCard>
      </details>

      {/* 回看与前瞻：经验召回、近期日程、找回经验。
          与 WeeklyLoopPanel 同层，放在「今日安排」折叠区之外——折叠区在零待办时整体
          隐藏，而复盘与日程在任何一天都必须可达。 */}
      <section className="gp-card" aria-label="回看与前瞻">
        <SubLabel>回看与前瞻</SubLabel>

        {/* 时之环 Preview1：接上一次 —— 手动选回一条仍有效的经验（只读，不落库、不生成行动） */}
        <ReflectionRecall />

        {/* M4 学习闭环 A：本地 ICS 只读导入 + 近期日程与时间约束（会话级，不落库） */}
        <UpcomingSchedule />

    {/* M4 学习闭环 C：正在安排任务时，主动带回一条有出处的旧经验（本地确定性匹配）。
        M4 纠偏片①：锚点由用户**显式选择**（不再用 pendingAll[0] 猜）；未选则保持安静。 */}
    {pendingAll.length > 0 && (
      <div style={{ marginTop: 'var(--spacing-sm)', display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
        <label htmlFor="gp-recall-task-pick" style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
          为哪个任务找回经验？
        </label>
        <select
          id="gp-recall-task-pick"
          value={recallTaskId ?? ''}
          onChange={(e) => setRecallTaskId(e.target.value || null)}
          style={{ padding: '4px 8px', borderRadius: 'var(--radius-tag)', border: 'var(--stroke-main) solid var(--color-divider)', background: 'transparent', color: 'var(--color-text)', fontSize: 'var(--font-size-aux)' }}
        >
          <option value="">不选（保持安静）</option>
          {pendingAll.map((a) => (
            <option key={String(a.id)} value={String(a.id)}>{objectTitle(a) ?? '（未命名）'}</option>
          ))}
        </select>
      </div>
    )}
    {(() => {
      const cur = (recallTaskId ? pendingAll.find((a) => String(a.id) === recallTaskId) : null) as Record<string, unknown> | undefined;
      if (!cur) return null;
      const t = typeof cur.title === 'string' ? cur.title : '';
      if (!t.trim()) return null;
      const d = typeof cur.detail === 'string' ? cur.detail : undefined;
      return <ExperienceRecall taskTitle={t} taskDetail={d} taskId={String(cur.id)} onActionConfirmed={setConfirmedActionId} onAdopted={(trigger, draftId) => {
        draftReturnFocus.current = trigger;
        // file 模式在经验卡原位置编辑指定草稿；不再同时弹出全局右侧抽屉。
        if (!draftId) setDraftOpen(true);
      }} />;
    })()}
      </section>

      {/* T1 时间规划：日/周/月排期 + 已授权日程只读叠加 + 计划与实际对照。
          排期是本机覆盖层，不改行动状态；点“开始做”才进入进行中并开始计时。 */}
      <TimePlanBoard scheduleRequest={scheduleRequest} onScheduleOpened={onScheduleOpened} onOpenSyllabus={onOpenSyllabus} actions={planActions} onStartAction={startScheduledAction} />

      {timingNotice ? (
        <div
          className="gp-plan-note is-error"
          data-testid="gp-timing-notice"
          role="status"
          style={{ marginTop: 'var(--spacing-sm)' }}
        >
          这次的实际用时没能记下来：{timingNotice}
          <button
            type="button"
            onClick={() => setTimingNotice(null)}
            style={{ marginLeft: 'var(--spacing-sm)', background: 'none', border: 'none', color: 'inherit', textDecoration: 'underline', cursor: 'pointer', font: 'inherit' }}
          >
            知道了
          </button>
        </div>
      ) : null}

      {/* M4 步 3：本周闭环 —— 明确锚点 → AI 整理草案 → 现实完成与复盘 → 周复盘候选（由用户裁决）。
          放在「今日安排」折叠区之外：它是本周层面的主动作面，不随某天的待办折叠而消失。 */}
      <WeeklyLoopPanel onRequestComplete={openComplete} />

      {/* B3 三级完成路径弹窗（L0 直接完成 / L1 留一句 / L2 完整复盘） */}
      <CompleteActionDialog
        kernel={kernel}
        action={completingAction}
        onClose={() => setCompletingAction(null)}
        onCommitted={() => {
          // 完成提交成功后才结算实际用时；中途取消不动排期。
          // 结算写的是本机排期层，写不进去（例如存储被禁）时必须说出来，
          // 不能静默当成已记录 —— 否则复盘里的“实际用时”会是假的。
          if (completingAction) {
            const settled = finishActionTiming(completingAction.id);
            if (!settled.ok) {
              console.warn('结算实际用时失败', completingAction.id, settled.code);
              setTimingNotice(settled.message);
            } else {
              setTimingNotice(null);
            }
          }
          commit();
        }}
      />

      {/* 确认门面板（待确认候选 → 看看） */}
      {gateProposal && (
        <GatePanel
          proposal={gateProposal}
          onClose={() => setGateProposal(null)}
          onDecide={() => { commit(); setGateProposal(null); }}
        />
      )}
    </div>
  );
}
