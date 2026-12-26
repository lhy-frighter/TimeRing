/**
 * Phase 2 integration tests — state machine, confirmation gate, views, rules.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Kernel } from '../kernel';
import { JsonFileStorage } from '../storage/json-file-storage';
import {
  validateLifecycleTransition,
  validateTypeStatusTransition,
  StateMachineError,
  getAllowedNextStatuses,
  isProposalExpired,
  validateGateDecision,
  GATE_UI_CONFIG,
  runAllRules,
  generateNowView,
  generateGrowthView,
} from '../services';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

let dataDir: string;
let kernel: Kernel;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'gp-kernel2-'));
  kernel = new Kernel({ storage: new JsonFileStorage(dataDir) });
});

afterEach(() => {
  kernel.flush();
  rmSync(dataDir, { recursive: true, force: true });
});

// ─── State machine ────────────────────────────────────────

describe('state machine', () => {
  it('allows valid lifecycle transitions', () => {
    expect(() => validateLifecycleTransition('note', 'proposed', 'active')).not.toThrow();
    expect(() => validateLifecycleTransition('note', 'active', 'archived')).not.toThrow();
    expect(() => validateLifecycleTransition('note', 'active', 'deleted')).not.toThrow();
    expect(() => validateLifecycleTransition('note', 'deleted', 'active')).not.toThrow();
  });

  it('rejects invalid lifecycle transitions', () => {
    expect(() => validateLifecycleTransition('note', 'superseded', 'active')).toThrow(StateMachineError);
    expect(() => validateLifecycleTransition('note', 'active', 'proposed')).toThrow(StateMachineError);
  });

  it('validates action status transitions', () => {
    expect(() => validateTypeStatusTransition('action', 'action_status', 'pending', 'in-progress')).not.toThrow();
    expect(() => validateTypeStatusTransition('action', 'action_status', 'in-progress', 'done')).not.toThrow();
    expect(() => validateTypeStatusTransition('action', 'action_status', 'done', 'pending')).toThrow(StateMachineError);
  });

  it('validates goal status transitions', () => {
    expect(() => validateTypeStatusTransition('goal', 'goal_status', 'exploring', 'active')).not.toThrow();
    // 短期方向假设可被直接证实并收尾（结束探索 L0/L1/被证实）
    expect(() => validateTypeStatusTransition('goal', 'goal_status', 'exploring', 'completed')).not.toThrow();
    expect(() => validateTypeStatusTransition('goal', 'goal_status', 'active', 'completed')).not.toThrow();
    expect(() => validateTypeStatusTransition('goal', 'goal_status', 'completed', 'active')).toThrow(StateMachineError);
    // 放下（released）可以重开
    expect(() => validateTypeStatusTransition('goal', 'goal_status', 'active', 'released')).not.toThrow();
    expect(() => validateTypeStatusTransition('goal', 'goal_status', 'released', 'exploring')).not.toThrow();
  });

  it('lets a confirmed tentative insight be revised or withdrawn', () => {
    // 已确认的暂时认识仍可被用户改写/撤回（不做永久删除）
    expect(() => validateTypeStatusTransition('insight', 'insight_status', 'confirmed', 'rejected')).not.toThrow();
    expect(() => validateTypeStatusTransition('insight', 'insight_status', 'confirmed', 'candidate')).not.toThrow();
    expect(() => validateTypeStatusTransition('insight', 'insight_status', 'candidate', 'confirmed')).not.toThrow();
    expect(() => validateTypeStatusTransition('insight', 'insight_status', 'rejected', 'candidate')).not.toThrow();
  });

  it('returns allowed next statuses', () => {
    expect(getAllowedNextStatuses('action', 'pending')).toContain('in-progress');
    expect(getAllowedNextStatuses('action', 'pending')).toContain('done');
    expect(getAllowedNextStatuses('action', 'done')).toHaveLength(0);
  });

  it('Kernel.transitionTypeStatus enforces transitions', () => {
    const action = kernel.recordObject({
      type: 'action',
      title: 'test action',
      action_status: 'pending',
    });

    const updated = kernel.transitionTypeStatus(action.id, 'in-progress');
    expect((updated as Record<string, unknown>).action_status).toBe('in-progress');

    const done = kernel.transitionTypeStatus(action.id, 'done');
    expect((done as Record<string, unknown>).action_status).toBe('done');
    expect((done as Record<string, unknown>).completed_at).toBeDefined();

    expect(() => kernel.transitionTypeStatus(action.id, 'pending')).toThrow();
  });

  it('Kernel.archive moves active to archived', () => {
    const note = kernel.recordObject({ type: 'note', content: 'test' });
    const archived = kernel.archive(note.id);
    expect(archived.status).toBe('archived');

    const events = kernel.getHistory(note.id);
    expect(events.some((e) => e.event_type === 'archived')).toBe(true);
  });
});

// ─── Confirmation gate ────────────────────────────────────

describe('confirmation gate', () => {
  it('detects expired proposals', () => {
    const proposal = kernel.proposeChange({
      object_type: 'note',
      proposed_object: { content: 'old proposal' },
    });
    expect(isProposalExpired(proposal)).toBe(false);

    const oldProposal = { ...proposal, created_at: new Date(Date.now() - 8 * 86400000).toISOString() };
    expect(isProposalExpired(oldProposal)).toBe(true);
  });

  it('validates gate decisions (rejection never requires a reason)', () => {
    // 宪法主张 6：拒绝永远不需要理由
    expect(validateGateDecision('high', 'reject').valid).toBe(true);
    expect(validateGateDecision('high', 'reject', 'because').valid).toBe(true);
    expect(validateGateDecision('medium', 'modify').valid).toBe(false);
    expect(validateGateDecision('medium', 'modify', 'change title').valid).toBe(true);
    expect(validateGateDecision('low', 'reject').valid).toBe(true);
    expect(validateGateDecision('low', 'accept').valid).toBe(true);
  });

  it('gate UI config reflects impact level', () => {
    expect(GATE_UI_CONFIG.low.dangerStyle).toBe(false);
    expect(GATE_UI_CONFIG.high.dangerStyle).toBe(true);
    // 理由永远可选，绝不强制
    expect(GATE_UI_CONFIG.high.allowOptionalReason).toBe(true);
  });
});

// ─── View generators ──────────────────────────────────────

describe('view generators', () => {
  it('generates empty now view with a non-judgmental maintain mode', () => {
    const view = generateNowView(kernel);
    // 没有进行中的方向时返回"维持"——合法状态，不是问题（宪法主张 10）
    expect(view.domainModes).toHaveLength(1);
    expect(view.domainModes[0].mode).toBe('维持');
    expect(view.mostImportant.object).toBeNull();
    expect(view.smallestStep.action).toBeNull();
    expect(view.openQuestion.question).toBeNull();
    expect(view.recentEvidence.total).toBe(0);
    expect(view.pendingProposalCount).toBe(0);
  });

  it('generates now view with per-domain modes (parallel, not sequential)', () => {
    const goal = kernel.recordObject({
      type: 'goal',
      title: 'learn Rust',
      goal_status: 'active',
    });
    kernel.recordObject({
      type: 'action',
      title: 'read chapter 1',
      action_status: 'pending',
      parent_goal_id: goal.id,
    });
    // 并行的另一个方向假设（外循环）
    kernel.recordObject({
      type: 'goal',
      title: 'explore product design',
      goal_status: 'exploring',
    });
    kernel.recordObject({
      type: 'question',
      content: 'should I learn Rust or Go first?',
      question_status: 'open',
    });
    kernel.recordObject({
      type: 'reflection',
      content: 'I learn best by building projects',
    });

    const view = generateNowView(kernel);
    // 多领域模式并存：行动 与 探索 同时出现，不互斥
    const modes = view.domainModes.map((m) => m.mode);
    expect(modes).toContain('行动');
    expect(modes).toContain('探索');
    expect(view.smallestStep.action).not.toBeNull();
    expect(view.openQuestion.question).not.toBeNull();
    // 证据过渡规则：无 result_note 的完成行动不算证据，但反思算
    expect(view.recentEvidence.reflections).toHaveLength(1);
  });

  it('completed actions without result note are NOT counted as evidence', () => {
    kernel.recordObject({
      type: 'action',
      title: 'done but unexplained',
      action_status: 'done',
    });
    kernel.recordObject({
      type: 'action',
      title: 'done with explanation',
      action_status: 'done',
      result_note: '比预想顺利',
    });

    const view = generateNowView(kernel);
    expect(view.recentEvidence.completedActions).toHaveLength(1);
    expect((view.recentEvidence.completedActions[0] as Record<string, unknown>).title).toBe('done with explanation');
  });

  it('detects overdue actions in now view', () => {
    kernel.recordObject({
      type: 'action',
      title: 'overdue task',
      action_status: 'pending',
      due_date: new Date(Date.now() - 86400000).toISOString(),
    });

    const view = generateNowView(kernel);
    expect(view.smallestStep.isOverdue).toBe(true);
  });

  it('generates empty growth view', () => {
    const view = generateGrowthView(kernel);
    expect(view.values).toHaveLength(0);
    expect(view.goals.exploring).toHaveLength(0);
    expect(view.goals.active).toHaveLength(0);
    expect(view.stats.completedActions).toBe(0);
  });

  it('generates growth view with goals and insights', () => {
    kernel.recordObject({ type: 'value', name: 'curiosity', importance: 5 });
    kernel.recordObject({ type: 'goal', title: 'active goal', goal_status: 'active' });
    kernel.recordObject({ type: 'goal', title: 'exploring goal', goal_status: 'exploring' });
    kernel.recordObject({
      type: 'insight',
      content: 'I work better in the morning',
      insight_status: 'confirmed',
    });
    kernel.recordObject({
      type: 'insight',
      content: 'candidate insight',
      insight_status: 'candidate',
    });

    const view = generateGrowthView(kernel);
    expect(view.values).toHaveLength(1);
    expect(view.goals.active).toHaveLength(1);
    expect(view.goals.exploring).toHaveLength(1);
    expect(view.capabilityChanges).toHaveLength(1);
    expect(view.candidateInsights).toHaveLength(1);
  });

  it('Kernel view methods use cache', () => {
    kernel.recordObject({ type: 'note', content: 'test' });

    const v1 = kernel.getNowView();
    const v2 = kernel.getNowView();
    expect(v2.generatedAt).toBe(v1.generatedAt);

    kernel.recordObject({ type: 'note', content: 'another' });
    const v3 = kernel.getNowView();
    expect(v3).not.toBe(v1);
  });

  it('legacy goal statuses are normalized (achieved→completed, abandoned→released)', () => {
    // 模拟旧数据：直接注入存储（绕过 zod，模拟存量数据）
    const legacy = {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'goal',
      title: 'old goal',
      goal_status: 'achieved',
      achieved_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      source: 'user',
      status: 'active',
      confidence: null,
      tags: [],
      value_alignment: [],
    };
    const storage = kernel as unknown as { storage: { insertObject(o: unknown): void } };
    storage.storage.insertObject(legacy);

    const view = generateGrowthView(kernel);
    const found = view.goals.completed.find(
      (g) => (g as Record<string, unknown>).id === legacy.id,
    );
    expect(found).toBeDefined();
    expect((found as Record<string, unknown>).goal_status).toBe('completed');
    expect((found as Record<string, unknown>).completed_at).toBeTruthy();
  });
});

// ─── Rule engine ──────────────────────────────────────────

describe('rule engine', () => {
  it('detects overdue actions', () => {
    kernel.recordObject({
      type: 'action',
      title: 'overdue',
      action_status: 'pending',
      due_date: new Date(Date.now() - 4 * 86400000).toISOString(),
    });

    const findings = runAllRules(kernel);
    const overdue = findings.find((f) => f.ruleId === 'overdue-action');
    expect(overdue).toBeDefined();
    expect(overdue?.severity).toBe('warning');
  });

  it('detects goals without actions after the grace window', () => {
    // 刚建（2 天宽限期内）的目标不提示
    kernel.recordObject({
      type: 'goal',
      title: 'fresh goal',
      goal_status: 'active',
    });
    expect(runAllRules(kernel).some((f) => f.ruleId === 'stale-goal-no-actions')).toBe(false);

    // 超过宽限期仍无行动才提示，并带标题与事实依据
    kernel.recordObject({
      type: 'goal',
      title: 'goal without steps',
      goal_status: 'active',
      created_at: new Date(Date.now() - 3 * 86400000).toISOString(),
    });

    const findings = runAllRules(kernel);
    const stale = findings.find((f) => f.ruleId === 'stale-goal-no-actions');
    expect(stale).toBeDefined();
    expect(stale?.suggestProposal).toBe(true);
    expect(stale?.objectTitle).toBe('goal without steps');
    expect(stale?.facts?.length).toBeGreaterThan(0);
  });

  it('detects commitments due soon', () => {
    kernel.recordObject({
      type: 'commitment',
      content: 'submit paper',
      commitment_status: 'active',
      deadline: new Date(Date.now() + 86400000).toISOString(),
    });

    const findings = runAllRules(kernel);
    const dueSoon = findings.find((f) => f.ruleId === 'commitment-due-soon');
    expect(dueSoon).toBeDefined();
  });

  it('runRuleProposals creates proposals but does not write objects', () => {
    kernel.recordObject({
      type: 'goal',
      title: 'goal needing action',
      goal_status: 'active',
      created_at: new Date(Date.now() - 3 * 86400000).toISOString(),
    });

    const proposals = kernel.runRuleProposals();
    expect(proposals.length).toBeGreaterThan(0);

    const actions = kernel.queryContext({ type: 'action' });
    expect(actions).toHaveLength(0);
    expect(kernel.getPendingProposals().length).toBeGreaterThan(0);
  });

  it('returns no findings for a clean state', () => {
    kernel.recordObject({
      type: 'action',
      title: 'future task',
      action_status: 'pending',
      due_date: new Date(Date.now() + 7 * 86400000).toISOString(),
    });

    const findings = runAllRules(kernel);
    expect(findings).toHaveLength(0);
  });
});

// ─── End-to-end workflow ──────────────────────────────────

describe('end-to-end workflow', () => {
  it('full cycle: goal -> action -> complete -> reflection -> insight -> confirm', () => {
    const goal = kernel.recordObject({
      type: 'goal',
      title: 'improve public speaking',
      goal_status: 'active',
    });

    const action = kernel.recordObject({
      type: 'action',
      title: 'join toastmasters club',
      action_status: 'pending',
      parent_goal_id: goal.id,
    });

    kernel.transitionTypeStatus(action.id, 'in-progress');
    kernel.transitionTypeStatus(action.id, 'done');

    const reflection = kernel.recordObject({
      type: 'reflection',
      content: 'I was nervous but the supportive environment helped',
      trigger_event_ids: [action.id],
    });

    const proposal = kernel.proposeChange({
      object_type: 'insight',
      proposed_object: {
        content: 'Supportive environments help me overcome anxiety',
        supporting_evidence_ids: [reflection.id],
        insight_status: 'candidate',
      },
      rationale: 'Based on your reflection about the supportive environment',
      impact: 'medium',
      confidence: 0.75,
      model_used: 'deepseek',
    });

    const result = kernel.confirmProposal(proposal.id);
    expect(result.accepted).toBe(true);

    kernel.transitionTypeStatus(result.object!.id, 'confirmed');

    const growthView = kernel.getGrowthView();
    expect(growthView.goals.active).toHaveLength(1);
    expect(growthView.capabilityChanges).toHaveLength(1);
    expect(growthView.stats.completedActions).toBe(1);
    expect(growthView.stats.totalReflections).toBe(1);
    expect(growthView.stats.confirmedInsights).toBe(1);

    const nowView = kernel.getNowView();
    expect(nowView.recentEvidence.total).toBeGreaterThan(0);

    const events = kernel.getHistory(goal.id);
    expect(events[0].event_type).toBe('created');

    const exported = kernel.exportAll();
    expect(exported.growth_records.length).toBe(4);
    expect(exported.event_triples!.envelopes.length).toBeGreaterThan(5);
  });
});
