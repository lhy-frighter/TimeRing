/**
 * M3·D1 擦除请求领域命令纯构造测试（语义收口版）。
 * 红线：
 * - 请求状态(request_status=recorded)与执行能力(execution_availability)分离；非 time_range
 *   恒 requires_migration_and_activation（未三层激活只登记），time_range 恒 time_range_policy_v2_unavailable；
 * - erasure_request 属治理域 GovernanceRecord：非成长、也非普通工作空间记录，清对话工作空间不带走它；
 * - 时间切点 cutoff_* 冻结、只覆盖切点之前；'all' 创建时按当前矩阵展开为 expanded_target_kinds 并固定；
 * - 事件审计信封不是擦除目标（只擦 event_content_bodies/event_derived_payloads）；
 * - reason 是可擦除内容体：可空、不进事件；幂等台账最小 tombstone 保留；
 * - 非法 scope/subject/类别被拒，strict 拒绝未知字段。
 */
import { describe, it, expect } from 'vitest';
import {
  buildRequestErasure,
  expandErasureCoverage,
  ERASURE_TARGET_KINDS,
  ERASURE_TARGET_GROUPS,
  ERASURE_ALL_COVERAGE,
  ERASURE_MATRIX_VERSION,
  EXTENDED_ERASURE_COVERAGE_KINDS,
  EXECUTION_REQUIRES_TRIPLE_NOTE,
  EXECUTION_TIME_RANGE_POLICY_V2_NOTE,
  RETAINED_AUDIT_ENVELOPE_FIELDS,
  buildErasureCutoffs,
  ERASURE_CUTOFF_IS_EXCLUSIVE,
} from '../schema/domain-erasure';
import {
  isWorkspaceRecordType,
  isGrowthDomainType,
  isGovernanceRecordType,
} from '../schema/domains';
import { diffErasureCoverageMatrix } from '../schema/erasure-closure';

const UUID = '11111111-1111-4111-8111-111111111111';

function req(extra: Record<string, unknown> = {}) {
  return buildRequestErasure({
    subject_ref: 'conversation_thread:' + UUID,
    scope_kind: 'conversation_thread',
    target_kinds: ['conversation_thread', 'message', 'conversation_turn', 'context_input'],
    cutoff_generation: 3,
    cutoff_event_seq: 12,
    ...extra,
  });
}

describe('三数据域归属', () => {
  it('erasure_request 属治理域：非成长、非工作空间', () => {
    expect(isGovernanceRecordType('erasure_request')).toBe(true);
    expect(isWorkspaceRecordType('erasure_request')).toBe(false);
    expect(isGrowthDomainType('erasure_request')).toBe(false);
  });
  it('对话/情境仍是工作空间，行动仍是成长', () => {
    expect(isWorkspaceRecordType('message')).toBe(true);
    expect(isGovernanceRecordType('message')).toBe(false);
    expect(isGrowthDomainType('action')).toBe(true);
  });
});

describe('请求状态与执行能力分离', () => {
  it('recorded + requires_migration_and_activation（非 time_range），而非 blocked/失败', () => {
    const { objects, events } = req();
    const o = objects[0] as Record<string, unknown>;
    expect(o.request_status).toBe('recorded');
    expect(o.execution_availability).toBe('requires_migration_and_activation');
    expect(o.execution_note).toBe(EXECUTION_REQUIRES_TRIPLE_NOTE);
    expect(o).not.toHaveProperty('erasure_status');
    expect(o.receipt_ref).toBeNull();
    expect(o.completed_at).toBeNull();
    expect(o.target_policy_version).toBe('gp-erasure-v1');
    expect(events[0].event_type).toBe('created');
    expect((events[0].payload as Record<string, unknown>).request_status).toBe('recorded');
    expect((events[0].payload as Record<string, unknown>).execution_availability).toBe(
      'requires_migration_and_activation',
    );
  });

  it('time_range 请求：只登记不执行，availability=time_range_policy_v2_unavailable（Q3）', () => {
    const { objects, events } = buildRequestErasure({
      subject_ref: 'all-growth',
      scope_kind: 'time_range',
      target_kinds: ['all'],
    });
    const o = objects[0] as Record<string, unknown>;
    expect(o.request_status).toBe('recorded');
    expect(o.execution_availability).toBe('time_range_policy_v2_unavailable');
    expect(o.execution_note).toBe(EXECUTION_TIME_RANGE_POLICY_V2_NOTE);
    expect((events[0].payload as Record<string, unknown>).execution_availability).toBe(
      'time_range_policy_v2_unavailable',
    );
  });

  it('hard_delete 只随请求冻结，不改变"已登记"语义', () => {
    const soft = req({ hard_delete: false });
    expect((soft.objects[0] as Record<string, unknown>).request_status).toBe('recorded');
    expect((soft.objects[0] as Record<string, unknown>).hard_delete).toBe(false);
  });
});

