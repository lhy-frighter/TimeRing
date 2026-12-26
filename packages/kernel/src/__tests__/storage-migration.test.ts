/**
 * M0.5 数据夹具演练——升级（旧枚举归一化）、降级提示、坏数据可识别可恢复。
 * 红线：坏数据绝不静默吞错；关键数据损坏必须抛错，视图缓存可重建降级为空。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { JsonFileStorage } from '../storage/json-file-storage';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'gp-fixture-'));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function writeRaw(objs: unknown[], version = 1): void {
  writeFileSync(
    join(dataDir, 'raw-materials.json'),
    JSON.stringify({ version, data: objs }),
    'utf-8',
  );
}

const LEGACY_GOAL = {
  id: '11111111-1111-4111-8111-111111111111',
  type: 'goal',
  title: '旧数据里的目标',
  created_at: '2025-01-01T00:00:00.000Z',
  updated_at: '2025-01-01T00:00:00.000Z',
  goal_status: 'achieved', // v1 旧枚举 → completed
};

const LEGACY_ACTION = {
  id: '22222222-2222-4222-8222-222222222222',
  type: 'action',
  title: '旧数据里的行动',
  created_at: '2025-01-01T00:00:00.000Z',
  updated_at: '2025-01-01T00:00:00.000Z',
  action_status: 'done', // 仍合法
};

const LEGACY_COMMITMENT = {
  id: '33333333-3333-4333-8333-333333333333',
  type: 'commitment',
  title: '旧数据里的承诺',
  created_at: '2025-01-01T00:00:00.000Z',
  updated_at: '2025-01-01T00:00:00.000Z',
  commitment_status: 'broken', // v1 旧枚举 → paused
};

describe('M0.5 data fixtures', () => {
  it('upgrades v1 legacy enum values on load (achieved→completed / broken→paused)', () => {
    writeRaw([LEGACY_GOAL, LEGACY_ACTION, LEGACY_COMMITMENT]);
    const storage = new JsonFileStorage(dataDir);
    const goal = storage.getObject(LEGACY_GOAL.id) as Record<string, unknown> | null;
    expect(goal).not.toBeNull();
    expect(goal!.goal_status).toBe('completed');
    const commitment = storage.getObject(LEGACY_COMMITMENT.id) as Record<string, unknown> | null;
    expect(commitment).not.toBeNull();
    expect(commitment!.commitment_status).toBe('paused');

    // 真实写入一次（触发脏标记），再断言升级后文件版本号提升到当前版本
    storage.updateObject(LEGACY_GOAL.id, { ...goal, title: '升级后的目标' } as never);
    storage.flush();
    const raw = JSON.parse(readFileSync(join(dataDir, 'raw-materials.json'), 'utf-8')) as { version: number };
    expect(raw.version).toBe(2);
  });

  it('warns (but reads) when file version is newer than app (降级提示)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeRaw([{ id: '33333333-3333-4333-8333-333333333333', type: 'note', title: '来自未来的数据' }], 3);
    const storage = new JsonFileStorage(dataDir);
    expect(storage.getObject('33333333-3333-4333-8333-333333333333')).not.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('降级'));
  });

  it('throws recognizably on corrupt raw-materials (坏数据可识别，不静默)', () => {
    writeFileSync(join(dataDir, 'raw-materials.json'), '{oops-not-json', 'utf-8');
    expect(() => new JsonFileStorage(dataDir)).toThrow(/数据文件损坏/);
  });

  it('throws recognizably on corrupt event ledger (账本损坏可识别)', () => {
    writeRaw([]);
    writeFileSync(join(dataDir, 'event-ledger.json'), '[[[', 'utf-8');
    expect(() => new JsonFileStorage(dataDir)).toThrow(/数据文件损坏/);
  });

  it('degrades gracefully on corrupt view-cache (可重建数据不致命)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeRaw([]);
    writeFileSync(join(dataDir, 'view-cache.json'), 'not-json', 'utf-8');
    const storage = new JsonFileStorage(dataDir);
    expect(storage.getAllObjects()).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('view-cache'));
  });

  it('missing files simply fall back (首次启动无数据)', () => {
    const storage = new JsonFileStorage(dataDir);
    expect(storage.getAllObjects()).toHaveLength(0);
    expect(existsSync(join(dataDir, 'raw-materials.json'))).toBe(false);
  });
});
