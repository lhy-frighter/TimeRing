/**
 * Mascot — 右下角圆球吉祥物（bloub 原版风格）
 *
 * - 纯墨色圆球 + 白色大眼睛
 * - 眼睛跟随鼠标、随机眨眼
 * - 呼吸浮动
 * - 点击打开对话面板
 */
import { Orb, type OrbShape } from './Orb';

export function Mascot({ shape = 'circle', onClick }: { shape?: OrbShape; onClick?: () => void }) {
  return (
    <div
      style={{
        position: 'fixed',
        right: 'var(--spacing-xl)',
        bottom: 'var(--spacing-xl)',
        zIndex: 'var(--z-mascot)',
      }}
      className="gp-float"
    >
      <Orb size={72} shape={shape} onClick={onClick} title="询问合伙人" />
    </div>
  );
}
