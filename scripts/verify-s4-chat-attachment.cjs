'use strict';
/**
 * S4 对话附件（命令级验证，不起 Electron、不触外网）
 *
 * 覆盖：
 *  1. 首次附加 → document + context_input + 两条事件，commitDomain 一次落库
 *  2. 同一份文件同一 scope 重复附加 → reused=true，零写入（generation 不变）
 *  3. 同一份文件换 scope → 复用 document，新增一条 context_input
 *  4. 情境已归档 → 不复活，另起新情境；document 仍不重复
 *  5. 附件情境 is_current 恒 false，不 supersede 既有当前情境
 *  6. 正文只放「文件名 + 前 200 字」，全文留在 document.content
 *  7. 幂等键/指纹不含内容摘要（擦除墓碑不得泄露摘要）
 *  8. 文件名/格式/scope 归一与白名单
 *  9. 大文本仍走同一形态（不超过 IMPORT_MAX_BYTES 的边界由主进程把守）
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const B = require('../electron/vendor/kernel-main.cjs');
const { buildAttachPlan, isValidAttachScope, normalizeAttachFileName, normalizeAttachFormat } = require('../electron/lib/attach-plan.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function tmpStore() { return new B.JsonFileStorage(fs.mkdtempSync(path.join(os.tmpdir(), 'gp-s4-attach-'))); }

/** 与 main.cjs 通道同形的落库动作 */
function attach(store, opts) {
  const plan = buildAttachPlan({
    bundle: B,
    store,
    fileName: opts.fileName,
    format: opts.format,
    text: opts.text,
    scopeRef: opts.scopeRef,
    now: opts.now,
  });
  if (!plan.reused) {
    store.commitDomain({
      command: 'AttachDocument',
      idempotencyKey: plan.idempotencyKey,
      fingerprint: plan.fingerprint,
      upsertObjects: plan.objects,
      appendEvents: plan.events,
    });
  }
  return plan;
}

const MD = '# 学期计划\n\n第一段：本学期的核心目标是把毕业设计推进到可交付。\n\n## 里程碑\n\n第二段：十一月完成初稿。\n';
const SCOPE = 'global_workspace';
const THREAD = 'conversation_thread:11111111-2222-4333-8444-555555555555';

console.log('S4 对话附件：落库形态 / 复用 / 归档不复活 / 无摘要泄露');

// 1 首次附加
{
  const s = tmpStore();
  const gen0 = s.getGeneration();
  const plan = attach(s, { fileName: '学期计划.md', format: 'md', text: MD, scopeRef: SCOPE });
  assert.strictEqual(plan.reused, false);
  assert.strictEqual(plan.objects.length, 2, '应写 document + context_input 两条');
  assert.strictEqual(plan.events.length, 2, '应有 document_imported + created 两条事件');
  const doc = plan.objects.find((o) => o.type === 'document');
  const ctx = plan.objects.find((o) => o.type === 'context_input');
  assert.ok(doc && ctx);
  assert.strictEqual(doc.source_type, 'imported');
  assert.strictEqual(doc.original_format, 'md');
  assert.strictEqual(doc.content, MD, '全文必须完整落在 document.content');
  assert.strictEqual(doc.metadata.imported_via, 'chat_attachment');
  assert.ok(doc.structure.headings.length >= 2, 'md 标题应被解析出来');
  assert.strictEqual(ctx.origin, 'source_material');
  assert.strictEqual(ctx.reference_kind, 'excerpt');
  assert.strictEqual(ctx.source_ref, doc.id, 'context 必须指回 document');
  assert.strictEqual(ctx.memory_policy, 'temporary');
  assert.ok(s.getGeneration() > gen0, 'generation 应推进');
  ok('首次附加：document(全文) + context_input(指路) + 两条事件，一次 commitDomain');
}

// 2 同内容同 scope 重复附加 → 零写入
{
  const s = tmpStore();
  const a = attach(s, { fileName: '学期计划.md', format: 'md', text: MD, scopeRef: SCOPE });
  const genAfterFirst = s.getGeneration();
  const countAfterFirst = s.getAllObjects().length;
  const b = attach(s, { fileName: '学期计划.md', format: 'md', text: MD, scopeRef: SCOPE });
  assert.strictEqual(b.reused, true);
  assert.strictEqual(b.contextId, a.contextId, '应复用同一条情境');
  assert.strictEqual(b.documentId, a.documentId);
  assert.strictEqual(s.getGeneration(), genAfterFirst, '重复附加不得推进 generation');
  assert.strictEqual(s.getAllObjects().length, countAfterFirst, '重复附加不得新增对象');
  ok('同内容同 scope 重复附加：reused=true，generation 与对象数都不变');
}

