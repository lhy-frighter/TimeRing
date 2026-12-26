/**
 * M5A 第一片 · AgentHarnessPort（供应商无关端口）+ Null/Fake + AgentGateway 骨架。
 *
 * 被测模块是 Electron 主进程侧的 CommonJS 文件（electron/lib/agent-runtime/*）。
 * 与 d4 系列同模式：createRequire 按**真实路径**加载真实实现，不复制同构实现。
 * 路径：仓库根由 ../repo-root 推导，不依赖进程 cwd（npm workspaces 下 cwd 是包目录）。
 *
 * 验收要点（0015/0016 v2 + M5-AGENT-RUNTIME-HANDOFF）：
 *  - 端口方法集完整、无 pause/resume；能力分级四档；
 *  - Null fail-closed；Fake 确定性（无定时器/无 I/O）；
 *  - Gateway：schema 复验、空白名单拒工具、候选 commitment/scope 审查、
 *    步数上限、到期、终态语义、错误流→failed 回执。
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { ContextPackagePreviewSchema, CONTEXT_PACKAGE_PURPOSES } from '../services/context-package-compiler';
import { REPO_ROOT } from './repo-root';

const nodeRequire = createRequire(import.meta.url);
const RT = (...p: string[]) => join(REPO_ROOT, 'electron', 'lib', 'agent-runtime', ...p);

const port = nodeRequire(RT('harness-port.cjs'));
const { NullAgentHarness } = nodeRequire(RT('null-harness.cjs'));
const { FakeAgentHarness } = nodeRequire(RT('fake-harness.cjs'));
const { createAgentGateway: createRawGateway } = nodeRequire(RT('agent-gateway.cjs'));

/** Gateway 统一经 makeGateway 创建：kernel Schema 由调用方注入（单一权威，gateway 不内置第二份） */
function makeGateway(opts: Record<string, unknown> = {}) {
  return createRawGateway({ contextPackageSchema: ContextPackagePreviewSchema, contextPackagePurposes: CONTEXT_PACKAGE_PURPOSES, ...opts });
}

/** 可控时钟（数值毫秒） */
function makeClock(start = 1000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; }, get: () => t };
}

/** 构造可通过 kernel ContextPackagePreviewSchema 的合法上下文包 */
function makePkg(over: Record<string, unknown> = {}) {
  const anchorId = randomUUID();
  const selId = randomUUID();
  const base = {
    version: 'gp-context-package-v1',
    purpose: 'deliberation',
    anchor: { type: 'knowledge_unit', id: anchorId },
    generation: 3,
    selected_items: [
      { object_id: selId, object_type: 'knowledge_unit', reason: '用户显式选入', provenance_ids: [] as string[] },
    ],
    blocked_items: [] as Array<Record<string, unknown>>,
    budget: { max_items: 12, selected_count: 1 },
    selection_commitment: 'sha256:' + 'a'.repeat(64),
  };
  const merged = { ...base, ...over };
  return { pkg: merged, anchorId, selId };
}

function candFor(commitment: string, refIds: string[], over: Record<string, unknown> = {}) {
  return {
    candidate_type: 'insight',
    title: '候选标题',
    summary: '候选摘要',
    source_refs: refIds.map((object_id) => ({ object_id, object_type: 'knowledge_unit' })),
    selection_commitment: commitment,
    ...over,
  };
}

function makeReq(runId: string, contextPackage: unknown, over: Record<string, unknown> = {}) {
  return port.buildControlledTaskRequest({ runId, purpose: 'deliberation', contextPackage, now: () => 1000, ...over });
}

