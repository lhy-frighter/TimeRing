/**
 * scene-instances — P2-2 长期场景实例（客户端读模型与命令封装）。
 *
 * 契约 docs/SCENE-INSTANCE-CONTRACT.md v1：实例是「长期对象」（创建→进入→暂停/重开→
 * 关闭），与运行摘要同存独立文件 growth-data/scene-instances.json（主进程单一写者），
 * 不进 kernel 正式对象账本，也不进 portable 导出。
 *
 * 本模块只做三件事：
 *   1. 类型（与 kernel scene-instance.ts 的 strict Schema 对齐，只读视图）；
 *   2. 稳定命令封装（instance_id / 时间戳 / 幂等键派生都由主进程盖章，客户端不传时钟）；
 *   3. 纯展示辅助（相位文案、可用性判断、运行状态文案、时间格式化）。
 *
 * 授权边界：运行归属由主进程登记（run_id → instance_id），renderer 自报的实例 ID
 * 不能凭空取得归属；进入与启动前的复核结论（scope_check）只做展示，不替代授权。
 */

export type SceneInstancePhase = 'draft' | 'active' | 'paused' | 'closed';

export type SceneInstancePurpose =
  | 'knowledge_review'
  | 'world_exploration'
  | 'external_signal_learning';

export type SceneCadenceKind = 'manual' | 'daily' | 'weekly';

export type SceneRunStatus =
  | 'running'
  | 'completed'
  | 'stopped'
  | 'cancelled'
  | 'failed'
  | 'interrupted';

export type SceneRunKind = 'agent_run' | 'scene_run';

export interface SceneMaterialAuthorization {
  document_id: string;
  authorized_at: string;
  source_digest: string | null;
}

export interface SceneCapabilityBinding {
  capability_id: string;
  capability_version: string;
  bound_at: string;
}

/** P12 / 2A：场景级来源授权（只绑身份/范围，不含正文）。 */
export interface SceneSourceAuthorization {
  source_id: string;
  content_version: string;
  scopes: string[];
  authorized_at: string;
}

/** P12 / 2A：来源授权摘要（预览与回执逐字一致，不含正文）。 */
export interface SceneSourceContextEntry {
  source_id: string;
  version: string;
  scopes: string[];
  item_count: number;
  constraint_count: number;
  digest: string;
}

/** P13：场景级个人认识授权（只绑身份与版本，不含正文）。 */
export interface SceneModelAuthorization {
  model_id: string;
  version: number;
  authorized_at: string;
  /**
   * 授权时冻结的支持证据集合（P13 收口）。擦除闭包按成员移除会让「证据被擦掉」
   * 在 model 对象上不留痕，所以授权时必须把证据集合存进实例，启动前逐条比对。
   */
  evidence_ids: string[];
}

/** P13：个人认识授权摘要（预览与回执逐字一致，不含正文）。 */
export interface SceneModelContextEntry {
  model_id: string;
  version: number;
  dimension: string;
  scope: string | null;
  content_digest: string;
  supporting_evidence_ids: string[];
  counter_evidence_count: number;
  reason: string;
}

/** P13 收口卡 2：一条由已授权且适用的认识实际推导的本地建议（只给用户看，不外发）。 */
export interface SceneModelSuggestionView {
  model_id: string;
  version: number;
  dimension: string;
  scope: string | null;
  suggestion: string;
  applicability_reason: string;
  content_digest: string;
  supporting_evidence_ids: string[];
}

export interface SceneCadence {
  enabled: boolean;
  kind: SceneCadenceKind;
  weekday: number | null;
  note: string;
}

export interface SceneOutcomeRefs {
  action_ids: string[];
  reflection_ids: string[];
  knowledge_ids: string[];
}

export interface SceneInstanceChangeLogEntry {
  seq: number;
  at: string;
  actor: 'user' | 'system';
  intent: 'create' | 'update' | 'enter' | 'pause' | 'resume' | 'close';
  fields: string[];
  detail: string;
}

export interface SceneInstance {
  instance_id: string;
  title: string;
  purpose: SceneInstancePurpose;
  phase: SceneInstancePhase;
  goal_text: string;
  material_authorizations: SceneMaterialAuthorization[];
  capability_bindings: SceneCapabilityBinding[];
  source_authorizations: SceneSourceAuthorization[];
  /** P13：场景级个人认识授权（身份+版本，正交于资料/能力/来源）。 */
  model_authorizations: SceneModelAuthorization[];
  cadence: SceneCadence;
  outcome_refs: SceneOutcomeRefs;
  last_entered_at: string | null;
  entry_count: number;
  created_at: string;
  updated_at: string;
  revision: number;
  change_log: SceneInstanceChangeLogEntry[];
  closed_at: string | null;
  close_reason: string;
  failure_note: string | null;
}

