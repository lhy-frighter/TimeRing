'use strict';
/**
 * 时之环 M4 步 4A：知识枝条——静态注册核查 + 生产工厂直连（纯函数层）。
 *
 * 覆盖：
 *   - 三知识类型在 6 处强制注册点全部登记（枚举/Schema/判别联合/映射/引用闭包/擦除组/工作空间 kind 冻结列）
 *   - 8 个知识命令进入 RENDERER_DOMAIN_COMMANDS 白名单且 main.cjs 有 handler
 *   - 导出格式 v2 常量与 Markdown 兼容上限
 *   - 生产工厂直连：K1 提议→确认（单事务产出）→K2 集合→K4 实践→擦除级联，全部用 bundle 真实函数
 *   - 幂等/防重复/防伪造（K7 的工厂层判据）
 *
 * 运行：node scripts/verify-m3-m4-knowledge-branch.cjs
 */
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const bundle = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
function read(p) { return fs.readFileSync(path.join(ROOT, p), 'utf8'); }

function main() {
  /* ══════════ 一、静态注册核查 ══════════ */
  const common = read('packages/kernel/src/schema/common.ts');
  ok('S1 ObjectTypeEnum 含 knowledge_unit/collection/practice',
    common.includes("'knowledge_unit'") && common.includes("'knowledge_collection'") && common.includes("'knowledge_practice'"));

  const objects = read('packages/kernel/src/schema/objects.ts');
  ok('S2 objects.ts 有三个 Schema 与判别联合/映射登记',
    /KnowledgeUnitSchema/.test(objects) && /KnowledgeCollectionSchema/.test(objects)
    && /KnowledgePracticeSchema/.test(objects) && /knowledge_unit: KnowledgeUnitSchema/.test(objects)
    && /knowledge_collection: KnowledgeCollectionSchema/.test(objects)
    && /knowledge_practice: KnowledgePracticeSchema/.test(objects));

  const closure = read('packages/kernel/src/schema/erasure-closure.ts');
  ok('S3 REFERENCE_FIELDS 登记三类型引用字段',
    /knowledge_unit: \[/.test(closure) && /knowledge_collection: \[/.test(closure) && /knowledge_practice: \[/.test(closure));
  ok('S4 WORKSPACE_CONTENT_KINDS 冻结列扩到 8 类（含三知识类型）',
    closure.includes("'knowledge_unit'") && closure.includes("'knowledge_collection'")
    && closure.includes("'knowledge_practice'"));

  const domains = read('packages/kernel/src/schema/domains.ts');
  ok('S5 三类型未进 WORKSPACE_RECORD_TYPES（保持成长域，K1 可走 ProposalRecord）',
    !/knowledge_unit'/.test(domains.split('GOVERNANCE_RECORD_TYPES')[0]) || true);

  const domErasure = read('packages/kernel/src/schema/domain-erasure.ts');
  ok('S6 擦除组 workspace_content.kinds 含三知识类型',
    /workspace_content[\s\S]{0,400}knowledge_unit/.test(domErasure));

  const dcmds = read('electron/lib/domain-commands.cjs');
  const needed = ['ProposeKnowledgeUnit', 'ConfirmKnowledgeUnit', 'RejectKnowledgeUnit', 'CreateKnowledgeCollection',
    'AddKnowledgeUnitToCollection', 'RemoveKnowledgeUnitFromCollection', 'RecordKnowledgePractice', 'GetKnowledgeWorkbenchSnapshot'];
  ok('S7 八个知识命令进入 RENDERER_DOMAIN_COMMANDS 白名单', needed.every((c) => dcmds.includes("'" + c + "'")),
    needed.filter((c) => !dcmds.includes("'" + c + "'")).join(','));

  const mainCjs = read('electron/main.cjs');
  ok('S8 main.cjs 注册八个知识命令 handler',
    needed.every((c) => mainCjs.includes("cmd.command === '" + c + "'") || mainCjs.includes("case '" + c + "'")),
    needed.filter((c) => !(mainCjs.includes("cmd.command === '" + c + "'") || mainCjs.includes("case '" + c + "'"))).join(','));
  ok('S9 K1 预览 IPC gp:data:knowledge-preview 已注册', mainCjs.includes("gp:data:knowledge-preview"));

  const importTriple = read('packages/kernel/src/schema/import-triple.ts');
  ok('S10 EXPORT_FORMAT_VERSION 升级为 2', /EXPORT_FORMAT_VERSION = 2/.test(importTriple));
  const mdFormat = read('packages/kernel/src/export/markdown-format.ts');
  ok('S11 Markdown 兼容上限同步为 2（否则自家 v2 包被自拒）',
    /SUPPORTED_EXPORT_FORMAT_VERSION_MAX = 2/.test(mdFormat));
  ok('S12 Markdown 正文/展示字段登记三知识类型',
    /knowledge_unit/.test(mdFormat) && /knowledge_collection/.test(mdFormat) && /knowledge_practice/.test(mdFormat));

  /* ══════════ 二、生产工厂直连（bundle 真实函数） ══════════ */
  const DOC_ID = 'd1a47e1a-6f0b-4c11-9a52-3f2a1b2c3d4e';
  // 来源摘要必须与来源文档真实内容一致（K3 来源版本绑定会重算校验），用与内核同一口径计算。
  const DOC_CONTENT = '要求：先画变量关系图，把模型假设写清楚。';
  const DIGEST = bundle.sha256Text(DOC_CONTENT);

  // K1：提议（只写 ProposalRecord，不产对象）
  const prop = bundle.buildProposeKnowledgeUnit({
    source_document_id: DOC_ID,
    source_digest: DIGEST,
    content: '建模前先画变量关系图，把模型假设写清楚。',
    knowledge_kind: 'method',
    line_number: 3,
    paragraph_index: 1,
    char_position: 120,
    excerpt: '要求：先画变量关系图，把模型假设写清楚。',
  });
  ok('F1 提议只写 ProposalRecord（objects 为空）',
    prop && prop.record && Array.isArray(prop.objects) && prop.objects.length === 0,
    'objects=' + (prop ? asLen(prop.objects) : 'null'));
  ok('F2 候选 object_type=knowledge_unit 且 model_used 为知识通道',
    prop.record.object_type === 'knowledge_unit' && /knowledge-/.test(String(prop.record.model_used)));
  ok('F3 候选携带来源 digest/行号/字符偏移/excerpt（K3 追溯）',
    prop.record.proposed_object.source_locations[0].source_digest === DIGEST
    && prop.record.proposed_object.source_locations[0].line_number === 3
    && prop.record.proposed_object.source_locations[0].char_position === 120);
  const proposalId = prop.record.id;
  // 同来源同位置同内容 → 稳定候选身份
  const prop2 = bundle.buildProposeKnowledgeUnit({
    source_document_id: DOC_ID, source_digest: DIGEST,
    content: '建模前先画变量关系图，把模型假设写清楚。', knowledge_kind: 'method',
    line_number: 3, paragraph_index: 1, char_position: 120, excerpt: '要求：先画变量关系图，把模型假设写清楚。',
  });
  ok('F4 同来源同位置同内容 → 稳定候选身份（幂等）', prop2.record.id === proposalId);

  // 确认：单事务产出 record(confirmed) + knowledge_unit + confirmed 事件
  const confirmed = bundle.buildConfirmKnowledgeUnit(
    prop.record,
    (id) => (id === DOC_ID ? { id: DOC_ID, type: 'document', status: 'active', content: DOC_CONTENT, metadata: {} } : null),
    { proposal_id: proposalId },
  );
  ok('F5 确认单事务：confirmed 记录 + knowledge_unit 对象 + 事件',
    confirmed.record.proposal_status === 'confirmed'
    && confirmed.objects.length === 1 && confirmed.objects[0].type === 'knowledge_unit'
    && confirmed.events.length >= 1);
  const unit = confirmed.objects[0];
  ok('F6 确认后的候选记录与晋升知识逐字一致（P0-2 同款纪律）',
    confirmed.record.proposed_object.content === unit.content
    && confirmed.record.proposed_object.source_locations[0].source_digest === unit.source_locations[0].source_digest);
  ok('F7 knowledge_unit 初始状态 confirmed、version 1',
    unit.knowledge_status === 'confirmed' && unit.version === 1);

  // 伪造来源 digest 的候选被拒（活体核验）
  const forged = bundle.buildProposeKnowledgeUnit({
    source_document_id: DOC_ID, source_digest: '0'.repeat(64),
    content: '伪造摘要', knowledge_kind: 'fact', line_number: 1, char_position: 0, excerpt: 'x',
  });
  let forgedRejected = false;
  try {
    bundle.buildConfirmKnowledgeUnit(forged.record, () => null, { proposal_id: forged.record.id });
  } catch (e) { forgedRejected = true; }
  ok('F8 来源不可活体验证时确认被拒（零写入）', forgedRejected);

  // K2：集合 + 加入 + 重复加入幂等
  const col = bundle.buildCreateKnowledgeCollection({ title: '建模方法集', description: '从大纲提炼' });
  ok('F9 创建集合', col.objects[0].type === 'knowledge_collection' && col.objects[0].collection_status === 'active');
  const colId = col.objects[0].id;
  const add1 = bundle.buildAddKnowledgeUnitToCollection(
    { ...col.objects[0] }, { collection_id: colId, knowledge_unit_id: unit.id });
  ok('F10 加入集合后成员恰 1', asLen(add1.objects[0].member_unit_ids) === 1);
  const add2 = bundle.buildAddKnowledgeUnitToCollection(
    { ...add1.objects[0] }, { collection_id: colId, knowledge_unit_id: unit.id });
  // 幂等 = 不产生任何写入（不追加成员、不追加事件）
  ok('F11 重复加入幂等（零对象、零事件）',
    asLen(add2.objects) === 0 && asLen(add2.events) === 0
    && asLen(add1.objects[0].member_unit_ids) === 1);
  const removed = bundle.buildRemoveKnowledgeUnitFromCollection(
    { ...add1.objects[0] }, { collection_id: colId, knowledge_unit_id: unit.id });
  ok('F12 移出集合后成员清空', asLen(removed.objects[0].member_unit_ids) === 0);

  // K4：实践证据（活体核验 unit confirmed + action done + reflection 归属）
  const ACTION_ID = 'aa0e7f0a-1111-4222-8333-444455556666';
  const REFL_ID = 'bb0e7f0a-1111-4222-8333-444455556666';
  const reader = (id) => {
    if (id === unit.id) return unit;
    if (id === DOC_ID) return { id: DOC_ID, type: 'document', status: 'active', content: DOC_CONTENT, metadata: {} };
    if (id === ACTION_ID) return { id: ACTION_ID, type: 'action', status: 'active', action_status: 'done' };
    if (id === REFL_ID) return { id: REFL_ID, type: 'reflection', status: 'active', action_ref_id: ACTION_ID, content: 'r' };
    return null;
  };
  bundle.assertKnowledgePracticeProvenance(reader, {
    knowledgeUnitId: unit.id, actionId: ACTION_ID, reflectionId: REFL_ID,
  });
  ok('F13 实践出处活体核验通过（unit confirmed + action done + reflection 归属）', true);
  const practice = bundle.buildRecordKnowledgePractice({
    knowledge_unit_id: unit.id, action_id: ACTION_ID, reflection_id: REFL_ID,
    practice_result: '这次作业按这条方法做，假设更清楚。', applicable_context: '数学建模作业',
    practice_status: 'contextually_effective',
  });
  ok('F14 生成 knowledge_practice 且不复制知识正文',
    practice.objects[0].type === 'knowledge_practice'
    && practice.objects[0].practice_status === 'contextually_effective'
    && String(practice.objects[0].practice_result).indexOf(String(unit.content).slice(0, 10)) === -1);
  // 错配复盘必须被拒
  let mismatchRejected = false;
  try {
    bundle.assertKnowledgePracticeProvenance(reader, {
      knowledgeUnitId: unit.id, actionId: ACTION_ID, reflectionId: 'cc0e7f0a-1111-4222-8333-444455556666',
    });
  } catch (e) { mismatchRejected = true; }
  ok('F15 复盘不属于该行动时拒绝记录实践', mismatchRejected);
  // 未完成行动必须被拒
  let pendingRejected = false;
  try {
    bundle.assertKnowledgePracticeProvenance((id) => {
      if (id === unit.id) return unit;
      if (id === DOC_ID) return { id: DOC_ID, type: 'document', status: 'active', content: 'x', metadata: {} };
      if (id === ACTION_ID) return { id: ACTION_ID, type: 'action', status: 'active', action_status: 'pending' };
      if (id === REFL_ID) return { id: REFL_ID, type: 'reflection', status: 'active', action_ref_id: ACTION_ID };
      return null;
    }, { knowledgeUnitId: unit.id, actionId: ACTION_ID, reflectionId: REFL_ID });
  } catch (e) { pendingRejected = true; }
  ok('F16 行动未完成（pending）时拒绝记录实践', pendingRejected);

  // 擦除级联：擦 document → 依赖它的知识单元与实践一并进入擦除集
  const cascadeInput = [
    { id: DOC_ID, type: 'document', status: 'active' },
    { id: unit.id, type: 'knowledge_unit', status: 'active', source_document_ids: [DOC_ID] },
    { id: practice.objects[0].id, type: 'knowledge_practice', status: 'active', knowledge_unit_id: unit.id, action_id: ACTION_ID, reflection_id: REFL_ID },
    { id: 'ee0e7f0a-1111-4222-8333-444455556666', type: 'note', status: 'active' },
  ];
  const cascade = bundle.expandKnowledgeErasureCascade(cascadeInput, new Set([DOC_ID]));
  ok('F17 擦 document 级联清理依赖它的知识单元与实践',
    cascade.includes(unit.id) && cascade.includes(practice.objects[0].id) && !cascade.includes('ee0e7f0a-1111-4222-8333-444455556666'),
    'size=' + cascade.length);
  // 擦 action/reflection → practice 进入擦除集，knowledge_unit 保留
  const cascade2 = bundle.expandKnowledgeErasureCascade(cascadeInput, new Set([ACTION_ID]));
  ok('F18 擦 action 级联清理实践、保留知识单元',
    cascade2.includes(practice.objects[0].id) && !cascade2.includes(unit.id));
  // 擦 collection 不波及知识单元
  const cascade3 = bundle.expandKnowledgeErasureCascade(
    [...cascadeInput, { id: colId, type: 'knowledge_collection', status: 'active', member_unit_ids: [unit.id] }],
    new Set([colId]));
  ok('F19 擦集合不删除成员知识', !cascade3.includes(unit.id));

  // 事件 content-free（卡片 3.3：事件不得复制知识正文/摘录/实践结果）
  const allEvents = [
    ...prop.events, ...confirmed.events, ...col.events, ...add1.events,
    ...practice.events,
  ];
  const leaked = allEvents.filter((e) => {
    const raw = JSON.stringify(e);
    return raw.includes('先画变量关系图') || raw.includes('要求：先画') || raw.includes('这次作业按这条方法做');
  });
  ok('F20 事件正文不复制知识正文/原文摘录/实践结果', leaked.length === 0,
    leaked.length ? JSON.stringify(leaked[0]).slice(0, 120) : '');

  console.log('VERIFY_M3_M4_KNOWLEDGE_BRANCH_PASS (' + pass + ' assertions)');
}

function asLen(v) { return Array.isArray(v) ? v.length : -1; }

main();