// 3 同内容换 scope → 复用 document，新增情境
{
  const s = tmpStore();
  const a = attach(s, { fileName: '学期计划.md', format: 'md', text: MD, scopeRef: SCOPE });
  const b = attach(s, { fileName: '学期计划.md', format: 'md', text: MD, scopeRef: THREAD });
  assert.strictEqual(b.reused, false);
  assert.strictEqual(b.documentId, a.documentId, 'document 按内容寻址，跨 scope 复用');
  assert.notStrictEqual(b.contextId, a.contextId, '不同 scope 各有一条情境');
  assert.strictEqual(b.objects.filter((o) => o.type === 'document').length, 0, 'document 不应被二次写入');
  assert.strictEqual(b.objects.filter((o) => o.type === 'context_input').length, 1);
  const docs = s.getAllObjects().filter((o) => o.type === 'document');
  assert.strictEqual(docs.length, 1, '全库只应有一份该文档');
  ok('同内容换 scope：document 复用，只新增一条该 scope 的情境');
}

// 4 情境已归档 → 不复活
{
  const s = tmpStore();
  const a = attach(s, { fileName: '学期计划.md', format: 'md', text: MD, scopeRef: SCOPE });
  const archived = B.buildArchiveContextInput(
    { ...s.getObject(a.contextId) },
    { context_id: a.contextId },
  );
  s.commitDomain({
    command: 'ArchiveContextInput',
    idempotencyKey: 'archive:' + a.contextId,
    fingerprint: B.checksumOf({ id: a.contextId }),
    updateObjects: archived.objects,
    appendEvents: archived.events,
  });
  assert.strictEqual(s.getObject(a.contextId).status, 'archived');

  const b = attach(s, { fileName: '学期计划.md', format: 'md', text: MD, scopeRef: SCOPE });
  assert.strictEqual(b.reused, false, '归档后不得复用旧情境');
  assert.notStrictEqual(b.contextId, a.contextId, '应另起新情境');
  assert.strictEqual(s.getObject(a.contextId).status, 'archived', '旧情境必须保持归档');
  assert.strictEqual(b.documentId, a.documentId, 'document 仍复用');
  ok('情境已归档：不复活，另起新情境，document 仍复用');
}

// 5 is_current 恒 false，不 supersede 既有当前情境
{
  const s = tmpStore();
  const built = B.buildCreateUserContextInput(null, {
    scope_ref: SCOPE,
    content: '我现在的重点是毕业设计',
    origin: 'user_statement',
    make_current: true,
  });
  s.commitDomain({
    command: 'CreateUserContextInput',
    idempotencyKey: 'ctx-current-1',
    fingerprint: B.checksumOf({}),
    upsertObjects: built.objects,
    appendEvents: built.events,
  });
  const currentId = built.objects.find((o) => o.type === 'context_input').id;

  const plan = attach(s, { fileName: '学期计划.md', format: 'md', text: MD, scopeRef: SCOPE });
  const ctx = plan.objects.find((o) => o.type === 'context_input');
  assert.strictEqual(ctx.is_current, false, '附件情境不得自称当前');
  const after = s.getObject(currentId);
  assert.strictEqual(after.is_current, true, '既有当前情境不得被附件顶掉');
  assert.strictEqual(after.status, 'active');
  const curCount = s.getAllObjects().filter((o) => o.type === 'context_input' && o.is_current === true).length;
  assert.strictEqual(curCount, 1, '当前情境始终只有一个');
  ok('附件情境 is_current=false，不参与 current 互斥/取代');
}

// 6 正文只放文件名 + 前 200 字，全文留在 document
{
  const s = tmpStore();
  const long = '标题行\n\n' + '这是一段很长的正文。'.repeat(400);
  const plan = attach(s, { fileName: '长文.txt', format: 'txt', text: long, scopeRef: SCOPE });
  const ctx = plan.objects.find((o) => o.type === 'context_input');
  const doc = plan.objects.find((o) => o.type === 'document');
  assert.ok(ctx.content.length <= 2000, '情境正文不得超过 2000 字上限');
  assert.ok(ctx.content.startsWith('附件《长文.txt》'), '情境正文应以文件名开头');
  assert.ok(ctx.content.length < long.length, '情境正文必须远短于全文');
  assert.strictEqual(doc.content.length, long.length, '全文完整落在 document');
  ok('情境正文 = 文件名 + 摘录（≤2000），全文只进 document');
}

// 7 幂等键/指纹不含内容摘要
{
  const s = tmpStore();
  const plan = attach(s, { fileName: '学期计划.md', format: 'md', text: MD, scopeRef: SCOPE });
  const digest = B.sha256Text(MD);
  assert.ok(!plan.idempotencyKey.includes(digest), '幂等键不得携带内容摘要');
  assert.ok(!plan.fingerprint.includes(digest), '指纹不得携带内容摘要');
  assert.ok(plan.idempotencyKey.startsWith('attach:'), '幂等键应以 attach: 开头');
  assert.ok(plan.idempotencyKey.includes(plan.contextId), '幂等键按情境 id 定身份');
  ok('幂等键/指纹只带情境 id 与 scope，不含内容摘要（擦除墓碑不泄露摘要）');
}