export interface SceneRunScopeSummary {
  request_digest: string | null;
  /** 本次运行请求的能力（参与范围）。 */
  capability_ids: string[];
  /** 实例登记的资料份数（配置数，不等于实际送达）。 */
  material_count: number;
  selection_commitment: string | null;
  projection_commitment: string | null;
  /** 配置数：实例当时登记了几份资料。 */
  configured_material_count: number;
  /** 实际送达：宿主真正带正文外发的知识条目数（来自投影）。 */
  delivered_knowledge_count: number;
  /** 实际调用：宿主真正执行过的能力（如确定性过滤），不是「请求过」。 */
  invoked_capability_ids: string[];
  /** P12 / 2A：来源授权摘要（版本/范围/计数/digest，不含正文）。 */
  source_context: SceneSourceContextEntry[];
  /** P13：个人认识授权摘要（版本/范围/证据计数/digest，不含正文）。 */
  model_context: SceneModelContextEntry[];
}

/** 脱敏回执视图：只含状态、时间、范围与终态依据；正文/提示/密钥/候选内容不落盘。 */
export interface SceneRunReceiptView {
  status: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  model_mode: string;
  engine_verified: boolean;
  worker_pid: number | null;
  steps: { provider_requests: number; tool_calls: number };
  candidates: { emitted: number; accepted: number; rejected: number };
  permissions: { requested: number; denied: number; consumed: number };
  context: {
    anchor_id: string | null;
    generation: number;
    selection_commitment: string | null;
    delivered_count: number;
    blocked_count: number;
  };
  temp_dir_cleaned: boolean;
  error_code: string | null;
}

export interface SceneRunSummary {
  summary_id: string;
  instance_id: string;
  run_id: string;
  run_kind: SceneRunKind;
  status: SceneRunStatus;
  started_at: string;
  ended_at: string | null;
  steps: number;
  scope_summary: SceneRunScopeSummary;
  receipt_available: boolean;
  receipt_id: string | null;
  /** 落盘的脱敏回执视图（重启后可打开）；缺失为 null，界面如实显示「回执不可用」。 */
  receipt_view: SceneRunReceiptView | null;
  error_code: string | null;
  note: string;
}

export interface SceneScopeCheckCapability {
  capability_id: string;
  capability_version: string;
  status: string;
}

export interface SceneScopeCheckMaterial {
  document_id: string;
  status: string;
}

/** 运行前复核结论（Enter / AgentRunStart 成功后主进程回传，仅用于展示）。 */
export interface SceneScopeCheck {
  checked_at: string;
  capabilities: SceneScopeCheckCapability[];
  materials: SceneScopeCheckMaterial[];
}

export interface SceneInstanceCommandResult<T> {
  ok: boolean;
  code?: string;
  message?: string;
  instance?: SceneInstance;
  instances?: SceneInstance[];
  run_summaries?: SceneRunSummary[];
  scope_check?: SceneScopeCheck;
  existing?: boolean;
  changed?: boolean;
  data?: T;
}

type GpDataCommand = (cmd: {
  command: string;
  scope: string;
  input: unknown;
  idempotencyKey?: string;
}) => Promise<SceneInstanceCommandResult<unknown>>;

function gpCommand(): GpDataCommand {
  const api = (globalThis as unknown as {
    window?: { electronAPI?: { gpData?: { command?: GpDataCommand } } };
  }).window;
  const fn = api?.electronAPI?.gpData?.command;
  if (typeof fn !== 'function') {
    throw new Error('暂时无法读取长期场景，请在桌面应用中重试。');
  }
  return fn;
}

/** 统一命令封装：scope 固定 local；失败抛出带稳定码的错误，由调用方分流文案。 */
export async function sceneInstanceCommand<T = unknown>(
  command: string,
  input: unknown,
  idempotencyKey?: string,
): Promise<SceneInstanceCommandResult<T>> {
  const resp = await gpCommand()({ command, scope: 'local', input, idempotencyKey });
  if (!resp || typeof resp !== 'object' || resp.ok !== true) {
    const err = new Error((resp && resp.message) || '场景实例命令失败') as Error & { code?: string };
    err.code = (resp && resp.code) || 'ERR_SCENE_INSTANCE_INTERNAL';
    throw err;
  }
  return resp as SceneInstanceCommandResult<T>;
}

