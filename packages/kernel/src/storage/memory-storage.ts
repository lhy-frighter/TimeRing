/**
 * MemoryStorage — 纯内存 StorageAdapter（M3·D1）。
 * 语义与 JsonFileStorage / BrowserStorageAdapter 完全一致，但不持久化，
 * 用于单测、契约测试与不需要落盘的场景。scope='memory'。
 */
import type { StorageAdapter, ObjectQuery, DomainCommitRequest, DomainCommitResult, ImportBatchRequest, ImportBatchResult, LedgerHead, RedactionStorageRequest, RedactionReceipt, ClearCachesAndDerivativesRequest, ClearCachesAndDerivativesReceipt } from './adapter';
import type { EraseDomainObjectsRequest, EraseDomainObjectsReceipt } from './domain-erasure';
import type { AnyObject } from '../schema/objects';
import type { LedgerEvent } from '../schema/events';
import type {
  EventTriple,
  MinimalEventEnvelope,
  EventLinkBody,
  EventBody,
  ImportAlignmentStub,
  ObjectHistoryRow,
  SessionEventTriple,
} from '../schema/event-layers';
import { MinimalEventEnvelopeSchema, projectObjectHistoryRows, projectTriplesForSession } from '../schema/event-layers';
import { projectLegacyEvent } from '../schema/event-registry';
import {
  createImportAlignmentStub,
  envelopeContentEqual,
  classifyBodyTransition,
} from '../schema/import-triple';
import type { ProposalRecord } from '../schema/proposal-record';
import { ProposalRecordSchema } from '../schema/proposal-record';
import { StorageError } from './errors';
import {
  resolveLedgerMode,
  inlineWriteBlockCode,
  businessWriteBlockCode,
  type LedgerMode,
  type LedgerModeResolution,
} from '../schema/ledger-mode';
import { CommitState, deepEqual, checksumOf, type WriteReceipt, type IdemEraseResult } from './receipt';
import { fingerprintDomainRequest } from './domain-fingerprint';
import type { ErasureCapabilityToken, ErasureCapabilityRegistry, ErasureMaintenanceBinding, ErasureMaintenanceAdvance, ErasureMaintenanceLease } from '../schema/erasure-capability';
import type { UpdateErasureRequestStatusRequest } from '../schema/erasure-status';

export class MemoryStorage implements StorageAdapter {
  private objects = new Map<string, AnyObject>();
  private objectSeq = new Map<string, number>();
  private nextObjectSeq = 0;
  private events: LedgerEvent[] = [];
  // D3a-1 三层（与文件后端语义对齐；纯内存，不持久化）
  private envelopes: MinimalEventEnvelope[] = [];
  private links = new Map<string, EventLinkBody>();
  private bodiesById = new Map<string, EventBody>();
  private bodyEventIndex = new Map<string, string>();
  /** D3a-2-hardening-2：v4 导入事件对齐存根（不进 getAllEvents） */
  private stubs = new Map<string, ImportAlignmentStub>();
  private proposalRecords = new Map<string, ProposalRecord>();
  private views = new Map<string, unknown>();
  private reminders: Record<string, unknown> = {};
  private commit = new CommitState('memory');

  /** D3a-1：事件三层投影（seq 与事件追加顺序一致） */
  private ingestTriple(event: LedgerEvent, seq: number): void {
    const triple = projectLegacyEvent(event, { ledgerSeq: seq });
    this.envelopes.push(triple.envelope);
    if (triple.link) this.links.set(event.id, triple.link);
    if (triple.body) {
      this.bodiesById.set(triple.body.body_id, triple.body);
      this.bodyEventIndex.set(event.id, triple.body.body_id);
    }
  }

  /** C2（D3a-2 对齐文件端）：兜底指纹取三层投影（关联 + 内容体），不再直接用内联 payload */
  private projectedFingerprint(event: LedgerEvent): string {
    const triple = projectLegacyEvent(event, { ledgerSeq: 0 });
    return checksumOf({
      link: triple.link
        ? { ...triple.link, event_id: null, redacted_at: null, link_status: null }
        : null,
      body: triple.body?.payload ?? null,
    });
  }

  insertObject(obj: AnyObject): WriteReceipt {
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
    return this.commit.receipt(seq, obj, true);
  }

  getObject(id: string): AnyObject | null {
    return this.objects.get(id) ?? null;
  }

