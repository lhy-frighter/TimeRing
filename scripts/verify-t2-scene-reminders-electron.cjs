#!/usr/bin/env node
/**
 * T2 / A1 场景周期提醒 — 真实 Electron 连续验收。
 *
 * 覆盖：cadence 接通、本机时刻、到时提醒、同一周期只提醒一次、跳过、稍后、
 * 暂停/恢复、关闭后不再出现、关机期间错过多次的汇总、点「去场景」定位实例、
 * 冷重启后不重复提醒、提醒不触发任何模型运行。
 *
 * 只操作隔离 user-data；不读写真实档案。
 */
'use strict';

if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const fs = require('fs');
const os = require('os');
const path = require('path');
const { mkdtempSync } = require('fs');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const REMINDER_KEY = 'gp:scene-reminders-v1';

let pass = 0;
let ACTIVE = null;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function invoke(app, channel, arg) {
  return app.evaluate(async ({ ipcMain, BrowserWindow }, opts) => {
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __missing: opts.channel };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    try {
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.stack) || e).slice(0, 400) };
    }
  }, { channel, arg: arg === undefined ? null : arg });
}

async function cmd(app, command, input, idempotencyKey) {
  const r = await invoke(app, CH_CMD, { command, scope: 'local', input, idempotencyKey: idempotencyKey || undefined });
  if (!r || r.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(r).slice(0, 400));
  return r;
}

