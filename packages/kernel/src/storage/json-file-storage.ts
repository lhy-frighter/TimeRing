/**
 * JSON 文件存储后端 — 三存储架构的零依赖实现（M3·D1；多文件事务版）。
 *
 * 数据目录结构：
 *   <dataDir>/
 *     raw-materials.json   — 对象当前状态
 *     event-ledger.json    — append-only 事件账本
 *     view-cache.json      — 视图缓存（可重建）
 *     reminder-state.json  — 提醒处置（治理层）
 *     storage-meta.json    — generation / seq / 幂等台账（权威写入元数据）
 *     event-alignment-stubs.json — v4 导入事件对齐存根（D3a-2-hardening-2；非内联事件、无正文）
 *     txn/                 — 多文件事务 journal 与 stage（见 M3-D1-TRANSACTION.md）
 *
 * 权威写入由单写者串行提交：一次领域命令涉及的多个文件通过 FileTransaction
 * 要么全部落盘、要么全部不动；崩溃后构造时先跑事务恢复，再载入数据。
 */
import {
  readFileSync,
  existsSync,
  mkdirSync,
  rmSync,
} from 'fs';
import { join } from 'path';
import type { StorageAdapter, ObjectQuery, DomainCommitRequest, DomainCommitResult, ImportBatchRequest, ImportBatchResult, LedgerHead, RedactionStorageRequest, RedactionReceipt, ClearCachesAndDerivativesRequest, ClearCachesAndDerivativesReceipt, SelfCleanGovernanceRequest, SelfCleanGovernanceReceipt } from './adapter';
import type { AnyObject } from '../schema/objects';
import { AnyObjectSchema, normalizeLegacyObject } from '../schema/objects';
import type { LedgerEvent } from '../schema/events';
import {
  MinimalEventEnvelopeSchema,
  EventLinkBodySchema,
  EventBodySchema,
  RedactedEventLinkSchema,
  RedactedEventBodySchema,
  ImportAlignmentStubSchema,
  UnsequencedEventDraftSchema,
  isLinklessAuditEnvelope,
  type EventTriple,
  type MinimalEventEnvelope,
  type EventLinkBody,
  type EventBody,
  type ImportAlignmentStub,
  type ObjectHistoryRow,
  type SessionEventTriple,
  projectObjectHistoryRows,
  projectTriplesForSession,
} from '../schema/event-layers';
import { projectLegacyEvent, validateTripleConsistency } from '../schema/event-registry';
import {
  createImportAlignmentStub,
  envelopeContentEqual,
  classifyBodyTransition,
} from '../schema/import-triple';
import {
  resolveLedgerMode,
  parseActivationJournalEvidence,
  isInlineWritableMode,
  isTripleNativeWritableMode,
  inlineWriteBlockCode,
  businessWriteBlockCode,
  type LedgerMode,
  type LedgerModeResolution,
  type ActivationJournalPhase,
  type ActivationJournalEvidence,
} from '../schema/ledger-mode';
import type { ProposalRecord } from '../schema/proposal-record';
import { ProposalRecordSchema } from '../schema/proposal-record';
import { StorageError } from './errors';
import { fingerprintDomainRequest } from './domain-fingerprint';
import {
  CommitState,
  deepEqual,
  checksumOf,
  type WriteReceipt,
  type IdemRecord,
  type IdemTombstone,
  type IdemEraseResult,
} from './receipt';
import { FileTransaction } from './transaction';
import {
  applyRedactionChanges,
  redactionReceiptBuckets,
  validateRedactionRequest,
  verifyRedactionRequestAgainstState,
} from './redaction-transaction';
import {
  applyDomainObjectErasure,
  recognizeCompletedErasure,
  validateEraseDomainObjectsRequest,
  verifyErasurePlanAgainstState,
  type EraseDomainObjectsRequest,
  type EraseDomainObjectsReceipt,
} from './domain-erasure';
import type {
  ErasureCapabilityRegistry,
  ErasureCapabilityToken,
  ErasureCapabilityPort,
  ErasureMaintenanceBinding,
  ErasureMaintenanceAdvance,
  ErasureMaintenanceLease,
} from '../schema/erasure-capability';
import {
  ERASURE_STAGE_BY_PHASE,
  isPortAllowedInStage,
  stageMatchesPhase,
  assertMaintenanceBindingShape,
  createErasureMaintenanceLease,
  freezeMaintenanceBinding,
  frozenAuthorityEqual,
} from '../schema/erasure-capability';
import {
  assertTransitionAllowedInPhase,
  buildErasureRequestStatusUpdate,
  type UpdateErasureRequestStatusRequest,
} from '../schema/erasure-status';
import {
  defaultIdempotencyGcPolicy,
  planIdempotencyGc,
  validateIdempotencyKey,
  type IdempotencyGcPolicy,
  type IdempotencyGcPlan,
} from './idempotency-gc';

interface DataFile<T> {
  version: number;
  data: T;
}

interface StorageMeta {
  generation: number;
  nextEventSeq: number;
  nextObjectSeq: number;
  objectSeq: Record<string, number>;
  idem: Record<string, IdemRecord>;
  /** D3a §4.2 erased-command 墓碑（只含随机凭证，不含正文指纹） */
  idemErased: Record<string, IdemTombstone>;
  /** D3a 双体激活边界（D3a-3 维护态切换时写入；本片恒为 null=未激活，内联账本仍保留） */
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

/** 当前数据文件版本（v2：状态枚举去道德化 + EVOLVE 字段） */
const DATA_FILE_VERSION = 2;

/** D3a-1 三层/候选桶文件版本（独立于对象文件版本） */
const DUAL_FILE_VERSION = 2;

type Bucket =
  | 'objects'
  | 'events'
  | 'meta'
  | 'view'
  | 'reminder'
  | 'envelopes'
  | 'links'
  | 'bodies'
  | 'stubs'
  | 'proposals';

/** 三层文件名（设计 §11：文件端 links/bodies 分文件，避免写放大与敏感内容混写） */
const ENVELOPES_FILE = 'event-envelopes.json';
const LINKS_FILE = 'event-links.json';
const BODIES_FILE = 'event-bodies.json';
/** v4 导入对齐存根（hardening-2：导入事件不进内联账本，只留无语义对齐存根） */
const STUBS_FILE = 'event-alignment-stubs.json';
const PROPOSALS_FILE = 'proposals.json';
/** D3b-2 步骤2：冻结审计事件 ID 等入参的 UUID 形状校验（与 schema 层同口径） */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * D3a-3 activation journal（D3a-3-4 激活协调器才写入；本片只在构造期**只读**采集）。
 * 物理命名在本片预留：DataFile 信封 {version,data:{phase,activation_id,...}}。
 */
const ACTIVATION_JOURNAL_FILE = 'activation-journal.json';

/**
 * 一份可序列化工作视图（D3a-2-hardening-2 P0-3）：导入批次在深克隆的 work 上完成
 * 冲突检测/seq 分配/校验，磁盘事务成功后才一次性替换正式字段；任何 throw 不触碰 this.*。
 */
interface WorkView {
  objects: Map<string, AnyObject>;
  objectSeq: Map<string, number>;
  nextObjectSeq: number;
  events: LedgerEvent[];
  envelopes: MinimalEventEnvelope[];
  links: Map<string, EventLinkBody>;
  bodiesById: Map<string, EventBody>;
  bodyEventIndex: Map<string, string>;
  stubs: Map<string, ImportAlignmentStub>;
  proposalRecords: Map<string, ProposalRecord>;
  /** idempotency_key -> event_id 反查索引（领域事务在克隆视图上也要可回滚，纳入 WorkView） */
  idempotencyIndex: Map<string, string>;
  viewCache: Map<string, unknown>;
  reminderState: Record<string, unknown>;
  commit: CommitState;
}

export class JsonFileStorage implements StorageAdapter {
  private objects: Map<string, AnyObject>;
  private objectSeq: Map<string, number>;
  private events: LedgerEvent[];
  /** D3a-1：事件三层（envelopes 与 events 按 append 顺序一一对齐；激活前为并行权威投影） */
  private envelopes: MinimalEventEnvelope[];
  private links: Map<string, EventLinkBody>; // event_id -> 关联体（present/redacted）
  private bodiesById: Map<string, EventBody>; // body_id -> 内容体
  private bodyEventIndex: Map<string, string>; // event_id -> body_id
  /** D3a-2-hardening-2：v4 导入事件对齐存根（event_id -> stub，不进 getAllEvents） */
  private stubs: Map<string, ImportAlignmentStub>;
  /**
   * final-invariant-fix P0-2：磁盘上是否已存在三层持久数据（信封/关联/内容/存根任一文件）。
   * 为 true 时 meta 缺失或 nextEventSeq 与信封闭合序号不一致一律 fail-closed，
   * 只有真正的旧内联库（三层文件全无）才允许从内联投影派生初始序号。
   */
  private dualPersisted = false;
  /**
   * D3a-3-0 boundary hardening：加载期缓存的只读识别证据（recognize 本身零 IO）。
   * metaActivation 保留 storage-meta 中的完整激活元组（本片永不写入非空值）。
   */
  private metaActivation: {
    ledger_mode: LedgerMode | null;
    activation_generation: number | null;
    /** 旧字段 dual_body_activated_at，只进"存在激活声明"判断，绝不补齐新元组 activated_at */
    legacy_activated_at: string | null;
    /** 新完整元组字段 activated_at，只读取同名新字段，不回退旧字段（全有或全无） */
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
  /** 在线内联桶 event-ledger.json 在加载期是否真实存在于磁盘（不硬编码 true） */
  private inlineOnline = false;
  /** 在线内联账本文件头的格式副本（缺省 null；注意 {version:2} 是 DataFile 版本，不是它） */
  private headerFormatVersion: 1 | 2 | null = null;
  /**
   * D3a-3-0 第二轮加固 P0-2：在线**三层权威清单**头（event-envelopes.json 信封层显式
   * ledger_format_version，D3a-3-4 才写入）。内联账本迁出后由它承担一致性副本职责；
   * {version:2} 文件包装版本不是它，缺省 null。
   */
  private tripleHeaderFormatVersion: 1 | 2 | null = null;
  /** activation journal 加载期证据：null=不存在；malformed=存在但无法解析 */
  private activationJournal: { phase: ActivationJournalPhase; activation_id: string | null } | null = null;
  /** D3a-3-0：三层是否由旧内联账本在加载时回填（回填≠已持久化影子，识别为 inline_only） */
  private shadowBackfilled = false;
  /** D3a-1：候选当前态唯一权威桶 */
  private proposalRecords: Map<string, ProposalRecord>;
  private viewCache: Map<string, unknown>;
  private idempotencyIndex: Map<string, string>; // idempotency_key -> event_id
  private reminderState: Record<string, unknown>;
  private commit: CommitState;
  private txn: FileTransaction;
  /**
   * D3b-1：擦除阶段能力票据登记处（由主进程 ErasureCoordinator 在维护期显式绑定）。
   * 未绑定时 eraseDomainObjects 一律 ERR_ERASURE_CAPABILITY；不进 IPC/preload/renderer，
   * 不持久化、不进文件/日志，重启后由协调器重新签发绑定。
   */
  private erasureCapabilities: ErasureCapabilityRegistry | null = null;
  /**
   * D3b-2 §5.2：擦除维护绑定（由主进程 ErasureCoordinator 在维护期显式绑定）。
   * 非空期间一切普通业务持久化端口拒绝（ERR_ERASURE_IN_PROGRESS），只有持票端口可用。
   * 进程内状态，不持久化、不进 IPC/preload/renderer；重启后先 bootstrap 再重新绑定。
   */
  private erasureMaintenance: ErasureMaintenanceBinding | null = null;
  /**
   * hardening-2：维护锁租约（bind 签发，advance/unbind 必须持同一引用）。
   * 进程内身份凭证，不持久化、不进 IPC；与 erasureMaintenance 同生共死。
   */
  private erasureMaintenanceLease: ErasureMaintenanceLease | null = null;

  constructor(private dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    // 先恢复未完成事务，再载入（保证读到的是收敛后的一致状态）
    FileTransaction.recover(dataDir);
    this.objects = new Map();
    this.objectSeq = new Map();
    this.events = [];
    this.envelopes = [];
    this.links = new Map();
    this.bodiesById = new Map();
    this.bodyEventIndex = new Map();
    this.stubs = new Map();
    this.proposalRecords = new Map();
    this.viewCache = new Map();
    this.idempotencyIndex = new Map();
    this.reminderState = {};
    this.commit = new CommitState('file');
    this.txn = new FileTransaction(dataDir);
    this.load();
  }

  private readJsonFile<T>(filename: string, fallback: T, critical = false): T {
    const filepath = join(this.dataDir, filename);
    if (!existsSync(filepath)) return fallback;
    try {
      const raw = readFileSync(filepath, 'utf-8');
      const parsed = JSON.parse(raw) as DataFile<T> & { version?: number };
      if (parsed.version != null && parsed.version > DATA_FILE_VERSION) {
        console.warn(
          `[storage] ${filename} 版本 v${parsed.version} 高于当前 v${DATA_FILE_VERSION}——可能是降级打开，新字段将缺失`,
        );
      }
      return parsed.data ?? fallback;
    } catch (e) {
      if (critical) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          `数据文件损坏，无法读取: ${filename}（${e instanceof Error ? e.message : '未知错误'}）。请从备份恢复该文件。`,
        );
      }
      console.warn(`[storage] ${filename} 无法解析（已按空处理，不影响关键数据）`);
      return fallback;
    }
  }

  private envelope<T>(data: T): string {
    return JSON.stringify({ version: DATA_FILE_VERSION, data } satisfies DataFile<T>, null, 2);
  }

  /**
   * 只读采集在线内联账本文件头的 ledger_format_version（boundary hardening P0-1）。
   * 注意：DataFile 信封的 {version:2} 是对象文件版本，不是 ledger 格式版本；
   * ledger_format_version 是 D3a-3-4 才写入的可选头部字段，缺省=null。
   */
  private readInlineHeaderFormat(): 1 | 2 | null {
    const filepath = join(this.dataDir, 'event-ledger.json');
    if (!existsSync(filepath)) return null;
    try {
      const raw = readFileSync(filepath, 'utf-8');
      const parsed = JSON.parse(raw) as { ledger_format_version?: unknown };
      if (parsed.ledger_format_version === 1 || parsed.ledger_format_version === 2) {
        return parsed.ledger_format_version;
      }
      return null;
    } catch {
      // 文件损坏由 readJsonFile(critical) 路径抛 ERR_STORAGE_CORRUPT；这里头部读取保持宽容
      return null;
    }
  }

  /**
   * 只读采集三层权威清单头的 ledger_format_version（第二轮加固 P0-2）。
   * 只认 event-envelopes.json **信封层**（与 {version,data} 包装同层）的显式字面量 1|2；
   * DUAL_FILE_VERSION 包装版本（version:2）不是 ledger 格式版本，绝不采信。
   */
  private readTripleHeaderFormat(): 1 | 2 | null {
    const filepath = join(this.dataDir, ENVELOPES_FILE);
    if (!existsSync(filepath)) return null;
    try {
      const raw = readFileSync(filepath, 'utf-8');
      const parsed = JSON.parse(raw) as { ledger_format_version?: unknown };
      if (parsed.ledger_format_version === 1 || parsed.ledger_format_version === 2) {
        return parsed.ledger_format_version;
      }
      return null;
    } catch {
      // 文件损坏由三层加载的 critical 路径处理；头部采集保持宽容
      return null;
    }
  }

  /**
   * 只读采集 activation journal（D3a-3-4 才会写入；本片只识别不创建）。
   * 严格信封/内层 Schema 由 kernel 共用 parseActivationJournalEvidence 统一裁决：
   * 无信封、错误版本、未知外层/内层字段、非法 phase、空 ID、JSON 损坏全部 → malformed，
   * 绝不手工摘字段静默丢弃；只读，不删除或改写坏 journal。
   */
  private readActivationJournalEvidence(): ActivationJournalEvidence | null {
    const filepath = join(this.dataDir, ACTIVATION_JOURNAL_FILE);
    if (!existsSync(filepath)) return null;
    try {
      const raw = JSON.parse(readFileSync(filepath, 'utf-8')) as unknown;
      return parseActivationJournalEvidence(raw, 'file');
    } catch {
      return { phase: 'malformed', activation_id: null };
    }
  }

  /** 当前正式态的工作视图 */
  private liveView(): WorkView {
    return {
      objects: this.objects,
      objectSeq: this.objectSeq,
      nextObjectSeq: this.nextObjectSeq,
      events: this.events,
      envelopes: this.envelopes,
      links: this.links,
      bodiesById: this.bodiesById,
      bodyEventIndex: this.bodyEventIndex,
      stubs: this.stubs,
      proposalRecords: this.proposalRecords,
      idempotencyIndex: this.idempotencyIndex,
      viewCache: this.viewCache,
      reminderState: this.reminderState,
      commit: this.commit,
    };
  }

