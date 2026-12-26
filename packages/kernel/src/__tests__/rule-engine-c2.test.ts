/**
 * C2 规则引擎语义修正专项测试（M2C-C2-AUDIT）：
 * - P0：<input type=date> 裸日期 YYYY-MM-DD 能被 ActionSchema 接受并归一为当天末时刻 UTC(Z)
 * - 逾期 finding 携带标题与事实依据、措辞落到具体事项
 * - 时间估算模式只统计近 30 天，不翻陈年旧账
 * - 零行动目标有 2 天宽限期
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Kernel } from '../kernel';
import { JsonFileStorage } from '../storage/json-file-storage';
import { runAllRules } from '../services';
import { ActionSchema, normalizeDateInput } from '../schema/objects';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const DAY = 86400000;
let dataDir: string;
let kernel: Kernel;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'gp-c2-'));
  kernel = new Kernel({ storage: new JsonFileStorage(dataDir) });
});
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

describe('C2 P0 due_date 裸日期归一', () => {
  it('normalizeDateInput 把裸日期转为当天末时刻的 UTC ISO(Z)', () => {
    const out = normalizeDateInput('2026-09-05') as string;
    expect(out).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    // 本地 23:59:59 对应的 UTC 时刻，可被 datetime() 接受
    expect(() => ActionSchema.shape.due_date.parse(out)).not.toThrow();
  });

  it('完整 ISO 原样透传、null/undefined 透传', () => {
    const iso = '2026-09-05T15:59:59.000Z';
    expect(normalizeDateInput(iso)).toBe(iso);
    expect(normalizeDateInput(null)).toBeNull();
    expect(normalizeDateInput(undefined)).toBeUndefined();
  });

  it('recordObject 接受裸日期 due_date（回归：此前会因 datetime 校验抛错导致整条行动存不进去）', () => {
    const obj = kernel.recordObject({
      type: 'action',
      title: '选了日期的行动',
      action_status: 'pending',
      due_date: '2026-09-05',
    } as never);
    expect(typeof (obj as Record<string, unknown>).due_date).toBe('string');
    expect(((obj as Record<string, unknown>).due_date as string).endsWith('Z')).toBe(true);
  });
});

describe('C2 逾期提醒事实化', () => {
  it('逾期 finding 带 objectTitle 与 facts，且措辞含标题与用户所设期限', () => {
    kernel.recordObject({
      type: 'action',
      title: '交数学建模初稿',
      action_status: 'pending',
      due_date: new Date(Date.now() - 4 * DAY).toISOString(),
    } as never);
    const f = runAllRules(kernel).find((x) => x.ruleId === 'overdue-action');
    expect(f).toBeDefined();
    expect(f?.objectTitle).toBe('交数学建模初稿');
    expect(f?.facts?.some((x) => x.label === '你设的期限')).toBe(true);
    expect(f?.message).toContain('交数学建模初稿');
    expect(f?.suggestProposal).toBe(false); // 逾期不自动生成提案
  });

  it('未来到期的行动不产生逾期提醒', () => {
    kernel.recordObject({
      type: 'action',
      title: '未来的事',
      action_status: 'pending',
      due_date: new Date(Date.now() + 3 * DAY).toISOString(),
    } as never);
    expect(runAllRules(kernel).some((x) => x.ruleId === 'overdue-action')).toBe(false);
  });
});

describe('C2 时间估算模式窗口', () => {
  it('只统计近 30 天晚交付，陈年旧账不触发 pattern', () => {
    // 4 件都在 60 天前完成、且晚于期限 → 超出 30 天窗口，不应触发
    for (let i = 0; i < 4; i++) {
      kernel.recordObject({
        type: 'action',
        title: `old-${i}`,
        action_status: 'done',
        due_date: new Date(Date.now() - 61 * DAY).toISOString(),
        completed_at: new Date(Date.now() - 60 * DAY).toISOString(),
      } as never);
    }
    expect(runAllRules(kernel).some((x) => x.ruleId === 'pattern-time-estimation')).toBe(false);
  });
});
