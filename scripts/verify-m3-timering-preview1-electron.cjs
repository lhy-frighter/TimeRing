'use strict';
/**
 * 时之环 Preview 1 真机端到端：复盘权威保存 + 冷重启 + 「接上一次」手动选回 + 来源失效。
 *
 * 覆盖开工卡六验收场景：
 *   1 进入与保存   2 重复操作（幂等）   3 冷重启
 *   4 带回与不用   5 来源失效（真实擦除 + 维护期写拒）   6 失败（稳定码，不泄漏）
 *
 * 隔离：独立 tmp userData / file 存储模式，不触生产库、不迁移真实数据、不翻 MIGRATION_COMPLETE。
 * 运行：node scripts/verify-m3-timering-preview1-electron.cjs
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

/** 在主进程内驱动已注册 handler。 */
async function invoke(app, channel, arg) {
  return app.evaluate(async ({ ipcMain, BrowserWindow }, opts) => {
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __missing: opts.channel };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    try {
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.stack) || e).slice(0, 300) };
    }
  }, { channel, arg: arg === undefined ? null : arg });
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
const reflectionsOf = (s) => objects(s).filter((o) => o.type === 'reflection');
const actionById = (s, id) => objects(s).find((o) => o.type === 'action' && o.id === id) || null;

/** D2 迁移 + D3a 激活（擦除执行前提），与 D3b/M4 同一真实入口。 */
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
}

/** 造一条已完成行动，返回 actionId。（幂等键须 ASCII，服务端校验字符集） */
async function seedDoneAction(app, title, key) {
  const created = await invoke(app, CH_CMD, {
    command: 'CreateAction', scope: 'local',
    input: { title }, idempotencyKey: key + '-create',
  });
  if (!created || created.ok !== true) throw new Error('CreateAction 失败: ' + JSON.stringify(created).slice(0, 200));
  const actionId = created.object.id;
  const done = await invoke(app, CH_CMD, {
    command: 'CompleteAction', scope: 'local',
    input: { completion_mode: 'direct', action_id: actionId },
    idempotencyKey: key + '-done',
  });
  if (!done || done.ok !== true) throw new Error('CompleteAction 失败: ' + JSON.stringify(done).slice(0, 200));
  return actionId;
}

