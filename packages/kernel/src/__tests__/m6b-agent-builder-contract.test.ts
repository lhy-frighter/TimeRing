import { describe, expect, it } from 'vitest';
import {
  BUILDER_RUN_TICKET_MAX_TTL_MS,
  BUILDER_RUN_TICKET_VERSION,
  BUILDER_WORKER_TOOL_NAMES,
  BuilderRunTicketSchema,
  computeBuilderJobCommitment,
  computeWorkerEngineCommitment,
  validateBuilderTicketConsumption,
  type BuilderRunTicket,
} from '../services/builder-run-ticket';

const TICKET_ID = '22222222-2222-4222-8222-222222222222';
const RUN_ID = 'm6b2-test-0001';
const COMMIT = 'b'.repeat(40);
const SHA = 'c'.repeat(64);
const ISO_ISSUED = '2026-11-20T00:00:00.000Z';
const ISO_EXPIRES = '2026-11-20T00:09:00.000Z'; // 9 分钟 < 10 分钟上限

function makeTicketRaw(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: BUILDER_RUN_TICKET_VERSION,
    ticket_id: TICKET_ID,
    run_id: RUN_ID,
    job_commitment: SHA,
    source_snapshot_commit: COMMIT,
    allowed_paths: ['src/normalize.mjs'],
    test_plan_id: 'node_test_normalizer_v1',
    worker_engine_commitment: SHA,
    tool_allowlist: [...BUILDER_WORKER_TOOL_NAMES],
    issued_at: ISO_ISSUED,
    expires_at: ISO_EXPIRES,
    consumed_at: null,
    ...over,
  };
}

function makeTicket(over: Partial<BuilderRunTicket> = {}): BuilderRunTicket {
  return BuilderRunTicketSchema.parse(makeTicketRaw(over as Record<string, unknown>));
}

function makeProof(over: Record<string, unknown> = {}) {
  return {
    run_id: RUN_ID,
    job_commitment: SHA,
    source_snapshot_commit: COMMIT,
    worker_engine_commitment: SHA,
    allowed_paths: ['src/normalize.mjs'],
    tool_allowlist: [...BUILDER_WORKER_TOOL_NAMES],
    ...over,
  } as const;
}

const NOW_MS = Date.parse(ISO_ISSUED) + 1000;

