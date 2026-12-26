/**
 * 内核核心 — 五个公开接口：
 *   1. readContext   读取情境
 *   2. recordEvent   记录事件（用户直接写入）
 *   3. proposeChange 提出变更（AI 提案，过确认门）
 *   4. confirmChange 确认/拒绝提案
 *   5. generateView  生成视图（可重算）
 *
 * 铁律：
 * - AI 只提交提案，不直接改写内核
 * - 事件账本 append-only，撤销本身也是事件
 * - Level 0 下内核可运行（不依赖任何模型）
 * - 一切中高影响变更必须过确认门
 */
import type { StorageAdapter, ObjectQuery } from './storage/adapter';
import {
  AnyObjectSchema,
  ObjectSchemas,
  normalizeExecutionMode,
  normalizeLegacyObject,
  type AnyObject,
} from './schema/objects';
import { projectLegacyEvent } from './schema/event-registry';
import { isInlineWritableMode } from './schema/ledger-mode';
import {
  validateImportTriplePackage,
  envelopeContentEqual,
  classifyBodyTransition,
  classifyExportFormatCompat,
  EXPORT_FORMAT_VERSION,
  LEGACY_EXPORT_FORMAT_VERSION,
  type ExportMode,
} from './schema/import-triple';
import { identifyImportPackage } from './schema/import-package-identity';
import type { EventTriple, MinimalEventEnvelope, EventLinkBody, EventBody, ObjectHistoryRow, SessionEventTriple } from './schema/event-layers';
import { projectTriplesForSession } from './schema/event-layers';
import {
  LedgerEventSchema,
  ProposalSchema,
  createEvent,
  type LedgerEvent,
  type Proposal,
} from './schema/events';
import { isWorkspaceRecordType, isGovernanceRecordType, partitionByDomain } from './schema/domains';
import { deepEqual as deepEqualObj, checksumOf } from './storage/receipt';
import { StorageError } from './storage/errors';
import {
  ProposalRecordSchema,
  transitionProposalRecord,
  validateProposedObject,
  PROPOSAL_RECORD_DOMAIN,
  PROPOSAL_RECORD_SCHEMA_VERSION,
  type ProposalRecord,
} from './schema/proposal-record';
import type { ObjectType, Source } from './schema/common';
import * as services from './services';
import { parseDocumentStructure, simpleHash } from './services/document-parser';

export interface KernelOptions {
  /** Storage adapter (required; pass JsonFileStorage for Node, BrowserStorageAdapter for web) */
  storage: StorageAdapter;
}

export interface ConfirmResult {
  accepted: boolean;
  object?: AnyObject;
  event: LedgerEvent;
  deferred?: boolean;
}

/** 导出档位（D3a-2 §10）：portable 默认不含事件内容体；full_audit 显式含 present 内容体；定义见 schema/import-triple */
export type { ExportMode };
/**
 * D4-0：导出包格式版本的权威定义再导出（唯一来源仍在 schema/import-triple，
 * 此处只让 kernel 入口可直接引用，不复制实现）。
 */
export {
  EXPORT_FORMAT_VERSION,
  LEGACY_EXPORT_FORMAT_VERSION,
  EXPORT_FORMAT_VERSION_FIELD,
  classifyExportFormatCompat,
} from './schema/import-triple';
export type { ExportFormatCompatResult } from './schema/import-triple';

/**
 * v4 三层事件导出：信封 + 关联体 + 内容体（hardening-2 起固定带 bodies 数组）。
 * - portable：present 正文省略（导入侧落 omitted_by_export 占位）；redacted 墓碑与
 *   omitted 占位始终携带（墓碑承载"不复活"语义，不能与普通省略混为一谈）；
 * - full_audit：携带全部内容体（present/redacted/omitted）。
 */
export interface EventTriplesExport {
  envelopes: MinimalEventEnvelope[];
  links: EventLinkBody[];
  bodies: EventBody[];
}

export interface ExportData {
  exported_at: string;
  version: string;
  /** 导出结构版本：v4=三层事件两档导出；v1-v3 仅导入时兼容 */
  schema_version: number;
  /**
   * D4-0：导出**包格式**版本（与 schema_version 解耦）。
   * 导出端恒写当前值；**缺该字段的包**由导入侧识别为 LEGACY_EXPORT_FORMAT_VERSION。
   */
  export_format_version?: number;
  /** 本导出的档位（v4 起） */
  export_mode?: ExportMode;
  /** 人的成长域对象（不含对话等工作空间记录，9A-2a 数据域隔离） */
  growth_records: AnyObject[];
  /** @deprecated v1 旧字段名；新导出不再序列化，仅导入时兼容读取 */
  raw_materials?: AnyObject[];
  /** 工作空间记录：对话线程/消息/轮次执行态，独立分区、不混入成长内核导出 */
  workspace_records: AnyObject[];
  /** 治理/审计记录：擦除请求、授权/迁移台账，独立分区，不随工作空间清除而消失 */
  governance_records: AnyObject[];
  /** v4：三层事件（替代内联 event_ledger；后者仅旧版本导入兼容） */
  event_triples?: EventTriplesExport;
  /** v4：候选当前态权威桶（与事件历史分离） */
  proposal_records?: ProposalRecord[];
  /** @deprecated v1-v3 内联事件；v4 不再序列化，仅导入兼容 */
  event_ledger?: LedgerEvent[];
  /** @deprecated v1-v3 候选视图；v4 只序列化 proposal_records，此字段不再赋值，仅导入兼容 */
  proposals?: Proposal[];
}

/**
 * D4-1：只读导入预览结果（**renderer 可见的摘要投影**）。
 *
 * 刻意只含分类统计与稳定摘要：不含包内任何正文、不含文件路径/文件名
 * （文件名由主进程单独附带，不来自 kernel）、不含任何存储内部对象。
 */
export interface ImportPreview {
  schema_version: number | null;
  export_format_version: number;
  export_format_source: 'explicit' | 'legacy_absent';
  export_mode: 'portable' | 'full_audit';
  /** 稳定包指纹（内容 canonical 校验和；与 preview_id 无关） */
  import_id: string | null;
  objects_to_insert: number;
  objects_skipped_same: number;
  /** 真正新增的信封/关联体数（**不含** omitted→present 正文补全） */
  events_to_append: number;
  events_skipped_same: number;
  /** omitted→present 正文补全的目标数（与新增事件分开统计，D4-1h） */
  content_bodies_to_restore: number;
  proposal_records_to_upsert: number;
  content_body_omitted: number;
  /** 按对象类型的新增计数（按 type 升序，稳定顺序便于比较） */
  counts_by_type: Array<{ type: string; count: number }>;
  /** 首轮唯一冲突策略 */
  conflict_policy: 'abort';
  /**
   * 内容摘要：只由「校验后的内容 + 分类结果」派生。
   * 相同字节 + 相同目标库状态 ⇒ 相同摘要；目标库变化会改变计数 ⇒ 摘要随之变化。
   * **不包含** preview_id（随机），因此可用于跨请求比较。
   */
  content_digest: string;
}

/**
 * D4-1h：导入的**逐记录判定**（预览摘要的绑定对象）。
 *
 * 为什么需要它：`content_digest` 此前只绑数量与类型分布。当目标状态变化使
 * "A 新增、B 跳过"变成"A 跳过、B 新增"（同类型、同计数）时，摘要不变，
 * 但实际操作已完全不同 ⇒ 旧预览未被判失效，会按不同的操作执行。
 *
 * 所有数组在计算摘要前都会**规范化排序**，保证同一现场多次预览稳定；
 * ID 本身来自包内或已存在对象，不含正文。
 */
export interface ImportDecisions {
  objectsInserted: string[];
  objectsSkipped: string[];
  eventsAppended: string[];
  eventsSkipped: string[];
  /** omitted→present 补全的目标 event_id（与"新增事件"分开统计） */
  contentBodiesRestored: string[];
  /** 补全涉及的**目标前态**（body_status + body_id），用于识别前态变化 */
  contentBodyRestoreBefore: Array<{ event_id: string; before_body_status: string }>;
  proposalsInserted: string[];
  proposalsSkipped: string[];
}

/**
 * D4-1h：为 legacy 候选记录的导入派生**确定性**时间戳。
 *
 * 背景：`proposalToRecord(view, now)` 把 `now` 写进 `updated_at`。此前导入路径传
 * `new Date().toISOString()`，导致同一份 legacy 包在不同调用中产生不同候选记录：
 *  - 预览摘要随调用漂移（同一文件两次预览不同结果）；
 *  - 第一次导入后用同一包再导入，会因 `updated_at` 不同被判"同 id 异内容"冲突，
 *    幂等被破坏。
 *
 * 规则（冻结）：
 *  1. 优先用包内**已存在**的 `updated_at`（历史包最真实的时间事实）；
 *  2. 否则用 `created_at`；
 *  3. 两者都缺失或非法 ⇒ 用固定历史常量 `LEGACY_PROPOSAL_IMPORT_EPOCH`。
 *
 * 三条都**不读系统时钟**，因此同一输入永远得到同一输出。
 * 刻意不改 `proposalToRecord` 本身：其他领域操作（提案状态推进等）仍需要
 * "当前时间"语义，那里传 `now()` 是对的。
 */
const LEGACY_PROPOSAL_IMPORT_EPOCH = '1970-01-01T00:00:00.000Z';

function deriveLegacyProposalImportTime(view: Proposal): string {
  const pick = (v: unknown): string | null => {
    if (typeof v !== 'string' || v.length === 0) return null;
    // 只接受可被 Date 解析的字符串，避免把任意文本写进时间字段
    const t = Date.parse(v);
    if (Number.isNaN(t)) return null;
    return v;
  };
  const anyView = view as unknown as Record<string, unknown>;
  // Proposal 形状没有 updated_at（那是 ProposalRecord 才有的字段），
  // 但历史包可能带；两者都尝试，最后回退固定常量。
  return pick(anyView.updated_at) ?? pick(view.created_at)
    ?? LEGACY_PROPOSAL_IMPORT_EPOCH;
}

