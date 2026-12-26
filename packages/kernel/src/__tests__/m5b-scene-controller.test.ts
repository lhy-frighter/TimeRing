/**
 * M5B Scene Controller 集成测试（注入 fake worker，不启动真实子进程）。
 * 覆盖开工卡 §八 决定性反例的编排层 + closeout 收紧（m02257）：
 * 预览凭据 CAS（伪造 → ERR_SCENE_PREVIEW_STALE 零启动）、引擎验真证据由宿主生成、
 * Worker 结果绑定、投影显式截断/阻断、并发拒绝、票据链 fail-closed、裁决幂等、
 * Worker 失败不产候选、退出权限收敛 + SceneReceipt。
 * 仓库根由 ./repo-root 推导，不依赖 cwd（createRequire 加载 electron/lib/scene/scene-controller.cjs）。
 */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  compileContextPackagePreview,
  ContextPackagePreviewSchema,
} from '../services/context-package-compiler';
import {
  createCapabilityRegistry,
} from '../services/capability-registry';
import {
  assertSceneWording,
  SceneManifestSchema,
  SceneSessionSchema,
  CapabilityInvocationTicketSchema,
  SceneReceiptSchema,
  SceneCandidateEnvelopeSchema,
  SCENE_PROJECTION_MAX_BYTES,
  SCENE_WORKER_TIMEOUT_MS,
  SCENE_MAX_CANDIDATES,
  OPENMAIC_PROJECT_REFERENCE_CARD,
  OPENMAIC_CAPABILITY_MANIFEST,
  OPENMAIC_PINNED_COMMIT_SHA,
  OPENMAIC_PINNED_VERSION,
  OPENMAIC_ADAPTER_VERSION,
} from '../services/scene-protocol';
import { REPO_ROOT } from './repo-root';

const require = createRequire(import.meta.url);
const { createSceneController } = require(join(REPO_ROOT, 'electron', 'lib', 'scene', 'scene-controller.cjs')) as {
  createSceneController: (opts: Record<string, unknown>) => SceneController;
};

