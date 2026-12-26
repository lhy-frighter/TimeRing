/**
 * D3b-2 步骤 1 契约测试（设计 v0.2.2 §2.2/§2.5/§2.7/§3.1/§3.5）：
 * - 初始槽 a 位图恰为 10000000000，唯一 plan_committed 结果（prepared_at，非 completed_at）；
 * - stage_results/preallocated_events 严格 Schema，位图⇔结果互证；
 * - business / execution 三层承诺的覆盖与排除边界（快照变异）；
 * - 请求登记默认 execution_version=0、execution_plan_commitment=null；
 * - journal plan_body_ref 只接受固定 A/B 双槽名。
 * 纯函数/Schema 层：零 IO、零随机（承诺断言）、不落盘。
 */
import { describe, it, expect } from 'vitest';
import {
  ErasurePlanBodySchema,
  ErasureStageResultsSchema,
  PreallocatedEventsSchema,
  ErasureExecutionPlanSchema,
  ERASURE_REDACTION_BATCH_SIZE,
  createInitialStageBitmap,
  createInitialStageResults,
  ERASURE_PLAN_STAGES,
  STAGE_RESULT_KEYS,
  parseErasureJournalEvidence,
  computeErasurePlanExecutionCommitment,
  computeErasurePlanExecutionCommitmentFromBody,
  assertErasurePlanBodyCommitment,
  executionPlanFromPlanBody,
  type ErasurePlanBody,
  type PreallocatedEvents,
  type ErasureExecutionPlan,
  type RedactionFrozenDisposition,
} from '../schema/erasure-journal';
import { computeErasurePlanCommitment } from '../storage/domain-erasure';
import { ErasureRequestSchema } from '../schema/objects';
import { buildRequestErasure } from '../schema/domain-erasure';
import {
  LEGACY_WORKSPACE_CONTENT_KINDS,
  LEGACY5_WORKSPACE_CONTENT_KINDS,
  WORKSPACE_CONTENT_KINDS,
  computeWorkspaceBeforeCommitment,
  PersistedWorkspaceLocatorsSchema,
  deriveRuntimeWorkspaceLocators,
  isValidPersistedWorkspaceLocator,
} from '../schema/erasure-closure';

const RID = '22222222-2222-4222-8222-222222222222';
const OID = '33333333-3333-4333-8333-333333333333';
const EID = '55555555-5555-4555-8555-555555555555';
const ISO = '2026-09-20T08:00:00.000Z';
const H64 = 'a'.repeat(64);
const H64_B = 'b'.repeat(64);

function preallocated(over: Partial<PreallocatedEvents> = {}): PreallocatedEvents {
  return {
    existing_request_governance_event_ids: [],
    request_processing_event_id: 'aaaaaaaa-0000-4000-8000-000000000001',
    request_completed_event_id: 'aaaaaaaa-0000-4000-8000-000000000002',
    request_failed_event_id: 'aaaaaaaa-0000-4000-8000-000000000003',
    abort_recorded_event_id: 'aaaaaaaa-0000-4000-8000-000000000004',
    abort_withdrawn_event_id: 'aaaaaaaa-0000-4000-8000-000000000005',
    business_audit_event_id: EID,
    redaction_audit_event_ids: [],
    ...over,
  };
}

/**
 * 合法初始槽 a PlanBody（位图 10000000000 + 唯一 plan_committed 结果）。
 * hardening P0-2：携带完整冻结执行计划前像（16 字段），execution_plan_commitment
 * 始终由本体冻结字段现算；显式覆盖 execution_plan_commitment 时尊重覆盖（负向例）。
 */
/** 按 g1 event_ids 与冻结 changed ids 派生逐目标 disposition（测试夹具用；changed→redact，其余→already） */
function deriveTargetDispositions(
  target_groups: ReadonlyArray<{ group: string; event_ids: string[] }> | undefined,
  changedIds: ReadonlyArray<string> | undefined,
): RedactionFrozenDisposition[] {
  const g1 = (target_groups || []).find((g) => g.group === 'event_content');
  const changedSet = new Set(changedIds || []);
  return g1 ? g1.event_ids.map((e) => (changedSet.has(e) ? 'redact_body_and_link' : 'already_redacted')) : [];
}

function makeInitialSlotBody(over: Record<string, unknown> = {}): ErasurePlanBody {
  const body = {
    schema: 'gp-erasure-plan-v1',
    erasure_request_id: RID,
    execution_version: 0,
    cutoff: { event_seq: 20, generation: 11 },
    expected_head: { generation: 10, next_event_seq: 20 },
    scope_descriptor: { scope_kind: 'global' },
    coverage: {
      target_kinds: ['growth_object'],
      expanded_target_kinds: ['growth_object', 'content_body'],
      coverage_matrix_version: 'gp-erasure-matrix-v1',
      target_policy_version: 'gp-erasure-v1',
      hard_delete: false,
    },
    target_groups: [
      {
        group: 'authoritative_business_content', kinds: ['growth_object', 'content_body'], object_ids: [],
        expected_count: 0, event_ids: [], command_keys: [], draft_ids: [],
        unlink_instructions: [], proposal_ids: [], reminder_keys: [],
      },
      {
        group: 'event_content', kinds: ['event_content_bodies', 'event_derived_payloads'], object_ids: [],
        expected_count: 0, event_ids: [], command_keys: [], draft_ids: [],
        unlink_instructions: [], proposal_ids: [], reminder_keys: [],
      },
    ],
    candidate_backup_ids: [],
    archive_purposes: [],
    quarantine_locators: [],
    governance_self_cleanup_event_ids: [],
    preallocated_events: preallocated(),
    drafts_plan: null,
    unmapped_keys_policy: 'blocking',
    redaction_batch_size: ERASURE_REDACTION_BATCH_SIZE,
    redaction_batch_ids: [],
    redaction_batch_changed_counts: [],
    redaction_changed_event_ids: [],
    business_plan_commitment: H64,
    stage_bitmap: createInitialStageBitmap(),
    stage_results: createInitialStageResults(ISO),
    hmac: { key_id: null, alg: null },
    created_at: ISO,
    updated_at: ISO,
    ...over,
  } as unknown as ErasurePlanBody;
  if (!Object.prototype.hasOwnProperty.call(over, 'redaction_target_dispositions')) {
    (body as unknown as Record<string, unknown>).redaction_target_dispositions = deriveTargetDispositions(
      body.target_groups, body.redaction_changed_event_ids,
    );
  }
  if (!Object.prototype.hasOwnProperty.call(over, 'execution_plan_commitment')) {
    (body as unknown as Record<string, unknown>).execution_plan_commitment =
      computeErasurePlanExecutionCommitment(executionPlanFromPlanBody(body));
  }
  return body;
}

