/**
 * MainProcessAdapter — 实验文件空间的只读水合适配器（M3·D1 UI 纵切）。
 *
 * 定位（MIGRATION-PLAN M3 第一原则）：
 *   - 启动时经 gp:data:session 取主进程权威快照，本类只持有**读模型**；
 *   - 已迁移的写入（CreateAction 等）由 UI 直接发领域命令，收到回执后经
 *     applyRemoteCommit 合并进读模型——"已保存"只在回执到达后出现；
 *   - 尚未迁移的写入一律抛 ERR_NOT_MIGRATED（绝不静默落 localStorage）；
 *   - 派生视图缓存只在内存（可重建，无持久化负担）；提醒处置本会话内存态。
 *
 * D3a-3-2：启动水合直接使用主进程下发的**三层事件**（信封/关联/内容体）与候选权威桶，
 *   不再依赖完整内联 LedgerEvent 快照；file 模式读模型不以 getAllEvents 为事实源。
 *   命令回执里的内联事件只用于本会话增量投影。
 *
 * 能力差异如实标注：本适配器不提供 localStorage 业务键的任何读写。
 */
import type { StorageAdapter, ObjectQuery } from '@growth-partner/kernel';
import type { AnyObject, LedgerEvent, WriteReceipt } from '@growth-partner/kernel';
import { StorageError, projectLegacyEvent, projectTripleForSession } from '@growth-partner/kernel';
import type {
  MinimalEventEnvelope,
  SessionEventTriple,
  SessionEventLinkDTO,
  SessionEventBodyDTO,
  ObjectHistoryRow,
  ProposalRecord,
} from '@growth-partner/kernel';

export interface StorageSession {
  ok: boolean;
  mode: 'file' | 'legacy';
  schema_version: number;
  generation?: number;
  /**
   * 只读应用投影（file 模式才有；不含幂等台账/journal/内部路径）。
   * D3a-3-2：事件事实源是 event_triples（三层）；events 仅可能携带本会话回执增量，
   * 启动快照不再下发完整内联账本。
   */
  /** 幂等键对账端口（只含键；主进程台账权威——草稿 submission key 精确匹配处） */
  idempotency_keys?: string[];
  projection?: {
    objects: AnyObject[];
    /**
     * 三层事件**会话 DTO**（信封 + 关联 + 仅状态内容体），按 ledger_seq 排序。
     * hardening-2 P0-1：不含 payload/content_sha256/body_id；自由文本历史走 objectHistory IPC。
     */
    event_triples?: SessionEventTriple[];
    /** 候选当前态权威桶（renderer 不再回退扫事件重建候选） */
    proposal_records?: ProposalRecord[];
    /** @deprecated 仅命令回执增量可能携带，启动快照不再使用 */
    events?: LedgerEvent[];
  };
  migration_state: string;
  code?: string;
}

export interface RemoteCommit {
  receipt: WriteReceipt;
  objects: AnyObject[];
  events: LedgerEvent[];
}

// 只读主进程投影适配器：刻意不实现 commitImportBatch（D3a-2-hardening P0-5）。
// Kernel.importFromExport 发现端口缺失时 fail-closed 抛 ERR_NOT_MIGRATED，绝不退化为逐条写入。
function notMigrated(what: string): never {
  throw new StorageError('ERR_NOT_MIGRATED', `${what} 尚未迁移到主进程权威管线（M3 逐类迁移中）`);
}

