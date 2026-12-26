/**
 * CommitmentWizard — M2B·B1 阶段承诺向导（郑重流程，Level 0，无模型）。
 *
 * - 无"打开"快捷键（与高频快速记录区分，郑重不被误触）；面板内 Esc/点遮罩/取消 = 放弃，不落任何对象。
 * - 愿四问非必答：唯一必填是一句承诺（title），origin/why/cost 都可空，默认"方向假设"。
 * - 不预选倾向性默认：承诺程度默认最轻的"方向假设"，来源默认"不标记"。
 * - 提交幂等：每次打开生成一个 token，提交中/已提交禁用按钮，同 token 二次调用不重复落库。
 */
import { useEffect, useRef, useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { ORIGIN_LABELS } from '../services/development';
import {
  COMMITMENT_LEVELS,
  levelMeta,
  createFromWizard,
  type CommitmentLevel,
  type WizardOrigin,
} from '../services/commitment-wizard';

const ORIGIN_OPTIONS: WizardOrigin[] = [
  'necessary',
  'external-expectation',
  'self-chosen',
  'exploratory',
  'unknown',
];

const inputStyle: React.CSSProperties = {
  width: '100%',
  border: 'var(--stroke-main) solid var(--color-ink)',
  borderRadius: 'var(--radius-input)',
  padding: 'var(--spacing-sm)',
  fontSize: 'var(--font-size-body)',
  fontFamily: 'var(--font-family-body)',
  backgroundColor: 'var(--color-paper)',
  color: 'var(--color-ink)',
  boxSizing: 'border-box',
};

const labelStyle: React.CSSProperties = {
  margin: '0 0 4px',
  fontSize: 'var(--font-size-caption)',
  color: 'var(--color-text-muted)',
  lineHeight: 1.6,
};

export function CommitmentWizard({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { kernel, commit } = useKernel();
  const [title, setTitle] = useState('');
  const [origin, setOrigin] = useState<WizardOrigin | ''>('');
  const [whyText, setWhyText] = useState('');
  const [costText, setCostText] = useState('');
  const [level, setLevel] = useState<CommitmentLevel>('exploring');
  const [submitting, setSubmitting] = useState(false);
  const tokenRef = useRef<string>('');

  // 每次打开：重置表单并生成新的幂等 token；关闭后不保留任何半成品输入
  useEffect(() => {
    if (open) {
      setTitle('');
      setOrigin('');
      setWhyText('');
      setCostText('');
      setLevel('exploring');
      setSubmitting(false);
      tokenRef.current = crypto.randomUUID();
    }
  }, [open]);

  // Esc 取消（不落库）
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  function confirm() {
    const text = title.trim();
    if (!text || submitting) return;
    setSubmitting(true); // 立刻禁用，阻断连点
    createFromWizard(
      kernel,
      {
        title: text,
        level,
        ...(origin ? { origin } : {}),
        ...(whyText.trim() ? { whyText: whyText.trim() } : {}),
        ...(costText.trim() ? { costText: costText.trim() } : {}),
      },
      tokenRef.current,
    );
    commit();
    onClose();
  }

  const meta = levelMeta(level);

  return (
    <div
      className="gp-scrim"
      role="dialog"
      aria-modal="true"
      aria-label="阶段承诺向导"
      style={{
        position: 'fixed', inset: 0, zIndex: 'var(--z-modal)',
        backgroundColor: 'color-mix(in srgb, var(--color-ink) 25%, transparent)',
        backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 'var(--spacing-lg)',
      }}
      onClick={onClose}
    >
      <div
        className="gp-panel-frosted gp-panel-enter"
        onClick={(e) => e.stopPropagation()}
        style={{
          padding: 'var(--spacing-lg)',
          maxWidth: '520px', width: '100%',
          maxHeight: 'calc(100vh - 2 * var(--spacing-lg))',
          overflowY: 'auto', overscrollBehavior: 'contain',
        }}
      >
        <h2 style={{ margin: '0 0 4px', fontSize: 'var(--font-size-section-title)' }}>阶段承诺</h2>
        <p style={{ margin: '0 0 var(--spacing-md)', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', lineHeight: 1.7 }}>
          可以只写一句还模糊的方向，其余之后再补。这不是保证，之后可以暂停、重新考虑或放下。
        </p>

        {/* 一句话承诺（唯一必填） */}
        <p style={labelStyle}>我想认真对待的是（一句话即可）</p>
        <textarea
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          rows={2}
          placeholder="例如：这学期把数学建模认真做下来"
          style={{ ...inputStyle, resize: 'vertical', marginBottom: 'var(--spacing-md)' }}
        />

        {/* 愿④ 承诺程度（默认最轻的方向假设，不预选"更成长"的高承诺） */}
        <p style={labelStyle}>现在到什么程度？（默认只是方向假设）</p>
        <div style={{ display: 'flex', gap: 'var(--spacing-xs)', flexWrap: 'wrap', marginBottom: 'var(--spacing-xs)' }}>
          {COMMITMENT_LEVELS.map((l) => (
            <button
              key={l.value}
              type="button"
              onClick={() => setLevel(l.value)}
              aria-pressed={level === l.value}
              style={{
                padding: '4px var(--spacing-md)', minHeight: '32px',
                border: level === l.value ? 'var(--stroke-main) solid var(--color-accent)' : '1px dashed var(--color-divider)',
                borderRadius: 'var(--radius-tag)',
                background: level === l.value ? 'var(--color-accent-soft)' : 'transparent',
                color: level === l.value ? 'var(--color-accent-strong)' : 'var(--color-text-muted)',
                fontSize: 'var(--font-size-aux)', cursor: 'pointer',
              }}
            >
              {l.label}
            </button>
          ))}
        </div>
        <p style={{ ...labelStyle, marginBottom: 'var(--spacing-md)' }}>{meta.hint}</p>

        {/* 愿① 来源（可空，默认不标记） */}
        <p style={labelStyle}>这是我想要的，还是别人要求的？（可不标记）</p>
        <div style={{ display: 'flex', gap: 'var(--spacing-xs)', flexWrap: 'wrap', marginBottom: 'var(--spacing-md)' }}>
          <button
            type="button"
            onClick={() => setOrigin('')}
            aria-pressed={origin === ''}
            style={{
              padding: '2px 10px', minHeight: '26px',
              border: origin === '' ? 'var(--stroke-main) solid var(--color-accent)' : '1px dashed var(--color-divider)',
              borderRadius: 'var(--radius-tag)',
              background: origin === '' ? 'var(--color-accent-soft)' : 'transparent',
              color: origin === '' ? 'var(--color-accent-strong)' : 'var(--color-text-muted)',
              fontSize: 'var(--font-size-caption)', cursor: 'pointer',
            }}
          >
            不标记
          </button>
          {ORIGIN_OPTIONS.map((o) => (
            <button
              key={o}
              type="button"
              onClick={() => setOrigin(o)}
              aria-pressed={origin === o}
              style={{
                padding: '2px 10px', minHeight: '26px',
                border: origin === o ? 'var(--stroke-main) solid var(--color-accent)' : '1px dashed var(--color-divider)',
                borderRadius: 'var(--radius-tag)',
                background: origin === o ? 'var(--color-accent-soft)' : 'transparent',
                color: origin === o ? 'var(--color-accent-strong)' : 'var(--color-text-muted)',
                fontSize: 'var(--font-size-caption)', cursor: 'pointer',
              }}
            >
              {ORIGIN_LABELS[o]}
            </button>
          ))}
        </div>

        {/* 愿② 为什么（可空） */}
        <p style={labelStyle}>它从哪来、和什么有关？（可空）</p>
        <input
          value={whyText}
          onChange={(e) => setWhyText(e.target.value)}
          placeholder="例如：和我想做科研方向有关"
          style={{ ...inputStyle, marginBottom: 'var(--spacing-md)' }}
        />

        {/* 愿③ 愿意承担什么（可空） */}
        <p style={labelStyle}>我愿意为此承担什么？（可空）</p>
        <input
          value={costText}
          onChange={(e) => setCostText(e.target.value)}
          placeholder="例如：每周拿出两个晚上"
          style={{ ...inputStyle, marginBottom: 'var(--spacing-lg)' }}
        />

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--spacing-sm)' }}>
          <button type="button" onClick={onClose} className="gp-btn-secondary" style={{ minHeight: '40px' }}>
            取消
          </button>
          <button
            type="button"
            onClick={confirm}
            disabled={!title.trim() || submitting}
            className="gp-btn-primary"
            style={{ minHeight: '40px', padding: '0 var(--spacing-lg)' }}
          >
            {submitting ? '已落下' : meta.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
