/**
 * D3b-1 对象物理擦除端口测试（D3b 设计 v0.2.1 §3.1/§7、验收矩阵）。
 * 覆盖：
 *  - JsonFileStorage triple_authoritative：对象/候选/reminder 物理删除 + 入向引用同事务
 *    清洗（single 置 null、array 按冻结 remove_ids 过滤），恰好一条
 *    erasure_references_unlinked 审计三层（system/system、非 linkless、link 只含
 *    erasure_request_ref + 计数，绝无被删目标 ID）；generation+1 / seq+1；
 *  - 字节哨兵：被删对象 SENTINEL 与目标 ID 不出现在 raw-materials/proposals/reminder/
 *    view-cache/envelopes/links 任何文件；无关对象零改动；view-cache 同事务失效；
 *  - 重启闭合：销毁重建后对象不存在、审计三层在、账本头推进、不重建 event-ledger；
 *  - 全 no-op：changed=false、零事务、零推进、目录零写入；
 *  - 能力票据五态：未绑定 registry / 伪票 / 错 requestId / 错 phase / 错 port 全部
 *    ERR_ERASURE_CAPABILITY 且零写入；
 *  - 快照闸门：目标缺失 ERR_NOT_FOUND、治理对象 ERR_ERASURE_PLAN_CONFLICT、
 *    required 引用 blocking、冻结指令漂移全部整批拒绝，同实例与重启双零变化；
 *  - 乐观门过期 ERR_VERSION_CONFLICT；事务 IO 失败同实例/重启双回滚；
 *  - 非 triple 四态 ERR_LEDGER_STATE；
 *  - 生产 MemoryStorage 恒拒 ERR_LEDGER_STATE；仅测试可见 harness 与文件端同契约；
 *  - Browser/网页端静态缺席：mp-storage 无擦除写通道。
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  readdirSync,
  statSync,
  existsSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';
import { JsonFileStorage } from '../storage/json-file-storage';
import { MemoryStorage } from '../storage/memory-storage';
import { isStorageError, StorageError } from '../storage/errors';
import { LedgerEventSchema, createEvent } from '../schema/events';
import { ObjectSchemas, type AnyObject } from '../schema/objects';
import { ProposalRecordSchema, type ProposalRecord } from '../schema/proposal-record';
import { validateTripleConsistency } from '../schema/event-registry';
import { createErasureCapabilityRegistry } from '../schema/erasure-capability';
import { computeInboundReferenceClosure } from '../schema/erasure-closure';
import {
  applyDomainObjectErasure,
  buildErasureReferencesAuditDraft,
  computeErasurePlanCommitment,
  countUnlinked,
  eraseRequestHasWork,
  recognizeCompletedErasure,
  validateEraseDomainObjectsRequest,
  verifyErasurePlanAgainstState,
  type EraseDomainObjectsRequest,
  type EraseDomainObjectsReceipt,
  type DomainErasureStateView,
} from '../storage/domain-erasure';
import type { EventBody, EventLinkBody, EventTriple, MinimalEventEnvelope } from '../schema/event-layers';

const NOW = '2026-09-18T08:00:00.000Z';
const T0 = '2026-09-10T00:00:00.000Z';
const RID = '77777777-7777-4777-8777-777777777777';
const OTHER_RID = '88888888-8888-4888-8888-888888888888';
const U = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SENTINEL = '用户私人原话哨兵句-domain-erasure-不得复活-51';

// 目标 / 幸存对象
const GOAL = U(201);
const COMMIT = U(202);
const NOTE = U(203);
const ACT_A = U(211);
const ACT_B = U(212);
const NOTE2 = U(213);
const KEEP_GOAL_REF = U(299);
const PROPOSAL = U(301);
const PROPOSAL_OBJ = U(302);
const REMINDER_KEY = `gp:reminder:${U(401)}`;
const GOV_ERASURE_REQUEST = U(501);
const THREAD = U(601);
const THREAD_MESSAGE = U(602);
const RID2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RID3 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ISOLATED = U(221);
const EMPTY_COMMITMENT = computeErasurePlanCommitment({
  object_ids: [],
  proposal_ids: [],
  reminder_keys: [],
  unlink: [],
});

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-d3b1-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function expectStorageCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (e) {
    expect(isStorageError(e) && (e as StorageError).code === code, (e as Error)?.message).toBe(true);
    return;
  }
  throw new Error(`expected StorageError ${code}, but no throw`);
}

function growth(partial: Record<string, unknown>): AnyObject {
  return ObjectSchemas[partial.type as string].parse({
    created_at: T0,
    updated_at: T0,
    source: 'user',
    confidence: null,
    tags: [],
    status: 'active',
    ...partial,
  }) as AnyObject;
}

function note(id: string) {
  return {
    id, type: 'note', title: 't-' + id, content: 'c', status: 'active',
    tags: [], confidence: null, context_refs: [],
    created_at: '2026-09-12T00:00:00.000Z', updated_at: '2026-09-12T00:00:00.000Z',
    source: 'user',
  } as never;
}
const wrapJournal = (data: unknown) => JSON.stringify({ version: 1, data }, null, 2);

function proposalRecord(): ProposalRecord {
  return ProposalRecordSchema.parse({
    id: PROPOSAL,
    type: 'proposal_record',
    record_domain: 'workspace_candidate',
    schema_version: 'gp-proposal-record-v1',
    object_type: 'note',
    proposed_object: growth({ id: PROPOSAL_OBJ, type: 'note', content: '候选正文 ' + SENTINEL }),
    rationale: '候选理由 ' + SENTINEL,
    impact: 'low',
    proposal_status: 'pending',
    created_at: T0,
    updated_at: T0,
  });
}

/** 擦除夹具的全部成长对象（3 个目标 + 3 个幸存引用方） */
function erasureObjects(): AnyObject[] {
  return [
    growth({ id: GOAL, type: 'goal', title: '私人目标 ' + SENTINEL }),
    growth({ id: COMMIT, type: 'commitment', content: '私人承诺 ' + SENTINEL, deadline: null }),
    growth({ id: NOTE, type: 'note', content: '私人笔记 ' + SENTINEL }),
    growth({ id: KEEP_GOAL_REF, type: 'goal', title: '保留的关联目标' }),
    growth({ id: ACT_A, type: 'action', title: '幸存行动A', why_ref_ids: [GOAL, KEEP_GOAL_REF] }),
    growth({ id: ACT_B, type: 'action', title: '幸存行动B', commitment_ref_id: COMMIT }),
    growth({ id: NOTE2, type: 'note', content: '幸存笔记', context_refs: [NOTE] }),
  ];
}

/* --------------------------- triple 文件库夹具 --------------------------- */

