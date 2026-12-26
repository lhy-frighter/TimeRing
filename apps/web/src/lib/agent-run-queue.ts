/**
 * 单窗口串行运行队列（本机覆盖层）。
 *
 * 背景：Broker 刻意只允许同一窗口同时跑一件（`ERR_AGENT_BUSY`）。用户要求的
 * 不是把并发放开，而是在上层排成一条待办队列：先来的一件跑，后来的一件排队，
 * 跑完自动接上；排队项可以在不碰当前运行的前提下取消。
 *
 * 三条硬约束（写在这里是为了让后来改代码的人不必重新推理一遍）：
 * 1. **票据不复用**：队列里只保存「启动这件事需要的事实」（场景身份 + 需求文本），
 *    不保存预览承诺、确认单或 run_id。每次真正启动前都重新走一遍
 *    `prepareSceneRun`（实例授权 → 预览 → 四类承诺）。因此重启后排队项一定停在
 *    `needs_confirm`，绝不会用旧票据自动外发。
 * 2. **轮到时重新复核**：预览失败（资料被撤权、知识单元失效、场景已关闭）时，
 *    该项进入 `needs_confirm` 并带上稳定码，需要用户回来看一眼再点「重新确认」。
 * 3. **取消排队项不碰当前运行**：`cancelQueuedRun` 只把 `pending` 改成 `cancelled`，
 *    对 `running` 一律拒绝（停止运行要走运行中心自己的停按钮）。
 */
import type { ContextPackagePurpose } from '@growth-partner/kernel';
import { agentRunRunStatus, agentRunStart, agentRunStatus } from './data-command';
import { prepareSceneRun } from './scene-run';

export const AGENT_RUN_QUEUE_KEY = 'gp:agent-run-queue-v1';
export const AGENT_RUN_QUEUE_EVENT = 'gp:agent-run-queue-changed';
export const AGENT_RUN_QUEUE_MAX = 12;

export type QueuedRunKind = 'scene' | 'cross_scene' | 'workbench' | 'deliberation';

export type QueuedRunStatus =
  | 'pending'
  | 'starting'
  | 'running'
  | 'done'
  | 'failed'
  | 'needs_confirm'
  | 'cancelled';

/**
 * 用户确认过的实际范围（冻结值）。派发前必须重算一次并与它比对：
 * 任何一项变了都停在执行前要求重新确认，绝不自动扩大、也不静默换成别的锚点。
 */
export interface ConfirmedRunScope {
  anchor_id: string;
  selection_commitment: string;
  projection_commitment: string;
  generation: number;
  delivered_ids: string[];
}

export interface QueuedRunEntry {
  id: string;
  created_at: string;
  kind: QueuedRunKind;
  /** 界面上显示「这是谁的事」：场景名 + 本次要做的事。 */
  label: string;
  instance_id: string | null;
  instance_title: string | null;
  /** 跨场景计划归属：哪个问题、哪一行。 */
  synthesis_id: string | null;
  row_key: string | null;
  request_text: string;
  /** 期望产物：思辨笔记（默认）或行动草稿。 */
  expected_output: 'deliberation_note' | 'action_step_draft';
  /** 普通思辨/工作台运行没有场景实例，改用显式锚点。 */
  plain: { purpose: ContextPackagePurpose; anchor_id: string; anchor_type: 'knowledge_unit' | 'knowledge_collection'; selected_ids: string[] } | null;
  /** 入队时用户确认的实际范围；派发时重算比对，变了就要求重新确认。 */
  confirmed_scope: ConfirmedRunScope | null;
  status: QueuedRunStatus;
  run_id: string | null;
  error_code: string | null;
  error_text: string | null;
  note: string;
  attempts: number;
  started_at: string | null;
  ended_at: string | null;
}

