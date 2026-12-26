'use strict';
/**
 * W2「时之环回流」真机端到端（Electron + 隔离 profile，零仓库写入）。
 *
 * 覆盖开工卡四验收场景：
 *   1 完成与回看：工作台确认一条行动 → 此刻完成（留一句说明）→ 成长页写一句判断
 *     → 回工作台能辨认「实际结果 / 个人判断」两段内容，出处指向该行动。
 *   2 重启后再次使用：冷重启后工作台下一次相关需求带回这条经验；
 *     点「参考这条」前后正式行动数不变。
 *   3 旧记录和同名对照：手动选择已有行动回看；同名行动按实际 ID 区分；
 *     直接完成的行动只显示已有事实（不编造结果/判断）。
 *   4 来源失效：擦除来源行动并等维护收敛后，同窗口对应经验消失，另一条仍可读。
 *
 * 隔离：独立 tmp userData / file 存储模式，不触生产库、不迁移真实数据。
 * 运行：node scripts/verify-w2-backflow-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');

const CH_CMD = 'gp:data:command';
const CH_ERASURE_REQUESTS = 'gp:data:erasure-requests';
const CH_ERASURE_STATUS = 'gp:data:erasure-status';
const CH_EXECUTE_ERASURE = 'gp:data:execute-erasure';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

/** 在主进程内驱动已注册 handler（与 timering E2E 同一入口；filePath 供导入类通道使用）。 */
async function invoke(app, channel, arg, filePath, canceled) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    const prev = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => (opts.canceled
      ? { canceled: true, filePaths: [] }
      : { canceled: false, filePaths: [opts.filePath] });
    try {
      const handler = ipcMain._invokeHandlers.get(opts.channel);
      if (!handler) return { __missing: opts.channel };
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.stack) || e).slice(0, 400) };
    } finally {
      dialog.showOpenDialog = prev;
    }
  }, { channel, arg: arg === undefined ? null : arg, filePath: filePath || null, canceled: !!canceled });
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时: ' + label);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch(tmp, name) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    executablePath: require('electron'),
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
const reflectionsOf = (s) => objects(s).filter((o) => o.type === 'reflection');
const actionById = (s, id) => objects(s).find((o) => o.type === 'action' && o.id === id) || null;

/** IPC 播种：普通行动（可选直接完成 + 补一条复盘）。 */
async function seedAction(app, title, key, opts) {
  const created = await invoke(app, CH_CMD, {
    command: 'CreateAction', scope: 'local',
    input: { title }, idempotencyKey: key + '-create',
  });
  if (!created || created.ok !== true) throw new Error('CreateAction 失败: ' + JSON.stringify(created).slice(0, 200));
  const actionId = created.object.id;
  if (opts && opts.done) {
    const done = await invoke(app, CH_CMD, {
      command: 'CompleteAction', scope: 'local',
      input: { completion_mode: 'direct', action_id: actionId },
      idempotencyKey: key + '-done',
    });
    if (!done || done.ok !== true) throw new Error('CompleteAction 失败: ' + JSON.stringify(done).slice(0, 200));
  }
  if (opts && opts.reflection) {
    const refl = await invoke(app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: actionId, content: opts.reflection, reflection_source: 'freeform' },
      idempotencyKey: key + '-refl',
    });
    if (!refl || refl.ok !== true) throw new Error('AddReflection 失败: ' + JSON.stringify(refl).slice(0, 200));
  }
  return actionId;
}

/** D2 迁移 + D3a 激活（冷重启读回与擦除的前提），与 M4/D3b E2E 同一真实入口。 */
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

/** 找到包含指定标题的行动行里的「标记完成」勾选钮。 */
function completeBtnFor(win, title) {
  return win.locator('div')
    .filter({ hasText: title })
    .filter({ has: win.locator('button[aria-label="标记完成"]') })
    .last()
    .locator('button[aria-label="标记完成"]');
}