/** importFromExport 结果摘要（稳定 ID 幂等，不产生副本） */
export interface ImportSummary {
  source_schema_version: number | null;
  /**
   * D4-0：归一后的导出包格式版本（缺字段的历史包为 LEGACY_EXPORT_FORMAT_VERSION），
   * 以及该值的来源（explicit=包内显式声明 / legacy_absent=缺字段按历史格式识别）。
   * 仅作可观测性上报，**不参与**任何幂等指纹或对象比较。
   */
  source_export_format_version?: number;
  export_format_source?: 'explicit' | 'legacy_absent';
  objects_inserted: number;
  objects_skipped_same: number;
  object_conflicts: Array<{ id: string; reason: string }>;
  events_appended: number;
  events_skipped_same: number;
  /** legacy 内联事件无法投影为三层（未知事件形状等真实非法数据）的数量 */
  events_unreassemblable: number;
  event_parse_failures: number;
  /** portable 合法省略的内容体数（has_content_body=true 但本档未携带，不是失败） */
  content_body_omitted: number;
  /** boundary-closeout P0-2：omitted 占位被同源 full_audit 的 present 原子补全的条数 */
  content_bodies_restored: number;
  /** 导入三层的 ledger_seq 缺口数（报告用，不阻断） */
  ledger_seq_gaps: number;
  proposal_records_upserted: number;
  /** 稳定包指纹（同内容包重复导入必得同一值；观测用，幂等以内容全 skip 实现） */
  import_id?: string;
}

export class Kernel {
  private storage: StorageAdapter;
  private proposals: Map<string, Proposal>;
  /** D3a-1：候选当前态权威记录（后端支持三层桶时与 proposals 视图并行维护） */
  private proposalRecords: Map<string, ProposalRecord>;
  readonly version = '0.3.0';

  /** 暂缓后的默认回看间隔（到期重新可见，可再暂缓，无次数上限、不催促） */
  static readonly DEFER_REVIEW_DAYS = 7;

  constructor(options: KernelOptions) {
    this.storage = options.storage;
    this.proposals = new Map();
    this.proposalRecords = new Map();
    // 启动恢复：优先从候选权威桶重建，缺失时回退事件重放
    this.rebuildProposals();
  }

  /** 后端是否具备 D3a 三层/候选权威桶（web 后端 D3a-2 前返回 false，走事件重放回退） */
  private supportsProposalRecords(): boolean {
    return typeof this.storage.getProposalRecords === 'function';
  }

  /**
   * D3a-3-2：是否允许回退扫在线内联事件 getAllEvents()。仅 inline_only / validated_shadow
   * 允许；activating / recovery_required / triple_authoritative 一律 fail-closed（三层权威态
   * 没有在线内联账本，也不允许借它重建投影）。后端无 recognizeLedgerMode（只读远程适配）时：
   * 有三层端口即无需回退，否则按旧后端放行（legacy/web 兼容）。
   */
  private inlineEventFallbackAllowed(): boolean {
    if (typeof this.storage.recognizeLedgerMode !== 'function') {
      return typeof this.storage.getEventTriples !== 'function';
    }
    return isInlineWritableMode(this.storage.recognizeLedgerMode().mode);
  }

  /** ProposalRecord（权威）→ Proposal（UI 视图） */
  private recordToProposal(record: ProposalRecord): Proposal {
    return ProposalSchema.parse({
      id: record.id,
      created_at: record.created_at,
      object_type: record.object_type,
      proposed_object: record.proposed_object,
      rationale: record.rationale,
      impact: record.impact,
      proposal_status: record.proposal_status,
      triggered_by: record.triggered_by ?? null,
      model_used: record.model_used ?? null,
      deferred_at: record.deferred_at ?? null,
      review_after: record.review_after ?? null,
      defer_reason: record.defer_reason ?? null,
      resumed_at: record.resumed_at ?? null,
    });
  }

  /** 旧 Proposal 视图 → ProposalRecord（旧库候选在首次裁决时迁移入权威桶） */
  private proposalToRecord(view: Proposal, now: string): ProposalRecord {
    return ProposalRecordSchema.parse({
      id: view.id,
      type: 'proposal_record',
      record_domain: PROPOSAL_RECORD_DOMAIN,
      schema_version: PROPOSAL_RECORD_SCHEMA_VERSION,
      object_type: view.object_type,
      proposed_object: view.proposed_object,
      rationale: view.rationale,
      impact: view.impact,
      proposal_status: view.proposal_status === 'expired' ? 'expired' : view.proposal_status,
      triggered_by: view.triggered_by ?? null,
      model_used: view.model_used ?? null,
      deferred_at: view.deferred_at ?? null,
      review_after: view.review_after ?? null,
      defer_reason: view.defer_reason ?? null,
      resumed_at: view.resumed_at ?? null,
      created_at: view.created_at,
      updated_at: now,
    });
  }

  /**
   * 候选状态推进：更新内存视图，并在后端支持时把权威记录随事件同一事务落盘。
   * evtAppend 由调用方构造（保持事件 payload 形状不变），返回应传给 appendEvent 的记录数组。
   */
  private persistProposalTransition(
    proposalId: string,
    next: ProposalRecord,
  ): ProposalRecord[] {
    this.proposalRecords.set(proposalId, next);
    this.proposals.set(proposalId, this.recordToProposal(next));
    return this.supportsProposalRecords() ? [next] : [];
  }

  /**
   * 启动恢复候选当前态（D3a-1 改源）：
   * - 后端存在候选权威桶且非空：**只从 ProposalRecord 重建**，不扫事件正文——
   *   事件内容体即使被擦除（redacted）也不影响启动、不阻断、不复活已裁决候选；
   * - 旧库/web 后端（D3a-2 前）无权威桶：回退从 proposed/confirmed/rejected/deferred
   *   事件重放（旧路径，保持既有语义）。
   */
  private rebuildProposals(): void {
    this.proposals = new Map();
    this.proposalRecords = new Map();

    if (this.supportsProposalRecords()) {
      const records = this.storage.getProposalRecords!();
      if (records.length > 0) {
        for (const record of records) {
          this.proposalRecords.set(record.id, record);
          this.proposals.set(record.id, this.recordToProposal(record));
        }
        return;
      }
    }

    // D3a-3-2：非 inline 稳态禁止回退扫在线内联事件（权威候选桶为空也不借事件重放）
    if (!this.inlineEventFallbackAllowed()) return;

    const proposals = new Map<string, Proposal>();
    const decisions = new Map<string, { status: 'confirmed' | 'rejected' | 'deferred'; at: string }>();

    for (const evt of this.storage.getAllEvents()) {
      const pid = evt.payload?.proposal_id as string | undefined;
      if (evt.event_type === 'proposed' && evt.payload?.proposal) {
        const p = evt.payload.proposal as Proposal;
        proposals.set(p.id, p);
      } else if (pid && (evt.event_type === 'confirmed' || evt.event_type === 'rejected' || evt.event_type === 'deferred')) {
        // 后发生的裁决覆盖先发生的（按账本顺序）
        decisions.set(pid, {
          status: evt.event_type as 'confirmed' | 'rejected' | 'deferred',
          at: evt.timestamp,
        });
      }
    }

    for (const [id, p] of proposals) {
      const decision = decisions.get(id);
      const restored: Proposal = { ...p };
      if (decision) {
        restored.proposal_status = decision.status;
        if (decision.status === 'deferred') {
          restored.deferred_at = restored.deferred_at ?? decision.at;
          const base = restored.deferred_at ?? decision.at;
          restored.review_after =
            restored.review_after ??
            new Date(new Date(base).getTime() + Kernel.DEFER_REVIEW_DAYS * 86400000).toISOString();
        }
      } else {
        restored.proposal_status = 'pending';
      }
      this.proposals.set(id, restored);
    }
  }

  // ─── 1. 读取情境 ─────────────────────────────────────────

  /**
   * 读取情境 — 获取对象当前状态。
   * Level 0 可用：纯数据读取，不依赖模型。
   */
  readContext(id: string): AnyObject | null {
    const o = this.storage.getObject(id);
    return o ? this.normalizeRead(o) : null;
  }

  /**
   * 查询**人的成长域**对象（默认语义入口）。工作空间记录（对话线程/消息/轮次）被排除，
   * 因此成长投影、Context Compiler、方向/承诺/行动视图不会因对话存在而自动读到它们（9A-2a）。
   * 读时把旧行动缺失的 execution_mode 幂等归一为 self，不改存储。
   */
  queryContext(query?: ObjectQuery): AnyObject[] {
    return this.storage
      .queryObjects(query)
      .filter((o) => !isWorkspaceRecordType(o.type) && !isGovernanceRecordType(o.type))
      .map((o) => this.normalizeRead(o));
  }

  /**
   * 查询**工作空间记录**（对话域）。仅对话/线程 UI 与受控的对话擦除使用；
   * 返回结果不进入任何成长投影、知识或个人模型。
   */
  queryWorkspace(query?: ObjectQuery): AnyObject[] {
    return this.storage
      .queryObjects(query)
      .filter((o) => isWorkspaceRecordType(o.type))
      .map((o) => this.normalizeRead(o));
  }

  /**
   * 查询**治理/审计记录**（擦除请求、未来的授权/迁移台账等）。独立于成长投影与普通工作空间列表，
   * 不会因清除对话工作空间而消失；仅治理 UI、迁移与擦除协调器使用。
   */
  queryGovernance(query?: ObjectQuery): AnyObject[] {
    return this.storage
      .queryObjects(query)
      .filter((o) => isGovernanceRecordType(o.type))
      .map((o) => this.normalizeRead(o));
  }

  /** 读时归一：仅行动补 execution_mode，缺省/脏值为 self，非行动原样返回 */
  private normalizeRead(o: AnyObject): AnyObject {
    if (o.type !== 'action') return o;
    const rec = o as Record<string, unknown>;
    const mode = normalizeExecutionMode(rec.execution_mode);
    if (rec.execution_mode === mode) return o;
    return { ...o, execution_mode: mode } as AnyObject;
  }

  /**
   * 旧数据迁移（幂等）：把存储里缺失/非法 execution_mode 的行动持久补成 self。
   * 返回被修正条数；重复执行返回 0，不产生新改动。
   */
  migrateExecutionModes(): number {
    let fixed = 0;
    for (const o of this.storage.queryObjects({ type: 'action' })) {
      const rec = o as Record<string, unknown>;
      const mode = normalizeExecutionMode(rec.execution_mode);
      if (rec.execution_mode !== mode) {
        this.updateObject(o.id, { ...o, execution_mode: mode } as AnyObject);
        fixed += 1;
      }
    }
    return fixed;
  }