describe('时间边界与矩阵冻结', () => {
  it('冻结 cutoff_generation / cutoff_event_seq', () => {
    const o = req().objects[0] as Record<string, unknown>;
    expect(o.cutoff_generation).toBe(3);
    expect(o.cutoff_event_seq).toBe(12);
    expect(o.requested_at).toBeTruthy();
  });

  it("'all' 创建时按当前矩阵展开并固定 expanded_target_kinds，原始选择保留", () => {
    const { objects } = req({ target_kinds: ['all'] });
    const o = objects[0] as Record<string, unknown>;
    expect(o.target_kinds).toEqual(['all']);
    // D3b-6-3：'all' 展开 = v1 矩阵（ERASURE_ALL_COVERAGE）+ v0.2.1 扩展位置
    // （EXTENDED_ERASURE_COVERAGE_KINDS），去重保序。此前只展开 v1 的 15 类，
    // 导致 hard_delete 请求恒被 diffErasureCoverageMatrix 判 requiresReconfirm
    // ⇒ UI 确认按钮永不渲染 ⇒ hard 产品链不可达。
    expect(o.expanded_target_kinds).toEqual(expandErasureCoverage(['all']));
    expect(o.expanded_target_kinds).toEqual(expect.arrayContaining(ERASURE_ALL_COVERAGE));
    expect(o.expanded_target_kinds).toEqual(
      expect.arrayContaining(EXTENDED_ERASURE_COVERAGE_KINDS));
    expect(o.coverage_matrix_version).toBe(ERASURE_MATRIX_VERSION);
  });

  it('展开去重保序', () => {
    expect(expandErasureCoverage(['message', 'message', 'draft'])).toEqual(['message', 'draft']);
    expect(expandErasureCoverage(['all'])).toEqual(expandErasureCoverage(['all']));
    // 'all' 必须同时覆盖 v1 与扩展组，且与 hard_delete 矩阵要求无差异
    const all = expandErasureCoverage(['all']);
    expect(all).toEqual(expect.arrayContaining(ERASURE_ALL_COVERAGE));
    expect(all).toEqual(expect.arrayContaining(EXTENDED_ERASURE_COVERAGE_KINDS));
    const diff = diffErasureCoverageMatrix({ expandedTargetKinds: all, hardDelete: true });
    expect(diff.requiresReconfirm).toBe(false);
    expect(diff.missingKinds).toEqual([]);
  });
});

describe('buildErasureCutoffs 排他切点（final-invariant-fix 封板 off-by-one）', () => {
  it('generation=10 时 cutoff_generation=11（+1），event 切点仍取 next_event_seq', () => {
    const c = buildErasureCutoffs({ generation: 10, next_event_seq: 20 });
    expect(c.cutoff_generation).toBe(11);
    expect(c.cutoff_event_seq).toBe(20);
    expect(ERASURE_CUTOFF_IS_EXCLUSIVE).toBe(true);
  });

  it('严格小于：请求前世代 10 在范围内，请求自身 11 与之后 12 都不在', () => {
    const c = buildErasureCutoffs({ generation: 10, next_event_seq: 20 });
    const genInRange = (g: number) => g < c.cutoff_generation;
    expect(genInRange(10)).toBe(true); // 请求前最后一个已存在世代必须覆盖
    expect(genInRange(11)).toBe(false); // 请求自身提交后的世代=cutoff，排除
    expect(genInRange(12)).toBe(false); // 之后新世代排除
  });

  it('事件侧行为不变：seq 19 在范围内，next_event_seq=20 自身及之后不在', () => {
    const c = buildErasureCutoffs({ generation: 10, next_event_seq: 20 });
    const seqInRange = (seq: number) => seq < c.cutoff_event_seq;
    expect(seqInRange(19)).toBe(true);
    expect(seqInRange(20)).toBe(false);
    expect(seqInRange(21)).toBe(false);
  });

  it('空账本头 {0,0} → event 切点 0、世代切点 1（请求自身仍被排除）', () => {
    const c = buildErasureCutoffs({ generation: 0, next_event_seq: 0 });
    expect(c).toEqual({ cutoff_event_seq: 0, cutoff_generation: 1 });
    expect(0 < c.cutoff_event_seq).toBe(false);
  });

  it('安全整数上限保护：generation 达 MAX_SAFE_INTEGER 时 fail-closed，不静默溢出', () => {
    expect(() => buildErasureCutoffs({ generation: Number.MAX_SAFE_INTEGER, next_event_seq: 0 })).toThrow();
    expect(() => buildErasureCutoffs({ generation: -1, next_event_seq: 0 })).toThrow();
    expect(() => buildErasureCutoffs({ generation: 1.5, next_event_seq: 0 })).toThrow();
    expect(() => buildErasureCutoffs({ generation: 0, next_event_seq: -1 })).toThrow();
    expect(() => buildErasureCutoffs({ generation: 0, next_event_seq: 1.2 })).toThrow();
  });
});