export class MainProcessAdapter implements StorageAdapter {
  private objects = new Map<string, AnyObject>();
  private objectSeq = new Map<string, number>();
  private nextObjectSeq = 0;
  // 仅保存本会话命令回执带来的内联事件；启动快照不再下发完整内联账本
  private events: LedgerEvent[] = [];
  private eventSeq = new Map<string, number>();
  private nextEventSeq = 0;
  private eventIndexByIdem = new Map<string, string>();
  // D3a-3-2：三层读模型，启动时由主进程**会话 DTO** 水合（内容体只有状态、无正文/哈希）
  private envelopes: MinimalEventEnvelope[] = [];
  // hardening-3 P1：关联体也只持有**裁剪 DTO**（无治理 subject_ref/scope_ref/decision/provider 等关系）
  private links = new Map<string, SessionEventLinkDTO>();
  // hardening-2 P0-1：只持有会话状态 DTO（不是完整 EventBody），不保存任何 payload/body_id
  private bodiesById = new Map<string, SessionEventBodyDTO>();
  private bodyEventIndex = new Map<string, string>();
  private proposalRecords = new Map<string, ProposalRecord>();
  private views = new Map<string, unknown>();
  private reminders: Record<string, unknown> = {};
  private generation: number;

  /** 命令回执增量：内联事件 → 三层 → 会话 DTO（与主进程 projectTripleForSession 同口径） */
  private ingestTriple(evt: LedgerEvent, seq: number): void {
    const triple = projectTripleForSession(projectLegacyEvent(evt, { ledgerSeq: seq }));
    this.envelopes.push(triple.envelope);
    if (triple.link) this.links.set(evt.id, triple.link);
    if (triple.body) {
      // 会话 DTO 无 body_id，用 event_id 作为内存键（读模型内一致即可）
      this.bodiesById.set(evt.id, triple.body);
      this.bodyEventIndex.set(evt.id, evt.id);
    }
  }

  /** 启动水合：直接接收主进程会话 DTO（不重新投影、不改写身份/seq） */
  private hydrateTriples(triples: SessionEventTriple[]): void {
    const ordered = [...triples].sort(
      (a, b) => a.envelope.ledger_seq - b.envelope.ledger_seq,
    );
    for (const tr of ordered) {
      const eid = tr.envelope.event_id;
      this.envelopes.push(tr.envelope);
      // P1：三层事件同样登记 eventSeq，兼容输入同时带 event_triples 与 events 时才能去重，
      // 否则构造器的兼容分支会把同一事件再投影一遍（重复三层/重复计数）。
      this.eventSeq.set(eid, tr.envelope.ledger_seq);
      if (tr.link) this.links.set(eid, tr.link);
      if (tr.body) {
        this.bodiesById.set(eid, tr.body);
        this.bodyEventIndex.set(eid, eid);
      }
      if (tr.link?.link_status === 'present' && tr.link.idempotency_key) {
        this.eventIndexByIdem.set(tr.link.idempotency_key, eid);
      }
      this.nextEventSeq = Math.max(this.nextEventSeq, tr.envelope.ledger_seq + 1);
    }
  }

  constructor(session: StorageSession) {
    if (!session?.ok || session.mode !== 'file' || !session.projection) {
      throw new StorageError('ERR_STORAGE_CORRUPT', '实验文件空间会话获取失败，无法水合');
    }
    this.generation = session.generation ?? 0;
    for (const obj of session.projection.objects ?? []) {
      this.objects.set(obj.id, obj);
      const seq = this.nextObjectSeq++;
      this.objectSeq.set(obj.id, seq);
    }
    // D3a-3-2：三层为事实源直接水合
    this.hydrateTriples(session.projection.event_triples ?? []);
    // 候选当前态权威桶（不再回退事件重放）
    // M4 首片：课程大纲候选由专属 IPC + 专属 UI 确认；file 模式读模型不得把它们
    // 灌进普通 pending 列表，否则 ConfirmationGate/NowPage 会经只读 kernel 误确认。
    // 权威桶/便携导出/擦除覆盖不受影响（这里只过滤 renderer 读模型）。
    for (const rec of session.projection.proposal_records ?? []) {
      if (rec.model_used === 'syllabus-rule-v1') continue;
      this.proposalRecords.set(rec.id, rec);
    }
    // 兼容：旧主进程若仍下发内联 events（过渡期），增量投影进三层
    for (const evt of session.projection.events ?? []) {
      if (this.eventSeq.has(evt.id)) continue;
      const seq = this.nextEventSeq++;
      this.eventSeq.set(evt.id, seq);
      this.events.push(evt);
      this.ingestTriple(evt, seq);
      if (evt.idempotency_key) this.eventIndexByIdem.set(evt.idempotency_key, evt.id);
    }
  }

