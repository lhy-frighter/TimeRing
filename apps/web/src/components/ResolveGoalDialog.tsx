/**
 * ResolveGoalDialog — 方向假设（exploring goal）的"结束探索"三级弹窗。
 * L0 直接结束（一键，不解释）；L1 留一句学到什么；L2 探索复盘（结论三选用户先判断 + 可选字段 + AI 梳理认识候选）。
 * 与 CompleteActionDialog 同构：不预选、零评分、可全留空、拒绝不要理由；AI 认识只走确认门 proposeChange，不自动落库/不改个人模型。
 * 只有点最终"结束"才落库，Esc / 再想想 / 点遮罩 = 中途退出，无脏写入。
 */
import { useEffect, useState } from 'react';
import type { Kernel, AnyObject } from '@growth-partner/kernel';
import { IconCheck } from './icons';
import { objectTitle } from '../lib/format';
import { matchKey, KEYS } from '../lib/keyboard';
import { useKernel } from '../lib/kernel-context';
import {
  finishGoalExploration, GOAL_VERDICTS, type GoalResolutionLevel, type GoalVerdict,
} from '../services/goal-resolution';
import { suggestExplorationInsight, type InsightEnvelope } from '../services/insight-assist';
import { isHypothetical, toHypothetical } from '../services/candidate-envelope';
import { formatContextReceipt } from '../services/context-budget';

interface Props {
  kernel: Kernel;
  goal: AnyObject | null;
  relatedActions?: AnyObject[];
  onClose: () => void;
  onCommitted?: (status: 'completed' | 'released' | 'revised', madeCandidate: boolean) => void;
}

const inputBase: React.CSSProperties = {
  width: '100%', border: 'var(--stroke-main) solid var(--color-ink)',
  borderRadius: 'var(--radius-input)', padding: 'var(--spacing-sm)',
  fontSize: 'var(--font-size-body)', fontFamily: 'var(--font-family-body)',
  backgroundColor: 'var(--color-paper)', color: 'var(--color-ink)', boxSizing: 'border-box',
};

const LEVELS: { id: GoalResolutionLevel; label: string }[] = [
  { id: 0, label: '直接结束' },
  { id: 1, label: '留一句' },
  { id: 2, label: '探索复盘' },
];

