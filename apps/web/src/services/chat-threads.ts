/**
 * chat-threads — 对话多线程的工作数据层（M2A 反馈⑤）。
 *
 * 定位（与成长内核严格分离，对齐 0011 事实权威）：
 * - 对话线程是【工作区数据】：可多路新建/切换/删除，默认不进个人模型、不进 event-ledger；
 *   只有用户在界面上点"沉淀"并过确认门，内容才进入内核。删除线程不影响已沉淀对象。
 * - 持久化在独立 localStorage 键 gp:chat-threads（与外观/情境快照同级），localStorage
 *   过渡期内容量受限，故带"最旧优先"修剪与配额容错；M3 文件双轨后改为文件存储。
 * - 全部为纯函数（状态进、新状态出），不依赖 React，便于单测；时钟与 id 由调用方注入。
 */
import type { DialogueMode } from './dialogue';

export const CHAT_THREADS_KEY = 'gp:chat-threads';
/** 自动标题取首句的最大字符数 */
export const TITLE_MAX = 18;
/** 单线程保留的最近消息条数上界（超出修剪最旧） */
export const PER_THREAD_MSG_CAP = 200;
/** 保留的线程数量上界（超出删最旧，不动当前） */
export const MAX_THREADS = 50;
/** 工作数据软预算（字符数，约合 UTF-16 ≤ ~1.8MB，给内核/其它数据让出 5MB 配额） */
export const SOFT_TOTAL_CHARS = 900_000;

export interface StoredChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  provider?: string;
  level?: number;
  mode?: DialogueMode;
}

export interface ChatThread {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: StoredChatMessage[];
}

export interface ThreadsState {
  /** 始终按 updatedAt 倒序（最新在前） */
  threads: ChatThread[];
  activeId: string | null;
}

/** 极简键值接口（localStorage 与内存假实现都满足） */
export interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface SaveLimits {
  softChars: number;
  perThreadCap: number;
  maxThreads: number;
}

const DEFAULT_LIMITS: SaveLimits = {
  softChars: SOFT_TOTAL_CHARS,
  perThreadCap: PER_THREAD_MSG_CAP,
  maxThreads: MAX_THREADS,
};

export function emptyState(): ThreadsState {
  return { threads: [], activeId: null };
}

/** 首句生成标题：折叠空白、去换行、截断到 TITLE_MAX */
export function autoTitle(text: string): string {
  const oneLine = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!oneLine) return '新对话';
  return oneLine.length > TITLE_MAX ? `${oneLine.slice(0, TITLE_MAX)}…` : oneLine;
}