async function main() {
  console.log('\n── 时之环 Preview 1 真机端到端（复盘保存 + 冷重启 + 接上一次 + 来源失效）──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-timering-e2e-'));
  let app = null;
  try {
    /* ══ T 段：权威命令真机链（隔离库 ud）══ */
    const t = await launch(tmp, 'ud');
    app = t.app;

    // 场景 1：进入与保存 —— 完成一条行动后，手写复盘落权威存储并关联正确出处
    const actionId = await seedDoneAction(app, '完成数学建模第三章习题', 'seed-action-1');
    const content = '这次先列方程组再数值求解，比直接上手写代码快；下次先画清楚变量关系图。';
    const saved = await invoke(app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: actionId, content, reflection_source: 'freeform' },
      idempotencyKey: 'tr-save-1',
    });
    ok('T1 权威保存复盘成功', saved && saved.ok === true, JSON.stringify(saved && saved.code));
    const reflObj = (saved.objects || []).find((o) => o.type === 'reflection');
    ok('T2 复盘对象已产出', !!reflObj);
    ok('T3 出处字段 action_ref_id 指向该行动', reflObj && reflObj.action_ref_id === actionId);
    ok('T4 字段契约：行动 ID 不写入 trigger_event_ids（事件引用字段）',
      Array.isArray(reflObj.trigger_event_ids) && !reflObj.trigger_event_ids.includes(actionId),
      'trigger_event_ids=' + JSON.stringify(reflObj.trigger_event_ids));
    const s1 = await session(t.win);
    ok('T5 权威存储读回复盘（含正文与出处）',
      reflectionsOf(s1).some((r) => r.id === reflObj.id && r.action_ref_id === actionId && r.content === content));

    // 场景 2：重复操作 —— 同提交重放只产生一条复盘及对应业务事件
    const replay = await invoke(app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: actionId, content, reflection_source: 'freeform' },
      idempotencyKey: 'tr-save-1',
    });
    ok('T6 同幂等键重放被识别为已存在', replay && replay.ok === true && replay.existing === true);
    const s2 = await session(t.win);
    ok('T7 重放后仍只有一条该复盘（不重复落库）',
      reflectionsOf(s2).filter((r) => r.action_ref_id === actionId && r.content === content).length === 1);

    // 场景 6 前置：失败路径 —— 未完成行动 / 空正文 都不能保存
    const pendingId = await invoke(app, CH_CMD, {
      command: 'CreateAction', scope: 'local',
      input: { title: '尚未完成的行动' }, idempotencyKey: 'seed-pending',
    }).then((r) => r.object.id);
    const bad1 = await invoke(app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: pendingId, content: '不该成功', reflection_source: 'freeform' },
      idempotencyKey: 'tr-bad-1',
    });
    ok('T8 未完成行动不能补复盘（ERR_INVALID_STATE）', bad1 && bad1.ok === false && bad1.code === 'ERR_INVALID_STATE',
      'code=' + (bad1 && bad1.code));
    const bad2 = await invoke(app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: actionId, content: 'x'.repeat(20001), reflection_source: 'freeform' },
      idempotencyKey: 'tr-bad-2',
    });
    ok('T9 超长正文（>20000）被拒绝', bad2 && bad2.ok === false, 'code=' + (bad2 && bad2.code));

    // 场景 5：来源失效 —— 真实擦除该行动；维护期写入被拒；收敛后出处不再可解析
    await seedDoneAction(app, '另一条已完成行动（维护期写入探针）', 'seed-action-2');
    const sProbe = await session(t.win);
    const probeAction = objects(sProbe).find((o) => o.type === 'action' && o.title === '另一条已完成行动（维护期写入探针）');
    ok('T9b 维护期写入探针行动已就绪', !!probeAction);

    // 擦除执行前提：库需 triple_authoritative。激活是 restart-required 操作：
    // 必须先关应用 → 离线迁移/激活 → 重启后新进程才以 triple 账本运行（与 M4/D3b 同序）。
    await app.close(); app = null;
    await promoteToTripleInMain(t.ud, tmp);
    const t2 = await launch(tmp, 'ud');
    app = t2.app;
    const reg = await invoke(app, CH_CMD, {
      command: 'RequestErasure', scope: 'local',
      input: {
        subject_ref: 'action:' + actionId,
        scope_kind: 'single_object',
        target_kinds: ['growth_object', 'content_body'],
        hard_delete: false,
        reason: '时之环验收：来源失效后复盘不再可选',
      },
      idempotencyKey: 'tr-erase-1',
    });
    ok('T10 真实擦除请求登记成功且 ready', reg && reg.ok === true && reg.execution_availability === 'ready',
      JSON.stringify(reg && (reg.code || reg.execution_availability)));
    const reqObj = (reg.objects || []).find((o) => o.type === 'erasure_request');
    const exec = await invoke(app, CH_EXECUTE_ERASURE, {
      requestId: reqObj.id,
      confirmation: 'gp-erasure-confirm-v1',
      unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    ok('T11 擦除执行受理', exec && exec.ok === true, 'code=' + (exec && exec.code));

    // 维护期：业务写入应被拒（不用维护中拒绝冒充收敛后的失效证明）
    const during = await invoke(app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: probeAction.id, content: '维护期尝试写入', reflection_source: 'freeform' },
      idempotencyKey: 'tr-during-erase',
    });
    ok('T12 擦除维护期复盘写入被拒（维护门稳定码）',
      during && during.ok === false &&
        (during.code === 'ERR_ERASURE_RECOVERY_REQUIRED' || during.code === 'ERR_ERASURE_IN_PROGRESS'),
      'code=' + (during && during.code));

    // 等待事务收敛：请求终态 completed 且维护门回到 idle
    await waitFor(async () => {
      const st = await invoke(app, CH_ERASURE_STATUS, reqObj.id);
      const req = st && st.request;
      return req && req.request_status === 'completed' && req.bootstrap_decision === 'idle';
    }, 60000, '擦除收敛（completed + 门 idle）');
    ok('T13 擦除事务收敛且维护门释放', true);

    const s3 = await session(t2.win);
    const erasedAction = actionById(s3, actionId);
    const sourceGone = !erasedAction || erasedAction.status !== 'active';
    ok('T14 来源行动已失效（移除或非 active）', sourceGone);
    const surviving = reflectionsOf(s3).find((r) => r.id === reflObj.id);
    const stillResolvable = surviving && surviving.action_ref_id &&
      (() => { const a = actionById(s3, surviving.action_ref_id); return a && a.status === 'active'; })();
    ok('T15 收敛后出处不再可解析（接上一次将不再显示该条）', !stillResolvable);

    await app.close(); app = null;

    /* ══ U 段：单 profile 连续真实用户路径 ══
       本周复盘真实点击保存 → 同窗口此刻页看到经验 → 冷重启读回同一条
       → 选「参考」→ 真实擦除来源行动 → 待 completed+idle → 不刷新/不重启，旧卡片与参考中消失 */
    const u = await launch(tmp, 'ud-ui');
    app = u.app;
    const uiLogs = [];
    u.win.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') uiLogs.push(m.type() + ': ' + m.text()); });
    u.win.on('pageerror', (e) => uiLogs.push('pageerror: ' + String(e && e.message || e).slice(0, 200)));

    // 准备：主进程权威造两条已完成行动（A 较早、B 最新），并给 A 预置一条复盘；
    // 随后 reload 让 renderer 读模型水合（invoke 播种不触发 applyRemoteCommit，读模型只在 boot() 取一次全量投影）。
    // B 将走「本周复盘」真实 UI 保存出第二条经验；擦除只针对 B 的来源行动 ——
    // 以此证明消失的是被擦内容，另一条未擦除的经验仍可见（用户收口卡第 3 点）。
    const uiActionIdA = await seedDoneAction(app, '整理实验数据并归档', 'seed-action-ui-a');
    const uiActionId = await seedDoneAction(app, '把周报拆成三个可交付小块', 'seed-action-ui-b');
    const surviveContent = '先归档原始数据再动手分析，避免中途返工。';
    await invoke(app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: uiActionIdA, content: surviveContent, reflection_source: 'freeform' },
      idempotencyKey: 'tr-ui-save-a',
    });
    const uiContent = '拆块后每块 40 分钟能收尾，比一次写完更稳；下次遇到大任务先拆到 40 分钟粒度。';
    await u.win.reload();
    await u.win.waitForLoadState('domcontentloaded');
    await waitFor(async () => {
      const s0 = await session(u.win);
      return !!actionById(s0, uiActionIdA) && !!actionById(s0, uiActionId)
        && reflectionsOf(s0).some((r) => r.action_ref_id === uiActionIdA);
    }, 20000, '读模型水合到两条已完成行动与预置复盘');

    // ① 本周复盘：真实点击进入并保存（file 模式出处必选）
    await u.win.locator('.gp-nav-item', { hasText: '成长' }).first().click();
    const reviewBtn = u.win.locator('button', { hasText: '本周复盘' }).first();
    await reviewBtn.waitFor({ state: 'visible', timeout: 15000 });
    await reviewBtn.click();
    await u.win.locator('button', { hasText: '自己写复盘' }).first().waitFor({ state: 'visible', timeout: 15000 });
    await u.win.locator('button', { hasText: '自己写复盘' }).first().click();
    // 出处 chips：选中刚完成的那条行动（aria-pressed 选择器）
    const chip = u.win.locator('button[aria-pressed]', { hasText: '把周报拆成三个可交付小块' }).first();
    await chip.waitFor({ state: 'visible', timeout: 15000 });
    await chip.click();
    await u.win.locator('textarea').first().fill(uiContent);
    await u.win.locator('button', { hasText: '保存复盘' }).first().click();
    await waitFor(async () => !(await u.win.locator('button', { hasText: '保存复盘' }).first().isVisible().catch(() => false)),
      15000, '保存复盘后弹窗关闭');
    ok('U1 本周复盘真实点击保存成功（弹窗关闭）', true);

    // ② 同一窗口、「此刻」页出现「接上一次」——保存走 applyRemoteCommit，未刷新页面
    await u.win.locator('.gp-nav-item', { hasText: '此刻' }).first().click();
    const recallBtn = u.win.locator('button', { hasText: '接上一次' }).first();
    if (!(await recallBtn.waitFor({ state: 'visible', timeout: 20000 }).then(() => true).catch(() => false))) {
      const nowPageRendered = await u.win.getByText('今天最小的现实行动').first().isVisible().catch(() => false);
      throw new Error('U2 诊断: NowPage渲染=' + nowPageRendered
        + ' 主进程复盘数=' + reflectionsOf(await session(u.win)).length
        + ' 控制台=' + JSON.stringify(uiLogs.slice(0, 6)));
    }
    ok('U2 同窗口此刻页出现「接上一次」（未刷新页面）', true);
    await recallBtn.click();
    await u.win.waitForTimeout(300);
    ok('U3 展开后显示刚保存的经验正文', await u.win.getByText('拆块后每块 40 分钟能收尾').first().isVisible());
    ok('U4 显示可用经验计数（UI 保存 + 预置 = 2 条）', await u.win.getByText('2 条可用经验').first().isVisible());
    ok('U4b 未擦除来源的那条经验（预置）也可见', await u.win.getByText('先归档原始数据再动手分析').first().isVisible());
    // 查看出处 = 打开原行动记录（完整字段，而非仅标题/时间/备注）
    await u.win.locator('button', { hasText: '查看出处' }).first().click();
    await u.win.waitForTimeout(200);
    ok('U5 查看出处打开原行动记录（含标题）', await u.win.getByText('标题：把周报拆成三个可交付小块').first().isVisible());
    ok('U6 原行动记录含状态/完成时间等完整字段',
      await u.win.getByText('状态：').first().isVisible() && await u.win.getByText('完成于：').first().isVisible());

    // ③ 冷重启：同一 profile 重启，行动/复盘/出处仍在，界面能找到刚才那一条。
    // 擦除执行前提：库需 triple_authoritative，激活是 restart-required ——
    // 关应用 → 离线迁移/激活 → 重启（与 M4/D3b 同序）。这次重启同时承担冷重启读回验收。
    const actsBefore = objects(await session(u.win)).filter((o) => o.type === 'action' && o.status === 'active').length;
    await app.close(); app = null;
    await promoteToTripleInMain(u.ud, tmp);
    const u2 = await launch(tmp, 'ud-ui');
    app = u2.app;
    const s4 = await session(u2.win);
    ok('U7 冷重启后复盘仍在权威存储（同一条）', reflectionsOf(s4).some((r) => r.action_ref_id === uiActionId && r.content === uiContent));
    ok('U8 冷重启后出处行动仍可解析', (() => { const a = actionById(s4, uiActionId); return a && a.status === 'active'; })());
    const recallBtn2 = u2.win.locator('button', { hasText: '接上一次' }).first();
    await recallBtn2.waitFor({ state: 'visible', timeout: 20000 });
    ok('U9 冷重启后「接上一次」入口恢复', await recallBtn2.isVisible());
    await recallBtn2.click();
    await u2.win.waitForTimeout(300);
    ok('U10 冷重启后仍能看到刚才那条经验', await u2.win.getByText('拆块后每块 40 分钟能收尾').first().isVisible());
    ok('U10b 冷重启后另一条（未擦除来源）经验也在', await u2.win.getByText('先归档原始数据再动手分析').first().isVisible());

    // ④ 选中「参考」：只改本次考虑的材料，不新增行动
    await u2.win.locator('button', { hasText: '参考' }).first().click();
    await u2.win.waitForTimeout(200);
    ok('U11 已选「参考」（出现参考中提示）', await u2.win.getByText('参考中').first().isVisible());
    const actsAfterRef = objects(await session(u2.win)).filter((o) => o.type === 'action' && o.status === 'active').length;
    ok('U12 参考不自动新增行动', actsAfterRef === actsBefore, `before=${actsBefore} after=${actsAfterRef}`);

    // ⑤ 真实擦除来源行动
    const regU = await invoke(app, CH_CMD, {
      command: 'RequestErasure', scope: 'local',
      input: {
        subject_ref: 'action:' + uiActionId,
        scope_kind: 'single_object',
        target_kinds: ['growth_object', 'content_body'],
        hard_delete: false,
        reason: '时之环验收：来源失效后旧经验不再显示',
      },
      idempotencyKey: 'tr-ui-erase-1',
    });
    ok('U13 真实擦除请求登记成功且 ready', regU && regU.ok === true && regU.execution_availability === 'ready',
      JSON.stringify(regU && (regU.code || regU.execution_availability)));
    const reqObjU = (regU.objects || []).find((o) => o.type === 'erasure_request');
    const execU = await invoke(app, CH_EXECUTE_ERASURE, {
      requestId: reqObjU.id,
      confirmation: 'gp-erasure-confirm-v1',
      unmappedKeysPolicy: 'tombstone_all_confirmed',
    });
    ok('U14 擦除执行受理', execU && execU.ok === true, 'code=' + (execU && execU.code));

    // 待事务收敛：请求终态 completed 且维护门回 idle
    await waitFor(async () => {
      const st = await invoke(app, CH_ERASURE_STATUS, reqObjU.id);
      const req = st && st.request;
      return req && req.request_status === 'completed' && req.bootstrap_decision === 'idle';
    }, 60000, '擦除收敛（completed + 门 idle）');
    ok('U15 擦除事务收敛且维护门释放', true);

    // ⑥ 不 reload、不手动重启：读模型经 generation 轮询**直接应用新快照**（不重跑启动对账），
    //    被擦经验卡片与「参考中」消失；同时「此刻」页仍可用、未擦除的经验仍可见
    //    ——证明消失的是被擦内容，而不是整页/整入口失效（用户收口卡第 3 点）。
    await waitFor(async () => {
      const erasedCardGone = !(await u2.win.getByText('拆块后每块 40 分钟能收尾').first().isVisible().catch(() => false));
      const bannerGone = !(await u2.win.getByText('参考中').first().isVisible().catch(() => false));
      return erasedCardGone && bannerGone;
    }, 25000, '收敛后被擦经验卡片与「参考中」自动消失（无需刷新）');
    ok('U16 无需重启/刷新：被擦经验卡片与「参考中」已消失', true);
    /* 「此刻」页在 S1 重设计后，主行动区是 #gp-now-focus-title + data-testid="gp-now-primary-action"；
       原来那句「今天最小的现实行动」是次级分组小标题，擦除后没有行动时整组不渲染——
       但它不是「页面可用」的证据，标题与主按钮才是。 */
    ok('U16a 「此刻」页仍可用（正常区块仍在，未切到启动失败页）',
      await u2.win.locator('#gp-now-focus-title').first().isVisible().catch(() => false)
      && await u2.win.locator('[data-testid="gp-now-primary-action"]').first().isVisible().catch(() => false)
      && !(await u2.win.getByText('实验文件空间启动失败').first().isVisible().catch(() => false)));
    ok('U16b 另一条未擦除来源的经验仍可见', await u2.win.getByText('先归档原始数据再动手分析').first().isVisible().catch(() => false));
    ok('U16c 可用经验计数正确（仅剩未擦除的一条）', await u2.win.getByText('1 条可用经验').first().isVisible().catch(() => false));
    const s5 = await session(u2.win);
    ok('U17 收敛后出处不再可解析（来源已失效）', !(() => { const a = actionById(s5, uiActionId); return a && a.status === 'active'; })());

    // ⑦ 反例（收口卡第 2 点）：一次后台读取失败后页面仍可操作，恢复读取后追上权威状态。
    //    注入：临时摘除主进程 gp:data:session 处理器 → renderer 轮询读取被拒。
    //    期望：不置 bootError、不重置基线、读模型保持可用；恢复后凭基线差自动追上。
    await app.evaluate(({ ipcMain }) => {
      const handlers = ipcMain._invokeHandlers;
      ipcMain.__trSavedSession = handlers.get('gp:data:session');
      handlers.delete('gp:data:session');
    });
    // 失败窗口内继续推进主进程权威状态（给 A 追加一条复盘 → generation 递增）
    await invoke(app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: uiActionIdA, content: '复核后再交，先自查一遍数据口径。', reflection_source: 'freeform' },
      idempotencyKey: 'tr-ui-save-a2',
    });
    await sleep(5000); // 至少跨过一个 4s 轮询周期：读取失败被吞掉，页面不应变化
    ok('U18a 一次后台读取失败后「此刻」页仍可操作（未切启动失败页）',
      await u2.win.locator('#gp-now-focus-title').first().isVisible().catch(() => false)
      && await u2.win.locator('[data-testid="gp-now-primary-action"]').first().isVisible().catch(() => false)
      && !(await u2.win.getByText('实验文件空间启动失败').first().isVisible().catch(() => false)));
    ok('U18b 失败期间已有读模型未被破坏（已有经验仍可见）',
      await u2.win.getByText('先归档原始数据再动手分析').first().isVisible().catch(() => false));
    // 恢复读取 → 下轮轮询凭未推进的基线差自动追上权威状态（失败期间新增的经验出现）
    await app.evaluate(({ ipcMain }) => {
      const handlers = ipcMain._invokeHandlers;
      const orig = ipcMain.__trSavedSession;
      if (orig) handlers.set('gp:data:session', orig);
      delete ipcMain.__trSavedSession;
    });
    await waitFor(async () => u2.win.getByText('复核后再交，先自查一遍数据口径').first().isVisible().catch(() => false),
      20000, '恢复读取后读模型追上权威状态（失败期间新增的经验出现）');
    ok('U18c 恢复读取后追上权威状态（失败期间新增的经验已出现）', true);
    ok('U18d 恢复后可用经验计数正确', await u2.win.getByText('2 条可用经验').first().isVisible().catch(() => false));

    await app.close(); app = null;

    /* ══ D 段：「这次不用」（隔离库 ud-ui2）——三操作之一的行为验证 ══ */
    const d = await launch(tmp, 'ud-ui2');
    app = d.app;
    const dActionId = await seedDoneAction(d.app, '用于验证这次不用的行动', 'seed_action_dismiss');
    await invoke(d.app, CH_CMD, {
      command: 'AddReflectionToCompletedAction', scope: 'local',
      input: { action_id: dActionId, content: '这条经验先用这次不用收起。', reflection_source: 'freeform' },
      idempotencyKey: 'tr-dismiss-save-1',
    });
    await d.win.reload();
    await d.win.waitForLoadState('domcontentloaded');
    const dBtn = d.win.locator('button', { hasText: '接上一次' }).first();
    await dBtn.waitFor({ state: 'visible', timeout: 20000 });
    await dBtn.click();
    await d.win.waitForTimeout(300);
    await d.win.locator('button', { hasText: '这次不用' }).first().click();
    await d.win.waitForTimeout(400);
    ok('D1 「这次不用」后该经验本会话隐藏（不持久化标记）',
      !(await d.win.getByText('先用这次不用收起').first().isVisible().catch(() => false)));
    ok('D2 仅此一条可选 → 入口整体收起（保持安静）', !(await dBtn.isVisible().catch(() => false)));
    await d.app.close(); app = null;
  } finally {
    if (app) { try { await app.close(); } catch { /* ignore */ } }
  }

  console.log('\nVERIFY_M3_TIMERING_PREVIEW1_ELECTRON_PASS (' + pass + ' assertions)');
}

main().catch((e) => { console.error('[FAIL] ' + (e && e.message)); process.exit(1); });
