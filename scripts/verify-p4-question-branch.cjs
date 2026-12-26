// P4/P10「一个问题，两次验证」—— 定向契约专项（纯函数零 IO + 静态门）。
//
// 与真机脚本 verify-p4-question-branch-electron.cjs 互补：
//   这里锁定契约语义（顺序 / 角色 / 失效判定 / 判断只能依据枝条 / 材料出处 / 静态门），
//   真机脚本锁定用户可见结果（冷重启回看 / 撤销一条证据 / 界面顺序 / 出处可展开）。
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron/vendor/kernel-main.cjs'));

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log(`[PASS] ${name}${extra !== undefined ? '  ' + extra : ''}`); }
  else { fail += 1; console.log(`[FAIL] ${name}${extra !== undefined ? '  ' + extra : ''}`); }
}
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function throwsCode(fn, code) {
  try { fn(); } catch (e) { return e && e.code === code; }
  return false;
}

/* ---------- 夹具 ID（固定，便于失败时对照） ---------- */
const Q = '11111111-1111-4111-8111-111111111111';
const DOC = '22222222-2222-4222-8222-222222222222';
const KU_OK = '33333333-3333-4333-8333-333333333333';
const KU_BARE = '44444444-4444-4444-8444-444444444444';   // 失去 source_locations
const KU_NODOC = '55555555-5555-4555-8555-555555555555';  // 失去 source_document_ids
const KU_UNCONFIRMED = '66666666-6666-4666-8666-666666666666';
const ACT_1 = '77777777-7777-4777-8777-777777777777';
const ACT_2 = '88888888-8888-4888-8888-888888888888';
const NOTE_1 = '99999999-9999-4999-8999-999999999999';    // completion-note
const NOTE_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';    // brief 复盘
const COUNTER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';   // 带 gap_reason
const PLAIN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';     // 无 gap_reason 的自由复盘
const J1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const J2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const AT = '2026-12-01T00:00:00.000Z';

function base(id, type, over) {
  return Object.assign({
    id, type,
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-02T00:00:00.000Z',
    source: 'user',
    status: 'active',
    confidence: null,
    tags: [],
  }, over || {});
}

function docObj(over) {
  return base(DOC, 'document', Object.assign({
    filename: '数学建模周程.md',
    content: '# 数学建模周程\n',
    content_sha256: 'a'.repeat(64),
    char_count: 10,
  }, over || {}));
}
function kuObj(id, over) {
  return base(id, 'knowledge_unit', Object.assign({
    content: '先固定其他变量，每次只调整一个因子。',
    knowledge_kind: 'method',
    source_document_ids: [DOC],
    source_locations: [{ excerpt: '先固定其他变量', line_number: 3 }],
    knowledge_status: 'confirmed',
    series_id: 'series-x',
    version: 1,
    revision_of: null,
    applicability: null,
    limitations: null,
    counter_evidence_ids: [],
  }, over || {}));
}
function actionObj(id, over) {
  return base(id, 'action', Object.assign({
    title: '做一次灵敏度分析练习',
    action_kind: 'experiment',
    action_status: 'done',
    due_at: null,
    result_note: null,
  }, over || {}));
}
function reflObj(id, over) {
  return base(id, 'reflection', Object.assign({
    content: '把三个关键因子的清单整理出来了。',
    reflection_kind: 'completion-note',
    reflection_source: 'brief',
    action_ref_id: ACT_1,
    gap_reason: null,
    next_resolution: null,
    reflection_series_id: 'series-r',
    version: 1,
    revision_of: null,
  }, over || {}));
}
function insightObj(id, over) {
  return base(id, 'insight', Object.assign({
    content: '原先我认为直接上手最快。',
    supporting_evidence_ids: [DOC, KU_OK],
    insight_status: 'candidate',
  }, over || {}));
}
function questionObj(refs, over) {
  return base(Q, 'question', Object.assign({
    content: '先画变量关系图再开始检验，是不是真的更快？',
    question_status: 'exploring',
    question_kind: 'practical',
    // origin 是枚举（necessary/external-expectation/self-chosen/exploratory/unknown），
    // 不能给 null——给 null 会让整个问题对象在 Schema 处就挂掉，测不到枝条逻辑。
    origin: 'self-chosen',
    related_domain_ids: [],
    related_goal_ids: [],
    answer_ref_ids: refs.slice(),
    review_at: null,
  }, over || {}));
}

