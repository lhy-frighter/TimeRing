/**
 * 跨场景任务的「计划」——用户确认过的分工，本机持久化。
 *
 * 为什么需要单独一层：P8 的汇总对象（SceneSynthesis）刻意只存问题、视角绑定与
 * 采纳引用，不存「让每个场景各自做什么」。但用户在下发任务时确实编辑了每个场景
 * 的职责，这份分工必须能重启后读回、能显示有效期、能作为逐场景运行的任务指令
 * 依据。所以它落在本机覆盖层，键为 `gp:cross-scene-plan-v1`，以 synthesis_id 归档。
 *
 * 边界：
 * - 计划只是「用户确认过的意图」。真正的执行证据是每次运行（run_id）与它绑到的
 *   视角；这里只记队列项 id 与 run_id 的映射，不复制运行结果。
 * - 计划过期（默认 24 小时）或场景配置变化时，不自动续期、不自动外发——
 *   调用方必须让用户重新确认（`ERR_PLAN_EXPIRED` / `ERR_PLAN_STALE`）。
 */
import { getSceneInstance, type SceneInstance } from './scene-instances';
import { enqueueAgentRun, pumpQueue, readQueuedRuns, scheduleQueuePump, type QueuedRunEntry } from './agent-run-queue';
import { bindSynthesisRuns, getSynthesis, refreshSynthesis } from './scene-synthesis';

export const CROSS_SCENE_PLAN_KEY = 'gp:cross-scene-plan-v1';
export const CROSS_SCENE_PLAN_EVENT = 'gp:cross-scene-plan-changed';
import type { ConfirmedRunScope } from './agent-run-queue';
import { prepareSceneRun } from './scene-run';

export const CROSS_SCENE_PLAN_TTL_MS = 24 * 60 * 60 * 1000;
export const CROSS_SCENE_EXCERPT_MAX = 200;

export interface CrossScenePlanRow {
  row_key: string;
  instance_id: string;
  instance_title: string;
  responsibility: string;
  expected_output: 'deliberation_note' | 'action_step_draft';
  materials: string[];
  capability_ids: string[];
  /** P13：这一行确认过的个人认识身份与版本（不含正文）。 */
  model_ids: string[];
  receiver: string;
  instance_revision: number;
  instance_phase: string;
  /**
   * 这一行**单独**确认过的时间窗。计划整体过期不延长任何一行；反过来，
   * 重新确认某一行也只刷新这一行，不会把别行的授权跟着续期。
   */
  confirmed_at?: string | null;
  confirm_expires_at?: string | null;
  /** 用户确认这一行时冻住的实际范围：派发前重算，变了就要求重新确认。 */
  confirmed_scope?: ConfirmedRunScope | null;
  /** 上一次授权判定失败的稳定码与说明（界面据此显示「重新确认」入口）。 */
  last_error_code?: string | null;
  last_error_text?: string | null;
}

export interface CrossScenePlanSource {
  kind: 'chat_reply' | 'manual';
  conversation_id: string | null;
  message_id: string | null;
  excerpt: string;
}

export interface CrossScenePlan {
  synthesis_id: string;
  question_text: string;
  source: CrossScenePlanSource | null;
  created_at: string;
  expires_at: string;
  rows: CrossScenePlanRow[];
  /** row_key → 队列项 id */
  queue_ids: Record<string, string>;
  /** row_key → 已绑定的 run_id */
  binds: Record<string, string>;
}

interface PlanFile {
  schema: 'gp-cross-scene-plan-v1';
  plans: Record<string, CrossScenePlan>;
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function notify(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(CROSS_SCENE_PLAN_EVENT));
}

function readFile(): PlanFile {
  const store = storage();
  if (!store) return { schema: 'gp-cross-scene-plan-v1', plans: {} };
  const raw = store.getItem(CROSS_SCENE_PLAN_KEY);
  if (!raw) return { schema: 'gp-cross-scene-plan-v1', plans: {} };
  try {
    const parsed = JSON.parse(raw) as PlanFile;
    if (!parsed || parsed.schema !== 'gp-cross-scene-plan-v1' || typeof parsed.plans !== 'object' || !parsed.plans) {
      return { schema: 'gp-cross-scene-plan-v1', plans: {} };
    }
    return parsed;
  } catch {
    return { schema: 'gp-cross-scene-plan-v1', plans: {} };
  }
}