  /** 8A 读时投影（不落盘）单条：解释内容权威存在 Reflection，仅在内存读模型给对应
   *  Action 派生展示字段，兼容既有 result_note/gap 展示点；带 __derivedFromReflection
   *  标记，不写回磁盘。applyRemoteCommit 与 applySessionSnapshot 共用，保证两条
   *  读模型更新路径口径一致（快照刷新不丢行动展示字段）。 */
  private deriveReflectionDisplay(obj: AnyObject): void {
    const r = obj as unknown as Record<string, unknown>;
    if (r.type !== 'reflection' || !r.action_ref_id || r.status === 'superseded') return;
    const act = this.objects.get(String(r.action_ref_id));
    if (!act) return;
    const a = act as unknown as Record<string, unknown>;
    const projected: Record<string, unknown> = { __derivedFromReflection: String(r.id) };
    if (typeof r.content === 'string' && r.content && typeof a.result_note !== 'string') {
      projected.result_note = r.content;
    }
    if (r.gap_reason && a.gap_reason === undefined) projected.gap_reason = r.gap_reason;
    if (r.next_resolution && a.next_resolution === undefined) projected.next_resolution = r.next_resolution;
    this.objects.set(act.id, { ...a, ...projected } as AnyObject);
  }

  /** 回执驱动：只有主进程回执到达后才把对象/事件合并进读模型（UI 三态的"已保存"） */
  applyRemoteCommit(remote: RemoteCommit): void {
    for (const obj of remote.objects ?? []) {
      if (!this.objects.has(obj.id)) {
        const seq = this.nextObjectSeq++;
        this.objectSeq.set(obj.id, seq);
      }
      this.objects.set(obj.id, obj);
    }
    // 8A 读时投影（不落盘）：解释内容权威存在 Reflection，仅在内存读模型给对应 Action
    // 派生展示字段，兼容既有 result_note/gap 展示点；带 __derivedFromReflection 标记，不写回磁盘。
    for (const obj of remote.objects ?? []) this.deriveReflectionDisplay(obj);
    for (const evt of remote.events ?? []) {
      if (this.eventSeq.has(evt.id)) continue;
      const seq = this.nextEventSeq++;
      this.eventSeq.set(evt.id, seq);
      this.events.push(evt);
      this.ingestTriple(evt, seq);
      if (evt.idempotency_key) this.eventIndexByIdem.set(evt.idempotency_key, evt.id);
    }
    this.generation = Math.max(this.generation, remote.receipt.generation);
  }

