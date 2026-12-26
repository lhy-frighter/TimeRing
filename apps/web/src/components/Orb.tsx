/**
 * Orb — bloub 风格圆球吉祥物（精确复刻）
 *
 * 还原 bloub.vercel.app 原版：
 * - 纯墨色实心圆球
 * - 两只高高瘦瘦的白色胶囊眼睛，左右眼向外倾斜
 * - 眼睛跟随鼠标，摆度加大
 * - 随机眨眼（纵向压扁）
 * - hover 放大
 * - 支持形状：circle / blob
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';

export type OrbShape = 'circle' | 'blob';

interface OrbProps {
  size?: number;
  shape?: OrbShape;
  onClick?: () => void;
  title?: string;
}

export function Orb({
  size = 64,
  shape = 'circle',
  onClick,
  title = '对话与思考',
}: OrbProps) {
  const gradient = useId();
  const [eyeOffset, setEyeOffset] = useState({ x: 0, y: 0 });
  const [hovered, setHovered] = useState(false);
  const [blinking, setBlinking] = useState(false);
  const [bounce, setBounce] = useState(false);
  const orbRef = useRef<HTMLSpanElement>(null);

  // 眼睛跟随鼠标 — 摆度加大
  useEffect(() => {
    function handleMouseMove(e: MouseEvent) {
      if (!orbRef.current) return;
      const rect = orbRef.current.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = e.clientX - cx;
      const dy = e.clientY - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const maxDist = 150;
      const maxOffset = 3.2; // viewBox 单位：两眼始终留在 r=42 的身体轮廓内
      const factor = Math.min(dist / maxDist, 1);
      setEyeOffset({
        x: (dx / (dist || 1)) * maxOffset * factor,
        y: (dy / (dist || 1)) * maxOffset * factor,
      });
    }
    window.addEventListener('mousemove', handleMouseMove);
    return () => window.removeEventListener('mousemove', handleMouseMove);
  }, []);

  // 随机眨眼
  useEffect(() => {
    let timeout: ReturnType<typeof setTimeout>;
    function blink() {
      setBlinking(true);
      setTimeout(() => setBlinking(false), 120);
      timeout = setTimeout(blink, 2000 + Math.random() * 4000);
    }
    timeout = setTimeout(blink, 1500);
    return () => clearTimeout(timeout);
  }, []);

  function handleClick() {
    setBounce(true);
    setTimeout(() => setBounce(false), 400);
    onClick?.();
  }

  // 眼睛固定在 100×100 viewBox 中，不能随实际像素尺寸改变坐标。
  const eyeY = 38;
  const eyeLeftX = 38;
  const eyeRightX = 62;
  const eyeRx = 6.2;
  const eyeRy = 13.5;

  // 根元素统一用 span：可点击（传入 onClick，如右下角吉祥物）时以 role=button + 键盘触发呈现；
  // 纯预览（如外观面板页签内的小图标）时 aria-hidden 且无交互，避免 <button> 嵌套 <button> 的非法 DOM。
  const interactive = Boolean(onClick);
  return (
    <span
      ref={orbRef}
      {...(interactive
        ? { role: 'button', tabIndex: 0, title, 'aria-label': title }
        : { 'aria-hidden': true })}
      onClick={interactive ? handleClick : undefined}
      onKeyDown={(e: KeyboardEvent) => {
        if (!interactive) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleClick(); }
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => { setHovered(false); setEyeOffset({ x: 0, y: 0 }); }}
      style={{
        display: 'inline-block',
        width: size,
        height: size,
        border: 'none',
        background: 'transparent',
        cursor: interactive ? 'pointer' : 'default',
        padding: 0,
        position: 'relative',
        transition: 'transform 300ms cubic-bezier(0.34, 1.56, 0.64, 1)',
        transform: bounce
          ? 'scale(0.88)'
          : hovered
            ? 'scale(1.08)'
            : 'scale(1)',
        flexShrink: 0,
      }}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 100 100"
        fill="none"
        style={{ display: 'block', overflow: 'visible' }}
      >
        {/* 3D 盘绕环·后半圈：在球体之后，较淡，制造"绕到背后"的透视。环半径约球半径1.67倍 */}
        <g className="gp-orb-ring" style={{ opacity: 'var(--orb-ring-opacity, 0)' }}>
          <g transform="rotate(-18 50 50)">
            <path d="M-20 50 A70 27 0 0 0 120 50" fill="none"
              stroke="var(--color-accent)" strokeWidth="1.8" opacity="0.5" />
          </g>
        </g>

        <defs>
          <radialGradient id={gradient} cx="32%" cy="21%" r="85%">
            <stop offset="0%" stopColor="color-mix(in srgb, var(--orb-color) 77%, white)" />
            <stop offset="55%" stopColor="var(--orb-color)" />
            <stop offset="100%" stopColor="color-mix(in srgb, var(--orb-color) 88%, black)" />
          </radialGradient>
        </defs>
        {/* 身体：颜色走 --orb-color（墨纸=墨色实心，星渊=强调色彗星） */}
        {shape === 'circle' ? (
          <circle cx="50" cy="50" r="42" fill={`url(#${gradient})`} />
        ) : (
          <path
            d="M50 8 C73 8 88 28 86 52 C84 76 68 92 50 92 C30 92 12 74 12 52 C12 28 27 8 50 8 Z"
            fill={`url(#${gradient})`}
          />
        )}

        {/* 左眼 — 竖直胶囊 */}
        <g className="gp-orb-eye" style={{
          transition: 'transform 150ms ease-out',
          transform: `translate(${eyeOffset.x}px, ${eyeOffset.y}px)`,
        }}>
          {blinking ? (
            <ellipse cx={eyeLeftX} cy={eyeY} rx={eyeRx * 1.1} ry={eyeRy * 0.12} fill="var(--orb-eye-color)" />
          ) : (
            <rect
              x={eyeLeftX - eyeRx}
              y={eyeY - eyeRy}
              width={eyeRx * 2}
              height={eyeRy * 2}
              rx={eyeRx}
              ry={eyeRx}
              fill="var(--orb-eye-color)"
            />
          )}
        </g>

        {/* 右眼 — 竖直胶囊 */}
        <g className="gp-orb-eye" style={{
          transition: 'transform 150ms ease-out',
          transform: `translate(${eyeOffset.x}px, ${eyeOffset.y}px)`,
        }}>
          {blinking ? (
            <ellipse cx={eyeRightX} cy={eyeY} rx={eyeRx * 1.1} ry={eyeRy * 0.12} fill="var(--orb-eye-color)" />
          ) : (
            <rect
              x={eyeRightX - eyeRx}
              y={eyeY - eyeRy}
              width={eyeRx * 2}
              height={eyeRy * 2}
              rx={eyeRx}
              ry={eyeRx}
              fill="var(--orb-eye-color)"
            />
          )}
        </g>

        {/* 3D 盘绕环·前半圈：压在球体前方，双层描边做出虚幻光晕 */}
        <g className="gp-orb-ring" style={{ opacity: 'var(--orb-ring-opacity, 0)' }}>
          <g transform="rotate(-18 50 50)">
            <path d="M-20 50 A70 27 0 0 1 120 50" fill="none" strokeLinecap="round"
              stroke="var(--color-accent)" strokeWidth="8" opacity="0.3"
              style={{ filter: 'blur(3px)' }} />
            <path d="M-20 50 A70 27 0 0 1 120 50" fill="none" strokeLinecap="round"
              stroke="var(--color-accent)" strokeWidth="2.1" opacity="1" />
          </g>
        </g>
      </svg>
    </span>
  );
}
