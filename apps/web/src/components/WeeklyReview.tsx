/**
 * WeeklyReview — 每周复盘模态框
 *
 * Phase 5 纵向链路关键环节：执行七天 → 完成复盘 → 更新个人模型
 * - 汇总本周完成的行动、记录的反思、确认的洞察
 * - Level 0：用户手写复盘，保存为 Reflection 对象
 * - Level 1+：AI 生成结构化复盘（结果/体验/证据/新认识），并产出内核更新提案
 * - 所有 AI 产出只作为提案，经确认门后才写入
 */
import { useState, useMemo } from 'react';
import { useKernel } from '../lib/kernel-context';
import { ModelLevel } from '@growth-partner/model-gateway';
import { objectTitle } from '../lib/format';
import { IconCheck } from './icons';
import { generateWeeklyReview, extractInsightCandidates } from '../services/review';
import { addReflectionToCompletedAction, DataCommandError } from '../lib/data-command';
import { buildTimePlanReview, formatMinutes } from '../lib/action-schedule';

interface Props {
  open: boolean;
  onClose: () => void;
}

/** FNV-1a 32 位字符串哈希（仅作幂等键派生，非安全用途） */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function WeeklyReview({ open, onClose }: Props) {
  const { kernel, gateway, modelLevel, commit, experimentalFileStorage, applyRemoteCommit } = useKernel();
  const [step, setStep] = useState<'summary' | 'writing' | 'generating' | 'result'>('summary');
  const [userReflection, setUserReflection] = useState('');
  const [aiReview, setAiReview] = useState('');
  const [error, setError] = useState('');
  const [proposalsCreated, setProposalsCreated] = useState(0);
  // 时之环 Preview1：手写复盘的出处（关联到本周一条已完成行动）与保存状态
  const [reflectionAnchorId, setReflectionAnchorId] = useState<string | null>(null);
  const [savingReflection, setSavingReflection] = useState(false);
  const [reflectionError, setReflectionError] = useState('');

  // 汇总本周数据
  const weekData = useMemo(() => {
    const now = new Date();
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const since = weekAgo.toISOString();

    const allActions = kernel.queryContext({ type: 'action', status: 'active' });
    const completedThisWeek = allActions.filter((a) => {
      const o = a as Record<string, unknown>;
      return o.action_status === 'done' && (o.completed_at as string) >= since;
    });

    const allReflections = kernel.queryContext({ type: 'reflection', status: 'active' });
    const reflectionsThisWeek = allReflections.filter((r) => r.created_at >= since);

    const allInsights = kernel.queryContext({ type: 'insight', status: 'active' });
    const insightsThisWeek = allInsights.filter((i) => i.created_at >= since);

    const allDocuments = kernel.queryContext({ type: 'document', status: 'active' });
    const documentsThisWeek = allDocuments.filter((d) => d.created_at >= since);

    return {
      completedActions: completedThisWeek,
      reflections: reflectionsThisWeek,
      insights: insightsThisWeek,
      documents: documentsThisWeek,
      totalItems: completedThisWeek.length + reflectionsThisWeek.length + insightsThisWeek.length,
    };
  }, [kernel, open]); // eslint-disable-line react-hooks/exhaustive-deps

  // T1：本周排期只在本机覆盖层；复盘时把它作为「计划 vs 实际」的证据带上，
  // 不写回行动对象，也不把差额当作对人的效率评价。
  const timeReview = useMemo(() => {
    const actions = kernel.queryContext({ type: 'action', status: 'active' }).map((a) => {
      const o = a as Record<string, unknown>;
      return {
        id: String(a.id),
        title: objectTitle(o),
        estimated_cost: typeof o.estimated_cost === 'string' ? o.estimated_cost : null,
        action_status: String(o.action_status ?? ''),
        due_date: typeof o.due_date === 'string' ? o.due_date : null,
        completed_at: typeof o.completed_at === 'string' ? o.completed_at : null,
        parent_goal_id: typeof o.parent_goal_id === 'string' ? o.parent_goal_id : null,
      };
    });
    return buildTimePlanReview(actions);
  }, [kernel, open]);

  if (!open) return null;

  const hasModel = modelLevel >= ModelLevel.Level1;

  function close() {
    setStep('summary');
    setUserReflection('');
    setAiReview('');
    setError('');
    setProposalsCreated(0);
    setReflectionAnchorId(null);
    setSavingReflection(false);
    setReflectionError('');
    onClose();
  }

  function startWriting() {
    // 默认把出处锚到最近完成的一条行动（用户可改选；无已完成行动则保持空并禁用保存）
    const latest = latestCompletedAction();
    setReflectionAnchorId(typeof latest?.id === 'string' ? latest.id : null);
    setReflectionError('');
    setStep('writing');
  }

  /** 本周最近完成的一条行动（作为复盘出处默认项） */
  function latestCompletedAction(): Record<string, unknown> | null {
    const sorted = [...weekData.completedActions].sort((a, b) => {
      const ta = String((a as Record<string, unknown>).completed_at ?? '');
      const tb = String((b as Record<string, unknown>).completed_at ?? '');
      return tb.localeCompare(ta);
    });
    return (sorted[0] as Record<string, unknown> | undefined) ?? null;
  }

  async function generateAIReview() {
    setStep('generating');
    setError('');

    // 组装本周事实（数据收集在组件，prompt/调用在服务层）
    const facts = {
      goalTitles: kernel.assembleContext().activeGoals.map((g) => objectTitle(g as Record<string, unknown>)),
      completedActions: weekData.completedActions.map((a) => {
        const o = a as Record<string, unknown>;
        return {
          title: objectTitle(o),
          resultNote: typeof o.result_note === 'string' ? o.result_note : undefined,
        };
      }),
      reflections: weekData.reflections.map((r) => objectTitle(r as Record<string, unknown>)),
      insights: weekData.insights.map((i) => objectTitle(i as Record<string, unknown>)),
      timePlan: {
        plannedMinutes: timeReview.planned_minutes,
        actualMinutes: timeReview.actual_minutes,
        lines: timeReview.lines,
      },
    };

    try {
      const reviewText = await generateWeeklyReview(kernel, gateway, facts);
      setAiReview(reviewText);

      // 提取"关于自己的暂时认识"候选提案（过 zod；失败不阻塞复盘）
      try {
        const candidates = await extractInsightCandidates(gateway, reviewText);
        for (const content of candidates) {
          kernel.proposeChange({
            object_type: 'insight',
            proposed_object: {
              type: 'insight',
              content: content.trim(),
              insight_status: 'candidate',
            },
            rationale: '周复盘自动提取的暂时认识（可修改或拒绝）',
            impact: 'medium',
            model_used: 'review-service',
            confidence: 0.65,
          });
          setProposalsCreated((n) => n + 1);
        }
        commit();
      } catch {
        // 洞察提取失败不阻塞复盘
      }

      setStep('result');
    } catch (e) {
      setError(e instanceof Error ? e.message : '生成失败');
      setStep('writing');
    }
  }

  async function saveManualReflection() {
    const content = userReflection.trim();
    // 出处必选仅限文件实验空间（权威命令需要一条已完成行动作锚点）；
    // legacy 模式保留原有自由复盘：可不选出处直接保存。
    if (!content || savingReflection) return;
    if (experimentalFileStorage && !reflectionAnchorId) return;
    setSavingReflection(true);
    setReflectionError('');
    // 幂等键由（行动 + 正文）确定：双击/同提交重放只落一条复盘；改正文则是新的一条。
    // legacy 无出处时退化为仅按正文派生，避免 null 字面量进键。
    const anchorKey = reflectionAnchorId ?? 'freeform';
    const idem = `weekly-reflection-${anchorKey}-${fnv1a(content)}`;
    try {
      if (experimentalFileStorage) {
        // 时之环 Preview1：文件实验空间走主进程权威事务（单写队列 + 幂等 + 擦除维护门）。
        // 出处由 action_ref_id（行动引用字段）承载，不经 trigger_event_ids（事件引用字段）。
        const r = await addReflectionToCompletedAction(
          { action_id: reflectionAnchorId!, content, reflection_source: 'freeform' },
          { idempotencyKey: idem },
        );
        // 回执驱动：主进程落盘成功后才把对象/事件并入只读读模型
        applyRemoteCommit({ receipt: r.receipt, objects: r.objects, events: r.events });
      } else {
        // legacy：浏览器存储权威路径；只写 action_ref_id（可空），不把行动 ID 塞进事件引用字段
        kernel.recordObject({
          type: 'reflection' as const,
          content,
          action_ref_id: reflectionAnchorId,
        });
        commit();
      }
      close();
    } catch (e) {
      // 失败不显示成功：留在当前步，给稳定提示，允许重试或退出；不回传路径/原始异常
      setReflectionError(
        e instanceof DataCommandError
          ? `保存失败（${e.code}）。可重试，或先返回。`
          : '保存失败。可重试，或先返回。',
      );
    } finally {
      setSavingReflection(false);
    }
  }

  return (
    <div
      className="gp-scrim"
      onClick={close}
      style={{
        position: 'fixed', inset: 0, zIndex: 'var(--z-overlay)',
        backgroundColor: 'color-mix(in srgb, var(--color-ink) 25%, transparent)',
        backdropFilter: 'blur(6px)',
        WebkitBackdropFilter: 'blur(6px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 'var(--spacing-xl)',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="gp-panel-frosted gp-panel-enter"
        style={{
          width: '100%', maxWidth: '640px',
          maxHeight: '85vh', overflowY: 'auto',
          padding: 'var(--spacing-xl)',
        }}
      >
        {/* 头部 */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--spacing-lg)' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 'var(--font-size-section-title)', fontFamily: 'var(--font-family-display)', fontWeight: 400 }}>
              本周复盘
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
              {new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })} · 过去 7 天
            </p>
          </div>
          <button onClick={close} className="gp-btn-ghost" style={{ fontSize: 'var(--font-size-page-title)', padding: '4px 8px', lineHeight: 1 }}>×</button>
        </div>

        {/* Step 1: 本周摘要 */}
        {step === 'summary' && (
          <>
            {/* 统计 */}
            <div style={{ display: 'flex', gap: 'var(--spacing-md)', marginBottom: 'var(--spacing-lg)' }}>
              <SummaryStat label="完成行动" value={weekData.completedActions.length} />
              <SummaryStat label="记录反思" value={weekData.reflections.length} />
              <SummaryStat label="产生洞察" value={weekData.insights.length} />
              <SummaryStat label="导入文档" value={weekData.documents.length} />
            </div>

            {timeReview.planned_count > 0 && (
              <div
                data-testid="gp-weekly-time-review"
                style={{
                  marginBottom: 'var(--spacing-lg)',
                  padding: 'var(--spacing-sm) var(--spacing-md)',
                  border: '1px solid var(--color-divider)',
                  borderRadius: 'var(--radius-card)',
                  fontSize: 'var(--font-size-aux)',
                  color: 'var(--color-text-muted)',
                }}
              >
                <div style={{ color: 'var(--color-ink)', marginBottom: 4 }}>
                  本周时间账：计划 {formatMinutes(timeReview.planned_minutes)} · 实际 {formatMinutes(timeReview.actual_minutes)}
                  {timeReview.average_delta != null ? ` · 平均${timeReview.average_delta >= 0 ? '多花' : '少花'} ${formatMinutes(Math.abs(timeReview.average_delta))}` : ''}
                </div>
                {timeReview.lines.map((line) => <div key={line}>· {line}</div>)}
                <div style={{ marginTop: 4 }}>这是你本机的排期覆盖层，只作为复盘证据，不改变行动记录。</div>
              </div>
            )}

            {weekData.totalItems === 0 ? (
              <div style={{ textAlign: 'center', padding: 'var(--spacing-xl) 0' }}>
                <p style={{ fontSize: 'var(--font-size-body)', color: 'var(--color-text-muted)', marginBottom: 'var(--spacing-md)' }}>
                  本周还没有记录。先去完成一个小行动，或者直接写下你此刻的想法。
                </p>
                <button onClick={startWriting} className="gp-btn-primary" style={{ padding: 'var(--spacing-sm) var(--spacing-lg)' }}>
                  开始写复盘
                </button>
              </div>
            ) : (
              <>
                {/* 完成的行动列表 */}
                {weekData.completedActions.length > 0 && (
                  <div style={{ marginBottom: 'var(--spacing-md)' }}>
                    <h3 className="gp-section-label" style={{ margin: '0 0 var(--spacing-sm)' }}>
                      完成的行动
                    </h3>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      {weekData.completedActions.map((a) => {
                        const o = a as Record<string, unknown>;
                        return (
                          <div key={a.id} style={{ display: 'flex', gap: 'var(--spacing-sm)', alignItems: 'flex-start', fontSize: 'var(--font-size-aux)' }}>
                            <span style={{ color: 'var(--color-success)', flexShrink: 0, display: 'inline-flex', marginTop: '2px' }}>
                              <IconCheck size={12} />
                            </span>
                            <div>
                              <span>{objectTitle(o)}</span>
                              {typeof o.result_note === 'string' && o.result_note && (
                                <span style={{ color: 'var(--color-text-muted)', fontStyle: 'italic', marginLeft: '6px' }}>
                                  「{o.result_note}」
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* 反思列表 */}
                {weekData.reflections.length > 0 && (
                  <div style={{ marginBottom: 'var(--spacing-md)' }}>
                    <h3 className="gp-section-label" style={{ margin: '0 0 var(--spacing-sm)' }}>
                      记录的反思
                    </h3>
                    {weekData.reflections.map((r) => (
                      <p key={r.id} style={{ margin: '0 0 4px', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', fontStyle: 'italic' }}>
                        「{objectTitle(r as Record<string, unknown>)}」
                      </p>
                    ))}
                  </div>
                )}

                {/* 操作按钮 */}
                <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginTop: 'var(--spacing-lg)', flexWrap: 'wrap' }}>
                  <button onClick={startWriting} className="gp-btn-secondary" style={{ padding: 'var(--spacing-sm) var(--spacing-lg)' }}>
                    自己写复盘
                  </button>
                  {hasModel && (
                    <button onClick={() => void generateAIReview()} className="gp-btn-primary" style={{ padding: 'var(--spacing-sm) var(--spacing-lg)' }}>
                      AI 辅助复盘
                    </button>
                  )}
                  {!hasModel && (
                    <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-disabled)', alignSelf: 'center' }}>
                      连接模型后可使用 AI 辅助复盘
                    </span>
                  )}
                </div>
              </>
            )}
          </>
        )}

        {/* Step 2: 手写复盘 */}
        {step === 'writing' && (
          <>
            {error && <p style={{ color: 'var(--color-accent)', fontSize: 'var(--font-size-aux)', marginBottom: 'var(--spacing-sm)' }}>{error}</p>}
            {/* 出处选择：这条复盘来自本周哪一次已完成的行动（时之环 Preview1，出处可点回原记录） */}
            <div style={{ marginBottom: 'var(--spacing-md)' }}>
              <label style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', display: 'block', marginBottom: '4px' }}>
                这条复盘来自哪一次行动？（出处）
              </label>
              {weekData.completedActions.length === 0 ? (
                <p style={{ margin: 0, fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
                  本周还没有已完成的行动。先完成一件小事，再回来写下有出处的复盘。
                </p>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--spacing-xs)' }}>
                  {weekData.completedActions.map((a) => {
                    const o = a as Record<string, unknown>;
                    const selected = reflectionAnchorId === a.id;
                    return (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => setReflectionAnchorId(a.id)}
                        aria-pressed={selected}
                        style={{
                          border: selected ? '1px solid var(--color-accent)' : '1px solid var(--color-divider)',
                          backgroundColor: selected ? 'var(--color-accent-soft)' : 'transparent',
                          color: 'var(--color-ink)',
                          borderRadius: '999px',
                          padding: '3px 10px',
                          fontSize: 'var(--font-size-caption)',
                          cursor: 'pointer',
                          maxWidth: '100%',
                          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                        }}
                      >
                        {objectTitle(o)}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <label style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', display: 'block', marginBottom: '4px' }}>
              这一周，你看到了什么？
            </label>
            <textarea
              value={userReflection}
              onChange={(e) => setUserReflection(e.target.value)}
              placeholder="六问引导（想到哪写到哪，不必全答）：这周实际做了什么、感觉如何？发现了什么模式？哪些是自己作出的决定、哪些受环境限制？下周想调整什么？有没有需要修复或重新承诺的事？"
              rows={10}
              autoFocus
              style={{
                width: '100%', border: 'var(--stroke-main) solid var(--color-ink)',
                borderRadius: 'var(--radius-input)',
                padding: 'var(--spacing-sm) var(--spacing-md)', fontSize: 'var(--font-size-body)',
                fontFamily: 'var(--font-family-body)', resize: 'vertical',
                backgroundColor: 'var(--color-paper)', color: 'var(--color-ink)',
                boxSizing: 'border-box', lineHeight: 1.7,
              }}
            />
            {reflectionError && (
              <p role="alert" style={{ color: 'var(--color-accent)', fontSize: 'var(--font-size-aux)', margin: 'var(--spacing-sm) 0 0' }}>
                {reflectionError}
              </p>
            )}
            <div style={{ display: 'flex', gap: 'var(--spacing-sm)', justifyContent: 'flex-end', marginTop: 'var(--spacing-md)' }}>
              <button onClick={() => setStep('summary')} className="gp-btn-secondary" style={{ padding: 'var(--spacing-sm) var(--spacing-lg)' }}>
                返回
              </button>
              <button
                onClick={() => void saveManualReflection()}
                disabled={!userReflection.trim() || savingReflection || (experimentalFileStorage && !reflectionAnchorId)}
                className="gp-btn-primary"
                style={{ padding: 'var(--spacing-sm) var(--spacing-lg)' }}
              >
                {savingReflection ? '保存中…' : '保存复盘'}
              </button>
            </div>
          </>
        )}

        {/* Step 3: AI 生成中 */}
        {step === 'generating' && (
          <div style={{ textAlign: 'center', padding: 'var(--spacing-xl) 0' }}>
            <span style={{
              width: 32, height: 32, border: '3px solid var(--color-divider)',
              borderTopColor: 'var(--color-accent)', borderRadius: '50%',
              animation: 'spin 0.8s linear infinite', display: 'inline-block',
              marginBottom: 'var(--spacing-md)',
            }} />
            <p style={{ fontSize: 'var(--font-size-body)', color: 'var(--color-text-muted)', margin: 0 }}>
              正在回顾你的一周…
            </p>
          </div>
        )}

        {/* Step 4: AI 复盘结果 */}
        {step === 'result' && (
          <>
            <div style={{
              padding: 'var(--spacing-md)',
              backgroundColor: 'color-mix(in srgb, var(--color-kraft) 30%, transparent)',
              borderRadius: 'var(--radius-card)',
              border: '1px solid var(--color-divider)',
              marginBottom: 'var(--spacing-md)',
              whiteSpace: 'pre-wrap',
              fontSize: 'var(--font-size-body)',
              lineHeight: 1.8,
              maxHeight: '400px',
              overflowY: 'auto',
            }}>
              {aiReview}
            </div>

            {proposalsCreated > 0 && (
              <div style={{
                padding: 'var(--spacing-sm) var(--spacing-md)',
                borderLeft: '3px solid var(--color-accent)',
                fontSize: 'var(--font-size-aux)',
                color: 'var(--color-text-muted)',
                marginBottom: 'var(--spacing-md)',
              }}>
                已从复盘中提取 {proposalsCreated} 条认识提案，请在底部确认门查看。
              </div>
            )}

            <div style={{ display: 'flex', gap: 'var(--spacing-sm)', justifyContent: 'flex-end' }}>
              <button onClick={close} className="gp-btn-primary" style={{ padding: 'var(--spacing-sm) var(--spacing-lg)' }}>
                完成
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function SummaryStat({ label, value }: { label: string; value: number }) {
  return (
    <div style={{
      flex: 1,
      padding: 'var(--spacing-sm) var(--spacing-md)',
      border: '1px solid var(--color-divider)',
      borderRadius: 'var(--radius-card)',
      textAlign: 'center',
      backgroundColor: 'color-mix(in srgb, var(--color-paper) 60%, transparent)',
    }}>
      <div style={{ fontSize: 'var(--font-size-stat)', fontFamily: 'var(--font-family-display)', lineHeight: 1.2 }}>{value}</div>
      <div className="gp-section-label" style={{ marginTop: '2px' }}>{label}</div>
    </div>
  );
}