  /**
   * 后台变化检测的只读快照应用：把**本次已成功取回**的会话投影原地重建进读模型。
   * 刻意与启动水合分离——不做任何写操作、不重跑启动草稿对账、不抛启动错误：
   * 刷新失败只影响本轮，当前页面与已有读模型保持可用（读模型可整体重建，无持久化负担）。
   * 与 applyRemoteCommit 同为"只更新读模型"的入口，不产生回执/事件。
   *
   * M4 学习闭环·顺序守卫：比较**适配器实际持有的 generation**（而非轮询基线）。
   * 后台旧快照晚到（例如先发出读取、随后本窗已合入更新回执）时直接跳过，
   * 绝不让读模型或 generation 倒退；较新快照仍可正常应用。
   * 返回是否真正应用（供调用方决定是否通知 React 重渲染）。
   */
  applySessionSnapshot(session: StorageSession): boolean {
    if (!session?.ok || session.mode !== 'file' || !session.projection) return false;
    const incoming = typeof session.generation === 'number' ? session.generation : null;
    if (incoming !== null && incoming < this.generation) return false;
    this.objects.clear();
    this.objectSeq.clear();
    this.nextObjectSeq = 0;
    this.events = [];
    this.eventSeq.clear();
    this.nextEventSeq = 0;
    this.eventIndexByIdem.clear();
    this.envelopes = [];
    this.links.clear();
    this.bodiesById.clear();
    this.bodyEventIndex.clear();
    this.proposalRecords.clear();
    this.generation = session.generation ?? 0;
    for (const obj of session.projection.objects ?? []) {
      this.objects.set(obj.id, obj);
      this.objectSeq.set(obj.id, this.nextObjectSeq++);
    }
    // D3a-3-2：三层为事实源直接水合
    this.hydrateTriples(session.projection.event_triples ?? []);
    // 候选权威桶（与构造器同口径：课程大纲候选不进普通 pending 读模型）
    for (const rec of session.projection.proposal_records ?? []) {
      if (rec.model_used === 'syllabus-rule-v1') continue;
      this.proposalRecords.set(rec.id, rec);
    }
    // 兼容：旧主进程若仍下发内联 events（过渡期），增量投影进三层
    for (const evt of session.projection.events ?? []) {
      if (this.eventSeq.has(evt.id)) continue;
      const seq = this.nextEventSeq++;
      this.eventSeq.set(evt.id, seq);
      this.events.push(evt);
      this.ingestTriple(evt, seq);
      if (evt.idempotency_key) this.eventIndexByIdem.set(evt.idempotency_key, evt.id);
    }
    // 与 applyRemoteCommit 同口径的 8A 读时投影，避免快照刷新后丢失行动展示字段
    for (const obj of [...this.objects.values()]) this.deriveReflectionDisplay(obj);
    // 派生视图缓存随读模型整体失效（可重建）
    this.views.clear();
    return true;
  }

  // ── D3a-3-2 hardening-3：会话裁剪读模型端口（DTO，绝不再强转回完整 EventTriple）──

  private assembleSessionTriple(envelope: MinimalEventEnvelope): SessionEventTriple {
    const link = this.links.get(envelope.event_id) ?? null;
    const bodyId = this.bodyEventIndex.get(envelope.event_id);
    const body = bodyId ? (this.bodiesById.get(bodyId) ?? null) : null;
    return { envelope, link, body };
  }

  /**
   * 会话视图端口：只返回 SessionEventTriple（link 为裁剪 DTO、body 仅状态）。
   * 本适配器**刻意不实现 getEventTriples()**——它没有完整 EventBody（无 payload/body_id/哈希），
   * 任何强转都会让导出/审计拿到伪三层。权威导出改由主进程 IPC 生成（gp:data:export-portable）。
   */
  getSessionEventViews(): SessionEventTriple[] {
    return [...this.envelopes]
      .sort((a, b) => a.ledger_seq - b.ledger_seq)
      .map((env) => this.assembleSessionTriple(env));
  }

  getSessionEventViewsByObject(objectId: string): SessionEventTriple[] {
    const out: SessionEventTriple[] = [];
    for (const env of [...this.envelopes].sort((a, b) => a.ledger_seq - b.ledger_seq)) {
      const link = this.links.get(env.event_id);
      if (!link || link.link_status !== 'present') continue;
      if (link.object_id === objectId) out.push(this.assembleSessionTriple(env));
    }
    return out;
  }

  /**
   * hardening-2 P0-1：会话 DTO 不含 reason 等自由文本，按对象历史必须回主进程限域读取。
   * 经只读 IPC gp:data:object-history 获取展示行；主进程按 object_id 过滤、reason 限长，
   * 不接受 body_id。非桌面/通道缺失时返回 null（调用方回退内联历史）。
   */
  async fetchObjectHistoryView(objectId: string): Promise<ObjectHistoryRow[] | null> {
    const api = (window as unknown as {
      electronAPI?: { gpData?: { objectHistory?(id: string): Promise<{ ok: boolean; rows?: ObjectHistoryRow[]; code?: string }> } };
    }).electronAPI;
    if (!api?.gpData?.objectHistory) return null;
    const res = await api.gpData.objectHistory(objectId);
    if (!res?.ok) {
      throw new StorageError('ERR_CAPABILITY_NOT_READY', '按对象读取历史失败');
    }
    return res.rows ?? [];
  }