  queryObjects(query: ObjectQuery = {}): AnyObject[] {
    let r = this.objectsBySeq();
    if (query.type) r = r.filter((o) => o.type === query.type);
    if (query.status) r = r.filter((o) => o.status === query.status);
    if (query.source) r = r.filter((o) => o.source === query.source);
    if (query.tags) r = r.filter((o) => query.tags!.every((t) => o.tags?.includes(t)));
    if (query.offset) r = r.slice(query.offset);
    if (query.limit) r = r.slice(0, query.limit);
    return r;
  }

  updateObject(id: string, obj: AnyObject): WriteReceipt {
    this.assertBusinessWritable();
    const existing = this.objects.get(id);
    if (!existing) throw new StorageError('ERR_NOT_FOUND', `更新目标不存在: ${id}`);
    const seq = this.objectSeq.get(id) ?? 0;
    if (deepEqual(existing, obj)) return this.commit.receipt(seq, obj, false);
    this.objects.set(id, obj);
    this.commit.advance();
    return this.commit.receipt(seq, obj, true);
  }

  deleteObjectPermanent(id: string): WriteReceipt {
    this.assertBusinessWritable();
    if (!this.objects.has(id)) {
      return this.commit.receipt(0, { id }, false, { alreadyAbsent: true });
    }
    this.objects.delete(id);
    this.objectSeq.delete(id);
    this.commit.advance();
    return this.commit.receipt(0, { id }, true);
  }

  getAllObjects(): AnyObject[] {
    return this.objectsBySeq();
  }

  appendEvent(
    event: LedgerEvent,
    idem?: { command: string; fingerprint: string },
    proposalRecords?: ProposalRecord[],
  ): WriteReceipt {
    this.assertInlineWritable(); // D3a-3-2：旧内联写入模式门控（内存恒通过）
    const sameId = this.events.find((e) => e.id === event.id);
    if (sameId) {
      if (deepEqual(sameId, event)) {
        return this.commit.receipt(this.events.indexOf(sameId), event, false, { existing: true });
      }
      throw new StorageError('ERR_ID_CONFLICT', '同事件 id 内容冲突，拒绝改写: ' + event.id);
    }
    const parsedRecords = (proposalRecords ?? []).map((r) => ProposalRecordSchema.parse(r));
    if (event.idempotency_key) {
      const key = event.idempotency_key;
      const idemCommand = idem?.command ?? event.event_type;
      const fp = idem?.fingerprint ?? this.projectedFingerprint(event);
      const lookup = this.commit.idemLookup(key, idemCommand, fp);
      if (lookup.status === 'erased') {
        throw new StorageError('ERR_CONTENT_ERASED', '该命令对应内容已被擦除，拒绝重放复活（erased-command 墓碑）');
      }
      if (lookup.status === 'conflict') {
        throw new StorageError(
          'ERR_IDEMPOTENCY_CONFLICT',
          '幂等键 ' + key + ' 已用于不同的命令或内容，拒绝静默复用',
        );
      }
      if (lookup.status === 'hit') {
        return this.commit.idemHitReceipt(lookup.record, lookup.record.receipt.seq);
      }
      const seq0 = this.commit.allocEventSeq();
      this.events.push(event);
      this.ingestTriple(event, seq0);
      for (const rec of parsedRecords) this.proposalRecords.set(rec.id, rec);
      this.commit.advance();
      const receipt = this.commit.receipt(seq0, event, true);
      this.commit.idemStore(key, idemCommand, fp, receipt);
      return receipt;
    }
    const seq = this.commit.allocEventSeq();
    this.events.push(event);
    this.ingestTriple(event, seq);
    for (const rec of parsedRecords) this.proposalRecords.set(rec.id, rec);
    this.commit.advance();
    return this.commit.receipt(seq, event, true);
  }

  getEventsByObject(objectId: string): LedgerEvent[] {
    return this.events.filter((e) => e.object_id === objectId);
  }
  getAllEvents(): LedgerEvent[] {
    return [...this.events];
  }
  getEventByIdempotencyKey(key: string): LedgerEvent | null {
    return this.events.find((e) => e.idempotency_key === key) ?? null;
  }

