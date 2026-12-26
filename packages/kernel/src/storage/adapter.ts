/**
 * 存储适配器接口 — 三存储架构。
 *
 * 1. raw_materials: 对象当前状态（物化视图），读多写少
 * 2. event_ledger:   append-only 事件账本，只追加不修改
 * 3. view_cache:     派生视图缓存，可从 raw + ledger 重建
 *
 * 依据《个人成长内核规范 v0.5》第六章。
 * 后端可替换（JSON 文件 / SQLite / IndexedDB），接口不变。
 *
 * M3·D1 起：所有权威写入返回 WriteReceipt（见 M3-D1-STORAGE-CONTRACT）。
 * 统一语义：同 id 同内容幂等、同 id 异内容 ERR_ID_CONFLICT、更新不存在 ERR_NOT_FOUND、
 * 同幂等键只产生一条事件、删除不存在幂等成功（alreadyAbsent）、读按稳定 seq 排序。
 */
import type { AnyObject } from '../schema/objects';
import type { LedgerEvent } from '../schema/events';
import type { WriteReceipt } from './receipt';
import type { EventTriple, ObjectHistoryRow, SessionEventTriple } from '../schema/event-layers';
import type { RedactedEventBody, RedactedEventLink, EventTripleDraft } from '../schema/event-layers';
import type { RedactionTargetPlan } from '../schema/event-redaction';
import type { EraseDomainObjectsRequest, EraseDomainObjectsReceipt } from './domain-erasure';
import type { ProposalRecord } from '../schema/proposal-record';
import type { LedgerModeResolution } from '../schema/ledger-mode';
import type {
  ErasureCapabilityRegistry,
  ErasureCapabilityToken,
  ErasureMaintenanceBinding,
  ErasureMaintenanceAdvance,
  ErasureMaintenanceLease,
} from '../schema/erasure-capability';
import type { UpdateErasureRequestStatusRequest } from '../schema/erasure-status';
import type { ErasureClearedCacheKind } from '../schema/erasure-journal';

/** 查询过滤条件 */
export interface ObjectQuery {
  type?: string;
  status?: string;
  source?: string;
  tags?: string[];
  limit?: number;
  offset?: number;
}

/** 存储适配器接口 */
export interface StorageAdapter {
  // ── raw_materials ──
  /** 插入新对象（同 id 同内容幂等成功；同 id 异内容抛 ERR_ID_CONFLICT） */
  insertObject(obj: AnyObject): WriteReceipt;
  /** 按 ID 获取对象 */
  getObject(id: string): AnyObject | null;
  /** 查询对象列表（按稳定 seq 排序，不依赖时间戳） */
  queryObjects(query?: ObjectQuery): AnyObject[];
  /** 更新对象（整体替换；不存在抛 ERR_NOT_FOUND；内容相同幂等无变化） */
  updateObject(id: string, obj: AnyObject): WriteReceipt;
  /** 物理删除对象（不存在幂等成功、alreadyAbsent:true；事件账本保留记录） */
  deleteObjectPermanent(id: string): WriteReceipt;
  /** 获取所有对象（导出用，稳定 seq 序） */
  getAllObjects(): AnyObject[];

  // ── event_ledger (append-only) ──
  /**
   * 追加事件；同 event.id 内容一致幂等。
   * idem 显式给出领域命令名与 canonical 指纹时按其判定幂等/冲突（推荐，由领域命令层计算，
   * 不含主进程补的时间戳等易变字段）；否则退回按 event_type + {object_id,payload} 计算。
   * 同 idempotency_key 但命令或指纹不同 -> ERR_IDEMPOTENCY_CONFLICT。
   */
  appendEvent(
    event: LedgerEvent,
    idem?: { command: string; fingerprint: string },
    /**
     * D3a-1：与本事件**同一事务** upsert 的候选当前态权威记录（ProposalRecord）。
     * 事件落盘的同时候选桶必须一起落盘，崩溃时不会出现"有 proposed 事件无候选记录"的半态。
     */
    proposalRecords?: ProposalRecord[],
  ): WriteReceipt;
  /** 按对象 ID 获取事件历史（按 seq 顺序） */
  getEventsByObject(objectId: string): LedgerEvent[];
  /** 获取全部事件（导出/重算用，按 seq 顺序） */
  getAllEvents(): LedgerEvent[];
  /** 按幂等键查找事件（防重复） */
  getEventByIdempotencyKey(key: string): LedgerEvent | null;

