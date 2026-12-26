/**
 * 对话线程与消息的领域命令纯构造工厂（M3·D1·9A，零模型调用）。
 *
 * 与 domain-commands.ts 同纪律：只"构造并校验"出将写入的对象与事件，不落盘；
 * 由主进程处理器交 storage.commitDomain 在一个事务内原子提交。
 *
 * 9A 关键边界（Decision 0016 §6.1）：
 * - 消息正文只在 Message 对象存一份权威副本；事件 payload 只存元数据
 *   （message_id/role/provenance/content_fingerprint/thread_id），**绝不复制正文**；
 * - 用户/AI/工具消息有明确 provenance；RecordAssistantResponse 的可信性由主进程保证
 *   （只允许 ModelGateway/AgentRuntime 内部调用，不进 preload renderer 白名单）；
 * - 流式 token 不写正式事件：渲染层临时缓冲，模型结束才一次性构造 complete 消息；
 * - 对话内容不自动成为长期记忆/知识/个人认识（本层不产生 insight/model/value）。
 */
import { z } from 'zod';
import { AnyObjectSchema, type AnyObject } from './objects';
import { createEvent, LedgerEventSchema, type LedgerEvent } from './events';
import { fastFingerprint } from '../storage/receipt';
import { StorageError } from '../storage/errors';

export interface BuiltConversationCommand {
  objects: AnyObject[];
  events: LedgerEvent[];
}

const TITLE_MAX = 300;
const CONTENT_MAX = 64 * 1024;

function asThread(existing: unknown): Record<string, unknown> {
  const t = existing as Record<string, unknown> | null;
  if (!t || t.type !== 'conversation_thread') {
    throw new StorageError('ERR_NOT_FOUND', '对话线程不存在');
  }
  return t;
}

/** 要求线程可写（归档线程不再追加/改名） */
function requireActiveThread(t: Record<string, unknown>): void {
  if (t.thread_status === 'archived') {
    throw new StorageError('ERR_INVALID_STATE', '对话线程已归档，不能再修改或追加消息');
  }
}

/* ------------------------------------------------------------------ */
/* CreateConversationThread */
/* ------------------------------------------------------------------ */
export const CreateConversationThreadInputSchema = z
  .object({
    title: z.string().max(TITLE_MAX).optional(),
    entry_mode: z.string().max(40).nullable().optional(),
    tags: z.array(z.string().min(1).max(100)).max(20).optional(),
  })
  .strict();
export type CreateConversationThreadInput = z.infer<typeof CreateConversationThreadInputSchema>;

export function buildCreateConversationThread(rawInput: unknown): BuiltConversationCommand {
  const input = CreateConversationThreadInputSchema.parse(rawInput ?? {});
  const now = new Date().toISOString();
  const thread = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: 'user',
    confidence: null,
    tags: input.tags ?? [],
    type: 'conversation_thread',
    status: 'active',
    title: input.title ?? '',
    thread_status: 'active',
    entry_mode: input.entry_mode ?? null,
    message_ids: [],
    archived_at: null,
  });
  const event = LedgerEventSchema.parse(
    createEvent('created', thread.id, 'conversation_thread', 'user', 'user', {
      entry_mode: input.entry_mode ?? null,
    }),
  );
  return { objects: [thread], events: [event] };
}

/* ------------------------------------------------------------------ */
/* 消息追加共用：构造 Message + 更新线程 message_ids（事件不含正文） */
/* ------------------------------------------------------------------ */
const AppendUserMessageInputSchema = z
  .object({
    thread_id: z.string().uuid(),
    content: z.string().min(1).max(CONTENT_MAX),
    reply_to: z.string().uuid().nullable().optional(),
  })
  .strict();

const RecordAssistantResponseInputSchema = z
  .object({
    thread_id: z.string().uuid(),
    /** 本轮唯一 ID（由主进程在调用模型前生成；RecordAssistantResponse 幂等基于它，非 renderer 临时值） */
    turn_id: z.string().min(8).max(160),
    content: z.string().min(1).max(CONTENT_MAX),
    provider: z.string().max(120).nullable().optional(),
    model: z.string().max(160).nullable().optional(),
    /** 模型供应方返回的 request id（可空），与 turn_id 共同支撑重试不重复落正式回复 */
    request_id: z.string().max(160).nullable().optional(),
    context_used_ref: z.string().uuid().nullable().optional(),
    reply_to: z.string().uuid().nullable().optional(),
  })
  .strict();

