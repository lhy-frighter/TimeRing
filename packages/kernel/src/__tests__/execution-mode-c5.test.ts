/**
 * C5·A 提交单元：execution_mode 默认 self、旧数据读时归一、迁移幂等。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Kernel } from '../kernel';
import { JsonFileStorage } from '../storage/json-file-storage';
import { normalizeExecutionMode, type AnyObject } from '../schema/objects';

let dir: string; let kernel: Kernel;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gp-c5-'));
  kernel = new Kernel({ storage: new JsonFileStorage(dir) });
});
afterEach(() => { kernel.flush(); rmSync(dir, { recursive: true, force: true }); });

function makeAction(extra: Record<string, unknown> = {}) {
  return kernel.recordObject({ type: 'action', title: '准备数模报名材料', action_status: 'pending', ...extra } as never);
}
const storedMode = (id: string) => {
  const storage = (kernel as unknown as { storage: JsonFileStorage }).storage;
  return (storage.getObject(id) as unknown as Record<string, unknown> | null)?.['execution_mode'];
};
const readMode = (id: string) => (kernel.readContext(id) as unknown as Record<string, unknown>)['execution_mode'];
function stripMode(id: string) {
  const storage = (kernel as unknown as { storage: JsonFileStorage }).storage;
  const legacy = { ...(storage.getObject(id) as Record<string, unknown>) } as Record<string, unknown>;
  delete legacy.execution_mode;
  storage.updateObject(id, legacy as unknown as AnyObject);
}

describe('execution_mode 提交单元（C5·A）', () => {
  it('新建行动默认 self', () => {
    const a = makeAction();
    expect(readMode(a.id)).toBe('self');
  });

  it('可显式存 collaborate/delegate', () => {
    const a = makeAction({ execution_mode: 'collaborate' });
    expect(readMode(a.id)).toBe('collaborate');
  });

  it('旧数据缺字段：读时归一为 self 且不改存储', () => {
    const a = makeAction({ execution_mode: 'delegate' });
    stripMode(a.id);
    expect(storedMode(a.id)).toBeUndefined(); // 存储里确实没有
    expect(readMode(a.id)).toBe('self');       // 读时补
    expect(storedMode(a.id)).toBeUndefined();  // 读不改写
  });

  it('migrateExecutionModes 幂等：首次修正、再次为 0', () => {
    const a = makeAction();
    stripMode(a.id);
    expect(kernel.migrateExecutionModes()).toBe(1);
    expect(storedMode(a.id)).toBe('self'); // 已持久
    expect(kernel.migrateExecutionModes()).toBe(0);
  });

  it('normalizeExecutionMode 脏值兜底', () => {
    expect(normalizeExecutionMode(undefined)).toBe('self');
    expect(normalizeExecutionMode('xxx')).toBe('self');
    expect(normalizeExecutionMode('delegate')).toBe('delegate');
  });
});