export interface CreateSceneInstanceInput {
  title: string;
  purpose: SceneInstancePurpose;
  goalText?: string;
  materialAuthorizations?: SceneMaterialAuthorization[];
  capabilityBindings?: SceneCapabilityBinding[];
  sourceAuthorizations?: SceneSourceAuthorization[];
  /** P13：创建时勾选的个人认识（只绑身份与当时版本）。 */
  modelAuthorizations?: SceneModelAuthorization[];
  cadence?: SceneCadence;
  /** 一次确定的创建语义提交一个键；重试须沿用同一键（幂等重放返回原实例） */
  idempotencyKey: string;
}

/** 创建：instance_id 由主进程按幂等键确定性派生，重放同键返回原实例（existing=true）。 */
export async function createSceneInstance(
  input: CreateSceneInstanceInput,
): Promise<{ instance: SceneInstance; existing: boolean }> {
  const resp = await sceneInstanceCommand('SceneInstanceCreate', {
    title: input.title,
    purpose: input.purpose,
    goal_text: input.goalText ?? '',
    material_authorizations: input.materialAuthorizations ?? [],
    capability_bindings: input.capabilityBindings ?? [],
    source_authorizations: input.sourceAuthorizations ?? [],
    model_authorizations: input.modelAuthorizations ?? [],
    cadence: input.cadence,
  }, input.idempotencyKey);
  if (!resp.instance) {
    throw Object.assign(new Error('创建场景实例未返回实例'), { code: 'ERR_SCENE_INSTANCE_INTERNAL' });
  }
  return { instance: resp.instance, existing: resp.existing === true };
}

export interface UpdateSceneInstanceInput {
  instanceId: string;
  baseRevision: number;
  title?: string;
  goalText?: string;
  appendMaterialAuthorizations?: SceneMaterialAuthorization[];
  appendCapabilityBindings?: SceneCapabilityBinding[];
  /** P12：追加来源授权（范围变化会让 active 退回草稿）。 */
  appendSourceAuthorizations?: SceneSourceAuthorization[];
  /** P12：移除来源授权（按 source_id）。 */
  removeSourceIds?: string[];
  /** P13：追加个人认识授权（范围变化会让 active 退回草稿）。 */
  appendModelAuthorizations?: SceneModelAuthorization[];
  /** P13：移除个人认识授权（按 model_id）。 */
  removeModelIds?: string[];
  /** 移除资料授权（范围变化会让 active 实例退回草稿，须重新进入复核）。 */
  removeMaterialDocumentIds?: string[];
  /** 解绑能力。 */
  removeCapabilityIds?: string[];
  /** 重绑能力版本（按新版本执行，旧版本不再被用）。 */
  rebindCapabilityVersions?: { capability_id: string; capability_version: string }[];
  cadence?: SceneCadence;
  appendOutcomeRefs?: Partial<SceneOutcomeRefs>;
  detail?: string;
}

export async function updateSceneInstance(
  input: UpdateSceneInstanceInput,
): Promise<{ instance: SceneInstance; changed: boolean }> {
  const resp = await sceneInstanceCommand('SceneInstanceUpdate', {
    instance_id: input.instanceId,
    base_revision: input.baseRevision,
    title: input.title,
    goal_text: input.goalText,
    append_material_authorizations: input.appendMaterialAuthorizations ?? [],
    append_capability_bindings: input.appendCapabilityBindings ?? [],
    append_source_authorizations: input.appendSourceAuthorizations ?? [],
    remove_source_ids: input.removeSourceIds ?? [],
    append_model_authorizations: input.appendModelAuthorizations ?? [],
    remove_model_ids: input.removeModelIds ?? [],
    remove_material_document_ids: input.removeMaterialDocumentIds ?? [],
    remove_capability_ids: input.removeCapabilityIds ?? [],
    rebind_capability_versions: input.rebindCapabilityVersions ?? [],
    cadence: input.cadence,
    append_outcome_refs: input.appendOutcomeRefs,
    detail: input.detail ?? '',
  });
  if (!resp.instance) {
    throw Object.assign(new Error('更新场景实例未返回实例'), { code: 'ERR_SCENE_INSTANCE_INTERNAL' });
  }
  return { instance: resp.instance, changed: resp.changed === true };
}

