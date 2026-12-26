/**
 * domain-source — 时之环 M4 步 2：持久化来源证据与授权的领域构造器（纯函数层）。
 *
 * 设计依据（用户裁决，2026-11-14）：
 * - 证据归**非成长数据**（工作空间记录）；授权与撤销归**治理**。两对象各自独立签发 id，
 *   用普通字符串 `source_id` 对账——它不是内核 UUID 引用字段，不进擦除引用矩阵。
 * - 一份已授权 ICS 对应**一个有界、可单独擦除的证据对象**；日程条目从它投影出来。
 * - 证据只存**规范化最小条目**（entries，绝不存整份 ICS 原文），是**唯一权威副本，绝不复制进事件**
 *   （与 message.content 同纪律），这样擦除对象即证据消失，不残留事件内容体副本。
 * - 撤销时**同一事务**写「已撤销」+ 可重试清理意图（cleanup.state='pending'），
 *   覆盖「撤销已提交、擦除请求尚未登记就退出」的窗口；清理完成以擦除回执核验为准。
 * - 登记身份独立签发；内容版本用完整 SHA-256（64 hex）。
 *
 * 本模块只做构造与校验，不做 IO、不持有存储。
 */
import { z } from 'zod';
import {
  SourceEvidenceSchema,
  SourceAuthorizationSchema,
  SourceScheduleEntrySchema,
} from './objects';
import { createEvent, LedgerEventSchema, type LedgerEvent } from './events';
import type { AnyObject } from './objects';

/** 来源适配器类型（本片只有本地 ICS）。 */
export const SOURCE_ADAPTER_KINDS = ['local-ics'] as const;
export type SourceAdapterKind = (typeof SOURCE_ADAPTER_KINDS)[number];

/** 来源证据正文硬上限（与 objects.ts 的 SOURCE_EVIDENCE_TEXT_MAX 一致）。 */
export const SOURCE_EVIDENCE_TEXT_LIMIT = 65536;

const SHA256_RE = /^[0-9a-f]{64}$/;

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    fail('ERR_PAYLOAD', '输入必须是非空对象');
  }
  return value as Record<string, unknown>;
}

function fail(code: string, message: string): never {
  const e: NodeJS.ErrnoException = new Error(message);
  e.code = code;
  throw e;
}

/** 规范化并校验来源登记的公共输入（证据与授权共用）。 */
const SourceRegistrationInputSchema = z
  .object({
    source_id: z.string().min(1).max(200),
    content_version: z.string().regex(SHA256_RE),
    adapter: z.enum(['local-ics']),
    account_id: z.string().min(1).max(120),
    display_name: z.string().max(300),
    scopes: z.array(z.string().min(1).max(120)).min(1).max(20),
  })
  .strict();
export type SourceRegistrationInput = z.infer<typeof SourceRegistrationInputSchema>;

/** 证据登记输入：规范化最小日程条目（替代整份原文）与其摘要。 */
export const SourceEvidenceRegistrationInputSchema = SourceRegistrationInputSchema.extend({
  entries: z.array(SourceScheduleEntrySchema).max(200),
  content_sha256: z.string().regex(SHA256_RE),
  event_count: z.number().int().nonnegative(),
}).strict();
export type SourceEvidenceRegistrationInput = z.infer<typeof SourceEvidenceRegistrationInputSchema>;

/** 领域构造返回：对象与事件数组（可为空）。 */
export interface SourceDomainWrite {
  objects: AnyObject[];
  events: LedgerEvent[];
  unchanged: boolean;
}

/**
 * 构造来源证据对象（工作空间记录）+ **不含私有内容的 created 事件**。
 * 证据正文唯一权威副本在对象上；事件账本只保留**不透明标识与计数**
 * （source_id / content_version / adapter / account_id / scopes / event_count / char_count），
 * 绝不带 display_name、日历标题或任何原文属性——这样撤销清理后事件侧无私有残留，
 * 又能为基础擦除机制提供必需的 created_seq 证据（否则 single_object 无法冻结执行计划）。
 * 授权关系与审计由 source_authorization 的治理事件承担。
 */