/**
 * @param provenanceSource 'user' | 'model' | 'tool'
 * @param actor 'user'（用户消息）| 'system'（主进程内部记录的 AI/工具回复）
 */
function buildAppendMessage(
  existingThread: unknown,
  rawInput: unknown,
  provenanceSource: 'user' | 'model' | 'tool',
  role: 'user' | 'assistant' | 'tool',
  actor: 'user' | 'system',
  schema: z.ZodTypeAny,
): BuiltConversationCommand {
  const input = schema.parse(rawInput);
  const thread = asThread(existingThread);
  requireActiveThread(thread);
  if (thread.id !== input.thread_id) {
    throw new StorageError('ERR_INVALID_STATE', '线程不匹配：消息的 thread_id 与现有线程不一致');
  }
  const now = new Date().toISOString();
  const fp = fastFingerprint(input.content);
  const turnId = (input.turn_id as string | undefined | null) ?? null;
  const provenance = {
    source: provenanceSource,
    provider: (input.provider as string | undefined | null) ?? null,
    model: (input.model as string | undefined | null) ?? null,
  };
  const replyTo = (input.reply_to as string | undefined | null) ?? null;
  const contextRef = (input.context_used_ref as string | undefined | null) ?? null;
  const message = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: role === 'user' ? 'user' : 'system',
    confidence: null,
    tags: [],
    type: 'message',
    status: 'active',
    thread_id: input.thread_id,
    role,
    provenance,
    content: input.content, // 唯一权威正文副本
    message_status: 'complete',
    // 正文指纹只随可擦除的 Message 内容体保存，不进不可擦除事件信封（9A-2a P0-4）
    content_fingerprint: fp,
    context_used_ref: contextRef,
    reply_to: replyTo,
    turn_id: turnId,
  });
  const messageIds = Array.isArray(thread.message_ids) ? [...(thread.message_ids as string[])] : [];
  messageIds.push(message.id);
  const updatedThread = AnyObjectSchema.parse({
    ...thread,
    message_ids: messageIds,
    updated_at: now,
  });
  // 事件只存关系元数据（message_id 由 createEvent 的 object_id 承载）：role/provenance/turn_id，
  // 绝不带 content 正文，也不带正文指纹（防低熵内容被字典猜测、且保证擦除后事件不可复原）。
  const msgEvent = LedgerEventSchema.parse(
    createEvent('created', message.id, 'message', actor, role === 'user' ? 'user' : 'system', {
      thread_id: input.thread_id,
      role,
      provenance,
      turn_id: turnId,
      reply_to: replyTo,
      context_used_ref: contextRef,
    }),
  );
  const threadEvent = LedgerEventSchema.parse(
    createEvent('updated', String(thread.id), 'conversation_thread', actor, 'system', {
      changed_fields: ['message_ids'],
      message_count: messageIds.length,
    }),
  );
  return { objects: [message, updatedThread], events: [msgEvent, threadEvent] };
}

/** 用户发消息（renderer 可调用） */
export function buildAppendUserMessage(existingThread: unknown, rawInput: unknown): BuiltConversationCommand {
  return buildAppendMessage(existingThread, rawInput, 'user', 'user', 'user', AppendUserMessageInputSchema);
}

/**
 * AI/模型回复——**只能由主进程 ModelGateway/AgentRuntime 在模型结束后内部调用**；
 * 不暴露给 preload 的 renderer 命令白名单（Decision 0016 §6.1）。
 */
export function buildRecordAssistantResponse(
  existingThread: unknown,
  rawInput: unknown,
): BuiltConversationCommand {
  return buildAppendMessage(existingThread, rawInput, 'model', 'assistant', 'system', RecordAssistantResponseInputSchema);
}

/* ------------------------------------------------------------------ */
/* ArchiveConversationThread / RenameConversationThread */
/* ------------------------------------------------------------------ */
export const ArchiveConversationThreadInputSchema = z
  .object({ thread_id: z.string().uuid() })
  .strict();

