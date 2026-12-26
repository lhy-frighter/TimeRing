import { IconNow, IconGrowth, IconSeed, IconCollapse, IconBulb, IconExplore, IconArrowRight, IconSearch, IconCheck, IconGear, IconCalendar } from './icons';
import { StorageBadge } from './StorageBadge';

export type PageKey = 'now' | 'workspace' | 'growth' | 'knowledge' | 'knowledge-map' | 'confirmations' | 'scenes' | 'synthesis' | 'workbench' | 'evidence' | 'skills' | 'chat' | 'profile';

interface SidebarProps {
  current: PageKey;
  onNavigate: (page: PageKey) => void;
  onOpenAssistant?: () => void;
  onOpenSyllabus?: () => void;
  onOpenProfile: () => void;
  /** 唤起全局搜索（面板由 App 持有） */
  onOpenSearch?: () => void;
  /** 普通建议数量，只提示有无，完整清单以待确认页为准 */
  pendingCount?: number;
  collapsed: boolean;
  onToggleCollapse: () => void;
}

const navItems: { key: PageKey; label: string; icon: React.FC<{ size?: number }> }[] = [
  { key: 'now', label: '此刻', icon: IconNow },
  { key: 'workspace', label: '工作空间', icon: IconExplore },
  { key: 'knowledge', label: '知识', icon: IconBulb },
  { key: 'confirmations', label: '待确认', icon: IconCheck },
  { key: 'growth', label: '成长', icon: IconGrowth },
];
const workspacePages: PageKey[] = ['workspace', 'workbench', 'scenes', 'synthesis'];
const growthPages: PageKey[] = ['growth', 'evidence'];
const knowledgePages: PageKey[] = ['knowledge', 'knowledge-map'];

function Logo() {
  return <img src="./timering.svg" width="32" height="32" alt="" draggable={false} />;
}

