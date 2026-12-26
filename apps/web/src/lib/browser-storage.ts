// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage/IndexedDB），不具 hard-delete 资格。
// 复判裁决：Browser 持久化整组豁免，逐写点不接入 PersistenceGate。

/**
 * BrowserStorageAdapter — localStorage implementation of StorageAdapter.
 *
 * 存储键：
 *   gp:raw-materials  对象当前态
 *   gp:event-ledger   内联事件账本（D3a 激活前并行权威，仍带 payload；D3a-3 才只留信封）
 *   gp:view-cache / gp:reminder-state / gp:storage-meta
 *   gp:event-erasable D3a 三层单键合并：{ envelopes, links, bodies }（设计 §5.2 web 端允许单键）
 *   gp:proposals      ProposalRecord 候选当前态权威桶
 *   gp:tx-journal     写前日志 WAL（设计 §5.3）
 *
 * 崩溃原子（D3a-2 + hardening）：localStorage 单次 setItem 原子，但多键顺序写会在
 * 崩溃/杀进程时撕裂。所有**多键提交**先写 gp:tx-journal（单键原子、严格 Schema、
 * after 校验和），再逐键 full-value overwrite，最后清除 journal；构造时先收敛 journal
 * 再读业务键：
 *   - prepared → 严格校验通过后按 after 幂等重放收敛 → 立即清除；
 *   - journal 未通过严格校验/校验和不符 → fail-closed（ERR_STORAGE_CORRUPT），不删日志、
 *     不猜测覆盖业务键；只有显式重置协调器允许判废；
 *   - 写 journal 即失败（含配额）→ 业务键一个都没动，等价事务未开始；
 *   - **prepared 之后业务键阶段失败 → 当前实例立即进入 recovery_required（P0-1）：
 *     不再信任内存与磁盘是否一致，拒绝后续一切读写，只有重新构造（构造函数收敛 WAL
 *     并重新水合）才能恢复。绝不允许"磁盘可能已新、内存强制回旧后继续接收写入"。**
 * WAL 自身是敏感正文副本：恢复成功后立即清除、不导出不备份、纳入重置清单、
 * 单值/总量上限 + 配额预检；after 键必须来自 GP_TRANSACTIONAL_KEYS 白名单，
 * journal 自身永远不允许出现在 after 中。
 *
 * v2 数据格式：值包装为 { v: 2, data }；读取时兼容 v1 裸格式并做旧状态归一化。
 */
import { z } from 'zod';
import {
  type StorageAdapter,
  type ObjectQuery,
  type DomainCommitRequest,
  type DomainCommitResult,
  type ImportBatchRequest,
  type ImportBatchResult,
  type LedgerHead,
  normalizeLegacyObject,
  StorageError,
  CommitState,
  deepEqual,
  checksumOf,
  fingerprintDomainRequest,
  type WriteReceipt,
  type IdemRecord,
  type IdemTombstone,
  type IdemEraseResult,
  projectLegacyEvent,
  validateTripleConsistency,
  createImportAlignmentStub,
  envelopeContentEqual,
  classifyBodyTransition,
  MinimalEventEnvelopeSchema,
  ImportAlignmentStubSchema,
  isLinklessAuditEnvelope,
  ProposalRecordSchema,
  type EventTriple,
  type MinimalEventEnvelope,
  type EventLinkBody,
  type EventBody,
  type ImportAlignmentStub,
  type ProposalRecord,
  type ObjectHistoryRow,
  type SessionEventTriple,
  projectObjectHistoryRows,
  projectTriplesForSession,
  resolveLedgerMode,
  parseActivationJournalEvidence,
  isInlineWritableMode,
  inlineWriteBlockCode,
  businessWriteBlockCode,
  type LedgerMode,
  type LedgerModeResolution,
  type ActivationJournalPhase,
  type ActivationJournalEvidence,
} from '@growth-partner/kernel';
import type { AnyObject, LedgerEvent } from '@growth-partner/kernel';

const KEYS = {
  raw: 'gp:raw-materials',
  events: 'gp:event-ledger',
  views: 'gp:view-cache',
  reminders: 'gp:reminder-state',
  meta: 'gp:storage-meta',
  erasable: 'gp:event-erasable',
  proposals: 'gp:proposals',
  journal: 'gp:tx-journal',
  /** D3a-3 activation journal（D3a-3-4 才写入；本片只在构造期只读采集，不进业务键白名单） */
  activationJournal: 'gp:activation-journal',
} as const;

/** 全部 gp 业务持久键（重置协调器用） */
export const GP_BUSINESS_KEYS: readonly string[] = [
  KEYS.raw, KEYS.events, KEYS.views, KEYS.reminders, KEYS.meta,
  KEYS.erasable, KEYS.proposals,
];

/**
 * WAL after-image 允许写入的键白名单（P0-2）：只允许业务键，
 * **绝不包含 gp:tx-journal 自身**——业务 after-image 无权修改自己的恢复日志。
 */
const GP_TRANSACTIONAL_KEYS: readonly string[] = GP_BUSINESS_KEYS;

const DATA_VERSION = 2;
/**
 * 单次事务 after-image 总字符上限。完整 after-image 接近双倍占用，localStorage
 * 常见配额约 5MB；超限明确失败并保留旧状态，绝不降级为无 WAL 写入。
 */
const MAX_TXN_CHARS = 4_000_000;
/** 单个 after 值上限（防单键异常巨值） */
const MAX_VALUE_CHARS = 2_000_000;

type Wrapped<T> = { v: number; data: T };

interface ErasableLayer {
  /** 与内联事件/导入存根并集闭合（hardening-2：导入事件不进内联账本） */
  envelopes: MinimalEventEnvelope[];
  links: Record<string, EventLinkBody>;
  bodies: Record<string, EventBody>;
  /** v4 导入事件对齐存根（event_id -> stub；无语义关系、无正文） */
  stubs: Record<string, ImportAlignmentStub>;
}

interface WalJournal {
  state: 'prepared';
  tx_id: string;
  at: string;
  /** 键 → 最终完整 localStorage 字符串；null 表示该键删除 */
  after: Record<string, string | null>;
  /** checksumOf(after)，恢复时必须一致；这是完整性/意外损坏检测，不是真实性证明
   *  （能改 localStorage 的主体也能重算校验和；HMAC 真实性保护留待 D3b） */
  after_checksum: string;
}

/** WAL 严格 Schema（P0-2）：未知 state/字段、非白名单键、超长值一律 fail-closed */
const WalJournalValueSchema = z.string().max(MAX_VALUE_CHARS).nullable();
const WalJournalSchema = z
  .object({
    state: z.literal('prepared'),
    tx_id: z.string().uuid(),
    at: z.string().datetime(),
    after: z.record(z.string(), WalJournalValueSchema),
    after_checksum: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict()
  .superRefine((j, ctx) => {
    for (const k of Object.keys(j.after)) {
      if (!GP_TRANSACTIONAL_KEYS.includes(k)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `journal after 含非白名单键: ${k}` });
      }
    }
  });

interface StorageMeta {
  generation: number;
  nextEventSeq: number;
  nextObjectSeq: number;
  objectSeq: Record<string, number>;
  idem: Record<string, IdemRecord>;
  idemErased: Record<string, IdemTombstone>;
  dual_body_activation_generation: number | null;
  dual_body_activated_at: string | null;
  /** D3a-3-0 boundary hardening：完整激活元组（D3a-3-4 才写入；本片只读识别） */
  activation_id?: string | null;
  activated_at?: string | null;
  activation_generation_exclusive?: number | null;
  activation_event_seq_exclusive?: number | null;
  receipt_ref?: string | null;
  ledger_format_version?: 1 | 2 | null;
  /** D3a-3-0：稳态模式声明（D3a-3-4 才写入；本片只读识别） */
  ledger_mode?: LedgerMode | null;
}

/** 严格解析 journal 原文：Schema + 白名单 + 校验和任一不过即抛 ERR_STORAGE_CORRUPT，不删日志 */
function parseWalJournalOrThrow(raw: string, context: string): WalJournal {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new StorageError(
      'ERR_STORAGE_CORRUPT',
      `${context}：事务日志 JSON 损坏，拒绝在半态上继续（${e instanceof Error ? e.message : '未知错误'}）`,
    );
  }
  const result = WalJournalSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new StorageError(
      'ERR_STORAGE_CORRUPT',
      `${context}：事务日志未通过严格校验（${issue?.path.join('.')} ${issue?.message}），拒绝猜测覆盖业务键`,
    );
  }
  const expected = checksumOf(result.data.after);
  if (expected !== result.data.after_checksum) {
    throw new StorageError(
      'ERR_STORAGE_CORRUPT',
      `${context}：事务日志 after 完整性校验不符（意外损坏或被改动；该校验只做损坏检测、不是防篡改凭证），拒绝重放`,
    );
  }
  return result.data;
}

function readJson<T>(key: string, fallback: T, critical = false): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && 'v' in parsed && 'data' in parsed) {
      if (typeof parsed.v === 'number' && parsed.v > DATA_VERSION) {
        console.warn(`[storage] ${key} 版本 v${parsed.v} 高于当前 v${DATA_VERSION}——可能是降级打开，新字段将缺失`);
      }
      return parsed.data as T;
    }
    return parsed as T; // v1 裸格式
  } catch (e) {
    if (critical) {
      throw new StorageError(
        'ERR_STORAGE_CORRUPT',
        `本地数据损坏，无法读取: ${key}（${e instanceof Error ? e.message : '未知错误'}）。可从导出文件恢复。`,
      );
    }
    console.warn(`[storage] ${key} 无法解析（已按空处理，不影响关键数据）`);
    return fallback;
  }
}