  // D3a-3-2：候选权威桶由主进程会话下发，renderer 不再回退扫事件重建
  getProposalRecords(): ProposalRecord[] {
    return [...this.proposalRecords.values()];
  }

  getProposalRecord(id: string): ProposalRecord | null {
    return this.proposalRecords.get(id) ?? null;
  }

  // D3a-3-2：幂等键全量只读端口（草稿对账用），来自三层关联体 + 本会话回执
  getIdempotencyKeys(): string[] {
    return [...this.eventIndexByIdem.keys()];
  }

  // ── raw_materials（只读）──

  insertObject(): WriteReceipt {
    notMigrated('insertObject');
  }
  getObject(id: string): AnyObject | null {
    return this.objects.get(id) ?? null;
  }
  queryObjects(query: ObjectQuery = {}): AnyObject[] {
    let results = [...this.objects.values()].sort(
      (a, b) => (this.objectSeq.get(a.id) ?? 0) - (this.objectSeq.get(b.id) ?? 0),
    );
    if (query.type) results = results.filter((o) => o.type === query.type);
    if (query.status) results = results.filter((o) => o.status === query.status);
    if (query.source) results = results.filter((o) => o.source === query.source);
    if (query.tags && query.tags.length > 0) {
      results = results.filter((o) => query.tags!.every((t) => o.tags?.includes(t)));
    }
    if (query.offset) results = results.slice(query.offset);
    if (query.limit) results = results.slice(0, query.limit);
    return results;
  }
  updateObject(): WriteReceipt {
    notMigrated('updateObject');
  }
  deleteObjectPermanent(): WriteReceipt {
    notMigrated('deleteObjectPermanent');
  }
  getAllObjects(): AnyObject[] {
    return [...this.objects.values()].sort(
      (a, b) => (this.objectSeq.get(a.id) ?? 0) - (this.objectSeq.get(b.id) ?? 0),
    );
  }

  // ── event_ledger（只读；file 模式启动读模型不再依赖完整内联事件）──

  appendEvent(): WriteReceipt {
    notMigrated('appendEvent');
  }
  getEventsByObject(objectId: string): LedgerEvent[] {
    return this.events.filter((e) => e.object_id === objectId);
  }
  getAllEvents(): LedgerEvent[] {
    return [...this.events];
  }
  getEventByIdempotencyKey(key: string): LedgerEvent | null {
    const id = this.eventIndexByIdem.get(key);
    return id ? (this.events.find((e) => e.id === id) ?? null) : null;
  }

  // ── view_cache（内存派生，可重建）──

  setViewCache(key: string, value: unknown): void {
    this.views.set(key, value);
  }
  getViewCache<T = unknown>(key: string): T | null {
    return (this.views.get(key) as T) ?? null;
  }
  invalidateViewCache(key?: string): void {
    if (key) this.views.delete(key);
    else this.views.clear();
  }

  // ── reminder_state（本会话内存态；提醒写入迁移归后续纵切）──

  getReminderState(): Record<string, unknown> {
    return this.reminders;
  }
  setReminderState(state: Record<string, unknown>): void {
    this.reminders = state;
  }

  // ── 领域命令与版本 ──

  commitDomain(): never {
    notMigrated('commitDomain（实验模式走 gp:data:command + applyRemoteCommit）');
  }
  lookupIdempotency(): { status: 'new' } {
    // 幂等台账在主进程；渲染端命令层重放由主进程判定
    return { status: 'new' };
  }
  getGeneration(): number {
    return this.generation;
  }
  flush(): void {
    /* 读模型无独立持久化；权威数据在主进程 */
  }
  clear(): void {
    notMigrated('clear（擦除走 M3 主进程协调器）');
  }
}
