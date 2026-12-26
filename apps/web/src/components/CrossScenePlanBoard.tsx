/**
 * 跨场景任务的执行板：把「用户确认过的分工」显示成一行一行的实际状态。
 *
 * 这里刻意只做两件事：显示事实（每行的职责、资料、工具、当前状态、真实的
 * run_id 与汇总绑定），以及提供三个操作（继续执行 / 停止未开始的行 / 单项重试）。
 * 运行本身由运行队列串行推进——这一层不自己开第二套状态机。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  PLAN_ROW_STATE_LABEL,
  planRowState,
  applyCrossSceneRenewal,
  planStaleness,
  previewCrossSceneRenewal,
  readCrossScenePlan,
  retryCrossSceneRow,
  startCrossScenePlan,
  stopCrossScenePlan,
  syncCrossScenePlan,
  type CrossScenePlan,
  type RenewalPreview,
} from '../lib/cross-scene-plan';
import { AGENT_RUN_QUEUE_EVENT, pumpQueue, readQueuedRuns, scheduleQueuePump } from '../lib/agent-run-queue';
import { agentRunRunStatus, type AgentRunSummaryView } from '../lib/data-command';
import { getSynthesis, refreshSynthesis, type SynthesisTension, type SynthesisView } from '../lib/scene-synthesis';
import { saveActionDraft, type ActionDraft } from '../lib/action-drafts';

/** 三类张力的中文说法：与内核的三类机械判定一一对应，不做排序、不打分。 */
const TENSION_LABEL: Record<string, string> = {
  shared_evidence: '同一份证据',
  conflicting_status: '状态冲突',
  divergent_judgment: '看法不一致',
};

const muted: React.CSSProperties = { margin: 0, fontSize: 12, lineHeight: 1.8, color: 'var(--color-ink-soft)' };
const body: React.CSSProperties = { margin: 0, fontSize: 13, lineHeight: 1.8, color: 'var(--color-ink)' };

/** refresh 必须带当前版本，否则内核按冲突拒绝（P8 的既有约定）。 */
async function currentSynthesisRevision(synthesisId: string): Promise<number> {
  const current = await getSynthesis(synthesisId);
  return current.synthesis.revision;
}