describe('harness-port 契约', () => {
  it('端口方法集 = 0015 八方法 + 0016 v2 resumeFromCheckpoint，且不含 pause/resume 裸方法', () => {
    expect(port.AGENT_HARNESS_PORT_METHODS).toEqual([
      'runTask', 'cancel', 'requestStopAfterStep', 'retryFromCheckpoint', 'resumeFromCheckpoint',
      'requestPermission', 'emitCandidate', 'getStatus', 'getExecutionReceipt',
    ]);
    expect(port.AGENT_HARNESS_PORT_METHODS).not.toContain('pause');
    expect(port.AGENT_HARNESS_PORT_METHODS).not.toContain('resume');
  });

  it('assertAgentHarness：缺方法报缺、实现齐备通过', () => {
    const missing = port.assertAgentHarness({});
    expect(missing.ok).toBe(false);
    expect(missing.missing).toHaveLength(9);
    const fake = new FakeAgentHarness({});
    expect(port.assertAgentHarness(fake).ok).toBe(true);
    expect(port.assertAgentHarness(new NullAgentHarness()).ok).toBe(true);
  });

  it('buildControlledTaskRequest：fail-closed 默认（无工具/无文件/断网/无凭据）+ 到期时间', () => {
    const { pkg } = makePkg();
    const req = makeReq('r1', pkg);
    expect(req.tool_allowlist).toEqual([]);
    expect(req.fs_scope).toEqual({ read: [], write: [] });
    expect(req.network).toEqual({ mode: 'deny', allowlist: [] });
    expect(req.credentials).toBe('none');
    expect(req.max_steps).toBe(24);
    expect(req.timeout_ms).toBe(120000);
    expect(req.expires_at).toBe(1000 + 120000);
    expect(req.context_package).toBe(pkg);
  });

  it('makeHarnessEvent：类型白名单 + seq 正整数 + ISO 时间', () => {
    expect(() => port.makeHarnessEvent('nope', 'r1', 1, {}, () => 1000)).toThrow();
    expect(() => port.makeHarnessEvent('run_started', 'r1', 0, {}, () => 1000)).toThrow();
    const ev = port.makeHarnessEvent('run_started', 'r1', 2, { a: 1 }, () => 1000);
    expect(ev).toMatchObject({ seq: 2, run_id: 'r1', type: 'run_started', payload: { a: 1 } });
    expect(ev.at).toBe(new Date(1000).toISOString());
  });
});

describe('NullAgentHarness：fail-closed 空实现', () => {
  it('能力清单全部 unsupported 且通过分级校验', () => {
    const n = new NullAgentHarness();
    expect(port.assertCapabilityManifest(n.capabilities).ok).toBe(true);
    for (const k of port.CAPABILITY_KEYS) expect(n.capabilities[k]).toBe('unsupported');
  });

  it('runTask 迭代即抛 ERR_AGENT_CAPABILITY_UNSUPPORTED；其余方法同样拒绝', async () => {
    const n = new NullAgentHarness();
    const { pkg } = makePkg();
    const req = makeReq('rn', pkg);
    await expect(async () => { for await (const _ of n.runTask(req)) { void _; } }).rejects.toMatchObject({ code: 'ERR_AGENT_CAPABILITY_UNSUPPORTED' });
    expect(() => n.cancel('rn')).toThrow();
    expect(() => n.requestStopAfterStep('rn')).toThrow();
    expect(() => n.retryFromCheckpoint('rn', 'cp')).toThrow();
    expect(() => n.resumeFromCheckpoint('rn', 'cp')).toThrow();
    expect(() => n.requestPermission('rn', {})).toThrow();
    expect(() => n.emitCandidate('rn', {})).toThrow();
    expect(() => n.getStatus('rn')).toThrow();
    expect(() => n.getExecutionReceipt('rn')).toThrow();
  });
});