export function ResolveGoalDialog({ kernel, goal, relatedActions = [], onClose, onCommitted }: Props) {
  const { gateway, modelLevel, commit } = useKernel();
  const [level, setLevel] = useState<GoalResolutionLevel>(0);
  const [learned, setLearned] = useState('');
  const [verdict, setVerdict] = useState<GoalVerdict | ''>('');
  const [surprise, setSurprise] = useState('');
  const [alternative, setAlternative] = useState('');
  const [aiEnv, setAiEnv] = useState<InsightEnvelope | null>(null);
  const [loading, setLoading] = useState(false);
  const [note, setNote] = useState('');
  const [adopted, setAdopted] = useState(false);
  const [showReceipt, setShowReceipt] = useState(false);
  const aiAvailable = modelLevel >= 1;

  useEffect(() => {
    if (goal) {
      setLevel(0); setLearned(''); setVerdict(''); setSurprise(''); setAlternative('');
      setAiEnv(null); setLoading(false); setNote(''); setAdopted(false); setShowReceipt(false);
    }
  }, [goal?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!goal) return null;
  const title = objectTitle(goal as Record<string, unknown>);
  const verdictLabel = GOAL_VERDICTS.find((v) => v.id === verdict)?.label ?? '';

  async function askAi() {
    if (!goal || loading) return;
    setLoading(true); setNote('');
    const userText = [learned, surprise && `意外：${surprise}`, alternative && `另一种解释：${alternative}`]
      .filter(Boolean).join('\n');
    const r = await suggestExplorationInsight({
      gateway, goal: goal!, relatedActions, userText, verdictLabel,
      route: modelLevel === 1 ? 'local' : 'cloud',
    });
    setAiEnv(r.envelope);
    setNote(r.degraded ? (r.degradedReason ?? '这次没梳理出可用认识，可自己写或跳过') : '');
    setLoading(false);
  }

  /** 采纳 AI 认识：只进确认门（proposeChange, insight 候选），不直接落库 */
  function adoptInsight() {
    if (!aiEnv) return;
    kernel.proposeChange({
      object_type: 'insight',
      proposed_object: {
        type: 'insight', content: aiEnv.payload.insight, insight_status: 'candidate',
        supporting_evidence_ids: [goal!.id], source: 'ai-proposal',
      },
      rationale: `结束方向假设「${title}」时 AI 梳理的认识候选，需你在待确认候选中确认。`,
      impact: 'low', triggered_by: goal!.id, model_used: aiEnv.model ?? undefined,
    });
    setAdopted(true);
    commit();
  }

  function confirm() {
    if (!goal) return;
    const out = finishGoalExploration(kernel, {
      goalId: goal!.id,
      level,
      learned: level >= 1 ? learned : undefined,
      verdict: level === 2 ? verdict : undefined,
      surprise: level === 2 ? surprise : undefined,
      alternative: level === 2 ? alternative : undefined,
    });
    commit();
    onCommitted?.(out.status, adopted);
    onClose();
  }

  const primaryLabel = level === 0 ? '直接结束' : level === 1 ? '结束并记下' : '结束探索';

  return (
    <div
      className="gp-scrim"
      style={{
        position: 'fixed', inset: 0, zIndex: 'var(--z-gate)',
        backgroundColor: 'color-mix(in srgb, var(--color-ink) 25%, transparent)',
        backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 'var(--spacing-lg)',
      }}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="gp-panel-frosted gp-panel-enter"
        style={{ width: 'min(480px, 100%)', maxHeight: 'calc(100vh - 2 * var(--spacing-lg))', overflowY: 'auto', overscrollBehavior: 'contain', padding: 'var(--spacing-lg)' }}
        onKeyDown={(e) => { if (matchKey(e, KEYS.now.completeAction)) { e.preventDefault(); confirm(); } }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', marginBottom: 'var(--spacing-md)' }}>
          <span style={{
            width: '32px', height: '32px', borderRadius: '50%', backgroundColor: 'var(--color-ink)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--color-paper)',
          }}>
            <IconCheck size={16} />
          </span>
          <h3 style={{ margin: 0, fontSize: 'var(--font-size-card-title)', fontFamily: 'var(--font-family-display)' }}>
            结束这次方向探索
          </h3>
        </div>

        <p style={{
          margin: '0 0 var(--spacing-md)', fontSize: 'var(--font-size-body)', color: 'var(--color-ink)',
          padding: 'var(--spacing-sm) var(--spacing-md)',
          backgroundColor: 'color-mix(in srgb, var(--color-kraft) 30%, transparent)',
          borderRadius: 'var(--radius-input)', borderLeft: '3px solid var(--color-accent)',
        }}>
          {title}
        </p>

        <div role="tablist" aria-label="结束方式" style={{ display: 'flex', gap: '4px', marginBottom: 'var(--spacing-md)' }}>
          {LEVELS.map((lv) => {
            const active = level === lv.id;
            return (
              <button
                key={lv.id} role="tab" aria-selected={active}
                onClick={() => setLevel(lv.id)}
                className={active ? 'gp-btn-primary' : 'gp-btn-secondary'}
                style={{ flex: 1, minHeight: '34px', fontSize: 'var(--font-size-aux)', padding: '0 8px' }}
              >
                {lv.label}
              </button>
            );
          })}
        </div>

        {level === 0 && (
          <p style={{ margin: '0 0 var(--spacing-sm)', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', lineHeight: 1.6 }}>
            探索到此告一段落，直接标记结束即可，不需要解释或复盘。想留一句或梳理，随时切到上面两档。
          </p>
        )}

        {level >= 1 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
            <label style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
              这次探索让我知道了什么？（{level === 1 ? '一句就好' : '可空'}）
            </label>
            <textarea rows={level === 1 ? 2 : 3} autoFocus value={learned} onChange={(e) => setLearned(e.target.value)}
              placeholder="比如：我对这类问题比想象中更有感觉 / 这条路比预想耗时间" style={inputBase} />
          </div>
        )}

        {level === 2 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)', marginTop: 'var(--spacing-sm)' }}>
            {/* 结论三选：用户先判断，AI 不预选 */}
            <label style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
              这份假设现在怎么样了？（先由你判断，可不选）
            </label>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              {GOAL_VERDICTS.map((v) => {
                const active = verdict === v.id;
                return (
                  <button
                    key={v.id} type="button" title={v.hint} aria-pressed={active}
                    onClick={() => setVerdict(active ? '' : v.id)}
                    className={active ? 'gp-btn-primary' : 'gp-btn-secondary'}
                    style={{ minHeight: '30px', fontSize: 'var(--font-size-caption)', padding: '0 12px' }}
                  >
                    {v.label}
                  </button>
                );
              })}
            </div>

            <label style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>意外（可空）</label>
            <input value={surprise} onChange={(e) => setSurprise(e.target.value)} style={{ ...inputBase, fontSize: 'var(--font-size-aux)' }} placeholder="过程中意料之外的是…" />
            <label style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>另一种解释（可空）</label>
            <input value={alternative} onChange={(e) => setAlternative(e.target.value)} style={{ ...inputBase, fontSize: 'var(--font-size-aux)' }} placeholder="除了第一反应，这事还能怎么理解？" />

            {/* AI 梳理：默认不出现，主动点才请求 */}
            {aiAvailable && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '2px' }}>
                <button type="button" onClick={() => void askAi()} disabled={loading} className="gp-btn-ghost"
                  style={{ minHeight: '28px', fontSize: 'var(--font-size-caption)', padding: '0 10px' }}>
                  {loading ? '正在梳理…' : aiEnv ? '重新让 AI 梳理' : '让 AI 帮我梳理成一条认识'}
                </button>
                {aiEnv && (
                  <button type="button" onClick={() => setShowReceipt((v) => !v)} className="gp-btn-ghost"
                    style={{ minHeight: '28px', fontSize: 'var(--font-size-caption)', padding: '0 10px' }}>
                    本次使用了哪些信息
                  </button>
                )}
              </div>
            )}

            {showReceipt && aiEnv && (
              <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-input)', padding: '6px 8px', lineHeight: 1.6, whiteSpace: 'pre-line' }}>
                {formatContextReceipt(aiEnv.context_used).join('\n')}
              </div>
            )}

            {aiEnv && (
              <div style={{ border: '1px dashed var(--color-accent)', borderRadius: 'var(--radius-input)', padding: 'var(--spacing-sm)', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 'var(--font-size-aux)', color: 'var(--color-ink)' }}>
                  <span style={{ fontSize: 'var(--font-size-micro)', border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-tag)', padding: '0 5px', color: 'var(--color-text-muted)' }}>{aiEnv.ai_label}</span>
                  {isHypothetical(aiEnv.payload.insight) ? aiEnv.payload.insight : toHypothetical(aiEnv.payload.insight)}
                </span>
                {aiEnv.payload.nextHint && (
                  <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.5 }}>{aiEnv.payload.nextHint}</span>
                )}
                {adopted ? (
                  <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>已送「待确认候选」，确认后才会成为你的认识</span>
                ) : (
                  <button type="button" className="gp-btn-ghost" onClick={adoptInsight}
                    style={{ alignSelf: 'flex-start', minHeight: '26px', fontSize: 'var(--font-size-caption)', padding: '0 10px' }}>
                    采纳为认识候选（进待确认）
                  </button>
                )}
              </div>
            )}
            {note && <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>{note}</span>}
          </div>
        )}

        <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-disabled)', marginTop: 'var(--spacing-sm)' }}>
          被证伪也是一种收获，不需要为"放下"找理由。{KEYS.now.completeAction.label} {primaryLabel} · Esc 取消
        </div>

        <div style={{ display: 'flex', gap: 'var(--spacing-sm)', justifyContent: 'space-between', alignItems: 'center', marginTop: 'var(--spacing-md)' }}>
          {level === 2 ? (
            <button onClick={() => setLevel(0)} className="gp-btn-ghost" style={{ minHeight: '32px', fontSize: 'var(--font-size-caption)', padding: '0 8px' }}>
              这次先不复盘，直接结束
            </button>
          ) : <span />}
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
            <button onClick={onClose} className="gp-btn-secondary" style={{ minHeight: '36px', padding: '0 var(--spacing-lg)', fontSize: 'var(--font-size-aux)' }}>
              再想想
            </button>
            <button onClick={confirm} className="gp-btn-primary" style={{ minHeight: '36px', padding: '0 var(--spacing-lg)', fontSize: 'var(--font-size-aux)' }}>
              <IconCheck size={14} /> {primaryLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