/** 进入：先做运行前复核（能力版本/停用、资料来源摘要），不通过则零状态变更并回实际原因。 */
export async function enterSceneInstance(
  instanceId: string,
  baseRevision: number,
): Promise<{ instance: SceneInstance; scopeCheck: SceneScopeCheck | null }> {
  const resp = await sceneInstanceCommand('SceneInstanceEnter', {
    instance_id: instanceId,
    base_revision: baseRevision,
  });
  if (!resp.instance) {
    throw Object.assign(new Error('进入场景实例未返回实例'), { code: 'ERR_SCENE_INSTANCE_INTERNAL' });
  }
  return { instance: resp.instance, scopeCheck: resp.scope_check ?? null };
}

export async function pauseSceneInstance(
  instanceId: string,
  baseRevision: number,
  reason = '',
): Promise<SceneInstance> {
  const resp = await sceneInstanceCommand('SceneInstancePause', {
    instance_id: instanceId,
    base_revision: baseRevision,
    reason,
  });
  if (!resp.instance) {
    throw Object.assign(new Error('暂停场景实例未返回实例'), { code: 'ERR_SCENE_INSTANCE_INTERNAL' });
  }
  return resp.instance;
}

/** 重开：只恢复相位，不自动恢复任何资料授权——再次进入时按当前来源重新复核。 */
export async function resumeSceneInstance(
  instanceId: string,
  baseRevision: number,
): Promise<SceneInstance> {
  const resp = await sceneInstanceCommand('SceneInstanceResume', {
    instance_id: instanceId,
    base_revision: baseRevision,
  });
  if (!resp.instance) {
    throw Object.assign(new Error('重开场景实例未返回实例'), { code: 'ERR_SCENE_INSTANCE_INTERNAL' });
  }
  return resp.instance;
}

/** 关闭：终态。清空目标正文与资料授权，保留标题、能力绑定与成果引用（可回看）。 */
export async function closeSceneInstance(
  instanceId: string,
  baseRevision: number,
  reason = '',
): Promise<{ instance: SceneInstance; existing: boolean }> {
  const resp = await sceneInstanceCommand('SceneInstanceClose', {
    instance_id: instanceId,
    base_revision: baseRevision,
    reason,
  });
  if (!resp.instance) {
    throw Object.assign(new Error('关闭场景实例未返回实例'), { code: 'ERR_SCENE_INSTANCE_INTERNAL' });
  }
  return { instance: resp.instance, existing: resp.existing === true };
}

export async function listSceneInstances(): Promise<SceneInstance[]> {
  const resp = await sceneInstanceCommand('SceneInstanceList', {});
  return resp.instances ?? [];
}

/** 读取：实例 + 最近运行摘要（主进程按 started_at 倒序给最近 20 条）。 */
export async function getSceneInstance(
  instanceId: string,
): Promise<{ instance: SceneInstance; runSummaries: SceneRunSummary[] }> {
  const resp = await sceneInstanceCommand('SceneInstanceGet', { instance_id: instanceId });
  if (!resp.instance) {
    throw Object.assign(new Error('场景实例不存在'), { code: 'ERR_SCENE_INSTANCE_NOT_FOUND' });
  }
  return { instance: resp.instance, runSummaries: resp.run_summaries ?? [] };
}

export async function listSceneRunSummaries(
  input: { instanceId?: string; limit?: number } = {},
): Promise<SceneRunSummary[]> {
  const resp = await sceneInstanceCommand('SceneRunSummaryList', {
    instance_id: input.instanceId,
    limit: input.limit,
  });
  return resp.run_summaries ?? [];
}

/**
 * 单条运行摘要 + 脱敏回执视图（P2-2 定向收口第 3 项）。
 * 回执本体在 Broker 内存里只活到进程退出；这里读的是落盘摘要上的回执视图，
 * 所以重启后仍能打开详情。回执视图缺失时 receipt_view 为 null（界面如实显示不可用）。
 */
export async function getSceneRunSummary(
  summaryId: string,
): Promise<{ summary: SceneRunSummary; receiptView: SceneRunReceiptView | null }> {
  const resp = await sceneInstanceCommand('SceneRunSummaryGet', { summary_id: summaryId });
  const summary = (resp as unknown as { summary?: SceneRunSummary }).summary;
  if (!summary) {
    throw Object.assign(new Error('运行摘要不存在'), { code: 'ERR_SCENE_RUN_SUMMARY_NOT_FOUND' });
  }
  const view = (resp as unknown as { receipt_view?: SceneRunReceiptView | null }).receipt_view;
  return { summary, receiptView: view ?? null };
}