/* ══════════════════ A. 顺序只认 answer_ref_ids 位置 ══════════════════ */
{
  const q = questionObj([DOC, KU_OK, ACT_1, NOTE_1, COUNTER, J1]);
  // created_at 故意倒序：如果实现按时间排序就会错
  const byId = new Map([
    [DOC, docObj({ created_at: '2026-11-09T00:00:00.000Z' })],
    [KU_OK, kuObj(KU_OK, { created_at: '2026-11-08T00:00:00.000Z' })],
    [ACT_1, actionObj(ACT_1, { created_at: '2026-11-07T00:00:00.000Z' })],
    [NOTE_1, reflObj(NOTE_1, { created_at: '2026-11-06T00:00:00.000Z' })],
    [COUNTER, reflObj(COUNTER, { created_at: '2026-11-05T00:00:00.000Z', reflection_kind: 'full-reflection', reflection_source: 'freeform', gap_reason: 'hypothesis-disconfirmed' })],
    [J1, insightObj(J1, { created_at: '2026-11-04T00:00:00.000Z' })],
  ]);
  const v = B.buildQuestionBranch(q, (id) => byId.get(id) ?? null);
  ok('A1 顺序只认 answer_ref_ids 位置，不按 created_at 重排',
    JSON.stringify(v.entries.map((e) => e.ref_id)) === JSON.stringify([DOC, KU_OK, ACT_1, NOTE_1, COUNTER, J1]),
    v.entries.map((e) => e.ref_id.slice(0, 8)));
  ok('A2 position 是 0 基连续序号（界面据此稳定排序）',
    JSON.stringify(v.entries.map((e) => e.position)) === JSON.stringify([0, 1, 2, 3, 4, 5]),
    v.entries.map((e) => e.position));
}

/* ══════════════════ B. 角色由对象自身字段推出 ══════════════════ */
{
  const q = questionObj([DOC, KU_OK, ACT_1, NOTE_1, NOTE_2, COUNTER, PLAIN, J1, J2]);
  const byId = new Map([
    [DOC, docObj()],
    [KU_OK, kuObj(KU_OK)],
    [ACT_1, actionObj(ACT_1)],
    [NOTE_1, reflObj(NOTE_1, { reflection_kind: 'completion-note', reflection_source: 'brief' })],
    [NOTE_2, reflObj(NOTE_2, { reflection_kind: 'full-reflection', reflection_source: 'brief' })],
    [COUNTER, reflObj(COUNTER, { reflection_kind: 'full-reflection', reflection_source: 'freeform', gap_reason: 'hypothesis-disconfirmed' })],
    [PLAIN, reflObj(PLAIN, { reflection_kind: 'full-reflection', reflection_source: 'freeform', gap_reason: null })],
    [J1, insightObj(J1)],
    [J2, insightObj(J2, { previous_version_id: J1, content: '现在我认为先画关系图确实更快。' })],
  ]);
  const v = B.buildQuestionBranch(q, (id) => byId.get(id) ?? null);
  ok('B1 六种角色按对象自身字段推出（材料/验证/结果/反证/判断/其他）',
    JSON.stringify(v.entries.map((e) => e.role)) === JSON.stringify([
      'material', 'material', 'verification', 'result', 'result', 'counter', 'note', 'judgment', 'judgment',
    ]),
    v.entries.map((e) => e.role));
  ok('B2 completion-note 与 brief 复盘都算「实际结果」（两个来源都要认）',
    v.entries.filter((e) => e.role === 'result').length === 2,
    v.entries.filter((e) => e.role === 'result').map((e) => e.ref_id.slice(0, 8)));
  ok('B3 只有带 gap_reason 的复盘才是反证，普通自由复盘归为 note（不冒充反证）',
    v.entries.find((e) => e.ref_id === COUNTER).role === 'counter'
    && v.entries.find((e) => e.ref_id === PLAIN).role === 'note'
    && v.entries.find((e) => e.ref_id === PLAIN).counter_evidence === null,
    { counter: v.entries.find((e) => e.ref_id === COUNTER).counter_evidence,
      plain: v.entries.find((e) => e.ref_id === PLAIN).counter_evidence });
  ok('B4 修订版判断带 revises（指向上一版），首版为 null',
    v.entries.find((e) => e.ref_id === J2).revises === J1
    && v.entries.find((e) => e.ref_id === J1).revises === null,
    { j2: v.entries.find((e) => e.ref_id === J2).revises,
      j1: v.entries.find((e) => e.ref_id === J1).revises });
  ok('B5 counts 按角色统计（界面据此显示「两次验证」这类计数）',
    v.counts.material === 2 && v.counts.verification === 1 && v.counts.result === 2
    && v.counts.counter === 1 && v.counts.judgment === 2 && v.counts.note === 1,
    v.counts);
}

