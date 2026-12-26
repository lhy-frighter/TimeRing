'use strict';

/**
 * TimeRing MCP · 真实 Electron 端到端验收。
 *
 * 覆盖卡片 01「一次性验收」的桌面侧与客户端侧（真实 HTTP JSON-RPC，不 mock）：
 *  1) 默认关闭、未开启时发布被拒；
 *  2) 逐条勾选共享（两条今日排期只共享一条），客户端只看到被勾选那条；
 *  3) 用界面改期后，下一次查询与桌面一致；
 *  4) 撤回共享后返回明确「今天没有共享的排期」；
 *  5) 撤销配对后客户端连接失败；
 *  6) 冷重启后默认关闭、临时授权清空、需要重新开启；
 *  7) 结果里不含行动正文；面板如实说明外部模型与设备级范围。
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const { mkdtempSync } = require('fs');
const { spawn } = require('child_process');
const { _electron: electron } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

let passed = 0;
function ok(name, cond, extra) {
  if (cond) { passed += 1; console.log('[PASS] ' + name + (extra ? ' :: ' + extra : '')); }
  else { throw new Error('[FAIL] ' + name + (extra ? ' :: ' + extra : '')); }
}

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
  if (result && result.record && result.record.id) return result.record.id;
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
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(hour)}:${pad(minute)}`;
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

async function openMcpPanel(win) {
  await win.locator('button.gp-sidebar-profile').first().click();
  await win.waitForSelector('[data-testid="gp-profile-page"]', { timeout: 15000 });
  await win.locator('[data-testid="gp-profile-tab-model-data"]').click();
  await win.waitForSelector('[data-testid="gp-mcp-panel"]', { timeout: 15000 });
}

async function mcpCall(endpoint, token, args) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'timering_today', arguments: args || {} } }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function viewOf(result) {
  return (result.body && result.body.result && result.body.result.structuredContent) || null;
}

/** 独立协议客户端：真实子进程跑 scripts/mcp-client-probe.cjs，令牌走环境变量。 */
function runProbe(endpoint, token) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-client-probe.cjs'), '--url', endpoint, '--json'], {
      cwd: ROOT,
      env: { ...process.env, TIMERING_MCP_TOKEN: token },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('error', (e) => resolve({ code: 99, out: String(e && e.message), err: '' }));
    child.on('close', (code) => resolve({ code: typeof code === 'number' ? code : 99, out: out.trim(), err: err.trim() }));
  });
}

async function runProbeUnknownTool(endpoint, token) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'timering_propose_action', arguments: {} } }),
  });
  return JSON.parse(await res.text());
}

/**
 * 等产品自己的心跳把快照推上去（渲染端 10s 一次），不靠测试替它发布。
 * 返回「可用视图」；超时返回最后一次结果（可能是不可用错误）。
 */
async function waitForView(endpoint, token, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = viewOf(await mcpCall(endpoint, token));
    if (last && Array.isArray(last.items)) return last;
    await new Promise((r) => setTimeout(r, 700));
  }
  return last;
}