function businessErasedResult() {
  return {
    completed_at: ISO,
    audit_event_id: EID,
    audit_event_seq: 21,
    objects_removed: 1,
    proposals_removed: 0,
    reminders_removed: 0,
    unlinked_reference_count: 0,
    replayed: false,
    drafts: {
      mode: 'subset_filter' as const,
      file_present_at_plan: false,
      planned_ids: [],
      deleted_ids: [],
      already_absent_ids: [],
      unattributed_left: 0,
    },
    head_before: { generation: 10, next_event_seq: 20 },
    head_after: { generation: 11, next_event_seq: 21 },
  };
}

describe('D3b-2 步骤1：初始槽 a 位图与 stage_results 契约（v0.2.2 P0-g）', () => {
  it('createInitialStageBitmap 恰为 10000000000', () => {
    const bitmap = createInitialStageBitmap();
    expect(ERASURE_PLAN_STAGES.map((s) => (bitmap[s] ? 1 : 0)).join('')).toBe('10000000000');
    expect(bitmap.plan_committed).toBe(true);
    expect(ERASURE_PLAN_STAGES.slice(1).every((s) => bitmap[s] === false)).toBe(true);
  });

  it('createInitialStageResults 仅含 plan_committed {prepared_at, journal_phase:prepared}', () => {
    const results = createInitialStageResults(ISO);
    expect(Object.keys(results)).toEqual(['plan_committed']);
    expect(results.plan_committed).toEqual({ prepared_at: ISO, journal_phase: 'prepared' });
  });

  it('plan_committed 结果只接受 prepared_at；completed_at 键被 strict 拒绝', () => {
    expect(() =>
      ErasureStageResultsSchema.parse({
        plan_committed: { completed_at: ISO, journal_phase: 'prepared' },
      }),
    ).toThrow();
    expect(() =>
      ErasureStageResultsSchema.parse({
        plan_committed: { prepared_at: ISO, journal_phase: 'prepared', extra: 1 },
      }),
    ).toThrow();
    expect(() =>
      ErasureStageResultsSchema.parse({
        plan_committed: { prepared_at: ISO, journal_phase: 'committed' },
      }),
    ).toThrow();
  });

  it('初始槽 a PlanBody 合法；全 false 位图与缺失 plan_committed 结果均拒绝', () => {
    expect(() => ErasurePlanBodySchema.parse(makeInitialSlotBody())).not.toThrow();
    const allFalse = Object.fromEntries(ERASURE_PLAN_STAGES.map((s) => [s, false]));
    expect(() =>
      ErasurePlanBodySchema.parse(makeInitialSlotBody({ stage_bitmap: allFalse })),
    ).toThrow();
    expect(() =>
      ErasurePlanBodySchema.parse(makeInitialSlotBody({ stage_results: {} })),
    ).toThrow();
  });

  it('位图⇔stage_results 互证：true 无结果拒、结果在场但 false 拒', () => {
    const prefixBitmap = { ...createInitialStageBitmap(), business_erased: true };
    // bitmap true 但无 business_erased 结果
    expect(() =>
      ErasurePlanBodySchema.parse(makeInitialSlotBody({ stage_bitmap: prefixBitmap })),
    ).toThrow();
    // 结果在场但 bitmap 仍 false
    expect(() =>
      ErasurePlanBodySchema.parse(
        makeInitialSlotBody({
          stage_results: { ...createInitialStageResults(ISO), business_erased: businessErasedResult() },
        }),
      ),
    ).toThrow();
    // 两者齐备才合法
    expect(() =>
      ErasurePlanBodySchema.parse(
        makeInitialSlotBody({
          stage_bitmap: prefixBitmap,
          stage_results: { ...createInitialStageResults(ISO), business_erased: businessErasedResult() },
        }),
      ),
    ).not.toThrow();
  });

  it('stage_results 覆盖全部 11 阶段键（D3b-4 立法）；未知字段拒绝', () => {
    expect(STAGE_RESULT_KEYS).toHaveLength(11);
    expect(() =>
      ErasureStageResultsSchema.parse({
        ...createInitialStageResults(ISO),
        governance_self_cleaned: { completed_at: ISO, redacted_event_ids: [], request_state_cleared: true },
        evidence_and_receipt_committed: {
          completed_at: ISO,
          receipt_id: '11111111-1111-4111-8111-111111111111',
          receipt_ref: 'erasure-receipt-1.json',
          evidence_ref: 'erasure-evidence-1.enc',
          evidence_dek_revoked: true,
          hmac_key_id: 'key-1',
        },
        journal_committed: {
          completed_at: ISO,
          reverify_passed: true,
          plan_body_dek_revoked: true,
          journal_deleted: true,
          plan_body_deleted: true,
          maintenance_released: true,
        },
      }),
    ).not.toThrow();
    expect(() =>
      ErasureStageResultsSchema.parse({ ...createInitialStageResults(ISO), bogus: 1 }),
    ).toThrow();
  });

  it('阶段 9–11 单独置位（前序未完成）仍拒绝——单调前缀闸不变', () => {
    for (const futureStage of ERASURE_PLAN_STAGES.slice(STAGE_RESULT_KEYS.indexOf('governance_self_cleaned'))) {
      const bitmap = { ...createInitialStageBitmap(), [futureStage]: true };
      expect(() =>
        ErasurePlanBodySchema.parse(makeInitialSlotBody({ stage_bitmap: bitmap })),
      ).toThrow();
    }
  });
});

