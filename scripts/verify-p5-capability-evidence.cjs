'use strict';
/**
 * P5「能力证据与下一次使用」契约专项（纯 Node，无 Electron、无网络）。
 *
 * 覆盖开工卡 P5/P7 里**可以在离线证明**的部分：
 *   A. kernel 状态机：一套一目标、条目上限、重复实践拒绝、base_revision 冲突、
 *      选中是唯一导出开关；非法输入一律稳定码。
 *   B. 活体链：实践→知识（confirmed）→行动（done）→复盘（属于该行动）四环；
 *      任一环失效 → state=invalid + 对应原因，且**不返回任何正文**；
 *      能力缺口是用户自己的判断，失效时仍保留。
 *   C. 选择与跳过：selected 且 live 才导出；未选中与失效**分类回报**，不静默。
 *   D. Markdown：只含选中条目、状态人读化、末行固定免责声明、不含未选中正文。
 *   E. 存储：信封严格（未知键拒绝、损坏 fail-closed）、一次原子写、删除整套。
 *   F. 擦除闭包：子集按结构化引用（目标 + 实践）过滤，自由文本不参与归属；
 *      全局删除整文件；plan 在、执行缺失 → DRIFT 不猜写。
 *   G. 静态接线门：主进程命令族、渲染端白名单、页面 test-id、导航与首页文案、
 *      写点登记（21 项含 main.cjs:evidenceExportFs）、D3b 冻结片 erasure 白名单。
 *
 * 运行：node scripts/verify-p5-capability-evidence.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
function throwsCode(name, code, fn) {
  try {
    fn();
  } catch (e) {
    ok(name, e && e.code === code, 'actual=' + String(e && (e.code || e.message)).slice(0, 140));
    return;
  }
  throw new Error('断言失败: ' + name + '（未抛出 ' + code + '）');
}
function readSrc(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const K = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const EV = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-capability-evidence.cjs'));
const STORE = require(path.join(ROOT, 'electron', 'lib', 'evidence', 'capability-evidence.cjs'));

const NOW = '2026-12-02T10:00:00.000Z';
const LATER = '2026-12-02T11:00:00.000Z';
const uuid = () => crypto.randomUUID();

/* ---------------------- 夹具：一条完整活体链 ---------------------- */
function makeChain(overrides) {
  const o = overrides || {};
  const unitId = uuid();
  const actionId = uuid();
  const reflectionId = uuid();
  const practiceId = uuid();
  const objects = {
    [unitId]: {
      id: unitId,
      type: 'knowledge_unit',
      status: 'active',
      knowledge_status: 'confirmed',
      content: '建模前先把变量关系画出来，再写假设，最后才动数据。',
    },
    [actionId]: {
      id: actionId,
      type: 'action',
      status: 'active',
      action_status: 'done',
      title: '完成一次完整的数学建模时间规划练习',
      completed_at: '2026-11-20T09:00:00.000Z',
    },
    [reflectionId]: {
      id: reflectionId,
      type: 'reflection',
      status: 'active',
      action_ref_id: actionId,
      content: '先画变量关系图，把假设写清楚，再开始检验模型，会比直接上手更快。',
    },
    [practiceId]: {
      id: practiceId,
      type: 'knowledge_practice',
      status: 'active',
      knowledge_unit_id: unitId,
      action_id: actionId,
      reflection_id: reflectionId,
      practice_result: '按这个顺序做了一次，确实少走了两步弯路。',
      practice_status: 'contextually_effective',
      confirmed_at: '2026-11-21T09:00:00.000Z',
    },
  };
  if (o.drop) delete objects[o.drop];
  if (o.patch) Object.assign(objects[o.patch.id], o.patch.fields);
  return {
    unitId,
    actionId,
    reflectionId,
    practiceId,
    read: (id) => objects[id] ?? null,
    objects,
  };
}

/* ============================ A. kernel 状态机 ============================ */
console.log('\n== A. kernel 状态机 ==');
const set0 = K.buildEvidenceSet({ set_id: uuid(), goal_id: uuid(), title: '建模能力证据', now: NOW });
ok('A1 新建证据集：空条目、revision=1、首条 change_log 是 create',
  set0.items.length === 0 && set0.revision === 1 && set0.change_log[0].intent === 'create');