export function buildArchiveConversationThread(existingThread: unknown, rawInput: unknown): BuiltConversationCommand {
  const input = ArchiveConversationThreadInputSchema.parse(rawInput);
  const t = asThread(existingThread);
  if (t.id !== input.thread_id) throw new StorageError('ERR_INVALID_STATE', '线程不匹配');
  if (t.thread_status === 'archived') {
    return { objects: [existingThread as AnyObject], events: [] }; // 幂等：已归档无变化
  }
  const now = new Date().toISOString();
  const updated = AnyObjectSchema.parse({ ...t, thread_status: 'archived', archived_at: now, updated_at: now });
  const event = LedgerEventSchema.parse(
    createEvent('updated', String(t.id), 'conversation_thread', 'user', 'user', {
      changed_fields: ['thread_status', 'archived_at'],
      to: 'archived',
    }),
  );
  return { objects: [updated], events: [event] };
}

export const RenameConversationThreadInputSchema = z
  .object({
    thread_id: z.string().uuid(),
    title: z.string().min(1).max(TITLE_MAX),
  })
  .strict();

export function buildRenameConversationThread(existingThread: unknown, rawInput: unknown): BuiltConversationCommand {
  const input = RenameConversationThreadInputSchema.parse(rawInput);
  const t = asThread(existingThread);
  if (t.id !== input.thread_id) throw new StorageError('ERR_INVALID_STATE', '线程不匹配');
  requireActiveThread(t);
  if (t.title === input.title) {
    return { objects: [existingThread as AnyObject], events: [] };
  }
  const now = new Date().toISOString();
  const updated = AnyObjectSchema.parse({ ...t, title: input.title, updated_at: now });
  const event = LedgerEventSchema.parse(
    createEvent('updated', String(t.id), 'conversation_thread', 'user', 'user', {
      changed_fields: ['title'],
    }),
  );
  return { objects: [updated], events: [event] };
}

/* ------------------------------------------------------------------ */
/* ConversationTurn 轮次执行态（9A-2a；仅主进程内部，不进 renderer 白名单） */
/* queued→user_committed→model_running→completed；异常 failed/aborted/interrupted。 */
/* 这是执行状态，不是成长状态，不进成长投影/评分/个人模型。 */
/* ------------------------------------------------------------------ */
export const TURN_TERMINAL_STATES = ['completed', 'failed', 'aborted'] as const;
export const TURN_STATUSES = [
  'queued',
  'user_committed',
  'model_running',
  'awaiting_consent',
  'completed',
  'failed',
  'aborted',
  'interrupted',
] as const;
export type TurnLifecycleStatus = (typeof TURN_STATUSES)[number];

/** 合法转移表；interrupted（进程中断）允许回到 model_running 重试，其余终态不可再变 */
export const TURN_TRANSITIONS: Record<TurnLifecycleStatus, TurnLifecycleStatus[]> = {
  queued: ['user_committed', 'failed', 'aborted'],
  user_committed: ['model_running', 'failed', 'aborted'],
  model_running: ['completed', 'failed', 'aborted', 'interrupted', 'awaiting_consent'],
  awaiting_consent: ['model_running', 'failed', 'aborted'],
  interrupted: ['model_running', 'failed', 'aborted'],
  completed: [],
  failed: [],
  aborted: [],
};

export function assertTurnTransition(from: string, to: TurnLifecycleStatus, expectedFrom?: string): void {
  if (expectedFrom && from !== expectedFrom) {
    throw new StorageError('ERR_INVALID_STATE', '轮次当前状态与预期不符：期望 ' + expectedFrom + '，实际 ' + from);
  }
  const allowed = TURN_TRANSITIONS[from as TurnLifecycleStatus];
  if (!allowed || !allowed.includes(to)) {
    throw new StorageError('ERR_INVALID_STATE', `非法轮次状态转移: ${from} → ${to}`);
  }
}

export const OpenTurnInputSchema = z
  .object({
    thread_id: z.string().uuid(),
    turn_id: z.string().min(8).max(160),
    provider: z.string().max(120).nullable().optional(),
    model: z.string().max(160).nullable().optional(),
  })
  .strict();

