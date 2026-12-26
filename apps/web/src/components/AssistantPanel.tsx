import { useCallback, useEffect, useRef, useState } from 'react';
import { IconArrowRight } from './icons';
import {
  describeSceneRunStatus,
  formatMoment,
  listSceneInstances,
  listSceneRunSummaries,
  type SceneInstance,
  type SceneRunSummary,
} from '../lib/scene-instances';
import { agentRunCancel, agentRunStatus } from '../lib/data-command';
import {
  AGENT_RUN_QUEUE_EVENT,
  cancelQueuedRun,
  clearSettledQueuedRuns,
  describeQueuedRunStatus,
  pumpQueue,
  queuedRunSummary,
  readQueuedRuns,
  requeueRun,
  type QueuedRunEntry,
} from '../lib/agent-run-queue';
import type { PageKey } from './Sidebar';

type AssistantTab = 'chat' | 'runs' | 'permissions';
type Props = {
  open: boolean;
  tab: AssistantTab;
  onTabChange: (tab: AssistantTab) => void;
  onClose: () => void;
  onNavigate: (page: PageKey) => void;
  onOpenScene?: (instanceId: string) => void;
};

type Filter = 'all' | 'live' | 'done';

const LIVE = new Set(['running', 'termination_pending']);
const STAGE_LABEL: Record<string, string> = {
  running: '进行中',
  termination_pending: '已请求停止',
  completed: '已完成',
  stopped: '已停止',
  cancelled: '已取消',
  failed: '失败',
};