describe('D3b-2 步骤1：preallocated_events 与双承诺严格性', () => {
  const requiredKeys = [
    'existing_request_governance_event_ids',
    'request_processing_event_id',
    'request_completed_event_id',
    'request_failed_event_id',
    'abort_recorded_event_id',
    'abort_withdrawn_event_id',
    'business_audit_event_id',
    'redaction_audit_event_ids',
  ] as const;

  it('preallocated_events 八字段全必填、strict、UUID 合法', () => {
    expect(() => PreallocatedEventsSchema.parse(preallocated())).not.toThrow();
    for (const key of requiredKeys) {
      const missing = preallocated();
      delete (missing as Record<string, unknown>)[key];
      expect(() => PreallocatedEventsSchema.parse(missing)).toThrow();
    }
    expect(() =>
      PreallocatedEventsSchema.parse({ ...preallocated(), bogus: 1 }),
    ).toThrow();
    expect(() =>
      PreallocatedEventsSchema.parse(preallocated({ business_audit_event_id: 'not-a-uuid' })),
    ).toThrow();
    expect(() =>
      PreallocatedEventsSchema.parse(preallocated({ redaction_audit_event_ids: ['not-a-uuid'] })),
    ).toThrow();
  });

  it('PlanBody 顶层 strict：未知字段拒绝', () => {
    expect(() =>
      ErasurePlanBodySchema.parse(makeInitialSlotBody({ bogus: 1 })),
    ).toThrow();
  });

  it('business/execution 双承诺必须是 64 位小写十六进制', () => {
    for (const bad of ['', 'xyz', H64.toUpperCase(), 'a'.repeat(63), `g${'a'.repeat(63)}`]) {
      expect(() =>
        ErasurePlanBodySchema.parse(makeInitialSlotBody({ business_plan_commitment: bad })),
      ).toThrow();
      expect(() =>
        ErasurePlanBodySchema.parse(makeInitialSlotBody({ execution_plan_commitment: bad })),
      ).toThrow();
    }
  });
});

