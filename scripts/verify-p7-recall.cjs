/**
 * P7 · 下一次任务带回上一次经验 —— 定向契约专项（纯逻辑，零 IO）。
 *
 * 覆盖开工卡 R1–R5 中可在纯函数层裁决的部分：
 *  - A 段：草稿隐私——建议/草稿标题不含旧复盘正文、旧行动标题、匹配理由词。
 *  - B 段：匹配器证据规则、同词重复只算一条、平局取较新、最多一条。
 *  - C 段：任务级召回设置——同名不同 ID 隔离、带回/关闭、目标持久、旧档兼容。
 *  - D 段：回看稳定排序——权威时间 + 稳定 ID 决胜、结果/判断分列、顺序无关。
 *  - E 段：静态门——组件接线/测试 id/不新增草稿持久字段。
 */
'use strict';

const esbuild = require('esbuild');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, '..', 'artifacts');
fs.mkdirSync(OUT, { recursive: true });

let pass = 0;
let fail = 0;
function ok(label, cond, detail) {
  if (cond) {
    pass += 1;
    console.log('[PASS]', label, detail !== undefined ? JSON.stringify(detail) : '');
  } else {
    fail += 1;
    console.log('[FAIL]', label, detail !== undefined ? JSON.stringify(detail) : '');
  }
}

function bundle(rel, name) {
  const out = path.join(OUT, name);
  esbuild.buildSync({
    entryPoints: [path.join(ROOT, rel)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: out,
    write: true,
  });
  return require(out);
}

// recall-settings 用全局 localStorage：在 require 之前装一个内存实现。
const mem = new Map();
global.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); },
  clear: () => mem.clear(),
};

const recall = bundle('apps/web/src/lib/experience-recall.ts', 'p7-experience-recall.cjs');
const backflow = bundle('apps/web/src/lib/action-backflow.ts', 'p7-action-backflow.cjs');
const settings = bundle('apps/web/src/lib/recall-settings.ts', 'p7-recall-settings.cjs');
const guard = bundle('apps/web/src/lib/draft-source-guard.ts', 'p7-draft-source-guard.cjs');

const { deriveSuggestedStep, matchExperienceForTask, extractTerms } = recall;
const { buildActionBackflow, orderByAuthority } = backflow;
const { getRecallSetting, setRecallSetting } = settings;
const { parseDraftSourceRef, isDraftSourceLive, withoutSourceRef } = guard;

// ───────────────────────── A 段：草稿隐私 ─────────────────────────
const MARK = 'SECRET_MARK_A7F3';
const reflection = `${MARK}这次数学建模练习让我确认：先画变量关系图，把模型假设写清楚，再开始检验模型。`;
const actionTitle = '完成一次完整的数学建模时间规划练习';
const taskTitle = '完成数学建模作业二的模型检验与灵敏度分析';
const actionId = 'aaaaaaaa-1111-4111-8111-111111111111';
const suggested = deriveSuggestedStep(reflection, actionTitle, taskTitle, actionId);
const adoptedTitle = suggested.slice(0, 200);

ok('A1 建议不含复盘正文中的合成敏感标记', !adoptedTitle.includes(MARK), adoptedTitle);
ok('A2 建议不含旧复盘原句片段', !adoptedTitle.includes('先画变量关系图'), adoptedTitle);
ok('A3 建议不含旧行动标题', !adoptedTitle.includes(actionTitle), adoptedTitle);
ok('A4 草稿标题含当前任务（用户当下输入，非旧复盘）', adoptedTitle.includes(taskTitle), adoptedTitle);
ok('A5 草稿标题含可查出处的稳定行动 ID 引用', adoptedTitle.includes(actionId), adoptedTitle);
ok('A6 不传 actionId 时仍不泄漏正文', !deriveSuggestedStep(reflection, actionTitle, taskTitle).includes(MARK));

// ───────────────────────── B 段：匹配器 ─────────────────────────
const cand = (id, title, detail, content, createdAt = '2026-11-29T10:00:00Z') => ({
  reflectionId: 'r-' + id,
  content,
  createdAt,
  actionId: 'a-' + id,
  actionTitle: title,
  actionDetail: detail,
  actionNote: null,
  actionCompletedAt: null,
});
const baseContent = '先画变量关系图，把模型假设写清楚，再检验灵敏度。';

