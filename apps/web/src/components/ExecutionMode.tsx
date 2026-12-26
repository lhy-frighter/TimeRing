/**
 * ExecutionMode — M2C·C5 协作方式（全应用唯一一处）。
 *  ExecutionModeSelect：创建行动时选择（默认 self，仅 modelLevel>=1 出现，纯个人行动不必选）。
 *  ExecutionModeControls：已存在行动按 execution_mode 呈现对应 AI 行为——
 *    collaborate 逐项候选步骤（逐项采纳走确认门）、delegate 只出委托草稿（尚未执行，M5 才执行）、self 不渲染。
 */
import { useState } from 'react';
import type { AnyObject, Kernel } from '@growth-partner/kernel';
import { EXECUTION_MODES, EXECUTION_MODE_LABEL, type ExecutionMode } from '@growth-partner/kernel';
import { useKernel } from '../lib/kernel-context';
import { objectTitle } from '../lib/format';
import {
  planCollaborativeSteps, prepareDelegationDraft, DELEGATE_NOT_EXECUTED, modeOf,
  type CollaborativeEnvelope, type DelegationEnvelope,
} from '../services/execution-mode';
import { formatContextReceipt } from '../services/context-budget';

/** 创建行动时的三段选择（小、克制；默认 self，不预选 AI） */
export function ExecutionModeSelect({ value, onChange }: { value: ExecutionMode; onChange: (m: ExecutionMode) => void }) {
  const { modelLevel } = useKernel();
  if (modelLevel < 1) return null;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
      <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>谁来推进</span>
      {EXECUTION_MODES.map((m) => (
        <button
          key={m} type="button" aria-pressed={value === m}
          onClick={() => onChange(m)}
          className={value === m ? 'gp-btn-secondary' : 'gp-btn-ghost'}
          style={{ minHeight: '24px', fontSize: 'var(--font-size-caption)', padding: '0 8px' }}
        >
          {EXECUTION_MODE_LABEL[m]}
        </button>
      ))}
    </div>
  );
}

function Receipt({ envelope }: { envelope: { context_used: Parameters<typeof formatContextReceipt>[0] } }) {
  const [show, setShow] = useState(false);
  return (
    <>
      <button type="button" className="gp-btn-ghost" onClick={() => setShow((v) => !v)}
        style={{ alignSelf: 'flex-start', minHeight: '20px', fontSize: 'var(--font-size-micro)', padding: '0 6px' }}>
        本次使用了哪些信息
      </button>
      {show && (
        <div style={{
          fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)', whiteSpace: 'pre-line',
          border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-input)', padding: '4px 8px', lineHeight: 1.6,
        }}>{formatContextReceipt(envelope.context_used).join('\n')}</div>
      )}
    </>
  );
}

/** 已存在行动的方式→AI 行为控件；self 不渲染 */
export function ExecutionModeControls({ action }: { action: AnyObject }) {
  const { kernel, gateway, modelLevel, commit } = useKernel() as {
    kernel: Kernel; gateway: ReturnType<typeof useKernel>['gateway']; modelLevel: number; commit: () => void;
  };
  const mode = modeOf(action);
  const [loading, setLoading] = useState(false);
  const [note, setNote] = useState('');
  const [collab, setCollab] = useState<CollaborativeEnvelope | null>(null);
  const [adopted, setAdopted] = useState<number[]>([]);
  const [deleg, setDeleg] = useState<DelegationEnvelope | null>(null);

  if (mode === 'self' || modelLevel < 1) return null;
  const title = objectTitle(action as unknown as Record<string, unknown>);
  const route = modelLevel === 1 ? 'local' : 'cloud';

  async function splitSteps() {
    setLoading(true); setNote('');
    const r = await planCollaborativeSteps({ gateway, action, route });
    setCollab(r.envelope);
    if (r.degraded) setNote(r.degradedReason ?? '');
    setLoading(false);
  }

  async function makeDelegate() {
    setLoading(true); setNote('');
    const r = await prepareDelegationDraft({ gateway, action, route });
    setDeleg(r.envelope);
    if (r.degraded) setNote(r.degradedReason ?? '');
    setLoading(false);
  }

  /** 逐项采纳：每一步都单独进确认门（提案），用户在待确认候选确认后才真正创建 */
  function adoptStep(step: string, idx: number) {
    const rec = action as Record<string, unknown>;
    kernel.proposeChange({
      object_type: 'action',
      proposed_object: {
        type: 'action', title: step, action_status: 'pending', source: 'ai-proposal',
        parent_goal_id: rec.parent_goal_id ?? null, execution_mode: 'self',
      },
      rationale: `「和 AI 一起」拆分「${title}」得到的候选步骤 ${idx + 1}，需你逐项确认。`,
      impact: 'low', triggered_by: action.id,
    });
    setAdopted((prev) => [...prev, idx]);
    commit();
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '4px' }}>
      {mode === 'collaborate' && (
        <>
          <button type="button" className="gp-btn-ghost" disabled={loading} onClick={() => void splitSteps()}
            style={{ alignSelf: 'flex-start', minHeight: '22px', fontSize: 'var(--font-size-micro)', padding: '0 8px' }}>
            {loading ? '正在拆候选步骤…' : '让 AI 拆候选步骤（逐项采纳）'}
          </button>
          {note && <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)' }}>{note}</span>}
          {collab && (
            <div style={{ border: '1px dashed var(--color-accent)', borderRadius: 'var(--radius-input)', padding: '6px 8px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)' }}>
                {collab.ai_label}·候选步骤，采纳后进「待确认候选」，不会自动创建
              </span>
              {collab.payload.steps.map((step, i) => (
                <div key={i} style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--font-size-caption)' }}>
                  <span style={{ color: 'var(--color-ink)' }}>{i + 1}. {step}</span>
                  {adopted.includes(i) ? (
                    <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)' }}>已送确认</span>
                  ) : (
                    <button type="button" className="gp-btn-ghost" onClick={() => adoptStep(step, i)}
                      style={{ minHeight: '20px', fontSize: 'var(--font-size-micro)', padding: '0 6px' }}>采纳为行动</button>
                  )}
                </div>
              ))}
              <Receipt envelope={collab} />
            </div>
          )}
        </>
      )}

      {mode === 'delegate' && (
        <>
          <button type="button" className="gp-btn-ghost" disabled={loading} onClick={() => void makeDelegate()}
            style={{ alignSelf: 'flex-start', minHeight: '22px', fontSize: 'var(--font-size-micro)', padding: '0 8px' }}>
            {loading ? '正在准备委托草稿…' : '准备委托草稿'}
          </button>
          {note && <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)' }}>{note}</span>}
          {deleg && (
            <div style={{ border: '1px dashed var(--color-accent)', borderRadius: 'var(--radius-input)', padding: '6px 8px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <span style={{
                fontSize: 'var(--font-size-micro)', fontWeight: 600,
                color: 'var(--color-accent-strong, var(--color-text-muted))',
              }}>{DELEGATE_NOT_EXECUTED}</span>
              <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-ink)', lineHeight: 1.6 }}>
                <span style={{ color: 'var(--color-text-muted)' }}>委托设想：</span>{deleg.payload.draft}
              </div>
              <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-ink)' }}>
                <span style={{ color: 'var(--color-text-muted)' }}>所需权限（最小化）：</span>
                <ul style={{ margin: '2px 0 0 16px', padding: 0 }}>
                  {deleg.payload.permissions.map((p, i) => <li key={i}>{p}</li>)}
                </ul>
              </div>
              <Receipt envelope={deleg} />
            </div>
          )}
        </>
      )}
    </div>
  );
}
