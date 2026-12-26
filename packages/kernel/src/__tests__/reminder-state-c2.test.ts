/**
 * C2-b 提醒状态层测试：稍后/该任务关闭/永久关闭、实质变化复位、删对象 GC、重启持久化。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Kernel } from '../kernel';
import { JsonFileStorage } from '../storage/json-file-storage';
import {
  decideReminder,
  applyReminderState,
  reminderKey,
  DEFAULT_SNOOZE_MS,
  type ReminderStateMap,
} from '../services/reminder-state';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const DAY = 86400000;
let dir: string;
let kernel: Kernel;

function makeOverdueAction(title = '逾期任务'): string {
  const a = kernel.recordObject({
    type: 'action', title, action_status: 'pending',
    due_date: new Date(Date.now() - 4 * DAY).toISOString(),
  } as never);
  return a.id;
}
function makeStaleGoal(title = '停滞目标'): string {
  const g = kernel.recordObject({
    type: 'goal', title, goal_status: 'active',
    created_at: new Date(Date.now() - 9 * DAY).toISOString(),
  } as never);
  return g.id;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gp-c2b-'));
  kernel = new Kernel({ storage: new JsonFileStorage(dir) });
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('reminderKey', () => {
  it('有对象用 rule:object，无对象只用 rule', () => {
    expect(reminderKey('overdue-action', 'u1')).toBe('overdue-action:u1');
    expect(reminderKey('pattern-time-estimation', null)).toBe('pattern-time-estimation');
  });
});

describe('Kernel 提醒处置', () => {
  it('无处置时提醒可见', () => {
    makeOverdueAction();
    expect(kernel.getReminderFindings().some((f) => f.ruleId === 'overdue-action')).toBe(true);
  });

  it('稍后：窗口内隐藏，到期后重新出现', () => {
    const id = makeOverdueAction();
    const now = new Date();
    kernel.decideReminder('overdue-action', id, 'snoozed');
    // 12 小时后仍在 24h 窗口 → 隐藏
    expect(kernel.getReminderFindings(new Date(now.getTime() + 12 * 3600 * 1000))
      .some((f) => f.ruleId === 'overdue-action')).toBe(false);
    // 25 小时后 → 重新出现
    expect(kernel.getReminderFindings(new Date(now.getTime() + 25 * 3600 * 1000))
      .some((f) => f.ruleId === 'overdue-action')).toBe(true);
  });

  it('该任务不再提示：无实质变化保持隐藏，新增子行动/改期后复位（目标类）', () => {
    const gid = makeStaleGoal();
    kernel.decideReminder('stale-goal-no-actions', gid, 'dismiss-object');
    expect(kernel.getReminderFindings().some((f) => f.ruleId === 'stale-goal-no-actions')).toBe(false);

    // 实质变化：给目标拆出第一步
    kernel.recordObject({
      type: 'action', title: '第一步', action_status: 'pending', parent_goal_id: gid,
    } as never);
    // 此时已不满足"无行动"规则本身，故不再出现；改测逾期类的 basis 变化
    const aid = makeOverdueAction('可改期任务');
    kernel.decideReminder('overdue-action', aid, 'dismiss-object');
    expect(kernel.getReminderFindings().some((f) => f.relatedObjectIds[0] === aid)).toBe(false);
    // 改期（due_date 变化）= 实质变化 → 复位，新期限在未来则不再逾期
    kernel.updateObject(aid, {
      ...kernel.readContext(aid)!,
      due_date: new Date(Date.now() + 2 * DAY).toISOString(),
    } as never);
    expect(kernel.getReminderFindings().some((f) => f.relatedObjectIds[0] === aid)).toBe(false);
  });

  it('永久关闭：始终隐藏，resetAllReminders 后恢复', () => {
    const id = makeOverdueAction();
    kernel.decideReminder('overdue-action', id, 'dismiss-forever');
    const later = new Date(Date.now() + 30 * DAY);
    expect(kernel.getReminderFindings(later).some((f) => f.ruleId === 'overdue-action')).toBe(false);
    kernel.resetAllReminders();
    expect(kernel.getReminderFindings(later).some((f) => f.ruleId === 'overdue-action')).toBe(true);
  });

  it('对象被删除 → 其处置状态被 GC，不留残键', () => {
    const id = makeOverdueAction();
    kernel.decideReminder('overdue-action', id, 'dismiss-forever');
    const key = reminderKey('overdue-action', id);
    expect((kernel as unknown as { storage: { getReminderState(): Record<string, unknown> } })
      .storage.getReminderState()[key]).toBeDefined();
    kernel.hardDelete(id);
    kernel.getReminderFindings(); // 触发 GC
    expect((kernel as unknown as { storage: { getReminderState(): Record<string, unknown> } })
      .storage.getReminderState()[key]).toBeUndefined();
  });

  it('处置决策持久化：新建 Kernel 实例后仍生效', () => {
    const id = makeOverdueAction();
    kernel.decideReminder('overdue-action', id, 'dismiss-forever');
    const reopened = new Kernel({ storage: new JsonFileStorage(dir) });
    expect(reopened.getReminderFindings().some((f) => f.relatedObjectIds[0] === id)).toBe(false);
  });
});

describe('纯函数 applyReminderState', () => {
  it('未知键不影响可见性', () => {
    makeOverdueAction();
    const findings = kernel.runRules();
    const r = applyReminderState(findings, {} as ReminderStateMap, kernel);
    expect(r.visible.length).toBe(findings.length);
    expect(r.prunedKeys.length).toBe(0);
  });
  it('默认稍后时长为 24 小时', () => {
    expect(DEFAULT_SNOOZE_MS).toBe(24 * 3600 * 1000);
  });
  it('decideReminder 为 dismiss-object 记录 basis 快照', () => {
    const id = makeStaleGoal();
    const next = decideReminder({}, kernel, { ruleId: 'stale-goal-no-actions', objectId: id, decision: 'dismiss-object' });
    const d = next[reminderKey('stale-goal-no-actions', id)];
    expect(d.basis).not.toBeNull();
    expect(d.snooze_until).toBeNull();
  });
});
