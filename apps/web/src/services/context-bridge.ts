// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage/IndexedDB），不具 hard-delete 资格。
// 复判裁决：Browser 持久化整组豁免，逐写点不接入 PersistenceGate。

/**
 * context-bridge — 9B-2b 渲染层情境桥。
 *
 * 桌面 file 权威模式：情境是主进程权威 context_input 对象，本模块只发领域命令、从投影读取，
 *   绝不自报正文（"从消息建情境"只给 source_ref，正文由主进程读取 Message）。
 * web / legacy：回退到单条 gp:context-snapshot 字符串（旧链路，不双写；迁移留 D2）。
 *
 * 四个动作始终独立：保存 ≠ 设当前(current) ≠ 本次携带(per-turn selection) ≠ 长期沉淀。
 */
import { hasMainConversation, readConversationSession } from './conversation-bridge';

export interface ContextInputObj {
  id: string;
  type: 'context_input';
  status: 'proposed' | 'active' | 'superseded' | 'archived';
  scope_ref: string;
  origin: string;
  content: string;
  is_current: boolean;
  effective_sensitivity?: string;
  expires_at?: string | null;
  confirmed_at?: string | null;
  created_at?: string;
  [k: string]: unknown;
}

export interface ContextSelection {
  mode: 'none' | 'selected';
  context_input_ids?: string[];
}

interface ElectronShape {
  electronAPI?: {
    gpData?: { command: (cmd: unknown) => Promise<{ ok: boolean; code?: string; message?: string; objects?: unknown[]; receipt?: unknown }> };
  };
}
function gp() {
  return (typeof window !== 'undefined' ? (window as unknown as ElectronShape).electronAPI?.gpData : undefined);
}

export async function isFileContextMode(): Promise<boolean> {
  return hasMainConversation() && (await readConversationSession())?.mode === 'file';
}

/** 从文件投影中取全部情境对象（工作空间记录，不进成长投影） */
export function contextsFromObjects(objects: { type?: string }[] | undefined): ContextInputObj[] {
  if (!Array.isArray(objects)) return [];
  return objects.filter((o): o is ContextInputObj => o.type === 'context_input');
}

function scopeThread(threadId: string | null | undefined): string {
  return threadId ? `conversation_thread:${threadId}` : 'global_workspace';
}

/** 某 scope 内当前情境（is_current 且未归档/被取代），取最新一条 */
export function currentInScope(list: ContextInputObj[], scopeRef: string): ContextInputObj | null {
  return list
    .filter((c) => c.scope_ref === scopeRef && c.is_current === true && c.status !== 'archived' && c.status !== 'superseded')
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0] ?? null;
}

export function isStale(c: ContextInputObj, now = Date.now()): boolean {
  return Boolean(c.expires_at && Date.parse(c.expires_at) <= now);
}

async function send(command: string, input: Record<string, unknown>) {
  const api = gp();
  if (!api?.command) throw new Error('ERR_NO_BRIDGE');
  const idempotencyKey = 'ctx-' + command.toLowerCase() + '-' + crypto.randomUUID();
  // scope 必须显式传 'local'：主进程 checkScopePermission 是 fail-closed（缺失即 ERR_SCOPE_DENIED）
  const res = await api.command({ command, scope: 'local', input, idempotencyKey });
  if (!res.ok) throw new Error(res.code || 'ERR_CONTEXT_SAVE');
  return res;
}

/** 从一条消息建情境：renderer 只给 source_ref 与 scope；AI 消息会被主进程落为待确认候选 */
export function createContextFromMessage(args: { sourceRef: string; threadId: string | null; asGlobal: boolean; makeCurrent?: boolean }) {
  return send('CreateContextFromMessage', {
    source_ref: args.sourceRef,
    scope_ref: args.asGlobal ? 'global_workspace' : scopeThread(args.threadId),
    ...(args.makeCurrent !== undefined ? { make_current: args.makeCurrent } : {}),
  });
}

/**
 * 用户手动新建一条情境（此刻页），或把一条**选中证据**带入当轮（问题枝条 → 深入思辨）。
 *
 * 带入证据必须走这条路而不是把正文拼进聊天输入：只有显式情境对象才会被主进程的
 * `resolveSelectedContexts` 读到，`authorizeSend` 才能按 `effective_sensitivity`
 * 判断是否需要云端授权。拼进文本的片段对授权判断是**不可见**的。
 * `source_ref` / `declared_sensitivity` / `reference_kind` 保留可回溯出处与敏感级别。
 */
export function createUserContext(args: {
  scopeRef: string;
  content: string;
  makeCurrent?: boolean;
  /** 来源对象（材料 document / 旧经验 reflection），保留出处以便回溯 */
  sourceRef?: string | null;
  referenceKind?: 'none' | 'verbatim' | 'excerpt' | 'rewrite' | 'ai_summary';
  declaredSensitivity?: 'public' | 'personal' | 'sensitive' | 'restricted';
  dataCategories?: string[];
  origin?: 'user_statement' | 'source_material';
  memoryPolicy?: 'temporary' | 'candidate' | 'long_term';
}) {
  return send('CreateUserContextInput', {
    scope_ref: args.scopeRef,
    content: args.content,
    origin: args.origin ?? 'user_statement',
    ...(args.sourceRef ? { source_ref: args.sourceRef } : {}),
    ...(args.referenceKind ? { reference_kind: args.referenceKind } : {}),
    ...(args.declaredSensitivity ? { declared_sensitivity: args.declaredSensitivity } : {}),
    ...(args.dataCategories ? { data_categories: args.dataCategories } : {}),
    ...(args.memoryPolicy ? { memory_policy: args.memoryPolicy } : {}),
    ...(args.makeCurrent !== undefined ? { make_current: args.makeCurrent } : { make_current: true }),
  });
}

export function activateContext(contextId: string) {
  return send('ActivateContextInput', { context_id: contextId });
}
export function archiveContext(contextId: string) {
  return send('ArchiveContextInput', { context_id: contextId });
}
/** 确认 AI 情境候选：只转为 active 可用，不自动设当前/携带/长期沉淀 */
export function confirmContextCandidate(contextId: string, editedContent?: string) {
  return send('ConfirmContextCandidate', { context_id: contextId, ...(editedContent ? { edited_content: editedContent } : {}) });
}

/* ---------- legacy / web：单条 snapshot 字符串（D2 前保留，不与文件双写） ---------- */
const LEGACY_KEY = 'gp:context-snapshot';
export function legacyGetSnapshot(): string {
  try { return localStorage.getItem(LEGACY_KEY) ?? ''; } catch { return ''; }
}
export function legacySetSnapshot(v: string) {
  try { localStorage.setItem(LEGACY_KEY, v); } catch { /* ignore */ }
}
