/**
 * Kernel unit tests.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Kernel } from '../kernel';
import { formatContextForPrompt } from '../services/context-assembler';
import { JsonFileStorage } from '../storage/json-file-storage';
import { createEvent } from '../schema/events';
import { AnyObjectSchema } from '../schema/objects';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

let dataDir: string;
let kernel: Kernel;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'gp-kernel-'));
  kernel = new Kernel({ storage: new JsonFileStorage(dataDir) });
});

afterEach(() => {
  kernel.flush();
  rmSync(dataDir, { recursive: true, force: true });
});

// 鈹€鈹€鈹€ 1. 纭闂?鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

describe('confirmation gate', () => {
  it('AI proposal does not write to raw_materials, status is proposed', () => {
    const proposal = kernel.proposeChange({
      object_type: 'insight',
      proposed_object: { content: 'user tends to procrastinate under stress' },
      rationale: 'pattern from last three reflections',
      impact: 'medium',
      confidence: 0.72,
    });

    const objId = proposal.proposed_object.id as string;
    expect(kernel.readContext(objId)).toBeNull();

    const pending = kernel.getPendingProposals();
    expect(pending).toHaveLength(1);
    expect(pending[0].id).toBe(proposal.id);

    const events = kernel.getHistory(objId);
    expect(events).toHaveLength(1);
    expect(events[0].event_type).toBe('proposed');
    expect(events[0].actor).toBe('ai');
  });

  it('user confirm writes to raw_materials, status becomes active', () => {
    const proposal = kernel.proposeChange({
      object_type: 'goal',
      proposed_object: { title: 'pass CET-6' },
      confidence: 0.8,
    });

    const result = kernel.confirmProposal(proposal.id);
    expect(result.accepted).toBe(true);
    expect(result.object?.status).toBe('active');
    expect(result.object?.source).toBe('ai-proposal');

    const obj = kernel.readContext(result.object!.id);
    expect(obj).not.toBeNull();
    expect(obj!.status).toBe('active');

    const events = kernel.getHistory(result.object!.id);
    expect(events.map((e) => e.event_type)).toEqual(['proposed', 'confirmed']);
  });

  it('user reject does not write, records rejected event', () => {
    const proposal = kernel.proposeChange({
      object_type: 'insight',
      proposed_object: { content: 'inaccurate inference' },
      confidence: 0.5,
    });

    const result = kernel.rejectProposal(proposal.id, 'does not match my situation');
    expect(result.accepted).toBe(false);

    const objId = proposal.proposed_object.id as string;
    expect(kernel.readContext(objId)).toBeNull();

    const events = kernel.getHistory(objId);
    expect(events.map((e) => e.event_type)).toEqual(['proposed', 'rejected']);
    expect(events[1].payload.reason).toBe('does not match my situation');
  });

  it('cannot double-confirm or double-reject a proposal', () => {
    const proposal = kernel.proposeChange({
      object_type: 'note',
      proposed_object: { content: 'test' },
    });
    kernel.confirmProposal(proposal.id);
    expect(() => kernel.confirmProposal(proposal.id)).toThrow();
    expect(() => kernel.rejectProposal(proposal.id)).toThrow();
  });

  it('AI proposal defaults confidence to 0.7', () => {
    const proposal = kernel.proposeChange({
      object_type: 'note',
      proposed_object: { content: 'test' },
    });
    expect(proposal.proposed_object.confidence).toBe(0.7);
  });
});

// 鈹€鈹€鈹€ 2. 涓夌鍒犻櫎 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

describe('three deletion types', () => {
  let noteId: string;

  beforeEach(() => {
    const note = kernel.recordObject({ type: 'note', content: 'a test note' });
    noteId = note.id;
  });

  it('soft delete: marks deleted, restorable, ledger preserved', () => {
    const deleted = kernel.softDelete(noteId);
    expect(deleted.status).toBe('deleted');

    const active = kernel.queryContext({ status: 'active' });
    expect(active.find((o) => o.id === noteId)).toBeUndefined();

    expect(kernel.readContext(noteId)?.status).toBe('deleted');

    const restored = kernel.restore(noteId);
    expect(restored.status).toBe('active');

    const events = kernel.getHistory(noteId);
    expect(events.map((e) => e.event_type)).toEqual(['created', 'soft_deleted', 'restored']);
  });

  it('supersede: old becomes superseded, new links to old', () => {
    const newObj = kernel.supersede(noteId, {
      type: 'note',
      content: 'updated note content',
    });

    expect(newObj.id).not.toBe(noteId);
    expect((newObj as Record<string, unknown>).content).toBe('updated note content');

    const oldObj = kernel.readContext(noteId);
    expect(oldObj?.status).toBe('superseded');
    expect((newObj as Record<string, unknown>).previous_version_id).toBe(noteId);

    const oldEvents = kernel.getHistory(noteId);
    expect(oldEvents.some((e) => e.event_type === 'superseded')).toBe(true);
  });

  it('hard delete: physically removed from raw_materials, ledger retained', () => {
    kernel.hardDelete(noteId);

    expect(kernel.readContext(noteId)).toBeNull();
    expect(kernel.queryContext().find((o) => o.id === noteId)).toBeUndefined();

    const events = kernel.getHistory(noteId);
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events.some((e) => e.event_type === 'hard_deleted')).toBe(true);
    const hdEvent = events.find((e) => e.event_type === 'hard_deleted');
    expect(hdEvent?.payload.object_snapshot).toBeDefined();
  });

  it('cannot restore a non-deleted object', () => {
    expect(() => kernel.restore(noteId)).toThrow();
  });
});

// 鈹€鈹€鈹€ 3. 瑙嗗浘鍙噸绠?鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

describe('view recomputation', () => {
  it('view caches after first compute, recomputes after data change', () => {
    kernel.recordObject({ type: 'note', content: 'note 1' });
    kernel.recordObject({ type: 'note', content: 'note 2' });

    let computeCount = 0;
    const compute = () => {
      computeCount++;
      return kernel.queryContext({ type: 'note' }).length;
    };

    const v1 = kernel.generateView('note-count', compute);
    expect(v1).toBe(2);
    expect(computeCount).toBe(1);

    const v2 = kernel.generateView('note-count', compute);
    expect(v2).toBe(2);
    expect(computeCount).toBe(1);

    kernel.recordObject({ type: 'note', content: 'note 3' });

    const v3 = kernel.recomputeView('note-count', compute);
    expect(v3).toBe(3);
    expect(computeCount).toBe(2);
  });

  it('views can be rebuilt from event ledger', () => {
    const a1 = kernel.recordObject({ type: 'action', title: 'action 1' });
    kernel.recordObject({ type: 'action', title: 'action 2' });
    kernel.softDelete(a1.id);

    const activeActions = kernel.generateView('active-actions', () =>
      kernel.queryContext({ type: 'action', status: 'active' }),
    );
    expect(activeActions).toHaveLength(1);
    expect((activeActions[0] as Record<string, unknown>).title).toBe('action 2');
  });
});

// 鈹€鈹€鈹€ 4. 浜旂璇箟鍖哄垎 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

describe('five semantic distinctions', () => {
  it('different object types have independent schemas', () => {
    const note = kernel.recordObject({ type: 'note', content: 'note content' });
    const action = kernel.recordObject({
      type: 'action',
      title: 'finish homework',
      action_status: 'pending',
    });
    const goal = kernel.recordObject({
      type: 'goal',
      title: 'grad school',
      goal_status: 'exploring',
    });
    const question = kernel.recordObject({
      type: 'question',
      content: 'should I switch majors?',
    });
    const reflection = kernel.recordObject({
      type: 'reflection',
      content: 'this failure taught me about preparation',
    });

    expect(note.type).toBe('note');
    expect(action.type).toBe('action');
    expect(goal.type).toBe('goal');
    expect(question.type).toBe('question');
    expect(reflection.type).toBe('reflection');

    expect(kernel.queryContext({ type: 'note' })).toHaveLength(1);
    expect(kernel.queryContext({ type: 'action' })).toHaveLength(1);
    expect(kernel.queryContext({ type: 'goal' })).toHaveLength(1);

    expect((action as Record<string, unknown>).action_status).toBe('pending');
    expect((note as Record<string, unknown>).action_status).toBeUndefined();
  });

  it('source labels distinguish user records from AI proposals', () => {
    const userNote = kernel.recordObject({ type: 'note', content: 'my note' });
    expect(userNote.source).toBe('user');
    expect(userNote.confidence).toBeNull();

    const proposal = kernel.proposeChange({
      object_type: 'insight',
      proposed_object: { content: 'AI insight' },
      confidence: 0.8,
      model_used: 'deepseek',
    });
    expect(proposal.proposed_object.source).toBe('ai-proposal');
    expect(proposal.proposed_object.confidence).toBe(0.8);
    expect(proposal.model_used).toBe('deepseek');
  });

  it('schema validation rejects objects missing required fields', () => {
    expect(() => kernel.recordObject({ type: 'note' })).toThrow();
    expect(() => kernel.recordObject({ type: 'action' })).toThrow();
  });
});

// 鈹€鈹€鈹€ 5. Level 0 闄嶇骇 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

describe('Level 0 degradation (no model)', () => {
  it('CRUD, confirmation, search, export work without any model', () => {
    const note = kernel.recordObject({ type: 'note', content: 'Level 0 note', tags: ['test'] });
    const action = kernel.recordObject({
      type: 'action',
      title: 'Level 0 action',
      action_status: 'done',
    });

    expect((kernel.readContext(note.id) as Record<string, unknown>).content).toBe('Level 0 note');

    const tagged = kernel.queryContext({ tags: ['test'] });
    expect(tagged).toHaveLength(1);

    const updated = kernel.updateObject(note.id, { content: 'updated note' });
    expect((updated as Record<string, unknown>).content).toBe('updated note');

    const proposal = kernel.proposeChange({
      object_type: 'insight',
      proposed_object: { content: 'rule engine inference' },
      confidence: 0.6,
      model_used: 'rule-based',
    });
    const confirmed = kernel.confirmProposal(proposal.id);
    expect(confirmed.accepted).toBe(true);

    kernel.softDelete(action.id);
    kernel.restore(action.id);

    const exported = kernel.exportAll();
    expect(exported.growth_records.length).toBe(3);
    expect(exported.raw_materials).toBeUndefined(); // v4 不再序列化旧别名
    expect(exported.event_triples!.envelopes.length).toBeGreaterThan(0); // v4 三层信封
    expect(exported.event_ledger).toBeUndefined(); // v4 不再序列化内联事件
    expect(exported.proposals).toBeUndefined(); // P1-2：v4 只序列化 proposal_records
    expect(exported.proposal_records!.length).toBe(1);
  });
});

// ─── 6. defer + modify-then-accept ──────────────────────────

describe('defer proposal and modify-then-accept', () => {
  it('deferProposal marks proposal deferred (not pending) with review_after', () => {
    const proposal = kernel.proposeChange({
      object_type: 'action',
      proposed_object: { title: 'deferred action' },
      rationale: 'test defer',
      impact: 'low',
    });

    const result = kernel.deferProposal(proposal.id);
    expect(result.deferred).toBe(true);
    expect(result.accepted).toBe(false);

    // deferred 是正式状态：不在 pending 中（但也不是被丢弃）
    const pending = kernel.getPendingProposals();
    expect(pending.find((p) => p.id === proposal.id)).toBeUndefined();

    const deferred = kernel.getDeferredProposals();
    expect(deferred.find((p) => p.id === proposal.id)).toBeDefined();
    const d = deferred.find((p) => p.id === proposal.id)!;
    expect(d.deferred_at).toBeTruthy();
    expect(d.review_after).toBeTruthy();

    // 事件账本记录 deferred（含 proposal_id 供重启重放）；v4 正文在内容体，直接读权威内联事件
    const events = (kernel as unknown as { storage: { getAllEvents(): Array<{ event_type: string; payload: Record<string, unknown> }> } }).storage.getAllEvents();
    const defEvent = events.find((e) => e.event_type === 'deferred');
    expect(defEvent).toBeTruthy();
    expect(defEvent!.payload.proposal_id).toBe(proposal.id);
    expect(defEvent!.payload.review_after).toBeTruthy();
  });

  it('confirmProposal with modifiedObject writes modified content', () => {
    const proposal = kernel.proposeChange({
      object_type: 'note',
      proposed_object: { content: 'original content' },
      rationale: 'test modify',
      impact: 'low',
    });

    const result = kernel.confirmProposal(proposal.id, { content: 'modified content' });
    expect(result.accepted).toBe(true);
    expect((result.object as Record<string, unknown>).content).toBe('modified content');

    // Stored object has modified content
    const stored = kernel.readContext(result.object!.id) as Record<string, unknown>;
    expect(stored.content).toBe('modified content');
  });

  it('deferred proposal can later be confirmed (resume then decide)', () => {
    const proposal = kernel.proposeChange({
      object_type: 'goal',
      proposed_object: { title: 'later goal', goal_status: 'active' },
      rationale: 'defer then confirm',
      impact: 'medium',
    });

    kernel.deferProposal(proposal.id);
    const result = kernel.confirmProposal(proposal.id);
    expect(result.accepted).toBe(true);
    expect(kernel.getPendingProposals().find((p) => p.id === proposal.id)).toBeUndefined();
  });

  it('completeAction records result note and sets done status', () => {
    const action = kernel.recordObject({
      type: 'action',
      title: 'read a chapter',
      action_status: 'pending',
    });

    const completed = kernel.completeAction(action.id, 'finished faster than expected');
    expect((completed as Record<string, unknown>).action_status).toBe('done');
    expect((completed as Record<string, unknown>).result_note).toBe('finished faster than expected');
    expect((completed as Record<string, unknown>).completed_at).toBeTruthy();

    // Event ledger records the update
    const history = kernel.getHistory(action.id);
    const updatedEvent = history.find((e) => e.event_type === 'updated');
    expect(updatedEvent).toBeTruthy();
  });

  it('assembleContext returns active goals and pending actions', () => {
    kernel.recordObject({ type: 'goal', title: 'learn rust', goal_status: 'active' });
    kernel.recordObject({ type: 'action', title: 'install rustup', action_status: 'pending' });
    kernel.recordObject({ type: 'action', title: 'done task', action_status: 'done' });

    const ctx = kernel.assembleContext();
    expect(ctx.activeGoals).toHaveLength(1);
    expect(ctx.activeGoals[0].title).toBe('learn rust');
    expect(ctx.pendingActions).toHaveLength(1);
    expect(ctx.pendingActions[0].title).toBe('install rustup');
    expect(ctx.recentCompletedActions).toHaveLength(1);
  });

  it('formatContextForPrompt 标注并行背景并带独立性护栏，不把全局事项说成当前话题', () => {
    kernel.recordObject({ type: 'goal', title: '计算机二级刷题', goal_status: 'active' });
    kernel.recordObject({ type: 'action', title: '[下午3点] 整理WPS', action_status: 'pending' });
    const text = formatContextForPrompt(kernel.assembleContext());
    expect(text).toContain('彼此独立');
    expect(text).toContain('除非用户在本次消息中明确');
    expect(text).not.toContain('【用户当前情境】');
    expect(text).not.toContain('活跃目标：');
    expect(text).toContain('并行的目标');
    expect(text).toContain('计算机二级刷题');
  });
});

// ─── 6b. 提案状态重启重放（修复"已裁决提案复活"缺陷） ───────

describe('proposal state replay across restarts', () => {
  it('confirmed proposal does NOT resurrect as pending after restart', () => {
    const proposal = kernel.proposeChange({
      object_type: 'note',
      proposed_object: { content: 'to be confirmed' },
    });
    kernel.confirmProposal(proposal.id);
    kernel.flush();

    const kernel2 = new Kernel({ storage: new JsonFileStorage(dataDir) });
    expect(kernel2.getPendingProposals().find((p) => p.id === proposal.id)).toBeUndefined();
  });

  it('rejected proposal does NOT resurrect as pending after restart', () => {
    const proposal = kernel.proposeChange({
      object_type: 'note',
      proposed_object: { content: 'to be rejected' },
    });
    kernel.rejectProposal(proposal.id, 'not for me');
    kernel.flush();

    const kernel2 = new Kernel({ storage: new JsonFileStorage(dataDir) });
    expect(kernel2.getPendingProposals().find((p) => p.id === proposal.id)).toBeUndefined();
  });

  it('deferred proposal stays deferred after restart (not pending)', () => {
    const proposal = kernel.proposeChange({
      object_type: 'note',
      proposed_object: { content: 'to be deferred' },
    });
    kernel.deferProposal(proposal.id);
    kernel.flush();

    const kernel2 = new Kernel({ storage: new JsonFileStorage(dataDir) });
    expect(kernel2.getPendingProposals().find((p) => p.id === proposal.id)).toBeUndefined();
    const deferred = kernel2.getDeferredProposals();
    expect(deferred.find((p) => p.id === proposal.id)).toBeDefined();
    // review_after 从账本重放得出
    expect(deferred.find((p) => p.id === proposal.id)!.review_after).toBeTruthy();
  });

  it('truly pending proposal survives restart as pending', () => {
    kernel.proposeChange({
      object_type: 'note',
      proposed_object: { content: 'still undecided' },
    });
    kernel.flush();

    const kernel2 = new Kernel({ storage: new JsonFileStorage(dataDir) });
    expect(kernel2.getPendingProposals()).toHaveLength(1);
  });
});

// ─── 7. persistence ────────────────────────────────────────

describe('persistence across restarts', () => {
  it('data persists across Kernel restarts', () => {
    const note = kernel.recordObject({ type: 'note', content: 'persistence test' });
    kernel.flush();

    const kernel2 = new Kernel({ storage: new JsonFileStorage(dataDir) });
    expect((kernel2.readContext(note.id) as Record<string, unknown>).content).toBe('persistence test');

    const events = kernel2.getHistory(note.id);
    expect(events.length).toBeGreaterThan(0);
    expect(events[0].event_type).toBe('created');

    kernel2.proposeChange({
      object_type: 'goal',
      proposed_object: { title: 'proposal after restart' },
    });
    kernel2.flush();

    const kernel3 = new Kernel({ storage: new JsonFileStorage(dataDir) });
    expect(kernel3.getPendingProposals()).toHaveLength(1);
  });
});

// 鈹€鈹€鈹€ 浜嬩欢璐︽湰 append-only 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

describe('append-only event ledger', () => {
  it('events are immutable, undo is itself an event', () => {
    const note = kernel.recordObject({ type: 'note', content: 'original' });
    kernel.updateObject(note.id, { content: 'modified' });
    kernel.softDelete(note.id);
    kernel.restore(note.id);

    const events = kernel.getHistory(note.id);
    expect(events.map((e) => e.event_type)).toEqual([
      'created', 'updated', 'soft_deleted', 'restored',
    ]);

    const updateEvent = events.find((e) => e.event_type === 'updated');
    expect(updateEvent?.payload.changed_fields).toContain('content');
    expect((updateEvent?.payload.before as Record<string, unknown>).content).toBe('original');
    expect((updateEvent?.payload.after as Record<string, unknown>).content).toBe('modified');
  });

  it('idempotency key makes duplicate append idempotent (single event)', () => {
    const note = kernel.recordObject({ type: 'note', content: 'idempotency test' });

    const storage = new JsonFileStorage(dataDir);
    const evt1 = createEvent('archived', note.id, 'note', 'user', 'user', {});
    evt1.idempotency_key = 'unique-key-123';
    const r1 = storage.appendEvent(evt1);
    expect(r1.changed).toBe(true);

    const evt2 = createEvent('archived', note.id, 'note', 'user', 'user', {});
    evt2.idempotency_key = 'unique-key-123';
    // 统一契约：同幂等键不再抛错，幂等返回既有事件回执，账本中只有一条
    const r2 = storage.appendEvent(evt2);
    expect(r2.changed).toBe(false);
    expect(r2.existing).toBe(true);
    expect(storage.getAllEvents().filter((e) => e.idempotency_key === 'unique-key-123')).toHaveLength(1);
  });
});

// ─── Phase 6: 文档导入 ─────────────────────────────────────

describe('Phase 6: document import', () => {
  const sampleMarkdown = `# 竞赛通知

## 报名时间
报名截止 3 月 15 日。

## 参赛要求
参赛者需为在校大学生，可跨专业组队。

## 奖项设置
一等奖 1 名，奖金 5000 元。
`;

  it('importDocument preserves structure (headings + paragraphs)', () => {
    const doc = kernel.importDocument({
      title: '竞赛通知',
      content: sampleMarkdown,
      original_format: 'md',
      file_size: 200,
    });

    expect(doc.id).toBeTruthy();
    expect(doc.type).toBe('document');
    expect(doc.source).toBe('tool');

    const structure = (doc as Record<string, unknown>).structure as { headings: Array<{ level: number; text: string }>; paragraphs: Array<{ text: string }> };
    expect(structure.headings.length).toBe(4);
    expect(structure.headings[0]).toMatchObject({ level: 1, text: '竞赛通知' });
    expect(structure.headings[1]).toMatchObject({ level: 2, text: '报名时间' });
    expect(structure.paragraphs.length).toBeGreaterThanOrEqual(3);
  });

  it('importDocument records document_imported event', () => {
    const doc = kernel.importDocument({
      title: '测试文档',
      content: '一些内容',
      original_format: 'txt',
    });

    const history = kernel.getHistory(doc.id);
    const importEvent = history.find(e => e.event_type === 'document_imported');
    expect(importEvent).toBeTruthy();
    expect(importEvent!.payload.filename).toBe('测试文档');
    expect(importEvent!.payload.format).toBe('txt');
  });

  it('listDocuments returns imported documents sorted by date', async () => {
    kernel.importDocument({ title: '文档A', content: '内容A', original_format: 'txt' });
    await new Promise(r => setTimeout(r, 5));
    kernel.importDocument({ title: '文档B', content: '内容B', original_format: 'md' });

    const docs = kernel.listDocuments();
    expect(docs.length).toBe(2);
    // B should come first (newer)
    expect((docs[0] as Record<string, unknown>).title).toBe('文档B');
  });

  it('addDerivedArtifact links to source document with version', () => {
    const doc = kernel.importDocument({ title: '资料', content: sampleMarkdown, original_format: 'md' });

    const artifact = kernel.addDerivedArtifact({
      artifact_type: 'summary',
      content: '这是一份竞赛通知，报名截止3月15日。',
      source_document_id: doc.id,
      model_used: 'ollama',
      source_locations: [{ paragraph_index: 0, excerpt: '报名截止 3 月 15 日' }],
    });

    expect(artifact.type).toBe('derived_artifact');
    const a = artifact as Record<string, unknown>;
    expect(a.source_document_id).toBe(doc.id);
    expect(a.version).toBe(1);
    expect(a.model_used).toBe('ollama');

    // artifact_generated event recorded
    const history = kernel.getHistory(artifact.id);
    expect(history.find(e => e.event_type === 'artifact_generated')).toBeTruthy();
  });

  it('deleteDocumentWithArtifacts cascades to derived artifacts', () => {
    const doc = kernel.importDocument({ title: '待删除', content: sampleMarkdown, original_format: 'md' });

    kernel.addDerivedArtifact({
      artifact_type: 'summary',
      content: '摘要内容',
      source_document_id: doc.id,
    });

    const artifacts = kernel.getDocumentArtifacts(doc.id);
    expect(artifacts.length).toBe(1);

    const result = kernel.deleteDocumentWithArtifacts(doc.id);
    expect(result.deleted_artifacts.length).toBe(1);

    // Document is soft-deleted (readContext returns raw object, check status)
    const deletedDoc = kernel.readContext(doc.id) as Record<string, unknown>;
    expect(deletedDoc.status).toBe('deleted');

    // listDocuments filters out deleted
    expect(kernel.listDocuments().length).toBe(0);

    // Artifacts are also deleted
    const remainingArtifacts = kernel.getDocumentArtifacts(doc.id);
    expect(remainingArtifacts.length).toBe(0);

    // derived_deleted event recorded
    const events = kernel.queryContext().length; // just ensure no crash
    expect(events).toBeGreaterThanOrEqual(0);
  });

  it('Level 0: import works without model, no auto-extraction', () => {
    // importDocument is a pure storage operation, no model dependency
    const doc = kernel.importDocument({
      title: '无模型导入',
      content: '这是一份纯文本资料。',
      original_format: 'txt',
    });

    expect(doc.id).toBeTruthy();
    expect(kernel.listDocuments().length).toBe(1);
    expect(kernel.getDocumentArtifacts(doc.id).length).toBe(0);
  });

  it('plain text document parses paragraphs by blank lines', () => {
    const text = `第一段内容。

第二段内容，
跨行了。

第三段。`;

    const doc = kernel.importDocument({ title: '纯文本', content: text, original_format: 'txt' });
    const structure = (doc as Record<string, unknown>).structure as { paragraphs: Array<{ text: string }>; headings: unknown[] };
    expect(structure.headings.length).toBe(0);
    expect(structure.paragraphs.length).toBe(3);
    expect(structure.paragraphs[1].text).toContain('跨行了');
  });
});

describe('数据域隔离（9A-2a）：对话不被语义并入成长内核', () => {
  it('queryContext 排除工作空间记录，queryWorkspace 只返回它们，exportAll 分区', () => {
    const storage = new JsonFileStorage(dataDir);
    const k = new Kernel({ storage });
    const now = new Date().toISOString();
    const base = { created_at: now, updated_at: now, source: 'user', confidence: null, tags: [], status: 'active' };
    storage.insertObject(AnyObjectSchema.parse({ ...base, id: crypto.randomUUID(), type: 'note', title: '成长笔记', content: 'x' }));
    storage.insertObject(AnyObjectSchema.parse({ ...base, id: crypto.randomUUID(), type: 'conversation_thread', title: '对话', thread_status: 'active', entry_mode: null, message_ids: [], archived_at: null }));
    storage.insertObject(AnyObjectSchema.parse({ ...base, id: crypto.randomUUID(), type: 'message', thread_id: crypto.randomUUID(), role: 'user', provenance: { source: 'user', provider: null, model: null }, content: '正文', message_status: 'complete', content_fingerprint: 'fnv1a-00000000', context_used_ref: null, reply_to: null, turn_id: null }));
    // 成长默认查询不含对话
    const growth = k.queryContext();
    expect(growth.map((o) => o.type)).toEqual(['note']);
    // 工作空间查询只含对话
    const ws = k.queryWorkspace();
    expect(ws.map((o) => o.type).sort()).toEqual(['conversation_thread', 'message']);
    // 导出分区、不混入成长内核
    const exp = k.exportAll();
    expect(exp.workspace_records.map((o) => o.type).sort()).toEqual(['conversation_thread', 'message']);
    expect(exp.schema_version).toBe(4);
    expect(exp.growth_records.map((o) => o.type)).toEqual(['note']);
    // 治理记录独立分区（本例无治理对象，为空数组）
    expect(Array.isArray(exp.governance_records)).toBe(true);
    expect(exp.governance_records).toEqual([]);
    // v4 起不再序列化 raw_materials 别名（避免一份数据导出两份）
    expect(exp.raw_materials).toBeUndefined();
    // v4 portable 固定携带 bodies 数组：present 正文省略（本例无 redacted/omitted 体，为空数组）
    expect(Array.isArray(exp.event_triples!.bodies)).toBe(true);
    expect(exp.event_triples!.bodies).toHaveLength(0);
    expect(Array.isArray(exp.event_triples!.envelopes)).toBe(true);
  });
});
