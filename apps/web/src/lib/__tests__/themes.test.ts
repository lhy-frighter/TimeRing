import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadSettings } from '../themes';

function withSettings(raw: string, dark = '0') {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => key === 'gp:appearance' ? raw : dark,
  });
  return loadSettings();
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('外观偏好兼容', () => {
  it('旧主题回到纸墨，保留深色、浮球、纸纹、减弱动态，丢弃过期设置', () => {
    const old = {
      theme: 'astral', dark: true, accentColor: '#6fe3ce',
      orbShape: 'blob', paperTexture: false, reducedMotion: true,
      ringIntensity: 'strong', breathIntensity: 'off',
    };
    const current = withSettings(JSON.stringify(old));
    expect(current).toEqual({
      theme: 'ink-journal', dark: true, accentColor: '',
      orbShape: 'blob', paperTexture: false, reducedMotion: true,
    });
    expect(withSettings(JSON.stringify(current))).toEqual(current);
  });

  it('旧版默认色交回当前主题，自选色保留', () => {
    expect(withSettings('{"dark":true,"accentColor":"#A83C2A"}').accentColor).toBe('');
    expect(withSettings('{"accentColor":"#5B7553"}').accentColor).toBe('#5B7553');
    expect(withSettings('{"theme":"ink-journal","accentColor":"#0E726B"}').accentColor).toBe('#0E726B');
  });

  it('损坏或不完整的记录仍保留上一版深浅选择', () => {
    expect(withSettings('{', '1')).toMatchObject({ dark: true, orbShape: 'circle' });
    expect(withSettings('{"dark":false}', '1').dark).toBe(false);
    expect(withSettings('{"orbShape":"other","dark":"false","reducedMotion":"false"}')).toMatchObject({
      dark: false, orbShape: 'circle', reducedMotion: false,
    });
  });
});