  // ── view_cache ──
  /** 写入视图缓存 */
  setViewCache(key: string, value: unknown): void;
  /** 读取视图缓存 */
  getViewCache<T = unknown>(key: string): T | null;
  /** 使视图缓存失效 */
  invalidateViewCache(key?: string): void;

  // ── reminder_state（治理层：用户对规则提醒的处置决策，权威状态、非派生缓存）──
  /** 读取全部提醒处置状态（key = ruleId 或 ruleId:objectId） */
  getReminderState(): Record<string, unknown>;
  /** 整体写回提醒处置状态（由内核在决策/GC 后调用） */
  setReminderState(state: Record<string, unknown>): void;

  // ── 领域命令：对象+事件+meta 原子提交（M3·D1 多文件事务，见 M3-D1-TRANSACTION.md）──
  /**
   * 在一个事务内新增若干对象并追加若干事件，只推进一次 generation。
   * - 同 id 对象已存在且内容不同 -> ERR_ID_CONFLICT；同 event.id 已存在 -> ERR_ID_CONFLICT；
   * - idempotencyKey + command + fingerprint 命中 -> 回第一次原始回执（objects/events 为空、existing）；
   *   同键异内容 -> ERR_IDEMPOTENCY_CONFLICT；baseGeneration 过期 -> ERR_VERSION_CONFLICT。
   * 文件后端通过事务 journal 保证多文件"要么都改要么都不改"；内存后端同步原子。
   */
  commitDomain(req: DomainCommitRequest): DomainCommitResult;

  /**
   * 幂等台账查询（命令层重放判定用）：同键+同命令+同指纹 → hit（含第一次回执）；
   * 同键不同命令/内容 → conflict；未见 → new。只读，不推进 generation。
   */
  lookupIdempotency(
    key: string,
    command: string,
    fingerprint: string,
  ):
    | { status: 'new' }
    | { status: 'hit'; record: { command: string; fingerprint: string; receipt: import('./receipt').WriteReceipt; meta?: Record<string, unknown> } }
    | { status: 'conflict'; record: { command: string; fingerprint: string; receipt: import('./receipt').WriteReceipt; meta?: Record<string, unknown> } }
    | { status: 'erased'; record: import('./receipt').IdemTombstone };