/* ══════════════════ C. 材料出处：两类都要看 ══════════════════ */
{
  const q = questionObj([DOC, KU_OK, KU_BARE, KU_NODOC, KU_UNCONFIRMED]);
  const byId = new Map([
    [DOC, docObj()],
    [KU_OK, kuObj(KU_OK)],
    [KU_BARE, kuObj(KU_BARE, { source_locations: [] })],
    [KU_NODOC, kuObj(KU_NODOC, { source_document_ids: [] })],
    [KU_UNCONFIRMED, kuObj(KU_UNCONFIRMED, { knowledge_status: 'candidate' })],
  ]);
  const v = B.buildQuestionBranch(q, (id) => byId.get(id) ?? null);
  const at = (id) => v.entries.find((e) => e.ref_id === id);
  ok('C1 有出处的知识单元是 live，并带出原文定位数',
    at(KU_OK).state === 'live' && at(KU_OK).provenance.location_count === 1,
    { state: at(KU_OK).state, loc: at(KU_OK).provenance.location_count });
  ok('C2 失去 source_locations 的知识标「失去原文出处」',
    at(KU_BARE).state === 'invalid' && at(KU_BARE).invalid_reason === 'ERR_KNOWLEDGE_SOURCE_MISSING',
    at(KU_BARE).invalid_reason);
  ok('C3 失去 source_document_ids 的知识同样标「失去原文出处」（撤销来源只摘成员、不补写事件）',
    at(KU_NODOC).state === 'invalid' && at(KU_NODOC).invalid_reason === 'ERR_KNOWLEDGE_SOURCE_MISSING',
    at(KU_NODOC).invalid_reason);
  ok('C4 未确认的知识标「已不是已确认状态」（与失去出处分开报码）',
    at(KU_UNCONFIRMED).state === 'invalid' && at(KU_UNCONFIRMED).invalid_reason === 'ERR_KNOWLEDGE_UNIT_UNAVAILABLE',
    at(KU_UNCONFIRMED).invalid_reason);
  ok('C5 live_material_count 只数活着的材料（失效材料不算）',
    // 五条材料里：DOC 与 KU_OK 活着，KU_BARE / KU_NODOC / KU_UNCONFIRMED 三条失效
    v.material_count === 5 && v.live_material_count === 2 && v.has_invalid === true,
    { total: v.material_count, live: v.live_material_count });
}

/* ══════════════════ D. 复盘所属行动失效时也标失效 ══════════════════ */
{
  const q = questionObj([ACT_1, NOTE_1, COUNTER]);
  const byId = new Map([
    [ACT_1, actionObj(ACT_1, { status: 'archived' })],
    [NOTE_1, reflObj(NOTE_1)],
    [COUNTER, reflObj(COUNTER, { reflection_kind: 'full-reflection', reflection_source: 'freeform', gap_reason: 'hypothesis-disconfirmed' })],
  ]);
  const v = B.buildQuestionBranch(q, (id) => byId.get(id) ?? null);
  ok('D1 行动归档后：行动本身 REF_MISSING，挂在它上面的结果与反证报「所属行动不可用」',
    v.entries.find((e) => e.ref_id === ACT_1).invalid_reason === 'ERR_QUESTION_BRANCH_REF_MISSING'
    && v.entries.find((e) => e.ref_id === NOTE_1).invalid_reason === 'ERR_QUESTION_BRANCH_OWNER_INVALID'
    && v.entries.find((e) => e.ref_id === COUNTER).invalid_reason === 'ERR_QUESTION_BRANCH_OWNER_INVALID',
    v.entries.map((e) => `${e.role}:${e.invalid_reason || '-'}`));
  ok('D2 反证不因为所属行动失效就丢掉 gap_reason（用户仍看得到当时为什么算反证）',
    v.entries.find((e) => e.ref_id === COUNTER).counter_evidence === 'hypothesis-disconfirmed',
    v.entries.find((e) => e.ref_id === COUNTER).counter_evidence);
}

/* ══════════════════ E. everRefIds：撤销后仍保留原位 ══════════════════ */
{
  // 当前 answer_ref_ids 已被擦除闭包摘掉 DOC；只有历史并集还记得它
  const q = questionObj([KU_OK, ACT_1]);
  const byId = new Map([
    [KU_OK, kuObj(KU_OK)],
    [ACT_1, actionObj(ACT_1)],
  ]);
  const v = B.buildQuestionBranch(q, (id) => byId.get(id) ?? null, [DOC, KU_OK, ACT_1]);
  ok('E1 只存在于历史的引用保留在原位（不会被静默隐藏）',
    v.entries.length === 3 && v.entries[0].ref_id === DOC,
    v.entries.map((e) => e.ref_id.slice(0, 8)));
  ok('E2 被摘掉的引用报 REF_REMOVED（「已被撤销」），与「对象被归档」分开',
    v.entries[0].state === 'invalid'
    && v.entries[0].invalid_reason === 'ERR_QUESTION_BRANCH_REF_REMOVED',
    { state: v.entries[0].state, reason: v.entries[0].invalid_reason });
  ok('E3 历史并集只补位置，不改变仍在枝条里的条目的存活判定',
    v.entries[1].state === 'live' && v.entries[2].state === 'live',
    v.entries.map((e) => `${e.role}:${e.state}`));
  ok('E4 历史并集去重且保持首次出现顺序（重复挂同一引用不会出现两行）',
    JSON.stringify(B.buildQuestionBranch(q, (id) => byId.get(id) ?? null, [DOC, DOC, KU_OK, KU_OK, ACT_1])
      .entries.map((e) => e.ref_id)) === JSON.stringify([DOC, KU_OK, ACT_1]),
    null);
  ok('E5 不给历史并集时行为不变（旧调用点向后兼容）',
    B.buildQuestionBranch(q, (id) => byId.get(id) ?? null).entries.length === 2,
    null);
}

