/**
 * ReminderList — 此刻页"规则提醒"轻量列表（M2C·C2-c）。
 *
 * 纪律：
 * - 数据来自 kernel.getReminderFindings()（已套用稍后/关闭/复位/GC），每条包成候选信封；
 * - 一条一行、不弹窗、不打断、不占主屏强权重；拒绝不要理由；
 * - 处置：现在处理 / 稍后(24h，持久) / ···（本次忽略=仅内存、该任务不再提示、永久关闭）；
 * - suggestProposal 的规则（拆第一步、时间估算）走 runRuleProposals 进确认门，绝不自动建对象。
 */
import { useMemo, useState } from 'react';
import type { RuleFinding } from '@growth-partner/kernel';
import { useKernel } from '../lib/kernel-context';
import { wrapReminder } from '../services/reminders-ui';

const SEVERITY_DOT: Record<RuleFinding['severity'], string> = {
  info: 'var(--color-text-muted)',
  suggestion: 'var(--color-accent-strong)',
  warning: 'var(--color-kraft, var(--color-accent-strong))',
};

export function ReminderList() {
  const { kernel, version, commit } = useKernel();
  // 本次忽略：仅当前会话内存，重开后仍会出现（对应 dismiss-this，不落盘）
  const [dismissedThis, setDismissedThis] = useState<Set<string>>(new Set());
  const [openMenu, setOpenMenu] = useState<string | null>(null);

  const envelopes = useMemo(() => {
    const findings = kernel.getReminderFindings();
    return findings
      .filter((f) => !dismissedThis.has(keyOf(f)))
      .map((f) => wrapReminder(kernel, f));
    // version/commit 后内核数据变化即重算；dismissedThis 变化也重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kernel, version, dismissedThis]);

  if (envelopes.length === 0) return null;

  function keyOf(f: RuleFinding): string {
    return `${f.ruleId}:${f.relatedObjectIds[0] ?? ''}`;
  }
  function refresh() { commit(); }
  function dismissThis(f: RuleFinding) {
    setDismissedThis((prev) => new Set(prev).add(keyOf(f)));
  }
  function snooze(f: RuleFinding) {
    kernel.decideReminder(f.ruleId, f.relatedObjectIds[0] ?? null, 'snoozed');
    refresh();
  }
  function dismissObject(f: RuleFinding) {
    kernel.decideReminder(f.ruleId, f.relatedObjectIds[0] ?? null, 'dismiss-object');
    setOpenMenu(null);
    refresh();
  }
  function dismissForever(f: RuleFinding) {
    kernel.decideReminder(f.ruleId, f.relatedObjectIds[0] ?? null, 'dismiss-forever');
    setOpenMenu(null);
    refresh();
  }
  function propose(f: RuleFinding) {
    // 进入确认门（候选提案，需用户确认，不直接写入）
    kernel.runRuleProposals();
    dismissThis(f);
    refresh();
  }

  return (
    <div
      style={{
        display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)',
        marginBottom: 'var(--spacing-md)',
      }}
      aria-label="规则提醒"
    >
      {envelopes.map((env) => {
        const f = env.payload;
        const k = keyOf(f);
        const menuOpen = openMenu === k;
        return (
          <div
            key={env.id}
            style={{
              border: '1px solid var(--color-divider)',
              borderRadius: 'var(--radius-tag)',
              padding: 'var(--spacing-sm) var(--spacing-md)',
              background: 'var(--color-paper)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px' }}>
              <span
                aria-hidden
                style={{
                  flex: '0 0 auto', width: '7px', height: '7px', borderRadius: '50%',
                  marginTop: '7px', background: SEVERITY_DOT[f.severity],
                }}
              />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 'var(--font-size-body)', lineHeight: 1.55 }}>
                  {f.message}
                </div>
                {f.facts && f.facts.length > 0 && (
                  <div
                    style={{
                      marginTop: '2px', fontSize: 'var(--font-size-aux)',
                      color: 'var(--color-text-muted)',
                    }}
                  >
                    {f.facts.map((x) => `${x.label} ${x.value}`).join('　·　')}
                  </div>
                )}
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px', flexWrap: 'wrap' }}>
                  {f.suggestProposal ? (
                    <button className="gp-btn-primary" style={btnSm} onClick={() => propose(f)}>
                      生成候选，我来确认
                    </button>
                  ) : (
                    <button className="gp-btn-ghost" style={btnSm} onClick={() => dismissThis(f)}>
                      现在处理
                    </button>
                  )}
                  <button className="gp-btn-ghost" style={btnSm} onClick={() => snooze(f)}>
                    稍后（明天再提醒）
                  </button>
                  <div style={{ position: 'relative' }}>
                    <button
                      className="gp-btn-ghost" style={btnSm}
                      aria-haspopup="menu" aria-expanded={menuOpen}
                      onClick={() => setOpenMenu(menuOpen ? null : k)}
                    >
                      ···
                    </button>
                    {menuOpen && (
                      <div
                        role="menu"
                        style={{
                          position: 'absolute', left: 0, top: '100%', zIndex: 20,
                          marginTop: '4px', border: '1px solid var(--color-divider)',
                          borderRadius: 'var(--radius-tag)', background: 'var(--color-paper)',
                          padding: '4px', minWidth: '168px',
                        }}
                      >
                        <MenuBtn onClick={() => { dismissThis(f); setOpenMenu(null); }}>本次忽略</MenuBtn>
                        <MenuBtn onClick={() => dismissObject(f)}>该任务不再提示</MenuBtn>
                        <MenuBtn onClick={() => dismissForever(f)}>永久关闭</MenuBtn>
                      </div>
                    )}
                  </div>
                  <span
                    style={{
                      marginLeft: 'auto', fontSize: 'var(--font-size-aux)',
                      color: 'var(--color-text-muted)',
                    }}
                  >
                    本地规则
                  </span>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

const btnSm: React.CSSProperties = {
  minHeight: '28px',
  fontSize: 'var(--font-size-aux)',
  padding: '0 10px',
};

function MenuBtn({ children, onClick }: { children: React.ReactNode; onClick: () => void }) {
  return (
    <button
      role="menuitem"
      onClick={onClick}
      style={{
        display: 'block', width: '100%', textAlign: 'left',
        border: 'none', background: 'transparent', cursor: 'pointer',
        padding: '6px 8px', borderRadius: 'var(--radius-tag)',
        fontSize: 'var(--font-size-aux)', color: 'var(--color-ink)',
        fontFamily: 'var(--font-family-body)',
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--color-accent-soft)'; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
    >
      {children}
    </button>
  );
}
