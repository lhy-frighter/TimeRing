/**
 * workbench-session — W4 临时工作台会话（客户端读模型与命令封装）。
 *
 * 契约 docs/WORKBENCH-SESSION-CONTRACT.md v2：会话是「短暂实例」（创建→装配→完成→
 * 归档/放弃→下次找回），存独立文件（主进程单一写者），不进 kernel 正式对象账本。
 * 本模块只做：类型 + 稳定命令封装 + 纯展示辅助（相位文案/可恢复判断/过期判断）。
 * 服务端权威：session_id/时间戳/TTL 均由主进程盖章，客户端不传时钟。
 */

export type WorkbenchSessionPhase =
  | 'draft'
  | 'awaiting_confirmation'
  | 'running'
  | 'action_created'
  | 'archived'
  | 'abandoned';

export interface WorkbenchSessionChangeLogEntry {
  seq: number;
  at: string;
  actor: 'user' | 'system';
  intent: 'create' | 'update' | 'attach_action' | 'archive' | 'abandon';
  fields: string[];
  detail: string;
}

export interface WorkbenchSessionRunStatus {
  run_id: string;
  status: string;
  steps: number;
  ended_at: string;
}

export interface WorkbenchSessionArchivedRef {
  id: string;
  kind: 'action' | 'reflection' | 'knowledge_unit';
  title: string;
}

export interface WorkbenchSessionPendingAction {
  title: string;
  due_date: string | null;
}

export interface WorkbenchSession {
  session_id: string;
  title: string;
  request_text: string;
  origin: 'chat' | 'workbench';
  source_thread_id: string | null;
  source_message_id: string | null;
  phase: WorkbenchSessionPhase;
  selected_material_ids: string[];
  selected_capability_ids: string[];
  confirmed_snapshot: Record<string, unknown> | null;
  run_status: WorkbenchSessionRunStatus | null;
  pending_action: WorkbenchSessionPendingAction | null;
  saved_action_id: string | null;
  reflection_ids: string[];
  keep_plan: { action_ids: string[]; reflection_ids: string[]; knowledge_ids: string[] };
  archived_refs: WorkbenchSessionArchivedRef[];
  archive_receipt_id: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
  change_log: WorkbenchSessionChangeLogEntry[];
  expires_at: string;
  failure_note: string | null;
}

export interface WorkbenchCommandResult<T> {
  ok: boolean;
  code?: string;
  message?: string;
  session?: WorkbenchSession;
  sessions?: WorkbenchSession[];
  existing?: boolean;
  data?: T;
}

type GpDataCommand = (cmd: {
  command: string;
  scope: string;
  input: unknown;
  idempotencyKey?: string;
}) => Promise<WorkbenchCommandResult<unknown>>;

function gpCommand(): GpDataCommand {
  const api = (globalThis as unknown as {
    window?: { electronAPI?: { gpData?: { command?: GpDataCommand } } };
  }).window;
  const fn = api?.electronAPI?.gpData?.command;
  if (typeof fn !== 'function') {
    throw new Error('暂时无法读取最近事项，请在桌面应用中重试。');
  }
  return fn;
}

/** 统一命令封装：scope 固定 local；失败时抛出带稳定码的错误，由调用方分流。 */
export async function workbenchCommand<T = unknown>(
  command: string,
  input: unknown,
  idempotencyKey?: string,
): Promise<WorkbenchCommandResult<T>> {
  const resp = await gpCommand()({ command, scope: 'local', input, idempotencyKey });
  if (!resp || typeof resp !== 'object' || resp.ok !== true) {
    const err = new Error((resp && resp.message) || '工作台会话命令失败') as Error & { code?: string };
    err.code = (resp && resp.code) || 'ERR_SESSION_INTERNAL';
    throw err;
  }
  return resp as WorkbenchCommandResult<T>;
}

export interface CreateWorkbenchSessionInput {
  title: string;
  requestText: string;
  origin: 'chat' | 'workbench';
  sourceThreadId?: string;
  sourceMessageId?: string;
  materialIds?: string[];
  capabilityIds?: string[];
  /** 一次确定的语义提交一个键；重试须沿用同一键（幂等重放返回原会话） */
  idempotencyKey: string;
}

export async function createWorkbenchSession(
  input: CreateWorkbenchSessionInput,
): Promise<WorkbenchCommandResult<unknown>> {
  return workbenchCommand('WorkbenchSessionCreate', {
    title: input.title,
    request_text: input.requestText,
    origin: input.origin,
    source_thread_id: input.sourceThreadId ?? null,
    source_message_id: input.sourceMessageId ?? null,
    selected_material_ids: input.materialIds ?? [],
    selected_capability_ids: input.capabilityIds ?? [],
  }, input.idempotencyKey);
}

export interface UpdateWorkbenchSessionInput {
  sessionId: string;
  baseRevision: number;
  title?: string;
  requestText?: string;
  appendMaterialIds?: string[];
  appendCapabilityIds?: string[];
  advancePhaseTo?: WorkbenchSessionPhase;
  confirmedSnapshot?: Record<string, unknown>;
  pendingAction?: WorkbenchSessionPendingAction;
  detail?: string;
}