describe('D3b-2 步骤1：三层承诺（business / execution）覆盖与排除边界', () => {
  /** 合法完整冻结执行计划（ErasureExecutionPlanSchema 的 16 个冻结字段） */
  function executionInput(over: Record<string, unknown> = {}): ErasureExecutionPlan {
    const businessPlanCommitment = computeErasurePlanCommitment({
      object_ids: [OID],
      proposal_ids: [],
      reminder_keys: [],
      unlink: [],
    });
    const merged = {
      erasure_request_id: RID,
      execution_version: 1,
      scope_descriptor: { scope_kind: 'global' },
      cutoff: { event_seq: 20, generation: 11 },
      coverage: {
        target_kinds: ['growth_object'],
        expanded_target_kinds: ['growth_object', 'content_body'],
        coverage_matrix_version: 'gp-erasure-matrix-v1',
        target_policy_version: 'gp-erasure-v1',
        hard_delete: true,
      },
      target_groups: [
        {
          group: 'authoritative_business_content',
          kinds: ['growth_object'],
          object_ids: [OID],
          expected_count: 1,
          event_ids: [EID],
          command_keys: [],
          draft_ids: [],
          unlink_instructions: [],
          proposal_ids: [],
          reminder_keys: [],
        },
        {
          group: 'event_content',
          kinds: ['event_content_bodies', 'event_derived_payloads'],
          object_ids: [],
          expected_count: 0,
          event_ids: [],
          command_keys: [],
          draft_ids: [],
          unlink_instructions: [],
          proposal_ids: [],
          reminder_keys: [],
        },
      ],
      candidate_backup_ids: [],
      archive_purposes: [],
      quarantine_locators: [],
      governance_self_cleanup_event_ids: [],
      preallocated_events: preallocated(),
      drafts_plan: null,
      unmapped_keys_policy: 'blocking',
      redaction_batch_size: ERASURE_REDACTION_BATCH_SIZE,
      redaction_batch_ids: [],
      redaction_batch_changed_counts: [],
      redaction_changed_event_ids: [],
      business_plan_commitment: businessPlanCommitment,
      ...over,
    } as unknown as ErasureExecutionPlan;
  if (!Object.prototype.hasOwnProperty.call(over, 'redaction_target_dispositions')) {
    merged.redaction_target_dispositions = deriveTargetDispositions(
      merged.target_groups, merged.redaction_changed_event_ids,
    );
  }
  return merged;
  }

  it('批大小冻结为 200', () => {
    expect(ERASURE_REDACTION_BATCH_SIZE).toBe(200);
  });

  it('execution 承诺纯函数确定性：同输入逐字节相同', () => {
    expect(computeErasurePlanExecutionCommitment(executionInput())).toBe(
      computeErasurePlanExecutionCommitment(executionInput()),
    );
    expect(computeErasurePlanExecutionCommitment(executionInput())).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ErasureExecutionPlanSchema 严格：未知字段（根/coverage/target_group）一律拒绝', () => {
    expect(() => ErasureExecutionPlanSchema.parse({ ...executionInput(), bogus: 1 })).toThrow();
    expect(() =>
      ErasureExecutionPlanSchema.parse({
        ...executionInput(),
        coverage: { ...executionInput().coverage, bogus: 1 },
      }),
    ).toThrow();
    expect(() =>
      ErasureExecutionPlanSchema.parse({
        ...executionInput(),
        target_groups: [{ ...executionInput().target_groups[0], bogus: 1 }],
      }),
    ).toThrow();
  });

  it('运行时字段变异不进入承诺：expected_head/时间/hmac 变化，FromBody 重算不变；运行时噪声混入入参被 strict 拒绝', () => {
    const body = makeInitialSlotBody({
      expected_head: { generation: 99, next_event_seq: 999 },
      created_at: '2026-09-21T00:00:00.000Z',
      updated_at: '2026-09-21T00:00:00.000Z',
      hmac: { key_id: 'aaaaaaaa-0000-4000-8000-000000000099', alg: 'gp-erasure-hmac-v1' },
    });
    const bodyH = computeErasurePlanExecutionCommitmentFromBody(body);
    const mutatedRuntime = {
      ...body,
      expected_head: { generation: 7, next_event_seq: 7 },
      created_at: '2026-09-01T00:00:00.000Z',
      updated_at: '2026-09-02T00:00:00.000Z',
      hmac: { key_id: null, alg: null },
    };
    expect(computeErasurePlanExecutionCommitmentFromBody(mutatedRuntime)).toBe(bodyH);
    // 旧探针写法（把 stage_results/expected_head/槽承诺混入承诺函数入参）在 strict 下必须失败
    expect(() =>
      computeErasurePlanExecutionCommitment({
        ...executionInput(),
        stage_results: {},
        expected_head: { generation: 1, next_event_seq: 1 },
        plan_body_commitment: H64_B,
      }),
    ).toThrow();
  });

  it('冻结定位符/策略的合法变异必须改变 execution 承诺', () => {
    const h1 = computeErasurePlanExecutionCommitment(executionInput());
    const variants: Array<[string, Record<string, unknown>]> = [
      ['execution_version', { execution_version: 2 }],
      ['scope_descriptor', { scope_descriptor: { scope_kind: 'single_object', subject_ref: `growth_object:${OID}` } }],
      ['cutoff', { cutoff: { event_seq: 21, generation: 12 } }],
      ['hard_delete', { coverage: { ...executionInput().coverage, hard_delete: false } }],
      [
        'target_groups 定位符',
        {
          target_groups: [
            {
              ...executionInput().target_groups[0],
              event_ids: [EID, 'aaaaaaaa-0000-4000-8000-000000000077'],
            },
            {
              group: 'event_content',
              kinds: ['event_content_bodies', 'event_derived_payloads'],
              object_ids: [],
              expected_count: 0,
              event_ids: [],
              command_keys: [],
              draft_ids: [],
              unlink_instructions: [],
              proposal_ids: [],
              reminder_keys: [],
            },
          ],
        },
      ],
      ['candidate_backup_ids', { candidate_backup_ids: ['backup-2026-09-01'] }],
      ['quarantine_locators', { quarantine_locators: [{ kind: 'dir', ref: 'quarantine/x' }] }],
      ['governance_self_cleanup_event_ids', { governance_self_cleanup_event_ids: [EID] }],
      [
        'preallocated_events 预分配 ID',
        { preallocated_events: preallocated({ business_audit_event_id: 'aaaaaaaa-0000-4000-8000-000000000088' }) },
      ],
      [
        'drafts_plan',
        {
          drafts_plan: {
            mode: 'subset_filter',
            file_present_at_plan: true,
            planned_ids: ['aaaaaaaa-0000-4000-8000-000000000066'],
            unattributed_count: 0,
          },
        },
      ],
      ['unmapped_keys_policy', { unmapped_keys_policy: 'tombstone_all_confirmed' }],
      ['redaction_batch_ids（合法 UUID）', {
        target_groups: [
          executionInput().target_groups[0],
          {
            group: 'event_content', kinds: ['event_content_bodies'], object_ids: [],
            expected_count: 1, event_ids: [EID], command_keys: [], draft_ids: [],
            unlink_instructions: [], proposal_ids: [], reminder_keys: [],
          },
        ],
        redaction_batch_ids: ['aaaaaaaa-0000-4000-8000-000000000077'],
        redaction_batch_changed_counts: [0],
        redaction_changed_event_ids: [],
      }],
      ['business_plan_commitment', { business_plan_commitment: H64_B }],
      ['erasure_request_id', { erasure_request_id: 'aaaaaaaa-0000-4000-8000-000000000099' }],
    ];
    for (const [name, over] of variants) {
      expect(computeErasurePlanExecutionCommitment(executionInput(over)), name).not.toBe(h1);
    }
  });

  it('冻结输入非法值 fail-closed：批大小≠200、批次 ID 非 UUID、未知字段、非法枚举/版本/承诺均抛错', () => {
    const expectThrow = (over: Record<string, unknown>): void => {
      expect(() => computeErasurePlanExecutionCommitment(executionInput(over))).toThrow();
    };
    // 批大小 literal 200（hardening P0-3 探针：201 曾出承诺）
    expectThrow({ redaction_batch_size: 201 });
    expectThrow({ redaction_batch_size: 100 });
    expectThrow({ redaction_batch_size: 0 });
    // 批次 redaction_id 必须全部 UUID
    expectThrow({ redaction_batch_ids: ['not-a-uuid'] });
    expectThrow({ redaction_batch_ids: ['redaction-batch-1'] });
    expectThrow({
      redaction_batch_ids: ['aaaaaaaa-0000-4000-8000-000000000077', 'not-a-uuid'],
    });
    // 未知字段
    expectThrow({ bogus: 1 });
    // 非法枚举/类型
    expectThrow({ unmapped_keys_policy: 'something_else' });
    expectThrow({ archive_purposes: ['not-an-archive-purpose'] });
    expectThrow({ execution_version: -1 });
    expectThrow({ execution_version: 1.5 });
    expectThrow({ erasure_request_id: 'not-a-uuid' });
    expectThrow({ business_plan_commitment: 'bad' });
    expectThrow({ coverage: { ...executionInput().coverage, coverage_matrix_version: '' } });
  });

  it('business 与 execution 是两层不同承诺：业务输入相同则 business 稳定，且两者结果不同', () => {
    const businessInput = {
      object_ids: [OID],
      proposal_ids: [],
      reminder_keys: [],
      unlink: [] as const,
    };
    const b1 = computeErasurePlanCommitment(businessInput);
    const b2 = computeErasurePlanCommitment({ ...businessInput, object_ids: [OID] });
    expect(b1).toBe(b2);
    const exec = executionInput({ business_plan_commitment: b1 });
    const e1 = computeErasurePlanExecutionCommitment(exec);
    expect(e1).not.toBe(b1);
    // 业务集合变化同时改变两层承诺
    const b3 = computeErasurePlanCommitment({ ...businessInput, object_ids: [] });
    expect(b3).not.toBe(b1);
    const e2 = computeErasurePlanExecutionCommitment(executionInput({ business_plan_commitment: b3 }));
    expect(e2).not.toBe(e1);
  });
});