/** 开启一轮（queued）。主进程在持久化用户消息前/同时创建，turn_id 由主进程生成并贯穿全程。 */
export function buildOpenTurn(existingThread: unknown, rawInput: unknown): BuiltConversationCommand {
  const input = OpenTurnInputSchema.parse(rawInput);
  const thread = asThread(existingThread);
  requireActiveThread(thread);
  if (thread.id !== input.thread_id) throw new StorageError('ERR_INVALID_STATE', '线程不匹配');
  const now = new Date().toISOString();
  const turn = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: 'system',
    confidence: null,
    tags: [],
    type: 'conversation_turn',
    status: 'active',
    thread_id: input.thread_id,
    turn_id: input.turn_id,
    user_message_id: null,
    assistant_message_id: null,
    turn_status: 'queued',
    provider: input.provider ?? null,
    model: input.model ?? null,
    request_id: null,
    error_code: null,
  });
  const event = LedgerEventSchema.parse(
    createEvent('created', turn.id, 'conversation_turn', 'system', 'system', {
      thread_id: input.thread_id,
      turn_id: input.turn_id,
      turn_status: 'queued',
    }),
  );
  return { objects: [turn], events: [event] };
}

export const AdvanceTurnInputSchema = z
  .object({
    to: z.enum(TURN_STATUSES),
    user_message_id: z.string().uuid().nullable().optional(),
    assistant_message_id: z.string().uuid().nullable().optional(),
    request_id: z.string().max(160).nullable().optional(),
    error_code: z.string().max(120).nullable().optional(),
  })
  .strict();

/** 转移轮次状态（带合法转移校验）；只更新执行态字段，事件只记 from/to 与关系 ID，不含任何正文。 */
export function buildAdvanceTurn(existingTurn: unknown, rawInput: unknown): BuiltConversationCommand {
  const input = AdvanceTurnInputSchema.parse(rawInput);
  const cur = existingTurn as Record<string, unknown> | null;
  if (!cur || cur.type !== 'conversation_turn') {
    throw new StorageError('ERR_NOT_FOUND', '对话轮次不存在');
  }
  const from = String(cur.turn_status);
  assertTurnTransition(from, input.to);
  const now = new Date().toISOString();
  const updated = AnyObjectSchema.parse({
    ...cur,
    turn_status: input.to,
    updated_at: now,
    ...(input.user_message_id !== undefined ? { user_message_id: input.user_message_id } : {}),
    ...(input.assistant_message_id !== undefined ? { assistant_message_id: input.assistant_message_id } : {}),
    ...(input.request_id !== undefined ? { request_id: input.request_id } : {}),
    ...(input.error_code !== undefined ? { error_code: input.error_code } : {}),
  });
  const event = LedgerEventSchema.parse(
    createEvent('updated', String(cur.id), 'conversation_turn', 'system', 'system', {
      turn_id: cur.turn_id,
      from,
      to: input.to,
      changed_fields: ['turn_status'],
    }),
  );
  return { objects: [updated], events: [event] };
}

/* ================================================================== */
/* 9A-2b-1/1.1 原子 Turn 编排（主进程内部，不进 renderer 白名单）。      */
/* 开始=用户 Message+Thread+Turn(user_committed) 单事务；              */
/* 结束=assistant Message+Thread+Turn(completed) 单事务；             */
/* 执行元数据统一归 Turn 唯一权威，Message 不复制（P0-5）。            */
/* ================================================================== */

function nowIso(): string { return new Date().toISOString(); }

function makeThreadObject(input: { id: string; title?: string; entry_mode?: string | null }, now: string) {
  return AnyObjectSchema.parse({
    id: input.id,
    created_at: now,
    updated_at: now,
    source: 'user',
    confidence: null,
    tags: [],
    type: 'conversation_thread',
    status: 'active',
    title: input.title ?? '',
    thread_status: 'active',
    entry_mode: input.entry_mode ?? null,
    message_ids: [],
    archived_at: null,
  });
}

/** 线程追加一条消息后的副本（不就地改） */
function threadWithMessage(thread: Record<string, unknown>, messageId: string, now: string) {
  const ids = Array.isArray(thread.message_ids) ? [...(thread.message_ids as string[])] : [];
  ids.push(messageId);
  return AnyObjectSchema.parse({ ...thread, message_ids: ids, updated_at: now });
}

