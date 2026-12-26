/**
 * IntegrationCandidatePanel — M2C·C4b 同一焦点下的少量整合。
 * 确定性选条（selectRelated：词面重合度→新近），模型只串联不重排；一次成组、可整组忽略；
 * 不落内核对象、不写长期抑制；modelLevel<1 时不出现。
 */
import { useState } from 'react';
import type { AnyObject, Kernel } from '@growth-partner/kernel';
import { useKernel } from '../lib/kernel-context';
import { objectTitle } from '../lib/format';
import {
  selectRelated, suggestIntegration, INTEGRATION_MAX,
  type IntegrationEnvelope, type IntegrationItem,
} from '../services/integration-assist';
import { isHypothetical, toHypothetical } from '../services/candidate-envelope';
import { formatContextReceipt } from '../services/context-budget';

const TYPE_LABEL: Record<string, string> = {
  action: '行动', goal: '目标', commitment: '承诺', question: '问题',
  note: '笔记', document: '资料', insight: '认识', reflection: '复盘',
};

export function IntegrationCandidatePanel({ focus }: { focus: AnyObject }) {
  const { kernel, gateway, modelLevel } = useKernel() as {
    kernel: Kernel; gateway: ReturnType<typeof useKernel>['gateway']; modelLevel: number;
  };
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [env, setEnv] = useState<IntegrationEnvelope | null>(null);
  const [related, setRelated] = useState<IntegrationItem[]>([]);
  const [note, setNote] = useState('');
  const [dismissed, setDismissed] = useState(false);
  const [showReceipt, setShowReceipt] = useState(false);

  if (modelLevel < 1) return null;
  const focusTitle = objectTitle(focus as unknown as Record<string, unknown>);

  async function request() {
    if (loading) return;
    setLoading(true); setNote(''); setEnv(null); setDismissed(false);
    const pool = kernel.queryContext({ status: 'active' });
    const picked = selectRelated(focus, pool);
    setRelated(picked);
    if (picked.length === 0) {
      setNote(`除它之外，没找到词面相关的其它记录（整组最多 ${INTEGRATION_MAX} 条），不硬凑。`);
      setLoading(false);
      return;
    }
    const r = await suggestIntegration({
      gateway, focus, related: picked, route: modelLevel === 1 ? 'local' : 'cloud',
    });
    setEnv(r.envelope);
    if (r.degraded) setNote(r.degradedReason ?? '这次没有整合成组');
    setLoading(false);
  }

  return (
    <div style={{ width: '100%' }}>
      <button
        type="button"
        onClick={() => { setOpen((v) => !v); if (!open && !env) void request(); }}
        className="gp-btn-ghost"
        style={{ minHeight: '24px', fontSize: 'var(--font-size-caption)', padding: '0 8px' }}
      >
        {loading ? '正在整合成组…' : open ? '收起相关整合' : '把相关记录整合成一组'}
      </button>

      {open && note && (
        <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', marginLeft: '8px' }}>{note}</span>
      )}

      {open && env && !dismissed && (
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
            <strong style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-ink)' }}>
              围绕「{focusTitle}」的一组记录（{env.payload.items.length + 1} 条）
            </strong>
          </span>

          <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-ink)', lineHeight: 1.6 }}>
            <span style={{ color: 'var(--color-text-muted)', marginRight: '4px' }}>可能的联系：</span>
            {isHypothetical(env.payload.connection) ? env.payload.connection : toHypothetical(env.payload.connection)}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
            <div style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-ink)' }}>
              <span style={{ color: 'var(--color-accent-strong, var(--color-text-muted))' }}>●</span> 焦点：{focusTitle}
            </div>
            {env.payload.items.map((it) => (
              <div key={it.id} style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-ink)', lineHeight: 1.55 }}>
                <span style={{ color: 'var(--color-text-muted)' }}>○ [{TYPE_LABEL[it.type] ?? it.type}] {it.title}</span>
                {it.note ? <div style={{ paddingLeft: '12px', color: 'var(--color-text-muted)' }}>？{it.note}</div> : null}
              </div>
            ))}
          </div>

          <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-text-disabled, var(--color-text-muted))' }}>
            {env.payload.orderReason}
          </span>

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

          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '2px' }}>
            <button type="button" className="gp-btn-secondary" onClick={() => setDismissed(true)}
              style={{ minHeight: '28px', fontSize: 'var(--font-size-caption)', padding: '0 10px' }}>
              整组忽略（不处理）
            </button>
          </div>
        </div>
      )}
      {open && dismissed && (
        <span style={{ fontSize: 'var(--font-size-micro)', color: 'var(--color-text-muted)', marginLeft: '8px' }}>
          已关闭本次这组候选（只作用于本次展开、不写入长期状态；同一焦点以后仍可能重新出现，长期抑制留 M4；{related.length + 1} 条记录本身都未改动）。
        </span>
      )}
    </div>
  );
}
