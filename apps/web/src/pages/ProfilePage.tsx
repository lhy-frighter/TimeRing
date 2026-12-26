/**
 * ProfilePage — 我的：认识与证据 / 模型与数据。
 *
 * 这里只组织真实业务面板：认识链由 PersonalModelPanel 渲染，模型连接与
 * 数据管理直接复用 AppearancePanel 中既有实现，不复制状态机或持久化逻辑。
 */
import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { buildPersonalModelChains } from '@growth-partner/kernel';
import { DataSettings, ModelSettings } from '../components/AppearancePanel';
import { ArchiveLocationSection } from '../components/ArchiveLocationSection';
import { BackupRestorePanel } from '../components/BackupRestorePanel';
import { ConnectionsOverview } from '../components/ConnectionsOverview';
import { McpSharingPanel } from '../components/McpSharingPanel';
import { PersonalModelPanel } from '../components/PersonalModelPanel';
import { ProfileInsightsPanel } from '../components/ProfileInsightsPanel';
import { useKernel } from '../lib/kernel-context';

export type ProfileView = 'knowledge' | 'model-data';
export type ProfileNavigationTarget = 'chat' | 'scenes' | 'now';

export interface ProfilePageProps {
  /** 打开现有周复盘；与成长页共用同一个复盘弹层。 */
  onOpenWeekly: () => void;
  /** 空态的主行动：回到对话，从真实交流开始形成认识。 */
  onNavigate: (target: ProfileNavigationTarget) => void;
  /** 可供侧栏深链指定初始视图；后续变化也会同步到页内。 */
  initialView?: ProfileView;
}

const pageStyle: CSSProperties = {
  width: '100%',
  maxWidth: 980,
  margin: '0 auto',
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-section)',
  position: 'relative',
  zIndex: 1,
  padding: 'var(--spacing-xl)',
  border: 'var(--stroke-thin) solid var(--color-rule)',
  borderRadius: 'var(--radius-card)',
  background: 'var(--color-paper)',
};

const introStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-sm)',
  maxWidth: '68ch',
};

const titleStyle: CSSProperties = {
  margin: 0,
  fontFamily: 'var(--font-family-display)',
  fontSize: 'var(--font-size-page-title)',
  fontWeight: 500,
  lineHeight: 1.25,
  color: 'var(--color-ink)',
};

const bodyStyle: CSSProperties = {
  margin: 0,
  color: 'var(--color-text-muted)',
  fontSize: 'var(--font-size-body)',
  lineHeight: 1.8,
};

const tabStyle: CSSProperties = {
  minHeight: 40,
  padding: '8px 16px',
  border: '1px solid var(--color-divider)',
  borderRadius: 'var(--radius-button)',
  background: 'transparent',
  color: 'var(--color-text-muted)',
  font: 'inherit',
  fontSize: 'var(--font-size-aux)',
  cursor: 'pointer',
};

const activeTabStyle: CSSProperties = {
  ...tabStyle,
  borderColor: 'var(--color-accent)',
  background: 'color-mix(in srgb, var(--color-kraft) 40%, transparent)',
  color: 'var(--color-ink)',
};

const viewStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-lg)',
};

const sectionStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--spacing-md)',
  minWidth: 0,
};

const sectionTitleStyle: CSSProperties = {
  margin: 0,
  color: 'var(--color-ink)',
  fontSize: 'var(--font-size-section-title)',
  fontWeight: 500,
};

