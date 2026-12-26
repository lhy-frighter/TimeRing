'use strict';
/**
 * T1 时间规划真机验收（Electron + 隔离 profile，不触真实档案）。
 *
 * 原有 21 条（T1-1 … T1-19 + T1-3b/12b）保持不变；退回卡 A/B/C/D 另加真实反例：
 *   A 月视图拖动真实可用（真拖 + 读持久化 + 三视图同步 + 冷重启保持 + ICS 只读）
 *   B 完整 00:00–24:00（05:30 位置、23:30→次日 00:30 跨两段、00:00 边界、ICS 跨日冲突）
 *   C 时间账生命周期（已结算只读 + 显式修正 + 计时中只能归档 + 写入失败如实报错 + 孤儿排期无幽灵冲突）
 *   D 时间经验回流（真实耗时参考 + 显式采纳为下次默认 + 未计时不编造 + 来源擦除后不再召回）
 *
 * 运行：node scripts/verify-t1-time-plan-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const SCHEDULE_KEY = 'gp:action-schedule-v1';
const HINT_KEY = 'gp:action-estimate-hint-v1';
const LEDGER_KEY = 'gp:local-erasure-ledger-v1';
const HOUR_PX = 52; // TimePlanBoard: (60 / SLOT_MINUTES) * SLOT_HEIGHT

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function localDateKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function localInput(d, hour, minute) {
  return `${localDateKey(d)}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

async function invoke(app, channel, arg) {
  return app.evaluate(async ({ ipcMain, BrowserWindow }, opts) => {
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __missing: opts.channel };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    try {
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.stack) || e).slice(0, 500) };
    }
  }, { channel, arg: arg === undefined ? null : arg });
}

async function launch(ud, videoDir) {
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${ud}`, '--gp-storage-mode=file'],
    recordVideo: videoDir ? { dir: videoDir, size: { width: 1440, height: 900 } } : undefined,
  });
  const win = await app.firstWindow();
  win.on('console', (msg) => {
    if (msg.type() === 'warning' || msg.type() === 'error') console.log('[page:' + msg.type() + '] ' + msg.text().slice(0, 300));
  });
  win.on('pageerror', (err) => console.log('[pageerror] ' + String(err).slice(0, 300)));
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  return { app, win };
}

async function createAction(app, title, key) {
  const created = await invoke(app, CH_CMD, {
    command: 'CreateAction',
    scope: 'local',
    input: { title },
    idempotencyKey: key + '-create',
  });
  if (!created || created.ok !== true) throw new Error('CreateAction 失败: ' + JSON.stringify(created).slice(0, 300));
  return created.object.id;
}

async function completeActionBrief(app, actionId, key, note) {
  const r = await invoke(app, CH_CMD, {
    command: 'CompleteAction',
    scope: 'local',
    input: { completion_mode: 'brief', action_id: actionId, result_note: note },
    idempotencyKey: key + '-done',
  });
  if (!r || r.ok !== true) throw new Error('CompleteAction 失败: ' + JSON.stringify(r).slice(0, 300));
}

async function addReflection(app, actionId, key, content) {
  const r = await invoke(app, CH_CMD, {
    command: 'AddReflectionToCompletedAction',
    scope: 'local',
    input: {
      action_id: actionId, content, reflection_source: 'freeform',
      gap_reason: null, next_resolution: null,
    },
    idempotencyKey: key + '-reflection',
  });
  if (!r || r.ok !== true) throw new Error('AddReflectionToCompletedAction 失败: ' + JSON.stringify(r).slice(0, 300));
}

async function eraseAction(app, win, actionId, key) {
  const er = await invoke(app, CH_CMD, {
    command: 'RequestErasure', scope: 'local',
    input: {
      subject_ref: 'action:' + actionId, scope_kind: 'single_object',
      target_kinds: ['growth_object', 'content_body'], hard_delete: false,
      reason: 'T1 验收：来源擦除后时间经验不再参与召回',
    },
    idempotencyKey: key + '-erase',
  });
  const req = ((er && er.objects) || []).find((o) => o.type === 'erasure_request');
  if (!req) throw new Error('erasure_request 未生成: ' + JSON.stringify(er).slice(0, 200));
  // 请求还在 recorded：subject_ref 仍可识别。等本机把 request_id → action_id 记进账本，
  // 否则擦除完成后身份被治理自清理抹掉，就再也认不出该清哪条本机排期。
  await win.waitForFunction(({ ledgerKey, reqId }) => {
    try {
      const raw = JSON.parse(localStorage.getItem(ledgerKey) || 'null');
      return !!raw && Array.isArray(raw.targets) && raw.targets.some((t) => t.request_id === reqId);
    } catch { return false; }
  }, { ledgerKey: LEDGER_KEY, reqId: req.id }, { timeout: 20000 });
  const exec = await invoke(app, 'gp:data:execute-erasure', {
    requestId: req.id, confirmation: 'gp-erasure-confirm-v1', unmappedKeysPolicy: 'tombstone_all_confirmed',
  });
  if (!exec || exec.ok !== true) {
    throw new Error('execute-erasure 失败: ' + JSON.stringify(exec).slice(0, 300));
  }
  for (let i = 0; i < 60; i += 1) {
    const st = await invoke(app, 'gp:data:erasure-status', req.id);
    const rq = st && st.request;
    if (rq && rq.request_status === 'completed' && rq.bootstrap_decision === 'idle') break;
    if (i === 59) throw new Error('擦除未完成: ' + JSON.stringify(st).slice(0, 300));
    await sleep(500);
  }
  // 同页收敛：擦除完成后不重启，本机排期里就不应再有这条行动（由擦除收敛轮询完成）。
  await win.waitForFunction(({ scheduleKey, id }) => {
    try {
      const raw = JSON.parse(localStorage.getItem(scheduleKey) || 'null');
      return !raw || !raw.plans || !raw.plans[id];
    } catch { return false; }
  }, { scheduleKey: SCHEDULE_KEY, id: actionId }, { timeout: 20000 });
}

async function ledger(win) {
  return win.evaluate((key) => {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
  }, LEDGER_KEY);
}

async function session(win) {
  return win.evaluate(() => window.electronAPI.gpData.session());
}

/** 与 P7 一致：把 legacy 库离线晋升为 triple 权威库（擦除执行只在此模式可用）。 */
async function promoteToTripleInMain(ud, tmp) {
  const crypto = require('crypto');
  const growthDir = path.join(ud, 'growth-data');
  const Reader = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(tmp, 'staging-' + activationId.slice(0, 8));
  Reader.materializeBackfillStaging(growthDir, activationId, stagingDir);
  const resultFile = path.join(tmp, 'activation-' + activationId.slice(0, 8) + '.json');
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
    await sleep(500);
  }
  try { await app2.close(); } catch { /* 入口自行 quit */ }
  if (!fs.existsSync(resultFile)) throw new Error('激活入口 60s 内未写结果文件');
  const out = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  if (out.error) throw new Error('主进程激活失败: ' + out.error);
  if (out.status !== 'committed_restart_required') throw new Error('激活状态异常: ' + JSON.stringify(out));
}

function actionIn(s, id) {
  return ((s && s.projection && s.projection.objects) || []).find((o) => o.id === id) || null;
}

