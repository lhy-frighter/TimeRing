/**
 * 回归：从「一条 AI 回复」推工作台草稿时，反问不能被当成步骤。
 *
 * 用真实事故原文（把「工作台」理解成书桌的那条回复）作为固定样本。
 * 直接 import 前端纯函数；Node 24 原生支持 .ts 类型擦除，故用 .mjs。
 *
 * 用法：node scripts/verify-workbench-seed.mjs
 */
const mod = await import('../apps/web/src/services/workbench-seed.ts');
const { buildSeedDraft, isClarifyingQuestion } = mod;

let passed = 0;
function ok(label, cond, detail) {
  if (cond) { passed += 1; console.log('  ok  ' + label); }
  else {
    console.log('  FAIL ' + label + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
    throw new Error('assertion failed: ' + label);
  }
}

const USER = '帮我生成一个写小说的工作台';
/** 真实事故里模型的原话（截图 2026-12-23，硬件/软件/环境/辅助工具四问，原文带列表符号） */
const ASKED_BACK = `好的，我注意到您提到了想要创建一个写小说的工作台。这里有
几个方面我们可以考虑：

- **硬件配置：** 您需要什么样的电脑或平板？是否有特别的需求，
比如高性能处理能力或便携性？

- **软件应用：** 您打算使用哪些软件来写作？比如文字处理软件、
大纲规划工具或在线云存储服务。

- **环境布置：** 您希望在什么环境中写作？是否需要安静、舒适或
有特定装饰的空间？

- **辅助工具：** 是否需要一些特定的辅助工具，如手写板、打印设
备或音频记录设备？

您是否想要把这些方面记下来，或者有其他特定的要求？`;

/** 同一事故的另一种形态：没有列表符号，纯散文反问 */
const ASKED_BACK_PROSE = ASKED_BACK.replace(/^- \*\*/gm, '**').replace(/^- /gm, '');

const REAL_PLAN = `可以，先拆成三步：
1. 定下小说的三条主线，各写一句。
2. 给第一章写 300 字开头。
3. 明天晚上 8 点回看开头，标出想留的句子。`;

console.log('== 反问识别 ==');
ok('Q1 问号结尾判为反问', isClarifyingQuestion('您需要什么样的电脑或平板？') === true);
ok('Q2 「您打算」句式判为反问', isClarifyingQuestion('软件应用：您打算使用哪些软件来写作') === true);
ok('Q3 可执行步骤不误判', isClarifyingQuestion('给第一章写 300 字开头') === false);
ok('Q4 空串不判反问', isClarifyingQuestion('   ') === false);

console.log('== 真实事故：四个反问不能变成四步 ==');
const bad = buildSeedDraft(ASKED_BACK, USER);
ok('S1 标记为「在反问」', bad.askedBack === true, bad);
ok('S2 只有一步', bad.steps.length === 1, bad.steps);
ok('S3 这一步是用户自己那句话', bad.steps[0].text === USER, bad.steps[0]);
ok('S4 这一步不是模型给的', bad.steps[0].fromModel === false);
ok('S5 标题是用户原话（不是整段 AI 回复）', bad.title === USER, bad.title);
ok('S6 标题里没有「好的，我注意到」', !bad.title.includes('我注意到'), bad.title);
const joined = bad.steps.map((s) => s.text).join('\n');
ok('S7 四问一个字都没混进步骤', !/硬件配置|软件应用|环境布置|辅助工具/.test(joined), joined);

console.log('== 同一事故的散文形态（没有列表符号） ==');
const prose = buildSeedDraft(ASKED_BACK_PROSE, USER);
ok('S17 仍然标记为「在反问」', prose.askedBack === true, prose);
ok('S18 步骤仍是用户原话', prose.steps.length === 1 && prose.steps[0].text === USER, prose.steps);

console.log('== 真计划照旧 ==');
const good = buildSeedDraft(REAL_PLAN, USER);
ok('S8 不误判为反问', good.askedBack === false, good);
ok('S9 三步都在', good.steps.length === 3, good.steps);
ok('S10 步骤取自模型', good.steps.every((s) => s.fromModel === true));
ok('S11 第一步是「定下小说的三条主线」', good.steps[0].text.includes('三条主线'), good.steps[0]);

console.log('== 混合：问一句、给一步 ==');
const mixed = buildSeedDraft('先问一句：你有几天时间？\n1. 先写 200 字开头', USER);
ok('S12 有真步骤时不标记反问', mixed.askedBack === false, mixed);
ok('S13 只保留那一步', mixed.steps.length === 1 && mixed.steps[0].text.includes('200 字'), mixed.steps);

console.log('== 边界 ==');
const empty = buildSeedDraft('', USER);
ok('S14 空回复回退到用户原话', empty.steps.length === 1 && empty.steps[0].text === USER, empty);
ok('S15 用户原话也空时给一个可用默认', buildSeedDraft('', '').steps[0].text === '新工作台', buildSeedDraft('', ''));
ok('S16 标题上限 48 字', buildSeedDraft('', '很'.repeat(120)).title.length === 48, buildSeedDraft('', '很'.repeat(120)).title.length);

console.log('VERIFY_WORKBENCH_SEED_PASS (' + passed + ' assertions)');
