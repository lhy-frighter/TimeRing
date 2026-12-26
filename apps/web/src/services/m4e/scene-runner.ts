/**
 * M4E · 场景运行器：FakeAgentHarness 的节拍（pace）包装 + AgentGateway 会话管理。
 *
 * - 仅存在于渲染端页面内存：不触网、不写内核、不注册任何 IPC 通道；
 * - PacedHarness 在事件之间插入固定间隔，让用户能看见步骤推进；
 * - pace 可用 globalThis.__M4E_PACE_MS__ 覆盖（E2E 用），默认 1200ms；
 * - 每次进入场景都新建一套 Fake/Gateway 实例，冷重启不会恢复任何运行。
 */
import { FakeAgentHarness } from '../../../../../electron/lib/agent-runtime/fake-harness.cjs';
import { createAgentGateway } from '../../../../../electron/lib/agent-runtime/agent-gateway.cjs';
import { ContextPackagePreviewSchema, CONTEXT_PACKAGE_PURPOSES } from '@growth-partner/kernel';
import type { ContextPackagePreview } from '@growth-partner/kernel';

function paceMs(): number {
  const g = globalThis as { __M4E_PACE_MS__?: number };
  const v = Number(g.__M4E_PACE_MS__);
  return Number.isFinite(v) && v >= 0 ? v : 1200;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** FakeAgentHarness 包装：保留端口全部方法，仅给事件流加节拍；权限/取消等即时透传。 */
export class PacedHarness {
  private inner: FakeAgentHarness;

  constructor(script: M4eFakeScriptStep[]) {
    this.inner = new FakeAgentHarness({ script, permissionPolicy: 'deny-all' });
  }

  get capabilities(): M4eCapabilityManifest {
    return this.inner.capabilities;
  }

  getEvents(runId: string): M4eHarnessEvent[] {
    return this.inner.getEvents(runId);
  }

  private async *paceStream(stream: AsyncGenerator<M4eHarnessEvent, void, unknown>): AsyncGenerator<M4eHarnessEvent, void, unknown> {
    let first = true;
    for await (const ev of stream) {
      if (!first) await sleep(paceMs());
      first = false;
      yield ev;
    }
  }

  runTask(request: M4eControlledTaskRequest): AsyncGenerator<M4eHarnessEvent, void, unknown> {
    return this.paceStream(this.inner.runTask(request));
  }

  retryFromCheckpoint(runId: string, checkpointId: string): AsyncGenerator<M4eHarnessEvent, void, unknown> {
    return this.paceStream(this.inner.retryFromCheckpoint(runId, checkpointId));
  }

  resumeFromCheckpoint(runId: string, checkpointId: string): AsyncGenerator<M4eHarnessEvent, void, unknown> {
    return this.paceStream(this.inner.resumeFromCheckpoint(runId, checkpointId));
  }

  cancel(runId: string): void {
    return this.inner.cancel(runId);
  }

  requestStopAfterStep(runId: string): void {
    return this.inner.requestStopAfterStep(runId);
  }

  requestPermission(runId: string, need: Record<string, unknown>): boolean {
    return this.inner.requestPermission(runId, need);
  }

  emitCandidate(runId: string, candidate: unknown): unknown {
    return this.inner.emitCandidate(runId, candidate);
  }

  getStatus(runId: string): M4eHarnessRunReceipt | null {
    return this.inner.getStatus(runId);
  }

  getExecutionReceipt(runId: string): M4eHarnessRunReceipt | null {
    return this.inner.getExecutionReceipt(runId);
  }
}

export interface M4eSceneRuntime {
  sceneId: string;
  runId: string | null;
  startedAt: string | null;
  harness: PacedHarness;
  gateway: ReturnType<typeof createAgentGateway>;
  handle: M4eSessionHandle | null;
}

export function createSceneRuntime(sceneId: string, script: M4eFakeScriptStep[]): M4eSceneRuntime {
  const harness = new PacedHarness(script);
  const gateway = createAgentGateway({
    harness,
    // 单一权威：Context Package 校验只来自 kernel（渲染端直接引源码，主进程侧未来从 vendor bundle 注入）
    contextPackageSchema: ContextPackagePreviewSchema,
    contextPackagePurposes: CONTEXT_PACKAGE_PURPOSES,
  });
  return { sceneId, runId: null, startedAt: null, harness, gateway, handle: null };
}

/** 启动一次 Fake 运行；同一 runtime 已有未结束会话时拒绝重复启动。 */
export function startSceneRun(runtime: M4eSceneRuntime, purpose: ContextPackagePreview['purpose'], contextPackage: unknown): M4eSessionHandle {
  if (runtime.handle) {
    const prev = runtime.handle.getStatus();
    if (prev && prev.status === 'running') {
      throw new Error('M4E scene already has a running fake session; exit or cancel first');
    }
  }
  const handle = runtime.gateway.startSession({ purpose, contextPackage });
  runtime.runId = handle.run_id;
  runtime.handle = handle;
  runtime.startedAt = new Date().toISOString();
  return handle;
}