const BODY_MARKER = '这次只写给自己看的正文标记XYZ';
let runningApp = null;

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gp-mcp-'));
  const ud = path.join(tmp, 'profile');
  console.log('TMP=' + tmp);

  const first = await launch(ud);
  runningApp = first.app;
  let app = first.app;
  let win = first.win;

  // 播种两条今日行动，用真实排期面板写时间（不用手工 setItem 冒充产品写回）
  const aTitle = 'TimeRing MCP 实验课复盘';
  const bTitle = 'TimeRing MCP 不共享的对照任务';
  const a = await cmd(app, 'CreateAction', { title: aTitle, description: BODY_MARKER, action_kind: 'task', execution_mode: 'self' }, 'mcp-seed-a');
  const b = await cmd(app, 'CreateAction', { title: bTitle, action_kind: 'task', execution_mode: 'self' }, 'mcp-seed-b');
  const idA = idOf(a, 'action');
  const idB = idOf(b, 'action');
  await win.reload();
  await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
  await openNow(win);
  await schedule(win, aTitle, localInput(10, 0), 30);
  await schedule(win, bTitle, localInput(11, 0), 30);

  // E1 未开启时发布被拒（不能靠渲染端偷偷发布）
  const gated = await invoke(app, 'gp:mcp:publish', { time_zone: 'Asia/Shanghai', plans: [] });
  ok('E1 未开启共享时发布被拒绝', gated && gated.ok === false && gated.code === 'ERR_MCP_DISABLED', JSON.stringify(gated).slice(0, 120));

  await openMcpPanel(win);
  const stateText = (await win.locator('[data-testid="gp-mcp-state"]').innerText()).trim();
  const enabledAttr = await win.locator('[data-testid="gp-mcp-panel"]').getAttribute('data-enabled');
  ok('E2 入口默认关闭', /默认关闭/.test(stateText) && enabledAttr === '0', `${stateText}/${enabledAttr}`);

  const boundary = (await win.locator('[data-testid="gp-mcp-boundary"]').innerText()).replace(/\s+/g, ' ');
  const scopeNote = (await win.locator('[data-testid="gp-mcp-scope-note"]').innerText()).replace(/\s+/g, ' ');
  ok('E3 如实说明边界（只读、默认关闭、设备级、外部模型）', /只读/.test(boundary) && /默认关闭/.test(boundary), boundary.slice(0, 60));
  ok('E4 说明设备级范围与已发出内容不可收回', /设备级/.test(scopeNote) && /外部模型/.test(scopeNote) && /无法保证收回/.test(scopeNote), scopeNote.slice(0, 80));

  // 开启共享
  await win.locator('[data-testid="gp-mcp-toggle"]').click();
  await win.waitForSelector('[data-testid="gp-mcp-token"]', { timeout: 15000 });
  const token = (await win.locator('[data-testid="gp-mcp-token"]').innerText()).trim();
  const endpoint = (await win.locator('[data-testid="gp-mcp-endpoint"]').innerText()).trim();
  ok('E5 开启后给出端点与一次性令牌', /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(endpoint) && /^[0-9a-f]{64}$/.test(token), `${endpoint} token=present(len=${token.length})`);

  // 只共享 A，并给它一个短名
  await win.locator(`[data-testid="gp-mcp-check-${idA}"]`).check();
  await win.locator(`[data-testid="gp-mcp-name-${idA}"]`).fill('实验课复盘');
  await win.waitForTimeout(800);
  const sharedOne = viewOf(await mcpCall(endpoint, token));
  ok('E6 两条今日排期只共享一条时只返回那一条', sharedOne && sharedOne.items.length === 1, JSON.stringify(sharedOne && sharedOne.items));
  ok('E7 返回授权短名与今日日期时区', sharedOne.items[0].title === '实验课复盘' && sharedOne.date === new Date().toLocaleDateString('en-CA') && /\+08:00$/.test(sharedOne.items[0].start), JSON.stringify(sharedOne.items[0]));
  ok('E8 不给未共享的对照任务留任何痕迹', !JSON.stringify(sharedOne).includes(bTitle), '');
  ok('E9 结果不含行动正文', !JSON.stringify(sharedOne).includes(BODY_MARKER), '');

  // 改期：10:00 → 14:00（真实界面编辑器）
  await openNow(win);
  await win.locator(`[data-testid="gp-plan-block-${idA}"]`).first().click();
  const editor = win.locator('[data-testid="gp-time-plan-editor"]');
  await editor.waitFor({ state: 'visible', timeout: 5000 });
  await editor.locator('input[type="datetime-local"]').fill(localInput(14, 0));
  await editor.getByRole('button', { name: /保存排期/ }).click();
  await editor.waitFor({ state: 'detached', timeout: 5000 });
  await win.waitForTimeout(800);
  const afterMove = viewOf(await mcpCall(endpoint, token));
  ok('E10 桌面改期后客户端看到新时间', afterMove && /T14:00:00/.test(afterMove.items[0].start), afterMove && afterMove.items[0].start);
  ok('E11 改期后只返回一条（未共享条目仍不出现）', afterMove && afterMove.items.length === 1, '');

  // 撤回共享
  await openMcpPanel(win);
  await win.waitForSelector(`[data-testid="gp-mcp-check-${idA}"]`, { timeout: 15000 });
  await win.locator(`[data-testid="gp-mcp-check-${idA}"]`).uncheck();
  await win.waitForTimeout(800);
  const afterRevoke = viewOf(await mcpCall(endpoint, token));
  ok('E12 撤回共享后返回明确空列表', afterRevoke && afterRevoke.items.length === 0 && afterRevoke.note === '今天没有共享的排期', JSON.stringify(afterRevoke));

  const lastAccess = (await win.locator('[data-testid="gp-mcp-last-access"]').innerText()).trim();
  ok('E13 面板显示最近访问时间', /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(lastAccess), lastAccess);

  // 撤销配对 → 连接失败
  await win.locator('[data-testid="gp-mcp-revoke"]').click();
  await win.waitForTimeout(600);
  let revokedFailed = false;
  let revokedDetail = '';
  try {
    const r = await mcpCall(endpoint, token);
    revokedFailed = r.status === 401 || r.status >= 400;
    revokedDetail = 'status=' + r.status;
  } catch (err) {
    revokedFailed = true;
    revokedDetail = String((err && err.message) || err).slice(0, 60);
  }
  ok('E14 撤销配对后客户端无法再查', revokedFailed, revokedDetail);

  const afterRevokeText = (await win.locator('[data-testid="gp-mcp-state"]').innerText()).trim();
  ok('E15 撤销后面板回到关闭态', /默认关闭/.test(afterRevokeText), afterRevokeText);

  // 冷重启：默认关闭 + 临时授权清空
  await app.close();
  runningApp = null;
  const second = await launch(ud);
  runningApp = second.app;
  app = second.app;
  win = second.win;
  const stored = await win.evaluate(() => window.localStorage.getItem('gp:mcp-sharing-v1'));
  ok('E16 冷重启后本机共享清单被清空', stored == null, String(stored).slice(0, 40));
  await openMcpPanel(win);
  const restartState = (await win.locator('[data-testid="gp-mcp-state"]').innerText()).trim();
  const restartAttr = await win.locator('[data-testid="gp-mcp-panel"]').getAttribute('data-enabled');
  ok('E17 冷重启后入口仍是默认关闭', /默认关闭/.test(restartState) && restartAttr === '0', `${restartState}/${restartAttr}`);

  await win.locator('[data-testid="gp-mcp-toggle"]').click();
  await win.waitForSelector('[data-testid="gp-mcp-token"]', { timeout: 15000 });
  const token2 = (await win.locator('[data-testid="gp-mcp-token"]').innerText()).trim();
  ok('E18 重新开启需要重新勾选共享（清空后为 0 条）', (await win.locator('[data-testid="gp-mcp-empty"], [data-testid="gp-mcp-list"]').count()) === 1, '');
  const emptyNow = await waitForView((await win.locator('[data-testid="gp-mcp-endpoint"]').innerText()).trim(), token2, 15000);
  ok('E19 重新开启但未勾选时客户端得到空列表而不是旧数据', emptyNow && Array.isArray(emptyNow.items) && emptyNow.items.length === 0, JSON.stringify(emptyNow && emptyNow.items));

  // 暂停共享后：服务真的停了、状态里不再给端点、客户端连不上（不是答成「今天没事」）
  const liveEndpoint = (await win.locator('[data-testid="gp-mcp-endpoint"]').innerText()).trim();
  await win.locator('[data-testid="gp-mcp-toggle"]').click();
  await win.waitForTimeout(600);
  const pausedStatus = await invoke(app, 'gp:mcp:status');
  let pausedDetail = '';
  let pausedClosed = false;
  try {
    const r = await mcpCall(liveEndpoint, token2);
    pausedDetail = 'status=' + r.status;
    pausedClosed = r.status >= 400;
  } catch (err) {
    pausedClosed = true;
    pausedDetail = 'closed:' + String((err && err.message) || err).slice(0, 40);
  }
  ok('E20 暂停共享后服务停止，客户端连接失败', pausedClosed, pausedDetail);
  ok('E21 暂停后状态不再暴露端点', pausedStatus && pausedStatus.enabled === false && !pausedStatus.endpoint, JSON.stringify({ enabled: pausedStatus.enabled, endpoint: pausedStatus.endpoint }));

  // ── 存储失败反例：写盘抛 QuotaExceededError 时，撤回必须立刻生效，心跳不能把旧范围带回来 ──
  await win.locator('[data-testid="gp-mcp-toggle"]').click();
  await win.waitForSelector(`[data-testid="gp-mcp-check-${idA}"]`, { timeout: 15000 });
  const endpoint3 = (await win.locator('[data-testid="gp-mcp-endpoint"]').innerText()).trim();
  const status3 = await invoke(app, 'gp:mcp:status');
  ok('E22 暂停后重新开启，共享默认没有任何条目', status3 && status3.enabled === true && status3.shared_count === 0, JSON.stringify({ enabled: status3.enabled, shared: status3.shared_count }));

  await win.locator(`[data-testid="gp-mcp-check-${idA}"]`).check();
  await win.waitForTimeout(900);
  const sharedAgain = await waitForView(endpoint3, token2, 5000);
  ok('E23 重新勾选后客户端能看到这一条', sharedAgain && sharedAgain.items && sharedAgain.items.length === 1, JSON.stringify(sharedAgain && sharedAgain.items));

  // 独立协议客户端（不依赖 Electron）：完整握手 + tools/list + tools/call
  const probeOk = await runProbe(endpoint3, token2);
  let probeJson = null;
  try { probeJson = JSON.parse(probeOk.out); } catch { /* ignore */ }
  ok(
    'E23a 独立协议客户端走完 initialize → notifications/initialized → tools/list → tools/call',
    probeOk.code === 0 && probeJson && probeJson.ok === true && probeJson.tools.includes('timering_today') && probeJson.view && probeJson.view.items.length === 1,
    `exit=${probeOk.code} tools=${probeJson && probeJson.tools && probeJson.tools.join(',')} items=${probeJson && probeJson.view && probeJson.view.items && probeJson.view.items.length}`,
  );
  ok(
    'E23b 探针输出只描述令牌是否存在与格式，不含任何令牌片段',
    probeJson && /^present \(len=64, format=hex64\)$/.test(String(probeJson.token)) && !probeOk.out.includes(token2) && !probeOk.out.includes(token2.slice(0, 6)) && !probeOk.out.includes(token2.slice(-6)),
    probeJson && probeJson.token,
  );
  const probeBad = await runProbe(endpoint3, '0'.repeat(64));
  ok('E23c 错令牌被拒（探针退出码 11）', probeBad.code === 11, `exit=${probeBad.code} ${probeBad.out.slice(0, 80)}`);
  const withArgs = await mcpCall(endpoint3, token2, { date: '2026-12-17' });
  ok(
    'E23d 带参数的调用被拒（-32602，首版无参契约）',
    withArgs.body && withArgs.body.error && withArgs.body.error.code === -32602,
    JSON.stringify(withArgs.body && withArgs.body.error).slice(0, 120),
  );
  const probeUnknown = await runProbeUnknownTool(endpoint3, token2);
  ok(
    'E23e 未授权给这条连接的工具被拒（-32602，不泄漏工具是否存在）',
    probeUnknown && probeUnknown.error && probeUnknown.error.code === -32602,
    JSON.stringify(probeUnknown && probeUnknown.error).slice(0, 120),
  );
  const unknownMethod = await fetch(endpoint3, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token2}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'resources/list' }),
  }).then((r) => r.json());
  ok('E23f 未知方法被拒（-32601）', unknownMethod && unknownMethod.error && unknownMethod.error.code === -32601, JSON.stringify(unknownMethod && unknownMethod.error).slice(0, 120));

  // 两条都共享 → 客户端看到两条；撤回其中一条 → 新查询只剩另一条
  await win.locator(`[data-testid="gp-mcp-check-${idB}"]`).check();
  await win.waitForTimeout(900);
  const bothShared = await waitForView(endpoint3, token2, 6000);
  ok('E23g 两条都共享时客户端看到两条', bothShared && bothShared.items && bothShared.items.length === 2, JSON.stringify(bothShared && bothShared.items && bothShared.items.map((i) => i.title)));
  await win.locator(`[data-testid="gp-mcp-check-${idB}"]`).uncheck();
  await win.waitForTimeout(900);
  const onlyA = await waitForView(endpoint3, token2, 6000);
  ok(
    'E23h 撤回其中一条后新查询只剩另一条',
    onlyA && onlyA.items && onlyA.items.length === 1 && !JSON.stringify(onlyA).includes(bTitle),
    JSON.stringify(onlyA && onlyA.items && onlyA.items.map((i) => i.title)),
  );

  // 模拟写入失败：只让 gp:mcp-sharing 的 setItem 抛 QuotaExceededError，其它键照常。
  await win.evaluate(() => {
    const proto = Storage.prototype;
    const orig = proto.setItem;
    window.__gpOrigSetItem = orig;
    proto.setItem = function (k, v) {
      if (String(k).startsWith('gp:mcp-sharing')) {
        const err = new Error('quota');
        err.name = 'QuotaExceededError';
        throw err;
      }
      return orig.call(this, k, v);
    };
  });
  await win.locator(`[data-testid="gp-mcp-check-${idA}"]`).uncheck();
  await win.waitForTimeout(400);
  const degradedAttr = await win.locator('[data-testid="gp-mcp-panel"]').getAttribute('data-degraded');
  const stateAfterFail = (await win.locator('[data-testid="gp-mcp-state"]').innerText()).trim();
  const failText = (await win.locator('[data-testid="gp-mcp-share-error"]').innerText()).trim();
  ok(
    'E24 写盘失败时界面如实说明原因与恢复方法',
    degradedAttr === '1' && /QuotaExceededError|存储/.test(failText) && /恢复|重新/.test(failText) && /停止/.test(stateAfterFail),
    `${degradedAttr}/${stateAfterFail}/${failText.slice(0, 70)}`,
  );

  // 等过一个完整心跳（10s）再查：旧范围绝不能被重新发布回来。
  await win.waitForTimeout(11000);
  const afterFail = viewOf(await mcpCall(endpoint3, token2));
  ok(
    'E25 存储失败后心跳不会把已撤回的旧范围带回来',
    afterFail && afterFail.ok === false && (afterFail.code === 'sharing_unavailable' || afterFail.code === 'desktop_unavailable'),
    JSON.stringify(afterFail),
  );
  ok('E26 失败后客户端拿不到任何任务数据', !afterFail || !Array.isArray(afterFail.items), '');

  // 恢复存储后再勾选：降级解除，数据回来。
  await win.evaluate(() => { Storage.prototype.setItem = window.__gpOrigSetItem; });
  await win.locator(`[data-testid="gp-mcp-check-${idA}"]`).check();
  await win.waitForTimeout(900);
  const recovered = await waitForView(endpoint3, token2, 6000);
  ok('E27 恢复存储后重新勾选，客户端重新拿到数据', recovered && recovered.items && recovered.items.length === 1, JSON.stringify(recovered && recovered.items));
  const degradedAfter = await win.locator('[data-testid="gp-mcp-panel"]').getAttribute('data-degraded');
  ok('E28 恢复后降级提示消失', degradedAfter === '0', String(degradedAfter));

  // ── 冷重启反例：仍处于「开启 + 已勾选」状态直接关应用，不能先撤销配对 ──
  const beforeRestart = await invoke(app, 'gp:mcp:status');
  ok('E29 重启前处于开启且已勾选一条', beforeRestart && beforeRestart.enabled === true && beforeRestart.shared_count === 1, JSON.stringify({ enabled: beforeRestart.enabled, shared: beforeRestart.shared_count }));

  await app.close();
  runningApp = null;
  const third = await launch(ud);
  runningApp = third.app;
  app = third.app;
  win = third.win;
  const stored3 = await win.evaluate(() => window.localStorage.getItem('gp:mcp-sharing-v1'));
  ok('E30 开启且已勾选时直接冷重启 → 临时授权清空', stored3 == null, String(stored3).slice(0, 40));
  await openMcpPanel(win);
  const restartState3 = (await win.locator('[data-testid="gp-mcp-state"]').innerText()).trim();
  const restartAttr3 = await win.locator('[data-testid="gp-mcp-panel"]').getAttribute('data-enabled');
  ok('E31 冷重启后入口默认关闭，不沿用旧授权', /默认关闭/.test(restartState3) && restartAttr3 === '0', `${restartState3}/${restartAttr3}`);
  const statusAfterRestart = await invoke(app, 'gp:mcp:status');
  ok('E32 冷重启后主进程共享关闭且不再暴露端点', statusAfterRestart && statusAfterRestart.enabled === false && !statusAfterRestart.endpoint, JSON.stringify({ enabled: statusAfterRestart.enabled, endpoint: statusAfterRestart.endpoint }));

  await app.close();
  runningApp = null;

  // ── 备用端口反例：默认 8787 被占用 → 自动退回临时端口 → 首次备用端口会话里直接模拟授权保存失败 ──
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(8787, '127.0.0.1', resolve);
  });
  try {
    const fourth = await launch(ud);
    runningApp = fourth.app;
    app = fourth.app;
    win = fourth.win;
    await openMcpPanel(win);
    await win.locator('[data-testid="gp-mcp-toggle"]').click();
    await win.waitForSelector('[data-testid="gp-mcp-endpoint"]', { timeout: 15000 });
    const fallbackEndpoint = (await win.locator('[data-testid="gp-mcp-endpoint"]').innerText()).trim();
    const fallbackPort = Number((fallbackEndpoint.match(/:(\d+)\/mcp$/) || [])[1]);
    ok('E33 默认端口被占用时自动切到备用端口', /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(fallbackEndpoint) && fallbackPort !== 8787, `${fallbackEndpoint} port=${fallbackPort}`);

    // 让共享清单写入失败，然后勾选一条：授权范围不能安全保存 → 备用端口必须返回 sharing_unavailable 且零条目
    await win.waitForSelector(`[data-testid="gp-mcp-check-${idA}"]`, { timeout: 15000 });
    await win.evaluate(() => {
      const proto = Storage.prototype;
      const orig = proto.setItem;
      window.__gpOrigSetItem2 = orig;
      proto.setItem = function (k, v) {
        if (String(k).startsWith('gp:mcp-sharing')) {
          const err = new Error('quota');
          err.name = 'QuotaExceededError';
          throw err;
        }
        return orig.call(this, k, v);
      };
    });
    await win.locator(`[data-testid="gp-mcp-check-${idA}"]`).check();
    await win.waitForTimeout(900);
    const fallbackDegraded = await win.locator('[data-testid="gp-mcp-panel"]').getAttribute('data-degraded');
    const fallbackFail = viewOf(await mcpCall(fallbackEndpoint, token2));
    ok(
      'E34 备用端口首次会话保存失败 → 返回 sharing_unavailable（不是 desktop_unavailable）',
      fallbackDegraded === '1' && fallbackFail && fallbackFail.ok === false && fallbackFail.code === 'sharing_unavailable',
      `degraded=${fallbackDegraded} code=${fallbackFail && fallbackFail.code}`,
    );
    ok('E35 备用端口保存失败时零条目', !fallbackFail || !Array.isArray(fallbackFail.items), JSON.stringify(fallbackFail && Object.keys(fallbackFail)));

    await win.evaluate(() => { Storage.prototype.setItem = window.__gpOrigSetItem2; });
    await win.locator(`[data-testid="gp-mcp-check-${idA}"]`).uncheck();
    await win.locator(`[data-testid="gp-mcp-check-${idA}"]`).check();
    await win.waitForTimeout(900);
    const fallbackRecovered = await waitForView(fallbackEndpoint, token2, 6000);
    ok('E36 备用端口恢复存储后重新勾选能拿到数据', fallbackRecovered && Array.isArray(fallbackRecovered.items) && fallbackRecovered.items.length === 1, JSON.stringify(fallbackRecovered && fallbackRecovered.items));

    await app.close();
    runningApp = null;
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }

  const shotDir = tmp;
  fs.writeFileSync(path.join(shotDir, 'mcp-notes.txt'), `assertions=${passed}\n`, 'utf8');
  console.log(`VERIFY_MCP_PASS (${passed} assertions)`);
}

main().catch(async (err) => {
  console.log('VERIFY_MCP_FAIL');
  console.log(err && err.stack);
  try { if (runningApp) await runningApp.close(); } catch { /* ignore */ }
  process.exitCode = 1;
});