import { useEffect, useMemo, useRef, useState } from 'react';
import { listWorkbenchSessions, type WorkbenchSession } from '../lib/workbench-session';
import { listSceneInstances, describeSceneInstancePhase, type SceneInstance } from '../lib/scene-instances';
import { IconPin } from './icons';
import '../styles/workspace-v6.css';

const WORKBENCH_PHASE: Record<string, string> = {
  draft: '草稿', awaiting_confirmation: '待确认', running: '进行中',
  action_created: '已创建行动', archived: '已归档', abandoned: '已放弃',
};
function friendlyPhase(phase: string): string {
  return WORKBENCH_PHASE[phase] ?? phase;
}

type WorkspaceItem = {
  id: string;
  kind: 'workbench' | 'scenes';
  title: string;
  status: string;
  summary: string;
  updatedAt: string;
};

const TIME = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
function activityTime(value: string): string { const time = Date.parse(value); return Number.isFinite(time) ? TIME.format(time) : '最近打开'; }
function friendlyWorkspaceError(err: unknown): string {
  const e = err as { code?: string; message?: string } | null;
  if (e?.code === 'ERR_NOT_MIGRATED' || e?.message?.includes('no-file-param')) {
    return '你现在的记录还放在浏览器里，先把档案存到本机。';
  }
  return e?.message || '最近事项暂时没有读取成功。';
}