// 证据不足（仅 1 个泛词命中、无目标）→ 安静
const weak = matchExperienceForTask(
  { taskTitle: '关系', learningGoal: '' },
  [cand('1', '变量关系图练习', '无关', baseContent)],
);
ok('B1 证据不足返回 null（保持安静）', weak === null);

// 任务词命中 ≥2 → 命中
const strong = matchExperienceForTask(
  { taskTitle: '变量 关系 检验', learningGoal: '' },
  [cand('1', '变量关系检验练习', '变量关系检验', baseContent)],
);
ok('B2 任务词命中≥2 触发召回', strong !== null && strong.score >= 4, strong && strong.score);

// 任务 1 + 目标 1 → 命中
const combo = matchExperienceForTask(
  { taskTitle: '变量', learningGoal: '灵敏度' },
  [cand('1', '变量关系检验', '变量关系', baseContent)],
);
ok('B3 任务1+目标1 触发召回', combo !== null && combo.matchedGoalTerms.length >= 1 && combo.matchedTaskTerms.length >= 1);

// 同词重复只算一条：matchedTerms 去重
const dup = matchExperienceForTask(
  { taskTitle: '变量 变量 关系 关系', learningGoal: '变量' },
  [cand('1', '变量关系练习', '变量关系', baseContent)],
);
ok('B4 同词重复只算一条（matchedTerms 去重）', dup !== null && new Set(dup.matchedTerms).size === dup.matchedTerms.length, dup && dup.matchedTerms);

// 平局取较新复盘
const tie = matchExperienceForTask(
  { taskTitle: '变量 关系', learningGoal: '' },
  [
    cand('old', '变量关系练习', '变量关系', baseContent, '2026-01-01T00:00:00Z'),
    cand('new', '变量关系练习', '变量关系', baseContent, '2026-11-01T00:00:00Z'),
  ],
);
ok('B5 同分取较新复盘', tie !== null && tie.candidate.actionId === 'a-new', tie && tie.candidate.actionId);

// 最多一条：ret 是单个对象，非数组
ok('B6 最多返回一条（非数组）', tie !== null && !Array.isArray(tie));

// 拉丁词 ≥2 + CJK bigram
const terms = extractTerms('Model 检验灵敏度 ABC x');
ok('B7 抽取词面含拉丁词≥2与CJK二元组', terms.has('model') && terms.has('abc') && [...terms].some((t) => /[\u4e00-\u9fff]{2}/.test(t)), [...terms].slice(0, 8));

// P7 复验 R2：任务词与目标词只有同一个词（「变量」）时，不算两条独立证据，保持安静。
const sameWord = matchExperienceForTask(
  { taskTitle: '变量', learningGoal: '变量' },
  [cand('1', '变量关系检验', '变量关系', baseContent)],
);
ok('B8 任务词与目标词同一个词不触发召回（不同命中词门槛）', sameWord === null, sameWord && sameWord.matchedTerms);
// 不同词仍然触发（防止过度收紧）。
const diffWord = matchExperienceForTask(
  { taskTitle: '变量', learningGoal: '灵敏度' },
  [cand('1', '变量关系检验', '变量关系', baseContent)],
);
ok('B9 任务词与目标词不同仍触发召回', diffWord !== null && diffWord.matchedGoalTerms.some((g) => !diffWord.matchedTaskTerms.includes(g)));

