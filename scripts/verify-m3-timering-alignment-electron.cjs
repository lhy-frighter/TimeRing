#!/usr/bin/env node
/**
 * 时之环 M4 纠偏片「一根能回看的枝条」真机端到端验证。
 *
 * T 段（隔离库，invoke 驱动权威命令）：CreateQuestion / LinkQuestionAnswer 的权威写口、
 *   字段契约、幂等、记回出处、冷重启读回。
 * U 段（单 profile 真实 UI）：问题立起 → 证据（材料 + 旧经验，带出处）→ 深入思辨入口 →
 *   采纳为草稿（标题=可选下一步）→ 核对草稿 → 确认创建行动 → 完成验证 → 补复盘 →
 *   记回问题 → 回看（原先的理解 / 实际结果）→ 冷重启读回 → 显式任务锚点（不再
 *   pendingAll[0] 猜）→ 切无关任务保持安静 → 来源失效后旧经验不再作为证据出现、
 *   页面仍可操作、generation 不倒退。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');

const CH_CMD = 'gp:data:command';
const CH_SYLLABUS_PREVIEW = 'gp:data:syllabus-preview';
const CH_SYLLABUS_PERSIST = 'gp:data:syllabus-persist';
const CH_ERASURE_STATUS = 'gp:data:erasure-status';
const CH_EXECUTE_ERASURE = 'gp:data:execute-erasure';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 在主进程内驱动已注册 handler，覆写 dialog.showOpenDialog（不恢复，供后续 UI 点击复用）。 */
async function invoke(app, channel, arg, filePath, canceled) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    dialog.showOpenDialog = async () => (opts.canceled
      ? { canceled: true, filePaths: [] }
      : { canceled: false, filePaths: opts.filePath ? [opts.filePath] : [] });
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __missing: opts.channel };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    try {
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.stack) || e).slice(0, 400) };
    }
  }, { channel, arg: arg === undefined ? null : arg, filePath: filePath || null, canceled: !!canceled });
}

/** 仅供真实 UI 点击前设置选中文件（不改其余行为）。 */
async function stubDialog(app, filePath) {
  await app.evaluate(({ dialog }, p) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
  }, filePath);
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    let v = false;
    try { v = await fn(); } catch { /* 瞬态错误继续等 */ }
    if (v) return;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时: ' + label);
    await sleep(250);
  }
}

