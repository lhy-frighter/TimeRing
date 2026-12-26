/**
 * conversation-bridge — 9A-2b-2 渲染层对话桥。
 *
 * 桌面 file 权威模式下，对话不再写 gp:chat-threads(localStorage)，而是：
 *   用户输入 → 主进程 runTurn（原子开轮/模型/原子完成）→ 只读投影流式回推 →
 *   turn_committed 后用文件权威投影替换临时气泡。
 * web / legacy 模式仍走旧 sendDialogue + localStorage，由 ChatPanel 自行分支。
 *
 * 本模块不持有密钥、不组装 system prompt、不伪造 assistant 消息；AI 回复只能来自主进程。
 */
import type { StoredChatMessage, ChatThread, ThreadsState } from './chat-threads';

interface AnyObj {
  id: string;
  type?: string;
  [k: string]: unknown;
}

interface ElectronConversation {
  runTurn(arg: unknown): Promise<MainTurnResult>;
  abort(turnId: string, attempt?: number): Promise<unknown>;
  subscribe(handler: (evt: TurnProjectionEvent) => void): () => void;
}
interface ElectronGpData {
  session(): Promise<FileSession | LegacySession>;
}
interface ElectronApiShape {
  gpConversation?: ElectronConversation;
  gpData?: ElectronGpData;
}

export interface FileSession {
  ok: boolean;
  mode: 'file';
  generation: number;
  projection?: { objects: AnyObj[]; events: unknown[] };
}
export interface LegacySession {
  ok: boolean;
  mode: 'legacy';
  generation: 0;
}
export type ConversationSession = FileSession | LegacySession;

export type TurnProjectionEvent =
  | { kind: 'turn_started' | 'turn_committed'; turn_id: string; attempt: number; thread_id: string; message_id?: string | null; user_message_id?: string }
  | { kind: 'token_delta'; turn_id: string; attempt: number; thread_id: string; delta: string }
  | { kind: 'turn_stopped'; turn_id: string; attempt: number; thread_id: string }
  | { kind: 'turn_failed'; turn_id: string; attempt: number; thread_id: string; error_code?: string | null; awaiting_consent?: boolean };

export interface MainTurnResult {
  ok: boolean;
  replay?: boolean;
  code?: string;
  awaiting_consent?: boolean;
  turn_id?: string;
  thread_id?: string;
  assistant_message_id?: string | null;
  used_message_ids?: string[];
  settled?: string;
  user_message_id?: string;
}

function api(): ElectronApiShape | undefined {
  return (typeof window !== 'undefined' ? (window as unknown as { electronAPI?: ElectronApiShape }).electronAPI : undefined);
}

/** 是否具备主进程对话桥（桌面且暴露 gpConversation） */
export function hasMainConversation(): boolean {
  return Boolean(api()?.gpConversation && api()?.gpData);
}

/** 读取会话模式；无桌面桥返回 null（web 形态） */
export async function readConversationSession(): Promise<ConversationSession | null> {
  const a = api();
  if (!a?.gpData?.session) return null;
  const s = (await a.gpData.session()) as ConversationSession;
  return s && s.ok ? s : null;
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

/**
 * 把文件权威投影里的 conversation_thread/message 映射成 ChatPanel 使用的 ThreadsState。
 * 纯函数，不读 localStorage；conversation_turn 只是执行态，不进消息列表。
 */
export function fileThreadsFromProjection(objects: AnyObj[] | undefined): ThreadsState {
  if (!Array.isArray(objects)) return { threads: [], activeId: null };
  const threads = objects.filter((o) => o.type === 'conversation_thread') as Array<Record<string, unknown>>;
  const mapped: ChatThread[] = [];
  for (const t of threads) {
    const order = Array.isArray(t.message_ids) ? (t.message_ids as string[]) : [];
    const byId = new Map<string, Record<string, unknown>>();
    for (const o of objects) if (o.type === 'message') byId.set(o.id, o as Record<string, unknown>);
    const msgs: StoredChatMessage[] = [];
    for (const mid of order) {
      const m = byId.get(mid);
      if (!m || (m.message_status && m.message_status !== 'complete')) continue;
      const role = m.role === 'assistant' ? 'assistant' : m.role === 'tool' ? 'assistant' : 'user';
      const prov = (m.provenance ?? {}) as { provider?: string };
      msgs.push({
        id: mid,
        role,
        content: asString(m.content),
        ...(prov.provider ? { provider: prov.provider } : {}),
      });
    }
    mapped.push({
      id: asString(t.id),
      title: asString(t.title, '新对话'),
      createdAt: asString(t.created_at),
      updatedAt: asString(t.updated_at, asString(t.created_at)),
      messages: msgs,
    });
  }
  mapped.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return { threads: mapped, activeId: mapped[0]?.id ?? null };
}

export interface RunMainTurnArgs {
  /** 已有线程的内部 UUID；新线程为 null（主进程创建并在结果里返回） */
  threadId: string | null;
  content: string;
  entryMode?: string | null;
  /** 9B-2b：本次明确授权携带哪些情境（默认 none；current 不等于自动携带） */
  contextSelection?: { mode: 'none' | 'selected'; context_input_ids?: string[] };
  provider?: string | null;
  model?: string | null;
  baseUrl?: string | null;
  /** 每段流式增量回调（仅当前 turn） */
  onDelta?: (full: string) => void;
}

export interface RunMainTurnHandle {
  promise: Promise<MainTurnResult>;
  turnId: string;
  unsubscribe: () => void;
}

/** 调主进程 run-turn，订阅只属于本轮的投影；token 只作临时投影，正式消息以结果/再水合为准。 */
export function startMainTurn(arg: RunMainTurnArgs): RunMainTurnHandle {
  const a = api();
  if (!a?.gpConversation) throw new Error('ERR_NO_BRIDGE');
  const turnId = 'turn-' + crypto.randomUUID();
  let acc = '';
  const unsubscribe = a.gpConversation.subscribe((evt) => {
    if (evt.turn_id !== turnId) return; // 严格按本轮过滤，防止跨线程串流
    if (evt.kind === 'token_delta') {
      acc += evt.delta;
      arg.onDelta?.(acc);
    }
  });
  const promise = a.gpConversation.runTurn({
    provider: arg.provider ?? null,
    model: arg.model ?? null,
    baseUrl: arg.baseUrl ?? null,
    idempotencyKey: 'turn-' + crypto.randomUUID(),
    input: {
      ...(arg.threadId ? { thread_id: arg.threadId } : {}),
      content: arg.content,
      turn_id: turnId,
      ...(arg.entryMode ? { entry_mode: arg.entryMode } : {}),
      ...(arg.contextSelection ? { context_selection: arg.contextSelection } : { context_selection: { mode: 'none' } }),
    },
  }) as Promise<MainTurnResult>;
  return { promise, turnId, unsubscribe };
}

/** 用户主动中止本轮 */
export function abortMainTurn(turnId: string, attempt = 1): Promise<unknown> {
  const a = api();
  if (!a?.gpConversation) return Promise.resolve({ ok: false });
  return a.gpConversation.abort(turnId, attempt);
}