/** 能力目录条目（P11 接缝：从场景看可用能力——版本与进入时核验的是同一份）。 */
export interface SceneCapabilityCatalogEntry {
  capability_id: string;
  name: string;
  category: string;
  version: string;
  status: string;
  source_projects: string[];
}

/** 只读能力目录：与运行前复核用同一份装配，因此界面显示的版本=进入时核验的版本。 */
export async function listSceneCapabilities(): Promise<SceneCapabilityCatalogEntry[]> {
  const resp = await sceneInstanceCommand('SceneCapabilityCatalog', {});
  const raw = (resp as unknown as { capabilities?: SceneCapabilityCatalogEntry[] }).capabilities;
  return Array.isArray(raw) ? raw : [];
}

/**
 * 作废一张预览依据（界面「退出（不启动）」）。
 *
 * 归属由主进程核验（签发时的窗口 + 受信会话），所以别的窗口作废不了。
 * 作废是显式动作，不依赖后续签发间接失效——退出之后再提交原依据会被拒。
 */
export async function discardScenePreview(previewId: string): Promise<void> {
  await sceneInstanceCommand('ScenePreviewDiscard', { preview_id: previewId });
}

/* ── 纯展示辅助（无副作用，供页面与测试共用） ── */

const PHASE_LABEL: Record<SceneInstancePhase, string> = {
  draft: '草稿（尚未进入）',
  active: '已进入',
  paused: '已暂停',
  closed: '已关闭',
};

export function describeSceneInstancePhase(phase: SceneInstancePhase | string): string {
  return PHASE_LABEL[phase as SceneInstancePhase] ?? String(phase);
}

export function isSceneInstanceTerminal(phase: SceneInstancePhase | string): boolean {
  return phase === 'closed';
}

/** 可用 = active（只有 active 能启动运行；paused 需要先重开）。 */
export function isSceneInstanceUsable(phase: SceneInstancePhase | string): boolean {
  return phase === 'active';
}

const PURPOSE_LABEL: Record<SceneInstancePurpose, string> = {
  knowledge_review: '知识回顾',
  world_exploration: '世界探索',
  external_signal_learning: '外部信号学习',
};

export function describeScenePurpose(purpose: SceneInstancePurpose | string): string {
  return PURPOSE_LABEL[purpose as SceneInstancePurpose] ?? String(purpose);
}

const RUN_STATUS_LABEL: Record<SceneRunStatus, string> = {
  running: '运行中',
  completed: '已完成',
  stopped: '本步骤后停止',
  cancelled: '已取消',
  failed: '失败',
  interrupted: '中断（未结算）',
};

export function describeSceneRunStatus(status: SceneRunStatus | string): string {
  return RUN_STATUS_LABEL[status as SceneRunStatus] ?? String(status);
}

export function isSceneRunTerminal(status: SceneRunStatus | string): boolean {
  return status !== 'running';
}

const CADENCE_LABEL: Record<SceneCadenceKind, string> = {
  manual: '手动进入',
  daily: '每天提醒',
  weekly: '每周提醒',
};

export function describeCadence(cadence: SceneCadence | null | undefined): string {
  if (!cadence || cadence.enabled !== true) return '未开启周期';
  const base = CADENCE_LABEL[cadence.kind] ?? String(cadence.kind);
  if (cadence.kind === 'weekly' && cadence.weekday) {
    const names = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
    return `${base}（${names[cadence.weekday - 1] ?? `第 ${cadence.weekday} 天`}）`;
  }
  return base;
}

/** ISO → 本地「MM-DD HH:mm」；缺值给占位符，不猜时间。 */
export function formatMoment(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 创建幂等键：一次确定的「新建实例」语义一个键；重试沿用同键即返回原实例。 */
export function sceneInstanceCreateKey(seed: string): string {
  return `scene-instance-create:${seed}`;
}

/** 失败文案：优先用主进程给的 message（含实际原因），否则按码兜底。 */
export function sceneInstanceErrorText(err: unknown, fallback: string): string {
  const e = err as { message?: string; code?: string } | null;
  if (e && typeof e.message === 'string' && e.message.trim()) {
    return e.code ? `${e.message}（${e.code}）` : e.message;
  }
  return fallback;
}