function sortNewestFirst(threads: ChatThread[]): ChatThread[] {
  return [...threads].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

/** 新建空线程并置为当前（首条消息到达前不落业务语义，UI 可延迟持久化） */
export function createThread(state: ThreadsState, id: string, nowIso: string): ThreadsState {
  const thread: ChatThread = { id, title: '新对话', createdAt: nowIso, updatedAt: nowIso, messages: [] };
  return { threads: [thread, ...state.threads], activeId: id };
}

export function selectThread(state: ThreadsState, id: string): ThreadsState {
  if (!state.threads.some((t) => t.id === id)) return state;
  return { ...state, activeId: id };
}

export function renameThread(state: ThreadsState, id: string, title: string): ThreadsState {
  const clean = title.trim();
  if (!clean) return state;
  return {
    ...state,
    threads: state.threads.map((t) => (t.id === id ? { ...t, title: clean.slice(0, 40) } : t)),
  };
}

/** 删除线程；若删的是当前线程，则回到剩余中最新的一条 */
export function deleteThread(state: ThreadsState, id: string): ThreadsState {
  const threads = state.threads.filter((t) => t.id !== id);
  const activeId = state.activeId === id ? (threads[0]?.id ?? null) : state.activeId;
  return { threads, activeId };
}

/**
 * 向指定线程追加消息；threadId 为空或找不到时自动新建一条线程（首条消息即创建）。
 * 首条用户消息同时生成标题；每次追加刷新 updatedAt 并把线程提到最前。
 */
export function appendMessage(
  state: ThreadsState,
  threadId: string | null,
  msg: StoredChatMessage,
  idFactory: () => string,
  nowIso: string,
): { state: ThreadsState; threadId: string } {
  let base = state;
  let targetId = threadId;
  if (!targetId || !state.threads.some((t) => t.id === targetId)) {
    targetId = idFactory();
    base = createThread(state, targetId, nowIso);
  }
  const threads = base.threads.map((t) => {
    if (t.id !== targetId) return t;
    const isFirstUser = t.messages.length === 0 && msg.role === 'user';
    return {
      ...t,
      title: isFirstUser ? autoTitle(msg.content) : t.title,
      updatedAt: nowIso,
      messages: [...t.messages, msg],
    };
  });
  return { state: { threads: sortNewestFirst(threads), activeId: targetId }, threadId: targetId };
}

export function activeThread(state: ThreadsState): ChatThread | null {
  return state.threads.find((t) => t.id === state.activeId) ?? null;
}

/** 序列化体积（字符数，作为本地配额的保守度量） */
export function measureChars(state: ThreadsState): number {
  return JSON.stringify(state).length;
}

/**
 * 最旧优先修剪到预算内：①线程数封顶 ②每线程消息条数封顶 ③仍超预算则从最旧的非当前线程开始删。
 * 纯函数，返回新状态；当前线程始终保留。
 */
export function evictToFit(state: ThreadsState, limits: SaveLimits = DEFAULT_LIMITS): ThreadsState {
  // ② 每线程消息条数封顶（保留最近 N 条）
  let threads = state.threads.map((t) =>
    t.messages.length > limits.perThreadCap
      ? { ...t, messages: t.messages.slice(t.messages.length - limits.perThreadCap) }
      : t,
  );
  // ① 线程数量封顶：按最新排序后保留前 maxThreads，且保住当前线程
  threads = sortNewestFirst(threads);
  if (threads.length > limits.maxThreads) {
    const kept = new Set(threads.slice(0, limits.maxThreads).map((t) => t.id));
    if (state.activeId) kept.add(state.activeId);
    threads = threads.filter((t) => kept.has(t.id));
  }
  // ③ 总量超预算：反复删除最旧的非当前线程
  let next: ThreadsState = { threads, activeId: state.activeId };
  while (measureChars(next) > limits.softChars) {
    const oldestNonActive = [...next.threads]
      .reverse()
      .find((t) => t.id !== next.activeId);
    if (!oldestNonActive) break; // 只剩当前线程，停止（由 setItem 的失败兜底）
    next = deleteThread(next, oldestNonActive.id);
  }
  return next;
}

/** 读取并校验；任何损坏/异常都安全回到空状态，绝不抛给界面 */
export function loadState(kv: KV): ThreadsState {
  try {
    const raw = kv.getItem(CHAT_THREADS_KEY);
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return emptyState();
    const obj = parsed as Partial<ThreadsState>;
    if (!Array.isArray(obj.threads)) return emptyState();
    const threads: ChatThread[] = obj.threads
      .filter((t): t is ChatThread => !!t && Array.isArray((t as ChatThread).messages) && typeof (t as ChatThread).id === 'string')
      .map((t) => ({
        id: t.id,
        title: typeof t.title === 'string' ? t.title : '新对话',
        createdAt: typeof t.createdAt === 'string' ? t.createdAt : new Date(0).toISOString(),
        updatedAt: typeof t.updatedAt === 'string' ? t.updatedAt : new Date(0).toISOString(),
        messages: t.messages.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string'),
      }));
    const activeId = typeof obj.activeId === 'string' && threads.some((t) => t.id === obj.activeId) ? obj.activeId : (threads[0]?.id ?? null);
    return { threads: sortNewestFirst(threads), activeId };
  } catch {
    return emptyState();
  }
}

/**
 * 持久化：先修剪，再写入；setItem 抛配额错误时继续删最旧非当前线程并重试。
 * 绝不因存储失败阻断对话——最坏情况是本次只活在内存里。返回最终状态（可能被修剪）与是否落盘。
 */
export function saveState(kv: KV, state: ThreadsState, limits: SaveLimits = DEFAULT_LIMITS): { ok: boolean; state: ThreadsState } {
  let candidate = evictToFit(state, limits);
  const tryWrite = (s: ThreadsState): boolean => {
    try {
      kv.setItem(CHAT_THREADS_KEY, JSON.stringify(s));
      return true;
    } catch {
      return false;
    }
  };
  if (tryWrite(candidate)) return { ok: true, state: candidate };
  // 配额失败：逐个删除最旧的非当前线程后重试
  while (candidate.threads.some((t) => t.id !== candidate.activeId)) {
    const oldest = [...candidate.threads].reverse().find((t) => t.id !== candidate.activeId);
    if (!oldest) break;
    candidate = deleteThread(candidate, oldest.id);
    if (tryWrite(candidate)) return { ok: true, state: candidate };
  }
  return { ok: false, state: candidate };
}