/* ══════════════════ F. 判断只能依据枝条上已记下的引用 ══════════════════ */
{
  const q = questionObj([DOC, KU_OK, ACT_1, NOTE_1]);
  const build = (input) => B.buildRecordQuestionJudgment(q, input);

  const good = build({ question_id: Q, content: '原先我认为直接上手最快。', supporting_evidence_ids: [DOC, KU_OK] });
  ok('F1 依据在枝条内时产出 insight 候选 + 追加引用，两条事件',
    good.objects.length === 2 && good.events.length === 2
    && good.objects[0].type === 'insight'
    && good.objects[0].insight_status === 'candidate'
    && good.objects[1].type === 'question'
    && good.objects[1].answer_ref_ids.length === 5,
    { objects: good.objects.map((o) => o.type), refs: good.objects[1].answer_ref_ids.length });

  ok('F2 依据不在枝条上时被拒（ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH）',
    throwsCode(() => build({ question_id: Q, content: 'x', supporting_evidence_ids: [KU_UNCONFIRMED] }),
      'ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH'), null);
  ok('F3 previous_judgment_id 不在枝条上时同样被拒',
    throwsCode(() => build({ question_id: Q, content: 'x', supporting_evidence_ids: [], previous_judgment_id: J2 }),
      'ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH'), null);
  ok('F4 问题不存在时被拒（ERR_NOT_FOUND，不是静默成功）',
    throwsCode(() => B.buildRecordQuestionJudgment({ id: Q, type: 'document' }, { question_id: Q, content: 'x' }),
      'ERR_NOT_FOUND'), null);
  ok('F5 问题已归档时被拒（不能往死枝条上写判断）',
    throwsCode(() => B.buildRecordQuestionJudgment(questionObj([DOC], { status: 'archived' }),
      { question_id: Q, content: 'x', supporting_evidence_ids: [DOC] }), 'ERR_INVALID_STATE'), null);

  // 修订版：previous_judgment_id 指向首版
  const revised = B.buildRecordQuestionJudgment(questionObj([DOC, KU_OK, ACT_1, NOTE_1, J1]),
    { question_id: Q, content: '现在我认为先画关系图更快。', supporting_evidence_ids: [DOC], previous_judgment_id: J1 });
  ok('F6 修订版带 previous_version_id 指向上一版（旧版留在枝条上，可回看）',
    revised.objects[0].previous_version_id === J1,
    revised.objects[0].previous_version_id);
  ok('F7 判断不产生 model（个人认识更新仍走 P13 独立确认门）',
    revised.objects.every((o) => o.type !== 'model'), revised.objects.map((o) => o.type));
  ok('F8 判断正文上限 4000 字符（超长被 Schema 拒，不是截断）',
    (() => {
      // ZodError 不带 code，所以要判「抛了」+「是校验错」而不是判稳定码。
      try { build({ question_id: Q, content: 'x'.repeat(4001) }); return false; }
      catch (e) { return e && (e.name === 'ZodError' || e.code === 'ERR_PAYLOAD' || e.code === 'ERR_INVALID_INPUT'); }
    })(), null);
}

