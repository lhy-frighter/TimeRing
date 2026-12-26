import type { ReactNode } from 'react';

interface CardProps {
  children: ReactNode;
  /** 情感区域允许倾斜抖动，操作区域保持规整 */
  emotional?: boolean;
  /** 虚线边框（提案条风格） */
  dashed?: boolean;
  /** 高亮卡片（kraft 底） */
  highlight?: boolean;
  /** 双线分格 */
  panel?: boolean;
  style?: React.CSSProperties;
  ariaLabel?: string;
  onClick?: () => void;
  /** 额外类名（如 gp-card-featured / gp-card-ledger），与基础类叠加而非互斥 */
  className?: string;
}

/**
 * 墨线卡片 — 线稿漫画风基础容器。
 * 操作区域（默认）：规整直线，不倾斜。
 * 情感区域（emotional）：允许 ±0.6° 倾斜与手绘感。
 */
export function Card({ children, emotional = false, dashed = false, highlight = false, panel = false, style, ariaLabel, onClick, className: extra }: CardProps) {
  const classes = ['gp-card'];
  if (emotional) classes.push('gp-card-emotional');
  if (highlight) classes.push('gp-card-highlight');
  if (panel) classes.push('gp-panel');
  if (dashed) classes.push('gp-card-dashed');
  if (extra) classes.push(extra);

  return (
    <section
      className={classes.join(' ')}
      aria-label={ariaLabel}
      onClick={onClick}
      style={{
        borderStyle: dashed ? 'dashed' : undefined,
        transform: emotional ? 'rotate(-0.6deg)' : undefined,
        cursor: onClick ? 'pointer' : undefined,
        ...style,
      }}
    >
      {children}
    </section>
  );
}

interface TagProps {
  children: ReactNode;
  variant?: 'default' | 'proposal' | 'insight' | 'experience' | 'reflection' | 'accent' | 'outline';
}

/** 状态标签 — kraft 底 + ink 文字，前置小圆点区分语义 */
export function Tag({ children, variant = 'default' }: TagProps) {
  if (variant === 'accent') {
    return <span className="gp-tag gp-tag-accent">{children}</span>;
  }
  if (variant === 'outline') {
    return <span className="gp-tag gp-tag-outline">{children}</span>;
  }

  const dotColors: Record<string, string> = {
    default: 'var(--color-ink)',
    proposal: 'var(--color-accent)',
    insight: 'var(--color-ink)',
    experience: 'var(--color-ink)',
    reflection: 'var(--color-text-muted)',
  };
  return (
    <span className="gp-tag">
      <span
        aria-hidden="true"
        style={{
          width: '6px',
          height: '6px',
          borderRadius: '50%',
          backgroundColor: dotColors[variant],
          display: 'inline-block',
          flexShrink: 0,
        }}
      />
      {children}
    </span>
  );
}

/** 板块编号 — 漫画格角标 ①②③ */
export function PanelNumber({ n }: { n: number }) {
  return (
    <span className="gp-panel-number" aria-hidden="true">
      {n}
    </span>
  );
}

/** 区段标题 — 编号 + 标签 + 可选右侧操作 */
export function SectionHeader({ n, label, action }: { n?: number; label: string; action?: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--spacing-md)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)' }}>
        {n != null && <PanelNumber n={n} />}
        <span style={{
          fontSize: 'var(--font-size-aux)',
          color: 'var(--color-text-muted)',
          fontWeight: 500,
          letterSpacing: 'var(--letter-spacing-wide)',
          textTransform: 'uppercase',
          fontFamily: 'var(--font-family-ui)',
        }}>
          {label}
        </span>
      </div>
      {action}
    </div>
  );
}

/** 来源标注 — 体验语义层硬约束：没有来源标注的 AI 输出不得展示。
 *  v2：source 必须来自对象的真实 source 字段，禁止调用方硬编码。 */
export type SourceKind = '用户记录' | 'AI 提案' | 'AI 提案·已确认' | 'AI 推断' | '系统生成' | '工具采集';

/** 内核 source 枚举 → 展示文案（ai-proposal 确认后仍如实标注） */
export const SOURCE_LABEL_MAP: Record<string, SourceKind> = {
  user: '用户记录',
  'ai-proposal': 'AI 提案·已确认',
  'ai-inference': 'AI 推断',
  system: '系统生成',
  tool: '工具采集',
};

export function SourceLabel({ type, source, time }: { type?: SourceKind; source?: string; time?: string }) {
  const resolved: SourceKind = type ?? (source ? SOURCE_LABEL_MAP[source] ?? '系统生成' : '用户记录');
  return (
    <span
      style={{
        fontSize: 'var(--font-size-aux)',
        color: resolved === '用户记录' ? 'var(--color-text-muted)' : 'var(--color-accent)',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 'var(--spacing-xs)',
        whiteSpace: 'nowrap',
      }}
    >
      <span
        style={{
          width: '4px',
          height: '4px',
          borderRadius: '50%',
          backgroundColor: resolved === '用户记录' ? 'var(--color-text-muted)' : 'var(--color-accent)',
        }}
      />
      {resolved}
      {time && <span>· {time}</span>}
    </span>
  );
}
