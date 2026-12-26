'use strict';

/**
 * TimeRing MCP · 真实 Electron 双客户端「独立范围」与「本周数据来源」验收。
 *
 * 复现并锁住两个真实桌面反例：
 *  ① 两条 selected 连接各自只勾自己的行动：A 拿不到 B 的，B 拿不到 A 的；
 *     缩小/撤销 A 不影响 B；授权池（上游闸门）撤掉某条 → 对应客户端同步失效。
 *  ② 今日授权不会自动扩成整周：today 只回今天，week 覆盖本周七天；
 *     跨午夜两天各出现一次；周边界外的不漏进来。
 *
 * 全程真实 Electron 主进程 + 真实 HTTP JSON-RPC（不 mock 服务端、不 mock 权限）。
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { _electron: electron } = require('playwright');
const { TOOL_CATALOG, READ_TOOL_NAMES } = require('../electron/lib/mcp/connections.cjs');

const ROOT = path.resolve(__dirname, '..');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

let passed = 0;
const failures = [];
function ok(name, cond, extra) {
  if (cond) {
    passed += 1;
    console.log('[PASS] ' + name + (extra ? ' :: ' + extra : ''));
  } else {
    failures.push(name + (extra ? ' :: ' + extra : ''));
    console.log('[FAIL] ' + name + (extra ? ' :: ' + extra : ''));
  }
}

async function invoke(app, channel, arg) {
  return app.evaluate(
    async ({ ipcMain, BrowserWindow }, opts) => {
      const handler = ipcMain._invokeHandlers.get(opts.channel);
      if (!handler) return { __missing: opts.channel };
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      try {
        return await handler({ sender: wc }, opts.arg);
      } catch (e) {
        return { __threw: String((e && e.message) || e) };
      }
    },
    { channel, arg: arg === undefined ? null : arg },
  );
}

async function cmd(app, command, input, key) {
  const r = await invoke(app, 'gp:data:command', { command, scope: 'local', input, idempotencyKey: key });
  if (!r || r.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(r).slice(0, 300));
  return r;
}

function idOf(result) {
  if (result && result.object && result.object.id) return result.object.id;
  const list = (result && result.objects) || [];
  const hit = list.find((o) => o && o.type === 'action');
  return hit ? hit.id : null;
}

const SHIFT = 8 * 3_600_000;
function mondayLocalMs(nowMs) {
  const local = new Date(nowMs + SHIFT);
  const dow = local.getUTCDay();
  const back = dow === 0 ? 6 : dow - 1;
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - back * 86_400_000;
}
function atDay(baseMonday, dayIdx, hour, minutes) {
  return new Date(baseMonday + dayIdx * 86_400_000 + hour * 3_600_000 + (minutes || 0) * 60_000 - SHIFT).toISOString();
}
function plan(id, name, startIso, minutes) {
  return {
    action_id: id,
    display_name: name,
    planned_start: startIso,
    planned_end: new Date(Date.parse(startIso) + minutes * 60_000).toISOString(),
    estimated_minutes: minutes,
    status: 'scheduled',
  };
}

async function rpc(endpoint, token, method, params) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function callTool(endpoint, token, name, args) {
  return rpc(endpoint, token, 'tools/call', { name, arguments: args || {} });
}

function viewOf(r) {
  return (r.body && r.body.result && r.body.result.structuredContent) || {};
}

function probe(endpoint, token) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'mcp-client-probe.cjs'), '--url', endpoint, '--json'], {
      cwd: ROOT,
      env: { ...process.env, TIMERING_MCP_TOKEN: token },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (b) => (out += b));
    child.stderr.on('data', (b) => (err += b));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

(async () => {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-mcp-scope-'));
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod', GP_MCP_DEBUG: '1' },
    args: [ROOT, '--gp-user-data=' + ud, '--gp-storage-mode=file'],
  });
  app.process().stdout.on('data', (d) => {
    const line = String(d);
    if (line.includes('[mcp-debug]')) process.stdout.write(line);
  });
  try {
    const win = await app.firstWindow();
    await win.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
    // 隔离测试：渲染端心跳推送是按「授权池」算的，本脚本直接走主进程 IPC 造范围，
    // 所以先停掉心跳并让桥接的 publish 变空操作，避免 10 秒心跳把快照冲掉。
    await win.evaluate(() => {
      try {
        for (let i = 1; i < 100000; i += 1) {
          clearInterval(i);
          clearTimeout(i);
        }
      } catch {}
      try {
        if (window.electronAPI && window.electronAPI.gpData) {
          window.electronAPI.gpData.mcpClientPublish = async () => ({ ok: true, accepted: 0 });
          window.electronAPI.gpData.mcpUnpublish = async () => ({ ok: true });
        }
      } catch {}
    });

    // ---- 准备两条行动 ----
    const aObj = await cmd(app, 'CreateAction', { title: 'A 的编程任务', due_date: null }, 'scope-a');
    const bObj = await cmd(app, 'CreateAction', { title: 'B 的学习任务', due_date: null }, 'scope-b');
    const idA = idOf(aObj);
    const idB = idOf(bObj);
    ok('S1 两条行动创建成功', !!idA && !!idB, `${idA} / ${idB}`);

    // ---- 两条 selected 连接 ----
    const addA = await invoke(app, 'gp:mcp:client-add', { name: 'A 模型' });
    const addB = await invoke(app, 'gp:mcp:client-add', { name: 'B 模型' });
    ok('S2 两条连接各自拿到一次性令牌与端点', !!(addA.token && addB.token && addA.endpoint === addB.endpoint));
    const endpoint = addA.endpoint;
    const tokenA = addA.token;
    const tokenB = addB.token;
    const cidA = addA.client.id;
    const cidB = addB.client.id;

    const tools = TOOL_CATALOG.map((t) => t.name);
    await invoke(app, 'gp:mcp:client-update', { id: cidA, scope_mode: 'selected', tools, action_ids: [idA], reflection_ids: ['r-a'], knowledge_unit_ids: ['k-a'] });
    await invoke(app, 'gp:mcp:client-update', { id: cidB, scope_mode: 'selected', tools, action_ids: [idB], reflection_ids: ['r-b'], knowledge_unit_ids: ['k-b'] });

    const nowMs = Date.now();
    const monday = mondayLocalMs(nowMs);
    const localToday = new Date(nowMs + SHIFT);
    const todayIdx = localToday.getUTCDay() === 0 ? 6 : localToday.getUTCDay() - 1;
    const otherIdx = [0, 1, 2, 3, 4, 5, 6].filter((i) => i !== todayIdx).slice(0, 2);

    // 授权池层面：两条都推（模拟公共池里两条都勾了），主进程按每条连接的 action_ids 再切一次。
    const poolPlans = [
      plan(idA, 'A 的编程任务', atDay(monday, todayIdx, 10, 0), 60),
      plan(idB, 'B 的学习任务', atDay(monday, todayIdx, 14, 0), 60),
    ];
    const poolWeek = [
      plan(idA, 'A 的编程任务', atDay(monday, todayIdx, 10, 0), 60),
      plan(idA, 'A 的编程任务·另一天', atDay(monday, otherIdx[0], 9, 0), 45),
      plan(idA, 'A 的编程任务·第三天', atDay(monday, otherIdx[1], 15, 0), 30),
    ];
    const poolActions = [
      { action_id: idA, display_name: 'A 的编程任务', action_status: 'active', due_date: null, planned_start: null, planned_end: null },
      { action_id: idB, display_name: 'B 的学习任务', action_status: 'active', due_date: null, planned_start: null, planned_end: null },
    ];
    const poolExp = [
      { reflection_id: 'r-a', action_id: idA, summary: 'A 的复盘：先写测试', applicable_reason: '下次同类任务', source_label: 'A', valid: true },
      { reflection_id: 'r-b', action_id: idB, summary: 'B 的复盘：先看讲义', applicable_reason: '下次同类任务', source_label: 'B', valid: true },
    ];
    const poolKnow = [
      { knowledge_unit_id: 'k-a', title: 'A 的资料：TDD 要点', excerpt: '先红后绿', source_ref: '来源文档 1 篇', valid: true },
      { knowledge_unit_id: 'k-b', title: 'B 的资料：复习提纲', excerpt: '按章节过', source_ref: '来源文档 1 篇', valid: true },
    ];

    const scopeRevOf = async (id) => {
      const r = await invoke(app, 'gp:mcp:clients');
      const row = (r.clients || []).find((c) => c.id === id);
      return row ? row.scope_rev : null;
    };

    const publish = (id, patch) =>
      invoke(app, 'gp:mcp:client-publish', {
        id,
        scope_rev: patch.scope_rev,
        time_zone: 'Asia/Shanghai',
        plans: patch.plans || [],
        week_plans: patch.week_plans || [],
        actions: patch.actions || [],
        experiences: patch.experiences || [],
        knowledge: patch.knowledge || [],
        degraded: false,
      });

    const base = { plans: poolPlans, week_plans: poolWeek, actions: poolActions, experiences: poolExp, knowledge: poolKnow };
    const clientsNow = async () => (await invoke(app, 'gp:mcp:clients')).clients || [];
    const dumpState = async (label) => {
      const rows = (await clientsNow()).map((c) => ({
        name: c.name, rev: c.scope_rev, shared: c.shared_count, ready: c.renderer_ready,
        unsafe: c.scope_unsafe, tools: (c.tools || []).length, acts: (c.action_ids || []).length,
      }));
      console.log('DUMP ' + label + ' ' + JSON.stringify(rows));
    };
    /**
     * 真机上「每条连接能读什么」只由渲染端发布者推送；本脚本为了测主进程的二次核验，
     * 绕过渲染端自己造范围，所以偶尔会撞上渲染端发布者的一次真实推送（此刻共享池是空的）
     * 把刚写好的快照冲成空。读之前先核对主进程的实际状态，必要时按当前范围补一次发布，
     * 并把「补过」打出来——断言仍然严格（最终状态必须完全正确），同时不会把这种
     * 「测试自己制造的空快照」误判成产品缺陷。
     */
    const ensureFresh = async (label, names) => {
      const want = names || null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const rows = await clientsNow();
        const picked = rows.filter((c) => !want || want.includes(c.name));
        const bad = picked.filter((c) => !c.renderer_ready || c.shared_count === 0);
        if (bad.length === 0) return true;
        console.log('WARN ' + label + ' republish ' + bad.map((c) => c.name + ':' + c.shared_count + '/' + c.renderer_ready).join(','));
        for (const c of picked) await publish(c.id, { ...base, scope_rev: c.scope_rev });
        await new Promise((r) => setTimeout(r, 150));
      }
      const rows = await clientsNow();
      const picked = rows.filter((c) => !want || want.includes(c.name));
      return picked.length > 0 && picked.every((c) => c.renderer_ready && c.shared_count > 0);
    };
    const pA = await publish(cidA, { ...base, scope_rev: await scopeRevOf(cidA) });
    await dumpState('after-publish-A');
    const pB = await publish(cidB, { ...base, scope_rev: await scopeRevOf(cidB) });
    await dumpState('after-publish-B');
    ok('S3 两条连接都发布成功（主进程二次核验范围）', pA.ok === true && pB.ok === true, `${pA.accepted}/${pB.accepted}`);

    // ---- ① 各自只能读到自己的 ----
    await ensureFresh('S4');
    const todayA = viewOf(await callTool(endpoint, tokenA, 'timering_today', {}));
    const todayB = viewOf(await callTool(endpoint, tokenB, 'timering_today', {}));
    ok('S4 A 的 today 只有 A 的，拿不到 B 的', JSON.stringify(todayA).includes('A 的编程任务') && !JSON.stringify(todayA).includes('B 的学习任务'), JSON.stringify(todayA).slice(0, 300));
    ok('S5 B 的 today 只有 B 的，拿不到 A 的', JSON.stringify(todayB).includes('B 的学习任务') && !JSON.stringify(todayB).includes('A 的编程任务'));

    const listA = viewOf(await callTool(endpoint, tokenA, 'timering_list_actions', { limit: 20 }));

    ok('S6 A 的行动清单只有 A 一条', Array.isArray(listA.items) && listA.items.length === 1 && listA.items[0].title === 'A 的编程任务', JSON.stringify(listA).slice(0, 300));

    const recallA = viewOf(await callTool(endpoint, tokenA, 'timering_recall_experience', { query: '复盘' }));
    ok('S7 A 的经验检索只回 A 的复盘', (recallA.items || []).length === 1 && recallA.items[0].summary.includes('先写测试'), JSON.stringify(recallA).slice(0, 300));
    const knowB = viewOf(await callTool(endpoint, tokenB, 'timering_search_knowledge', { query: '资料' }));
    ok('S8 B 的资料检索只回 B 的资料', (knowB.items || []).length === 1 && knowB.items[0].title.includes('复习提纲'), JSON.stringify(knowB).slice(0, 300));

    // ---- ② 缩小 A 不影响 B ----
    await invoke(app, 'gp:mcp:client-update', { id: cidA, action_ids: [], reflection_ids: [], knowledge_unit_ids: [] });
    const pAEmpty = await publish(cidA, { ...base, scope_rev: await scopeRevOf(cidA) });
    await ensureFresh('S10', ['B 模型']);
    const todayAEmpty = viewOf(await callTool(endpoint, tokenA, 'timering_today', {}));
    const todayBStill = viewOf(await callTool(endpoint, tokenB, 'timering_today', {}));
    ok('S9 A 缩到零条后自己读不到任何条目（明确空，不是报错）', pAEmpty.ok === true && (todayAEmpty.items || []).length === 0 && todayAEmpty.note === '今天没有共享的排期');
    ok('S10 缩小 A 不影响 B（B 照旧读到自己的）', JSON.stringify(todayBStill).includes('B 的学习任务'));

    // ---- ③ 授权池撤掉一条 → 对应客户端同步失效（池是上游闸门）----
    await invoke(app, 'gp:mcp:client-update', { id: cidA, action_ids: [idA], reflection_ids: ['r-a'], knowledge_unit_ids: ['k-a'] });
    const poolWithoutA = { ...base, plans: [poolPlans[1]], week_plans: [], actions: [poolActions[1]], experiences: [poolExp[1]], knowledge: [poolKnow[1]] };
    const pAPool = await publish(cidA, { ...poolWithoutA, scope_rev: await scopeRevOf(cidA) });
    const todayAGated = viewOf(await callTool(endpoint, tokenA, 'timering_today', {}));
    ok('S11 池里撤掉 A 之后，A 即使还勾着自己也读不到（池优先）', pAPool.ok === true && (todayAGated.items || []).length === 0);
    const listAGated = viewOf(await callTool(endpoint, tokenA, 'timering_list_actions', { limit: 20 }));
    const knowAGated = viewOf(await callTool(endpoint, tokenA, 'timering_search_knowledge', { query: '资料' }));
    ok('S12 行动与资料同样被池闸门挡住，不残留', (listAGated.items || []).length === 0 && (knowAGated.items || []).length === 0);

    // ---- ④ 本周数据来源：today 与 week 分别切段 ----
    const pAWeek = await publish(cidA, { ...base, scope_rev: await scopeRevOf(cidA) });
    const weekAView = viewOf(await callTool(endpoint, tokenA, 'timering_week', {}));
    const todayA2 = viewOf(await callTool(endpoint, tokenA, 'timering_today', {}));
    const weekTitles = (weekAView.days || []).flatMap((d) => d.items.map((i) => i.title));
    ok('S13 week 覆盖七天且拿得到今天以外的排期', pAWeek.ok === true && (weekAView.days || []).length === 7 && weekTitles.length === 3, `items=${weekTitles.length}`);
    ok('S14 today 仍只回今天的条目', (todayA2.items || []).length === 1 && todayA2.items[0].title === 'A 的编程任务');

    const pAOnlyToday = await publish(cidA, { ...base, week_plans: [poolWeek[0]], scope_rev: await scopeRevOf(cidA) });
    const weekAOnly = viewOf(await callTool(endpoint, tokenA, 'timering_week', {}));
    ok('S15 只授权今天时 week 只有一条（今日授权不自动扩成整周）', pAOnlyToday.ok === true && (weekAOnly.days || []).flatMap((d) => d.items).length === 1);

    const pANone = await publish(cidA, { ...base, week_plans: [], scope_rev: await scopeRevOf(cidA) });
    const weekANone = viewOf(await callTool(endpoint, tokenA, 'timering_week', {}));
    ok('S16 本周授权为空时 week 明确为空', pANone.ok === true && (weekANone.days || []).flatMap((d) => d.items).length === 0 && weekANone.note === '本周没有共享的排期');

    // ---- ⑤ 暂停 B 不影响 A；移除 A 后令牌失效 ----
    await invoke(app, 'gp:mcp:client-pause', { id: cidB });
    const pausedB = viewOf(await callTool(endpoint, tokenB, 'timering_today', {}));
    const listPausedB = await rpc(endpoint, tokenB, 'tools/list', {});
    ok('S17 暂停 B 后 B 得到 connection_paused 且工具清单为空', pausedB.code === 'connection_paused' && (listPausedB.body.result.tools || []).length === 0);
    const okA = await probe(endpoint, tokenA);
    ok('S18 暂停 B 完全不影响 A（A 用真实子进程客户端仍能读到）', okA.code === 0, okA.err.slice(0, 160));

    await invoke(app, 'gp:mcp:client-remove', { id: cidA });
    const goneA = await rpc(endpoint, tokenA, 'tools/list', {});
    ok('S19 移除 A 之后 A 的令牌直接 401', goneA.status === 401 && goneA.body.error.code === -32001);

    // ---- ⑥ 界面入口存在：面板能按连接挑选对象 ----
    const win2 = win;
    await win2.locator('button.gp-sidebar-profile').first().click();
    await win2.waitForSelector('[data-testid="gp-profile-page"]', { timeout: 15000 });
    await win2.locator('[data-testid="gp-profile-tab-model-data"]').click();
    await win2.waitForSelector('[data-testid="gp-mcp-panel"]', { timeout: 15000 });
    await win2.locator(`[data-testid="gp-mcp-client-expand-${cidB}"]`).click().catch(() => {});
    await win2.waitForTimeout(400);
    const hasObjects = await win2.locator(`[data-testid="gp-mcp-client-objects-${cidB}"]`).count();
    ok('S20 面板为 selected 连接渲染出「具体能读哪几条」选择器', hasObjects === 1);
    const hasWeek = await win2.locator('[data-testid="gp-mcp-week-list"], [data-testid="gp-mcp-week-empty"]').count();
    ok('S21 面板有「本周排期」授权入口', hasWeek >= 1);

    // ---- ⑦ 选择器候选 = 今日清单 ∪ 本周清单（双标签、按 ID 去重）----
    // 走真实界面路径：先在排期里放一条今天的 A、一条本周另一天的 B，
    // 再在面板里勾「今日 A」「本周 B」，最后看「仅指定内容」连接的候选是不是两者都有。
    const todayIsoA = atDay(monday, todayIdx, 10, 0);
    const otherIsoB = atDay(monday, otherIdx[0], 9, 0);
    const mkStore = (startIso) => ({
      planned_start: startIso,
      planned_end: new Date(Date.parse(startIso) + 30 * 60_000).toISOString(),
      estimated_minutes: 30,
    });
    await win2.evaluate(
      (payload) => {
        window.localStorage.setItem('gp:action-schedule-v1', JSON.stringify(payload));
      },
      {
        schema: 'gp-action-schedule-v2',
        plans: {
          [idA]: { action_id: idA, ...mkStore(todayIsoA) },
          [idB]: { action_id: idB, ...mkStore(otherIsoB) },
        },
        archive: [],
      },
    );

    const reloadAndOpenPanel = async () => {
      await win2.reload();
      await win2.waitForFunction(() => Boolean(window.electronAPI && window.electronAPI.gpData), null, { timeout: 20000 });
      await win2.locator('button.gp-sidebar-profile').first().click();
      await win2.waitForSelector('[data-testid="gp-profile-page"]', { timeout: 15000 });
      await win2.locator('[data-testid="gp-profile-tab-model-data"]').click();
      await win2.waitForSelector('[data-testid="gp-mcp-panel"]', { timeout: 15000 });
      await win2.waitForSelector(`[data-testid="gp-mcp-client-${cidB}"]`, { timeout: 15000 });
      const objectsSel = `[data-testid="gp-mcp-client-objects-${cidB}"]`;
      if ((await win2.locator(objectsSel).count()) === 0) {
        await win2.locator(`[data-testid="gp-mcp-client-expand-${cidB}"]`).click().catch(() => {});
      }
      await win2.waitForSelector(objectsSel, { timeout: 15000 });
      await win2.waitForTimeout(300);
    };
    const pickCount = (id) => win2.locator(`[data-testid="gp-mcp-client-pick-action-${cidB}-${id}"]`).count();
    const pickRowText = async (id) =>
      win2.locator(`label:has([data-testid="gp-mcp-client-pick-action-${cidB}-${id}"])`).innerText();

    await reloadAndOpenPanel();
    await win2.waitForSelector(`[data-testid="gp-mcp-check-${idA}"]`, { timeout: 15000 });
    await win2.locator(`[data-testid="gp-mcp-check-${idA}"]`).click();
    await win2.waitForSelector(`[data-testid="gp-mcp-week-check-${idB}"]`, { timeout: 15000 });
    await win2.locator(`[data-testid="gp-mcp-week-check-${idB}"]`).click();
    await win2.waitForTimeout(600);

    const countA1 = await pickCount(idA);
    const countB1 = await pickCount(idB);
    ok('S22 只在本周清单里的行动也出现在候选里（旧版只列今日会挑不到）', countA1 === 1 && countB1 === 1, `A=${countA1} B=${countB1}`);
    const rowA1 = await pickRowText(idA);
    const rowB1 = await pickRowText(idB);
    ok('S23 今天与本周的条目各自带对应标签，不混标', rowA1.includes('今天') && !rowA1.includes('本周') && rowB1.includes('本周') && !rowB1.includes('今天'), `${rowA1} | ${rowB1}`);

    await win2.locator(`[data-testid="gp-mcp-week-check-${idA}"]`).click();
    await win2.waitForTimeout(600);
    const countA2 = await pickCount(idA);
    const rowA2 = await pickRowText(idA);
    ok('S24 同一条同时属于今天与本周时只出现一行、打两个标签（不重复计）', countA2 === 1 && rowA2.includes('今天') && rowA2.includes('本周'), `count=${countA2} text=${rowA2}`);

    await win2.locator(`[data-testid="gp-mcp-client-pick-action-${cidB}-${idA}"]`).click();
    await win2.waitForTimeout(700);
    const afterPick = await invoke(app, 'gp:mcp:clients');
    const rowBAfter = (afterPick.clients || []).find((c) => c.id === cidB) || {};
    ok('S25 在界面上勾选候选会写进这条连接的范围', Array.isArray(rowBAfter.action_ids) && rowBAfter.action_ids.includes(idA), JSON.stringify(rowBAfter.action_ids || []));

    await win2.locator(`[data-testid="gp-mcp-week-check-${idA}"]`).click();
    await win2.waitForTimeout(600);
    const countA3 = await pickCount(idA);
    const rowA3 = await pickRowText(idA);
    ok('S26 只撤回本周里的 A 之后，A 的今日那条仍在候选里（今日不跟着消失）', countA3 === 1 && rowA3.includes('今天') && !rowA3.includes('本周'), `${countA3} ${rowA3}`);  } catch (err) {
    failures.push('EXCEPTION ' + (err && err.stack ? err.stack : String(err)));
    console.log(err && err.stack);
  } finally {
    try {
      await app.close();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(ud, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    console.log('');
    if (failures.length) {
      for (const f of failures) console.log('  ✗ ' + f);
      console.log(`VERIFY_MCP_SCOPE_FAIL (${passed} passed, ${failures.length} failed)`);
      process.exitCode = 1;
    } else {
      console.log(`VERIFY_MCP_SCOPE_PASS (${passed} assertions)`);
    }
  }
})();