const edited = K.applyEvidenceSetEdit(set0, { base_revision: 1, title: '建模与检验', summary: '一句话说明', now: LATER });
ok('A2 保存标题与说明：revision+1 且记录字段',
  edited.revision === 2 && edited.title === '建模与检验' && edited.change_log.at(-1).intent === 'update_set');

throwsCode('A3 base_revision 不符 → REVISION_CONFLICT（后写者失败）',
  'ERR_EVIDENCE_REVISION_CONFLICT',
  () => K.applyEvidenceSetEdit(edited, { base_revision: 1, title: 'x', now: LATER }));

const blankTitle = K.applyEvidenceSetEdit(set0, { base_revision: 1, title: '   ', now: LATER });
ok('A4 空标题回退到原标题（不静默写成空串）', blankTitle.title === '建模能力证据');

const chain = makeChain();
const withItem = K.applyEvidenceItemAdd(set0, {
  item_id: uuid(), practice_id: chain.practiceId, capability_gap: '不会先画关系图', applicable_context: '多变量、需要取舍的题', now: LATER,
});
ok('A5 加入证据：默认未选中、order 从 0 起',
  withItem.items.length === 1 && withItem.items[0].selected === false && withItem.items[0].order === 0);

throwsCode('A6 同一实践重复加入 → PRACTICE_DUPLICATE',
  'ERR_EVIDENCE_PRACTICE_DUPLICATE',
  () => K.applyEvidenceItemAdd(withItem, { item_id: uuid(), practice_id: chain.practiceId, now: LATER }));

// 上限：把条目堆到 100 后第 101 条必须拒绝
let full = set0;
for (let i = 0; i < K.CAPABILITY_EVIDENCE_ITEM_MAX; i += 1) {
  full = K.applyEvidenceItemAdd(full, { item_id: uuid(), practice_id: uuid(), now: LATER });
}
throwsCode('A7 条目达上限 → ITEM_LIMIT', 'ERR_EVIDENCE_ITEM_LIMIT',
  () => K.applyEvidenceItemAdd(full, { item_id: uuid(), practice_id: uuid(), now: LATER }));

const itemId = withItem.items[0].item_id;
const gapEdited = K.applyEvidenceItemEdit(withItem, { item_id: itemId, capability_gap: '不会先画关系图（已修）', now: LATER });
ok('A8 编辑缺口：只改用户判断、不碰 practice 引用',
  gapEdited.items[0].capability_gap === '不会先画关系图（已修）'
  && gapEdited.items[0].practice_id === chain.practiceId
  && gapEdited.items[0].edited_at === LATER);

throwsCode('A9 编辑不存在的条目 → SET_NOT_FOUND', 'ERR_EVIDENCE_SET_NOT_FOUND',
  () => K.applyEvidenceItemEdit(withItem, { item_id: uuid(), capability_gap: 'x', now: LATER }));

const selected = K.applyEvidenceSelection(withItem, { selected_item_ids: [itemId], now: LATER });
ok('A10 选中：selected=true 且记录 set_selection',
  selected.items[0].selected === true && selected.change_log.at(-1).intent === 'set_selection');
ok('A11 选中不变时返回原对象（不产生空写）',
  K.applyEvidenceSelection(selected, { selected_item_ids: [itemId], now: LATER }) === selected);

const removed = K.applyEvidenceItemRemove(selected, { item_id: itemId, now: LATER });
ok('A12 移除证据：条目消失且 revision 前进', removed.items.length === 0 && removed.revision === selected.revision + 1);

/* ============================ B. 活体链 ============================ */
console.log('\n== B. 活体链与失效原因 ==');
const liveChain = makeChain();
const liveItem = { item_id: uuid(), practice_id: liveChain.practiceId, capability_gap: '不会先画关系图', applicable_context: '多变量题', selected: true, added_at: NOW, edited_at: null, order: 0 };
const liveRes = K.resolveEvidenceItemState(liveItem, liveChain.read);
ok('B1 四环齐 → state=live 且带回只读引用',
  liveRes.state === 'live' && liveRes.invalid_reason === null
  && liveRes.unit_title.includes('变量关系') && liveRes.action_title.includes('数学建模')
  && liveRes.practice_status === 'contextually_effective' && liveRes.reflection_excerpt.length > 0);