export const StartConversationTurnInputSchema = z
  .object({
    /** 提供则向已有线程追加；不提供则新建线程 */
    thread_id: z.string().uuid().optional(),
    title: z.string().max(TITLE_MAX).optional(),
    entry_mode: z.string().max(40).nullable().optional(),
    content: z.string().min(1).max(CONTENT_MAX),
    /** 主进程生成的本轮业务 ID */
    turn_id: z.string().min(8).max(160),
    /** 第几次尝试，默认 1；重问必须显式递增或开 successor turn */
    attempt: z.number().int().min(1).optional(),
    provider: z.string().max(120).nullable().optional(),
    model: z.string().max(160).nullable().optional(),
    /** @deprecated 旧的 renderer 直传情境文本（legacy/web 回退用）；file 链路改走 context_selection，主进程不再信任本字段 */
    context_snapshot: z.string().max(200).nullable().optional(),
    /**
     * 9B-2a：本次 Turn 明确授权读取哪些情境（current ≠ 使用）。
     * 默认 none；selected 时由主进程校验存在/scope 兼容/未归档未过期/授权覆盖，
     * 只有列出的 context_input 才进入模型上下文，绝不自动读取"所有当前情境"。
     */
    context_selection: z
      .object({
        mode: z.enum(['none', 'selected']),
        context_input_ids: z.array(z.string().uuid()).max(8).optional(),
      })
      .strict()
      .optional(),
    reply_to: z.string().uuid().nullable().optional(),
  })
  .strict();

/**
 * 原子开轮：一个事务内同时产出
 *   [Thread(新建或更新), 用户 Message, ConversationTurn(user_committed)]。
 * 不持久化 queued——queued 只是主进程内存队列态；落盘即 user_committed。
 */
export function buildStartConversationTurn(existingThread: unknown, rawInput: unknown): BuiltConversationCommand {
  const input = StartConversationTurnInputSchema.parse(rawInput);
  const now = nowIso();
  let thread: Record<string, unknown>;
  let isNew = false;
  if (input.thread_id) {
    thread = asThread(existingThread);
    requireActiveThread(thread);
    if (thread.id !== input.thread_id) throw new StorageError('ERR_INVALID_STATE', '线程不匹配');
  } else {
    thread = makeThreadObject({ id: crypto.randomUUID(), title: input.title, entry_mode: input.entry_mode }, now);
    isNew = true;
  }
  const userMsg = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: 'user',
    confidence: null,
    tags: [],
    type: 'message',
    status: 'active',
    thread_id: thread.id,
    role: 'user',
    provenance: { source: 'user', provider: null, model: null },
    content: input.content,
    message_status: 'complete',
    content_fingerprint: fastFingerprint(input.content),
    context_used_ref: null,
    reply_to: input.reply_to ?? null,
    turn_id: input.turn_id,
    sensitivity: 'ordinary',
  });
  const updatedThread = threadWithMessage(thread, String(userMsg.id), now);
  const turn = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: 'system',
    confidence: null,
    tags: [],
    type: 'conversation_turn',
    status: 'active',
    thread_id: thread.id,
    turn_id: input.turn_id,
    user_message_id: userMsg.id,
    assistant_message_id: null,
    turn_status: 'user_committed',
    attempt: input.attempt ?? 1,
    provider: input.provider ?? null,
    model: input.model ?? null,
    endpoint_ref: null,
    request_id: null,
    prompt_policy_version: null,
    used_message_ids: [],
    consent_ref: null,
    started_at: now,
    completed_at: null,
    error_code: null,
  });
  const events: LedgerEvent[] = [];
  if (isNew) {
    events.push(
      LedgerEventSchema.parse(
        createEvent('created', String(thread.id), 'conversation_thread', 'user', 'user', {
          entry_mode: input.entry_mode ?? null,
        }),
      ),
    );
  }
  events.push(
    LedgerEventSchema.parse(
      createEvent('created', String(userMsg.id), 'message', 'user', 'user', {
        thread_id: thread.id,
        role: 'user',
        provenance: { source: 'user', provider: null, model: null },
        turn_id: input.turn_id,
        reply_to: input.reply_to ?? null,
        context_used_ref: null,
      }),
    ),
  );
  events.push(
    LedgerEventSchema.parse(
      createEvent('created', String(turn.id), 'conversation_turn', 'system', 'system', {
        thread_id: thread.id,
        turn_id: input.turn_id,
        attempt: input.attempt ?? 1,
        turn_status: 'user_committed',
        user_message_id: userMsg.id,
      }),
    ),
  );
  events.push(
    LedgerEventSchema.parse(
      createEvent('updated', String(thread.id), 'conversation_thread', 'system', 'system', {
        changed_fields: ['message_ids'],
        message_count: ((updatedThread as Record<string, unknown>).message_ids as string[]).length,
      }),
    ),
  );
  return { objects: [updatedThread, userMsg, turn], events };
}

