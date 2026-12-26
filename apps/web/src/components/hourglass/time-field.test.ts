import { describe, expect, it } from 'vitest';
import { cloudPose } from './cloud-pose';
import { makeGrain, vesselPoint } from './time-vessel';

describe('时间场', () => {
  it('沙漏翻正后同一颗粒留在同一侧，不在循环接缝消失或跳回', () => {
    const before = makeGrain(), after = makeGrain();
    for (const inverted of [false, true]) {
      for (const q of [.12, .42, .50, .78, .96]) {
        for (const u of [.02, .4, .98]) {
          vesselPoint(before, u, .2, q, .5, 21.4, 0, 1, 1.5, inverted);
          vesselPoint(after, u, .2, q, .5, 21.4, 1, 0, 1.5, !inverted);
          expect(after.x).toBeCloseTo(before.x);
          expect(after.y).toBeCloseTo(before.y);
          expect(after.z).toBeCloseTo(before.z);
          expect(after.alpha).toBeGreaterThan(0);
        }
      }
    }
  });

  it('落流从瓶颈连续到达逐渐升高的沉积面', () => {
    const stream = makeGrain(), peak = makeGrain();
    let lastPeak = -Infinity;
    for (const fill of [.95, .72, .36, .05]) {
      vesselPoint(peak, fill, .1, .55, 0, 0, fill, 0, 1);
      expect(peak.y).toBeGreaterThan(lastPeak);
      lastPeak = peak.y;
      let lastY = Infinity;
      for (let i = 0; i < 100; i++) {
        vesselPoint(stream, i / 100, .1, .88, 0, 0, fill, 0, 1);
        if (!i) expect(stream.y).toBeGreaterThanOrEqual(0);
        expect(stream.y).toBeLessThan(lastY);
        expect(stream.alpha).toBeGreaterThan(0);
        lastY = stream.y;
      }
      expect(lastY).toBeLessThanOrEqual(peak.y);
    }
  });

  it('工作空间和子页在窄窗与桌面均跨过中轴，两侧都有可见粒子', () => {
    const grain = makeGrain();
    for (const form of ['workspace', 'workbench', 'scenes', 'synthesis', 'growth'] as const) {
      for (const aspect of [.54, 1.46]) {
        let left = 0, right = 0;
        for (let i = 1; i <= 512; i++) {
          cloudPose(grain, form, i / 513, i * .618 % 1, i * .337 % 1, 0, 3, aspect);
          const x = grain.x / (2.72 * aspect);
          const y = grain.y / 2.72;
          if (grain.alpha < .25 || Math.abs(y) > 1 || Math.abs(x) > 1) continue;
          if (x < -.22) left++;
          if (x > .22) right++;
        }
        expect(Math.min(left, right)).toBeGreaterThan(48);
      }
    }
  });
});