const missingPractice = K.resolveEvidenceItemState(liveItem, () => null);
ok('B2 实践记录不在 → PRACTICE_UNAVAILABLE 且不返回正文',
  missingPractice.state === 'invalid'
  && missingPractice.invalid_reason === 'ERR_PRACTICE_UNAVAILABLE'
  && missingPractice.practice_result === '' && missingPractice.reflection_excerpt === ''
  && missingPractice.unit_title === '' && missingPractice.action_title === '');
ok('B3 失效时仍保留能力缺口与适用情境（那是用户的判断，不是被擦的事实）',
  missingPractice.capability_gap === '不会先画关系图' && missingPractice.applicable_context === '多变量题');

// 注意：以下每条都必须基于**同一条链**改一个环，否则 practice_id 对不上，
// 会退化成 B2 的 PRACTICE_UNAVAILABLE，看起来"通过"其实没测到该环。
const unconfirmedChain = makeChain();
const liveItemU = { ...liveItem, practice_id: unconfirmedChain.practiceId };
unconfirmedChain.objects[unconfirmedChain.unitId].knowledge_status = 'proposed';
const resUnit = K.resolveEvidenceItemState(liveItemU, unconfirmedChain.read);
ok('B4 知识未确认 → UNIT_UNAVAILABLE', resUnit.invalid_reason === 'ERR_PRACTICE_UNIT_UNAVAILABLE' && resUnit.state === 'invalid');

const notDone = makeChain();
const liveItemD = { ...liveItem, practice_id: notDone.practiceId };
notDone.objects[notDone.actionId].action_status = 'pending';
ok('B5 行动未完成 → ACTION_UNAVAILABLE',
  K.resolveEvidenceItemState(liveItemD, notDone.read).invalid_reason === 'ERR_PRACTICE_ACTION_UNAVAILABLE');

const wrongReflection = makeChain();
const liveItemR = { ...liveItem, practice_id: wrongReflection.practiceId };
wrongReflection.objects[wrongReflection.reflectionId].action_ref_id = uuid();
ok('B6 复盘不属于该行动 → REFLECTION_UNAVAILABLE',
  K.resolveEvidenceItemState(liveItemR, wrongReflection.read).invalid_reason === 'ERR_PRACTICE_REFLECTION_UNAVAILABLE');

const erasedChain = makeChain();
const liveItemE = { ...liveItem, practice_id: erasedChain.practiceId };
delete erasedChain.objects[erasedChain.unitId];
const erasedRes = K.resolveEvidenceItemState(liveItemE, erasedChain.read);
ok('B7 知识被擦除 → 失效且不泄漏已擦正文',
  erasedRes.state === 'invalid' && erasedRes.unit_title === '' && erasedRes.reflection_excerpt === ''
  && erasedRes.invalid_reason === 'ERR_PRACTICE_UNIT_UNAVAILABLE');

/* ============================ C. 选择与跳过 ============================ */
console.log('\n== C. 选择与跳过分类 ==');
const chainA = makeChain();
const chainB = makeChain();
// 两条条目：一条活体且选中，一条失效且选中，一条活体但未选中
const brokenChain = makeChain();
delete brokenChain.objects[brokenChain.unitId];
const multiSet = {
  set_id: uuid(), goal_id: uuid(), title: '混合证据', summary: '',
  items: [
    { item_id: uuid(), practice_id: chainA.practiceId, capability_gap: 'g1', applicable_context: 'c1', selected: true, added_at: NOW, edited_at: null, order: 0 },
    { item_id: uuid(), practice_id: brokenChain.practiceId, capability_gap: 'g2', applicable_context: 'c2', selected: true, added_at: NOW, edited_at: null, order: 1 },
    { item_id: uuid(), practice_id: chainB.practiceId, capability_gap: 'g3', applicable_context: 'c3', selected: false, added_at: NOW, edited_at: null, order: 2 },
  ],
  created_at: NOW, updated_at: NOW, revision: 1, change_log: [],
};
const reader = (id) => chainA.read(id) ?? chainB.read(id) ?? brokenChain.read(id);
const picked = K.selectEvidenceItems(multiSet, reader);
ok('C1 只有「选中且活体」进导出（1 条）', picked.exportable.length === 1 && picked.exportable[0].capability_gap === 'g1');
ok('C2 跳过项分类回报：未选中 + 失效原因',
  picked.skipped.length === 2
  && picked.skipped.some((s) => s.reason === 'not_selected')
  && picked.skipped.some((s) => s.reason === 'ERR_PRACTICE_UNIT_UNAVAILABLE'));
