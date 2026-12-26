#!/usr/bin/env node
'use strict';

/**
 * W2 时之环回流 · 行动回看专项验证（纯 node，零写入）。
 *
 * 覆盖：
 *   A 静态门      —— action-backflow.ts 纯逻辑零副作用、回看面板只读零写入、
 *                    工作台挂载点与文案、回归基线脚本在位
 *   B 纯逻辑组    —— buildActionBackflow（完成说明 vs 个人判断的区分、
 *                    直接完成空判断、多判断取最后、无关复盘不串扰）、
 *                    sameNameSuffix / completionStateLabel / completionModeLabel / completedAtLabel
 *   C 隔离取证    —— 本脚本零写入；主仓 HEAD/状态前后一致
 *
 * 运行：node scripts/verify-w2-action-backflow.cjs
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');
const { execFileSync } = require('child_process');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`ok ${passed + failed} - ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`not ok ${passed + failed} - ${name}`);
    if (detail !== undefined) console.log(`  # ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  }
}

function eq(name, actual, expected) {
  const pass = actual === expected;
  ok(name, pass, pass ? undefined : `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
}

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

console.log('1..~30');
console.log('# W2 时之环回流 · 行动回看专项');

const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).toString().trim();
const statusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT }).toString();

/* ── A 静态门 ─────────────────────────────────────────── */

const backflowSrc = readText('apps/web/src/lib/action-backflow.ts');