function durationText(run: SceneRunSummary): string {
  const start = Date.parse(run.started_at);
  if (!Number.isFinite(start)) return '—';
  const end = run.ended_at ? Date.parse(run.ended_at) : Date.now();
  const minutes = Math.max(0, Math.round((end - start) / 60000));
  if (minutes < 1) return '不到 1 分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

/**
 * A2 运行中心：右下「进行中」页签。
 *
 * 只读主进程已有的运行摘要与实时状态，不新建运行台账：
 * - 列表：所属任务、当前阶段、已用时、步数、终态；
 * - 详情：按 run_id 打开回执或如实说明「回执不可用」；
 * - 操作：停止（按实例归属核验）、回到场景重新发起；
 * - 同一窗口仍是单 Broker 串行：别的运行在跑时新启动会被拒绝，这里直接说明。
 */
export function AssistantPanel({ open, tab, onTabChange, onClose, onNavigate, onOpenScene }: Props) {
  const [runs, setRuns] = useState<SceneRunSummary[]>([]);
  const [instances, setInstances] = useState<SceneInstance[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [busyRun, setBusyRun] = useState<string | null>(null);
  const [brokerBusy, setBrokerBusy] = useState(0);
  const [queue, setQueue] = useState<QueuedRunEntry[]>([]);
  const [queueNotice, setQueueNotice] = useState('');
  const closeRef = useRef<HTMLButtonElement>(null);

  // A2：队列是本机事实（localStorage），运行中心只做展示与推进，不自己另存一份状态。
  useEffect(() => {
    const refresh = () => setQueue(readQueuedRuns());
    refresh();
    window.addEventListener(AGENT_RUN_QUEUE_EVENT, refresh);
    return () => window.removeEventListener(AGENT_RUN_QUEUE_EVENT, refresh);
  }, []);

  useEffect(() => {
    if (!open || tab !== 'runs') return undefined;
    const timer = window.setInterval(() => {
      setQueue(readQueuedRuns());
    }, 2000);
    return () => window.clearInterval(timer);
  }, [open, tab]);

  useEffect(() => {
    if (open) closeRef.current?.focus();
  }, [open]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [nextInstances, nextRuns, broker] = await Promise.all([
        listSceneInstances(),
        listSceneRunSummaries({ limit: 50 }),
        agentRunStatus().catch(() => null),
      ]);
      setInstances(nextInstances);
      setRuns(nextRuns);
      setBrokerBusy(Array.isArray(broker?.active_runs) ? broker!.active_runs.length : 0);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open || tab !== 'runs') return;
    void load();
    const timer = window.setInterval(() => {
      setRuns((current) => {
        if (!current.some((run) => LIVE.has(run.status))) return current;
        void load();
        return current;
      });
    }, 4000);
    return () => window.clearInterval(timer);
  }, [open, tab, load]);

  if (!open) return null;

  const title = (id: string) => instances.find((item) => item.instance_id === id)?.title ?? id;
  const visible = runs.filter((run) => (filter === 'all' ? true : filter === 'live' ? LIVE.has(run.status) : !LIVE.has(run.status)));
  const liveCount = runs.filter((run) => LIVE.has(run.status)).length;
  const queueSummary = queuedRunSummary(queue);

  async function stopQueuedRun(entry: QueuedRunEntry) {
    if (!entry.run_id) return;
    try {
      const cancelled = await agentRunCancel(entry.run_id, entry.instance_id ?? undefined);
      setQueueNotice(cancelled ? '已请求停止；最终结果以程序返回的记录为准。' : '这条运行已经结束。');
      setQueue(readQueuedRuns());
      void pumpQueue();
    } catch (e) {
      setQueueNotice('停止没有生效：' + (e instanceof Error ? e.message : String(e)));
    }
  }

  async function stopRun(run: SceneRunSummary) {
    setBusyRun(run.run_id);
    setNotice('');
    try {
      const cancelled = await agentRunCancel(run.run_id, run.instance_id);
      setNotice(cancelled ? '已请求停止；最终结果以程序返回的记录为准。' : '这条运行已经结束，不需要再停止。');
      await load();
    } catch (e) {
      setNotice('停止没有生效：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusyRun(null);
    }
  }

  return (
    <div className="gp-assistant-layer">
      <button className="gp-assistant-backdrop" aria-label="关闭助手背景" onClick={onClose} tabIndex={-1} />
      <aside className="gp-assistant-panel" role="dialog" aria-modal="false" aria-labelledby="assistant-title" data-testid="assistant-panel">
        <button ref={closeRef} className="gp-assistant-close" aria-label="关闭助手" data-testid="close-assistant" onClick={onClose}>
          ×
        </button>
        <h2 id="assistant-title">聊聊</h2>
        <nav className="gp-assistant-tabs" aria-label="助手功能" role="tablist">
          <button role="tab" aria-selected={tab === 'chat'} className={tab === 'chat' ? 'active' : ''} aria-pressed={tab === 'chat'} onClick={() => onTabChange('chat')}>
            聊聊
          </button>
          <button role="tab" aria-selected={tab === 'runs'} className={tab === 'runs' ? 'active' : ''} aria-pressed={tab === 'runs'} onClick={() => onTabChange('runs')} data-testid="assistant-tab-runs">
            进行中{liveCount > 0 ? `（${liveCount}）` : ''}
          </button>
          <button role="tab" aria-selected={tab === 'permissions'} className={tab === 'permissions' ? 'active' : ''} aria-pressed={tab === 'permissions'} onClick={() => onTabChange('permissions')}>
            资料与权限
          </button>
        </nav>

        {tab === 'chat' && (
          <>
            <p>当前页面会保留，你可以随时接着聊。</p>
            <button className="gp-btn-primary gp-assistant-main" data-page="chat" onClick={() => onNavigate('chat')}>
              展开对话 <IconArrowRight size={15} />
            </button>
          </>
        )}

        {tab === 'runs' && (
          <div data-testid="assistant-panel-runs">
            <p>同一窗口一次只跑一件；后来的会排进队列等它跑完，不会偷偷并行，也不会被直接丢掉。</p>
            {queue.length > 0 && (
              <section className="gp-run-queue" data-testid="gp-run-queue" aria-label="运行队列">
                <p className="gp-run-note" data-testid="gp-run-queue-summary">
                  队列：{queueSummary.waiting} 件等待 · {queueSummary.live} 件在跑 · {queueSummary.blocked} 件需要重新确认
                </p>
                {queueNotice && <p role="status" data-testid="gp-run-queue-notice">{queueNotice}</p>}
                {(queueSummary.waiting > 0 || queueSummary.blocked > 0) && (
                  <button type="button" className="gp-btn-secondary" data-testid="gp-run-queue-pump" onClick={() => { void pumpQueue(); setQueueNotice('已让队列接着推进。'); }}>
                    推进队列
                  </button>
                )}
                <ul className="gp-run-queue-list">
                  {queue.slice(0, 8).map((entry) => (
                    <li key={entry.id} data-testid="gp-run-queue-item" data-status={entry.status} data-queue-id={entry.id}>
                      <strong>{entry.label}</strong>
                      <small>
                        {describeQueuedRunStatus({ status: entry.status, expected_output: entry.expected_output })}
                        {entry.run_id ? ` · 运行 ${entry.run_id.slice(0, 8)}` : ''}
                      </small>
                      {entry.note && <p className="gp-run-queue-note">{entry.note}</p>}
                      {entry.error_text && <p className="gp-run-queue-note" role="alert">{entry.error_code ? entry.error_code + '：' : ''}{entry.error_text}</p>}
                      <div className="gp-run-queue-actions">
                        {(entry.status === 'pending' || entry.status === 'needs_confirm') && (
                          <button type="button" className="gp-btn-ghost" data-testid={`gp-run-queue-cancel-${entry.id}`} onClick={() => {
                            const ok = cancelQueuedRun(entry.id);
                            setQueueNotice(ok ? '已取消这个排队项（正在跑的那件不受影响）。' : '这个排队项已经不能取消了。');
                          }}>取消排队</button>
                        )}
                        {entry.status === 'needs_confirm' && (
                          <button type="button" className="gp-btn-ghost" data-testid={`gp-run-queue-requeue-${entry.id}`} onClick={() => {
                            const ok = requeueRun(entry.id);
                            setQueueNotice(ok ? '已重新排队，轮到时重新复核范围。' : '没能重新排队。');
                          }}>重新确认</button>
                        )}
                        {entry.status === 'running' && entry.run_id && (
                          <button type="button" className="gp-btn-ghost" data-testid={`gp-run-queue-stop-${entry.id}`} onClick={() => { void stopQueuedRun(entry); }}>请求停止</button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
                <button type="button" className="gp-btn-ghost" data-testid="gp-run-queue-clear" onClick={() => {
                  const removed = clearSettledQueuedRuns();
                  setQueueNotice(removed > 0 ? `清掉了 ${removed} 条已结束的记录。` : '没有已结束的记录要清。');
                }}>清掉已结束的记录</button>
              </section>
            )}
            {brokerBusy > 0 && (
              <p className="gp-run-note" data-testid="run-broker-busy">
                现在有 {brokerBusy} 件在跑。要发起新的一件事，等它结束或先停下。
              </p>
            )}
            <div className="gp-run-filters" role="tablist" aria-label="运行筛选">
              {([
                ['all', '全部'],
                ['live', '进行中'],
                ['done', '已结束'],
              ] as [Filter, string][]).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={filter === key}
                  className={filter === key ? 'active' : ''}
                  data-testid={`run-filter-${key}`}
                  onClick={() => setFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            {loading && runs.length === 0 && <p>正在读取…</p>}
            {error && <p role="alert">{error}</p>}
            {!loading && !error && visible.length === 0 && <p>当前没有可查看的事。</p>}
            <div className="gp-assistant-runs" data-testid="run-center-list">
              {visible.slice(0, 12).map((run) => {
                const open = expanded === run.run_id;
                return (
                  <div className="gp-run-item" key={run.run_id} data-testid="run-center-item" data-run-id={run.run_id} data-status={run.status}>
                    <button type="button" className="gp-run-head" onClick={() => setExpanded(open ? null : run.run_id)}>
                      <strong>{title(run.instance_id)}</strong>
                      <small>
                        <span className={`gp-run-status is-${run.status}`} data-testid="run-center-status">{STAGE_LABEL[run.status] ?? describeSceneRunStatus(run.status)}</span>
                        {' · '}
                        {durationText(run)} · {run.steps} 步 · {formatMoment(run.started_at)}
                      </small>
                    </button>
                    {open && (
                      <div className="gp-run-detail" data-testid="run-center-detail">
                        <p>运行 ID：{run.run_id}</p>
                        <p>所属任务：{title(run.instance_id)}（{run.instance_id}）</p>
                        <p>当前阶段：{STAGE_LABEL[run.status] ?? describeSceneRunStatus(run.status)} · 已用 {durationText(run)} · {run.steps} 步</p>
                        {run.error_code && <p role="alert">失败原因：{run.error_code}</p>}
                        {run.note && <p>{run.note}</p>}
                        {run.receipt_available ? (
                          <p>记录编号：{run.receipt_id}。打开结果可以回到原场景按编号查看。</p>
                        ) : (
                          <p>这条运行没有可打开的记录（可能已被彻底删除，或没有保存下来）。</p>
                        )}
                        <div className="gp-run-actions">
                          {LIVE.has(run.status) && (
                            <button type="button" className="gp-btn-secondary" data-testid="run-center-stop" disabled={busyRun === run.run_id} onClick={() => void stopRun(run)}>
                              {busyRun === run.run_id ? '正在请求…' : '停止'}
                            </button>
                          )}
                          <button type="button" className="gp-btn-ghost" data-testid="run-center-open" onClick={() => onOpenScene?.(run.instance_id)}>
                            回到场景
                          </button>
                          {!LIVE.has(run.status) && (
                            <button type="button" className="gp-btn-ghost" data-testid="run-center-retry" onClick={() => onOpenScene?.(run.instance_id)}>
                              重新发起
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {notice && (
              <p role="status" className="gp-run-note" data-testid="run-center-notice">
                {notice}
              </p>
            )}
            <div className="gp-assistant-links">
              <button data-page="scenes" onClick={() => onNavigate('scenes')}>
                回到持续的事 <IconArrowRight size={14} />
              </button>
            </div>
          </div>
        )}

        {tab === 'permissions' && (
          <>
            <p>资料授权在各自场景管理，可用能力在能力页管理。</p>
            <div className="gp-assistant-links">
              <button onClick={() => onNavigate('scenes')}>
                管理资料授权 <IconArrowRight size={14} />
              </button>
              <button data-page="skills" onClick={() => onNavigate('skills')}>
                管理可用能力 <IconArrowRight size={14} />
              </button>
            </div>
          </>
        )}
      </aside>
    </div>
  );
}