/** 工作空间：最近的一件事占据主画面，其余对象仍在同一身份体系里续做。 */
export function WorkspacePage({
  onNewWorkbench, onOpenScenes, onOpenSynthesis, onOpenItem, onOpenChat,
}: {
  onNewWorkbench: () => void;
  onOpenScenes: () => void;
  onOpenSynthesis: () => void;
  onOpenItem: (kind: 'workbench' | 'scenes', id: string) => void;
  onOpenChat: () => void;
}) {
  const [sessions, setSessions] = useState<WorkbenchSession[]>([]);
  const [instances, setInstances] = useState<SceneInstance[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  /* 点击「继续这件事」时，一小束沙离开流线朝任务标题收拢；进入编辑后安静。 */
  const [gathering, setGathering] = useState(false);
  const gatherTimer = useRef<number | null>(null);

  useEffect(() => () => { if (gatherTimer.current !== null) window.clearTimeout(gatherTimer.current); }, []);


  useEffect(() => {
    let alive = true;
    void Promise.all([
      listWorkbenchSessions(),
      listSceneInstances(),
    ]).then(([s, sceneItems]) => {
      if (!alive) return;
      setSessions(s); setInstances(sceneItems); setLoadError('');
    }).catch((e: unknown) => { if (alive) setLoadError(friendlyWorkspaceError(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []);

  const items = useMemo<WorkspaceItem[]>(() => {
    const all = [
      ...sessions.filter((s) => s.phase !== 'archived').map((s) => ({
        id: s.session_id, kind: 'workbench' as const,
        title: s.title || '未命名工作台',
        status: friendlyPhase(s.phase),
        summary: s.request_text || '尚未写下计划摘要',
        updatedAt: s.updated_at,
      })),
      ...instances.filter((i) => i.phase !== 'closed').map((i) => ({
        id: i.instance_id, kind: 'scenes' as const,
        title: i.title || '未命名场景',
        status: describeSceneInstancePhase(i.phase),
        summary: i.goal_text || '回到这个长期场景，接着完成下一次运行。',
        updatedAt: i.last_entered_at || i.updated_at,
      })).filter((i) => i.id),
    ];
    return all.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }, [sessions, instances]);

  if (loading) return <div className="gp-page gp-workspace-home gp-v6-workspace"><p className="gp-muted">正在找回上次的事项…</p></div>;
  const latest = items[0] ?? null;
  const others = items.slice(1);
  const displaySummary = latest
    ? (latest.kind === 'workbench'
      ? (latest.summary.trim() || '计划已保存在本机，继续完善标题、步骤与执行范围。')
      : (latest.summary.trim() || '继续这个长期场景，查看当前状态、依据与下一次运行。'))
    : '';

  const continueLatest = () => {
    if (!latest) return;
    /* 先让「收拢」被看见再走：不然页面立刻切走，这一束沙根本来不及动。 */
    setGathering(true);
    if (gatherTimer.current !== null) window.clearTimeout(gatherTimer.current);
    gatherTimer.current = window.setTimeout(() => {
      setGathering(false);
      gatherTimer.current = null;
      onOpenItem(latest.kind, latest.id);
    }, 460);
  };

  return (
    <div className={`gp-page gp-workspace-home gp-v6-workspace ${latest ? 'has-items' : 'is-empty'}`}>
      {!latest ? (
        <section className="gp-v6-workspace-empty" aria-labelledby="gp-workspace-empty-title">
          <div className="gp-v6-workspace-empty-copy">
            <h1 id="gp-workspace-empty-title">今天想推进什么？</h1>
            {loadError
              ? <p className="gp-v6-workspace-error" role="alert">{loadError}</p>
              : <p>从一个想法开始。</p>}
            <div className="gp-v6-workspace-empty-actions">
              <button type="button" className="gp-btn gp-btn-primary" onClick={onNewWorkbench}>手动写目标</button>
              <button type="button" className="gp-text-btn" onClick={onOpenChat}>先聊聊，和合伙人聊聊</button>
            </div>
            <button type="button" className="gp-v6-scene-link" onClick={onOpenScenes}><IconPin size={14} />创建或管理长期场景<span aria-hidden="true">→</span></button>
            <button type="button" className="gp-v6-scene-link" onClick={onOpenSynthesis}><IconPin size={14} />跨场景汇总<span aria-hidden="true">→</span></button>
          </div>
          {/* 起势：一条宽窄与速度都在变的流线经过中下部，再向远处散开。 */}
          <div className="gp-v6-workspace-lift" data-sand-anchor="workspace" data-sand-kind="lift" data-sand-active="true" aria-hidden="true" />
        </section>
      ) : (
        <>
          <section className="gp-v6-workspace-focus" aria-labelledby="gp-workspace-current-title">
            <article
              className="gp-v6-workspace-focus-object"
              data-testid={`gp-workspace-${latest.kind}-${latest.id}`}
              role="button"
              tabIndex={0}
              onClick={() => onOpenItem(latest.kind, latest.id)}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpenItem(latest.kind, latest.id); }
              }}
            >
              <div className="gp-section-label">{latest.kind === 'workbench' ? '临时工作台' : '长期场景'}</div>
              <h1
                id="gp-workspace-current-title"
                data-sand-anchor="workspace"
                data-sand-kind="gather"
                data-sand-active={gathering ? 'true' : 'false'}
              >
                {latest.title}
              </h1>
              <p className="gp-v6-workspace-current-summary" data-testid="gp-workspace-current-summary">{displaySummary}</p>
              <div className="gp-v6-workspace-current-meta">
                <span>{latest.status}</span>
                <time dateTime={latest.updatedAt}>最近动态 · {activityTime(latest.updatedAt)}</time>
              </div>
              <button type="button" className="gp-btn gp-btn-primary" onClick={(event) => { event.stopPropagation(); continueLatest(); }}>
                继续这件事<span aria-hidden="true">→</span>
              </button>
            </article>
            {/* 起势：流线经过中下部再散开；点击继续时同一位置改由「收拢」接管。 */}
            <div
              className="gp-v6-workspace-lift"
              data-sand-anchor="workspace"
              data-sand-kind={gathering ? 'gather' : 'lift'}
              data-sand-active="true"
              aria-hidden="true"
            />
          </section>

          <div className="gp-v6-workspace-secondary-actions">
            <button type="button" className="gp-btn gp-btn-secondary" onClick={onNewWorkbench}>手动写目标</button>
            <button type="button" className="gp-text-btn" onClick={onOpenScenes}>管理长期场景</button>
            <button type="button" className="gp-text-btn" onClick={onOpenSynthesis}>跨场景汇总<span aria-hidden="true"> →</span></button>
          </div>

          {others.length > 0 && (
            <section className="gp-v6-workspace-others" aria-labelledby="gp-workspace-others-title">
              <header><h2 id="gp-workspace-others-title">其他工作</h2><span>{others.length} 件</span></header>
              <div className="gp-workspace-recent">
                {others.map((item) => (
                  <button key={`${item.kind}:${item.id}`} type="button" className="gp-recent-row" data-testid={`gp-workspace-${item.kind}-${item.id}`} onClick={() => onOpenItem(item.kind, item.id)}>
                    <span className="gp-recent-type">{item.kind === 'workbench' ? '工作台' : '场景'}</span>
                    <strong>{item.title}</strong>
                    <small className="gp-recent-summary">{item.summary.trim() || (item.kind === 'workbench' ? '本机工作计划' : '长期场景')}</small>
                    <span className="gp-recent-status">{item.status}</span>
                    <time className="gp-recent-time" dateTime={item.updatedAt}>{activityTime(item.updatedAt)}</time>
                    <span className="gp-recent-arrow" aria-hidden="true">→</span>
                  </button>
                ))}
              </div>
            </section>
          )}

        </>
      )}
    </div>
  );
}
