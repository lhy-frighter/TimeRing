/**
 * AstralArt — 星渊主题专属空状态插画（内联 SVG，非位图）
 *
 * 设计依据（已装设计 skill）：
 * - 只用 currentColor + var(--color-accent)，随主题与全局强调色自动换色，不硬编码；
 * - 与线稿图标同一套 round 端点语言，保持一套视觉体系（不引入第二套画风）；
 * - 签名语言＝轨道环 / 彗星核 / 四角星，呼应「环星·呼吸」主题，但克制、不喧宾；
 * - 仅在 [data-theme='astral'] 下由 CSS 显示（.gp-illus-astral），墨纸主题仍用原手绘 PNG。
 * 可访问性：纯装饰，aria-hidden，由相邻文字承载含义。
 */

import type { CSSProperties } from 'react';

interface ArtProps {
  size?: number;
  className?: string;
  style?: CSSProperties;
}

/** 四角星（sparkle），c 为中心、r 为半径 */
function Sparkle({ c, r, fill = 'currentColor', opacity = 0.5 }: { c: [number, number]; r: number; fill?: string; opacity?: number }) {
  const [x, y] = c;
  const k = 0.28 * r;
  return (
    <path
      d={`M${x} ${y - r} L${x + k} ${y - k} L${x + r} ${y} L${x + k} ${y + k} L${x} ${y + r} L${x - k} ${y + k} L${x - r} ${y} L${x - k} ${y - k} Z`}
      fill={fill}
      opacity={opacity}
    />
  );
}

/** 对话与思考空状态：思绪轨道（彗星核 + 倾斜轨道 + 卫星 + 星点） */
export function AstralThinking({ size = 72, className, style }: ArtProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 120 120" fill="none" aria-hidden="true"
      className={`gp-illus-astral ${className ?? ''}`} style={style}>
      <g transform="rotate(-18 60 60)">
        <ellipse cx="60" cy="60" rx="40" ry="16" stroke="currentColor" strokeWidth="1.6" strokeDasharray="4 4" opacity="0.4" />
        <circle cx="100" cy="60" r="3.2" fill="var(--color-accent)" />
      </g>
      <circle cx="60" cy="60" r="14" stroke="var(--color-accent)" strokeWidth="2" />
      <circle cx="60" cy="60" r="6" fill="var(--color-accent)" opacity="0.22" />
      <Sparkle c={[32, 34]} r={5} opacity={0.45} />
      <Sparkle c={[92, 90]} r={3.6} fill="var(--color-accent)" opacity={0.85} />
    </svg>
  );
}

/** 成长页·路径空状态：一条蜿蜒星径，通向带环行星 */
export function AstralPath({ size = 180, className, style }: ArtProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 160 160" fill="none" aria-hidden="true"
      className={`gp-illus-astral ${className ?? ''}`} style={style}>
      <path
        d="M28 134 C46 100, 70 112, 84 82 C96 56, 118 46, 130 30"
        stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeDasharray="2 6" opacity="0.55"
      />
      <circle cx="28" cy="134" r="3.5" fill="currentColor" opacity="0.7" />
      <Sparkle c={[58, 104]} r={3} opacity={0.4} />
      <Sparkle c={[96, 66]} r={3} fill="var(--color-accent)" opacity={0.7} />
      <g transform="rotate(-20 130 30)">
        <ellipse cx="130" cy="30" rx="17" ry="6" stroke="var(--color-accent)" strokeWidth="1.3" opacity="0.7" />
      </g>
      <circle cx="130" cy="30" r="11" stroke="var(--color-accent)" strokeWidth="2" />
      <circle cx="130" cy="30" r="4" fill="var(--color-accent)" opacity="0.3" />
    </svg>
  );
}

/** 成长页·记录空状态：一张玻璃知识卡 + 右上角带环小星 */
export function AstralNotebook({ size = 180, className, style }: ArtProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 160 160" fill="none" aria-hidden="true"
      className={`gp-illus-astral ${className ?? ''}`} style={style}>
      <rect x="44" y="34" width="76" height="96" rx="10" stroke="currentColor" strokeWidth="1.8" opacity="0.8" />
      <g stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" opacity="0.35">
        <path d="M58 60 H106" />
        <path d="M58 78 H106" />
        <path d="M58 96 H92" />
        <path d="M58 114 H100" />
      </g>
      <g transform="rotate(-20 118 40)">
        <ellipse cx="118" cy="40" rx="13" ry="5" stroke="var(--color-accent)" strokeWidth="1.2" opacity="0.6" />
      </g>
      <circle cx="118" cy="40" r="8" stroke="var(--color-accent)" strokeWidth="1.8" />
      <Sparkle c={[118, 40]} r={2.6} fill="var(--color-accent)" opacity={0.9} />
    </svg>
  );
}