describe('D3b-2 步骤1 hardening：PlanBody 完整前像重算与防篡改', () => {
  it('FromBody 与按冻结字段直接计算一致；assertErasurePlanBodyCommitment 合法体通过', () => {
    const body = makeInitialSlotBody();
    const direct = computeErasurePlanExecutionCommitment(executionPlanFromPlanBody(body));
    expect(computeErasurePlanExecutionCommitmentFromBody(body)).toBe(direct);
    expect(() => assertErasurePlanBodyCommitment(body)).not.toThrow();
    expect(assertErasurePlanBodyCommitment(body).execution_plan_commitment).toBe(direct);
  });

  it('任一冻结字段被改写但不更新存档承诺 → PlanBody parse / assert 均拒绝；同步重算后才合法', () => {
    const body = makeInitialSlotBody();
    const tampered = {
      ...body,
      coverage: { ...body.coverage, hard_delete: true },
    };
    expect(() => ErasurePlanBodySchema.parse(tampered)).toThrow();
    expect(() => assertErasurePlanBodyCommitment(tampered)).toThrow();
    // 直接篡改存档承诺为另一个 64hex 同样拒绝
    expect(() =>
      ErasurePlanBodySchema.parse({ ...body, execution_plan_commitment: H64_B }),
    ).toThrow();
    expect(() =>
      assertErasurePlanBodyCommitment({ ...body, execution_plan_commitment: H64_B }),
    ).toThrow();
    // 冻结字段与承诺同步重算为新值才重新合法——证明闸比对的是内容而非存档哈希。
    // hard_delete=true 的语义合法性（schema cross-field）：archive_plan 必须恰好双 purpose
    // 且均为 revoke_whole——因此先构造合法双 purpose 计划，再同步重算承诺。
    const validHardDeletePlan = [
      {
        purpose: 'gp-legacy-inline-archive',
        action: 'revoke_whole',
        removed_event_ids: [],
        removed_provenance_refs: 0,
        old_key_id: 'key-legacy-1',
        old_ciphertext_sha256: H64,
      },
      {
        purpose: 'gp-migration-provenance',
        action: 'revoke_whole',
        removed_event_ids: [],
        removed_provenance_refs: 0,
        old_key_id: 'key-migration-1',
        old_ciphertext_sha256: H64_B,
      },
    ];
    const recomputed = {
      ...body,
      coverage: { ...body.coverage, hard_delete: true },
      archive_plan: validHardDeletePlan,
    } as unknown as Record<string, unknown>;
    recomputed.execution_plan_commitment = computeErasurePlanExecutionCommitment(
      executionPlanFromPlanBody(recomputed as unknown as ErasurePlanBody),
    );
    expect(() => ErasurePlanBodySchema.parse(recomputed)).not.toThrow();
    // 同步重算后 assert 也必须通过（内容闸语义完整的另一半）
    expect(() => assertErasurePlanBodyCommitment(recomputed as unknown as ErasurePlanBody)).not.toThrow();
  });

  it('完整前像字段缺失即拒绝：execution_version/coverage/drafts_plan/unmapped_keys_policy/批大小/批次 ID', () => {
    const body = makeInitialSlotBody() as unknown as Record<string, unknown>;
    for (const key of [
      'execution_version',
      'coverage',
      'drafts_plan',
      'unmapped_keys_policy',
      'redaction_batch_size',
      'redaction_batch_ids',
      'redaction_batch_changed_counts',
    ]) {
      const stripped = { ...body };
      delete stripped[key];
      expect(() => ErasurePlanBodySchema.parse(stripped), `缺失 ${key}`).toThrow();
    }
    // 批大小/批次 ID 非法值同样拒绝
    expect(() => ErasurePlanBodySchema.parse(makeInitialSlotBody({ redaction_batch_size: 201 }))).toThrow();
    expect(() =>
      ErasurePlanBodySchema.parse(makeInitialSlotBody({ redaction_batch_ids: ['not-a-uuid'] })),
    ).toThrow();
  });

  it('阶段 3 结果的 redaction_id 必须是 UUID（RedactionBatchResultSchema）', () => {
    const prefixBitmap = {
      ...createInitialStageBitmap(),
      business_erased: true,
      events_redacted: true,
    };
    const eventsResult = (redactionId: string) => ({
      completed_at: ISO,
      batches: [
        {
          batch_index: 0,
          redaction_id: redactionId,
          audit_event_ids: [EID],
          changed: 1,
          already_redacted: 0,
          target_omitted: 0,
          nothing: 0,
          head_after: { generation: 11, next_event_seq: 21 },
        },
      ],
      cursor_done: true,
    });
    const stageResults = (redactionId: string) => ({
      ...createInitialStageResults(ISO),
      business_erased: businessErasedResult(),
      events_redacted: eventsResult(redactionId),
    });
    // 合法 UUID 通过（冻结层批次 ID 与结果对齐）
    expect(() =>
      ErasurePlanBodySchema.parse(
        makeInitialSlotBody({
          stage_bitmap: prefixBitmap,
          stage_results: stageResults('aaaaaaaa-0000-4000-8000-000000000077'),
          target_groups: [{
            group: 'event_content', kinds: ['event_content_bodies'], object_ids: [],
            expected_count: 1, event_ids: ['66666666-6666-4666-8666-666666666666'],
            command_keys: [], draft_ids: [], unlink_instructions: [],
            proposal_ids: [], reminder_keys: [],
          }],
          redaction_batch_ids: ['aaaaaaaa-0000-4000-8000-000000000077'],
          redaction_batch_changed_counts: [1],
          redaction_changed_event_ids: ['66666666-6666-4666-8666-666666666666'],
          preallocated_events: preallocated({ redaction_audit_event_ids: [EID] }),
        }),
      ),
    ).not.toThrow();
    // 非 UUID 拒绝
    expect(() =>
      ErasurePlanBodySchema.parse(
        makeInitialSlotBody({
          stage_bitmap: prefixBitmap,
          stage_results: stageResults('redaction-batch-1'),
        }),
      ),
    ).toThrow();
    expect(() =>
      ErasureStageResultsSchema.parse({
        ...createInitialStageResults(ISO),
        events_redacted: eventsResult('not-a-uuid'),
      }),
    ).toThrow();
  });

  it('hardening-5 P0-2：changed_counts 缺项/多项/总和不符/单项超批大小，承诺重算与 PlanBody parse 均拒绝', () => {
    const BID = 'aaaaaaaa-0000-4000-8000-000000000077';
    const audIds = (n: number) => Array.from({ length: n }, (_, k) =>
      'aaaaaaaa-0000-4000-8000-' + String(200 + k).padStart(12, '0'));
    const baseExec = executionPlanFromPlanBody(makeInitialSlotBody());
    const cases: Array<[string, Record<string, unknown>]> = [
      ['缺项（ids=1、counts=0）', { redaction_batch_ids: [BID] }],
      ['多项（ids=0、counts=1）', { redaction_batch_changed_counts: [1] }],
      ['总和不符（counts=2、audits=1）', {
        redaction_batch_ids: [BID], redaction_batch_changed_counts: [2],
        preallocated_events: preallocated({ redaction_audit_event_ids: audIds(1) }),
      }],
      ['单项超批大小（counts=201）', {
        redaction_batch_ids: [BID], redaction_batch_changed_counts: [201],
        preallocated_events: preallocated({ redaction_audit_event_ids: audIds(201) }),
      }],
    ];
    for (const [name, over] of cases) {
      // 承诺重算路径拒绝（在有效 base 上覆盖篡改字段）
      expect(() => computeErasurePlanExecutionCommitment({ ...baseExec, ...over }), name).toThrow();
      // PlanBody 构造（内部现算承诺）拒绝
      expect(() => makeInitialSlotBody(over), name).toThrow();
      // Zod refine 独立拒绝（保留有效存档承诺，仅篡改 counts）
      const valid = makeInitialSlotBody();
      const mal = { ...valid, ...over };
      expect(() => ErasurePlanBodySchema.parse(mal), name).toThrow();
    }
  });
  it('hardening-6 P0-2：counts 绑定 g1 实际批次/changed 切片长度（count=200/末批=2/空批/缺批/expected_count）', () => {
    const TGT = (k: number) => 'bbbbbbbb-0000-4000-8000-' + String(k).padStart(12, '0');
    const AUD = (k: number) => 'cccccccc-0000-4000-8000-' + String(k).padStart(12, '0');
    const BID1 = 'aaaaaaaa-0000-4000-8000-000000000077';
    const BID2 = 'aaaaaaaa-0000-4000-8000-000000000078';
    const g1Group = (ev: string[]) => ({
      group: 'event_content', kinds: ['event_content_bodies'], object_ids: [],
      expected_count: ev.length, event_ids: ev, command_keys: [] as string[], draft_ids: [] as string[],
      unlink_instructions: [] as unknown[], proposal_ids: [] as string[], reminder_keys: [] as string[],
    });
    const build = (ev: string[], changed: string[], counts: number[], audits: string[], bids: string[]) =>
      executionPlanFromPlanBody(makeInitialSlotBody({
        target_groups: [g1Group(ev)],
        redaction_batch_ids: bids, redaction_batch_changed_counts: counts,
        redaction_changed_event_ids: changed,
        preallocated_events: preallocated({ redaction_audit_event_ids: audits }),
      }));
    const g201 = Array.from({ length: 201 }, (_, k) => TGT(k + 1));
    const aud201 = Array.from({ length: 201 }, (_, k) => AUD(k + 1));
    // 正例：1 changed→count1/1审计；201 changed→[200,1]
    expect(() => computeErasurePlanExecutionCommitment(build([TGT(1)],[TGT(1)],[1],[AUD(1)],[BID1]))).not.toThrow();
    expect(() => computeErasurePlanExecutionCommitment(build(g201,g201,[200,1],aud201,[BID1,BID2]))).not.toThrow();
    // ① 1 目标 + count=200 + 200 审计 → 拒绝
    expect(() => computeErasurePlanExecutionCommitment(
      build([TGT(1)],[],[200],Array.from({ length: 200 }, (_, k) => AUD(k + 1)),[BID1]))).toThrow();
    // ② 201 目标末批仅 1、末批 count=2 → 拒绝
    expect(() => computeErasurePlanExecutionCommitment(build(g201,g201,[200,2],aud201,[BID1,BID2]))).toThrow();
    // ③ 多余空批次（g1=1 却 2 批）→ 拒绝
    expect(() => computeErasurePlanExecutionCommitment(
      build([TGT(1)],[TGT(1)],[1,0],[AUD(1)],[BID1,BID2]))).toThrow();
    // ④ 缺失批次（g1=201 却只 1 批）→ 拒绝
    expect(() => computeErasurePlanExecutionCommitment(
      build(g201,g201,[200],aud201.slice(0, 200),[BID1]))).toThrow();
    // ⑤ expected_count 与 event_ids.length 不符 → 拒绝
    const wrongExp = build([TGT(1)],[TGT(1)],[1],[AUD(1)],[BID1]);
    (wrongExp.target_groups[0] as Record<string, unknown>).expected_count = 9;
    expect(() => computeErasurePlanExecutionCommitment(wrongExp)).toThrow();
    // PlanBody 构造路径同样拒绝 case ①
    expect(() => makeInitialSlotBody({
      target_groups: [g1Group([TGT(1)])],
      redaction_batch_ids: [BID1], redaction_batch_changed_counts: [200],
      redaction_changed_event_ids: [],
      preallocated_events: preallocated({ redaction_audit_event_ids: Array.from({ length: 200 }, (_, k) => AUD(k + 1)) }),
    })).toThrow();
  });
  it('hardening-7：缺 event_content 组拒绝；changed ids 逆序/乱序拒绝（保序子序列）', () => {
    const TGT = (k: number) => 'bbbbbbbb-0000-4000-8000-' + String(k).padStart(12, '0');
    const AUD = (k: number) => 'cccccccc-0000-4000-8000-' + String(k).padStart(12, '0');
    const BID1 = 'aaaaaaaa-0000-4000-8000-000000000077';
    const g1Group = (ev: string[]) => ({
      group: 'event_content', kinds: ['event_content_bodies'], object_ids: [],
      expected_count: ev.length, event_ids: ev, command_keys: [] as string[], draft_ids: [] as string[],
      unlink_instructions: [] as unknown[], proposal_ids: [] as string[], reminder_keys: [] as string[],
    });
    // ① 缺 event_content 组（target_groups 为空）→ PlanBody 构造拒绝
    expect(() => makeInitialSlotBody({
      target_groups: [],
      redaction_batch_ids: [], redaction_batch_changed_counts: [],
      redaction_changed_event_ids: [],
      preallocated_events: preallocated({ redaction_audit_event_ids: [] }),
    })).toThrow();
    // ④ changed ids 与 g1 顺序相反 → 拒绝
    expect(() => makeInitialSlotBody({
      target_groups: [g1Group([TGT(1), TGT(2)])],
      redaction_batch_ids: [BID1], redaction_batch_changed_counts: [2],
      redaction_changed_event_ids: [TGT(2), TGT(1)],
      preallocated_events: preallocated({ redaction_audit_event_ids: [AUD(1), AUD(2)] }),
    })).toThrow();
    // 对照正例：同序 changed 两目标 → 不抛
    expect(() => makeInitialSlotBody({
      target_groups: [g1Group([TGT(1), TGT(2)])],
      redaction_batch_ids: [BID1], redaction_batch_changed_counts: [2],
      redaction_changed_event_ids: [TGT(1), TGT(2)],
      preallocated_events: preallocated({ redaction_audit_event_ids: [AUD(1), AUD(2)] }),
    })).not.toThrow();
  });
  it('hardening-7：target_groups 重排/未知组拒绝（顺序冻结）', () => {
    const TGT = (k: number) => 'bbbbbbbb-0000-4000-8000-' + String(k).padStart(12, '0');
    const AUD = (k: number) => 'cccccccc-0000-4000-8000-' + String(k).padStart(12, '0');
    const BID1 = 'aaaaaaaa-0000-4000-8000-000000000077';
    const g0Group = {
      group: 'authoritative_business_content', kinds: ['business_objects'], object_ids: [] as string[],
      expected_count: 0, event_ids: [] as string[], command_keys: [] as string[], draft_ids: [] as string[],
      unlink_instructions: [] as unknown[], proposal_ids: [] as string[], reminder_keys: [] as string[],
    };
    const g1Group = (ev: string[]) => ({
      group: 'event_content', kinds: ['event_content_bodies'], object_ids: [] as string[],
      expected_count: ev.length, event_ids: ev, command_keys: [] as string[], draft_ids: [] as string[],
      unlink_instructions: [] as unknown[], proposal_ids: [] as string[], reminder_keys: [] as string[],
    });
    const mk = (groups: unknown[]) => makeInitialSlotBody({
      target_groups: groups,
      redaction_batch_ids: [BID1], redaction_batch_changed_counts: [2],
      redaction_changed_event_ids: [TGT(1), TGT(2)],
      preallocated_events: preallocated({ redaction_audit_event_ids: [AUD(1), AUD(2)] }),
    });
    expect(() => mk([g1Group([TGT(1), TGT(2)]), g0Group])).toThrow();
    expect(() => mk([{ ...g0Group, group: 'unknown_group' }, g1Group([TGT(1), TGT(2)])])).toThrow();
    expect(() => mk([g0Group, g1Group([TGT(1), TGT(2)])])).not.toThrow();
  });
});

