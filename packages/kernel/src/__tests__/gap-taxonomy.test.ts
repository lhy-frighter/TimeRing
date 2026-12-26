/**
 * 知行校准回路（0007）测试——差距分类器与 completeAction 校准参数。
 * 红线：分类器永远无分数；校准全部可选（跳过 = 这次不解释）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Kernel } from '../kernel';
import { JsonFileStorage } from '../storage/json-file-storage';
import {
  GAP_REASONS,
  NEXT_RESOLUTIONS,
  getGapLabel,
  getGapResponse,
  getNextResolutionLabel,
  isValidGapReason,
  isValidNextResolution,
} from '../services';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

let dataDir: string;
let kernel: Kernel;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'gp-gap-'));
  kernel = new Kernel({ storage: new JsonFileStorage(dataDir) });
});

afterEach(() => {
  kernel.flush();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('gap taxonomy', () => {
  it('exposes ten gap reasons with labels and responses, no scoring fields', () => {
    expect(GAP_REASONS).toHaveLength(10);
    const ids = GAP_REASONS.map((r) => r.id);
    expect(new Set(ids).size).toBe(10);
    for (const r of GAP_REASONS) {
      expect(r.label.length).toBeGreaterThan(0);
      expect(r.response.length).toBeGreaterThan(0);
      // 红线：分类器不携带任何分数字段
      expect(Object.keys(r).sort()).toEqual(['id', 'label', 'response']);
    }
  });

  it('exposes six next resolutions including pause and release as legal exits', () => {
    expect(NEXT_RESOLUTIONS.map((r) => r.id)).toEqual([
      'continue',
      'adjust-method',
      'revise-goal',
      'revise-understanding',
      'pause',
      'release',
    ]);
  });

  it('resolves labels and responses, null for empty', () => {
    expect(getGapLabel('structural-constraint')).toBe('现实结构在挡路');
    expect(getGapResponse('structural-constraint')).toContain('不');
    expect(getNextResolutionLabel('release')).toBe('放下');
    expect(getGapLabel(null)).toBeNull();
    expect(getGapLabel('nope')).toBeNull();
    expect(isValidGapReason('knowledge-gap')).toBe(true);
    expect(isValidGapReason('nope')).toBe(false);
    expect(isValidNextResolution('pause')).toBe(true);
    expect(isValidNextResolution('nope')).toBe(false);
  });
});

describe('completeAction with calibration', () => {
  function makeActiveAction(): string {
    const obj = kernel.recordObject({
      type: 'action',
      title: '去图书馆写下提纲第一段',
      action_status: 'in-progress',
    });
    return obj.id;
  }

  it('writes gap_reason and next_resolution when provided', () => {
    const id = makeActiveAction();
    const done = kernel.completeAction(id, '没去成，周内在宿舍写', {
      gap_reason: 'body-mind-resistance',
      next_resolution: 'adjust-method',
    }) as Record<string, unknown>;
    expect(done.action_status).toBe('done');
    expect(done.gap_reason).toBe('body-mind-resistance');
    expect(done.next_resolution).toBe('adjust-method');
  });

  it('keeps calibration unset when skipped (不被分析权)', () => {
    const id = makeActiveAction();
    const done = kernel.completeAction(id, '完成了') as Record<string, unknown>;
    expect(done.action_status).toBe('done');
    // 与 result_note 同一约定：未提供即缺省（undefined），UI 按 nullish 处理
    expect(done.gap_reason ?? null).toBeNull();
    expect(done.next_resolution ?? null).toBeNull();
  });

  it('rejects unknown gap reasons and resolutions', () => {
    const id = makeActiveAction();
    expect(() =>
      kernel.completeAction(id, undefined, { gap_reason: 'laziness' }),
    ).toThrow(/未知的差距类型/);
    expect(() =>
      kernel.completeAction(id, undefined, { next_resolution: 'score-42' }),
    ).toThrow(/未知的校准出口/);
  });
});