export function Sidebar({ current, onNavigate, onOpenSyllabus, onOpenProfile, onOpenSearch, pendingCount, collapsed, onToggleCollapse }: SidebarProps) {
  const workspaceOpen = workspacePages.includes(current);
  const hasPending = typeof pendingCount === 'number' && pendingCount > 0;
  return (
    <aside className="gp-sidebar" style={{ width: collapsed ? 'var(--layout-sidebar-collapsed)' : 'var(--layout-sidebar-expanded)', backgroundColor: 'var(--sidebar-bg)', borderRight: 'var(--stroke-thin) solid var(--sidebar-border)', display: 'flex', flexDirection: 'column', transition: 'width var(--time-nav) var(--ease-decelerate)', flexShrink: 0, position: 'relative', zIndex: 'var(--z-nav)' }}>
      <div className="gp-sidebar-brand" style={{ padding: collapsed ? 'var(--spacing-md) 0' : 'var(--spacing-md) var(--spacing-lg)', display: 'flex', alignItems: 'center', justifyContent: collapsed ? 'center' : 'space-between', borderBottom: 'var(--stroke-thin) solid var(--sidebar-border)', minHeight: '60px' }}>
        {!collapsed ? <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)' }}><Logo /><div style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.2 }}><span style={{ fontFamily: 'var(--font-family-display)', fontSize: 'var(--font-size-section-title)', fontWeight: 400, color: 'var(--color-ink)' }}>成长合伙人</span><span className="gp-date-label">TimeRing</span></div></div> : <Logo />}
        {!collapsed && <button onClick={onToggleCollapse} aria-label="折叠侧栏" aria-expanded="true" title="折叠侧栏" className="gp-btn-ghost" style={{ padding: '4px', minWidth: '28px', minHeight: '28px' }}><IconCollapse size={16} /></button>}
      </div>
      {collapsed && <button onClick={onToggleCollapse} aria-label="展开侧栏" aria-expanded="false" title="展开侧栏" className="gp-btn-ghost" style={{ padding: '4px', margin: 'var(--spacing-xs) auto', minWidth: '28px', minHeight: '28px' }}><IconCollapse size={16} /></button>}
      <nav className="gp-sidebar-nav" aria-label="主导航" style={{ flex: 1, padding: collapsed ? 'var(--spacing-sm) var(--spacing-xs)' : 'var(--spacing-md) var(--spacing-sm)', display: 'flex', flexDirection: 'column', gap: '4px' }}>
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = item.key === 'workspace' ? workspaceOpen : item.key === 'growth' ? growthPages.includes(current) : item.key === 'knowledge' ? knowledgePages.includes(current) : current === item.key;
          return <div key={item.key} className="gp-nav-group">
            <button onClick={() => onNavigate(item.key)} data-page={item.key} aria-label={item.key === 'confirmations' && hasPending ? '待确认，有待处理建议' : item.label} className={active ? 'gp-nav-item gp-nav-item--active' : 'gp-nav-item'} style={{ justifyContent: collapsed ? 'center' : 'flex-start' }} aria-current={active ? 'page' : undefined} aria-expanded={item.key === 'workspace' ? workspaceOpen : undefined} title={collapsed ? item.label : undefined}><Icon size={17} />{!collapsed && <span>{item.label}</span>}{item.key === 'confirmations' && hasPending && <span className="gp-nav-badge gp-pending-dot" title="有待确认的建议" aria-hidden="true"></span>}</button>
            {item.key === 'workspace' && workspaceOpen && !collapsed && <div className="gp-sidebar-children" aria-label="工作空间内页"><button data-page="workbench" onClick={() => onNavigate('workbench')} className={current === 'workbench' ? 'is-current' : ''}>临时工作台</button><button data-page="scenes" onClick={() => onNavigate('scenes')} className={current === 'scenes' ? 'is-current' : ''}>长期场景</button><button data-page="synthesis" onClick={() => onNavigate('synthesis')} className={current === 'synthesis' ? 'is-current' : ''}>跨场景汇总</button></div>}
            {item.key === 'growth' && growthPages.includes(current) && !collapsed && <div className="gp-sidebar-children"><button data-page="evidence" onClick={() => onNavigate('evidence')} className={current === 'evidence' ? 'is-current' : ''}>能力证据</button></div>}
            {item.key === 'knowledge' && knowledgePages.includes(current) && !collapsed && <div className="gp-sidebar-children"><button data-page="knowledge" onClick={() => onNavigate('knowledge')} className={current === 'knowledge' ? 'is-current' : ''}>知识工作台</button><button data-page="knowledge-map" onClick={() => onNavigate('knowledge-map')} className={current === 'knowledge-map' ? 'is-current' : ''}>知识地图</button></div>}
          </div>;
        })}
        <div className="gp-sidebar-tools" aria-label="资料工具">
          {onOpenSearch && <button id="gp-sidebar-search" type="button" className="gp-nav-item gp-sidebar-tool" onClick={onOpenSearch} title={collapsed ? '搜索全部内容' : undefined} style={{ justifyContent: collapsed ? 'center' : 'flex-start' }}><IconSearch size={16} />{!collapsed && <span>搜索</span>}</button>}
          <button id="gp-sidebar-syllabus" type="button" className="gp-nav-item gp-sidebar-tool" onClick={onOpenSyllabus} aria-label="安排表" aria-haspopup="dialog" title={collapsed ? '安排表' : undefined} style={{ justifyContent: collapsed ? 'center' : 'flex-start' }}><IconCalendar size={16} />{!collapsed && <span>安排表</span>}</button>
          {/* 能力（外部 Skill 接入与版本治理）：P11 页面在导航收起后曾失去入口，
              这里保留一个稳定入口，改用能力页而不必回到旧九项导航。*/}
          <button id="gp-sidebar-skills" type="button" className="gp-nav-item gp-sidebar-tool" data-page="skills" onClick={() => onNavigate('skills')} aria-current={current === 'skills' ? 'page' : undefined} title={collapsed ? '能力' : undefined} style={{ justifyContent: collapsed ? 'center' : 'flex-start' }}><IconGear size={16} />{!collapsed && <span>能力</span>}</button>
        </div>
        <button className="gp-nav-item gp-sidebar-mobile-profile" onClick={onOpenProfile} aria-label="我的" aria-current={current === 'profile' ? 'page' : undefined}><IconSeed size={17} /><span>我的</span></button>
      </nav>
      {!collapsed && <button className="gp-sidebar-profile" onClick={onOpenProfile} aria-label="我的" aria-current={current === 'profile' ? 'page' : undefined}><IconSeed size={15} /><span>我的</span><StorageBadge compact /><IconArrowRight size={13} /></button>}
      {collapsed && <button className="gp-btn-ghost gp-sidebar-profile-collapsed" onClick={onOpenProfile} aria-label="我的"><IconSeed size={16} /></button>}
    </aside>
  );
}
