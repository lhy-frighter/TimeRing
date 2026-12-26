/**
 * OpportunityCandidatePanel — M2C·C4a 单材料单机会候选的触发与展示。
 * 用户主动点"从中发现成长机会"才请求；一次一张候选卡；四种处置动作（内存态，本期不落长期存储）；
 * "形成行动草稿"走 kernel.proposeChange 确认门，绝不直接建 Goal/Commitment。
 */
import { useState } from 'react';
import type { AnyObject, Kernel } from '@growth-partner/kernel';
import { useKernel } from '../lib/kernel-context';
import { objectTitle } from '../lib/format';
import {
  suggestOpportunity, OPPORTUNITY_DISPOSITIONS, type OpportunityEnvelope, type OpportunityDisposition,
} from '../services/opportunity-assist';
import { isHypothetical, toHypothetical } from '../services/candidate-envelope';
import { formatContextReceipt } from '../services/context-budget';

function safe(t: string): string {
  return isHypothetical(t) ? t : toHypothetical(t);
}

export function OpportunityCandidatePanel({ source }: { source: AnyObject }) {
  const { kernel, gateway, modelLevel, commit } = useKernel() as {
    kernel: Kernel; gateway: ReturnType<typeof useKernel>['gateway']; modelLevel: number; commit: () => void;
  };
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [env, setEnv] = useState<OpportunityEnvelope | null>(null);
  const [note, setNote] = useState('');
  const [disposition, setDisposition] = useState<OpportunityDisposition | null>(null);
  const [showReceipt, setShowReceipt] = useState(false);
  const [proposalMade, setProposalMade] = useState(false);

  if (modelLevel < 1) return null; // 关 AI / 规则档：功能不出现，主闭环不受影响
  const sourceTitle = objectTitle(source as unknown as Record<string, unknown>);

  async function request() {
    if (loading) return;
    setLoading(true); setNote(''); setEnv(null); setDisposition(null); setProposalMade(false);
    const r = await suggestOpportunity({
      gateway, source, route: modelLevel === 1 ? 'local' : 'cloud',
    });
    setEnv(r.envelope);
    setNote(r.degraded ? (r.degradedReason ?? '这次没有形成候选') : '');
    setLoading(false);
  }

  function act(d: OpportunityDisposition) {
    if (!env) return;
    setDisposition(d);
    if (d === 'action-draft') {
      // 过确认门：提一个 action 变更提案（低影响），由用户在"待确认候选"确认；不直接落对象
      kernel.proposeChange({
        object_type: 'action',
        proposed_object: {
          type: 'action',
          title: env.payload.minimalAction,
          action_status: 'pending',
          source: 'ai-proposal',
          origin: 'exploratory',
        },
        rationale: `由材料「${sourceTitle ?? ''}」的成长机会候选「${env.payload.title}」生成的最小行动草稿，需你确认。`,
        impact: 'low',
        triggered_by: source.id,
        model_used: env.model ?? undefined,
      });
      setProposalMade(true);
      commit();
    }
    // ignore / collect / learn-more 本期仅内存态，不写 localStorage、不做跨会话抑制
  }

  return (
    <div style={{ width: '100%' }}>
      <button
        type="button"
        onClick={() => { setOpen((v) => !v); if (!open && !env) void request(); }}
        className="gp-btn-ghost"
        style={{ minHeight: '24px', fontSize: 'var(--font-size-caption)', padding: '0 8px' }}
      >
        {loading ? '正在梳理机会…' : open ? '收起机会候选' : '从中发现成长机会'}
      </button>

      {open && note && (
        <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', marginLeft: '8px' }}>{note}</span>
      )}

      {open && env && disposition !== 'ignore' && (
        <div style={{
          marginTop: '6px', border: '1px dashed var(--color-accent)',
          borderRadius: 'var(--radius-input)', padding: 'var(--spacing-sm)',
          display: 'flex', flexDirection: 'column', gap: '6px', textAlign: 'left',
        }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <span style={{
              fontSize: 'var(--font-size-micro)', border: '1px solid var(--color-divider)',
              borderRadius: 'var(--radius-tag)', padding: '0 5px', color: 'var(--color-text-muted)',
            }}>{env.ai_label}</span>
            <strong style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-ink)' }}>{env.payload.title}</strong>
            {env.payload.dimensions.map((d) => (
              <span key={d} style={{
                fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)',
                border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-tag)', padding: '0 6px',
              }}>{d}</span>
            ))}
          </span>

      <Section label="为什么可能相关">{safe(env.payload.whyRelevant)}</Section>
          {env.payload.facts.length > 0 && (
            <Section label="材料里的事实">
              {env.payload.facts.map((f, i) => <div key={i}>· {f}</div>)}
            </Section>
          )}
          {env.payload.inferences.length > 0 && (
            <Section label="可能打开（推断，需你判断）">
              {env.payload.inferences.map((f, i) => <div key={i}>？ {safe(f)}</div>)}
            </Section>
          )}
          <Section label="还缺什么信息">{env.payload.missingInfo}</Section>
          <Section label="一个最小验证动作">{env.payload.minimalAction}</Section>
          <Section label="为什么也可以不做">{env.payload.whySkip}</Section>

          <button type="button" className="gp-btn-ghost"
            onClick={() => setShowReceipt((v) => !v)}
            style={{ alignSelf: 'flex-start', minHeight: '22px', fontSize: 'var(--font-size-micro)', padding: '0 6px' }}>
            本次使用了哪些信息
          </button>
          {showReceipt && (
            <div style={{
              fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)', whiteSpace: 'pre-line',
              border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-input)', padding: '4px 8px', lineHeight: 1.6,
            }}>{formatContextReceipt(env.context_used).join('\n')}</div>
          )}

          {/* 四种处置动作（不是出口）+ 只记录不处理 */}
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '2px' }}>
            {OPPORTUNITY_DISPOSITIONS.map((d) => {
              const active = disposition === d.id;
              return (
                <button key={d.id} type="button" aria-pressed={active}
                  onClick={() => act(d.id)}
                  className={active ? 'gp-btn-primary' : 'gp-btn-secondary'}
                  style={{ minHeight: '28px', fontSize: 'var(--font-size-caption)', padding: '0 10px' }}>
                  {d.label}
                </button>
              );
            })}
            <button type="button"
              onClick={() => setDisposition('ignore')}
              className="gp-btn-ghost"
              style={{ minHeight: '28px', fontSize: 'var(--font-size-caption)', padding: '0 10px' }}>
              只记录，不处理
            </button>
          </div>
          {disposition === 'collect' && (
            <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)' }}>已在本次列表收藏（不提醒、不代表你认同；长期收藏随 M4 正式载体做）。</span>
          )}
          {disposition === 'learn-more' && (
            <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)' }}>保留为"继续了解"——这不是承诺，你随时可以放下。</span>
          )}
          {proposalMade && (
            <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-accent-strong, var(--color-text-muted))' }}>
              最小动作已作为行动草稿放进「待确认候选」，你确认后才会真正创建；不会自动生成目标或承诺。
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-ink)', lineHeight: 1.6 }}>
      <span style={{ color: 'var(--color-text-muted)', marginRight: '4px' }}>{label}：</span>
      {children}
    </div>
  );
}
