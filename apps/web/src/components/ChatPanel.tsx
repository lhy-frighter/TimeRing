// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage/IndexedDB），不具 hard-delete 资格。
// 复判裁决：Browser 持久化整组豁免，逐写点不接入 PersistenceGate。

/**
 * ChatPanel — 底部上浮的"对话与思考"工作区。
 *
 * 交互原则：
 * - 反馈④：默认"自动判断"（本地 guessMode，Level 0 可用），手动方式收进 ···；模型状态收敛为头部下拉。
 * - 反馈⑤：多路线程——可新建/切换/重命名/删除，多路并行；线程是【工作数据】，持久化在
 *   gp:chat-threads（不进 event-ledger、不进个人模型），只有点"沉淀"并过确认门才写入内核；
 *   删除线程不影响已沉淀对象。localStorage 过渡期带最旧优先修剪与配额容错（见 chat-threads）。
 */
import { useState, useRef, useEffect } from 'react';
import { useKernel } from '../lib/kernel-context';
import { ModelLevel, type ChatMessage } from '@growth-partner/model-gateway';
import { KEYS, matchKey, isTypingTarget } from '../lib/keyboard';
import { timeAgo, objectTitle } from '../lib/format';
import { IconCheck, IconPlus } from './icons';
import { WorkbenchPlanEditor, type ChatWorkbenchSeed } from './WorkbenchPlanEditor';
import { isStorageGate, storageGateCopy } from '../lib/storage-gate-copy';
import { Markdown } from './Markdown';
import { parseActionSteps, isRuleResponse, extractTheme, parseClockMinutes, staggerPlanTitles, DEFAULT_BLOCK_MINUTES, type ActionStepDraft } from '../services/plan-parse';
import {
  sendDialogue,
  previewRoute,
  dataScopeNotice,
  suggestTitle,
  type RouteInfo,
  type DialogueMode,
} from '../services/dialogue';
import { buildDialogueUsage, formatContextReceipt, type ContextUsage } from '../services/context-budget';
import {
  guessMode,
  INTENT_CHIPS,
  MODE_MENU,
  MODE_STATUS,
  EMPTY_COPY,
  REFLECT_FOLLOWUPS,
  type ModeSelection,
} from '../services/auto-mode';
import {
  loadState,
  saveState,
  selectThread,
  renameThread,
  deleteThread,
  appendMessage,
  activeThread,
  type ThreadsState,
  type StoredChatMessage,
} from '../services/chat-threads';
import {
  hasMainConversation,
  readConversationSession,
  fileThreadsFromProjection,
  startMainTurn,
  abortMainTurn,
} from '../services/conversation-bridge';
import {
  contextsFromObjects,
  currentInScope,
  createContextFromMessage,
  createUserContext,
  confirmContextCandidate,
  archiveContext,
  isStale,
  legacySetSnapshot,
  type ContextInputObj,
  type ContextSelection,
} from '../services/context-bridge';
import { hasAttachmentBridge, persistAttachment } from '../services/attachment-bridge';
import { intakeFile, INTAKE_ACCEPT_ATTR, INTAKE_ACCEPT_HINT, FILE_INPUT_STYLE } from '../lib/document-intake';

/** S4 单次最多附件数（与设计文档 §4.3 一致） */
const MAX_ATTACHMENTS = 5;

/** 已落库的附件胶囊：contextId 是携带进当轮用的情境对象，documentId 是可回溯的全文来源 */
interface AttachChip {
  contextId: string;
  documentId: string;
  fileName: string;
  chars: number;
}

/** 对外保留的模式类型（此刻页三入口仍用具体模式作为软先验） */
export type ChatMode = DialogueMode;
type Mode = DialogueMode;

const MODE_LABELS: Record<Mode, string> = {
  organize: '梳理',
  decide: '决策',
  action: '行动',
  review: '复盘',
  reflect: '思辨',
};

const CLOUD_NOTICE_KEY = 'gp:cloud-notice-dismissed';

interface UIMessage extends ChatMessage {
  id: string;
  provider?: string;
  level?: ModelLevel;
  /** 本轮实际生效的模式（自动模式下每轮可能不同，沉淀按钮据此显示） */
  mode?: Mode;
}

type SedimentType = 'goal' | 'action' | 'reflection' | 'note' | 'context';

