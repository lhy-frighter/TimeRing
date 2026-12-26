'use strict';

/**
 * 回归：从「我的 → TimeRing MCP」的空态走到「排期 → 勾选 → 客户端读到」。
 *
 * 用户报告（2026-12-17）：面板只说「先去此刻排个时间」，但时间规划卡片在「此刻」页
 * 最底部（在「回看与前瞻」之后），实际找不到入口；也没有任何地方解释「排期」是什么。
 *
 * 本脚本走的就是那条真实路径，不手工 setItem 冒充产品写回：
 *   空态 → 点「去「此刻」排期」→ 真的滚到 gp-time-plan 并短暂描边
 *   → 用编辑器排期 → 回面板出现可勾选项 → 开启共享 + 勾选
 *   → 真实 HTTP JSON-RPC 查询拿到这条排期，且未勾选的那条不出现。
 *
 * 运行：node scripts/verify-go-schedule-electron.cjs
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { mkdtempSync } = require('fs');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const SCHEDULE_KEY = 'gp:action-schedule-v1';
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

let passed = 0;
function ok(name, cond, extra) {
  if (cond) { passed += 1; console.log('[PASS] ' + name + (extra ? ' :: ' + extra : '')); }
  else { throw new Error('[FAIL] ' + name + (extra ? ' :: ' + extra : '')); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function invoke(app, channel, arg) {
  return app.evaluate(async ({ ipcMain, BrowserWindow }, opts) => {
    const handler = ipcMain._invokeHandlers.get(opts.channel);
    if (!handler) return { __missing: opts.channel };
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    try { return await handler({ sender: wc }, opts.arg); } catch (e) { return { __threw: String((e && e.message) || e) }; }
  }, { channel, arg: arg === undefined ? null : arg });
}

async function cmd(app, command, input, key) {
  const r = await invoke(app, CH_CMD, { command, scope: 'local', input, idempotencyKey: key });
  if (!r || r.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(r).slice(0, 300));
  return r;
}

function idOf(result, type) {
  const list = (result && result.objects) || [];
  const hit = list.find((o) => o && o.type === type);
  if (hit) return hit.id;
  if (result && result.object && result.object.id) return result.object.id;
  return null;
}

async function launch(ud) {
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, '--gp-user-data=' + ud, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  return { app, win };
}

function localInput(hour, minute) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

async function openMcpPanel(win) {
  await win.locator('button.gp-sidebar-profile').first().click();
  await win.waitForSelector('[data-testid="gp-profile-page"]', { timeout: 15000 });
  const tab = await win.$('[data-testid="gp-profile-tab-model-data"]');
  if (tab) await tab.click();
  await win.waitForSelector('[data-testid="gp-mcp-panel"]', { timeout: 15000 });
  await sleep(400);
}

async function mcpCall(endpoint, token) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'timering_today', arguments: {} } }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function viewOf(result) {
  return (result.body && result.body.result && result.body.result.structuredContent) || null;
}

/** 等到客户端看到非空列表（发布靠 MCP_SHARING_EVENT 即时推 + 10s 心跳兜底）。 */
async function waitForItems(endpoint, token, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = viewOf(await mcpCall(endpoint, token));
    if (last && Array.isArray(last.items) && last.items.length > 0) return last;
    await sleep(600);
  }
  return last;
}

