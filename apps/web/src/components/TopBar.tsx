import type { RefObject } from 'react';
import { IconPlus, IconMoon, IconSun } from './icons';
import { modLabel } from '../lib/keyboard';

interface TopBarProps {
  title: string;
  dark: boolean;
  appearanceOpen: boolean;
  appearanceButtonRef: RefObject<HTMLButtonElement>;
  onRecord: () => void;
  onOpenAppearance: () => void;
}

export function TopBar({ title, dark, appearanceOpen, appearanceButtonRef, onRecord, onOpenAppearance }: TopBarProps) {
  return (
    <header
      className="gp-topbar"
      style={{
        height: 'var(--layout-topbar-height)', display: 'flex', alignItems: 'center', gap: 'var(--spacing-md)',
        padding: '0 var(--spacing-lg)', flexShrink: 0, position: 'relative', zIndex: 'var(--z-nav)',
        borderBottom: 'var(--stroke-thin) solid color-mix(in srgb, var(--color-ink) 10%, transparent)', backgroundColor: 'var(--surface-veil)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 'var(--spacing-md)', minWidth: '100px' }}>
        <h1 style={{ fontSize: 'var(--font-size-page-title)', margin: 0, whiteSpace: 'nowrap', fontFamily: 'var(--font-family-display)', fontWeight: 400 }}>{title}</h1>
        <span className="gp-date-label" style={{ whiteSpace: 'nowrap' }}>{new Date().toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })}</span>
      </div>
      <div style={{ flex: 1 }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)' }}>
        <button
          ref={appearanceButtonRef}
          onClick={onOpenAppearance}
          aria-label="外观设置"
          aria-haspopup="dialog"
          aria-expanded={appearanceOpen}
          aria-controls="gp-appearance-popover"
          title="外观：主题、动态与浮球"
          className="gp-btn-secondary gp-icon-btn"
          style={{ padding: 'var(--spacing-sm)', minWidth: '36px', minHeight: '36px' }}
        >
          {dark ? <IconMoon size={17} /> : <IconSun size={17} />}
        </button>
        <button className="gp-btn-primary" aria-label="新建记录" onClick={onRecord} style={{ padding: '0 var(--spacing-md)', whiteSpace: 'nowrap' }}>
          <IconPlus size={15} /><span>记录</span><span className="gp-kbd">{modLabel()}+K</span>
        </button>
      </div>
    </header>
  );
}
