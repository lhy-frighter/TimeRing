import type { AppearanceSettings } from '../components/AppearancePanel';

// 旧主题切换时写入的默认色。清除内联覆盖，让纸墨色板随深浅模式切换。
const paperDefaults = ['#A83C2A', '#C9633F', '#E0845E'];
const astralDefaults = ['#0E726B', '#6FE3CE'];

export function loadSettings(): AppearanceSettings {
  let saved: Partial<AppearanceSettings> = {};
  let dark = false;
  try {
    dark = localStorage.getItem('gp:dark') === '1';
    const raw = localStorage.getItem('gp:appearance');
    if (raw) saved = JSON.parse(raw) ?? {};
  } catch { /* 旧记录损坏或无权读取时，仍可使用默认外观。 */ }

  const color = typeof saved.accentColor === 'string' ? saved.accentColor.toUpperCase() : '';
  const useDefault = paperDefaults.includes(color) ||
    (saved.theme === 'astral' && astralDefaults.includes(color));
  // App 会把结果写回原键。只保留当前有效的设置，不沿用已下线的主题和呼吸、光环参数。
  return {
    theme: 'ink-journal',
    accentColor: !useDefault && /^#[0-9A-F]{6}$/.test(color) ? color : '',
    dark: typeof saved.dark === 'boolean' ? saved.dark : dark,
    paperTexture: saved.paperTexture !== false,
    orbShape: saved.orbShape === 'blob' ? 'blob' : 'circle',
    reducedMotion: saved.reducedMotion === true,
  };
}