ok('A1 回看纯逻辑：不引入 fs/net/http/electron',
  !/require\(|from\s+['"](fs|net|http|https|electron)/.test(backflowSrc),
  backflowSrc.match(/require\(|from\s+['"](fs|net|http|https|electron)/g));

ok('A1 回看纯逻辑：无时钟/随机/DOM 副作用',
  !/Date\.now|randomUUID|randomBytes|window\.|document\./.test(backflowSrc),
  backflowSrc.match(/Date\.now|randomUUID|randomBytes|window\.|document\./g));

ok('A1 回看纯逻辑：按 action_ref_id 关联复盘',
  backflowSrc.includes('action_ref_id'),
  'action-backflow.ts 必须用 action_ref_id 读回复盘');

const panelSrc = readText('apps/web/src/components/ActionBackflowPanel.tsx');

for (const id of ['gp-backflow-panel', 'gp-backflow-select', 'gp-backflow-review', 'gp-backflow-result', 'gp-backflow-judgment', 'gp-backflow-source']) {
  ok(`A2 回看面板：data-test-id ${id}`, panelSrc.includes(`"${id}"`), id);
}

ok('A2 回看面板：只读读模型（queryContext）', panelSrc.includes('queryContext'), '须用 kernel.queryContext 读行动/复盘');
ok('A2 回看面板：零写入（不触发命令/回执合并/草稿）',
  !/applyRemoteCommit|\.command\(|saveActionDraft|proposeChange/.test(panelSrc),
  panelSrc.match(/applyRemoteCommit|\.command\(|saveActionDraft|proposeChange/g));

ok('A2 回看面板：直接完成显示「尚未记录判断」', panelSrc.includes('尚未记录判断'));
ok('A2 回看面板：直接完成显示完成说明占位', panelSrc.includes('直接完成'), '无 completion-note 时说明块要有明确占位');
ok('A2 回看面板：同名行动按 ID 后缀区分', panelSrc.includes('sameNameSuffix'), 'select 选项须带 id 后缀');
ok('A2 回看面板：点回原行动（出处面板）', panelSrc.includes('点回原行动'));

const workbenchSrc = readText('apps/web/src/pages/ScenarioWorkbench.tsx');

ok('A3 工作台：挂载经验召回组件', workbenchSrc.includes('<ExperienceRecall'), '工作台下一次需求预览须复用此刻召回');
ok('A3 工作台：挂载行动回看面板', workbenchSrc.includes('<ActionBackflowPanel'), 'savedActionId 自动接回');
ok('A3 工作台：召回以需求文本为任务标题', workbenchSrc.includes('taskTitle={requestText}'));
ok('A3 工作台：saved 文案指向回看入口', workbenchSrc.includes('回看上一次'), 'saved 段要告诉用户去哪里回看');

for (const script of [
  'scripts/verify-m3-timering-alignment-electron.cjs',
  'scripts/verify-m3-timering-learning-loop-electron.cjs',
  'scripts/verify-w1-signoff-electron.cjs',
  'scripts/verify-scenario-workbench.cjs',
]) {
  ok(`A4 回归基线在位：${path.basename(script)}`, fs.existsSync(path.join(ROOT, script)));
}

/* ── B 纯逻辑组（现场转译 action-backflow.ts） ─────────── */

const transpiled = ts.transpileModule(backflowSrc, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;
const holder = new Module('action-backflow');
holder.paths = [path.join(ROOT, 'node_modules')];
holder._compile(transpiled, path.join(ROOT, 'apps/web/src/lib/action-backflow.js'));
const {
  buildActionBackflow,
  sameNameSuffix,
  completionStateLabel,
  completionModeLabel,
  completedAtLabel,
} = holder.exports;

const ACTION = { id: '11111111-1111-4111-8111-111111111111', title: '时间规划练习', action_status: 'done', completion_mode: 'brief', completed_at: '2026-11-23T10:00:00.000Z' };
const RESULT_NOTE = { id: 'r-1', action_ref_id: ACTION.id, reflection_kind: 'completion-note', reflection_source: 'brief', content: '实际结果：完成了一轮灵敏度分析', created_at: '2026-11-23T09:59:00.000Z' };
const JUDGMENT_NOTE = { id: 'r-2', action_ref_id: ACTION.id, reflection_kind: 'full-reflection', reflection_source: 'freeform', content: '判断：先跑通流程比追求精细更重要', created_at: '2026-11-23T10:01:00.000Z' };
const OTHER_NOTE = { id: 'r-3', action_ref_id: '22222222-2222-4222-8222-222222222222', reflection_kind: 'full-reflection', reflection_source: 'freeform', content: '别的行动的复盘', created_at: '2026-11-23T10:02:00.000Z' };

const full = buildActionBackflow(ACTION, [OTHER_NOTE, RESULT_NOTE, JUDGMENT_NOTE]);
ok('B1 完成说明取 completion-note/brief 那条', full.resultNote === RESULT_NOTE.content, full.resultNote);
ok('B1 个人判断取独立复盘那条', full.judgment === JUDGMENT_NOTE.content, full.judgment);
ok('B1 两个记录位都有', full.hasResultRecord === true && full.hasJudgmentRecord === true, full);
ok('B1 无关行动的复盘不串扰', !JSON.stringify(full).includes('别的行动'), full);

const direct = buildActionBackflow({ ...ACTION, id: '33333333-3333-4333-8333-333333333333', completion_mode: 'direct' }, [RESULT_NOTE, JUDGMENT_NOTE]);
eq('B2 直接完成：无完成说明记录', direct.resultNote, '');
eq('B2 直接完成：无个人判断记录', direct.judgment, '');
ok('B2 直接完成：两段都标记为未记录', direct.hasResultRecord === false && direct.hasJudgmentRecord === false, direct);

const judgmentOnly = buildActionBackflow(
  { ...ACTION, id: '44444444-4444-4444-8444-444444444444', completion_mode: 'direct' },
  [{ id: 'r-4', action_ref_id: '44444444-4444-4444-8444-444444444444', reflection_kind: 'full-reflection', reflection_source: 'freeform', content: '事后补的判断', created_at: '2026-11-23T11:00:00.000Z' }],
);
eq('B3 直接完成+事后判断：完成说明仍为空', judgmentOnly.resultNote, '');
eq('B3 直接完成+事后判断：判断取到', judgmentOnly.judgment, '事后补的判断');
ok('B3 直接完成+事后判断：hasResultRecord=false / hasJudgmentRecord=true', judgmentOnly.hasResultRecord === false && judgmentOnly.hasJudgmentRecord === true, judgmentOnly);

const multi = buildActionBackflow(ACTION, [
  RESULT_NOTE,
  { id: 'r-5', action_ref_id: ACTION.id, reflection_kind: 'full-reflection', reflection_source: 'freeform', content: '第一版判断', created_at: '2026-11-23T10:05:00.000Z' },
  { id: 'r-6', action_ref_id: ACTION.id, reflection_kind: 'full-reflection', reflection_source: 'freeform', content: '修订后的判断', created_at: '2026-11-23T10:06:00.000Z' },
]);
eq('B4 多条判断取最后一条', multi.judgment, '修订后的判断');

const blankish = buildActionBackflow(ACTION, [
  { id: 'r-7', action_ref_id: ACTION.id, reflection_kind: 'completion-note', reflection_source: 'brief', content: '   ', created_at: '2026-11-23T10:07:00.000Z' },
  JUDGMENT_NOTE,
]);
eq('B5 空白完成说明视作未写', blankish.resultNote, '');
ok('B5 空白完成说明不算已记录', blankish.hasResultRecord === false, blankish);

const nullRef = buildActionBackflow(ACTION, [{ id: 'r-8', action_ref_id: null, content: '无主复盘' }, { id: 'r-9', content: '缺字段复盘' }]);
eq('B6 无 action_ref_id 的复盘被忽略', nullRef.judgment, '');

eq('B7 同名区分：长 id 取后 6 位', sameNameSuffix('aaaaaaaa-bbbb-cccc-dddd-eeeeffff123456'), '…123456');
eq('B7 同名区分：短 id 原样', sameNameSuffix('abc'), 'abc');

eq('B8 状态标签：done', completionStateLabel({ action_status: 'done' }), '已完成');
eq('B8 状态标签：cancelled', completionStateLabel({ action_status: 'cancelled' }), '已取消');
eq('B8 状态标签：pending', completionStateLabel({ action_status: 'pending' }), '待完成');
eq('B8 状态标签：缺省', completionStateLabel({}), '待完成');

eq('B9 完成方式：direct', completionModeLabel({ completion_mode: 'direct' }), '直接完成');
eq('B9 完成方式：brief', completionModeLabel({ completion_mode: 'brief' }), '完成时留了说明');
eq('B9 完成方式：with_reflection', completionModeLabel({ completion_mode: 'with_reflection' }), '完成时写了复盘');
eq('B9 完成方式：缺省', completionModeLabel({}), '尚未完成');

eq('B10 完成时间：有值原样', completedAtLabel({ completed_at: '2026-11-23T10:00:00.000Z' }), '2026-11-23T10:00:00.000Z');
eq('B10 完成时间：空值', completedAtLabel({}), '');

/* ── C 隔离取证 ─────────────────────────────────────────── */

const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).toString().trim();
const statusAfter = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT }).toString();
ok('C1 零写入：HEAD 不变', headBefore === headAfter, `${headBefore} -> ${headAfter}`);
ok('C2 零写入：git status 不变', statusBefore === statusAfter);

console.log(`\n# W2 行动回看专项：${passed} 通过, ${failed} 失败`);
if (failed > 0) {
  console.log('# 失败项：');
  for (const f of failures) console.log(`#   - ${f}`);
  process.exitCode = 1;
}