/* ══════════════════ G. 材料入枝条的前置校验 ══════════════════ */
{
  ok('G1 已确认且有出处的知识可作为材料',
    (() => { B.assertQuestionMaterialRefs([kuObj(KU_OK)]); return true; })(), null);
  ok('G2 失去出处的知识被拒（ERR_KNOWLEDGE_SOURCE_MISSING）',
    throwsCode(() => B.assertQuestionMaterialRefs([kuObj(KU_BARE, { source_locations: [] })]),
      'ERR_KNOWLEDGE_SOURCE_MISSING'), null);
  ok('G3 未确认的知识被拒（ERR_KNOWLEDGE_UNIT_UNAVAILABLE）',
    throwsCode(() => B.assertQuestionMaterialRefs([kuObj(KU_UNCONFIRMED, { knowledge_status: 'candidate' })]),
      'ERR_KNOWLEDGE_UNIT_UNAVAILABLE'), null);
  ok('G4 非材料类型（复盘）被拒（ERR_NOT_FOUND，材料通道只收文档与知识）',
    throwsCode(() => B.assertQuestionMaterialRefs([reflObj(NOTE_1)]), 'ERR_NOT_FOUND'), null);
  ok('G5 材料白名单只含 document 与 knowledge_unit',
    JSON.stringify(B.QUESTION_MATERIAL_REF_TYPES) === JSON.stringify(['document', 'knowledge_unit']),
    B.QUESTION_MATERIAL_REF_TYPES);
  ok('G6 枝条可挂类型已含材料两类（否则材料进不了同一顺序序列）',
    B.QUESTION_ANSWER_REF_TYPES.includes('document') && B.QUESTION_ANSWER_REF_TYPES.includes('knowledge_unit'),
    B.QUESTION_ANSWER_REF_TYPES);
}

/* ══════════════════ H. 稳定码与状态集合 ══════════════════ */
{
  const errs = read('packages/kernel/src/storage/errors.ts');
  for (const code of [
    'ERR_QUESTION_BRANCH_REF_MISSING',
    'ERR_QUESTION_BRANCH_REF_REMOVED',
    'ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH',
    'ERR_QUESTION_BRANCH_OWNER_INVALID',
    'ERR_KNOWLEDGE_SOURCE_MISSING',
    'ERR_KNOWLEDGE_UNIT_UNAVAILABLE',
  ]) {
    ok(`H1 稳定码已登记：${code}`, errs.includes(code), null);
  }
  ok('H2 枝条状态集合只有 live / invalid 两态（不引入第三种半失效）',
    JSON.stringify(B.QUESTION_BRANCH_STATES) === JSON.stringify(['live', 'invalid']),
    B.QUESTION_BRANCH_STATES);
  ok('H3 角色集合固定六项（顺序即界面展示顺序）',
    JSON.stringify(B.QUESTION_BRANCH_ROLES) === JSON.stringify([
      'material', 'verification', 'result', 'counter', 'judgment', 'note',
    ]),
    B.QUESTION_BRANCH_ROLES);
}