  /** 获取对象的完整事件历史（追溯；内联账本，激活前路径） */
  getHistory(id: string): LedgerEvent[] {
    return this.storage.getEventsByObject(id);
  }

  /**
   * ObjectHistoryService 端口（D3a-1 §6 C3）：按具体对象读三层历史。
   * 只在用户主动进入某对象历史时调用；返回信封 + 关联/内容体三态（present/redacted/none）。
   * 关联体被擦除后该事件不再归属任何对象；不提供按 body_id 通用取正文。
   * 后端不支持三层（web D3a-2 前）时返回 null，调用方回退 getHistory。
   */
  getObjectHistoryTriples(id: string): EventTriple[] | null {
    if (typeof this.storage.getEventTriplesByObject !== 'function') return null;
    return this.storage.getEventTriplesByObject(id);
  }

  /**
   * D3a-3-2 hardening-3：会话/UI 列表读模型（裁剪 DTO：无正文/哈希/body_id、无治理关系）。
   * 权威三后端从完整三层投影；只读远程后端（MainProcessAdapter）直接回会话 DTO。
   * 导出/审计仍走 getEventTriples 完整三层，不使用本端口。
   */
  getSessionEventViews(): SessionEventTriple[] {
    if (typeof this.storage.getSessionEventViews === 'function') {
      return this.storage.getSessionEventViews();
    }
    // 兼容：无会话端口但有完整三层时，由内核统一投影（不回退内联事件）
    if (typeof this.storage.getEventTriples === 'function') {
      return projectTriplesForSession(this.storage.getEventTriples());
    }
    return [];
  }

  getSessionEventViewsByObject(id: string): SessionEventTriple[] {
    if (typeof this.storage.getSessionEventViewsByObject === 'function') {
      return this.storage.getSessionEventViewsByObject(id);
    }
    if (typeof this.storage.getEventTriplesByObject === 'function') {
      return projectTriplesForSession(this.storage.getEventTriplesByObject(id));
    }
    return [];
  }

  /**
   * D3a-3-2 hardening-2 P0-1：ObjectHistoryService 只读**展示投影**（按对象限域）。
   * - 本地三后端：同步由完整三层投影出展示行（changed_fields/限长 reason，无正文/哈希/body_id）；
   * - file 模式只读远程后端（MainProcessAdapter）：异步经主进程限域 IPC 获取，启动会话里
   *   只有状态 DTO、不含 reason，因此历史自由文本必须走这里而不是会话快照；
   * - 后端不支持三层时返回 null，调用方回退 getHistory（内联）。
   */
  async fetchObjectHistory(id: string): Promise<ObjectHistoryRow[] | null> {
    if (typeof this.storage.fetchObjectHistoryView === 'function') {
      return this.storage.fetchObjectHistoryView(id);
    }
    if (typeof this.storage.getObjectHistoryView === 'function') {
      return this.storage.getObjectHistoryView(id);
    }
    return null;
  }

  // ─── 2. 记录事件 ─────────────────────────────────────────

  /**
   * 记录事件 — 用户直接创建对象。
   * 同步写入 raw_materials + append 事件到 ledger。
   */
  recordObject(input: Record<string, unknown> & { type: ObjectType }): AnyObject {
    const now = new Date().toISOString();
    const parsed = AnyObjectSchema.parse({
      id: crypto.randomUUID(),
      created_at: now,
      updated_at: now,
      tags: [],
      ...input,
      // 强制用户来源，不允许通过此接口伪造 AI 来源
      source: 'user',
      status: 'active',
      confidence: null,
    });

    this.storage.insertObject(parsed);

    const evt = createEvent(
      'created',
      parsed.id,
      parsed.type,
      'user',
      'user',
      { object: parsed },
    );
    this.storage.appendEvent(LedgerEventSchema.parse(evt));
    this.storage.invalidateViewCache();

    return parsed;
  }

  /**
   * 更新对象字段 — 用户直接编辑。
   * 记录 before/after 快照到事件账本。
   */
  updateObject(id: string, updates: Record<string, unknown>): AnyObject {
    const existing = this.storage.getObject(id);
    if (!existing) throw new Error(`对象不存在: ${id}`);
    if (existing.status === 'deleted') throw new Error(`不能更新已删除的对象: ${id}`);

    const before = { ...existing };
    const updated = { ...existing, ...updates, updated_at: new Date().toISOString() };

    // 用对应类型的 schema 验证
    const schema = ObjectSchemas[existing.type];
    if (!schema) throw new Error(`未知对象类型: ${existing.type}`);
    const parsed = schema.parse(updated) as AnyObject;

    this.storage.updateObject(id, parsed);

    const changedFields = Object.keys(updates).filter((k) => updates[k] !== (before as Record<string, unknown>)[k]);
    const evt = createEvent('updated', id, existing.type, 'user', 'user', {
      before,
      after: parsed,
      changed_fields: changedFields,
    });
    this.storage.appendEvent(LedgerEventSchema.parse(evt));
    this.storage.invalidateViewCache();

    return parsed;
  }

  // ─── 3. 提出变更（AI 提案）──────────────────────────────

  /**
   * 提出变更 — AI 只提交提案，不直接写入。
   * 提案进入确认门，等待用户确认或拒绝。
   * 提案本身也记录到事件账本（append-only）。
   */
  proposeChange(input: {
    object_type: ObjectType;
    proposed_object: Record<string, unknown>;
    rationale?: string;
    impact?: 'low' | 'medium' | 'high';
    triggered_by?: string;
    model_used?: string;
    confidence?: number;
  }): Proposal {
    const now = new Date().toISOString();
    const confidence = input.confidence ?? 0.7;

    // 构造提案对象（status=proposed）
    const proposalObject = {
      ...input.proposed_object,
      id: (input.proposed_object.id as string) ?? crypto.randomUUID(),
      type: input.object_type,
      created_at: now,
      updated_at: now,
      source: 'ai-proposal' as Source,
      status: 'proposed',
      confidence,
      tags: (input.proposed_object.tags as string[]) ?? [],
    };

    // P0-5：只允许 12 类成长对象进入候选，且必须通过对应严格对象 Schema
    // （AI 不得经候选创建工作空间/治理记录；不信任开放 record）
    validateProposedObject(input.object_type, proposalObject);

    const proposal: Proposal = {
      id: crypto.randomUUID(),
      created_at: now,
      object_type: input.object_type,
      proposed_object: proposalObject,
      rationale: input.rationale ?? '',
      impact: input.impact ?? 'medium',
      proposal_status: 'pending',
      triggered_by: input.triggered_by ?? null,
      model_used: input.model_used ?? null,
    };

    ProposalSchema.parse(proposal);
    // 候选当前态权威记录（pending），与 proposed 事件同一事务落盘
    const record = this.proposalToRecord(proposal, now);
    this.proposalRecords.set(proposal.id, record);
    this.proposals.set(proposal.id, proposal);

    // 提案事件写入账本（历史审计；当前态以 ProposalRecord 为唯一权威）
    const evt = createEvent('proposed', proposalObject.id, input.object_type, 'ai', 'ai-proposal', {
      proposal,
    });
    this.storage.appendEvent(
      LedgerEventSchema.parse(evt),
      undefined,
      this.supportsProposalRecords() ? [record] : [],
    );

    return proposal;
  }

  /** 获取待确认提案列表（不含暂缓中的） */
  getPendingProposals(): Proposal[] {
    return Array.from(this.proposals.values()).filter((p) => p.proposal_status === 'pending');
  }

  /**
   * 暂缓到期、重新回到视野的提案（可再暂缓，无次数上限、不催促）。
   * UI 应以"暂缓到期"标注区分，而非当作新提案。
   */
  getDueDeferredProposals(now: Date = new Date()): Proposal[] {
    return Array.from(this.proposals.values()).filter((p) => {
      if (p.proposal_status !== 'deferred') return false;
      if (!p.review_after) return true; // 无回看时间视为已到期（保守：多确认原则）
      return new Date(p.review_after).getTime() <= now.getTime();
    });
  }

  /** 暂缓中（未到期）的提案 */
  getDeferredProposals(now: Date = new Date()): Proposal[] {
    return Array.from(this.proposals.values()).filter((p) => {
      if (p.proposal_status !== 'deferred') return false;
      if (!p.review_after) return false;
      return new Date(p.review_after).getTime() > now.getTime();
    });
  }

  // ─── 4. 确认变更 ─────────────────────────────────────────

  /**
   * 确认提案 — 用户接受（或修改后接受）。
   * 提案对象写入 raw_materials（status=active），记录 confirmed 事件。
   * modifiedObject 可选：用户在确认门内修改后的内容（修改后接受）。
   */
  confirmProposal(proposalId: string, modifiedObject?: Partial<AnyObject>): ConfirmResult {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) throw new Error(`提案不存在: ${proposalId}`);
    if (proposal.proposal_status !== 'pending' && proposal.proposal_status !== 'deferred') {
      throw new Error(`提案已处理: ${proposal.proposal_status}`);
    }
    const wasDeferred = proposal.proposal_status === 'deferred';

    const now = new Date().toISOString();
    const baseObject = modifiedObject
      ? { ...proposal.proposed_object, ...modifiedObject }
      : proposal.proposed_object;
    const confirmedObject = {
      ...baseObject,
      status: 'active' as const,
      updated_at: now,
    };

    const schema = ObjectSchemas[proposal.object_type];
    const parsed = schema.parse(confirmedObject) as AnyObject;

    // 检查对象是否已存在（提案可能是更新已有对象）
    const existing = this.storage.getObject(parsed.id);
    if (existing) {
      this.storage.updateObject(parsed.id, parsed);
    } else {
      this.storage.insertObject(parsed);
    }

    proposal.proposal_status = 'confirmed';
    if (wasDeferred) proposal.resumed_at = now;
    // 权威记录同事务推进（旧库候选首次裁决时由视图补建记录）
    const prevRecord =
      this.proposalRecords.get(proposalId) ?? this.proposalToRecord(proposal, now);
    const nextRecord = transitionProposalRecord(
      { ...prevRecord, proposed_object: parsed },
      'confirmed',
      now,
      wasDeferred ? { resumed_at: now } : {},
    );
    const recordArg = this.persistProposalTransition(proposalId, nextRecord);