describe('D3b-2 步骤1：请求登记默认 execution_version=0 / 承诺 null', () => {
  it('buildRequestErasure 产出的请求对象与 created 事件携带初始执行版本', () => {
    const { objects, events } = buildRequestErasure({
      subject_ref: 'all-growth',
      scope_kind: 'global',
      target_kinds: ['all'],
    });
    const request = objects[0] as Record<string, unknown>;
    expect(request.execution_version).toBe(0);
    expect(request.execution_plan_commitment).toBeNull();
    // Schema 往返默认值稳定
    const reparsed = ErasureRequestSchema.parse(request) as unknown as Record<string, unknown>;
    expect(reparsed.execution_version).toBe(0);
    expect(reparsed.execution_plan_commitment).toBeNull();
    // created 事件 payload 带 execution_version=0，但承诺不带入事件
    const created = events[0] as unknown as { payload?: Record<string, unknown> };
    expect(created.payload?.execution_version).toBe(0);
    expect(created.payload?.execution_plan_commitment).toBeUndefined();
  });

  it('execution_version 必须非负整数；承诺必须为 Hex64 或 null', () => {
    const base = buildRequestErasure({
      subject_ref: 'all-growth',
      scope_kind: 'global',
      target_kinds: ['all'],
    }).objects[0];
    expect(() => ErasureRequestSchema.parse({ ...base, execution_version: -1 })).toThrow();
    expect(() => ErasureRequestSchema.parse({ ...base, execution_version: 1.2 })).toThrow();
    expect(() =>
      ErasureRequestSchema.parse({ ...base, execution_plan_commitment: 'not-hex' }),
    ).toThrow();
    expect(() =>
      ErasureRequestSchema.parse({ ...base, execution_plan_commitment: H64 }),
    ).not.toThrow();
  });
});