ok('C3 解析顺序按 order（不依赖数组原始顺序）',
  K.resolveEvidenceSet(multiSet, reader).map((r) => r.capability_gap).join(',') === 'g1,g2,g3');

/* ============================ D. Markdown ============================ */
console.log('\n== D. 导出 Markdown ==');
const md = K.buildCapabilityEvidenceMarkdown({
  set: { ...multiSet, title: '混合证据', summary: '这一套讲建模顺序' },
  goalTitle: '把数学建模练到能独立完成',
  goalAvailable: true,
  items: picked.exportable,
  generatedAt: '2026-12-02T12:00:00.000Z',
});
ok('D1 只含选中条目正文', md.includes('变量关系') && !md.includes('c3'));
ok('D2 状态人读化（不输出英文枚举）', md.includes('在这个情境里有效') && !md.includes('contextually_effective'));
ok('D3 能力缺口与适用情境成段出现', md.includes('- 能力缺口：g1') && md.includes('- 适用情境：c1'));
ok('D4 末行固定免责声明', md.trimEnd().endsWith('本文件由成长合伙人在本机生成，只包含你在证据集中明确选中的条目。'));
const mdNoGoal = K.buildCapabilityEvidenceMarkdown({
  set: multiSet, goalTitle: 'x', goalAvailable: false, items: picked.exportable, generatedAt: NOW,
});
ok('D5 目标不可用时不泄漏目标标题', mdNoGoal.includes('（目标已不可用）') && !mdNoGoal.includes('长期目标：x'));

/* ============================ E. 存储 ============================ */
console.log('\n== E. 存储与信封 ==');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p5-'));
const dataDir = path.join(tmp, 'growth-data');

ok('E1 目录不存在时读为空（present=false）',
  EV.readSetsStrict(dataDir).present === false && EV.readSetsStrict(dataDir).sets.length === 0);

const created = STORE.createSet(dataDir, {
  setId: uuid(), goalId: uuid(), title: '第一套', summary: '', now: NOW, goalAvailable: true,
});
ok('E2 创建成功并落盘', created.existing === false && EV.readSetsStrict(dataDir).sets.length === 1);

const again = STORE.createSet(dataDir, {
  setId: uuid(), goalId: created.set.goal_id, title: '第二套', summary: '', now: NOW, goalAvailable: true,
});
ok('E3 一个目标一套：重复创建返回既有集合', again.existing === true && again.set.set_id === created.set.set_id);

throwsCode('E4 目标不可用 → GOAL_UNAVAILABLE', 'ERR_EVIDENCE_GOAL_UNAVAILABLE',
  () => STORE.createSet(dataDir, { setId: uuid(), goalId: uuid(), title: 'x', summary: '', now: NOW, goalAvailable: false }));

const chainS = makeChain();
const addedS = STORE.addItem(dataDir, {
  setId: created.set.set_id, itemId: uuid(), practiceId: chainS.practiceId,
  capabilityGap: '不会先画关系图', applicableContext: '多变量题', now: LATER,
});
ok('E5 加条目落盘（revision 前进）', addedS.items.length === 1 && addedS.revision > created.set.revision);

throwsCode('E6 重复实践落盘时也拒绝', 'ERR_EVIDENCE_PRACTICE_DUPLICATE',
  () => STORE.addItem(dataDir, { setId: created.set.set_id, itemId: uuid(), practiceId: chainS.practiceId, now: LATER }));

// 损坏 fail-closed：手工写入未知键
const file = EV.setsPath(dataDir);
const rawOk = JSON.parse(fs.readFileSync(file, 'utf8'));
rawOk.sets[0].extra_key = 'x';
fs.writeFileSync(file, JSON.stringify(rawOk), 'utf8');
throwsCode('E7 未知键 → STORAGE_CORRUPT（fail-closed，不静默修）', 'ERR_STORAGE_CORRUPT',
  () => EV.readSetsStrict(dataDir));
// 恢复
delete rawOk.sets[0].extra_key;
fs.writeFileSync(file, JSON.stringify(rawOk), 'utf8');
ok('E8 修好后可继续读', EV.readSetsStrict(dataDir).sets.length === 1);

const listed = STORE.listSets(dataDir);
ok('E9 列表可读', listed.length === 1 && listed[0].set_id === created.set.set_id);

