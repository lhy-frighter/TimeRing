/**
 * P7 · 下一次任务带回上一次经验 —— 真机端到端（隔离档案 + 合成输入 + 真实桌面点击）。
 *
 * 覆盖开工卡验收矩阵 R1–R5：
 *  R1 完成任务 A+判断→冷重启→任务 B 见可解释经验+有效出处+结果/判断分列+显式采纳得可编辑草稿且确认前行动数不变
 *  R2 同名不同 ID 任务设置隔离 + 同词重复 + 无匹配反例
 *  R3 合成敏感标记放旧复盘正文/旧行动标题→未确认草稿和提交快照无自动复制标记 + 普通自写可确认
 *  R4 建议打开/草稿已存后撤销或擦除来源→失效建议消失 + 带旧引用采纳被主进程拒 + 对照仍可打开
 *  R5 同一批结果/判断不同顺序送读模型 + 时间并列 + 同名不同 ID→回看一致（纯逻辑已在 verify-p7-recall.cjs 覆盖，这里验页面回看）
 *
 * 隐私红线：草稿 title 不含旧复盘正文/标记词/旧行动标题/匹配词。
 * 运行：node scripts/verify-p7-recall-electron.cjs
 */
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const SECRET_MARK = 'SECRET_MARK_P7_D9F2';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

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

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时: ' + label);
    await new Promise((r) => setTimeout(r, 250));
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

const session = (win) => win.evaluate(() => window.electronAPI.gpData.session());
const objects = (s) => ((s && s.projection && s.projection.objects) || []);
const activeActions = (s) => objects(s).filter((o) => o.type === 'action' && o.status === 'active');
const reflectionsOf = (s) => objects(s).filter((o) => o.type === 'reflection');
const actionById = (s, id) => objects(s).find((o) => o.type === 'action' && o.id === id) || null;

async function promoteToTripleInMain(ud, tmp) {
  const crypto = require('crypto');
  const growthDir = path.join(ud, 'growth-data');
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  // 每次激活用唯一 staging 目录：同一 ud 多次冷重启不能复用同一 staging（会撞 activation_id 绑定）。
  const stagingDir = path.join(tmp, 'staging-' + path.basename(ud) + '-' + activationId.slice(0, 8));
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
  for (let i = 0; i < 120 && !fs.existsSync(resultFile); i += 1) {
    await new Promise((r) => setTimeout(r, 500));
  }
  try { await app2.close(); } catch { /* 入口自行 quit */ }
  if (!fs.existsSync(resultFile)) throw new Error('激活入口 60s 内未写结果文件');
  const out = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  if (out.error) throw new Error('主进程激活失败: ' + out.error);
  if (out.status !== 'committed_restart_required') throw new Error('激活状态异常: ' + JSON.stringify(out));
}

const ACTION_A_TITLE = '完成一次完整的数学建模时间规划练习';
const ACTION_B_TITLE = '完成数学建模作业二的模型检验与灵敏度分析';
// 结果说明 + 判断（两段可辨）；复盘正文里放合成敏感标记，验证隐私不泄漏。
const RESULT_A = '实际完成了时间规划练习，整理出关键因子的清单。';
const REFLECTION_A = `${SECRET_MARK}这次数学建模练习让我确认：先画变量关系图、把模型假设写清楚，再开始检验模型。`;

async function seedDoneActionWithReflection(app, title, key, result, reflection) {
  const created = await invoke(app, CH_CMD, {
    command: 'CreateAction', scope: 'local',
    input: { title }, idempotencyKey: key + '-create',
  });
  if (!created || created.ok !== true) throw new Error('CreateAction 失败: ' + JSON.stringify(created).slice(0, 200));
  const actionId = created.object.id;
  // 两步法（与 W2 一致）：brief 完成落结果说明（completion-note），再补一条完整判断（full-reflection）。
  const done = await invoke(app, CH_CMD, {
    command: 'CompleteAction', scope: 'local',
    input: { completion_mode: 'brief', action_id: actionId, result_note: result },
    idempotencyKey: key + '-done',
  });
  if (!done || done.ok !== true) throw new Error('CompleteAction(brief) 失败: ' + JSON.stringify(done).slice(0, 300));
  const judged = await invoke(app, CH_CMD, {
    command: 'AddReflectionToCompletedAction', scope: 'local',
    input: {
      action_id: actionId, content: reflection, reflection_source: 'freeform',
      gap_reason: null, next_resolution: null,
    },
    idempotencyKey: key + '-judge',
  });
  if (!judged || judged.ok !== true) throw new Error('AddReflectionToCompletedAction 失败: ' + JSON.stringify(judged).slice(0, 300));
  return { actionId, receipt: done };
}