/** → model_running（主进程真正发起模型调用前；内部命令）。expectedFrom 用于竞争时锁定前置态。 */
export function buildMarkTurnRunning(existingTurn: unknown, rawInput?: unknown): BuiltConversationCommand {
  const opts = (rawInput ?? {}) as { expected_from?: string };
  const cur = existingTurn as Record<string, unknown> | null;
  if (!cur || cur.type !== 'conversation_turn') throw new StorageError('ERR_NOT_FOUND', '对话轮次不存在');
  assertTurnTransition(String(cur.turn_status), 'model_running', opts.expected_from);
  const now = nowIso();
  const updated = AnyObjectSchema.parse({
    ...cur,
    turn_status: 'model_running',
    updated_at: now,
    ...(cur.started_at ? {} : { started_at: now }),
  });
  const event = LedgerEventSchema.parse(
    createEvent('updated', String(cur.id), 'conversation_turn', 'system', 'system', {
      turn_id: cur.turn_id,
      from: cur.turn_status,
      to: 'model_running',
      changed_fields: ['turn_status'],
    }),
  );
  return { objects: [updated], events: [event] };
}

export const CompleteConversationTurnInputSchema = z
  .object({
    turn_id: z.string().min(8).max(160),
    content: z.string().min(1).max(CONTENT_MAX),
    request_id: z.string().max(160).nullable().optional(),
    provider: z.string().max(120).nullable().optional(),
    model: z.string().max(160).nullable().optional(),
    endpoint_ref: z.string().max(300).nullable().optional(),
    prompt_policy_version: z.string().max(40),
    used_message_ids: z.array(z.string().uuid()).default([]),
    /** 本次实际进入模型上下文的情境 ID（由主进程按 context_selection 校验后得出，非 renderer 自报） */
    used_context_input_ids: z.array(z.string().uuid()).default([]),
    /** 情境选择/组装策略版本，便于回溯 */
    context_policy_version: z.string().max(40).nullable().optional(),
    consent_ref: z.string().uuid().nullable().optional(),
    context_used_ref: z.string().uuid().nullable().optional(),
    reply_to: z.string().uuid().nullable().optional(),
  })
  .strict();

/**
 * 原子结束轮：一个事务内同时产出
 *   [Thread(更新), assistant Message(只含消息事实), Turn(completed+全部执行元数据)]。
 * 要求 Turn 当前为 model_running（expected_from 锁定，Abort 抢先则 ERR_INVALID_STATE、不写 assistant）；
 * 事件只记关系/执行元数据 ID，不含正文与正文指纹。
 */
