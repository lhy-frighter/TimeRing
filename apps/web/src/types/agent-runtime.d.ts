/**
 * M4E · electron/lib/agent-runtime 两个 CJS 模块的渲染端最小类型声明。
 *
 * 仅覆盖 M4E 场景原型（ScenePrototypePage / scene-runner）用到的面；
 * 真实契约以 CJS 文件内注释与 scripts/verify-m5-agent-port.cjs 静态门为准。
 * 共享形状放全局（本文件无顶层 import/export，即全局脚本声明），
 * 两个通配模块声明各自导出其成员。
 */

interface M4eCapabilityManifest {
  [key: string]: string;
}

interface M4eControlledTaskRequest {
  run_id: string;
  purpose: string;
  context_package: unknown;
  tool_allowlist: string[];
  fs_scope: { read: string[]; write: string[] };
  network: { mode: string; allowlist: string[] };
  credentials: string;
  timeout_ms: number;
  max_steps: number;
  expires_at: number;
}

interface M4eHarnessEvent {
  seq: number;
  run_id: string;
  type: string;
  at: string;
  payload: Record<string, unknown>;
}

interface M4eHarnessRunReceipt {
  run_id: string;
  status: string;
  steps_used: number;
  tool_calls: unknown[];
  permissions: unknown[];
  candidates: unknown[];
  checkpoints: unknown[];
  retry_count?: number;
  resume_count?: number;
  error_code?: string | null;
  error_message?: string | null;
}

interface M4eFakeScriptStep {
  type: 'candidate' | 'tool_call' | 'permission' | 'checkpoint' | 'fail';
  candidate?: {
    candidate_type: string;
    title: string;
    summary: string;
    source_refs: { object_id: string; object_type: string }[];
    selection_commitment: string;
  };
  tool?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  need?: Record<string, unknown>;
  code?: string;
  message?: string;
}

interface M4eEnvelope {
  candidate_type: string;
  title: string;
  summary: string;
  source_refs: { object_id: string; object_type: string }[];
  context_package_ref: { version: string; selection_commitment: string; generation: number; anchor_id: string };
  received_at: string;
}

interface M4eSessionReceipt {
  run_id: string;
  purpose: string;
  status: string;
  anchor: { type: string; id: string };
  generation: number;
  selection_commitment: string;
  started_at: string | null;
  finished_at: string | null;
  steps_used: number;
  max_steps: number;
  event_count: number;
  tool_calls: Array<{ tool?: string; at: string }>;
  permissions: Array<{ type: string; need?: unknown; at: string }>;
  candidates: M4eEnvelope[];
  rejected_candidates: Array<{ candidate: unknown; reason: string; at: string }>;
  checkpoints: Array<{ checkpoint_id?: string; step_index?: number; at: string }>;
  continuations: Array<{ mode: string; checkpoint_id?: string; at: string }>;
  error_code: string | null;
  error_message: string | null;
  cancel_requested: boolean;
  harness_capabilities: M4eCapabilityManifest | null;
}

interface M4eSessionHandle {
  run_id: string;
  request: M4eControlledTaskRequest;
  /** 当前消费相位的回执 Promise（续跑后自动指向续跑相位） */
  readonly promise: Promise<M4eSessionReceipt>;
  cancel(): void;
  requestStopAfterStep(): void;
  retryFromCheckpoint(checkpointId: string): Promise<M4eSessionReceipt>;
  resumeFromCheckpoint(checkpointId: string): Promise<M4eSessionReceipt>;
  getStatus(): {
    run_id: string;
    status: string;
    steps_used: number;
    event_count: number;
    candidates: number;
    rejected_candidates: number;
    error_code: string | null;
  };
  getReceipt(): M4eSessionReceipt;
}

declare module '*/fake-harness.cjs' {
  export class FakeAgentHarness {
    constructor(opts?: { script?: M4eFakeScriptStep[]; permissionPolicy?: 'deny-all' | 'allow-all'; now?: () => number | Date });
    capabilities: M4eCapabilityManifest;
    script: M4eFakeScriptStep[];
    runTask(request: M4eControlledTaskRequest): AsyncGenerator<M4eHarnessEvent, void, unknown>;
    cancel(runId: string): void;
    requestStopAfterStep(runId: string): void;
    retryFromCheckpoint(runId: string, checkpointId: string): AsyncGenerator<M4eHarnessEvent, void, unknown>;
    resumeFromCheckpoint(runId: string, checkpointId: string): AsyncGenerator<M4eHarnessEvent, void, unknown>;
    requestPermission(runId: string, need: Record<string, unknown>): boolean;
    emitCandidate(runId: string, candidate: unknown): unknown;
    getStatus(runId: string): M4eHarnessRunReceipt | null;
    getExecutionReceipt(runId: string): M4eHarnessRunReceipt | null;
    getEvents(runId: string): M4eHarnessEvent[];
  }
  export const STEP_TYPES: string[];
}

declare module '*/agent-gateway.cjs' {
  export function createAgentGateway(opts: {
    harness: unknown;
    now?: () => number | Date;
    timeoutMs?: number;
    maxSteps?: number;
    newId?: () => string;
    /** 单一权威：kernel 的 ContextPackagePreviewSchema 必须由调用方注入 */
    contextPackageSchema: { safeParse(value: unknown): { success: boolean; data?: unknown; error?: { issues: Array<{ path: (string | number)[]; message: string }> } } };
    contextPackagePurposes: readonly string[];
  }): { startSession(input: { purpose: string; contextPackage: unknown; timeoutMs?: number; maxSteps?: number }): M4eSessionHandle };
}