  // ── D3a 事件三层 / 候选权威桶（文件与内存后端实现；web 后端 D3a-2 对齐，缺失时内核回退事件重放）──
  /**
   * 按 ledger_seq 顺序返回事件三层（信封 + 可擦关联体 + 可擦内容体）。
   * 默认 EventQueryPort：只保证读到最小信封；关联/内容体的 present/redacted/none 三态如实给出。
   * 不提供按 body_id 通用取正文的通道（设计 §6 读取四端口）。
   */
  getEventTriples?(): EventTriple[];
  /**
   * ObjectHistoryService 端口：按具体对象读其三层历史（按 seq 顺序）。
   * 关联体被擦除（redacted link）后不再匹配任何对象——擦除即切断"发生在谁身上"的关系。
   */
  getEventTriplesByObject?(objectId: string): EventTriple[];
  /**
   * D3a-3-2 hardening-3 P0-1/P1：会话/UI 列表用的**裁剪读模型**端口。
   * 返回 SessionEventTriple（link 为 SessionEventLinkDTO、body 仅状态 DTO），
   * 不含 payload/content_sha256/body_id，也不含治理 subject_ref/scope_ref/decision/provider 等关系。
   * 权威三后端从完整三层投影；只读远程后端（MainProcessAdapter）直接回主进程下发的同源 DTO。
   * 它绝不是 getEventTriples 的替代——导出/导入/审计仍走完整三层端口。
   */
  getSessionEventViews?(): SessionEventTriple[];
  getSessionEventViewsByObject?(objectId: string): SessionEventTriple[];
  /**
   * D3a-3-2 hardening-2 P0-1：ObjectHistoryService 只读**展示投影**端口。
   * 按 object_id 严格限域，只返回展示行（changed_fields 取关联体、reason 取 present 内容体且限长）；
   * 不返回 body_id/content_sha256/正文快照，也不接受 body_id 入参。本地三后端实现；
   * 只读远程后端（MainProcessAdapter）走异步 fetchObjectHistoryView，经主进程限域 IPC 获取。
   */
  getObjectHistoryView?(objectId: string): ObjectHistoryRow[];
  /**
   * 只读远程后端（MainProcessAdapter）专用：异步向主进程请求某对象的限域历史展示行。
   * 本地三后端不实现（它们直接同步实现 getObjectHistoryView）。
   */
  fetchObjectHistoryView?(objectId: string): Promise<ObjectHistoryRow[] | null>;
  /** 候选当前态权威桶全量（D3a-1 起 rebuildProposals 优先读它，不再依赖事件正文） */
  getProposalRecords?(): ProposalRecord[];
  getProposalRecord?(id: string): ProposalRecord | null;
  /**
   * D3a §4.2 erased-command 墓碑（本片只固定接口与行为，D3b 真实擦除时调用）：
   * 把幂等键的正常台账（含正文指纹）替换为只含随机凭证的墓碑并落盘；
   * 之后同一幂等键的命令重放稳定抛 ERR_CONTENT_ERASED，不重新执行、不复活对象。
   */
  markCommandErased?(
    idempotencyKey: string,
    command: string,
    /** D3b-2 步骤 2：维护绑定态必须持 markCommandErased 阶段票据；非维护态省略，行为不变 */
    token?: ErasureCapabilityToken,
  ): import('./receipt').IdemEraseResult;

  /** 单次原子导入批次（D3a-2-hardening；只读后端不实现） */
  commitImportBatch?(req: ImportBatchRequest): ImportBatchResult;

  /**
   * 权威三层账本头（boundary-closeout P0-3）：覆盖内联事件 + 导入存根，
   * 擦除切点/会话对账取它而不是 getAllEvents().length。只读后端可不实现。
   */
  getLedgerHead?(): LedgerHead;

  /**
   * D3a-3-0：ledger_mode 五态只读识别（纯内存证据，零磁盘 IO/零写入）。
   * 不执行迁移、不写 mode、不生成 activation_id；只读远程后端（MainProcessAdapter）不实现。
   */
  recognizeLedgerMode?(): LedgerModeResolution;
  /**
   * D3a-3-2：幂等键全量只读端口（草稿/回执对账用）。消费方不再扫 getAllEvents 全事件；
   * 合并内联幂等索引与三层关联体上的幂等键。
   */
  getIdempotencyKeys?(): string[];

  /**
   * D3a-3-2 三层原生写入器：仅 triple_authoritative 允许，只持久化信封/关联/内容体 + meta，
   * 绝不写在线 event-ledger / gp:event-ledger。入参 triples 必须已由 Registry 语义投影 +
   * 身份物化产生；调用方在提交前必须显式 assertMaterializationGate(semantics, triples,
   * quarantined)。非 triple 权威态调用一律 ERR_LEDGER_STATE。
   */
  appendTriplesNative?(triples: EventTriple[]): WriteReceipt;

