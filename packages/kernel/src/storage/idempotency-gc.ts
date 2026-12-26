/**
 * 幂等台账容量治理（M3·D2-6，D2 v0.2 §8）。
 *
 * 纯函数规划器 + JsonFileStorage 执行：
 * - 台账只保存命令名与 canonical 指纹（SHA-256）和第一次回执，**不保存原始敏感 payload**；
 * - 幂等键有长度与字符集上限（ERR_BAD_IDEMPOTENCY_KEY）；
 * - 按命令类型设保留期：治理/迁移/擦除类永久保留（安全重放依赖），普通命令默认 30 天；
 * - 总量上限：TTL 清理后仍超量时按最旧优先淘汰，受保护命令永不淘汰；
 * - 清理不得破坏仍可能重放的迁移命令与永久治理事件（protectedCommands）。
 */
import type { IdemRecord } from './receipt';

/** 幂等键最大长度（超过即拒绝，防止异常键撑爆 meta） */
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;
/** 可打印 ASCII，禁止控制字符与空白以外的不可见字符 */
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]+$/;

/** 默认普通命令保留 30 天 */
export const DEFAULT_IDEM_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 默认台账总量上限（受保护记录不计入可淘汰预算） */
export const DEFAULT_IDEM_MAX_ENTRIES = 5000;

/**
 * 永久保留的命令：治理决定、擦除请求与迁移推进。
 * 这些命令的安全重放/审计依赖台账存在，GC 任何情况下都不得删除。
 */
export const PERMANENT_IDEM_COMMANDS = [
  'RecordGovernanceDecision',
  'RequestErasure',
  'AdvanceMigration',
] as const;

export interface IdempotencyGcPolicy {
  /** 普通命令保留时长（ms） */
  defaultTtlMs: number;
  /** 按命令覆盖保留时长；'permanent' 等同受保护 */
  retentionByCommand: Record<string, number | 'permanent'>;
  /** 额外受保护命令名（与 PERMANENT_IDEM_COMMANDS 合并） */
  protectedCommands: string[];
  /** 总量上限 */
  maxEntries: number;
  /** 当前时间（ms），默认 Date.now */
  now: number;
}

export function defaultIdempotencyGcPolicy(now: number = Date.now()): IdempotencyGcPolicy {
  return {
    defaultTtlMs: DEFAULT_IDEM_TTL_MS,
    retentionByCommand: Object.fromEntries(PERMANENT_IDEM_COMMANDS.map((c) => [c, 'permanent' as const])),
    protectedCommands: [...PERMANENT_IDEM_COMMANDS],
    maxEntries: DEFAULT_IDEM_MAX_ENTRIES,
    now,
  };
}

/** 校验幂等键格式与长度；不合法返回稳定错误码，不写入台账 */
export function validateIdempotencyKey(key: unknown): { ok: true } | { ok: false; code: 'ERR_BAD_IDEMPOTENCY_KEY'; reason: string } {
  if (typeof key !== 'string' || key.length === 0) {
    return { ok: false, code: 'ERR_BAD_IDEMPOTENCY_KEY', reason: 'empty_or_non_string' };
  }
  if (key.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    return { ok: false, code: 'ERR_BAD_IDEMPOTENCY_KEY', reason: 'too_long' };
  }
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
    return { ok: false, code: 'ERR_BAD_IDEMPOTENCY_KEY', reason: 'bad_charset' };
  }
  return { ok: true };
}

export type IdemEvictReason = 'ttl' | 'legacy_undated' | 'capacity';

export interface IdemEviction {
  key: string;
  command: string;
  reason: IdemEvictReason;
  stored_at: string | null;
}

export interface IdempotencyGcPlan {
  keptKeys: string[];
  evicted: IdemEviction[];
  /** 受保护（永不淘汰）记录数 */
  protectedCount: number;
  /** 仅受保护记录就已超过总量上限（无法通过淘汰收敛，需告警而非硬删） */
  overflowProtected: boolean;
  before: number;
  after: number;
}

function recordStoredAtMs(rec: IdemRecord): number | null {
  const t = rec.receipt && rec.receipt.persisted_at;
  if (typeof t !== 'string') return null;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 纯规划：决定哪些键保留、哪些淘汰及原因。不修改输入。
 */
export function planIdempotencyGc(
  records: Record<string, IdemRecord>,
  policy: IdempotencyGcPolicy,
): IdempotencyGcPlan {
  const protectedSet = new Set<string>(policy.protectedCommands);
  const evicted: IdemEviction[] = [];
  /** @type {Array<{key:string,command:string,storedAt:number|null,protected:boolean}>} */
  const survivors: Array<{ key: string; command: string; storedAt: number | null; prot: boolean }> = [];

  for (const [key, rec] of Object.entries(records)) {
    const command = rec.command;
    const retention = policy.retentionByCommand[command];
    const prot = protectedSet.has(command) || retention === 'permanent';
    const storedAt = recordStoredAtMs(rec);
    if (prot) {
      survivors.push({ key, command, storedAt, prot: true });
      continue;
    }
    const ttl = typeof retention === 'number' ? retention : policy.defaultTtlMs;
    if (storedAt === null) {
      // 旧台账无 persisted_at：无法证明仍在保留窗内，非保护记录按最旧可淘汰处理
      evicted.push({ key, command, reason: 'legacy_undated', stored_at: null });
      continue;
    }
    if (policy.now - storedAt > ttl) {
      evicted.push({ key, command, reason: 'ttl', stored_at: rec.receipt.persisted_at });
      continue;
    }
    survivors.push({ key, command, storedAt, prot: false });
  }

  // 容量淘汰：最旧优先（无日期视为最旧），受保护永不淘汰
  const removable = survivors.filter((s) => !s.prot);
  const protectedCount = survivors.length - removable.length;
  removable.sort((a, b) => {
    if (a.storedAt === null && b.storedAt === null) return a.key < b.key ? -1 : 1;
    if (a.storedAt === null) return -1;
    if (b.storedAt === null) return 1;
    if (a.storedAt !== b.storedAt) return a.storedAt - b.storedAt;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  let removableKeep = removable.length;
  const totalAfterTtl = survivors.length;
  if (totalAfterTtl > policy.maxEntries) {
    // removable 已按最旧→最新升序；淘汰最旧的头部，保留较新的尾部
    const toEvictCount = totalAfterTtl - policy.maxEntries;
    for (const s of removable.slice(0, toEvictCount)) {
      evicted.push({ key: s.key, command: s.command, reason: 'capacity', stored_at: s.storedAt === null ? null : new Date(s.storedAt).toISOString() });
    }
    removableKeep = removable.length - toEvictCount;
  }
  const keptProtected = survivors.filter((s) => s.prot).map((s) => s.key);
  // 升序列表淘汰头部后，保留较新的尾部
  const keptRemovable = removable.slice(removable.length - removableKeep).map((s) => s.key);
  const keptKeys = [...keptProtected, ...keptRemovable];
  const after = keptKeys.length;
  return {
    keptKeys,
    evicted,
    protectedCount,
    overflowProtected: protectedCount > policy.maxEntries,
    before: Object.keys(records).length,
    after,
  };
}
