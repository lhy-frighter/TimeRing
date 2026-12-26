/**
 * 持久化回执与写入原语（M3·D1 统一存储语义契约 §5；D1 加固版）。
 *
 * 第一原则：界面只有收到 WriteReceipt（ok:true）才允许把对应项标记为"已保存"。
 * 权威写入（对象/事件/治理）由单写者串行提交，每次成功推进 generation，
 * 事件按单调 seq 稳定排序（不依赖时间戳）。
 *
 * 指纹纪律（D1 加固）：
 * - checksum：canonical 序列化后的 **SHA-256**，用于正式回执/文件完整性/迁移核对；
 * - fast_fingerprint：FNV-1a，仅用于快速变化比较，不承担完整性职责；
 * - 防篡改场景（账本摘要、删除凭证）后续使用 HMAC-SHA-256，不在本文件。
 */

import { StorageError } from './errors';

export type StorageScope = 'localStorage' | 'file' | 'memory';

/** 正式校验和算法（纯 TS 同步实现，仅用于损坏发现/幂等指纹/迁移一致性，**不是防篡改边界**；
 *  HMAC 与删除凭证阶段必须改用运行时成熟加密实现，不复用本实现）。 */
export const CHECKSUM_ALGORITHM = 'sha256' as const;
/** canonical 序列化规则版本；规则变更必须升版本，旧数据按版本解释 */
export const CANONICALIZATION_VERSION = 1 as const;

/** 一次权威写入成功后的持久化回执 */
export interface WriteReceipt {
  ok: true;
  /** 本次提交唯一标识 */
  commit_id: string;
  /** 提交后的最新 generation（单调递增） */
  generation: number;
  /** 本次写入对象/事件的稳定序列号（事件为全局单调 seq） */
  seq: number;
  /** 正式完整性校验和：canonical 序列化后的 SHA-256（前缀 sha256:） */
  checksum: string;
  /** checksum 使用的算法标识 */
  checksum_algorithm: typeof CHECKSUM_ALGORITHM;
  /** checksum 依赖的 canonical 序列化规则版本 */
  canonicalization_version: typeof CANONICALIZATION_VERSION;
  /** 快速变化指纹：FNV-1a（前缀 fnv1a:），只用于快速比较，不用于完整性 */
  fast_fingerprint: string;
  /** 完成持久化的时间（ISO，结尾 Z） */
  persisted_at: string;
  scope: StorageScope;
  /** 是否真正发生了变更（幂等命中时为 false） */
  changed: boolean;
  /** 幂等命中：已存在同 id/同幂等键的记录，直接回执第一次的原始结果 */
  existing?: boolean;
  /** 删除幂等：目标本就不存在 */
  alreadyAbsent?: boolean;
}

