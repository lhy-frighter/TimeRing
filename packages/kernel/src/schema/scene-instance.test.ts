/**
 * 第二阶段第 2 段：长期场景实例与运行摘要状态机单测（契约 docs/SCENE-INSTANCE-CONTRACT.md v1）。
 */
import { describe, expect, it } from 'vitest';
import {
  SCENE_RUN_SUMMARIES_PER_INSTANCE_MAX,
  SceneStoreFileEnvelopeSchema,
  SceneInstanceError,
  applySceneInstanceClose,
  applySceneInstanceEnter,
  applySceneInstancePause,
  applySceneInstanceResume,
  applySceneInstanceUpdate,
  applySceneRunSummaryFinish,
  applySceneRunSummaryInterrupt,
  applySceneRunSummaryScope,
  buildSceneInstanceCreate,
  buildSceneRunSummary,
  canonicalSceneInstanceKey,
  isSceneInstanceUsable,
  isSceneRunSummaryTerminal,
  selectRetainedRunSummaries,
} from './scene-instance';
import type { SceneInstance, SceneRunSummary } from './scene-instance';

const NOW = '2026-11-25T03:00:00.000Z';
const T1 = '2026-11-25T03:05:00.000Z';
const T2 = '2026-11-25T03:10:00.000Z';
const T3 = '2026-11-25T03:15:00.000Z';
const IID = '11111111-1111-4111-8111-111111111111';
const IID2 = '22222222-2222-4222-8222-222222222222';
const DOC = '33333333-3333-4333-8333-333333333333';
const SID = '55555555-5555-4555-8555-555555555555';
const AID = '66666666-6666-4666-8666-666666666666';

function create(overrides: Record<string, unknown> = {}): SceneInstance {
  return buildSceneInstanceCreate({
    instance_id: IID,
    title: '数学建模长期练习',
    purpose: 'knowledge_review',
    goal_text: '每周固定推进一次建模练习并留下复盘。',
    created_at: NOW,
    ...overrides,
  });
}

function runningSummary(overrides: Record<string, unknown> = {}): SceneRunSummary {
  return buildSceneRunSummary({
    summary_id: SID,
    instance_id: IID,
    run_id: 'run-1',
    run_kind: 'agent_run',
    started_at: NOW,
    scope_summary: {
      request_digest: 'abcdef0123456789',
      capability_ids: ['builtin.deterministic-filter'],
      material_count: 2,
      selection_commitment: 'commit-0001',
      projection_commitment: 'proj-0001',
    },
    ...overrides,
  });
}

describe('SceneInstance Create', () => {
  it('构造 draft 初态：revision=1、entry_count=0、change_log 恰一条 create', () => {
    const s = create();
    expect(s.phase).toBe('draft');
    expect(s.revision).toBe(1);
    expect(s.entry_count).toBe(0);
    expect(s.last_entered_at).toBeNull();
    expect(s.change_log).toHaveLength(1);
    expect(s.change_log[0]).toMatchObject({ seq: 1, intent: 'create', actor: 'user' });
    expect(s.outcome_refs).toEqual({ action_ids: [], reflection_ids: [], knowledge_ids: [] });
    expect(s.cadence).toEqual({ enabled: false, kind: 'manual', weekday: null, note: '' });
  });

  it('未知字段拒绝（strict）', () => {
    expect(() => create({ sneaky: 1 })).toThrow();
  });

  it('空标题拒绝、purpose 必须枚举内', () => {
    expect(() => create({ title: '   ' })).toThrow();
    expect(() => create({ purpose: 'unknown' })).toThrow();
  });

  it('实例无 TTL：记录里没有 expires_at 字段', () => {
    expect(Object.keys(create())).not.toContain('expires_at');
  });
});

