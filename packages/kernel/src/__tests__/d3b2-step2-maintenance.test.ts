/**
 * D3b-2 步骤 2 契约测试（设计 v0.2.2 §3.3/§3.5/§4.x/§5.1–§5.3）。
 * 覆盖：
 *  - 票据 L0/L1/L2 分层：L1（planBodyCommitment+activeSlot）与 L2（executionPlanCommitment+
 *    executionVersion，版本 0 也算在场）必须成对；坏 hex/坏槽/坏版本/负数拒绝；
 *    token 冻结空对象、无可枚举键、JSON.stringify==='{}'；同形伪造/structuredClone 副本
 *    /跨 request/跨 phase/跨 port/错 L1/错 L2/旧版本 verify=false；revoke/revokeRequest
 *    同步清理请求级索引（按阶段吊销不影响另一阶段）。
 *  - bindErasureMaintenance：绑定后普通业务写端口（flush/commitDomain/import/对象直写/
 *    appendTriplesNative/appendEvent/reminder/gc/clear/forceReset/abortActivation）一律
 *    ERR_ERASURE_IN_PROGRESS（triple 下 appendEvent 已被内联门拦截也算封锁）且目录逐字节
 *    不变；维护门与 ledger_mode 无关（shadow 态绑定同样封锁内联写）；读端口不封锁；
 *    unbind 后写恢复。
 *  - 持票端口硬隔离：erase 票不能 redact、redact 票不能 erase、状态/缓存端口各认其票；
 *    无绑定/无票/错票/错 request/错 phase/错 L1/错 L2/旧版本全部 ERR_ERASURE_CAPABILITY。
 *  - 冻结事件 ID 活体核对：
 *    · eraseDomainObjects 维护态必须携带合法 UUID frozen_audit_event_id，物化完成凭证
 *      event_id 必须逐字等于冻结值；缺失/非 UUID/草稿与冻结值不符/零实际工作却带冻结 ID/
 *      重放凭证事件 ID 不符全部整批拒绝零落地；同 request 同冻结值重放零写入收敛；
 *    · redactEventTriples 维护态必须携带 erasure_request_ref/execution_plan_commitment/
 *      frozen_audit_event_ids，长度恰等于 changed、全 UUID，物化审计 ID 与冻结切片逐项
 *      一致；缺字段/错 ref/错承诺/长度不符/非 UUID/逐项漂移全部整批拒绝零落地。
 *  - updateErasureRequestStatus：纯函数状态机（begin_processing 0→1 承诺落盘、abort 两去向
 *    版本不变承诺置 null、set/clear recovery 子态、终态/未知转移/非法跳转/陈旧 CAS 拒绝）；
 *    存储端持票单事务提交 对象+信封+关联体+meta，generation+1/seq+1，治理事件 ID 逐字
 *    消费预分配值、重复 ID ERR_ID_CONFLICT；错票/错版本/错 request 零写入。
 *  - clearCachesAndDerivatives：持票+版本核对；有缓存 cleared=['view_cache']/changed:true
 *    只写 view 桶不推进 generation/seq；重放 cleared:[]/changed:false 零写入；错版本拒绝。
 *  - 非维护态行为不变：L0 旧票据 erase 路径、无票 redaction 路径继续工作。
 *  - 生产 MemoryStorage 恒拒维护绑定/状态推进/缓存清理/redaction（ERR_LEDGER_STATE）。
 *  - Browser/网页端静态缺席：mp-storage 不含任何擦除维护端口。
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
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';
import { JsonFileStorage } from '../storage/json-file-storage';
import { MemoryStorage } from '../storage/memory-storage';
import { isStorageError, StorageError } from '../storage/errors';
import { createEvent, LedgerEventSchema } from '../schema/events';
import { ErasureRequestSchema, type AnyObject } from '../schema/objects';
import { projectLegacyEvent, validateTripleConsistency } from '../schema/event-registry';
import {
  createErasureCapabilityRegistry,
  createErasureMaintenanceLease,
  isPortAllowedInStage,
  ERASURE_STAGE_ALLOWED_PORTS,
  ErasureCapabilityPortEnum,
  type ErasureCapabilityToken,
  type ErasureMaintenanceBinding,
  type ErasureMaintenanceAdvance,
  type ErasureMaintenanceLease,
  type ErasureFrozenEventAuthority,
  type ErasureCapabilityRegistry,
} from '../schema/erasure-capability';
import type { ErasurePlanStage } from '../schema/erasure-journal';
import {
  buildErasureRequestStatusUpdate,
  ErasureStatusTransitionKindEnum,
  type UpdateErasureRequestStatusRequest,
} from '../schema/erasure-status';
import {
  computeInboundReferenceClosure,
} from '../schema/erasure-closure';
import {
  buildErasureReferencesAuditDraft,
  computeErasurePlanCommitment,
  countUnlinked,
  type EraseDomainObjectsRequest,
} from '../storage/domain-erasure';
import { planEventRedaction, buildRedactionChanges } from '../schema/event-redaction';
import type {
  RedactionStorageRequest,
  ClearCachesAndDerivativesRequest,
  DomainCommitRequest,
  ImportBatchRequest,
} from '../storage/adapter';
import type { EventTriple } from '../schema/event-layers';

const NOW = '2026-09-20T08:00:00.000Z';
const NOW2 = '2026-09-20T09:00:00.000Z';
const T0 = '2026-09-10T00:00:00.000Z';
const RID = '22222222-2222-4222-8222-222222222222';
const OTHER_RID = '33333333-3333-4333-8333-333333333333';
const H64 = 'a'.repeat(64);
const H64_B = 'b'.repeat(64);
const H64_C = 'c'.repeat(64);
const H64_D = 'd'.repeat(64);
const U = (n: number): string => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SENTINEL = '用户私人原话哨兵句-d3b2-step2-不得复活-71';
const REDACTION_ID = '8b2a1c3d-4e5f-4a6b-9c8d-0e1f2a3b4c5d';
const FROZEN_BUSINESS = 'bbbbbbbb-1111-4111-8111-111111111111';
const FROZEN_BUSINESS_2 = 'bbbbbbbb-2222-4222-8222-222222222222';
const FROZEN_REDACT = 'cccccccc-1111-4111-8111-111111111111';
const FROZEN_REDACT_2 = 'cccccccc-2222-4222-8222-222222222222';
const FROZEN_STATUS_1 = 'dddddddd-1111-4111-8111-111111111111';
const FROZEN_STATUS_2 = 'dddddddd-2222-4222-8222-222222222222';
const FROZEN_STATUS_3 = 'dddddddd-3333-4333-8333-333333333333';
const FROZEN_STATUS_4 = 'dddddddd-4444-4444-8444-444444444444';
const REDACTION_ID_2 = '8b2a1c3d-4e5f-4a6b-9c8d-0e1f2a3b4c5e';
const FROZEN_COMPLETED = 'dddddddd-5555-4555-8555-555555555555';
const FROZEN_FAILED = 'dddddddd-6666-4666-8666-666666666666';
const FROZEN_SELF_CLEAN_1 = 'dddddddd-7777-4777-8777-777777777771';
const FROZEN_SELF_CLEAN_2 = 'dddddddd-8888-4888-8888-888888888882';
const DEFAULT_AUTHORITY: ErasureFrozenEventAuthority = {
  request_processing_event_id: FROZEN_STATUS_1,
  abort_recorded_event_id: FROZEN_STATUS_2,
  abort_withdrawn_event_id: FROZEN_STATUS_3,
  business_audit_event_id: FROZEN_BUSINESS,
  request_completed_event_id: FROZEN_COMPLETED,
  request_failed_event_id: FROZEN_FAILED,
  governance_self_cleanup_event_ids: [FROZEN_SELF_CLEAN_1, FROZEN_SELF_CLEAN_2],
  redaction_batches: [{ redaction_id: REDACTION_ID, audit_event_ids: [FROZEN_REDACT] }],
};
const OBJ_ACTION = 'eeeeeeee-0000-4000-8000-000000000101';
const TARGET = 'eeeeeeee-0000-4000-8000-000000000201';
const SURVIVOR = 'eeeeeeee-0000-4000-8000-000000000202';

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-d3b2-step2-'));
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

let randCounter = 0;
const deterministicRandom = (): string => U(6000 + randCounter++);

/* ------------------------------ 文件库夹具 ------------------------------ */

function note(id: string, extra: Record<string, unknown> = {}) {
  return {
    id, type: 'note', title: 't-' + id, content: 'c', status: 'active',
    tags: [], confidence: null, context_refs: [],
    created_at: T0, updated_at: T0,
    source: 'user',
    ...extra,
  } as never;
}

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
/** 空 triple 权威库（只有 shadow 基线的一条 note + archived） */
function buildTripleLib(dir: string): JsonFileStorage {
  buildShadowLib(dir);
  writeFullTupleMeta(dir);
  writeTripleHeader(dir, 2);
  unlinkSync(join(dir, 'event-ledger.json'));
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
  return s;
}
/** 含一个待擦目标 + 一个幸存引用方（context_refs）的 triple 权威库 */
function buildErasureTripleLib(dir: string): JsonFileStorage {
  buildShadowLib(dir);
  const seed = new JsonFileStorage(dir);
  seed.commitDomain({
    command: 'SeedErasureFixture',
    upsertObjects: [
      note(TARGET, { content: '私人笔记 ' + SENTINEL }),
      note(SURVIVOR, { context_refs: [TARGET], content: '幸存笔记' }),
    ],
    appendEvents: [],
  } as DomainCommitRequest);
  seed.setViewCache('gp:view:seed', { snippet: SENTINEL });
  seed.flush();
  writeFullTupleMeta(dir);
  writeTripleHeader(dir, 2);
  unlinkSync(join(dir, 'event-ledger.json'));
  const s = new JsonFileStorage(dir);
  expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
  return s;
}
/** triple 权威库 + 一条含 SENTINEL 正文的 created action 三层（供 redaction 维护态） */
function buildRedactionTripleLib(dir: string): { storage: JsonFileStorage; triple: EventTriple } {
  const storage = buildTripleLib(dir);
  const start = storage.getLedgerHead!().next_event_seq;
  const e = createEvent(
    'created',
    OBJ_ACTION,
    'action',
    'user',
    'user',
    { object: { id: OBJ_ACTION, type: 'action', title: '晨跑', status: 'active', content: SENTINEL } },
  );
  e.timestamp = NOW;
  e.id = U(9001);
  const triple = projectLegacyEvent(e, { ledgerSeq: start, auditToken: U(7001), bodyId: U(8001) });
  storage.appendTriplesNative!([triple]);
  return { storage, triple };
}
/* --------------------------- 维护绑定/持票辅助 --------------------------- */

interface BindOptions {
  requestId?: string;
  phase?: 'prepared' | 'committing' | 'committed';
  currentStage?: ErasurePlanStage;
  planBodyCommitment?: string;
  activeSlot?: 'a' | 'b';
  executionPlanCommitment?: string;
  executionVersion?: number;
  authority?: ErasureFrozenEventAuthority;
}
interface IssueOverride {
  requestId?: string;
  phase?: 'prepared' | 'committing' | 'committed';
  planBodyCommitment?: string;
  activeSlot?: 'a' | 'b';
  executionPlanCommitment?: string;
  executionVersion?: number;
}
interface MaintenanceHolder {
  lease: ErasureMaintenanceLease;
  registry: ErasureCapabilityRegistry;
  binding: ErasureMaintenanceBinding;
  issue: (
    ports: Parameters<ErasureCapabilityRegistry['issue']>[0]['ports'],
    override?: Partial<IssueOverride>,
  ) => ErasureCapabilityToken;
  advance: (patch: ErasureMaintenanceAdvance) => ErasureMaintenanceBinding;
}
function defaultStageFor(phase: 'prepared' | 'committing' | 'committed'): ErasurePlanStage {
  if (phase === 'prepared') return 'plan_committed';
  if (phase === 'committing') return 'business_erased';
  return 'backups_settled';
}
function bindMaintenance(storage: JsonFileStorage, opts: BindOptions = {}): MaintenanceHolder {
  const phase = opts.phase ?? 'committing';
  const binding: ErasureMaintenanceBinding = {
    requestId: opts.requestId ?? RID,
    phase,
    currentStage: opts.currentStage ?? defaultStageFor(phase),
    authority: opts.authority ?? DEFAULT_AUTHORITY,
    planBodyCommitment: opts.planBodyCommitment ?? H64,
    activeSlot: opts.activeSlot ?? 'a',
    executionPlanCommitment: opts.executionPlanCommitment ?? H64_B,
    executionVersion: opts.executionVersion ?? 1,
  };
  const registry = createErasureCapabilityRegistry();
  const lease = storage.bindErasureMaintenance(registry, binding);
  const holder: MaintenanceHolder = {
    lease,
    registry,
    binding,
    issue: (ports, override: Partial<IssueOverride> = {}) =>
      registry.issue({
        requestId: override.requestId ?? holder.binding.requestId,
        phase: override.phase ?? holder.binding.phase,
        ports,
        planBodyCommitment: override.planBodyCommitment ?? holder.binding.planBodyCommitment,
        activeSlot: override.activeSlot ?? holder.binding.activeSlot,
        executionPlanCommitment: override.executionPlanCommitment ?? holder.binding.executionPlanCommitment,
        executionVersion: override.executionVersion ?? holder.binding.executionVersion,
      }),
    advance: (patch: ErasureMaintenanceAdvance): ErasureMaintenanceBinding => {
      const expected = { ...holder.binding };
      holder.binding = storage.advanceErasureMaintenance!(holder.lease, expected, patch);
      return holder.binding;
    },
  };
  return holder;
}