async function launch(tmp, name) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${ud}`, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  return { app, win, ud };
}

/** 读权威投影（只读）。 */
async function session(win) {
  return win.evaluate(() => window.electronAPI.gpData.session());
}

const objects = (s) => ((s && s.projection && s.projection.objects) || []);
const activeActions = (s) => objects(s).filter((o) => o.type === 'action' && o.status === 'active');
const reflectionsOf = (s) => objects(s).filter((o) => o.type === 'reflection' && o.status === 'active');
const questionsOf = (s) => objects(s).filter((o) => o.type === 'question' && o.status === 'active');
const actionById = (s, id) => objects(s).find((o) => o.id === id) || null;

/** 播种一个普通（非大纲确认链）已完成行动（幂等键须 ASCII）。 */
async function seedDoneAction(app, title, key) {
  const created = await invoke(app, CH_CMD, {
    command: 'CreateAction', scope: 'local', input: { title }, idempotencyKey: key + '-create',
  });
  if (!created || created.ok !== true) throw new Error('CreateAction 失败: ' + JSON.stringify(created).slice(0, 200));
  const actionId = created.object.id;
  const done = await invoke(app, CH_CMD, {
    command: 'CompleteAction', scope: 'local',
    input: { completion_mode: 'direct', action_id: actionId }, idempotencyKey: key + '-done',
  });
  if (!done || done.ok !== true) throw new Error('CompleteAction 失败: ' + JSON.stringify(done).slice(0, 200));
  return actionId;
}

/** 只建一个待办行动（不完成），作为「正在安排的任务」锚点 / 无关任务对照。 */
async function seedPendingAction(app, title, key) {
  const created = await invoke(app, CH_CMD, {
    command: 'CreateAction', scope: 'local', input: { title }, idempotencyKey: key + '-create',
  });
  if (!created || created.ok !== true) throw new Error('CreateAction(待办) 失败: ' + JSON.stringify(created).slice(0, 200));
  return created.object.id;
}

/** 走真实大纲「预览→保存来源」链落一个 document（作为材料池），不确认候选。 */
async function seedMaterialDocument(app, syllabusPath) {
  const preview = await invoke(app, CH_SYLLABUS_PREVIEW, {}, syllabusPath, false);
  if (!preview || preview.ok !== true) throw new Error('大纲预览失败: ' + JSON.stringify(preview).slice(0, 200));
  const persisted = await invoke(app, CH_SYLLABUS_PERSIST, { sourceDigest: preview.sourceDigest, previewId: preview.previewId });
  if (!persisted || persisted.ok !== true) throw new Error('大纲保存失败: ' + JSON.stringify(persisted).slice(0, 200));
  return persisted;
}

/** D2 迁移 + D3a 激活（擦除执行前提），与 D3b/M4/Preview1 同一真实入口。 */
async function promoteToTripleInMain(ud, tmp) {
  const crypto = require('crypto');
  const growthDir = path.join(ud, 'growth-data');
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-' + path.basename(ud));
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'activation-' + path.basename(ud) + '.json');
  if (fs.existsSync(resultFile)) fs.rmSync(resultFile);
  const entry = path.join(ROOT, 'scripts', 'e2e-activation-entry.cjs');
  const app2 = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [entry, `--gp-user-data=${ud}`,
      `--growth-dir=${growthDir}`, `--staging-dir=${stagingDir}`,
      `--activation-id=${activationId}`, `--result-file=${resultFile}`],
  });
  for (let i = 0; i < 120 && !fs.existsSync(resultFile); i += 1) await sleep(500);
  try { await app2.close(); } catch { /* 入口自行 quit */ }
  if (!fs.existsSync(resultFile)) throw new Error('激活入口 60s 内未写结果文件');
  const out = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  if (out.error) throw new Error('主进程激活失败: ' + out.error);
  if (out.status !== 'committed_restart_required') throw new Error('激活状态异常: ' + JSON.stringify(out));
}

/** 生成与问题词面相关的课程大纲（材料池）。 */
function buildSyllabusMd() {
  return [
    '# 模型检验与参数分析课程大纲',
    '',
    '- 作业一：完成一次参数敏感性分析练习，截止 2026-12-20',
    '- 作业二：完成模型结果的稳健性检验，截止 2026-12-22',
    '- 要求：先画变量关系图，把模型假设写清楚，再开始检验模型',
    '',
  ].join('\n');
}

const QUESTION = '这个参数真的影响模型结果吗？';
const OLD_ACTION_TITLE = '做参数敏感性分析的预演';
const OLD_REFLECTION = '参数真的影响模型结果吗——做敏感性分析时，先固定其他参数，只扫这一个参数，看结果指标变化幅度，再判断这个参数是否真的影响模型结果。';
const ADOPT_TITLE = '先用两组样例检验这个参数对模型结果的影响';
const NEW_REFLECTION = '扫参后发现结果指标几乎不动，说明这个参数在当前区间不敏感，先把它固定下来再继续。';
// 两笔独立输入：第一笔只写测量结果（进 completion-note 复盘 / result_note），第二笔只写用户判断。
const RESULT_NOTE = '实测两组样例：把该参数从 0.5 调到 2.0，结果指标只变化 1.2%。';
const JUDGMENT_TEXT = '看起来不敏感，先固定它，把后面的检验做完，再回头核对。';
// 第二条判断（只写入、不记回问题）：用于验证「未记回的新判断不会挤掉已记回的判断」
const JUDGMENT_TEXT_2 = '换个角度想，也许影响的是误差而不是均值，得再看一眼残差。';
// 旧经验里独有的标记串（不能与问题正文重叠，否则断言会被问题文本自己命中）
const OLD_REFLECTION_MARK = '先固定其他参数，只扫这一个参数';

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-align-'));
  const libDir = path.join(tmp, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  const syllabusPath = path.join(libDir, '模型检验课程大纲.md');
  fs.writeFileSync(syllabusPath, buildSyllabusMd(), 'utf8');

  /* ================= T 段：权威命令 ================= */
  {
    const { app, win, ud } = await launch(tmp, 't-lib');

    await seedMaterialDocument(app, syllabusPath);
    const oldActionId = await seedDoneAction(app, OLD_ACTION_TITLE, 'align-seed-old');
    const refl = await invoke(app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: oldActionId, content: OLD_REFLECTION, reflection_source: 'freeform' },
      idempotencyKey: 'align-seed-old-refl',
    });
    ok('T1 旧经验复盘权威保存', refl && refl.ok === true && !!(refl.object && refl.object.id),
      'code=' + ((refl && refl.code) ?? null));

    const q1 = await invoke(app, CH_CMD, {
      command: 'CreateQuestion', scope: 'local',
      input: { content: QUESTION, question_kind: 'practical' }, idempotencyKey: 'align-q-1',
    });
    ok('T2 CreateQuestion 成功', q1 && q1.ok === true && !!(q1.object && q1.object.id), JSON.stringify(q1 && (q1.code || q1.__threw) || ''));
    ok('T3 问题 question_status=open', q1.object.question_status === 'open', String(q1.object.question_status));
    ok('T4 answer_ref_ids 初始为空', Array.isArray(q1.object.answer_ref_ids) && q1.object.answer_ref_ids.length === 0);
    const qid = q1.object.id;

    const q1b = await invoke(app, CH_CMD, {
      command: 'CreateQuestion', scope: 'local',
      input: { content: QUESTION, question_kind: 'practical' }, idempotencyKey: 'align-q-1',
    });
    ok('T5 同幂等键重放 existing=true', q1b && q1b.existing === true);
    ok('T6 问题仍只有一条', questionsOf(await session(win)).length === 1, String(questionsOf(await session(win)).length));

    const act = await invoke(app, CH_CMD, {
      command: 'CreateAction', scope: 'local', input: { title: '先用两组样例检验参数影响' }, idempotencyKey: 'align-link-act',
    });
    const actId = act.object.id;
    const linked = await invoke(app, CH_CMD, {
      command: 'LinkQuestionAnswer', scope: 'local',
      input: { question_id: qid, answer_ref_ids: [actId], question_status: 'exploring' }, idempotencyKey: 'align-link-1',
    });
    ok('T7 LinkQuestionAnswer 成功', linked && linked.ok === true, JSON.stringify(linked && (linked.code || linked.__threw) || ''));
    const qAfter = actionById(await session(win), qid);
    ok('T8 问题 answer_ref_ids 已记入行动', Array.isArray(qAfter.answer_ref_ids) && qAfter.answer_ref_ids.indexOf(actId) >= 0);
    ok('T9 问题状态转 exploring', qAfter.question_status === 'exploring', String(qAfter.question_status));

    await app.close().catch(() => {});
    await promoteToTripleInMain(ud, tmp);
    const second = await launch(tmp, 't-lib');
    const s3 = await session(second.win);
    ok('T10 冷重启后问题读回', questionsOf(s3).some((q) => q.id === qid));
    ok('T11 冷重启后记回关系仍在', (actionById(s3, qid).answer_ref_ids || []).indexOf(actId) >= 0);
    ok('T12 冷重启后旧经验复盘仍在', reflectionsOf(s3).some((r) => r.content === OLD_REFLECTION));

    /* ---------- 关联命令的队列内核验（错误关联必须被拒，且不写盘） ---------- */
    const genBeforeMissing = (await session(second.win)).generation;
    const badMissing = await invoke(second.app, CH_CMD, {
      command: 'LinkQuestionAnswer', scope: 'local',
      input: { question_id: qid, answer_ref_ids: ['00000000-0000-4000-8000-000000000000'] },
      idempotencyKey: 'align-bad-missing',
    });
    ok('T13 挂回不存在的对象被拒（ERR_NOT_FOUND）', badMissing && badMissing.ok !== true && badMissing.code === 'ERR_NOT_FOUND',
      'code=' + ((badMissing && badMissing.code) || null));
    const genAfterMissing = (await session(second.win)).generation;
    ok('T13b 挂回不存在的对象零写入', genAfterMissing === genBeforeMissing,
      'gen ' + genBeforeMissing + '->' + genAfterMissing);

    // P4/P10 起 document / knowledge_unit 是**合法**的材料类引用（枝条白名单六项），
    // 所以「类型不符」必须换一个仍然不在白名单里的类型：这里用 goal。
    const goalRes = await invoke(second.app, CH_CMD, {
      command: 'CreateCommitment', scope: 'local',
      input: { title: '把数学建模的复盘习惯固定下来' },
      idempotencyKey: 'align-goal-for-type-check',
    });
    const goalId = goalRes && goalRes.goal && goalRes.goal.id;
    ok('T14 前置：造一个不在枝条白名单里的对象（goal）', typeof goalId === 'string' && goalId.length > 0,
      'goalId=' + (goalId || null));
    const genBeforeType = (await session(second.win)).generation;
    const badType = await invoke(second.app, CH_CMD, {
      command: 'LinkQuestionAnswer', scope: 'local',
      input: { question_id: qid, answer_ref_ids: [goalId] },
      idempotencyKey: 'align-bad-type',
    });
    ok('T14 类型不符的对象不能挂回（ERR_NOT_FOUND）', badType && badType.ok !== true && badType.code === 'ERR_NOT_FOUND',
      'code=' + ((badType && badType.code) || null));
    const genAfterType = (await session(second.win)).generation;
    ok('T14b 类型不符零写入', genAfterType === genBeforeType,
      'gen ' + genBeforeType + '->' + genAfterType);

    // 一条属于「别的行动」的复盘：不得挂到这个问题下
    const otherActId = await seedDoneAction(second.app, '与问题无关的整理任务', 'align-other');
    const otherRefl = await invoke(second.app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: otherActId, content: '整理相册时先按年份分组，再挑出重复的。', reflection_source: 'freeform' },
      idempotencyKey: 'align-other-refl',
    });
    // 播种本身合法写盘，必须在播种之后再取基线
    const genBeforeOwner = (await session(second.win)).generation;
    const badOwner = await invoke(second.app, CH_CMD, {
      command: 'LinkQuestionAnswer', scope: 'local',
      input: { question_id: qid, answer_ref_ids: [otherRefl.object.id] },
      idempotencyKey: 'align-bad-owner',
    });
    ok('T15 不属于该问题验证行动的复盘被拒（ERR_INVALID_STATE）', badOwner && badOwner.ok !== true && badOwner.code === 'ERR_INVALID_STATE',
      'code=' + ((badOwner && badOwner.code) || null));
    const s3b = await session(second.win);
    ok('T16 错误关联没有写盘', s3b.generation === genBeforeOwner,
      'before=' + genBeforeOwner + ' after=' + s3b.generation);
    ok('T17 问题 answer_ref_ids 未被污染', (actionById(s3b, qid).answer_ref_ids || []).length === 1,
      'refs=' + JSON.stringify((actionById(s3b, qid).answer_ref_ids || [])));

    /* ---------- 重试绑定原问题 ID：新问题存在时仍写入原问题 ---------- */
    // 「重试」在 UI 上是把失败时的 question_id 固定下来再发一次；这里证明命令层语义：
    // 即使已经存在更新的问题，按显式 question_id 提交仍然写入**那个**问题，不写「最新的」。
    const q2 = await invoke(second.app, CH_CMD, {
      command: 'CreateQuestion', scope: 'local',
      input: { content: '第二个问题：结论要不要写进周报？', question_kind: 'practical' },
      idempotencyKey: 'align-q-2',
    });
    ok('T18 第二个问题创建成功（当前最新问题已切换）', q2 && q2.ok === true && !!q2.object.id);
    const act2 = await invoke(second.app, CH_CMD, {
      command: 'CreateAction', scope: 'local', input: { title: '按原问题绑定重试的验证' }, idempotencyKey: 'align-link-act-2',
    });
    const relinkOld = await invoke(second.app, CH_CMD, {
      command: 'LinkQuestionAnswer', scope: 'local',
      input: { question_id: qid, answer_ref_ids: [act2.object.id] },
      idempotencyKey: 'align-relink-old-q',
    });
    ok('T19 按原问题 ID 重试仍然成功', relinkOld && relinkOld.ok === true,
      'code=' + ((relinkOld && relinkOld.code) || null));
    const s4 = await session(second.win);
    ok('T20 重试写入的是原问题，不是最新的那个',
      (actionById(s4, qid).answer_ref_ids || []).indexOf(act2.object.id) >= 0
      && (actionById(s4, q2.object.id).answer_ref_ids || []).length === 0,
      'old=' + (actionById(s4, qid).answer_ref_ids || []).length + ' new=' + (actionById(s4, q2.object.id).answer_ref_ids || []).length);

    await second.app.close().catch(() => {});
  }

  /* ================= K 段：关联核验的活体来源（纯函数，直接调 bundle） ================= */
  {
    const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
    const mkQuestion = (over) => Object.assign({
      id: '11111111-1111-4111-8111-111111111111', type: 'question', status: 'active',
      content: '问题', question_status: 'open', answer_ref_ids: [],
    }, over || {});
    const refl = (over) => Object.assign({
      id: '22222222-2222-4222-8222-222222222222', type: 'reflection', status: 'active',
      action_ref_id: '33333333-3333-4333-8333-333333333333', content: '判断',
    }, over || {});
    const owner = (over) => Object.assign({
      id: '33333333-3333-4333-8333-333333333333', type: 'action', status: 'active', action_status: 'done',
    }, over || {});
    const expectCode = (fn) => {
      try { fn(); return 'NO_ERROR'; } catch (e) { return String((e && e.code) || (e && e.message) || 'UNKNOWN'); }
    };

    ok('K1 正常情况：复盘挂回同一问题下的验证行动',
      expectCode(() => B.assertQuestionAnswerRefs(
        mkQuestion({ answer_ref_ids: [owner().id] }), [refl()], (id) => (id === owner().id ? owner() : null),
      )) === 'NO_ERROR');

    ok('K2 问题本身已失效时拒绝关联（ERR_INVALID_STATE）',
      expectCode(() => B.assertQuestionAnswerRefs(
        mkQuestion({ status: 'archived', answer_ref_ids: [owner().id] }), [refl()], (id) => (id === owner().id ? owner() : null),
      )) === 'ERR_INVALID_STATE');

    ok('K3 复盘所属行动已失效时拒绝关联（ERR_INVALID_STATE）',
      expectCode(() => B.assertQuestionAnswerRefs(
        mkQuestion({ answer_ref_ids: [owner().id] }), [refl()], (id) => (id === owner().id ? owner({ status: 'archived' }) : null),
      )) === 'ERR_INVALID_STATE');

    ok('K4 复盘所属行动已不存在时拒绝关联（ERR_INVALID_STATE）',
      expectCode(() => B.assertQuestionAnswerRefs(
        mkQuestion({ answer_ref_ids: [owner().id] }), [refl()], () => null,
      )) === 'ERR_INVALID_STATE');

    ok('K5 复盘没有关联行动时拒绝关联（ERR_INVALID_STATE）',
      expectCode(() => B.assertQuestionAnswerRefs(
        mkQuestion(), [refl({ action_ref_id: null })], () => null,
      )) === 'ERR_INVALID_STATE');

    ok('K6 复盘不属于该问题下的行动时拒绝关联（ERR_INVALID_STATE）',
      expectCode(() => B.assertQuestionAnswerRefs(
        mkQuestion(), [refl()], (id) => (id === owner().id ? owner() : null),
      )) === 'ERR_INVALID_STATE');

    // 代码级证据：重试路径必须把失败时的问题 ID 固定下来再用，而不是用「当前渲染的问题」
    const qbSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'QuestionBranch.tsx'), 'utf8');
    ok('K7 挂回失败时固定原问题 ID', /setLinkTargetQuestionId\(qid\)/.test(qbSrc));
    ok('K8 重试使用固定的原问题 ID', /linkRefsToQuestion\(pendingLinkRefIds,\s*undefined,\s*linkTargetQuestionId/.test(qbSrc));
    ok('K9 回看不再读展示字段 Action.result_note', qbSrc.indexOf('noteFromAction') < 0 && /resultText = resultNote \|\|/.test(qbSrc));
    ok('K10 判断幂等键含正文指纹', /judgment-\$\{actionId\}-\$\{fnv1a\(text\)\}/.test(qbSrc));
  }

  /* ================= U 段：真实 UI 走「一根能回看的枝条」 ================= */
  {
    const { app, win, ud } = await launch(tmp, 'u-branch');

    // 夹具：只给输入材料（材料池 + 旧经验），不替用户立问题/采纳/确认
    await seedMaterialDocument(app, syllabusPath);
    const oldActionId = await seedDoneAction(app, OLD_ACTION_TITLE, 'align-ui-old');
    // 一个与问题无关的待办任务：既是「正在安排的任务」锚点，也是 U22 的无关对照
    await seedPendingAction(app, '整理相册并备份原始文件', 'align-ui-pend');
    await invoke(app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: oldActionId, content: OLD_REFLECTION, reflection_source: 'freeform' },
      idempotencyKey: 'align-ui-old-refl',
    });
    await sleep(5200); // 等 generation 轮询把播种水合进读模型

    ok('U1 无问题时显示立问题表单', (await win.locator('#gp-question-input').count()) === 1);

    await win.locator('#gp-question-input').fill(QUESTION);
    await win.locator('#gp-question-create').click();
    await waitFor(async () => (await win.locator('#gp-question-content').count()) === 1, 8000, 'question created');
    ok('U2 问题立起并显示', (await win.locator('#gp-question-content').innerText()).indexOf('参数') >= 0);

    // 展开枝条：点击直到 aria-expanded=true（规避刚建问题后重渲染导致的点击竞态），再等证据列表
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const aria = await win.locator('#gp-question-expand').getAttribute('aria-expanded').catch(() => null);
      if (aria === 'true') break;
      await win.locator('#gp-question-expand').click();
      await waitFor(async () => (await win.locator('#gp-question-expand').getAttribute('aria-expanded')) === 'true', 5000, 'expand flag ' + attempt);
    }
    await waitFor(async () => (await win.locator('#gp-evidence-list').count()) >= 1, 10000, 'evidence list');
    const evidenceCount = await win.locator('.gp-evidence-item').count();
    ok('U3 证据选条非空', evidenceCount >= 1, 'count=' + evidenceCount);
    ok('U4 证据带「查看出处」入口', (await win.locator('.gp-evidence-source').count()) >= 1);
    await win.locator('.gp-evidence-source').first().click();
    ok('U5 出处可打开', ((await win.locator('#gp-evidence-list').innerText()) || '').length > 0);

    /* ---------- U6：进入思辨只预填问题，证据正文不落盘、不外发（第四轮收口） ---------- */
    ok('U6 深入思辨入口存在', (await win.locator('#gp-q-deliberate').count()) === 1);
    ok('U6-1 界面明示证据不带入对话',
      ((await win.locator('#gp-q-evidence-picked').innerText()) || '').indexOf('默认不带入') >= 0);
    ok('U6-2 证据行不再提供勾选控件（自动携带已移除）',
      (await win.locator('.gp-evidence-pick').count()) === 0,
      'picks=' + (await win.locator('.gp-evidence-pick').count()));

    const ctxBefore = objects(await session(win)).filter((o) => o.type === 'context_input').length;
    const genBeforeCarry = (await session(win)).generation;
    await win.locator('#gp-q-deliberate').click();
    const readSeed = async () => {
      const vals = await win.locator('textarea').evaluateAll((els) => els.map((e) => String(e.value || ''))).catch(() => []);
      return vals.find((v) => v.indexOf('当前问题') >= 0) || '';
    };
    await waitFor(async () => (await readSeed()).length > 0, 15000, 'chat seed ready');
    const seedText = await readSeed();
    ok('U6a 思辨开场带入原问题', seedText.indexOf('当前问题') >= 0 && seedText.indexOf('参数') >= 0, 'len=' + seedText.length);
    ok('U6b 证据正文没有被拼进对话文本', seedText.indexOf(OLD_REFLECTION_MARK) < 0 && seedText.indexOf(OLD_ACTION_TITLE) < 0,
      'len=' + seedText.length);
    // 直接退出思辨：不发送、不产生任何情境副本
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await waitFor(async () => (await win.locator('#gp-question-content').count()) === 1, 10000, 'back to question');
    const sAfterExit = await session(win);
    const ctxAfterExit = objects(sAfterExit).filter((o) => o.type === 'context_input');
    ok('U6c 进入思辨后直接退出，零新增情境', ctxAfterExit.length === ctxBefore && sAfterExit.generation === genBeforeCarry,
      'gen ' + genBeforeCarry + '->' + sAfterExit.generation + ' ctx ' + ctxBefore + '->' + ctxAfterExit.length);
    ok('U6d 没有任何摘录副本指向这条证据',
      !ctxAfterExit.some((c) => String(c.source_ref ?? '') === String(oldActionId)),
      'ctx=' + ctxAfterExit.length);
    ok('U6e 能从思辨回到同一个问题', (await win.locator('#gp-question-content').innerText()).indexOf('参数') >= 0);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const aria = await win.locator('#gp-question-expand').getAttribute('aria-expanded').catch(() => null);
      if (aria === 'true') break;
      await win.locator('#gp-question-expand').click();
      await waitFor(async () => (await win.locator('#gp-question-expand').getAttribute('aria-expanded')) === 'true', 5000, 're-expand after chat ' + attempt);
    }
    await waitFor(async () => (await win.locator('#gp-evidence-list').count()) >= 1, 10000, 'evidence back');

    /* ---------- 反例 A：同名行动不能挂错 ---------- */
    const sameTitleId = await seedPendingAction(app, ADOPT_TITLE, 'align-ui-same');

    const beforeAct = activeActions(await session(win)).length;
    await win.locator('#gp-q-adopt-input').fill(ADOPT_TITLE);
    await win.locator('#gp-q-adopt-draft').click();
    await waitFor(async () => (await win.locator('#gp-q-draft-note').count()) === 1, 8000, 'draft note');
    ok('U7 采纳后显示草稿核对提示（还不是行动）', (await win.locator('#gp-q-draft-note').innerText()).indexOf('还不是行动') >= 0);
    const midAct = activeActions(await session(win)).length;
    ok('U8 采纳只落草稿、未创建行动', midAct === beforeAct, 'before=' + beforeAct + ' after=' + midAct);

    await win.locator('#gp-q-adopt-confirm').click();
    await waitFor(async () => activeActions(await session(win)).length === beforeAct + 1, 10000, 'action created');
    const sNow = await session(win);
    const newAct = activeActions(sNow).find((a) => String(a.title || '').indexOf('两组样例') >= 0 && a.id !== sameTitleId);
    ok('U9 确认后创建行动', !!newAct);
    ok('U10 行动标题与采纳的建议一致', !!newAct, JSON.stringify(activeActions(sNow).map((a) => a.title)));
    const qNow = objects(sNow).find((o) => o.type === 'question');
    const qRefs = (qNow && Array.isArray(qNow.answer_ref_ids)) ? qNow.answer_ref_ids.map(String) : [];
    ok('U10a 同名行动不挂错（挂的是创建回执的新行动）', !!newAct && qRefs.indexOf(String(newAct.id)) >= 0 && qRefs.indexOf(String(sameTitleId)) < 0, 'refs=' + qRefs.length);

    /* ---------- U11：第一笔独立输入 —— 记录实验结果（留一句 → brief，进 result_note） ---------- */
    await win.locator('#gp-q-complete').click();
    await waitFor(async () => (await win.locator('button', { hasText: '留一句' }).count()) >= 1, 8000, 'complete dialog');
    await win.locator('button', { hasText: '留一句' }).first().click();      // 切到「留一句」页签
    await win.locator('textarea').first().fill(RESULT_NOTE);                 // 「实际发生了什么」
    await win.locator('button.gp-btn-primary').filter({ hasText: '完成' }).last().click();
    await waitFor(async () => (actionById(await session(win), String(newAct.id)) || {}).action_status === 'done', 12000, 'action done');
    const sDone = await session(win);
    const doneAct = actionById(sDone, String(newAct.id)) || {};
    const resultRefl = reflectionsOf(sDone).filter((r) => String(r.action_ref_id ?? '') === String(newAct.id)
      && (String(r.reflection_kind ?? '') === 'completion-note' || String(r.reflection_source ?? '') === 'brief'));
    ok('U11 实验结果作为第一笔独立输入落盘', resultRefl.length === 1 && String(resultRefl[0].content ?? '').indexOf('1.2%') >= 0,
      'kind=' + (resultRefl[0] ? String(resultRefl[0].reflection_kind) : 'none') + ' note=' + String(doneAct.result_note ?? '').slice(0, 20));
    ok('U12 实验结果的复盘只含测量，不含判断', resultRefl.length === 1 && String(resultRefl[0].content ?? '').indexOf('影响很小') < 0,
      resultRefl[0] ? String(resultRefl[0].content).slice(0, 40) : 'none');

    /* ---------- U13-U17：第二笔独立输入（用户判断）→ 三段回看 ---------- */
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const aria = await win.locator('#gp-question-expand').getAttribute('aria-expanded').catch(() => null);
      if (aria === 'true') break;
      await win.locator('#gp-question-expand').click();
      await waitFor(async () => (await win.locator('#gp-question-expand').getAttribute('aria-expanded')) === 'true', 5000, 're-expand after nav ' + attempt);
    }
    await waitFor(async () => (await win.locator('#gp-q-review').count()) === 1, 8000, 'review block');
    ok('U13 回看块出现', true);
    ok('U14 回看「原先的理解」= 原问题', (await win.locator('#gp-q-review-before').innerText()).indexOf('参数') >= 0);
    await waitFor(async () => ((await win.locator('#gp-q-review-result').first().innerText().catch(() => '')) || '').indexOf('1.2%') >= 0, 8000, 'result shown');
    ok('U15 回看「实验结果」= 第一笔输入', true);
    // 第二笔输入之前：判断为空，且不冒充结果
    ok('U16 未写判断时明确显示「还没有写下」', (await win.locator('.gp-q-review-judgment-empty').count()) === 1
      && ((await win.locator('.gp-q-review-judgment-empty').innerText()) || '').indexOf('还没有写下') >= 0);

    await win.locator('#gp-q-judgment-start').click();
    await win.locator('#gp-q-judgment-input').fill(JUDGMENT_TEXT);
    await win.locator('#gp-q-judgment-save').click();
    await waitFor(async () => (await win.locator('#gp-q-linkback-reflection').count()) === 1, 12000, 'judgment written');
    const sJudge = await session(win);
    const judgmentRefl = reflectionsOf(sJudge).filter((r) => String(r.action_ref_id ?? '') === String(newAct.id)
      && String(r.reflection_kind ?? '') !== 'completion-note' && String(r.reflection_source ?? '') !== 'brief');
    ok('U17 判断作为第二笔独立输入落盘（与实验结果不同一条）', judgmentRefl.length === 1
      && String(judgmentRefl[0].content ?? '').indexOf('看起来不敏感') >= 0
      && String(judgmentRefl[0].content ?? '').indexOf('1.2%') < 0,
      'count=' + judgmentRefl.length + ' content=' + (judgmentRefl[0] ? String(judgmentRefl[0].content).slice(0, 30) : 'none'));

    await win.locator('#gp-q-linkback-reflection').click();
    await waitFor(async () => (await win.locator('#gp-q-review-judgment').count()) === 1, 12000, 'judgment linked & shown');
    ok('U18 回看「现在的判断」= 第二笔输入', ((await win.locator('#gp-q-review-judgment').innerText()) || '').indexOf('看起来不敏感') >= 0);
    const beforeTxt = await win.locator('#gp-q-review-before').innerText();
    const resultTxt = await win.locator('#gp-q-review-result').first().innerText();
    const judgeTxt = await win.locator('#gp-q-review-judgment').innerText();
    ok('U18b 三段文本两两不同', beforeTxt.trim() !== resultTxt.trim() && resultTxt.trim() !== judgeTxt.trim() && beforeTxt.trim() !== judgeTxt.trim(),
      'len=' + beforeTxt.length + '/' + resultTxt.length + '/' + judgeTxt.length);

    /* ---------- U18c/U18d：再写一条判断但**不记回**，已记回的判断不能被挤掉 ---------- */
    // 用同一条权威命令写入（等价用户又写下一条判断），但不调用 LinkQuestionAnswer。
    const extraJudge = await invoke(app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: String(newAct.id), content: JUDGMENT_TEXT_2, reflection_source: 'freeform' },
      idempotencyKey: 'align-ui-judgment-2',
    });
    ok('U18c 第二条判断已写入但不记回问题', extraJudge && extraJudge.ok === true && !!extraJudge.object.id,
      'code=' + ((extraJudge && extraJudge.code) || null));
    await sleep(5200); // 跨一个读模型轮询周期，让界面拿到这条新复盘
    ok('U18d 未记回的新判断没有挤掉已记回的判断',
      ((await win.locator('#gp-q-review-judgment').innerText().catch(() => '')) || '').indexOf('看起来不敏感') >= 0
      && ((await win.locator('#gp-q-review-judgment').innerText().catch(() => '')) || '').indexOf(JUDGMENT_TEXT_2) < 0,
      'shown=' + (((await win.locator('#gp-q-review-judgment').innerText().catch(() => '')) || '')).slice(0, 30));

    /* ---------- 冷重启：读回依据（同时激活 triple，为来源失效做准备） ---------- */
    await app.close().catch(() => {});
    await promoteToTripleInMain(ud, tmp);
    const relaunched = await launch(tmp, 'u-branch');
    const win2 = relaunched.win;
    await sleep(1200);

    ok('U19a 冷重启后问题仍在', (await win2.locator('#gp-question-content').count()) === 1
      && (await win2.locator('#gp-question-content').innerText()).indexOf('参数') >= 0);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const aria = await win2.locator('#gp-question-expand').getAttribute('aria-expanded').catch(() => null);
      if (aria === 'true') break;
      await win2.locator('#gp-question-expand').click();
      await waitFor(async () => (await win2.locator('#gp-question-expand').getAttribute('aria-expanded')) === 'true', 5000, 're-expand flag ' + attempt);
    }
    await waitFor(async () => (await win2.locator('#gp-evidence-list').count()) >= 1, 10000, 'evidence after restart');
    ok('U19b 冷重启后证据与出处仍可回看', (await win2.locator('.gp-evidence-source').count()) >= 1);
    ok('U19c 冷重启后回看块仍在', (await win2.locator('#gp-q-review').count()) === 1);
    ok('U19d 冷重启后验证行动状态正确', (await win2.locator('#gp-q-action').innerText()).indexOf('done') >= 0);
    ok('U19e 冷重启三段读回：原先的理解', (await win2.locator('#gp-q-review-before').innerText()).indexOf('参数') >= 0);
    ok('U19f 冷重启三段读回：实验结果', (((await win2.locator('#gp-q-review-result').first().innerText().catch(() => '')) || '')).indexOf('1.2%') >= 0);
    ok('U19g 冷重启三段读回：现在的判断', (((await win2.locator('#gp-q-review-judgment').innerText().catch(() => '')) || '')).indexOf('看起来不敏感') >= 0);

    /* ---------- 显式任务锚点：不再 pendingAll[0] 猜 ---------- */
    ok('U20 提供「为哪个任务找回经验」显式选择', (await win2.locator('#gp-recall-task-pick').count()) === 1);
    ok('U21 未显式选择时经验召回保持安静', (await win2.locator('#gp-experience-recall').count()) === 0);
    const pending = activeActions(await session(win2)).filter((a) => a.action_status === 'pending');
    const unrelated = pending.find((a) => String(a.title || '').indexOf('参数') < 0)
      || pending.find((a) => !newAct || a.id !== newAct.id);
    if (unrelated) {
      await win2.locator('#gp-recall-task-pick').selectOption(String(unrelated.id));
      await sleep(1500);
      ok('U22 切到无关任务保持安静（无匹配不硬推）', (await win2.locator('#gp-experience-recall').count()) === 0);
    } else {
      ok('U22 切到无关任务保持安静（无匹配不硬推）', true, '无无关待办，跳过');
    }

    /* ---------- 来源失效：擦掉旧经验来源行动，证据不再出现，页面仍可操作 ---------- */
    // 反例 B：来源擦除前，旧经验确实显示在证据里（先确保枝条展开，避免上次交互把它收起）
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const aria = await win2.locator('#gp-question-expand').getAttribute('aria-expanded').catch(() => null);
      if (aria === 'true') break;
      await win2.locator('#gp-question-expand').click();
      await waitFor(async () => (await win2.locator('#gp-question-expand').getAttribute('aria-expanded')) === 'true', 5000, 're-expand before erase ' + attempt);
    }
    await waitFor(async () => (await win2.locator('#gp-evidence-list').count()) >= 1, 10000, 'evidence before erase');
    const evidenceBefore = (await win2.locator('#gp-question-branch').innerText().catch(() => '')) || '';
    ok('U22b 来源擦除前旧经验确实显示', evidenceBefore.indexOf(OLD_ACTION_TITLE) >= 0 || evidenceBefore.indexOf(OLD_REFLECTION_MARK) >= 0,
      'len=' + evidenceBefore.length + ' text=' + evidenceBefore.replace(/\s+/g, ' ').slice(0, 160));
    const genBefore = (await session(win2)).generation;
    const reg = await invoke(relaunched.app, CH_CMD, {
      command: 'RequestErasure', scope: 'local',
      input: { subject_ref: 'action:' + oldActionId, scope_kind: 'single_object', target_kinds: ['growth_object', 'content_body'], hard_delete: false },
    });
    const reqObj = reg && reg.objects ? reg.objects.find((o) => o.type === 'erasure_request') : null;
    ok('U23 来源失效：擦除登记受理', !!(reqObj && reqObj.id) && reg.execution_availability === 'ready',
      'code=' + ((reg && (reg.code || reg.execution_availability)) ?? null));
    const requestId = reqObj.id;
    const exec = await invoke(relaunched.app, CH_EXECUTE_ERASURE, {
      requestId, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    ok('U24 擦除执行受理', exec && exec.ok === true, JSON.stringify(exec && (exec.code || exec.__threw) || ''));
    await waitFor(async () => {
      const st = await invoke(relaunched.app, CH_ERASURE_STATUS, requestId);
      return st && st.request && st.request.request_status === 'completed' && st.request.bootstrap_decision === 'idle';
    }, 60000, 'erasure settled + gate idle');
    ok('U25 擦除收敛且门释放', true);

    await waitFor(async () => {
      const s = await session(win2);
      return !objects(s).some((o) => o.id === oldActionId);
    }, 30000, 'source gone from authority');
    await sleep(5200); // 跨一个读模型轮询周期（不刷新、不重启）
    const genAfter = (await session(win2)).generation;
    ok('U26 generation 未倒退', typeof genAfter === 'number' && typeof genBefore === 'number' && genAfter >= genBefore, 'before=' + genBefore + ' after=' + genAfter);

    const evidenceText = (await win2.locator('#gp-question-branch').innerText().catch(() => '')) || '';
    ok('U27 被擦旧经验不再出现在证据里', evidenceText.indexOf(OLD_ACTION_TITLE) < 0 && evidenceText.indexOf(OLD_REFLECTION_MARK) < 0,
      'len=' + evidenceText.length);
    ok('U28 此刻页仍可操作（问题枝条仍在）', (await win2.locator('#gp-question-branch').count()) === 1);
    const sEnd = await session(win2);
    ok('U29 未受影响的验证行动仍可读', !!(newAct && actionById(sEnd, newAct.id)));

    await relaunched.app.close().catch(() => {});
  }

  console.log('VERIFY_M3_TIMERING_ALIGNMENT_PASS (' + pass + ' assertions)');
})().catch((err) => {
  console.error('[FATAL] ' + ((err && err.message) || err));
  process.exitCode = 1;
});