export function buildSourceEvidenceRegistration(rawInput: unknown, at: Date): SourceDomainWrite {
  const input = SourceEvidenceRegistrationInputSchema.parse(asRecord(rawInput));
  const now = at.toISOString();
  const evidence = SourceEvidenceSchema.parse({
    id: crypto.randomUUID(),
    type: 'source_evidence',
    created_at: now,
    updated_at: now,
    source: 'system',
    status: 'active',
    confidence: null,
    tags: [],
    source_id: input.source_id,
    content_version: input.content_version,
    adapter: input.adapter,
    account_id: input.account_id,
    display_name: input.display_name,
    scopes: [...input.scopes],
    entries: input.entries.map((e) => ({ ...e })),
    content_sha256: input.content_sha256,
    event_count: input.event_count,
  });
  const charCount = input.entries.reduce((n, e) => n + (e.title ? e.title.length : 0), 0);
  const event = createEvent('created', evidence.id, 'source_evidence', 'system', 'system', {
    source_id: evidence.source_id,
    content_version: evidence.content_version,
    adapter: evidence.adapter,
    account_id: evidence.account_id,
    scopes: [...evidence.scopes],
    event_count: input.event_count,
    char_count: charCount,
  });
  return {
    objects: [evidence],
    events: [LedgerEventSchema.parse(event)],
    unchanged: false,
  };
}

/**
 * 构造来源授权对象（治理记录）+ created 事件。
 * 与证据对象用同一个 `source_id` 对账；id 独立签发。
 */
export function buildSourceAuthorizationRegistration(rawInput: unknown, at: Date): SourceDomainWrite {
  const input = SourceRegistrationInputSchema.parse(asRecord(rawInput));
  const now = at.toISOString();
  const authorization = SourceAuthorizationSchema.parse({
    id: crypto.randomUUID(),
    type: 'source_authorization',
    created_at: now,
    updated_at: now,
    source: 'system',
    status: 'active',
    confidence: null,
    tags: [],
    source_id: input.source_id,
    content_version: input.content_version,
    adapter: input.adapter,
    account_id: input.account_id,
    scopes: [...input.scopes],
    consent_state: 'granted',
    granted_at: now,
    revoked_at: null,
    cleanup: { state: 'none', requested_at: null, attempts: 0, last_error_code: null },
  });
  const event = createEvent('created', authorization.id, 'source_authorization', 'system', 'system', {
    source_id: input.source_id,
    content_version: input.content_version,
    adapter: input.adapter,
    account_id: input.account_id,
    // M4 收口 §3：display_name（文件名）等来源私有内容**不进事件账本**——
    // 展示名只在登记响应里经主进程授权通道返回；事件/关联体只留不透明对账标识。
    scopes: [...input.scopes],
    consent_state: 'granted',
  });
  return {
    objects: [authorization],
    events: [LedgerEventSchema.parse(event)],
    unchanged: false,
  };
}

function asSourceAuthorizationRecord(value: unknown): Record<string, unknown> {
  const rec = asRecord(value);
  if (rec.type !== 'source_authorization') {
    fail('ERR_NOT_FOUND', '来源授权记录不存在');
  }
  return rec;
}

/** 撤销输入。 */
export const SourceRevokeInputSchema = z
  .object({
    source_id: z.string().min(1).max(200),
  })
  .strict();
export type SourceRevokeInput = z.infer<typeof SourceRevokeInputSchema>;

/**
 * 撤销来源授权：`consent_state='revoked'` 与**可重试清理意图**（cleanup.state='pending'）
 * 在同一次构造里产出，由调用方放进**同一个 commitDomain 事务**。
 * 幂等：已撤销且清理意图已登记时返回 unchanged。
 */
export function buildSourceAuthorizationRevocation(existing: unknown, rawInput: unknown, at: Date): SourceDomainWrite {
  const prev = asSourceAuthorizationRecord(existing);
  SourceRevokeInputSchema.parse(asRecord(rawInput));
  const cleanup = (prev.cleanup ?? {}) as Record<string, unknown>;
  if (prev.consent_state === 'revoked' && cleanup.state === 'pending') {
    return { objects: [prev as AnyObject], events: [], unchanged: true };
  }
  const now = at.toISOString();
  const next = SourceAuthorizationSchema.parse({
    ...prev,
    updated_at: now,
    consent_state: 'revoked',
    revoked_at: now,
    cleanup: {
      state: 'pending',
      requested_at: now,
      attempts: Number(cleanup.attempts ?? 0),
      last_error_code: null,
      erasure_request_id: (cleanup.erasure_request_id as string | null) ?? null,
    },
  });
  const event = createEvent('updated', next.id, 'source_authorization', 'system', 'system', {
    source_id: next.source_id,
    consent_state: 'revoked',
    cleanup_state: 'pending',
  });
  return {
    objects: [next],
    events: [LedgerEventSchema.parse(event)],
    unchanged: false,
  };
}