export function ProfilePage({ onOpenWeekly, onNavigate, initialView = 'knowledge' }: ProfilePageProps) {
  const { kernel, version } = useKernel();
  const [view, setView] = useState<ProfileView>(initialView);

  useEffect(() => {
    setView(initialView);
  }, [initialView]);

  const models = useMemo(
    () => kernel.queryContext({ type: 'model', status: 'active' }),
    [kernel, version],
  );
  const hasKnowledge = useMemo(() => buildPersonalModelChains(models).length > 0, [models]);

  return (
    <div id="gp-profile" data-testid="gp-profile-page" className="gp-page-enter" style={pageStyle}>
      <header style={introStyle}>
        <h1 style={titleStyle}>我的空间</h1>
      </header>

      <div
        role="tablist"
        aria-label="我的页面视图"
        data-testid="gp-profile-tabs"
        onKeyDown={(event) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const nextView: ProfileView = event.key === 'Home'
            ? 'knowledge'
            : event.key === 'End'
              ? 'model-data'
              : view === 'knowledge' ? 'model-data' : 'knowledge';
          setView(nextView);
          document.getElementById(`gp-profile-tab-${nextView}`)?.focus();
        }}
        style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--spacing-sm)' }}
      >
        <button
          type="button"
          role="tab"
          id="gp-profile-tab-knowledge"
          data-testid="gp-profile-tab-knowledge"
          aria-selected={view === 'knowledge'}
          aria-controls="gp-profile-view-knowledge"
          tabIndex={view === 'knowledge' ? 0 : -1}
          onClick={() => setView('knowledge')}
          style={view === 'knowledge' ? activeTabStyle : tabStyle}
        >
          认识与证据
        </button>
        <button
          type="button"
          role="tab"
          id="gp-profile-tab-model-data"
          data-testid="gp-profile-tab-model-data"
          aria-selected={view === 'model-data'}
          aria-controls="gp-profile-view-model-data"
          tabIndex={view === 'model-data' ? 0 : -1}
          onClick={() => setView('model-data')}
          style={view === 'model-data' ? activeTabStyle : tabStyle}
        >
          模型与数据
        </button>
      </div>

      {view === 'knowledge' ? (
        <div
          role="tabpanel"
          id="gp-profile-view-knowledge"
          aria-labelledby="gp-profile-tab-knowledge"
          data-testid="gp-profile-view-knowledge"
          style={viewStyle}
        >

          <ProfileInsightsPanel onOpenWeekly={onOpenWeekly} onOpenScenes={() => onNavigate('scenes')} />

          {hasKnowledge ? (
            <PersonalModelPanel onOpenWeekly={onOpenWeekly} />
          ) : (
            <section
              data-testid="gp-profile-knowledge-empty"
              style={{
                ...sectionStyle,
                alignItems: 'flex-start',
                padding: 'var(--spacing-xl)',
                border: '1px solid var(--color-divider)',
                borderRadius: 'var(--radius-card)',
                background: 'var(--surface-card)',
                boxShadow: 'inset 0 1px 0 var(--card-edge-highlight)',
              }}
            >
              <h2 style={sectionTitleStyle}>还没有形成认识</h2>
              <p style={{ ...bodyStyle, maxWidth: '58ch' }}>
                你可以从一次对话开始。
              </p>
              <button
                type="button"
                className="gp-btn gp-btn-primary"
                data-testid="gp-profile-go-chat"
                onClick={() => onNavigate('chat')}
              >
                去对话聊聊
              </button>
            </section>
          )}
        </div>
      ) : (
        <div
          role="tabpanel"
          id="gp-profile-view-model-data"
          aria-labelledby="gp-profile-tab-model-data"
          data-testid="gp-profile-view-model-data"
          style={{ ...viewStyle, gap: 'var(--spacing-section)' }}
        >

          <section aria-labelledby="gp-profile-ai-title" data-testid="gp-profile-ai-connections" style={sectionStyle}>
            <h2 id="gp-profile-ai-title" style={sectionTitleStyle}>AI 连接</h2>
            <McpSharingPanel onGoSchedule={() => onNavigate('now')} />
          </section>

          <section aria-labelledby="gp-profile-model-title" data-testid="gp-profile-model-settings" style={sectionStyle}>
              <h2 id="gp-profile-model-title" style={sectionTitleStyle}>连接与模型</h2>
            <ConnectionsOverview />
            <ModelSettings />
          </section>

          <section aria-labelledby="gp-profile-data-title" data-testid="gp-profile-data-settings" style={sectionStyle}>
              <h2 id="gp-profile-data-title" style={sectionTitleStyle}>数据与隐私</h2>
            <DataSettings />
          </section>

          <section aria-labelledby="gp-profile-archive-title" data-testid="gp-profile-archive" style={sectionStyle}>
              <h2 id="gp-profile-archive-title" style={sectionTitleStyle}>档案位置</h2>
            <ArchiveLocationSection />
          </section>

          <section aria-labelledby="gp-profile-backup-title" data-testid="gp-profile-backup" style={sectionStyle}>
            <h2 id="gp-profile-backup-title" style={sectionTitleStyle}>备份与恢复</h2>
            <BackupRestorePanel />
          </section>
        </div>
      )}
    </div>
  );
}