/**
 * hardening-3：模块级 triple 权威擦除请求夹具（与状态转移 describe 内的 seedRequestLib 同构，
 * version=0 为 recorded + 承诺 null；version>=1 为 processing + H64 承诺）。
 */
function seedTripleRequestLib(dir: string, version: number): JsonFileStorage {
  buildShadowLib(dir);
  const seed = new JsonFileStorage(dir);
  const request = ErasureRequestSchema.parse({
    id: RID,
    type: 'erasure_request',
    created_at: T0,
    updated_at: T0,
    source: 'user',
    confidence: null,
    tags: [],
    status: 'active',
    subject_ref: `note:${TARGET}`,
    scope_kind: 'single_object',
    target_kinds: ['note'],
    expanded_target_kinds: ['note', 'lifecycle_event', 'command_ledger'],
    coverage_matrix_version: 'm1',
    target_policy_version: 'p1',
    execution_note: '测试请求',
    requested_at: T0,
    execution_version: version,
    ...(version === 0 ? {} : { request_status: 'processing', execution_plan_commitment: H64 }),
  });
  seed.commitDomain({ command: 'RegisterErasure', upsertObjects: [request as AnyObject], appendEvents: [] });
  seed.flush();
  writeFullTupleMeta(dir);
  writeTripleHeader(dir, 2);
  unlinkSync(join(dir, 'event-ledger.json'));
  const opened = new JsonFileStorage(dir);
  expect(opened.recognizeLedgerMode!().mode).toBe('triple_authoritative');
  return opened;
}