  /**
   * D3a-4-1 事件三层 redaction 存储原语（设计 v0.2 §6）：仅 JsonFileStorage 在
   * triple_authoritative 实现；MemoryStorage 生产构造恒抛 ERR_LEDGER_STATE，
   * BrowserStorage / 只读远程后端不实现（端口缺省即不可调用）。@internal：仅供未来
   * 主进程 ErasureCoordinator 调用，不暴露 renderer/preload/IPC，不代表全域擦除完成。
   * changed 批次单事务落盘并 generation+1/seq+N；全 no-op 零写入、零推进。
   */
  redactEventTriples?(
    req: RedactionStorageRequest,
    /** D3b-2 步骤 2：维护绑定态必须持 redactEventTriples 阶段票据；非维护态省略，行为不变 */
    token?: ErasureCapabilityToken,
  ): RedactionReceipt;

  /**
   * D3b-1 对象物理擦除存储原语（设计 v0.2.1 §3.1/§7）：仅 JsonFileStorage 在
   * triple_authoritative 实现；MemoryStorage 生产构造恒抛 ERR_LEDGER_STATE，
   * BrowserStorage / 只读远程后端不实现（端口缺省即不可调用）。@internal：仅供主进程
   * ErasureCoordinator 持不可伪造阶段能力票据（phase='committing',
   * port='eraseDomainObjects'）调用，不暴露 renderer/preload/IPC。
   * 物理删除对象/候选/关联 reminder 项，同事务对幸存对象执行入向引用解除，并在解除
   * 计数>0 时追加恰好一条 erasure_references_unlinked 计数型审计三层；不删事件信封、
   * 不立对象墓碑、不碰 DEK/journal/归档。changed 批次单事务 generation+1/seq 至多+1；
   * 全 no-op 零写入、零推进。
   */
  eraseDomainObjects?(
    req: EraseDomainObjectsRequest,
    token: import('../schema/erasure-capability').ErasureCapabilityToken,
  ): EraseDomainObjectsReceipt;

  /**
   * D3b-2 步骤 2：ErasureRequest 状态推进（设计 v0.2.2 §3.3/§3.5）。仅 JsonFileStorage 在
   * triple_authoritative 实现；MemoryStorage 生产构造恒抛 ERR_LEDGER_STATE，Browser/只读
   * 远程后端不实现。@internal：仅供主进程 ErasureCoordinator 持 updateErasureRequest 阶段
   * 票据调用。单事务更新 erasure_request 对象并物化恰好一条预分配 ID 的原生治理三层；
   * expected_execution_version CAS 失败零写入（ERR_VERSION_CONFLICT），非法状态跳转
   * ERR_ERASURE_PHASE；completed/failed 终态本步骤一律拒绝。
   */
  updateErasureRequestStatus?(
    req: UpdateErasureRequestStatusRequest,
    token: ErasureCapabilityToken,
  ): WriteReceipt;

  /**
   * D3b-2 步骤 2：持票清理存储侧缓存/派生物（阶段 2/5，设计 §4.4）。存储端只负责
   * view-cache.json：清空为纯缓存操作，不产生事件、不推进 generation/seq，重放幂等
   * （已为空时 cleared=[]、changed=false）。session_projection/derived_index/export_cache/
   * coordinator_temp 属主进程侧，由 CJS 协调器枚举入账，不经本端口核验。
   */
  clearCachesAndDerivatives?(
    req: ClearCachesAndDerivativesRequest,
    token: ErasureCapabilityToken,
  ): ClearCachesAndDerivativesReceipt;

  /**
   * D3b-4 §6.5 阶段 9（governance_self_cleaned）：治理闭包自清理。按冻结事件 ID 切片把
   * 本擦除请求自身治理事件的关联体/内容体替换为墓碑，并抹掉请求对象当前态的可擦字段
   * （subject_ref/reason/scope_snapshot）。不产生审计事件（重写身份即前功尽弃）。
   */
  selfCleanErasureGovernanceEvents?(
    req: SelfCleanGovernanceRequest,
    token: ErasureCapabilityToken,
  ): SelfCleanGovernanceReceipt;