/* ══════════════════ I. 静态门：落点与边界 ══════════════════ */
{
  const main = read('electron/main.cjs');
  ok('I1 主进程有 RecordQuestionJudgment 命令（写入唯一入口）',
    main.includes("cmd.command === 'RecordQuestionJudgment'"), null);
  ok('I2 主进程有 GetQuestionBranch 命令（只读回看）',
    main.includes("cmd.command === 'GetQuestionBranch'"), null);
  ok('I3 回看命令会读问题自己的事件历史（撤销后仍能看见「这里原本有一条」）',
    main.includes('collectEverQuestionRefIds'), null);
  ok('I4 顶层辅助函数自带 require（本文件无 use strict，同类缺陷已踩多次）',
    /function collectEverQuestionRefIds\(store, questionId\) \{[\s\S]{0,400}?if \(!store \|\| typeof store !== 'object'\) return ordered;/
      .test(main), null);
  ok('I5 写入口先在队列内重读引用并要求 active（不信任调用方快照）',
    /cmd\.command === 'RecordQuestionJudgment'[\s\S]{0,900}?ERR_NOT_FOUND/.test(main), null);
  ok('I6 判断走 runCompletionCommand（单事务 + 幂等 + 队列）',
    /cmd\.command === 'RecordQuestionJudgment'[\s\S]{0,200}?runCompletionCommand\('RecordQuestionJudgment'/.test(main), null);

  const cmdList = read('electron/lib/domain-commands.cjs');
  ok('I7 两条命令都在渲染端白名单里（否则界面调不到）',
    cmdList.includes("'RecordQuestionJudgment'") && cmdList.includes("'GetQuestionBranch'"), null);

  const kernelEntry = read('scripts/kernel-main-entry.ts');
  ok('I8 kernel 入口导出枝条纯函数（真机与专项都从同一份构建产物取）',
    kernelEntry.includes('buildQuestionBranch') && kernelEntry.includes('buildRecordQuestionJudgment'), null);

  const buildScript = read('scripts/build-kernel-main.cjs');
  ok('I9 新 kernel 源文件已登记进构建清单',
    buildScript.includes('domain-question-branch.ts'), null);

  const workbench = read('apps/web/src/components/QuestionBranchWorkbench.tsx');
  ok('I10 界面用显式问题选择（不是永远取最新一条）',
    workbench.includes('gp-qb-question'), null);
  ok('I11 界面标出失效原因（不静默隐藏被撤销的证据）',
    workbench.includes('ERR_QUESTION_BRANCH_REF_REMOVED')
    && workbench.includes('ERR_QUESTION_BRANCH_REF_MISSING'), null);
  ok('I12 界面每条都有可展开的出处块',
    workbench.includes('gp-qb-entry-source'), null);
  ok('I13 界面反证走 gap_reason 枚举 id（写中文短语会被 Schema 拒成 ERR_PAYLOAD）',
    workbench.includes("gap_reason: 'hypothesis-disconfirmed'"), null);

  const workbenchPage = read('apps/web/src/pages/KnowledgeWorkbench.tsx');
  ok('I14 知识工作台挂载了这条枝条（开工卡要求「从工作台打开同一个问题」）',
    workbenchPage.includes('QuestionBranchWorkbench'), null);

  const nowPage = read('apps/web/src/pages/NowPage.tsx');
  ok('I15 「此刻」页原有的问题枝条仍然在（本片不替换既有入口）',
    nowPage.includes('QuestionBranch'), null);
}

/* ══════════════════ J. 收口卡：依据可选 + 出处可打开 ══════════════════ */
{
  /* ── J 段一：枝条视图带出原文摘录与「依据了什么」 ── */
  const q = questionObj([DOC, KU_OK, ACT_1, NOTE_1, COUNTER, J1, J2]);
  const byId = new Map([
    [DOC, docObj()], [KU_OK, kuObj(KU_OK)], [ACT_1, actionObj(ACT_1)],
    [NOTE_1, reflObj(NOTE_1)], [COUNTER, reflObj(COUNTER, { gap_reason: 'hypothesis-disconfirmed' })],
    [J1, insightObj(J1, { supporting_evidence_ids: [DOC, NOTE_1] })],
    [J2, insightObj(J2, { supporting_evidence_ids: [DOC, 'ffffffff-ffff-4fff-8fff-ffffffffffff'] })],
  ]);
  const v = B.buildQuestionBranch(q, (id) => byId.get(id) ?? null);

  ok('J1 材料条目带出原稿里的原文摘录（不只是定位条数）',
    v.entries.find((e) => e.ref_id === KU_OK).provenance.excerpts.length > 0
    && typeof v.entries.find((e) => e.ref_id === KU_OK).provenance.excerpts[0] === 'string',
    v.entries.find((e) => e.ref_id === KU_OK).provenance);

  ok('J2 摘录最多 3 条且每条 ≤200 字符（面板放得下，不搬整篇正文）',
    v.entries.every((e) => e.provenance.excerpts.length <= 3
      && e.provenance.excerpts.every((x) => x.length <= 201)),
    v.entries.map((e) => e.provenance.excerpts.length));

  ok('J3 没有出处的条目摘录为空数组（不编造原文）',
    v.entries.find((e) => e.ref_id === ACT_1).provenance.excerpts.length === 0,
    v.entries.find((e) => e.ref_id === ACT_1).provenance);

  ok('J4 判断条目带出它当初依据了哪些引用（supports 从 insight 落盘值读，不重算）',
    JSON.stringify(v.entries.find((e) => e.ref_id === J1).supports) === JSON.stringify([DOC, NOTE_1]),
    v.entries.find((e) => e.ref_id === J1).supports);

  ok('J5 依据里已被擦掉的引用仍原样保留在 supports（用户要看见「当时依据了什么」）',
    v.entries.find((e) => e.ref_id === J2).supports.includes('ffffffff-ffff-4fff-8fff-ffffffffffff'),
    v.entries.find((e) => e.ref_id === J2).supports);

  ok('J6 非判断条目 supports 为空（依据只属于判断，不扩散到材料与复盘）',
    v.entries.filter((e) => e.role !== 'judgment').every((e) => e.supports.length === 0),
    v.entries.filter((e) => e.role !== 'judgment').map((e) => `${e.role}:${e.supports.length}`));

  /* ── J 段二：打开一条记录（与枝条同一套失效判据） ── */
  const open = (id) => B.buildQuestionBranchEntryDetail(id, (x) => byId.get(x) ?? null);

  const dDoc = open(DOC);
  ok('J7 原稿能打开：给出正文与 open_kind=document',
    dDoc.open_kind === 'document' && dDoc.body.includes('数学建模周程') && dDoc.unavailable_reason === null,
    { kind: dDoc.open_kind, body: dDoc.body.slice(0, 20) });

  const dKu = open(KU_OK);
  ok('J8 知识单元能打开：正文 + 原文摘录 + 来源文档都在',
    dKu.open_kind === 'knowledge' && dKu.body.length > 0
    && dKu.source_excerpts.length > 0 && dKu.source_document_ids.includes(DOC),
    { kind: dKu.open_kind, excerpts: dKu.source_excerpts.length });

  const dCounter = open(COUNTER);
  ok('J9 反证能打开：正文 + 所属行动 + 差距分类（复盘能追回它挂在哪次行动上）',
    dCounter.open_kind === 'reflection' && dCounter.owner_action_id === ACT_1
    && dCounter.gap_reason === 'hypothesis-disconfirmed',
    { owner: dCounter.owner_action_id, gap: dCounter.gap_reason });

  const dJudgment = open(J1);
  ok('J10 判断能打开：正文 + 它依据了什么 + 修订自哪一版',
    dJudgment.open_kind === 'judgment'
    && JSON.stringify(dJudgment.supports) === JSON.stringify([DOC, NOTE_1])
    && dJudgment.revises === null,
    { supports: dJudgment.supports, revises: dJudgment.revises });

  const dMissing = open('ffffffff-ffff-4fff-8fff-ffffffffffff');
  ok('J11 对象已不在档里时仍返回一条（带 REF_REMOVED 原因），不是抛错或空白',
    dMissing.open_kind === 'unavailable'
    && dMissing.unavailable_reason === 'ERR_QUESTION_BRANCH_REF_REMOVED'
    && dMissing.ref_id === 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    { kind: dMissing.open_kind, reason: dMissing.unavailable_reason });

  const dArchived = B.buildQuestionBranchEntryDetail(DOC, () => docObj({ status: 'archived' }));
  ok('J12 对象被归档时 open_kind=unavailable 并给原因（失效不等于不可读，仍带回正文）',
    dArchived.open_kind === 'unavailable'
    && dArchived.unavailable_reason === 'ERR_QUESTION_BRANCH_REF_MISSING'
    && dArchived.body.includes('数学建模周程'),
    { kind: dArchived.open_kind, reason: dArchived.unavailable_reason });

  const dLooseOwner = B.buildQuestionBranchEntryDetail(COUNTER, (x) => (
    x === COUNTER ? reflObj(COUNTER) : actionObj(ACT_1, { status: 'archived' })
  ));
  ok('J13 所属行动被归档时复盘标「所属行动不可用」（与枝条视图同一判据）',
    dLooseOwner.open_kind === 'unavailable'
    && dLooseOwner.unavailable_reason === 'ERR_QUESTION_BRANCH_OWNER_INVALID',
    { kind: dLooseOwner.open_kind, reason: dLooseOwner.unavailable_reason });

  ok('J14 打开是纯读：同一份输入两次调用结果完全一致（无时间戳、无随机）',
    JSON.stringify(open(J1)) === JSON.stringify(open(J1)), null);

  /* ── J 段三：静态门 ── */
  const main = read('electron/main.cjs');
  ok('J15 主进程有 GetQuestionBranchEntry 命令（打开的唯一入口，只读）',
    main.includes("cmd.command === 'GetQuestionBranchEntry'"), null);
  ok('J16 打开命令只读：分支里不出现 commitDomain / enqueue 写路径',
    /cmd\.command === 'GetQuestionBranchEntry'[\s\S]{0,2600}?return \{ ok: true, detail \};/
      .test(main)
    && !/cmd\.command === 'GetQuestionBranchEntry'[\s\S]{0,2600}?commitDomain/.test(main), null);

  const cmdList = read('electron/lib/domain-commands.cjs');
  ok('J17 GetQuestionBranchEntry 在渲染端白名单里（否则界面调不到）',
    cmdList.includes("'GetQuestionBranchEntry'"), null);

  const kernelEntry = read('scripts/kernel-main-entry.ts');
  ok('J18 kernel 入口导出 buildQuestionBranchEntryDetail（与枝条视图同一份构建产物）',
    kernelEntry.includes('buildQuestionBranchEntryDetail'), null);

  const workbench = read('apps/web/src/components/QuestionBranchWorkbench.tsx');
  ok('J19 界面有依据多选（材料 / 实际结果 / 反证，不含验证行动与判断本身）',
    workbench.includes('gp-qb-evidence-option')
    && /e\.role === 'material' \|\| e\.role === 'result' \|\| e\.role === 'counter'/.test(workbench),
    null);
  ok('J20 勾选的依据优先于默认材料（否则用户选了也不算数）',
    /evidenceIds\.length\s*\?\s*evidenceIds/.test(workbench), null);
  ok('J21 界面能从判断直接看见「依据了什么」',
    workbench.includes('gp-qb-entry-supports'), null);
  ok('J22 界面有「打开这条记录」并渲染正文与失效原因',
    workbench.includes('gp-qb-entry-open') && workbench.includes('gp-qb-detail-body')
    && workbench.includes('gp-qb-detail-unavailable'), null);
  ok('J23 打开的记录不本地拼：走 getQuestionBranchEntry（主进程读）',
    workbench.includes('getQuestionBranchEntry('), null);

  /* ══════════════════ K. 第二轮收口：历史依据 + 归属核验 ══════════════════ */
  //
  // 两处缺口都是「同一份事实被两处各算一遍」：
  // 1) 擦除把 insight.supporting_evidence_ids 按 uuid-array 摘成员（且不补写
  //    updated 事件），所以只看当前字段会让被擦的那条从判断里彻底消失。
  // 2) 打开出处只按 ref_id 查对象，归属交给调用方自己保证。

  const ERASED = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  // J2 的当前字段里只剩 DOC（ERASED 已被擦除摘掉），历史里还记着它曾依据 ERASED。
  const vHist = B.buildQuestionBranch(
    questionObj([DOC, KU_OK, ACT_1, NOTE_1, COUNTER, J2]),
    (id) => byId.get(id) ?? null,
    undefined,
    (insightId) => (insightId === J2 ? [DOC, ERASED] : []),
  );
  const j2Hist = vHist.entries.find((e) => e.ref_id === J2);

  ok('K1 修订判断保留「曾引用、现已失效」的历史占位（历史并集，不只当前字段）',
    j2Hist.supports.includes(ERASED) && j2Hist.supports.includes(DOC),
    j2Hist.supports);

  ok('K2 依据逐条给状态：被擦那条 invalid、另一条仍 live（否则界面分不出哪条还能点）',
    j2Hist.supports_detail.length === j2Hist.supports.length
    && j2Hist.supports_detail.find((s) => s.ref_id === ERASED)?.state === 'invalid'
    && j2Hist.supports_detail.find((s) => s.ref_id === DOC)?.state === 'live',
    j2Hist.supports_detail);

  ok('K3 失效依据只给原因，不给正文线索（正文与摘录都不读出来）',
    j2Hist.supports_detail.find((s) => s.ref_id === ERASED)?.invalid_reason === 'ERR_QUESTION_BRANCH_REF_REMOVED'
    && j2Hist.supports_detail.find((s) => s.ref_id === ERASED)?.title === '',
    j2Hist.supports_detail.find((s) => s.ref_id === ERASED));

  const dJ2Hist = B.buildQuestionBranchEntryDetail(
    J2,
    (id) => byId.get(id) ?? null,
    (insightId) => (insightId === J2 ? [DOC, ERASED] : []),
  );
  ok('K4 详情与列表给同一份依据清单（点进详情不会少一条）',
    JSON.stringify(dJ2Hist.supports) === JSON.stringify(j2Hist.supports)
    && dJ2Hist.supports_detail.length === dJ2Hist.supports.length,
    { detail: dJ2Hist.supports, list: j2Hist.supports });

  ok('K5 详情里失效依据同样只说明原因（不泄漏已擦正文）',
    dJ2Hist.supports_detail.find((s) => s.ref_id === ERASED)?.state === 'invalid'
    && dJ2Hist.supports_detail.find((s) => s.ref_id === ERASED)?.title === '',
    dJ2Hist.supports_detail.find((s) => s.ref_id === ERASED));

  ok('K6 主进程从 insight 自己的事件历史取证（同一套三种 payload 位置）',
    main.includes('function collectEverSupportIds')
    && /payload\.supporting_evidence_ids/.test(main)
    && main.includes('getEventTriplesByObject'),
    null);

  ok('K7 枝条与详情都把历史取证函数传下去了（否则只有当前字段）',
    /buildQuestionBranch\(\s*question,[\s\S]{0,300}?collectEverSupportIds/.test(main)
    && /buildQuestionBranchEntryDetail\(\s*refId,[\s\S]{0,300}?collectEverSupportIds/.test(main),
    null);

  ok('K8 打开出处必须带问题身份（只按记录 ID 打开等于放弃归属核验）',
    /cmd\.command === 'GetQuestionBranchEntry'[\s\S]{0,600}?question_id/.test(main)
    && workbench.includes('getQuestionBranchEntry(openQuestionId'),
    null);

  ok('K9 归属核验覆盖「当前集合 + 历史并集」，越界给稳定码且不返回正文',
    /const belongs = current\.includes\(refId\) \|\| everRefIds\.includes\(refId\)/.test(main)
    && main.includes('ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH'),
    null);

  ok('K10 渲染端把问题身份一起传给主进程（不是只在界面上显示）',
    /getQuestionBranchEntry\(\s*questionId: string,\s*refId: string\s*\)/.test(
      read('apps/web/src/lib/data-command.ts'),
    ),
    null);
}

console.log(`\n# RESULT: ${fail === 0 ? 'PASS' : 'FAIL'} passed=${pass} failed=${fail}`);
if (fail > 0) process.exitCode = 1;