export function CrossScenePlanBoard({
  synthesisId,
  onChanged,
}: {
  synthesisId: string;
  onChanged?: () => void;
}): React.JSX.Element | null {
  const [plan, setPlan] = useState<CrossScenePlan | null>(null);
  const [tick, setTick] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [rowBusy, setRowBusy] = useState<number | null>(null);
  const [results, setResults] = useState<Record<number, { runId: string; text: string }>>({});
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summary, setSummary] = useState<{ tensions: SynthesisTension[]; views: SynthesisView[] } | null>(null);
  const [draft, setDraft] = useState<ActionDraft | null>(null);
  const [draftText, setDraftText] = useState('');
  const [renewal, setRenewal] = useState<RenewalPreview | null>(null);
  const [renewKey, setRenewKey] = useState<string | null>(null);
  const [renewBusy, setRenewBusy] = useState(false);
  const syncingRef = useRef(false);
  const changedRef = useRef(onChanged);
  changedRef.current = onChanged;

  const reload = useCallback(() => {
    setPlan(readCrossScenePlan(synthesisId));
  }, [synthesisId]);

  useEffect(() => {
    reload();
  }, [reload, tick]);

  useEffect(() => {
    const bump = () => setTick((v) => v + 1);
    window.addEventListener(AGENT_RUN_QUEUE_EVENT, bump);
    window.addEventListener('gp:cross-scene-plan-changed', bump);
    return () => {
      window.removeEventListener(AGENT_RUN_QUEUE_EVENT, bump);
      window.removeEventListener('gp:cross-scene-plan-changed', bump);
    };
  }, []);

  // 有活跃行时按秒观察：队列推进 / 运行结束都要在这里变成可见状态。
  useEffect(() => {
    if (!plan) return undefined;
    const active = plan.rows.some((row) => {
      const state = planRowState(plan, row.row_key);
      return state === 'queued' || state === 'running' || state === 'done';
    });
    if (!active) return undefined;
    const timer = window.setInterval(() => setTick((v) => v + 1), 1500);
    return () => window.clearInterval(timer);
  }, [plan]);

  const queuedCount = useMemo(
    () => readQueuedRuns().filter((e) => e.synthesis_id === synthesisId).length,
    [synthesisId, tick],
  );

  // 队列里出现「已完成」的行时，把它绑到汇总并刷新视角（一次一批，不逐行提交）。
  useEffect(() => {
    if (!plan || syncingRef.current) return;
    const hasDone = plan.rows.some((row) => {
      const state = planRowState(plan, row.row_key);
      return state === 'done' && !plan.binds[row.row_key];
    });
    if (!hasDone) return;
    syncingRef.current = true;
    void (async () => {
      try {
        const result = await syncCrossScenePlan(synthesisId);
        if (result && result.bound > 0) {
          setNotice(result.notes[0] ?? `已把 ${result.bound} 个场景的运行接入这次汇总。`);
          changedRef.current?.();
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : '把运行接入汇总时失败了');
      } finally {
        syncingRef.current = false;
        reload();
      }
    })();
  }, [plan, reload, synthesisId, tick]);

  if (!plan) return null;
  // 闭包里用快照：`plan` 是 state，TypeScript 不会把上面的空值守卫带进回调。
  const planSnapshot: CrossScenePlan = plan;

  const expired = Date.parse(plan.expires_at) <= Date.now();
  const activeRows = plan.rows.filter((row) => {
    const state = planRowState(plan, row.row_key);
    return state === 'queued' || state === 'running';
  }).length;

  async function handleStart() {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      const stale = await planStaleness(planSnapshot);
      if (stale.stale) {
        setErrorMsg(`${stale.detail}——场景配置变了，请先点「重新预览并确认」，看过新的范围再执行。`);
        return;
      }
      const result = await startCrossScenePlan(synthesisId);
      if (!result.ok) {
        setErrorMsg(`${result.message ?? '没能开始执行'}${result.blocked && result.blocked.length ? `（${result.blocked.length} 行需要重新确认）` : ''}`);
        return;
      }
      setNotice(result.queued ? `已排进队列 ${result.queued} 行；一次只跑一件，跑完自动接上。` : '这几行都已经在队列里了。');
      await pumpQueue();
      reload();
    } finally {
      setBusy(false);
    }
  }

  function handleStop() {
    const cancelled = stopCrossScenePlan(synthesisId);
    setNotice(cancelled ? `已停掉 ${cancelled} 行还没开始的排队项（当前正在跑的那件不受影响）。` : '没有还没开始的排队项。');
    reload();
  }

  async function handleRetry(rowKey: string) {
    setErrorMsg(null);
    const result = await retryCrossSceneRow(synthesisId, rowKey);
    if (!result.ok) {
      if (result.needsConfirm) {
        // 不能只是禁用按钮：把「重新预览」这条可走的路直接摆出来。
        setErrorMsg(`${result.message ?? '这一行需要重新确认'} 先点这一行的「重新预览并确认」。`);
        void handlePreviewRenewal(rowKey);
        return;
      }
      setErrorMsg(result.message ?? '没能把这一行重新排队（可能是队列已满或本机存储写不进去）。');
      return;
    }
    setNotice('这一行已重新排队，只会重跑这一行。');
    scheduleQueuePump(0);
    reload();
  }

  /** 重新预览：只读，不写计划、不排队。 */
  async function handlePreviewRenewal(onlyRowKey?: string) {
    if (renewBusy) return;
    setRenewBusy(true);
    setErrorMsg(null);
    try {
      const preview = await previewCrossSceneRenewal(synthesisId);
      setRenewal(preview);
      setRenewKey(onlyRowKey ?? null);
      if (!preview.ok) setErrorMsg('这份计划已经不存在了，没法重新预览。');
    } finally {
      setRenewBusy(false);
    }
  }

  /** 确认预览结果：只把预览里的范围写回计划，并对指定行开一个新的确认窗口。 */
  async function handleApplyRenewal() {
    if (!renewal) return;
    const rowKeys = renewKey ? [renewKey] : undefined;
    const ok = applyCrossSceneRenewal(synthesisId, renewal, rowKeys, { renew_plan: expired });
    if (!ok) {
      setErrorMsg('重新确认没写进本机（可能是存储已满），这次没有启动任何运行。');
      return;
    }
    setRenewal(null);
    setNotice(renewKey ? '这一行已按新的范围重新确认，只重跑这一行。' : '已按新的范围重新确认；其它行原有的确认不会被延长。');
    if (renewKey) {
      const retried = await retryCrossSceneRow(synthesisId, renewKey);
      if (!retried.ok) setErrorMsg(retried.message ?? '重新确认后仍然没能排队。');
    }
    setRenewKey(null);
    reload();
  }

  /** 结果回看：读这一行真实运行的结果正文（不是重新跑一次）。 */
  async function handleViewResult(index: number, runId: string, instanceId: string) {
    setRowBusy(index);
    try {
      const run = (await agentRunRunStatus(runId, instanceId)) as AgentRunSummaryView;
      const texts = (run.candidates ?? [])
        .map((c) => (c as unknown as { text?: string; title?: string }).text
          ?? (c as unknown as { text?: string; title?: string }).title
          ?? '')
        .filter(Boolean);
      setResults((prev) => ({
        ...prev,
        [index]: {
          runId,
          text: texts.length ? texts.join('\n\n') : '这次运行没有留下可看的正文（可能被擦除了，或只有工具调用）。',
        },
      }));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '这条运行的结果读不到');
      setResults((prev) => ({ ...prev, [index]: { runId, text: '读不到这次的结果。' } }));
    } finally {
      setRowBusy(null);
    }
  }

  /** 汇总一次：把已绑定的视角合成共识与分歧（P8 的 refresh，不重新跑任何运行）。 */
  async function handleSummarize() {
    if (summaryBusy) return;
    setSummaryBusy(true);
    setErrorMsg(null);
    try {
      const revision = await currentSynthesisRevision(synthesisId);
      const result = await refreshSynthesis({ synthesisId, baseRevision: revision });
      setSummary({ tensions: result.tensions, views: result.synthesis.views });
      setNotice(result.tensions.length
        ? `汇总出 ${result.tensions.length} 条需要你判断的分歧。`
        : '这次各场景之间没有明显分歧。');
      changedRef.current?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '汇总失败');
    } finally {
      setSummaryBusy(false);
    }
  }

  /** 采纳：把分歧写成一条可编辑草稿。确认之前不会建任何正式行动。 */
  async function handleAdopt(text: string) {
    const created = await saveActionDraft({ title: text.slice(0, 120) });
    if (!created) {
      setErrorMsg('草稿没能写进本机（可能是存储已满）。');
      return;
    }
    setDraft(created);
    setNotice(`已放进起草区：${created.title}。它还不是行动，需要你在「此刻」里自己确认。`);
  }

  return (
    <section className="gp-xsp-board" data-testid="gp-xsp-board" aria-label="跨场景任务执行">
      <header className="gp-xsp-head">
        <div>
          <h3 style={{ margin: 0, fontSize: 14, color: 'var(--color-ink)' }}>这次跨场景任务的分工</h3>
          <p style={muted} data-testid="gp-xsp-question">{plan.question_text}</p>
        </div>
        <div className="gp-xsp-actions">
          <button type="button" className="gp-button" disabled={busy || expired || activeRows > 0} data-testid="gp-xsp-run" onClick={() => void handleStart()}>
            {activeRows > 0 ? '正在执行' : '继续执行'}
          </button>
          <button type="button" className="gp-button gp-button-quiet" disabled={renewBusy} data-testid="gp-xsp-renew" onClick={() => void handlePreviewRenewal()}>{renewBusy ? '重新预览中' : '重新预览并确认'}</button>
          <button type="button" className="gp-button gp-button-quiet" disabled={busy || activeRows === 0} data-testid="gp-xsp-stop" onClick={handleStop}>
            停止未开始的行
          </button>
          <button
            type="button"
            className="gp-button gp-button-quiet"
            disabled={summaryBusy || Object.keys(plan.binds).length < 2}
            data-testid="gp-xsp-summarize"
            onClick={() => void handleSummarize()}
          >
            {summaryBusy ? '汇总中' : '汇总（看共识与分歧）'}
          </button>
        </div>
      </header>

      <p style={muted} data-testid="gp-xsp-expiry">
        {expired
          ? '这份计划已过期（有效期 24 小时）：过期后不会再自动外发。点「重新预览并确认」看过现在的范围，再决定要不要继续。'
          : `计划有效期至 ${new Date(plan.expires_at).toLocaleString('zh-CN')}；计划不会延长任何一次授权的时效。`}
      </p>
      {renewal && (
        <section className="gp-xsp-renew" data-testid="gp-xsp-renew-panel" aria-label="重新预览">
          <h4 style={{ margin: '2px 0 4px', fontSize: 13, color: 'var(--color-ink)' }}>
            重新预览：{renewKey ? '只确认这一行' : '全部行'}
          </h4>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {renewal.rows.map((item, i) => (
              <li key={item.row_key} style={muted} data-testid={`gp-xsp-renew-row-${i}`}>
                <strong>{item.instance_title}</strong>：{item.changes.length ? item.changes.join('；') : '范围与上次确认一致'}
                {item.code ? `（${item.code}）` : ''}
              </li>
            ))}
          </ul>
          <div className="gp-xsp-row-tools">
            <button type="button" className="gp-button" data-testid="gp-xsp-renew-apply" onClick={() => void handleApplyRenewal()}>按这个范围重新确认</button>
            <button type="button" className="gp-button gp-button-quiet" data-testid="gp-xsp-renew-cancel" onClick={() => { setRenewal(null); setRenewKey(null); }}>先不确认</button>
          </div>
          <p style={muted}>确认只更新你看到的这些范围与这一行的确认时间；其它行的确认不会被续期。</p>
        </section>
      )}      {plan.source ? (
        <p style={muted} data-testid="gp-xsp-source">
          来自{plan.source.kind === 'chat_reply' ? '对话回复' : '手写'}：{plan.source.excerpt}
          {plan.source.message_id ? `（消息 ${plan.source.message_id.slice(0, 8)}）` : ''}
        </p>
      ) : (
        <p style={muted} data-testid="gp-xsp-source">这份计划是你在场景页直接写的，没有绑定某条对话回复。</p>
      )}

      {notice && <p style={{ ...body, color: 'var(--color-ink)' }} role="status" data-testid="gp-xsp-notice">{notice}</p>}
      {errorMsg && <p style={{ ...body, color: 'var(--color-accent)' }} role="alert" data-testid="gp-xsp-error">{errorMsg}</p>}

      <div className="gp-xsp-rows" data-testid="gp-xsp-rows">
        {plan.rows.map((row, index) => {
          const state = planRowState(plan, row.row_key);
          const entry = readQueuedRuns().find((e) => e.id === plan.queue_ids[row.row_key]) ?? null;
          const runId = plan.binds[row.row_key] ?? entry?.run_id ?? null;
          return (
            <article key={row.row_key} className="gp-xsp-row" data-testid={`gp-xsp-row-${index}`} data-state={state}>
              <div className="gp-xsp-row-top">
                <strong style={{ fontSize: 13, color: 'var(--color-ink)' }}>{row.instance_title}</strong>
                <span className="gp-xsp-row-state" data-testid={`gp-xsp-row-state-${index}`}>{PLAN_ROW_STATE_LABEL[state]}</span>
              </div>
              <p style={body} data-testid={`gp-xsp-row-duty-${index}`}>{row.responsibility}</p>
              <p style={muted}>
                资料 {row.materials.length} 份 · 工具 {row.capability_ids.length} 项 · 期望产出 {row.expected_output === 'action_step_draft' ? '行动草稿' : '思辨笔记'} · 接收方：{row.receiver}
              </p>
              {runId && (
                <p style={muted} data-testid={`gp-xsp-row-run-${index}`}>
                  运行 {runId.slice(0, 8)}：{plan.binds[row.row_key] ? '已接入汇总' : '已完成，等待汇总'}
                </p>
              )}
              {row.last_error_code && (
                <p style={{ ...muted, color: 'var(--color-accent)' }} data-testid={`gp-xsp-row-blocked-${index}`}>
                  {row.last_error_code}：{row.last_error_text}
                </p>
              )}              {entry?.error_text && (
                <p style={{ ...muted, color: 'var(--color-accent)' }} data-testid={`gp-xsp-row-error-${index}`}>
                  {entry.error_code ? `${entry.error_code}：` : ''}{entry.error_text}
                </p>
              )}
              {entry?.note && <p style={muted}>{entry.note}</p>}
              {runId && (
                <div className="gp-xsp-row-tools">
                  <button
                    type="button"
                    className="gp-button gp-button-quiet"
                    data-testid={`gp-xsp-row-result-${index}`}
                    disabled={rowBusy === index}
                    onClick={() => void handleViewResult(index, runId, row.instance_id)}
                  >
                    {rowBusy === index ? '读取中' : '看这次的结果'}
                  </button>
                  {results[index] && (
                    <p style={{ ...body, whiteSpace: 'pre-wrap' }} data-testid={`gp-xsp-row-result-body-${index}`}>
                      {results[index].text}
                    </p>
                  )}
                </div>
              )}
              {row.last_error_code && (
                <button type="button" className="gp-button gp-button-quiet" data-testid={`gp-xsp-reconfirm-${index}`} onClick={() => void handlePreviewRenewal(row.row_key)}>
                  重新预览并确认
                </button>
              )}              {(state === 'failed' || state === 'needs_confirm' || state === 'cancelled') && (
                <button type="button" className="gp-button gp-button-quiet" data-testid={`gp-xsp-retry-${index}`} onClick={() => handleRetry(row.row_key)}>
                  只重跑这一行
                </button>
              )}
            </article>
          );
        })}
      </div>
      <p style={muted}>队列里这份任务共 {queuedCount} 条记录；同一窗口一次只跑一件，跑完自动接下一行。</p>

      {summary && (
        <section className="gp-xsp-summary" data-testid="gp-xsp-summary" aria-label="跨场景汇总">
          <h4 style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--color-ink)' }}>
            {summary.views.length} 个场景视角 · {summary.tensions.length} 条分歧
          </h4>
          <ul className="gp-xsp-consensus" data-testid="gp-xsp-consensus">
            {summary.views.map((view, i) => (
              <li key={view.view_id} data-testid={`gp-xsp-consensus-item-${i}`}>
                {view.instance_title}：{view.judgment.length
                  ? view.judgment.map((j) => j.title).join('；').slice(0, 80)
                  : '这次没有给出判断（只带回了证据）。'}
              </li>
            ))}
          </ul>
          {summary.tensions.length === 0 ? (
            <p style={muted} data-testid="gp-xsp-tension-empty">这次没有明显分歧：同一个看法在各场景之间一致。</p>
          ) : (
            <ul className="gp-xsp-tensions" data-testid="gp-xsp-tensions">
              {summary.tensions.map((tension, i) => {
                const titles = tension.view_ids
                  .map((id) => summary.views.find((v) => v.view_id === id)?.instance_title ?? '一个场景')
                  .join('、');
                return (
                  <li key={`${tension.kind}-${i}`} data-testid={`gp-xsp-tension-${i}`} data-kind={tension.kind}>
                    <p style={body} data-testid={`gp-xsp-tension-summary-${i}`}>
                      {TENSION_LABEL[tension.kind] ?? tension.kind}：{tension.summary}
                    </p>
                    <p style={muted} data-testid={`gp-xsp-tension-src-${i}`}>来源：{titles}</p>
                    <button
                      type="button"
                      className="gp-button gp-button-quiet"
                      data-testid={`gp-xsp-adopt-${i}`}
                      onClick={() => {
                        setDraftText(`${tension.summary}`);
                        void handleAdopt(tension.summary);
                      }}
                    >
                      采纳成草稿
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <label style={muted} htmlFor="gp-xsp-draft-input">从这里起草一件事（还不是行动）</label>
          <textarea
            id="gp-xsp-draft-input"
            data-testid="gp-xsp-draft-input"
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            rows={2}
            style={{ width: '100%', fontSize: 13 }}
          />
          <button
            type="button"
            className="gp-button gp-button-quiet"
            data-testid="gp-xsp-draft-save"
            disabled={!draftText.trim()}
            onClick={() => void handleAdopt(draftText.trim())}
          >
            存成草稿
          </button>
        </section>
      )}

      {draft && (
        <p style={body} data-testid="gp-xsp-draft">
          已放进起草区：{draft.title}——它还不是行动，确认方式在「此刻」页，排期与撞课检查也在那里。
        </p>
      )}
    </section>
  );
}