  /** 深克隆一份工作视图（导入批次在副本上操作，失败时正式态零污染） */
  private cloneWorkView(): WorkView {
    return {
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
      idempotencyIndex: new Map(this.idempotencyIndex),
      // hardening-4 P0-C：viewCache 必须真正克隆为独立 Map——否则副本 clear()/set() 会直接
      // 改到 live this.viewCache，事务失败时同实例内存被污染（与磁盘分叉）。
      viewCache: new Map(this.viewCache),
      reminderState: { ...this.reminderState },
      commit: this.commit.clone(),
    };
  }

  /** 磁盘事务成功后把工作视图一次性交换为正式态（内存—磁盘原子） */
  private swapLiveView(work: WorkView): void {
    this.objects = work.objects;
    this.objectSeq = work.objectSeq;
    this.nextObjectSeq = work.nextObjectSeq;
    this.events = work.events;
    this.envelopes = work.envelopes;
    this.links = work.links;
    this.bodiesById = work.bodiesById;
    this.bodyEventIndex = work.bodyEventIndex;
    this.stubs = work.stubs;
    this.proposalRecords = work.proposalRecords;
    this.idempotencyIndex = work.idempotencyIndex;
    // hardening-4 P0-C：swap 必须同步 viewCache（与 cloneWorkView 对称），否则副本上的
    // 清空/修改在事务成功后不会落到 live，失败时又因共享引用污染 live——两处都必须闭合。
    this.viewCache = work.viewCache;
    this.reminderState = work.reminderState;
    this.commit = work.commit;
  }

