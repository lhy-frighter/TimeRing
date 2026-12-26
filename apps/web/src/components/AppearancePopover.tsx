/** 顶栏外观设置。偏好由 App 统一保存。 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { AppearanceSettings } from './AppearancePanel';
import { IconMoon, IconSun } from './icons';
import { Orb } from './Orb';
import '../styles/appearance.css';

export interface AppearancePopoverProps {
  open: boolean;
  settings: AppearanceSettings;
  onChange: (patch: Partial<AppearanceSettings>) => void;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
}

const modes = [
  { value: 'light', label: '浅色', Icon: IconSun },
  { value: 'dark', label: '深色', Icon: IconMoon },
] as const;

const shapes = [
  { value: 'circle', label: '圆团' },
  { value: 'blob', label: '软糖' },
] as const;

export function AppearancePopover({ open, settings, onChange, onClose, triggerRef }: AppearancePopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [anchor, setAnchor] = useState({ top: 60, left: 12, width: 300 });
  const reduced = settings.reducedMotion === true;

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('reduce-motion', reduced);
    return () => root.classList.remove('reduce-motion');
  }, [reduced]);

  useLayoutEffect(() => {
    if (!open) return;
    const updateAnchor = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      const width = Math.min(300, window.innerWidth - 24);
      const top = Math.min((rect?.bottom ?? 52) + 8, Math.max(12, window.innerHeight - 80));
      const desiredLeft = (rect?.right ?? window.innerWidth - 12) - width;
      const left = window.innerWidth <= 480
        ? (window.innerWidth - width) / 2
        : Math.max(12, Math.min(desiredLeft, window.innerWidth - width - 12));
      setAnchor({ top, left, width });
    };
    updateAnchor();
    window.addEventListener('resize', updateAnchor);
    return () => window.removeEventListener('resize', updateAnchor);
  }, [open, triggerRef]);

  useEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    closeRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    // 点击或 Tab 移到别处时，焦点应该留在用户刚选的控件上。
    let restoreFocus = true;
    const dismissOutside = ({ target }: Event) => {
      if (!(target instanceof Node) || panelRef.current?.contains(target) || trigger?.contains(target)) return;
      restoreFocus = false;
      onCloseRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
      if (restoreFocus) trigger?.focus({ preventScroll: true });
    };
  }, [open, triggerRef]);

  if (!open) return null;

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="false"
      aria-labelledby="gp-appearance-popover-title"
      id="gp-appearance-popover"
      data-testid="gp-appearance-popover"
      className="gp-appearance gp-panel-enter"
      style={{ ...anchor, maxHeight: `calc(100dvh - ${anchor.top + 12}px)` }}
    >
      <header>
        <h2 id="gp-appearance-popover-title">外观</h2>
        <button
          ref={closeRef}
          type="button"
          className="gp-appearance-close"
          data-testid="gp-appearance-close"
          aria-label="关闭外观设置"
          onClick={onClose}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      </header>

      <section aria-labelledby="gp-appearance-theme-label">
        <h3 id="gp-appearance-theme-label">主题</h3>
        <div className="gp-appearance-options">
          {modes.map(({ value, label, Icon }) => (
            <button
              key={value}
              type="button"
              data-testid={`gp-appearance-mode-${value}`}
              aria-pressed={settings.dark === (value === 'dark')}
              onClick={() => onChange({ dark: value === 'dark' })}
            >
              <Icon size={16} />
              {label}
            </button>
          ))}
        </div>
      </section>

      <section aria-labelledby="gp-appearance-orb-label">
        <h3 id="gp-appearance-orb-label">助手浮球</h3>
        <div className="gp-appearance-options">
          {shapes.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              data-testid={`gp-appearance-orb-${value}`}
              aria-pressed={settings.orbShape === value}
              onClick={() => onChange({ orbShape: value })}
            >
              <Orb size={24} shape={value} />
              {label}
            </button>
          ))}
        </div>
      </section>

      <button
        type="button"
        role="switch"
        aria-checked={reduced}
        className="gp-appearance-motion"
        data-testid="gp-appearance-reduced-motion"
        onClick={() => onChange({ reducedMotion: !reduced })}
      >
        减弱动态
        <span aria-hidden="true" />
      </button>
    </div>
  );
}