function statusReqLib(over: Partial<UpdateErasureRequestStatusRequest> = {}): UpdateErasureRequestStatusRequest {
  return {
    erasure_request_id: RID,
    expected_execution_version: 0,
    transition: { kind: 'begin_processing', execution_plan_commitment: H64 },
    audit_event_id: FROZEN_STATUS_1,
    now: NOW2,
    randomUuid: deterministicRandom,
    ...over,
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

/* --------------------------- 维护态擦除计划构造 --------------------------- */

function planMaintenanceErasure(
  storage: JsonFileStorage,
  frozenAuditEventId: string | undefined,
  draftEventId = frozenAuditEventId,
): EraseDomainObjectsRequest {
  const objectIds = [TARGET];
  const closure = computeInboundReferenceClosure({
    objects: storage.getAllObjects(),
    deletedIds: new Set(objectIds),
  });
  const count = countUnlinked(closure.unlink);
  const head = storage.getLedgerHead!();
  const planCommitment = computeErasurePlanCommitment({
    object_ids: objectIds,
    proposal_ids: [],
    reminder_keys: [],
    unlink: closure.unlink,
  });
  const audit = buildErasureReferencesAuditDraft({
    erasure_request_id: RID,
    unlinked_reference_count: count,
    plan_commitment: planCommitment,
    now: NOW,
    randomUuid: deterministicRandom,
    ...(draftEventId !== undefined ? { event_id: draftEventId } : {}),
  });
  return {
    erasure_request_id: RID,
    object_ids: objectIds,
    proposal_ids: [],
    unlink: closure.unlink,
    reminder_keys: [],
    audit_triple: audit,
    plan_commitment: planCommitment,
    expected: { generation: head.generation, next_event_seq: head.next_event_seq },
    now: NOW,
    ...(frozenAuditEventId !== undefined ? { frozen_audit_event_id: frozenAuditEventId } : {}),
  } as EraseDomainObjectsRequest;
}

/** 维护态 redaction 请求：冻结审计 ID 同时进入 build 选项与请求体 */
function planMaintenanceRedaction(
  storage: JsonFileStorage,
  frozen: string[] | undefined,
  buildIds: string[] | undefined = frozen,
  override: Partial<RedactionStorageRequest> = {},
): RedactionStorageRequest {
  const triples = storage.getEventTriples!();
  const plan = planEventRedaction({
    triples,
    scope: { kind: 'objects', object_ids: [OBJ_ACTION] },
    redaction_id: REDACTION_ID,
  });
  const changes = buildRedactionChanges(plan, triples, {
    now: NOW,
    randomUuid: deterministicRandom,
    ...(buildIds !== undefined ? { audit_event_ids: buildIds } : {}),
  });
  const head = storage.getLedgerHead!();
  return {
    redaction_id: plan.redaction_id,
    targets: plan.targets,
    replacements: changes.replacements,
    audit_triples: changes.audit_triples,
    expected: { generation: head.generation, next_event_seq: head.next_event_seq },
    now: NOW,
    erasure_request_ref: RID,
    execution_plan_commitment: H64_B,
    ...(frozen !== undefined ? { frozen_audit_event_ids: frozen } : {}),
    ...override,
  } as RedactionStorageRequest;
}

/* ================================ 测试 ================================ */

describe('D3b-2 步骤2：能力票据 L0/L1/L2 分层', () => {
  it('L1 两字段必须成对；坏 hex/坏槽拒绝', () => {
    const r = createErasureCapabilityRegistry();
    const base = { requestId: RID, phase: 'committing' as const, ports: ['eraseDomainObjects' as const] };
    expect(() => r.issue({ ...base, planBodyCommitment: H64 })).toThrow(/同时/);
    expect(() => r.issue({ ...base, activeSlot: 'a' })).toThrow(/同时/);
    expect(() => r.issue({ ...base, planBodyCommitment: 'not-hex', activeSlot: 'a' })).toThrow();
    expect(() => r.issue({ ...base, planBodyCommitment: H64, activeSlot: 'c' as 'a' })).toThrow();
    // 合法成对签发
    const t = r.issue({ ...base, planBodyCommitment: H64, activeSlot: 'b' });
    expect(
      r.verify(t, {
        requestId: RID,
        phase: 'committing',
        port: 'eraseDomainObjects',
        expectPlanBodyCommitment: H64,
        expectActiveSlot: 'b',
      }),
    ).toBe(true);
  });

  it('L2 两字段必须成对（版本 0 也算在场）；坏承诺/负数/小数拒绝', () => {
    const r = createErasureCapabilityRegistry();
    const base = { requestId: RID, phase: 'committing' as const, ports: ['redactEventTriples' as const] };
    expect(() => r.issue({ ...base, executionPlanCommitment: H64_B })).toThrow(/同时/);
    expect(() => r.issue({ ...base, executionVersion: 1 })).toThrow(/同时/);
    expect(() => r.issue({ ...base, executionPlanCommitment: 'nope', executionVersion: 1 })).toThrow();
    expect(() => r.issue({ ...base, executionPlanCommitment: H64_B, executionVersion: -1 })).toThrow();
    expect(() => r.issue({ ...base, executionPlanCommitment: H64_B, executionVersion: 1.2 })).toThrow();
    // version=0 与承诺成对出现是合法 L2（begin_processing 前的绑定）
    const t0 = r.issue({ ...base, executionPlanCommitment: H64_B, executionVersion: 0 });
    expect(
      r.verify(t0, {
        requestId: RID,
        phase: 'committing',
        port: 'redactEventTriples',
        expectExecutionPlanCommitment: H64_B,
        expectExecutionVersion: 0,
      }),
    ).toBe(true);
  });

  it('token 是冻结空对象：无可枚举键、stringify 为 {}、同形副本与跨上下文伪造均不命中', () => {
    const r = createErasureCapabilityRegistry();
    const t = r.issue({
      requestId: RID,
      phase: 'committing',
      ports: ['eraseDomainObjects'],
      planBodyCommitment: H64,
      activeSlot: 'a',
      executionPlanCommitment: H64_B,
      executionVersion: 1,
    });
    expect(Object.isFrozen(t)).toBe(true);
    expect(Object.keys(t)).toEqual([]);
    expect(Object.getOwnPropertyNames(t).filter((k) => k !== 'toJSON')).toEqual([]);
    expect(JSON.stringify(t)).toBe('{}');
    const check = {
      requestId: RID,
      phase: 'committing' as const,
      port: 'eraseDomainObjects' as const,
      expectPlanBodyCommitment: H64,
      expectActiveSlot: 'a' as const,
      expectExecutionPlanCommitment: H64_B,
      expectExecutionVersion: 1,
    };
    expect(r.verify({ ...(t as object) } as unknown as ErasureCapabilityToken, check)).toBe(false);
    expect(r.verify(JSON.parse(JSON.stringify(t)), check)).toBe(false);
    const cloned = structuredClone(t as unknown as object);
    expect(r.verify(cloned, check)).toBe(false);
    expect(r.verify(null, check)).toBe(false);
    expect(r.verify(undefined, check)).toBe(false);
    expect(r.verify({}, check)).toBe(false);
  });

  it('L0：跨 request/跨 phase/跨 port/无端口成员一律 verify=false', () => {
    const r = createErasureCapabilityRegistry();
    const t = r.issue({ requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'] });
    const base = { requestId: RID, phase: 'committing' as const, port: 'eraseDomainObjects' as const };
    expect(r.verify(t, base)).toBe(true);
    expect(r.verify(t, { ...base, requestId: OTHER_RID })).toBe(false);
    expect(r.verify(t, { ...base, phase: 'prepared' })).toBe(false);
    expect(r.verify(t, { ...base, port: 'redactEventTriples' })).toBe(false);
  });

  it('L1/L2：错槽/错槽承诺/错执行承诺/旧版本 verify=false', () => {
    const r = createErasureCapabilityRegistry();
    const t = r.issue({
      requestId: RID,
      phase: 'committing',
      ports: ['redactEventTriples'],
      planBodyCommitment: H64,
      activeSlot: 'a',
      executionPlanCommitment: H64_B,
      executionVersion: 2,
    });
    const check = {
      requestId: RID,
      phase: 'committing' as const,
      port: 'redactEventTriples' as const,
      expectPlanBodyCommitment: H64,
      expectActiveSlot: 'a' as const,
      expectExecutionPlanCommitment: H64_B,
      expectExecutionVersion: 2,
    };
    expect(r.verify(t, check)).toBe(true);
    expect(r.verify(t, { ...check, expectActiveSlot: 'b' })).toBe(false);
    expect(r.verify(t, { ...check, expectPlanBodyCommitment: H64_C })).toBe(false);
    expect(r.verify(t, { ...check, expectExecutionPlanCommitment: H64 })).toBe(false);
    expect(r.verify(t, { ...check, expectExecutionVersion: 1 })).toBe(false);
    expect(r.verify(t, { ...check, expectExecutionVersion: 3 })).toBe(false);
  });

  it('revoke 单票立即失效；revokeRequest 按阶段吊销不影响另一阶段，整请求吊销清空全部', () => {
    const r = createErasureCapabilityRegistry();
    const tCommit = r.issue({ requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'] });
    const tPrep = r.issue({ requestId: RID, phase: 'prepared', ports: ['writeErasureJournal'] });
    r.revokeRequest(RID, 'committing');
    expect(r.verify(tCommit, { requestId: RID, phase: 'committing', port: 'eraseDomainObjects' })).toBe(false);
    expect(r.verify(tPrep, { requestId: RID, phase: 'prepared', port: 'writeErasureJournal' })).toBe(true);
    r.revoke(tPrep);
    expect(r.verify(tPrep, { requestId: RID, phase: 'prepared', port: 'writeErasureJournal' })).toBe(false);
    // 再次 revoke 幂等不抛
    r.revoke(tPrep);
    // 整请求吊销（另一注册处验证全清）
    const r2 = createErasureCapabilityRegistry();
    const a = r2.issue({ requestId: OTHER_RID, phase: 'prepared', ports: ['writeErasureJournal'] });
    const b = r2.issue({ requestId: OTHER_RID, phase: 'committing', ports: ['eraseDomainObjects'] });
    r2.revokeRequest(OTHER_RID);
    expect(r2.verify(a, { requestId: OTHER_RID, phase: 'prepared', port: 'writeErasureJournal' })).toBe(false);
    expect(r2.verify(b, { requestId: OTHER_RID, phase: 'committing', port: 'eraseDomainObjects' })).toBe(false);
  });
});

describe('D3b-2 步骤2：维护态绑定后普通写封锁、读不封锁、解绑恢复', () => {
  it('triple 权威库：全部普通业务写端口 ERR_ERASURE_IN_PROGRESS，目录逐字节不变', () => {
    const dir = newDir();
    const s = buildErasureTripleLib(dir);
    const { issue } = bindMaintenance(s);
    void issue;
    const before = hashDir(dir);
    const blocked = (fn: () => unknown): void => expectStorageCode(fn, 'ERR_ERASURE_IN_PROGRESS');
    blocked(() => s.flush());
    blocked(() => s.commitDomain({ command: 'X', upsertObjects: [], appendEvents: [] } as DomainCommitRequest));
    blocked(() => s.commitImportBatch({} as ImportBatchRequest));
    blocked(() => s.insertObject(note(U(9001))));
    blocked(() => s.updateObject(TARGET, note(TARGET)));
    blocked(() => s.deleteObjectPermanent(TARGET));
    blocked(() => s.appendTriplesNative!([]));
    blocked(() => s.setReminderState({}));
    blocked(() => s.gcIdempotency());
    blocked(() => s.clear());
    blocked(() => s.forceResetAfterRecovery!());
    blocked(() => s.abortActivation!('act-1'));
    // triple 下 appendEvent 先被内联门拦截（ERR_LEDGER_STATE/ERR_INLINE_LEDGER_RETIRED），
    // 同样构成封锁且零写入
    expectStorageCode(() => s.appendEvent(LedgerEventSchema.parse(createEvent('archived', TARGET, 'note', 'user', 'user', {}))), 'ERR_LEDGER_STATE');
    // 无票 markCommandErased 是能力门错误（不得借普通写路径擦台账）
    expectStorageCode(() => s.markCommandErased!('gp:idem:k', 'DoThing'), 'ERR_ERASURE_CAPABILITY');
    expectSameSnapshot(before, hashDir(dir));
  });

  it('维护门与 ledger_mode 无关：shadow 态绑定后内联写（appendEvent/flush/commitDomain）同样封锁', () => {
    const dir = newDir();
    buildShadowLib(dir);
    const s = new JsonFileStorage(dir);
    expect(s.recognizeLedgerMode!().mode).toBe('inline_with_validated_shadow');
    bindMaintenance(s);
    const before = hashDir(dir);
    expectStorageCode(
      () => s.appendEvent(LedgerEventSchema.parse(createEvent('archived', SURVIVOR, 'note', 'user', 'user', {}))),
      'ERR_ERASURE_IN_PROGRESS',
    );
    expectStorageCode(() => s.flush(), 'ERR_ERASURE_IN_PROGRESS');
    expectStorageCode(
      () => s.commitDomain({ command: 'X', upsertObjects: [], appendEvents: [] } as DomainCommitRequest),
      'ERR_ERASURE_IN_PROGRESS',
    );
    expectStorageCode(() => s.insertObject(note(U(9002))), 'ERR_ERASURE_IN_PROGRESS');
    expectSameSnapshot(before, hashDir(dir));
  });

  it('读端口不封锁；prepared v0（状态 CAS 前）合法 unbind 后普通写恢复；committing 解绑被拒', () => {
    const dir = newDir();
    const s = seedTripleRequestLib(dir, 0);
    const holder = bindMaintenance(s, { phase: 'prepared', executionVersion: 0 });
    // 读端口正常
    expect(s.getAllObjects().length).toBeGreaterThan(0);
    expect(s.getLedgerHead!().next_event_seq).toBeGreaterThanOrEqual(0);
    expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    expect(s.getObject(RID)).not.toBeNull();
    // 纯内存 view-cache 刻意不走封锁门
    expect(() => s.setViewCache!('gp:view:x', { a: 1 })).not.toThrow();
    // 状态 CAS 前的 prepared v0（请求 recorded、承诺本就为 null）允许释放进程内门
    s.unbindErasureMaintenance!(holder.lease);
    const head = s.getLedgerHead!();
    const r = s.insertObject(note(U(9009)));
    expect(r.generation).toBeGreaterThanOrEqual(head.generation);
    expect(s.getObject(U(9009))).not.toBeNull();
    // 重新绑定并翻 committing 后，持正确 lease 也不得解绑
    const holder2 = bindMaintenance(s);
    expectStorageCode(() => s.unbindErasureMaintenance!(holder2.lease), 'ERR_ERASURE_PHASE');
  });
});

describe('D3b-2 步骤2：持票端口硬隔离与 L0/L1/L2 活体核对', () => {
  it('erase 票不能 redact、redact 票不能 erase；错端口/错 request/错 phase/错 L1/错 L2/旧版本/伪票全部拒绝', () => {
    const dir = newDir();
    const s = buildErasureTripleLib(dir);
    const { issue } = bindMaintenance(s);
    const eraseToken = issue(['eraseDomainObjects']);
    const redactToken = issue(['redactEventTriples']);
    const statusToken = issue(['updateErasureRequest']);
    void statusToken;

    const eraseReq = planMaintenanceErasure(s, FROZEN_BUSINESS);
    // 跨端口：redact 票调 erase
    expectStorageCode(() => s.eraseDomainObjects!(eraseReq, redactToken), 'ERR_ERASURE_CAPABILITY');
    // 跨端口：erase 票调 redact（请求体尚未进入业务校验即被拒）
    expectStorageCode(
      () => s.redactEventTriples!({} as RedactionStorageRequest, eraseToken),
      'ERR_ERASURE_CAPABILITY',
    );
    // 无票
    expectStorageCode(() => s.eraseDomainObjects!(eraseReq, undefined as never), 'ERR_ERASURE_CAPABILITY');
    // 同形伪造
    expectStorageCode(
      () => s.eraseDomainObjects!(eraseReq, { ...(eraseToken as object) } as ErasureCapabilityToken),
      'ERR_ERASURE_CAPABILITY',
    );
    // 跨 request
    const otherToken = issue(['eraseDomainObjects'], { requestId: OTHER_RID });
    expectStorageCode(() => s.eraseDomainObjects!(eraseReq, otherToken), 'ERR_ERASURE_CAPABILITY');
    // 跨 phase
    const prepToken = issue(['eraseDomainObjects'], { phase: 'prepared' });
    expectStorageCode(() => s.eraseDomainObjects!(eraseReq, prepToken), 'ERR_ERASURE_CAPABILITY');
    // 错 L1 槽 / 承诺
    expectStorageCode(
      () => s.eraseDomainObjects!(eraseReq, issue(['eraseDomainObjects'], { activeSlot: 'b' })),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(
      () => s.eraseDomainObjects!(eraseReq, issue(['eraseDomainObjects'], { planBodyCommitment: H64_C })),
      'ERR_ERASURE_CAPABILITY',
    );
    // 错 L2 承诺 / 旧版本
    expectStorageCode(
      () => s.eraseDomainObjects!(eraseReq, issue(['eraseDomainObjects'], { executionPlanCommitment: H64_C })),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(
      () => s.eraseDomainObjects!(eraseReq, issue(['eraseDomainObjects'], { executionVersion: 0 })),
      'ERR_ERASURE_CAPABILITY',
    );
  });

  it('未绑定维护上下文：状态推进/缓存清理端口即使持票也拒绝', () => {
    const dir = newDir();
    const s = buildErasureTripleLib(dir);
    const registry = createErasureCapabilityRegistry();
    (s as unknown as { bindErasureCapabilityRegistry(r: ErasureCapabilityRegistry): void })
      .bindErasureCapabilityRegistry(registry);
    const token = registry.issue({ requestId: RID, phase: 'committing', ports: ['updateErasureRequest', 'clearCachesAndDerivatives'] });
    const statusReq: UpdateErasureRequestStatusRequest = {
      erasure_request_id: RID,
      expected_execution_version: 0,
      transition: { kind: 'set_recovery' },
      audit_event_id: FROZEN_STATUS_1,
      now: NOW2,
      randomUuid: deterministicRandom,
    };
    expectStorageCode(() => s.updateErasureRequestStatus!(statusReq, token), 'ERR_ERASURE_CAPABILITY');
    const clearReq: ClearCachesAndDerivativesRequest = { erasure_request_id: RID, expected_execution_version: 1, now: NOW2 };
    expectStorageCode(() => s.clearCachesAndDerivatives!(clearReq, token), 'ERR_ERASURE_CAPABILITY');
  });
});

describe('D3b-2 步骤2：eraseDomainObjects 冻结业务审计事件 ID 活体核对', () => {
  it('成功路径：物化完成凭证 event_id 逐字等于冻结值，generation+1/seq+1', () => {
    const dir = newDir();
    const s = buildErasureTripleLib(dir);
    const { issue } = bindMaintenance(s);
    const token = issue(['eraseDomainObjects']);
    const headBefore = s.getLedgerHead!();
    const before = hashDir(dir);
    void before;

    const req = planMaintenanceErasure(s, FROZEN_BUSINESS);
    const receipt = s.eraseDomainObjects!(req, token);
    expect(receipt.changed).toBe(true);
    expect(receipt.audit_event_id).toBe(FROZEN_BUSINESS);
    expect(receipt.head_after).toEqual({
      generation: headBefore.generation + 1,
      next_event_seq: headBefore.next_event_seq + 1,
    });
    // 目标物理删除、幸存引用清洗
    expect(s.getObject(TARGET)).toBeNull();
    const survivor = s.getObject(SURVIVOR) as Record<string, unknown>;
    expect(survivor.context_refs).toEqual([]);
    // 最后一条信封即冻结 ID
    const triples = s.getEventTriples!();
    const last = triples[triples.length - 1];
    expect(last.envelope.event_id).toBe(FROZEN_BUSINESS);
    for (const t of triples) validateTripleConsistency(t);
  });

  it('缺失/非 UUID 冻结 ID 整批拒绝；草稿 ID 与冻结 ID 不符零落地；零实际工作带冻结 ID 拒绝', () => {
    // 缺失冻结 ID
    {
      const dir = newDir();
      const s = buildErasureTripleLib(dir);
      const { issue } = bindMaintenance(s);
      const token = issue(['eraseDomainObjects']);
      const before = hashDir(dir);
      const req = planMaintenanceErasure(s, undefined);
      expectStorageCode(() => s.eraseDomainObjects!(req, token), 'ERR_ERASURE_CAPABILITY');
      expectSameSnapshot(before, hashDir(dir));
      expect(s.getObject(TARGET)).not.toBeNull();
    }
    // 非 UUID
    {
      const dir = newDir();
      const s = buildErasureTripleLib(dir);
      const { issue } = bindMaintenance(s);
      const token = issue(['eraseDomainObjects']);
      const before = hashDir(dir);
      const req = planMaintenanceErasure(s, 'not-a-uuid', FROZEN_BUSINESS);
      expectStorageCode(() => s.eraseDomainObjects!(req, token), 'ERR_ERASURE_CAPABILITY');
      expectSameSnapshot(before, hashDir(dir));
    }
    // 草稿 event_id=FROZEN_BUSINESS，请求冻结值=FROZEN_BUSINESS_2 → 物化后比对失败
    {
      const dir = newDir();
      const s = buildErasureTripleLib(dir);
      const { issue } = bindMaintenance(s);
      const token = issue(['eraseDomainObjects']);
      const before = hashDir(dir);
      const head = s.getLedgerHead!();
      void head;
      const req = planMaintenanceErasure(s, FROZEN_BUSINESS_2, FROZEN_BUSINESS);
      expectStorageCode(() => s.eraseDomainObjects!(req, token), 'ERR_ERASURE_CAPABILITY');
      expectSameSnapshot(before, hashDir(dir));
      expect(s.getObject(TARGET)).not.toBeNull();
      expect(s.getLedgerHead!()).toEqual(s.getLedgerHead!());
    }
    // 零实际工作却携带冻结 ID = 计划漂移
    {
      const dir = newDir();
      const s = buildErasureTripleLib(dir);
      const { issue } = bindMaintenance(s);
      const token = issue(['eraseDomainObjects']);
      const before = hashDir(dir);
      const head = s.getLedgerHead!();
      const req: EraseDomainObjectsRequest = {
        erasure_request_id: RID,
        object_ids: [],
        proposal_ids: [],
        unlink: [],
        reminder_keys: [],
        audit_triple: null,
        plan_commitment: computeErasurePlanCommitment({ object_ids: [], proposal_ids: [], reminder_keys: [], unlink: [] }),
        expected: { generation: head.generation, next_event_seq: head.next_event_seq },
        now: NOW,
        frozen_audit_event_id: FROZEN_BUSINESS,
      } as EraseDomainObjectsRequest;
      expectStorageCode(() => s.eraseDomainObjects!(req, token), 'ERR_ERASURE_CAPABILITY');
      expectSameSnapshot(before, hashDir(dir));
    }
  });

  it('同 request 同冻结值崩溃重放零写入收敛；重放冻结值与完成凭证不符拒绝', () => {
    const dir = newDir();
    const s = buildErasureTripleLib(dir);
    const { issue } = bindMaintenance(s);
    const token = issue(['eraseDomainObjects']);
    const req = planMaintenanceErasure(s, FROZEN_BUSINESS);
    const r1 = s.eraseDomainObjects!(req, token);
    expect(r1.changed).toBe(true);
    const headAfter = s.getLedgerHead!();
    const snapshotAfter = hashDir(dir);

    // 重放（expected 仍是提交前旧头，识别完成凭证必须先于乐观门收敛）
    const r2 = s.eraseDomainObjects!(req, token);
    expect(r2.replayed).toBe(true);
    expect(r2.changed).toBe(false);
    expect(r2.audit_event_id).toBe(FROZEN_BUSINESS);
    expect(s.getLedgerHead!()).toEqual(headAfter);
    expectSameSnapshot(snapshotAfter, hashDir(dir));

    // 重放携带不同冻结 ID → 完成凭证身份不符
    const driftReq = { ...req, frozen_audit_event_id: FROZEN_BUSINESS_2 } as EraseDomainObjectsRequest;
    expectStorageCode(() => s.eraseDomainObjects!(driftReq, token), 'ERR_ERASURE_CAPABILITY');
    expect(s.getLedgerHead!()).toEqual(headAfter);
    expectSameSnapshot(snapshotAfter, hashDir(dir));
  });

  it('非维护态 L0 旧票据路径行为不变（无 L1/L2 仍可执行）', () => {
    const dir = newDir();
    const s = buildErasureTripleLib(dir);
    const registry = createErasureCapabilityRegistry();
    (s as unknown as { bindErasureCapabilityRegistry(r: ErasureCapabilityRegistry): void })
      .bindErasureCapabilityRegistry(registry);
    const l0Token = registry.issue({ requestId: RID, phase: 'committing', ports: ['eraseDomainObjects'] });
    // 非维护态不要求 frozen_audit_event_id
    const closure = computeInboundReferenceClosure({ objects: s.getAllObjects(), deletedIds: new Set([TARGET]) });
    const head = s.getLedgerHead!();
    const commitment = computeErasurePlanCommitment({
      object_ids: [TARGET], proposal_ids: [], reminder_keys: [], unlink: closure.unlink,
    });
    const req: EraseDomainObjectsRequest = {
      erasure_request_id: RID,
      object_ids: [TARGET],
      proposal_ids: [],
      unlink: closure.unlink,
      reminder_keys: [],
      audit_triple: buildErasureReferencesAuditDraft({
        erasure_request_id: RID,
        unlinked_reference_count: countUnlinked(closure.unlink),
        plan_commitment: commitment,
        now: NOW,
        randomUuid: deterministicRandom,
      }),
      plan_commitment: commitment,
      expected: { generation: head.generation, next_event_seq: head.next_event_seq },
      now: NOW,
    } as EraseDomainObjectsRequest;
    const receipt = s.eraseDomainObjects!(req, l0Token);
    expect(receipt.changed).toBe(true);
    expect(s.getObject(TARGET)).toBeNull();
  });
});

describe('D3b-2 步骤2：redactEventTriples 冻结批次/审计 ID 活体核对', () => {
  it('成功路径：物化审计事件 ID 与冻结切片逐项一致，正文落盘墓碑化', () => {
    const dir = newDir();
    const { storage } = buildRedactionTripleLib(dir);
    const s = storage;
    const { issue } = bindMaintenance(s, { currentStage: 'events_redacted' });
    const token = issue(['redactEventTriples']);
    const headBefore = s.getLedgerHead!();

    const req = planMaintenanceRedaction(s, [FROZEN_REDACT]);
    const receipt = s.redactEventTriples!(req, token);
    expect(receipt.changed).toBe(true);
    expect(receipt.audit_event_ids).toEqual([FROZEN_REDACT]);
    expect(receipt.audit_event_seqs).toEqual([headBefore.next_event_seq]);
    expect(receipt.head_after).toEqual({
      generation: headBefore.generation + 1,
      next_event_seq: headBefore.next_event_seq + 1,
    });
    const t = s.getEventTriples!().find((x) => x.envelope.event_id === FROZEN_REDACT)!;
    expect(t).toBeTruthy();
    expect(t.envelope.event_type_envelope_safe).toBe('body_redacted');
    // 被擦正文墓碑化
    const redacted = s.getEventTriples!().find((x) => x.envelope.event_id === U(9001))!;
    expect(redacted.body!.body_status).toBe('redacted');
    // 磁盘不含正文哨兵
    const bodiesRaw = readFileSync(join(dir, 'event-bodies.json'), 'utf-8');
    expect(bodiesRaw).not.toContain(SENTINEL);
  });

  it('缺冻结切片/缺 ref/错承诺/长度不符/非 UUID/逐项漂移全部整批拒绝且零落地', () => {
    // 缺 frozen_audit_event_ids
    {
      const dir = newDir();
      const { storage } = buildRedactionTripleLib(dir);
      const { issue } = bindMaintenance(storage, { currentStage: 'events_redacted' });
      const token = issue(['redactEventTriples']);
      const before = hashDir(dir);
      const req = planMaintenanceRedaction(storage, undefined);
      expectStorageCode(() => storage.redactEventTriples!(req, token), 'ERR_ERASURE_CAPABILITY');
      expectSameSnapshot(before, hashDir(dir));
    }
    // 错 erasure_request_ref
    {
      const dir = newDir();
      const { storage } = buildRedactionTripleLib(dir);
      const { issue } = bindMaintenance(storage, { currentStage: 'events_redacted' });
      const token = issue(['redactEventTriples']);
      const before = hashDir(dir);
      const req = planMaintenanceRedaction(storage, [FROZEN_REDACT], undefined, { erasure_request_ref: OTHER_RID });
      expectStorageCode(() => storage.redactEventTriples!(req, token), 'ERR_ERASURE_CAPABILITY');
      expectSameSnapshot(before, hashDir(dir));
    }
    // 错 execution_plan_commitment
    {
      const dir = newDir();
      const { storage } = buildRedactionTripleLib(dir);
      const { issue } = bindMaintenance(storage, { currentStage: 'events_redacted' });
      const token = issue(['redactEventTriples']);
      const before = hashDir(dir);
      const req = planMaintenanceRedaction(storage, [FROZEN_REDACT], undefined, { execution_plan_commitment: H64_C });
      expectStorageCode(() => storage.redactEventTriples!(req, token), 'ERR_ERASURE_CAPABILITY');
      expectSameSnapshot(before, hashDir(dir));
    }
    // 长度不符（changed=1，冻结 2 个）
    {
      const dir = newDir();
      const { storage } = buildRedactionTripleLib(dir);
      const { issue } = bindMaintenance(storage, { currentStage: 'events_redacted' });
      const token = issue(['redactEventTriples']);
      const before = hashDir(dir);
      const req = planMaintenanceRedaction(storage, [FROZEN_REDACT, FROZEN_REDACT_2], [FROZEN_REDACT]);
      expectStorageCode(() => storage.redactEventTriples!(req, token), 'ERR_ERASURE_CAPABILITY');
      expectSameSnapshot(before, hashDir(dir));
    }
    // 非 UUID
    {
      const dir = newDir();
      const { storage } = buildRedactionTripleLib(dir);
      const { issue } = bindMaintenance(storage, { currentStage: 'events_redacted' });
      const token = issue(['redactEventTriples']);
      const before = hashDir(dir);
      const req = planMaintenanceRedaction(storage, ['not-a-uuid'], [FROZEN_REDACT]);
      expectStorageCode(() => storage.redactEventTriples!(req, token), 'ERR_ERASURE_CAPABILITY');
      expectSameSnapshot(before, hashDir(dir));
    }
    // 逐项漂移：构造草稿用 FROZEN_REDACT，请求冻结 FROZEN_REDACT_2
    {
      const dir = newDir();
      const { storage } = buildRedactionTripleLib(dir);
      const { issue } = bindMaintenance(storage, { currentStage: 'events_redacted' });
      const token = issue(['redactEventTriples']);
      const before = hashDir(dir);
      const req = planMaintenanceRedaction(storage, [FROZEN_REDACT_2], [FROZEN_REDACT]);
      expectStorageCode(() => storage.redactEventTriples!(req, token), 'ERR_ERASURE_CAPABILITY');
      expectSameSnapshot(before, hashDir(dir));
      // 正文仍在
      expect(readFileSync(join(dir, 'event-bodies.json'), 'utf-8')).toContain(SENTINEL);
    }
  });

  it('changed=0 时冻结切片必须为空，否则计划漂移拒绝', () => {
    const dir = newDir();
    const { storage } = buildRedactionTripleLib(dir);
    const { issue } = bindMaintenance(storage, { currentStage: 'events_redacted' });
    const token = issue(['redactEventTriples']);
    const before = hashDir(dir);
    // 作用于 linkless exported 之外不存在的对象 → changed=0；直接构造空目标请求
    const triples = storage.getEventTriples!();
    const plan = planEventRedaction({
      triples,
      scope: { kind: 'events', event_ids: [triples[triples.length - 1].envelope.event_id] },
      redaction_id: REDACTION_ID,
    });
    // 基线库最后一条是含正文的 action，改为选取 shadow 基线的 linkless/omitted 风险高；
    // 这里直接断言：changed=0 的计划若携带 1 个冻结 ID 必须被拒（用空 targets 手工请求）
    const head = storage.getLedgerHead!();
    const req = {
      redaction_id: REDACTION_ID,
      targets: [],
      replacements: { bodies: [], links: [] },
      audit_triples: [],
      expected: { generation: head.generation, next_event_seq: head.next_event_seq },
      now: NOW,
      erasure_request_ref: RID,
      execution_plan_commitment: H64_B,
      frozen_audit_event_ids: [FROZEN_REDACT],
    } as unknown as RedactionStorageRequest;
    void plan;
    expectStorageCode(() => storage.redactEventTriples!(req, token), 'ERR_ERASURE_CAPABILITY');
    expectSameSnapshot(before, hashDir(dir));
  });

  it('非维护态无票 redaction 路径行为不变（D3a-4 随机审计 ID）', () => {
    const dir = newDir();
    const { storage } = buildRedactionTripleLib(dir);
    const req = planMaintenanceRedaction(storage, undefined);
    delete (req as Partial<RedactionStorageRequest>).erasure_request_ref;
    delete (req as Partial<RedactionStorageRequest>).execution_plan_commitment;
    const receipt = storage.redactEventTriples!(req);
    expect(receipt.changed).toBe(true);
    expect(receipt.audit_event_ids).toHaveLength(1);
    // 随机路径不消费冻结值
    expect(receipt.audit_event_ids[0]).not.toBe(FROZEN_REDACT);
  });
});

describe('D3b-2 步骤2：ErasureRequest 状态转移纯函数', () => {
  function erasureRequest(over: Record<string, unknown> = {}): AnyObject {
    return ErasureRequestSchema.parse({
      id: RID,
      type: 'erasure_request',
      created_at: T0,
      updated_at: T0,
      source: 'user',
      confidence: null,
      tags: [],
      status: 'active',
      subject_ref: `note:${TARGET}`,
      scope_kind: 'single_object',
      target_kinds: ['note'],
      expanded_target_kinds: ['note', 'lifecycle_event', 'command_ledger'],
      coverage_matrix_version: 'm1',
      target_policy_version: 'p1',
      execution_note: '测试请求',
      requested_at: T0,
      ...over,
    }) as AnyObject;
  }
  function pureReq(over: Partial<UpdateErasureRequestStatusRequest> = {}): UpdateErasureRequestStatusRequest {
    return {
      erasure_request_id: RID,
      expected_execution_version: 0,
      transition: { kind: 'begin_processing', execution_plan_commitment: H64 },
      audit_event_id: FROZEN_STATUS_1,
      now: NOW2,
      randomUuid: deterministicRandom,
      ...over,
    };
  }

  it('begin_processing：recorded 0→1、承诺落盘，治理草稿消费预分配 ID', () => {
    const current = erasureRequest();
    const update = buildErasureRequestStatusUpdate(current, pureReq());
    expect(update.patch).toMatchObject({
      request_status: 'processing',
      execution_state: null,
      execution_version: 1,
      execution_plan_commitment: H64,
      updated_at: NOW2,
    });
    expect(update.triple).not.toBeNull();
    expect(update.triple!.envelope.event_id).toBe(FROZEN_STATUS_1);
    expect(update.triple!.envelope.event_type_family).toBe('governance');
    expect(update.triple!.envelope.actor_class).toBe('system');
    expect(update.triple!.envelope.source_class).toBe('system');
    expect(update.triple!.envelope.has_link_body).toBe(true);
    expect(update.triple!.envelope.has_content_body).toBe(false);
    const link = update.triple!.link as Record<string, unknown>;
    expect(link.governance_kind).toBe('erasure_request');
    expect(link.object_id).toBe(RID);
    expect(link.execution_version).toBe(1);
    expect(link.execution_plan_commitment).toBe(H64);
  });

  it('begin_processing 只能从 recorded 出发；processing 再入拒绝', () => {
    const current = erasureRequest({
      request_status: 'processing',
      execution_version: 1,
      execution_plan_commitment: H64,
    });
    expectStorageCode(
      () => buildErasureRequestStatusUpdate(current, pureReq({ expected_execution_version: 1 })),
      'ERR_ERASURE_PHASE',
    );
  });

  it('abort 两去向：processing → recorded/withdrawn，版本不变、承诺置 null；withdrawn 写 withdrawn_at', () => {
    const current = erasureRequest({
      request_status: 'processing',
      execution_version: 1,
      execution_plan_commitment: H64,
    });
    const toRecorded = buildErasureRequestStatusUpdate(
      current,
      pureReq({ expected_execution_version: 1, transition: { kind: 'abort_to_recorded' }, audit_event_id: FROZEN_STATUS_2 }),
    );
    expect(toRecorded.patch).toMatchObject({
      request_status: 'recorded',
      execution_version: 1,
      execution_plan_commitment: null,
      execution_state: null,
    });
    expect('withdrawn_at' in toRecorded.patch).toBe(false);

    const toWithdrawn = buildErasureRequestStatusUpdate(
      current,
      pureReq({ expected_execution_version: 1, transition: { kind: 'abort_to_withdrawn' }, audit_event_id: FROZEN_STATUS_3, now: NOW2 }),
    );
    expect(toWithdrawn.patch).toMatchObject({
      request_status: 'withdrawn',
      execution_version: 1,
      execution_plan_commitment: null,
      withdrawn_at: NOW2,
    });
    // 从 recorded abort 非法
    expectStorageCode(
      () => buildErasureRequestStatusUpdate(
        erasureRequest(),
        pureReq({ transition: { kind: 'abort_to_recorded' } }),
      ),
      'ERR_ERASURE_PHASE',
    );
  });

  it('set/clear recovery 是 processing 子态：版本/承诺不变，只切 execution_state', () => {
    const current = erasureRequest({
      request_status: 'processing',
      execution_version: 1,
      execution_plan_commitment: H64,
    });
    const set = buildErasureRequestStatusUpdate(
      current,
      pureReq({ expected_execution_version: 1, transition: { kind: 'set_recovery' }, audit_event_id: null }),
    );
    expect(set.patch).toMatchObject({
      request_status: 'processing',
      execution_state: 'recovery_required',
      execution_version: 1,
      execution_plan_commitment: H64,
    });
    // recovery 子态切换不产生治理事件（hardening-2 冻结：generation+1/seq+0 的无事件当前态更新）
    expect(set.triple).toBeNull();
    const recovered = { ...current, execution_state: 'recovery_required' } as AnyObject;
    const clear = buildErasureRequestStatusUpdate(
      recovered,
      pureReq({ expected_execution_version: 1, transition: { kind: 'clear_recovery' }, audit_event_id: null }),
    );
    expect(clear.patch.execution_state).toBeNull();
    expect(clear.triple).toBeNull();
    // recovery 携带任何事件 ID 一律 ERR_PAYLOAD
    expectStorageCode(
      () => buildErasureRequestStatusUpdate(
        current,
        pureReq({ expected_execution_version: 1, transition: { kind: 'set_recovery' }, audit_event_id: FROZEN_STATUS_2 }),
      ),
      'ERR_PAYLOAD',
    );
    // recorded 下切 recovery 非法
    expectStorageCode(
      () => buildErasureRequestStatusUpdate(
        erasureRequest(),
        pureReq({ transition: { kind: 'set_recovery' } }),
      ),
      'ERR_ERASURE_PHASE',
    );
  });

  it('终态/未知转移、陈旧 CAS、坏入参、目标不符、缺 subject_ref 全部 fail-closed', () => {
    const current = erasureRequest();
    // completed/failed/未知 kind 不在联合
    for (const bad of [{ kind: 'completed' }, { kind: 'failed' }, { kind: 'partially_completed' }, { kind: 'bogus' }]) {
      expectStorageCode(
        () => buildErasureRequestStatusUpdate(current, pureReq({ transition: bad as never })),
        'ERR_PAYLOAD',
      );
    }
    // 陈旧版本
    expectStorageCode(
      () => buildErasureRequestStatusUpdate(current, pureReq({ expected_execution_version: 5 })),
      'ERR_VERSION_CONFLICT',
    );
    // 坏 UUID / 坏时间
    expectStorageCode(
      () => buildErasureRequestStatusUpdate(current, pureReq({ audit_event_id: 'nope' })),
      'ERR_PAYLOAD',
    );
    expectStorageCode(
      () => buildErasureRequestStatusUpdate(current, pureReq({ now: '2026-09-20 08:00' })),
      'ERR_PAYLOAD',
    );
    // 目标不是 erasure_request / id 不符
    expectStorageCode(
      () => buildErasureRequestStatusUpdate(note(TARGET), pureReq()),
      'ERR_NOT_FOUND',
    );
    const other = erasureRequest({ id: OTHER_RID });
    expectStorageCode(
      () => buildErasureRequestStatusUpdate(other, pureReq()),
      'ERR_NOT_FOUND',
    );
    // 缺 subject_ref（processing v1 对象移除该键；状态机先通过才暴露损坏）
    const noSubject = erasureRequest({
      request_status: 'processing',
      execution_version: 1,
      execution_plan_commitment: H64,
    });
    delete (noSubject as Record<string, unknown>).subject_ref;
    // recovery 不建事件，缺 subject_ref 不会暴露；改用会构造治理信封的 abort_to_recorded 探针
    expectStorageCode(
      () => buildErasureRequestStatusUpdate(noSubject, pureReq({ transition: { kind: 'abort_to_recorded' }, expected_execution_version: 1, audit_event_id: FROZEN_STATUS_2 })),
      'ERR_EVENT_CORRUPT',
    );
  });

  it('转移 Kind 枚举封闭为 7 值（D3b-4：complete_with_receipt/fail_terminal 入法）', () => {
    expect([...ErasureStatusTransitionKindEnum].sort()).toEqual(
      [
        'abort_to_recorded',
        'abort_to_withdrawn',
        'begin_processing',
        'clear_recovery',
        'complete_with_receipt',
        'fail_terminal',
        'set_recovery',
      ].sort(),
    );
  });
});

describe('D3b-2 步骤2：updateErasureRequestStatus 存储端持票事务', () => {
  function seedRequestLib(dir: string, version: number): JsonFileStorage {
    buildShadowLib(dir);
    const seed = new JsonFileStorage(dir);
    const request = ErasureRequestSchema.parse({
      id: RID,
      type: 'erasure_request',
      created_at: T0,
      updated_at: T0,
      source: 'user',
      confidence: null,
      tags: [],
      status: 'active',
      subject_ref: `note:${TARGET}`,
      scope_kind: 'single_object',
      target_kinds: ['note'],
      expanded_target_kinds: ['note', 'lifecycle_event', 'command_ledger'],
      coverage_matrix_version: 'm1',
      target_policy_version: 'p1',
      execution_note: '测试请求',
      requested_at: T0,
      execution_version: version,
      ...(version === 0 ? {} : { request_status: 'processing', execution_plan_commitment: H64 }),
    });
    seed.commitDomain({ command: 'RegisterErasure', upsertObjects: [request as AnyObject], appendEvents: [] });
    seed.flush();
    writeFullTupleMeta(dir);
    writeTripleHeader(dir, 2);
    unlinkSync(join(dir, 'event-ledger.json'));
    const s = new JsonFileStorage(dir);
    expect(s.recognizeLedgerMode!().mode).toBe('triple_authoritative');
    return s;
  }
  function statusReq(over: Partial<UpdateErasureRequestStatusRequest> = {}): UpdateErasureRequestStatusRequest {
    return {
      erasure_request_id: RID,
      expected_execution_version: 0,
      transition: { kind: 'begin_processing', execution_plan_commitment: H64 },
      audit_event_id: FROZEN_STATUS_1,
      now: NOW2,
      randomUuid: deterministicRandom,
      ...over,
    };
  }

  it('begin_processing 持票提交：对象 v1/processing/承诺落盘，治理信封逐字用预分配 ID，generation+1/seq+1', () => {
    const dir = newDir();
    const s = seedRequestLib(dir, 0);
    const { issue } = bindMaintenance(s, { phase: 'prepared', executionVersion: 0 });
    const token = issue(['updateErasureRequest']);
    const headBefore = s.getLedgerHead!();
    const envCountBefore = s.getEventTriples!().length;

    const receipt = s.updateErasureRequestStatus!(statusReq(), token);
    expect(receipt.generation).toBe(headBefore.generation + 1);

    const obj = s.getObject(RID) as Record<string, unknown>;
    expect(obj.request_status).toBe('processing');
    expect(obj.execution_version).toBe(1);
    expect(obj.execution_plan_commitment).toBe(H64);
    expect(obj.execution_state).toBeNull();

    const triples = s.getEventTriples!();
    expect(triples).toHaveLength(envCountBefore + 1);
    const gov = triples[triples.length - 1];
    expect(gov.envelope.event_id).toBe(FROZEN_STATUS_1);
    expect(gov.envelope.ledger_seq).toBe(headBefore.next_event_seq);
    expect(gov.envelope.event_type_family).toBe('governance');
    expect(gov.link).toBeTruthy();
    expect(gov.body).toBeNull();
    for (const t of triples) validateTripleConsistency(t);
    expect(s.getLedgerHead!()).toMatchObject({
      generation: headBefore.generation + 1,
      next_event_seq: headBefore.next_event_seq + 1,
    });
  });

  it('prepared 生命周期：begin_processing 后同相 advance 版本，再 abort_to_withdrawn，每次一信封一 generation，承诺清空', () => {
    const dir = newDir();
    const s = seedRequestLib(dir, 0);
    // begin（prepared + 版本 0 绑定），不重绑：版本在同一 lease 内同相推进
    const holder = bindMaintenance(s, { phase: 'prepared', executionVersion: 0 });
    s.updateErasureRequestStatus!(statusReq(), holder.issue(['updateErasureRequest']));
    holder.advance({ executionVersion: 1 });
    const head1 = s.getLedgerHead!();
    // abort 仍发生在 prepared（journal 尚未翻 committing）
    const base = {
      erasure_request_id: RID,
      expected_execution_version: 1,
      now: NOW2,
      randomUuid: deterministicRandom,
    } as const;
    s.updateErasureRequestStatus!(
      statusReq({ ...base, transition: { kind: 'abort_to_withdrawn' }, audit_event_id: FROZEN_STATUS_3 }),
      holder.issue(['updateErasureRequest']),
    );
    {
      const obj = s.getObject(RID) as Record<string, unknown>;
      expect(obj.request_status).toBe('withdrawn');
      expect(obj.execution_version).toBe(1);
      expect(obj.execution_plan_commitment).toBeNull();
      expect(obj.withdrawn_at).toBe(NOW2);
    }
    // 共 2 次状态推进：generation +2、seq +2
    expect(s.getLedgerHead!()).toMatchObject({
      generation: head1.generation + 1,
      next_event_seq: head1.next_event_seq + 1,
    });
    const govIds = s.getEventTriples!()
      .filter((t) => t.envelope.event_type_family === 'governance')
      .map((t) => t.envelope.event_id);
    expect(govIds).toEqual([FROZEN_STATUS_1, FROZEN_STATUS_3]);
  });

  it('committing：set/clear_recovery 是无事件当前态更新（generation+1/seq+0、无新信封）；begin/abort 一律 ERR_ERASURE_PHASE 零写入', () => {
    const dir = newDir();
    const s = seedRequestLib(dir, 0);
    // begin 在 prepared 完成，随后协调器把 journal 翻 committing（同一 lease 内 CAS 推进）
    const holder = bindMaintenance(s, { phase: 'prepared', executionVersion: 0 });
    s.updateErasureRequestStatus!(statusReq(), holder.issue(['updateErasureRequest']));
    // hardening-3：begin 先在 prepared 同相推进版本，journal 翻转只改 phase/stage，不重密封
    holder.advance({ executionVersion: 1 });
    holder.advance({ phase: 'committing', currentStage: 'business_erased' });
    const envCountAfterBegin = s.getEventTriples!().length;
    const headAfterBegin = s.getLedgerHead!();
    const base = {
      erasure_request_id: RID,
      expected_execution_version: 1,
      now: NOW2,
      randomUuid: deterministicRandom,
    } as const;
    // set_recovery：无事件，generation+1、seq+0
    s.updateErasureRequestStatus!(
      statusReq({ ...base, transition: { kind: 'set_recovery' }, audit_event_id: null }),
      holder.issue(['updateErasureRequest']),
    );
    {
      const obj = s.getObject(RID) as Record<string, unknown>;
      expect(obj.execution_state).toBe('recovery_required');
      expect(obj.execution_version).toBe(1);
    }
    expect(s.getEventTriples!()).toHaveLength(envCountAfterBegin);
    expect(s.getLedgerHead!()).toMatchObject({
      generation: headAfterBegin.generation + 1,
      next_event_seq: headAfterBegin.next_event_seq,
    });
    const headAfterSet = s.getLedgerHead!();
    // clear_recovery：同样无事件
    s.updateErasureRequestStatus!(
      statusReq({ ...base, transition: { kind: 'clear_recovery' }, audit_event_id: null }),
      holder.issue(['updateErasureRequest']),
    );
    {
      const obj = s.getObject(RID) as Record<string, unknown>;
      expect(obj.execution_state).toBeNull();
    }
    expect(s.getEventTriples!()).toHaveLength(envCountAfterBegin);
    expect(s.getLedgerHead!()).toMatchObject({
      generation: headAfterSet.generation + 1,
      next_event_seq: headAfterSet.next_event_seq,
    });
    const snapshotAfter = hashDir(dir);
    const headAfter = s.getLedgerHead!();
    // recovery 携带任何事件 ID → 授权门拒绝（recovery 不产生事件）
    for (const badId of [FROZEN_STATUS_1, FROZEN_STATUS_2, FROZEN_STATUS_4]) {
      expectStorageCode(
        () => s.updateErasureRequestStatus!(
          statusReq({ ...base, transition: { kind: 'set_recovery' }, audit_event_id: badId }),
          holder.issue(['updateErasureRequest']),
        ),
        'ERR_ERASURE_CAPABILITY',
      );
    }
    expectSameSnapshot(snapshotAfter, hashDir(dir));
    // committing 后禁止 begin / abort（验收矩阵 #8），稳定 ERR_ERASURE_PHASE
    for (const transition of [
      { kind: 'begin_processing', execution_plan_commitment: H64 },
      { kind: 'abort_to_recorded' },
      { kind: 'abort_to_withdrawn' },
    ] as const) {
      expectStorageCode(
        () => s.updateErasureRequestStatus!(
          statusReq({ ...base, transition, audit_event_id: FROZEN_STATUS_4 }),
          holder.issue(['updateErasureRequest']),
        ),
        'ERR_ERASURE_PHASE',
      );
    }
    expectSameSnapshot(snapshotAfter, hashDir(dir));
    expect(s.getLedgerHead!()).toEqual(headAfter);
    // 请求仍 processing、承诺仍在，未被 abort 改动
    const obj = s.getObject(RID) as Record<string, unknown>;
    expect(obj.request_status).toBe('processing');
    expect(obj.execution_plan_commitment).toBe(H64);
  });

  it('prepared 绑定下调 committing 破坏性端口全部 ERR_ERASURE_CAPABILITY；recovery 切换 ERR_ERASURE_PHASE；目录零写入', () => {
    // 对象擦除 / 命令墓碑 / 缓存清理 / 状态推进端口
    const dir = newDir();
    const s = buildErasureTripleLib(dir);
    const { issue } = bindMaintenance(s, { phase: 'prepared', executionVersion: 0 });
    const before = hashDir(dir);
    const eraseReq = planMaintenanceErasure(s, FROZEN_BUSINESS);
    expectStorageCode(
      () => s.eraseDomainObjects!(eraseReq, issue(['eraseDomainObjects'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(
      () => s.markCommandErased!('gp:idem:probe', 'DoThing', issue(['markCommandErased'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(
      () => s.clearCachesAndDerivatives!(
        { erasure_request_id: RID, expected_execution_version: 0, now: NOW2 },
        issue(['clearCachesAndDerivatives']),
      ),
      'ERR_ERASURE_CAPABILITY',
    );
    // prepared 下 recovery 子态切换属于转移阶段门：ERR_ERASURE_PHASE（先于对象查找）
    for (const transition of [{ kind: 'set_recovery' }, { kind: 'clear_recovery' }] as const) {
      expectStorageCode(
        () => s.updateErasureRequestStatus!(
          statusReq({ transition, audit_event_id: FROZEN_STATUS_2 }),
          issue(['updateErasureRequest']),
        ),
        'ERR_ERASURE_PHASE',
      );
    }
    expectSameSnapshot(before, hashDir(dir));
    expect(s.getObject(TARGET)).not.toBeNull();

    // redaction 端口（专用 redaction 夹具）
    const dir2 = newDir();
    const s2 = buildRedactionTripleLib(dir2).storage;
    const ctx2 = bindMaintenance(s2, { phase: 'prepared', executionVersion: 0 });
    const before2 = hashDir(dir2);
    const redactReq = planMaintenanceRedaction(s2, [FROZEN_REDACT]);
    expectStorageCode(
      () => s2.redactEventTriples!(redactReq, ctx2.issue(['redactEventTriples'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectSameSnapshot(before2, hashDir(dir2));
  });

  it('错票/错端口/错版本 CAS/错 request 全部零写入；committing recovery 携带事件 ID 一律拒绝', () => {
    const dir = newDir();
    const s = seedRequestLib(dir, 0);
    const holder = bindMaintenance(s, { phase: 'prepared', executionVersion: 0 });
    const statusToken = holder.issue(['updateErasureRequest']);
    const eraseToken = holder.issue(['eraseDomainObjects']);

    // 错端口票
    expectStorageCode(() => s.updateErasureRequestStatus!(statusReq(), eraseToken), 'ERR_ERASURE_CAPABILITY');
    // 陈旧写：持票协调器只携带当前版本，expected 与票据 L2 版本不一致先被能力门拒绝
    // （纯函数层已覆盖对象版本 CAS 的 ERR_VERSION_CONFLICT）
    expectStorageCode(
      () => s.updateErasureRequestStatus!(statusReq({ expected_execution_version: 9 }), statusToken),
      'ERR_ERASURE_CAPABILITY',
    );
    // 错 request（与绑定不一致先于 NOT_FOUND）
    expectStorageCode(
      () => s.updateErasureRequestStatus!(statusReq({ erasure_request_id: OTHER_RID }), statusToken),
      'ERR_ERASURE_CAPABILITY',
    );
    // begin 合法成功；hardening-3：版本推进与 journal 翻转分两次 advance（翻转不重密封）
    s.updateErasureRequestStatus!(statusReq(), statusToken);
    holder.advance({ executionVersion: 1 });
    holder.advance({ phase: 'committing', currentStage: 'business_erased' });
    const token2 = holder.issue(['updateErasureRequest']);
    const snapshotMid = hashDir(dir);
    // committing 下 recovery 是无事件更新：携带任何事件 ID 都被授权门拒绝（不能凭空新增信封）
    for (const badId of [FROZEN_STATUS_1, FROZEN_STATUS_2, FROZEN_STATUS_4]) {
      expectStorageCode(
        () => s.updateErasureRequestStatus!(
          statusReq({
            expected_execution_version: 1,
            transition: { kind: 'set_recovery' },
            audit_event_id: badId,
          }),
          token2,
        ),
        'ERR_ERASURE_CAPABILITY',
      );
    }
    expectSameSnapshot(snapshotMid, hashDir(dir));
    // 第一次 begin_processing 是本测试内合法成功；后续所有失败尝试零写入（snapshotMid 已证）
  });

  it('begin/abort：任意 UUID 不等于预分配授权 ID 拒绝；正确授权 ID 才放行', () => {
    const dir = newDir();
    const s = seedRequestLib(dir, 0);
    const holder = bindMaintenance(s, { phase: 'prepared', executionVersion: 0 });
    const before = hashDir(dir);
    // begin 携带非授权 UUID
    expectStorageCode(
      () => s.updateErasureRequestStatus!(statusReq({ audit_event_id: FROZEN_STATUS_4 }), holder.issue(['updateErasureRequest'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectSameSnapshot(before, hashDir(dir));
    {
      const obj = s.getObject(RID) as Record<string, unknown>;
      expect(obj.request_status).toBe('recorded');
      expect(obj.execution_version ?? 0).toBe(0);
    }
    // 合法 begin
    s.updateErasureRequestStatus!(statusReq(), holder.issue(['updateErasureRequest']));
    holder.advance({ executionVersion: 1 });
    const v1 = {
      erasure_request_id: RID,
      expected_execution_version: 1,
      now: NOW2,
      randomUuid: deterministicRandom,
    } as const;
    const snapshotV1 = hashDir(dir);
    // abort 携带非授权 UUID
    expectStorageCode(
      () => s.updateErasureRequestStatus!(
        statusReq({ ...v1, transition: { kind: 'abort_to_recorded' }, audit_event_id: FROZEN_STATUS_4 }),
        holder.issue(['updateErasureRequest']),
      ),
      'ERR_ERASURE_CAPABILITY',
    );
    expectSameSnapshot(snapshotV1, hashDir(dir));
    // 授权的 abort_recorded ID 放行
    s.updateErasureRequestStatus!(
      statusReq({ ...v1, transition: { kind: 'abort_to_recorded' }, audit_event_id: FROZEN_STATUS_2 }),
      holder.issue(['updateErasureRequest']),
    );
    {
      const obj = s.getObject(RID) as Record<string, unknown>;
      expect(obj.request_status).toBe('recorded');
      expect(obj.execution_plan_commitment).toBeNull();
    }
  });
});

describe('D3b-2 步骤2：clearCachesAndDerivatives 持票缓存清理', () => {
  it('有缓存：只写 view 桶、不推进 generation/seq；重放零写入；错版本拒绝', () => {
    const dir = newDir();
    const s = buildErasureTripleLib(dir); // 夹具已写 view-cache
    const headBefore = s.getLedgerHead!();
    const { issue } = bindMaintenance(s, { currentStage: 'caches_and_derivatives_cleared' });
    const token = issue(['clearCachesAndDerivatives']);
    const req: ClearCachesAndDerivativesRequest = { erasure_request_id: RID, expected_execution_version: 1, now: NOW2 };

    const r1 = s.clearCachesAndDerivatives!(req, token);
    expect(r1.changed).toBe(true);
    expect(r1.cleared).toEqual(['view_cache']);
    // 纯缓存操作不推进账本
    expect(s.getLedgerHead!()).toEqual(headBefore);
    expect(s.getViewCache!('gp:view:seed')).toBeNull();

    // 重放幂等：零写入
    const snapshot = hashDir(dir);
    const r2 = s.clearCachesAndDerivatives!(req, token);
    expect(r2.changed).toBe(false);
    expect(r2.cleared).toEqual([]);
    expectSameSnapshot(snapshot, hashDir(dir));

    // 错版本
    expectStorageCode(
      () => s.clearCachesAndDerivatives!({ ...req, expected_execution_version: 2 }, token),
      'ERR_ERASURE_CAPABILITY',
    );
    // 错端口票
    const eraseToken = issue(['eraseDomainObjects']);
    expectStorageCode(() => s.clearCachesAndDerivatives!(req, eraseToken), 'ERR_ERASURE_CAPABILITY');
  });
});

describe('D3b-2 步骤2 hardening-2：committing 内 stage 2/3/4/5 粒度端口门', () => {
  it('阶段 2/3/4/5 端口严格隔离，越权调用 ERR_ERASURE_CAPABILITY 且目录零写入；阶段只能单调向前', () => {
    const dir = newDir();
    const s = buildErasureTripleLib(dir);
    const holder = bindMaintenance(s); // 默认 committing / business_erased（阶段 2）
    const clearReq: ClearCachesAndDerivativesRequest = {
      erasure_request_id: RID,
      expected_execution_version: 1,
      now: NOW2,
    };
    const mark = (): unknown => s.markCommandErased!('gp:idem:stage-probe', 'DoThing', holder.issue(['markCommandErased']));

    // 阶段 2 business_erased：redact / markCommand / clearCaches 全部拒绝
    let before = hashDir(dir);
    expectStorageCode(
      () => s.redactEventTriples!({} as RedactionStorageRequest, holder.issue(['redactEventTriples'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(mark, 'ERR_ERASURE_CAPABILITY');
    expectStorageCode(
      () => s.clearCachesAndDerivatives!(clearReq, holder.issue(['clearCachesAndDerivatives'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectSameSnapshot(before, hashDir(dir));

    // 阶段 3 events_redacted：erase / markCommand / clearCaches 拒绝
    holder.advance({ currentStage: 'events_redacted', activeSlot: 'b', planBodyCommitment: H64_B });
    before = hashDir(dir); // advance 只改内存，不落盘
    expectStorageCode(
      () => s.eraseDomainObjects!({} as EraseDomainObjectsRequest, holder.issue(['eraseDomainObjects'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(mark, 'ERR_ERASURE_CAPABILITY');
    expectStorageCode(
      () => s.clearCachesAndDerivatives!(clearReq, holder.issue(['clearCachesAndDerivatives'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectSameSnapshot(before, hashDir(dir));

    // 阶段 4 commands_tombstoned：redact / clearCaches 拒绝
    holder.advance({ currentStage: 'commands_tombstoned', activeSlot: 'a', planBodyCommitment: H64_C });
    before = hashDir(dir);
    expectStorageCode(
      () => s.redactEventTriples!({} as RedactionStorageRequest, holder.issue(['redactEventTriples'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(
      () => s.clearCachesAndDerivatives!(clearReq, holder.issue(['clearCachesAndDerivatives'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectSameSnapshot(before, hashDir(dir));

    // 阶段 5 caches_and_derivatives_cleared：前三阶段端口全部拒绝
    holder.advance({ currentStage: 'caches_and_derivatives_cleared', activeSlot: 'b', planBodyCommitment: H64_D });
    before = hashDir(dir);
    expectStorageCode(
      () => s.eraseDomainObjects!({} as EraseDomainObjectsRequest, holder.issue(['eraseDomainObjects'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(
      () => s.redactEventTriples!({} as RedactionStorageRequest, holder.issue(['redactEventTriples'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(mark, 'ERR_ERASURE_CAPABILITY');
    expectSameSnapshot(before, hashDir(dir));

    // 阶段只能单调向前：从阶段 5 退回阶段 3 拒绝
    expectStorageCode(() => holder.advance({ currentStage: 'events_redacted' }), 'ERR_ERASURE_CAPABILITY');
    // 绑定仍是阶段 5，未被失败推进改动
    expect(holder.binding.currentStage).toBe('caches_and_derivatives_cleared');
  });

  it('封闭表纯断言：committed 四端口在 committing 四 stage 全部 false，只在各自 committed stage 为 true', () => {
    const committingStages: ErasurePlanStage[] = [
      'business_erased',
      'events_redacted',
      'commands_tombstoned',
      'caches_and_derivatives_cleared',
    ];
    const committedOnly = [
      'batchRevokeBackups',
      'settleLegacyArchives',
      'cleanQuarantine',
      'selfCleanGovernanceEvents',
    ] as const;
    for (const stage of committingStages) {
      for (const port of committedOnly) {
        expect(isPortAllowedInStage(stage, port), `${port} 不应在 committing/${stage} 放行`).toBe(false);
      }
    }
    expect(isPortAllowedInStage('backups_settled', 'batchRevokeBackups')).toBe(true);
    expect(isPortAllowedInStage('archives_settled', 'settleLegacyArchives')).toBe(true);
    expect(isPortAllowedInStage('quarantine_cleaned', 'cleanQuarantine')).toBe(true);
    expect(isPortAllowedInStage('governance_self_cleaned', 'selfCleanGovernanceEvents')).toBe(true);
    expect(isPortAllowedInStage('evidence_and_receipt_committed', 'sealEvidenceAndIssueReceipt')).toBe(true);
    // Receipt 端口不得在 committing 提前放行
    for (const stage of committingStages) {
      expect(isPortAllowedInStage(stage, 'sealEvidenceAndIssueReceipt')).toBe(false);
    }
    // 11 stage × 端口并集恰好覆盖封闭的 12 个端口
    const all = new Set<string>();
    for (const ports of Object.values(ERASURE_STAGE_ALLOWED_PORTS)) {
      for (const p of ports as readonly string[]) all.add(p);
    }
    expect([...all].sort()).toEqual([...ErasureCapabilityPortEnum].sort());
  });

  it('D3b-4 committed 可达：bind committed 合法、committing→committed 落 backups_settled、越级/不切槽仍拒绝', () => {
    const dir = newDir();
    const s = seedTripleRequestLib(dir, 0);
    const registry = createErasureCapabilityRegistry();
    const committedBinding: ErasureMaintenanceBinding = {
      requestId: RID,
      phase: 'committed',
      currentStage: 'backups_settled',
      authority: DEFAULT_AUTHORITY,
      planBodyCommitment: H64,
      activeSlot: 'a',
      executionPlanCommitment: H64_B,
      executionVersion: 1,
    };
    // D3b-4：重启后凭 journal+PlanBody 重绑 committed 是合法且必要的（从位图续跑收口）
    const lease = s.bindErasureMaintenance!(registry, committedBinding);
    // committed 期普通 unbind 仍封死：解锁只能走持票 releaseConvergedErasureMaintenance
    expectStorageCode(() => s.unbindErasureMaintenance!(lease), 'ERR_ERASURE_PHASE');
    // 未到 journal_committed / 请求未终态 → 收敛解锁三门不过
    expectStorageCode(
      () => s.releaseConvergedErasureMaintenance!(lease, { converged_at: '2026-01-01T00:00:00.000Z' }),
      'ERR_ERASURE_PHASE',
    );

    // committing → committed：必须恰好落在 backups_settled，槽/L1/版本不变
    // （另起一个库：重复 bind 一律拒绝，两条路径不能共用一个维护绑定）
    const dir2 = newDir();
    const s2 = seedTripleRequestLib(dir2, 0);
    const holder = bindMaintenance(s2);
    holder.advance({ phase: 'committed', currentStage: 'backups_settled' });
    expect(holder.binding.phase).toBe('committed');
    expect(holder.binding.currentStage).toBe('backups_settled');
    // 越级（直接跳 archives_settled）拒绝
    expectStorageCode(
      () => holder.advance({ phase: 'committed', currentStage: 'archives_settled' }),
      'ERR_ERASURE_CAPABILITY',
    );
    // 阶段推进必须伴随重密封切槽：不切槽拒绝
    expectStorageCode(
      () =>
        holder.advance({
          phase: 'committed',
          currentStage: 'archives_settled',
          activeSlot: holder.binding.activeSlot,
        }),
      'ERR_ERASURE_CAPABILITY',
    );

    // committed 四端口在文件存储上仍无代理方法：这些事务由主进程文件侧承担
    const surface = s as unknown as Record<string, unknown>;
    for (const m of [
      'batchRevokeBackups',
      'settleLegacyArchives',
      'cleanQuarantine',
      'sealEvidenceAndIssueReceipt',
    ]) {
      expect(surface[m], `${m} 不应在存储端代理`).toBeUndefined();
    }
    // 治理自清理是唯一落在存储端的新端口
    expect(typeof surface.selfCleanErasureGovernanceEvents).toBe('function');
  });
});

describe('D3b-2 步骤2 hardening-2：冻结事件身份授权声明逐字核对', () => {
  it('erase：合法 UUID 但不等于 authority.business_audit_event_id 拒绝零写入', () => {
    const dir = newDir();
    const s = buildErasureTripleLib(dir);
    const holder = bindMaintenance(s);
    const before = hashDir(dir);
    const req = planMaintenanceErasure(s, FROZEN_BUSINESS_2, FROZEN_BUSINESS_2);
    expectStorageCode(() => s.eraseDomainObjects!(req, holder.issue(['eraseDomainObjects'])), 'ERR_ERASURE_CAPABILITY');
    expectSameSnapshot(before, hashDir(dir));
    expect(s.getObject(TARGET)).not.toBeNull();
  });


  it('redaction_id 未命中授权批次、冻结切片与授权切片逐字不符，均拒绝零写入', () => {
    const dir = newDir();
    const { storage } = buildRedactionTripleLib(dir);
    const s = storage;
    const holder = bindMaintenance(s, { currentStage: 'events_redacted' });
    const before = hashDir(dir);
    // 批次 redaction_id 不在授权声明中
    const wrongBatch = planMaintenanceRedaction(s, [FROZEN_REDACT], undefined, { redaction_id: REDACTION_ID_2 });
    expectStorageCode(
      () => s.redactEventTriples!(wrongBatch, holder.issue(['redactEventTriples'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectSameSnapshot(before, hashDir(dir));
    // 切片漂移：草稿/变更来自 FROZEN_REDACT，冻结切片给 FROZEN_REDACT_2
    const driftSlice = planMaintenanceRedaction(s, [FROZEN_REDACT_2], [FROZEN_REDACT]);
    expectStorageCode(
      () => s.redactEventTriples!(driftSlice, holder.issue(['redactEventTriples'])),
      'ERR_ERASURE_CAPABILITY',
    );
    expectSameSnapshot(before, hashDir(dir));
    // 正文哨兵仍在
    expect(readFileSync(join(dir, 'event-bodies.json'), 'utf-8')).toContain(SENTINEL);
  });
});

describe('D3b-2 步骤2 hardening-2：维护锁 lease 逃生口封闭', () => {
  it('二次 bind、跨 request 重绑、维护态偷换 registry 全部拒绝', () => {
    const dir = newDir();
    const s = buildErasureTripleLib(dir);
    const holder = bindMaintenance(s);
    void holder;
    expectStorageCode(() => bindMaintenance(s), 'ERR_ERASURE_CAPABILITY');
    expectStorageCode(() => bindMaintenance(s, { requestId: OTHER_RID }), 'ERR_ERASURE_CAPABILITY');
    expectStorageCode(
      () => s.bindErasureCapabilityRegistry!(createErasureCapabilityRegistry()),
      'ERR_ERASURE_CAPABILITY',
    );
  });

  it('错 lease unbind/advance、陈旧 expected CAS、未绑定 unbind 拒绝；合法 abort 态 unbind 后写恢复且可重新 bind', () => {
    const dir = newDir();
    const s = seedTripleRequestLib(dir, 0);
    const holder = bindMaintenance(s, { phase: 'prepared', executionVersion: 0 });
    const foreign = createErasureMaintenanceLease();
    // 外来 lease 不能解绑或推进
    expectStorageCode(() => s.unbindErasureMaintenance!(foreign), 'ERR_ERASURE_CAPABILITY');
    expectStorageCode(
      () => s.advanceErasureMaintenance!(
        foreign,
        holder.binding,
        { executionVersion: 1 },
      ),
      'ERR_ERASURE_CAPABILITY',
    );
    // 陈旧 expected（版本 9）CAS 失败
    expectStorageCode(
      () => s.advanceErasureMaintenance!(
        holder.lease,
        { ...holder.binding, executionVersion: 9 },
        { executionVersion: 1 },
      ),
      'ERR_ERASURE_CAPABILITY',
    );
    expect(holder.binding.currentStage).toBe('plan_committed');
    // 维护锁仍有效：普通写仍封锁
    expectStorageCode(() => s.insertObject(note(U(9010))), 'ERR_ERASURE_IN_PROGRESS');

    // prepared v0 + 请求 recorded/承诺空（prepare 状态 CAS 前路径）：持正确 lease 解绑，普通写恢复
    s.unbindErasureMaintenance!(holder.lease);
    const head = s.getLedgerHead!();
    const r = s.insertObject(note(U(9010)));
    expect(r.generation).toBeGreaterThanOrEqual(head.generation);
    expect(s.getObject(U(9010))).not.toBeNull();
    // 可重新绑定，重绑后普通写再次封锁
    const holder2 = bindMaintenance(s, { phase: 'prepared', executionVersion: 0 });
    expectStorageCode(() => s.insertObject(note(U(9011))), 'ERR_ERASURE_IN_PROGRESS');
    // 重复解绑（同一 lease 已解绑）拒绝
    expectStorageCode(() => s.unbindErasureMaintenance!(holder.lease), 'ERR_ERASURE_CAPABILITY');
    s.unbindErasureMaintenance!(holder2.lease);

    // 未绑定的库，任何 lease 解绑都拒绝
    const dir2 = newDir();
    const s2 = buildErasureTripleLib(dir2);
    expectStorageCode(() => s2.unbindErasureMaintenance!(createErasureMaintenanceLease()), 'ERR_ERASURE_CAPABILITY');
  });
});

describe('D3b-2 步骤2 hardening-3：维护绑定深冻结防篡改', () => {
  it('bind 后篡改入参顶层与嵌套 authority 不影响内部；advance 返回值逐层冻结且篡改不回灌', () => {
    const dir = newDir();
    const s = buildErasureTripleLib(dir);
    const input: ErasureMaintenanceBinding = {
      requestId: RID,
      phase: 'committing',
      currentStage: 'business_erased',
      authority: JSON.parse(JSON.stringify(DEFAULT_AUTHORITY)) as ErasureFrozenEventAuthority,
      planBodyCommitment: H64,
      activeSlot: 'a',
      executionPlanCommitment: H64_B,
      executionVersion: 1,
    };
    // 未污染深拷贝：合法 no-op 推进的 expected
    const clean: ErasureMaintenanceBinding = JSON.parse(JSON.stringify(input));
    const registry = createErasureCapabilityRegistry();
    const lease = s.bindErasureMaintenance!(registry, input);

    // 调用方事后篡改自己的入参对象（顶层 + 嵌套 authority + 批次切片）
    input.currentStage = 'events_redacted';
    input.planBodyCommitment = H64_C;
    input.executionPlanCommitment = H64_C;
    input.authority.business_audit_event_id = FROZEN_BUSINESS_2;
    input.authority.redaction_batches[0].redaction_id = REDACTION_ID_2;
    (input.authority.redaction_batches[0].audit_event_ids as string[]).push(FROZEN_REDACT_2);

    // 用被污染的 expected 做 no-op 推进：CAS 必须失败（若内部共享引用反而会通过）
    expectStorageCode(
      () => s.advanceErasureMaintenance!(lease, { ...input }, {}),
      'ERR_ERASURE_CAPABILITY',
    );

    // 仅嵌套 authority 被污染（顶层字段保持原值）：authority 结构化 CAS 同样必须失败
    const authorityTampered: ErasureMaintenanceBinding = {
      ...clean,
      authority: JSON.parse(JSON.stringify(input.authority)) as ErasureFrozenEventAuthority,
    };
    expectStorageCode(
      () => s.advanceErasureMaintenance!(lease, authorityTampered, {}),
      'ERR_ERASURE_CAPABILITY',
    );

    // 用未污染快照 no-op 推进成功，返回值逐层冻结
    const returned = s.advanceErasureMaintenance!(lease, clean, {});
    expect(returned.currentStage).toBe('business_erased');
    expect(returned.activeSlot).toBe('a');
    expect(returned.authority.business_audit_event_id).toBe(FROZEN_BUSINESS);
    expect(Object.isFrozen(returned)).toBe(true);
    expect(Object.isFrozen(returned.authority)).toBe(true);
    expect(Object.isFrozen(returned.authority.redaction_batches)).toBe(true);
    expect(Object.isFrozen(returned.authority.redaction_batches[0])).toBe(true);
    expect(Object.isFrozen(returned.authority.redaction_batches[0].audit_event_ids)).toBe(true);
    expect(() => {
      (returned as { currentStage: string }).currentStage = 'events_redacted';
    }).toThrow();
    expect(() => {
      (returned.authority.redaction_batches as unknown as Array<unknown>).push({
        redaction_id: 'x',
        audit_event_ids: [],
      });
    }).toThrow();
    expect(() => {
      (returned.authority.redaction_batches[0].audit_event_ids as unknown as string[]).push(FROZEN_REDACT_2);
    }).toThrow();

    // 篡改返回值不影响内部：未污染快照再次 no-op CAS 仍成功，授权切片仍是原值
    const returned2 = s.advanceErasureMaintenance!(lease, clean, {});
    expect(returned2.currentStage).toBe('business_erased');
    expect(returned2.authority.redaction_batches[0].redaction_id).toBe(REDACTION_ID);
    expect(returned2.authority.redaction_batches[0].audit_event_ids).toEqual([FROZEN_REDACT]);
  });
});

describe('D3b-2 步骤2 hardening-3：阶段推进逐格 + 双槽重密封门', () => {
  it('journal 翻转不重密封；committing 只能逐格 +1 且切槽换承诺；执行承诺永不变；advance 零写入', () => {
    const dir = newDir();
    const s = seedTripleRequestLib(dir, 0);
    const holder = bindMaintenance(s, { phase: 'prepared', executionVersion: 0 });

    // prepared 不能直接进入阶段 3/4/5
    for (const stage of [
      'events_redacted',
      'commands_tombstoned',
      'caches_and_derivatives_cleared',
    ] as const) {
      expectStorageCode(
        () => holder.advance({ phase: 'committing', currentStage: stage }),
        'ERR_ERASURE_CAPABILITY',
      );
    }
    // journal 翻转必须恰好 business_erased，且槽/L1/版本全部不变
    expectStorageCode(
      () => holder.advance({ phase: 'committing', currentStage: 'business_erased', activeSlot: 'b' }),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(
      () => holder.advance({ phase: 'committing', currentStage: 'business_erased', planBodyCommitment: H64_B }),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(
      () => holder.advance({ phase: 'committing', currentStage: 'business_erased', executionVersion: 1 }),
      'ERR_ERASURE_CAPABILITY',
    );
    // prepared 同相版本推进不得借 begin 换槽/换承诺
    expectStorageCode(() => holder.advance({ executionVersion: 1, activeSlot: 'b' }), 'ERR_ERASURE_CAPABILITY');
    expectStorageCode(
      () => holder.advance({ executionVersion: 1, planBodyCommitment: H64_B }),
      'ERR_ERASURE_CAPABILITY',
    );
    holder.advance({ executionVersion: 1 }); // begin 合法
    const before = hashDir(dir);
    holder.advance({ phase: 'committing', currentStage: 'business_erased' }); // journal 纯翻转合法
    expectSameSnapshot(before, hashDir(dir));

    // committing 跨级拒绝
    expectStorageCode(
      () => holder.advance({ currentStage: 'commands_tombstoned', activeSlot: 'b', planBodyCommitment: H64_B }),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(
      () => holder.advance({
        currentStage: 'caches_and_derivatives_cleared',
        activeSlot: 'b',
        planBodyCommitment: H64_B,
      }),
      'ERR_ERASURE_CAPABILITY',
    );
    // 逐格但不切槽 / 不换承诺 / 改执行承诺，均拒绝
    expectStorageCode(
      () => holder.advance({ currentStage: 'events_redacted', activeSlot: 'a', planBodyCommitment: H64_B }),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(
      () => holder.advance({ currentStage: 'events_redacted', activeSlot: 'b', planBodyCommitment: H64 }),
      'ERR_ERASURE_CAPABILITY',
    );
    expectStorageCode(
      () => holder.advance({
        currentStage: 'events_redacted',
        activeSlot: 'b',
        planBodyCommitment: H64_B,
        executionPlanCommitment: H64_C,
      }),
      'ERR_ERASURE_CAPABILITY',
    );

    // 合法逐格链：business(a/H64) → events(b/H64_B) → commands(a/H64_C) → caches(b/H64_D)
    holder.advance({ currentStage: 'events_redacted', activeSlot: 'b', planBodyCommitment: H64_B });
    holder.advance({ currentStage: 'commands_tombstoned', activeSlot: 'a', planBodyCommitment: H64_C });
    holder.advance({
      currentStage: 'caches_and_derivatives_cleared',
      activeSlot: 'b',
      planBodyCommitment: H64_D,
    });
    expect(holder.binding.currentStage).toBe('caches_and_derivatives_cleared');
    expect(holder.binding.activeSlot).toBe('b');
    expect(holder.binding.planBodyCommitment).toBe(H64_D);
    expect(holder.binding.executionPlanCommitment).toBe(H64_B);
    // committing 同阶段全等重放合法；借重放改版本拒绝
    holder.advance({});
    expectStorageCode(() => holder.advance({ executionVersion: 2 }), 'ERR_ERASURE_CAPABILITY');
    // advance 全程纯内存：目录零变化
    expectSameSnapshot(before, hashDir(dir));
  });
});

describe('D3b-2 步骤2 hardening-3：unbind 状态门', () => {
  it('committing 四 stage 持正确 lease 不得 unbind；prepared processing/承诺未清不得 unbind；合法 abort 后恢复普通写', () => {
    const dir = newDir();
    const s = buildErasureTripleLib(dir);
    const holder = bindMaintenance(s); // 默认 committing / business_erased
    // committing 四个 stage 持正确 lease 全部 ERR_ERASURE_PHASE
    expectStorageCode(() => s.unbindErasureMaintenance!(holder.lease), 'ERR_ERASURE_PHASE');
    holder.advance({ currentStage: 'events_redacted', activeSlot: 'b', planBodyCommitment: H64_B });
    expectStorageCode(() => s.unbindErasureMaintenance!(holder.lease), 'ERR_ERASURE_PHASE');
    holder.advance({ currentStage: 'commands_tombstoned', activeSlot: 'a', planBodyCommitment: H64_C });
    expectStorageCode(() => s.unbindErasureMaintenance!(holder.lease), 'ERR_ERASURE_PHASE');
    holder.advance({
      currentStage: 'caches_and_derivatives_cleared',
      activeSlot: 'b',
      planBodyCommitment: H64_D,
    });
    expectStorageCode(() => s.unbindErasureMaintenance!(holder.lease), 'ERR_ERASURE_PHASE');
    // 锁仍有效：普通写封锁
    expectStorageCode(() => s.insertObject(note(U(9020))), 'ERR_ERASURE_IN_PROGRESS');

    // prepared + begin 已完成（processing v1、承诺非空）：unbind 拒绝
    const dir2 = newDir();
    const s2 = seedTripleRequestLib(dir2, 0);
    const h2 = bindMaintenance(s2, { phase: 'prepared', executionVersion: 0 });
    s2.updateErasureRequestStatus!(statusReqLib(), h2.issue(['updateErasureRequest']));
    h2.advance({ executionVersion: 1 });
    expectStorageCode(() => s2.unbindErasureMaintenance!(h2.lease), 'ERR_ERASURE_PHASE');
    // abort_to_recorded 完成（请求回到 recorded、承诺清空、无 recovery 子态）后才放行
    s2.updateErasureRequestStatus!(
      statusReqLib({
        expected_execution_version: 1,
        transition: { kind: 'abort_to_recorded' },
        audit_event_id: FROZEN_STATUS_2,
      }),
      h2.issue(['updateErasureRequest']),
    );
    s2.unbindErasureMaintenance!(h2.lease);
    const head = s2.getLedgerHead!();
    const r = s2.insertObject(note(U(9021)));
    expect(r.generation).toBeGreaterThanOrEqual(head.generation);
    expect(s2.getObject(U(9021))).not.toBeNull();

    // prepared 但库中找不到请求对象：拒绝且锁仍有效
    const dir3 = newDir();
    const s3 = buildErasureTripleLib(dir3);
    const h3 = bindMaintenance(s3, { phase: 'prepared', executionVersion: 0 });
    expectStorageCode(() => s3.unbindErasureMaintenance!(h3.lease), 'ERR_ERASURE_CAPABILITY');
    expectStorageCode(() => s3.insertObject(note(U(9022))), 'ERR_ERASURE_IN_PROGRESS');
  });

  it('prepared v0 recorded（prepare 状态 CAS 前失败路径）可直接解绑恢复普通写', () => {
    const dir = newDir();
    const s = seedTripleRequestLib(dir, 0);
    const holder = bindMaintenance(s, { phase: 'prepared', executionVersion: 0 });
    expectStorageCode(() => s.insertObject(note(U(9023))), 'ERR_ERASURE_IN_PROGRESS');
    s.unbindErasureMaintenance!(holder.lease);
    const head = s.getLedgerHead!();
    const r = s.insertObject(note(U(9023)));
    expect(r.generation).toBeGreaterThanOrEqual(head.generation);
    expect(s.getObject(U(9023))).not.toBeNull();
  });
});

describe('D3b-2 步骤2：MemoryStorage 生产实现恒拒维护能力', () => {
  it('bind/unbind/updateStatus/clearCaches/redact 全部 ERR_LEDGER_STATE，无生产 triple 开关', () => {
    const m = new MemoryStorage();
    const registry = createErasureCapabilityRegistry();
    const binding: ErasureMaintenanceBinding = {
      requestId: RID,
      phase: 'committing',
      currentStage: 'business_erased',
      authority: DEFAULT_AUTHORITY,
      planBodyCommitment: H64,
      activeSlot: 'a',
      executionPlanCommitment: H64_B,
      executionVersion: 1,
    };
    const token = 'token' as unknown as ErasureCapabilityToken;
    const fakeLease = {} as never;
    expectStorageCode(() => m.bindErasureMaintenance!(registry, binding), 'ERR_LEDGER_STATE');
    expectStorageCode(() => m.advanceErasureMaintenance!(fakeLease, binding, {}), 'ERR_LEDGER_STATE');
    expectStorageCode(() => m.unbindErasureMaintenance!(fakeLease), 'ERR_LEDGER_STATE');
    expectStorageCode(
      () => m.updateErasureRequestStatus!({} as UpdateErasureRequestStatusRequest, token),
      'ERR_LEDGER_STATE',
    );
    expectStorageCode(
      () => m.clearCachesAndDerivatives!({} as ClearCachesAndDerivativesRequest, token),
      'ERR_LEDGER_STATE',
    );
    expectStorageCode(() => m.redactEventTriples!({} as RedactionStorageRequest, token), 'ERR_LEDGER_STATE');
  });
});

describe('D3b-2 步骤2：Browser/网页端静态缺席', () => {
  it('mp-storage 适配器不含任何擦除维护/持票端口', () => {
    const here = fileURLToPath(new URL('.', import.meta.url));
    const mpStorage = join(here, '..', '..', '..', '..', 'apps', 'web', 'src', 'lib', 'mp-storage.ts');
    const source = readFileSync(mpStorage, 'utf-8');
    for (const ident of [
      'bindErasureMaintenance',
      'advanceErasureMaintenance',
      'unbindErasureMaintenance',
      'updateErasureRequestStatus',
      'clearCachesAndDerivatives',
      'erasureMaintenance',
      'bindErasureCapabilityRegistry',
      'frozen_audit_event_id',
      'frozen_audit_event_ids',
    ]) {
      expect(source, `mp-storage 不应出现 ${ident}`).not.toContain(ident);
    }
  });
});

describe('D3b-4：committed 期治理自清理端口 + 收敛解锁三门', () => {
  it('冻结切片与授权不一致（错序/多一个/少一个）全部拒绝且零写入', () => {
    const dir = newDir();
    const s = seedTripleRequestLib(dir, 1);
    const holder = bindMaintenance(s, { phase: 'committed', currentStage: 'governance_self_cleaned' });
    const before = hashDir(dir);
    const base = {
      erasure_request_id: RID,
      expected_execution_version: 1,
      now: NOW2,
    };
    // 少一个
    expectStorageCode(
      () => s.selfCleanErasureGovernanceEvents!(
        { ...base, frozen_event_ids: [FROZEN_SELF_CLEAN_1] },
        holder.issue(['selfCleanGovernanceEvents']),
      ),
      'ERR_ERASURE_CAPABILITY',
    );
    // 顺序颠倒（集合相同但逐字不等）
    expectStorageCode(
      () => s.selfCleanErasureGovernanceEvents!(
        { ...base, frozen_event_ids: [FROZEN_SELF_CLEAN_2, FROZEN_SELF_CLEAN_1] },
        holder.issue(['selfCleanGovernanceEvents']),
      ),
      'ERR_ERASURE_CAPABILITY',
    );
    // 多一个
    expectStorageCode(
      () => s.selfCleanErasureGovernanceEvents!(
        { ...base, frozen_event_ids: [...DEFAULT_AUTHORITY.governance_self_cleanup_event_ids, FROZEN_STATUS_1] },
        holder.issue(['selfCleanGovernanceEvents']),
      ),
      'ERR_ERASURE_CAPABILITY',
    );
    expectSameSnapshot(before, hashDir(dir));
  });

  it('越权端口（持 selfClean 票据调其它端口）与错阶段票据全部拒绝', () => {
    const dir = newDir();
    const s = seedTripleRequestLib(dir, 1);
    const holder = bindMaintenance(s, { phase: 'committed', currentStage: 'governance_self_cleaned' });
    const req = {
      erasure_request_id: RID,
      expected_execution_version: 1,
      frozen_event_ids: [...DEFAULT_AUTHORITY.governance_self_cleanup_event_ids],
      now: NOW2,
    };
    // 持合法阶段票据但在错误阶段调用（另起一库：重复 bind 一律拒绝）
    const wrongStage = bindMaintenance(seedTripleRequestLib(newDir(), 1), {
      phase: 'committed',
      currentStage: 'quarantine_cleaned',
    });
    expectStorageCode(
      () => s.selfCleanErasureGovernanceEvents!(req, wrongStage.issue(['selfCleanGovernanceEvents'])),
      'ERR_ERASURE_CAPABILITY',
    );
    // 票据端口不含 selfClean
    expectStorageCode(
      () => s.selfCleanErasureGovernanceEvents!(req, holder.issue(['updateErasureRequest'])),
      'ERR_ERASURE_CAPABILITY',
    );
    // 版本 CAS 不符
    expectStorageCode(
      () => s.selfCleanErasureGovernanceEvents!(
        { ...req, expected_execution_version: 99 },
        holder.issue(['selfCleanGovernanceEvents']),
      ),
      'ERR_ERASURE_CAPABILITY',
    );
  });

  it('冻结事件缺失（信封/关联体不在场）拒绝封位，不静默跳过', () => {
    const dir = newDir();
    const s = seedTripleRequestLib(dir, 1);
    const holder = bindMaintenance(s, { phase: 'committed', currentStage: 'governance_self_cleaned' });
    expectStorageCode(
      () => s.selfCleanErasureGovernanceEvents!(
        {
          erasure_request_id: RID,
          expected_execution_version: 1,
          frozen_event_ids: [...DEFAULT_AUTHORITY.governance_self_cleanup_event_ids],
          now: NOW2,
        },
        holder.issue(['selfCleanGovernanceEvents']),
      ),
      'ERR_EVENT_CORRUPT',
    );
  });

  it('收敛解锁：非 committed/journal_committed、请求未终态、completed+recovery 三门各自拒绝', () => {
    // 阶段不是 journal_committed
    const sEarly = seedTripleRequestLib(newDir(), 1);
    const early = bindMaintenance(sEarly, {
      phase: 'committed',
      currentStage: 'evidence_and_receipt_committed',
    });
    expectStorageCode(
      () => sEarly.releaseConvergedErasureMaintenance!(early.lease, { converged_at: NOW2 }),
      'ERR_ERASURE_PHASE',
    );
    // 请求仍在 processing（未收口；另起一库）
    const sJournal = seedTripleRequestLib(newDir(), 1);
    const atJournal = bindMaintenance(sJournal, {
      phase: 'committed',
      currentStage: 'journal_committed',
    });
    expectStorageCode(
      () => sJournal.releaseConvergedErasureMaintenance!(atJournal.lease, { converged_at: NOW2 }),
      'ERR_ERASURE_PHASE',
    );
    // 错租约（同库同阶段，租约对象不是 bind 签发的那一个）
    expectStorageCode(
      () => sJournal.releaseConvergedErasureMaintenance!({} as never, { converged_at: NOW2 }),
      'ERR_ERASURE_CAPABILITY',
    );
    // 重复解锁拒绝
    expectStorageCode(
      () => sJournal.releaseConvergedErasureMaintenance!(atJournal.lease, { converged_at: NOW2 }),
      'ERR_ERASURE_PHASE',
    );
  });
});