async function plans(win) {
  return win.evaluate((key) => {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
  }, SCHEDULE_KEY);
}

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gp-gosched-'));
  const ud = path.join(tmp, 'profile');
  console.log('TMP=' + tmp);

  const { app, win } = await launch(ud);
  const pageErrors = [];
  win.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));

  // 种两条今天可排期的行动：一条后面排期并共享，一条只作对照（不共享）。
  const shareTitle = '排期入口回归 · 要共享的这条';
  const otherTitle = '排期入口回归 · 不共享的对照';
  const a = await cmd(app, 'CreateAction', { title: shareTitle, action_kind: 'task', execution_mode: 'self' }, 'gosched-a');
  const b = await cmd(app, 'CreateAction', { title: otherTitle, action_kind: 'task', execution_mode: 'self' }, 'gosched-b');
  const idA = idOf(a, 'action');
  const idB = idOf(b, 'action');
  if (!idA || !idB) throw new Error('CreateAction 未返回 action id');

  await win.reload();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });

  // ── 1) 空态：说清「排期」是什么，并给出真正的入口 ──
  await openMcpPanel(win);
  const empty = win.locator('[data-testid="gp-mcp-empty"]');
  ok('G1 还没排期时面板显示空态', (await empty.count()) === 1, (await empty.innerText()).replace(/\s+/g, ' ').slice(0, 80));
  const emptyText = (await empty.innerText()).replace(/\s+/g, ' ');
  ok('G2 空态解释了排期是什么（不再只丢一句「先去排期」）', /排期 = 给一条行动指定/.test(emptyText), emptyText.slice(0, 120));
  const goBtn = win.locator('[data-testid="gp-mcp-go-schedule"]');
  ok('G3 空态里有「去「此刻」排期」按钮', (await goBtn.count()) === 1, '');

  // ── 2) 点按钮：真的到达时间规划卡片，并且被描边定位 ──
  await goBtn.click();
  const board = win.locator('[data-testid="gp-time-plan"]');
  await board.waitFor({ state: 'visible', timeout: 20000 });
  ok('G4 点「去排期」跳到「此刻」页的时间规划卡片', (await board.count()) === 1, '');
  const focused = await board.getAttribute('data-focused');
  ok('G5 落点被短暂描边标记（data-focused=1）', focused === '1', String(focused));

  // 卡片原本在页面很下面（在「回看与前瞻」之后），跳转后应真的贴到视口上方。
  // 注意：「此刻」页的滚动发生在应用内部的滚动容器里，window.scrollY 始终为 0，
  // 所以这里只看卡片自己的几何位置，不看 window.scrollY。
  await sleep(900);
  const inView = await board.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: window.innerHeight };
  });
  ok(
    'G6 卡片被滚到视口上方（不是停在页面很下面）',
    inView.top >= -4 && inView.top < inView.vh * 0.5 && inView.bottom > 0,
    JSON.stringify(inView),
  );

  const unscheduled = win.locator('.gp-plan-unscheduled li');
  ok('G7 「还没排期的行动」里能看到刚种的行动', (await unscheduled.count()) >= 2, String(await unscheduled.count()));

  // ── 3) 用产品自己的编辑器排期（不手工写 localStorage） ──
  const row = unscheduled.filter({ hasText: shareTitle }).first();
  await row.waitFor({ state: 'visible', timeout: 10000 });
  await row.getByRole('button', { name: '排期' }).click();
  const editor = win.locator('[data-testid="gp-time-plan-editor"]');
  await editor.waitFor({ state: 'visible', timeout: 5000 });
  await editor.locator('input[type="datetime-local"]').fill(localInput(10, 0));
  await editor.locator('select').selectOption('30');
  await editor.getByRole('button', { name: /保存排期/ }).click();
  await editor.waitFor({ state: 'detached', timeout: 5000 });
  await sleep(400);
  const written = await plans(win);
  const planA = written && written.plans ? written.plans[idA] : null;
  // planned_start 落盘是 UTC ISO（10:00 +08:00 → 02:00Z），断言要按本地时间比，不能按字符串比。
  const startLocal = planA && planA.planned_start ? new Date(planA.planned_start) : null;
  ok(
    'G8 排期写进本机（本地 10:00 起 30 分钟）',
    !!planA && planA.estimated_minutes === 30 && !!startLocal && startLocal.getHours() === 10 && startLocal.getMinutes() === 0,
    JSON.stringify(planA && { s: planA.planned_start, e: planA.planned_end, m: planA.estimated_minutes }),
  );
  // 描边只是「落点提示」，2.4s 后应自行消失，不长期挂在页面上。
  let focusedCleared = false;
  for (let i = 0; i < 20; i += 1) {
    if ((await board.getAttribute('data-focused')) === null) { focusedCleared = true; break; }
    await sleep(300);
  }
  ok('G9 描边提示会自行移除（不长期挂在页面上）', focusedCleared, '');

  // ── 4) 回面板：空态消失，出现可勾选的排期 ──
  await openMcpPanel(win);
  const rows = win.locator('[data-testid^="gp-mcp-row-"]');
  await rows.first().waitFor({ state: 'visible', timeout: 15000 });
  ok('G10 排期后回面板，空态变成 1 条可勾选排期', (await rows.count()) === 1 && (await win.locator('[data-testid="gp-mcp-empty"]').count()) === 0, String(await rows.count()));

  // ── 5) 开启共享 + 只勾这一条 → 客户端读到它，对照组不出现 ──
  await win.locator('[data-testid="gp-mcp-toggle"]').click();
  await win.waitForSelector('[data-testid="gp-mcp-endpoint"]', { timeout: 15000 });
  const endpoint = (await win.locator('[data-testid="gp-mcp-endpoint"]').innerText()).trim();
  const token = (await win.locator('[data-testid="gp-mcp-token"]').innerText()).trim();
  await win.locator(`[data-testid="gp-mcp-check-${idA}"]`).click();
  await sleep(600);

  const view = await waitForItems(endpoint, token, 20000);
  const items = (view && view.items) || [];
  ok('G11 客户端通过真实 HTTP 读到这条排期', items.length === 1 && items[0].planned_minutes === 30, JSON.stringify(items).slice(0, 200));
  ok(
    'G12 只返回被勾选的那条（对照行动没有泄漏）',
    items.length === 1 && !items.some((it) => String(it.title || '').includes('对照')),
    JSON.stringify(items.map((it) => it.title)),
  );

  ok('G13 全流程没有把异常抛到页面', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 160));

  await app.close();
  console.log(`VERIFY_GO_SCHEDULE_PASS (${passed} assertions)`);
  console.log('TMP=' + tmp);
}

main().catch((err) => {
  console.log('VERIFY_GO_SCHEDULE_FAIL');
  console.log(err && err.stack);
  process.exitCode = 1;
});