export interface EnqueueRunInput {
  kind: QueuedRunKind;
  label: string;
  instance_id?: string | null;
  instance_title?: string | null;
  synthesis_id?: string | null;
  row_key?: string | null;
  request_text: string;
  expected_output?: 'deliberation_note' | 'action_step_draft';
  plain?: QueuedRunEntry['plain'];
  confirmed_scope?: ConfirmedRunScope | null;
}

interface QueueFile {
  schema: 'gp-agent-run-queue-v1';
  entries: QueuedRunEntry[];
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readQueuedRuns(): QueuedRunEntry[] {
  const store = storage();
  if (!store) return [];
  const raw = store.getItem(AGENT_RUN_QUEUE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as QueueFile;
    if (!parsed || parsed.schema !== 'gp-agent-run-queue-v1' || !Array.isArray(parsed.entries)) return [];
    return parsed.entries.filter((e): e is QueuedRunEntry => !!e && typeof e === 'object' && typeof e.id === 'string');
  } catch {
    return [];
  }
}

function writeQueuedRuns(entries: QueuedRunEntry[]): boolean {
  const store = storage();
  if (!store) return false;
  try {
    store.setItem(AGENT_RUN_QUEUE_KEY, JSON.stringify({ schema: 'gp-agent-run-queue-v1', entries }));
  } catch {
    return false;
  }
  notify();
  return true;
}

function notify(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(AGENT_RUN_QUEUE_EVENT));
}

function patchEntry(id: string, patch: Partial<QueuedRunEntry>): QueuedRunEntry | null {
  const entries = readQueuedRuns();
  let updated: QueuedRunEntry | null = null;
  const next = entries.map((entry) => {
    if (entry.id !== id) return entry;
    updated = { ...entry, ...patch };
    return updated;
  });
  writeQueuedRuns(next);
  return updated;
}