  /**
   * D3b-2 步骤 2：绑定擦除维护态（进程内，不持久化、不进 IPC/preload/renderer）。绑定后
   * 一切普通业务持久化端口拒绝（ERR_ERASURE_IN_PROGRESS，读端口不封锁），仅持与绑定
   * 上下文（requestId/phase/L1/L2）一致票据的端口可写。仅 JsonFileStorage 实现；
   * MemoryStorage 生产构造恒抛 ERR_LEDGER_STATE。
   */
  bindErasureMaintenance?(
    registry: ErasureCapabilityRegistry,
    binding: ErasureMaintenanceBinding,
  ): ErasureMaintenanceLease;
  /**
   * hardening-2：持租约推进维护绑定（phase/stage/槽/L1/L2/版本），旧绑定逐字 CAS；
   * requestId/authority 不可变；仅 prepared→committing 与 committing 内 stage 单调向前，
   * 进入 committed 在步骤 2 一律拒绝。仅 JsonFileStorage 实现。
   */
  advanceErasureMaintenance?(
    lease: ErasureMaintenanceLease,
    expected: ErasureMaintenanceBinding,
    patch: ErasureMaintenanceAdvance,
  ): ErasureMaintenanceBinding;
  /** 解除维护绑定（协调器完成/abort 末步；必须持 bind 签发的同一租约，未绑定/错租约拒绝） */
  unbindErasureMaintenance?(lease: ErasureMaintenanceLease): void;


  // ── 版本与生命周期 ──
  /** 当前持久化 generation（成功提交基线，用于 VERSION_CONFLICT 判定） */
  getGeneration(): number;
  /** 持久化（JSON 文件后端需要 flush） */
  flush(): void;
  /** 清空所有数据（危险操作，仅测试/重置用） */
  clear(): void;
}

/** 领域命令原子提交请求 */
export interface DomainCommitRequest {
  /** 领域命令名，如 CreateAction（同时作为幂等台账的 command 维度） */
  command: string;
  idempotencyKey?: string;
  /** 领域层按调用方原始输入算的 canonical SHA-256 指纹；缺省由存储按本次内容计算 */
  fingerprint?: string;
  /** 乐观并发基线，过期抛 ERR_VERSION_CONFLICT */
  baseGeneration?: number;
  /** 本事务新增的对象（同 id 异内容冲突） */
  upsertObjects?: AnyObject[];
  /** 本事务更新的已存在对象（必须已存在，缺失抛 ERR_NOT_FOUND；用于字段编辑与状态迁移，事件侧记 before/after） */
  updateObjects?: AnyObject[];
  /** 本事务追加的事件 */
  appendEvents?: LedgerEvent[];
  /** 本事务同时 upsert 的候选当前态权威记录（与对象/事件同一提交，D3a-1） */
  proposalRecords?: ProposalRecord[];
  /** 随幂等台账一并持久化的调用方元数据（所有权/审计用，如 draft_id + web_contents_id；M5D closeout P0-5） */
  idempotencyMeta?: Record<string, unknown>;
}

/** 领域命令原子提交结果 */
export interface DomainCommitResult {
  receipt: WriteReceipt;
  /** 本次真正新增的对象（幂等命中时为空） */
  objects: AnyObject[];
  /** 本次真正追加的事件（幂等命中时为空） */
  events: LedgerEvent[];
  /** 本次真正更新的对象（updateObjects 中实际发生变化的；幂等命中时为空） */
  updatedObjects?: AnyObject[];
}



