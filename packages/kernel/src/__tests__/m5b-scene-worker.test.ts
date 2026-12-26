/**
 * M5B Worker 适配器集成测试（开工卡 §九：Worker 适配器集成测试）。
 *
 * - buildWorkerEnv：环境裁剪是 Worker 隔离边界的一部分，必须纯函数可测；
 * - 真实流水线：仅当本机存在 pinned vendor 构建产物时执行
 *   （GP_OPENMAIC_VENDOR_ROOT / 默认隔离目录），否则整组跳过——
 *   回归机器没有 vendor 时不阻塞，但本机必须真实跑通（SMOKE 已证明）。
 *
 * 注意：仓库根由 ./repo-root 推导，不依赖 cwd（createRequire 加载 electron/lib/scene/*）。
 */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { REPO_ROOT } from './repo-root';

const require_ = createRequire(join(REPO_ROOT, 'package.json'));
const { runSceneWorker, buildWorkerEnv, verifyEngineArtifacts, WORKER_RESULT_VERSION } = require_(
  join(REPO_ROOT, 'electron', 'lib', 'scene', 'scene-worker-host.cjs'),
);
const { SceneWorkerResultSchema, OPENMAIC_PINNED_COMMIT_SHA } = await import(
  '../services/scene-protocol'
);

const VENDOR_ROOT = process.env.GP_OPENMAIC_VENDOR_ROOT ?? '';
const VENDOR_READY = existsSync(join(VENDOR_ROOT, 'packages', '@openmaic', 'generation', 'dist', 'index.js'));

/**
 * 第三次冻结卡 Step 0（测试卫生）：不再对 host 不再返回的 tempDir 做 existsSync(undefined)
 * 空证明（DEP0187）。改为对比执行前后系统临时目录里 gp-scene-* 集合的差集——
 * 任何一次真实执行（成功/取消/超时）结束后都不得新增残留目录。
 */
function sceneTempDirs(): string[] {
  try {
    return readdirSync(tmpdir()).filter((name) => name.startsWith('gp-scene-')).sort();
  } catch {
    return [];
  }
}

function expectNoSceneTempResidue(before: string[]) {
  const residue = sceneTempDirs().filter((name) => !before.includes(name));
  expect(residue).toEqual([]);
}

function baseRequest(overrides: Record<string, unknown> = {}) {
  return {
    version: 'gp-scene-worker-request-v1',
    run_id: 'run-test-1',
    scene_session_id: 'a0000000-0000-4000-8000-0000000000f1',
    requirement: '基于用户显式选择的知识材料，生成一份简短的学习拆解大纲。',
    projection: {
      anchor_title: '间隔重复法',
      items: [
        { object_id: 'u1', object_type: 'knowledge_unit', title: '间隔重复法', summary: '按遗忘曲线安排复习。', key_points: ['遗忘曲线'], provenance_ids: [] },
        { object_id: 'u2', object_type: 'knowledge_unit', title: '费曼技巧', summary: '以教代学检验理解。', key_points: ['以教代学'], provenance_ids: [] },
      ],
    },
    ...overrides,
  };
}