describe('FakeAgentHarness：确定性脚本双', () => {
  it('candidate 步骤：run_started → candidate_emitted → run_finished，回执 finished', async () => {
    const { pkg, anchorId } = makePkg();
    const c = candFor(pkg.selection_commitment, [anchorId]);
    const fake = new FakeAgentHarness({ script: [{ type: 'candidate', candidate: c }] });
    const events = [];
    for await (const ev of fake.runTask(makeReq('rf', pkg))) events.push(ev);
    expect(events.map((e) => e.type)).toEqual(['run_started', 'candidate_emitted', 'run_finished']);
    const r = fake.getExecutionReceipt('rf');
    expect(r.status).toBe('finished');
    expect(r.steps_used).toBe(1);
    expect(r.candidates).toHaveLength(1);
  });

  it('tool_call 步骤产生 started/finished 事件并计入回执', async () => {
    const { pkg } = makePkg();
    const fake = new FakeAgentHarness({ script: [{ type: 'tool_call', tool: 'echo', args: { x: 1 }, result: 'ok' }] });
    const events = [];
    for await (const ev of fake.runTask(makeReq('rt', pkg))) events.push(ev);
    expect(events.map((e) => e.type)).toEqual(['run_started', 'tool_call_started', 'tool_call_finished', 'run_finished']);
    expect(fake.getExecutionReceipt('rt').tool_calls).toHaveLength(1);
  });

  it('permission：deny-all 拒绝、allow-all 授予，均有 requested 事件', async () => {
    const { pkg } = makePkg();
    const step = { type: 'permission', need: { kind: 'fs_read' } };
    const d = new FakeAgentHarness({ script: [step], permissionPolicy: 'deny-all' });
    const de = [];
    for await (const ev of d.runTask(makeReq('rd', pkg))) de.push(ev);
    expect(de.map((e) => e.type)).toEqual(['run_started', 'permission_requested', 'permission_denied', 'run_finished']);
    expect(d.getExecutionReceipt('rd').permissions[0].granted).toBe(false);
    const a = new FakeAgentHarness({ script: [step], permissionPolicy: 'allow-all' });
    const ae = [];
    for await (const ev of a.runTask(makeReq('ra', pkg))) ae.push(ev);
    expect(ae.map((e) => e.type)).toEqual(['run_started', 'permission_requested', 'permission_granted', 'run_finished']);
  });

  it('checkpoint + retry：失败后从检查点继续，换脚本可跑完，retry_count=1', async () => {
    const { pkg, anchorId } = makePkg();
    const fake = new FakeAgentHarness({ script: [{ type: 'checkpoint' }, { type: 'fail', code: 'ERR_X', message: 'boom' }] });
    const e1 = [];
    for await (const ev of fake.runTask(makeReq('rc', pkg))) e1.push(ev);
    expect(e1[e1.length - 1].type).toBe('run_failed');
    const cpId = e1.find((e) => e.type === 'checkpoint_saved').payload.checkpoint_id;
    fake.script = [{ type: 'checkpoint' }, { type: 'candidate', candidate: candFor(pkg.selection_commitment, [anchorId]) }];
    const e2 = [];
    for await (const ev of fake.retryFromCheckpoint('rc', cpId)) e2.push(ev);
    // 续跑从检查点的下一步开始（不再重复保存检查点）
    expect(e2.map((e) => e.type)).toEqual(['run_started', 'candidate_emitted', 'run_finished']);
    const r = fake.getExecutionReceipt('rc');
    expect(r.status).toBe('finished');
    expect(r.retry_count).toBe(1);
  });

  it('cancel 协作式中断：步骤边界生效，不再产出后续候选', async () => {
    const { pkg, anchorId } = makePkg();
    const c = candFor(pkg.selection_commitment, [anchorId]);
    const fake = new FakeAgentHarness({ script: [{ type: 'candidate', candidate: c }, { type: 'candidate', candidate: c }, { type: 'candidate', candidate: c }] });
    const it = fake.runTask(makeReq('rx', pkg));
    const e1 = await it.next(); // run_started
    const e2 = await it.next(); // candidate_emitted
    fake.cancel('rx');
    const e3 = await it.next(); // run_cancelled
    const e4 = await it.next(); // done
    expect(e1.value.type).toBe('run_started');
    expect(e2.value.type).toBe('candidate_emitted');
    expect(e3.value.type).toBe('run_cancelled');
    expect(e4.done).toBe(true);
    expect(fake.getExecutionReceipt('rx').candidates).toHaveLength(1);
  });

  it('stopAfterStep：停在下一步之后，不自动续跑', async () => {
    const { pkg, anchorId } = makePkg();
    const c = candFor(pkg.selection_commitment, [anchorId]);
    const fake = new FakeAgentHarness({ script: [{ type: 'candidate', candidate: c }, { type: 'candidate', candidate: c }] });
    fake.requestStopAfterStep('rs');
    const events = [];
    for await (const ev of fake.runTask(makeReq('rs', pkg))) events.push(ev);
    expect(events.map((e) => e.type)).toEqual(['run_started', 'candidate_emitted', 'stop_requested', 'run_stopped_after_step']);
    const r = fake.getExecutionReceipt('rs');
    expect(r.status).toBe('stopped_after_step');
    expect(r.steps_used).toBe(1);
    expect(r.candidates).toHaveLength(1);
  });

  it('emitCandidate 只做结构校验：缺 title / 承诺格式非法即抛', async () => {
    const fake = new FakeAgentHarness({});
    fake.runTask(makeReq('rv', makePkg().pkg)); // 建立 run 状态
    expect(() => fake.emitCandidate('rv', { title: 'x' })).toThrow();
    try {
      fake.emitCandidate('rv', { candidate_type: 't', title: 'x', summary: 'y', source_refs: [], selection_commitment: 'deadbeef' });
      expect.unreachable();
    } catch (e) {
      expect((e as { code?: string }).code).toBe('ERR_AGENT_CANDIDATE_INVALID');
    }
  });
});