/** 序列化为落盘包装字符串 */
function wrapValue<T>(value: T): string {
  const wrapped: Wrapped<T> = { v: DATA_VERSION, data: value };
  return JSON.stringify(wrapped);
}

function writeJson<T>(key: string, value: T): void {
  try {
    localStorage.setItem(key, wrapValue(value));
  } catch (e) {
    const name = (e as { name?: string })?.name;
    throw new StorageError(
      name === 'QuotaExceededError' ? 'ERR_PAYLOAD_TOO_LARGE' : 'ERR_WRITE_FAILED',
      `本地写入失败: ${key}（${e instanceof Error ? e.message : '未知错误'}）`,
    );
  }
}

function isQuotaError(e: unknown): boolean {
  return (e as { name?: string })?.name === 'QuotaExceededError'
    || (e as { code?: number })?.code === 22;
}

/**
 * 统一重置协调器（设计 §5.3 / C6）：重置业务键**之前**先收敛/判废 WAL，
 * 绝不能先删 journal（可能把半事务固化）。
 * - journal=prepared 且通过严格校验：先按 after 收敛到一致态；
 * - journal 损坏：显式重置场景允许判废（用户本就要清空），正常启动路径仍 fail-closed；
 * - 判废/重放都只触碰白名单业务键。
 */
export function convergeWalBeforeReset(): { replayed: boolean; discarded: boolean } {
  const raw = localStorage.getItem(KEYS.journal);
  let replayed = false;
  let discarded = false;
  if (raw) {
    try {
      const j = parseWalJournalOrThrow(raw, '重置前收敛 WAL');
      for (const [k, v] of Object.entries(j.after)) {
        if (v === null) localStorage.removeItem(k);
        else localStorage.setItem(k, v);
      }
      replayed = true;
    } catch {
      // 仅显式重置场景允许判废（不 apply 任何键）
      discarded = true;
    }
    localStorage.removeItem(KEYS.journal);
  }
  return { replayed, discarded };
}

function normalizeObj(obj: AnyObject): AnyObject {
  return normalizeLegacyObject(obj as unknown as Record<string, unknown>) as unknown as AnyObject;
}

export class BrowserStorageAdapter implements StorageAdapter {
  private objects: Map<string, AnyObject>;
  private objectSeq: Map<string, number>;
  private nextObjectSeq = 0;
  private events: LedgerEvent[];
  // D3a 三层（与文件后端语义对齐；web 端持久化为 gp:event-erasable 单键）
  private envelopes: MinimalEventEnvelope[] = [];
  private links = new Map<string, EventLinkBody>();
  private bodiesById = new Map<string, EventBody>();
  private bodyEventIndex = new Map<string, string>();
  /** D3a-2-hardening-2：v4 导入事件对齐存根（不进 getAllEvents） */
  private stubs = new Map<string, ImportAlignmentStub>();
  /**
   * final-invariant-fix P0-2：gp:event-erasable 是否已持久化。
   * 为 true 时 meta 缺失或 nextEventSeq 与信封闭合序号不一致一律 fail-closed，
   * 只有真正的旧内联库（erasable 键不存在）才允许从内联投影派生初始序号。
   */
  private dualPersisted = false;
  /** D3a-3-0 boundary hardening：加载期缓存的完整激活元组（本片永不写入非空值） */
  private metaActivation: {
    ledger_mode: LedgerMode | null;
    activation_generation: number | null;
    /** 旧字段 dual_body_activated_at，只进"存在激活声明"判断，绝不补齐新元组 */
    legacy_activated_at: string | null;
    /** 新元组 activated_at，只读取同名新字段，不回退旧字段（全有或全无） */
    activated_at: string | null;
    activation_id: string | null;
    activation_generation_exclusive: number | null;
    activation_event_seq_exclusive: number | null;
    receipt_ref: string | null;
    ledger_format_version: 1 | 2 | null;
  } = {
    ledger_mode: null,
    activation_generation: null,
    legacy_activated_at: null,
    activated_at: null,
    activation_id: null,
    activation_generation_exclusive: null,
    activation_event_seq_exclusive: null,
    receipt_ref: null,
    ledger_format_version: null,
  };
  /** 在线内联键 gp:event-ledger 在加载期是否真实存在（不硬编码 true） */
  private inlineOnline = false;
  /** 在线内联账本包裹层的格式副本（缺省 null；{v:2} 是包裹版本，不是它） */
  private headerFormatVersion: 1 | 2 | null = null;
  /**
   * D3a-3-0 第二轮加固 P0-2：在线三层权威清单头（gp:event-erasable 包裹层显式
   * ledger_format_version，D3a-3-4 才写入）。内联键退出后由它承担一致性副本职责；
   * {v:2} 包裹版本不是它，缺省 null。
   */
  private tripleHeaderFormatVersion: 1 | 2 | null = null;
  /** activation journal 加载期证据：null=不存在；malformed=存在但无法解析 */
  private activationJournal: { phase: ActivationJournalPhase; activation_id: string | null } | null = null;
  /** D3a-3-0：三层是否由旧内联账本在加载时回填（回填≠已持久化影子，识别为 inline_only） */
  private shadowBackfilled = false;
  private proposalRecords = new Map<string, ProposalRecord>();
  private idempotencyIndex = new Map<string, string>();
  private views: Map<string, unknown>;
  private reminders: Record<string, unknown>;
  private commit: CommitState;
  /**
   * P0-1：prepared journal 之后发生异常即置位。一旦置位，本实例内存与磁盘是否
   * 一致已不可知，拒绝后续所有读写；只有重新构造（构造函数收敛 WAL + 重新水合）清除。
   */
  private recoveryRequired = false;