describe('M6B-2 builder run ticket contract', () => {
  it('接受形状正确的一次性运行票据', () => {
    const ticket = makeTicket();
    expect(ticket.version).toBe('gp-builder-run-ticket-v1');
    expect(ticket.consumed_at).toBeNull();
  });

  it('拒绝未知字段与错误版本（strict）', () => {
    expect(
      BuilderRunTicketSchema.safeParse({ ...makeTicket(), worker_pid: 4242 }).success,
    ).toBe(false);
    expect(
      BuilderRunTicketSchema.safeParse({ ...makeTicket(), version: 'gp-builder-run-ticket-v0' })
        .success,
    ).toBe(false);
  });

  it('TTL 超过 10 分钟上限被拒绝', () => {
    const tooLong = makeTicketRaw({
      expires_at: new Date(Date.parse(ISO_ISSUED) + BUILDER_RUN_TICKET_MAX_TTL_MS + 1).toISOString(),
    });
    expect(BuilderRunTicketSchema.safeParse(tooLong).success).toBe(false);
  });

  it('issued_at 晚于等于 expires_at 被拒绝', () => {
    expect(
      BuilderRunTicketSchema.safeParse(makeTicketRaw({ expires_at: ISO_ISSUED })).success,
    ).toBe(false);
  });

  it('票据绑定路径必须是安全相对路径且不得是控制面', () => {
    expect(
      BuilderRunTicketSchema.safeParse(makeTicketRaw({ allowed_paths: ['../escape.mjs'] })).success,
    ).toBe(false);
    expect(
      BuilderRunTicketSchema.safeParse(makeTicketRaw({ allowed_paths: ['C:/abs/path.mjs'] })).success,
    ).toBe(false);
    expect(
      BuilderRunTicketSchema.safeParse(
        makeTicketRaw({ allowed_paths: ['test/normalize.test.mjs'] }),
      ).success,
    ).toBe(true); // 形状合法；测试文件不可读由 Worker 工具门与注册表负责
    expect(
      BuilderRunTicketSchema.safeParse(makeTicketRaw({ allowed_paths: ['.git/config'] })).success,
    ).toBe(false);
  });

  it('工具白名单只允许三种 Worker 交互', () => {
    expect(
      BuilderRunTicketSchema.safeParse(
        makeTicketRaw({ tool_allowlist: ['read_file', 'apply_patch'] }),
      ).success,
    ).toBe(false);
    expect(
      BuilderRunTicketSchema.safeParse(makeTicketRaw({ tool_allowlist: [] })).success,
    ).toBe(true);
  });

  it('job 承诺对绑定字段敏感且与键序无关', () => {
    const base = computeBuilderJobCommitment({
      run_id: RUN_ID,
      fixture_id: 'm6b-normalizer',
      task_id: 'fix_normalize_whitespace',
      source_snapshot_commit: COMMIT,
      allowed_paths: ['src/normalize.mjs'],
      test_plan_id: 'node_test_normalizer_v1',
    });
    const reordered = computeBuilderJobCommitment({
      test_plan_id: 'node_test_normalizer_v1',
      allowed_paths: ['src/normalize.mjs'],
      source_snapshot_commit: COMMIT,
      task_id: 'fix_normalize_whitespace',
      fixture_id: 'm6b-normalizer',
      run_id: RUN_ID,
    });
    expect(base).toBe(reordered);
    expect(
      computeBuilderJobCommitment({
        run_id: 'm6b2-other-0002',
        fixture_id: 'm6b-normalizer',
        task_id: 'fix_normalize_whitespace',
        source_snapshot_commit: COMMIT,
        allowed_paths: ['src/normalize.mjs'],
        test_plan_id: 'node_test_normalizer_v1',
      }),
    ).not.toBe(base);
    expect(
      computeBuilderJobCommitment({
        run_id: RUN_ID,
        fixture_id: 'm6b-normalizer',
        task_id: 'fix_normalize_whitespace',
        source_snapshot_commit: 'c'.repeat(40),
        allowed_paths: ['src/normalize.mjs'],
        test_plan_id: 'node_test_normalizer_v1',
      }),
    ).not.toBe(base);
  });

  it('worker 引擎承诺与文件顺序无关、对内容敏感', () => {
    const a = { path: 'pi-builder-worker-entry.cjs', sha256: SHA };
    const b = { path: 'agent-builder-protocol.cjs', sha256: 'd'.repeat(64) };
    expect(computeWorkerEngineCommitment([a, b])).toBe(computeWorkerEngineCommitment([b, a]));
    expect(computeWorkerEngineCommitment([a])).not.toBe(computeWorkerEngineCommitment([a, b]));
    expect(computeWorkerEngineCommitment([{ ...a, sha256: 'e'.repeat(64) }])).not.toBe(
      computeWorkerEngineCommitment([a]),
    );
  });

  it('消费校验：有效票据放行', () => {
    const verdict = validateBuilderTicketConsumption(
      makeTicket(),
      makeProof(),
      { nowMs: NOW_MS, state: 'active' },
    );
    expect(verdict).toEqual({ ok: true });
  });

  it('消费校验：过期与未生效票据拒绝', () => {
    const expired = validateBuilderTicketConsumption(
      makeTicket(),
      makeProof(),
      { nowMs: Date.parse(ISO_EXPIRES) + 1, state: 'active' },
    );
    expect(expired).toMatchObject({ ok: false, code: 'ERR_BUILDER_TICKET_EXPIRED' });
    const future = validateBuilderTicketConsumption(
      BuilderRunTicketSchema.parse(makeTicketRaw({ issued_at: '2026-11-20T00:00:30.000Z', expires_at: '2026-11-20T00:09:30.000Z' })),
      makeProof(),
      { nowMs: NOW_MS, state: 'active' },
    );
    expect(future).toMatchObject({ ok: false, code: 'ERR_BUILDER_TICKET_EXPIRED' });
  });

  it('消费校验：已消费与已作废票据拒绝（一次性 + 不可重放）', () => {
    const consumed = validateBuilderTicketConsumption(
      makeTicket({ consumed_at: ISO_ISSUED }),
      makeProof(),
      { nowMs: NOW_MS, state: 'consumed' },
    );
    expect(consumed).toMatchObject({ ok: false, code: 'ERR_BUILDER_TICKET_ALREADY_CONSUMED' });
    const voided = validateBuilderTicketConsumption(
      makeTicket(),
      makeProof(),
      { nowMs: NOW_MS, state: 'voided' },
    );
    expect(voided).toMatchObject({ ok: false, code: 'ERR_BUILDER_TICKET_VOIDED' });
  });

  it('消费校验：错 run / 错 job / 错基线 / 错引擎 / 错白名单全部拒绝', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ run_id: 'm6b2-other-0002' }, 'ERR_BUILDER_TICKET_RUN_MISMATCH'],
      [{ job_commitment: 'f'.repeat(64) }, 'ERR_BUILDER_TICKET_JOB_MISMATCH'],
      [{ allowed_paths: ['src/other.mjs'] }, 'ERR_BUILDER_TICKET_JOB_MISMATCH'],
      [{ tool_allowlist: ['read_file'] }, 'ERR_BUILDER_TICKET_JOB_MISMATCH'],
      [{ source_snapshot_commit: 'c'.repeat(40) }, 'ERR_BUILDER_TICKET_BASELINE_MISMATCH'],
      [{ worker_engine_commitment: 'f'.repeat(64) }, 'ERR_BUILDER_TICKET_ENGINE_MISMATCH'],
    ];
    for (const [over, code] of cases) {
      const verdict = validateBuilderTicketConsumption(
        makeTicket(),
        makeProof(over),
        { nowMs: NOW_MS, state: 'active' },
      );
      expect(verdict).toMatchObject({ ok: false, code });
    }
  });
});