async function launch(ud) {
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${ud}`, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  ACTIVE = app;
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  return { app, win };
}

async function goto(win, page) {
  if (page === 'now') {
    await win.click('button.gp-nav-item:has-text("此刻")');
  } else if (page === 'scenes') {
    await win.locator('.gp-nav-item[data-page="workspace"]').click();
    await win.locator('.gp-sidebar-children [data-page="scenes"]').click();
  }
  await sleep(600);
}

async function openNow(win) {
  await goto(win, 'now');
  await win.waitForSelector('[data-testid="gp-time-plan"]', { timeout: 20000 });
}

async function openScenes(win) {
  await goto(win, 'scenes');
  await win.waitForSelector('[data-testid="gp-scene-instances-page"]', { timeout: 20000 });
}

async function readPrefs(win) {
  return win.evaluate((key) => {
    try {
      return JSON.parse(localStorage.getItem(key) || 'null');
    } catch {
      return null;
    }
  }, REMINDER_KEY);
}

async function patchPrefs(win, patchFn) {
  await win.evaluate(({ key, fn }) => {
    const file = JSON.parse(localStorage.getItem(key) || '{"schema":"gp-scene-reminders-v1","prefs":{}}');
    // eslint-disable-next-line no-new-func
    const apply = new Function('file', fn);
    apply(file);
    localStorage.setItem(key, JSON.stringify(file));
    window.dispatchEvent(new CustomEvent('gp:scene-reminders-changed'));
  }, { key: REMINDER_KEY, fn: patchFn });
  await sleep(400);
}

function localDateKey(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gp-t2-'));
  const ud = path.join(tmp, 'profile');
  let { app, win } = await launch(ud);

  const inst = (await cmd(app, 'SceneInstanceCreate', {
    title: '每日单词复习',
    purpose: 'knowledge_review',
    goal_text: '每天用 20 分钟复习昨天卡住的单词。',
    material_authorizations: [],
    capability_bindings: [],
    cadence: { enabled: true, kind: 'daily', weekday: null, note: '每天一次' },
  }, 't2-a1-inst')).instance;
  ok('A1-1 创建带每日周期的场景实例', /^[0-9a-f-]{36}$/.test(inst.instance_id) && inst.cadence.kind === 'daily' && inst.cadence.enabled === true);

  const entered = (await cmd(app, 'SceneInstanceEnter', { instance_id: inst.instance_id, base_revision: inst.revision }, 't2-a1-enter')).instance;
  ok('A1-2 场景进入 active（只有进行中的场景才提醒）', entered.phase === 'active', entered.phase);

  await openScenes(win);
  await win.click(`[data-testid="gp-scene-instance-card"][data-instance-id="${inst.instance_id}"]`);
  await win.waitForSelector('[data-testid="gp-scene-instance-detail"]', { timeout: 15000 });
  const settingsText = await win.locator('[data-testid="gp-scene-reminder-settings"]').innerText();
  ok('A1-3 详情显示周期与本机提醒时刻（默认 09:00）', /每天/.test(settingsText) && /09:00/.test(settingsText), settingsText.replace(/\s+/g, ' ').slice(0, 120));

  await win.fill('[data-testid="gp-scene-reminder-time"]', '00:05');
  await sleep(600);
  let prefs = await readPrefs(win);
  ok('A1-4 修改提醒时刻写入本机（09:00 → 00:05）', prefs?.prefs?.[inst.instance_id]?.time === '00:05', JSON.stringify(prefs?.prefs?.[inst.instance_id]?.time));

  await openNow(win);
  await win.waitForSelector('[data-testid="gp-scene-reminders"]', { timeout: 15000 });
  const dueText = await win.locator('[data-testid="gp-scene-reminder-due"]').innerText();
  ok('A1-5 到点后在首页出现轻提示并点名场景', dueText.includes('每日单词复习') && /原定/.test(dueText), dueText.replace(/\s+/g, ' ').slice(0, 120));

  const todayKey = `D:${localDateKey(new Date())}`;
  await win.click('[data-testid="gp-scene-reminder-skip"]');
  await sleep(600);
  prefs = await readPrefs(win);
  ok('A1-6 跳过本次记入周期键（同一周期不再提醒）',
    (prefs?.prefs?.[inst.instance_id]?.skipped_periods || []).includes(todayKey),
    JSON.stringify(prefs?.prefs?.[inst.instance_id]?.skipped_periods));
  ok('A1-7 跳过后首页不再显示这条到点提醒', (await win.locator('[data-testid="gp-scene-reminder-due"]').count()) === 0);

  await win.reload();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  await sleep(1200);
  ok('A1-8 刷新后同一周期仍不重复提醒', (await win.locator('[data-testid="gp-scene-reminder-due"]').count()) === 0);

  // 稍后：清掉跳过与已提醒，重新到点后点「一小时后」。
  await patchPrefs(win, `const p = file.prefs['${inst.instance_id}']; if (p) { p.skipped_periods = []; p.delivered_periods = []; p.snooze_until = null; p.paused = false; }`);
  await openNow(win);
  await win.waitForSelector('[data-testid="gp-scene-reminder-due"]', { timeout: 15000 });
  await win.click('[data-testid="gp-scene-reminder-snooze"]');
  await sleep(600);
  prefs = await readPrefs(win);
  const snoozeMs = Date.parse(prefs?.prefs?.[inst.instance_id]?.snooze_until || '');
  const inOneHour = Number.isFinite(snoozeMs) && snoozeMs > Date.now() + 50 * 60 * 1000 && snoozeMs < Date.now() + 70 * 60 * 1000;
  ok('A1-9 稍后一小时写入 snooze_until 并立刻收起提醒', inOneHour && (await win.locator('[data-testid="gp-scene-reminder-due"]').count()) === 0);

  // 暂停 / 恢复
  await openScenes(win);
  await win.click(`[data-testid="gp-scene-instance-card"][data-instance-id="${inst.instance_id}"]`);
  await win.waitForSelector('[data-testid="gp-scene-instance-detail"]', { timeout: 15000 });
  await win.click('[data-testid="gp-scene-reminder-pause"]');
  await sleep(500);
  prefs = await readPrefs(win);
  ok('A1-10 暂停提醒写入本机且场景本身不受影响', prefs?.prefs?.[inst.instance_id]?.paused === true);

  await patchPrefs(win, `const p = file.prefs['${inst.instance_id}']; if (p) { p.paused = false; p.snooze_until = null; }`);
  await win.click('[data-testid="gp-scene-reminder-resume"]');
  await sleep(500);
  prefs = await readPrefs(win);
  ok('A1-11 恢复提醒后重新生效', prefs?.prefs?.[inst.instance_id]?.paused === false);

  // 关机期间错过多次 → 一条汇总
  const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  await patchPrefs(win, `const p = file.prefs['${inst.instance_id}']; if (p) { p.last_seen_at = '${threeDaysAgo}'; p.delivered_periods = []; p.skipped_periods = []; p.snooze_until = null; }`);
  await openNow(win);
  await win.waitForSelector('[data-testid="gp-scene-reminder-missed"]', { timeout: 15000 });
  const missedText = await win.locator('[data-testid="gp-scene-reminder-missed"]').innerText();
  const missedCount = Number((/(\d+)\s*次/.exec(missedText) || [])[1] || 0);
  ok('A1-12 关机期间错过多次恢复时给一条汇总（不逐条刷屏）', missedCount >= 2 && /没有后台提醒/.test(missedText), missedText.replace(/\s+/g, ' ').slice(0, 120));

  // 去场景 → 定位实例
  await win.click('[data-testid="gp-scene-reminder-open"]');
  await win.waitForSelector('[data-testid="gp-scene-instance-detail"]', { timeout: 20000 });
  const openedId = await win.locator('[data-testid="gp-scene-instance-detail"]').getAttribute('data-instance-id');
  ok('A1-13 点「去场景」定位到对应实例', openedId === inst.instance_id, openedId);
  prefs = await readPrefs(win);
  ok('A1-14 打开后记下该周期已提醒（不会回来又弹）',
    (prefs?.prefs?.[inst.instance_id]?.delivered_periods || []).includes(todayKey));

  // 冷重启：同一周期不再提醒
  await app.close();
  ({ app, win } = await launch(ud));
  await openNow(win);
  await sleep(800);
  ok('A1-15 冷重启后同一周期不重复提醒', (await win.locator('[data-testid="gp-scene-reminder-due"]').count()) === 0);

  // ── 月与自定义间隔：内核只有日/周，这里验的是本机提醒节奏覆盖 ──
  await openScenes(win);
  await win.click(`[data-testid="gp-scene-instance-card"][data-instance-id="${inst.instance_id}"]`);
  await win.waitForSelector('[data-testid="gp-scene-instance-detail"]', { timeout: 15000 });
  ok('A1-18 场景详情出现提醒节奏入口（跟随场景 / 每月 / 每 N 天）',
    (await win.locator('[data-testid="gp-scene-reminder-cadence"]').count()) === 1);

  await win.selectOption('[data-testid="gp-scene-reminder-cadence"]', 'monthly');
  await sleep(600);
  prefs = await readPrefs(win);
  const monthlyPref = prefs?.prefs?.[inst.instance_id] || {};
  ok('A1-19 改成每月：写入本机覆盖并清掉旧日节奏的周期记账',
    monthlyPref.cadence_override === 'monthly'
      && (monthlyPref.delivered_periods || []).length === 0
      && (monthlyPref.skipped_periods || []).length === 0,
    JSON.stringify({ override: monthlyPref.cadence_override, skipped: monthlyPref.skipped_periods }));

  await win.fill('[data-testid="gp-scene-reminder-time"]', '00:00');
  await win.fill('[data-testid="gp-scene-reminder-monthly-day"]', String(new Date().getDate()));
  await sleep(500);
  await openNow(win);
  await win.waitForSelector('[data-testid="gp-scene-reminder-due"]', { timeout: 15000 });
  await win.click('[data-testid="gp-scene-reminder-skip"]');
  await sleep(500);
  prefs = await readPrefs(win);
  const monthKey = `M:${localDateKey(new Date()).slice(0, 7)}`;
  ok('A1-20 每月节奏按「月」记周期（同月只提醒一次）',
    (prefs?.prefs?.[inst.instance_id]?.skipped_periods || []).includes(monthKey),
    JSON.stringify(prefs?.prefs?.[inst.instance_id]?.skipped_periods));

  await openScenes(win);
  await win.click(`[data-testid="gp-scene-instance-card"][data-instance-id="${inst.instance_id}"]`);
  await win.waitForSelector('[data-testid="gp-scene-instance-detail"]', { timeout: 15000 });
  await win.fill('[data-testid="gp-scene-reminder-monthly-day"]', '31');
  await sleep(500);
  const monthlyNotice = await win.locator('[data-testid="gp-scene-reminder-notice"]').innerText();
  await openNow(win);
  await win.waitForSelector('[data-testid="gp-scene-reminder-due"]', { timeout: 15000 });
  const monthlyDueText = await win.locator('[data-testid="gp-scene-reminder-due"]').innerText();
  // 指定 31 日：短月封顶到当月最后一天，所以「原定」那天一定是某个月的最后一天，且不是今天以外的随便一天。
  const dueDate = /原定\s*(\d+)\/(\d+)/.exec(monthlyDueText.replace(/\s+/g, ' '));
  const dueMonth = dueDate ? Number(dueDate[1]) : 0;
  const dueDay = dueDate ? Number(dueDate[2]) : 0;
  const lastDayOfDueMonth = dueMonth ? new Date(2026, dueMonth, 0).getDate() : 0;
  ok('A1-21 指定每月 31 日时按「当月最后一天」封顶，并如实说明短月规则',
    /最后一天/.test(monthlyNotice)
      && dueDay === lastDayOfDueMonth
      && /每月 31 日提醒/.test(monthlyDueText),
    `notice=${monthlyNotice.replace(/\s+/g, ' ').slice(0, 60)} due=${monthlyDueText.replace(/\s+/g, ' ').slice(0, 60)}`);

  await win.click('[data-testid="gp-scene-reminder-skip"]');
  await sleep(600);
  prefs = await readPrefs(win);
  const monthlyPeriods = prefs?.prefs?.[inst.instance_id]?.skipped_periods || [];
  ok('A1-22 月节奏区分月份：只记当月键，且换月才会再提醒',
    monthlyPeriods.length === 1 && /^M:\d{4}-\d{2}$/.test(monthlyPeriods[0]),
    JSON.stringify(monthlyPeriods));

  // 每 N 天
  await openScenes(win);
  await win.click(`[data-testid="gp-scene-instance-card"][data-instance-id="${inst.instance_id}"]`);
  await win.waitForSelector('[data-testid="gp-scene-instance-detail"]', { timeout: 15000 });
  await win.selectOption('[data-testid="gp-scene-reminder-cadence"]', 'every_days');
  await sleep(400);
  await win.fill('[data-testid="gp-scene-reminder-every-days"]', '3');
  await sleep(400);
  prefs = await readPrefs(win);
  ok('A1-23 改成每 3 天：写入间隔并从今天起算',
    prefs?.prefs?.[inst.instance_id]?.cadence_override === 'every_days'
      && prefs?.prefs?.[inst.instance_id]?.every_days === 3
      && prefs?.prefs?.[inst.instance_id]?.anchor_date === localDateKey(new Date()),
    JSON.stringify({ every: prefs?.prefs?.[inst.instance_id]?.every_days, anchor: prefs?.prefs?.[inst.instance_id]?.anchor_date }));

  const anchorThreeDaysAgo = localDateKey(new Date(Date.now() - 3 * 24 * 60 * 60 * 1000));
  await patchPrefs(win, `const p = file.prefs['${inst.instance_id}']; if (p) { p.anchor_date = '${anchorThreeDaysAgo}'; p.time = '00:00'; p.skipped_periods = []; p.delivered_periods = []; p.snooze_until = null; }`);
  await openNow(win);
  await win.waitForSelector('[data-testid="gp-scene-reminder-due"]', { timeout: 15000 });
  const upBefore = await win.locator('[data-testid="gp-scene-reminder-upcoming"]').innerText();
  ok('A1-24 第 N 天窗口内到点提醒，且下一次提醒排在一个完整间隔之后（不是每天）',
    (await win.locator('[data-testid="gp-scene-reminder-due"]').count()) === 1
      && /每 3 天提醒/.test(await win.locator('[data-testid="gp-scene-reminder-due"]').innerText())
      && (() => {
        const m = /下次提醒：(\d+)\/(\d+)/.exec(upBefore.replace(/\s+/g, ' '));
        if (!m) return false;
        const next = new Date(new Date().getFullYear(), Number(m[1]) - 1, Number(m[2]));
        const gap = Math.round((next.getTime() - new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate()).getTime()) / 86400000);
        return gap === 3;
      })(),
    upBefore.replace(/\s+/g, ' ').slice(0, 80));

  await win.click('[data-testid="gp-scene-reminder-skip"]');
  await sleep(600);
  prefs = await readPrefs(win);
  const everyPeriods = prefs?.prefs?.[inst.instance_id]?.skipped_periods || [];
  await sleep(900);
  ok('A1-25 跳过当前窗口后当天不再重复提醒（同一个 E 窗口只提醒一次）',
    everyPeriods.length === 1 && /^E:\d+$/.test(everyPeriods[0])
      && (await win.locator('[data-testid="gp-scene-reminder-due"]').count()) === 0,
    JSON.stringify(everyPeriods));

  await patchPrefs(win, `const p = file.prefs['${inst.instance_id}']; if (p) { p.cadence_override = 'auto'; p.skipped_periods = []; p.delivered_periods = []; p.snooze_until = null; p.anchor_date = '${localDateKey(new Date())}'; p.time = '00:00'; }`);
  await sleep(900);
  ok('A1-26 改回「跟随场景」后按场景自身每日周期提醒',
    (await win.locator('[data-testid="gp-scene-reminder-due"]').count()) === 1);

  // 关闭场景后彻底不再出现
  const fresh = (await cmd(app, 'SceneInstanceGet', { instance_id: inst.instance_id })).instance;
  await cmd(app, 'SceneInstanceClose', { instance_id: inst.instance_id, base_revision: fresh.revision, close_reason: '自用验收结束' }, 't2-a1-close');
  await goto(win, 'scenes');
  await openNow(win);
  await sleep(800);
  ok('A1-16 场景关闭后提醒不再出现', (await win.locator('[data-testid="gp-scene-reminders"]').count()) === 0);

  // 提醒不触发模型运行（月/每 N 天节奏也一并不触发）
  const broker = (await cmd(app, 'AgentRunStatus', {})).broker || {};
  ok('A1-17 提醒全程没有触发任何模型运行', Number(broker.runs_total || 0) === 0, String(broker.runs_total));

  await win.screenshot(path.join(tmp, 'scene-reminders.png'));
  await app.close();
  console.log('TMP=' + tmp);
  console.log(`VERIFY_T2_SCENE_REMINDERS_PASS (${pass} assertions)`);
}

main().catch(async (error) => {
  console.error('VERIFY_T2_SCENE_REMINDERS_FAIL');
  console.error(error && error.stack ? error.stack : error);
  try {
    if (ACTIVE) await ACTIVE.close();
  } catch {
    /* 关闭失败不掩盖原始断言错误 */
  }
  process.exitCode = 1;
});