  // ── D3a-1 三层/候选/墓碑端口（与 JsonFileStorage 语义对齐）──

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
      if (!link || link.link_status !== 'present') continue;
      if ((link as { object_id?: string }).object_id === objectId) out.push(this.assembleTriple(env));
    }
    return out;
  }

  /** D3a-3-2 hardening-3：会话裁剪读模型（内存后端，语义对齐文件端） */
  getSessionEventViews(): SessionEventTriple[] {
    return projectTriplesForSession(this.getEventTriples());
  }

  getSessionEventViewsByObject(objectId: string): SessionEventTriple[] {
    return projectTriplesForSession(this.getEventTriplesByObject(objectId));
  }

  /** D3a-3-2 hardening-2 P0-1：按对象限域的历史展示投影（内存后端，语义对齐文件端） */
  getObjectHistoryView(objectId: string): ObjectHistoryRow[] {
    return projectObjectHistoryRows(this.getEventTriplesByObject(objectId), objectId);
  }

  getProposalRecords(): ProposalRecord[] {
    return Array.from(this.proposalRecords.values());
  }

  getProposalRecord(id: string): ProposalRecord | null {
    return this.proposalRecords.get(id) ?? null;
  }

  markCommandErased(idempotencyKey: string, command: string, token?: ErasureCapabilityToken): IdemEraseResult {
    void token;
    this.assertBusinessWritable();
    // 纯内存后端无持久化边界；重试语义仍由 CommitState 冻结（already_erased 零变更、身份不漂移）
    return this.commit.idemMarkErased(idempotencyKey, command);
  }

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

  getReminderState(): Record<string, unknown> {
    return { ...this.reminders };
  }
  setReminderState(state: Record<string, unknown>): void {
    this.assertBusinessWritable();
    this.reminders = { ...state };
    this.commit.advance();
  }


  commitDomain(req: DomainCommitRequest): DomainCommitResult {
    this.assertInlineWritable(); // D3a-3-2：旧内联写入模式门控（内存恒通过）
    this.assertBusinessWritable(); // hardening P0-4：冻结态业务写门控（内存恒通过，契约对齐）
    if (typeof req.baseGeneration === 'number' && req.baseGeneration !== this.commit.generation) {
      throw new StorageError(
        'ERR_VERSION_CONFLICT',
        'generation 冲突：基线 ' + req.baseGeneration + '，当前 ' + this.commit.generation,
      );
    }
    const key = req.idempotencyKey;
    const fp = req.fingerprint ?? fingerprintDomainRequest(req);
    if (key) {
      const lookup = this.commit.idemLookup(key, req.command, fp);
      if (lookup.status === 'erased') {
        throw new StorageError('ERR_CONTENT_ERASED', '该命令对应内容已被擦除，拒绝重放复活（erased-command 墓碑）');
      }
      if (lookup.status === 'conflict') {
        throw new StorageError('ERR_IDEMPOTENCY_CONFLICT', '幂等键 ' + key + ' 已用于不同的命令或内容');
      }
      if (lookup.status === 'hit') {
        return { receipt: this.commit.idemHitReceipt(lookup.record, lookup.record.receipt.seq), objects: [], events: [] };
      }
    }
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

    // 更新已存在对象（第四纵切）：必须已存在；seq 不变；同内容跳过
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
    for (const evt of req.appendEvents ?? []) {
      if (this.events.some((e) => e.id === evt.id)) throw new StorageError('ERR_ID_CONFLICT', '事件 id 已存在: ' + evt.id);
      const seq = this.commit.allocEventSeq();
      this.events.push(evt);
      this.ingestTriple(evt, seq);
      outEvents.push({ ...evt, __seq: seq } as LedgerEvent);
    }

    // D3a-1：候选当前态权威记录随事务 upsert
    let proposalChanged = false;
    for (const rec of req.proposalRecords ?? []) {
      const parsed = ProposalRecordSchema.parse(rec);
      this.proposalRecords.set(parsed.id, parsed);
      proposalChanged = true;
    }

    // 全无变化：不推进 generation，如实返回 changed:false；
    // 但 P0-6：携带幂等键时仍要登记台账，保证“无变化命令”重放也命中同一回执
    if (outObjects.length === 0 && outEvents.length === 0 && !updatedAny && !proposalChanged) {
      const seq = updatedObjects.length ? (this.objectSeq.get(updatedObjects[updatedObjects.length - 1].id) ?? 0) : 0;
      const receipt = this.commit.receipt(seq, { objects: updatedObjects, events: [] }, false);
      // 第三轮收口 P1：幂等台账与文件后端同合同——携带调用方归属元数据（如 draft_id + web_contents_id）。
      if (key) this.commit.idemStore(key, req.command, fp, receipt, req.idempotencyMeta);
      return { receipt, objects: [], events: [], updatedObjects };
    }

    this.commit.advance();
    const lastSeq = outEvents.length
      ? (outEvents[outEvents.length - 1] as LedgerEvent & { __seq?: number }).__seq ?? this.events.length - 1
      : outObjects.length
        ? (this.objectSeq.get(outObjects[outObjects.length - 1].id) ?? 0)
        : updatedObjects.length
          ? (this.objectSeq.get(updatedObjects[updatedObjects.length - 1].id) ?? 0)
          : 0;
    const payload = { objects: [...outObjects, ...updatedObjects], events: outEvents.map((e) => { const c = { ...e } as LedgerEvent & { __seq?: number }; delete c.__seq; return c; }) };
    let receipt = this.commit.receipt(lastSeq, payload, true);
    if (key) {
      // 第三轮收口 P1：幂等台账与文件后端同合同——携带调用方归属元数据。
      this.commit.idemStore(key, req.command, fp, receipt, req.idempotencyMeta);
    }
    const cleanEvents = outEvents.map((e) => { const c = { ...e } as LedgerEvent & { __seq?: number }; delete c.__seq; return c; });
    receipt = { ...receipt };
    return { receipt, objects: outObjects, events: cleanEvents, updatedObjects };
  }

  lookupIdempotency(key: string, command: string, fingerprint: string) {
    return this.commit.idemLookup(key, command, fingerprint);
  }

  // ── D3a-2-hardening-2：单次原子导入批次（快照回滚，失败不留半导入库；导入事件不进内联账本） ──

  commitImportBatch(req: ImportBatchRequest): ImportBatchResult {
    this.assertBusinessWritable(); // hardening P0-4：冻结态拒绝导入（内存恒通过，契约对齐）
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
        // Memory 测试替身永不 triple：影子闭合为「信封=内联∪存根」，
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

      // final-invariant-fix P0-2：三后端一致——落盘前 seq 分配器必须与三层信封闭合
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

      // 补全是真实状态改变（omitted→present），与新增一样推进一次 generation
      if (objectsInserted > 0 || eventsAppended > 0 || proposalCount > 0 || bodiesRestored > 0) this.commit.advance();
      return {
        objects_inserted: objectsInserted,
        events_appended: eventsAppended,
        proposal_records: proposalCount,
        content_bodies_restored: bodiesRestored,
      };
    } catch (e) {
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
   * D3a-3-0：ledger_mode 只读识别。内存后端三层随内联同步生成、恒闭合，
   * 无磁盘 meta/journal/header，永不激活：空库 inline_only，有三层即影子并行态。
   */
  recognizeLedgerMode(): LedgerModeResolution {
    const hasTriples = this.envelopes.length > 0 || this.stubs.size > 0;
    return resolveLedgerMode({
      platform: 'memory',
      meta: { dual_body_activation_generation: null },
      header: { ledger_format_version: null },
      triples: {
        envelopeCount: this.envelopes.length,
        linkCount: this.links.size,
        bodyCount: this.bodiesById.size,
        stubCount: this.stubs.size,
        closed: hasTriples,
        persisted: hasTriples,
        importStubOnly: false,
      },
      inline: { eventCount: this.events.length, onlinePresent: true },
      journal: null,
    });
  }

  /** D3a-3-2：当前模式（内存后端恒 inline_only/validated_shadow，永不激活） */
  private currentLedgerMode(): LedgerMode {
    return this.recognizeLedgerMode().mode;
  }

  /** D3a-3-2：旧内联写入门控（内存后端恒通过；保留统一入口与契约一致） */
  private assertInlineWritable(): void {
    const mode = this.currentLedgerMode();
    const code = inlineWriteBlockCode(mode);
    if (code) {
      throw new StorageError('ERR_LEDGER_STATE', `内存后端当前模式 ${mode} 禁止内联写入（${code}）`);
    }
  }

  /**
   * D3a-3-2 hardening P0-4：统一业务写门控（内存后端恒为 inline 稳态，实际恒通过；
   * 保留入口与文件/Web 后端契约对齐）。
   */
  private assertBusinessWritable(): void {
    const mode = this.currentLedgerMode();
    const code = businessWriteBlockCode(mode);
    if (code) {
      throw new StorageError('ERR_LEDGER_STATE', `内存后端当前模式 ${mode} 为冻结只读态（${code}）`);
    }
  }

  /** D3a-3-2：幂等键全量只读端口（草稿/回执对账，不再要求消费方扫 getAllEvents） */
  getIdempotencyKeys(): string[] {
    const keys = new Set<string>();
    for (const e of this.events) if (e.idempotency_key) keys.add(e.idempotency_key);
    for (const link of this.links.values()) {
      const k = (link as { idempotency_key?: string | null }).idempotency_key;
      if (k) keys.add(k);
    }
    return [...keys];
  }

  /**
   * D3a-3-2 三层原生写入器：内存后端永不进入 triple_authoritative（不持久化激活元组），
   * 因此恒拒绝；保留方法以满足三后端接口契约，真正的三层原生写入只在文件后端激活态发生。
   */
  appendTriplesNative(triples: EventTriple[]): WriteReceipt {
    void triples;
    const mode = this.currentLedgerMode();
    throw new StorageError('ERR_LEDGER_STATE', `内存后端不支持三层原生写入，当前模式 ${mode}`);
  }

  /**
   * D3a-4-1 redaction 存储原语：内存后端永不进入 triple_authoritative（设计 v0.2 §2.3
   * 平台门），生产构造恒拒绝；不在生产构造器上增加任何 triple 测试开关。
   * 事务模型的内存契约由测试文件内仅测试可见的 harness 覆盖（复用共享纯变换）。
   */
  redactEventTriples(req: RedactionStorageRequest, token?: ErasureCapabilityToken): RedactionReceipt {
    void req;
    void token;
    const mode = this.currentLedgerMode();
    throw new StorageError('ERR_LEDGER_STATE', `内存后端不支持事件擦除原语，当前模式 ${mode}`);
  }

  /**
   * D3b-2 步骤2：内存生产后端永不 triple、永不进入擦除维护态，四个维护端口恒拒绝；
   * 共享纯事务变换由仅测试可见 harness 覆盖，不在生产构造器增加任何 triple/维护开关。
   */
  bindErasureMaintenance(
    registry: ErasureCapabilityRegistry,
    binding: ErasureMaintenanceBinding,
  ): ErasureMaintenanceLease {
    void registry;
    void binding;
    const mode = this.currentLedgerMode();
    throw new StorageError('ERR_LEDGER_STATE', `内存后端不支持擦除维护绑定，当前模式 ${mode}`);
  }

  advanceErasureMaintenance(
    lease: ErasureMaintenanceLease,
    expected: ErasureMaintenanceBinding,
    patch: ErasureMaintenanceAdvance,
  ): ErasureMaintenanceBinding {
    void lease;
    void expected;
    void patch;
    const mode = this.currentLedgerMode();
    throw new StorageError('ERR_LEDGER_STATE', `内存后端不支持擦除维护推进，当前模式 ${mode}`);
  }

  unbindErasureMaintenance(lease: ErasureMaintenanceLease): void {
    void lease;
    const mode = this.currentLedgerMode();
    throw new StorageError('ERR_LEDGER_STATE', `内存后端不支持擦除维护绑定，当前模式 ${mode}`);
  }

  updateErasureRequestStatus(
    req: UpdateErasureRequestStatusRequest,
    token: ErasureCapabilityToken,
  ): WriteReceipt {
    void req;
    void token;
    const mode = this.currentLedgerMode();
    throw new StorageError('ERR_LEDGER_STATE', `内存后端不支持擦除请求状态推进，当前模式 ${mode}`);
  }

  clearCachesAndDerivatives(
    req: ClearCachesAndDerivativesRequest,
    token: ErasureCapabilityToken,
  ): ClearCachesAndDerivativesReceipt {
    void req;
    void token;
    const mode = this.currentLedgerMode();
    throw new StorageError('ERR_LEDGER_STATE', `内存后端不支持擦除缓存清理端口，当前模式 ${mode}`);
  }

  /**
   * D3b-1 对象物理擦除原语：内存后端永不进入 triple_authoritative（设计 v0.2.1 §2.3
   * 平台门），生产构造恒拒绝；不在生产构造器上增加任何 triple 测试开关。
   * 事务模型的内存契约由测试文件内仅测试可见的 harness 覆盖（复用共享纯变换）。
   */
  eraseDomainObjects(req: EraseDomainObjectsRequest, token: ErasureCapabilityToken): EraseDomainObjectsReceipt {
    void req;
    void token;
    const mode = this.currentLedgerMode();
    throw new StorageError('ERR_LEDGER_STATE', `内存后端不支持对象物理擦除原语，当前模式 ${mode}`);
  }

  flush(): void {
    /* 内存后端无需落盘 */
  }
  clear(): void {
    this.assertBusinessWritable(); // hardening P0-4：契约对齐（内存恒 inline 稳态，实际恒通过）
    this.objects.clear();
    this.objectSeq.clear();
    this.events = [];
    this.envelopes = [];
    this.links.clear();
    this.bodiesById.clear();
    this.bodyEventIndex.clear();
    this.stubs.clear();
    this.proposalRecords.clear();
    this.views.clear();
    this.reminders = {};
    this.nextObjectSeq = 0;
    this.commit = new CommitState('memory');
  }

  private objectsBySeq(): AnyObject[] {
    return Array.from(this.objects.values()).sort(
      (a, b) => (this.objectSeq.get(a.id) ?? 0) - (this.objectSeq.get(b.id) ?? 0),
    );
  }
}