/* V8 此刻默认只呈现当前焦点；完成操作在「今日安排」内，先真实展开再定位。 */
async function revealNowDetails(win) {
  const details = win.locator('details.gp-now-details').first();
  if (await details.count() && !(await details.evaluate((node) => node.open))) {
    await win.locator('[data-testid="gp-now-primary-action"]').click();
  }
}

/* 工作台是工作空间的二级对象，不再是独立一级导航。 */
async function openWorkbench(win) {
  await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
  await win.locator('.gp-sidebar-children [data-page="workbench"]').first().click();
}

const SYLLABUS = [
  '# 数学建模课程大纲', '',
  '## 课程安排', '',
  '第 1 讲：数学建模流程与问题定义',
  '第 2 讲：变量关系、模型假设与检验', '',
  '## 本周作业', '',
  '作业一：完成一次完整的数学建模时间规划练习，截止 2026-12-20。',
  '作业二：完成数学建模作业二的模型检验与灵敏度分析，截止 2026-12-22。', '',
  '要求：先画变量关系图，把模型假设写清楚，再开始检验模型。', '',
].join('\n');

const ACTION_A_TITLE = '完成一次完整的数学建模时间规划练习';
const ACTION_B_TITLE = '完成数学建模作业二的模型检验与灵敏度分析';
/** 行动 A 的复盘：给「旧记录回看 / 另一条经验仍可读」提供真实事实源。 */
const REFLECTION_A = '这次数学建模练习让我确认：先画变量关系图、把模型假设写清楚，再开始检验模型，会比直接上手更快，也不容易漏掉关键变量。';
/** 工作台创建的行动 C 的完成说明与判断（brief → completion-note + 补写 full-reflection）。 */
const ACTION_C_TITLE = '完成一次灵敏度分析练习';
const RESULT_C = '把灵敏度分析练习做完了，整理出三个关键因子的清单。';
const JUDGMENT_C = '这次灵敏度分析练习让我确认：先固定其他变量、每次只动一个因子，归因才可靠。';
/** 同名对照对：E（已完成+复盘）与 F（待完成）同名不同 ID。 */
const SAME_TITLE = '整理复盘素材';
const REFLECTION_E = '先把素材按来源分组，再逐条核对出处。';
/** 来源失效对照组 D：与建模任务无关的经验，擦除后同窗口消失。 */
const ACTION_D_TITLE = '整理相册并备份原始文件';
const REFLECTION_D = '归档前先备份原始文件，目录命名统一带上日期，之后回溯会省很多时间。';