async function plans(win) {
  return win.evaluate((key) => {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
  }, SCHEDULE_KEY);
}

async function hints(win) {
  return win.evaluate((key) => {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
  }, HINT_KEY);
}

async function openNow(win) {
  await win.locator('.gp-nav-item[data-page="now"]').first().click();
  await win.locator('[data-testid="gp-time-plan"]').first().waitFor({ state: 'visible', timeout: 20000 });
}

async function schedule(win, title, startInput, minutes) {
  const row = win.locator('.gp-plan-unscheduled li').filter({ hasText: title }).first();
  await row.waitFor({ state: 'visible', timeout: 10000 });
  await row.getByRole('button', { name: '排期' }).click();
  const editor = win.locator('[data-testid="gp-time-plan-editor"]');
  await editor.waitFor({ state: 'visible', timeout: 5000 });
  await editor.locator('input[type="datetime-local"]').fill(startInput);
  await editor.locator('select').selectOption(String(minutes));
  await editor.getByRole('button', { name: /保存排期/ }).click();
  await editor.waitFor({ state: 'detached', timeout: 5000 });
}

/**
 * 把周/日视图滚动到「源块与目标 slot 都真实可见、且都能通过命中测试」的位置，再执行真实拖放。
 *
 * 为什么需要它：.gp-plan-grid-wrap 只有 620px 高，并且内部 .gp-plan-days / .gp-plan-allday
 * 是 sticky 表头。Playwright 的 dragTo 只保证元素自身在视口内，当目标 slot 落在 sticky 表头
 * 或页面 topbar 遮挡区时，命中测试命中的是表头而不是 slot，浏览器就一个拖放事件都不派发，
 * 拖动会静默无效（表现为计划时间原地不动，而不是报错）。
 */
async function dragPlanBlockTo(win, blockTestId, slotSelector) {
  const scan = await win.evaluate(({ testId, slotSel }) => {
    const wrap = document.querySelector('.gp-plan-grid-wrap');
    const block = document.querySelector(`[data-testid="${testId}"]`);
    const slot = document.querySelector(slotSel);
    if (!wrap || !block || !slot) {
      return { error: `missing wrap=${!!wrap} block=${!!block} slot=${!!slot}` };
    }
    const sticky = (document.querySelector('.gp-plan-days')?.getBoundingClientRect().height || 0)
      + (document.querySelector('.gp-plan-allday')?.getBoundingClientRect().height || 0);
    const hitName = (r) => {
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return el ? `${el.tagName}.${String(el.className).slice(0, 40)}` : 'null';
    };
    const probe = () => {
      const wrapRect = wrap.getBoundingClientRect();
      const slotHit = hitName(slot.getBoundingClientRect());
      const blockHit = hitName(block.getBoundingClientRect());
      return {
        scrollTop: Math.round(wrap.scrollTop),
        slotHit,
        blockHit,
        ok: /gp-plan-slot/.test(slotHit) && /gp-plan-block/.test(blockHit),
      };
    };

    // 以「目标 slot 中心落在可用区（表头之下、容器底之上）的不同高度」为候选滚动位置，
    // 逐个试探，取第一个源块与目标都通过命中测试的位置。
    const maxScroll = Math.max(0, wrap.scrollHeight - wrap.clientHeight);
    const base = wrap.scrollTop;
    const slotOffsetInContent = slot.getBoundingClientRect().top - wrap.getBoundingClientRect().top + base;
    const usableHeight = wrap.clientHeight - sticky;
    const candidates = [];
    for (const frac of [0.5, 0.35, 0.65, 0.2, 0.8, 0.1, 0.9]) {
      candidates.push(slotOffsetInContent - sticky - usableHeight * frac);
    }
    const tried = [];
    for (const candidate of candidates) {
      wrap.scrollTop = Math.max(0, Math.min(candidate, maxScroll));
      const state = probe();
      tried.push(state);
      if (state.ok) return { ok: true, scrollTop: state.scrollTop, tried };
    }
    wrap.scrollTop = base;
    return { ok: false, tried };
  }, { testId: blockTestId, slotSel: slotSelector });

  if (scan.error) throw new Error('拖放定位失败: ' + scan.error);
  if (!scan.ok) throw new Error('拖放定位失败：找不到源与目标同时可见的滚动位置 ' + JSON.stringify(scan.tried));

  await win.locator(`[data-testid="${blockTestId}"]`).first()
    .dragTo(win.locator(slotSelector).first());
}

/** 新建 + 刷新页面 + 排期：一次只让一件行动进入「还没排期」列表，避免 8 条上限截断。 */
async function createAndSchedule(app, win, title, key, startInput, minutes) {
  const id = await createAction(app, title, key);
  await win.reload();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  await openNow(win);
  await schedule(win, title, startInput, minutes);
  await sleep(300);
  return id;
}