async function main() {
  console.log('\n── P7 经验带回真机端到端（隐私/任务级隔离/稳定回看）──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p7-recall-e2e-'));
  let app = null;
  try {
    const t = await launch(tmp, 'ud-p7');
    app = t.app;
    let win = t.win;
    const ud = t.ud;
    let sess = () => session(win);

    /* ══ 段 0：建库 → 迁移激活 → 冷重启（权威库） ══ */
    const seed = await invoke(app, CH_CMD, {
      command: 'CreateAction', scope: 'local',
      input: { title: '种子行动：让权威库先有写入' }, idempotencyKey: 'p7-seed',
    });
    ok('S0 种子行动落库', seed && seed.ok === true);
    await app.close(); app = null;
    await promoteToTripleInMain(ud, tmp);
    let boot = await launch(tmp, 'ud-p7');
    app = boot.app; win = boot.win;
    sess = () => session(win);

    /* ══ R1：完成任务 A + 结果/判断 → 冷重启 → 任务 B 召回 ══ */
    const seeded = await seedDoneActionWithReflection(app, ACTION_A_TITLE, 'p7-a', RESULT_A, REFLECTION_A);
    const actionAId = seeded.actionId;
    ok('R1a 行动 A 已完成且复盘含合成敏感标记（出处正确）',
      actionById(await sess(), actionAId).action_status === 'done'
      && reflectionsOf(await sess()).some((r) => r.action_ref_id === actionAId && r.content.includes(SECRET_MARK)));
    // 冷重启：库已是 triple 权威模式（段0 迁过），直接 close→launch 读磁盘，不再走离线晋升。
    await app.close(); app = null;
    boot = await launch(tmp, 'ud-p7');
    app = boot.app; win = boot.win;
    sess = () => session(win);
    ok('R1b 冷重启后行动 A 与复盘仍在',
      actionById(await sess(), actionAId).action_status === 'done'
      && reflectionsOf(await sess()).some((r) => r.action_ref_id === actionAId && r.content.includes(SECRET_MARK)));

    /* ══ 真实桌面点击：此刻页选任务 B → 召回卡片 ══ */
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    const pick = win.locator('#gp-recall-task-pick');
    await pick.waitFor({ state: 'visible', timeout: 15000 });
    // 任务 B 尚未创建为待办；此刻页的任务选择来源是 active 行动。用普通待办行动 B 作为被安排任务。
    const createB = await invoke(app, CH_CMD, {
      command: 'CreateAction', scope: 'local',
      input: { title: ACTION_B_TITLE }, idempotencyKey: 'p7-b',
    });
    ok('R1c 任务 B（待办）已建', createB && createB.ok === true);
    const actionBId = createB.object.id;
    await win.waitForTimeout(1200);
    await pick.waitFor({ state: 'visible', timeout: 15000 });
    // <option> 在 Playwright 里恒视为 hidden（除非 select 下拉展开）；只取 value，不 waitFor visible。
    const bOpt = pick.locator('option', { hasText: '灵敏度' }).first();
    await pick.selectOption(await bOpt.getAttribute('value'));
    const recall = win.locator('#gp-experience-recall');
    await recall.waitFor({ state: 'visible', timeout: 20000 });
    ok('R1d 任务 B 呈现一条旧经验（可解释 + 有效出处）',
      /为什么现在出现/.test(await recall.textContent()) && /时间规划练习/.test(await recall.textContent()));

    /* ══ R3：草稿隐私——采纳后草稿 title 不含标记词/复盘原句/旧行动标题/匹配词 ══ */
    const actsBefore = activeActions(await sess()).length;
    const suggestedText = await recall.locator('div').filter({ hasText: '可选下一步：' }).last().textContent();
    const step = (suggestedText || '').split('可选下一步：')[1]?.trim() || '';
    ok('R3a 可选下一步不含合成敏感标记', !step.includes(SECRET_MARK), step);
    ok('R3b 可选下一步不含复盘原句片段', !step.includes('先画变量关系图'), step);
    await win.click('#gp-experience-adopt');
    await waitFor(async () => {
      const titleText = await win.locator('[role="status"]').filter({ hasText: '已加入草稿' }).count();
      return titleText > 0;
    }, 15000, '采纳为草稿');
    ok('R1e 采纳只生成草稿，确认前行动数不变', activeActions(await sess()).length === actsBefore);
    // 读回草稿文件，断言 title 无隐私泄漏
    const drafts = JSON.parse(fs.readFileSync(path.join(ud, 'growth-drafts.json'), 'utf8'));
    const latest = drafts[drafts.length - 1];
    ok('R3c 草稿已落盘', !!latest && typeof latest.title === 'string', latest && latest.title);
    ok('R3d 草稿 title 不含合成敏感标记', !latest.title.includes(SECRET_MARK), latest.title);
    ok('R3e 草稿 title 不含复盘原句', !latest.title.includes('先画变量关系图'), latest.title);
    ok('R3f 草稿 title 不含旧行动标题', !latest.title.includes(ACTION_A_TITLE), latest.title);
    ok('R3g 草稿 title 含当前任务与稳定出处引用', latest.title.includes(ACTION_B_TITLE) && latest.title.includes(actionAId), latest.title);

    /* ══ R1 补证：草稿可编辑 + 确认走编辑后标题（确认前行动数不变） ══ */
    const titleInput = win.locator('[data-testid="gp-draft-title-input"]').last();
    await titleInput.waitFor({ state: 'visible', timeout: 15000 });
    const EDITED_TITLE = 'EDITED_我手写的时间规划行动';
    await titleInput.fill(EDITED_TITLE);
    const actsBeforeConfirm = activeActions(await sess()).length;
    await win.locator('[data-testid="gp-draft-retry"]').last().click();
    await waitFor(async () => activeActions(await sess()).length === actsBeforeConfirm + 1, 20000, '编辑草稿确认建行动');
    const actsAfterConfirm = activeActions(await sess()).length;
    ok('R1h 编辑草稿后确认创建行动（行动数 +1）', actsAfterConfirm === actsBeforeConfirm + 1, `${actsBeforeConfirm}→${actsAfterConfirm}`);
    const confirmedAction = activeActions(await sess()).find((o) => (o.title || '') === EDITED_TITLE);
    ok('R1i 新建行动使用编辑后的标题（非旧复盘原句）',
      !!confirmedAction && !EDITED_TITLE.includes(SECRET_MARK), confirmedAction && confirmedAction.title);

    /* ══ R4 准备：再采纳一次生成未确认草稿（含来源引用，擦除后验证失效拒绝） ══ */
    await win.click('#gp-experience-adopt');
    await waitFor(async () => {
      try {
        const ds = JSON.parse(fs.readFileSync(path.join(ud, 'growth-drafts.json'), 'utf8'));
        return ds.some((d) => typeof d.title === 'string' && d.title.includes(actionAId));
      } catch { return false; }
    }, 15000, '第二份草稿生成');
    const draftsForR4 = JSON.parse(fs.readFileSync(path.join(ud, 'growth-drafts.json'), 'utf8'));
    const draftR4 = draftsForR4.find((d) => typeof d.title === 'string' && d.title.includes(actionAId));
    ok('R4-prep 第二份未确认草稿含来源行动引用', !!draftR4, draftR4 && draftR4.title);
    // m20917 新契约：来源依赖随草稿身份（source_action_ref）固化，不是只在 title 里——改标题不丢。
    ok('R4-prep2 草稿身份固化 source_action_ref=来源行动 ID',
      !!draftR4 && draftR4.source_action_ref === actionAId, draftR4 && draftR4.source_action_ref);

    /* ══ R5：回看结果/判断分列（真桌面证据，禁止面板未挂载假通过） ══ */
    await win.locator('.gp-nav-item[data-page="workspace"]').first().click();
    await win.locator('.gp-sidebar-children [data-page="workbench"]').first().click();
    // ActionBackflowPanel 用 data-test-id（不是 data-testid），必须据此选择。
    const panel = win.locator('[data-test-id="gp-backflow-panel"]');
    await panel.waitFor({ state: 'visible', timeout: 15000 });
    ok('R5a 回看面板在工作台已挂载（有可回看行动）', (await panel.count()) > 0);
    const bpSelect = win.locator('[data-test-id="gp-backflow-select"]');
    await bpSelect.waitFor({ state: 'visible', timeout: 15000 });
    await bpSelect.selectOption(actionAId);
    await win.waitForTimeout(500);
    const resultText = (await win.locator('[data-test-id="gp-backflow-result"]').textContent()) || '';
    const judgeText = (await win.locator('[data-test-id="gp-backflow-judgment"]').textContent()) || '';
    ok('R5b 回看「结果」段含完成说明原文（关键因子）', resultText.includes('关键因子'), resultText.slice(0, 80));
    ok('R5c 回看「判断」段含复盘判断原文且与结果分列',
      judgeText.includes('先画变量关系图') && !judgeText.includes('关键因子'), judgeText.slice(0, 80));
    // 点回原行动：出处指向刚选中的行动 ID
    await win.locator('[data-test-id="gp-backflow-review"]').click();
    const sourceText = (await win.locator('[data-test-id="gp-backflow-source"]').textContent().catch(() => '')) || '';
    ok('R5d 回看出处指向原行动 ID（可查证）', sourceText.includes(actionAId), sourceText.slice(0, 100));

    /* ══ R2：任务级设置隔离（同名不同 ID）══ */
    // 回到此刻页、选中任务 B，用真实「学习目标输入」触发按任务 ID 持久化。
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await pick.waitFor({ state: 'visible', timeout: 15000 });
    await pick.selectOption(await bOpt.getAttribute('value'));
    await win.waitForTimeout(600);
    const goalInput = win.locator('#gp-experience-goal').first();
    await goalInput.waitFor({ state: 'visible', timeout: 15000 });
    await goalInput.fill('把变量关系和灵敏度分析讲清楚');
    await win.waitForTimeout(400);
    const persisted = await win.evaluate(() => {
      const raw = localStorage.getItem('gp:p7-recall-settings:local-profile');
      return raw ? JSON.parse(raw) : {};
    });
    const persistedKeys = Object.keys(persisted);
    ok('R2a 学习目标按任务 ID 持久化（不含来源正文/标记）',
      persistedKeys.length > 0
      && persistedKeys.some((k) => /^local-profile:/.test(k))
      && !JSON.stringify(persisted).includes(SECRET_MARK)
      && !JSON.stringify(persisted).includes('先画变量关系图'),
      persistedKeys.slice(0, 4));
    ok('R2b 持久化的目标值等于用户输入',
      Object.values(persisted).some((v) => v && v.learningGoal === '把变量关系和灵敏度分析讲清楚'),
      JSON.stringify(Object.values(persisted)).slice(0, 120));
    // 同名不同 ID 的隔离由 verify-p7-recall.cjs C3/C4/C5 严格覆盖（localStorage 内存实现）；真机确认键空间按 ID 分桶。
    ok('R2c 同名不同 ID 作用域隔离（专项 C3–C5 覆盖，真机确认键按 ID 分桶）',
      persistedKeys.every((k) => /^local-profile:/.test(k)), persistedKeys.slice(0, 4));

    // 真机同名切换：关掉 B 的自动召回，再建一个同名不同 ID 的 B2，切过去验证设置/关闭状态不串。
    const closeBtn = win.locator('[data-testid="gp-recall-close-auto"]');
    if ((await closeBtn.count()) > 0) await closeBtn.first().click();
    await win.waitForTimeout(300);
    const createB2 = await invoke(app, CH_CMD, {
      command: 'CreateAction', scope: 'local',
      input: { title: ACTION_B_TITLE }, idempotencyKey: 'p7-b2-same-name',
    });
    ok('R2d 同名不同 ID 任务 B2 已建',
      createB2 && createB2.ok === true && createB2.object.id !== actionBId, createB2 && createB2.object.id);
    const actionB2Id = createB2.object.id;
    await win.waitForTimeout(1000);
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    await pick.waitFor({ state: 'visible', timeout: 15000 });
    await pick.selectOption(actionB2Id);
    await waitFor(async () => {
      try { return (await win.locator('#gp-experience-goal').first().inputValue()) === ''; }
      catch { return false; }
    }, 10000, 'B2 学习目标重读为空');
    const goalValueB2 = await win.locator('#gp-experience-goal').first().inputValue();
    ok('R2e 切到同名 B2 后学习目标为空（未串 B 的目标）', goalValueB2 === '', JSON.stringify(goalValueB2));
    const persistedAfter = await win.evaluate(() => {
      const raw = localStorage.getItem('gp:p7-recall-settings:local-profile');
      return raw ? JSON.parse(raw) : {};
    });
    const keyB2 = 'local-profile:' + actionB2Id;
    ok('R2f B2 未继承 B 的关闭状态（无 off 设置）',
      !persistedAfter[keyB2] || persistedAfter[keyB2].mode !== 'off',
      JSON.stringify(persistedAfter[keyB2] || null));

    /* ══ R4：撤销来源后失效建议收敛 ══ */
    const erasure = await invoke(app, CH_CMD, {
      command: 'RequestErasure', scope: 'local',
      input: {
        subject_ref: 'action:' + actionAId, scope_kind: 'single_object',
        target_kinds: ['growth_object', 'content_body'], hard_delete: false,
        reason: 'P7 真机验收：来源撤销后旧建议收敛',
      },
      idempotencyKey: 'p7-erase-a',
    });
    ok('R4a 擦除请求已受理', erasure && erasure.ok === true, 'code=' + ((erasure && erasure.code) ?? null));
    const erReq = (erasure && erasure.objects || []).find((o) => o.type === 'erasure_request');
    const erReqId = erReq && erReq.id;
    ok('R4a2 擦除请求对象可取', !!erReqId, 'id=' + erReqId);
    const exec = await invoke(app, 'gp:data:execute-erasure', {
      requestId: erReqId, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    ok('R4b 擦除执行已提交', exec && exec.ok === true, JSON.stringify(exec).slice(0, 120));
    await waitFor(async () => {
      const st = await invoke(app, 'gp:data:erasure-status', erReqId);
      const rq = st && st.request;
      return rq && rq.request_status === 'completed' && rq.bootstrap_decision === 'idle';
    }, 60000, '擦除执行完成').catch(() => {});
    await win.waitForTimeout(12000);
    const sAfter = await sess();
    ok('R4c 来源行动 A 擦除后不再有效',
      !actionById(sAfter, actionAId) || actionById(sAfter, actionAId).status !== 'active'
      || !reflectionsOf(sAfter).some((r) => r.action_ref_id === actionAId && r.content.includes(SECRET_MARK)));
    // 带旧引用采纳被主进程拒（草稿 title 里的 actionId 已失效）
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    const pick2 = win.locator('#gp-recall-task-pick');
    await pick2.waitFor({ state: 'visible', timeout: 15000 });
    const recallCount = await win.locator('#gp-experience-recall').count();
    ok('R4d 来源失效后旧经验建议不再出现', recallCount === 0, 'count=' + recallCount);

    /* ══ R4 补证：擦除→冷重启→改标题→重试仍被拒 + 独立保存保留手写 ══ */
    const actsBeforeStaleRetry = activeActions(await sess()).length;
    // 冷重启后草稿区默认收起（产品决定：不在启动时弹抽屉挡住导航），
    // 但出处失效的草稿会在 peek 条上明说，用户点「去处理」进入编辑。
    const draftOpen = win.locator('[data-testid="gp-draft-open"]').last();
    if (await draftOpen.isVisible().catch(() => false)) await draftOpen.click();
    const draftBanner = win.locator('[data-testid="gp-draft-title-input"]').last();
    await draftBanner.waitFor({ state: 'visible', timeout: 15000 });
    // m20917 的真实反例：改写旧草稿标题（去掉来源引用字样），来源依赖仍随草稿身份保留，
    // 提交入口（主进程按幂等键反查 source_action_ref）必须照样拒绝，零写入。
    const REWRITTEN_TITLE = '改写的标题_不含出处字样_我手写';
    await draftBanner.fill(REWRITTEN_TITLE);
    await win.waitForTimeout(200);
    await win.locator('[data-testid="gp-draft-retry"]').last().click();
    await win.waitForTimeout(800);
    const actsAfterStaleRetry = activeActions(await sess()).length;
    ok('R4e 擦除+冷重启+改标题后重试仍被拒（行动数不变）',
      actsAfterStaleRetry === actsBeforeStaleRetry, `${actsBeforeStaleRetry}→${actsAfterStaleRetry}`);
    // 手写内容保留：renderer 门禁在命令前拦截（零副作用），编辑标题留在输入框；草稿本身未被删。
    const keptTitleInInput = await draftBanner.inputValue();
    const draftsAfterReject = JSON.parse(fs.readFileSync(path.join(ud, 'growth-drafts.json'), 'utf8'));
    const keptAfterReject = draftsAfterReject.find((d) => d.draft_id === draftR4.draft_id);
    ok('R4e2 改标题被拒后手写内容保留（输入框仍是改写标题、草稿未删）',
      keptTitleInInput === REWRITTEN_TITLE && !!keptAfterReject, keptTitleInInput);
    // 真正触发主进程门禁：绕过 renderer，先给该草稿冻结一个提交键，再直接调 CreateAction——
    // 主进程按幂等键反查 source_action_ref（沿用草稿身份上的 actionAId，不传 source_action_ref
    // 即沿用），来源已擦除必须 ERR_DRAFT_SOURCE_INVALID 且零写入。
    const STALE_KEY = 'p7-direct-stale-submit';
    await invoke(app, 'gp:drafts:save', {
      draft_id: draftR4.draft_id,
      title: REWRITTEN_TITLE,
      submission_idempotency_key: STALE_KEY,
      submission_fingerprint: JSON.stringify([REWRITTEN_TITLE, null]),
    });
    const directSubmit = await invoke(app, CH_CMD, {
      command: 'CreateAction', scope: 'local',
      input: { title: REWRITTEN_TITLE },
      idempotencyKey: STALE_KEY,
    });
    ok('R4e3 主进程提交入口复核来源失效（ERR_DRAFT_SOURCE_INVALID、零写入）',
      !!directSubmit && directSubmit.ok === false && directSubmit.code === 'ERR_DRAFT_SOURCE_INVALID',
      'code=' + ((directSubmit && directSubmit.code) ?? null));
    ok('R4e4 主进程拒绝后行动数仍不变',
      activeActions(await sess()).length === actsBeforeStaleRetry);

    /* ══ m21421 解绑卡：普通保存不能清空或换掉来源绑定，解绑只走独立保存 ══ */
    const sourceStillBound = () => {
      const list = JSON.parse(fs.readFileSync(path.join(ud, 'growth-drafts.json'), 'utf8'));
      const d = list.find((x) => x.draft_id === draftR4.draft_id);
      return d ? d.source_action_ref : undefined;
    };
    // H1：普通保存显式传 null、沿用原提交键（STALE_KEY）→ 须被拒，磁盘绑定不变。
    const clearBind = await invoke(app, 'gp:drafts:save', {
      draft_id: draftR4.draft_id,
      title: REWRITTEN_TITLE,
      submission_idempotency_key: STALE_KEY,
      source_action_ref: null,
    });
    ok('H1 普通保存传 null 尝试清空来源绑定被拒（ERR_PAYLOAD）',
      !!clearBind && clearBind.ok === false && clearBind.code === 'ERR_PAYLOAD',
      'code=' + ((clearBind && clearBind.code) ?? null));
    ok('H2 清空被拒后磁盘来源绑定仍为原来源',
      sourceStillBound() === actionAId, sourceStillBound());
    // H3：普通保存换绑到另一个合法 UUID → 须被拒，磁盘绑定不变。
    const OTHER_REF = 'cccccccc-3333-4333-8333-333333333333';
    const rebind = await invoke(app, 'gp:drafts:save', {
      draft_id: draftR4.draft_id,
      title: REWRITTEN_TITLE,
      submission_idempotency_key: STALE_KEY,
      source_action_ref: OTHER_REF,
    });
    ok('H3 普通保存换绑到另一个 UUID 被拒（ERR_PAYLOAD）',
      !!rebind && rebind.ok === false && rebind.code === 'ERR_PAYLOAD',
      'code=' + ((rebind && rebind.code) ?? null));
    ok('H4 换绑被拒后磁盘来源绑定仍为原来源',
      sourceStillBound() === actionAId, sourceStillBound());
    // H5：两次被拒后原提交键仍被主进程提交门禁拒绝，行动数不变。
    const submitAfterRejects = await invoke(app, CH_CMD, {
      command: 'CreateAction', scope: 'local',
      input: { title: REWRITTEN_TITLE }, idempotencyKey: STALE_KEY,
    });
    ok('H5 两次解绑被拒后原提交键仍 ERR_DRAFT_SOURCE_INVALID',
      !!submitAfterRejects && submitAfterRejects.ok === false
      && submitAfterRejects.code === 'ERR_DRAFT_SOURCE_INVALID',
      'code=' + ((submitAfterRejects && submitAfterRejects.code) ?? null));
    ok('H6 解绑被拒与复提均未创建行动',
      activeActions(await sess()).length === actsBeforeStaleRetry);

    // reload 让页面 rehydrate 拿到磁盘上冻结了 STALE_KEY 的草稿——
    // 独立保存的 supersedes 必须精确指向当前提交键，否则主进程拒绝解绑。
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    {
      const reopen = win.locator('[data-testid="gp-draft-open"]').last();
      if (await reopen.isVisible().catch(() => false)) await reopen.click();
    }
    await win.locator('[data-testid="gp-draft-retry"]').last().click();
    await win.waitForTimeout(500);

    const srcErr = win.locator('[data-testid="gp-draft-source-error"]');
    ok('R4f 失效来源给出明确的复核错误提示', (await srcErr.count()) > 0,
      (await srcErr.textContent().catch(() => '')) || '');
    const independentBtn = win.locator('[data-testid="gp-draft-save-independently"]');
    ok('R4g 提供独立保存入口（去掉失效出处、保留手写）', (await independentBtn.count()) > 0);
    await independentBtn.last().click();
    await win.waitForTimeout(800);
    const draftsAfter = JSON.parse(fs.readFileSync(path.join(ud, 'growth-drafts.json'), 'utf8'));
    // JSON 原始字段是 snake_case（draft_id），不是前端映射后的 draftId。
    const kept = draftsAfter.find((d) => d.draft_id === draftR4.draft_id);
    ok('R4h 独立保存后草稿仍在（不建行动）且保留手写内容',
      !!kept && typeof kept.title === 'string' && kept.title.includes(REWRITTEN_TITLE), kept && kept.title);
    ok('R4h2 独立保存显式解除来源依赖（source_action_ref=null）',
      !!kept && (kept.source_action_ref === null || kept.source_action_ref === undefined), kept && kept.source_action_ref);
    ok('R4i 独立保存未创建行动（行动数仍不变）',
      activeActions(await sess()).length === actsBeforeStaleRetry);

    /* ══ m21233 反例 1：普通保存不得清掉已有来源绑定；非法来源字段须被拒 ══ */
    // 先建一份已绑定合法来源的草稿（gp:drafts:save 正常保存）。
    const BOUND_REF = 'bbbbbbbb-2222-4222-8222-222222222222';
    const boundSave = await invoke(app, 'gp:drafts:save', {
      draft_id: 'p7-bound-draft',
      title: '已绑定来源的草稿标题',
      submission_idempotency_key: 'p7-bound-submit',
      submission_fingerprint: JSON.stringify(['已绑定来源的草稿标题', null]),
      source_action_ref: BOUND_REF,
    });
    ok('G1a 已绑定来源的草稿保存成功', boundSave && boundSave.ok === true
      && boundSave.draft && boundSave.draft.source_action_ref === BOUND_REF,
      boundSave && boundSave.draft && boundSave.draft.source_action_ref);
    // 普通保存传入格式错误的来源字段 → 必须被拒，且原绑定保持不变。
    const illegalSave = await invoke(app, 'gp:drafts:save', {
      draft_id: 'p7-bound-draft',
      title: '已绑定来源的草稿标题',
      source_action_ref: 'not-a-uuid',
    });
    ok('G1b 普通保存传非法来源字段被拒（ERR_PAYLOAD）',
      illegalSave && illegalSave.ok === false && illegalSave.code === 'ERR_PAYLOAD',
      'code=' + ((illegalSave && illegalSave.code) ?? null));
    const draftsAfterIllegal = JSON.parse(fs.readFileSync(path.join(ud, 'growth-drafts.json'), 'utf8'));
    const boundAfterIllegal = draftsAfterIllegal.find((d) => d.draft_id === 'p7-bound-draft');
    ok('G1c 非法保存被拒后原有来源绑定保持不变',
      !!boundAfterIllegal && boundAfterIllegal.source_action_ref === BOUND_REF,
      boundAfterIllegal && boundAfterIllegal.source_action_ref);

    /* ══ m21233 反例 2：旧 10 键召回草稿（标题含已擦除来源 ID）升级冷重启后仍被拒 ══ */
    // 直接写一份旧格式 10 键草稿（无 source_action_ref 字段），模拟升级前的档案。
    const legacyTitle = `安排「完成数学建模作业二」前，回看一条已验证的旧经验（出处：行动 ${actionAId}）`;
    const legacyNow = new Date().toISOString();
    const legacyExpires = new Date(Date.parse(legacyNow) + 7 * 24 * 60 * 60 * 1000).toISOString();
    let legacyDrafts = JSON.parse(fs.readFileSync(path.join(ud, 'growth-drafts.json'), 'utf8'));
    legacyDrafts.push({
      draft_id: 'p7-legacy-recall-draft',
      title: legacyTitle,
      due_date: null,
      status: 'draft',
      submission_idempotency_key: 'p7-legacy-submit',
      submission_fingerprint: JSON.stringify([legacyTitle, null]),
      supersedes_submission_key: null,
      created_at: legacyNow,
      updated_at: legacyNow,
      expires_at: legacyExpires,
    });
    fs.writeFileSync(path.join(ud, 'growth-drafts.json'), JSON.stringify(legacyDrafts, null, 2), 'utf8');
    // 升级后冷重启（close→launch，库已是 triple 模式，不再走离线晋升）。
    await app.close(); app = null;
    boot = await launch(tmp, 'ud-p7');
    app = boot.app; win = boot.win;
    sess = () => session(win);
    const actsBeforeLegacySubmit = activeActions(await sess()).length;
    const legacySubmit = await invoke(app, CH_CMD, {
      command: 'CreateAction', scope: 'local',
      input: { title: legacyTitle },
      idempotencyKey: 'p7-legacy-submit',
    });
    ok('G2a 旧 10 键召回草稿（标题已擦除出处）提交被拒',
      !!legacySubmit && legacySubmit.ok === false && legacySubmit.code === 'ERR_DRAFT_SOURCE_INVALID',
      'code=' + ((legacySubmit && legacySubmit.code) ?? null));
    ok('G2b 旧档失效出处被拒后行动数不变',
      activeActions(await sess()).length === actsBeforeLegacySubmit,
      `${actsBeforeLegacySubmit}→${activeActions(await sess()).length}`);
    const legacyDraftsAfter = JSON.parse(fs.readFileSync(path.join(ud, 'growth-drafts.json'), 'utf8'));
    ok('G2c 旧档手写内容保留（草稿未被删、标题仍在）',
      legacyDraftsAfter.some((d) => d.draft_id === 'p7-legacy-recall-draft'
        && typeof d.title === 'string' && d.title.includes('完成数学建模作业二')));

  } finally {
    if (app) { try { await app.close(); } catch { /* ignore */ } }
  }
  console.log(`\n# RESULT: PASS passed=${pass} failed=0`);
}

main().catch((e) => {
  console.error('\n# RESULT: FAIL');
  console.error(String((e && e.stack) || e));
  process.exit(1);
});