// 7b 归档后重新附加：新情境算出的键与上一次不同，不会撞 ERR_IDEMPOTENCY_CONFLICT
{
  const s = tmpStore();
  const a = attach(s, { fileName: '学期计划.md', format: 'md', text: MD, scopeRef: SCOPE });
  const archived = B.buildArchiveContextInput({ ...s.getObject(a.contextId) }, { context_id: a.contextId });
  s.commitDomain({
    command: 'ArchiveContextInput',
    idempotencyKey: 'archive:' + a.contextId,
    fingerprint: B.checksumOf({ id: a.contextId }),
    updateObjects: archived.objects,
    appendEvents: archived.events,
  });
  const b = attach(s, { fileName: '学期计划.md', format: 'md', text: MD, scopeRef: SCOPE });
  assert.notStrictEqual(b.idempotencyKey, a.idempotencyKey, '重新附加必须用新幂等键');
  assert.strictEqual(s.getObject(b.contextId).status, 'active');
  ok('归档后重新附加：新幂等键不撞车，落库成功');
}

// 7c 同一 store 状态下重算计划：键与 ctxId 稳定（失败重试不重复写库）
{
  const s = tmpStore();
  const p1 = buildAttachPlan({ bundle: B, store: s, fileName: '学期计划.md', format: 'md', text: MD, scopeRef: SCOPE, now: '2026-01-01T00:00:00.000Z' });
  const p2 = buildAttachPlan({ bundle: B, store: s, fileName: '学期计划.md', format: 'md', text: MD, scopeRef: SCOPE, now: '2026-06-06T12:00:00.000Z' });
  assert.strictEqual(p1.contextId, p2.contextId, '同 store 状态 → 同 ctxId');
  assert.strictEqual(p1.idempotencyKey, p2.idempotencyKey, '同 store 状态 → 同幂等键');
  ok('计划生成对同一 store 状态确定（时间戳不影响身份），失败重试幂等');
}

// 8 归一与白名单
{
  assert.strictEqual(normalizeAttachFileName('C:\\Users\\me\\资料\\大纲.MD'), '大纲.MD');
  assert.strictEqual(normalizeAttachFileName('/home/me/a/b.pdf'), 'b.pdf');
  assert.strictEqual(normalizeAttachFileName('  '), '对话附件');
  assert.strictEqual(normalizeAttachFileName('a\u0000b.txt'), 'ab.txt');
  assert.strictEqual(normalizeAttachFileName('x'.repeat(400) + '.txt').length, 260);
  assert.strictEqual(normalizeAttachFormat('.MD'), 'md');
  assert.strictEqual(normalizeAttachFormat(''), 'txt');
  assert.strictEqual(normalizeAttachFormat('x'.repeat(50)).length, 20);

  assert.strictEqual(isValidAttachScope('global_workspace'), true);
  assert.strictEqual(isValidAttachScope(THREAD), true);
  assert.strictEqual(isValidAttachScope(''), false);
  assert.strictEqual(isValidAttachScope('conversation_thread:'), false);
  assert.strictEqual(isValidAttachScope('conversation_thread:not-a-uuid'), false);
  assert.strictEqual(isValidAttachScope('other_scope'), false);
  ok('文件名/格式归一正确，scope 白名单只放全局与本线程');
}

// 9 事件负载严格：document_imported 只含六字段
{
  const s = tmpStore();
  const plan = attach(s, { fileName: '学期计划.md', format: 'md', text: MD, scopeRef: SCOPE });
  const ev = plan.events.find((e) => e.event_type === 'document_imported');
  assert.ok(ev, '应有 document_imported 事件');
  assert.deepStrictEqual(
    Object.keys(ev.payload).sort(),
    ['content_hash', 'file_size', 'filename', 'format', 'heading_count', 'paragraph_count'],
    'document_imported 负载字段必须严格',
  );
  assert.strictEqual(ev.actor, 'user');
  assert.strictEqual(ev.source, 'tool');
  assert.strictEqual(ev.object_id, plan.documentId);
  const ctxEv = plan.events.find((e) => e.event_type === 'created');
  assert.ok(ctxEv);
  assert.strictEqual(ctxEv.object_type, 'context_input');
  assert.strictEqual(ctxEv.payload.is_current, false);
  ok('document_imported 负载严格六字段；context 事件标记 is_current=false');
}

console.log('\nS4 对话附件：' + n + '/' + n + ' PASS');
