/**
 * PersonalModelPanel — 成长页「关于自己的认识」版本链视图（P13）。
 *
 * 依据 docs/PERSONAL-MODEL-CONTRACT.md §3：
 * - 展示当前认识内容、适用范围、支持证据、反证/不确定性、当前版本与历史；
 * - 历史沿 previous_version_id 回溯，只读；
 * - 证据按活体现查（kernel.readContext），失效的如实标「已失效」而不是隐藏；
 * - 修改/拒绝走既有周复盘候选链（ConfirmWeeklyProposal.edited_content / DecideWeeklyProposal），
 *   这里只提供「去周复盘处理」的入口提示，不新建第二条写入路径。
 */
import { useMemo, useState } from 'react';
import { useKernel } from '../lib/kernel-context';
import { SectionHeader } from './Card';
import {
  buildPersonalModelChains,
  traceModelHistory,
  type PersonalModelEntry,
} from '@growth-partner/kernel';

const STATUS_LABEL: Record<PersonalModelEntry['model_status'], string> = {
  hypothesis: '待验证',
  accepted: '我已确认',
  challenged: '有反证',
  superseded: '已被新版本取代',
};

const cardStyle: React.CSSProperties = {
  padding: 'var(--spacing-sm) var(--spacing-md)',
  border: 'var(--stroke-thin) solid var(--color-rule)',
  borderRadius: 'var(--radius-card)',
  background: 'var(--color-paper)',
  display: 'flex',
  flexDirection: 'column',
  gap: '6px',
};

const mutedStyle: React.CSSProperties = {
  fontSize: 'var(--font-size-caption)',
  color: 'var(--color-text-muted)',
  margin: 0,
  lineHeight: 1.5,
};

export function PersonalModelPanel({ onOpenWeekly }: { onOpenWeekly: () => void }) {
  const { kernel } = useKernel();
  const models = kernel.queryContext({ type: 'model', status: 'active' });
  const chains = useMemo(() => buildPersonalModelChains(models), [models]);
  const [openHistory, setOpenHistory] = useState<Record<string, boolean>>({});

  if (chains.length === 0) return null;

  /** 证据活体现查：读不到 / 状态不是 active 都算失效，如实标注。 */
  function evidenceState(id: string): 'live' | 'stale' {
    const obj = kernel.readContext(id);
    if (!obj) return 'stale';
    const status = String((obj as unknown as Record<string, unknown>).status ?? '');
    return status === 'active' ? 'live' : 'stale';
  }

  return (
    <section className="gp-section" data-testid="gp-personal-models">
      <SectionHeader label="关于自己的认识" action={
        <button
          className="gp-btn-ghost"
          data-testid="gp-model-open-weekly"
          title="新的认识从周复盘产生；修改与拒绝也在那里完成"
          onClick={onOpenWeekly}
          style={{ padding: '0 8px', minHeight: '26px', fontSize: 'var(--font-size-caption)' }}
        >
          去周复盘更新
        </button>
      } />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
        {chains.map((chain) => {
          const cur = chain.current;
          const key = chain.dimension;
          const showing = openHistory[key] === true;
          const history = cur ? traceModelHistory(cur, chain.versions) : chain.versions;
          return (
            <div key={key} style={cardStyle} data-testid="gp-model-chain" data-dimension={key}>
              <div style={{ display: 'flex', gap: 'var(--spacing-sm)', alignItems: 'baseline', flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 'var(--font-size-body)' }}>{chain.dimension}</strong>
                <span style={mutedStyle} data-testid="gp-model-version">
                  {cur ? `v${cur.version} · ${STATUS_LABEL[cur.model_status]}` : '当前无有效版本（全部已被取代）'}
                </span>
              </div>
              {cur ? (
                <>
                  <p style={{ margin: 0, fontSize: 'var(--font-size-body)', lineHeight: 1.6 }} data-testid="gp-model-content">
                    {cur.content}
                  </p>
                  <p style={mutedStyle} data-testid="gp-model-scope">
                    适用范围：{cur.scope === null ? '通用（不限条件）' : cur.scope}
                  </p>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }} data-testid="gp-model-evidence">
                    <span style={mutedStyle}>支持证据 {cur.supporting_evidence_ids.length} 条</span>
                    {cur.supporting_evidence_ids.map((id) => {
                      const state = evidenceState(id);
                      return (
                        <span key={id} style={mutedStyle} data-evidence-id={id} data-evidence-state={state}>
                          · {id.slice(0, 8)} {state === 'live' ? '有效' : '已失效（撤销或擦除）'}
                        </span>
                      );
                    })}
                  </div>
                  <p style={mutedStyle} data-testid="gp-model-counter">
                    反证 / 不确定性：{cur.counter_evidence_ids.length === 0
                      ? '暂无记录的反对证据（不等于没有）'
                      : `${cur.counter_evidence_ids.length} 条`}
                  </p>
                </>
              ) : null}
              {history.length > 1 || !cur ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <button
                    className="gp-btn-ghost"
                    data-testid="gp-model-history-toggle"
                    onClick={() => setOpenHistory({ ...openHistory, [key]: !showing })}
                    style={{ padding: '0 8px', minHeight: '26px', fontSize: 'var(--font-size-caption)', alignSelf: 'flex-start' }}
                  >
                    {showing ? '收起历史' : `查看历史（${history.length} 个版本）`}
                  </button>
                  {showing ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }} data-testid="gp-model-history">
                      {history.map((v) => (
                        <div key={v.id} style={{ ...cardStyle, background: 'var(--color-accent-wash)' }} data-testid="gp-model-history-row" data-version={String(v.version)}>
                          <span style={mutedStyle}>
                            v{v.version} · {STATUS_LABEL[v.model_status]} · {v.created_at.slice(0, 10)}
                          </span>
                          <span style={{ fontSize: 'var(--font-size-body)', lineHeight: 1.5 }}>{v.content}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