describe('SceneInstance Update', () => {
  it('覆盖 title/goal_text、追加资料授权去重、revision+1、change_log seq=2', () => {
    const s = create();
    const next = applySceneInstanceUpdate(s, {
      instance_id: IID,
      base_revision: 1,
      goal_text: '改成每周两次。',
      append_material_authorizations: [
        { document_id: DOC, authorized_at: T1, source_digest: 'digest-a' },
        { document_id: DOC, authorized_at: T1, source_digest: 'digest-a' },
      ],
      at: T1,
      detail: '补充资料',
    });
    expect(next.revision).toBe(2);
    expect(next.goal_text).toBe('改成每周两次。');
    expect(next.material_authorizations).toHaveLength(1);
    expect(next.change_log).toHaveLength(2);
    expect(next.change_log[1]).toMatchObject({ seq: 2, intent: 'update' });
    expect(next.change_log[1]!.fields).toContain('material_authorizations');
  });

  it('空更新返回原对象且不推进 revision', () => {
    const s = create();
    const next = applySceneInstanceUpdate(s, { instance_id: IID, base_revision: 1, at: T1 });
    expect(next).toBe(s);
    expect(next.revision).toBe(1);
  });

  it('base_revision 不符 → ERR_SCENE_INSTANCE_REVISION_CONFLICT', () => {
    const s = create();
    try {
      applySceneInstanceUpdate(s, { instance_id: IID, base_revision: 9, at: T1, title: 'x' });
      throw new Error('should throw');
    } catch (err) {
      expect((err as SceneInstanceError).code).toBe('ERR_SCENE_INSTANCE_REVISION_CONFLICT');
    }
  });

  it('能力版本引用按 capability_id 去重（先到者保留）', () => {
    const s = create({
      capability_bindings: [{ capability_id: 'builtin.local-search', capability_version: '1.0.0', bound_at: NOW }],
    });
    const next = applySceneInstanceUpdate(s, {
      instance_id: IID,
      base_revision: 1,
      append_capability_bindings: [
        { capability_id: 'builtin.local-search', capability_version: '9.9.9', bound_at: T1 },
        { capability_id: 'builtin.knowledge-preview', capability_version: '1.0.0', bound_at: T1 },
      ],
      at: T1,
    });
    expect(next.capability_bindings).toHaveLength(2);
    expect(next.capability_bindings[0]!.capability_version).toBe('1.0.0');
  });

  it('追加成果引用去重合并', () => {
    const s = create();
    const next = applySceneInstanceUpdate(s, {
      instance_id: IID,
      base_revision: 1,
      append_outcome_refs: { action_ids: [AID, AID] },
      at: T1,
    });
    expect(next.outcome_refs.action_ids).toEqual([AID]);
  });
});