describe('事件信封不是擦除目标 / reason 可擦除', () => {
  it('矩阵只含 event_content_bodies / event_derived_payloads，不含笼统 event_envelope', () => {
    expect(ERASURE_TARGET_KINDS).toContain('event_content_bodies');
    expect(ERASURE_TARGET_KINDS).toContain('event_derived_payloads');
    expect(ERASURE_TARGET_KINDS).not.toContain('event_envelope');
    // 最小审计信封字段保留
    for (const f of ['event_id', 'sequence', 'event_type', 'occurred_at', 'erased_marker', 'tombstone_ref']) {
      expect(RETAINED_AUDIT_ENVELOPE_FIELDS).toContain(f);
    }
    // 矩阵按域分组且每组非空
    expect(Object.keys(ERASURE_TARGET_GROUPS).length).toBeGreaterThanOrEqual(9);
    for (const g of Object.values(ERASURE_TARGET_GROUPS)) expect(g.kinds.length).toBeGreaterThan(0);
  });

  it('reason 可空、标记为 erasable_body，且不进事件 payload', () => {
    expect((req().objects[0] as Record<string, unknown>).reason).toBeNull();
    const w = req({ reason: '私密理由 SECRET' });
    const o = w.objects[0] as Record<string, unknown>;
    expect(o.reason).toBe('私密理由 SECRET');
    expect(o.reason_storage).toBe('erasable_body');
    expect(JSON.stringify(w.events[0].payload)).not.toContain('SECRET');
  });
});

describe('D3b 覆盖登记', () => {
  it('覆盖对话/情境/备份/索引/幂等台账/内容体/外部残留/治理可擦除内容', () => {
    for (const k of [
      'growth_object', 'content_body', 'message', 'conversation_thread', 'conversation_turn',
      'context_input', 'draft', 'derived_index', 'backup', 'export_cache',
      'idempotency_ledger', 'governance_record', 'external_residue',
    ]) {
      expect(ERASURE_TARGET_KINDS).toContain(k);
    }
  });
});

describe('输入校验', () => {
  it('target_kinds 至少一类', () => {
    expect(() => buildRequestErasure({ subject_ref: 'all-growth', scope_kind: 'global', target_kinds: [] })).toThrow();
  });
  it('非法 target 类别被拒', () => {
    expect(() => req({ target_kinds: ['not_a_place'] })).toThrow();
  });
  it('single_object 的 subject_ref 必须是 <type>:<uuid>', () => {
    expect(() =>
      buildRequestErasure({ subject_ref: '随便', scope_kind: 'single_object', target_kinds: ['message'] }),
    ).toThrow();
    const ok = buildRequestErasure({
      subject_ref: 'message:' + UUID, scope_kind: 'single_object', target_kinds: ['message'],
    });
    expect(ok.objects[0].type).toBe('erasure_request');
  });
  it('strict：未知字段被拒', () => {
    expect(() => req({ erase_now: true })).toThrow();
  });
  it('global 范围接受描述符 subject_ref', () => {
    const o = buildRequestErasure({
      subject_ref: 'all-growth', scope_kind: 'global', target_kinds: ['all'],
    }).objects[0] as Record<string, unknown>;
    expect(o.scope_kind).toBe('global');
  });
});