export function buildCompleteConversationTurn(
  existingThread: unknown,
  existingTurn: unknown,
  rawInput: unknown,
): BuiltConversationCommand {
  const input = CompleteConversationTurnInputSchema.parse(rawInput);
  const thread = asThread(existingThread);
  requireActiveThread(thread);
  const turn = existingTurn as Record<string, unknown> | null;
  if (!turn || turn.type !== 'conversation_turn') throw new StorageError('ERR_NOT_FOUND', '对话轮次不存在');
  if (turn.turn_id !== input.turn_id) throw new StorageError('ERR_INVALID_STATE', '轮次不匹配');
  if (turn.thread_id !== thread.id) throw new StorageError('ERR_INVALID_STATE', '轮次与线程不匹配');
  assertTurnTransition(String(turn.turn_status), 'completed', 'model_running');
  const now = nowIso();
  // Message 只保留消息事实与来源 provenance；执行元数据归 Turn（P0-5）
  const provenance = {
    source: 'model' as const,
    provider: input.provider ?? null,
    model: input.model ?? null,
  };
  const aiMsg = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: 'system',
    confidence: null,
    tags: [],
    type: 'message',
    status: 'active',
    thread_id: thread.id,
    role: 'assistant',
    provenance,
    content: input.content,
    message_status: 'complete',
    content_fingerprint: fastFingerprint(input.content),
    context_used_ref: input.context_used_ref ?? null,
    reply_to: input.reply_to ?? turn.user_message_id ?? null,
    turn_id: input.turn_id,
    sensitivity: 'ordinary',
  });
  const updatedThread = threadWithMessage(thread, String(aiMsg.id), now);
  const updatedTurn = AnyObjectSchema.parse({
    ...turn,
    turn_status: 'completed',
    assistant_message_id: aiMsg.id,
    request_id: input.request_id ?? null,
    provider: input.provider ?? turn.provider ?? null,
    model: input.model ?? turn.model ?? null,
    endpoint_ref: input.endpoint_ref ?? turn.endpoint_ref ?? null,
    prompt_policy_version: input.prompt_policy_version,
    used_message_ids: input.used_message_ids,
    used_context_input_ids: input.used_context_input_ids ?? [],
    context_policy_version: input.context_policy_version ?? null,
    consent_ref: input.consent_ref ?? turn.consent_ref ?? null,
    completed_at: now,
    error_code: null,
    updated_at: now,
  });
  const events: LedgerEvent[] = [
    LedgerEventSchema.parse(
      createEvent('created', String(aiMsg.id), 'message', 'system', 'system', {
        thread_id: thread.id,
        role: 'assistant',
        provenance,
        turn_id: input.turn_id,
        reply_to: input.reply_to ?? turn.user_message_id ?? null,
        context_used_ref: input.context_used_ref ?? null,
      }),
    ),
    LedgerEventSchema.parse(
      createEvent('updated', String(turn.id), 'conversation_turn', 'system', 'system', {
        turn_id: input.turn_id,
        from: turn.turn_status,
        to: 'completed',
        assistant_message_id: aiMsg.id,
        request_id: input.request_id ?? null,
        changed_fields: ['turn_status', 'assistant_message_id', 'request_id', 'completed_at'],
      }),
    ),
    LedgerEventSchema.parse(
      createEvent('updated', String(thread.id), 'conversation_thread', 'system', 'system', {
        changed_fields: ['message_ids'],
        message_count: ((updatedThread as Record<string, unknown>).message_ids as string[]).length,
      }),
    ),
  ];
  return { objects: [updatedThread, aiMsg, updatedTurn], events };
}

export const SettleTurnInputSchema = z
  .object({
    outcome: z.enum(['failed', 'aborted', 'interrupted', 'awaiting_consent']),
    error_code: z.string().max(120).nullable().optional(),
    /** 竞争锁定：只允许从该前置态转移（缺省由转移表判定） */
    expected_from: z.string().max(40).nullable().optional(),
  })
  .strict();

/**
 * 异常/等待收口（Fail/Abort/Interrupt/AwaitingConsent）：只把 Turn 转到目标态并记一条事件，
 * **绝不产生 assistant Message**。终态不可互相覆盖（转移表 + expected_from 共同保证）。
 */
export function buildSettleTurn(existingTurn: unknown, rawInput: unknown): BuiltConversationCommand {
  const input = SettleTurnInputSchema.parse(rawInput);
  const cur = existingTurn as Record<string, unknown> | null;
  if (!cur || cur.type !== 'conversation_turn') throw new StorageError('ERR_NOT_FOUND', '对话轮次不存在');
  assertTurnTransition(String(cur.turn_status), input.outcome, input.expected_from ?? undefined);
  const now = nowIso();
  const updated = AnyObjectSchema.parse({
    ...cur,
    turn_status: input.outcome,
    updated_at: now,
    ...(input.error_code !== undefined ? { error_code: input.error_code } : {}),
  });
  const event = LedgerEventSchema.parse(
    createEvent('updated', String(cur.id), 'conversation_turn', 'system', 'system', {
      turn_id: cur.turn_id,
      from: cur.turn_status,
      to: input.outcome,
      error_code: input.error_code ?? null,
      changed_fields: ['turn_status'],
    }),
  );
  return { objects: [updated], events: [event] };
}