describe('SceneInstance Enter / Pause / Resume / Close', () => {
  it('Enter：draft → active，entry_count+1，last_entered_at 记录', () => {
    const s = create();
    const next = applySceneInstanceEnter(s, { instance_id: IID, base_revision: 1, at: T1 });
    expect(next.phase).toBe('active');
    expect(next.entry_count).toBe(1);
    expect(next.last_entered_at).toBe(T1);
    expect(next.change_log[1]).toMatchObject({ intent: 'enter', fields: ['phase', 'last_entered_at'] });
    expect(isSceneInstanceUsable(next)).toBe(true);
  });

  it('Enter 再进入：active 保持，entry_count 递增（重开需重新授权可观测）', () => {
    const s1 = applySceneInstanceEnter(create(), { instance_id: IID, base_revision: 1, at: T1 });
    const s2 = applySceneInstanceEnter(s1, { instance_id: IID, base_revision: 2, at: T2 });
    expect(s2.phase).toBe('active');
    expect(s2.entry_count).toBe(2);
    expect(s2.last_entered_at).toBe(T2);
  });

  it('Pause：active → paused，不可用；暂停中 Enter 被拒', () => {
    const active = applySceneInstanceEnter(create(), { instance_id: IID, base_revision: 1, at: T1 });
    const paused = applySceneInstancePause(active, { instance_id: IID, base_revision: 2, at: T2, reason: '先停一下' });
    expect(paused.phase).toBe('paused');
    expect(isSceneInstanceUsable(paused)).toBe(false);
    try {
      applySceneInstanceEnter(paused, { instance_id: IID, base_revision: 3, at: T3 });
      throw new Error('should throw');
    } catch (err) {
      expect((err as SceneInstanceError).code).toBe('ERR_SCENE_INSTANCE_PHASE');
    }
  });

  it('Pause 在 draft 上被拒（ERR_SCENE_INSTANCE_PHASE）', () => {
    try {
      applySceneInstancePause(create(), { instance_id: IID, base_revision: 1, at: T1 });
      throw new Error('should throw');
    } catch (err) {
      expect((err as SceneInstanceError).code).toBe('ERR_SCENE_INSTANCE_PHASE');
    }
  });

  it('Resume：paused → active，不自动恢复授权（entry_count 不变）', () => {
    const active = applySceneInstanceEnter(create(), { instance_id: IID, base_revision: 1, at: T1 });
    const paused = applySceneInstancePause(active, { instance_id: IID, base_revision: 2, at: T2 });
    const resumed = applySceneInstanceResume(paused, { instance_id: IID, base_revision: 3, at: T3 });
    expect(resumed.phase).toBe('active');
    expect(resumed.entry_count).toBe(1);
    expect(resumed.change_log[resumed.change_log.length - 1]).toMatchObject({ intent: 'resume' });
  });

  it('Close：清空目标与资料授权、保留能力引用与成果引用、幂等', () => {
    const withRefs = applySceneInstanceUpdate(
      create({
        material_authorizations: [{ document_id: DOC, authorized_at: NOW, source_digest: 'digest-a' }],
        capability_bindings: [{ capability_id: 'builtin.local-search', capability_version: '1.0.0', bound_at: NOW }],
      }),
      { instance_id: IID, base_revision: 1, append_outcome_refs: { action_ids: [AID] }, at: T1 },
    );
    const closed = applySceneInstanceClose(withRefs, { instance_id: IID, base_revision: 2, at: T2, reason: '告一段落' });
    expect(closed.existing).toBe(false);
    expect(closed.instance.phase).toBe('closed');
    expect(closed.instance.goal_text).toBe('');
    expect(closed.instance.material_authorizations).toEqual([]);
    expect(closed.instance.capability_bindings).toHaveLength(1);
    expect(closed.instance.outcome_refs.action_ids).toEqual([AID]);
    expect(closed.instance.closed_at).toBe(T2);
    expect(closed.instance.close_reason).toBe('告一段落');
    const again = applySceneInstanceClose(closed.instance, { instance_id: IID, base_revision: 999, at: T3 });
    expect(again.existing).toBe(true);
    expect(again.instance).toBe(closed.instance);
  });

  it('已关闭实例拒绝任何变更（ERR_SCENE_INSTANCE_CLOSED）', () => {
    const closed = applySceneInstanceClose(create(), { instance_id: IID, base_revision: 1, at: T1 }).instance;
    try {
      applySceneInstanceUpdate(closed, { instance_id: IID, base_revision: 2, at: T2, title: 'x' });
      throw new Error('should throw');
    } catch (err) {
      expect((err as SceneInstanceError).code).toBe('ERR_SCENE_INSTANCE_CLOSED');
    }
  });
});