export function ChatPanel({ open, onClose, onOpenSettings, pageMode = false, entryMode = null, entrySeedText = null, entryCarryContextIds = null, focusMessageId = null, onStartWorkbench = null, onStartCrossScene = null, createdWorkbenchMessageIds = [], onOpenArchive = null }: {
  open: boolean;
  onClose: () => void;
  /** 带明确意图进入（此刻页"开始思辨/拆步骤/聊聊"）：挂载即开一条新空对话并把对话方式预置为该模式；null=普通进入，保持自动判断 */
  entryMode?: Mode | null;
  /** 随意图入口带入的开场文本（如：从问题枝条带入问题与选中的证据）。只预填输入框供用户核对修改，不自动发送。 */
  entrySeedText?: string | null;
  /** 随意图入口带入的显式情境 id（问题枝条把勾选的证据落成 context_input 后交过来）。
   *  只进 carryIds —— 由主进程 resolveSelectedContexts / authorizeSend 判敏感与授权，不进正文文本。 */
  entryCarryContextIds?: string[] | null;
  /** 从状态下拉跳转到"模型与密钥设置"（外观面板内） */
  onOpenSettings?: () => void;
  /** B5a：路由级独立全页（嵌入主内容列、铺满、无遮罩/底部拖拽条），默认 false 为旧浮层 */
  pageMode?: boolean;
  /** 从工作台回到原讨论时定位的消息；存在时不自动滚到底。 */
  focusMessageId?: string | null;
  /** 本会话已从哪些回复成功建立工作台；再次打开只续做，不伪造第二次创建。 */
  createdWorkbenchMessageIds?: string[];
  /** W5：指定回复 → 可编辑计划 → 唯一持久工作台。成功才由原讨论切页，失败保留编辑。 */
  onStartWorkbench?: ((seed: ChatWorkbenchSeed) => Promise<void>) | null;
  /** A3：把这条回复变成跨场景任务的起点（可编辑方案 → 执行前复核 → 汇总）。 */
  onStartCrossScene?: ((seed: { text: string; conversationId: string | null; messageId: string; excerpt: string }) => void) | null;
  /** 档案还没存到本机时，工作台建不了：给一条去存档的路，而不是让人白聊一轮。 */
  onOpenArchive?: (() => void) | null;
}) {
  const { kernel, gateway, commit, modelLevel, modelConfig, storageMode } = useKernel();
  // selection=用户在 ··· 中的档位；seed=入口/意图软先验；lastMode=上一轮实际模式
  const [selection, setSelection] = useState<ModeSelection>('auto');
  const [seed, setSeed] = useState<Mode | null>(entryMode);
  const [lastMode, setLastMode] = useState<Mode | null>(null);
  // 多线程工作数据（file 权威模式由主进程投影水合；legacy/web 才持久化 gp:chat-threads）
  const [threadsState, setThreadsState] = useState<ThreadsState>(() => loadState(localStorage));
  const stateRef = useRef<ThreadsState>(threadsState);
  // null=尚未探测；true=桌面 file 权威（对话不写 localStorage，AI 回复由主进程可信提交）；false=旧链路
  const [fileMode, setFileMode] = useState<boolean | null>(null);
  const fileModeRef = useRef<boolean>(false);
  const activeTurnRef = useRef<{ turnId: string; threadId: string | null } | null>(null);
  const [threadSwitchOpen, setThreadSwitchOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [cloudDismissed, setCloudDismissed] = useState<boolean>(() => {
    try { return localStorage.getItem(CLOUD_NOTICE_KEY) === '1'; } catch { return false; }
  });
  const [sedimentFor, setSedimentFor] = useState<string | null>(null);
  const [workbenchFor, setWorkbenchFor] = useState<string | null>(null);
  const [workbenchBusy, setWorkbenchBusy] = useState<string | null>(null);
  const [workbenchError, setWorkbenchError] = useState('');
  const [sedimentType, setSedimentType] = useState<SedimentType>('note');
  // 9B-2b：file 权威情境对象 + 本次发送携带选择（默认不携带；current 不等于自动携带）
  const [fileContexts, setFileContexts] = useState<ContextInputObj[]>([]);
  const fileContextsRef = useRef<ContextInputObj[]>([]);
  // carry 按当前线程记忆；'none' 或选中的情境 id 列表
  const [carryIds, setCarryIds] = useState<string[]>([]);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [contextBusy, setContextBusy] = useState(false);
  // 设为情境时的作用范围：false=仅本对话，true=全局（此刻页）
  const [contextAsGlobal, setContextAsGlobal] = useState(false);
  // S4 附件：已落库胶囊 + 解析中标记 + 行内错误（失败不阻塞继续输入）
  const [attachChips, setAttachChips] = useState<AttachChip[]>([]);
  const [attachBusy, setAttachBusy] = useState(false);
  const [attachError, setAttachError] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const attachInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftDesc, setDraftDesc] = useState('');
  const [draftTimeframe, setDraftTimeframe] = useState('');
  // 多步计划拆解（反馈⑥/B）：解析出的步骤、各自勾选与可编辑标题
  const [multiSteps, setMultiSteps] = useState<ActionStepDraft[]>([]);
  const [stepChecked, setStepChecked] = useState<boolean[]>([]);
  const [stepTitles, setStepTitles] = useState<string[]>([]);
  // 清单主题标签（从用户原话提取，可改）——作为这批步骤的短期容器名
  const [listName, setListName] = useState('');
  // 自动错开后的提示（已顺延 N 步 / 本就不冲突）
  const [staggerMsg, setStaggerMsg] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const cancelRef = useRef(false);
  // D-28 弹层交互：两个浮层触发按钮的回焦锚点 + Escape 统一关闭
  const modeMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const contextMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const modeMenuRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);

  const active = activeThread(threadsState);
  void fileMode; // 触发异步探测/水合后的重渲染（实际分支判断用 fileModeRef 避免闭包旧值）
  const messages: UIMessage[] = (active?.messages ?? []) as UIMessage[];

  /** 所有线程变更统一经过这里：file 模式只更新内存（权威在主进程文件）；旧链路才持久化 localStorage */
  function mutate(next: ThreadsState) {
    if (fileModeRef.current) {
      stateRef.current = next;
      setThreadsState(next);
      return;
    }
    const saved = saveState(localStorage, next);
    stateRef.current = saved.state;
    setThreadsState(saved.state);
  }

  /** file 模式：从主进程文件权威投影重新水合线程/消息（保持当前选中线程） */
  async function rehydrateFromFile(preferThreadId?: string | null) {
    if (!hasMainConversation()) return;
    const session = await readConversationSession();
    if (!session || session.mode !== 'file') return;
    const next = fileThreadsFromProjection(session.projection?.objects);
    const ctxs = contextsFromObjects(session.projection?.objects as { type?: string }[] | undefined);
    fileContextsRef.current = ctxs;
    setFileContexts(ctxs);
    const keep = preferThreadId ?? stateRef.current.activeId;
    next.activeId = keep && next.threads.some((t) => t.id === keep) ? keep : (next.threads[0]?.id ?? null);
    stateRef.current = next;
    setThreadsState(next);
  }

  // 挂载/打开时探测存储模式：file 权威则以文件投影为准（不读 localStorage 业务数据）
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      const isFile = hasMainConversation() && (await readConversationSession())?.mode === 'file';
      if (cancelled) return;
      fileModeRef.current = isFile;
      setFileMode(isFile);
      if (isFile) await rehydrateFromFile();
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line
  }, [open]);

  // 每次打开：回到"自动"，并以此刻页入口作为软先验（组件常驻挂载，需显式重置）
  useEffect(() => {
    if (open) {
      setSelection('auto');
      setSeed(entryMode);
      setLastMode(lastAssistantMode(stateRef.current));
      setMenuOpen(false);
      setStatusOpen(false);
      setThreadSwitchOpen(false);
    }
  }, [open, entryMode]);

  // D-28：浮层打开时把焦点移入浮层首个菜单项（键盘可达闭环）。
  // 与上面的 Escape 监听配合：键盘打开 → 焦点入浮层 → 选中/Escape → 回焦触发按钮。
  useEffect(() => {
    if (menuOpen) {
      const first = modeMenuRef.current?.querySelector<HTMLButtonElement>('[role^="menuitem"]');
      first?.focus();
    }
  }, [menuOpen]);
  useEffect(() => {
    if (contextMenuOpen) {
      const first = contextMenuRef.current?.querySelector<HTMLButtonElement>('[role^="menuitem"]');
      first?.focus();
    }
  }, [contextMenuOpen]);

  // D-28：两个浮层（对话方式 / 情境选择）统一 Escape 关闭 + 焦点返回触发按钮，
  // 并在 role="menu" 语义下用方向键 / Home / End 循环切换 menuitem 焦点。
  // 用 document 级监听而非 onKeyDown 挂在浮层上——因为浮层内可能有未聚焦项，
  // 或焦点已跑到聊天输入框，Escape 仍应可靠收起并回焦。可输入目标（isTypingTarget）
  // 不劫持方向键。reduce-motion 下不做任何延迟，直接同步 setState + focus()。
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        let handled = false;
        if (menuOpen) {
          setMenuOpen(false);
          modeMenuTriggerRef.current?.focus();
          handled = true;
        }
        if (contextMenuOpen) {
          setContextMenuOpen(false);
          contextMenuTriggerRef.current?.focus();
          handled = true;
        }
        if (handled) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      // 保留 role="menu" 语义：方向键 / Home / End 只在打开的浮层内循环移动焦点。
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
      const menuRef = menuOpen ? modeMenuRef : contextMenuOpen ? contextMenuRef : null;
      if (!menuRef || isTypingTarget(e)) return;
      const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]') ?? []);
      if (items.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      let next: number;
      if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = items.length - 1;
      else if (e.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % items.length;
      else next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
      items[next].focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, menuOpen, contextMenuOpen]);

  useEffect(() => {
    if (focusMessageId) return;
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [threadsState, loading, lastMode, sedimentFor, focusMessageId]);

  useEffect(() => {
    if (!focusMessageId || !open) return;
    const frame = requestAnimationFrame(() => {
      const target = Array.from(scrollRef.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])
        .find((node) => node.dataset.messageId === focusMessageId);
      target?.scrollIntoView({ block: 'center' });
      target?.querySelector<HTMLButtonElement>('[data-testid^="gp-open-workbench-"]')?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusMessageId, open, messages.length]);

  // 发送前路由预判：知情必须在发送之前（显示实际将使用的 model，而非能力等级猜测）
  const [route, setRoute] = useState<RouteInfo | null>(null);
  // C1：最近一次对话实际使用了哪些上下文（六段来源链回执）
  const [lastUsage, setLastUsage] = useState<ContextUsage | null>(null);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    previewRoute(gateway).then((r) => {
      if (cancelled) return;
      setRoute(r);
      // C1：进入对话页即预生成"当前会用到哪些上下文"，发消息后再刷新为本轮实际值，
      // 这样不先发一轮也能在状态下拉里看到回执。
      try { setLastUsage(buildDialogueUsage(kernel.assembleContext(), r.type)); }
      catch (e) { console.warn('[C1] 上下文回执预生成失败', e); }
    }).catch(() => {});
    return () => { cancelled = true; };
    // modelLevel：桌面端密钥状态是异步注入的，就绪后能力等级变化，需要重新预判路由，
    // 否则会在密钥状态回来之前先判成"规则模式"并一直卡住。
  }, [open, gateway, kernel, modelLevel]);

  function dismissCloudNotice() {
    setCloudDismissed(true);
    try { localStorage.setItem(CLOUD_NOTICE_KEY, '1'); } catch { /* ignore */ }
  }

  function resetTurnUi(nextSeed: Mode | null) {
    setSelection('auto');
    setSeed(nextSeed);
    setSedimentFor(null);
    setError('');
    setInput('');
    setMenuOpen(false);
  }

  /** 新建对话：当前若已是空对话则不重复建；否则把当前置空（首条消息到达时才真正建线程） */
  function newThread() {
    if (!active || active.messages.length === 0) { setThreadSwitchOpen(false); return; }
    stateRef.current = { ...stateRef.current, activeId: null };
    setThreadsState(stateRef.current);
    resetTurnUi(null);
    setLastMode(null);
    setThreadSwitchOpen(false);
    // 换线程 = 换归属：上一轮的附件胶囊与携带情境都不再属于这段对话
    setAttachChips([]);
    setAttachError('');
    setCarryIds([]);
  }

  /**
   * 带明确意图的入口（此刻页"开始思辨/拆一个小步骤/聊聊你想做什么"）：
   * 开一条新空对话，并把对话方式直接预置为该模式（不是 auto 软先验，用户仍可在 ··· 改）。
   */
  function startIntentThread(mode: Mode, seedText?: string | null, carryContextIds?: string[] | null) {
    if (active && active.messages.length > 0) {
      stateRef.current = { ...stateRef.current, activeId: null };
      setThreadsState(stateRef.current);
    }
    setSelection(mode);
    setSeed(mode);
    setLastMode(null);
    setError('');
    setInput(seedText ?? '');
    // 带入的显式情境（问题枝条勾选的证据）：只进 carryIds，由主进程判敏感与授权
    setCarryIds(Array.isArray(carryContextIds) && carryContextIds.length > 0 ? [...carryContextIds] : []);
    // 新意图线程不继承上一轮的附件胶囊（附件对象仍在资料库，可在资料页重新带入）
    setAttachChips([]);
    setAttachError('');
    setSedimentFor(null);
    setMultiSteps([]);
    setStepChecked([]);
    setStepTitles([]);
    setListName('');
    setStaggerMsg('');
    setMenuOpen(false);
    setThreadSwitchOpen(false);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }

  // 挂载时若带意图入口（组件每次进入对话页都会重新挂载），开新对话并预置模式；普通进入不触发
  useEffect(() => {
    if (open && entryMode) startIntentThread(entryMode, entrySeedText, entryCarryContextIds);
    // 仅挂载执行一次：entryMode 代表"这一次进入"的意图
    // eslint-disable-next-line
  }, []);

  function chooseThread(id: string) {
    const next = selectThread(stateRef.current, id);
    mutate(next);
    resetTurnUi(null);
    setCarryIds([]);
    setAttachChips([]);
    setAttachError('');
    setContextMenuOpen(false);
    setLastMode(lastAssistantMode(next));
    setThreadSwitchOpen(false);
  }

  function commitRename(id: string) {
    mutate(renameThread(stateRef.current, id, renameValue));
    setRenamingId(null);
    setRenameValue('');
  }

  function removeThread(id: string, e: React.MouseEvent) {
    e.stopPropagation();
    const next = deleteThread(stateRef.current, id);
    stateRef.current = next;
    setThreadsState(next);
    setLastMode(lastAssistantMode(next));
    if (renamingId === id) setRenamingId(null);
  }

  /** file 权威模式发送：主进程原子开轮→模型→原子完成；token 仅临时投影，结束后以文件投影为准 */
  async function submitMain(trimmed: string, effective: Mode) {
    const targetThreadId = stateRef.current.activeId ?? null;
    const nowIso = new Date().toISOString();
    // 乐观显示用户气泡（file 模式 mutate 只进内存，权威以再水合为准）
    const first = appendMessage(stateRef.current, targetThreadId, { id: crypto.randomUUID(), role: 'user', content: trimmed }, () => crypto.randomUUID(), nowIso);
    mutate(first.state);
    const uiThreadId = first.threadId;
    // 流式临时占位 assistant 气泡
    const placeholderId = crypto.randomUUID();
    mutate(appendMessage(stateRef.current, uiThreadId, { id: placeholderId, role: 'assistant', content: '', mode: effective }, () => crypto.randomUUID(), new Date().toISOString()).state);

    setInput(''); setError(''); setLoading(true); cancelRef.current = false;
    // 附件已在发送前落库并转成 context_input，胶囊只服务本轮输入；发出即清空（对象仍留在资料库）。
    setAttachChips([]);
    setAttachError('');
    // 9B-2b：本次携带哪些情境由显式选择决定（默认 none）；只允许全局或本线程、未归档未过期
    const threadScope = `conversation_thread:${targetThreadId ?? ''}`;
    const validCarry = carryIds.filter((id) => {
      const c = fileContextsRef.current.find((x) => x.id === id);
      if (!c || c.status === 'archived' || c.status === 'superseded') return false;
      if (c.expires_at && Date.parse(c.expires_at) <= Date.now()) return false;
      return c.scope_ref === 'global_workspace' || c.scope_ref === threadScope;
    });
    const contextSelection: ContextSelection = validCarry.length
      ? { mode: 'selected', context_input_ids: validCarry }
      : { mode: 'none' };
    // 附件只服务本轮：胶囊清空后若还留在 carryIds 里，下一轮会被静默带上且界面上已看不见。
    // 对象本身仍留在资料库（可回溯/可再带），这里只摘掉「本轮携带」这一层。
    if (attachChips.length) {
      const attached = new Set(attachChips.map((c) => c.contextId));
      setCarryIds((prev) => prev.filter((id) => !attached.has(id)));
    }
    const localModel = modelLevel === ModelLevel.Level1;
    const handle = startMainTurn({
      threadId: targetThreadId,
      content: trimmed,
      entryMode: effective,
      provider: localModel ? 'ollama' : 'deepseek',
      model: localModel ? modelConfig.ollamaModel : modelConfig.deepseekModel,
      baseUrl: localModel ? modelConfig.ollamaBaseUrl : modelConfig.deepseekBaseUrl,
      contextSelection,
      onDelta: (full) => {
        const cur = stateRef.current;
        const next = { ...cur, threads: cur.threads.map((t) => t.id !== uiThreadId ? t : { ...t, messages: t.messages.map((m) => (m.id === placeholderId ? { ...m, content: full } : m)) }) };
        stateRef.current = next; setThreadsState(next);
      },
    });
    activeTurnRef.current = { turnId: handle.turnId, threadId: targetThreadId };
    try {
      const res = await handle.promise;
      if (cancelRef.current) { await rehydrateFromFile(res.thread_id ?? null); return; }
      if (!res.ok) {
        if (res.awaiting_consent || res.code === 'ERR_CONSENT_REQUIRED') {
          setError('尚未授权把对话发送到云端模型。请到模型与密钥设置中授权本次云端发送，或改用本地模型。');
        } else if (res.code === 'ERR_ABORTED' || res.settled === 'aborted') {
          setError('已停止生成。');
        } else {
          setError(res.code ? `请求未完成（${res.code}）。` : '请求失败');
        }
        await rehydrateFromFile(res.thread_id ?? null); // 去掉占位、保留已落盘用户消息
        return;
      }
      // 成功：用文件权威投影替换临时气泡（正式 assistant 消息由主进程提交）
      await rehydrateFromFile(res.thread_id ?? uiThreadId);
      try { setLastUsage(buildDialogueUsage(kernel.assembleContext(), route?.type ?? 'rule', trimmed)); }
      catch (e) { console.warn('[C1] 上下文回执生成失败', e); }
    } catch (e) {
      setError(e instanceof Error ? e.message : '请求失败');
      await rehydrateFromFile().catch(() => {});
    } finally {
      handle.unsubscribe();
      activeTurnRef.current = null;
      setLoading(false);
    }
  }

  /** 统一发送：自动模式先本地预判，手动模式沿用选择；override 用于思辨追问 */
  async function submit(text: string, overrideMode?: Mode) {
    const trimmed = text.trim();
    if (!trimmed || loading) return;

    const effective: Mode = overrideMode
      ?? (selection === 'auto' ? guessMode(trimmed, seed) : selection);
    setLastMode(effective);
    setMenuOpen(false);

    // file 权威模式走主进程 Turn 链路（AI 回复不由 renderer 提交）
    if (fileModeRef.current) return submitMain(trimmed, effective);

    const history: ChatMessage[] = messages.map(({ role, content }) => ({ role, content }));
    const userMsg: UIMessage = { id: crypto.randomUUID(), role: 'user', content: trimmed };
    // 追加用户消息（当前为空时自动创建线程）
    const first = appendMessage(stateRef.current, stateRef.current.activeId, userMsg as StoredChatMessage, () => crypto.randomUUID(), new Date().toISOString());
    mutate(first.state);
    const threadId = first.threadId;

    setInput('');
    setError('');
    setLoading(true);
    cancelRef.current = false;

    try {
      const result = await sendDialogue(kernel, gateway, { mode: effective, text: trimmed, history });
      if (cancelRef.current) return; // 用户点了停止：丢弃本次结果，不追加 AI 消息
      const aiMsg: UIMessage = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: result.text,
        provider: result.provider,
        level: result.level,
        mode: effective,
      };
      mutate(appendMessage(stateRef.current, threadId, aiMsg as StoredChatMessage, () => crypto.randomUUID(), new Date().toISOString()).state);
      // C1：生成"本次使用了哪些信息"回执（已确认内容才计数，候选不进）
      try { setLastUsage(buildDialogueUsage(kernel.assembleContext(), route?.type ?? 'rule', trimmed)); }
      catch (e) { console.warn('[C1] 上下文回执生成失败', e); }
    } catch (e) {
      if (cancelRef.current) return;
      setError(e instanceof Error ? e.message : '请求失败');
    } finally {
      setLoading(false);
    }
  }

  function stop() {
    cancelRef.current = true;
    // file 模式同时通知主进程中止模型请求（不产生正式 assistant 消息）
    if (fileModeRef.current && activeTurnRef.current) {
      void abortMainTurn(activeTurnRef.current.turnId, 1);
    }
    setLoading(false);
    setError('已停止生成。');
  }

  function openSediment(msgId: string, type: SedimentType, content: string) {
    setSedimentFor(msgId);
    setSedimentType(type);
    setMultiSteps([]);
    // 规则模式回应无结构化内容，用用户上一条消息作为标题来源
    const ruleEcho = isRuleResponse(content);
    const userMsg = [...messages].reverse().find((m) => m.role === 'user');
    const titleSource = ruleEcho && userMsg ? userMsg.content : content;

    // 行动模式 + 云端结构化多步计划（≥2 步）→ 多行动草稿卡；规则回应/不足两步回退单条
    if (type === 'action' && !ruleEcho) {
      const steps = parseActionSteps(content);
      if (steps.length >= 2) {
        setMultiSteps(steps);
        setStepChecked(steps.map(() => true));
        setStepTitles(steps.map((s) => s.title));
        setListName(extractTheme(userMsg?.content ?? ''));
        setStaggerMsg('');
        setDraftTitle('');
        setDraftDesc('');
        setDraftTimeframe('');
        return;
      }
    }

    if (type === 'reflection') {
      setDraftTitle('');
      setDraftDesc(ruleEcho && userMsg ? userMsg.content : content);
    } else if (type === 'note') {
      setDraftTitle('');
      setDraftDesc(content);
    } else if (type === 'context') {
      // 设为当前情境：默认取用户自己上一句陈述（如"已经开学了"），而非 AI 的回应
      setDraftTitle('');
      setContextAsGlobal(false);
      setDraftDesc((userMsg?.content ?? content).slice(0, 80));
    } else {
      setDraftTitle(suggestTitle(titleSource, userMsg?.content));
      setDraftDesc(type === 'goal' ? content.slice(0, 300) : '');
    }
    setDraftTimeframe('');
  }

  async function createWorkbench(seed: ChatWorkbenchSeed) {
    if (!onStartWorkbench || workbenchBusy) return;
    setWorkbenchBusy(seed.messageId);
    setWorkbenchError('');
    try {
      await onStartWorkbench(seed);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : '本地服务暂时没有回应';
      const code = cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string' ? cause.code : '';
      // 档案没存到本机是「换个地方存」，不是「创建失败」：不要甩 no-file-param / ERR_NOT_MIGRATED。
      setWorkbenchError(isStorageGate(code)
        ? `${storageGateCopy('工作台').title}。${storageGateCopy('工作台').action}之后再来建，刚才改的标题和步骤都在这里。`
        : `工作台还没有创建成功。你修改的标题和步骤都保留着。（${detail}${code ? ` · ${code}` : ''}）`);
    } finally {
      setWorkbenchBusy(null);
    }
  }

  /** 一键自动错开：本计划步骤按耗时顺序排，并避开已有待办占用的钟点（Level 0，只改标题时间前缀） */
  function staggerSteps() {
    const items = multiSteps.map((s, i) => ({ title: stepTitles[i] ?? s.title, minutes: s.minutes }));
    const occupied = kernel.queryContext({ type: 'action', status: 'active' })
      .filter((a) => {
        const st = (a as Record<string, unknown>).action_status;
        return st === 'pending' || st === 'in-progress';
      })
      .map((a) => {
        const start = parseClockMinutes(objectTitle(a as Record<string, unknown>));
        const cost = ((a as Record<string, unknown>).estimated_cost as string) ?? '';
        const mm = cost.match(/(\d{1,3})\s*分钟/);
        return { start, end: start == null ? -1 : start + (mm ? Number(mm[1]) : DEFAULT_BLOCK_MINUTES) };
      })
      .filter((iv): iv is { start: number; end: number } => iv.start != null);
    const r = staggerPlanTitles(items, occupied);
    setStepTitles(r.titles);
    setStaggerMsg(r.changedCount > 0 ? `已顺延 ${r.changedCount} 步以错开时间（含已有待办）` : '各步骤时间本就不冲突，无需顺延');
  }

  async function submitSediment() {
    // 多步计划走逐条标题，不要求单条 draftTitle
    const isMultiAction = sedimentType === 'action' && multiSteps.length >= 2;
    if (!isMultiAction && sedimentType !== 'reflection' && sedimentType !== 'note' && sedimentType !== 'context' && !draftTitle.trim()) {
      setError('请填写标题');
      return;
    }

    if (sedimentType === 'context') {
      const snapshot = draftDesc.trim();
      if (!snapshot) { setError('请填写当前情境'); return; }
      if (fileModeRef.current) {
        // file 权威：renderer 不自报正文。与来源 AI 消息逐字一致→只交 source_ref 由主进程读取（保留 AI 来源、落待确认候选）；
        // 用户自己的话或改写→用户陈述，按所选 scope 成为可用并设当前。仍不自动加入下一轮发送、不进长期记忆。
        setContextBusy(true);
        try {
          const tid = stateRef.current.activeId ?? null;
          const asGlobal = contextAsGlobal || !tid;
          const srcMsg = sedimentFor
            ? stateRef.current.threads.flatMap((t) => t.messages).find((m) => m.id === sedimentFor)
            : null;
          if (srcMsg && srcMsg.role === 'assistant' && snapshot === String(srcMsg.content).trim()) {
            await createContextFromMessage({ sourceRef: srcMsg.id, threadId: tid, asGlobal });
          } else {
            await createUserContext({
              scopeRef: asGlobal ? 'global_workspace' : `conversation_thread:${tid ?? ''}`,
              content: snapshot,
              makeCurrent: true,
            });
          }
          await rehydrateFromFile();
        } catch (e) {
          setError(`情境保存失败：${e instanceof Error ? e.message : '未知错误'}`);
          return;
        } finally {
          setContextBusy(false);
        }
        setSedimentFor(null);
        setContextAsGlobal(false);
        setError('');
        return;
      }
      // legacy/web：单条 snapshot（D2 前保留，不与文件双写）
      legacySetSnapshot(snapshot);
    } else if (sedimentType === 'note') {
      kernel.recordObject({ type: 'note', content: draftDesc, source: 'user' });
    } else if (sedimentType === 'goal') {
      kernel.proposeChange({
        object_type: 'goal',
        proposed_object: {
          title: draftTitle.trim(),
          description: draftDesc.trim(),
          timeframe: draftTimeframe.trim() || null,
          goal_status: 'active',
        },
        rationale: `对话沉淀（${lastMode ? MODE_LABELS[lastMode] : '梳理'}模式）`,
        impact: 'medium',
        model_used: 'chat-sediment',
      });
    } else if (sedimentType === 'action') {
      // 自动关联最近的活跃目标
      const activeGoals = kernel.queryContext({ type: 'goal', status: 'active' })
        .filter((g) => (g as Record<string, unknown>).goal_status === 'active');
      const parentGoalId = activeGoals.length > 0 ? activeGoals[0].id : null;

      if (multiSteps.length >= 2) {
        // 用户已在卡片上逐条勾选/编辑 = 本人录入：直接生效，不再走第二遍确认门。
        // 建一个短期主题容器（goal），步骤用已有 parent_goal_id + step_number 挂在其下，今日页收进同一个清单框。
        const chosen = multiSteps
          .map((step, i) => ({ step, i, title: (stepTitles[i] ?? step.title).trim() }))
          .filter(({ i, title }) => stepChecked[i] && title);
        if (chosen.length === 0) {
          setError('请至少勾选一个步骤');
          return;
        }
        const theme = listName.trim() || '任务清单';
        const container = kernel.recordObject({
          type: 'goal',
          title: theme,
          description: '由对话计划拆解生成的短期任务清单，步骤完成后可随时放一放或结束它。',
          goal_status: 'active',
        });
        chosen.forEach(({ step, title }, n) => {
          kernel.recordObject({
            type: 'action',
            title,
            description: '',
            action_status: 'pending',
            parent_goal_id: container.id,
            step_number: n + 1,
            estimated_cost: step.minutes ? `${step.minutes} 分钟` : null,
          });
        });
      } else {
        kernel.proposeChange({
          object_type: 'action',
          proposed_object: {
            title: draftTitle.trim(),
            description: draftDesc.trim(),
            action_status: 'pending',
            parent_goal_id: parentGoalId,
          },
          rationale: `对话沉淀（${lastMode ? MODE_LABELS[lastMode] : '梳理'}模式）`,
          impact: 'low',
          model_used: 'chat-sediment',
        });
      }
    } else if (sedimentType === 'reflection') {
      kernel.proposeChange({
        object_type: 'reflection',
        proposed_object: { content: draftDesc.trim() },
        rationale: '对话沉淀（复盘模式）',
        impact: 'low',
        model_used: 'chat-sediment',
      });
    }

    commit();
    setSedimentFor(null);
    setMultiSteps([]);
    setError('');
  }

  // 9B-2b 本次情境：current 不等于自动携带，默认不携带；只提供"全局当前 + 本线程当前"两个轻量选项
  const threadScopeNow = `conversation_thread:${stateRef.current.activeId ?? ''}`;
  const globalCurrentCtx = currentInScope(fileContexts, 'global_workspace');
  const threadCurrentCtx = currentInScope(fileContexts, threadScopeNow);
  const carryOptions = [globalCurrentCtx, threadCurrentCtx].filter(
    (c): c is ContextInputObj => Boolean(c) && !isStale(c as ContextInputObj),
  );
  const proposedContexts = fileMode === true
    ? fileContexts.filter((c) => c.status === 'proposed' && (c.scope_ref === 'global_workspace' || c.scope_ref === threadScopeNow))
    : [];
  // 附件情境有自己的胶囊行，不重复出现在「本次情境」里（两者都进 carryIds，但只展示一处）
  const carriedContexts = carryIds
    .map((id) => fileContexts.find((c) => c.id === id))
    .filter((c): c is ContextInputObj => c !== undefined && !isAttachmentContext(c));

  async function confirmContextRow(id: string) {
    setContextBusy(true);
    try { await confirmContextCandidate(id); await rehydrateFromFile(); }
    catch (e) { setError(`情境确认失败：${e instanceof Error ? e.message : ''}`); }
    finally { setContextBusy(false); }
  }
  async function archiveContextRow(id: string) {
    setContextBusy(true);
    try { await archiveContext(id); setCarryIds((arr) => arr.filter((x) => x !== id)); await rehydrateFromFile(); }
    catch (e) { setError(`情境归档失败：${e instanceof Error ? e.message : ''}`); }
    finally { setContextBusy(false); }
  }
  function toggleCarry(id: string) {
    setCarryIds((arr) => (arr.includes(id) ? arr.filter((x) => x !== id) : [...arr, id]));
  }
  function contextShortLabel(c: ContextInputObj) {
    const prefix = c.scope_ref === 'global_workspace' ? '全局' : '本对话';
    return `${prefix}·${c.content.slice(0, 14)}${c.content.length > 14 ? '…' : ''}`;
  }
  /** 附件情境（tag=chat-attachment）单独用胶囊行展示，不混进「本次情境」列表 */
  function isAttachmentContext(c: ContextInputObj) {
    return Array.isArray(c.tags) && (c.tags as unknown[]).includes('chat-attachment');
  }

  /**
   * S4 附件：选文件 → 解码 → 主进程落库（document + context_input）→ 挂成胶囊。
   * 失败只做行内提示，不清空已成功的附件，也不阻塞继续输入。
   */
  async function handleAttachFiles(files: FileList | File[] | null | undefined) {
    if (!files || attachBusy) return;
    const list = Array.from(files as ArrayLike<File>);
    if (list.length === 0) return;
    const room = MAX_ATTACHMENTS - attachChips.length;
    if (room <= 0) {
      setAttachError(`一次最多带 ${MAX_ATTACHMENTS} 个附件，先移除一些再加。`);
      return;
    }
    const batch = list.slice(0, room);
    setAttachBusy(true);
    setAttachError('');
    const added: AttachChip[] = [];
    const errors: string[] = [];
    for (const file of batch) {
      const intake = await intakeFile(file, { checkCapacity: true });
      if (!intake.ok) {
        errors.push(`${file.name}：${intake.message}`);
        continue;
      }
      if (intake.warning) errors.push(`${file.name}：${intake.warning}`);
      const saved = await persistAttachment({
        fileName: intake.fileName,
        format: intake.format,
        text: intake.text,
        threadId: stateRef.current.activeId ?? null,
      });
      if (!saved.ok || !saved.contextId || !saved.documentId) {
        errors.push(`${file.name}：${saved.message ?? '附件没有存进资料库，请重试'}`);
        continue;
      }
      if (attachChips.some((c) => c.contextId === saved.contextId) || added.some((c) => c.contextId === saved.contextId)) {
        errors.push(`${file.name}：这份文件已经带上了。`);
        continue;
      }
      added.push({
        contextId: saved.contextId,
        documentId: saved.documentId,
        fileName: saved.fileName ?? intake.fileName,
        chars: saved.chars ?? intake.text.length,
      });
    }
    if (added.length) {
      setAttachChips((prev) => [...prev, ...added]);
      // 附件本身就是显式携带：直接并入本次情境选择，与「问题枝条带证据」同一条路。
      setCarryIds((prev) => [...prev, ...added.map((c) => c.contextId).filter((id) => !prev.includes(id))]);
      // 新情境对象必须先进投影，否则 submitMain 的 validCarry 会因查不到而把它过滤掉。
      await rehydrateFromFile();
    }
    if (errors.length) setAttachError(errors.slice(0, 3).join('；'));
    setAttachBusy(false);
    if (attachInputRef.current) attachInputRef.current.value = '';
  }

  function removeAttach(contextId: string) {
    setAttachChips((prev) => prev.filter((c) => c.contextId !== contextId));
    setCarryIds((prev) => prev.filter((id) => id !== contextId));
    setAttachError('');
  }

  if (!open) return null;

  const locationLabel = !route
    ? '正在检查模型…'
    : route.type === 'cloud'
      ? `云端 · ${route.model}`
      : route.type === 'local'
        ? `本机 · ${route.model}`
        : '规则模式（无模型）';
  const showCloudNotice = route?.type === 'cloud' && !cloudDismissed;
  const manualLabel = selection === 'auto' ? null : MODE_MENU.find((m) => m.value === selection)?.label;
  // 空对话中心语料跟随当前方式：手动选择优先，其次意图软先验，最后自动判断
  const emptyMode: ModeSelection = selection !== 'auto' ? selection : (seed ?? 'auto');
  const emptyCopy = EMPTY_COPY[emptyMode];
  const currentTitle = active?.title ?? '新对话';
  const workbenchSource = messages.find((message) => message.id === workbenchFor && message.role === 'assistant') ?? null;

  return (
    <div
      className={pageMode ? undefined : 'gp-scrim'}
      style={pageMode ? {
        position: 'absolute', inset: 0, zIndex: 1,
        display: 'flex', flexDirection: 'column', minHeight: 0,
        // v5：透明让 App 级氛围层（bgfx）透出，对话页不再是死纸面
        backgroundColor: 'transparent',
      } : {
        position: 'fixed', inset: 0, zIndex: 'var(--z-overlay)',
        backgroundColor: 'color-mix(in srgb, var(--color-ink) 25%, transparent)',
        backdropFilter: 'blur(4px)',
        WebkitBackdropFilter: 'blur(4px)',
        display: 'flex', alignItems: 'flex-end', justifyContent: 'center',
        padding: '0 var(--spacing-xl) var(--spacing-xl)',
      }}
      onClick={pageMode ? undefined : onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={pageMode ? undefined : 'gp-sheet-up'}
        style={pageMode ? {
          width: '100%', height: '100%', minHeight: 0,
          backgroundColor: 'transparent',
          overflow: 'hidden',
          display: 'flex', flexDirection: 'column',
        } : {
          width: 'min(1040px, 94vw)',
          height: 'min(84vh, 920px)',
          maxHeight: 'calc(100vh - 2 * var(--spacing-xl))',
          backgroundColor: 'color-mix(in srgb, var(--color-paper) 94%, transparent)',
          backdropFilter: 'blur(20px) saturate(1.2)',
          WebkitBackdropFilter: 'blur(20px) saturate(1.2)',
          border: 'var(--stroke-main) solid var(--color-ink)',
          outline: 'var(--stroke-thin) solid var(--card-outline)',
          outlineOffset: '4px',
          borderRadius: 'var(--radius-card)',
          overflow: 'hidden',
          display: 'flex', flexDirection: 'column',
        }}
      >
        {/* 底部弹层指示条（仅浮层模式） */}
        {!pageMode && (
        <div aria-hidden="true" style={{
          display: 'flex', justifyContent: 'center', padding: '8px 0 2px',
          backgroundColor: 'color-mix(in srgb, var(--color-paper) 70%, transparent)',
        }}>
          <span style={{ width: '44px', height: '4px', borderRadius: 'var(--radius-tag)', backgroundColor: 'var(--color-divider)' }} />
        </div>
        )}

        {/* Header：线程切换器 + 新建 + 模型状态 + × */}
        <div style={{
          padding: 'var(--spacing-sm) var(--spacing-lg)',
          display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 'var(--spacing-sm)',
        }}>
          {/* 多线程：当前话题 ▾ + 新建 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <div style={{ position: 'relative' }}>
              <button
                onClick={() => setThreadSwitchOpen((v) => !v)}
                aria-haspopup="true"
                aria-expanded={threadSwitchOpen}
                title="切换或查看历史对话"
                className="gp-btn-ghost"
                style={{
                  fontSize: 'var(--font-size-page-title)', fontFamily: 'var(--font-family-display)',
                  padding: '2px 8px', minHeight: '32px', border: 'none',
                  display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: 280,
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{currentTitle}</span>
                <span aria-hidden style={{ fontSize: 10, color: 'var(--color-text-muted)' }}>▾</span>
              </button>
              {threadSwitchOpen && (
                <>
                  <div style={{ position: 'fixed', inset: 0, zIndex: 1 }} onClick={() => setThreadSwitchOpen(false)} />
                  <div style={{
                    position: 'absolute', left: 0, top: 'calc(100% + 6px)', zIndex: 3,
                    width: 320, maxHeight: '50vh', overflowY: 'auto', padding: 4,
                    border: 'var(--stroke-thin) solid var(--glass-rim)', borderRadius: 'var(--glass-radius)',
                    background: 'var(--glass-fill), var(--glass-underlay)',
                    boxShadow: 'inset 0 1px 0 var(--glass-highlight), var(--glass-shadow)',
                  }}>
                    <button
                      onClick={newThread}
                      className="gp-btn-secondary"
                      style={{ width: '100%', justifyContent: 'flex-start', minHeight: '34px', marginBottom: 4, fontSize: 'var(--font-size-aux)' }}
                    >
                      ＋ 新建对话
                    </button>
                    {threadsState.threads.length === 0 && (
                      <p style={{ margin: '8px 10px', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
                        还没有历史对话
                      </p>
                    )}
                    {threadsState.threads.map((t) => (
                      <div
                        key={t.id}
                        onClick={() => chooseThread(t.id)}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 6, padding: '7px 8px',
                          borderRadius: 'var(--radius-tag)', cursor: 'pointer',
                          background: t.id === threadsState.activeId ? 'var(--color-accent-soft)' : 'transparent',
                        }}
                      >
                        {renamingId === t.id ? (
                          <input
                            autoFocus
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onBlur={() => commitRename(t.id)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') commitRename(t.id);
                              if (e.key === 'Escape') setRenamingId(null);
                            }}
                            style={{
                              flex: 1, fontSize: 'var(--font-size-aux)', padding: '2px 6px',
                              border: '1px solid var(--color-ink)', borderRadius: 'var(--radius-tag)',
                              fontFamily: 'var(--font-family-body)', background: 'var(--color-paper)', color: 'var(--color-ink)',
                            }}
                          />
                        ) : (
                          <>
                            <span style={{ flex: 1, minWidth: 0, fontSize: 'var(--font-size-aux)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {t.title}
                            </span>
                            <span style={{ flexShrink: 0, fontSize: 'var(--font-size-caption)', color: 'var(--color-text-disabled)' }}>
                              {timeAgo(t.updatedAt)}
                            </span>
                            <button
                              title="重命名"
                              onClick={(e) => { e.stopPropagation(); setRenamingId(t.id); setRenameValue(t.title); }}
                              style={rowMiniBtn}
                            >
                              ✎
                            </button>
                          </>
                        )}
                        <button title="删除此对话" onClick={(e) => removeThread(t.id, e)} style={rowMiniBtn}>
                          ×
                        </button>
                      </div>
                    ))}
                    <p style={{ margin: '6px 8px 2px', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-disabled)', lineHeight: 1.5 }}>
                      对话是工作记录，不进入个人模型；删除对话不影响你已沉淀的目标与行动。
                    </p>
                  </div>
                </>
              )}
            </div>
            <button
              onClick={newThread}
              title="新建对话"
              className="gp-btn-ghost"
              style={{ border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-tag)', minHeight: '30px', padding: '0 10px', fontSize: 'var(--font-size-aux)' }}
            >
              ＋ 新建
            </button>
          </div>

          {/* 单一模型状态 + × */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)' }}>
            <div style={{ position: 'relative' }}>
              <button
                onClick={() => setStatusOpen((v) => !v)}
                aria-haspopup="true"
                aria-expanded={statusOpen}
                className="gp-btn-ghost"
                style={{
                  fontSize: 'var(--font-size-aux)', minHeight: '30px',
                  padding: '2px 10px', borderRadius: 'var(--radius-tag)',
                  border: '1px solid var(--color-divider)',
                  color: route?.type === 'cloud' ? 'var(--color-accent)' : 'var(--color-text-muted)',
                  display: 'inline-flex', alignItems: 'center', gap: '6px',
                }}
              >
                <span aria-hidden style={{
                  width: 7, height: 7, borderRadius: '50%',
                  background: route?.type === 'cloud' ? 'var(--color-accent)' : route?.type === 'local' ? 'var(--color-ink)' : 'var(--color-text-disabled)',
                }} />
                {locationLabel}
                <span aria-hidden style={{ fontSize: 10 }}>▾</span>
              </button>
              {statusOpen && (
                <>
                  <div style={{ position: 'fixed', inset: 0, zIndex: 1 }} onClick={() => setStatusOpen(false)} />
                  <div style={{
                    position: 'absolute', right: 0, top: 'calc(100% + 6px)', zIndex: 2,
                    minWidth: 264, padding: 'var(--spacing-sm)',
                    border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-card)',
                    backgroundColor: 'var(--color-paper)',
                    fontSize: 'var(--font-size-aux)', lineHeight: 1.6,
                  }}>
                    <StatusRow k="当前模型" v={route?.model ?? '—'} />
                    <StatusRow k="运行位置" v={route?.type === 'cloud' ? '云端（会联网）' : route?.type === 'local' ? '本机运行，不联网' : '本地规则，不联网'} />
                    <StatusRow k="信息离开本机" v={route?.type === 'cloud' ? '是' : '否'} warn={route?.type === 'cloud'} />
                    <StatusRow k="写入长期记忆" v="否，需你点沉淀并在确认门确认" />
                    {lastUsage && (
                      <div style={{ borderTop: '1px solid var(--color-divider)', marginTop: 6, paddingTop: 6 }}>
                        <div style={{ fontWeight: 600, marginBottom: 2 }}>本次使用了哪些信息</div>
                        {formatContextReceipt(lastUsage).map((line, i) => (
                          <div key={i} style={{ color: 'var(--color-text-muted)', fontSize: 'var(--font-size-caption)' }}>{line}</div>
                        ))}
                      </div>
                    )}
                    {onOpenSettings && (
                      <button
                        onClick={() => { setStatusOpen(false); onOpenSettings(); }}
                        className="gp-btn-secondary"
                        style={{ marginTop: 6, width: '100%', minHeight: '30px', fontSize: 'var(--font-size-aux)' }}
                      >
                        模型与密钥设置
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
            <button
              onClick={onClose}
              aria-label={pageMode ? '返回上一页' : '关闭'}
              title={pageMode ? '返回上一页' : '关闭'}
              className="gp-btn-ghost"
              style={{ padding: '2px 8px', minHeight: '30px', lineHeight: 1, fontSize: 'var(--font-size-page-title)', border: 'none' }}
            >
              {pageMode ? '‹ 返回' : '×'}
            </button>
          </div>
        </div>

        {/* 云端风险：仅首次提示一次，可收起；本机/规则不占行 */}
        {showCloudNotice && route && (
          <div style={{
            margin: '0 var(--spacing-lg)', padding: '6px var(--spacing-md)',
            borderRadius: 'var(--radius-tag)',
            fontSize: 'var(--font-size-aux)', color: 'var(--color-accent)',
            backgroundColor: 'var(--color-accent-wash)', lineHeight: 1.5,
            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--spacing-sm)',
          }}>
            <span>{dataScopeNotice(route)}</span>
            <button onClick={dismissCloudNotice} className="gp-btn-ghost" style={{ flexShrink: 0, fontSize: 'var(--font-size-caption)', border: 'none', padding: '0 4px' }}>
              知道了
            </button>
          </div>
        )}

        {/* Messages：收窄居中 */}
        <div className={`gp-chat-body${workbenchSource ? ' has-workbench' : ''}`}>
          <div className="gp-chat-conversation">
        <div ref={scrollRef} className="gp-chat-scroll" style={{ flex: 1, overflow: 'auto', padding: 'var(--spacing-md) var(--spacing-lg)' }}>
          <div style={{ width: '100%', maxWidth: 'var(--layout-chat-max)', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 'var(--spacing-md)' }}>
            {messages.length === 0 && (
              <div style={{ color: 'var(--color-text-muted)', fontSize: 'var(--font-size-aux)', textAlign: 'center', marginTop: 'var(--spacing-lg)', lineHeight: 1.8, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 'var(--spacing-sm)' }}>
                <div aria-hidden="true" style={{
                  fontFamily: 'var(--font-family-display)',
                  fontSize: '56px',
                  lineHeight: 1,
                  color: 'var(--color-ink)',
                  fontWeight: 400,
                  opacity: 0.75,
                  userSelect: 'none',
                  marginBottom: '4px',
                }}>⧗</div>
                <p style={{ fontFamily: 'var(--font-family-display)', fontSize: 'var(--font-size-card-title)', color: 'var(--color-ink)', margin: 0 }}>
                  {emptyCopy.title}
                </p>
                <p style={{ margin: 0, maxWidth: '320px' }}>
                  {emptyCopy.body}
                </p>
                <div style={{ display: 'flex', gap: 'var(--spacing-sm)', marginTop: 'var(--spacing-sm)', flexWrap: 'wrap', justifyContent: 'center' }}>
                  {INTENT_CHIPS.map((chip) => (
                    <button
                      key={chip.seed}
                      title={chip.hint}
                      onClick={() => { setSeed(chip.seed); inputRef.current?.focus(); }}
                      style={{
                        padding: '6px var(--spacing-md)', minHeight: '34px',
                        borderRadius: 'var(--radius-tag)', cursor: 'pointer',
                        border: '1px dashed var(--color-divider)', background: 'transparent',
                        fontSize: 'var(--font-size-aux)', fontFamily: 'var(--font-family-body)', color: 'var(--color-ink)',
                      }}
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((msg) => {
              const msgMode: Mode = msg.mode ?? lastMode ?? 'organize';
              return (
                <div key={msg.id} className="gp-chat-message" data-message-id={msg.id} data-message-role={msg.role} style={{ alignSelf: msg.role === 'user' ? 'flex-end' : 'flex-start', maxWidth: workbenchFor === msg.id ? '100%' : '92%', width: workbenchFor === msg.id ? '100%' : undefined }}>
                  <div
                    className={msg.role === 'user' ? 'gp-bubble gp-bubble--right gp-bubble--kraft' : 'gp-bubble'}
                    style={{
                      padding: 'var(--spacing-sm) var(--spacing-md)',
                      borderRadius: msg.role === 'user'
                        ? 'var(--glass-radius) var(--glass-radius) var(--radius-bubble-tail) var(--glass-radius)'
                        : 'var(--glass-radius) var(--glass-radius) var(--glass-radius) var(--radius-bubble-tail)',
                      backgroundColor: msg.role === 'user'
                        ? 'color-mix(in srgb, var(--color-accent) 9%, var(--color-surface))'
                        : 'var(--glass-fill), var(--glass-underlay)',
                      border: msg.role === 'user'
                        ? 'var(--stroke-thin) solid color-mix(in srgb, var(--color-accent) 38%, transparent)'
                        : 'var(--stroke-thin) solid var(--glass-rim)',
                      fontSize: 'var(--font-size-body)', lineHeight: 1.6,
                      // 用户原话按纯文本保留换行；AI 回复走安全 Markdown 渲染（列表/加粗）
                      whiteSpace: msg.role === 'user' ? 'pre-wrap' : 'normal',
                      wordBreak: 'break-word',
                    }}
                  >
                    {msg.role === 'assistant' ? <Markdown text={msg.content} /> : msg.content}
                  </div>
                  {msg.role === 'assistant' && sedimentFor !== msg.id && workbenchFor !== msg.id && (
                    <div className="gp-msg-actions" style={{ marginTop: '8px', display: 'flex', gap: 'var(--spacing-sm)', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)', alignItems: 'center', flexWrap: 'wrap' }}>
                      <span className="gp-tag" style={{ fontSize: 'var(--font-size-caption)' }}>
                        {msg.provider === 'rule-based' ? '规则回应' : 'AI 推断'} · {MODE_LABELS[msgMode]}
                      </span>
                      {onStartWorkbench && !loading && (
                        <button
                          type="button"
                          className="gp-msg-workbench-btn"
                          data-testid={`gp-open-workbench-${msg.id}`}
                          onClick={() => { setWorkbenchFor(msg.id); setWorkbenchError(''); setSedimentFor(null); }}
                          style={{ ...sedimentBtnStyle, color: 'var(--color-accent)', fontWeight: 600, padding: '3px 0' }}
                        >{createdWorkbenchMessageIds.includes(msg.id) ? '继续工作台 →' : '整理成工作台 →'}</button>
                      )}
                      {onStartCrossScene && !loading && (
                        <button
                          type="button"
                          className="gp-msg-workbench-btn"
                          data-testid={`gp-open-cross-scene-${msg.id}`}
                          onClick={() => onStartCrossScene({
                            text: String(msg.content).slice(0, 600),
                            conversationId: threadsState.activeId ?? null,
                            messageId: msg.id,
                            excerpt: String(msg.content).slice(0, 200),
                          })}
                          style={{ ...sedimentBtnStyle, color: 'var(--color-accent)', fontWeight: 600, padding: '3px 0' }}
                        >发起跨场景任务 →</button>
                      )}
                      <button onClick={() => openSediment(msg.id, 'note', msg.content)} style={sedimentBtnStyle}>
                        存笔记
                      </button>
                      <button onClick={() => openSediment(msg.id, 'context', msg.content)} style={sedimentBtnStyle} title="把你这句话经确认后设为「此刻」页的当前情境（如：已开学、期中周）">
                        设为情境
                      </button>
                      {msgMode === 'decide' && (
                        <button onClick={() => openSediment(msg.id, 'goal', msg.content)} style={{ ...sedimentBtnStyle, color: 'var(--color-accent)' }}>
                          沉淀为目标 →
                        </button>
                      )}
                      {msgMode === 'action' && (
                        <button onClick={() => openSediment(msg.id, 'action', msg.content)} style={{ ...sedimentBtnStyle, color: 'var(--color-accent)' }}>
                          加为行动 →
                        </button>
                      )}
                      {msgMode === 'review' && (
                        <button onClick={() => openSediment(msg.id, 'reflection', msg.content)} style={{ ...sedimentBtnStyle, color: 'var(--color-accent)' }}>
                          记录反思 →
                        </button>
                      )}
                      {msgMode === 'organize' && (
                        <details className="gp-msg-more">
                          <summary>更多沉淀</summary>
                          <div>
                            <button onClick={() => openSediment(msg.id, 'goal', msg.content)} style={sedimentBtnStyle}>目标</button>
                            <button onClick={() => openSediment(msg.id, 'action', msg.content)} style={sedimentBtnStyle}>行动</button>
                            <button onClick={() => openSediment(msg.id, 'reflection', msg.content)} style={sedimentBtnStyle}>反思</button>
                          </div>
                        </details>
                      )}
                      {msgMode === 'reflect' && REFLECT_FOLLOWUPS.map((f) => (
                        <button key={f.label} onClick={() => void submit(f.prompt, 'reflect')} style={sedimentBtnStyle}>
                          {f.label}
                        </button>
                      ))}
                    </div>
                  )}

                  {sedimentFor === msg.id && sedimentType === 'action' && multiSteps.length >= 2 ? (
                    <MultiActionCard
                      steps={multiSteps}
                      checked={stepChecked}
                      titles={stepTitles}
                      listName={listName}
                      onListNameChange={setListName}
                      onStagger={staggerSteps}
                      staggerMsg={staggerMsg}
                      onToggle={(i) => setStepChecked((arr) => arr.map((v, idx) => (idx === i ? !v : v)))}
                      onTitleChange={(i, v) => setStepTitles((arr) => arr.map((t, idx) => (idx === i ? v : t)))}
                      onSubmit={submitSediment}
                      onCancel={() => { setSedimentFor(null); setMultiSteps([]); setError(''); }}
                    />
                  ) : sedimentFor === msg.id ? (
                    <SedimentCard
                      type={sedimentType}
                      title={draftTitle}
                      desc={draftDesc}
                      timeframe={draftTimeframe}
                      onTitleChange={setDraftTitle}
                      onDescChange={setDraftDesc}
                      onTimeframeChange={setDraftTimeframe}
                      onSubmit={() => void submitSediment()}
                      onCancel={() => { setSedimentFor(null); setContextAsGlobal(false); setError(''); }}
                      extra={fileMode === true ? (
                        <div style={{ display: 'flex', gap: 'var(--spacing-sm)', alignItems: 'center', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', flexWrap: 'wrap' }}>
                          <span>作用范围</span>
                          <button type="button" onClick={() => setContextAsGlobal(false)} style={{ ...sedimentBtnStyle, border: '1px solid var(--color-divider)', color: !contextAsGlobal ? 'var(--color-accent)' : 'var(--color-text-muted)' }}>仅本对话</button>
                          <button type="button" onClick={() => setContextAsGlobal(true)} style={{ ...sedimentBtnStyle, border: '1px solid var(--color-divider)', color: contextAsGlobal ? 'var(--color-accent)' : 'var(--color-text-muted)' }}>全局（此刻页）</button>
                          {contextBusy && <span>保存中…</span>}
                        </div>
                      ) : undefined}
                    />
                  ) : null}
                </div>
              );
            })}

            {/* 回答上方的轻量状态：当前协助策略 + 可调整 */}
            {loading && lastMode && (
              <div style={{ alignSelf: 'flex-start', display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
                <span style={{
                  width: 13, height: 13, border: 'var(--stroke-heavy) solid var(--color-divider)',
                  borderTopColor: 'var(--color-accent)', borderRadius: '50%',
                  animation: 'spin 0.8s linear infinite', display: 'inline-block', flexShrink: 0,
                }} />
                <span style={{ color: 'var(--color-ink)' }}>{MODE_STATUS[lastMode]}</span>
                <button onClick={() => setMenuOpen((v) => !v)} style={{ ...sedimentBtnStyle, textDecoration: 'underline' }}>
                  可调整
                </button>
              </div>
            )}

            {error && (
              <div style={{ alignSelf: 'center', fontSize: 'var(--font-size-aux)', color: 'var(--color-accent)' }}>
                {error}
              </div>
            )}
          </div>
        </div>

        <div className="gp-chat-composer" style={{
          padding: 'var(--spacing-sm) var(--spacing-lg) var(--spacing-md)',
          borderTop: '1px solid var(--color-divider)',
          backgroundColor: 'color-mix(in srgb, var(--color-paper) 70%, transparent)',
          backdropFilter: 'blur(12px) saturate(1.3)',
          WebkitBackdropFilter: 'blur(12px) saturate(1.3)',
          // S4：整块输入区可拖入文件（dragDepth 计数避免子元素 dragleave 抖动）
          position: 'relative',
          outline: dragOver ? '2px dashed var(--color-accent)' : 'none',
          outlineOffset: dragOver ? '-4px' : undefined,
        }}
          onDragEnter={(e) => {
            if (fileMode !== true || !hasAttachmentBridge()) return;
            if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
            e.preventDefault();
            dragDepthRef.current += 1;
            setDragOver(true);
          }}
          onDragOver={(e) => {
            if (fileMode !== true || !hasAttachmentBridge()) return;
            if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }}
          onDragLeave={() => {
            if (fileMode !== true || !hasAttachmentBridge()) return;
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) setDragOver(false);
          }}
          onDrop={(e) => {
            if (fileMode !== true || !hasAttachmentBridge()) return;
            e.preventDefault();
            dragDepthRef.current = 0;
            setDragOver(false);
            void handleAttachFiles(e.dataTransfer?.files);
          }}
        >
          {/* 控制权一行：··· 手动方式 + 不自动写入声明 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', marginBottom: '6px', flexWrap: 'wrap' }}>
            <div style={{ position: 'relative' }}>
              <button
                ref={modeMenuTriggerRef}
                type="button"
                onClick={() => setMenuOpen((v) => !v)}
                className="gp-btn-ghost"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-controls="gp-mode-menu"
                style={{ fontSize: 'var(--font-size-aux)', minHeight: '28px', padding: '0 10px', borderRadius: 'var(--radius-tag)', border: '1px solid var(--color-divider)' }}
              >
                ··· 对话方式
              </button>
              {menuOpen && (
                <>
                  <div style={{ position: 'fixed', inset: 0, zIndex: 1 }} onClick={() => { setMenuOpen(false); modeMenuTriggerRef.current?.focus(); }} />
                  <div id="gp-mode-menu" ref={modeMenuRef} role="menu" aria-label="对话方式" style={{
                    position: 'absolute', left: 0, bottom: 'calc(100% + 6px)', zIndex: 2,
                    minWidth: 210, maxWidth: 'min(280px, calc(100vw - 32px))', padding: '4px',
                    border: 'var(--stroke-thin) solid var(--glass-rim)', borderRadius: 'var(--glass-radius)',
                    background: 'var(--glass-fill), var(--glass-underlay)',
                    boxShadow: 'inset 0 1px 0 var(--glass-highlight), var(--glass-shadow)',
                  }}>
                    {MODE_MENU.map((item) => (
                      <button
                        key={item.value}
                        role="menuitemradio"
                        aria-checked={selection === item.value}
                        onClick={() => { setSelection(item.value); setMenuOpen(false); modeMenuTriggerRef.current?.focus(); }}
                        style={{
                          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--spacing-sm)',
                          width: '100%', textAlign: 'left', padding: '7px 10px',
                          border: 'none', background: selection === item.value ? 'var(--color-accent-soft)' : 'transparent',
                          borderRadius: 'var(--radius-tag)', cursor: 'pointer',
                          fontSize: 'var(--font-size-aux)', fontFamily: 'var(--font-family-body)', color: 'var(--color-ink)',
                        }}
                      >
                        {item.label}
                        {selection === item.value && <IconCheck size={12} />}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
            {manualLabel && (
              <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                手动：{manualLabel}
                {selection !== 'auto' && (
                  <button onClick={() => setSelection('auto')} aria-label="回到自动判断" style={{ ...sedimentBtnStyle }}>×</button>
                )}
              </span>
            )}
            <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-disabled)' }}>
              只生成回复，保存需你确认
            </span>
          </div>

          {fileMode === true && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', marginBottom: '6px', flexWrap: 'wrap', position: 'relative', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
              <span>本次情境：</span>
              {carriedContexts.length === 0 && <span>不携带</span>}
              {carriedContexts.map((c) => (
                <span key={c.id} className="gp-tag" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 'var(--font-size-caption)' }}>
                  {contextShortLabel(c)}
                  <button type="button" aria-label="移除该情境" onClick={() => toggleCarry(c.id)} style={{ ...sedimentBtnStyle, padding: '0 2px' }}>×</button>
                </span>
              ))}
              <button ref={contextMenuTriggerRef} type="button" className="gp-btn-ghost" onClick={() => setContextMenuOpen((v) => !v)} aria-haspopup="menu" aria-expanded={contextMenuOpen} aria-controls="gp-context-menu" style={{ minHeight: '24px', padding: '0 8px', fontSize: 'var(--font-size-caption)', border: '1px solid var(--color-divider)', borderRadius: 'var(--radius-tag)' }}>
                选择 ▾
              </button>
              {contextMenuOpen && (
                <>
                  <div style={{ position: 'fixed', inset: 0, zIndex: 1 }} onClick={() => { setContextMenuOpen(false); contextMenuTriggerRef.current?.focus(); }} />
                  <div id="gp-context-menu" ref={contextMenuRef} role="menu" aria-label="选择本次携带的情境" style={{ position: 'absolute', left: 0, bottom: 'calc(100% + 6px)', zIndex: 2, minWidth: 240, maxWidth: 'min(320px, calc(100vw - 32px))', padding: '6px', border: 'var(--stroke-thin) solid var(--glass-rim)', borderRadius: 'var(--glass-radius)', background: 'var(--glass-fill), var(--glass-underlay)', boxShadow: 'inset 0 1px 0 var(--glass-highlight), var(--glass-shadow)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <button type="button" role="menuitemradio" aria-checked={carryIds.length === 0} onClick={() => { setCarryIds([]); setContextMenuOpen(false); contextMenuTriggerRef.current?.focus(); }} style={{ textAlign: 'left', border: 'none', background: carryIds.length === 0 ? 'var(--color-kraft)' : 'transparent', borderRadius: 'var(--radius-tag)', padding: '5px 8px', fontSize: 'var(--font-size-aux)', cursor: 'pointer' }}>
                      不携带情境
                    </button>
                    {carryOptions.map((c) => (
                      <button type="button" key={c.id} role="menuitemcheckbox" aria-checked={carryIds.includes(c.id)} onClick={() => toggleCarry(c.id)} style={{ textAlign: 'left', border: 'none', background: carryIds.includes(c.id) ? 'var(--color-kraft)' : 'transparent', borderRadius: 'var(--radius-tag)', padding: '5px 8px', fontSize: 'var(--font-size-aux)', cursor: 'pointer' }}>
                        {carryIds.includes(c.id) ? '✓ ' : ''}{contextShortLabel(c)}
                      </button>
                    ))}
                    {carryOptions.length === 0 && <span style={{ padding: '5px 8px', color: 'var(--color-text-disabled)' }}>当前没有已设为当前的情境</span>}
                    {proposedContexts.length > 0 && (
                      <div style={{ borderTop: '1px dashed var(--color-divider)', marginTop: 4, paddingTop: 4, display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <span style={{ padding: '0 8px', color: 'var(--color-text-disabled)' }}>待确认 AI 情境（确认后才可设当前/携带）</span>
                        {proposedContexts.map((c) => (
                          <div key={c.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, padding: '2px 8px' }}>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.content.slice(0, 16)}{c.content.length > 16 ? '…' : ''}</span>
                            <span style={{ flexShrink: 0, display: 'flex', gap: 4 }}>
                              <button type="button" disabled={contextBusy} onClick={() => void confirmContextRow(c.id)} style={sedimentBtnStyle}>确认</button>
                              <button type="button" disabled={contextBusy} onClick={() => void archiveContextRow(c.id)} style={sedimentBtnStyle}>归档</button>
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
              <span>仅本次携带，不形成长期记忆</span>
            </div>
          )}

          {/* S4 附件胶囊：附件已落库为 document + context_input，这里只是本轮的携带凭据 */}
          {attachChips.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-sm)', marginBottom: '6px', flexWrap: 'wrap', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
              {attachChips.map((c) => (
                <span key={c.contextId} className="gp-tag" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, maxWidth: 'min(280px, 100%)', fontSize: 'var(--font-size-caption)' }} title={`${c.fileName}（${c.chars.toLocaleString()} 字，已存入资料库）`}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {c.fileName}
                  </span>
                  <span style={{ flexShrink: 0, color: 'var(--color-text-disabled)' }}>{c.chars.toLocaleString()} 字</span>
                  <button type="button" aria-label={`移除附件 ${c.fileName}`} onClick={() => removeAttach(c.contextId)} style={{ ...sedimentBtnStyle, padding: '0 2px' }}>×</button>
                </span>
              ))}
            </div>
          )}
          {attachError && (
            <div role="alert" style={{ marginBottom: '6px', fontSize: 'var(--font-size-caption)', color: 'var(--color-accent)' }}>
              {attachError}
            </div>
          )}

          <div style={{ display: 'flex', gap: 'var(--spacing-sm)', alignItems: 'flex-end' }}>
            {/* S4 附件入口：仅桌面 file 模式可用（附件必须由主进程落库） */}
            {fileMode === true && hasAttachmentBridge() && (
              <>
                <input
                  ref={attachInputRef}
                  type="file"
                  multiple
                  accept={INTAKE_ACCEPT_ATTR}
                  title={INTAKE_ACCEPT_HINT}
                  aria-label="添加附件"
                  style={FILE_INPUT_STYLE}
                  onChange={(e) => void handleAttachFiles(e.target.files)}
                />
                <button
                  type="button"
                  onClick={() => attachInputRef.current?.click()}
                  disabled={attachBusy || loading || attachChips.length >= MAX_ATTACHMENTS}
                  aria-label="添加附件"
                  title={attachChips.length >= MAX_ATTACHMENTS ? `一次最多带 ${MAX_ATTACHMENTS} 个附件` : `${INTAKE_ACCEPT_HINT}（也可直接拖进来）`}
                  className="gp-btn-ghost"
                  style={{
                    alignSelf: 'flex-end', flexShrink: 0, width: '44px', height: '44px',
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    border: '1px solid var(--color-divider)', borderRadius: 'var(--glass-radius)',
                    opacity: attachBusy || loading || attachChips.length >= MAX_ATTACHMENTS ? 0.45 : 1,
                  }}
                >
                  {attachBusy ? <span style={{ fontSize: 'var(--font-size-caption)' }}>…</span> : <IconPlus size={16} />}
                </button>
              </>
            )}
            <textarea
              className="gp-chat-input"
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (matchKey(e, KEYS.chat.send)) {
                  e.preventDefault();
                  void submit(input);
                }
              }}
              placeholder="说点什么，继续推进这件事…"
              title="Enter 发送，Shift+Enter 换行"
              aria-label="消息内容"
              rows={2}
              style={{
                flex: 1, border: 'var(--stroke-thin) solid var(--color-divider)',
                borderRadius: 'var(--glass-radius)',
                padding: 'var(--spacing-sm) var(--spacing-md)', fontSize: 'var(--font-size-body)',
                fontFamily: 'var(--font-family-body)', resize: 'none',
                backgroundColor: 'var(--surface-raised)', color: 'var(--color-ink)',
                transition: 'border-color var(--time-hover) var(--ease-decelerate)',
              }}
              onFocus={(e) => { e.currentTarget.style.borderColor = 'var(--input-border-focus)'; }}
              onBlur={(e) => { e.currentTarget.style.borderColor = 'var(--color-divider)'; }}
            />
            {loading ? (
              <button
                onClick={stop}
                className="gp-btn-secondary"
                style={{ alignSelf: 'flex-end', minHeight: '44px', padding: '0 var(--spacing-lg)' }}
              >
                停止
              </button>
            ) : (
              <button
                onClick={() => void submit(input)}
                disabled={!input.trim()}
                className={input.trim() ? 'gp-btn-primary' : 'gp-btn-ghost'}
                style={{
                  alignSelf: 'flex-end', minHeight: '44px', padding: '0 var(--spacing-lg)',
                  opacity: input.trim() ? 1 : 0.55,
                  border: input.trim() ? undefined : '1px solid var(--color-divider)',
                }}
              >
                发送
              </button>
            )}
          </div>
        </div>
          </div>
          {pageMode && workbenchSource && (
            <aside className="gp-chat-workbench-pane" aria-label="工作台计划">
              <WorkbenchPlanEditor
                content={workbenchSource.content}
                userText={[...messages].reverse().find((m) => m.role === 'user')?.content ?? ''}
                threadId={active?.id ?? 'local'}
                messageId={workbenchSource.id}
                busy={workbenchBusy === workbenchSource.id}
                error={workbenchError}
                existing={createdWorkbenchMessageIds.includes(workbenchSource.id)}
                blocked={storageMode === 'legacy'}
                onOpenArchive={onOpenArchive}
                onCancel={() => { if (!workbenchBusy) { setWorkbenchFor(null); setWorkbenchError(''); } }}
                onCreate={createWorkbench}
              />
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}

/** 取一个线程状态里最后一条 AI 消息的模式（用于切换/打开时恢复状态条） */
function lastAssistantMode(state: ThreadsState): DialogueMode | null {
  const t = activeThread(state);
  if (!t) return null;
  for (let i = t.messages.length - 1; i >= 0; i -= 1) {
    const m = t.messages[i];
    if (m.role === 'assistant' && m.mode) return m.mode;
  }
  return null;
}

function StatusRow({ k, v, warn }: { k: string; v: string; warn?: boolean }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 'var(--spacing-md)', padding: '3px 2px' }}>
      <span style={{ color: 'var(--color-text-muted)', flexShrink: 0 }}>{k}</span>
      <span style={{ textAlign: 'right', color: warn ? 'var(--color-accent)' : 'var(--color-ink)' }}>{v}</span>
    </div>
  );
}

/**
 * SedimentCard — 卡片化沉淀草稿。
 * AI 出草稿，人直接在卡片上编辑，确认后提交提案。
 */
function SedimentCard({ type, title, desc, timeframe, onTitleChange, onDescChange, onTimeframeChange, onSubmit, onCancel, extra }: {
  type: SedimentType;
  title: string;
  desc: string;
  timeframe: string;
  onTitleChange: (v: string) => void;
  onDescChange: (v: string) => void;
  onTimeframeChange: (v: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  extra?: React.ReactNode;
}) {
  const typeLabel = type === 'goal' ? '目标草稿' : type === 'action' ? '行动草稿' : type === 'reflection' ? '反思草稿' : type === 'context' ? '设为当前情境' : '笔记';
  const typeColor = type === 'goal' ? 'var(--color-accent)' : 'var(--color-ink)';

  return (
    <div style={{
      marginTop: 'var(--spacing-sm)',
      border: 'var(--stroke-heavy) solid var(--color-ink)',
      borderRadius: 'var(--radius-card)',
      backgroundColor: 'var(--color-paper)',
      overflow: 'hidden',
    }}>
      <div style={{
        padding: '6px var(--spacing-md)',
        borderBottom: '1px dashed var(--color-divider)',
        display: 'flex', justifyContent: 'space-between', alignItems: 'center',
        backgroundColor: 'color-mix(in srgb, var(--color-kraft) 30%, transparent)',
      }}>
        <span style={{ fontSize: 'var(--font-size-aux)', color: typeColor, fontWeight: 600 }}>
          {typeLabel}
        </span>
        <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
          AI 草稿 · 可直接编辑
        </span>
      </div>

      <div style={{ padding: 'var(--spacing-md)', display: 'flex', flexDirection: 'column', gap: 'var(--spacing-sm)' }}>
        {type !== 'note' && type !== 'reflection' && type !== 'context' && (
          <div>
            <label style={fieldLabelStyle}>标题</label>
            <input
              type="text"
              value={title}
              onChange={(e) => onTitleChange(e.target.value)}
              placeholder={type === 'goal' ? '你的目标是什么？' : '具体行动是什么？'}
              style={cardInputStyle}
              autoFocus
              onKeyDown={(e) => { if (matchKey(e, KEYS.chat.submitDraft)) onSubmit(); }}
            />
          </div>
        )}

        <div>
          <label style={fieldLabelStyle}>
            {type === 'reflection' ? '反思内容' : type === 'note' ? '笔记内容' : type === 'context' ? '当前情境（如：已开学、期中周、求职季）' : '补充说明'}
          </label>
          <textarea
            value={desc}
            onChange={(e) => onDescChange(e.target.value)}
            rows={type === 'reflection' ? 4 : 3}
            placeholder={type === 'reflection' ? '结果、体验、证据、新认识…' : type === 'note' ? '笔记内容' : type === 'context' ? '当前情境（如：已开学、期中周、求职季）' : '补充说明'}
            style={{ ...cardInputStyle, resize: 'vertical' }}
            onKeyDown={(e) => { if (matchKey(e, KEYS.chat.submitDraft)) onSubmit(); }}
          />
        </div>

        {type === 'context' && extra}

        {type === 'goal' && (
          <div>
            <label style={fieldLabelStyle}>时间范围（可选）</label>
            <input
              type="text"
              value={timeframe}
              onChange={(e) => onTimeframeChange(e.target.value)}
              placeholder="如：本学期、三个月内"
              style={cardInputStyle}
            />
          </div>
        )}

        {type === 'note' || type === 'context' ? (
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)', justifyContent: 'flex-end' }}>
            <button onClick={onCancel} style={cancelBtnStyle}>取消</button>
            <button onClick={onSubmit} className="gp-btn-primary" style={submitBtnStyle}>{type === 'context' ? '设为当前情境' : '保存笔记'}</button>
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)', justifyContent: 'space-between', alignItems: 'center', marginTop: '4px' }}>
            <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
              提交后进入确认门，你仍可修改或拒绝
            </span>
            <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
              <button onClick={onCancel} style={cancelBtnStyle}>取消</button>
              <button onClick={onSubmit} className="gp-btn-primary" style={submitBtnStyle}>
                提交提案
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * MultiActionCard — 多步计划拆解卡（反馈⑥/⑦）。
 * AI 计划被规则解析成多条候选，用户改清单名、逐条勾选/改标题后【直接生成任务清单】。
 * 用户在这张卡上的勾选与编辑即本人确认，因此直接生效、不再走第二遍确认门（与 QuickRecord 同性质）。
 */
function MultiActionCard({ steps, checked, titles, listName, onListNameChange, onStagger, staggerMsg, onToggle, onTitleChange, onSubmit, onCancel }: {
  steps: ActionStepDraft[];
  checked: boolean[];
  titles: string[];
  listName: string;
  onListNameChange: (v: string) => void;
  onStagger: () => void;
  staggerMsg: string;
  onToggle: (index: number) => void;
  onTitleChange: (index: number, value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const selectedCount = checked.filter(Boolean).length;
  const allOn = selectedCount === steps.length;
  const hasClock = steps.some((s, i) => parseClockMinutes(titles[i] ?? s.title) != null);
  return (
    <div style={{
      marginTop: 'var(--spacing-sm)',
      border: 'var(--stroke-heavy) solid var(--color-ink)',
      borderRadius: 'var(--radius-card)',
      backgroundColor: 'var(--color-paper)',
      overflow: 'hidden',
    }}>
      <div style={{
        padding: '6px var(--spacing-md)',
        borderBottom: '1px dashed var(--color-divider)',
        display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 'var(--spacing-sm)',
        backgroundColor: 'color-mix(in srgb, var(--color-kraft) 30%, transparent)',
      }}>
        <span style={{ fontSize: 'var(--font-size-aux)', color: 'var(--color-ink)', fontWeight: 600 }}>
          拆成 {steps.length} 个行动
        </span>
        <button
          onClick={() => steps.forEach((_, i) => { if (checked[i] === allOn) onToggle(i); })}
          className="gp-btn-ghost"
          style={{ fontSize: 'var(--font-size-caption)', border: 'none', padding: 0, color: 'var(--color-text-muted)' }}
        >
          {allOn ? '全部取消' : '全部勾选'}
        </button>
      </div>

      <div style={{ padding: 'var(--spacing-sm) var(--spacing-md)', display: 'flex', flexDirection: 'column', gap: '6px' }}>
        {/* 清单主题标签：从用户原话提取，可直接改 */}
        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--font-size-aux)', color: 'var(--color-text-muted)' }}>
          <span style={{ flexShrink: 0 }}>清单</span>
          <input
            type="text"
            value={listName}
            onChange={(e) => onListNameChange(e.target.value)}
            placeholder="给这份清单起个名，如：准备 WPS 考试"
            style={{ ...cardInputStyle, flex: 1, fontWeight: 600 }}
            onKeyDown={(e) => { if (matchKey(e, KEYS.chat.submitDraft)) onSubmit(); }}
          />
        </label>
        {hasClock && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <button
              type="button"
              onClick={onStagger}
              className="gp-btn-ghost"
              style={{ border: '1px dashed var(--color-divider)', padding: '2px 10px', minHeight: '24px', fontSize: 'var(--font-size-caption)' }}
            >
              自动错开时间
            </button>
            {staggerMsg && (
              <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>{staggerMsg}</span>
            )}
          </div>
        )}
        {steps.map((step, i) => (
          <div key={i} style={{ display: 'flex', alignItems: 'flex-start', gap: '8px' }}>
            <input
              type="checkbox"
              checked={!!checked[i]}
              onChange={() => onToggle(i)}
              aria-label={`保留第 ${i + 1} 步`}
              style={{ marginTop: '7px', flexShrink: 0 }}
            />
            <div style={{ flex: 1 }}>
              <input
                type="text"
                value={titles[i] ?? step.title}
                onChange={(e) => onTitleChange(i, e.target.value)}
                disabled={!checked[i]}
                style={{
                  ...cardInputStyle,
                  opacity: checked[i] ? 1 : 0.5,
                  borderColor: step.timeHint ? 'var(--color-accent)' : 'var(--color-ink)',
                }}
                onKeyDown={(e) => { if (matchKey(e, KEYS.chat.submitDraft)) onSubmit(); }}
              />
              {/* 原时间提示仅在标题仍保留该时间时显示（错开/手改后以标题为准，避免矛盾） */}
              {(() => {
                const cur = titles[i] ?? step.title;
                const showTime = !!step.timeHint && cur.includes(step.timeHint);
                if (!showTime && !step.minutes) return null;
                return (
                  <p style={{ margin: '2px 0 0', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
                    {showTime ? `时间：${step.timeHint}` : ''}{showTime && step.minutes ? ' · ' : ''}{step.minutes ? `约 ${step.minutes} 分钟` : ''}
                  </p>
                );
              })()}
            </div>
          </div>
        ))}

        <div style={{ display: 'flex', gap: 'var(--spacing-sm)', justifyContent: 'space-between', alignItems: 'center', marginTop: '4px' }}>
          <span style={{ fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)' }}>
            你已勾选/可改，将直接生成清单（不再二次确认）
          </span>
          <div style={{ display: 'flex', gap: 'var(--spacing-sm)' }}>
            <button onClick={onCancel} style={cancelBtnStyle}>取消</button>
            <button
              onClick={onSubmit}
              disabled={selectedCount === 0}
              className={selectedCount > 0 ? 'gp-btn-primary' : 'gp-btn-ghost'}
              style={{ ...submitBtnStyle, opacity: selectedCount > 0 ? 1 : 0.5 }}
            >
              生成{selectedCount > 0 ? ` ${selectedCount} 步` : ''}清单
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

const rowMiniBtn: React.CSSProperties = {
  flexShrink: 0, width: 22, height: 22, padding: 0, lineHeight: 1,
  border: 'none', background: 'transparent', cursor: 'pointer',
  color: 'var(--color-text-muted)', fontSize: 'var(--font-size-aux)',
};

const sedimentBtnStyle: React.CSSProperties = {
  background: 'none', border: 'none',
  color: 'var(--color-text-muted)', cursor: 'pointer',
  padding: 0, fontSize: 'var(--font-size-aux)',
};

const fieldLabelStyle: React.CSSProperties = {
  display: 'block', fontSize: 'var(--font-size-caption)', color: 'var(--color-text-muted)',
  marginBottom: '2px',
};

const cardInputStyle: React.CSSProperties = {
  width: '100%',
  border: '1px solid var(--color-ink)',
  borderRadius: 'var(--radius-input)',
  padding: '6px 8px',
  fontSize: 'var(--font-size-body)',
  fontFamily: 'var(--font-family-body)',
  backgroundColor: 'var(--color-paper)',
  color: 'var(--color-ink)',
  boxSizing: 'border-box',
};

const cancelBtnStyle: React.CSSProperties = {
  background: 'none', border: '1px solid var(--color-divider)',
  borderRadius: 'var(--radius-button)', cursor: 'pointer',
  padding: '0 var(--spacing-md)', fontSize: 'var(--font-size-aux)',
  color: 'var(--color-text-muted)', minHeight: '32px',
};

const submitBtnStyle: React.CSSProperties = {
  minHeight: '32px', padding: '0 var(--spacing-md)',
  fontSize: 'var(--font-size-aux)',
};