const deleted = STORE.deleteSet(dataDir, created.set.set_id);
ok('E10 删除整套后文件里没有它', deleted.deleted === true && STORE.listSets(dataDir).length === 0);

/* ============================ F. 擦除闭包 ============================ */
console.log('\n== F. 擦除闭包 ==');
const edir = path.join(tmp, 'erasure-data');
const g1 = uuid();
const p1 = uuid();
const p2 = uuid();
const s1 = { set_id: uuid(), goal_id: g1, title: '提到 p2 的名字但不引用它', summary: '这条集合的说明里写了别的实践', items: [
  { item_id: uuid(), practice_id: p1, capability_gap: '', applicable_context: '', selected: false, added_at: NOW, edited_at: null, order: 0 },
], created_at: NOW, updated_at: NOW, revision: 1, change_log: [] };
const s2 = { set_id: uuid(), goal_id: uuid(), title: '另一套', summary: '', items: [
  { item_id: uuid(), practice_id: p2, capability_gap: '', applicable_context: '', selected: false, added_at: NOW, edited_at: null, order: 0 },
], created_at: NOW, updated_at: NOW, revision: 1, change_log: [] };
EV.rewriteSetsStrict(edir, [s1, s2]);

ok('F1 setReferences 只按目标归属（不把条目实践算成集合归属）',
  JSON.stringify(EV.setReferences(s1)) === JSON.stringify([g1]));

const snap = EV.snapshotSetIds(edir);
ok('F2 快照：无 TTL，全部在盘集合都算存活', snap.file_present === true && snap.live_ids.length === 2 && snap.expired_count === 0);

// F1b/F1c：擦一条实践不能让整份证据集消失——只摘引用，集合与判断留着
const detached = EV.detachRemovedPractices(edir, [p1]);
const afterDetach = EV.readSetsStrict(edir).sets.find((s) => s.set_id === s1.set_id);
ok('F1b 擦掉来源实践后集合仍在、条目仍在（只把引用摘空）',
  detached.changed_sets === 1 && detached.detached_items === 1
  && !!afterDetach && afterDetach.items.length === 1
  && afterDetach.items[0].practice_id === null);
ok('F1c 摘引用不动用户判断（能力缺口与适用情境原样保留）',
  afterDetach.items[0].capability_gap === s1.items[0].capability_gap
  && afterDetach.items[0].applicable_context === s1.items[0].applicable_context
  && afterDetach.items[0].item_id === s1.items[0].item_id);
ok('F1d 摘引用留下 system 审计痕迹（intent=detach_source）',
  afterDetach.change_log.some((e) => e.intent === 'detach_source' && e.actor === 'system'));
const detachAgain = EV.detachRemovedPractices(edir, [p1]);
ok('F1e 重复摘同一引用幂等（已为空不再写盘）',
  detachAgain.changed_sets === 0 && detachAgain.detached_items === 0);

const planned = [s2.set_id];
const sub = EV.applySubsetFilter(edir, planned);
ok('F3 子集过滤：删掉指定集合、其余保留',
  sub.deleted_ids.length === 1 && sub.already_absent_ids.length === 0
  && EV.readSetsStrict(edir).sets.length === 1 && EV.readSetsStrict(edir).sets[0].set_id === s1.set_id);

const sub2 = EV.applySubsetFilter(edir, planned);
ok('F4 幂等：再删同一集合进 already_absent', sub2.deleted_ids.length === 0 && sub2.already_absent_ids.length === 1);

throwsCode('F5 plan 在、执行缺失且 planned 非空 → DRIFT（不猜写）', 'ERR_ERASURE_DRAFTS_DRIFT',
  () => EV.applySubsetFilter(path.join(tmp, 'never-created'), [uuid()]));

const emptyFilter = EV.applySubsetFilter(path.join(tmp, 'never-created'), []);
ok('F6 文件不存在且 planned 为空 → 幂等成功', emptyFilter.deleted_ids.length === 0);

const globalRes = EV.applyGlobalFileDelete(edir);
ok('F7 全局删除整文件', globalRes.file_present_before === true && EV.readSetsStrict(edir).present === false);
const globalRes2 = EV.applyGlobalFileDelete(edir);
ok('F8 全局删除幂等', globalRes2.file_present_before === false);