describe('SceneStore 单一权威文件信封与规范化', () => {
  it('信封 strict：schema_version 必须 1、未知键拒绝、run_summaries 默认空', () => {
    expect(() => SceneStoreFileEnvelopeSchema.parse({ schema_version: 2, instances: [] })).toThrow();
    expect(() => SceneStoreFileEnvelopeSchema.parse({ schema_version: 1, instances: [], extra: 1 })).toThrow();
    const ok = SceneStoreFileEnvelopeSchema.parse({ schema_version: 1, instances: [create()] });
    expect(ok.instances).toHaveLength(1);
    expect(ok.run_summaries).toEqual([]);
  });

  it('规范化键按 ID 排序且不含 revision/change_log（跨版本可比）', () => {
    const a = create();
    const b = applySceneInstanceUpdate(a, { instance_id: IID, base_revision: 1, title: '改名', at: T1 });
    const keyA = canonicalSceneInstanceKey(a);
    expect(keyA).not.toContain('revision');
    expect(keyA).not.toContain('change_log');
    expect(canonicalSceneInstanceKey(b)).not.toBe(keyA);
  });
});

describe('SceneRunSummary Start / Finish', () => {
  it('Start：status=running、ended_at=null、receipt 不可用', () => {
    const s = runningSummary();
    expect(s.status).toBe('running');
    expect(s.ended_at).toBeNull();
    expect(s.receipt_available).toBe(false);
    expect(isSceneRunSummaryTerminal(s)).toBe(false);
  });

  it('Finish：running → completed，写回执与结束时间', () => {
    const started = runningSummary();
    const done = applySceneRunSummaryFinish(started, {
      summary_id: SID,
      status: 'completed',
      ended_at: T1,
      steps: 4,
      receipt_available: true,
      receipt_id: 'rcp-1',
    });
    expect(done.existing).toBe(false);
    expect(done.summary.status).toBe('completed');
    expect(done.summary.ended_at).toBe(T1);
    expect(done.summary.receipt_available).toBe(true);
    expect(isSceneRunSummaryTerminal(done.summary)).toBe(true);
  });

  it('同终态重放幂等（existing:true 且对象不变）', () => {
    const started = runningSummary();
    const done = applySceneRunSummaryFinish(started, {
      summary_id: SID,
      status: 'cancelled',
      ended_at: T1,
    }).summary;
    const again = applySceneRunSummaryFinish(done, { summary_id: SID, status: 'cancelled', ended_at: T2 });
    expect(again.existing).toBe(true);
    expect(again.summary).toBe(done);
  });

  it('迟到结果不得覆盖已确认终态（ERR_SCENE_RUN_ALREADY_SETTLED）', () => {
    const cancelled = applySceneRunSummaryFinish(runningSummary(), {
      summary_id: SID,
      status: 'cancelled',
      ended_at: T1,
    }).summary;
    try {
      applySceneRunSummaryFinish(cancelled, { summary_id: SID, status: 'completed', ended_at: T2, steps: 3 });
      throw new Error('should throw');
    } catch (err) {
      expect((err as SceneInstanceError).code).toBe('ERR_SCENE_RUN_ALREADY_SETTLED');
    }
  });

  it('非终态结算被拒（ERR_SCENE_RUN_STATUS_INVALID）', () => {
    try {
      applySceneRunSummaryFinish(runningSummary(), { summary_id: SID, status: 'running', ended_at: T1 });
      throw new Error('should throw');
    } catch (err) {
      expect((err as SceneInstanceError).code).toBe('ERR_SCENE_RUN_STATUS_INVALID');
    }
  });

  it('冷重启：running → interrupted，并给用户可读说明；已结算原样返回', () => {
    const started = runningSummary();
    const interrupted = applySceneRunSummaryInterrupt(started, { at: T2 });
    expect(interrupted.existing).toBe(false);
    expect(interrupted.summary.status).toBe('interrupted');
    expect(interrupted.summary.ended_at).toBe(T2);
    expect(interrupted.summary.note).toContain('中断');
    const settled = applySceneRunSummaryFinish(started, {
      summary_id: SID,
      status: 'completed',
      ended_at: T1,
    }).summary;
    const noop = applySceneRunSummaryInterrupt(settled, { at: T2 });
    expect(noop.existing).toBe(true);
    expect(noop.summary).toBe(settled);
  });

  it('摘要随实例同档：信封可同时容纳实例与摘要，未知键仍拒绝', () => {
    expect(() =>
      SceneStoreFileEnvelopeSchema.parse({ schema_version: 1, instances: [], run_summaries: [], extra: 1 }),
    ).toThrow();
    const ok = SceneStoreFileEnvelopeSchema.parse({
      schema_version: 1,
      instances: [create()],
      run_summaries: [runningSummary()],
    });
    expect(ok.run_summaries).toHaveLength(1);
  });
});