/**
 * D3a-2-hardening-2：v4 三层事件 + 对象 + 候选记录的**单次原子导入**（P0-3/P0-5）。
 * 调用方（Kernel）已完成整包严格校验与冲突预检；后端必须在一个事务内落盘，
 * 中途失败不得留下半导入库（文件端在克隆工作视图上预检，事务成功后一次性交换内存）。
 * 事件三层为权威形态：**导入事件不进内联 getAllEvents 账本**，只在独立的
 * event-alignment-stubs 桶登记无语义 ImportAlignmentStub（目标 seq/源 seq 对齐），
 * 绝不做三层→旧 LedgerEvent 的伪逆映射（不伪造 source/payload/body_redacted 事件）。
 * 入参 triples.envelope.ledger_seq 为来源 seq；后端按提交顺序重新分配目标 seq，
 * 源 seq 仅保存在 stub.source_ledger_seq，重复判定一律忽略目标 seq 比较三层内容。
 * 只读后端（MainProcessAdapter）不实现该端口，Kernel 据此 fail-closed。
 */
export interface ImportBatchRequest {
  /** 预检后确认新增的对象（同 id 同内容已由调用方跳过；后端再防御性校验） */
  objects: AnyObject[];
  /** 严格校验过、按来源 ledger_seq 升序的三层事件（后端重新分配目标落账 seq） */
  triples: EventTriple[];
  /** 预检后确认新增的候选当前态权威记录 */
  proposalRecords: ProposalRecord[];
}

export interface ImportBatchResult {
  objects_inserted: number;
  events_appended: number;
  proposal_records: number;
  /**
   * D3a-2-boundary-closeout P0-2：omitted_by_export 占位被同源 full_audit 的 present
   * 内容体原子补全的条数（不新增信封/存根/内联事件；每条补全推进一次 generation）。
   */
  content_bodies_restored: number;
}

/**
 * 权威三层账本头（boundary-closeout P0-3）。
 * 引入 ImportAlignmentStub 后，getAllEvents().length 只等于内联事件数，
 * 不再等于永久三层账本（内联 + 导入存根）的下一序号；擦除切点等需要全账本
 * 边界的地方必须取本端口，禁止用数组长度推断。seq 允许存在来源缺口，
 * 因此 last_event_seq 取最大 ledger_seq、next_event_seq = last+1（空账本为 0/null）。
 */
export interface LedgerHead {
  /** 下一条事件应分配的目标 seq（= max(ledger_seq)+1；空账本为 0） */
  next_event_seq: number;
  /** 当前最后一条三层事件的 seq（空账本为 null） */
  last_event_seq: number | null;
  /** 当前持久化 generation（与 getGeneration 一致） */
  generation: number;
}
/**
 * D3a-4-1 redaction 存储原语请求（设计 v0.2 §6.1）。调用方（未来主进程
 * ErasureCoordinator，@internal）必须先在 getEventTriples() 同一快照上完成
 * planEventRedaction + buildRedactionChanges 再整体提交；存储端只做模式门
 * （仅 triple_authoritative）、乐观门（expected 必须等于当前账本头）、副本预检与
 * 单事务落盘，不重新规划、不触碰对象当前态/备份/激活期加密归档。
 */
export interface RedactionStorageRequest {
  /** 调用期关联（不写进任何永久记录，非持久幂等键，见设计 v0.2 §6.4） */
  redaction_id: string;
  /** 规划器定型的逐目标计划（提供 disposition 三分桶与定位符），按 ledger_seq 升序 */
  targets: RedactionTargetPlan[];
  /** 墓碑替换（内容体沿用原 body_id 原地替换；关联体按 event_id 原地替换） */
  replacements: {
    bodies: RedactedEventBody[];
    links: RedactedEventLink[];
  };
  /** 每实际擦除一个目标一条 body_redacted 草稿（ledger_seq=null，存储端连续分配） */
  audit_triples: EventTripleDraft[];
  /** 乐观并发基线：与当前账本头不符即 ERR_VERSION_CONFLICT，零写入 */
  expected: { generation: number; next_event_seq: number };
  /** 墓碑时间（同时是审计信封 occurred_at），ISO 字符串 */
  now: string;
  /**
   * D3b-2 步骤 2：维护绑定态必填三件套（非维护态 D3a-4 路径一律省略，行为不变）：
   * erasure_request_ref 写入审计负载；execution_plan_commitment 参与票据 L2 活体核对；
   * frozen_audit_event_ids 为预分配 body_redacted 审计事件 ID（与 changed 目标同序、
   * 等长、全 UUID），存储端核对物化结果逐字相等，漂移即整批拒绝、零落地。
   */
  erasure_request_ref?: string | null;
  execution_plan_commitment?: string;
  frozen_audit_event_ids?: string[];
}