/* ============================ G. 静态接线门 ============================ */
console.log('\n== G. 静态接线门 ==');
const mainSrc = readSrc('electron/main.cjs');
const domainSrc = readSrc('electron/lib/domain-commands.cjs');
const pageSrc = readSrc('apps/web/src/pages/CapabilityEvidencePage.tsx');
const sidebarSrc = readSrc('apps/web/src/components/Sidebar.tsx');
const appSrc = readSrc('apps/web/src/App.tsx');
const recallSrc = readSrc('apps/web/src/components/ExperienceRecall.tsx');
const settingsSrc = readSrc('apps/web/src/lib/recall-settings.ts');
const classifierSrc = readSrc('electron/lib/erasure/persistence-write-classifier.cjs');
const step5Src = readSrc('scripts/verify-m3-d3b-2-step5.cjs');
const coordinatorSrc = readSrc('electron/lib/erasure/erasure-coordinator.cjs');

const COMMANDS = [
  'CapabilityEvidenceList', 'CapabilityEvidenceGet', 'CapabilityEvidenceCreate',
  'CapabilityEvidenceSave', 'CapabilityEvidenceAddItem', 'CapabilityEvidenceEditItem',
  'CapabilityEvidenceRemoveItem', 'CapabilityEvidenceSetSelection', 'CapabilityEvidenceDelete',
  'PreviewCapabilityEvidenceMarkdown', 'ExportCapabilityEvidenceMarkdown',
];
for (const cmd of COMMANDS) {
  ok('G1 主进程命令族含 ' + cmd, mainSrc.includes(`'${cmd}'`));
  ok('G2 渲染端白名单含 ' + cmd, domainSrc.includes(`'${cmd}'`));
}
ok('G3 导出走原子写（tmp → rename）',
  mainSrc.includes("args.file + '.tmp'") && mainSrc.includes('fs.renameSync'));
ok('G4 导出空集有独立稳定码', mainSrc.includes('ERR_EVIDENCE_EXPORT_EMPTY'));
ok('G5 加条目当场验活体', mainSrc.includes('resolveEvidenceItemState') && mainSrc.includes('ERR_EVIDENCE_PRACTICE_UNAVAILABLE'));
ok('G6 页面 test-id 前缀统一 gp-cev-',
  pageSrc.includes('gp-cev-page') && pageSrc.includes('gp-cev-export') && pageSrc.includes('gp-cev-item-invalid'));
ok('G7 失效条目界面不展示正文',
  pageSrc.includes('这条证据的来源有一环已经不可用，因此不展示任何正文。'));
// S1 导航收口后「证据」不再是九项里的一级项，而是「成长」的内页子项（data-page="evidence"）；
// 断言改为「侧栏可达证据页」，覆盖折叠内页与新入口两种形态。
ok('G8 侧栏可进证据页（成长内页子项）', sidebarSrc.includes('data-page="evidence"') && sidebarSrc.includes("onNavigate('evidence')") && sidebarSrc.includes('能力证据'));
ok('G9 首页文案与页面渲染已接线',
  appSrc.includes("'evidence'") && appSrc.includes('CapabilityEvidencePage') && appSrc.includes('page === \'evidence\''));
ok('G10 召回支持忽略引用（excludedRefIds）', recallSrc.includes('excludedRefIds') && recallSrc.includes('markRecallIgnored'));
ok('G11 召回频率三档与降档', settingsSrc.includes("'every' | 'daily' | 'weekly'") && settingsSrc.includes('lowerCadence') && settingsSrc.includes('shouldRecallNow'));
ok('G12 写点登记含 main.cjs:evidenceExportFs',
  classifierSrc.includes("fn: 'evidenceExportFs'"));
ok('G13 D3b 冻结片 erasure 白名单含新模块', step5Src.includes('erasure-capability-evidence.cjs'));
ok('G14 协调器接了证据集闭包',
  coordinatorSrc.includes('erasure-capability-evidence.cjs')
  && coordinatorSrc.includes('capability_evidence_plan')
  && coordinatorSrc.includes('capability_evidence:'));
ok('G15 证据集不进 kernel 正式对象（不写领域命令）',
  !domainSrc.includes("'RecordCapabilityEvidence'") && !mainSrc.includes('commitDomain(\'CapabilityEvidence'));

// ── P5 收口（复验退回两项）──────────────────────────────────────────────
ok('G16 导出前有内容预览命令（零 IO、零对话框）',
  mainSrc.includes('PreviewCapabilityEvidenceMarkdown')
  && pageSrc.includes('gp-cev-export-preview-text')
  && pageSrc.includes('previewEvidenceMarkdown'));