// ───────────────────────── C 段：任务级设置隔离 ─────────────────────────
mem.clear();
const T1 = 'task-alpha';
const T2 = 'task-alpha'; // 同名
const ID1 = 'id-1111';
const ID2 = 'id-2222'; // 不同 ID
setRecallSetting(ID1, { mode: 'off', learningGoal: '目标A' });
ok('C1 关闭带回：读取 mode=off', getRecallSetting(ID1).mode === 'off');
ok('C2 目标持久化：读取 learningGoal', getRecallSetting(ID1).learningGoal === '目标A');
ok('C3 同名不同 ID 隔离：另一个 ID 保持默认 auto', getRecallSetting(ID2).mode === 'auto');
ok('C4 同名不同 ID 隔离：另一个 ID 目标为空', getRecallSetting(ID2).learningGoal === '');
setRecallSetting(ID2, { mode: 'auto', learningGoal: '目标B' });
ok('C5 两个 ID 各自独立保存', getRecallSetting(ID1).learningGoal === '目标A' && getRecallSetting(ID2).learningGoal === '目标B');
ok('C6 设置不含来源正文键', !JSON.stringify([...mem.values()]).includes(MARK));
// 旧档兼容：写一条缺字段的旧记录
mem.set('gp:p7-recall-settings:local-profile', JSON.stringify({ 'local-profile:id-old': { mode: 'weird' } }));
ok('C7 旧档未知 mode 归一为 auto', getRecallSetting('id-old').mode === 'auto');
ok('C8 旧档缺目标归一为空串', getRecallSetting('id-old').learningGoal === '');

// ───────────────────────── D 段：回看稳定排序 ─────────────────────────
const act = { id: 'act-1' };
const rEarly = { id: 'r-early', action_ref_id: 'act-1', created_at: '2026-11-28T08:00:00Z', reflection_kind: 'completion-note', content: '实际结果：完成了灵敏度清单。' };
const rJudge1 = { id: 'r-j1', action_ref_id: 'act-1', created_at: '2026-11-28T09:00:00Z', reflection_kind: 'full-reflection', content: '判断一：先画图。' };
const rJudge2 = { id: 'r-j2', action_ref_id: 'act-1', created_at: '2026-11-28T10:00:00Z', reflection_kind: 'full-reflection', content: '判断二：固定其他变量。' };
const b1 = buildActionBackflow(act, [rJudge2, rEarly, rJudge1]);
const b2 = buildActionBackflow(act, [rEarly, rJudge1, rJudge2]);
ok('D1 结果与判断分列且顺序无关（结果）', b1.resultNote === b2.resultNote && b1.resultNote.includes('实际结果'), [b1.resultNote, b2.resultNote]);
ok('D2 结果与判断分列且顺序无关（判断取最新）', b1.judgment === b2.judgment && b1.judgment.includes('判断二'), [b1.judgment, b2.judgment]);
ok('D3 有结果/判断记录标志', b1.hasResultRecord && b1.hasJudgmentRecord);
// 时间并列用 ID 决胜
const rTieA = { id: 'r-a', action_ref_id: 'act-1', created_at: '2026-11-28T10:00:00Z', reflection_kind: 'full-reflection', content: '判断A' };
const rTieB = { id: 'r-b', action_ref_id: 'act-1', created_at: '2026-11-28T10:00:00Z', reflection_kind: 'full-reflection', content: '判断B' };
const tb1 = buildActionBackflow(act, [rTieB, rTieA]);
const tb2 = buildActionBackflow(act, [rTieA, rTieB]);
ok('D4 时间并列用稳定 ID 决胜且顺序无关', tb1.judgment === tb2.judgment && tb1.judgment === '判断B', [tb1.judgment, tb2.judgment]);
const ordered = orderByAuthority([rTieB, rEarly, rTieA]);
ok('D5 orderByAuthority 权威时间升序 + ID 决胜', ordered[0].id === 'r-early' && ordered[1].id === 'r-a' && ordered[2].id === 'r-b', ordered.map((r) => r.id));
// 只认本行动的复盘
const other = { id: 'r-x', action_ref_id: 'act-2', created_at: '2026-11-29T10:00:00Z', reflection_kind: 'full-reflection', content: '别的行动判断' };
const b3 = buildActionBackflow(act, [rEarly, other]);
ok('D6 只纳入归属本行动的复盘', b3.judgment === '' && b3.resultNote.includes('实际结果'));