describe('selectRetainedRunSummaries', () => {
  it('按实例分组，只保留最新 max 条（淘汰最旧）', () => {
    const mk = (id: string, instance: string, at: string): SceneRunSummary =>
      buildSceneRunSummary({
        summary_id: id,
        instance_id: instance,
        run_id: `run-${id.slice(0, 4)}`,
        run_kind: 'agent_run',
        started_at: at,
        scope_summary: { capability_ids: [], material_count: 0 },
      });
    const a1 = mk('11111111-aaaa-4aaa-8aaa-111111111111', IID, '2026-11-20T00:00:00.000Z');
    const a2 = mk('22222222-aaaa-4aaa-8aaa-222222222222', IID, '2026-11-21T00:00:00.000Z');
    const a3 = mk('33333333-aaaa-4aaa-8aaa-333333333333', IID, '2026-11-22T00:00:00.000Z');
    const b1 = mk('44444444-bbbb-4bbb-8bbb-444444444444', IID2, '2026-11-19T00:00:00.000Z');
    const keep = selectRetainedRunSummaries([a1, a2, a3, b1], IID, 2);
    expect(keep).toEqual([a2.summary_id, a3.summary_id]);
    expect(SCENE_RUN_SUMMARIES_PER_INSTANCE_MAX).toBe(200);
  });
});

describe('SceneInstance 授权范围编辑（移除 / 重绑）', () => {
  it('移除资料授权：授权集清空，fields 记录 material_authorizations', () => {
    const s = create({
      material_authorizations: [{ document_id: DOC, authorized_at: NOW, source_digest: 'digest-a' }],
    });
    const next = applySceneInstanceUpdate(s, {
      instance_id: IID,
      base_revision: 1,
      remove_material_document_ids: [DOC],
      at: T1,
    });
    expect(next.material_authorizations).toHaveLength(0);
    expect(next.change_log[1]!.fields).toContain('material_authorizations');
  });

  it('重绑能力版本：覆盖 capability_version 并把 bound_at 记为本次变更时刻', () => {
    const s = create({
      capability_bindings: [{ capability_id: 'builtin.local-search', capability_version: '1.0.0', bound_at: NOW }],
    });
    const next = applySceneInstanceUpdate(s, {
      instance_id: IID,
      base_revision: 1,
      rebind_capability_versions: [{ capability_id: 'builtin.local-search', capability_version: '1.2.0' }],
      at: T1,
    });
    expect(next.capability_bindings[0]!.capability_version).toBe('1.2.0');
    expect(next.capability_bindings[0]!.bound_at).toBe(T1);
  });

  it('移除能力绑定后同一批次重新追加，不会双写', () => {
    const s = create({
      capability_bindings: [{ capability_id: 'builtin.local-search', capability_version: '1.0.0', bound_at: NOW }],
    });
    const next = applySceneInstanceUpdate(s, {
      instance_id: IID,
      base_revision: 1,
      remove_capability_ids: ['builtin.local-search'],
      append_capability_bindings: [
        { capability_id: 'builtin.local-search', capability_version: '2.0.0', bound_at: T1 },
        { capability_id: 'builtin.local-search', capability_version: '2.0.0', bound_at: T1 },
      ],
      at: T1,
    });
    expect(next.capability_bindings).toHaveLength(1);
    expect(next.capability_bindings[0]!.capability_version).toBe('2.0.0');
  });

  it('范围变更把 active 实例退回 draft（必须重新进入复核）；只改目标正文不回退', () => {
    const base = create({
      material_authorizations: [{ document_id: DOC, authorized_at: NOW, source_digest: 'digest-a' }],
    });
    const active = applySceneInstanceEnter(base, { instance_id: IID, base_revision: 1, at: T1 });
    const scoped = applySceneInstanceUpdate(active, {
      instance_id: IID,
      base_revision: active.revision,
      remove_material_document_ids: [DOC],
      at: T2,
    });
    expect(scoped.phase).toBe('draft');
    expect(scoped.change_log.at(-1)!.fields).toContain('phase');

    const textOnly = applySceneInstanceUpdate(active, {
      instance_id: IID,
      base_revision: active.revision,
      goal_text: '只改目标正文',
      at: T2,
    });
    expect(textOnly.phase).toBe('active');
    expect(textOnly.change_log.at(-1)!.fields).not.toContain('phase');
  });
});