describe('M5B worker host：环境裁剪', () => {
  it('剥离密钥/代理/账户变量，仅保留最小集合并注入运行模式', () => {
    const previous = { ...process.env };
    try {
      process.env.OPENAI_API_KEY = 'sk-secret';
      process.env.ANTHROPIC_API_KEY = 'sk-ant';
      process.env.HTTPS_PROXY = 'http://proxy:8080';
      process.env.AWS_ACCESS_KEY_ID = 'AKIA...';
      process.env.DSH_TOKEN = 'token';
      process.env.PATH = 'C:\\minimal';
      const env = buildWorkerEnv({ GP_OPENMAIC_VENDOR_ROOT: 'X:\\vendor' });
      expect(env.ELECTRON_RUN_AS_NODE).toBe('1');
      expect(env.PATH).toBe('C:\\minimal');
      expect(env.GP_OPENMAIC_VENDOR_ROOT).toBe('X:\\vendor');
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.HTTPS_PROXY).toBeUndefined();
      expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
      expect(env.DSH_TOKEN).toBeUndefined();
      // 允许集合之外一律不透传
      expect(Object.keys(env).every((k) => ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TEMP', 'TMP', 'TMPDIR', 'ELECTRON_RUN_AS_NODE', 'GP_OPENMAIC_VENDOR_ROOT'].includes(k))).toBe(true);
    } finally {
      process.env = previous;
    }
  });

  it('vendorRoot 缺失时 fail-closed 拒绝启动', async () => {
    // closeout P0-1：runSceneWorker 返回 {promise, cancel, pid} 句柄——拒绝发生在 promise 上
    const missing = runSceneWorker({ request: baseRequest(), vendorRoot: '' });
    await expect(missing.promise).rejects.toThrow('ERR_SCENE_ENGINE_UNAVAILABLE');
    const absent = runSceneWorker({ request: baseRequest(), vendorRoot: undefined });
    await expect(absent.promise).rejects.toThrow('ERR_SCENE_ENGINE_UNAVAILABLE');
  });
});

describe('M5B engine artifact manifest 验真（closeout P0-2）', () => {
  it('pinned 产物清单存在且与 pinned commit 绑定', () => {
    const manifest = require_(join(REPO_ROOT, 'electron', 'vendor', 'openmaic-engine-manifest.json')) as Record<string, unknown>;
    expect(manifest.version).toBe(1);
    expect(manifest.algorithm).toBe('sha256');
    expect(manifest.commit_sha).toBe(OPENMAIC_PINNED_COMMIT_SHA);
    expect(manifest.file_count).toBeGreaterThanOrEqual(100);
    expect(Object.keys(manifest.files as Record<string, string>).length).toBe(manifest.file_count);
  });

  it.skipIf(!VENDOR_READY)('真实 vendor 逐文件验真通过，并产出宿主 engine 证据', async () => {
    const evidence = await verifyEngineArtifacts(VENDOR_ROOT);
    expect(evidence.commit_sha).toBe(OPENMAIC_PINNED_COMMIT_SHA);
    expect(evidence.components).toContain('@openmaic/generation');
  }, 60000);

  it('产物缺失/漂移 → ERR_SCENE_ENGINE_DRIFT（拒绝启动）', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const empty = mkdtempSync(join(tmpdir(), 'gp-drift-'));
    try {
      await expect(verifyEngineArtifacts(empty)).rejects.toThrow('ERR_SCENE_ENGINE_DRIFT');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!VENDOR_READY)('M5B 权限沙箱恶意探针（closeout P0-3，真实子进程）', () => {
  it('越权读/写/子进程/Worker 线程/联网全部被真实阻断', async () => {
    // probe_target_path 取仓库 package.json——必然在 vendor 与临时目录白名单之外
    const run = await runSceneWorker({
      request: {
        ...baseRequest({ mode: 'permission_probe' }),
        probe_target_path: join(REPO_ROOT, 'package.json'),
      },
      timeoutMs: 90000,
      vendorRoot: VENDOR_ROOT,
    }).promise;
    expect(run.result.status).toBe('completed');
    const attempts = (run.result as Record<string, any>).probe_attempts as Record<string, string>;
    expect(attempts).toBeTruthy();
    expect(attempts.fs_read_outside).toBe('blocked_by_permission_model');
    expect(attempts.fs_write_outside).toBe('blocked_by_permission_model');
    expect(attempts.child_process).toBe('blocked_by_permission_model');
    expect(attempts.worker_threads).toBe('blocked_by_permission_model');
    expect(attempts.net_connect).toBe('blocked_by_capability_removal');
    expect(attempts.fetch).toBe('blocked_by_capability_removal');
    expect(Object.values(attempts)).not.toContain('UNEXPECTED_SUCCESS');
  }, 120000);
});

describe.skipIf(!VENDOR_READY)('M5B worker host：真实 pinned OpenMAIC 流水线', () => {
  it('子进程真实执行 generation 组件并产出合规结果', async () => {
    const beforeDirs = sceneTempDirs();
    const run = await runSceneWorker({ request: baseRequest(), timeoutMs: 90000, vendorRoot: VENDOR_ROOT }).promise;
    expect(run.timedOut).toBe(false);
    expect(run.cancelled).toBe(false);
    expect(run.pid).toBeGreaterThan(0);
    const parsed = SceneWorkerResultSchema.parse(run.result);
    expect(parsed.version).toBe(WORKER_RESULT_VERSION);
    expect(parsed.status).toBe('completed');
    expect(parsed.engine.kind).toBe('openmaic');
    expect(parsed.engine.commit_sha).toBe(OPENMAIC_PINNED_COMMIT_SHA);
    expect(parsed.engine.components).toContain('@openmaic/generation');
    expect(parsed.outlines.length).toBeGreaterThanOrEqual(1);
    expect(parsed.outlines.length).toBeLessThanOrEqual(12);
    // 一次性临时目录必须清理（执行前后 gp-scene-* 集合差集为空，不依赖 host 返回内部路径）
    expectNoSceneTempResidue(beforeDirs);
  }, 120000);

  it('投影材料多于 12 项时输出仍被钳制在 12 内', async () => {
    const items = Array.from({ length: 20 }, (_, i) => ({
      object_id: `u${i + 1}`,
      object_type: 'knowledge_unit',
      title: `知识点 ${i + 1}`,
      summary: '摘要',
      key_points: [],
      provenance_ids: [],
    }));
    const run = await runSceneWorker({ request: baseRequest({ projection: { anchor_title: '知识点 1', items } }), timeoutMs: 90000, vendorRoot: VENDOR_ROOT }).promise;
    expect(run.result.status).toBe('completed');
    expect(run.result.outlines.length).toBeLessThanOrEqual(12);
  }, 120000);
});

describe.skipIf(!VENDOR_READY)('M5B worker host：硬取消（第二次短收口 P0-1，真实长运行子进程）', () => {
  function pidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  it('cancel 从返回句柄上直接可达：真实 PID 退出、结果 cancelled、零候选产出', async () => {
    // mode=hang：受控长运行分支——永久挂起、不产出，专供硬取消验证
    const beforeDirs = sceneTempDirs();
    const handle = runSceneWorker({ request: baseRequest({ mode: 'hang' }), timeoutMs: 60000, vendorRoot: VENDOR_ROOT });
    // 回归断言：cancel 必须挂在外层返回值上（旧实现挂内层 promise，RETURN_CANCEL_TYPE=undefined）
    expect(typeof handle.cancel).toBe('function');
    expect(typeof handle.promise.then).toBe('function');
    // 等 spawn 完成后确认真实 PID 存活
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(handle.pid).toBeGreaterThan(0);
    expect(pidAlive(handle.pid)).toBe(true);
    handle.cancel();
    const outcome = await handle.promise;
    expect(outcome.cancelled).toBe(true);
    expect(outcome.result.status).toBe('cancelled');
    expect(outcome.result.outlines).toEqual([]);
    // 真实子进程已退出（不是只改了主进程状态）
    expect(pidAlive(outcome.pid)).toBe(false);
    // 一次性临时目录清理（gp-scene-* 集合差集为空）
    expectNoSceneTempResidue(beforeDirs);
  }, 30000);

  it('超时：挂起 Worker 被终止（timedOut、稳定错误码），且不遗留临时目录', async () => {
    const beforeDirs = sceneTempDirs();
    const handle = runSceneWorker({ request: baseRequest({ mode: 'hang' }), timeoutMs: 1500, vendorRoot: VENDOR_ROOT });
    const outcome = await handle.promise;
    expect(outcome.timedOut).toBe(true);
    expect(outcome.result.status).toBe('failed');
    expect(outcome.result.error_code).toBe('ERR_SCENE_WORKER_TIMEOUT');
    expect(pidAlive(outcome.pid)).toBe(false);
    expectNoSceneTempResidue(beforeDirs);
  }, 30000);

  it('引擎验真期间取消 → 绝不 spawn 子进程（pid=-1），结果为 cancelled', async () => {
    // 同步立即取消：验真（逐文件 SHA-256）尚未完成 → 验真完成后不得再 spawn
    const handle = runSceneWorker({ request: baseRequest(), timeoutMs: 60000, vendorRoot: VENDOR_ROOT });
    handle.cancel();
    const outcome = await handle.promise;
    expect(outcome.cancelled).toBe(true);
    expect(outcome.pid).toBe(-1);
    expect(outcome.result.status).toBe('cancelled');
    expect(outcome.result.outlines).toEqual([]);
  }, 30000);
});