async function main() {
  console.log('\n── W2 时之环回流真机端到端（工作台→此刻完成→成长复盘→回看→经验召回→来源失效）──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-w2-backflow-e2e-'));
  let app = null;
  try {
    const syllabusFile = path.join(tmp, 'syllabus.md');
    fs.writeFileSync(syllabusFile, SYLLABUS, 'utf8');
    const u = await launch(tmp, 'ud-w2');
    app = u.app;
    const win = u.win;
    const sess = () => session(win);
    win.on('pageerror', (e) => console.log('[pageerror]', String(e && e.message || e).slice(0, 200)));

    /* ══ ① 大纲 → 候选 → 确认两条行动（真实 UI 链，播种知识 + 行动 A/B）══ */
    await win.click('#gp-sidebar-syllabus');
    await win.waitForSelector('#gp-syllabus-panel', { timeout: 10000 });
    // S3 起课程大纲走 renderer 侧全格式解码（docx/pdf/xlsx…），不再 mock 主进程 dialog：
    // 直接把文件交给隐藏 input，等价于用户在选择器里选中这份大纲。
    await win.locator('#gp-syllabus-file').setInputFiles(syllabusFile);
    await win.waitForFunction(() => document.querySelectorAll('[data-candidate-id]').length === 2, null, { timeout: 15000 });
    await win.click('#gp-syllabus-persist');
    await win.waitForFunction(() => /已保存来源/.test(document.getElementById('gp-syllabus-status')?.textContent || ''), null, { timeout: 10000 });
    const actBeforeConfirm = activeActions(await sess()).length;
    for (let i = 0; i < 2; i += 1) {
      await win.waitForFunction(() => document.querySelector('button[data-confirm-id]:not([disabled])') !== null, null, { timeout: 10000 });
      const btn = await win.$('button[data-confirm-id]:not([disabled])');
      await btn.click();
      await win.waitForFunction(() => /已确认/.test(document.getElementById('gp-syllabus-status')?.textContent || ''), null, { timeout: 10000 });
    }
    const acts = activeActions(await sess());
    ok('W1 大纲链确认两条候选 → 恰新增两条行动', acts.length === actBeforeConfirm + 2, 'before=' + actBeforeConfirm + ' after=' + acts.length);
    const actionA = acts.find((o) => (o.title || '').includes('时间规划练习'));
    ok('W2 行动 A（时间规划练习）已入库待办', !!actionA && actionA.action_status === 'pending');
    await win.locator('button[aria-label="关闭安排表"]').click();
    await win.waitForTimeout(400);

    /* ══ ①b 播种知识单元（W1 同构，IPC 导入独立笔记）：工作台装配需要 ≥1 条知识单元作锚点 ══ */
    const notesFile = path.join(tmp, 'w2-notes.md');
    fs.writeFileSync(notesFile, [
      '# 数学建模灵敏度分析笔记', '',
      '## 灵敏度分析', '',
      '要求：数学建模的灵敏度分析要先固定其他变量，每次只调整一个因子。',
      '方法：对每个关键因子做扰动，记录结果变化并按影响排序。',
      '步骤：先跑通基线模型，再逐个因子做扰动，最后汇总灵敏度排序。',
      '注意：灵敏度分析前必须确认基线模型已经通过检验。',
      '原则：灵敏度排序要回看变量关系图，防止漏掉耦合因子。', '',
      '## 时间规划', '',
      '要求：数学建模时间规划要把建模、求解、写作三段分开排期。',
      '方法：按三天节奏排：第一天建模，第二天求解，第三天写作与检验。',
      '步骤：先列任务清单，再逐项估时，最后留出半天缓冲。',
      '注意：时间规划要包含数据清洗与格式检查的时间。',
      '原则：每轮迭代后更新剩余任务的排期。', '',
      '## 论文写作', '',
      '要求：数学建模论文必须完整回答赛题的每一个小问。',
      '方法：按摘要、假设、建模、求解、检验、反思六段组织。',
      '步骤：先写求解与结果，再补摘要，最后统一符号。',
      '注意：图表必须有编号与出处说明。',
      '原则：交稿前用评委视角逐问核对。', '',
    ].join('\n'), 'utf8');
    const kPrev = await invoke(app, 'gp:data:syllabus-preview', null, notesFile, false);
    if (!kPrev || kPrev.ok !== true || !kPrev.previewId) throw new Error('syllabus-preview 失败: ' + JSON.stringify(kPrev).slice(0, 200));
    const kPersist = await invoke(app, 'gp:data:syllabus-persist', { previewId: kPrev.previewId, sourceDigest: kPrev.sourceDigest });
    if (!kPersist || kPersist.ok !== true) throw new Error('syllabus-persist 失败: ' + JSON.stringify(kPersist).slice(0, 200));
    const seedDoc = objects(await sess()).filter((o) => o.type === 'document')
      .find((d) => (d.title || '').includes('灵敏度分析笔记'))
      || objects(await sess()).filter((o) => o.type === 'document').pop();
    if (!seedDoc) throw new Error('笔记来源文档未落库');
    const kPreview = await invoke(app, 'gp:data:knowledge-preview', { document_id: seedDoc.id });
    if (!kPreview || kPreview.ok !== true || !(kPreview.points || []).length) {
      throw new Error('knowledge-preview 失败: ' + JSON.stringify(kPreview).slice(0, 200));
    }
    const relevantPoints = kPreview.points.filter((p) => /数学建模/.test(p.content || ''));
    const kPoints = (relevantPoints.length >= 3 ? relevantPoints : kPreview.points).slice(0, 3);
    for (let i = 0; i < kPoints.length; i += 1) {
      const p = kPoints[i];
      const propose = await invoke(app, CH_CMD, {
        command: 'ProposeKnowledgeUnit', scope: 'local',
        input: {
          source_document_id: seedDoc.id, source_digest: kPreview.source_digest, content: p.content,
          knowledge_kind: p.kind, line_number: p.lineNumber ?? 0, paragraph_index: p.paragraphIndex ?? null,
          char_position: p.charPosition ?? 0, excerpt: p.excerpt ?? '',
        },
        idempotencyKey: `w2-ku-propose-${i}`,
      });
      if (!propose || propose.ok !== true) throw new Error(`ProposeKnowledgeUnit#${i} 失败: ` + JSON.stringify(propose).slice(0, 200));
      const proposalId = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
      const confirm = await invoke(app, CH_CMD, {
        command: 'ConfirmKnowledgeUnit', scope: 'local',
        input: { proposal_id: proposalId }, idempotencyKey: `w2-ku-confirm-${i}`,
      });
      if (!confirm || confirm.ok !== true) throw new Error(`ConfirmKnowledgeUnit#${i} 失败: ` + JSON.stringify(confirm).slice(0, 200));
    }
    const kuCount = objects(await sess()).filter((o) => o.type === 'knowledge_unit' && o.status === 'active').length;
    ok('W0 知识单元播种 ≥1（工作台锚点可用）', kuCount >= 1, 'units=' + kuCount);

    /* ══ ② 行动 A：直接完成 + 本周复盘（旧记录事实源）══ */
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await revealNowDetails(win);
    const cbA = completeBtnFor(win, ACTION_A_TITLE);
    await cbA.waitFor({ state: 'visible', timeout: 15000 });
    await cbA.click();
    await win.waitForTimeout(400);
    await win.locator('button.gp-btn-primary').filter({ hasText: '直接完成' }).last().click();
    await waitFor(async () => {
      const s = await sess();
      const a = actionById(s, actionA.id);
      return a && a.action_status === 'done';
    }, 15000, '行动 A 完成');
    await win.locator('.gp-nav-item', { hasText: '成长' }).first().click();
    const reviewBtn = win.locator('button', { hasText: '本周复盘' }).first();
    await reviewBtn.waitFor({ state: 'visible', timeout: 15000 });
    await reviewBtn.click();
    await win.locator('button', { hasText: '自己写复盘' }).first().click();
    const chipA = win.locator('button[aria-pressed]', { hasText: '时间规划练习' }).first();
    await chipA.waitFor({ state: 'visible', timeout: 15000 });
    await chipA.click();
    await win.locator('textarea').first().fill(REFLECTION_A);
    await win.locator('button', { hasText: '保存复盘' }).first().click();
    await waitFor(async () => !(await win.locator('button', { hasText: '保存复盘' }).first().isVisible().catch(() => false)),
      15000, '行动 A 复盘弹窗关闭');
    ok('W3 行动 A 已完成且复盘指向 A（direct 完成 + 独立判断）',
      reflectionsOf(await sess()).some((r) => r.action_ref_id === actionA.id && r.content === REFLECTION_A));

    /* ══ ③ 验收场景 1 前半：工作台确认一条行动 C（真实完整 UI 链）══ */
    await openWorkbench(win);
    const requestBox = win.locator('textarea').first();
    await requestBox.waitFor({ state: 'visible', timeout: 10000 });
    await requestBox.fill('我要准备数学建模比赛，先做一次灵敏度分析练习');
    // 工作台经验召回入口（W2 新增）：有相关经验（A 的复盘）时应出现
    const wbRecall = win.locator('#gp-experience-recall').first();
    await wbRecall.waitFor({ state: 'visible', timeout: 20000 });
    ok('W4 工作台需求预览带出经验召回（复用此刻召回）', await wbRecall.isVisible());
    await win.locator('button', { hasText: '找相关资料' }).first().click();
    const recSection = win.locator('section', { hasText: '这次用哪些资料？' }).first();
    await recSection.waitFor({ state: 'visible', timeout: 20000 });
    // 勾选全部推荐项（保证 ≥1 条知识材料；能力/文档勾选不影响知识集判定）
    const checkboxCount = await recSection.locator('input[type="checkbox"]').count();
    for (let i = 0; i < checkboxCount; i += 1) {
      const box = recSection.locator('input[type="checkbox"]').nth(i);
      await box.check().catch(() => {});
    }
    ok('W5 推荐区出现可勾选材料/能力', checkboxCount > 0, 'checkboxes=' + checkboxCount);
    const checkedStates = await win.evaluate(() =>
      Array.from(document.querySelectorAll('input[type="checkbox"]')).map((b) => b.checked));
    ok('W5b 材料勾选生效（至少一条知识材料被选中）', checkedStates.some(Boolean), JSON.stringify(checkedStates));
    await win.locator('button', { hasText: '查看发送内容' }).first().click();
    try {
      await win.locator('button', { hasText: '确认发送内容' }).first().waitFor({ state: 'visible', timeout: 20000 });
    } catch (e) {
      const dump = await win.evaluate(() => (document.body.textContent || '').slice(-700));
      console.error('[W6 FAIL DUMP]', dump);
      throw e;
    }
    await win.locator('button', { hasText: '确认发送内容' }).first().click();
    const authLabel = win.locator('label', { hasText: '我已看清上述模型与发送范围，授权本次云端发送' }).first();
    await authLabel.waitFor({ state: 'visible', timeout: 20000 });
    await authLabel.locator('input[type="checkbox"]').check();
    await win.locator('button', { hasText: '授权并启动运行' }).first().click();
    // 运行完成后出现行动草稿（确定性双；失败也会落入手动草稿路径）
    const draftSection = win.locator('section', { hasText: '编辑草稿' }).first();
    await draftSection.waitFor({ state: 'visible', timeout: 90000 });
    const titleInput = win.locator('label', { hasText: '行动标题' }).first().locator('input');
    await titleInput.fill(ACTION_C_TITLE);
    await win.locator('button', { hasText: '创建行动' }).first().click();
    await win.locator('section', { hasText: '行动已创建' }).first().waitFor({ state: 'visible', timeout: 20000 });
    const sC = await sess();
    const actionC = activeActions(sC).find((o) => (o.title || '') === ACTION_C_TITLE);
    ok('W6 工作台确认创建的行动 C 已入权威库（待办）', !!actionC && actionC.action_status === 'pending', actionC && actionC.id);
    // 回看面板已在工作台常驻
    const backflowPanel = win.locator('[data-test-id="gp-backflow-panel"]').first();
    ok('W7 工作台常驻「回看上一次」面板', (await backflowPanel.count()) > 0);

    /* ══ ④ 验收场景 1 后半：此刻完成（留一句）→ 成长页判断 → 回看两段内容 ══ */
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await revealNowDetails(win);
    const cbC = completeBtnFor(win, ACTION_C_TITLE);
    await cbC.waitFor({ state: 'visible', timeout: 15000 });
    await cbC.click();
    await win.waitForTimeout(400);
    await win.locator('[aria-label="完成方式"] button', { hasText: '留一句' }).first().click();
    await win.locator('textarea[placeholder^="比如"]').first().fill(RESULT_C);
    await win.locator('button.gp-btn-primary').filter({ hasText: '完成' }).last().click();
    await waitFor(async () => {
      const s = await sess();
      const a = actionById(s, actionC.id);
      return a && a.action_status === 'done' && a.completion_mode === 'brief';
    }, 15000, '行动 C 以 brief 完成');
    ok('W8 行动 C 完成方式=brief（完成说明进入 completion-note）',
      reflectionsOf(await sess()).some((r) => r.action_ref_id === actionC.id && r.content === RESULT_C));
    await win.locator('.gp-nav-item', { hasText: '成长' }).first().click();
    const reviewBtn2 = win.locator('button', { hasText: '本周复盘' }).first();
    await reviewBtn2.waitFor({ state: 'visible', timeout: 15000 });
    await reviewBtn2.click();
    await win.locator('button', { hasText: '自己写复盘' }).first().click();
    const chipC = win.locator('button[aria-pressed]', { hasText: '灵敏度分析练习' }).first();
    await chipC.waitFor({ state: 'visible', timeout: 15000 });
    await chipC.click();
    await win.locator('textarea').first().fill(JUDGMENT_C);
    await win.locator('button', { hasText: '保存复盘' }).first().click();
    await waitFor(async () => !(await win.locator('button', { hasText: '保存复盘' }).first().isVisible().catch(() => false)),
      15000, '行动 C 复盘弹窗关闭');
    ok('W9 行动 C 的一句判断已落权威存储（full-reflection）',
      reflectionsOf(await sess()).some((r) => r.action_ref_id === actionC.id && r.content === JUDGMENT_C));

    // 回工作台：手动选中 C（组件按 ID 读回），两段内容可辨、出处指向 C
    await openWorkbench(win);
    const sel1 = win.locator('[data-test-id="gp-backflow-select"]').first();
    await sel1.waitFor({ state: 'visible', timeout: 15000 });
    await sel1.selectOption({ label: (await sel1.locator('option', { hasText: '灵敏度分析练习' }).first().textContent()) });
    const review1 = win.locator('[data-test-id="gp-backflow-review"]').first();
    await review1.waitFor({ state: 'visible', timeout: 10000 });
    const resultText = await win.locator('[data-test-id="gp-backflow-result"]').first().textContent();
    const judgmentText = await win.locator('[data-test-id="gp-backflow-judgment"]').first().textContent();
    ok('W10 回看可辨「实际结果」段（完成说明原文）', !!resultText && resultText.includes('三个关键因子'), resultText);
    ok('W11 回看可辨「个人判断」段（复盘原文）', !!judgmentText && judgmentText.includes('先固定其他变量'), judgmentText);
    const panelText1 = await win.locator('[data-test-id="gp-backflow-panel"]').first().textContent();
    ok('W12 完成方式标注为「完成时留了说明」', !!panelText1 && panelText1.includes('完成时留了说明'), panelText1 && panelText1.slice(0, 200));
    await win.locator('button', { hasText: '点回原行动' }).first().click();
    const sourceText = await win.locator('[data-test-id="gp-backflow-source"]').first().textContent();
    ok('W13 出处面板指向行动 C 的完整 ID', !!sourceText && sourceText.includes(actionC.id), sourceText && sourceText.slice(0, 120));

    /* ══ ⑤ 验收场景 2：冷重启后再次使用（经验带回 + 参考不改行动数）══ */
    await app.close(); app = null;
    await promoteToTripleInMain(u.ud, tmp);
    const u2 = await launch(tmp, 'ud-w2');
    app = u2.app;
    const win2 = u2.win;
    const sess2 = () => session(win2);
    const s5 = await sess2();
    ok('W14 冷重启后行动 C 与两段记录仍在（出处一致）',
      actionById(s5, actionC.id) && actionById(s5, actionC.id).action_status === 'done'
      && reflectionsOf(s5).some((r) => r.action_ref_id === actionC.id && r.content === JUDGMENT_C)
      && reflectionsOf(s5).some((r) => r.action_ref_id === actionC.id && r.content === RESULT_C));
    await openWorkbench(win2);
    const sel2 = win2.locator('[data-test-id="gp-backflow-select"]').first();
    await sel2.waitFor({ state: 'visible', timeout: 15000 });
    await sel2.selectOption({ label: (await sel2.locator('option', { hasText: '灵敏度分析练习' }).first().textContent()) });
    await win2.locator('[data-test-id="gp-backflow-review"]').first().waitFor({ state: 'visible', timeout: 10000 });
    const judgmentAfter = await win2.locator('[data-test-id="gp-backflow-judgment"]').first().textContent();
    ok('W15 冷重启后回看仍能读出判断（文件权威层读回）', !!judgmentAfter && judgmentAfter.includes('先固定其他变量'), judgmentAfter);
    // 下一次相关需求 → 经验召回带回 C 的经验
    const req2 = win2.locator('textarea').first();
    await req2.waitFor({ state: 'visible', timeout: 10000 });
    await req2.fill('我想再做一次灵敏度分析练习');
    const recall2 = win2.locator('#gp-experience-recall').first();
    await recall2.waitFor({ state: 'visible', timeout: 20000 });
    const recall2Text = await recall2.textContent();
    ok('W16 下一次相关需求带回行动 C 的经验（出处正确）',
      /灵敏度分析练习/.test(recall2Text || '') && /为什么现在出现/.test(recall2Text || ''), recall2Text && recall2Text.slice(0, 120));
    const actsBeforeRef = activeActions(await sess2()).length;
    await win2.click('#gp-experience-reference');
    await win2.waitForTimeout(400);
    ok('W17 点「参考这条」前后正式行动数不变', activeActions(await sess2()).length === actsBeforeRef);

    /* ══ ⑥ 验收场景 3：旧记录手动回看 + 同名按 ID 区分 + direct 只显示已有事实 ══ */
    const actionEId = await seedAction(app, SAME_TITLE, 'w2-seed-e', { done: true, reflection: REFLECTION_E });
    const actionFId = await seedAction(app, SAME_TITLE, 'w2-seed-f', {});
    ok('W18 同名对照对已播种（E 完成+复盘 / F 待办）', !!actionEId && !!actionFId && actionEId !== actionFId);
    await win2.waitForTimeout(5200); // 等 generation 轮询把 E/F 带进 renderer 读模型
    const sel3 = win2.locator('[data-test-id="gp-backflow-select"]').first();
    const sameOptions = sel3.locator('option', { hasText: SAME_TITLE });
    ok('W19 同名行动在回看选择器中出现两次', (await sameOptions.count()) === 2);
    const labels = [await sameOptions.nth(0).textContent(), await sameOptions.nth(1).textContent()];
    ok('W19b 两条同名选项标签不同（按 ID 后缀区分）', labels[0] !== labels[1], `${labels[0]} | ${labels[1]}`);
    let eJudged = false;
    let fPending = false;
    for (const lb of labels) {
      await sel3.selectOption({ label: lb });
      await win2.waitForTimeout(300);
      const pv = await win2.locator('[data-test-id="gp-backflow-panel"]').first().textContent();
      const jd = await win2.locator('[data-test-id="gp-backflow-judgment"]').first().textContent();
      if (/按来源分组/.test(jd || '')) eJudged = true;
      if (/待完成/.test(pv || '') && /尚未记录判断/.test(pv || '')) fPending = true;
    }
    ok('W20 手动选中已完成同名行动能回看其判断', eJudged);
    ok('W21 待完成同名行动只显示已有事实（无编造内容）', fPending);
    // 直接完成的行动 A：只显示已有事实（无完成说明，有判断）
    const labelA = await sel3.locator('option', { hasText: '时间规划练习' }).first().textContent();
    await sel3.selectOption({ label: labelA });
    await win2.waitForTimeout(300);
    const resultA = await win2.locator('[data-test-id="gp-backflow-result"]').first().textContent();
    const judgmentA = await win2.locator('[data-test-id="gp-backflow-judgment"]').first().textContent();
    ok('W22 直接完成的行动 A 只显示已有事实（无完成说明、判断为原复盘）',
      /直接完成，没有单独写下完成说明。/.test(resultA || '') && /先画变量关系图/.test(judgmentA || ''), `${resultA} | ${judgmentA}`);

    /* ══ ⑦ 验收场景 4：来源失效（擦除 D → 同窗口经验消失，另一条仍可读）══ */
    const actionDId = await seedAction(app, ACTION_D_TITLE, 'w2-seed-d', { done: true, reflection: REFLECTION_D });
    ok('W23 对照组 D（普通行动+复盘）已播种', !!actionDId);
    await win2.waitForTimeout(5200);
    await req2.fill('我要归档备份原始数据文件');
    const recallD = win2.locator('#gp-experience-recall').first();
    await recallD.waitFor({ state: 'visible', timeout: 20000 });
    ok('W24 与 D 相关的需求能召回 D 的经验', /备份/.test((await recallD.textContent()) || ''));
    const regD = await invoke(app, CH_CMD, {
      command: 'RequestErasure', scope: 'local',
      input: {
        subject_ref: 'action:' + actionDId, scope_kind: 'single_object',
        target_kinds: ['growth_object', 'content_body'], hard_delete: false,
        reason: 'W2 时之环回流验收：来源失效后对应经验不再出现（对照组）',
      },
      idempotencyKey: 'w2-erase-d',
    });
    ok('W25 对照组来源擦除登记成功且 ready', regD && regD.ok === true && regD.execution_availability === 'ready',
      'code=' + ((regD && (regD.code || regD.execution_availability)) ?? null));
    const reqDObj = (regD.objects || []).find((o) => o.type === 'erasure_request');
    const execD = await invoke(app, CH_EXECUTE_ERASURE, {
      requestId: reqDObj.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    ok('W26 对照组来源真实擦除受理', execD && execD.ok === true,
      'code=' + ((execD && execD.code) ?? null));
    await waitFor(async () => {
      const st = await invoke(app, CH_ERASURE_STATUS, reqDObj.id);
      const rq = st && st.request;
      return rq && rq.request_status === 'completed' && rq.bootstrap_decision === 'idle';
    }, 60000, '对照组来源擦除收敛（completed + 门 idle）');
    // 不刷新：等 generation 轮询把读模型追平（4s 间隔，给 13s）
    await win2.waitForTimeout(13000);
    const s7 = await sess2();
    ok('W27 收敛后权威层已无被擦来源行动', (() => { const a = actionById(s7, actionDId); return !a || a.status !== 'active'; })());
    const reflDAfter = reflectionsOf(s7).find((r) => r.content === REFLECTION_D);
    ok('W28 被擦来源的复盘已失效（移除或解链）', !reflDAfter || reflDAfter.action_ref_id == null);
    await req2.fill('我要归档备份原始数据文件');
    await win2.waitForTimeout(600);
    ok('W29 同窗口内被擦来源的经验消失（无需刷新）', (await win2.locator('#gp-experience-recall').count()) === 0);
    await req2.fill('我要安排数学建模的时间规划');
    const recallA = win2.locator('#gp-experience-recall').first();
    await recallA.waitFor({ state: 'visible', timeout: 20000 });
    ok('W30 另一条有效经验（行动 A）仍可读', /时间规划练习|数学建模/.test((await recallA.textContent()) || ''));
    const sel4 = win2.locator('[data-test-id="gp-backflow-select"]').first();
    ok('W31 回看选择器不再列出被擦行动', (await sel4.locator('option', { hasText: ACTION_D_TITLE }).count()) === 0);
    const genNow = s7.generation;
    await win2.waitForTimeout(4500);
    ok('W32 读模型 generation 未倒退（旧快照不回退）', (await sess2()).generation >= genNow);

    await app.close(); app = null;
  } finally {
    if (app) { try { await app.close(); } catch { /* 已退出 */ } }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log('\nVERIFY_W2_BACKFLOW_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error('VERIFY_W2_BACKFLOW_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