// ───────────────────────── E 段：静态门 ─────────────────────────
const recallSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ExperienceRecall.tsx'), 'utf8');
const draftSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/action-drafts.ts'), 'utf8');
const mainSrc = fs.readFileSync(path.join(ROOT, 'electron/main.cjs'), 'utf8');
const draftKeysSrc = fs.readFileSync(path.join(ROOT, 'electron/lib/erasure/erasure-drafts.cjs'), 'utf8');
ok('E1 采纳标题取自安全建议（suggestedStep）', recallSrc.includes('suggestedStep.slice(0, 200)'));
ok('E2 组件提供任务级作用域入参 taskId', recallSrc.includes('taskId?: string'));
ok('E3 无匹配分支保留学习目标输入', recallSrc.includes('gp-recall-standalone'));
// P7 复验 R4 二次收口：来源依赖随草稿身份保留——草稿新增唯一字段 source_action_ref；
// 仍不含复盘正文/匹配词/提示词等任何正文型持久字段。
ok('E4 草稿接口新增来源身份字段 sourceActionRef（正文型字段仍禁）', draftSrc.includes('sourceActionRef') && !/prompt_ref|recall_ref|content_ref/.test(draftSrc));
ok('E5 草稿键表新增 source_action_ref 且保留旧档兼容', draftKeysSrc.includes("'source_action_ref'") && draftKeysSrc.includes('LEGACY_DRAFT_KEYS'));
ok('E6 草稿保存通道仍为既有 gp:drafts:save', mainSrc.includes("'gp:drafts:save'"));
ok('E7 组件不引入网络/Agent 调用', !/fetch\(|agentRun|AgentRunStart/.test(recallSrc));

// ───────────────────── F 段：P7 复验退回三项收口 ─────────────────────
// R4：草稿来源活体门禁（纯函数）。二次收口后来源引用随草稿身份（source_action_ref）保留，
// 纯函数本身仍可解析标题里的引用（用于采纳时一次性固化）。
const sourceTitle = `安排「完成数学建模作业二」前，回看一条已验证的旧经验（出处：行动 ${actionId}）`;
ok('F1 从安全泛称 title 解析出稳定来源行动 ID', parseDraftSourceRef(sourceTitle) === actionId, parseDraftSourceRef(sourceTitle));
ok('F2 普通自写标题无来源引用', parseDraftSourceRef('我自己写的行动标题') === null);
const liveAction = { id: actionId, type: 'action', status: 'done' };
ok('F3 已完成的来源行动仍有效（不能按 active 判定）', isDraftSourceLive(liveAction) === true);
ok('F4 擦除/墓碑的来源行动失效', isDraftSourceLive({ id: actionId, type: 'action', status: 'erased' }) === false
  && isDraftSourceLive({ id: actionId, type: 'action', status: 'active', tombstone: true }) === false);
ok('F5 来源不存在（null）失效', isDraftSourceLive(null) === false);
ok('F6 去掉失效引用保留用户手写内容', (() => {
  const kept = withoutSourceRef(sourceTitle);
  return kept.includes('完成数学建模作业二') && !kept.includes(actionId);
})(), withoutSourceRef(sourceTitle));

// R2/R4 静态门：组件在 taskId 变化时重载设置；提交入口在命令前复核来源。
const bannerSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ActionDraftBanner.tsx'), 'utf8');
ok('F7 组件在 taskId 变化时重载任务设置（同名隔离不串）', /useEffect\(\(\) => \{[\s\S]*getRecallSetting\(taskId\)[\s\S]*\}, \[taskId\]\)/.test(recallSrc));
ok('F8 草稿门禁从草稿身份判定来源（改标题不丢），提交入口在主进程复核', bannerSrc.includes('sourceFailure(d)') && bannerSrc.includes('d.sourceActionRef')
  && mainSrc.includes('ERR_DRAFT_SOURCE_INVALID') && mainSrc.includes('source_action_ref'));
ok('F9 失效时提供独立保存入口且显式解除依赖（sourceActionRef:null）', bannerSrc.includes('gp-draft-save-independently') && bannerSrc.includes('withoutSourceRef') && bannerSrc.includes('sourceActionRef: null'));
ok('F10 采纳时把来源 ID 固化到草稿身份', recallSrc.includes('sourceActionRef: cand.actionId'));
ok('F11 旧档 10 键与新档 11 键双形状兼容', draftKeysSrc.includes('LEGACY_DRAFT_KEYS') && draftKeysSrc.includes('DRAFT_KEYS.filter'));
ok('F12 主进程提交复核不信任 renderer（按幂等键反查草稿）', mainSrc.includes('submission_idempotency_key === cmd.idempotencyKey') && mainSrc.includes('store.getObject(draftSourceRef)'));

// ───────────────── G 段：m21233 同一边界两条漏口 ─────────────────
// 反例 1：普通保存须保留已有来源绑定；非法来源字段须被拒（不得静默清成 null）。
ok('G1 upsertDraft 对非法 source_action_ref 抛 ERR_PAYLOAD（不静默清 null）',
  mainSrc.includes('function currentDraftSourceRef(prev)')
  && /err\.code = 'ERR_PAYLOAD';\s*throw err/.test(mainSrc),
  '字段绑定 + 非法值抛 ERR_PAYLOAD');
ok('G2 普通保存（未传来源字段）沿用草稿身份已有绑定',
  mainSrc.includes('// 没传 = 保留已有绑定（字段或旧档标题恢复），改标题不影响')
  && mainSrc.includes('sourceRef = bound;'),
  '没传 → sourceRef = bound（currentDraftSourceRef）');
ok('G3 注释口径：非法值拒绝后原有绑定保持不变',
  mainSrc.includes('原有来源绑定保持不变'));

// 反例 2：旧 10 键草稿（无 source_action_ref 字段）从标题安全泛称恢复来源依赖。
ok('G4 主进程有标题来源解析器（DRAFT_TITLE_SOURCE_RE）',
  mainSrc.includes('DRAFT_TITLE_SOURCE_RE') && mainSrc.includes('function parseDraftSourceFromTitle'));
ok('G5 旧档保存时从标题恢复来源（currentDraftSourceRef 回退标题解析）',
  mainSrc.includes('return parseDraftSourceFromTitle(prev.title);'));
ok('G6 提交入口对旧档同样回退标题解析（升级冷重启后失效出处被拒）',
  mainSrc.includes(': parseDraftSourceFromTitle(owner.title)'));
ok('G7 标题来源正则与 UUID 口径一致（版本 1-5 + 变体 8/9/a/b）',
  /DRAFT_TITLE_SOURCE_RE = \/出处：行动\\s\*\(\[0-9a-f\]\{8\}/.test(mainSrc)
  && /\[89ab\]\[0-9a-f\]\{3\}/.test(mainSrc));

// ───────────────── H 段：m21421 解绑只能走独立保存 ─────────────────
ok('H1 普通保存传 null 且沿用原键时拒绝解绑（changedKey + supersedes 双要件）',
  mainSrc.includes('const changedKey = typeof newKey === \'string\'')
  && mainSrc.includes('const supersedesOk = prevKey')
  && mainSrc.includes('if (!changedKey || !supersedesOk)'));
ok('H2 拒绝解绑的文案指向「独立保存」且不丢手写',
  mainSrc.includes('只能通过「独立保存」解除依赖') && mainSrc.includes('你写的内容未受影响'));
ok('H3 已绑定来源换绑到另一 UUID 被拒（wanted !== bound）',
  mainSrc.includes('if (bound && wanted !== bound)'));
ok('H4 无旧键（刚采纳）独立保存：supersedes 缺省/null 即可解绑',
  mainSrc.includes(': (input.supersedes_submission_key === undefined || input.supersedes_submission_key === null)'));
ok('H5 独立保存入口换提交键+supersedes+sourceActionRef:null 三要件',
  bannerSrc.includes('submissionIdempotencyKey: crypto.randomUUID()')
  && bannerSrc.includes('supersedesSubmissionKey: d.submissionIdempotencyKey')
  && bannerSrc.includes('sourceActionRef: null'));

console.log(`\n# RESULT: ${fail === 0 ? 'PASS' : 'FAIL'} passed=${pass} failed=${fail}`);
process.exit(fail === 0 ? 0 : 1);