describe('AgentGateway：编排不变量', () => {
  function gatewayWith(script: Array<Record<string, unknown>>, opts: Record<string, unknown> = {}) {
    const fake = new FakeAgentHarness({ script, permissionPolicy: 'deny-all' });
    const clock = makeClock(1000);
    const gw = makeGateway({ harness: fake, now: clock.now, ...opts });
    return { fake, clock, gw };
  }

  it('未注入 kernel Schema/目的清单 → fail-closed 拒绝创建 gateway（单一权威不内置第二份）', () => {
    const fake = new FakeAgentHarness({ script: [] });
    expect(() => createRawGateway({ harness: fake })).toThrow();
    try {
      createRawGateway({ harness: fake });
      expect.unreachable();
    } catch (e) {
      expect((e as { code?: string }).code).toBe('ERR_PAYLOAD');
    }
  });

  it('happy path：候选信封携带 context_package_ref 可回溯', async () => {
    const { pkg, anchorId } = makePkg();
    const { gw, fake } = gatewayWith([{ type: 'candidate', candidate: candFor(pkg.selection_commitment, [anchorId]) }]);
    const s = gw.startSession({ purpose: 'deliberation', contextPackage: pkg });
    const receipt = await s.promise;
    expect(receipt.status).toBe('finished');
    expect(receipt.purpose).toBe('deliberation');
    expect(receipt.candidates).toHaveLength(1);
    expect(receipt.candidates[0].context_package_ref).toEqual({
      version: 'gp-context-package-v1',
      selection_commitment: pkg.selection_commitment,
      generation: 3,
      anchor_id: pkg.anchor.id,
    });
    expect(receipt.harness_capabilities).toBeTruthy();
    expect(fake.getEvents(s.run_id).length).toBeGreaterThan(0);
  });

  it('上下文包必须过 kernel Schema：坏版本包直接 ERR_PAYLOAD，引擎不被启动', async () => {
    const { pkg } = makePkg();
    const { gw, fake } = gatewayWith([]);
    const bad = { ...pkg, version: 'not-the-right-version' };
    expect(() => gw.startSession({ purpose: 'deliberation', contextPackage: bad })).toThrow();
    try {
      gw.startSession({ purpose: 'deliberation', contextPackage: bad });
    } catch (e) {
      expect((e as { code?: string }).code).toBe('ERR_PAYLOAD');
    }
    expect(fake.getEvents('whatever')).toHaveLength(0);
    expect(fake.getExecutionReceipt('whatever')).toBeNull();
  });

  it('purpose 必须在白名单内', () => {
    const { pkg } = makePkg();
    const { gw } = gatewayWith([]);
    expect(() => gw.startSession({ purpose: 'auto_execute', contextPackage: pkg })).toThrow();
  });

  it('候选 commitment 不匹配 → 拒收（不致命），run 仍 finished', async () => {
    const { pkg, anchorId } = makePkg();
    const bad = candFor('sha256:' + 'b'.repeat(64), [anchorId]);
    const { gw } = gatewayWith([{ type: 'candidate', candidate: bad }]);
    const s = gw.startSession({ purpose: 'deliberation', contextPackage: pkg });
    const receipt = await s.promise;
    expect(receipt.status).toBe('finished');
    expect(receipt.candidates).toHaveLength(0);
    expect(receipt.rejected_candidates).toHaveLength(1);
    expect(receipt.rejected_candidates[0].reason).toBe('commitment_mismatch');
  });

  it('候选引用包外对象 → source_ref_out_of_scope 拒收', async () => {
    const { pkg, anchorId } = makePkg();
    const outsider = randomUUID();
    const bad = candFor(pkg.selection_commitment, [anchorId, outsider]);
    const { gw } = gatewayWith([{ type: 'candidate', candidate: bad }]);
    const s = gw.startSession({ purpose: 'deliberation', contextPackage: pkg });
    const receipt = await s.promise;
    expect(receipt.candidates).toHaveLength(0);
    expect(receipt.rejected_candidates[0].reason).toBe('source_ref_out_of_scope');
  });

  it('空白名单下任何 tool_call = 硬失败 ERR_AGENT_TOOL_NOT_ALLOWED 并取消', async () => {
    const { pkg } = makePkg();
    const { gw, fake } = gatewayWith([{ type: 'tool_call', tool: 'read_file', args: {} }]);
    const s = gw.startSession({ purpose: 'deliberation', contextPackage: pkg });
    const receipt = await s.promise;
    expect(receipt.status).toBe('failed');
    expect(receipt.error_code).toBe('ERR_AGENT_TOOL_NOT_ALLOWED');
    expect(receipt.cancel_requested).toBe(true);
    const runReceipt = fake.getExecutionReceipt(s.run_id);
    expect(runReceipt.status).toBe('cancelled');
  });

  it('到期（timeout=0）：首个事件后立即 expired，零候选', async () => {
    const { pkg, anchorId } = makePkg();
    const { gw } = gatewayWith([{ type: 'candidate', candidate: candFor(pkg.selection_commitment, [anchorId]) }], { timeoutMs: 0 });
    const s = gw.startSession({ purpose: 'deliberation', contextPackage: pkg, timeoutMs: 0 });
    const receipt = await s.promise;
    expect(receipt.status).toBe('expired');
    expect(receipt.error_code).toBe('ERR_AGENT_EXPIRED');
    expect(receipt.candidates).toHaveLength(0);
    expect(receipt.event_count).toBe(1); // 仅 run_started
    expect(receipt.cancel_requested).toBe(true);
  });

  it('步数上限：达到 max_steps 后的步进事件触发 ERR_AGENT_STEP_LIMIT', async () => {
    const { pkg, anchorId } = makePkg();
    const c = candFor(pkg.selection_commitment, [anchorId]);
    const { gw } = gatewayWith(
      [{ type: 'candidate', candidate: c }, { type: 'candidate', candidate: c }],
      { maxSteps: 1 },
    );
    const s = gw.startSession({ purpose: 'deliberation', contextPackage: pkg, maxSteps: 1 });
    const receipt = await s.promise;
    expect(receipt.status).toBe('failed');
    expect(receipt.error_code).toBe('ERR_AGENT_STEP_LIMIT');
    expect(receipt.candidates).toHaveLength(1); // 第 1 个采纳，第 2 个被上限拦截
    expect(receipt.cancel_requested).toBe(true);
  });

  it('Null 引擎经 gateway：failed 回执透传 ERR_AGENT_CAPABILITY_UNSUPPORTED', async () => {
    const { pkg } = makePkg();
    const clock = makeClock(1000);
    const gw = makeGateway({ harness: new NullAgentHarness(), now: clock.now });
    const s = gw.startSession({ purpose: 'deliberation', contextPackage: pkg });
    const receipt = await s.promise;
    expect(receipt.status).toBe('failed');
    expect(receipt.error_code).toBe('ERR_AGENT_CAPABILITY_UNSUPPORTED');
  });

  it('事件 seq 不递增 → ERR_AGENT_EVENT_STREAM', async () => {
    const { pkg } = makePkg();
    const stub: Record<string, unknown> = {
      capabilities: { task_execution: 'project' },
      runTask: async function* () {
        const mk = (seq: number, type: string) => ({ seq, run_id: 'rbad', type, at: '2026-01-01T00:00:00.000Z', payload: {} });
        yield mk(1, 'run_started');
        yield mk(1, 'run_finished');
      },
      cancel: () => ({}),
      requestStopAfterStep: () => ({}),
      retryFromCheckpoint: () => { throw new Error('x'); },
      resumeFromCheckpoint: () => { throw new Error('x'); },
      requestPermission: () => false,
      emitCandidate: () => ({}),
      getStatus: () => ({}),
      getExecutionReceipt: () => null,
    };
    const clock = makeClock(1000);
    const gw = makeGateway({ harness: stub, now: clock.now });
    const s = gw.startSession({ purpose: 'deliberation', contextPackage: pkg });
    const receipt = await s.promise;
    expect(receipt.status).toBe('failed');
    expect(receipt.error_code).toBe('ERR_AGENT_EVENT_STREAM');
  });

  it('终态后仍有事件 → ERR_AGENT_EVENT_AFTER_TERMINAL', async () => {
    const { pkg } = makePkg();
    const stub: Record<string, unknown> = {
      capabilities: { task_execution: 'project' },
      runTask: async function* () {
        const mk = (seq: number, type: string) => ({ seq, run_id: 'r2', type, at: '2026-01-01T00:00:00.000Z', payload: {} });
        yield mk(1, 'run_finished');
        yield mk(2, 'candidate_emitted');
      },
      cancel: () => ({}),
      requestStopAfterStep: () => ({}),
      retryFromCheckpoint: () => { throw new Error('x'); },
      resumeFromCheckpoint: () => { throw new Error('x'); },
      requestPermission: () => false,
      emitCandidate: () => ({}),
      getStatus: () => ({}),
      getExecutionReceipt: () => null,
    };
    const clock = makeClock(1000);
    const gw = makeGateway({ harness: stub, now: clock.now });
    const s = gw.startSession({ purpose: 'deliberation', contextPackage: pkg });
    const receipt = await s.promise;
    expect(receipt.error_code).toBe('ERR_AGENT_EVENT_AFTER_TERMINAL');
    expect(receipt.status).toBe('failed');
  });

  it('流无终态即结束 → ERR_AGENT_STREAM_ENDED_EARLY', async () => {
    const { pkg } = makePkg();
    const stub: Record<string, unknown> = {
      capabilities: { task_execution: 'project' },
      runTask: async function* () {
        yield { seq: 1, run_id: 'r3', type: 'run_started', at: '2026-01-01T00:00:00.000Z', payload: {} };
      },
      cancel: () => ({}),
      requestStopAfterStep: () => ({}),
      retryFromCheckpoint: () => { throw new Error('x'); },
      resumeFromCheckpoint: () => { throw new Error('x'); },
      requestPermission: () => false,
      emitCandidate: () => ({}),
      getStatus: () => ({}),
      getExecutionReceipt: () => null,
    };
    const clock = makeClock(1000);
    const gw = makeGateway({ harness: stub, now: clock.now });
    const s = gw.startSession({ purpose: 'deliberation', contextPackage: pkg });
    const receipt = await s.promise;
    expect(receipt.error_code).toBe('ERR_AGENT_STREAM_ENDED_EARLY');
  });

  it('gateway 级 checkpoint 续跑：retry 后终态 finished，continuations 留痕', async () => {
    const { pkg, anchorId } = makePkg();
    const c = candFor(pkg.selection_commitment, [anchorId]);
    const fake = new FakeAgentHarness({ script: [{ type: 'checkpoint' }, { type: 'fail', code: 'ERR_X', message: 'boom' }] });
    const clock = makeClock(1000);
    const gw = makeGateway({ harness: fake, now: clock.now });
    const s = gw.startSession({ purpose: 'deliberation', contextPackage: pkg });
    const r1 = await s.promise;
    expect(r1.status).toBe('failed');
    expect(r1.checkpoints).toHaveLength(1);
    fake.script = [{ type: 'checkpoint' }, { type: 'candidate', candidate: c }];
    const r2 = await s.retryFromCheckpoint(r1.checkpoints[0].checkpoint_id);
    expect(r2.status).toBe('finished');
    expect(r2.candidates).toHaveLength(1);
    expect(r2.continuations).toEqual([{ mode: 'retry', checkpoint_id: r1.checkpoints[0].checkpoint_id, at: expect.any(String) }]);
  });
});
