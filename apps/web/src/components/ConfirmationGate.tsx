/**
 * ConfirmationGate — 待确认提案条 + 确认门面板。
 *
 * 体验语义层（UI/UX v0.1.2 + 开工文档 v1.2 §7.2）：
 * - 四等权按钮：接受 / 修改后接受 / 拒绝 / 暂缓（接受不是默认高亮）
 * - high 影响拒绝必须填理由
 * - 来源标注、四级置信度文字（不显示百分比）
 * - 高影响变更展示前后对比
 * - 任何主题不得取消
 */
import { useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import type { Proposal } from '@growth-partner/kernel';
import { validateGateDecision, GATE_UI_CONFIG } from '@growth-partner/kernel';
import { TYPE_LABELS, confidenceLabel } from '../lib/format';

export function ConfirmationBar({ onOpenCenter }: { onOpenCenter?: () => void } = {}) {
  const { kernel, commit } = useKernel();
  const [open, setOpen] = useState(false);
  const [actionError, setActionError] = useState('');

  // 待确认 = pending + 暂缓到期的提案（暂缓中的不出现，绝不催促）
  const dueDeferred = kernel.getDueDeferredProposals();
  const pending = [...kernel.getPendingProposals(), ...dueDeferred];
  if (pending.length === 0) return null;

  const first = pending[0];
  const impact = first.impact;
  const isDueDeferred = first.proposal_status === 'deferred';

  // 「看看」：有确认中心就一次看全部（多来源聚合），否则退回单条门面板。
  const handlePeek = () => {
    if (onOpenCenter) onOpenCenter();
    else setOpen(true);
  };

  // 再暂缓：暂缓到期项会走 deferred→deferred 自转移（刷新回看时间）。
  // 任何领域层拒绝都必须在浮条里说出来，而不是让按钮看起来「点不动」。
  const handleDefer = () => {
    setActionError('');
    try {
      kernel.deferProposal(first.id);
      commit();
    } catch (e) {
      const msg = (e as Error)?.message || String(e);
      setActionError(`这条暂时不能延后：${msg}`);
    }
  };

  return (
    <>
      <div
        className="gp-glass gp-confirm-pill gp-animate-in"
        style={{
          // 固定为底部浮条：它挂在根横向 flex 行内，若参与文档流会在出现待确认提案时挤窄主内容列。
          // v5 复验整改：紧凑药丸（fit-content，不再横贯全宽压内容），玻璃配方 + 纸垫底保可读。
          position: 'fixed',
          bottom: '16px',
          left: '50%',
          transform: 'translateX(-50%)',
          maxWidth: 'min(620px, calc(100vw - 320px))',
          zIndex: 'var(--z-float)',
          border: `var(--stroke-thin) solid ${impact === 'high' ? 'var(--color-accent)' : 'var(--glass-rim)'}`,
          borderRadius: 'var(--glass-radius)',
          padding: 'var(--space-2xs) var(--space-sm)',
          display: 'flex',
          alignItems: 'center',
          gap: 'var(--spacing-sm)',
          background: 'var(--glass-fill), var(--glass-underlay)',
          boxShadow: 'inset 0 1px 0 var(--glass-highlight), var(--glass-shadow)',
        }}
      >
        <span style={{ fontFamily: 'var(--font-family-display)', color: 'var(--color-accent)', fontSize: 'var(--font-size-aux)', whiteSpace: 'nowrap', fontWeight: 600 }}>
          {pending.length > 1 ? `${pending.length} 条待确认` : isDueDeferred ? '暂缓到期' : '新！'}
        </span>
        <span style={{ fontSize: 'var(--font-size-caption)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--color-ink-soft)' }}>
          {first.rationale.slice(0, 44)}
        </span>
        <button
          className="gp-btn-secondary"
          style={{ padding: '2px var(--spacing-sm)', fontSize: 'var(--font-size-caption)', minHeight: '28px' }}
          onClick={handlePeek}
        >
          看看
        </button>
        <button
          onClick={handleDefer}
          className="gp-btn-ghost"
          data-testid="gp-confirm-defer"
          style={{ fontSize: 'var(--font-size-caption)', minHeight: '28px', padding: '2px var(--spacing-xs)' }}
        >
          再暂缓
        </button>
        {actionError ? (
          <span
            role="alert"
            data-testid="gp-confirm-error"
            style={{ fontSize: 'var(--font-size-caption)', color: '#a33', whiteSpace: 'nowrap' }}
          >
            {actionError}
          </span>
        ) : null}
      </div>

      {open && (
        <GatePanel
          proposal={first}
          onClose={() => setOpen(false)}
          onDecide={() => { commit(); setOpen(false); }}
        />
      )}
    </>
  );
}

type PanelMode = 'view' | 'modify' | 'reject';

/** 导出供今日页「待确认候选」组复用（M2A） */
export function GatePanel({ proposal, onClose, onDecide }: {
  proposal: Proposal;
  onClose: () => void;
  onDecide: () => void;
}) {
  const { kernel } = useKernel();
  const impact = proposal.impact;
  const config = GATE_UI_CONFIG[impact];
  const [mode, setMode] = useState<PanelMode>('view');
  const [reason, setReason] = useState('');
  const [modifiedContent, setModifiedContent] = useState('');
  const [error, setError] = useState('');

  const proposed = proposal.proposed_object as Record<string, unknown>;
  const originalTitle = typeof proposed.title === 'string' ? proposed.title
    : typeof proposed.content === 'string' ? (proposed.content as string).slice(0, 80)
    : TYPE_LABELS[proposal.object_type] ?? proposal.object_type;
  const originalContent = typeof proposed.content === 'string' ? proposed.content as string : '';

  const confLabel = confidenceLabel(proposed.confidence as number | undefined);

  function handleAccept() {
    kernel.confirmProposal(proposal.id);
    onDecide();
  }

  function handleModifyAccept() {
    if (!modifiedContent.trim()) {
      setError('请填写修改后的内容');
      return;
    }
    // 修改后接受：用修改内容覆盖 proposed_object 的 content/title，再确认
    const modified = { ...proposed };
    if (typeof modified.content === 'string') {
      modified.content = modifiedContent.trim();
    } else if (typeof modified.title === 'string') {
      modified.title = modifiedContent.trim();
    } else {
      modified.content = modifiedContent.trim();
    }
    kernel.confirmProposal(proposal.id, modified as never);
    onDecide();
  }

  function handleReject() {
    const validation = validateGateDecision(impact, 'reject', reason);
    if (!validation.valid) {
      setError(validation.error ?? '请填写理由');
      return;
    }
    kernel.rejectProposal(proposal.id, reason);
    onDecide();
  }

  function handleDefer() {
    kernel.deferProposal(proposal.id);
    onDecide();
  }

  // 四等权按钮样式：接受不是默认高亮，全部用次按钮样式
  const equalBtn: React.CSSProperties = {
    flex: 1, minWidth: '90px', minHeight: '44px',
    border: 'var(--stroke-main) solid var(--color-ink)', borderRadius: 'var(--radius-button)',
    background: 'var(--color-paper)', cursor: 'pointer',
    fontSize: 'var(--font-size-body)', fontFamily: 'var(--font-family-body)', color: 'var(--color-ink)',
    transition: 'background-color var(--time-hover) var(--ease-decelerate), transform var(--time-hover) var(--ease-decelerate), border-color var(--time-hover) var(--ease-decelerate)',
  };

  return (
    <div
      className="gp-scrim"
      style={{
        position: 'fixed', inset: 0, zIndex: 'var(--z-gate)',
        backgroundColor: 'color-mix(in srgb, var(--color-ink) 25%, transparent)',
        backdropFilter: 'blur(6px)',
        WebkitBackdropFilter: 'blur(6px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 'var(--spacing-lg)',
      }}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="gp-panel-frosted gp-panel-enter"
        style={{
          padding: 'var(--spacing-lg)',
          maxWidth: '520px', width: '100%',
          maxHeight: '85vh', overflow: 'auto',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 'var(--spacing-md)' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 'var(--font-size-card-title)', fontFamily: 'var(--font-family-display)', fontWeight: 600 }}>
              {config.title}
            </h2>
            {impact === 'high' && (
              <span style={{
                display: 'inline-block', marginTop: '4px',
                fontSize: 'var(--font-size-micro)', fontWeight: 600,
                color: 'var(--color-paper)', backgroundColor: 'var(--color-accent)',
                padding: '1px 8px', borderRadius: 'var(--radius-tag)', letterSpacing: '0.5px',
              }}>
                高影响变更
              </span>
            )}
          </div>
          <button onClick={onClose} className="gp-btn-ghost" style={{ padding: '4px 8px' }}>
            关闭
          </button>
        </div>

        {/* 来源标注行 */}
        <div style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', marginBottom: 'var(--spacing-sm)', display: 'flex', gap: 'var(--spacing-sm)', flexWrap: 'wrap', alignItems: 'center' }}>
          <span className="gp-tag">
            {proposal.model_used ? 'AI 提案' : '系统生成'}
          </span>
          <span>{TYPE_LABELS[proposal.object_type] ?? proposal.object_type}</span>
          {confLabel && <span>· {confLabel}</span>}
        </div>

        {/* 提案标题 */}
        <div style={{
          padding: 'var(--spacing-sm) var(--spacing-md)',
          backgroundColor: 'color-mix(in srgb, var(--color-kraft) 25%, transparent)',
          borderLeft: '3px solid var(--color-ink)',
          borderRadius: '0 var(--radius-tag) var(--radius-tag) 0',
          marginBottom: 'var(--spacing-sm)',
        }}>
          <p style={{ margin: 0, fontSize: 'var(--font-size-body)', fontFamily: 'var(--font-family-display)', fontWeight: 600, lineHeight: 1.5 }}>
            {originalTitle}
          </p>
        </div>

        {/* 提案理由 */}
        <p style={{ margin: '0 0 var(--spacing-md)', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', lineHeight: 1.6 }}>
          {proposal.rationale}
        </p>

        {/* 高影响：前后对比占位（当前提案无 original 字段，展示影响提示） */}
        {impact === 'high' && (
          <div style={{
            border: '1px dashed var(--color-accent)', borderRadius: 'var(--radius-card)',
            padding: 'var(--spacing-sm) var(--spacing-md)', marginBottom: 'var(--spacing-md)',
            fontSize: 'var(--font-size-aux)', color: 'var(--color-accent)',
          }}>
            这是一项高影响变更，将影响你的长期方向。请仔细审阅后再决定。
          </div>
        )}

        {/* 修改模式 */}
        {mode === 'modify' && (
          <div style={{ marginBottom: 'var(--spacing-md)' }}>
            <label style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', display: 'block', marginBottom: '4px' }}>
              修改后接受（可编辑内容）：
            </label>
            <textarea
              value={modifiedContent || originalContent || originalTitle}
              onChange={(e) => { setModifiedContent(e.target.value); setError(''); }}
              style={{
                width: '100%', minHeight: '80px',
                border: 'var(--stroke-main) solid var(--color-ink)', borderRadius: 'var(--radius-input)',
                padding: 'var(--spacing-sm)', fontSize: 'var(--font-size-body)',
                fontFamily: 'var(--font-family-body)', resize: 'vertical',
                backgroundColor: 'var(--color-paper)', color: 'var(--color-ink)',
              }}
            />
            {error && <p style={{ color: 'var(--color-accent)', fontSize: 'var(--font-size-aux)', margin: '4px 0 0' }}>{error}</p>}
          </div>
        )}

        {/* 拒绝模式：理由永远可选（宪法主张 6） */}
        {mode === 'reject' && (
          <div style={{ marginBottom: 'var(--spacing-md)' }}>
            <textarea
              value={reason}
              onChange={(e) => { setReason(e.target.value); setError(''); }}
              placeholder="拒绝理由（可选——不填也完全可以）"
              style={{
                width: '100%', minHeight: '80px',
                border: 'var(--stroke-main) solid var(--color-ink)', borderRadius: 'var(--radius-input)',
                padding: 'var(--spacing-sm)', fontSize: 'var(--font-size-body)',
                fontFamily: 'var(--font-family-body)', resize: 'vertical',
                backgroundColor: 'var(--color-paper)', color: 'var(--color-ink)',
              }}
            />
            {error && <p style={{ color: 'var(--color-accent)', fontSize: 'var(--font-size-aux)', margin: '4px 0 0' }}>{error}</p>}
          </div>
        )}

        {/* 四等权按钮 */}
        <div style={{ display: 'flex', gap: 'var(--spacing-sm)', flexWrap: 'wrap' }}>
          {mode === 'modify' ? (
            <>
              <button style={equalBtn} onClick={handleModifyAccept}>
                确认修改
              </button>
              <button style={equalBtn} onClick={() => { setMode('view'); setError(''); }}>
                返回
              </button>
            </>
          ) : mode === 'reject' ? (
            <>
              <button style={equalBtn} onClick={handleReject}>
                确认拒绝
              </button>
              <button style={equalBtn} onClick={() => { setMode('view'); setError(''); }}>
                返回
              </button>
            </>
          ) : (
            <>
              <button style={equalBtn} onClick={handleAccept}>
                接受
              </button>
              <button style={equalBtn} onClick={() => { setMode('modify'); setModifiedContent(originalContent || originalTitle); }}>
                修改后接受
              </button>
              <button style={equalBtn} onClick={() => setMode('reject')}>
                拒绝
              </button>
              <button style={equalBtn} onClick={handleDefer}>
                暂缓
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