describe('SceneRunSummary 范围与回执视图', () => {
  it('范围摘要默认补齐三键（配置数 / 实际送达 / 实际调用分开）', () => {
    const s = runningSummary();
    expect(s.scope_summary.configured_material_count).toBe(0);
    expect(s.scope_summary.delivered_knowledge_count).toBe(0);
    expect(s.scope_summary.invoked_capability_ids).toEqual([]);
  });

  it('applySceneRunSummaryScope 只补不覆盖，并保持键集合严格', () => {
    const s = runningSummary();
    const patched = applySceneRunSummaryScope(s, {
      configured_material_count: 2,
      delivered_knowledge_count: 3,
      invoked_capability_ids: ['builtin.deterministic-filter'],
    });
    expect(patched.scope_summary.configured_material_count).toBe(2);
    expect(patched.scope_summary.delivered_knowledge_count).toBe(3);
    expect(patched.scope_summary.invoked_capability_ids).toEqual(['builtin.deterministic-filter']);
    // 既有值不被覆盖
    expect(patched.scope_summary.material_count).toBe(2);
    expect(patched.scope_summary.request_digest).toBe('abcdef0123456789');
  });

  it('回执视图随结算落盘，且不含正文/提示/密钥字段', () => {
    const s = runningSummary();
    const finished = applySceneRunSummaryFinish(s, {
      summary_id: SID,
      status: 'completed',
      ended_at: T2,
      steps: 2,
      receipt_available: true,
      receipt_id: 'run-1',
      receipt_view: {
        status: 'completed',
        started_at: NOW,
        finished_at: T2,
        duration_ms: 300000,
        model_mode: 'deterministic_gateway_double',
        engine_verified: true,
        worker_pid: 4242,
        steps: { provider_requests: 1, tool_calls: 1 },
        candidates: { emitted: 2, accepted: 1, rejected: 1 },
        permissions: { requested: 0, denied: 0, consumed: 1 },
        context: {
          anchor_id: AID,
          generation: 3,
          selection_commitment: 'commit-0001',
          delivered_count: 3,
          blocked_count: 0,
        },
        temp_dir_cleaned: true,
        error_code: null,
      },
    });
    expect(finished.summary.receipt_view).not.toBeNull();
    expect(finished.summary.receipt_view!.status).toBe('completed');
    expect(finished.summary.receipt_view!.context.delivered_count).toBe(3);
    const json = JSON.stringify(finished.summary.receipt_view);
    expect(/request_text|prompt|api_key|entries/.test(json)).toBe(false);
  });

  it('未结算的摘要 receipt_view 为 null（中断时如实显示没有回执）', () => {
    const s = runningSummary();
    expect(s.receipt_view).toBeNull();
    const interrupted = applySceneRunSummaryInterrupt(s, { at: T2 }).summary;
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.receipt_view).toBeNull();
  });
});