function buildShadowLib(dir: string, id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'): void {
  const s = new JsonFileStorage(dir);
  s.commitDomain({ command: 'CreateNote', upsertObjects: [note(id)], appendEvents: [] });
  s.appendEvent(LedgerEventSchema.parse(createEvent('archived', id, 'note', 'user', 'user', {})));
  s.flush();
}
function writeFullTupleMeta(dir: string): void {
  const p = join(dir, 'storage-meta.json');
  const f = JSON.parse(readFileSync(p, 'utf-8'));
  Object.assign(f.data, {
    ledger_mode: 'triple_authoritative',
    activation_id: 'act-1',
    activated_at: '2026-09-12T00:00:00.000Z',
    activation_generation_exclusive: f.data.generation + 1,
    activation_event_seq_exclusive: f.data.nextEventSeq,
    receipt_ref: 'receipt-1',
    ledger_format_version: 2,
    dual_body_activation_generation: null,
    dual_body_activated_at: null,
  });
  writeFileSync(p, JSON.stringify(f, null, 2), 'utf-8');
}
function writeTripleHeader(dir: string, version: 1 | 2): void {
  const p = join(dir, 'event-envelopes.json');
  const f = JSON.parse(readFileSync(p, 'utf-8'));
  f.ledger_format_version = version;
  writeFileSync(p, JSON.stringify(f, null, 2), 'utf-8');
}
/** 造一个含擦除夹具（对象/候选/reminder/view-cache 均含 SENTINEL）的 triple 权威库 */
function buildTripleErasureLib(dir: string): JsonFileStorage {
  buildShadowLib(dir);
  const seed = new JsonFileStorage(dir);
  seed.commitDomain({
    command: 'SeedErasureFixture',
    upsertObjects: erasureObjects(),
    proposalRecords: [proposalRecord()],
    appendEvents: [],
  });
  seed.setReminderState({ [REMINDER_KEY]: { note: '提醒 ' + SENTINEL } });
  seed.setViewCache('gp:view:seed', { snippet: SENTINEL });
  seed.flush();
  writeFullTupleMeta(dir);
  writeTripleHeader(dir, 2);
  unlinkSync(join(dir, 'event-ledger.json'));
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
  return s;
}
function buildPlainTripleLib(dir: string): JsonFileStorage {
  buildShadowLib(dir);
  writeFullTupleMeta(dir);
  writeTripleHeader(dir, 2);
  unlinkSync(join(dir, 'event-ledger.json'));
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
  return s;
}
function buildActivatingLib(dir: string): JsonFileStorage {
  buildShadowLib(dir);
  writeFileSync(
    join(dir, 'activation-journal.json'),
    wrapJournal({ phase: 'prepared', activation_id: 'act-1' }),
    'utf-8',
  );
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('activating');
  return s;
}
function buildRecoveryLib(dir: string): JsonFileStorage {
  buildShadowLib(dir);
  const p = join(dir, 'storage-meta.json');
  const f = JSON.parse(readFileSync(p, 'utf-8'));
  f.data.ledger_mode = 'triple_authoritative'; // 故意不补全激活元组
  writeFileSync(p, JSON.stringify(f, null, 2), 'utf-8');
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('recovery_required');
  return s;
}

/* --------------------------- 规划器（测试侧） --------------------------- */

let randCounter = 0;
const deterministicRandom = (): string => U(6000 + randCounter++);

function bindCapability(storage: JsonFileStorage, requestId = RID, phase: 'prepared' | 'committing' | 'committed' = 'committing') {
  const registry = createErasureCapabilityRegistry();
  (storage as unknown as {
    bindErasureCapabilityRegistry(r: typeof registry): void;
  }).bindErasureCapabilityRegistry(registry);
  const token = registry.issue({ requestId, phase, ports: ['eraseDomainObjects'] });
  return { registry, token };
}

interface PlanInput {
  object_ids?: string[];
  proposal_ids?: string[];
  reminder_keys?: string[];
  overrideUnlink?: ReturnType<typeof computeInboundReferenceClosure>['unlink'];
}

function planErasure(
  storage: JsonFileStorage,
  input: PlanInput = {},
  requestId = RID,
): EraseDomainObjectsRequest {
  const objectIds = input.object_ids ?? [GOAL, COMMIT, NOTE];
  const proposalIds = input.proposal_ids ?? [PROPOSAL];
  const reminderKeys = input.reminder_keys ?? [REMINDER_KEY];
  const closure = computeInboundReferenceClosure({
    objects: storage.getAllObjects(),
    deletedIds: new Set(objectIds),
  });
  const unlink = input.overrideUnlink ?? closure.unlink;
  const count = countUnlinked(unlink);
  const head = storage.getLedgerHead!();
  const planCommitment = computeErasurePlanCommitment({
    object_ids: objectIds,
    proposal_ids: proposalIds,
    reminder_keys: reminderKeys,
    unlink,
  });
  // changed 批次（即使解除计数为 0 的纯删除）一律携带完成凭证草稿
  const hasWork = eraseRequestHasWork({
    object_ids: objectIds,
    proposal_ids: proposalIds,
    reminder_keys: reminderKeys,
    unlink,
  });
  return {
    erasure_request_id: requestId,
    object_ids: objectIds,
    proposal_ids: proposalIds,
    unlink,
    reminder_keys: reminderKeys,
    audit_triple: hasWork
      ? buildErasureReferencesAuditDraft({
          erasure_request_id: requestId,
          unlinked_reference_count: count,
          plan_commitment: planCommitment,
          now: NOW,
          randomUuid: deterministicRandom,
        })
      : null,
    plan_commitment: planCommitment,
    expected: { generation: head.generation, next_event_seq: head.next_event_seq },
    now: NOW,
  };
}

/* ------------------------------ 目录快照 ------------------------------ */

function hashDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, prefix: string): void => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = statSync(full);
      if (st.isDirectory()) walk(full, rel);
      else out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  walk(dir, '');
  return out;
}
function expectSameSnapshot(a: Record<string, string>, b: Record<string, string>): void {
  expect(Object.keys(b).sort()).toEqual(Object.keys(a).sort());
  for (const k of Object.keys(a)) expect(b[k], `文件 ${k} 发生变化`).toBe(a[k]);
}
function readRaw(dir: string, name: string): string {
  const p = join(dir, name);
  return existsSync(p) ? readFileSync(p, 'utf-8') : '';
}

/* ================================ 测试 ================================ */