/** 连接开关输入（P12：停用/启用，与授权/擦除正交）。 */
export const SourceConnectionInputSchema = z
  .object({
    source_id: z.string().min(1).max(200),
    intent: z.enum(['disable', 'enable']),
  })
  .strict();
export type SourceConnectionInput = z.infer<typeof SourceConnectionInputSchema>;

/**
 * 切换来源连接状态（P12）：`active ↔ disabled` 可逆，**不动** consent_state / cleanup。
 * 已撤销的来源不可启用（拒绝复活，与 ics-read 同纪律）。
 * 幂等：目标状态已生效时返回 unchanged。
 */
export function buildSourceConnectionStateChange(existing: unknown, rawInput: unknown, at: Date): SourceDomainWrite {
  const prev = asSourceAuthorizationRecord(existing);
  const input = SourceConnectionInputSchema.parse(asRecord(rawInput));
  const target = input.intent === 'disable' ? 'disabled' : 'active';
  if (prev.consent_state === 'revoked' && input.intent === 'enable') {
    fail('ERR_SOURCE_REVOKED', '这份来源已撤销，不能重新启用');
  }
  const current = (prev.connection_state as string | undefined) ?? 'active';
  if (current === target) return { objects: [prev as AnyObject], events: [], unchanged: true };
  const now = at.toISOString();
  const next = SourceAuthorizationSchema.parse({
    ...prev,
    updated_at: now,
    connection_state: target,
  });
  const event = createEvent('updated', next.id, 'source_authorization', 'system', 'system', {
    source_id: next.source_id,
    connection_state: target,
  });
  return {
    objects: [next],
    events: [LedgerEventSchema.parse(event)],
    unchanged: false,
  };
}

/** 清理状态推进输入。 */
export const SourceCleanupStateInputSchema = z
  .object({
    source_id: z.string().min(1).max(200),
    state: z.enum(['pending', 'completed', 'failed']),
    error_code: z.string().max(160).nullable().default(null),
    /** 绑定/更新本次清理对应的实际擦除请求 id（重启后续跑同一请求的确定性找回键）。 */
    erasure_request_id: z.string().uuid().nullable().optional(),
  })
  .strict();
export type SourceCleanupStateInput = z.infer<typeof SourceCleanupStateInputSchema>;

/**
 * 推进清理意图状态。`completed` 只应在「擦除请求完成 + 回执核验 + 现场核验证据消失」后调用；
 * `failed` 记录稳定码并保持可重试（attempts+1）。
 * `erasure_request_id` 用于把清理意图与实际擦除请求绑定（幂等：重复绑定同一请求不改写）。
 */
export function buildSourceCleanupStateChange(existing: unknown, rawInput: unknown, at: Date): SourceDomainWrite {
  const prev = asSourceAuthorizationRecord(existing);
  const input = SourceCleanupStateInputSchema.parse(asRecord(rawInput));
  const cleanup = (prev.cleanup ?? {}) as Record<string, unknown>;
  const prevRequestId = (cleanup.erasure_request_id as string | null) ?? null;
  const nextRequestId = input.erasure_request_id === undefined ? prevRequestId : input.erasure_request_id;
  const sameState = cleanup.state === input.state && input.state !== 'failed';
  const sameBinding = input.erasure_request_id === undefined || prevRequestId === input.erasure_request_id;
  if (sameState && sameBinding) {
    return { objects: [prev as AnyObject], events: [], unchanged: true };
  }
  const now = at.toISOString();
  const next = SourceAuthorizationSchema.parse({
    ...prev,
    updated_at: now,
    cleanup: {
      state: input.state,
      requested_at: (cleanup.requested_at as string | null) ?? now,
      attempts: Number(cleanup.attempts ?? 0) + (input.state === 'failed' ? 1 : 0),
      last_error_code: input.state === 'failed' ? input.error_code : null,
      erasure_request_id: nextRequestId,
    },
  });
  const event = createEvent('updated', next.id, 'source_authorization', 'system', 'system', {
    source_id: next.source_id,
    cleanup_state: input.state,
    error_code: input.error_code ?? null,
    ...(input.erasure_request_id === undefined ? {} : { erasure_request_id: nextRequestId }),
  });
  return {
    objects: [next],
    events: [LedgerEventSchema.parse(event)],
    unchanged: false,
  };
}