function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `q-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

/** 入队。返回落盘后的条目（写失败返回 null，调用方必须如实提示「没能排队」）。 */
export function enqueueAgentRun(input: EnqueueRunInput): QueuedRunEntry | null {
  const entries = readQueuedRuns();
  if (entries.filter((e) => e.status === 'pending' || e.status === 'starting' || e.status === 'running').length >= AGENT_RUN_QUEUE_MAX) {
    return null;
  }
  const entry: QueuedRunEntry = {
    id: newId(),
    created_at: new Date().toISOString(),
    kind: input.kind,
    label: input.label,
    instance_id: input.instance_id ?? null,
    instance_title: input.instance_title ?? null,
    synthesis_id: input.synthesis_id ?? null,
    row_key: input.row_key ?? null,
    request_text: input.request_text.slice(0, 2000),
    expected_output: input.expected_output ?? 'deliberation_note',
    plain: input.plain ?? null,
    confirmed_scope: input.confirmed_scope ?? null,
    status: 'pending',
    run_id: null,
    error_code: null,
    error_text: null,
    note: '',
    attempts: 0,
    started_at: null,
    ended_at: null,
  };
  if (!writeQueuedRuns([...entries, entry])) return null;
  return entry;
}

/** 取消排队项：只对 pending / needs_confirm 生效；运行中的一律拒绝（要停就停当前运行）。 */
export function cancelQueuedRun(id: string): boolean {
  const entries = readQueuedRuns();
  const target = entries.find((e) => e.id === id);
  if (!target) return false;
  if (target.status !== 'pending' && target.status !== 'needs_confirm') return false;
  return patchEntry(id, { status: 'cancelled', ended_at: new Date().toISOString(), note: '你取消了这个排队项。' }) !== null;
}

/** 重新确认：把 needs_confirm 放回队尾，等下一轮重新走预览。 */
export function requeueRun(id: string): boolean {
  const entries = readQueuedRuns();
  const target = entries.find((e) => e.id === id);
  if (!target || target.status !== 'needs_confirm') return false;
  const patched = patchEntry(id, { status: 'pending', error_code: null, error_text: null, note: '已重新排队，轮到时重新复核范围。' });
  if (patched) scheduleQueuePump(0);
  return patched !== null;
}

/** 清掉终态条目（done/failed/cancelled），保留 pending/running/needs_confirm。 */
export function clearSettledQueuedRuns(): number {
  const entries = readQueuedRuns();
  const keep = entries.filter((e) => e.status === 'pending' || e.status === 'starting' || e.status === 'running' || e.status === 'needs_confirm');
  const removed = entries.length - keep.length;
  if (removed > 0) writeQueuedRuns(keep);
  return removed;
}

let recovered = false;

/**
 * 这次进程启动时把上一次的 running/starting 全部改成 needs_confirm：
 * 进程已经换了，票据和 broker 记录都不在，绝不能让它们自动重发。
 */
export function recoverQueuedRuns(): void {
  if (recovered) return;
  recovered = true;
  const entries = readQueuedRuns();
  let touched = false;
  const next = entries.map((entry) => {
    if (entry.status !== 'running' && entry.status !== 'starting') return entry;
    touched = true;
    return {
      ...entry,
      status: 'needs_confirm' as QueuedRunStatus,
      run_id: entry.status === 'running' ? entry.run_id : null,
      note: '应用重启前这件事还没跑完；旧票据已失效，需要你重新确认后才会再次启动。',
    };
  });
  if (touched) writeQueuedRuns(next);
}

export function isQueuedRunActive(entry: QueuedRunEntry): boolean {
  return entry.status === 'pending' || entry.status === 'starting' || entry.status === 'running';
}

export function describeQueuedRunStatus(input: {
  status: QueuedRunStatus;
  expected_output?: string | null;
}): string {
  switch (input.status) {
    case 'pending':
      return '排队中';
    case 'starting':
      return '正在启动';
    case 'running':
      return '运行中';
    case 'done':
      return input.expected_output === 'action_step_draft' ? '已产出行动草稿' : '已完成';
    case 'failed':
      return '失败';
    case 'needs_confirm':
      return '需要重新确认';
    case 'cancelled':
      return '已取消';
    default:
      return '未知';
  }
}

let pumping = false;
let retryTimer: number | null = null;

export function scheduleQueuePump(delayMs = 0): void {
  if (typeof window === 'undefined') return;
  if (retryTimer !== null) window.clearTimeout(retryTimer);
  retryTimer = window.setTimeout(() => {
    retryTimer = null;
    void pumpQueue();
  }, Math.max(0, delayMs));
}

async function brokerBusy(): Promise<boolean> {
  try {
    const status = await agentRunStatus();
    return Array.isArray(status.active_runs) && status.active_runs.length > 0;
  } catch {
    // 读不到 broker 状态时保守处理：当作忙，绝不贸然启动。
    return true;
  }
}

async function settleActive(entry: QueuedRunEntry): Promise<boolean> {
  if (entry.status === 'starting') {
    // 卡在 starting：可能是上一次进程崩在启动中，放回待确认。
    patchEntry(entry.id, { status: 'needs_confirm', note: '上次启动没有完成，需要重新确认。' });
    return true;
  }
  if (!entry.run_id) {
    patchEntry(entry.id, { status: 'needs_confirm', note: '这次运行没有留下 run_id，需要重新确认。' });
    return true;
  }
  try {
    const status = await agentRunRunStatus(entry.run_id, entry.instance_id ?? undefined);
    if (status.status === 'running' || status.status === 'termination_pending') return false;
    const terminal = status.status;
    const ok = terminal === 'completed';
    patchEntry(entry.id, {
      status: ok ? 'done' : terminal === 'cancelled' ? 'cancelled' : 'failed',
      ended_at: new Date().toISOString(),
      error_code: null,
      error_text: ok ? null : `运行结束状态：${terminal}`,
      note: ok ? '这一件做完了，已经把结果挂到这次任务里。' : '',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 比对「用户确认过的范围」与「现在重算出来的范围」。
 * 只做判定，不改任何业务值；返回 null 表示完全一致，可以按原范围启动。
 */
function describeScopeDrift(
  confirmed: ConfirmedRunScope,
  actual: ConfirmedRunScope,
): { code: string; text: string } | null {
  if (confirmed.anchor_id !== actual.anchor_id) {
    return {
      code: 'ERR_SCOPE_ANCHOR_CHANGED',
      text: '你选的主要资料在排队期间换了（可能被移除或不再是候选），本次没有启动。',
    };
  }
  if (confirmed.generation !== actual.generation) {
    return {
      code: 'ERR_SCOPE_GENERATION_CHANGED',
      text: `范围代次从 ${confirmed.generation} 变成 ${actual.generation}，本次没有启动。`,
    };
  }
  if (confirmed.selection_commitment !== actual.selection_commitment
    || confirmed.projection_commitment !== actual.projection_commitment) {
    return {
      code: 'ERR_SCOPE_COMMITMENT_CHANGED',
      text: '这次发送的资料集合或工具处理结果变了，本次没有启动。',
    };
  }
  const extra = actual.delivered_ids.filter((id) => !confirmed.delivered_ids.includes(id));
  if (extra.length > 0) {
    return {
      code: 'ERR_SCOPE_WIDENED',
      text: `比确认时多出 ${extra.length} 项资料会送给模型，本次没有启动。`,
    };
  }
  const missing = confirmed.delivered_ids.filter((id) => !actual.delivered_ids.includes(id));
  if (missing.length > 0) {
    return {
      code: 'ERR_SCOPE_NARROWED',
      text: `比确认时少了 ${missing.length} 项资料，本次没有启动。`,
    };
  }
  return null;
}

/** 启动一条排队项：重新准备范围 → 启动。返回 'started' / 'busy' / 'blocked'。 */
async function dispatch(entry: QueuedRunEntry): Promise<'started' | 'busy' | 'blocked'> {
  if (await brokerBusy()) return 'busy';
  // 跨场景：排队期间计划可能过期、场景被删或范围被改。派发前用与「总启动 /
  // 单项重试」同一个判定复核一遍，任何一项变了就停在执行前，绝不先跑再说。
  if (entry.kind === 'cross_scene' && entry.synthesis_id && entry.row_key) {
    const { authorizeCrossSceneRow } = await import('./cross-scene-plan');
    const auth = await authorizeCrossSceneRow(entry.synthesis_id, entry.row_key);
    if (!auth.ok) {
      patchEntry(entry.id, {
        status: 'needs_confirm',
        error_code: auth.code ?? 'ERR_PLAN_UNAUTHORIZED',
        error_text: auth.detail ?? '这一行没有通过授权复核。',
        note: '授权在排队期间变了，这一行停在执行前，需要你重新确认。',
      });
      return 'blocked';
    }
  }
  if (entry.kind === 'workbench') {
    // 临时工作台的确认单是主进程签发的单次票据，按卡片要求「排队不存票据」：
    // 轮到它时只能把用户请回来重新确认发送范围，绝不代替用户确认。
    patchEntry(entry.id, {
      status: 'needs_confirm',
      error_code: 'ERR_QUEUE_NEEDS_CONFIRM',
      error_text: '轮到这次工作台运行了：确认票据不落盘，请回工作台按当前范围重新确认后再启动。',
      note: '轮到了，等你回工作台确认。',
    });
    return 'blocked';
  }
  patchEntry(entry.id, { status: 'starting', attempts: entry.attempts + 1, error_code: null, error_text: null });
  try {
    if (entry.instance_id) {
      // 用户选的主要资料随排队项一起落盘：这里按它准备，不再默认 candidates[0]。
      const prep = await prepareSceneRun(entry.instance_id, {
        anchorId: entry.confirmed_scope?.anchor_id ?? null,
      });
      const drift = entry.confirmed_scope
        ? describeScopeDrift(entry.confirmed_scope, {
          anchor_id: prep.anchor.id,
          selection_commitment: prep.selectionCommitment,
          projection_commitment: prep.projectionCommitment,
          generation: prep.generation,
          delivered_ids: prep.expectedDeliveredIds,
        })
        : { code: 'ERR_SCOPE_UNVERIFIED', text: '这条排队项没有记录你确认过的范围，本次没有启动。' };
      if (drift) {
        patchEntry(entry.id, {
          status: 'needs_confirm',
          error_code: drift.code,
          error_text: drift.text,
          note: '轮到它时范围对不上，停在发送前——请回场景重新查看实际范围再确认。',
        });
        return 'blocked';
      }
      const run = await agentRunStart({
        purpose: prep.purpose,
        anchor: prep.anchor,
        selected_ids: prep.selectedIds,
        expected_commitment: prep.selectionCommitment,
        expected_projection_commitment: prep.projectionCommitment,
        expected_generation: prep.generation,
        expected_delivered_ids: prep.expectedDeliveredIds,
        task_directive: {
          request_text: entry.request_text,
          capability_ids: prep.capabilityIds,
          expected_output: entry.expected_output,
        },
        scene_instance_id: entry.instance_id,
        scene_preview_id: prep.previewId,
      });
      patchEntry(entry.id, {
        status: 'running',
        run_id: run.run_id,
        started_at: new Date().toISOString(),
        note: `已按你确认的范围送达 ${prep.deliveredCount} 条${prep.filteredOutCount > 0 ? `（剔除 ${prep.filteredOutCount} 条）` : ''}。`,
      });
      return 'started';
    }
    if (!entry.plain) {
      patchEntry(entry.id, { status: 'needs_confirm', error_code: 'ERR_QUEUE_TARGET_MISSING', note: '这条排队项没有可用的运行目标。' });
      return 'blocked';
    }
    // 普通思辨/工作台：没有场景实例，只按锚点 + selected_ids 重新预览。
    const { getKnowledgeContextPackagePreview } = await import('./data-command');
    const preview = await getKnowledgeContextPackagePreview({
      purpose: entry.plain.purpose,
      anchor: { type: entry.plain.anchor_type, id: entry.plain.anchor_id },
      selected_ids: entry.plain.selected_ids,
    });
    const projection = preview.agent_projection;
    if (!projection || projection.blocked_count > 0) {
      patchEntry(entry.id, {
        status: 'needs_confirm',
        error_code: projection ? 'ERR_AGENT_PROJECTION_BLOCKED' : 'ERR_AGENT_PROJECTION_UNAVAILABLE',
        note: '轮到时资料范围变了，需要重新确认。',
      });
      return 'blocked';
    }
    const actualScope: ConfirmedRunScope = {
      anchor_id: entry.plain.anchor_id,
      selection_commitment: preview.context_package?.selection_commitment ?? '',
      projection_commitment: projection.projection_commitment,
      generation: preview.generation,
      delivered_ids: Array.isArray(projection.requested_ids) ? projection.requested_ids : entry.plain.selected_ids,
    };
    const drift = entry.confirmed_scope
      ? describeScopeDrift(entry.confirmed_scope, actualScope)
      : { code: 'ERR_SCOPE_UNVERIFIED', text: '这条排队项没有记录你确认过的范围，本次没有启动。' };
    if (drift) {
      patchEntry(entry.id, {
        status: 'needs_confirm',
        error_code: drift.code,
        error_text: drift.text,
        note: '轮到它时范围对不上，停在发送前——请回知识工作台重新确认实际范围。',
      });
      return 'blocked';
    }
    const run = await agentRunStart({
      purpose: entry.plain.purpose,
      anchor: { type: entry.plain.anchor_type, id: entry.plain.anchor_id },
      selected_ids: entry.plain.selected_ids,
      expected_commitment: preview.context_package?.selection_commitment ?? '',
      expected_projection_commitment: projection.projection_commitment,
      expected_generation: preview.generation,
      expected_delivered_ids: Array.isArray(projection.requested_ids) ? projection.requested_ids : entry.plain.selected_ids,
      ...(entry.request_text
        ? { task_directive: { request_text: entry.request_text, capability_ids: [], expected_output: entry.expected_output } }
        : {}),
    });
    patchEntry(entry.id, { status: 'running', run_id: run.run_id, started_at: new Date().toISOString() });
    return 'started';
  } catch (err) {
    const code = typeof err === 'object' && err && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
    const message = err instanceof Error ? err.message : '启动失败';
    if (code === 'ERR_AGENT_BUSY') {
      patchEntry(entry.id, { status: 'pending' });
      return 'busy';
    }
    patchEntry(entry.id, {
      status: code.startsWith('ERR_AGENT_') || code.startsWith('ERR_SCENE_') || code.startsWith('ERR_PLAN_') ? 'needs_confirm' : 'failed',
      error_code: code || 'ERR_QUEUE_DISPATCH',
      error_text: message,
      note: '轮到时复核没通过，需要你回来看一眼再重新确认。',
    });
    return 'blocked';
  }
}

/**
 * 推进队列：先结算正在跑的那件，再启动下一条 pending。
 * 同一时刻只允许一个 pump 在跑（re-entrant 说明有人在并行调用，直接退出）。
 */
export async function pumpQueue(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    for (let guard = 0; guard < 30; guard += 1) {
      const entries = readQueuedRuns();
      const active = entries.find((e) => e.status === 'starting' || e.status === 'running');
      if (active) {
        const settled = await settleActive(active);
        if (settled) continue;
        // 还在跑：留着下一拍再看。没有这一拍，队列会在第一件跑完后永远停住。
        scheduleQueuePump(4000);
        break;
      }
      const next = entries.find((e) => e.status === 'pending');
      if (!next) break;
      const result = await dispatch(next);
      if (result === 'busy') {
        scheduleQueuePump(4000);
        break;
      }
      continue;
    }
  } finally {
    pumping = false;
  }
}

/**
 * 等一条排队项真正拿到 run_id（轮到时由队列派发）。超时返回当前条目，由调用方
 * 如实显示「还在排队」，绝不假装已经启动。
 */
export async function waitForQueueRun(entryId: string, timeoutMs = 6000): Promise<QueuedRunEntry | null> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  scheduleQueuePump(0);
  let latest: QueuedRunEntry | null = null;
  while (Date.now() < deadline) {
    latest = readQueuedRuns().find((entry) => entry.id === entryId) ?? null;
    if (!latest) return null;
    if (latest.run_id) return latest;
    if (latest.status === 'needs_confirm' || latest.status === 'failed' || latest.status === 'cancelled') return latest;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return latest;
}

/** 按 run_id 反查队列项（运行中心与各入口按 ID 回读同一条事实）。 */
export function queuedRunByRunId(runId: string): QueuedRunEntry | null {
  return readQueuedRuns().find((entry) => entry.run_id === runId) ?? null;
}
export function queuedRunSummary(entries: QueuedRunEntry[]): { waiting: number; live: number; blocked: number } {  return {
    waiting: entries.filter((e) => e.status === 'pending').length,
    live: entries.filter((e) => e.status === 'running' || e.status === 'starting').length,
    blocked: entries.filter((e) => e.status === 'needs_confirm').length,
  };
}

/**
 * 常驻心跳：只要队列里还有待办或在跑的事，就定时推进一次。
 *
 * 为什么需要它：队列的推进原本只挂在「用户点了按钮」上，而一件运行跑完是主进程那边的事实，
 * 界面收不到推送。没有心跳，第一件跑完后队列就停在那里，后面的永远轮不到。
 */
let heartbeatTimer: number | null = null;
export function startQueueHeartbeat(intervalMs = 4000): void {
  if (typeof window === 'undefined') return;
  if (heartbeatTimer !== null) return;
  heartbeatTimer = window.setInterval(() => {
    const entries = readQueuedRuns();
    const active = entries.some((e) => isQueuedRunActive(e));
    if (!active) return;
    void pumpQueue();
  }, Math.max(1000, intervalMs));
}