describe('D3b-2 步骤1：journal plan_body_ref 只接受固定 A/B 双槽', () => {
  const journalData = {
    phase: 'prepared' as const,
    erasure_request_id: RID,
    plan_body_commitment: H64,
    plan_body_baseline: 0,
    created_at: ISO,
    updated_at: ISO,
  };

  it('erasure-plan-a.enc / erasure-plan-b.enc 合法；旧名/UUID 后缀/其他槽位拒绝', () => {
    for (const ref of ['erasure-plan-a.enc', 'erasure-plan-b.enc']) {
      const r = parseErasureJournalEvidence(
        { version: 1, data: { ...journalData, plan_body_ref: ref } },
        'file',
      );
      expect(r.ok).toBe(true);
    }
    for (const ref of [
      'erasure-plan.enc',
      `erasure-plan-${RID}.enc`,
      'erasure-plan-c.enc',
      '../erasure-plan-a.enc',
      'txn/erasure-plan-a.enc',
      'erasure-plan-A.enc',
    ]) {
      const r = parseErasureJournalEvidence(
        { version: 1, data: { ...journalData, plan_body_ref: ref } },
        'file',
      );
      expect(r.ok).toBe(false);
    }
  });

  it('hardening P0-1：journal 承诺字段正名 plan_body_commitment；旧字段 plan_commitment 出现即 JOURNAL_UNREADABLE', () => {
    const good = { version: 1, data: { ...journalData, plan_body_ref: 'erasure-plan-a.enc' } };
    expect(parseErasureJournalEvidence(good, 'file').ok).toBe(true);
    // 旧字段名（无论是否同时带新字段）一律 strict 拒绝
    const oldField = {
      version: 1,
      data: { ...journalData, plan_body_ref: 'erasure-plan-a.enc', plan_commitment: H64 },
    };
    const r1 = parseErasureJournalEvidence(oldField, 'file');
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toBe('JOURNAL_UNREADABLE');
    const both = {
      version: 1,
      data: {
        phase: 'prepared' as const,
        erasure_request_id: RID,
        plan_body_ref: 'erasure-plan-a.enc',
        plan_body_commitment: H64,
        plan_commitment: H64,
        created_at: ISO,
        updated_at: ISO,
      },
    };
    const r2 = parseErasureJournalEvidence(both, 'file');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe('JOURNAL_UNREADABLE');
    // 新字段名但值非 hex64 拒绝
    const badHex = {
      version: 1,
      data: { ...journalData, plan_body_ref: 'erasure-plan-a.enc', plan_body_commitment: 'zz' },
    };
    const r3 = parseErasureJournalEvidence(badHex, 'file');
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.reason).toBe('JOURNAL_UNREADABLE');
  });
});