function writeFile(file: PlanFile): boolean {
  const store = storage();
  if (!store) return false;
  try {
    store.setItem(CROSS_SCENE_PLAN_KEY, JSON.stringify(file));
  } catch {
    return false;
  }
  notify();
  return true;
}

export function readCrossScenePlan(synthesisId: string): CrossScenePlan | null {
  const plan = readFile().plans[synthesisId];
  return plan && Array.isArray(plan.rows) ? plan : null;
}

export function listCrossScenePlans(): CrossScenePlan[] {
  return Object.values(readFile().plans).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

export function saveCrossScenePlan(plan: CrossScenePlan): boolean {
  const file = readFile();
  file.plans[plan.synthesis_id] = plan;
  return writeFile(file);
}

function patchPlan(synthesisId: string, patch: Partial<CrossScenePlan>): CrossScenePlan | null {
  const file = readFile();
  const current = file.plans[synthesisId];
  if (!current) return null;
  const next = { ...current, ...patch };
  file.plans[synthesisId] = next;
  if (!writeFile(file)) return null;
  return next;
}

export function planIsExpired(plan: CrossScenePlan, now = Date.now()): boolean {
  const at = Date.parse(plan.expires_at);
  return Number.isFinite(at) ? at <= now : true;
}

export interface BuildPlanInput {
  synthesisId: string;
  questionText: string;
  source: CrossScenePlanSource | null;
  rows: {
    instance_id: string;
    instance_title: string;
    responsibility: string;
    expected_output?: 'deliberation_note' | 'action_step_draft';
    materials: string[];
    capability_ids: string[];
    model_ids?: string[];
    instance_revision: number;
    instance_phase: string;
    confirmed_scope?: ConfirmedRunScope | null;
  }[];
}

/** 落盘一份用户确认过的计划（确认前不建行动、不启动运行）。 */
export function buildCrossScenePlan(input: BuildPlanInput): CrossScenePlan {
  const created = new Date();
  return {
    synthesis_id: input.synthesisId,
    question_text: input.questionText,
    source: input.source
      ? {
        ...input.source,
        excerpt: input.source.excerpt.slice(0, CROSS_SCENE_EXCERPT_MAX),
      }
      : null,
    created_at: created.toISOString(),
    expires_at: new Date(created.getTime() + CROSS_SCENE_PLAN_TTL_MS).toISOString(),
    rows: input.rows.map((row) => ({
      row_key: row.instance_id,
      instance_id: row.instance_id,
      instance_title: row.instance_title,
      responsibility: row.responsibility.trim().slice(0, 2000),
      expected_output: row.expected_output ?? 'deliberation_note',
      materials: row.materials,
      capability_ids: row.capability_ids,
      model_ids: row.model_ids ?? [],
      receiver: '回到该场景查看成果',
      instance_revision: row.instance_revision,
      instance_phase: row.instance_phase,
      confirmed_scope: row.confirmed_scope ?? null,
      confirmed_at: null,
      confirm_expires_at: null,
    })),
    queue_ids: {},
    binds: {},
  };
}

export interface StartPlanResult {
  ok: boolean;
  code?: string;
  message?: string;
  queued?: number;
  /** 哪些行没通过授权、为什么——界面据此给出「重新确认这一行」的入口。 */
  blocked?: { row_key: string; instance_title: string; code: string; detail: string }[];
}

export interface RowAuthorization {
  ok: boolean;
  code?: string;
  detail?: string;
  plan?: CrossScenePlan;
  row?: CrossScenePlanRow;
}

function uniqueSorted(values: string[]): string[] {
  return Array.from(new Set(values.filter((value) => typeof value === 'string' && value.length > 0))).sort();
}

function sameSet(a: string[], b: string[]): boolean {
  const left = uniqueSorted(a);
  const right = uniqueSorted(b);
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function scopeChanges(row: CrossScenePlanRow, instance: SceneInstance): string[] {
  const changes: string[] = [];
  const materials = uniqueSorted(instance.material_authorizations.map((item) => item.document_id));
  if (!sameSet(materials, row.materials)) changes.push(`资料 ${row.materials.length} → ${materials.length} 份`);
  const capabilities = uniqueSorted(instance.capability_bindings.map((item) => item.capability_id));
  if (!sameSet(capabilities, row.capability_ids)) changes.push(`工具 ${row.capability_ids.length} → ${capabilities.length} 项`);
  const models = uniqueSorted(instance.model_authorizations.map((item) => `${item.model_id}@${item.version}`));
  if (!sameSet(models, row.model_ids)) changes.push(`个人认识 ${row.model_ids.length} → ${models.length} 条`);
  return changes;
}

/** 这一行实际可用的授权截止时间：行级确认优先，其次才是整份计划的有效期。 */
export function rowAuthorizationDeadline(plan: CrossScenePlan, row: CrossScenePlanRow): string {
  return row.confirm_expires_at ?? plan.expires_at;
}

/**
 * 授权判定的**唯一**入口：总启动、单项重试、队列实际派发都必须走这里。
 *
 * 这里刻意不复用「用户上次点过确认」这类记忆：每次判定都重新读计划、重新读场景，
 * 用当下的身份、版本、资料、工具、个人认识与接收方比对。只要有一项变了，就必须
 * 回来看新的预览再确认——绝不能让后来扩大的范围搭上早先那次确认的便车。
 */
export async function authorizeCrossSceneRow(synthesisId: string, rowKey: string, now = Date.now()): Promise<RowAuthorization> {
  const plan = readCrossScenePlan(synthesisId);
  if (!plan) return { ok: false, code: 'ERR_PLAN_MISSING', detail: '这份计划已经不存在了，请重新发起。' };
  if (planIsExpired(plan, now)) {
    return { ok: false, code: 'ERR_PLAN_EXPIRED', detail: '这份计划已过期（有效期 24 小时），过期后不再自动外发，需要重新预览并确认。' };
  }
  const row = plan.rows.find((item) => item.row_key === rowKey);
  if (!row) return { ok: false, code: 'ERR_PLAN_ROW_MISSING', detail: '这一行已经不在计划里了。' };
  const deadline = row.confirm_expires_at ? Date.parse(row.confirm_expires_at) : null;
  if (deadline !== null && Number.isFinite(deadline) && deadline <= now) {
    return { ok: false, code: 'ERR_PLAN_ROW_EXPIRED', detail: '这一行的单独确认已过期，需要重新预览后再确认。' };
  }
  let instance: SceneInstance | null = null;
  try {
    const result = await getSceneInstance(row.instance_id);
    instance = result.instance;
  } catch {
    return { ok: false, code: 'ERR_PLAN_SCENE_UNREADABLE', detail: `${row.instance_title} 现在读不到，先别外发。` };
  }
  if (!instance) return { ok: false, code: 'ERR_PLAN_SCENE_GONE', detail: `${row.instance_title} 已被删除。` };
  if (instance.phase !== 'active') return { ok: false, code: 'ERR_PLAN_SCENE_INACTIVE', detail: `${row.instance_title} 当前不是进行中。` };
  if (instance.revision !== row.instance_revision) {
    return { ok: false, code: 'ERR_PLAN_STALE', detail: `${row.instance_title} 的设置已经改过（第 ${row.instance_revision} → ${instance.revision} 版）。` };
  }
  const changes = scopeChanges(row, instance);
  if (changes.length > 0) {
    return { ok: false, code: 'ERR_PLAN_SCOPE_CHANGED', detail: `${row.instance_title} 的授权范围变了：${changes.join('，')}，需要重新确认。` };
  }
  return { ok: true, plan, row };
}

function markRowBlocked(synthesisId: string, rowKey: string, code: string, detail: string): void {
  const plan = readCrossScenePlan(synthesisId);
  if (!plan) return;
  patchPlan(synthesisId, {
    rows: plan.rows.map((row) => (row.row_key === rowKey ? { ...row, last_error_code: code, last_error_text: detail } : row)),
  });
  const queueId = plan.queue_ids[rowKey];
  if (!queueId) return;
  const entries = readQueuedRuns().map((entry) => (entry.id === queueId
    ? { ...entry, status: 'needs_confirm' as const, error_code: code, error_text: detail, note: '授权变了，这一行停在执行前，需要你重新确认。' }
    : entry));
  try {
    window.localStorage.setItem('gp:agent-run-queue-v1', JSON.stringify({ schema: 'gp-agent-run-queue-v1', entries }));
    window.dispatchEvent(new CustomEvent('gp:agent-run-queue-changed'));
  } catch {
    /* 写不进去就只保留计划上的错误；队列里那一行下一拍仍会被派发前判定拦住。 */
  }
}

export interface RenewalPreviewRow {
  row_key: string;
  instance_title: string;
  changes: string[];
  code: string | null;
  detail: string;
  next: {
    instance_revision: number;
    instance_phase: string;
    materials: string[];
    capability_ids: string[];
    model_ids: string[];
    receiver: string;
    confirmed_scope: ConfirmedRunScope | null;
  } | null;
}

export interface RenewalPreview {
  ok: boolean;
  synthesis_id: string;
  previewed_at: string;
  rows: RenewalPreviewRow[];
}

/**
 * 重新预览：只读当前场景，算出每一行「确认时的范围」与「现在的范围」差在哪。
 * 不写计划、不排队、不启动任何运行——用户看过这张差异表再决定要不要确认。
 */
export async function previewCrossSceneRenewal(synthesisId: string): Promise<RenewalPreview> {
  const plan = readCrossScenePlan(synthesisId);
  const previewedAt = new Date().toISOString();
  if (!plan) return { ok: false, synthesis_id: synthesisId, previewed_at: previewedAt, rows: [] };
  const rows: RenewalPreviewRow[] = [];
  for (const row of plan.rows) {
    try {
      const { instance } = await getSceneInstance(row.instance_id);
      if (!instance) {
        rows.push({ row_key: row.row_key, instance_title: row.instance_title, changes: ['场景已被删除'], code: 'ERR_PLAN_SCENE_GONE', detail: `${row.instance_title} 已被删除。`, next: null });
        continue;
      }
      const changes = scopeChanges(row, instance);
      if (instance.phase !== 'active') changes.push(`阶段 ${row.instance_phase} → ${instance.phase}`);
      if (instance.revision !== row.instance_revision) changes.push(`版本 ${row.instance_revision} → ${instance.revision}`);
      let renewalScope: ConfirmedRunScope | null = null;
      if (instance.phase === 'active') {
        try {
          const prep = await prepareSceneRun(row.instance_id);
          renewalScope = {
            anchor_id: prep.anchor.id,
            selection_commitment: prep.selectionCommitment,
            projection_commitment: prep.projectionCommitment,
            generation: prep.generation,
            delivered_ids: prep.expectedDeliveredIds,
          };
        } catch {
          renewalScope = null;
        }
      }
      rows.push({
        row_key: row.row_key,
        instance_title: row.instance_title,
        changes,
        code: null,
        detail: changes.length ? '范围有变化，确认后按现在的范围执行这一行。' : '范围与上次确认一致。',
        next: {
          instance_revision: instance.revision,
          instance_phase: instance.phase,
          materials: uniqueSorted(instance.material_authorizations.map((item) => item.document_id)),
          capability_ids: uniqueSorted(instance.capability_bindings.map((item) => item.capability_id)),
          model_ids: uniqueSorted(instance.model_authorizations.map((item) => `${item.model_id}@${item.version}`)),
          receiver: row.receiver,
          confirmed_scope: renewalScope,
        },
      });
    } catch {
      rows.push({ row_key: row.row_key, instance_title: row.instance_title, changes: ['读不到场景'], code: 'ERR_PLAN_SCENE_UNREADABLE', detail: `${row.instance_title} 现在读不到。`, next: null });
    }
  }
  return { ok: true, synthesis_id: synthesisId, previewed_at: previewedAt, rows };
}

/**
 * 确认重新预览的结果：把每一行更新到**刚才那张预览里的范围**，并只给这一行
 * 一个新的确认窗口（24 小时）。计划整体的 expires_at 不动，因此重新确认某一行
 * 不会顺带延长其它行的授权。
 */
export function applyCrossSceneRenewal(synthesisId: string, preview: RenewalPreview, onlyRowKeys?: string[], opts?: { renew_plan?: boolean }): boolean {
  const plan = readCrossScenePlan(synthesisId);
  if (!plan) return false;
  const now = new Date();
  const windowEnd = new Date(now.getTime() + CROSS_SCENE_PLAN_TTL_MS).toISOString();
  const only = onlyRowKeys && onlyRowKeys.length > 0 ? new Set(onlyRowKeys) : null;
  const rows = plan.rows.map((row) => {
    if (only && !only.has(row.row_key)) return row;
    const match = preview.rows.find((item) => item.row_key === row.row_key);
    if (!match || !match.next) return row;
    return {
      ...row,
      instance_revision: match.next.instance_revision,
      instance_phase: match.next.instance_phase,
      materials: match.next.materials,
      capability_ids: match.next.capability_ids,
      model_ids: match.next.model_ids,
      receiver: match.next.receiver,
      confirmed_scope: match.next.confirmed_scope,
      confirmed_at: now.toISOString(),
      confirm_expires_at: windowEnd,
      last_error_code: null,
      last_error_text: null,
    };
  });
  // 计划本身过期时，只有用户在「重新预览并确认」里明确同意，才签发一个新的计划版本
  // （新有效期 + 版本号）；单行的确认窗口不会顺带延长别的行。
  const renewPlan = opts?.renew_plan === true;
  const patch: Record<string, unknown> = { rows };
  if (renewPlan) {
    patch.expires_at = new Date(now.getTime() + CROSS_SCENE_PLAN_TTL_MS).toISOString();
    patch.confirmed_at = now.toISOString();
  }
  return patchPlan(synthesisId, patch as never) !== null;
}

/**
 * 把计划里的每一行排进运行队列。
 *
 * 逐行入队后由队列保证串行（一次只跑一件），因此这里不做「等上一行结束」的
 * 手工编排——那是队列的职责，重复实现只会出现两套状态机。
 */
export async function startCrossScenePlan(synthesisId: string): Promise<StartPlanResult> {
  const plan = readCrossScenePlan(synthesisId);
  if (!plan) return { ok: false, code: 'ERR_PLAN_MISSING', message: '这份计划已经不存在了，请重新发起。' };
  if (planIsExpired(plan)) {
    return { ok: false, code: 'ERR_PLAN_EXPIRED', message: '这份计划已过期（有效期 24 小时），过期后不再自动外发，请重新预览并确认。' };
  }
  const pendingRows = plan.rows.filter((row) => {
    // 已经绑定真实运行（完成并接入汇总）的行不再参与新一轮启动：这是「已完成
    // 的行不会被重跑」的硬约束，不依赖队列里那条历史记录是否还在。
    if (plan.binds[row.row_key]) return false;
    const queueId = plan.queue_ids[row.row_key];
    const existing = queueId ? readQueuedRuns().find((entry) => entry.id === queueId) : null;
    if (!existing) return true;
    return !(existing.status === 'pending' || existing.status === 'starting' || existing.status === 'running' || existing.status === 'done');
  });
  const blocked: { row_key: string; instance_title: string; code: string; detail: string }[] = [];
  for (const row of pendingRows) {
    const auth = await authorizeCrossSceneRow(synthesisId, row.row_key);
    if (!auth.ok) {
      blocked.push({ row_key: row.row_key, instance_title: row.instance_title, code: auth.code ?? 'ERR_PLAN_UNAUTHORIZED', detail: auth.detail ?? '这一行没有通过授权复核。' });
      markRowBlocked(synthesisId, row.row_key, auth.code ?? 'ERR_PLAN_UNAUTHORIZED', auth.detail ?? '这一行没有通过授权复核。');
    }
  }
  if (blocked.length > 0) {
    return {
      ok: false,
      code: blocked[0].code,
      message: `${blocked[0].detail} 请先重新预览并确认，再开始执行。`,
      queued: 0,
      blocked,
    };
  }
  const queueIds: Record<string, string> = { ...plan.queue_ids };
  let queued = 0;
  for (const row of pendingRows) {
    const entry = enqueueAgentRun({
      kind: 'cross_scene',
      label: `${row.instance_title}：${row.responsibility.slice(0, 40)}`,
      instance_id: row.instance_id,
      instance_title: row.instance_title,
      synthesis_id: synthesisId,
      row_key: row.row_key,
      request_text: row.responsibility,
      expected_output: row.expected_output,
      confirmed_scope: row.confirmed_scope ?? null,
    });
    if (!entry) {
      return { ok: false, code: 'ERR_QUEUE_WRITE_FAILED', message: '排队没写进本机（可能是存储已满），这次没有启动任何运行。' };
    }
    queueIds[row.row_key] = entry.id;
    queued += 1;
  }
  patchPlan(synthesisId, { queue_ids: queueIds });
  scheduleQueuePump(0);
  return { ok: true, queued, blocked: [] };
}

export function queuedEntryFor(plan: CrossScenePlan, rowKey: string): QueuedRunEntry | null {
  const id = plan.queue_ids[rowKey];
  if (!id) return null;
  return readQueuedRuns().find((e) => e.id === id) ?? null;
}

/** 某一行在界面上的合成状态（把队列状态与绑定事实合起来说一句话）。 */
export type PlanRowState = 'waiting' | 'queued' | 'running' | 'done' | 'bound' | 'failed' | 'needs_confirm' | 'cancelled' | 'unstarted';

export function planRowState(plan: CrossScenePlan, rowKey: string): PlanRowState {
  const entry = queuedEntryFor(plan, rowKey);
  if (plan.binds[rowKey]) return 'bound';
  if (!entry) return 'unstarted';
  switch (entry.status) {
    case 'pending':
      return 'queued';
    case 'starting':
    case 'running':
      return 'running';
    case 'done':
      return 'done';
    case 'failed':
      return 'failed';
    case 'needs_confirm':
      return 'needs_confirm';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'waiting';
  }
}

export const PLAN_ROW_STATE_LABEL: Record<PlanRowState, string> = {
  unstarted: '还没开始',
  waiting: '等待',
  queued: '排队中',
  running: '运行中',
  done: '已完成，等待汇总',
  bound: '已接入汇总',
  failed: '失败',
  needs_confirm: '需要重新确认',
  cancelled: '已取消',
};

export interface SyncResult {
  plan: CrossScenePlan;
  bound: number;
  notes: string[];
}

/**
 * 把队列里已完成的运行绑到这份汇总上，然后刷新视角。
 *
 * 只有 `completed` 的运行会被绑定（Broker 的执行事实），未完成的行保持原样；
 * 绑定用整批覆盖语义，因此每次都提交「当前全部已绑行」，避免逐行提交把
 * 别的行冲掉。
 */
export async function syncCrossScenePlan(synthesisId: string): Promise<SyncResult | null> {
  const plan = readCrossScenePlan(synthesisId);
  if (!plan) return null;
  const notes: string[] = [];
  const binds = { ...plan.binds };
  let changed = false;
  for (const row of plan.rows) {
    if (binds[row.row_key]) continue;
    const entry = queuedEntryFor(plan, row.row_key);
    if (!entry || entry.status !== 'done' || !entry.run_id) continue;
    binds[row.row_key] = entry.run_id;
    changed = true;
    notes.push(`${row.instance_title} 的运行已挂到这次任务上。`);
  }
  if (!changed) return { plan, bound: Object.keys(plan.binds).length, notes };

  const current = await getSynthesis(synthesisId);
  const baseRevision = current.synthesis.revision;
  const bindings = Object.entries(binds).map(([rowKey, runId]) => {
    const row = plan.rows.find((r) => r.row_key === rowKey);
    return { instance_id: row ? row.instance_id : rowKey, run_id: runId };
  });
  const bound = await bindSynthesisRuns({ synthesisId, baseRevision, bindings });
  await refreshSynthesis({ synthesisId, baseRevision: bound.synthesis.revision });
  const next = patchPlan(synthesisId, { binds });
  return { plan: next ?? plan, bound: Object.keys(binds).length, notes };
}

/** 停止：撤掉所有还没开始的排队项（当前运行不在这里停）。 */
export function stopCrossScenePlan(synthesisId: string): number {
  const plan = readCrossScenePlan(synthesisId);
  if (!plan) return 0;
  let cancelled = 0;
  for (const row of plan.rows) {
    const entry = queuedEntryFor(plan, row.row_key);
    if (!entry) continue;
    if (entry.status !== 'pending' && entry.status !== 'needs_confirm') continue;
    // 直接改队列条目状态：与运行中心的取消是同一份事实。
    const entries = readQueuedRuns().map((e) => (e.id === entry.id
      ? { ...e, status: 'cancelled' as const, ended_at: new Date().toISOString(), note: '计划被停止，这一行不再启动。' }
      : e));
    try {
      window.localStorage.setItem('gp:agent-run-queue-v1', JSON.stringify({ schema: 'gp-agent-run-queue-v1', entries }));
      window.dispatchEvent(new CustomEvent('gp:agent-run-queue-changed'));
      cancelled += 1;
    } catch {
      break;
    }
  }
  return cancelled;
}

export interface RowRetryResult {
  ok: boolean;
  code?: string;
  message?: string;
  entryId?: string;
  /** true 表示这一行停在「需要重新确认」，不是队列写失败。 */
  needsConfirm?: boolean;
}

/**
 * 单项重试：只把这一行重新排进队列（不重跑已完成的其它行）。
 *
 * 与总启动共用同一个授权判定。过期、计划被删、场景版本/范围变化时**不会**创建
 * 任何排队项，也不会启动任何运行——只把这一行标成需要重新确认，让用户先看新的
 * 预览再决定。
 */
export async function retryCrossSceneRow(synthesisId: string, rowKey: string): Promise<RowRetryResult> {
  const auth = await authorizeCrossSceneRow(synthesisId, rowKey);
  if (!auth.ok) {
    markRowBlocked(synthesisId, rowKey, auth.code ?? 'ERR_PLAN_UNAUTHORIZED', auth.detail ?? '这一行没有通过授权复核。');
    return { ok: false, code: auth.code, message: auth.detail, needsConfirm: true };
  }
  const plan = auth.plan as CrossScenePlan;
  const row = auth.row as CrossScenePlanRow;
  const entry = enqueueAgentRun({
    kind: 'cross_scene',
    label: `${row.instance_title}：${row.responsibility.slice(0, 40)}（重试）`,
    instance_id: row.instance_id,
    instance_title: row.instance_title,
    synthesis_id: synthesisId,
    row_key: row.row_key,
    request_text: row.responsibility,
    expected_output: row.expected_output,
    confirmed_scope: row.confirmed_scope ?? null,
  });
  if (!entry) return { ok: false, code: 'ERR_QUEUE_WRITE_FAILED', message: '没能把这一行排进队列（可能是存储已满）。' };
  const queueIds = { ...plan.queue_ids, [rowKey]: entry.id };
  const binds = { ...plan.binds };
  delete binds[rowKey];
  patchPlan(synthesisId, {
    queue_ids: queueIds,
    binds,
    rows: plan.rows.map((item) => (item.row_key === rowKey ? { ...item, last_error_code: null, last_error_text: null } : item)),
  });
  scheduleQueuePump(0);
  return { ok: true, entryId: entry.id };
}

/** 计划里的场景配置是否已经变了（阶段/版本）——变了就要重新确认，不自动沿用。 */
export async function planStaleness(plan: CrossScenePlan): Promise<{ stale: boolean; detail: string }> {
  for (const row of plan.rows) {
    try {
      const { instance } = await getSceneInstance(row.instance_id);
      if (!instance) return { stale: true, detail: `${row.instance_title} 已被删除` };
      if (instance.phase !== 'active') return { stale: true, detail: `${row.instance_title} 当前不是进行中` };
      if (instance.revision !== row.instance_revision) return { stale: true, detail: `${row.instance_title} 的设置已经改过` };
    } catch {
      return { stale: true, detail: `${row.instance_title} 读不到了` };
    }
  }
  return { stale: false, detail: '' };
}

export { pumpQueue };