  constructor() {
    // ① 先收敛 WAL，再读任何业务键（prepared 未收敛前禁止读到半态）
    this.recoverPendingWal();

    const rawMap = readJson<Record<string, AnyObject>>(KEYS.raw, {}, true);
    this.objects = new Map();
    this.objectSeq = new Map();
    let i = 0;
    for (const obj of Object.values(rawMap)) {
      const n = normalizeObj(obj);
      this.objects.set(n.id, n);
      this.objectSeq.set(n.id, i++);
    }

    // 在线内联键是否真实存在 + 包裹层格式副本（boundary hardening P0-1，不硬编码 true/null）
    this.inlineOnline = localStorage.getItem(KEYS.events) !== null;
    this.headerFormatVersion = this.readInlineHeaderFormat();
    this.tripleHeaderFormatVersion = this.readTripleHeaderFormat();
    this.events = readJson<LedgerEvent[]>(KEYS.events, [], true);
    for (const evt of this.events) {
      if (evt.idempotency_key) this.idempotencyIndex.set(evt.idempotency_key, evt.id);
    }

    // activation journal 只在构造期只读采集（本片永不创建/写入它）
    this.activationJournal = this.readActivationJournalEvidence();

    // meta 提前读取：三层闭合规则依赖"是否为完整 triple_authoritative 声明"
    const meta = readJson<StorageMeta | null>(KEYS.meta, null);
    this.metaActivation = {
      ledger_mode: meta?.ledger_mode ?? null,
      activation_generation: meta?.dual_body_activation_generation ?? null,
      // P0-2：旧时间字段与新元组字段分别保存；旧字段不得补齐新元组（全有或全无）
      legacy_activated_at: meta?.dual_body_activated_at ?? null,
      activated_at: meta?.activated_at ?? null,
      activation_id: meta?.activation_id ?? null,
      activation_generation_exclusive: meta?.activation_generation_exclusive ?? null,
      activation_event_seq_exclusive: meta?.activation_event_seq_exclusive ?? null,
      receipt_ref: meta?.receipt_ref ?? null,
      ledger_format_version: meta?.ledger_format_version ?? null,
    };
    const tripleClaim =
      meta?.ledger_mode === 'triple_authoritative' &&
      meta.ledger_format_version === 2 &&
      typeof meta.activation_id === 'string' && meta.activation_id.length > 0 &&
      typeof meta.activated_at === 'string' && meta.activated_at.length > 0 &&
      typeof meta.activation_generation_exclusive === 'number' &&
      typeof meta.activation_event_seq_exclusive === 'number' &&
      typeof meta.receipt_ref === 'string' && meta.receipt_ref.length > 0;

    this.loadDualBodyLayer(tripleClaim);

    this.views = new Map(Object.entries(readJson<Record<string, unknown>>(KEYS.views, {})));
    this.reminders = readJson<Record<string, unknown>>(KEYS.reminders, {});

    // final-invariant-fix P0-2：真正分配 seq 的是 CommitState，它必须与三层信封闭合
    // 序号一致；erasable 已持久化时 meta 缺失/错配一律 fail-closed，不按内联事件数回退。
    const envelopeHeadSeq = this.envelopes.reduce(
      (maxSeq, env) => (env.ledger_seq > maxSeq ? env.ledger_seq : maxSeq),
      -1,
    );
    const authoritativeNext = envelopeHeadSeq + 1;
    let initialEventSeq: number;
    if (this.dualPersisted) {
      if (!meta) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          'gp:event-erasable 已持久化但 gp:data:meta 缺失，拒绝按内联事件数回退账本序号（请清除或恢复后再用）',
        );
      }
      if (meta.nextEventSeq !== authoritativeNext) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          'meta.nextEventSeq=' + meta.nextEventSeq +
            ' 与三层信封闭合序号 ' + authoritativeNext +
            ' 不一致，拒绝以分叉序号继续分配',
        );
      }
      initialEventSeq = meta.nextEventSeq;
    } else {
      // 仅真正的旧内联库（无 erasable 键，信封由内联账本回填）允许派生
      initialEventSeq = meta?.nextEventSeq ?? authoritativeNext;
      if (meta && meta.nextEventSeq !== authoritativeNext) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          '旧内联库 meta.nextEventSeq=' + meta.nextEventSeq +
            ' 与内联投影序号 ' + authoritativeNext + ' 不一致，拒绝加载',
        );
      }
    }
    this.commit = new CommitState('localStorage', {
      generation: meta?.generation ?? 0,
      eventCount: initialEventSeq,
      idem: meta?.idem ?? {},
      idemErased: meta?.idemErased ?? {},
    });
    // 加载完成三方交叉核对：CommitState 分配器 == getLedgerHead() == 信封最大 seq+1
    if (this.commit.eventSeqHead.next_event_seq !== this.getLedgerHead().next_event_seq) {
      throw new StorageError('ERR_STORAGE_CORRUPT', '加载后账本头与 seq 分配器不一致，拒绝继续写入');
    }
    if (meta?.objectSeq) this.objectSeq = new Map(Object.entries(meta.objectSeq));
    this.nextObjectSeq = meta?.nextObjectSeq ?? this.objectSeq.size;
  }

  /** P0-1：recovery_required 期间拒绝一切读写（重新构造是唯一恢复路径） */
  private assertAlive(): void {
    if (this.recoveryRequired) {
      throw new StorageError(
        'ERR_STORAGE_RECOVERY_REQUIRED',
        '本地存储在事务 prepared 后中断，内存与磁盘一致性未知，已拒绝继续读写；请刷新页面（构造时会自动收敛 WAL 并重新水合）',
      );
    }
  }

  /**
   * 只读采集在线内联键包裹层的 ledger_format_version（boundary hardening P0-1）。
   * 注意：{v:2} 是包裹版本，不是 ledger 格式版本；后者是 D3a-3-4 才写入的可选字段。
   */
  private readInlineHeaderFormat(): 1 | 2 | null {
    const raw = localStorage.getItem(KEYS.events);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { ledger_format_version?: unknown };
      if (parsed.ledger_format_version === 1 || parsed.ledger_format_version === 2) {
        return parsed.ledger_format_version;
      }
      return null;
    } catch {
      return null; // 损坏由 readJson(critical) 路径处理，头部采集保持宽容
    }
  }

  /**
   * 只读采集三层权威清单头的 ledger_format_version（第二轮加固 P0-2）。
   * 只认 gp:event-erasable 包裹层（与 {v,data} 同层）的显式字面量 1|2；
   * v:2 包裹版本不是 ledger 格式版本，绝不采信。
   */
  private readTripleHeaderFormat(): 1 | 2 | null {
    const raw = localStorage.getItem(KEYS.erasable);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { ledger_format_version?: unknown };
      if (parsed.ledger_format_version === 1 || parsed.ledger_format_version === 2) {
        return parsed.ledger_format_version;
      }
      return null;
    } catch {
      return null; // 损坏由 readJson(critical) 路径处理，头部采集保持宽容
    }
  }

  /**
   * 只读采集 activation journal（D3a-3-4 才会写入；本片只识别不创建）。
   * 严格信封/内层 Schema 由 kernel 共用 parseActivationJournalEvidence 统一裁决：
   * 无信封、错误版本、未知外层/内层字段、非法 phase、空 ID、JSON 损坏全部 → malformed，
   * 绝不手工摘字段静默丢弃；只读，不删除或改写坏 journal。
   */
  private readActivationJournalEvidence(): ActivationJournalEvidence | null {
    const raw = localStorage.getItem(KEYS.activationJournal);
    if (!raw) return null;
    try {
      return parseActivationJournalEvidence(JSON.parse(raw) as unknown, 'web');
    } catch {
      return { phase: 'malformed', activation_id: null };
    }
  }

  // ── WAL（gp:tx-journal）──────────────────────────────────────────────

  /** 启动恢复：严格校验 → prepared 幂等重放 → 立即清 journal；校验失败 fail-closed 不删日志 */
  private recoverPendingWal(): void {
    const raw = localStorage.getItem(KEYS.journal);
    if (!raw) return;
    const journal = parseWalJournalOrThrow(raw, '启动恢复');
    for (const [k, v] of Object.entries(journal.after)) {
      if (v === null) localStorage.removeItem(k);
      else localStorage.setItem(k, v);
    }
    localStorage.removeItem(KEYS.journal);
  }

  /** prepared 之后业务键阶段失败：当前实例永久拒绝后续读写，等待重新构造收敛 */
  private enterRecoveryRequired(cause: unknown): never {
    this.recoveryRequired = true;
    throw new StorageError(
      'ERR_STORAGE_RECOVERY_REQUIRED',
      `多键提交在 prepared 之后中断，已保留 WAL 并锁定本实例（${cause instanceof Error ? cause.message : '未知错误'}）；刷新后自动收敛`,
    );
  }

  /**
   * 多键原子提交：先落 prepared journal（单键原子、严格 Schema、after 校验和），
   * 再逐键完整覆盖，最后清 journal。after 给出每个受影响键的最终完整字符串（null=删除）。
   */
  private transactionalWrite(after: Record<string, string | null>): void {
    for (const k of Object.keys(after)) {
      if (!GP_TRANSACTIONAL_KEYS.includes(k)) {
        throw new StorageError('ERR_STORAGE_CORRUPT', `拒绝写入非事务白名单键: ${k}`);
      }
    }
    const totalChars = Object.values(after).reduce((s, v) => s + (v?.length ?? 0), 0);
    if (totalChars > MAX_TXN_CHARS) {
      throw new StorageError(
        'ERR_PAYLOAD_TOO_LARGE',
        `事务体积 ${totalChars} 超过本地存储事务上限 ${MAX_TXN_CHARS}，已保留旧状态（不做无 WAL 降级写入）`,
      );
    }
    const journal: WalJournal = {
      state: 'prepared',
      tx_id: crypto.randomUUID(),
      at: new Date().toISOString(),
      after,
      after_checksum: checksumOf(after),
    };
    // journal 写入失败（含配额）发生在 prepared 之前：业务键一个都没动，实例仍可用
    try {
      localStorage.setItem(KEYS.journal, JSON.stringify(journal));
    } catch (e) {
      throw new StorageError(
        isQuotaError(e) ? 'ERR_PAYLOAD_TOO_LARGE' : 'ERR_WRITE_FAILED',
        `无法写入事务日志，业务数据保持原状（${e instanceof Error ? e.message : '未知错误'}）`,
      );
    }
    // 二次自检：落盘 journal 必须能被恢复路径以同一严格规则解析（防止写出无法收敛的日志）
    const persisted = localStorage.getItem(KEYS.journal);
    if (!persisted) this.enterRecoveryRequired(new Error('prepared journal 落盘后读回为空'));
    try {
      parseWalJournalOrThrow(persisted, '提交前自检');
    } catch (e) {
      this.enterRecoveryRequired(e);
    }
    try {
      for (const [k, v] of Object.entries(after)) {
        if (v === null) localStorage.removeItem(k);
        else localStorage.setItem(k, v);
      }
    } catch (e) {
      // prepared 之后中断：不在本实例收敛、不回滚内存，直接锁定，交由重新构造收敛
      this.enterRecoveryRequired(e);
    }
    localStorage.removeItem(KEYS.journal);
  }

  // ── D3a 三层装载（与 JsonFileStorage.loadDualBodyLayer 同语义）────────

  private ingestTriple(evt: LedgerEvent, seq: number): void {
    const triple = projectLegacyEvent(evt, { ledgerSeq: seq });
    this.envelopes.push(triple.envelope);
    if (triple.link) this.links.set(evt.id, triple.link);
    if (triple.body) {
      this.bodiesById.set(triple.body.body_id, triple.body);
      this.bodyEventIndex.set(evt.id, triple.body.body_id);
    }
  }

  private loadDualBodyLayer(tripleClaim = false): void {
    const erasableOnDisk = localStorage.getItem(KEYS.erasable) !== null;
    const proposalsOnDisk = localStorage.getItem(KEYS.proposals) !== null;
    this.dualPersisted = erasableOnDisk;

    if (!erasableOnDisk) {
      // 旧库回填：内联事件顺序即 seq；仅当确有内联事件被投影时才标记 backfilled
      if (this.events.length > 0) this.shadowBackfilled = true;
      this.events.forEach((evt, i) => this.ingestTriple(evt, i));
    } else {
      const layer = readJson<ErasableLayer | null>(KEYS.erasable, null, true);
      if (!layer || !Array.isArray(layer.envelopes) || !layer.links || !layer.bodies) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          'gp:event-erasable 结构不完整（envelopes/links/bodies 必须同生共死）',
        );
      }
      this.envelopes = layer.envelopes;
      // 旧层无 stubs 键视为空（向后兼容）；hardening-2 起新写入必带
      const stubRec = layer.stubs ?? {};
      // P1-1：加载即闭合校验——外层 key=内部 id、无孤儿、每事件至多一 body、信封 id 唯一
      const envIds = new Set(this.envelopes.map((e) => e.event_id));
      if (envIds.size !== this.envelopes.length) {
        throw new StorageError('ERR_STORAGE_CORRUPT', '三层信封存在重复 event_id');
      }
      for (const [outerKey, stub] of Object.entries(stubRec)) {
        if (outerKey !== stub.event_id) {
          throw new StorageError(
            'ERR_STORAGE_CORRUPT',
            `对齐存根外层键 ${outerKey} 与内部 event_id ${stub.event_id} 不一致`,
          );
        }
        this.stubs.set(stub.event_id, ImportAlignmentStubSchema.parse(stub));
      }
      for (const [outerKey, link] of Object.entries(layer.links)) {
        if (outerKey !== link.event_id) {
          throw new StorageError(
            'ERR_STORAGE_CORRUPT',
            `关联体外层键 ${outerKey} 与内部 event_id ${link.event_id} 不一致`,
          );
        }
        if (!envIds.has(link.event_id)) {
          throw new StorageError('ERR_STORAGE_CORRUPT', `存在孤儿关联体（无对应信封）: ${link.event_id}`);
        }
        this.links.set(link.event_id, link);
      }
      for (const [outerKey, body] of Object.entries(layer.bodies)) {
        if (outerKey !== body.body_id) {
          throw new StorageError(
            'ERR_STORAGE_CORRUPT',
            `内容体外层键 ${outerKey} 与内部 body_id ${body.body_id} 不一致`,
          );
        }
        if (!envIds.has(body.event_id)) {
          throw new StorageError('ERR_STORAGE_CORRUPT', `存在孤儿内容体（无对应信封）: ${body.body_id}`);
        }
        if (this.bodyEventIndex.has(body.event_id)) {
          throw new StorageError('ERR_STORAGE_CORRUPT', `同一事件存在多个内容体: ${body.event_id}`);
        }
        this.bodiesById.set(body.body_id, body);
        this.bodyEventIndex.set(body.event_id, body.body_id);
      }
      // hardening-2 对齐规则（与 JsonFileStorage 同语义）：
      // - 影子并行态：每条信封恰好对应"真实内联事件"或"v4 导入存根"之一；
      // - triple_authoritative 态：内联已退出在线命名空间，信封 = 关联体 ∪ 存根。
      const inlineIds = this.events.map((e) => e.id);
      const inlineIdSet = new Set(inlineIds);
      for (const sid of this.stubs.keys()) {
        if (inlineIdSet.has(sid)) {
          throw new StorageError(
            'ERR_STORAGE_CORRUPT',
            `事件 ${sid} 同时存在内联账本与导入对齐存根（来源必须唯一）`,
          );
        }
      }
      if (tripleClaim && inlineIds.length === 0) {
        // 权威态且内联确已退出：有关联信封 = 关联体 ∪ 存根；无关联信封（family=export 的
        // exported/imported 纯审计标记，has_link_body=false）单独计数，不能误判为损坏。
        const envByHasLink = new Map<string, boolean>();
        let linklessCount = 0;
        for (const env of this.envelopes) {
          const hasLink = env.has_link_body === true;
          envByHasLink.set(env.event_id, hasLink);
          if (!hasLink) {
            // hardening-5 P0-2：无关联信封只可能是 family=export 的 exported/imported 纯审计标记，
            // safe 类型/audit_metadata 必须匹配；给其他族伪造 has_link_body=false 一律损坏拒绝。
            if (!isLinklessAuditEnvelope(env)) {
              throw new StorageError(
                'ERR_STORAGE_CORRUPT',
                `无关联信封 ${env.event_id} 只允许 family=export 的 exported/imported 纯审计标记`,
              );
            }
            linklessCount += 1;
            if (this.links.has(env.event_id) || this.stubs.has(env.event_id)) {
              throw new StorageError(
                'ERR_STORAGE_CORRUPT',
                `无关联信封 ${env.event_id} 不应携带关联体或存根（family=export 纯审计标记）`,
              );
            }
          }
        }
        const linkedEnvelopes = envIds.size - linklessCount;
        if (linkedEnvelopes !== this.links.size + this.stubs.size) {
          throw new StorageError(
            'ERR_STORAGE_CORRUPT',
            `三层权威态有关联信封数 ${linkedEnvelopes} ≠ 关联体 ${this.links.size} + 存根 ${this.stubs.size}（另无关联信封 ${linklessCount}）`,
          );
        }
        for (const id of envIds) {
          if (envByHasLink.get(id) && !this.links.has(id) && !this.stubs.has(id)) {
            throw new StorageError('ERR_STORAGE_CORRUPT', `三层权威态信封 ${id} 既无关联体也无存根`);
          }
        }
      } else {
        // 影子并行态（或权威声明但内联尚未退出的 convergeable 中间态——合法性留给 recognize 判）
        if (envIds.size !== inlineIds.length + this.stubs.size) {
          throw new StorageError(
            'ERR_STORAGE_CORRUPT',
            `三层信封数 ${envIds.size} ≠ 内联事件 ${inlineIds.length} + 导入存根 ${this.stubs.size}（并集必须恰好闭合）`,
          );
        }
        for (const iid of inlineIds) {
          if (!envIds.has(iid)) throw new StorageError('ERR_STORAGE_CORRUPT', `内联事件 ${iid} 缺少三层信封`);
        }
        for (const sid of this.stubs.keys()) {
          if (!envIds.has(sid)) throw new StorageError('ERR_STORAGE_CORRUPT', `导入存根 ${sid} 缺少三层信封`);
        }
      }
      const sortedEnvs = [...this.envelopes].sort((a, b) => a.ledger_seq - b.ledger_seq);
      sortedEnvs.forEach((env, idx) => {
        if (env.ledger_seq !== idx) {
          throw new StorageError('ERR_STORAGE_CORRUPT', `信封 ledger_seq 不连续：第 ${idx} 位为 ${env.ledger_seq}`);
        }
      });
      if (!(tripleClaim && inlineIds.length === 0)) {
        const inlineInEnvOrder = sortedEnvs
          .filter((e) => inlineIdSet.has(e.event_id))
          .map((e) => e.event_id);
        if (inlineInEnvOrder.length !== inlineIds.length ||
            inlineInEnvOrder.some((id, i) => id !== inlineIds[i])) {
          throw new StorageError(
            'ERR_STORAGE_CORRUPT',
            '内联事件在三层信封中的相对顺序与账本顺序不一致',
          );
        }
      }
      sortedEnvs.forEach((env) => {
        const stub = this.stubs.get(env.event_id);
        if (stub && stub.ledger_seq !== env.ledger_seq) {
          throw new StorageError('ERR_STORAGE_CORRUPT', `导入存根 ${env.event_id} 的 seq 与信封不一致`);
        }
        validateTripleConsistency({
          envelope: env as unknown as Record<string, unknown>,
          link: this.links.get(env.event_id) ?? null,
          body: (this.bodyEventIndex.get(env.event_id)
            ? this.bodiesById.get(this.bodyEventIndex.get(env.event_id)!)
            : null) ?? null,
        });
      });
    }

    if (proposalsOnDisk) {
      const rec = readJson<Record<string, ProposalRecord>>(KEYS.proposals, {}, true);
      for (const record of Object.values(rec)) {
        this.proposalRecords.set(record.id, ProposalRecordSchema.parse(record));
      }
    }
  }

  private erasableLayer(): ErasableLayer {
    return {
      envelopes: this.envelopes,
      links: Object.fromEntries(this.links),
      bodies: Object.fromEntries(this.bodiesById),
      stubs: Object.fromEntries(this.stubs),
    };
  }

  /** C2 兜底指纹：三层投影（关联 + 内容体），与文件端 projectedFingerprint 同口径 */
  private projectedFingerprint(event: LedgerEvent): string {
    const triple = projectLegacyEvent(event, { ledgerSeq: 0 });
    return checksumOf({
      link: triple.link
        ? { ...triple.link, event_id: null, redacted_at: null, link_status: null }
        : null,
      body: triple.body?.payload ?? null,
    });
  }

  private assembleTriple(envelope: MinimalEventEnvelope): EventTriple {
    const link = this.links.get(envelope.event_id) ?? null;
    const bodyId = this.bodyEventIndex.get(envelope.event_id);
    const body = bodyId ? (this.bodiesById.get(bodyId) ?? null) : null;
    return { envelope, link, body } as EventTriple;
  }

  // ── 序列化与多键提交 ─────────────────────────────────────────────────

  private metaValue(): StorageMeta {
    const m = this.commit.toMeta();
    // D3a-3-2 P0：普通业务写不得把已存在的激活元组/模式声明清空回 null；原样透传
    // 加载期读到的 metaActivation（当前阶段恒 null，输出与之前一致；激活后普通写不抹代）。
    const a = this.metaActivation;
    return {
      generation: m.generation,
      nextEventSeq: m.nextEventSeq,
      nextObjectSeq: this.nextObjectSeq,
      objectSeq: Object.fromEntries(this.objectSeq),
      idem: m.idem,
      idemErased: m.idemErased,
      dual_body_activation_generation: a.activation_generation,
      dual_body_activated_at: a.legacy_activated_at,
      activation_id: a.activation_id,
      activated_at: a.activated_at,
      activation_generation_exclusive: a.activation_generation_exclusive,
      activation_event_seq_exclusive: a.activation_event_seq_exclusive,
      receipt_ref: a.receipt_ref,
      ledger_format_version: a.ledger_format_version,
      ledger_mode: a.ledger_mode,
    };
  }

  /** 按脏桶组装最终字符串并走一次 WAL 事务 */
  private commitBuckets(buckets: Array<
    'objects' | 'events' | 'view' | 'reminder' | 'meta' | 'erasable' | 'proposals'
  >): void {
    // D3a-3-2 P0：非 inline 稳态绝不写在线 gp:event-ledger（防止重建内联桶）
    if (buckets.includes('events') && !isInlineWritableMode(this.currentLedgerMode())) {
      const mode = this.currentLedgerMode();
      throw new StorageError(
        'ERR_LEDGER_STATE',
        `当前 ledger_mode=${mode} 禁止写在线 gp:event-ledger（ERR_INLINE_LEDGER_RETIRED）`,
      );
    }
    const after: Record<string, string | null> = {};
    for (const b of buckets) {
      if (b === 'objects') after[KEYS.raw] = wrapValue(Object.fromEntries(this.objects));
      else if (b === 'events') after[KEYS.events] = wrapValue(this.events);
      else if (b === 'view') after[KEYS.views] = wrapValue(Object.fromEntries(this.views));
      else if (b === 'reminder') after[KEYS.reminders] = wrapValue(this.reminders);
      else if (b === 'meta') after[KEYS.meta] = wrapValue(this.metaValue());
      else if (b === 'erasable') after[KEYS.erasable] = wrapValue(this.erasableLayer());
      else if (b === 'proposals') after[KEYS.proposals] = wrapValue(Object.fromEntries(this.proposalRecords));
    }
    this.transactionalWrite(after);
    // boundary hardening P0-2：WAL 事务成功后同步持久化证据（修复 shadowBackfilled 黏滞）：
    // erasable 一旦真实落盘，当前实例立即按已持久化影子识别，无需刷新重建。
    if (buckets.includes('erasable')) {
      const hasTriples = this.envelopes.length > 0 || this.links.size > 0
        || this.bodiesById.size > 0 || this.stubs.size > 0;
      if (hasTriples) {
        this.dualPersisted = true;
        this.shadowBackfilled = false;
      }
    }
    if (buckets.includes('events') && this.events.length > 0) {
      this.inlineOnline = true;
    }
  }

  private objectsBySeq(): AnyObject[] {
    return Array.from(this.objects.values()).sort(
      (a, b) => (this.objectSeq.get(a.id) ?? 0) - (this.objectSeq.get(b.id) ?? 0),
    );
  }

  // ── raw_materials ──

  insertObject(obj: AnyObject): WriteReceipt {
    this.assertAlive();
    this.assertBusinessWritable();
    const existing = this.objects.get(obj.id);
    if (existing) {
      if (deepEqual(existing, obj)) {
        return this.commit.receipt(this.objectSeq.get(obj.id) ?? 0, obj, false, { existing: true });
      }
      throw new StorageError('ERR_ID_CONFLICT', `同 id 内容冲突，拒绝静默覆盖: ${obj.id}`);
    }
    this.objects.set(obj.id, obj);
    const seq = this.nextObjectSeq++;
    this.objectSeq.set(obj.id, seq);
    this.commit.advance();
    this.commitBuckets(['objects', 'meta']);
    this.invalidateViewCache();
    return this.commit.receipt(seq, obj, true);
  }

  getObject(id: string): AnyObject | null {
    this.assertAlive();
    return this.objects.get(id) ?? null;
  }

  queryObjects(query: ObjectQuery = {}): AnyObject[] {
    this.assertAlive();
    let results = this.objectsBySeq();
    if (query.type) results = results.filter((o) => o.type === query.type);
    if (query.status) results = results.filter((o) => o.status === query.status);
    if (query.source) results = results.filter((o) => o.source === query.source);
    if (query.tags) results = results.filter((o) => query.tags!.every((t) => o.tags?.includes(t)));
    if (query.offset) results = results.slice(query.offset);
    if (query.limit) results = results.slice(0, query.limit);
    return results;
  }

  updateObject(id: string, obj: AnyObject): WriteReceipt {
    this.assertAlive();
    this.assertBusinessWritable();
    const existing = this.objects.get(id);
    if (!existing) throw new StorageError('ERR_NOT_FOUND', `更新目标不存在: ${id}`);
    const seq = this.objectSeq.get(id) ?? 0;
    if (deepEqual(existing, obj)) {
      return this.commit.receipt(seq, obj, false);
    }
    this.objects.set(id, obj);
    this.commit.advance();
    this.commitBuckets(['objects', 'meta']);
    this.invalidateViewCache();
    return this.commit.receipt(seq, obj, true);
  }

  deleteObjectPermanent(id: string): WriteReceipt {
    this.assertAlive();
    this.assertBusinessWritable();
    if (!this.objects.has(id)) {
      return this.commit.receipt(0, { id }, false, { alreadyAbsent: true });
    }
    this.objects.delete(id);
    this.objectSeq.delete(id);
    this.commit.advance();
    this.commitBuckets(['objects', 'meta']);
    this.invalidateViewCache();
    return this.commit.receipt(0, { id }, true);
  }

  getAllObjects(): AnyObject[] {
    this.assertAlive();
    return this.objectsBySeq();
  }

  // ── event_ledger (append-only) + D3a 三层 ──

  appendEvent(
    event: LedgerEvent,
    idem?: { command: string; fingerprint: string },
    proposalRecords?: ProposalRecord[],
  ): WriteReceipt {
    this.assertAlive();
    this.assertInlineWritable(); // D3a-3-2：旧内联写入模式门控
    const sameId = this.events.find((e) => e.id === event.id);
    if (sameId) {
      if (deepEqual(sameId, event)) {
        return this.commit.receipt(this.events.indexOf(sameId), event, false, { existing: true });
      }
      throw new StorageError('ERR_ID_CONFLICT', `同事件 id 内容冲突，拒绝改写: ${event.id}`);
    }
    const parsedRecords = (proposalRecords ?? []).map((r) => ProposalRecordSchema.parse(r));
    if (event.idempotency_key) {
      const key = event.idempotency_key;
      const idemCommand = idem?.command ?? event.event_type;
      const fp = idem?.fingerprint ?? this.projectedFingerprint(event);
      const lookup = this.commit.idemLookup(key, idemCommand, fp);
      if (lookup.status === 'erased') {
        throw new StorageError(
          'ERR_CONTENT_ERASED',
          '该命令对应内容已被擦除，拒绝重放复活（erased-command 墓碑）',
        );
      }
      if (lookup.status === 'conflict') {
        throw new StorageError(
          'ERR_IDEMPOTENCY_CONFLICT',
          `幂等键 ${key} 已用于不同的命令或内容，拒绝静默复用`,
        );
      }
      if (lookup.status === 'hit') {
        const existingId = this.idempotencyIndex.get(key);
        const idx = this.events.findIndex((e) => e.id === existingId);
        return this.commit.idemHitReceipt(lookup.record, idx >= 0 ? idx : lookup.record.receipt.seq);
      }
      this.idempotencyIndex.set(key, event.id);
      const seq0 = this.commit.allocEventSeq();
      this.events.push(event);
      this.ingestTriple(event, seq0);
      for (const rec of parsedRecords) this.proposalRecords.set(rec.id, rec);
      this.commit.advance();
      const receipt = this.commit.receipt(seq0, event, true);
      this.commit.idemStore(key, idemCommand, fp, receipt);
      this.commitBuckets([
        'events', 'meta', 'erasable',
        ...(parsedRecords.length ? (['proposals'] as const) : []),
      ]);
      return receipt;
    }
    const seq = this.commit.allocEventSeq();
    this.events.push(event);
    this.ingestTriple(event, seq);
    for (const rec of parsedRecords) this.proposalRecords.set(rec.id, rec);
    this.commit.advance();
    this.commitBuckets([
      'events', 'meta', 'erasable',
      ...(parsedRecords.length ? (['proposals'] as const) : []),
    ]);
    return this.commit.receipt(seq, event, true);
  }

  getEventsByObject(objectId: string): LedgerEvent[] {
    this.assertAlive();
    return this.events.filter((e) => e.object_id === objectId);
  }

  getAllEvents(): LedgerEvent[] {
    this.assertAlive();
    return [...this.events];
  }

  getEventByIdempotencyKey(key: string): LedgerEvent | null {
    this.assertAlive();
    const id = this.idempotencyIndex.get(key);
    return id ? (this.events.find((e) => e.id === id) ?? null) : null;
  }

  // ── D3a 三层/候选/墓碑读取端口（与文件/内存后端同语义）──

  getEventTriples(): EventTriple[] {
    this.assertAlive();
    return this.envelopes.map((env) => this.assembleTriple(env));
  }

  getEventTriplesByObject(objectId: string): EventTriple[] {
    this.assertAlive();
    const out: EventTriple[] = [];
    for (const env of this.envelopes) {
      const link = this.links.get(env.event_id);
      if (!link || link.link_status !== 'present') continue;
      if ((link as { object_id?: string }).object_id === objectId) out.push(this.assembleTriple(env));
    }
    return out;
  }

  /** D3a-3-2 hardening-3：会话裁剪读模型（纯 Web，语义对齐文件/内存后端） */
  getSessionEventViews(): SessionEventTriple[] {
    this.assertAlive();
    return projectTriplesForSession(this.getEventTriples());
  }

  getSessionEventViewsByObject(objectId: string): SessionEventTriple[] {
    this.assertAlive();
    return projectTriplesForSession(this.getEventTriplesByObject(objectId));
  }

  /** D3a-3-2 hardening-2 P0-1：按对象限域的历史展示投影（纯 Web 本地完整三层 → 展示行） */
  getObjectHistoryView(objectId: string): ObjectHistoryRow[] {
    this.assertAlive();
    return projectObjectHistoryRows(this.getEventTriplesByObject(objectId), objectId);
  }

  getProposalRecords(): ProposalRecord[] {
    this.assertAlive();
    return Array.from(this.proposalRecords.values());
  }

  getProposalRecord(id: string): ProposalRecord | null {
    this.assertAlive();
    return this.proposalRecords.get(id) ?? null;
  }

  markCommandErased(idempotencyKey: string, command: string): IdemEraseResult {
    this.assertAlive();
    this.assertBusinessWritable();
    // D3a-4-3 hardening P0：先改内存再写 WAL。journal 写入本身失败（prepared 之前）时
    // 实例仍可用，必须把 CommitState 与幂等索引回滚到提交前，避免"磁盘仍旧、内存已擦"；
    // prepared 之后业务键中断则进入 recovery_required，实例锁死、不回滚（磁盘可能已收敛）。
    const commitSnap = this.commit.snapshotCommit();
    const idemSnap = new Map(this.idempotencyIndex);
    try {
      const result = this.commit.idemMarkErased(idempotencyKey, command);
      this.idempotencyIndex.delete(idempotencyKey);
      if (result.outcome === 'already_erased') {
        // 幂等重放：零写入，恢复快照（理论上无变更，恢复仅为严格保持"零副作用"）
        this.commit.restoreCommit(commitSnap);
        this.idempotencyIndex = idemSnap;
        return result;
      }
      this.commitBuckets(['meta']);
      return result;
    } catch (e) {
      if (this.recoveryRequired) throw e;
      this.idempotencyIndex = idemSnap;
      this.commit.restoreCommit(commitSnap);
      throw e;
    }
  }

  // ── view_cache（单键写自身原子，无需 WAL）──

  setViewCache(key: string, value: unknown): void {
    this.assertAlive();
    this.views.set(key, value);
    writeJson(KEYS.views, Object.fromEntries(this.views));
  }

  getViewCache<T = unknown>(key: string): T | null {
    this.assertAlive();
    return (this.views.get(key) as T) ?? null;
  }

  invalidateViewCache(key?: string): void {
    this.assertAlive();
    if (key) this.views.delete(key);
    else this.views.clear();
    writeJson(KEYS.views, Object.fromEntries(this.views));
  }

  // ── reminder_state（治理层；reminder+meta 两键走 WAL）──

  getReminderState(): Record<string, unknown> {
    this.assertAlive();
    return { ...this.reminders };
  }

  setReminderState(state: Record<string, unknown>): void {
    this.assertAlive();
    this.assertBusinessWritable();
    this.reminders = { ...state };
    this.commit.advance();
    this.commitBuckets(['reminder', 'meta']);
  }

  // ── 领域命令：对象+事件+三层+候选+meta 同一 WAL 事务提交 ──

  commitDomain(req: DomainCommitRequest): DomainCommitResult {
    this.assertAlive();
    this.assertInlineWritable(); // D3a-3-2：旧内联写入模式门控
    this.assertBusinessWritable(); // hardening P0-4：冻结态业务写门控
    if (typeof req.baseGeneration === 'number' && req.baseGeneration !== this.commit.generation) {
      throw new StorageError(
        'ERR_VERSION_CONFLICT',
        `generation 冲突：基线 ${req.baseGeneration}，当前 ${this.commit.generation}`,
      );
    }
    const key = req.idempotencyKey;
    // P0-6：lookup 与 store 复用同一 canonical 指纹（提交前算一次）
    const fp = req.fingerprint ?? fingerprintDomainRequest(req);
    if (key) {
      const lookup = this.commit.idemLookup(key, req.command, fp);
      if (lookup.status === 'erased') {
        throw new StorageError(
          'ERR_CONTENT_ERASED',
          '该命令对应内容已被擦除，拒绝重放复活（erased-command 墓碑）',
        );
      }
      if (lookup.status === 'conflict') {
        throw new StorageError('ERR_IDEMPOTENCY_CONFLICT', `幂等键 ${key} 已用于不同的命令或内容`);
      }
      if (lookup.status === 'hit') {
        const existEvtId = this.idempotencyIndex.get(key);
        const seq = existEvtId ? this.events.findIndex((e) => e.id === existEvtId) : lookup.record.receipt.seq;
        return { receipt: this.commit.idemHitReceipt(lookup.record, seq >= 0 ? seq : lookup.record.receipt.seq), objects: [], events: [] };
      }
    }

    // 提交前内存快照：WAL 保证磁盘键级收敛，内存侧业务异常仍整体回滚
    const objSnap = new Map(this.objects);
    const seqSnap = new Map(this.objectSeq);
    const nextObjSeqSnap = this.nextObjectSeq;
    const evtSnap = [...this.events];
    const envSnap = [...this.envelopes];
    const linkSnap = new Map(this.links);
    const bodySnap = new Map(this.bodiesById);
    const bodyIdxSnap = new Map(this.bodyEventIndex);
    const propSnap = new Map(this.proposalRecords);
    const idemSnap = new Map(this.idempotencyIndex);
    const commitSnap = this.commit.snapshotCommit();

    try {
      const outObjects: AnyObject[] = [];
      for (const obj of req.upsertObjects ?? []) {
        const existing = this.objects.get(obj.id);
        if (existing) {
          if (!deepEqual(existing, obj)) throw new StorageError('ERR_ID_CONFLICT', '同 id 内容冲突: ' + obj.id);
          continue;
        }
        this.objects.set(obj.id, obj);
        this.objectSeq.set(obj.id, this.nextObjectSeq++);
        outObjects.push(obj);
      }

      const updatedObjects: AnyObject[] = [];
      let updatedAny = false;
      for (const obj of req.updateObjects ?? []) {
        const existing = this.objects.get(obj.id);
        if (!existing || !this.objectSeq.has(obj.id)) {
          throw new StorageError('ERR_NOT_FOUND', '更新目标不存在: ' + obj.id);
        }
        if (deepEqual(existing, obj)) {
          updatedObjects.push(existing);
          continue;
        }
        this.objects.set(obj.id, obj);
        updatedObjects.push(obj);
        updatedAny = true;
      }

      const outEvents: LedgerEvent[] = [];
      const seqOf = new Map<LedgerEvent, number>();
      // hardening-2 P1：事件幂等键只能映射到唯一事件；不同事件复用既有键拒绝，不静默覆盖。
      const claimEventIdemKey = (idemKey: string | null | undefined, evtId: string): void => {
        if (!idemKey) return;
        const mapped = this.idempotencyIndex.get(idemKey);
        if (mapped != null && mapped !== evtId) {
          throw new StorageError(
            'ERR_IDEMPOTENCY_CONFLICT',
            `事件幂等键 ${idemKey} 已映射到另一条事件 ${mapped}，拒绝被 ${evtId} 静默覆盖`,
          );
        }
        this.idempotencyIndex.set(idemKey, evtId);
      };
      for (const evt of req.appendEvents ?? []) {
        if (this.events.some((e) => e.id === evt.id)) throw new StorageError('ERR_ID_CONFLICT', '事件 id 已存在: ' + evt.id);
        const seq = this.commit.allocEventSeq();
        seqOf.set(evt, seq);
        this.events.push(evt);
        this.ingestTriple(evt, seq);
        claimEventIdemKey(evt.idempotency_key, evt.id);
        outEvents.push(evt);
      }

      let proposalChanged = false;
      for (const rec of req.proposalRecords ?? []) {
        const parsed = ProposalRecordSchema.parse(rec);
        this.proposalRecords.set(parsed.id, parsed);
        proposalChanged = true;
      }

      if (outObjects.length === 0 && outEvents.length === 0 && !updatedAny && !proposalChanged) {
        const seq = updatedObjects.length ? (this.objectSeq.get(updatedObjects[updatedObjects.length - 1].id) ?? 0) : 0;
        const receipt = this.commit.receipt(seq, { objects: updatedObjects, events: [] }, false);
        // P0-6：无变化命令携带幂等键时仍登记台账并随 meta 落盘，重放（含刷新后）命中同一回执
        if (key) {
          this.commit.idemStore(key, req.command, fp, receipt);
          this.commitBuckets(['meta']);
        }
        return { receipt, objects: [], events: [], updatedObjects };
      }

      this.commit.advance();
      const lastSeq = outEvents.length
        ? (seqOf.get(outEvents[outEvents.length - 1]) ?? this.events.length - 1)
        : outObjects.length
          ? (this.objectSeq.get(outObjects[outObjects.length - 1].id) ?? 0)
          : updatedObjects.length
            ? (this.objectSeq.get(updatedObjects[updatedObjects.length - 1].id) ?? 0)
            : 0;
      const receiptPayload = { objects: [...outObjects, ...updatedObjects], events: outEvents };
      let receipt = this.commit.receipt(lastSeq, receiptPayload, true);
      if (key) {
        this.commit.idemStore(key, req.command, fp, receipt);
      }

      const dirty: Array<'objects' | 'events' | 'meta' | 'erasable' | 'proposals'> = ['objects', 'events', 'meta'];
      if (outEvents.length) dirty.push('erasable');
      if (proposalChanged) dirty.push('proposals');
      this.commitBuckets(dirty);
      receipt = { ...receipt };
      return { receipt, objects: outObjects, events: outEvents, updatedObjects };
    } catch (e) {
      // P0-1：prepared 之后中断（recovery_required）时内存不得回旧——磁盘可能已收敛为新态，
      // 回滚再继续写才是分叉源；锁定状态原样上抛，交由重新构造水合。
      if (this.recoveryRequired) throw e;
      // 其余业务异常：内存整体回滚到提交前（journal 未写=全旧）
      this.objects = objSnap;
      this.objectSeq = seqSnap;
      this.nextObjectSeq = nextObjSeqSnap;
      this.events = evtSnap;
      this.envelopes = envSnap;
      this.links = linkSnap;
      this.bodiesById = bodySnap;
      this.bodyEventIndex = bodyIdxSnap;
      this.proposalRecords = propSnap;
      this.idempotencyIndex = idemSnap;
      this.commit.restoreCommit(commitSnap);
      throw e instanceof StorageError
        ? e
        : new StorageError('ERR_WRITE_FAILED', '本地存储提交失败，已回滚内存: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  // ── D3a-2-hardening-2：单次原子导入批次（一次 WAL；导入事件不进内联账本） ──

  commitImportBatch(req: ImportBatchRequest): ImportBatchResult {
    this.assertAlive();
    this.assertBusinessWritable(); // hardening P0-4：冻结态拒绝导入
    const snap = {
      objects: new Map(this.objects),
      objectSeq: new Map(this.objectSeq),
      nextObjectSeq: this.nextObjectSeq,
      events: [...this.events],
      envelopes: [...this.envelopes],
      links: new Map(this.links),
      bodiesById: new Map(this.bodiesById),
      bodyEventIndex: new Map(this.bodyEventIndex),
      stubs: new Map(this.stubs),
      proposalRecords: new Map(this.proposalRecords),
      commit: this.commit.snapshotCommit(),
    };
    try {
      let objectsInserted = 0;
      for (const obj of req.objects) {
        const existing = this.objects.get(obj.id);
        if (existing) {
          if (!deepEqual(existing, obj)) {
            throw new StorageError('ERR_ID_CONFLICT', '导入对象与既有内容冲突，拒绝整批: ' + obj.id);
          }
          continue;
        }
        this.objects.set(obj.id, obj);
        this.objectSeq.set(obj.id, this.nextObjectSeq++);
        objectsInserted += 1;
      }

      let eventsAppended = 0;
      let bodiesRestored = 0;
      // P0-4：按来源 seq 稳定排序后依次分配目标 seq；源 seq 只进 stub.source_ledger_seq
      const ordered = [...req.triples].sort(
        (a, b) => a.envelope.ledger_seq - b.envelope.ledger_seq,
      );
      for (const incoming of ordered) {
        const eid = incoming.envelope.event_id;
        const sourceSeq = incoming.envelope.ledger_seq;
        const inlineDup = this.events.find((e) => e.id === eid);
        const existingEnv = this.envelopes.find((e) => e.event_id === eid);
        const existingStub = this.stubs.get(eid);
        if (inlineDup || existingEnv || existingStub) {
          // 内联事件 id 不允许被导入批次占用（即便内容相同也不走导入对齐）
          if (inlineDup || !existingEnv) {
            throw new StorageError('ERR_ID_CONFLICT', '导入事件 id 已被内联账本占用但三层不一致，拒绝整批: ' + eid);
          }
          const existingLink = this.links.get(eid) ?? null;
          const existingBodyId = this.bodyEventIndex.get(eid);
          const existingBody = existingBodyId ? (this.bodiesById.get(existingBodyId) ?? null) : null;
          // boundary-closeout P0-2：同 id 走三态转换状态机（幂等/补全/拒绝复活/真冲突）
          const transition = classifyBodyTransition({
            existingBody,
            incomingBody: incoming.body,
            envelopeEqual: envelopeContentEqual(existingEnv, incoming.envelope),
            linkEqual: deepEqual(existingLink, incoming.link),
          });
          switch (transition.kind) {
            case 'idempotent':
            case 'skip_downgrade':
              continue; // 完全一致幂等跳过；本地 present 不被 portable 降级
            case 'restore': {
              // omitted→present：同一批次内原子替换占位体；信封/存根/关联体不动
              if (!incoming.body || incoming.body.body_status !== 'present') {
                throw new StorageError('ERR_STORAGE_CORRUPT', '内容补全要求 incoming 为 present 内容体: ' + eid);
              }
              if (existingBodyId) this.bodiesById.delete(existingBodyId);
              this.bodiesById.set(incoming.body.body_id, incoming.body);
              this.bodyEventIndex.set(eid, incoming.body.body_id);
              bodiesRestored += 1;
              continue;
            }
            case 'reject_redacted_revival':
              throw new StorageError('ERR_CONTENT_ERASED', '内容体已擦除（redacted），禁止通过导入复活: ' + eid);
            case 'reject_redaction_by_import':
              throw new StorageError('ERR_ID_CONFLICT', '导入路径不执行擦除（present/omitted→redacted 留给 D3b）: ' + eid);
            case 'conflict':
            default:
              throw new StorageError('ERR_ID_CONFLICT', '导入事件 id 已存在但三层内容不一致，拒绝整批: ' + eid + '（' + transition.reason + '）');
          }
        }
        const seq = this.commit.allocEventSeq();
        const envelope = MinimalEventEnvelopeSchema.parse({ ...incoming.envelope, ledger_seq: seq });
        // Web 永不进入 triple_authoritative：影子闭合为「信封=内联∪存根」，
        // 每条导入事件（含无关联审计标记）都登记无语义对齐存根。
        this.stubs.set(eid, createImportAlignmentStub(envelope, sourceSeq));
        this.envelopes.push(envelope);
        if (incoming.link) this.links.set(eid, incoming.link);
        if (incoming.body) {
          if (this.bodyEventIndex.has(eid)) {
            throw new StorageError('ERR_STORAGE_CORRUPT', '导入批次内同一事件出现两个内容体: ' + eid);
          }
          this.bodiesById.set(incoming.body.body_id, incoming.body);
          this.bodyEventIndex.set(eid, incoming.body.body_id);
        }
        eventsAppended += 1;
      }

      let proposalCount = 0;
      for (const rec of req.proposalRecords) {
        const parsed = ProposalRecordSchema.parse(rec);
        const existing = this.proposalRecords.get(parsed.id);
        if (existing) {
          if (!deepEqual(existing, parsed)) {
            throw new StorageError('ERR_ID_CONFLICT', '导入候选记录与既有内容冲突，拒绝整批: ' + parsed.id);
          }
          continue;
        }
        this.proposalRecords.set(parsed.id, parsed);
        proposalCount += 1;
      }

      // final-invariant-fix P0-2：落盘前 seq 分配器必须与三层信封闭合
      const currentHeadSeq = this.envelopes.reduce(
        (maxSeq, env) => (env.ledger_seq > maxSeq ? env.ledger_seq : maxSeq),
        -1,
      );
      if (this.commit.eventSeqHead.next_event_seq !== currentHeadSeq + 1) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          '导入批次账本序号与三层信封不闭合（分配器 next=' +
            this.commit.eventSeqHead.next_event_seq +
            '，信封 next=' + (currentHeadSeq + 1) + '），已整批放弃',
        );
      }

      if (objectsInserted > 0 || eventsAppended > 0 || proposalCount > 0 || bodiesRestored > 0) {
        this.commit.advance();
        // 注意：不写 events 桶——导入事件不进内联账本；三层与存根在 erasable 单键
        const dirty: Array<'objects' | 'events' | 'meta' | 'erasable' | 'proposals'> = ['meta'];
        if (objectsInserted > 0) dirty.push('objects');
        // 补全只改内容体（erasable），信封/存根/关联体不变
        if (eventsAppended > 0 || bodiesRestored > 0) dirty.push('erasable');
        if (proposalCount > 0) dirty.push('proposals');
        this.commitBuckets(dirty);
      }
      return {
        objects_inserted: objectsInserted,
        events_appended: eventsAppended,
        proposal_records: proposalCount,
        content_bodies_restored: bodiesRestored,
      };
    } catch (e) {
      if (this.recoveryRequired) throw e;
      this.objects = snap.objects;
      this.objectSeq = snap.objectSeq;
      this.nextObjectSeq = snap.nextObjectSeq;
      this.events = snap.events;
      this.envelopes = snap.envelopes;
      this.links = snap.links;
      this.bodiesById = snap.bodiesById;
      this.bodyEventIndex = snap.bodyEventIndex;
      this.stubs = snap.stubs;
      this.proposalRecords = snap.proposalRecords;
      this.commit.restoreCommit(snap.commit);
      throw e;
    }
  }

  // ── 版本与生命周期 ──

  lookupIdempotency(key: string, command: string, fingerprint: string) {
    this.assertAlive();
    return this.commit.idemLookup(key, command, fingerprint);
  }

  getGeneration(): number {
    this.assertAlive();
    return this.commit.generation;
  }

  /**
   * 权威三层账本头（boundary-closeout P0-3）：以三层信封最大 ledger_seq 为准，
   * 覆盖内联事件 + 导入存根；seq 允许来源缺口。空账本 last=null/next=0。
   */
  getLedgerHead(): LedgerHead {
    this.assertAlive();
    let last = -1;
    for (const env of this.envelopes) if (env.ledger_seq > last) last = env.ledger_seq;
    return {
      next_event_seq: last + 1,
      last_event_seq: last >= 0 ? last : null,
      generation: this.commit.generation,
    };
  }

  /**
   * D3a-3-0：ledger_mode 只读识别。证据在构造期缓存（meta 完整激活元组、在线内联键
   * 存在性、包裹层格式副本、activation journal），本方法零 IO、零写入；
   * 三层持久化证据随成功 WAL 事务实时更新（P0-2，不刷新即可识别 validated_shadow）。
   * Web 无 safeStorage，即使证据齐全也永远不可能成为 triple_authoritative。
   */
  recognizeLedgerMode(): LedgerModeResolution {
    this.assertAlive();
    const hasTriples = this.envelopes.length > 0 || this.links.size > 0
      || this.bodiesById.size > 0 || this.stubs.size > 0;
    // 旧库加载期回填的内存三层不算已持久化；磁盘 erasable 或本实例自产已落盘才算
    const shadowPersisted = this.dualPersisted || (!this.shadowBackfilled && hasTriples);
    // 纯导入存根库：有信封、无任何内联事件，且每条信封都由导入对齐存根覆盖
    const importStubOnly = this.envelopes.length > 0 && this.events.length === 0
      && this.envelopes.every((e) => this.stubs.has(e.event_id));
    const a = this.metaActivation;
    return resolveLedgerMode({
      platform: 'web',
      meta: {
        ledger_mode: a.ledger_mode,
        dual_body_activation_generation: a.activation_generation,
        // 旧时间字段只进旧证据槽（参与"存在声明"），不喂给新元组 activated_at
        dual_body_activated_at: a.legacy_activated_at,
        activation_id: a.activation_id,
        activated_at: a.activated_at,
        activation_generation_exclusive: a.activation_generation_exclusive,
        activation_event_seq_exclusive: a.activation_event_seq_exclusive,
        receipt_ref: a.receipt_ref,
        ledger_format_version: a.ledger_format_version,
      },
      header: { ledger_format_version: this.headerFormatVersion },
      tripleHeader: { ledger_format_version: this.tripleHeaderFormatVersion },
      triples: {
        envelopeCount: this.envelopes.length,
        linkCount: this.links.size,
        bodyCount: this.bodiesById.size,
        stubCount: this.stubs.size,
        // 构造成功即通过全部闭合校验（不闭合会在 loadDualBodyLayer 抛 ERR_STORAGE_CORRUPT）
        closed: shadowPersisted,
        persisted: shadowPersisted,
        importStubOnly,
      },
      // 写入进行中的瞬时态：事件已进内存、在线键要等本次事务才落盘，内联仍是被写入权威
      inline: { eventCount: this.events.length, onlinePresent: this.inlineOnline || this.events.length > 0 },
      journal: this.activationJournal,
    });
  }

  /** D3a-3-2：当前 ledger_mode（识别零 IO；每次写入前现取） */
  private currentLedgerMode(): LedgerMode {
    return this.recognizeLedgerMode().mode;
  }

  /**
   * D3a-3-2 P0：旧内联写入路径门控。Web 恒 inline_only/validated_shadow（无 safeStorage
   * 永不激活），但仍统一拦截 activating/recovery_required/triple_authoritative，防止
   * 损坏 journal 或被篡改 meta 下继续写在线 gp:event-ledger。
   */
  private assertInlineWritable(): void {
    const mode = this.currentLedgerMode();
    const code = inlineWriteBlockCode(mode);
    if (code) {
      throw new StorageError(
        'ERR_LEDGER_STATE',
        `当前 ledger_mode=${mode} 禁止旧内联写入路径（${code}）；需等待维护态结束或走恢复协调器`,
      );
    }
  }

  /**
   * D3a-3-2 hardening P0-4：统一业务写门控。activating/recovery_required 下所有公开业务
   * 持久化端口拒绝（与 assertAlive 的 WAL 恢复锁叠加，纵深防御）；纯内存 viewCache 豁免。
   */
  private assertBusinessWritable(): void {
    const mode = this.currentLedgerMode();
    const code = businessWriteBlockCode(mode);
    if (code) {
      throw new StorageError(
        'ERR_LEDGER_STATE',
        `当前 ledger_mode=${mode} 为冻结只读态（${code}），拒绝业务持久化；请走恢复协调器`,
      );
    }
  }

  /**
   * D3a-3-2 hardening-2 P0-3 起：forceReset 只接受 recovery_required（不再把 activating 视为
   * 可强制重置）；activating 的干净放弃统一走 abortActivation。
   */

  /** D3a-3-2：幂等键全量只读端口（草稿/回执对账，不再扫 getAllEvents 全事件） */
  getIdempotencyKeys(): string[] {
    const keys = new Set<string>(this.idempotencyIndex.keys());
    for (const link of this.links.values()) {
      const k = (link as { idempotency_key?: string | null }).idempotency_key;
      if (k) keys.add(k);
    }
    return [...keys];
  }

  /**
   * D3a-3-2 三层原生写入器：纯 Web 无 safeStorage，永不进入 triple_authoritative，
   * 因此恒拒绝；保留方法以满足三后端接口契约。
   */
  appendTriplesNative(triples: EventTriple[]): WriteReceipt {
    void triples;
    const mode = this.currentLedgerMode();
    // 纯 Web 无 safeStorage，永不进入 triple_authoritative，因此恒拒绝
    throw new StorageError('ERR_LEDGER_STATE', `Web 后端不支持三层原生写入，当前模式 ${mode}`);
  }

  flush(): void {
    this.assertAlive();
    this.assertBusinessWritable(); // hardening P0-4：冻结态不落盘
    // D3a-3-2 P0：非 inline 稳态不写在线 gp:event-ledger（即便为空也不重建）
    const buckets: Array<'objects' | 'events' | 'view' | 'reminder' | 'meta' | 'erasable' | 'proposals'> =
      ['objects', 'view', 'reminder', 'meta', 'erasable', 'proposals'];
    if (isInlineWritableMode(this.currentLedgerMode())) buckets.splice(1, 0, 'events');
    this.commitBuckets(buckets);
  }

  clear(): void {
    // P1-2：recovery_required 下普通 clear() 同样拒绝——不允许借清空绕过 WAL 锁定；
    // 只有经用户明确确认的重置协调器可走 forceResetAfterRecovery()。
    this.assertAlive();
    // hardening P0-4：ledger 冻结态（activating/recovery_required）同样禁止普通清空
    this.assertBusinessWritable();
    // hardening-3 P0-2：triple 权威态普通清空 BLOCKED（最小信封 append-only、序号单调）。
    // 纯 Web 当前永不进入 triple_authoritative，此守卫为三后端同语义的纵深防御。
    if (this.currentLedgerMode() === 'triple_authoritative') {
      throw new StorageError(
        'ERR_CAPABILITY_NOT_READY',
        'triple_authoritative 下普通清空暂不可用：最小审计信封不可删除、序号单调不可归零；需等待 D3b 可验证擦除或独立工厂重置',
      );
    }
    this.resetAllBusinessKeys();
  }

  /**
   * D3a-2-hardening-2 / D3a-3-2 hardening-2 P0-3：**仅**在 recovery_required 时可用的显式
   * 恢复重置入口（WAL 恢复锁 recoveryRequired，或 ledger_mode=recovery_required，或识别本身
   * 损坏）。只供“已向用户展示风险并取得确认”的重置协调器调用（不进 renderer/preload 通用通道）。
   * 健康 inline/shadow/triple 与 **activating 一律拒绝**——activating 的干净放弃走 abortActivation。
   */
  forceResetAfterRecovery(): void {
    let mode: LedgerMode | null = null;
    let recognizeFailed = false;
    try {
      mode = this.currentLedgerMode();
    } catch {
      recognizeFailed = true;
    }
    const ledgerRecovery = recognizeFailed || mode === 'recovery_required';
    if (!this.recoveryRequired && !ledgerRecovery) {
      throw new StorageError(
        'ERR_LEDGER_STATE',
        `forceResetAfterRecovery 只允许在 recovery_required 使用，当前 ledger_mode=${mode ?? 'unrecognizable'}；` +
          'activating 请走 abortActivation，健康库不应被强制清空',
      );
    }
    // 先按统一规则收敛/判废 WAL，再清业务键
    convergeWalBeforeReset();
    this.resetAllBusinessKeys();
  }

  /**
   * D3a-3-2 hardening-2 P0-3：activating 维护态的**干净放弃**（专用激活协调器调用，Web 对齐文件端）。
   * 仅 activating 可用；prepared journal 且 activation_id 匹配才允许，committed/错 ID/其他状态拒绝。
   * 只移除 activation journal（gp:activation-journal），业务数据与 meta 保持激活前形态，不重写业务键。
   */
  abortActivation(activationId: string): void {
    const mode = this.currentLedgerMode();
    if (mode !== 'activating') {
      throw new StorageError('ERR_LEDGER_STATE', `abortActivation 只允许在 activating 使用，当前 ledger_mode=${mode}`);
    }
    const journal = this.activationJournal;
    if (!journal) {
      throw new StorageError('ERR_LEDGER_STATE', 'activating 但缺少 activation journal，无法干净放弃，请走恢复重置');
    }
    if (journal.phase === 'committed') {
      throw new StorageError('ERR_LEDGER_STATE', 'activation journal 已 committed，不能 abort，请走恢复/重启验证流程');
    }
    if (journal.phase !== 'prepared') {
      throw new StorageError('ERR_LEDGER_STATE', `activation journal phase=${journal.phase} 非法，无法 abort`);
    }
    if (typeof activationId !== 'string' || !activationId || journal.activation_id !== activationId) {
      throw new StorageError('ERR_LEDGER_STATE', 'activation_id 不匹配，拒绝中止另一次激活');
    }
    localStorage.removeItem(KEYS.activationJournal);
    this.activationJournal = null;
  }

  /** 清空全部业务键与内存态的共享实现（clear 与 forceResetAfterRecovery 复用） */
  private resetAllBusinessKeys(): void {
    // 显式清空：业务键在一个 WAL 事务内删除（after 只含白名单业务键，绝不含 journal 自身）；
    // journal 由 transactionalWrite 成功后单独移除（重置协调器已先收敛过 WAL）。
    const after: Record<string, string | null> = {};
    for (const k of GP_BUSINESS_KEYS) after[k] = null;
    // recovery_required 路径下不能再走 transactionalWrite（assertAlive 会自锁），
    // convergeWalBeforeReset 已处理 journal，这里直接移除业务键
    if (this.recoveryRequired) {
      for (const k of GP_BUSINESS_KEYS) localStorage.removeItem(k);
      localStorage.removeItem(KEYS.journal);
      localStorage.removeItem(KEYS.activationJournal);
    } else {
      this.transactionalWrite(after);
      localStorage.removeItem(KEYS.journal);
      localStorage.removeItem(KEYS.activationJournal);
    }
    this.objects.clear();
    this.objectSeq.clear();
    this.events = [];
    this.envelopes = [];
    this.links.clear();
    this.bodiesById.clear();
    this.bodyEventIndex.clear();
    this.stubs.clear();
    this.proposalRecords.clear();
    this.idempotencyIndex.clear();
    this.views.clear();
    this.reminders = {};
    this.nextObjectSeq = 0;
    this.recoveryRequired = false;
    this.dualPersisted = false;
    this.shadowBackfilled = false;
    this.inlineOnline = false;
    this.headerFormatVersion = null;
    this.tripleHeaderFormatVersion = null;
    this.activationJournal = null;
    this.metaActivation = {
      ledger_mode: null,
      activation_generation: null,
      legacy_activated_at: null,
      activated_at: null,
      activation_id: null,
      activation_generation_exclusive: null,
      activation_event_seq_exclusive: null,
      receipt_ref: null,
      ledger_format_version: null,
    };
    this.commit = new CommitState('localStorage');
  }
}