export async function updateWorkbenchSession(
  input: UpdateWorkbenchSessionInput,
): Promise<WorkbenchCommandResult<unknown>> {
  return workbenchCommand('WorkbenchSessionUpdate', {
    session_id: input.sessionId,
    base_revision: input.baseRevision,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.requestText !== undefined ? { request_text: input.requestText } : {}),
    append_material_ids: input.appendMaterialIds ?? [],
    append_capability_ids: input.appendCapabilityIds ?? [],
    ...(input.advancePhaseTo !== undefined ? { advance_phase_to: input.advancePhaseTo } : {}),
    ...(input.confirmedSnapshot !== undefined ? { confirmed_snapshot: input.confirmedSnapshot } : {}),
    ...(input.pendingAction !== undefined ? { pending_action: input.pendingAction } : {}),
    detail: input.detail ?? '',
  });
}

/**
 * 行动创建的确定性幂等键（W4 收口 1）：同一会话的「确认创建行动」永远用同一键，
 * 崩溃窗口（CreateAction 已提交、AttachAction 未落定）恢复时重放同键同 input，
 * 只找回原行动，不会创建第二条。
 */
export function workbenchActionIdempotencyKey(sessionId: string): string {
  return `wb-action:${sessionId}`;
}

export async function attachActionToSession(input: {
  sessionId: string;
  baseRevision: number;
  actionId: string;
  reflectionIds?: string[];
  runStatus?: WorkbenchSessionRunStatus | null;
  detail?: string;
}): Promise<WorkbenchCommandResult<unknown>> {
  return workbenchCommand('WorkbenchSessionAttachAction', {
    session_id: input.sessionId,
    base_revision: input.baseRevision,
    action_id: input.actionId,
    reflection_ids: input.reflectionIds ?? [],
    run_status: input.runStatus ?? null,
    detail: input.detail ?? '',
  });
}

export async function archiveWorkbenchSession(input: {
  sessionId: string;
  baseRevision: number;
  keepPlan: { action_ids: string[]; reflection_ids: string[]; knowledge_ids: string[] };
  /** 归档引用与回执由主进程核定生成（W4 收口 3）；客户端传值仅作兼容，可省略。 */
  archivedRefs?: WorkbenchSessionArchivedRef[];
  archiveReceiptId?: string;
  detail?: string;
}): Promise<WorkbenchCommandResult<unknown>> {
  return workbenchCommand('WorkbenchSessionArchive', {
    session_id: input.sessionId,
    base_revision: input.baseRevision,
    keep_plan: input.keepPlan,
    detail: input.detail ?? '',
  });
}

export async function abandonWorkbenchSession(input: {
  sessionId: string;
  baseRevision: number;
  reason?: string;
  /** 放弃时同步终止的运行 ID（主进程据此 cancel 运行；可选）。 */
  runId?: string;
}): Promise<WorkbenchCommandResult<unknown>> {
  return workbenchCommand('WorkbenchSessionAbandon', {
    session_id: input.sessionId,
    base_revision: input.baseRevision,
    reason: input.reason ?? '',
    ...(input.runId ? { run_id: input.runId } : {}),
  });
}

export async function listWorkbenchSessions(options?: {
  includeExpired?: boolean;
}): Promise<WorkbenchSession[]> {
  const resp = await workbenchCommand<unknown>('WorkbenchSessionList', {
    include_expired: options?.includeExpired === true,
  });
  return Array.isArray(resp.sessions) ? (resp.sessions as WorkbenchSession[]) : [];
}

export async function getWorkbenchSession(sessionId: string): Promise<WorkbenchSession | null> {
  const resp = await workbenchCommand<unknown>('WorkbenchSessionGet', { session_id: sessionId });
  return (resp.session as WorkbenchSession) ?? null;
}

/* ── 纯展示辅助（可单测） ── */

/** 相位 → 用户可读文案 */
export function describeSessionPhase(phase: WorkbenchSessionPhase): string {
  switch (phase) {
    case 'draft':
      return '草稿（尚未确认执行）';
    case 'awaiting_confirmation':
      return '等待确认（模型运行前需你点头）';
    case 'running':
      return '受控思辨运行中';
    case 'action_created':
      return '行动已创建（可完成与复盘）';
    case 'archived':
      return '已归档（成果已并入档案）';
    case 'abandoned':
      return '已放弃（临时态已收敛）';
    default:
      return String(phase);
  }
}

/** 终态 = 已封存，不再接受任何变更 */
export function isSessionTerminal(phase: WorkbenchSessionPhase): boolean {
  return phase === 'archived' || phase === 'abandoned';
}

/** 可恢复/可继续的会话（非终态且未过期） */
export function isSessionRecoverable(
  session: Pick<WorkbenchSession, 'phase' | 'expires_at'>,
  now: Date = new Date(),
): boolean {
  if (isSessionTerminal(session.phase)) return false;
  const t = Date.parse(session.expires_at);
  if (Number.isNaN(t)) return true; // 非法时间不武断判死（主进程 TTL 过滤兜底）
  return t > now.getTime();
}

/** 会话是否已过期（只读展示用；权威过滤在主进程 TTL） */
export function isSessionExpired(
  session: Pick<WorkbenchSession, 'expires_at'>,
  now: Date = new Date(),
): boolean {
  const t = Date.parse(session.expires_at);
  if (Number.isNaN(t)) return false;
  return t <= now.getTime();
}

/** 变更日志的最新摘要（溯源展示：最近一条） */
export function latestChangeSummary(session: WorkbenchSession): string {
  const last = session.change_log && session.change_log.length > 0
    ? session.change_log[session.change_log.length - 1]
    : null;
  if (!last) return '';
  const fieldText = last.fields.length > 0 ? `（${last.fields.join('、')}）` : '';
  return `#${last.seq} ${last.actor === 'user' ? '用户' : '系统'} ${last.intent}${fieldText}${last.detail ? '：' + last.detail : ''}`;
}