ok('G17 预览与写入共用同一份内容身份摘要（不含生成时间）',
  mainSrc.includes('function capabilityEvidenceDigest')
  && mainSrc.includes("'gp-capability-evidence-export-v1'")
  && !/capabilityEvidenceDigest\(\{[^}]*generatedAt/.test(mainSrc));
ok('G18 确认写入时复核内容身份，过期即拒且零文件',
  mainSrc.includes('ERR_EVIDENCE_EXPORT_PREVIEW_STALE')
  && mainSrc.indexOf('ERR_EVIDENCE_EXPORT_PREVIEW_STALE') < mainSrc.indexOf("evidenceExportFs('write'"));
ok('G19 集合修订变化时界面收起旧预览（不留过期文本可确认）',
  pageSrc.includes('setPreview(null)'));

// ── P5 第三轮收口（复验退回两项：字节与预览差一行 / 无凭据也能写）──────────
const ledgerSrc = readSrc('electron/lib/evidence/evidence-export-ledger.cjs');
const webLibSrc = readSrc('apps/web/src/lib/capability-evidence.ts');
ok('G22 预览凭据模块存在且带 pev- 前缀',
  ledgerSrc.includes("RECEIPT_ID_PREFIX = 'pev-'") && ledgerSrc.includes('createEvidenceExportLedger'));
ok('G23 凭据把渲染好的整段文本存进去（写入时原样写它）',
  ledgerSrc.includes('text,') && mainSrc.includes('verified.text')
  && /evidenceExportFs\('write',\s*\{\s*file:\s*pickedFile,\s*text:\s*verified\.text\s*\}\)/.test(mainSrc));
ok('G24 写入前不再重新渲染 Markdown（否则生成时间会变）',
  // 全文件只有一处渲染调用（预览那一处），导出分支里一次都没有。
  (mainSrc.match(/buildCapabilityEvidenceMarkdown\(/g) || []).length === 1
  && !/ExportCapabilityEvidenceMarkdown[\s\S]{0,8000}?buildCapabilityEvidenceMarkdown/.test(
    mainSrc.slice(mainSrc.indexOf("cmd.command === 'ExportCapabilityEvidenceMarkdown'")),
  ));
ok('G25 导出必须带预览凭据（缺失即 ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED）',
  mainSrc.includes('ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED')
  && mainSrc.includes('preview_receipt_id'));
ok('G26 凭据一次性（第二次报 CONSUMED）',
  ledgerSrc.includes('ERR_EVIDENCE_EXPORT_PREVIEW_CONSUMED') && ledgerSrc.includes('entry.consumed = true'));
ok('G27 凭据绑定窗口 + 受信会话 + 集合 + 修订号',
  ledgerSrc.includes('window_id') && ledgerSrc.includes('session_id')
  && ledgerSrc.includes('set_revision') && mainSrc.includes('getTrustedSessionId'));
ok('G28 取消保存框不烧掉凭据（consume 在写盘之前，不在弹框之前）',
  mainSrc.indexOf("cmd.command === 'ExportCapabilityEvidenceMarkdown'")
  < mainSrc.indexOf('evidenceExportLedger.consume(')
  && mainSrc.indexOf('evidenceExportLedger.consume(') > mainSrc.indexOf('showSaveDialog'));
ok('G29 渲染端导出函数签名要求凭据 id（不再传可选摘要）',
  webLibSrc.includes('preview_receipt_id: previewReceiptId')
  && webLibSrc.includes('previewReceiptId: string,'));
ok('G30 页面把凭据 id 存进预览态并回传',
  pageSrc.includes('receiptId: res.preview_receipt_id')
  && pageSrc.includes('exportEvidenceMarkdown(selected.set.set_id, preview.receiptId)'));
ok('G20 召回候选跟着权威代次重读（不再只在挂载时读一次）',
  /listEvidenceSets\(\)[\s\S]{0,4000}?\},\s*\[version\]\)/.test(recallSrc));
ok('G21 召回重读后失效条目退出候选池（不展示已擦除正文）',
  recallSrc.includes("if (it.state !== 'live') continue;"));

/* ------------------------------- 收尾 ------------------------------- */
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n# RESULT: PASS passed=' + pass + ' failed=0');