/** 深度相等（用于"同 id 同内容=幂等成功，同 id 异内容=冲突"判定，键序无关） */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    if (ka.length !== kb.length) return false;
    return ka.every((k) =>
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

/**
 * 稳定 canonical JSON v1（CANONICALIZATION_VERSION=1），规则：
 * - 普通对象的键按 UTF-16 码元升序排序；数组保持原顺序（顺序有意义）；
 * - null 保留；对象中值为 undefined 的键丢弃（与 JSON 语义一致）；
 * - 数字必须有限：NaN/Infinity/-Infinity 直接抛错（不序列化成 null）；
 * - 不接受 function/symbol/bigint（避免静默丢失）；Date 取 toISOString（非法日期抛错）；
 * - Unicode 按原始字符输出（不做转义归一），由 TextEncoder 统一取 UTF-8 字节；
 * - 循环引用抛错。
 * 同内容必得同串；任何不满足上述前提的输入都显式失败而非产出歧义串。
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value, new Set()));
}

function sortJson(value: unknown, ancestors: Set<object>): unknown {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonical: non-finite number');
    return value;
  }
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
    throw new Error('canonical: unsupported type ' + typeof value);
  }
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error('canonical: invalid Date');
    return value.toISOString();
  }
  // 只把"当前祖先路径上的重复出现"判为真环；同一对象被不同分支共享引用（如事件内嵌对象）
  // 属于合法 DAG，JSON 可重复序列化，不应误判为循环。
  if (ancestors.has(value as object)) throw new Error('canonical: circular reference');
  ancestors.add(value as object);
  try {
    if (Array.isArray(value)) return value.map((v) => sortJson(v, ancestors));
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((acc, k) => {
        const v = (value as Record<string, unknown>)[k];
        if (v === undefined) return acc; // 丢弃 undefined 键
        acc[k] = sortJson(v, ancestors);
        return acc;
      }, {});
  } finally {
    ancestors.delete(value as object);
  }
}

/** FNV-1a 32-bit 快速指纹（确定性、零依赖；非密码学，只用于快速变化比较） */
export function fastFingerprint(value: unknown): string {
  const str = canonicalJson(value);
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return 'fnv1a-' + (hash >>> 0).toString(16).padStart(8, '0');
}

// ── 纯 TS 同步 SHA-256（同构：Node 与浏览器都可用，避免 async webcrypto 污染同步存储接口）──

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** 对 UTF-8 字节计算 SHA-256，返回 64 位十六进制（小写） */
export function sha256Bytes(bytes: Uint8Array): string {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const l = bytes.length;
  // 填充：0x80 + 0... + 64-bit 大端长度（bit）
  const bitLenHi = Math.floor(l / 0x20000000);
  const bitLenLo = (l << 3) >>> 0;
  const withPad = l + 1 + ((56 - ((l + 1) % 64) + 64) % 64) + 8;
  const buf = new Uint8Array(withPad);
  buf.set(bytes);
  buf[l] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(withPad - 8, bitLenHi);
  dv.setUint32(withPad - 4, bitLenLo);

  const w = new Uint32Array(64);
  for (let off = 0; off < withPad; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 =
        rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }
  let out = '';
  for (let i = 0; i < 8; i++) out += h[i].toString(16).padStart(8, '0');
  return out;
}

/** canonical 序列化后的正式 SHA-256 校验和（前缀 sha256:） */
export function checksumOf(value: unknown): string {
  const text = canonicalJson(value);
  return sha256Text(text);
}

/** 对一段已确定的 UTF-8 文本直接算 SHA-256（前缀 sha256:），用于文件/事务字节完整性 */
export function sha256Text(text: string): string {
  const enc = new TextEncoder();
  return 'sha256:' + sha256Bytes(enc.encode(text));
}

function uuid(): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  if (g.crypto?.randomUUID) return g.crypto.randomUUID();
  // 兜底（极老环境）
  return 'c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

/** 幂等台账记录：键 -> 命令名 + canonical 指纹 + 第一次的原始回执（+ 可选调用方归属元数据） */
export interface IdemRecord {
  command: string;
  fingerprint: string; // canonical 内容的 SHA-256
  receipt: WriteReceipt;
  /** 调用方附带的所有权/审计元数据（如 draft_id + web_contents_id），随记录持久化（M5D closeout P0-5） */
  meta?: Record<string, unknown>;
}
/**
 * erased-command 墓碑（D3a §4.2；D3b 做真实替换）：原幂等命令对应内容被擦除后，
 * 只保留命令类型与随机墓碑凭证，**不保留正文指纹、不保留回执内容**；
 * 同一旧幂等键重放一律稳定返回 ERR_CONTENT_ERASED，不重新执行、不复活对象。
 */
export interface IdemTombstone {
  command: string;
  tombstone_token: string;
  erased_at: string;
}
export type IdemLookup =
  | { status: 'new' }
  | { status: 'hit'; record: IdemRecord }
  | { status: 'conflict'; record: IdemRecord }
  | { status: 'erased'; record: IdemTombstone };

/** markCommandErased 结果：erased=本次新写墓碑；already_erased=同键同命令墓碑已存在（零写入，身份不漂移） */
export type IdemEraseResult =
  | { outcome: 'erased'; tombstone: IdemTombstone }
  | { outcome: 'already_erased'; tombstone: IdemTombstone };

/** 单写者内部的提交状态机 */
export class CommitState {
  generation: number;
  private nextEventSeq: number;
  private idem: Map<string, IdemRecord>;
  /** 已擦命令墓碑（与正常幂等台账分开，永不保存正文指纹） */
  private erasedIdem: Map<string, IdemTombstone>;
  constructor(
    private scope: StorageScope,
    opts: {
      generation?: number;
      eventCount?: number;
      idem?: Record<string, IdemRecord>;
      idemErased?: Record<string, IdemTombstone>;
    } = {},
  ) {
    // 旧数据无 meta：generation 从 0 起，事件 seq 以现有条数为基线继续单调
    this.generation = opts.generation ?? 0;
    this.nextEventSeq = opts.eventCount ?? 0;
    this.idem = new Map(Object.entries(opts.idem ?? {}));
    this.erasedIdem = new Map(Object.entries(opts.idemErased ?? {}));
  }

  /** 真正发生一次变更时推进 generation */
  advance(): number {
    this.generation += 1;
    return this.generation;
  }

  /** 分配下一个事件 seq（仅真正 append 时调用） */
  allocEventSeq(): number {
    const s = this.nextEventSeq;
    this.nextEventSeq += 1;
    return s;
  }

  /**
   * 只读事件计数头（boundary-closeout P0-3）：内联事件与 v4 导入存根共用同一 seq
   * 分配器，因此 nextEventSeq 即三层账本的下一序号；它不是 getAllEvents().length。
   * 后端 getLedgerHead() 以三层信封的最大 ledger_seq 交叉核对后对外暴露。
   */
  get eventSeqHead(): { next_event_seq: number; last_event_seq: number | null } {
    return {
      next_event_seq: this.nextEventSeq,
      last_event_seq: this.nextEventSeq > 0 ? this.nextEventSeq - 1 : null,
    };
  }

  /**
   * 幂等判定（D1 加固 P0-1）：
   * - 未见该键：new；
   * - 同键 + 同命令 + 同 canonical 指纹：hit（回第一次原始回执，changed:false）；
   * - 同键但命令或内容不同：conflict（调用方抛 ERR_IDEMPOTENCY_CONFLICT，不推进 generation）。
   */
  idemLookup(key: string, command: string, fingerprint: string): IdemLookup {
    // 墓碑优先：内容已擦的旧命令键不允许重放复活（D3a §4.2）
    const erased = this.erasedIdem.get(key);
    if (erased) return { status: 'erased', record: erased };
    const rec = this.idem.get(key);
    if (!rec) return { status: 'new' };
    if (rec.command === command && rec.fingerprint === fingerprint) return { status: 'hit', record: rec };
    return { status: 'conflict', record: rec };
  }

  /** 记录一次成功提交的幂等台账（meta 为调用方附带的所有权/审计元数据，可选） */
  idemStore(key: string, command: string, fingerprint: string, receipt: WriteReceipt, meta?: Record<string, unknown>): void {
    this.idem.set(key, meta ? { command, fingerprint, receipt, meta } : { command, fingerprint, receipt });
  }

  /** 台账快照（D2-6 容量治理规划用） */
  idemEntries(): Record<string, IdemRecord> {
    return Object.fromEntries(this.idem);
  }

  /** 按键删除台账记录，返回实际删除条数（D2-6 GC 执行用） */
  idemDelete(keys: readonly string[]): number {
    let removed = 0;
    for (const k of keys) if (this.idem.delete(k)) removed += 1;
    return removed;
  }

  /**
   * 把一个幂等键替换为 erased-command 墓碑（D3a §4.2 接口；D3b 在真实擦除时调用）：
   * 删除正常台账记录（含正文指纹），只留命令类型 + 随机凭证；之后同键一律 idemLookup=erased。
   */
  /**
   * 将命令幂等记录替换为不可复活墓碑（D3a-4-3 hardening：崩溃重跑墓碑身份不漂移）。
   * - 同键同 command 墓碑已存在：返回原墓碑、不改动任何状态（already_erased，零写入）；
   * - 同键墓碑但 command 不同：ERR_IDEMPOTENCY_CONFLICT，绝不覆盖原墓碑；
   * - 正常台账存在但 command 不匹配：ERR_IDEMPOTENCY_CONFLICT，拒绝误标；
   * - 正常台账同 command：删除并写入新墓碑（erased）；
   * - 既无台账也无墓碑：ERR_NOT_FOUND，不凭空造墓碑。
   */
  idemMarkErased(key: string, command: string): IdemEraseResult {
    const existingTombstone = this.erasedIdem.get(key);
    if (existingTombstone) {
      if (existingTombstone.command !== command) {
        throw new StorageError(
          'ERR_IDEMPOTENCY_CONFLICT',
          `幂等键 ${key} 已存在命令 ${existingTombstone.command} 的擦除墓碑，不能以 ${command} 覆盖`,
        );
      }
      return { outcome: 'already_erased', tombstone: existingTombstone };
    }
    const rec = this.idem.get(key);
    if (!rec) {
      throw new StorageError('ERR_NOT_FOUND', `命令幂等键 ${key} 不存在台账记录，无法标记擦除`);
    }
    if (rec.command !== command) {
      throw new StorageError(
        'ERR_IDEMPOTENCY_CONFLICT',
        `幂等键 ${key} 属于命令 ${rec.command}，拒绝以 ${command} 误标擦除`,
      );
    }
    this.idem.delete(key);
    const tombstone: IdemTombstone = {
      command,
      tombstone_token: uuid(),
      erased_at: new Date().toISOString(),
    };
    this.erasedIdem.set(key, tombstone);
    return { outcome: 'erased', tombstone };
  }

  /** 墓碑快照（持久化到 meta；不含任何正文） */
  erasedEntries(): Record<string, IdemTombstone> {
    return Object.fromEntries(this.erasedIdem);
  }

  /**
   * 提交前快照（浏览器后端异常回滚用：写失败时把内存状态恢复到提交前，
   * 保证"generation 不推进、无半条提交"。文件后端靠事务 journal，不需要此路径。）
   */
  snapshotCommit(): {
    generation: number;
    nextEventSeq: number;
    idem: Map<string, IdemRecord>;
    erasedIdem: Map<string, IdemTombstone>;
  } {
    return {
      generation: this.generation,
      nextEventSeq: this.nextEventSeq,
      idem: new Map(this.idem),
      erasedIdem: new Map(this.erasedIdem),
    };
  }

  /** 恢复到快照（与 snapshotCommit 配对使用） */
  restoreCommit(s: {
    generation: number;
    nextEventSeq: number;
    idem: Map<string, IdemRecord>;
    erasedIdem?: Map<string, IdemTombstone>;
  }): void {
    this.generation = s.generation;
    this.nextEventSeq = s.nextEventSeq;
    this.idem = s.idem;
    if (s.erasedIdem) this.erasedIdem = s.erasedIdem;
  }

  /**
   * 深克隆一份工作 CommitState（D3a-2-hardening-2 P0-3：导入批次在克隆态上做
   * seq 分配/幂等判定，磁盘事务成功后才整体替换正式态；任何失败不动正式台账）。
   */
  clone(): CommitState {
    return new CommitState(this.scope, {
      generation: this.generation,
      eventCount: this.nextEventSeq,
      idem: Object.fromEntries(this.idem),
      idemErased: Object.fromEntries(this.erasedIdem),
    });
  }

  /** 构造成功回执 */
  receipt(seq: number, payload: unknown, changed: boolean, extra: Partial<WriteReceipt> = {}): WriteReceipt {
    return {
      ok: true,
      commit_id: uuid(),
      generation: this.generation,
      seq,
      checksum: checksumOf(payload),
      checksum_algorithm: CHECKSUM_ALGORITHM,
      canonicalization_version: CANONICALIZATION_VERSION,
      fast_fingerprint: fastFingerprint(payload),
      persisted_at: new Date().toISOString(),
      scope: this.scope,
      changed,
      ...extra,
    };
  }

  /** 用既有记录构造幂等命中回执（沿用第一次的 commit_id/generation/persisted_at） */
  idemHitReceipt(record: IdemRecord, seq: number): WriteReceipt {
    return {
      ...record.receipt,
      seq,
      changed: false,
      existing: true,
    };
  }

  toMeta(): {
    generation: number;
    nextEventSeq: number;
    idem: Record<string, IdemRecord>;
    idemErased: Record<string, IdemTombstone>;
  } {
    return {
      generation: this.generation,
      nextEventSeq: this.nextEventSeq,
      idem: Object.fromEntries(this.idem),
      idemErased: Object.fromEntries(this.erasedIdem),
    };
  }
}