/* ────────────── M4 最终复验：旧四类 workspace_locator 的 PlanBody 兼容读取 ────────────── */

describe('M4 最终复验：旧四类 workspace_locator 的 PlanBody 兼容读取', () => {
  const threadId = '11111111-1111-4111-8111-111111111111';
  const objA = '22222222-2222-4222-8222-222222222222';
  const legacyKinds = [...LEGACY_WORKSPACE_CONTENT_KINDS];
  const counts = { [threadId]: 2 };
  const legacyLocator = {
    kinds: legacyKinds,
    thread_ids: [threadId],
    object_ids: [objA],
    thread_message_counts: counts,
    unlink_instructions: [] as unknown[],
    before_commitment: computeWorkspaceBeforeCommitment({
      kinds: legacyKinds, thread_ids: [threadId], object_ids: [objA],
      thread_message_counts: counts, unlink_instructions: [],
    }),
  };

  it('旧四类 locator 的 PlanBody 通过 ErasurePlanBodySchema 且 execution 承诺可验签', () => {
    const body = makeInitialSlotBody({ workspace_locator: [legacyLocator] });
    expect(() => ErasurePlanBodySchema.parse(body)).not.toThrow();
    expect(assertErasurePlanBodyCommitment(body)).toBeTruthy();
  });

  it('execution 承诺按盘上原形（旧四类）重算，而非按派生五类', () => {
    const body = makeInitialSlotBody({ workspace_locator: [legacyLocator] });
    const viaLegacy = computeErasurePlanExecutionCommitment(executionPlanFromPlanBody(body));
    expect(body.execution_plan_commitment).toBe(viaLegacy);
    const derived = deriveRuntimeWorkspaceLocators([legacyLocator])[0] as Record<string, unknown>;
    const bodyWithDerived = makeInitialSlotBody({ workspace_locator: [derived] });
    expect(computeErasurePlanExecutionCommitment(executionPlanFromPlanBody(bodyWithDerived)))
      .not.toBe(viaLegacy);
  });

  it('只追加第五类而不重算承诺的 locator 被 PlanBody 拒绝（篡改封死）', () => {
    const appended = { ...legacyLocator, kinds: [...legacyKinds, 'source_evidence'] };
    expect(() =>
      ErasurePlanBodySchema.parse(makeInitialSlotBody({ workspace_locator: [appended] })),
    ).toThrow();
  });

  it('新 canonical locator 的 PlanBody 照常通过（新 prepare 只写当前 WORKSPACE_CONTENT_KINDS 全集）', () => {
    const derived = deriveRuntimeWorkspaceLocators([legacyLocator])[0] as Record<string, unknown>;
    // 派生副本的 kinds 必须动态跟随当前 canonical 全集（M4 步 4A 扩到 8 类后应恰为 8 类）
    expect(derived.kinds).toEqual([...WORKSPACE_CONTENT_KINDS]);
    const body = makeInitialSlotBody({ workspace_locator: [derived] });
    expect(() => ErasurePlanBodySchema.parse(body)).not.toThrow();
    expect(assertErasurePlanBodyCommitment(body)).toBeTruthy();
  });

  it('持久化读取口径与能力门同时接受旧四类与当前 canonical locator', () => {
    const derived = deriveRuntimeWorkspaceLocators([legacyLocator])[0] as Record<string, unknown>;
    expect(PersistedWorkspaceLocatorsSchema.safeParse([legacyLocator]).success).toBe(true);
    expect(PersistedWorkspaceLocatorsSchema.safeParse([derived]).success).toBe(true);
    expect(isValidPersistedWorkspaceLocator(legacyLocator)).toBe(true);
    expect(isValidPersistedWorkspaceLocator(derived)).toBe(true);
  });

  it('旧五类 locator（4 类 + source_evidence，承诺按五类重算）可验签并派生当前 canonical', () => {
    // M4 Step 4A 卡面第四部分：source_evidence 加入后、知识三类加入前的落盘形态
    const legacy5Kinds = [...LEGACY5_WORKSPACE_CONTENT_KINDS];
    const legacy5Locator = {
      kinds: legacy5Kinds,
      thread_ids: [threadId],
      object_ids: [objA],
      thread_message_counts: counts,
      unlink_instructions: [] as unknown[],
      before_commitment: computeWorkspaceBeforeCommitment({
        kinds: legacy5Kinds, thread_ids: [threadId], object_ids: [objA],
        thread_message_counts: counts, unlink_instructions: [],
      }),
    };
    // 盘上原形（旧五类）通过持久化口径与能力门
    expect(PersistedWorkspaceLocatorsSchema.safeParse([legacy5Locator]).success).toBe(true);
    expect(isValidPersistedWorkspaceLocator(legacy5Locator)).toBe(true);
    // PlanBody 按盘上原形验签（execution 承诺按旧五类重算）
    const body = makeInitialSlotBody({ workspace_locator: [legacy5Locator] });
    expect(() => ErasurePlanBodySchema.parse(body)).not.toThrow();
    expect(assertErasurePlanBodyCommitment(body)).toBeTruthy();
    const viaLegacy5 = computeErasurePlanExecutionCommitment(executionPlanFromPlanBody(body));
    expect(body.execution_plan_commitment).toBe(viaLegacy5);
    // 派生运行时视图 = 当前 canonical 八类，成员集保持不变
    const derived = deriveRuntimeWorkspaceLocators([legacy5Locator])[0] as Record<string, unknown>;
    expect(derived.kinds).toEqual([...WORKSPACE_CONTENT_KINDS]);
    expect(derived.object_ids).toEqual([objA]);
    expect(derived.thread_ids).toEqual([threadId]);
    expect(isValidPersistedWorkspaceLocator(derived)).toBe(true);
  });
});