describe('D3b-1 JsonFileStorage.eraseDomainObjects（triple_authoritative）', () => {
  it('changed 批次：对象/候选/reminder 物理删除 + 入向引用同事务清洗 + 一条审计三层，重启闭合、字节哨兵', () => {
    const dir = newDir();
    const s = buildTripleErasureLib(dir);
    const { token } = bindCapability(s);
    const headBefore = s.getLedgerHead!();
    const unrelatedBefore = JSON.stringify(s.getObject(ACT_A));

    const req = planErasure(s);
    const receipt = s.eraseDomainObjects!(req, token);

    // 回执
    expect(receipt.changed).toBe(true);
    expect(receipt.replayed).toBe(false);
    expect([...receipt.deleted_object_ids].sort()).toEqual([COMMIT, GOAL, NOTE].sort());
    expect(receipt.deleted_proposal_ids).toEqual([PROPOSAL]);
    expect(receipt.removed_reminder_keys).toEqual([REMINDER_KEY]);
    expect(receipt.unlinked_reference_count).toBe(3);
    expect(receipt.audit_event_seq).toBe(headBefore.next_event_seq);
    expect(receipt.audit_event_id).toBeTruthy();
    expect(receipt.head_before).toEqual({
      generation: headBefore.generation,
      next_event_seq: headBefore.next_event_seq,
    });
    expect(receipt.head_after).toEqual({
      generation: headBefore.generation + 1,
      next_event_seq: headBefore.next_event_seq + 1,
    });

    // 内存态：目标消失
    for (const id of [GOAL, COMMIT, NOTE, PROPOSAL_OBJ]) {
      expect(s.getObject(id), `对象 ${id} 应已物理删除`).toBeNull();
    }
    // 幸存对象引用被清洗，且仍满足严格 Schema
    const actA = s.getObject(ACT_A) as Record<string, unknown>;
    expect(actA.why_ref_ids).toEqual([KEEP_GOAL_REF]);
    expect(actA.commitment_ref_id).toBeUndefined();
    const actB = s.getObject(ACT_B) as Record<string, unknown>;
    expect(actB.commitment_ref_id).toBeNull();
    const note2 = s.getObject(NOTE2) as Record<string, unknown>;
    expect(note2.context_refs).toEqual([]);
    // 无关对象零改动
    expect(JSON.stringify(s.getObject(KEEP_GOAL_REF))).toBe(
      JSON.stringify(
        erasureObjects().find((x) => x.id === KEEP_GOAL_REF),
      ),
    );
    expect(JSON.stringify(s.getObject(ACT_A))).not.toBe(unrelatedBefore); // 仅引用字段变化

    // 审计三层形状
    const after = s.getEventTriples!();
    expect(after).toHaveLength(headBefore.next_event_seq + 1);
    const audit = after[after.length - 1];
    expect(audit.envelope.event_type_family).toBe('audit');
    expect(audit.envelope.event_type_envelope_safe).toBe('erasure_references_unlinked');
    expect(audit.envelope.actor_class).toBe('system');
    expect(audit.envelope.source_class).toBe('system');
    expect(audit.envelope.has_link_body).toBe(true);
    expect(audit.envelope.has_content_body).toBe(false);
    expect(audit.body).toBeNull();
    const auditLink = audit.link as Record<string, unknown>;
    expect(auditLink.link_kind).toBe('erasure');
    expect(auditLink.link_status).toBe('present');
    expect(auditLink.erasure_request_ref).toBe(RID);
    expect(auditLink.unlinked_reference_count).toBe(3);
    expect(auditLink.object_id).toBeUndefined();
    expect(auditLink.thread_id).toBeUndefined();
    expect(auditLink.idempotency_key).toBeUndefined();
    for (const t of after) validateTripleConsistency(t);

    // 字节哨兵：任何持久文件都不含被删内容与目标 ID（审计 link 只含 erasure_request_ref）
    const rawMaterials = readRaw(dir, 'raw-materials.json');
    const proposalsRaw = readRaw(dir, 'proposals.json');
    const reminderRaw = readRaw(dir, 'reminder-state.json');
    const viewRaw = readRaw(dir, 'view-cache.json');
    const envelopesRaw = readRaw(dir, 'event-envelopes.json');
    const linksRaw = readRaw(dir, 'event-links.json');
    for (const [name, raw] of [
      ['raw-materials', rawMaterials],
      ['proposals', proposalsRaw],
      ['reminder', reminderRaw],
      ['view-cache', viewRaw],
      ['envelopes', envelopesRaw],
      ['links', linksRaw],
    ] as const) {
      expect(raw, `${name} 仍含 SENTINEL`).not.toContain(SENTINEL);
    }
    for (const id of [GOAL, COMMIT, NOTE, PROPOSAL, PROPOSAL_OBJ]) {
      expect(rawMaterials, `raw-materials 仍含目标 ${id}`).not.toContain(id);
      expect(proposalsRaw, `proposals 仍含目标 ${id}`).not.toContain(id);
    }
    expect(linksRaw).not.toContain(GOAL);
    expect(linksRaw).not.toContain(COMMIT);
    expect(linksRaw).not.toContain(NOTE);
    expect(linksRaw).toContain(RID); // 审计关联体只保留请求引用
    // 候选记录物理删除
    const proposalsOnDisk = JSON.parse(proposalsRaw || '{"data":{}}') as {
      data?: Record<string, unknown>;
    };
    expect(proposalsOnDisk.data?.[PROPOSAL]).toBeUndefined();

    // 不复活内联桶、txn 收敛
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);
    const txnDir = join(dir, 'txn');
    if (existsSync(txnDir)) expect(readdirSync(txnDir)).toHaveLength(0);

    // 重启闭合
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    const head2 = s2.getLedgerHead!();
    expect(head2.generation).toBe(headBefore.generation + 1);
    expect(head2.next_event_seq).toBe(headBefore.next_event_seq + 1);
    for (const id of [GOAL, COMMIT, NOTE, PROPOSAL_OBJ]) {
      expect(s2.getObject(id)).toBeNull();
    }
    expect((s2.getObject(ACT_A) as Record<string, unknown>).why_ref_ids).toEqual([KEEP_GOAL_REF]);
    expect((s2.getObject(ACT_B) as Record<string, unknown>).commitment_ref_id).toBeNull();
    const restarted = s2.getEventTriples!();
    for (const t of restarted) validateTripleConsistency(t);
    expect(restarted[restarted.length - 1].envelope.event_type_envelope_safe).toBe(
      'erasure_references_unlinked',
    );
    expect(readRaw(dir, 'raw-materials.json')).not.toContain(SENTINEL);
    expect(existsSync(join(dir, 'event-ledger.json'))).toBe(false);
  });

  it('全 no-op（空目标集、无解除、无候选/reminder）：changed=false、generation/seq 不推进、目录零写入', () => {
    const dir = newDir();
    const s = buildPlainTripleLib(dir);
    const { token } = bindCapability(s);
    const headBefore = s.getLedgerHead!();
    const snap = hashDir(dir);

    const req = planErasure(s, { object_ids: [], proposal_ids: [], reminder_keys: [] });
    const receipt = s.eraseDomainObjects!(req, token);

    expect(receipt.changed).toBe(false);
    expect(receipt.replayed).toBe(false);
    expect(receipt.deleted_object_ids).toEqual([]);
    expect(receipt.deleted_proposal_ids).toEqual([]);
    expect(receipt.removed_reminder_keys).toEqual([]);
    expect(receipt.unlinked_reference_count).toBe(0);
    expect(receipt.audit_event_id).toBeNull();
    expect(receipt.audit_event_seq).toBeNull();
    expect(receipt.head_after).toEqual(receipt.head_before);
    expect(receipt.head_after).toEqual({
      generation: headBefore.generation,
      next_event_seq: headBefore.next_event_seq,
    });
    expectSameSnapshot(snap, hashDir(dir));
    expect(s.getLedgerHead!()).toEqual(headBefore);
  });

  it('能力票据五态：未绑定/伪票/错 requestId/错 phase/错 port 全部 ERR_ERASURE_CAPABILITY 且零写入', () => {
    const dir = newDir();
    const s = buildTripleErasureLib(dir);
    const req = planErasure(s);
    const headBefore = s.getLedgerHead!();
    const snap = hashDir(dir);

    // ① 未绑定 registry
    expectStorageCode(() => s.eraseDomainObjects!(req, {} as never), 'ERR_ERASURE_CAPABILITY');
    // ② 同形伪票
    const bound = bindCapability(s);
    expectStorageCode(
      () => s.eraseDomainObjects!(req, { brand: Symbol() } as never),
      'ERR_ERASURE_CAPABILITY',
    );
    // ③ 错 requestId
    const wrongReq = bindCapability(s, OTHER_RID);
    expectStorageCode(() => s.eraseDomainObjects!(req, wrongReq.token), 'ERR_ERASURE_CAPABILITY');
    // ④ 错 phase（prepared 不得调用 committing 端口）
    const wrongPhase = bindCapability(s, RID, 'prepared');
    expectStorageCode(() => s.eraseDomainObjects!(req, wrongPhase.token), 'ERR_ERASURE_CAPABILITY');
    // ⑤ 错 port（redactEventTriples 的票不能擦对象）
    const wrongPortToken = bound.registry.issue({
      requestId: RID,
      phase: 'committing',
      ports: ['redactEventTriples'],
    });
    expectStorageCode(() => s.eraseDomainObjects!(req, wrongPortToken), 'ERR_ERASURE_CAPABILITY');

    expectSameSnapshot(snap, hashDir(dir));
    expect(s.getLedgerHead!()).toEqual(headBefore);
    expect(s.getObject(GOAL)).not.toBeNull();
  });

  it('乐观门过期：ERR_VERSION_CONFLICT，目录零写入，正确基线仍可提交', () => {
    const dir = newDir();
    const s = buildTripleErasureLib(dir);
    const { token } = bindCapability(s);
    const headBefore = s.getLedgerHead!();
    const req = planErasure(s);
    const stale: EraseDomainObjectsRequest = {
      ...req,
      expected: { generation: headBefore.generation - 1, next_event_seq: headBefore.next_event_seq },
    };
    const snap = hashDir(dir);
    expectStorageCode(() => s.eraseDomainObjects!(stale, token), 'ERR_VERSION_CONFLICT');
    expectSameSnapshot(snap, hashDir(dir));
    expect(s.getLedgerHead!()).toEqual(headBefore);
    const good = s.eraseDomainObjects!(req, token);
    expect(good.changed).toBe(true);
  });

  it('快照闸门：目标缺失/治理对象/required 引用 blocking/指令漂移全部整批拒绝，同实例与重启双零变化', () => {
    // ① 目标对象不存在 → ERR_NOT_FOUND
    {
      const dir = newDir();
      const s = buildPlainTripleLib(dir);
      const { token } = bindCapability(s);
      const headBefore = s.getLedgerHead!();
      const snap = hashDir(dir);
      const missing = U(999);
      const req = planErasure(s, { object_ids: [missing], proposal_ids: [], reminder_keys: [] });
      expectStorageCode(() => s.eraseDomainObjects!(req, token), 'ERR_NOT_FOUND');
      expectSameSnapshot(snap, hashDir(dir));
      expect(s.getLedgerHead!()).toEqual(headBefore);
      const s2 = new JsonFileStorage(dir);
      expect(s2.getLedgerHead!()).toEqual(headBefore);
    }
    // ② 治理对象 erasure_request 不得物理删除 → ERR_ERASURE_PLAN_CONFLICT
    {
      const dir = newDir();
      buildShadowLib(dir);
      const seed = new JsonFileStorage(dir);
      seed.commitDomain({
        command: 'SeedGovernance',
        upsertObjects: [{ id: GOV_ERASURE_REQUEST, type: 'erasure_request' } as never],
        appendEvents: [],
      });
      seed.flush();
      writeFullTupleMeta(dir);
      writeTripleHeader(dir, 2);
      unlinkSync(join(dir, 'event-ledger.json'));
      const s = new JsonFileStorage(dir);
      expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
      const { token } = bindCapability(s);
      const headBefore = s.getLedgerHead!();
      const snap = hashDir(dir);
      const req = planErasure(s, {
        object_ids: [GOV_ERASURE_REQUEST],
        proposal_ids: [],
        reminder_keys: [],
      });
      expectStorageCode(() => s.eraseDomainObjects!(req, token), 'ERR_ERASURE_PLAN_CONFLICT');
      expectSameSnapshot(snap, hashDir(dir));
      expect(s.getLedgerHead!()).toEqual(headBefore);
      expect(s.getObject(GOV_ERASURE_REQUEST)).not.toBeNull();
    }
    // ③ 候选不存在 → ERR_NOT_FOUND
    {
      const dir = newDir();
      const s = buildPlainTripleLib(dir);
      const { token } = bindCapability(s);
      const headBefore = s.getLedgerHead!();
      const snap = hashDir(dir);
      const req = planErasure(s, {
        object_ids: [],
        proposal_ids: [U(998)],
        reminder_keys: [],
      });
      expectStorageCode(() => s.eraseDomainObjects!(req, token), 'ERR_NOT_FOUND');
      expectSameSnapshot(snap, hashDir(dir));
      expect(s.getLedgerHead!()).toEqual(headBefore);
    }
    // ④ 幸存 message 的 required thread_id 指向被删线程 → blocking ERR_ERASURE_PLAN_CONFLICT
    {
      const dir = newDir();
      buildShadowLib(dir);
      const seed = new JsonFileStorage(dir);
      seed.commitDomain({
        command: 'SeedThread',
        upsertObjects: [
          { id: THREAD, type: 'conversation_thread', title: '线程', message_ids: [] } as never,
          { id: THREAD_MESSAGE, type: 'message', thread_id: THREAD, role: 'user', content: SENTINEL } as never,
        ],
        appendEvents: [],
      });
      seed.flush();
      writeFullTupleMeta(dir);
      writeTripleHeader(dir, 2);
      unlinkSync(join(dir, 'event-ledger.json'));
      const s = new JsonFileStorage(dir);
      expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
      const { token } = bindCapability(s);
      const headBefore = s.getLedgerHead!();
      const snap = hashDir(dir);
      const req = planErasure(s, { object_ids: [THREAD], proposal_ids: [], reminder_keys: [] });
      expectStorageCode(() => s.eraseDomainObjects!(req, token), 'ERR_ERASURE_PLAN_CONFLICT');
      expectSameSnapshot(snap, hashDir(dir));
      expect(s.getLedgerHead!()).toEqual(headBefore);
      expect(s.getObject(THREAD)).not.toBeNull();
      expect(s.getObject(THREAD_MESSAGE)).not.toBeNull();
      expect(readRaw(dir, 'raw-materials.json')).toContain(SENTINEL);
    }
    // ⑤ 冻结指令与重算闭包不一致（偷偷少一条）→ ERR_ERASURE_PLAN_CONFLICT
    {
      const dir = newDir();
      const s = buildTripleErasureLib(dir);
      const { token } = bindCapability(s);
      const headBefore = s.getLedgerHead!();
      const snap = hashDir(dir);
      const closure = computeInboundReferenceClosure({
        objects: s.getAllObjects(),
        deletedIds: new Set([GOAL, COMMIT, NOTE]),
      });
      const req = planErasure(s, { overrideUnlink: closure.unlink.slice(1) });
      expectStorageCode(() => s.eraseDomainObjects!(req, token), 'ERR_ERASURE_PLAN_CONFLICT');
      expectSameSnapshot(snap, hashDir(dir));
      expect(s.getLedgerHead!()).toEqual(headBefore);
      expect(s.getObject(GOAL)).not.toBeNull();
    }
  });

  it('事务 IO 失败：commitBuckets 抛错后同实例内存与磁盘都回到提交前，重启一致', () => {
    const dir = newDir();
    const s = buildTripleErasureLib(dir);
    const { token } = bindCapability(s);
    const headBefore = s.getLedgerHead!();
    const req = planErasure(s);
    const snap = hashDir(dir);

    const txn = (s as unknown as { txn: { run: () => never } }).txn;
    const original = txn.run.bind(txn);
    txn.run = () => {
      throw new StorageError('ERR_WRITE_FAILED', 'injected domain erasure io failure');
    };
    try {
      expectStorageCode(() => s.eraseDomainObjects!(req, token), 'ERR_WRITE_FAILED');
    } finally {
      txn.run = original;
    }

    // 同实例零污染
    expect(s.getLedgerHead!()).toEqual(headBefore);
    expect(s.getObject(GOAL)).not.toBeNull();
    expect((s.getObject(ACT_A) as Record<string, unknown>).why_ref_ids).toEqual([
      GOAL,
      KEEP_GOAL_REF,
    ]);
    expect(readRaw(dir, 'raw-materials.json')).toContain(SENTINEL);
    expectSameSnapshot(snap, hashDir(dir));
    // 重启一致，恢复后可正常提交
    const s2 = new JsonFileStorage(dir);
    expect(s2.getLedgerHead!()).toEqual(headBefore);
    expect(s2.getObject(GOAL)).not.toBeNull();
  });

  it('非 triple 四态一律 ERR_LEDGER_STATE 且目录零写入', () => {
    const dummyReq: EraseDomainObjectsRequest = {
      erasure_request_id: RID,
      object_ids: [],
      proposal_ids: [],
      unlink: [],
      reminder_keys: [],
      audit_triple: null,
      plan_commitment: EMPTY_COMMITMENT,
      expected: { generation: 0, next_event_seq: 0 },
      now: NOW,
    };
    const dummyToken = {} as never;
    // inline_only
    {
      const dir = newDir();
      const s = new JsonFileStorage(dir);
      expect(s.recognizeLedgerMode!().mode).toBe('inline_only');
      const snap = hashDir(dir);
      expectStorageCode(() => s.eraseDomainObjects!(dummyReq, dummyToken), 'ERR_LEDGER_STATE');
      expectSameSnapshot(snap, hashDir(dir));
    }
    // inline_with_validated_shadow
    {
      const dir = newDir();
      buildShadowLib(dir);
      const s = new JsonFileStorage(dir);
      expect(s.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');
      const snap = hashDir(dir);
      expectStorageCode(() => s.eraseDomainObjects!(dummyReq, dummyToken), 'ERR_LEDGER_STATE');
      expectSameSnapshot(snap, hashDir(dir));
    }
    // activating
    {
      const dir = newDir();
      const s = buildActivatingLib(dir);
      const snap = hashDir(dir);
      expectStorageCode(() => s.eraseDomainObjects!(dummyReq, dummyToken), 'ERR_LEDGER_STATE');
      expectSameSnapshot(snap, hashDir(dir));
    }
    // recovery_required
    {
      const dir = newDir();
      const s = buildRecoveryLib(dir);
      const snap = hashDir(dir);
      expectStorageCode(() => s.eraseDomainObjects!(dummyReq, dummyToken), 'ERR_LEDGER_STATE');
      expectSameSnapshot(snap, hashDir(dir));
    }
  });

  it('成功重放：同 request 同计划在同实例（故意携带提交前旧 expected）与销毁重建后均零写入收敛，回执稳定', () => {
    const dir = newDir();
    const s = buildTripleErasureLib(dir);
    const { token } = bindCapability(s);
    const headBefore = s.getLedgerHead!();
    const req = planErasure(s);
    const r1 = s.eraseDomainObjects!(req, token);
    expect(r1.changed).toBe(true);
    const committedHead = s.getLedgerHead!();
    const snap = hashDir(dir);
    const triplesCount = s.getEventTriples!().length;

    // 同实例重放：expected 仍是提交前旧头，重放识别必须在乐观门之前收敛
    const r2 = s.eraseDomainObjects!(req, token);
    expect(r2.replayed).toBe(true);
    expect(r2.changed).toBe(false);
    expect(r2.audit_event_id).toBe(r1.audit_event_id);
    expect(r2.audit_event_seq).toBe(r1.audit_event_seq);
    expect(r2.unlinked_reference_count).toBe(3);
    expect([...r2.deleted_object_ids].sort()).toEqual([COMMIT, GOAL, NOTE].sort());
    expect(r2.deleted_proposal_ids).toEqual([PROPOSAL]);
    expect(r2.removed_reminder_keys).toEqual([REMINDER_KEY]);
    expect(r2.head_before).toEqual({ generation: committedHead.generation, next_event_seq: committedHead.next_event_seq });
    expect(r2.head_after).toEqual({ generation: committedHead.generation, next_event_seq: committedHead.next_event_seq });
    expect(s.getLedgerHead!()).toEqual(committedHead);
    expect(s.getEventTriples!()).toHaveLength(triplesCount);
    expectSameSnapshot(snap, hashDir(dir));

    // 销毁重建后重放（真正的“对象事务已提交→崩溃→重启重放”窗口）
    const s2 = new JsonFileStorage(dir);
    const { token: token2 } = bindCapability(s2);
    const r3 = s2.eraseDomainObjects!(req, token2);
    expect(r3.replayed).toBe(true);
    expect(r3.audit_event_id).toBe(r1.audit_event_id);
    expect(r3.audit_event_seq).toBe(r1.audit_event_seq);
    expect(r3.head_before).toEqual({ generation: committedHead.generation, next_event_seq: committedHead.next_event_seq });
    expect(r3.head_after).toEqual({ generation: committedHead.generation, next_event_seq: committedHead.next_event_seq });
    expect(s2.getLedgerHead!()).toEqual(committedHead);
    expectSameSnapshot(snap, hashDir(dir));
    // 证明携带的确实是过期基线
    expect(headBefore).not.toEqual(committedHead);
  });

  it('同 request 异计划：完成凭证承诺比对失败 → ERR_ERASURE_PLAN_CONFLICT，零写入、目标不动', () => {
    const dir = newDir();
    buildShadowLib(dir);
    const seed = new JsonFileStorage(dir);
    seed.commitDomain({
      command: 'SeedErasureAndIsolated',
      upsertObjects: [
        ...erasureObjects(),
        growth({ id: ISOLATED, type: 'goal', title: '孤立目标' }),
      ],
      proposalRecords: [proposalRecord()],
      appendEvents: [],
    });
    seed.setReminderState({ [REMINDER_KEY]: { note: '提醒 ' + SENTINEL } });
    seed.flush();
    writeFullTupleMeta(dir);
    writeTripleHeader(dir, 2);
    unlinkSync(join(dir, 'event-ledger.json'));
    const s = new JsonFileStorage(dir);
    expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    const { token } = bindCapability(s);

    const reqA = planErasure(s);
    const rA = s.eraseDomainObjects!(reqA, token);
    expect(rA.changed).toBe(true);
    const committedHead = s.getLedgerHead!();
    const snap = hashDir(dir);

    // 同一 RID 携带另一份冻结计划（孤立对象、count=0）：承诺对自身计划重算正确，但与已提交凭证不同
    const reqB = planErasure(
      s,
      { object_ids: [ISOLATED], proposal_ids: [], reminder_keys: [] },
      RID,
    );
    expect(reqB.plan_commitment).not.toBe(reqA.plan_commitment);
    expectStorageCode(() => s.eraseDomainObjects!(reqB, token), 'ERR_ERASURE_PLAN_CONFLICT');
    expectSameSnapshot(snap, hashDir(dir));
    expect(s.getLedgerHead!()).toEqual(committedHead);
    expect(s.getObject(ISOLATED)).not.toBeNull();
    // 合法 reqA 重放仍零写入收敛，证明冲突调用没有污染状态
    const replay = s.eraseDomainObjects!(reqA, token);
    expect(replay.replayed).toBe(true);
    expectSameSnapshot(snap, hashDir(dir));
  });

  it('无完成凭证时部分目标缺失（其余仍存在）：ERR_NOT_FOUND，不得误判完成，零写入', () => {
    const dir = newDir();
    const s = buildTripleErasureLib(dir);
    const { token: tokenA } = bindCapability(s, RID);
    const reqA = planErasure(s);
    expect(s.eraseDomainObjects!(reqA, tokenA).changed).toBe(true);
    const snap = hashDir(dir);
    const committedHead = s.getLedgerHead!();

    // 另一 request：GOAL 已被 A 删除，但 ACT_A 仍存在；该 request 无完成凭证
    const { token: token3 } = bindCapability(s, RID3);
    const req3 = planErasure(
      s,
      { object_ids: [GOAL, ACT_A], proposal_ids: [], reminder_keys: [] },
      RID3,
    );
    expectStorageCode(() => s.eraseDomainObjects!(req3, token3), 'ERR_NOT_FOUND');
    expect(s.getObject(ACT_A)).not.toBeNull();
    expectSameSnapshot(snap, hashDir(dir));
    expect(s.getLedgerHead!()).toEqual(committedHead);
  });

  it('count=0 纯删除批次（孤立无引用对象）：仍物化恰好一条 count=0 完成凭证（带 plan_commitment），可重启重放', () => {
    const dir = newDir();
    buildShadowLib(dir);
    const seed = new JsonFileStorage(dir);
    seed.commitDomain({
      command: 'SeedIsolated',
      upsertObjects: [growth({ id: ISOLATED, type: 'goal', title: '孤立目标' })],
      appendEvents: [],
    });
    seed.flush();
    writeFullTupleMeta(dir);
    writeTripleHeader(dir, 2);
    unlinkSync(join(dir, 'event-ledger.json'));
    const s = new JsonFileStorage(dir);
    expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    const { token } = bindCapability(s, RID2);
    const headBefore = s.getLedgerHead!();

    const req = planErasure(
      s,
      { object_ids: [ISOLATED], proposal_ids: [], reminder_keys: [] },
      RID2,
    );
    const r1 = s.eraseDomainObjects!(req, token);
    expect(r1.changed).toBe(true);
    expect(r1.replayed).toBe(false);
    expect(r1.unlinked_reference_count).toBe(0);
    expect(r1.deleted_object_ids).toEqual([ISOLATED]);
    expect(r1.audit_event_seq).toBe(headBefore.next_event_seq);

    const triples = s.getEventTriples!();
    const audit = triples[triples.length - 1];
    expect(audit.envelope.event_type_envelope_safe).toBe('erasure_references_unlinked');
    const meta = audit.envelope.audit_metadata as Record<string, unknown>;
    expect(meta.unlinked_reference_count).toBe(0);
    expect(Object.prototype.hasOwnProperty.call(meta, 'plan_commitment')).toBe(false);
    const auditLink = audit.link as Record<string, unknown>;
    expect(auditLink.unlinked_reference_count).toBe(0);
    expect(auditLink.plan_commitment).toBe(req.plan_commitment);
    validateTripleConsistency(audit);
    expect(s.getObject(ISOLATED)).toBeNull();

    // 永久信封文件不得含计划承诺裸 SHA；可擦关联体文件才允许携带
    const envelopesOnDisk = readFileSync(join(dir, 'event-envelopes.json'), 'utf8');
    const linksOnDisk = readFileSync(join(dir, 'event-links.json'), 'utf8');
    expect(envelopesOnDisk).not.toContain(req.plan_commitment);
    expect(linksOnDisk).toContain(req.plan_commitment);

    // 同实例重放
    const r2 = s.eraseDomainObjects!(req, token);
    expect(r2.replayed).toBe(true);
    expect(r2.unlinked_reference_count).toBe(0);
    expect(r2.audit_event_id).toBe(r1.audit_event_id);

    // 重启闭合 + 重放
    const s2 = new JsonFileStorage(dir);
    const { token: token2 } = bindCapability(s2, RID2);
    expect(s2.getObject(ISOLATED)).toBeNull();
    const r3 = s2.eraseDomainObjects!(req, token2);
    expect(r3.replayed).toBe(true);
    expect(r3.audit_event_id).toBe(r1.audit_event_id);
    expect(r3.unlinked_reference_count).toBe(0);
  });

  it('完成凭证关联体被擦成 redacted 墓碑后：重启重放不得返回 replayed（承诺随关联体可擦）', () => {
    const dir = newDir();
    buildShadowLib(dir);
    const seed = new JsonFileStorage(dir);
    seed.commitDomain({
      command: 'SeedIsolatedRedacted',
      upsertObjects: [growth({ id: ISOLATED, type: 'goal', title: '孤立目标' })],
      appendEvents: [],
    });
    seed.flush();
    writeFullTupleMeta(dir);
    writeTripleHeader(dir, 2);
    unlinkSync(join(dir, 'event-ledger.json'));
    const s = new JsonFileStorage(dir);
    const { token } = bindCapability(s, RID2);
    const req = planErasure(
      s,
      { object_ids: [ISOLATED], proposal_ids: [], reminder_keys: [] },
      RID2,
    );
    const r1 = s.eraseDomainObjects!(req, token);
    expect(r1.changed).toBe(true);
    const auditId = r1.audit_event_id!;

    // 模拟 D3b-2 治理自清理：磁盘上的完成凭证关联体被替换为 redacted 墓碑
    const linksPath = join(dir, 'event-links.json');
    const linksFile = JSON.parse(readFileSync(linksPath, 'utf8')) as {
      data: Record<string, Record<string, unknown>>;
    };
    const present = linksFile.data[auditId];
    linksFile.data[auditId] = {
      link_kind: present.link_kind,
      link_status: 'redacted',
      event_id: present.event_id,
      event_type: present.event_type,
      redacted_at: NOW,
      tombstone_token: U(9921),
    };
    writeFileSync(linksPath, JSON.stringify(linksFile), 'utf8');

    // 重启：库仍可正常加载（redacted 墓碑是合法关联体），但完成凭证不再可用
    const s2 = new JsonFileStorage(dir);
    expect(s2.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    const { token: token2 } = bindCapability(s2, RID2);
    // 无可用凭证 → 重放识别返回 null；携带当前账本头走正常闸门 →
    // 目标已不存在 → ERR_NOT_FOUND，绝不返回重放回执
    const headNow = s2.getLedgerHead!();
    const freshReq = {
      ...req,
      expected: { generation: headNow.generation, next_event_seq: headNow.next_event_seq },
    };
    expectStorageCode(() => s2.eraseDomainObjects!(freshReq, token2), 'ERR_NOT_FOUND');
    // 永久信封文件始终不含计划承诺；墓碑同样不含
    const envelopesOnDisk = readFileSync(join(dir, 'event-envelopes.json'), 'utf8');
    const linksOnDiskAfter = readFileSync(linksPath, 'utf8');
    expect(envelopesOnDisk).not.toContain(req.plan_commitment);
    expect(linksOnDiskAfter).not.toContain(req.plan_commitment);
  });
});

describe('D3b-1 平台门与测试替身', () => {
  it('生产 MemoryStorage.eraseDomainObjects 恒抛 ERR_LEDGER_STATE（无测试开关）', () => {
    const m = new MemoryStorage();
    const req: EraseDomainObjectsRequest = {
      erasure_request_id: RID,
      object_ids: [],
      proposal_ids: [],
      unlink: [],
      reminder_keys: [],
      audit_triple: null,
      plan_commitment: EMPTY_COMMITMENT,
      expected: { generation: 0, next_event_seq: 0 },
      now: NOW,
    };
    expectStorageCode(() => m.eraseDomainObjects!(req, {} as never), 'ERR_LEDGER_STATE');
  });

  /**
   * 仅测试可见的对象擦除事务模型替身（设计 v0.2.1 §2.3：生产 MemoryStorage 永不 triple，
   * 不在生产构造器加开关）。与文件端复用同一 verifyErasurePlanAgainstState /
   * applyDomainObjectErasure 纯变换，副本预检、成功才一次性交换、失败回滚，
   * 验证 generation/seq/no-op 同源语义。
   */
  class DomainErasureMemoryHarness {
    objects = new Map<string, AnyObject>();
    objectSeq = new Map<string, number>();
    proposalRecords = new Map<string, ProposalRecord>();
    reminderState: Record<string, unknown> = {};
    envelopes: MinimalEventEnvelope[] = [];
    links = new Map<string, EventLinkBody>();
    bodiesById = new Map<string, EventBody>();
    bodyEventIndex = new Map<string, string>();
    generation = 0;

    seed(objects: AnyObject[], proposals: ProposalRecord[] = [], reminder: Record<string, unknown> = {}): void {
      let seq = 0;
      for (const o of objects) {
        this.objects.set(o.id, o);
        this.objectSeq.set(o.id, seq++);
      }
      for (const p of proposals) this.proposalRecords.set(p.id, p);
      this.reminderState = { ...reminder };
    }

    get nextEventSeq(): number {
      return this.envelopes.reduce((m, e) => Math.max(m, e.ledger_seq + 1), 0);
    }

    view(): DomainErasureStateView {
      return {
        objects: this.objects,
        objectSeq: this.objectSeq,
        proposalRecords: this.proposalRecords,
        reminderState: this.reminderState,
        envelopes: this.envelopes,
        links: this.links,
        bodiesById: this.bodiesById,
        bodyEventIndex: this.bodyEventIndex,
        nextEventSeq: this.nextEventSeq,
      };
    }

    erase(req: EraseDomainObjectsRequest): EraseDomainObjectsReceipt {
      const { changed } = validateEraseDomainObjectsRequest(req);
      const headBefore = { generation: this.generation, next_event_seq: this.nextEventSeq };
      // 与文件端同口径：乐观门前的崩溃重放识别（零写入收敛，允许携带提交前旧 expected）
      const replay = recognizeCompletedErasure(this.view(), req, headBefore);
      if (replay) return replay;
      if (
        req.expected.generation !== headBefore.generation ||
        req.expected.next_event_seq !== headBefore.next_event_seq
      ) {
        throw new StorageError('ERR_VERSION_CONFLICT', 'harness 乐观基线不匹配');
      }
      const gate = verifyErasurePlanAgainstState(this.view(), req);
      if (!changed) {
        return {
          erasure_request_id: req.erasure_request_id,
          changed: false,
          replayed: false,
          deleted_object_ids: [],
          deleted_proposal_ids: [],
          removed_reminder_keys: [],
          unlinked_reference_count: gate.count,
          audit_event_id: null,
          audit_event_seq: null,
          head_before: headBefore,
          head_after: headBefore,
        };
      }
      // 快照 → 纯变换 → 成功才交换；失败恢复
      const snap = {
        objects: new Map(this.objects),
        objectSeq: new Map(this.objectSeq),
        proposalRecords: new Map(this.proposalRecords),
        reminderState: { ...this.reminderState },
        envelopes: [...this.envelopes],
        links: new Map(this.links),
        bodiesById: new Map(this.bodiesById),
        bodyEventIndex: new Map(this.bodyEventIndex),
        generation: this.generation,
      };
      try {
        const applied = applyDomainObjectErasure(this.view(), req);
        this.objects = applied.objects;
        this.objectSeq = applied.objectSeq;
        this.proposalRecords = applied.proposalRecords;
        this.reminderState = applied.reminderState;
        this.envelopes = applied.envelopes;
        this.links = applied.links;
        this.bodiesById = applied.bodiesById;
        this.bodyEventIndex = applied.bodyEventIndex;
        this.generation += 1;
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
          head_after: { generation: this.generation, next_event_seq: applied.nextEventSeq },
        };
      } catch (e) {
        this.objects = snap.objects;
        this.objectSeq = snap.objectSeq;
        this.proposalRecords = snap.proposalRecords;
        this.reminderState = snap.reminderState;
        this.envelopes = snap.envelopes;
        this.links = snap.links;
        this.bodiesById = snap.bodiesById;
        this.bodyEventIndex = snap.bodyEventIndex;
        this.generation = snap.generation;
        throw e;
      }
    }
  }

  function harnessPlan(
    h: DomainErasureMemoryHarness,
    input: { object_ids?: string[]; proposal_ids?: string[]; reminder_keys?: string[] } = {},
    requestId = RID,
  ): EraseDomainObjectsRequest {
    const objectIds = input.object_ids ?? [GOAL, COMMIT, NOTE];
    const proposalIds = input.proposal_ids ?? [PROPOSAL];
    const reminderKeys = input.reminder_keys ?? [REMINDER_KEY];
    const closure = computeInboundReferenceClosure({
      objects: Array.from(h.objects.values()),
      deletedIds: new Set(objectIds),
    });
    const count = countUnlinked(closure.unlink);
    const commitment = computeErasurePlanCommitment({
      object_ids: objectIds,
      proposal_ids: proposalIds,
      reminder_keys: reminderKeys,
      unlink: closure.unlink,
    });
    const hasWork = eraseRequestHasWork({
      object_ids: objectIds,
      proposal_ids: proposalIds,
      reminder_keys: reminderKeys,
      unlink: closure.unlink,
    });
    return {
      erasure_request_id: requestId,
      object_ids: objectIds,
      proposal_ids: proposalIds,
      unlink: closure.unlink,
      reminder_keys: reminderKeys,
      audit_triple: hasWork
        ? buildErasureReferencesAuditDraft({
            erasure_request_id: requestId,
            unlinked_reference_count: count,
            plan_commitment: commitment,
            now: NOW,
            randomUuid: deterministicRandom,
          })
        : null,
      plan_commitment: commitment,
      expected: { generation: h.generation, next_event_seq: h.nextEventSeq },
      now: NOW,
    };
  }

  it('harness 与文件端同契约：changed 批次删除+清洗+审计、generation+1/seq+1', () => {
    const h = new DomainErasureMemoryHarness();
    h.seed(erasureObjects(), [proposalRecord()], { [REMINDER_KEY]: { note: SENTINEL } });
    const req = harnessPlan(h);
    const receipt = h.erase(req);
    expect(receipt.changed).toBe(true);
    expect([...receipt.deleted_object_ids].sort()).toEqual([COMMIT, GOAL, NOTE].sort());
    expect(receipt.deleted_proposal_ids).toEqual([PROPOSAL]);
    expect(receipt.removed_reminder_keys).toEqual([REMINDER_KEY]);
    expect(receipt.unlinked_reference_count).toBe(3);
    expect(receipt.audit_event_seq).toBe(0);
    expect(receipt.head_after).toEqual({ generation: 1, next_event_seq: 1 });
    for (const id of [GOAL, COMMIT, NOTE]) expect(h.objects.has(id)).toBe(false);
    expect(h.proposalRecords.has(PROPOSAL)).toBe(false);
    expect(h.reminderState[REMINDER_KEY]).toBeUndefined();
    expect((h.objects.get(ACT_A) as Record<string, unknown>).why_ref_ids).toEqual([KEEP_GOAL_REF]);
    expect((h.objects.get(ACT_B) as Record<string, unknown>).commitment_ref_id).toBeNull();
    expect((h.objects.get(NOTE2) as Record<string, unknown>).context_refs).toEqual([]);
    expect(h.envelopes).toHaveLength(1);
    expect(h.envelopes[0].event_type_envelope_safe).toBe('erasure_references_unlinked');
    for (const e of h.envelopes) {
      const t: EventTriple = { envelope: e, link: h.links.get(e.event_id) ?? null, body: null };
      validateTripleConsistency(t);
    }
  });

  it('harness no-op 零推进；指令漂移抛错后快照回滚、generation 不变', () => {
    const h = new DomainErasureMemoryHarness();
    h.seed(erasureObjects(), [proposalRecord()]);
    const noop: EraseDomainObjectsRequest = {
      erasure_request_id: RID,
      object_ids: [],
      proposal_ids: [],
      unlink: [],
      reminder_keys: [],
      audit_triple: null,
      plan_commitment: EMPTY_COMMITMENT,
      expected: { generation: 0, next_event_seq: 0 },
      now: NOW,
    };
    const r0 = h.erase(noop);
    expect(r0.changed).toBe(false);
    expect(r0.head_after).toEqual({ generation: 0, next_event_seq: 0 });

    const req = harnessPlan(h);
    const tampered: EraseDomainObjectsRequest = { ...req, unlink: req.unlink.slice(1) };
    // 冻结指令与重算闭包 canonical 漂移（计数与审计草稿也随之不一致）：必然拒绝
    expectStorageCode(() => h.erase(tampered), 'ERR_ERASURE_PLAN_CONFLICT');
    expect(h.generation).toBe(0);
    expect(h.objects.has(GOAL)).toBe(true);
    expect(h.envelopes).toHaveLength(0);
  });

  it('harness 成功重放零写入收敛（旧 expected 也可）；凭证在场但状态分叉（目标复活）→ ERR_ERASURE_PLAN_CONFLICT', () => {
    const h = new DomainErasureMemoryHarness();
    h.seed(erasureObjects(), [proposalRecord()], { [REMINDER_KEY]: { note: SENTINEL } });
    const req = harnessPlan(h);
    const r1 = h.erase(req);
    expect(r1.changed).toBe(true);
    expect(h.generation).toBe(1);
    expect(h.envelopes).toHaveLength(1);

    // 携带提交前旧 expected 重放：识别在乐观门之前，零写入收敛
    const stale = { ...req, expected: { generation: 0, next_event_seq: 0 } };
    const r2 = h.erase(stale);
    expect(r2.replayed).toBe(true);
    expect(r2.changed).toBe(false);
    expect(r2.audit_event_id).toBe(r1.audit_event_id);
    expect(r2.audit_event_seq).toBe(r1.audit_event_seq);
    expect(h.generation).toBe(1);
    expect(h.envelopes).toHaveLength(1);

    // 状态分叉：已删目标被“复活”而完成凭证仍在 → 冲突，重放不得掩盖
    h.objects.set(GOAL, growth({ id: GOAL, type: 'goal', title: '复活目标 ' + SENTINEL }));
    h.objectSeq.set(GOAL, 99);
    expectStorageCode(() => h.erase(stale), 'ERR_ERASURE_PLAN_CONFLICT');
  });

  it('harness count=0 纯删除批次仍物化一条 count=0 完成凭证，且可重放', () => {
    const h = new DomainErasureMemoryHarness();
    h.seed([growth({ id: ISOLATED, type: 'goal', title: '孤立目标' })]);
    const req = harnessPlan(
      h,
      { object_ids: [ISOLATED], proposal_ids: [], reminder_keys: [] },
      RID2,
    );
    const r1 = h.erase(req);
    expect(r1.changed).toBe(true);
    expect(r1.unlinked_reference_count).toBe(0);
    expect(h.envelopes).toHaveLength(1);
    const meta = h.envelopes[0].audit_metadata as Record<string, unknown>;
    expect(meta.unlinked_reference_count).toBe(0);
    expect(Object.prototype.hasOwnProperty.call(meta, 'plan_commitment')).toBe(false);
    const credLink = h.links.get(h.envelopes[0].event_id) as unknown as Record<string, unknown>;
    expect(credLink.plan_commitment).toBe(req.plan_commitment);
    const r2 = h.erase({ ...req, expected: { generation: 0, next_event_seq: 0 } });
    expect(r2.replayed).toBe(true);
    expect(r2.unlinked_reference_count).toBe(0);
    expect(h.envelopes).toHaveLength(1);
  });

  it('harness：完成凭证关联体被擦成 redacted 墓碑后，重放不得收敛（按无凭证走闸门 → ERR_NOT_FOUND）', () => {
    const h = new DomainErasureMemoryHarness();
    h.seed([growth({ id: ISOLATED, type: 'goal', title: '孤立目标' })]);
    const req = harnessPlan(
      h,
      { object_ids: [ISOLATED], proposal_ids: [], reminder_keys: [] },
      RID2,
    );
    const r1 = h.erase(req);
    expect(r1.changed).toBe(true);
    const auditId = r1.audit_event_id!;
    // 治理自清理：present erasure 关联体 → redacted 墓碑（形状严格按 RedactedEventLinkSchema）
    h.links.set(auditId, {
      link_kind: 'erasure',
      link_status: 'redacted',
      event_id: auditId,
      event_type: 'erasure_references_unlinked',
      redacted_at: NOW,
      tombstone_token: U(9922),
    } as unknown as EventLinkBody);
    expectStorageCode(
      () => h.erase({ ...req, expected: { generation: 1, next_event_seq: 1 } }),
      'ERR_NOT_FOUND',
    );
  });

  it('Browser/网页端静态缺席：mp-storage 适配器不含 eraseDomainObjects 写通道', () => {
    const here = fileURLToPath(new URL('.', import.meta.url));
    const mpStorage = join(here, '..', '..', '..', '..', 'apps', 'web', 'src', 'lib', 'mp-storage.ts');
    const source = readFileSync(mpStorage, 'utf-8');
    expect(source).not.toContain('eraseDomainObjects');
    expect(source).not.toContain('bindErasureCapabilityRegistry');
  });
});