/**
 * D3a-4-1 redaction 存储原语回执。三分桶互斥且并集为全部非 blocking 目标；
 * changed=false 的全 no-op 批次不发起任何事务（目录零写入），账本头不推进。
 * legacy_archive_still_contains 恒为 true：本原语不触碰激活期加密归档，D3b 未吊销
 * DEK/重密封前不得据此签发全域擦除成功回执（设计 v0.2 Q4）。
 */
export interface RedactionReceipt {
  redaction_id: string;
  /** 本批次是否发生实际擦除（changed 目标数 > 0） */
  changed: boolean;
  /** 本次实际擦除的目标 event_id（按 ledger_seq 升序） */
  redacted_event_ids: string[];
  /** 已是 redacted 状态、本次跳过的目标 */
  already_redacted: string[];
  /** 内容体为 omitted_by_export、两态永不互转、本次跳过的目标 */
  target_omitted: string[];
  /** linkless 审计标记等无内容可擦、本次跳过的目标 */
  nothing_to_redact: string[];
  /** 本批次追加的 body_redacted 审计信封 event_id（与 redacted_event_ids 同序） */
  audit_event_ids: string[];
  /** 审计信封分配到的正式 ledger_seq（连续接尾） */
  audit_event_seqs: number[];
  head_before: { generation: number; next_event_seq: number };
  head_after: { generation: number; next_event_seq: number };
  /** 恒 true：激活期加密旧账本归档仍含原文，D3b 吊销 DEK 前全域擦除未完成 */
  legacy_archive_still_contains: true;
}

/**
 * D3b-2 步骤 2 clearCachesAndDerivatives 请求（持票；@internal 不进 IPC/preload/renderer）。
 */
export interface ClearCachesAndDerivativesRequest {
  erasure_request_id: string;
  /** CAS 基线：必须等于当前 erasure_request 的 execution_version */
  expected_execution_version: number;
  now: string;
}

/**
 * 缓存/派生物清理回执。存储端 cleared 只可能含 'view_cache'；已为空时重放为
 * cleared=[]、changed=false（幂等），不推进 generation/seq、不产生事件。
 */
export interface ClearCachesAndDerivativesReceipt {
  erasure_request_id: string;
  cleared: ErasureClearedCacheKind[];
  changed: boolean;
}

/**
 * D3b-4 selfCleanErasureGovernanceEvents 请求（持票；@internal 不进 IPC/preload/renderer）。
 * frozen_event_ids 必须与 prepare 冻结的 governance_self_cleanup_event_ids 逐字相等。
 */
export interface SelfCleanGovernanceRequest {
  erasure_request_id: string;
  /** CAS 基线：必须等于当前 erasure_request 的 execution_version */
  expected_execution_version: number;
  frozen_event_ids: string[];
  now: string;
}

/** 治理自清理回执：本次实际改写的目标 + 已在墓碑态的重放计数 + 请求可擦字段是否已清 */
export interface SelfCleanGovernanceReceipt {
  erasure_request_id: string;
  redacted_event_ids: string[];
  already_redacted_event_ids: number;
  request_state_cleared: boolean;
  changed: boolean;
}