  /** 把多个桶的最终内容放进一个多文件事务一次性提交；可指定工作视图（导入批次用副本） */
  private commitBuckets(buckets: Bucket[], view: WorkView = this.liveView()): void {
    const uniq = Array.from(new Set(buckets));
    // D3a-3-2 P0：非 inline 稳态绝不写在线 event-ledger.json（防止 triple 权威态重建内联桶）
    if (uniq.includes('events') && !this.inlineBucketWritable()) {
      const mode = this.currentLedgerMode();
      throw new StorageError(
        'ERR_LEDGER_STATE',
        `当前 ledger_mode=${mode} 禁止写在线 event-ledger 桶（ERR_INLINE_LEDGER_RETIRED）`,
      );
    }
    const texts: Record<string, string> = {};
    for (const b of uniq) {
      if (b === 'objects') texts['raw-materials.json'] = this.envelope(this.objectsBySeqOf(view));
      else if (b === 'events') texts['event-ledger.json'] = this.envelope(view.events);
      else if (b === 'meta') texts['storage-meta.json'] = this.envelope(this.buildMeta(view));
      else if (b === 'view') {
        const cacheObj: Record<string, unknown> = {};
        for (const [k, v] of view.viewCache.entries()) cacheObj[k] = v;
        texts['view-cache.json'] = this.envelope(cacheObj);
      } else if (b === 'reminder') texts['reminder-state.json'] = this.envelope(view.reminderState);
      else if (b === 'envelopes') texts[ENVELOPES_FILE] = this.envelopesEnvelope(view.envelopes);
      else if (b === 'links') texts[LINKS_FILE] = this.dualEnvelope(this.mapRecord(view.links));
      else if (b === 'bodies') texts[BODIES_FILE] = this.dualEnvelope(this.mapRecord(view.bodiesById));
      else if (b === 'stubs') texts[STUBS_FILE] = this.dualEnvelope(this.mapRecord(view.stubs));
      else if (b === 'proposals') texts[PROPOSALS_FILE] = this.dualEnvelope(this.mapRecord(view.proposalRecords));
    }
    const txid =
      (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.() ??
      'tx-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    this.txn.run(texts, txid);
    // boundary hardening P0-2：磁盘事务成功后同步持久化证据（修复 shadowBackfilled 黏滞）：
    // 三层桶一旦真实落盘，当前实例立即按已持久化影子识别，无需重启；内联桶同理。
    if (uniq.some((b) => b === 'envelopes' || b === 'links' || b === 'bodies' || b === 'stubs')) {
      const viewHasTriples = view.envelopes.length > 0 || view.links.size > 0
        || view.bodiesById.size > 0 || view.stubs.size > 0;
      if (viewHasTriples) {
        this.dualPersisted = true;
        this.shadowBackfilled = false;
      }
    }
    if (uniq.includes('events') && view.events.length > 0) {
      this.inlineOnline = true;
    }
  }

  /** D3a 三层/候选桶文件信封（独立版本号） */
  private dualEnvelope<T>(data: T): string {
    return JSON.stringify({ version: DUAL_FILE_VERSION, data } satisfies DataFile<T>, null, 2);
  }

  /**
   * 信封清单文件序列化：triple 权威态下必须保留信封层 ledger_format_version
   * （一致性副本），否则一次三层原生写入后重建会因清单头丢失进入 recovery。
   */
  private envelopesEnvelope(data: MinimalEventEnvelope[]): string {
    const base: { version: number; data: MinimalEventEnvelope[]; ledger_format_version?: 1 | 2 } = {
      version: DUAL_FILE_VERSION,
      data,
    };
    if (this.tripleHeaderFormatVersion != null) {
      base.ledger_format_version = this.tripleHeaderFormatVersion;
    }
    return JSON.stringify(base, null, 2);
  }

  private mapRecord<T>(m: Map<string, T>): Record<string, T> {
    return Object.fromEntries(m);
  }

  /**
   * 把一条内联事件投影为三层并收入内存桶（纯投影 + Schema 解析在 Registry 内完成）。
   * seq 必须与事件账本分配的 seq 一致。
   */
  private ingestTriple(evt: LedgerEvent, seq: number): void {
    this.ingestTripleOnView(this.liveView(), evt, seq);
  }

  /**
   * 在指定工作视图上把一条内联事件投影为三层（纯投影 + Schema 解析在 Registry 内完成）。
   * seq 必须与事件账本分配的 seq 一致。克隆视图（领域事务/导入批次）用它实现失败零污染。
   */
  private ingestTripleOnView(view: WorkView, evt: LedgerEvent, seq: number): void {
    const triple = projectLegacyEvent(evt, { ledgerSeq: seq });
    view.envelopes.push(triple.envelope);
    if (triple.link) view.links.set(evt.id, triple.link);
    if (triple.body) {
      view.bodiesById.set(triple.body.body_id, triple.body);
      view.bodyEventIndex.set(evt.id, triple.body.body_id);
    }
  }

  private load(): void {
    const objs = this.readJsonFile<AnyObject[]>('raw-materials.json', [], true);
    objs.forEach((raw, i) => {
      const obj = normalizeLegacyObject(raw as unknown as Record<string, unknown>) as AnyObject;
      this.objects.set(obj.id, obj);
      this.objectSeq.set(obj.id, i);
    });

    // 在线内联桶是否真实存在（boundary hardening P0-1：不再硬编码 onlinePresent=true）
    this.inlineOnline = existsSync(join(this.dataDir, 'event-ledger.json'));
    this.headerFormatVersion = this.readInlineHeaderFormat();
    this.tripleHeaderFormatVersion = this.readTripleHeaderFormat();
    this.events = this.readJsonFile<LedgerEvent[]>('event-ledger.json', [], true);
    for (const evt of this.events) {
      if (evt.idempotency_key) this.idempotencyIndex.set(evt.idempotency_key, evt.id);
    }

    // activation journal 只在构造期只读采集（本片永不创建/写入它）
    this.activationJournal = this.readActivationJournalEvidence();

    // meta 提前读取：三层闭合规则依赖"是否为完整 triple_authoritative 声明"
    const meta = this.readJsonFile<StorageMeta | null>('storage-meta.json', null);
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

    // ── D3a-1 事件三层 + 候选权威桶 ──
    this.loadDualBodyLayer(tripleClaim);

    const cache = this.readJsonFile<Record<string, unknown>>('view-cache.json', {});
    for (const [k, v] of Object.entries(cache)) this.viewCache.set(k, v);

    this.reminderState = this.readJsonFile<Record<string, unknown>>('reminder-state.json', {});

    // meta：final-invariant-fix P0-2——真正分配 seq 的是 CommitState，
    // 它必须与三层信封闭合序号一致，不能在 meta 缺失时按内联事件数静默回退。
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
          '三层事件数据已持久化但 storage-meta.json 缺失，拒绝按内联事件数回退账本序号（请从备份/迁移恢复）',
        );
      }
      if (meta.nextEventSeq !== authoritativeNext) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          'storage-meta.nextEventSeq=' + meta.nextEventSeq +
            ' 与三层信封闭合序号 ' + authoritativeNext +
            ' 不一致，拒绝以分叉序号继续分配（请从备份/迁移恢复）',
        );
      }
      initialEventSeq = meta.nextEventSeq;
    } else {
      // 仅真正的旧内联库（三层文件全无，信封由内联账本回填）允许派生
      initialEventSeq = meta?.nextEventSeq ?? authoritativeNext;
      if (meta && meta.nextEventSeq !== authoritativeNext) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          '旧内联库 storage-meta.nextEventSeq=' + meta.nextEventSeq +
            ' 与内联投影序号 ' + authoritativeNext + ' 不一致，拒绝加载',
        );
      }
    }
    this.commit = new CommitState('file', {
      generation: meta?.generation ?? 0,
      eventCount: initialEventSeq,
      idem: meta?.idem ?? {},
      idemErased: meta?.idemErased ?? {},
    });
    // 加载完成三方交叉核对：CommitState 分配器 == getLedgerHead() == 信封最大 seq+1
    if (this.commit.eventSeqHead.next_event_seq !== this.getLedgerHead().next_event_seq) {
      throw new StorageError('ERR_STORAGE_CORRUPT', '加载后账本头与 seq 分配器不一致，拒绝继续写入');
    }
    if (meta?.objectSeq) {
      this.objectSeq = new Map(Object.entries(meta.objectSeq));
    }
    this.nextObjectSeq = meta?.nextObjectSeq ?? this.objectSeq.size;
  }
  private nextObjectSeq = 0;

  /**
   * 载入 D3a 三层（信封/关联/内容）与候选桶：
   * - 新库直接读三新文件；旧库（三文件缺失）按内联账本顺序**回填投影**（激活前并行权威，D3a-3 才切换）；
   * - 加载即做悬空校验：信封声明 has_link_body/has_content_body 但实体缺失/损坏 → ERR_STORAGE_CORRUPT；
   * - 激活前要求信封与内联事件按序一一对齐（并行结构不允许悄悄分叉）。
   */
  private loadDualBodyLayer(tripleClaim = false): void {
    const envelopesOnDisk = existsSync(join(this.dataDir, ENVELOPES_FILE));
    const linksOnDisk = existsSync(join(this.dataDir, LINKS_FILE));
    const bodiesOnDisk = existsSync(join(this.dataDir, BODIES_FILE));
    const proposalsOnDisk = existsSync(join(this.dataDir, PROPOSALS_FILE));
    const stubsOnDisk = existsSync(join(this.dataDir, STUBS_FILE));
    const anyDual = envelopesOnDisk || linksOnDisk || bodiesOnDisk;
    // flush 总会落一个空 stubs 桶，只有其中确有存根时才算三层已持久化
    const stubRecord = stubsOnDisk
      ? this.readJsonFile<Record<string, ImportAlignmentStub>>(STUBS_FILE, {}, true)
      : {};
    const nonEmptyStubs = Object.keys(stubRecord).length > 0;
    this.dualPersisted = anyDual || nonEmptyStubs;
    if (nonEmptyStubs && !anyDual) {
      throw new StorageError(
        'ERR_STORAGE_CORRUPT',
        '存在导入对齐存根但三层信封/关联/内容文件缺失（三层必须同生共死），拒绝加载',
      );
    }

    if (!anyDual) {
      // 旧库回填：内联事件顺序即 seq 顺序（seq 从 0 单调分配）；
      // 仅当确有内联事件被投影时才标记 backfilled（空新库循环为空，自产三层仍算影子）
      if (this.events.length > 0) this.shadowBackfilled = true;
      this.events.forEach((evt, i) => this.ingestTriple(evt, i));
    } else {
      // 部分缺失本身就是悬空（写三桶同事务，要么都在要么都不在）
      if (!envelopesOnDisk || !linksOnDisk || !bodiesOnDisk) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          `事件三层文件不完整（envelopes/links/bodies 必须同生共死），请从事务恢复或备份恢复`,
        );
      }
      this.envelopes = this.readJsonFile<MinimalEventEnvelope[]>(ENVELOPES_FILE, [], true);
      const linkRec = this.readJsonFile<Record<string, EventLinkBody>>(LINKS_FILE, {}, true);
      const bodyRec = this.readJsonFile<Record<string, EventBody>>(BODIES_FILE, {}, true);
      const stubRec = stubRecord;
      for (const [outerKey, stub] of Object.entries(stubRec)) {
        if (outerKey !== stub.event_id) {
          throw new StorageError(
            'ERR_STORAGE_CORRUPT',
            `对齐存根外层键 ${outerKey} 与内部 event_id ${stub.event_id} 不一致`,
          );
        }
        this.stubs.set(stub.event_id, ImportAlignmentStubSchema.parse(stub));
      }
      // P1-1：加载即做闭合校验——外层 key 必须等于内部 id；无孤儿/重复；每事件至多一 body
      const envIds = new Set(this.envelopes.map((e) => e.event_id));
      if (envIds.size !== this.envelopes.length) {
        throw new StorageError('ERR_STORAGE_CORRUPT', '事件三层信封存在重复 event_id');
      }
      for (const [outerKey, link] of Object.entries(linkRec)) {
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
        // D3b-2 步骤6 final closeout-2：权威/影子三层加载后，从关联体重建事件幂等台账。
        // 旧逻辑仅在 561-563 从内联事件重建；triple 权威态内联已迁出，重启后台账恒空，
        // 导致协调器把所有关联体键误判为“台账缺失”。这里以关联体为准补齐，并对
        // 关联体↔内联/关联体↔关联体映射到不同事件的冲突 fail-closed。
        const linkIdem = (link as { idempotency_key?: string | null }).idempotency_key;
        if (linkIdem) {
          const prevIdem = this.idempotencyIndex.get(linkIdem);
          if (prevIdem != null && prevIdem !== link.event_id) {
            throw new StorageError(
              'ERR_STORAGE_CORRUPT',
              `事件幂等键 ${linkIdem} 在关联体与内联/其他关联体上映射到不同事件，拒绝加载`,
            );
          }
          this.idempotencyIndex.set(linkIdem, link.event_id);
        }
      }
      for (const [outerKey, body] of Object.entries(bodyRec)) {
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
      // hardening-2 对齐规则：
      // - 影子并行态（激活前）：每条信封恰好对应"真实内联事件"或"v4 导入存根"之一，
      //   两者不重不缺；内联事件相对顺序与信封顺序一致；存根 seq 与信封 seq 一致。
      // - triple_authoritative 态（完整激活元组声明）：内联已迁出在线命名空间，
      //   信封 = 关联体 ∪ 存根，不再依赖内联事件；在线内联若仍有内容即损坏。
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
        // 权威态且内联确已迁出：有关联信封 = 关联体 ∪ 存根；
        // 另有一类**无关联信封**（family=export 的 exported/imported 纯审计标记，Registry linkKind='none'，
        // has_link_body=false），它们既无 link 也无 stub、也无 body，必须单独计数而不能误判为损坏。
        const envByHasLink = new Map<string, boolean>();
        let linklessCount = 0;
        for (const env of this.envelopes) {
          const hasLink = env.has_link_body === true;
          envByHasLink.set(env.event_id, hasLink);
          if (!hasLink) {
            // hardening-5 P0-2：无关联信封只可能是 family=export 的 exported/imported 纯审计标记，
            // 且 safe 类型/audit_metadata 必须匹配；给 lifecycle/governance/conversation 等伪造
            // has_link_body=false 一律损坏拒绝。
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
        // 影子并行态（或权威声明但内联尚未迁出的 convergeable 中间态——合法性留给 recognize 判）
        if (envIds.size !== inlineIds.length + this.stubs.size) {
          throw new StorageError(
            'ERR_STORAGE_CORRUPT',
            `事件三层信封数 ${envIds.size} ≠ 内联事件 ${inlineIds.length} + 导入存根 ${this.stubs.size}（并集必须恰好闭合）`,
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
      sortedEnvs.forEach((env, i) => {
        if (env.ledger_seq !== i) {
          throw new StorageError('ERR_STORAGE_CORRUPT', `信封 ledger_seq 不连续：第 ${i} 位为 ${env.ledger_seq}`);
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
      // 逐条三层重验（Schema + 交叉一致性）+ 存根 seq 核对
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

    // 候选权威桶（缺失视为空库；逐条严格解析，损坏 fail-closed）
    if (proposalsOnDisk) {
      const rec = this.readJsonFile<Record<string, ProposalRecord>>(PROPOSALS_FILE, {}, true);
      for (const record of Object.values(rec)) {
        this.proposalRecords.set(record.id, ProposalRecordSchema.parse(record));
      }
    }
  }

  private buildMeta(v: WorkView = this.liveView()): StorageMeta {
    const m = v.commit.toMeta();
    // D3a-3-2 P0：普通业务 flush 不得把已存在的激活元组/模式声明清空回 null。
    // 激活字段只由 D3a-3-4 激活协调器写入；这里原样透传加载期读到的 metaActivation，
    // 当前阶段它恒为 null（输出与之前一致），未来激活后普通写也不会抹掉激活代。
    const a = this.metaActivation;
    return {
      generation: m.generation,
      nextEventSeq: m.nextEventSeq,
      nextObjectSeq: v.nextObjectSeq,
      objectSeq: Object.fromEntries(v.objectSeq),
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

  private objectsBySeqOf(v: WorkView): AnyObject[] {
    return Array.from(v.objects.values())
      .map((o) => normalizeLegacyObject(o as unknown as Record<string, unknown>) as AnyObject)
      .sort((a, b) => (v.objectSeq.get(a.id) ?? 0) - (v.objectSeq.get(b.id) ?? 0));
  }

  private objectsBySeq(): AnyObject[] {
    return this.objectsBySeqOf(this.liveView());
  }

  flush(): void {
    // D3b-2 §5.2：擦除维护态普通 flush 派生写一律拒绝（持票事务直接走 commitBuckets，不经 flush）
    this.assertNoErasureMaintenance();
    // hardening P0-4：冻结态（activating/recovery）禁止任何业务落盘
    this.assertBusinessWritable();
    // D3a-3-2 P0：非 inline 稳态不再写在线 event-ledger（即便内存 events 为空也不重建文件）
    const buckets: Bucket[] = ['objects', 'view', 'reminder', 'meta', 'envelopes', 'links', 'bodies', 'stubs', 'proposals'];
    if (this.inlineBucketWritable()) buckets.splice(1, 0, 'events');
    this.commitBuckets(buckets);
  }

  // ── 领域命令：对象 + 事件 + meta 在一个多文件事务内原子提交 ──

  commitDomain(req: DomainCommitRequest): DomainCommitResult {
    // D3a-3-2 hardening P0-3/P0-4：按 ledger_mode 路由，且冻结态全局只读。
    //  - inline_only / validated_shadow：旧内联路径（在线 event-ledger + 三层影子并行写）；
    //  - triple_authoritative：三层原生路径（只写信封/关联/内容体，绝不重建在线内联桶）；
    //  - activating / recovery_required：两条路径都拒绝（assertBusinessWritable 兜底）。
    const mode = this.currentLedgerMode();
    const nativeTriple = isTripleNativeWritableMode(mode);
    if (nativeTriple) {
      this.assertBusinessWritable();
    } else {
      this.assertInlineWritable();
    }
    // D3b-2 §5.2：擦除维护态领域事务一律封锁（阶段执行只允许走持票专用端口）
    this.assertNoErasureMaintenance();
    // 乐观并发（以正式态 generation 为基线；work 是其克隆，值一致）
    if (typeof req.baseGeneration === 'number' && req.baseGeneration !== this.commit.generation) {
      throw new StorageError(
        'ERR_VERSION_CONFLICT',
        `generation 冲突：基线 ${req.baseGeneration}，当前 ${this.commit.generation}`,
      );
    }

    // hardening P0-3：全部预检/分配都在深克隆工作视图上完成，磁盘事务成功前 this.* 零修改
    const work = this.cloneWorkView();

    // 幂等判定（命令 + 领域层指纹）：lookup 与 store 复用同一 canonical 指纹（P0-6）
    const key = req.idempotencyKey;
    const fp = req.fingerprint ?? fingerprintDomainRequest(req);
    if (key) {
      const keyCheck = validateIdempotencyKey(key);
      if (!keyCheck.ok) {
        throw new StorageError(keyCheck.code, '幂等键不合法（' + keyCheck.code + '）：' + keyCheck.reason);
      }
      const lookup = work.commit.idemLookup(key, req.command, fp);
      if (lookup.status === 'erased') {
        throw new StorageError(
          'ERR_CONTENT_ERASED',
          '该命令对应内容已被擦除，拒绝重放复活（erased-command 墓碑）',
        );
      }
      if (lookup.status === 'conflict') {
        throw new StorageError(
          'ERR_IDEMPOTENCY_CONFLICT',
          '幂等键 ' + key + ' 已用于不同的命令或内容，拒绝静默复用',
        );
      }
      if (lookup.status === 'hit') {
        const existEvtId = work.idempotencyIndex.get(key);
        let seq = lookup.record.receipt.seq;
        if (existEvtId) {
          if (nativeTriple) {
            seq = work.envelopes.find((e) => e.event_id === existEvtId)?.ledger_seq ?? seq;
          } else {
            const idx = work.events.findIndex((e) => e.id === existEvtId);
            if (idx >= 0) seq = idx;
          }
        }
        return {
          receipt: work.commit.idemHitReceipt(lookup.record, seq),
          objects: [],
          events: [],
        };
      }
    }

    const outObjects: AnyObject[] = [];
    for (const obj of req.upsertObjects ?? []) {
      const existing = work.objects.get(obj.id);
      if (existing) {
        if (!deepEqual(existing, obj)) {
          throw new StorageError('ERR_ID_CONFLICT', '同 id 内容冲突，拒绝静默覆盖: ' + obj.id);
        }
        continue;
      }
      work.objects.set(obj.id, obj);
      work.objectSeq.set(obj.id, work.nextObjectSeq++);
      outObjects.push(obj);
    }

    // 更新已存在对象（第四纵切）：必须已存在；seq 不变；同内容跳过不记脏
    const updatedObjects: AnyObject[] = [];
    let updatedAny = false;
    for (const obj of req.updateObjects ?? []) {
      const existing = work.objects.get(obj.id);
      const seq = work.objectSeq.get(obj.id);
      if (!existing || seq === undefined) {
        throw new StorageError('ERR_NOT_FOUND', '更新目标不存在: ' + obj.id);
      }
      if (deepEqual(existing, obj)) {
        updatedObjects.push(existing);
        continue;
      }
      work.objects.set(obj.id, obj);
      updatedObjects.push(obj);
      updatedAny = true;
    }

    const outEvents: LedgerEvent[] = [];
    const seqOf = new Map<LedgerEvent, number>(); // 局部 seq，绝不写进事件对象
    // hardening-2 P1：事件幂等键只能映射到唯一事件；不同事件复用既有事件幂等键必须拒绝，
    // 不能静默覆盖 idempotencyIndex（同一 evt.id 重放才允许幂等跳过）。
    const claimEventIdemKey = (idemKey: string | null | undefined, evtId: string): void => {
      if (!idemKey) return;
      const mapped = work.idempotencyIndex.get(idemKey);
      if (mapped != null && mapped !== evtId) {
        throw new StorageError(
          'ERR_IDEMPOTENCY_CONFLICT',
          `事件幂等键 ${idemKey} 已映射到另一条事件 ${mapped}，拒绝被 ${evtId} 静默覆盖`,
        );
      }
      work.idempotencyIndex.set(idemKey, evtId);
    };
    for (const evt of req.appendEvents ?? []) {
      const seq = work.commit.allocEventSeq();
      if (nativeTriple) {
        // 三层原生路径：只投影信封/关联/内容体，绝不写在线内联事件、不建导入存根
        if (work.envelopes.some((e) => e.event_id === evt.id)) {
          throw new StorageError('ERR_ID_CONFLICT', '三层事件信封 id 已存在: ' + evt.id);
        }
        this.ingestTripleOnView(work, evt, seq);
        const projectedLink = work.links.get(evt.id);
        if (projectedLink?.link_status === 'present' && projectedLink.idempotency_key) {
          claimEventIdemKey(projectedLink.idempotency_key, evt.id);
        }
      } else {
        // 旧内联路径：在线事件 + 三层影子并行
        if (work.events.some((e) => e.id === evt.id)) {
          throw new StorageError('ERR_ID_CONFLICT', '事件 id 已存在: ' + evt.id);
        }
        work.events.push(evt);
        this.ingestTripleOnView(work, evt, seq);
        claimEventIdemKey(evt.idempotency_key, evt.id);
      }
      seqOf.set(evt, seq);
      outEvents.push(evt);
    }

    // D3a-1：候选当前态权威记录随本事务 upsert（严格 Schema 再校验，不信任内存副本）
    let proposalChanged = false;
    for (const rec of req.proposalRecords ?? []) {
      const parsed = ProposalRecordSchema.parse(rec);
      work.proposalRecords.set(parsed.id, parsed);
      proposalChanged = true;
    }

    // 全无变化：不推进 generation；但 P0-6：携带幂等键时仍登记台账并随 meta 原子落盘，
    // 保证“无变化命令”重放（含跨重启）也命中同一回执
    if (outObjects.length === 0 && outEvents.length === 0 && !updatedAny && !proposalChanged) {
      const seq = updatedObjects.length ? (work.objectSeq.get(updatedObjects[updatedObjects.length - 1].id) ?? 0) : 0;
      const receipt = work.commit.receipt(seq, { objects: updatedObjects, events: [] }, false);
      if (key) {
        work.commit.idemStore(key, req.command, fp, receipt, req.idempotencyMeta);
        this.commitBuckets(['meta'], work);
        this.swapLiveView(work);
      }
      return { receipt, objects: [], events: [], updatedObjects };
    }

    // 一条领域命令只推进一次 generation
    work.commit.advance();
    const lastSeq = outEvents.length
      ? (seqOf.get(outEvents[outEvents.length - 1]) ?? work.commit.eventSeqHead.last_event_seq ?? 0)
      : outObjects.length
        ? (work.objectSeq.get(outObjects[outObjects.length - 1].id) ?? 0)
        : updatedObjects.length
          ? (work.objectSeq.get(updatedObjects[updatedObjects.length - 1].id) ?? 0)
          : 0;
    const receiptPayload = { objects: [...outObjects, ...updatedObjects], events: outEvents };

    // 幂等台账先入工作视图（随后随 meta 在同一事务落盘）
    let receipt = work.commit.receipt(lastSeq, receiptPayload, true);
    if (key) {
      work.commit.idemStore(key, req.command, fp, receipt, req.idempotencyMeta);
    }

    // 对象 + 事件 + meta + 三层 + 候选桶一次性原子提交（同一 FileTransaction，全部取自 work）
    const dirtyBuckets: Bucket[] = ['objects', 'meta'];
    // 在线内联桶只在旧内联路径写；triple 权威态绝不重建 event-ledger（commitBuckets 亦二次拦截）
    if (!nativeTriple && outEvents.length) dirtyBuckets.push('events');
    if (outEvents.length) dirtyBuckets.push('envelopes', 'links', 'bodies');
    if (proposalChanged) dirtyBuckets.push('proposals');
    this.commitBuckets(dirtyBuckets, work);
    // 磁盘事务成功后一次性交换正式态；任何预检/IO 抛错时 work 被丢弃，this.* 与磁盘都不变
    this.swapLiveView(work);
    receipt = { ...receipt };
    return { receipt, objects: outObjects, events: outEvents, updatedObjects };
  }


  // ── D3a-2-hardening-2：单次原子导入批次（work-state 克隆 + 一个 FileTransaction） ──

  commitImportBatch(req: ImportBatchRequest): ImportBatchResult {
    // hardening P0-4：导入是业务持久化，冻结态（activating/recovery）同样拒绝
    this.assertBusinessWritable();
    // D3b-2 §5.2：擦除维护态禁止导入材料化
    this.assertNoErasureMaintenance();
    // D3a-4-2：存根策略依赖 ledger_mode——
    //   triple 权威态：关联体即对齐凭证，有关联事件不建存根；无关联审计事件既无 link 也无 stub；
    //   影子态：每条导入事件都登记存根（闭合「信封=内联∪存根」），link 同时落盘。
    const importMode = this.currentLedgerMode();
    // P0-3：全部预检/分配在深克隆工作态上完成；磁盘事务成功前 this.* 零修改
    const work = this.cloneWorkView();

    let objectsInserted = 0;
    let objectsChanged = false;
    for (const obj of req.objects) {
      const existing = work.objects.get(obj.id);
      if (existing) {
        if (!deepEqual(existing, obj)) {
          throw new StorageError('ERR_ID_CONFLICT', '导入对象与既有内容冲突，拒绝整批: ' + obj.id);
        }
        continue;
      }
      work.objects.set(obj.id, obj);
      work.objectSeq.set(obj.id, work.nextObjectSeq++);
      objectsInserted += 1;
      objectsChanged = true;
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
      const inlineDup = work.events.find((e) => e.id === eid);
      const existingEnv = work.envelopes.find((e) => e.event_id === eid);
      const existingStub = work.stubs.get(eid);
      if (inlineDup || existingEnv || existingStub) {
        // 内联事件 id 不允许被导入批次占用（即便内容相同也不走导入对齐）
        if (inlineDup || !existingEnv) {
          throw new StorageError('ERR_ID_CONFLICT', '导入事件 id 已被内联账本占用但三层不一致，拒绝整批: ' + eid);
        }
        const existingLink = work.links.get(eid) ?? null;
        const existingBodyId = work.bodyEventIndex.get(eid);
        const existingBody = existingBodyId ? (work.bodiesById.get(existingBodyId) ?? null) : null;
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
            // omitted→present：work 视图内原子替换占位体；信封/存根/关联体不动
            if (!incoming.body || incoming.body.body_status !== 'present') {
              throw new StorageError('ERR_STORAGE_CORRUPT', '内容补全要求 incoming 为 present 内容体: ' + eid);
            }
            if (existingBodyId) work.bodiesById.delete(existingBodyId);
            work.bodiesById.set(incoming.body.body_id, incoming.body);
            work.bodyEventIndex.set(eid, incoming.body.body_id);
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
      const targetSeq = work.commit.allocEventSeq();
      const envelope = MinimalEventEnvelopeSchema.parse({
        ...incoming.envelope,
        ledger_seq: targetSeq,
      });
      work.envelopes.push(envelope);
      if (!envelope.has_link_body) {
        // 无关联信封只可能是 family=export 的 exported/imported 纯审计标记
        if (!isLinklessAuditEnvelope(envelope) || incoming.link || incoming.body) {
          throw new StorageError(
            'ERR_IMPORT_INVALID',
            'has_link_body=false 的导入事件只允许无 link/body 的 exported/imported 纯审计标记: ' + eid,
          );
        }
        // triple 权威态：既无 link 也无 stub（加载期 linklessCount 单独计数）；
        // 影子态：登记存根占位（加载期影子分支按「信封=内联∪存根」闭合）。
        if (importMode !== 'triple_authoritative') {
          work.stubs.set(eid, createImportAlignmentStub(envelope, sourceSeq));
        }
        eventsAppended += 1;
        continue;
      }
      // 有关联的导入事件不进内联账本：
      //   triple 权威态以关联体为对齐凭证，不建存根（否则 link+stub 双重计数）；
      //   影子态仍需存根对齐（闭合「信封=内联∪存根」），link 同时落盘。
      if (importMode !== 'triple_authoritative') {
        work.stubs.set(eid, createImportAlignmentStub(envelope, sourceSeq));
      }
      if (incoming.link) work.links.set(eid, incoming.link);
      if (incoming.body) {
        if (work.bodyEventIndex.has(eid)) {
          throw new StorageError('ERR_STORAGE_CORRUPT', '导入批次内同一事件出现两个内容体: ' + eid);
        }
        work.bodiesById.set(incoming.body.body_id, incoming.body);
        work.bodyEventIndex.set(eid, incoming.body.body_id);
      }
      eventsAppended += 1;
    }

    let proposalCount = 0;
    for (const rec of req.proposalRecords) {
      const parsed = ProposalRecordSchema.parse(rec);
      const existing = work.proposalRecords.get(parsed.id);
      if (existing) {
        if (!deepEqual(existing, parsed)) {
          throw new StorageError('ERR_ID_CONFLICT', '导入候选记录与既有内容冲突，拒绝整批: ' + parsed.id);
        }
        continue;
      }
      work.proposalRecords.set(parsed.id, parsed);
      proposalCount += 1;
    }

    // final-invariant-fix P0-2：落盘前 work 视图的 seq 分配器必须与三层信封闭合
    const workHeadSeq = work.envelopes.reduce(
      (maxSeq, env) => (env.ledger_seq > maxSeq ? env.ledger_seq : maxSeq),
      -1,
    );
    if (work.commit.eventSeqHead.next_event_seq !== workHeadSeq + 1) {
      throw new StorageError(
        'ERR_STORAGE_CORRUPT',
        '导入批次账本序号与三层信封不闭合（分配器 next=' +
          work.commit.eventSeqHead.next_event_seq +
          '，信封 next=' + (workHeadSeq + 1) +
          '），已整批放弃',
      );
    }
    // 补全（omitted→present）是真实状态改变，与新增一样推进一次 generation
    if (objectsInserted > 0 || eventsAppended > 0 || proposalCount > 0 || bodiesRestored > 0) {
      work.commit.advance();
      // 一个多文件事务提交全部桶（注意：不写 events——导入事件不进内联账本）；
      // txn.run 抛错时 work 被丢弃、this.* 与磁盘都保持导入前状态
      const dirty: Bucket[] = ['meta'];
      if (objectsChanged) dirty.push('objects');
      if (eventsAppended > 0) dirty.push('envelopes', 'links', 'bodies', 'stubs');
      // 补全只重写内容体桶（信封/存根/关联体不变）
      if (bodiesRestored > 0) dirty.push('bodies');
      if (proposalCount > 0) dirty.push('proposals');
      this.commitBuckets(dirty, work);
      // 事务成功后一次性交换正式态引用
      this.swapLiveView(work);
    }
    return {
      objects_inserted: objectsInserted,
      events_appended: eventsAppended,
      proposal_records: proposalCount,
      content_bodies_restored: bodiesRestored,
    };
  }

  // ── raw_materials ──

  insertObject(obj: AnyObject): WriteReceipt {
    this.assertBusinessWritable();
    this.assertNoErasureMaintenance();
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
    return this.commit.receipt(seq, obj, true);
  }

  getObject(id: string): AnyObject | null {
    const obj = this.objects.get(id);
    return obj ? (normalizeLegacyObject(obj as unknown as Record<string, unknown>) as AnyObject) : null;
  }

  queryObjects(query: ObjectQuery = {}): AnyObject[] {
    let results = this.objectsBySeq();
    if (query.type) results = results.filter((o) => o.type === query.type);
    if (query.status) results = results.filter((o) => o.status === query.status);
    if (query.source) results = results.filter((o) => o.source === query.source);
    if (query.tags && query.tags.length > 0) {
      results = results.filter((o) => query.tags!.every((t) => o.tags.includes(t)));
    }
    if (query.offset) results = results.slice(query.offset);
    if (query.limit) results = results.slice(0, query.limit);
    return results;
  }

  updateObject(id: string, obj: AnyObject): WriteReceipt {
    this.assertBusinessWritable();
    this.assertNoErasureMaintenance();
    const existing = this.objects.get(id);
    if (!existing) throw new StorageError('ERR_NOT_FOUND', `更新目标不存在: ${id}`);
    const seq = this.objectSeq.get(id) ?? 0;
    if (deepEqual(existing, obj)) {
      return this.commit.receipt(seq, obj, false);
    }
    this.objects.set(id, obj);
    this.commit.advance();
    this.commitBuckets(['objects', 'meta']);
    return this.commit.receipt(seq, obj, true);
  }

  deleteObjectPermanent(id: string): WriteReceipt {
    this.assertBusinessWritable();
    this.assertNoErasureMaintenance();
    if (!this.objects.has(id)) {
      return this.commit.receipt(0, { id }, false, { alreadyAbsent: true });
    }
    this.objects.delete(id);
    this.objectSeq.delete(id); // seq 不回收复用
    this.commit.advance();
    this.commitBuckets(['objects', 'meta']);
    return this.commit.receipt(0, { id }, true);
  }

  getAllObjects(): AnyObject[] {
    return this.objectsBySeq();
  }

  // ── event_ledger (append-only) ──

  appendEvent(
    event: LedgerEvent,
    idem?: { command: string; fingerprint: string },
    proposalRecords?: ProposalRecord[],
  ): WriteReceipt {
    // D3a-3-2 P0：旧内联写入路径模式门控（activating/recovery/triple 权威态拒绝）
    this.assertInlineWritable();
    // D3b-2 §5.2：擦除维护态禁止旧内联事件追加
    this.assertNoErasureMaintenance();
    // 同一 event.id：内容完全一致才幂等，否则视为冲突（append-only 不可改写）
    const sameId = this.events.find((e) => e.id === event.id);
    if (sameId) {
      if (deepEqual(sameId, event)) {
        return this.commit.receipt(this.events.indexOf(sameId), event, false, { existing: true });
      }
      throw new StorageError('ERR_ID_CONFLICT', '同事件 id 内容冲突，拒绝改写: ' + event.id);
    }
    // D3a-1：候选记录先过严格 Schema（不信任调用方内存副本）
    const parsedRecords = (proposalRecords ?? []).map((r) => ProposalRecordSchema.parse(r));
    if (event.idempotency_key) {
      const key = event.idempotency_key;
      const keyCheck = validateIdempotencyKey(key);
      if (!keyCheck.ok) {
        throw new StorageError(keyCheck.code, '幂等键不合法（' + keyCheck.code + '）：' + keyCheck.reason);
      }
      const idemCommand = idem?.command ?? event.event_type;
      // C2（文件端）：兜底指纹改为三层投影（关联 + 内容体），不再把完整内联 payload 当指纹来源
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
          '幂等键 ' + key + ' 已用于不同的命令或内容，拒绝静默复用',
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
      // 事件 + 三层 + 候选桶 + 幂等台账(meta) 在同一事务落盘
      this.commitBuckets([
        'events',
        'meta',
        'envelopes',
        'links',
        'bodies',
        ...(parsedRecords.length ? (['proposals'] as Bucket[]) : []),
      ]);
      return receipt;
    }
    const seq = this.commit.allocEventSeq();
    this.events.push(event);
    this.ingestTriple(event, seq);
    for (const rec of parsedRecords) this.proposalRecords.set(rec.id, rec);
    this.commit.advance();
    this.commitBuckets([
      'events',
      'meta',
      'envelopes',
      'links',
      'bodies',
      ...(parsedRecords.length ? (['proposals'] as Bucket[]) : []),
    ]);
    return this.commit.receipt(seq, event, true);
  }

  /** C2 文件端兜底指纹：对三层投影结果取 canonical SHA-256（信封时间戳不进入指纹） */
  private projectedFingerprint(event: LedgerEvent): string {
    const triple = projectLegacyEvent(event, { ledgerSeq: 0 });
    return checksumOf({
      link: triple.link
        ? { ...triple.link, event_id: null, redacted_at: null, link_status: null }
        : null,
      body: triple.body?.payload ?? null,
    });
  }

  getEventsByObject(objectId: string): LedgerEvent[] {
    return this.events.filter((e) => e.object_id === objectId);
  }

  getAllEvents(): LedgerEvent[] {
    return [...this.events];
  }

  getEventByIdempotencyKey(key: string): LedgerEvent | null {
    const id = this.idempotencyIndex.get(key);
    if (!id) return null;
    return this.events.find((e) => e.id === id) ?? null;
  }

  /**
   * W4 收口 1（三层档案）：按命令幂等键解析**原始对象 id**——内联事件与三层关联体
   * （权威态）都算数。崩溃窗口恢复的重放方必须拿回首次创建的真实对象 id；
   * 只查内联事件在 D3a 升三档后会漏判（内联已迁出、事件体仅存于关联体），
   * 调用方就会把「本次重放新构造、并未入库」的幽灵对象当回执返回。
   * 返回 null = 该键在本仓任何层都解析不到对象身份。
   */
  getObjectIdByIdempotencyKey(key: string): string | null {
    const eventId = this.idempotencyIndex.get(key);
    if (eventId) {
      const inline = this.events.find((e) => e.id === eventId);
      if (inline) return inline.object_id;
      const link = this.links.get(eventId) as { object_id?: string | null } | undefined;
      if (link && typeof link.object_id === 'string' && link.object_id) return link.object_id;
    }
    // 索引缺失时的兜底：直接扫关联体（幂等键在关联体上是权威字段）。
    for (const link of this.links.values()) {
      const candidate = link as { idempotency_key?: string | null; object_id?: string | null };
      if (candidate.idempotency_key === key && typeof candidate.object_id === 'string' && candidate.object_id) {
        return candidate.object_id;
      }
    }
    return null;
  }

  /**
   * D3a-3-2：幂等键全量只读端口（草稿/回执对账用），不再扫 getAllEvents 全事件。
   * 内联键来自 idempotencyIndex；三层关联体上的幂等键（权威态）一并合并去重。
   */
  getIdempotencyKeys(): string[] {
    const keys = new Set<string>(this.idempotencyIndex.keys());
    for (const link of this.links.values()) {
      const k = (link as { idempotency_key?: string | null }).idempotency_key;
      if (k) keys.add(k);
    }
    return [...keys];
  }

  /**
   * D3b-2 步骤6 final closeout-2：仅返回**命令幂等台账**（CommitState.idem，持久化于
   * storage-meta.idem）中的键，不返回事件幂等索引（idempotencyIndex）、也不合并关联体键。
   * 协调器据此识别“事件关联体引用了某键、命令台账却缺该键”的清单漂移
   * （missing_idempotency_key → blocking）；与 getIdempotencyKeys（事件键合并视图）、
   * idempotencyIndex（key→event，重启后从内联+关联体重建）三者职责分离。
   */
  getCommandIdempotencyKeys(): string[] {
    return Object.keys(this.commit.idemEntries());
  }

  /**
   * D3b-2 步骤 7：命令台账键 → 命令类型（只读，不含正文指纹/正文）。
   * 合并活跃台账与已墓碑台账（重放阶段也需取得墓碑命令以幂等识别）。
   */
  getCommandIdempotencyEntries(): { key: string; command: string }[] {
    const out: { key: string; command: string }[] = [];
    for (const [key, rec] of Object.entries(this.commit.idemEntries())) {
      out.push({ key, command: rec.command });
    }
    for (const [key, t] of Object.entries(this.commit.erasedEntries())) {
      if (!out.some((e) => e.key === key)) out.push({ key, command: t.command });
    }
    return out;
  }

  /**
   * D3a-3-2 三层原生写入器（triple_authoritative 唯一合法的在线追加路径）：
   * 只持久化信封/关联/内容体 + meta，**绝不**写在线 event-ledger.json、不触碰 this.events。
   *
   * 入参 triples 必须已由 Registry 语义投影 + 身份物化生成；调用方（未来 D3a-3-4 激活
   * 协调器 / staging 提交器）在调用前**必须显式** assertMaterializationGate(semantics,
   * triples, quarantined)——批次内部自检不能替代含 quarantine 的最终准入闸门。
   * 本方法只做 Schema 复校验、闭合校验、seq 接续与幂等去重。
   */
  appendTriplesNative(triples: EventTriple[]): WriteReceipt {
    this.assertTripleNativeWritable();
    // D3b-2 §5.2：维护态三层原生追加只允许经持票阶段端口，普通写入者封锁
    this.assertNoErasureMaintenance();
    if (!triples.length) {
      return this.commit.receipt(0, { objects: [], events: [] }, false);
    }
    // hardening P0-2：整批 Schema/闭合/seq/ID/body_id/幂等键预检全部在克隆工作视图上完成，
    // 一个 FileTransaction 提交、成功后才一次性交换 live；任何一条非法或 IO 失败，
    // 同实例内存与磁盘都保持提交前状态（游标、三层集合、幂等索引零推进）。
    const work = this.cloneWorkView();
    const startSeq = work.commit.eventSeqHead.next_event_seq;
    // 批次内去重（event_id / body_id / present 幂等键），与已落盘记录一起查重
    const batchEventIds = new Set<string>();
    const batchBodyIds = new Set<string>();
    const batchIdemKeys = new Set<string>();
    for (const tr of triples) {
      // 由统一分配器推进 nextEventSeq，并复核入参 seq 严格接续（调用方负责物化时分配）
      const expectSeq = work.commit.allocEventSeq();
      const envelope = MinimalEventEnvelopeSchema.parse(tr.envelope);
      const eid = envelope.event_id;
      if (batchEventIds.has(eid) || work.envelopes.some((e) => e.event_id === eid)) {
        throw new StorageError('ERR_ID_CONFLICT', '三层事件信封 id 重复或已存在: ' + eid);
      }
      batchEventIds.add(eid);
      if (envelope.ledger_seq !== expectSeq) {
        throw new StorageError('ERR_STORAGE_CORRUPT', '三层原生写入 seq 不接续: ' + eid);
      }
      if (tr.link) {
        const link = EventLinkBodySchema.parse(tr.link);
        if (link.event_id !== eid) {
          throw new StorageError('ERR_EVENT_CORRUPT', '关联体 event_id 与信封不一致: ' + eid);
        }
        work.links.set(eid, link);
        if (link.link_status === 'present' && link.idempotency_key) {
          if (batchIdemKeys.has(link.idempotency_key) || work.idempotencyIndex.has(link.idempotency_key)) {
            throw new StorageError('ERR_IDEMPOTENCY_CONFLICT', '批次内/已存在幂等键重复: ' + link.idempotency_key);
          }
          batchIdemKeys.add(link.idempotency_key);
          work.idempotencyIndex.set(link.idempotency_key, eid);
        }
      }
      if (tr.body) {
        const body = EventBodySchema.parse(tr.body);
        validateTripleConsistency({ envelope, link: tr.link ?? null, body });
        if (batchBodyIds.has(body.body_id) || work.bodiesById.has(body.body_id)) {
          throw new StorageError('ERR_ID_CONFLICT', '内容体 body_id 重复或已存在: ' + body.body_id);
        }
        batchBodyIds.add(body.body_id);
        work.bodiesById.set(body.body_id, body);
        work.bodyEventIndex.set(eid, body.body_id);
      } else {
        validateTripleConsistency({ envelope, link: tr.link ?? null, body: null });
      }
      work.envelopes.push(envelope);
    }
    // 落盘前 work 视图 seq 分配器必须与三层信封闭合
    const workHeadSeq = work.envelopes.reduce(
      (m, e) => (e.ledger_seq > m ? e.ledger_seq : m),
      -1,
    );
    if (work.commit.eventSeqHead.next_event_seq !== workHeadSeq + 1) {
      throw new StorageError('ERR_STORAGE_CORRUPT', '三层原生批次账本序号与信封不闭合，已整批放弃');
    }
    work.commit.advance();
    // 只落三层桶 + meta；请求里绝不含 'events'，commitBuckets 也会二次拦截
    this.commitBuckets(['meta', 'envelopes', 'links', 'bodies'], work);
    this.swapLiveView(work);
    return work.commit.receipt(startSeq + triples.length - 1, { objects: [], events: [] }, true);
  }

  /**
   * D3a-4-1 事件三层 redaction 存储原语（设计 v0.2 §6）。
   *
   * 仅 triple_authoritative 可用（assertTripleNativeWritable）；调用方（未来主进程
   * ErasureCoordinator，@internal）必须先在 getEventTriples() 同一快照上完成
   * planEventRedaction + buildRedactionChanges。本方法只负责：
   *  ① 乐观门：req.expected 必须等于当前账本头，否则 ERR_VERSION_CONFLICT 零写入；
   *  ② 全 no-op（目标全部 already_redacted/target_omitted/nothing_to_redact）：
   *     不克隆、不发起任何文件事务（目录零写入），generation/seq 均不推进；
   *  ③ changed：克隆工作视图 → 纯事务变换（墓碑原地替换 + body_redacted 审计连续
   *     分配 seq）→ generation+1 / next_event_seq+N → 单 FileTransaction 提交
   *     ['meta','envelopes','links','bodies']（若有派生缓存则同事务清 'view'）→
   *     成功后一次性交换 live；任何预检/IO 失败，同实例与重启后都保持提交前状态。
   *
   * 不触碰对象当前态、备份、激活期加密归档（legacy_archive_still_contains 恒 true）；
   * redaction_id 仅调用期关联，不写进任何永久记录（设计 v0.2 §6.4/Q4/Q5）。
   */
  redactEventTriples(req: RedactionStorageRequest, token?: ErasureCapabilityToken): RedactionReceipt {
    this.assertTripleNativeWritable();
    // D3b-2 §5.3 阶段3：维护态 redaction 必须持票并携带冻结批次身份；非维护态保持 D3a-4 随机路径
    const maintenance = this.erasureMaintenance;
    if (maintenance) {
      this.assertErasurePort(token, 'redactEventTriples', maintenance.requestId);
      if (req.erasure_request_ref !== maintenance.requestId) {
        throw new StorageError('ERR_ERASURE_CAPABILITY', 'redaction 请求 erasure_request_ref 与维护绑定不一致');
      }
      if (req.execution_plan_commitment !== maintenance.executionPlanCommitment) {
        throw new StorageError('ERR_ERASURE_CAPABILITY', 'redaction 请求 execution_plan_commitment 与维护绑定 L2 不一致');
      }
      if (!Array.isArray(req.frozen_audit_event_ids)) {
        throw new StorageError('ERR_ERASURE_CAPABILITY', '维护态 redaction 必须携带冻结审计事件 ID 切片 frozen_audit_event_ids');
      }
      // hardening-2 P0-3：redaction_id 必须命中授权批次，frozen 切片与批次授权逐字相等，
      // 持合法端口票据但提交任意批次身份一律 ERR_ERASURE_CAPABILITY。
      const authorizedBatch = maintenance.authority.redaction_batches.find(
        (b) => b.redaction_id === req.redaction_id,
      );
      if (!authorizedBatch) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          '维护态 redaction_id 未命中冻结授权批次（持票也不得提交任意批次身份）',
        );
      }
      const authorizedIds = authorizedBatch.audit_event_ids;
      const frozenIds = req.frozen_audit_event_ids;
      if (frozenIds.length !== authorizedIds.length || frozenIds.some((id, i) => id !== authorizedIds[i])) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          '维护态 redaction 冻结审计事件 ID 切片必须与授权批次 audit_event_ids 逐字相等',
        );
      }
    }
    const { changed } = validateRedactionRequest(req);
    if (maintenance) {
      const frozen = req.frozen_audit_event_ids!;
      if (frozen.length !== changed || frozen.some((id) => !UUID_RE.test(id))) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          `冻结审计事件 ID 切片必须恰好 ${changed} 个合法 UUID，实际 ${frozen.length} 个`,
        );
      }
    }

    const headBefore = {
      generation: this.commit.generation,
      next_event_seq: this.commit.eventSeqHead.next_event_seq,
    };
    const buckets = redactionReceiptBuckets(req.targets);

    // 乐观并发门（设计 §6.2）：基线过期一律整批拒绝，零写入
    if (
      req.expected.generation !== headBefore.generation ||
      req.expected.next_event_seq !== headBefore.next_event_seq
    ) {
      throw new StorageError(
        'ERR_VERSION_CONFLICT',
        `redaction 乐观基线不匹配：expected g${req.expected.generation}/seq${req.expected.next_event_seq}，` +
          `当前 g${headBefore.generation}/seq${headBefore.next_event_seq}`,
      );
    }

    // 规划快照闸门（P0）：任何克隆/事务之前，对全部 targets（含 no-op）与当前
    // 三层状态执行与规划器同源的完整校验。伪造 no-op disposition、三指纹漂移、
    // 错误/空 target_link_id、重复目标一律在此整批拒绝，零写入。
    verifyRedactionRequestAgainstState(
      {
        envelopes: this.envelopes,
        links: this.links,
        bodiesById: this.bodiesById,
        bodyEventIndex: this.bodyEventIndex,
        nextEventSeq: headBefore.next_event_seq,
      },
      req,
    );

    if (changed === 0) {
      // 全 no-op：零事务、零写入、零推进（设计 v0.2 Q1/Q5）
      return {
        redaction_id: req.redaction_id,
        changed: false,
        redacted_event_ids: [],
        already_redacted: buckets.already_redacted,
        target_omitted: buckets.target_omitted,
        nothing_to_redact: buckets.nothing_to_redact,
        audit_event_ids: [],
        audit_event_seqs: [],
        head_before: headBefore,
        head_after: headBefore,
        legacy_archive_still_contains: true,
      };
    }

    // changed 批次：全部预检与变换在克隆工作视图上完成，事务成功后才交换 live
    const work = this.cloneWorkView();
    const applied = applyRedactionChanges(
      {
        envelopes: work.envelopes,
        links: work.links,
        bodiesById: work.bodiesById,
        bodyEventIndex: work.bodyEventIndex,
        nextEventSeq: work.commit.eventSeqHead.next_event_seq,
      },
      req,
    );

    // D3b-2 封板卡跨字段核对：物化审计事件 ID 必须与冻结预分配切片逐项一致，否则整批放弃
    if (maintenance) {
      const want = req.frozen_audit_event_ids!;
      const got = applied.auditEventIds;
      if (got.length !== want.length || got.some((id, i) => id !== want[i])) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          'redaction 物化审计事件 ID 与冻结预分配切片不一致，已整批放弃',
        );
      }
    }
    // 同步工作视图的序号分配器（审计 seq 必须与纯变换分配结果逐条一致）
    for (const seq of applied.auditEventSeqs) {
      const allocated = work.commit.allocEventSeq();
      if (allocated !== seq) {
        throw new StorageError('ERR_STORAGE_CORRUPT', 'redaction 审计序号分配与事务变换不一致，已整批放弃');
      }
    }
    if (work.commit.eventSeqHead.next_event_seq !== applied.nextEventSeq) {
      throw new StorageError('ERR_STORAGE_CORRUPT', 'redaction 批次后账本序号不闭合，已整批放弃');
    }
    work.commit.advance(); // 真实擦除事务：generation +1（设计 v0.2 Q1）

    work.envelopes = applied.envelopes;
    work.links = applied.links;
    work.bodiesById = applied.bodiesById;
    work.bodyEventIndex = applied.bodyEventIndex;

    // §8.4：会话/历史等派生投影不得继续提供已擦内容；同事务失效缓存（仅在曾有缓存时落盘）
    const hadViewCache = work.viewCache.size > 0;
    work.viewCache.clear();

    const bucketsToWrite: Bucket[] = ['meta', 'envelopes', 'links', 'bodies'];
    if (hadViewCache) bucketsToWrite.push('view');
    this.commitBuckets(bucketsToWrite, work);
    this.swapLiveView(work);

    return {
      redaction_id: req.redaction_id,
      changed: true,
      redacted_event_ids: applied.redactedEventIds,
      already_redacted: buckets.already_redacted,
      target_omitted: buckets.target_omitted,
      nothing_to_redact: buckets.nothing_to_redact,
      audit_event_ids: applied.auditEventIds,
      audit_event_seqs: applied.auditEventSeqs,
      head_before: headBefore,
      head_after: {
        generation: work.commit.generation,
        next_event_seq: work.commit.eventSeqHead.next_event_seq,
      },
      legacy_archive_still_contains: true,
    };
  }

  /**
   * D3b-1：绑定擦除阶段能力票据登记处（仅主进程 ErasureCoordinator 在维护期调用，
   * @internal）。不进 StorageAdapter 公共接口、不进 IPC/preload/renderer、不持久化；
   * 协调器中止/完成后整体丢弃 registry，票据不可序列化、重启后必须重新签发。
   */
  bindErasureCapabilityRegistry(registry: ErasureCapabilityRegistry): void {
    // hardening-2：维护绑定存在后禁止偷换 registry，任何 storage 引用都不得绕过维护锁
    if (this.erasureMaintenance) {
      throw new StorageError(
        'ERR_ERASURE_CAPABILITY',
        '擦除维护绑定已存在：禁止替换能力登记处；阶段推进必须走 advanceErasureMaintenance',
      );
    }
    this.erasureCapabilities = registry;
  }

  /**
   * D3b-2 §5.2：绑定擦除维护上下文（唯一同时设置 registry 与维护绑定的入口，@internal）。
   * 绑定后普通业务写全拒，持票阶段端口按绑定核对 L0/L1/L2；不持久化、不进 IPC。
   */
  bindErasureMaintenance(
    registry: ErasureCapabilityRegistry,
    binding: ErasureMaintenanceBinding,
  ): ErasureMaintenanceLease {
    // hardening-2：仅允许“未绑定 → 绑定”；已绑定（含跨 requestId）必须走 advance/unbind，
    // 重新 bind 是偷换 request/phase/stage/槽/承诺的逃生口，一律拒绝。
    if (this.erasureMaintenance || this.erasureMaintenanceLease) {
      throw new StorageError(
        'ERR_ERASURE_CAPABILITY',
        '擦除维护绑定已存在：禁止重复 bind；阶段推进走 advanceErasureMaintenance，结束走持票 unbind',
      );
    }
    this.erasureCapabilities = registry;
    // hardening-3 P0-1：内部持有冻结私有副本，与调用方入参对象（含嵌套 authority）
    // 断绝引用共享；freezeMaintenanceBinding 内部先做严格形状校验
    this.erasureMaintenance = freezeMaintenanceBinding(binding);
    const lease = createErasureMaintenanceLease();
    this.erasureMaintenanceLease = lease;
    return lease;
  }

  /**
   * hardening-2：持租约推进维护绑定（phase/stage/槽/L1/L2/版本）。
   * 必须逐字匹配旧绑定（CAS），requestId/authority 不可变；合法迁移：
   *  - prepared/plan_committed 同相版本推进；
   *  - prepared/plan_committed → committing/business_erased；
   *  - committing 内 stage 沿 business→events→commands→caches 单调向前（可停留重放）；
   *  - D3b-4：committing/caches_and_derivatives_cleared → committed/backups_settled；
   *  - D3b-4：committed 内 stage 沿 backups→archives→quarantine→governance→evidence→journal
   *    单调向前（可停留重放）；journal_committed 封位允许同 stage 切槽。
   */
  advanceErasureMaintenance(
    lease: ErasureMaintenanceLease,
    expected: ErasureMaintenanceBinding,
    patch: ErasureMaintenanceAdvance,
  ): ErasureMaintenanceBinding {
    const current = this.erasureMaintenance;
    if (!current || !this.erasureMaintenanceLease) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', 'advanceErasureMaintenance：当前不存在维护绑定');
    }
    if (lease !== this.erasureMaintenanceLease) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', 'advanceErasureMaintenance：维护租约身份不匹配');
    }
    const casFields: (keyof ErasureMaintenanceBinding)[] = [
      'requestId',
      'phase',
      'currentStage',
      'planBodyCommitment',
      'activeSlot',
      'executionPlanCommitment',
      'executionVersion',
    ];
    for (const f of casFields) {
      if (current[f] !== expected[f]) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          `advanceErasureMaintenance 旧值 CAS 失败（字段 ${String(f)}）：拒绝陈旧/跨请求推进`,
        );
      }
    }
    // hardening-3 P0-1：内部持冻结副本，authority CAS 改结构化深比较
    if (!frozenAuthorityEqual(expected.authority, current.authority)) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', 'advanceErasureMaintenance：授权声明不可变，CAS 失败');
    }
    const next: ErasureMaintenanceBinding = { ...current, ...patch };
    if (next.requestId !== current.requestId || !frozenAuthorityEqual(next.authority, current.authority)) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', 'advanceErasureMaintenance：requestId/authority 不可变');
    }
    // L2 完整冻结执行计划承诺 prepare 后永不变（换计划只能撤回重登）
    if (next.executionPlanCommitment !== current.executionPlanCommitment) {
      throw new StorageError(
        'ERR_ERASURE_CAPABILITY',
        'advanceErasureMaintenance：executionPlanCommitment 在维护期内不可变',
      );
    }
    assertMaintenanceBindingShape(next);
    // hardening-3 P0-2：迁移规则（设计 §2.6/§3.2 冻结）
    const committingOrder = ERASURE_STAGE_BY_PHASE.committing;
    const sameSlotAndL1 =
      next.activeSlot === current.activeSlot && next.planBodyCommitment === current.planBodyCommitment;
    if (next.phase === current.phase && next.currentStage === current.currentStage) {
      // 同相同 stage（重放/版本推进）
      if (current.phase === 'prepared') {
        // prepared 仅允许 begin 带来的版本推进：槽与 L1 承诺必须不变
        if (!sameSlotAndL1) {
          throw new StorageError(
            'ERR_ERASURE_CAPABILITY',
            'prepared 同相推进不得切换 PlanBody 槽或更改 planBodyCommitment',
          );
        }
      } else if (current.phase === 'committing') {
        const committingStages = ERASURE_STAGE_BY_PHASE.committing;
        const finalCommittingStage = committingStages[committingStages.length - 1];
        if (
          current.currentStage === finalCommittingStage
          && next.activeSlot !== current.activeSlot
          && next.planBodyCommitment !== current.planBodyCommitment
          && next.executionVersion === current.executionVersion
        ) {
          // 步骤 7 终点：最后一个 committing 阶段（caches）完成封位——重密封切槽、L1 换为
          // 新槽承诺，但 phase 仍 committing、不进入 committed（D3b-3/4 才推进 phase）。
          // 这是唯一允许的“committing 同 stage 切槽”；其余同 stage 必须全等重放。
        } else if (!sameSlotAndL1 || next.executionVersion !== current.executionVersion) {
          throw new StorageError(
            'ERR_ERASURE_CAPABILITY',
            'committing 同阶段重放必须与当前绑定逐字一致（重密封只能伴随阶段 +1，'
              + '或最后一个 committing 阶段封位）',
          );
        }
      } else {
        // D3b-4：committed 同 stage 只允许两种——逐字重放，或最后一个 committed 阶段
        // （journal_committed）封位时的同 stage 切槽；其余同 stage 一律拒绝。
        const committedStages = ERASURE_STAGE_BY_PHASE.committed;
        const finalCommittedStage = committedStages[committedStages.length - 1];
        if (
          current.currentStage === finalCommittedStage
          && next.activeSlot !== current.activeSlot
          && next.planBodyCommitment !== current.planBodyCommitment
          && next.executionVersion === current.executionVersion
        ) {
          // journal_committed 封位：重密封切槽、L1 换为新槽承诺，phase/stage 不变。
        } else if (!sameSlotAndL1 || next.executionVersion !== current.executionVersion) {
          throw new StorageError(
            'ERR_ERASURE_CAPABILITY',
            'committed 同阶段重放必须与当前绑定逐字一致（重密封只能伴随阶段 +1，'
              + '或最后一个 committed 阶段 journal_committed 封位）',
          );
        }
      }
    } else if (current.phase === 'prepared' && next.phase === 'committing') {
      // journal prepared→committing 翻转只重写 journal、不重密封 PlanBody：
      // 必须恰好落到 business_erased，槽/L1/版本全部不变
      if (next.currentStage !== 'business_erased') {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          `journal 翻转必须落在 business_erased，禁止 prepared 直接进入 ${next.currentStage}`,
        );
      }
      if (!sameSlotAndL1 || next.executionVersion !== current.executionVersion) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          'journal 翻转不重密封 PlanBody：槽、planBodyCommitment、executionVersion 必须不变',
        );
      }
    } else if (current.phase === 'committing' && next.phase === 'committing') {
      // 阶段动作 + 双槽重密封：只能逐格 +1，必须切槽且 L1 变为另一个承诺，版本不变
      const from = committingOrder.indexOf(current.currentStage);
      const to = committingOrder.indexOf(next.currentStage);
      if (from < 0 || to !== from + 1) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          `committing 阶段只能逐格 +1：${current.currentStage} → ${next.currentStage} 非法（禁止跨级/回退）`,
        );
      }
      if (next.activeSlot === current.activeSlot) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          '阶段推进必须伴随双槽重密封：activeSlot 必须切换（a↔b）',
        );
      }
      if (next.planBodyCommitment === current.planBodyCommitment) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          '阶段推进必须伴随重密封：planBodyCommitment 必须变为新槽字节承诺',
        );
      }
      if (next.executionVersion !== current.executionVersion) {
        throw new StorageError('ERR_ERASURE_CAPABILITY', 'committing 阶段推进不得更改 executionVersion');
      }
    } else if (current.phase === 'committing' && next.phase === 'committed') {
      // D3b-4：journal committing→committed 翻转与 prepared→committing 同构——只改 phase，
      // 不重密封 PlanBody，因此必须恰好落在 committed 首阶段 backups_settled，
      // 槽/L1/executionVersion 全部不变（副本组处置尚未开始）。
      if (next.currentStage !== 'backups_settled') {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          `journal 翻转必须落在 backups_settled，禁止 committing 直接进入 ${next.currentStage}`,
        );
      }
      if (!sameSlotAndL1 || next.executionVersion !== current.executionVersion) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          'journal 翻转不重密封 PlanBody：槽、planBodyCommitment、executionVersion 必须不变',
        );
      }
    } else if (current.phase === 'committed' && next.phase === 'committed') {
      // committed 内阶段 +1：与 committing 同规则（逐格、切槽、承诺变）
      const committedOrder = ERASURE_STAGE_BY_PHASE.committed;
      const from = committedOrder.indexOf(current.currentStage);
      const to = committedOrder.indexOf(next.currentStage);
      if (from < 0 || to !== from + 1) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          `committed 阶段只能逐格 +1：${current.currentStage} → ${next.currentStage} 非法（禁止跨级/回退）`,
        );
      }
      if (next.activeSlot === current.activeSlot) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          '阶段推进必须伴随双槽重密封：activeSlot 必须切换（a↔b）',
        );
      }
      if (next.planBodyCommitment === current.planBodyCommitment) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          '阶段推进必须伴随重密封：planBodyCommitment 必须变为新槽字节承诺',
        );
      }
      // D3b-4：committed 允许 executionVersion +1，且仅此一种变化——complete_with_receipt /
      // fail_terminal 终态转移按 D3b-2 §3.5 把请求版本 +1，随后的阶段推进必须能带上这个新
      // 版本，否则 L2 会与请求脱节。门：请求对象必须确已进终态，其余任何理由的版本变动拒绝。
      if (next.executionVersion === current.executionVersion + 1) {
        const req = this.getObject(current.requestId) as Record<string, unknown> | null;
        const status = req && req.type === 'erasure_request' ? req.request_status : null;
        const executionState = req && req.type === 'erasure_request' ? req.execution_state : null;
        // 两种合法理由：终态转移（complete_with_receipt / fail_terminal），或
        // 收敛未完成被标 recovery_required（设计 §6.3：保持维护锁续跑，Receipt 不改 failed）。
        if (status !== 'completed' && status !== 'failed' && executionState !== 'recovery_required') {
          throw new StorageError(
            'ERR_ERASURE_CAPABILITY',
            `committed 阶段 executionVersion +1 只允许伴随终态转移或 recovery_required`
              + `（当前 request_status=${String(status)} / execution_state=${String(executionState)}）`,
          );
        }
      } else if (next.executionVersion !== current.executionVersion) {
        throw new StorageError('ERR_ERASURE_CAPABILITY', 'committed 阶段推进不得更改 executionVersion');
      }
    } else {
      throw new StorageError(
        'ERR_ERASURE_CAPABILITY',
        `维护绑定迁移 ${current.phase}/${current.currentStage} → ${next.phase}/${next.currentStage} 非法`,
      );
    }
    if (next.executionVersion < current.executionVersion) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', 'executionVersion 不允许倒退');
    }
    // hardening-3 P0-1：内部与返回值同为冻结副本，调用方改返回值不影响内部
    this.erasureMaintenance = freezeMaintenanceBinding(next);
    return this.erasureMaintenance;
  }

  /**
   * 维护结束/abort 后整体解绑（票据登记处与绑定上下文同时丢弃）。
   * hardening-2：必须持 bind 签发的同一租约；未绑定/错租约/重复解绑一律拒绝。
   */
  unbindErasureMaintenance(lease: ErasureMaintenanceLease): void {
    const m = this.erasureMaintenance;
    if (!m || !this.erasureMaintenanceLease) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', 'unbindErasureMaintenance：不存在维护绑定，重复解绑拒绝');
    }
    if (lease !== this.erasureMaintenanceLease) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', 'unbindErasureMaintenance：维护租约身份不匹配');
    }
    // hardening-3 P0-3：journal 翻转后只能 resume/repair，committing/committed 持正确 lease 也禁止解绑
    if (m.phase !== 'prepared') {
      throw new StorageError(
        'ERR_ERASURE_PHASE',
        `${m.phase} 维护态禁止解绑：journal 翻转后只能 resume/repair 至收敛，不能中止恢复普通写`,
      );
    }
    // prepared 下仅当 abort 已完成：请求回到 recorded/withdrawn、承诺清空、无 recovery 子态。
    // prepare 状态 CAS 前的 v0 请求（recorded + 承诺本就为 null）视为可安全释放进程内门。
    const req = this.getObject(m.requestId) as Record<string, unknown> | null;
    if (!req || req.type !== 'erasure_request' || req.id !== m.requestId) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', '解绑拒绝：找不到维护绑定对应的擦除请求对象');
    }
    const status = req.request_status;
    if (status !== 'recorded' && status !== 'withdrawn') {
      throw new StorageError(
        'ERR_ERASURE_PHASE',
        '解绑拒绝：请求仍在 processing；prepared 必须先完成 abort_to_recorded/withdrawn',
      );
    }
    if (req.execution_plan_commitment !== null && req.execution_plan_commitment !== undefined) {
      throw new StorageError(
        'ERR_ERASURE_CAPABILITY',
        '解绑拒绝：abort 未完成，execution_plan_commitment 尚未清空',
      );
    }
    if (req.execution_state !== null && req.execution_state !== undefined) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', '解绑拒绝：abort 未完成，请求仍带 recovery 子态');
    }
    this.erasureMaintenance = null;
    this.erasureMaintenanceLease = null;
    this.erasureCapabilities = null;
  }

  /**
   * D3b-4：收敛解绑（committed/journal_committed 之后的唯一解锁口）。
   *
   * 与 unbindErasureMaintenance（prepared→abort 专用）严格分离：committed 期的解锁
   * 必须证明“已收口”，因此三条硬门缺一不可：
   *  1. 持 bind 签发的同一租约（身份相等，跨进程/复制品无效）；
   *  2. 绑定已推进到 committed/journal_committed——即 journal_committed 阶段已封位；
   *  3. 请求对象已进终态（completed/failed）——processing 或 completed+recovery_required
   *     一律拒绝解锁（设计 §6.3：重验不过必须保持维护锁并 resume 收敛）。
   *
   * 文件侧（journal/PlanBody 密文槽与 DEK）由主进程协调器负责吊销与物理删除；
   * 存储端只认阶段与终态这两个可核验事实，不重复持有 journal 文件名。
   */
  releaseConvergedErasureMaintenance(
    lease: ErasureMaintenanceLease,
    req: { converged_at: string },
  ): void {
    const m = this.erasureMaintenance;
    if (!m || !this.erasureMaintenanceLease) {
      throw new StorageError(
        'ERR_ERASURE_CAPABILITY',
        'releaseConvergedErasureMaintenance：不存在维护绑定，重复解锁拒绝',
      );
    }
    if (lease !== this.erasureMaintenanceLease) {
      throw new StorageError(
        'ERR_ERASURE_CAPABILITY',
        'releaseConvergedErasureMaintenance：维护租约身份不匹配',
      );
    }
    if (typeof req?.converged_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(req.converged_at)) {
      throw new StorageError('ERR_PAYLOAD', 'converged_at 必须是 UTC ISO datetime');
    }
    if (m.phase !== 'committed' || m.currentStage !== 'journal_committed') {
      throw new StorageError(
        'ERR_ERASURE_PHASE',
        `收敛解锁仅在 committed/journal_committed（当前 ${m.phase}/${m.currentStage}）；`
          + '其它阶段只允许 resume 续跑收敛',
      );
    }
    const obj = this.getObject(m.requestId) as Record<string, unknown> | null;
    if (!obj || obj.type !== 'erasure_request' || obj.id !== m.requestId) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', '收敛解锁拒绝：找不到维护绑定对应的擦除请求对象');
    }
    const status = obj.request_status;
    if (status !== 'completed' && status !== 'failed') {
      throw new StorageError(
        'ERR_ERASURE_PHASE',
        `收敛解锁拒绝：请求尚未收口（request_status=${String(status)}），维护锁保持`,
      );
    }
    if (status === 'completed' && obj.execution_state === 'recovery_required') {
      throw new StorageError(
        'ERR_ERASURE_PHASE',
        '收敛解锁拒绝：completed+recovery_required 必须保持维护锁续跑（Receipt 不改 failed）',
      );
    }
    this.erasureMaintenance = null;
    this.erasureMaintenanceLease = null;
    this.erasureCapabilities = null;
  }

  /**
   * D3b-2 §5.2：维护态普通业务写封锁门。绑定擦除维护后，一切普通业务持久化端口
   * （commitDomain/appendTriplesNative/import/对象直写/appendEvent/reminder/gc/clear/
   * forceReset/abortActivation/flush 等）一律 ERR_ERASURE_IN_PROGRESS；读端口与纯内存
   * view-cache 刻意不走此门。错误只带 request_id/phase，绝不回显计划内容。
   */
  private assertNoErasureMaintenance(): void {
    const m = this.erasureMaintenance;
    if (m) {
      throw new StorageError(
        'ERR_ERASURE_IN_PROGRESS',
        `擦除维护态进行中（request_id=${m.requestId}，phase=${m.phase}），普通业务持久化端口一律拒绝；` +
          '请走持票协调器端口或等待维护结束',
      );
    }
  }

  /**
   * D3b-2 §5.1/§5.3：持票端口核验门。维护绑定下票据必须同时通过
   * L0（request/phase/port 成员）+ L1（槽字节承诺/活动槽）+ L2（执行承诺/版本），
   * 缺失/已吊销/任一不符一律 ERR_ERASURE_CAPABILITY。
   */
  private assertErasurePort(
    token: ErasureCapabilityToken | undefined,
    port: ErasureCapabilityPort,
    requestId: string,
  ): ErasureMaintenanceBinding {
    const m = this.erasureMaintenance;
    if (!m) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', `端口 ${port} 仅在擦除维护绑定后可用`);
    }
    if (requestId !== m.requestId) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', `端口 ${port} 请求 ID 与维护绑定不一致`);
    }
    // hardening-2 P0-1：唯一封闭 stage→port 允许表 + stage↔phase 归属同时核验；
    // committing 内阶段 2/3/4/5 端口严格隔离，committed 六端口本片不可达。
    // 票据“带了该端口”不构成放行理由。
    if (!stageMatchesPhase(m.phase, m.currentStage) || !isPortAllowedInStage(m.currentStage, port)) {
      throw new StorageError(
        'ERR_ERASURE_CAPABILITY',
        `端口 ${port} 在维护阶段 ${m.phase}/${m.currentStage} 不允许调用（阶段→端口允许表封闭）`,
      );
    }
    if (
      !token ||
      !this.erasureCapabilities ||
      !this.erasureCapabilities.verify(token, {
        requestId: m.requestId,
        phase: m.phase,
        port,
        expectPlanBodyCommitment: m.planBodyCommitment,
        expectActiveSlot: m.activeSlot,
        expectExecutionPlanCommitment: m.executionPlanCommitment,
        expectExecutionVersion: m.executionVersion,
      })
    ) {
      throw new StorageError(
        'ERR_ERASURE_CAPABILITY',
        `端口 ${port} 阶段能力票据核验失败：缺失/已吊销，或 request/phase/port/L1/L2 不匹配`,
      );
    }
    return m;
  }

  /**
   * D3b-1 对象物理擦除存储原语（设计 v0.2.1 §3.1/§7）。
   *
   * 仅 triple_authoritative + 持有效阶段能力票据（request 绑定、phase='committing'、
   * port='eraseDomainObjects'）可用。本方法只负责：
   *  ① 能力门：未绑定 registry / 同形伪造 / 跨请求 / 跨阶段 / 错端口 → ERR_ERASURE_CAPABILITY；
   *  ② 乐观门：req.expected 必须等于当前账本头，否则 ERR_VERSION_CONFLICT 零写入；
   *  ③ 全 no-op（对象/候选/reminder 全缺失且无引用解除）：不克隆、不发起文件事务，
   *     generation/seq 均不推进；
   *  ④ changed：克隆工作视图 → 纯事务变换（物理删除 + 幸存对象引用解除 + 至多一条
   *     erasure_references_unlinked 审计三层）→ generation+1 / next_event_seq 至多+1 →
   *     单 FileTransaction 提交必要桶集合 → 成功后一次性交换 live。
   *
   * 不删除任何事件信封/内容体/关联体（事件层 redaction 是独立阶段事务）、不立对象墓碑、
   * 不碰 DEK/journal/激活归档；绝不写 'bodies' 与在线 'events' 桶。
   * 任何预检/IO 失败，同实例与重启后都保持提交前状态（generation/seq/集合零推进）。
   *  ⑤ 成功重放（hardening）：对象事务已提交后崩溃、协调器重放同一阶段时，
   *     recognizeCompletedErasure 在乐观门前凭完成凭证（同 request 同 plan_commitment 的
   *     erasure_references_unlinked 事件）零写入收敛，返回 replayed=true、head 不推进；
   *     同 request 异计划 ERR_ERASURE_PLAN_CONFLICT，无凭证且目标缺失走 ERR_NOT_FOUND。
   */
  eraseDomainObjects(req: EraseDomainObjectsRequest, token: ErasureCapabilityToken): EraseDomainObjectsReceipt {
    this.assertTripleNativeWritable();
    const maintenance = this.erasureMaintenance;
    if (maintenance) {
      // D3b-2 §5.1：维护态票据核对 L0+L1+L2，并强制携带冻结业务审计事件 ID
      this.assertErasurePort(token, 'eraseDomainObjects', req.erasure_request_id);
      // hardening-2 P0-3：frozen_audit_event_id 必须逐字等于授权声明 business_audit_event_id，
      // 仅 UUID 形状合法不构成授权（持票传任意 UUID 一律拒绝）。
      if (req.frozen_audit_event_id !== maintenance.authority.business_audit_event_id) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          '维护态对象擦除 frozen_audit_event_id 必须逐字等于授权声明 business_audit_event_id',
        );
      }
    } else {
      // D3b-1 既有行为：非维护态仅做 L0 票据核验（早期测试/路径依赖，行为保持不变）
      const registry = this.erasureCapabilities;
      if (
        !registry ||
        !registry.verify(token, {
          requestId: req.erasure_request_id,
          phase: 'committing',
          port: 'eraseDomainObjects',
        })
      ) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          '对象擦除端口缺少有效阶段能力票据：未绑定登记处，或票据 request/phase/port 不匹配',
        );
      }
    }
    validateEraseDomainObjectsRequest(req);

    const headBefore = {
      generation: this.commit.generation,
      next_event_seq: this.commit.eventSeqHead.next_event_seq,
    };

    // 崩溃重放识别（零 IO，读 live 视图）：对象事务已提交、协调器阶段位未推进时重启，
    // 同 request 同计划的重放必须在乐观门之前收敛——此时入参 expected 可能是提交前旧头，
    // 不能被乐观门挡下；命中完成凭证即零写入返回稳定完成结果（head 不推进）。
    const live = this.liveView();
    const replay = recognizeCompletedErasure(
      {
        objects: live.objects,
        objectSeq: live.objectSeq,
        proposalRecords: live.proposalRecords,
        reminderState: live.reminderState,
        envelopes: live.envelopes,
        links: live.links,
        bodiesById: live.bodiesById,
        bodyEventIndex: live.bodyEventIndex,
        nextEventSeq: headBefore.next_event_seq,
      },
      req,
      headBefore,
    );
    if (replay) {
      // 维护态重放也必须核对冻结业务审计事件 ID：完成凭证必须正是预分配的那一条
      if (maintenance && replay.audit_event_id !== req.frozen_audit_event_id!) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          '对象擦除重放完成凭证事件 ID 与冻结 business_audit_event_id 不一致',
        );
      }
      return replay;
    }

    if (
      req.expected.generation !== headBefore.generation ||
      req.expected.next_event_seq !== headBefore.next_event_seq
    ) {
      throw new StorageError(
        'ERR_VERSION_CONFLICT',
        `对象擦除乐观基线不匹配：expected g${req.expected.generation}/seq${req.expected.next_event_seq}，` +
          `当前 g${headBefore.generation}/seq${headBefore.next_event_seq}`,
      );
    }

    // 规划快照闸门（克隆/事务之前对 live 状态执行）：目标存在性、治理对象禁删、
    // 重算入向引用闭包（blocking/指令 canonical 比对）、审计草稿白名单。
    const gate = verifyErasurePlanAgainstState(
      {
        objects: this.objects,
        objectSeq: this.objectSeq,
        proposalRecords: this.proposalRecords,
        reminderState: this.reminderState,
        envelopes: this.envelopes,
        links: this.links,
        bodiesById: this.bodiesById,
        bodyEventIndex: this.bodyEventIndex,
        nextEventSeq: headBefore.next_event_seq,
      },
      req,
    );

    const actualWork =
      req.object_ids.length > 0 ||
      req.proposal_ids.length > 0 ||
      gate.removedReminderKeys.length > 0 ||
      gate.count > 0;
    if (!actualWork) {
      // 维护态阶段2 携带冻结审计 ID 却零实际工作 = 计划漂移，禁止空提交
      if (maintenance) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          '维护态对象擦除批次零实际工作但携带冻结审计事件 ID，计划漂移，拒绝空提交',
        );
      }
      // 全 no-op：零事务、零写入、零推进
      return {
        erasure_request_id: req.erasure_request_id,
        changed: false,
        replayed: false,
        deleted_object_ids: [],
        deleted_proposal_ids: [],
        removed_reminder_keys: [],
        unlinked_reference_count: 0,
        audit_event_id: null,
        audit_event_seq: null,
        head_before: headBefore,
        head_after: headBefore,
      };
    }

    // changed 批次：全部预检与变换在克隆工作视图上完成，事务成功后才交换 live
    const work = this.cloneWorkView();
    const applied = applyDomainObjectErasure(
      {
        objects: work.objects,
        objectSeq: work.objectSeq,
        proposalRecords: work.proposalRecords,
        reminderState: work.reminderState,
        envelopes: work.envelopes,
        links: work.links,
        bodiesById: work.bodiesById,
        bodyEventIndex: work.bodyEventIndex,
        nextEventSeq: work.commit.eventSeqHead.next_event_seq,
      },
      req,
    );

    // 同步工作视图序号分配器（至多一条审计三层）
    if (applied.auditEventSeq != null) {
      const allocated = work.commit.allocEventSeq();
      if (allocated !== applied.auditEventSeq) {
        throw new StorageError('ERR_STORAGE_CORRUPT', '对象擦除审计序号分配与事务变换不一致，已整批放弃');
      }
    }
    if (work.commit.eventSeqHead.next_event_seq !== applied.nextEventSeq) {
      throw new StorageError('ERR_STORAGE_CORRUPT', '对象擦除批次后账本序号不闭合，已整批放弃');
    }
    // 封板卡跨字段核对：物化的业务审计事件 ID 必须逐字等于预分配 business_audit_event_id
    if (maintenance && applied.auditEventId !== req.frozen_audit_event_id!) {
      throw new StorageError(
        'ERR_ERASURE_CAPABILITY',
        '对象擦除物化审计事件 ID 与冻结 business_audit_event_id 不一致，已整批放弃',
      );
    }
    work.commit.advance(); // 真实擦除事务：generation +1

    work.objects = applied.objects;
    work.objectSeq = applied.objectSeq;
    work.proposalRecords = applied.proposalRecords;
    work.reminderState = applied.reminderState;
    work.envelopes = applied.envelopes;
    work.links = applied.links;
    work.bodiesById = applied.bodiesById;
    work.bodyEventIndex = applied.bodyEventIndex;

    // 派生投影不得继续提供已删对象/已解除关系；同事务失效缓存（仅在曾有缓存时落盘）
    const hadViewCache = work.viewCache.size > 0;
    work.viewCache.clear();

    // 必要桶集合：绝不写 'bodies'（本端口不触碰内容体），triple 态 'events' 有二次拦截
    const bucketsToWrite: Bucket[] = ['meta'];
    if (applied.deletedObjectIds.length > 0 || applied.touchedObjectIds.length > 0) {
      bucketsToWrite.push('objects');
    }
    if (applied.auditEventId != null) {
      bucketsToWrite.push('envelopes', 'links');
    }
    if (applied.deletedProposalIds.length > 0) bucketsToWrite.push('proposals');
    if (applied.removedReminderKeys.length > 0) bucketsToWrite.push('reminder');
    if (hadViewCache) bucketsToWrite.push('view');
    this.commitBuckets(bucketsToWrite, work);
    this.swapLiveView(work);

    return {
      erasure_request_id: req.erasure_request_id,
      changed: true,
      replayed: false,
      deleted_object_ids: applied.deletedObjectIds,
      deleted_proposal_ids: applied.deletedProposalIds,
      removed_reminder_keys: applied.removedReminderKeys,
      unlinked_reference_count: applied.unlinkedReferenceCount,
      audit_event_id: applied.auditEventId,
      audit_event_seq: applied.auditEventSeq,
      head_before: headBefore,
      head_after: {
        generation: work.commit.generation,
        next_event_seq: work.commit.eventSeqHead.next_event_seq,
      },
    };
  }

  /**
   * D3b-2 §3.3/§5.3：ErasureRequest 状态推进端口（持票，@internal 不进 IPC）。
   * 纯函数 buildErasureRequestStatusUpdate 完成 CAS/状态机校验并产出对象补丁与一条
   * 原生治理三层草稿；存储端在克隆工作视图上一次性提交 对象 + 信封 + 关联体 + meta，
   * generation+1、seq+1；治理事件 ID 逐字消费预分配值，绝不追加第二条。
   */
  updateErasureRequestStatus(
    req: UpdateErasureRequestStatusRequest,
    token: ErasureCapabilityToken,
  ): WriteReceipt {
    this.assertTripleNativeWritable();
    const maintenance = this.erasureMaintenance;
    if (!maintenance) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', 'updateErasureRequestStatus 仅在擦除维护绑定后持票可用');
    }
    this.assertErasurePort(token, 'updateErasureRequest', maintenance.requestId);
    if (req.erasure_request_id !== maintenance.requestId) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', '状态推进请求 ID 与维护绑定不一致');
    }
    if (req.expected_execution_version !== maintenance.executionVersion) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', '状态推进 expected_execution_version 与票据 L2 版本不一致');
    }
    // D3b-2 §3.3/§3.4/§5.3：状态转移必须与维护阶段匹配——
    // begin_processing/abort_* 仅 prepared；set/clear_recovery 仅 committing；
    // committing 之后禁止 abort（验收 #8），违反稳定 ERR_ERASURE_PHASE 零写入。
    assertTransitionAllowedInPhase(maintenance.phase, req.transition.kind);
    // hardening-2 P0-3：begin/abort 事件 ID 逐字命中预分配授权；recovery 不产生事件必须为 null
    const authority = maintenance.authority;
    const authorizedEventId =
      req.transition.kind === 'begin_processing'
        ? authority.request_processing_event_id
        : req.transition.kind === 'abort_to_recorded'
          ? authority.abort_recorded_event_id
          : req.transition.kind === 'abort_to_withdrawn'
            ? authority.abort_withdrawn_event_id
            : req.transition.kind === 'complete_with_receipt'
              ? authority.request_completed_event_id
              : req.transition.kind === 'fail_terminal'
                ? authority.request_failed_event_id
                : null;
    if (authorizedEventId !== null) {
      if (req.audit_event_id !== authorizedEventId) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          `状态转移 ${req.transition.kind} 的 audit_event_id 必须逐字等于预分配授权事件 ID`,
        );
      }
    } else if (req.audit_event_id !== null) {
      throw new StorageError(
        'ERR_ERASURE_CAPABILITY',
        'set_recovery/clear_recovery 不产生治理事件，audit_event_id 必须为 null',
      );
    }
    const current = this.objects.get(req.erasure_request_id);
    if (!current) {
      throw new StorageError('ERR_NOT_FOUND', '状态推进目标 erasure_request 不存在: ' + req.erasure_request_id);
    }
    // 纯函数完成 CAS/状态机校验，产出对象补丁与治理三层草稿（非法转移/陈旧版本在此抛出）
    const update = buildErasureRequestStatusUpdate(current, req);

    const work = this.cloneWorkView();
    const merged = AnyObjectSchema.parse({ ...current, ...update.patch }) as AnyObject;
    work.objects.set(req.erasure_request_id, merged);

    // hardening-2 P0-3：recovery 子态切换是无事件的请求当前态更新——
    // 不 allocEventSeq、不建信封/关联体；generation+1（乐观并发基线推进）、seq+0。
    if (update.triple === null) {
      work.commit.advance();
      this.commitBuckets(['meta', 'objects'], work);
      this.swapLiveView(work);
      const seqNo = work.commit.eventSeqHead.last_event_seq ?? 0;
      return work.commit.receipt(seqNo, { objects: [merged], events: [] }, true);
    }

    const draftEnv = UnsequencedEventDraftSchema.parse(update.triple.envelope);
    const eid = draftEnv.event_id;
    if (work.envelopes.some((e) => e.event_id === eid)) {
      throw new StorageError('ERR_ID_CONFLICT', '状态推进治理事件信封 id 已存在: ' + eid);
    }
    if (!update.triple.link) {
      throw new StorageError('ERR_EVENT_CORRUPT', '状态推进治理事件必须携带关联体');
    }
    const seq = work.commit.allocEventSeq();
    const envelope = MinimalEventEnvelopeSchema.parse({ ...draftEnv, ledger_seq: seq });
    const link = EventLinkBodySchema.parse(update.triple.link);
    validateTripleConsistency({ envelope, link, body: null });
    work.envelopes.push(envelope);
    work.links.set(eid, link);
    const maxSeq = work.envelopes.reduce((m, e) => (e.ledger_seq > m ? e.ledger_seq : m), -1);
    if (work.commit.eventSeqHead.next_event_seq !== maxSeq + 1) {
      throw new StorageError('ERR_STORAGE_CORRUPT', '状态推进批次账本序号不闭合，已整批放弃');
    }
    work.commit.advance(); // 真实状态推进事务：generation +1
    this.commitBuckets(['meta', 'objects', 'envelopes', 'links'], work);
    this.swapLiveView(work);
    return work.commit.receipt(seq, { objects: [merged], events: [] }, true);
  }

  /**
   * D3b-2 §4.4/§5.3：持票清理 view-cache 等派生缓存。纯缓存操作：不写 meta、
   * 不推进 generation/seq、不产生事件；已空时合法 no-op（阶段2/5 重放幂等）。
   * session_projection/derived_index/export_cache/coordinator_temp 属主进程侧枚举，
   * 存储端只核验并清理自身 view-cache。
   */
  clearCachesAndDerivatives(
    req: ClearCachesAndDerivativesRequest,
    token: ErasureCapabilityToken,
  ): ClearCachesAndDerivativesReceipt {
    this.assertTripleNativeWritable();
    const maintenance = this.erasureMaintenance;
    if (!maintenance) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', 'clearCachesAndDerivatives 仅在擦除维护绑定后持票可用');
    }
    this.assertErasurePort(token, 'clearCachesAndDerivatives', maintenance.requestId);
    if (req.erasure_request_id !== maintenance.requestId) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', '缓存清理请求 ID 与维护绑定不一致');
    }
    if (req.expected_execution_version !== maintenance.executionVersion) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', '缓存清理 expected_execution_version 与票据 L2 版本不一致');
    }
    const had = this.viewCache.size > 0;
    if (!had) {
      return { erasure_request_id: req.erasure_request_id, cleared: [], changed: false };
    }
    const work = this.cloneWorkView();
    work.viewCache.clear();
    // 只落 view 缓存文件：不写 meta、不推进 generation/seq、不产生事件
    this.commitBuckets(['view'], work);
    this.swapLiveView(work);
    return { erasure_request_id: req.erasure_request_id, cleared: ['view_cache'], changed: true };
  }

  /**
   * D3b-4 §6.5 阶段 9（governance_self_cleaned）：治理闭包自清理。
   *
   * 擦除请求自身的治理事件（created/updated 等）里带着 subject_ref / reason 等可重新
   * 关联到人的内容；只擦业务对象不算擦干净。这里按 **prepare 冻结的事件 ID 切片**
   * 精确替换这些事件的关联体与内容体为墓碑，并同时抹掉请求对象当前态的可擦字段。
   *
   * 三条硬约束（任一不满足即 ERR_ERASURE_CAPABILITY，零写入）：
   *  - 事件 ID 切片必须与 authority.governance_self_cleanup_event_ids **逐字相等**
   *    （持合法票据也不得提交任意事件集）；
   *  - 事件必须确属本请求（关联体 governance.erasure_request_ref === 本 requestId）；
   *  - 已在墓碑态（重放）零写入幂等，不重复改写。
   *
   * 不产生任何审计事件：本阶段再写"擦了哪些事件 ID"的事件等于把身份重新写回账本，
   * 收口事实由永久 ErasureCompletionReceipt 承担。
   */
  selfCleanErasureGovernanceEvents(
    req: SelfCleanGovernanceRequest,
    token: ErasureCapabilityToken,
  ): SelfCleanGovernanceReceipt {
    this.assertTripleNativeWritable();
    const maintenance = this.erasureMaintenance;
    if (!maintenance) {
      throw new StorageError(
        'ERR_ERASURE_CAPABILITY',
        'selfCleanErasureGovernanceEvents 仅在擦除维护绑定后持票可用',
      );
    }
    this.assertErasurePort(token, 'selfCleanGovernanceEvents', maintenance.requestId);
    if (req.erasure_request_id !== maintenance.requestId) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', '治理自清理请求 ID 与维护绑定不一致');
    }
    if (req.expected_execution_version !== maintenance.executionVersion) {
      throw new StorageError('ERR_ERASURE_CAPABILITY', '治理自清理 expected_execution_version 与票据 L2 版本不一致');
    }
    if (typeof req.now !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(req.now)) {
      throw new StorageError('ERR_PAYLOAD', '治理自清理 now 必须是 UTC ISO datetime');
    }
    const frozen = maintenance.authority.governance_self_cleanup_event_ids;
    const given = req.frozen_event_ids;
    if (!Array.isArray(given) || given.length !== frozen.length || given.some((id, i) => id !== frozen[i])) {
      throw new StorageError(
        'ERR_ERASURE_CAPABILITY',
        '治理自清理事件 ID 切片必须与冻结授权切片逐字相等（不得提交任意事件集）',
      );
    }
    const current = this.objects.get(req.erasure_request_id);
    if (!current || current.type !== 'erasure_request') {
      throw new StorageError('ERR_NOT_FOUND', '治理自清理目标 erasure_request 不存在');
    }
    const clearable = (current as Record<string, unknown>);
    const stateCleared =
      clearable.subject_ref === null &&
      clearable.reason === null &&
      clearable.scope_snapshot === null;

    // ── 账实核对：逐个冻结 ID 判定 present / already_redacted ──
    const toRedact: string[] = [];
    let alreadyRedacted = 0;
    for (const eid of given) {
      const link = this.links.get(eid);
      const envelope = this.envelopes.find((e) => e.event_id === eid);
      if (!envelope || !link) {
        throw new StorageError(
          'ERR_EVENT_CORRUPT',
          '治理自清理目标信封或关联体缺失（冻结切片与现场不符）：' + eid,
        );
      }
      if (link.link_status === 'redacted') {
        alreadyRedacted += 1;
        continue;
      }
      // 只允许本请求自身的治理支系（判别式与 kernel locateGovernanceSelfCleanup 同源：
      // governance 支系 + governance_kind=erasure_request + object_id=本请求）；
      // 其它支系一律拒绝，防止冻结切片被换成语义无关事件
      const present = link as {
        link_kind: string;
        governance_kind?: unknown;
        object_id?: unknown;
      };
      if (
        present.link_kind !== 'governance' ||
        present.governance_kind !== 'erasure_request' ||
        present.object_id !== req.erasure_request_id
      ) {
        throw new StorageError(
          'ERR_ERASURE_CAPABILITY',
          '治理自清理目标不是本请求的治理事件（link_kind/governance_kind/object_id 不符）：' + eid,
        );
      }
// 体已 redacted/omitted_by_export 是允许的常态——此时只剩关联体还带身份，必须抹；
      // 体在场则与关联体一起替换为墓碑（与 redaction 路径同构）。
      toRedact.push(eid);
    }

    if (toRedact.length === 0 && stateCleared) {
      return {
        erasure_request_id: req.erasure_request_id,
        redacted_event_ids: [],
        already_redacted_event_ids: alreadyRedacted,
        request_state_cleared: true,
        changed: false,
      };
    }

    const work = this.cloneWorkView();
    const redacted: string[] = [];
    for (const eid of toRedact) {
      const link = work.links.get(eid);
      const bodyId = work.bodyEventIndex.get(eid);
      const presentLink = link as {
        link_kind: string;
        event_type: string;
        [k: string]: unknown;
      };
      work.links.set(
        eid,
        RedactedEventLinkSchema.parse({
          link_kind: presentLink.link_kind,
          link_status: 'redacted',
          event_id: eid,
          event_type: presentLink.event_type,
          redacted_at: req.now,
          tombstone_token:
            (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.() ??
            'tomb-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10),
        }),
      );
      if (bodyId) {
        const body = work.bodiesById.get(bodyId);
        if (body && body.body_status === 'present') {
          work.bodiesById.set(
            bodyId,
            RedactedEventBodySchema.parse({
              body_id: body.body_id,
              event_id: eid,
              body_kind: body.body_kind,
              source_schema_version: body.source_schema_version,
              created_at: body.created_at,
              redacted_at: req.now,
              payload: null,
              content_sha256: null,
            }),
          );
        }
      }
      redacted.push(eid);
    }
    const patched = AnyObjectSchema.parse({
      ...clearable,
      subject_ref: null,
      reason: null,
      scope_snapshot: null,
    }) as AnyObject;
    work.objects.set(req.erasure_request_id, patched);
    // 无事件事务：generation+1（推进乐观并发基线）、seq+0
    work.commit.advance();
    this.commitBuckets(['meta', 'objects', 'links', 'bodies'], work);
    this.swapLiveView(work);
    return {
      erasure_request_id: req.erasure_request_id,
      redacted_event_ids: redacted,
      already_redacted_event_ids: alreadyRedacted,
      request_state_cleared: true,
      changed: true,
    };
  }

  // ── D3a-1 事件三层读取端口（默认只见信封；不提供按 body_id 通用取正文）──

  /** 组装某条事件的三层（link/body 缺失时如实为 null；redacted 记录本身保留） */
  private assembleTriple(envelope: MinimalEventEnvelope): EventTriple {
    const link = this.links.get(envelope.event_id) ?? null;
    const bodyId = this.bodyEventIndex.get(envelope.event_id);
    const body = bodyId ? (this.bodiesById.get(bodyId) ?? null) : null;
    return { envelope, link, body } as EventTriple;
  }

  getEventTriples(): EventTriple[] {
    return this.envelopes.map((env) => this.assembleTriple(env));
  }

  getEventTriplesByObject(objectId: string): EventTriple[] {
    const out: EventTriple[] = [];
    for (const env of this.envelopes) {
      const link = this.links.get(env.event_id);
      // 关联体被擦除（redacted）后不再匹配任何对象——切断"发生在谁身上"
      if (!link || link.link_status !== 'present') continue;
      if ((link as { object_id?: string }).object_id === objectId) {
        out.push(this.assembleTriple(env));
      }
    }
    return out;
  }

  /**
   * D3a-3-2 hardening-3 P0-1/P1：会话/UI 列表读模型（裁剪 DTO，无正文/哈希/治理关系）。
   */
  getSessionEventViews(): SessionEventTriple[] {
    return projectTriplesForSession(this.getEventTriples());
  }

  getSessionEventViewsByObject(objectId: string): SessionEventTriple[] {
    return projectTriplesForSession(this.getEventTriplesByObject(objectId));
  }

  /**
   * D3a-3-2 hardening-2 P0-1：按对象限域的历史**展示投影**（主进程本地完整三层 → 展示行）。
   * 只返回 changed_fields/限长 reason 等展示字段，不返回 body_id/正文哈希/完整快照。
   */
  getObjectHistoryView(objectId: string): ObjectHistoryRow[] {
    return projectObjectHistoryRows(this.getEventTriplesByObject(objectId), objectId);
  }

  // ── D3a-1 候选当前态权威桶 ──

  getProposalRecords(): ProposalRecord[] {
    return Array.from(this.proposalRecords.values());
  }

  getProposalRecord(id: string): ProposalRecord | null {
    return this.proposalRecords.get(id) ?? null;
  }

  // ── D3a §4.2 erased-command 墓碑（接口落位；D3b 真实擦除时调用）──

  markCommandErased(idempotencyKey: string, command: string, token?: ErasureCapabilityToken): IdemEraseResult {
    // D3b-2 §4.3 阶段4：维护态逐键墓碑化必须持票；无票不得借普通写路径擦台账
    if (this.erasureMaintenance) {
      this.assertErasurePort(token, 'markCommandErased', this.erasureMaintenance.requestId);
    }
    this.assertBusinessWritable();
    // D3a-4-3 hardening P0：墓碑只在克隆工作视图上落定，meta 文件事务成功后才整体
    // 交换 live view；事务抛错时正式内存态与磁盘都保持旧态（同实例/重启零分叉）。
    const work = this.cloneWorkView();
    const result = work.commit.idemMarkErased(idempotencyKey, command);
    work.idempotencyIndex.delete(idempotencyKey);
    if (result.outcome === 'already_erased') {
      // 同键同命令墓碑已存在：幂等重放，零事务零写入，墓碑身份（token/erased_at）不漂移
      return result;
    }
    this.commitBuckets(['meta'], work);
    this.swapLiveView(work);
    return result;
  }

  // ── view_cache ──

  setViewCache(key: string, value: unknown): void {
    this.viewCache.set(key, value);
  }

  getViewCache<T = unknown>(key: string): T | null {
    return (this.viewCache.get(key) as T) ?? null;
  }

  invalidateViewCache(key?: string): void {
    if (key) this.viewCache.delete(key);
    else this.viewCache.clear();
  }

  // ── reminder_state ──

  getReminderState(): Record<string, unknown> {
    return { ...this.reminderState };
  }

  setReminderState(state: Record<string, unknown>): void {
    this.assertBusinessWritable();
    this.assertNoErasureMaintenance();
    this.reminderState = { ...state };
    this.commit.advance();
    this.commitBuckets(['reminder', 'meta']);
  }

  // ── 版本与生命周期 ──

  lookupIdempotency(key: string, command: string, fingerprint: string) {
    return this.commit.idemLookup(key, command, fingerprint);
  }

  /**
   * 幂等台账容量治理（D2-6）：纯规划 + 只重写 meta 桶。
   * 治理/迁移/擦除类命令永久保留；普通命令按 TTL；超总量按最旧淘汰。
   * 不触碰对象与事件，淘汰后重放同命令会作为新提交（仅针对已过保留期的普通命令）。
   */
  gcIdempotency(policy?: Partial<IdempotencyGcPolicy>, now: number = Date.now()): IdempotencyGcPlan {
    this.assertBusinessWritable();
    this.assertNoErasureMaintenance();
    const full: IdempotencyGcPolicy = { ...defaultIdempotencyGcPolicy(now), ...(policy ?? {}), now };
    const plan = planIdempotencyGc(this.commit.idemEntries(), full);
    if (plan.evicted.length > 0) {
      this.commit.idemDelete(plan.evicted.map((e) => e.key));
      this.commitBuckets(['meta']);
    }
    return plan;
  }

  getGeneration(): number {
    return this.commit.generation;
  }

  /**
   * 权威三层账本头（boundary-closeout P0-3）：以三层信封最大 ledger_seq 为准，
   * 覆盖内联事件 + 导入存根；seq 允许来源缺口。空账本 last=null/next=0。
   */
  getLedgerHead(): LedgerHead {
    let last = -1;
    for (const env of this.envelopes) if (env.ledger_seq > last) last = env.ledger_seq;
    return {
      next_event_seq: last + 1,
      last_event_seq: last >= 0 ? last : null,
      generation: this.commit.generation,
    };
  }

  /**
   * D3a-3-0：ledger_mode 五态只读识别。证据在构造/水合阶段缓存（meta 完整激活元组、
   * 在线内联桶存在性、内联文件头格式副本、activation journal），本方法零 IO、零写入；
   * 三层持久化证据随成功事务实时更新（P0-2，不重启即可识别 validated_shadow）。
   * 构造成功即代表三层闭合校验已通过（不闭合会在 load 时 ERR_STORAGE_CORRUPT）。
   */
  recognizeLedgerMode(): LedgerModeResolution {
    const hasTriples = this.envelopes.length > 0 || this.links.size > 0
      || this.bodiesById.size > 0 || this.stubs.size > 0;
    // 旧库加载期回填的内存三层不算已持久化；磁盘三层（dualPersisted）或本实例自产已落盘才算。
    // 空库（三层集合全空，例如 forceReset 后只留下空包装文件）一律 inline_only——没有任何
    // 影子内容就谈不上 validated_shadow，不能仅凭"三层文件存在过"把空库判成影子并行态。
    const shadowPersisted = hasTriples
      && (this.dualPersisted || (!this.shadowBackfilled && hasTriples));
    // 纯导入存根库：有信封、无任何内联事件，且每条信封都能在导入对齐存根中找到
    const importStubOnly = this.envelopes.length > 0 && this.events.length === 0
      && this.envelopes.every((e) => this.stubs.has(e.event_id));
    const a = this.metaActivation;
    // 完整 triple 声明 + triple 头 v2 + 在线内联已迁出 + 三层/内联事件全空，是合法的“空权威库”
    // （例如对零事件库完成激活）。注意：hardening-3 起普通 clear 在 triple 下被 BLOCKED，
    // 不会再产生空权威库；这里仅为识别零事件激活这一理论形态，闭合性真空成立。
    const activatedEmptyTriple = !hasTriples && this.events.length === 0 && !this.inlineOnline
      && a.ledger_mode === 'triple_authoritative' && this.tripleHeaderFormatVersion === 2;
    const tripleClosed = shadowPersisted || activatedEmptyTriple;
    return resolveLedgerMode({
      platform: 'electron',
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
        closed: tripleClosed,
        persisted: tripleClosed,
        importStubOnly,
      },
      // 写入进行中的瞬时态：事件已进内存、在线文件要等本次事务才落盘，
      // 此时内联仍是被写入的权威（events 只可能由受门控的内联路径推入），
      // 不能误判成 SHADOW_WITHOUT_INLINE_AUTHORITY。
      inline: { eventCount: this.events.length, onlinePresent: this.inlineOnline || this.events.length > 0 },
      journal: this.activationJournal,
    });
  }

  /**
   * D3a-3-2：当前 ledger_mode（识别零 IO；每次写入前现取，不缓存模式结论）。
   */
  private currentLedgerMode(): LedgerMode {
    return this.recognizeLedgerMode().mode;
  }

  /**
   * D3a-3-2 P0：旧内联写入路径门控。只有 inline_only / validated_shadow 允许写在线
   * event-ledger；activating（维护态暂停业务写）、recovery_required（一致性未知）、
   * triple_authoritative（在线内联已迁出，禁止重建）一律 ERR_LEDGER_STATE 拒绝。
   */
  private assertInlineWritable(): void {
    const mode = this.currentLedgerMode();
    const code = inlineWriteBlockCode(mode);
    if (code) {
      throw new StorageError(
        'ERR_LEDGER_STATE',
        `当前 ledger_mode=${mode} 禁止旧内联写入路径（${code}）；业务写需等待维护态结束或走三层原生写入/恢复协调器`,
      );
    }
  }

  /** D3a-3-2：三层原生写入器门控（只持久化三层、不碰在线内联桶），仅 triple 权威态允许 */
  private assertTripleNativeWritable(): void {
    const mode = this.currentLedgerMode();
    if (!isTripleNativeWritableMode(mode)) {
      throw new StorageError(
        'ERR_LEDGER_STATE',
        `三层原生写入只允许在 triple_authoritative 进行，当前 ledger_mode=${mode}`,
      );
    }
  }

  /**
   * D3a-3-2 hardening P0-4：统一业务写路由门控。activating（维护态）/ recovery_required
   * （一致性未知）下所有公开业务持久化端口一律拒绝，只有专用激活/恢复协调器可写。
   * setViewCache/invalidateViewCache 是纯内存派生缓存、不落盘，刻意不走此门。
   */
  private assertBusinessWritable(): void {
    const mode = this.currentLedgerMode();
    const code = businessWriteBlockCode(mode);
    if (code) {
      throw new StorageError(
        'ERR_LEDGER_STATE',
        `当前 ledger_mode=${mode} 为冻结只读态（${code}），拒绝一切业务持久化；请走激活/恢复协调器`,
      );
    }
  }

  /**
   * D3a-3-2：是否允许把 'events' 桶（在线 event-ledger.json）写入磁盘。
   * triple 权威态即便上层误请求也绝不重建在线内联账本。
   */
  private inlineBucketWritable(): boolean {
    return isInlineWritableMode(this.currentLedgerMode());
  }

  clear(): void {
    // D3b-2 §5.2：擦除维护态普通 clear 一律拒绝（不得借清空绕过维护锁）
    this.assertNoErasureMaintenance();
    // hardening P0-4：普通业务调用方不得借 clear 绕过冻结只读态；
    // activating/recovery 下只有专用恢复协调器 forceResetAfterRecovery 可清空。
    this.assertBusinessWritable();
    const mode = this.currentLedgerMode();
    if (mode === 'triple_authoritative') {
      // hardening-3 P0-2：D3b 可验证擦除/独立工厂重置就绪前，triple 权威态普通清空**一律 BLOCKED**。
      // 最小审计信封 append-only、generation/ledger_seq 单调——普通"可恢复重置"既不能物理删除
      // 永久信封，也不能把序号归零（否则激活边界指向旧时间线、新事件又从 0 开始，擦除切点失真）。
      // 真要回到全新账本，必须由独立工厂重置协调器另立新账本身份，不属于普通 clear。
      throw new StorageError(
        'ERR_CAPABILITY_NOT_READY',
        'triple_authoritative 下普通清空暂不可用：最小审计信封不可删除、序号单调不可归零；' +
          '需等待 D3b 可验证擦除或独立工厂重置（新账本身份）',
      );
    }
    this.resetAllState();
    this.flush();
  }

  /**
   * D3a-2/D3a-3-2 hardening-2 P0-3：recovery_required 下的**专用**逃生重置入口。
   * 只允许经过用户明确确认的重置/恢复协调器调用，不进入普通 renderer/preload/IPC 通道。
   * 状态门：仅 recovery_required（或无法正常识别）可用；健康 inline/shadow/triple 与
   * activating 一律拒绝——activating 的干净放弃走 abortActivation，不能用强制重置。
   */
  forceResetAfterRecovery(): void {
    // D3b-2 §5.2：擦除维护进行中不得走恢复重置（协调器自身负责 abort/resume）
    this.assertNoErasureMaintenance();
    const mode = this.currentLedgerMode();
    if (mode !== 'recovery_required') {
      throw new StorageError(
        'ERR_LEDGER_STATE',
        `forceResetAfterRecovery 只允许在 recovery_required 使用，当前 ledger_mode=${mode}；` +
          'activating 请走 abortActivation，健康库不应被强制清空',
      );
    }
    // hardening-3 P0-3：内存—磁盘单事务原子化。先在**克隆工作视图**上清空全部业务桶，
    // 与 activation journal 删除一起进入同一个 FileTransaction（删除目标 sha=null）；
    // 磁盘事务成功后才一次性交换 live、重置识别证据。任何预检/IO 失败：live 内存与磁盘都保持坏库原样。
    const work = this.cloneWorkView();
    work.objects.clear();
    work.objectSeq.clear();
    work.events = [];
    work.envelopes = [];
    work.links.clear();
    work.bodiesById.clear();
    work.bodyEventIndex.clear();
    work.stubs.clear();
    work.proposalRecords.clear();
    work.viewCache.clear();
    work.idempotencyIndex.clear();
    work.reminderState = {};
    work.nextObjectSeq = 0;
    work.commit = new CommitState('file');
    const cm = work.commit.toMeta();
    // 恢复重置回到全新 inline_only：meta 不携带任何激活声明（不沿用坏库的激活元组）
    const emptyMeta: StorageMeta = {
      generation: cm.generation,
      nextEventSeq: cm.nextEventSeq,
      nextObjectSeq: 0,
      objectSeq: {},
      idem: cm.idem,
      idemErased: cm.idemErased,
      dual_body_activation_generation: null,
      dual_body_activated_at: null,
      activation_id: null,
      activated_at: null,
      activation_generation_exclusive: null,
      activation_event_seq_exclusive: null,
      receipt_ref: null,
      ledger_format_version: null,
      ledger_mode: null,
    };
    const texts: Record<string, string> = {
      'raw-materials.json': this.envelope([]),
      'event-ledger.json': this.envelope([]),
      'storage-meta.json': this.envelope(emptyMeta),
      'view-cache.json': this.envelope({}),
      'reminder-state.json': this.envelope({}),
      [ENVELOPES_FILE]: this.dualEnvelope([]),
      [LINKS_FILE]: this.dualEnvelope({}),
      [BODIES_FILE]: this.dualEnvelope({}),
      [STUBS_FILE]: this.dualEnvelope({}),
      [PROPOSALS_FILE]: this.dualEnvelope({}),
    };
    const txid =
      (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.() ??
      'rx-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    // journal 删除与业务桶清空共享唯一提交点（run 第三参=删除清单，恢复器也会续完删除）
    this.txn.run(texts, txid, [ACTIVATION_JOURNAL_FILE]);
    // 磁盘成功后才交换 live 与识别证据（失败则上面已抛出，live 从未被改）
    this.swapLiveView(work);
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
    this.inlineOnline = false;
    this.headerFormatVersion = null;
    this.tripleHeaderFormatVersion = null;
    this.activationJournal = null;
    this.shadowBackfilled = false;
    this.dualPersisted = false;
  }

  /**
   * D3a-3-2 hardening-2 P0-3：activating 维护态的**干净放弃**入口（专用激活协调器调用）。
   * 状态门：仅 activating 可用；必须核对 prepared journal 的 activation_id：
   *  - phase=committed（已过提交点）不允许 abort，应走恢复流程；
   *  - activation_id 不匹配拒绝（防止误中止另一次激活）；
   * 回滚只移除 prepared journal，业务数据原样保留、meta 保持激活前的 shadow/inline 形态，
   * 不重写任何业务桶。健康 inline/shadow/triple/recovery 调用一律拒绝。
   */
  abortActivation(activationId: string): void {
    // D3b-2 §5.2：擦除维护进行中不得中止激活（两类维护事务不得交叉）
    this.assertNoErasureMaintenance();
    const mode = this.currentLedgerMode();
    if (mode !== 'activating') {
      throw new StorageError(
        'ERR_LEDGER_STATE',
        `abortActivation 只允许在 activating 使用，当前 ledger_mode=${mode}`,
      );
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
    // 移除 prepared journal（数据与 meta 不动），随后内存证据回到激活前稳态
    rmSync(join(this.dataDir, ACTIVATION_JOURNAL_FILE), { force: true });
    this.activationJournal = null;
  }

  private resetAllState(): void {
    this.objects.clear();
    this.objectSeq.clear();
    this.events = [];
    this.envelopes = [];
    this.links.clear();
    this.bodiesById.clear();
    this.bodyEventIndex.clear();
    this.stubs.clear();
    this.proposalRecords.clear();
    this.viewCache.clear();
    this.idempotencyIndex.clear();
    this.reminderState = {};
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
    this.inlineOnline = false;
    this.headerFormatVersion = null;
    this.tripleHeaderFormatVersion = null;
    this.activationJournal = null;
    this.shadowBackfilled = false;
    this.dualPersisted = false;
    this.nextObjectSeq = 0;
    this.commit = new CommitState('file');
  }
}