interface SceneController {
  describe(): Record<string, any>;
  preview(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  start(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  status(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  decide(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  cancel(input: Record<string, unknown>, webContentsId: number): Record<string, any>;
  exit(input: Record<string, unknown>, webContentsId: number): Promise<Record<string, any>>;
}

const bundle = {
  compileContextPackagePreview,
  createCapabilityRegistry,
  assertSceneWording,
  SceneManifestSchema,
  SceneSessionSchema,
  CapabilityInvocationTicketSchema,
  SceneReceiptSchema,
  ContextPackagePreviewSchema,
  SceneCandidateEnvelopeSchema,
  SCENE_PROJECTION_MAX_BYTES,
  SCENE_WORKER_TIMEOUT_MS,
  SCENE_MAX_CANDIDATES,
  OPENMAIC_PROJECT_REFERENCE_CARD,
  OPENMAIC_CAPABILITY_MANIFEST,
  OPENMAIC_PINNED_COMMIT_SHA,
  OPENMAIC_PINNED_VERSION,
  OPENMAIC_ADAPTER_VERSION,
};

function uid(n: number): string {
  return `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function unit(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    type: 'knowledge_unit',
    status: 'active',
    knowledge_status: 'confirmed',
    title: `知识 ${id.slice(0, 4)}`,
    content: '间隔重复能显著提升长期记忆留存。',
    knowledge_kind: 'method',
    source_document_ids: [],
    source_locations: [],
    counter_evidence_ids: [],
    limitations: [],
    applicability: '',
    ...over,
  };
}

function makeStore() {
  const objects = new Map<string, Record<string, unknown>>();
  return {
    objects,
    getGeneration: () => 7,
    getObject: (id: string) => objects.get(id) ?? null,
    getAllObjects: () => [...objects.values()],
  };
}

function fakeWorker(outcome: Record<string, unknown> | null, error: Error | null = null) {
  const calls: Array<Record<string, unknown>> = [];
  const fn = ((req: Record<string, unknown>) => {
    calls.push(req);
    if (error) return Promise.reject(error);
    return Promise.resolve(outcome);
  }) as ((req: Record<string, unknown>) => Promise<unknown>) & { calls: Array<Record<string, unknown>> };
  fn.calls = calls;
  return fn;
}

/** 宿主验真后的 engine 证据（真实 host 由 verifyEngineArtifacts 生成；测试注入同构值）。 */
function verifiedEngine() {
  return {
    kind: 'openmaic',
    project_id: 'THU-MAIC/OpenMAIC',
    commit_sha: OPENMAIC_PINNED_COMMIT_SHA,
    adapter_version: OPENMAIC_ADAPTER_VERSION,
    components: ['@openmaic/generation'],
  };
}

function workerResult(outlines: Array<Record<string, unknown>>, engineOver: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pid: 99999,
    verifiedEngine: verifiedEngine(),
    result: {
      version: 'gp-scene-worker-result-v1',
      status: 'completed',
      engine: { ...verifiedEngine(), ...engineOver },
      outlines,
    },
  };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function setup(worker: ReturnType<typeof fakeWorker>, store = makeStore(), delayFn?: (ms: number) => Promise<void>) {
  const controller = createSceneController({
    bundle,
    getDataStorage: () => store,
    runWorker: worker,
    vendorRoot: '',
    now: () => new Date('2026-11-17T12:00:00Z'),
    ttlMs: 300000,
    workerExitWaitMs: 20,
    delayFn,
  });
  return { controller, store };
}

/**
 * 与主进程相同的重算逻辑，得到该选择集合的预览凭据（CAS 用）。
 * 第二次短收口 P0-2：预览还必须提交投影送达集合（expected_projection.delivered_ids）。
 * 小夹具里全部条目都在预算内 → 送达集合 = [anchor, ...selected]；超预算场景用 delivered 覆写。
 */
function expectedFor(store: ReturnType<typeof makeStore>, anchor: string, selected: string[], delivered?: string[]) {
  const pkg = compileContextPackagePreview(
    'knowledge_review',
    { type: 'knowledge_unit', id: anchor },
    selected,
    (id: string) => store.getObject(id) ?? null,
    store.getGeneration(),
  );
  return {
    expected_commitment: pkg.selection_commitment,
    expected_generation: pkg.generation,
    expected_projection: { delivered_ids: delivered ?? [anchor, ...selected] },
  };
}

function startInput(anchor: string, selected: string[], expected: Record<string, unknown> | null = null) {
  return {
    scene_id: 'learning-room',
    anchor_unit_id: anchor,
    selected_ids: selected,
    ...(expected ?? {}),
  };
}

describe('M5B scene controller（fake worker 注入）', () => {
  it('describe 暴露固定引擎、沙箱边界与场景规则，不下发 vendor 路径', () => {
    const { controller } = setup(fakeWorker(null));
    const d = controller.describe();
    expect(d.ok).toBe(true);
    expect(d.engine.kind).toBe('openmaic');
    expect(d.engine.commit_sha).toBe(OPENMAIC_PINNED_COMMIT_SHA);
    expect(d.engine.version).toBe(OPENMAIC_PINNED_VERSION);
    expect(d.engine.vendor_configured).toBe(false);
    expect(d.scene.max_candidates).toBe(2);
    expect(d.scene.auto_create_objects).toBe(false);
    expect(d.capability.network_access.enabled).toBe(false);
    expect(d.capability.model).toContain('Worker 本地确定性测试双');
    expect(d.sandbox.child_process).toContain('denied');
    expect(d.sandbox.network).toContain('entry-level');
    const text = JSON.stringify(d);
    // 不下发 vendor 目录路径（绝对路径/盘符/环境变量名均不得出现；vendor_configured 布尔标志允许）
    expect(text).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(text).not.toContain('openmaic-vendor');
    expect(text).not.toContain('GP_OPENMAIC_VENDOR_ROOT');
    expect(text).not.toContain('vendorRoot');
  });

  it('成功路径：真实 CP → 票据消费 → 两条候选（真实引擎标注），worker 证据与审计入档', async () => {
    const store = makeStore();
    const anchor = uid(1);
    const other = uid(2);
    store.objects.set(anchor, unit(anchor));
    store.objects.set(other, unit(other));
    const worker = fakeWorker(workerResult([
      { id: 'o1', type: 'slide', title: '概念梳理', description: '围绕间隔重复的三步梳理', key_points: ['提取关键概念', '建立联系'], order: 1 },
      { id: 'o2', type: 'quiz', title: '理解自测', description: '两道自测题检验理解', key_points: ['先回忆再核对'], order: 2 },
      { id: 'o3', type: 'slide', title: '第三条应被截断', description: '超出两条上限', key_points: [], order: 3 },
    ]));
    const { controller } = setup(worker, store);
    const started = controller.start(startInput(anchor, [other], expectedFor(store, anchor, [other])), 11);
    expect(started.ok).toBe(true);
    expect(started.context_package.selection_commitment).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(started.context_package.selected_count).toBe(2);
    expect(started.projection.delivered_count).toBe(2);
    expect(started.projection.blocked_items).toEqual([]);
    await flush();
    const st = controller.status({ run_id: started.run_id }, 11);
    expect(st.status).toBe('completed');
    expect(st.candidates.length).toBe(2);
    expect(st.candidates[0].candidate_type).toBe('learning_outline');
    expect(st.candidates[1].candidate_type).toBe('action_step');
    expect(st.candidates.every((c: Record<string, any>) => c.simulated === false)).toBe(true);
    expect(st.candidates.every((c: Record<string, any>) => c.status === 'pending')).toBe(true);
    expect(st.candidates[0].source_refs).toEqual(expect.arrayContaining([anchor, other]));
    // engine 证据来自宿主验真值，不是 Worker 自报
    expect(st.worker_evidence.pid).toBe(99999);
    expect(st.worker_evidence.commit_sha).toBe(OPENMAIC_PINNED_COMMIT_SHA);
    expect(st.audit_ids.length).toBe(1);
    // Worker 投影只含显式选择材料，不含全库
    expect(worker.calls.length).toBe(1);
    const projection = (worker.calls[0] as Record<string, any>).request.projection as { items: Array<{ object_id: string }> };
    expect(projection.items.map((i) => i.object_id).sort()).toEqual([anchor, other].sort());
  });

  it('closeout P0-1：预览凭据 CAS——伪造/缺失/过期凭据 → ERR_SCENE_PREVIEW_STALE，Worker 启动 0', () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const worker = fakeWorker(workerResult([{ id: 'o1', type: 'slide', title: '大纲', description: 'd', key_points: [], order: 1 }]));
    const { controller } = setup(worker, store);
    const forged = 'sha256:' + '0'.repeat(64);
    // 伪造 commitment
    const r1 = controller.start(startInput(anchor, [], { expected_commitment: forged, expected_generation: 7 }), 11);
    expect(r1.ok).toBe(false);
    expect(r1.code).toBe('ERR_SCENE_PREVIEW_STALE');
    // 凭据缺失
    const r2 = controller.start(startInput(anchor, []), 11);
    expect(r2.code).toBe('ERR_SCENE_PREVIEW_STALE');
    // generation 漂移
    const ok = expectedFor(store, anchor, []);
    const r3 = controller.start(startInput(anchor, [], { expected_commitment: ok.expected_commitment, expected_generation: 6 }), 11);
    expect(r3.code).toBe('ERR_SCENE_PREVIEW_STALE');
    // 内容漂移：同 generation、不同 commitment
    const r4 = controller.start(startInput(anchor, [], { expected_commitment: ok.expected_commitment.slice(0, -1) + (ok.expected_commitment.endsWith('0') ? '1' : '0'), expected_generation: 7 }), 11);
    expect(r4.code).toBe('ERR_SCENE_PREVIEW_STALE');
    // 第二次短收口 P0-2：投影 CAS——承诺正确但送达集合与执行投影不一致 → 同样拒绝
    const r5 = controller.start(startInput(anchor, [], {
      expected_commitment: ok.expected_commitment,
      expected_generation: 7,
      expected_projection: { delivered_ids: ['b0000000-0000-4000-8000-000000000009'] },
    }), 11);
    expect(r5.code).toBe('ERR_SCENE_PREVIEW_STALE');
    // Worker 启动次数必须为 0，且不产生任何 run
    expect(worker.calls.length).toBe(0);
  });

  it('第二次短收口 P0-2：ScenePreview 在启动前暴露投影预算（送达/阻断/字节），且不建会话不启 Worker', () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const worker = fakeWorker(workerResult([{ id: 'o1', type: 'slide', title: '大纲', description: 'd', key_points: [], order: 1 }]));
    const { controller } = setup(worker, store);
    const p = controller.preview({ scene_id: 'learning-room', anchor_unit_id: anchor, selected_ids: [] }, 11);
    expect(p.ok).toBe(true);
    expect(p.context_package.selection_commitment).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(p.projection.delivered_ids).toEqual([anchor]);
    expect(p.projection.delivered_count).toBe(1);
    expect(p.projection.blocked_items).toEqual([]);
    expect(p.projection.total_bytes).toBeGreaterThan(0);
    expect(p.projection.max_bytes).toBe(SCENE_PROJECTION_MAX_BYTES);
    // 只读：不启 Worker、不产生任何 run
    expect(worker.calls.length).toBe(0);
    expect(controller.status({ run_id: 'anything' }, 11).code).toBe('ERR_SCENE_RUN_UNKNOWN');
  });

  it('第二次短收口 P0-2：单项正文超投影预算 → blocked（完整送达或阻断，不做静默截断）', async () => {
    const store = makeStore();
    const anchor = uid(1);
    const huge = uid(2);
    store.objects.set(anchor, unit(anchor));
    // ~300KB 正文：远超 256KB 投影总预算 → 必须阻断，不得截断后送达
    store.objects.set(huge, unit(huge, { content: '超长'.repeat(150000) }));
    const worker = fakeWorker(workerResult([{ id: 'o1', type: 'slide', title: '大纲', description: 'd', key_points: [], order: 1 }]));
    const { controller } = setup(worker, store);
    const started = controller.start(startInput(anchor, [huge], expectedFor(store, anchor, [huge], [anchor])), 11);
    expect(started.ok).toBe(true);
    expect(started.projection.delivered_count).toBe(1);
    expect(started.projection.blocked_items.map((b: Record<string, any>) => b.object_id)).toEqual([huge]);
    expect(started.projection.blocked_items[0].reason_code).toBe('SCENE_PROJECTION_BUDGET_EXCEEDED');
    await flush();
    const st = controller.status({ run_id: started.run_id }, 11);
    expect(st.candidates.length).toBeGreaterThan(0);
    // 被阻断条目不得进入任何候选的 source_refs（Worker 根本没收到它）
    for (const c of st.candidates) expect(c.source_refs).not.toContain(huge);
    // Worker 收到的投影里也没有它
    const projection = (worker.calls[0] as Record<string, any>).request.projection as { items: Array<{ object_id: string }> };
    expect(projection.items.map((i) => i.object_id)).toEqual([anchor]);
  });

  it('锚点不可用/未知场景 → fail-closed，Worker 启动次数为 0', () => {
    const store = makeStore();
    const worker = fakeWorker(workerResult([]));
    const { controller } = setup(worker, store);
    expect(controller.start(startInput(uid(404), []), 11).code).toBe('ERR_SCENE_CONTEXT_PACKAGE');
    expect(controller.start({ scene_id: 'world-room', anchor_unit_id: uid(1), selected_ids: [] }, 11).code).toBe('ERR_SCENE_UNKNOWN');
    expect(worker.calls.length).toBe(0);
  });

  it('超过 12 项的显式选择进入 blocked，不静默截断；候选来源只含实际送达条目', async () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const extras: string[] = [];
    for (let i = 2; i <= 16; i += 1) {
      const id = uid(i);
      store.objects.set(id, unit(id));
      extras.push(id);
    }
    const { controller } = setup(fakeWorker(workerResult([
      { id: 'o1', type: 'slide', title: '大纲', description: 'd', key_points: [], order: 1 },
    ])), store);
    const all = [anchor, ...extras];
    // 投影 CAS：expected_projection 必须等于 CP 阻断后的实际送达集合（anchor+前 11 项）
    const started = controller.start(startInput(anchor, extras, expectedFor(store, anchor, extras, [anchor, ...extras.slice(0, 11)])), 11);
    expect(started.ok).toBe(true);
    expect(started.context_package.selected_count).toBe(12);
    expect(started.context_package.blocked_items.length).toBe(4);
    expect(started.projection.delivered_count).toBe(12);
    await flush();
    const st = controller.status({ run_id: started.run_id }, 11);
    expect(st.candidates.length).toBe(1);
    const refs: string[] = st.candidates[0].source_refs;
    expect(refs.length).toBe(12);
    // source_refs 不得包含被阻断（未送达）的条目
    const blockedIds = started.context_package.blocked_items.map((b: Record<string, any>) => b.object_id);
    for (const id of blockedIds) expect(refs).not.toContain(id);
    for (const id of refs) expect(all).toContain(id);
  });

  it('同一窗口并发第二个场景被拒（ERR_SCENE_BUSY）', () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const deferred: Array<(v: unknown) => void> = [];
    const worker = ((_req: Record<string, unknown>) => new Promise((resolve) => deferred.push(resolve))) as unknown as ReturnType<typeof fakeWorker>;
    const { controller } = setup(worker, store);
    const expected = expectedFor(store, anchor, []);
    const first = controller.start(startInput(anchor, [], expected), 11);
    expect(first.ok).toBe(true);
    const second = controller.start(startInput(anchor, [], expected), 11);
    expect(second.ok).toBe(false);
    expect(second.code).toBe('ERR_SCENE_BUSY');
  });

  it('裁决：接受/拒绝只记会话计数，不写内核；重复裁决 fail-closed', async () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const { controller } = setup(fakeWorker(workerResult([
      { id: 'o1', type: 'slide', title: '大纲', description: 'd1', key_points: [], order: 1 },
      { id: 'o2', type: 'quiz', title: '自测', description: 'd2', key_points: [], order: 2 },
    ])), store);
    const started = controller.start(startInput(anchor, [], expectedFor(store, anchor, [])), 11);
    await flush();
    const st = controller.status({ run_id: started.run_id }, 11);
    const accept = controller.decide({ run_id: started.run_id, candidate_id: st.candidates[0].candidate_id, decision: 'accept' }, 11);
    expect(accept.ok).toBe(true);
    expect(accept.decisions.accepted).toContain(st.candidates[0].candidate_id);
    const reject = controller.decide({ run_id: started.run_id, candidate_id: st.candidates[1].candidate_id, decision: 'reject' }, 11);
    expect(reject.ok).toBe(true);
    expect(reject.decisions.rejected).toContain(st.candidates[1].candidate_id);
    expect(controller.decide({ run_id: started.run_id, candidate_id: st.candidates[0].candidate_id, decision: 'accept' }, 11).code).toBe('ERR_SCENE_CANDIDATE_DECIDED');
    expect(controller.decide({ run_id: started.run_id, candidate_id: 'nope', decision: 'accept' }, 11).code).toBe('ERR_SCENE_CANDIDATE_UNKNOWN');
    // 不写 kernel：store 无新增对象（本片不做晋升）
    expect(store.objects.size).toBe(1);
  });

  it('错窗口/未知 run → ERR_SCENE_RUN_UNKNOWN', async () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const { controller } = setup(fakeWorker(workerResult([{ id: 'o1', type: 'slide', title: '大纲', description: 'd', key_points: [], order: 1 }])), store);
    const started = controller.start(startInput(anchor, [], expectedFor(store, anchor, [])), 11);
    await flush();
    expect(controller.status({ run_id: started.run_id }, 22).code).toBe('ERR_SCENE_RUN_UNKNOWN');
    expect(controller.status({ run_id: 'run-nope' }, 11).code).toBe('ERR_SCENE_RUN_UNKNOWN');
    expect(controller.decide({ run_id: started.run_id, candidate_id: 'x', decision: 'accept' }, 22).code).toBe('ERR_SCENE_RUN_UNKNOWN');
  });

  it('已完成后再取消 → ERR_SCENE_RUN_NOT_RUNNING', async () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const { controller } = setup(fakeWorker(workerResult([])), store);
    const started = controller.start(startInput(anchor, [], expectedFor(store, anchor, [])), 11);
    await flush();
    expect(controller.status({ run_id: started.run_id }, 11).status).toBe('completed');
    expect(controller.cancel({ run_id: started.run_id }, 11).code).toBe('ERR_SCENE_RUN_NOT_RUNNING');
  });

  it('closeout P0-2：Worker 自报 engine 与宿主验真不符 → ERR_SCENE_WORKER_RESULT_INVALID，零候选', async () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const { controller } = setup(fakeWorker(workerResult([
      { id: 'o1', type: 'slide', title: '伪造引擎的大纲', description: 'd', key_points: [], order: 1 },
    ], { commit_sha: 'f'.repeat(40) })), store);
    const started = controller.start(startInput(anchor, [], expectedFor(store, anchor, [])), 11);
    await flush();
    const st = controller.status({ run_id: started.run_id }, 11);
    expect(st.status).toBe('failed');
    expect(st.error_code).toBe('ERR_SCENE_WORKER_RESULT_INVALID');
    expect(st.candidates.length).toBe(0);
  });

  it('closeout P0-2：宿主未完成引擎验真（无 verifiedEngine）→ ERR_SCENE_ENGINE_DRIFT', async () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const outcome = workerResult([{ id: 'o1', type: 'slide', title: '大纲', description: 'd', key_points: [], order: 1 }]);
    delete (outcome as Record<string, unknown>).verifiedEngine;
    const { controller } = setup(fakeWorker(outcome), store);
    const started = controller.start(startInput(anchor, [], expectedFor(store, anchor, [])), 11);
    await flush();
    const st = controller.status({ run_id: started.run_id }, 11);
    expect(st.status).toBe('failed');
    expect(st.error_code).toBe('ERR_SCENE_ENGINE_DRIFT');
    expect(st.candidates.length).toBe(0);
  });

  it('Worker 失败：稳定错误码、零候选；退出回执 failed', async () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const { controller } = setup(fakeWorker({
      pid: 12345,
      verifiedEngine: verifiedEngine(),
      result: { version: 'gp-scene-worker-result-v1', status: 'failed', error_code: 'ERR_SCENE_PROMPT_ASSETS', engine: verifiedEngine(), outlines: [] },
    }), store);
    const started = controller.start(startInput(anchor, [], expectedFor(store, anchor, [])), 11);
    await flush();
    const st = controller.status({ run_id: started.run_id }, 11);
    expect(st.status).toBe('failed');
    expect(st.error_code).toBe('ERR_SCENE_PROMPT_ASSETS');
    expect(st.candidates.length).toBe(0);
    const exited = await controller.exit({ run_id: started.run_id }, 11);
    expect(exited.ok).toBe(true);
    expect(exited.receipt.status).toBe('failed');
    expect(exited.receipt.error_code).toBe('ERR_SCENE_PROMPT_ASSETS');
  });

  it('Worker 宿主拒绝（vendor 未配置）不崩溃：会话按失败收敛', async () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const { controller } = setup(fakeWorker(null, new Error('ERR_SCENE_ENGINE_UNAVAILABLE')), store);
    const started = controller.start(startInput(anchor, [], expectedFor(store, anchor, [])), 11);
    expect(started.ok).toBe(true);
    await flush();
    const st = controller.status({ run_id: started.run_id }, 11);
    expect(st.status).toBe('failed');
    expect(st.error_code).toBe('ERR_SCENE_ENGINE_UNAVAILABLE');
    expect(st.candidates.length).toBe(0);
  });

  it('closeout P1-2：Worker 启动同步异常也收敛（票据已消费，会话必须落终态）', () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const throwingWorker = (() => {
      throw new Error('ERR_SCENE_ENGINE_DRIFT');
    }) as unknown as ReturnType<typeof fakeWorker>;
    const { controller } = setup(throwingWorker, store);
    const started = controller.start(startInput(anchor, [], expectedFor(store, anchor, [])), 11);
    expect(started.ok).toBe(true);
    expect(started.status).toBe('failed');
    expect(started.error_code).toBe('ERR_SCENE_ENGINE_DRIFT');
  });

  it('退出（按 run_id）生成 SceneReceipt：权限收敛 + 计数完整 + 无正文路径密钥', async () => {
    const store = makeStore();
    const anchor = uid(1);
    const other = uid(2);
    store.objects.set(anchor, unit(anchor));
    store.objects.set(other, unit(other));
    const { controller } = setup(fakeWorker(workerResult([
      { id: 'o1', type: 'slide', title: '大纲', description: 'd1', key_points: ['k1'], order: 1 },
      { id: 'o2', type: 'quiz', title: '自测', description: 'd2', key_points: ['k2'], order: 2 },
    ])), store);
    const started = controller.start(startInput(anchor, [other], expectedFor(store, anchor, [other])), 11);
    await flush();
    const st = controller.status({ run_id: started.run_id }, 11);
    controller.decide({ run_id: started.run_id, candidate_id: st.candidates[0].candidate_id, decision: 'accept' }, 11);
    controller.decide({ run_id: started.run_id, candidate_id: st.candidates[1].candidate_id, decision: 'reject' }, 11);
    const exited = await controller.exit({ run_id: started.run_id }, 11);
    expect(exited.ok).toBe(true);
    const receipt = exited.receipt;
    expect(receipt.version).toBe('gp-scene-receipt-v1');
    expect(receipt.status).toBe('completed');
    expect(receipt.candidates_emitted).toBe(2);
    expect(receipt.candidates_accepted).toBe(1);
    expect(receipt.candidates_rejected).toBe(1);
    expect(receipt.tickets_issued).toBe(1);
    expect(receipt.tickets_consumed).toBe(1);
    expect(receipt.tickets_revoked).toBe(0);
    expect(receipt.worker_evidence.pid).toBe(99999);
    expect(receipt.audit_ids.length).toBe(1);
    expect(receipt.temporary_permissions_revoked).toBe(true);
    const text = JSON.stringify(receipt);
    expect(text).not.toContain('间隔重复');
    expect(text).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(text).not.toMatch(/api[_-]?key/i);
    // 权限收敛：退出后 run 不再可访问
    expect(controller.status({ run_id: started.run_id }, 11).code).toBe('ERR_SCENE_RUN_UNKNOWN');
    // 幂等出口：重复退出返回同一份最终回执
    const exited2 = await controller.exit({ run_id: started.run_id }, 11);
    expect(exited2.ok).toBe(true);
    expect(exited2.receipt.receipt_id).toBe(receipt.receipt_id);
  });

  it('第二次短收口 P0-1：异常 Worker 未退出 → TERMINATION_PENDING 不签回执；真实退出后监督收敛签 cancelled', async () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    let settle: (value: unknown) => void = () => undefined;
    const worker = ((_req: Record<string, unknown>) => new Promise((resolve) => { settle = resolve; })) as unknown as ReturnType<typeof fakeWorker>;
    // 注入真实宽限计时：宽限到点而子进程未退出时，退出通道必须返回 TERMINATION_PENDING，
    // 绝不签发 temporary_permissions_revoked=true 的回执（权限收敛以真实退出为前提）。
    const { controller } = setup(worker, store, (ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const started = controller.start(startInput(anchor, [], expectedFor(store, anchor, [])), 11);
    expect(controller.status({ run_id: started.run_id }, 11).status).toBe('running');
    const exited = await controller.exit({ run_id: started.run_id }, 11);
    expect(exited.ok).toBe(false);
    expect(exited.code).toBe('ERR_SCENE_WORKER_TERMINATION_PENDING');
    // 仍未收敛：状态保持 running，且拿不到回执
    expect(controller.status({ run_id: started.run_id }, 11).status).toBe('running');
    // 子进程真实退出（宿主 promise 落定为 cancelled 结果）→ 后台监督收敛
    settle({
      pid: 4242,
      verifiedEngine: verifiedEngine(),
      result: { version: 'gp-scene-worker-result-v1', status: 'cancelled', engine: verifiedEngine(), outlines: [] },
    });
    await flush();
    // 监督收敛后，退出通道经幂等出口返回最终回执（cancelled、零候选、权限收敛为真）
    const exited2 = await controller.exit({ run_id: started.run_id }, 11);
    expect(exited2.ok).toBe(true);
    expect(exited2.receipt.status).toBe('cancelled');
    expect(exited2.receipt.candidates_emitted).toBe(0);
    expect(exited2.receipt.temporary_permissions_revoked).toBe(true);
    expect(controller.status({ run_id: started.run_id }, 11).code).toBe('ERR_SCENE_RUN_UNKNOWN');
  });

  it('第三次短收口 P0：验真期取消（未 spawn，pid=-1）→ Receipt cancelled、worker_evidence=null、error_code=null', async () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    // 引擎验真已完成（verifiedEngine 在场），但用户在 spawn 前取消 → 宿主返回 pid=-1 的取消结果
    const worker = fakeWorker({
      pid: -1,
      verifiedEngine: verifiedEngine(),
      cancelled: true,
      result: { version: 'gp-scene-worker-result-v1', status: 'cancelled', error_code: null, engine: verifiedEngine(), outlines: [] },
    });
    const { controller } = setup(worker, store);
    const started = controller.start(startInput(anchor, [], expectedFor(store, anchor, [])), 11);
    expect(started.ok).toBe(true);
    await flush();
    const st = controller.status({ run_id: started.run_id }, 11);
    expect(st.status).toBe('cancelled');
    expect(st.error_code).toBeNull();
    expect(st.worker_evidence).toBeNull();
    const exited = await controller.exit({ run_id: started.run_id }, 11);
    expect(exited.ok).toBe(true);
    const receipt = exited.receipt;
    // SceneReceiptSchema 要求 pid 为正整数：未 spawn 的取消不得伪造 PID，worker_evidence 必须保持 null
    expect(receipt.status).toBe('cancelled');
    expect(receipt.worker_evidence).toBeNull();
    expect(receipt.error_code).toBeNull();
    expect(receipt.candidates_emitted).toBe(0);
    expect(receipt.temporary_permissions_revoked).toBe(true);
    expect(controller.status({ run_id: started.run_id }, 11).code).toBe('ERR_SCENE_RUN_UNKNOWN');
  });

  it('第三次短收口 P0：spawn 失败且无 PID → Receipt 可合法签发，不伪造 Worker 证据', async () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const { controller } = setup(fakeWorker(null, new Error('ERR_SCENE_WORKER_FAILED')), store);
    const started = controller.start(startInput(anchor, [], expectedFor(store, anchor, [])), 11);
    expect(started.ok).toBe(true);
    await flush();
    const st = controller.status({ run_id: started.run_id }, 11);
    expect(st.status).toBe('failed');
    expect(st.worker_evidence).toBeNull();
    const exited = await controller.exit({ run_id: started.run_id }, 11);
    expect(exited.ok).toBe(true);
    expect(exited.receipt.status).toBe('failed');
    expect(exited.receipt.worker_evidence).toBeNull();
    expect(exited.receipt.error_code).toBe('ERR_SCENE_WORKER_FAILED');
    expect(exited.receipt.temporary_permissions_revoked).toBe(true);
  });

  it('第三次短收口 P0：真实 spawn 后取消 → 正 PID 的 Worker 证据仍保留在回执', async () => {
    const store = makeStore();
    const anchor = uid(1);
    store.objects.set(anchor, unit(anchor));
    const worker = fakeWorker({
      pid: 424242,
      verifiedEngine: verifiedEngine(),
      cancelled: true,
      result: { version: 'gp-scene-worker-result-v1', status: 'cancelled', error_code: null, engine: verifiedEngine(), outlines: [] },
    });
    const { controller } = setup(worker, store);
    const started = controller.start(startInput(anchor, [], expectedFor(store, anchor, [])), 11);
    expect(started.ok).toBe(true);
    await flush();
    const exited = await controller.exit({ run_id: started.run_id }, 11);
    expect(exited.ok).toBe(true);
    expect(exited.receipt.status).toBe('cancelled');
    expect(exited.receipt.worker_evidence).not.toBeNull();
    expect(exited.receipt.worker_evidence.pid).toBe(424242);
    expect(exited.receipt.worker_evidence.commit_sha).toBe(OPENMAIC_PINNED_COMMIT_SHA);
    expect(exited.receipt.error_code).toBeNull();
  });
});