async function importIcs(app, win, icsPath, sourceName) {
  await app.evaluate(async ({ dialog }, file) => {
    if (!global.__t1OriginalShowOpenDialog) global.__t1OriginalShowOpenDialog = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, icsPath);
  const select = win.locator('#gp-ics-select, [data-ics-add="1"]').first();
  await select.waitFor({ state: 'visible', timeout: 10000 });
  await select.click();
  await win.getByText(sourceName, { exact: false }).first().waitFor({ state: 'visible', timeout: 15000 });
}

async function openBlock(win, actionId) {
  const block = win.locator(`[data-testid="gp-plan-block-${actionId}"]`).first();
  await block.waitFor({ state: 'visible', timeout: 10000 });
  await block.click();
  const editor = win.locator('[data-testid="gp-time-plan-editor"]');
  await editor.waitFor({ state: 'visible', timeout: 5000 });
  return editor;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-t1-'));
  const ud = path.join(tmp, 'profile');
  fs.mkdirSync(ud, { recursive: true });
  const videoDir = path.join(tmp, 'video');
  fs.mkdirSync(videoDir, { recursive: true });

  const today = new Date();
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  const todayKey = localDateKey(today);
  const tomorrowKey = localDateKey(tomorrow);
  const titleA = 'T1 排期验证 A';
  const titleB = 'T1 排期验证 B';
  const icsTitle = '生活日程：牙医复诊';
  const icsNightTitle = '生活日程：夜班通勤';
  const icsPath = path.join(tmp, '生活日历.ics');
  const extStart = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 16, 0, 0, 0);
  const extEnd = new Date(extStart.getTime() + 60 * 60 * 1000);
  // 跨午夜日程：今天 23:00 → 次日 01:00（用于 B 的「外部 ICS 跨日冲突」）
  const nightStart = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 23, 0, 0, 0);
  const nightEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, 1, 0, 0, 0);
  const icsStamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  fs.writeFileSync(icsPath, [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//GrowthPartner//T1 Acceptance//CN',
    'BEGIN:VEVENT',
    'UID:t1-dentist@example.invalid',
    'DTSTAMP:' + icsStamp(new Date()),
    'DTSTART:' + icsStamp(extStart),
    'DTEND:' + icsStamp(extEnd),
    'SUMMARY:' + icsTitle,
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:t1-night-shift@example.invalid',
    'DTSTAMP:' + icsStamp(new Date()),
    'DTSTART:' + icsStamp(nightStart),
    'DTEND:' + icsStamp(nightEnd),
    'SUMMARY:' + icsNightTitle,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n'), 'utf8');

  let app = null;
  try {
    let ctx = await launch(ud, videoDir);
    app = ctx.app;
    let win = ctx.win;

    const idA = await createAction(app, titleA, 't1-a');
    const idB = await createAction(app, titleB, 't1-b');
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await openNow(win);

    ok('T1-1 今日页挂出时间规划区块', await win.locator('[data-testid="gp-time-plan"]').isVisible());
    ok('T1-2 默认周视图且日/周/月三视图可切换',
      (await win.locator('.gp-plan-segment button').count()) === 3
      && await win.locator('.gp-plan-grid-wrap--week').isVisible());
    ok('T1-3 尚未排期时本机覆盖层为空', (await plans(win)) === null);

    // ①b 真实 ICS 导入（原生文件对话框替换为隔离临时文件），时间规划应即时刷新来源。
    await importIcs(app, win, icsPath, '生活日历.ics');
    await win.locator('.gp-plan-segment button', { hasText: '月' }).click();
    const extChip = win.locator('.gp-plan-ext-chip').filter({ hasText: icsTitle }).first();
    await extChip.waitFor({ state: 'visible', timeout: 10000 });
    ok('T1-3b 已授权 ICS 生活日程进入时间规划且只读',
      (await extChip.getAttribute('draggable')) === null && (await extChip.innerText()).includes(icsTitle),
      await extChip.innerText());
    await win.locator('.gp-plan-segment button', { hasText: '周' }).click();

    // ② 真实排期
    await schedule(win, titleA, localInput(today, 10, 0), 60);
    const blockA = win.locator('.gp-plan-block').filter({ hasText: titleA }).first();
    await blockA.waitFor({ state: 'visible', timeout: 5000 });
    let file = await plans(win);
    ok('T1-4 排期写入本机覆盖层（行动本身不改）',
      file && file.schema === 'gp-action-schedule-v2'
      && file.plans[idA] && file.plans[idA].estimated_minutes === 60
      && file.plans[idA].started_at === null,
      JSON.stringify(file && file.plans[idA] || null).slice(0, 180));
    const stillPending = actionIn(await session(win), idA);
    ok('T1-5 只排期不推进行动状态（仍 pending）',
      !!stillPending && stillPending.action_status === 'pending');

    // ③ 拖动改期：10:00 → 15:30（尾段与 16:00 的 ICS 日程重叠）
    await dragPlanBlockTo(win, `gp-plan-block-${idA}`, `[data-slot="${todayKey}T15:30"]`);
    await sleep(500);
    file = await plans(win);
    const moved = new Date(file.plans[idA].planned_start);
    ok('T1-6 周视图拖动改期生效（10:00 → 15:30）', moved.getHours() === 15 && moved.getMinutes() === 30,
      'time=' + moved.getHours() + ':' + String(moved.getMinutes()).padStart(2, '0'));

    // ④ 冲突提示：行动互撞，且与 ICS 生活日程重叠。
    await schedule(win, titleB, localInput(today, 15, 30), 30);
    const conflict = win.locator('.gp-plan-conflicts');
    await conflict.waitFor({ state: 'visible', timeout: 5000 });
    const conflictText = await conflict.innerText();
    ok('T1-7 行动互撞并撞 ICS 日程 → 时间冲突点名三方',
      conflictText.includes(titleA) && conflictText.includes(titleB) && conflictText.includes(icsTitle),
      conflictText.replace(/\n/g, ' | ').slice(0, 260));

    // ⑤ 开始做
    await win.locator('.gp-plan-block').filter({ hasText: titleA }).first().click();
    const editor = win.locator('[data-testid="gp-time-plan-editor"]');
    await editor.waitFor({ state: 'visible', timeout: 5000 });
    await editor.getByRole('button', { name: '开始做' }).click();
    await editor.waitFor({ state: 'detached', timeout: 5000 });
    await sleep(400);
    file = await plans(win);
    ok('T1-8 点开始做 → 排期开始计时', !!file.plans[idA].started_at,
      'started=' + String(file.plans[idA].started_at) + ' plan=' + JSON.stringify(file.plans[idA]).slice(0, 160));
    let s = await session(win);
    ok('T1-9 点开始做 → 行动进入进行中', actionIn(s, idA)?.action_status === 'in-progress',
      'status=' + (actionIn(s, idA)?.action_status || 'missing'));
    // ⑥ 完成并结算实际用时
    // 进行中的行动在“正在做的事”里要先选一个出口（必要任务 / 只记录），才会出现“完成”。
    // 这块现在收在「更多安排」里，默认收起，先真实展开一次。
    {
      const box = win.locator('details.gp-now-details');
      if (await box.count() && !(await box.first().evaluate((node) => node.open))) {
        await box.first().locator('summary').click();
        await sleep(200);
      }
    }
    const exitButton = win.getByRole('button', { name: /先完成必要任务/ }).first();
    await exitButton.waitFor({ state: 'visible', timeout: 5000 });
    await exitButton.click();
    const completeDialogForDebug = win.getByRole('dialog', { name: '完成行动' });
    await completeDialogForDebug.waitFor({ state: 'visible', timeout: 5000 });
    const doneBtn = win.getByRole('button', { name: '直接完成' });
    await doneBtn.waitFor({ state: 'visible', timeout: 5000 });
    await doneBtn.click();
    const completeDialog = win.getByRole('dialog', { name: '完成行动' });
    try {
      await completeDialog.waitFor({ state: 'detached', timeout: 15000 });
    } catch { /* 后续断言会报告完成态 */ }
    await sleep(300);
    s = await session(win);
    ok('T1-10 完成提交后行动为 done', actionIn(s, idA)?.action_status === 'done',
      'status=' + (actionIn(s, idA)?.action_status || 'missing'));
    file = await plans(win);
    ok('T1-11 完成提交后才结算实际用时（不足一分钟按 1 分钟记，不显示 0）',
      Number.isInteger(file.plans[idA].actual_minutes) && file.plans[idA].actual_minutes >= 1,
      'actual=' + file.plans[idA].actual_minutes);
    const review = win.locator('[data-testid="gp-time-plan-review"]');
    await review.waitFor({ state: 'visible', timeout: 5000 });
    const reviewText = await review.innerText();
    ok('T1-12 计划与实际对照进入复盘区', reviewText.includes(titleA) && reviewText.includes('实际'),
      reviewText.replace(/\n/g, ' | ').slice(0, 220));

    // ⑥b 周复盘弹层也带上本机时间账（计划 vs 实际），而不是只在今日页显示
    await win.locator('[data-page="growth"]:visible').first().click();
    await win.getByRole('button', { name: '本周复盘' }).click();
    const weeklyReview = win.locator('[data-testid="gp-weekly-time-review"]');
    await weeklyReview.waitFor({ state: 'visible', timeout: 5000 });
    const weeklyText = await weeklyReview.innerText();
    ok('T1-12b 周复盘带上本周计划/实际对照', weeklyText.includes(titleA) && weeklyText.includes('计划') && weeklyText.includes('实际'),
      weeklyText.replace(/\n/g, ' | ').slice(0, 220));
    await win.locator('.gp-scrim').getByRole('button', { name: '×' }).click();
    await win.locator('[data-page="now"]:visible').first().click();

    // ⑦ 月/日视图仍能看到排期，且外部日程只读（无来源时只提示）
    await win.locator('.gp-plan-segment button', { hasText: '月' }).click();
    await win.locator('.gp-plan-month-grid').waitFor({ state: 'visible', timeout: 5000 });
    ok('T1-13 月视图渲染当月网格与排期', (await win.locator('.gp-plan-month-cell').count()) === 42);
    await win.locator('.gp-plan-segment button', { hasText: '日' }).click();
    await win.locator('.gp-plan-grid-wrap--day').waitFor({ state: 'visible', timeout: 5000 });
    ok('T1-14 日视图渲染当天的排期块', (await win.locator('.gp-plan-block').filter({ hasText: titleA }).count()) >= 1);
    const extNote = await win.locator('.gp-plan-note').count() ? await win.locator('.gp-plan-note').first().innerText() : '';
    ok('T1-15 外部日程缺省时如实提示、不阻塞排期',
      extNote === '' || /日程|来源/.test(extNote), extNote.slice(0, 120));

    await win.screenshot({ path: path.join(tmp, 'board-before-restart.png'), fullPage: true });

    // ⑧ 关闭后重启（同一隔离 profile）
    await app.close();
    app = null;
    ctx = await launch(ud, videoDir);
    app = ctx.app;
    win = ctx.win;
    await openNow(win);
    const reopened = win.locator('.gp-plan-block').filter({ hasText: titleA }).first();
    await reopened.waitFor({ state: 'visible', timeout: 10000 });
    file = await plans(win);
    ok('T1-16 重启后排期仍在（本机覆盖层随 profile 持久化）',
      !!file.plans[idA] && !!file.plans[idA].started_at && file.plans[idA].actual_minutes != null,
      JSON.stringify(file.plans[idA] || null).slice(0, 200));
    const review2 = await win.locator('[data-testid="gp-time-plan-review"]').innerText();
    ok('T1-17 重启后计划/实际对照仍可读', review2.includes(titleA), review2.replace(/\n/g, ' | ').slice(0, 200));
    s = await session(win);
    ok('T1-18 重启后行动数据完整（done 保留）', actionIn(s, idA)?.action_status === 'done');
    ok('T1-19 重启后本机排期不冒充业务台账（行动未新增/未复制）',
      ((s.projection && s.projection.objects) || []).filter((o) => o.id === idA).length === 1);

    // ICS 来源是主进程会话级的：冷重启后需要重新授权一次，A/B 段才有真实外部日程可对照。
    await importIcs(app, win, icsPath, '生活日历.ics');
    await sleep(400);

    /* ══════════════════════════════════════════════════════════════════
     * A. 月视图拖动真实可用（退回卡 A）
     * 真拖一次 + 读持久化 + 三视图同步 + 冷重启保持 + ICS 只读
     * ══════════════════════════════════════════════════════════════════ */
    const titleC = 'T1 月视图拖动 C';
    const idC = await createAndSchedule(app, win, titleC, 't1-c', localInput(today, 10, 0), 60);

    await win.locator('.gp-plan-segment button', { hasText: '月' }).click();
    await win.locator('.gp-plan-month-grid').waitFor({ state: 'visible', timeout: 5000 });
    const monthBlockC = win.locator(`[data-testid="gp-plan-block-${idC}"]`).first();
    await monthBlockC.waitFor({ state: 'visible', timeout: 10000 });
    ok('A1 月视图里的排期块可拖动（不再被紧凑模式锁死）',
      (await monthBlockC.getAttribute('draggable')) === 'true',
      'draggable=' + String(await monthBlockC.getAttribute('draggable')));
    // 真拖：今天 14 日 → 15 日（跨月也落在 42 格网格内）
    await monthBlockC.dragTo(win.locator(`.gp-plan-month-cell[data-date="${tomorrowKey}"]`));
    await sleep(500);
    file = await plans(win);
    const cStart = new Date(file.plans[idC].planned_start);
    ok('A2 月视图真拖后日期改变（14 日 → 15 日）',
      localDateKey(cStart) === tomorrowKey, 'date=' + localDateKey(cStart));
    ok('A3 拖动保留原时刻与预计耗时（10:00 / 60 分钟）',
      cStart.getHours() === 10 && cStart.getMinutes() === 0 && file.plans[idC].estimated_minutes === 60,
      `time=${cStart.getHours()}:${String(cStart.getMinutes()).padStart(2, '0')} minutes=${file.plans[idC].estimated_minutes}`);
    ok('A4 月视图里该排期已落到目标日格',
      (await win.locator(`.gp-plan-month-cell[data-date="${tomorrowKey}"] [data-testid="gp-plan-block-${idC}"]`).count()) === 1
      && (await win.locator(`.gp-plan-month-cell[data-date="${todayKey}"] [data-testid="gp-plan-block-${idC}"]`).count()) === 0);

    await win.locator('.gp-plan-segment button', { hasText: '周' }).click();
    await win.locator('.gp-plan-grid-wrap--week').waitFor({ state: 'visible', timeout: 5000 });
    ok('A5 周视图同步到新日期',
      (await win.locator(`.gp-plan-col[data-day="${tomorrowKey}"] [data-testid="gp-plan-block-${idC}"]`).count()) === 1);

    await win.locator('.gp-plan-segment button', { hasText: '日' }).click();
    await win.locator('.gp-plan-grid-wrap--day').waitFor({ state: 'visible', timeout: 5000 });
    await win.getByRole('button', { name: '下一段' }).click();
    await sleep(400);
    ok('A6 日视图（翻到次日）同步到新日期',
      (await win.locator(`[data-testid="gp-plan-block-${idC}"]`).count()) === 1);
    await win.locator('[data-testid="gp-time-plan"] button', { hasText: /^今天$/ }).click();
    await sleep(300);

    // ICS 外部日程在任何视图都保持只读（月视图 chip 也没有 draggable）
    await win.locator('.gp-plan-segment button', { hasText: '月' }).click();
    await win.locator('.gp-plan-month-grid').waitFor({ state: 'visible', timeout: 5000 });
    const chipDraggable = await win.locator('.gp-plan-ext-chip').evaluateAll(
      (els) => els.map((el) => el.getAttribute('draggable')),
    );
    ok('A7 ICS 外部日程在月视图仍只读（无可拖动句柄）',
      chipDraggable.length > 0 && chipDraggable.every((v) => v === null),
      JSON.stringify(chipDraggable).slice(0, 120));

    // 冷重启后日期保持
    await app.close();
    app = null;
    ctx = await launch(ud, videoDir);
    app = ctx.app;
    win = ctx.win;
    await openNow(win);
    file = await plans(win);
    ok('A8 冷重启后月视图拖动结果保持（日期仍是次日）',
      localDateKey(new Date(file.plans[idC].planned_start)) === tomorrowKey
      && file.plans[idC].estimated_minutes === 60,
      'date=' + localDateKey(new Date(file.plans[idC].planned_start)));

    // 会话级 ICS 来源随进程消失：冷重启后再授权一次，B 段才有真实外部日程可撞。
    await importIcs(app, win, icsPath, '生活日历.ics');
    await sleep(400);

    /* ══════════════════════════════════════════════════════════════════
     * B. 完整 00:00–24:00 时间轴（退回卡 B）
     * 05:30 位置正确 / 23:30→次日 00:30 跨两段 / 00:00 边界 / ICS 跨日冲突
     * ══════════════════════════════════════════════════════════════════ */
    ok('B1 时间轴覆盖完整 24 小时（00:00 与 23:00 刻度都在）',
      (await win.locator('.gp-plan-hour-label').count()) === 24
      && (await win.locator('.gp-plan-hour-label').first().innerText()).startsWith('00:00')
      && (await win.locator('.gp-plan-hour-label').last().innerText()).startsWith('23:00'));

    const titleD = 'T1 凌晨边界 D';
    const idD = await createAndSchedule(app, win, titleD, 't1-d', localInput(today, 5, 30), 60);
    await win.locator('.gp-plan-segment button', { hasText: '日' }).click();
    await win.locator('.gp-plan-grid-wrap--day').waitFor({ state: 'visible', timeout: 5000 });
    const blockD = win.locator(`[data-testid="gp-plan-block-${idD}"]`).first();
    await blockD.waitFor({ state: 'visible', timeout: 10000 });
    const dTop = await blockD.evaluate((el) => el.style.top);
    ok('B2 05:30 的排期画在 05:30 位置（不被贴到 07:00）',
      dTop === `${(5.5 * 60 / 60) * HOUR_PX}px`, 'top=' + dTop + ' expected=' + (5.5 * HOUR_PX) + 'px');

    const titleE = 'T1 跨午夜 E';
    const idE = await createAndSchedule(app, win, titleE, 't1-e', localInput(today, 23, 30), 60);
    await win.locator('.gp-plan-segment button', { hasText: '周' }).click();
    await win.locator('.gp-plan-grid-wrap--week').waitFor({ state: 'visible', timeout: 5000 });
    file = await plans(win);
    const eEnd = new Date(file.plans[idE].planned_end);
    ok('B3 23:30 起 60 分钟的结束时间落在次日 00:30',
      localDateKey(eEnd) === tomorrowKey && eEnd.getHours() === 0 && eEnd.getMinutes() === 30,
      'end=' + eEnd.toISOString());
    const eBlocks = win.locator(`[data-testid="gp-plan-block-${idE}"]`);
    ok('B4 跨午夜排期在两天各画一段（共两块）', (await eBlocks.count()) === 2, 'count=' + (await eBlocks.count()));
    const eTodayBlock = win.locator(`.gp-plan-col[data-day="${todayKey}"] [data-testid="gp-plan-block-${idE}"]`).first();
    const eTomorrowBlock = win.locator(`.gp-plan-col[data-day="${tomorrowKey}"] [data-testid="gp-plan-block-${idE}"]`).first();
    const eTodayTop = await eTodayBlock.evaluate((el) => el.style.top);
    const eTomorrowTop = await eTomorrowBlock.evaluate((el) => el.style.top);
    ok('B5 跨午夜两段位置正确（今天 23:30 = 1218.7px、次日 00:00 = 0px）',
      eTodayTop === `${(23.5 * HOUR_PX)}px` && eTomorrowTop === '0px',
      `today=${eTodayTop} tomorrow=${eTomorrowTop}`);
    ok('B6 跨午夜段标注「→次日」，不假装当天结束',
      (await eTodayBlock.innerText()).includes('→次日') && !(await eTomorrowBlock.innerText()).includes('→次日'),
      (await eTodayBlock.innerText()).replace(/\n/g, ' | ').slice(0, 80));

    const titleF = 'T1 零点边界 F';
    const idF = await createAndSchedule(app, win, titleF, 't1-f', localInput(tomorrow, 0, 0), 30);
    const blockF = win.locator(`.gp-plan-col[data-day="${tomorrowKey}"] [data-testid="gp-plan-block-${idF}"]`).first();
    await blockF.waitFor({ state: 'visible', timeout: 10000 });
    const fTop = await blockF.evaluate((el) => el.style.top);
    ok('B7 00:00 边界排期落在当天最顶端（top=0px）', fTop === '0px', 'top=' + fTop);

    const titleG = 'T1 跨日冲突 G';
    // 冲突提示最多列 3 条：先清掉 E/F 两条已验完的排期，避免把外部日程那条挤掉。
    for (const stale of [idE, idF]) {
      const ed = await openBlock(win, stale);
      await ed.locator('[data-testid="gp-plan-remove"]').click();
      await ed.waitFor({ state: 'detached', timeout: 5000 });
      await sleep(200);
    }
    const idG = await createAndSchedule(app, win, titleG, 't1-g', localInput(tomorrow, 0, 15), 30);
    const conflict2 = win.locator('[data-testid="gp-plan-conflicts"]');
    await conflict2.waitFor({ state: 'visible', timeout: 10000 });
    const conflict2Text = await conflict2.innerText();
    ok('B8 次日 00:15 的排期与跨午夜 ICS 日程重叠 → 冲突点名外部日程',
      conflict2Text.includes(icsNightTitle),
      conflict2Text.replace(/\n/g, ' | ').slice(0, 260));
    const gBlock = win.locator(`.gp-plan-col[data-day="${tomorrowKey}"] [data-testid="gp-plan-block-${idG}"]`).first();
    ok('B9 冲突块就地标记（is-conflict）',
      ((await gBlock.getAttribute('class')) || '').includes('is-conflict'));

    /* ══════════════════════════════════════════════════════════════════
     * C. 时间账生命周期与可信度（退回卡 C）
     * ══════════════════════════════════════════════════════════════════ */
    // C1 已结算行动进入历史查看态
    const settledEditor = await openBlock(win, idA);
    ok('C1 已结算排期进入历史查看态（data-locked=true）',
      (await settledEditor.getAttribute('data-locked')) === 'true');
    const settledButtons = {
      start: await settledEditor.locator('[data-testid="gp-plan-start"]').count(),
      remove: await settledEditor.locator('[data-testid="gp-plan-remove"]').count(),
      save: await settledEditor.locator('[data-testid="gp-plan-save"]').count(),
      correct: await settledEditor.locator('[data-testid="gp-plan-correct-save"]').count(),
    };
    ok('C2 历史查看态移除普通「开始做 / 移除排期 / 保存排期」，只留显式修正',
      settledButtons.start === 0 && settledButtons.remove === 0 && settledButtons.save === 0 && settledButtons.correct === 1,
      JSON.stringify(settledButtons));
    const detailText = await settledEditor.locator('[data-testid="gp-plan-detail"]').innerText();
    ok('C3 历史查看态展示计划/实际/偏差与行动出处',
      detailText.includes('计划') && detailText.includes('实际') && detailText.includes('偏差')
      && detailText.includes('出处：行动') && detailText.includes(titleA),
      detailText.replace(/\n/g, ' | ').slice(0, 220));
    ok('C4 已结算排期不可拖动改期（无 draggable）',
      (await win.locator(`[data-testid="gp-plan-block-${idA}"]`).first().getAttribute('draggable')) === 'false');

    // C5 修正必须写原因；写了原因才生效，且已结算数据不被普通编辑抹掉
    const beforeCorrection = (await plans(win)).plans[idA];
    await settledEditor.locator('[data-testid="gp-plan-form-reason"]').fill('');
    await settledEditor.locator('[data-testid="gp-plan-correct-save"]').click();
    await sleep(200);
    const reasonErr = await settledEditor.locator('[data-testid="gp-plan-form-error"]').innerText().catch(() => '');
    ok('C5 修正不留原因被拒（明确提示要写原因）',
      /原因/.test(reasonErr) && (await plans(win)).plans[idA].corrections === undefined,
      reasonErr.slice(0, 80));
    await settledEditor.locator('[data-testid="gp-plan-form-actual"]').fill('3');
    await settledEditor.locator('[data-testid="gp-plan-form-reason"]').fill('T1 验收：当时多做了两分钟');
    await settledEditor.locator('[data-testid="gp-plan-correct-save"]').click();
    await settledEditor.waitFor({ state: 'detached', timeout: 5000 });
    file = await plans(win);
    ok('C6 显式修正生效并留下修正记录（before/after 可回看）',
      file.plans[idA].actual_minutes === 3
      && Array.isArray(file.plans[idA].corrections) && file.plans[idA].corrections.length === 1
      && file.plans[idA].corrections[0].before.actual_minutes === beforeCorrection.actual_minutes
      && file.plans[idA].corrections[0].after.actual_minutes === 3,
      JSON.stringify(file.plans[idA].corrections || null).slice(0, 200));

    // C7 计时中不能静默移除，只能显式归档
    const titleH = 'T1 计时中归档 H';
    const idH = await createAndSchedule(app, win, titleH, 't1-h', localInput(today, 19, 0), 30);
    const editorH = await openBlock(win, idH);
    await editorH.getByRole('button', { name: '开始做' }).click();
    await editorH.waitFor({ state: 'detached', timeout: 10000 });
    await sleep(400);
    const runningEditor = await openBlock(win, idH);
    ok('C7 计时中的排期不给「移除排期」，只给显式归档',
      (await runningEditor.locator('[data-testid="gp-plan-remove"]').count()) === 0
      && (await runningEditor.locator('[data-testid="gp-plan-archive"]').count()) === 1);
    await runningEditor.locator('[data-testid="gp-plan-form-reason"]').fill('');
    await runningEditor.locator('[data-testid="gp-plan-archive"]').click();
    await sleep(200);
    const archiveErr = await runningEditor.locator('[data-testid="gp-plan-form-error"]').innerText().catch(() => '');
    ok('C8 归档不留原因被拒（不静默丢计时）',
      /原因/.test(archiveErr) && !!(await plans(win)).plans[idH],
      archiveErr.slice(0, 80));
    await runningEditor.locator('[data-testid="gp-plan-form-reason"]').fill('T1 验收：这件事不做了，保留已投入时间');
    await runningEditor.locator('[data-testid="gp-plan-archive"]').click();
    await runningEditor.waitFor({ state: 'detached', timeout: 5000 });
    file = await plans(win);
    ok('C9 归档后主表移除、归档表保留完整记录（含计时与原因）',
      !file.plans[idH]
      && Array.isArray(file.archive) && file.archive.some((e) => e.plan.action_id === idH && !!e.plan.started_at && e.reason.includes('保留已投入时间')),
      'archive=' + (file.archive || []).length);

    // C10 localStorage 写入失败不得假报保存成功
    const titleI = 'T1 写入失败 I';
    const idI = await createAction(app, titleI, 't1-i');
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await openNow(win);
    await win.evaluate((key) => {
      const proto = window.Storage.prototype;
      window.__t1OrigSetItem = proto.setItem;
      proto.setItem = function (k, v) {
        if (k === key) throw new Error('T1 模拟存储写满');
        return window.__t1OrigSetItem.call(this, k, v);
      };
    }, SCHEDULE_KEY);
    const rowI = win.locator('.gp-plan-unscheduled li').filter({ hasText: titleI }).first();
    await rowI.waitFor({ state: 'visible', timeout: 10000 });
    await rowI.getByRole('button', { name: '排期' }).click();
    const editorI = win.locator('[data-testid="gp-time-plan-editor"]');
    await editorI.waitFor({ state: 'visible', timeout: 5000 });
    await editorI.locator('input[type="datetime-local"]').fill(localInput(today, 21, 0));
    await editorI.locator('select').selectOption('30');
    await editorI.getByRole('button', { name: /保存排期/ }).click();
    await sleep(300);
    const writeErr = await editorI.locator('[data-testid="gp-plan-form-error"]').innerText().catch(() => '');
    const boardErr = await win.locator('[data-testid="gp-plan-error"]').innerText().catch(() => '');
    ok('C10 本机写入失败如实报错、不假装保存成功',
      /本机保存失败/.test(writeErr) && /本机保存失败/.test(boardErr)
      && !((await plans(win)) || {}).plans?.[idI]
      && (await editorI.isVisible()),
      'form=' + writeErr.slice(0, 40) + ' board=' + boardErr.slice(0, 40));
    await win.evaluate(() => { window.Storage.prototype.setItem = window.__t1OrigSetItem; });
    await editorI.locator('[data-testid="gp-plan-cancel"]').click();
    await editorI.waitFor({ state: 'detached', timeout: 5000 });

    // C11 行动消失后的孤儿排期不形成幽灵冲突
    const titleK = 'T1 孤儿排期 K';
    const idK = await createAndSchedule(app, win, titleK, 't1-k', localInput(today, 20, 0), 60);
    const ghostId = '00000000-0000-4000-8000-00000000dead';
    const ghostStart = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 20, 0, 0, 0);
    const ghostEnd = new Date(ghostStart.getTime() + 60 * 60 * 1000);
    await win.evaluate(({ key, ghost, start, end }) => {
      const raw = JSON.parse(localStorage.getItem(key) || 'null');
      raw.plans[ghost] = {
        action_id: ghost, planned_start: start, planned_end: end, estimated_minutes: 60,
        started_at: null, completed_at: null, actual_minutes: null, updated_at: new Date().toISOString(),
      };
      localStorage.setItem(key, JSON.stringify(raw));
    }, { key: SCHEDULE_KEY, ghost: ghostId, start: ghostStart.toISOString(), end: ghostEnd.toISOString() });
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await openNow(win);
    await sleep(600);
    const kClass = (await win.locator(`[data-testid="gp-plan-block-${idK}"]`).first().getAttribute('class')) || '';
    const conflict3 = await win.locator('[data-testid="gp-plan-conflicts"]').count()
      ? await win.locator('[data-testid="gp-plan-conflicts"]').innerText() : '';
    ok('C11 行动已不存在的孤儿排期不画、不产生幽灵冲突',
      !kClass.includes('is-conflict')
      && !conflict3.includes(titleK)
      && (await win.locator(`[data-testid="gp-plan-block-${ghostId}"]`).count()) === 0,
      'kClass=' + kClass + ' conflicts=' + conflict3.replace(/\n/g, ' | ').slice(0, 120));
    // 清掉注入的孤儿排期，后面的断言不再受它影响
    await win.evaluate(({ key, ghost }) => {
      const raw = JSON.parse(localStorage.getItem(key) || 'null');
      delete raw.plans[ghost];
      localStorage.setItem(key, JSON.stringify(raw));
    }, { key: SCHEDULE_KEY, ghost: ghostId });

    /* ══════════════════════════════════════════════════════════════════
     * D. 时间经验实际回流（退回卡 D，复用 P7 召回）
     * ══════════════════════════════════════════════════════════════════ */
    // D 准备①：A 已完成且有真实结算（60 分钟计划 / 3 分钟实际，来自 C6 修正）→ 补一条复盘
    await addReflection(app, idA, 't1-d-reflect-a',
      '数学建模作业先画变量关系图，再检验模型，最后写清楚假设。');
    const titleT = '完成数学建模作业的模型检验';
    const idT = await createAction(app, titleT, 't1-t');
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await openNow(win);
    await win.locator('#gp-recall-task-pick').selectOption(idT);
    const recallCard = win.locator('#gp-experience-recall');
    await recallCard.waitFor({ state: 'visible', timeout: 15000 });
    const timeRef = recallCard.locator('[data-testid="gp-experience-time-reference"]');
    ok('D1 命中有效历史行动且有真实结算耗时 → 给出可解释的时间参考',
      (await timeRef.count()) === 1
      && (await timeRef.getAttribute('data-actual-minutes')) === '3'
      && /上次类似的事计划 60 分钟、实际 3 分钟/.test(await timeRef.innerText()),
      (await timeRef.innerText().catch(() => '')).slice(0, 120));
    ok('D2 时间参考与出处行动同屏可查（点开出处能看到来源行动）',
      (await recallCard.innerText()).includes('来自行动')
      && (await recallCard.innerText()).includes(titleA),
      (await recallCard.innerText()).replace(/\n/g, ' | ').slice(0, 200));

    // D3 显式采纳参考耗时 → 只写本机默认值，不改行动、不建排期
    const beforeAdopt = await plans(win);
    await recallCard.locator('[data-testid="gp-experience-adopt-time"]').click();
    await sleep(300);
    const hintFile = await hints(win);
    s = await session(win);
    ok('D3 显式采纳只记「下次默认时长」，不改行动也不改排期',
      !!hintFile && !!hintFile.hints && !!hintFile.hints[idT]
      && hintFile.hints[idT].minutes >= 5
      && hintFile.hints[idT].source_action_id === idA
      && !(beforeAdopt && beforeAdopt.plans && beforeAdopt.plans[idT])
      && !((await plans(win)).plans || {})[idT]
      && actionIn(s, idT)?.action_status === 'pending'
      && actionIn(s, idT)?.estimated_cost == null,
      JSON.stringify((hintFile && hintFile.hints && hintFile.hints[idT]) || null).slice(0, 140));
    ok('D4 采纳后界面明确「已有的排期不会跟着改」',
      /已有的排期不会跟着改/.test(await recallCard.innerText()),
      (await recallCard.innerText()).replace(/\n/g, ' | ').slice(0, 160));

    // D3b 真实耗时低于排期下限：原始值与采用值都要说清，写进去的是下限而不是原文改写
    const d3bFloor = recallCard.locator('[data-testid="gp-experience-floor-note"]');
    ok('D3b 实际 3 分钟低于最短 5 分钟：界面同时说明原始值与采用值',
      (await d3bFloor.count()) === 1
      && /3 分钟/.test(await d3bFloor.innerText())
      && /5 分钟/.test(await d3bFloor.innerText())
      && hintFile.hints[idT].minutes === 5
      && hintFile.hints[idT].source_actual_minutes === 3,
      (await d3bFloor.innerText().catch(() => '')).slice(0, 180));

    // D3c 用户自己独立保存的排期优先于采纳的默认值（默认值只是编辑器缺省，不改已保存计划）
    const titleS = '完成数学建模作业的模型检验与灵敏度分析';
    const idS = await createAction(app, titleS, 't1-s');
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await openNow(win);
    await win.locator('#gp-recall-task-pick').selectOption(idS);
    const recallS = win.locator('#gp-experience-recall');
    await recallS.waitFor({ state: 'visible', timeout: 15000 });
    await recallS.locator('[data-testid="gp-experience-adopt-time"]').click();
    await sleep(300);
    await schedule(win, titleS, localInput(today, 21, 0), 25);
    file = await plans(win);
    const hintS = await hints(win);
    ok('D3c 用户独立保存的排期优先于采纳的默认值（S 保存 25 分钟，默认仍是 5）',
      file.plans[idS]?.estimated_minutes === 25 && hintS.hints[idS]?.minutes === 5,
      `plan=${file.plans[idS]?.estimated_minutes} hint=${hintS.hints[idS]?.minutes}`);

    // D5 未计时的来源行动不编造耗时
    const titleV = '整理英语单词卡片';
    const idV = await createAndSchedule(app, win, titleV, 't1-v', localInput(today, 18, 0), 30);
    await completeActionBrief(app, idV, 't1-v', '按主题分组整理完了。');
    await addReflection(app, idV, 't1-v', '英语单词卡片按主题分组，每天复习一组。');
    const titleW = '整理英语单词卡片第二轮';
    const idW = await createAction(app, titleW, 't1-w');
    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await openNow(win);
    file = await plans(win);
    ok('D5 未点开始就完成 → 排期里没有实际用时（不编造 0）',
      file.plans[idV] && file.plans[idV].actual_minutes == null && file.plans[idV].started_at == null,
      JSON.stringify(file.plans[idV] || null).slice(0, 160));
    await win.locator('#gp-recall-task-pick').selectOption(idW);
    const recallW = win.locator('#gp-experience-recall');
    await recallW.waitFor({ state: 'visible', timeout: 15000 });
    ok('D6 未计时的历史行动只召回经验、不显示任何耗时数字',
      (await recallW.locator('[data-testid="gp-experience-time-reference"]').count()) === 0
      && !/实际 \d+ 分钟/.test(await recallW.innerText()),
      (await recallW.innerText()).replace(/\n/g, ' | ').slice(0, 160));

    // D12 准备：一条与擦除无关的排期走普通归档（归档 ≠ 擦除，后面必须原样保留）。
    const titleR = '整理学期复盘的会议纪要';
    const idR = await createAndSchedule(app, win, titleR, 't1-r', localInput(today, 22, 0), 25);
    await win.locator(`[data-testid="gp-plan-block-${idR}"]`).first().click();
    const editorR = win.locator('[data-testid="gp-time-plan-editor"]');
    await editorR.waitFor({ state: 'visible', timeout: 5000 });
    await editorR.locator('[data-testid="gp-plan-start"]').click();
    await editorR.waitFor({ state: 'detached', timeout: 5000 });
    await sleep(400);
    await win.locator(`[data-testid="gp-plan-block-${idR}"]`).first().click();
    await editorR.waitFor({ state: 'visible', timeout: 5000 });
    await editorR.locator('[data-testid="gp-plan-form-reason"]').fill('这件事不做了，保留已投入的时间');
    await editorR.locator('[data-testid="gp-plan-archive"]').click();
    await editorR.waitFor({ state: 'detached', timeout: 5000 });
    await sleep(300);
    file = await plans(win);
    ok('D12 普通归档保留完整记录（不经过擦除账本）',
      (file.archive || []).some((e) => e.plan.action_id === idR && e.reason.includes('保留已投入的时间'))
      && !((await ledger(win))?.targets || []).some((t) => t.action_id === idR),
      JSON.stringify((file.archive || []).map((e) => e.plan.action_id)).slice(0, 160));

    // 无关对照：W 上一条与本轮无关的默认值 + K/V/W/S 的排期，擦除后必须原样保留
    await win.evaluate(({ key, id }) => {
      const raw = JSON.parse(localStorage.getItem(key) || 'null') || { schema: 'gp-action-estimate-hint-v1', hints: {} };
      raw.hints = raw.hints || {};
      raw.hints[id] = { minutes: 25, source_action_id: 'unrelated-action-id', at: new Date().toISOString() };
      localStorage.setItem(key, JSON.stringify(raw));
    }, { key: HINT_KEY, id: idW });
    const beforePurge = await plans(win);

    // D7 来源擦除后不再参与召回（擦除执行只在 triple 权威库上开放：先离线晋升，再冷重启）
    await app.close();
    app = null;
    await promoteToTripleInMain(ud, tmp);
    ctx = await launch(ud, videoDir);
    app = ctx.app;
    win = ctx.win;
    await openNow(win);
    await eraseAction(app, win, idA, 't1-d-erase-a');

    // D8 同页收敛：不重启，A 的排期（含实际用时与修正记录）与归档排期都应消失
    const samePage = await plans(win);
    const sameRaw = JSON.stringify(samePage || {});
    const hadReason = JSON.stringify(beforePurge.plans[idA]?.corrections || []).includes('当时多做了两分钟');
    ok('D8 擦除完成后同页即收敛：A 的排期、实际用时与修正记录一起清理',
      hadReason && !!samePage && !samePage.plans[idA]
      && !(samePage.archive || []).some((e) => e.plan.action_id === idA)
      && !sameRaw.includes('当时多做了两分钟'),
      `hadReason=${hadReason} rawHasReason=${sameRaw.includes('当时多做了两分钟')}`);

    // D9 同页收敛：A 自己的默认值、由 A 派生的默认值（T、S）都不再生效；无关默认值保留
    const sameHints = await hints(win);
    ok('D9 擦除完成后同页即收敛：A 派生或自身的默认时长清理，无关默认值保留',
      !!sameHints && !sameHints.hints[idA] && !sameHints.hints[idT] && !sameHints.hints[idS]
      && sameHints.hints[idW] && sameHints.hints[idW].minutes === 25
      && sameHints.hints[idW].source_action_id === 'unrelated-action-id',
      JSON.stringify(Object.keys((sameHints && sameHints.hints) || {})).slice(0, 160));

    // D10 编辑 B 的排期：不再带出已擦除来源的 5 分钟默认值，也没有经验参考说明
    await win.locator('.gp-plan-unscheduled li').filter({ hasText: titleT }).first()
      .getByRole('button', { name: '排期' }).click();
    const editorT = win.locator('[data-testid="gp-time-plan-editor"]');
    await editorT.waitFor({ state: 'visible', timeout: 5000 });
    const defaultT = await editorT.locator('select').inputValue();
    ok('D10 已擦除来源不再影响编辑器默认值（T 回到 30 分钟，无经验参考说明）',
      defaultT === '30' && (await editorT.locator('[data-testid="gp-plan-hint-note"]').count()) === 0,
      'default=' + defaultT);
    await editorT.locator('[data-testid="gp-plan-cancel"]').click();
    await editorT.waitFor({ state: 'detached', timeout: 5000 });

    await win.reload();
    await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
    await openNow(win);
    await win.locator('#gp-recall-task-pick').selectOption(idT);
    await sleep(1500);
    const d7Card = await win.locator('#gp-experience-recall').count();
    const d7Time = await win.locator('[data-testid="gp-experience-time-reference"]').count();
    s = await session(win);
    const d7Action = actionIn(s, idA);
    ok('D7 来源行动被擦除后不再召回（卡片消失，耗时参考一起消失）',
      d7Card === 0 && d7Time === 0,
      `card=${d7Card} time=${d7Time} action=${d7Action ? d7Action.status + '/' + d7Action.action_status : 'gone'}`);

    // D11 刷新后仍收敛，且无关排期逐字段未变
    const reloaded = await plans(win);
    const keepIds = Object.keys(beforePurge.plans || {}).filter((k) => k !== idA);
    const preserved = keepIds.every((k) => JSON.stringify(reloaded.plans?.[k]) === JSON.stringify(beforePurge.plans[k]));
    ok('D11 刷新后仍收敛，其余排期逐字段未变（S=25、K/V/W 原样）',
      !!reloaded && !reloaded.plans[idA]
      && !(reloaded.archive || []).some((e) => e.plan.action_id === idA)
      && preserved && reloaded.plans[idS]?.estimated_minutes === 25,
      `kept=${keepIds.length} preserved=${preserved}`);

    // D13 普通归档、无关默认值都不受擦除影响
    const reloadedArch = reloaded.archive || [];
    const keptR = reloadedArch.find((e) => e.plan.action_id === idR);
    ok('D13 普通归档不受擦除影响（R 的归档原因仍原文保留，归档条数不变）',
      !!keptR && keptR.reason === '这件事不做了，保留已投入的时间'
      && reloadedArch.length === (beforePurge.archive || []).length,
      `arch=${reloadedArch.length}/${(beforePurge.archive || []).length}`);

    // D14 冷重启：擦除效果不复活
    await app.close();
    app = null;
    ctx = await launch(ud, videoDir);
    app = ctx.app;
    win = ctx.win;
    await openNow(win);
    const cold = await plans(win);
    const coldHints = await hints(win);
    ok('D14 冷重启后擦除仍生效：A 排期、修正记录与 A 派生默认值都不复活',
      !!cold && !cold.plans[idA]
      && !(cold.archive || []).some((e) => e.plan.action_id === idA)
      && !coldHints.hints[idA] && !coldHints.hints[idT] && !coldHints.hints[idS]
      && coldHints.hints[idW]?.minutes === 25
      && !((await ledger(win))?.targets || []).some((t) => t.action_id === idA),
      JSON.stringify(Object.keys(coldHints.hints || {})).slice(0, 140));

    // D15 冷重启后打开 B 的编辑器：没有 A 的默认值，也没有经验参考说明
    await win.locator('.gp-plan-unscheduled li').filter({ hasText: titleT }).first()
      .getByRole('button', { name: '排期' }).click();
    const editorT2 = win.locator('[data-testid="gp-time-plan-editor"]');
    await editorT2.waitFor({ state: 'visible', timeout: 5000 });
    const coldDefault = await editorT2.locator('select').inputValue();
    ok('D15 冷重启后编辑器默认值仍为 30 分钟，且没有来自已擦除行动的经验参考说明',
      coldDefault === '30' && (await editorT2.locator('[data-testid="gp-plan-hint-note"]').count()) === 0,
      'default=' + coldDefault);
    await editorT2.locator('[data-testid="gp-plan-cancel"]').click();
    await editorT2.waitFor({ state: 'detached', timeout: 5000 });

    await win.screenshot({ path: path.join(tmp, 'board-rework.png'), fullPage: true });
    await win.screenshot({ path: path.join(tmp, 'board-after-restart.png'), fullPage: true });
    console.log('\nTMP=' + tmp);
    console.log(`VERIFY_T1_TIME_PLAN_PASS (${pass} assertions)`);
  } finally {
    if (app) { try { await app.close(); } catch { } }
  }
}

main().catch((e) => {
  console.error('VERIFY_T1_TIME_PLAN_FAIL');
  console.error(e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