    const evt = createEvent(
      'confirmed',
      parsed.id,
      proposal.object_type,
      'user',
      'ai-proposal',
      { proposal_id: proposalId, object: parsed },
      proposalId,
    );
    this.storage.appendEvent(LedgerEventSchema.parse(evt), undefined, recordArg);
    this.storage.invalidateViewCache();

    return { accepted: true, object: parsed, event: evt };
  }

  /**
   * 拒绝提案 — 用户否决。
   * 提案对象不写入 raw_materials，记录 rejected 事件。
   */
  rejectProposal(proposalId: string, reason?: string): ConfirmResult {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) throw new Error(`提案不存在: ${proposalId}`);
    if (proposal.proposal_status !== 'pending') {
      throw new Error(`提案已处理: ${proposal.proposal_status}`);
    }

    proposal.proposal_status = 'rejected';
    const prevRecord =
      this.proposalRecords.get(proposalId) ?? this.proposalToRecord(proposal, new Date().toISOString());
    const nextRecord = transitionProposalRecord(prevRecord, 'rejected', new Date().toISOString(), {
      rationale: reason ?? prevRecord.rationale,
    });
    const recordArg = this.persistProposalTransition(proposalId, nextRecord);

    const objectId = proposal.proposed_object.id as string;
    const evt = createEvent(
      'rejected',
      objectId,
      proposal.object_type,
      'user',
      'ai-proposal',
      { proposal_id: proposalId, reason: reason ?? '用户拒绝' },
      proposalId,
    );
    this.storage.appendEvent(LedgerEventSchema.parse(evt), undefined, recordArg);

    return { accepted: false, event: evt };
  }

  /**
   * 暂缓提案 — 正式的 deferred 状态（不是 pending）。
   * 附带回看时间（默认 7 天），到期由 getDueDeferredProposals() 重新可见；
   * 可再暂缓，无次数上限、不催促；deferred 状态下仍可随时确认（视为恢复后裁决）。
   */
  deferProposal(proposalId: string, reason?: string): ConfirmResult {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) throw new Error(`提案不存在: ${proposalId}`);
    if (proposal.proposal_status !== 'pending' && proposal.proposal_status !== 'deferred') {
      throw new Error(`提案已处理: ${proposal.proposal_status}`);
    }

    const now = new Date().toISOString();
    const reviewAfter = new Date(
      new Date(now).getTime() + Kernel.DEFER_REVIEW_DAYS * 86400000,
    ).toISOString();

    proposal.proposal_status = 'deferred';
    proposal.deferred_at = now;
    proposal.review_after = reviewAfter;
    if (reason?.trim()) proposal.defer_reason = reason.trim();
    const prevRecord =
      this.proposalRecords.get(proposalId) ?? this.proposalToRecord(proposal, now);
    const nextRecord = transitionProposalRecord(prevRecord, 'deferred', now, {
      deferred_at: now,
      review_after: reviewAfter,
      defer_reason: reason?.trim() ?? null,
    });
    const recordArg = this.persistProposalTransition(proposalId, nextRecord);

    const objectId = proposal.proposed_object.id as string;
    const evt = createEvent(
      'deferred',
      objectId,
      proposal.object_type,
      'user',
      'ai-proposal',
      { proposal_id: proposalId, deferred_at: now, review_after: reviewAfter, reason: reason ?? null },
      proposalId,
    );
    this.storage.appendEvent(LedgerEventSchema.parse(evt), undefined, recordArg);

    return { accepted: false, event: evt, deferred: true };
  }

  // ─── 三种删除 ─────────────────────────────────────────────

  /**
   * 软删除 — 标记 deleted，可恢复。
   * 对象保留在 raw_materials 中，事件账本记录 soft_deleted。
   */
  softDelete(id: string): AnyObject {
    const obj = this.storage.getObject(id);
    if (!obj) throw new Error(`对象不存在: ${id}`);

    const updated = { ...obj, status: 'deleted' as const, updated_at: new Date().toISOString() };
    this.storage.updateObject(id, updated);

    const evt = createEvent('soft_deleted', id, obj.type, 'user', 'user', {
      previous_status: obj.status,
    });
    this.storage.appendEvent(LedgerEventSchema.parse(evt));
    this.storage.invalidateViewCache();

    return updated;
  }

  /**
   * 恢复软删除的对象。
   * 恢复本身也是事件。
   */
  restore(id: string): AnyObject {
    const obj = this.storage.getObject(id);
    if (!obj) throw new Error(`对象不存在: ${id}`);
    if (obj.status !== 'deleted') throw new Error(`对象未被删除: ${id}`);

    const updated = { ...obj, status: 'active' as const, updated_at: new Date().toISOString() };
    this.storage.updateObject(id, updated);

    const evt = createEvent('restored', id, obj.type, 'user', 'user', {});
    this.storage.appendEvent(LedgerEventSchema.parse(evt));
    this.storage.invalidateViewCache();

    return updated;
  }

  /**
   * 版本取代 — 新版本取代旧版本。
   * 旧对象保留在 raw_materials 中，状态变 superseded；
   * 新对象写入，previous_version_id 指向旧对象。
   * 事件账本记录 superseded。
   */
  supersede(oldId: string, newObjectInput: Record<string, unknown>): AnyObject {
    const oldObj = this.storage.getObject(oldId);
    if (!oldObj) throw new Error(`旧对象不存在: ${oldId}`);
    if (oldObj.status === 'superseded') throw new Error(`对象已被取代: ${oldId}`);

    const now = new Date().toISOString();
    const superseded = { ...oldObj, status: 'superseded' as const, updated_at: now };
    this.storage.updateObject(oldId, superseded);

    const newObj = {
      ...newObjectInput,
      id: crypto.randomUUID(),
      type: oldObj.type,
      created_at: now,
      updated_at: now,
      source: 'user' as Source,
      status: 'active' as const,
      confidence: null,
      tags: (newObjectInput.tags as string[]) ?? oldObj.tags,
      previous_version_id: oldId,
    };

    const schema = ObjectSchemas[oldObj.type];
    const parsed = schema.parse(newObj) as AnyObject;
    this.storage.insertObject(parsed);

    const evt = createEvent('superseded', oldId, oldObj.type, 'user', 'user', {
      new_object_id: parsed.id,
      old_object: oldObj,
    });
    this.storage.appendEvent(LedgerEventSchema.parse(evt));

    const createdEvt = createEvent('created', parsed.id, parsed.type, 'user', 'user', {
      object: parsed,
      supersedes: oldId,
    });
    this.storage.appendEvent(LedgerEventSchema.parse(createdEvt));
    this.storage.invalidateViewCache();

    return parsed;
  }

  /**
   * 硬删除 — 数据主权操作。
   * 从 raw_materials 物理移除对象，但事件账本保留删除记录。
   * 仅用于用户明确要求"彻底删除我的数据"。
   */
  hardDelete(id: string): void {
    const obj = this.storage.getObject(id);
    if (!obj) throw new Error(`对象不存在: ${id}`);

    // 从 raw_materials 物理删除
    this.storage.deleteObjectPermanent(id);

    // 事件账本保留记录（append-only，不删除事件）
    const evt = createEvent('hard_deleted', id, obj.type, 'user', 'user', {
      object_snapshot: obj,
      reason: '用户行使数据主权，要求物理删除',
    });
    this.storage.appendEvent(LedgerEventSchema.parse(evt));
    this.storage.invalidateViewCache();
  }

  // ─── 5. 生成视图 ─────────────────────────────────────────

  /**
   * 生成视图 — 从 raw_materials + event_ledger 计算。
   * 结果缓存到 view_cache，数据变更时自动失效。
   * Level 0 可用：纯规则计算，不依赖模型。
   */
  generateView<T>(viewKey: string, compute: () => T): T {
    const cached = this.storage.getViewCache<T>(viewKey);
    if (cached !== null) return cached;

    const result = compute();
    this.storage.setViewCache(viewKey, result);
    return result;
  }

  /** 视图可重算：清除缓存后重新计算 */
  recomputeView<T>(viewKey: string, compute: () => T): T {
    this.storage.invalidateViewCache(viewKey);
    return this.generateView(viewKey, compute);
  }

  // ─── 类型状态转换（经状态机校验）────────────────────────

  /**
   * 转换对象的类型特有状态（如 action: pending→done）。
   * 经状态机校验合法性，记录 updated 事件。
   */
  transitionTypeStatus(id: string, newStatus: string): AnyObject {
    const obj = this.storage.getObject(id);
    if (!obj) throw new Error(`对象不存在: ${id}`);

    const statusField = services.getTypeStatusField(obj.type);
    if (!statusField) throw new Error(`对象类型 ${obj.type} 无类型特有状态`);

    const currentStatus = (obj as Record<string, unknown>)[statusField] as string;
    services.validateTypeStatusTransition(obj.type, statusField, currentStatus, newStatus);

    const updates: Record<string, unknown> = { [statusField]: newStatus };
    // 行动完成时记录 completed_at
    if (obj.type === 'action' && newStatus === 'done') {
      updates.completed_at = new Date().toISOString();
    }
    // 目标完成时记录 completed_at（旧字段 achieved_at 由存储归一化迁移）
    if (obj.type === 'goal' && newStatus === 'completed') {
      updates.completed_at = new Date().toISOString();
    }
    // 承诺履行时记录 fulfilled_at
    if (obj.type === 'commitment' && newStatus === 'fulfilled') {
      updates.fulfilled_at = new Date().toISOString();
    }

    const updated = this.updateObject(id, updates);
    // 单一权威级联（M2B·B1 收尾）：结束目标时连带其唯一关联的活跃承诺，
    // 避免"步骤都做完、目标已结束，承诺还占着此刻最重要"。
    // 仅 goal → commitment 单向级联（承诺是目标的派生），不反向自动完成目标。
    if (obj.type === 'goal' && (newStatus === 'completed' || newStatus === 'released')) {
      const linked = this.queryContext({ type: 'commitment', status: 'active' })
        .find((c) => {
          const co = c as Record<string, unknown>;
          return co.related_goal_id === id && co.commitment_status === 'active';
        });
      if (linked) {
        this.transitionTypeStatus(linked.id, newStatus === 'completed' ? 'fulfilled' : 'withdrawn');
      }
    }

    return updated;
  }

  /**
   * 完成行动并记录一句话结果。
   * 写入 action_status=done + completed_at + result_note，记录 updated 事件。
   * 知行校准（0007）：可附带差距类型与"省"的出口——均为可选，跳过即"这次不解释"。
   */
  completeAction(
    id: string,
    resultNote?: string,
    calibration?: { gap_reason?: string | null; next_resolution?: string | null },
  ): AnyObject {
    const obj = this.storage.getObject(id);
    if (!obj) throw new Error(`对象不存在: ${id}`);
    if (obj.type !== 'action') throw new Error(`对象不是行动: ${id}`);

    const statusField = services.getTypeStatusField('action')!;
    const currentStatus = (obj as Record<string, unknown>)[statusField] as string;
    services.validateTypeStatusTransition('action', statusField, currentStatus, 'done');

    if (
      calibration?.gap_reason != null &&
      calibration.gap_reason !== '' &&
      !services.isValidGapReason(calibration.gap_reason)
    ) {
      throw new Error(`未知的差距类型: ${calibration.gap_reason}`);
    }
    if (
      calibration?.next_resolution != null &&
      calibration.next_resolution !== '' &&
      !services.isValidNextResolution(calibration.next_resolution)
    ) {
      throw new Error(`未知的校准出口: ${calibration.next_resolution}`);
    }

    const updates: Record<string, unknown> = {
      [statusField]: 'done',
      completed_at: new Date().toISOString(),
    };
    if (resultNote !== undefined) {
      updates.result_note = resultNote;
    }
    if (calibration?.gap_reason !== undefined) {
      updates.gap_reason = calibration.gap_reason || null;
    }
    if (calibration?.next_resolution !== undefined) {
      updates.next_resolution = calibration.next_resolution || null;
    }

    return this.updateObject(id, updates);
  }

  /**
   * 组装当前情境摘要 — 供 AI 对话注入上下文。
   * Level 0 可用。
   */
  assembleContext() {
    return services.assembleContext(this);
  }

  /** 归档对象（active → archived） */
  archive(id: string): AnyObject {
    const obj = this.storage.getObject(id);
    if (!obj) throw new Error(`对象不存在: ${id}`);
    services.validateLifecycleTransition(obj.type, obj.status, 'archived');

    const updated = { ...obj, status: 'archived' as const, updated_at: new Date().toISOString() };
    this.storage.updateObject(id, updated);

    const evt = createEvent('archived', id, obj.type, 'user', 'user', {
      previous_status: obj.status,
    });
    this.storage.appendEvent(LedgerEventSchema.parse(evt));
    this.storage.invalidateViewCache();
    return updated;
  }

  // ─── 页面视图（Level 0 可用）────────────────────────────
  // 视图键带内核版本：结构变化时旧缓存自动失效（用户无感）

  /** 获取「此刻」页视图（带缓存） */
  getNowView() {
    return this.generateView(`now-view@${this.version}`, () => services.generateNowView(this));
  }

  /** 获取「成长」页视图（带缓存） */
  getGrowthView() {
    return this.generateView(`growth-view@${this.version}`, () => services.generateGrowthView(this));
  }

  // ─── Level 0 规则引擎 ───────────────────────────────────

  /** 运行全部 Level 0 规则 */
  runRules(now?: Date) {
    return services.runAllRules(this, now);
  }

  /** 基于规则生成候选提案（不直接写入，返回供 proposeChange） */
  getRuleBasedProposals(now?: Date) {
    return services.generateRuleBasedProposals(this, now);
  }

  /**
   * 自动执行 Level 0 规则并将候选提案提交到确认门。
   * 注意：提案仍需用户确认，不会直接写入。
   */
  runRuleProposals(now?: Date) {
    const candidates = services.generateRuleBasedProposals(this, now);
    const proposals = [];
    for (const candidate of candidates) {
      proposals.push(this.proposeChange({
        object_type: candidate.object_type,
        proposed_object: candidate.proposed_object,
        rationale: candidate.rationale,
        impact: candidate.impact,
        confidence: candidate.confidence,
        model_used: 'rule-based',
      }));
    }
    return proposals;
  }

  // ─── 提醒处置状态（C2-b，治理层持久化于 storage.reminder_state）──────

  /** 读取提醒处置状态（结构化副本） */
  private readReminderState(): services.ReminderStateMap {
    return (this.storage.getReminderState() ?? {}) as services.ReminderStateMap;
  }

  private writeReminderState(state: services.ReminderStateMap): void {
    this.storage.setReminderState(state as unknown as Record<string, unknown>);
    this.storage.flush();
  }

  /**
   * 用户对一条提醒做处置。
   * @param decision snoozed=稍后（默认24h）/ dismiss-object=该任务不再提示（实质变化自动复位）/ dismiss-forever=永久关闭
   * 拒绝不要求理由；不修改任何业务对象。
   */
  decideReminder(
    ruleId: string,
    objectId: string | null,
    decision: services.ReminderDecisionKind,
    opts?: { snoozeMs?: number },
  ): void {
    const state = services.decideReminder(this.readReminderState(), this, {
      ruleId,
      objectId,
      decision,
      snoozeMs: opts?.snoozeMs,
    });
    this.writeReminderState(state);
  }

  /**
   * 获取当前应当展示的提醒：运行规则 → 套用处置状态（稍后/关闭/复位）→ GC 失效条目。
   * 纯规则结果用 runRules()；本方法是"被用户处置过滤后"的视图。
   */
  getReminderFindings(now: Date = new Date()): services.RuleFinding[] {
    const findings = services.runAllRules(this, now);
    const state = this.readReminderState();
    const { visible, prunedKeys } = services.applyReminderState(findings, state, this, now);
    if (prunedKeys.length > 0) {
      const next = { ...state };
      for (const k of prunedKeys) delete next[k];
      this.writeReminderState(next);
    }
    return visible;
  }

  /** 重置全部"已关闭/稍后"的提醒（设置里的最小入口） */
  resetAllReminders(): void {
    this.writeReminderState({});
  }

  // ─── 全量导出 ─────────────────────────────────────────────

  // ─── Phase 6: 文档导入 ───────────────────────────────────

  /**
   * 导入文档 — 外部信息进入内核的入口。
   * 保存原稿 + 可解析结构（v2 预留①），记录 document_imported 事件（v2 预留③）。
   * Level 0 可用：纯存储，不依赖模型。
   */
  importDocument(input: {
    title: string;
    content: string;
    original_format?: string;
    file_size?: number;
    privacy_level?: 'public' | 'personal' | 'sensitive';
    metadata?: Record<string, unknown>;
  }): AnyObject {
    const now = new Date().toISOString();
    const structure = parseDocumentStructure(input.content, input.original_format);
    const contentHash = simpleHash(input.content);

    const doc = AnyObjectSchema.parse({
      id: crypto.randomUUID(),
      type: 'document',
      title: input.title,
      content: input.content,
      source_type: 'imported',
      original_format: input.original_format ?? null,
      file_size: input.file_size ?? input.content.length,
      privacy_level: input.privacy_level ?? 'personal',
      metadata: input.metadata ?? {},
      structure,
      created_at: now,
      updated_at: now,
      source: 'tool',
      status: 'active',
      confidence: null,
      tags: [],
    });

    this.storage.insertObject(doc);

    const evt = createEvent('document_imported', doc.id, 'document', 'user', 'tool', {
      filename: input.title,
      format: input.original_format,
      file_size: input.file_size,
      content_hash: contentHash,
      heading_count: structure.headings.length,
      paragraph_count: structure.paragraphs.length,
    });
    this.storage.appendEvent(LedgerEventSchema.parse(evt));
    this.storage.invalidateViewCache();

    return doc;
  }

  /** 列出已导入文档 */
  listDocuments(): AnyObject[] {
    return this.storage.queryObjects({ type: 'document', status: 'active' })
      .sort((a, b) => (b.created_at as string).localeCompare(a.created_at as string));
  }

  /**
   * 添加派生产物（摘要/知识点等）。
   * v2 预留②：带来源文档 ID、来源位置、版本号。
   */
  addDerivedArtifact(input: {
    artifact_type: 'summary' | 'knowledge_points' | 'mindmap' | 'other';
    content: string;
    source_document_id: string;
    source_locations?: Array<{ paragraph_index?: number; page?: number; excerpt?: string }>;
    model_used?: string;
    generation_meta?: Record<string, unknown>;
  }): AnyObject {
    const now = new Date().toISOString();
    const artifact = AnyObjectSchema.parse({
      id: crypto.randomUUID(),
      type: 'derived_artifact',
      artifact_type: input.artifact_type,
      content: input.content,
      source_object_ids: [input.source_document_id],
      source_document_id: input.source_document_id,
      source_locations: input.source_locations ?? [],
      generated_at: now,
      model_used: input.model_used ?? null,
      version: 1,
      generation_meta: input.generation_meta ?? {},
      created_at: now,
      updated_at: now,
      source: input.model_used ? 'ai-proposal' : 'system',
      status: 'active',
      confidence: null,
      tags: [],
    });

    this.storage.insertObject(artifact);

    const evt = createEvent('artifact_generated', artifact.id, 'derived_artifact', 'system', 'system', {
      artifact_type: input.artifact_type,
      source_document_id: input.source_document_id,
      model_used: input.model_used ?? null,
      version: 1,
    });
    this.storage.appendEvent(LedgerEventSchema.parse(evt));
    this.storage.invalidateViewCache();

    return artifact;
  }

  /** 获取文档的派生产物 */
  getDocumentArtifacts(documentId: string): AnyObject[] {
    return this.storage.queryObjects({ type: 'derived_artifact', status: 'active' })
      .filter(a => (a as Record<string, unknown>).source_document_id === documentId);
  }

  /**
   * 派生删除 — 删除文档时同步删除其所有派生物。
   * v1.3 §2.5：原始内容删除后，摘要、向量、视图、缓存同步删除，不留残余。
   * 记录 derived_deleted 事件（v2 预留③）。
   */
  deleteDocumentWithArtifacts(documentId: string, hardDelete = false): { deleted_document: AnyObject; deleted_artifacts: AnyObject[] } {
    const doc = this.storage.getObject(documentId);
    if (!doc) throw new Error(`文档不存在: ${documentId}`);
    if (doc.type !== 'document') throw new Error(`对象不是文档: ${documentId}`);

    // 查找并删除所有关联的派生物
    const artifacts = this.getDocumentArtifacts(documentId);
    const deletedArtifacts: AnyObject[] = [];

    for (const artifact of artifacts) {
      if (hardDelete) {
        this.storage.deleteObjectPermanent(artifact.id);
      } else {
        const updated = { ...artifact, status: 'deleted' as const, updated_at: new Date().toISOString() };
        this.storage.updateObject(artifact.id, updated);
        deletedArtifacts.push(updated);
      }

      const evt = createEvent('derived_deleted', artifact.id, 'derived_artifact', 'user', 'user', {
        source_document_id: documentId,
        reason: '原始文档删除，派生删除',
        hard_delete: hardDelete,
      });
      this.storage.appendEvent(LedgerEventSchema.parse(evt));
    }

    // 删除文档本身
    let deletedDoc: AnyObject;
    if (hardDelete) {
      this.storage.deleteObjectPermanent(documentId);
      deletedDoc = doc;
      const evt = createEvent('hard_deleted', documentId, 'document', 'user', 'user', {
        object_snapshot: doc,
        cascade_deleted_artifacts: artifacts.map(a => a.id),
        reason: '用户删除文档及派生物',
      });
      this.storage.appendEvent(LedgerEventSchema.parse(evt));
    } else {
      deletedDoc = this.softDelete(documentId);
    }

    this.storage.invalidateViewCache();
    return { deleted_document: deletedDoc, deleted_artifacts: deletedArtifacts };
  }

  // ─── 全量导出 ─────────────────────────────────────────────

  /**
   * 全量导出（D3a-2 §10，schema_version=4）：
   * - portable（默认）：三域当前态 + 最小信封 + 关联体 + 权威 ProposalRecord，
   *     present 内容体省略（导入侧落 omitted_by_export 占位），redacted/omitted 仍携带；
   * - full_audit（显式）：携带全部内容体；redacted 永远只导墓碑，不从备份补正文。
   * 导出本身也是事件（导出事件发生在快照之后，不进入本次导出）。
   */
  exportAll(opts: { mode?: ExportMode } = {}): ExportData {
    const mode: ExportMode = opts.mode ?? 'portable';
    const all = this.storage.getAllObjects();
    // M4 步 2（用户裁决③）：便携导出（JSON / Markdown，以及复用同一导出包的 canvas 导入）
    // 一律**排除**来源证据与来源授权，以及任何可还原它们的记录。
    // 理由：来源证据是「非成长数据」，不属个人成长档案；授权与撤销是治理记录，
    // 也不能随便携包被复制到别的库（否则等于把授权外带）。这里在 partition 之前过滤，
    // 是 JSON / Markdown / canvas 三条导出路径的单一收口；
    // 同时避免 markdown-export 的 TYPE_DISPLAY/BODY_FIELD_BY_TYPE 缺项把 raw_text 泄漏进 YAML meta。
    const exportable = all.filter(
      (o) => o.type !== 'source_evidence' && o.type !== 'source_authorization',
    );
    const { growth, workspace, governance } = partitionByDomain(exportable);

    const triples = typeof this.storage.getEventTriples === 'function'
      ? this.storage.getEventTriples()
      : (this.inlineEventFallbackAllowed()
          ? this.storage.getAllEvents().map((ev, i) => projectLegacyEvent(ev, { ledgerSeq: i }))
          : []);
    // M4 收口 §3：来源关联体（source link，含文件名/来源标识/授权状态）与来源对象同一边界——
    // 整三元组（信封+关联体+内容体）一起排除，保证包内引用闭合（对象、事件、关联体、内容体同进同出）。
    const routedTriples = triples.filter((tr) => !(tr.link && tr.link.link_kind === 'source'));
    const envelopes = routedTriples.map((tr) => tr.envelope);
    const links = routedTriples
      .filter((tr): tr is EventTriple & { link: EventLinkBody } => tr.link !== null)
      .map((tr) => tr.link);
    const eventTriples: EventTriplesExport = { envelopes, links, bodies: [] };
    if (mode === 'full_audit') {
      // 全部内容体原样携带（present 可往返；redacted 是墓碑；omitted 是占位），不补正文
      eventTriples.bodies = routedTriples
        .filter((tr): tr is EventTriple & { body: EventBody } => tr.body !== null)
        .map((tr) => tr.body);
    } else {
      // portable：present 正文省略（导入侧生成 omitted_by_export 占位）；
      // redacted 墓碑/omitted 占位无正文无哈希，必须随包携带以保持三态语义不混淆
      eventTriples.bodies = routedTriples
        .filter((tr): tr is EventTriple & { body: EventBody } =>
          tr.body !== null && tr.body.body_status !== 'present')
        .map((tr) => tr.body);
    }

    const proposalRecords = typeof this.storage.getProposalRecords === 'function'
      ? this.storage.getProposalRecords()
      : Array.from(this.proposalRecords.values());

    const data: ExportData = {
      exported_at: new Date().toISOString(),
      version: this.version,
      schema_version: 4,
      // D4-0：导出包**显式**携带格式版本（与 schema_version 语义解耦）。
      // 导出端必须写该字段；只有 D4-0 之前产出的历史包才缺它，
      // 导入侧据"缺字段"识别为 LEGACY_EXPORT_FORMAT_VERSION，不按最新版猜测。
      export_format_version: EXPORT_FORMAT_VERSION,
      export_mode: mode,
      growth_records: growth,
      workspace_records: workspace,
      governance_records: governance,
      event_triples: eventTriples,
      proposal_records: proposalRecords,
      // P1-2：v4 只导出候选当前态唯一权威 proposal_records，不再序列化 legacy proposals 视图
    };

    // 系统事件使用 nil UUID 作为 object_id（合法 UUID 格式）
    const SYSTEM_ID = '00000000-0000-0000-0000-000000000000';
    const evt = createEvent('exported', SYSTEM_ID, 'document' as ObjectType, 'system', 'system', {
      object_count: data.growth_records.length,
      workspace_record_count: data.workspace_records.length,
      governance_record_count: data.governance_records.length,
      event_count: envelopes.length,
      format: 'json',
      export_mode: mode,
    });
    // hardening-4 P0-B：导出审计事件走统一领域事务：inline/shadow 写内联+三层影子；
    // triple_authoritative 走三层原生路径（只增信封/关联/内容体，绝不重建 event-ledger.json）。
    // 一次导出恰好新增一条 exported 事件，且导出包是此前快照、不含其自身。
    this.storage.commitDomain({
      command: 'ExportData',
      appendEvents: [LedgerEventSchema.parse(evt)],
    });
    return data;
  }

  /**
   * 导入（D3a-2-hardening：preflight 零写入 → 整包严格校验 → 单次原子 materialize）。
   *
   * 内部能力：不暴露 UI/IPC 出口；目标库预期为空或同源副本，通用两库合并不在此职责内。
   * - v1-v3：对象三分区/raw_materials + 内联 event_ledger（逐条严格解析；boundary-closeout 起
   *   非法数据/同 ID 异内容同样整包 fail-closed，不再计数后继续），内联事件先投影为三层再走同一
   *   原子批次；兼容旧 Proposal 视图（转 ProposalRecord）；
   * - v4：event_triples 原生三层导入，绝不逆向拼回旧 LedgerEvent：
   *   portable 缺内容体是合法 content_body_omitted；redacted 关联体是合法墓碑、原生保留；
   *   整包唯一性/引用闭合/has_* 与档位一致性由 validateImportTriplePackage 在写入前严格校验；
   *   proposal_records 非法记录整包拒绝。
   * 所有写入通过后端 commitImportBatch 一次事务完成，中途失败不留半导入库；
   * 只读后端（MainProcessAdapter）无该端口时 fail-closed 抛 ERR_NOT_MIGRATED。
   */
  /**
   * D4-1：导入的**只读校验阶段**（preflight）——从 `importFromExport` 原样抽出，
   * 供正式导入与只读预览**共用同一套校验链**。
   *
   * 为什么必须共用而不是各写一份：预览若另写一套校验，就会出现"预览通过、执行拒绝"
   * 或更危险的"预览拒绝、执行放行"。用户裁决明确要求预览调用**真实只读校验链**，
   * 且不得用"调用正式 importer 再回滚"来模拟。
   *
   * 本方法**保证零写入**：只读 `storage` 的查询端口，不调用 commitImportBatch /
   * flush / rebuildProposals，不追加任何审计事件，不推进 generation。
   *
   * @returns 校验通过后的待写入内容 + 分类统计（正式导入据此执行同一批写入）
   * @throws StorageError 任一环节不合法即抛出（正式导入与预览都同样 fail-closed）
   */
  private preflightImport(input: Record<string, unknown>): {
    summary: ImportSummary;
    newObjects: AnyObject[];
    incomingTriples: EventTriple[];
    newProposalRecords: ProposalRecord[];
    decisions: ImportDecisions;
  } {
    // D4-0：**包格式版本兼容判定必须是第一道门**，先于任何对象/事件解析与写入。
    // 缺字段 ⇒ 冻结为历史格式（不是"按最新版猜测"）；未知类型/0/负数/未来版本 ⇒ 明确拒绝；
    // 拒绝发生在任何写入之前，故逐文件 SHA 零变化。
    const compat = classifyExportFormatCompat(input);
    if (!compat.ok) {
      throw new StorageError(compat.code as never, compat.reason);
    }
    // D4-1h：**模型版本与包形态的权威识别**（第二道门）。
    // 此前只用 `typeof schema_version === 'number' && >= 4` 分流，其余全落 legacy，
    // 导致 `{}`/`[]` 得到"全零成功预览"、`"4"` 静默忽略 event_triples、
    // `4.5`/`99` 无上界拒绝。此处显式判定，不留"未知即 legacy"的兜底。
    const identity = identifyImportPackage(input);
    const sv = identity.modelVersion;
    const isV4 = identity.shape === 'v4_triples';
    const exportMode: ExportMode = input.export_mode === 'full_audit' ? 'full_audit' : 'portable';

    const summary: ImportSummary = {
      source_schema_version: sv,
      source_export_format_version: compat.formatVersion,
      export_format_source: compat.source,
      objects_inserted: 0,
      objects_skipped_same: 0,
      object_conflicts: [],
      events_appended: 0,
      events_skipped_same: 0,
      events_unreassemblable: 0,
      event_parse_failures: 0,
      content_body_omitted: 0,
      content_bodies_restored: 0,
      ledger_seq_gaps: 0,
      proposal_records_upserted: 0,
    };

    /**
     * 逐记录判定（D4-1h）：预览摘要必须绑定"具体哪些 ID 做了什么"，
     * 而不是只绑数量——否则"A 新增、B 跳过"与"A 跳过、B 新增"在计数与类型分布
     * 完全相同时会得到同一摘要，但实际操作完全不同。
     */
    const decisions: ImportDecisions = {
      objectsInserted: [],
      objectsSkipped: [],
      eventsAppended: [],
      eventsSkipped: [],
      contentBodiesRestored: [],
      contentBodyRestoreBefore: [],
      proposalsInserted: [],
      proposalsSkipped: [],
    };

    // ── ① 对象：收集 + 预检（只读，不写入）──
    const rawObjs: unknown[] = [];
    const collect = (v: unknown) => {
      if (Array.isArray(v)) rawObjs.push(...v);
      else if (v && typeof v === 'object') rawObjs.push(...Object.values(v as Record<string, unknown>));
    };
    collect(input.growth_records);
    collect(input.workspace_records);
    collect(input.governance_records);
    if (input.raw_materials) collect(input.raw_materials);

    const newObjects: AnyObject[] = [];
    // D4-4/5 hardening（评审 E 矩阵口径）+ D4 复验收紧（YG 复核驱动）：
    // redacted 墓碑是最小信封，不保留对象关联（隐私设计：擦除后 id 不可回查），
    // 因此"对象 id 是否已擦"无法按账本逐 id 核对。唯一可用的复活凭据是**保留的
    // erasure_request 治理对象**——completed 且 scope_kind === 'global' 且
    // hard_delete === true 的请求，其 cutoff 覆盖 requested_at 之前的全部数据。
    //   ① 只筛 scope_kind === 'global'：非全域请求（time_range / single_object /
    //      thread）不构成全量擦除证据，不能用来拒绝导入。
    //   ② 取排序后最新的一条（.pop() 而非 .at(0)）：若有多次 global hard
    //      T1 < T2，则 T2 才是当前时刻真正分界——created_at < T2 的业务对象曾在
    //      最新一次擦除时存活而被抹去；设若只取最早 T1，则会让 created_at ∈ [T1,T2)
    //      的合法后续新建对象被错误禁入。取最新既覆盖「更早的擦除被后续全域擦除
    //      吸收」，也避免在该窗口留下复活缺口。
    //   ③ E7 口径：hard 后新建对象 created_at 晚于最新 global hard，合法放行。
    const globalHardCompletedAt = this.storage.getAllObjects()
      .filter((o) => o.type === 'erasure_request'
        && (o as { scope_kind?: string }).scope_kind === 'global'
        && (o as { request_status?: string }).request_status === 'completed'
        && (o as { hard_delete?: boolean }).hard_delete === true)
      .map((o) => (o as { requested_at: string }).requested_at)
      .sort()
      .pop() ?? null;
    for (const candidate of rawObjs) {
      const parsed = AnyObjectSchema.safeParse(normalizeLegacyObject(candidate as Record<string, unknown>));
      // boundary-closeout P0-1：导入定位为空库恢复/同源重放，非法对象与同 ID 异内容一律
      // 在任何写入前整包 fail-closed（通用两库选择性合并以后另做 Merge Plan，不混入恢复导入）
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new StorageError(
          'ERR_IMPORT_INVALID',
          '导入对象 Schema 校验失败，整包拒绝: ' + ((candidate as { id?: string })?.id ?? '(无 id)') +
            ' ' + (issue?.path.join('.') ?? '') + ' ' + (issue?.message ?? ''),
        );
      }
      const obj = parsed.data as AnyObject;
      // M4 步 2（用户裁决③）：便携包**不得携带**来源证据或来源授权。
      // 这两类是「非成长数据 / 治理记录」，随包导入等于把授权与证据外带进另一个库，
      // 也可能绕过来源撤销与擦除。这里在**任何写入之前**整包拒绝（JSON / Markdown / canvas
      // 三条导入路径都经过本循环），绝不静默忽略后仍报导入成功。
      if (obj.type === 'source_evidence' || obj.type === 'source_authorization') {
        throw new StorageError(
          'ERR_IMPORT_INVALID',
          '导入包携带来源证据或来源授权记录，按契约整包拒绝（这两类不随便携包迁移）: ' +
            obj.type + ' ' + obj.id,
        );
      }
      const existing = this.storage.getObject(obj.id);
      if (existing) {
        if (deepEqualObj(existing, obj)) {
          summary.objects_skipped_same += 1;
          decisions.objectsSkipped.push(obj.id);
        } else {
          throw new StorageError(
            'ERR_ID_CONFLICT',
            '导入对象与既有内容同 id 异内容，整包拒绝（选择性合并请走专门 Merge Plan）: ' + obj.id,
          );
        }
        continue;
      }
      // D4-4/5 hardening + 复验收紧：最新一次 global hard 完成后，登记时刻之前的
      // 业务对象属于被擦 lineage——Markdown 旧目录回灌（不带三层、无 event_id
      // 可冲突）放行即复活。E7 口径：hard 后新建对象（created_at 晚于最新
      // global hard）合法放行。
      if (globalHardCompletedAt !== null) {
        const createdAt = typeof obj.created_at === 'string' ? obj.created_at : '';
        const isBusiness = obj.type !== 'erasure_request';
        if (isBusiness && createdAt !== '' && createdAt < globalHardCompletedAt) {
          throw new StorageError(
            'ERR_CONTENT_ERASED',
            '内容体已擦除（global hard），禁止通过导入复活，整包拒绝: ' + obj.id,
          );
        }
      }
      newObjects.push(obj);
      decisions.objectsInserted.push(obj.id);
    }

    // ── ② 事件：统一为三层 triples（legacy 投影 / v4 原生），并对既有库做同 id 预检 ──
    const existingTriples = new Map<string, EventTriple>();
    if (typeof this.storage.getEventTriples === 'function') {
      for (const tr of this.storage.getEventTriples!()) existingTriples.set(tr.envelope.event_id, tr);
    } else if (this.inlineEventFallbackAllowed()) {
      this.storage.getAllEvents().forEach((ev, i) => {
        const tr = projectLegacyEvent(ev, { ledgerSeq: i });
        existingTriples.set(tr.envelope.event_id, tr);
      });
    }
    // D3a-3-2：非 inline 稳态且无三层端口时 existingTriples 保持空（fail-closed，不借内联重建）

    const incomingTriples: EventTriple[] = [];

    if (isV4) {
      // v4：整包严格校验（唯一性/引用闭合/档位一致），违例直接抛错、零写入
      const validated = validateImportTriplePackage(input.event_triples, exportMode);
      summary.content_body_omitted = validated.contentBodyOmitted;
      summary.ledger_seq_gaps = validated.seqGapCount;
      // 稳定包指纹：对象按 id 排序、三层按来源 seq 排序、候选按 id 排序后取 canonical 校验和
      const allInObjects = [
        ...(Array.isArray(input.growth_records) ? input.growth_records : []),
        ...(Array.isArray(input.workspace_records) ? input.workspace_records : []),
        ...(Array.isArray(input.governance_records) ? input.governance_records : []),
        ...(Array.isArray(input.raw_materials) ? input.raw_materials : []),
      ] as Array<{ id?: string }>;
      const canonicalPackage = {
        mode: exportMode,
        objects: [...allInObjects].sort((a, b) => String(a.id ?? '').localeCompare(String(b.id ?? ''))),
        triples: validated.triples.map((tr) => ({
          envelope: { ...tr.envelope, ledger_seq: 0 },
          link: tr.link,
          body: tr.body,
        })),
        proposal_records: (Array.isArray(input.proposal_records) ? input.proposal_records : [])
          .slice()
          .sort((a, b) => String((a as { id?: string }).id ?? '').localeCompare(String((b as { id?: string }).id ?? ''))),
      };
      summary.import_id = checksumOf(canonicalPackage);
      for (const tr of validated.triples) {
        // M4 收口 §3：仅携带来源关联体（source link）的包绕不过对象层过滤，这里统一整包拒绝
        if (tr.link && tr.link.link_kind === 'source') {
          throw new StorageError('ERR_IMPORT_INVALID', '导入包携带来源关联体（来源登记/授权状态），按契约整包拒绝，未做任何修改: ' + tr.envelope.event_id);
        }
        const eid = tr.envelope.event_id;
        const exist = existingTriples.get(eid);
        if (exist) {
          // boundary-closeout P0-1/P0-2：同 event_id 走三态转换状态机——
          // 幂等/不降级则跳过；omitted→present 补全交后端在同一事务执行；
          // redacted 复活/导入擦除/其余异内容一律在写入前整包 fail-closed
          const transition = classifyBodyTransition({
            existingBody: exist.body,
            incomingBody: tr.body,
            envelopeEqual: envelopeContentEqual(exist.envelope, tr.envelope),
            linkEqual: deepEqualObj(exist.link, tr.link),
          });
          switch (transition.kind) {
            case 'idempotent':
            case 'skip_downgrade':
              summary.events_skipped_same += 1;
              decisions.eventsSkipped.push(eid);
              continue;
            case 'restore':
              // 补全三元组交后端原子替换 omitted 占位（不新增信封/存根/内联事件）。
              // D4-1h：补全**不是**"新增事件"，必须分开统计与记账——
              // 此前把其长度全部计入 events_to_append，界面会误报新增事件数。
              incomingTriples.push(tr);
              decisions.contentBodiesRestored.push(eid);
              decisions.contentBodyRestoreBefore.push({
                event_id: eid,
                before_body_status: String((exist.body && exist.body.body_status) || 'absent'),
              });
              continue;
            case 'reject_redacted_revival':
              throw new StorageError('ERR_CONTENT_ERASED', '内容体已擦除（redacted），禁止通过导入复活，整包拒绝: ' + eid);
            case 'reject_redaction_by_import':
            case 'conflict':
            default:
              throw new StorageError('ERR_ID_CONFLICT', '导入事件同 id 异三层内容，整包拒绝: ' + eid + '（' + transition.reason + '）');
          }
        }
        incomingTriples.push(tr);
        decisions.eventsAppended.push(eid);
      }
    } else {
      // v1-v3：内联事件逐条严格解析；恢复导入路径下真实非法数据同样整包拒绝（不再计数后继续）
      const legacyInline: LedgerEvent[] = [];
      if (Array.isArray(input.event_ledger)) {
        for (const e of input.event_ledger) {
          const parsed = LedgerEventSchema.safeParse(e);
          if (!parsed.success) {
            const issue = parsed.error.issues[0];
            throw new StorageError('ERR_IMPORT_INVALID', 'legacy event_ledger 存在非法事件，整包拒绝: ' + (issue?.path.join('.') ?? '') + ' ' + (issue?.message ?? ''));
          }
          legacyInline.push(parsed.data);
        }
      }
      legacyInline.forEach((ev, i) => {
        const rebuilt = projectLegacyEvent(ev, { ledgerSeq: i });
        // M4 收口 §3：legacy 包同样禁止携带来源关联体（fail-closed 整包拒绝）
        if (rebuilt.link && rebuilt.link.link_kind === 'source') {
          throw new StorageError('ERR_IMPORT_INVALID', '导入包携带来源关联体（来源登记/授权状态），按契约整包拒绝，未做任何修改: ' + ev.id);
        }
        if (existingTriples.has(ev.id)) {
          const exist = existingTriples.get(ev.id)!;
          // legacy 同 id：整三层（忽略目标 seq）一致才幂等跳过，异内容整包拒绝
          if (envelopeContentEqual(exist.envelope, rebuilt.envelope)
            && deepEqualObj(exist.link, rebuilt.link)
            && deepEqualObj(exist.body, rebuilt.body)) {
            summary.events_skipped_same += 1;
            decisions.eventsSkipped.push(ev.id);
          } else {
            throw new StorageError('ERR_ID_CONFLICT', 'legacy 事件同 id 异内容，整包拒绝: ' + ev.id);
          }
          return;
        }
        incomingTriples.push(rebuilt);
        decisions.eventsAppended.push(ev.id);
      });
    }

    // ── ③ 候选记录：v4 权威桶严格校验（非法整包拒）；legacy Proposal 视图宽容转换 ──
    const newProposalRecords: ProposalRecord[] = [];
    if (Array.isArray(input.proposal_records) && input.proposal_records.length > 0) {
      for (const r of input.proposal_records) {
        const parsed = ProposalRecordSchema.safeParse(r);
        if (!parsed.success) {
          if (isV4) {
            const issue = parsed.error.issues[0];
            throw new StorageError(
              'ERR_IMPORT_INVALID',
              'v4 proposal_records 存在非法记录，整包拒绝: ' + (issue?.path.join('.') ?? '') + ' ' + (issue?.message ?? ''),
            );
          }
          continue;
        }
        const existing = typeof this.storage.getProposalRecord === 'function'
          ? this.storage.getProposalRecord!(parsed.data.id)
          : null;
        if (existing) {
          if (deepEqualObj(existing, parsed.data)) {
            decisions.proposalsSkipped.push(parsed.data.id);
            continue;
          }
          throw new StorageError('ERR_ID_CONFLICT', '导入候选记录同 id 异内容，整包拒绝: ' + parsed.data.id);
        }
        newProposalRecords.push(parsed.data);
        decisions.proposalsInserted.push(parsed.data.id);
      }
    }
    if (!isV4 && Array.isArray(input.proposals)) {
      for (const p of input.proposals) {
        const parsed = ProposalSchema.safeParse(p);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          throw new StorageError('ERR_IMPORT_INVALID', 'legacy proposals 存在非法记录，整包拒绝: ' + (issue?.path.join('.') ?? '') + ' ' + (issue?.message ?? ''));
        }
        // D4-1h：legacy 候选转换必须**确定性**，不得读系统时间。
        // 此前每次调用都取 `new Date()` 写入 updated_at ⇒ 同一份文件、同一目标状态
        // 在不同调用中产生不同候选记录：预览摘要随调用漂移，且第二次导入会因
        // updated_at 不同被判为同 id 异内容冲突（幂等被破坏）。
        // 现在从**包内已有时间字段**派生（见 deriveLegacyProposalImportTime）；
        // 不改动其他领域操作用的 proposalToRecord 时间语义。
        const importTime = deriveLegacyProposalImportTime(parsed.data);
        const record = this.proposalToRecord(parsed.data, importTime);
        const existing = typeof this.storage.getProposalRecord === 'function'
          ? this.storage.getProposalRecord!(record.id)
          : null;
        if (existing) {
          if (deepEqualObj(existing, record)) {
            decisions.proposalsSkipped.push(record.id);
            continue;
          }
          throw new StorageError('ERR_ID_CONFLICT', '导入候选记录同 id 异内容，整包拒绝: ' + record.id);
        }
        newProposalRecords.push(record);
        decisions.proposalsInserted.push(record.id);
      }
    }

    return { summary, newObjects, incomingTriples, newProposalRecords, decisions };
  }

  importFromExport(raw: unknown): ImportSummary {
    if (!raw || typeof raw !== 'object') {
      throw new StorageError('ERR_IMPORT_INVALID', '导入数据不是合法对象');
    }
    const input = raw as Record<string, unknown>;
    // 正式导入：与只读预览**共用同一套校验链**（preflightImport），之后才执行原子写入。
    const { summary, newObjects, incomingTriples, newProposalRecords } = this.preflightImport(input);

    // ── ④ 单次原子 materialize（后端必须支持；只读后端 fail-closed）──
    if (newObjects.length > 0 || incomingTriples.length > 0 || newProposalRecords.length > 0) {
      if (typeof this.storage.commitImportBatch !== 'function') {
        throw new StorageError(
          'ERR_NOT_MIGRATED',
          '当前存储后端不支持原子导入批次（commitImportBatch），拒绝逐条半导入',
        );
      }
      const result = this.storage.commitImportBatch!({
        objects: newObjects,
        triples: incomingTriples,
        proposalRecords: newProposalRecords,
      });
      summary.objects_inserted = result.objects_inserted;
      summary.events_appended = result.events_appended;
      summary.proposal_records_upserted = result.proposal_records;
      summary.content_bodies_restored = result.content_bodies_restored;
    }

    this.storage.flush();
    this.rebuildProposals();
    return summary;
  }

  /**
   * D4-1：**只读导入预览**——调用与正式导入完全相同的校验链（`preflightImport`），
   * 但**绝不写入**：不调 commitImportBatch、不 flush、不 rebuildProposals、
   * 不追加 imported/exported 审计、不推进 generation、不创建任何持久文件。
   *
   * 与 `importFromExport` 的关系（用户裁决要求）：
   *  - 共用同一套校验，**不是**"调用正式 importer 再回滚"；
   *  - 正式导入在下一片由 `importFromExport` 执行，二者对同一份字节给出一致判定。
   *
   * @returns 分类统计（新增/幂等跳过/数量）+ 稳定的内容摘要 `content_digest`
   * @throws StorageError 任一校验不通过（阻断原因由调用方脱敏后展示）
   */
  previewImportFromExport(raw: unknown): ImportPreview {
    if (!raw || typeof raw !== 'object') {
      throw new StorageError('ERR_IMPORT_INVALID', '导入数据不是合法对象');
    }
    const input = raw as Record<string, unknown>;
    const { summary, newObjects, newProposalRecords, decisions } = this.preflightImport(input);

    // 内容摘要：绑定**逐记录判定**（哪些 ID 新增/跳过/补全），而不只是数量。
    //  - 相同字节 + 相同目标库状态 ⇒ 相同摘要（可用于"预览与执行绑定"）；
    //  - 不含 preview_id（随机），不含任何路径/文件名/正文；
    //  - 目标库状态变化若**改变了本包的操作身份**（A 新增↔B 新增互换），
    //    即使计数与类型分布完全相同，摘要也会变 ⇒ 旧预览失效；
    //  - 仅新增"包外"对象（不影响本包判定）时摘要不变，不会误拒。
    // 所有 ID 数组规范排序，保证同现场多次预览稳定。
    const sorted = (v: string[]): string[] => v.slice().sort();
    const countsByType: Record<string, number> = {};
    for (const o of newObjects) {
      const t = String((o as { type?: string }).type ?? 'unknown');
      countsByType[t] = (countsByType[t] ?? 0) + 1;
    }
    const countsSorted = Object.keys(countsByType).sort()
      .map((k) => [k, countsByType[k]] as [string, number]);
    const restoreBeforeSorted = decisions.contentBodyRestoreBefore
      .slice()
      .sort((a, b) => a.event_id.localeCompare(b.event_id));

    const contentDigestInput = {
      schema_version: summary.source_schema_version,
      export_format_version: summary.source_export_format_version,
      import_id: summary.import_id ?? null,
      // 计数（供人读）与逐记录 ID（供判定）同时绑定
      counts: {
        objects_inserted: newObjects.length,
        objects_skipped_same: summary.objects_skipped_same,
        events_appended: decisions.eventsAppended.length,
        events_skipped_same: summary.events_skipped_same,
        content_bodies_restored: decisions.contentBodiesRestored.length,
        content_body_omitted: summary.content_body_omitted,
        proposal_records_upserted: newProposalRecords.length,
        counts_by_type: countsSorted,
      },
      decisions: {
        objects_inserted: sorted(decisions.objectsInserted),
        objects_skipped: sorted(decisions.objectsSkipped),
        events_appended: sorted(decisions.eventsAppended),
        events_skipped: sorted(decisions.eventsSkipped),
        content_bodies_restored: sorted(decisions.contentBodiesRestored),
        content_body_restore_before: restoreBeforeSorted,
        proposals_inserted: sorted(decisions.proposalsInserted),
        proposals_skipped: sorted(decisions.proposalsSkipped),
      },
    };

    return {
      schema_version: summary.source_schema_version,
      export_format_version: summary.source_export_format_version ?? LEGACY_EXPORT_FORMAT_VERSION,
      export_format_source: summary.export_format_source ?? 'legacy_absent',
      export_mode: input.export_mode === 'full_audit' ? 'full_audit' : 'portable',
      import_id: summary.import_id ?? null,
      objects_to_insert: newObjects.length,
      objects_skipped_same: summary.objects_skipped_same,
      events_to_append: decisions.eventsAppended.length,
      events_skipped_same: summary.events_skipped_same,
      content_bodies_to_restore: decisions.contentBodiesRestored.length,
      proposal_records_to_upsert: newProposalRecords.length,
      content_body_omitted: summary.content_body_omitted,
      counts_by_type: countsSorted.map(([type, count]) => ({ type, count })),
      conflict_policy: 'abort',
      content_digest: checksumOf(contentDigestInput),
    };
  }

  /** 持久化到磁盘 */
  flush(): void {
    this.storage.flush();
  }
}
