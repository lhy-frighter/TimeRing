/**
 * GrowthPage — "成长" page with real kernel data.
 * Five sections: values / goals / capability changes / timeline / candidate insights.
 *
 * 视觉精修：统计卡、目标进度条、时间线、能力变化引用块。
 */
import { useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { Tag, SourceLabel, SectionHeader } from '../components/Card';
import { ObjectHistory } from '../components/ObjectHistory';
import { GrowthCalendar } from '../components/GrowthCalendar';
import { IconCheck, IconChat, IconClock, IconDoc, IconArrowRight } from '../components/icons';
import { OpportunityCandidatePanel } from '../components/OpportunityCandidatePanel';
import { IntegrationCandidatePanel } from '../components/IntegrationCandidatePanel';
import { ResolveGoalDialog } from '../components/ResolveGoalDialog';
import { PersonalModelPanel } from '../components/PersonalModelPanel';
import { timeAgo, objectTitle } from '../lib/format';
import type { Kernel, AnyObject } from '@growth-partner/kernel';
import { getGapLabel, getGapResponse } from '@growth-partner/kernel';

export function GrowthPage({ onOpenReview, onCommitment, onOpenEvidence }: { onOpenReview: () => void; onCommitment: () => void; onOpenEvidence?: () => void }) {
  const { kernel, version, commit } = useKernel();
  void version;
  const view = kernel.getGrowthView();
  const documents = kernel.queryContext({ type: 'document', status: 'active' })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const [historyObj, setHistoryObj] = useState<AnyObject | null>(null);
  const [showClosed, setShowClosed] = useState(false);
  const closedGoals = [...view.goals.completed, ...view.goals.released];
  const hasData = view.stats.totalActions > 0 || view.stats.totalReflections > 0
    || view.values.length > 0 || view.goals.active.length > 0 || view.goals.exploring.length > 0
    || documents.length > 0;

  const [editingInsight, setEditingInsight] = useState<{ id: string; text: string } | null>(null);

  function confirmInsight(id: string) {
    kernel.transitionTypeStatus(id, 'confirmed');
    commit();
  }

  // D-018②：待确认认识补「拒绝 / 修改」——拒绝不要理由（candidate→rejected，状态机已支持）；
  // 修改只改 content、保持 candidate，改完仍由用户决定确认或拒绝，绝不自动晋升。
  function rejectInsight(id: string) {
    kernel.transitionTypeStatus(id, 'rejected');
    if (editingInsight?.id === id) setEditingInsight(null);
    commit();
  }
  function startEditInsight(insight: AnyObject) {
    const o = insight as Record<string, unknown>;
    setEditingInsight({ id: insight.id, text: typeof o.content === 'string' ? o.content : objectTitle(o) });
  }
  function saveEditInsight() {
    if (!editingInsight) return;
    const text = editingInsight.text.trim();
    if (text) kernel.updateObject(editingInsight.id, { content: text });
    setEditingInsight(null);
    commit();
  }

  if (!hasData) {
    return <EmptyState onCommitment={onCommitment} onOpenEvidence={onOpenEvidence} />;
  }

  return (
    <div className="gp-growth-page" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-lg)' }}>
      {/* Stats row — 编辑部式大数字 + 发丝竖线（v5 去盒化） */}
      <div className="gp-stats">
        <div className="gp-stat">
          <span className="gp-stat-num">{view.stats.completedActions}{view.stats.totalActions > 0 && <span className="gp-stat-sub">/{view.stats.totalActions}</span>}</span>
          <span className="gp-stat-label">完成行动</span>
          {view.stats.totalActions > 0 && (
            <span
              aria-hidden="true"
              style={{
                height: '2px',
                width: `${Math.round((view.stats.completedActions / view.stats.totalActions) * 100)}%`,
                maxHeight: '2px',
                backgroundColor: 'var(--color-accent)',
                opacity: 0.8,
                transition: 'width 300ms ease-out',
              }}
            />
          )}
        </div>
        <span className="gp-stat-sep" aria-hidden="true" />
        <div className="gp-stat">
          <span className="gp-stat-num">{view.stats.totalReflections}</span>
          <span className="gp-stat-label">反思记录</span>
        </div>
        <span className="gp-stat-sep" aria-hidden="true" />
        <div className="gp-stat">
          <span className="gp-stat-num">{view.stats.confirmedInsights}</span>
          <span className="gp-stat-label">已确认判断</span>
        </div>
        <span className="gp-stat-sep" aria-hidden="true" />
        <div className="gp-stat">
          <span className="gp-stat-num">{view.goals.active.length}</span>
          <span className="gp-stat-label">活跃目标</span>
        </div>
        <div className="gp-stats-actions">
          {onOpenEvidence && <button onClick={onOpenEvidence} data-page="evidence" className="gp-btn-ghost" style={{ minHeight: '38px', padding: '0 var(--spacing-md)', gap: '6px' }}>能力证据 <IconArrowRight size={14} /></button>}
          <button onClick={onOpenReview} className="gp-btn-primary" style={{ minHeight: '38px', padding: '0 var(--spacing-md)', gap: '6px' }}>
            <IconChat size={16} />
            本周复盘
          </button>
          <button onClick={onCommitment} className="gp-btn-secondary" style={{ minHeight: '38px', padding: '0 var(--spacing-md)', gap: '6px' }}>
            <IconClock size={16} />
            阶段承诺
          </button>
        </div>
      </div>

      {/* Values */}
      {view.values.length > 0 && (
        <section className="gp-section">
          <SectionHeader label="价值方向" />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--spacing-sm)' }}>
            {view.values.map((v) => {
              const importance = (v as Record<string, unknown>).importance as number;
              return (
                <div key={v.id} style={{
                  display: 'flex', alignItems: 'center', gap: 'var(--spacing-xs)',
                  padding: '6px var(--spacing-md)',
                  border: 'var(--stroke-thin) solid var(--card-border)',
                  borderRadius: 'var(--radius-tag)',
                  background: importance >= 4 ? 'var(--color-kraft)' : 'transparent',
                  fontSize: 'var(--font-size-body)',
                }}>
                  <span>{objectTitle(v as Record<string, unknown>)}</span>
                  <span style={{ color: 'var(--color-accent)', fontSize: 'var(--font-size-caption)', letterSpacing: '1px' }}>
                    {'★'.repeat(importance)}{'☆'.repeat(5 - importance)}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Goals */}
      {(view.goals.active.length > 0 || view.goals.exploring.length > 0 || view.goals.completed.length > 0 || view.goals.released.length > 0 || view.goals.revised.length > 0) && (
        <section className="gp-section">
          <SectionHeader label="目标与方向假设" />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-md)' }}>
            {view.goals.exploring.map((g) => (
              <GoalRow key={g.id} goal={g} status="方向假设" kernel={kernel} onChanged={commit} />
            ))}
            {view.goals.active.map((g) => (
              <GoalRow key={g.id} goal={g} status="进行中" kernel={kernel} onChanged={commit} />
            ))}
            {view.goals.revised.map((g) => (
              <GoalRow key={g.id} goal={g} status="重新考虑中" kernel={kernel} onChanged={commit} />
            ))}
            {closedGoals.length > 0 && (
              <div style={{ borderTop: '1px dashed var(--color-divider)', paddingTop: 'var(--spacing-sm)' }}>
                <button
                  className="gp-btn-ghost"
                  onClick={() => setShowClosed((v) => !v)}
                  aria-expanded={showClosed}
                  style={{ minHeight: '32px', padding: '0 6px', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                >
                  <span style={{ transition: 'transform 160ms ease', display: 'inline-block', transform: showClosed ? 'rotate(90deg)' : 'rotate(0deg)' }}>›</span>
                  已结束的方向（{closedGoals.length}）{showClosed ? '收起' : '展开'}
                </button>
                {showClosed && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-md)', marginTop: 'var(--spacing-sm)' }}>
                    {view.goals.completed.map((g) => (
                      <GoalRow key={g.id} goal={g} status="已完成" kernel={kernel} onChanged={commit} />
                    ))}
                    {view.goals.released.map((g) => (
                      <GoalRow key={g.id} goal={g} status="先放下" kernel={kernel} onChanged={commit} />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {/* 只有真实引用才形成联系；没有引用时不制造“经验曲线”。 */}
      <ExperienceLinkSection kernel={kernel} onOpenHistory={setHistoryObj} />

      {view.capabilityChanges.length === 0 && view.candidateInsights.length === 0 && (
        <div
          className="gp-growth-none"
          data-testid="gp-growth-no-judgement"
          style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 'var(--space-sm)' }}
        >
          <p style={{ margin: 0, fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', maxWidth: '60ch', lineHeight: 1.7 }}>
            周复盘中确认的判断，会留在这里。
          </p>
          <button
            type="button"
            className="gp-btn-ghost"
            data-testid="gp-growth-open-review"
            onClick={onOpenReview}
            style={{ minHeight: '36px', padding: '0 var(--spacing-md)', fontSize: 'var(--font-size-caption)' }}
          >
            打开周复盘
          </button>
        </div>
      )}

      {/* Open personal model (confirmed insights as tentative self-understanding) */}
      {view.capabilityChanges.length > 0 && (
        <section className="gp-section">
          <SectionHeader label="个人认识" />
          <p style={{ margin: 0, fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
            {view.capabilityChanges.length} 条 · 你已保留这些认识，它们还需要实践验证。
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
            {view.capabilityChanges.map((insight) => {
              const o = insight as Record<string, unknown>;
              const editing = editingInsight?.id === insight.id;
              return (
                <div key={insight.id} style={{
                  padding: 'var(--spacing-sm) var(--spacing-md)',
                  borderLeft: '3px solid var(--color-accent)',
                  background: 'var(--color-accent-wash)',
                  borderRadius: '0 var(--radius-card) var(--radius-card) 0',
                }}>
                  {editing ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      <textarea
                        value={editingInsight?.text ?? ''}
                        onChange={(e) => setEditingInsight({ id: insight.id, text: e.target.value })}
                        rows={3}
                        autoFocus
                        style={{
                          width: '100%', resize: 'vertical', fontSize: 'var(--font-size-body)', lineHeight: 1.5,
                          padding: '8px', borderRadius: 'var(--radius-tag)',
                          border: 'var(--stroke-heavy) solid var(--color-ink)', background: 'var(--color-paper)', color: 'var(--color-ink)',
                        }}
                      />
                      <div style={{ display: 'flex', gap: 'var(--spacing-sm)', justifyContent: 'flex-end' }}>
                        <button className="gp-btn-ghost" onClick={() => setEditingInsight(null)}
                          style={{ padding: '2px 10px', minHeight: '28px', fontSize: 'var(--font-size-caption)' }}>取消</button>
                        <button className="gp-btn-primary" onClick={saveEditInsight}
                          style={{ padding: '2px 10px', minHeight: '28px', fontSize: 'var(--font-size-caption)' }}>保存修改</button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <p style={{ margin: 0, fontSize: 'var(--font-size-body)', lineHeight: 1.5 }}>
                        {objectTitle(o)}
                      </p>
                      <div style={{ marginTop: '4px', display: 'flex', gap: 'var(--spacing-sm)', alignItems: 'center', flexWrap: 'wrap' }}>
                        <SourceLabel source={String(insight.source)} time={timeAgo(insight.created_at)} />
                        <button className="gp-btn-ghost" title="直接改写这条暂时认识的表述" onClick={() => startEditInsight(insight)}
                          style={{ padding: '0 8px', minHeight: '26px', fontSize: 'var(--font-size-caption)' }}>修改</button>
                        <button className="gp-btn-ghost" title="撤回这条判断（撤回后不再列为已确认，记录仍保留，不做永久删除）" onClick={() => rejectInsight(insight.id)}
                          style={{ padding: '0 8px', minHeight: '26px', fontSize: 'var(--font-size-caption)' }}>撤回判断</button>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* P13：关于自己的认识（版本链 / 适用范围 / 证据 / 历史）——读模型来自 kernel model 对象 */}
      <PersonalModelPanel onOpenWeekly={onOpenReview} />

      <details className="gp-section gp-growth-calendar-disclosure">
        <summary>按日期找记录</summary>
        <GrowthCalendar kernel={kernel} />
      </details>

      {/* Candidate insights (need confirmation) */}
      {view.candidateInsights.length > 0 && (
        <section className="gp-section gp-section-accent">
          <SectionHeader label="待确认的判断" action={
            <Tag variant="accent">{view.candidateInsights.length} 条待确认</Tag>
          } />
          <p style={{ margin: 0, fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
            确认后可在成长中修改或撤回。
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
            {view.candidateInsights.map((insight) => (
              editingInsight?.id === insight.id ? (
                <div key={insight.id} style={{
                  padding: 'var(--spacing-sm) var(--spacing-md)',
                  border: '1px dashed var(--color-accent)',
                  borderRadius: 'var(--radius-card)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 'var(--spacing-sm)',
                  backgroundColor: 'var(--color-paper)',
                }}>
                  <textarea
                    className="gp-input"
                    rows={3}
                    value={editingInsight.text}
                    autoFocus
                    onChange={(e) => setEditingInsight({ id: insight.id, text: e.target.value })}
                    style={{ resize: 'vertical', width: '100%' }}
                  />
                  <div style={{ display: 'flex', gap: 'var(--spacing-sm)', justifyContent: 'flex-end' }}>
                    <button
                      onClick={() => setEditingInsight(null)}
                      className="gp-btn-ghost"
                      style={{ padding: '4px var(--spacing-md)', fontSize: 'var(--font-size-aux)', minHeight: '32px' }}
                    >
                      取消
                    </button>
                    <button
                      onClick={saveEditInsight}
                      className="gp-btn-primary"
                      style={{ padding: '4px var(--spacing-md)', fontSize: 'var(--font-size-aux)', minHeight: '32px' }}
                    >
                      保存（仍待确认）
                    </button>
                  </div>
                </div>
              ) : (
                <div key={insight.id} style={{
                  padding: 'var(--spacing-sm) var(--spacing-md)',
                  border: '1px dashed var(--color-accent)',
                  borderRadius: 'var(--radius-card)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 'var(--spacing-md)',
                  backgroundColor: 'var(--color-paper)',
                }}>
                  <p style={{ margin: 0, fontSize: 'var(--font-size-body)', flex: 1, lineHeight: 1.5 }}>
                    {objectTitle(insight as Record<string, unknown>)}
                  </p>
                  <div style={{ display: 'flex', gap: 'var(--spacing-sm)', flexShrink: 0, whiteSpace: 'nowrap' }}>
                    <button
                      onClick={() => startEditInsight(insight)}
                      className="gp-btn-ghost"
                      style={{ padding: '4px var(--spacing-md)', fontSize: 'var(--font-size-aux)', minHeight: '32px' }}
                    >
                      修改
                    </button>
                    <button
                      onClick={() => rejectInsight(insight.id)}
                      className="gp-btn-secondary"
                      style={{ padding: '4px var(--spacing-md)', fontSize: 'var(--font-size-aux)', minHeight: '32px' }}
                    >
                      拒绝
                    </button>
                    <button
                      onClick={() => confirmInsight(insight.id)}
                      className="gp-btn-primary"
                      style={{ padding: '4px var(--spacing-md)', fontSize: 'var(--font-size-aux)', minHeight: '32px' }}
                    >
                      确认判断
                    </button>
                  </div>
                </div>
              )
            ))}
          </div>
        </section>
      )}

      {/* Imported documents */}
      {documents.length > 0 && (
        <section className="gp-section gp-growth-source-list"><SectionHeader label="资料库" action={
            <span style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
              {documents.length} 份文档
            </span>
          } />
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {documents.slice(0, 5).map((doc, idx) => {
              const o = doc as unknown as Record<string, unknown>;
              const fmt = (o.original_format as string)?.toUpperCase() ?? 'TXT';
              const contentLen = (o.content as string)?.length ?? 0;
              return (
                <div key={doc.id} style={{ display: 'flex', flexDirection: 'column' }}>
                <div className="gp-row" style={{ alignItems: 'center' }}>
                  <span className="gp-row-index">{String(idx + 1).padStart(2, '0')}</span>
                  <IconDoc size={16} style={{ color: 'var(--color-text-muted)', flexShrink: 0, alignSelf: 'center' }} />
                  <span className="gp-row-title" style={{ fontSize: 'var(--font-size-aux)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {objectTitle(o)}
                  </span>
                  <span className="gp-row-meta" style={{ fontFamily: 'var(--font-family-mono)', textTransform: 'none', letterSpacing: 0, color: 'var(--color-text-disabled)' }}>
                    {fmt} · {contentLen} 字
                  </span>
                  <SourceLabel source={String(doc.source)} time={timeAgo(doc.created_at)} />
                </div>
                <div style={{ paddingLeft: '34px', paddingBottom: '4px', display: 'flex', flexDirection: 'column', gap: '2px' }}>
                  <OpportunityCandidatePanel source={doc} />
                  <IntegrationCandidatePanel focus={doc} />
                </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 对象来源追溯 */}
      {historyObj && (
        <ObjectHistory object={historyObj} onClose={() => setHistoryObj(null)} />
      )}
    </div>
  );
}

function ExperienceLinkSection({ kernel, onOpenHistory }: { kernel: Kernel; onOpenHistory: (object: AnyObject) => void }) {
  const actions = kernel.queryContext({ type: 'action', status: 'active' }) as AnyObject[];
  const actionById = new Map(actions.map((action) => [action.id, action]));
  const reflections = kernel.queryContext({ type: 'reflection', status: 'active' }) as AnyObject[];
  const linked = actions.flatMap((action) => {
    const record = action as Record<string, unknown>;
    const refs = Array.isArray(record.why_ref_ids) ? record.why_ref_ids.map(String).filter(Boolean) : [];
    return refs.map((sourceId) => ({ action, source: actionById.get(sourceId) ?? null, sourceId }));
  });
  if (linked.length === 0) return null;

  return (
    <section className="gp-section gp-experience-links" aria-labelledby="gp-experience-links-title">
      <SectionHeader label="后来用到的经验" />
      <p className="gp-muted" style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-aux)' }}>
        点开看当时的判断与这次结果。
      </p>
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {linked.map(({ action, source, sourceId }) => {
          const record = action as Record<string, unknown>;
          const relatedReflections = reflections.filter((reflection) => String((reflection as Record<string, unknown>).action_ref_id ?? '') === action.id);
          const sourceReflections = reflections.filter((reflection) => String((reflection as Record<string, unknown>).action_ref_id ?? '') === sourceId);
          return (
            <details key={`${action.id}:${sourceId}`} className="gp-experience-link" data-testid={`gp-experience-link-${action.id}`}>
              <summary>
                <span className="gp-experience-link-source">{source ? objectTitle(source as Record<string, unknown>) : `来源行动 ${sourceId}`}</span>
                <span
                  className="gp-experience-link-thread"
                  data-sand-anchor="growth"
                  data-sand-kind="evidence"
                  data-sand-active="true"
                  aria-hidden="true"
                />
                <span className="gp-experience-link-action">{objectTitle(record)}</span>
                <span className="gp-experience-link-open">回看经验</span>
              </summary>
              <div className="gp-experience-link-detail">
                <div>
                  <span className="gp-section-label">来源经历</span>
                  <p>{source ? objectTitle(source as Record<string, unknown>) : sourceId}</p>
                  {sourceReflections.length > 0 ? sourceReflections.map((reflection) => (
                    <blockquote key={reflection.id} className="gp-experience-link-source-note">{objectTitle(reflection as Record<string, unknown>)}</blockquote>
                  )) : <p className="gp-muted">来源行动没有留下复盘正文。</p>}
                  {source && <button type="button" className="gp-btn-ghost" onClick={() => onOpenHistory(source)}>查看来源行动与历史</button>}
                </div>
                <div>
                  <span className="gp-section-label">后来创建的行动</span>
                  <p>{objectTitle(record)}</p>
                  <button type="button" className="gp-btn-ghost" onClick={() => onOpenHistory(action)}>查看这条行动与历史</button>
                </div>
                <div>
                  <span className="gp-section-label">实际结果与复盘</span>
                  {relatedReflections.length === 0 ? (
                    <p className="gp-muted">尚未记录这次行动的复盘。是否真正有帮助，留待实际结果与你的判断。</p>
                  ) : relatedReflections.map((reflection) => (
                    <p key={reflection.id}>{objectTitle(reflection as Record<string, unknown>)}</p>
                  ))}
                </div>
              </div>
            </details>
          );
        })}
      </div>
    </section>
  );
}

function GoalRow({ goal, status, kernel, onChanged }: { goal: { id: string; created_at: string; type: string; source?: string }; status: string; kernel: Kernel; onChanged: () => void }) {
  const obj = goal as unknown as Record<string, unknown>;
  const [resolving, setResolving] = useState(false);

  const allActions = kernel.queryContext({ type: 'action', status: 'active' });
  const relatedActions = allActions.filter((a) => {
    const p = (a as Record<string, unknown>).parent_goal_id as string | null | undefined;
    return p === goal.id;
  });
  const doneCount = relatedActions.filter((a) => (a as Record<string, unknown>).action_status === 'done').length;
  const totalActions = relatedActions.length;
  const pct = totalActions > 0 ? Math.round((doneCount / totalActions) * 100) : 0;

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 'var(--spacing-md)' }}>
        <div style={{ flex: 1 }}>
          <p style={{ margin: 0, fontSize: 'var(--font-size-body)', fontWeight: status === '已完成' ? 400 : 500, lineHeight: 1.5,
            textDecoration: status === '已完成' ? 'line-through' : 'none',
            color: status === '已完成' ? 'var(--color-text-muted)' : 'var(--color-ink)',
          }}>
            {objectTitle(obj)}
          </p>
          <div style={{ marginTop: '4px', display: 'flex', gap: 'var(--spacing-sm)', alignItems: 'center', flexWrap: 'wrap' }}>
            <Tag variant={status === '已完成' ? 'experience' : status === '进行中' ? 'accent' : status === '方向假设' ? 'proposal' : 'outline'}>
              {status}
            </Tag>
            {/* 方向假设显示确定度（用户自评，非系统评分） */}
            {status === '方向假设' && typeof obj.certainty === 'number' && (
              <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                确定度约 {Math.round((obj.certainty as number) * 100)}%
              </span>
            )}
            {totalActions > 0 && (
              <span style={{ fontSize: 'var(--font-size-aux)', color: doneCount === totalActions ? 'var(--color-ink)' : 'var(--color-text-muted)' }}>
                行动 {doneCount}/{totalActions}
              </span>
            )}
            <SourceLabel source={String(goal.source)} time={timeAgo(goal.created_at)} />
          </div>
        </div>
        {(status === '进行中' || status === '方向假设') && (
          <div style={{ display: 'flex', gap: '4px', flexShrink: 0, marginTop: '2px' }}>
            {status === '方向假设' ? (
              <button
                className="gp-btn-ghost"
                title="结束这次探索：可直接结束、留一句，或做探索复盘并让 AI 梳理认识"
                onClick={() => setResolving(true)}
                style={{ padding: '2px 8px', minHeight: '28px', fontSize: 'var(--font-size-caption)', whiteSpace: 'nowrap' }}
              >
                完成探索
              </button>
            ) : (
              <button
                className="gp-btn-ghost"
                title="结束这份目标；关联的阶段承诺会一并标记履行"
                onClick={() => { kernel.transitionTypeStatus(goal.id, 'completed'); onChanged(); }}
                style={{ padding: '2px 8px', minHeight: '28px', fontSize: 'var(--font-size-caption)', whiteSpace: 'nowrap' }}
              >
                {totalActions > 0 && doneCount === totalActions ? '全部完成，结束' : '标记完成'}
              </button>
            )}
            <button
              className="gp-btn-ghost"
              title="先放下，以后还能重新捡起来"
              onClick={() => { kernel.transitionTypeStatus(goal.id, 'released'); onChanged(); }}
              style={{ padding: '2px 8px', minHeight: '28px', fontSize: 'var(--font-size-caption)', whiteSpace: 'nowrap' }}
            >
              先放下
            </button>
          </div>
        )}
      </div>

      {/* 进度条 — 虚线轨道（手账感） */}
      {totalActions > 0 && (
        <div style={{ marginTop: 'var(--spacing-sm)', display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)' }}>
          <div style={{
            flex: 1, height: '4px',
            backgroundColor: 'var(--color-divider)',
            borderRadius: 'var(--radius-tag)', overflow: 'hidden',
          }}>
            <div style={{
              height: '100%',
              backgroundColor: doneCount === totalActions ? 'var(--color-ink)' : 'var(--color-accent)',
              width: `${pct}%`,
              transition: 'width 300ms ease-out',
            }} />
          </div>
          <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', fontFamily: 'var(--font-family-mono)', minWidth: '32px', textAlign: 'right' }}>
            {pct}%
          </span>
        </div>
      )}

      {/* 关联行动列表 */}
      {totalActions > 0 && (
        <div style={{
          marginTop: 'var(--spacing-sm)',
          paddingLeft: 'var(--spacing-md)',
          borderLeft: '2px solid var(--color-divider)',
          display: 'flex', flexDirection: 'column', gap: '4px',
        }}>
          {relatedActions.slice(0, 5).map((a) => {
            const ao = a as AnyObject as Record<string, unknown>;
            const isDone = ao.action_status === 'done';
            return (
              <div key={a.id} style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--font-size-aux)' }}>
                <span style={{
                  width: '14px', height: '14px', borderRadius: 'var(--radius-tag)',
                  border: 'var(--stroke-main) solid var(--color-ink)',
                  background: isDone ? 'var(--color-ink)' : 'transparent',
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  flexShrink: 0,
                  color: 'var(--color-paper)',
                }}>
                  {isDone && <IconCheck size={9} />}
                </span>
                <span style={{
                  color: isDone ? 'var(--color-text-muted)' : 'var(--color-ink)',
                  textDecoration: isDone ? 'line-through' : 'none',
                  lineHeight: 1.4,
                }}>
                  {objectTitle(ao)}
                </span>
                {/* 知行校准（0007）：差距标签——是诊断信息，不是评价 */}
                {isDone && typeof ao.gap_reason === 'string' && getGapLabel(ao.gap_reason) && (
                  <span
                    title={getGapResponse(ao.gap_reason) ?? undefined}
                    style={{
                      fontSize: 'var(--font-size-caption)',
                      color: 'var(--color-text-muted)',
                      border: '1px solid var(--color-divider)',
                      borderRadius: 'var(--radius-tag)',
                      padding: '0 6px',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {getGapLabel(ao.gap_reason)}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
      {resolving && (
        <ResolveGoalDialog
          kernel={kernel}
          goal={obj as AnyObject}
          relatedActions={relatedActions}
          onClose={() => setResolving(false)}
          onCommitted={() => onChanged()}
        />
      )}
    </div>
  );
}

function EmptyState({ onCommitment, onOpenEvidence }: { onCommitment: () => void; onOpenEvidence?: () => void }) {
  return (
    <section className="gp-growth-empty" aria-labelledby="growth-empty-title">
      <div className="gp-growth-empty-copy">
        <h1 id="growth-empty-title">积累，会回到下一次行动</h1>
        <p>完成一件事，或写下一点新的理解。</p>
        <button onClick={onCommitment} className="gp-btn-primary">记下这一阶段</button>
        {onOpenEvidence && <button onClick={onOpenEvidence} data-page="evidence" className="gp-btn-ghost">查看成长证据</button>}
      </div>
    </section>
  );
}